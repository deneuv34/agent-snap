# Blink

Zero-impact Git working-tree snapshots for AI agent sessions.

Agent sessions mutate your working tree relentlessly. Blink records
snapshots of the working tree at key moments — session start (baseline) and
when the agent settles to idle — without ever touching `HEAD`, the real index,
or the working tree. Snapshots live in hidden git refs
(`refs/agent-snapshots/*`), so they survive `git gc`, never appear in `git
branch`, and never collide with your real history.

Blink ships as the `agent-snap` executable and the `@agent-snap/core`,
`@agent-snap/opencode`, `@agent-snap/pi`, `@agent-snap/claude-code`, and
`@agent-snap/agy` packages. Those names, the JSONL
methods, and the `refs/agent-snapshots/` refs stay as they are, so an existing
configuration keeps working. [docs/NAMESPACE.md](docs/NAMESPACE.md) records
that decision, with install and rollback steps.

## How it works

1. A Go core (`cmd/agent-snap`) exposes `create` / `list` / `get` / `diff` / `restore-plan` / `retention-report` / `ping` as
   direct JSON commands and a long-running JSONL `serve` mode on stdin/stdout.
   A person can restore a snapshot to the working tree with `restore` or drop
   one snapshot namespace with `drop`, each from a controlling terminal after
   typing a random code; neither is reachable through `serve` or host tools.
2. Thin TypeScript adapters launch and reuse the Go subprocess:
   - `@agent-snap/opencode` — an OpenCode plugin (baseline at
     `session.created`, coalesced snapshot at `session.idle`, plus
     `agent_snap_create` / `agent_snap_list` / `agent_snap_get` /
     `agent_snap_diff` / `agent_snap_restore_plan` /
     `agent_snap_retention_report` tools).
   - `@agent-snap/pi` — a Pi Coding Agent extension (baseline at
     `session_start`, coalesced snapshot at `agent_settled`, cleanup at
     `session_shutdown`, plus `agent_snap_create` / `agent_snap_list` /
     `agent_snap_get` / `agent_snap_diff` / `agent_snap_restore_plan` /
     `agent_snap_retention_report` tools and
     `agent-snap-create` / `agent-snap-list` / `agent-snap-get` /
     `agent-snap-diff` / `agent-snap-restore` commands).
   - `@agent-snap/claude-code` is a Claude Code plugin. It takes a baseline at
     `SessionStart` and a snapshot at every `Stop`, serves the same six tools
     from a stdio MCP server, and ships Blink skills under `skills/`.
   - `@agent-snap/agy` is an Antigravity (`agy` CLI, Antigravity IDE, and
     Antigravity App) plugin. It takes a baseline at `SessionStart` and a
     snapshot at every `Stop`, serves the same six tools from a stdio MCP
     server (resolving the default `cwd` from MCP `roots/list`), and ships
     Blink skills under `skills/`.
3. Every create builds a tree from a **temporary index**
   (`GIT_INDEX_FILE` pointing at a scratch file), so the real index is never
   written. The commit is created with `git commit-tree` against hidden refs —
   `HEAD` never moves.
4. Unchanged trees are deduplicated: a create whose tree matches the latest
   snapshot simply reuses it (`reused: true`) instead of minting a commit.
5. Snapshot refs are namespaced per worktree (derived from the resolved git
   dir), so linked worktrees never collide; `latest` moves through an atomic
   `update-ref` compare-and-swap transaction, keeping the snapshot chain
   linear under concurrent creates.

![Sequence diagram of one OpenCode session. The plugin creates a baseline snapshot at session start, one coalesced snapshot after the agent goes idle, and reuses that snapshot on a later idle with no edits.](docs/diagrams/capture-session.png)

[docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) follows one agent session through each
feature, with a diagram for each.

## Requirements

- Go 1.26+
- git 2.30+
- To use the adapters: Pi runs them on Node.js 22.19+ (the same floor as Pi
  Coding Agent), OpenCode runs them on its bundled Bun, and the Claude Code
  and Antigravity plugins need Node.js 22.19+ on `PATH`.
- To develop the adapters: Bun 1.4+, plus Node.js 22.19+ for the Node test
  run and pack-check.

Supported CI matrix, release artifacts, and publication steps:
[docs/RELEASE.md](docs/RELEASE.md). Frozen CLI / JSONL / package contract:
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md). Failure diagnosis without
repository contents: [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md).

## Install

Run the release installer to install or update the `agent-snap` binary and
host integrations. The installer verifies each downloaded binary and
`agent-snap-agy_<version>.zip` against `SHA256SUMS` and replaces existing files
atomically. Re-run the installer to update the binary and selected integrations
to the target release.

Linux and macOS:

```sh
curl -fsSL https://github.com/deneuv34/agent-snap/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/deneuv34/agent-snap/releases/latest/download/install.ps1 | iex
```

From a local checkout, pass options to select integrations, scope, or version:

```sh
sh scripts/install.sh --harness auto --scope global
sh scripts/install.sh --harness antigravity,claude-code,opencode,pi --scope project --version 0.1.0
```

```powershell
.\scripts\install.ps1 -Harness auto -Scope global
.\scripts\install.ps1 -Harness antigravity,claude-code,opencode,pi -Scope project -Version 0.1.0
```

- `--harness` (`-Harness`): `auto` (default, configures detected hosts), `all`, `none`, or a comma-separated list from `antigravity` (`agy`), `claude-code` (`claude`), `opencode`, and `pi`.
- `--scope` (`-Scope`): `global` (default) or `project`.
- `--version` (`-Version`): `latest` (default) or a release version such as `0.1.0`.
- `--from-dir` (`-FromDir`): local release directory holding `SHA256SUMS` and release assets.
- `--dry-run` (`-DryRun`): print planned steps without writing files or running host update commands.

To build from source instead:

```sh
# Go core
go install ./cmd/agent-snap

# TypeScript adapters (optional)
bun install
bun run build
```

## CLI

```sh
agent-snap create "before big refactor" --cwd /path/to/repo   # prints snapshot JSON
agent-snap list --cwd /path/to/repo --limit 10                # prints {"snapshots": [...]}
agent-snap diff <from-id> <to-id> --cwd /path/to/repo         # prints one diff page
agent-snap restore-plan <id> --cwd /path/to/repo              # prints one restore plan page, writes nothing
agent-snap restore <id> --cwd /path/to/repo --all             # asks for a typed code, then restores working-tree files
agent-snap retention-report --cwd /path/to/repo               # prints one page of snapshot namespaces, writes nothing
agent-snap drop <namespace> --digest <digest> --cwd /path/to/repo  # asks for a typed code, then deletes that namespace's refs
agent-snap ping                                               # {"status":"ok","version":...}
agent-snap version
agent-snap serve                                              # JSONL server on stdin/stdout
agent-snap serve --restore                                    # one-shot JSONL server that can apply one restore
```

## JSONL wire protocol

`agent-snap serve` reads JSON requests, one per line, from stdin and writes
one JSON response per line to stdout.

Request:

```json
{"id":1,"method":"snapshot.create","params":{"cwd":"/path/to/repo","reason":"why","source":"tool","host":"pi"}}
```

Response (success):

```json
{"id":1,"result":{"id":"20260814T120000.000000000Z-abc123def456","commit":"abc123def456","reason":"why","created_at":"2026-08-14T12:00:00Z","source":"tool","host":"pi","changed_files":["src/main.go"],"reused":false}}
```

Response (error — processing continues with the next request):

```json
{"id":1,"error":{"code":-32601,"message":"method not found"}}
```

Methods:

| Method           | Params                        | Result                                   |
| ---------------- | ----------------------------- | ---------------------------------------- |
| `ping`           | —                             | `{"status":"ok","version":...}`          |
| `snapshot.create`| `cwd`, `reason?`, `source?`, `host?` | snapshot object (see above)       |
| `snapshot.list`  | `cwd`, `limit?`               | `{"snapshots":[...]}` (newest first)     |
| `snapshot.get`   | `cwd`, `id`                   | snapshot detail object                   |
| `snapshot.diff`  | `cwd`, `from`, `to`, `offset?`, `max_patch_bytes?` | one diff page            |
| `snapshot.restore_plan` | `cwd`, `id`, `paths?`, `offset?`, `current_tree?` | one restore plan page |
| `snapshot.retention_report` | `cwd`, `offset?` | one retention report page |

Error codes: `-32700` parse error, `-32601` method not found,
`-32602` invalid params, `-32603` internal error, `-32001` snapshot not found,
`-32002` stale restore plan. `-32003` to `-32005` come only from
`serve --restore`, as described below.

`source` and `host` are the snapshot's origin: what asked for it, and which
integration sent the request. Each is a lowercase hyphenated token of at most
64 characters. They are stored in the snapshot commit and returned by create,
list, and get when present. The CLI records `source: cli`; the OpenCode, Pi, Claude Code, and
Antigravity integrations record their own host and event. Origin is reported by the
caller, so treat it as a label, not evidence. No session identifiers are
stored. See FR-13 in [`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md).

`snapshot.diff` returns the changed files and hunks between two snapshots of
the same worktree, one page at a time: at most 200 files and 64 KiB of hunks
by default. Each file says whether its hunks are on the page (`full`,
`truncated`, `deferred`, or `binary`), and `next_offset` names the next page.
The same pair gives the same result with the same Git, because the diff runs
in a scratch repository that ignores Git attributes and configuration. See
FR-14 in [`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md).

`snapshot.restore_plan` lists what restoring a snapshot would do to the working
tree, one page at a time, and changes nothing. A request with `offset` above 0
must carry the `current_tree` from the first page. If the working tree no
longer captures to `current_tree`, the method answers `-32002`.

The CLI exposes the same plan as
`agent-snap restore-plan <id> [--cwd <dir>] [--path <path>]... [--offset <n>] [--current-tree <oid>]`.
`--path` may repeat, and with none the plan covers the whole tree. The command
exits `0` when it prints a plan, including one that is not applicable, and `1`
on any error, including a stale `--current-tree`.

`snapshot.retention_report` lists every snapshot namespace in the repository,
at most 100 per page, and changes nothing. Each namespace has its ref and
snapshot counts, its oldest and newest identifiers, the state of `latest`, the
worktree that maps to it, and a digest of its refs. `next_offset` names the
next page. No JSONL method deletes a ref. `SnapClient` calls this method, the
CLI prints the same report, and every host shows it, all as described below. See
FR-17 in
[`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md).

`client.restorePlan(cwd, id, { paths?, offset?, currentTree? }, signal?)`
returns the validated restore plan (section 8.5). It rejects with
`SnapProtocolError` for a plan that breaks section 8.5, and with
`SnapRestorePlanUnsupportedError` (which extends `SnapRpcError`, code -32601)
when the installed `agent-snap` cannot plan restores. `SnapLike` gains
`restorePlan`.

`client.restore(confirmation, { signal?, timeoutMs? })` applies one confirmed
restore (FR-16) and returns the validated restore result (section 8.6). It
starts its own `agent-snap serve --restore` process and never uses the shared
transport. It resolves for `applied` and `already_applied`. It rejects with
`SnapRestoreIncompleteError`, which carries the result, for `stopped` and
`unknown`. It rejects with `SnapRestoreOutcomeUnknownError` when the request
was sent and no valid response says what the write did. Every other rejection
means that nothing was written. An abort or a timeout never stops a write that
has started. The method is not on `SnapLike`, and it refuses on Windows. It
takes only a single-use confirmation minted by `confirmRestore`.

`confirmRestore(client, request, ask, { signal?, timeoutMs? })` guides a human
through confirming one restore (FR-16). It checks restore support through
`serve --restore` `ping`, reads up to five plan pages, records and verifies a
safety backup (`source: "restore-backup"`), builds a quoted confirmation prompt
with a fresh six-lowercase-hex-digit code from `node:crypto`, and mints a
single-use `RestoreConfirmation` only when `ask` returns that exact code. One
shared `timeoutMs` deadline covers all requests up to `ask`; `AbortSignal`
applies throughout. No agent tool, lifecycle hook, or CLI command calls
`confirmRestore` or `SnapClient.restore`; in Pi, only the user-typed
`/agent-snap-restore` TUI command calls them.

`client.retentionReport(cwd, offset?, signal?)` returns one validated page of
the retention report (section 8.7). It rejects with `SnapProtocolError` for a
report that breaks section 8.7. It rejects with
`SnapRetentionReportUnsupportedError`, which extends `SnapRpcError` with code
-32601, when the installed `agent-snap` cannot report retention. `SnapLike`
gains `retentionReport`. See FR-17 in
[`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md).

The CLI exposes the same report as
`agent-snap retention-report [--cwd <dir>] [--offset <n>]`. A page lists at most
100 namespaces, and `--offset` takes an integer from 0 through 2147483647. The
command exits `0` when it prints a report and `1` on any error. It writes
nothing, and it deletes nothing.

Every host exposes the report as `agent_snap_retention_report(offset?, cwd?)`.
The tool is read-only and returns one page as text. It names the `offset` to
request next. It ends with a line for the person, who can drop a namespace from
their own terminal. No host has a tool that deletes.

`agent-snap drop <namespace> --digest <digest> [--cwd <dir>]` deletes every
ref of one namespace, with the namespace and digest from a report. Standard
input, output, and error must each be your terminal. The prompt shows the
namespace, its worktree, its counts, and a code of six hex digits from `crypto/rand`,
and only that code typed on the terminal confirms. Before Git starts, the drop
writes every ref it will delete, with its object ID, to a record under your
user cache directory, `agent-snap/drops/`. One
`git update-ref --no-deref --stdin` transaction then deletes the refs, each
only while it holds the value that the drop read, and the command prints the
drop result object (section 8.8) as JSON. It exits `0` when the namespace was
dropped, `4` when nothing was deleted, `3` when refs may be gone, and `1` on a
failure before Git starts. It refuses while a restore holds the worktree's
restore lock, on Windows, and on Git older than 2.30. See FR-18 in
[`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md) and the runbook in
[`docs/DIAGNOSTICS.md`](docs/DIAGNOSTICS.md).

Snapshots chain, so `latest` reaches every snapshot of its timeline, and only
a whole drop followed by `git gc --prune=now` frees a namespace's objects.
A snapshot of text edits costs about 0.5 KiB once packed. `git pack-refs --all`
speeds up `list` and an unchanged create in a long timeline.
[`docs/RETENTION.md`](docs/RETENTION.md) records what a snapshot costs on disk
and how a dropped namespace can come back from its record.

Every host exposes the plan as `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`.
The tool is read-only and returns one page as text. It names the `offset` and
`current_tree` to request next. No host tool or hook applies a restore.
See FR-15 in [`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md).

### The restore entry

`agent-snap serve --restore` is the only entry that dispatches
`snapshot.restore`, the first method that writes working-tree files. The binary
accepts it only as that exact argument list, and `agent-snap serve` answers
`snapshot.restore` with `-32601`. It reads and writes JSONL as `serve` does and
dispatches only these methods:

| Method             | Params                                                              | Result                                                   |
| ------------------ | ------------------------------------------------------------------- | -------------------------------------------------------- |
| `ping`             | `cwd?`                                                              | `{"status":"ok","version":...,"restore":...}`            |
| `snapshot.restore` | `cwd`, `snapshot`, `current_tree`, `result_tree`, `backup`, `paths?` | the restore result object (section 8.6 of the spec)      |

`restore` is `supported`, or the message of the first refusal, such as
`restore needs git 2.30 or later`. With `cwd` it also reports a lock file that
is not a regular file with one link, and a file system that records no change
times. It answers every other method with `-32601` and keeps reading. It exits
`0` after it answers one `snapshot.restore`, or at the end of input once the
request in flight has answered. `SIGINT`, `SIGTERM`, and the end of input cancel
a restore that has not reached its write, and the answer is then `-32603`
`restore cancelled before the write`. Once the write has started, the answer is
always a result, never an error. An error response means that the request wrote
nothing.

`-32003` means that the recomputed plan is not applicable, `-32004` that the
request's values come from different plans or backups, and `-32005` that another
restore holds the worktree's lock. `SnapClient.restore` and the support check
of `confirmRestore` are the only client paths that start the entry. No agent
tool or lifecycle hook reaches it; in Pi, only the user-typed
`/agent-snap-restore` TUI command calls it.

The CLI exposes confirmed restores directly in its own process as
`agent-snap restore <id> [--cwd <dir>] (--all | --path <path>...)` (it never
starts `serve --restore`). Standard input, output, and error must each be the
controlling terminal. It requires `--all` or at least one `--path` and has no
`--yes`. After checking machine and worktree support, it plans, records a safety
backup (`source: restore-backup`, no host), prints the prompt with a fresh
6-hex-digit code from `crypto/rand`, restores only after that exact code is
typed on the terminal, prints a summary to the terminal, and prints the restore
result object (section 8.6) as JSON to stdout. It exits `0` for `applied` or
`already_applied`, `1` for an error before any write, `3` for `stopped` or
`unknown`, and `4` for a refusal that wrote nothing; any other status means the
outcome is unknown. It refuses on Windows and on Git older than 2.30. See FR-16
in [`docs/BLINK_SPEC.md`](docs/BLINK_SPEC.md), [`docs/RESTORE.md`](docs/RESTORE.md),
and [`docs/DIAGNOSTICS.md`](docs/DIAGNOSTICS.md).

## Adapters

### OpenCode plugin

One package serves OpenCode 1.x (>= 1.18.18) and 2.x (>= 2.2.5). Enable it
in `opencode.json(c)` with the key your OpenCode version reads:

```jsonc
// OpenCode 2.x
{ "plugins": ["@agent-snap/opencode"] }

// OpenCode 1.x
{ "plugin": ["@agent-snap/opencode"] }
```

or copy the built package into `.opencode/plugins/`. To install or update
OpenCode configuration automatically, run
`sh scripts/install.sh --harness opencode` (or
`.\scripts\install.ps1 -Harness opencode` on Windows). You can also update or
pin the `@agent-snap/opencode` entry in `opencode.json(c)` directly. The
plugin:

- snapshots the session directory when a session is created,
- coalesces `session.idle` bursts (1.5 s window) into one settled snapshot,
- exposes `agent_snap_create(reason?, cwd?)`, `agent_snap_list(cwd?, limit?)`,
  `agent_snap_get(id, cwd?)`,
  `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)`,
  `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`, and
  `agent_snap_retention_report(offset?, cwd?)` tools,
- records host `opencode` and source `session-start`, `session-idle`, or
  `tool` on each snapshot,
- ships three Agent Skills under `skills/` (`agent-snap`, `agent-snap-review`,
  and `agent-snap-restore-plan`), registered automatically through
  `config.skills.paths` on 1.x and `host.skill.transform` on 2.x.

Set `AGENT_SNAP_BIN` if the binary is not on `PATH`.

### Pi Coding Agent extension

Targets **Pi Coding Agent** (pi.dev, `@earendil-works/pi-coding-agent` 0.84
through 1.x, Node >= 22.19). Install or update with Pi's package manager:

```sh
pi install npm:@agent-snap/pi
pi update npm:@agent-snap/pi
```

To install or update the `agent-snap` binary and the Pi extension together,
run `sh scripts/install.sh --harness pi` (or `.\scripts\install.ps1 -Harness pi`
on Windows).

Or place it directly — Pi's discovery scans extension directories one level
deep and does **not** recurse into wrapper `node_modules`, so the manifest
must live at the top of the extension directory:

```sh
mkdir -p .pi/extensions/agent-snap
cd .pi/extensions/agent-snap
npm init -y >/dev/null
npm install @agent-snap/core
npm pack @agent-snap/pi --pack-destination . >/dev/null
tar -xzf agent-snap-pi-*.tgz
mv package/package.json package/dist ./
rm -rf package agent-snap-pi-*.tgz
```

The extension:

- takes a baseline snapshot at `session_start` (awaited as a barrier),
- takes a coalesced (1.5 s burst window) snapshot at `agent_settled`,
- flushes pending snapshots and shuts the Go subprocess down at
  `session_shutdown`,
- registers `agent_snap_create(reason?, cwd?)`, `agent_snap_list(cwd?, limit?)`,
  `agent_snap_get(id, cwd?)`,
  `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)`,
  `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`, and
  `agent_snap_retention_report(offset?, cwd?)` tools,
- registers `agent-snap-create`, `agent-snap-list`, `agent-snap-get <id>`,
  `agent-snap-diff <from> <to>`, and
  `agent-snap-restore <id> (--all | <path>...)` commands,
- records host `pi` and source `session-start`, `agent-settled`, `tool`,
  `command`, or `restore-backup` on each snapshot (and supports Oh My Pi
  `omp` via `omp.extensions`, handling `agent_end` with `willContinue !== true`
  and recording host `omp` and source `agent-end`),
- ships three Agent Skills under `skills/` (`agent-snap`, `agent-snap-review`,
  and `agent-snap-restore-plan`), declared in `pi.skills`.

Set `AGENT_SNAP_BIN` if the binary is not on `PATH`.

### Claude Code plugin

Install or update from this repository's marketplace once
`@agent-snap/claude-code` is on npm:

```text
/plugin marketplace add deneuv34/agent-snap
/plugin install agent-snap@agent-snap

# Update the marketplace index and plugin
/plugin marketplace update agent-snap
/plugin update agent-snap@agent-snap
```

To install or update the `agent-snap` binary and the Claude Code plugin
together, run `sh scripts/install.sh --harness claude-code` (or
`.\scripts\install.ps1 -Harness claude-code` on Windows).

Or load a local build for one session with
`claude --plugin-dir packages/claude-code`. The plugin:

- takes a `session-start` baseline at `SessionStart`, but not on compaction.
  Claude Code finishes it before the first model response,
- takes an `agent-stop` snapshot synchronously at every `Stop`, once per
  finished turn, so there is no burst to coalesce,
- exposes `agent_snap_create`, `agent_snap_list`, `agent_snap_get`,
  `agent_snap_diff`, `agent_snap_restore_plan`, and
  `agent_snap_retention_report` through a stdio MCP server, with the
  arguments of the other hosts. Claude Code names them
  `mcp__plugin_agent-snap_agent-snap__<tool>`,
- records host `claude-code` and source `session-start`, `agent-stop`, or
  `tool` on each snapshot,
- ships three Agent Skills under `skills/` (`agent-snap`, `agent-snap-review`,
  and `agent-snap-restore-plan`), discovered automatically by Claude Code.

It ships as one self-contained bundle, because Claude Code copies plugins into
its cache and installs npm dependencies only from a registry lockfile. Set
`AGENT_SNAP_BIN` if the binary is not on `PATH`.

### Antigravity plugin

Targets Antigravity across the `agy` CLI, Antigravity IDE, and the Antigravity
App. Install or update the verified `agent-snap-agy_<version>.zip` archive
and the `agent-snap` binary with the release installer:

```sh
sh scripts/install.sh --harness antigravity
```

On Windows:

```powershell
.\scripts\install.ps1 -Harness antigravity
```

At `--scope global`, the installer runs `agy plugin install` when `agy` is
available and otherwise writes `~/.gemini/config/plugins/agent-snap` (or
`%USERPROFILE%\.gemini\config\plugins\agent-snap` on Windows) atomically. At
`--scope project`, it writes `.agents/plugins/agent-snap`. Antigravity
marketplaces can also resolve the plugin from
`.antigravity-plugin/marketplace.json`. `packages/agy/plugin.json` declares
`assets/logo.svg`, `displayName`, and `suggestedPrompts`.

Antigravity hooks and the MCP server require Node.js 22.19 or later on `PATH`.
Antigravity IDE and the Antigravity App often launch with a minimal
non-interactive or GUI `PATH`, so keep `node` 22.19 or later on your default
system `PATH` (`/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`, or Windows
Machine/User `PATH`).

For local development from a checkout:

```sh
bun install && bun run build
agy plugin install packages/agy
```

Or copy a built package into a workspace at `.agents/plugins/agent-snap`. The
plugin:

- takes a `session-start` baseline at `SessionStart` and writes `{}` on stdout
  so no extra step is injected. Antigravity finishes it before the first model
  call,
- takes an `agent-stop` snapshot synchronously at every `Stop` and writes
  `{"decision":"allow"}` on stdout so the turn finishes cleanly,
- exposes `agent_snap_create`, `agent_snap_list`, `agent_snap_get`,
  `agent_snap_diff`, `agent_snap_restore_plan`, and
  `agent_snap_retention_report` through a stdio MCP server (`agent-snap` in
  `mcp_config.json`), resolving the default `cwd` from MCP `roots/list` because
  Antigravity starts plugin MCP servers in `PLUGIN_ROOT`,
- records host `agy` and source `session-start`, `agent-stop`, or `tool` on
  each snapshot,
- ships three Agent Skills under `skills/` (`agent-snap`, `agent-snap-review`,
  and `agent-snap-restore-plan`), discovered automatically by Antigravity.

It ships as one self-contained bundle (`dist/main.js`) with no runtime npm
dependencies, because `agy plugin install` copies plugin files without running
`npm install`. Set `AGENT_SNAP_BIN` if the binary is not on `PATH`.

## Development

These local gates match CI (`.github/workflows/ci.yml`). `gofmt` is required;
CI runs the Go core on Linux, Windows, and macOS and prints each platform's
skipped Go tests with their reasons. It also runs TypeScript tests on Linux,
Windows, and macOS on both Bun and Node, and smoke on Linux and Windows. Use
`bun run test`, not `bun test`: the script builds first and raises Bun's 5 s
per-test timeout, which teardown tests exceed.

```sh
test -z "$(gofmt -l .)"
go test ./... && go vet ./...
bun install
bun run build && bun run typecheck && bun run test
bun run test:node                                          # core and Pi tests on Node, Pi's runtime
go build -o bin/agent-snap ./cmd/agent-snap
AGENT_SNAP_BIN="$PWD/bin/agent-snap" bun run smoke         # includes a compiled Bun host
AGENT_SNAP_BIN="$PWD/bin/agent-snap" bun run pack-check    # bun pm pack, npm install, check on Node and Bun
```

## Safety model

- Never moves `HEAD`, never writes the real index (a private temp dir holds
  the scratch `GIT_INDEX_FILE`), never writes to the working tree.
- Inherited git-repository environment (`GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, …) is stripped from every git
  invocation, so commands are pinned to the resolved repository. A diff runs
  in a scratch bare repository outside the worktree that only reads the
  repository's objects, so attributes and configuration cannot change it.
- Commits are written to hidden refs only; no history rewrite, no branch
  updates.
- `git add -A` honors `.gitignore`; the snapshot tree is what the agent would
  commit.
- The TS client runtime-validates every child response, tears down the child
  process group on timeout or close (so a timed-out create can never produce
  a late snapshot), and respawns the transport lazily.

## Roadmap

- **Restore (`snapshot.restore`)** — the core, its one-shot entry
  `agent-snap serve --restore`, `SnapClient.restore`, `confirmRestore`, the
  interactive CLI command `agent-snap restore`, Pi's `/agent-snap-restore` TUI
  command and plan-tool hint, and OpenCode's plan-tool CLI hint are built on
  POSIX. Remaining Phase 5 item: Windows support (a Windows CI job proving
  process isolation before removing the Windows refusal).
- Selective retention by age or count. It waits for an operator decision,
  because deleting items while `latest` stays frees no disk.

## License

MIT
