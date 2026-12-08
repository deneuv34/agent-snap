import { GROUP_WAIT_MS, KILL_GRACE_MS } from "./teardown.js"

/**
 * The guardian supervisor (POSIX only).
 *
 * The client never signals a bare process group: it spawns this small
 * detached supervisor as the session and process-group leader, and the
 * guardian spawns agent-snap under it, so the whole tree (git, filters, …)
 * lives in the guardian's group. The guardian owns the group identity for
 * its entire lifetime:
 *
 *  - it ignores SIGTERM, so it is still alive while any delayed cleanup
 *    signal may need to be issued — the PGID cannot be recycled while a
 *    member (the guardian) provably exists;
 *  - it issues every group signal itself (SIGTERM now, SIGKILL after the
 *    grace period), and a signal executed by a member of the group can
 *    never hit a recycled PGID;
 *  - after it exits, the client only *observes* the group (kill(-pgid, 0)
 *    until ESRCH) — never signals — and fails closed if members remain.
 *
 * fd 3: control commands from the client ("shutdown", and "cancel" in
 * restore mode).
 * fd 4: reports to the client ("child-exit …", "spawn-error …").
 * stdout/stdin: transparent passthrough to/from agent-snap.
 *
 * Restore mode (AGENT_SNAP_GUARDIAN=restore) must never tear a running
 * write. "cancel" sends one group SIGTERM, which the core discards once the
 * write has started. The end of standard input and a closed control channel
 * signal nothing, so a host that dies leaves the write alone. Only
 * "shutdown" tears the group down, and the client sends it only before it
 * sends the restore request.
 */
export const GUARDIAN_SCRIPT = `
process.on("SIGTERM", function () {})
process.on("SIGINT", function () {})
var cp = require("node:child_process")
var fs = require("node:fs")
var readline = require("node:readline")
var restoreMode = process.env.AGENT_SNAP_GUARDIAN === "restore"
var shuttingDown = false
function others() {
  try {
    return cp
      .execFileSync("pgrep", ["-g", String(process.pid)], { encoding: "utf8" })
      .trim()
      .split("\\n")
      .filter(function (line) {
        return line.length > 0 && Number(line) !== process.pid
      }).length
  } catch (e) {
    // pgrep exits 1 when no process matches: it never lists itself, and
    // macOS does not list its caller either, so "no match" means no OTHER
    // members remain. Anything else (usage error, missing pgrep) stays
    // conservative (-1) and the grace-period SIGKILL settles teardown.
    return e && e.status === 1 ? 0 : -1
  }
}
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  try { process.kill(-process.pid, "SIGTERM") } catch (e) {}
  var poll = setInterval(function () {
    if (others() === 0) {
      clearInterval(poll)
      process.exit(0)
    }
  }, 100)
  setTimeout(function () {
    clearInterval(poll)
    try { process.kill(-process.pid, "SIGKILL") } catch (e) {}
    process.exit(0)
  }, ${KILL_GRACE_MS})
}
function leaveWhenAlone() {
  var started = Date.now()
  function check() {
    if (shuttingDown) return true
    if (others() !== 0 && Date.now() - started < ${GROUP_WAIT_MS}) return false
    setTimeout(function () { process.exit(0) }, 1000)
    process.stdout.write("", function () { process.exit(0) })
    return true
  }
  if (check()) return
  var poll = setInterval(function () {
    if (check()) clearInterval(poll)
  }, 100)
}
var child = null
delete process.env.AGENT_SNAP_GUARDIAN
delete process.env.BUN_BE_BUN
try {
  child = cp.spawn(process.argv[1], process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"], env: process.env })
} catch (e) {
  try { fs.writeSync(4, "spawn-error " + (e && e.message ? e.message : "unknown") + "\\n") } catch (e2) {}
  process.exit(1)
}
child.on("error", function (e) {
  try { fs.writeSync(4, "spawn-error " + (e && e.message ? e.message : "unknown") + "\\n") } catch (e2) {}
  process.exit(1)
})
child.on("exit", function (code, signal) {
  try { fs.writeSync(4, "child-exit " + (code === null ? "null" : String(code)) + " " + (signal || "none") + "\\n") } catch (e) {}
})
process.stdin.on("error", function () {})
process.stdin.pipe(child.stdin)
child.stdin.on("error", function () {})
child.stdout.pipe(process.stdout)
if (restoreMode) {
  // A host that is gone must not leave the core blocked on its answer.
  process.stdout.on("error", function () {
    child.stdout.unpipe(process.stdout)
    child.stdout.resume()
  })
  child.on("close", leaveWhenAlone)
} else {
  process.stdin.on("end", function () { shutdown() })
}
// On Node the control channel must be read via net.Socket, never
// fs.createReadStream: a raw-fd read is serviced by libuv's threadpool and
// blocks forever once the client stops writing, which deadlocks
// process.exit() in uv__threadpool_cleanup (the supervisor would never die).
// Bun's net.Socket never reads an inherited fd, so Bun reads the raw fd,
// which does not block its exit.
var control = process.versions.bun === undefined
  ? new (require("node:net").Socket)({ fd: 3 })
  : fs.createReadStream(null, { fd: 3 })
if (restoreMode) control.on("error", function () {})
readline.createInterface({ input: control, terminal: false }).on("line", function (line) {
  if (line === "shutdown") shutdown()
  if (restoreMode && line === "cancel") {
    try { process.kill(-process.pid, "SIGTERM") } catch (e) {}
  }
})
`
