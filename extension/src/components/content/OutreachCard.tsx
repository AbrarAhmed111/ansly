import { useEffect, useMemo, useState } from 'react'
import { Brand, Icon, LogoMark } from '@/components/brand'
import { Outreach, type OutreachRequest, type PageTextSource } from '@/components/outreach/Outreach'
import type { ExtractResult } from '@/lib/job/detect'
import { outreachQueueItem, quickOutreachItem, type QuickOutreachState } from '@/lib/outreach/quick'

/** An address in the posting: the job can be applied to by email. */
export const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i

function pageSelection(): string {
  return window.getSelection()?.toString().trim() ?? ''
}

/** The job ad text Ansly sends: what the user selected, else the posting it detected on the page. */
function jobAdText(extract: (() => ExtractResult) | null): string {
  const selected = pageSelection()
  if (selected.length >= 30 || !extract) return selected
  const result = extract()
  if (!result.ok) return selected
  const { title, company, location, description } = result.job
  const heading = [title, company && `at ${company}`, location && `(${location})`].filter(Boolean).join(' ')
  return [heading, description].filter(Boolean).join('\n\n')
}

/**
 * Job Outreach at the bottom right of the page, next to Apply with Ansly and Tailor resume. A pill on job posts
 * that list an email address; the popup's Job Outreach button opens the card directly.
 */
export function OutreachCard({ open, showPill, emailJob = false, bottom, extract, requests, onRequestsHandled, onOpen, onMinimize, onDismiss }: {
  open: boolean
  showPill: boolean
  /** The job post on this page lists an email address: the pill invites emailing the employer. */
  emailJob?: boolean
  /** Pill position: above the other Ansly pills already in the corner. */
  bottom: number
  /** Reads the detected job posting, if there is one. */
  extract: (() => ExtractResult) | null
  /** Selected text to write from right away (Ctrl+Shift+E / right-click). */
  requests?: OutreachRequest[]
  onRequestsHandled?: (lastNonce: number) => void
  onOpen: () => void
  onMinimize: () => void
  onDismiss: () => void
}) {
  const source = useMemo<PageTextSource>(
    () =>
      extract
        ? {
            label: 'Use this job ad',
            title: 'Use the job posting on this page (or the text you selected)',
            read: async () => jobAdText(extract),
            emptyHint: 'Ansly couldn’t read the job ad here. Select it on the page, then click this again.',
          }
        : {
            label: 'Use selected text',
            title: 'Use the text selected on this page',
            read: async () => pageSelection(),
            emptyHint: 'Select the job ad on the page first, then click this again.',
          },
    [extract],
  )
  // Read once when the card opens: an empty box starts with this page's job ad.
  const initialJobText = useMemo(() => (open && extract ? jobAdText(extract) : ''), [open, extract])
  // The pill shows where a run stands while the card is minimized.
  const [run, setRun] = useState<QuickOutreachState | null>(null)
  const [queued, setQueued] = useState(0)
  useEffect(() => {
    void quickOutreachItem.getValue().then(setRun)
    void outreachQueueItem.getValue().then((q) => setQueued(q.length))
    const stopRun = quickOutreachItem.watch(setRun)
    const stopQueue = outreachQueueItem.watch((q) => setQueued(q?.length ?? 0))
    return () => {
      stopRun()
      stopQueue()
    }
  }, [])

  if (!open) {
    const working = run?.phase === 'working'
    const review = run?.phase === 'review'
    // Just sent, with more jobs waiting: the next one starts in a few seconds.
    const sentNext = run?.phase === 'sent' && queued > 0
    if (!showPill && !working && !review && !sentNext) return null
    const label = working
      ? 'Writing email…'
      : review
        ? (run.sending ? 'Sending…' : 'Review email')
        : sentNext ? 'Email sent' : emailJob ? 'Email employer' : 'Job Outreach'
    return (
      <div className="outreach-pill-wrap" style={{ bottom }}>
        <button className={`pill outreach-pill${review ? ' needs-you' : ''}`} onClick={onOpen} aria-label={`Job Outreach: ${label}`}>
          {working || (review && run.sending) ? (
            <span className="spinner tiny" aria-hidden="true" />
          ) : sentNext ? (
            <span className="pill-sent" aria-hidden="true"><Icon name="check" size={12} /></span>
          ) : (
            <LogoMark size={16} />
          )}
          <span className="pill-brand">{label}</span>
          {queued > 0 && <span className="pill-queue" title={`${queued} more in the queue`}>+{queued}</span>}
          {review && !run.sending && <span className="pill-badge" aria-hidden="true" />}
        </button>
        <button className="pill-dismiss" onClick={onDismiss} aria-label="Hide on this page" title="Hide on this page">
          <Icon name="x" size={12} />
        </button>
      </div>
    )
  }

  return (
    <div
      className="tailor-card outreach-card"
      role="dialog"
      aria-label="Job Outreach"
      // Esc minimizes while focus is in the card (never steals Esc from the page).
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          onMinimize()
        }
      }}
    >
      <div className="header">
        <Brand />
        <span className="outreach-header-title">Job Outreach</span>
        <span className="spacer" />
        <button className="icon-btn" onClick={onMinimize} aria-label="Minimize" title="Minimize (Esc). Ansly keeps working.">
          <Icon name="minus" size={16} />
        </button>
        <button className="icon-btn" onClick={onDismiss} aria-label="Close" title="Close">
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="body">
        <Outreach source={source} surface="page" initialJobText={initialJobText} requests={requests} onRequestsHandled={onRequestsHandled} />
      </div>
    </div>
  )
}
