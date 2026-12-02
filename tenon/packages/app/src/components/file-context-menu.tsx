import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { absoluteFrom } from "@/features/artifacts/artifacts"
import { showToast } from "@/utils/toast"

export function nativeAbsolutePath(directory: string, target: string) {
  const joined = absoluteFrom(directory, target)
  const win = /^[a-zA-Z]:[\\/]/.test(directory) || /^[a-zA-Z]:[\\/]/.test(target) || directory.startsWith("\\\\")
  return win ? joined.replaceAll("/", "\\") : joined
}

export function revealInFileManagerLabel(language: ReturnType<typeof useLanguage>, os: string | undefined) {
  return language.t(
    os === "macos"
      ? "secondBrain.sidebar.openFolder.finder"
      : os === "windows"
        ? "secondBrain.sidebar.openFolder.fileExplorer"
        : "secondBrain.sidebar.openFolder.fileManager",
  )
}

export function createFileContextMenu() {
  const language = useLanguage()
  const platform = usePlatform()
  const [menu, setMenu] = createSignal<{
    x: number
    y: number
    absolutePath: string
    displayPath: string
    onOpen?: () => void
  }>()

  const close = () => setMenu(undefined)

  const open = (
    event: MouseEvent,
    input: { directory: string; path: string; outside?: boolean; onOpen?: () => void },
  ) => {
    event.preventDefault()
    event.stopPropagation()
    const absolutePath = input.outside
      ? nativeAbsolutePath("", input.path)
      : nativeAbsolutePath(input.directory, input.path)
    setMenu({
      x: event.clientX,
      y: event.clientY,
      absolutePath,
      displayPath: input.path,
      onOpen: input.onOpen,
    })
  }

  const reveal = (absolutePath: string, displayPath: string) => {
    if (!platform.revealPath) return
    void platform.revealPath(absolutePath).then(
      (ok) => {
        if (ok) return
        showToast({
          variant: "error",
          title: language.t("secondBrain.fileReference.missing"),
          description: displayPath,
        })
      },
      (cause: unknown) => {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: cause instanceof Error ? cause.message : String(cause),
        })
      },
    )
  }

  const Menu = () => {
    let menuEl: HTMLDivElement | undefined

    createEffect(() => {
      const current = menu()
      if (!current) return
      const frame = requestAnimationFrame(() => {
        if (!menuEl) return
        const box = menuEl.getBoundingClientRect()
        const left = Math.max(8, Math.min(current.x, window.innerWidth - box.width - 8))
        const top = Math.max(8, Math.min(current.y, window.innerHeight - box.height - 8))
        menuEl.style.left = `${left}px`
        menuEl.style.top = `${top}px`
      })
      const onPointerDown = (event: PointerEvent) => {
        if (event.target instanceof Node && menuEl?.contains(event.target)) return
        close()
      }
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return
        event.stopPropagation()
        close()
      }
      const onScroll = () => close()
      window.addEventListener("pointerdown", onPointerDown, true)
      window.addEventListener("keydown", onKeyDown, true)
      window.addEventListener("scroll", onScroll, true)
      onCleanup(() => {
        cancelAnimationFrame(frame)
        window.removeEventListener("pointerdown", onPointerDown, true)
        window.removeEventListener("keydown", onKeyDown, true)
        window.removeEventListener("scroll", onScroll, true)
      })
    })

    return (
      <Show when={menu()}>
        {(current) => (
          <Portal>
            <div
              ref={menuEl}
              role="menu"
              data-component="file-reference-context-menu"
              style={{ left: `${current().x}px`, top: `${current().y}px` }}
            >
              <Show when={current().onOpen}>
                {(run) => (
                  <button
                    type="button"
                    role="menuitem"
                    data-slot="file-reference-context-item"
                    onClick={() => {
                      const action = run()
                      close()
                      action()
                    }}
                  >
                    {language.t("secondBrain.fileReference.open")}
                  </button>
                )}
              </Show>
              <Show when={platform.revealPath}>
                <button
                  type="button"
                  role="menuitem"
                  data-slot="file-reference-context-item"
                  onClick={() => {
                    const target = current()
                    close()
                    reveal(target.absolutePath, target.displayPath)
                  }}
                >
                  {revealInFileManagerLabel(language, platform.os)}
                </button>
              </Show>
              <button
                type="button"
                role="menuitem"
                data-slot="file-reference-context-item"
                onClick={() => {
                  const text = current().displayPath
                  close()
                  void navigator?.clipboard?.writeText(text)
                }}
              >
                {language.t("secondBrain.fileReference.copyPath")}
              </button>
            </div>
          </Portal>
        )}
      </Show>
    )
  }

  return { open, close, Menu }
}
