import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  SnapClient,
  SnapProtocolError,
  SnapRestoreIncompleteError,
  SnapRestoreOutcomeUnknownError,
  SnapRestoreUnsupportedError,
  SnapRpcError,
  type SnapRestoreResult,
} from "../src/index.js"
import { mintRestoreConfirmation, type RestoreConfirmation } from "../src/confirmation.js"
import { GUARDIAN_WAIT_MS, KILL_GRACE_MS } from "../src/teardown.js"

const posix = process.platform === "win32" ? "restore is refused on Windows" : false
const fixture = fileURLToPath(new URL("./fixtures/fake-serve-restore.mjs", import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), "agent-snap-restore-unit-"))

const fakeBin = join(scratch, "agent-snap")
if (posix === false) {
  writeFileSync(fakeBin, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`)
  chmodSync(fakeBin, 0o755)
}

const oid = (digit: string, length = 40) => digit.repeat(length)
const values: RestoreConfirmation = {
  cwd: "/some/repo",
  snapshot: "20260101T000000.000000000Z-aaaaaaaaaaaa",
  currentTree: oid("c"),
  resultTree: oid("d"),
  backup: "20260102T000000.000000000Z-bbbbbbbbbbbb",
}

const applied: SnapRestoreResult = {
  outcome: "applied",
  snapshot: { id: values.snapshot, commit: oid("1"), tree: oid("d") },
  backup: { id: values.backup, commit: oid("2"), tree: oid("c") },
  current_tree: oid("c"),
  result_tree: oid("d"),
  after_tree: oid("d"),
  totals: { planned: 2, at_target: 2, at_current: 0, at_neither: 0, unplanned: 0 },
  at_target: ["a", "b"],
  at_current: [],
  at_neither: [],
  unplanned: [],
}

const secret = "SECRET file content from a filter"
const stopped: SnapRestoreResult = {
  ...applied,
  outcome: "stopped",
  after_tree: oid("e"),
  error: `git exited with status 128\n${secret}`,
  totals: { planned: 2, at_target: 1, at_current: 1, at_neither: 0, unplanned: 1 },
  at_target: ["a"],
  at_current: ["b"],
  unplanned: ["z"],
}

interface Fake {
  client: SnapClient
  log: string
  messages: string[]
  events(): Array<Record<string, unknown>>
}

function fake(mode: string, reply: unknown = { result: applied }, extraEnv: Record<string, string> = {}): Fake {
  const log = join(mkdtempSync(join(scratch, "run-")), "log.jsonl")
  const messages: string[] = []
  const client = new SnapClient({
    bin: fakeBin,
    env: {
      FAKE_RESTORE_MODE: mode,
      FAKE_RESTORE_LOG: log,
      FAKE_RESTORE_REPLY: typeof reply === "string" ? reply : JSON.stringify(reply),
      ...extraEnv,
    },
    log: (message) => messages.push(message),
  })
  const events = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  return { client, log, messages, events }
}

const mint = (overrides: Partial<RestoreConfirmation> = {}) => mintRestoreConfirmation({ ...values, ...overrides })

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

test("restore pings first and then sends one snapshot.restore built from the confirmation", { skip: posix }, async () => {
  const f = fake("reply")
  try {
    const result = await f.client.restore(mint())
    assert.deepEqual(result, applied)
    assert.equal(Object.hasOwn(result, "paths"), false)
    assert.equal(Object.hasOwn(result, "error"), false)
    assert.deepEqual(f.events(), [
      { event: "argv", args: ["serve", "--restore"] },
      { event: "request", method: "ping", params: null },
      {
        event: "request",
        method: "snapshot.restore",
        params: { cwd: values.cwd, snapshot: values.snapshot, current_tree: values.currentTree, result_tree: values.resultTree, backup: values.backup },
      },
    ])
    assert.equal(f.client.pid, undefined, "a restore must not start the shared transport")
  } finally {
    await f.client.close()
  }
})

test("restore sends the scope paths of a path-scoped confirmation", { skip: posix }, async () => {
  const scoped = { ...applied, paths: ["src", "docs"], result_tree: oid("f"), after_tree: oid("f") }
  const f = fake("reply", { result: scoped })
  try {
    assert.deepEqual(await f.client.restore(mint({ paths: ["src", "docs"], resultTree: oid("f") })), scoped)
    assert.deepEqual((f.events()[2]?.params as { paths?: string[] }).paths, ["src", "docs"])
  } finally {
    await f.client.close()
  }
})

test("restore refuses an object that was not minted, a copy, and a used confirmation before a process starts", { skip: posix }, async () => {
  const f = fake("reply")
  try {
    const confirmation = mint()
    for (const forged of [{ ...values }, { ...confirmation }, Object.freeze({ ...values }), null, "confirmation"]) {
      await assert.rejects(f.client.restore(forged as RestoreConfirmation), TypeError)
    }
    assert.equal(existsSync(f.log), false, "no process may start for a forged confirmation")
    await f.client.restore(confirmation)
    await assert.rejects(f.client.restore(confirmation), TypeError)
    assert.equal(f.events().filter((event) => event.event === "argv").length, 1)
  } finally {
    await f.client.close()
  }
})

test("a minted confirmation is frozen and keeps its own copy of the paths", () => {
  const paths = ["src"]
  const confirmation = mintRestoreConfirmation({ ...values, paths })
  paths.push("docs")
  assert.deepEqual(confirmation.paths, ["src"])
  assert.ok(Object.isFrozen(confirmation) && Object.isFrozen(confirmation.paths))
  assert.equal("paths" in mint(), false)
})

test("restore is not part of SnapLike", async () => {
  assert.equal("restore" in SnapClient.prototype, true)
  const typesDts = readFileSync(new URL("../dist/types.d.ts", import.meta.url), "utf8")
  const match = /export interface SnapLike \{([\s\S]*?)\n\}/.exec(typesDts)
  assert.ok(match !== null, "SnapLike interface must be declared in dist/types.d.ts")
  const members = match[1]!
    .split("\n")
    .map((line) => /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*[?:(]/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined)
  assert.ok(members.includes("restorePlan"))
  assert.equal(members.includes("restore"), false)
  const pkg = (await import("../dist/index.js")) as Record<string, unknown>
  assert.equal("SnapClient" in pkg, true)
  assert.equal("mintRestoreConfirmation" in pkg, false)
  assert.equal("spendRestoreConfirmation" in pkg, false)
})

test("an old binary that exits before the ping rejects as unsupported and spends the confirmation", { skip: posix }, async () => {
  const f = fake("old")
  try {
    const confirmation = mint()
    await assert.rejects(f.client.restore(confirmation), (error) => {
      assert.ok(error instanceof SnapRestoreUnsupportedError)
      assert.match(error.message, /cannot apply restores/)
      return true
    })
    assert.deepEqual(f.events(), [{ event: "argv", args: ["serve", "--restore"] }])
    await assert.rejects(f.client.restore(confirmation), TypeError)
  } finally {
    await f.client.close()
  }
})

test("a missing binary rejects with the install message", { skip: posix }, async () => {
  const client = new SnapClient({ bin: join(scratch, "no-such-agent-snap") })
  try {
    await assert.rejects(client.restore(mint()), /agent-snap binary not found/)
  } finally {
    await client.close()
  }
})

function assertOutcomeUnknown(error: unknown): true {
  assert.ok(error instanceof SnapRestoreOutcomeUnknownError, `got ${String(error)}`)
  assert.ok(!(error instanceof SnapProtocolError))
  assert.equal(error.backup, values.backup)
  assert.equal(error.cwd, values.cwd)
  assert.match(error.message, /outcome unknown/)
  assert.match(error.message, /write may still be running/)
  assert.ok(error.message.includes(values.backup))
  assert.match(error.message, /-32005/)
  assert.doesNotMatch(error.message, /nothing was written/)
  return true
}

test("a missing response after the request rejects as outcome unknown", { skip: posix }, async () => {
  const f = fake("silent-exit")
  try {
    await assert.rejects(f.client.restore(mint()), assertOutcomeUnknown)
    assert.equal(f.events().at(-1)?.method, "snapshot.restore")
  } finally {
    await f.client.close()
  }
})

test("a line that is not JSON, another id, and a malformed error object reject as outcome unknown", { skip: posix }, async () => {
  const replies: Array<[string, unknown]> = [
    ["raw", "not json"],
    ["raw", JSON.stringify({ id: 7, result: applied })],
    ["raw", JSON.stringify([1, 2])],
    ["reply", { error: { code: "-32603", message: "boom" } }],
    ["reply", { error: { code: -32603, message: "boom" }, result: applied }],
    ["reply", { error: "boom" }],
    ["reply", {}],
  ]
  await Promise.all(
    replies.map(async ([mode, reply]) => {
      const f = fake(mode, reply)
      try {
        await assert.rejects(f.client.restore(mint()), assertOutcomeUnknown)
      } finally {
        await f.client.close()
      }
    }),
  )
})

const many = (count: number) => Array.from({ length: count }, (_, i) => `p${String(i).padStart(4, "0")}`)

test("a malformed result becomes SnapRestoreOutcomeUnknownError", { skip: posix }, async () => {
  const unknownNoTree = { ...applied, outcome: "unknown", after_tree: undefined, totals: { planned: 2, at_target: 0, at_current: 0, at_neither: 0, unplanned: 0 }, at_target: [] }
  const malformed: Array<[string, unknown]> = [
    ["a result that is not an object", null],
    ["an unknown outcome", { ...applied, outcome: "done" }],
    ["a backup tree that differs from current_tree", { ...applied, backup: { ...applied.backup, tree: oid("9") } }],
    ["a whole-tree result whose result_tree differs from snapshot.tree", { ...applied, snapshot: { ...applied.snapshot, tree: oid("9") } }],
    ["applied with another after_tree", { ...applied, after_tree: oid("e") }],
    ["applied without after_tree", { ...applied, after_tree: undefined }],
    ["applied with an error", { ...applied, error: "git exited with status 1" }],
    ["applied with a path left at its current side", { ...applied, totals: { ...applied.totals, at_target: 1, at_current: 1 }, at_target: ["a"], at_current: ["b"] }],
    ["applied with an unplanned path", { ...applied, totals: { ...applied.totals, unplanned: 1 }, unplanned: ["z"] }],
    ["already_applied with a planned path", { ...applied, outcome: "already_applied" }],
    ["stopped with after_tree equal to result_tree", { ...stopped, after_tree: oid("d") }],
    ["stopped without an error", { ...stopped, error: undefined }],
    ["stopped without after_tree", { ...stopped, after_tree: undefined }],
    ["unknown at result_tree without an error", { ...applied, outcome: "unknown" }],
    ["unknown without after_tree that still lists a path", { ...unknownNoTree, totals: { ...unknownNoTree.totals, at_target: 1 }, at_target: ["a"] }],
    ["placed paths that do not add up to planned", { ...stopped, totals: { ...stopped.totals, planned: 3 } }],
    ["a list shorter than its total", { ...stopped, at_target: [] }],
    ["a list longer than its total", { ...stopped, at_current: ["b", "c"] }],
    ["a list longer than 100", { ...stopped, totals: { ...stopped.totals, planned: 102, at_target: 101 }, at_target: many(101) }],
    ["a list out of byte order", { ...applied, at_target: ["b", "a"] }],
    ["a path twice in one list", { ...applied, at_target: ["a", "a"] }],
    ["a path in two lists", { ...stopped, at_current: ["a"] }],
    ["an unrepaired unplanned path out of order", { ...stopped, totals: { ...stopped.totals, unplanned: 2 }, unplanned: ["z", "y"] }],
    ["empty paths", { ...applied, paths: [] }],
    ["more than 100 paths", { ...applied, paths: many(101) }],
    ["paths that are not strings", { ...applied, paths: [1] }],
    ["trees of two lengths", { ...applied, after_tree: oid("d", 64) }],
    ["a short result_tree", { ...applied, result_tree: "abc" }],
    ["a malformed snapshot id", { ...applied, snapshot: { ...applied.snapshot, id: "latest" } }],
    ["a malformed backup id", { ...applied, backup: { ...applied.backup, id: "20260102-bbbb" } }],
    ["a snapshot commit that is not an object ID", { ...applied, snapshot: { ...applied.snapshot, commit: "1a2b" } }],
    ["a negative total", { ...applied, totals: { ...applied.totals, unplanned: -1 } }],
    ["a missing total", { ...applied, totals: { planned: 2, at_target: 2 } }],
    ["an error that is not a string", { ...stopped, error: 128 }],
    ["a list that is not an array", { ...applied, at_neither: null }],
    ["an empty path in a list", { ...applied, totals: { ...applied.totals, planned: 1, at_target: 1 }, at_target: [""] }],
  ]
  await Promise.all(
    malformed.map(async ([name, result]) => {
      const f = fake("reply", { result })
      try {
        await assert.rejects(f.client.restore(mint()), assertOutcomeUnknown, name)
      } finally {
        await f.client.close()
      }
    }),
  )
})

test("valid results in every outcome settle, also SHA-256, a scope, cut lists, and a repaired unplanned path out of order", { skip: posix }, async () => {
  const sha256 = {
    ...applied,
    snapshot: { ...applied.snapshot, commit: oid("1", 64), tree: oid("d", 64) },
    backup: { ...applied.backup, commit: oid("2", 64), tree: oid("c", 64) },
    current_tree: oid("c", 64),
    result_tree: oid("d", 64),
    after_tree: oid("d", 64),
  }
  const settled: unknown[] = [
    applied,
    sha256,
    { ...applied, paths: ["src"], result_tree: oid("f"), after_tree: oid("f") },
    { ...applied, outcome: "already_applied", totals: { planned: 0, at_target: 0, at_current: 0, at_neither: 0, unplanned: 0 }, at_target: [] },
    { ...applied, totals: { ...applied.totals, planned: 150, at_target: 150 }, at_target: many(100) },
  ]
  const { error: _stoppedError, ...stoppedWithoutError } = stopped
  const { after_tree: _appliedAfterTree, ...appliedWithoutAfterTree } = applied
  const incomplete: unknown[] = [
    stopped,
    { ...stopped, totals: { ...stopped.totals, unplanned: 3 }, unplanned: ["z", "bad�", "bad�"] },
    { ...stoppedWithoutError, outcome: "unknown" },
    { ...applied, outcome: "unknown", error: "git exited with status 1" },
    { ...appliedWithoutAfterTree, outcome: "unknown", totals: { planned: 2, at_target: 0, at_current: 0, at_neither: 0, unplanned: 0 }, at_target: [] },
  ]
  await Promise.all([
    ...settled.map(async (result) => {
      const f = fake("reply", { result })
      try {
        assert.deepEqual(await f.client.restore(mint()), result)
      } finally {
        await f.client.close()
      }
    }),
    ...incomplete.map(async (result) => {
      const f = fake("reply", { result })
      try {
        await assert.rejects(f.client.restore(mint()), (error) => {
          assert.ok(error instanceof SnapRestoreIncompleteError, `got ${String(error)}`)
          assert.deepEqual(error.result, result)
          return true
        })
      } finally {
        await f.client.close()
      }
    }),
  ])
})

test("restore drops unknown keys from the result", { skip: posix }, async () => {
  const f = fake("reply", { result: { ...applied, extra: true, totals: { ...applied.totals, extra: 1 }, snapshot: { ...applied.snapshot, extra: "x" } } })
  try {
    assert.deepEqual(await f.client.restore(mint()), applied)
  } finally {
    await f.client.close()
  }
})

test("SnapRestoreIncompleteError names both next steps with the scope and holds no error text", { skip: posix }, async () => {
  const scoped = { ...stopped, paths: ["src", "we\nird"], result_tree: oid("f") }
  const whole = fake("reply", { result: stopped })
  const paths = fake("reply", { result: scoped })
  try {
    for (const [f, scope, result] of [
      [whole, "(--all)", stopped],
      [paths, '(paths src, "we\\nird")', scoped],
    ] as const) {
      await assert.rejects(f.client.restore(mint()), (error) => {
        assert.ok(error instanceof SnapRestoreIncompleteError)
        assert.equal(error.result.error, result.error)
        assert.ok(!error.message.includes(secret) && !error.message.includes("status 128"))
        assert.ok(error.message.includes(values.backup) && error.message.includes(values.snapshot))
        assert.match(error.message, /restore-plan toward snapshot/)
        assert.match(error.message, /restore backup/)
        assert.equal(error.message.split(scope).length, 3, "each next step names the scope")
        assert.doesNotMatch(error.message, /nothing was written/)
        assert.ok(!error.message.includes("\n"))
        assert.equal(f.messages.some((message) => message.includes(secret)), false, "the error text must not be logged")
        return true
      })
    }
  } finally {
    await Promise.all([whole.client.close(), paths.client.close()])
  }
})

test("an error response rejects with its wire code and means nothing was written", { skip: posix }, async () => {
  const errors = [
    { code: -32002, message: "working tree changed since the plan" },
    { code: -32003, message: "restore plan is not applicable" },
    { code: -32004, message: "backup does not match current_tree" },
    { code: -32005, message: "another restore is running in this worktree: write 4242" },
    { code: -32603, message: "restore needs git 2.30 or later" },
  ]
  await Promise.all(
    errors.map(async (error) => {
      const f = fake("reply", { error })
      try {
        await assert.rejects(f.client.restore(mint()), (err) => {
          assert.ok(err instanceof SnapRpcError)
          assert.deepEqual([err.code, err.message], [error.code, error.message])
          return true
        })
      } finally {
        await f.client.close()
      }
    }),
  )
})

const cancelled = { error: { code: -32603, message: "restore cancelled before the write" } }
const heldPastTheKill = { FAKE_RESTORE_HOLD_MS: String(KILL_GRACE_MS + 500) }

async function requestSent(f: Fake): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!f.events().some((event) => event.method === "snapshot.restore")) {
    if (Date.now() > deadline) throw new Error("the fake never received snapshot.restore")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test("abort before send", { skip: posix }, async () => {
  const f = fake("ping-hold")
  try {
    const controller = new AbortController()
    const restore = f.client.restore(mint(), { signal: controller.signal })
    controller.abort()
    await assert.rejects(restore, isAbortError)
    await f.client.close()
    assert.equal(f.events().some((event) => event.method === "snapshot.restore"), false)
    const aborted = new AbortController()
    aborted.abort()
    const spent = mint()
    await assert.rejects(f.client.restore(spent, { signal: aborted.signal }), isAbortError)
    await assert.rejects(f.client.restore(spent), TypeError)
  } finally {
    await f.client.close()
  }
})

test("abort before the write", { skip: posix }, async () => {
  const f = fake("hold", cancelled)
  try {
    const controller = new AbortController()
    const restore = f.client.restore(mint(), { signal: controller.signal })
    await requestSent(f)
    controller.abort()
    await assert.rejects(restore, (error) => {
      assert.ok(isAbortError(error))
      assert.match((error as Error).message, /nothing was written/)
      return true
    })
    assert.equal(f.events().filter((event) => event.event === "sigterm").length, 1)
  } finally {
    await f.client.close()
  }
})

test("abort during the write", { skip: posix }, async () => {
  const f = fake("hold-result", { result: stopped }, heldPastTheKill)
  try {
    const controller = new AbortController()
    const restore = f.client.restore(mint(), { signal: controller.signal })
    await requestSent(f)
    controller.abort()
    await assert.rejects(restore, SnapRestoreIncompleteError, "the caller receives the real outcome")
    assert.equal(f.events().filter((event) => event.event === "sigterm").length, 1, "one SIGTERM and no SIGKILL")
  } finally {
    await f.client.close()
  }
})

test("timeout before send", { skip: posix }, async () => {
  const f = fake("ping-hold")
  try {
    await assert.rejects(f.client.restore(mint(), { timeoutMs: 300 }), /restore timed out after 300ms$/)
    await f.client.close()
    assert.equal(f.events().some((event) => event.method === "snapshot.restore"), false)
  } finally {
    await f.client.close()
  }
})

test("timeout before the write", { skip: posix }, async () => {
  const f = fake("hold", cancelled)
  try {
    await assert.rejects(f.client.restore(mint(), { timeoutMs: 2000 }), /timed out after 2000ms before the write, and nothing was written/)
    assert.equal(f.events().filter((event) => event.event === "sigterm").length, 1)
  } finally {
    await f.client.close()
  }
})

test("timeout during the write", { skip: posix }, async () => {
  const f = fake("hold-result", { result: applied }, heldPastTheKill)
  try {
    assert.deepEqual(await f.client.restore(mint(), { timeoutMs: 2000 }), applied)
    assert.equal(f.events().filter((event) => event.event === "sigterm").length, 1, "one SIGTERM and no SIGKILL")
  } finally {
    await f.client.close()
  }
})

test("the client's default timeout applies when the call gives none", { skip: posix }, async () => {
  const log = join(mkdtempSync(join(scratch, "run-")), "log.jsonl")
  const client = new SnapClient({ bin: fakeBin, timeoutMs: 300, env: { FAKE_RESTORE_MODE: "ping-hold", FAKE_RESTORE_LOG: log } })
  try {
    await assert.rejects(client.restore(mint()), /restore timed out after 300ms$/)
  } finally {
    await client.close()
  }
})

test("restore refuses an invalid timeoutMs before a process starts and spends the confirmation", { skip: posix }, async () => {
  const f = fake("reply")
  try {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100" as unknown as number]) {
      const confirmation = mint()
      await assert.rejects(f.client.restore(confirmation, { timeoutMs: bad }), RangeError)
      await assert.rejects(f.client.restore(confirmation), TypeError)
    }
    assert.equal(existsSync(f.log), false, "no process may start for an invalid timeoutMs")
  } finally {
    await f.client.close()
  }
})

class AbortsAfterTheSendCheck extends EventTarget {
  readonly #ready: () => boolean
  #scheduled = false
  #aborted = false
  constructor(ready: () => boolean) {
    super()
    this.#ready = ready
  }
  get aborted(): boolean {
    if (!this.#scheduled && this.#ready()) {
      this.#scheduled = true
      queueMicrotask(() => {
        this.#aborted = true
        this.dispatchEvent(new Event("abort"))
      })
    }
    return this.#aborted
  }
}

test("abort in the write callback counts as sent", { skip: posix }, async () => {
  const f = fake("hold-result", { result: applied }, heldPastTheKill)
  try {
    const signal = new AbortsAfterTheSendCheck(() => f.events().some((event) => event.method === "ping")) as unknown as AbortSignal
    assert.deepEqual(await f.client.restore(mint(), { signal }), applied)
    const events = f.events()
    assert.equal(events.filter((event) => event.method === "snapshot.restore").length, 1)
    assert.equal(events.filter((event) => event.event === "sigterm").length, 1, "the abort sends cancel, never shutdown")
  } finally {
    await f.client.close()
  }
})

test("group check failure after a result still settles", { skip: posix }, async () => {
  const f = fake("linger")
  let sleeper: number | undefined
  try {
    assert.deepEqual(await f.client.restore(mint()), applied)
    sleeper = f.events().find((event) => event.event === "sleeper")?.pid as number
    assert.doesNotThrow(() => process.kill(sleeper as number, 0), "the process a filter left is still alive")
    assert.ok(f.messages.some((message) => /did not terminate within the verification window/.test(message)))
    await f.client.close()
  } finally {
    if (sleeper !== undefined) process.kill(sleeper, "SIGKILL")
  }
})

test("close before the request is sent stops the restore, and close then resolves", { skip: posix }, async () => {
  const f = fake("ping-hold")
  const restore = f.client.restore(mint())
  const rejected = assert.rejects(restore, /agent-snap client closed/)
  await f.client.close()
  await rejected
  assert.equal(f.events().some((event) => event.method === "snapshot.restore"), false)
})

test("close waits for a restore whose request was sent and resolves once it settles", { skip: posix }, async () => {
  const f = fake("hold-result", { result: applied }, { FAKE_RESTORE_HOLD_MS: "300" })
  const controller = new AbortController()
  const restore = f.client.restore(mint(), { signal: controller.signal })
  await requestSent(f)
  controller.abort()
  const started = Date.now()
  await f.client.close()
  assert.ok(Date.now() - started < GUARDIAN_WAIT_MS)
  assert.deepEqual(await restore, applied)
})

test("restore refuses on Windows before it starts a process", { skip: process.platform === "win32" ? false : "POSIX" }, async () => {
  const client = new SnapClient({ bin: join(scratch, "no-such-agent-snap") })
  const confirmation = mint()
  await assert.rejects(client.restore(confirmation), (error) => {
    assert.ok(error instanceof SnapRestoreUnsupportedError)
    assert.equal(error.message, "restore is not supported on Windows yet")
    return true
  })
  await assert.rejects(client.restore(confirmation), TypeError)
  await client.close()
})
