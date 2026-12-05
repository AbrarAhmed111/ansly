/**
 * Quick Job Outreach from the toolbar popup: paste a job ad, Ansly writes the email and sends it to the
 * address in the ad. The background owns the run and keeps its state in storage, so closing the popup
 * mid-way loses nothing: reopening it shows the progress, the review form or the result.
 */

import type { JobOutreachResponse, SendJobOutreachRequest } from '@ansly/types'
import { storage } from 'wxt/utils/storage'
import type { Result } from '../messages'

export const MIN_JOB_TEXT = 30
export const MAX_JOB_TEXT = 20_000
export const MAX_NOTES = 2_000

/** "send": write and send when nothing needs the user's eyes. "review": always stop at the review form. */
export type QuickOutreachMode = 'send' | 'review'

export const QUICK_STEPS = [
  'Finding who to email',
  'Writing your email',
  'Sending from Gmail',
] as const

export interface QuickOutreachEdits {
  recipient: string
  cc: string
  subject: string
  body: string
  resumeId: string
}

export type QuickOutreachState =
  | { phase: 'idle' }
  | { phase: 'working'; step: number; mode: QuickOutreachMode; jobText: string; notes: string; updatedAt: number }
  | {
      phase: 'review'
      jobText: string
      notes: string
      result: JobOutreachResponse
      edits: QuickOutreachEdits
      /** The user asked to send, but something needed their review first. */
      autoSendSkipped: boolean
      error: string | null
      sending: boolean
      updatedAt: number
    }
  | { phase: 'sent'; result: JobOutreachResponse; updatedAt: number }
  | { phase: 'error'; jobText: string; notes: string; mode: QuickOutreachMode; message: string; updatedAt: number }

export const IDLE: QuickOutreachState = { phase: 'idle' }

export const quickOutreachItem = storage.defineItem<QuickOutreachState>('local:quickOutreach', { fallback: IDLE })

/** A run that has not moved for this long was cut off (browser closed, extension reloaded). */
export const STALE_MS = 4 * 60_000

export function isStale(state: QuickOutreachState, now = Date.now()): boolean {
  return (state.phase === 'working' || (state.phase === 'review' && state.sending)) && now - state.updatedAt > STALE_MS
}

export function editsFrom(result: JobOutreachResponse): QuickOutreachEdits {
  return {
    recipient: result.recipient_email ?? '',
    cc: result.cc_email ?? '',
    subject: result.subject,
    body: result.body,
    resumeId: result.resume_id ?? '',
  }
}

export function validateJobText(text: string): string | null {
  if (text.trim().length < MIN_JOB_TEXT) return 'Paste the complete job ad, including how to apply.'
  if (text.length > MAX_JOB_TEXT) return 'This job ad is too long. Paste up to 20,000 characters.'
  return null
}

export interface QuickOutreachApi {
  analyze: (req: { id: string; job_text: string }) => Promise<Result<JobOutreachResponse>>
  compose: (id: string, notes: string) => Promise<Result<JobOutreachResponse>>
  send: (id: string, req: SendJobOutreachRequest) => Promise<Result<JobOutreachResponse>>
  remove: (id: string) => Promise<Result<null>>
  save: (state: QuickOutreachState) => Promise<void>
  load: () => Promise<QuickOutreachState>
  notify?: (title: string, message: string) => Promise<void>
  newId?: () => string
  now?: () => number
}

const failed = (message: string) => ({ ok: false as const, message })

function reviewState(
  jobText: string,
  notes: string,
  result: JobOutreachResponse,
  autoSendSkipped: boolean,
  now: number,
  edits?: QuickOutreachEdits,
): QuickOutreachState {
  return {
    phase: 'review',
    jobText,
    notes,
    result,
    edits: edits ?? editsFrom(result),
    autoSendSkipped,
    error: result.error_message,
    sending: false,
    updatedAt: now,
  }
}

function sentMessage(result: JobOutreachResponse): string {
  const role = [result.job_info.title, result.job_info.company].filter(Boolean).join(' at ')
  return `${role ? `${role}: ` : ''}sent to ${result.recipient_email ?? 'the employer'}.`
}

/** Analyze → compose → (send when it is safe to send without review). */
export async function runQuickOutreach(
  api: QuickOutreachApi,
  input: { jobText: string; notes: string; mode: QuickOutreachMode },
): Promise<{ ok: true; state: QuickOutreachState } | { ok: false; message: string }> {
  const now = api.now ?? Date.now
  const jobText = input.jobText.trim()
  const notes = input.notes.trim().slice(0, MAX_NOTES)
  const invalid = validateJobText(jobText)
  if (invalid) return failed(invalid)

  const current = await api.load()
  if (current.phase === 'working' && !isStale(current, now())) return failed('Ansly is already writing an email.')

  const step = async (n: number) =>
    api.save({ phase: 'working', step: n, mode: input.mode, jobText, notes, updatedAt: now() })
  const fail = async (message: string) => {
    const state: QuickOutreachState = { phase: 'error', jobText, notes, mode: input.mode, message, updatedAt: now() }
    await api.save(state)
    return { ok: true as const, state }
  }
  const finish = async (state: QuickOutreachState) => {
    await api.save(state)
    return { ok: true as const, state }
  }

  await step(0)
  const analysis = await api.analyze({ id: api.newId?.() ?? crypto.randomUUID(), job_text: jobText })
  if (!analysis.ok) return fail(analysis.error.message)
  if (analysis.data.status !== 'analyzed' && !analysis.data.body) {
    if (analysis.data.error_message) return fail(analysis.data.error_message)
    return finish(reviewState(jobText, notes, analysis.data, false, now()))
  }

  await step(1)
  const composed = await api.compose(analysis.data.id, notes)
  if (!composed.ok) return fail(composed.error.message)

  if (input.mode === 'send' && composed.data.can_auto_send) {
    await step(2)
    const sent = await api.send(composed.data.id, { automatic: true })
    if (sent.ok && sent.data.status === 'sent') {
      await api.notify?.('Application email sent', sentMessage(sent.data))
      return finish({ phase: 'sent', result: sent.data, updatedAt: now() })
    }
    const review = reviewState(jobText, notes, sent.ok ? sent.data : composed.data, true, now())
    if (!sent.ok && review.phase === 'review') review.error = sent.error.message
    return finish(review)
  }

  const review = reviewState(jobText, notes, composed.data, input.mode === 'send', now())
  if (input.mode === 'send') await api.notify?.('Your email needs a quick look', 'Open Ansly to review it and send.')
  return finish(review)
}

/** Sends the reviewed email with the user's edits. */
export async function sendReviewed(
  api: QuickOutreachApi,
  input: { edits: QuickOutreachEdits; confirmDuplicate: boolean },
): Promise<{ ok: true; state: QuickOutreachState } | { ok: false; message: string }> {
  const now = api.now ?? Date.now
  const current = await api.load()
  if (current.phase !== 'review') return failed('There is no email to send. Start again.')
  if (current.sending && !isStale(current, now())) return failed('This email is already being sent.')
  const { result } = current
  const duplicate = result.previous_contacts.length > 0
  if (duplicate && !input.confirmDuplicate) return failed('Confirm that you want to email this person again.')
  if (duplicate && !result.duplicate_confirmation_token) {
    return failed('Sending again is unavailable because duplicate confirmation is not configured on the server.')
  }

  const edits = input.edits
  await api.save({ ...current, edits, sending: true, error: null, updatedAt: now() })
  const sent = await api.send(result.id, {
    recipient_email: edits.recipient.trim(),
    cc_email: edits.cc.trim() || undefined,
    subject: edits.subject,
    body: edits.body,
    resume_id: edits.resumeId || undefined,
    ...(duplicate ? { duplicate_confirmation_token: result.duplicate_confirmation_token! } : {}),
  })
  if (sent.ok && sent.data.status === 'sent') {
    const state: QuickOutreachState = { phase: 'sent', result: sent.data, updatedAt: now() }
    await api.save(state)
    return { ok: true, state }
  }
  const state: QuickOutreachState = {
    ...current,
    result: sent.ok ? sent.data : result,
    edits,
    sending: false,
    error: sent.ok ? sent.data.error_message ?? 'The email was not sent. Check it and try again.' : sent.error.message,
    updatedAt: now(),
  }
  await api.save(state)
  return { ok: true, state }
}

/** Clears the popup. An unsent draft is deleted, so it does not linger in the user's outreach history. */
export async function resetQuickOutreach(api: QuickOutreachApi): Promise<void> {
  const current = await api.load()
  if (current.phase === 'review' && !current.sending && current.result.status !== 'sent') {
    await api.remove(current.result.id)
  }
  await api.save(IDLE)
}
