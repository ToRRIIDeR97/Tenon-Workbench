import { Match, Switch } from "solid-js"
import { Mark } from "@tenon/ui/logo"
import { ProviderIcon, providerIconHref } from "@tenon/ui/provider-icon"
import type { HarnessLogoView } from "@tenon/ui-leptos"
import { harnessBrandColor, harnessLogo } from "./harness-logo"
import antigravity from "../assets/harness-logos/antigravity.png"
import commandCode from "../assets/harness-logos/command-code.png"

const BRAND_SRC = { antigravity, "command-code": commandCode }

export function HarnessIcon(props: { instance?: { id: string; name: string }; class?: string; tone?: "brand" }) {
  const logo = () => (props.instance ? harnessLogo(props.instance) : undefined)
  const provider = () => {
    const current = logo()
    return current?.kind === "provider" ? current.id : undefined
  }
  const letter = () => {
    const current = logo()
    return current?.kind === "letter" ? current.letter : undefined
  }
  const brand = () => {
    const current = logo()
    return current?.kind === "brand" ? BRAND_SRC[current.id] : undefined
  }
  const size = () => props.class ?? "size-4"
  const brandColor = () => {
    const current = logo()
    return props.tone === "brand" && current ? harnessBrandColor(current) : undefined
  }
  return (
    <Switch>
      <Match when={logo()?.kind === "tenon"}>
        <Mark class={`${size()} shrink-0`} />
      </Match>
      <Match when={provider()}>
        {(id) => (
          <ProviderIcon
            id={id()}
            class={`${size()} shrink-0 text-v2-icon-icon-base`}
            style={{ color: brandColor() }}
            aria-hidden="true"
          />
        )}
      </Match>
      <Match when={brand()}>
        {(src) => (
          <img src={src()} alt="" aria-hidden="true" class={`${size()} shrink-0 rounded-[4px] object-contain`} />
        )}
      </Match>
      <Match when={letter()}>
        {(initial) => (
          <span
            aria-hidden="true"
            class={`${size()} flex shrink-0 items-center justify-center rounded-[5px] bg-v2-background-bg-layer-02 text-[10px] leading-none text-v2-text-text-muted [font-weight:600]`}
          >
            {initial()}
          </span>
        )}
      </Match>
    </Switch>
  )
}

export function harnessLogoView(instance: { id: string; name: string }, tone?: "brand"): HarnessLogoView {
  const logo = harnessLogo(instance)
  const color = (tone === "brand" ? harnessBrandColor(logo) : undefined) ?? ""
  if (logo.kind === "provider") return { kind: "provider", href: providerIconHref(logo.id), letter: "", color }
  if (logo.kind === "brand") return { kind: "brand", href: BRAND_SRC[logo.id], letter: "", color }
  if (logo.kind === "letter") return { kind: "letter", href: "", letter: logo.letter, color }
  return { kind: "tenon", href: "", letter: "", color }
}
