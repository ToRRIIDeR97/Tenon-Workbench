import { expect, test } from "bun:test"
import { HttpApiProxy } from "../../src/server/routes/instance/httpapi/middleware/proxy"

test("proxy logs carry no query string or credentials", () => {
  expect(HttpApiProxy.loggableURL("https://user:pw@host:8443/event?auth_token=secret&ticket=t")).toBe(
    "https://host:8443/event",
  )
})
