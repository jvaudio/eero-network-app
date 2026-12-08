# Testing

Use demo data, synthetic stubs, or the loopback fake eero server. Every
test, screenshot, and headless run uses a disposable profile. Any real
network access, including reads, requires separate maintainer authorization
and the intended test scope. See [contributor guidance](../AGENTS.md#testing-and-data-access).

## Local first

Almost all testing runs on the developer's machine, and it has to be fast.
GitHub Actions only does light cross-platform checks and release builds
(see [CI](#ci)).

- `pnpm test` runs every layer except UI in one Vitest run. Target: under
  30 seconds on a laptop. Tests share nothing, need no network beyond
  `127.0.0.1`, and start the fake eero server in-process.
- `pnpm test:watch` reruns affected tests on save; use it while building.
- `pnpm ui:shot` takes invisible demo-mode screenshots of the built app (see
  [Screenshots with ui-shot](#screenshots-with-ui-shot)). Run it before
  opening a PR that changes the UI, and attach its screenshots.
- `pnpm check` is the pre-PR gate: `typecheck`, `test`, `build`. Every PR is
  expected to pass it locally first; CI is a backstop, not the main signal.
- Slow tests are a bug. A test that needs real waiting (rate limits,
  `Retry-After`, burst cooldowns) uses fake timers, never `sleep`.

## The sandbox

Two layers stand in for eero:

1. **Demo backend** (`src/core/backends/demo/`). In-memory fixtures behind the
   same `Backend` interface as the live backend. Writes apply to the fixtures,
   so pausing or renaming visibly works. Used for command tests, CLI and MCP
   tests, UI work and screenshots. Enabled with `--demo` or `MESH_UI_DEMO=1`.
2. **Fake eero server** (`test/fake-eero/`). A local stand-in for eero's
   cloud API: an HTTP server that answers like `api-user.e2ro.com`, built
   from the shapes in [eero-api/endpoints.md](eero-api/endpoints.md) and
   [eero-api/data-model.md](eero-api/data-model.md). It keeps state (writes
   stick), so it behaves like a small real network. The real `eero` client
   and `EeroBackend` run against it, so auth, refresh, rotation, rate limits,
   `/2.3/` writes and error mapping are covered without touching eero. This
   is where most testing of the live code path happens.

The demo backend is for speed and screenshots; the fake server is for
proving the code that will talk to the real eero.

### Running the app against the fake server

`pnpm dev:fake` starts the fake eero server on a local port and the app in
dev mode pointed at it, with a temp user data dir. Sign-in, every page and
every action then run through the **real** eero client and backend, exactly
as they would against eero, so flows can be tried by hand in the real UI
without touching a real network. The CLI has the same: `meshly --fake run
...` in dev builds. The fake sign-in accepts any email and the code `123456`.

The redirect exists only in dev builds: the fake origin is injected by the
dev entry point, and release builds contain no code path that points the
client anywhere but `api-user.e2ro.com`.

Plus two guards:

- **No real eero.** The test setup replaces global `fetch` with a wrapper that
  throws on any request to `api-user.e2ro.com`, and the client's origin check
  only accepts the fake server's origin when a test or the dev entry point
  injects it (release builds have no way to redirect the client).
- **No real user data in tests.** Every test, screenshot or window that
  starts Electron passes a throwaway `--user-data-dir` in a temp or scratch
  folder. Tests never reuse an installed app profile.

The test setup (`test/setup.ts`) also warms ICU (a collator, a time-zone date
format and a number format) before any test runs. The first use in a process
loads ICU data, which has taken 1 to 9s on CI runners and timed out whichever
test happened to sort by name or do local-time math first. Do not raise test
timeouts for a slow first test; check whether it is the first use of something
process-wide like this.

## Fixtures

- Invented data only, in `src/core/demo/fixtures.ts`: three networks for
  account "Alex Kim". "Maple Street" (owner, the main one) has family
  profiles Alex, Jamie, Mia and Leo, eeros Living Room (gateway), Office,
  Upstairs Hall and Garage, and devices on `192.168.4.x`. "Lake Cabin"
  (owner) is offline with 1 eero. "Mom's House" (admin role) is in bridge
  mode with 2 eeros and no Thread or nightlight. MACs use a locally
  administered prefix; serials and ids are made up.
- Fixtures cover the states pages must handle: an offline eero, a weak
  wireless link, a paused profile, a scheduled profile, a blocked device, an
  update available, a network in bridge mode, a non-owner admin role, and a
  capability missing (no nightlight, no Thread). From M3 also: a guest
  network on (Maple Street), open (Lake Cabin) and off (Mom's House, bridge
  mode), WPA2-only devices, a power saving schedule, IPv6 pinholes on
  reserved devices, unread notifications, a diagnostics warning, support
  contacts, two admins and a pending invite, and integrations on and
  unavailable. `src/core/demo/backend.test.ts` checks they agree with each
  other (guests are on the guest network, pinholes and forwards point at
  reserved devices, the unread flag matches the unread rows).
- Demo scenarios (`demo.scenario.set`, `src/core/demo/scenario.ts`):
  `default`, `signed_out`, `no_networks`, `network_offline`, `eero_offline`,
  `empty_network`, `many_devices` (120 more devices on Maple Street, for
  long lists), `admin` (every network shared with you, none owned, so
  `account.delete` is allowed), plus `slow` (every read waits about 1.5 s) and `errors`
  (every read fails with `eero_error`) for loading and error states. Sign-in
  and switching scenarios keep working in both. A CLI run is one process,
  so set the scenario and read in one script:
  `meshly --demo run steps.jsonl` with a `demo.scenario.set` line first.
- Demo writes (M4) change the in-memory fixtures, so a write test runs the
  command and then the read that shows it (pause, then `device.get` says
  `paused`). `demo.scenario.set` rebuilds the fixtures, undoing every write,
  and a fresh demo backend per test starts clean. Device writes on "Flaky
  Plug" fail with `eero_error` for error states, and restarts show
  `updating` for 5 s (`RESTART_MS`); see
  [backends.md](architecture/backends.md#demo-backend).
- Demo writes (M5) cover every M5 backend method: settings writes change
  the settings read (mesh-restarting ones also show the network `updating`
  for `RESTART_MS`), bridge mode clears the LAN map and NAT brings it back,
  reservations, forwards and pinholes round-trip through `routing.get`,
  `updates.install` moves every eero to the target, admins invite, cancel,
  remove and transfer, port actions apply only when listed and swap to
  their inverse, eero and network remove, Thread reset makes new
  credentials. `src/core/demo/backend.test.ts` "writes (M5)" checks each and
  that `demo.scenario.set` undoes them.
- The fake server (M5.1) sends `radio_channel_stats` for every online eero,
  so `--fake` Wi-Fi shows widths and channels, and Maple Street's
  `manifest_resource` points at `/2.2/fake/release_manifest` on the fake's
  own origin (public, no session; entries in the envelope's `data[]`), so
  `--fake` Updates shows release notes.
- Fixtures live in one place and are typed against `src/core/model.ts` (demo)
  or `src/core/eero/raw.ts` (fake server), so model changes break them at
  compile time.
- If a real response shape is needed, ask the maintainer to capture it with a
  read-only command and redact it. Never copy real names, MACs, IPs or
  serials.

## Test layers

| Layer | What | Runs against | Where |
| --- | --- | --- | --- |
| Unit | Formatters, nice ticks, monotone curve maths, mapping raw to model, zod schemas | Pure functions | `src/**/*.test.ts` |
| Command | Every command through `engine.execute` | Demo backend | `src/core/commands/*.test.ts` |
| Client | `EeroClient` and `EeroBackend` | Fake eero server | `src/core/eero/*.test.ts` |
| Host | `SecretStore` rules, session file handling | Fake `safeStorage` | `src/main/*.test.ts` |
| CLI | Argument parsing, formats, exit codes, scripts | Built CLI, `--demo` | `test/cli/*.test.ts` |
| MCP | Tool listing, schemas, annotations, calls | In-process server, demo | `test/mcp/*.test.ts` |
| UI | Pages render, confirm flows, screenshots | Electron + Playwright, demo | `test/ui/*.spec.ts` |

Runner: Vitest for everything but UI; Playwright's Electron support
(`_electron.launch`) for UI. All of it runs locally; see [Local first](#local-first).

### Command tests

**Every command has a test.** At minimum:

- the happy path, checking the returned model data and, for writes, that the
  fixture changed (`device.pause` then `device.get` shows `paused: true`);
- `bad_params` for a missing or malformed param;
- `needs_confirm` for every `disruptive` and `destructive` command called
  without `confirm`, and success with `confirm: true`;
- `not_signed_in` when the demo session is signed out, for commands that need
  a session.

A registry test checks that every command has an id matching
`area.verb` / `area.object.verb`, a label, an effect, a params schema that
converts to JSON Schema, and a test file that mentions its id.

### Fake eero server

A small Node `http` server started per test file on a random port. It holds
state (one account, two networks) and records every request in `fake.log`.
Every PUT, POST and DELETE is also in `fake.writes`, parsed (method, path,
API version, route, content type, form or JSON or empty-JSON encoding,
body, status), so a write test asserts the exact request:

```ts
expect(fake.writes.at(-1)).toMatchObject({ method: "PUT", version: "2.3", encoding: "json", body: { paused: true } });
```

Write routes change the seeded state in place, so the next GET shows the
change (`state.nextId()` gives ids for created objects). A write with no
route yet is still recorded, with status 404. Scenarios are switched per
test:

| Scenario | Proves |
| --- | --- |
| Login, verify, resend | Two-step auth, pending token kept on a wrong code |
| `401 error.session.refresh` once | Refresh is called, the request is replayed once, the new token is saved |
| Refresh fails | Session cleared, `not_signed_in` |
| Concurrent 401s | Only one refresh call (single-flight) |
| `Set-Cookie: s=new` on a normal response | Rotated token adopted and saved |
| 429 with `Retry-After: 2` on a GET | Query retried after the wait |
| 429 on a write | Not retried; `rate_limited` returned |
| 120 queued requests | No more than the budget per minute reach the server |
| Device write on `/2.2/` | Server returns 200 and ignores it (like eero); the test asserts the client used `/2.3/` |
| LED JSON vs form | Only a form PUT to `led_action` changes state |
| Two burst reporters inside a minute | Second one does not reach the server |
| A `url` pointing at another host | Request refused before sending |
| Bare array vs `{data: [...]}` lists | Lenient parsing |
| 403, 404, `error.eero.offline`, timeout, connection refused | Error codes map as in [eero-client.md](architecture/eero-client.md#errors) |
| Request and error logs | Never contain the token or a password |

### Host tests

`safeStorage` is replaced by a fake with switchable backend
(`keychain`, `gnome_libsecret`, `basic_text`, unavailable):

- keychain: token saved encrypted, file mode `0600`, atomic write;
- `basic_text` or unavailable: nothing written, existing file deleted,
  `auth.status` reports `memory`;
- plaintext or undecryptable file: deleted on load;
- sign-out deletes the file even when the eero logout call fails.

A local script (`pnpm test:keychainless`, Linux) also runs the app and CLI
against real Electron with `--password-store=basic` to prove the session
stays in memory.

### CLI and MCP tests

- CLI: spawn the built CLI with `--demo` and a temp user data dir. Check
  `commands` JSON against the registry, table and JSON output, every exit
  code, `--params @file` and stdin, scripts (stop on failure, `--keep-going`,
  per-line confirm, global `--confirm` refused).
- MCP: start the server in-process over a paired transport, list tools,
  check names (`device_pause`), input schemas (including `confirm` on
  disruptive tools) and annotations, and call tools with and without
  `confirm`. `--read-only` lists only query tools.

### UI checks

Behaviour is checked headless first (`meshly --demo run ...`); the window is
for looks.

The CLI is always headless, so `pnpm meshly` is safe to run on the
maintainer's desktop. On Linux the dev launcher (`scripts/meshly-dev.mjs`)
drops `DISPLAY` and `WAYLAND_DISPLAY` from the child and adds
`--ozone-platform=headless --disable-gpu`; on every OS the `--cli` host
prints error boxes and uncaught errors to stderr and exits 1 instead of
showing a dialog (`src/main/cli-host.ts`, tested in `cli-host.test.ts` with
`dialog` stubbed). The keychain still works, since Secret Service talks over
the D-Bus session bus, not the display.

- Launch Electron with `MESH_UI_DEMO=1` and a temp `--user-data-dir`.
- Each page loads without console errors, shows its main sections, and
  handles its empty and error states (fixtures switched with
  `demo.scenario.set`, a command registered only by the demo backend).
- Confirm flows: a disruptive action shows its confirm dialog and
  does not call `execute` with `confirm: true` until confirmed.
- Screenshots of every page in the default theme, light and dark, saved for
  the milestone review. Compare against the mockups by eye; no pixel diffing.
- Agents look at the UI only with `pnpm ui:shot` (below), never with a
  visible window: the maintainer is working on the same desktop. A person
  looking at a change by hand runs `pnpm dev:demo`, never a real sign-in.

### Screenshots with ui-shot

`pnpm ui:shot` (`scripts/ui-shot.mjs`) builds `out/` when `src/` is newer
(or reuses it), launches the app with no visible window, drives it over the
DevTools protocol and saves PNGs with `Page.captureScreenshot`.

```sh
pnpm ui:shot --route '#/devices' --theme dark --out devices-dark.png
pnpm ui:shot --before "document.querySelector('[aria-label=\"Switch network\"]').click()" --out switcher.png
pnpm ui:shot --shots shots.json --out-dir shots/
pnpm ui:shot --fake --route '#/overview' --out overview-fake.png
pnpm ui:shot --help
```

Per shot: `--route` (default `#/overview`), `--theme light|dark`,
`--theme-id <id>`, `--theme-file <theme.json>` (a theme file exported from
Meshly or T3 Code, installed as custom themes for the shot, so a user theme
such as Gruvbox can be shot; `--theme-id` picks one, default the first;
`test/ui-shots/themes/gruvbox-hard.json` is the maintainer's Gruvbox Hard,
from the MIT-licensed jdinhlife.gruvbox VS Code theme, used for shots shown in
chat),
`--size 1200x780`, `--scale 1`, `--scenario <name>` (demo
only, default `default`), `--before <js>` (awaited in the page before the
shot: click, open a popover), `--hover <selector>` (moves the pointer to the
centre of that element before the shot, so real `:hover` styles show),
`--wait <ms>` (settle time, default 600) and
`--out <file.png>`. `--shots` takes a JSON array of objects with the same
fields (`out`, `route`, `theme`, `themeId`, `size`, `scale`, `scenario`,
`before`, `hover`, `wait`), all taken in one app launch:

```json
[
  { "out": "overview-dark.png", "route": "#/overview", "theme": "dark" },
  { "out": "garage-offline.png", "route": "#/overview", "scenario": "eero_offline" }
]
```

- **Demo by default.** Each shot starts from its scenario (`default` unless
  given), so writes from an earlier shot or `--before` do not leak.
- **`--fake`** uses a dev build in `node_modules/.cache/mesh-ui-shot` (the fake
  redirect exists only in dev builds, and this one can never be packaged),
  lets the app start the fake eero server, and signs in with the fake code
  unless `--signed-out`.
- **Isolated.** Every run uses a temp user data dir and `XDG_CONFIG_HOME`,
  deleted afterwards (`--keep` keeps them), and a random DevTools port.
- **Fails loudly.** It exits non-zero and prints the errors when the renderer
  throws or logs an error, `--before` throws, or a route is not a page (the
  router would otherwise quietly show the last route).

#### Overlay shots

`test/ui-shots/overlays.json` opens one of each overlay kind
([design-system.md#modals-and-popups](design/design-system.md#modals-and-popups))
in light and dark: a confirm (Restart network on Troubleshooting), a
type-to-confirm confirm (Delete network), a confirm nested over a sheet
(Change time zone, then Save), sheets (Edit name and password on Wi-Fi
network, Transfer network, and Change email at its code step), popovers
(Filters, Columns and the title switcher on Devices, notifications, Sign out,
Add a schedule on Profiles with its schedules cleared first), menus (a device
row's Actions and the bulk Assign profile, taken 1440px wide so the Actions
column is on screen) and the command palette. It also takes the
confirm and the sheet in a 700px-tall and a 1200px-tall window, whose top
edges must line up (105px and 180px down). Run it whenever a change touches
`components/ui/dialog.tsx`, `sheet.tsx`, `confirm.tsx`, `popover.tsx`,
`menu.tsx` or a menu, and look at the shots side by side so drift shows up in review:

```sh
pnpm ui:shot --shots test/ui-shots/overlays.json --out-dir shots/overlays/
```

How it stays invisible: the app runs with `MESH_UI_HEADLESS=1`, which
`src/main/index.ts` reads to render the window offscreen (`offscreen: true`),
keep it hidden on activation, and run without a macOS Dock icon. The offscreen
app leaves the desktop instance lock available. Before using a package for
manual review, end its test processes or run the tests from a disposable copy
of the bundle so macOS can open the review copy independently. On Linux the app also gets no
`DISPLAY` or `WAYLAND_DISPLAY` and runs with `--ozone-platform=headless`
(with `--ozone-override-screen-size`, since the headless screen is 1x1
otherwise, and `--disable-gpu`), so it cannot reach the display server at
all. Headless ozone segfaults when a window has a native `titleBarOverlay`,
so the flag also drops the overlay. No Xvfb is needed.

What headless cannot show: the native window controls (the Linux and
Windows overlay, the macOS traffic lights) and native popups such as an open
`<select>` list. Capture the in-page equivalent, or add a `MANUAL:` line.

## CI

CI runs typecheck, tests, and the production build against `eero/integration`
and its pull requests on macOS, Windows, and Linux. The manual package
workflow runs `pnpm dist:smoke` and a demo Overview screenshot, then
builds the platform installers on each runner. Linux also runs the
keychainless loopback fixture. See [build and release](platform/build-and-release.md#ci).

Locally, run `MESH_UI_HEADLESS=1 pnpm dist:smoke` after `pnpm dist:dir`.
The CLI launchers are also exercised against stub apps in
`test/packaging/launchers.test.ts`. CI needs no eero credentials.

## Manual checks on the real network

Record checks that require a real network after the demo and fake-server checks.
The maintainer decides whether to authorize a separate scope and runs or assigns
the check. Write the evidence item using this format.

```text
MANUAL: <what to check> | <steps> | <expected result> | <risk: none, brief outage, ...>
```

Example:

```text
MANUAL: Device pause persists | Pause "Leo's Switch" in Devices, reopen the app | Still paused, and paused in the eero app | none (reversible, one device)
```

- Keep them light: read-only views, or reversible writes on one device.
  Anything `disruptive` or `destructive` says so in its risk field.
- The milestone review collects every `MANUAL:` line into a **Manual checks**
  checklist in `docs/reviews/M<n>.md`. The maintainer runs them before merging
  the review; failures become fix tasks.

## Done means

- `pnpm check` (typecheck, test, build) passes locally.
- New commands have tests, including `bad_params` and `needs_confirm`.
- New client behaviour has a fake-server test.
- UI changes have `pnpm ui:shot` demo-mode screenshots in the PR.
- Anything that needs the real network is a `MANUAL:` line, not a done-when.
