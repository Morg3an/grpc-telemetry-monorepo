-- Kenya censorship monitor: raw fetch log and daily aggregates.
-- Applied by `npm run db:migrate` (ingestor/src/migrate.ts), once, in order.

-- Every HTTP fetch the ingestor makes, including failures. Append-only.
CREATE TABLE raw_fetch (
    id          bigserial PRIMARY KEY,
    source      text        NOT NULL,           -- e.g. "ooni:aggregation:tor", "tor:snowflake"
    url         text        NOT NULL,
    fetched_at  timestamptz NOT NULL,
    status      integer,                         -- HTTP status; NULL if no response
    body        text,
    body_sha256 text CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),  -- SHA-256 of the UTF-8 body, set by the ingestor
    error       text,
    CHECK (status IS NOT NULL OR error IS NOT NULL)
);
CREATE INDEX raw_fetch_source_time_idx ON raw_fetch (source, fetched_at);

CREATE FUNCTION raw_fetch_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'raw_fetch is append-only (% not allowed)', TG_OP;
END;
$$;

CREATE TRIGGER raw_fetch_no_update_delete
    BEFORE UPDATE OR DELETE ON raw_fetch
    FOR EACH ROW EXECUTE FUNCTION raw_fetch_append_only();

CREATE TRIGGER raw_fetch_no_truncate
    BEFORE TRUNCATE ON raw_fetch
    FOR EACH STATEMENT EXECUTE FUNCTION raw_fetch_append_only();

-- OONI aggregation per UTC day, network (ASN) and test.
-- Re-fetches of recent days overwrite the counts (late uploads).
CREATE TABLE ooni_daily (
    day          date    NOT NULL,
    asn          bigint  NOT NULL CHECK (asn >= 0),
    test_name    text    NOT NULL,
    measurements integer NOT NULL CHECK (measurements >= 0),
    anomalies    integer NOT NULL CHECK (anomalies >= 0),
    confirmed    integer NOT NULL CHECK (confirmed >= 0),
    failures     integer NOT NULL CHECK (failures >= 0),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, asn, test_name)
);
CREATE INDEX ooni_daily_test_day_idx ON ooni_daily (test_name, day);

-- Individual OONI measurements confirmed as blocking (names the blocked URLs).
CREATE TABLE ooni_confirmed (
    measurement_uid        text        PRIMARY KEY,
    day                    date        NOT NULL,
    measurement_start_time timestamptz NOT NULL,
    asn                    bigint      NOT NULL CHECK (asn >= 0),
    test_name              text        NOT NULL,
    input                  text,
    updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ooni_confirmed_day_idx ON ooni_confirmed (day);

-- Tor Metrics user estimates for Kenya (per country, not per network).
-- kind: relay | bridge | snowflake (Kenya, reported as a low/high range;
-- users is the midpoint) | snowflake_global (all countries, for context).
CREATE TABLE tor_users_daily (
    day        date    NOT NULL,
    kind       text    NOT NULL CHECK (kind IN ('relay', 'bridge', 'snowflake', 'snowflake_global')),
    users      integer CHECK (users >= 0),
    users_low  integer CHECK (users_low >= 0),
    users_high integer CHECK (users_high >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, kind),
    CHECK (users_low IS NULL OR users_high IS NULL OR users_low <= users_high)
);
