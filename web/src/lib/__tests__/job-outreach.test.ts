import type { JobOutreachResponse } from '@ansly/types'
import {
  addAddress,
  applicationLinks,
  openReviewReasons,
  removeAddress,
  sendBlockers,
  wordCount,
} from '@/lib/job-outreach'

const RESUME = '22222222-2222-2222-2222-222222222222'

function result(overrides: Partial<JobOutreachResponse> = {}): JobOutreachResponse {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    status: 'needs_review',
    job_info: {
      title: 'Backend Engineer',
      company: 'Acme',
      role_family: 'backend',
      seniority: null,
      technologies: [],
      responsibilities: [],
      requirements: [],
      application_method: 'email',
      application_method_evidence: '',
      application_emails: [],
      application_cc_emails: [],
      recipient_email: null,
      recipient_emails: [],
      recipient_confident: false,
      recipient_ambiguous: false,
      recipient_evidence: '',
      application_instructions: null,
      instructions_present: false,
      instructions_confident: true,
      instructions_evidence: '',
      requested_subject: null,
      subject_uncertain: false,
    },
    recipient_email: null,
    cc_email: null,
    subject: 'Backend Engineer – Sam',
    body: 'Hello',
    resume_id: null,
    resume_selection: 'needs_selection',
    match_confidence: 'low',
    match_reason: 'Weak match for this role.',
    recommended_resume: null,
    resumes: [],
    review_reasons: [
      'No valid application email address was confidently identified.',
      'Weak match for this role.',
      'This recipient was previously contacted for an equivalent role. Review before sending again.',
    ],
    previous_contacts: [],
    duplicate_confirmation_token: null,
    error_code: null,
    error_message: null,
    sent_at: null,
    can_auto_send: false,
    can_send: false,
    ...overrides,
  }
}

const edits = (overrides = {}) => ({
  recipient: '',
  cc: '',
  subject: 'Subject',
  body: 'Body',
  resumeId: '',
  resumeIds: [RESUME],
  ...overrides,
})

describe('sendBlockers', () => {
  it('lists what is missing, then nothing once the form is complete', () => {
    expect(sendBlockers(result(), edits())).toEqual([
      "Add the recipient's email address.",
      'Choose a resume to attach.',
    ])
    expect(sendBlockers(result(), edits({ recipient: 'jobs@acme.test', resumeId: RESUME }))).toEqual([])
  })

  it('catches bad addresses and a recipient repeated in CC', () => {
    expect(sendBlockers(result(), edits({ recipient: 'jobs@acme', cc: 'x@y.com', resumeId: RESUME }))).toEqual([
      'Fix the recipient email address.',
    ])
    expect(sendBlockers(result(), edits({ recipient: 'a@b.com', cc: 'A@b.com', resumeId: RESUME }))).toEqual([
      'Remove the recipient from CC.',
    ])
  })

  it('explains portal jobs and unknown send outcomes instead of listing fields', () => {
    const portal = result()
    portal.job_info = { ...portal.job_info, application_method: 'portal' }
    expect(sendBlockers(portal, edits())).toEqual(['This job takes applications through its own website.'])
    expect(sendBlockers(result({ error_code: 'outcome_unknown' }), edits())[0]).toMatch(/Sent folder/)
  })
})

describe('openReviewReasons', () => {
  it('drops warnings the user has resolved but keeps the duplicate-contact warning', () => {
    expect(openReviewReasons(result(), edits({ recipient: 'jobs@acme.test', resumeId: RESUME }))).toEqual([
      'This recipient was previously contacted for an equivalent role. Review before sending again.',
    ])
    expect(openReviewReasons(result(), edits())).toHaveLength(3)
  })
})

describe('address lists', () => {
  it('adds and removes without duplicates', () => {
    expect(addAddress('a@b.com', 'A@B.com')).toBe('a@b.com')
    expect(addAddress('a@b.com', 'c@d.com')).toBe('a@b.com, c@d.com')
    expect(addAddress('', 'c@d.com')).toBe('c@d.com')
    expect(removeAddress('a@b.com; c@d.com', 'C@d.com')).toBe('a@b.com')
  })
})

describe('applicationLinks', () => {
  it('finds unique web addresses, trimming punctuation', () => {
    expect(applicationLinks('Apply at https://jobs.acme.test/123. Or https://www.acme.test, or https://jobs.acme.test/123')).toEqual([
      { url: 'https://jobs.acme.test/123', host: 'jobs.acme.test' },
      { url: 'https://www.acme.test', host: 'acme.test' },
    ])
  })
})

it('counts words', () => {
  expect(wordCount('  one two\nthree ')).toBe(3)
  expect(wordCount('   ')).toBe(0)
})
