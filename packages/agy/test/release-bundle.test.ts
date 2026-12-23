import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildAgyZip,
  buildAntigravityMarketplace,
  createDeterministicZip,
  extractZip,
  extractZipWithPowerShell,
  packageRelease,
  readVersionSources,
  verifyVersions,
} from "../../../scripts/package-release.js"
import { PLUGIN_VERSION } from "../src/mcp.js"

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function collectRelativeFiles(rootDir: string, prefix = ""): string[] {
  const out: string[] = []
  const dir = prefix === "" ? rootDir : join(rootDir, prefix)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...collectRelativeFiles(rootDir, rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out.sort()
}

function resolveAgyBinary(): string | undefined {
  const fromPath = spawnSync("agy", ["--version"], { encoding: "utf8" })
  if (fromPath.status === 0) return "agy"
  const localDefault = join(homedir(), ".gemini", "bin", process.platform === "win32" ? "agy.exe" : "agy")
  if (existsSync(localDefault)) {
    const probe = spawnSync(localDefault, ["--version"], { encoding: "utf8" })
    if (probe.status === 0) return localDefault
  }
  return undefined
}

function resolveNodeCommand(): string {
  return process.versions.bun === undefined ? process.execPath : "node"
}

function runCommandAsync(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })
    child.on("error", reject)
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
  })
}

test("verifyVersions confirms all 12 repository version sources match and detects mismatches", () => {
  const sources = readVersionSources(repoRoot)
  assert.equal(sources.length, 12)

  const okReport = verifyVersions(repoRoot)
  assert.equal(okReport.version, PLUGIN_VERSION)
  assert.deepEqual(okReport.mismatches, [])

  const explicitReport = verifyVersions(repoRoot, PLUGIN_VERSION)
  assert.equal(explicitReport.version, PLUGIN_VERSION)
  assert.deepEqual(explicitReport.mismatches, [])

  const mismatchedReport = verifyVersions(repoRoot, "9.9.9")
  assert.equal(mismatchedReport.version, "9.9.9")
  assert.equal(mismatchedReport.mismatches.length, 12)
  for (const mismatch of mismatchedReport.mismatches) {
    assert.equal(mismatch.actual, PLUGIN_VERSION)
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "agy-version-check-"))
  try {
    for (const source of sources) {
      const dst = join(tmpRoot, source.file)
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(join(repoRoot, source.file), dst)
    }
    const marketplacePath = join(tmpRoot, ".antigravity-plugin", "marketplace.json")
    const marketplace = JSON.parse(readFileSync(marketplacePath, "utf8")) as { plugins: Array<{ version: string }> }
    marketplace.plugins[0]!.version = "0.2.0"
    writeFileSync(marketplacePath, JSON.stringify(marketplace, null, 2))

    const singleMismatch = verifyVersions(tmpRoot, PLUGIN_VERSION)
    assert.deepEqual(singleMismatch.mismatches, [{ file: ".antigravity-plugin/marketplace.json", actual: "0.2.0" }])
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test("buildAgyZip fails clearly when dist/main.js is absent", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "agy-unbuilt-"))
  const outDir = join(tmpRoot, "out")
  try {
    mkdirSync(join(tmpRoot, "packages", "agy"), { recursive: true })
    assert.throws(
      () => buildAgyZip(tmpRoot, outDir, PLUGIN_VERSION),
      /missing built Antigravity plugin bundle/,
    )
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test("packageRelease builds deterministic zip, marketplace.json, and SHA256SUMS, and runs hook cleanly without node_modules", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "agy-release-bundle-"))
  const binDir = join(workDir, "bins")
  const outDirA = join(workDir, "out-a")
  const outDirB = join(workDir, "out-b")
  const extractDir = join(workDir, "extracted dir")
  mkdirSync(binDir, { recursive: true })

  try {
    const binA = `agent-snap_${PLUGIN_VERSION}_linux_amd64`
    const binB = `agent-snap_${PLUGIN_VERSION}_darwin_arm64`
    writeFileSync(join(binDir, binA), "synthetic-linux-binary\n")
    writeFileSync(join(binDir, binB), "synthetic-darwin-binary\n")
    writeFileSync(join(binDir, "unrelated-file.txt"), "ignore-me\n")

    const manifestA = packageRelease({
      root: repoRoot,
      outDir: outDirA,
      version: PLUGIN_VERSION,
      binDir,
    })
    const manifestB = packageRelease({
      root: repoRoot,
      outDir: outDirB,
      version: PLUGIN_VERSION,
      binDir,
    })

    assert.equal(manifestA.version, PLUGIN_VERSION)
    assert.equal(manifestA.agyZip, `agent-snap-agy_${PLUGIN_VERSION}.zip`)
    assert.equal(manifestA.checksumsFile, "SHA256SUMS")
    assert.equal(manifestA.marketplaceFile, "marketplace.json")
    assert.deepEqual(manifestA.binaries, [binB, binA])
    assert.equal(manifestA.agyZipSha256, manifestB.agyZipSha256, "deterministic zip must produce identical SHA-256")
    assert.deepEqual(readFileSync(join(outDirA, manifestA.agyZip)), readFileSync(join(outDirB, manifestB.agyZip)))

    const zipPath = join(outDirA, manifestA.agyZip)
    extractZip(zipPath, extractDir)

    const extractedFiles = collectRelativeFiles(extractDir)
    assert.deepEqual(extractedFiles, [
      "LICENSE",
      "README.md",
      "assets/logo.svg",
      "dist/main.js",
      "hooks.json",
      "mcp_config.json",
      "package.json",
      "plugin.json",
      "skills/agent-snap-restore-plan/SKILL.md",
      "skills/agent-snap-review/SKILL.md",
      "skills/agent-snap/SKILL.md",
    ])
    for (const forbidden of ["src", "test", "node_modules", "tsconfig.json"]) {
      assert.equal(existsSync(join(extractDir, forbidden)), false, `zip must exclude ${forbidden}`)
    }
    assert.equal(existsSync(join(workDir, "node_modules")), false)

    const nodeCmd = resolveNodeCommand()
    const hookWithInput = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
      const child = spawn(nodeCmd, [join(extractDir, "dist", "main.js"), "hook"], { cwd: extractDir, env: { ...process.env } })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (d) => (stdout += String(d)))
      child.stderr.on("data", (d) => (stderr += String(d)))
      child.on("error", reject)
      child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
      child.stdin.end(JSON.stringify({ hookEventName: "PreToolUse" }))
    })
    assert.equal(hookWithInput.status, 0, `extracted dist/main.js hook failed: ${hookWithInput.stderr}`)
    assert.deepEqual(JSON.parse(hookWithInput.stdout), {})
    assert.equal(hookWithInput.stderr, "")

    const expectedChecksums = [
      `${sha256File(join(outDirA, manifestA.agyZip))}  ${manifestA.agyZip}`,
      `${sha256File(join(outDirA, binB))}  ${binB}`,
      `${sha256File(join(outDirA, binA))}  ${binA}`,
    ].join("\n") + "\n"
    assert.equal(readFileSync(join(outDirA, "SHA256SUMS"), "utf8"), expectedChecksums)

    const marketplace = JSON.parse(readFileSync(join(outDirA, "marketplace.json"), "utf8")) as ReturnType<
      typeof buildAntigravityMarketplace
    >
    assert.deepEqual(
      marketplace,
      buildAntigravityMarketplace({
        version: PLUGIN_VERSION,
        url: `https://github.com/deneuv34/agent-snap/releases/download/v${PLUGIN_VERSION}/${manifestA.agyZip}`,
        sha256: manifestA.agyZipSha256,
      }),
    )

    const httpOutDir = join(workDir, "http-out")
    let httpServer: ReturnType<typeof createHttpServer> | undefined
    try {
      const zipBytes = readFileSync(zipPath)
      let httpMarketplaceBytes = Buffer.alloc(0)
      httpServer = createHttpServer((req, res) => {
        if (req.url === `/${manifestA.agyZip}`) {
          res.writeHead(200, { "Content-Type": "application/zip" })
          res.end(zipBytes)
        } else if (req.url === "/marketplace.json") {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(httpMarketplaceBytes)
        } else {
          res.writeHead(404)
          res.end()
        }
      })
      await new Promise<void>((resolveListen) => httpServer!.listen(0, "127.0.0.1", resolveListen))
      const httpAddr = httpServer.address()
      assert.ok(httpAddr && typeof httpAddr !== "string")
      const httpBaseUrl = `http://127.0.0.1:${httpAddr.port}`
      const httpManifest = packageRelease({
        root: repoRoot,
        outDir: httpOutDir,
        version: PLUGIN_VERSION,
        baseUrl: httpBaseUrl,
      })
      httpMarketplaceBytes = readFileSync(join(httpOutDir, "marketplace.json"))

      const mpRes = await fetch(`${httpBaseUrl}/marketplace.json`)
      assert.equal(mpRes.status, 200)
      const fetchedMp = (await mpRes.json()) as ReturnType<typeof buildAntigravityMarketplace>
      assert.equal(fetchedMp.plugins[0]!.source.url, `${httpBaseUrl}/${httpManifest.agyZip}`)
      assert.equal(fetchedMp.plugins[0]!.source.sha256, httpManifest.agyZipSha256)

      const zipRes = await fetch(fetchedMp.plugins[0]!.source.url)
      assert.equal(zipRes.status, 200)
      const fetchedZip = new Uint8Array(await zipRes.arrayBuffer())
      assert.equal(createHash("sha256").update(fetchedZip).digest("hex"), fetchedMp.plugins[0]!.source.sha256)
    } finally {
      httpServer?.closeAllConnections?.()
      httpServer?.close()
    }

    const agyBin = resolveAgyBinary()
    if (agyBin !== undefined) {
      const nodeDir = dirname(nodeCmd)
      const agyEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: nodeDir !== "." ? `${nodeDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` : process.env.PATH,
      }

      const zipValidate = await runCommandAsync(agyBin, ["plugin", "validate", zipPath, "--strict", "--json"], agyEnv)
      assert.equal(zipValidate.status, 0, `agy zip validate failed: ${zipValidate.stdout}\n${zipValidate.stderr}`)
      const zipReport = JSON.parse(zipValidate.stdout) as {
        findings: unknown[]
        components: Record<string, number>
      }
      assert.deepEqual(zipReport.findings, [])
      assert.equal(zipReport.components.hooks, 1)
      assert.equal(zipReport.components.mcpServers, 1)
      assert.equal(zipReport.components.skills, 3)
      for (const [kind, count] of Object.entries(zipReport.components)) {
        if (kind === "hooks" || kind === "mcpServers" || kind === "skills") continue
        assert.equal(count, 0, `unexpected non-zero component count for ${kind}: ${count}`)
      }

      const opensslCheck = spawnSync("openssl", ["version"], { encoding: "utf8" })
      if (opensslCheck.status === 0) {
        const tlsDir = join(workDir, "tls")
        const httpsOutDir = join(workDir, "https-out")
        mkdirSync(tlsDir, { recursive: true })
        const keyPath = join(tlsDir, "key.pem")
        const certPath = join(tlsDir, "cert.pem")
        execFileSync("openssl", [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "1",
          "-nodes",
          "-subj",
          "/CN=127.0.0.1",
          "-addext",
          "subjectAltName=IP:127.0.0.1,DNS:localhost",
        ], { stdio: "ignore" })

        let httpsServer: ReturnType<typeof createHttpsServer> | undefined
        try {
          const zipBytes = readFileSync(zipPath)
          let httpsMarketplaceBytes = Buffer.alloc(0)
          httpsServer = createHttpsServer(
            { key: readFileSync(keyPath), cert: readFileSync(certPath) },
            (req, res) => {
              if (req.url === `/${manifestA.agyZip}`) {
                res.writeHead(200, { "Content-Type": "application/zip" })
                res.end(zipBytes)
              } else if (req.url === "/marketplace.json") {
                res.writeHead(200, { "Content-Type": "application/json" })
                res.end(httpsMarketplaceBytes)
              } else {
                res.writeHead(404)
                res.end()
              }
            },
          )
          await new Promise<void>((resolveListen) => httpsServer!.listen(0, "127.0.0.1", resolveListen))
          const httpsAddr = httpsServer.address()
          assert.ok(httpsAddr && typeof httpsAddr !== "string")
          const httpsBaseUrl = `https://127.0.0.1:${httpsAddr.port}`
          packageRelease({
            root: repoRoot,
            outDir: httpsOutDir,
            version: PLUGIN_VERSION,
            baseUrl: httpsBaseUrl,
          })
          httpsMarketplaceBytes = readFileSync(join(httpsOutDir, "marketplace.json"))

          const mpValidate = await runCommandAsync(
            agyBin,
            ["plugin", "validate", `${httpsBaseUrl}/marketplace.json`, "--strict", "--json"],
            { ...agyEnv, SSL_CERT_FILE: certPath },
          )
          assert.equal(mpValidate.status, 0, `agy marketplace validate failed: ${mpValidate.stdout}\n${mpValidate.stderr}`)
          const mpReport = JSON.parse(mpValidate.stdout) as {
            findings: unknown[]
            plugins: Array<{ version: string; findings: unknown[] }>
          }
          assert.deepEqual(mpReport.findings, [])
          assert.equal(mpReport.plugins.length, 1)
          assert.equal(mpReport.plugins[0]!.version, PLUGIN_VERSION)
          assert.deepEqual(mpReport.plugins[0]!.findings, [])
        } finally {
          httpsServer?.closeAllConnections?.()
          httpsServer?.close()
        }
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

const e2eAgyBin = process.platform === "win32" ? undefined : resolveAgyBinary()
const e2eSkip =
  process.platform === "win32"
    ? "install.sh requires a POSIX shell"
    : e2eAgyBin === undefined
      ? "agy binary not found"
      : false

test(
  "end-to-end: packageRelease + install.sh installs and updates Antigravity plugin cleanly in an isolated HOME",
  { skip: e2eSkip },
  async () => {
    const agyBin = e2eAgyBin!
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "agy-install-e2e-")))
    const binSrcDir = join(workDir, "bins")
    const outDir = join(workDir, "release")
    const isolatedHome = join(workDir, "home")
    const installBinDir = join(workDir, "installed-bin")
    mkdirSync(binSrcDir, { recursive: true })
    mkdirSync(isolatedHome, { recursive: true })

    try {
      const os = process.platform === "darwin" ? "darwin" : "linux"
      const arch = process.arch === "arm64" ? "arm64" : "amd64"
      const binName = `agent-snap_${PLUGIN_VERSION}_${os}_${arch}`
      writeFileSync(join(binSrcDir, binName), `#!/bin/sh\necho "agent-snap ${PLUGIN_VERSION}"\n`)

      const manifest = packageRelease({
        root: repoRoot,
        outDir,
        version: PLUGIN_VERSION,
        binDir: binSrcDir,
      })
      assert.equal(existsSync(join(outDir, manifest.agyZip)), true)
      assert.equal(existsSync(join(outDir, "SHA256SUMS")), true)

      const nodeCmd = resolveNodeCommand()
      const extraPathDirs: string[] = []
      if (agyBin !== "agy") extraPathDirs.push(dirname(agyBin))
      if (nodeCmd !== "node") extraPathDirs.push(dirname(nodeCmd))
      const testPath = [...extraPathDirs, process.env.PATH ?? ""].filter(Boolean).join(":")

      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: isolatedHome,
        PATH: testPath,
      }
      delete isolatedEnv.AGENT_SNAP_BIN

      const installArgs = [
        join(repoRoot, "scripts", "install.sh"),
        "--from-dir",
        outDir,
        "--bin-dir",
        installBinDir,
        "--harness",
        "antigravity",
        "--scope",
        "global",
      ]

      const firstRun = await runCommandAsync("sh", installArgs, isolatedEnv)
      assert.equal(firstRun.status, 0, `first install.sh failed:\n${firstRun.stdout}\n${firstRun.stderr}`)
      assert.equal(existsSync(join(installBinDir, "agent-snap")), true)

      const listRes = await runCommandAsync(agyBin, ["plugin", "list", "--json"], isolatedEnv)
      assert.equal(listRes.status, 0, `agy plugin list --json failed:\n${listRes.stdout}\n${listRes.stderr}`)
      const plugins = JSON.parse(listRes.stdout) as Array<{
        name: string
        enabled: boolean
        version: string
        path: string
        skills?: string[]
        mcpServers?: string[]
        hooks?: string[]
      }>
      const installed = plugins.find((p) => p.name === "agent-snap")
      assert.ok(installed, `agent-snap missing from agy plugin list: ${listRes.stdout}`)
      assert.equal(installed.enabled, true)
      assert.equal(installed.version, PLUGIN_VERSION)
      assert.deepEqual([...(installed.skills ?? [])].sort(), [
        "agent-snap",
        "agent-snap-restore-plan",
        "agent-snap-review",
      ])
      assert.deepEqual(installed.mcpServers, ["agent-snap"])
      assert.deepEqual(installed.hooks, ["agent-snap"])

      const expectedPluginDir = join(isolatedHome, ".gemini", "config", "plugins", "agent-snap")
      assert.equal(realpathSync(installed.path), realpathSync(expectedPluginDir))

      const secondRun = await runCommandAsync("sh", installArgs, isolatedEnv)
      assert.equal(secondRun.status, 0, `second install.sh failed:\n${secondRun.stdout}\n${secondRun.stderr}`)
      assert.match(secondRun.stdout, /replaced existing installation/)

      const installedMain = join(expectedPluginDir, "dist", "main.js")
      assert.equal(existsSync(installedMain), true)

      const preToolHook = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
        const child = spawn(nodeCmd, [installedMain, "hook"], { cwd: expectedPluginDir, env: isolatedEnv })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (d) => (stdout += String(d)))
        child.stderr.on("data", (d) => (stderr += String(d)))
        child.on("error", reject)
        child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
        child.stdin.end(JSON.stringify({ hookEventName: "PreToolUse" }))
      })
      assert.equal(preToolHook.status, 0, `installed dist/main.js PreToolUse failed: ${preToolHook.stderr}`)
      assert.deepEqual(JSON.parse(preToolHook.stdout), {})
      assert.equal(preToolHook.stderr, "")

      const realBin = process.env.AGENT_SNAP_BIN?.trim()
      if (realBin) {
        const repoDir = join(workDir, "repo")
        mkdirSync(repoDir, { recursive: true })
        const git = (args: string[]) =>
          execFileSync("git", ["-c", "user.name=Agy E2E", "-c", "user.email=t@e.c", ...args], {
            cwd: repoDir,
            encoding: "utf8",
          })
        git(["init", "-b", "main"])
        writeFileSync(join(repoDir, "file.txt"), "initial\n")
        git(["add", "file.txt"])
        git(["commit", "-m", "initial"])

        const sessionHook = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
          const child = spawn(nodeCmd, [installedMain, "hook"], {
            cwd: expectedPluginDir,
            env: { ...isolatedEnv, AGENT_SNAP_BIN: realBin },
          })
          let stdout = ""
          let stderr = ""
          child.stdout.on("data", (d) => (stdout += String(d)))
          child.stderr.on("data", (d) => (stderr += String(d)))
          child.on("error", reject)
          child.on("close", (status) => resolvePromise({ status, stdout, stderr }))
          child.stdin.end(
            JSON.stringify({
              conversationId: "agy-e2e",
              hookEventName: "SessionStart",
              cwd: repoDir,
              workspacePaths: [repoDir],
            }),
          )
        })
        assert.equal(sessionHook.status, 0, `installed dist/main.js SessionStart failed: ${sessionHook.stderr}`)
        assert.equal(sessionHook.stdout, "{}\n")
        assert.match(sessionHook.stderr, /session-start snapshot/)

        const listOut = JSON.parse(execFileSync(realBin, ["list", "--cwd", repoDir], { encoding: "utf8" })) as {
          snapshots: Array<{ reason: string; source?: string; host?: string }>
        }
        assert.deepEqual(
          listOut.snapshots.map(({ reason, source, host }) => [reason, source, host]),
          [["session-start", "session-start", "agy"]],
        )
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  },
)

const pwshProbe = spawnSync("pwsh", ["--version"], { encoding: "utf8" })
const pwshSkip = pwshProbe.error === undefined && pwshProbe.status === 0 ? false : "pwsh not found"

const winPowershellProbe =
  process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
        encoding: "utf8",
      })
    : undefined
const winPowershellSkip =
  process.platform !== "win32"
    ? "powershell.exe is Windows-only"
    : winPowershellProbe?.error === undefined && winPowershellProbe?.status === 0
      ? false
      : "powershell.exe not found"

const psShellTargets = [
  { name: "pwsh", shell: "pwsh", skip: pwshSkip },
  { name: "Windows powershell.exe", shell: undefined, skip: winPowershellSkip },
]

for (const target of psShellTargets) {
  test(
    `extractZipWithPowerShell extracts archive on ${target.name} into paths containing spaces and single quotes`,
    { skip: target.skip },
    () => {
      const workDir = mkdtempSync(join(tmpdir(), "agy-pwsh-extract-"))
      try {
        const zipDir = join(workDir, "zip 'src'")
        const destDir = join(workDir, "pwsh 'dir'")
        mkdirSync(zipDir, { recursive: true })
        const zipPath = join(zipDir, "bundle '1'.zip")
        const payload = Buffer.from("pwsh-extract-ok\n", "utf8")
        writeFileSync(
          zipPath,
          createDeterministicZip([{ path: "sub dir/hello.txt", data: payload }]),
        )

        extractZipWithPowerShell(zipPath, destDir, target.shell)

        assert.deepEqual(collectRelativeFiles(destDir), ["sub dir/hello.txt"])
        assert.deepEqual(readFileSync(join(destDir, "sub dir", "hello.txt")), payload)
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    },
  )

  test(
    `extractZipWithPowerShell fails closed on ${target.name} when given a missing zip path`,
    { skip: target.skip },
    () => {
      const workDir = mkdtempSync(join(tmpdir(), "agy-ps-missing-"))
      try {
        const missingZip = join(workDir, "missing.zip")
        const destDir = join(workDir, "dest")
        assert.throws(
          () => extractZipWithPowerShell(missingZip, destDir, target.shell),
          /PowerShell ZipFile failed for .*missing\.zip/,
        )
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    },
  )
}

test(
  "extractZipWithPowerShell fails closed on status 0 with stderr and reports stdout and stderr",
  { skip: process.platform === "win32" ? "POSIX shell script test" : false },
  () => {
    const workDir = mkdtempSync(join(tmpdir(), "agy-ps-fail-closed-"))
    const writeShell = (name: string, script: string): string => {
      const path = join(workDir, name)
      writeFileSync(path, `#!/bin/sh\n${script}\n`)
      chmodSync(path, 0o755)
      return path
    }
    try {
      const zipPath = join(workDir, "fake.zip")
      const destDir = join(workDir, "dest")
      const stderrZeroShell = writeShell(
        "stderr-exit-0.sh",
        "echo 'stdout detail'\necho 'non-terminating error' >&2\nexit 0",
      )

      assert.throws(
        () => extractZipWithPowerShell(zipPath, destDir, stderrZeroShell),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, /PowerShell ZipFile failed for .*fake\.zip: exit status 0/)
          assert.match(err.message, /stderr: non-terminating error/)
          assert.match(err.message, /stdout: stdout detail/)
          return true
        },
      )

      const nonZeroStdoutShell = writeShell(
        "stdout-exit-2.sh",
        "echo 'stdout only failure'\nexit 2",
      )

      assert.throws(
        () => extractZipWithPowerShell(zipPath, destDir, nonZeroStdoutShell),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, /PowerShell ZipFile failed for .*fake\.zip: exit status 2/)
          assert.match(err.message, /stdout: stdout only failure/)
          assert.doesNotMatch(err.message, /stderr:/)
          return true
        },
      )
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  },
)
