export type InterfaceEntry = { address: string; family: string | number; internal: boolean }
export type OfferedAddress = { address: string; name: string; vpn: boolean }
export type RemoteConfig = { enabled: boolean; address: string; port: number; acknowledged?: string }

const VPN_NAME = /^(utun|tun|tap|wg|ppp|zt)\d*|tailscale|wireguard|zerotier|openvpn|nordlynx|\bvpn\b/i

export function isVpnAddress(name: string, address: string) {
  if (VPN_NAME.test(name)) return true
  if (address.toLowerCase().startsWith("fd7a:115c:a1e0:")) return true
  const [first, second] = address.split(".").map(Number)
  return first === 100 && second >= 64 && second <= 127
}

export const DEFAULT_PORT = 47100

export function lanAddresses(interfaces: Record<string, ReadonlyArray<InterfaceEntry> | undefined>) {
  const entries = Object.entries(interfaces).flatMap(([name, list]) =>
    (list ?? []).flatMap((entry) => {
      if (!entry || entry.internal || typeof entry.address !== "string") return []
      const family =
        entry.family === 4 || entry.family === "IPv4" ? 4 : entry.family === 6 || entry.family === "IPv6" ? 6 : 0
      if (family === 0) return []
      if (family === 6 && /^fe[89ab]/i.test(entry.address)) return []
      if (entry.address.startsWith("127.") || entry.address === "::1") return []
      const offered = { address: entry.address, name, vpn: isVpnAddress(name, entry.address) } satisfies OfferedAddress
      return [{ family, offered }]
    }),
  )
  return [...entries.filter((entry) => entry.family === 4), ...entries.filter((entry) => entry.family === 6)].map(
    (entry) => entry.offered,
  )
}

export function validateRemoteConfig(
  input: RemoteConfig,
  offered: ReadonlyArray<OfferedAddress>,
  saved?: RemoteConfig,
): RemoteConfig {
  const acknowledged = input.acknowledged || saved?.acknowledged
  if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) throw new Error("remote_port_invalid")
  const kept = acknowledged ? { acknowledged } : {}
  if (!input.enabled)
    return {
      enabled: false,
      address: typeof input.address === "string" ? input.address : "",
      port: input.port,
      ...kept,
    }
  const chosen = offered.find((item) => item.address === input.address)
  if (!chosen) throw new Error("remote_address_invalid")
  const running = saved?.enabled === true && saved.address === input.address
  if (!chosen.vpn && !running && acknowledged !== input.address) throw new Error("remote_address_unacknowledged")
  return { enabled: true, address: input.address, port: input.port, ...kept }
}
