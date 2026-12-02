// Requirement 5, the hidden problems: what broke when one copy became three, measured after the fix.
//
//   node api-tests/r5/proof-hidden-problems.mjs        (from the project folder, with the whole Docker stack running)
//
// 1. The outbox: every copy runs the publisher. Before the fix, 30 orders gave 50 emails. Now: N orders -> N messages.
// 2. The workers: the same order arrives twice -> the second one is skipped (Redis remembers "sent").
// 3. The login limit: one counter in Redis for the 3 copies. Before the fix, 12-15 wrong logins got through.
// (The 4th problem, the admin created 3 times at the first start, needs an empty database: see r5-demo-commands.txt.)
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(readFileSync(new URL('../../.env', import.meta.url), 'utf8')
  .split(/\r?\n/).map((l) => l.match(/^(\w+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const SITE = process.env.SITE ?? 'http://localhost:3000';
const RABBIT = process.env.RABBIT ?? 'http://localhost:15672';
const API = `${SITE}/api/v1`;
const ORDERS = 10;
const rabbitAuth = 'Basic ' + Buffer.from(`${env.RABBITMQ_USER}:${env.RABBITMQ_PASSWORD}`).toString('base64');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method, path, token, body) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}
const login = async (email, password) => (await call('POST', '/auth/login', null, { email, password })).accessToken;

/** How many messages RabbitMQ has put into the email queue since it started. */
async function published() {
  const res = await fetch(`${RABBIT}/api/queues/%2F/email.order-created`, { headers: { Authorization: rabbitAuth } });
  if (!res.ok) throw new Error(`RabbitMQ management API -> ${res.status} (is RabbitMQ up? port 15672?)`);
  return (await res.json()).message_stats?.publish ?? 0;
}

/** The workers' numbers (in Redis), read through the API. null = that endpoint is not built yet (before part ه). */
async function status(admin) {
  const res = await fetch(`${API}/scaling-checks/status`, { headers: { Authorization: `Bearer ${admin}` } });
  return res.status === 404 ? null : res.json();
}
const sent = (s) => Object.values(s?.emails?.sentBy ?? {}).reduce((a, b) => a + b, 0);
const skipped = (s) => s?.emails?.duplicatesSkipped ?? 0;

async function waitUntil(check, what, seconds = 90) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await check()) return true;
    await sleep(500);
  }
  console.log(`   (timed out waiting for: ${what})`);
  return false;
}

// A new customer for every run, so the result is not mixed with old orders. 2 logins: the limit allows 5.
const email = `scaling-proof-${Date.now()}@test.local`;
const password = 'Proof-Pass-123!';
await call('POST', '/auth/register', null, { email, password });
const customer = await login(email, password);
const admin = await login(env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
const product = (await call('GET', '/products?page=1&pageSize=1')).items[0];
await call('PUT', `/products/${product.id}/stock`, admin, { quantity: 1000 });

// ---------- 1. The outbox and the 3 workers ----------
console.log(`1. ${ORDERS} orders at the same moment (3 copies of the API publish the outbox, 3 workers send)`);
const publishedBefore = await published();
const before = await status(admin);
const orders = await Promise.all(Array.from({ length: ORDERS }, () =>
  call('POST', '/orders', customer, { items: [{ productId: product.id, quantity: 1 }] })));
if (before) await waitUntil(async () => sent(await status(admin)) - sent(before) >= ORDERS, `${ORDERS} emails`);
// RabbitMQ's management numbers lag a few seconds behind: wait until they show the orders, then a bit more,
// so a late duplicate would show up too.
await waitUntil(async () => (await published()) - publishedBefore >= ORDERS, 'RabbitMQ to count the messages', 30);
await sleep(5000);
const after = await status(admin);
const messages = (await published()) - publishedBefore;
console.log(`   messages put into the queue: ${messages} (orders: ${ORDERS})`);
let outboxOk = messages === ORDERS;
if (after) {
  const emails = sent(after) - sent(before);
  const byWorker = Object.entries(after.emails?.sentBy ?? {})
    .map(([worker, n]) => [worker, n - (before.emails?.sentBy[worker] ?? 0)]).filter(([, n]) => n > 0);
  console.log(`   emails sent: ${emails}, by ${byWorker.length} workers: ${byWorker.map(([w, n]) => `${w}: ${n}`).join(', ')}`);
  outboxOk = outboxOk && emails === ORDERS;
} else {
  console.log('   (the emails per worker are counted from part ه on; for now: look in Mailtrap or "docker compose logs email-worker")');
}

// ---------- 2. The same order twice ----------
console.log('\n2. The same order.created a second time (as after a crash)');
let duplicateOk = false;
const dupBefore = await status(admin);
if (!dupBefore) {
  console.log('   not built yet (part ه): skipped');
} else {
  await call('POST', `/scaling-checks/duplicate-event/${orders[0].id}`, admin);
  const skippedIt = await waitUntil(async () => skipped(await status(admin)) > skipped(dupBefore), 'the duplicate to be skipped', 30);
  await sleep(2000);
  const dupAfter = await status(admin);
  console.log(`   duplicates skipped: +${skipped(dupAfter) - skipped(dupBefore)}, emails sent: +${sent(dupAfter) - sent(dupBefore)}`);
  duplicateOk = skippedIt && sent(dupAfter) === sent(dupBefore);
}

// ---------- 3. The login limit ----------
console.log('\n3. Wrong logins (the 2 logins above count too: 5 per minute per address, on all copies together)');
const tries = [];
for (let i = 1; i <= 7; i++) {
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `nobody-${Date.now()}@test.local`, password: 'wrong-password' }),
  });
  tries.push({ status: res.status, instance: res.headers.get('x-instance') });
}
console.log(`   ${tries.map((t, i) => `${i + 1}: ${t.status} (${t.instance})`).join('\n   ')}`);
const first429 = tries.findIndex((t) => t.status === 429);
const limitOk = first429 >= 0 && first429 <= 3 && tries.slice(first429).every((t) => t.status === 429)
  && new Set(tries.map((t) => t.instance)).size > 1;

console.log('');
console.log(outboxOk ? 'OK  1. one message and one email per order' : 'BAD 1. duplicates or missing emails');
console.log(duplicateOk ? 'OK  2. the duplicate was skipped' : 'BAD 2. the duplicate was not skipped');
console.log(limitOk ? 'OK  3. the 3 copies share one login counter' : 'BAD 3. the login counter is not shared');
const ok = outboxOk && duplicateOk && limitOk;
console.log(ok ? 'PROOF OK' : 'PROOF FAILED');
if (limitOk) console.log('\nLogins from this PC are now blocked for up to a minute (that was the point of part 3).');
process.exitCode = ok ? 0 : 1;