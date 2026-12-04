/**
 * The Apply Agent loop: snapshot the page, ask the agent for the next actions,
 * execute them, wait for the page to settle, repeat, until the application is
 * submitted, the user is needed, or the run is stopped.
 *
 * The run is saved (in the background, per tab) before every action batch, so a
 * click that loads a new page, or opens the application in a new tab, picks up
 * exactly where it left off when the content script starts there.
 */

import type { AgentHistoryItem, AgentPhase, AgentStepRequest, AgentStepResponse, ApplicationAgentMode } from '@ansly/types'
import { captchaBlocksSubmit, detectCaptchaGate } from '../apply/interventions'
import { checkAttachedResume, coverLetterMissing, findSupportingDocumentsControl, pageCheckNotes } from '../apply/page-checks'
import type { Result } from '../messages'
import { describeAction, elementLabel, executeActions, realClick, waitForSettle, type LogEntry, type StepOutcome } from './execute'
import { formSummary, snapshotPage, type PageSnapshot } from './snapshot'

export const MAX_AGENT_STEPS = 45
const MAX_SNAPSHOT_CHARS = 70_000
const STUCK_REPEATS = 4
const MAX_COVER_LETTER_HOLDS = 3
const MAX_LOG = 12
/** How long Ansly waits for the user to complete a CAPTCHA before it stops watching (they can still submit). */
const CAPTCHA_WATCH_MS = 15 * 60_000
const CAPTCHA_POLL_MS = 1000
const CAPTCHA_NOTE =
  'ANSLY CHECK: this page has a CAPTCHA the user will complete. Do not interact with it and do not ask_user about ' +
  'it. Fill every field as usual, then return the `submit` action; Ansly holds the submit until the CAPTCHA is done.'

/** Why Ansly picked this resume: its role, and the job location it matched (or the role's default). */
export interface ResumeChoice {
  role: string | null
  /** The job location Ansly detected, if any. */
  location: string | null
  /** The version's location when it matched the job's; null when the role's default was used. */
  matchedLocation: string | null
}

/** One-line summary for the Apply card, e.g. "Matched role: Backend Engineer · Matched location: Lahore". */
export function resumeChoiceText(choice: ResumeChoice | undefined): string | null {
  if (!choice) return null
  const parts = choice.role ? [`Matched role: ${choice.role}`] : []
  if (choice.matchedLocation) parts.push(`Matched location: ${choice.matchedLocation}`)
  else if (choice.location) parts.push(`Default resume (no ${choice.location} version)`)
  else parts.push('Default resume')
  return parts.join(' · ')
}

export type AgentRunStatus = 'running' | 'paused' | 'awaiting_submit' | 'done' | 'failed' | 'stopped'

export interface AgentRun {
  id: string
  job: AgentStepRequest['job']
  mode: ApplicationAgentMode
  /** Settings allow submitting without asking, or the user approved this submission. */
  submitAllowed: boolean
  /**
   * The library resume chosen for this job. `fileName` is the name employers see; `name` is the same (never the
   * library's own name, which may mention a city). `choice` explains the pick to the user (optional: runs saved
   * before location versions existed).
   */
  resume: { id: string; name: string; fileName: string; choice?: ResumeChoice } | null
  resumeUploads: number
  /** Times Ansly replaced a wrong resume the site had attached (optional: runs saved before this existed). */
  resumeSwaps?: number
  /** Times a submit was held because the page said no cover letter was added. */
  coverLetterHolds?: number
  step: number
  history: AgentHistoryItem[]
  notes: string[]
  /** What Ansly did, in plain words, for the Apply card (optional: runs saved before this existed). */
  log?: LogEntry[]
  status: AgentRunStatus
  phase: AgentPhase
  activity: string
  pause: { title: string; detail: string; question?: string } | null
  outcome: { outcome: string; detail: string } | null
  fingerprints: string[]
  startedAt: number
  updatedAt: number
}

export interface RunnerDeps {
  doc: Document
  step: (request: AgentStepRequest) => Promise<Result<AgentStepResponse>>
  /** Persists the run for this tab. */
  save: (run: AgentRun) => Promise<void>
  /** The stored run, to notice a stop or a hand-off to another tab. */
  load: () => Promise<AgentRun | null>
  uploadResume: (run: AgentRun, input: HTMLInputElement) => Promise<string>
  onChange: (run: AgentRun) => void
  onFinished?: (run: AgentRun) => void
  navigate: (url: string) => void
  ignore?: (el: Element) => boolean
  /** Controls verified deterministically (★ in the snapshot). */
  starred?: () => HTMLElement[]
  sleep?: (ms: number) => Promise<void>
  settle?: (doc: Document) => Promise<void>
}

const ACTIVE = new Set<AgentRunStatus>(['running', 'paused', 'awaiting_submit'])

/** A run still in progress (running, waiting for the user, or ready to submit). */
export function isActiveRun(run: AgentRun | null | undefined): run is AgentRun {
  return Boolean(run && ACTIVE.has(run.status))
}

export function newRun(init: Pick<AgentRun, 'id' | 'job' | 'mode' | 'submitAllowed' | 'resume'>): AgentRun {
  const now = Date.now()
  return {
    ...init,
    resumeUploads: 0,
    step: 0,
    history: [],
    notes: [],
    status: 'running',
    phase: 'finding_application',
    activity: 'Reading the page',
    pause: null,
    outcome: null,
    fingerprints: [],
    startedAt: now,
    updatedAt: now,
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class AgentRunner {
  private active = false
  private cancelled = false
  private pendingSubmit: { element: HTMLElement; label: string } | null = null

  constructor(private deps: RunnerDeps, public run: AgentRun) {}

  get running(): boolean {
    return this.active
  }

  private async update(patch: Partial<AgentRun>, persist = true): Promise<void> {
    this.run = { ...this.run, ...patch, updatedAt: Date.now() }
    this.deps.onChange(this.run)
    if (persist) await this.deps.save(this.run)
  }

  private async pause(title: string, detail: string, question?: string): Promise<void> {
    await this.update({ status: 'paused', phase: 'blocked', pause: { title, detail, ...(question ? { question } : {}) }, activity: title })
  }

  /** Stops the loop after the current action; the run can be resumed. */
  async userPause(): Promise<void> {
    this.cancelled = true
    await this.pause('Paused', 'You paused Ansly. Press Resume to continue from the current page.')
  }

  async stop(): Promise<void> {
    this.cancelled = true
    await this.update({ status: 'stopped', activity: 'Stopped', pause: null })
    this.deps.onFinished?.(this.run)
  }

  /** Continues after a pause; `answer` is the user's reply to the agent's question. */
  async resume(answer?: string): Promise<void> {
    const question = this.run.pause?.question
    const notes = answer?.trim()
      ? [...this.run.notes, question ? `Q: ${question} A: ${answer.trim()}` : answer.trim()].slice(-20)
      : this.run.notes
    await this.update({ status: 'running', pause: null, notes, fingerprints: [], activity: 'Resuming' })
    return this.start()
  }

  /** The user approved the final submission shown in the card. */
  async approveSubmit(): Promise<void> {
    const pending = this.pendingSubmit
    this.pendingSubmit = null
    await this.update({ status: 'running', submitAllowed: true, pause: null, phase: 'submitting', activity: 'Submitting your application' })
    if (pending?.element.isConnected) {
      this.recordResult(`user approved; clicked "${pending.label}" to submit`)
      this.logLines({ text: `Clicked “${pending.label}” to send the application`, ok: true })
      await this.deps.save(this.run)
      realClick(pending.element)
      await (this.deps.settle ?? ((doc) => waitForSettle(doc, 900, 8000)))(this.deps.doc)
    }
    return this.start()
  }

  /** Watches for the user to complete the CAPTCHA, then submits (only when submitting without asking is allowed). */
  private async submitWhenCaptchaCleared(): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep
    const pending = this.pendingSubmit
    const deadline = Date.now() + CAPTCHA_WATCH_MS
    while (Date.now() < deadline) {
      await sleep(CAPTCHA_POLL_MS)
      // Stopped, submitted by the user, or a new hold replaced this one.
      if (this.cancelled || this.run.status !== 'awaiting_submit' || this.pendingSubmit !== pending) return
      if (!captchaBlocksSubmit(this.deps.doc)) return this.approveSubmit()
    }
  }

  /** Adds lines to the user-facing activity list (kept in memory; saved with the next update). */
  private logLines(...entries: LogEntry[]): void {
    if (!entries.length) return
    this.run = { ...this.run, log: [...(this.run.log ?? []), ...entries].slice(-MAX_LOG) }
  }

  private recordResult(result: string): void {
    const history = [...this.run.history]
    const last = history.at(-1)
    if (last) history[history.length - 1] = { ...last, results: [...last.results, result].slice(-20) }
    this.run = { ...this.run, history }
  }

  private request(snapshot: PageSnapshot): AgentStepRequest {
    return {
      runId: this.run.id,
      step: this.run.step,
      job: this.run.job,
      pageUrl: snapshot.url.slice(0, 4000),
      pageTitle: snapshot.title.slice(0, 500),
      snapshot: snapshot.text.slice(0, MAX_SNAPSHOT_CHARS),
      elementCount: snapshot.elements.length,
      history: this.run.history.slice(-14),
      mode: this.run.mode,
      submitAllowed: this.run.submitAllowed,
      resume: this.run.resume ? { name: this.run.resume.name, fileName: this.run.resume.fileName } : null,
      userNotes: this.run.notes,
    }
  }

  private async think(snapshot: PageSnapshot): Promise<AgentStepResponse | null> {
    const sleep = this.deps.sleep ?? defaultSleep
    let last: Result<AgentStepResponse> | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      last = await this.deps.step(this.request(snapshot))
      if (last.ok) return last.data
      if (last.error.code === 'not_connected' || last.error.code === 'bad_request') break
      await sleep(1200 * (attempt + 1))
    }
    const message = last && !last.ok ? last.error.message : 'No response.'
    await this.pause('Ansly could not decide the next step', `${message} Press Resume to try again.`)
    return null
  }

  /** Runs the loop until the run leaves the running state. Safe to call twice. */
  async start(): Promise<void> {
    if (this.active) return
    this.active = true
    this.cancelled = false
    const { doc } = this.deps
    const settle = this.deps.settle ?? ((d: Document) => waitForSettle(d))
    try {
      while (this.run.status === 'running' && !this.cancelled) {
        const stored = await this.deps.load()
        if (stored && stored.id === this.run.id && stored.status !== 'running' && stored.updatedAt > this.run.updatedAt) {
          // Stopped elsewhere, or handed off to the tab the application opened in.
          this.run = stored
          this.deps.onChange(stored)
          break
        }
        if (this.run.step >= MAX_AGENT_STEPS) {
          await this.pause('Ansly needs a hand', `This application took more than ${MAX_AGENT_STEPS} steps. Check the page, then press Resume to continue.`)
          break
        }
        // Only a CAPTCHA screen with nothing else to do stops the run here. A CAPTCHA inside the application
        // form is left to the user: Ansly fills everything else and holds the submit until it is completed.
        const gate = detectCaptchaGate(doc)
        if (gate) {
          await this.pause(gate.title, gate.detail)
          break
        }

        if (await this.replaceWrongResume()) {
          await settle(doc)
          continue
        }

        const snapshot = snapshotPage(doc, { ignore: this.deps.ignore, starred: this.deps.starred?.() ?? [] })
        const notes = pageCheckNotes(doc, this.run.resume?.fileName, this.run.resumeUploads > 0, (this.run.coverLetterHolds ?? 0) > 0)
        const captchaPending = captchaBlocksSubmit(doc)
        if (captchaPending) notes.unshift(CAPTCHA_NOTE)
        if (notes.length) snapshot.text = [...notes, snapshot.text].join('\n')
        const fingerprints = [...this.run.fingerprints, snapshot.fingerprint].slice(-STUCK_REPEATS)
        if (fingerprints.length === STUCK_REPEATS && fingerprints.every((f) => f === snapshot.fingerprint)) {
          await this.update({ fingerprints: [] })
          if (captchaPending) {
            await this.pause('Complete the CAPTCHA to continue', 'The page will not move on until the CAPTCHA is done. Complete it, then press Resume.')
          } else {
            await this.pause('The page is not changing', 'Ansly tried several actions but this page stayed the same. Complete the highlighted step manually, then press Resume.')
          }
          break
        }
        await this.update({ fingerprints, activity: checkingText(snapshot, this.run.step, captchaPending) }, false)

        const plan = await this.think(snapshot)
        if (!plan || this.cancelled) break

        const item: AgentHistoryItem = {
          step: this.run.step,
          url: snapshot.url.slice(0, 500),
          status: plan.status,
          actions: plan.actions.map((action) => describeAction(action, snapshot.elements)),
          results: ['(page changed before results were recorded)'],
        }
        // Saved before acting: a click may load a new page and end this script.
        await this.update({
          step: this.run.step + 1,
          phase: plan.phase,
          activity: plan.status || 'Working on the application',
          history: [...this.run.history, item].slice(-30),
        })

        const executed = await executeActions(plan.actions, {
          elements: snapshot.elements,
          uploadResume: async (input) => {
            const result = await this.deps.uploadResume(this.run, input)
            if (result.includes('✓')) this.run = { ...this.run, resumeUploads: this.run.resumeUploads + 1 }
            return result
          },
          sleep: this.deps.sleep,
          cancelled: () => this.cancelled,
        })
        const history = [...this.run.history]
        history[history.length - 1] = { ...item, results: executed.results.length ? executed.results : ['ok'] }
        this.run = { ...this.run, history }
        this.logLines(...executed.log)

        if (!(await this.handle(executed.outcome))) break
        await this.deps.save(this.run)
        await settle(doc)
      }
    } finally {
      this.active = false
    }
  }

  /**
   * The site already has a different resume attached (Indeed keeps the last upload): attach the one chosen for
   * this job. Once per run, so a site that keeps showing its own file can't loop. Returns whether it acted.
   */
  private async replaceWrongResume(): Promise<boolean> {
    if (!this.run.resume || (this.run.resumeSwaps ?? 0) >= 1) return false
    const check = checkAttachedResume(this.deps.doc, this.run.resume.fileName, this.run.resumeUploads > 0)
    if ((check.kind !== 'mismatch' && check.kind !== 'unverified') || !check.input) return false
    await this.update({ activity: `Replacing ${check.shown[0]} with the resume chosen for this job` }, false)
    const result = await this.deps.uploadResume(this.run, check.input)
    const item: AgentHistoryItem = {
      step: this.run.step,
      url: (this.deps.doc.defaultView?.location.href ?? '').slice(0, 500),
      status: 'Attaching the resume chosen for this job',
      actions: [
        check.kind === 'unverified'
          ? `upload_resume (Ansly check: "${check.shown[0]}" on the page was not uploaded in this run; it may be another version)`
          : `upload_resume (Ansly check: the page had "${check.shown[0]}" attached, not "${this.run.resume.fileName}")`,
      ],
      results: [`upload_resume: ${result}`],
    }
    this.logLines(
      result.includes('✓')
        ? { text: `Replaced “${check.shown[0]}” with ${this.run.resume.fileName}, the resume chosen for this job`, ok: true }
        : { text: `Could not replace “${check.shown[0]}” with ${this.run.resume.fileName}`, ok: false },
    )
    await this.update({
      resumeSwaps: (this.run.resumeSwaps ?? 0) + 1,
      resumeUploads: this.run.resumeUploads + (result.includes('✓') ? 1 : 0),
      history: [...this.run.history, item].slice(-30),
    })
    return true
  }

  /** Returns whether the loop continues. */
  private async handle(outcome: StepOutcome): Promise<boolean> {
    switch (outcome.kind) {
      case 'continue':
        return true
      case 'ask_user':
        await this.pause('Ansly needs your input', outcome.question, outcome.question)
        return false
      case 'done': {
        const submitted = outcome.outcome === 'submitted'
        await this.update({
          status: submitted || outcome.outcome === 'already_applied' ? 'done' : 'failed',
          phase: 'complete',
          outcome: { outcome: outcome.outcome, detail: outcome.detail },
          activity: submitted ? 'Application submitted' : outcome.outcome === 'already_applied' ? 'You already applied to this job' : 'This job cannot be applied to',
        })
        this.deps.onFinished?.(this.run)
        return false
      }
      case 'navigate':
        await this.update({ activity: 'Opening the application form' })
        this.deps.navigate(outcome.url)
        return false
      case 'submit':
        // The page says no cover letter was added: write one before submitting (3 times at most, then let it go).
        if (coverLetterMissing(this.deps.doc) && (this.run.coverLetterHolds ?? 0) < MAX_COVER_LETTER_HOLDS) {
          this.run = { ...this.run, coverLetterHolds: (this.run.coverLetterHolds ?? 0) + 1 }
          const control = findSupportingDocumentsControl(this.deps.doc)
          if (control) {
            this.recordResult(`Ansly check: no cover letter added yet; held the submit and clicked "${elementLabel(control)}" to write one`)
            this.logLines({ text: `Held the submit: no cover letter yet, so Ansly opened “${elementLabel(control)}” to write one`, ok: null })
            await this.update({ phase: 'filling', activity: 'Adding a cover letter' })
            realClick(control)
          } else {
            this.recordResult('Ansly check: no cover letter added yet; submit held ✗ (open the cover letter section and write one first)')
            this.logLines({ text: 'Held the submit: the page says no cover letter was added yet', ok: null })
            await this.update({ phase: 'filling', activity: 'Adding a cover letter' })
          }
          return true
        }
        // Everything is filled in but the user has not completed the CAPTCHA: never submit past it.
        if (captchaBlocksSubmit(this.deps.doc)) {
          this.pendingSubmit = { element: outcome.element, label: outcome.label }
          this.recordResult(`form filled; holding "${outcome.label}" until the user completes the CAPTCHA`)
          this.logLines({ text: `Form filled. Holding “${outcome.label}” until you complete the CAPTCHA`, ok: null })
          await this.update({
            status: 'awaiting_submit',
            phase: 'reviewing',
            activity: 'Waiting for you to complete the CAPTCHA',
            pause: {
              title: 'Complete the CAPTCHA to submit',
              detail: this.run.submitAllowed
                ? `Everything is filled in. Complete the CAPTCHA on the page and Ansly will press "${outcome.label}".`
                : `Everything is filled in. Complete the CAPTCHA on the page, review the application, then press Submit application.`,
            },
          })
          if (this.run.submitAllowed) void this.submitWhenCaptchaCleared()
          return false
        }
        if (this.run.submitAllowed) {
          this.recordResult(`clicked "${outcome.label}" to submit`)
          this.logLines({ text: `Clicked “${outcome.label}” to send the application`, ok: true })
          await this.update({ phase: 'submitting', activity: 'Submitting your application' })
          realClick(outcome.element)
          await (this.deps.settle ?? ((doc) => waitForSettle(doc, 900, 8000)))(this.deps.doc)
          return true
        }
        this.pendingSubmit = { element: outcome.element, label: outcome.label }
        outcome.element.scrollIntoView?.({ block: 'center' })
        this.recordResult(`ready to submit with "${outcome.label}"; waiting for the user's approval`)
        this.logLines({ text: `Form filled. Waiting for you to approve “${outcome.label}”`, ok: null })
        await this.update({
          status: 'awaiting_submit',
          phase: 'reviewing',
          activity: 'Ready to submit',
          pause: {
            title: 'Ready to submit',
            detail: `Everything is filled in. Review the application, then let Ansly press "${outcome.label}".`,
          },
        })
        return false
    }
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** What Ansly is checking before it decides the next step, from what the page shows. */
export function checkingText(snapshot: PageSnapshot, step: number, captchaPending = false): string {
  const { fields, emptyRequired, errors } = formSummary(snapshot.text)
  if (errors) return `Fixing ${plural(errors, 'field')} the page marked as invalid`
  if (!fields) return step === 0 ? 'Reading the job page to find where to apply' : 'Reading the new page to decide the next step'
  if (emptyRequired) return `Reviewing the form: ${plural(emptyRequired, 'required field')} still empty`
  if (captchaPending) return 'Checking the form before the CAPTCHA'
  return `Checking ${plural(fields, 'field')} on this step before moving on`
}
