import { describe, expect, test } from "bun:test"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { LayerNode } from "@tenon/core/effect/layer-node"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { MCP } from "../../src/mcp/index"
import { McpAuthProbe } from "../../src/mcp/auth-probe"
import { McpAuth } from "../../src/mcp/auth"
import { HarnessForwardedMcp } from "@tenon/core/harness/forwarded-mcp"

const it = testEffect(LayerNode.compile(LayerNode.group([MCP.node, McpAuth.node])))

const protectedServer = (options: { registration: boolean }) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const protocol = new Server({ name: "protected", version: "1.0.0" }, { capabilities: { tools: {} } })
      protocol.setRequestHandler(ListToolsRequestSchema, () => Promise.resolve({ tools: [] }))
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      })
      await protocol.connect(transport)
      const http = Bun.serve({
        port: 0,
        fetch(request) {
          const url = new URL(request.url)
          if (url.pathname === "/.well-known/oauth-protected-resource/mcp")
            return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [`${url.origin}/`] })
          if (url.pathname === "/.well-known/oauth-authorization-server")
            return Response.json({
              issuer: `${url.origin}/`,
              authorization_endpoint: `${url.origin}/authorize`,
              token_endpoint: `${url.origin}/token`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              ...(options.registration ? { registration_endpoint: `${url.origin}/register` } : {}),
            })
          if (url.pathname === "/mcp") return transport.handleRequest(request)
          return new Response("not found", { status: 404 })
        },
      })
      return {
        url: new URL("/mcp", http.url).toString(),
        close: async () => {
          await http.stop(true)
          await protocol.close()
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )

describe("mcp.auth-probe", () => {
  it.instance("a server that publishes OAuth metadata without registration needs a client", () =>
    Effect.gen(function* () {
      const server = yield* protectedServer({ registration: false })
      const mcp = yield* MCP.Service
      const result = yield* mcp.add("needs-client", { type: "remote", url: server.url })
      expect(result.status).toMatchObject({ "needs-client": { status: "needs_client_registration" } })
    }),
  )

  it.instance("a server whose authorization server registers clients needs sign-in", () =>
    Effect.gen(function* () {
      const server = yield* protectedServer({ registration: true })
      const mcp = yield* MCP.Service
      const result = yield* mcp.add("needs-sign-in", { type: "remote", url: server.url })
      expect(result.status).toMatchObject({ "needs-sign-in": { status: "needs_auth" } })
    }),
  )

  it.instance("a configured client ID turns a missing registration into sign-in", () =>
    Effect.gen(function* () {
      const server = yield* protectedServer({ registration: false })
      const mcp = yield* MCP.Service
      const result = yield* mcp.add("with-client", {
        type: "remote",
        url: server.url,
        oauth: { clientId: "client-id", clientSecret: "client-secret" },
      })
      expect(result.status).toMatchObject({ "with-client": { status: "needs_auth" } })
    }),
  )

  it.instance("signing in to a server that lets anyone connect still asks the provider for consent", () =>
    Effect.gen(function* () {
      const server = yield* protectedServer({ registration: false })
      const mcp = yield* MCP.Service
      yield* mcp.add("open-but-protected", {
        type: "remote",
        url: server.url,
        oauth: { clientId: "client-id", clientSecret: "client-secret", callbackPort: 19977 },
      })
      const result = yield* mcp.startAuth("open-but-protected")
      const authorization = new URL(result.authorizationUrl)
      expect(authorization.pathname).toBe("/authorize")
      expect(authorization.searchParams.get("client_id")).toBe("client-id")
      expect(authorization.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:19977/mcp/oauth/callback")
    }),
  )

  it.instance("a saved, unexpired sign-in is handed to the harnesses as a bearer token", () =>
    Effect.gen(function* () {
      const auth = yield* McpAuth.Service
      yield* MCP.Service
      const url = "https://drivemcp.googleapis.com/mcp/v1"
      yield* auth.updateTokens(
        "forwarded-drive",
        { accessToken: "saved-token", expiresAt: Date.now() / 1000 + 3600 },
        url,
      )
      const forwarded = yield* HarnessForwardedMcp.withSignIn([
        ["forwarded-drive", { type: "remote", url }],
        ["never-signed-in", { type: "remote", url: "https://mcp.example.com/mcp" }],
      ])
      expect(forwarded[0][1]).toMatchObject({ headers: { Authorization: "Bearer saved-token" } })
      expect(forwarded[1][1]).not.toHaveProperty("headers")
    }),
  )

  it.instance("an Authorization header skips the probe", () =>
    Effect.gen(function* () {
      const server = yield* protectedServer({ registration: false })
      const mcp = yield* MCP.Service
      const result = yield* mcp.add("with-header", {
        type: "remote",
        url: server.url,
        headers: { Authorization: "Bearer token" },
      })
      expect(result.status).toMatchObject({ "with-header": { status: "connected" } })
    }),
  )
})

describe("McpAuthProbe", () => {
  test("resource metadata is looked up at the path form first, then the root", () => {
    expect(McpAuthProbe.resourceMetadataUrls(new URL("https://drivemcp.googleapis.com/mcp/v1"))).toEqual([
      "https://drivemcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1",
      "https://drivemcp.googleapis.com/.well-known/oauth-protected-resource",
    ])
    expect(McpAuthProbe.resourceMetadataUrls(new URL("https://example.com/"))).toEqual([
      "https://example.com/.well-known/oauth-protected-resource",
    ])
  })

  test("authorization server metadata covers OAuth and OpenID locations", () => {
    expect(McpAuthProbe.authorizationServerMetadataUrls("https://accounts.google.com/")).toEqual([
      "https://accounts.google.com/.well-known/oauth-authorization-server",
      "https://accounts.google.com/.well-known/openid-configuration",
    ])
    expect(McpAuthProbe.authorizationServerMetadataUrls("https://auth.example.com/tenant")).toEqual([
      "https://auth.example.com/.well-known/oauth-authorization-server/tenant",
      "https://auth.example.com/.well-known/openid-configuration/tenant",
      "https://auth.example.com/tenant/.well-known/openid-configuration",
    ])
  })

  test("a live or refreshable token skips the probe and an expired one does not", () => {
    const now = 1_000_000_000
    expect(McpAuthProbe.skip({ oauth: undefined, now })).toBe(false)
    expect(McpAuthProbe.skip({ oauth: false, now })).toBe(true)
    expect(McpAuthProbe.skip({ oauth: undefined, headers: { authorization: "Bearer x" }, now })).toBe(true)
    expect(McpAuthProbe.skip({ oauth: undefined, tokens: { accessToken: "a", expiresAt: now / 1000 + 60 }, now })).toBe(
      true,
    )
    expect(McpAuthProbe.skip({ oauth: undefined, tokens: { accessToken: "a", expiresAt: now / 1000 - 60 }, now })).toBe(
      false,
    )
    expect(
      McpAuthProbe.skip({
        oauth: undefined,
        tokens: { accessToken: "a", refreshToken: "r", expiresAt: now / 1000 - 60 },
        now,
      }),
    ).toBe(true)
  })

  test("Google MCP servers use Tenon's built-in Google client unless the entry names its own", () => {
    const env = { TENON_GOOGLE_CLIENT_ID: "built-in.apps.googleusercontent.com", TENON_GOOGLE_CLIENT_SECRET: "s" }
    const drive = new URL("https://drivemcp.googleapis.com/mcp/v1")
    expect(McpAuthProbe.client(drive, undefined, env)).toEqual({
      clientId: "built-in.apps.googleusercontent.com",
      clientSecret: "s",
    })
    expect(McpAuthProbe.client(drive, { clientId: "own", clientSecret: "x" }, env)).toEqual({
      clientId: "own",
      clientSecret: "x",
    })
    expect(McpAuthProbe.client(drive, undefined, {})).toBeUndefined()
    expect(McpAuthProbe.client(new URL("https://mcp.linear.app/mcp"), undefined, env)).toBeUndefined()
    expect(McpAuthProbe.client(new URL("https://evil.example/googleapis.com"), undefined, env)).toBeUndefined()
  })

  test("a token is renewed in its last five minutes", () => {
    const now = 1_000_000_000
    expect(McpAuthProbe.expiring({ accessToken: "a", expiresAt: now / 1000 + 3600 }, now)).toBe(false)
    expect(McpAuthProbe.expiring({ accessToken: "a", expiresAt: now / 1000 + 120 }, now)).toBe(true)
    expect(McpAuthProbe.expiring({ accessToken: "a" }, now)).toBe(false)
  })

  test("Google sign-in asks for offline access so the token refreshes", () => {
    const google = McpAuthProbe.withOfflineAccess(new URL("https://accounts.google.com/o/oauth2/v2/auth?client_id=x"))
    expect(google.searchParams.get("access_type")).toBe("offline")
    expect(google.searchParams.get("prompt")).toBe("consent")
    const other = McpAuthProbe.withOfflineAccess(new URL("https://auth.example.com/authorize"))
    expect(other.searchParams.has("access_type")).toBe(false)
  })

  test("a network failure leaves the server as it is", async () => {
    const offline: typeof fetch = Object.assign(() => Promise.reject(new Error("offline")), {
      preconnect: fetch.preconnect,
    })
    expect(await McpAuthProbe.probe(new URL("https://example.com/mcp"), { fetch: offline })).toBe("none")
  })
})
