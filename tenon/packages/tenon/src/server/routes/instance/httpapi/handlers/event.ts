import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { holdInstance } from "@/effect/instance-registry"
import { GlobalBus } from "@/bus/global"
import { EventV2 } from "@tenon/core/event"
import { Cause, Effect, Queue } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import * as Sse from "effect/encoding/Sse"
import { EventApi } from "../groups/event"

const subscriberCapacity = 4096

function eventData(data: string): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data,
  }
}

const serialized = new WeakMap<EventV2.Payload, string>()

export function serializeEvent(event: EventV2.Payload) {
  const known = serialized.get(event)
  if (known !== undefined) return known
  const data = JSON.stringify({ id: event.id, type: event.type, properties: event.data })
  serialized.set(event, data)
  return data
}

function eventID() {
  return EventV2.ID.create()
}

function frame(type: string, properties: unknown, id: string = eventID()) {
  return { type, data: JSON.stringify({ id, type, properties }) }
}

function eventResponse(events: EventV2.Interface) {
  return Effect.gen(function* () {
    const instance = yield* InstanceState.context
    const workspaceID = yield* InstanceState.workspaceID
    const release = yield* Effect.sync(() => holdInstance(instance.directory))
    yield* Effect.addFinalizer(() => Effect.sync(release))
    const queue = yield* Queue.dropping<EventV2.Payload, EventV2.SubscriberOverflowError>(subscriberCapacity)
    const unsubscribe = yield* events.listen((event) => {
      if (event.location?.directory !== instance.directory) return Effect.void
      if (event.location.workspaceID !== undefined && event.location.workspaceID !== workspaceID) return Effect.void
      return Effect.sync(() => {
        if (Queue.offerUnsafe(queue, event)) return
        Queue.failCauseUnsafe(queue, Cause.fail(new EventV2.SubscriberOverflowError({ capacity: subscriberCapacity })))
      })
    })
    yield* Effect.addFinalizer(() => unsubscribe.pipe(Effect.andThen(Queue.shutdown(queue))))
    const stream = Stream.fromQueue(queue).pipe(
      Stream.map((event) => ({ type: event.type as string, data: serializeEvent(event) })),
    )
    const disposed = Stream.callback<{ type: string; data: string }>((queue) => {
      const listener = (event: {
        directory?: string
        payload: { id?: string; type?: string; properties?: unknown }
      }) => {
        if (event.directory !== instance.directory || event.payload.type !== "server.instance.disposed") return
        Queue.offerUnsafe(queue, frame("server.instance.disposed", event.payload.properties ?? {}, event.payload.id))
      }
      return Effect.acquireRelease(
        Effect.sync(() => GlobalBus.on("event", listener)),
        () => Effect.sync(() => GlobalBus.off("event", listener)),
      )
    })
    const output = stream.pipe(
      Stream.merge(disposed, { haltStrategy: "left" }),
      Stream.takeUntil((event) => event.type === "server.instance.disposed"),
    )
    const heartbeat = Stream.tick("10 seconds").pipe(
      Stream.drop(1),
      Stream.map(() => frame("server.heartbeat", {})),
    )

    yield* Effect.logInfo("event connected")
    return HttpServerResponse.stream(
      Stream.make(frame("server.connected", {})).pipe(
        Stream.concat(output.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }))),
        Stream.map((item) => eventData(item.data)),
        Stream.pipeThroughChannel(Sse.encode()),
        Stream.encodeText,
        Stream.ensuring(Effect.logInfo("event disconnected")),
      ),
      {
        contentType: "text/event-stream",
        headers: {
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        },
      },
    )
  })
}

export const eventHandlers = HttpApiBuilder.group(EventApi, "event", (handlers) =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    return handlers.handleRaw(
      "subscribe",
      Effect.fn("EventHttpApi.subscribe")(function* () {
        return yield* eventResponse(events)
      }),
    )
  }),
)
