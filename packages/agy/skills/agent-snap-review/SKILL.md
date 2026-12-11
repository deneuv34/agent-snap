---
name: agent-snap-review
description: Use this skill when the user asks to review, compare, or audit changes between two Blink working-tree snapshots using evidence-backed Git hunks in Antigravity across the agy CLI, Antigravity IDE, and Antigravity App.
---

# Evidence-backed snapshot diff review

Use `agent_snap_list` and `agent_snap_diff` from the `agent-snap` MCP server to compare two snapshots and ground every review finding in exact Git hunk headers.

## Workflow

1. Call `agent_snap_list` to find the `from` and `to` snapshot IDs. Pass explicit `cwd` only when targeting a repository other than the default workspace root.
2. Call `agent_snap_diff` with `from` and `to`. The diff runs in a private read-only evidence repository, so working-tree state, attributes, Git configuration, and replace refs cannot alter the hunks.
3. If the output ends with `Call agent_snap_diff with offset <n>`, call `agent_snap_diff` again with that `offset` until you have inspected every file needed for the review.
4. If a file is marked `Patch truncated` and names a `max_patch_bytes` budget (up to `1048576`), call `agent_snap_diff` with that `offset` and `max_patch_bytes` to read the whole file patch. Files larger than `1048576` bytes cannot be shown whole.

## Citation and evidence rules

- Keep raw Git evidence separate from your review conclusions. Report observed changes first, then state risks or questions separately.
- Cite every finding using the exact FR-14 form `<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@`. When `agent_snap_diff` prints a path in double quotes, copy that quoted form into the citation.
- Lines not shown on an `agent_snap_diff` page are not evidence. Never guess or cite unseen lines, deferred files, or binary contents as confirmed findings.
- Do not modify files, refs, or Git configuration while reviewing. `agent_snap_diff` is strictly read-only.
