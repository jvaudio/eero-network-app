# Meshly

<img src="build/icon.svg" width="80" height="80" alt="Meshly’s connected M mark">

Manage your eero mesh network from a desktop app with a shared command line and MCP server. This project is an independent app based on Mesh UI.

- See your Internet connection, mesh nodes, devices, profiles, guest Wi-Fi, usage, network settings, and activity.
- Manage devices, profiles, schedules, reservations, port forwards, and guest access. Changes that can take devices offline require confirmation.
- Use the command palette to find pages, settings, devices, and commands. Set your preferred light or dark theme.
- Start with **Try demo mode** on the sign-in screen to explore synthetic networks without an eero account.

The baseline targets macOS on Apple silicon and Intel, Windows x64 and arm64, and Linux x64 and arm64. Local builds have a distinct app ID, user-data path, and launcher. The public fork is the update destination. Distribution notices and signing remain open. [Build and release](docs/platform/build-and-release.md) · [Upstream provenance](docs/platform/upstream.md)

## Build and verify locally

Use Node 24 and pnpm. Run the commands from this checkout.

```sh
pnpm install --frozen-lockfile
pnpm check
node scripts/check-parity.mjs
pnpm -s meshly --demo run app.info
pnpm ui:shot --route overview --out /tmp/eero-overview.png
```

Run `pnpm dist:dir` for an unpacked build or `pnpm dist` to build the host platform's packages. Run `MESH_UI_HEADLESS=1 pnpm dist:smoke` to check the unpacked app against synthetic data.

## CLI and MCP

The installed `meshly` launcher uses the app's own settings and session. The source checkout also accepts the previous command names as compatibility aliases.

```sh
meshly --demo commands
meshly --demo run network.list
meshly --demo run device.list
meshly --demo mcp --read-only
```

The CLI keeps the existing command IDs, parameters, output, and `--confirm` behavior. The MCP server uses stdio and keeps the existing tool names and access levels.

```json
{
  "mcpServers": {
    "meshly": {
      "command": "meshly",
      "args": ["--demo", "mcp", "--read-only"]
    }
  }
}
```

[CLI](docs/architecture/cli.md) · [MCP](docs/architecture/mcp.md) · [Command catalog](docs/architecture/commands.md)

## Session and access

Eero session tokens stay in the app's main process or CLI host. The app saves them with OS-backed encryption when available. Without it, the session stays in memory. Set CLI and MCP access levels in the app's Application settings. [Security architecture](docs/architecture/security.md)

[Contributor guidance](AGENTS.md) · [Documentation](docs/README.md)
