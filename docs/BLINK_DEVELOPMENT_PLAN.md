# Blink Phase-by-Phase Development Plan

**Status:** Proposed execution plan — tracked on GitHub
**Product:** Blink — Craft confidently. Review intelligently. Restore instantly.
**Current codebase name:** `agent-snap`

## GitHub tracker

This document is the source of truth for **scope**. GitHub is the source of truth for **status**.

Each phase has one milestone and one tracking issue. Work items and exit criteria live as checklists on that issue. Close the issue only when the phase exit criteria pass. Change scope here first, then update the matching issue so the two stay aligned.

| Phase | Tracking issue | Milestone |
| --- | --- | --- |
| 0 — Baseline and Release Discipline | [#3](https://github.com/deneuv34/agent-snap/issues/3) | [Phase 0](https://github.com/deneuv34/agent-snap/milestone/1) |
| 1 — Blink Identity and Backward-Compatible Distribution | [#1](https://github.com/deneuv34/agent-snap/issues/1) | [Phase 1](https://github.com/deneuv34/agent-snap/milestone/2) |
| 2 — Snapshot Discovery and Evidence APIs | [#6](https://github.com/deneuv34/agent-snap/issues/6) | [Phase 2](https://github.com/deneuv34/agent-snap/milestone/3) |
| 3 — Snapshot Diff and Intelligent Review | [#2](https://github.com/deneuv34/agent-snap/issues/2) | [Phase 3](https://github.com/deneuv34/agent-snap/milestone/4) |
| 4 — Restore Design, Dry Run, and Safety Backup | [#4](https://github.com/deneuv34/agent-snap/issues/4) | [Phase 4](https://github.com/deneuv34/agent-snap/milestone/5) |
| 5 — Confirmed Restore | [#5](https://github.com/deneuv34/agent-snap/issues/5) | [Phase 5](https://github.com/deneuv34/agent-snap/milestone/6) |
| 6 — Retention, Observability, and Operational Maturity | [#7](https://github.com/deneuv34/agent-snap/issues/7) | [Phase 6](https://github.com/deneuv34/agent-snap/milestone/7) |

Pull requests that implement a phase should mention that phase's tracking issue. Use `Fixes #N` only when the PR completes the whole phase. Filter issues with `label:type:phase` or `label:phase/N`.

## Planning Rules

- A phase ships only after its explicit exit criteria pass.
- Each phase should be delivered through focused, independently reviewable commits or pull requests; do not mix product renaming, restore writes, and process-safety changes in one change set.
- Preserve the current safety invariant throughout: capture and inspection never modify `HEAD`, the real index, normal refs, or the working tree.
- Changes that write working-tree files require a dedicated design review, adversarial tests, and explicit user confirmation UX.
- Keep `agent-snap` compatibility. [NAMESPACE.md](NAMESPACE.md) is the published migration policy, and it keeps every shipped name.

## First-class hosts

FR-11 in [BLINK_SPEC.md](BLINK_SPEC.md) names four first-class hosts: OpenCode (`@agent-snap/opencode`), Pi Coding Agent (`@agent-snap/pi`), Claude Code (`@agent-snap/claude-code`), and Antigravity (`@agent-snap/agy`). The `@agent-snap/agy` package covers Antigravity across the `agy` CLI, Antigravity IDE, and the Antigravity App. A phase that adds a host tool adds it to every first-class host, unless the phase's scope names the hosts.

- Claude Code and Antigravity joined with the create and list tools and the read-only tools of Phases 2, 3, 4, and 6: get, diff, restore plan, and retention report. Each takes a baseline at `SessionStart` and a snapshot at every `Stop`.
- Every first-class host ships three Agent Skills (`agent-snap`, `agent-snap-review`, `agent-snap-restore-plan`) tailored to its tool names and lifecycle.
- Phase 5 builds the confirmed restore for Pi and the CLI, and the plan tool's last line for Pi and OpenCode ([RESTORE.md](RESTORE.md)). Claude Code and Antigravity get no restore. Whether their plan tools name the CLI `restore` command is open in section 14 of the spec.
- Phase 6 adds no host tool that deletes, in any host.
- Native release artifacts and install or update scripts keep the `agent-snap` binary and all four first-class hosts aligned across releases. `cmd/agent-snap` stays free of network calls and external configuration mutation code.

## Phase 0 — Baseline and Release Discipline

**GitHub:** [#3](https://github.com/deneuv34/agent-snap/issues/3) · [milestone](https://github.com/deneuv34/agent-snap/milestone/1)

**Objective:** Establish a reproducible, trustworthy baseline before expanding product scope.

### Deliverables

- Green local verification for Go core, TypeScript packages, smoke test, and package-install test.
- A release checklist covering versioning, changelog, supported platforms, and binary/package publication ([docs/RELEASE.md](RELEASE.md), [CHANGELOG.md](../CHANGELOG.md)).
- CI that runs the same verification gates on supported platforms.
- A documented compatibility contract for the current CLI, JSONL methods, TypeScript client, OpenCode plugin, and Pi extension ([docs/COMPATIBILITY.md](COMPATIBILITY.md)).
- Operational diagnostics that do not expose repository contents ([docs/DIAGNOSTICS.md](DIAGNOSTICS.md)).

### Work items

1. Keep the required local gates in the root README and CI configuration aligned.
2. Add or verify platform coverage for POSIX process-group teardown and Windows process-tree teardown.
3. Define release artifacts: Go binary checksums, npm package contents, and a minimum supported Git/Go/Node matrix.
4. Document operational diagnostics for failed snapshots and teardown failures without exposing repository content unnecessarily.

### Exit criteria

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

All commands pass on the supported platform matrix, and package artifacts install cleanly in a fresh directory.

## Phase 1 — Blink Identity and Backward-Compatible Distribution

**GitHub:** [#1](https://github.com/deneuv34/agent-snap/issues/1) · [milestone](https://github.com/deneuv34/agent-snap/milestone/2)

**Objective:** Introduce the Blink product identity without breaking existing users of `agent-snap`.

### Deliverables

- User-facing documentation and package metadata branded as Blink.
- A written namespace migration decision for the executable, npm packages, JSONL methods, and hidden Git refs.
- Compatibility aliases or a clearly versioned migration path for `agent-snap` consumers.

### Work items

1. Decide and record whether Git refs remain `refs/agent-snapshots/` permanently, are dual-written, or migrate to a Blink namespace.
2. Decide whether `agent-snap` remains the core executable, becomes a Blink-compatible alias, or is replaced with a new `blink` executable.
3. Decide package publication names and the deprecation/upgrade policy for `@agent-snap/*` packages.
4. Update root and package READMEs after the compatibility decision; do not rename protocol methods until compatibility tests exist.
5. Add migration tests that exercise old configuration and the documented new configuration against the same snapshot store.

### Exit criteria

- Existing OpenCode and Pi configuration continues to work unchanged.
- Migration documentation has copy-pasteable install and rollback paths.
- No migration risks orphaning or silently hiding existing snapshot refs.

### Outcome

[NAMESPACE.md](NAMESPACE.md) records the decision for work items 1 to 3.
Every name stays as 0.1.0 shipped it, with no alias and no dual-write. Blink
is the name in documentation and package descriptions only.

- Work item 4: the root and package READMEs say Blink, and every install command, configuration entry, executable name, and package name in them is unchanged.
- Work item 5: no new configuration exists, so the documented configuration is the 0.1.0 one. `bun run pack-check` loads the packed OpenCode plugin and Pi extension against a real repository, as before. It also fails when a code block in a README or in NAMESPACE.md names an `@agent-snap/` package that it did not pack, an `agent-snap` command or subcommand that the binary does not list, a tarball that does not match, or a `cmd/` directory that does not exist. It does not check JSONL method names, environment variable names, or unscoped package spellings. NAMESPACE.md lists the rules.
- Exit criteria: no configuration needs an edit, NAMESPACE.md has install and rollback commands, and no ref is renamed, copied, or hidden. The binary rollback runs today. The npm, Pi, and OpenCode rollback commands apply after the first publish.

## Phase 2 — Snapshot Discovery and Evidence APIs

**GitHub:** [#6](https://github.com/deneuv34/agent-snap/issues/6) · [milestone](https://github.com/deneuv34/agent-snap/milestone/3)

**Objective:** Make the checkpoint timeline easy to inspect programmatically and interactively, while remaining read-only.

### Deliverables

- Stable snapshot metadata contract including source event, host/session context where safe, and schema versioning if needed.
- Read-only APIs to resolve a snapshot by ID and inspect its associated Git commit/tree.
- Agent-host UX that can list, select, and describe checkpoints succinctly.

### Work items

1. Extend `internal/snapshot` with explicit snapshot lookup APIs, keeping repository and namespace validation centralized.
2. Extend `internal/protocol` with strict, bounded read-only lookup methods and exact error contracts.
3. Add typed client methods and runtime validation in `packages/core`.
4. Add host tools/commands in `packages/opencode` and `packages/pi` only after core contract tests pass.
5. Test empty history, invalid IDs, a snapshot from another worktree, SHA-1/SHA-256 repositories, and malformed protocol responses.

### Exit criteria

- A caller can identify and inspect a checkpoint without manually constructing hidden ref paths.
- Read-only operations preserve the current no-impact safety invariant.
- Public result schemas are documented and runtime-validated.

## Phase 3 — Snapshot Diff and Intelligent Review

**GitHub:** [#2](https://github.com/deneuv34/agent-snap/issues/2) · [milestone](https://github.com/deneuv34/agent-snap/milestone/4)

**Objective:** Let developers review evidence-backed changes between checkpoints before considering restoration.

### Deliverables

- `snapshot.diff` API for two explicit checkpoints in the same repository/worktree namespace.
- Structured and human-readable diff summaries.
- Agent-host review tools that present changed paths, additions, deletions, binary-file handling, and content patches or references.

### Work items

1. Define the diff request/result schema, output size limits, pagination/truncation semantics, and binary-file representation in `docs/BLINK_SPEC.md` before implementation.
2. Implement read-only diff execution in the Go core with no working-tree writes.
3. Add protocol validation, TypeScript types, client response validation, and fixture-based tests.
4. Build host rendering that separates the deterministic Git evidence from optional generated review summaries.
5. If adding AI review, require every finding to cite a path and hunk/range from the underlying snapshot diff; never present an inference as a confirmed fact.

### Exit criteria

- Diffs are deterministic for the same snapshot pair.
- Every review conclusion is traceable to a source diff.
- Diff operations do not change repository state and are safe to invoke from an agent tool.

## Phase 4 — Restore Design, Dry Run, and Safety Backup

**GitHub:** [#4](https://github.com/deneuv34/agent-snap/issues/4) · [milestone](https://github.com/deneuv34/agent-snap/milestone/5)

**Objective:** Design and validate restore behaviour before Blink is allowed to write user files.

### Deliverables

- A reviewed restore design covering full-tree and path-scoped operations.
- A `snapshot.restore_plan` dry-run API (FR-15) that computes writes, deletions, conflicts, and preservation requirements without changing the repository.
- A mandatory safety-snapshot design that captures the current state before every confirmed restore.

### Work items

1. Write an ADR for restore semantics: staged versus unstaged preservation, untracked file treatment, ignored-file handling, conflict policy, rollback, and exit status ([docs/RESTORE.md](RESTORE.md)).
2. Add a dry-run protocol method with exact target selection and explicit path allow-list semantics.
3. Define an explicit confirmation token/capability model that lifecycle hooks and unattended agent prompts cannot manufacture.
4. Implement backup-only flow and verify it uses the same scratch-index safety properties as normal capture.
5. Add adversarial integration tests for dirty repositories, deleted paths, renames, nested worktrees, cancellation, and failures between backup and write.

### Exit criteria

- Dry run provides enough evidence for a user to understand every planned write.
- A restore safety backup is created and returned before the restore confirmation is accepted.
- The design has an approved response for every ambiguous or conflicting repository state; unsupported states fail safely.

## Phase 5 — Confirmed Restore

**GitHub:** [#5](https://github.com/deneuv34/agent-snap/issues/5) · [milestone](https://github.com/deneuv34/agent-snap/milestone/6)

**Objective:** Restore selected snapshot content only after an explicit, informed confirmation.

**Design:** [docs/RESTORE.md](RESTORE.md) and FR-16 in [docs/BLINK_SPEC.md](BLINK_SPEC.md). RESTORE.md lists the Phase 5 pull requests in landing order, each with its check.

### Deliverables

- Confirmed full-tree and path-scoped restore operations.
- Clear final result describing source snapshot, safety backup, modified paths, conflicts, rollback outcome, and any manual follow-up.
- Host-specific confirmation UX that cannot be triggered by normal automatic lifecycle events.

### Work items

1. Implement restore writes through a narrowly scoped core API; do not expose raw Git commands directly through host plugins.
2. Enforce the validated dry-run plan at the protocol boundary, and the person's confirmation in the hosts and the CLI ([docs/RESTORE.md](RESTORE.md)).
3. Apply the documented preservation and conflict rules; refuse rather than overwrite anything outside the approved plan. Git's own check before the write is not a complete guard, so the write keeps the window between Git's check of a path and its write as short as Git's own checkout keeps it, and refuses when the repository's configuration changed during the restore ([docs/RESTORE.md](RESTORE.md#the-write-is-a-two-way-read-tree)).
4. Provide an abort and recovery path that references the newly created safety snapshot. A cancel, a timeout, or a host that exits before the write writes nothing. A cancel or timeout after the write starts waits for the write to end and returns its real outcome. Recovery is a new plan toward the snapshot, or a restore of the safety snapshot that records its own backup first. The write runs where no terminal or teardown signal reaches it ([docs/RESTORE.md](RESTORE.md)). The cancellation fix in #31 landed first, as `4e8817e`.
5. Add end-to-end tests that prove no unrelated files, index entries, refs, or worktrees are modified.

### Exit criteria

- No restore path can execute without an explicit confirmation and a verified safety backup.
- Integration tests cover success, cancellation, conflict, partial failure, and recovery.
- The operation has a documented, tested rollback/recovery story.

## Phase 6 — Retention, Observability, and Operational Maturity

**GitHub:** [#7](https://github.com/deneuv34/agent-snap/issues/7) · [milestone](https://github.com/deneuv34/agent-snap/milestone/7)

**Objective:** Make Blink maintainable for long-lived repositories and teams.

**Design:** [docs/RETENTION.md](RETENTION.md), and FR-17 and FR-18 in [docs/BLINK_SPEC.md](BLINK_SPEC.md). RETENTION.md lists the Phase 6 pull requests in landing order, each with its check. Blink never deletes a snapshot ref on its own.

**Scope default (gate `g-retention-scope`, the operator can change it):** Phase 6 delivers a read-only retention report, storage and `git pack-refs` documentation, runbooks, and one confirmed delete that drops one whole snapshot namespace. Selective retention by age or count waits for an operator decision to stop chaining snapshots. [docs/RETENTION.md](RETENTION.md) lists the alternatives with their measured costs. A selective cleanup frees no disk while `latest` stays. An archive move frees nothing. Unchaining frees disk per snapshot but changes FR-2, FR-6, and the meaning of `parent` in section 8.2.

### Deliverables

- Configurable retention and garbage collection for hidden snapshot refs. Under the scope default, this is the namespace drop followed by `git gc --prune=now`, and selective retention is deferred.
- Structured diagnostics/metrics for snapshot latency, deduplication, failures, restore outcomes, and cleanup failures. Under the scope default, Phase 6 carries only the cleanup part. The drop result, its record, and the runbooks report drop failures. Metrics for snapshot latency, deduplication, create failures, and restore outcomes are deferred to an operator decision, and Phase 6 adds no event or metric.
- Documented storage and privacy behaviour.

### Work items

1. Define retention policy inputs: age, count, storage size, per-worktree handling, and protected/manual checkpoints. Under the scope default, the only input is one namespace that a person picks from the report. Age, count, size, and protection rules are deferred with selective retention.
2. Implement a dry-run garbage-collection report before any ref deletion capability. This is the read-only `snapshot.retention_report` (FR-17). It lists every namespace in the repository and lands in every layer before the drop.
3. Add a confirmed cleanup command/API with explicit deletion reporting. This is the CLI `drop` command (FR-18). No JSONL method deletes a ref. A person types a random code on the terminal, and the drop writes a record of every ref it deletes before Git starts. It refuses while a restore holds the worktree's restore lock, and it needs Git 2.30 or later.
4. Add privacy-preserving observability that records operation metadata, not source contents or secrets. The drop result and its record hold ref names, object IDs, counts, and Git's status, and the existing [docs/DIAGNOSTICS.md](DIAGNOSTICS.md) rules cover the rest. [docs/RETENTION.md](RETENTION.md) says why Phase 6 adds no event, and which metrics wait for an operator decision.
5. Define support runbooks for stuck child processes, corrupt refs, failed cleanup, and large repositories. [docs/RETENTION.md](RETENTION.md) lists the rows that `docs/DIAGNOSTICS.md` gains.

### Exit criteria

- Retention cannot delete a protected checkpoint or a ref outside Blink's namespace. Under the scope default, Phase 6 has no protected checkpoints. Retention deletes only a whole namespace that a person confirmed, and only refs under it that the report read.
- Operators can diagnose failures without accessing developer source code.
- Storage behaviour and cleanup safety are documented and tested.

## Backlog Triage

Prioritize work in this order:

1. Safety or data-loss risk.
2. Reliability and cross-platform correctness.
3. Evidence and review quality.
4. Explicit restore capability.
5. Branding, packaging, and operational enhancements.

Every proposed feature must name the affected phase, safety impact, compatibility impact, API contract, test strategy, and release/rollback plan before implementation begins.
