# Build and release

Meshly builds with electron-vite and packages with electron-builder. The builder version is pinned in the `dist` and `dist:dir` package scripts. Both scripts pass `--publish never`.

## Local checks

```sh
pnpm install --frozen-lockfile
pnpm check
node scripts/check-parity.mjs
pnpm dist:dir
MESH_UI_HEADLESS=1 pnpm dist:smoke
pnpm dist
```

The package smoke uses a throwaway user-data directory with demo data for the CLI, MCP stdio server, and renderer. The headless flag keeps the window off the desktop. On Linux without a display, the smoke also uses headless ozone. Linux can run `pnpm test:keychainless` to sign in through the loopback fake eero server and prove that the session stays in memory with Electron's `basic_text` backend.

## Package targets

| OS | Architectures | Artifacts |
| --- | --- | --- |
| macOS | Universal, Apple silicon and Intel | `Meshly-<v>-universal.dmg`, `Meshly-<v>-universal-mac.zip` |
| Windows | x64 and arm64 | `Meshly-Setup-<v>-<arch>.exe`, `Meshly-<v>-<arch>-portable.zip` |
| Linux | x64 and arm64 | `Meshly-<v>-<arch>.AppImage`, `meshly_<v>_<arch>.deb`, `meshly-<v>.<arch>.rpm` |

## Identity

See [fork identity](identity.md) for the app and launcher names, user-data paths, and update configuration.

## Signing

### macOS

The macOS bundle is ad-hoc signed with the hardened runtime disabled. This supports local execution on Apple silicon. Public macOS distribution requires a separate Developer ID and notarization decision.

### Windows

Windows packages are unsigned. Authenticode signing is an open distribution decision.

### Linux

Linux deb and rpm include keyring support through their dependencies. Package signing is a distribution decision.

## CLI launcher

| Package | Launcher |
| --- | --- |
| macOS | `Contents/Resources/bin/meshly` or use **Install CLI** to create the symlink in `/usr/local/bin` |
| Windows installer | `bin/meshly.cmd`, added to the user PATH |
| Windows portable | Run `bin/meshly.cmd` from the unpacked folder |
| Linux deb and rpm | `/usr/bin/meshly` |
| Linux AppImage | **Install CLI** creates `~/.local/bin/meshly` |

The Windows relay passes console and piped input to the app. The Electron CLI reads the inherited descriptor directly on Windows, where Electron's JavaScript `process.stdin` ends immediately. The package smoke covers both a piped CLI script and a read-only MCP exchange through the relay.

## CI

The `CI` workflow uses the frozen lockfile, typecheck, tests, and production build on Linux, macOS, and Windows for pull requests to `eero/integration` and commits on that branch. Use those three successful jobs as required checks when the approved repository is set up. The repository owner must apply the branch ruleset and require review before enabling remote integration. The coordinating chat serializes local integration in the meantime.

The separate **Package verification** workflow runs on release branches and can also be dispatched manually. It builds an unpacked package, runs the synthetic CLI, MCP, and renderer smoke, takes a headless demo Overview screenshot, and builds the installers. Linux runs on x64 and arm64 and includes the keychainless fixture. CI grants read-only repository access. On the approved public fork, release branch runs upload installers and update metadata as workflow artifacts. Manual runs upload them when the maintainer opts in. This workflow has no GitHub Release job.

The Windows x64 job builds the NSIS installers and portable ZIPs for both Windows architectures.
The separate `win-arm64` job uses `windows-11-arm` to run the same synthetic smoke checks and
headless Overview capture on an unpacked ARM64 build. Its screenshot stays on the runner.
Native NSIS installation and portable ZIP launch require separate Windows verification.

## Auto-update

About keeps scheduled checking and installation separate. The legacy `autoUpdate` setting remains an alias for `autoCheckUpdates`. `installUpdatesOnQuit` starts off, even when migrating an older profile that checked for updates. Check for updates works with both switches off. With Auto-update off, the user starts the download and chooses Restart to update. With it on, Meshly installs a verified download on a real user quit. Hiding the window in the tray, changing demo mode and operating-system shutdown do not trigger installation. The updater keeps the channel pinned to Stable or Beta, rejects downgrades and requires a new check when a channel changes.

The desktop checks the public GitHub Releases feed for `jvaudio/eero-network-app`. Unpacked development, headless, fake and demo sessions have no live feed. Developer ID–signed macOS builds, Authenticode-enabled NSIS installations and writable Linux AppImages with a trusted embedded update key can install from About. Ad-hoc macOS, unsigned NSIS, Windows portable, AppImage without signing trust, and native Linux package installs remain check-only. The About download uses a version and architecture specific GitHub asset when available. Existing DEB and RPM installs use the operating system package manager. A signed APT or RPM repository is separate distribution work.

### Signed package builds

The ordinary package verification workflow builds unsigned or ad-hoc test artifacts and has no release credentials. Run `node scripts/package-signed.mjs` on each target OS from the exact approved release revision. The script stages artifacts locally and passes `--publish never`.

- **macOS** needs a Developer ID Application certificate and Apple notarization credentials. Configure `CSC_LINK` and `CSC_KEY_PASSWORD` through the release environment and one of electron-builder's supported notarization credential sets. Leave the bundle identifier unchanged. Verify the hardened runtime and Developer ID signature, validate the notarization ticket on the app, and test the manual migration from the ad-hoc release. Run an automatic upgrade between two releases signed by the same identity.
- **Windows** needs the publisher name through `MESHLY_WINDOWS_PUBLISHER_NAME` and an Authenticode signing environment. Configure `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` where supported. For Azure signing, configure Azure credentials and `MESHLY_AZURE_SIGNING_ENDPOINT`, `MESHLY_AZURE_SIGNING_ACCOUNT` and `MESHLY_AZURE_SIGNING_PROFILE`. Verify the signed installer's expected publisher and the packaged app's update publisher metadata on both architectures.
- **AppImage** needs a dedicated Ed25519 key pair in the release environment. Supply the base64-encoded public SPKI PEM as `MESHLY_APPIMAGE_PUBLIC_KEY` and the base64-encoded private PKCS#8 PEM as `MESHLY_APPIMAGE_SIGNING_KEY`. Linux also needs the usual native build tools and `zsyncmake`. The release script embeds the public key, generates the AppImage update information, and signs the final artifact's version, architecture-specific filename and SHA-512 into its `.sig.json` sidecar. Upload the sidecar with its AppImage. The first build containing the trusted public key is the migration build. Keep the private key outside the source tree and preserve the update key between releases.

Before publishing, verify a draft contains all target architectures, install assets, updater manifests, blockmaps, AppImage signatures and checksums. Check that each updater manifest matches the finished signed assets and correct channel. Then run a two-version installed update in disposable environments. Exercise explicit restart, successful quit installation, close-to-tray, unavailable or wrong-channel assets, rejected signatures and retained local settings. Use a newer corrected release version for users who already upgraded if a rollout must be halted.

For inherited packaging behavior, see the [pinned Mesh UI documentation](https://github.com/pkkid/mesh-ui/blob/f53746d21592b0e77fd4bde9f1df936d3783fb34/docs/platform/build-and-release.md).
