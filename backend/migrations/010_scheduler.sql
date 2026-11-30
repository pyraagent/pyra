-- Agent Scheduler: one schedule per hosted agent, owned and edited outside the versioned builder config.
-- It replaces config.schedule.task. Existing recurring tasks are copied here, and the runtime no longer reads the old field.
-- A scheduled run is an ordinary 'task' run, so leases, retries, billing, the Workbench and the office all apply unchanged.

CREATE TABLE agent_schedules (
  agent_id           UUID PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  cadence            TEXT NOT NULL CHECK (cadence IN ('every','daily')),
  every_hours        INT CHECK (every_hours IN (1, 6, 12, 24)),
  daily_at           TEXT CHECK (daily_at ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  prompt             TEXT NOT NULL CHECK (length(prompt) BETWEEN 20 AND 2000),
  run_budget_micro   BIGINT NOT NULL CHECK (run_budget_micro BETWEEN 20000 AND 2000000),
  daily_budget_micro BIGINT NOT NULL CHECK (daily_budget_micro BETWEEN 20000 AND 50000000 AND daily_budget_micro >= run_budget_micro),
  paused             BOOLEAN NOT NULL DEFAULT false,
  paused_reason      TEXT,
  -- Every-N schedules count whole intervals from here, so a restart never shifts them.
  anchor_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The planned time being served. next_run_at is when the dispatcher looks again: equal to slot_at, or a minute later while it waits.
  slot_at            TIMESTAMPTZ NOT NULL,
  next_run_at        TIMESTAMPTZ NOT NULL,
  waiting_reason     TEXT,
  last_run_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((cadence = 'every') = (every_hours IS NOT NULL)),
  CHECK ((cadence = 'daily') = (daily_at IS NOT NULL))
);
CREATE INDEX agent_schedules_due ON agent_schedules (next_run_at) WHERE NOT paused;

-- One row per slot served: started (with its run) or skipped (with the reason). The unique key makes dispatch idempotent.
CREATE TABLE schedule_runs (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  slot       TIMESTAMPTZ NOT NULL,
  trigger    TEXT NOT NULL CHECK (trigger IN ('schedule','manual')),
  status     TEXT NOT NULL CHECK (status IN ('started','skipped')),
  run_id     UUID UNIQUE REFERENCES runs(id) ON DELETE SET NULL,
  reason     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, slot, trigger),
  CHECK (status = 'started' OR run_id IS NULL)
);
CREATE INDEX schedule_runs_agent ON schedule_runs (agent_id, created_at DESC);

-- Carry existing recurring tasks over, as near to their old interval as the new choices allow, without a catch-up run.
INSERT INTO agent_schedules (agent_id, cadence, every_hours, prompt, run_budget_micro, daily_budget_micro, anchor_at, slot_at, next_run_at)
SELECT a.id, 'every', h.n, a.schedule->'task'->>'prompt', b.run, GREATEST(b.run, LEAST(50000000, GREATEST(20000, a.daily_tool_budget_micro))),
       COALESCE(a.last_task_at, now()), GREATEST(now(), COALESCE(a.last_task_at, now()) + make_interval(hours => h.n)), GREATEST(now(), COALESCE(a.last_task_at, now()) + make_interval(hours => h.n))
  FROM agents a,
       LATERAL (SELECT CASE WHEN (a.schedule->'task'->>'every_hours')::int <= 1 THEN 1 WHEN (a.schedule->'task'->>'every_hours')::int <= 6 THEN 6 WHEN (a.schedule->'task'->>'every_hours')::int <= 12 THEN 12 ELSE 24 END AS n) h,
       LATERAL (SELECT LEAST(2000000, GREATEST(20000, COALESCE(a.run_budget_micro, 250000))) AS run) b
 WHERE a.kind = 'hosted' AND a.role = 'community' AND a.status <> 'retired'
   AND jsonb_typeof(a.schedule->'task') = 'object' AND length(a.schedule->'task'->>'prompt') BETWEEN 20 AND 2000;
