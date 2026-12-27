export function microphoneOnly(permission: string, mediaTypes: readonly string[] | undefined) {
  return permission === "media" && !!mediaTypes?.length && mediaTypes.every((type) => type === "audio")
}
