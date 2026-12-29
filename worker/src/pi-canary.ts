const MAX_WINDOW_MS = 15 * 60_000
const CONFIG = /^(\d{13}):(\d{13}):([0-9a-f]{64})$/
const encoder = new TextEncoder()

export interface PiCanary {
  startsAt: number
  expiresAt: number
  fingerprint: string
}

export function activePiCanary(value: string, now: number): PiCanary | null {
  const match = CONFIG.exec(value)
  if (!match) return null
  const startsAt = Number(match[1])
  const expiresAt = Number(match[2])
  if (now < startsAt || now >= expiresAt || expiresAt - startsAt > MAX_WINDOW_MS) return null
  return { startsAt, expiresAt, fingerprint: match[3]! }
}

export async function piCanaryFingerprint(sessionId: string, chatJid: string, fromMe: boolean, text: string) {
  const encoded = encoder.encode(JSON.stringify(['pi-live-canary-v1', sessionId, chatJid, fromMe, text]))
  const bytes = await crypto.subtle.digest('SHA-256', encoded)
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function canDispatchPiLive(value: string | undefined, fingerprint: string | undefined, now: number) {
  if (!value) return fingerprint === undefined
  return fingerprint !== undefined && activePiCanary(value, now)?.fingerprint === fingerprint
}
