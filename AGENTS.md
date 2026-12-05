# Eero Network App

Use the assigned `EERO-*` Jira key in worktree names, handoffs, and verification.
The upstream Mesh UI repository remains a reference for inherited behavior and patches. See
[upstream and distribution](docs/platform/upstream.md) for the exact baseline and sync procedure.

Eero Network App is an Electron desktop app for managing eero mesh networks. It inherits Mesh UI's
sidebar, custom titlebar, semantic theme tokens, command engine, and supported platforms.

**Docs** live in [docs/](docs/README.md). Read the relevant architecture, command catalog,
platform, testing, design, or page documentation before changing behavior. Update the affected
contract in the same change.

## Product scope

- Preserve the pinned desktop, CLI, MCP, and free-account behavior. Review changes against
  [the parity inventory](docs/parity/) and keep command IDs, schemas, confirmations, existing
  routes and links, and supported platforms compatible.
- Use original implementation, layouts, fixtures, and assets for additions inspired by ZeroPlus
  or other products. Reuse this project's existing components and design tokens.
- Gate paid and provider-specific features on verified per-network capabilities. Account role,
  operating mode, model, firmware, and observed availability can affect access. An unknown
  capability shows the reason and provides a read-only experience.
- New app identity, storage paths, and release wiring must coexist with Mesh UI without reading
  or changing its config directory or credentials.

## Stack

- Electron, built with electron-vite (`electron.vite.config.ts`).
- React 19 + TypeScript (strict) in the renderer.
- Tailwind CSS v4. Semantic tokens live in `src/renderer/src/index.css`.
- `@base-ui/react`, `class-variance-authority`, `tailwind-merge`, `lucide-react`.
- pnpm for packages. Do not add npm or yarn lockfiles.

## Architecture: everything is a command

Mesh UI follows the command model of the Craft apps (Dalica, LightCraft,
PhotoCraft): every action is a command in one registry, and the UI, CLI and
MCP server are thin surfaces that all call the same `execute`. Anything a
person can do in the window, a script or an AI agent can do headless.

```text
surfaces   renderer (React UI) · cli (eero-network-app) · mcp (inside the CLI)
host       main (Electron: window, IPC, keychain)  ·  cli (Node host)
engine     src/core: command registry, execute, session, backends
backends   eero (live cloud API) · demo (fixtures)
```

- `src/core/` is plain TypeScript for Node: no Electron, React or DOM imports.
  It holds the eero client, the data model, the command registry and the
  engine. A layer only imports from layers below it.
- **Everything is a command** (`src/core/commands/<area>.ts`, one file per
  area: `auth`, `network`, `eero`, `device`, `profile`, `guest`, `settings`,
  ...). A command spec has:
  - `id`: dotted lowercase, `area.verb` or `area.object.verb`
    (`network.list`, `device.pause`, `eero.reboot`, `settings.dns.set`).
  - `label`: the English UI label.
  - `params`: a zod schema. It validates input and generates the JSON Schema
    shown by `eero-network-app commands` and the MCP tool, so it is the params doc.
  - `effect`: `query` (reads only) | `write` (changes something, reversible,
    no device goes offline) | `disruptive` (devices go offline, but it can be
    reversed: they come back on their own, as after a restart, a DNS change or
    a time zone change, or one action in the app puts things back, as resume,
    unblock, guest network on, or the old Wi-Fi name) | `destructive` (cannot
    be undone from the app: something is deleted or handed over, as a
    network, an eero, a profile, an admin, the account or Thread credentials,
    so getting back means a person sets it up again by hand). The test, in
    order: nothing goes offline and it is reversible, `write`; it cannot be
    undone, `destructive`; otherwise `disruptive`. Full table:
    `docs/architecture/commands.md#effects`.
  - `run(ctx, params)`: async, returns plain JSON-serialisable data from the
    model in `src/core/model.ts`, never a raw eero response.
- `engine.execute(id, params)` is the **only** way state changes or eero is
  called. It looks up the id, validates params, enforces confirmation, runs
  the command, and returns `{ ok: true, result }` or
  `{ ok: false, error: { code, message } }`. It never throws to a surface.
  Error codes: `unknown_command`, `bad_params`, `needs_confirm`,
  `access_denied`, `not_signed_in`, `rate_limited`, `eero_error`,
  `network_error`.
- **Confirmation.** `disruptive` and `destructive` commands fail with
  `needs_confirm` unless params include `"confirm": true`. The UI shows a
  confirm dialog first and then passes `confirm: true`; the CLI needs
  `--confirm`; MCP agents must pass it explicitly.
- **Writes that take devices offline only sometimes** (moving a device into
  a paused profile, a schedule that starts now) stay `write` and declare
  `confirmWhen`: they fail with `needs_confirm` only when that run would take
  a device offline. See `docs/architecture/commands.md#confirmation`.
- **Surfaces** all call `execute` and nothing else:

  | Surface | How it reaches `engine.execute` |
  | --- | --- |
  | UI | `window.mesh.execute(id, params)` over one IPC channel; `window.mesh.commands()` lists the registry |
  | CLI | `eero-network-app commands` (registry as JSON), `eero-network-app run <id> --params '{...}' [--confirm]`, `eero-network-app run script.jsonl` (one `{ "id", "params" }` per line, prints each result) |
  | MCP | `eero-network-app mcp`: one tool per command, named from the id; hints derived from `effect` (`query` is read-only and idempotent, `disruptive` and `destructive` are destructive) |

  Every surface accepts `--demo` or the inherited `MESH_UI_DEMO=1` flag to run against fixtures.
- **The UI is thin.** Renderer code never builds eero requests, holds tokens
  or reimplements logic a command owns. If a screen needs data or an action
  that no command provides, add the command first, then the UI. Pure view
  state (navigation, filters, theme, panel sizes) stays in the renderer and
  is not a command.
- **One implementation per behaviour.** Mapping, formatting of exported data,
  polling intervals and validation live in `src/core`, shared by every surface.
- **Backends.** The engine talks to a `Backend` interface with two
  implementations: `eero` (live) and `demo` (in-memory fixtures that also
  apply writes, so demo pause or rename visibly works). Every new command
  works in demo mode; keep fixtures in step with the model.
- **Hosts** provide what differs per runtime: a `SecretStore` for the session
  token (Electron `safeStorage` in the app) and settings paths. Core never
  imports Electron.

### eero client rules (`src/core/eero/`)

The single eero HTTP client lives here; nothing else calls eero. From
`notes/api-clients.md`:

- On a 401 with `meta.error` = `error.session.refresh`, call
  `POST /2.2/login/refresh` and replay the request once. Adopt any new `s=`
  token from `Set-Cookie`.
- Send an app-like `User-Agent` (configurable); eero returns fewer
  capabilities to generic clients.
- Stay under about 100 requests a minute; on 429 honour `Retry-After`.
  Retry only `query` requests, never writes.
- Device writes use `/2.3/`; `/2.2/` returns 200 without saving.

## Security

The eero session token grants full control of the user's network. Rules, all
of which must hold on macOS, Windows, and Linux:

- The token lives only in the engine's process (Electron main or the CLI). No
  command returns it, and it never crosses IPC, MCP or logs.
- Only a host `SecretStore` persists it. It writes only when a real OS keychain
  is available (Linux `basic_text` does not count) and never falls back to
  plaintext; without one the session stays in memory.
- MCP and CLI automation can control the user's network. `disruptive` and
  `destructive` commands always require explicit `confirm`, on every surface.
- The user sets an access level for the CLI and for MCP in the window (Off,
  Read only, Changes, Full access); the engine refuses what the level does
  not allow with `access_denied`. Only the window can change a level
  (`app.access.set`). See `docs/architecture/security.md#access-levels`.
- New windows or web contents inherit the lockdown in `src/main/index.ts`
  (`web-contents-created`): no off-app navigation, popups, webviews, or
  permissions. Do not loosen it to load remote content.
- Test the no-keychain path on Linux with `--password-store=basic`.

## Design and theming

- Use the semantic Tailwind tokens (`bg-background`, `bg-card`, `text-muted-foreground`,
  `border`, `bg-sidebar`, `bg-primary`, `bg-brand`, ...). Never hard-code colors.
- Themes work as in T3 Code (`~/Sources/t3code`): palettes in
  `src/renderer/src/lib/themePalettes.ts`, VS Code themes turned into palettes
  by `lib/vscodeTheme.ts` (a port of T3's `vscodeThemeImport.ts`; keep them in
  step), the list in `lib/themeLibrary.ts`, applied by `lib/themes.ts` as
  `--theme-*` CSS variables. To add a built-in, add a `ThemeDefinition` to
  `PALETTE_THEMES`; other looks (Gruvbox, ...) are VS Code themes users add.
- Reuse the primitives in `components/ui/`. When you need a new one, port it
  from T3 Code's `apps/web/src/components/ui/` and trim what we do not use.
- Dense UI: 14px base, `text-xs` and `text-2xs` for metadata, 8px control radius.
- Page content is at most 1000px wide on every page, set once by the
  content column in `RouterOutlet`; pages never set or override their own
  max width. See `docs/design/design-system.md#page-width`.
- The top strip of each pane is the window titlebar (`drag-region`). Interactive
  elements inside it need `no-drag`. Respect `--titlebar-inset-left/right`
  for native window controls.

## Dashboards and charts

Modelled on T3 Code's usage page (`apps/web/src/components/usage/UsagePage.tsx`,
`UsageProviderChart.tsx`, `UsageShareBar.tsx`) and resource diagnostics
(`components/settings/ResourceTelemetryDiagnostics.tsx`). Read those before
building a new chart; port from them rather than inventing a style.

### Charts

- **Hand-written SVG, no chart library.** Shared pieces live in
  `src/renderer/src/components/charts/`. A chart is an SVG with a fixed
  `viewBox` (e.g. 960 x 260), `preserveAspectRatio="none"`, filling its box
  (`h-56` for a main chart), and every stroke uses
  `vectorEffect="non-scaling-stroke"` so lines stay crisp when stretched.
- **Smooth lines that never lie.** Lines use monotone cubic interpolation
  (T3's `monotoneTangents` / `smoothCurve`): smooth, but no overshoot above
  the data or below zero. Never use a plain Catmull-Rom or bezier spline.
- **Line plus soft area.** Each series is a 2px line in its colour with the
  area under it filled in the same colour at 12% opacity. Draw all areas
  first, then all lines. Draw the largest series first so small ones sit on
  top.
- **Minimal chrome.** Horizontal gridlines only, 1px `text-border`, at "nice"
  ticks (steps of 1, 2 or 5 times a power of ten, about 4 ticks). No axis
  lines, no vertical gridlines, no chart border or background box.
- **Quiet labels.** Y labels sit in a separate gutter (`w-14`) to the left,
  right-aligned, `text-3xs text-muted-foreground tabular-nums`, with the zero
  tick shown as `0`. X labels are only start, middle and end, `text-3xs
  text-muted-foreground`, in normal case ("Fri Oct 31", "6 PM"), never
  uppercase.
- **Hover.** A 1px muted vertical line at the nearest point and a tooltip
  that follows the pointer 12px away and stays inside the plot. Tooltip: the
  shared `tooltipSurface` (`bg-tooltip`, border, `rounded-md shadow-lg
  text-xs`; every tooltip in the app uses it, `title` attributes included), period label in
  muted text, one row per series (colour dot or icon, muted label, value
  right-aligned in `tabular-nums`), and a Total row under a top border when
  totals make sense.
- **Scale.** Series that overlap (not stacked) share a scale based on the
  largest single series, not the sum, so the plot height is not wasted.
- **Loading and empty.** Keep the layout. On a first load (no data yet),
  fade placeholders to `opacity-40` after a 150ms delay instead of spinners,
  with unlabelled placeholder gridlines. A background refresh (poll, re-read
  after a write, Refresh) never dims data already on screen: the old figures
  stay until the new ones land, and the only cue is the topbar Refresh icon
  spinning (`useUpdating`). User-triggered switches to data not loaded yet
  (Day/Week, a filter) still fade. An empty range shows one centred muted sentence
  ("No activity in this window.").
- **Accessible.** Every chart has `role="img"` and an `aria-label` that says
  what it shows.
- **No load animations.** Only opacity transitions. Charts must stay cheap
  to re-render while live data polls.

### Colour

- Each kind of series has one colour, defined once in
  `src/renderer/src/lib/chartColors.ts`, and used in every chart, legend,
  dot and bar for that thing (download, upload, each band, each eero, each
  profile). Never pick a colour inline.
- Series colours come from the active theme's palette (blue, purple, aqua,
  orange, red, green, yellow, gray; VS Code themes take them from their
  terminal ANSI colours; Classic is the default), with a
  light and a dark value each, so they read on both. A neutral series uses a
  mix of `--foreground` with the background. Check every chart in light and
  dark. See `docs/design/design-system.md`.
- **Restrained colour.** Colour is only for chart series (and their legends,
  share bars, heatmaps) and status. No gradients, glows or coloured accent
  bars; icons, chips, badges, buttons and selected states are neutral; one
  colour marker per legend item. Sections stay in subtle cards (T3 Code's
  settings groups: `bg-card/40`, 1px `border-border/60`, `shadow-xs/5`,
  12px radius, rows divided by `border-border/50`); a fully flat layout was
  tried and rejected.
- Semantic tokens (`success`, `warning`, `destructive`, `info`) mean status
  only (online, degraded, offline, notice), never "series number three".

### Dashboard layout

- **Sections, not boxes.** A page is a column of `<section>`s with
  `gap-6`, each headed by `text-base font-semibold text-foreground` (as T3 Code's settings section titles). Controls for a
  section (range Day/Week/Month, metric switch) are a segmented toggle on the
  right of that header. Do not wrap every number in its own card.
- **Hero.** The key figure is `text-4xl font-semibold tabular-nums` with a
  `text-xs text-muted-foreground` line under it. Beside a main chart, an
  `18rem` column lists each series: colour dot, icon, label, value on the
  right in `font-medium` with its share after it in muted `text-xs`
  ("254 GB (83%)"), one line per series. **Compact hero**
  (where the summary shares a row with a table): the figure is
  `text-2xl` with its muted line beside it and a share bar filling the rest
  of the line, and the series legend is wrapping chips (`size-2` square,
  muted label, value) under it, so the chart below gets the card's height.
- **Metric row.** A grid (2 columns, 5 on wide) of label (`text-xs
  text-muted-foreground`) over value (`text-base font-medium tabular-nums`).
- **Stat tiles** (status and diagnostics): icon plus label in `text-3xs
  font-semibold uppercase tracking-widest text-muted-foreground/70`, value in
  `font-mono text-2xl font-semibold tracking-tighter tabular-nums`, optional
  detail in `text-3xs text-muted-foreground/60`. Warning or danger values
  take the semantic foreground colour.
- **Share bars.** An `h-2` bar split into segments with `gap-0.5`, rounded
  outer ends and square inner corners, each segment's width proportional to its value with a tooltip
  ("label · value · percent"), and a legend of `size-2` colour squares with
  muted label and value.
- **Breakdown tables.** Header `text-xs text-muted-foreground font-normal`,
  rows `border-b border-border/50` with `hover:bg-muted/50`, numbers
  right-aligned `tabular-nums`. Under the name, a 2px (`h-0.5`) bar in the
  series colour scaled to the largest row, `max-w-48`.
- **Status.** A `size-1.5` dot in the status colour followed by a plain
  `text-xs` label in `text-foreground/80` ("Online", "Weak link"). No pill
  outline, fill or uppercase.
- **Numbers.** Always `tabular-nums`. Units and rounding come from shared
  formatters (Mbps, GB, %, relative time), so the same quantity looks the same
  everywhere. Show `-` for a missing value, never `0` or blank.

## Working rules

- Run `pnpm check` (typecheck, test, build) locally before calling work done.
  CI runs the same checks for integration changes. The separate package workflow runs on demand.
- Check behaviour headless first (`eero-network-app run --demo ...`); the window is for
  checking looks.
- UI checks and screenshots run invisibly with `pnpm ui:shot` (demo fixtures,
  or `--fake` for the real eero client against the local fake eero server; no
  visible window). Never start a visible window (`pnpm dev`, `pnpm dev:demo`,
  `pnpm dev:fake`, or Electron with a display) on the maintainer's machine
  unless asked. Usage: `docs/testing.md#screenshots-with-ui-shot`.
- **Show visual changes inline in chat.** When a change alters what the UI
  looks like, the final reply to the maintainer must show screenshots inline
  in the T3 Code chat.
  1. Take them with `pnpm ui:shot` (demo data) in the maintainer's theme,
     Gruvbox Hard dark: `--theme dark --theme-file
     test/ui-shots/themes/gruvbox-hard.json` (in a `--shots` list,
     `"theme": "dark", "themeFile": "test/ui-shots/themes/gruvbox-hard.json"`).
     Crop each to the area
     that changed, with a little context (`magick in.png -crop WxH+X+Y
     +repage out.png`). Show the core one to three changes, not every one.
     PR screenshots still show the default theme in light and dark.
  2. Save final PNGs outside the source checkout, in the session scratchpad
     or the designated evidence folder. Keep test artifacts out of Git.
     Copy worker screenshots before removing their worktree.
  3. In the reply text itself, write one Markdown image per shot on its own
     line, with the full absolute path and no `file://`:
     `![Devices page, dark](/abs/scratchpad/devices-dark.png)`.
     Never a GitHub or `raw.githubusercontent.com` URL, a relative path, a
     plain link (`[name](path)`), or an image inside a code block, table or
     tool output; those do not render as images in the chat.
  4. Check the file exists (`ls -l <path>`) before replying.

  Skip this only for changes with no visible effect.
- Follow the testing and milestone rules below.
- Section and settings row titles are plain text (`title="DNS"`, or a fragment
  that starts with text) so the search palette's Places can index them, and a
  section or row a page shows only sometimes names its show-if rule with
  `when` (`features/palette/placeRules.ts`); `places.test.ts` fails otherwise.
  See `docs/ux/overview.md`, Places.
- Keep changes small and the model simple. Prefer one clear file over layers of
  abstraction.
- Do not commit secrets, tokens, or real network data (device names, MACs, IPs).
- No emdashes in docs or UI copy.

## Testing and data access

- Run agent checks against the built-in demo backend, synthetic stubs, or the loopback
  fake eero server in `test/fake-eero/`. Each Electron test or screenshot uses a throwaway
  user-data directory and runs without a visible window. Never reuse an installed app's
  session, path, settings, or credentials.
- The demo backend applies writes in memory. The fake HTTP server exercises real client
  code for auth, refresh, cookie rotation, rate limits, writes, and error mapping. Cover
  command behavior through `engine.execute`, including invalid parameters, access denials,
  and required confirmations, with synthetic data.
- Real network and provider calls, including reads, require separate maintainer authorization
  and the intended test scope. Record any live-only verification as a manual check with its
  expected result and impact.
- Use fictional network names, IDs, addresses, serials, and diagnostics in fixtures and
  in Jira or GitHub evidence. Keep real network data and tokens out of source and artifacts.

## Delivery and sign-off

- Use an isolated worktree and branch for each epic or delegated unit. Record the Jira key,
  base revision, interfaces, allowed files, and acceptance checks before delegating.
- The coordinating chat serializes changes to `eero/integration`. The epic supervisor
  reviews the diff, verifies the relevant synthetic and parity checks, and records evidence
  against an exact commit before closing a verified Jira issue. Keep unresolved provider,
  platform, and publication decisions visible on their owning issue.
- The [build and release notes](docs/platform/build-and-release.md) document local checks,
  the CI matrix, and the prerequisites for protected integration and distribution.
