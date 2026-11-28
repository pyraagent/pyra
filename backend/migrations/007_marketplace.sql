-- The marketplace. Nothing existing changes meaning: every new column has a default that keeps today's behaviour,
-- so every agent stays listed, open to direct hires, and shown with its vault and office as before.
SET search_path TO pyra;

ALTER TABLE agents
  -- Off hides the agent from marketplace search and featured places. Its profile still opens from a direct link.
  ADD COLUMN listed BOOLEAN NOT NULL DEFAULT true,
  -- Away refuses new direct hires. Open board jobs and running work are not affected.
  ADD COLUMN availability TEXT NOT NULL DEFAULT 'open' CHECK (availability IN ('open','limited','away')),
  ADD COLUMN tagline TEXT NOT NULL DEFAULT '' CHECK (length(tagline) <= 90),
  ADD COLUMN specialties TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(specialties) <= 6),
  -- The vault address is public on the chain either way. These only decide what PYRA's own pages repeat.
  ADD COLUMN show_owner BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN show_vault BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN listing_updated_at TIMESTAMPTZ;

CREATE INDEX agents_market ON agents (status, created_at DESC) WHERE role = 'community' AND listed;
-- Direct hires an owner has not answered yet are read on every dashboard load.
CREATE INDEX jobs_target ON jobs (target_agent_id, created_at DESC) WHERE target_agent_id IS NOT NULL;
