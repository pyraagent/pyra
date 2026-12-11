# MCP Hub, phase 2: release summary

For approval. Nothing here is pushed or deployed. Phase 1 (release `20261210062005`, migration 011) is live and was
validated by a real VEX monitor run on 2026-12-10 16:34 UTC (`chain_head` through the hub, audited, cost in line).

## What ships

- **GitHub, read-only**: `github_file` moved into the hub unchanged, and four new tools (`github_repo`,
  `github_commits`, `github_issues`, `github_issue`) in the `code` group. Public repositories only, no token, every read
  is evidence and a `mcp_calls` row. Repository names can no longer walk to other `api.github.com` paths (`../x`).
- **Per-agent permissions**: a GitHub repository allowlist on owner and agent hub policies (`owner/name`, `owner/*`).
- **Telegram notifications**: an owner links a private chat to an agent with a 6-digit code the PYRA bot sends to it.
  Delivered through the existing webhook queue (`channel = 'telegram'`).
- **Integrations UI**: a Connect tab in an agent's owner panel in the Office (six tabs, kept on one row on a desktop).
- **Bot**: `/notify` tells a user their chat id.

Design and security notes: [PHASE2-PLAN.md](PHASE2-PLAN.md).

## Changed files

Backend (`backend/`)

| File | Change |
|:---|:---|
| `migrations/012_hub_phase2.sql` | new, additive |
| `src/telegram.ts` | new: link, confirm, unlink, deliveries routes |
| `src/hub.ts` | GitHub tools, repository allowlist, agent policy answer gains `github_tools` and `owner_github_repos` |
| `src/evidence.ts` | GitHub views of `source` evidence, stricter repository names |
| `src/webhooks.ts` | Telegram send and text, delivery by channel |
| `src/developer.ts` | https webhook routes only touch https webhooks |
| `src/tools.ts` | code tools come from the hub |
| `src/config.ts` | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_API`; `*_TOKEN_FILE` read like other secrets |
| `src/server.ts` | mounts the Telegram routes |
| `src/runtime.ts` | activity state for the new tools |
| `test/hub-phase2.test.ts` | new, 18 tests and 1 live GitHub test run on request |
| `test/global-setup.ts` | test-only Telegram settings (one line) |

Frontend (`frontend/`)

| File | Change |
|:---|:---|
| `src/components/Integrations.tsx` | new |
| `src/components/AgentSide.tsx` | Connect tab |
| `src/styles/docs.css`, `src/styles/office.css` | Integrations styles; owner-panel tabs stay on one row |
| `e2e/integrations.spec.ts` | new browser spec |
| `playwright.config.ts` | include the new spec |

Bot (`pyra bot/`): `src/app.mjs`, `src/bot.mjs` (`/notify`), `test/app.test.mjs`.

Docs: `docs/mcp-hub/PHASE2-PLAN.md`, this file, screenshots in `docs/mcp-hub/integrations/`.

**Not part of this release**: earlier local test-infrastructure work that never reached the published repository
(the offline chain snapshot, `e2e/run-isolated.mjs` itself, the stack's clean shutdown, a scenario timing fix). It
stays out of the phase 2 commit; only the lines above that phase 2 needs go in.

## Migration 012

Additive and safe to run with the services up:

- `mcp_policies.github_repos TEXT[]`, null by default (null means any public repository).
- `webhooks`: `url` nullable; `channel` (default `https`), `chat_id`, `confirm_hash`, `confirm_until`,
  `confirm_tries`; a check that https rows have a url and Telegram rows a positive chat id; one Telegram row per agent
  and chat. Production has 0 webhooks today.

Applied by `migrate()` on API start, under the advisory lock, with its sha256 checked.

## Environment

| Setting | Needed | Notes |
|:---|:---|:---|
| `TELEGRAM_BOT_TOKEN_FILE` | for Telegram only | A new systemd credential (`LoadCredential=telegram_bot_token:/etc/pyra/secrets/telegram_bot_token`, root 0600) holding the PYRA bot's existing token. A production credential change: needs its own approval. Without it the release still works and the Connect tab says Telegram is not configured |
| `TELEGRAM_API` | no | Defaults to `https://api.telegram.org` |

Nothing else changes. Production has no `*_TOKEN_FILE` setting today, so reading those files changes nothing.
`PYRA_TOKEN` stays a plain setting.

## Release steps (when approved)

The phase 1 procedure, with the phase 1 scripts adapted:

1. Preflight: no live runs, no pending chain transactions, no schedule due in 15 minutes, and no run of an agent with
   the `code` group in flight (their tool list grows by four).
2. Back up the database and `/etc/pyra/pyra.env`; build the release in `/opt/pyra/releases/<ts>` with
   `npm ci --omit=dev`.
3. Rehearse 012 and the rollback on a scratch copy of the database.
4. Switch `/opt/pyra/current`, restart `pyra-api` then `pyra-worker`; confirm 012 applied with the matching sha256.
5. Verify: health and deep health, `/api/mcp/tools` lists 11 read-only tools, owner routes answer 401 signed out,
   Connect tab loads, phase 1 chain tools unchanged, worker heartbeat.
6. Separately approved: add the Telegram credential, then deploy the bot with `/notify`.

## Rollback

1. Remove Telegram links so the old code never sees a Telegram row (it would try to post to an empty address, and
   its Developers page would list the row): `DELETE FROM pyra.webhooks WHERE channel = 'telegram';`
   Their deliveries go with them. Owners link again after a later re-release.
2. `ln -sfn /opt/pyra/releases/20261210062005 /opt/pyra/current && systemctl restart pyra-api pyra-worker`
3. Leave migration 012 in place. The phase 1 code ignores `github_repos` and the new webhook columns, and its own
   webhook inserts still pass the new check (channel defaults to `https`, url set).
4. Bot: redeploy the previous bot release if `/notify` went out.

Restoring the pre-release backup is only for a damaged database; it would lose anything written after the release.

## Results (local, 2026-12-11)

| Suite | Result |
|:---|:---|
| Backend (`PYRA_CHAIN=snapshot npm test`) | 350 passed, 1 skipped (the live GitHub read, run separately and passed) |
| Backend typecheck, `test:ops` | clean, 12 passed |
| Bot (`npm test`) | 137 passed |
| Frontend build (typecheck + Vite) | clean |
| Browser specs (`node e2e/run-isolated.mjs`) | all 11 specs passed, 49 tests, including `integrations` (4) |

Covered by the new tests: link, wrong code, expired code, 5-try lock, unreachable chat, rate limits, chats per agent,
other owners refused (404), signed-out refused (401), cookie-only cross-site form refused (401), no foreign CORS
origin, https webhook routes unable to touch Telegram rows, Telegram not configured (503 and no sends, unlink still
works), the bot token absent from every answer, stored row and log line, repository allowlist for owner and agent,
malformed input audited, and in the browser: the GitHub list flow saved and reloaded, the full Telegram flow with a
wrong code and an unreachable chat, six tabs on one row at 1440, 1280 and 1024 px, and no sideways scroll on a phone.

Earlier runs had two flaky browser failures (`phase3` directory search clicked an animating card, `journey` timed out
on a local withdrawal). Both passed on their own and in the final full run; neither touches phase 2 code.

## Remaining before release

- Approval to release backend, worker and migration 012.
- Separate approval for the Telegram credential on the server and for the bot deploy. Without them phase 2 still
  ships, with Telegram shown as not configured.
- Publishing: copy only the phase 2 files listed above into the published repository (the test-infrastructure work
  stays out), commit as pyraagent, and let CI pass before the release.
- Still open from before, unrelated to phase 2: the frontend `zod` advisory GHSA-mrhx-c7xc-m3w5.
