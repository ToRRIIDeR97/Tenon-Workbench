import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { CodeMode } from "../src/index.js"

const run = (code: string) => Effect.runPromise(CodeMode.execute({ code, limits: { timeoutMs: 60_000 } }))

const failure = async (code: string) => {
  const result = await run(code)
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result.value)?.slice(0, 80)}`)
  return result.error.message
}

const runaway = [
  "return /(a+)+$/.test(INPUT)",
  "return /(a+)+$/.exec(INPUT)",
  'return (INPUT).replace(/(a+)+$/g, "x")',
  'return (INPUT).replace(/(a+)+$/g, () => "x")',
  "return (INPUT).split(/(a+)+$/)",
  "return (INPUT).match(/(a+)+$/)",
  "return (INPUT).search(/(a+)+$/)",
  "return Array.from((INPUT).matchAll(/(a+)+$/g))",
]

describe("CodeMode limits", () => {
  test("stops a runaway regular expression in every method that runs one", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codemode-regexp-"))
    const entry = path.join(directory, "probe.ts")
    await Bun.write(
      entry,
      `import { CodeMode } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/index.ts"))}
import { Effect } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))}
for (const [index, code] of ${JSON.stringify(runaway)}.entries()) {
  const result = await Effect.runPromise(CodeMode.execute({ code: code.replace("INPUT", '"a".repeat(' + (40 + index) + ') + "!"') }))
  console.log(result.ok ? "finished" : result.error.message)
}`,
    )
    const built = await Bun.build({ entrypoints: [entry], target: "node", outdir: directory, naming: "probe.mjs" })
    expect(built.success).toBe(true)
    const child = Bun.spawn(["node", path.join(directory, "probe.mjs")], { stdout: "pipe", timeout: 40_000 })
    const lines = (await new Response(child.stdout).text()).trim().split("\n")
    await rm(directory, { recursive: true, force: true })
    expect(lines).toHaveLength(runaway.length)
    for (const line of lines) expect(line).toContain("regular expression ran for more than")
  }, 60_000)

  test.each([
    'let s = "a".repeat(1000000); for (let i = 0; i < 10; i++) s = s + s; return s.length',
    'let s = "a".repeat(1000000); for (let i = 0; i < 10; i++) s += s; return s.length',
    'const s = "a".repeat(9000000); return `${s}${s}`.length',
    'const s = "a".repeat(9000000); return s.concat(s).length',
    'const s = "a".repeat(9000000); return [s, s].join("").length',
    'const s = "a".repeat(9000000); return String([s, s]).length',
    'return "a".repeat(100000).replaceAll("a", "b".repeat(1000)).length',
    'return "a".repeat(100000).replace(/a/g, "b".repeat(1000)).length',
    'const s = "a".repeat(9000000); return JSON.stringify([s, s]).length',
    "let a = [1, 2, 3, 4]; for (let i = 0; i < 24; i++) a = a.concat(a); return a.length",
    "let a = [1, 2, 3, 4]; for (let i = 0; i < 24; i++) a = [...a, ...a]; return a.length",
    "return Array.from({ length: 1000000000 }).length",
  ])("refuses an oversized allocation: %s", async (code) => {
    expect(await failure(code)).toContain("limit")
  })

  test("leaves ordinary regular expression and string work alone", async () => {
    const result = await run(
      'return ["ab12".replace(/(\\d+)/, "<$1>"), "a,b".split(/,/), /b/.test("abc"), "xx".replaceAll("x", "y")]',
    )
    expect(result).toMatchObject({ ok: true, value: ["ab<12>", ["a", "b"], true, "yy"] })
  })

  test("redacts Windows, UNC and POSIX paths in logs", async () => {
    const result = await run(
      'console.log("C:\\\\Users\\\\Jo Smith\\\\x.txt", "\\\\\\\\host\\\\share\\\\y", "/home/jo/z", "https://example.com/a"); return 1',
    )
    const logs = result.ok ? (result.logs ?? []).join("\n") : ""
    expect(logs).not.toContain("Smith")
    expect(logs).not.toContain("share")
    expect(logs).not.toContain("/home/jo")
    expect(logs).toContain("https://example.com/a")
  })
})

test("checking the size of a replacement leaves a sticky pattern where it was", async () => {
  const result = await run('return "aaa".replace(/a/y, "b")')
  expect(result.ok && result.value).toBe("baa")
})
