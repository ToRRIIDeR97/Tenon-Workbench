export * as McpAuthProbe from "./auth-probe"

import type { McpAuth } from "./auth"

export type Need = "none" | "needs_auth" | "needs_client_registration"

export type ProbeInput = {
  clientId?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

const TIMEOUT_MS = 5_000
const REFRESH_MARGIN_SECONDS = 5 * 60

export async function probe(url: URL, input: ProbeInput = {}): Promise<Need> {
  const get = (target: string) => readJson(target, input.fetch ?? fetch, input.timeoutMs ?? TIMEOUT_MS)
  const resource = await firstFound(resourceMetadataUrls(url), get)
  const issuer = authorizationServer(resource)
  if (!issuer) return "none"
  if (input.clientId) return "needs_auth"
  const server = await firstFound(authorizationServerMetadataUrls(issuer), get)
  if (!server) return "needs_auth"
  return typeof server.registration_endpoint === "string" ? "needs_auth" : "needs_client_registration"
}

export function skip(input: {
  oauth: unknown
  headers?: Record<string, string>
  tokens?: McpAuth.Tokens
  now: number
}) {
  if (input.oauth === false) return true
  if (Object.keys(input.headers ?? {}).some((name) => name.toLowerCase() === "authorization")) return true
  if (!input.tokens) return false
  if (input.tokens.refreshToken) return true
  return !input.tokens.expiresAt || input.tokens.expiresAt > input.now / 1000
}

export function expiring(tokens: McpAuth.Tokens, now: number) {
  return !!tokens.expiresAt && tokens.expiresAt - now / 1000 < REFRESH_MARGIN_SECONDS
}

export function resourceMetadataUrls(url: URL) {
  const path = url.pathname.replace(/\/+$/, "")
  return [
    ...(path ? [`${url.origin}/.well-known/oauth-protected-resource${path}`] : []),
    `${url.origin}/.well-known/oauth-protected-resource`,
  ]
}

export function authorizationServerMetadataUrls(issuer: string) {
  const url = URL.parse(issuer)
  if (!url) return []
  const path = url.pathname.replace(/\/+$/, "")
  if (!path)
    return [`${url.origin}/.well-known/oauth-authorization-server`, `${url.origin}/.well-known/openid-configuration`]
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ]
}

export type Client = { clientId: string; clientSecret?: string }

export function client(
  url: URL,
  oauth: { clientId?: string; clientSecret?: string } | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Client | undefined {
  if (oauth?.clientId) return { clientId: oauth.clientId, clientSecret: oauth.clientSecret }
  const clientId = env.TENON_GOOGLE_CLIENT_ID?.trim()
  if (!clientId || !url.hostname.endsWith(".googleapis.com")) return undefined
  return { clientId, clientSecret: env.TENON_GOOGLE_CLIENT_SECRET?.trim() || undefined }
}

export function withOfflineAccess(url: URL) {
  if (url.hostname !== "accounts.google.com") return url
  const next = new URL(url)
  next.searchParams.set("access_type", "offline")
  next.searchParams.set("prompt", "consent")
  return next
}

function authorizationServer(metadata: Record<string, unknown> | undefined) {
  const servers = metadata?.authorization_servers
  if (!Array.isArray(servers)) return undefined
  return servers.find((server): server is string => typeof server === "string" && server.length > 0)
}

async function firstFound(
  urls: ReadonlyArray<string>,
  get: (url: string) => Promise<Record<string, unknown> | undefined>,
) {
  for (const url of urls) {
    const found = await get(url)
    if (found) return found
  }
  return undefined
}

async function readJson(url: string, fetcher: typeof fetch, timeoutMs: number) {
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => undefined)
  if (!response?.ok) return undefined
  const body: unknown = await response.json().catch(() => undefined)
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined
}
