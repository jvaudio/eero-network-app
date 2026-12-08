# UI (renderer)

The window is a thin surface over the command engine. It renders model data
and sends commands; it never builds eero requests, holds tokens or repeats
logic a command owns. The approved look is in
[docs/mockups/](../mockups/index.html); visual rules are in
[design/design-system.md](../design/design-system.md).

## Stack

- React 19 + TypeScript (strict), built by electron-vite into `out/renderer/`.
- Tailwind CSS v4 with semantic tokens in `src/renderer/src/index.css`.
- `@base-ui/react` for accessible primitives (dialog, popover, menu, switch,
  tooltip), `class-variance-authority` and `tailwind-merge` for variants,
  `lucide-react` icons.
- Hand-written SVG charts in `src/renderer/src/components/charts/`; no chart
  library.

## Folder layout

```text
src/renderer/src/
  main.tsx              bootstraps theme, platform attributes, React root
  App.tsx               auth gate, shell, router outlet
  global.d.ts           window.mesh type (from src/shared)
  index.css             Tailwind tokens and base styles
  app/
    useCommand.ts       the data path: execute(), useQuery(), useCommand(), followHostEvents()
    router.tsx          in-memory router (view state)
    routes.ts           page list
  lib/
    themes.ts           applies palettes as --theme-* variables
    themePalettes.ts    ThemeDefinition list (ported from T3 Code)
    chartColors.ts      one colour per series kind
    format.ts           re-exports the shared formatters from src/core/format.ts
    utils.ts            cn() and small helpers
  components/
    ui/                 primitives ported from T3 Code (button, input, badge, dialog, ...)
    charts/             AreaChart, Sparkline, Gauge, Heatmap, ShareBar, axis helpers
    ui/confirm.tsx      ConfirmDialog, ConfirmHost and WriteConfirmDialog
    palette/            command palette
  features/
    shell/              Sidebar, TopBar, NetworkPicker, NotificationsPopover
    login/              sign-in flow
    overview/ internet/ eeros/ devices/ profiles/ activity/ guest/
    wifi/ advanced/ ports/ updates/ troubleshoot/ account/
```

One folder per page. A page owns its layout and view state and calls
commands for everything else.

## The bridge: `window.mesh`

The preload script exposes one object. Its type (`MeshApi`) lives in
`src/shared/types.ts` so main, preload and renderer agree. Both halves of
the bridge (`createMeshBridge` for preload and the `ipcMain` handlers) are
in `src/main/ipc.ts`, so they are tested together.

```ts
type MeshApi = {
  platform: "darwin" | "linux" | "win32";
  execute(id: string, params?: unknown, options?: { fresh?: boolean }): Promise<Result>; // the only data path
  onCaughtKey(listener: (combo: string) => void): () => void; // Ctrl+R / Cmd+R / F5, caught by main
  commands(): Promise<CommandInfo[]>;                       // registry listing
  on(listener: (e: HostEvent) => void): () => void;         // host events; returns an unsubscribe
  setTitlebarColors(colors: TitlebarColors): void;          // window-only, not a command
  saveFile(name: string, text: string): Promise<SaveFileResult>; // native save dialog, text only
  searchThemes(query: string, sort: ThemeSearchSort): Promise<ThemeSearchResult>; // Open VSX, fetched in main
  downloadThemes(extensionId: string): Promise<ThemeDownloadResult>; // verified, unpacked, trimmed in main
};
type SaveFileResult = { status: "saved"; name: string } | { status: "canceled" } | { status: "failed"; message: string };
type Result = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; detail?: unknown } };
```

- `execute` maps to one IPC channel, `mesh:execute`, handled in main by
  `engine.execute`. It never throws; IPC failures come back as
  `{ ok: false, error: { code: "network_error" } }`. The only option,
  `{ fresh: true }`, makes a query skip the engine cache (see
  [Refresh](#refresh)); main passes it on only as a real boolean.
- `onCaughtKey` fires on `mesh:caught-key`, which main sends when the window
  gets `Ctrl+R` (`Cmd+R` on macOS) or a bare `F5`, with the key combination
  as shortcut text (`"ctrl+KeyR"`, `"F5"`, see `src/shared/shortcuts.ts`).
  Main stops those keys in `before-input-event` (`caughtKey` in
  `src/main/ipc.ts`), so they never reach the page or the default menu's
  Reload; the renderer's shortcut registry (`lib/shortcuts.ts`) runs
  whatever is bound to them (Refresh is `F5` by default). `Ctrl+Shift+R`
  still force reloads the window.
- `commands()` returns `{ id, label, description, icon, effect, sensitive,
  params (JSON Schema), poll? }` for every command (fields defined in
  [commands.md](commands.md#the-spec)). Params follow the
  [Ref conventions](commands.md#params-conventions): `device`, `profile`,
  `eero` take an id or exact name, bulk actions take `devices: Ref[]`, and
  `networkId` is optional. The palette and confirm dialogs read it.
- `on` carries host events that are not command results, on the
  `mesh:event` channel: `session.changed` (signed out or expired elsewhere,
  for example by the CLI), `network.selected`, `update.changed` (the app
  updater changed state, for example an update is downloaded). No eero
  data travels on it.
- `saveFile` (`mesh:save-file`, renderer helper `lib/saveFile.ts`) saves a
  text export, such as Internet's Export CSV, to a file the user picks in the
  native save dialog. It is not a command: the text comes from a command
  first (`speedtest.history {format: "csv"}`). Main refuses anything but a
  string (8 MB at most), keeps only the base name of `name` as the
  suggestion, allows only text extensions (`csv`, `tsv`, `txt`, `json`,
  `jsonl`, `log`), and returns just the chosen file name, never the folder or
  path. Headless runs (`ui:shot`) may set `MESH_UI_SAVE_DIR` to skip the
  dialog and write there. Images (Save QR) use Chromium's download save
  dialog instead.

- `searchThemes` and `downloadThemes` (`mesh:theme-search`,
  `mesh:theme-download`, `src/main/open-vsx.ts`) back Settings'
  Add theme search. They are not commands (themes are renderer view state,
  and nothing touches eero). Main fetches only `https://open-vsx.org`,
  keeps only permissively licensed extensions with colour themes, checks the
  `.vsix` against Open VSX's sha256, unpacks only the theme files with size
  limits (`src/main/zip.ts`), and returns each theme trimmed to the VS Code
  colours Meshly reads (`src/shared/vscode-theme.ts`). The renderer turns
  them into palettes like a dropped file. The download is chosen by
  extension id alone; main looks the URLs up again.

The renderer reads the bridge through a local `MeshBridge` type in
`app/useCommand.ts` (`execute`, `commands`, optional `on`). If `window.mesh`
has no `execute` (for example a renderer opened without the preload),
`bridge()` falls back to a stub that answers every call with
`network_error` ("not connected to its engine yet") and an empty registry,
so the shell renders its empty and missing states; `engineConnected()`
reports which one is active.

## Data access

`app/useCommand.ts` wraps `execute` for reads, and `app/useWrite.ts` (the
write kit, [design-system.md#write-kit](../design/design-system.md#write-kit))
runs every write. No page calls `window.mesh` directly.

```ts
const devices = useQuery("device.list", { profile: null }, { poll: true });
const pause = useWrite("profile.pause", {   // disruptive: the confirm dialog first
  confirm: { title: "Pause Leo?", confirmLabel: "Pause profile" },
  success: "Paused Leo",
  undo: { id: "profile.resume", params: { profile: "Leo" } },
});
await pause.run({ profile: "Leo" });   // Ref: an id or exact name
```

- **`useQuery(id, params, opts)`** caches by `id + params` (key order does
  not matter), dedupes concurrent calls, keeps the previous data while
  refetching, and returns `{ data, error, loading, fetchedAt, fading,
  refetch }`. `fading` turns on after a first load (no data yet for that id
  and params) has been in flight 150 ms; a refetch with data on screen never
  sets it. Those background refetches count toward `useUpdating()`, true
  once any has run 150 ms, which spins the topbar Refresh icon.
  `refetch({ fresh: true })` skips the engine cache and resolves with the
  new snapshot (Check for updates, Run again).
  `poll: true` refetches on the interval the registry reports for that
  command (from `src/core/poll.ts`), a number polls every that many
  seconds, and `enabled: false` skips the query. While the window is hidden
  polls stretch to at least 5 minutes, and it refetches at once when shown;
  a `rate_limited` error waits at least `retryAfterSec`. Readers of one id
  and params share one poll timer (`pollQuery`) at the shortest interval
  asked for, and it stops when the last reader unmounts. Every read a page
  keeps on screen polls (see [engine.md](engine.md#polling-intervals)). A view that opens
  on polled data older than its interval (it was closed meanwhile)
  refetches at once instead of showing it until the next poll.
- **`useWrite(id, options)`** is how a control runs a write. It returns
  `{ run, running, error, asking, confirming, answer }` and handles what
  every page would otherwise repeat: the confirm flow (below), a progress
  toast while a confirmed disruptive command runs, a success toast with Undo
  when the options name the inverse write, an error toast with Retry, and
  `bad_params` under form fields (`form: true`, `fieldErrors`). After a
  successful write it invalidates the queries `affectedBy(id)` names: the
  command's own area, `network.get` and related areas (a device write also
  refetches `profile.*` and `eero.*`), mirroring the "re-read after write"
  habit of mature eero clients. Bulk bars and other one-off callers call
  `performWrite` directly; their confirms open the same dialog.
- **Gates.** Each write declares its gate in its core spec (`gate`,
  [commands.md](commands.md#the-spec)), listed in `window.mesh.commands()`.
  `useGate("device.pause")` and `GatedButton` (`components/ui/page.tsx`)
  dim a write control with the reason (owner only, no permission, bridge
  mode, not available) from that gate, `network.permissions` and
  `network.get`. The palette dims commands through the same function,
  `commandUnavailable` in `features/palette/search.ts`, so a page and the
  palette give the same reason for the same command
  (`palette/search.test.ts`). The older `useGate({ area, op, capability,
  bridgeOff })` form still works; pages move to ids as they are touched.
  `gateFor` is the pure check under both. The engine still has the last
  word.
- **Sheets.** Forms open in `Sheet` (`components/ui/sheet.tsx`) with
  `SheetField`s; Save runs the write through `useWrite` with `form: true`.
- **`useCommand(id)`** runs a command on demand without the kit (a query the
  person asks for, such as Copy details) and returns `{ run, running,
  result, error, reset }`.
- **Refresh.** `refreshAll()` refetches every query that has a mounted,
  enabled reader (the page, the sidebar, the topbar bell; a `useQuery` with
  `enabled: false` does not count) once, with
  `{ fresh: true }`, so the engine reads eero instead of its cache. One
  request per query key, the same set the page already loads; queries no
  view shows are left alone. A query already in flight is joined if it is
  fresh, or followed by one fresh read if it was a plain one. Calls while a
  refresh runs return the same promise and start nothing. Errors land on
  each query, so sections show their usual error notes (and `rate_limited`
  its usual message). `useRefresh()` gives `{ refreshing, refresh }` to the
  topbar button; its keyboard shortcut (`useShortcut("data.refresh")`)
  calls the same function.
- **`followHostEvents()`**, called once by `App.tsx`, ends the session on a
  `session.changed` sign-out and refetches every query on
  `network.selected`. Any command answering `not_signed_in` also ends the
  session (`onSessionEnded`).
- **No optimistic updates.** A control keeps its old state until the write
  answers, then the refetch shows the new one.
- **Errors.** A failed read shows inline where the data would be, with a
  Retry button; a failed write shows an error toast with Retry
  (`errorText`). `not_signed_in` anywhere sends the app to the sign-in
  screen. `rate_limited` shows the message core wrote ("A speed test is
  already running on this network...", "eero is limiting requests. Try again
  in 20 s.") and pauses polling for `retryAfterSec`.

## Shell

From the mockups (`01-overview.html` and every page):

- **Sidebar** (`bg-sidebar`, 15rem): app icon (`AppIcon`) and wordmark at the top in
  the titlebar strip, then **Back** and **Forward** icon buttons (T3 Code's
  `HistoryNavigationButton`: `ghost`, `icon-sm`, `no-drag`; enabled from the
  Navigation API's `canGoBack` / `canGoForward`, click calls
  `history.back()` / `forward()`; `useCanNavigateHistory` in
  `app/router.tsx`), then the Demo badge, which wraps out of sight when the
  row is too narrow (macOS traffic lights); the **network picker** (status dot, name, "Online · 1.2 Gbps fiber",
  chevrons) which calls `network.list` and `network.select`; two nav groups,
  **Network** (Overview, Internet, eeros, Devices, Profiles, Activity, Guest
  network) and **Settings** (Wi-Fi, Advanced networking, Reservations & ports,
  Updates & admins, Troubleshooting, Settings), with counts on
  eeros, Devices and Profiles; the footer shows the account name and role as
  plain text (not a link), plus a sign-out icon.
- **Top bar** (44px, `drag-region`): breadcrumbs (`Maple Street / eeros / Office`:
  the selected network, from the switcher's `network.list`, then the page;
  not on Settings and Account; on a device, eero or profile the last crumb
  is `TopBarTitleSwitcher`, a searchable list of its siblings from the
  page's own list query, see design-system.md, Crumb switcher), then on
  the right the search field ("Search or run a command", with the palette's shortcut, `F1` by default),
  the notifications bell with an unread dot (`notifications.list`), and space
  for native window controls (`--titlebar-inset-right`). Every control in it
  has `no-drag`. Nothing follows the page title. Pages report
  their data's age with `useTopBarUpdated(fetchedAt)`, shown in the Refresh
  button's tooltip ("Refresh (F5) · Updated 2m ago"), and fill one
  slot, `TopBarActions`, which holds **navigation and global tools only** (Prev /
  Next on Device detail). Page actions (Add a profile, Export CSV, Rename)
  go in the page: hero actions or a section's `tools`. See
  [design-system.md](../design/design-system.md#shell).
- **Content**: a scrolling column that fills the main pane, with shared 22px top padding and 28px side gutters. See [Page width](../design/design-system.md#page-width).

Navigation is view state: a small in-memory router (`page` + optional
`id`), with the last page remembered in localStorage. It is not a command.

## Page pattern

Every page follows the same top-to-bottom shape (details per page in
`docs/ux/pages/`):

1. **Page header (hero)**: icon or avatar at the left, top-aligned with the
   title; title on the top row; a status line under it (status dot plus plain
   text, uptime or last seen); key facts; a row of actions at the bottom.
   Guest network and Wi-Fi put a QR block at the top right with labelled
   buttons to its left.
2. **Sections**: subtle cards (solid `bg-card`, 1px `border`), each with a
   `text-sm font-medium` heading and its controls (Day / Week, metric switch)
   on the right.
3. Charts, tables and settings rows inside sections.

## Confirm flow

`disruptive` and `destructive` commands never run on the first click.
`useWrite` drives it: it runs the command without `confirm`, shows the
engine's `needs_confirm` message (so the copy lives in core) in the confirm,
and runs again with `confirm: true` only after the person confirms. Every
confirm is the modal from `components/ui/confirm.tsx`; no control
turns into a confirm in place.

- **`ConfirmHost`**, mounted once by `App.tsx`, shows `ConfirmDialog` for
  every `useWrite` (default `confirmIn: "dialog"`) and `performWrite`
  confirm: restart one eero, restart network, DNS or DHCP changes, remove
  eero, delete profile, transfer network, delete account. The dialog names
  the effect and outage, and destructive ones need a typed name (or a
  checkbox) before the button enables.
- **`WriteConfirmDialog`** nests the same dialog inside another dialog for a
  write that runs from it (the palette, a sheet's Save or Delete schedule):
  `useWrite(id, { confirmIn: "nested" })` holds the ask in the hook, and the
  nested dialog keeps focus and `Esc` with its parent.
- While a confirm waits, `write.asking` is set either way, so a page can
  show what is pending (the Advanced networking side panel does).
- After confirming, the kit calls `execute(id, { ...params, confirm: true })`.
  The UI never adds `confirm` on its own without one of these steps. A
  `write` the UI confirms itself (delete a schedule) passes `askFirst` and never
  sends `confirm`.

## Command palette

Its shortcut (`F1` by default, rebindable) or the topbar search opens it (`19-command-palette.html`).

- Searches commands (label and id), devices, profiles and eeros in one list,
  grouped, with scope chips (All, Commands, Devices, Profiles).
- `>` searches all commands by id (`>eero.restart`).
- Each command row shows its label, id, effect badge and shortcut.
- The preview pane shows the description, a params form generated from the
  command's JSON Schema, the equivalent CLI line and MCP call, and the result
  shape. `Tab` edits params, `Enter` runs, `Ctrl C` copies as CLI.
- Running a disruptive or destructive command from the palette still goes
  through the confirm flow.

## Live data

- Device rates: pages that show them call `device.rates.refresh` once a minute
  (the engine limits it per network) and then poll `device.list`. The
  renderer keeps the last 30 samples in memory for sparklines; nothing is
  stored. There is no network-wide live history.
- Usage charts use `usage.get` with `range: day | week` only. There is no month
  range (free accounts keep about 7 days).
- Notifications poll every 60 s while visible; new ones become desktop
  notifications through main.

## State

| State | Where |
| --- | --- |
| Theme id and appearance mode | localStorage `mesh-ui:theme:v1` |
| Last page, sidebar and panel sizes, table sort, filters | localStorage `mesh-ui:view:v1` |
| Selected network | `settings.json` via `network.select` (the CLI uses it too) |
| App settings the CLI also needs (User-Agent, desktop notifications on or off, update channel) | `settings.json` via `app.settings.get` / `app.settings.set` |
| eero data | `useQuery` cache in memory only |

## Page transitions

`RouterOutlet` (`app/router.tsx`) never shows a page's empty template. On a
route change the new page mounts at once, hidden, with the scroll column at
the top, so its queries start on the click. The old page fades out (150 ms)
as a still copy of its DOM laid over the page area (inert, ids stripped), so
the fade never delays the new page's loads. The new page fades in (300 ms,
easing both ends) once its first loads have landed and the fade out is over.
Meanwhile the loading mark starts fading in at the click but takes 1.5 s,
easing in, so it never pops in and quick switches end before it shows. The
mark (`features/shell/PageLoading.tsx`) is the app icon alone without its
tile, in the solid `watermark` colour a shade off the background (no
transparency), as the "Live throughput off" icon, centred in the page area
("Loading…" is for screen readers only). Only the page area changes; the
sidebar and topbar stay put.

What the page waits for comes from `app/pageLoad.ts`: each page gets a
`PageLoad`, and every `useQuery` inside it holds it while that query has no
data and no error yet (a disabled query does not count). A lazy page holds it
while its code loads. The page shows once nothing has held it for a frame, so
a query that starts when an earlier one lands still counts, or after 3 s at
most, when slower sections fall back to their own placeholders. Queries
outside the page (sidebar, topbar) never delay it, and background refetches
never hide a page already on screen.

## States every page handles

- **Loading**: switching pages waits for the new page's data (see
  [Page transitions](#page-transitions)); a section that loads later keeps
  the layout and fades its placeholders to `opacity-40` after 150 ms
  (`fading`). A background refresh with data on
  screen does not dim it; the topbar Refresh icon spins instead
  (`useUpdating`, no spin with reduced motion). No spinners in content (a
  spinner only inside a button that is running).
- **Empty**: one centred muted sentence ("No devices are paused.").
- **Error**: inline message with Retry; the rest of the page stays usable.
- **Offline** (`network_error`): a slim notice under the top bar, "Can't
  reach eero. Showing data from 2 minutes ago."; writes are disabled.
- **No permission**: controls the role cannot use are disabled with a tooltip
  from `network.permissions`, not hidden.
- **Capability missing**: settings the network cannot do are hidden, or shown
  with one muted line when hiding would confuse ("This eero model has no
  nightlight").
- **Bridge mode**: pages that need NAT (Profiles, Reservations & ports) show
  why they are unavailable and link to Advanced networking.

## Platform details

- `main.tsx` sets `data-platform` on `<html>`. CSS reserves
  `--titlebar-inset-left: 78px` on macOS (traffic lights) and
  `--titlebar-inset-right: 140px` on Windows and Linux (overlay controls).
  On Windows and Linux `lib/titlebarInset.ts` then measures the real overlay
  (`navigator.windowControlsOverlay.getTitlebarAreaRect()`, updated on
  `geometrychange` and resize) and sets the right inset to its width, so a
  desktop showing only minimise and close leaves no gap; 140px stays as the
  fallback when the overlay API is missing.
- The Windows and Linux titlebar overlay (the native minimise, maximise and
  close buttons) is transparent (`#01000000`; fully transparent misbehaves on
  Linux), as in T3 Code, so the buttons sit on the page's own titlebar.
  `themes.ts` sends the toolbar text colour to main for the button symbols;
  main ignores the colour it sends for the overlay itself.
- Shortcuts use `Cmd` on macOS and `Ctrl` elsewhere; labels follow the
  platform.

## Rules

- No raw eero shapes, URLs or ids in renderer code beyond the opaque ids the
  model gives.
- No `dangerouslySetInnerHTML`. Device names and hostnames come from devices
  on the LAN and are untrusted text.
- Colours only through semantic tokens and `chartColors.ts`.
- Units and rounding only through the shared formatters.
- If a page needs data or an action no command provides, add the command in
  `src/core` first.
