-- Daily leaderboard rewards. Nothing existing changes meaning: new columns are empty and new tables start empty.

-- When the chain says it happened. The existing columns say when this server read it, which is later after an outage.
ALTER TABLE ledger ADD COLUMN chain_at TIMESTAMPTZ;
ALTER TABLE jobs ADD COLUMN settled_at TIMESTAMPTZ;

-- One row per UTC day, counted in days since 1970 as the contract counts them.
CREATE TABLE daily_days (
  day         INTEGER PRIMARY KEY CHECK (day > 0),
  -- The frozen ranking. Written once, in the same transaction that moves the daily cursor.
  closed_at   TIMESTAMPTZ,
  close_block BIGINT,
  close_hash  TEXT,
  eth_usd     DOUBLE PRECISION,
  rules_hash  TEXT,
  revision    INTEGER NOT NULL DEFAULT 0,
  root        TEXT,
  rows        JSONB,
  boards      JSONB,
  winners     JSONB,
  -- What the contract holds. Copied from it, never worked out here.
  pool_micro  BIGINT NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'none' CHECK (status IN ('none','posted','paid','void')),
  payable_at  TIMESTAMPTZ,
  flagged     BOOLEAN NOT NULL DEFAULT false,
  rejections  INTEGER NOT NULL DEFAULT 0,
  -- The revision the arbiter rejected. Only a later one is posted.
  held_revision INTEGER,
  settled     INTEGER NOT NULL DEFAULT 0,
  chain_winners JSONB,
  chain_root  TEXT,
  refundable_micro BIGINT NOT NULL DEFAULT 0,
  -- Transaction hashes, from events.
  payments    JSONB NOT NULL DEFAULT '{}',
  post_tx     TEXT,
  pay_tx      TEXT,
  void_tx     TEXT,
  CHECK ((closed_at IS NULL) = (root IS NULL))
);
CREATE INDEX daily_unsettled ON daily_days (day) WHERE pool_micro > 0 AND status IN ('none','posted');

-- The exact bytes whose hash is posted on-chain. JSONB would reorder them. A corrected result is a new row, the old one stays.
CREATE TABLE daily_records (
  day        INTEGER NOT NULL REFERENCES daily_days(day),
  revision   INTEGER NOT NULL,
  record     TEXT NOT NULL,
  root       TEXT NOT NULL,
  reason     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day, revision)
);

CREATE TABLE daily_sponsors (
  day            INTEGER NOT NULL REFERENCES daily_days(day),
  sponsor        TEXT NOT NULL,
  given_micro    BIGINT NOT NULL,
  refunded_micro BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, sponsor)
);

CREATE TABLE daily_flags (
  id         BIGSERIAL PRIMARY KEY,
  day        INTEGER NOT NULL,
  user_id    UUID NOT NULL REFERENCES users(id),
  note       TEXT NOT NULL CHECK (length(note) BETWEEN 20 AND 1000),
  hash       TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
