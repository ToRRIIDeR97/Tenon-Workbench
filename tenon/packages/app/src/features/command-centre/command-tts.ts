export function stripForSpeech(markdown: string) {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

export function ttsSupported() {
  return typeof window !== "undefined" && typeof window.speechSynthesis !== "undefined"
}

export function stopSpeech() {
  if (!ttsSupported()) return
  window.speechSynthesis.cancel()
}

export function speakReply(markdown: string, onEnd?: () => void) {
  if (!ttsSupported()) return false
  const text = stripForSpeech(markdown)
  if (!text) return false
  window.speechSynthesis.cancel()
  const utterance = new SpeechSynthesisUtterance(text)
  utterance.rate = 1.08
  if (onEnd) {
    utterance.onend = onEnd
    utterance.onerror = onEnd
  }
  window.speechSynthesis.speak(utterance)
  return true
}
