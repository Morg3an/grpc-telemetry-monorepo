# grpc-telemetry-monorepo: Kenya censorship monitor

A daily view of **website-blocking anomalies per network** and **Tor and Snowflake reachability** in Kenya, built only on open data from [OONI](https://ooni.org/) (Open Observatory of Network Interference) and [Tor Metrics](https://metrics.torproject.org/).

- An **ingestor** fetches OONI measurement aggregates and Tor Metrics user estimates every day and stores them in PostgreSQL.
- A **Python gRPC service** decides, with a robust median/MAD z-score, whether each network's daily anomaly rate is a spike compared with its own recent history.
- A **Node.js gateway** serves the dashboard and a JSON API, and talks to the Python service over **mutual TLS**.

The original polyglot design (TypeScript gateway → gRPC + Protocol Buffers → Python/NumPy) is unchanged; the statistics demo it started with is still available at `/console.html`.

```
   OONI API              Tor Metrics
 api.ooni.io        metrics.torproject.org
      │  HTTPS, daily, polite       │
      └──────────────┬──────────────┘
                     ▼
       ┌──────────────────────────┐
       │ ingestor/ (TypeScript)   │  fetch + retry/backoff, pure parsers,
       │                          │  re-fetches the last 3 days
       └────────────┬─────────────┘
                    │ SQL (idempotent upserts)
                    ▼
       ┌──────────────────────────┐
       │ PostgreSQL (Compose)     │  raw_fetch (append-only), ooni_daily,
       │ db/migrations/           │  ooni_confirmed, tor_users_daily
       └────────────┬─────────────┘
                    │ SQL (read)
                    ▼
       ┌──────────────────────────┐        ┌──────────────────────────┐
       │ gateway/ (Node.js/TS)    │ gRPC   │ data-service/ (Python)   │
       │ Express, dashboard,      │◄──────►│ gRPC server, NumPy       │
       │ /api/monitor             │ mTLS   │ DetectAnomaly,           │
       └────────────┬─────────────┘        │ CalculateMetrics         │
                    │                      └──────────────────────────┘
                    │ HTTP (JSON, HTML)        ▲ shared contract:
                    ▼                          │ proto/telemetry.proto
               Browser / API client
```

---

## Monorepo structure

```text
grpc-telemetry-monorepo/
├── proto/              # Shared Protocol Buffer contract (single source of truth)
├── data-service/       # Python gRPC service: CalculateMetrics, DetectAnomaly
├── gateway/            # Node.js/TypeScript REST gateway, dashboard, /api/monitor
├── ingestor/           # OONI + Tor Metrics fetchers, parsers and PostgreSQL writer
│   └── test/fixtures/  # Real API responses used by the parser tests
├── db/migrations/      # PostgreSQL schema
├── scripts/            # Dev certificates, e2e test, sparse-checkout helper
├── docker-compose.yml  # PostgreSQL
└── .env.example        # Every environment variable, with safe placeholders
```

---

## Setup

Requirements: Node.js 24, Python 3.14, Docker with Compose, OpenSSL.

```bash
# 1. Configuration. Then edit .env and set PGPASSWORD (e.g. openssl rand -base64 24)
cp .env.example .env

# 2. Development certificates for mutual TLS (written to certs/, git-ignored)
scripts/gen-dev-certs.sh

# 3. Dependencies
npm --prefix gateway ci
npm --prefix ingestor ci
python3 -m venv data-service/.venv
data-service/.venv/bin/pip install -r data-service/requirements.txt

# 4. Database, schema and a first backfill (120 days: 90 shown + 28 baseline)
npm run db:up
npm run db:migrate
npm run ingest:backfill

# 5. Services (two terminals)
npm run start:data-service
npm run start:gateway
```

Open **http://localhost:3000** for the dashboard.

Run `npm run ingest` once a day (it re-fetches the last 3 complete UTC days, because OONI uploads and Tor Metrics estimates arrive late). For example, with cron:

```cron
30 6 * * *  cd /path/to/grpc-telemetry-monorepo && npm run ingest >> ingest.log 2>&1
```

### API

| Endpoint | Description |
| --- | --- |
| `GET /api/monitor?days=90` | Per-network series with flags, measurement counts, confirmed blocked URLs, country-wide OONI `tor`/`torsf` reachability and Tor Metrics users. `days` is capped at 365. |
| `GET /api/health` | Gateway and data-service health (over mTLS). |
| `POST /api/metrics/calculate` | Original statistics endpoint (`{ metricId, dataPoints, metadata }`). |
| `GET /api/sample-datasets` | Synthetic datasets for the statistics demo. |

### Tests

```bash
npm test                 # pytest + node --test (gateway, ingestor)
scripts/test-e2e.sh      # gateway → data-service over mTLS (stop running services first)

# Also run the PostgreSQL integration tests (each uses a throwaway schema):
TEST_DATABASE_URL=postgres://monitor:<password>@127.0.0.1:5432/monitor npm test
```

Ingestor tests never use the network: a test preload replaces `fetch` and refuses any non-loopback socket. Parsers are tested against real responses saved in `ingestor/test/fixtures/`.

---

## Security

- **Mutual TLS between gateway and data service.** The server requires a client certificate signed by the project CA (`require_client_auth=True`); the gateway verifies the server against the same CA. Certificate paths come from `GRPC_*` variables. Plaintext is only possible with `GRPC_INSECURE=1` set explicitly, and both sides log a warning when it is.
- **Input limits.** JSON bodies are limited to 256 KB; `dataPoints` is capped (`MAX_DATA_POINTS`) and must contain finite numbers; `metricId` and `metadata` are bounded in size and character set. `days` on `/api/monitor` is capped at 365.
- **Gateway hardening.** `helmet` security headers with a same-origin Content Security Policy (the dashboard makes no third-party requests), per-IP rate limiting on `/api`, CORS limited to `CORS_ALLOWED_ORIGINS` (none by default), and JSON error responses without stack traces or internal details.
- **Pinned dependencies and actions.** npm dependencies are pinned to exact versions with committed lockfiles; Python dependencies are pinned in `requirements.txt`; the PostgreSQL image is pinned by digest; every GitHub Action is pinned to a full commit SHA. CI runs `npm audit --audit-level=high` and `pip-audit`.
- **No secrets in the repository.** Credentials and keys live only in `.env` and `certs/`, both git-ignored. PostgreSQL is bound to `127.0.0.1` and Compose refuses to start without credentials. The raw fetch log is append-only, enforced by database triggers.
- **Untrusted data in the dashboard.** All API text is inserted with `textContent`; blocked-site URLs are shown as text and never linked.

---

## Method and limitations

- **Anomaly rate.** For each network (ASN) and day, the rate is OONI `anomaly_count / measurement_count` for the `web_connectivity` test.
- **Flags.** Each day is compared with the same network's previous 28 days. The data service computes the median and median absolute deviation (MAD) of that history and the modified z-score `0.6745 × (today − median) / MAD` (falling back to the mean absolute deviation when MAD is 0). A day is flagged as a **spike** when the score is at least 3.5. Only increases are flagged.
- **Coverage.** Days with fewer than 20 measurements (`MONITOR_MIN_MEASUREMENTS`) are not evaluated (`low_coverage`) and are not used as baseline; with fewer than 7 usable baseline days the result is `insufficient_history`.
- **OONI anomalies can be false positives** (network failures, flaky or geo-dependent sites). Only `confirmed_count` and the confirmed measurements listed per network are firm evidence of blocking. A flag is a reason to look in OONI Explorer, not proof of censorship. On large networks with very stable rates, small absolute increases can already be flagged.
- **Snowflake.** OONI's `torsf` test runs rarely in Kenya, so it is almost always `low_coverage`; the Snowflake signal comes mainly from Tor Metrics. Snowflake users in Kenya are published as a range (low–high); the dashboard plots the midpoint with the range as a band, and global Snowflake users for comparison.
- **Tor Metrics** figures are estimates for the whole country (not per network) and are published 2–3 days late.
- **Data sources:**
  - OONI aggregation API: `https://api.ooni.io/api/v1/aggregation` (tests `web_connectivity`, `tor`, `torsf`; `probe_cc=KE`; split by `probe_asn`)
  - OONI confirmed measurements: `https://api.ooni.io/api/v1/measurements?probe_cc=KE&confirmed=true`
  - OONI Explorer: https://explorer.ooni.org/
  - Tor Metrics users by country: https://metrics.torproject.org/userstats-relay-country.html?country=ke and https://metrics.torproject.org/userstats-bridge-country.html?country=ke
  - Tor Metrics bridge users by transport (Snowflake): https://metrics.torproject.org/userstats-bridge-combined.html?country=ke and https://metrics.torproject.org/userstats-bridge-transport.html?transport=snowflake

---

## Sparse Checkout Workflow

In a large monorepo, developers frequently want to isolate only the services they are actively working on while preserving the shared contracts and full git history.

### Initialize Sparse Checkout
```bash
git sparse-checkout init --cone
```

### Work only on Python Data Service (+ Shared Protos)
```bash
git sparse-checkout set proto data-service
```

### Work only on Node.js Gateway (+ Shared Protos)
```bash
git sparse-checkout set proto gateway
```

### Work only on the Ingestor (+ Database Schema)
```bash
git sparse-checkout set ingestor db
```

### Restore Full Monorepo Checkout
```bash
git sparse-checkout disable
```

The same sets are available as `npm run sparse:gateway`, `sparse:data-service`, `sparse:ingestor`, `sparse:all` and `sparse:status`.
