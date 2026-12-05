# Mesh UI parity baseline

This inventory records Mesh UI at upstream commit `f53746d21592b0e77fd4bde9f1df936d3783fb34` for EERO-12, EERO-50 and EERO-51. [The manifest](mesh-ui.json) captures registered routes, package targets, required verification paths and the CLI and MCP command contracts at that revision.

## Desktop and packages

The 21 production paths cover the following surfaces. A 22nd path, `/dev/charts`, is available in development.

| Surface | Paths |
| --- | --- |
| Overview and Internet | `/overview` (default), `/internet`, `/internet/:section` |
| eero and device lists and details | `/eeros`, `/eeros/:eeroId`, `/devices`, `/devices/:deviceId` |
| Profiles, signal and activity | `/profiles`, `/profiles/:profileId`, `/signal`, `/activity` |
| Wi-Fi, guest and network settings | `/settings/wifi`, `/guest`, `/settings/advanced`, `/settings/ports`, `/settings/updates`, `/troubleshooting` |
| Application and account | `/settings`, `/settings/:section`, `/account`, `/account/:section` |

Profile and reservation/port pages depend on NAT mode. The Application section route follows the concrete settings paths so direct links match their intended page. The sign-in screen precedes the authenticated shell. The command palette indexes pages, sections and commands alongside search, shortcuts and undo where available. [Desktop navigation and permissions](../ux/overview.md)

| OS | Package targets | Platform checks |
| --- | --- | --- |
| macOS | Universal DMG and ZIP | Unpacked demo launch and CLI smoke. Aqua titlebar, keyboard shortcuts, tray, login items and Keychain are platform-specific checks. The baseline packages are ad-hoc signed. |
| Windows | NSIS and portable ZIP, x64 and arm64 | Unpacked x64 demo and CLI smoke. Verify the installer adds and removes its CLI PATH entry, the portable ZIP can run from its own directory, and tray, login items and credential storage work. |
| Linux | AppImage, deb and rpm, x64 and arm64 | Unpacked demo and CLI smoke on both architectures. Verify launcher paths, Secret Service, memory-only fallback and desktop-specific tray behavior. |

CI runs typecheck, tests and build on macOS, Windows and Linux. The package workflow separately builds unpacked and distributable packages. The manifest checks configuration and verification coverage. A desktop launch or installer check requires the corresponding OS and packages. [Platform behavior](../platform/cross-platform.md) · [Packaging and smoke checks](../platform/build-and-release.md)

## Application settings and updater

Application settings include startup, tray, automatic updates and update channel, theme and traffic colors, keyboard shortcuts, CLI/MCP access, Reveal secrets, installation help and audit history. Shared settings persist in the host's settings store. Visual preferences and shortcuts use renderer local storage. The Account page owns eero account, notifications, networks and sign-out actions. [Application settings](../ux/pages/settings.md) · [Account](../ux/pages/account.md)

Upstream exposes update check, progress and install state through the Application page and app commands. Installer kind determines availability. Windows NSIS and Linux AppImage can update in place, and the upstream unsigned macOS package links to the release download when an update is available. Package-managed, portable and development installs report their disabled updater state. Upstream automatic checking defaults to the stable channel and repeats roughly every six hours. The fork retains the application settings and command surfaces, and eligible packaged builds use the approved fork feed. Branding, release destination and update feed are outside this parity comparison. [Upstream updater behavior](https://github.com/pkkid/mesh-ui/blob/f53746d21592b0e77fd4bde9f1df936d3783fb34/docs/platform/build-and-release.md#auto-update)

## CLI, MCP and permissions

The manifest lists 155 CLI command IDs in demo and 154 in the eero registry. It derives the demo contract by invoking the CLI with JSON output and inspects the eero registry in process without constructing a live backend. It captures ID, effect, scope, sensitivity, access requirements, permission gate, conditional confirmation and JSON Schema. The manifest also records CLI exit codes, including 3 for required confirmation and 6 for denied access.

The demo MCP server advertises 149 tools through the protocol's `tools/list`. The baseline records each tool's name, input schema and behavior hints. Six commands are intentionally hidden from MCP: the four interactive authentication commands and `app.access.set` and `app.cli.install`. Network-scoped commands accept optional `networkId`. JSON input rules, script handling, formatting and result behavior have separate CLI and MCP suites. [CLI](../architecture/cli.md) · [MCP](../architecture/mcp.md) · [Command catalogue](../architecture/commands.md)

On the eero backend, the GUI controls the CLI and MCP grants independently. The levels are Off, Read only, Changes and Full access. The CLI defaults to Full access, MCP to Changes, and Reveal secrets is off. Only the GUI can change these grants. Sensitive queries also require Reveal secrets, and selected operations require Full access regardless of their effect. Network writes have their own permission, bridge-mode and capability gates. The desktop denies web permission requests and keeps tokens in the engine process, using native secret storage only when a real keychain is available. [Permissions and secret handling](../architecture/security.md)

All 27 disruptive and eight destructive demo commands require explicit confirmation. Four writes require it conditionally when the operation would take devices offline. The engine enforces the same rule across surfaces. The GUI shows an acknowledgement dialog, terminal commands use `--confirm`, JSONL lines carry confirmation individually, and MCP uses the Boolean `confirm` field. The confirmation suite exercises refusal with unchanged demo state and verified state changes after explicit approval. Engine and access suites cover refusal, network permission logic and access changes without real provider calls. [Confirmation rules](../architecture/security.md#confirmation)

## Demo and fake transport

The demo registry adds `demo.scenario.set`, which restores fresh in-memory fixtures before applying a named state. The pinned scenarios are `default`, `signed_out`, `no_networks`, `network_offline`, `eero_offline`, `empty_network`, `many_devices`, `slow`, `errors` and `admin`. Demo writes apply to those fixtures in the current process. A JSONL script can switch scenario, write and read back in one CLI run. The separate fake server on loopback exercises the real client transport using synthetic responses. [Fixture and fake-server testing](../testing.md)

## Run and reproduce

Run from the app root after installing locked dependencies.

```sh
node scripts/check-parity.mjs
pnpm check
```

The checker runs inside Vitest with an in-memory demo CLI host and an in-memory MCP connection. It catches missing baseline paths, pages, commands, tools, package targets, checks and test files, and incompatible changes to parameter schemas and command policy. New routes, tools, commands, optional properties and enum values can pass with the baseline intact. Schema wording and product identity are free to change. The full `pnpm check` runs the referenced behavioral suites alongside the manifest and builds the app.

To reproduce the pinned manifest, create a checkout at the upstream commit, copy these parity files into it, install its locked dependencies, then run `node scripts/check-parity.mjs --record-pinned`. The recorder checks HEAD and requires an unchanged upstream tracked tree before writing the JSON. The regular checker reads the committed manifest.
