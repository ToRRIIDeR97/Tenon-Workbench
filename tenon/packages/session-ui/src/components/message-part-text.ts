export const readPartText = (part: { id: string; text?: string }) => (part.text ?? "").trim()
