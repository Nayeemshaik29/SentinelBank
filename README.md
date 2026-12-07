<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg">
    <img src=".github/assets/banner-dark.svg" width="100%" alt="SentinelBank: a ledger posts a debit, a partner-bank rejection and a refund, and the balance returns to where it started.">
  </picture>
</p>

**A banking microservices platform built around one hard question: how do you move money correctly when networks fail, messages repeat and services crash?**

![Java](https://img.shields.io/badge/Java-25-16212B?logo=openjdk&logoColor=D9AE4F)
![Spring Boot](https://img.shields.io/badge/Spring_Boot-4.1.1-16212B?logo=springboot&logoColor=D9AE4F)
![Kafka](https://img.shields.io/badge/Kafka-4.0_KRaft-16212B?logo=apachekafka&logoColor=D9AE4F)
![Angular](https://img.shields.io/badge/Angular-22-16212B?logo=angular&logoColor=D9AE4F)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-16212B?logo=postgresql&logoColor=D9AE4F)
![MongoDB](https://img.shields.io/badge/MongoDB-8-16212B?logo=mongodb&logoColor=D9AE4F)

SentinelBank is a 12-day solo build, and all 12 days are done. Nine Spring Boot services, an Angular app and the infrastructure start with one Docker Compose command. A transfer debits the customer, publishes an event through a transactional outbox, settles through a partner bank, and either completes or refunds the customer. Fraud, notification and audit services react to the same events.

**Start here:** [Failures it survives](#failures-it-survives) · [Architecture](#architecture) · [How a transfer works](#how-a-money-transfer-works) · [Getting started](#getting-started) · [Walkthrough](docs/WALKTHROUGH.md)


## Failures it survives

SentinelBank is a reference implementation of a small retail bank backend and web app. Customers can register, hold accounts and transfer money. Analysts review fraud cases. An AI assistant gives read-only spending advice.

The point of the project is **not** the number of features. It is showing that money-moving code stays correct under the failures that real distributed systems have:

| Real-world failure | What SentinelBank does about it |
|---|---|
| User double-clicks "Send" or the client retries | **Idempotency keys**: the second request returns the first result, money moves once |
| Service crashes between "save to DB" and "publish event" | **Transactional outbox**: the event is saved in the same DB transaction as the change |
| Kafka delivers the same message twice | **Idempotent consumers**: already-processed event IDs are skipped |
| Two requests change the same balance at once | **Optimistic locking** (`@Version`): the loser retries instead of overwriting |
| The partner bank rejects or times out after we debited | **Saga with compensation**: the debit is reversed |
| A message keeps failing | **Retry topics, then a dead-letter topic (DLT)**: it never blocks the queue |
| An LLM could leak data or be tricked into acting | **Guardrails**: read-only tools, PII masking, output validation, local model |

## Architecture

![SentinelBank architecture diagram](docs/architecture-diagram.svg)

The diagram above is the quick visual reference. The one below is the same system as a Mermaid flowchart, which GitHub renders natively and which stays text-searchable and diffable as the project changes:

```mermaid
flowchart LR
    subgraph Clients
        UI["Angular web app<br/>(customer + analyst)"]
        PM["Postman / mock partners"]
    end

    GW["API Gateway<br/>JWT check, rate limit,<br/>correlation ID, routing"]

    subgraph Services["Spring Boot microservices"]
        AUTH["Auth"]
        ACC["Account"]
        TXN["Transaction"]
        PB["Partner Bank<br/>(mock)"]
        FR["Fraud"]
        NOT["Notification"]
        AUD["Audit"]
        AI["AI Agent"]
    end

    K[("Kafka<br/>event bus")]
    PG[("PostgreSQL<br/>schema per service")]
    MG[("MongoDB")]
    OL["Ollama<br/>local LLM"]

    UI --> GW
    PM --> GW
    GW --> AUTH
    GW --> ACC
    GW --> TXN
    GW --> FR
    GW --> AI

    TXN -- "REST: debit / credit" --> ACC
    TXN -- "outbox publisher" --> K
    K --> PB
    K --> FR
    K --> NOT
    K --> AUD
    PB -- "result events" --> K
    K -- "result events" --> TXN

    AI -- "read-only REST" --> ACC
    AI -- "read-only REST" --> TXN
    AI --> OL

    AUTH & ACC & TXN & PB & NOT --> PG
    FR & AUD --> MG
```

**How to read it:** everything a user does enters through the **API Gateway**. Services talk to each other in two ways: **direct REST calls** where an immediate answer is needed (Transaction asks Account to debit), and **Kafka events** where work can happen afterwards and independently (fraud checks, notifications, audit, partner credit). Each service owns its own data.

### Cross-cutting concerns

| Concern | Approach |
|---|---|
| Authentication | JWT issued by Auth, validated at the gateway |
| Tracing a request | A correlation ID is created at the gateway and carried through REST calls, Kafka messages and logs |
| Fault tolerance | Resilience4j (circuit breaker, retry) on service-to-service REST calls |
| Health and metrics | Spring Boot Actuator on every service |
| Deployment | Docker Compose (Kubernetes manifests are *planned*, if time allows) |

## User flows

### Customer

```mermaid
flowchart TD
    A([Open the app]) --> B["Register / log in"]
    B --> C["See accounts and balances"]
    C --> D["New transfer:<br/>pick account, payee, amount"]
    D --> E["App generates an Idempotency-Key<br/>and sends the request"]
    E --> F{"Accepted?"}
    F -- "no: bad input or insufficient funds" --> G["Clear error message,<br/>nothing was debited"]
    F -- "yes" --> H["Status: DEBITED"]
    H --> I["Status updates live to COMPLETED<br/>or REVERSED, no manual refresh"]
    I --> J["Email notification"]
    I --> K["Transfer shows in history"]
    C --> L["Ask the AI assistant<br/>about recent spending"]
```

### Fraud analyst

```mermaid
flowchart TD
    A([Analyst logs in]) --> B["Fraud Cases tab"]
    B --> C["List of open fraud cases,<br/>with amount and the rule(s) that fired"]
    A --> D["Audit Trail tab"]
    D --> E["Recent feed, or look up<br/>one transfer's full story by id"]
```

Fraud detection is **asynchronous**: rules run when the transfer event is consumed. It flags rather than blocks (see [trade-offs](#design-decisions-and-trade-offs)). Deciding a case — closing it as a false positive or confirming and escalating it — is a **planned** feature, not a built one: fraud-service only creates and lists cases today (`CaseStatus` already has `CONFIRMED` and `CLOSED_FALSE_POSITIVE` values reserved for it, per its own javadoc), and there is no UI or API to change a case's status yet.

## How a money transfer works

This is the heart of the system. The transfer is a **saga**: a sequence of local steps, each with an undo, instead of one big distributed transaction.

### Happy path

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    participant GW as API Gateway
    participant T as Transaction
    participant A as Account
    participant K as Kafka
    participant P as Partner Bank
    participant F as Fraud
    participant N as Notification
    participant AU as Audit

    C->>GW: POST /transfers with JWT and Idempotency-Key
    GW->>T: forward request plus correlation ID
    T->>T: check Idempotency-Key, create transfer as PENDING
    T->>A: debit account, idempotent by transactionId
    A-->>T: debited
    T->>T: set DEBITED and write outbox row in one DB transaction
    T-->>C: 201 Created with transferId, status DEBITED
    T->>K: outbox publisher sends transfer.initiated, key is accountId
    K->>P: transfer.initiated
    K->>F: transfer.initiated
    K->>AU: transfer.initiated
    P->>P: credit the counterparty
    P->>K: transfer.completed
    K->>T: transfer.completed, state becomes COMPLETED
    K->>N: transfer.completed, send notification
    K->>AU: transfer.completed
```

### When the partner bank fails (compensation)

```mermaid
sequenceDiagram
    autonumber
    participant T as Transaction
    participant K as Kafka
    participant P as Partner Bank
    participant A as Account
    participant N as Notification

    K->>P: transfer.initiated
    P->>P: credit fails or is rejected
    P->>K: transfer.failed
    K->>T: transfer.failed
    T->>T: state becomes COMPENSATING
    T->>A: credit the money back, idempotent by transactionId
    A-->>T: refunded
    T->>T: state becomes REVERSED
    K->>N: notify the customer the transfer was reversed
```

### Transfer state machine

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> DEBITED: debit succeeded
    PENDING --> FAILED: debit rejected, e.g. insufficient funds
    DEBITED --> COMPLETED: partner credit succeeded
    DEBITED --> COMPENSATING: partner credit failed
    COMPENSATING --> REVERSED: refund credited
    COMPLETED --> [*]
    REVERSED --> [*]
    FAILED --> [*]
```

### When a message keeps failing

```mermaid
flowchart LR
    M["Message on<br/>transfer.initiated"] --> C1{"Consumer<br/>succeeds?"}
    C1 -- yes --> OK([Done])
    C1 -- no --> R["transfer.initiated.retry<br/>(retried with backoff)"]
    R --> C2{"Succeeds within<br/>N attempts?"}
    C2 -- yes --> OK
    C2 -- no --> D["transfer.initiated.dlt<br/>(dead-letter topic)"]
    D --> H["Inspect and replay manually.<br/>The main topic is never blocked."]
```

## Key design patterns

| Pattern | Where | Why it matters |
|---|---|---|
| **Transactional outbox** | Transaction Service | Saving the change and the "event to publish" in the same DB transaction means we never lose or invent an event when a crash happens between the two |
| **Idempotency keys** | Transaction API | A retried request returns the original result instead of moving money twice |
| **Idempotent consumers** | Fraud, Partner Bank, Notification, Audit | Kafka can deliver twice. Processed event IDs are recorded and skipped |
| **Saga with compensation** | Transaction and Partner Bank | Cross-service consistency without distributed transactions: undo instead of two-phase commit |
| **Optimistic locking** | Account Service (`@Version`) | Concurrent balance updates can't silently overwrite each other |
| **Key by `accountId`** | Kafka producer | Events for one account stay in order, while different accounts still process in parallel |
| **Retry topics and DLT** | All consumers | Poison messages are isolated, not endlessly retried |
| **Append-only audit** | Audit Service | A tamper-evident trail with no update or delete endpoints |
| **Database per service** | All stateful services | Services can't reach into each other's tables. Contracts are APIs and events |
| **Guardrailed AI** | AI Agent | Read-only tools, PII masking before the prompt, output validator, local model |

## Services

| Service | Port | Store | Responsibility |
|---|---|---|---|
| `api-gateway` | 8080 | none | Routing, JWT validation, rate limiting, correlation ID |
| `auth-service` | 8081 | PostgreSQL | Registration, login, JWT, refresh tokens, roles, KYC profile |
| `account-service` | 8082 | PostgreSQL | Accounts, balances, ledger entries, idempotent debit/credit |
| `transaction-service` | 8083 | PostgreSQL | Transfer API, idempotency, saga state, outbox |
| `partner-bank-service` | 8084 | PostgreSQL | Mock counterparty bank with a switchable failure mode for demos |
| `fraud-service` | 8085 | MongoDB | Rules engine, fraud cases for analysts |
| `notification-service` | 8086 | PostgreSQL | Email/SMS notifications (MailHog locally), retry topic |
| `audit-service` | 8087 | MongoDB | Append-only event trail |
| `ai-agent-service` | 8088 | none | Read-only spending advice via Spring AI and a local Ollama model |

Infrastructure ports (on your machine): PostgreSQL **5433** (mapped away from 5432 so it never clashes with a Postgres you may already run), MongoDB 27017, Kafka 9092, MailHog 1025 (SMTP) and 8025 (UI), Ollama 11434.

### Kafka topics

| Topic | Produced by | Consumed by |
|---|---|---|
| `transfer.initiated` | Transaction (via outbox) | Partner Bank, Fraud, Audit |
| `transfer.completed` | Partner Bank | Transaction, Notification, Audit |
| `transfer.failed` | Partner Bank | Transaction, Notification, Audit |

Each topic also has a `.retry` and a `.dlt` companion. Messages are keyed by `accountId`.

## Tech stack

| Area | Technology |
|---|---|
| Language and runtime | Java 25 |
| Framework | Spring Boot 4.1.1, Spring Security, Spring Data JPA, Spring Data MongoDB, Spring for Apache Kafka |
| Gateway | Spring Cloud Gateway (reactive), Spring Cloud 2025.1.3, Bucket4j rate limit |
| Resilience | Resilience4j circuit breakers |
| Databases | PostgreSQL 17 with Flyway migrations, MongoDB 8 |
| Messaging | Apache Kafka 4.0 in KRaft mode |
| AI | Spring AI 2.0.1 with a local Ollama model |
| Frontend | Angular 22 (standalone components, signals), TypeScript 6, nginx |
| Testing | JUnit 5, Testcontainers |
| Build and run | Maven wrapper, Docker Compose (MailHog for local email) |

## Getting started

**Prerequisites:** Docker Desktop. That's it for the one-command path below — Docker builds the JVM and Node toolchains inside the images, so a clean clone with nothing else installed still runs.

### One command, the whole system

```bash
docker compose -f infra/docker-compose.yml up -d
```

This single command builds and starts all 14 containers — PostgreSQL, MongoDB, Kafka (+ topic creation), MailHog, all 9 Spring Boot services and the Angular app itself (served by nginx, which reverse-proxies `/api` to the gateway — see `frontend/Dockerfile` and `infra/docker/nginx.conf`) — in the right dependency order, waiting on each other's health checks rather than just their process start. The first run takes a few minutes (Maven has to download the dependency tree once, cached in a BuildKit mount so the other 8 services don't each redo it); every run after that is seconds, since Docker only rebuilds what changed.

```bash
docker compose -f infra/docker-compose.yml ps       # everything should say "healthy"
open http://localhost:4200                          # the app — log in with the seeded demo users below
docker compose -f infra/docker-compose.yml down      # stop everything (add -v to also wipe the data)
```

**Verified**: torn down with `-v` (wiping every volume) and brought back up from nothing, all 14 containers reached `healthy`, the seeded demo logins worked immediately, and the full demo script in the [walkthrough](docs/WALKTHROUGH.md) passed end to end against that fresh instance — this is a genuinely cold start, not a "works on my machine after weeks of local state" claim.

One exception: `ai-agent-service`'s local Ollama model is **not** containerized (a multi-gigabyte model image is a lot to ask of a demo compose file) — it expects Ollama running on your own machine, reachable from the containers at Docker Desktop's `host.docker.internal`. If you don't have Ollama running, everything else works identically; the assistant's `/ai/ask` endpoint just answers with its honest "temporarily unavailable" fallback instead of a real model response (see the [walkthrough](docs/WALKTHROUGH.md)) rather than failing to start.

| Piece | Where | Notes |
|---|---|---|
| PostgreSQL 17 | `localhost:5433`, db `sentinelbank`, user/password `sentinel` | One schema per service (`auth`, `account`, `transaction`, `partner_bank`, `notification`) |
| MongoDB 8 | `localhost:27017` | Used by `fraud-service` and `audit-service` |
| Kafka 4 (KRaft) | `localhost:9092` | The 3 topics plus `.retry` and `.dlt` companions are created on start |
| MailHog | SMTP `localhost:1025`, UI http://localhost:8025 | Catches the emails `notification-service` sends |
| The 9 Spring Boot services | `localhost:8080`-`8088`, one port each (see [Services](#services)) | Same ports whether run this way or locally |
| Angular app | http://localhost:4200 | Built for production and served by nginx |

Seeded demo users: `customer@sentinelbank.dev` / `analyst@sentinelbank.dev`, both password `Demo#12345` (details in the [walkthrough](docs/WALKTHROUGH.md)).

### Local development instead (no Docker for the JVM/Node processes)

The one-command path above is for running the whole system. For actively developing a service — fast restarts, a debugger attached, editing and re-running without a rebuild — run it directly with Maven instead, against the same Dockerized infra:

```bash
# 1. Start infrastructure only: PostgreSQL, MongoDB, Kafka (topics are created automatically), MailHog
docker compose -f infra/docker-compose.yml up -d postgres mongo kafka kafka-init mailhog

# 2. Build everything from the repo root (common library + all 9 services)
./mvnw -DskipTests package

# 3. Run a service, for example the gateway (each has its own application.yaml with localhost defaults)
cd services/api-gateway
./mvnw spring-boot:run

# 4. Run the Angular app in dev mode, once at least auth/account/transaction/api-gateway are up
cd frontend
npm install && npm start   # http://localhost:4200, proxies to the gateway on :8080
```

## Try it

The [walkthrough](docs/WALKTHROUGH.md) has copy-and-paste commands for every day of the build: accounts and the ledger, transfers, the outbox, the saga and its compensation, fraud cases, notifications, the audit trail, the Angular app, the outage drill and the spending assistant.

## Project layout

```
sentinelbank/
├── common/                  shared library (correlation ID, error model, event envelope, topic names)
├── services/                one Maven project per service
│   ├── api-gateway/
│   ├── auth-service/
│   ├── account-service/
│   ├── transaction-service/
│   ├── partner-bank-service/
│   ├── fraud-service/
│   ├── notification-service/
│   ├── audit-service/
│   └── ai-agent-service/
├── frontend/                Angular app (customer views and a role-guarded /analyst area)
├── infra/                   docker-compose.yml and database init scripts
├── docs/                    extra design notes
└── PLAN.md                  the 12-day build plan
```

Base package per service: `com.sentinelbank.<name>` (for example `com.sentinelbank.transaction`).

## Design decisions and trade-offs

Honest notes on what was chosen, and what it costs.

- **Fraud checks are asynchronous.** Rules run after the event is published, so they *flag* suspicious transfers instead of *blocking* them. A production bank would add a pending-review state or a synchronous pre-check for high-risk transfers.
- **Debit is a synchronous call, the rest is event-driven.** The Account debit and the outbox row are in two different databases, so they are not atomic. Safety comes from the debit being idempotent by `transactionId` and from the explicit `PENDING` / `DEBITED` states, so a crash mid-way can be retried cleanly.
- **Outbox uses polling.** Simple and dependable. Change-data-capture (for example Debezium) would cut latency and DB load and is the natural upgrade.
- **Two databases, not three.** The original design also used MySQL. It was merged into PostgreSQL to keep the operational load realistic for a small team. Each service still owns its own schema.
- **Compose instead of Kubernetes for now.** Docker Compose is the deployment target. Kubernetes manifests (namespaces, deployments and HPA, ingress, config and secrets) are a stretch goal.
- **Simplified platform pieces.** Static gateway routes instead of Eureka, plain config files instead of a config server, structured JSON logs with a correlation ID instead of a full ELK stack.

## Not built

- Kubernetes manifests and a Zipkin or ELK tracing stack were scoped as bonus work and skipped. Docker Compose is the deployment target.
- The Ollama model is not containerized. Run Ollama on your own machine for real answers from the assistant.
- There is no CI workflow in this repository yet.

The original plan, including the cut line, is in [PLAN.md](PLAN.md).

## Glossary

| Term | Plain-English meaning |
|---|---|
| **Microservice** | A small, separately deployed program that owns one business capability |
| **API Gateway** | The single front door. It checks who you are and routes you to the right service |
| **JWT** | A signed token proving who you are, so services don't need your password again |
| **Kafka** | A durable message log. Services publish events to it, and other services read them at their own pace |
| **Idempotent** | Doing it twice has the same effect as doing it once (a retried transfer doesn't move money twice) |
| **Outbox pattern** | Save "I must publish this event" in the same database transaction as the data change, and publish it afterwards |
| **Saga** | A long operation split into local steps, each with an undo, instead of one giant transaction |
| **Compensation** | The "undo" step of a saga, for example refunding a debit |
| **Optimistic locking** | Assume no conflict, detect one at save time with a version number, and retry if it happened |
| **DLT (dead-letter topic)** | The parking place for messages that keep failing, so they don't block others |
| **Ledger** | The append-only list of debits and credits. The balance is the sum of it |
| **KYC** | "Know your customer": the identity details a bank must hold |

## Author

**Shaik Nayeem Basha**, Associate Software Engineer, focused on Java, Spring Boot and event-driven systems.
[GitHub](https://github.com/Nayeemshaik29) · [LinkedIn](https://www.linkedin.com/in/nayeem-shaik29/)
