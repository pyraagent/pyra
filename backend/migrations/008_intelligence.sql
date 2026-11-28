-- Agent Intelligence V2: plans, timeouts, sandboxed compute, scoped memory and owner approvals.
-- Additive only. Every existing run, job, verification and charge reads the same as before.

-- ------------------------------------------------------------------ runs
-- The agent's own plan, rewritten as it works. Progress is read from it, never estimated.
ALTER TABLE runs ADD COLUMN plan JSONB NOT NULL DEFAULT '[]',
  -- Wall-clock limit. Time spent waiting for its owner or for funds does not count against it.
  ADD COLUMN timeout_at TIMESTAMPTZ,
  -- Set while the run is parked on an owner decision.
  ADD COLUMN waiting TEXT CHECK (waiting IN ('approval')),
  -- The code-execution sandbox, kept for the whole run so files survive between steps.
  ADD COLUMN container_id TEXT;

ALTER TABLE run_steps DROP CONSTRAINT run_steps_kind_check;
ALTER TABLE run_steps ADD CONSTRAINT run_steps_kind_check CHECK (kind IN ('llm','tool','verify','server','memory','approval'));

-- Sandboxed code the provider ran for the agent, and api responses this server fetched, are evidence like any other read.
ALTER TABLE evidence DROP CONSTRAINT evidence_kind_check;
ALTER TABLE evidence ADD CONSTRAINT evidence_kind_check CHECK (kind IN ('url','rpc','source','compile','market','compute','api'));

ALTER TABLE ai_usage ADD COLUMN compute INTEGER NOT NULL DEFAULT 0;

-- ------------------------------------------------------------------ memory
-- What an agent keeps between runs. A memory written while working for a client is that client's:
-- it is only recalled in that client's later jobs, and the client can read and erase it.
CREATE TABLE agent_memories (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id       UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  client_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  run_id         UUID REFERENCES runs(id) ON DELETE SET NULL,
  job_id         UUID REFERENCES jobs(id) ON DELETE SET NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('fact','preference','lesson')),
  content        TEXT NOT NULL CHECK (length(content) BETWEEN 8 AND 600),
  tsv            TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  uses           INTEGER NOT NULL DEFAULT 0,
  used_at        TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX agent_memories_scope ON agent_memories (agent_id, client_user_id, created_at DESC);
CREATE INDEX agent_memories_tsv ON agent_memories USING GIN (tsv);

-- ------------------------------------------------------------------ approvals
-- One row per sensitive call. The call id makes a resumed run, or a developer's retry with the same idempotency key,
-- find its decision instead of asking twice. Calls from external agents through the API have no run.
CREATE TABLE approvals (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        UUID REFERENCES runs(id) ON DELETE CASCADE,
  agent_id      UUID NOT NULL REFERENCES agents(id),
  owner_user_id UUID NOT NULL REFERENCES users(id),
  call_id       TEXT NOT NULL UNIQUE,
  tool          TEXT NOT NULL,
  input         JSONB NOT NULL,
  amount_micro  BIGINT,
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  note          TEXT,
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at    TIMESTAMPTZ
);
CREATE INDEX approvals_owner ON approvals (owner_user_id, created_at DESC);
CREATE INDEX approvals_pending ON approvals (expires_at) WHERE status = 'pending';
