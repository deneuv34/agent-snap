import { test } from "node:test"
import assert from "node:assert/strict"
import {
  SnapRetentionReportUnsupportedError,
  type SnapDiff,
  type SnapDiffPage,
  type SnapLike,
  type SnapOrigin,
  type SnapRestorePlan,
  type SnapRestorePlanOptions,
  type SnapRetentionReport,
  type SnapSnapshot,
} from "@agent-snap/core"
import { setupAgentSnap, type AgentSnapHost } from "../src/v2.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface CreateCall {
  cwd: string
  reason?: string
  signal?: AbortSignal
  origin?: SnapOrigin
}

function fakeClient() {
  const creates: CreateCall[] = []
  const lists: Array<{ cwd: string; limit?: number; signal?: AbortSignal }> = []
  const diffs: Array<{ cwd: string; from: string; to: string; page?: SnapDiffPage; signal?: AbortSignal }> = []
  const restorePlans: Array<{ cwd: string; id: string; options?: SnapRestorePlanOptions; signal?: AbortSignal }> = []
  const releases: Array<() => void> = []
  let closed = false
  const client: SnapLike = {
    async create(cwd, reason, signal, origin) {
      creates.push({ cwd, reason, signal, origin })
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"))
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
        releases.push(resolve)
      })
      const snap: SnapSnapshot = { id: `snap-${creates.length}`, commit: "0123456789ab", reason: reason ?? "manual", created_at: "2026-11-01T00:00:00Z" }
      return snap
    },
    async list(cwd, limit, signal) {
      lists.push({ cwd, limit, signal })
      return []
    },
    async get() {
      throw new Error("unexpected get")
    },
    async diff(cwd, from, to, page, signal) {
      diffs.push({ cwd, from, to, page, signal })
      const empty: SnapDiff = {
        from: { id: from, commit: "a".repeat(40) },
        to: { id: to, commit: "b".repeat(40) },
        offset: 0,
        totals: { files: 0, additions: 0, deletions: 0 },
        files: [],
      }
      return empty
    },
    async retentionReport() {
      throw new Error("unexpected retentionReport")
    },
    async restorePlan(cwd, id, options, signal) {
      restorePlans.push({ cwd, id, options, signal })
      const empty: SnapRestorePlan = {
        snapshot: { id, commit: "a".repeat(40), tree: "b".repeat(40) },
        ...(options?.paths === undefined ? {} : { paths: options.paths }),
        current_tree: "c".repeat(40),
        result_tree: "b".repeat(40),
        applicable: true,
        blockers: [],
        unmatched: [],
        offset: 0,
        totals: { entries: 0, create: 0, modify: 0, type_change: 0, delete: 0, staged: 0, unstaged: 0, untracked: 0, blocked: 0 },
        entries: [],
      }
      return empty
    },
    async close() {
      closed = true
    },
  }
  const release = () => {
    for (const resolve of releases.splice(0)) resolve()
  }
  return { client, creates, lists, diffs, restorePlans, release, closed: () => closed }
}

interface ToolInfo {
  name: string
  description: string
  input: { type: string; properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: boolean }
  execute: (input: unknown, context: { sessionID: string; signal: AbortSignal }) => Promise<{ content?: unknown }>
}

function fakeHost(options: { sessionDirectory?: string; transformFails?: boolean } = {}) {
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  const subscriptions: Array<{ types?: readonly string[]; signal?: AbortSignal }> = []
  const tools = new Map<string, ToolInfo>()
  const gets: Array<{ sessionID: string; signal?: AbortSignal }> = []
  let failure: Error | undefined

  async function* stream(signal?: AbortSignal) {
    while (signal?.aborted !== true) {
      if (failure !== undefined) throw failure
      const next = queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      await new Promise<void>((resolve) => {
        wake = resolve
        signal?.addEventListener("abort", () => resolve(), { once: true })
      })
    }
  }

  const host = {
    event: {
      subscribe(subscribeOptions: { types?: readonly string[]; signal?: AbortSignal }) {
        subscriptions.push(subscribeOptions)
        return stream(subscribeOptions.signal)
      },
    },
    tool: {
      async transform(callback: (editor: { add: (tool: ToolInfo) => void }) => void) {
        if (options.transformFails === true) throw new Error("registration refused")
        callback({ add: (tool) => tools.set(tool.name, tool) })
        return { dispose: async () => {} }
      },
    },
    session: {
      async get(input: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) {
        gets.push({ sessionID: input.sessionID, signal: requestOptions?.signal })
        return { location: { directory: options.sessionDirectory ?? "/session/dir" } }
      },
    },
  } as unknown as AgentSnapHost

  const emit = async (event: unknown) => {
    queue.push(event)
    wake?.()
    await sleep(5)
  }
  const fail = async (error: Error) => {
    failure = error
    wake?.()
    await sleep(5)
  }
  return { host, tools, gets, subscriptions, emit, fail }
}

const created = (sessionID: string, directory: string) => ({ type: "session.created", data: { sessionID, location: { directory } } })
const idle = (sessionID: string) => ({ type: "session.idle", data: { sessionID } })
const status = (sessionID: string, type: "busy" | "idle") => ({ type: "session.status", data: { sessionID, status: { type } } })
const deleted = (sessionID: string) => ({ type: "session.deleted", data: { sessionID } })

const toolContext = (sessionID = "ses_1", signal = new AbortController().signal) => ({ sessionID, signal })

test("registers create, list, get, diff, restore plan, and retention report tools with strict object schemas", async () => {
  const { client } = fakeClient()
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    assert.deepEqual([...tools.keys()], ["agent_snap_create", "agent_snap_list", "agent_snap_get", "agent_snap_diff", "agent_snap_restore_plan", "agent_snap_retention_report"])
    for (const tool of tools.values()) {
      assert.equal(tool.input.type, "object")
      assert.equal(tool.input.additionalProperties, false, `${tool.name} must reject unknown keys`)
      assert.ok(tool.description.length > 0)
    }
    assert.deepEqual(tools.get("agent_snap_get")?.input.required, ["id"])
    assert.deepEqual(tools.get("agent_snap_diff")?.input.required, ["from", "to"])
    assert.deepEqual(tools.get("agent_snap_list")?.input.properties.limit, {
      type: "integer",
      minimum: 1,
      maximum: 100,
      description: "Maximum number of snapshots to return",
    })
    const diff = tools.get("agent_snap_diff")?.input.properties
    assert.deepEqual([diff?.offset?.minimum, diff?.offset?.maximum], [0, 2147483647])
    assert.deepEqual([diff?.max_patch_bytes?.minimum, diff?.max_patch_bytes?.maximum], [1024, 1048576])
    assert.deepEqual(tools.get("agent_snap_restore_plan")?.input.required, ["id"])
    const plan = tools.get("agent_snap_restore_plan")?.input.properties
    assert.deepEqual([plan?.paths?.type, plan?.paths?.items, plan?.paths?.minItems, plan?.paths?.maxItems], ["array", { type: "string" }, 1, 100])
    assert.deepEqual([plan?.offset?.type, plan?.offset?.minimum, plan?.offset?.maximum], ["integer", 0, 2147483647])
    assert.equal(plan?.current_tree?.type, "string")
    assert.deepEqual(tools.get("agent_snap_retention_report")?.input.required, [])
    const retention = tools.get("agent_snap_retention_report")?.input.properties
    assert.deepEqual([retention?.offset?.type, retention?.offset?.minimum, retention?.offset?.maximum], ["integer", 0, 2147483647])
    assert.equal(retention?.cwd?.type, "string")
  } finally {
    await cleanup?.()
  }
})

test("subscribes to the four session events and snapshots the created session's directory", async () => {
  const { client, creates, release } = fakeClient()
  const { host, subscriptions, emit } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client, coalesceDelayMs: 20 })
  try {
    assert.deepEqual(subscriptions[0]?.types, ["session.created", "session.idle", "session.status", "session.deleted"])
    await emit(created("ses_1", "/work/repo"))
    assert.deepEqual(
      creates.map(({ cwd, reason, origin }) => ({ cwd, reason, origin })),
      [{ cwd: "/work/repo", reason: "session-start", origin: { source: "session-start", host: "opencode" } }],
    )
    release()

    await emit(idle("ses_1"))
    await emit(idle("ses_1"))
    await sleep(60)
    assert.equal(creates.length, 2, "bursts of idle events coalesce into one snapshot")
    assert.deepEqual(creates[1]?.origin, { source: "session-idle", host: "opencode" })
    assert.equal(creates[1]?.cwd, "/work/repo")
    release()
  } finally {
    await cleanup?.()
  }
})

test("busy cancels a pending idle snapshot and deleted aborts an in-flight baseline", async () => {
  const { client, creates, release } = fakeClient()
  const { host, emit } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client, coalesceDelayMs: 40 })
  try {
    await emit(created("ses_1", "/work/repo"))
    release()
    await emit(idle("ses_1"))
    await emit(status("ses_1", "busy"))
    await sleep(80)
    assert.equal(creates.length, 1, "busy must cancel the pending idle snapshot")

    await emit(created("ses_2", "/work/other"))
    assert.equal(creates[1]?.signal?.aborted, false)
    await emit(deleted("ses_2"))
    assert.equal(creates[1]?.signal?.aborted, true, "deleting the session aborts its baseline")

    await emit(idle("ses_unknown"))
    await sleep(80)
    assert.equal(creates.length, 2, "idle for an unknown session is ignored")
  } finally {
    await cleanup?.()
  }
})

test("tools default cwd to the calling session's directory and pass the tool signal", async () => {
  const { client, creates, lists, release } = fakeClient()
  const { host, tools, gets } = fakeHost({ sessionDirectory: "/session/repo" })
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const signal = new AbortController().signal
    const pending = tools.get("agent_snap_create")?.execute({ reason: "checkpoint" }, toolContext("ses_9", signal))
    await sleep(5)
    release()
    const result = await pending
    assert.match(String(result?.content), /^Snapshot snap-1 created/)
    assert.deepEqual(gets, [{ sessionID: "ses_9", signal }])
    assert.deepEqual(creates.map(({ cwd, reason, signal: s, origin }) => ({ cwd, reason, s, origin })), [
      { cwd: "/session/repo", reason: "checkpoint", s: signal, origin: { source: "tool", host: "opencode" } },
    ])

    await tools.get("agent_snap_list")?.execute({ cwd: "/explicit", limit: 5 }, toolContext("ses_9", signal))
    assert.equal(gets.length, 1, "an explicit cwd never asks the host for the session")
    assert.deepEqual(lists, [{ cwd: "/explicit", limit: 5, signal }])
  } finally {
    await cleanup?.()
  }
})

test("diff passes ids and page fields only when given", async () => {
  const { client, diffs } = fakeClient()
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const diff = tools.get("agent_snap_diff")
    const output = await diff?.execute({ from: "a", to: "b", cwd: "/r" }, toolContext())
    assert.match(String(output?.content), /^Git evidence: snapshot diff \(read-only\)\nfrom a\nto {3}b\nNo files changed\./)
    await diff?.execute({ from: "a", to: "b", cwd: "/r", offset: 3, max_patch_bytes: 2048 }, toolContext())
    assert.deepEqual(
      diffs.map(({ from, to, page }) => ({ from, to, page })),
      [
        { from: "a", to: "b", page: {} },
        { from: "a", to: "b", page: { offset: 3, maxPatchBytes: 2048 } },
      ],
    )
  } finally {
    await cleanup?.()
  }
})

test("restore plan passes id, cwd, options only when given, and the signal", async () => {
  const { client, restorePlans } = fakeClient()
  const { host, tools } = fakeHost({ sessionDirectory: "/session" })
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const plan = tools.get("agent_snap_restore_plan")
    const signal = new AbortController().signal
    const output = await plan?.execute({ id: "a" }, toolContext("ses_1", signal))
    assert.match(String(output?.content), /^Git evidence: restore plan \(read-only\)\nsnapshot a\nscope: whole tree\n/)
    assert.equal(
      String(output?.content).split("\n").at(-1),
      "This plan changed nothing. A person can apply it from their own terminal with `agent-snap restore a --all`.",
    )
    const scoped = await plan?.execute({ id: "a", cwd: "/r", paths: ["src", "docs"], offset: 200, current_tree: "t" }, toolContext("ses_1", signal))
    assert.equal(
      String(scoped?.content).split("\n").at(-1),
      "This plan changed nothing. A person can apply it from their own terminal with `agent-snap restore a --path src --path docs`.",
    )
    await plan?.execute({ id: "a", cwd: "/r", offset: 0 }, toolContext("ses_1", signal))
    assert.deepEqual(restorePlans, [
      { cwd: "/session", id: "a", options: {}, signal },
      { cwd: "/r", id: "a", options: { paths: ["src", "docs"], offset: 200, currentTree: "t" }, signal },
      { cwd: "/r", id: "a", options: { offset: 0 }, signal },
    ])
  } finally {
    await cleanup?.()
  }
})

test("restore plan formats the CLI command for shell-safe and unsafe scope paths", async () => {
  const { client } = fakeClient()
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const plan = tools.get("agent_snap_restore_plan")
    const safe = await plan?.execute({ id: "snap-1", cwd: "/r", paths: ["a/b_c.d@1+2-3", "src/v2.ts"] }, toolContext())
    assert.equal(
      String(safe?.content).split("\n").at(-1),
      "This plan changed nothing. A person can apply it from their own terminal with `agent-snap restore snap-1 --path a/b_c.d@1+2-3 --path src/v2.ts`.",
    )

    const omitted = "This plan changed nothing. A person can apply it from their own terminal with `agent-snap restore snap-1` and one `--path` for each scope path listed above."
    for (const paths of [["-foo"], ["a b"], ["src/ok.ts", "$(id)"], ["src/ok.ts", "café.txt"]]) {
      const unsafe = await plan?.execute({ id: "snap-1", cwd: "/r", paths }, toolContext())
      assert.equal(String(unsafe?.content).split("\n").at(-1), omitted, `paths ${JSON.stringify(paths)} must omit scope paths`)
    }
  } finally {
    await cleanup?.()
  }
})

test("restore plan forwards an aborted signal to the client", async () => {
  const { client, restorePlans } = fakeClient()
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const controller = new AbortController()
    controller.abort()
    await tools.get("agent_snap_restore_plan")?.execute({ id: "a", cwd: "/r" }, toolContext("ses_1", controller.signal))
    assert.equal(restorePlans[0]?.signal?.aborted, true)
  } finally {
    await cleanup?.()
  }
})

test("tools reject malformed input before reaching the client", async () => {
  const { client, creates, diffs, restorePlans } = fakeClient()
  const { host, tools, gets } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    await assert.rejects(() => tools.get("agent_snap_create")!.execute(null, toolContext()), /input must be an object/)
    await assert.rejects(() => tools.get("agent_snap_create")!.execute({ reason: 7 }, toolContext()), /reason must be a string/)
    await assert.rejects(() => tools.get("agent_snap_list")!.execute({ cwd: "/r", limit: 1.5 }, toolContext()), /limit must be an integer/)
    await assert.rejects(() => tools.get("agent_snap_get")!.execute({ cwd: "/r" }, toolContext()), /id is required/)
    await assert.rejects(() => tools.get("agent_snap_diff")!.execute({ from: "a", cwd: "/r" }, toolContext()), /to is required/)
    await assert.rejects(() => tools.get("agent_snap_diff")!.execute({ from: "a", to: "b", cwd: 1 }, toolContext()), /cwd must be a string/)
    await assert.rejects(() => tools.get("agent_snap_restore_plan")!.execute({ cwd: "/r" }, toolContext()), /id is required/)
    await assert.rejects(() => tools.get("agent_snap_restore_plan")!.execute({ id: "a", cwd: "/r", paths: "src" }, toolContext()), /paths must be an array of strings/)
    await assert.rejects(() => tools.get("agent_snap_restore_plan")!.execute({ id: "a", cwd: "/r", paths: ["src", 1] }, toolContext()), /paths must be an array of strings/)
    await assert.rejects(() => tools.get("agent_snap_restore_plan")!.execute({ id: "a", cwd: "/r", current_tree: 1 }, toolContext()), /current_tree must be a string/)
    assert.equal(creates.length + diffs.length + gets.length + restorePlans.length, 0)
  } finally {
    await cleanup?.()
  }
})

test("cleanup ends the subscription, waits for in-flight work, and closes the client", async () => {
  const { client, creates, closed } = fakeClient()
  const { host, tools, subscriptions, emit } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  await emit(created("ses_1", "/work/repo"))
  // The baseline is gated and never released: cleanup can only resolve by aborting it.
  await cleanup?.()
  assert.equal(subscriptions[0]?.signal?.aborted, true)
  assert.equal(creates[0]?.signal?.aborted, true, "cleanup aborts the in-flight baseline")
  assert.equal(closed(), true)

  await emit(created("ses_2", "/work/repo"))
  assert.equal(creates.length, 1, "no snapshots after cleanup")
  await assert.rejects(() => tools.get("agent_snap_list")!.execute({ cwd: "/r" }, toolContext()), /closing/)
})

test("a refused tool registration closes the subscription and the client", async () => {
  const { client, closed } = fakeClient()
  const { host, subscriptions } = fakeHost({ transformFails: true })
  await assert.rejects(() => setupAgentSnap(host, { client }), /registration refused/)
  assert.equal(subscriptions[0]?.signal?.aborted, true)
  assert.equal(closed(), true)
})

test("an event stream failure is logged, never thrown", async () => {
  const { client } = fakeClient()
  const { host, fail } = fakeHost()
  const logs: string[] = []
  const cleanup = await setupAgentSnap(host, { client, log: (message) => logs.push(message) })
  await fail(new Error("stream reset"))
  assert.deepEqual(logs, ["session event stream failed: stream reset"])
  await cleanup?.()
})

const retentionA = "690ea131b35b63a0"
const retentionB = "8d5f19d9c5ed5d2f"
const retentionDigestA = "3f1c9a0e".padEnd(64, "0")
const retentionDigestB = "9e8d7c6b".padEnd(64, "0")
const retentionOldest = { id: "20260301T090000.000000000Z-0a1b2c3d4e5f", created_at: "2026-03-01T09:00:00Z" }
const retentionNewest = { id: "20261103T170000.000000000Z-5d6e7f8a9b0c", created_at: "2026-11-03T17:00:00Z" }

const retentionReport: SnapRetentionReport = {
  offset: 0,
  totals: { namespaces: 2, refs: 815, other: 0 },
  namespaces: [
    { namespace: retentionA, current: true, worktree: "/home/dev/app", refs: 813, snapshots: 812, broken: 0, oldest: retentionOldest, newest: retentionNewest, latest: "commit", digest: retentionDigestA },
    { namespace: retentionB, current: false, refs: 2, snapshots: 1, broken: 0, oldest: retentionOldest, newest: retentionOldest, latest: "commit", digest: retentionDigestB },
  ],
}
const retentionPage: SnapRetentionReport = { ...retentionReport, offset: 0, next_offset: 1, namespaces: retentionReport.namespaces.slice(0, 1) }
const retentionEmpty: SnapRetentionReport = { offset: 0, totals: { namespaces: 0, refs: 0, other: 0 }, namespaces: [] }
const retentionPastEnd: SnapRetentionReport = { offset: 5, totals: { namespaces: 2, refs: 815, other: 0 }, namespaces: [] }

const retentionNotice = "This report changed nothing. A person can drop one namespace from their own terminal with `agent-snap drop <namespace> --digest <digest>`."
const retentionBlockA = [
  `namespace ${retentionA} (current)`,
  "  worktree: /home/dev/app",
  "  refs: 813, snapshots: 812, broken: 0",
  `  oldest: ${retentionOldest.id} ${retentionOldest.created_at}`,
  `  newest: ${retentionNewest.id} ${retentionNewest.created_at}`,
  "  latest: commit",
  `  digest: ${retentionDigestA}`,
]
const retentionBlockB = [
  `namespace ${retentionB}`,
  "  worktree: none",
  "  refs: 2, snapshots: 1, broken: 0",
  `  oldest: ${retentionOldest.id} ${retentionOldest.created_at}`,
  `  newest: ${retentionOldest.id} ${retentionOldest.created_at}`,
  "  latest: commit",
  `  digest: ${retentionDigestB}`,
]
const retentionLines = [
  "Git evidence: retention report (read-only)",
  "2 namespaces, 815 refs, 0 other refs outside any namespace.",
  "Namespaces 1-2 of 2.",
  "",
  ...retentionBlockA,
  "",
  ...retentionBlockB,
  "",
  retentionNotice,
]
const retentionPageLines = [
  "Git evidence: retention report (read-only)",
  "2 namespaces, 815 refs, 0 other refs outside any namespace.",
  "Namespaces 1-1 of 2.",
  "",
  ...retentionBlockA,
  "",
  "Namespaces from 2 on are not shown. Call agent_snap_retention_report with offset 1.",
  "",
  retentionNotice,
]
const retentionEmptyLines = [
  "Git evidence: retention report (read-only)",
  "0 namespaces, 0 refs, 0 other refs outside any namespace.",
  "No snapshot namespaces.",
  "",
  retentionNotice,
]
const retentionPastEndLines = [
  "Git evidence: retention report (read-only)",
  "2 namespaces, 815 refs, 0 other refs outside any namespace.",
  "No namespaces at offset 5.",
  "",
  retentionNotice,
]

function assertEndsWithTheLineForThePerson(text: string) {
  const lines = text.split("\n")
  assert.equal(lines[lines.length - 1], retentionNotice)
  assert.equal(lines[lines.length - 2], "")
  assert.doesNotMatch(lines.slice(0, -1).join("\n"), /\bdrop\b/i, "only the last line names the drop command")
  assert.doesNotMatch(retentionNotice, /\b(run|execute|invoke|call)\b/i)
}

function retentionClient(result: SnapRetentionReport, failure?: Error) {
  const reports: Array<{ cwd: string; offset?: number; signal?: AbortSignal }> = []
  const { client } = fakeClient()
  client.retentionReport = async (cwd, offset, signal) => {
    reports.push({ cwd, offset, signal })
    if (failure !== undefined) throw failure
    return result
  }
  return { client, reports }
}

async function runRetentionReport(result: SnapRetentionReport): Promise<string> {
  const { client } = retentionClient(result)
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const output = await tools.get("agent_snap_retention_report")?.execute({ cwd: "/r" }, toolContext())
    return String(output?.content)
  } finally {
    await cleanup?.()
  }
}

test("retention report renders every namespace, the next page, an empty repository, and an offset past the end", async () => {
  assert.equal(await runRetentionReport(retentionReport), retentionLines.join("\n"))
  assert.equal(await runRetentionReport(retentionPage), retentionPageLines.join("\n"))
  assert.equal(await runRetentionReport(retentionEmpty), retentionEmptyLines.join("\n"))
  assert.equal(await runRetentionReport(retentionPastEnd), retentionPastEndLines.join("\n"))
})

test("retention report tool text ends with the line for the person", async () => {
  for (const report of [retentionReport, retentionPage, retentionEmpty, retentionPastEnd]) assertEndsWithTheLineForThePerson(await runRetentionReport(report))
})

test("retention report passes cwd, offset only when given, and the signal", async () => {
  const { client, reports } = retentionClient(retentionEmpty)
  const { host, tools } = fakeHost({ sessionDirectory: "/session" })
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const report = tools.get("agent_snap_retention_report")
    const signal = new AbortController().signal
    await report?.execute({}, toolContext("ses_1", signal))
    await report?.execute({ cwd: "/r", offset: 100 }, toolContext("ses_1", signal))
    await report?.execute({ cwd: "/r", offset: 0 }, toolContext("ses_1", signal))
    assert.deepEqual(reports, [
      { cwd: "/session", offset: undefined, signal },
      { cwd: "/r", offset: 100, signal },
      { cwd: "/r", offset: 0, signal },
    ])
  } finally {
    await cleanup?.()
  }
})

test("retention report forwards an aborted signal to the client", async () => {
  const { client, reports } = retentionClient(retentionEmpty)
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    const controller = new AbortController()
    controller.abort()
    await tools.get("agent_snap_retention_report")?.execute({ cwd: "/r" }, toolContext("ses_1", controller.signal))
    assert.equal(reports[0]?.signal?.aborted, true)
  } finally {
    await cleanup?.()
  }
})

test("retention report shows the person why an old binary cannot report", async () => {
  const failure = new SnapRetentionReportUnsupportedError()
  const { client } = retentionClient(retentionEmpty, failure)
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    await assert.rejects(
      () => tools.get("agent_snap_retention_report")!.execute({ cwd: "/r" }, toolContext()),
      (error: unknown) => error === failure && error instanceof SnapRetentionReportUnsupportedError && error.message === "the installed agent-snap cannot report retention; upgrade agent-snap",
    )
  } finally {
    await cleanup?.()
  }
})

test("retention report rejects malformed input before reaching the client", async () => {
  const { client, reports } = retentionClient(retentionEmpty)
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    await assert.rejects(() => tools.get("agent_snap_retention_report")!.execute({ cwd: "/r", offset: 1.5 }, toolContext()), /offset must be an integer/)
    await assert.rejects(() => tools.get("agent_snap_retention_report")!.execute({ cwd: 1 }, toolContext()), /cwd must be a string/)
    assert.equal(reports.length, 0)
  } finally {
    await cleanup?.()
  }
})

test("the plugin registers no drop tool", async () => {
  const { client } = fakeClient()
  const { host, tools } = fakeHost()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    assert.deepEqual([...tools.keys()].filter((name) => /drop|delete|prune|remove/i.test(name)), [])
  } finally {
    await cleanup?.()
  }
})
