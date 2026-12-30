export * as PublicWeb from "./public-web"

import { lookup } from "node:dns/promises"
import http from "node:http"
import https from "node:https"
import { isIP, type LookupFunction } from "node:net"
import { Readable } from "node:stream"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import { makeGlobalNode } from "../effect/app-node"
import { AddressGuard } from "./address-guard"

export const MAX_REDIRECTS = 10

export interface Options {
  readonly allow?: (address: string) => boolean
  readonly env?: Record<string, string | undefined>
  readonly resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>
}

export class Service extends Context.Service<Service, HttpClient.HttpClient>()("@tenon/PublicWeb") {}

export class BlockedAddressError extends Error {
  constructor(host: string) {
    super(`${host} is a private or local address, which this request may not reach`)
    this.name = "BlockedAddressError"
  }
}

export function make(options: Options = {}) {
  return HttpClient.make((request, url, signal) =>
    Effect.tryPromise({
      try: () => follow(url, request.method, request.headers, signal, options),
      catch: (cause) =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause,
            description: cause instanceof Error ? cause.message : String(cause),
          }),
        }),
    }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
  )
}

export const layerWith = (options: Options) => Layer.succeed(Service, make(options))

export const node = makeGlobalNode({ service: Service, layer: layerWith({}), deps: [] })

export function proxied(url: URL, env: Record<string, string | undefined>) {
  const names = url.protocol === "https:" ? ["HTTPS_PROXY", "ALL_PROXY"] : ["HTTP_PROXY", "ALL_PROXY"]
  if (!names.some((name) => env[name] || env[name.toLowerCase()])) return false
  const host = AddressGuard.bare(url.hostname)
  return !(env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => {
      if (entry === "*") return true
      const name = entry.replace(/:\d+$/, "").replace(/^\*?\./, "")
      return host === name || host.endsWith(`.${name}`)
    })
}

async function follow(
  start: URL,
  method: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
  options: Options,
) {
  if (method !== "GET" && method !== "HEAD") throw new Error(`Unsupported method ${method}`)
  let url = start
  let sent: Record<string, string> = { ...headers }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("URL must use http:// or https://")
    const response = await send(url, method, sent, signal, options)
    const location = response.headers.get("location")
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response
    await response.body?.cancel()
    const next = new URL(location, url)
    if (next.origin !== url.origin) {
      sent = Object.fromEntries(
        Object.entries(sent).filter(([name]) => !["authorization", "cookie", "host"].includes(name.toLowerCase())),
      )
    }
    url = next
  }
  throw new Error("Too many redirects")
}

function send(
  url: URL,
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  options: Options,
): Promise<Response> {
  const host = AddressGuard.bare(url.hostname)
  const allowed = (address: string) => options.allow?.(address) === true || !AddressGuard.isBlockedAddress(address)
  if (isIP(host) ? !allowed(host) : AddressGuard.isBlockedHost(host) && !options.allow) {
    return Promise.reject(new BlockedAddressError(host))
  }
  if (proxied(url, options.env ?? process.env)) return fetch(url, { method, headers, signal, redirect: "manual" })

  const resolve = options.resolve ?? ((name: string) => lookup(name, { all: true }))
  const checked: LookupFunction = (name, lookupOptions, callback) => {
    resolve(name).then(
      (addresses) => {
        if (!addresses.length || !addresses.every((item) => allowed(item.address))) {
          return callback(new BlockedAddressError(name), "")
        }
        if (lookupOptions.all) return callback(null, addresses)
        return callback(null, addresses[0].address, addresses[0].family)
      },
      (error: NodeJS.ErrnoException) => callback(error, ""),
    )
  }

  return new Promise((done, fail) => {
    const outgoing = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method,
        headers: { ...headers, "accept-encoding": "gzip, deflate, br" },
        lookup: checked,
        agent: false,
        signal,
      },
      (incoming) => done(toResponse(incoming, method)),
    )
    outgoing.on("error", fail)
    outgoing.end()
  })
}

function toResponse(incoming: http.IncomingMessage, method: string) {
  const status = incoming.statusCode ?? 502
  const headers = new Headers(
    Object.entries(incoming.headers).flatMap(([name, value]) =>
      value === undefined ? [] : [value].flat().map((item): [string, string] => [name, item]),
    ),
  )
  if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
    incoming.resume()
    return new Response(null, { status, headers })
  }
  const body = Readable.toWeb(decompressed(incoming)) as unknown as ReadableStream<Uint8Array>
  return new Response(body, { status, headers })
}

function decompressed(incoming: http.IncomingMessage): Readable {
  const encoding = incoming.headers["content-encoding"]?.toLowerCase()
  const inflater =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : undefined
  if (!inflater) return incoming
  incoming.on("error", (error) => inflater.destroy(error))
  inflater.on("close", () => incoming.destroy())
  return incoming.pipe(inflater)
}
