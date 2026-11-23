import { describe, expect, it } from 'vitest'
import { normalizeApplicationAnswer, optionForAnswer, resolveNoticePeriod } from '../form-intelligence'

describe('notice-period semantic resolution', () => {
  it('maps immediately available profile answers to zero days', () => {
    expect(resolveNoticePeriod({ notice_period: 'Immediately available' })).toEqual({
      kind: 'resolved',
      canonical: '0',
      answer: '0 Days',
      alternatives: ['0', '0 days', 'Immediately', 'Immediate', 'No notice period', 'Available immediately'],
    })
  })

  it('normalizes equivalent notice-period text', () => {
    expect(normalizeApplicationAnswer('Notice Period (Days)', 'Available immediately')).toBe('0 Days')
    expect(normalizeApplicationAnswer('Notice Period (Days)', 'No notice period')).toBe('0 Days')
  })

  it('matches zero against dropdown alternatives', () => {
    expect(optionForAnswer('Notice Period (Days)', '0 Days', ['7 Days', '15 Days', '0 Days', '30 Days'])).toBe('0 Days')
    expect(optionForAnswer('Notice Period (Days)', '0 Days', ['Immediately', '7 Days', '30 Days'])).toBe('Immediately')
  })

  it('does not invent a notice period when no equivalent is available', () => {
    expect(resolveNoticePeriod({ notice_period: 'Three months' }).kind).toBe('unknown')
  })
})
