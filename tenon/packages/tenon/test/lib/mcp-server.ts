export type Rule = {
  on: string
  times?: number
  needs?: string
  delay?: number
  status?: number
  headers?: Record<string, string>
  body?: string
  hold?: boolean
  push?: string[]
  lines?: string[]
  exit?: boolean
}
export type Script = { stdio?: boolean; rules: Rule[] }

const KEPT = ["authorization", "accept", "content-type", "last-event-id", "mcp-session-id", "mcp-protocol-version"]

export function playScript(script: Script) {
  const rules = script.rules.map((rule) => ({ ...rule }))
  const requests: unknown[] = []
  const held = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const encoder = new TextEncoder()
  const http: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request): Promise<Response> {
      const url = new URL(request.url)
      const text = await request.text()
      const isRpc = request.method === "POST" && request.headers.get("content-type") === "application/json"
      const message = isRpc ? JSON.parse(text) : undefined
      const isMessage = message?.jsonrpc === "2.0"
      const place = `${request.method} ${url.pathname}`
      const keys = isMessage ? [`rpc:${message.method ?? "reply"}`, place] : [place]
      const headers = Object.fromEntries(
        [...request.headers].filter(([name]) => KEPT.includes(name) || name.startsWith("x-")).toSorted(),
      )
      requests.push({ on: `${request.method} ${url.pathname}${url.search}`, headers, body: message ?? text })
      const rule = rules.find(
        (rule) =>
          keys.includes(rule.on) &&
          rule.times !== 0 &&
          (rule.needs === undefined || rule.needs === (request.headers.get("authorization") ?? "")),
      )
      if (!rule) return new Response("no such place", { status: 404 })
      if (rule.times) rule.times--
      if (rule.delay) await Bun.sleep(rule.delay)
      const base: string = `http://127.0.0.1:${http.port}`
      const fill = (text: string) =>
        text.replaceAll("$BASE", base).replaceAll("$ID", JSON.stringify(message?.id ?? null))
      for (const item of rule.push ?? [])
        for (const stream of held) {
          try {
            stream.enqueue(encoder.encode(fill(item)))
          } catch {
            held.delete(stream)
          }
        }
      const filled = Object.entries(rule.headers ?? {}).map(([name, value]) => [name, fill(value)] as [string, string])
      const init = { status: rule.status ?? 200, headers: filled }
      if (!rule.hold) return new Response(fill(rule.body ?? ""), init)
      let own: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          own = controller
          held.add(controller)
          controller.enqueue(encoder.encode(fill(rule.body ?? "") || ":\n"))
        },
        cancel() {
          held.delete(own)
        },
      })
      return new Response(body, init)
    },
  })
  return {
    base: `http://127.0.0.1:${http.port}`,
    requests,
    stop: () => http.stop(true),
  }
}
