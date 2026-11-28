import type { ImageFrame } from "./client"

export type Size = { width: number; height: number }

export const DEFAULT_FRAME: ImageFrame = { x: 50, y: 50, zoom: 1 }
export const MAX_ZOOM = 4

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

export function clampFrame(frame: Partial<ImageFrame> | null | undefined): ImageFrame {
  return {
    x: clamp(frame?.x ?? DEFAULT_FRAME.x, 0, 100, DEFAULT_FRAME.x),
    y: clamp(frame?.y ?? DEFAULT_FRAME.y, 0, 100, DEFAULT_FRAME.y),
    zoom: clamp(frame?.zoom ?? DEFAULT_FRAME.zoom, 1, MAX_ZOOM, DEFAULT_FRAME.zoom),
  }
}

export function coverFit(box: Size, natural: Size): Size {
  const scale = Math.max(box.width / natural.width, box.height / natural.height)
  return { width: natural.width * scale, height: natural.height * scale }
}

const panAxis = (position: number, delta: number, rendered: number, zoom: number, box: number) => {
  const overflow = rendered * zoom - box
  if (overflow <= 0) return position
  return clamp(position - (100 * delta) / overflow, 0, 100, position)
}

export function panFrame(frame: ImageFrame, delta: { dx: number; dy: number }, box: Size, natural: Size): ImageFrame {
  const current = clampFrame(frame)
  const fit = coverFit(box, natural)
  return {
    x: panAxis(current.x, delta.dx, fit.width, current.zoom, box.width),
    y: panAxis(current.y, delta.dy, fit.height, current.zoom, box.height),
    zoom: current.zoom,
  }
}

export function zoomFrame(frame: ImageFrame, zoom: number): ImageFrame {
  return clampFrame({ ...frame, zoom })
}

const zoomAxis = (position: number, point: number, rendered: number, zoom: number, next: number, box: number) => {
  const nextOverflow = rendered * next - box
  if (nextOverflow <= 0) return position
  const left = (position / 100) * (box - rendered * zoom)
  const share = (point - left) / (rendered * zoom)
  return clamp((100 * (share * rendered * next - point)) / nextOverflow, 0, 100, position)
}

export function zoomFrameAt(
  frame: ImageFrame,
  zoom: number,
  point: { x: number; y: number },
  box: Size,
  natural: Size,
): ImageFrame {
  const current = clampFrame(frame)
  const next = clampFrame({ ...current, zoom }).zoom
  const fit = coverFit(box, natural)
  return {
    x: zoomAxis(current.x, point.x, fit.width, current.zoom, next, box.width),
    y: zoomAxis(current.y, point.y, fit.height, current.zoom, next, box.height),
    zoom: next,
  }
}

export function frameStyle(frame: ImageFrame | null | undefined) {
  const current = clampFrame(frame)
  const origin = `${current.x}% ${current.y}%`
  return { "object-position": origin, transform: `scale(${current.zoom})`, "transform-origin": origin }
}

export function imageRect(frame: ImageFrame, box: Size, natural: Size) {
  const current = clampFrame(frame)
  const fit = coverFit(box, natural)
  const axis = (position: number, rendered: number, size: number) => {
    const anchor = (size * position) / 100
    const start = ((size - rendered) * position) / 100
    return anchor + (start - anchor) * current.zoom
  }
  return {
    left: axis(current.x, fit.width, box.width),
    top: axis(current.y, fit.height, box.height),
    width: fit.width * current.zoom,
    height: fit.height * current.zoom,
  }
}
