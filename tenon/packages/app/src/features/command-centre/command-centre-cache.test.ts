import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

test("AC-10 the Command Centre's vault and threads read through the page cache", () => {
  const source = readFileSync(path.join(import.meta.dir, "command-centre.tsx"), "utf8")
  expect(source.match(/createCachedResource\(\s*`command-centre\.(vault|threads):\$\{server\.key\}`/g)).toHaveLength(2)
  expect(source).not.toContain("createResource<CommandThread[]")
})
