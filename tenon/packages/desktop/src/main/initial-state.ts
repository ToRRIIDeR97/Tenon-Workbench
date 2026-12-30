export type InitialState = {
  windowID: string
  defaultServerUrl: string | null
  language: string | null
}

export function readLanguage(read: (store: string, key: string) => unknown) {
  const value = read("tenon.global.dat", "language") || read("default.dat", "language.v1")
  if (!value) return null
  return typeof value === "string" ? value : JSON.stringify(value)
}
