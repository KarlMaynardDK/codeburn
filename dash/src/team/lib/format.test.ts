import { describe, expect, it } from 'vitest'

import { label, usd } from '../../lib/utils'

describe('usd', () => {
  it('always shows two decimal places, rounded to the nearest cent', () => {
    expect(usd(0)).toBe('$0.00')
    expect(usd(0.004)).toBe('$0.00')
    expect(usd(0.005)).toBe('$0.01')
    expect(usd(0.04)).toBe('$0.04')
    expect(usd(0.616)).toBe('$0.62')
    expect(usd(1.267)).toBe('$1.27')
    expect(usd(1267.956)).toBe('$1,267.96')
    expect(usd(-1.2)).toBe('-$1.20')
    expect(usd(-0.004)).toBe('$0.00')
  })
})

describe('label', () => {
  it('joins a minor version instead of repeating the number', () => {
    expect(label('claude-sonnet-5-5')).toBe('Sonnet 5.5')
    expect(label('claude-opus-5-5')).toBe('Opus 5.5')
    expect(label('claude-fable-5-2')).toBe('Fable 5.2')
    expect(label('claude-haiku-5-5')).toBe('Haiku 5.5')
    expect(label('claude-mythos-5-2')).toBe('Mythos 5.2')
    expect(label('claude-fable-5-1')).toBe('Fable 5.1')
    expect(label('claude-haiku-4-5')).toBe('Haiku 4.5')
    expect(label('claude-sonnet-4-5')).toBe('Sonnet 4.5')
    expect(label('grok-4.7')).toBe('Grok 4.7')
    expect(label('grok-4-7')).toBe('Grok 4.7')
  })

  it('keeps names that are already a single token', () => {
    expect(label('unknown')).toBe('unknown')
    expect(label('cursor-auto')).toBe('Cursor')
    expect(label('sonnet')).toBe('Sonnet')
  })
})
