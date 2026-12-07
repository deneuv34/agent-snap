import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  SnapRetentionReportUnsupportedError,
  type SnapDiff,
  type SnapDiffFile,
  type SnapLike,
  type SnapRestorePlan,
  type SnapRetentionReport,
  type SnapSnapshot,
} from "@agent-snap/core"
import { createMcpServer, MAX_LINE_BYTES, PLUGIN_VERSION, splitLines } from "../src/mcp.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const snapshot = (reason: string, extra: Partial<SnapSnapshot> = {}): SnapSnapshot => ({
  id: "20261028T120000.000000000Z-0123456789ab",
  commit: "0123456789ab",
  reason,
  created_at: "2026-10-28T12:00:00Z",
  ...extra,
})

interface Call {
  method: keyof SnapLike
  cwd: string
  args: unknown[]
  signal?: AbortSignal
}

type ClientOptions = {
  fail?: Error
  hold?: boolean
  results?: Partial<Record<keyof SnapLike, unknown>>
  cwd?: string
  rootsTimeoutMs?: number
}

function fakeClient(options: ClientOptions = {}) {
  const calls: Call[] = []
  let closes = 0
  const settle = <T>(signal: AbortSignal | undefined, value: T) =>
    new Promise<T>((resolve, reject) => {
      if (options.fail) return reject(options.fail)
      if (!options.hold) return resolve(value)
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
    })
  const result = <T>(method: keyof SnapLike, fallback: T): T => (options.results?.[method] as T | undefined) ?? fallback
  const client: SnapLike = {
    create(cwd, reason, signal, origin) {
      calls.push({ method: "create", cwd, args: [reason, origin], signal })
      return settle(signal, result("create", snapshot(reason ?? "manual", { changed_files: ["src/a.ts"], reused: false })))
    },
    list(cwd, limit, signal) {
      calls.push({ method: "list", cwd, args: [limit], signal })
      return settle(signal, result("list", [snapshot("session-start", { source: "session-start", host: "agy" }), snapshot("agent-stop", { reused: true })]))
    },
    get(cwd, id, signal) {
      calls.push({ method: "get", cwd, args: [id], signal })
      return settle(signal, result("get", { ...snapshot("tool"), tree: "4b825dc642cb", changed_files: [] }))
    },
    diff(cwd, from, to, page, signal) {
      calls.push({ method: "diff", cwd, args: [from, to, page], signal })
      return settle(signal, result("diff", emptyDiff))
    },
    restorePlan(cwd, id, optionsArg, signal) {
      calls.push({ method: "restorePlan", cwd, args: [id, optionsArg], signal })
      return settle(signal, result("restorePlan", emptyPlan))
    },
    retentionReport(cwd, offset, signal) {
      calls.push({ method: "retentionReport", cwd, args: [offset], signal })
      return settle(signal, result("retentionReport", emptyRetention))
    },
    async close() {
      closes += 1
    },
  }
  return { client, calls, closes: () => closes }
}

function harness(options: ClientOptions = {}) {
  const fake = fakeClient(options)
  const out: Array<Record<string, unknown>> = []
  const server = createMcpServer({
    client: fake.client,
    cwd: options.cwd ?? "/plugin-root",
    write: (line) => out.push(JSON.parse(line)),
    rootsTimeoutMs: options.rootsTimeoutMs,
  })
  const send = (message: Record<string, unknown>) => server.receive(JSON.stringify({ jsonrpc: "2.0", ...message }))
  return { ...fake, out, server, send }
}

const callTool = (id: number, name: string, args?: unknown) => ({
  id,
  method: "tools/call",
  params: args === undefined ? { name } : { name, arguments: args },
})

type ToolReply = { result: { isError?: boolean; content: Array<{ type: string; text: string }> } }

async function toolText(results: ClientOptions["results"], name: string, args: Record<string, unknown>): Promise<string> {
  const h = harness({ results })
  h.send(callTool(1, name, args))
  await sleep(0)
  const reply = h.out[0] as ToolReply
  assert.notEqual(reply.result.isError, true, reply.result.content[0]?.text)
  return reply.result.content[0]?.text ?? ""
}

const textOf = (message: Record<string, unknown> | undefined) => (message as ToolReply).result.content[0]?.text

const fromID = "20261029T101500.123456789Z-1a2b3c4d5e6f"
const toID = "20261029T104200.987654321Z-9f8e7d6c5b4a"
const planTree = "9c1e7a3f00000000000000000000000000000000"
const planSnapshot = { id: fromID, commit: "1a2b3c4d5e6f0000000000000000000000000000", tree: "7f3e9b2a00000000000000000000000000000000" }
const sides = { from: { id: fromID, commit: planSnapshot.commit }, to: { id: toID, commit: "9f8e7d6c5b4a0000000000000000000000000000" } }
const citation = "Cite a finding as `<path> @@ -a,b +c,d @@` from this output. Lines not shown here are not evidence."
const planNotice = "This plan changed nothing. This release cannot apply a restore."
const retentionNotice = "This report changed nothing. A person can drop one namespace from their own terminal with `agent-snap drop <namespace> --digest <digest>`."

const emptyDiff: SnapDiff = { ...sides, offset: 0, totals: { files: 0, additions: 0, deletions: 0 }, files: [] }
const emptyPlan: SnapRestorePlan = {
  snapshot: planSnapshot,
  current_tree: planTree,
  result_tree: planSnapshot.tree,
  applicable: true,
  blockers: [],
  unmatched: [],
  offset: 0,
  totals: { entries: 0, create: 0, modify: 0, type_change: 0, delete: 0, staged: 0, unstaged: 0, untracked: 0, blocked: 0 },
  entries: [],
}
const emptyRetention: SnapRetentionReport = { offset: 0, totals: { namespaces: 0, refs: 0, other: 0 }, namespaces: [] }

test("initialize answers with the requested protocol version when supported, else the latest", () => {
  const h = harness()
  h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } })
  h.send({ id: 2, method: "initialize", params: { protocolVersion: "2099-01-01", capabilities: {} } })
  const [first, second] = h.out as Array<{ result: { protocolVersion: string; capabilities: unknown; serverInfo: unknown } }>
  assert.equal(first.result.protocolVersion, "2025-06-18")
  assert.equal(second.result.protocolVersion, "2025-11-25")
  assert.deepEqual(first.result.capabilities, { tools: {} })
  assert.deepEqual(first.result.serverInfo, { name: "agent-snap", version: PLUGIN_VERSION })
})

test("notifications get no response when roots are unsupported; ping and server/discover respond", () => {
  const h = harness()
  h.send({ id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } })
  h.send({ method: "notifications/initialized" })
  h.send({ method: "notifications/roots/list_changed" })
  h.send({ method: "notifications/unknown" })
  h.send({ id: 1, method: "ping" })
  h.send({ id: 2, method: "server/discover" })
  assert.deepEqual(h.out.slice(1), [
    { jsonrpc: "2.0", id: 1, result: {} },
    { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "method not found: server/discover" } },
  ])
})

test("non-object capabilities.roots stays unsupported and does not query roots/list", () => {
  for (const roots of [null, true, [], "yes"]) {
    const h = harness()
    h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots } } })
    h.send({ method: "notifications/initialized" })
    assert.equal(h.out.length, 1)
  }
})

test("roots/list handshake resolves workspace cwd, awaits pending roots, and decodes percent-encoded file URIs", async () => {
  const h = harness({ cwd: "/plugin-root" })
  const workspace = resolve("/tmp/agent snap workspace/repo one")
  h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } } })
  h.send({ method: "notifications/initialized" })

  assert.equal(h.out.length, 2)
  const rootsReq = h.out[1] as { id: string; method: string; params: Record<string, unknown> }
  assert.equal(rootsReq.method, "roots/list")
  assert.deepEqual(rootsReq.params, {})
  assert.match(rootsReq.id, /^agent-snap-roots-\d+$/)

  h.send(callTool(2, "agent_snap_list"))
  await sleep(0)
  assert.equal(h.calls.length, 0, "tools/call without cwd waits for pending roots/list")

  h.send({
    id: rootsReq.id,
    result: {
      roots: [
        { uri: "https://example.com/not-a-file" },
        { uri: "not a url" },
        { uri: pathToFileURL(workspace).href, name: "workspace" },
      ],
    },
  })
  await sleep(0)

  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].cwd, workspace)
  assert.equal(h.out.length, 3, "JSON-RPC response to roots/list must never emit -32600")
  assert.equal((h.out[2] as { id: number }).id, 2)
})

test("explicit cwd bypasses pending roots/list immediately", async () => {
  const h = harness({ cwd: "/plugin-root", rootsTimeoutMs: 5000 })
  h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } } })
  h.send({ method: "notifications/initialized" })

  h.send(callTool(2, "agent_snap_list", { cwd: "/explicit-repo" }))
  await sleep(0)

  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].cwd, "/explicit-repo")
  assert.equal((h.out[2] as { id: number }).id, 2)
  await h.server.close()
})

test("notifications/roots/list_changed refreshes the workspace root for subsequent calls", async () => {
  const h = harness({ cwd: "/plugin-root" })
  h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } } })
  h.send({ method: "notifications/initialized" })
  const firstReq = h.out[1] as { id: string }
  h.send({ id: firstReq.id, result: { roots: [{ uri: pathToFileURL(resolve("/tmp/ws-a")).href }] } })

  h.send(callTool(2, "agent_snap_list"))
  await sleep(0)
  assert.equal(h.calls[0].cwd, resolve("/tmp/ws-a"))

  h.send({ method: "notifications/roots/list_changed" })
  const secondReq = h.out.at(-1) as { id: string; method: string }
  assert.equal(secondReq.method, "roots/list")
  assert.notEqual(secondReq.id, firstReq.id)

  h.send(callTool(3, "agent_snap_list"))
  await sleep(0)
  assert.equal(h.calls.length, 1)

  h.send({ id: secondReq.id, result: { roots: [{ uri: pathToFileURL(resolve("/tmp/ws-b")).href }] } })
  await sleep(0)
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[1].cwd, resolve("/tmp/ws-b"))
})

test("a superseding notifications/roots/list_changed resolves earlier waiters with the newer root and ignores stale responses", async () => {
  const h = harness({ cwd: "/plugin-root" })
  h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } } })
  h.send({ method: "notifications/initialized" })
  const firstReq = h.out[1] as { id: string }

  h.send(callTool(2, "agent_snap_list"))
  h.send({ method: "notifications/roots/list_changed" })
  const secondReq = h.out[2] as { id: string }

  h.send({ id: firstReq.id, result: { roots: [{ uri: pathToFileURL(resolve("/tmp/stale")).href }] } })
  await sleep(0)
  assert.equal(h.calls.length, 0, "stale roots response must be ignored")

  h.send({ id: secondReq.id, result: { roots: [{ uri: pathToFileURL(resolve("/tmp/fresh")).href }] } })
  await sleep(0)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].cwd, resolve("/tmp/fresh"))
})

test("roots fallback handles empty roots, JSON-RPC errors, timeout, and unmatched responses without emitting -32600", async () => {
  {
    const h = harness({ cwd: "/fallback-empty" })
    h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } } })
    h.send({ method: "notifications/initialized" })
    const req = h.out[1] as { id: string }
    h.send({ id: req.id, result: { roots: [] } })
    h.send({ id: "unmatched-response", result: {} })
    h.send({ id: "unmatched-error", error: { code: -32000, message: "ignored" } })
    h.send(callTool(2, "agent_snap_list"))
    await sleep(0)
    assert.equal(h.calls[0].cwd, "/fallback-empty")
    assert.equal(h.out.length, 3)
  }

  {
    const h = harness({ cwd: "/fallback-error" })
    h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } } })
    h.send({ method: "notifications/initialized" })
    const req1 = h.out[1] as { id: string }
    h.send({ id: req1.id, error: { code: -32601, message: "roots not implemented" } })
    h.send(callTool(2, "agent_snap_list"))
    await sleep(0)
    assert.equal(h.calls[0].cwd, "/fallback-error")

    h.send({ method: "notifications/roots/list_changed" })
    const req2 = h.out.at(-1) as { id: string }
    h.send({ id: req2.id, result: { roots: [{ uri: pathToFileURL(resolve("/tmp/known")).href }] } })
    h.send({ method: "notifications/roots/list_changed" })
    const req3 = h.out.at(-1) as { id: string }
    h.send({ id: req3.id, error: { code: -32603, message: "temporary failure" } })
    h.send(callTool(3, "agent_snap_list"))
    await sleep(0)
    assert.equal(h.calls[1].cwd, resolve("/tmp/known"))
  }

  {
    const h = harness({ cwd: "/fallback-timeout", rootsTimeoutMs: 25 })
    h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } } })
    h.send({ method: "notifications/initialized" })
    h.send(callTool(2, "agent_snap_list"))
    await sleep(60)
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].cwd, "/fallback-timeout")
  }
})

test("notifications/cancelled aborts a call waiting on pending roots/list without calling client", async () => {
  const h = harness({ cwd: "/plugin-root", rootsTimeoutMs: 5000 })
  h.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } } })
  h.send({ method: "notifications/initialized" })
  const req = h.out[1] as { id: string }

  h.send(callTool(9, "agent_snap_list"))
  h.send({ method: "notifications/cancelled", params: { requestId: 9, reason: "user cancel" } })
  h.send({ id: req.id, result: { roots: [{ uri: pathToFileURL(resolve("/tmp/ws")).href }] } })
  await sleep(0)

  assert.equal(h.calls.length, 0)
  assert.equal(h.out.length, 2)
})

test("malformed lines get a parse or invalid-request error and blank lines are skipped", () => {
  const h = harness()
  h.server.receive("")
  h.server.receive("{oops")
  h.server.receive("[]")
  h.server.receive(JSON.stringify({ jsonrpc: "2.0", id: 3 }))
  assert.deepEqual(h.out, [
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
    { jsonrpc: "2.0", id: 3, error: { code: -32600, message: "invalid request" } },
  ])
})

type Schema = {
  required?: string[]
  additionalProperties: boolean
  properties: Record<string, { type: string; minimum?: number; maximum?: number; minItems?: number; maxItems?: number; items?: unknown }>
}

function listedTools(): Map<string, Schema> {
  const h = harness()
  h.send({ id: 1, method: "tools/list" })
  const tools = (h.out[0] as { result: { tools: Array<{ name: string; inputSchema: Schema }> } }).result.tools
  return new Map(tools.map((tool) => [tool.name, tool.inputSchema]))
}

test("tools/list advertises the six read-only tools and create, with closed schemas and their required arguments", () => {
  const tools = listedTools()
  assert.deepEqual(
    [...tools.keys()],
    ["agent_snap_create", "agent_snap_list", "agent_snap_get", "agent_snap_diff", "agent_snap_restore_plan", "agent_snap_retention_report"],
  )
  for (const schema of tools.values()) {
    assert.equal(schema.additionalProperties, false)
    assert.equal(schema.properties.cwd?.type, "string")
  }
  assert.deepEqual(
    [...tools].map(([name, schema]) => [name, schema.required]),
    [
      ["agent_snap_create", undefined],
      ["agent_snap_list", undefined],
      ["agent_snap_get", ["id"]],
      ["agent_snap_diff", ["from", "to"]],
      ["agent_snap_restore_plan", ["id"]],
      ["agent_snap_retention_report", undefined],
    ],
  )
})

test("tool schemas bound limit, offset, max_patch_bytes, and paths as the other hosts do", () => {
  const tools = listedTools()
  const bounds = (tool: string, key: string) => {
    const property = tools.get(tool)?.properties[key]
    return [property?.type, property?.minimum ?? property?.minItems, property?.maximum ?? property?.maxItems]
  }
  assert.deepEqual(bounds("agent_snap_list", "limit"), ["integer", 1, 100])
  assert.deepEqual(bounds("agent_snap_diff", "offset"), ["integer", 0, 2147483647])
  assert.deepEqual(bounds("agent_snap_diff", "max_patch_bytes"), ["integer", 1024, 1048576])
  assert.deepEqual(bounds("agent_snap_restore_plan", "paths"), ["array", 1, 100])
  assert.deepEqual(tools.get("agent_snap_restore_plan")?.properties.paths?.items, { type: "string" })
  assert.deepEqual(bounds("agent_snap_restore_plan", "offset"), ["integer", 0, 2147483647])
  assert.equal(tools.get("agent_snap_restore_plan")?.properties.current_tree?.type, "string")
  assert.deepEqual(bounds("agent_snap_retention_report", "offset"), ["integer", 0, 2147483647])
})

test("the server lists no tool that restores, drops, or deletes", () => {
  assert.deepEqual([...listedTools().keys()].filter((name) => /restore$|apply|drop|delete|prune|remove/i.test(name)), [])
})

test("agent_snap_create defaults cwd to deps.cwd when roots are unsupported and sends tool source and agy host", async () => {
  const h = harness({ cwd: "/project" })
  h.send(callTool(1, "agent_snap_create"))
  await sleep(0)
  assert.deepEqual(
    h.calls.map(({ method, cwd, args }) => ({ method, cwd, args })),
    [{ method: "create", cwd: "/project", args: ["manual", { source: "tool", host: "agy" }] }],
  )
  assert.deepEqual(h.out, [
    {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: "Snapshot 20261028T120000.000000000Z-0123456789ab created\ncommit: 0123456789ab\nreason: manual\nchanged files:\n  src/a.ts",
          },
        ],
      },
    },
  ])
})

test("every tool passes cwd, its arguments, and options only when given, with a signal", async () => {
  const h = harness({ cwd: "/project" })
  const calls: Array<[string, Record<string, unknown>]> = [
    ["agent_snap_create", { reason: "before refactor", cwd: "/other" }],
    ["agent_snap_list", { cwd: "/other", limit: 5 }],
    ["agent_snap_list", {}],
    ["agent_snap_get", { id: fromID }],
    ["agent_snap_diff", { from: fromID, to: toID }],
    ["agent_snap_diff", { from: fromID, to: toID, cwd: "/other", offset: 0, max_patch_bytes: 2048 }],
    ["agent_snap_restore_plan", { id: fromID }],
    ["agent_snap_restore_plan", { id: fromID, cwd: "/other", paths: ["src", "docs"], offset: 200, current_tree: planTree }],
    ["agent_snap_retention_report", {}],
    ["agent_snap_retention_report", { cwd: "/other", offset: 0 }],
  ]
  calls.forEach(([name, args], index) => h.send(callTool(index + 1, name, args)))
  await sleep(0)
  assert.deepEqual(
    h.calls.map(({ method, cwd, args }) => ({ method, cwd, args })),
    [
      { method: "create", cwd: "/other", args: ["before refactor", { source: "tool", host: "agy" }] },
      { method: "list", cwd: "/other", args: [5] },
      { method: "list", cwd: "/project", args: [20] },
      { method: "get", cwd: "/project", args: [fromID] },
      { method: "diff", cwd: "/project", args: [fromID, toID, {}] },
      { method: "diff", cwd: "/other", args: [fromID, toID, { offset: 0, maxPatchBytes: 2048 }] },
      { method: "restorePlan", cwd: "/project", args: [fromID, {}] },
      { method: "restorePlan", cwd: "/other", args: [fromID, { paths: ["src", "docs"], offset: 200, currentTree: planTree }] },
      { method: "retentionReport", cwd: "/project", args: [undefined] },
      { method: "retentionReport", cwd: "/other", args: [0] },
    ],
  )
  for (const call of h.calls) assert.ok(call.signal instanceof AbortSignal)
  assert.equal(h.out.length, calls.length)
})

test("agent_snap_list shows a stored origin and omits an absent one", async () => {
  assert.equal(
    await toolText(undefined, "agent_snap_list", {}),
    "1. 20261028T120000.000000000Z-0123456789ab — session-start — 2026-10-28T12:00:00Z — session-start via agy\n" +
      "2. 20261028T120000.000000000Z-0123456789ab — agent-stop — 2026-10-28T12:00:00Z (reused)",
  )
})

test("agent_snap_get describes the snapshot with its origin and parent", async () => {
  const detail = { ...snapshot("tool", { source: "tool", host: "agy" }), tree: "4b825dc642cb", parent: "fedcba987654", parent_id: toID, changed_files: ["src/a.ts"] }
  assert.equal(
    await toolText({ get: detail }, "agent_snap_get", { id: detail.id }),
    [
      "Snapshot 20261028T120000.000000000Z-0123456789ab",
      "commit: 0123456789ab",
      "tree: 4b825dc642cb",
      "reason: tool",
      "origin: tool via agy",
      "created: 2026-10-28T12:00:00Z",
      `parent: fedcba987654 (snapshot ${toID})`,
      "changed files:",
      "  src/a.ts",
    ].join("\n"),
  )
})

const file = (change: Partial<SnapDiffFile>): SnapDiffFile => ({
  status: "modified",
  path: "x",
  old_mode: "100644",
  new_mode: "100644",
  old_oid: "83db48f80000",
  new_oid: "8792505e0000",
  additions: 0,
  deletions: 0,
  patch: "deferred",
  hunks: [],
  ...change,
})

const diffPageFixture: SnapDiff = {
  ...sides,
  offset: 10,
  next_offset: 15,
  totals: { files: 30, additions: 40, deletions: 9 },
  files: [
    file({
      path: "src/server.go",
      additions: 2,
      patch: "full",
      hunks: [{ old_start: 88, old_lines: 2, new_start: 88, new_lines: 4, section: "func dispatch() {", text: ' \tcase "snapshot.get":\n+\tcase "snapshot.diff":\n+\t\treturn diffSnapshots()\n \tdefault:\n' }],
    }),
    file({ status: "renamed", path: "src/util.go", old_path: "src/helpers.go", similarity: 92, additions: 1, deletions: 1, patch: "full", hunks: [{ old_start: 3, old_lines: 1, new_start: 3, new_lines: 1, text: "-old\n+new\n" }] }),
    file({ status: "added", path: "assets/logo.png", old_mode: undefined, old_oid: undefined, patch: "binary" }),
    file({ status: "added", path: "docs/caf.md", old_mode: undefined, old_oid: undefined, additions: 2, patch: "full", lossy: true, hunks: [{ old_start: 0, old_lines: 0, new_start: 1, new_lines: 2, text: "+hello\n\\ No newline at end of file\n" }] }),
    file({ path: "src/big.go", additions: 120, deletions: 30, patch: "truncated", patch_bytes: 4096, hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 2, section: "package big", text: " package big\n+// generated\n" }] }),
    file({ path: "src/later.go", additions: 3, deletions: 1 }),
    file({ status: "deleted", path: "old.txt", new_mode: undefined, new_oid: undefined, deletions: 4 }),
  ],
}

test("agent_snap_diff renders full, renamed, binary, lossy, truncated, and deferred files", async () => {
  assert.equal(
    await toolText({ diff: diffPageFixture }, "agent_snap_diff", { from: fromID, to: toID }),
    [
      "Git evidence: snapshot diff (read-only)",
      `from ${fromID}`,
      `to   ${toID}`,
      "30 files changed, +40 -9. Files 11-17 of 30.",
      "",
      "11  modified  src/server.go  +2 -0",
      "12  renamed  src/util.go <- src/helpers.go (92%)  +1 -1",
      "13  added  assets/logo.png  binary",
      "14  added  docs/caf.md  +2 -0",
      "15  modified  src/big.go  +120 -30",
      "16  modified  src/later.go  +3 -1",
      "17  deleted  old.txt  +0 -4",
      "",
      "== 11 src/server.go",
      "@@ -88,2 +88,4 @@ func dispatch() {",
      ' \tcase "snapshot.get":',
      '+\tcase "snapshot.diff":',
      "+\t\treturn diffSnapshots()",
      " \tdefault:",
      "== 12 src/util.go",
      "@@ -3,1 +3,1 @@",
      "-old",
      "+new",
      "== 14 docs/caf.md (non-UTF-8 bytes shown as U+FFFD)",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "\\ No newline at end of file",
      "== 15 src/big.go",
      "@@ -1,1 +1,2 @@ package big",
      " package big",
      "+// generated",
      "Patch truncated. Call agent_snap_diff with offset 14 and max_patch_bytes 4096 to see this file whole.",
      "",
      "Hunks from file 16 on are not shown. Call agent_snap_diff with offset 15.",
      "",
      citation,
    ].join("\n"),
  )
  assert.equal(
    await toolText({ diff: emptyDiff }, "agent_snap_diff", { from: fromID, to: toID }),
    ["Git evidence: snapshot diff (read-only)", `from ${fromID}`, `to   ${toID}`, "No files changed.", "", citation].join("\n"),
  )
})

const side = (oid: string, mode = "100644") => ({ mode, oid })

test("agent_snap_restore_plan lists blockers, unmatched paths, flags, and the next page, and says it changed nothing", async () => {
  const plan: SnapRestorePlan = {
    snapshot: planSnapshot,
    paths: ["src", "docs/missing"],
    current_tree: planTree,
    applicable: false,
    blockers: ["operation_in_progress"],
    unmatched: ["docs/missing"],
    offset: 0,
    next_offset: 2,
    totals: { entries: 3, create: 1, modify: 1, type_change: 1, delete: 0, staged: 1, unstaged: 1, untracked: 1, blocked: 1 },
    entries: [
      { path: "src/a.go", action: "modify", current: side("8792505e"), target: side("83db48f8"), staged: true, unstaged: true, blocker: "index_flag" },
      { path: "src/b.go", action: "type_change", current: side("8792505e"), target: side("a1b2c3d4", "120000"), untracked: true },
    ],
  }
  assert.equal(
    await toolText({ restorePlan: plan }, "agent_snap_restore_plan", { id: fromID, paths: ["src", "docs/missing"] }),
    [
      "Git evidence: restore plan (read-only)",
      `snapshot ${fromID}`,
      "scope: paths",
      "  src",
      "  docs/missing",
      `current_tree ${planTree}`,
      "applicable: no",
      "repository blockers:",
      "  operation_in_progress",
      "unmatched paths:",
      "  docs/missing",
      "3 entries: 1 create, 1 modify, 1 type_change, 0 delete. 1 staged, 1 unstaged, 1 untracked, 1 blocked.",
      "Entries 1-2 of 3.",
      "",
      "1  modify  src/a.go  flags: staged, unstaged  blocker: index_flag",
      "2  type_change  src/b.go  flags: untracked",
      "",
      `Entries from 3 on are not shown. Call agent_snap_restore_plan with the same id and paths, offset 2, and current_tree ${planTree}.`,
      "",
      planNotice,
    ].join("\n"),
  )
  assert.equal(
    await toolText({ restorePlan: emptyPlan }, "agent_snap_restore_plan", { id: fromID }),
    [
      "Git evidence: restore plan (read-only)",
      `snapshot ${fromID}`,
      "scope: whole tree",
      `current_tree ${planTree}`,
      "applicable: yes",
      "0 entries: 0 create, 0 modify, 0 type_change, 0 delete. 0 staged, 0 unstaged, 0 untracked, 0 blocked.",
      "No entries.",
      "",
      planNotice,
    ].join("\n"),
  )
})

const retentionOldest = { id: "20260301T090000.000000000Z-0a1b2c3d4e5f", created_at: "2026-03-01T09:00:00Z" }
const retentionNewest = { id: "20261103T170000.000000000Z-5d6e7f8a9b0c", created_at: "2026-11-03T17:00:00Z" }
const retentionReport: SnapRetentionReport = {
  offset: 0,
  next_offset: 1,
  totals: { namespaces: 2, refs: 815, other: 0 },
  namespaces: [
    {
      namespace: "690ea131b35b63a0",
      current: true,
      worktree: "/home/dev/app",
      refs: 813,
      snapshots: 812,
      broken: 0,
      oldest: retentionOldest,
      newest: retentionNewest,
      latest: "commit",
      digest: "3f1c9a0e".padEnd(64, "0"),
    },
  ],
}

test("agent_snap_retention_report renders a namespace and the next page, and ends with the line for the person", async () => {
  const text = await toolText({ retentionReport }, "agent_snap_retention_report", {})
  assert.equal(
    text,
    [
      "Git evidence: retention report (read-only)",
      "2 namespaces, 815 refs, 0 other refs outside any namespace.",
      "Namespaces 1-1 of 2.",
      "",
      "namespace 690ea131b35b63a0 (current)",
      "  worktree: /home/dev/app",
      "  refs: 813, snapshots: 812, broken: 0",
      `  oldest: ${retentionOldest.id} ${retentionOldest.created_at}`,
      `  newest: ${retentionNewest.id} ${retentionNewest.created_at}`,
      "  latest: commit",
      `  digest: ${"3f1c9a0e".padEnd(64, "0")}`,
      "",
      "Namespaces from 2 on are not shown. Call agent_snap_retention_report with offset 1.",
      "",
      retentionNotice,
    ].join("\n"),
  )
  for (const report of [retentionReport, emptyRetention]) {
    const lines = (await toolText({ retentionReport: report }, "agent_snap_retention_report", {})).split("\n")
    assert.equal(lines.at(-1), retentionNotice)
    assert.doesNotMatch(lines.slice(0, -1).join("\n"), /\bdrop\b/i, "only the last line names the drop command")
  }
  assert.doesNotMatch(retentionNotice, /\b(run|execute|invoke|call)\b/i)
})

test("agent_snap_retention_report shows the person why an old binary cannot report", async () => {
  const h = harness({ fail: new SnapRetentionReportUnsupportedError() })
  h.send(callTool(1, "agent_snap_retention_report", {}))
  await sleep(0)
  assert.deepEqual(h.out, [
    { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "the installed agent-snap cannot report retention; upgrade agent-snap" }] } },
  ])
})

test("unknown tools are a protocol error; arguments outside a tool's schema are a tool error that never reaches the client", async () => {
  const h = harness()
  const bad: Array<[string, unknown, string]> = [
    ["agent_snap_create", { reason: "x", force: true }, "unknown argument: force"],
    ["agent_snap_create", { cwd: 7 }, "argument must be a string: cwd"],
    ["agent_snap_create", [], "arguments must be an object"],
    ["agent_snap_create", null, "arguments must be an object"],
    ["agent_snap_list", { limit: "5" }, "argument must be an integer between 1 and 100: limit"],
    ...[0, -5, 2.5, 101].map((limit): [string, unknown, string] => ["agent_snap_list", { limit }, "argument must be an integer between 1 and 100: limit"]),
    ["agent_snap_get", {}, "missing argument: id"],
    ["agent_snap_get", { id: 5 }, "argument must be a string: id"],
    ["agent_snap_diff", { from: fromID }, "missing argument: to"],
    ["agent_snap_diff", { from: fromID, to: toID, offset: -1 }, "argument must be an integer between 0 and 2147483647: offset"],
    ["agent_snap_diff", { from: fromID, to: toID, offset: 2147483648 }, "argument must be an integer between 0 and 2147483647: offset"],
    ["agent_snap_diff", { from: fromID, to: toID, max_patch_bytes: 1023 }, "argument must be an integer between 1024 and 1048576: max_patch_bytes"],
    ["agent_snap_diff", { from: fromID, to: toID, max_patch_bytes: 1048577 }, "argument must be an integer between 1024 and 1048576: max_patch_bytes"],
    ["agent_snap_restore_plan", { paths: ["src"] }, "missing argument: id"],
    ["agent_snap_restore_plan", { id: fromID, paths: [] }, "argument must be an array of 1 to 100 strings: paths"],
    ["agent_snap_restore_plan", { id: fromID, paths: Array.from({ length: 101 }, (_, i) => `f${i}`) }, "argument must be an array of 1 to 100 strings: paths"],
    ["agent_snap_restore_plan", { id: fromID, paths: ["src", 3] }, "argument must be an array of 1 to 100 strings: paths"],
    ["agent_snap_restore_plan", { id: fromID, paths: "src" }, "argument must be an array of 1 to 100 strings: paths"],
    ["agent_snap_restore_plan", { id: fromID, current_tree: null }, "argument must be a string: current_tree"],
    ["agent_snap_retention_report", { offset: 1.5 }, "argument must be an integer between 0 and 2147483647: offset"],
    ["agent_snap_retention_report", { limit: 5 }, "unknown argument: limit"],
    ["agent_snap_retention_report", { toString: "x" }, "unknown argument: toString"],
  ]
  h.send(callTool(0, "agent_snap_restore", {}))
  bad.forEach(([name, args], index) => h.send(callTool(index + 1, name, args)))
  await sleep(0)
  assert.equal(h.calls.length, 0)
  assert.deepEqual(h.out[0], { jsonrpc: "2.0", id: 0, error: { code: -32602, message: "unknown tool: agent_snap_restore" } })
  assert.deepEqual(
    h.out.slice(1).map((message) => [(message as ToolReply).result.isError, textOf(message)]),
    bad.map(([, , error]) => [true, error]),
  )
})

test("client failures come back as tool errors", async () => {
  const h = harness({ fail: new Error("param must be a non-empty string: cwd") })
  h.send(callTool(1, "agent_snap_create", { cwd: "  " }))
  await sleep(0)
  assert.deepEqual(h.out, [
    {
      jsonrpc: "2.0",
      id: 1,
      result: { isError: true, content: [{ type: "text", text: "param must be a non-empty string: cwd" }] },
    },
  ])
})

test("notifications/cancelled aborts the matching call and suppresses its response", async () => {
  const h = harness({ hold: true })
  h.send(callTool(7, "agent_snap_restore_plan", { id: fromID }))
  await sleep(0)
  h.send({ method: "notifications/cancelled", params: { requestId: 7, reason: "user interrupt" } })
  await sleep(0)
  assert.equal(h.calls[0].signal?.aborted, true)
  assert.deepEqual(h.out, [])
})

test("close aborts in-flight calls, settles pending roots timers, closes the client once, and refuses new calls", async () => {
  const h = harness({ hold: true, rootsTimeoutMs: 60_000 })
  h.send({ id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } } })
  h.send({ method: "notifications/initialized" })
  h.send(callTool(1, "agent_snap_create"))
  h.send(callTool(2, "agent_snap_create", { cwd: "/explicit" }))
  await sleep(0)

  await Promise.all([h.server.close(), h.server.close()])
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].signal?.aborted, true)
  assert.equal(h.closes(), 1)

  h.send(callTool(3, "agent_snap_list"))
  await sleep(0)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.out.at(-1), {
    jsonrpc: "2.0",
    id: 3,
    result: { isError: true, content: [{ type: "text", text: "agent-snap MCP server is closing" }] },
  })
})

function splitter(maxBytes: number) {
  const events: string[] = []
  const lines = splitLines(maxBytes, (line) => events.push(`line ${line}`), () => events.push("long"))
  return { events, lines, push: (text: string | Uint8Array) => lines.push(typeof text === "string" ? Buffer.from(text) : text) }
}

test("splitLines joins lines across chunks, keeps a split UTF-8 character whole, and ends an unterminated last line", () => {
  const s = splitter(64)
  const word = Buffer.from("caf\u00e9")
  s.push('{"a":')
  s.push("1}\n\n{")
  s.push(word.subarray(0, 4))
  s.push(Buffer.concat([word.subarray(4), Buffer.from("}\r\nlast")]))
  assert.deepEqual(s.events, ['line {"a":1}', "line ", "line {caf\u00e9}\r"])
  s.lines.end()
  assert.deepEqual(s.events.at(-1), "line last")
  s.lines.end()
  assert.equal(s.events.length, 4)
})

test("splitLines refuses a long line as soon as it passes the limit, and delivers the next line", () => {
  const s = splitter(8)
  s.push("12345678\n")
  s.push("123456789")
  assert.deepEqual(s.events, ["line 12345678", "long"])
  s.push("more of the same line")
  s.push(" and the end\nnext\n")
  s.push("123456789\nafter\n")
  s.lines.end()
  assert.deepEqual(s.events, ["line 12345678", "long", "line next", "long", "line after"])
})

test("a line over the limit gets one invalid-request error with a null id", () => {
  const h = harness()
  const lines = splitLines(MAX_LINE_BYTES, (line) => h.server.receive(line), () => h.server.refuseLongLine())
  lines.push(Buffer.alloc(MAX_LINE_BYTES + 1, 0x20))
  lines.push(Buffer.from(`\n${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`))
  assert.deepEqual(h.out, [
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "request line exceeds 4194304 bytes" } },
    { jsonrpc: "2.0", id: 1, result: {} },
  ])
})

test("server, plugin manifest, and package agree on the version", () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as { version: string }
  assert.equal(read("../package.json").version, PLUGIN_VERSION)
  assert.equal(read("../plugin.json").version, PLUGIN_VERSION)
})
