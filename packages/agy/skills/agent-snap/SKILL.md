---
name: agent-snap
description: Use this skill when the user asks to create, list, or inspect Blink working-tree checkpoints or the snapshot timeline in Antigravity across the agy CLI, Antigravity IDE, and Antigravity App.
---

# Working-tree checkpoints with agent-snap

Use the `agent-snap` MCP server tools to record and inspect Git working-tree snapshots without changing `HEAD`, the real index, or normal branches.

## Automatic lifecycle checkpoints

Antigravity runs two synchronous plugin hooks across the agy CLI, Antigravity IDE, and Antigravity App when this plugin is active.

- `SessionStart` records a `session-start` baseline before the first model turn.
- `Stop` records an `agent-stop` checkpoint after each finished turn.

Both hooks log status to stderr and exit 0 so work outside a Git repository is never blocked.

## Workspace directory resolution

The `agent-snap` MCP server asks Antigravity for workspace roots via `roots/list` and uses the first `file://` root as the default `cwd`. Omit `cwd` to target the active workspace root, or pass an explicit `cwd` path when working in another repository or linked worktree.

## Tools and workflow

1. Call `agent_snap_list` with an optional `limit` (1 to 100, default 20) to view the timeline newest first.
2. Call `agent_snap_create` with a short `reason` before a risky refactor or at a milestone. If the working tree matches the latest snapshot, Blink returns the existing snapshot with `reused: true` and writes no duplicate commit.
3. Call `agent_snap_get` with an `id` from `agent_snap_list` or `agent_snap_create` to inspect its commit, tree, parent, origin, and changed files.

## Safety rules

- Snapshots are isolated per Git worktree under hidden refs in `refs/agent-snapshots/`. An identifier from one worktree is never returned in another worktree.
- Never run raw Git commands to read, write, move, or delete refs under `refs/agent-snapshots/`.
- Never alter `HEAD`, the real Git index, or normal branches to simulate a checkpoint.
- No MCP tool restores working-tree files or deletes snapshot refs.
