import { Location } from "@tenon/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location"

export const ComputerUseState = Schema.Struct({
  installed: Schema.Boolean,
  permissions: Schema.Literals(["granted", "missing", "unknown"]),
  grants: Schema.optional(Schema.Struct({ accessibility: Schema.Boolean, screen: Schema.Boolean })),
  grantCommand: Schema.optional(Schema.String),
  platform: Schema.String,
  stopped: Schema.optional(Schema.Number),
}).annotate({ identifier: "ComputerUse.State" })

export const ComputerUseGroup = HttpApiGroup.make("server.computerUse")
  .add(
    HttpApiEndpoint.get("computerUse.get", "/api/computer-use", {
      query: LocationQuery,
      success: Location.response(ComputerUseState),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "v2.computerUse.get",
          summary: "Computer use status",
          description:
            "Whether the Cua Driver is installed and allowed. Computer use is always on: every thread gets it except harnesses with their own.",
        }),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "computer use", description: "Computer use through the Cua Driver." }))
