# MCP Hub, phase 2: GitHub and Telegram

Phase 1 is live (release `20261210062005`, migration 011). Phase 2 adds read-only GitHub tools and owner-authorized
Telegram notifications, built on pieces PYRA already has. Local implementation only: nothing is pushed or deployed
without approval.

## Principles

- Reuse before adding. GitHub reads go through the evidence fetcher that `github_file` already uses. Telegram messages
  go through the webhook queue that external agents already use. No second notification system, no second fetcher.
- Read-only. No GitHub token, no private repositories, no writes to GitHub. The Telegram side only sends messages to
  a chat its owner has proven they control.
- Every hub call keeps the phase 1 guarantees: isolation, tool groups, owner and agent policies, input validation,
  rate limits, timeouts and one `mcp_calls` audit row per outcome.
- No new dependency.

## What it reuses

| Existing piece | Phase 2 use |
|:---|:---|
| `github_file` tool (`tools.ts`) | Moves into the hub registry with its name, description and schema unchanged |
| `source` evidence and `safeGet` (`evidence.ts`) | Every GitHub read: https only, public addresses only, checked at connect time, 2 MB cap, evidence row the verifier replays |
| `code` tool group | Grants the GitHub tools, as it grants `github_file` today |
| `mcp_policies` (011) | Gains a per-owner and per-agent GitHub repository allowlist |
| `webhooks` and `webhook_deliveries` (002) | A Telegram chat is a webhook with `channel = 'telegram'`; queueing, retries, back-off and switch-off after 15 failures are shared |
| `events` | Private audit events for code sends, links and unlinks |
| @PyraAssistantBot (`pyra bot/`) | Same bot identity sends the messages; the bot gains a `/notify` command that tells a user their chat id |

## 1. GitHub read-only tools (group `code`)

| Tool | Reads | Notes |
|:---|:---|:---|
| `github_file` | a file, or a folder listing | moved from `tools.ts`, unchanged for the model |
| `github_repo` | repository facts | description, default branch, license, archived, fork, stars, forks, open issues, last push |
| `github_commits` | recent commits on a branch, optionally for one path | sha, author, date, first line of the message; 1 to 30 |
| `github_issues` | open, closed or all issues and pull requests | number, title, state, kind, author, labels, comment count, dates; 1 to 30 |
| `github_issue` | one issue or pull request | the above plus the body (cut at 6000 characters) and, for a pull request, whether and when it merged |

- Implemented as views of the existing `source` evidence kind (`view: repo | commits | issues | issue`), so the
  verifier already demands quotes for them and no evidence-kind migration is needed. Responses are projected to the
  fields above, so evidence stays small and quotable.
- Repository names are validated once in `EvidenceRef`: `owner/name`, and neither part may be `.` or `..`
  (today `../x` passes the pattern and would walk `api.github.com` paths; the fix covers `github_file` too).
- Rate: 20 calls per agent per minute per tool. GitHub allows 60 unauthenticated API calls per hour per server
  address; past that GitHub answers 403 and the agent gets a recorded failure it can cite. A read-only token is a
  later, separately approved change.

## 2. Per-agent permissions

- `mcp_policies.github_repos TEXT[]`, null meaning any public repository. Entries are `owner/name` or `owner/*`,
  compared case-insensitively. An owner policy and an agent policy both apply: a repository must pass each one
  that is set. A refused repository is audited as `denied`.
- Unchanged from phase 1: `denied_tools` turns any GitHub tool off for one agent or all of an owner's agents, and
  `calls_per_minute` lowers limits.
- Telegram notifications are per agent and per chat, with their own event list.

## 3. Authorized Telegram notifications

Linking proves both sides: the PYRA account (a signed-in owner of the agent) and the chat (it received a code).

1. The owner sends `/notify` to @PyraAssistantBot in a private chat. The bot replies with that chat's id. Only
   private chats can link in phase 2.
2. In PYRA the owner calls `POST /api/agents/:id/telegram { chat_id, events }`. The backend stores an inactive
   Telegram webhook and sends a 6-digit code to that chat. Only a hash is stored. It expires after 10 minutes and
   allows 5 tries. If Telegram refuses the message (the user never started the bot), nothing is kept.
3. The owner confirms with `POST /api/agents/:id/telegram/:hook/confirm { code }`. Only then does the webhook
   turn on, starting from the newest event, so nothing older is sent.

- Limits: 5 code messages per owner per hour, and 3 per chat per hour, so the bot cannot be used to flood
  someone. At most 3 linked chats per agent.
- Messages are plain text (no Telegram markup), at most 4096 characters, built from the same event payload a
  webhook receives: what happened, the agent, and the job title, amount or transaction when the event has one.
- The existing webhook routes only ever touch `https` webhooks, so a Telegram row cannot be switched on
  without its code through them.
- The bot token comes from `TELEGRAM_BOT_TOKEN` (or `TELEGRAM_BOT_TOKEN_FILE`). Without it, the Telegram routes
  answer 503 and nothing is sent. The token is never logged or stored in the database.
- Routes, owner only: `GET|POST /api/agents/:id/telegram`, `POST .../:hook/confirm`, `DELETE .../:hook`,
  `GET .../:hook/deliveries`.

## 4. Audit

- Hub calls: unchanged `mcp_calls` rows for every GitHub tool outcome, including repository refusals.
- Telegram: every message is a `webhook_deliveries` row (status, attempts, Telegram's answer code, error). Code
  sends, links and unlinks are private events (`telegram.code_sent`, `telegram.linked`, `telegram.unlinked`) that
  only the owner sees.

## Data changes (migration 012, additive)

- `mcp_policies.github_repos TEXT[]` (null by default).
- `webhooks`: `url` becomes nullable; new `channel` (`https` default, `telegram`), `chat_id`, `confirm_hash`,
  `confirm_until`, `confirm_tries`; a check that an https webhook has a url and a Telegram one has a positive
  chat id; one Telegram row per agent and chat. Existing rows become `channel = 'https'` with nothing else changed.

## Tests

- GitHub: registry and model-facing specs (`github_file` unchanged), repository-name validation, projections from
  recorded GitHub answers, policy allowlist (owner, agent, wildcard, case), denied and invalid calls audited,
  MCP listing. One live read of a public repository, run only when asked (`LIVE_GITHUB=1`).
- Telegram, against a fake Telegram API: link, wrong code, expired code, 5-try lock, rate limits, refusal when the
  bot cannot reach the chat, another owner's agent refused, delivery of a real event, nothing older delivered,
  failure back-off, existing https webhook routes unable to touch Telegram rows, unlink.
- Bot: `/notify` in a private chat and in a group.
- The full backend suite, `test:ops`, the bot suite and typecheck.

## Integrations UI

A **Connect** tab (the Integrations UI) in an agent's owner panel in the Office (`frontend/src/components/Integrations.tsx`), built from
the panel's existing tabs, status pills, fields, buttons and toasts. It calls only the owner APIs above.

- GitHub (hosted agents): whether the agent has the GitHub tools, "any public repository" or "only the ones I list",
  add (owner/name, owner/* or a github.com address) and remove, and the owner-wide list when one is set. The agent
  policy answer gains `github_tools` and `owner_github_repos` for this.
- Telegram (every agent): linked, waiting for the code, or off with the reason; the three steps with a link to the
  bot; chat id and events; the code box; send a new code; unlink. When the server has no bot token it says so and
  shows no form. Errors are the API's own messages.

## Security checks

- State-changing routes need a signed-in owner: anonymous calls answer 401 and other owners 404. Sign-in is a bearer
  token in the `authorization` header, never a cookie, so a cross-site form cannot carry it (tested: a cookie-only
  form post answers 401), and CORS names no foreign origin.
- The bot token is only ever in the outgoing request path. Tested absent from every answer (including `/api/config`
  and `/api/health/deep`), from stored webhooks, deliveries, events and hub calls, and from console output when
  Telegram cannot be reached.

## Not in phase 2

GitHub tokens, private repositories, writes to GitHub, GitHub webhooks into PYRA, group-chat notifications, and an
HTTP MCP endpoint for outside clients.

## Release, when approved

Backend and worker with migration 012 and `TELEGRAM_BOT_TOKEN_FILE` added to the systemd credentials; the bot with
`/notify`. Agents with the `code` group get four new tools, so release when no code-agent run is in flight
(the same rule as phase 1). The same backup, rehearsal and rollback procedure as phase 1.
