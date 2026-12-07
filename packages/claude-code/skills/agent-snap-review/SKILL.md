---
name: agent-snap-review
description: Run evidence-backed diff reviews between two Blink snapshots in Claude Code, paging large diffs and citing every finding with FR-14 path and hunk headers.
---

# Blink snapshot diff review

Use `mcp__plugin_agent-snap_agent-snap__agent_snap_diff` to inspect deterministic Git hunks between two Blink snapshots and ground every review finding in observed diff evidence.

## Tools

- `mcp__plugin_agent-snap_agent-snap__agent_snap_list` (`cwd?`, `limit?`) lists snapshot IDs for the worktree, newest first.
- `mcp__plugin_agent-snap_agent-snap__agent_snap_get` (`id`, `cwd?`) shows one snapshot's metadata and changed paths since its parent.
- `mcp__plugin_agent-snap_agent-snap__agent_snap_diff` (`from`, `to`, `offset?`, `max_patch_bytes?`, `cwd?`) returns one read-only page of changed files and Git hunks showing how `to` differs from `from`.

## Review workflow

1. Call `mcp__plugin_agent-snap_agent-snap__agent_snap_list` to select exact `from` and `to` snapshot IDs from the same worktree namespace. Do not pass commit SHAs, branch names, or Git revision expressions.
2. Call `mcp__plugin_agent-snap_agent-snap__agent_snap_diff` with `from` and `to`. Pass `cwd` if the target repository or linked worktree differs from the project directory.
3. Page through the full diff when the output reports deferred files or names a next `offset`. Each page lists at most 200 files and stays within `max_patch_bytes` (default 65536, valid range 1024 to 1048576). Repeat the call with the same `from`, `to`, and the named `offset` until you have inspected every relevant file.
4. Re-request truncated files when needed. If a file is marked `truncated` and the output names an `offset` and a byte budget up to 1048576, call `mcp__plugin_agent-snap_agent-snap__agent_snap_diff` with that `offset` and `max_patch_bytes` set to the named size to read the whole file. If the file exceeds 1048576 bytes, state that its remaining hunks could not be shown instead of inferring them.
5. Keep Git evidence distinct from commentary. Present observed diff facts separately from your interpretation, severity, or recommendations. Do not rewrite or fabricate tool output.

## Citation rules (FR-14)

- Cite every finding in exact FR-14 form: `<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@`.
- When tool output prints a path in double quotes with escapes, use that exact quoted path in the citation.
- Cite only files and hunks shown in the diff output. Never cite unseen lines, truncated hunks you did not fetch, or binary contents.

## Safety rules

- Diff inspection is strictly read-only. Blink computes diffs inside an isolated evidence repository and writes nothing to the target repository.
- Never shell out to raw `git diff` on `refs/agent-snapshots/` to bypass the tool.
