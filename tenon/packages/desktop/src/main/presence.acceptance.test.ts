import { describe, expect, test } from "bun:test"
import { createClaims, macPresence, microphoneBusy, parseGames, windowsPresence } from "./presence"

const mic = (entries: Array<[string, string]>) =>
  entries
    .map(
      ([name, stop]) =>
        `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\${name}\r\n    LastUsedTimeStop    REG_QWORD    ${stop}\r\n`,
    )
    .join("")

describe("AC-14 the microphone", () => {
  test("is busy while another app has it open, and Tenon's own engine doesn't count", () => {
    expect(microphoneBusy(mic([["NonPackaged\\C:#Discord#Discord.exe", "0x0"]]))).toBe(true)
    expect(microphoneBusy(mic([["MSTeams_8wekyb3d8bbwe", "0x0"]]))).toBe(true)
    expect(microphoneBusy(mic([["NonPackaged\\C:#Discord#Discord.exe", "0x1dbf0a"]]))).toBe(false)
    expect(microphoneBusy(mic([["NonPackaged\\C:#Tenon#resources#dictation#tenon-dictation.exe", "0x0"]]))).toBe(false)
    expect(microphoneBusy("")).toBe(false)
  })
})

describe("AC-14 the screen", () => {
  const games = parseGames("    MatchedExeFullPath    REG_SZ    C:\\Games\\Player\\Player.exe\r\n")

  test("a known game that covers the screen is a game", () => {
    const seen = { state: 3, covers: true, executable: "c:\\games\\player\\PLAYER.exe" }
    expect(windowsPresence(seen, games)).toEqual({ screen: "full", game: true })
    expect(windowsPresence({ ...seen, state: 5 }, games)).toEqual({ screen: "full", game: true })
  })

  test("a video or slides are full screen but no game", () => {
    expect(windowsPresence({ state: 2, covers: true, executable: "C:\\vlc.exe" }, games)).toEqual({
      screen: "full",
      game: false,
    })
    expect(windowsPresence({ state: 4, covers: false, executable: "C:\\ppt.exe" }, games).screen).toBe("full")
  })

  test("an exclusive full-screen app Windows doesn't list still counts as a game", () => {
    expect(windowsPresence({ state: 3, covers: true, executable: "C:\\new.exe" }, games).game).toBe(true)
  })

  test("ordinary windows are clear and a failed check is unknown", () => {
    expect(windowsPresence({ state: 5, covers: false, executable: "C:\\code.exe" }, games)).toEqual({
      screen: "clear",
      game: false,
    })
    expect(windowsPresence(undefined, games).screen).toBe("unknown")
  })

  test("macOS answers are checked before use", () => {
    expect(macPresence('{"full":true,"mic":false}')).toEqual({ screen: "full", game: false, micBusy: false })
    expect(macPresence('{"full":false,"mic":true}')).toEqual({ screen: "clear", game: false, micBusy: true })
    for (const bad of ["", "nope", "{}", '{"full":"yes"}'])
      expect(macPresence(bad)).toEqual({ screen: "unknown", game: false, micBusy: false })
  })
})

test("AC-18 one window delivers a message", () => {
  const claim = createClaims()
  expect(claim("nudge_1")).toBe(true)
  expect(claim("nudge_1")).toBe(false)
  expect(claim("nudge_2")).toBe(true)
  for (let index = 0; index < 600; index++) claim(`n${index}`)
  expect(claim("n599")).toBe(false)
})
