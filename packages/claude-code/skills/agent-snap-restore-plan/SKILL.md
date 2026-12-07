---
name: agent-snap-restore-plan
description: Preview Blink snapshot restores, diagnose repository and path blockers, and inspect snapshot namespace retention in Claude Code without modifying files or deleting refs.
---

# Blink restore plans and retention reports

Use these read-only tools to preview what restoring a snapshot would change and to audit snapshot namespaces across worktrees.

## Tools

- `mcp__plugin_agent-snap_agent-snap__agent_snap_list` (`cwd?`, `limit?`) lists snapshot IDs in the current worktree namespace.
- `mcp__plugin_agent-snap_agent-snap__agent_snap_restore_plan` (`id`, `paths?`, `offset?`, `current_tree?`, `cwd?`) previews a whole-tree or path-scoped restore and reports blockers without writing anything.
- `mcp__plugin_agent-snap_agent-snap__agent_snap_retention_report` (`offset?`, `cwd?`) lists every snapshot namespace in the repository with its worktree path, ref counts, oldest and newest snapshots, `latest` state, and SHA-256 `digest`.

## Previewing a restore

1. Choose a snapshot `id` from `mcp__plugin_agent-snap_agent-snap__agent_snap_list` or a create result.
2. Pick the scope. Omit `paths` to plan a whole-tree restore. Pass `paths` with 1 to 100 literal repository paths (`/`-separated UTF-8 segments, no globs, no `.` or `..`, and no overlapping paths where one covers another) for a partial restore preview.
3. Page through large plans. Each page returns at most 200 entries. When the output names a next `offset` and `current_tree`, call `mcp__plugin_agent-snap_agent-snap__agent_snap_restore_plan` again with the same `id`, the same `paths` (if any), that `offset`, and that `current_tree`.
4. Handle stale trees. Each page captures the working tree again. If the working tree changed between pages, the tool fails with `-32002` (`working tree changed since the plan`). Restart from `offset` 0 with no `current_tree`.
5. Interpret applicability and blockers clearly for the user:
   - A plan is `applicable: yes` only when repository `blockers` is empty, `unmatched` paths is empty, and no entry has a path blocker.
   - Repository blockers are `operation_in_progress` (active merge, rebase, cherry-pick, revert, or bisect), `unmerged_index` (unresolved conflicts in the real index), and `sparse_checkout` (`core.sparseCheckout` enabled).
   - Path blockers are `unaddressable_path`, `unsafe_path`, `submodule`, `parent_conflict`, `index_flag` (assume-unchanged or skip-worktree), `name_collision` (case-folding conflict), and `untracked_in_the_way` (an ignored file, untracked file, or non-directory blocking a target path).
   - Entry flags (`staged`, `unstaged`, `untracked`) show local state on each planned path so the user can see what would be overwritten or removed.

## Inspecting namespace retention

1. Call `mcp__plugin_agent-snap_agent-snap__agent_snap_retention_report` to list snapshot namespaces across all worktrees in the repository, including namespaces with `worktree: none` left behind by removed worktrees.
2. Page through large reports (up to 100 namespaces per page) by passing the `offset` named by the previous page.
3. Report each namespace's worktree mapping, snapshot and broken ref counts, oldest and newest timestamps, `latest` state, and `digest` verbatim as Git evidence.

## Human-only safety rules

- Both `agent_snap_restore_plan` and `agent_snap_retention_report` are strictly read-only. They never modify working-tree files, `HEAD`, the real index, or refs.
- Applying a restore and dropping a snapshot namespace (`agent-snap drop <namespace> --digest <digest>`) are human-only actions that a person runs from their own interactive terminal.
- Never run `agent-snap restore`, `agent-snap serve --restore`, `agent-snap drop`, or raw Git commands (`git checkout`, `git restore`, `git reset`, `git update-ref`) to apply a restore or delete snapshot refs on the user's behalf.
- Present the plan or retention evidence and stop. Let the user run any restore or drop command themselves.
