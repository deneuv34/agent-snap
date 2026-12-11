# @agent-snap/claude-code

Blink plugin for Claude Code. It needs Node 22.19 or later on `PATH`. The
plugin is named `agent-snap`, like the executable.

The plugin:

- takes a `session-start` baseline at `SessionStart` for startup, resume,
  clear, and fork, but not compact. Claude Code holds the first model
  response until the baseline finishes;
- takes an `agent-stop` snapshot at `Stop`, once per finished turn. The hook
  is synchronous, so the next turn never starts during a capture;
- runs a stdio MCP server with `agent_snap_create(reason?, cwd?)`,
  `agent_snap_list(cwd?, limit?)`, `agent_snap_get(id, cwd?)`,
  `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)`,
  `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`, and
  `agent_snap_retention_report(offset?, cwd?)`. The restore plan and the
  retention report are read-only. No tool restores, drops, or deletes. Tool
  text prints a path, a reason, or an origin value in double quotes with C
  escapes when it holds a control character, a double quote, or a backslash,
  so a file name cannot forge a line;
- records host `claude-code` and source `session-start`, `agent-stop`, or
  `tool` on each snapshot. No session identifier is stored;
- ships three Agent Skills under `skills/` in the plugin root, discovered by
  Claude Code automatically:
  - `agent-snap` for working-tree checkpoints and timeline inspection;
  - `agent-snap-review` for paged, FR-14 cited diff reviews;
  - `agent-snap-restore-plan` for read-only restore previews and namespace
    retention reports.

Claude Code names the tools `mcp__plugin_agent-snap_agent-snap__<tool>`, for
example `mcp__plugin_agent-snap_agent-snap__agent_snap_list`. Use those names
in permission rules.

Hooks print nothing on stdout, because Claude Code adds `SessionStart` stdout
to the model context. They always exit 0 and write failures to stderr, so a
session in a directory that is not a Git repository is never blocked.

## Install

From this repository's marketplace, once `@agent-snap/claude-code` is on npm:

```text
/plugin marketplace add deneuv34/agent-snap
/plugin install agent-snap@agent-snap

# Update marketplace metadata and the plugin
/plugin marketplace update agent-snap
/plugin update agent-snap@agent-snap
```

To install or update the `agent-snap` binary and the Claude Code plugin
together:

```sh
sh scripts/install.sh --harness claude-code
```

On Windows, run `.\scripts\install.ps1 -Harness claude-code`.

From a local build, for one session:

```sh
bun install && bun run build
claude --plugin-dir packages/claude-code
```

The package is one self-contained bundle, `dist/main.js`, with no runtime npm
dependencies. Claude Code copies a plugin into its cache and installs npm
dependencies only from a registry lockfile, so the bundle carries
`@agent-snap/core` inside.

Set `AGENT_SNAP_BIN` if the agent-snap Go binary is not on `PATH`. Claude
Code passes its environment to plugin hooks and MCP servers.
