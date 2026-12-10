import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { SnapClient, SnapRestoreOutcomeUnknownError, SnapRpcError, confirmRestore, type SnapRestoreResult } from "../src/index.js"
import { mintRestoreConfirmation, type RestoreConfirmation } from "../src/confirmation.js"
import { GUARDIAN_SCRIPT } from "../src/guardian.js"
import { GUARDIAN_WAIT_MS, KILL_GRACE_MS } from "../src/teardown.js"

const bin = process.env.AGENT_SNAP_BIN?.trim()

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Integration Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Integration Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim()
}

function execErr(err: unknown): { status: number | null; stderr: string; stdout: string } {
  const e = err as { status?: number; stderr?: Buffer | string; stdout?: Buffer | string; message?: string }
  return {
    status: typeof e.status === "number" ? e.status : null,
    stderr: String(e.stderr ?? ""),
    stdout: String(e.stdout ?? ""),
  }
}

/**
 * Fail-closed pgrep: status 0 → matches, status 1 with empty stderr → no
 * match, anything else (or any other throw) is an inspection error and fails
 * the test instead of being silently treated as "nothing to see".
 */
function pgrep(args: string[]): string[] {
  try {
    return execFileSync("pgrep", args, { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
  } catch (err) {
    const { status, stderr } = execErr(err)
    if (status === 1 && stderr.trim().length === 0) return []
    throw new Error(`pgrep ${JSON.stringify(args)} failed (status ${status}): ${stderr}`)
  }
}

/**
 * Fail-closed per-PID command line: only an empty no-match (status 1, no
 * stderr) for an exited PID returns ""; any other ps failure throws.
 */
function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim()
  } catch (err) {
    const { status, stderr } = execErr(err)
    if (status === 1 && stderr.trim().length === 0) return ""
    throw new Error(`ps -o command= -p ${pid} failed (status ${status}): ${stderr}`)
  }
}

/**
 * Fail-closed per-PID state: "gone" (reaped), "zombie" (terminated, awaiting
 * reap), or "live". Only an empty no-match (status 1, no stderr) counts as
 * gone; any other ps failure throws.
 */
function processState(pid: number): "gone" | "zombie" | "live" {
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim()
    if (stat.startsWith("Z")) return "zombie"
    return "live"
  } catch (err) {
    const { status, stderr } = execErr(err)
    if (status === 1 && stderr.trim().length === 0) return "gone"
    throw new Error(`ps -o stat= -p ${pid} failed (status ${status}): ${stderr}`)
  }
}

test("inspection helpers fail closed instead of masking errors", () => {
  assert.throws(() => pgrep(["--definitely-not-a-pgrep-flag"]), /failed/)
  assert.throws(() => commandOf(-1), /failed/)
  assert.throws(() => processState(-1), /failed/)
})

test(
  "SnapClient talks to the real agent-snap binary over JSONL",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-snap-it-"))
    git(dir, ["init", "-b", "main"])
    writeFileSync(join(dir, "file.txt"), "initial\n")
    git(dir, ["add", "file.txt"])
    git(dir, ["commit", "-m", "initial"])
    writeFileSync(join(dir, "file.txt"), "changed\n")

    const client = SnapClient.fromEnv({ AGENT_SNAP_BIN: bin })
    try {
      const ping = await client.ping()
      assert.equal(ping.status, "ok")

      const snap = await client.create(dir, "integration-test")
      assert.ok(snap.id.length > 0)
      assert.deepEqual(snap.changed_files, ["file.txt"])

      const items = await client.list(dir, 10)
      assert.equal(items.length, 1)
      assert.equal(items[0]?.commit, snap.commit)

      const detail = await client.get(dir, snap.id)
      assert.equal(detail.commit, snap.commit)
      assert.equal(detail.tree, git(dir, ["rev-parse", `${snap.commit}^{tree}`]))
      assert.equal(detail.parent, git(dir, ["rev-parse", "HEAD"]))
      assert.equal(detail.parent_id, undefined)
      assert.deepEqual(detail.changed_files, ["file.txt"])

      const missing = `${snap.id.slice(0, -12)}000000000000`
      await assert.rejects(
        () => client.get(dir, missing),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32001,
      )
      await assert.rejects(
        () => client.get(dir, "../latest"),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32602,
      )
      assert.equal(git(dir, ["status", "--porcelain"]), "M file.txt")
    } finally {
      await client.close()
    }
  },
)

test(
  "the real binary lists and reuses only item refs whose name is a snapshot id",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-snap-it-"))
    git(dir, ["init", "-b", "main"])
    writeFileSync(join(dir, "file.txt"), "initial\n")
    git(dir, ["add", "file.txt"])
    git(dir, ["commit", "-m", "initial"])

    const client = SnapClient.fromEnv({ AGENT_SNAP_BIN: bin })
    try {
      const snap = await client.create(dir, "real")
      const ref = git(dir, ["for-each-ref", "--format=%(refname)", "refs/agent-snapshots"])
        .split("\n")
        .find((name) => name.includes("/items/")) as string
      const items = ref.slice(0, ref.lastIndexOf("/") + 1)
      const suffix = snap.commit.slice(0, 12)
      for (const name of [`20990101T000000.000000000Z-${suffix}\u2028forged`, `20000101T000000.000000000Z-${suffix}\u0085forged`]) {
        git(dir, ["update-ref", items + name, snap.commit])
      }

      assert.deepEqual((await client.list(dir, 1)).map((item) => item.id), [snap.id])
      const again = await client.create(dir, "again")
      assert.equal(again.reused, true)
      assert.equal(again.id, snap.id)
    } finally {
      await client.close()
    }
  },
)

test(
  "SnapClient pages a real snapshot diff and fails closed on bad selections",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-snap-diff-it-"))
    const client = SnapClient.fromEnv({ AGENT_SNAP_BIN: bin })
    try {
      git(dir, ["init", "-b", "main"])
      writeFileSync(join(dir, "file.txt"), "initial\n")
      git(dir, ["add", "file.txt"])
      git(dir, ["commit", "-m", "initial"])
      writeFileSync(join(dir, "file.txt"), "before\n")
      const first = await client.create(dir, "before")

      const bigLines = Array.from({ length: 400 }, (_, index) => `line ${index}\n`)
      writeFileSync(join(dir, "file.txt"), "after\n")
      writeFileSync(join(dir, "big.txt"), bigLines.join(""))
      writeFileSync(join(dir, "new.txt"), "new\n")
      writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3]))
      const second = await client.create(dir, "after")
      const statusBefore = git(dir, ["status", "--porcelain"])

      const page = await client.diff(dir, first.id, second.id, { maxPatchBytes: 1024 })
      assert.equal(page.from.id, first.id)
      assert.equal(page.from.commit, first.commit)
      assert.equal(page.to.id, second.id)
      assert.equal(page.offset, 0)
      assert.equal(page.next_offset, 2)
      assert.equal(page.totals.files, 4)
      assert.equal(page.totals.additions, 402)
      assert.equal(page.totals.deletions, 1)
      assert.deepEqual(
        page.files.map((file) => [file.path, file.status, file.patch]),
        [
          ["big.txt", "added", "truncated"],
          ["bin.dat", "added", "binary"],
          ["file.txt", "modified", "deferred"],
          ["new.txt", "added", "deferred"],
        ],
      )
      const big = page.files[0]
      assert.ok(big !== undefined && big.patch_bytes !== undefined && big.patch_bytes > 1024)

      const whole = await client.diff(dir, first.id, second.id, { maxPatchBytes: big.patch_bytes })
      assert.equal(whole.offset, 0)
      assert.equal(whole.next_offset, 2)
      assert.equal(whole.totals.files, 4)
      assert.deepEqual(
        whole.files.map((file) => [file.path, file.patch]),
        [
          ["big.txt", "full"],
          ["bin.dat", "binary"],
          ["file.txt", "deferred"],
          ["new.txt", "deferred"],
        ],
      )
      assert.equal(whole.files[0]?.hunks.map((hunk) => hunk.text).join(""), bigLines.map((line) => `+${line}`).join(""))

      const rest = await client.diff(dir, first.id, second.id, { offset: 2 })
      assert.equal(rest.next_offset, undefined)
      assert.deepEqual(
        rest.files.map((file) => [file.path, file.patch]),
        [
          ["file.txt", "full"],
          ["new.txt", "full"],
        ],
      )
      assert.deepEqual(rest.files[0]?.hunks[0]?.text, "-before\n+after\n")

      const beyond = await client.diff(dir, first.id, second.id, { offset: 4 })
      assert.deepEqual(beyond.files, [])
      assert.equal(beyond.next_offset, undefined)
      assert.equal(beyond.totals.files, 4)

      const same = await client.diff(dir, first.id, first.id)
      assert.deepEqual(same.files, [])
      assert.deepEqual(same.totals, { files: 0, additions: 0, deletions: 0 })

      const missing = `${second.id.slice(0, -12)}000000000000`
      await assert.rejects(
        () => client.diff(dir, missing, second.id),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32001,
      )
      await assert.rejects(
        () => client.diff(dir, "../latest", second.id),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32602,
      )
      await assert.rejects(
        () => client.diff(dir, first.id, second.id, { maxPatchBytes: 1023 }),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32602,
      )
      assert.equal(git(dir, ["status", "--porcelain"]), statusBefore)
    } finally {
      await client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  "SnapClient plans a real restore, pages it, and fails closed on stale and bad selections",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-snap-plan-it-"))
    const client = SnapClient.fromEnv({ AGENT_SNAP_BIN: bin })
    try {
      git(dir, ["init", "-b", "main"])
      writeFileSync(join(dir, "file.txt"), "initial\n")
      git(dir, ["add", "file.txt"])
      git(dir, ["commit", "-m", "initial"])
      writeFileSync(join(dir, "file.txt"), "before\n")
      const first = await client.create(dir, "before")
      const firstTree = (await client.get(dir, first.id)).tree

      writeFileSync(join(dir, "file.txt"), "after\n")
      writeFileSync(join(dir, "new.txt"), "new\n")
      const statusBefore = git(dir, ["status", "--porcelain"])
      const headBefore = git(dir, ["rev-parse", "HEAD"])

      const plan = await client.restorePlan(dir, first.id)
      assert.equal(plan.snapshot.id, first.id)
      assert.equal(plan.snapshot.commit, first.commit)
      assert.equal(plan.snapshot.tree, firstTree)
      assert.equal(plan.paths, undefined)
      assert.equal(plan.result_tree, firstTree)
      assert.equal(plan.applicable, true)
      assert.deepEqual(plan.blockers, [])
      assert.deepEqual(plan.unmatched, [])
      assert.equal(plan.offset, 0)
      assert.equal(plan.next_offset, undefined)
      assert.deepEqual(plan.totals, {
        entries: 2, create: 0, modify: 1, type_change: 0, delete: 1, staged: 0, unstaged: 1, untracked: 1, blocked: 0,
      })
      assert.deepEqual(
        plan.entries.map((entry) => [entry.path, entry.action, entry.unstaged, entry.untracked]),
        [
          ["file.txt", "modify", true, undefined],
          ["new.txt", "delete", undefined, true],
        ],
      )

      const recorded = await client.create(dir, "restore backup")
      assert.equal((await client.get(dir, recorded.id)).tree, plan.current_tree)

      const scoped = await client.restorePlan(dir, first.id, { paths: ["new.txt", "nope"], currentTree: plan.current_tree })
      assert.deepEqual(scoped.paths, ["new.txt", "nope"])
      assert.deepEqual(scoped.unmatched, ["nope"])
      assert.equal(scoped.applicable, false)
      assert.deepEqual(scoped.entries.map((entry) => entry.path), ["new.txt"])
      assert.notEqual(scoped.result_tree, undefined)

      const beyond = await client.restorePlan(dir, first.id, { offset: 2, currentTree: plan.current_tree })
      assert.deepEqual(beyond.entries, [])
      assert.equal(beyond.next_offset, undefined)
      assert.equal(beyond.totals.entries, 2)

      const missing = `${first.id.slice(0, -12)}000000000000`
      await assert.rejects(
        () => client.restorePlan(dir, missing),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32001,
      )
      await assert.rejects(
        () => client.restorePlan(dir, "../latest"),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32602,
      )
      await assert.rejects(
        () => client.restorePlan(dir, first.id, { offset: 1 }),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32602,
      )
      await assert.rejects(
        () => client.restorePlan(dir, first.id, { paths: ["a", "a/b"] }),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32602,
      )
      writeFileSync(join(dir, "file.txt"), "later\n")
      await assert.rejects(
        () => client.restorePlan(dir, first.id, { currentTree: plan.current_tree }),
        (err: unknown) => err instanceof SnapRpcError && err.code === -32002,
      )
      assert.equal(git(dir, ["rev-parse", "HEAD"]), headBefore)
      assert.equal(git(dir, ["status", "--porcelain"]).split("\n").length, statusBefore.split("\n").length)
    } finally {
      await client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  "timeout kills the whole git process tree, including filter children",
  { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : process.platform === "win32" ? "process-tree kill not implemented on win32" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-snap-filter-"))
    try {
      git(dir, ["init", "-b", "main"])
      git(dir, ["config", "filter.sleepy.clean", "sleep 37"])
      writeFileSync(join(dir, ".gitattributes"), "*.txt filter=sleepy\n")
      writeFileSync(join(dir, "slow.txt"), "hello\n")

      const client = new SnapClient({ bin, timeoutMs: 800 })
      const pending = client.create(dir, "slow-filter")

      // Capture the known spawned tree while it is running: the client's
      // child (the guardian supervisor on POSIX) is the process-group
      // leader, so every descendant (git, the filter shell, sleep 37)
      // shares its pgid. The tree is identified strictly by group
      // membership — never by a global command-line pattern, which could
      // match unrelated processes. Fail closed if the tree never appears:
      // the test must not pass vacuously.
      const captureDeadline = Date.now() + 5_000
      let agentPid: number | undefined
      let groupPids: string[] = []
      let filterPids: string[] = []
      for (;;) {
        agentPid = client.pid
        if (agentPid !== undefined) {
          groupPids = pgrep(["-g", String(agentPid)])
          filterPids = groupPids.filter((pid) => commandOf(Number(pid)).includes("sleep 37"))
          if (groupPids.length > 0 && filterPids.length > 0) break
        }
        if (Date.now() > captureDeadline) {
          throw new Error(
            `timed out waiting for the sleepy filter tree (agentPid=${agentPid}, group=${JSON.stringify(groupPids)}, filter=${JSON.stringify(filterPids)})`,
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.ok(agentPid !== undefined, "client pid must be known while the request is in flight")
      assert.ok(groupPids.length >= 2, `expected the git tree (git + filter) in the process group, saw ${JSON.stringify(groupPids)}`)
      assert.ok(filterPids.length >= 1, `expected a spawned sleep-37 filter inside the process group ${agentPid}`)

      const tracked = [...new Set([String(agentPid), ...groupPids, ...filterPids].map((p) => Number(p)))]
      let closeError: unknown = null
      try {
        await assert.rejects(() => pending, /timed out/)
      } finally {
        try {
          await client.close()
        } catch (err) {
          closeError = err
        }
      }
      assert.equal(closeError, null, `close() must complete the tree teardown: ${String(closeError)}`)

      // At the moment close() resolves, no tracked process may still be
      // LIVE — a single live tracked PID here is proof that close()
      // returned while the tree was still running. Zombies are terminated
      // (the kill has landed) and may await reaping; only live processes
      // violate the contract.
      const stillLive = tracked.filter((pid) => processState(pid) === "live")
      assert.deepEqual(
        stillLive,
        [],
        `close() returned while these tracked processes were still alive: ${stillLive.join(",")}`,
      )

      // Reaping is the OS's job, so allow a bounded wait and distinguish
      // zombies (terminated, awaiting reap) from live processes (a genuine
      // orphan: the contract violation).
      const deadline = Date.now() + 5_000
      let live: number[] = []
      for (;;) {
        live = tracked.filter((pid) => processState(pid) === "live")
        if (live.length === 0 || Date.now() > deadline) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.deepEqual(
        live,
        [],
        `live processes survived the timeout (${live.join(",")}) — process-tree cancellation contract violated`,
      )
      assert.deepEqual(
        pgrep(["-g", String(agentPid)]).filter((pid) => processState(Number(pid)) === "live"),
        [],
        `process group ${agentPid} still contains live members`,
      )

      // The repo must be usable afterwards.
      git(dir, ["config", "--unset", "filter.sleepy.clean"])
      const clean = new SnapClient({ bin })
      try {
        const snap = await clean.create(dir, "after-filter-cleanup")
        assert.ok(snap.id.length > 0)
      } finally {
        await clean.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

for (const operation of ["create", "restorePlan"] as const) {
  test(
    `abort mid-git ${operation} removes its scratch directory, kills its git tree, and lands no ref`,
    { skip: bin === undefined ? "AGENT_SNAP_BIN not set" : process.platform === "win32" ? "Windows teardown is taskkill /F, which runs no cleanup" : false },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "agent-snap-abort-"))
      const scratch = mkdtempSync(join(tmpdir(), "agent-snap-abort-scratch-"))
      const started = join(mkdtempSync(join(tmpdir(), "agent-snap-abort-signal-")), "started")
      let client: SnapClient | undefined
      try {
        git(dir, ["init", "-b", "main"])
        writeFileSync(join(dir, "slow.txt"), "one\n")
        git(dir, ["add", "slow.txt"])
        git(dir, ["commit", "-m", "initial"])
        const seeder = new SnapClient({ bin })
        const seed = await seeder.create(dir, "seed").finally(() => seeder.close())
        git(dir, ["config", "filter.sleepy.clean", `touch "${started}"; sleep 37; cat`])
        writeFileSync(join(dir, ".gitattributes"), "*.txt filter=sleepy\n")
        writeFileSync(join(dir, "slow.txt"), "two\n")
        const refsBefore = git(dir, ["for-each-ref", "refs/agent-snapshots/"])

        client = new SnapClient({ bin, env: { TMPDIR: scratch } })
        const controller = new AbortController()
        const pending =
          operation === "create"
            ? client.create(dir, "aborted", controller.signal)
            : client.restorePlan(dir, seed.id, undefined, controller.signal)
        const deadline = Date.now() + 10_000
        while (!existsSync(started)) {
          if (Date.now() > deadline) throw new Error("the sleepy filter never started")
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        const agentPid = client.pid
        assert.ok(agentPid !== undefined, "client pid must be known while the request is in flight")
        const tracked = pgrep(["-g", String(agentPid)]).map(Number)
        assert.ok(
          tracked.some((pid) => commandOf(pid).includes("sleep 37")),
          `expected the sleepy filter in process group ${agentPid}`,
        )
        assert.equal(readdirSync(scratch).filter((name) => name.startsWith("agent-snap-index-")).length, 1)

        controller.abort()
        await assert.rejects(() => pending, { name: "AbortError" })
        const refsAtCancel = git(dir, ["for-each-ref", "refs/agent-snapshots/"])
        await client.close()

        assert.deepEqual(readdirSync(scratch), [], "the aborted request left its scratch directory behind")
        assert.deepEqual(
          tracked.filter((pid) => processState(pid) === "live"),
          [],
          "a git child outlived the aborted request",
        )
        assert.equal(refsAtCancel, refsBefore, "the aborted request landed a snapshot ref")
        assert.equal(git(dir, ["for-each-ref", "refs/agent-snapshots/"]), refsBefore, "a snapshot ref appeared after the cancel was reported")
      } finally {
        await client?.close().catch(() => {})
        rmSync(dir, { recursive: true, force: true })
        rmSync(scratch, { recursive: true, force: true })
        rmSync(join(started, ".."), { recursive: true, force: true })
      }
    },
  )
}

const restoreSkip = bin === undefined ? "AGENT_SNAP_BIN not set" : process.platform === "win32" ? "restore is refused on Windows" : false
const restoreHost = fileURLToPath(new URL("./fixtures/restore-host.mjs", import.meta.url))
const pastTheKill = KILL_GRACE_MS + 500

type FilterKind = "clean" | "smudge"

interface RestoreScenario {
  dir: string
  ownBin: string
  client: SnapClient
  values: RestoreConfirmation
  arm(kind: FilterKind): void
  release(kind: FilterKind): void
  entered(kind: FilterKind): Promise<void>
  restored(): boolean
  lockLine(): string
  corePid(): number | undefined
}

async function until(condition: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function withRestoreScenario(body: (scenario: RestoreScenario) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-snap-restore-")))
  const dir = join(root, "repo")
  const hold = join(root, "hold")
  const ownBin = join(root, "agent-snap")
  const filter = join(root, "filter.sh")
  mkdirSync(dir)
  mkdirSync(hold)
  symlinkSync(bin as string, ownBin)
  writeFileSync(
    filter,
    `if [ -e "$1/arm-$2" ]; then\n  : > "$1/entered-$2"\n  while [ ! -e "$1/release-$2" ]; do sleep 0.05; done\nfi\nexec cat\n`,
  )
  const client = new SnapClient({ bin: ownBin })
  const kinds: FilterKind[] = ["clean", "smudge"]
  try {
    git(dir, ["init", "-b", "main"])
    for (const kind of kinds) git(dir, ["config", `filter.hold.${kind}`, `sh '${filter}' '${hold}' ${kind}`])
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=hold\n")
    writeFileSync(join(dir, "a.txt"), "one\n")
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-m", "initial"])
    const snapshot = await client.create(dir, "state one")
    writeFileSync(join(dir, "a.txt"), "two\n")
    writeFileSync(join(dir, "b.txt"), "extra\n")
    const plan = await client.restorePlan(dir, snapshot.id)
    assert.equal(plan.applicable, true)
    assert.deepEqual(plan.entries.map((entry) => `${entry.action} ${entry.path}`), ["modify a.txt", "delete b.txt"])
    const backup = await client.create(dir, "restore backup", undefined, { source: "restore-backup", host: "test" })
    assert.equal((await client.get(dir, backup.id)).tree, plan.current_tree)
    const lock = join(dir, git(dir, ["rev-parse", "--git-path", "agent-snap-restore.lock"]))
    await body({
      dir,
      ownBin,
      client,
      values: { cwd: dir, snapshot: snapshot.id, currentTree: plan.current_tree, resultTree: plan.result_tree as string, backup: backup.id },
      arm: (kind) => writeFileSync(join(hold, `arm-${kind}`), ""),
      release: (kind) => writeFileSync(join(hold, `release-${kind}`), ""),
      entered: (kind) => until(() => existsSync(join(hold, `entered-${kind}`)), `the ${kind} filter is held`),
      // Git unlinks a.txt before it writes it again, so a held write can leave it missing.
      restored: () => existsSync(join(dir, "a.txt")) && readFileSync(join(dir, "a.txt"), "utf8") === "one\n" && !existsSync(join(dir, "b.txt")),
      lockLine: () => (existsSync(lock) ? readFileSync(lock, "utf8") : ""),
      corePid: () => {
        for (const pid of pgrep(["-f", `${ownBin} serve --restore`]).map(Number)) {
          if (processState(pid) === "live" && commandOf(pid).startsWith(ownBin)) return pid
        }
        return undefined
      },
    })
  } finally {
    for (const kind of kinds) writeFileSync(join(hold, `release-${kind}`), "")
    await client.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
}

test("restore applies a confirmed plan through serve --restore, and a repeat is already_applied", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    const result = await s.client.restore(mintRestoreConfirmation(s.values))
    assert.equal(result.outcome, "applied")
    assert.deepEqual([result.snapshot.id, result.backup.id], [s.values.snapshot, s.values.backup])
    assert.deepEqual([result.current_tree, result.result_tree, result.after_tree], [s.values.currentTree, s.values.resultTree, s.values.resultTree])
    assert.deepEqual(result.totals, { planned: 2, at_target: 2, at_current: 0, at_neither: 0, unplanned: 0 })
    assert.deepEqual(result.at_target, ["a.txt", "b.txt"])
    assert.ok(s.restored())
    assert.equal(s.lockLine(), "", "a free lock leaves an empty file")
    assert.equal(s.corePid(), undefined, "the one-shot process must be gone")

    const repeat = await s.client.restore(mintRestoreConfirmation(s.values))
    assert.equal(repeat.outcome, "already_applied")
    assert.equal(repeat.totals.planned, 0)

    await assert.rejects(s.client.restore({ ...s.values }), TypeError)
    assert.equal((await s.client.ping()).status, "ok", "the shared transport still answers")
  })
})

test("a refusal from the core rejects with its wire code and leaves the working tree alone", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    writeFileSync(join(s.dir, "a.txt"), "three\n")
    await assert.rejects(s.client.restore(mintRestoreConfirmation(s.values)), (error) => {
      assert.ok(error instanceof SnapRpcError)
      assert.deepEqual([error.code, error.message], [-32002, "working tree changed since the plan"])
      return true
    })
    assert.equal(readFileSync(join(s.dir, "a.txt"), "utf8"), "three\n")
    assert.ok(existsSync(join(s.dir, "b.txt")))
  })
})

test("abort before the write reaches the core as a cancel, and nothing is written", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("clean")
    const controller = new AbortController()
    const restore = s.client.restore(mintRestoreConfirmation(s.values), { signal: controller.signal })
    await s.entered("clean")
    controller.abort()
    await assert.rejects(restore, (error) => {
      assert.equal((error as Error).name, "AbortError")
      assert.match((error as Error).message, /nothing was written/)
      return true
    })
    assert.equal(readFileSync(join(s.dir, "a.txt"), "utf8"), "two\n")
    assert.ok(existsSync(join(s.dir, "b.txt")))
    assert.equal(s.lockLine(), "")
  })
})

test("abort during the write waits for the write and returns its real outcome", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("smudge")
    const controller = new AbortController()
    let settled = false
    const restore = s.client.restore(mintRestoreConfirmation(s.values), { signal: controller.signal }).finally(() => {
      settled = true
    })
    await s.entered("smudge")
    controller.abort()
    await pause(pastTheKill)
    assert.equal(settled, false, "the client must not settle while the write runs")
    assert.ok(s.corePid() !== undefined, "no SIGKILL may reach the core")
    s.release("smudge")
    assert.equal((await restore).outcome, "applied")
    assert.ok(s.restored())
  })
})

function startHost(s: RestoreScenario) {
  return spawn(process.execPath, [restoreHost, JSON.stringify({ bin: s.ownBin, confirmation: s.values })], { stdio: "ignore" })
}

test("host exit before the write writes nothing", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("clean")
    const host = startHost(s)
    await s.entered("clean")
    assert.match(s.lockLine(), /^core [1-9][0-9]*\n$/)
    host.kill("SIGKILL")
    await until(() => s.corePid() === undefined, "the core exits after its host")
    assert.equal(s.lockLine(), "", "the core ended the lock itself")
    assert.equal(readFileSync(join(s.dir, "a.txt"), "utf8"), "two\n")
    assert.ok(existsSync(join(s.dir, "b.txt")))
  })
})

test("host exit during the write", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("smudge")
    const host = startHost(s)
    await s.entered("smudge")
    host.kill("SIGKILL")
    await pause(pastTheKill)
    assert.ok(s.corePid() !== undefined, "no SIGKILL may reach the core")
    assert.match(s.lockLine(), /^write [1-9][0-9]*\n$/)
    s.release("smudge")
    await until(() => s.corePid() === undefined, "the core finishes after the write")
    assert.ok(s.restored(), "the write must finish")
    assert.equal(s.lockLine(), "", "the core ran to its end and ended the lock")
  })
})

test("stdin end during the write", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("smudge")
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_SNAP_GUARDIAN: "restore" }
    if (process.versions.bun !== undefined) env.BUN_BE_BUN = "1"
    const guardian = spawn(process.execPath, ["--eval", GUARDIAN_SCRIPT, s.ownBin, "serve", "--restore"], {
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
      env,
      detached: true,
    })
    let output = ""
    guardian.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk
    })
    const exited = new Promise<number | null>((resolve) => guardian.on("close", (code) => resolve(code)))
    const params = { cwd: s.values.cwd, snapshot: s.values.snapshot, current_tree: s.values.currentTree, result_tree: s.values.resultTree, backup: s.values.backup }
    guardian.stdin.write(JSON.stringify({ id: 1, method: "snapshot.restore", params }) + "\n")
    await s.entered("smudge")
    guardian.stdin.end()
    await pause(pastTheKill)
    assert.ok(s.corePid() !== undefined, "no SIGKILL may reach the core")
    assert.equal(output, "", "the core answers only after the write")
    s.release("smudge")
    assert.equal(await exited, 0)
    const response = JSON.parse(output) as { id: number; result: SnapRestoreResult }
    assert.equal(response.result.outcome, "applied")
    assert.ok(s.restored(), "the write must finish")
  })
})

test("core death during the write", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("smudge")
    const restore = s.client.restore(mintRestoreConfirmation(s.values))
    await s.entered("smudge")
    const core = s.corePid()
    assert.ok(core !== undefined)
    const writeGroup = Number(/^write ([1-9][0-9]*)\n$/.exec(s.lockLine())?.[1])
    process.kill(core, "SIGKILL")
    await assert.rejects(restore, (error) => {
      assert.ok(error instanceof SnapRestoreOutcomeUnknownError)
      assert.ok(error.message.includes(s.values.backup))
      assert.match(error.message, /write may still be running/)
      return true
    })
    assert.ok(pgrep(["-g", String(writeGroup)]).length > 0, "the write outlives the core")
    assert.equal(s.restored(), false)
    s.release("smudge")
    await until(() => s.restored(), "the orphaned write finishes")
    await until(() => pgrep(["-g", String(writeGroup)]).length === 0, "the write's group ends")
  })
})

test("close during a hung write rejects after GUARDIAN_WAIT_MS", { skip: restoreSkip }, async () => {
  await withRestoreScenario(async (s) => {
    s.arm("smudge")
    const restore = s.client.restore(mintRestoreConfirmation(s.values))
    await s.entered("smudge")
    const started = Date.now()
    await assert.rejects(s.client.close(), (error) => {
      const message = (error as Error).message
      assert.match(message, /still running/)
      assert.ok(message.includes(JSON.stringify(s.dir)), "the error names the restore's cwd")
      assert.ok(message.includes("agent-snap-restore.lock") && message.includes("pgrep -l -g <pgid>") && message.includes("kill -TERM -<pgid>"))
      assert.doesNotMatch(message, /(-g|-TERM -)[0-9]/, "the error names no process group")
      return true
    })
    assert.ok(Date.now() - started >= GUARDIAN_WAIT_MS)
    const writeGroup = Number(/^write ([1-9][0-9]*)\n$/.exec(s.lockLine())?.[1])
    assert.ok(pgrep(["-g", String(writeGroup)]).length > 0, "close() must not stop the write's group")
    s.release("smudge")
    assert.equal((await restore).outcome, "applied")
    await s.client.close()
  })
})

test("confirmRestore and SnapClient.restore work end-to-end for whole-tree and path-scoped restores", { skip: restoreSkip }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-snap-confirm-it-")))
  const dir = join(root, "repo")
  mkdirSync(dir)
  const client = new SnapClient({ bin })
  try {
    git(dir, ["init", "-b", "main"])
    writeFileSync(join(dir, "a.txt"), "v1-a\n")
    writeFileSync(join(dir, "b.txt"), "v1-b\n")
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-m", "initial"])
    const baseline = await client.create(dir, "baseline state")

    writeFileSync(join(dir, "a.txt"), "v2-a\n")
    writeFileSync(join(dir, "b.txt"), "v2-b\n")
    writeFileSync(join(dir, "extra.txt"), "untracked\n")

    let scopedPrompt = ""
    const scoped = await confirmRestore(
      client,
      { cwd: dir, snapshot: baseline.id, scope: { paths: ["a.txt"] }, host: "test" },
      (prompt) => {
        scopedPrompt = prompt
        const match = /^Code: ([0-9a-f]{6})$/m.exec(prompt)
        assert.ok(match !== null)
        return match[1]!
      },
    )
    assert.equal(scoped.status, "confirmed")
    assert.deepEqual(scoped.confirmation.paths, ["a.txt"])
    assert.equal(scoped.backup.source, "restore-backup")
    assert.equal(scoped.backup.host, "test")
    assert.ok(scopedPrompt.includes(baseline.id))
    assert.ok(scopedPrompt.includes("baseline state"))
    assert.ok(scopedPrompt.includes(scoped.backup.id))
    assert.ok(scopedPrompt.includes(`agent-snap restore-plan ${baseline.id} --path a.txt`))
    assert.ok(scopedPrompt.includes(`agent-snap diff ${scoped.backup.id} ${baseline.id}`))

    const scopedResult = await client.restore(scoped.confirmation)
    assert.equal(scopedResult.outcome, "applied")
    assert.deepEqual(scopedResult.paths, ["a.txt"])
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "v1-a\n")
    assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "v2-b\n")
    assert.equal(readFileSync(join(dir, "extra.txt"), "utf8"), "untracked\n")
    assert.equal((await client.get(dir, scoped.backup.id)).id, scoped.backup.id)
    await assert.rejects(client.restore(scoped.confirmation), TypeError)

    const listCountBeforeBlocked = (await client.list(dir, 100)).length
    let blockedAsked = false
    const blocked = await confirmRestore(
      client,
      { cwd: dir, snapshot: baseline.id, scope: { paths: ["does-not-exist.txt"] }, host: "test" },
      () => {
        blockedAsked = true
        return "000000"
      },
    )
    assert.equal(blocked.status, "blocked")
    assert.deepEqual(blocked.plan.unmatched, ["does-not-exist.txt"])
    assert.equal(blockedAsked, false)
    assert.equal((await client.list(dir, 100)).length, listCountBeforeBlocked)

    const whole = await confirmRestore(
      client,
      { cwd: dir, snapshot: baseline.id, scope: { all: true }, host: "test" },
      (prompt) => {
        const match = /^Code: ([0-9a-f]{6})$/m.exec(prompt)
        assert.ok(match !== null)
        return match[1]!
      },
    )
    assert.equal(whole.status, "confirmed")
    assert.equal("paths" in whole.confirmation, false)
    const wholeResult = await client.restore(whole.confirmation)
    assert.equal(wholeResult.outcome, "applied")
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "v1-a\n")
    assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "v1-b\n")
    assert.equal(existsSync(join(dir, "extra.txt")), false)
    assert.equal((await client.get(dir, whole.backup.id)).id, whole.backup.id)
    await assert.rejects(client.restore(whole.confirmation), TypeError)
    await assert.rejects(client.restore({ ...whole.confirmation }), TypeError)

    const lockPath = join(dir, git(dir, ["rev-parse", "--git-path", "agent-snap-restore.lock"]))
    rmSync(lockPath, { force: true })
    symlinkSync(join(root, "nowhere"), lockPath)
    const listCountBeforeUnsupported = (await client.list(dir, 100)).length
    let unsupportedAsked = false
    const unsupported = await confirmRestore(
      client,
      { cwd: dir, snapshot: baseline.id, scope: { all: true }, host: "test" },
      () => {
        unsupportedAsked = true
        return "000000"
      },
    )
    assert.equal(unsupported.status, "unsupported")
    assert.ok(unsupported.reason.length > 0)
    assert.equal(unsupportedAsked, false)
    assert.equal((await client.list(dir, 100)).length, listCountBeforeUnsupported)
  } finally {
    await client.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})
