# Requirement 6: Monitoring & Observability, results

Machine: one Windows PC, Docker Desktop, the Requirement 5 setup (3 API copies, 3 email workers) plus
**Prometheus 3.16.0**, **Loki 3.7.11**, **Grafana Alloy 1.22.0** and **Grafana 13.3.2**.
All numbers below are from 9 December 2026. The alert emails go to the **Mailpit** container (http://localhost:8025),
the same test mail server as the order emails.

## How to run it

```powershell
docker compose up -d                              # the shop + prometheus, loki, alloy, grafana
node api-tests/r6/proof-observability.mjs         # load, one request traced, no secrets, an alert on a stopped service
```

Grafana: http://localhost:3001 (admin / `GRAFANA_ADMIN_PASSWORD` from `.env`), dashboard "OnlineShop: is the system OK?".
Prometheus: http://localhost:9090. Demo commands by hand: `api-tests/r6/r6-demo-commands.txt`.

## 1. How it works

```
 every service --> one JSON object per log line (stdout) --> Alloy (Docker logs) --> Loki --+
 app x3: GET /metrics (prometheus-net) ----------------------+                              |
 rabbitmq: :15692/metrics/detailed (per queue) ---------------+--> Prometheus (every 5 s) ---+--> Grafana
                                                                                               |   dashboard,
 correlation ID: nginx ($request_id) -> X-Correlation-ID -> API (AsyncLocal)                  |   log search,
                 -> gRPC metadata "x-correlation-id" -> inventory (AsyncLocalStorage)          |   4 alert rules
                 -> outbox event + AMQP correlation_id -> email worker                          +--> email (SMTP)
```

## 2. The dashboard (one page: "is the system OK?")

| Panel | Query (PromQL) |
|---|---|
| Requests per copy | `sum by (instance_name) (rate(http_request_duration_seconds_count{job="api"}[1m]))` |
| p95 vs average | `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[1m])))` |
| Server errors (5xx) | 5xx requests / all requests, last 2 minutes |
| Email queue | `rabbitmq_detailed_queue_messages_ready{queue="email.order-created"}`, unacked, DLQ |
| Follow one request | LogQL: `{project=~".+"} \|= "$cid" \| json \| correlation_id="$cid"` |

Under load (600 requests + 10 orders): 233 / 235 / 230 requests per copy in the last minute, p95 14.9 ms, 0 % server errors.
nginx's JSON access log agrees: 205 / 205 / 204 for the 600-request run.

## 3. The alerts (Grafana, by email)

Every alert sent a `[FIRING:1] ...` email and, once the service was back, a `[RESOLVED] ...` email.

| Alert | Rule | Why this threshold | Measured |
|---|---|---|---|
| An API copy is down | fewer than 3 copies `up` for 30 s | normal is 3; one missing = no spare left. 30 s ignores a quick restart | fired 40 s and 45 s after `docker stop` (two runs) |
| No email worker is running | 0 consumers for 30 s | no confirmation is sent at all | fired 42 s after `docker compose stop email-worker` |
| The email queue is filling up | over 20 messages ready for 1 min | normal is 0-5 (a real mail service sends about 1 email/s); a short burst of 10-15 clears by itself and must not page anyone | fired 77 s after the stop (25 orders) |
| Server errors above 5% | 5xx / all > 5 % over 2 min, for 1 min, only above 0.2 requests/s | 5 in 100 failing on our side is an incident; 1 error out of 3 requests at night is not. 4xx (wrong password) is the client's, not counted | fired 105 s after `docker compose stop inventory` (orders answer 503) |

## 4. One request, one ID, every service

Order placed with `X-Correlation-ID: proof-1796788066474`; Loki returned lines from `web` (1), `app` (9: the gRPC call,
the order, the outbox publish, the SQL commands), `inventory` (2: `Reserve ... reserved 1 product(s)`,
`Reserve done`) and `email-worker` (1: `Email for order ... sent to o***@test.local`).

## 5. No secrets in the logs

After a login, Loki was searched for the password, the last 40 characters of the token and the full e-mail address:
**0 lines** each. Protection is in one place (the JSON formatter): fields named like password/token/secret are
`[REDACTED]`, e-mail addresses are shortened (`n***@test.local`), anything that looks like a JWT is removed. Request
bodies and headers are never logged; EF Core logs parameters as `?`; nginx's JSON access log has no
`Authorization`, cookies or bodies.

## 6. What we observed

- `SMTP_FROM` is "Name <address>"; Grafana refuses that at startup. Grafana gets its own `ALERT_FROM` (an address only).
- prometheus-net publishes 144 metric families (660 lines per copy) by default, mostly .NET internal counters. With
  `SuppressDefaultMetrics` (event counters, meters, debug): 12 families, 56 lines.
- The outbox publish of an order often runs on another API copy than the request (it is a background job). It still
  logs the request's correlation ID, because the ID is saved inside the event.
- The "Warnings and errors" panel showed at once a warning nobody had noticed since Requirement 1:
  `Failed to determine the https port for redirect` (`app.UseHttpsRedirection()`; behind nginx there is no HTTPS inside
  the container). Small, but exactly what monitoring is for.
- `correlation_id` is a field inside the JSON line, not a Loki label: one label value per request would create
  millions of streams (high cardinality).
- The first proof run showed one copy with only 5 requests in the last minute (the others about 205), although nginx's
  log shows 205 / 205 / 204. The copies had just been restarted, and on that copy the products endpoint got its first
  requests ever: a new time series. `increase()` cannot count a series' first value (it does not know it started at 0),
  so it only saw the last few requests. A second run, with every series already there, gave 233 / 235 / 230. Lesson: right
  after a restart, compare copies over a few minutes, not over the first one.
