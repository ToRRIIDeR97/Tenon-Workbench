import { Database } from "@tenon/core/database/database"
import { EOL } from "os"
import { Effect } from "effect"
import { EventStore } from "@tenon/core/event/store"
import { effectCmd } from "../../effect-cmd"

export const EventsCommand = effectCmd({
  command: "events",
  describe: "report event rows and bytes per type",
  instance: false,
  handler: Effect.fn("Cli.debug.events")(function* () {
    const { db } = yield* Database.Service
    const rows = yield* EventStore.usage(db)
    const lines = rows.map((row) => [row.type, row.rows, row.bytes].join("\t"))
    process.stdout.write(["type\trows\tbytes", ...lines].join(EOL) + EOL)
  }),
})
