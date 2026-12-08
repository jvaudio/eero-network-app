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

Eligible packaged builds check GitHub Releases for `jvaudio/eero-network-app`.
Windows NSIS and Linux AppImage can install updates. The unsigned macOS package
checks for updates and links to the fork's download page. Development, demo,
fake, portable, deb, and rpm runs skip automatic updates. Release artifacts and
stable and prerelease listings must be verified against the approved fork when its
first releases are prepared. [Upstream provenance and distribution](upstream.md)

For the inherited packager and updater design, see the [pinned Mesh UI documentation](https://github.com/pkkid/mesh-ui/blob/f53746d21592b0e77fd4bde9f1df936d3783fb34/docs/platform/build-and-release.md).
