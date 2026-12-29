import { expect, test } from "bun:test"
import { rendererContentPolicy } from "./renderer-policy"

const directive = (policy: string, name: string) =>
  policy
    .split("; ")
    .find((item) => item.startsWith(`${name} `))
    ?.split(" ")
    .slice(1)

test("the packaged renderer runs only its own scripts", () => {
  const policy = rendererContentPolicy({ dev: false, fileScheme: "tenon-file" })
  expect(directive(policy, "script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"])
  expect(directive(policy, "default-src")).toEqual(["'self'"])
  expect(directive(policy, "object-src")).toEqual(["'none'"])
  expect(directive(policy, "frame-src")).toContain("tenon-preview:")
  expect(directive(policy, "connect-src")).toContain("data:")
})

test("the dev server may inject its reload scripts", () => {
  const policy = rendererContentPolicy({ dev: true, fileScheme: "tenon-file" })
  expect(directive(policy, "script-src")).toContain("'unsafe-inline'")
})
