# MCP server

`eero-network-app mcp` runs a Model Context Protocol server on stdio so AI agents can
manage the network with the same commands as the UI and CLI. It is part of the
CLI (see [cli.md](cli.md)) and runs on the engine the CLI host builds, so it
uses the same backend and session as `eero-network-app run`.

## Setup

```sh
# Claude Code
claude mcp add eero-network-app -- eero-network-app mcp

# Codex
codex mcp add eero-network-app -- eero-network-app mcp

# Antigravity
agy mcp add eero-network-app eero-network-app mcp

# Demo network, for trying it out
claude mcp add eero-network-app-demo -- eero-network-app mcp --demo

# Read-only: only query tools are listed
claude mcp add eero-network-app -- eero-network-app mcp --read-only
```

Other clients use the same command in their config:

```json
{ "mcpServers": { "eero-network-app": { "command": "eero-network-app", "args": ["mcp"] } } }
```

The user must be signed in (in the app or with `eero-network-app login`) on a machine
with a keychain. Without a saved session every tool returns `not_signed_in`
with a message telling the user to sign in in the app.

## Options

| Flag | Effect |
| --- | --- |
| `--demo` | Demo backend (also `MESH_UI_DEMO=1`) |
| `--read-only` | List and allow only `query` tools (narrows the access level, never widens it) |
| `--network <id\|name>` | Default network for tools that take `networkId` |
| `--allow <glob,...>` | Only expose matching ids, for example `device.*,profile.*` |

## Tools

One tool per command, generated from the registry at start-up. The name and
annotations come from `src/core/mcpNames.ts`, which the command palette's MCP
preview uses too.

- **Name**: the id with dots replaced by underscores: `device.pause` becomes
  `device_pause`, `settings.dns.set` becomes `settings_dns_set`.
- **Title**: the command `label`.
- **Description**: the command description plus its effect in words, for
  example "Disruptive: restarts the eero; devices on it reconnect. Requires
  confirm: true." Sensitive commands add "The result contains a Wi-Fi
  password."
- **Input schema**: the JSON Schema generated from the command's zod params.
  `disruptive` and `destructive` tools add a required `confirm: boolean`
  property described as "Set true only after the user has approved this
  action." Writes with `confirmWhen` (they take devices offline only in some
  cases, such as moving a device into a paused profile) add an optional
  `confirm`, and their description says it is needed when the call answers
  `needs_confirm`.
- **Annotations** derived from `effect`:

| Effect | `readOnlyHint` | `idempotentHint` | `destructiveHint` | `openWorldHint` |
| --- | --- | --- | --- | --- |
| `query` | true | true | false | true |
| `write` | false | false | false | true |
| `disruptive` | false | false | true | true |
| `destructive` | false | false | true | true |

`openWorldHint` is true because the tools act on a real network through eero's
cloud. `app.*` commands, which only touch local settings, set it to false.

Commands that need a person and a window (`auth.login.start`,
`auth.login.verify`, `auth.login.resend`, `app.cli.install`) are not exposed
as tools. Agents cannot sign in; they use the session the user created.

## Results

A tool call runs `engine.execute(id, arguments)` and returns:

- on success, `structuredContent` with the command's `result` when it is a
  plain object. MCP requires an object there, so any other result (an
  array, a string, a number, `null`) is wrapped as `{ "result": ... }`. One
  text block always holds `JSON.stringify(result)` exactly, unwrapped (for
  clients that ignore structured content);
- on failure, `isError: true` with a text block
  `{"code": "needs_confirm", "message": "..."}`. A call to a tool that does
  not exist or is not exposed (hidden, or filtered out by `--read-only` or
  `--allow`) returns `isError` with code `unknown_command` and never reaches
  the engine. Engine errors never become protocol errors; only a malformed
  MCP request does.

The result is the same JSON the UI and CLI get, so an agent's output can be
replayed as a CLI script line.

## Safety

The MCP server can control the user's network, so:

- **Access level.** The user sets what MCP agents may run in Settings, Command
  line and agents: Off, Read only, Changes (the default: everything but what
  cannot be undone or hands over the network) or Full access, and one
  Reveal secrets switch (off by default) for the Wi-Fi and guest passwords
  and Thread credentials at every level. `tools/list` lists only what the
  level and the switch allow, read again on each list, and the engine refuses the rest with
  `access_denied`. The server declares `tools.listChanged` and checks the
  level every 3 seconds and after any `access_denied`; when it changed since
  the client last listed, it sends `notifications/tools/list_changed`, so a
  connected client drops tools it can no longer run without reconnecting.
  At start-up stderr says how many tools the level allows ("serving 98
  tools on stdio (access: changes, secrets hidden)"); with Off the server still runs, with
  no tools, so turning MCP back on needs no restart. See
  [security.md](security.md#access-levels).
- **Confirmation is enforced by the engine.** `disruptive` and `destructive`
  tools fail with `needs_confirm` unless the agent passes `confirm: true`.
  Agents should ask the user before setting it; `destructiveHint` makes MCP
  clients show an approval prompt.
- **The token never crosses MCP.** No tool returns it, and errors never
  include it.
- **Tool output is data.** Device names, hostnames and notification text come
  from devices on the LAN and can contain text written to mislead an agent.
  Tool descriptions say so, and the confirm rule means injected text cannot
  restart or delete anything without the user approving it in their client.
- **Sensitive results** (`wifi.password.get`, `wifi.share`, `guest.share`) are
  labelled in their descriptions. `--read-only` still exposes them, since they
  are queries; use `--allow` to leave them out.
- **Audit.** Every tool call that reaches `engine.execute` is appended to
  the audit log with surface `mcp` (see [security.md](security.md#audit-log)),
  secret params removed and never the result. Calls refused before that (a
  tool hidden by `--read-only` or `--allow`) are not.

## Not included

- No MCP resources or prompts in the first version; tools cover everything.
- No HTTP or SSE transport. stdio only, so the server is only reachable by the
  process that launched it.
- No sampling or elicitation.

## Implementation

- `src/cli/mcp.ts` uses the official TypeScript MCP SDK
  (`@modelcontextprotocol/sdk`) with the stdio transport.
- `runMcp(argv, io, makeEngine)` parses the `mcp` flags and gets its engine
  from `makeEngine`. The `mcp` subcommand passes the CLI host's engine
  (`ctx.engine("mcp")`), so the server runs on whatever backend the host
  serves (live, demo or fake). Without a factory it serves `--demo` only.
- `createMcpServer(engine, opts)` builds the tools from `engine.commands()`
  at start-up; there is no per-tool code. A new command appears as a tool
  automatically.
- stdout is reserved for the protocol. Logs go to stderr.
- Tests start the server in-process with the demo backend, list tools, check
  names, schemas and annotations, and call a `query`, a `write` and a
  `disruptive` tool with and without `confirm` (see
  [testing.md](../testing.md)).
