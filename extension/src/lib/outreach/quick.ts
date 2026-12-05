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
  sleep?: (ms: number) => Promise<void>
  /** How long a sent email stays on screen before the next queued job replaces it. */
  sentPauseMs?: number
}

/** The "Application sent" screen shows this long before the next job in the queue starts by itself. */
export const SENT_PAUSE_MS = 5_000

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

let gate: Promise<unknown> = Promise.resolve()

/**
 * Runs `task` after every task queued before it. Deciding to start, queue or drain reads and then writes
 * storage; two shortcut presses in a row must not both see "nothing in progress" or overwrite each other's queue.
 */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = gate.then(task, task)
  gate = run.catch(() => undefined)
  return run
}

/**
 * Analyze → compose → (send when it is safe to send without review).
 * `claimed`: the caller already saved the working state for this job (inside `serial`).
 */
export async function runQuickOutreach(
  api: QuickOutreachApi,
  input: { jobText: string; notes: string; mode: QuickOutreachMode },
  claimed = false,
): Promise<{ ok: true; state: QuickOutreachState } | { ok: false; message: string }> {
  const now = api.now ?? Date.now
  const jobText = input.jobText.trim()
  const notes = input.notes.trim().slice(0, MAX_NOTES)
  const invalid = validateJobText(jobText)
  if (invalid) return failed(invalid)

  const step = async (n: number) =>
    api.save({ phase: 'working', step: n, mode: input.mode, jobText, notes, updatedAt: now() })

  if (!claimed) {
    const busy = await serial(async () => {
      const current = await api.load()
      if (current.phase === 'working' && !isStale(current, now())) return true
      await step(0)
      return false
    })
    if (busy) return failed('Ansly is already writing an email.')
  }
  const fail = async (message: string) => {
    const state: QuickOutreachState = { phase: 'error', jobText, notes, mode: input.mode, message, updatedAt: now() }
    await api.save(state)
    return { ok: true as const, state }
  }
  const finish = async (state: QuickOutreachState) => {
    await api.save(state)
    return { ok: true as const, state }
  }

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

/** A job post waiting its turn: pressing the shortcut while an email is in progress queues the next one. */
export interface QueuedOutreach {
  id: string
  jobText: string
  notes: string
  mode: QuickOutreachMode
  addedAt: number
}

export const MAX_QUEUE = 10

export const outreachQueueItem = storage.defineItem<QueuedOutreach[]>('local:quickOutreachQueue', { fallback: [] })

export interface OutreachQueueApi {
  loadQueue: () => Promise<QueuedOutreach[]>
  saveQueue: (queue: QueuedOutreach[]) => Promise<void>
  /**
   * Runs long work after the caller has its answer. The background passes one that keeps the worker alive:
   * Chrome stops a worker whose single message takes over 5 minutes, which a queue of jobs easily does.
   * Without it (tests) the work is awaited.
   */
  detach?: (work: () => Promise<void>) => void
}

/**
 * An email is in progress: being written or sent, or waiting for the user to review it. The queue waits for it.
 * A failed run also holds the queue, so the user sees the error before the next job replaces it.
 */
export function holdsQueue(state: QuickOutreachState, now = Date.now()): boolean {
  if (isStale(state, now)) return false
  return state.phase === 'working' || state.phase === 'review' || state.phase === 'error'
}

const sameAd = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

/**
 * Starts writing from `input` now, or queues it behind the email in progress.
 * When it starts, it also works through the queue (see `drainQueue`) before returning.
 */
export async function enqueueOutreach(
  api: QuickOutreachApi & OutreachQueueApi,
  input: { jobText: string; notes: string; mode: QuickOutreachMode },
): Promise<{ ok: true; queued: false } | { ok: true; queued: true; position: number } | { ok: false; message: string }> {
  const now = api.now ?? Date.now
  const jobText = input.jobText.trim()
  const invalid = validateJobText(jobText)
  if (invalid) return failed(invalid)
  const notes = input.notes.trim().slice(0, MAX_NOTES)
  const decision = await serial(async () => {
    const current = await api.load()
    if (!holdsQueue(current, now())) {
      // Claim the run now, so a press right after this one queues behind it.
      await api.save({ phase: 'working', step: 0, mode: input.mode, jobText, notes, updatedAt: now() })
      return null
    }
    const queue = await api.loadQueue()
    const inProgress = 'jobText' in current && sameAd(current.jobText, jobText)
    const existing = queue.findIndex((item) => sameAd(item.jobText, jobText))
    if (inProgress) return failed('Ansly is already working on this job.')
    if (existing >= 0) return { ok: true as const, queued: true as const, position: existing + 1 }
    if (queue.length >= MAX_QUEUE) return failed(`The queue is full (${MAX_QUEUE} jobs). Wait for one to finish.`)
    const item: QueuedOutreach = {
      id: api.newId?.() ?? crypto.randomUUID(),
      jobText: jobText.slice(0, MAX_JOB_TEXT),
      notes,
      mode: input.mode,
      addedAt: now(),
    }
    await api.saveQueue([...queue, item])
    return { ok: true as const, queued: true as const, position: queue.length + 1 }
  })
  if (decision) return decision
  const work = async () => {
    const run = await runQuickOutreach(api, { ...input, jobText }, true)
    if (run.ok) await drainQueue(api)
  }
  if (api.detach) api.detach(work)
  else await work()
  return { ok: true, queued: false }
}

/**
 * The background worker just started. A run saved as in progress died with the previous worker (they live in
 * its memory): one cut off before sending goes back to the front of the queue; one cut off while sending is
 * shown to the user (it may have gone out). Then the queue carries on.
 */
export async function recoverOutreach(api: QuickOutreachApi & OutreachQueueApi): Promise<void> {
  const now = api.now ?? Date.now
  await serial(async () => {
    const current = await api.load()
    if (current.phase === 'working' && current.step < 2) {
      const queue = await api.loadQueue()
      if (!queue.some((item) => sameAd(item.jobText, current.jobText))) {
        const item: QueuedOutreach = {
          id: api.newId?.() ?? crypto.randomUUID(),
          jobText: current.jobText,
          notes: current.notes,
          mode: current.mode,
          addedAt: now(),
        }
        await api.saveQueue([item, ...queue])
      }
      await api.save(IDLE)
    } else if (current.phase === 'working') {
      await api.save({
        phase: 'error',
        jobText: current.jobText,
        notes: current.notes,
        mode: current.mode,
        message: 'Ansly was interrupted while sending. Check your Gmail Sent folder before trying again.',
        updatedAt: now(),
      })
    } else if (current.phase === 'review' && current.sending) {
      await api.save({
        ...current,
        sending: false,
        error: 'Ansly was interrupted while sending. Check your Gmail Sent folder before sending again.',
        updatedAt: now(),
      })
    }
  })
  await drainQueue(api)
}

let draining = false

/** Writes the queued jobs one after another, while nothing holds the queue (an email sent, discarded or done). */
export async function drainQueue(api: QuickOutreachApi & OutreachQueueApi): Promise<void> {
  if (draining) return
  draining = true
  try {
    const now = api.now ?? Date.now
    const sleep = api.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const pause = api.sentPauseMs ?? SENT_PAUSE_MS
    for (;;) {
      // Let the user see "Application sent" before the next job replaces it ("Start now" ends the wait early).
      for (;;) {
        const current = await api.load()
        const left = current.phase === 'sent' ? pause - (now() - current.updatedAt) : 0
        if (left <= 0) break
        await sleep(Math.min(left, 250))
      }
      const next = await serial(async () => {
        if (holdsQueue(await api.load(), now())) return null
        const [first, ...rest] = await api.loadQueue()
        if (!first) return null
        await api.saveQueue(rest)
        await api.save({ phase: 'working', step: 0, mode: first.mode, jobText: first.jobText, notes: first.notes, updatedAt: now() })
        return first
      })
      if (!next) return
      await runQuickOutreach(api, next, true)
    }
  } finally {
    draining = false
  }
}

export async function removeQueued(api: OutreachQueueApi, id: string): Promise<void> {
  await serial(async () => api.saveQueue((await api.loadQueue()).filter((item) => item.id !== id)))
}
