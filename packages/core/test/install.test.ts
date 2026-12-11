import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createDeterministicZip } from "../../../scripts/package-release.js"

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(testDir, "../../..")
const installSh = join(repoRoot, "scripts", "install.sh")
const installPs1 = join(repoRoot, "scripts", "install.ps1")
const posixSkip = process.platform === "win32" ? "install.sh requires a POSIX shell" : false

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

function hostOsArch(): { os: string; arch: string } {
  const os = process.platform === "darwin" ? "darwin" : "linux"
  const arch = process.arch === "arm64" ? "arm64" : "amd64"
  return { os, arch }
}

function resolveRealNode(): string {
  return execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim()
}

type TestEnv = {
  root: string
  homeDir: string
  binDir: string
  shimDir: string
  toolDir: string
  releaseDir: string
  projectDir: string
  logFile: string
  stateDir: string
  basePath: string
}

function createTestEnv(versions: string[] = ["0.1.0"]): TestEnv {
  const rawRoot = mkdtempSync(join(tmpdir(), "agent-snap-inst-"))
  const root = realpathSync(rawRoot)
  const homeDir = join(root, "home")
  const binDir = join(root, "bin")
  const shimDir = join(root, "shims")
  const toolDir = join(root, "tools")
  const releaseDir = join(root, "release")
  const projectDir = join(root, "project")
  const stateDir = join(root, "state")
  const logFile = join(root, "shim.log")

  mkdirSync(homeDir, { recursive: true })
  mkdirSync(shimDir, { recursive: true })
  mkdirSync(toolDir, { recursive: true })
  mkdirSync(releaseDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  if (process.platform !== "win32") {
    symlinkSync(resolveRealNode(), join(toolDir, "node"))
  }

  const { os, arch } = hostOsArch()
  const sumsLines: string[] = []
  for (const ver of versions) {
    const binName = `agent-snap_${ver}_${os}_${arch}`
    const binBuf = Buffer.from(`#!/bin/sh\necho "agent-snap ${ver}"\n`, "utf8")
    writeFileSync(join(releaseDir, binName), binBuf)
    sumsLines.push(`${sha256Hex(binBuf)}  ${binName}`)

    const zipName = `agent-snap-agy_${ver}.zip`
    const zipEntries: Array<{ path: string; data: Buffer }> = [
      { path: "plugin.json", data: Buffer.from(JSON.stringify({ name: "agent-snap", version: ver }, null, 2) + "\n", "utf8") },
      { path: "hooks.json", data: Buffer.from("{}\n", "utf8") },
      { path: "mcp_config.json", data: Buffer.from("{}\n", "utf8") },
      { path: "assets/logo.svg", data: Buffer.from("<svg></svg>\n", "utf8") },
      { path: "skills/agent-snap/SKILL.md", data: Buffer.from(`# agent-snap ${ver}\n`, "utf8") },
      { path: "dist/main.js", data: Buffer.from(`// version ${ver}\n`, "utf8") },
      { path: "README.md", data: Buffer.from(`# @agent-snap/agy ${ver}\n`, "utf8") },
      { path: "LICENSE", data: Buffer.from("MIT\n", "utf8") },
    ]
    if (ver === "0.1.0") {
      zipEntries.push({ path: "legacy-only.txt", data: Buffer.from("from 0.1.0\n", "utf8") })
    }
    const zipBuf = createDeterministicZip(zipEntries)
    writeFileSync(join(releaseDir, zipName), zipBuf)
    sumsLines.push(`${sha256Hex(zipBuf)}  ${zipName}`)
  }
  writeFileSync(join(releaseDir, "SHA256SUMS"), sumsLines.join("\n") + "\n")

  const basePath = `${shimDir}:${toolDir}:/usr/bin:/bin:/usr/sbin:/sbin`
  return { root, homeDir, binDir, shimDir, toolDir, releaseDir, projectDir, logFile, stateDir, basePath }
}

function writeShim(shimDir: string, name: string, scriptBody: string): string {
  const path = join(shimDir, name)
  writeFileSync(path, `#!/bin/sh\nset -eu\n${scriptBody}\n`, "utf8")
  chmodSync(path, 0o755)
  return path
}

function installAllShims(env: TestEnv): void {
  writeShim(
    env.shimDir,
    "agy",
    `
printf 'agy cwd=%s args=%s\\n' "$(pwd)" "$*" >> "$FAKE_LOG"
if [ "$1" = "plugin" ] && [ "$2" = "install" ]; then
  src=$3
  mkdir -p "$FAKE_STATE/agy-installed"
  cp "$src/plugin.json" "$FAKE_STATE/agy-installed/plugin.json"
  exit 0
fi
exit 1
`,
  )

  writeShim(
    env.shimDir,
    "claude",
    `
printf 'claude cwd=%s args=%s\\n' "$(pwd)" "$*" >> "$FAKE_LOG"
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "list" ]; then
  if [ -f "$FAKE_STATE/claude-marketplace" ]; then
    printf '[{"name":"agent-snap"}]\\n'
  else
    printf '[]\\n'
  fi
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "add" ]; then
  printf '%s\\n' "$4" > "$FAKE_STATE/claude-marketplace"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "update" ]; then
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  if [ -f "$FAKE_STATE/claude-plugins.json" ]; then
    cat "$FAKE_STATE/claude-plugins.json"
  else
    printf '[]\\n'
  fi
  exit 0
fi
if [ "$1" = "plugin" ] && { [ "$2" = "install" ] || [ "$2" = "update" ]; }; then
  scope="user"
  if [ "$#" -ge 5 ] && [ "$4" = "-s" ]; then
    scope=$5
  fi
  FAKE_CWD="$(pwd)" FAKE_SCOPE="$scope" node -e '
    const fs = require("node:fs");
    const file = process.env.FAKE_STATE + "/claude-plugins.json";
    let items = [];
    if (fs.existsSync(file)) items = JSON.parse(fs.readFileSync(file, "utf8"));
    const scope = process.env.FAKE_SCOPE;
    const entry = scope === "project"
      ? { id: "agent-snap@agent-snap", scope: "project", projectPath: process.env.FAKE_CWD }
      : { id: "agent-snap@agent-snap", scope: "user" };
    if (!items.some((x) => x.id === entry.id && x.scope === entry.scope && x.projectPath === entry.projectPath)) {
      items.push(entry);
    }
    fs.writeFileSync(file, JSON.stringify(items));
  '
  exit 0
fi
exit 1
`,
  )

  writeShim(
    env.shimDir,
    "pi",
    `
printf 'pi cwd=%s args=%s\\n' "$(pwd)" "$*" >> "$FAKE_LOG"
if [ "$1" = "list" ]; then
  if [ -f "$FAKE_STATE/pi-global" ]; then
    printf 'User packages:\\n  %s\\n' "$(cat "$FAKE_STATE/pi-global")"
  else
    printf 'No packages installed.\\n'
  fi
  exit 0
fi
if [ "$1" = "install" ]; then
  spec=$2
  if [ "\${3:-}" = "-l" ]; then
    mkdir -p ".pi"
    printf '{"packages":["%s"]}\\n' "$spec" > ".pi/settings.json"
  else
    printf '%s\\n' "$spec" > "$FAKE_STATE/pi-global"
  fi
  exit 0
fi
if [ "$1" = "update" ]; then
  exit 0
fi
exit 1
`,
  )
}

function runInstall(
  env: TestEnv,
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
): { status: number | null; stdout: string; stderr: string } {
  const mergedEnv: Record<string, string | undefined> = {
    HOME: env.homeDir,
    PATH: env.basePath,
    TMPDIR: tmpdir(),
    FAKE_LOG: env.logFile,
    FAKE_STATE: env.stateDir,
    ...extraEnv,
  }
  const res = spawnSync("sh", [installSh, ...args], {
    cwd: env.root,
    encoding: "utf8",
    env: mergedEnv,
  })
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  }
}

function readLogLines(env: TestEnv): string[] {
  if (!existsSync(env.logFile)) return []
  return readFileSync(env.logFile, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function createMinimalPosixBin(dir: string, includeNode: boolean): void {
  mkdirSync(dir, { recursive: true })
  for (const cmd of ["sh", "mkdir", "rm", "mv", "cp", "chmod", "uname", "mktemp", "grep", "awk", "tr", "sed", "cat", "basename", "dirname", "head"]) {
    for (const sysDir of ["/usr/bin", "/bin", "/sbin", "/usr/sbin"]) {
      const candidate = join(sysDir, cmd)
      if (existsSync(candidate)) {
        symlinkSync(candidate, join(dir, cmd))
        break
      }
    }
  }
  for (const hasher of ["sha256sum", "shasum"]) {
    for (const sysDir of ["/sbin", "/usr/bin", "/bin"]) {
      const candidate = join(sysDir, hasher)
      if (existsSync(candidate)) {
        symlinkSync(candidate, join(dir, hasher))
        break
      }
    }
  }
  if (includeNode) {
    symlinkSync(resolveRealNode(), join(dir, "node"))
  }
}

test("install.sh and install.ps1 exist and pass syntax/help checks", () => {
  assert.equal(existsSync(installSh), true)
  assert.equal(existsSync(installPs1), true)

  if (process.platform !== "win32") {
    const mode = statSync(installSh).mode
    assert.notEqual(mode & 0o100, 0, "scripts/install.sh must be executable")
    const syntax = spawnSync("sh", ["-n", installSh], { encoding: "utf8" })
    assert.equal(syntax.status, 0, `sh -n failed: ${syntax.stderr}`)
  }

  const pwshProbe = spawnSync("pwsh", ["--version"], { encoding: "utf8" })
  if (pwshProbe.error === undefined && pwshProbe.status === 0) {
    const parseCmd =
      `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${installPs1.replace(/'/g, "''")}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }`
    const parseRes = spawnSync("pwsh", ["-NoProfile", "-Command", parseCmd], { encoding: "utf8" })
    assert.equal(parseRes.status, 0, `pwsh syntax check failed: ${parseRes.stderr}`)

    const helpRes = spawnSync("pwsh", ["-NoProfile", "-File", installPs1, "-Help"], { encoding: "utf8" })
    assert.equal(helpRes.status, 0, `pwsh -Help failed: ${helpRes.stderr}`)
    assert.match(helpRes.stdout, /-Version/)
    assert.match(helpRes.stdout, /-Harness/)
  }
})

test("1. --help, --dry-run (mutates nothing), and invalid arguments fail closed", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0"])
  try {
    installAllShims(env)

    const help = runInstall(env, ["--help"])
    assert.equal(help.status, 0)
    assert.match(help.stdout, /--version/)
    assert.match(help.stdout, /--harness/)
    assert.match(help.stdout, /--from-dir/)

    const dry = runInstall(env, [
      "--dry-run",
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "all",
    ])
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /\[dry-run\]/)
    assert.equal(existsSync(env.binDir), false)
    assert.equal(existsSync(join(env.homeDir, ".gemini")), false)
    assert.equal(existsSync(join(env.homeDir, ".config", "opencode")), false)
    assert.deepEqual(readLogLines(env), [])

    const badHarness = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "bogus"])
    assert.notEqual(badHarness.status, 0)
    assert.match(badHarness.stderr, /unknown harness/i)

    const mixedHarness = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "none,pi"])
    assert.notEqual(mixedHarness.status, 0)
    assert.match(mixedHarness.stderr, /cannot combine/i)

    const badScope = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--scope", "workspace"])
    assert.notEqual(badScope.status, 0)
    assert.match(badScope.stderr, /invalid --scope/i)

    const badVersion = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--version", "1.0/../../bad"])
    assert.notEqual(badVersion.status, 0)
    assert.match(badVersion.stderr, /invalid --version/i)

    const badRepo = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--repo", "not-a-repo"])
    assert.notEqual(badRepo.status, 0)
    assert.match(badRepo.stderr, /invalid --repo/i)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("2. fresh binary install, version upgrade, and checksum mismatch fail closed before overwriting", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0", "0.2.0"])
  try {
    const first = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "v0.1.0",
      "--harness",
      "none",
    ])
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stderr, /not in PATH/i)

    const installedBin = join(env.binDir, "agent-snap")
    assert.equal(existsSync(installedBin), true)
    assert.equal(execFileSync(installedBin, [], { encoding: "utf8" }).trim(), "agent-snap 0.1.0")

    const upgrade = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "none"],
      { PATH: `${env.binDir}:${env.basePath}` },
    )
    assert.equal(upgrade.status, 0, upgrade.stderr)
    assert.doesNotMatch(upgrade.stderr, /not in PATH/i)
    assert.equal(execFileSync(installedBin, [], { encoding: "utf8" }).trim(), "agent-snap 0.2.0")

    const sumsPath = join(env.releaseDir, "SHA256SUMS")
    const { os, arch } = hostOsArch()
    const badLine = `${"0".repeat(64)}  agent-snap_0.1.0_${os}_${arch}\n`
    const originalSums = readFileSync(sumsPath, "utf8")
    const tamperedSums = originalSums
      .split("\n")
      .filter((line) => !line.endsWith(`agent-snap_0.1.0_${os}_${arch}`))
      .concat(badLine.trim())
      .join("\n")
    writeFileSync(sumsPath, tamperedSums)

    const failChecksum = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "0.1.0",
      "--harness",
      "none",
    ])
    assert.notEqual(failChecksum.status, 0)
    assert.match(failChecksum.stderr, /checksum mismatch/i)
    assert.equal(execFileSync(installedBin, [], { encoding: "utf8" }).trim(), "agent-snap 0.2.0")
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("3. Antigravity global install via agy shim AND fallback without agy (with atomic updates and config preservation)", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0", "0.2.0"])
  try {
    installAllShims(env)

    const viaShim = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "0.1.0",
      "--harness",
      "antigravity",
    ])
    assert.equal(viaShim.status, 0, viaShim.stderr)
    assert.match(viaShim.stdout, /outside standard non-interactive PATH/i)
    const installedViaAgy = JSON.parse(readFileSync(join(env.stateDir, "agy-installed", "plugin.json"), "utf8")) as { version: string }
    assert.equal(installedViaAgy.version, "0.1.0")
    assert.ok(readLogLines(env).some((l) => l.startsWith("agy ") && l.includes("plugin install")))

    const viaShimUpgrade = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "antigravity",
    ])
    assert.equal(viaShimUpgrade.status, 0, viaShimUpgrade.stderr)
    const upgradedViaAgy = JSON.parse(readFileSync(join(env.stateDir, "agy-installed", "plugin.json"), "utf8")) as { version: string }
    assert.equal(upgradedViaAgy.version, "0.2.0")

    rmSync(join(env.shimDir, "agy"))
    const geminiConfigDir = join(env.homeDir, ".gemini", "config")
    mkdirSync(geminiConfigDir, { recursive: true })
    const configJsonPath = join(geminiConfigDir, "config.json")
    const configRaw = '{"theme":"dark","custom":[1,2]}\n'
    writeFileSync(configJsonPath, configRaw)

    const fallbackV1 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "0.1.0",
      "--harness",
      "antigravity",
    ])
    assert.equal(fallbackV1.status, 0, fallbackV1.stderr)
    const fallbackDir = join(geminiConfigDir, "plugins", "agent-snap")
    assert.equal((JSON.parse(readFileSync(join(fallbackDir, "plugin.json"), "utf8")) as { version: string }).version, "0.1.0")
    assert.equal(existsSync(join(fallbackDir, "legacy-only.txt")), true)
    assert.equal(readFileSync(configJsonPath, "utf8"), configRaw)

    const nodeOnlyBin = join(env.root, "node-only-bin")
    createMinimalPosixBin(nodeOnlyBin, true)

    const fallbackV2 = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "antigravity"],
      { PATH: nodeOnlyBin },
    )
    assert.equal(fallbackV2.status, 0, fallbackV2.stderr)
    assert.equal((JSON.parse(readFileSync(join(fallbackDir, "plugin.json"), "utf8")) as { version: string }).version, "0.2.0")
    assert.equal(existsSync(join(fallbackDir, "legacy-only.txt")), false, "atomic replacement must remove stale files from 0.1.0")
    assert.equal(readFileSync(configJsonPath, "utf8"), configRaw)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("4. Antigravity project scope installs and updates .agents/plugins/agent-snap", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0", "0.2.0"])
  try {
    installAllShims(env)

    const v1 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "0.1.0",
      "--harness",
      "antigravity",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(v1.status, 0, v1.stderr)
    const projPluginDir = join(env.projectDir, ".agents", "plugins", "agent-snap")
    assert.equal((JSON.parse(readFileSync(join(projPluginDir, "plugin.json"), "utf8")) as { version: string }).version, "0.1.0")
    assert.equal(existsSync(join(projPluginDir, "legacy-only.txt")), true)
    assert.equal(readLogLines(env).filter((l) => l.startsWith("agy ")).length, 0, "project scope must not invoke global agy plugin install")

    const v2 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "antigravity",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(v2.status, 0, v2.stderr)
    assert.equal((JSON.parse(readFileSync(join(projPluginDir, "plugin.json"), "utf8")) as { version: string }).version, "0.2.0")
    assert.equal(existsSync(join(projPluginDir, "legacy-only.txt")), false)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("5. Claude Code fresh install then idempotent update across global and project scopes", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0"])
  try {
    installAllShims(env)

    const g1 = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "claude-code"])
    assert.equal(g1.status, 0, g1.stderr)
    const g1Logs = readLogLines(env)
    assert.ok(g1Logs.some((l) => l.includes("args=plugin marketplace add deneuv34/agent-snap")))
    assert.ok(g1Logs.some((l) => l.includes("args=plugin install agent-snap@agent-snap -s user")))

    writeFileSync(env.logFile, "")
    const g2 = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "claude-code"])
    assert.equal(g2.status, 0, g2.stderr)
    const g2Logs = readLogLines(env)
    assert.ok(g2Logs.some((l) => l.includes("args=plugin marketplace update agent-snap")))
    assert.ok(g2Logs.some((l) => l.includes("args=plugin update agent-snap@agent-snap -s user")))

    writeFileSync(env.logFile, "")
    const p1 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "claude-code",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(p1.status, 0, p1.stderr)
    const realProjectDir = realpathSync(env.projectDir)
    const p1Logs = readLogLines(env)
    assert.ok(p1Logs.some((l) => l.includes(`cwd=${realProjectDir}`) && l.includes("args=plugin install agent-snap@agent-snap -s project")))

    writeFileSync(env.logFile, "")
    const p2 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "claude-code",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(p2.status, 0, p2.stderr)
    const p2Logs = readLogLines(env)
    assert.ok(p2Logs.some((l) => l.includes(`cwd=${realProjectDir}`) && l.includes("args=plugin update agent-snap@agent-snap -s project")))
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("6. OpenCode 2.x fresh install, 1.x plugin preservation, version pin/unpin, and commented jsonc refusal", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0", "0.2.0"])
  try {
    const fresh = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "opencode"])
    assert.equal(fresh.status, 0, fresh.stderr)
    const globalOc = join(env.homeDir, ".config", "opencode", "opencode.json")
    assert.deepEqual(JSON.parse(readFileSync(globalOc, "utf8")), { plugins: ["@agent-snap/opencode"] })

    const pinned = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "0.2.0",
      "--harness",
      "opencode",
    ])
    assert.equal(pinned.status, 0, pinned.stderr)
    assert.deepEqual(JSON.parse(readFileSync(globalOc, "utf8")), { plugins: ["@agent-snap/opencode@0.2.0"] })

    const unpinned = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "opencode"])
    assert.equal(unpinned.status, 0, unpinned.stderr)
    assert.deepEqual(JSON.parse(readFileSync(globalOc, "utf8")), { plugins: ["@agent-snap/opencode"] })

    const projOc = join(env.projectDir, "opencode.json")
    writeFileSync(projOc, JSON.stringify({ theme: "auto", plugin: ["other-plugin"] }, null, 2) + "\n")
    const v1 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "opencode",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(v1.status, 0, v1.stderr)
    assert.deepEqual(JSON.parse(readFileSync(projOc, "utf8")), {
      theme: "auto",
      plugin: ["other-plugin", "@agent-snap/opencode"],
    })

    const jsoncProject = join(env.root, "jsonc-project")
    mkdirSync(jsoncProject, { recursive: true })
    const jsoncPath = join(jsoncProject, "opencode.jsonc")
    const jsoncRaw = '// user comment\n{\n  "plugins": ["other",],\n}\n'
    writeFileSync(jsoncPath, jsoncRaw)
    const refused = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "opencode",
      "--scope",
      "project",
      "--project-dir",
      jsoncProject,
    ])
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /cannot safely update/i)
    assert.match(refused.stderr, /@agent-snap\/opencode/)
    assert.equal(readFileSync(jsoncPath, "utf8"), jsoncRaw)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("7. Pi fresh install, idempotent update, and -l flag for project scope", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0", "0.2.0"])
  try {
    installAllShims(env)

    const g1 = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "pi"])
    assert.equal(g1.status, 0, g1.stderr)
    assert.ok(readLogLines(env).some((l) => l.includes("args=install npm:@agent-snap/pi")))

    writeFileSync(env.logFile, "")
    const g2 = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "pi"])
    assert.equal(g2.status, 0, g2.stderr)
    assert.ok(readLogLines(env).some((l) => l.includes("args=update npm:@agent-snap/pi")))

    writeFileSync(env.logFile, "")
    const realProjectDir = realpathSync(env.projectDir)
    const p1 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "pi",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(p1.status, 0, p1.stderr)
    assert.ok(
      readLogLines(env).some((l) => l.includes(`cwd=${realProjectDir}`) && l.includes("args=install npm:@agent-snap/pi -l")),
    )
    assert.equal(existsSync(join(env.projectDir, ".pi", "settings.json")), true)

    writeFileSync(env.logFile, "")
    const p2 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--harness",
      "pi",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(p2.status, 0, p2.stderr)
    assert.ok(readLogLines(env).some((l) => l.includes(`cwd=${realProjectDir}`) && l.includes("args=update npm:@agent-snap/pi")))

    writeFileSync(env.logFile, "")
    const p3 = runInstall(env, [
      "--from-dir",
      env.releaseDir,
      "--bin-dir",
      env.binDir,
      "--version",
      "0.2.0",
      "--harness",
      "pi",
      "--scope",
      "project",
      "--project-dir",
      env.projectDir,
    ])
    assert.equal(p3.status, 0, p3.stderr)
    assert.ok(
      readLogLines(env).some(
        (l) => l.includes(`cwd=${realProjectDir}`) && l.includes("args=install npm:@agent-snap/pi@0.2.0 -l"),
      ),
    )
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("8. --harness auto detection, alias normalization (agy,claude), and env overrides", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0", "0.2.0"])
  try {
    const noneDetected = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "auto"],
      { AGENT_SNAP_MAC_APP_DIRS: "" },
    )
    assert.equal(noneDetected.status, 0, noneDetected.stderr)
    assert.equal(existsSync(join(env.binDir, "agent-snap")), true)
    assert.equal(existsSync(join(env.homeDir, ".config", "opencode", "opencode.json")), false)
    assert.match(noneDetected.stdout, /No supported harnesses detected/i)
    assert.equal(existsSync(join(env.homeDir, ".gemini", "config", "plugins", "agent-snap")), false)

    const emptyEntriesOnly = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "auto"],
      { AGENT_SNAP_MAC_APP_DIRS: "::" },
    )
    assert.equal(emptyEntriesOnly.status, 0, emptyEntriesOnly.stderr)
    assert.match(emptyEntriesOnly.stdout, /No supported harnesses detected/i)
    assert.equal(existsSync(join(env.homeDir, ".gemini", "config", "plugins", "agent-snap")), false)

    const appHome = join(env.root, "app-home")
    mkdirSync(appHome, { recursive: true })
    const macAppDir = join(env.root, "mac-apps")
    mkdirSync(join(macAppDir, "Antigravity.app"), { recursive: true })
    const appDetected = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "auto"],
      { HOME: appHome, AGENT_SNAP_MAC_APP_DIRS: `:${macAppDir}:` },
    )
    assert.equal(appDetected.status, 0, appDetected.stderr)
    assert.equal(existsSync(join(appHome, ".gemini", "config", "plugins", "agent-snap", "plugin.json")), true)
    assert.equal(existsSync(join(appHome, ".config", "opencode", "opencode.json")), false)

    mkdirSync(join(env.homeDir, ".gemini", "config"), { recursive: true })
    mkdirSync(join(env.homeDir, ".config", "opencode"), { recursive: true })
    const autoGlobal = runInstall(env, ["--from-dir", env.releaseDir, "--bin-dir", env.binDir])
    assert.equal(autoGlobal.status, 0, autoGlobal.stderr)
    assert.equal(existsSync(join(env.homeDir, ".gemini", "config", "plugins", "agent-snap", "plugin.json")), true)
    assert.equal(existsSync(join(env.homeDir, ".config", "opencode", "opencode.json")), true)

    const projAuto = join(env.root, "proj-auto")
    mkdirSync(join(projAuto, ".agents"), { recursive: true })
    const emptyHome = join(env.root, "empty-home")
    mkdirSync(emptyHome, { recursive: true })
    const autoProject = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--scope", "project", "--project-dir", projAuto],
      { HOME: emptyHome },
    )
    assert.equal(autoProject.status, 0, autoProject.stderr)
    assert.equal(existsSync(join(projAuto, ".agents", "plugins", "agent-snap", "plugin.json")), true)
    assert.equal(existsSync(join(projAuto, "opencode.json")), false)

    installAllShims(env)
    const envBinDir = join(env.root, "env-bin")
    const aliasRun = runInstall(env, [], {
      AGENT_SNAP_VERSION: "v0.1.0",
      AGENT_SNAP_INSTALL_DIR: envBinDir,
      AGENT_SNAP_HARNESSES: "agy,claude",
      AGENT_SNAP_RELEASE_DIR: env.releaseDir,
    })
    assert.equal(aliasRun.status, 0, aliasRun.stderr)
    assert.equal(execFileSync(join(envBinDir, "agent-snap"), [], { encoding: "utf8" }).trim(), "agent-snap 0.1.0")
    const logs = readLogLines(env)
    assert.ok(logs.some((l) => l.startsWith("agy ")))
    assert.ok(logs.some((l) => l.startsWith("claude ")))
    assert.equal(logs.some((l) => l.startsWith("pi ")), false)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("9. --dry-run --harness opencode succeeds without node on PATH while non-dry-run fails closed", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0"])
  try {
    const noNodeBin = join(env.root, "no-node-bin")
    createMinimalPosixBin(noNodeBin, false)

    const dry = runInstall(
      env,
      ["--dry-run", "--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "opencode"],
      { PATH: noNodeBin },
    )
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stderr, /Warning: node not found on PATH \(real run requires node to update OpenCode config\)/)
    assert.match(dry.stdout, /\[dry-run\] Would update OpenCode config -> .*opencode\.json \(entry: @agent-snap\/opencode\)/)
    assert.equal(existsSync(env.binDir), false)
    assert.equal(existsSync(join(env.homeDir, ".config", "opencode")), false)

    const dryPinnedProject = runInstall(
      env,
      [
        "--dry-run",
        "--from-dir",
        env.releaseDir,
        "--bin-dir",
        env.binDir,
        "--version",
        "0.1.0",
        "--harness",
        "opencode",
        "--scope",
        "project",
        "--project-dir",
        env.projectDir,
      ],
      { PATH: noNodeBin },
    )
    assert.equal(dryPinnedProject.status, 0, dryPinnedProject.stderr)
    assert.match(
      dryPinnedProject.stdout,
      /\[dry-run\] Would update OpenCode config -> .*opencode\.json \(entry: @agent-snap\/opencode@0\.1\.0\)/,
    )
    assert.equal(existsSync(join(env.projectDir, "opencode.json")), false)

    const real = runInstall(
      env,
      ["--from-dir", env.releaseDir, "--bin-dir", env.binDir, "--harness", "opencode"],
      { PATH: noNodeBin },
    )
    assert.notEqual(real.status, 0)
    assert.match(real.stderr, /node is required to update OpenCode configuration/)
    assert.equal(existsSync(join(env.homeDir, ".config", "opencode")), false)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("10. Claude Code project install respects user-only scope without python3 and fails closed without node or python3", { skip: posixSkip }, () => {
  const env = createTestEnv(["0.1.0"])
  try {
    installAllShims(env)
    writeFileSync(join(env.stateDir, "claude-marketplace"), "deneuv34/agent-snap\n")
    writeFileSync(
      join(env.stateDir, "claude-plugins.json"),
      JSON.stringify([{ id: "agent-snap@agent-snap", scope: "user" }]),
    )

    const nodeOnlyBin = join(env.root, "node-only-bin")
    createMinimalPosixBin(nodeOnlyBin, true)

    const realProjectDir = realpathSync(env.projectDir)
    const projInstall = runInstall(
      env,
      [
        "--from-dir",
        env.releaseDir,
        "--bin-dir",
        env.binDir,
        "--harness",
        "claude-code",
        "--scope",
        "project",
        "--project-dir",
        env.projectDir,
      ],
      { PATH: `${env.shimDir}:${nodeOnlyBin}` },
    )
    assert.equal(projInstall.status, 0, projInstall.stderr)
    const logs = readLogLines(env)
    assert.ok(
      logs.some((l) => l.includes(`cwd=${realProjectDir}`) && l.includes("args=plugin install agent-snap@agent-snap -s project")),
      `expected project install, got logs: ${JSON.stringify(logs)}`,
    )
    assert.equal(
      logs.some((l) => l.includes("args=plugin update agent-snap@agent-snap -s project")),
      false,
      "user-scoped entry must not trigger project-scoped update",
    )

    const noParserBin = join(env.root, "no-parser-bin")
    createMinimalPosixBin(noParserBin, false)
    writeFileSync(env.logFile, "")

    const failNoParser = runInstall(
      env,
      [
        "--from-dir",
        env.releaseDir,
        "--bin-dir",
        env.binDir,
        "--harness",
        "claude-code",
        "--scope",
        "project",
        "--project-dir",
        env.projectDir,
      ],
      { PATH: `${env.shimDir}:${noParserBin}` },
    )
    assert.notEqual(failNoParser.status, 0)
    assert.match(failNoParser.stderr, /node or python3 is required to inspect Claude Code JSON/)
    assert.equal(readLogLines(env).some((l) => l.includes("plugin install") || l.includes("plugin update")), false)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})
