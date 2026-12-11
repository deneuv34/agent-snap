import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { extractZip, packageRelease, verifyVersions } from "./package-release.js"

const bin = process.env.AGENT_SNAP_BIN?.trim()

function fail(message: string): never {
  console.error(`pack-check: FAIL: ${message}`)
  process.exit(1)
}

function run(command: string, args: string[], cwd?: string): string {
  try {
    return execFileSync(command, args, { cwd, encoding: "utf8" })
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? String(err)
    fail(`${command} ${args.join(" ")} failed: ${stderr}`)
  }
}

function documentedFiles(root: string): string[] {
  const packageReadmes = readdirSync(join(root, "packages"))
    .map((dir) => join("packages", dir, "README.md"))
    .filter((file) => existsSync(join(root, file)))
  return ["README.md", join("docs", "NAMESPACE.md"), ...packageReadmes]
}

const productCommands = ["agent-snap", "blink"]
const shellLanguages = new Set(["sh", "bash", "shell", "zsh", "console"])

type Block = { language: string; lines: string[] }

function fencedBlocks(markdown: string): Block[] {
  return [...markdown.matchAll(/^```([^\n]*)\n([\s\S]*?)^```/gm)].map((match) => {
    const language = match[1].trim().split(/\s+/)[0].toLowerCase()
    const lines = match[2]
      .split("\n")
      .filter((line) => !/^\s*(?:#|\/\/)/.test(line))
      .map((line) => line.replace(/(?:^|\s)(?:#|\/\/).*$/, ""))
    return { language, lines }
  })
}

function commandsIn(block: Block): Array<{ command: string; argument?: string }> {
  if (!shellLanguages.has(block.language)) return []
  const lines = block.language === "console"
    ? block.lines.filter((line) => /^\s*\$ /.test(line)).map((line) => line.replace(/^\s*\$ /, ""))
    : block.lines
  return lines.flatMap((line) =>
    line.split(/&&|\|\||[;|(`]/).flatMap((segment) => {
      const words = segment.trim().split(/\s+/).filter((word) => word !== "")
      while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift()
      return words.length > 0 ? [{ command: words[0], argument: words[1] }] : []
    }),
  )
}

function globMatches(glob: string, name: string): boolean {
  const pattern = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${pattern}$`).test(name)
}

function checkDocumentedNames(root: string, packed: Array<{ name: string; file: string }>, usage: string): void {
  const modulePath = readFileSync(join(root, "go.mod"), "utf8").match(/^module (\S+)$/m)?.[1]
  if (!modulePath) fail("go.mod names no module")
  const packageNames = new Set(packed.map((p) => p.name))
  const executables = new Map<string, Set<string>>()
  for (const [, executable, subcommand] of usage.matchAll(new RegExp(`^\\s+(${productCommands.join("|")}) ([a-z][a-z-]*)`, "gm"))) {
    executables.set(executable, (executables.get(executable) ?? new Set()).add(subcommand))
  }
  const blinkShips = executables.has("blink") || [...packageNames].some((name) => name.startsWith("@blink/"))
  const problems: string[] = []
  let packagesSeen = 0
  let commandsSeen = 0
  for (const file of documentedFiles(root)) {
    for (const block of fencedBlocks(readFileSync(join(root, file), "utf8"))) {
      const code = block.lines.join("\n")
      for (const [name] of code.matchAll(/@(?:agent-snap|blink)\/[a-z0-9-]+(?:\.[a-z0-9-]+)*/g)) {
        packagesSeen++
        if (!packageNames.has(name)) problems.push(`${file} names ${name}, which is not a packed package`)
      }
      for (const { command, argument } of commandsIn(block)) {
        if (!productCommands.includes(command)) continue
        commandsSeen++
        const subcommands = executables.get(command)
        if (!subcommands) problems.push(`${file} runs ${command}, but no shipped executable is called that (docs/NAMESPACE.md)`)
        else if (argument && !argument.startsWith("-") && !subcommands.has(argument)) {
          problems.push(`${file} runs ${command} ${argument}, which the binary does not list`)
        }
      }
      for (const [tarball] of code.matchAll(/[\w*.-]+\.tgz/g)) {
        if (!packed.some((p) => globMatches(tarball, p.file))) problems.push(`${file} names ${tarball}, which no packed tarball matches`)
      }
      for (const [, dir] of code.matchAll(new RegExp(`(?:\\.|${modulePath.replace(/\./g, "\\.")})/cmd/([a-z0-9-]+)`, "g"))) {
        if (!existsSync(join(root, "cmd", dir))) problems.push(`${file} names cmd/${dir}, which does not exist`)
      }
      for (const path of code.split(/[\s"'`()=,;[\]{}]+/).filter((word) => word.includes("/"))) {
        if (!blinkShips && path.split(/[/\\]/).some((part) => /^blink(?:[-.]|$)/.test(part))) {
          problems.push(`${file} names the path ${path}, but nothing shipped is called blink (docs/NAMESPACE.md)`)
        }
      }
    }
  }
  if (packagesSeen === 0 || commandsSeen === 0) {
    fail(`documented code blocks named ${packagesSeen} packages and ${commandsSeen} agent-snap commands; the scan found nothing to check`)
  }
  if (problems.length > 0) fail(`documented names that do not ship:\n${problems.join("\n")}`)
  console.log(`pack-check: documented names OK (${packagesSeen} package and ${commandsSeen} command mentions)`)
}

function verifyMarketplaceManifests(root: string): void {
  for (const rel of [join(".antigravity-plugin", "marketplace.json"), join(".claude-plugin", "marketplace.json")]) {
    const full = join(root, rel)
    if (!existsSync(full)) fail(`missing marketplace manifest: ${rel}`)
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(full, "utf8"))
    } catch (err) {
      fail(`${rel} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      fail(`${rel} must be a JSON object`)
    }
    const obj = parsed as { name?: unknown; plugins?: unknown }
    if (obj.name !== "agent-snap") {
      fail(`${rel} must have name === "agent-snap", got ${JSON.stringify(obj.name)}`)
    }
    const hasAgentSnap =
      Array.isArray(obj.plugins) &&
      obj.plugins.some(
        (entry) =>
          entry === "agent-snap" ||
          (typeof entry === "object" && entry !== null && !Array.isArray(entry) && (entry as { name?: unknown }).name === "agent-snap"),
      )
    if (!hasAgentSnap) {
      fail(`${rel} plugins array must contain "agent-snap"`)
    }
  }
}

function verifyAgyBundle(bundleRoot: string, binPath: string, label: string): void {
  const pkg = JSON.parse(readFileSync(join(bundleRoot, "package.json"), "utf8")) as { dependencies?: object }
  if (pkg.dependencies !== undefined) fail(`${label} declares runtime dependencies: ${JSON.stringify(pkg.dependencies)}`)
  for (const file of ["hooks.json", "mcp_config.json"]) {
    if (!readFileSync(join(bundleRoot, file), "utf8").includes("./dist/main.js")) {
      fail(`${label} ${file} does not run ./dist/main.js`)
    }
  }
  const repo = mkdtempSync(join(tmpdir(), "pack-check-agy-repo-"))
  try {
    const agyGit = (args: string[]) => run("git", ["-c", "user.name=Pack Check", "-c", "user.email=t@e.c", ...args], repo)
    agyGit(["init", "-b", "main"])
    writeFileSync(join(repo, "file.txt"), "initial\n")
    agyGit(["add", "file.txt"])
    agyGit(["commit", "-m", "initial"])
    const hookRes = spawnSync("node", [join(bundleRoot, "dist", "main.js"), "hook"], {
      cwd: bundleRoot,
      encoding: "utf8",
      input: JSON.stringify({ conversationId: "pack-check", hookEventName: "SessionStart", cwd: repo, workspacePaths: [repo] }),
      env: { ...process.env, AGENT_SNAP_BIN: binPath },
    })
    if (hookRes.status !== 0 || hookRes.stdout !== "{}\n" || !hookRes.stderr.includes("session-start snapshot")) {
      fail(`${label} hook did not snapshot: status=${hookRes.status} stdout=${hookRes.stdout} stderr=${hookRes.stderr}`)
    }
    const listOut = JSON.parse(run(binPath, ["list", "--cwd", repo])) as {
      snapshots: Array<{ reason: string; source?: string; host?: string }>
    }
    if (JSON.stringify(listOut.snapshots.map(({ reason, source, host }) => [reason, source, host])) !== JSON.stringify([["session-start", "session-start", "agy"]])) {
      fail(`${label} hook left unexpected snapshots: ${JSON.stringify(listOut)}`)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

function main(): void {
  if (!bin) fail("AGENT_SNAP_BIN must point at the built agent-snap binary")

  const root = process.cwd()
  verifyMarketplaceManifests(root)

  const versionReport = verifyVersions(root)
  if (versionReport.version === "" || versionReport.mismatches.length > 0) {
    const detail = versionReport.mismatches.map((m) => `  ${m.file}: ${m.actual} (expected ${versionReport.version || "<non-empty>"})`).join("\n")
    fail(`version alignment failed:\n${detail}`)
  }

  const installSh = join(root, "scripts", "install.sh")
  const installPs1 = join(root, "scripts", "install.ps1")
  if (!existsSync(installSh)) fail("missing scripts/install.sh")
  if (!existsSync(installPs1)) fail("missing scripts/install.ps1")
  if (process.platform !== "win32") {
    run("sh", ["-n", installSh], root)
  }

  const work = mkdtempSync(join(tmpdir(), "agent-snap-pack-"))
  try {
    // 1. Pack each workspace.
    const tarballs: Array<{ workspace: string; path: string }> = []
    for (const workspace of ["@agent-snap/core", "@agent-snap/pi", "@agent-snap/opencode", "@agent-snap/claude-code", "@agent-snap/agy"]) {
      const dir = join(root, "packages", workspace.slice("@agent-snap/".length))
      const output = run("bun", ["pm", "pack", "--destination", work, "--quiet"], dir)
      const path = output.trim().split("\n").pop()?.trim() ?? ""
      if (!path.endsWith(".tgz")) fail(`bun pm pack produced no tarball for ${workspace}: ${output}`)
      tarballs.push({ workspace, path })
    }

    const packed = tarballs.map(({ path }) => ({
      name: JSON.parse(run("tar", ["-xzOf", path, "package/package.json"])).name as string,
      file: basename(path),
    }))
    checkDocumentedNames(root, packed, run(bin, []))

    const expectedSkills = [
      "skills/agent-snap/SKILL.md",
      "skills/agent-snap-review/SKILL.md",
      "skills/agent-snap-restore-plan/SKILL.md",
    ]
    for (const { workspace, path } of tarballs) {
      const listing = run("tar", ["-tzf", path])
      if (workspace === "@agent-snap/opencode") {
        if (listing.includes("plugin.js") || listing.includes("plugin.d.ts")) {
          fail(`opencode tarball contains the stale plugin.ts artifact:\n${listing}`)
        }
        if (!listing.includes("package/dist/index.js")) fail("opencode tarball missing dist/index.js")
        for (const skill of expectedSkills) {
          if (!listing.includes(`package/${skill}`)) fail(`opencode tarball missing ${skill}`)
        }
      }
      if (workspace === "@agent-snap/pi") {
        if (!listing.includes("package/dist/extension.js")) fail("pi tarball missing dist/extension.js")
        if (listing.includes("orca-plugin.json")) fail("pi tarball still contains the removed orca manifest")
        for (const skill of expectedSkills) {
          if (!listing.includes(`package/${skill}`)) fail(`pi tarball missing ${skill}`)
        }
      }
      if (workspace === "@agent-snap/core") {
        if (!listing.includes("package/dist/index.js")) fail("core tarball missing dist/index.js")
      }
      if (workspace === "@agent-snap/claude-code") {
        for (const file of [".claude-plugin/plugin.json", "hooks/hooks.json", ".mcp.json", "dist/main.js", ...expectedSkills]) {
          if (!listing.includes(`package/${file}`)) fail(`claude-code tarball missing ${file}`)
        }
        if (listing.includes("package/src/")) fail(`claude-code tarball ships sources:\n${listing}`)
      }
      if (workspace === "@agent-snap/agy") {
        for (const file of ["plugin.json", "hooks.json", "mcp_config.json", "assets/logo.svg", "dist/main.js", ...expectedSkills]) {
          if (!listing.includes(`package/${file}`)) fail(`agy tarball missing ${file}`)
        }
        if (listing.includes("package/src/")) fail(`agy tarball ships sources:\n${listing}`)
      }
    }

    // 2b. Claude Code copies a plugin into its cache and installs npm
    // dependencies only from a registry lockfile, so the packed plugin must
    // run from a bare extraction with no node_modules anywhere above it.
    const claudeTarball = tarballs.find((t) => t.workspace === "@agent-snap/claude-code")?.path ?? fail("claude-code tarball missing")
    const pluginParent = join(work, "claude-plugin")
    mkdirSync(pluginParent)
    run("tar", ["-xzf", claudeTarball, "-C", pluginParent])
    const pluginRoot = join(pluginParent, "package")
    const pluginPkg = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as { dependencies?: object }
    if (pluginPkg.dependencies !== undefined) fail(`claude-code plugin declares runtime dependencies: ${JSON.stringify(pluginPkg.dependencies)}`)
    for (const file of [join("hooks", "hooks.json"), ".mcp.json"]) {
      if (!readFileSync(join(pluginRoot, file), "utf8").includes("${CLAUDE_PLUGIN_ROOT}/dist/main.js")) fail(`${file} does not run dist/main.js`)
    }
    const pluginRepo = mkdtempSync(join(tmpdir(), "pack-check-claude-repo-"))
    const pluginGit = (args: string[]) => run("git", ["-c", "user.name=Pack Check", "-c", "user.email=t@e.c", ...args], pluginRepo)
    pluginGit(["init", "-b", "main"])
    writeFileSync(join(pluginRepo, "file.txt"), "initial\n")
    pluginGit(["add", "file.txt"])
    pluginGit(["commit", "-m", "initial"])
    const hook = spawnSync("node", [join(pluginRoot, "dist", "main.js"), "hook"], {
      cwd: pluginRepo,
      encoding: "utf8",
      input: JSON.stringify({ session_id: "pack-check", hook_event_name: "SessionStart", source: "startup", cwd: pluginRepo }),
      env: { ...process.env, AGENT_SNAP_BIN: bin },
    })
    if (hook.status !== 0 || hook.stdout !== "" || !hook.stderr.includes("session-start snapshot")) {
      fail(`packed claude-code hook did not snapshot: status=${hook.status} stdout=${hook.stdout} stderr=${hook.stderr}`)
    }
    const pluginList = JSON.parse(run(bin, ["list", "--cwd", pluginRepo])) as { snapshots: Array<{ reason: string; source?: string; host?: string }> }
    if (JSON.stringify(pluginList.snapshots.map(({ reason, source, host }) => [reason, source, host])) !== JSON.stringify([["session-start", "session-start", "claude-code"]])) {
      fail(`packed claude-code hook left unexpected snapshots: ${JSON.stringify(pluginList)}`)
    }
    rmSync(pluginRepo, { recursive: true, force: true })

    // 2c. Antigravity copies a plugin into its plugin directory without running
    // npm install, so the packed @agent-snap/agy plugin must run from a bare
    // extraction with no node_modules anywhere above it.
    const agyTarball = tarballs.find((t) => t.workspace === "@agent-snap/agy")?.path ?? fail("agy tarball missing")
    const agyParent = join(work, "agy-plugin")
    mkdirSync(agyParent)
    run("tar", ["-xzf", agyTarball, "-C", agyParent])
    const agyRoot = join(agyParent, "package")
    verifyAgyBundle(agyRoot, bin, "packed agy tarball")

    const releaseOs = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux"
    const releaseArch = process.arch === "arm64" ? "arm64" : "amd64"
    const releaseExt = process.platform === "win32" ? ".exe" : ""
    const releaseBinDir = join(work, "release-bins")
    mkdirSync(releaseBinDir, { recursive: true })
    const releaseBinName = `agent-snap_${versionReport.version}_${releaseOs}_${releaseArch}${releaseExt}`
    copyFileSync(bin, join(releaseBinDir, releaseBinName))

    const releaseDir = join(work, "release")
    const releaseManifest = packageRelease({
      root,
      outDir: releaseDir,
      version: versionReport.version,
      binDir: releaseBinDir,
    })
    const releaseZip = join(releaseDir, `agent-snap-agy_${versionReport.version}.zip`)
    const releaseSums = join(releaseDir, "SHA256SUMS")
    if (!existsSync(releaseZip)) fail(`packageRelease missing zip: ${releaseZip}`)
    if (!existsSync(releaseSums)) fail(`packageRelease missing SHA256SUMS: ${releaseSums}`)
    if (!releaseManifest.binaries.includes(releaseBinName)) {
      fail(`packageRelease missing copied binary ${releaseBinName}: ${JSON.stringify(releaseManifest.binaries)}`)
    }
    const agyZipExtract = join(work, "agy-zip-extracted")
    extractZip(releaseZip, agyZipExtract)
    if (!existsSync(join(agyZipExtract, "assets", "logo.svg"))) {
      fail("extracted agy release zip missing assets/logo.svg")
    }
    verifyAgyBundle(agyZipExtract, bin, "extracted agy release zip")

    // 3. Install the tarballs plus the pi peer dependency into a clean project,
    //    with npm because that is how Pi installs packages.
    const project = join(work, "project")
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "pack-check", private: true }))
    run(
      "npm",
      ["install", "--no-audit", "--no-fund", "--prefer-online", ...tarballs.map((t) => t.path), "@earendil-works/pi-coding-agent@0.84.1"],
      project,
    )

    // 4. Run checks against the installed tarballs.
    const checkScript = `
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { SnapClient } from "@agent-snap/core"
import { discoverAndLoadExtensions, loadSkillsFromDir } from "@earendil-works/pi-coding-agent"
import * as opencodeEntry from "@agent-snap/opencode"

const require = createRequire(import.meta.url)
const bin = process.env.AGENT_SNAP_BIN

function git(dir, args) {
  return execFileSync("git", args, {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Pack Check", GIT_AUTHOR_EMAIL: "t@e.c", GIT_COMMITTER_NAME: "Pack Check", GIT_COMMITTER_EMAIL: "t@e.c" },
  }).trim()
}

const repo = mkdtempSync(join(tmpdir(), "pack-check-repo-"))
git(repo, ["init", "-b", "main"])
writeFileSync(join(repo, "file.txt"), "initial\\n")
git(repo, ["add", "file.txt"])
git(repo, ["commit", "-m", "initial"])
writeFileSync(join(repo, "file.txt"), "changed\\n")

// core tarball: real binary over JSONL
const client = SnapClient.fromEnv({ AGENT_SNAP_BIN: bin })
const snap = await client.create(repo, "pack-check")
if (!snap.changed_files?.includes("file.txt")) throw new Error("changed_files mismatch: " + JSON.stringify(snap))
const items = await client.list(repo, 10)
if (items.length !== 1) throw new Error("list mismatch")
const plan = await client.restorePlan(repo, snap.id)
if (plan.snapshot.id !== snap.id || plan.entries.length !== 0 || plan.applicable !== true) throw new Error("restore plan mismatch: " + JSON.stringify(plan))
const cliPlan = JSON.parse(execFileSync(bin, ["restore-plan", snap.id, "--cwd", repo], { encoding: "utf8" }))
if (JSON.stringify(cliPlan) !== JSON.stringify(plan)) throw new Error("restore-plan CLI differs from the client plan: " + JSON.stringify(cliPlan))
const cliRetention = JSON.parse(execFileSync(bin, ["retention-report", "--cwd", repo], { encoding: "utf8" }))
const retention = await client.retentionReport(repo)
if (retention.totals.namespaces !== 1 || retention.namespaces[0]?.snapshots !== 1 || retention.namespaces[0].current !== true) throw new Error("retention report mismatch: " + JSON.stringify(retention))
if (JSON.stringify(cliRetention) !== JSON.stringify(retention)) throw new Error("retention-report CLI differs from the client report: " + JSON.stringify(cliRetention))
await client.close()

// opencode tarball: one default export that OpenCode 1.x (server) and 2.x (setup) both load
if (Object.keys(opencodeEntry).join(",") !== "default") throw new Error("opencode entry exports: " + Object.keys(opencodeEntry).join(","))
const opencodePlugin = opencodeEntry.default
if (opencodePlugin.id !== "@agent-snap/opencode" || typeof opencodePlugin.server !== "function" || typeof opencodePlugin.setup !== "function") {
  throw new Error("opencode entry is not a 1.x and 2.x plugin: " + JSON.stringify(Object.keys(opencodePlugin)))
}
if (require.resolve("@agent-snap/opencode/server") !== require.resolve("@agent-snap/opencode")) {
  throw new Error("opencode ./server export does not name the package entry")
}
const opencodeHooks = await opencodePlugin.server({ directory: repo })
for (const tool of ["agent_snap_create", "agent_snap_list", "agent_snap_get", "agent_snap_diff"]) {
  if (!opencodeHooks.tool?.[tool]) throw new Error("opencode 1.x hooks missing tool: " + tool)
}
const ocConfig = {}
await opencodeHooks.config?.(ocConfig)
if (!Array.isArray(ocConfig.skills?.paths) || ocConfig.skills.paths.length !== 1) {
  throw new Error("opencode 1.x config hook did not register skills dir: " + JSON.stringify(ocConfig))
}
await opencodeHooks.dispose()

// pi tarball: manifest inside the packed tarball survives npm install
const piPkg = require("@agent-snap/pi/package.json")
if (JSON.stringify(piPkg.pi?.extensions) !== JSON.stringify(["dist/extension.js"])) {
  throw new Error("pi manifest lost in packing: " + JSON.stringify(piPkg.pi))
}
if (JSON.stringify(piPkg.pi?.skills) !== JSON.stringify(["skills"])) {
  throw new Error("pi skills manifest lost in packing: " + JSON.stringify(piPkg.pi))
}
const piPkgRoot = require.resolve("@agent-snap/pi/package.json").replace(/package\\.json$/, "")
const piSkills = loadSkillsFromDir({ dir: join(piPkgRoot, "skills"), source: "package" })
if (piSkills.diagnostics.length > 0 || piSkills.skills.map((s) => s.name).sort().join(",") !== "agent-snap,agent-snap-restore-plan,agent-snap-review") {
  throw new Error("pi packed skills failed to load: " + JSON.stringify(piSkills))
}

// pi tarball: official loader validates the packed entry via a configured path
const piEntry = require.resolve("@agent-snap/pi")
let result = await discoverAndLoadExtensions([piEntry], repo)
if (result.errors.length > 0) throw new Error("pi load errors: " + JSON.stringify(result.errors))
const viaConfig = result.extensions.filter((e) => e.path === piEntry)
if (viaConfig.length !== 1) throw new Error("pi extension did not load via configured path")
for (const tool of ["agent_snap_create", "agent_snap_list", "agent_snap_get", "agent_snap_diff"]) {
  if (!viaConfig[0].tools.has(tool)) throw new Error("missing tool: " + tool)
}
for (const event of ["session_start", "agent_settled", "session_shutdown"]) {
  if (!viaConfig[0].handlers.has(event)) throw new Error("missing handler: " + event)
}
for (const command of ["agent-snap-create", "agent-snap-get", "agent-snap-diff"]) {
  if (!viaConfig[0].commands.has(command)) throw new Error("missing command: " + command)
}

// pi: documented direct-placement topology — discovery WITHOUT configured paths
const piRoot = require.resolve("@agent-snap/pi/package.json").replace(/package\\.json$/, "")
const fakeCwd = mkdtempSync(join(tmpdir(), "pack-check-pi-topology-"))
const extDir = join(fakeCwd, ".pi", "extensions", "agent-snap")
require("node:fs").mkdirSync(extDir, { recursive: true })
cpSync(join(piRoot, "package.json"), join(extDir, "package.json"))
cpSync(join(piRoot, "dist"), join(extDir, "dist"), { recursive: true })
const coreRoot = require.resolve("@agent-snap/core/package.json").replace(/package\\.json$/, "")
require("node:fs").mkdirSync(join(extDir, "node_modules", "@agent-snap"), { recursive: true })
cpSync(coreRoot, join(extDir, "node_modules", "@agent-snap", "core"), { recursive: true })

result = await discoverAndLoadExtensions([], fakeCwd)
if (result.errors.length > 0) throw new Error("topology load errors: " + JSON.stringify(result.errors))
const viaDiscovery = result.extensions.filter((e) => e.path.endsWith(".pi" + "/extensions/agent-snap/dist/extension.js") || e.path.endsWith(".pi\\\\extensions\\\\agent-snap\\\\dist\\\\extension.js"))
if (viaDiscovery.length !== 1) throw new Error("pi extension not discovered from the documented topology: " + result.extensions.map((e) => e.path).join(", "))
if (!viaDiscovery[0].handlers.has("session_start")) throw new Error("discovered extension missing session_start handler")

console.log("pack-check: OK on " + (process.versions.bun ? "bun " + process.versions.bun : "node " + process.versions.node))
`
    const checkFile = join(project, "check.mjs")
    writeFileSync(checkFile, checkScript)
    // Pi hosts run the packages on Node; OpenCode hosts run them on Bun.
    for (const runtime of ["node", "bun"]) {
      console.log(run(runtime, [checkFile], project).trim())
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

main()
