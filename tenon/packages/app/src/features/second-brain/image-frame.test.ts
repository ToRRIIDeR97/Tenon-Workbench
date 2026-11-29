import { describe, expect, test } from "bun:test"
import { clampFrame, DEFAULT_FRAME, frameStyle, imageRect, panFrame, zoomFrame, zoomFrameAt } from "./image-frame"

const box = { width: 400, height: 100 }
const natural = { width: 1600, height: 800 }

describe("AC-25 frames", () => {
  test("clampFrame keeps the focal point in 0–100 and zoom in 1–4", () => {
    expect(DEFAULT_FRAME).toEqual({ x: 50, y: 50, zoom: 1 })
    expect(clampFrame(undefined)).toEqual(DEFAULT_FRAME)
    expect(clampFrame({ x: -5, y: 140, zoom: 9 })).toEqual({ x: 0, y: 100, zoom: 4 })
    expect(clampFrame({ x: 30, y: 70, zoom: 0.5 })).toEqual({ x: 30, y: 70, zoom: 1 })
    expect(clampFrame({ x: Number.NaN, y: 20, zoom: 2 })).toEqual({ x: 50, y: 20, zoom: 2 })
  })

  test("dragging moves the image with the pointer and an axis without overflow stays put", () => {
    const moved = panFrame(DEFAULT_FRAME, { dx: 30, dy: 10 }, box, natural)
    expect(moved.x).toBe(50)
    expect(moved.y).toBeCloseTo(40)
    expect(imageRect(moved, box, natural).top - imageRect(DEFAULT_FRAME, box, natural).top).toBeCloseTo(10)
  })

  test("zoom clamps and frameStyle keeps the zoom centred on the focal point", () => {
    expect(zoomFrame(DEFAULT_FRAME, 6).zoom).toBe(4)
    expect(zoomFrame(DEFAULT_FRAME, 0).zoom).toBe(1)
    expect(frameStyle({ x: 20, y: 75, zoom: 1.5 })).toEqual({
      "object-position": "20% 75%",
      transform: "scale(1.5)",
      "transform-origin": "20% 75%",
    })
    expect(frameStyle(undefined)).toEqual({
      "object-position": "50% 50%",
      transform: "scale(1)",
      "transform-origin": "50% 50%",
    })
  })

  test("imageRect matches object-fit cover, then the zoom around the focal point", () => {
    expect(imageRect(DEFAULT_FRAME, box, natural)).toEqual({ left: 0, top: -50, width: 400, height: 200 })
    expect(imageRect({ x: 50, y: 50, zoom: 2 }, box, natural)).toEqual({
      left: -200,
      top: -150,
      width: 800,
      height: 400,
    })
  })

  test("zooming at a point keeps the spot under the pointer where it was", () => {
    const point = { x: 300, y: 30 }
    const spot = (frame: { x: number; y: number; zoom: number }) => {
      const rect = imageRect(frame, box, natural)
      return { x: (point.x - rect.left) / rect.width, y: (point.y - rect.top) / rect.height }
    }
    const start = { x: 50, y: 40, zoom: 1.5 }
    const zoomed = zoomFrameAt(start, 2.5, point, box, natural)
    expect(zoomed.zoom).toBe(2.5)
    expect(spot(zoomed).x).toBeCloseTo(spot(start).x)
    expect(spot(zoomed).y).toBeCloseTo(spot(start).y)
    const back = zoomFrameAt(zoomed, 1, point, box, natural)
    expect(back.zoom).toBe(1)
    expect(zoomFrameAt(start, 9, point, box, natural).zoom).toBe(4)
  })
})
