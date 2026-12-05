import type { JobOutreachResponse } from '@ansly/types'
import { useEffect, useRef, useState } from 'react'
import { storage } from 'wxt/utils/storage'
import { Icon, IconTile } from '@/components/brand'
import { send } from '@/lib/messages'
import {
  isStale,
  MAX_JOB_TEXT,
  MAX_NOTES,
  quickOutreachItem,
  QUICK_STEPS,
  validateJobText,
  type QuickOutreachEdits,
  type QuickOutreachMode,
  type QuickOutreachState,
} from '@/lib/outreach/quick'

/** What the user typed before starting, kept when the popup closes. */
const draftItem = storage.defineItem<{ jobText: string; notes: string }>('local:quickOutreachDraft', {
  fallback: { jobText: '', notes: '' },
})

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const split = (value: string) => value.split(/[,\s;]+/).filter(Boolean)
const valid = (value: string) => split(value).every((address) => ADDRESS.test(address))

/** What still stops the email from going out, in the order the user would fix it. */
export function sendBlockers(result: JobOutreachResponse, edits: QuickOutreachEdits): string[] {
  if (result.error_code === 'outcome_unknown') return ['This email may already have been sent. Check Gmail’s Sent folder.']
  if (result.job_info.application_method === 'portal') return ['This job takes applications on its own website.']
  const blockers: string[] = []
  const to = split(edits.recipient)
  if (!to.length) blockers.push('Add the recipient’s email address.')
  else if (!valid(edits.recipient)) blockers.push('Fix the recipient’s email address.')
  if (!valid(edits.cc)) blockers.push('Fix the CC address.')
  if (!edits.subject.trim()) blockers.push('Add a subject.')
  if (!edits.body.trim()) blockers.push('Write the email.')
  if (!result.resumes.some((resume) => resume.id === edits.resumeId)) blockers.push('Choose a resume to attach.')
  return blockers
}

/** Server review reasons the user has not dealt with yet in the form. */
function openReasons(result: JobOutreachResponse, edits: QuickOutreachEdits): string[] {
  const hasRecipient = split(edits.recipient).length > 0 && valid(edits.recipient)
  const resumeChosen = result.resumes.some((resume) => resume.id === edits.resumeId)
  return result.review_reasons.filter((reason) => {
    if (hasRecipient && /application email address|more than one application recipient/i.test(reason)) return false
    if (resumeChosen && (reason === result.match_reason || /suitable resume|resume matching|choose a resume/i.test(reason))) {
      return false
    }
    return reason !== result.error_message
  })
}

function roleLine(result: JobOutreachResponse): string | null {
  const { title, company } = result.job_info
  return [title, company].filter(Boolean).join(' · ') || null
}

const needsGmail = (message: string | null | undefined) => Boolean(message && /gmail|email connection|connect.*email/i.test(message))

/** Text the user selected on the current page (any frame). Needs activeTab, which opening the popup grants. */
async function selectedText(): Promise<string> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  if (tab?.id == null || !tab.url?.startsWith('http')) return ''
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => window.getSelection()?.toString() ?? '',
    })
    return results
      .map((r) => (typeof r.result === 'string' ? r.result : ''))
      .sort((a, b) => b.length - a.length)[0]
      ?.trim() ?? ''
  } catch {
    return ''
  }
}

export function Outreach() {
  const [state, setState] = useState<QuickOutreachState | null>(null)
  const [draft, setDraft] = useState<{ jobText: string; notes: string } | null>(null)
  const [showNotes, setShowNotes] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    void quickOutreachItem.getValue().then(setState)
    void draftItem.getValue().then((value) => {
      setDraft(value)
      if (value.notes) setShowNotes(true)
    })
    const unwatch = quickOutreachItem.watch((value) => setState(value))
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => {
      unwatch()
      window.clearInterval(timer)
    }
  }, [])

  if (!state || !draft) return null

  const updateDraft = (patch: Partial<{ jobText: string; notes: string }>) => {
    const next = { ...draft, ...patch }
    setDraft(next)
    void draftItem.setValue(next)
  }

  const start = async (mode: QuickOutreachMode, jobText = draft.jobText, notes = draft.notes) => {
    const invalid = validateJobText(jobText)
    if (invalid) return setError(invalid)
    setError(null)
    // Show progress at once; the background confirms it through storage.
    setState({ phase: 'working', step: 0, mode, jobText, notes, updatedAt: Date.now() })
    const result = await send('quickOutreachStart', { jobText, notes, mode })
    if (!result.ok) {
      setError(result.error.message)
      setState(await quickOutreachItem.getValue())
    } else {
      setState(result.data)
    }
  }

  const reset = async (keepText: boolean) => {
    if (!keepText) updateDraft({ jobText: '', notes: '' })
    setError(null)
    setState({ phase: 'idle' })
    await send('quickOutreachReset', null)
  }

  const stale = isStale(state, now)

  return (
    <section className="card outreach" aria-label="Job Outreach">
      <div className="card-head">
        <IconTile icon="mail" tone={state.phase === 'sent' ? 'success' : 'accent'} />
        <div className="card-head-text">
          <h2>{state.phase === 'sent' ? 'Email sent' : 'Job Outreach'}</h2>
          <p className="muted">
            {state.phase === 'sent'
              ? roleLine(state.result) ?? 'Your application is on its way.'
              : state.phase === 'review'
                ? roleLine(state.result) ?? 'Check the email, then send it.'
                : 'Paste a job ad. Ansly writes the email and sends it from your Gmail.'}
          </p>
        </div>
      </div>

      {(state.phase === 'idle' || state.phase === 'error' || stale) && (
        <Compose
          draft={state.phase === 'error' ? { jobText: draft.jobText || state.jobText, notes: draft.notes || state.notes } : draft}
          showNotes={showNotes}
          setShowNotes={setShowNotes}
          error={error ?? (state.phase === 'error' ? state.message : stale ? 'Ansly was interrupted. Try again.' : null)}
          hint={hint}
          onChange={(patch) => {
            setError(null)
            setHint(null)
            updateDraft(patch)
          }}
          onUseSelection={async () => {
            const text = await selectedText()
            if (!text) return setHint('Select the job ad on the page first, then click this again.')
            setHint(null)
            updateDraft({ jobText: text.slice(0, MAX_JOB_TEXT) })
          }}
          onStart={(mode) => void start(mode)}
        />
      )}

      {state.phase === 'working' && !stale && <Progress step={state.step} mode={state.mode} />}

      {state.phase === 'review' && !stale && (
        <Review state={state} onDiscard={() => void reset(false)} onEditAd={() => void reset(true)} />
      )}

      {state.phase === 'sent' && <Sent result={state.result} onNext={() => void reset(false)} />}
    </section>
  )
}

function Compose({ draft, showNotes, setShowNotes, error, hint, onChange, onUseSelection, onStart }: {
  draft: { jobText: string; notes: string }
  showNotes: boolean
  setShowNotes: (value: boolean) => void
  error: string | null
  hint: string | null
  onChange: (patch: Partial<{ jobText: string; notes: string }>) => void
  onUseSelection: () => void
  onStart: (mode: QuickOutreachMode) => void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const length = draft.jobText.length

  return (
    <>
      <div className="field">
        <div className="field-head">
          <label htmlFor="outreach-ad">Job ad</label>
          <button type="button" className="link with-icon small" onClick={onUseSelection} title="Use the text selected on this page">
            <Icon name="file" size={13} />
            Use selected text
          </button>
        </div>
        <textarea
          id="outreach-ad"
          ref={ref}
          rows={6}
          maxLength={MAX_JOB_TEXT}
          value={draft.jobText}
          onChange={(e) => onChange({ jobText: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) onStart('send')
          }}
          placeholder="Paste the full job ad, including how to apply and the email address."
        />
        <div className="field-foot">
          {hint ? <span className="muted">{hint}</span> : <span className="muted"><kbd>Ctrl</kbd> + <kbd>Enter</kbd> to send</span>}
          <span className="muted num">{length ? `${length.toLocaleString()} / 20,000` : ''}</span>
        </div>
      </div>

      {showNotes ? (
        <div className="field">
          <label htmlFor="outreach-notes">Instructions <span className="muted">(optional)</span></label>
          <textarea
            id="outreach-notes"
            rows={2}
            maxLength={MAX_NOTES}
            value={draft.notes}
            onChange={(e) => onChange({ notes: e.target.value })}
            placeholder="e.g. Mention I can start in two weeks."
          />
        </div>
      ) : (
        <button type="button" className="link quiet with-icon small add-notes" onClick={() => setShowNotes(true)}>
          <Icon name="sparkles" size={13} />
          Add instructions for the email
        </button>
      )}

      {error && <Alert tone="danger" message={error} gmail={needsGmail(error)} />}

      <div className="actions">
        <button className="btn" onClick={() => onStart('review')} title="Write the email and let me check it before it is sent">
          Review first
        </button>
        <button className="btn primary" onClick={() => onStart('send')}>
          <Icon name="mail" size={15} />
          Write & send
        </button>
      </div>
    </>
  )
}

function Progress({ step, mode }: { step: number; mode: QuickOutreachMode }) {
  const steps = mode === 'send' ? QUICK_STEPS : QUICK_STEPS.slice(0, 2)
  return (
    <div className="progress" aria-live="polite">
      <ol className="steps">
        {steps.map((label, index) => (
          <li key={label} className={index < step ? 'done' : index === step ? 'current' : ''}>
            {index < step ? <Icon name="check" size={13} /> : index === step ? <span className="spinner" aria-hidden="true" /> : <span className="step-dot" />}
            <span>{label}</span>
          </li>
        ))}
      </ol>
      <p className="muted small-note">You can close this popup. Ansly keeps going and lets you know when it’s done.</p>
    </div>
  )
}

function Review({ state, onDiscard, onEditAd }: {
  state: Extract<QuickOutreachState, { phase: 'review' }>
  onDiscard: () => void
  onEditAd: () => void
}) {
  const { result } = state
  const [edits, setEdits] = useState<QuickOutreachEdits>(state.edits)
  const [confirmDuplicate, setConfirmDuplicate] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const saveTimer = useRef<number | null>(null)

  // A new result (a failed send, another run) replaces the form.
  useEffect(() => setEdits(state.edits), [result.id, state.updatedAt])

  const change = (patch: Partial<QuickOutreachEdits>) => {
    const next = { ...edits, ...patch }
    setEdits(next)
    setLocalError(null)
    // Keep the edits if the popup closes.
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      void quickOutreachItem.getValue().then((current) => {
        if (current.phase === 'review' && current.result.id === result.id && !current.sending) {
          void quickOutreachItem.setValue({ ...current, edits: next })
        }
      })
    }, 300)
  }

  const portal = result.job_info.application_method === 'portal'
  const blockers = sendBlockers(result, edits)
  const reasons = openReasons(result, edits)
  const duplicate = result.previous_contacts.length > 0
  const error = localError ?? state.error
  const canSend = !blockers.length && !state.sending && (!duplicate || confirmDuplicate)
  const suggested = result.job_info.application_emails.filter(
    (address) => !split(edits.recipient).some((item) => item.toLowerCase() === address.toLowerCase()),
  )

  const submit = async () => {
    if (!canSend) return
    const response = await send('quickOutreachSend', { edits, confirmDuplicate })
    if (!response.ok) setLocalError(response.error.message)
  }

  if (portal) {
    return (
      <>
        <Alert tone="warning" message="This job takes applications on its own website, not by email." />
        <div className="actions">
          <button className="btn" onClick={onDiscard}>Start over</button>
          <button className="btn primary" onClick={() => void send('openWebApp', { path: '/job-outreach' })}>
            Open Job Outreach
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      {state.autoSendSkipped && (reasons.length > 0 || blockers.length > 0) && (
        <div className="alert t-warning">
          <Icon name="info" size={15} />
          <div>
            <strong>Check before sending</strong>
            <ul className="reasons">
              {[...new Set([...reasons, ...blockers])].slice(0, 4).map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor="outreach-to">To</label>
        <input
          id="outreach-to"
          type="text"
          inputMode="email"
          value={edits.recipient}
          disabled={state.sending}
          onChange={(e) => change({ recipient: e.target.value })}
          placeholder="hiring@company.com"
          aria-invalid={Boolean(edits.recipient) && !valid(edits.recipient)}
        />
        {suggested.length > 0 && (
          <div className="chips">
            {suggested.map((address) => (
              <button key={address} type="button" className="chip" onClick={() => change({ recipient: address })}>
                {address}
              </button>
            ))}
          </div>
        )}
      </div>

      {(edits.cc || result.job_info.application_cc_emails.length > 0) && (
        <div className="field">
          <label htmlFor="outreach-cc">CC</label>
          <input
            id="outreach-cc"
            type="text"
            inputMode="email"
            value={edits.cc}
            disabled={state.sending}
            onChange={(e) => change({ cc: e.target.value })}
          />
        </div>
      )}

      <div className="field">
        <label htmlFor="outreach-subject">Subject</label>
        <input
          id="outreach-subject"
          type="text"
          value={edits.subject}
          disabled={state.sending}
          onChange={(e) => change({ subject: e.target.value })}
        />
      </div>

      <div className="field">
        <label htmlFor="outreach-body">Email</label>
        <textarea
          id="outreach-body"
          rows={9}
          value={edits.body}
          disabled={state.sending}
          onChange={(e) => change({ body: e.target.value })}
        />
      </div>

      <div className="field">
        <label htmlFor="outreach-resume">Attached resume</label>
        <select
          id="outreach-resume"
          value={edits.resumeId}
          disabled={state.sending || !result.resumes.length}
          onChange={(e) => change({ resumeId: e.target.value })}
        >
          {!result.resumes.some((resume) => resume.id === edits.resumeId) && <option value="">Choose a resume…</option>}
          {result.resumes.map((resume) => (
            <option key={resume.id} value={resume.id}>{resume.label ? `${resume.label} · ${resume.name}` : resume.name}</option>
          ))}
        </select>
        {!result.resumes.length && (
          <button type="button" className="link small" onClick={() => void send('openWebApp', { path: '/resume' })}>
            Upload a resume in Ansly
          </button>
        )}
      </div>

      {duplicate && (
        <div className="alert t-warning">
          <Icon name="alert" size={15} />
          <div>
            <strong>You’ve emailed this person before</strong>
            <ul className="reasons">
              {result.previous_contacts.slice(0, 3).map((contact) => (
                <li key={`${contact.history_id}-${contact.recipient_email}`}>
                  {contact.role_title}
                  {contact.company_name ? ` at ${contact.company_name}` : ''}
                  {contact.sent_at ? ` · ${new Date(contact.sent_at).toLocaleDateString()}` : ''}
                </li>
              ))}
            </ul>
            <label className="check">
              <input type="checkbox" checked={confirmDuplicate} onChange={(e) => setConfirmDuplicate(e.target.checked)} />
              Send again anyway
            </label>
          </div>
        </div>
      )}

      {error && <Alert tone="danger" message={error} gmail={needsGmail(error)} />}
      {!state.autoSendSkipped && blockers.length > 0 && <p className="muted small-note">{blockers[0]}</p>}

      <div className="actions">
        <button className="btn" onClick={onDiscard} disabled={state.sending}>Discard</button>
        <button className="btn primary" onClick={() => void submit()} disabled={!canSend}>
          {state.sending ? <span className="spinner on-accent" aria-hidden="true" /> : <Icon name="mail" size={15} />}
          {state.sending ? 'Sending…' : 'Send email'}
        </button>
      </div>
      <button type="button" className="link quiet small center" onClick={onEditAd} disabled={state.sending}>
        Edit the job ad and start again
      </button>
    </>
  )
}

function Sent({ result, onNext }: { result: JobOutreachResponse; onNext: () => void }) {
  const resume = result.resumes.find((item) => item.id === result.resume_id) ?? result.recommended_resume
  return (
    <>
      <dl className="stats sent-summary">
        <dt>To</dt>
        <dd className="truncate" title={result.recipient_email ?? ''}>{result.recipient_email}</dd>
        <dt>Subject</dt>
        <dd className="truncate" title={result.subject}>{result.subject}</dd>
        {resume && (
          <>
            <dt>Resume</dt>
            <dd className="truncate">{resume.file_name ?? resume.name}</dd>
          </>
        )}
      </dl>
      <div className="actions">
        <button className="btn" onClick={() => void send('openWebApp', { path: '/job-outreach' })}>Open Ansly</button>
        <button className="btn primary" onClick={onNext}>Send another</button>
      </div>
    </>
  )
}

function Alert({ tone, message, gmail }: { tone: 'danger' | 'warning'; message: string; gmail?: boolean }) {
  return (
    <div role="alert" className={`alert t-${tone}`}>
      <Icon name="alert" size={15} />
      <div>
        <span>{message}</span>
        {gmail && (
          <button type="button" className="link small block-link" onClick={() => void send('openWebApp', { path: '/job-outreach' })}>
            Connect Gmail in Ansly
            <Icon name="arrowUpRight" size={12} />
          </button>
        )}
      </div>
    </div>
  )
}
