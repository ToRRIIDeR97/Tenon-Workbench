import { type Channel, channelIdentity, parseChannel } from "../../scripts/channel"

export type { Channel }
export const CHANNEL: Channel = parseChannel(import.meta.env.TENON_CHANNEL)
export const IDENTITY = channelIdentity(CHANNEL)

export const UPDATER_ENABLED = false

export const DEEP_LINK_SCHEME = IDENTITY.scheme
