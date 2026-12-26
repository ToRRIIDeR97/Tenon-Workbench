import assert from "node:assert/strict"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { pathToFileURL } from "node:url"
import { crc32 } from "node:zlib"
import { loadServerScript } from "./server-script.ts"

const root = await mkdtemp(join(tmpdir(), "tenon-server-script-"))
after(() => rm(root, { recursive: true, force: true }))

const source = (greeting: string) => `System.register(["node:path","node:os"],(function(exports,module){"use strict";
var basename,late;
return {setters:[function(m){basename=m.basename},null],execute:async function(){
exports({hello:hello,url:module.meta.url});
await Promise.resolve();
const os=exports("late",late=await module.import("node:os"));
function hello(name){return ${JSON.stringify(greeting)}+basename(name)}
}}}));`

const cacheName = (code: string) => `server-${process.arch}-${crc32(code).toString(16)}.bin`

type Script = { hello: (name: string) => string; url: string; late: typeof import("node:os") }

void test("runs the bundled server and reuses its compiled code on the next start", async () => {
  const file = join(root, "server.js")
  const cache = join(root, "compile-cache")
  await writeFile(file, source("hello "))

  const first = await loadServerScript<Script>(file, cache)
  assert.equal(first.reusedCode, false)
  assert.equal(first.exports.hello("/a/b"), "hello b")
  assert.equal(first.exports.url, pathToFileURL(file).href)
  assert.equal(typeof first.exports.late.homedir, "function")
  assert.equal("System" in globalThis, false)
  await first.saveCode()

  const second = await loadServerScript<Script>(file, cache)
  assert.equal(second.reusedCode, true)
  assert.equal(second.exports.hello("/a/b"), "hello b")
})

void test("a changed server or damaged cache compiles again and leaves one cache file", async () => {
  const file = join(root, "changed.js")
  const cache = join(root, "changed-cache")
  await writeFile(file, source("one "))
  await (await loadServerScript<Script>(file, cache)).saveCode()

  await writeFile(file, source("two "))
  const changed = await loadServerScript<Script>(file, cache)
  assert.equal(changed.reusedCode, false)
  assert.equal(changed.exports.hello("/a/b"), "two b")
  await changed.saveCode()
  assert.deepEqual(await readdir(cache), [cacheName(source("two "))])

  await writeFile(file, source("three "))
  await writeFile(join(cache, cacheName(source("three "))), "damaged")
  const damaged = await loadServerScript<Script>(file, cache)
  assert.equal(damaged.reusedCode, false)
  assert.equal(damaged.exports.hello("/a/b"), "three b")
})
