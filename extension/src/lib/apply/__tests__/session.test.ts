import { beforeEach, describe, expect, it } from 'vitest'
import {
  recallApplicationAnswer,
  rememberApplicationAnswer,
  rememberApplyOfferDismissal,
  wasApplyOfferDismissed,
} from '../session'

describe('application offer dismissal', () => {
  beforeEach(() => sessionStorage.clear())

  it('remembers dismissal for the current application session only', () => {
    expect(wasApplyOfferDismissed('job:software engineer|example co')).toBe(false)
    rememberApplyOfferDismissal('job:software engineer|example co')
    expect(wasApplyOfferDismissed('job:software engineer|example co')).toBe(true)
    expect(wasApplyOfferDismissed('job:data analyst|example co')).toBe(false)
  })

  it('persists a confirmed application answer across steps', () => {
    rememberApplicationAnswer('application:123', 'notice_period', '0 Days')
    expect(recallApplicationAnswer('application:123', 'notice_period')).toBe('0 Days')
  })
})
