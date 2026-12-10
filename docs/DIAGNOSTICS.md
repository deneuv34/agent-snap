# Operational diagnostics

Use this when a snapshot operation or client teardown fails. Collect enough to
see *which* operation failed. Do **not** log working-tree file contents, diffs,
secrets, or full file listings.

## What is safe to record

- Operation (`create`, `list`, `diff`, `restore-plan`, `restore`, `retention-report`, `drop`, `ping`, `serve --restore`, `close`, teardown)
- JSON-RPC error code and the error message returned by the core
- Repository *existence* / "not a git repository", never file bodies
- Snapshot id, commit id, reason string, `reused`, origin `source` and `host`
- A retention report's namespaces, counts, digests, and worktree paths
- A drop's result and record: ref names, object IDs, counts, and Git's status and message
- Process id, process-group id, `taskkill` exit status, timeout duration
- Host event name (`session.created`, `agent_settled`, …)
- Binary path (`AGENT_SNAP_BIN`) and protocol version

## What must not be recorded

- File contents, patches, `snapshot.diff` hunks, or `git show` / `git diff` output
- Secrets, tokens, `.env` values, or credential helpers
- Entire `git status --porcelain` dumps in shared logs (path names in a
  short error are acceptable; do not attach the tree)
- Scratch-index file bodies

The Go store wraps Git failures as `git <args>: <error>: <stderr>`. Treat
that stderr as a Git *status* string (paths, ref names). Do not add the
blob or working-tree payload to host logs. A Git built with GNU gettext
prints its own messages in English whatever the locale, because the store
runs Git with `LANGUAGE=C`. The stderr also holds what a clean or process
filter printed, in the filter's own language. The store reads every value
from Git's standard output and discards what a filter prints during a
command that succeeds. The store keeps the last 8 KiB of a failed command's
stderr, because Git prints its own message after any filter output. When
the stderr was longer, it starts with
`[<n> earlier bytes of standard error omitted]`.

## Snapshot failures

| Symptom | Likely cause | What to check |
| --- | --- | --- |
| `find git repository` | `cwd` is not inside a Git work tree | `cwd`, that Git is on `PATH` |
| `no scratch directory found outside repository` | `TMPDIR` / temp dir resolves inside the repo | Point temp at a directory *outside* the worktree. Capture and diff refuse to write scratch files inside the repo. |
| `snapshot ref … is a symbolic ref; refusing to update it` / `refusing to read it` | A hidden ref is a symlink into another ref | Do not retarget `refs/agent-snapshots/*`. Inspect the ref name only. |
| `snapshot ref … points at a …, not a commit` / `does not match its id` / `has more than one parent` / `which agent-snap did not write` | An item ref was edited by hand or repointed at a commit agent-snap did not create | Lookup refuses tampered item refs. Delete the bad ref with `git update-ref -d`; do not repoint it. A create never reuses a refused or deleted item ref. When that ref was the one `latest` names, the next create of an unchanged tree records a new snapshot of the same tree. |
| `snapshot ref not found` on every create of an unchanged tree | A binary built before this fix, such as 0.1.0, and the item ref that `latest` names was deleted | Upgrade the binary. The next create then records a new snapshot. Changing any file has the same effect on an older binary. |
| `update refs: latest changed under each of 32 transactions of one create: …` | Another process moved, created, or deleted `latest` between the create's read and each of 32 transactions. A create retries those three refusals up to 32 times, so this means 32 changes during one create, or a fault | Check for a loop that writes `refs/agent-snapshots/` by hand, then run the create again. |
| `update refs` with `unable to resolve reference '<latest>': reference broken` | `latest` holds no object ID. The create does not retry it | Check that no Git process runs. Then run `rm "$(cd "$(git rev-parse --git-common-dir)" && pwd -P)/<latest>"`, and run the create again. Git has no command that deletes such a ref. |
| `update refs: … cannot lock ref '<ref>': unable to create directory for <path>` | Git could not create the snapshot ref's directory in 5 attempts. Blink retries a directory that a concurrent `git pack-refs --prune` removed, so a failure after 5 attempts points to a permission problem or a full disk | Check that the user who runs `agent-snap` can write `refs/agent-snapshots/` and its parents under the directory that `git rev-parse --git-common-dir` prints. Do not delete or rename a ref directory. |
| `snapshot ref lock refs/agent-snapshots/<namespace>/latest.lock in the Git directory stayed held for 1s` (or an `items/<id>.lock`) | A Git process died inside its ref transaction and left the lock, or another process held it for over a second. A namespace drop or another create can hold it, and the next create can then succeed. On reftable, the failure reads `update refs: … cannot lock references` | Run the create again. If it fails again, check that no `agent-snap` or `git` process runs for this repository. Then remove that one file, under the directory that `git rev-parse --git-common-dir` prints. Remove no other file. Blink never removes the lock itself. |
| `list configured hooks: hook name "<name>" contains '=', so it cannot be disabled on the Git command line` | The configuration defines a hook through `hook.<name>.command` or `hook.<name>.event` whose name contains `=`. Blink turns off every configured hook during a create or a restore plan with `-c hook.<name>.enabled=false`, and Git cannot parse such a name there. | Run `git config --show-origin --get-regexp '^hook\.'` and rename that hook. The repository is unchanged. |
| `git …` with object-format / git-dir errors | Broken Git dir or unsupported repo | Confirm SHA-1 or SHA-256 repo; inherited `GIT_*` must not redirect the repo. |
| `create evidence repository: …` | Git could not create the private bare repository that `snapshot.diff` runs in | The temp directory outside the worktree is writable, and Git is 2.30 or newer. The repository is unchanged. |
| `object directory … cannot be written to an alternates file` | The repository's object directory path contains a line break | Move the repository to a path without line breaks. |
| `git diff-tree: …` naming a bad or missing object | A snapshot tree names an object the repository no longer has, for example in a partial clone | Diff never fetches. Check the object with `GIT_NO_LAZY_FETCH=1 git cat-file -e <oid>`. |
| `diff summary …`, `diff patch …`, `diff hunk …`, `malformed raw diff record`, `malformed numstat record`, or `… but numstat reports …` | Git's diff output failed the integrity check | Record the Git version and the message. Do not attach the patch. |
| `git for-each-ref …: standard error is longer than 4194304 bytes` from `snapshot.retention_report` | Git printed more than about 40,000 warnings about refs under `refs/agent-snapshots/` that it cannot read. The report fails, because it never counts from a cut text. | Run `git for-each-ref refs/agent-snapshots/ 2>&1 >/dev/null \| head` to see which refs. Each one's file holds no object ID, or Git rejects its name. The report changed nothing. |
| `git for-each-ref …: unexpected standard error …` from `snapshot.retention_report` | Git printed a line that is neither of the two broken-ref warnings for a ref under `refs/agent-snapshots/`. A Git that words those warnings differently fails here. | Record the Git version and the message. The report changed nothing. |
| JSON-RPC `-32602` | Unknown key in `params`, a request key other than `id`, `method`, and `params` (`unknown request key: <key>`), missing `cwd`, bad `limit`, malformed snapshot `id`, `from`, or `to`, `offset` outside 0 through 2147483647, bad restore plan `paths` or `current_tree`, `offset` above 0 without `current_tree`, `max_patch_bytes` outside 1024 through 1048576, invalid `source`/`host`, a reason with a NUL byte or ending in `Agent-Snap-` lines | Fix the request. The server does not coerce types. |
| Log: `agent-snap binary does not accept snapshot origin; creating snapshots without source and host` | The binary is 0.1.0 and the plugin is newer | Snapshots still work. Upgrade the binary to record origin. |
| `agent-snap binary does not accept snapshot origin; refusing to send it a reason that ends like an origin paragraph` | 0.1.0 binary, and a reason containing `\n\nAgent-Snap-` | Upgrade the binary, or use a different reason. |
| JSON-RPC `-32001` | The `snapshot.get` or `snapshot.restore_plan` id, or either `snapshot.diff` side, does not exist in this worktree. Diff checks `from` first. | Take ids from `snapshot.list` for the same `cwd`. Ids from another worktree do not resolve. |
| JSON-RPC `-32002` | A `snapshot.restore_plan` request carried a `current_tree` that the working tree no longer captures to | The working tree changed between pages. Request the first page again without `current_tree` and use the new value. The method only plans and changes nothing. |
| JSON-RPC `-32002` from `snapshot.restore`: `working tree changed since the plan`, `a planned file changed during the restore`, or `repository configuration changed during the restore` | The working tree, a planned file's recorded time, or the repository configuration moved between the plan and the write | Nothing was written. Plan again, record a new backup, and ask the person again. |
| JSON-RPC `-32003` `restore plan is not applicable` from `snapshot.restore` | The plan that the core recomputed has a blocker, for example an ignored file that appeared at a path the restore would create, a nested repository, or a skip-worktree path | Nothing was written. Run `restore-plan` for the same snapshot and scope, read its blockers, and change the repository state or the scope before the next attempt. |
| JSON-RPC `-32004` `backup does not match current_tree` or `restore plan does not match result_tree` from `snapshot.restore` | The request mixes values from different plans or backups. A whole-tree `result_tree` that is not the snapshot's tree, or a scoped one sent without its `paths`, gives the second message. | Nothing was written. Plan again with the same snapshot and scope, record a backup, and send the five values of that one plan together. |
| JSON-RPC `-32005` `another restore is running in this worktree: <holder>` from `snapshot.restore` | Another process holds the worktree's restore lock. `<holder>` is `core <pid>`, `write <pgid>`, `check <pgid>`, or `unknown`. | Nothing was written. Wait until that restore ends, then plan again. The holder line is a hint for a person, and no code acts on it. Never delete the lock file, `<git dir>/agent-snap-restore.lock`. Deleting it while a restore holds the lock lets a second restore start. |
| JSON-RPC `-32603` `restore cancelled before the write` from `snapshot.restore` | `SIGINT`, `SIGTERM`, or the end of standard input cancelled the request before the write started | Nothing was written. Send the restore again if the person still wants it. |
| JSON-RPC `-32603` `restore is not supported on Windows yet` or `restore is not supported on <os>` | The core refuses to restore on this system | Restore on macOS or Linux. The same text shows in the `restore` field of the `ping` from `serve --restore`. |
| JSON-RPC `-32603` `restore needs git 2.30 or later` | `git version` reports an older Git | Upgrade Git. The same text shows in the `restore` field of `ping`. |
| JSON-RPC `-32603` `restore needs the git directory and the restored files on one file system` | A planned path sits on another device than the Git directory's lock file | Nothing was written. Keep the Git directory and the worktree on one file system, or restore a scope that stays on one. |
| JSON-RPC `-32603` `restore needs a file system that records change times` | After the core set the lock file's modification time back, its change time did not move, as on FAT32 and exFAT | Nothing was written. Move the repository to a file system that records change times. The same text shows in the `restore` field of `ping` with a `cwd`. |
| JSON-RPC `-32603` beginning `open restore lock:` or `restore lock … is not a regular file with one link`, or the `restore` field of `ping` with the same text | `<git dir>/agent-snap-restore.lock` is a symbolic link, a hard link, or another file that is not a regular file with one link | Nothing was written. The core never writes through such a file, and refuses every restore until it is a regular file with one link. Decide who put it there before anyone moves it, and never move it while a restore may be running. |
| `ping` from `serve --restore` has a `restore` that is not `supported` | The message names why this binary cannot restore, on this machine and, with `cwd`, in this worktree | Act on the message, as in the rows above. The ping writes no lock line and takes no lock. |
| `agent-snap: command "serve" takes no arguments or exactly --restore` | `serve` got another argument list, such as `-restore`, `--restore=1`, or `--restore x` | Run `agent-snap serve` or `agent-snap serve --restore`. The binary fails before it reads input. |
| JSON-RPC `-32601` | Unknown method, or `snapshot.diff`, `snapshot.restore_plan`, or `snapshot.retention_report` sent to a binary that predates it, or `snapshot.restore` sent to `serve` | Only `ping`, `snapshot.create`, `snapshot.list`, `snapshot.get`, `snapshot.diff`, `snapshot.restore_plan`, `snapshot.retention_report` exist on `serve`. No method deletes a ref. `agent-snap serve --restore` alone dispatches `snapshot.restore`, and it answers every method but `ping` and `snapshot.restore` with `-32601`. Upgrade the binary if the diff tool gets `-32601`. `SnapClient`, the CLI, and `agent_snap_restore_plan` call `snapshot.restore_plan`. |
| `SnapProtocolError` | Child wrote a non-conforming line | Treat as a transport bug. Discard the payload; do not forward it to the host. |
| `SnapProtocolError` beginning `snapshot.restore_plan result` | The binary and the client disagree about the restore plan | Report it as a bug with the Git and `agent-snap` versions. Do not attach the plan. |
| `SnapProtocolError` beginning `snapshot.retention_report result` | The binary and the client disagree about the retention report | Report it as a bug with the Git and `agent-snap` versions. |
| `SnapProtocolError` ending `has a malformed id`, `has a malformed parent_id`, `has a malformed from.id`, `has a malformed to.id`, `has a malformed snapshot.id`, `has a malformed oldest.id`, or `has a malformed newest.id` | The binary returned a snapshot id that does not match the FR-12 format. An older binary can list a planted or corrupt item ref's name, or a Git warning about it, as an id. | Upgrade the binary. Inspect `git for-each-ref refs/agent-snapshots` for the bad ref name. |
| `SnapRestorePlanUnsupportedError` | `restorePlan`, or the `agent_snap_restore_plan` tool, got `-32601` from a binary that predates `snapshot.restore_plan` | Upgrade the binary or set `AGENT_SNAP_BIN`. |
| `SnapRetentionReportUnsupportedError` | `retentionReport`, or the `agent_snap_retention_report` tool, got `-32601` from a binary that predates `snapshot.retention_report`. The tool shows the error message, which says to upgrade `agent-snap`. | Upgrade the binary or set `AGENT_SNAP_BIN`. |
| `SnapRestoreUnsupportedError` | `SnapClient.restore` started `agent-snap serve --restore` and the process exited before it answered `ping`, as a binary that predates the entry does. On Windows the client refuses with `restore is not supported on Windows yet` before it starts a process. | Nothing was sent or written, and the confirmation is spent. Upgrade the binary or set `AGENT_SNAP_BIN`, then confirm again. |
| `SnapRestoreIncompleteError` | The write ran and the restore ended `stopped` or `unknown`. `result` is the restore result object, and its lists say where each path stands. | Read `result`, never the message alone. Plan again toward the snapshot to finish the move, or restore the backup that the message names to go back. Do not log `result.error`, which can hold file content. |
| `SnapRestoreOutcomeUnknownError` | The restore request was sent, and the process exited without a response, sent a line that is not a valid response, or sent a result that breaks section 8.6 | A write may still be running in the `cwd` the error names. Wait until a restore there no longer refuses with `-32005`, then run `restore-plan` toward the snapshot to see what is left. The backup the error names holds the tree from before the restore. |
| `close()` rejects with `a restore in "<cwd>" is still running, and close() did not stop its write` | A restore whose request was sent had not settled about 6 seconds after `close()` started, usually because a filter hangs. `close()` signals nothing in that case. | Wait for the restore's own promise. To stop the write by hand, work in that worktree from another terminal. `cat "$(git rev-parse --git-path agent-snap-restore.lock)"` prints the lock line. Act only on a `write <pgid>` or `check <pgid>` line. `pgrep -l -g <pgid>` must show `git`. `kill -TERM -<pgid>` then stops it, and the working tree is left part way. Never delete the lock file. |
| `agent_snap_restore_plan` fails with `-32002` | The working tree changed since the page's `current_tree` | Call the tool again from offset 0 without `current_tree`, then use the new `current_tree` for later pages. The tool only plans and changes nothing. |
| `agent_snap_restore_plan` fails with `-32602` and `missing required param: current_tree` | The call set `offset` above 0 without `current_tree` | Pass the `current_tree` that the first page named, or start again from offset 0. |
| `agent-snap: working tree changed since the plan` from `restore-plan` | `--current-tree` no longer matches what the working tree captures to | Run `restore-plan` again without `--current-tree` and use the new `current_tree` for later pages. The command only plans and changes nothing. |
| `agent-snap: invalid --path: …` or `--offset above 0 requires --current-tree` from `restore-plan` | The flags break the FR-15 scope or paging rules | Fix the flags. The command rejects them before it resolves the repository. |
| `agent-snap: unknown flag …` or `invalid value for --offset` from `retention-report` | The flags break the FR-17 paging rules | Fix the flags. The command takes only `--cwd` and `--offset`, and it rejects them before it resolves the repository. It only reads and changes nothing. |

A failed create must not leave an unobserved checkpoint. If the client
timed out or aborted, assume teardown started and do not trust a late
stdout snapshot.

## CLI restore

`agent-snap restore <id> [--cwd <dir>] (--all | --path <path>...)` applies one
snapshot to working-tree files in its own process after a person types a fresh
6-hex-digit code from `crypto/rand` printed on the controlling terminal (FR-16).
It never writes `HEAD`, the real index, or normal refs, and it never starts
`serve --restore`.

Exit status: `0` `applied` or `already_applied`, `1` error before any write, `3`
`stopped` or `unknown`, `4` refusal that wrote nothing. The CLI never exits `2`
on purpose; any status other than `0`, `1`, `3`, and `4` (including Go's `2` on
a panic or a signal termination) means the outcome is unknown.

**Stopping a hung write or post-write check by hand.** Pressing `Ctrl-C` during
step 10 or step 11 does not stop Git; the CLI prints the `kill -TERM -<pgid>`
command for the active Git process group and keeps waiting. To stop a hung
filter from another terminal, run in that worktree:

1. `cat "$(git rev-parse --git-path agent-snap-restore.lock)"` prints the lock
   line. An empty or absent file means no restore holds the lock. Act only on a
   `write <pgid>` or `check <pgid>` line, never on `core <pid>`.
2. `pgrep -l -g <pgid>` lists the processes in that group. Stop the group only
   when the list shows `git` and its filters.
3. `kill -TERM -<pgid>` stops it. Stopping a `write` leaves the working tree
   part way (`stopped`, exit `3`); stopping a `check` writes nothing and leaves
   the outcome `unknown` (exit `3`). **Never delete the lock file.**

| Symptom | Likely cause | What to check |
| --- | --- | --- |
| `a restore needs a terminal as standard input, standard output, and standard error` (exit `4`) | Standard input, output, or error is not the controlling terminal, as when an agent's shell tool runs the command | Run `agent-snap restore` from your own terminal. Nothing was written, and no backup was created. |
| `restore plan is not applicable` (exit `4`) | The plan has repository blockers, unmatched scope paths, or blocked entries | Run the printed `agent-snap restore-plan` command, resolve the blockers or narrow `--path`, and run `restore` again. Nothing was written, and no backup was created. |
| `restore plan is too large to review in the prompt` (exit `4`) | The first 5 pages (1,000 entries) did not contain all unstaged or untracked entries | Narrow the scope with `--path` or inspect the full plan with `agent-snap restore-plan`. Nothing was written, and no backup was created. |
| `working tree changed since the plan` / `a planned file changed during the restore` / `repository configuration changed during the restore` (exit `4`) | The working tree or repository config changed between planning, backup, prompt, and write | Run `agent-snap restore` again to re-plan. Nothing was written; any backup already created stays in the timeline. |
| `another restore is running in this worktree: <holder>` (exit `4`) | Another restore holds `<git dir>/agent-snap-restore.lock` | Wait for it to finish, or follow the stop recipe above if a filter is hung. Never delete the lock file. Nothing was written. |
| `Restore declined` or `restore cancelled before the write` (exit `4`) | The typed line did not match the printed random code (including typing the backup ID's last 6 hex digits), input ended, or `SIGINT`/`SIGTERM` arrived before step 10 | Run `agent-snap restore` again if you still want to apply it. Nothing was written; the safety backup stays in the timeline. |
| Outcome `stopped` (exit `3`) | Git failed or was stopped after the write started; files may have changed | Never assume nothing was written. Use the safety backup ID and the two printed next steps: run `agent-snap restore-plan` toward the snapshot to see what is left and finish the move, or run `agent-snap restore <backup>` with the same scope to go back (which records its own backup first). Do not log `error` in shared logs. |
| Outcome `unknown` (exit `3`) | Git exited `0` with a post-write capture differing from `result_tree` (for example, a line-ending rule after `HEAD` moved since the snapshot), Git failed while the capture matched `result_tree`, or the step-11 capture failed | Check the two printed next steps (`restore-plan` toward the snapshot, or `restore` of the backup with the same scope). When `HEAD` moved from CRLF to LF under `core.autocrlf=true`, the snapshot's bytes are on disk even though the re-capture differs. |
| `open restore lock:` / `restore lock … is not a regular file with one link` / `restore needs a file system that records change times` / `restore needs git 2.30 or later` / `restore is not supported on Windows yet` (exit `1`) | Machine or worktree support check failed before planning | Inspect the lock path or move to a supported OS/Git/filesystem. No plan and no backup were created. |

## Namespace drop

`agent-snap drop <namespace> --digest <digest>` deletes every ref of one
snapshot namespace after a person types the code that the prompt printed on
the terminal (FR-18). Run every command below in a worktree of the repository.
A drop's record, `<user cache directory>/agent-snap/drops/<time>-<namespace>.txt`,
lists every ref the drop deleted with its object ID. It holds no file content.

Exit status: `0` dropped, `1` failed before Git started, `4` nothing was
deleted, `3` refs may be gone. Each exit-`4` refusal before Git ends with
`Nothing was deleted.` Any other status, a death by signal included,
also means that refs may be gone.

**Check that no Git process runs.** Run `lsof -a -d cwd -c git -c agent-snap`
and compare the last column with the paths that `git worktree list` prints. A
line whose path is one of them, or inside one, is a live process in this
repository. Close OpenCode and Pi sessions in the repository first. The check
is a heuristic. It misses a Git process whose working directory is a separate
Git directory, such as one made with `--separate-git-dir` or a submodule's
`.git/modules/...`, and a tool that is not named `git`, such as one built on
libgit2.

| Symptom | Likely cause | What to check |
| --- | --- | --- |
| `a drop needs a terminal as standard input, standard output, and standard error` (exit `4`) | Standard input, output, or error is not the controlling terminal, as when an agent's shell tool runs the command | Run `agent-snap drop` from your own terminal. Nothing was deleted. |
| `drop declined` (exit `4`) | The line did not match the code, input ended, or a stop signal arrived before Git started | Run the command again and type the code it prints. Nothing was deleted. |
| `namespace changed since the report` (exit `4`) | A create or another change moved the namespace after the report | Run `agent-snap retention-report` again, and drop with its new digest. Nothing was deleted. |
| `a restore is running in the worktree` (exit `4`) | A restore holds the restore lock of the worktree that maps to the namespace | Wait for the restore to end, then run the report again. Nothing was deleted. |
| `snapshot namespace not found` (exit `1`) | The namespace holds no ref | Take the namespace from `agent-snap retention-report`. Nothing was deleted. |
| `namespace holds a ref that Git cannot read: <ref>` (exit `1`) | The ref's file holds no object ID, or Git rejects its name. No Git command deletes such a ref. On Git 2.30, a symbolic `latest` whose target does not exist reads this way too | Check that no Git process runs. Then run `rm "$(cd "$(git rev-parse --git-common-dir)" && pwd -P)/<ref>"`, and run the report again. Nothing was deleted. |
| `git gc` fails with `fatal: bad object refs/agent-snapshots/...` | A ref under `refs/agent-snapshots/` holds no object ID, or Git rejects its name | Run the report. The namespace that shows `broken` above 0 holds it, and a drop of that namespace names the ref. Remove it as the row above says, and run `git gc` again. |
| `namespace holds more than 10001 refs` (exit `4`) | The drop refuses a transaction larger than any measured one | The message prints two commands that have none of the drop's checks. Keep the file they write outside every worktree, as the record. Never leave out `--no-deref`. Nothing was deleted. |
| `drop needs git 2.30 or later` (exit `1`) | `git version` is older than 2.30 | Upgrade Git. Nothing was deleted. |
| Outcome `refused` (exit `4`) | Git refused the transaction, and nothing was deleted. `error` holds Git's message | A `but expected` or `reference already exists` on `latest` means that a create ran. Run the report again. When the result has `git_signal`, Git died and may have left lock files, so follow the row for files left after a killed drop. In one rare case, a kill of Git during its commit and a create right after it, a `refused` drop deleted `latest`, and the record still names it. |
| Outcome `unknown` (exit `3`) | Refs may be gone. Git did not exit `0` and a listed ref is absent, or the read after Git failed | Run the report to see what is left, and keep the record. `left` lists the listed refs that the read after Git found. |
| `Unable to create '<path>.lock': File exists`, `unable to create file <path>/packed-refs.new: File exists`, or, on reftable, `cannot lock references` after a killed drop | Git died while it held its locks | Check that no Git process runs. Then run `C="$(cd "$(git rev-parse --git-common-dir)" && pwd -P)" && find "$C/refs/agent-snapshots/<namespace>" -name '*.lock' -type f -delete; rm -f "$C/packed-refs.lock" "$C/packed-refs.new" "$C/reftable/tables.list.lock"`, and run the report again. Never run it while a Git process runs. |
| Recovery after a drop | The record lists each dropped ref with its object ID | Run the loop below on the record. Each ref comes back while its object exists. `latest` comes back only when no create has written a new one. A plain `git gc` can remove the objects at once when their pack is older than `gc.pruneExpire`. |
| A dangling symbolic item ref | `git fsck` names it, and no listing shows it | Delete it with `git update-ref --no-deref -d <ref>`. |
| Large repositories | A long timeline slows ref scans | Run `git pack-refs --all` for faster `list` and unchanged creates. A drop followed by `git gc --prune=now` frees a namespace's objects. Deleting items never frees anything while `latest` stays. |

```sh
sed -n 's/^delete \(refs\/agent-snapshots\/[0-9a-f]\{16\}\/[^ ]*\) \([0-9a-f]\{40,64\}\)$/\1 \2/p' <record> |
while read -r ref oid; do git update-ref --no-deref "$ref" "$oid" "" || echo "not recovered: $ref"; done
```

## Teardown failures

Timeout, abort, crash, and `close()` all start teardown immediately and
fail closed.

### POSIX (Linux, macOS)

The client spawns a guardian supervisor as the process-group leader. It
never signals a bare PGID from the host process (the guardian is in that
group and a recycled PGID must not be signalled).

- `agent-snap supervisor exited (code=1, signal=none)` right after start, in
  a compiled host — the host executable did not run the supervisor script.
  OpenCode needs to be built with Bun 1.2.16 or later.
- `agent-snap supervisor cannot start: this host's executable ran its own
  entrypoint …` — the host re-ran itself instead of the supervisor script and
  refused to start another copy. Fail closed.

Failure messages:

- `failed to inspect agent-snap process group <pid>: …` — `kill(-pgid, 0)`
  returned something other than ESRCH (for example EPERM). Fail closed.
- `agent-snap process group <pid> did not terminate within the verification window` —
  members remained after the grace + wait window.

Check: the binary still running, leftover `git` children, whether the
guardian reported `child-exit` or `spawn-error`. Do not dump the child's
JSONL transcript (it can include `cwd` and reasons only; still keep it
off shared logs if it may contain path lists).

### Windows

Cleanup succeeds only when **both** are true: `taskkill /T /F` reported
success **and** the root process exited.

Failure messages:

- `taskkill failed for agent-snap (pid <pid>): the process tree may still be running`
- `agent-snap (pid <pid>) did not terminate within the Windows tree-cleanup window`
- `agent-snap (pid <pid>) exited before its process tree could be terminated on Windows; descendants may still be running`

A root that exits by itself is **not** success; descendants can survive it.
Check Task Manager / `tasklist` for leftover `agent-snap.exe` or `git.exe`
started by that tree. Record pid and `taskkill` status only.

### Scratch directories left after a hard kill

Each create, diff, and restore plan works in one private directory named
`agent-snap-index-*`. It lives in the system temporary directory (`TMPDIR`
on POSIX, `TMP` or `TEMP` on Windows). When that directory resolves inside
the repository, Blink uses the user cache directory or `/tmp` instead. A
create directory holds a scratch `index` and an empty `hooks` directory,
which a restore plan directory also holds. A diff or restore plan directory
also holds `evidence.git`. A restore plan's `evidence.git/objects` can hold
blobs of working-tree files, so treat a leftover directory as file contents.
Do not attach it to a report.

On POSIX the guardian sends SIGTERM to the process group. `agent-snap`
cancels the request in flight and sends SIGTERM to its Git child, so Git
removes its own ref lock files. When its Git child still runs 500 ms later,
`agent-snap` kills that child. It kills no filter that Git started.
`agent-snap` then removes the directory and exits. The guardian sends SIGKILL
to the group `KILL_GRACE_MS` (2 seconds) later, which ends a filter that
ignored SIGTERM. A directory that is still being removed
then stays behind, in part or in full. A restore plan over a working tree
with tens of thousands of new or changed files can need that long.
A SIGKILL sent straight to `agent-snap` also leaves its directory.

On Windows, `taskkill /T /F` ends the process tree with no cleanup. Every
request that times out or is aborted on Windows leaves its directory.

Blink does not sweep these directories, because it cannot prove that a
directory is not in use by another running `agent-snap`. Delete
`agent-snap-index-*` directories by hand when no `agent-snap` process is
running.

## Binary not found

```
agent-snap binary not found at "<path>" — install it (go install ./cmd/agent-snap) or set AGENT_SNAP_BIN
```

Hosts should log the resolved path, not spawn Git as a fallback.

## Host logging

OpenCode and Pi log lifecycle failures so they do not crash the host (except
Pi's session-start barrier, which still logs rather than throwing). The Claude
Code and Antigravity CLI hooks write each failure to stderr as
`agent-snap: <reason> snapshot failed: <error>` and exit 0 (Antigravity hooks
still print `{}` or `{"decision":"allow"}` on stdout). Keep those messages to
operation + error string. Do not attach snapshot `changed_files` arrays or diff
`files` to telemetry.

## Support bundle (safe)

If you need to file a bug, include:

1. `agent-snap version` / `ping` JSON
2. OS and architecture
3. Go / Git versions, and the host runtime (Node or Bun) with its version
4. The error string and JSON-RPC code
5. Whether the failure was timeout, abort, or Git
6. Whether `HEAD`, the real index, and the worktree were unchanged (`git status`
   *summary line only*)

Omit repository file contents.
