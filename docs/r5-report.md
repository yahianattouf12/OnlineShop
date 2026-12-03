# Requirement 5: Scaling & Load Distribution, results

Machine: one Windows PC, Docker Desktop. The API (`app`) runs as **3 copies**, the email worker as **3 workers**,
behind **nginx** (the `web` container) as the load balancer. Shared by all copies: PostgreSQL (`app-db`), **Redis**
(new in the main compose file), RabbitMQ, the inventory service, Soketi and the `uploads` volume.
All numbers below are from 26 November 2026, measured on the same stack before and after each fix (problem 5:
3 December 2026, found by a teammate on a real start).

## How to run it

```powershell
docker compose up -d                              # 3 x app, 3 x email-worker, redis, and the rest
node api-tests/r5/proof-balance.mjs               # 500 requests spread over 3 copies; stop one in the middle
node api-tests/r5/proof-hidden-problems.mjs       # a minute later: the outbox, a duplicate message, the login counter
node api-tests/r5/proof-migrations.mjs            # problem 5, in a separate test project (your data is not touched)
```

Or in the browser: log in as the admin, open **Scaling checks** (`/scaling-checks`). Commands for the demos by hand
(including problem 1 on an empty database): `api-tests/r5/r5-demo-commands.txt`.

## 1. How it works

```
 browser --:3000 / :8080--> web (nginx, round robin) --+--> app-1 --+
                                                        +--> app-2 --+--> PostgreSQL, Redis, RabbitMQ, inventory, Soketi
                                                        +--> app-3 --+
 every answer: X-Instance: <container ID>

 RabbitMQ "email.order-created" --> email-worker-1 / -2 / -3   (one message -> one worker; "sent" marks in Redis)
```

nginx (`web/nginx.conf`): an `upstream` with `server app:8080 resolve` (Docker's DNS gives the 3 addresses and is asked
again every 5 s), `proxy_connect_timeout 2s`, and `proxy_next_upstream error timeout http_502 http_503 http_504`
(a request that did not reach a copy goes to the next one; a POST that reached a copy is never repeated).
If the DNS list changes while a request waits for a stopped copy, nginx 1.27.5 answers 502 `no live upstreams`
instead of trying the next copy; `error_page 502 = @api_retry` sends a GET/HEAD once more, with the new list.

## 2. Why round robin

| Strategy | Result |
|---|---|
| Round robin (chosen) | Our requests are short and alike, the copies identical: 167 / 168 / 165 of 500. Stopping a copy: 0 failed. |
| Least connections | About the same spread, so nothing to gain. (Its 4 x 502 when a copy stopped were the DNS-change problem above, not least_conn: with `@api_retry`, 0 failed with both.) |
| IP hash | Every request from one PC (the demo) goes to ONE copy: no spread, and it hides problem 3 below. If that copy stops, its users move anyway. |

## 3. The proof: 500 requests, one copy stopped

After the fix (`node api-tests/r5/proof-balance.mjs`):

```
1. 500 requests through nginx (10 at a time)
   copy                    total      1-100 101-200 201-300 301-400 401-500
   onlineshop-app-1          167         34      33      34      32      34
   onlineshop-app-2          168         33      34      33      34      34
   onlineshop-app-3          165         33      33      33      34      32
   failed: 0

2. 500 requests again, and one copy is stopped after 150 of them
   onlineshop-app-1          226         33      41      52      49      51
   onlineshop-app-2           50         33      17       0       0       0
   onlineshop-app-3          224         34      42      48      51      49
   failed: 0, slowest request: 2019 ms

3. docker start onlineshop-app-2: answered again after 10.9 s
```

## 4. The hidden problems (one copy -> three copies)

| # | Problem | Before the fix | Why | Fix | After the fix |
|---|---|---|---|---|---|
| 1 | The admin is created 3 times at the first start | Empty database: **2 of 3 copies crashed** (`Exited`), `23505 duplicate key "IX_Users_Email"` | The 3 copies start together; each sees "no admin" and inserts one; the unique index lets one through, the others throw in a startup service and the process dies | `EnsureAdminAsync`: on the unique-index error (or an existing admin email), check again: if an admin exists now (made by another copy), all is well | **3 of 3 up**, exactly 1 admin (the race still happens: 8 x `23505` in the logs, handled) |
| 2 | Order emails sent 2 or 3 times | **30 orders -> 50 messages, 50 emails**; 10 orders -> 20 messages | Each copy runs `OutboxPublisher`; all read the same new rows in the same second and publish them | `SELECT ... FOR UPDATE SKIP LOCKED` in a transaction: a copy locks the rows it takes, the others skip them. Plus, in the worker, a "sent" mark per order in Redis (`SET NX`): a duplicate is acked without sending | **30 -> 30 messages, 30 emails**; 10 -> 10. A duplicate sent on purpose: `duplicates skipped +1, emails sent +0` |
| 3 | Login limit 15 instead of 5 | 20 wrong logins: **12 passed** before the first 429 (and one after it) | The fixed-window counter lived in each copy's memory: 5 per copy. And it counted nginx's address, not the user's | The counter moved to Redis (`INCR` + `EXPIRE`, one counter for all copies); `UseForwardedHeaders` gives the real address (nginx sets `X-Forwarded-For $remote_addr`) | 429 from the 6th try on, answered by 3 different copies |
| 4 | A stopped copy: requests wait a minute; a copy back with a new address gets nothing | Stopping one copy: 0 failed, but **the slowest request took 60,416 ms**. A copy started again with a new address: **0 of 300** requests (150 / 0 / 150) | A stopped container's address does not answer at all; nginx waits `proxy_connect_timeout` (60 s by default). And `proxy_pass http://app:8080` resolves the name only once, at startup | `upstream` + `resolve` (DNS every 5 s), `proxy_connect_timeout 2s`, `max_fails=1 fail_timeout=10s`, `proxy_next_upstream`, and one more try for a GET that nginx answered with 502 (`@api_retry`) | 0 failed, slowest **2,019 ms**; the copy is back after **10.9 s**; with a new address: 102 / **97** / 101 |
| 5 | Two copies apply the same migration | A database with **2 migrations missing** (from an older requirement): one copy crashed with `42P07 relation "OutboxMessages" already exists` (Docker restarted it). Forced race: **a crash in 3 of 3 rounds** | EF Core's PostgreSQL lock (`LOCK TABLE "__EFMigrationsHistory"`) lasts one transaction, and every migration is its own transaction. Between two migrations the lock is free for ~13 ms: a waiting copy takes it, reads the history and applies the second migration; the first copy then runs it again from its old list | `DatabaseMigrator.cs`: a PostgreSQL advisory lock (`pg_advisory_lock`) around the whole check-and-migrate, on one connection; after getting it, a copy checks again what is missing. No lock when nothing is missing | 0 restarts in 6 of 6 rounds (3 empty, 3 forced races): one copy applies, the others wait and find nothing left (`api-tests/r5/proof-migrations.mjs`) |

Checked and fine (they are "local" too, but shared or harmless):

| Kept locally | Why it is fine |
|---|---|
| Product images on disk | One `uploads` volume for the 3 copies (on several machines it would need shared storage: S3 / MinIO) |
| JWT signing key | From `.env`, the same in every copy |
| ETag (Requirement 3) | A hash of the JSON: the same data gives the same ETag on any copy |
| Data Protection keys | Per copy, but unused (no cookies, no antiforgery) |
| "Redis paused" flag in ProductsService | Per copy on purpose: each copy decides for itself whether Redis answers it |

## 5. What we observed

- The worker's `prefetch 1` (Requirement 4) already made the 3 workers share the queue fairly: 13 / 10 / 7 emails for 30 orders, 3 / 5 / 2 for 10.
- The duplicate check in the worker is "at least once" made safe: if a worker dies between sending and its ack, the message is delivered again and skipped. If it dies while sending, its `sending` mark expires after 2 minutes and another worker sends it.
- With 3 workers, retries can collide at the mail service's rate limit (Mailtrap's free plan: about one email per second). The retry delays now have random jitter (up to 1 s per attempt), so the workers do not retry at the same moment.
- `X-Instance` was missing on error answers (401) at first: the exception handler clears the headers. It is now added in `Response.OnStarting`.
- Redis down: logins and emails go on (the limit and the duplicate check are skipped, with a warning in the log). Logged, not hidden.
