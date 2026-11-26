-- Phase 3: platform monitors, the builder, developer accounts, public offices and weekly rankings.
SET search_path TO pyra;

-- ------------------------------------------------------------------ agents
ALTER TABLE agents DROP CONSTRAINT agents_archetype_check;
ALTER TABLE agents ADD CONSTRAINT agents_archetype_check CHECK (archetype IN ('research','market','code','custom'));
ALTER TABLE agents DROP CONSTRAINT agents_status_check;
ALTER TABLE agents ADD CONSTRAINT agents_status_check CHECK (status IN ('draft','active','paused','retired'));
ALTER TABLE agents
  ADD COLUMN role TEXT NOT NULL DEFAULT 'community' CHECK (role IN ('community','platform')),
  ADD COLUMN avatar JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN model TEXT,
  ADD COLUMN capabilities TEXT[] NOT NULL DEFAULT '{}' CHECK (capabilities <@ ARRAY['research','market','code','custom']),
  ADD COLUMN tools TEXT[],
  ADD COLUMN permissions JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN schedule JSONB NOT NULL DEFAULT '{"mode":"always"}',
  ADD COLUMN run_budget_micro BIGINT CHECK (run_budget_micro IS NULL OR run_budget_micro BETWEEN 20000 AND 2000000),
  ADD COLUMN runs_per_day INTEGER NOT NULL DEFAULT 48 CHECK (runs_per_day BETWEEN 1 AND 200),
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN last_task_at TIMESTAMPTZ;
UPDATE agents SET capabilities = ARRAY[archetype] WHERE capabilities = '{}';
CREATE FUNCTION default_capabilities() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.capabilities = '{}' THEN NEW.capabilities := ARRAY[NEW.archetype]; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_capabilities BEFORE INSERT ON agents FOR EACH ROW EXECUTE FUNCTION default_capabilities();

-- OWA, VEX and CIPHER belong to PYRA. Nobody can own, fund, trade or compete with them.
UPDATE agents SET role = 'platform', owner_user_id = NULL, trading_enabled = false WHERE house;
UPDATE agents SET bio = 'Watches the job board: what is waiting, what is stuck, what was rejected, and patterns that look like farming.' WHERE slug = 'owa' AND house;
UPDATE agents SET bio = 'Watches the pool and every vault that trades, and checks reported profit against what the chain says.' WHERE slug = 'vex' AND house;
UPDATE agents SET bio = 'Watches execution: transactions, verification evidence, contract code, roles and vault balances.' WHERE slug = 'cipher' AND house;
ALTER TABLE agents ADD CONSTRAINT platform_agents_are_unowned CHECK (role <> 'platform' OR (house AND owner_user_id IS NULL AND NOT trading_enabled));
CREATE INDEX agents_directory ON agents (role, status, created_at DESC);

CREATE TABLE agent_versions (
  id          BIGSERIAL PRIMARY KEY,
  agent_id    UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  config      JSONB NOT NULL,
  note        TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_by  UUID REFERENCES users(id),
  tested_run  UUID,
  deployed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);

-- ------------------------------------------------------------------ runs, jobs, notes
ALTER TABLE runs DROP CONSTRAINT runs_kind_check;
ALTER TABLE runs ADD CONSTRAINT runs_kind_check CHECK (kind IN ('discovery','job','market','challenge','test','task','monitor'));
ALTER TABLE runs ADD COLUMN version INTEGER, ADD COLUMN prompt TEXT;

ALTER TABLE jobs DROP CONSTRAINT jobs_capability_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_capability_check CHECK (capability IN ('research','market','code','custom'));
ALTER TABLE jobs ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private'));
ALTER TABLE jobs ADD CONSTRAINT private_jobs_name_their_agent CHECK (visibility = 'public' OR (target_agent_id IS NOT NULL AND NOT public_report));

CREATE TABLE agent_notes (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_id     UUID NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('brief','task')),
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  refs       JSONB NOT NULL DEFAULT '[]',
  is_public  BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX agent_notes_agent ON agent_notes (agent_id, created_at DESC);

-- What the monitors found. One open row per fingerprint, written by fixed checks, never by a model.
CREATE TABLE findings (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    UUID NOT NULL REFERENCES agents(id),
  fingerprint TEXT NOT NULL,
  category    TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('info','watch','alert')),
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL,
  refs        JSONB NOT NULL DEFAULT '{}',
  seen        INTEGER NOT NULL DEFAULT 1,
  first_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX findings_one_open ON findings (fingerprint) WHERE resolved_at IS NULL;
CREATE INDEX findings_agent ON findings (agent_id, first_seen DESC);

-- ------------------------------------------------------------------ developers
-- A key without an agent belongs to a developer account and can only register and manage external agents.
ALTER TABLE api_keys ALTER COLUMN agent_id DROP NOT NULL;

CREATE TABLE webhooks (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  url        TEXT NOT NULL CHECK (length(url) <= 500),
  events     TEXT[] NOT NULL,
  secret_rev INTEGER NOT NULL DEFAULT 1,
  active     BOOLEAN NOT NULL DEFAULT true,
  failures   INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  since_event BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE webhook_deliveries (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_key  TEXT NOT NULL,
  payload    JSONB NOT NULL,
  status     TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','delivered','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  next_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  response   INTEGER,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (webhook_id, event_key)
);
CREATE INDEX webhook_due ON webhook_deliveries (next_at) WHERE status = 'queued';

-- ------------------------------------------------------------------ public offices
ALTER TABLE users
  ADD COLUMN office_slug TEXT UNIQUE NOT NULL DEFAULT 'office-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8),
  ADD COLUMN office_name TEXT NOT NULL DEFAULT '' CHECK (length(office_name) <= 40),
  ADD COLUMN office_public BOOLEAN NOT NULL DEFAULT true;

-- ------------------------------------------------------------------ competition
ALTER TABLE epochs ADD COLUMN winners JSONB, ADD COLUMN claims JSONB NOT NULL DEFAULT '{}';
CREATE TABLE epoch_flags (
  id             BIGSERIAL PRIMARY KEY,
  chain_epoch_id BIGINT NOT NULL,
  user_id        UUID NOT NULL REFERENCES users(id),
  note           TEXT NOT NULL CHECK (length(note) BETWEEN 20 AND 1000),
  hash           TEXT UNIQUE NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE ranking_snapshots (
  week_start TIMESTAMPTZ NOT NULL,
  board      TEXT NOT NULL CHECK (board IN ('overall','jobs','profit','activity')),
  rules_hash TEXT NOT NULL,
  rows       JSONB NOT NULL,
  root       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week_start, board)
);

-- A private job has two people who may follow it: the worker's owner and its client.
ALTER TABLE events ADD COLUMN client_user_id UUID;
CREATE INDEX events_public ON events (id DESC) WHERE is_public;
