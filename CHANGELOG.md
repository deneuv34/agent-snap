# Changelog

## Unreleased

- Native installation and updating across Antigravity (`agy` CLI, Antigravity
  IDE, and Antigravity App) and all other supported harnesses (`claude-code`,
  `opencode`, `pi`). `scripts/install.sh` (Linux and macOS) and
  `scripts/install.ps1` (Windows) download and verify the `agent-snap` Go
  binary and `agent-snap-agy_<version>.zip` against `SHA256SUMS`, replace
  installed files atomically, and idempotently install or update detected or
  selected harnesses across global and project scopes. `@agent-snap/agy`
  declares `displayName`, `assets/logo.svg`, and `suggestedPrompts` in
  `packages/agy/plugin.json` alongside `.antigravity-plugin/marketplace.json`
  at the repository root. `scripts/package-release.ts` checks version alignment
  across all 12 repository sources and generates deterministic
  `agent-snap-agy_<version>.zip`, `marketplace.json`, and `SHA256SUMS` release
  assets, and `.github/workflows/release.yml` verifies, packages, and publishes
  GitHub Releases and `@agent-snap/*` npm packages.

- Pi adds the confirmed `/agent-snap-restore <id> --all` and
  `/agent-snap-restore <id> <path>...` command and updates
  `agent_snap_restore_plan`'s last line (FR-16). The command lives in
  `packages/pi/src/restore.ts`, runs only when `ctx.mode === "tui"` and
  `ctx.hasUI === true` while `ctx.isIdle()` is true, pauses automatic
  snapshots through `CoalescedScheduler.pause()` / `resume()`, confirms via
  `confirmRestore` and applies via a separate `SnapClient` instance with a
  10-minute timeout on both, never logs `result.error`, and quotes paths and
  `result.error` via `quoteName` (now exported from `@agent-snap/core`).
  `agent_snap_restore_plan` ends with the `/agent-snap-restore` command line
  when every scope path is shell-safe and falls back to naming the scope
  paths above otherwise. Host import-boundary tests in `@agent-snap/pi`,
  `@agent-snap/claude-code`, and `@agent-snap/agy` fail if any host module
  other than `packages/pi/src/restore.ts` imports `confirmRestore` or calls
  `.restore(`. See `docs/COMPATIBILITY.md` and `docs/RESTORE.md`.
- `agent-snap restore <id> [--cwd <dir>] (--all | --path <path>...)` applies
  one snapshot to working-tree files in its own process (FR-16, never starts
  `serve --restore`). Standard input, output, and error must each be the
  controlling terminal. It requires `--all` or at least one `--path`, refuses
  both together, and has no `--yes`. Before planning or backing up, it checks
  machine and worktree support (refusing Windows, Git older than 2.30, an
  unusable lock file, and filesystems that do not record change times with exit
  `1`). It plans (reading at most 5 pages and listing up to 20 unstaged or
  untracked entries before up to 20 other entries), creates a safety backup
  (`source: restore-backup`, no host), prints the prompt with a fresh
  6-hex-digit code from `crypto/rand`, and restores only after that exact code
  is typed on the terminal. Interrupts during the write or step-11 check are
  discarded and print the `kill -TERM -<pgid>` stop command. It prints a summary
  to the terminal (quoting paths and `error`, naming the backup ID and both next
  steps for `stopped` and `unknown`, and never saying nothing was written for
  any result) and the restore result object (section 8.6) as JSON to stdout. It
  exits `0` (`applied`/`already_applied`), `1` (error before write), `3`
  (`stopped`/`unknown`), or `4` (refused, nothing written), even when the
  terminal hangs up during the write; any other status means the outcome is
  unknown. See docs/DIAGNOSTICS.md.
- `confirmRestore(client, request, ask, options?)` mints the single-use
  `RestoreConfirmation` that `SnapClient.restore` requires (FR-16). It checks
  restore support through a package-internal `serve --restore` `ping` with
  `cwd` and closed stdin before planning, returns `unsupported` on Windows,
  unsupported Git/file systems, or older binaries, reads up to five plan pages
  (returning `blocked`, `changed`, or `too_large_to_review` before creating any
  backup), records and verifies the safety backup (`source: "restore-backup"`),
  and prompts with a fresh random six-lowercase-hex-digit code from
  `node:crypto` (never derived from the backup ID). Every path and reason is
  quoted with `quoteName`, unstaged and untracked entries are listed first (up
  to 20 per group), and one shared `timeoutMs` deadline bounds every request up
  to `ask` while `AbortSignal` applies before and after `ask`. `SnapClient`
  routes `create`, `get`, and `restorePlan` through `#`-private `#request` and
  `confirmRestore` invokes load-time copies of `SnapClient.prototype` methods,
  so non-`SnapClient` objects throw `TypeError` and subclass, own-property, or
  prototype overrides cannot forge a plan or backup. Internal mint/spend and
  support-check helpers stay unexported from `@agent-snap/core`. No host calls
  `confirmRestore` or `SnapClient.restore` yet.
- `SnapClient.restore(confirmation, options?)` applies one confirmed restore
  (FR-16). It starts its own `agent-snap serve --restore` process, under the
  guardian in a restore mode that never tears down a started write, and it
  never uses the shared transport. It sends `ping` first, so a binary that
  predates the entry rejects with `SnapRestoreUnsupportedError` and receives no
  request. It resolves with the validated restore result object for `applied`
  and `already_applied`, and rejects with `SnapRestoreIncompleteError`, which
  carries the result, for `stopped` and `unknown`. Once the request is sent, an
  exit with no response, a line the client cannot read, and a result that
  breaks section 8.6 reject with `SnapRestoreOutcomeUnknownError`. Its message
  names the backup and says that a write may still be running. An abort or a
  timeout before the request is sent tears the process down. After that, the
  client sends one `SIGTERM`, which the core honors only before the write, and
  waits for the answer. `close()` waits for a restore whose request was sent,
  and rejects with the stop recipe when that restore is still running. The
  method is not on `SnapLike`, and it refuses on Windows before it starts a
  process. It takes only a confirmation that the package mints. Nothing mints
  one yet, so no host or tool can restore. See docs/DIAGNOSTICS.md.
- Antigravity CLI (`agy`) is the fourth first-class host, through the new
  `@agent-snap/agy` plugin. A `SessionStart` hook takes a `session-start`
  baseline and prints `{}` on stdout, and a synchronous `Stop` hook takes an
  `agent-stop` snapshot after every turn and prints `{"decision":"allow"}` on
  stdout. A stdio MCP server exposes the create, list, get, diff, restore plan,
  and retention report tools, resolves its default `cwd` from MCP `roots/list`
  because Antigravity launches plugin MCP servers in `PLUGIN_ROOT`, and records
  host `agy`. The package ships as one self-contained `dist/main.js` bundle for
  `agy plugin install packages/agy`. See FR-11.
- Every first-class host (`@agent-snap/agy`, `@agent-snap/claude-code`,
  `@agent-snap/pi`, and `@agent-snap/opencode`) ships three Agent Skills under
  `skills/`: `agent-snap`, `agent-snap-review`, and `agent-snap-restore-plan`.
  Each skill names its host's exact tools and lifecycle and enforces Blink's
  read-only invariants, FR-14 diff citations, and human-only rules for restore
  writes and namespace drops. Pi declares `pi.skills: ["skills"]` in
  `package.json`, and OpenCode registers them via `config.skills.paths` on 1.x
  and `host.skill.transform` on 2.x.
- `agent-snap serve --restore` is a one-shot JSONL entry that dispatches
  `snapshot.restore` and `ping` (FR-16), the first protocol entry that writes
  working-tree files. The binary accepts it only as that exact argument list.
  `serve` still answers `snapshot.restore` with `-32601`, and the restore entry
  answers every other method with `-32601`. It answers the first
  `snapshot.restore` and exits, or ends at the end of input once the request in
  flight has answered. `SIGINT`, `SIGTERM`, and the end of input cancel a restore
  that has not reached its write and never end the read loop, so a request that
  it reads after a cancel answers `restore cancelled before the write`. After it
  takes a `snapshot.restore`, the entry reads and discards every later line
  until the end of input and answers none of them, so that the end of input
  still cancels the restore before its write. Its
  `ping` result adds `restore`, which is `supported` or the reason this binary
  or, with `cwd`, this worktree cannot restore. New codes are `-32003`
  for a plan that is not applicable, `-32004` for values that come from
  different plans or backups, and `-32005` while another restore holds the
  worktree's lock. `snapshot.restore_plan` maps its errors through the same
  table and keeps its codes. No `SnapClient` method, CLI command, or host tool
  calls the entry yet, and nothing confirms a restore. See docs/DIAGNOSTICS.md.
- `agent-snap drop <namespace> --digest <hex> [--cwd <dir>]` deletes every
  ref of one snapshot namespace (FR-18), the first command that deletes
  snapshot refs. Standard input, output, and error must each be the
  controlling terminal, and only the code of six hex digits that the prompt
  prints there confirms. It has no `--yes`. The command writes a record of
  every ref it deletes, with its object ID, under the user cache directory
  before Git starts, and prints the drop result object. It exits `0` when the
  namespace was dropped, `4` when nothing was deleted, `3` when refs may be
  gone, and `1` on a failure before Git starts. A signal declines only until
  the last check before Git starts, and the command discards later ones. No JSONL
  method, client method, or host tool deletes a ref. It refuses on Windows,
  on Git older than 2.30, and while a restore holds the worktree's restore
  lock. See docs/DIAGNOSTICS.md for the runbook and the recovery from a
  record.
- The Store has a namespace drop, `Store.Drop` (FR-18), the first code in
  Blink that deletes snapshot refs. It reads one namespace as the retention
  report does, refuses a digest that differs from the report's, takes the
  worktree's restore lock, and writes the whole transaction to a record file
  in the user cache directory before Git starts. One
  `git update-ref --no-deref --stdin` transaction then deletes every ref of the
  namespace, each only while it holds the value that the drop read. Git runs in
  a new session with no cancellable context. The drop reports `dropped`,
  `refused`, or `unknown` from Git's exit status and a read of the refs after
  Git exits. Only the CLI `drop` calls it. It refuses on Windows. The Linux
  CI job on Git 2.30 runs its tests.
- `@agent-snap/core` exports the host tool text: `formatCreated`,
  `formatList`, `formatDetail`, `formatDiff`, `formatRestorePlan`,
  `formatRetentionReport`, `diffPage`, and `restorePlanOptions`. Pi,
  OpenCode, and Claude Code import them in place of three copies, and their
  text is unchanged. `formatRestorePlan` takes an optional last line, so a
  host can end the plan with its own restore command. See docs/COMPATIBILITY.md.
- Claude Code is the third host, through the new `@agent-snap/claude-code`
  plugin. A `SessionStart` hook takes a `session-start` baseline, and a
  synchronous `Stop` hook takes an `agent-stop` snapshot after every turn. A
  stdio MCP server exposes the create, list, get, diff, restore plan, and
  retention report tools with the text and bounds of the other hosts, and no
  tool restores or deletes. Snapshots record host `claude-code`. The package
  is one self-contained bundle, and the repository's
  `.claude-plugin/marketplace.json` lists it for
  `/plugin install agent-snap@agent-snap` once it is on npm. See FR-11.
- The Store has a restore, `Store.Restore` (FR-16), the first code in Blink
  that writes working-tree files. It runs the eleven steps of
  `docs/RESTORE.md`. A restore whose write stops part way reports each planned
  path as at its target, at its current side, or at neither, and a repeat of
  a finished restore reports `already_applied` and writes nothing. Only
  `serve --restore` calls it. No `serve` method, CLI command, client method, or
  host tool reaches it, so no host or client in this release writes the working
  tree. It refuses on Windows. A Linux CI job runs the restore tests on Git 2.30.
- `snapshot.create` retries when another process deleted `latest` after the
  create read it, and the new snapshot's parent is then `HEAD` (FR-2, FR-6).
  Before, the create failed with `unable to resolve reference`. A `latest` that
  holds no object ID still fails at once. One create sends at most 32
  transactions for all its retries on `latest`, then fails with `-32603` and
  Git's message. Before, the retry had no bound. A create waits up to 1 s for a
  reftable lock, as it does for a files lock. The `-32603` message for a held
  snapshot ref lock now says that a drop or another create may hold it and that
  the create can run again. The text before it is unchanged. No ref, namespace,
  or protocol field changes. See docs/DIAGNOSTICS.md.
- A linked worktree added under a removed worktree's name no longer inherits
  that worktree's snapshots. `snapshot.list` leaves them out,
  `snapshot.get`, `snapshot.diff`, and `snapshot.restore_plan` answer `-32001`
  for them, and `snapshot.create` neither reuses them nor chains onto them.
  Before, a restore plan could target the removed worktree's work. A worktree's
  timeline starts at the modification time of its `commondir` file (FR-4). No
  ref, namespace, or protocol field changes, and the old refs stay until a
  person drops the namespace.
- The `agent-snap` binary answers `snapshot.retention_report` with a read-only
  report of every snapshot namespace in the repository (FR-17), at most 100 per
  page. It writes nothing. `SnapClient.retentionReport` calls it. No JSONL
  method deletes a ref, and a test in
  `internal/protocol` fails when the dispatcher gains a method that its closed
  list does not hold.
- `snapshot.restore_plan` blocks a written path (a create, modify, or type
  change) as `name_collision` when the working tree folds case and a parent
  directory of the path exists on disk only under a spelling that differs by
  case, such as a `Dir/` that holds an ignored file where the snapshot has
  `dir/y`. The restore keeps that directory, and Git writes the file into it as
  `Dir/y`, so a capture afterwards differs from `result_tree`. Before, the plan
  was applicable. When `core.ignorecase` is true, a parent does not block if
  the result tree holds a path below it that `HEAD` also holds, because a
  capture then keeps the result tree's spelling. When `core.ignorecase` is false
  on a volume that folds case, that exemption does not apply, because Git then
  records the disk spelling. A directory that the restore empties does not
  block.
  The plan lists the names in each directory once and never follows a symbolic
  link. A directory it cannot read puts the path in the way. This is the second
  rule of `name_collision` in FR-15.
- `snapshot.restore_plan` blocks a `delete` as `name_collision` when
  `core.ignorecase` is true, the working tree folds case, and the delete takes
  the last `HEAD` path that kept a parent's spelling. An example is `HEAD`
  `dir/a` with an untracked `dir/q` that the restore keeps while the disk spells
  the directory `Dir/`. A capture after the restore records `Dir/q`, so it
  differs from `result_tree`. A directory counts as kept when the restore
  only rewrites a path below it, as in a delete of `dir/a` beside a modify of
  `dir/q`. Git rewrites a changed file in place and removes a directory only
  after its deletes leave it empty. It also blocks a written path as
  `untracked_in_the_way` when `core.ignorecase` is false and the volume
  resolves the path, or a parent of it, to a current-tree path under another
  spelling. Examples are a case-only rename of `Readme` to `README`, and a
  symbolic link `Dir` where the snapshot has `dir/y`. Git then matches the
  paths it removes by bytes, finds an untracked file in the way, and refuses
  the whole restore. Before, both plans were applicable.
- The OpenCode 1.x, OpenCode 2.x, and Pi hosts now quote file names in tool
  text. A path, `old_path`, scope path, unmatched path, changed file, snapshot
  reason, or origin value that holds a control character, a double quote, or a
  backslash prints in double quotes with C escapes, as `git diff` does with
  `core.quotePath=false`. Before, a file named `evil\napplicable: yes` printed
  as two lines in `agent_snap_restore_plan` and `agent_snap_diff` text, and an
  agent could read the second line as a plan or diff fact. Every other name
  prints unchanged, including spaces and non-ASCII text. The JSON results and
  the `details` payloads are unchanged.
- `agent-snap` now runs every Git command with `LANGUAGE=C`, so Git prints
  the messages that the store matches in English. Before, under a locale such
  as `de_DE.UTF-8` and a Git built with translations, a held ref lock failed
  with Git's translated text instead of the named lock error. The store did
  not retry a failed object write. In a reftable repository, a lost
  compare-and-swap failed the create instead of retrying it. `LC_ALL`,
  `LC_CTYPE`, and `LANG` stay the caller's, so a filter sees the same
  character encoding as before.
- `snapshot.list` skips an item ref whose name is not a snapshot identifier.
  A create that reuses the latest snapshot reports only a well-formed
  identifier. Before, a ref planted under `refs/agent-snapshots/` with U+2028
  or NEL in its name listed under that name, and the hosts printed it raw in
  list text. A skipped ref does not count toward `limit`. The TypeScript
  client now rejects a create, list, get, diff, or restore plan result whose
  snapshot identifier breaks the FR-12 syntax. The `SnapProtocolError` names
  the field. A list validation error now starts with `snapshot.list result`
  instead of `snapshot.create result`. Listing and a reused create now parse
  only Git's standard output. Before, an item ref whose name held a tab made
  Git print a warning, and the warning text became the start of a real
  snapshot's identifier in list and reused create results.
- The OpenCode 1.x, OpenCode 2.x, and Pi hosts add the
  `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)` tool. It
  returns one page of the restore plan as text. It says whether the plan is
  applicable, lists the blockers and the entries, and names the `offset` and
  `current_tree` to request next. It is read-only, and this release cannot
  apply a restore. Pi has no command for it. Against a binary that predates
  `snapshot.restore_plan`, the tool fails with
  `SnapRestorePlanUnsupportedError`.
- `snapshot.PlanRestore` refuses a `PlanQuery` whose `Scope` is the zero value
  with `snapshot.ErrNoScope`. A caller that wants every path passes
  `snapshot.WholeTree()`. The JSONL behavior of `snapshot.restore_plan` is
  unchanged.
- The `agent-snap` binary answers `snapshot.restore_plan` with a read-only
  restore plan (FR-15). It lists what restoring a snapshot would change and
  what would block it, and it writes nothing to the repository. A request
  that carries a `current_tree` the working tree no longer captures to fails
  with the new error code `-32002`.
- `SnapClient.restorePlan(cwd, id, options?, signal?)` sends
  `snapshot.restore_plan` and returns the validated restore plan. It rejects a
  plan that breaks the section 8.5 rules with `SnapProtocolError`. When the
  installed `agent-snap` answers `-32601`, it rejects with the new
  `SnapRestorePlanUnsupportedError`, which extends `SnapRpcError`. `SnapLike`
  gains `restorePlan`.
- `SnapClient.retentionReport(cwd, offset?, signal?)` sends
  `snapshot.retention_report` and returns one validated page of the retention
  report. It rejects a report that breaks the section 8.7 rules with
  `SnapProtocolError`. When the installed `agent-snap` answers `-32601`, it
  rejects with the new `SnapRetentionReportUnsupportedError`, which extends
  `SnapRpcError`. `SnapLike` gains `retentionReport`, so an outside
  implementation must add it.
- `agent-snap retention-report [--cwd <dir>] [--offset <n>]` prints one page of
  the retention report (FR-17) as JSON, at most 100 namespaces. It exits 0 when
  it prints a report and 1 on any error. It writes nothing and deletes nothing.
- Both hosts gain the read-only `agent_snap_retention_report(offset?, cwd?)`
  tool (FR-17). It lists every snapshot namespace with its worktree, ref counts,
  oldest and newest snapshot, `latest` state, and digest, and names the
  `offset` of the next page. It ends with a line for the person that names
  `agent-snap drop <namespace> --digest <digest>` and never tells the agent to
  run it. That command is not built yet. Neither host registers a tool or a
  command that deletes. Against a binary without `snapshot.retention_report`,
  the tool fails with the message of `SnapRetentionReportUnsupportedError`.
- `agent-snap restore-plan <id> [--cwd <dir>] [--path <path>]... [--offset <n>]
  [--current-tree <oid>]` prints one page of the restore plan as JSON. It
  exits 0 when it prints a plan, including one that is not applicable, and 1 on
  any error, including a stale `--current-tree`. It writes nothing.
- `snapshot.create` no longer writes or deletes shared index files in a
  repository with `core.splitIndex=true`. Each create wrote a new
  `sharedindex.<oid>` file into the Git directory. Git also deleted every
  shared index file there older than `splitIndex.sharedIndexExpire`, two
  weeks by default, including the one the real index still needed. Git
  commands then failed with `index file open failed`, and the create failed
  after it had written the snapshot refs. Capture now writes an unsplit
  scratch index. The captured tree is unchanged.
- `SnapClient.request` rejects with `SnapProtocolError` when `agent-snap`
  returns a result for a method the client has no validator for. It used to
  return that result unchecked. Error responses are unchanged, so an unknown
  method still rejects with `SnapRpcError` code `-32601`.
- `@agent-snap/opencode` supports OpenCode 2.x as well as 1.x. The entry is
  now one default export, `{ id, server, setup }`: OpenCode 1.x calls
  `server`, OpenCode 2.x calls `setup` and loads it through the new
  `./server` export. On 2.x the plugin follows `session.created`,
  `session.idle`, `session.status`, and `session.deleted` through the event
  stream, registers the same four tools with JSON Schema input, and resolves
  a missing `cwd` from the calling session. Enable it with
  `"plugins": ["@agent-snap/opencode"]` on 2.x; 1.x configuration is
  unchanged. The named `AgentSnapPlugin` export is gone.
- `@agent-snap/pi` accepts Pi Coding Agent 1.x. The peer range was
  `^0.84.0`, which npm reads as `< 0.85.0`; it is now `>= 0.84.0 < 2.0.0`.
  No extension API the plugin uses changed between 0.84 and 1.4.
- `SnapClient` now works in Bun hosts on Linux and macOS. In a compiled Bun
  host, `process.execPath` is the host's own CLI, so the supervisor never
  started and every request failed with `agent-snap supervisor exited
  (code=1, signal=none)`. The OpenCode CLI rejects `--eval` the same way. On
  plain Bun, every `close()` took about 6 s and ended in a SIGKILL, because
  Bun's `net.Socket` never reads the supervisor's control pipe. A host
  executable that re-runs its own entrypoint now fails closed instead of
  starting copies of itself.
- Development uses Bun 1.4: `bun install`, `bun run build`, `bun run test`.
  `bun.lock` replaces `package-lock.json`. `bun run test:node` runs the core
  and Pi tests on Node, and pack-check runs its consumer check on Node and
  Bun. Published packages and their runtime floors are unchanged.
- Read-only snapshot diff (Phase 3): JSONL `snapshot.diff`, CLI
  `agent-snap diff <from> <to>`, `SnapClient.diff`, the OpenCode and Pi
  `agent_snap_diff` tools, and the Pi `agent-snap-diff` command. A diff pages
  through the changed files and hunks between two snapshots of one worktree,
  at most 200 files and 64 KiB of hunks per page by default (`offset`,
  `max_patch_bytes` from 1 KiB to 1 MiB). It runs in a private scratch
  repository that reads the real objects, so Git attributes and configuration
  cannot hide or reshape a change, and the same pair gives the same result
  with the same Git.
- `SnapLike` gains a required `diff` method. Custom `SnapLike`
  implementations must add it.
- Read-only snapshot lookup (Phase 2): JSONL `snapshot.get`, CLI
  `agent-snap get <id>`, `SnapClient.get`, the OpenCode and Pi
  `agent_snap_get` tools, and the Pi `agent-snap-get` command. Lookup
  returns the snapshot detail object (commit, tree, parent, parent
  snapshot id, changed files capped at 1000) and adds error code
  `-32001` for a snapshot that does not exist in the worktree.
- `SnapLike` gains a required `get` method. Custom `SnapLike`
  implementations must add it.
- Snapshot origin (Phase 2): `snapshot.create` takes optional `source` and
  `host`, stored as `Agent-Snap-Source` / `Agent-Snap-Host` lines at the end of
  the snapshot commit message and returned by create, list, and get. The CLI
  records `source: cli`. OpenCode and Pi record their host and lifecycle event,
  `tool`, or `command`. No session identifiers are stored.
- `SnapLike.create` and `SnapClient.create` take an optional fourth `origin`
  argument. `SnapClient` retries without origin when a 0.1.0 binary rejects
  it, so upgrading a plugin before its binary does not stop snapshots.
- `snapshot.create` now rejects, with `-32602`, a reason that contains a NUL
  byte or ends with a paragraph of `Agent-Snap-` lines. Git always refused NUL
  bytes, so 0.1.0 failed such a create with `-32603`, or silently reused the
  latest snapshot when the tree was unchanged. 0.1.0 stored a reason ending in
  `Agent-Snap-` lines as given; this release reads such a snapshot back with
  an origin and a shorter reason.
- `agent-snap` removes the scratch directory of a request that is cancelled
  by SIGTERM or SIGINT. Before, the binary died at once on the teardown
  signal that `SnapClient` sends on timeout, abort, and `close()`. Every
  aborted create left `agent-snap-index-*/index` in the temporary directory.
  Every aborted restore plan also left `evidence.git`, whose private object
  directory can hold blobs of working-tree files. The binary now cancels the
  request in flight, stops its Git children, removes the directory, and
  exits. SIGKILL and Windows `taskkill /F` still run no cleanup. See
  docs/DIAGNOSTICS.md.
- `snapshot.create` fails within about a second when a snapshot ref lock
  stays held. Before, a `latest.lock` or item lock that no process held made
  every later create retry until the client timed out. Git leaves such a lock
  when it dies inside its ref transaction, for example after `kill -9`. The
  `-32603` error names the lock file by its path in the Git directory and says
  to remove it only when no `agent-snap` or Git process is running. Blink
  never removes the lock itself. Creates that contend with each other still
  succeed. See docs/DIAGNOSTICS.md.
- `snapshot.create` retries a snapshot ref directory that a concurrent
  `git pack-refs --all --prune` removed. `git gc` and `git maintenance` run
  that command. Since the stale-lock fix above, such a create failed with
  `update refs: … unable to create directory for`. Blink now retries that one
  failure, for at most 5 attempts with 150 ms of waits in all. A permission
  failure prints the same message and still fails the create after the
  fifth attempt. Every other ref lock failure apart from a held lock still fails at once.
- `snapshot.create` and `snapshot.restore_plan` run no repository hook and
  no fsmonitor program. Before, a create ran the repository's
  `post-index-change` and `reference-transaction` hooks, each hook that
  configuration defines with `hook.<name>.command`, and the `core.fsmonitor`
  program. Each hook received Blink's scratch index. A `post-index-change`
  hook that printed text made the create fail, because the text became part
  of the tree ID. `snapshot.get` also ran the fsmonitor program. Every Git
  command now passes `core.fsmonitor=`. Every command of a create or a plan
  also passes `core.hooksPath` set to an empty directory in its scratch
  directory, and `hook.<name>.enabled=false` for each configured hook. A
  hook whose name contains `=` cannot be turned off that way, so a create
  or a plan in that repository fails with `-32603` and names the hook. The
  captured tree is unchanged.
- `agent-snap` now reads every object ID, ref record, and path from Git's
  standard output alone. Before, the store read the tree ID, the commit ID,
  and the `HEAD` and latest snapshot IDs from Git's standard output and
  standard error together. A clean filter that printed to standard error on
  success failed the create with
  `git commit-tree "<filter text>\n<oid>" ...: not a valid object name` when
  a file was modified in the same second as the scratch index or had a
  modification time in the future. A Git failure message still carries
  Git's standard error. A configured hook listing that is not
  `hook.<name>.<key>` now fails the create or the plan with `-32603`.
  Before, it ended the process with a Go panic. The captured tree is unchanged.
- A failed Git command in `agent-snap` now keeps only the last 8 KiB of its
  standard error. Before, the store kept all of it. A required clean filter
  that wrote 8 MiB of control characters to standard error and failed made
  `snapshot.create` answer with an 8 MiB message on a 50 MB JSONL line. The
  message is now under 9 KiB and the line under 64 KiB. A cut message starts
  its standard error with `[<n> earlier bytes of standard error omitted]`.
  The diff and restore runners kept the first 4 KiB and now keep the last
  8 KiB too. The captured tree is unchanged.
- `SnapClient` now refuses to select the restore entry of a later release.
  The constructor copies `serveArgs` into a frozen array and throws a
  `TypeError` when an element starts with `restore` after its leading `-`
  characters, such as `--restore` or `-restore=1`. It reads the value by index
  and calls no method of it, so a subclass, a Proxy, or an own `map` cannot
  change the copy. A value that is not an array, or that holds a hole or a
  non-string element, throws a `TypeError`. Every spawn checks the copy again. `SnapClient.request` rejects with a `TypeError` for a method that is
  not a primitive string and for `snapshot.restore`. No release of
  `agent-snap` dispatches `snapshot.restore` yet, so no working client
  changes.
- The READMEs and the npm package descriptions name the product Blink. The
  `agent-snap` executable, the `@agent-snap/*` packages, the JSONL methods,
  the `refs/agent-snapshots/` refs, and every host tool and command keep
  their names, so no configuration needs an edit. `docs/NAMESPACE.md`
  records that decision, with install and rollback commands.
- `snapshot.create` of an unchanged tree now records a new snapshot when no
  item ref that lookup accepts points at the commit that `latest` names.
  Before, every such create failed with `-32603` and
  `snapshot ref not found` until a file changed. Deleting a tampered item ref
  with `git update-ref -d`, as the diagnostics advise, led there. The new
  snapshot has the same tree, its parent is the old `latest` commit, and the
  next unchanged create reuses it. No item ref is recreated or deleted.
  A reuse also skips an item ref that lookup refuses. Before, it could report
  such a ref when its name sorted first, and `snapshot.get` then refused that
  id.
- `snapshot.create`, `snapshot.restore_plan`, and `snapshot.list` now read
  objects with replace objects disabled. After Blink resolves the repository,
  every Git command that it runs there passes the resolved `--git-dir` and
  `--work-tree`. A replace ref for `HEAD` no longer changes the tree that
  `create` records, and no longer makes a plan list an ignored file as a
  `delete`. A replace ref for the latest snapshot commit no longer makes
  `create` reuse a snapshot whose tree differs from the working tree. Blink
  takes the Git directory from `cwd`, so a `core.worktree` inside another
  repository no longer sends snapshots there. `docs/COMPATIBILITY.md` says what
  this means for existing snapshots.
- `serve` now rejects a request that holds a key other than `id`, `method`, and
  `params`, with `-32602` and `unknown request key: <key>`, and the method does
  not run. Before, it ignored such a key and read `METHOD`, `ID`, or `Params` as
  the lowercase key, although `docs/COMPATIBILITY.md` said unknown request keys
  are rejected. `SnapClient` has only ever sent those three keys, so hosts see
  no change. A hand-written client that sends another key, such as `jsonrpc`,
  now gets this error and must drop the key.

## 0.1.0

Initial baseline.

- Go core: `create`, `list`, `ping`, `version`, JSONL `serve`
- Hidden refs under `refs/agent-snapshots/`
- TypeScript client `@agent-snap/core` with runtime validation and
  fail-closed POSIX / Windows teardown
- OpenCode plugin and Pi Coding Agent extension
- Compatibility contract, release checklist, and diagnostics guide
