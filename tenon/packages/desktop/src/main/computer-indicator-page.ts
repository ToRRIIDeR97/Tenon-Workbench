export type Choice = "thread" | "once" | "deny"
export type Notice = { stop?: boolean; answer?: { id: string; choice: Choice } }
export type PillState = {
  dark: boolean
  label: string
  stop: string
  ask?: { title: string; action: string; note: string; deny: string; once: string; thread: string }
}

const ANSWER_KEEP_MS = 60_000
const watchers = new Set<(notice: Notice) => void>()
const queued: { notice: Notice; at: number }[] = []

function notify(notice: Notice, keep: boolean) {
  if (watchers.size === 0) {
    if (keep) queued.push({ notice, at: Date.now() })
    return
  }
  for (const watcher of watchers) watcher(notice)
  watchers.clear()
}

export function notifyStop() {
  queued.length = 0
  notify({ stop: true }, false)
}

export function notifyAnswer(id: string, choice: Choice) {
  notify({ answer: { id, choice } }, true)
}

export function parseChoice(title: string): Choice | undefined {
  const choice = title.startsWith("answer:") ? title.slice("answer:".length) : ""
  return choice === "thread" || choice === "once" || choice === "deny" ? choice : undefined
}

export function pillScript(state: PillState) {
  return `window.tenonPill(${JSON.stringify(state)})`
}

export function indicatorPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>
:root{--bg:#ffffff;--fg:#161616;--muted:#5f5f66;--well:#f2f2f3;--line:rgb(0 0 0/.16);--blue:#3b5cf6;--wait:#b26b00;--in:cubic-bezier(.05,.7,.1,1)}
:root[data-dark="1"]{--bg:#2e2e2e;--fg:#f2f2f2;--muted:#a8a8ad;--well:#3a3a3a;--line:rgb(255 255 255/.2);--wait:#f0b34a}
html,body{margin:0;height:100%;background:transparent;font:13px/1.4 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden;color:var(--fg)}
body{display:flex;align-items:flex-end;justify-content:center;padding-bottom:2px;box-sizing:border-box}
.pill{display:flex;flex-direction:column;width:316px;max-width:calc(100% - 4px);border-radius:9999px;background:var(--bg);box-shadow:0 0 0 1px rgb(128 128 128/.3);overflow:hidden;transition:width .45s var(--in),border-radius .45s var(--in)}
.row{display:flex;align-items:center;gap:8px;height:40px;padding:0 4px 0 14px;-webkit-app-region:drag;white-space:nowrap}
.row span{flex:1;overflow:hidden;text-overflow:ellipsis}
.dot{width:8px;height:8px;border-radius:50%;background:var(--blue);flex:none;animation:b 2s ease-in-out infinite}
@keyframes b{50%{transform:scale(1.2);opacity:.6}}
button{-webkit-app-region:no-drag;border:0;border-radius:9999px;height:32px;padding:0 14px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
button:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
#stop{background:var(--fg);color:var(--bg)}
.ask{display:grid;grid-template-rows:0fr;transition:grid-template-rows .45s var(--in)}
.ask>div{overflow:hidden}
.card{display:flex;flex-direction:column;gap:12px;padding:16px 20px 14px;opacity:0;transition:opacity .2s}
.card h1{margin:0;font-size:14px;line-height:20px;font-weight:560}
.card code{display:block;border-radius:16px;background:var(--well);padding:8px 12px;font:12px/20px ui-monospace,"Cascadia Mono",Menlo,monospace;word-break:break-all}
.card p{margin:0;font-size:12px;line-height:16px;color:var(--muted)}
.acts{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.outline{background:transparent;color:var(--fg);box-shadow:inset 0 0 0 1px var(--line);font-weight:500}
.contrast{background:var(--blue);color:#fff;font-weight:500}
body.asking .pill{width:460px;border-radius:24px}
body.asking .row{display:none}
body.asking .ask{grid-template-rows:1fr}
body.asking .card{opacity:1;transition-delay:.1s}
@media (prefers-reduced-motion:reduce){.dot{animation:none}*{transition-duration:0s!important;transition-delay:0s!important}}
</style></head><body><div class="pill">
<div class="row"><i class="dot"></i><span id="label"></span><button id="stop" data-send="stop"></button></div>
<div class="ask"><div><div class="card" role="dialog" aria-labelledby="title"><h1 id="title"></h1><code id="action"></code><p id="note"></p>
<div class="acts"><button class="outline" id="deny" data-send="answer:deny"></button><button class="outline" id="once" data-send="answer:once"></button><button class="contrast" id="thread" data-send="answer:thread"></button></div></div></div></div>
</div><script>
const byId = (id) => document.getElementById(id)
const send = (value) => { document.title = value; setTimeout(() => { document.title = "" }, 50) }
window.tenonPill = (state) => {
  document.documentElement.dataset.dark = state.dark ? "1" : ""
  byId("label").textContent = state.label
  byId("stop").textContent = state.stop
  const ask = state.ask
  if (ask) for (const key of ["title", "action", "note", "deny", "once", "thread"]) byId(key).textContent = ask[key]
  document.body.classList.toggle("asking", !!ask)
}
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-send]")
  if (!button) return
  if (button.dataset.send.startsWith("answer:")) document.body.classList.remove("asking")
  send(button.dataset.send)
})
</script></body></html>`
}

export const GLOW_COLOR = "#3b5cf6"

export function glowPage(input: { color?: string; hold?: boolean } = {}) {
  const color = /^#[0-9a-f]{6}$/i.test(input.color ?? "") ? input.color! : GLOW_COLOR
  const motion = input.hold ? "opacity:.55" : "animation:g 2.4s ease-in-out infinite"
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden}
.glow{position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 2px ${color}cc,inset 0 0 24px 6px ${color}99,inset 0 0 64px 12px ${color}40;${motion}}
@keyframes g{50%{opacity:.6}}
@media (prefers-reduced-motion:reduce){.glow{animation:none}}
</style></head><body><div class="glow"></div></body></html>`
}

export function watch(signal: AbortSignal) {
  return new Promise<{ text: string }>((resolve) => {
    const answer = (notice: Notice) => resolve({ text: JSON.stringify({ stop: false, ...notice }) })
    const fresh = queued.filter((item) => Date.now() - item.at <= ANSWER_KEEP_MS)
    queued.length = 0
    const next = fresh.shift()
    queued.push(...fresh)
    if (next) return answer(next.notice)
    const done = (notice: Notice) => {
      clearTimeout(timer)
      watchers.delete(done)
      answer(notice)
    }
    const timer = setTimeout(() => done({}), 60_000)
    watchers.add(done)
    signal.addEventListener("abort", () => done({}), { once: true })
  })
}
