import { expect, test } from "bun:test"
import { channelIdentity, type Channel } from "../../scripts/channel"
import { deepLinkUrl } from "./deep-links"
import { parseDeepLink, parseNewSessionDeepLink } from "../../../app/src/pages/layout/deep-links"

const channels: Channel[] = ["dev", "beta", "prod"]

test("AC-18 the renderer opens links the main process rebuilt, for every channel", () => {
  for (const channel of channels) {
    const scheme = channelIdentity(channel).scheme
    const windows = String.raw`C:\work\repo`
    expect(parseDeepLink(deepLinkUrl(scheme, "open-project", { directory: windows }))).toBe(windows)
    expect(
      parseNewSessionDeepLink(deepLinkUrl(scheme, "new-session", { directory: "/work/repo", prompt: "hi" })),
    ).toEqual({ directory: "/work/repo", prompt: "hi" })
  }
})

test("AC-18 the renderer still refuses other schemes and hosts", () => {
  expect(parseDeepLink("https://open-project?directory=%2Fwork")).toBeUndefined()
  expect(parseDeepLink("tenon-evil://open-project?directory=%2Fwork")).toBeUndefined()
  expect(parseDeepLink("tenon-dev://other?directory=%2Fwork")).toBeUndefined()
})
