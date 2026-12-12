---
name: agent-snap-restore-plan
description: Use this skill when the user asks to preview restoring a Blink snapshot, inspect restore blockers, or check snapshot namespace retention in Antigravity across the agy CLI, Antigravity IDE, and Antigravity App.
---

# Read-only restore planning and retention inspection

Use `agent_snap_restore_plan` and `agent_snap_retention_report` from the `agent-snap` MCP server to preview restore effects and inspect stored snapshot namespaces without modifying any file or ref.

## Preview a restore

1. Call `agent_snap_list` to get the target snapshot `id`.
2. Call `agent_snap_restore_plan` with `id`. Omit `paths` to plan the whole tree, or pass `paths` with 1 to 100 literal repository paths (no globs, no `.` or `..` segments, and no path that equals or covers another).
3. If the response names a `next_offset` and `current_tree`, request the next page with the same `id` (and `paths`, if set), that `offset`, and that `current_tree`.
4. If paging returns error `-32002` (the working tree changed since the first page), restart from `offset` `0` without `current_tree`.
5. Report whether `applicable` is `yes` or `no`, the entry totals (`create`, `modify`, `type_change`, `delete`), working-tree flags (`staged`, `unstaged`, `untracked`), any `unmatched` scope paths, and every blocker.

## Blocker meanings

- Repository blockers stop the whole restore: `operation_in_progress`, `unmerged_index`, `sparse_checkout`.
- Path blockers stop an entry: `unaddressable_path`, `unsafe_path`, `submodule`, `parent_conflict`, `index_flag`, `name_collision`, `untracked_in_the_way`.

## Inspect retention namespaces

1. Call `agent_snap_retention_report` to list every snapshot namespace in the repository.
2. If the response names a `next_offset`, call `agent_snap_retention_report` again with that `offset`.
3. Report each namespace, whether it is `current`, its `worktree` path (if mapped), `refs`, `snapshots`, and `broken` counts, `oldest` and `newest` snapshots, `latest` state, and 64-character `digest`.

## Hard boundaries

- Never apply a restore. This plugin cannot apply restores, and you must not run `git checkout`, `git restore`, or `agent-snap serve --restore` on the user's behalf to bypass confirmation.
- Never run `agent-snap drop` or delete refs under `refs/agent-snapshots/`. Dropping a namespace requires a human typing a random confirmation code on their own terminal with `agent-snap drop <namespace> --digest <digest>`.
- Present the plan or retention report as Git evidence and let the user decide the next step in their own terminal.
