# @agent-snap/opencode

Blink plugin for OpenCode 1.x (>= 1.18.18) and 2.x (>= 2.2.5). The package
name stays `@agent-snap/opencode`, so an existing OpenCode configuration keeps
working. See the repository README for full details.

- Baseline snapshot at `session.created` (promise tracked; failures are
  logged, never unhandled).
- Coalesced snapshot at `session.idle` (1.5 s burst window); `session.status`
  → `busy` cancels a pending idle snapshot and aborts one already in flight.
- `session.deleted` aborts in-flight work and forgets the session; idle for
  an unknown session is ignored (never falls back to the plugin directory).
- Events are rejected once the plugin starts closing; `dispose` is a shutdown
  barrier: flushes pending snapshots, aborts leftover work, and closes the Go
  subprocess.
- Tools: `agent_snap_create(reason?, cwd?)`, `agent_snap_list(cwd?, limit?)`,
  `agent_snap_get(id, cwd?)`,
  `agent_snap_diff(from, to, offset?, max_patch_bytes?, cwd?)`,
  `agent_snap_restore_plan(id, paths?, offset?, current_tree?, cwd?)`,
  `agent_snap_retention_report(offset?, cwd?)`. Every
  tool honours the caller's abort signal. `agent_snap_diff` returns one page of Git
  evidence and names the `offset` of the next page.
  `agent_snap_restore_plan` returns one page of a read-only restore plan,
  names the `offset` and `current_tree` of the next page, and ends with the
  `agent-snap restore` command for a person to apply from their own terminal
  (naming scope paths only when every path uses ASCII letters, digits, `.`,
  `_`, `/`, `@`, `+`, and `-` and does not start with `-`). No tool restores.
  `agent_snap_retention_report` returns one page of a read-only report of every
  snapshot namespace, names the `offset` of the next page, and ends with a line
  for the person. No tool deletes. Tool text prints a path, a
  reason, or an origin value in double quotes with C escapes when it holds a
  control character, a double quote, or a backslash, so a file name cannot
  forge a line.
- Every snapshot records host `opencode` and source `session-start`,
  `session-idle`, or `tool`. No session identifier is stored.
- Ships three Agent Skills under `skills/`: `agent-snap` (working-tree
  checkpoints and timeline inspection), `agent-snap-review` (paged, FR-14 cited
  diff reviews), and `agent-snap-restore-plan` (read-only restore previews and
  namespace retention reports). OpenCode 1.x discovers them automatically
  through the plugin's `config` hook (which appends the bundled `skills/`
  directory to `config.skills.paths`), and OpenCode 2.x registers them
  automatically during `setup` through `host.skill.transform`.

Enable in `opencode.json(c)`:

```jsonc
// OpenCode 2.x
{ "plugins": ["@agent-snap/opencode"] }

// OpenCode 1.x
{ "plugin": ["@agent-snap/opencode"] }
```

To install or update OpenCode configuration automatically, run
`sh scripts/install.sh --harness opencode` (or
`.\scripts\install.ps1 -Harness opencode` on Windows). The installer preserves
your existing `plugins` (2.x) or `plugin` (1.x) key in strict JSON
`opencode.json(c)` files. You can also update or pin the
`@agent-snap/opencode` entry in `opencode.json(c)` directly.

The entry's default export carries `server` for 1.x and `setup` for 2.x;
each host imports only its own adapter. On 2.x, tools that omit `cwd` use the
calling session's directory.

Set `AGENT_SNAP_BIN` if the `agent-snap` binary is not on `PATH`.
