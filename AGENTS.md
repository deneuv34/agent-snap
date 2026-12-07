# agent-snap

Product name: **Blink**. Implementation name: **agent-snap**. [`docs/NAMESPACE.md`](docs/NAMESPACE.md) is the published migration policy, and it keeps every shipped name.

Blink records zero-impact Git working-tree checkpoints for AI agent sessions. Spec and phased roadmap:

- `docs/BLINK_SPEC.md`
- `docs/BLINK_DEVELOPMENT_PLAN.md`

Identity is frozen: executable `agent-snap`, packages `@agent-snap/*`, JSONL methods as shipped, refs under `refs/agent-snapshots/`. Do not rename, dual-write, or migrate those identifiers. [`docs/NAMESPACE.md`](docs/NAMESPACE.md) records why, and what a later rename needs first.

## Safety invariants

These are non-negotiable. Capture, list, and inspect must never modify `HEAD`, the real index, normal refs, or the working tree.

- Snapshot creation uses a private scratch `GIT_INDEX_FILE` outside the repository. Fail closed if that cannot be guaranteed.
- A restore plan and a restore also set `GIT_OBJECT_DIRECTORY` to a private object directory beside their scratch index, whose `info/alternates` names the real object directory. Neither writes the real object store.
- A restore (FR-16) writes working-tree files only through `read-tree -m -u` on the scratch index that its own fresh capture filled, after it recomputes the plan from that capture. It never writes the real index, `HEAD`, or refs, and Blink's only file in the Git directory is the restore lock. What the repository's smudge and process filters write is outside this rule. Only `serve --restore` and the CLI `restore` command run it.
- Every Git command of a restore that sets `GIT_INDEX_FILE` pins `core.splitIndex=false`. Every Git command of a restore's captures and its write also pins `core.trustctime=true`, `core.checkStat=default`, `core.ignoreStat=false`, `core.fsmonitor=` with an empty value, `core.sparseCheckout=false`, `checkout.workers=1`, and `core.hooksPath` to an empty scratch directory, and `hook.<name>.enabled=false` for each configured hook. Every other Git command of a restore from step 5 on pins `core.hooksPath`, `core.fsmonitor=`, and the hook settings, and the read that finds the `sparse_checkout` blocker never carries the sparse pin. `snapshot.create` and a restore plan's capture never take the eight pins, because the sparse pin changes their tree. The hook settings include `hook.post-index-change.enabled=false`. Every Git command of a capture, a restore plan, and a restore sets `GIT_NO_REPLACE_OBJECTS=1`. Those that a plan and a restore run in the real repository pass the resolved `--git-dir` and `--work-tree`, except a restore's commands before step 5. The commands in a plan's evidence repository keep that repository's environment, so a partial clone never fetches into the real object store. T is the lock file's change time in whole seconds, taken right after the core writes the lock line, and never its modification time, which any process can set back. The core refuses unless setting the modification time back to 1,000,000,000 leaves the change time later than that and at or after T. Before the write, the core judges each planned path on the stat that the capture recorded in the scratch index, never on the disk. It refuses one recorded on another device than the lock file, and one recorded with a change time at or after T's second and a modification time before it. Right before the write, the core sets the scratch index's modification time to T, reads it back, and refuses unless it reads T. T is never 0. Each of these rules closes a case in which a probe saw Git overwrite an edit made after the capture, or write outside the plan, with exit `0`.
- The pins fix the settings that would weaken the write. Any other configuration change between a restore's capture and its write refuses the restore, through a fingerprint of `git config --list -z --show-scope --show-origin` read with no `-c` setting. Do not answer a new setting with a new pin unless it weakens the write at its standing value.
- Git's check before the write is not a complete guard. An edit to a planned path after Git checked it and before Git writes it is overwritten. The rules above keep that window as short as Git's own checkout keeps it. Never widen it, for example by making every index entry racy.
- On POSIX, a restore's write and each Git command of the capture after it start in a new session, and no other Git command of a restore does. The write's Git has no pipe to the core and inherits the restore lock's descriptor, which no other child receives. The core ends the lock with `LOCK_UN`, never by close alone. Terminal and guardian group signals must never reach these Git commands. Windows restore stays refused until CI proves its equivalent.
- `SnapClient` keeps a frozen copy of `serveArgs` and refuses an element that names the restore entry at construction and at every spawn. `SnapClient.request` refuses a method that is not a primitive string and the method `snapshot.restore`. Only `SnapClient.restore` and the support check of `confirmRestore` spawn `serve --restore`.
- Every Git invocation strips inherited `GIT_*` repository-redirect variables and runs against the resolved repo. The exceptions are `Store.Diff` and the reads of a restore plan that run in its own evidence repository, including those of the plan that a restore recomputes at step 8. Each runs Git in a private bare evidence repository outside the worktree whose only link to the resolved repo is a read-only `objects/info/alternates` entry, so attributes, configuration, and replace refs cannot shape the evidence, and a missing blob in a partial clone fails there instead of fetching into the real object store. The plan's capture and its reads of the worktree and the real index run in the resolved repo and stay under the rule.
- `Store` owns every hidden-ref path. Callers never construct `refs/agent-snapshots/...` themselves.
- Host plugins and extensions never invoke Git and never spawn `agent-snap` except through `SnapClient`.
- Any operation that would write working-tree files needs a dedicated design review, adversarial tests, and explicit user confirmation UX that lifecycle hooks cannot manufacture.
- Blink never deletes a snapshot ref on its own. No create, list, host event, or timer deletes one. No JSONL method deletes a ref. Only the CLI `drop` deletes snapshot refs (FR-18), after a person types a code from `crypto/rand` that the prompt printed on the controlling terminal. The guarantee covers `serve`, host tools, lifecycle hooks, `SnapClient`, and callers that give the CLI pipes. Blink does not claim to stop an agent that has a shell or a terminal.
- A drop deletes only refs under one namespace that its own read found, in one `git update-ref --no-deref --stdin` transaction that checks each readable ref's old value. It never writes a ref, the index, `HEAD`, configuration, objects, or working-tree files, and it refuses while a restore holds the worktree's restore lock.
- A drop writes its record outside the repository and syncs it before Git starts, and Git reads the transaction from that record's descriptor. Git runs in a new session, with no cancellable context, with the default action for every signal, with files for its standard streams, and with the restore lock's descriptor as the only one it inherits.
- Only the CLI's main flow declines a drop, and it declines no later than its one read of the signal channel in step 7. From step 1 until it exits, the CLI catches the four stop signals, never ignores them, and discards every signal that arrives after that read.
- A drop decides its outcome from Git's exit status and a read of the refs after Git exits. It never reports a ref as dropped unless Git exited 0, and it never tells the person that nothing was deleted when a listed ref is absent. Every by-hand command in a runbook that changes a ref uses `--no-deref`.
- Timeout, cancellation, teardown, and concurrency fail closed. A timed-out create must not produce an unobserved checkpoint.
- A restore honors cancellation and timeout until its last check before the write. From then until its answer is written, the core discards stop signals, runs on a context that cannot be cancelled, and never signals its Git. In `serve --restore`, the end of standard input cancels a `snapshot.restore` in flight like a signal and never cancels a `ping`, and a cancel never drops a request line that was read. No client or guardian path sends `SIGKILL` to a restore after the moment before its request is written. Once the write's Git starts, the restore answers with a result and never with an error, and the code after the process start has no error return. The core logs a cleanup failure after that start, and the failure never changes the outcome. A caller is never told that nothing changed when files may have changed, and no message describes a result as writing nothing.
- Public protocol results are runtime-validated at the TypeScript boundary before they reach a host.

## Architecture

```text
OpenCode plugin ────────┐
Pi extension ───────────┼─ packages/core SnapClient ─ JSONL stdin/stdout ─ cmd/agent-snap
Claude Code plugin ─────┤         │                         │
Antigravity CLI plugin ─┘         │                         ├─ internal/protocol
                                  │                         └─ internal/snapshot ─ Git plumbing
                                  └─ coalesce + process teardown
```

| Layer | Owns |
| --- | --- |
| `cmd/agent-snap` | CLI parsing and process entry. No Git policy. |
| `internal/protocol` | Strict JSONL parse, unknown-key rejection, dispatch, error codes. |
| `internal/snapshot` | Repo discovery, scratch index, hidden refs, dedup, list/get, diff evidence repository. |
| `packages/core` | Typed client, result validation, cancellation, process-tree teardown, host tool text. |
| `packages/opencode`, `packages/pi`, `packages/claude-code`, `packages/agy` | Host lifecycle, tools, and skills. No Git, no protocol parsing. |

New capability order: spec (`docs/BLINK_SPEC.md`) → `Store` → protocol → `types` / `SnapClient` validation → CLI → host tools last.

## How to plan a change

Before writing code, name all of:

1. Affected phase in `docs/BLINK_DEVELOPMENT_PLAN.md`
2. Safety impact (read-only vs working-tree write)
3. Compatibility impact (CLI, JSONL, npm, refs)
4. API contract (request, result, errors, limits)
5. Test strategy
6. Release / rollback plan

Prioritize: safety and data-loss risk → reliability and cross-platform correctness → evidence and review quality → explicit restore → branding and packaging.

YAGNI: do not implement restore, retention/GC, or Blink renaming until that phase. Do not add a service layer, plugin framework, or generic repository for a single function.

DRY: put shared rules in the owning layer (`Store` for refs, `protocol` for validation, `SnapClient` for transport, `packages/core/src/format.ts` for host tool text).

One concern per change set. Do not mix product renaming, restore writes, and process-safety work.

## Patterns that match this repo

Use a pattern only when it already fits the architecture:

- **Facade** — `snapshot.Store` is the only Git boundary.
- **Strict dispatcher** — `protocol.dispatch` is a closed method switch with exact error codes.
- **Port** — `SnapLike` exists so hosts can be tested without a subprocess.
- **Scheduler** — `createCoalescedScheduler` is the idle/settled burst policy.
- **Strategy** — POSIX process-group teardown vs Windows process-tree teardown, isolated in `packages/core/src/teardown.ts`.

Do not introduce a DI container, event bus, generic repository, ORM, or host-side Git wrapper.

## Code standards

Write structured, small, total functions. Prefer explicit data and control flow over cleverness. Names describe the domain (`Create`, `List`, `commitRefs`), not the mechanism (`handleData`, `processManager`).

Comments are reserved for non-obvious safety constraints (scratch-index placement, guardian teardown, CAS retries). Do not narrate what the next line does.

### Go

- Standard library only. A new module dependency needs an explicit, documented reason.
- Wrap errors with `fmt.Errorf("…: %w", err)` and keep the operation in the message.
- Reject unknown protocol keys, missing `cwd`, blank strings, and out-of-range limits. Do not coerce types.
- Tests live in the same package. Use real temporary Git repos for store tests; table-driven cases for protocol/CLI validation.
- Run `gofmt` and `go vet`. Match existing error-string and helper style (`git`, `testRepo`, `serveRequest`).

### TypeScript

- ESM. Bun is the toolchain: `bun install`, `bun run`, `bun test`. Tests use the `node:test` and `node:assert` APIs so the same files run on Bun and, through `bun run test:node`, on Node. No extra test or assertion framework.
- Published packages run on Node in Pi and on compiled Bun in OpenCode. `packages/*/src` uses `node:` APIs only, never Bun globals. In a compiled host `process.execPath` is the host's own CLI, so anything spawned from it must keep working there (`bun run smoke` checks this).
- Runtime-validate every RPC success and error payload. Never trust subprocess JSON.
- Honor `AbortSignal` and the default timeout. Teardown must be started on cancel or timeout.
- Keep `SnapLike` as the host dependency. Do not reach into `SnapClient` internals from plugins.
- Match existing formatting, imports, and file layout. Do not add comments that duplicate types or names.

### Performance

- Reuse one `SnapClient` transport while it is healthy. Do not spawn a core process per tool call.
- Coalesce bursty idle/settled events; do not snapshot on every host event.
- Deduplicate identical trees in `Store.Create`. Do not mint a commit when `reused` should be true.
- Bound protocol input (4 MiB line) and list limits (1–100). Diff pages are bounded by FR-14 (200 files, `max_patch_bytes` of hunks). Any new payload must define size and truncation before implementation.
- Scratch indexes are created outside the repo and removed on success and failure.

## Testing and verification

Required local gates:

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

Cover empty history, invalid IDs, other-worktree refs, SHA-1 and SHA-256 repos, ignored/untracked/staged/unstaged files, symbolic-ref refusal, concurrent creates, cancellation, and malformed protocol responses when those paths exist.

Working-tree writes, if ever added, also need adversarial tests for dirty trees, deletions, renames, nested worktrees, cancellation, and failure between backup and write.

## Do not

- Rename protocol methods, packages, the executable, or ref namespaces without a published migration policy and compatibility tests.
- Expose raw Git commands through host plugins.
- Let lifecycle hooks create restore confirmations.
- Present an inference as a confirmed fact. Review findings must cite a path and hunk from a snapshot diff, in the FR-14 citation form.
- Commit secrets, or log repository file contents in diagnostics.
- Add dependencies, abstractions, or files that are not required by the current phase.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:

- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
