# Release checklist

Use this before publishing `agent-snap` **0.1.0** or any later version. Identity
and wire names stay frozen; see [COMPATIBILITY.md](COMPATIBILITY.md) and
[NAMESPACE.md](NAMESPACE.md).

## Supported matrix

| Component | Minimum | CI / release target |
| --- | --- | --- |
| Git | 2.30 | runner default |
| Go | 1.26 | `1.26.x` |
| Bun (toolchain; OpenCode runtime) | 1.4.0 | `1.4.0` (`BUN_VERSION` in CI) |
| Node.js (Pi runtime) | 22.19.0 | `22` (latest 22.x ≥ 22.19) |
| OS (Go core + tests) | Linux, Windows, macOS | `ubuntu-latest`, `windows-latest`, `macos-latest` |
| OS (TypeScript + teardown) | Linux, Windows, macOS | `ubuntu-latest`, `windows-latest`, `macos-latest` |
| Smoke + pack-check | Linux | `ubuntu-latest` (Windows smoke also runs) |

POSIX process-group teardown is covered by Linux and macOS tests on Bun
and on Node. Windows process-tree teardown (`taskkill /T /F`) is covered by
Windows tests on both runtimes. Smoke runs on Linux and Windows against the
binary built on that OS, including from a compiled Bun host like OpenCode.
`bun run pack-check` runs on Linux as the publication check.

## Versioning

- Semver. Bump `internal/protocol.Version`, every `@agent-snap/*` `package.json`, `packages/claude-code/.claude-plugin/plugin.json`, `packages/claude-code/src/mcp.ts` (`PLUGIN_VERSION`), `packages/agy/plugin.json`, `packages/agy/src/mcp.ts` (`PLUGIN_VERSION`), and `.antigravity-plugin/marketplace.json` together.
- Record the change in [CHANGELOG.md](../CHANGELOG.md).
- Release binaries should set
  `-ldflags "-X github.com/deneuv34/agent-snap/internal/protocol.Version=x.y.z"`.
- Do not publish npm packages or plugin archives whose version disagrees with `agent-snap version`.

## Artifacts

### Go binary

Build one binary per target. Suggested names:

```
agent-snap_<version>_linux_amd64
agent-snap_<version>_linux_arm64
agent-snap_<version>_darwin_amd64
agent-snap_<version>_darwin_arm64
agent-snap_<version>_windows_amd64.exe
agent-snap_<version>_windows_arm64.exe
```

Example:

```sh
VERSION=0.1.0
GOOS=linux GOARCH=amd64 go build -trimpath \
  -ldflags "-s -w -X github.com/deneuv34/agent-snap/internal/protocol.Version=${VERSION}" \
  -o "dist/agent-snap_${VERSION}_linux_amd64" ./cmd/agent-snap
```

Publish SHA-256 checksums covering the binaries and `agent-snap-agy_<version>.zip`:

```sh
cd dist
shasum -a 256 agent-snap_* agent-snap-agy_*.zip > SHA256SUMS
```

Verify with `shasum -a 256 -c SHA256SUMS`.

### Antigravity plugin bundle and marketplace

Package `packages/agy` into a self-contained zip archive named `agent-snap-agy_<version>.zip` for GitHub Releases. The archive includes `plugin.json`, `hooks.json`, `mcp_config.json`, `assets/`, `skills/`, `dist/main.js`, `README.md`, and `LICENSE`, with no `src/` or `node_modules/` directory. Include its digest in `SHA256SUMS`.

The repository root provides `.antigravity-plugin/marketplace.json` so `agy plugin install`, Antigravity IDE, and the Antigravity App resolve the `agent-snap` plugin directly.

### Install and update scripts

Publish `scripts/install.sh` and `scripts/install.ps1` as GitHub Release assets alongside the binaries, `agent-snap-agy_<version>.zip`, and `SHA256SUMS`. These scripts install or update the `agent-snap` binary and configure Antigravity, Claude Code, OpenCode, and Pi while keeping `cmd/agent-snap` free of network calls and external configuration writes.

### npm packages

Published packages and their tarball contents (`files` in each `package.json`):

| Package | Required entries |
| --- | --- |
| `@agent-snap/core` | `dist/`, `README.md`, `LICENSE` (`dist/index.js` present) |
| `@agent-snap/opencode` | `dist/`, `skills/`, `README.md`, `LICENSE` (`dist/index.js` and bundled skills present; no stale `plugin.js`) |
| `@agent-snap/pi` | `dist/`, `skills/`, `README.md`, `LICENSE` (`dist/extension.js` and bundled skills present; no `orca-plugin.json`) |
| `@agent-snap/claude-code` | `.claude-plugin/`, `hooks/`, `.mcp.json`, `skills/`, `dist/`, `README.md`, `LICENSE` (`dist/main.js` and bundled skills present; no `src/`; no runtime `dependencies`) |
| `@agent-snap/agy` | `plugin.json`, `hooks.json`, `mcp_config.json`, `assets/`, `skills/`, `dist/`, `README.md`, `LICENSE` (`dist/main.js`, `assets/logo.svg`, and bundled skills present; no `src/`; no runtime `dependencies`) |

`bun run pack-check` is the automated content and clean-install gate.

### Automated release workflow

`.github/workflows/release.yml` runs on `v*` tags. The workflow runs the test and build gates, compiles the six Go binaries with `internal/protocol.Version` matching the tag, builds the TypeScript packages, builds `agent-snap-agy_<version>.zip`, computes `SHA256SUMS` over the binaries and `agent-snap-agy_<version>.zip`, and attaches the binaries, `agent-snap-agy_<version>.zip`, `SHA256SUMS`, `scripts/install.sh`, and `scripts/install.ps1` to the GitHub Release.

## Pre-publish checklist

- [ ] [CHANGELOG.md](../CHANGELOG.md) has an entry for this version
- [ ] `internal/protocol.Version`, all five npm versions, `packages/claude-code/.claude-plugin/plugin.json`, `packages/claude-code/src/mcp.ts` (`PLUGIN_VERSION`), `packages/agy/plugin.json`, `packages/agy/src/mcp.ts` (`PLUGIN_VERSION`), and `.antigravity-plugin/marketplace.json` match
- [ ] Local gates pass, matching CI and including `gofmt`:

```sh
test -z "$(gofmt -l .)"
go test ./...
go vet ./...
bun run build
bun run typecheck
bun run test
bun run test:node
go build -o bin/agent-snap ./cmd/agent-snap
AGENT_SNAP_BIN="$PWD/bin/agent-snap" bun run smoke
AGENT_SNAP_BIN="$PWD/bin/agent-snap" bun run pack-check
```

- [ ] `agy plugin validate packages/agy --strict --json` passes with zero errors, zero warnings, and zero notes
- [ ] CI is green on the matrix above
- [ ] `.github/workflows/release.yml` builds the binaries with the version ldflag, `agent-snap-agy_<version>.zip`, `scripts/install.sh`, and `scripts/install.ps1`
- [ ] `SHA256SUMS` covers all release binaries and `agent-snap-agy_<version>.zip` and is uploaded with the release
- [ ] `bun pm pack` for each workspace inspected (or pack-check passed)
- [ ] npm publish in dependency order: `core`, then `opencode`, `pi`, `claude-code`, and `agy`
- [ ] GitHub release notes point at the changelog and checksums
- [ ] No restore, rename, or new protocol method shipped in a baseline patch. [NAMESPACE.md](NAMESPACE.md) lists what a rename needs first.

## Rollback

- npm: `npm unpublish` is only possible within the npm time window. Prefer
  publishing a follow-up patch and documenting the yanked version in the
  changelog.
- GitHub release: delete or mark the release as prerelease and keep the
  previous binaries available.
- Hosts pin `@agent-snap/*@0.1.0`. Rolling back is reinstalling that version
  and the matching `agent-snap` binary.

Do not leave hosts on a binary whose protocol version does not match the
installed TypeScript packages.
