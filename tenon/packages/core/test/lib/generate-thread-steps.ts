export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Step = { now: number; op: string; [key: string]: Json }
export type StoredEvent = { id: string; type: string; seq: number; aggregateID: string; data: Json }

type Record_ = { [key: string]: Json }

const threads = ["ses_one", "ses_two", "ses_three"]
const words = [
  "",
  "plain",
  'quote " and \\ slash',
  "tab\tline\nend\r",
  "emoji 🧵",
  "ctrl \u0001\u007f",
  "é漢字",
  "</a>",
]
const keys = ["a", "b", "10", "2", "0", "__proto__", "", "long key", "é", "type", "toString"]
const numbers = [0, 1, 2, 7, 15, 1000, 0.5, 1.25, 0.1, -3, 1e15 + 0.5, 1e-7, 123456789012]
const harnesses = ["opencode", "claude-code", "codex"]

export function randomFrom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

export function generator(seed: number) {
  let eventCount = 0
  let messageCount = 0
  let now = 1_790_000_000_000
  const messages = ["msg_none"]
  const assistants = ["msg_none"]
  const legacyMessages = ["msg_v0"]
  const items = ["item_none"]
  const calls = ["call_none"]
  const texts = ["text_none"]
  const thoughts = ["thought_none"]
  const shells = ["shell_none"]
  const inputs = ["msg_none"]
  const prompts = new Map<string, Record_>()

  const random = randomFrom(seed)
  const below = (limit: number) => Math.floor(random() * limit)
  const chance = (odds: number) => random() < odds
  const pick = <T>(list: readonly T[]) => list[below(list.length)] as T
  const recent = <T>(list: readonly T[]) => (chance(0.85) ? list[list.length - 1] : pick(list)) as T
  const list = <T>(limit: number, make: () => T) => Array.from({ length: below(limit + 1) }, make)
  const maybe = (key: string, make: () => Json, odds = 0.5): Record_ => (chance(odds) ? { [key]: make() } : {})
  const text = () => pick(words) + (chance(0.3) ? String(below(100)) : "")
  const number = () => pick(numbers)
  const natural = () => pick([0, 1, 2, 7, 1000, 123456789012])
  const anything = (depth = 0): Json => {
    const kind = below(depth > 2 ? 4 : 6)
    if (kind === 0) return null
    if (kind === 1) return chance(0.5)
    if (kind === 2) return number()
    if (kind === 3) return text()
    if (kind === 4) return list(3, () => anything(depth + 1))
    return record(() => anything(depth + 1))
  }
  const record = (make: () => Json): Record_ =>
    JSON.parse(`{${list(4, () => `${JSON.stringify(pick(keys))}:${JSON.stringify(make())}`).join(",")}}`)
  const unknowns = () => record(() => anything(1))
  const providerMetadata = () => record(unknowns)
  const fresh = (pool: string[], prefix = "msg_") => {
    if (pool.length > 1 && chance(0.04)) return pick(pool)
    const id = `${prefix}${++messageCount}`
    pool.push(id)
    return id
  }
  const time = () => (chance(0.05) ? pick([0, -5, 1.5, -1.5, 8.64e15]) : now - below(1000))
  const model = (): Record_ => ({ id: text(), providerID: text(), ...maybe("variant", text) })
  const selection = (): Record_ => ({
    id: text(),
    ...maybe("reasoningEffort", text),
    ...maybe("serviceTier", text),
  })
  const source = (): Record_ => ({ start: number(), end: number(), text: text() })
  const attachment = (): Record_ => ({
    mime: text(),
    uri: text(),
    ...maybe("name", text),
    ...maybe("description", text),
    ...maybe("source", source),
  })
  const prompt = (): Record_ => ({
    ...maybe("agents", () => list(2, () => ({ name: text(), ...maybe("source", source) })), 0.3),
    text: text(),
    ...maybe("files", () => list(2, attachment), 0.3),
  })
  const content = () =>
    list(
      3,
      (): Json =>
        chance(0.6)
          ? { type: "text", text: text() }
          : { type: "file", uri: text(), mime: text(), ...maybe("name", text) },
    )
  const cache = (): Record_ => ({ write: number(), read: number() })
  const tokens = (): Record_ => ({ output: number(), input: number(), reasoning: number(), cache: cache() })
  const failure = (): Record_ => ({ type: "unknown", message: text() })
  const provider = (): Record_ => ({ ...maybe("metadata", providerMetadata), executed: chance(0.3) })
  const backgroundProvider = (): Record_ =>
    chance(0.7)
      ? provider()
      : { executed: true, metadata: { background: { state: pick(["running", "completed"]), pid: 4 } } }
  const delivery = () => pick(["steer", "queue"])
  const diff = (): Record_ => ({
    ...maybe("file", text),
    ...maybe("patch", text),
    additions: number(),
    deletions: number(),
    ...maybe("status", () => pick(["added", "deleted", "modified"])),
  })
  const legacyTokens = (): Record_ => ({ ...maybe("total", number), ...tokens() })

  const metadata = (): Record_ => ({
    ...unknowns(),
    ...maybe("harnessInstanceID", () => pick<Json>([...harnesses, null])),
    ...maybe("harnessModel", selection),
    ...maybe("harnessRevision", () => pick<Json>([1, 4, "2", null])),
    ...maybe("harnessContinuation", text, 0.3),
    ...maybe(
      "harnessContinuations",
      () =>
        pick<Json>([
          {},
          "text",
          { codex: { nativeID: "native", lastSeenMessageID: "msg_seen" }, opencode: 3 },
          { codex: { nativeID: "native", lastSeenMessageID: 4 } },
        ]),
      0.4,
    ),
  })
  const thread = (id: string): Record_ => ({
    title: text(),
    id,
    slug: text(),
    projectID: chance(0.97) ? "project" : "missing",
    ...maybe("workspaceID", () => pick(["wrk_one", "wrk_other"]), 0.3),
    directory: chance(0.97) ? pick(["/work", "/work/a b", ""]) : "relative",
    ...maybe("path", () => pick(["", "sub/dir", "back\\slash"])),
    ...maybe("parentID", () => pick(threads), 0.3),
    ...maybe(
      "summary",
      () => ({
        files: number(),
        additions: number(),
        deletions: number(),
        ...maybe("diffs", () => list(2, diff)),
      }),
      0.4,
    ),
    ...maybe("cost", number),
    ...maybe("tokens", tokens),
    ...maybe("share", () => ({ url: text() }), 0.3),
    ...maybe("agent", text),
    ...maybe("model", model),
    version: text(),
    ...maybe("metadata", metadata, 0.7),
    time: {
      updated: natural(),
      created: natural(),
      ...maybe("compacting", natural, 0.3),
      ...maybe("archived", number, 0.3),
    },
    ...maybe(
      "permission",
      () => list(2, () => ({ permission: text(), pattern: text(), action: pick(["allow", "deny", "ask"]) })),
      0.3,
    ),
    ...maybe(
      "revert",
      () => ({
        ...maybe("diff", text),
        ...maybe("snapshot", text),
        ...maybe("partID", () => "prt_1"),
        messageID: chance(0.95) ? "msg_1" : "msgold",
      }),
      0.3,
    ),
  })
  const span = (): Record_ => ({ start: natural(), ...maybe("end", natural) })
  const apiFailure = (): Record_ => ({
    message: text(),
    ...maybe("statusCode", natural),
    isRetryable: chance(0.5),
    ...maybe("responseHeaders", () => record(text)),
    ...maybe("responseBody", text),
    ...maybe("metadata", () => record(text)),
  })
  const legacyFailure = (): Json =>
    pick<() => Json>([
      () => ({ name: "ProviderAuthError", data: { providerID: text(), message: text() } }),
      () => ({ name: "UnknownError", data: { message: text(), ...maybe("ref", text) } }),
      () => ({ name: "MessageOutputLengthError", data: {} }),
      () => ({ name: "MessageAbortedError", data: { message: text() } }),
      () => ({ name: "StructuredOutputError", data: { message: text(), retries: natural() } }),
      () => ({ name: "ContextOverflowError", data: { message: text(), ...maybe("responseBody", text) } }),
      () => ({ name: "ContentFilterError", data: { message: text() } }),
      () => ({ name: "APIError", data: apiFailure() }),
    ])()
  const legacyMessage = (sessionID: string): Record_ => {
    const id = chance(0.6) ? fresh(legacyMessages, "msg_v") : pick(legacyMessages)
    if (chance(0.5))
      return {
        role: "user",
        id,
        sessionID,
        time: { created: number() },
        ...maybe(
          "format",
          () =>
            chance(0.3)
              ? { type: "text" }
              : { type: "json_schema", schema: unknowns(), ...maybe("retryCount", natural) },
          0.3,
        ),
        ...maybe("summary", () => ({
          ...maybe("title", text),
          ...maybe("body", text),
          diffs: list(2, diff),
        })),
        agent: text(),
        model: { providerID: text(), modelID: text(), ...maybe("variant", text) },
        ...maybe("system", text),
        ...maybe("tools", () => record(() => chance(0.5))),
      }
    return {
      role: "assistant",
      sessionID,
      id,
      time: { created: natural(), ...maybe("completed", natural) },
      ...maybe("error", legacyFailure, 0.4),
      parentID: pick(legacyMessages),
      modelID: text(),
      providerID: text(),
      mode: text(),
      agent: text(),
      path: { root: text(), cwd: text() },
      ...maybe("summary", () => chance(0.5)),
      cost: number(),
      tokens: legacyTokens(),
      ...maybe("structured", anything),
      ...maybe("variant", text),
      ...maybe("finish", text),
    }
  }
  const legacyFile = (base: Record_): Record_ => ({
    ...base,
    type: "file",
    mime: text(),
    ...maybe("filename", text),
    url: text(),
    ...maybe("source", () => {
      const span = { value: text(), start: number(), end: number() }
      const position = () => ({ line: natural(), character: natural() })
      return pick<Json>([
        { type: "file", path: text(), text: span },
        { type: "resource", clientName: text(), uri: text(), text: span },
        {
          type: "symbol",
          path: text(),
          text: span,
          range: { start: position(), end: position() },
          name: text(),
          kind: natural(),
        },
      ])
    }),
  })
  const legacyPart = (sessionID: string): Record_ => {
    const base = { sessionID, id: `prt_${below(8)}`, messageID: recent(legacyMessages) }
    if (chance(0.4))
      return {
        ...base,
        type: "step-finish",
        reason: text(),
        ...maybe("snapshot", text),
        cost: number(),
        tokens: legacyTokens(),
      }
    return pick<() => Record_>([
      () => ({
        ...base,
        type: "text",
        text: text(),
        ...maybe("synthetic", () => chance(0.5)),
        ...maybe("ignored", () => chance(0.5)),
        ...maybe("time", span),
        ...maybe("metadata", unknowns),
      }),
      () => ({
        ...base,
        type: "subtask",
        prompt: text(),
        description: text(),
        agent: text(),
        ...maybe("model", () => ({ modelID: text(), providerID: text() })),
        ...maybe("command", text),
      }),
      () => ({ ...base, type: "reasoning", text: text(), ...maybe("metadata", unknowns), time: span() }),
      () => legacyFile(base),
      () => ({
        ...base,
        type: "tool",
        callID: text(),
        tool: text(),
        state: pick<() => Json>([
          () => ({ status: "pending", input: unknowns(), raw: text() }),
          () => ({
            status: "running",
            input: unknowns(),
            ...maybe("title", text),
            ...maybe("metadata", unknowns),
            time: { start: natural() },
          }),
          () => ({
            status: "completed",
            input: unknowns(),
            output: text(),
            title: text(),
            metadata: unknowns(),
            time: { start: natural(), end: natural(), ...maybe("compacted", natural) },
            ...maybe("attachments", () => list(2, () => legacyFile(base))),
          }),
          () => ({
            status: "error",
            input: unknowns(),
            error: text(),
            ...maybe("metadata", unknowns),
            time: { start: natural(), end: natural() },
          }),
        ])(),
        ...maybe("metadata", unknowns),
      }),
      () => ({ ...base, type: "step-start", ...maybe("snapshot", text) }),
      () => ({ ...base, type: "snapshot", snapshot: text() }),
      () => ({ ...base, type: "patch", hash: text(), files: list(3, text) }),
      () => ({
        ...base,
        type: "agent",
        name: text(),
        ...maybe("source", () => ({ value: text(), start: natural(), end: natural() })),
      }),
      () => ({
        ...base,
        type: "retry",
        attempt: natural(),
        error: { name: "APIError", data: apiFailure() },
        time: { created: natural() },
      }),
      () => ({
        ...base,
        type: "compaction",
        auto: chance(0.5),
        ...maybe("overflow", () => chance(0.5)),
        ...maybe("tail_start_id", () => "msg_1"),
      }),
    ])()
  }

  const settledTime = (): Record_ => ({ created: time(), ...maybe("completed", time) })
  const toolState = (): Json =>
    pick<() => Json>([
      () => ({ status: "pending", input: text() }),
      () => ({ status: "running", input: unknowns(), structured: unknowns(), content: content() }),
      () => ({
        status: "completed",
        input: unknowns(),
        ...maybe("attachments", () => list(2, attachment)),
        content: content(),
        ...maybe("outputPaths", () => list(2, text)),
        structured: unknowns(),
        ...maybe("result", anything),
      }),
      () => ({
        status: "error",
        input: unknowns(),
        content: content(),
        structured: unknowns(),
        error: failure(),
        ...maybe("result", anything),
      }),
    ])()
  const importedItem = (): Json =>
    pick<() => Json>([
      () => ({ type: "text", id: fresh(items, "item_"), text: text() }),
      () => ({
        type: "reasoning",
        id: fresh(items, "item_"),
        text: text(),
        ...maybe("providerMetadata", providerMetadata),
        ...maybe("time", settledTime),
      }),
      () => ({
        type: "tool",
        id: fresh(items, "item_"),
        name: text(),
        ...maybe("provider", () => ({
          executed: chance(0.5),
          ...maybe("metadata", providerMetadata),
          ...maybe("resultMetadata", providerMetadata),
        })),
        state: toolState(),
        time: { ...settledTime(), ...maybe("ran", time), ...maybe("pruned", time) },
      }),
    ])()
  const imported = (sessionID: string): Record_ => {
    const base = { ...maybe("metadata", unknowns, 0.3), time: { created: time() } }
    return pick<() => Record_>([
      () => ({ ...base, id: fresh(messages), type: "agent-switched", agent: text() }),
      () => ({ ...base, id: fresh(messages), type: "model-switched", model: model() }),
      () => ({ ...base, id: fresh(messages), type: "user", ...prompt() }),
      () => ({ ...base, id: fresh(messages), type: "synthetic", sessionID, text: text() }),
      () => ({ ...base, id: fresh(messages), type: "system", text: text() }),
      () => ({
        ...base,
        id: fresh(messages),
        type: "shell",
        callID: fresh(shells, "shell_"),
        command: text(),
        output: text(),
        time: settledTime(),
      }),
      () => ({
        ...base,
        id: fresh(messages),
        type: "compaction",
        reason: pick(["auto", "manual"]),
        summary: text(),
        recent: text(),
      }),
      () => ({
        ...base,
        id: fresh(assistants),
        type: "assistant",
        time: settledTime(),
        agent: text(),
        model: model(),
        ...maybe("harnessInstanceID", () => pick(harnesses)),
        ...maybe("harnessModel", selection),
        content: list(3, importedItem),
        ...maybe("snapshot", () => ({
          ...maybe("files", () => list(2, text)),
          ...maybe("end", text),
          ...maybe("start", text),
        })),
        ...maybe("finish", text),
        ...maybe("cost", number),
        ...maybe("contextWindow", number),
        ...maybe("contextUsed", number),
        ...maybe("tokens", tokens),
        ...maybe("error", failure),
      }),
    ])()
  }

  const admitted = (messageID: string, timestamp: number): Record_ => {
    const input = { messageID, prompt: prompt(), delivery: delivery(), timestamp }
    prompts.set(messageID, input)
    return input
  }
  const repeated = (base: Record_): Record_ => {
    const input = prompts.get(recent(inputs)) ?? admitted(fresh(inputs), now)
    return {
      ...base,
      ...input,
      ...maybe("prompt", prompt, 0.2),
      ...maybe("timestamp", time, 0.1),
      ...maybe("delivery", delivery, 0.2),
    }
  }

  const next = (sessionID: string): [string, Record_] => {
    const base = { sessionID, timestamp: time() }
    const reply = { ...base, assistantMessageID: recent(assistants) }
    const call = { ...reply, callID: recent(calls) }
    const options: [number, () => [string, Record_]][] = [
      [1, () => ["agent.switched", { ...base, messageID: fresh(messages), agent: text() }]],
      [1, () => ["model.switched", { ...base, messageID: fresh(messages), model: model() }]],
      [
        2,
        () => [
          "harness.continuation.set",
          {
            ...base,
            instanceID: chance(0.85) ? pick(harnesses) : pick(["", "1bad", "x".repeat(64), "x".repeat(65)]),
            continuation: pick(["native", "other"]),
            ...maybe("lastSeenMessageID", text),
            ...maybe("revision", number),
          },
        ],
      ],
      [2, () => ["harness.switched", { ...base, instanceID: pick(harnesses), ...maybe("model", selection) }]],
      [
        1,
        () => [
          "moved",
          {
            ...base,
            location: { directory: chance(0.8) ? "/moved" : "relative", ...maybe("workspaceID", () => "wrk_one") },
            ...maybe("subdirectory", () => pick(["", "a/b"])),
          },
        ],
      ],
      [2, () => ["prompted", chance(0.6) ? repeated(base) : { ...base, ...admitted(fresh(messages), base.timestamp) }]],
      [2, () => ["prompt.admitted", { ...base, ...admitted(fresh(inputs), base.timestamp) }]],
      [1, () => ["prompt.withdrawn", { ...base, messageID: recent(inputs) }]],
      [1, () => ["prompt.steered", { ...base, messageID: recent(inputs) }]],
      [3, () => ["message.imported", { ...base, message: imported(sessionID) }]],
      [2, () => ["context.updated", { ...base, messageID: fresh(messages), text: text() }]],
      [1, () => ["synthetic", { ...base, messageID: fresh(messages), text: text() }]],
      [
        1,
        () => [
          "shell.started",
          { ...base, messageID: fresh(messages), callID: fresh(shells, "shell_"), command: text() },
        ],
      ],
      [2, () => ["shell.ended", { ...base, callID: recent(shells), output: text() }]],
      [
        4,
        () => [
          "step.started",
          {
            ...base,
            assistantMessageID: fresh(assistants),
            agent: text(),
            model: model(),
            ...maybe("harnessInstanceID", () => pick(harnesses)),
            ...maybe("harnessModel", selection),
            ...maybe("snapshot", () => pick(["", "before"])),
          },
        ],
      ],
      [
        2,
        () => [
          "step.ended",
          {
            ...reply,
            timestamp: now + below(1000),
            finish: pick(["stop", "tool-calls", ""]),
            cost: number(),
            ...maybe("contextWindow", number),
            ...maybe("contextUsed", number),
            tokens: tokens(),
            ...maybe("snapshot", () => pick(["", "after"])),
            ...maybe("files", () => list(3, text)),
          },
        ],
      ],
      [1, () => ["step.failed", { ...reply, error: failure() }]],
      [2, () => ["text.started", { ...reply, textID: fresh(texts, "text_") }]],
      [2, () => ["text.ended", { ...reply, textID: recent(texts), text: text() }]],
      [
        2,
        () => [
          "reasoning.started",
          { ...reply, reasoningID: fresh(thoughts, "thought_"), ...maybe("providerMetadata", providerMetadata) },
        ],
      ],
      [
        2,
        () => [
          "reasoning.ended",
          { ...reply, reasoningID: recent(thoughts), text: text(), ...maybe("providerMetadata", providerMetadata) },
        ],
      ],
      [4, () => ["tool.input.started", { ...reply, callID: fresh(calls, "call_"), name: text() }]],
      [2, () => ["tool.input.ended", { ...call, text: text() }]],
      [6, () => ["tool.called", { ...call, tool: text(), input: unknowns(), provider: provider() }]],
      [2, () => ["tool.progress", { ...call, structured: unknowns(), content: content() }]],
      [
        4,
        () => [
          "tool.success",
          {
            ...call,
            structured: unknowns(),
            content: content(),
            ...maybe("outputPaths", () => list(2, text)),
            ...maybe("result", anything),
            provider: backgroundProvider(),
          },
        ],
      ],
      [
        2,
        () => [
          "tool.failed",
          { ...call, error: failure(), ...maybe("result", anything), provider: backgroundProvider() },
        ],
      ],
      [
        3,
        () => [
          "tool.background",
          { ...call, state: pick(["running", "completed", "failed", "stopped"]), ...maybe("exit", number) },
        ],
      ],
      [1, () => ["retried", { ...base, attempt: number(), error: apiFailure() }]],
      [1, () => ["compaction.started", { ...base, messageID: "msg_1", reason: pick(["auto", "manual"]) }]],
      [
        1,
        () => [
          "compaction.ended",
          {
            ...base,
            messageID: fresh(messages),
            reason: pick(["auto", "manual"]),
            text: text(),
            recent: text(),
          },
        ],
      ],
      [
        1,
        () => [
          "revert.staged",
          {
            ...base,
            revert: {
              ...maybe("files", () =>
                list(2, () => ({
                  path: text(),
                  status: pick(["added", "modified", "deleted"]),
                  additions: natural(),
                  deletions: natural(),
                  patch: text(),
                })),
              ),
              messageID: pick(messages),
              ...maybe("partID", text),
              ...maybe("snapshot", text),
              ...maybe("diff", text),
            },
          },
        ],
      ],
      [1, () => ["revert.cleared", base]],
      [0.6, () => ["revert.committed", { ...base, messageID: pick([...messages, ...assistants, ...inputs]) }]],
    ]
    const total = options.reduce((sum, [weight]) => sum + weight, 0)
    let left = random() * total
    const [, make] = options.find(([weight]) => (left -= weight) < 0) ?? options[0]!
    const [kind, data] = make()
    return [`session.next.${kind}`, data]
  }

  const legacy = (sessionID: string): [string, Record_] =>
    pick<() => [string, Record_]>([
      () => ["session.updated", { sessionID, info: thread(sessionID) }],
      () => ["message.updated", { sessionID, info: legacyMessage(sessionID) }],
      () => ["message.updated", { sessionID, info: legacyMessage(sessionID) }],
      () => ["message.updated", { sessionID, info: legacyMessage(sessionID) }],
      () => ["message.part.updated", { sessionID, part: legacyPart(sessionID), time: number() }],
      () => ["message.part.updated", { sessionID, part: legacyPart(sessionID), time: number() }],
      () => ["message.part.updated", { sessionID, part: legacyPart(sessionID), time: number() }],
      () => ["message.removed", { sessionID, messageID: pick(legacyMessages) }],
      () => ["message.part.removed", { sessionID, messageID: pick(legacyMessages), partID: `prt_${below(8)}` }],
      () =>
        chance(0.2)
          ? ["session.deleted", { sessionID, info: thread(sessionID) }]
          : ["session.created", { sessionID, info: thread(sessionID) }],
    ])()

  const damage = (value: Json): void => {
    if (typeof value !== "object" || value === null) return
    const names = Object.keys(value)
    if (names.length === 0) return
    const name = pick(names)
    const child = (value as Record_)[name] as Json
    if (chance(0.5) && typeof child === "object" && child !== null) return damage(child)
    if (Array.isArray(value)) value[Number(name)] = anything()
    else if (chance(0.3)) delete value[name]
    else if (chance(0.3)) value["unexpected"] = anything()
    else value[name] = anything()
  }

  const event = (sessionID: string): [string, Record_] => {
    const [type, data] = chance(0.75) ? next(sessionID) : legacy(sessionID)
    if (chance(0.06)) damage(data)
    return [type, data]
  }
  const eventID = () =>
    eventCount > 0 && chance(0.02) ? `evt_case_${1 + below(eventCount)}` : `evt_case_${++eventCount}`
  const versioned = (type: string) =>
    `${type}.${chance(0.02) ? 3 : type === "session.next.step.ended" || type === "session.next.step.failed" ? 2 : 1}`

  const start = (sessionID: string): Step => ({
    now: (now += 1 + below(50)),
    op: "publish",
    id: eventID(),
    type: "session.created",
    data: {
      sessionID,
      info: { ...thread(sessionID), projectID: "project", directory: "/work", revert: { messageID: "msg_1" } },
    },
  })

  const step = (stored: (aggregateID: string) => StoredEvent[]): Step => {
    now += 1 + below(50)
    const sessionID = chance(0.8) ? threads[0]! : pick(threads)
    const roll = random()
    if (roll < 0.7) {
      const [type, data] = event(sessionID)
      return { now, op: "publish", id: eventID(), type, data, ...maybe("metadata", unknowns, 0.2) }
    }
    if (roll < 0.77) {
      const events = stored(sessionID)
      const owner = {
        ...maybe("ownerID", () => pick(["owner-a", "owner-b", ""]), 0.4),
        ...maybe("strictOwner", () => chance(0.5), 0.4),
      }
      const named = events.filter((event) => event.id.startsWith("evt_case"))
      if (named.length > 0 && chance(0.3)) {
        const old = structuredClone(pick(named))
        if (chance(0.3)) damage(old.data)
        return { now, op: "replay", events: [old], ...owner }
      }
      const first = events.length + (chance(0.05) ? 1 : 0)
      const replayed = Array.from({ length: 1 + below(3) }, (_, index) => {
        const [type, data] = event(chance(0.98) ? sessionID : pick(threads))
        return {
          id: eventID(),
          type: versioned(type),
          seq: first + index + (chance(0.03) ? 1 : 0),
          aggregateID: chance(0.98) ? sessionID : pick(threads),
          data,
        }
      })
      return { now, op: "replay", events: replayed, ...owner }
    }
    const id = recent(inputs)
    if (roll < 0.81) return { now, op: "admit", sessionID, id: fresh(inputs), prompt: prompt(), delivery: delivery() }
    if (roll < 0.83) return { now, op: "promoteSteers", sessionID, cutoff: below(80) }
    if (roll < 0.85) return { now, op: "promoteNextQueued", sessionID }
    if (roll < 0.87) return { now, op: "withdraw", sessionID, id }
    if (roll < 0.89) return { now, op: "steer", sessionID, id }
    if (roll < 0.905) return { now, op: "state", sessionID, id }
    if (roll < 0.92) return { now, op: "pending", sessionID }
    if (roll < 0.985) return { now, op: "context", sessionID, ...maybe("baseline", () => below(40)) }
    if (roll < 0.993) return { now, op: "claim", sessionID, ownerID: pick(["owner-a", "owner-b"]) }
    if (roll < 0.996) return { now, op: "read", sessionID, after: below(20) - 1 }
    return { now, op: "remove", sessionID }
  }

  return { threads, start, step }
}

export function scripted(): Step[] {
  let now = 1_790_000_000_000
  let count = 0
  const sessionID = "ses_one"
  const publish = (type: string, data: Record_): Step => ({
    now: ++now,
    op: "publish",
    id: `evt_case_${++count}`,
    type,
    data: { sessionID, ...(type.startsWith("session.next.") ? { timestamp: now + 500 } : {}), ...data },
  })
  const next = (type: string, data: Record_ = {}) => publish(`session.next.${type}`, data)
  const reply = (type: string, data: Record_) => next(type, { assistantMessageID: "msg_reply", ...data })
  const call = (callID: string, metadata: Record_, settled: Record_, type = "tool.success") => [
    reply("tool.input.started", { callID, name: "shell" }),
    reply("tool.called", { callID, tool: "shell", input: { a: 1 }, provider: { executed: true, metadata } }),
    reply("tool.background", { callID, state: "completed", exit: 0 }),
    reply(type, { callID, ...settled }),
  ]
  const tokens = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } }
  const settled = { structured: {}, content: [], provider: { executed: false } }
  const usage = (finish: string, more: Record_) => reply("step.ended", { finish, cost: 0.5, tokens, ...more })
  const prompt = { text: "hello" }
  const context = (): Step => ({ now: ++now, op: "context", sessionID })
  return [
    publish("session.created", {
      info: {
        id: sessionID,
        slug: "slug",
        projectID: "project",
        directory: "/work",
        title: "title",
        version: "1",
        metadata: { harnessContinuation: "x", first: 1, harnessContinuations: {}, second: 2, third: 3 },
        time: { created: 1, updated: 1 },
      },
    }),
    ...["x".repeat(64), "x".repeat(65), "", "1x"].map((instanceID) =>
      next("harness.continuation.set", { instanceID, continuation: "native" }),
    ),
    next("step.started", {
      assistantMessageID: "msg_reply",
      agent: "build",
      model: { id: "m", providerID: "p" },
      snapshot: "before",
    }),
    ...call("call_done", { provider: { id: "a" } }, settled),
    ...call("call_kept", {}, { ...settled, provider: { executed: true, metadata: { other: { b: 1 } } } }),
    ...call(
      "call_failed",
      {},
      { error: { type: "unknown", message: "no" }, provider: { executed: false } },
      "tool.failed",
    ),
    reply("tool.input.started", { callID: "call_running", name: "shell" }),
    reply("tool.called", { callID: "call_running", tool: "shell", input: {}, provider: { executed: false } }),
    reply("tool.background", { callID: "call_running", state: "running" }),
    reply("tool.success", { callID: "call_running", ...settled, outputPaths: ["/out"], result: null }),
    usage("tool-calls", { snapshot: "after" }),
    context(),
    { now: ++now, op: "state", sessionID, id: "msg_reply" },
    usage("stop", { snapshot: "", files: ["a.ts"] }),
    next("prompt.admitted", { messageID: "msg_a", timestamp: 5, prompt, delivery: "queue" }),
    next("prompted", { messageID: "msg_a", timestamp: 5, prompt: { text: "other" }, delivery: "queue" }),
    next("prompted", { messageID: "msg_a", timestamp: 6, prompt, delivery: "queue" }),
    next("prompted", { messageID: "msg_a", timestamp: 5, prompt, delivery: "steer" }),
    next("prompted", { messageID: "msg_a", timestamp: 5, prompt, delivery: "queue" }),
    next("compaction.ended", { messageID: "msg_auto", reason: "auto", text: "s", recent: "r" }),
    next("compaction.ended", { messageID: "msg_manual", reason: "manual", text: "s", recent: "r" }),
    context(),
    usage("tool-calls", {}),
  ]
}
