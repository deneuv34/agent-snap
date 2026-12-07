import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export interface BundledSkill {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly path: string
  readonly content: string
}

export const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url))

function unescapeDoubleQuoted(value: string): string {
  return value.replace(/\\(["\\/nrt])/g, (_match, char: string) => {
    switch (char) {
      case "n":
        return "\n"
      case "r":
        return "\r"
      case "t":
        return "\t"
      default:
        return char
    }
  })
}

function foldBlockLines(lines: readonly string[]): string {
  let out = ""
  let blanks = 0
  let prevKind: "none" | "normal" | "indented" = "none"

  for (const line of lines) {
    if (line === "") {
      if (prevKind !== "none") blanks += 1
      continue
    }
    const kind = /^[ \t]/.test(line) ? "indented" : "normal"
    if (prevKind === "none") {
      out = line
    } else if (blanks > 0) {
      out += "\n".repeat(blanks) + line
    } else if (prevKind === "normal" && kind === "normal") {
      out += " " + line
    } else {
      out += "\n" + line
    }
    blanks = 0
    prevKind = kind
  }
  return out
}

function parseBlockScalar(lines: readonly string[], startIndex: number, style: ">" | "|", explicitIndent?: number): { value: string; nextIndex: number } {
  const rawBlock: string[] = []
  let index = startIndex
  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() !== "" && !/^[ \t]/.test(line)) break
    rawBlock.push(line)
    index += 1
  }

  while (rawBlock.length > 0 && rawBlock[rawBlock.length - 1].trim() === "") {
    rawBlock.pop()
  }

  let indent = explicitIndent
  if (indent === undefined) {
    const firstContent = rawBlock.find((line) => line.trim() !== "")
    indent = firstContent === undefined ? 0 : (firstContent.match(/^ +/)?.[0].length ?? 0)
  }

  const stripped = rawBlock.map((line) => {
    if (line.trim() === "") return ""
    let cut = 0
    while (cut < indent && cut < line.length && line[cut] === " ") cut += 1
    return line.slice(cut)
  })

  const value = style === "|" ? stripped.join("\n") : foldBlockLines(stripped)
  return { value, nextIndex: index }
}

function parseScalarValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return unescapeDoubleQuoted(raw.slice(1, -1))
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'")
  }
  return raw.trim()
}

export function parseSkillFile(filePath: string, raw: string): BundledSkill {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  if (lines[0]?.trimEnd() !== "---") {
    throw new Error(`skill frontmatter missing opening delimiter: ${filePath}`)
  }

  let closeIndex = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === "---") {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) {
    throw new Error(`skill frontmatter missing closing delimiter: ${filePath}`)
  }

  const fmLines = lines.slice(1, closeIndex)
  const fields = new Map<string, string>()

  for (let i = 0; i < fmLines.length; ) {
    const line = fmLines[i]
    if (line.trim() === "" || /^\s*#/.test(line) || /^[ \t]/.test(line)) {
      i += 1
      continue
    }
    const match = line.match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/)
    if (match === null) {
      i += 1
      continue
    }
    const key = match[1]
    const rest = match[2].trimEnd()
    const blockMatch = rest.match(/^([>|])([1-9])?([-+])?(?:[ \t]+#.*)?$/)
    if (blockMatch !== null) {
      const style = blockMatch[1] as ">" | "|"
      const explicitIndent = blockMatch[2] !== undefined ? Number(blockMatch[2]) : undefined
      const parsed = parseBlockScalar(fmLines, i + 1, style, explicitIndent)
      fields.set(key, parsed.value)
      i = parsed.nextIndex
    } else {
      fields.set(key, parseScalarValue(rest))
      i += 1
    }
  }

  const name = fields.get("name")?.trim() ?? ""
  const description = fields.get("description")?.trim() ?? ""
  if (name === "") throw new Error(`skill frontmatter missing name: ${filePath}`)
  if (description === "") throw new Error(`skill frontmatter missing description: ${filePath}`)

  const content = lines.slice(closeIndex + 1).join("\n").trim()
  return { id: name, name, description, path: filePath, content }
}

export function loadBundledSkills(dir = SKILLS_DIR): readonly BundledSkill[] {
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  return names.map((name) => {
    const filePath = join(dir, name, "SKILL.md")
    return parseSkillFile(filePath, readFileSync(filePath, "utf8"))
  })
}
