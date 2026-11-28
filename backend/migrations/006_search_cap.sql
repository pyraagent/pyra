-- One web search allowance per run. Nothing existing changes meaning: the new column is empty for every run so far.

-- The tool list is part of the prompt prefix the model's earlier reasoning is bound to. If the allowance changed between
-- calls, the provider refused the next call. A run now fixes the number on its first call and keeps it, also across restarts.
ALTER TABLE runs ADD COLUMN search_cap INTEGER CHECK (search_cap >= 0);
