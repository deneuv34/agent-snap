# One agent session, feature by feature

This page follows one OpenCode session through each Blink feature, with one diagram for each. The spec and the design records hold the full rules, and each section links to them.

The sample session runs in a repository called `shop-api`. You ask the agent to move session storage out of `src/auth/session.ts` into a new file, `src/auth/store.ts`. A snapshot ID is `<UTC timestamp>-<first 12 characters of the commit>`. The diagrams show only the last 12 characters, such as `3f9a1c2b7d04`.

## Blink captures the session without touching your files

![Sequence diagram of one OpenCode session. The plugin creates a baseline snapshot at session start, one coalesced snapshot after the agent goes idle, and reuses that snapshot on a later idle with no edits.](diagrams/capture-session.png)

1. When the session starts, the OpenCode plugin asks `agent-snap serve` for a baseline snapshot with source `session-start`. The core builds the tree in a scratch `GIT_INDEX_FILE` outside the repository and runs `git commit-tree`. It then moves `refs/agent-snapshots/<namespace>/latest` with a compare-and-swap. That snapshot is `S1`.
2. The agent edits `src/auth/session.ts` and creates `src/auth/store.ts`.
3. OpenCode sends several `session.idle` events. The plugin waits until they stop for 1.5 seconds, then asks for one snapshot with source `session-idle`. That snapshot is `S2`, with 2 changed files.
4. A later `session.idle` with no edits gets `S2` back with `reused: true`. Git gets no new commit.

`HEAD`, the real index, and your working tree are never written. The rules are FR-2 to FR-6 and FR-11 in [`BLINK_SPEC.md`](BLINK_SPEC.md).

## Snapshots form a hidden chain beside your branch

![Git graph of the main branch, the shop-api snapshot chain S1, S2, and S3 under refs/agent-snapshots/<A>/, and a separate chain for the linked worktree ../shop-api-hotfix under refs/agent-snapshots/<B>/.](diagrams/snapshot-timeline.png)

Each snapshot is a commit on no branch. The first one names `HEAD` as its parent, and each later one names the previous `latest`. `HEAD` and `main` never move.

You can also record a snapshot yourself. After the tree changes again, `agent-snap create "before refactor"` records `S3` with source `cli`, and `latest` moves to it. When the tree has not changed since `S2`, the same command returns `S2` with `reused: true` instead.

Each worktree gets its own namespace, derived from its own Git directory. The linked worktree `../shop-api-hotfix` keeps a separate chain. In `shop-api`, `agent-snap list` returns `S3`, `S2`, and `S1`, newest first, and never an ID from the other worktree. `agent-snap get` on `S2` reports `S1` as its `parent_id`.

The rules are FR-4 to FR-7 and FR-12 in [`BLINK_SPEC.md`](BLINK_SPEC.md). The ref layout is in [`COMPATIBILITY.md`](COMPATIBILITY.md).

## A diff shows what the agent changed

![Architecture diagram of agent_snap_diff from S1 to S2. The core resolves both IDs in the namespace of cwd and runs git diff-tree in a private evidence repository that reads the real object store through alternates. It returns one page, and the agent cites the page by path and hunk.](diagrams/diff-review.png)

Before you accept the change, you ask the agent to review it. The agent calls `agent_snap_diff` with `S1` and `S2`. The core accepts only snapshot IDs from the namespace of `cwd`, never commit IDs or refs.

The core runs `git diff-tree` in a private bare repository in a scratch directory. That repository reads the real objects through `objects/info/alternates` and has no refs, attributes, or replace refs. Your working tree, index, and configuration cannot change the result.

One page holds at most 200 files, with hunks bounded by `max_patch_bytes`. This page shows `src/auth/session.ts` as modified and `src/auth/store.ts` as added. The agent cites each finding by path and hunk, in the form `<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@`. The same request on the same Git returns a byte-identical page, so anyone can check a citation.

The rules are FR-14 in [`BLINK_SPEC.md`](BLINK_SPEC.md).

## A restore plan previews the undo, and only a person confirms the write

![Swimlane diagram of a restore. The shipped plan tool captures the current tree and writes nothing. The Phase 5 part, not yet released, runs agent-snap restore at a terminal, records a backup snapshot, and asks the person to type the last six hex digits of the backup ID. It then checks five values and writes working-tree files with read-tree.](diagrams/restore-flow.png)

Say the agent's work broke the tests, and you want the tree you started with, `S1`. The agent calls `agent_snap_restore_plan` for `S1`. The core captures the current tree into a private object directory and lists every path that a restore would change. Here, the plan lists a `modify` of `src/auth/session.ts`, flagged `unstaged`, and a `delete` of `src/auth/store.ts`, flagged `untracked`. The plan writes nothing. The tool text ends with `This plan changed nothing. This release cannot apply a restore.`

The write is Phase 5 and is not in a release yet. In its design, you run `agent-snap restore <id> --all` at a terminal. The command refuses unless standard input, standard output, and standard error are each the controlling terminal. It records a safety backup, which is a snapshot with reason `restore backup`, and shows the backup ID in the prompt. You confirm by typing the last six hex digits of that ID.

The core then checks the five bound values again: the snapshot, the paths, `current_tree`, `result_tree`, and the backup. It writes working-tree files only, with `git read-tree -m -u` on its scratch index, and never writes the real index, `HEAD`, or refs. After the write, the result is `applied`, `stopped`, or `unknown`, and it names the backup. When the working tree already matches the target, the result is `already_applied`, and the core writes nothing.

[`RESTORE.md`](RESTORE.md) is the design. FR-15 and FR-16 in [`BLINK_SPEC.md`](BLINK_SPEC.md) are the contract.

## The retention report shows every timeline, and a drop will remove one

![Steps diagram. You remove the linked worktree ../shop-api-hotfix, and its snapshot refs stay. agent-snap retention-report lists every namespace and writes nothing. The proposed drop asks you to type a random code at a terminal, writes a record file, and deletes the namespace's refs in one git update-ref transaction. Then git gc --prune=now frees the objects.](diagrams/retention-drop.png)

You remove the linked worktree with `git worktree remove ../shop-api-hotfix`. Its snapshot refs stay, because Blink never deletes on its own. `agent-snap retention-report` lists every namespace in the repository, the worktree that each one belongs to or that none does, the counts, and a digest. It writes nothing, and the agent's tools can run it too.

The drop is proposed in FR-18 and is not built. In its design, `agent-snap drop <namespace> --digest <hex>` runs only at a terminal, and you type a random six-hex code from the prompt. Blink writes a record file with every ref and object ID, then deletes the namespace in one `git update-ref --stdin` transaction. One stale value refuses the whole transaction. No agent tool can drop a namespace.

After a drop, `git gc --prune=now` frees the objects. In the drop probe, five snapshots that each held a 256 KiB random file shrank the pack from 1284 KiB to 1 KiB.

[`RETENTION.md`](RETENTION.md) is the design. FR-17 and FR-18 in [`BLINK_SPEC.md`](BLINK_SPEC.md) are the contract.

## Edit a diagram

Each PNG is an export of the HTML file with the same name in [`diagrams/`](diagrams/). The HTML files come from the [diagram-design](https://github.com/cathrynlavery/diagram-design) skill. After you edit one, export it again from the skill's `skills/diagram-design` directory. The export needs Python Playwright.

```sh
python3 scripts/export_png.py <repo>/docs/diagrams/<name>.html <repo>/docs/diagrams/<name>.png 2
```
