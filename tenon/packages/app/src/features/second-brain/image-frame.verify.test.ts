import { expect, test } from "bun:test"
import { imageRect, panFrame } from "./image-frame"

const boxes = [
  { width: 1680, height: 200 },
  { width: 300, height: 132 },
  { width: 64, height: 64 },
]
const images = [
  { width: 2400, height: 1600 },
  { width: 600, height: 2000 },
  { width: 512, height: 512 },
]

test("AC-25 the image covers its box at every focal point, zoom and aspect", () => {
  for (const box of boxes)
    for (const natural of images)
      for (const x of [0, 25, 50, 100])
        for (const y of [0, 60, 100])
          for (const zoom of [1, 1.7, 4]) {
            const rect = imageRect({ x, y, zoom }, box, natural)
            expect(rect.left).toBeLessThanOrEqual(1e-6)
            expect(rect.top).toBeLessThanOrEqual(1e-6)
            expect(rect.left + rect.width).toBeGreaterThanOrEqual(box.width - 1e-6)
            expect(rect.top + rect.height).toBeGreaterThanOrEqual(box.height - 1e-6)
          }
})

test("AC-25 a drag follows the pointer until an edge, then stops at the edge", () => {
  const box = { width: 300, height: 132 }
  const natural = { width: 2400, height: 1600 }
  const frame = { x: 50, y: 50, zoom: 2 }
  const before = imageRect(frame, box, natural)
  const after = imageRect(panFrame(frame, { dx: -40, dy: 25 }, box, natural), box, natural)
  expect(after.left - before.left).toBeCloseTo(-40)
  expect(after.top - before.top).toBeCloseTo(25)
  const far = panFrame(frame, { dx: 100_000, dy: -100_000 }, box, natural)
  expect(far).toEqual({ x: 0, y: 100, zoom: 2 })
})

test("AC-25 a square picture in a square box can't pan at zoom 1 but can when zoomed", () => {
  const box = { width: 64, height: 64 }
  const natural = { width: 512, height: 512 }
  expect(panFrame({ x: 50, y: 50, zoom: 1 }, { dx: 20, dy: 20 }, box, natural)).toEqual({ x: 50, y: 50, zoom: 1 })
  const zoomed = panFrame({ x: 50, y: 50, zoom: 2 }, { dx: 16, dy: 0 }, box, natural)
  expect(zoomed.x).toBeCloseTo(25)
})
