# Upstream provenance and distribution

| Field | Recorded value |
| --- | --- |
| Project source | Mesh UI, by Michael Shepanski and contributors |
| Upstream | `https://github.com/pkkid/mesh-ui.git` as the local `upstream` remote |
| Reviewed baseline | `f53746d21592b0e77fd4bde9f1df936d3783fb34` |
| Stable release reference | Mesh UI `v1.0.0` at `44193070d1d6b266523d0163c27ea8badeda0cdd`, recorded separately from the reviewed pin |
| Local integration | `eero/integration` started from the verified pinned commit in the shallow review checkout |
| Fork destination | Public GitHub fork `https://github.com/jvaudio/eero-network-app.git` as `origin`, confirmed by the maintainer |
| License and notices | The pinned root `package.json` declares MIT and names Michael Shepanski. The pinned tree has no root license file or project-wide copyright notice. Confirm the grant and required notices with the upstream maintainer before sharing the repository or distributing builds. Existing third-party notices remain in their directories. |

[Mesh UI pinned commit](https://github.com/pkkid/mesh-ui/tree/f53746d21592b0e77fd4bde9f1df936d3783fb34) · [Pinned package metadata](https://github.com/pkkid/mesh-ui/blob/f53746d21592b0e77fd4bde9f1df936d3783fb34/package.json) · [Mesh UI v1.0.0](https://github.com/pkkid/mesh-ui/releases/tag/v1.0.0)

The maintainer approved the public fork. Publishing project changes and distributing
builds still require the license and notices decision. ZeroPlus is a behavioral
reference for independent implementation.
[GitHub fork visibility](https://docs.github.com/en/pull-requests/reference/forks) · [ZeroPlus license notice](https://github.com/JakeCoolnia/ZeroPlus-source/blob/v1.4.3/README.md#licence)

## Local reproduction

From the planning workspace, confirm the source without contacting GitHub.

```sh
git -C app rev-list -n 1 f53746d21592b0e77fd4bde9f1df936d3783fb34
git -C app merge-base --is-ancestor f53746d21592b0e77fd4bde9f1df936d3783fb34 eero/integration
git -C app remote get-url upstream
git -C app remote get-url origin
git -C app worktree list
```

## Adopting upstream changes

1. Fetch the public source into `upstream`. The original checkout is shallow.
   If the history required to compare revisions is absent, deepen the fetch or
   fetch with `--unshallow` from `upstream`.
2. Review `git log --oneline <last-reviewed-sha>..upstream/main` and the diff.
   Work in an isolated branch from `eero/integration` and record the exact
   upstream commit and selected changes on the relevant Jira issue.
3. Run `pnpm check`, `node scripts/check-parity.mjs`, and the synthetic package
   smoke tests for affected platforms. Review any intended contract change in
   the parity inventory. Preserve fork identity, credentials, and update-feed
   isolation when upstream modifies the same files.
4. Have the coordinating chat integrate the reviewed branch. The reviewed pin
   remains the comparison point until the maintainer explicitly approves a
   new baseline and the corresponding inventory.
5. Keep `upstream` as the source of upstream changes and use the approved public
   fork for contributions after the maintainer authorizes publishing the changes.
