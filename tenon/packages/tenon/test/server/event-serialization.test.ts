import { expect, test } from "bun:test"
import type { EventV2 } from "@tenon/core/event"
import { serializeEvent } from "@/server/routes/instance/httpapi/handlers/event"

test("an event is serialized once however many subscribers read it", () => {
  let reads = 0
  const event = {
    id: "evt_1",
    type: "sample.updated",
    data: {
      toJSON() {
        reads++
        return { value: 1 }
      },
    },
  } as unknown as EventV2.Payload

  expect(serializeEvent(event)).toBe('{"id":"evt_1","type":"sample.updated","properties":{"value":1}}')
  expect(serializeEvent(event)).toBe(serializeEvent(event))
  expect(reads).toBe(1)
})
