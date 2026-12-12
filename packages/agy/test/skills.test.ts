import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { PLUGIN_VERSION } from "../src/mcp.js"

const pkgRoot = fileURLToPath(new URL("..", import.meta.url))

function readJson<T>(relative: string): T {
  return JSON.parse(readFileSync(join(pkgRoot, relative), "utf8")) as T
}

function parseFrontmatter(markdown: string): { fields: Record<string, string>; body: string } {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  assert.ok(match, "SKILL.md must start with YAML frontmatter delimited by ---")
  const fields: Record<string, string> = {}
  for (const line of match[1].split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    const sep = trimmed.indexOf(":")
    assert.ok(sep > 0, `invalid frontmatter line: ${line}`)
    const key = trimmed.slice(0, sep).trim()
    const value = trimmed.slice(sep + 1).trim().replace(/^["']|["']$/g, "")
    fields[key] = value
  }
  return { fields, body: match[2] }
}

test("package.json ships plugin manifests, skills, and dist with no runtime dependencies", () => {
  const pkg = readJson<{
    name: string
    version: string
    type: string
    files: string[]
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    scripts: Record<string, string>
  }>("package.json")

  assert.equal(pkg.name, "@agent-snap/agy")
  assert.equal(pkg.version, PLUGIN_VERSION)
  assert.equal(pkg.type, "module")
  assert.equal(pkg.dependencies, undefined, "plugin bundle must not declare runtime dependencies")
  assert.equal(pkg.devDependencies?.["@agent-snap/core"], PLUGIN_VERSION)
  for (const entry of ["plugin.json", "hooks.json", "mcp_config.json", "assets", "skills", "dist", "README.md", "LICENSE"]) {
    assert.ok(pkg.files.includes(entry), `package.json files missing ${entry}`)
  }
  assert.match(pkg.scripts.build, /dist\/main\.js/)
})

test("plugin.json, hooks.json, and mcp_config.json follow Antigravity native plugin format", () => {
  const manifest = readJson<{
    $schema: string
    name: string
    displayName: string
    version: string
    description: string
    logo: string
    suggestedPrompts: string[]
    author: { name: string; url: string }
    homepage: string
    license: string
    repository: string
    keywords: string[]
  }>("plugin.json")
  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json")
  assert.equal(manifest.name, "agent-snap")
  assert.equal(manifest.displayName, "Blink (agent-snap)")
  assert.equal(manifest.version, PLUGIN_VERSION)
  assert.ok(manifest.description.length > 0)
  assert.equal(manifest.logo, "assets/logo.svg")
  assert.ok(Array.isArray(manifest.suggestedPrompts))
  assert.equal(manifest.suggestedPrompts.length, 3)
  for (const prompt of manifest.suggestedPrompts) {
    assert.equal(typeof prompt, "string")
    assert.ok(prompt.trim().length > 0, "suggestedPrompts entries must be non-empty")
  }
  assert.deepEqual(manifest.author, { name: "deneuv34", url: "https://github.com/deneuv34" })
  assert.equal(manifest.homepage, "https://github.com/deneuv34/agent-snap#readme")
  assert.equal(manifest.license, "MIT")
  assert.equal(manifest.repository, "https://github.com/deneuv34/agent-snap")
  assert.deepEqual(manifest.keywords, ["snapshot", "git", "checkpoint", "working-tree"])

  const logoPath = join(pkgRoot, manifest.logo)
  assert.ok(existsSync(logoPath), `logo file missing at ${manifest.logo}`)
  const logoSvg = readFileSync(logoPath, "utf8")
  const svgTag = logoSvg.match(/<svg\b([^>]*)>/)
  assert.ok(svgTag, "logo.svg must contain an <svg> root element")
  assert.ok(logoSvg.includes("</svg>"), "logo.svg must close the <svg> element")
  assert.match(svgTag[1], /\bxmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/)
  const width = Number(svgTag[1].match(/\bwidth=["'](\d+(?:\.\d+)?)["']/)?.[1])
  const height = Number(svgTag[1].match(/\bheight=["'](\d+(?:\.\d+)?)["']/)?.[1])
  assert.ok(Number.isFinite(width) && width > 0, "logo.svg must define a positive numeric width")
  assert.equal(width, height, "logo.svg width and height must be square")
  const viewBox = svgTag[1].match(/\bviewBox=["']0\s+0\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)["']/)
  assert.ok(viewBox, "logo.svg must define a viewBox starting at 0 0")
  assert.equal(Number(viewBox[1]), Number(viewBox[2]), "logo.svg viewBox must be square")
  assert.equal(Number(viewBox[1]), width, "logo.svg viewBox must match width and height")

  const hooks = readJson<{
    "agent-snap": {
      SessionStart: Array<{ type: string; command: string; timeout: number }>
      Stop: Array<{ type: string; command: string; timeout: number }>
    }
  }>("hooks.json")
  assert.deepEqual(Object.keys(hooks), ["agent-snap"])
  assert.deepEqual(hooks["agent-snap"].SessionStart, [{ type: "command", command: "node ./dist/main.js hook", timeout: 60 }])
  assert.deepEqual(hooks["agent-snap"].Stop, [{ type: "command", command: "node ./dist/main.js hook", timeout: 60 }])

  const mcp = readJson<{ mcpServers: Record<string, { command: string; args: string[] }> }>("mcp_config.json")
  assert.deepEqual(mcp, {
    mcpServers: {
      "agent-snap": {
        command: "node",
        args: ["./dist/main.js", "mcp"],
      },
    },
  })
})

const expectedSkills = ["agent-snap", "agent-snap-restore-plan", "agent-snap-review"]

test("skills/ contains exactly the three Blink Agent Skills with valid frontmatter", () => {
  const dirs = readdirSync(join(pkgRoot, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  assert.deepEqual(dirs, expectedSkills)

  for (const dir of dirs) {
    const content = readFileSync(join(pkgRoot, "skills", dir, "SKILL.md"), "utf8")
    const { fields, body } = parseFrontmatter(content)
    assert.equal(fields.name, dir, `${dir}: frontmatter name must match directory name`)
    assert.match(fields.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${dir}: name must be lowercase hyphenated`)
    assert.ok(fields.name.length <= 64, `${dir}: name exceeds 64 chars`)
    assert.ok(fields.description && fields.description.length > 0, `${dir}: missing description`)
    assert.ok(fields.description.length <= 1024, `${dir}: description exceeds 1024 chars`)
    assert.ok(body.trim().length > 0, `${dir}: body must not be empty`)
  }
})

test("agent-snap skill documents lifecycle hooks, core tools, workspace roots, and read-only Git safety", () => {
  const content = readFileSync(join(pkgRoot, "skills", "agent-snap", "SKILL.md"), "utf8")
  for (const required of [
    "agent_snap_create",
    "agent_snap_list",
    "agent_snap_get",
    "SessionStart",
    "session-start",
    "Stop",
    "agent-stop",
    "roots/list",
    "reused: true",
    "refs/agent-snapshots/",
    "HEAD",
  ]) {
    assert.ok(content.includes(required), `agent-snap skill missing ${required}`)
  }
})

test("agent-snap-review skill enforces FR-14 citation syntax, paging, and evidence rules", () => {
  const content = readFileSync(join(pkgRoot, "skills", "agent-snap-review", "SKILL.md"), "utf8")
  for (const required of [
    "agent_snap_list",
    "agent_snap_diff",
    "offset",
    "max_patch_bytes",
    "<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@",
    "not evidence",
  ]) {
    assert.ok(content.includes(required), `agent-snap-review skill missing ${required}`)
  }
})

test("agent-snap-restore-plan skill documents planning, blockers, retention, and human-only boundaries", () => {
  const content = readFileSync(join(pkgRoot, "skills", "agent-snap-restore-plan", "SKILL.md"), "utf8")
  for (const required of [
    "agent_snap_restore_plan",
    "agent_snap_retention_report",
    "paths",
    "current_tree",
    "-32002",
    "operation_in_progress",
    "untracked_in_the_way",
    "agent-snap drop",
    "human",
  ]) {
    assert.ok(content.includes(required), `agent-snap-restore-plan skill missing ${required}`)
  }
})
