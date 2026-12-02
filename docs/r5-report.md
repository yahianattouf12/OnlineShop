# Requirement 5: Scalability & Load Distribution, results

Machine: one Windows PC, Docker Desktop. The API runs as **3 copies** (`app`, `deploy.replicas: 3`) behind **nginx**
(the `web` container), and the email worker runs as **3 workers** (`email-worker`, `deploy.replicas: 3`) on the same
RabbitMQ queue. What the copies must share lives in shared services: PostgreSQL, **Redis** (now in
`docker-compose.yml`), RabbitMQ and the inventory service. Mail: a local Mailpit container (http://localhost:8025).
The "before" numbers are from `api-tests/r5/before-fixing.txt`; the "after" numbers were measured again on
2 December 2026 on an empty database.

## How to run it

```powershell
docker compose up -d --build                    # 3 copies of the API, 3 workers, nginx, redis, ...
docker compose --profile seed run --rm seed     # the demo catalog (once; the second proof needs products)
node api-tests/r5/proof-balance.mjs             # proof 1 and 2: 500 requests, then stop a copy
node api-tests/r5/proof-hidden-problems.mjs     # proof 3: the hidden problems, after the fix
node api-tests/r5/proof-migrations.mjs          # proof 4: 3 copies migrating one database (its own test database)
```

Or in the browser: log in as the admin and open **Scaling checks** (`/scaling-checks`). Commands for the demos by
hand: `api-tests/r5/r5-demo-commands.txt`.

## 1. How it works

```
                                 +--> app-1 --+
 browser --> nginx (web, :3000) -+--> app-2 --+--> PostgreSQL   (orders, users, products, outbox)
            round robin          +--> app-3 --+--> Redis        (product cache, login counter, "email sent" marks)
            /app/ --> Soketi                  +--> RabbitMQ  --> queue "email.order-created"
                                              +--> inventory (gRPC)          |   one message -> ONE worker
                                                                             v
                                              email-worker-1 / -2 / -3  --SMTP--> Mailpit
```

- Every answer has an `X-Instance` header with the container ID of the copy that made it. The proofs count it.
- The copies keep nothing for themselves. The JWT is checked with the shared key (no server session), images go to
  one shared `uploads` volume, the product cache is Redis (or nothing), and live updates go through Soketi, not
  through the API copies.

## 2. The load balancer: why round robin

nginx `upstream api` uses no method name, which is **round robin**: copy 1, copy 2, copy 3, copy 1, ...

| Method | How it chooses | For this shop |
|---|---|---|
| **Round robin** (chosen) | the next copy in turn | Our requests are short and alike (product list, product details, orders: tens of ms), and the 3 copies are identical. Taking turns gives each copy the same share, with no state in nginx. Measured: 167 / 167 / 166 of 500. |
| Least connections | the copy with the fewest open requests | Pays off when requests take very different times (big uploads, slow reports), because a slow copy gets fewer new requests. We have no such requests. With short requests it behaves almost like round robin, and the counts are only nginx's own. It is a one-line change (`least_conn;`) if long requests appear. |
| IP hash | the same client IP always goes to the same copy | Rejected, see below. |

**What is wrong with sending a client always to the same copy (IP hash, "sticky sessions")?**

1. **Uneven load.** Many users behind one IP (a university network, a company NAT, a mobile operator) all land on
   one copy. In our own test all 500 requests come from one PC, so IP hash would send **all 500 to one copy**
   and the other two would do nothing.
2. **Failure is not hidden.** When that copy stops, its clients lose whatever it kept for them, and are moved to
   another copy anyway.
3. **It hides bugs.** If something is kept in one copy's memory (a counter, a cache, a session), it seems to work,
   because the same client always comes back to the same copy. The bugs in part 5 stay invisible until a copy dies.
   Round robin brings them out at once, and that is how we found them.
4. **Adding or removing a copy moves clients** from one copy to another, so the "stickiness" breaks anyway.
5. We do not need it: login is a JWT (no server session), and WebSockets go to Soketi, not to the API.

## 3. Continuity: a stopped copy is not noticed

- `resolver 127.0.0.11 valid=5s` and `server app:8080 resolve`: nginx asks Docker's DNS every 5 s for the addresses
  of all copies, so a copy that stops, starts again or gets a new address is noticed.
- `proxy_connect_timeout 2s`: a stopped container does not answer at all. nginx would wait **60 s** by default
  (hidden problem 5). Now it waits 2 s and then...
- `proxy_next_upstream error timeout http_502 http_503 http_504` (3 tries): ...sends the request to the next copy.
  nginx never repeats a POST that already reached a copy, because that could place an order twice.
- `max_fails=1 fail_timeout=10s`: a copy that failed once gets no requests for 10 s.
- `error_page 502 = @api_retry`: if the list of copies changed during those 2 s, nginx answers 502 "no live
  upstreams" at once. A **GET/HEAD** is then sent once more; a POST is not.
- Docker `restart: unless-stopped` starts a crashed copy again (a `docker stop` for the demo is not undone).

### Proofs 1 and 2 (`node api-tests/r5/proof-balance.mjs`)

```
1. 500 requests through nginx (10 at a time)
   copy                    total      1-100 101-200 201-300 301-400 401-500
   onlineshop-app-1          167         34      33      33      34      33
   onlineshop-app-2          167         33      34      33      33      34
   onlineshop-app-3          166         33      33      34      33      33
   failed: 0, time: 273 ms

2. 500 requests again, and one copy is stopped after 150 of them
   ... request 150: docker stop onlineshop-app-2
   copy                    total      1-100 101-200 201-300 301-400 401-500
   onlineshop-app-1          225         33      42      50      50      50
   onlineshop-app-2           50         33      17       0       0       0
   onlineshop-app-3          225         34      41      50      50      50
   failed: 0, slowest request: 2010 ms

3. docker start onlineshop-app-2: how long until nginx sends it requests again?
   onlineshop-app-2 answered again after 10.9 s

PROOF OK
```

Before the nginx fix, the same test lost no request either, but **one request waited 60 491 ms**: the user notices.

## 4. Three workers on one queue: one email per order

- RabbitMQ gives each message to **one** of the consumers on the queue (`prefetch 1`, ack only after the email is
  sent, from Requirement 4). So the work is shared, and if a worker stops, its unacked message goes back to the queue
  and another worker sends it.
- But delivery is **at least once**: the same `order.created` can arrive twice (the outbox published it again after
  a crash, or a worker sent the email and died before its ack). With 3 workers, two of them could each get a copy.
- `SentEmails` (in `Shop.EmailWorker`) keeps a mark per order in Redis, shared by the 3 workers:
  `shop:email:order-confirmation:{orderId}`
  - `SET ... NX` = `"sending"` (2 min): atomic, so only one worker can claim an order.
  - After the email: `"sent"` (7 days), **before** the ack, so a redelivery after this is skipped.
  - Another worker is still `"sending"`: wait 1 s and put the message back. If that worker died, its mark expires
    and the email is sent once.
  - Failed 4 times (to the DLQ): the mark is removed, so a message moved back from the DLQ is sent.
  - Redis down: send anyway. A rare duplicate is better than a lost confirmation.
- Retries got a random extra wait (jitter, up to 1 s per attempt). Otherwise 3 workers that fail at the same moment
  (a mail server's rate limit) would all retry at the same moment and fail again.

Measured today: 10 orders at once, **10 emails, split 3 / 3 / 4** over the 3 workers. Mailpit held exactly 10 emails,
none twice. With **one worker stopped**, 10 more orders were sent by the other two (**5 / 5**), none lost.

## 5. The hidden problems: what worked on one copy and broke on three

We ran 3 copies, tried every feature, and looked for anything kept *inside* one copy (memory, files, disk) or done
by *every* copy when it should be done once.

| # | What happened with 3 copies | Why | Fix | Before | After |
|---|---|---|---|---|---|
| 1 | Every order was published to RabbitMQ **3 times** (3 confirmation emails) | Each copy runs `OutboxPublisher`; all 3 read the same new rows in the same second | `SELECT ... FOR UPDATE SKIP LOCKED` in a transaction: each row is taken by exactly one copy, the others skip it (`OutboxPublisher.cs`) | 30 messages for 10 orders | 10 messages, 10 emails |
| 2 | A repeated `order.created` sent a **second email** | At-least-once delivery, now to 3 workers | The `"sending"`/`"sent"` marks in Redis (part 4) | duplicate not skipped | duplicates skipped +1, emails +0 |
| 3 | The brute-force limit (5 logins per minute per IP) allowed **15** | The counter was in each copy's memory (ASP.NET rate limiter), and round robin spreads the tries | The counter is in Redis: `INCR` + `EXPIRE NX` (`RateLimitingSetup.cs`). Also `UseForwardedHeaders`, so the copies see the user's IP and not nginx's | 7 wrong logins: 7 x `401` | the 6th try of the minute on any copy: `429` |
| 4 | On an empty database, **2 of the 3 copies crashed** at start | All 3 saw "no admin yet" and inserted it; the unique index let one in, the other two threw `ConflictException` | A unique-index conflict is fine if the admin now exists (`UsersService.EnsureAdminAsync`) | `r5fresh-app-2/3: Exited` | all 3 `Up` |
| 5 | When a copy was stopped, some requests **hung for 60 s** | nginx's default connect timeout to an address that does not answer | 2 s timeout, next copy, DNS every 5 s, GET retry (part 3) | slowest request 60 491 ms | slowest 2 010 ms |
| 6 | On a database with **2 missing migrations**, one copy **crashed at start** (`42P07: relation "OutboxMessages" already exists`) | Every copy applies the missing migrations at start. EF Core's lock for PostgreSQL lasts one transaction, and each migration is its own transaction: between two migrations another copy can read an out-of-date list and run the same one | One PostgreSQL **advisory lock** around the whole check-and-migrate (`DatabaseMigrator.cs`) | `app-2: 1 restart` | 8 rounds: 0 restarts, one copy applies, the others wait |

Checked and already fine: product images (one shared `uploads` volume), the product cache (Redis, never memory),
JWT (stateless, one shared key), live updates (Soketi).

### Problem 6 in detail: three copies migrating the database at once

When a copy starts, `DatabaseMigrator` (one per module: users, products, orders, notifications) asks the database
which migrations are missing and applies them, before the copy accepts requests. It found this problem on a real
start: the database was from before Requirement 4, so 2 orders migrations were missing (the Requirement 3 index and
the Requirement 4 outbox). The lines of the two copies, in time order:

```
app-2  | Applying 2 migration(s) for OrdersDbContext: 20261117222534_AddOrdersCreatedAtIdIndex, 20261124195117_AddOrdersOutbox
app-2  | Applying migration '20261117222534_AddOrdersCreatedAtIdIndex'.
app-1  | Applying migration '20261124195117_AddOrdersOutbox'.          <- app-1 came in between app-2's two migrations
app-2  | Applying migration '20261124195117_AddOrdersOutbox'.
app-2  | Unhandled exception. Npgsql.PostgresException (0x80004005): 42P07: relation "OutboxMessages" already exists
         (docker inspect: onlineshop-app-2 RestartCount=1; Docker started it again, the second time nothing was missing)
```

- **Why EF Core's own lock did not stop it:** for PostgreSQL it is `LOCK TABLE "__EFMigrationsHistory" IN ACCESS
  EXCLUSIVE MODE`, and such a lock ends with its transaction. Every migration is its own transaction, so between
  app-2's two migrations the lock was free for a few milliseconds. app-1 read the list of missing migrations at that
  moment ("the outbox is missing") and created the table first; app-2 then ran the same `CREATE TABLE` and crashed.
- **It is rare:** the window is a few milliseconds, and it needs at least 2 missing migrations. It happened on a cold
  first start; 14 test rounds without the fix did not hit it. That is what makes it a hidden problem: it shows up on
  a deploy, not in a test.
- **The fix:** `pg_advisory_lock(5150001)`, a PostgreSQL lock on a number that one **connection** holds until it lets
  go, around the whole "which are missing? apply them" step. One copy applies everything; the others wait, then ask
  again and find nothing left to do. If the copy holding the lock dies, PostgreSQL closes its connection and drops the
  lock: nobody waits forever. A normal restart with nothing missing does not take the lock at all.
- **Same idea as the other fixes:** let the shared service decide who does the work once (the outbox:
  `SKIP LOCKED`; the emails: Redis `SET NX`; the admin: the unique index; the migrations: an advisory lock).
- Another way would be a separate one-time "migrate" container that runs before the 3 copies; that changes more
  files for the same result.

Proof (`node api-tests/r5/proof-migrations.mjs`, a separate test project with its own database, removed at the end):

```
1. EMPTY database, 3 copies started together (3 rounds)
   round 1   app-1: 0 restart(s) | app-2: 0 restart(s) | app-3: 0 restart(s)  OK
             applied by: app-2   waited, then nothing left: app-1
   ...
2. OUTDATED database (2 orders migrations missing), 3 copies started together (5 rounds)
   round 1   app-1: 0 restart(s) | app-2: 0 restart(s) | app-3: 0 restart(s)  OK
             applied by: app-2   waited, then nothing left: app-1
   ...
PROOF OK: in every round the 3 copies started without a crash; one applied the migrations, the others waited.
```

In every round exactly one copy applied the migrations. A copy listed under "waited" started while the first was still
migrating; a copy that started after it finished found nothing missing and did not need the lock.

### Proof 3 (`node api-tests/r5/proof-hidden-problems.mjs`)

```
1. 10 orders at the same moment (3 copies of the API publish the outbox, 3 workers send)
   messages put into the queue: 10 (orders: 10)
   emails sent: 10, by 3 workers: 6b1e7496e4c8: 3, 56cf505989e3: 3, 94919f3d635d: 4

2. The same order.created a second time (as after a crash)
   duplicates skipped: +1, emails sent: +0

3. Wrong logins (the 2 logins above count too: 5 per minute per address, on all copies together)
   1: 401 (5cf9c83a080a)
   2: 429 (c5b997c2d88e)
   ...
   7: 429 (5cf9c83a080a)

OK  1. one message and one email per order
OK  2. the duplicate was skipped
OK  3. the 3 copies share one login counter
PROOF OK
```

(The `429` comes after 1 try here, not 3, because an earlier run's logins were still inside the same minute: the
counter is shared, which is the point.)

## 6. What we observed

- Round robin gives each copy exactly a third (167 / 167 / 166), in every block of 100 requests.
- A stopped copy costs at most one 2-second wait for the requests that were going to it, and it gets requests again
  about 10 s after it starts (5 s DNS refresh + the 10 s `fail_timeout`).
- A POST that was waiting for the stopped copy while the DNS list changed can get a `502`. We accept that: sending
  it again could place an order twice. A GET is retried.
- The 3 copies run the outbox publisher together, and `SKIP LOCKED` spreads the rows over them, so publishing also
  scales.
- On an empty database the start-up log shows `fail:` lines. They are expected: EF Core looks for its migration
  history table before it exists, and one or two copies log the `23505` duplicate admin that is now handled.
- Run the proofs from **PowerShell**. From Git Bash, `docker compose build` refused with "additional privileges
  requested" (the builder misreads the Git Bash environment); the same command works from PowerShell.
- Redis is now needed by the API and the workers. If Redis is down, the shop keeps working: logins are not limited,
  emails are sent without the duplicate check (both are logged as warnings).
