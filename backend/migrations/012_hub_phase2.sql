-- MCP Hub, phase 2: a GitHub repository allowlist in hub policies, and Telegram chats as a webhook channel.
-- Additive only. Existing webhooks become channel 'https' with nothing else changed.

-- Null means any public repository. Entries are owner/name or owner/*.
ALTER TABLE mcp_policies ADD COLUMN github_repos TEXT[] CHECK (github_repos IS NULL OR cardinality(github_repos) <= 50);

-- A Telegram chat is a webhook that is sent as a message. It stays off until its owner confirms the code sent to the chat.
ALTER TABLE webhooks ALTER COLUMN url DROP NOT NULL;
ALTER TABLE webhooks
  ADD COLUMN channel       TEXT NOT NULL DEFAULT 'https' CHECK (channel IN ('https','telegram')),
  ADD COLUMN chat_id       BIGINT,
  ADD COLUMN confirm_hash  TEXT,
  ADD COLUMN confirm_until TIMESTAMPTZ,
  ADD COLUMN confirm_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhooks ADD CONSTRAINT webhooks_target CHECK (
  (channel = 'https' AND url IS NOT NULL AND chat_id IS NULL) OR (channel = 'telegram' AND url IS NULL AND chat_id > 0));
CREATE UNIQUE INDEX webhooks_telegram_chat ON webhooks (agent_id, chat_id) WHERE channel = 'telegram';
