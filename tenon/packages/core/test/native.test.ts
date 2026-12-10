import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { createTwoFilesPatch } from "diff"
import { Native } from "../src/native"
import { tmpdir } from "./fixture/tmpdir"

const fullContext = 2_147_483_647

describe("Native.diffUnified", () => {
  test("matches the JavaScript patch and counts for a modification", () => {
    const before = "one\ntwo\nthree\n"
    const after = "one\nTWO\nthree\nfour\n"
    expect(Native.diffUnified("file.ts", before, after)).toEqual({
      patch: createTwoFilesPatch("file.ts", "file.ts", before, after),
      additions: 2,
      deletions: 1,
    })
  })

  test("includes every line when given the full context sentinel", () => {
    const before = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`)
      .join("\n")
      .concat("\n")
    const after = before.replace("line 20", "line twenty")
    expect(Native.diffUnified("plan.txt", before, after, fullContext)).toEqual({
      patch: createTwoFilesPatch("plan.txt", "plan.txt", before, after, undefined, undefined, { context: fullContext }),
      additions: 1,
      deletions: 1,
    })
  })

  test("returns headers only for identical files", () => {
    const text = "same\ncontent\n"
    expect(Native.diffUnified("same.txt", text, text)).toEqual({
      patch: createTwoFilesPatch("same.txt", "same.txt", text, text),
      additions: 0,
      deletions: 0,
    })
  })

  test("handles empty content", () => {
    expect(Native.diffUnified("empty.txt", "", "")).toEqual({
      patch: createTwoFilesPatch("empty.txt", "empty.txt", "", ""),
      additions: 0,
      deletions: 0,
    })
    expect(Native.diffUnified("added.txt", "", "first\nsecond\n")).toEqual({
      patch: createTwoFilesPatch("added.txt", "added.txt", "", "first\nsecond\n"),
      additions: 2,
      deletions: 0,
    })
    expect(Native.diffUnified("removed.txt", "first\nsecond\n", "")).toEqual({
      patch: createTwoFilesPatch("removed.txt", "removed.txt", "first\nsecond\n", ""),
      additions: 0,
      deletions: 2,
    })
  })
})

describe("Native.diffBatch", () => {
  test("batches the same results as diffUnified", () => {
    const items = [
      { fileName: "a.ts", oldText: "a\n", newText: "b\n", contextLines: 4 },
      { fileName: "b.ts", oldText: "", newText: "created\n", contextLines: 4 },
      { fileName: "c.ts", oldText: "same\n", newText: "same\n", contextLines: fullContext },
    ]
    expect(Native.diffBatch(items)).toEqual(
      items.map((item) => ({
        fileName: item.fileName,
        ...Native.diffUnified(item.fileName, item.oldText, item.newText, item.contextLines),
      })),
    )
  })
})

test.skipIf(!Native.available())("the native addon produces the unified diff contract", () => {
  expect(Native.diffUnified("file.ts", "before\n", "after\n")).toEqual({
    patch: createTwoFilesPatch("file.ts", "file.ts", "before\n", "after\n"),
    additions: 1,
    deletions: 1,
  })
})

describe.skipIf(!Native.available())("Native.indexWorkspace", () => {
  test("lists files off the event loop, sorted, honouring .gitignore and the limit", async () => {
    await using tmp = await tmpdir()
    await Promise.all(
      [".gitignore", "b/two.ts", "a/one.ts", "a/deep/three.ts", "skip.log", ".hidden"].map(async (file) => {
        await fs.mkdir(path.dirname(path.join(tmp.path, file)), { recursive: true })
        await fs.writeFile(path.join(tmp.path, file), file === ".gitignore" ? "*.log\n" : file)
      }),
    )
    const pending = Native.indexWorkspace(tmp.path)
    expect(pending).toBeInstanceOf(Promise)
    expect(await pending).toEqual({
      files: ["a/deep/three.ts", "a/one.ts", "b/two.ts"],
      directories: ["a/", "a/deep/", "b/"],
    })
    expect((await Native.indexWorkspace(tmp.path, 2))?.files).toHaveLength(2)
  })
})

describe.skipIf(!Native.available())("Native.runProcess", () => {
  test("runs git with stdin, env and cwd", async () => {
    await using dir = await tmpdir()
    const result = await Native.runProcess("git", ["hash-object", "--stdin"], {
      cwd: dir.path,
      env: { PATH: process.env.PATH ?? "" },
      stdin: Buffer.from("hello\n"),
    })
    expect(result.code).toBe(0)
    expect(result.stdout.toString().trim()).toBe("ce013625030ba8dba906f756967f9e9ca394464a")
  })

  test("reports failures without throwing", async () => {
    const result = await Native.runProcess("git", ["definitely-not-a-command"])
    expect(result.code).not.toBe(0)
    expect(result.stderr.length).toBeGreaterThan(0)
  })

  test("rejects when the binary is missing", async () => {
    await expect(Native.runProcess("tenon-missing-binary", [])).rejects.toThrow()
  })

  test("is not used under Bun", () => {
    expect(Native.canRunProcess()).toBe(false)
  })
})
