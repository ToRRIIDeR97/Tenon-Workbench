import { describe, expect, test } from "bun:test"
import {
  GLOW_COLOR,
  glowPage,
  indicatorPage,
  notifyAnswer,
  notifyStop,
  parseChoice,
  pillScript,
  watch,
} from "./computer-indicator-page"

const held = () => watch(new AbortController().signal).then((answer) => JSON.parse(answer.text))

describe("AC-24 the computer use pill", () => {
  test("runs no remote content and sets its words as text, never as markup", () => {
    const page = indicatorPage()
    expect(page).toContain("default-src 'none'")
    expect(page).toContain("textContent")
    expect(page).not.toContain("innerHTML")
    const script = pillScript({ dark: false, label: 'Gemini <b>"x"</b>', stop: "Stop" })
    expect(script).toBe(
      `window.tenonPill(${JSON.stringify({ dark: false, label: 'Gemini <b>"x"</b>', stop: "Stop" })})`,
    )
  })

  test("grows into the question with the three answers, and the answers fold it back", () => {
    const page = indicatorPage()
    for (const choice of ["deny", "once", "thread"]) expect(page).toContain(`data-send="answer:${choice}"`)
    expect(page).toContain('data-send="stop"')
    expect(page).toContain("body.asking .pill{width:460px;border-radius:24px}")
    expect(page).toContain('document.body.classList.remove("asking")')
  })

  test("reads only the three answers from the page", () => {
    expect(parseChoice("answer:thread")).toBe("thread")
    expect(parseChoice("answer:once")).toBe("once")
    expect(parseChoice("answer:deny")).toBe("deny")
    expect(parseChoice("answer:always")).toBeUndefined()
    expect(parseChoice("stop")).toBeUndefined()
  })

  test("a held watch answers no stop when it times out or the server gives up", async () => {
    const controller = new AbortController()
    const waiting = watch(controller.signal)
    controller.abort()
    expect(JSON.parse((await waiting).text)).toEqual({ stop: false })
  })

  test("Stop answers every held watch", async () => {
    const waiting = held()
    notifyStop()
    expect(await waiting).toEqual({ stop: true })
  })

  test("an answer reaches a held watch, or waits for the next one", async () => {
    const waiting = held()
    notifyAnswer("s1:1", "thread")
    expect(await waiting).toEqual({ stop: false, answer: { id: "s1:1", choice: "thread" } })
    notifyAnswer("s1:2", "deny")
    expect(await held()).toEqual({ stop: false, answer: { id: "s1:2", choice: "deny" } })
  })

  test("Stop drops answers nobody has read", async () => {
    notifyAnswer("s1:3", "once")
    notifyStop()
    const controller = new AbortController()
    const waiting = watch(controller.signal)
    controller.abort()
    expect(JSON.parse((await waiting).text)).toEqual({ stop: false })
  })
})

describe("the glow around the screen", () => {
  test("is Tenon blue by default, runs no scripts, and lets clicks through", () => {
    const page = glowPage()
    expect(GLOW_COLOR).toBe("#3b5cf6")
    expect(page).toContain(`${GLOW_COLOR}cc`)
    expect(page).toContain("pointer-events:none")
    expect(page).not.toContain("script-src")
  })

  test("breathes while working and holds still, dimmed, while a question waits", () => {
    expect(glowPage()).toContain("animation:g 2.4s")
    expect(glowPage({ hold: true })).toContain("opacity:.55")
    expect(glowPage({ hold: true })).not.toContain("animation:g")
  })

  test("takes another colour, and ignores one that isn't a colour", () => {
    expect(glowPage({ color: "#ff8800" })).toContain("#ff8800cc")
    expect(glowPage({ color: "red;}</style><script>" })).toContain(`${GLOW_COLOR}cc`)
  })
})
