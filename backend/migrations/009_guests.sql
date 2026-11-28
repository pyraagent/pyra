-- Guest Agent Builder: public profiles published without an account, and claimed later by a signed-in owner.
-- A table of its own, so nothing that reads agents (jobs, escrow, vaults, runs, billing, reputation, scoring,
-- leaderboards, events) can ever see a guest profile. Claiming creates an ordinary draft agent for the claimant.

CREATE TABLE guest_agents (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  purpose       TEXT NOT NULL,
  avatar        JSONB NOT NULL,
  capabilities  TEXT[] NOT NULL,
  model         TEXT NOT NULL,
  tools         TEXT[] NOT NULL,
  -- The whole builder configuration, private instructions included. Never served; on claim it becomes version 1.
  config        JSONB NOT NULL,
  -- sha256 of the one-time claim code. Cleared the moment it is used or the profile is removed.
  claim_hash    TEXT UNIQUE,
  status        TEXT NOT NULL DEFAULT 'unclaimed' CHECK (status IN ('unclaimed','claimed','removed')),
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A keyed hash of the publisher's address, used only for limits. The address itself is never stored.
  creator       TEXT NOT NULL,
  claimed_at    TIMESTAMPTZ,
  claimed_by    UUID REFERENCES users(id),
  agent_id      UUID REFERENCES agents(id) ON DELETE SET NULL,
  hidden_at     TIMESTAMPTZ,
  hidden_reason TEXT,
  reports       INT NOT NULL DEFAULT 0,
  CHECK ((status = 'claimed') = (claimed_at IS NOT NULL AND claimed_by IS NOT NULL)),
  CHECK (status = 'unclaimed' OR claim_hash IS NULL)
);
CREATE INDEX guest_agents_new ON guest_agents (created_at DESC) WHERE hidden_at IS NULL AND status <> 'removed';
CREATE INDEX guest_agents_creator ON guest_agents (creator, created_at DESC);

-- One report per address per profile. Enough distinct reports hide a profile until an admin looks.
CREATE TABLE guest_reports (
  guest_id   UUID NOT NULL REFERENCES guest_agents(id) ON DELETE CASCADE,
  reporter   TEXT NOT NULL,
  reason     TEXT NOT NULL CHECK (reason IN ('spam','scam','impersonation','offensive','other')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guest_id, reporter)
);
