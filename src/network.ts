import { request } from 'undici'
import type { IncomingHttpHeaders } from 'node:http'
import { networkInterfaces } from 'node:os'
import { createConnection } from 'node:net'
import { createLogger } from './logger.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as dgram from 'node:dgram'
import { URL } from 'node:url'

function* localInterfaces() {
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal) yield { name, address }
    }
  }
}

export function getSelfAddresses(): Set<string> {
  return new Set(Array.from(localInterfaces(), ({ address }) => address.address))
}

const scanLogger = createLogger('scanner')

// Older routers only recognize the second header. Emit both and reject
// either during discovery so mixed-version networks cannot form proxy loops.
export const ROUTER_HEADERS = ['X-WoLper', 'X-Ollama-Router'] as const

export function isRouterResponse(headers: IncomingHttpHeaders): boolean {
  return ROUTER_HEADERS.some(name => headers?.[name.toLowerCase()] !== undefined)
}

/** Only these failures prove the server couldn't have received the prompt.
 * A reset, body/headers timeout or unspecified timeout can follow acceptance. */
export function failedToConnect(err: NodeJS.ErrnoException): boolean {
  return (err.code === 'ETIMEDOUT' && err.syscall === 'connect') ||
    ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(err.code ?? '')
}

const OLLAMA_PORT = 11434
const SCAN_CONCURRENCY = 30
const SCAN_TIMEOUT_MS = 300

export class NetworkScanner {
  /**
   * Discover all /24 subnets from local network interfaces,
   * probe every host:11434, and return reachable Ollama URLs.
   */
  async scanLocalNetwork(): Promise<string[]> {
    const subnets = this._getLocalSubnets()
    if (subnets.length === 0) {
      scanLogger.debug('No local subnets found for scanning')
      return []
    }

    const candidates = subnets.flatMap((subnet) =>
      this._buildCandidates(subnet),
    )
    scanLogger.debug(
      { subnets: subnets.length, candidates: candidates.length },
      'Starting network scan',
    )

    const found: string[] = []
    for (let i = 0; i < candidates.length; i += SCAN_CONCURRENCY) {
      const batch = candidates.slice(i, i + SCAN_CONCURRENCY)
      const results = await Promise.allSettled(
        batch.map((url) => this._probeHost(url)),
      )
      for (const res of results) {
        if (res.status === 'fulfilled' && res.value !== null) {
          found.push(res.value)
        }
      }
    }

    scanLogger.debug({ found: found.length }, 'Network scan complete')
    return found
  }

  /** Probe a single host URL; returns the URL if Ollama responds, else null. */
  private async _probeHost(url: string): Promise<string | null> {
    const host = new URL(url).hostname
    const open = await this._tcpProbe(host)
    if (!open) return null
    // TCP port is open — verify it is actually Ollama (not another router instance)
    try {
      const resp = await request(`${url}/api/version`, {
        method: 'GET',
        headersTimeout: 2000,
        bodyTimeout: 2000,
        signal: AbortSignal.timeout(2000),
      })
      await resp.body.dump()
      if (resp.statusCode !== 200) return null
      if (isRouterResponse(resp.headers)) {
        scanLogger.debug({ url }, 'Skipping host — another WoLper instance')
        return null
      }
      return url
    } catch {
      return null
    }
  }

  /** TCP-level port check. Returns true if the port accepts a connection. */
  private _tcpProbe(host: string): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = createConnection({ host, port: OLLAMA_PORT })
      const cleanup = (result: boolean) => {
        socket.destroy()
        resolve(result)
      }
      const timer = setTimeout(() => cleanup(false), SCAN_TIMEOUT_MS)
      socket.once('connect', () => { clearTimeout(timer); cleanup(true) })
      socket.once('error', () => { clearTimeout(timer); cleanup(false) })
      socket.once('timeout', () => cleanup(false))
      socket.setTimeout(SCAN_TIMEOUT_MS)
    })
  }

  // Virtual/tunnel interface prefixes to skip (Docker, VPN, VMware, etc.)
  private static readonly VIRTUAL_IFACE_PREFIXES = [
    'utun', 'tun', 'tap', 'ppp',
    'docker', 'veth', 'br-',
    'vmnet', 'vmenet',
    'bridge', 'awdl', 'llw',
  ]

  /** Enumerate /24 subnet prefixes from physical non-loopback IPv4 interfaces only. */
  _getLocalSubnets(): string[] {
    const subnets = new Set<string>()
    for (const { name, address } of localInterfaces()) {
      if (address.family !== 'IPv4' || NetworkScanner.VIRTUAL_IFACE_PREFIXES.some(p => name.startsWith(p))) continue
      subnets.add(address.address.split('.').slice(0, 3).join('.'))
    }
    return [...subnets]
  }

  /** Build all host URLs for a /24 subnet prefix (1-254). */
  _buildCandidates(subnetPrefix: string): string[] {
    return Array.from(
      { length: 254 },
      (_, i) => `http://${subnetPrefix}.${i + 1}:${OLLAMA_PORT}`,
    )
  }

}

const execFileAsync = promisify(execFile)
const wakeLogger = createLogger('wol')

export function extractIp(nodeHost: string): string {
  return new URL(nodeHost).hostname
}

/**
 * Look up the MAC address for an IP via the kernel ARP/neighbour cache.
 * Tries `arp -n` first (net-tools); falls back to `ip neigh show` (iproute2)
 * which is always present on modern Linux systems (including Raspberry Pi OS).
 * Returns null for localhost addresses or when no cache entry exists.
 */
export async function arpLookup(ip: string): Promise<string | null> {
  if (ip === 'localhost' || ip.startsWith('127.') || ip === '::1') return null

  // --- attempt 1: arp (net-tools) ---
  try {
    const { stdout } = await execFileAsync('arp', ['-n', ip], { timeout: 3000 })
    const mac = parseMacArp(stdout)
    if (mac) return mac
  } catch (err: unknown) {
    // arp may exit non-zero but still print the MAC in stdout
    const stdout = (err as { stdout?: string }).stdout ?? ''
    const mac = parseMacArp(stdout)
    if (mac) return mac
    // ENOENT means arp binary not found — fall through to ip neigh
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      wakeLogger.debug({ ip, err: (err as Error).message }, 'arp lookup failed, trying ip neigh')
    }
  }

  // --- attempt 2: ip neigh (iproute2 — always available on modern Linux) ---
  try {
    const { stdout } = await execFileAsync('ip', ['neigh', 'show', ip], { timeout: 3000 })
    return parseMacIpNeigh(stdout)
  } catch (err: unknown) {
    wakeLogger.debug({ ip, err: (err as Error).message }, 'ip neigh lookup failed')
    return null
  }
}

/** Parse MAC from `arp -n` output: "192.168.1.10 ether aa:bb:cc:dd:ee:ff C eth0" */
function parseMacArp(output: string): string | null {
  const m = output.match(/ at ([0-9a-f:]+)/i)
  if (!m) return null
  const raw = m[1]
  if (raw === '(incomplete)') return null
  return normaliseMac(raw)
}

/** Parse MAC from `ip neigh show` output: "192.168.1.10 dev eth0 lladdr aa:bb:cc:dd:ee:ff REACHABLE" */
function parseMacIpNeigh(output: string): string | null {
  const m = output.match(/lladdr\s+([0-9a-f:]+)/i)
  if (!m) return null
  return normaliseMac(m[1])
}

function normaliseMac(raw: string): string | null {
  const parts = raw.split(':')
  if (parts.length !== 6) return null
  return parts.map(o => o.padStart(2, '0')).join(':').toLowerCase()
}

/** Collect all local IPv4 subnet broadcast addresses (e.g. 192.168.1.255). */
function getSubnetBroadcasts(): string[] {
  const broadcasts: string[] = []
  for (const { address: iface } of localInterfaces()) {
    if (iface.family !== 'IPv4') continue
    const parts = iface.address.split('.').map(Number)
    const maskParts = iface.netmask.split('.').map(Number)
    const broadcast = parts.map((byte, i) => byte | (~maskParts[i] & 0xff)).join('.')
    if (broadcast !== '255.255.255.255') broadcasts.push(broadcast)
  }
  return broadcasts
}

export function sendWakeOnLan(mac: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const macBytes = mac.split(':').map(h => parseInt(h, 16))
    if (macBytes.length !== 6 || macBytes.some(b => isNaN(b))) {
      reject(new Error(`Invalid MAC address: ${mac}`))
      return
    }

    const buf = Buffer.alloc(102)
    buf.fill(0xff, 0, 6)
    for (let i = 0; i < 16; i++) macBytes.forEach((b, j) => buf.writeUInt8(b, 6 + i * 6 + j))

    const targets = ['255.255.255.255', ...getSubnetBroadcasts()]
    const sock = dgram.createSocket('udp4')
    sock.bind(() => {
      sock.setBroadcast(true)
      let pending = targets.length
      let firstErr: Error | null = null
      for (const target of targets) {
        sock.send(buf, 0, buf.length, 9, target, (err) => {
          if (err && !firstErr) firstErr = err
          if (--pending === 0) {
            sock.close()
            if (firstErr) reject(firstErr)
            else resolve()
          }
        })
      }
    })
  })
}
