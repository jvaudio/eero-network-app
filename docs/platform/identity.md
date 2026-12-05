# Eero Network App identity

| Surface | Local identity |
| --- | --- |
| Package, installed CLI, Linux executable and desktop entry | `eero-network-app` |
| App bundle, Windows executable and shortcut, window, tray | `Eero Network App` |
| Bundle, NSIS and Windows AppUserModelID | `local.eeronetwork.app` |
| Settings and encrypted session material | `<appData>/eero-network-app` |
| Chromium profile for CLI and MCP | `<appData>/eero-network-app/cli` |
| Distribution files | `Eero-Network-App-*`, with lowercase `eero-network-app_*` for DEB and `eero-network-app-*` for RPM |

Electron sets the fork name before initializing storage. The new bundle identity and app name are used by the platform, and the fork reads and writes encrypted session material under its own profile. The GUI and automation hosts share this session store and keep separate Chromium profiles. A fresh install starts with its own settings. Use `--user-data-dir` or `MESH_UI_USER_DATA_DIR` to point at a separate disposable profile. An override under the default Mesh UI profile falls back to the fork profile.

The installed launcher is `eero-network-app` (`eero-network-app.cmd` on Windows). From a source checkout, `pnpm eero-network-app --demo commands` lists the existing command registry. The source alias `pnpm mesh-ui` and existing `MESH_UI_*` controls remain available for prior development scripts.

Packaged NSIS, AppImage, and macOS builds check the public Eero Network App GitHub Releases feed. The updater pins the repository in code before requesting metadata. The bundled metadata also names the fork and supplies installer cache and signing details. Beta uses the existing prerelease channel behavior. Unsigned macOS builds check for updates and link to the fork release for manual installation. Developer ID is required for macOS self-install.

Demo, fake, headless, and custom-profile runs keep updates disabled. Development, portable, DEB, and RPM builds also skip the updater. AppImage managers receive update metadata only when the packaging step explicitly passes `EERO_RELEASE_REPOSITORY=jvaudio/eero-network-app`.
