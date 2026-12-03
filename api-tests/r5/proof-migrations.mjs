// Requirement 5, hidden problem 5: the 3 copies of the API start at the same moment and each one applies the missing
// database migrations. Without a lock they all run the same CREATE TABLE, and the losers crash.
//
//   node api-tests/r5/proof-migrations.mjs        (from the project folder; your own stack may keep running)
//
// It uses a separate test project ("r5mig") with its own database, so your data is not touched, and it removes the
// test project at the end. Only the database, Redis and the 3 copies are started (no nginx, no RabbitMQ needed).
//
// Part 1: an EMPTY database, 3 copies started together (every migration is missing). Several rounds: it is a race.
// Part 2: an OUTDATED database (the last 2 orders migrations are missing: like a deploy that adds migrations, or a
//         database from an older requirement), 3 copies started together again.
//         The race window is only ~13 ms (between two migrations), so on its own it is rare. To make it happen every
//         time, the script first holds EF Core's lock on the history table for a few seconds: the 3 copies queue up
//         behind it, and when it is let go, a waiting copy gets the lock in that window. Without the advisory lock
//         in DatabaseMigrator.cs a copy then crashes (42P07); with it, none does.
// Every copy must start without a restart, and no "Unhandled exception" may be in their logs.
import { execSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'r5mig';
const EMPTY_ROUNDS = Number(process.env.EMPTY_ROUNDS ?? 3);
const OUTDATED_ROUNDS = Number(process.env.OUTDATED_ROUNDS ?? 3);
const START_TIMEOUT_MS = 120_000;
const HOLD_LOCK_S = 20; // longer than the 3 copies need to start and queue up behind the lock

// The test database gets no port on your PC (your own stack already uses 5432).
const override = join(mkdtempSync(join(tmpdir(), 'r5mig-')), 'override.yml');
writeFileSync(override, 'services:\n  app-db:\n    ports: !reset []\n');

const run = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const compose = (args) => run(`docker compose -p ${PROJECT} -f docker-compose.yml -f "${override}" ${args}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const psql = (sql) => compose(`exec -T app-db psql -U admin -d db_online_shop -v ON_ERROR_STOP=1 -c "${sql}"`);

const copies = () => compose('ps -a app --format "{{.Name}}"').split(/\r?\n/).filter(Boolean).sort();
const logsOf = (name) => run(`docker logs ${name} 2>&1`);

// Waits until every copy says "Now listening" (a copy that crashed says it only after Docker restarted it).
async function waitForCopies() {
  const started = Date.now();
  for (;;) {
    const names = copies();
    if (names.length === 3 && names.every((n) => logsOf(n).includes('Now listening'))) return names;
    if (Date.now() - started > START_TIMEOUT_MS) return names;
    await sleep(1000);
  }
}

async function round(label) {
  const names = await waitForCopies();
  const rows = names.map((name) => {
    const logs = logsOf(name);
    return {
      name,
      restarts: Number(run(`docker inspect -f "{{.RestartCount}}" ${name}`)),
      crashes: (logs.match(/Unhandled exception/g) ?? []).length,
      alreadyExists: logs.includes('42P07'),
      listening: logs.includes('Now listening'),
      applied: logs.includes("Applying migration '"),                 // EF Core ran migrations in this copy
      waited: logs.includes('were already applied by another copy'), // it waited for the lock, then had nothing to do
    };
  });
  const ok = rows.length === 3 && rows.every((r) => r.restarts === 0 && r.crashes === 0 && r.listening);
  const short = (r) => r.name.replace(`${PROJECT}-`, '');
  console.log(`   ${label.padEnd(9)} ${rows.map((r) => `${short(r)}: ${r.restarts} restart(s)` +
    `${r.alreadyExists ? ' (42P07 already exists)' : ''}`).join(' | ')}  ${ok ? 'OK' : 'CRASHED'}`);
  console.log(`             applied by: ${rows.filter((r) => r.applied).map(short).join(', ') || '-'}` +
    `   waited, then nothing left: ${rows.filter((r) => r.waited).map(short).join(', ') || '-'}`);
  return ok;
}

let allOk = true;
try {
  console.log('Building the test image (uses the Docker cache)...');
  run(`docker compose -p ${PROJECT} build app`); // without the override: the build does not need it

  console.log(`\n1. EMPTY database, 3 copies started together (${EMPTY_ROUNDS} rounds)`);
  for (let i = 1; i <= EMPTY_ROUNDS; i++) {
    compose('down -v --remove-orphans');
    compose('up -d --no-build app');
    allOk = (await round(`round ${i}`)) && allOk;
  }

  console.log(`\n2. OUTDATED database (2 orders migrations missing), 3 copies started together (${OUTDATED_ROUNDS} rounds)`);
  for (let i = 1; i <= OUTDATED_ROUNDS; i++) {
    compose('stop app');
    // Undo the last 2 orders migrations (the Requirement 3 index and the Requirement 4 outbox), as if the database were
    // from Requirement 2. Two, because the copies can only collide BETWEEN two migrations (see DatabaseMigrator.cs).
    psql(`DROP TABLE IF EXISTS orders.\\"OutboxMessages\\"; DROP INDEX IF EXISTS orders.\\"IX_Orders_CreatedAt_Id\\"; ` +
      `DELETE FROM orders.\\"__EFMigrationsHistory\\" WHERE \\"MigrationId\\" IN ('20261117222534_AddOrdersCreatedAtIdIndex', '20261124195117_AddOrdersOutbox');`);
    // Hold the history table's lock (as EF Core does during one migration) while the copies start, so they all wait.
    compose(`exec -d -T app-db psql -U admin -d db_online_shop -c "BEGIN; LOCK TABLE orders.\\"__EFMigrationsHistory\\" ` +
      `IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(${HOLD_LOCK_S}); COMMIT;"`);
    await sleep(1000);
    compose('up -d --no-build --no-deps --force-recreate app');
    allOk = (await round(`round ${i}`)) && allOk;
  }
} finally {
  compose('down -v --remove-orphans'); // the test project and ITS volumes only
}

console.log(allOk
  ? '\nPROOF OK: in every round the 3 copies started without a crash; one applied the migrations, the others waited.'
  : '\nPROOF FAILED: copies crashed while applying the same migrations at the same moment (Docker restarted them).');
process.exit(allOk ? 0 : 1);
