import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deflateRawSync } from "node:zlib"

export interface VersionSource {
  file: string
  version: string
}

export interface VersionCheckReport {
  version: string
  mismatches: Array<{ file: string; actual: string }>
}

export interface ReleaseManifest {
  version: string
  agyZip: string
  agyZipSha256: string
  checksumsFile: string
  marketplaceFile: string
  binaries: string[]
}

export interface AntigravityMarketplace {
  name: string
  owner: { name: string }
  description: string
  plugins: Array<{
    name: string
    version: string
    description: string
    source: {
      source: "url"
      url: string
      sha256: string
    }
  }>
}

export interface ZipEntryInput {
  path: string
  data: Uint8Array
  mode?: number
}

export interface AgyZipResult {
  path: string
  filename: string
  sha256: string
}

export interface PackageReleaseOptions {
  root: string
  outDir: string
  version: string
  binDir?: string
  baseUrl?: string
}

const FIXED_DOS_TIME = 0x0000
const FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1
const ZIP_UTF8_FLAG = 0x0800
const ZIP_METHOD_DEFLATE = 8
const ZIP_VERSION_MADE_BY_UNIX = (3 << 8) | 20
const ZIP_VERSION_NEEDED = 20
const DEFAULT_FILE_MODE = 0o644

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeZipPath(rawPath: string): string {
  const posixPath = rawPath.replace(/\\/g, "/").replace(/^\/+/, "")
  if (posixPath === "" || posixPath.endsWith("/")) {
    throw new Error(`invalid zip entry path: ${rawPath}`)
  }
  const parts = posixPath.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`unsafe zip entry path: ${rawPath}`)
  }
  return posixPath
}

function assertValidVersion(version: string): string {
  const trimmed = version.trim()
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(trimmed)) {
    throw new Error(`invalid semver release version: ${version}`)
  }
  return trimmed
}

export function createDeterministicZip(entries: ZipEntryInput[]): Buffer {
  if (entries.length > 0xffff) {
    throw new Error(`zip entry count ${entries.length} exceeds ZIP32 limit`)
  }
  const normalized = entries
    .map((entry) => ({
      path: normalizeZipPath(entry.path),
      data: entry.data,
      mode: entry.mode ?? DEFAULT_FILE_MODE,
    }))
    .sort((a, b) => compareAscii(a.path, b.path))

  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i]!.path === normalized[i - 1]!.path) {
      throw new Error(`duplicate zip entry path: ${normalized[i]!.path}`)
    }
  }

  const localChunks: Buffer[] = []
  const centralChunks: Buffer[] = []
  let offset = 0

  for (const entry of normalized) {
    const nameBytes = Buffer.from(entry.path, "utf8")
    const compressed = deflateRawSync(entry.data)
    const crc = crc32(entry.data)

    if (entry.data.length > 0xffffffff || compressed.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error(`zip entry ${entry.path} exceeds ZIP32 size or offset limit`)
    }

    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(ZIP_VERSION_NEEDED, 4)
    local.writeUInt16LE(ZIP_UTF8_FLAG, 6)
    local.writeUInt16LE(ZIP_METHOD_DEFLATE, 8)
    local.writeUInt16LE(FIXED_DOS_TIME, 10)
    local.writeUInt16LE(FIXED_DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)

    const central = Buffer.alloc(46 + nameBytes.length)
    const unixMode = (0o100000 | (entry.mode & 0o777)) >>> 0
    const externalAttr = (unixMode << 16) >>> 0
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(ZIP_VERSION_MADE_BY_UNIX, 4)
    central.writeUInt16LE(ZIP_VERSION_NEEDED, 6)
    central.writeUInt16LE(ZIP_UTF8_FLAG, 8)
    central.writeUInt16LE(ZIP_METHOD_DEFLATE, 10)
    central.writeUInt16LE(FIXED_DOS_TIME, 12)
    central.writeUInt16LE(FIXED_DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(externalAttr, 38)
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)

    localChunks.push(local, compressed)
    centralChunks.push(central)
    offset += local.length + compressed.length
  }

  let centralSize = 0
  for (const chunk of centralChunks) centralSize += chunk.length
  if (offset > 0xffffffff || centralSize > 0xffffffff) {
    throw new Error("zip archive exceeds ZIP32 central directory limits")
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(normalized.length, 8)
  eocd.writeUInt16LE(normalized.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, ...centralChunks, eocd])
}

function formatExtractFailure(
  tool: string,
  zipPath: string,
  res: { error?: Error; status: number | null; stdout?: string; stderr?: string },
): string {
  const parts = [res.error ? res.error.message : `exit status ${res.status}`]
  const stderr = res.stderr?.trim() ?? ""
  const stdout = res.stdout?.trim() ?? ""
  if (stderr !== "") parts.push(`stderr: ${stderr}`)
  if (stdout !== "") parts.push(`stdout: ${stdout}`)
  return `${tool} failed for ${zipPath}: ${parts.join("; ")}`
}

export function extractZipWithPowerShell(zipPath: string, destDir: string, shell = "powershell.exe"): void {
  mkdirSync(destDir, { recursive: true })
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "$sep = [System.IO.Path]::DirectorySeparatorChar",
    "$destFull = [System.IO.Path]::GetFullPath($env:AGENT_SNAP_ZIP_DEST)",
    "$destPrefix = if ($destFull.EndsWith([string]$sep) -or $destFull.EndsWith('/')) { $destFull } else { $destFull + $sep }",
    "$cmp = if ([string]$sep -eq '\\') { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }",
    "$zip = [System.IO.Compression.ZipFile]::OpenRead($env:AGENT_SNAP_ZIP_PATH)",
    "try { foreach ($entry in $zip.Entries) { $raw = $entry.FullName; if ([string]::IsNullOrEmpty($raw)) { throw 'Unsafe empty zip entry path' }; $rel = $raw.Replace('/', [string]$sep).Replace('\\', [string]$sep); if ([System.IO.Path]::IsPathRooted($raw) -or [System.IO.Path]::IsPathRooted($rel) -or $raw -match '^[A-Za-z]:') { throw ('Unsafe zip entry path: ' + $raw) }; $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destFull, $rel)); if (-not $target.StartsWith($destPrefix, $cmp)) { throw ('Unsafe zip entry path: ' + $raw) }; if ($raw.EndsWith('/') -or $raw.EndsWith('\\')) { [void][System.IO.Directory]::CreateDirectory($target) } else { $parent = [System.IO.Path]::GetDirectoryName($target); if (-not [string]::IsNullOrEmpty($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }; [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true) } } } finally { if ($null -ne $zip) { $zip.Dispose() } }",
  ].join("; ")
  const res = spawnSync(
    shell,
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_SNAP_ZIP_PATH: resolve(zipPath),
        AGENT_SNAP_ZIP_DEST: resolve(destDir),
      },
    },
  )
  if (res.error || res.status !== 0 || (res.stderr?.trim() ?? "") !== "") {
    throw new Error(formatExtractFailure("PowerShell ZipFile", zipPath, res))
  }
}

export function extractZip(zipPath: string, destDir: string): void {
  if (process.platform === "win32") {
    extractZipWithPowerShell(zipPath, destDir)
    return
  }
  mkdirSync(destDir, { recursive: true })
  const unzipRes = spawnSync("unzip", ["-q", zipPath, "-d", destDir], { encoding: "utf8" })
  if (unzipRes.error && (unzipRes.error as NodeJS.ErrnoException).code === "ENOENT") {
    const pyRes = spawnSync("python3", ["-m", "zipfile", "-e", zipPath, destDir], { encoding: "utf8" })
    if (pyRes.error || pyRes.status !== 0) {
      throw new Error(formatExtractFailure("python3 -m zipfile -e", zipPath, pyRes))
    }
    return
  }
  if (unzipRes.error || unzipRes.status !== 0) {
    throw new Error(formatExtractFailure("unzip", zipPath, unzipRes))
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readJsonObject(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"))
  if (!isPlainObject(parsed)) {
    throw new Error(`expected JSON object in ${filePath}`)
  }
  return parsed
}

function readJsonVersion(filePath: string): string {
  const obj = readJsonObject(filePath)
  return typeof obj.version === "string" ? obj.version : ""
}

function readRegexVersion(filePath: string, pattern: RegExp): string {
  const content = readFileSync(filePath, "utf8")
  return content.match(pattern)?.[1] ?? ""
}

function readMarketplaceVersion(filePath: string): string {
  const obj = readJsonObject(filePath)
  if (!Array.isArray(obj.plugins) || obj.plugins.length === 0) return ""
  const first: unknown = obj.plugins[0]
  if (!isPlainObject(first)) return ""
  return typeof first.version === "string" ? first.version : ""
}

export function readVersionSources(root: string): VersionSource[] {
  const read = (rel: string, getter: (fullPath: string) => string): VersionSource => {
    const fullPath = join(root, rel)
    if (!existsSync(fullPath)) {
      throw new Error(`missing version source file: ${rel}`)
    }
    return { file: rel, version: getter(fullPath) }
  }

  return [
    read("internal/protocol/server.go", (p) => readRegexVersion(p, /^\s*var\s+Version\s*=\s*"([^"]+)"/m)),
    read("package.json", readJsonVersion),
    read("packages/core/package.json", readJsonVersion),
    read("packages/opencode/package.json", readJsonVersion),
    read("packages/pi/package.json", readJsonVersion),
    read("packages/claude-code/package.json", readJsonVersion),
    read("packages/claude-code/.claude-plugin/plugin.json", readJsonVersion),
    read("packages/claude-code/src/mcp.ts", (p) => readRegexVersion(p, /export\s+const\s+PLUGIN_VERSION\s*=\s*"([^"]+)"/)),
    read("packages/agy/package.json", readJsonVersion),
    read("packages/agy/plugin.json", readJsonVersion),
    read("packages/agy/src/mcp.ts", (p) => readRegexVersion(p, /export\s+const\s+PLUGIN_VERSION\s*=\s*"([^"]+)"/)),
    read(".antigravity-plugin/marketplace.json", readMarketplaceVersion),
  ]
}

export function verifyVersions(root: string, expectedVersion?: string): VersionCheckReport {
  const sources = readVersionSources(root)
  const expected = expectedVersion !== undefined ? assertValidVersion(expectedVersion) : (sources.find((s) => s.version !== "")?.version ?? "")
  if (expected === "") {
    return {
      version: "",
      mismatches: sources.map((s) => ({ file: s.file, actual: s.version || "<missing>" })),
    }
  }
  const mismatches = sources
    .filter((s) => s.version !== expected)
    .map((s) => ({ file: s.file, actual: s.version === "" ? "<missing>" : s.version }))
  return { version: expected, mismatches }
}

function collectFilesRecursively(baseDir: string, relPrefix: string): ZipEntryInput[] {
  const dirPath = join(baseDir, relPrefix)
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    throw new Error(`missing required plugin directory: ${dirPath}`)
  }
  const out: ZipEntryInput[] = []
  const walk = (relDir: string) => {
    const entries = readdirSync(join(baseDir, relDir), { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))
    for (const entry of entries) {
      if (entry.name === ".DS_Store") continue
      const rel = `${relDir}/${entry.name}`
      const full = join(baseDir, rel)
      if (entry.isDirectory()) {
        walk(rel)
      } else if (entry.isFile()) {
        out.push({ path: rel, data: readFileSync(full), mode: DEFAULT_FILE_MODE })
      }
    }
  }
  walk(relPrefix)
  return out
}

export function buildAgyZip(root: string, outDir: string, version: string): AgyZipResult {
  const validVersion = assertValidVersion(version)
  const agyDir = join(root, "packages", "agy")
  const mainJsPath = join(agyDir, "dist", "main.js")
  if (!existsSync(mainJsPath) || !statSync(mainJsPath).isFile()) {
    throw new Error(`missing built Antigravity plugin bundle at ${mainJsPath}; run "bun run build" first`)
  }

  const requiredFiles = ["plugin.json", "hooks.json", "mcp_config.json", "package.json", "dist/main.js", "README.md", "LICENSE"]
  const entries: ZipEntryInput[] = requiredFiles.map((rel) => {
    const full = join(agyDir, rel)
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`missing required Antigravity plugin file: ${full}`)
    }
    return { path: rel, data: readFileSync(full), mode: DEFAULT_FILE_MODE }
  })

  const logoPath = join(agyDir, "assets", "logo.svg")
  if (!existsSync(logoPath) || !statSync(logoPath).isFile()) {
    throw new Error(`missing required Antigravity plugin asset: ${logoPath}`)
  }
  entries.push(...collectFilesRecursively(agyDir, "assets"))

  const skillEntries = collectFilesRecursively(agyDir, "skills")
  if (skillEntries.length === 0) {
    throw new Error(`no skill files found under ${join(agyDir, "skills")}`)
  }
  entries.push(...skillEntries)

  const zipBytes = createDeterministicZip(entries)
  mkdirSync(outDir, { recursive: true })
  const filename = `agent-snap-agy_${validVersion}.zip`
  const zipPath = join(outDir, filename)
  writeFileSync(zipPath, zipBytes)
  return { path: zipPath, filename, sha256: sha256Hex(zipBytes) }
}

export function buildAntigravityMarketplace(opts: { version: string; url: string; sha256: string }): AntigravityMarketplace {
  const validVersion = assertValidVersion(opts.version)
  const url = opts.url.trim()
  if (url === "") throw new Error("marketplace plugin url must be non-empty")
  const sha256 = opts.sha256.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`invalid sha256 digest: ${opts.sha256}`)
  }
  return {
    name: "agent-snap",
    owner: { name: "deneuv34" },
    description: "Blink: zero-impact Git working-tree snapshots for AI agent sessions.",
    plugins: [
      {
        name: "agent-snap",
        version: validVersion,
        description:
          "Blink: zero-impact Git working-tree snapshots for Antigravity sessions. A baseline at session start, a checkpoint after every turn, read-only snapshot tools, and workflow skills.",
        source: {
          source: "url",
          url,
          sha256,
        },
      },
    ],
  }
}

export function writeSha256Sums(outDir: string, filenames: string[]): string {
  const uniqueSorted = [...new Set(filenames)].sort(compareAscii)
  const lines: string[] = []
  for (const name of uniqueSorted) {
    if (name === "" || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error(`invalid checksum filename: ${name}`)
    }
    const full = join(outDir, name)
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`cannot checksum missing file: ${full}`)
    }
    lines.push(`${sha256Hex(readFileSync(full))}  ${name}`)
  }
  const outPath = join(outDir, "SHA256SUMS")
  writeFileSync(outPath, lines.length > 0 ? `${lines.join("\n")}\n` : "")
  return outPath
}

function listBinaryFiles(dir: string, version: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`binary directory does not exist: ${dir}`)
  }
  const prefix = `agent-snap_${version}_`
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map((entry) => entry.name)
    .sort(compareAscii)
}

export function packageRelease(opts: PackageReleaseOptions): ReleaseManifest {
  const version = assertValidVersion(opts.version)
  const report = verifyVersions(opts.root, version)
  if (report.mismatches.length > 0) {
    const detail = report.mismatches.map((m) => `  ${m.file}: got ${m.actual}, expected ${version}`).join("\n")
    throw new Error(`version mismatch against ${version}:\n${detail}`)
  }

  mkdirSync(opts.outDir, { recursive: true })
  if (opts.binDir !== undefined) {
    const srcBinDir = resolve(opts.binDir)
    const dstOutDir = resolve(opts.outDir)
    for (const file of listBinaryFiles(srcBinDir, version)) {
      if (srcBinDir !== dstOutDir) {
        copyFileSync(join(srcBinDir, file), join(dstOutDir, file))
      }
    }
  }

  const binaries = listBinaryFiles(opts.outDir, version)
  const zip = buildAgyZip(opts.root, opts.outDir, version)
  const baseUrl = (opts.baseUrl ?? `https://github.com/deneuv34/agent-snap/releases/download/v${version}`).replace(/\/+$/, "")
  const marketplace = buildAntigravityMarketplace({
    version,
    url: `${baseUrl}/${zip.filename}`,
    sha256: zip.sha256,
  })
  const marketplaceFile = "marketplace.json"
  writeFileSync(join(opts.outDir, marketplaceFile), `${JSON.stringify(marketplace, null, 2)}\n`)

  const checksumsFile = "SHA256SUMS"
  writeSha256Sums(opts.outDir, [...binaries, zip.filename])

  return {
    version,
    agyZip: zip.filename,
    agyZipSha256: zip.sha256,
    checksumsFile,
    marketplaceFile,
    binaries,
  }
}

type ParsedArgs =
  | { mode: "check"; version?: string; root: string }
  | { mode: "package"; version: string; outDir: string; binDir?: string; baseUrl?: string; root: string }

function parseCliArgs(argv: string[], defaultRoot: string): ParsedArgs {
  let check = false
  let checkVersion: string | undefined
  let version: string | undefined
  let outDir: string | undefined
  let binDir: string | undefined
  let baseUrl: string | undefined
  let root = defaultRoot

  const takeValue = (index: number, flag: string): string => {
    const val = argv[index + 1]
    if (val === undefined || val === "" || val.startsWith("-")) {
      throw new Error(`${flag} requires a value`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--check") {
      check = true
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        checkVersion = next
        i++
      }
    } else if (arg === "--version") {
      version = takeValue(i, "--version")
      i++
    } else if (arg === "--out") {
      outDir = takeValue(i, "--out")
      i++
    } else if (arg === "--bin-dir") {
      binDir = takeValue(i, "--bin-dir")
      i++
    } else if (arg === "--base-url") {
      baseUrl = takeValue(i, "--base-url")
      i++
    } else if (arg === "--root") {
      root = resolve(takeValue(i, "--root"))
      i++
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  if (check) {
    return { mode: "check", version: checkVersion ?? version, root }
  }
  if (version === undefined || outDir === undefined) {
    throw new Error("usage: package-release.ts --check [version] | --version <ver> --out <dir> [--bin-dir <dir>] [--base-url <url>]")
  }
  return { mode: "package", version, outDir: resolve(outDir), binDir: binDir !== undefined ? resolve(binDir) : undefined, baseUrl, root }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

function runCli(): void {
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const parsed = parseCliArgs(process.argv.slice(2), defaultRoot)
  if (parsed.mode === "check") {
    const report = verifyVersions(parsed.root, parsed.version)
    if (report.mismatches.length > 0) {
      for (const m of report.mismatches) {
        process.stderr.write(`version mismatch: ${m.file} has ${m.actual}, expected ${report.version || "<non-empty>"}\n`)
      }
      process.exitCode = 1
      return
    }
    process.stdout.write(`version check OK: ${report.version}\n`)
    return
  }

  const manifest = packageRelease({
    root: parsed.root,
    outDir: parsed.outDir,
    version: parsed.version,
    binDir: parsed.binDir,
    baseUrl: parsed.baseUrl,
  })
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`)
}

if (isExecutedDirectly()) {
  try {
    runCli()
  } catch (err) {
    process.stderr.write(`package-release: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
