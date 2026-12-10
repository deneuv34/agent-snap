import { after, test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import {
  quoteName,
  SnapClient,
  type SnapLike,
  type SnapRestoreEntry,
  type SnapRestoreOptions,
  type SnapRestoreResult,
  type SnapSnapshot,
} from "@agent-snap/core"
import agentSnapExtension, { createAgentSnapExtension } from "../src/extension.js"
import { parseRestoreCommandArgs, RESTORE_TIMEOUT_MS, RESTORE_USAGE } from "../src/restore.js"

const posixOnly = process.platform === "win32" ? "restore is refused on Windows" : false

const SNAPSHOT_ID = "20260101T000000.000000000Z-aaaaaaaaaaaa"
const BACKUP_ID = "20260102T000000.000000000Z-bbbbbbbbbbbb"
const SNAPSHOT_COMMIT = "a".repeat(40)
const BACKUP_COMMIT = "b".repeat(40)
const CURRENT_TREE = "c".repeat(40)
const RESULT_TREE = "d".repeat(40)
const AFTER_TREE = "e".repeat(40)

const FAKE_SNAP_SOURCE = `
import { appendFileSync, readFileSync } from "node:fs"

const configPath = process.env.FAKE_PI_RESTORE_CONFIG
const logPath = process.env.FAKE_PI_RESTORE_LOG
const config = configPath ? JSON.parse(readFileSync(configPath, "utf8")) : {}
const args = process.argv.slice(2)
const isRestoreEntry = args.includes("--restore")

function record(entry) {
  if (logPath) appendFileSync(logPath, JSON.stringify({ entry: isRestoreEntry ? "restore" : "serve", ...entry }) + "\\n")
}

record({ event: "argv", args })

if (isRestoreEntry && config.restorePingMode === "old") {
  process.stderr.write("agent-snap: unknown flag --restore\\n")
  process.exit(1)
}

function respond(id, result, error) {
  const payload = error ? { id, error } : { id, result }
  process.stdout.write(JSON.stringify(payload) + "\\n")
}

function totalsFor(entries) {
  const totals = { entries: entries.length, create: 0, modify: 0, type_change: 0, delete: 0, staged: 0, unstaged: 0, untracked: 0, blocked: 0 }
  for (const entry of entries) {
    totals[entry.action] += 1
    if (entry.staged) totals.staged += 1
    if (entry.unstaged) totals.unstaged += 1
    if (entry.untracked) totals.untracked += 1
    if (entry.blocker) totals.blocked += 1
  }
  return totals
}

function buildPlan(params) {
  const entries = config.entries ?? []
  const offset = params.offset ?? 0
  const pageSize = 200
  const slice = entries.slice(offset, offset + pageSize)
  const blockers = config.blockers ?? []
  const unmatched = config.unmatched ?? []
  const totals = totalsFor(entries)
  const applicable = blockers.length === 0 && unmatched.length === 0 && totals.blocked === 0
  const result = {
    snapshot: { id: config.snapshot.id, commit: config.snapshot.commit, tree: config.snapshot.tree },
    current_tree: config.currentTree,
    applicable,
    blockers,
    unmatched,
    offset,
    totals,
    entries: slice,
  }
  if (params.paths !== undefined) result.paths = params.paths
  if (applicable) result.result_tree = config.resultTree ?? config.snapshot.tree
  if (offset + slice.length < entries.length) result.next_offset = offset + slice.length
  return result
}

let stdinEnded = false
let inFlight = 0
function maybeExit() {
  if (isRestoreEntry && stdinEnded && inFlight === 0) process.exit(0)
}

function handleRestoreEntry(req) {
  if (req.method === "ping") {
    const delayMs = config.pingDelayMs ?? 0
    inFlight += 1
    setTimeout(() => {
      respond(req.id, { status: "ok", version: "0.1.0", restore: config.restorePingReason ?? "supported" })
      inFlight -= 1
      maybeExit()
    }, delayMs)
    return
  }
  if (req.method === "snapshot.restore") {
    if (config.restoreExitWithoutReply) {
      process.exit(1)
    }
    const reply = config.restoreReply ?? {
      result: {
        outcome: "applied",
        snapshot: { id: config.snapshot.id, commit: config.snapshot.commit, tree: config.snapshot.tree },
        backup: { id: config.backupId, commit: config.backupCommit, tree: config.currentTree },
        ...(req.params?.paths === undefined ? {} : { paths: req.params.paths }),
        current_tree: config.currentTree,
        result_tree: config.resultTree ?? config.snapshot.tree,
        after_tree: config.resultTree ?? config.snapshot.tree,
        totals: { planned: 1, at_target: 1, at_current: 0, at_neither: 0, unplanned: 0 },
        at_target: ["file.txt"],
        at_current: [],
        at_neither: [],
        unplanned: [],
      },
    }
    process.stdout.write(JSON.stringify({ id: req.id, ...reply }) + "\\n", () => process.exit(0))
    return
  }
  respond(req.id, undefined, { code: -32601, message: "method not found" })
}

function handleServe(req) {
  const params = req.params ?? {}
  if (req.method === "ping") {
    respond(req.id, { status: "ok", version: "0.1.0" })
    return
  }
  if (req.method === "snapshot.list") {
    respond(req.id, { snapshots: [] })
    return
  }
  if (req.method === "snapshot.restore_plan") {
    const delayMs = config.planDelayMs ?? 0
    setTimeout(() => {
      if (config.planError) {
        respond(req.id, undefined, config.planError)
        return
      }
      if (config.staleAtOffset !== undefined && (params.offset ?? 0) === config.staleAtOffset) {
        respond(req.id, undefined, { code: -32002, message: "working tree changed since the plan" })
        return
      }
      respond(req.id, buildPlan(params))
    }, delayMs)
    return
  }
  if (req.method === "snapshot.create") {
    const delayMs = config.createDelayMs ?? 0
    setTimeout(() => {
      respond(req.id, {
        id: config.backupId,
        commit: config.backupCommit,
        reason: params.reason ?? "restore backup",
        created_at: "2026-01-02T00:00:00Z",
        source: params.source,
        host: params.host,
        changed_files: [],
        reused: false,
      })
    }, delayMs)
    return
  }
  if (req.method === "snapshot.get") {
    const delayMs = config.getDelayMs ?? 0
    setTimeout(() => {
      if (params.id === config.snapshot.id) {
        respond(req.id, {
          id: config.snapshot.id,
          commit: config.snapshot.commit,
          reason: config.snapshot.reason,
          created_at: config.snapshot.created_at,
          tree: config.snapshot.tree,
          changed_files: [],
        })
        return
      }
      if (params.id === config.backupId) {
        respond(req.id, {
          id: config.backupId,
          commit: config.backupCommit,
          reason: "restore backup",
          created_at: "2026-01-02T00:00:00Z",
          source: "restore-backup",
          host: "pi",
          tree: config.backupTree ?? config.currentTree,
          changed_files: [],
        })
        return
      }
      respond(req.id, undefined, { code: -32001, message: "snapshot not found: " + params.id })
    }, delayMs)
    return
  }
  respond(req.id, undefined, { code: -32601, message: "method not found" })
}

let unread = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  unread += chunk
  for (;;) {
    const nl = unread.indexOf("\\n")
    if (nl < 0) break
    const line = unread.slice(0, nl).trim()
    unread = unread.slice(nl + 1)
    if (!line) continue
    const req = JSON.parse(line)
    record({ event: "request", method: req.method, params: req.params ?? null })
    if (isRestoreEntry) handleRestoreEntry(req)
    else handleServe(req)
  }
})
process.stdin.on("end", () => {
  stdinEnded = true
  maybeExit()
})
if (!isRestoreEntry) {
  setInterval(() => {}, 10_000)
}
`

const scratch = mkdtempSync(join(tmpdir(), "agent-snap-pi-restore-test-"))
const fakeScript = join(scratch, "fake-pi-restore-snap.mjs")
const fakeBin = join(scratch, "agent-snap")
writeFileSync(fakeScript, FAKE_SNAP_SOURCE)
if (posixOnly === false) {
  writeFileSync(fakeBin, `#!/bin/sh\nexec '${process.execPath}' '${fakeScript}' "$@"\n`)
  chmodSync(fakeBin, 0o755)
}

after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

interface FakeSnapshotConfig {
  id: string
  commit: string
  tree: string
  reason: string
  created_at: string
}

interface FakeRpcErrorConfig {
  code: number
  message: string
}

interface FakeRestoreReplyConfig {
  result?: SnapRestoreResult
  error?: FakeRpcErrorConfig
}

interface FakeBinaryConfig {
  snapshot?: FakeSnapshotConfig
  currentTree?: string
  resultTree?: string
  backupId?: string
  backupCommit?: string
  backupTree?: string
  entries?: SnapRestoreEntry[]
  blockers?: string[]
  unmatched?: string[]
  restorePingMode?: "old"
  restorePingReason?: string
  pingDelayMs?: number
  planDelayMs?: number
  createDelayMs?: number
  getDelayMs?: number
  staleAtOffset?: number
  planError?: FakeRpcErrorConfig
  restoreReply?: FakeRestoreReplyConfig
  restoreExitWithoutReply?: boolean
}

interface LoggedEvent {
  entry: string
  event: string
  args?: string[]
  method?: string
  params?: Record<string, unknown> | null
}

interface FakeHarness {
  client: SnapClient
  logPath: string
  events(): LoggedEvent[]
  methods(entry?: "serve" | "restore"): string[]
}

interface NoticeRecord {
  message: string
  type?: string
}

interface ConfirmRecord {
  title: string
  message: string
}

interface InputRecord {
  title: string
  placeholder?: string
}

interface FakeUICallbacks {
  confirm?: (title: string, message: string) => Promise<boolean>
  input?: (title: string, placeholder?: string) => Promise<string | undefined>
}

interface FakeCtxOverrides {
  cwd?: string
  mode?: string
  hasUI?: boolean
  isIdle?: () => boolean
  ui?: FakeUICallbacks
}

interface FakeCtxHandle {
  ctx: Record<string, unknown>
  notices: NoticeRecord[]
  confirms: ConfirmRecord[]
  inputs: InputRecord[]
}

interface RegisteredToolEntry {
  name: string
  execute: (...args: unknown[]) => Promise<unknown>
}

interface RegisteredCommandEntry {
  description: string
  handler: (args: string, ctx: unknown) => Promise<void>
}

interface ExtensionHarness {
  handlers: Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>
  tools: Map<string, RegisteredToolEntry>
  commands: Map<string, RegisteredCommandEntry>
  logs: string[]
  runRestore(args: string, ctx: Record<string, unknown>): Promise<void>
}

function makeEntry(
  path: string,
  action: SnapRestoreEntry["action"],
  extra: Partial<Pick<SnapRestoreEntry, "staged" | "unstaged" | "untracked" | "blocker">> = {},
): SnapRestoreEntry {
  const entry: SnapRestoreEntry = { path, action, ...extra }
  if (action !== "create") entry.current = { mode: "100644", oid: "1".repeat(40) }
  if (action !== "delete") entry.target = { mode: "100644", oid: "2".repeat(40) }
  return entry
}

function makeFakeHarness(config: FakeBinaryConfig = {}, timeoutMs?: number): FakeHarness {
  const dir = mkdtempSync(join(scratch, "run-"))
  const configPath = join(dir, "config.json")
  const logPath = join(dir, "log.jsonl")
  const fullConfig: FakeBinaryConfig = {
    snapshot: {
      id: SNAPSHOT_ID,
      commit: SNAPSHOT_COMMIT,
      tree: RESULT_TREE,
      reason: "before refactor",
      created_at: "2026-01-01T00:00:00Z",
    },
    currentTree: CURRENT_TREE,
    resultTree: RESULT_TREE,
    backupId: BACKUP_ID,
    backupCommit: BACKUP_COMMIT,
    entries: [makeEntry("file.txt", "modify", { unstaged: true })],
    ...config,
  }
  writeFileSync(configPath, JSON.stringify(fullConfig))
  const client = new SnapClient({
    bin: fakeBin,
    env: {
      FAKE_PI_RESTORE_CONFIG: configPath,
      FAKE_PI_RESTORE_LOG: logPath,
    },
    timeoutMs,
  })
  const events = (): LoggedEvent[] =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as LoggedEvent)
      : []
  const methods = (entry?: "serve" | "restore"): string[] =>
    events()
      .filter((event) => event.event === "request" && (entry === undefined || event.entry === entry))
      .map((event) => event.method as string)
  return { client, logPath, events, methods }
}

function makeFakeSnapLike(overrides: Partial<SnapLike> = {}): SnapLike {
  const snap: SnapSnapshot = {
    id: SNAPSHOT_ID,
    commit: SNAPSHOT_COMMIT,
    reason: "agent-settled",
    created_at: "2026-01-01T00:00:00Z",
  }
  return {
    async create() {
      return snap
    },
    async list() {
      return [snap]
    },
    async get() {
      throw new Error("unexpected get")
    },
    async diff() {
      throw new Error("unexpected diff")
    },
    async restorePlan() {
      throw new Error("unexpected restorePlan")
    },
    async retentionReport() {
      throw new Error("unexpected retentionReport")
    },
    async close() {},
    ...overrides,
  }
}

function makeFakeCtx(overrides: FakeCtxOverrides = {}): FakeCtxHandle {
  const notices: NoticeRecord[] = []
  const confirms: ConfirmRecord[] = []
  const inputs: InputRecord[] = []
  let lastCode: string | undefined

  const confirm =
    overrides.ui?.confirm ??
    (async (_title: string, message: string) => {
      const match = /^Code: ([0-9a-f]{6})$/m.exec(message)
      lastCode = match?.[1]
      return true
    })
  const input = overrides.ui?.input ?? (async () => lastCode)

  const ctx: Record<string, unknown> = {
    cwd: overrides.cwd ?? "/repo",
    hasUI: overrides.hasUI ?? true,
    isIdle: overrides.isIdle ?? (() => true),
    ui: {
      notify(message: string, type?: string) {
        notices.push({ message, type })
      },
      async confirm(title: string, message: string) {
        confirms.push({ title, message })
        return confirm(title, message)
      },
      async input(title: string, placeholder?: string) {
        inputs.push({ title, placeholder })
        return input(title, placeholder)
      },
    },
  }
  if ("mode" in overrides) {
    if (overrides.mode !== undefined) ctx.mode = overrides.mode
  } else {
    ctx.mode = "tui"
  }
  return { ctx, notices, confirms, inputs }
}

function mountExtension(
  factory: (pi: never) => void,
  logs: string[] = [],
): ExtensionHarness {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>()
  const tools = new Map<string, RegisteredToolEntry>()
  const commands = new Map<string, RegisteredCommandEntry>()
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    registerTool(tool: RegisteredToolEntry) {
      tools.set(tool.name, tool)
    },
    registerCommand(name: string, command: RegisteredCommandEntry) {
      commands.set(name, command)
    },
  }
  factory(pi as never)
  return {
    handlers,
    tools,
    commands,
    logs,
    async runRestore(args: string, ctx: Record<string, unknown>) {
      const command = commands.get("agent-snap-restore")
      assert.ok(command, "agent-snap-restore command must be registered")
      await command.handler(args, ctx)
    },
  }
}

function makeRestoreResult(overrides: Partial<SnapRestoreResult> = {}): SnapRestoreResult {
  return {
    outcome: "applied",
    snapshot: { id: SNAPSHOT_ID, commit: SNAPSHOT_COMMIT, tree: RESULT_TREE },
    backup: { id: BACKUP_ID, commit: BACKUP_COMMIT, tree: CURRENT_TREE },
    current_tree: CURRENT_TREE,
    result_tree: RESULT_TREE,
    after_tree: RESULT_TREE,
    totals: { planned: 1, at_target: 1, at_current: 0, at_neither: 0, unplanned: 0 },
    at_target: ["file.txt"],
    at_current: [],
    at_neither: [],
    unplanned: [],
    ...overrides,
  }
}

test("parseRestoreCommandArgs validates whole-tree, path lists, spaces/tabs, and rejects invalid arguments", () => {
  assert.deepEqual(parseRestoreCommandArgs(`${SNAPSHOT_ID} --all`), {
    id: SNAPSHOT_ID,
    scope: { all: true },
  })
  assert.deepEqual(parseRestoreCommandArgs(`  \t ${SNAPSHOT_ID}\t  --all \t `), {
    id: SNAPSHOT_ID,
    scope: { all: true },
  })
  assert.deepEqual(parseRestoreCommandArgs(`${SNAPSHOT_ID} src/a.ts`), {
    id: SNAPSHOT_ID,
    scope: { paths: ["src/a.ts"] },
  })
  assert.deepEqual(parseRestoreCommandArgs(`${SNAPSHOT_ID}   src/a.ts\t\tdocs/b.md`), {
    id: SNAPSHOT_ID,
    scope: { paths: ["src/a.ts", "docs/b.md"] },
  })

  for (const invalid of [
    "",
    "   \t  ",
    SNAPSHOT_ID,
    "--all",
    `--help src/a.ts`,
    `${SNAPSHOT_ID} --all src/a.ts`,
    `${SNAPSHOT_ID} src/a.ts --all`,
    `${SNAPSHOT_ID} --unknown`,
    `${SNAPSHOT_ID} -f`,
    `${SNAPSHOT_ID} src/a.ts -b`,
    `${SNAPSHOT_ID} -- src/a.ts`,
  ]) {
    assert.equal(parseRestoreCommandArgs(invalid), undefined, `expected invalid args: ${JSON.stringify(invalid)}`)
  }
})

test("invalid /agent-snap-restore arguments notify usage mentioning CLI for spaces/tabs and do nothing", async () => {
  const logs: string[] = []
  const ext = mountExtension(
    createAgentSnapExtension({ client: makeFakeSnapLike(), log: (message) => logs.push(message) }),
    logs,
  )
  for (const args of ["", SNAPSHOT_ID, `${SNAPSHOT_ID} --all src/a.ts`, `${SNAPSHOT_ID} -flag`]) {
    const fake = makeFakeCtx()
    await ext.runRestore(args, fake.ctx)
    assert.deepEqual(fake.notices, [{ message: RESTORE_USAGE, type: "warning" }])
    assert.match(fake.notices[0]!.message, /\/agent-snap-restore <id> --all/)
    assert.match(fake.notices[0]!.message, /\/agent-snap-restore <id> <path>\.\.\./)
    assert.match(fake.notices[0]!.message, /spaces or tabs/i)
    assert.match(fake.notices[0]!.message, /agent-snap restore/)
    assert.equal(fake.confirms.length, 0)
  }
})

test(
  "rpc, print, json, missing mode, and hasUI false are refused without contacting binary or pausing scheduler",
  { skip: posixOnly },
  async () => {
    const fakeBinHarness = makeFakeHarness()
    let settledRuns = 0
    const ext = mountExtension(
      createAgentSnapExtension({
        client: makeFakeSnapLike({
          async create() {
            settledRuns += 1
            return { id: SNAPSHOT_ID, commit: SNAPSHOT_COMMIT, reason: "agent-settled", created_at: "2026-01-01T00:00:00Z" }
          },
        }),
        restoreClient: fakeBinHarness.client,
        coalesceDelayMs: 20,
      }),
    )
    try {
      const rejectedModes: FakeCtxOverrides[] = [
        { mode: "rpc", hasUI: true },
        { mode: "print", hasUI: false },
        { mode: "json", hasUI: false },
        { mode: undefined, hasUI: true },
        { mode: "tui", hasUI: false },
      ]
      for (const overrides of rejectedModes) {
        const fake = makeFakeCtx(overrides)
        await ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
        assert.equal(fake.notices.length, 1)
        assert.equal(fake.notices[0]!.type, "warning")
        assert.match(fake.notices[0]!.message, /interactive terminal UI \(tui\)/)
        assert.equal(fake.confirms.length, 0)
      }
      assert.deepEqual(fakeBinHarness.events(), [], "refused modes must never spawn or call the binary")

      const settledHandler = ext.handlers.get("agent_settled")?.[0]
      assert.ok(settledHandler)
      await settledHandler({}, { cwd: "/repo" })
      await sleep(60)
      assert.equal(settledRuns, 1, "scheduler must not be left paused after mode refusal")
    } finally {
      await fakeBinHarness.client.close()
    }
  },
)

test(
  "busy agent is refused asking user to wait for agent to finish",
  { skip: posixOnly },
  async () => {
    const fakeBinHarness = makeFakeHarness()
    const ext = mountExtension(
      createAgentSnapExtension({
        client: makeFakeSnapLike(),
        restoreClient: fakeBinHarness.client,
      }),
    )
    try {
      const fake = makeFakeCtx({ isIdle: () => false })
      await ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
      assert.equal(fake.notices.length, 1)
      assert.equal(fake.notices[0]!.type, "warning")
      assert.match(fake.notices[0]!.message, /wait for the agent to finish/i)
      assert.deepEqual(fakeBinHarness.events(), [])
    } finally {
      await fakeBinHarness.client.close()
    }
  },
)

test("missing restoreClient notifies unavailable cleanly", async () => {
  const ext = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike() }))
  const fake = makeFakeCtx()
  await ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
  assert.equal(fake.notices.length, 1)
  assert.equal(fake.notices[0]!.type, "warning")
  assert.match(fake.notices[0]!.message, /not available/i)
})

test(
  "paused scheduler holds bursty triggers during confirm and restore, then coalesces into one snapshot",
  { skip: posixOnly },
  async () => {
    const fakeBinHarness = makeFakeHarness()
    let settledRuns = 0
    const ext = mountExtension(
      createAgentSnapExtension({
        client: makeFakeSnapLike({
          async create() {
            settledRuns += 1
            return { id: SNAPSHOT_ID, commit: SNAPSHOT_COMMIT, reason: "agent-settled", created_at: "2026-01-01T00:00:00Z" }
          },
        }),
        restoreClient: fakeBinHarness.client,
        coalesceDelayMs: 25,
      }),
    )
    try {
      const settledHandler = ext.handlers.get("agent_settled")?.[0]
      assert.ok(settledHandler)

      const confirmReached = Promise.withResolvers<void>()
      const confirmGate = Promise.withResolvers<void>()

      let extractedCode = ""
      const fake = makeFakeCtx({
        ui: {
          async confirm(_title, message) {
            const match = /^Code: ([0-9a-f]{6})$/m.exec(message)
            assert.ok(match?.[1])
            extractedCode = match[1]
            confirmReached.resolve()
            await confirmGate.promise
            return true
          },
          async input() {
            return extractedCode
          },
        },
      })

      const restorePromise = ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
      await confirmReached.promise

      await settledHandler({}, { cwd: "/repo" })
      await settledHandler({}, { cwd: "/repo" })
      await settledHandler({}, { cwd: "/repo" })
      await sleep(80)
      assert.equal(settledRuns, 0, "automatic snapshots must stay paused while restore is running")

      confirmGate.resolve()
      await restorePromise
      assert.equal(settledRuns, 0, "resumed trigger uses trailing coalesce timer")
      await sleep(80)
      assert.equal(settledRuns, 1, "bursty triggers during pause coalesce into one snapshot after resume")
    } finally {
      await fakeBinHarness.client.close()
    }
  },
)

test(
  "unsupported reports ping reason and old binary reports upgrade reason without asking",
  { skip: posixOnly },
  async () => {
    const reasonHarness = makeFakeHarness({ restorePingReason: "restore needs git 2.30 or later" })
    const oldHarness = makeFakeHarness({ restorePingMode: "old" })
    try {
      const ext1 = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: reasonHarness.client }))
      const fake1 = makeFakeCtx()
      await ext1.runRestore(`${SNAPSHOT_ID} --all`, fake1.ctx)
      assert.equal(fake1.notices.length, 1)
      assert.equal(fake1.notices[0]!.type, "warning")
      assert.match(fake1.notices[0]!.message, /restore needs git 2\.30 or later/)
      assert.equal(fake1.confirms.length, 0)
      assert.deepEqual(reasonHarness.methods("serve"), [])

      const ext2 = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: oldHarness.client }))
      const fake2 = makeFakeCtx()
      await ext2.runRestore(`${SNAPSHOT_ID} --all`, fake2.ctx)
      assert.equal(fake2.notices.length, 1)
      assert.equal(fake2.notices[0]!.type, "warning")
      assert.match(fake2.notices[0]!.message, /cannot apply restores/)
      assert.equal(fake2.confirms.length, 0)
    } finally {
      await reasonHarness.client.close()
      await oldHarness.client.close()
    }
  },
)

test(
  "too_large_to_review notifies totals and hints to narrow paths or use CLI",
  { skip: posixOnly },
  async () => {
    const entries: SnapRestoreEntry[] = []
    for (let i = 0; i < 1050; i += 1) {
      const padded = String(i).padStart(4, "0")
      entries.push(makeEntry(`file-${padded}.txt`, "modify"))
    }
    for (let i = 0; i < 20; i += 1) {
      const padded = String(i).padStart(2, "0")
      entries.push(makeEntry(`z-dirty-${padded}.txt`, "delete", { unstaged: true }))
    }
    const fakeBinHarness = makeFakeHarness({ entries })
    const ext = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: fakeBinHarness.client }))
    try {
      const fake = makeFakeCtx()
      await ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
      assert.equal(fake.notices.length, 1)
      assert.equal(fake.notices[0]!.type, "warning")
      const msg = fake.notices[0]!.message
      assert.match(msg, /1070 entries: 0 create, 1050 modify, 0 type_change, 20 delete\./)
      assert.match(msg, /0 staged, 20 unstaged, 0 untracked, 0 blocked\./)
      assert.match(msg, /narrow/i)
      assert.match(msg, /agent-snap restore/)
      assert.equal(fake.confirms.length, 0)
      assert.equal(fakeBinHarness.methods("restore").includes("snapshot.restore"), false)
    } finally {
      await fakeBinHarness.client.close()
    }
  },
)

test(
  "blocked, changed, and declined each notify appropriately and never call restore",
  { skip: posixOnly },
  async () => {
    const hostileUnmatched = "bad\nline.txt"
    const blockedHarness = makeFakeHarness({
      blockers: ["operation_in_progress"],
      unmatched: [hostileUnmatched],
      entries: [makeEntry("src/locked.ts", "modify", { blocker: "index_flag" })],
    })
    const changedWithBackupHarness = makeFakeHarness({ backupTree: "f".repeat(40) })
    const staleLaterPageEntries: SnapRestoreEntry[] = Array.from({ length: 210 }, (_, i) =>
      makeEntry(`p-${String(i).padStart(3, "0")}.txt`, "modify", i === 205 ? { unstaged: true } : {}),
    )
    const changedStaleHarness = makeFakeHarness({ entries: staleLaterPageEntries, staleAtOffset: 200 })
    const declinedHarness = makeFakeHarness()

    try {
      const blockedExt = mountExtension(
        createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: blockedHarness.client }),
      )
      const blockedCtx = makeFakeCtx()
      await blockedExt.runRestore(`${SNAPSHOT_ID} src/locked.ts ${hostileUnmatched}`, blockedCtx.ctx)
      assert.equal(blockedCtx.notices.length, 1)
      assert.equal(blockedCtx.notices[0]!.type, "warning")
      assert.match(blockedCtx.notices[0]!.message, /operation_in_progress/)
      assert.ok(blockedCtx.notices[0]!.message.includes(quoteName(hostileUnmatched)))
      assert.match(blockedCtx.notices[0]!.message, /index_flag/)
      assert.equal(blockedHarness.methods("restore").includes("snapshot.restore"), false)

      const changedExt1 = mountExtension(
        createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: changedWithBackupHarness.client }),
      )
      const changedCtx1 = makeFakeCtx()
      await changedExt1.runRestore(`${SNAPSHOT_ID} --all`, changedCtx1.ctx)
      assert.equal(changedCtx1.notices.length, 1)
      assert.equal(changedCtx1.notices[0]!.type, "warning")
      assert.match(changedCtx1.notices[0]!.message, /working tree changed/i)
      assert.ok(changedCtx1.notices[0]!.message.includes(BACKUP_ID))
      assert.equal(changedWithBackupHarness.methods("restore").includes("snapshot.restore"), false)

      const changedExt2 = mountExtension(
        createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: changedStaleHarness.client }),
      )
      const changedCtx2 = makeFakeCtx()
      await changedExt2.runRestore(`${SNAPSHOT_ID} --all`, changedCtx2.ctx)
      assert.equal(changedCtx2.notices.length, 1)
      assert.equal(changedCtx2.notices[0]!.type, "warning")
      assert.match(changedCtx2.notices[0]!.message, /working tree changed/i)
      assert.equal(changedStaleHarness.methods("restore").includes("snapshot.restore"), false)

      const declinedExt = mountExtension(
        createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: declinedHarness.client }),
      )
      const cancelCtx = makeFakeCtx({ ui: { confirm: async () => false } })
      await declinedExt.runRestore(`${SNAPSHOT_ID} --all`, cancelCtx.ctx)
      assert.equal(cancelCtx.confirms.length, 1)
      assert.equal(cancelCtx.inputs.length, 0, "input must not be called when confirm returns false")
      assert.equal(cancelCtx.notices.length, 1)
      assert.equal(cancelCtx.notices[0]!.type, "info")
      assert.match(cancelCtx.notices[0]!.message, /declined/i)
      assert.ok(cancelCtx.notices[0]!.message.includes(BACKUP_ID))
      assert.equal(declinedHarness.methods("restore").includes("snapshot.restore"), false)

      let seenCode = ""
      const badCodeCtx = makeFakeCtx({
        ui: {
          async confirm(_title, message) {
            seenCode = /^Code: ([0-9a-f]{6})$/m.exec(message)?.[1] ?? ""
            return true
          },
          async input() {
            return `${seenCode} `
          },
        },
      })
      await declinedExt.runRestore(`${SNAPSHOT_ID} --all`, badCodeCtx.ctx)
      assert.equal(badCodeCtx.inputs.length, 1)
      assert.equal(badCodeCtx.notices.length, 1)
      assert.equal(badCodeCtx.notices[0]!.type, "info")
      assert.match(badCodeCtx.notices[0]!.message, /declined/i)
      assert.equal(declinedHarness.methods("restore").includes("snapshot.restore"), false)
    } finally {
      await blockedHarness.client.close()
      await changedWithBackupHarness.client.close()
      await changedStaleHarness.client.close()
      await declinedHarness.client.close()
    }
  },
)

test(
  "10-minute timeout (600_000 ms) is passed to both confirmRestore and SnapClient.restore",
  { skip: posixOnly },
  async () => {
    assert.equal(RESTORE_TIMEOUT_MS, 600_000)
    const fakeBinHarness = makeFakeHarness({ pingDelayMs: 120, planDelayMs: 120 }, 50)
    const observedRestoreTimeouts: Array<number | undefined> = []
    const originalRestore = SnapClient.prototype.restore
    const restoreClient = fakeBinHarness.client
    restoreClient.restore = async function wrappedRestore(confirmation, options?: SnapRestoreOptions) {
      observedRestoreTimeouts.push(options?.timeoutMs)
      return originalRestore.call(this, confirmation, options)
    }

    const observedSetTimeoutDelays: number[] = []
    const originalSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (typeof delay === "number") observedSetTimeoutDelays.push(delay)
      return originalSetTimeout(callback, delay, ...args)
    }) as typeof setTimeout

    const ext = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient }))
    try {
      const fake = makeFakeCtx()
      await ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
      assert.equal(fake.notices.length, 1)
      assert.equal(fake.notices[0]!.type, "info")
      assert.match(fake.notices[0]!.message, /restore applied/)
      assert.deepEqual(observedRestoreTimeouts, [600_000])
      const confirmTimers = observedSetTimeoutDelays.filter((ms) => ms >= 590_000 && ms <= 600_000)
      assert.ok(confirmTimers.length >= 2, `expected 10-minute timers for confirmRestore and restore, saw: ${JSON.stringify(observedSetTimeoutDelays)}`)
      assert.ok(observedSetTimeoutDelays.includes(600_000), "expected exact 600_000 ms timer in SnapClient.restore")
    } finally {
      globalThis.setTimeout = originalSetTimeout
      await restoreClient.close()
    }
  },
)

test(
  "applied and already_applied notify quoted paths, backup ID, host pi on backup, and never say nothing was written",
  { skip: posixOnly },
  async () => {
    const hostileTarget = 'dir/bad\n"quote"\\path.txt'
    const manyTargets = [hostileTarget, ...Array.from({ length: 12 }, (_, i) => `p-${String(i).padStart(2, "0")}.txt`)]
    const appliedHarness = makeFakeHarness({
      restoreReply: {
        result: makeRestoreResult({
          outcome: "applied",
          totals: { planned: 13, at_target: 13, at_current: 0, at_neither: 0, unplanned: 0 },
          at_target: manyTargets,
        }),
      },
    })
    const alreadyHarness = makeFakeHarness({
      restoreReply: {
        result: makeRestoreResult({
          outcome: "already_applied",
          totals: { planned: 0, at_target: 0, at_current: 0, at_neither: 0, unplanned: 0 },
          at_target: [],
        }),
      },
    })
    try {
      const ext1 = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: appliedHarness.client }))
      const fake1 = makeFakeCtx()
      await ext1.runRestore(`${SNAPSHOT_ID} --all`, fake1.ctx)
      assert.equal(fake1.notices.length, 1)
      assert.equal(fake1.notices[0]!.type, "info")
      const appliedMsg = fake1.notices[0]!.message
      assert.match(appliedMsg, /restore applied/)
      assert.ok(appliedMsg.includes(SNAPSHOT_ID))
      assert.ok(appliedMsg.includes(BACKUP_ID))
      assert.ok(appliedMsg.includes(quoteName(hostileTarget)))
      assert.match(appliedMsg, /\.\.\. and 3 more/)
      assert.doesNotMatch(appliedMsg, /nothing was written|wrote nothing/i)

      const createReq = appliedHarness.events().find((event) => event.method === "snapshot.create")
      assert.equal(createReq?.params?.host, "pi")
      assert.equal(createReq?.params?.source, "restore-backup")

      const ext2 = mountExtension(createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: alreadyHarness.client }))
      const fake2 = makeFakeCtx()
      await ext2.runRestore(`${SNAPSHOT_ID} --all`, fake2.ctx)
      assert.equal(fake2.notices.length, 1)
      assert.equal(fake2.notices[0]!.type, "info")
      assert.match(fake2.notices[0]!.message, /restore already_applied/)
      assert.ok(fake2.notices[0]!.message.includes(BACKUP_ID))
      assert.doesNotMatch(fake2.notices[0]!.message, /nothing was written|wrote nothing/i)
    } finally {
      await appliedHarness.client.close()
      await alreadyHarness.client.close()
    }
  },
)

test(
  "stopped and unknown quote result.error, never log it, never say nothing was written, and name both recovery steps",
  { skip: posixOnly },
  async () => {
    const secretError = 'git exit status 128\n\x1b[31mTOP_SECRET_FILTER_OUTPUT "line"\x1b[0m'
    const hostilePath = "a\x1b[2J\nb.txt"

    const stoppedHarness = makeFakeHarness({
      entries: [makeEntry("docs/b.md", "modify"), makeEntry("src/a.ts", "modify", { unstaged: true })],
      restoreReply: {
        result: makeRestoreResult({
          outcome: "stopped",
          paths: ["src/a.ts", "docs/b.md"],
          after_tree: AFTER_TREE,
          error: secretError,
          totals: { planned: 2, at_target: 1, at_current: 0, at_neither: 1, unplanned: 1 },
          at_target: ["docs/b.md"],
          at_current: [],
          at_neither: ["src/a.ts"],
          unplanned: [hostilePath],
        }),
      },
    })

    const unknownHarness = makeFakeHarness({
      restoreReply: {
        result: makeRestoreResult({
          outcome: "unknown",
          after_tree: AFTER_TREE,
          error: secretError,
          totals: { planned: 1, at_target: 0, at_current: 0, at_neither: 1, unplanned: 0 },
          at_target: [],
          at_current: [],
          at_neither: ["file.txt"],
          unplanned: [],
        }),
      },
    })

    const unsafeScopePath = "dir/café.txt"
    const unsafeStoppedHarness = makeFakeHarness({
      entries: [makeEntry(unsafeScopePath, "modify")],
      restoreReply: {
        result: makeRestoreResult({
          outcome: "stopped",
          paths: [unsafeScopePath],
          after_tree: AFTER_TREE,
          error: "git exit status 128\nfailed",
          totals: { planned: 1, at_target: 0, at_current: 1, at_neither: 0, unplanned: 0 },
          at_target: [],
          at_current: [unsafeScopePath],
          at_neither: [],
          unplanned: [],
        }),
      },
    })

    try {
      const logs1: string[] = []
      const ext1 = mountExtension(
        createAgentSnapExtension({
          client: makeFakeSnapLike(),
          restoreClient: stoppedHarness.client,
          log: (message) => logs1.push(message),
        }),
        logs1,
      )
      const ctx1 = makeFakeCtx()
      await ext1.runRestore(`${SNAPSHOT_ID} src/a.ts docs/b.md`, ctx1.ctx)
      assert.equal(ctx1.notices.length, 1)
      assert.equal(ctx1.notices[0]!.type, "error")
      const stoppedMsg = ctx1.notices[0]!.message
      assert.match(stoppedMsg, /restore stopped/)
      assert.ok(stoppedMsg.includes(BACKUP_ID))
      assert.ok(stoppedMsg.includes(quoteName(hostilePath)))
      assert.ok(stoppedMsg.includes(`error: ${quoteName(secretError)}`))
      assert.equal(stoppedMsg.includes("\x1b"), false, "raw ANSI escape must never appear in notification")
      assert.doesNotMatch(stoppedMsg, /nothing was written|wrote nothing/i)
      assert.ok(stoppedMsg.includes(`agent-snap restore-plan ${SNAPSHOT_ID} --path src/a.ts --path docs/b.md`))
      assert.ok(stoppedMsg.includes(`/agent-snap-restore ${BACKUP_ID} src/a.ts docs/b.md`))
      assert.match(stoppedMsg, /records its own backup first/i)
      assert.equal(logs1.some((line) => line.includes("TOP_SECRET_FILTER_OUTPUT")), false, "result.error must NEVER be logged")
      assert.deepEqual(logs1, [])

      const logs2: string[] = []
      const ext2 = mountExtension(
        createAgentSnapExtension({
          client: makeFakeSnapLike(),
          restoreClient: unknownHarness.client,
          log: (message) => logs2.push(message),
        }),
        logs2,
      )
      const ctx2 = makeFakeCtx()
      await ext2.runRestore(`${SNAPSHOT_ID} --all`, ctx2.ctx)
      assert.equal(ctx2.notices.length, 1)
      assert.equal(ctx2.notices[0]!.type, "error")
      const unknownMsg = ctx2.notices[0]!.message
      assert.match(unknownMsg, /restore unknown/)
      assert.ok(unknownMsg.includes(BACKUP_ID))
      assert.ok(unknownMsg.includes(`error: ${quoteName(secretError)}`))
      assert.doesNotMatch(unknownMsg, /nothing was written|wrote nothing/i)
      assert.match(unknownMsg, /line-ending rule/i)
      assert.match(unknownMsg, /HEAD changed since the snapshot/i)
      assert.ok(unknownMsg.includes(`agent-snap restore-plan ${SNAPSHOT_ID}`))
      assert.ok(unknownMsg.includes(`/agent-snap-restore ${BACKUP_ID} --all`))
      assert.equal(logs2.some((line) => line.includes("TOP_SECRET_FILTER_OUTPUT")), false, "result.error must NEVER be logged")

      const ext3 = mountExtension(
        createAgentSnapExtension({ client: makeFakeSnapLike(), restoreClient: unsafeStoppedHarness.client }),
      )
      const ctx3 = makeFakeCtx()
      await ext3.runRestore(`${SNAPSHOT_ID} ${unsafeScopePath}`, ctx3.ctx)
      assert.equal(ctx3.notices.length, 1)
      assert.equal(ctx3.notices[0]!.type, "error")
      assert.equal(ctx3.notices[0]!.message.includes(`/agent-snap-restore ${BACKUP_ID} ${unsafeScopePath}`), false)
      assert.ok(ctx3.notices[0]!.message.includes(`/agent-snap-restore ${BACKUP_ID}`))
    } finally {
      await stoppedHarness.client.close()
      await unknownHarness.client.close()
      await unsafeStoppedHarness.client.close()
    }
  },
)

test(
  "SnapRestoreOutcomeUnknownError and pre-write errors notify user and still resume scheduler",
  { skip: posixOnly },
  async () => {
    const unknownOutcomeHarness = makeFakeHarness({ restoreExitWithoutReply: true })
    const preWriteErrorHarness = makeFakeHarness({ planError: { code: -32001, message: `snapshot not found: ${SNAPSHOT_ID}` } })

    try {
      let settledRuns1 = 0
      const ext1 = mountExtension(
        createAgentSnapExtension({
          client: makeFakeSnapLike({
            async create() {
              settledRuns1 += 1
              return { id: SNAPSHOT_ID, commit: SNAPSHOT_COMMIT, reason: "agent-settled", created_at: "2026-01-01T00:00:00Z" }
            },
          }),
          restoreClient: unknownOutcomeHarness.client,
          coalesceDelayMs: 20,
        }),
      )
      const settledHandler1 = ext1.handlers.get("agent_settled")?.[0]
      assert.ok(settledHandler1)

      const ctx1 = makeFakeCtx()
      await ext1.runRestore(`${SNAPSHOT_ID} --all`, ctx1.ctx)
      assert.equal(ctx1.notices.length, 1)
      assert.equal(ctx1.notices[0]!.type, "error")
      assert.match(ctx1.notices[0]!.message, /restore outcome unknown/i)
      assert.ok(ctx1.notices[0]!.message.includes(BACKUP_ID))
      assert.match(ctx1.notices[0]!.message, /write may still be running/i)

      await settledHandler1({}, { cwd: "/repo" })
      await sleep(60)
      assert.equal(settledRuns1, 1, "scheduler must resume after SnapRestoreOutcomeUnknownError")

      let settledRuns2 = 0
      const ext2 = mountExtension(
        createAgentSnapExtension({
          client: makeFakeSnapLike({
            async create() {
              settledRuns2 += 1
              return { id: SNAPSHOT_ID, commit: SNAPSHOT_COMMIT, reason: "agent-settled", created_at: "2026-01-01T00:00:00Z" }
            },
          }),
          restoreClient: preWriteErrorHarness.client,
          coalesceDelayMs: 20,
        }),
      )
      const settledHandler2 = ext2.handlers.get("agent_settled")?.[0]
      assert.ok(settledHandler2)

      const ctx2 = makeFakeCtx()
      await ext2.runRestore(`${SNAPSHOT_ID} --all`, ctx2.ctx)
      assert.equal(ctx2.notices.length, 1)
      assert.equal(ctx2.notices[0]!.type, "error")
      assert.match(ctx2.notices[0]!.message, /snapshot not found/)

      await settledHandler2({}, { cwd: "/repo" })
      await sleep(60)
      assert.equal(settledRuns2, 1, "scheduler must resume after pre-write error")
    } finally {
      await unknownOutcomeHarness.client.close()
      await preWriteErrorHarness.client.close()
    }
  },
)

test(
  "restore client is a separate instance",
  { skip: posixOnly },
  async () => {
    const harnessA = makeFakeHarness()
    const harnessB = makeFakeHarness()
    const created: SnapClient[] = []
    const closed: SnapClient[] = []
    const originalFromEnv = SnapClient.fromEnv

    const wrapClose = (client: SnapClient) => {
      const originalClose = client.close.bind(client)
      client.close = async () => {
        closed.push(client)
        await originalClose()
      }
      return client
    }

    const pool = [wrapClose(harnessA.client), wrapClose(harnessB.client)]
    SnapClient.fromEnv = (() => {
      const next = pool.shift()
      assert.ok(next, "expected at most two SnapClient.fromEnv() calls")
      created.push(next)
      return next
    }) as typeof SnapClient.fromEnv

    try {
      const ext = mountExtension(agentSnapExtension as unknown as (pi: never) => void)
      assert.equal(created.length, 2, "default factory must construct two SnapClient instances")
      assert.notEqual(created[0], created[1], "restore client must not be the SnapLike client instance")

      const sessionStart = ext.handlers.get("session_start")?.[0]
      const sessionShutdown = ext.handlers.get("session_shutdown")?.[0]
      const listTool = ext.tools.get("agent_snap_list")
      assert.ok(sessionStart && sessionShutdown && listTool)

      await sessionStart({ type: "session_start" }, { cwd: "/repo" })
      await listTool.execute("call-1", {}, undefined, undefined, { cwd: "/repo" })
      assert.deepEqual(harnessA.methods("serve"), ["snapshot.create", "snapshot.list"])
      assert.deepEqual(harnessB.events(), [], "tools and hooks must never touch the restore client")

      const beforeRestoreCountA = harnessA.events().length
      const fake = makeFakeCtx()
      await ext.runRestore(`${SNAPSHOT_ID} --all`, fake.ctx)
      assert.equal(fake.notices[0]?.type, "info")
      assert.match(fake.notices[0]?.message ?? "", /restore applied/)
      assert.equal(harnessA.events().length, beforeRestoreCountA, "/agent-snap-restore must never touch the SnapLike client")
      assert.ok(harnessB.methods("restore").includes("snapshot.restore"))

      await sessionShutdown({ type: "session_shutdown" }, { cwd: "/repo" })
      assert.deepEqual(closed, [created[0], created[1]], "session_shutdown must close both distinct clients")
    } finally {
      SnapClient.fromEnv = originalFromEnv
      await harnessA.client.close()
      await harnessB.client.close()
    }
  },
)
