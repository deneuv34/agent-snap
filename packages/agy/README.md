# @agent-snap/agy

Blink plugin for Antigravity CLI (`agy`). It requires Node 22.19 or later on `PATH`. The plugin is named `agent-snap`, matching the executable.

## Capabilities

- Takes a `session-start` baseline at `SessionStart` and prints `{}` on stdout so no extra step is injected. Antigravity finishes the hook before the first model call.
- Takes an `agent-stop` checkpoint at `Stop` and prints `{"decision":"allow"}` on stdout so the turn finishes cleanly. Both hooks are synchronous with a 60-second timeout, log status and failures to stderr, and always exit 0.
- Resolves the hook repository path from `cwd`, falling back to the first non-blank entry of `workspacePaths`.
- Runs a stdio MCP server (`agent-snap` in `mcp_config.json`) exposing `agent_snap_create(reason?, cwd?)`, `agent_snap_list(cwd?, limit?)`, `agent_snap_get(id, cwd?)`, `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)`, `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`, and `agent_snap_retention_report(offset?, cwd?)`.
- Queries `roots/list` after `notifications/initialized` (and refreshes on `notifications/roots/list_changed`) when the client advertises `capabilities.roots`. The first `file://` root URI becomes the default `cwd`, falling back to the server working directory when no root is available.
- Quotes repository paths, reasons, and origin values in tool text with double quotes and C escapes when they hold control characters, double quotes, or backslashes, so a file name cannot forge a line.
- Records host `agy` and source `session-start`, `agent-stop`, or `tool` on each snapshot. No session identifier is stored.
- Ships three Agent Skills under `skills/`: `agent-snap`, `agent-snap-review`, and `agent-snap-restore-plan`.

No MCP tool or hook restores working-tree files or deletes snapshot refs.

## Install

Build the repository and install the plugin into Antigravity CLI from a local checkout:

```sh
bun install && bun run build
agy plugin install packages/agy
```

You can also place a built copy in a workspace at `.agents/plugins/agent-snap`.

The package ships one self-contained bundle at `dist/main.js` with no runtime npm dependencies. Because `agy plugin install` copies plugin files without running `npm install`, `@agent-snap/core` is bundled inside `dist/main.js`.

Set `AGENT_SNAP_BIN` if the `agent-snap` Go binary is not on `PATH`.
