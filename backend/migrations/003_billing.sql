-- Phase 4: AI usage is metered per model turn and settled in USDG from the agent's own vault.
SET search_path TO pyra;

ALTER TABLE agents
  ADD COLUMN ai_enabled BOOLEAN NOT NULL DEFAULT true,
  -- Lifetime ceiling on AI charges. Null means only the daily limit and the vault decide.
  ADD COLUMN ai_total_micro BIGINT CHECK (ai_total_micro IS NULL OR ai_total_micro BETWEEN 10000 AND 1000000000),
  ADD COLUMN ai_low_micro BIGINT NOT NULL DEFAULT 1000000 CHECK (ai_low_micro BETWEEN 0 AND 1000000000),
  -- USDG kept for AI that trades, hires and purchases may not touch.
  ADD COLUMN ai_reserve_micro BIGINT NOT NULL DEFAULT 0 CHECK (ai_reserve_micro BETWEEN 0 AND 1000000000),
  ADD COLUMN ai_state TEXT NOT NULL DEFAULT 'ok' CHECK (ai_state IN ('ok','low','paused')),
  ADD COLUMN ai_state_reason TEXT,
  ADD COLUMN ai_retry_at TIMESTAMPTZ,
  -- Trading capital limits, separate from everything above.
  ADD COLUMN trade_max_micro BIGINT CHECK (trade_max_micro IS NULL OR trade_max_micro BETWEEN 0 AND 1000000000),
  ADD COLUMN trade_daily_micro BIGINT CHECK (trade_daily_micro IS NULL OR trade_daily_micro BETWEEN 0 AND 1000000000);

ALTER TABLE runs ADD COLUMN estimate_micro BIGINT, ADD COLUMN billable BOOLEAN NOT NULL DEFAULT true,
  -- What its next step needs, while it waits for funds.
  ADD COLUMN need_micro BIGINT;

-- One payment from a vault to the treasury. It covers a fixed set of usage rows and can settle once.
CREATE TABLE ai_charges (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id     UUID NOT NULL REFERENCES agents(id),
  vault        TEXT NOT NULL,
  treasury     TEXT NOT NULL,
  amount_micro BIGINT NOT NULL CHECK (amount_micro > 0),
  usage_count  INTEGER NOT NULL CHECK (usage_count > 0),
  ref          TEXT UNIQUE NOT NULL,
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','settled','failed')),
  tx_hash      TEXT UNIQUE,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at   TIMESTAMPTZ,
  CHECK (status <> 'settled' OR (tx_hash IS NOT NULL AND settled_at IS NOT NULL))
);
CREATE INDEX ai_charges_agent ON ai_charges (agent_id, created_at DESC);
-- At most one charge per agent is ever in flight.
CREATE UNIQUE INDEX ai_charges_one_open ON ai_charges (agent_id) WHERE status = 'queued';

-- One row per completed model call. Not billable rows are kept too, with the reason, so the history is complete.
CREATE TABLE ai_usage (
  id            BIGSERIAL PRIMARY KEY,
  agent_id      UUID NOT NULL REFERENCES agents(id),
  run_id        UUID NOT NULL REFERENCES runs(id),
  step          INTEGER NOT NULL,
  purpose       TEXT NOT NULL CHECK (purpose IN ('turn','verification')),
  request_id    TEXT UNIQUE,
  model         TEXT NOT NULL,
  served_model  TEXT NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read    INTEGER NOT NULL DEFAULT 0,
  cache_write   INTEGER NOT NULL DEFAULT 0,
  searches      INTEGER NOT NULL DEFAULT 0,
  cost_micro    BIGINT NOT NULL CHECK (cost_micro >= 0),
  billed_micro  BIGINT NOT NULL CHECK (billed_micro >= 0),
  billable      BOOLEAN NOT NULL,
  reason        TEXT,
  charge_id     UUID REFERENCES ai_charges(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, step, purpose),
  CHECK (billable OR (billed_micro = 0 AND reason IS NOT NULL)),
  CHECK (charge_id IS NULL OR billable)
);
CREATE INDEX ai_usage_agent ON ai_usage (agent_id, id DESC);
CREATE INDEX ai_usage_open ON ai_usage (agent_id) WHERE billable AND charge_id IS NULL;

-- What was metered cannot be rewritten, and a settled charge cannot lose or gain usage.
CREATE FUNCTION ai_usage_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'ai usage is permanent'; END IF;
  IF (NEW.agent_id, NEW.run_id, NEW.step, NEW.purpose, NEW.cost_micro, NEW.billed_micro, NEW.billable) IS DISTINCT FROM (OLD.agent_id, OLD.run_id, OLD.step, OLD.purpose, OLD.cost_micro, OLD.billed_micro, OLD.billable)
    THEN RAISE EXCEPTION 'metered usage cannot change'; END IF;
  IF NEW.charge_id IS DISTINCT FROM OLD.charge_id AND OLD.charge_id IS NOT NULL
     AND (SELECT status FROM pyra.ai_charges WHERE id = OLD.charge_id) <> 'failed'
    THEN RAISE EXCEPTION 'usage already belongs to a charge'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_usage_final BEFORE UPDATE OR DELETE ON ai_usage FOR EACH ROW EXECUTE FUNCTION ai_usage_is_final();
CREATE FUNCTION ai_charge_is_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'queued' THEN RAISE EXCEPTION 'this charge is closed'; END IF;
  IF (NEW.agent_id, NEW.amount_micro, NEW.ref, NEW.vault, NEW.treasury) IS DISTINCT FROM (OLD.agent_id, OLD.amount_micro, OLD.ref, OLD.vault, OLD.treasury) THEN RAISE EXCEPTION 'charge terms cannot change'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_charge_final BEFORE UPDATE OR DELETE ON ai_charges FOR EACH ROW EXECUTE FUNCTION ai_charge_is_final();
