# Meshly identity

| Surface | Local identity |
| --- | --- |
| Package, installed CLI, Linux executable and desktop entry | `meshly` |
| App bundle, Windows executable and shortcut, window, tray | `Meshly` |
| Bundle, NSIS and Windows AppUserModelID | `local.eeronetwork.app` |
| Settings and encrypted session material | `<appData>/eero-network-app` |
| Chromium profile for CLI and MCP | `<appData>/eero-network-app/cli` |
| Distribution files | `Meshly-*`, with lowercase `meshly_*` for DEB and `meshly-*` for RPM |

Meshly keeps the legacy profile directory and bundle ID to preserve preferences and history across the rename. The GUI and automation hosts share an encrypted session store and keep separate Chromium profiles. Existing users on macOS or Linux may need to sign in again because Electron uses a platform-specific credential store keyed to the app identity. Re-enable Start at login in Application if it still points to the old executable. Use `--user-data-dir` or `MESH_UI_USER_DATA_DIR` to point at a separate disposable profile. An override under the upstream Mesh UI profile falls back to the Meshly profile.

The installed launcher is `meshly` (`meshly.cmd` on Windows). From a source checkout, `pnpm meshly --demo commands` lists the existing command registry. The source aliases `pnpm eero-network-app` and `pnpm mesh-ui` and existing `MESH_UI_*` controls remain available for prior development scripts.

Packaged NSIS, AppImage, and macOS builds check the public Meshly GitHub Releases feed. The updater pins the repository in code before requesting metadata. The bundled metadata also names the fork and supplies installer cache and signing details. Beta uses the existing prerelease channel behavior. Unsigned macOS builds check for updates and link to the fork release for manual installation. Developer ID is required for macOS self-install.

Demo, fake, headless, and custom-profile runs keep updates disabled. Development, portable, DEB, and RPM builds also skip the updater. AppImage managers receive update metadata only when the packaging step explicitly passes `EERO_RELEASE_REPOSITORY=jvaudio/eero-network-app`.
