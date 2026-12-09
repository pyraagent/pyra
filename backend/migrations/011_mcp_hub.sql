-- MCP Hub, phase 1: owner and agent policies for hub tools, and an audit row for every hub call.
-- Additive only. Policies can only take tools away or lower limits; what an agent may use still starts from its tool groups.

CREATE TABLE mcp_policies (
  scope            TEXT NOT NULL CHECK (scope IN ('owner','agent')),
  -- users.id for an owner policy, agents.id for an agent policy.
  subject_id       UUID NOT NULL,
  -- Tool names, or '*' for every hub tool.
  denied_tools     TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(denied_tools) <= 64),
  calls_per_minute INT CHECK (calls_per_minute BETWEEN 1 AND 120),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject_id)
);

-- Written as 'running' before a tool starts and finished afterwards, so a crash mid-call still leaves a trace,
-- and so concurrent calls count against the rate limit.
CREATE TABLE mcp_calls (
  id            BIGSERIAL PRIMARY KEY,
  agent_id      UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  owner_user_id UUID,
  run_id        UUID REFERENCES runs(id) ON DELETE SET NULL,
  call_id       TEXT,
  tool          TEXT NOT NULL,
  transport     TEXT NOT NULL CHECK (transport IN ('worker','mcp')),
  status        TEXT NOT NULL CHECK (status IN ('running','ok','error','timeout','invalid','denied','rate_limited','unknown_tool')),
  input         JSONB,
  error         TEXT,
  ms            INT NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX mcp_calls_agent ON mcp_calls (agent_id, created_at DESC);
CREATE INDEX mcp_calls_owner ON mcp_calls (owner_user_id, created_at DESC) WHERE owner_user_id IS NOT NULL;
