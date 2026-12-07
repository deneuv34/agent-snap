import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { SnapLike } from "@agent-snap/core"
import { loadBundledSkills, parseSkillFile, SKILLS_DIR } from "../src/skills.js"
import { createAgentSnapPlugin } from "../src/v1.js"
import { setupAgentSnap, type AgentSnapHost } from "../src/v2.js"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const EXPECTED_SKILLS = ["agent-snap", "agent-snap-restore-plan", "agent-snap-review"]
const FR14_CITATION = "<path> @@ -<old_start>,<old_lines> +<new_start>,<new_lines> @@"

function fakeClient() {
  let closed = false
  const unexpected = (name: string) => async () => {
    throw new Error(`unexpected ${name}`)
  }
  const client: SnapLike = {
    create: unexpected("create"),
    list: unexpected("list"),
    get: unexpected("get"),
    diff: unexpected("diff"),
    restorePlan: unexpected("restorePlan"),
    retentionReport: unexpected("retentionReport"),
    async close() {
      closed = true
    },
  }
  return { client, closed: () => closed }
}

interface RegisteredSkill {
  id: string
  name: string
  description?: string
  autoinvoke?: boolean
  path: string
  content: string
}

function fakeV2Host(options: { existing?: RegisteredSkill[]; skillTransformFails?: boolean } = {}) {
  const subscriptions: Array<{ signal?: AbortSignal }> = []
  const skills = new Map<string, RegisteredSkill>((options.existing ?? []).map((skill) => [skill.id, skill]))
  let skillAdds = 0

  async function* stream(signal?: AbortSignal) {
    while (signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true })
      })
    }
  }

  const host = {
    event: {
      subscribe(subscribeOptions: { signal?: AbortSignal }) {
        subscriptions.push(subscribeOptions)
        return stream(subscribeOptions.signal)
      },
    },
    tool: {
      async transform(callback: (editor: { add: (tool: unknown) => void }) => void) {
        callback({ add: () => {} })
        return { dispose: async () => {} }
      },
    },
    session: {
      async get() {
        return { location: { directory: "/session" } }
      },
    },
    skill: {
      async transform(callback: (editor: { get: (id: string) => RegisteredSkill | undefined; add: (skill: RegisteredSkill) => void }) => void) {
        if (options.skillTransformFails === true) throw new Error("skill registration refused")
        callback({
          get: (id) => skills.get(id),
          add: (skill) => {
            skillAdds += 1
            skills.set(skill.id, skill)
          },
        })
        return { dispose: async () => {} }
      },
    },
  } as unknown as AgentSnapHost

  return { host, skills, subscriptions, skillAdds: () => skillAdds }
}

test("package.json includes skills in files", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { files?: string[] }
  assert.ok(manifest.files?.includes("skills"), "package.json files must include skills")
})

test("loadBundledSkills returns all three valid skills with frontmatter-free content and OpenCode rules", () => {
  const skills = loadBundledSkills()
  assert.deepEqual(
    skills.map((skill) => skill.id),
    EXPECTED_SKILLS,
  )

  const byName = new Map(skills.map((skill) => [skill.name, skill]))
  for (const skill of skills) {
    assert.equal(skill.id, skill.name)
    assert.match(skill.name, /^[a-z0-9-]+$/)
    assert.ok(!skill.name.startsWith("-") && !skill.name.endsWith("-"))
    assert.ok(!skill.name.includes("--"))
    assert.ok(skill.name.length <= 64)
    assert.ok(skill.description.length > 0 && skill.description.length <= 1024)
    assert.ok(isAbsolute(skill.path), `expected absolute skill path, got ${skill.path}`)
    assert.ok(skill.path.endsWith(join(skill.name, "SKILL.md")), `unexpected path ${skill.path}`)
    assert.ok(skill.content.length > 0)
    assert.ok(!skill.content.startsWith("---"), `skill content must omit frontmatter: ${skill.name}`)
  }

  const checkpoints = byName.get("agent-snap")?.content ?? ""
  for (const token of [
    "agent_snap_create",
    "agent_snap_list",
    "agent_snap_get",
    "session.created",
    "session.idle",
    "1.5 s",
    "OpenCode 2.x",
    "reused: true",
    "refs/agent-snapshots/",
    "HEAD",
  ]) {
    assert.ok(checkpoints.includes(token), `agent-snap skill missing ${token}`)
  }

  const review = byName.get("agent-snap-review")?.content ?? ""
  for (const token of ["agent_snap_list", "agent_snap_diff", "offset", "max_patch_bytes", "1024", "1048576", FR14_CITATION, "read-only"]) {
    assert.ok(review.includes(token), `agent-snap-review skill missing ${token}`)
  }
  assert.match(review, /never cite unseen lines/i)

  const restorePlan = byName.get("agent-snap-restore-plan")?.content ?? ""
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

test("parseSkillFile parses single-line, quoted, folded, and literal frontmatter blocks", () => {
  const quoted = parseSkillFile(
    "/skills/quoted/SKILL.md",
    '---\nname: "quoted-skill"\ndescription: "Show \\"exact\\" hunks"\n---\n\n# Body\n',
  )
  assert.equal(quoted.name, "quoted-skill")
  assert.equal(quoted.description, 'Show "exact" hunks')
  assert.equal(quoted.content, "# Body")

  const singleQuoted = parseSkillFile(
    "/skills/single/SKILL.md",
    "---\nname: 'single-skill'\ndescription: 'Inspect repo''s timeline'\n---\nBody text\n",
  )
  assert.equal(singleQuoted.name, "single-skill")
  assert.equal(singleQuoted.description, "Inspect repo's timeline")

  const folded = parseSkillFile(
    "/skills/folded/SKILL.md",
    "---\nname: folded-skill\ndescription: >-\n  First line\n  second line.\n---\n# Folded\n",
  )
  assert.equal(folded.description, "First line second line.")

  const foldedParagraphs = parseSkillFile(
    "/skills/folded-p/SKILL.md",
    "---\nname: folded-p\ndescription: >\n  Para one\n  continues.\n\n  Para two.\n---\nBody\n",
  )
  assert.equal(foldedParagraphs.description, "Para one continues.\nPara two.")

  const literal = parseSkillFile(
    "/skills/literal/SKILL.md",
    "---\nname: literal-skill\ndescription: |\n  Line one.\n  Line two.\n---\nBody\n",
  )
  assert.equal(literal.description, "Line one.\nLine two.")

  assert.throws(() => parseSkillFile("/bad/SKILL.md", "# No frontmatter"), /missing opening delimiter/)
  assert.throws(() => parseSkillFile("/bad/SKILL.md", "---\nname: only-name\n---\nBody"), /missing description/)
  assert.throws(() => parseSkillFile("/bad/SKILL.md", "---\ndescription: only-desc\n---\nBody"), /missing name/)
})

test("v1 config hook appends SKILLS_DIR to config.skills.paths idempotently", async () => {
  const { client } = fakeClient()
  const plugin = createAgentSnapPlugin({ client, directory: "/repo" })
  try {
    assert.equal(typeof plugin.config, "function")

    const empty: Record<string, unknown> = {}
    await plugin.config?.(empty as never)
    assert.deepEqual(empty.skills, { paths: [SKILLS_DIR] })

    await plugin.config?.(empty as never)
    assert.deepEqual(empty.skills, { paths: [SKILLS_DIR] }, "repeat config calls must not duplicate SKILLS_DIR")

    const existing = { skills: { paths: ["/user/skills"], urls: ["https://example.invalid/skills"] } }
    await plugin.config?.(existing as never)
    assert.deepEqual(existing.skills, {
      paths: ["/user/skills", SKILLS_DIR],
      urls: ["https://example.invalid/skills"],
    })
  } finally {
    await plugin.dispose?.()
  }
})

test("v2 setupAgentSnap registers bundled skills via host.skill.transform and skips existing ids", async () => {
  const { client } = fakeClient()
  const { host, skills, skillAdds } = fakeV2Host()
  const cleanup = await setupAgentSnap(host, { client })
  try {
    assert.deepEqual([...skills.keys()].sort(), EXPECTED_SKILLS)
    assert.equal(skillAdds(), 3)
    for (const bundled of loadBundledSkills()) {
      const registered = skills.get(bundled.id)
      assert.deepEqual(registered, {
        id: bundled.id,
        name: bundled.name,
        description: bundled.description,
        autoinvoke: true,
        path: bundled.path,
        content: bundled.content,
      })
    }
  } finally {
    await cleanup?.()
  }

  const preexisting: RegisteredSkill = {
    id: "agent-snap",
    name: "agent-snap",
    description: "user override",
    autoinvoke: false,
    path: "/custom/agent-snap/SKILL.md",
    content: "# Custom",
  }
  const second = fakeV2Host({ existing: [preexisting] })
  const cleanup2 = await setupAgentSnap(second.host, { client: fakeClient().client })
  try {
    assert.equal(second.skillAdds(), 2, "existing skill id must not be added again")
    assert.deepEqual(second.skills.get("agent-snap"), preexisting)
    assert.deepEqual([...second.skills.keys()].sort(), EXPECTED_SKILLS)
  } finally {
    await cleanup2?.()
  }
})

test("v2 setupAgentSnap cleans up subscription and client when host.skill.transform throws", async () => {
  const { client, closed } = fakeClient()
  const { host, subscriptions } = fakeV2Host({ skillTransformFails: true })
  await assert.rejects(() => setupAgentSnap(host, { client }), /skill registration refused/)
  assert.equal(subscriptions[0]?.signal?.aborted, true, "subscription must be aborted on skill transform failure")
  assert.equal(closed(), true, "client must be closed on skill transform failure")
})
