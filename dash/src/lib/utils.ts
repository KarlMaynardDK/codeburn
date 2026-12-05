import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

export function usd(n: number | undefined | null): string {
  const v = n == null || !isFinite(n) ? 0 : n
  // Nearest cent. A zero result drops the sign so -$0.004 does not render as "-$0.00".
  const cents = Math.round((Math.abs(v) + Number.EPSILON) * 100)
  const sign = v < 0 && cents !== 0 ? '-' : ''
  const s = (cents / 100).toFixed(2)
  const [int, dec] = s.split('.')
  return sign + '$' + int!.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + dec
}

export function fmtTokens(n: number | undefined | null): string {
  const v = n == null || !isFinite(n) ? 0 : n
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B'
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K'
  return String(Math.round(v))
}

export function fmtNum(n: number | undefined | null): string {
  const v = n == null || !isFinite(n) ? 0 : n
  return v.toLocaleString()
}

export function formatSessionCount(sessions: number, basis?: 'identity' | 'partial'): string {
  if (basis !== 'identity') {
    if (sessions <= 0) return 'Session count unavailable'
    return sessions === 1 ? 'At least 1 session' : `At least ${sessions.toLocaleString()} sessions`
  }
  if (sessions === 1) return '1 session'
  return `${sessions.toLocaleString()} sessions`
}

export function compactUsd(n: number): string {
  if (!isFinite(n)) return '$0'
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(1) + 'M'
  if (a >= 1e3) return sign + '$' + (a / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k'
  return sign + '$' + Math.round(a)
}

// Forest green -> gold -> terracotta ramp for stacked series. Referenced as CSS
// custom properties so the palette follows the active theme (light or dark).
export const CHART_COLORS = [
  'var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)',
  'var(--chart-6)', 'var(--chart-7)', 'var(--chart-8)', 'var(--chart-9)', 'var(--chart-10)',
]

const MODEL_LABELS: Record<string, string> = {
  'claude-opus-4-8': 'Opus 4.8',
  'claude-opus-4-6': 'Opus 4.6',
  'claude-opus-4-7': 'Opus 4.7',
  'claude-sonnet-4-6': 'Sonnet 4.6',
  'claude-sonnet-4-5': 'Sonnet 4.5',
  'claude-haiku-4-5-20251001': 'Haiku 4.5',
  'grok-build-0.1': 'Grok Build',
  'cursor-auto': 'Cursor',
  'composer-2.5': 'Composer 2.5',
}

// Anthropic ids are `claude-<family>-<major>[-<minor>]`. Joining the version
// here keeps `claude-sonnet-5-5` as "Sonnet 5.5" instead of "Claude Sonnet 5 5".
const CLAUDE_FAMILY: Record<string, string> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
  mythos: 'Mythos',
}

function claudeShortName(id: string): string | undefined {
  const m = id.match(/^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?/)
  if (!m?.[1] || !m[2]) return undefined
  const family = CLAUDE_FAMILY[m[1]]
  if (!family) return undefined
  return `${family} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
}

// Prettify a model id for chart legends. Display-name fields (current.topModels)
// already arrive clean; history rows carry raw ids, so we map the common ones
// and lightly clean the rest.
export function label(key: string): string {
  if (MODEL_LABELS[key]) return MODEL_LABELS[key]
  if (key === 'Other' || key === 'unknown') return key
  const claude = claudeShortName(key)
  if (claude) return claude
  return key
    .replace(/^gpt-/i, 'GPT-')
    .replace(/-(\d{8,})$/, '')
    // A 1–2 digit minor (`5-5`, `4-7`) is one version, not two numbers.
    .replace(/(?<!\d)-(\d+)-(\d{1,2})(?=$|-)/g, '-$1.$2')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
}
