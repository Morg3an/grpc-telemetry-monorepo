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
├── docs/writing/       # Findings write-ups (Medium, Substack, LinkedIn), data, charts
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

## Findings: 12 Aug – 9 Dec 2026

The first backfill covers **120 days, 12 Aug – 9 Dec 2026**: 90 days shown on the dashboard (11 Sep – 9 Dec) plus the 28-day baseline before them, with a 2-day margin. Tor Metrics data ends on 7 Dec because it is published late. All figures were checked against the database and the source APIs on 10 Dec 2026. Every number, with its source, is in the [fact sheet](docs/writing/README.md#fact-sheet-every-number-used-in-the-drafts), and the data behind each chart is in [`docs/writing/data/`](docs/writing/data/).

| | Result |
| --- | --- |
| Website measurements | 1,256,971 across 51 networks; 54,964 anomalous (4.4%) |
| Confirmed blocking | 89 measurements, 24 network + URL pairs |
| Flagged network-days (dashboard, 90 days) | 107 across the 20 busiest networks; most on Wananchi/Zuku (22), Safaricom (16) and Starlink (12) |
| OONI `tor` test, Kenya | 8 flagged days between 28 Oct and 8 Nov; peak 40.5% anomalous (34 of 84) on 3 Nov |
| Tor relay users, Kenya | usually 4,573–7,119 a day; 109,987 on 29 Oct |
| OONI `torsf` (Snowflake) | 57 measurements in 120 days; no day had enough to evaluate |
| Snowflake users, Kenya (Tor Metrics) | 62 a day on average, maximum 106 |

What the numbers show:

1. **The largest alarm was not Kenyan.** Tor users in Kenya rose about 19-fold on 29 Oct, but worldwide users rose from 3.1 million to 64.5 million on the same day, and Nigeria, Tanzania, Uganda and Germany moved together. Kenya's share of Tor users stayed at about 0.2%. The OONI `tor` failures followed the same worldwide pattern (worldwide peak 36.4% on 3 Nov against a usual 16–19%). The Tor Project's [0.4.9.15](https://forum.torproject.org/t/tor-relays-tor-0-4-9-15-released-new-dos-defenses/22331) and [0.4.9.16](https://forum.torproject.org/t/security-release-0-4-9-16/22372) release notes describe outdated clients stuck in restart loops repeatedly fetching directory information. Tor Metrics counts users from those requests, so the "users" were mostly repeated requests. **Lesson:** a country-level flag needs a worldwide comparison before it is read as censorship. The dashboard shows worldwide Snowflake users but not yet worldwide relay users or OONI `tor` results.
2. **Confirmed blocking was narrow and network-specific.** An adult site on Safaricom (AS37061, confirmed on 54 different days) and on Starlink (AS14593, 21–22 Nov); 20 human-rights, LGBTQ+ and women's-rights sites on Strathmore University's network (AS328225), which looks like a campus filter; and Transparency International Kenya's site on Rasmilink (AS37129) on 3 days. No country-wide block was confirmed.
3. **Snowflake is barely measured in Kenya.** With almost no OONI `torsf` tests, a quiet Snowflake row means *no data*, not *no problem*. More volunteer probes running `torsf` would fix this.
4. **Open question: Telegram in November 2026.** OONI shows weekday-only Telegram anomalies of 7–27% between 5 and 20 Nov and 0% at weekends, the same shape as the [documented 2023–2025 exam-period restrictions](https://ooni.org/post/2025-kenya-blocked-telegram-kcse-exams/). Nothing was confirmed and no 2026 report was found, so this is not a finding.

---

## Research and article method

The write-ups in [`docs/writing/`](docs/writing/) (a [Medium article](docs/writing/medium-article.md), a [Substack issue](docs/writing/substack-post.md) and a [LinkedIn series](docs/writing/linkedin-posts.md)) follow the same method:

- **One defined question.** What does open data show about website blocking and Tor and Snowflake reachability in Kenya between 12 Aug and 9 Dec 2026?
- **Flags are leads, not results.** Each flag was followed up before it was written about: in the confirmed measurements, against the worldwide figure for the same test or metric, against neighbouring countries (Nigeria, Tanzania, Uganda) and a control (Germany), and in primary sources such as Tor Project release notes.
- **Anomalies and confirmations are kept apart.** Only OONI-confirmed measurements are described as blocking. Anomaly patterns are described as patterns.
- **Every number is traceable.** Each figure in the drafts appears in the fact sheet with the table, CSV or API query it came from. Network names come from [RIPEstat](https://stat.ripe.net/). Every cited link was checked to resolve.
- **Charts.** One y-axis per chart; series on different scales are indexed to a common base (the 20–27 Oct average = 100) rather than given a second axis. Titles say what the chart shows, a source line is on each chart, and colors were checked for color-blind readers. `python3 docs/writing/charts/make_charts.py` redraws the SVGs from the CSVs.
- **Only aggregates.** The drafts use daily counts per network, never individual measurements. They point readers to [OONI's risk notes](https://ooni.org/about/risks/) before suggesting they run probes.
- **Uncertainty stated.** Open questions are labelled as such, and claims that could not be verified are listed in the fact sheet under "Things not verified".
- **Format per platform.** A small sample of published Medium and Substack pieces on OONI and censorship was read first (Medium through its public RSS feeds). The Medium version is a short research report (question, method, findings, limitations, numbered references); the Substack version tells one story in the first person with footnotes; the LinkedIn posts lead with the lesson. The [style notes](docs/writing/README.md#how-articles-on-this-topic-are-written) list the pieces read.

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
