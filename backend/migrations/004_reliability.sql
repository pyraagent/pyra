-- Phase 6. Nothing existing changes meaning: new columns have defaults and the new table starts empty.

-- Hashes of the blocks the index stopped at, so a chain that changed its mind is noticed.
CREATE TABLE chain_blocks (number BIGINT PRIMARY KEY, hash TEXT NOT NULL);

-- A transaction is final once its receipt was read again behind the chain's finalized block.
ALTER TABLE chain_txs ADD COLUMN final BOOLEAN NOT NULL DEFAULT false;
-- Older rows were checked when they were mined and their signed bytes are gone, so there is nothing to send again.
UPDATE chain_txs SET final = true WHERE status IN ('confirmed','failed');
CREATE INDEX chain_txs_unsettled ON chain_txs (block_number) WHERE NOT final AND hash IS NOT NULL AND status IN ('confirmed','failed');

-- Reads that get slow as these tables grow.
CREATE INDEX ledger_block ON ledger (block_number) WHERE block_number IS NOT NULL;
CREATE INDEX ledger_agent_kind ON ledger (agent_id, kind, created_at);
CREATE INDEX jobs_agent ON jobs (assigned_agent_id, created_at DESC);
CREATE INDEX jobs_client ON jobs (client_user_id, created_at DESC);
CREATE INDEX jobs_recent ON jobs (created_at DESC);
CREATE INDEX runs_agent ON runs (agent_id, created_at DESC);
CREATE INDEX runs_job ON runs (job_id);
CREATE INDEX verifications_agent ON verifications (agent_id, created_at DESC);
CREATE INDEX verifications_job ON verifications (job_id);
CREATE INDEX chain_txs_agent ON chain_txs (agent_id, created_at DESC);
CREATE INDEX chain_txs_job ON chain_txs (job_id) WHERE job_id IS NOT NULL;
CREATE INDEX chain_txs_recent ON chain_txs (created_at DESC);
CREATE INDEX events_type ON events (type, id DESC);
