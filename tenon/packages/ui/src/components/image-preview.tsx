import { Dialog as Kobalte } from "@kobalte/core/dialog"
import { Show } from "solid-js"
import { useI18n } from "../context/i18n"
import { IconButton } from "./icon-button"

export interface ImagePreviewProps {
  src: string
  alt?: string
  video?: { start: number }
}

export function ImagePreview(props: ImagePreviewProps) {
  const i18n = useI18n()
  return (
    <div data-component="image-preview">
      <div data-slot="image-preview-container">
        <Kobalte.Content data-slot="image-preview-content">
          <div data-slot="image-preview-header">
            <Kobalte.CloseButton
              data-slot="image-preview-close"
              as={IconButton}
              icon="close"
              variant="ghost"
              aria-label={i18n.t("ui.common.close")}
            />
          </div>
          <div data-slot="image-preview-body">
            <Show
              when={props.video}
              fallback={
                <img src={props.src} alt={props.alt ?? i18n.t("ui.imagePreview.alt")} data-slot="image-preview-image" />
              }
            >
              {(video) => (
                <video
                  src={props.src}
                  aria-label={props.alt}
                  data-slot="image-preview-image"
                  controls
                  autoplay
                  onLoadedMetadata={(event) => (event.currentTarget.currentTime = video().start)}
                />
              )}
            </Show>
          </div>
        </Kobalte.Content>
      </div>
    </div>
  )
}
