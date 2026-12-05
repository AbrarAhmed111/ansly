import type { JobOutreachResponse } from '@ansly/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import {
  drainQueue,
  enqueueOutreach,
  holdsQueue,
  IDLE,
  outreachQueueItem,
  removeQueued,
  isStale,
  quickOutreachItem,
  recoverOutreach,
  resetQuickOutreach,
  runQuickOutreach,
  sendReviewed,
  STALE_MS,
  type OutreachQueueApi,
  type QuickOutreachApi,
  type QuickOutreachState,
} from '../outreach/quick'

const AD = 'Senior React engineer at Acme. Send your CV to jobs@acme.com with the subject "React".'

function response(patch: Partial<JobOutreachResponse> = {}): JobOutreachResponse {
  return {
    id: 'o1',
    status: 'draft',
    job_info: {
      title: 'Senior React engineer', company: 'Acme', role_family: null, seniority: null, technologies: [],
      responsibilities: [], requirements: [], application_method: 'email', application_method_evidence: '',
      application_emails: ['jobs@acme.com'], application_cc_emails: [], recipient_email: 'jobs@acme.com',
      recipient_emails: ['jobs@acme.com'], recipient_confident: true, recipient_ambiguous: false, recipient_evidence: '',
      application_instructions: null, instructions_present: true, instructions_confident: true, instructions_evidence: '',
      requested_subject: 'React', subject_uncertain: false,
    },
    recipient_email: 'jobs@acme.com', cc_email: null, subject: 'React', body: 'Hello', resume_id: 'r1',
    resume_selection: 'auto', match_confidence: 'high', match_reason: null, recommended_resume: null,
    resumes: [{ id: 'r1', label: null, name: 'CV', file_name: 'cv.pdf', file_type: 'pdf' }],
    review_reasons: [], previous_contacts: [], duplicate_confirmation_token: null, error_code: null,
    error_message: null, sent_at: null, can_auto_send: true, can_send: true,
    ...patch,
  }
}

function api(overrides: Partial<QuickOutreachApi & OutreachQueueApi> = {}): QuickOutreachApi & OutreachQueueApi {
  let ids = 0
  return {
    loadQueue: () => outreachQueueItem.getValue(),
    saveQueue: (queue) => outreachQueueItem.setValue(queue),
    analyze: vi.fn(async () => ({ ok: true as const, data: response({ status: 'analyzed', body: '' }) })),
    compose: vi.fn(async () => ({ ok: true as const, data: response() })),
    send: vi.fn(async () => ({ ok: true as const, data: response({ status: 'sent', sent_at: '2026-12-05' }) })),
    remove: vi.fn(async () => ({ ok: true as const, data: null })),
    save: (state) => quickOutreachItem.setValue(state),
    load: () => quickOutreachItem.getValue(),
    notify: vi.fn(async () => undefined),
    newId: () => `req-${++ids}`,
    sentPauseMs: 0,
    ...overrides,
  }
}

describe('runQuickOutreach', () => {
  beforeEach(() => fakeBrowser.reset())

  it('writes and sends when nothing needs review', async () => {
    const deps = api()
    const run = await runQuickOutreach(deps, { jobText: AD, notes: ' Start in 2 weeks ', mode: 'send' })
    expect(run.ok && run.state.phase).toBe('sent')
    expect(deps.compose).toHaveBeenCalledWith('o1', 'Start in 2 weeks')
    expect(deps.send).toHaveBeenCalledWith('o1', { automatic: true })
    expect(deps.notify).toHaveBeenCalledOnce()
    expect((await quickOutreachItem.getValue()).phase).toBe('sent')
  })

  it('stops at review when the server will not auto-send', async () => {
    const deps = api({
      compose: vi.fn(async () => ({
        ok: true as const,
        data: response({ status: 'needs_review', can_auto_send: false, review_reasons: ['Check the subject.'] }),
      })),
    })
    const run = await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'send' })
    expect(deps.send).not.toHaveBeenCalled()
    const state = run.ok ? run.state : null
    expect(state?.phase).toBe('review')
    expect(state?.phase === 'review' && state.autoSendSkipped).toBe(true)
  })

  it('never sends in review mode', async () => {
    const deps = api()
    const run = await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'review' })
    expect(deps.send).not.toHaveBeenCalled()
    expect(run.ok && run.state.phase).toBe('review')
  })

  it('shows a Gmail problem from the send as a review error', async () => {
    const deps = api({
      send: vi.fn(async () => ({
        ok: true as const,
        data: response({ status: 'needs_review', error_code: 'reauth_required', error_message: 'Reconnect Gmail to send.' }),
      })),
    })
    const run = await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'send' })
    const state = run.ok ? run.state : null
    expect(state?.phase === 'review' && state.error).toBe('Reconnect Gmail to send.')
  })

  it('records API failures as an error the popup can retry', async () => {
    const deps = api({ compose: vi.fn(async () => ({ ok: false as const, error: { code: 'server' as const, message: 'Busy' } })) })
    const run = await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'send' })
    expect(run.ok && run.state).toMatchObject({ phase: 'error', message: 'Busy', jobText: AD })
  })

  it('rejects a too-short ad without calling the API', async () => {
    const deps = api()
    const run = await runQuickOutreach(deps, { jobText: 'short', notes: '', mode: 'send' })
    expect(run.ok).toBe(false)
    expect(deps.analyze).not.toHaveBeenCalled()
  })

  it('refuses to start twice, unless the first run went stale', async () => {
    const working: QuickOutreachState = { phase: 'working', step: 1, mode: 'send', jobText: AD, notes: '', updatedAt: 1_000 }
    await quickOutreachItem.setValue(working)
    expect((await runQuickOutreach(api({ now: () => 2_000 }), { jobText: AD, notes: '', mode: 'send' })).ok).toBe(false)
    expect(isStale(working, 1_000 + STALE_MS + 1)).toBe(true)
    const later = await runQuickOutreach(api({ now: () => 1_000 + STALE_MS + 1 }), { jobText: AD, notes: '', mode: 'send' })
    expect(later.ok && later.state.phase).toBe('sent')
  })
})

describe('sendReviewed', () => {
  beforeEach(() => fakeBrowser.reset())

  const edits = { recipient: 'jobs@acme.com', cc: '', subject: 'React', body: 'Edited', resumeId: 'r1' }

  it('sends the user edits', async () => {
    const deps = api()
    await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'review' })
    const run = await sendReviewed(deps, { edits, confirmDuplicate: false })
    expect(run.ok && run.state.phase).toBe('sent')
    expect(deps.send).toHaveBeenCalledWith('o1', expect.objectContaining({ body: 'Edited', recipient_email: 'jobs@acme.com' }))
  })

  it('needs confirmation before emailing someone again', async () => {
    const previous = [{ history_id: 'h', recipient_email: 'jobs@acme.com', role_title: 'Dev', company_name: null, source: 'job_outreach', sent_at: null }]
    const deps = api({
      compose: vi.fn(async () => ({
        ok: true as const,
        data: response({ can_auto_send: false, previous_contacts: previous, duplicate_confirmation_token: 'tok' }),
      })),
    })
    await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'send' })
    expect((await sendReviewed(deps, { edits, confirmDuplicate: false })).ok).toBe(false)
    await sendReviewed(deps, { edits, confirmDuplicate: true })
    expect(deps.send).toHaveBeenCalledWith('o1', expect.objectContaining({ duplicate_confirmation_token: 'tok' }))
  })
})

describe('resetQuickOutreach', () => {
  beforeEach(() => fakeBrowser.reset())

  it('deletes an unsent draft', async () => {
    const deps = api()
    await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'review' })
    await resetQuickOutreach(deps)
    expect(deps.remove).toHaveBeenCalledWith('o1')
    expect(await quickOutreachItem.getValue()).toEqual(IDLE)
  })

  it('keeps a sent email', async () => {
    const deps = api()
    await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'send' })
    await resetQuickOutreach(deps)
    expect(deps.remove).not.toHaveBeenCalled()
  })
})

describe('outreach queue', () => {
  beforeEach(() => fakeBrowser.reset())

  const OTHER = 'Data engineer at Foo. Email jobs@foo.io with your CV and a short note about pipelines.'
  const working = (jobText = AD): QuickOutreachState => ({ phase: 'working', step: 1, mode: 'send', jobText, notes: '', updatedAt: Date.now() })

  it('starts at once when nothing is in progress', async () => {
    const deps = api()
    const result = await enqueueOutreach(deps, { jobText: AD, notes: '', mode: 'send' })
    expect(result).toEqual({ ok: true, queued: false })
    expect((await quickOutreachItem.getValue()).phase).toBe('sent')
  })

  it('queues behind the email in progress, once per job', async () => {
    await quickOutreachItem.setValue(working())
    const deps = api()
    expect(await enqueueOutreach(deps, { jobText: OTHER, notes: '', mode: 'review' })).toEqual({ ok: true, queued: true, position: 1 })
    expect(await enqueueOutreach(deps, { jobText: ` ${OTHER}
`, notes: '', mode: 'review' })).toEqual({ ok: true, queued: true, position: 1 })
    expect((await enqueueOutreach(deps, { jobText: AD, notes: '', mode: 'send' })).ok).toBe(false)
    expect(deps.analyze).not.toHaveBeenCalled()
    expect(await outreachQueueItem.getValue()).toHaveLength(1)
  })

  it('a review waiting for the user holds the queue; sending it starts the next job', async () => {
    const deps = api()
    await runQuickOutreach(deps, { jobText: AD, notes: '', mode: 'review' })
    await enqueueOutreach(deps, { jobText: OTHER, notes: '', mode: 'send' })
    expect(holdsQueue(await quickOutreachItem.getValue())).toBe(true)
    await drainQueue(deps)
    expect(await outreachQueueItem.getValue()).toHaveLength(1)

    await sendReviewed(deps, { edits: { recipient: 'jobs@acme.com', cc: '', subject: 'React', body: 'Hi', resumeId: 'r1' }, confirmDuplicate: false })
    await drainQueue(deps)
    expect(await outreachQueueItem.getValue()).toHaveLength(0)
    expect(deps.analyze).toHaveBeenLastCalledWith(expect.objectContaining({ job_text: OTHER }))
  })

  it('works through the whole queue when each email sends', async () => {
    const deps = api()
    await outreachQueueItem.setValue([
      { id: 'a', jobText: AD, notes: '', mode: 'send', addedAt: 1 },
      { id: 'b', jobText: OTHER, notes: '', mode: 'send', addedAt: 2 },
    ])
    await drainQueue(deps)
    expect(deps.analyze).toHaveBeenCalledTimes(2)
    expect(await outreachQueueItem.getValue()).toEqual([])
  })

  it('a failed run holds the queue until the user retries or skips', async () => {
    const deps = api({ compose: vi.fn(async () => ({ ok: false as const, error: { code: 'server' as const, message: 'Busy' } })) })
    await outreachQueueItem.setValue([
      { id: 'a', jobText: AD, notes: '', mode: 'send', addedAt: 1 },
      { id: 'b', jobText: OTHER, notes: '', mode: 'send', addedAt: 2 },
    ])
    await drainQueue(deps)
    expect((await quickOutreachItem.getValue()).phase).toBe('error')
    expect((await outreachQueueItem.getValue()).map((item) => item.id)).toEqual(['b'])
  })

  it('presses at the same moment: the first starts, the others queue in order', async () => {
    const deps = api()
    const THIRD = 'Backend engineer (Go) at Lumen Pay. Remote. Apply by email to talent@lumenpay.io with your CV.'
    const first = enqueueOutreach(deps, { jobText: AD, notes: '', mode: 'review' })
    const [second, third] = await Promise.all([
      enqueueOutreach(deps, { jobText: OTHER, notes: '', mode: 'review' }),
      enqueueOutreach(deps, { jobText: THIRD, notes: '', mode: 'review' }),
    ])
    expect(second).toEqual({ ok: true, queued: true, position: 1 })
    expect(third).toEqual({ ok: true, queued: true, position: 2 })
    expect(await first).toEqual({ ok: true, queued: false })
    expect(deps.analyze).toHaveBeenCalledOnce()
    expect((await outreachQueueItem.getValue()).map((item) => item.jobText)).toEqual([OTHER, THIRD])
  })

  it('keeps the sent screen up for a moment, then starts the next job by itself', async () => {
    let clock = 10_000
    const deps = api({ now: () => clock, sleep: async (ms) => void (clock += ms), sentPauseMs: 5_000 })
    await quickOutreachItem.setValue({ phase: 'sent', result: response({ status: 'sent' }), updatedAt: clock })
    await outreachQueueItem.setValue([{ id: 'b', jobText: OTHER, notes: '', mode: 'review', addedAt: 1 }])
    await drainQueue(deps)
    expect(clock).toBeGreaterThanOrEqual(15_000)
    expect(deps.analyze).toHaveBeenCalledWith(expect.objectContaining({ job_text: OTHER }))
    expect(await outreachQueueItem.getValue()).toEqual([])
  })

  it('answers at once and runs the job (and the queue) in the background when it can', async () => {
    const jobs: (() => Promise<void>)[] = []
    const deps = api({ detach: (work) => void jobs.push(work) })
    expect(await enqueueOutreach(deps, { jobText: AD, notes: '', mode: 'send' })).toEqual({ ok: true, queued: false })
    expect((await quickOutreachItem.getValue()).phase).toBe('working')
    expect(await enqueueOutreach(deps, { jobText: OTHER, notes: '', mode: 'send' })).toEqual({ ok: true, queued: true, position: 1 })
    await jobs[0]!()
    expect(deps.analyze).toHaveBeenCalledTimes(2)
    expect(await outreachQueueItem.getValue()).toEqual([])
  })

  it('a worker restart puts a run cut off before sending back in front and carries on', async () => {
    await quickOutreachItem.setValue({ phase: 'working', step: 1, mode: 'send', jobText: AD, notes: '', updatedAt: Date.now() })
    await outreachQueueItem.setValue([{ id: 'b', jobText: OTHER, notes: '', mode: 'send', addedAt: 1 }])
    const deps = api()
    await recoverOutreach(deps)
    expect(deps.analyze).toHaveBeenNthCalledWith(1, expect.objectContaining({ job_text: AD }))
    expect(deps.analyze).toHaveBeenNthCalledWith(2, expect.objectContaining({ job_text: OTHER }))
    expect(await outreachQueueItem.getValue()).toEqual([])
  })

  it('a worker restart during sending asks the user to check Gmail and holds the queue', async () => {
    await quickOutreachItem.setValue({ phase: 'working', step: 2, mode: 'send', jobText: AD, notes: '', updatedAt: Date.now() })
    await outreachQueueItem.setValue([{ id: 'b', jobText: OTHER, notes: '', mode: 'send', addedAt: 1 }])
    const deps = api()
    await recoverOutreach(deps)
    expect((await quickOutreachItem.getValue()).phase).toBe('error')
    expect(deps.analyze).not.toHaveBeenCalled()
    expect(await outreachQueueItem.getValue()).toHaveLength(1)
  })

  it('removes a queued job', async () => {
    await outreachQueueItem.setValue([{ id: 'a', jobText: AD, notes: '', mode: 'send', addedAt: 1 }])
    await removeQueued(api(), 'a')
    expect(await outreachQueueItem.getValue()).toEqual([])
  })
})
