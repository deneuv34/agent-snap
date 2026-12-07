---
name: agent-snap
description: Create, list, and inspect Blink zero-impact Git working-tree checkpoints in OpenCode before risky edits or while reviewing session history.
---

# Blink working-tree checkpoints

Use Blink checkpoints to record and inspect Git working-tree states without changing `HEAD`, the real Git index, branches, or working-tree files.

## Automatic lifecycle in OpenCode

The `@agent-snap/opencode` plugin records checkpoints automatically across the OpenCode session lifecycle:

- `session.created` creates a `session-start` baseline for the session directory.
- `session.idle` creates a `session-idle` checkpoint coalesced over a 1.5 s burst window.
- `session.status` transitioning to `busy` cancels any pending idle snapshot and aborts an idle capture already in flight.
- `session.deleted` cancels in-flight work for that session and removes its state.

Snapshots created by this plugin record host `opencode` and source `session-start`, `session-idle`, or `tool`. Treat `source` and `host` as caller-reported labels for display and filtering, not verified evidence.

## Tools

OpenCode exposes these tools from `@agent-snap/opencode`:

- `agent_snap_create` (`reason?`, `cwd?`) records the current working tree using a private scratch index outside the repository.
- `agent_snap_list` (`cwd?`, `limit?`) lists snapshots for the repository worktree, newest first. `limit` defaults to 20 and accepts integers from 1 through 100.
- `agent_snap_get` (`id`, `cwd?`) returns `commit`, `tree`, `parent`, `parent_id`, and up to 1000 `changed_files` for one snapshot ID.

When `cwd` is omitted, each tool defaults to the calling session directory on OpenCode 2.x and the tool context directory on OpenCode 1.x.

## Workflow

1. Call `agent_snap_create` with a short descriptive `reason` (such as `before refactor` or `before schema migration`) before risky edits, broad refactors, or commands that rewrite files.
2. Check `reused` in the result. When the working tree matches the latest snapshot tree, Blink reuses that snapshot (`reused: true`) instead of creating a duplicate commit.
3. Call `agent_snap_list` to find snapshot IDs before calling `agent_snap_get` or comparing two checkpoints.
4. Pass `cwd` explicitly whenever you target a different repository or a linked Git worktree. Each worktree has an isolated snapshot namespace, so a snapshot ID from another worktree returns not found (`-32001`).

## Safety rules

- Use Blink tools for all snapshot operations. Never run raw `git` commands against `refs/agent-snapshots/` and never construct hidden ref paths by hand.
- Never alter `HEAD`, branches, or the real Git index to capture or inspect checkpoints.
- Snapshots capture what `git add -A -- .` would stage and respect `.gitignore`. Ignored files are not captured.
- No Blink tool deletes snapshot refs or modifies working-tree files.
