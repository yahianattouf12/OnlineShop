// Requirement 6, the proofs: the dashboard numbers under load, one request followed by its correlation ID through
// every service, no secrets in the logs, and an alert that fires when a service is stopped.
//
//   node api-tests/r6/proof-observability.mjs        (from the project folder, with the whole Docker stack running)
//
// It reads Prometheus (http://localhost:9090), Loki through Grafana (http://localhost:3001, the admin login from
// .env) and Grafana's alert list. Part 4 stops one API copy for about a minute, then starts it again.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(readFileSync(new URL('../../.env', import.meta.url), 'utf8')
  .split(/\r?\n/).map((l) => l.match(/^(\w+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const SITE = process.env.SITE ?? 'http://localhost:3000';
const API = `${SITE}/api/v1`;
const PROMETHEUS = process.env.PROMETHEUS ?? 'http://localhost:9090';
const GRAFANA = process.env.GRAFANA ?? 'http://localhost:3001';
const PROJECT = process.env.COMPOSE_PROJECT_NAME ?? 'onlineshop';
const grafanaAuth = 'Basic ' + Buffer.from(`admin:${env.GRAFANA_ADMIN_PASSWORD}`).toString('base64');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return { body: text ? JSON.parse(text) : undefined, headers: res.headers };
}

/** One PromQL query, the current value(s). */
async function prom(query) {
  const res = await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(query)}`);
  if (!res.ok) throw new Error(`Prometheus -> ${res.status} (is it running? http://localhost:9090)`);
  return (await res.json()).data.result.map((r) => ({ labels: r.metric, value: Number(r.value[1]) }));
}

/** A LogQL query through Grafana's Loki data source (uid "loki"), the last 15 minutes. */
async function logs(query) {
  const end = Date.now() * 1e6;
  const start = end - 15 * 60 * 1e9;
  const url = `${GRAFANA}/api/datasources/proxy/uid/loki/loki/api/v1/query_range?limit=1000&start=${start}&end=${end}&query=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { Authorization: grafanaAuth } });
  if (!res.ok) throw new Error(`Grafana/Loki -> ${res.status} (Grafana on http://localhost:3001? GRAFANA_ADMIN_PASSWORD in .env?)`);
  return (await res.json()).data.result.flatMap((stream) => stream.values.map(([, line]) => ({ service: stream.stream.service, line })));
}

async function firingAlerts() {
  const res = await fetch(`${GRAFANA}/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false`, { headers: { Authorization: grafanaAuth } });
  if (!res.ok) throw new Error(`Grafana alerts -> ${res.status}`);
  return (await res.json()).map((a) => a.labels.alertname);
}

const check = (ok, text) => { results.push([ok, text]); console.log(`   ${ok ? 'OK ' : 'BAD'} ${text}`); };

// A new customer for this run (2 logins: the limit is 5 per minute).
const email = `observe-${Date.now()}@test.local`;
const password = `Observe-Pass-${Date.now()}!`;
await call('POST', '/auth/register', null, { email, password });
const login = await call('POST', '/auth/login', null, { email, password });
const token = login.body.accessToken;
const product = (await call('GET', '/products?page=1&pageSize=1')).body.items[0];

// ---------- 1. Load, then the dashboard's numbers ----------
console.log('1. 600 requests (and 10 orders), then the numbers Prometheus collected');
let next = 0;
await Promise.all(Array.from({ length: 10 }, async () => {
  while (next < 600) { next++; const r = await fetch(`${API}/products?page=1&pageSize=12`); await r.arrayBuffer(); }
}));
for (let i = 0; i < 10; i++) await call('POST', '/orders', token, { items: [{ productId: product.id, quantity: 1 }] });
await sleep(12000); // two scrapes (every 5 s)
const perCopy = await prom('sum by (instance_name) (increase(http_request_duration_seconds_count{job="api"}[1m]))');
const p95 = await prom('histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{job="api"}[1m])))');
const errors = await prom('(sum(rate(http_request_duration_seconds_count{job="api",code=~"5.."}[2m])) or vector(0)) / sum(rate(http_request_duration_seconds_count{job="api"}[2m]))');
const queue = await prom('rabbitmq_detailed_queue_messages_ready{queue="email.order-created"}');
const consumers = await prom('rabbitmq_detailed_queue_consumers{queue="email.order-created"}');
console.log(`   requests per copy (last minute): ${perCopy.map((r) => `${r.labels.instance_name}: ${Math.round(r.value)}`).join(', ')}`);
console.log(`   p95: ${(p95[0]?.value * 1000).toFixed(1)} ms, server errors: ${((errors[0]?.value ?? 0) * 100).toFixed(2)} %, emails waiting: ${queue[0]?.value}, workers: ${consumers[0]?.value}`);
check(perCopy.length === 3, 'Prometheus sees the 3 API copies, each with its own count');
check(p95.length === 1 && p95[0].value > 0, 'the p95 response time is computed');
check(queue.length === 1 && consumers[0]?.value === 3, 'RabbitMQ\'s queue numbers are collected (3 workers)');

// ---------- 2. One request, followed everywhere ----------
console.log('\n2. One order with its own correlation ID, then every log line that has it');
const cid = `proof-${Date.now()}`;
const order = await call('POST', '/orders', token, { items: [{ productId: product.id, quantity: 1 }] }, { 'X-Correlation-ID': cid });
check(order.headers.get('x-correlation-id') === cid, `the answer carries X-Correlation-ID: ${cid}`);
await sleep(10000); // the email is sent, and Alloy ships the lines to Loki
const lines = await logs(`{project="${PROJECT}"} |= "${cid}" | json | correlation_id="${cid}"`);
const services = [...new Set(lines.map((l) => l.service))].sort();
for (const service of services) {
  const first = lines.find((l) => l.service === service);
  console.log(`   ${service.padEnd(13)} ${lines.filter((l) => l.service === service).length} line(s), e.g. ${JSON.parse(first.line).message.slice(0, 80)}`);
}
check(['app', 'email-worker', 'inventory', 'web'].every((s) => services.includes(s)),
  'the same ID in nginx (web), the API (app), the inventory service (gRPC) and the email worker (RabbitMQ)');

// ---------- 3. No secrets in the logs ----------
console.log('\n3. The password and the token of the login above, searched in ALL the logs');
const leakedPassword = await logs(`{project="${PROJECT}"} |= "${password}"`);
const leakedToken = await logs(`{project="${PROJECT}"} |= "${token.slice(-40)}"`);
const leakedEmail = await logs(`{project="${PROJECT}"} |= "${email}"`);
check(leakedPassword.length === 0, `password: ${leakedPassword.length} lines`);
check(leakedToken.length === 0, `token: ${leakedToken.length} lines`);
check(leakedEmail.length === 0, `the full e-mail address: ${leakedEmail.length} lines (it is written as ${email[0]}***@test.local)`);

// ---------- 4. Stop a service: an alert fires ----------
const copies = execSync('docker compose ps app --format "{{.Name}}"', { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
const victim = copies[1] ?? copies[0];
console.log(`\n4. docker stop ${victim}: Grafana's alert "An API copy is down" must fire (30 s "for", checked every 10 s)`);
execSync(`docker stop ${victim}`, { stdio: 'ignore' });
const started = Date.now();
let fired = false;
while (Date.now() - started < 120000) {
  if ((await firingAlerts()).includes('An API copy is down')) { fired = true; break; }
  await sleep(5000);
}
console.log(fired ? `   fired after ${Math.round((Date.now() - started) / 1000)} s` : '   not fired within 2 minutes');
// Grafana waits a little (group_wait 10 s) before it emails. Started again too soon, the copy would be back before
// the email goes out, and no email would be sent at all. So: 20 more seconds, then start it.
if (fired) { await sleep(20000); console.log('   the "[FIRING:1] An API copy is down" email is in the mailbox now (Mailpit: http://localhost:8025)'); }
execSync(`docker start ${victim}`, { stdio: 'ignore' });
console.log(`   docker start ${victim} (a "Resolved" email follows in a minute or two)`);
check(fired, 'stopping a service fired an alert');

const ok = results.every(([pass]) => pass);
console.log(ok ? '\nPROOF OK' : '\nPROOF FAILED');
process.exitCode = ok ? 0 : 1;
