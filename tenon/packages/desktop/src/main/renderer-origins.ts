export const RENDERER_ORIGIN = "oc://renderer"

export function rendererOrigins(packaged: boolean, devURL = process.env.ELECTRON_RENDERER_URL) {
  const dev = packaged || !devURL ? undefined : URL.parse(devURL)?.origin
  return dev ? [RENDERER_ORIGIN, dev] : [RENDERER_ORIGIN]
}
