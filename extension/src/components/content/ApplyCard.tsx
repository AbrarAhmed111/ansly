import type { AgentPhase, ApplicationAgentMode } from '@ansly/types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { type DetectedJob, type ExtractResult } from '@/lib/job/detect'
import { send } from '@/lib/messages'
import { findIndeedApplyAction } from '@/lib/apply/navigation'
import { uploadResumeToInput } from '@/lib/apply/resume'
import { AgentRunner, newRun, resumeChoiceText, type AgentRun } from '@/lib/agent/runner'
import { Brand, Icon, LogoMark } from '@/components/brand'

type View =
  | { step: 'pill' }
  | { step: 'offer' }
  | { step: 'preparing'; activity: string }
  | { step: 'email'; activity: string }
  | { step: 'agent' }
  | { step: 'email_done'; detail: string }
  | { step: 'error'; detail: string }

const PHASES: { phase: AgentPhase; label: string }[] = [
  { phase: 'finding_application', label: 'Open' },
  { phase: 'filling', label: 'Fill' },
  { phase: 'reviewing', label: 'Review' },
  { phase: 'submitting', label: 'Submit' },
]
const PHASE_ORDER: AgentPhase[] = ['finding_application', 'filling', 'reviewing', 'submitting', 'complete']
const EMAIL_IN_TEXT = /[\w.+-]+@[\w-]+\.[\w.-]+/

function platformOf(host: string) {
  for (const name of ['indeed', 'linkedin', 'greenhouse', 'lever', 'workday', 'ashby', 'smartrecruiters', 'workable', 'bamboohr'] as const) {
    if (host.includes(name)) return name
  }
  return 'company' as const
}

/** The listing's own location field (job board metadata / JSON-LD), used to pick a city version of the resume. */
function locationFor(extracted: ExtractResult, fallback: DetectedJob): string | null {
  const value = extracted.ok ? extracted.job.location : extracted.partial?.location ?? fallback.location
  return value?.trim().slice(0, 300) || null
}

/**
 * The text around the job title ("AI Engineer (Copilot) / Arpatech - Karachi" on Indeed's application pages), sent
 * as the form location so the server can still find the job's city when the listing's own location field is missing.
 */
function headerLocationText(): string | null {
  const title = document.querySelector<HTMLElement>('[data-testid*="job-title" i], [data-testid*="jobTitle" i], h1')
  const header = title?.parentElement?.parentElement ?? title?.parentElement
  const text = (header?.innerText || header?.textContent || '').replace(/\s+/g, ' ').trim()
  return text && text.length <= 400 ? text.slice(0, 300) : null
}

/** The job as the agent should know it: the detected posting, else what this page says about itself. */
function jobFor(extracted: ExtractResult, fallback: DetectedJob) {
  if (extracted.ok) {
    const { title, company, url, description } = extracted.job
    return { title, company, url, description: description.slice(0, 8000) }
  }
  const heading = document.querySelector('h1')?.textContent?.replace(/\s+/g, ' ').trim()
  const main = document.querySelector<HTMLElement>('main, [role=main], article') ?? document.body
  return {
    title: (extracted.partial?.title || fallback.title || heading || document.title || 'this job').slice(0, 300),
    company: (extracted.partial?.company || fallback.company || '').slice(0, 300),
    url: window.location.href.slice(0, 2000),
    description: (extracted.partial?.description || main?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 8000),
  }
}

function indeedJobId(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.searchParams.get('vjk') ?? parsed.searchParams.get('jk')
  } catch {
    return null
  }
}

/** Recent action results, newest last, for the live activity list. */
function recentLog(run: AgentRun): { text: string; ok: boolean | null }[] {
  if (run.log) return run.log.slice(-5)
  // Runs saved before the plain-words log existed.
  return run.history.slice(-3).flatMap((item) =>
    item.results
      .filter((result) => !result.startsWith('(page changed'))
      .map((result) => ({
        text: result.replace(/\s*[✓✗]\s*/g, ' ').replace(/^(\w+) \[\d+\]:?\s*/, '').trim(),
        ok: result.includes('✗') ? false : result.includes('✓') ? true : null,
      })),
  ).slice(-5)
}

export function ApplyCard({
  job,
  jobKey,
  autoOffer,
  extract,
  mode,
  automaticSubmissionEnabled,
  stacked,
  initialRun = null,
  onDismiss,
}: {
  job: DetectedJob
  jobKey: string
  autoOffer: boolean
  extract: () => ExtractResult
  mode: ApplicationAgentMode
  automaticSubmissionEnabled: boolean
  stacked: boolean
  /** A run already in progress in this tab (continued after a page load or from the tab that opened this one). */
  initialRun?: AgentRun | null
  onDismiss: () => void
}) {
  const [view, setView] = useState<View>(() =>
    initialRun ? { step: 'agent' } : { step: autoOffer ? 'offer' : 'pill' },
  )
  const [run, setRun] = useState<AgentRun | null>(initialRun)
  const [answer, setAnswer] = useState('')
  const [minimized, setMinimized] = useState(false)
  const runner = useRef<AgentRunner | null>(null)
  const serverRun = useRef(false)
  const mounted = useRef(true)

  useEffect(() => () => {
    mounted.current = false
  }, [])

  // A new job (SPA navigation) resets the offer, but never a run in progress.
  useEffect(() => {
    if (runner.current) return
    setView(initialRun ? { step: 'agent' } : { step: autoOffer ? 'offer' : 'pill' })
  }, [jobKey, autoOffer, initialRun])

  const report = useCallback((current: AgentRun) => {
    if (!serverRun.current) return
    if (current.status === 'done' || current.status === 'failed' || current.status === 'stopped') {
      void send('completeApplication', {
        id: current.id,
        request: {
          status: current.status === 'done' ? 'submitted' : current.status === 'stopped' ? 'cancelled' : 'failed',
          submissionEvidence: { outcome: current.outcome, steps: current.step, url: window.location.href },
        },
      })
    }
  }, [])

  const attach = useCallback((initial: AgentRun) => {
    const instance = new AgentRunner({
      doc: document,
      step: (request) => send('agentStep', request),
      save: async (current) => {
        await send('agentSaveRun', current)
      },
      load: async () => {
        const stored = await send('agentGetRun', null)
        return stored.ok ? stored.data : null
      },
      uploadResume: async (current, input) => {
        if (/image\//i.test(input.accept) || /\.(?:png|jpe?g|webp)\b/i.test(input.accept)) {
          const photo = await send('getProfileAvatar', null)
          if (!photo.ok) return `could not access your profile photo: ${photo.error.message} ✗`
          if (!photo.data) return 'no profile photo is set in Ansly yet ✗'
          try {
            return (await uploadResumeToInput(input, photo.data.url, photo.data.fileName))
              ? 'attached your Ansly profile photo ✓'
              : 'the page did not accept your profile photo ✗'
          } catch (error) {
            return `photo upload failed: ${error instanceof Error ? error.message : String(error)} ✗`
          }
        }
        if (!current.resume) return 'no resume file is available to upload ✗ (choose a resume the site already has, or ask the user)'
        // Every location version shares one name, so a same-named file only counts once Ansly attached it this run.
        if (current.resumeUploads > 0 && [...(input.files ?? [])].some((file) => file.name === current.resume!.fileName)) {
          return 'resume already attached ✓'
        }
        const download = await send('downloadRoleResume', { id: current.resume.id })
        if (!download.ok) return `could not download ${current.resume.fileName}: ${download.error.message} ✗`
        try {
          return (await uploadResumeToInput(input, download.data.url, current.resume.fileName))
            ? `attached ${current.resume.fileName} ✓`
            : 'the page did not accept the file ✗'
        } catch (error) {
          return `upload failed: ${error instanceof Error ? error.message : String(error)} ✗`
        }
      },
      onChange: (current) => {
        if (!mounted.current) return
        setRun(current)
        if (current.status === 'paused' && serverRun.current) {
          void send('setApplicationStatus', { id: current.id, request: { status: 'human_intervention' } })
        }
      },
      onFinished: report,
      navigate: (url) => window.location.assign(url),
      starred: () => {
        const id = indeedJobId(initial.job.url)
        if (!id || !/(^|\.)indeed\./.test(window.location.hostname)) return []
        const target = findIndeedApplyAction(document, { id, title: initial.job.title, company: initial.job.company, url: initial.job.url })
        return target.ok ? [target.element] : []
      },
    }, initial)
    runner.current = instance
    setRun(initial)
    setView({ step: 'agent' })
    return instance
  }, [report])

  // Continue a run that started on an earlier page (or in the tab that opened this one).
  useEffect(() => {
    if (!initialRun || runner.current) return
    serverRun.current = true
    const instance = attach(initialRun)
    const enabledHere = initialRun.pause?.title.startsWith('Enable Ansly on')
    if (initialRun.status === 'running' || (initialRun.status === 'paused' && enabledHere)) {
      if (initialRun.status === 'paused') void instance.resume()
      else void instance.start()
    }
  }, [initialRun, attach])

  /** Direct employer email, when the posting asks for applications by email. */
  const tryEmailRoute = useCallback(async (description: string, runId: string): Promise<boolean> => {
    if (!EMAIL_IN_TEXT.test(description)) return false
    setView({ step: 'email', activity: 'Checking how this employer accepts applications' })
    const analysis = await send('analyzeJobOutreach', { id: crypto.randomUUID(), job_text: description })
    if (!analysis.ok) return false
    const info = analysis.data.job_info
    if (!(info.application_method === 'email' && info.recipient_confident && !info.recipient_ambiguous && info.recipient_email)) {
      return false
    }
    setView({ step: 'email', activity: 'Writing your application email' })
    const composed = await send('composeJobOutreach', { id: analysis.data.id, request: { mode: 'analyze_and_send' } })
    if (!composed.ok) {
      setView({ step: 'error', detail: `Email preparation failed: ${composed.error.message}` })
      return true
    }
    if (composed.data.status === 'needs_review' || !composed.data.can_auto_send) {
      setView({
        step: 'error',
        detail: composed.data.review_reasons.join(' ') || 'The application email needs your review in Job Outreach before it is sent.',
      })
      return true
    }
    setView({ step: 'email', activity: 'Sending your application email' })
    const sent = await send('sendJobOutreach', { id: composed.data.id, request: { automatic: true } })
    if (sent.ok && sent.data.status === 'sent') {
      setView({ step: 'email_done', detail: `Application email sent to ${sent.data.recipient_email ?? 'the employer'}.` })
      if (serverRun.current) {
        void send('completeApplication', {
          id: runId,
          request: {
            status: 'email_sent',
            jobOutreachId: sent.data.id,
            resumeId: sent.data.resume_id,
            recipientEmail: sent.data.recipient_email,
            emailSubject: sent.data.subject,
            submissionEvidence: { sentAt: sent.data.sent_at, status: sent.data.status },
          },
        })
      }
      return true
    }
    setView({
      step: 'error',
      detail: sent.ok ? sent.data.error_message ?? 'The send outcome was uncertain. Check Gmail before retrying.' : sent.error.message,
    })
    return true
  }, [])

  const start = useCallback(async () => {
    if (view.step === 'preparing' || runner.current?.running) return
    setView({ step: 'preparing', activity: 'Analyzing the job' })
    try {
      const extracted = extract()
      const target = jobFor(extracted, job)
      const id = crypto.randomUUID()
      const started = await send('startApplication', {
        id,
        jobKey: jobKey.slice(0, 128) || id,
        title: target.title || 'Job application',
        company: target.company || null,
        jobUrl: target.url,
        platform: platformOf(window.location.hostname),
        route: 'website',
        behaviorMode: mode,
      })
      serverRun.current = started.ok
      if (started.ok) {
        void send('authorizeApplication', {
          id,
          request: { route: 'email_then_website', websiteSubmissionAllowed: automaticSubmissionEnabled },
        })
      }

      if (await tryEmailRoute(target.description, id)) return

      setView({ step: 'preparing', activity: 'Choosing your best resume' })
      let resume: AgentRun['resume'] = null
      const match = await send('matchRoleResume', {
        title: target.title,
        company: target.company,
        technologies: [],
        responsibilities: [],
        requirements: target.description,
        location: locationFor(extracted, job),
        formLocation: headerLocationText(),
      })
      if (match.ok && match.data.resumeId && match.data.confidence !== 'none' && (match.data.confidence !== 'low' || mode === 'aggressive')) {
        const library = await send('getRoleResumes', null)
        const found = library.ok ? library.data.items.find((item) => item.id === match.data.resumeId) : undefined
        if (found) {
          // The employer-facing name only: the library name may mention the version's city.
          const fileName = match.data.fileName ?? found.fileName ?? `Resume.${found.fileType}`
          resume = {
            id: found.id,
            name: fileName,
            fileName,
            choice: {
              role: match.data.roleLabel ?? found.roleLabel ?? null,
              location: match.data.location ?? null,
              matchedLocation: match.data.matchedLocation ?? null,
            },
          }
        }
      }

      const fresh = newRun({ id, job: target, mode, submitAllowed: automaticSubmissionEnabled, resume })
      await send('agentSaveRun', fresh)
      if (!mounted.current) return
      void attach(fresh).start()
    } catch (error) {
      setView({ step: 'error', detail: error instanceof Error ? error.message : 'The Apply Agent could not start.' })
    }
  }, [view.step, extract, job, jobKey, mode, automaticSubmissionEnabled, tryEmailRoute, attach])

  const close = useCallback(() => {
    if (runner.current && run && (run.status === 'running' || run.status === 'awaiting_submit' || run.status === 'paused')) {
      setMinimized(true)
      return
    }
    if (run && !runner.current?.running) void send('agentClearRun', null)
    onDismiss()
  }, [run, onDismiss])

  if (view.step === 'pill' || minimized) {
    const busy = minimized && run?.status === 'running'
    return (
      <div className={`apply-pill-wrap${stacked ? ' stacked' : ''}`}>
        <button
          className="pill apply-pill"
          onClick={() => (minimized ? setMinimized(false) : setView({ step: 'offer' }))}
          aria-label={minimized ? 'Show Ansly Apply Agent' : `Apply to ${job.title}`}
        >
          <LogoMark size={16} />
          <span className="pill-brand">{minimized ? 'Ansly Agent' : 'Apply with Ansly'}</span>
          {minimized && run && <span className="pill-job">{busy ? run.activity : run.pause?.title ?? run.activity}</span>}
          {busy && <span className="live-dot on" aria-hidden />}
        </button>
      </div>
    )
  }

  const phaseIndex = run ? PHASE_ORDER.indexOf(run.phase === 'blocked' ? 'filling' : run.phase) : 0

  return (
    <div className="tailor-card apply-card" role="dialog" aria-label="Ansly Apply Agent">
      <div className="header">
        <Brand />
        <span className="spacer" />
        <button className="icon-btn" onClick={close} aria-label={run?.status === 'running' ? 'Minimize' : 'Close'} title={run?.status === 'running' ? 'Minimize' : 'Close'}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="body">
        {view.step === 'offer' && (
          <>
            <div className="tailor-title">Apply to {job.title}</div>
            {job.company && <div className="tailor-description">{job.company}</div>}
            <p className="tailor-description">
              Ansly Agent opens the application, picks your best resume, answers every question from your profile, and moves through each step.
              {automaticSubmissionEnabled ? ' It submits when everything is complete.' : ' You approve the final submit.'}
            </p>
            <div className="tailor-actions">
              <button className="btn primary" onClick={() => void start()}>Apply with Ansly</button>
              <button className="btn" onClick={onDismiss}>Not now</button>
            </div>
          </>
        )}

        {(view.step === 'preparing' || view.step === 'email') && (
          <>
            <div className="tailor-title">{view.step === 'email' ? 'Email application' : 'Getting ready'}</div>
            <div className="agent-activity"><span className="live-dot on" aria-hidden />{view.activity}</div>
          </>
        )}

        {view.step === 'agent' && run && (
          <>
            <div className="tailor-title">{run.job.title || 'Job application'}</div>
            {run.job.company && <div className="tailor-description">{run.job.company}</div>}
            {run.resume && (
              <div className="tailor-description agent-resume" title={resumeChoiceText(run.resume.choice) ?? undefined}>
                Resume selected: {run.resume.fileName}
                {resumeChoiceText(run.resume.choice) && <><br />{resumeChoiceText(run.resume.choice)}</>}
              </div>
            )}
            <ol className="agent-phases" aria-label="Progress">
              {PHASES.map((item, index) => (
                <li
                  key={item.phase}
                  className={index < phaseIndex || run.status === 'done' ? 'done' : index === phaseIndex ? 'current' : ''}
                >
                  {item.label}
                </li>
              ))}
            </ol>

            {run.status === 'running' && (
              <div className="agent-activity" aria-live="polite">
                <span className="live-dot on" aria-hidden />
                {run.activity}
              </div>
            )}

            {run.status !== 'done' && recentLog(run).length > 0 && (
              <ul className="agent-log">
                {recentLog(run).map((entry, index) => (
                  <li key={index} className={entry.ok === false ? 'failed' : entry.ok ? 'ok' : ''}>{entry.text}</li>
                ))}
              </ul>
            )}

            {run.status === 'running' && (
              <div className="tailor-actions">
                <button className="btn" onClick={() => void runner.current?.userPause()}>Pause</button>
                <button className="btn" onClick={() => setMinimized(true)}>Minimize</button>
              </div>
            )}

            {run.status === 'paused' && run.pause && (
              <>
                <div className="agent-callout">
                  <strong>{run.pause.title}</strong>
                  <span>{run.pause.detail}</span>
                </div>
                {run.pause.question && (
                  <textarea
                    className="agent-answer"
                    rows={3}
                    value={answer}
                    placeholder="Type your answer (or fill it on the page and press Resume)"
                    onChange={(event) => setAnswer(event.target.value)}
                  />
                )}
                <div className="tailor-actions">
                  <button
                    className="btn primary"
                    onClick={() => {
                      const reply = answer
                      setAnswer('')
                      void runner.current?.resume(reply)
                    }}
                  >
                    {run.pause.question && answer.trim() ? 'Answer and continue' : 'Resume'}
                  </button>
                  <button className="btn" onClick={() => void runner.current?.stop()}>Stop</button>
                </div>
              </>
            )}

            {run.status === 'awaiting_submit' && (
              <>
                <div className="agent-callout ready">
                  <strong>{run.pause?.title ?? 'Ready to submit'}</strong>
                  <span>{run.pause?.detail ?? 'Everything is filled in. Review the page, then submit.'}</span>
                </div>
                <div className="tailor-actions">
                  <button className="btn primary" onClick={() => void runner.current?.approveSubmit()}>Submit application</button>
                  <button className="btn" onClick={() => void runner.current?.stop()}>I'll submit myself</button>
                </div>
              </>
            )}

            {run.status === 'done' && (
              <>
                <div className="agent-callout ready">
                  <strong>{run.outcome?.outcome === 'already_applied' ? 'Already applied' : 'Application submitted'}</strong>
                  <span>{run.outcome?.detail || 'Ansly confirmed the application on the page.'}</span>
                </div>
                <button className="btn" onClick={close}>Close</button>
              </>
            )}

            {(run.status === 'failed' || run.status === 'stopped') && (
              <>
                <div className="agent-callout">
                  <strong>{run.status === 'stopped' ? 'Stopped' : 'Could not apply'}</strong>
                  <span>{run.outcome?.detail || run.activity}</span>
                </div>
                <button className="btn" onClick={close}>Close</button>
              </>
            )}
          </>
        )}

        {view.step === 'email_done' && (
          <>
            <div className="tailor-title">Application sent</div>
            <div className="tailor-description">{view.detail}</div>
            <button className="btn" onClick={onDismiss}>Close</button>
          </>
        )}

        {view.step === 'error' && (
          <>
            <div className="tailor-title">Could not continue</div>
            <div className="tailor-description">{view.detail}</div>
            <div className="tailor-actions">
              <button className="btn primary" onClick={() => setView({ step: 'offer' })}>Try again</button>
              <button className="btn" onClick={onDismiss}>Close</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
