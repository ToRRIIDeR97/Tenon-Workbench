import { describe, expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { Effect } from "effect"
import { HttpClientRequest } from "effect/http"
import { AddressGuard } from "@tenon/core/net/address-guard"
import { PublicWeb } from "@tenon/core/net/public-web"

const get = (url: string, options: PublicWeb.Options = {}) =>
  Effect.runPromise(
    PublicWeb.make({ env: {}, ...options })
      .execute(HttpClientRequest.get(url))
      .pipe(
        Effect.flatMap((response) => response.text),
        Effect.map((text) => ({ text })),
        Effect.catch((error) => Effect.succeed({ error: String(error) })),
      ),
  )

const serve = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname
      if (path === "/away") return new Response("", { status: 302, headers: { location: "http://10.1.2.3/" } })
      if (path === "/packed") {
        return new Response(gzipSync("packed text"), { headers: { "content-encoding": "gzip" } })
      }
      return new Response("local")
    },
  })

describe("AddressGuard", () => {
  test.each([
    "127.0.0.1",
    "10.0.0.8",
    "172.31.255.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fd00:ec2::254",
    "fe80::1%eth0",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::a00:1",
    "2002:c0a8:101::1",
    "not-an-address",
  ])("blocks %s", (address) => {
    expect(AddressGuard.isBlockedAddress(address)).toBe(true)
  })

  test.each(["1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"])(
    "allows %s",
    (address) => {
      expect(AddressGuard.isBlockedAddress(address)).toBe(false)
    },
  )

  test("blocks local names and literals in any URL spelling", () => {
    for (const url of ["http://localhost/", "http://dev.localhost./", "http://0x7f.1/", "http://[::ffff:10.0.0.1]/"]) {
      expect(AddressGuard.isBlockedHost(new URL(url).hostname)).toBe(true)
    }
    expect(AddressGuard.isBlockedHost("example.com")).toBe(false)
  })
})

describe("PublicWeb", () => {
  test("refuses a name that resolves to a private address, and connects to the checked one", async () => {
    const server = serve()
    const resolve = async () => [{ address: "127.0.0.1", family: 4 }]
    expect(await get(`http://rebind.invalid:${server.port}/`, { resolve })).toMatchObject({
      error: expect.stringContaining("private or local"),
    })
    expect(
      await get(`http://rebind.invalid:${server.port}/`, { resolve, allow: (address) => address === "127.0.0.1" }),
    ).toEqual({ text: "local" })
    expect(
      await get(`http://127.0.0.1:${server.port}/packed`, { allow: (address) => address === "127.0.0.1" }),
    ).toEqual({ text: "packed text" })
    await server.stop(true)
  })

  test("checks every redirect hop", async () => {
    const server = serve()
    expect(
      await get(`http://127.0.0.1:${server.port}/away`, { allow: (address) => address === "127.0.0.1" }),
    ).toMatchObject({ error: expect.stringContaining("10.1.2.3") })
    await server.stop(true)
  })

  test("refuses literal private hosts through a proxy too", async () => {
    const env = { HTTP_PROXY: "http://proxy.invalid:3128" }
    expect(PublicWeb.proxied(new URL("http://example.com/"), env)).toBe(true)
    expect(PublicWeb.proxied(new URL("http://api.corp.test/"), { ...env, NO_PROXY: ".corp.test" })).toBe(false)
    expect(await get("http://192.168.0.1/", { env })).toMatchObject({
      error: expect.stringContaining("private or local"),
    })
    expect(await get("http://localhost:1234/", { env })).toMatchObject({
      error: expect.stringContaining("private or local"),
    })
  })
})
