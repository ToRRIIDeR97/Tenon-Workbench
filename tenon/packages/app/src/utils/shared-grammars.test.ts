import { afterAll, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { shareGrammars } from "../../vite-shared-grammars.js"

const directory = await mkdtemp(join(tmpdir(), "tenon-grammars-"))
afterAll(() => rm(directory, { recursive: true, force: true }))

const files = {
  "css-AAAAAAAA.js": 'const lang=Object.freeze(JSON.parse(`{"name":"css"}`));var css=[lang];export{css as default};\n',
  "css-BBBBBBBB.js": 'const lang=Object.freeze(JSON.parse(`{"name":"css"}`)),css=[lang];export{css as default};\n',
  "vue-AAAAAAAA.js":
    'import css from"./css-AAAAAAAA.js";const lang=Object.freeze(JSON.parse(`{"name":"vue"}`));var vue=[...css,lang];export{vue as default};\n',
  "vue-BBBBBBBB.js":
    'import css from"./css-BBBBBBBB.js";const lang=Object.freeze(JSON.parse(`{"name":"vue"}`)),vue=[...css,lang];export{vue as default};\n',
  "ini-AAAAAAAA.js": 'const lang=Object.freeze(JSON.parse(`{"name":"ini"}`));var ini=[lang];export{ini as default};\n',
  "ini-BBBBBBBB.js": 'const lang=Object.freeze(JSON.parse(`{"name":"INI"}`));var ini=[lang];export{ini as default};\n',
  "page-AAAAAAAA.js": "document.title='a';export{page as default};\n",
  "page-BBBBBBBB.js": "document.title='a';export{page as default};\n",
}

test("a grammar bundled twice is stored once and keeps its value under both names", async () => {
  await writeFile(join(directory, "package.json"), '{"type":"module"}')
  for (const [name, code] of Object.entries(files)) await writeFile(join(directory, name), code)
  await writeFile(join(directory, "css-BBBBBBBB.js.map"), "{}")

  expect((await shareGrammars(directory)).sort()).toEqual(["css-BBBBBBBB.js", "vue-BBBBBBBB.js"])

  const vue = await import(join(directory, "vue-BBBBBBBB.js"))
  expect(vue.default).toEqual([{ name: "css" }, { name: "vue" }])
  expect(await readFile(join(directory, "ini-BBBBBBBB.js"), "utf8")).toBe(files["ini-BBBBBBBB.js"])
  expect(await readFile(join(directory, "page-BBBBBBBB.js"), "utf8")).toBe(files["page-BBBBBBBB.js"])
  expect(await stat(join(directory, "css-BBBBBBBB.js.map")).catch(() => undefined)).toBeUndefined()
  expect(await shareGrammars(directory)).toEqual([])
})
