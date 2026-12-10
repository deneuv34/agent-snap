import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const srcRoot = fileURLToPath(new URL("../src", import.meta.url))

function collectSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath))
    } else if (entry.isFile()) {
      files.push(fullPath)
    }
  }
  return files.sort()
}

test("packages/opencode/src never imports confirmRestore or calls .restore(", () => {
  const files = collectSourceFiles(srcRoot)
  const names = files.map((file) => relative(srcRoot, file))
  assert.ok(files.length > 0, "expected source files under packages/opencode/src")
  for (const required of ["index.ts", "skills.ts", "snapshots.ts", "v1.ts", "v2.ts"]) {
    assert.ok(names.includes(required), `expected ${required} in packages/opencode/src`)
  }

  for (const file of files) {
    const source = readFileSync(file, "utf8")
    const label = relative(srcRoot, file)
    assert.doesNotMatch(source, /\bconfirmRestore\b/, `${label} must not import or reference confirmRestore`)
    assert.doesNotMatch(source, /\.\s*restore\s*\(/, `${label} must not call .restore(`)
    assert.doesNotMatch(source, /\[\s*["'`]restore["'`]\s*\]/, `${label} must not index ["restore"]`)
  }
})
