import { appendFileSync, readFileSync } from "node:fs"

const configPath = process.env.FAKE_CONFIRM_CONFIG
const logPath = process.env.FAKE_CONFIRM_LOG
const config = configPath ? JSON.parse(readFileSync(configPath, "utf8")) : {}
const args = process.argv.slice(2)
const isRestoreEntry = args.includes("--restore")

function record(entry) {
  if (logPath) appendFileSync(logPath, JSON.stringify({ entry: isRestoreEntry ? "restore" : "serve", ...entry }) + "\n")
}

record({ event: "argv", args })

if (isRestoreEntry && config.restorePingMode === "old") {
  process.stderr.write("usage: agent-snap serve\n")
  process.exit(2)
}

function respond(id, result, error) {
  const payload = error !== undefined ? { id, error } : { id, result }
  process.stdout.write(JSON.stringify(payload) + "\n")
}

function totalsFor(entries, extraBlocked = 0) {
  const totals = {
    entries: entries.length,
    create: 0,
    modify: 0,
    type_change: 0,
    delete: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    blocked: extraBlocked,
  }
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
  const totals = totalsFor(entries)
  const blockers = config.blockers ?? []
  const unmatched = config.unmatched ?? []
  const applicable = blockers.length === 0 && unmatched.length === 0 && totals.blocked === 0
  const plan = {
    snapshot: {
      id: config.snapshot.id,
      commit: config.snapshot.commit,
      tree: config.snapshot.tree,
    },
    current_tree: config.currentTree,
    applicable,
    blockers,
    unmatched,
    offset,
    totals,
    entries: slice,
  }
  if (params.paths !== undefined) plan.paths = params.paths
  if (applicable) plan.result_tree = config.resultTree ?? config.snapshot.tree
  if (offset + slice.length < entries.length) plan.next_offset = offset + slice.length
  return plan
}

let stdinEnded = false
let inFlight = 0

function maybeExit() {
  if (isRestoreEntry && stdinEnded && inFlight === 0 && config.restorePingMode !== "hold") {
    process.exit(0)
  }
}

process.on("SIGTERM", () => {
  record({ event: "sigterm" })
  process.exit(0)
})

function handleRestoreEntry(req) {
  if (req.method === "ping") {
    if (config.restorePingMode === "hold") return
    const delayMs = config.pingDelayMs ?? 0
    inFlight += 1
    setTimeout(() => {
      if (config.restorePingMode === "no-field") {
        respond(req.id, { status: "ok", version: "0.1.0" })
      } else {
        const restore = config.restorePingReason ?? "supported"
        respond(req.id, { status: "ok", version: "0.1.0", restore })
      }
      inFlight -= 1
      maybeExit()
    }, delayMs)
    return
  }
  if (req.method === "snapshot.restore") {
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
        at_target: ["a.txt"],
        at_current: [],
        at_neither: [],
        unplanned: [],
      },
    }
    const line = JSON.stringify({ id: req.id, ...reply })
    process.stdout.write(line + "\n", () => process.exit(0))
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
  if (req.method === "snapshot.restore_plan") {
    const delayMs = config.planDelayMs ?? 0
    setTimeout(() => {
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
        created_at: config.backupCreatedAt ?? "2026-01-02T00:00:00Z",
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
          created_at: config.backupCreatedAt ?? "2026-01-02T00:00:00Z",
          source: "restore-backup",
          host: config.expectedHost,
          tree: config.backupTree ?? config.currentTree,
          changed_files: [],
        })
        return
      }
      respond(req.id, undefined, { code: -32001, message: `snapshot not found: ${params.id}` })
    }, delayMs)
    return
  }
  respond(req.id, undefined, { code: -32601, message: "method not found" })
}

let unread = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  unread += chunk
  for (let end = unread.indexOf("\n"); end !== -1; end = unread.indexOf("\n")) {
    const line = unread.slice(0, end).trim()
    unread = unread.slice(end + 1)
    if (line.length === 0) continue
    const req = JSON.parse(line)
    record({ event: "request", method: req.method, params: req.params ?? null })
    if (isRestoreEntry) handleRestoreEntry(req)
    else handleServe(req)
  }
})
process.stdin.on("end", () => {
  stdinEnded = true
  record({ event: "stdin-end" })
  maybeExit()
})
if (!isRestoreEntry || config.restorePingMode === "hold") {
  setInterval(() => {}, 10_000)
}
