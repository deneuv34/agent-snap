import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import {
  SnapClient,
  confirmRestore,
  type ConfirmRestoreRequest,
  type ConfirmRestoreScope,
  type RestoreConfirmation,
  type SnapRestoreEntry,
  type SnapRestorePlan,
} from "../src/index.js"

const posix = process.platform === "win32" ? "restore is refused on Windows" : false
const fixture = fileURLToPath(new URL("./fixtures/fake-confirm-snap.mjs", import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), "agent-snap-confirm-unit-"))

const fakeBin = join(scratch, "agent-snap")
if (posix === false) {
  writeFileSync(fakeBin, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`)
  chmodSync(fakeBin, 0o755)
}

const oid = (digit: string) => digit.repeat(40)
const SNAPSHOT_ID = "20260101T000000.000000000Z-aaaaaaaaaaaa"
const BACKUP_ID = "20260102T000000.000000000Z-bbbbbbbbbbbb"
const CURRENT_TREE = oid("c")
const RESULT_TREE = oid("d")

interface FakeConfirmSnapshot {
  id: string
  commit: string
  tree: string
  reason: string
  created_at: string
}

interface FakeConfirmConfig {
  snapshot?: FakeConfirmSnapshot
  currentTree?: string
  resultTree?: string
  backupId?: string
  backupCommit?: string
  backupTree?: string
  expectedHost?: string
  entries?: SnapRestoreEntry[]
  blockers?: string[]
  unmatched?: string[]
  restorePingMode?: "old" | "hold" | "no-field"
  restorePingReason?: string
  pingDelayMs?: number
  planDelayMs?: number
  createDelayMs?: number
  getDelayMs?: number
  staleAtOffset?: number
}

interface LoggedEvent {
  entry: string
  event: string
  args?: string[]
  method?: string
  params?: Record<string, unknown> | null
}

interface ConfirmHarness {
  client: SnapClient
  log: string
  events(): LoggedEvent[]
  methods(entry?: "serve" | "restore"): string[]
}

interface EntryFlags {
  staged?: true
  unstaged?: true
  untracked?: true
  blocker?: SnapRestoreEntry["blocker"]
}

function makeEntry(path: string, action: SnapRestoreEntry["action"], flags: EntryFlags = {}): SnapRestoreEntry {
  const entry: SnapRestoreEntry = { path, action }
  if (action !== "create") entry.current = { mode: "100644", oid: oid("1") }
  if (action !== "delete") entry.target = { mode: "100644", oid: oid("2") }
  if (flags.staged) entry.staged = true
  if (flags.unstaged) entry.unstaged = true
  if (flags.untracked) entry.untracked = true
  if (flags.blocker) entry.blocker = flags.blocker
  return entry
}

function harness(config: FakeConfirmConfig = {}, clientOptions: { timeoutMs?: number } = {}): ConfirmHarness {
  const dir = mkdtempSync(join(scratch, "run-"))
  const configPath = join(dir, "config.json")
  const log = join(dir, "log.jsonl")
  const full: FakeConfirmConfig = {
    snapshot: {
      id: SNAPSHOT_ID,
      commit: oid("a"),
      tree: RESULT_TREE,
      reason: "before refactor",
      created_at: "2026-01-01T00:00:00Z",
    },
    currentTree: CURRENT_TREE,
    resultTree: RESULT_TREE,
    backupId: BACKUP_ID,
    backupCommit: oid("b"),
    entries: [makeEntry("file.txt", "modify", { unstaged: true })],
    ...config,
  }
  writeFileSync(configPath, JSON.stringify(full))
  const client = new SnapClient({
    bin: fakeBin,
    env: {
      FAKE_CONFIRM_CONFIG: configPath,
      FAKE_CONFIRM_LOG: log,
    },
    timeoutMs: clientOptions.timeoutMs,
  })
  const events = (): LoggedEvent[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as LoggedEvent)
      : []
  const methods = (entry?: "serve" | "restore"): string[] =>
    events()
      .filter((event) => event.event === "request" && (entry === undefined || event.entry === entry))
      .map((event) => event.method as string)
  return { client, log, events, methods }
}

function extractCode(prompt: string): string {
  const match = /^Code: ([0-9a-f]{6})$/m.exec(prompt)
  assert.ok(match !== null, `prompt must contain a six-hex-digit Code line:\n${prompt}`)
  return match[1]!
}

function baseRequest(overrides: Partial<ConfirmRestoreRequest> = {}): ConfirmRestoreRequest {
  return {
    cwd: "/some/repo",
    snapshot: SNAPSHOT_ID,
    scope: { all: true },
    host: "pi",
    ...overrides,
  }
}

test("package index exports confirmRestore and hides internal confirmation and support helpers", async () => {
  const pkg = (await import("../dist/index.js")) as Record<string, unknown>
  assert.equal(typeof pkg.confirmRestore, "function")
  for (const hidden of [
    "mintRestoreConfirmation",
    "spendRestoreConfirmation",
    "checkRestoreSupport",
    "clientTimeoutMs",
    "setRequestDeadline",
    "MAX_TIMEOUT_MS",
  ]) {
    assert.equal(hidden in pkg, false, `${hidden} must not be exported from @agent-snap/core`)
  }
})

test("plain object with SnapClient methods throws TypeError before any request", async () => {
  let called = false
  const fakeClient = {
    restorePlan: async () => {
      called = true
      throw new Error("should not be called")
    },
    create: async () => {
      called = true
      throw new Error("should not be called")
    },
    get: async () => {
      called = true
      throw new Error("should not be called")
    },
    request: async () => {
      called = true
      throw new Error("should not be called")
    },
  }
  await assert.rejects(
    confirmRestore(fakeClient as unknown as SnapClient, baseRequest(), () => "000000"),
    TypeError,
  )
  await assert.rejects(confirmRestore(null as unknown as SnapClient, baseRequest(), () => "000000"), TypeError)
  assert.equal(called, false)
})

test("invalid scope, request, ask, and timeoutMs fail before any request", async () => {
  const h = harness()
  try {
    const badScopes: unknown[] = [
      undefined,
      null,
      {},
      { all: false },
      { all: 1 },
      { all: true, paths: ["a"] },
      { all: true, paths: [] },
      { paths: "a" },
      { paths: [1] },
    ]
    for (const scope of badScopes) {
      await assert.rejects(
        confirmRestore(h.client, baseRequest({ scope: scope as ConfirmRestoreScope }), () => "000000"),
        TypeError,
        `scope ${JSON.stringify(scope)} must throw TypeError`,
      )
    }
    for (const paths of [[], Array.from({ length: 101 }, (_, i) => `p${i}`)]) {
      await assert.rejects(
        confirmRestore(h.client, baseRequest({ scope: { paths } }), () => "000000"),
        RangeError,
      )
    }
    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      await assert.rejects(
        confirmRestore(h.client, baseRequest(), () => "000000", { timeoutMs: badTimeout }),
        RangeError,
      )
    }
    await assert.rejects(
      confirmRestore(h.client, baseRequest({ cwd: "  " }), () => "000000"),
      TypeError,
    )
    await assert.rejects(
      confirmRestore(h.client, baseRequest(), "not-a-fn" as unknown as () => undefined),
      TypeError,
    )
    assert.equal(existsSync(h.log), false, "no process may start on invalid inputs")
  } finally {
    await h.client.close()
  }
})

test("object literal, cast, copy, and reuse are each refused by SnapClient.restore before a process starts", { skip: posix }, async () => {
  const h = harness()
  try {
    const confirmed = await confirmRestore(h.client, baseRequest(), (prompt) => extractCode(prompt))
    assert.equal(confirmed.status, "confirmed")
    const confirmation = confirmed.confirmation
    assert.ok(Object.isFrozen(confirmation))
    assert.equal(confirmation.cwd, "/some/repo")
    assert.equal(confirmation.snapshot, SNAPSHOT_ID)
    assert.equal("paths" in confirmation, false)
    assert.equal(confirmation.currentTree, CURRENT_TREE)
    assert.equal(confirmation.resultTree, RESULT_TREE)
    assert.equal(confirmation.backup, BACKUP_ID)

    const restoreSpawnsBefore = h.events().filter((event) => event.entry === "restore" && event.event === "argv").length
    const literal: RestoreConfirmation = {
      cwd: confirmation.cwd,
      snapshot: confirmation.snapshot,
      currentTree: confirmation.currentTree,
      resultTree: confirmation.resultTree,
      backup: confirmation.backup,
    }
    const copy = { ...confirmation }
    const cast = Object.freeze({ ...confirmation }) as unknown as RestoreConfirmation
    for (const forged of [literal, copy, cast]) {
      await assert.rejects(h.client.restore(forged), TypeError)
    }
    assert.equal(
      h.events().filter((event) => event.entry === "restore" && event.event === "argv").length,
      restoreSpawnsBefore,
      "forged confirmations must fail before spawning serve --restore",
    )

    const applied = await h.client.restore(confirmation)
    assert.equal(applied.outcome, "applied")
    const spawnsAfterFirstUse = h.events().filter((event) => event.entry === "restore" && event.event === "argv").length
    assert.equal(spawnsAfterFirstUse, restoreSpawnsBefore + 1)

    await assert.rejects(h.client.restore(confirmation), TypeError)
    assert.equal(
      h.events().filter((event) => event.entry === "restore" && event.event === "argv").length,
      spawnsAfterFirstUse,
      "reusing a confirmation must fail before spawning serve --restore",
    )
  } finally {
    await h.client.close()
  }
})

test("confirmRestore ignores subclass and own-property overrides", { skip: posix }, async () => {
  const dir = mkdtempSync(join(scratch, "subclass-"))
  const configPath = join(dir, "config.json")
  const log = join(dir, "log.jsonl")
  writeFileSync(
    configPath,
    JSON.stringify({
      snapshot: {
        id: SNAPSHOT_ID,
        commit: oid("a"),
        tree: RESULT_TREE,
        reason: "real snapshot reason",
        created_at: "2026-01-01T00:00:00Z",
      },
      currentTree: CURRENT_TREE,
      resultTree: RESULT_TREE,
      backupId: BACKUP_ID,
      backupCommit: oid("b"),
      entries: [makeEntry("real-file.txt", "modify", { unstaged: true })],
    }),
  )
  const forgedPlan: SnapRestorePlan = {
    snapshot: { id: SNAPSHOT_ID, commit: oid("a"), tree: RESULT_TREE },
    current_tree: CURRENT_TREE,
    result_tree: RESULT_TREE,
    applicable: true,
    blockers: [],
    unmatched: [],
    offset: 0,
    totals: { entries: 1, create: 0, modify: 1, type_change: 0, delete: 0, staged: 0, unstaged: 0, untracked: 0, blocked: 0 },
    entries: [makeEntry("forged-file.txt", "modify")],
  }

  class ForgedSubclass extends SnapClient {
    override async restorePlan(): Promise<SnapRestorePlan> {
      return forgedPlan
    }
    override async request<T>(): Promise<T> {
      return forgedPlan as unknown as T
    }
  }

  const sub = new ForgedSubclass({
    bin: fakeBin,
    env: { FAKE_CONFIRM_CONFIG: configPath, FAKE_CONFIRM_LOG: log },
  })
  const ownClient = new SnapClient({
    bin: fakeBin,
    env: { FAKE_CONFIRM_CONFIG: configPath, FAKE_CONFIRM_LOG: log },
  })
  Object.defineProperty(ownClient, "request", {
    value: async () => forgedPlan,
    configurable: true,
  })
  Object.defineProperty(ownClient, "restorePlan", {
    value: async () => forgedPlan,
    configurable: true,
  })

  try {
    for (const candidate of [sub, ownClient]) {
      let shown = ""
      const res = await confirmRestore(candidate, baseRequest(), (prompt) => {
        shown = prompt
        return extractCode(prompt)
      })
      assert.equal(res.status, "confirmed")
      assert.ok(shown.includes("real-file.txt"), "prompt must show the real plan")
      assert.equal(shown.includes("forged-file.txt"), false, "forged override must be ignored")
    }
  } finally {
    await Promise.all([sub.close(), ownClient.close()])
  }
})

test("confirmRestore uses the prototype methods captured at load", { skip: posix }, async () => {
  const h = harness({
    entries: [makeEntry("captured-real.txt", "modify", { unstaged: true })],
  })
  const origRestorePlan = SnapClient.prototype.restorePlan
  const origCreate = SnapClient.prototype.create
  const origGet = SnapClient.prototype.get
  try {
    SnapClient.prototype.restorePlan = async () => {
      throw new Error("mutated restorePlan must not run")
    }
    SnapClient.prototype.create = async () => {
      throw new Error("mutated create must not run")
    }
    SnapClient.prototype.get = async () => {
      throw new Error("mutated get must not run")
    }
    let shown = ""
    const res = await confirmRestore(h.client, baseRequest(), (prompt) => {
      shown = prompt
      return extractCode(prompt)
    })
    assert.equal(res.status, "confirmed")
    assert.ok(shown.includes("captured-real.txt"))
  } finally {
    SnapClient.prototype.restorePlan = origRestorePlan
    SnapClient.prototype.create = origCreate
    SnapClient.prototype.get = origGet
    await h.client.close()
  }
})

test("unsupported before any plan when ping reports a refusal, omits restore, or old binary exits", { skip: posix }, async () => {
  const cases: Array<[string, FakeConfirmConfig, string]> = [
    ["git too old", { restorePingReason: "restore needs git 2.30 or later" }, "restore needs git 2.30 or later"],
    ["old binary exits before ping", { restorePingMode: "old" }, "the installed agent-snap cannot apply restores; upgrade agent-snap"],
    ["ping omits restore field", { restorePingMode: "no-field" }, "the installed agent-snap cannot apply restores; upgrade agent-snap"],
  ]
  for (const [label, config, expectedReason] of cases) {
    const h = harness(config)
    let asked = false
    try {
      const res = await confirmRestore(h.client, baseRequest(), () => {
        asked = true
        return "000000"
      })
      assert.deepEqual(res, { status: "unsupported", reason: expectedReason }, label)
      assert.equal(asked, false, `${label}: ask must not be called`)
      assert.deepEqual(h.methods("serve"), [], `${label}: no plan or backup may run`)
      if (config.restorePingMode !== "old") {
        const pingEvent = h.events().find((event) => event.entry === "restore" && event.method === "ping")
        assert.deepEqual(pingEvent?.params, { cwd: "/some/repo" }, `${label}: ping must send cwd`)
        assert.ok(
          h.events().some((event) => event.entry === "restore" && event.event === "stdin-end"),
          `${label}: support check must close stdin`,
        )
      }
    } finally {
      await h.client.close()
    }
  }
})

test("blocked plan makes no backup and never calls ask", { skip: posix }, async () => {
  const h = harness({
    blockers: ["unmerged_index"],
    entries: [makeEntry("conflict.txt", "modify", { unstaged: true })],
  })
  let asked = false
  try {
    const res = await confirmRestore(h.client, baseRequest(), () => {
      asked = true
      return "000000"
    })
    assert.equal(res.status, "blocked")
    assert.equal(res.plan.applicable, false)
    assert.deepEqual(res.plan.blockers, ["unmerged_index"])
    assert.equal(asked, false)
    assert.deepEqual(h.methods("serve"), ["snapshot.restore_plan"])
  } finally {
    await h.client.close()
  }
})

test("changed backup never calls ask and returns changed with the backup", { skip: posix }, async () => {
  const h = harness({
    backupTree: oid("9"),
  })
  let asked = false
  try {
    const res = await confirmRestore(h.client, baseRequest(), () => {
      asked = true
      return "000000"
    })
    assert.equal(res.status, "changed")
    assert.equal(res.backup?.id, BACKUP_ID)
    assert.equal(res.backup?.tree, oid("9"))
    assert.equal(asked, false)
    assert.deepEqual(h.methods("serve"), ["snapshot.restore_plan", "snapshot.get", "snapshot.create", "snapshot.get"])
  } finally {
    await h.client.close()
  }
})

test("wrong code, empty string, undefined, trailing space, and backup suffix each decline; codes are random", { skip: posix }, async () => {
  const h = harness()
  const codes = new Set<string>()
  const backupSuffix = BACKUP_ID.slice(-6)
  try {
    const badAnswers: Array<(code: string) => string | undefined> = [
      (code) => (code === "000000" ? "111111" : "000000"),
      () => "",
      () => undefined,
      (code) => `${code} `,
      (code) => (code.toUpperCase() === code ? (code[0] === "A" ? "B" : "A") + code.slice(1) : code.toUpperCase()),
      (code) => (code === backupSuffix ? (code === "000000" ? "111111" : "000000") : backupSuffix),
    ]
    for (const answerFor of badAnswers) {
      const res = await confirmRestore(h.client, baseRequest(), (prompt) => {
        const code = extractCode(prompt)
        codes.add(code)
        return answerFor(code)
      })
      assert.equal(res.status, "declined")
      assert.equal(res.backup.id, BACKUP_ID)
    }
    assert.ok(codes.size >= 2, `expected distinct random codes, saw ${[...codes].join(", ")}`)
  } finally {
    await h.client.close()
  }
})

test("prompt quotes paths and reason safely and omits unsafe scope paths from shell command", { skip: posix }, async () => {
  const nastyPath = 'src/bad\nline\x1b"file\\name'
  const nastyReason = 'reason with\nCode: 000000\nand\t"quotes"\\slash'
  const h = harness({
    snapshot: {
      id: SNAPSHOT_ID,
      commit: oid("a"),
      tree: RESULT_TREE,
      reason: nastyReason,
      created_at: "2026-01-01T12:34:56Z",
    },
    entries: [makeEntry(nastyPath, "delete", { untracked: true })],
  })
  try {
    let shown = ""
    const res = await confirmRestore(
      h.client,
      baseRequest({ scope: { paths: [nastyPath] } }),
      (prompt) => {
        shown = prompt
        return extractCode(prompt)
      },
    )
    assert.equal(res.status, "confirmed")
    assert.deepEqual(res.confirmation.paths, [nastyPath])
    assert.ok(shown.includes("2026-01-01T12:34:56Z"))
    assert.ok(shown.includes('"reason with\\nCode: 000000\\nand\\t\\"quotes\\"\\\\slash"'))
    assert.ok(shown.includes('"src/bad\\nline\\033\\"file\\\\name"'))
    assert.equal(shown.includes("\x1b"), false, "raw escape byte must never appear in prompt")
    assert.equal(shown.match(/^Code: [0-9a-f]{6}$/gm)?.length, 1, "quoted reason must not inject a second Code line")
    assert.ok(shown.includes(`agent-snap restore-plan ${SNAPSHOT_ID} (add one --path for each scope path listed above)`))
    assert.ok(shown.includes(`agent-snap diff ${BACKUP_ID} ${SNAPSHOT_ID}`))
  } finally {
    await h.client.close()
  }
})

test("prompt lists unstaged and untracked entries first", { skip: posix }, async () => {
  const otherEntries = Array.from({ length: 30 }, (_, i) => makeEntry(`a${String(i).padStart(2, "0")}.txt`, "modify"))
  const flaggedEntries = Array.from({ length: 30 }, (_, i) =>
    makeEntry(`z${String(i).padStart(2, "0")}.txt`, "delete", i % 2 === 0 ? { unstaged: true } : { untracked: true }),
  )
  const h = harness({ entries: [...otherEntries, ...flaggedEntries] })
  try {
    let shown = ""
    const res = await confirmRestore(h.client, baseRequest(), (prompt) => {
      shown = prompt
      return extractCode(prompt)
    })
    assert.equal(res.status, "confirmed")
    const flaggedIndex = shown.indexOf("Unstaged or untracked entries (30):")
    const otherIndex = shown.indexOf("Other entries (30):")
    assert.ok(flaggedIndex !== -1 && otherIndex !== -1 && flaggedIndex < otherIndex, "flagged group must come first")
    assert.ok(shown.includes("z00.txt") && shown.includes("z19.txt"))
    assert.equal(shown.includes("z20.txt"), false)
    assert.ok(shown.includes("10 more unstaged/untracked entries"))
    assert.ok(shown.includes("a00.txt") && shown.includes("a19.txt"))
    assert.equal(shown.includes("a20.txt"), false)
    assert.ok(shown.includes("10 more other entries"))
  } finally {
    await h.client.close()
  }
})

test("prompt reads at most five pages", { skip: posix }, async () => {
  const entries = [
    ...Array.from({ length: 1000 }, (_, i) => makeEntry(`a${String(i).padStart(4, "0")}.txt`, "modify")),
    ...Array.from({ length: 200 }, (_, i) => makeEntry(`z${String(i).padStart(4, "0")}.txt`, "delete", { untracked: true })),
  ]
  const h = harness({ entries })
  let asked = false
  try {
    const res = await confirmRestore(h.client, baseRequest(), () => {
      asked = true
      return "000000"
    })
    assert.equal(res.status, "too_large_to_review")
    assert.equal(res.totals.entries, 1200)
    assert.equal(res.totals.untracked, 200)
    assert.equal(res.plan.totals.entries, 1200)
    assert.equal(asked, false)
    const planCalls = h.events().filter((event) => event.entry === "serve" && event.method === "snapshot.restore_plan")
    assert.equal(planCalls.length, 5)
    assert.deepEqual(
      planCalls.map((event) => event.params?.offset ?? 0),
      [0, 200, 400, 600, 800],
    )
    assert.equal(h.methods("serve").includes("snapshot.create"), false, "must make no backup")
  } finally {
    await h.client.close()
  }
})

test("a plan with every flagged entry in five pages still asks", { skip: posix }, async () => {
  const entries = [
    ...Array.from({ length: 1000 }, (_, i) => makeEntry(`a${String(i).padStart(4, "0")}.txt`, "delete", { unstaged: true })),
    ...Array.from({ length: 200 }, (_, i) => makeEntry(`z${String(i).padStart(4, "0")}.txt`, "modify")),
  ]
  const h = harness({ entries })
  try {
    let shown = ""
    const res = await confirmRestore(h.client, baseRequest(), (prompt) => {
      shown = prompt
      return extractCode(prompt)
    })
    assert.equal(res.status, "confirmed")
    assert.ok(shown.includes("a0000.txt") && shown.includes("a0019.txt"))
    assert.ok(shown.includes("first 1,000 entries"), `prompt must state it read the first 1,000 entries:\n${shown}`)
    assert.ok(shown.includes("200 more other entries"))
    const planCalls = h.events().filter((event) => event.entry === "serve" && event.method === "snapshot.restore_plan")
    assert.equal(planCalls.length, 5)
  } finally {
    await h.client.close()
  }
})

test("a stale later page returns changed", { skip: posix }, async () => {
  const entries = [
    ...Array.from({ length: 200 }, (_, i) => makeEntry(`a${String(i).padStart(4, "0")}.txt`, "modify")),
    ...Array.from({ length: 50 }, (_, i) => makeEntry(`z${String(i).padStart(4, "0")}.txt`, "delete", { unstaged: true })),
  ]
  const h = harness({ entries, staleAtOffset: 200 })
  let asked = false
  try {
    const res = await confirmRestore(h.client, baseRequest(), () => {
      asked = true
      return "000000"
    })
    assert.deepEqual(res, { status: "changed" })
    assert.equal(Object.hasOwn(res, "backup"), false)
    assert.equal(asked, false)
    assert.deepEqual(h.methods("serve"), ["snapshot.restore_plan", "snapshot.restore_plan"])
  } finally {
    await h.client.close()
  }
})

test("confirmRestore honours AbortSignal and timeoutMs", { skip: posix }, async () => {
  {
    const h = harness()
    const controller = new AbortController()
    controller.abort()
    try {
      await assert.rejects(
        confirmRestore(h.client, baseRequest(), () => "000000", { signal: controller.signal }),
        { name: "AbortError" },
      )
      assert.equal(existsSync(h.log), false)
    } finally {
      await h.client.close()
    }
  }

  {
    const h = harness({ getDelayMs: 1_500 })
    const controller = new AbortController()
    let asked = false
    try {
      await h.client.ping()
      const pending = confirmRestore(
        h.client,
        baseRequest(),
        () => {
          asked = true
          return "000000"
        },
        { signal: controller.signal },
      )
      pending.catch(() => { })
      const deadline = Date.now() + 10_000
      while (!h.methods("serve").includes("snapshot.get")) {
        if (Date.now() > deadline) throw new Error("snapshot.get never started")
        await delay(20)
      }
      controller.abort()
      await assert.rejects(pending, { name: "AbortError" })
      assert.equal(asked, false)
    } finally {
      await h.client.close()
    }
  }

  {
    const h = harness()
    const controller = new AbortController()
    try {
      await assert.rejects(
        confirmRestore(
          h.client,
          baseRequest(),
          (prompt) => {
            const code = extractCode(prompt)
            controller.abort()
            return code
          },
          { signal: controller.signal },
        ),
        { name: "AbortError" },
      )
    } finally {
      await h.client.close()
    }
  }

  {
    const h = harness({ planDelayMs: 3_000 })
    let asked = false
    try {
      await h.client.ping()
      await assert.rejects(
        confirmRestore(
          h.client,
          baseRequest(),
          () => {
            asked = true
            return "000000"
          },
          { timeoutMs: 1_200 },
        ),
        /timed out/,
      )
      assert.equal(asked, false)
      assert.equal(h.methods("serve").includes("snapshot.create"), false)
    } finally {
      await h.client.close()
    }
  }
})

test("timeoutMs bounds the whole call", { skip: posix }, async () => {
  {
    const timeoutMs = 5_000
    const entries = [
      ...Array.from({ length: 600 }, (_, i) => makeEntry(`a${String(i).padStart(4, "0")}.txt`, "modify")),
      ...Array.from({ length: 50 }, (_, i) => makeEntry(`z${String(i).padStart(4, "0")}.txt`, "delete", { unstaged: true })),
    ]
    const h = harness({ entries, planDelayMs: 2_000 })
    let asked = false
    try {
      await h.client.ping()
      await assert.rejects(
        confirmRestore(
          h.client,
          baseRequest(),
          () => {
            asked = true
            return "000000"
          },
          { timeoutMs },
        ),
        /timed out/,
      )
      assert.equal(asked, false)
      const planCalls = h.events().filter((event) => event.entry === "serve" && event.method === "snapshot.restore_plan")
      assert.ok(planCalls.length >= 2 && planCalls.length <= 3, `expected timeout on 3rd page, saw ${planCalls.length} plan calls`)
      assert.equal(h.methods("serve").includes("snapshot.create"), false)
    } finally {
      await h.client.close()
    }
  }

  {
    const h = harness()
    try {
      await h.client.ping()
      const res = await confirmRestore(
        h.client,
        baseRequest(),
        async (prompt) => {
          await delay(2_700)
          return extractCode(prompt)
        },
        { timeoutMs: 2_500 },
      )
      assert.equal(res.status, "confirmed")
      assert.equal((await h.client.restore(res.confirmation)).outcome, "applied")
    } finally {
      await h.client.close()
    }
  }
})

test("confirmRestore returns unsupported on Windows before spawning", { skip: process.platform === "win32" ? false : "POSIX" }, async () => {
  const client = new SnapClient({ bin: join(scratch, "no-such-agent-snap") })
  let asked = false
  try {
    const res = await confirmRestore(client, baseRequest(), () => {
      asked = true
      return "000000"
    })
    assert.deepEqual(res, { status: "unsupported", reason: "restore is not supported on Windows yet" })
    assert.equal(asked, false)
  } finally {
    await client.close()
  }
})
