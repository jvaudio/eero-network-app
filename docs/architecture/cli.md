# CLI

`eero-network-app` is the command line surface. Anything a person can do in the window,
the CLI can do headless, because both call the same `engine.execute` on the
same command registry. The MCP server is a subcommand of the CLI (see
[mcp.md](mcp.md)).

## How the CLI runs

**Decision: the CLI runs through the Electron binary in headless mode.** The
`eero-network-app` launcher starts the installed app binary with a `--cli` flag. Main
sees the flag before `app.whenReady()` and:

- creates no window, hides the dock icon on macOS (`app.dock.hide()`) and
  takes no single-instance lock, so it runs next to an open app window;
- keeps `userData` at the normal config dir (so it shares `session.json`,
  `settings.json` and the `safeStorage` key) but moves Chromium's
  `sessionData` and caches to a `cli/` subfolder so two processes never fight
  over the same Chromium profile files;
- builds the engine with the Electron `SecretStore`, runs the subcommand, and
  exits with the exit code below;
- never shows a window or dialog, on any OS: before anything else it replaces
  `dialog.showErrorBox` with a stderr line and handles `uncaughtException`
  and `unhandledRejection` by printing `mesh-ui: internal error: <first
  message line>` (no stack, no other error fields, so no token or network
  data) and exiting 1 (`src/main/cli-host.ts`).

**The CLI is always headless.** The CLI and MCP surfaces never show UI. On
Linux the dev launcher (`scripts/mesh-ui-dev.mjs`) and the packaged
`/usr/bin/eero-network-app` launcher (`build/linux/eero-network-app`) also remove `DISPLAY`
and `WAYLAND_DISPLAY` from the child and add `--ozone-platform=headless
--disable-gpu`, so it cannot reach the display server at all, even for an
error during module load (before the handlers above exist), which Electron
would otherwise show as a native "A JavaScript error occurred in the main
process" box. The session keychain still works without a display: Secret
Service and KWallet are reached over the D-Bus session bus.

So the CLI reuses the same `safeStorage` secret store and the same session as
the app on every OS. Sign in once in either and both are signed in. Signing
out in either signs both out (the app hears about it on its next request and
returns to sign-in).

On Windows a GUI-subsystem `.exe` does not get a console, so the launcher
there runs a small relay: `ELECTRON_RUN_AS_NODE=1 "Eero Network App.exe" cli-relay.js`,
which spawns `"Eero Network App.exe" --cli ...` with piped stdio and forwards stdin,
stdout, stderr and the exit code. The relay has no access to the session; it
only moves bytes. macOS and Linux run `--cli` directly.

**Rejected alternative: a plain Node CLI with `@napi-rs/keyring`.** It would
need a second secret store with its own keychain item and trust prompts, a
native module per OS and arch, and either a second session (sign in twice) or
a migration of the app off `safeStorage`. It also could not read sessions the
app already saved. Running the Electron binary costs some start-up time
(to be measured; expected well under a second) but keeps one implementation of secret storage.

Limits that follow from this:

- On Linux with no keychain (no Secret Service or KWallet on the session bus,
  for example over plain SSH), the session cannot be saved, so every CLI run
  starts signed out. `eero-network-app login` still works for one process, which makes
  `eero-network-app mcp` usable but `eero-network-app run` one-shot. `--demo` always works.
- Linux CLI runs always use `--ozone-platform=headless`, with or without a
  display server (both the packaged and the dev launcher set it, #115).

## Install

The installer puts a `eero-network-app` launcher on `PATH`. Details per OS are in
[build-and-release.md](../platform/build-and-release.md#cli-launcher).

| OS | Launcher |
| --- | --- |
| macOS | Symlink `/usr/local/bin/eero-network-app` to a script inside the app bundle, offered from Settings ("Install command line tool", needs an admin prompt) |
| Windows | NSIS installer adds `<install dir>\bin` (holding `eero-network-app.cmd`) to the user `PATH` |
| Linux deb / rpm | The package's after-install script writes the `/usr/bin/eero-network-app` launcher; after-remove deletes it |
| Linux AppImage | "Install CLI" button on the Application page writes `~/.local/bin/eero-network-app` pointing at the AppImage path |

The Settings button runs `app.cli.install` (`src/main/cli-install.ts`),
which reports where the launcher is and whether it is on `PATH`
(`CliStatus`):

- **macOS** runs `osascript` with a fixed script and the paths as its
  arguments; the script reaches the shell only through AppleScript's
  `quoted form of`, so no path is spliced into a command string. The system
  shows its admin prompt. Declining is not an error: the panel shows the
  `export PATH=...` line for the bundle's `Contents/Resources/bin`, which
  needs no admin. `onPath` also counts `/etc/paths`, since an app opened
  from Finder gets a short `PATH`.
- **AppImage** writes `~/.local/bin/eero-network-app` itself (no prompt). It is
  offered only when the AppImage holds the running app (`APPDIR`), not when
  `APPIMAGE` leaked in from a parent process.
- **deb, rpm, NSIS** only report the launcher their installer wrote;
  **portable** (Windows zip) reports its `bin` folder and the PowerShell line
  that adds it to the user `PATH`. An unpacked build on Linux or macOS and a
  dev build have no launcher (`path` null).
- **Reinstall** shows when the macOS link or the AppImage script points at
  a different copy of the app; running it again fixes the link.
- The CLI and MCP have no installer: `app.cli.install` answers `bad_params`
  "Only in the Mesh UI window." there, and `app.info.cli` is null.

## Usage

```text
eero-network-app <command> [options]

Commands
  commands                 List every command (id, label, effect, params schema)
  run <id>                 Run one command
  run <file.jsonl>         Run a script, one command per line
  login                    Sign in interactively (email or phone, then code)
  logout                   Sign out and forget the saved session
  status                   Show sign-in state, storage and selected network
  mcp                      Start the MCP server on stdio
  help [command]           Show help

Global options
  --demo                   Use the demo backend (also MESH_UI_DEMO=1)
  --fake                   Dev builds only: use the local fake eero server
  --network <id|name>      Network for this run (default: the selected one)
  --format <json|table>    Output format (default: table on a TTY, json otherwise)
  --quiet                  Print nothing on success; errors still go to stderr
  --no-color               Disable color (also NO_COLOR=1)
  --version                Print the version
  -h, --help               Help

run options
  --params <json|@file|->  Params as JSON, from a file, or from stdin
  --confirm                Allow a disruptive or destructive command
  --reveal                 Show sensitive values (passwords) in table output
  --keep-going             Scripts: continue after a failed line
```

`login`, `logout` and `status` are shortcuts for `auth.login.start` plus
`auth.login.verify`, `auth.logout` and `auth.status`. `--network` is
shorthand for adding `networkId` to params; it does not change the selected
network in `settings.json` (use `run network.select` for that).

## Commands listing

`eero-network-app commands` prints the registry. Table format:

```text
ID                  EFFECT       LABEL
auth.status         query        Session status
device.list         query        List devices
device.pause        disruptive   Pause device
eero.restart        disruptive   Restart eero
eero.remove         destructive  Remove eero
...
```

JSON format is an array of
`{ id, label, description, effect, sensitive, access, params }` where `params` is the
JSON Schema generated from the command's zod schema. This is the params
documentation; there is no separate list to keep in sync.

`eero-network-app help <id>` prints one command with its schema and an example.

## Output formats

### json

Prints exactly what `engine.execute` returned, one JSON document on stdout,
for success and failure alike:

```json
{ "ok": true, "result": { "id": "dev_7f2c", "name": "Leo's Switch", "paused": true } }
```

```json
{ "ok": false, "error": { "code": "needs_confirm", "message": "eero.restart restarts the Office eero. Pass --confirm to run it." } }
```

Pipe through `jq .result` for the data. JSON is the default when stdout is not
a TTY, so scripts get stable output without flags.

### table

For people at a terminal. Rendered from the result:

- an array of objects becomes a grid: the first 6 scalar fields as columns,
  headed in upper case (`DEVICES ONLINE`), numeric columns right-aligned;
- an object becomes `key  value` rows;
- an object with an array-of-objects field (`{ devices, summary }`) prints in
  sections: its scalar fields first as `key  value` rows, then each such
  array as its own grid headed `NAME (count)` (`DEVICES (12)`), then its
  other object fields as `key  value` blocks under their own heading;
- inside a cell, a small flat object (up to 6 scalar fields) shows inline
  (`downMbps 171 Mbps, upMbps 38 Mbps`); other nested objects are summarised
  (`8 fields`) and other arrays, including an empty nested array, as a count
  (`0 items`); use json for detail;
- values use the shared formatters (Mbps, GB, relative time) and `-` for
  missing;
- `sensitive` fields show `********` unless `--reveal`.

Errors in table format go to stderr as one line: `error needs_confirm: ...`.

## Exit codes

| Code | Meaning | Engine error codes |
| --- | --- | --- |
| 0 | Success | |
| 1 | The command ran and eero or the network failed | `eero_error`, `network_error` |
| 2 | Usage error | `unknown_command`, `bad_params`, bad flags, unreadable params file |
| 3 | Needs confirmation | `needs_confirm` |
| 4 | Not signed in | `not_signed_in` |
| 5 | Rate limited | `rate_limited` (retry after `error.detail.retryAfterSec` seconds) |
| 6 | Not allowed | `access_denied`: the command line's access level in Settings does not allow it ([security.md](security.md#access-levels)) |
| 10 | A script line failed (see Scripts) | any |
| 130 | Interrupted (Ctrl C) | |

## Scripts

`eero-network-app run file.jsonl` runs one command per line, in order, through the same
`execute`:

```jsonl
{"id": "device.list", "params": {"connected": true}}
{"id": "profile.pause", "params": {"profile": "Leo", "confirm": true}}
{"id": "eero.restart", "params": {"eero": "Garage", "confirm": true}}
```

- Blank lines and lines starting with `#` are skipped.
- Each result prints as one JSON line on stdout:
  `{"line": 3, "id": "eero.restart", "ok": true, "result": {...}}`.
- The run stops at the first failed line and exits 10, unless `--keep-going`,
  in which case it runs every line and exits 10 if any failed.
- **Confirmation is per line.** A disruptive or destructive line runs only if
  its own params contain `"confirm": true`. A global `--confirm` is refused for
  scripts, so one flag cannot approve a whole file the reader has not seen.
- `--demo`, `--network` and `--format` apply to every line. A line may set
  its own `networkId`.
- `-` reads the script from stdin.

The command palette's "Add to script.jsonl" action writes lines in this
format.

## Examples

```sh
# Who is online right now
eero-network-app run device.list --params '{"connected": true}'

# Same, as JSON for jq
eero-network-app run device.list --params '{"connected": true}' --format json | jq '.result[].name'

# Pause a profile until it is resumed (disruptive: its devices go offline, needs --confirm)
eero-network-app run profile.pause --params '{"profile": "Leo"}' --confirm

# Restart one eero (disruptive, needs --confirm)
eero-network-app run eero.restart --params '{"eero": "Garage"}' --confirm

# Data used this week, per device
eero-network-app run usage.breakdown --params '{"range": "week", "by": "device"}'

# Params from a file
eero-network-app run reservation.add --params @reservation.json

# Try anything without an eero account
eero-network-app --demo run eero.list
MESH_UI_DEMO=1 eero-network-app run network.get

# Run a script against the demo network
eero-network-app --demo run evening.jsonl --keep-going

# Sign in from the terminal
eero-network-app login
```

## Implementation

- `src/cli/` holds argument parsing, output formatting and the launcher relay.
  It imports `src/core` and nothing from the renderer.
- `src/cli/index.ts` holds the entry points and the host contract:
  - `runCli(argv, io, host)` parses the global flags, picks the subcommand
    and the backend mode (`demo`, `fake` or `live`), and returns an exit
    code. It never exits the process.
  - `cliMain(argv, host?, exit?)` runs the CLI as a whole process: it
    calls `runCli`, exits 130 on Ctrl C, and waits for stdout and stderr to
    drain before calling `exit`, so piped output is never cut short. `exit`
    defaults to `process.exit` for plain Node. The Electron host passes its
    own, also used by its crash guard: on Windows it stays up until 500 ms
    after `ready` (`cliExitDelay` in `src/main/cli-host.ts`), then calls
    `app.exit`. Exiting Electron a few milliseconds after `ready` races
    Chromium's own startup (network service, disk caches, GPU host) and on
    Windows crashes with 0xC0000005 in about a third of quick runs such as
    `--version`, after the output is written, losing the exit code.
    Commands that run longer than that do not wait; macOS and Linux never
    wait.
  - `CliHost` is what differs per runtime: version, `dev` (allows `--fake`),
    `isTTY`, env, `createEngine({ mode, surface, userDataDir })`, stdin and
    a terminal prompt. The engine is built once per run and shared by the
    subcommand (and by `mcp`, see [mcp.md](mcp.md#implementation)).
  - `nodeHost()` is the host for tests and the dev launcher. It serves the
    demo backend and the fake eero server only (`--fake` needs
    `MESH_UI_FAKE_ORIGIN` set to a loopback origin), with an in-memory
    session. A live request fails with "This build has no live backend".
    Settings go to `settings.json` in `--user-data-dir` (or
    `MESH_UI_USER_DATA_DIR`) when given, else stay in memory.
- The live host is the Electron one. `src/main/index.ts` sees `--cli`,
  creates no window, and calls `cliMain` with `electronCliHost()`: `nodeHost`'s
  terminal handling plus a `createEngine` that builds the live engine with
  the Electron `SecretStore` and the app's settings paths, so the paths and
  storage rules are identical to the app. Demo and fake runs there use the
  real config dir only when `--user-data-dir` is given.
- stdout carries only results (or, for `mcp`, the protocol). Logs and progress
  go to stderr.
- Every command the CLI runs (`run`, each script line, `status`, `login`,
  `logout`) is recorded in the audit log by `engine.execute` (see
  [security.md](security.md#audit-log)), with secret params removed and
  never the result. Demo and fake runs are not audited.
