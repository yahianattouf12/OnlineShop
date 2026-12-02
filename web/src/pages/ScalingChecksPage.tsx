import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type { Product } from '../api/types';
import { Icon } from '../components/Icon';
import { ResultView, seconds, timed, type Outcome, type Result, type Step } from '../components/LiveChecks';
import { Notice, PageHeader } from '../components/ui';

/**
 * Live proofs for Requirement 5 (scaling and load distribution), run from the admin account.
 * The API runs as 3 copies behind nginx (round robin); every answer has an X-Instance header with the copy's
 * name (the container ID that "docker ps" shows). The email workers write their numbers to Redis.
 * The same proofs as scripts: api-tests/r5/.
 */

interface EmailStats {
  sentBy: Record<string, number>;
  duplicatesSkipped: number;
}

interface ScalingStatus {
  instance: string;
  redisReachable: boolean;
  emails: EmailStats | null;
}

interface LoadResult {
  total: number;
  failed: number;
  byInstance: Record<string, number>;
  /** The copy that answered each request, in order ('' = failed). */
  answers: string[];
  slowestMs: number;
  ms: number;
}

interface Ctx {
  log: Step[];
  status: (label?: string) => Promise<ScalingStatus>;
  waitFor: (label: string, done: (s: ScalingStatus) => boolean, timeoutMs: number) => Promise<{ ok: boolean; status: ScalingStatus }>;
  product: () => Promise<Product>;
  customer: () => Promise<{ email: string; token: string }>;
  progress: (text: string) => void;
}

interface Check {
  id: string;
  title: string;
  proves: string;
  expected: string;
  /** Needs something done by hand (a container stopped): not part of "Run all". */
  setup?: ReactNode;
  run: (ctx: Ctx) => Promise<Outcome>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const short = (instance: string) => instance.slice(0, 12);
const totalSent = (s: ScalingStatus) => Object.values(s.emails?.sentBy ?? {}).reduce((a, b) => a + b, 0);
const skipped = (s: ScalingStatus) => s.emails?.duplicatesSkipped ?? 0;

/** Many small requests through nginx, `concurrency` at a time. Counts which copy answered (X-Instance). */
async function sendRequests(total: number, concurrency: number, pauseMs: number, onProgress?: (done: number) => void): Promise<LoadResult> {
  const answers: string[] = new Array(total).fill('');
  const byInstance: Record<string, number> = {};
  let next = 0;
  let failed = 0;
  let slowestMs = 0;
  const started = performance.now();
  const worker = async () => {
    while (next < total) {
      const i = next++;
      const t0 = performance.now();
      try {
        const res = await fetch('/api/v1/products?page=1&pageSize=12');
        await res.arrayBuffer();
        const instance = res.headers.get('x-instance') ?? '?';
        if (res.ok) {
          answers[i] = instance;
          byInstance[instance] = (byInstance[instance] ?? 0) + 1;
        } else failed++;
      } catch {
        failed++;
      }
      slowestMs = Math.max(slowestMs, performance.now() - t0);
      onProgress?.(i + 1);
      if (pauseMs) await sleep(pauseMs);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { total, failed, byInstance, answers, slowestMs, ms: performance.now() - started };
}

/** One bar per copy: how many requests it answered. */
function Bars({ counts, total }: { counts: Record<string, number>; total: number }) {
  return (
    <div className="stack gap-xs" style={{ marginTop: 'var(--space-sm)' }}>
      {Object.entries(counts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([instance, n]) => (
          <div key={instance} className="row gap-sm">
            <span className="mono body-sm" style={{ width: 120 }}>{short(instance)}</span>
            <div style={{ flex: 1, height: 14, borderRadius: 7, background: 'var(--color-canvas-soft)' }}>
              <div style={{ width: `${(100 * n) / total}%`, height: '100%', borderRadius: 7, background: 'var(--color-primary)' }} />
            </div>
            <span className="tabular body-sm" style={{ width: 90, textAlign: 'right' }}>
              {n} · {Math.round((100 * n) / total)}%
            </span>
          </div>
        ))}
    </div>
  );
}

/** The requests in 5 parts (1–100, 101–200, ...): a stopped copy drops to 0 in the later parts. */
function Parts({ result }: { result: LoadResult }) {
  const size = Math.ceil(result.total / 5);
  const instances = [...new Set(result.answers.filter(Boolean))].sort();
  const parts = Array.from({ length: 5 }, (_, p) => result.answers.slice(p * size, (p + 1) * size));
  return (
    <div style={{ overflowX: 'auto', marginTop: 'var(--space-sm)' }}>
      <table className="table body-sm tabular">
        <thead>
          <tr>
            <th>Copy</th>
            {parts.map((_, p) => (
              <th key={p}>
                {p * size + 1}–{Math.min((p + 1) * size, result.total)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {instances.map((instance) => (
            <tr key={instance}>
              <td className="mono">{short(instance)}</td>
              {parts.map((part, p) => {
                const n = part.filter((a) => a === instance).length;
                return (
                  <td key={p} style={n === 0 ? { color: 'var(--color-error-text)', fontWeight: 650 } : undefined}>
                    {n}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

async function placeOrders(ctx: Ctx, count: number) {
  const { token } = await ctx.customer();
  const product = await ctx.product();
  const results = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      timed(ctx.log, `Order ${i + 1} of ${count} (1 × ${product.name})`, '/orders', {
        method: 'POST',
        body: { items: [{ productId: product.id, quantity: 1 }] },
        token,
      }),
    ),
  );
  const bad = results.find((r) => r.status !== 201);
  if (bad) throw new Error(`Placing an order failed (${bad.status}). See the log below.`);
  return results.map((r) => String(r.body?.id));
}

const CHECKS: Check[] = [
  {
    id: 'balance',
    title: '500 requests are spread over the 3 copies',
    proves:
      'This page sends 500 requests (10 at a time) to the API through nginx. Every answer says which copy made it (the X-Instance header, the same ID as in "docker ps"). nginx takes turns (round robin).',
    expected: '3 copies, about a third each (≈167), no failed request',
    run: async (ctx) => {
      const result = await sendRequests(500, 10, 0);
      ctx.log.push({ label: '500 × GET /api/v1/products (10 at a time)', ex: { method: 'GET', url: '/api/v1/products?page=1&pageSize=12', status: 200 }, ms: result.ms });
      const copies = Object.keys(result.byInstance).length;
      const fair = Object.values(result.byInstance).every((n) => n >= result.total / 5);
      return {
        pass: copies === 3 && fair && result.failed === 0,
        summary:
          copies === 3
            ? `${copies} copies answered, ${result.failed} failed, in ${seconds(result.ms)}.`
            : `Only ${copies} cop${copies === 1 ? 'y' : 'ies'} answered. Are all 3 running? docker compose ps app`,
        steps: ctx.log,
        visual: <Bars counts={result.byInstance} total={result.total} />,
      };
    },
  },
  {
    id: 'failover',
    title: 'Stop a copy in the middle: the system goes on',
    proves:
      'The same 500 requests, slower (about 30 s), so you have time to stop one copy while they run. nginx sees that the copy does not answer (within 2 s), takes it out, and sends its requests to the other two.',
    expected: 'no failed request; the stopped copy drops to 0 in the later parts',
    setup: (
      <Notice tone="soft" icon="info" title="While it runs, in a terminal:">
        <span className="mono">docker stop onlineshop-app-2</span> (any one copy: <span className="mono">docker compose ps app</span> lists them). Afterwards:{' '}
        <span className="mono">docker start onlineshop-app-2</span>
      </Notice>
    ),
    run: async (ctx) => {
      ctx.progress('Now stop one copy: docker stop onlineshop-app-2');
      const result = await sendRequests(500, 2, 100, (done) => {
        if (done % 50 === 0) ctx.progress(`${done} of 500 sent. Stop one copy now if you have not: docker stop onlineshop-app-2`);
      });
      ctx.log.push({ label: '500 × GET /api/v1/products (2 at a time, a short pause after each)', ex: { method: 'GET', url: '/api/v1/products?page=1&pageSize=12', status: 200 }, ms: result.ms });
      const lastPart = result.answers.slice(400);
      const firstPart = result.answers.slice(0, 100);
      const stopped = [...new Set(firstPart.filter(Boolean))].filter((i) => !lastPart.includes(i));
      return {
        pass: result.failed === 0 && stopped.length > 0,
        summary:
          stopped.length === 0
            ? 'All copies answered until the end: no copy was stopped. Run it again and stop one while it runs.'
            : `${short(stopped[0])} stopped answering, and ${result.failed} of 500 requests failed. The slowest request took ${Math.round(result.slowestMs)} ms (nginx waits at most 2 s for a stopped copy, then tries the next one). Start it again: docker start onlineshop-app-2`,
        steps: ctx.log,
        visual: <Parts result={result} />,
      };
    },
  },
  {
    id: 'workers',
    title: '3 workers share the emails, one email per order',
    proves:
      'A temporary customer places 6 orders at once. Each order.created message goes to ONE of the 3 workers (RabbitMQ takes turns too). Each worker counts its sent emails in Redis.',
    expected: '6 emails sent, by more than one worker',
    run: async (ctx) => {
      const before = await ctx.status('Read the email numbers (before)');
      await placeOrders(ctx, 6);
      const { ok, status } = await ctx.waitFor('Wait until the workers have sent 6 emails', (s) => totalSent(s) - totalSent(before) >= 6, 90_000);
      const delta: Record<string, number> = {};
      for (const [worker, n] of Object.entries(status.emails?.sentBy ?? {})) {
        const d = n - (before.emails?.sentBy[worker] ?? 0);
        if (d > 0) delta[worker] = d;
      }
      const sent = totalSent(status) - totalSent(before);
      return {
        pass: ok && sent === 6 && Object.keys(delta).length > 1,
        summary: ok
          ? `${sent} emails for 6 orders, sent by ${Object.keys(delta).length} workers. See them at http://localhost:8025 (Mailpit).`
          : 'Not all 6 emails were sent within 90 s. Are the workers running? docker compose ps email-worker',
        steps: ctx.log,
        visual: <Bars counts={delta} total={Math.max(sent, 1)} />,
      };
    },
  },
  {
    id: 'duplicate',
    title: 'The same order twice: still one email',
    proves:
      'A customer places an order and its email is sent. Then the admin puts the same order.created event in the outbox AGAIN (as after a crash: "at least once"). The worker that gets it finds "sent" for this order in Redis and skips it.',
    expected: 'duplicates skipped +1, emails sent +0',
    run: async (ctx) => {
      const before = await ctx.status('Read the email numbers (before)');
      const [orderId] = await placeOrders(ctx, 1);
      const first = await ctx.waitFor('Wait for the first email', (s) => totalSent(s) > totalSent(before), 60_000);
      if (!first.ok) return { pass: false, summary: 'The first email was not sent within 60 s. Are the workers running?', steps: ctx.log };
      const dup = await timed(ctx.log, 'Send the same order.created again (Development only)', `/scaling-checks/duplicate-event/${orderId}`, { method: 'POST' });
      if (dup.status !== 202) return { pass: false, summary: `Could not send the duplicate (${dup.status}).`, steps: ctx.log };
      const second = await ctx.waitFor('Wait until a worker skips it', (s) => skipped(s) > skipped(first.status), 30_000);
      await sleep(2000);
      const after = await ctx.status('Read the email numbers (after)');
      const extra = totalSent(after) - totalSent(first.status);
      return {
        pass: second.ok && extra === 0,
        summary: second.ok
          ? `The duplicate was skipped (${skipped(after) - skipped(first.status)}), and ${extra} extra emails were sent. The customer got exactly one email.`
          : 'No worker reported a skipped duplicate within 30 s.',
        steps: ctx.log,
      };
    },
  },
  {
    id: 'login-limit',
    title: 'The login limit counts on all copies together',
    proves:
      'Wrong logins, one after another. nginx sends them to different copies, but the counter lives in Redis, so it is ONE counter: 5 tries per minute per address. (With a counter in each copy’s memory, it took 15.) Run it last: afterwards, logins from this PC wait up to a minute.',
    expected: '429 by the 6th try at the latest, answered by different copies',
    run: async (ctx) => {
      const email = `nobody.${Date.now()}@shop.test`;
      const answers: { status: number; instance: string }[] = [];
      for (let i = 1; i <= 7; i++) {
        const res = await timed(ctx.log, `Wrong login ${i}`, '/auth/login', { method: 'POST', body: { email, password: 'wrong-password' }, token: null });
        answers.push({ status: res.status, instance: res.headers['x-instance'] ?? '?' });
        ctx.log[ctx.log.length - 1].label += ` · copy ${short(res.headers['x-instance'] ?? '?')}`;
      }
      const first429 = answers.findIndex((a) => a.status === 429);
      const allAfter = first429 >= 0 && answers.slice(first429).every((a) => a.status === 429);
      const copies = new Set(answers.map((a) => a.instance)).size;
      return {
        pass: first429 >= 0 && first429 < 6 && allAfter && copies > 1,
        summary:
          first429 >= 0
            ? `Blocked from try ${first429 + 1} on (429), on ${copies} different copies. Earlier logins from this PC in the same minute count too.`
            : 'No 429 after 7 tries: the copies do not share the counter.',
        steps: ctx.log,
      };
    },
  },
];

const AUTOMATIC = CHECKS.filter((c) => !c.setup);

// ---------- The page ----------

function Tile({ label, value, note, tone }: { label: string; value: ReactNode; note?: ReactNode; tone?: 'success' | 'error' }) {
  return (
    <div className="queue-tile">
      <span className="caption muted">{label}</span>
      <span className={`queue-tile-value tabular ${tone ? `queue-tile-${tone}` : ''}`}>{value}</span>
      {note && <span className="caption muted">{note}</span>}
    </div>
  );
}

/** Asks often (about 3 times a second); nginx takes turns, so every running copy answers some of them. */
function StatusCard({ seen, status, error }: { seen: Record<string, number>; status: ScalingStatus | null; error: string | null }) {
  const now = Date.now();
  return (
    <div className="card stack gap-md" style={{ marginBottom: 'var(--space-lg)' }}>
      <div className="row gap-sm wrap" style={{ justifyContent: 'space-between' }}>
        <h2 className="title">Right now</h2>
        <span className="caption muted">asked about 3 times a second · each answer says which copy made it</span>
      </div>
      {error && (
        <Notice tone="error" icon="alert" title="Could not read the status.">
          {error}
        </Notice>
      )}
      <div className="queue-tiles">
        {Object.entries(seen)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([instance, at]) => {
            const quiet = now - at > 3000;
            return (
              <Tile
                key={instance}
                label={`API copy ${short(instance)}`}
                value={quiet ? 'Not answering' : 'Answering'}
                tone={quiet ? 'error' : 'success'}
                note={quiet ? `last answer ${Math.round((now - at) / 1000)} s ago` : 'just answered'}
              />
            );
          })}
        <Tile
          label="Redis (shared by the copies)"
          value={status ? (status.redisReachable ? 'Running' : 'Not answering') : '…'}
          tone={status ? (status.redisReachable ? 'success' : 'error') : undefined}
          note="login counter, email marks"
        />
        <Tile
          label="Order emails sent"
          value={status?.emails ? totalSent(status) : '—'}
          note="since Redis started, all workers (check 3 shows who sent what)"
        />
        <Tile label="Duplicates skipped" value={status?.emails ? skipped(status) : '—'} note="same order, second message" />
      </div>
    </div>
  );
}

export function ScalingChecksPage() {
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [status, setStatus] = useState<ScalingStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [progress, setProgress] = useState<Record<string, string>>({});
  const customerRef = useRef<{ email: string; token: string } | null>(null);
  const productRef = useRef<Product | null>(null);

  // The status card. The next request starts only after the last one answered (no pile-up when a copy is slow).
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const s = await api<ScalingStatus>('/scaling-checks/status');
        if (!stopped) {
          setStatus(s);
          setSeen((old) => ({ ...old, [s.instance]: Date.now() }));
          setStatusError(null);
        }
      } catch (err) {
        if (!stopped) setStatusError(err instanceof Error ? err.message : String(err));
      }
      if (!stopped) timer = setTimeout(read, 300);
    };
    read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  /** One temporary customer per visit: login is limited to 5 per minute, so it logs in once. */
  const makeCustomer = (log: Step[]) => async () => {
    if (customerRef.current) return customerRef.current;
    const email = `scaling.customer.${Date.now()}@shop.test`;
    const password = `Checks-${crypto.randomUUID()}`;
    const reg = await timed(log, `Create a temporary customer (${email})`, '/auth/register', { method: 'POST', body: { email, password }, token: null });
    if (reg.status !== 201) throw new Error(`Creating the temporary customer failed (${reg.status}).`);
    const login = await timed(log, 'Log in as that customer', '/auth/login', { method: 'POST', body: { email, password }, token: null });
    if (login.status === 429) throw new Error('Login is limited to 5 attempts per minute. Wait a minute and run the check again.');
    if (login.status !== 200) throw new Error(`Logging in the temporary customer failed (${login.status}).`);
    customerRef.current = { email, token: String(login.body?.accessToken) };
    return customerRef.current;
  };

  /** A product with stock, so the orders are accepted (the admin tops the stock up if it is low). */
  const pickProduct = (log: Step[]) => async () => {
    if (productRef.current) return productRef.current;
    const list = await timed(log, 'Pick a product', '/products?page=1&pageSize=1', { token: null });
    const product = ((list.body?.items ?? []) as Product[])[0];
    if (!product) throw new Error('There are no products. Add one (or run the seed) first.');
    const details = await timed(log, `Read the stock of ${product.name}`, `/products/${product.id}`, { token: null });
    const stock = details.body?.stock as number | null | undefined;
    if (stock == null) throw new Error('The inventory service is not answering, so orders cannot reserve stock. Start it: docker compose start inventory');
    if (stock < 20) {
      const put = await timed(log, `Top the stock of ${product.name} up to 100`, `/products/${product.id}/stock`, { method: 'PUT', body: { quantity: 100 } });
      if (put.status !== 200) throw new Error(`Setting the stock failed (${put.status}).`);
    }
    productRef.current = product;
    return product;
  };

  const run = async (check: Check) => {
    setResults((r) => ({ ...r, [check.id]: { running: true } }));
    setProgress((p) => ({ ...p, [check.id]: '' }));
    const log: Step[] = [];
    const read = () => api<ScalingStatus>('/scaling-checks/status');
    const ctx: Ctx = {
      log,
      status: async (label = 'Read the numbers') => (await timed(log, label, '/scaling-checks/status')).body as unknown as ScalingStatus,
      waitFor: async (label, done, timeoutMs) => {
        const started = performance.now();
        let current = await read();
        while (!done(current) && performance.now() - started < timeoutMs) {
          await sleep(500);
          current = await read();
        }
        const ok = done(current);
        log.push({ label: `${label}${ok ? '' : ' (timed out)'}`, ex: { method: 'GET', url: '/api/v1/scaling-checks/status (every 0.5 s)', status: 200 }, ms: performance.now() - started });
        return { ok, status: current };
      },
      product: pickProduct(log),
      customer: makeCustomer(log),
      progress: (text) => setProgress((p) => ({ ...p, [check.id]: text })),
    };
    try {
      const outcome = await check.run(ctx);
      setResults((r) => ({ ...r, [check.id]: { running: false, outcome } }));
    } catch (err) {
      setResults((r) => ({ ...r, [check.id]: { running: false, error: err instanceof Error ? err.message : String(err) } }));
    } finally {
      setProgress((p) => ({ ...p, [check.id]: '' }));
    }
  };

  const runAll = async () => {
    for (const check of AUTOMATIC) await run(check);
  };

  const finished = Object.values(results).filter((r) => r.outcome);
  const passed = finished.filter((r) => r.outcome!.pass).length;
  const busy = Object.values(results).some((r) => r.running);

  return (
    <main className="main main-medium">
      <PageHeader
        title="Scaling checks."
        lead="Requirement 5, live: the API runs as 3 copies behind nginx, and 3 email workers share one queue. Each check calls the real system."
        actions={
          <button type="button" className="btn btn-primary" onClick={runAll} disabled={busy}>
            <Icon name="play" size={16} />
            Run all
          </button>
        }
      />

      <StatusCard seen={seen} status={status} error={statusError} />

      <p className="caption muted" style={{ marginBottom: 'var(--space-lg)' }}>
        “Run all” runs the checks that need nothing by hand (1, 3, 4 and 5); check 2 needs a terminal. The orders are placed by a temporary customer
        this page creates; their emails arrive in Mailpit (http://localhost:8025). The same proofs as scripts:
        <span className="mono"> node api-tests/r5/proof-balance.mjs</span> and <span className="mono">node api-tests/r5/proof-hidden-problems.mjs</span>.
      </p>

      {finished.length > 0 && (
        <div style={{ marginBottom: 'var(--space-lg)' }}>
          <Notice
            tone={passed === finished.length ? 'success' : 'soft'}
            icon={passed === finished.length ? 'shield' : 'alert'}
            title={`${passed} of ${finished.length} checks passed.`}
          />
        </div>
      )}

      <ol className="list stack gap-md">
        {CHECKS.map((check, index) => (
          <li key={check.id} className="card check">
            <div className="check-head">
              <span className="squircle" style={{ width: 36, height: 36, fontWeight: 650 }}>
                {index + 1}
              </span>
              <div className="stack gap-xs grow">
                <h2 className="title">{check.title}</h2>
                <p className="body-sm muted">{check.proves}</p>
                <span className="caption muted">
                  Expected: <span className="strong" style={{ color: 'var(--color-ink)' }}>{check.expected}</span>
                </span>
              </div>
              <button type="button" className="btn btn-soft btn-sm" onClick={() => run(check)} disabled={busy}>
                Run
              </button>
            </div>
            {check.setup}
            {progress[check.id] && (
              <Notice tone="soft" icon="info" title="Waiting for you.">
                {progress[check.id]}
              </Notice>
            )}
            {results[check.id] && <ResultView result={results[check.id]} />}
          </li>
        ))}
      </ol>
    </main>
  );
}
