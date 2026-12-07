const ESCAPES: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" }
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029"\\]/

export function quoteName(name: string): string {
  if (!UNSAFE.test(name)) return name
  let out = '"'
  for (const char of name) {
    const escape = ESCAPES[char]
    if (escape !== undefined) out += escape
    else if (UNSAFE.test(char)) out += Array.from(new TextEncoder().encode(char), (byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
    else out += char
  }
  return `${out}"`
}
