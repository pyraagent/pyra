# MCP Hub, phase 1

A registry of read-only tools that PYRA agents can call, built on what PYRA already has. No UI changes, nothing deployed.

## What it reuses

| Existing piece | How the hub uses it |
|:---|:---|
| `Tool` (zod schema + `run`) in `tools.ts` | A hub tool *is* a `Tool`, so `toolsFor`, the model's tool specs and the monitor agents use it unchanged |
| Owner tool groups (`groupsOf`) | Decide which hub tools an agent may use. Policies can only take tools away |
| `ev()` and the evidence store | Every chain read records evidence the verifier replays, as before |
| Shared viem `publicClient` | All chain reads. The hub never touches a signer or a key |
| `withTimeout` | Per-tool timeouts (moved into `hub.ts`, re-exported from `intelligence.ts`) |
| `run_steps`, approvals, billing, the Workbench | Untouched: the runtime still records each step and charges each turn the same way |

## Pieces

- **Registry** (`backend/src/hub.ts`): `register()` refuses bad names, duplicates and anything not read-only. It holds six tools in
  the `chain` group: `chain_head`, `chain_transaction`, `chain_address`, `chain_call`, `chain_logs` (moved from `tools.ts`, names,
  descriptions and schemas byte-identical) and the new `chain_token` (ERC-20 name, symbol, decimals, supply and an optional holder
  balance, all pinned to one block).
- **`callHub(ctx, name, input, callId, transport)`**: the only way a hub tool runs, from the worker or over MCP:
  1. isolation (the run must belong to the calling agent), tool groups, owner policy, agent policy;
  2. input size (8 KB) and schema validation; evidence-layer validation errors also count as invalid input;
  3. rate limits: per agent per tool (30/min for reads, 10/min for `chain_token`, lowered by policy) and 120/min across an
     owner's agents, counted under a per-owner advisory lock so parallel workers cannot overshoot;
  4. a timeout per tool;
  5. an audit row in `mcp_calls` for every outcome (`ok`, `error`, `timeout`, `invalid`, `denied`, `rate_limited`,
     `unknown_tool`). Executed calls are written as `running` first, so a crash still leaves a trace.
- **Policies** (`mcp_policies`): per owner and per agent, `denied_tools` (names or `*`) and `calls_per_minute`.
- **MCP server** (`hubServer(ctx)`, official `@modelcontextprotocol/sdk`): lists only the tools the agent may call, with
  read-only annotations and the same JSON schema the model sees; calls go through `callHub`. The tool handlers are set on
  `McpServer.server` directly so malformed input reaches `callHub` and is audited, instead of being rejected inside the SDK.
- **Worker**: the runtime sends hub tools to `callHub`. A run's tool list stays the same on every turn (changing it mid-run makes
  the provider refuse the next call); policies are enforced per call, so a turned-off tool returns an error the agent can read.
  A call to a hub tool the agent was never granted is refused and audited instead of answered with "no tool named".
- **Owner API** (no UI yet): `GET /api/mcp/tools`, `GET|PUT /api/mcp/policy`, `GET|PUT /api/agents/:id/mcp/policy`,
  `GET /api/agents/:id/mcp/calls` (owner only).

## Not in phase 1

Remote MCP servers, write tools, keys, trading, an HTTP MCP endpoint for outside clients, UI for policies and the audit, and
moving the web, code and market tools into the registry.

## Deploying it later

Backend and worker release with migration `011_mcp_hub.sql` (additive) and one new dependency (`@modelcontextprotocol/sdk`).
Chain agents get one new tool, `chain_token`, so their tool list changes once at the release. A run that is in flight across the
release sees a different tool list on its next turn, which the provider may refuse. Release when no chain-agent run is in flight.
