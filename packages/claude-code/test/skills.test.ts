import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const skillsDir = join(packageRoot, "skills")
const EXPECTED_SKILLS = ["agent-snap", "agent-snap-restore-plan", "agent-snap-review"]
const FR14_CITATION = "<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@"

function parseFrontmatter(raw: string): { name: string; description: string; body: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  assert.ok(match, "SKILL.md must begin with YAML frontmatter delimited by ---")
  const fields = new Map<string, string>()
  for (const line of match[1].split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const pair = line.match(/^([a-z0-9_-]+):\s*(.*)$/i)
    assert.ok(pair, `unexpected frontmatter line: ${line}`)
    fields.set(pair[1], pair[2].trim().replace(/^(['"])(.*)\1$/, "$2"))
  }
  return {
    name: fields.get("name") ?? "",
    description: fields.get("description") ?? "",
    body: match[2].trim(),
  }
}

function assertValidSkillMetadata(dirName: string, name: string, description: string) {
  assert.equal(name, dirName, `skill name must match directory name ${dirName}`)
  assert.match(name, /^[a-z0-9-]+$/, `invalid characters in skill name: ${name}`)
  assert.ok(!name.startsWith("-") && !name.endsWith("-"), `skill name must not start or end with hyphen: ${name}`)
  assert.ok(!name.includes("--"), `skill name must not contain consecutive hyphens: ${name}`)
  assert.ok(name.length <= 64, `skill name exceeds 64 chars: ${name.length}`)
  assert.ok(description.length > 0 && description.length <= 1024, `skill description length out of bounds: ${description.length}`)
}

test("package.json includes skills in files", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { files?: string[] }
  assert.ok(manifest.files?.includes("skills"), "package.json files must include skills")
})

test("ships all three valid Agent Skills tailored for Claude Code", () => {
  const dirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  assert.deepEqual(dirs, EXPECTED_SKILLS)

  const bodies = new Map<string, string>()
  for (const dirName of dirs) {
    const raw = readFileSync(join(skillsDir, dirName, "SKILL.md"), "utf8")
    const { name, description, body } = parseFrontmatter(raw)
    assertValidSkillMetadata(dirName, name, description)
    assert.ok(body.length > 0, `${dirName} body must not be empty`)
    bodies.set(dirName, body)
  }

  const checkpoints = bodies.get("agent-snap") ?? ""
  for (const token of [
    "mcp__plugin_agent-snap_agent-snap__agent_snap_create",
    "mcp__plugin_agent-snap_agent-snap__agent_snap_list",
    "mcp__plugin_agent-snap_agent-snap__agent_snap_get",
    "SessionStart",
    "compact",
    "Stop",
    "reused: true",
    "refs/agent-snapshots/",
    "HEAD",
  ]) {
    assert.ok(checkpoints.includes(token), `agent-snap skill missing ${token}`)
  }

  const review = bodies.get("agent-snap-review") ?? ""
  for (const token of [
    "mcp__plugin_agent-snap_agent-snap__agent_snap_list",
    "mcp__plugin_agent-snap_agent-snap__agent_snap_diff",
    "offset",
    "max_patch_bytes",
    "1024",
    "1048576",
    FR14_CITATION,
    "read-only",
  ]) {
    assert.ok(review.includes(token), `agent-snap-review skill missing ${token}`)
  }
  assert.match(review, /never cite unseen lines/i)

  const restorePlan = bodies.get("agent-snap-restore-plan") ?? ""
  for (const token of [
    "mcp__plugin_agent-snap_agent-snap__agent_snap_restore_plan",
    "mcp__plugin_agent-snap_agent-snap__agent_snap_retention_report",
    "paths",
    "current_tree",
    "-32002",
    "operation_in_progress",
    "unmerged_index",
    "sparse_checkout",
    "untracked_in_the_way",
    "agent-snap drop",
    "human-only",
    "read-only",
  ]) {
    assert.ok(restorePlan.includes(token), `agent-snap-restore-plan skill missing ${token}`)
  }
  assert.match(restorePlan, /never run `agent-snap restore`/i)
})
