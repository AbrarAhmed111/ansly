import type { JobOutreachResponse } from '@ansly/types'
import { useEffect, useRef, useState } from 'react'
import { storage } from 'wxt/utils/storage'
import { Icon, IconTile } from '@/components/brand'
import { send } from '@/lib/messages'
import {
  holdsQueue,
  isStale,
  outreachQueueItem,
  type QueuedOutreach,
  MAX_JOB_TEXT,
  MAX_NOTES,
  MIN_JOB_TEXT,
  quickOutreachItem,
  QUICK_STEPS,
  validateJobText,
  type QuickOutreachEdits,
  type QuickOutreachMode,
  type QuickOutreachState,
  SENT_PAUSE_MS,
} from '@/lib/outreach/quick'

/** What the user typed before starting, kept when the popup or the page closes. */
const draftItem = storage.defineItem<{ jobText: string; notes: string }>('local:quickOutreachDraft', {
  fallback: { jobText: '', notes: '' },
})

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ADDRESSES_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi
const split = (value: string) => value.split(/[,\s;]+/).filter(Boolean)
const valid = (value: string) => split(value).every((address) => ADDRESS.test(address))
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
const MOD = IS_MAC ? '⌘' : 'Ctrl'
/** A template slot left in the subject ("[Position Title]"): never sent as is. */
const SUBJECT_SLOT = /\[[^\]\n]{1,40}\]|<[^>\n]{1,40}>|\{[^}\n]{1,40}\}|\b(?:position|job) title\b/i
const GMAIL_SENT = 'https://mail.google.com/mail/u/0/#sent'

/** Email addresses in the ad, in order, without duplicates: a preview of who Ansly will write to. */
export function addressesIn(text: string): string[] {
  const seen = new Map<string, string>()
  for (const match of text.match(ADDRESSES_IN_TEXT) ?? []) {
    const address = match.replace(/[.]+$/, '')
    if (!seen.has(address.toLowerCase())) seen.set(address.toLowerCase(), address)
  }
  return [...seen.values()]
}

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
  else {
    const slot = edits.subject.match(SUBJECT_SLOT)?.[0]
    if (slot) blockers.push(`Replace ${slot} in the subject.`)
  }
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

const words = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0)

const needsGmail = (message: string | null | undefined) => Boolean(message && /gmail|email connection|connect.*email/i.test(message))

/** Grows a textarea with its text, up to its CSS max-height. */
function useAutosize(ref: React.RefObject<HTMLTextAreaElement | null>, value: string) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight + 2}px`
  }, [ref, value])
}

/** Where the text for "Use …" comes from, and what the link says. */
export interface PageTextSource {
  label: string
  title: string
  read: () => Promise<string>
  /** Shown when `read` finds nothing. */
  emptyHint: string
}

export type OutreachSurface = 'popup' | 'page'

/** Selected text sent with Ctrl+Shift+E: write from it now, then review or send (the user's setting). */
export interface OutreachRequest {
  text: string
  nonce: number
  mode: QuickOutreachMode
}

/**
 * Job Outreach: paste a job ad, Ansly writes the email and sends it. Shared by the toolbar popup and the
 * in-page card (bottom right); the run itself lives in the background, so both show the same state.
 */
export function Outreach({ source, surface = 'popup', initialJobText, requests = [], onRequestsHandled }: {
  source: PageTextSource
  /** The popup draws its own card; the page card supplies the frame (header bar, close, minimize). */
  surface?: OutreachSurface
  /** Fills an empty job ad box once (the job on the current page). */
  initialJobText?: string
  /** Text the user selected and sent with Ctrl+Shift+E, oldest first: write from each (the extra ones queue). */
  requests?: OutreachRequest[]
  /** Called once requests are taken, so the owner drops them (a remounted card must not send them again). */
  onRequestsHandled?: (lastNonce: number) => void
}) {
  const [state, setState] = useState<QuickOutreachState | null>(null)
  const [draft, setDraft] = useState<{ jobText: string; notes: string } | null>(null)
  const [showNotes, setShowNotes] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  const queue = useOutreachQueue()
  const [notice, setNotice] = useState<string | null>(null)
  const handled = useRef(0)
  // Banners are news, not state: they fade after a few seconds.
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 6000)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    void quickOutreachItem.getValue().then(setState)
    void draftItem.getValue().then((stored) => {
      const value = !stored.jobText.trim() && initialJobText ? { ...stored, jobText: initialJobText.slice(0, MAX_JOB_TEXT) } : stored
      setDraft(value)
      if (value.notes) setShowNotes(true)
    })
    const unwatch = quickOutreachItem.watch((value) => setState(value))
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => {
      unwatch()
      window.clearInterval(timer)
    }
  }, [])

  // Selections sent with the shortcut: write the first at once; the rest (or all, when busy) wait in the queue.
  useEffect(() => {
    const pending = requests.filter((r) => r.nonce > handled.current)
    if (!pending.length || !state || !draft) return
    handled.current = pending[pending.length - 1]!.nonce
    onRequestsHandled?.(handled.current)
    setNotice(null)
    setError(null)
    let busy = holdsQueue(state)
    for (const request of pending) {
      const text = request.text.slice(0, MAX_JOB_TEXT)
      const queued = busy
      if (!queued) {
        const invalid = validateJobText(text)
        updateDraft({ jobText: text })
        if (invalid) {
          setError(invalid)
          continue
        }
        // Show progress at once; the background confirms it through storage.
        setState({ phase: 'working', step: 0, mode: request.mode, jobText: text.trim(), notes: draft.notes, updatedAt: Date.now() })
        busy = true
      }
      // Queued: the job waits in "Up next" and starts by itself when the email in progress is done.
      void send('quickOutreachEnqueue', { jobText: text, notes: queued ? '' : draft.notes, mode: request.mode }).then(async (result) => {
        if (result.ok) return
        if (queued) setNotice(result.error.message)
        else {
          setError(result.error.message)
          setState(await quickOutreachItem.getValue())
        }
      })
    }
  })

  if (!state || !draft) {
    return <section className={`ox${surface === 'popup' ? ' card outreach' : ''}`} aria-busy="true" aria-label="Job Outreach" />
  }

  const updateDraft = (patch: Partial<{ jobText: string; notes: string }>) => {
    const next = { ...draft, ...patch }
    setDraft(next)
    void draftItem.setValue(next)
  }

  const start = async (mode: QuickOutreachMode, jobText = draft.jobText, notes = draft.notes) => {
    const invalid = validateJobText(jobText)
    if (invalid) return setError(invalid)
    setError(null)
    setNotice(null)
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
    setHint(null)
    setState({ phase: 'idle' })
    await send('quickOutreachReset', null)
  }

  const stale = isStale(state, now)
  const composing = state.phase === 'idle' || state.phase === 'error' || stale
  const result = (state.phase === 'review' || state.phase === 'sent') && !stale ? state.result : null
  const role = result ? roleLine(result) : null

  return (
    <section className={`ox ox-${surface}${surface === 'popup' ? ' card outreach' : ''}`} aria-label="Job Outreach">
      {surface === 'popup' ? (
        <div className="ox-head">
          <IconTile icon="mail" tone={state.phase === 'sent' ? 'success' : 'accent'} />
          <div className="ox-head-text">
            <h2 className="ox-title">Job Outreach</h2>
            <p className="ox-sub">{role ?? 'Paste a job ad. Ansly writes the email and sends it from your Gmail.'}</p>
          </div>
        </div>
      ) : (
        role && state.phase === 'review' && (
          <div className="ox-context">
            <Icon name="file" size={14} />
            <span className="truncate" title={role}>{role}</span>
          </div>
        )
      )}

      {notice && (
        <div className="ox-banner t-info ox-flash" role="status">
          <Icon name="info" size={16} />
          <div><span>{notice}</span></div>
        </div>
      )}

      {composing && (
        <Compose
          surface={surface}
          draft={state.phase === 'error' ? { jobText: draft.jobText || state.jobText, notes: draft.notes || state.notes } : draft}
          showNotes={showNotes}
          setShowNotes={setShowNotes}
          error={error ?? (state.phase === 'error' ? state.message : stale ? 'Ansly was interrupted before it finished. Try again.' : null)}
          retry={state.phase === 'error' || stale}
          hint={hint}
          onChange={(patch) => {
            setError(null)
            setHint(null)
            updateDraft(patch)
          }}
          source={source}
          onUseSelection={async () => {
            const text = (await source.read()).trim()
            if (!text) return setHint(source.emptyHint)
            setHint(null)
            setError(null)
            updateDraft({ jobText: text.slice(0, MAX_JOB_TEXT) })
          }}
          onStart={(mode) => void start(mode)}
        />
      )}

      {state.phase === 'working' && !stale && (
        <Progress step={state.step} mode={state.mode} elapsed={now - state.updatedAt} surface={surface} jobText={state.jobText} />
      )}

      {state.phase === 'review' && !stale && (
        <Review state={state} onDiscard={() => void reset(false)} onEditAd={() => void reset(true)} />
      )}

      {state.phase === 'sent' && !stale && (
        <Sent result={state.result} sentAt={state.updatedAt} queued={queue.length} onNext={() => void reset(false)} />
      )}

      <UpNext state={state} queue={queue} now={now} surface={surface} onSkip={() => void reset(false)} />
    </section>
  )
}

function Compose({ surface, draft, showNotes, setShowNotes, error, retry, hint, source, onChange, onUseSelection, onStart }: {
  surface: OutreachSurface
  source: PageTextSource
  draft: { jobText: string; notes: string }
  showNotes: boolean
  setShowNotes: (value: boolean) => void
  error: string | null
  retry: boolean
  hint: string | null
  onChange: (patch: Partial<{ jobText: string; notes: string }>) => void
  onUseSelection: () => void
  onStart: (mode: QuickOutreachMode) => void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const notesRef = useRef<HTMLTextAreaElement>(null)
  const startRef = useRef<HTMLButtonElement>(null)
  useAutosize(ref, draft.jobText)

  // An empty box gets the cursor; a prefilled one puts the next step (Write & send) in reach.
  useEffect(() => {
    if (draft.jobText.trim()) startRef.current?.focus()
    else ref.current?.focus()
  }, [])

  const text = draft.jobText
  const ready = text.trim().length >= MIN_JOB_TEXT
  const found = ready ? addressesIn(text) : []
  const shortcut = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && ready) {
      e.preventDefault()
      onStart('send')
    }
  }

  return (
    <>
      <div className="field">
        <div className="field-head">
          <label htmlFor="outreach-ad">Job ad</label>
          <span className="field-tools">
            {text && (
              <button type="button" className="link quiet small" onClick={() => onChange({ jobText: '' })}>
                Clear
              </button>
            )}
            <button
              type="button"
              className="link with-icon small"
              // Keep the page's text selection: a click must not clear it before it is read.
              onMouseDown={(e) => e.preventDefault()}
              onClick={onUseSelection}
              title={source.title}
            >
              <Icon name="file" size={13} />
              {source.label}
            </button>
          </span>
        </div>
        <textarea
          id="outreach-ad"
          ref={ref}
          rows={surface === 'page' ? 6 : 5}
          maxLength={MAX_JOB_TEXT}
          value={text}
          onChange={(e) => onChange({ jobText: e.target.value })}
          onKeyDown={shortcut}
          placeholder="Paste the full job ad, including how to apply and the email address."
          aria-describedby="outreach-ad-help"
        />
        <div className="field-foot" id="outreach-ad-help">
          {hint ? (
            <span className="ox-note t-warn-text">{hint}</span>
          ) : found.length > 0 ? (
            <span className="ox-recipient" title={found.join(', ')}>
              <Icon name="mail" size={13} />
              <span className="truncate">
                Will email <strong>{found[0]}</strong>
                {found.length > 1 ? ` +${found.length - 1}` : ''}
              </span>
            </span>
          ) : ready ? (
            <span className="ox-note t-warn-text">No email address in this ad. You’ll add one before sending.</span>
          ) : (
            <span className="ox-note">
              {text.trim() ? `Paste the whole ad (at least ${MIN_JOB_TEXT} characters).` : 'Include the "how to apply" part.'}
            </span>
          )}
          {text.length > MAX_JOB_TEXT * 0.8 && <span className="muted num">{text.length.toLocaleString()} / 20,000</span>}
        </div>
      </div>

      {showNotes ? (
        <div className="field">
          <div className="field-head">
            <label htmlFor="outreach-notes">Instructions for the email</label>
            <button
              type="button"
              className="link quiet small"
              onClick={() => {
                onChange({ notes: '' })
                setShowNotes(false)
              }}
            >
              Remove
            </button>
          </div>
          <textarea
            id="outreach-notes"
            ref={notesRef}
            rows={2}
            maxLength={MAX_NOTES}
            value={draft.notes}
            onChange={(e) => onChange({ notes: e.target.value })}
            onKeyDown={shortcut}
            placeholder="e.g. Mention I can start in two weeks. Keep it short."
          />
        </div>
      ) : (
        <button
          type="button"
          className="link quiet with-icon small add-notes"
          onClick={() => {
            setShowNotes(true)
            window.setTimeout(() => notesRef.current?.focus(), 0)
          }}
        >
          <Icon name="sparkles" size={13} />
          Add instructions (tone, what to mention)
        </button>
      )}

      {error && <Alert tone="danger" message={error} gmail={needsGmail(error)} />}

      <div className="actions">
        <button
          className="btn"
          disabled={!ready}
          onClick={() => onStart('review')}
          title="Write the email and show it to me before anything is sent"
        >
          Review first
        </button>
        <button
          ref={startRef}
          className="btn primary"
          disabled={!ready}
          onClick={() => onStart('send')}
          title={ready ? `Write the email and send it (${MOD}+Enter)` : 'Paste the job ad first'}
        >
          <Icon name={retry ? 'refresh' : 'mail'} size={15} />
          {retry ? 'Try again' : 'Write & send'}
        </button>
      </div>
      <p className="ox-fine">
        Sends only when Ansly is sure of the recipient, instructions and resume. Otherwise you review it first.
        <span className="ox-keys"><kbd>{MOD}</kbd><kbd>Enter</kbd></span>
      </p>
    </>
  )
}

function Progress({ step, mode, elapsed, surface, jobText }: {
  step: number
  mode: QuickOutreachMode
  elapsed: number
  surface: OutreachSurface
  jobText: string
}) {
  const steps = mode === 'send' ? QUICK_STEPS : QUICK_STEPS.slice(0, 2)
  const firstLine = jobText.split('\n').find((line) => line.trim())?.trim() ?? ''
  const seconds = Math.max(0, Math.round(elapsed / 1000))
  return (
    <div className="ox-progress" aria-live="polite" aria-busy="true">
      {firstLine && <p className="ox-progress-job truncate" title={firstLine}>{firstLine}</p>}
      <div className="ox-bar" role="progressbar" aria-label="Writing your email" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={step}>
        <span style={{ width: `${Math.min(96, ((step + 0.5) / steps.length) * 100)}%` }} />
      </div>
      <ol className="steps">
        {steps.map((label, index) => (
          <li key={label} className={index < step ? 'done' : index === step ? 'current' : ''}>
            {index < step ? (
              <span className="step-icon done"><Icon name="check" size={11} /></span>
            ) : index === step ? (
              <span className="spinner" aria-hidden="true" />
            ) : (
              <span className="step-dot" />
            )}
            <span className="step-label">{label}</span>
            {index === step && seconds >= 3 && <span className="muted num step-time">{seconds}s</span>}
          </li>
        ))}
      </ol>
      <p className="ox-fine">
        {surface === 'page'
          ? 'You can minimize this or leave the page. Ansly keeps going and lets you know.'
          : 'You can close this popup. Ansly keeps going and lets you know.'}
      </p>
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
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [showCc, setShowCc] = useState(Boolean(state.edits.cc))
  const [localError, setLocalError] = useState<string | null>(null)
  const saveTimer = useRef<number | null>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  useAutosize(bodyRef, edits.body)

  // A new result (a failed send, another run) replaces the form.
  useEffect(() => setEdits(state.edits), [result.id, state.updatedAt])
  useEffect(() => {
    if (!confirmDiscard) return
    const timer = window.setTimeout(() => setConfirmDiscard(false), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmDiscard])

  const change = (patch: Partial<QuickOutreachEdits>) => {
    const next = { ...edits, ...patch }
    setEdits(next)
    setLocalError(null)
    // Keep the edits if the popup or the page closes.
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
  const reasons = openReasons(result, edits).filter((reason) => !blockers.includes(reason))
  const duplicate = result.previous_contacts.length > 0
  const error = localError ?? state.error
  const canSend = !blockers.length && !state.sending && (!duplicate || confirmDuplicate)
  const recipients = split(edits.recipient)
  const suggested = result.job_info.application_emails.filter(
    (address) => !recipients.some((item) => item.toLowerCase() === address.toLowerCase()),
  )
  const why = state.sending
    ? null
    : blockers[0] ?? (duplicate && !confirmDuplicate ? 'Confirm you want to email this person again.' : null)

  const submit = async () => {
    if (!canSend) return
    const response = await send('quickOutreachSend', { edits, confirmDuplicate })
    if (!response.ok) setLocalError(response.error.message)
  }
  const shortcut = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      void submit()
    }
  }

  if (portal) {
    return (
      <>
        <div className="ox-banner t-warning">
          <Icon name="globe" size={16} />
          <div>
            <strong>Apply on the company’s website</strong>
            <span>This job doesn’t take applications by email. Use Apply with Ansly on the application page instead.</span>
          </div>
        </div>
        <div className="actions">
          <button className="btn primary" onClick={onDiscard}>Start over</button>
        </div>
      </>
    )
  }

  return (
    <div className="ox-review" onKeyDown={shortcut}>
      {blockers.length > 0 ? (
        <div className="ox-banner t-warning">
          <Icon name="alert" size={16} />
          <div>
            <strong>{blockers.length === 1 ? 'One thing to fix' : `${blockers.length} things to fix`}</strong>
            <ul className="reasons">{blockers.map((reason) => <li key={reason}>{reason}</li>)}</ul>
          </div>
        </div>
      ) : reasons.length > 0 && state.autoSendSkipped ? (
        <div className="ox-banner t-info">
          <Icon name="info" size={16} />
          <div>
            <strong>Ansly paused before sending</strong>
            <ul className="reasons">{reasons.slice(0, 3).map((reason) => <li key={reason}>{reason}</li>)}</ul>
          </div>
        </div>
      ) : null}

      <div className="ox-mail">
        <div className="ox-mail-row">
          <label htmlFor="outreach-to">To</label>
          <input
            id="outreach-to"
            type="text"
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            value={edits.recipient}
            disabled={state.sending}
            onChange={(e) => change({ recipient: e.target.value })}
            placeholder="hiring@company.com"
            aria-invalid={Boolean(edits.recipient) && !valid(edits.recipient)}
          />
          {!showCc && (
            <button type="button" className="link quiet small" onClick={() => setShowCc(true)}>Cc</button>
          )}
        </div>
        {suggested.length > 0 && (
          <div className="chips ox-suggest">
            <span className="muted">From the ad:</span>
            {suggested.map((address) => (
              <button
                key={address}
                type="button"
                className="chip"
                title={recipients.length ? `Send to ${address} instead` : `Send to ${address}`}
                onClick={() => change({ recipient: address })}
              >
                {address}
              </button>
            ))}
          </div>
        )}
        {showCc && (
          <div className="ox-mail-row">
            <label htmlFor="outreach-cc">Cc</label>
            <input
              id="outreach-cc"
              type="text"
              inputMode="email"
              autoComplete="off"
              spellCheck={false}
              value={edits.cc}
              disabled={state.sending}
              onChange={(e) => change({ cc: e.target.value })}
              aria-invalid={Boolean(edits.cc) && !valid(edits.cc)}
            />
          </div>
        )}
        <div className="ox-mail-row">
          <label htmlFor="outreach-subject">Subject</label>
          <input
            id="outreach-subject"
            type="text"
            value={edits.subject}
            disabled={state.sending}
            onChange={(e) => change({ subject: e.target.value })}
            placeholder="Subject"
          />
        </div>
        <textarea
          id="outreach-body"
          className="ox-mail-body"
          ref={bodyRef}
          aria-label="Email"
          rows={8}
          value={edits.body}
          disabled={state.sending}
          onChange={(e) => change({ body: e.target.value })}
        />
        <div className="ox-mail-foot">
          <label htmlFor="outreach-resume" className="ox-attach">
            <Icon name="file" size={14} />
            <select
              id="outreach-resume"
              value={edits.resumeId}
              disabled={state.sending || !result.resumes.length}
              onChange={(e) => change({ resumeId: e.target.value })}
              aria-label="Attached resume"
            >
              {!result.resumes.some((resume) => resume.id === edits.resumeId) && (
                <option value="">{result.resumes.length ? 'Choose a resume to attach…' : 'No resumes yet'}</option>
              )}
              {result.resumes.map((resume) => (
                <option key={resume.id} value={resume.id}>
                  {resume.label ? `${resume.label} · ` : ''}{resume.file_name ?? resume.name}
                </option>
              ))}
            </select>
          </label>
          <span className="muted num">{words(edits.body)} words</span>
        </div>
      </div>
      {!result.resumes.length && (
        <button type="button" className="link small with-icon" onClick={() => void send('openWebApp', { path: '/resume' })}>
          Upload a resume in Ansly
          <Icon name="arrowUpRight" size={12} />
        </button>
      )}
      {result.match_reason && result.resumes.some((resume) => resume.id === edits.resumeId) && edits.resumeId === result.resume_id && (
        <p className="ox-fine">{result.match_reason}</p>
      )}

      {duplicate && (
        <div className="ox-banner t-warning">
          <Icon name="alert" size={16} />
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

      <div className="ox-secondary">
        <button type="button" className="link quiet small" onClick={onEditAd} disabled={state.sending}>
          ← Edit the job ad
        </button>
        {why && <span className="ox-why">{why}</span>}
      </div>
      <div className="actions">
        <button
          className={`btn${confirmDiscard ? ' danger' : ''}`}
          onClick={() => (confirmDiscard ? onDiscard() : setConfirmDiscard(true))}
          disabled={state.sending}
        >
          {confirmDiscard ? 'Discard email?' : 'Discard'}
        </button>
        <button
          className="btn primary"
          onClick={() => void submit()}
          disabled={!canSend}
          title={canSend ? `Send from your Gmail (${MOD}+Enter)` : why ?? undefined}
          aria-busy={state.sending}
        >
          {state.sending ? <span className="spinner on-accent" aria-hidden="true" /> : <Icon name="mail" size={15} />}
          {state.sending ? 'Sending…' : 'Send email'}
        </button>
      </div>
    </div>
  )
}

/** The jobs waiting in the queue (kept in storage by the background). */
function useOutreachQueue(): QueuedOutreach[] {
  const [queue, setQueue] = useState<QueuedOutreach[]>([])
  useEffect(() => {
    void outreachQueueItem.getValue().then(setQueue)
    return outreachQueueItem.watch((value) => setQueue(value ?? []))
  }, [])
  return queue
}

function Sent({ result, sentAt, queued, onNext }: {
  result: JobOutreachResponse
  sentAt: number
  /** Jobs waiting: the next one starts by itself after SENT_PAUSE_MS (the countdown is in "Up next"). */
  queued: number
  onNext: () => void
}) {
  const resume = result.resumes.find((item) => item.id === result.resume_id) ?? result.recommended_resume
  const role = roleLine(result)
  const time = new Date(result.sent_at ?? sentAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return (
    <>
      <div className="ox-sent" role="status">
        <span className="ox-sent-mark" aria-hidden="true"><Icon name="check" size={22} /></span>
        <strong>Application sent</strong>
        <span className="ox-sub">
          {role ? `${role} · ` : ''}{time}
        </span>
      </div>
      <dl className="stats sent-summary">
        <dt>To</dt>
        <dd className="truncate" title={result.recipient_email ?? ''}>{result.recipient_email}</dd>
        <dt>Subject</dt>
        <dd className="truncate" title={result.subject}>{result.subject}</dd>
        {resume && (
          <>
            <dt>Resume</dt>
            <dd className="truncate" title={resume.file_name ?? resume.name}>{resume.file_name ?? resume.name}</dd>
          </>
        )}
      </dl>
      <div className="actions">
        <a className="btn" href={GMAIL_SENT} target="_blank" rel="noreferrer">
          View in Gmail
          <Icon name="arrowUpRight" size={13} />
        </a>
        <button className="btn primary" onClick={onNext}>
          <Icon name={queued ? 'refresh' : 'mail'} size={15} />
          {queued ? 'Start next now' : 'Email another job'}
        </button>
      </div>
    </>
  )
}

function Alert({ tone, message, gmail }: { tone: 'danger' | 'warning'; message: string; gmail?: boolean }) {
  return (
    <div role="alert" className={`ox-banner t-${tone}`}>
      <Icon name="alert" size={16} />
      <div>
        <span>{message}</span>
        {gmail && (
          <button type="button" className="link small with-icon block-link" onClick={() => void send('openWebApp', { path: '/job-outreach' })}>
            Connect Gmail in Ansly
            <Icon name="arrowUpRight" size={12} />
          </button>
        )}
      </div>
    </div>
  )
}

/** Jobs waiting behind the email in progress (queued with the shortcut). */
function UpNext({ state, queue, now, surface, onSkip }: {
  state: QuickOutreachState
  queue: QueuedOutreach[]
  now: number
  surface: OutreachSurface
  onSkip: () => void
}) {
  if (!queue.length) return null
  const firstLine = (text: string) => text.split('\n').find((line) => line.trim())?.trim() ?? 'Job post'
  const waitingFor =
    state.phase === 'review'
      ? 'The next one starts after you send or discard this email.'
      : state.phase === 'error'
        ? 'Waiting: try this one again, or skip it.'
        : state.phase === 'working'
          ? 'The next one starts when this one is done.'
          : 'Starting the next one…'
  const countdown = state.phase === 'sent' ? Math.ceil((state.updatedAt + SENT_PAUSE_MS - now) / 1000) : 0
  return (
    <div className={`ox-queue ox-queue-${surface}`} aria-label="Up next">
      <div className="ox-queue-head">
        <strong>Up next</strong>
        <span className="ox-queue-count num">{queue.length}</span>
        <span className="spacer" />
        {state.phase === 'error' && (
          <button type="button" className="link small" onClick={onSkip}>Skip to next job</button>
        )}
      </div>
      <ol className="ox-queue-list">
        {queue.slice(0, 4).map((item, index) => (
          <li key={item.id}>
            <span className="ox-queue-n num">{index + 1}</span>
            <span className="ox-queue-text">
              <span className="truncate" title={firstLine(item.jobText)}>{firstLine(item.jobText)}</span>
              <QueueRecipient jobText={item.jobText} />
            </span>
            {item.mode === 'send' && <span className="ox-queue-tag" title="Sends directly when Ansly is sure">Auto-send</span>}
            <button
              type="button"
              className="ox-queue-remove"
              aria-label="Remove from queue"
              title="Remove from queue"
              onClick={() => void send('quickOutreachDequeue', { id: item.id })}
            >
              <Icon name="x" size={12} />
            </button>
          </li>
        ))}
        {queue.length > 4 && <li className="muted">and {queue.length - 4} more</li>}
      </ol>
      {countdown > 0 ? (
        <div className="ox-autonext" role="status">
          <span>Next job starts in <span className="num">{countdown}s</span></span>
          <span className="ox-autonext-bar" aria-hidden="true">
            <span style={{ width: `${Math.min(100, Math.max(0, ((now - (state.phase === 'sent' ? state.updatedAt : now)) / SENT_PAUSE_MS) * 100))}%` }} />
          </span>
        </div>
      ) : (
        <p className="ox-fine">{waitingFor}</p>
      )}
    </div>
  )
}

/** Who a queued job will email (read from the ad), so a job without an address stands out before its turn. */
function QueueRecipient({ jobText }: { jobText: string }) {
  const [first, ...rest] = addressesIn(jobText)
  if (!first) return <span className="ox-queue-to t-warn">No email address in this post</span>
  return (
    <span className="ox-queue-to truncate" title={[first, ...rest].join(', ')}>
      to {first}{rest.length ? ` +${rest.length}` : ''}
    </span>
  )
}
