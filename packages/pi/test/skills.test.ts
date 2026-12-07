import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const skillsDir = join(packageRoot, "skills")
const EXPECTED_SKILLS = ["agent-snap", "agent-snap-restore-plan", "agent-snap-review"]
const FR14_CITATION = "<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@"

test("package.json declares pi.skills and ships skills in files", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    pi?: { extensions?: string[]; skills?: string[] }
    files?: string[]
  }
  assert.deepEqual(manifest.pi?.skills, ["skills"])
  assert.ok(manifest.files?.includes("skills"), "package.json files must include skills")
})

test("official Pi skill loader loads all three bundled skills with zero diagnostics", () => {
  const result = loadSkillsFromDir({ dir: skillsDir, source: "package" })
  assert.deepEqual(result.diagnostics, [], `expected zero diagnostics, got: ${JSON.stringify(result.diagnostics)}`)

  const sorted = [...result.skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  assert.deepEqual(
    sorted.map((skill) => skill.name),
    EXPECTED_SKILLS,
  )

  const contents = new Map<string, string>()
  for (const skill of sorted) {
    assert.match(skill.name, /^[a-z0-9-]+$/)
    assert.ok(!skill.name.startsWith("-") && !skill.name.endsWith("-"))
    assert.ok(!skill.name.includes("--"))
    assert.ok(skill.name.length <= 64)
    assert.ok(skill.description.trim().length > 0 && skill.description.length <= 1024)
    assert.equal(skill.disableModelInvocation, false)
    contents.set(skill.name, readFileSync(skill.filePath, "utf8"))
  }

  const checkpoints = contents.get("agent-snap") ?? ""
  for (const token of [
    "agent_snap_create",
    "agent_snap_list",
    "agent_snap_get",
    "/agent-snap-create",
    "/agent-snap-list",
    "/agent-snap-get <id>",
    "session_start",
    "agent_settled",
    "1.5 s",
    "reused: true",
    "refs/agent-snapshots/",
    "HEAD",
  ]) {
    assert.ok(checkpoints.includes(token), `agent-snap skill missing ${token}`)
  }

  const review = contents.get("agent-snap-review") ?? ""
  for (const token of [
    "agent_snap_list",
    "agent_snap_diff",
    "/agent-snap-diff <from> <to>",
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

  const restorePlan = contents.get("agent-snap-restore-plan") ?? ""
  for (const token of [
    "agent_snap_restore_plan",
    "agent_snap_retention_report",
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
