import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { SnapRetentionReportUnsupportedError, type SnapDiff, type SnapDiffFile, type SnapDiffPage, type SnapLike, type SnapRestorePlan, type SnapRestorePlanOptions, type SnapRetentionReport } from "@agent-snap/core"
import { discoverAndLoadExtensions, type LoadExtensionsResult } from "@earendil-works/pi-coding-agent"
import { createAgentSnapExtension } from "../src/extension.js"

const distEntry = fileURLToPath(new URL("../dist/extension.js", import.meta.url))

type ExtensionShape = {
  path: string
  resolvedPath: string
  tools: Map<string, unknown>
  handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>
  commands: Map<string, unknown>
}

function load(): Promise<ExtensionShape> {
  return discoverAndLoadExtensions([distEntry], process.cwd()).then((result: LoadExtensionsResult) => {
    assert.equal(result.errors.length, 0, `official loader reported errors: ${JSON.stringify(result.errors)}`)
    const mine = (result.extensions as unknown as ExtensionShape[]).filter((extension) => extension.path === distEntry)
    assert.equal(mine.length, 1, "expected exactly one loaded instance of the agent-snap extension")
    return mine[0] as ExtensionShape
  })
}

function fakeCtx(cwd: string) {
  return {
    cwd,
    mode: "tui",
    hasUI: true,
    ui: { notify: () => {}, select: async () => undefined, confirm: async () => false, input: async () => undefined },
    isIdle: () => true,
    isProjectTrusted: () => true,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
  }
}

test("package.json declares pi.extensions pointing at the built entry", () => {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
    pi?: { extensions?: string[] }
    peerDependencies?: Record<string, string>
  }
  assert.deepEqual(manifest.pi?.extensions, ["dist/extension.js"])
  assert.ok(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "must declare the pi-coding-agent peer dependency")
  assert.ok(manifest.peerDependencies?.["@earendil-works/pi-ai"], "must declare the pi-ai peer dependency")
})

test("the official Pi loader loads the built extension and registers tools, handlers, and commands", async () => {
  const extension = await load()
  assert.ok(extension.tools.has("agent_snap_create"), "missing create tool")
  assert.ok(extension.tools.has("agent_snap_list"), "missing list tool")
  assert.ok(extension.tools.has("agent_snap_get"), "missing get tool")
  assert.ok(extension.tools.has("agent_snap_diff"), "missing diff tool")
  assert.ok(extension.tools.has("agent_snap_restore_plan"), "missing restore plan tool")
  assert.ok(extension.tools.has("agent_snap_retention_report"), "missing retention report tool")
  assert.deepEqual([...extension.tools.keys(), ...extension.commands.keys()].filter((name) => /drop|delete|prune|remove/i.test(name)), [], "no tool or command may delete")
  assert.ok(extension.handlers.has("session_start"), "missing session_start baseline handler")
  assert.ok(extension.handlers.has("agent_settled"), "missing agent_settled handler")
  assert.ok(extension.handlers.has("session_shutdown"), "missing session_shutdown cleanup handler")
  assert.ok(extension.commands.has("agent-snap-create"), "missing create command")
  assert.ok(extension.commands.has("agent-snap-list"), "missing list command")
  assert.ok(extension.commands.has("agent-snap-get"), "missing get command")
  assert.ok(extension.commands.has("agent-snap-diff"), "missing diff command")
  assert.ok(extension.commands.has("agent-snap-restore"), "missing restore command")
})

test(
  "the get tool and command describe a snapshot through the official loader",
  { skip: process.platform === "win32" ? "fake binary wrapper is POSIX-only" : false },
  async () => {
    const { dir, log, wrapper } = makeFakeBinary()
    const previous = process.env.AGENT_SNAP_BIN
    process.env.AGENT_SNAP_BIN = wrapper
    process.env.FAKE_AGENT_SNAP_LOG = log
    const id = "20260101T000000.000000000Z-0123456789ab"
    try {
      const extension = await load()
      const tool = extension.tools.get("agent_snap_get") as {
        definition: { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }
      }
      const command = extension.commands.get("agent-snap-get") as { handler: (args: string, ctx: unknown) => Promise<void> }
      const sessionShutdown = extension.handlers.get("session_shutdown")?.[0]
      const notes: string[] = []
      const base = fakeCtx(dir)
      const ctx = { ...base, ui: { ...base.ui, notify: (message: string) => notes.push(message) } }

      const result = await tool.definition.execute("call-1", { id }, undefined, undefined, ctx)
      await command.handler(` ${id} `, ctx)
      await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx)

      const text = result.content[0]?.text ?? ""
      assert.equal(
        text,
        `Snapshot ${id}\ncommit: 0123456789ab0000000000000000000000000000\ntree: 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n` +
          "reason: manual\ncreated: 2026-01-01T00:00:00Z\n" +
          "parent: fedcba9876540000000000000000000000000000 (snapshot 20251231T000000.000000000Z-fedcba987654)\n" +
          "changed files:\n  src/a.ts",
      )
      assert.deepEqual(notes, [text])
      const gets = readFakeLog(log).filter((entry) => entry.event === "request" && entry.method === "snapshot.get")
      assert.deepEqual(
        gets.map((entry) => entry.params),
        [
          { cwd: dir, id },
          { cwd: dir, id },
        ],
      )
    } finally {
      if (previous === undefined) delete process.env.AGENT_SNAP_BIN
      else process.env.AGENT_SNAP_BIN = previous
      delete process.env.FAKE_AGENT_SNAP_LOG
    }
  },
)

test(
  "the diff tool and command render a page through the official loader",
  { skip: process.platform === "win32" ? "fake binary wrapper is POSIX-only" : false },
  async () => {
    const { dir, log, wrapper } = makeFakeBinary()
    const previous = process.env.AGENT_SNAP_BIN
    process.env.AGENT_SNAP_BIN = wrapper
    process.env.FAKE_AGENT_SNAP_LOG = log
    const from = "20260101T000000.000000000Z-1a2b3c4d5e6f"
    const to = "20260102T000000.000000000Z-9f8e7d6c5b4a"
    try {
      const extension = await load()
      const tool = extension.tools.get("agent_snap_diff") as {
        definition: { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: { diff: { offset: number } } }> }
      }
      const command = extension.commands.get("agent-snap-diff") as { handler: (args: string, ctx: unknown) => Promise<void> }
      const sessionShutdown = extension.handlers.get("session_shutdown")?.[0]
      const notes: string[] = []
      const base = fakeCtx(dir)
      const ctx = { ...base, ui: { ...base.ui, notify: (message: string) => notes.push(message) } }

      const result = await tool.definition.execute("call-1", { from, to, offset: 4, max_patch_bytes: 2048 }, undefined, undefined, ctx)
      await command.handler(` ${from} ${to} `, ctx)
      await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx)

      const text = result.content[0]?.text ?? ""
      assert.ok(text.startsWith(`Git evidence: snapshot diff (read-only)\nfrom ${from}\nto   ${to}\n9 files changed, +14 -5. Files 5-7 of 9.\n`), text)
      assert.equal(result.details.diff.offset, 4)
      assert.equal(notes.length, 1)
      assert.equal(notes[0]?.split("\n").length, 12)
      const diffs = readFakeLog(log).filter((entry) => entry.event === "request" && entry.method === "snapshot.diff")
      assert.deepEqual(
        diffs.map((entry) => entry.params),
        [
          { cwd: dir, from, to, offset: 4, max_patch_bytes: 2048 },
          { cwd: dir, from, to },
        ],
      )
    } finally {
      if (previous === undefined) delete process.env.AGENT_SNAP_BIN
      else process.env.AGENT_SNAP_BIN = previous
      delete process.env.FAKE_AGENT_SNAP_LOG
    }
  },
)

test(
  "lifecycle through the official loader with a recording fake binary",
  { skip: process.platform === "win32" ? "fake binary wrapper is POSIX-only" : false },
  async () => {
    const { dir, log, wrapper } = makeFakeBinary()
    const previous = process.env.AGENT_SNAP_BIN
    process.env.AGENT_SNAP_BIN = wrapper
    process.env.FAKE_AGENT_SNAP_MODE = "record"
    process.env.FAKE_AGENT_SNAP_LOG = log
    try {
      const extension = await load()
      const sessionStart = extension.handlers.get("session_start")?.[0]
      const agentSettled = extension.handlers.get("agent_settled")?.[0]
      const sessionShutdown = extension.handlers.get("session_shutdown")?.[0]
      assert.ok(sessionStart && agentSettled && sessionShutdown, "handlers must be registered")

      const ctx = fakeCtx(dir)
      await sessionStart({ type: "session_start", reason: "startup" }, ctx)
      await agentSettled({ type: "agent_settled" }, ctx)
      await agentSettled({ type: "agent_settled" }, ctx)
      await sessionShutdown({ type: "session_shutdown", reason: "quit" }, ctx)

      const entries = readFakeLog(log)
      const creates = entries.filter((entry) => entry.event === "request" && entry.method === "snapshot.create")
      assert.deepEqual(
        creates.map((entry) => entry.params),
        [
          { cwd: dir, reason: "session-start", source: "session-start", host: "pi" },
          { cwd: dir, reason: "agent-settled", source: "agent-settled", host: "pi" },
        ],
        "one baseline and one coalesced settled snapshot, each with its source and the pi host",
      )
    } finally {
      if (previous === undefined) delete process.env.AGENT_SNAP_BIN
      else process.env.AGENT_SNAP_BIN = previous
      delete process.env.FAKE_AGENT_SNAP_MODE
      delete process.env.FAKE_AGENT_SNAP_LOG
    }
  },
)

test(
  "the create tool and command send their own source and the pi host",
  { skip: process.platform === "win32" ? "fake binary wrapper is POSIX-only" : false },
  async () => {
    const { dir, log, wrapper } = makeFakeBinary()
    const previous = process.env.AGENT_SNAP_BIN
    process.env.AGENT_SNAP_BIN = wrapper
    process.env.FAKE_AGENT_SNAP_LOG = log
    try {
      const extension = await load()
      const tool = extension.tools.get("agent_snap_create") as {
        definition: { execute: (...args: unknown[]) => Promise<{ details: { snapshot: { source?: string; host?: string } } }> }
      }
      const command = extension.commands.get("agent-snap-create") as { handler: (args: string, ctx: unknown) => Promise<void> }
      const sessionShutdown = extension.handlers.get("session_shutdown")?.[0]
      const ctx = fakeCtx(dir)

      const result = await tool.definition.execute("call-1", {}, undefined, undefined, ctx)
      await command.handler(" before refactor ", ctx)
      await sessionShutdown?.({ type: "session_shutdown", reason: "quit" }, ctx)

      assert.deepEqual(result.details.snapshot.source, "tool")
      assert.deepEqual(result.details.snapshot.host, "pi")
      const creates = readFakeLog(log).filter((entry) => entry.event === "request" && entry.method === "snapshot.create")
      assert.deepEqual(
        creates.map((entry) => entry.params),
        [
          { cwd: dir, reason: "manual", source: "tool", host: "pi" },
          { cwd: dir, reason: "before refactor", source: "command", host: "pi" },
        ],
      )
    } finally {
      if (previous === undefined) delete process.env.AGENT_SNAP_BIN
      else process.env.AGENT_SNAP_BIN = previous
      delete process.env.FAKE_AGENT_SNAP_LOG
    }
  },
)

function makeFakeBinary() {
  const dir = mkdtempSync(join(tmpdir(), "agent-snap-pi-fake-"))
  const log = join(dir, "fake.log")
  const fixture = fileURLToPath(new URL("../../core/test/fixtures/fake-agent-snap.mjs", import.meta.url))
  const wrapper = join(dir, "fake-agent-snap")
  writeFileSync(wrapper, `#!/bin/sh\nexec node ${JSON.stringify(fixture)} serve\n`, { mode: 0o755 })
  return { dir, log, wrapper }
}

function readFakeLog(log: string): Array<Record<string, unknown>> {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

const fromID = "20261029T101500.123456789Z-1a2b3c4d5e6f"
const toID = "20261029T104200.987654321Z-9f8e7d6c5b4a"

const sides = {
  from: { id: fromID, commit: "1a2b3c4d5e6f0000000000000000000000000000" },
  to: { id: toID, commit: "9f8e7d6c5b4a0000000000000000000000000000" },
}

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

const diffPage: SnapDiff = {
  ...sides,
  offset: 10,
  next_offset: 15,
  totals: { files: 30, additions: 40, deletions: 9 },
  files: [
    file({
      path: "src/server.go",
      additions: 2,
      patch: "full",
      hunks: [
        {
          old_start: 88,
          old_lines: 2,
          new_start: 88,
          new_lines: 4,
          section: "func dispatch() {",
          text: ' \tcase "snapshot.get":\n+\tcase "snapshot.diff":\n+\t\treturn diffSnapshots()\n \tdefault:\n',
        },
      ],
    }),
    file({
      status: "renamed",
      path: "src/util.go",
      old_path: "src/helpers.go",
      similarity: 92,
      additions: 1,
      deletions: 1,
      patch: "full",
      hunks: [{ old_start: 3, old_lines: 1, new_start: 3, new_lines: 1, text: "-old\n+new\n" }],
    }),
    file({ status: "added", path: "assets/logo.png", old_mode: undefined, old_oid: undefined, patch: "binary" }),
    file({
      status: "added",
      path: "docs/caf�.md",
      old_mode: undefined,
      old_oid: undefined,
      additions: 2,
      patch: "full",
      lossy: true,
      hunks: [{ old_start: 0, old_lines: 0, new_start: 1, new_lines: 2, text: "+hello\n\\ No newline at end of file\n" }],
    }),
    file({
      path: "src/big.go",
      additions: 120,
      deletions: 30,
      patch: "truncated",
      patch_bytes: 4096,
      hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 2, section: "package big", text: " package big\n+// generated\n" }],
    }),
    file({ path: "src/later.go", additions: 3, deletions: 1 }),
    file({ status: "deleted", path: "old.txt", new_mode: undefined, new_oid: undefined, deletions: 4 }),
  ],
}

const citation = "Cite a finding as `<path> @@ -a,b +c,d @@` from this output. Lines not shown here are not evidence."

const diffPageLines = [
  "Git evidence: snapshot diff (read-only)",
  `from ${fromID}`,
  `to   ${toID}`,
  "30 files changed, +40 -9. Files 11-17 of 30.",
  "",
  "11  modified  src/server.go  +2 -0",
  "12  renamed  src/util.go <- src/helpers.go (92%)  +1 -1",
  "13  added  assets/logo.png  binary",
  "14  added  docs/caf�.md  +2 -0",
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
  "== 14 docs/caf�.md (non-UTF-8 bytes shown as U+FFFD)",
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
]

const oversizePage: SnapDiff = {
  ...sides,
  offset: 0,
  totals: { files: 1, additions: 5000, deletions: 0 },
  files: [file({ status: "added", path: "data.json", old_mode: undefined, old_oid: undefined, additions: 5000, patch: "truncated" })],
}

const oversizeText = [
  "Git evidence: snapshot diff (read-only)",
  `from ${fromID}`,
  `to   ${toID}`,
  "1 files changed, +5000 -0. Files 1-1 of 1.",
  "",
  "1  added  data.json  +5000 -0",
  "",
  "== 1 data.json",
  "Patch truncated. The rest of this file is over 1048576 bytes and cannot be shown.",
  "",
  citation,
].join("\n")

const emptyPage: SnapDiff = { ...sides, offset: 0, totals: { files: 0, additions: 0, deletions: 0 }, files: [] }

const emptyText = [
  "Git evidence: snapshot diff (read-only)",
  `from ${fromID}`,
  `to   ${toID}`,
  "No files changed.",
  "",
  citation,
].join("\n")

const pastEndPage: SnapDiff = { ...sides, offset: 4, totals: { files: 3, additions: 2, deletions: 1 }, files: [] }

const pastEndText = [
  "Git evidence: snapshot diff (read-only)",
  `from ${fromID}`,
  `to   ${toID}`,
  "3 files changed, +2 -1. No files at offset 4.",
  "",
  citation,
].join("\n")

interface DiffCall {
  cwd: string
  from: string
  to: string
  page?: SnapDiffPage
  signal?: AbortSignal
}

type DiffTool = {
  parameters: { properties: Record<string, { minimum?: number; maximum?: number; type?: string }> }
  execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: { diff: SnapDiff } }>
}

type DiffCommand = { handler: (args: string, ctx: unknown) => Promise<void> }

function loadDiff(result: SnapDiff) {
  const diffs: DiffCall[] = []
  const client: SnapLike = {
    async create() {
      throw new Error("unexpected create")
    },
    async list() {
      return []
    },
    async get() {
      throw new Error("unexpected get")
    },
    async diff(cwd, from, to, page, signal) {
      diffs.push({ cwd, from, to, page, signal })
      return result
    },
    async restorePlan() {
      throw new Error("unexpected restorePlan")
    },
    async retentionReport() {
      throw new Error("unexpected retentionReport")
    },
    async close() {},
  }
  const tools = new Map<string, unknown>()
  const commands = new Map<string, unknown>()
  const pi = {
    on() {},
    registerTool: (definition: { name: string }) => tools.set(definition.name, definition),
    registerCommand: (name: string, options: unknown) => commands.set(name, options),
  }
  createAgentSnapExtension({ client })(pi as never)
  return { diffs, tool: tools.get("agent_snap_diff") as DiffTool, command: commands.get("agent-snap-diff") as DiffCommand }
}

async function runDiff(result: SnapDiff): Promise<string> {
  const { tool } = loadDiff(result)
  const reply = await tool.execute("call-1", { from: fromID, to: toID }, undefined, undefined, fakeCtx("/repo"))
  return reply.content[0]?.text ?? ""
}

test("agent_snap_diff renders full, renamed, binary, lossy, truncated, and deferred files", async () => {
  assert.equal(await runDiff(diffPage), diffPageLines.join("\n"))
})

test("agent_snap_diff names a truncated file that cannot be shown whole", async () => {
  assert.equal(await runDiff(oversizePage), oversizeText)
})

test("agent_snap_diff reports an empty diff and an offset past the end", async () => {
  assert.equal(await runDiff(emptyPage), emptyText)
  assert.equal(await runDiff(pastEndPage), pastEndText)
})

test("agent_snap_diff passes cwd, ids, page fields only when given, and the signal, and returns the page as details", async () => {
  const { tool, diffs } = loadDiff(diffPage)
  const signal = new AbortController().signal
  const ctx = fakeCtx("/repo")
  const reply = await tool.execute("call-1", { from: fromID, to: toID }, signal, undefined, ctx)
  await tool.execute("call-2", { from: fromID, to: toID, cwd: "/other", offset: 0, max_patch_bytes: 2048 }, signal, undefined, ctx)
  await tool.execute("call-3", { from: fromID, to: toID, offset: 15 }, signal, undefined, ctx)
  assert.deepEqual(reply.details, { diff: diffPage })
  assert.deepEqual(diffs, [
    { cwd: "/repo", from: fromID, to: toID, page: {}, signal },
    { cwd: "/other", from: fromID, to: toID, page: { offset: 0, maxPatchBytes: 2048 }, signal },
    { cwd: "/repo", from: fromID, to: toID, page: { offset: 15 }, signal },
  ])
})

test("agent_snap_diff bounds offset and max_patch_bytes in its schema", () => {
  const { tool } = loadDiff(emptyPage)
  const { offset, max_patch_bytes } = tool.parameters.properties
  assert.deepEqual([offset?.type, offset?.minimum, offset?.maximum], ["integer", 0, 2147483647])
  assert.deepEqual([max_patch_bytes?.type, max_patch_bytes?.minimum, max_patch_bytes?.maximum], ["integer", 1024, 1048576])
})

test("the diff command notifies the first 12 lines and asks for two ids", async () => {
  const { command, diffs } = loadDiff(diffPage)
  const notes: Array<[string, string | undefined]> = []
  const base = fakeCtx("/repo")
  const ctx = { ...base, ui: { ...base.ui, notify: (message: string, type?: string) => notes.push([message, type]) } }
  await command.handler(`  ${fromID}   ${toID} `, ctx)
  await command.handler(fromID, ctx)
  await command.handler("", ctx)
  await command.handler(`${fromID} ${toID} extra`, ctx)
  assert.deepEqual(diffs, [{ cwd: "/repo", from: fromID, to: toID, page: undefined, signal: undefined }])
  assert.deepEqual(notes, [
    [diffPageLines.slice(0, 12).join("\n"), "info"],
    ["Usage: agent-snap-diff <from> <to>", "warning"],
    ["Usage: agent-snap-diff <from> <to>", "warning"],
    ["Usage: agent-snap-diff <from> <to>", "warning"],
  ])
})

const planID = "20261029T101500.123456789Z-1a2b3c4d5e6f"
const planTree = "9c1e7a3f00000000000000000000000000000000"
const planSnapshot = { id: planID, commit: "1a2b3c4d5e6f0000000000000000000000000000", tree: "7f3e9b2a00000000000000000000000000000000" }
const side = (oid: string, mode = "100644") => ({ mode, oid })
const noTotals = { entries: 0, create: 0, modify: 0, type_change: 0, delete: 0, staged: 0, unstaged: 0, untracked: 0, blocked: 0 }
const wholePlanNotice = `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${planID} --all\`.`
const scopedPlanNotice = (paths: string[]) =>
  `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${planID} ${paths.join(" ")}\`.`
const unsafeScopedPlanNotice = `This plan changed nothing. A person can apply it in Pi with \`/agent-snap-restore ${planID}\` and each scope path listed above (use \`agent-snap restore\` in a terminal for paths with spaces or tabs).`

const applicablePlan: SnapRestorePlan = {
  snapshot: planSnapshot,
  current_tree: planTree,
  result_tree: planSnapshot.tree,
  applicable: true,
  blockers: [],
  unmatched: [],
  offset: 0,
  totals: { entries: 3, create: 1, modify: 1, type_change: 0, delete: 1, staged: 1, unstaged: 1, untracked: 0, blocked: 0 },
  entries: [
    { path: "README.md", action: "modify", current: side("8792505e"), target: side("83db48f8"), unstaged: true },
    { path: "docs/old.md", action: "delete", current: side("e69de29b"), staged: true },
    { path: "src/server.go", action: "create", target: side("5716ca59") },
  ],
}

const applicableLines = [
  "Git evidence: restore plan (read-only)",
  `snapshot ${planID}`,
  "scope: whole tree",
  `current_tree ${planTree}`,
  "applicable: yes",
  "3 entries: 1 create, 1 modify, 0 type_change, 1 delete. 1 staged, 1 unstaged, 0 untracked, 0 blocked.",
  "Entries 1-3 of 3.",
  "",
  "1  modify  README.md  flags: unstaged",
  "2  delete  docs/old.md  flags: staged",
  "3  create  src/server.go",
  "",
  wholePlanNotice,
]

const blockedPlan: SnapRestorePlan = {
  snapshot: planSnapshot,
  paths: ["src", "docs/missing"],
  current_tree: planTree,
  applicable: false,
  blockers: ["operation_in_progress", "sparse_checkout"],
  unmatched: ["docs/missing"],
  offset: 0,
  totals: { entries: 4, create: 1, modify: 1, type_change: 1, delete: 1, staged: 2, unstaged: 1, untracked: 1, blocked: 2 },
  entries: [
    { path: "src/a.go", action: "modify", current: side("8792505e"), target: side("83db48f8"), staged: true, unstaged: true, blocker: "index_flag" },
    { path: "src/b.go", action: "type_change", current: side("8792505e"), target: side("a1b2c3d4", "120000"), untracked: true },
    { path: "src/cache.log", action: "create", target: side("5716ca59"), blocker: "untracked_in_the_way" },
    { path: "src/gone.go", action: "delete", current: side("e69de29b"), staged: true },
  ],
}

const blockedLines = [
  "Git evidence: restore plan (read-only)",
  `snapshot ${planID}`,
  "scope: paths",
  "  src",
  "  docs/missing",
  `current_tree ${planTree}`,
  "applicable: no",
  "repository blockers:",
  "  operation_in_progress",
  "  sparse_checkout",
  "unmatched paths:",
  "  docs/missing",
  "4 entries: 1 create, 1 modify, 1 type_change, 1 delete. 2 staged, 1 unstaged, 1 untracked, 2 blocked.",
  "Entries 1-4 of 4.",
  "",
  "1  modify  src/a.go  flags: staged, unstaged  blocker: index_flag",
  "2  type_change  src/b.go  flags: untracked",
  "3  create  src/cache.log  blocker: untracked_in_the_way",
  "4  delete  src/gone.go  flags: staged",
  "",
  scopedPlanNotice(["src", "docs/missing"]),
]

const middleTotals = { entries: 9, create: 3, modify: 3, type_change: 1, delete: 2, staged: 0, unstaged: 1, untracked: 0, blocked: 0 }

const middlePage: SnapRestorePlan = {
  snapshot: planSnapshot,
  paths: ["src"],
  current_tree: planTree,
  result_tree: planSnapshot.tree,
  applicable: true,
  blockers: [],
  unmatched: [],
  offset: 2,
  next_offset: 4,
  totals: middleTotals,
  entries: [
    { path: "src/m.go", action: "modify", current: side("8792505e"), target: side("83db48f8"), unstaged: true },
    { path: "src/n.go", action: "modify", current: side("8792505e"), target: side("83db48f8") },
  ],
}

const middleHead = [
  "Git evidence: restore plan (read-only)",
  `snapshot ${planID}`,
]

const middleTail = (call: string, notice: string) => [
  `current_tree ${planTree}`,
  "applicable: yes",
  "9 entries: 3 create, 3 modify, 1 type_change, 2 delete. 0 staged, 1 unstaged, 0 untracked, 0 blocked.",
  "Entries 3-4 of 9.",
  "",
  "3  modify  src/m.go  flags: unstaged",
  "4  modify  src/n.go",
  "",
  `Entries from 5 on are not shown. Call agent_snap_restore_plan with ${call}, offset 4, and current_tree ${planTree}.`,
  "",
  notice,
]

const middleLines = [...middleHead, "scope: paths", "  src", ...middleTail("the same id and paths", scopedPlanNotice(["src"]))]

const { paths: _scope, ...wholeMiddlePage } = middlePage

const wholeMiddleLines = [...middleHead, "scope: whole tree", ...middleTail("the same id", wholePlanNotice)]

const emptyPlan: SnapRestorePlan = {
  snapshot: planSnapshot,
  current_tree: planTree,
  result_tree: planSnapshot.tree,
  applicable: true,
  blockers: [],
  unmatched: [],
  offset: 0,
  totals: noTotals,
  entries: [],
}

const emptyPlanLines = [
  "Git evidence: restore plan (read-only)",
  `snapshot ${planID}`,
  "scope: whole tree",
  `current_tree ${planTree}`,
  "applicable: yes",
  "0 entries: 0 create, 0 modify, 0 type_change, 0 delete. 0 staged, 0 unstaged, 0 untracked, 0 blocked.",
  "No entries.",
  "",
  wholePlanNotice,
]

const pastEndPlan: SnapRestorePlan = { ...applicablePlan, offset: 5, entries: [] }

const pastEndLines = [...applicableLines.slice(0, 6), "No entries at offset 5.", "", wholePlanNotice]

interface RestorePlanCall {
  cwd: string
  id: string
  options?: SnapRestorePlanOptions
  signal?: AbortSignal
}

type RestorePlanTool = {
  parameters: { required?: string[]; properties: Record<string, { minimum?: number; maximum?: number; minItems?: number; maxItems?: number; type?: string }> }
  execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: { plan: SnapRestorePlan } }>
}

function loadRestorePlan(result: SnapRestorePlan, failure?: Error) {
  const plans: RestorePlanCall[] = []
  const client: SnapLike = {
    async create() {
      throw new Error("unexpected create")
    },
    async list() {
      return []
    },
    async get() {
      throw new Error("unexpected get")
    },
    async diff() {
      throw new Error("unexpected diff")
    },
    async restorePlan(cwd, id, options, signal) {
      plans.push({ cwd, id, options, signal })
      if (failure !== undefined) throw failure
      return result
    },
    async retentionReport() {
      throw new Error("unexpected retentionReport")
    },
    async close() {},
  }
  const tools = new Map<string, unknown>()
  const pi = {
    on() {},
    registerTool: (definition: { name: string }) => tools.set(definition.name, definition),
    registerCommand() {},
  }
  createAgentSnapExtension({ client })(pi as never)
  return { plans, tool: tools.get("agent_snap_restore_plan") as RestorePlanTool }
}

async function runRestorePlan(result: SnapRestorePlan): Promise<string> {
  const { tool } = loadRestorePlan(result)
  const reply = await tool.execute("call-1", { id: planID }, undefined, undefined, fakeCtx("/repo"))
  return reply.content[0]?.text ?? ""
}

test("agent_snap_restore_plan renders an applicable whole-tree plan", async () => {
  assert.equal(await runRestorePlan(applicablePlan), applicableLines.join("\n"))
})

test("agent_snap_restore_plan lists repository blockers, unmatched paths, every flag, and every blocker", async () => {
  assert.equal(await runRestorePlan(blockedPlan), blockedLines.join("\n"))
})

test("agent_snap_restore_plan names the offset and current_tree of the next page", async () => {
  assert.equal(await runRestorePlan(middlePage), middleLines.join("\n"))
  assert.equal(await runRestorePlan(wholeMiddlePage), wholeMiddleLines.join("\n"))
})

test("agent_snap_restore_plan reports an empty plan and an offset past the end", async () => {
  assert.equal(await runRestorePlan(emptyPlan), emptyPlanLines.join("\n"))
  assert.equal(await runRestorePlan(pastEndPlan), pastEndLines.join("\n"))
})

test("agent_snap_restore_plan applies the shell-safe path rule on its last line", async () => {
  const whole = await runRestorePlan(emptyPlan)
  assert.equal(whole.split("\n").at(-1), wholePlanNotice)

  const safePaths = ["src/a_b+1@2.ts", "docs/v1-2.md", "pkg/README.md"]
  const safe = await runRestorePlan({ ...emptyPlan, paths: safePaths })
  assert.equal(safe.split("\n").at(-1), scopedPlanNotice(safePaths))

  for (const unsafePaths of [
    ["-leading-dash.txt"],
    ["dir/my file.txt"],
    ["tab\tfile.txt"],
    ["src/ok.ts", "dir/my file.txt"],
    ["src/ok.ts", "a;rm"],
    ["café.txt"],
  ]) {
    const text = await runRestorePlan({ ...emptyPlan, paths: unsafePaths })
    assert.equal(text.split("\n").at(-1), unsafeScopedPlanNotice, `expected fallback for ${JSON.stringify(unsafePaths)}`)
  }
})

test("agent_snap_restore_plan passes cwd, id, options only when given, and the signal, and returns the plan as details", async () => {
  const { tool, plans } = loadRestorePlan(emptyPlan)
  const signal = new AbortController().signal
  const ctx = fakeCtx("/repo")
  const reply = await tool.execute("call-1", { id: planID }, signal, undefined, ctx)
  await tool.execute("call-2", { id: planID, cwd: "/other", paths: ["src", "docs"], offset: 200, current_tree: planTree }, signal, undefined, ctx)
  await tool.execute("call-3", { id: planID, offset: 0 }, signal, undefined, ctx)
  assert.deepEqual(reply.details, { plan: emptyPlan })
  assert.deepEqual(plans, [
    { cwd: "/repo", id: planID, options: {}, signal },
    { cwd: "/other", id: planID, options: { paths: ["src", "docs"], offset: 200, currentTree: planTree }, signal },
    { cwd: "/repo", id: planID, options: { offset: 0 }, signal },
  ])
})

test("agent_snap_restore_plan forwards an aborted signal to the client", async () => {
  const { tool, plans } = loadRestorePlan(emptyPlan)
  const controller = new AbortController()
  controller.abort()
  await tool.execute("call-1", { id: planID }, controller.signal, undefined, fakeCtx("/repo"))
  assert.equal(plans[0]?.signal?.aborted, true)
})

test("agent_snap_restore_plan lets client errors reach the host", async () => {
  const failure = new Error("agent-snap cannot plan restores")
  const { tool } = loadRestorePlan(emptyPlan, failure)
  await assert.rejects(() => tool.execute("call-1", { id: planID }, undefined, undefined, fakeCtx("/repo")), failure)
})

test("agent_snap_restore_plan bounds paths and offset in its schema and requires only id", () => {
  const { tool } = loadRestorePlan(emptyPlan)
  const { paths, offset, current_tree } = tool.parameters.properties
  assert.deepEqual([paths?.type, paths?.minItems, paths?.maxItems], ["array", 1, 100])
  assert.deepEqual([offset?.type, offset?.minimum, offset?.maximum], ["integer", 0, 2147483647])
  assert.equal(current_tree?.type, "string")
  assert.deepEqual(tool.parameters.required, ["id"])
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

interface RetentionCall {
  cwd: string
  offset?: number
  signal?: AbortSignal
}

type RetentionReportTool = {
  parameters: { required?: string[]; properties: Record<string, { minimum?: number; maximum?: number; type?: string }> }
  execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: { report: SnapRetentionReport } }>
}

function loadRetentionReport(result: SnapRetentionReport, failure?: Error) {
  const reports: RetentionCall[] = []
  const client: SnapLike = {
    async create() {
      throw new Error("unexpected create")
    },
    async list() {
      return []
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
    async retentionReport(cwd, offset, signal) {
      reports.push({ cwd, offset, signal })
      if (failure !== undefined) throw failure
      return result
    },
    async close() {},
  }
  const tools = new Map<string, unknown>()
  const commands = new Map<string, unknown>()
  const pi = {
    on() {},
    registerTool: (definition: { name: string }) => tools.set(definition.name, definition),
    registerCommand: (name: string, options: unknown) => commands.set(name, options),
  }
  createAgentSnapExtension({ client })(pi as never)
  return { reports, tools, commands, tool: tools.get("agent_snap_retention_report") as RetentionReportTool }
}

async function runRetentionReport(result: SnapRetentionReport): Promise<string> {
  const { tool } = loadRetentionReport(result)
  const reply = await tool.execute("call-1", {}, undefined, undefined, fakeCtx("/repo"))
  return reply.content[0]?.text ?? ""
}

test("agent_snap_retention_report renders every namespace with its fields", async () => {
  assert.equal(await runRetentionReport(retentionReport), retentionLines.join("\n"))
})

test("agent_snap_retention_report names the offset of the next page", async () => {
  assert.equal(await runRetentionReport(retentionPage), retentionPageLines.join("\n"))
})

test("agent_snap_retention_report reports an empty repository and an offset past the end", async () => {
  assert.equal(await runRetentionReport(retentionEmpty), retentionEmptyLines.join("\n"))
  assert.equal(await runRetentionReport(retentionPastEnd), retentionPastEndLines.join("\n"))
})

test("retention report tool text ends with the line for the person", async () => {
  for (const report of [retentionReport, retentionPage, retentionEmpty, retentionPastEnd]) assertEndsWithTheLineForThePerson(await runRetentionReport(report))
})

test("agent_snap_retention_report passes cwd, offset only when given, and the signal, and returns the report as details", async () => {
  const { tool, reports } = loadRetentionReport(retentionEmpty)
  const signal = new AbortController().signal
  const ctx = fakeCtx("/repo")
  const reply = await tool.execute("call-1", {}, signal, undefined, ctx)
  await tool.execute("call-2", { cwd: "/other", offset: 100 }, signal, undefined, ctx)
  await tool.execute("call-3", { offset: 0 }, signal, undefined, ctx)
  assert.deepEqual(reply.details, { report: retentionEmpty })
  assert.deepEqual(reports, [
    { cwd: "/repo", offset: undefined, signal },
    { cwd: "/other", offset: 100, signal },
    { cwd: "/repo", offset: 0, signal },
  ])
})

test("agent_snap_retention_report forwards an aborted signal to the client", async () => {
  const { tool, reports } = loadRetentionReport(retentionEmpty)
  const controller = new AbortController()
  controller.abort()
  await tool.execute("call-1", {}, controller.signal, undefined, fakeCtx("/repo"))
  assert.equal(reports[0]?.signal?.aborted, true)
})

test("agent_snap_retention_report shows the person why an old binary cannot report", async () => {
  const failure = new SnapRetentionReportUnsupportedError()
  const { tool } = loadRetentionReport(retentionEmpty, failure)
  await assert.rejects(
    () => tool.execute("call-1", {}, undefined, undefined, fakeCtx("/repo")),
    (error: unknown) => error === failure && error instanceof SnapRetentionReportUnsupportedError && error.message === "the installed agent-snap cannot report retention; upgrade agent-snap",
  )
})

test("agent_snap_retention_report bounds offset in its schema and requires nothing", () => {
  const { tool } = loadRetentionReport(retentionEmpty)
  const { offset, cwd } = tool.parameters.properties
  assert.deepEqual([offset?.type, offset?.minimum, offset?.maximum], ["integer", 0, 2147483647])
  assert.equal(cwd?.type, "string")
  assert.equal(tool.parameters.required, undefined)
})

test("the extension registers no drop tool or command", () => {
  const { tools, commands } = loadRetentionReport(retentionEmpty)
  assert.ok(tools.has("agent_snap_retention_report"))
  assert.deepEqual([...tools.keys(), ...commands.keys()].filter((name) => /drop|delete|prune|remove/i.test(name)), [])
})

test("package.json declares omp.extensions pointing at the built entry", () => {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
    pi?: { extensions?: string[] }
    omp?: { extensions?: string[] }
  }
  assert.deepEqual(manifest.pi?.extensions, ["dist/extension.js"])
  assert.deepEqual(manifest.omp?.extensions, ["dist/extension.js"])
})

test("OMP runtime registers agent_end instead of agent_settled, sets label, records host omp, and skips willContinue", async () => {
  const creates: Array<{ cwd: string; reason?: string; origin?: { source?: string; host?: string } }> = []
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>()
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
  let label: string | undefined

  const client: SnapLike = {
    async create(cwd, reason, _signal, origin) {
      creates.push({ cwd, reason, origin })
      return {
        id: "20260101T000000.000000000Z-0123456789ab",
        commit: "0123456789ab",
        reason: reason ?? "manual",
        created_at: "2026-01-01T00:00:00Z",
        reused: false,
      }
    },
    async list() {
      return []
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
  }

  const ompPi = {
    typebox: {},
    arktype: {},
    setLabel(next: string) {
      label = next
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool)
    },
    registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, command)
    },
  }

  createAgentSnapExtension({ client, coalesceDelayMs: 25 })(ompPi as never)

  assert.equal(label, "Blink (agent-snap)")
  assert.ok(handlers.has("session_start"))
  assert.ok(handlers.has("agent_end"))
  assert.ok(!handlers.has("agent_settled"))
  assert.ok(handlers.has("session_shutdown"))
  assert.equal(tools.size, 6)
  assert.equal(commands.size, 5)

  const ctx = fakeCtx("/omp-repo")
  await handlers.get("session_start")?.[0]?.({}, ctx)
  await handlers.get("agent_end")?.[0]?.({ willContinue: true }, ctx)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(creates.length, 1, "agent_end with willContinue: true must not trigger a snapshot")

  await handlers.get("agent_end")?.[0]?.({}, ctx)
  await handlers.get("agent_end")?.[0]?.({ willContinue: false }, ctx)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(creates.length, 2, "burst of agent_end events must coalesce into one snapshot")

  await tools.get("agent_snap_create")?.execute("call-1", { reason: "omp-tool" }, undefined, undefined, ctx)
  await commands.get("agent-snap-create")?.handler("omp-cmd", ctx)
  await handlers.get("session_shutdown")?.[0]?.({}, ctx)

  assert.deepEqual(creates, [
    { cwd: "/omp-repo", reason: "session-start", origin: { source: "session-start", host: "omp" } },
    { cwd: "/omp-repo", reason: "agent-end", origin: { source: "agent-end", host: "omp" } },
    { cwd: "/omp-repo", reason: "omp-tool", origin: { source: "tool", host: "omp" } },
    { cwd: "/omp-repo", reason: "omp-cmd", origin: { source: "command", host: "omp" } },
  ])
})

test("standard Pi runtime keeps agent_settled and does not register agent_end", async () => {
  const creates: Array<{ cwd: string; reason?: string; origin?: { source?: string; host?: string } }> = []
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
  const client: SnapLike = {
    async create(cwd, reason, _signal, origin) {
      creates.push({ cwd, reason, origin })
      return {
        id: "20260101T000000.000000000Z-0123456789ab",
        commit: "0123456789ab",
        reason: reason ?? "manual",
        created_at: "2026-01-01T00:00:00Z",
        reused: false,
      }
    },
    async list() {
      return []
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
  }

  const piApi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    registerTool() {},
    registerCommand() {},
  }

  createAgentSnapExtension({ client, coalesceDelayMs: 25 })(piApi as never)
  assert.ok(handlers.has("agent_settled"))
  assert.ok(!handlers.has("agent_end"))
  await handlers.get("session_start")?.[0]?.({}, fakeCtx("/pi-repo"))
  assert.deepEqual(creates, [
    { cwd: "/pi-repo", reason: "session-start", origin: { source: "session-start", host: "pi" } },
  ])
})
