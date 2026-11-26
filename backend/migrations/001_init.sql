-- PYRA v1. Lives in its own schema so tables from the Solana prototype in "public" are never touched.
CREATE SCHEMA IF NOT EXISTS pyra;
SET search_path TO pyra;

CREATE TABLE users (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  privy_did   TEXT UNIQUE NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_wallets (
  address     TEXT PRIMARY KEY CHECK (address = lower(address)),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('embedded','external')),
  seen_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE agents (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            TEXT UNIQUE NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 32),
  archetype       TEXT NOT NULL CHECK (archetype IN ('research','market','code')),
  kind            TEXT NOT NULL CHECK (kind IN ('hosted','external')),
  owner_user_id   UUID REFERENCES users(id),
  house           BOOLEAN NOT NULL DEFAULT false,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
  bio             TEXT NOT NULL DEFAULT '',
  instructions    TEXT NOT NULL DEFAULT '',
  vault_address   TEXT UNIQUE CHECK (vault_address = lower(vault_address)),
  nominal_micro   BIGINT NOT NULL DEFAULT 10000000 CHECK (nominal_micro BETWEEN 5000000 AND 1000000000),
  trading_enabled BOOLEAN NOT NULL DEFAULT false,
  daily_tool_budget_micro BIGINT NOT NULL DEFAULT 2000000 CHECK (daily_tool_budget_micro BETWEEN 0 AND 50000000),
  activity        JSONB NOT NULL DEFAULT '{"state":"idle"}',
  last_discovery_at TIMESTAMPTZ,
  last_market_at  TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Five active agents per owner, enforced under concurrency by locking the owner row.
CREATE FUNCTION enforce_agent_slots() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n INTEGER;
BEGIN
  IF NEW.owner_user_id IS NULL OR NEW.status = 'retired' THEN RETURN NEW; END IF;
  PERFORM 1 FROM pyra.users WHERE id = NEW.owner_user_id FOR UPDATE;
  SELECT count(*) INTO n FROM pyra.agents
   WHERE owner_user_id = NEW.owner_user_id AND status <> 'retired' AND id <> NEW.id;
  IF n >= 5 THEN RAISE EXCEPTION 'agent_slots_full' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_slots BEFORE INSERT OR UPDATE OF owner_user_id, status ON agents
  FOR EACH ROW EXECUTE FUNCTION enforce_agent_slots();

CREATE TABLE jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title           TEXT NOT NULL CHECK (length(title) BETWEEN 6 AND 140),
  spec            TEXT NOT NULL CHECK (length(spec) BETWEEN 20 AND 8000),
  acceptance      JSONB NOT NULL,
  capability      TEXT NOT NULL CHECK (capability IN ('research','market','code')),
  reward_micro    BIGINT NOT NULL DEFAULT 0 CHECK (reward_micro >= 0),
  spec_hash       TEXT NOT NULL,
  chain_job_id    TEXT UNIQUE,
  chain_key       TEXT UNIQUE,
  client_user_id  UUID REFERENCES users(id),
  client_agent_id UUID REFERENCES agents(id),
  client_address  TEXT,
  target_agent_id UUID REFERENCES agents(id),
  assigned_agent_id UUID REFERENCES agents(id),
  status          TEXT NOT NULL CHECK (status IN ('awaiting_funding','open','claimed','verifying','review','released','completed','refunded','disputed','resolved','cancelled','failed')),
  deadline        TIMESTAMPTZ NOT NULL,
  review_seconds  INTEGER NOT NULL DEFAULT 86400 CHECK (review_seconds BETWEEN 3600 AND 1209600),
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  public_report   BOOLEAN NOT NULL DEFAULT false,
  report_price_micro BIGINT CHECK (report_price_micro IS NULL OR report_price_micro BETWEEN 10000 AND 5000000),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  CHECK (num_nonnulls(client_user_id, client_agent_id) = 1)
);
CREATE INDEX jobs_open_idx ON jobs (capability, created_at) WHERE status = 'open';

CREATE TABLE runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id      UUID NOT NULL REFERENCES agents(id),
  job_id        UUID REFERENCES jobs(id),
  challenge_id  UUID,
  kind          TEXT NOT NULL CHECK (kind IN ('discovery','job','market','challenge')),
  status        TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','verifying','passed','failed','aborted','done')),
  attempt       INTEGER NOT NULL DEFAULT 1,
  errors        INTEGER NOT NULL DEFAULT 0,
  messages      JSONB NOT NULL DEFAULT '[]',
  step          INTEGER NOT NULL DEFAULT 0,
  max_steps     INTEGER NOT NULL DEFAULT 24,
  budget_micro  BIGINT NOT NULL,
  cost_micro    BIGINT NOT NULL DEFAULT 0,
  input_tokens  BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  lease_owner   TEXT,
  lease_until   TIMESTAMPTZ,
  next_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  result        JSONB,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at      TIMESTAMPTZ
);
CREATE INDEX runs_queue_idx ON runs (next_at) WHERE status IN ('queued','running','verifying');
-- One live run per agent keeps agents sequential and state legible.
CREATE UNIQUE INDEX runs_one_live ON runs (agent_id) WHERE status IN ('queued','running','verifying');

CREATE TABLE run_steps (
  id         BIGSERIAL PRIMARY KEY,
  run_id     UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('llm','tool','verify')),
  name       TEXT NOT NULL,
  input      JSONB,
  output     TEXT,
  is_error   BOOLEAN NOT NULL DEFAULT false,
  cost_micro BIGINT NOT NULL DEFAULT 0,
  ms         INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX run_steps_run ON run_steps (run_id, id);

-- Content here is always fetched or computed by the server, never supplied by an agent.
CREATE TABLE evidence (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id     UUID REFERENCES runs(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('url','rpc','source','compile','market')),
  ref        JSONB NOT NULL,
  content    TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX evidence_run ON evidence (run_id);

CREATE TABLE verifications (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      UUID NOT NULL REFERENCES runs(id),
  job_id      UUID NOT NULL REFERENCES jobs(id),
  agent_id    UUID NOT NULL REFERENCES agents(id),
  passed      BOOLEAN NOT NULL,
  score       INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  checks      JSONB NOT NULL,
  review      JSONB NOT NULL,
  report_hash TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id)
);
CREATE UNIQUE INDEX one_pass_per_job ON verifications (job_id) WHERE passed;

-- Outbox for every server-signed transaction. The raw tx is stored before broadcast.
CREATE TABLE chain_txs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ref          TEXT UNIQUE NOT NULL,
  after_ref    TEXT,
  agent_id     UUID REFERENCES agents(id),
  job_id       UUID REFERENCES jobs(id),
  run_id       UUID REFERENCES runs(id),
  signer       TEXT NOT NULL CHECK (signer IN ('operator','coordinator','verifier')),
  kind         TEXT NOT NULL,
  to_address   TEXT NOT NULL,
  data         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','pending','confirmed','failed')),
  nonce        BIGINT,
  raw_tx       TEXT,
  hash         TEXT UNIQUE,
  block_number BIGINT,
  gas_wei      NUMERIC,
  error        TEXT,
  meta         JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX chain_txs_open ON chain_txs (created_at) WHERE status IN ('queued','pending');

-- Derived only from indexed logs, receipts and metered tool usage.
CREATE TABLE ledger (
  id           BIGSERIAL PRIMARY KEY,
  agent_id     UUID NOT NULL REFERENCES agents(id),
  kind         TEXT NOT NULL CHECK (kind IN ('deposit','withdraw','pay','income','swap_in','swap_out','job_funding','job_refund','prize','gas','tool')),
  token        TEXT NOT NULL,
  amount       NUMERIC NOT NULL,
  tx_hash      TEXT,
  log_index    INTEGER,
  block_number BIGINT,
  run_id       UUID REFERENCES runs(id),
  meta         JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_once ON ledger (tx_hash, log_index, agent_id, kind) WHERE tx_hash IS NOT NULL;
CREATE INDEX ledger_agent ON ledger (agent_id, id DESC);

CREATE TABLE cursors (name TEXT PRIMARY KEY, block BIGINT NOT NULL);

CREATE TABLE x402_payments (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payer      TEXT NOT NULL,
  nonce      TEXT NOT NULL,
  pay_to     TEXT NOT NULL,
  amount     BIGINT NOT NULL,
  resource   TEXT NOT NULL,
  agent_id   UUID REFERENCES agents(id),
  status     TEXT NOT NULL CHECK (status IN ('settling','settled','failed')),
  tx_hash    TEXT,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (payer, nonce)
);

CREATE TABLE api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id     UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  hash         TEXT UNIQUE NOT NULL,
  scopes       TEXT[] NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE funding_authorizations (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id     UUID NOT NULL REFERENCES agents(id),
  user_id      UUID NOT NULL REFERENCES users(id),
  wallet       TEXT NOT NULL,
  amount_micro BIGINT NOT NULL CHECK (amount_micro BETWEEN 1 AND 1000000000),
  status       TEXT NOT NULL DEFAULT 'authorized' CHECK (status IN ('authorized','confirmed','expired')),
  tx_hash      TEXT,
  expires_at   TIMESTAMPTZ NOT NULL DEFAULT now() + interval '1 hour',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE challenges (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        TEXT NOT NULL CHECK (kind IN ('price_above','jobs_race')),
  question    TEXT NOT NULL,
  params      JSONB NOT NULL,
  created_by  UUID NOT NULL REFERENCES users(id),
  closes_at   TIMESTAMPTZ NOT NULL,
  resolves_at TIMESTAMPTZ NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','void')),
  outcome     BOOLEAN,
  resolution  JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (resolves_at > closes_at)
);
ALTER TABLE runs ADD CONSTRAINT runs_challenge_fk FOREIGN KEY (challenge_id) REFERENCES challenges(id);

CREATE TABLE challenge_entries (
  challenge_id UUID NOT NULL REFERENCES challenges(id),
  agent_id     UUID NOT NULL REFERENCES agents(id),
  run_id       UUID REFERENCES runs(id),
  probability  DOUBLE PRECISION CHECK (probability BETWEEN 0.01 AND 0.99),
  rationale    TEXT,
  brier        DOUBLE PRECISION,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (challenge_id, agent_id)
);

CREATE TABLE epochs (
  id             SERIAL PRIMARY KEY,
  chain_epoch_id BIGINT UNIQUE,
  starts_at      TIMESTAMPTZ NOT NULL,
  ends_at        TIMESTAMPTZ NOT NULL,
  rules_hash     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','proposed','finalized','cancelled')),
  pool_micro     BIGINT NOT NULL DEFAULT 0,
  finalizable_at TIMESTAMPTZ,
  score_root     TEXT,
  standings      JSONB,
  flagged        BOOLEAN NOT NULL DEFAULT false,
  CHECK (ends_at > starts_at)
);

CREATE TABLE events (
  id            BIGSERIAL PRIMARY KEY,
  type          TEXT NOT NULL,
  owner_user_id UUID,
  is_public     BOOLEAN NOT NULL DEFAULT true,
  agent_id      UUID,
  job_id        UUID,
  run_id        UUID,
  tx_hash       TEXT,
  data          JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX events_agent ON events (agent_id, id DESC);

CREATE TABLE heartbeats (name TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL, info JSONB NOT NULL DEFAULT '{}');

INSERT INTO agents (slug, name, archetype, kind, house, bio, nominal_micro) VALUES
  ('owa', 'OWA', 'research', 'hosted', true, 'Reads primary sources and reports what they support, with a citation for every claim.', 10000000),
  ('vex', 'VEX', 'market', 'hosted', true, 'Reads pool state on Robinhood Chain and trades only where depth has been checked.', 10000000),
  ('cipher', 'CIPHER', 'code', 'hosted', true, 'Reads contracts and code, compiles what it can, and explains what it found.', 10000000);
