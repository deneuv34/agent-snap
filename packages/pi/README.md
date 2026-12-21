# @agent-snap/pi

Blink extension for **Pi Coding Agent** (pi.dev,
`@earendil-works/pi-coding-agent` 0.84 through 1.x, Node >= 22.19). The
package name stays `@agent-snap/pi`, so an existing Pi configuration keeps
working.

The package declares `pi.extensions: ["dist/extension.js"]` and
`pi.skills: ["skills"]` in its `package.json`, which Pi's package discovery
reads. The extension:

- takes a baseline snapshot at `session_start` (awaited as a barrier — the
  session does not proceed until the baseline completes),
- takes a coalesced (1.5 s burst window) snapshot at `agent_settled`,
- flushes pending snapshots and shuts down both Go subprocesses (the shared
  `SnapLike` client and the separate restore `SnapClient`) at
  `session_shutdown`,
- registers `agent_snap_create(reason?, cwd?)`, `agent_snap_list(cwd?, limit?)`,
  `agent_snap_get(id, cwd?)`,
  `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)`,
  `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`, and
  `agent_snap_retention_report(offset?, cwd?)` tools
  (the restore plan tool is read-only, names the `offset` and `current_tree`
  of the next page, and ends with the `/agent-snap-restore` command line using
  the shell-safe path rule; the retention report tool is read-only, names the
  `offset` of the next page, and ends with a line for the person; no tool
  restores or deletes). Tool text prints a path, a reason, or an origin value
  in double quotes with C escapes when it holds a control character, a double
  quote, or a backslash, so a file name cannot forge a line,
- registers `agent-snap-create`, `agent-snap-list`, `agent-snap-get <id>`,
  `agent-snap-diff <from> <to>`, and `agent-snap-restore <id> --all` /
  `agent-snap-restore <id> <path>...` commands. `/agent-snap-restore` runs
  only in Pi's interactive terminal UI (`tui`, with `hasUI: true`) while the
  agent is idle, pauses automatic snapshots until it ends, confirms with a
  fresh six-hex-digit code through `confirmRestore` and applies through a
  separate `SnapClient` instance with a 10-minute timeout, and shows paths and
  any Git `error` text only to the person under the quoting rule (never logged).
  Paths containing spaces or tabs cannot be named in `/agent-snap-restore`; use
  `agent-snap restore` in a terminal for them,
- records host `pi` and source `session-start`, `agent-settled`, `tool`,
  `command`, or `restore-backup` on each snapshot. No session identifier is
  stored,
  - `agent-snap` for working-tree checkpoints and timeline inspection,
  - `agent-snap-review` for paged, FR-14 cited diff reviews,
  - `agent-snap-restore-plan` for read-only restore previews and namespace
    retention reports.

## Install

Use Pi's package installer to install or update the extension:

```sh
pi install npm:@agent-snap/pi
pi update npm:@agent-snap/pi
```

To install or update the `agent-snap` binary and the Pi extension together,
run `sh scripts/install.sh --harness pi` (or `.\scripts\install.ps1 -Harness pi`
on Windows).

Pi installs the package (including its `@agent-snap/core` dependency) and
discovers it via the `pi.extensions` manifest.

### Direct placement (verified topology)

Pi's discovery scans extension directories one level deep and does **not**
recurse into wrapper `node_modules`. If you place files manually, the
`package.json` manifest must live at the top of the extension directory:

```sh
mkdir -p .pi/extensions/agent-snap
cd .pi/extensions/agent-snap
npm init -y >/dev/null
npm install @agent-snap/core          # runtime dependency of dist/extension.js
npm pack @agent-snap/pi --pack-destination . >/dev/null
tar -xzf agent-snap-pi-*.tgz
mv package/package.json package/dist ./
rm -rf package agent-snap-pi-*.tgz
```

The resulting layout — `package.json` with `pi.extensions`, `dist/`, and
`node_modules/@agent-snap/core` — is what Pi's loader consumes and is
validated by the repository's pack-check.

### Oh My Pi (OMP) compatibility

The package also declares `omp.extensions: ["dist/extension.js"]` so Oh My Pi
(`omp`) can load it natively, and `omp` discovers the bundled `skills/`
directory automatically. When running inside OMP's extension runtime, the
extension registers `agent_end` instead of `agent_settled` (skipping events
with `willContinue: true`), sets the label `Blink (agent-snap)`, and records
host `omp` with source `agent-end` on end-of-turn snapshots. You can link a
local built checkout with `omp plugin link packages/pi`.

Set `AGENT_SNAP_BIN` if the `agent-snap` binary is not on `PATH`.
