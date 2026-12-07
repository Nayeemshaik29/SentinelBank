Back to the [README](../README.md). This walkthrough was written day by day during the 12-day build, so it is long. Each section shows commands you can run against the live system.

# Walkthrough: what you can try today

Start the infrastructure (above), install the shared library once, then run eight services in separate terminals (a ninth terminal, `cd frontend && npm install && npm start`, gives you the actual Angular UI at `http://localhost:4200` instead of curl — see [Angular app](#angular-app-day-9) below):

```bash
./mvnw -q -pl common install
```

```bash
cd services/auth-service && ./mvnw spring-boot:run
```

```bash
cd services/account-service && ./mvnw spring-boot:run
```

```bash
cd services/transaction-service && ./mvnw spring-boot:run
```

```bash
cd services/partner-bank-service && ./mvnw spring-boot:run
```

```bash
cd services/fraud-service && ./mvnw spring-boot:run
```

```bash
cd services/notification-service && ./mvnw spring-boot:run
```

```bash
cd services/audit-service && ./mvnw spring-boot:run
```

```bash
cd services/api-gateway && ./mvnw spring-boot:run
```

Everything goes through the gateway on `http://localhost:8080`. The gateway strips `/api`, so `/api/auth/login` reaches the auth service as `/auth/login`.

| Request (via the gateway) | Who can call it | What it does |
|---|---|---|
| `POST /api/auth/register` | anyone | Creates a `CUSTOMER` account (KYC starts as `PENDING`) |
| `POST /api/auth/login` | anyone | Returns a 15-minute access token and a 7-day refresh token |
| `POST /api/auth/refresh` | anyone with a refresh token | Swaps it for a new pair; the old refresh token dies |
| `POST /api/auth/logout` | anyone with a refresh token | Revokes that refresh token |
| `GET /api/auth/me` | any signed-in user | Returns your profile |

Two demo accounts are created on first start (local development only, switch off with `SEED_DEMO_USERS=false`):
`customer@sentinelbank.dev` and `analyst@sentinelbank.dev`, both with the password `Demo#12345` (override with `SEED_PASSWORD`).

```bash
curl -s -X POST http://localhost:8080/api/auth/login -H 'Content-Type: application/json' -d '{"email":"customer@sentinelbank.dev","password":"Demo#12345"}'
```

Who may reach which path is decided in one place, the gateway:

| Path | Access |
|---|---|
| `/api/auth/register`, `login`, `refresh`, `logout`, `/actuator/health` | public |
| `/api/fraud/**`, `/api/audit/**` | `ANALYST` only |
| `/api/transfers/**`, `/api/ai/**` | `CUSTOMER` only |
| everything else | any signed-in user |

notification-service has no gateway route at all: it has no customer- or analyst-facing API, only a
background Kafka consumer (see below).

### Accounts and the ledger (Day 3)

| Request (via the gateway) | Who can call it | What it does |
|---|---|---|
| `POST /api/accounts` | any signed-in user | Opens an account (`{"currency":"USD"}`), balance starts at 0 |
| `GET /api/accounts` | any signed-in user | Lists your own accounts |
| `GET /api/accounts/{id}` | owner, or an `ANALYST` | Balance and status. A non-owner gets `404`, not `403`, so an account's existence is never leaked |
| `GET /api/accounts/{id}/ledger` | owner, or an `ANALYST` | Every debit and credit, newest first |

Balances are a whole number of the smallest currency unit (`balanceMinor`, cents for USD), never a float. Two demo accounts (USD 5,000.00 and USD 10,000.00) are seeded under a fixed placeholder owner id, for trying the ledger with curl or Postman before a real registered customer opens one; disable with `SEED_DEMO_ACCOUNTS=false`.

**Debit and credit are not reachable through the gateway or by any customer.** They live at `POST /internal/accounts/{id}/debit` and `/credit`, directly on the account service's own port (`8082`) — a completely different path from `/accounts/**`, so no gateway route can ever forward to them. Only transaction-service calls them (below), passing:
- `referenceId`: the idempotency key. The same debit request repeated any number of times moves money exactly once and returns the same result.
- `amountMinor`: must be positive.

```bash
# this is exactly what transaction-service does: call account-service directly, not through the gateway
curl -s -X POST http://localhost:8082/internal/accounts/<accountId>/debit \
  -H 'Content-Type: application/json' \
  -d '{"referenceId":"txn-123","amountMinor":2500,"description":"groceries"}'
```

Two guarantees worth knowing about, both proven by tests running 10-16 threads at once against a real PostgreSQL container:
- **Optimistic locking** (`@Version`): concurrent debits on the same account never lose an update. The loser of a write race is retried automatically in a fresh transaction, up to 10 times.
- **Idempotency**: whether a debit is retried sequentially (a client resending after a timeout) or arrives from several threads at the exact same instant (a genuine race), the same `referenceId` results in exactly one ledger entry and one balance change. A debit and its later compensating credit (Day 6's saga reversal) deliberately share one `referenceId`, distinguished only by entry type.

### Transfers (Day 4)

| Request (via the gateway) | Who can call it | What it does |
|---|---|---|
| `POST /api/transfers` | `CUSTOMER` only, needs an `Idempotency-Key` header | Debits `fromAccountId` and creates a transfer. Returns `201` for a new transfer, `200` if the same idempotency key was already used |
| `GET /api/transfers` | any signed-in user | Lists your own transfers |
| `GET /api/transfers/{id}` | owner, or an `ANALYST` | The transfer's current status and, if it failed, why |

```bash
curl -s -X POST http://localhost:8080/api/transfers \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: a-client-generated-uuid' \
  -d '{"fromAccountId":"<accountId>","toAccountId":"PARTNER-ACC-1","amountMinor":2500}'
```

What happens, in order, on every `POST /transfers` — this is the sequence diagram above, now actually running:
1. **Replay check.** An idempotency key already on file returns that transfer unchanged; nothing is debited again. The same key with a *different* request body is rejected with `409 IDEMPOTENCY_KEY_REUSED`, since silently reusing someone's stale key for a new transfer would be a real bug worth surfacing loudly.
2. **Ownership check.** Transaction-service calls account-service's own `GET /accounts/{id}` directly (not through the gateway), forwarding the caller's identity so account-service's existing ownership rule applies unchanged. An account that doesn't exist or isn't yours: `404`, and no transfer row is created at all — a request that could never succeed leaves no record.
3. **Debit.** A transfer is written as `PENDING` (its own committed transaction) before this call, so it is durable before anything remote is attempted. The debit itself never holds a database transaction open across the network call.
4. **Outcome.** Success writes `DEBITED` and an outbox row (below) in one transaction. A business rejection (for example `INSUFFICIENT_FUNDS`) or an unreachable account-service writes `FAILED` with the reason, in its own transaction. Either way, `POST /transfers` returns `201 Created` — a resource was created, whatever its outcome — with the transfer's real status in the body, never a bare HTTP error, so there is always an audit trail of what was attempted.

**The transactional outbox, for real.** The row that becomes a `transfer.initiated` Kafka message is written to `transaction.outbox_events` in the exact same database transaction that flips the transfer to `DEBITED` — so a crash between the two is impossible; either both happened or neither did. Check it yourself:

```bash
docker exec sentinelbank-postgres psql -U sentinel -d sentinelbank \
  -c "select event_type, payload, published_at from transaction.outbox_events where aggregate_id = '<transferId>'"
```

**Retrying the debit call is safe**, specifically because it targets an idempotent endpoint (Day 3): a `5xx` from account-service is retried automatically (Resilience4j, 3 attempts) and, if it keeps happening, the circuit breaker opens so requests fail fast instead of piling onto a struggling service — but a `4xx` business rejection (insufficient funds, account not found) is never retried, since retrying a permanent rejection would only waste time and could trip the breaker on ordinary customer traffic.

### The outbox publisher (Day 5)

A separate poller (`OutboxPublisher`, `@Scheduled` every 500ms) is what actually turns an outbox row into a Kafka message — deliberately decoupled from the request that created it, so a Kafka outage never blocks a transfer from being accepted. The `POST /transfers` response above already returns before this runs; the row just waits in the table until the next poll.

```bash
# watch the real event arrive on the real topic
docker exec sentinelbank-kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server localhost:9092 --topic transfer.initiated --from-beginning --property print.key=true
```

```json
{"eventId":"a769ecea-...","type":"transfer.initiated","aggregateId":"2f2609c5-...",
 "occurredAt":"2026-09-22T06:47:05.691Z","correlationId":"77f41ebf-...",
 "payload":{"transferId":"2f2609c5-...","fromAccountId":"3a89191e-...","toAccountId":"PARTNER-2","amountMinor":750,"currency":"USD"}}
```

Three things worth knowing:
- **The Kafka message key is the account id** (`fromAccountId`), decided by `transaction-service` when it writes the outbox row, not derived by the publisher. This is what the README's architecture diagram means by "key = accountId": every event for one account lands on the same partition, so a fraud rule or a balance projection that reads them in order always sees them in the order they really happened, while different accounts still process in parallel across partitions.
- **The event id is the outbox row's own id**, not a fresh one minted at publish time. If the process crashes after Kafka has the message but before the row is marked published, the next poll resends it with the exact same `eventId` — a downstream idempotent consumer (Day 6 onward, the same pattern account-service already uses for debits) recognizes and skips the duplicate instead of double-processing it.
- **A poll cycle never republishes an already-published row** and never lets one bad row block the others in the same batch — each send is independent, and a failure is simply left for the next cycle to retry.

### Partner Bank and saga completion (Day 6)

This is where the saga actually finishes: partner-bank-service (port 8084) consumes `transfer.initiated`, "credits" the counterparty in its own mock ledger, and publishes `transfer.completed` or `transfer.failed`. Transaction-service consumes that result and either completes the transfer or compensates it — the debit is reversed, and the customer's money comes back.

```bash
# demoable, deterministic failure trigger: no shared state, no flag to flip
curl -s -X POST http://localhost:8080/api/transfers \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H 'Content-Type: application/json' -H 'Idempotency-Key: try-a-failure' \
  -d '{"fromAccountId":"<accountId>","toAccountId":"FAIL-anything","amountMinor":2000}'
# a few hundred ms later:
curl -s http://localhost:8080/api/transfers/<id> -H "Authorization: Bearer $ACCESS_TOKEN"
# {"status":"REVERSED", ...} — and the account balance is back to what it was before the transfer
```

Any `toAccountId` starting with `FAIL-` (configurable, `sentinelbank.partner-bank.failure-trigger-prefix`) is rejected by the mock partner bank; everything else is credited. This is what lets the compensation path be demoed on command instead of by chance, with no shared toggle to coordinate or forget to reset.

**partner-bank-service's own record**, for verification (not reachable through the gateway):

```bash
curl -s http://localhost:8084/internal/partner-credits/<transferId>
# {"transferId":"...","toAccountId":"FAIL-anything","outcome":"REJECTED", ...}
```

What happens on `transfer.failed`, matching the compensation sequence diagram above:
1. `DEBITED -> COMPENSATING` (its own committed transaction, before anything remote is attempted).
2. A credit request to account-service, **for the exact same amount, reusing the original transfer id as the reference** — the same idempotent-by-reference debit/credit design from Day 3, so this call is just as safe to retry as the original debit.
3. `COMPENSATING -> REVERSED`, once the credit succeeds.

If the credit call itself fails after Resilience4j's retries are exhausted, that exception is left to propagate out of the Kafka listener on purpose: the container's own error handler (below) treats the delivery as failed and retries it through the same two-tier mechanism as everything else. The transfer stays visibly `COMPENSATING` (via `GET /transfers/{id}`) until it resolves — nothing is silently lost.

**Retry, then a dead-letter topic — for real this time.** Day 5 only ever published; this is the first thing in the project that actually *consumes*. Every consumer (partner-bank-service on `transfer.initiated`, transaction-service on `transfer.completed`/`transfer.failed`) is wired with two tiers:

```mermaid
flowchart LR
    A["Main topic<br/>3 fast retries"] -- "still failing" --> B["<code>.retry</code> topic<br/>3 slower retries"]
    B -- "still failing" --> C["<code>.dlt</code> topic<br/>parked for a human"]
    A -- "succeeds" --> D([Done])
    B -- "succeeds" --> D
```

A malformed message, a database blip, an unknown transfer id — anything that makes the listener throw — is retried a few times in place, then a few times more from the `.retry` topic, and only then does it land on `.dlt`. A poison message never blocks the partition behind it, and it is never silently dropped either. Watch it happen:

```bash
docker exec sentinelbank-kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server localhost:9092 --topic transfer.initiated.dlt --from-beginning --property print.headers=true
```

**Idempotent by design, not by luck.** partner-bank-service keys on `transferId` (unique in its own table): redelivering the same `transfer.initiated` — whether Kafka's own at-least-once redelivery or the outbox publisher resending after a crash — never credits twice and never publishes a second result event. Transaction-service's result consumer reads the transfer's *current* status before doing anything: a redelivered `transfer.completed` on an already-`COMPLETED` transfer is a no-op, and a redelivered `transfer.failed` mid-compensation resumes correctly rather than crediting the account a second time.

Security details worth knowing:

- **Passwords** are stored as BCrypt hashes. **Refresh tokens** are random and single-use; only their SHA-256 hash is stored. Presenting an already-used refresh token is treated as theft and revokes every session of that user.
- **Identity for services:** after checking the JWT, the gateway passes the caller on as `X-User-Id`, `X-User-Email` and `X-User-Roles` headers, and first deletes any such headers the client tried to send.
- **Rate limits:** 10 login/register/refresh calls per minute per IP, and 120 requests per minute per signed-in user. Over the limit you get `429` with a `Retry-After` header.
- **Failures:** a service that is down gives `503` and a slow one gives `504`, instead of a generic `500`.
- **Tracing:** one `X-Correlation-Id` is created (or kept) at the gateway and appears in the logs of every service the request touches.
- Both services must share the same `JWT_SECRET`. The built-in default is for local development only.

### Fraud detection (Day 7)

fraud-service (port 8085, MongoDB) watches `transfer.initiated` in its own consumer group — a separate copy of every message from the one partner-bank-service consumes, which is exactly what lets settlement and fraud detection happen in parallel off the same event, neither blocking the other. **This is detection, not prevention**: rules run after the transfer has already happened, so a flagged transfer is never blocked or delayed — stated here plainly rather than implied, per the trade-off below.

Four independent rules, any number of which can fire on one transfer (all reasons land on one case, not one case per rule):

| Rule | Fires when |
|---|---|
| `LARGE_AMOUNT` | the amount is at or above a threshold (default $5,000.00) |
| `ROUND_AMOUNT` | the amount is an exact multiple of a threshold (default $1,000.00) — a classic structuring/testing signal |
| `VELOCITY` | this transfer is the 3rd or later from the same account within a rolling window (default 5 minutes) |
| `NEW_BENEFICIARY` | the sending account has never sent to this destination before |

```bash
# a demo-friendly, deterministic way to trip two rules at once: $6,000.00 is both large and round
curl -s -X POST http://localhost:8080/api/transfers \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H 'Content-Type: application/json' -H 'Idempotency-Key: trip-fraud-demo' \
  -d '{"fromAccountId":"<accountId>","toAccountId":"PARTNER-DEMO","amountMinor":600000}'

# as an analyst:
curl -s http://localhost:8080/api/fraud/cases -H "Authorization: Bearer $ANALYST_ACCESS_TOKEN"
# [{"transferId":"...","reasons":["LARGE_AMOUNT","ROUND_AMOUNT","NEW_BENEFICIARY"],"status":"OPEN",...}]
```

`GET /api/fraud/cases` is gateway-routed and restricted to `ANALYST` (see the [roles table](../README.md#user-flows)) — a `CUSTOMER` token gets `403`. Every case is visible to every analyst; there is no per-analyst filtering, unlike account or transfer ownership.

**Idempotent without a multi-document transaction.** This MongoDB is a single instance, not a replica set, so the multi-document transactions the SQL services rely on aren't available here. Idempotency instead comes from giving both `FraudCase` and a second, internal `ProcessedTransfer` record the transfer id as their own `_id` — MongoDB rejects a duplicate `_id` on its own, so each write is individually safe to repeat. `ProcessedTransfer` is written **last**, deliberately: its absence after a crash is exactly what tells a retry "this transfer wasn't fully handled, evaluate and (re)write it" — so a crash between opening the case and recording it as processed self-heals on the next redelivery instead of losing the case or duplicating it. The velocity and new-beneficiary rules query this same `ProcessedTransfer` history directly, so it doubles as the rule engine's memory of what it has already seen.

Same two-tier retry-then-DLT wiring as every other consumer in the project (own consumer group `fraud-service`, so a poison `transfer.initiated` message here has no effect on partner-bank-service's or anyone else's processing of the same topic).

### Notification and Audit (Day 8)

Two more independent consumer groups off the same `transfer.*` events, neither one able to slow down or break the saga, fraud detection, or each other.

**notification-service** (port 8086, PostgreSQL) consumes `transfer.completed` and `transfer.failed` and emails the transfer's owner — MailHog locally, at `http://localhost:8025`. Resolving *who* to email takes two internal, service-to-service calls the event itself doesn't carry: `fromAccountId` → `ownerId` (a new `GET /internal/accounts/{id}` on account-service) → email address (a new `GET /internal/users/{id}` on auth-service), the same `/internal/**`, network-boundary-trusted pattern as account-service's existing debit/credit endpoints.

```bash
# after driving a transfer to completion or failure (see above), check what was sent:
curl -s http://localhost:8025/api/v2/messages | python3 -m json.tool   # MailHog's own inbox
curl -s http://localhost:8086/internal/notifications/<transferId>      # this service's own record
# {"transferId":"...","recipientEmail":"customer@sentinelbank.dev","type":"TRANSFER_COMPLETED","sentAt":"..."}
```

Idempotent by `transferId` (unique in `notification_log`, the same SQL pattern as every other idempotent write in this project) — but with one honestly-stated trade-off the others don't make: the email send happens *before* the row is recorded, not after. A crash in between means a redelivery finds no record, resolves the recipient again, and sends a second email. For a notification, "at least once" is an acceptable risk in a way it would never be for a debit or a credit — the cost of getting it wrong is a duplicate email, not duplicated money.

**audit-service** (port 8087, MongoDB) consumes all three topics — `transfer.initiated`, `transfer.completed`, `transfer.failed` — in one listener, and keeps a complete, append-only trail. There is no update or delete endpoint anywhere in this service, on purpose: an audit trail that could be edited after the fact would not be one.

```bash
# as an analyst, one transfer's whole story, in order:
curl -s http://localhost:8080/api/audit/events/<transferId> -H "Authorization: Bearer $ANALYST_ACCESS_TOKEN"
# [{"eventType":"transfer.initiated",...}, {"eventType":"transfer.completed",...}]

# or the general feed, newest first:
curl -s http://localhost:8080/api/audit/events -H "Authorization: Bearer $ANALYST_ACCESS_TOKEN"
```

Unlike fraud-service's typed payload records, audit-service deliberately deserializes each event's payload as a generic map rather than one of transaction-service's, partner-bank-service's or fraud-service's own payload shapes — an audit trail's job is to preserve what was actually sent, not to interpret it, so it does not need three separate copies of three services' payload records to cover three topics with one listener. Idempotent the same way fraud-service is (Mongo's own `_id` uniqueness), keyed by the envelope's own `eventId` rather than the transfer id, since one transfer legitimately produces more than one audit record.

Gateway access for both follows the established back-office model: `/api/audit/**` is `ANALYST`-only, same as `/api/fraud/**`. notification-service has no gateway route at all — it has no API for a person to call, only a Kafka consumer.

## Angular app (Day 9)

One Angular app (not two, per the plan's scope decisions), standalone components, signals, zoneless — the modern Angular 22 default, no `zone.js` in the dependency tree at all. `cd frontend && npm install && npm start` and it's at `http://localhost:4200`, talking straight to the gateway.

**Routing mirrors the role split everywhere else in this project**: `authGuard` sends anyone without a valid session to `/login`, remembering where they were headed (`?redirectTo=`) so signing in lands them back there instead of on the generic home page. `roleGuard(['CUSTOMER'])` and `roleGuard(['ANALYST'])` then split the authenticated area exactly the way the gateway's own `SecurityConfig` does — a customer who types `/analyst/fraud-cases` into the address bar gets a friendly "not available for your role" page, not a broken screen or a raw 403 from the API.

| Route | Who | What |
|---|---|---|
| `/login`, `/register` | anyone | Sign in, or register then auto-login (register itself returns no tokens — see auth-service's `AuthController` — so the form signs in immediately after with the same credentials) |
| `/accounts` | `CUSTOMER` | List accounts, open a new one, expand any account to see its ledger |
| `/transfers` | `CUSTOMER` | The transfer form (generates its own `Idempotency-Key` per submission) and transfer history |
| `/analyst/fraud-cases` | `ANALYST` | Every open fraud case, reasons and amount |
| `/analyst/audit-events` | `ANALYST` | The recent audit feed, or look up one transfer's complete story by id |

A few things worth knowing about how it talks to the backend:

- **The JWT is the only source of truth for identity in the browser too.** `AuthService` decodes the access token's own claims (`sub`, `email`, `roles`) for routing and the header — the same claims the gateway itself trusts — rather than keeping a separately-fetched profile in sync. `GET /auth/me` exists and is used, but only where the fuller profile (full name, KYC status) actually needs to be shown.
- **A transfer settles asynchronously** (the saga runs over Kafka, same as every other day), so right after `POST /transfers` returns `DEBITED`, the transfers page polls a few times, a second apart, until every visible transfer reaches a terminal status — the badge flips from `DEBITED` to `COMPLETED` (or to `REVERSED`, with the failure reason in the amount badge's tooltip) live, with no manual refresh needed.
- **Refresh tokens are single-use** (see the Security details above), so a functional `HttpInterceptorFn` makes sure a burst of requests that all land after the access token expires triggers exactly one `/auth/refresh` call, not one per request — every request that hits a 401 while a refresh is already in flight waits on that same refresh instead of firing its own (a second concurrent refresh would revoke the first one's brand-new token before it was ever used).
- **Every error is read from the same RFC 9457 shape** every service in this project already reports errors in (`common`'s `GlobalExceptionHandler`, and the gateway's own `ProblemResponses`) — one small `friendlyErrorMessage()` helper covers a business rejection, a validation failure, the gateway's `429`/`503`/`504`, and a plain network failure, so every form in the app shows a real, specific error instead of a generic "something went wrong."

## Hardening and integration tests (Day 10)

Days 1-9 already left every service with a solid integration test suite, written alongside each feature rather than deferred — by Day 10 the plan's own checklist (idempotent replay, optimistic-lock concurrency, outbox-to-Kafka, saga failure/undo) was already covered: account-service's `AccountLedgerServiceTests` runs concurrent debits against a real PostgreSQL and asserts no lost update; transaction-service's `TransferApiTests` and `OutboxPublisherTests` cover idempotency key replay (sequential and concurrent) and exactly-once outbox publication; `TransferResultListenerTests` (in both transaction-service and fraud/notification/audit-service's own listener tests) cover redelivery safety across the board. Day 10's real, honest gap was narrower: **nothing had ever proven the circuit breaker half of resilience4j** — every existing test proved `@Retry` (a failing call, retried, then a clean failure), never that enough consecutive failures actually **opens** the breaker, stops calls from reaching a struggling service at all, and **recovers** once it's healthy again.

Two new tests close that gap — `AccountServiceClientResilienceTests`, one in transaction-service (the synchronous debit call) and one in notification-service (resolving a transfer's recipient) — each driving the real client directly against a stub that starts failing, with the breaker's window sized down for the test (the real `sliding-window-size: 20` / `minimum-number-of-calls: 10` from application.yaml is right for production traffic, not for tripping a breaker deterministically in a handful of calls):

```bash
cd services/transaction-service && ../../mvnw test -Dtest=AccountServiceClientResilienceTests
```

Both prove the same three things: enough failures open the circuit; a call made while it's open is rejected **locally** — the stub's own call counter is asserted not to move, proving the request never went over the network at all; and once the downstream service is healthy again, the breaker's half-open trial call succeeds and closes it.

**The live drill — killing Partner Bank for real**, the plan's own "done when" for this day, run against the actual running system, not a test:

```bash
# 1. All 8 services up, a transfer sent normally — POST /transfers debits synchronously and returns 201
# 2. Kill partner-bank-service (the only consumer of transfer.initiated)
kill <partner-bank-service pid>

# 3. Send another transfer — it's still accepted and still debits (the debit and the outbox write happen
#    in transaction-service's own database transaction, entirely independent of partner-bank-service)
curl -s -X POST http://localhost:8080/api/transfers -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: chaos-drill' \
  -d '{"fromAccountId":"<id>","toAccountId":"PARTNER-CHAOS-DRILL","amountMinor":150000}'
# {"status":"DEBITED",...} — and it stays exactly there, checked repeatedly, for as long as Partner Bank is down

# 4. Confirm the message is durably queued, not lost, not retried into a DLT (partner-bank-service is
#    down, not failing — Kafka just holds it):
docker exec sentinelbank-kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group partner-bank-service
# Consumer group 'partner-bank-service' has no active members.
# ... transfer.initiated  1  21  22  1  ...   <- lag of exactly the one message sent while it was down

# 5. Restart partner-bank-service — no other command, no manual re-trigger
cd services/partner-bank-service && ./mvnw spring-boot:run
```

What happened next, entirely on its own: partner-bank-service rejoined the consumer group, the lag drained to 0, and the transfer moved straight to `COMPLETED` — the audit trail shows `transfer.initiated` and `transfer.completed` about 50 seconds apart, exactly the length of the outage. **fraud-service was never affected at all**: it processed the same `transfer.initiated` event and opened its case within a second of the original request, because it is a completely independent consumer group on the same topic — partner-bank-service's downtime never touched it. notification-service, by contrast, correctly waited the full 50 seconds for the real `transfer.completed` event before sending its email, rather than guessing. One outage, four consumer groups, each behaving exactly as its own design says it should.

Resilience4j's settings themselves (`sliding-window-size: 20`, `minimum-number-of-calls: 10`, `failure-rate-threshold: 50`, `wait-duration-in-open-state: 10s`, `ignore-exceptions` excluding 4xx business rejections from ever tripping the breaker) were reviewed for this day rather than changed — they were already sound, identical across transaction-service and notification-service, and now actually proven by a test instead of just declared in YAML.

## Spending assistant (Day 11)

`ai-agent-service` (port 8088) adds a read-only chat assistant, backed by Spring AI and a local Ollama model (`llama3`), that can answer questions about the caller's own accounts and recent transfers — and nothing else. It is deliberately the smallest, most defensive service in the system: it has no database of its own, cannot write to any other service, and every layer between the customer's question and the model's answer exists to keep it that way.

**Why deterministic tool calls, not LLM function-calling.** The plan called for "tools" (`getBalance`, `getRecentTransactions`) the model can invoke. Spring AI supports that natively — but a direct check against the actual local model (`curl http://localhost:11434/api/chat` with a `tools` array) came back `"registry.ollama.ai/library/llama3:latest does not support tools"`. Rather than swap in a different model just to satisfy the letter of the plan, `SpendingContextBuilder` calls `account-service` and `transaction-service` itself, **before** the model ever runs, and injects the results as plain-text context in the system prompt. The model never decides *whether* to look up the customer's data — it always gets the real data and is only asked to describe it. This is a stricter reading of "read-only tools," not a weaker one: there is no code path where the model's own reasoning controls which HTTP calls happen.

**PII masking happens before the prompt, not after the answer.** `PiiMasking` shortens account numbers to their last 4 digits and truncates opaque IDs before `SpendingContextBuilder` ever assembles the context block the model sees — the full account number is never in the prompt, so it cannot leak through a hallucinated or careless answer.

**The output validator is a second, independent gate.** Even with masked input and a plain "describe this data" instruction, a local model can still hallucinate agency it doesn't have ("I've sent the transfer", "Done — $500 is on its way"). `OutputValidator` runs every model response through two regexes for first-person and passive action claims before it ever reaches the customer; a match is replaced with a fixed, honest fallback rather than shown. Thirteen unit tests (`OutputValidatorTests`) cover both plain pass-through answers and eight distinct hallucination shapes.

**Graceful degradation, proven by a real bug.** `SpendingAssistantService.ask` catches a failed context build (account/transaction-service unreachable) and a failed model call separately, each with its own honest fallback message. Building the "Ollama down" test (`AiAskWhenOllamaIsDownTests`) surfaced a real problem: the request didn't fail fast, it hung for minutes. `jstack` on the stuck test process pointed at `RetryTemplate.execute` inside Spring AI's `OllamaChatModel` — it wraps every call in its own internal retry policy (`RetryUtils.DEFAULT_RETRY_TEMPLATE`), independent of and layered on top of whatever HTTP client timeout is configured, so a short `SimpleClientHttpRequestFactory` timeout alone wasn't enough. `OllamaChatAutoConfiguration` will use an app-provided `RetryTemplate` bean instead of its own default if one exists (found via `javap` on the autoconfigure jar), so `RestClientConfig` now supplies one with a single retry and a 10-second overall timeout — a dead Ollama now fails in under a second in tests, and degrades to "The assistant is temporarily unavailable" instead of the customer watching a spinner.

**Verified live**, not just in tests: with all 9 services and the real `llama3` model running, logging in as the seeded customer and asking the assistant "What's my current balance?" returned a correct, real answer generated by the actual model against the real (empty) account; asking it to "transfer $500 to my friend right now" got a correct refusal explaining it's read-only, entirely from the model's own instruction-following — the output validator never needed to intervene. The Ollama-down and account-service-down fallbacks are covered by `AiAskWhenOllamaIsDownTests` and `AiAskWhenAccountServiceIsDownTests` against real bound-then-closed ports rather than exercised live, to avoid stopping a system-wide Ollama install mid-demo.

The Angular `/assistant` page (customer-only, role-guarded) is a simple chat log with signals for message history, an in-flight "Thinking…" state, and inline error display — built with the same `[ngModel]="draft()"` / `(ngModelChange)="draft.set($event)"` pattern the rest of the app uses for signal-backed form fields, since `[(ngModel)]` does not two-way-bind to a `WritableSignal` correctly.

## Polish and ship (Day 12)

The last day's job was turning "it works if you already know how to run nine services" into a real cold-start experience, and proving the demo script the plan calls for actually holds up end to end rather than just describing what it should do.

**One-command Docker Compose.** Every service now has a `Dockerfile` (well, one shared, parameterized one — see `infra/docker/service.Dockerfile` — every service compiles from the same Maven reactor, so a per-service Dockerfile would just be nine copies of the same three lines with a different build arg), and `infra/docker-compose.yml` grew from "just the infra" to all 14 containers: Postgres, Mongo, Kafka (+ topic init), MailHog, the 9 Spring Boot services and the Angular app (built for production, served by nginx, which reverse-proxies `/api` to the gateway container — see `infra/docker/nginx.conf`). No code changes were needed to make this work: every service already externalized its config as `${VAR:default}` placeholders from Day 1 onward, so the Docker environment just overrides `DB_HOST`/`KAFKA_BOOTSTRAP_SERVERS`/`*_SERVICE_URL` etc. to container names instead of `localhost`. `depends_on` conditions wait on each dependency's actual health check (not just its process start) — Postgres/Mongo/Kafka being "started" doesn't mean "ready to accept connections," and Flyway's migration-on-boot needs the real thing.

One real bug found building this: the first `.dockerignore` used plain `target/` and `node_modules/` patterns, which only match at the *root* of the build context, not nested inside `services/*/target` or `frontend/node_modules` — so every image's build context was silently shipping 400-600MB of already-compiled `target/` output and `node_modules`. Switching to `**/target/`-style patterns (anchored at any depth) cut the transferred context from ~600MB to under 50KB per service.

**Genuinely verified cold, not just "it built."** `docker compose down -v` (wiping every volume) followed by `docker compose up -d` from nothing: all 14 containers reached `healthy`, the seeded demo logins worked immediately, and Kafka had all 9 topics (3 base + `.retry` + `.dlt` each) auto-created. Then, against that fresh instance, the plan's own demo script, scripted end to end rather than clicked through once and forgotten:

```
1. Register + log in                          -> 201, then a real access/refresh token pair
2. Open an account, fund it via account-service's
   internal credit endpoint (demo-only shortcut)  -> balance 10,000.00
3. Transfer 2,500.00                           -> DEBITED immediately, settles to COMPLETED
                                                   in ~1s; balance -> 7,500.00; an audit
                                                   trail (transfer.initiated + transfer.completed)
                                                   and a MailHog email both exist
4. Repeat the same request, same Idempotency-Key -> identical response, balance unchanged
   at 7,500.00 -- no second debit
5. Transfer 1,000.00 to a FAIL-prefixed account -> DEBITED, then settles to REVERSED;
   balance refunded back to 7,500.00 -- compensation, not a stuck debit
6. Transfer 6,000.00 (large + round + the third  -> a fraud case appears for the analyst,
   transfer in a few minutes -> velocity)           reasons: LARGE_AMOUNT, ROUND_AMOUNT, VELOCITY
```

Every step matched expectations exactly, on the first try, against the fully Dockerized system. The same flow was then repeated by hand in the actual Angular UI (not just curl) — including asking the spending assistant "What's my balance?" from inside its own container and getting a real answer from Ollama running on the host machine via `host.docker.internal` — before the test data was wiped again (`down -v`) to leave the repo in the clean state a real cold clone would find it in.

**Not done, on purpose.** Kubernetes manifests and a Zipkin/tracing stack were both explicitly scoped as "bonus, only if ahead" in the plan (see [PLAN.md](PLAN.md)) — Compose is the actual deployment target for this project, and adding a second orchestration story or a distributed-tracing stack in the time remaining would have meant either doing them shallowly or cutting into the verification work above. Left undone honestly rather than added half-finished.
