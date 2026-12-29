export * as AddressGuard from "./address-guard"

import { BlockList, isIP } from "node:net"

const IPV4_BLOCKED = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const

const IPV6_BLOCKED = [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const

const blocked = new BlockList()
IPV4_BLOCKED.forEach(([network, prefix]) => blocked.addSubnet(network, prefix, "ipv4"))
IPV6_BLOCKED.forEach(([network, prefix]) => blocked.addSubnet(network, prefix, "ipv6"))
blocked.addAddress("168.63.129.16", "ipv4")

const METADATA_NAMES = new Set(["metadata", "metadata.google.internal", "instance-data"])

export const bare = (hostname: string) =>
  hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase()

export function isBlockedAddress(address: string): boolean {
  const value = bare(address).split("%")[0]
  const family = isIP(value)
  if (family === 4) return blocked.check(value, "ipv4")
  if (family !== 6) return true
  const embedded = embeddedIPv4(value)
  if (embedded) return blocked.check(embedded, "ipv4")
  return blocked.check(value, "ipv6")
}

export function isBlockedHost(hostname: string) {
  const host = bare(hostname)
  if (isIP(host)) return isBlockedAddress(host)
  return host === "localhost" || host.endsWith(".localhost") || METADATA_NAMES.has(host)
}

function embeddedIPv4(address: string) {
  const groups = expand(address)
  const zero = (end: number) => groups.slice(0, end).every((group) => group === 0)
  const dotted = (high: number, low: number) => [high >> 8, high & 255, low >> 8, low & 255].join(".")
  if (zero(5) && groups[5] === 0xffff) return dotted(groups[6], groups[7])
  if (zero(6) && groups[6] !== 0) return dotted(groups[6], groups[7])
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return dotted(groups[6], groups[7])
  }
  if (groups[0] === 0x2002) return dotted(groups[1], groups[2])
  return undefined
}

function expand(address: string) {
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::")
  const parse = (part: string | undefined) => (part ? part.split(":").map((group) => parseInt(group, 16)) : [])
  const left = parse(head)
  const right = parse(tail)
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
}
