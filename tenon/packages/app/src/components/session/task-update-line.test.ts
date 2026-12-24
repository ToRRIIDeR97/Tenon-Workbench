import { describe, expect, test } from "bun:test"
import type { PlanChange } from "@tenon/session-ui/step-kind"
import { taskUpdateState } from "./task-update-line"

const change = (kind: PlanChange["kind"], tasks = ["A"], done = 0): PlanChange => ({
  kind,
  tasks,
  done,
  total: tasks.length,
})

describe("taskUpdateState", () => {
  test("a completed update is not openable and slashes the task it names", () => {
    expect(taskUpdateState(change("completed", ["A"], 1), true)).toEqual({ openable: false, slash: "task" })
  })

  test("a completed update without one named task slashes its label", () => {
    expect(taskUpdateState(change("completed", ["A", "B"], 2), false)).toEqual({ openable: false, slash: "label" })
  })

  test("planned, started and updated lines stay openable and unmarked", () => {
    for (const kind of ["planned", "started", "updated"] as const) {
      expect(taskUpdateState(change(kind), true)).toEqual({ openable: true, slash: undefined })
    }
  })
})
