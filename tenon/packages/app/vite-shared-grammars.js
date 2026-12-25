import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

const CHUNK = /^(.+)-[\w-]{8}\.js$/
const IMPORT = /import(?:\s*[\w$]+\s*from)?\s*"\.\/([^"]+)";?/g
const DATA_ONLY =
  /^(?:import(?:\s*[\w$]+\s*from)?\s*"\.\/[^"]+";?)*(?:const|var)\s[\w$]+=Object\.freeze\(JSON\.parse\([\s\S]*;export\{[\w$]+ as default\};\s*$/

const chunkName = (file) => CHUNK.exec(file)?.[1]
const withoutMapLink = (code) => code.replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, "\n")

export function grammarShape(code) {
  const source = withoutMapLink(code)
  if (!DATA_ONLY.test(source)) return undefined
  return source
    .replace(IMPORT, (statement, file) => statement.replace(file, chunkName(file) ?? file))
    .replace(/;(?:const|var) (?=[\w$]+=(?:\[|Object\.freeze\())/g, ",")
    .replace(/(^|;)(?:const|var) (?=[\w$]+=Object\.freeze\()/, "$1var ")
    .trim()
}

export async function shareGrammars(directory) {
  const groups = new Map()
  for (const file of (await readdir(directory)).sort()) {
    const name = chunkName(file)
    if (name) groups.set(name, [...(groups.get(name) ?? []), file])
  }
  const shared = []
  for (const files of groups.values()) {
    if (files.length < 2) continue
    const first = new Map()
    for (const file of files) {
      const shape = grammarShape(await readFile(join(directory, file), "utf8"))
      if (shape === undefined) continue
      const original = first.get(shape)
      if (!original) {
        first.set(shape, file)
        continue
      }
      await writeFile(join(directory, file), `export{default}from"./${original}";\n`)
      await rm(join(directory, `${file}.map`), { force: true })
      shared.push(file)
    }
  }
  return shared
}

export const sharedGrammars = {
  name: "tenon:shared-grammars",
  apply: "build",
  async writeBundle(options, bundle) {
    if (!options.dir) return
    const directories = new Set(
      Object.keys(bundle)
        .filter((file) => file.endsWith(".js"))
        .map((file) => join(options.dir, file, "..")),
    )
    for (const directory of directories) await shareGrammars(directory)
  },
}
