import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

export const SESSION_COOKIE = 'cb_team_session'
export const SESSION_MAX_AGE_S = 43200

export function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization
  if (typeof h !== 'string') return null
  const m = /^Bearer\s+(\S+)$/i.exec(h)
  return m ? m[1]! : null
}

export function readCookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie
  if (typeof raw !== 'string') return null
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return null
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_S}${secure ? '; Secure' : ''}`
}

export const OAUTH_COOKIE = 'cb_team_oauth'
export const OAUTH_COOKIE_PATH = '/auth/gitlab'

/** Holds the OAuth state and PKCE verifier between login and callback. Lax: the callback is a cross-site navigation. */
export function oauthCookie(value: string, secure: boolean): string {
  return `${OAUTH_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=${OAUTH_COOKIE_PATH}; Max-Age=600${secure ? '; Secure' : ''}`
}

export function clearedOauthCookie(secure: boolean): string {
  return `${OAUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=${OAUTH_COOKIE_PATH}; Max-Age=0${secure ? '; Secure' : ''}`
}

export function clearedSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`
}

/**
 * Same-origin guard for the viewer API (modelled on src/web-dashboard.ts, but against the
 * request's own Host rather than loopback). Returns true when the request may proceed.
 *  - an Origin header must name the same host as the Host header;
 *  - Sec-Fetch-Site, when sent, must be same-origin or none;
 *  - state-changing methods need a matching Origin or Sec-Fetch-Site: same-origin.
 */
export function isSameOriginRequest(req: IncomingMessage): boolean {
  const host = req.headers.host
  const origin = req.headers.origin
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false
  let originOk = false
  if (typeof origin === 'string') {
    try {
      if (!host || new URL(origin).host !== host) return false
      originOk = true
    } catch {
      return false
    }
  }
  const safe = req.method === 'GET' || req.method === 'HEAD'
  if (safe) return true
  return originOk || site === 'same-origin'
}

/**
 * The address to count failed attempts against. Directly served, that is the socket peer. Behind a reverse proxy
 * every socket belongs to the proxy, so one caller's failures would pause sign-in for everybody; with `trustProxy`
 * the address is the last X-Forwarded-For entry instead, which is the one the proxy itself appended. Earlier entries
 * are whatever the caller sent and are never used. Only turn it on when a proxy that sets the header is the sole way
 * in: served directly, the header is the caller's to forge.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const peer = req.socket.remoteAddress ?? 'unknown'
  if (!trustProxy) return peer
  const raw = req.headers['x-forwarded-for']
  const last = (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',').pop()!.trim()
  return isIP(last) ? last : peer
}

/** Sliding-window failure counter keyed by caller, to slow down viewer-key guessing. */
export class FailureLimiter {
  private hits = new Map<string, number[]>()
  constructor(private max = 10, private windowMs = 60_000) {}
  private recent(key: string, now: number): number[] {
    return (this.hits.get(key) ?? []).filter(t => now - t < this.windowMs)
  }
  blocked(key: string, now = Date.now()): boolean {
    const recent = this.recent(key, now)
    if (recent.length === 0) this.hits.delete(key)
    else this.hits.set(key, recent)
    return recent.length >= this.max
  }
  fail(key: string, now = Date.now()): void {
    const recent = this.recent(key, now)
    recent.push(now)
    this.hits.set(key, recent)
    if (this.hits.size > FailureLimiter.SWEEP_AT) this.sweep(now)
  }
  /** Drops callers whose failures have all aged out, so the map tracks active callers rather than every one ever seen. */
  private sweep(now: number): void {
    for (const [key, times] of this.hits) {
      if (now - times[times.length - 1]! >= this.windowMs) this.hits.delete(key)
    }
  }
  private static readonly SWEEP_AT = 1000
  get size(): number { return this.hits.size }
}

/**
 * How many spans a device may send to /v1/traces: a token bucket that fills at `perDay` spans a day and holds
 * `burstDays` days of that. A device starts with a full bucket, so its first sync can send its whole history (the
 * server accepts spans up to 183 days old) in one go; after that it earns a day's allowance per day. Every span in a
 * request counts, stored or not, because parsing and deduplicating them is the work being limited.
 *
 * Kept in memory: a restart refills every bucket. That only ever errs towards letting a device send.
 */
export class SpanBudget {
  private buckets = new Map<string, { spans: number; at: number }>()
  constructor(private perDay: number, private burstDays = 180) {}

  private capacity(scale: number): number { return this.perDay * this.burstDays * scale }

  private level(key: string, scale: number, now: number): number {
    const b = this.buckets.get(key)
    if (!b) return this.capacity(scale)
    return Math.min(this.capacity(scale), b.spans + ((now - b.at) * this.perDay * scale) / 86_400_000)
  }

  /** Milliseconds until `cost` spans fit, 0 when they fit now. Spends nothing. `perDay` 0 turns the limit off. */
  waitMs(key: string, cost: number, scale = 1, now = Date.now()): number {
    if (this.perDay <= 0) return 0
    // A request larger than the whole bucket could never fit; let it through once the bucket is full.
    const need = Math.min(Math.max(cost, 1), this.capacity(scale))
    const have = this.level(key, scale, now)
    return have >= need ? 0 : Math.ceil(((need - have) * 86_400_000) / (this.perDay * scale))
  }

  /** Spends `cost` spans if they fit and returns 0; otherwise spends nothing and returns the wait in milliseconds. */
  take(key: string, cost: number, scale = 1, now = Date.now()): number {
    const wait = this.waitMs(key, cost, scale, now)
    if (wait > 0 || this.perDay <= 0) return wait
    this.buckets.set(key, { spans: Math.max(0, this.level(key, scale, now) - Math.max(cost, 1)), at: now })
    return 0
  }
}

/** CLI version a device reports in X-Codeburn-Client-Version; null when absent or not a plain version string. */
export function clientVersion(req: IncomingMessage): string | null {
  const v = req.headers['x-codeburn-client-version']
  const value = Array.isArray(v) ? v[0] : v
  return typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(value) ? value : null
}
