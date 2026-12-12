# Compatibility contract

This is the published contract for `agent-snap` **0.1.0**, the core of Blink.
Hosts and scripts may depend on everything listed here.

[NAMESPACE.md](NAMESPACE.md) is the migration policy for the frozen names. It
keeps the executable, the npm packages, the JSONL methods, and the hidden refs
as 0.1.0 shipped them, and it adds no alias. Changing any of them requires a
revision of that record and compatibility tests.

## Version

| Surface | Value |
| --- | --- |
| Protocol / CLI (`agent-snap version`, `ping.version`) | `0.1.0` |
| npm `@agent-snap/core`, `@agent-snap/opencode`, `@agent-snap/pi`, `@agent-snap/claude-code`, `@agent-snap/agy` | `0.1.0` |
| Release builds may override the Go version with `-ldflags "-X github.com/deneuv34/agent-snap/internal/protocol.Version=x.y.z"` | must match the npm version of the same release |

## CLI

Executable name: `agent-snap`.

| Command | Behaviour |
| --- | --- |
| `create [reason] [--cwd <dir>]` | Create one snapshot with source `cli` and no host, and print a snapshot JSON object. `--reason` and a positional reason are mutually exclusive. |
| `list [--cwd <dir>] [--limit <n>]` | Print `{"snapshots":[...]}` newest first. |
| `get <id> [--cwd <dir>]` | Print the snapshot detail object. A missing snapshot fails with `snapshot not found: <id>`. |
| `diff <from> <to> [--cwd <dir>] [--offset <n>] [--max-patch-bytes <n>]` | Print one page of the diff result object. `--offset` is 0 through 2147483647 and `--max-patch-bytes` is 1024 through 1048576. |
| `restore-plan <id> [--cwd <dir>] [--path <path>]... [--offset <n>] [--current-tree <oid>]` | Print one page of the restore plan object. `--path` may repeat, and with none the plan covers the whole tree. `--offset` is 0 through 2147483647 and needs `--current-tree` when above 0. `--current-tree` is a lowercase object ID. It exits `0` when it prints a plan, including one that is not applicable. A missing snapshot fails with `snapshot not found: <id>`, and a `--current-tree` the working tree no longer captures to fails with `working tree changed since the plan`. Both exit `1`. It writes nothing. |
| `restore <id> [--cwd <dir>] (--all \| --path <path>...)` | Apply one snapshot to the working tree in the same process (never starts `serve --restore`) after a person types a fresh 6-hex-digit code from `crypto/rand` printed on the controlling terminal, and print the restore result object to stdout. Requires `--all` or at least one `--path`, refuses both together, and has no `--yes`. Exits `0` (`applied` or `already_applied`), `1` (error before any write), `3` (`stopped` or `unknown`), or `4` (refused, nothing written); any other status means the outcome is unknown. Refuses on Windows and on Git older than 2.30. |
| `retention-report [--cwd <dir>] [--offset <n>]` | Print one page of the retention report object, at most 100 namespaces. `--offset` is 0 through 2147483647. It exits `0` when it prints a report and `1` on any error. It writes nothing. |
| `drop <namespace> --digest <hex> [--cwd <dir>]` | Delete every ref of one snapshot namespace after a person types the code that the prompt prints on the controlling terminal, and print the drop result object. `<namespace>` is 16 and `--digest` 64 lowercase hex digits, both from a retention report. It has no option that confirms for the person. It exits `0` when the namespace was dropped, `4` when nothing was deleted, `3` when refs may be gone, and `1` on a failure before Git starts. It refuses on Windows and on Git older than 2.30. |
| `ping` | Print `{"status":"ok","version":"<version>"}`. |
| `version` | Print the version string and a newline. |
| `serve` | JSONL server on stdin/stdout. Takes no arguments. It answers `snapshot.restore` with `-32601`. |
| `serve --restore` | One-shot JSONL server that dispatches only `ping` and `snapshot.restore`. Accepted only as that exact argument list. Any other list after `serve` fails with status `1` before the binary reads input. Exits `0` after one answered `snapshot.restore`, or at the end of input. See [The restore entry](#the-restore-entry). |

Missing `--cwd` defaults to the process working directory. CLI failures print
`agent-snap: <error>` on stderr and exit `1`, except that `restore` and `drop`
exit by the codes in the table above. They are not JSON-RPC errors.

## JSONL protocol

`agent-snap serve` reads one JSON request per line and writes one JSON response
per line. Empty lines are ignored. The server continues after a request-level
error. Maximum request line size: **4 MiB**.

Request:

```json
{"id":1,"method":"snapshot.create","params":{"cwd":"/path/to/repo","reason":"why"}}
```

The server rejects unknown keys on the request or in `params` with `-32602`. A
request holds only `id`, `method`, and `params`, spelled exactly. Any other key
gets `unknown request key: <key>` with the request's `id`, and the method does
not run. A key in `params` that the method does not take gets
`unknown param: <key>`.

A 0.1.0 binary ignores an unknown request key and reads `METHOD` as `method`.
`SnapClient` has only ever sent those three keys, so it behaves the same against
either binary.

`cwd` is required and must be a non-empty string for `snapshot.create`,
`snapshot.list`, `snapshot.get`, `snapshot.diff`, `snapshot.restore_plan`, and
`snapshot.retention_report`.

| Method | Params | Result |
| --- | --- | --- |
| `ping` | none | `{"status":"ok","version":"<version>"}` |
| `snapshot.create` | `cwd`, `reason?`, `source?`, `host?` | snapshot object |
| `snapshot.list` | `cwd`, `limit?` | `{"snapshots":[...]}` |
| `snapshot.get` | `cwd`, `id` | snapshot detail object |
| `snapshot.diff` | `cwd`, `from`, `to`, `offset?`, `max_patch_bytes?` | diff result object |
| `snapshot.restore_plan` | `cwd`, `id`, `paths?`, `offset?`, `current_tree?` | restore plan object |
| `snapshot.retention_report` | `cwd`, `offset?` | retention report object |

`limit` is an integer from **1 through 100**. Omitted `limit` uses the store
default of **20**, newest first.

`id` must match `<YYYYMMDD>T<HHMMSS>.<9 digits>Z-<12 lowercase hex>`. It is
checked before the repository is resolved, and it resolves only inside the
`cwd` worktree's own namespace.

### Error codes

| Code | Meaning |
| --- | --- |
| `-32700` | Parse error (malformed JSON or oversized line) |
| `-32601` | Method not found |
| `-32602` | Invalid params (unknown key, missing/blank `cwd`, bad types, bad `limit`, malformed snapshot `id`, `from`, or `to`, bad diff `offset` or `max_patch_bytes`, bad restore plan `paths`, `offset`, or `current_tree`, `offset` above 0 without `current_tree`, bad retention report `offset`, invalid origin value, a reason that contains a NUL byte or ends with an origin paragraph) |
| `-32603` | Internal error (repository resolution, Git, scratch index or evidence repository, ref update, tampered snapshot ref, missing object, a diff that fails its integrity check, a retention report read whose standard error it cannot count) |
| `-32001` | Snapshot not found: a well-formed `id`, `from`, or `to` with no snapshot in this worktree |
| `-32002` | Stale restore plan: `snapshot.restore_plan` got a `current_tree` that the working tree no longer captures to. `serve --restore` also uses it for the same stale tree, for a planned file that changed during the restore, and for a configuration change during the restore. |
| `-32003` | `serve --restore` only: the restore plan that the core recomputed is not applicable |
| `-32004` | `serve --restore` only: the backup's tree differs from `current_tree`, or the recomputed result tree differs from `result_tree` |
| `-32005` | `serve --restore` only: another restore holds the worktree's lock |

Error messages name the operation. They must not include working-tree file
contents.

### The restore entry

`agent-snap serve --restore` is the only entry that dispatches
`snapshot.restore`. `SnapClient.restore` and the support check of
`confirmRestore` are the only client paths that start it. In Pi, only the
user-typed `/agent-snap-restore` TUI command calls `confirmRestore` and
`SnapClient.restore`; no lifecycle hook or agent tool calls the entry, and the
CLI `restore` command runs in its own process without `serve --restore`. It
reads requests and writes responses as `serve` does, with the
same request key checks and the same 4 MiB line limit, and it dispatches only
these methods:

| Method | Params | Result |
| --- | --- | --- |
| `ping` | `cwd?` | `{"status":"ok","version":"<version>","restore":"<support>"}` |
| `snapshot.restore` | `cwd`, `snapshot`, `current_tree`, `result_tree`, `backup`, `paths?` | restore result object |

`<support>` is `supported`, or the message that the restore would refuse with:
`restore is not supported on Windows yet`, `restore needs git 2.30 or later`, or
a Git failure. With `cwd`, it also reports a repository lookup failure, a lock
file that is not a regular file with one link, and
`restore needs a file system that records change times`. A signal that cancels
the check gives `restore cancelled before the write`. The check writes no lock
line and takes no lock. It creates the lock file when it does not exist.

`snapshot.restore` checks every param before it runs Git. `snapshot` and
`backup` are snapshot ids, `current_tree` and `result_tree` are lowercase object
IDs of 40 or 64 digits, and `paths` follows the restore plan's rules. The server
never reads an invalid `paths` as the whole tree. An error response means that
the request wrote nothing. Once the write has started, the answer is a result
for every outcome, `applied`, `already_applied`, `stopped`, and `unknown`.

The loop answers every line that it takes before a `snapshot.restore`. It answers every method other
than these two with `-32601`. A signal and the end of standard input cancel a
restore that has not reached its write, and a request that it reads after a
cancel answers `-32603` `restore cancelled before the write`. The loop ends
after the answer to one `snapshot.restore`, or at the end of input once the
request in flight has answered. After it takes a `snapshot.restore`, the entry
reads and discards every later line until the end of input, so that the end of
input still cancels the restore before its write, and it answers none of them.
A write that fails because standard output is closed ends it with an error and
status `1`, after the restore ended its lock.

A binary that predates the entry rejects `serve --restore` as an argument error
and exits before it answers. Method names, the `restore` field, and codes
`-32003` to `-32005` stay as shipped under the policy below.

### Snapshot object

| Field | Type | When present |
| --- | --- | --- |
| `id` | string | always |
| `commit` | string | always |
| `reason` | string | always |
| `created_at` | RFC 3339 string | always |
| `source` | string | when the snapshot stores an origin source |
| `host` | string | when the snapshot stores an origin host |
| `changed_files` | string array | create of a new snapshot |
| `reused` | boolean | create; `true` when the latest checkpoint was reused |

`id` is `<UTC timestamp>-<first 12 characters of commit>`. List results include
`id`, `commit`, `reason`, and `created_at`, plus `source` and `host` when stored.
`changed_files` and `reused` are create metadata and are not guaranteed on list.
A reused snapshot reports its own stored origin, not the origin of the request.

### Snapshot detail object

Returned by `snapshot.get` and `agent-snap get`.

| Field | Type | When present |
| --- | --- | --- |
| `id`, `commit`, `reason`, `created_at` | as in the snapshot object | always |
| `source`, `host` | as in the snapshot object | when stored |
| `tree` | string | always |
| `parent` | string | when the snapshot commit has a parent |
| `parent_id` | string | when the parent is a snapshot in the same worktree |
| `changed_files` | string array, at most 1000 entries | always (may be empty) |
| `changed_files_truncated` | boolean | `true` when more than 1000 paths changed |

### Diff result object

Returned by `snapshot.diff` and `agent-snap diff`. FR-14 and section 8.4 of
[`BLINK_SPEC.md`](BLINK_SPEC.md) define every field and rule.

| Field | Type | When present |
| --- | --- | --- |
| `from`, `to` | `{id, commit}` | always |
| `offset` | integer | always |
| `next_offset` | integer, greater than `offset` | when the page does not finish the diff |
| `totals` | `{files, additions, deletions}` over the whole diff | always |
| `files` | array of at most 200 file entries | always (may be empty) |

Each file entry has `status` (`added`, `deleted`, `modified`, `renamed`,
`type_changed`), `path`, `additions`, `deletions`, `patch` (`full`,
`truncated`, `deferred`, `binary`), and `hunks`. It adds `old_path` and
`similarity` for a rename, `old_mode`/`old_oid` unless added,
`new_mode`/`new_oid` unless deleted, `patch_bytes` on some truncated files,
and `lossy: true` when non-UTF-8 bytes were replaced. Each hunk has
`old_start`, `old_lines`, `new_start`, `new_lines`, an optional `section`,
and `text`.

A page lists files from `offset`, default 0. `max_patch_bytes`, default 65536,
bounds the hunk bytes on the page. A diff runs in a scratch bare repository
outside the worktree that reads the repository's objects through
`objects/info/alternates`. Git configuration, attribute files, and replace
refs do not change the result, and the diff writes nothing to the repository.

Mixed versions: a binary without `snapshot.diff` answers `-32601`. So does a
binary without `snapshot.restore_plan`. `SnapClient`, the CLI, and the host
tools expose that method.

A core that carries `restorePlan` needs a binary that answers
`snapshot.restore_plan`. Against an older binary, only `restorePlan` and the
`agent_snap_restore_plan` tool reject. The tool fails with
`SnapRestorePlanUnsupportedError`.
The new `SnapRestorePlanUnsupportedError` export is additive, and
`instanceof SnapRpcError` still matches. `SnapLike` gains a required
`restorePlan` method, so an outside implementation must add it. `-32002`
reaches callers as a plain `SnapRpcError`.

### Restore result object

Returned by `snapshot.restore` and printed by the CLI `restore` command to
standard output. FR-16 and section 8.6 of [`BLINK_SPEC.md`](BLINK_SPEC.md)
define every field and rule.

| Field | Type | When present |
| --- | --- | --- |
| `outcome` | `applied`, `already_applied`, `stopped`, or `unknown` | always |
| `snapshot`, `backup` | `{id, commit, tree}` | always |
| `paths` | string array (1 to 100 entries) | when path-scoped; absent for `--all` |
| `current_tree`, `result_tree` | string (40 or 64 lowercase hex digits) | always |
| `after_tree` | string (40 or 64 lowercase hex digits) | unless the post-write capture failed (`unknown`) |
| `error` | string, Git's status line and first 4096 bytes of stderr | when Git did not exit `0` |
| `totals` | `{planned, at_target, at_current, at_neither, unplanned}` | always |
| `at_target`, `at_current`, `at_neither`, `unplanned` | string arrays (first 100 each) | always (may be empty) |

### Retention report object

Returned by `snapshot.retention_report`. FR-17 and section 8.7 of
[`BLINK_SPEC.md`](BLINK_SPEC.md) define every field and rule.

| Field | Type | When present |
| --- | --- | --- |
| `offset` | integer | always |
| `next_offset` | integer, greater than `offset` | when more namespaces follow the page |
| `totals` | `{namespaces, refs, other}` over the whole report | always |
| `namespaces` | array of at most 100 namespace entries | always (may be empty) |

Each namespace entry has `namespace` (16 lowercase hex digits), `current`,
`refs`, `snapshots`, `broken`, `latest` (`commit`, `not_commit`,
`missing_object`, `symbolic`, `broken`, `missing`), and `digest` (64 lowercase
hex digits). It adds `worktree` when a current worktree maps to the namespace
and the report could read its path. It adds `oldest` and `newest`, each
`{id, created_at}`, when `snapshots` is greater than 0.

A page lists namespaces from `offset`, default 0, in increasing namespace
order. The report covers every namespace in the repository, not only the one
of `cwd`. It reads no commit message and writes nothing. No JSONL method
deletes a ref.

Mixed versions: a binary without `snapshot.retention_report` answers `-32601`.
`SnapClient` calls it. The CLI command `retention-report` reads the same report
from the repository and does not need the method. The host tools call it
through `SnapClient`, so they need a binary that answers it.

### Drop result object

Printed by the CLI `drop` command to standard output. No JSONL method returns
it. FR-18 and section 8.8 of [`BLINK_SPEC.md`](BLINK_SPEC.md) define every field
and rule.

| Field | Type | When present |
| --- | --- | --- |
| `outcome` | `dropped`, `refused`, or `unknown` | always |
| `namespace`, `digest`, `record` | string | always |
| `git_exit` | integer | when Git exited with a status |
| `git_signal` | string, such as `SIGKILL` | when a signal ended Git |
| `totals` | `{listed, unchanged, changed, absent}` | always |
| `left` | array of ref names | when `outcome` is `unknown` and the read after Git found a listed ref |
| `error` | string, Git's standard error cut to 4096 bytes | when Git did not exit `0` |

### Snapshot origin

`source` names what asked for a snapshot and `host` names the integration that
sent the request. Both are optional on `snapshot.create` and must match
`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 64 characters. Origin is reported by
the caller and is never evidence. Callers must not put session, user, machine,
or path identifiers in it.

A snapshot with origin stores it at the end of its commit message:

```text
agent-snap: <reason>

Agent-Snap-Source: <source>
Agent-Snap-Host: <host>
```

Without origin, the message is the 0.1.0 form, `agent-snap: <reason>`. The
exact parse rule, and the rule that refuses a reason which would read back as
origin, are FR-13 in [`BLINK_SPEC.md`](BLINK_SPEC.md).

Invalid input fails with `-32602` and one of these messages:

- `param must be an origin value: source` / `: host`
- `param must not contain a NUL byte or end with an origin paragraph: reason`
- `param must be a string: <key>` for a non-string value, including `null`

Mixed versions:

- A 0.1.0 binary rejects `source` and `host` with `unknown param: <key>`.
  `SnapClient` then retries the create once without them, logs the drop once,
  and refuses to retry a reason containing `\n\nAgent-Snap-`. A plugin
  upgraded ahead of its binary keeps taking snapshots, without origin.
- A 0.1.0 client ignores `source` and `host` in results.
- A 0.1.0 reader shows a newer snapshot's origin lines as part of its reason.
- A 0.1.0 snapshot whose reason ends with `Agent-Snap-` lines reads back with
  an origin and a shorter reason.

## Hidden Git refs

Namespace: `refs/agent-snapshots/`. Callers never construct these paths; only
`internal/snapshot.Store` owns them. Refs are per worktree. Capture, list, get,
and diff never move `HEAD`, write the real index, or write the working tree;
get and diff also write no refs or objects.

`snapshot.create` re-reads and retries when another process moved `latest`,
created it, or deleted it between the create's read and its transaction. After
a deletion the new snapshot's parent is `HEAD`. One create sends at most 32
such transactions, then fails with `-32603`. A held snapshot ref lock fails the
create after 1 s on both ref backends. A Git that does not know
`reftable.lockTimeout` ignores it and waits for its own reftable lock timeout.

The CLI `drop` deletes every ref under one `refs/agent-snapshots/<namespace>/`,
and no ref outside it. No JSONL method deletes a ref. A binary built before
#62 that is creating a snapshot while a drop deletes `latest` fails that one
create with `unable to resolve reference`. The next create starts a new chain
on `HEAD`, and a current binary retries at once.

### Replace refs and `core.worktree`

After 0.1.0, every Git command that Blink runs in a repository reads objects
with replace objects disabled. A repository with `refs/replace/` entries sees
four changes:

- `snapshot.create` records the real `HEAD` and working tree. In 0.1.0, a
  replace ref for `HEAD` could add, remove, or change paths in the recorded
  tree.
- `snapshot.create` reuses the latest snapshot only when its real tree
  matches. In 0.1.0, a replace ref for the latest commit could make it reuse
  a snapshot whose tree differed from the working tree.
- `snapshot.restore_plan` reads the real `HEAD`, so its `current_tree` matches
  what `create` now records. In 0.1.0, it could list an ignored file as a
  `delete`.
- `snapshot.list` reports each snapshot's own reason, origin, and creation
  time. In 0.1.0, it reported those of a replacement commit.

A snapshot that 0.1.0 made under such a replace ref keeps the tree it
recorded. That tree can differ from the working tree of that moment. `get`,
`diff`, and `restore_plan` read its commit and tree as stored, as they did in
0.1.0. The first `create` after the upgrade compares the real trees, so it can
record a new snapshot where 0.1.0 reused one. A repository without replace
refs sees no change.

Blink now takes the Git directory from `cwd` and passes it and the top level
to every later Git command. When `core.worktree` names a directory inside
another repository, 0.1.0 wrote snapshots into that other repository's refs
and recorded its whole tree. Now Blink writes into the repository that `cwd`
finds and records the directory that `core.worktree` names, as `git add -A`
in that repository would. When `core.worktree` names a directory outside any
repository, 0.1.0 failed with `resolve object format`, and now the create
succeeds. Snapshots that 0.1.0 wrote into the other repository stay there.
They use the namespace of that repository's own Git directory, so they appear
in its own timeline.

### A reused worktree name

Git names a linked worktree's directory inside the Git directory after the last
part of the worktree's path, and removing the worktree frees that name. In
0.1.0, a new worktree under a freed name derived the same namespace and
inherited the removed worktree's snapshots. Now a linked worktree's timeline
starts when Git added it (FR-4). In such a worktree:

- `snapshot.list` leaves out the removed worktree's snapshots.
- `snapshot.get`, `snapshot.diff`, and `snapshot.restore_plan` answer `-32001`
  for them.
- `snapshot.create` neither reuses them nor chains onto them. The worktree's
  first snapshot has `HEAD` as its parent.

No ref, namespace, method, field, or error code changes. The older refs stay
until a person drops the namespace, and the retention report counts them. A
0.1.0 binary still lists them, and snapshots from both binaries chain onto each
other. A worktree that never reused a name sees no change.

The start is the modification time of the `commondir` file in the worktree's
Git directory. If that time moves forward, as when a backup is restored without
its file times, or the clock steps back past the worktree's creation, Blink
hides the worktree's snapshots until the time is set back. On a file system
with one-second timestamps, a snapshot taken in the second that the name was
reused stays visible.

## TypeScript client (`@agent-snap/core`)

Public surface:

- `SnapClient` / `SnapClient.fromEnv()` / `SnapClient.defaultBin()`
- `SnapLike` (`create(cwd, reason?, signal?, origin?)`, `list`, `get`, `diff(cwd, from, to, page?, signal?)`, `restorePlan(cwd, id, options?, signal?)`, `retentionReport(cwd, offset?, signal?)`, `close`)
- `SnapOrigin`, `SnapSnapshot`, `SnapSnapshotDetail`, `SnapListResult`, `PingResult`
- `SnapDiff`, `SnapDiffFile`, `SnapDiffHunk`, `SnapDiffSide`, `SnapDiffPage`, `SnapDiffStatus`, `SnapDiffPatch`
- `SnapRestorePlan`, `SnapRestorePlanOptions`
- `SnapClient.restore(confirmation, options?)`, which is not on `SnapLike`, with `RestoreConfirmation`, `SnapRestoreOptions`, `SnapRestoreResult`, `SnapRestoreResultTotals`, and `SnapRestoreOutcome`
- `confirmRestore(client, request, ask, options?)`, the only public function that mints a `RestoreConfirmation`, with `ConfirmRestoreRequest`, `ConfirmRestoreScope`, `ConfirmRestoreAllScope`, `ConfirmRestorePathsScope`, `ConfirmRestoreAsk`, `ConfirmRestoreOptions`, `ConfirmRestoreResult`, `ConfirmRestoreUnsupportedResult`, `ConfirmRestoreBlockedResult`, `ConfirmRestoreTooLargeResult`, `ConfirmRestoreChangedResult`, `ConfirmRestoreDeclinedResult`, and `ConfirmRestoreConfirmedResult` (internal mint/spend and support-check helpers are not exported)
- `SnapRetentionReport`, `SnapRetentionNamespace`, `SnapRetentionStamp`, `SnapRetentionTotals`, `SnapRetentionLatest`
- `SnapRpcError` (JSON-RPC `code` + `message`)
- `SnapRestorePlanUnsupportedError` (extends `SnapRpcError`, code `-32601`)
- `SnapRetentionReportUnsupportedError` (extends `SnapRpcError`, code `-32601`)
- `SnapRestoreUnsupportedError` (the binary predates `serve --restore`, or the platform is Windows; nothing was sent)
- `SnapRestoreIncompleteError` (a `stopped` or `unknown` restore; `result` holds the restore result object, and the message never holds `result.error`)
- `SnapRestoreOutcomeUnknownError` (the restore request was sent and no valid response came back; `cwd` and `backup` name the restore)
- `SnapProtocolError` (malformed child output)
- `formatCreated`, `formatList`, `formatDetail`, `formatDiff`, `formatRestorePlan(plan, lastLine?)`, `formatRetentionReport`: the tool text every host returns, under the FR-11 quoting rule. `lastLine` replaces the restore plan's last line, which otherwise says that the plan changed nothing and that this release cannot apply a restore.
- `quoteName(name)`: applies the FR-11 quoting rule used by host tool text, confirmation prompts, and Pi restore notifications.
- `createCoalescedScheduler(delayMs)` / `CoalescedScheduler`: keyed trailing-edge debouncer with `trigger`, `cancel`, `pause`, `resume`, `flush`, and `dispose`. Nested `pause()`/`resume()` calls are reference-counted (clamped at 0), hold pending, queued, and new triggers until the outermost `resume()` schedules one coalesced run per held key, resolve `pause()` once already-started runs settle, and `flush()` still drains held triggers immediately.
- `diffPage(offset, maxPatchBytes)` and `restorePlanOptions(paths, offset, currentTree)`: build a `SnapDiffPage` and a `SnapRestorePlanOptions` from tool arguments that may be `undefined`, with only the options the caller set.

`AGENT_SNAP_BIN` overrides the executable. Default timeout is **30 seconds**.
`AbortSignal` and timeout start process-tree teardown immediately. Every
success and error payload is runtime-validated before it reaches a host.

`restore` is the exception to the teardown rule. An abort or a timeout tears
its process down only before the `snapshot.restore` request is sent. After
that it sends one `SIGTERM` to the core's group and waits without a time limit
for the answer, because the only way to end the wait early is to tear a write.
A per-call `timeoutMs` replaces the default. `close()` starts no teardown of a
restore whose request was sent. It waits about 6 seconds for that restore to
settle, and then rejects with an error that names the restore's `cwd` and how
to stop the write by hand. `restore` needs a binary that accepts
`serve --restore`, and it refuses on Windows.

`confirmRestore` checks machine and worktree restore support through a
package-internal `serve --restore` `ping`, plans up to five pages (1,000
entries), records and verifies the safety backup, prompts with a fresh
six-lowercase-hex-digit code from `node:crypto`, and mints a single-use
`RestoreConfirmation` only when the typed answer matches that code. One shared
`timeoutMs` deadline covers every request up to `ask` and stops before `ask`;
`AbortSignal` still applies before and after `ask`. It calls load-time copies
of `SnapClient.prototype.{restorePlan,create,get}` over `#`-private transport
methods, so non-`SnapClient` values fail with `TypeError` and subclass or
own-property overrides cannot forge a plan or backup. The exports are additive.

`retentionReport` needs a binary that answers `snapshot.retention_report`.
Against an older binary, only `retentionReport` and the
`agent_snap_retention_report` tool fail, with
`SnapRetentionReportUnsupportedError`. Every host lets that error reach the
person, and its message says to upgrade `agent-snap`. The export is additive, and `SnapLike`
gains a required `retentionReport` method, so an outside implementation must
add it.

Hosts depend on `SnapLike` only. They do not spawn `agent-snap` themselves
and do not invoke Git.

The text exports are additive. Pi, OpenCode, Claude Code, and Antigravity
build their tool text with them. Pi and OpenCode pin `@agent-snap/core` to
their own version, and Claude Code and Antigravity bundle it, so the hosts
of one release print the same text.

## OpenCode plugin (`@agent-snap/opencode`)

Supports OpenCode 1.x (`@opencode-ai/plugin` >= 1.18.18) and 2.x
(`@opencode/plugin` >= 2.2.5). Install in `opencode.json(c)`:
`{ "plugins": ["@agent-snap/opencode"] }` on 2.x,
`{ "plugin": ["@agent-snap/opencode"] }` on 1.x.

The package entry (also exported as `./server`) has one default export,
`{ id: "@agent-snap/opencode", server, setup }`. OpenCode 1.x calls `server`
and 2.x calls `setup`; each host imports only its own adapter. The 1.x
adapter loads `@opencode-ai/plugin`, whose `effect` dependency the 2.x
runtime refuses to load from a plugin's `node_modules`, so 2.x never imports
it. On 2.x, tools that omit `cwd` use the calling session's directory, and
the plugin's cleanup ends its event subscription before the shutdown barrier.

OpenCode runs the plugin on its bundled Bun. On Linux and macOS the client
starts its teardown supervisor through the host executable
(`process.execPath`) with `BUN_BE_BUN=1`, which a compiled Bun host honors
from Bun 1.2.16. Against an older host the supervisor fails to start and every
request fails closed.

| Hook / tool | Behaviour |
| --- | --- |
| `session.created` | Baseline snapshot. Failures are logged, not thrown. |
| `session.idle` | Coalesced snapshot, 1.5 s window. |
| `session.busy` | Cancels pending idle work. |
| `session.deleted` | Cancels that session's work. |
| `agent_snap_create(reason?, cwd?)` | Manual create. |
| Origin | Host `opencode`; source `session-start`, `session-idle`, or `tool`. |
| `agent_snap_list(cwd?, limit?)` | Manual list. |
| `agent_snap_get(id, cwd?)` | Describe one snapshot. Read-only. |
| `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)` | One page of the diff between two snapshots, as Git evidence text. Read-only. |
| `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)` | One page of the restore plan for a snapshot, as Git evidence text. Read-only. Needs a binary that answers `snapshot.restore_plan`. Applies nothing. |
| `agent_snap_retention_report(offset?, cwd?)` | One page of the retention report, as Git evidence text. Read-only. Needs a binary that answers `snapshot.retention_report`. Ends with a line for the person and registers no tool that deletes. |
| Skills | Ships `agent-snap`, `agent-snap-review`, and `agent-snap-restore-plan` under `skills/`. OpenCode 1.x receives `skills/` via the `config` hook (`config.skills.paths`); OpenCode 2.x registers them via `host.skill.transform`. |

## Pi extension (`@agent-snap/pi`)

Requires Pi Coding Agent `>= 0.84.0 < 2.0.0` and Node `>= 22.19`. The unit tests load the extension through Pi 1.4's own loader; pack-check loads the
packed tarball through Pi 0.84.1, the floor of the range. Manifest keys:
`pi.extensions` and `pi.skills`.

| Hook / tool / command | Behaviour |
| --- | --- |
| `session_start` | Awaited baseline (`session-start`). Failure is logged, not propagated. |
| `agent_settled` | Coalesced snapshot, 1.5 s window. |
| `session_shutdown` | Flush pending snapshots, dispose the scheduler, await baselines, and close both the `SnapLike` client and the separate restore `SnapClient`. |
| `agent_snap_create` / `agent_snap_list` / `agent_snap_get` / `agent_snap_diff` | Tools. |
| `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)` | Tool. One page of the restore plan, as Git evidence text. Read-only. Needs a binary that answers `snapshot.restore_plan`. Ends with the `/agent-snap-restore` command line (with `--all`, inline shell-safe paths, or the fallback wording for non-shell-safe paths). |
| `agent_snap_retention_report(offset?, cwd?)` | Tool. One page of the retention report, as Git evidence text. Read-only. Needs a binary that answers `snapshot.retention_report`. Ends with a line for the person. Pi has no command for it and no tool or command that deletes. |
| `agent-snap-create` / `agent-snap-list` / `agent-snap-get <id>` / `agent-snap-diff <from> <to>` | Commands. |
| `agent-snap-restore <id> --all` / `agent-snap-restore <id> <path>...` | Confirmed restore command (FR-16). Runs only when `ctx.mode === "tui"` and `ctx.hasUI === true` while `ctx.isIdle()` is true. Pauses automatic snapshots until it ends, confirms via `confirmRestore` and applies via a separate `SnapClient` instance (10-minute timeout on both), quotes paths and any `result.error` in user notifications, and never logs `result.error`. Paths with spaces or tabs are not accepted here. |
| Origin | Host `pi`; source `session-start`, `agent-settled`, `tool`, `command`, or `restore-backup`. |
| Skills | Ships `agent-snap`, `agent-snap-review`, and `agent-snap-restore-plan` under `skills/`, declared in `pi.skills`. |

The packaged extension must expose `package.json` and `dist/` at the extension
directory root. Pi does not recurse into wrapper `node_modules`.

## Claude Code plugin (`@agent-snap/claude-code`)

Needs `node` 22.19 or later on `PATH`. The plugin and its MCP server are both
named `agent-snap`, so Claude Code names each tool
`mcp__plugin_agent-snap_agent-snap__<tool>`. The repository's
`.claude-plugin/marketplace.json` lists the plugin as `agent-snap`, sourced
from the npm package. The package is one bundle, `dist/main.js`, with
`@agent-snap/core` inside and no runtime npm dependencies.

| Hook / tool | Behaviour |
| --- | --- |
| `SessionStart` | Baseline (`session-start`) for every source except `compact`. Claude Code waits for it. Failure goes to stderr, and the hook exits 0. |
| `Stop` | Synchronous `agent-stop` snapshot, once per finished turn. Failure goes to stderr, and the hook exits 0. |
| `agent_snap_create(reason?, cwd?)` / `agent_snap_list(cwd?, limit?)` / `agent_snap_get(id, cwd?)` / `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)` | MCP tools, with the text of the other hosts. |
| `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)` | MCP tool. One page of the restore plan, as Git evidence text. Read-only. Needs a binary that answers `snapshot.restore_plan`. Applies nothing. |
| `agent_snap_retention_report(offset?, cwd?)` | MCP tool. One page of the retention report, as Git evidence text. Read-only. Needs a binary that answers `snapshot.retention_report`. Ends with a line for the person. No tool deletes. |
| Arguments | The server checks each call against its tool's input schema and answers a call outside it with a tool error. |
| Origin | Host `claude-code`; source `session-start`, `agent-stop`, or `tool`. |
| Skills | Ships `agent-snap`, `agent-snap-review`, and `agent-snap-restore-plan` under `skills/` in the plugin root. |

## Antigravity plugin (`@agent-snap/agy`)

Targets Antigravity across the `agy` CLI, Antigravity IDE, and the Antigravity
App. Needs `node` 22.19 or later on `PATH` (including the non-interactive or GUI
`PATH` used by Antigravity IDE and the Antigravity App). The plugin
(`plugin.json`, which declares `displayName`, `assets/logo.svg`, and
`suggestedPrompts`) and its MCP server (`mcp_config.json`) are both named
`agent-snap`. `.antigravity-plugin/marketplace.json` at the repository root
registers `agent-snap` for Antigravity marketplace installation using the
`agent-snap-agy_<version>.zip` release archive. The package is one bundle,
`dist/main.js`, with `@agent-snap/core` inside and no runtime npm dependencies.

| Hook / tool | Behaviour |
| --- | --- |
| `SessionStart` | Baseline (`session-start`). Resolves `cwd` with fallback to `workspacePaths[0]`, logs to stderr, prints `{}` on stdout, and exits 0. |
| `Stop` | Synchronous `agent-stop` snapshot, once per finished turn. Logs to stderr, prints `{"decision":"allow"}` on stdout, and exits 0. |
| `agent_snap_create(reason?, cwd?)` / `agent_snap_list(cwd?, limit?)` / `agent_snap_get(id, cwd?)` / `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)` | MCP tools, with the text of the other hosts. Default `cwd` comes from MCP `roots/list` when the client advertises `capabilities.roots`, falling back to `process.cwd()`. |
| `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)` | MCP tool. One page of the restore plan, as Git evidence text. Read-only. Needs a binary that answers `snapshot.restore_plan`. Applies nothing. |
| `agent_snap_retention_report(offset?, cwd?)` | MCP tool. One page of the retention report, as Git evidence text. Read-only. Needs a binary that answers `snapshot.retention_report`. Ends with a line for the person. No tool deletes. |
| Arguments | The server checks each call against its tool's input schema and answers a call outside it with a tool error. |
| Origin | Host `agy`; source `session-start`, `agent-stop`, or `tool`. |
| Skills | Ships `agent-snap`, `agent-snap-review`, and `agent-snap-restore-plan` under `skills/` in the plugin root. |

## Compatibility promises

Under the policy in [NAMESPACE.md](NAMESPACE.md):

- Method names, error codes, and snapshot field names stay as shipped.
- `refs/agent-snapshots/` stays the only snapshot namespace.
- Adding a method or optional result field is allowed only after spec → store
  → protocol → client validation → CLI → hosts.
- Removing or renaming any frozen name is not allowed in a patch or minor
  release without a documented dual-read/dual-write period.

See [RELEASE.md](RELEASE.md) for the platform matrix and publication steps.
