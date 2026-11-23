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
import { detectCaptcha } from '../apply/interventions'
import type { Result } from '../messages'
import { describeAction, executeActions, realClick, waitForSettle, type StepOutcome } from './execute'
import { snapshotPage, type PageSnapshot } from './snapshot'

export const MAX_AGENT_STEPS = 45
const MAX_SNAPSHOT_CHARS = 70_000
const STUCK_REPEATS = 4

export type AgentRunStatus = 'running' | 'paused' | 'awaiting_submit' | 'done' | 'failed' | 'stopped'

export interface AgentRun {
  id: string
  job: AgentStepRequest['job']
  mode: ApplicationAgentMode
  /** Settings allow submitting without asking, or the user approved this submission. */
  submitAllowed: boolean
  resume: { id: string; name: string; fileName: string } | null
  resumeUploads: number
  step: number
  history: AgentHistoryItem[]
  notes: string[]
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
      await this.deps.save(this.run)
      realClick(pending.element)
      await (this.deps.settle ?? ((doc) => waitForSettle(doc, 900, 8000)))(this.deps.doc)
    }
    return this.start()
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
        const captcha = detectCaptcha(doc)
        if (captcha) {
          await this.pause(captcha.title, captcha.detail)
          break
        }

        const snapshot = snapshotPage(doc, { ignore: this.deps.ignore, starred: this.deps.starred?.() ?? [] })
        const fingerprints = [...this.run.fingerprints, snapshot.fingerprint].slice(-STUCK_REPEATS)
        if (fingerprints.length === STUCK_REPEATS && fingerprints.every((f) => f === snapshot.fingerprint)) {
          await this.update({ fingerprints: [] })
          await this.pause('The page is not changing', 'Ansly tried several actions but this page stayed the same. Complete the highlighted step manually, then press Resume.')
          break
        }
        await this.update({ fingerprints, activity: this.run.step === 0 ? 'Reading the page' : 'Thinking about the next step' }, false)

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

        if (!(await this.handle(executed.outcome))) break
        await this.deps.save(this.run)
        await settle(doc)
      }
    } finally {
      this.active = false
    }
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
        if (this.run.submitAllowed) {
          this.recordResult(`clicked "${outcome.label}" to submit`)
          await this.update({ phase: 'submitting', activity: 'Submitting your application' })
          realClick(outcome.element)
          await (this.deps.settle ?? ((doc) => waitForSettle(doc, 900, 8000)))(this.deps.doc)
          return true
        }
        this.pendingSubmit = { element: outcome.element, label: outcome.label }
        outcome.element.scrollIntoView?.({ block: 'center' })
        this.recordResult(`ready to submit with "${outcome.label}"; waiting for the user's approval`)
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
