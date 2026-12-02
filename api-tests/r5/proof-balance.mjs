// Requirement 5, the proof: 500 requests are spread over the 3 copies of the API, and the system goes on when one
// copy is stopped in the middle.
//
//   node api-tests/r5/proof-balance.mjs        (from the project folder, with the whole Docker stack running)
//
// Part 1: 500 requests, 10 at a time, through nginx (http://localhost:3000). Every answer has an X-Instance header
//         (the copy's container ID, as in "docker ps"); the script counts them.
// Part 2: the same 500 requests again; after 150 of them it runs "docker stop" on one copy by itself. No request may
//         fail, and none may wait long.
// Part 3: it starts that copy again and measures how long until nginx sends it requests again.
import { execSync } from 'node:child_process';

const SITE = process.env.SITE ?? 'http://localhost:3000';
const PROJECT = process.env.COMPOSE_PROJECT ?? ''; // empty = the project of the current folder
const TOTAL = 500;
const CONCURRENCY = 10;

const docker = (args) => execSync(`docker ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const project = PROJECT ? `-p ${PROJECT} ` : '';

// The copies of the "app" service: container ID (12 characters, like X-Instance) -> container name.
const copies = Object.fromEntries(
  docker(`compose ${project}ps app --format "{{.ID}} {{.Name}}"`).split(/\r?\n/).filter(Boolean)
    .map((line) => line.split(' ')).map(([id, name]) => [id.slice(0, 12), name]),
);
const nameOf = (instance) => copies[instance?.slice(0, 12)] ?? instance;
if (Object.keys(copies).length < 3) {
  console.log(`Only ${Object.keys(copies).length} copies of app are running. Start them: docker compose up -d`);
  process.exit(1);
}

async function load(stopAt) {
  const answers = new Array(TOTAL).fill('');
  let next = 0;
  let failed = 0;
  let slowest = 0;
  let stopped = null;
  const started = performance.now();
  const worker = async () => {
    while (next < TOTAL) {
      const i = next++;
      if (i === stopAt) {
        stopped = Object.values(copies)[1];
        docker(`stop ${stopped}`);
        console.log(`   ... request ${i}: docker stop ${stopped}`);
      }
      const t0 = performance.now();
      try {
        const res = await fetch(`${SITE}/api/v1/products?page=1&pageSize=12`);
        await res.arrayBuffer();
        if (res.ok) answers[i] = nameOf(res.headers.get('x-instance'));
        else failed++;
      } catch {
        failed++;
      }
      slowest = Math.max(slowest, performance.now() - t0);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { answers, failed, slowest, ms: performance.now() - started, stopped };
}

/** Asks one request at a time until `name` (or all 3 copies, if no name) has answered. Returns the seconds it took. */
async function waitForCopies(name, seconds) {
  const seen = new Set();
  const started = performance.now();
  while (performance.now() - started < seconds * 1000) {
    try {
      const res = await fetch(`${SITE}/api/v1/products?page=1&pageSize=1`);
      await res.arrayBuffer();
      seen.add(nameOf(res.headers.get('x-instance')));
    } catch { /* nginx not ready */ }
    if (name ? seen.has(name) : seen.size >= 3) return (performance.now() - started) / 1000;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

function table(answers) {
  const parts = [0, 100, 200, 300, 400].map((from) => answers.slice(from, from + 100));
  const names = [...new Set(answers.filter(Boolean))].sort();
  console.log(`   ${'copy'.padEnd(22)}${'total'.padStart(7)}   ${['1-100', '101-200', '201-300', '301-400', '401-500'].map((h) => h.padStart(8)).join('')}`);
  for (const name of names) {
    const total = answers.filter((a) => a === name).length;
    console.log(`   ${name.padEnd(22)}${String(total).padStart(7)}   ${parts.map((p) => String(p.filter((a) => a === name).length).padStart(8)).join('')}`);
  }
}

console.log(`Copies of the API: ${Object.entries(copies).map(([id, name]) => `${name} (${id})`).join(', ')}\n`);

// A copy that was just started may need a few seconds before nginx sends it requests again (see part 3 below).
if ((await waitForCopies(null, 30)) === null) console.log('(not all 3 copies answer through nginx: the numbers below show it)\n');

console.log(`1. ${TOTAL} requests through nginx (${CONCURRENCY} at a time)`);
const one = await load(-1);
table(one.answers);
console.log(`   failed: ${one.failed}, time: ${Math.round(one.ms)} ms\n`);

console.log(`2. ${TOTAL} requests again, and one copy is stopped after 150 of them`);
const two = await load(150);
table(two.answers);
console.log(`   failed: ${two.failed}, slowest request: ${Math.round(two.slowest)} ms (with the fix in web/nginx.conf: 2 s at most)`);

console.log(`\n3. docker start ${two.stopped}: how long until nginx sends it requests again?`);
docker(`start ${two.stopped}`);
const back = await waitForCopies(two.stopped, 60);
console.log(back === null
  ? `   ${two.stopped} got no request within 60 s: nginx does not know it is back\n`
  : `   ${two.stopped} answered again after ${back.toFixed(1)} s\n`);

const even = Object.values(Object.groupBy(one.answers, (a) => a)).every((list) => list.length >= TOTAL / 5);
// "Without the user noticing": no failed request, and none that waited long (5 s is already very long).
const ok = new Set(one.answers).size === 3 && even && one.failed === 0 && two.failed === 0 && two.slowest < 5000
  && two.answers.slice(400).every((a) => a !== two.stopped) && back !== null;
const why = [
  two.slowest >= 5000 && `a request waited ${Math.round(two.slowest / 1000)} s while a copy was stopped (the user notices)`,
  back === null && 'the copy that came back got no requests',
].filter(Boolean).join('; ');
console.log(ok
  ? 'PROOF OK: the requests were spread over the 3 copies, stopping one lost no request and made nobody wait, and it came back.'
  : `PROOF FAILED: ${why || 'see the numbers above'}.`);
process.exitCode = ok ? 0 : 1;