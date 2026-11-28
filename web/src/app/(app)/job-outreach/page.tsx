'use client'

import type { JobOutreachResponse } from '@ansly/types'
import {
  AlertCircle,
  Check,
  CornerDownLeft,
  ExternalLink,
  FileText,
  LoaderCircle,
  Mail,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  WandSparkles,
} from 'lucide-react'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Chip, Field, Input, KeyHint, Select, Textarea } from '@/components/ui'
import { useConfirm } from '@/components/dialog'
import { GmailStatus } from '@/components/email-connection'
import { useRoleResumes } from '@/components/resume/role-resumes'
import {
  analyzeJobOutreach,
  composeJobOutreach,
  deleteJobOutreach,
  regenerateJobOutreach,
  sendJobOutreach,
} from '@/lib/api'
import { errorMessage } from '@/lib/format'
import {
  addAddress,
  applicationLinks,
  hasAddress,
  openReviewReasons,
  removeAddress,
  sendBlockers,
  wordCount,
} from '@/lib/job-outreach'
import {
  clearJobOutreachDraft,
  loadJobOutreachDraft,
  saveJobOutreachDraft,
} from '@/lib/job-outreach-storage'

const STEPS = [
  'Analyzing job advertisement',
  'Identifying recipient and application instructions',
  'Selecting the best matching resume',
  'Writing your application email',
  'Sending email',
]

/** Added to the first email when the candidate ticks the salary option. */
const SALARY_READY_LINE = 'Mention that I am ready to work at your required salary.'

/** Quick requests for a rewrite; each adds a line to the notes. */
const REWRITE_HINTS = ['Make it shorter', 'More formal', 'Warmer and more personal', 'Lead with my most relevant project']

type Mode = 'analyze' | 'analyze_and_send'
type Busy = Mode | 'send' | 'rewrite' | null

function normalized(next: JobOutreachResponse): JobOutreachResponse {
  return {
    ...next,
    previous_contacts: next.previous_contacts ?? [],
    duplicate_confirmation_token: next.duplicate_confirmation_token ?? null,
  }
}

export default function JobOutreachPage() {
  const [jobText, setJobText] = useState('')
  const [result, setResult] = useState<JobOutreachResponse | null>(null)
  const [recipient, setRecipient] = useState('')
  const [ccRecipient, setCcRecipient] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [resumeId, setResumeId] = useState('')
  const [busy, setBusy] = useState<Busy>(null)
  const [progressStep, setProgressStep] = useState(-1)
  const [error, setError] = useState<string | null>(null)
  const [lastMode, setLastMode] = useState<Mode>('analyze')
  const [autoSendSkipped, setAutoSendSkipped] = useState(false)
  const [rewriteOpen, setRewriteOpen] = useState(false)
  const [rewriteNotes, setRewriteNotes] = useState('')
  const [instructions, setInstructions] = useState('')
  const [salaryReady, setSalaryReady] = useState(false)
  const requestKey = useRef<{ text: string; mode: Mode; id: string } | null>(null)
  const progressRef = useRef<HTMLDivElement>(null)
  const [restored, setRestored] = useState(false)
  const library = useRoleResumes()
  const [confirm, confirmDialog] = useConfirm()
  const isSent = result?.status === 'sent'
  const [resetIn, setResetIn] = useState(5)

  // After a send, count down and clear the card so the next application form returns.
  useEffect(() => {
    if (!isSent) return
    setResetIn(5)
    const timer = window.setInterval(() => setResetIn((seconds) => seconds - 1), 1000)
    return () => window.clearInterval(timer)
  }, [isSent, result?.id])

  useEffect(() => {
    if (isSent && resetIn <= 0) reset()
    // reset() only clears local state, so it is safe to run from this countdown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSent, resetIn])

  useEffect(() => {
    const saved = loadJobOutreachDraft()
    if (saved && saved.result.status !== 'sent') {
      setJobText(saved.jobText)
      setResult(normalized(saved.result))
      setRecipient(saved.recipient)
      setCcRecipient(saved.ccRecipient ?? '')
      setSubject(saved.subject)
      setBody(saved.body)
      setResumeId(saved.resumeId)
      requestKey.current = { text: saved.jobText, mode: 'analyze', id: saved.result.id }
    } else if (saved) {
      clearJobOutreachDraft()
    }
    setRestored(true)
  }, [])

  useEffect(() => {
    if (!restored || !result) return
    if (result.status === 'sent') {
      // Nothing left to resume: a reload starts a fresh outreach.
      clearJobOutreachDraft()
      return
    }
    saveJobOutreachDraft({ jobText, result, recipient, ccRecipient, subject, body, resumeId })
  }, [restored, result, jobText, recipient, ccRecipient, subject, body, resumeId])

  useEffect(() => {
    if (busy === 'analyze' || busy === 'analyze_and_send') {
      progressRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [busy])

  function show(next: JobOutreachResponse) {
    setResult(normalized(next))
    setRecipient(next.recipient_email ?? '')
    setCcRecipient(next.cc_email ?? '')
    setSubject(next.subject)
    setBody(next.body)
    setResumeId(next.resume_id ?? '')
  }

  function reset() {
    requestKey.current = null
    setResult(null)
    setJobText('')
    setRecipient('')
    setCcRecipient('')
    setSubject('')
    setBody('')
    setResumeId('')
    setProgressStep(-1)
    setError(null)
    setAutoSendSkipped(false)
    setRewriteOpen(false)
    setRewriteNotes('')
    clearJobOutreachDraft()
  }

  /** The candidate's own instructions for the first email, plus the salary line when ticked. */
  function firstEmailNotes() {
    return [instructions.trim(), salaryReady ? SALARY_READY_LINE : ''].filter(Boolean).join('\n')
  }

  async function run(mode: Mode, text = jobText.trim()) {
    if (text.length < 30) {
      setError('Paste the complete job advertisement to get started.')
      return
    }
    if (text.length > 20000) {
      setError('The job advertisement is too long. Paste a shorter copy (up to 20,000 characters).')
      return
    }
    const key =
      requestKey.current?.text === text && requestKey.current.mode === mode
        ? requestKey.current.id
        : crypto.randomUUID()
    requestKey.current = { text, mode, id: key }
    setLastMode(mode)
    setBusy(mode)
    setError(null)
    setAutoSendSkipped(false)
    setProgressStep(0)
    try {
      const analysis = await analyzeJobOutreach({ id: key, job_text: text })
      if (analysis.status !== 'analyzed' && !analysis.body) {
        // Analysis failed (or this request finished earlier): show it as it is.
        show(analysis)
        return
      }
      setProgressStep(2)
      const composed = await composeJobOutreach(analysis.id, mode, firstEmailNotes())
      setProgressStep(4)
      if (mode === 'analyze_and_send' && composed.can_auto_send) {
        show(composed)
        show(await sendJobOutreach(composed.id, { automatic: true }))
        return
      }
      show(composed)
      setAutoSendSkipped(mode === 'analyze_and_send' && composed.status !== 'sent')
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
      setProgressStep(-1)
    }
  }

  /** Runs the analysis again from scratch, as a new request, with the same advertisement. */
  async function retryAnalysis() {
    const text = jobText.trim()
    if (result) {
      try {
        await deleteJobOutreach(result.id)
      } catch {
        // The failed draft is harmless; a new request replaces it.
      }
    }
    requestKey.current = null
    setResult(null)
    await run(lastMode, text)
  }

  async function rewrite() {
    if (!result) return
    if (body.trim() !== result.body.trim()) {
      const approved = await confirm({
        title: 'Replace your edits?',
        description: 'Ansly will write a new email and your changes to the current one will be lost.',
        confirmLabel: 'Rewrite',
        tone: 'neutral',
      })
      if (!approved) return
    }
    setBusy('rewrite')
    setError(null)
    try {
      const chosen = resumeId && resumeId !== result.resume_id ? resumeId : undefined
      const next = normalized(
        await regenerateJobOutreach(result.id, {
          ...(rewriteNotes.trim() ? { notes: rewriteNotes.trim() } : {}),
          ...(chosen ? { resume_id: chosen } : {}),
        }),
      )
      // Keep the recipients the user typed; take the new email and resume.
      setResult(next)
      setSubject(next.subject)
      setBody(next.body)
      setResumeId(next.resume_id ?? resumeId)
      setRewriteOpen(false)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  async function send() {
    if (!result) return
    const hasPreviousContacts = result.previous_contacts.length > 0
    if (hasPreviousContacts) {
      const summary = result.previous_contacts.map((contact) =>
        `${contact.recipient_email} · ${contact.role_title}${contact.company_name ? ` · ${contact.company_name}` : ''} · ${
          contact.source === 'job_outreach' ? 'Job Outreach' : 'LinkedIn Leads'
        }${contact.sent_at ? ` · ${new Date(contact.sent_at).toLocaleString()}` : ''}`,
      ).join('\n')
      const approved = await confirm({
        title: "You've Already Contacted This Person",
        description: `Review the previous outreach before sending again:\n${summary}`,
        confirmLabel: 'Send Again',
        tone: 'danger',
      })
      if (!approved) return
      if (!result.duplicate_confirmation_token) {
        setError('Sending again is unavailable because duplicate confirmation is not configured on the server.')
        return
      }
    }
    setBusy('send')
    setError(null)
    try {
      show(await sendJobOutreach(result.id, {
        recipient_email: recipient.trim(),
        cc_email: ccRecipient.trim() || undefined,
        subject,
        body,
        resume_id: resumeId || undefined,
        ...(hasPreviousContacts
          ? { duplicate_confirmation_token: result.duplicate_confirmation_token! }
          : {}),
      }))
      setAutoSendSkipped(false)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  async function startOver() {
    if (result && result.status !== 'sent') {
      try {
        await deleteJobOutreach(result.id)
      } catch (reason) {
        setError(errorMessage(reason))
        return
      }
    }
    reset()
  }

  const active = busy === 'analyze' || busy === 'analyze_and_send'
  const job = result?.job_info
  const portal = job?.application_method === 'portal'
  const analysisFailed = result?.error_code === 'analysis_failed'
  const libraryItems = library.items?.length
    ? library.items.map((resume) => ({ id: resume.id, label: resume.roleLabel ?? null, name: resume.name }))
    : (result?.resumes ?? []).map((resume) => ({ id: resume.id, label: resume.label, name: resume.name }))
  const edits = {
    recipient,
    cc: ccRecipient,
    subject,
    body,
    resumeId,
    resumeIds: libraryItems.map((resume) => resume.id),
  }
  const blockers = result ? sendBlockers(result, edits) : []
  const reasons = result ? openReviewReasons(result, edits) : []
  const canSend = Boolean(result && !blockers.length && busy === null)
  const suggested = (job?.application_emails ?? []).filter((address) => !hasAddress(recipient, address))
  const suggestedCc = (job?.application_cc_emails ?? []).filter((address) => !hasAddress(ccRecipient, address))
  const links = portal ? applicationLinks(jobText) : []
  const locked = Boolean(busy) || portal
  const sentResume = libraryItems.find((resume) => resume.id === result?.resume_id)

  return (
    <div className="animate-fade-up space-y-6 pb-24">
      {confirmDialog}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-caption font-semibold uppercase tracking-wide text-accent">Job Outreach</p>
          <h1 className="mt-1 text-h1">Apply from a pasted job ad</h1>
          <p className="mt-2 max-w-2xl text-body-sm text-muted">
            Paste the complete advertisement. Ansly finds who to email and how they want it, picks your best resume,
            and writes an email grounded in your profile.
          </p>
        </div>
        <GmailStatus returnTo="/job-outreach" />
      </header>

      {!result && (
        <Card className="space-y-4">
          <Field label="Job advertisement" htmlFor="job-advertisement">
            <Textarea
              id="job-advertisement"
              rows={12}
              maxLength={20000}
              value={jobText}
              disabled={active}
              onChange={(event) => setJobText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !busy) void run('analyze')
              }}
              placeholder="Paste any job advertisement here: the full text, including how to apply."
              className="min-h-64 resize-y"
            />
          </Field>
          <Field
            label="Additional instructions"
            htmlFor="job-outreach-instructions"
            hint="Optional"
            help="Tell Ansly what to mention or how to phrase the email, e.g. “Say I can start in two weeks”."
          >
            <Textarea
              id="job-outreach-instructions"
              rows={3}
              maxLength={2000}
              value={instructions}
              disabled={active}
              onChange={(event) => setInstructions(event.target.value)}
              placeholder="Anything the email should include or avoid."
            />
          </Field>
          <label className="flex items-center gap-2 text-body-sm text-fg">
            <input
              type="checkbox"
              checked={salaryReady}
              disabled={active}
              onChange={(event) => setSalaryReady(event.target.checked)}
              className="h-4 w-4 accent-accent"
            />
            Mention that I am ready to work at your required salary
          </label>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <span className="text-caption text-subtle">{jobText.length.toLocaleString()} / 20,000</span>
              <KeyHint keys={['Ctrl', <CornerDownLeft key="enter" className="h-3 w-3" />]}>to analyze</KeyHint>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                icon={Sparkles}
                loading={busy === 'analyze'}
                disabled={Boolean(busy)}
                onClick={() => void run('analyze')}
              >
                Analyze and review
              </Button>
              <Button
                variant="primary"
                icon={Send}
                loading={busy === 'analyze_and_send'}
                disabled={Boolean(busy)}
                onClick={() => void run('analyze_and_send')}
              >
                Analyze and Send
              </Button>
            </div>
          </div>
          <p className="text-caption text-muted">
            Analyze and Send only sends on its own when the recipient, instructions and resume are all clear.
            Otherwise it stops for your review.
          </p>
        </Card>
      )}

      {active && (
        <div ref={progressRef}>
          <Card>
            <ol className="space-y-3" aria-live="polite">
              {STEPS.slice(0, busy === 'analyze' ? 4 : 5).map((step, index) => {
                // One request covers each pair of steps, so they run together.
                const complete = index < progressStep
                const current = !complete && index <= progressStep + 1
                return (
                  <li key={step} className="flex items-center gap-3 text-body-sm">
                    <span className="grid h-6 w-6 place-items-center rounded-full border border-border">
                      {complete ? <Check className="h-4 w-4 text-success" /> : current ? <LoaderCircle className="h-4 w-4 animate-spin text-accent" /> : null}
                    </span>
                    <span className={current ? 'font-medium text-fg' : complete ? 'text-fg' : 'text-muted'}>{step}</span>
                  </li>
                )
              })}
            </ol>
          </Card>
        </div>
      )}

      {error && (
        <Alert tone="danger" title="Something went wrong">
          {error}
        </Alert>
      )}

      {result && job && analysisFailed && (
        <Card className="space-y-4">
          <Alert tone="danger" title="Ansly couldn't analyze this advertisement">
            {result.error_message ?? 'The analysis service did not respond.'} Your pasted text is kept.
          </Alert>
          <div className="flex flex-wrap justify-between gap-3">
            <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void startOver()}>
              Paste a different ad
            </Button>
            <Button icon={RefreshCw} loading={active} disabled={Boolean(busy)} onClick={() => void retryAnalysis()}>
              Try again
            </Button>
          </div>
        </Card>
      )}

      {result && job && !analysisFailed && (
        <>
          {result.status === 'sent' ? (
            <Card className="space-y-4 border-success/30 bg-success/5">
              <div className="flex items-start gap-3">
                <Check className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
                <div className="min-w-0">
                  <h2 className="text-title">Application email sent</h2>
                  <p className="mt-1 text-body-sm text-muted">
                    Sent to {result.recipient_email}
                    {result.cc_email ? ` (CC ${result.cc_email})` : ''} for {job.title ?? 'this role'}
                    {job.company ? ` at ${job.company}` : ''}
                    {sentResume ? `, with ${sentResume.label || sentResume.name} attached` : ''}.
                  </p>
                  <p className="mt-1 text-caption text-muted">Subject: {result.subject}</p>
                  <p className="mt-2 text-caption font-medium text-success" aria-live="polite">
                    Clearing this in {resetIn}…
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <Button icon={Plus} onClick={reset}>
                  Start another application
                </Button>
              </div>
            </Card>
          ) : (
            <Card className="space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-caption font-semibold uppercase tracking-wide text-accent">Job details</p>
                  <h2 className="mt-1 text-h2">{job.title ?? 'Job advertisement'}</h2>
                  <p className="text-body-sm text-muted">{job.company ?? 'Company not identified'}</p>
                </div>
                {portal && (
                  <span className="rounded-full bg-warning-soft px-3 py-1 text-caption font-medium text-warning">
                    Apply through external portal
                  </span>
                )}
              </div>

              {portal && (
                <Alert tone="warning" title="This job doesn't take applications by email">
                  <p>{job.application_method_evidence || 'The advertisement points applicants to its own application page.'}</p>
                  {links.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {links.map(({ url, host }) => (
                        <a
                          key={url}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 font-medium text-accent hover:underline"
                        >
                          <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                          {host}
                        </a>
                      ))}
                    </div>
                  )}
                  <p className="mt-2 text-caption">
                    Open it with the Ansly extension and use Apply with Ansly to fill the form.
                  </p>
                </Alert>
              )}

              {autoSendSkipped && !portal && (
                <Alert tone="accent" title="Not sent yet">
                  Ansly stopped before sending so you can check {reasons.length ? 'the points below' : 'the email'}.
                  Press Send Email when it looks right.
                </Alert>
              )}

              {reasons.length > 0 && !portal && (
                <Alert tone="warning" title="Check before sending">
                  <ul className="list-disc space-y-1 pl-5">
                    {reasons.map((reason) => <li key={reason}>{reason}</li>)}
                  </ul>
                </Alert>
              )}
              {result.previous_contacts.length > 0 && (
                <Alert tone="warning" title="Previously contacted">
                  <p>Review the earlier outreach before sending another email for this role.</p>
                  <ul className="mt-2 space-y-1">
                    {result.previous_contacts.map((contact, index) => (
                      <li key={`${contact.history_id ?? contact.recipient_email}-${index}`}>
                        {contact.recipient_email} · {contact.role_title}
                        {contact.company_name ? ` · ${contact.company_name}` : ''}
                        {' · '}
                        {contact.source === 'job_outreach' ? 'Job Outreach' : 'LinkedIn Leads'}
                        {contact.sent_at ? ` · ${new Date(contact.sent_at).toLocaleString()}` : ''}
                      </li>
                    ))}
                  </ul>
                </Alert>
              )}
              {result.error_message && result.error_code !== 'duplicate_contact' && (
                <Alert tone="danger" title={result.error_code === 'outcome_unknown' ? 'Send outcome unknown' : undefined}>
                  {result.error_message}
                </Alert>
              )}

              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <h3 className="text-label">Requirements and skills</h3>
                  <p className="mt-1 text-body-sm text-muted">
                    {[...job.requirements, ...job.technologies].length
                      ? [...new Set([...job.requirements, ...job.technologies])].join(' · ')
                      : 'No specific requirements were extracted.'}
                  </p>
                </div>
                <div>
                  <h3 className="text-label">Application instructions</h3>
                  <p className="mt-1 text-body-sm text-muted">
                    {job.application_instructions ?? job.application_method_evidence ?? 'No special instructions found.'}
                  </p>
                  {job.application_instructions && job.instructions_confident && (
                    <p className="mt-1 text-caption text-subtle">The email follows these instructions.</p>
                  )}
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                <Field label="Recipient" htmlFor="outreach-recipient">
                  <Input
                    id="outreach-recipient"
                    className="input w-full"
                    type="text"
                    value={recipient}
                    placeholder="hiring@company.com"
                    onChange={(event) => setRecipient(event.target.value)}
                    disabled={locked}
                  />
                  {suggested.length > 0 && !portal && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-caption text-muted">Found in the ad:</span>
                      {suggested.map((address) => (
                        <Chip
                          key={address}
                          disabled={locked}
                          onClick={() => {
                            setRecipient((value) => addAddress(value, address))
                            setCcRecipient((value) => removeAddress(value, address))
                          }}
                        >
                          <Plus className="h-3 w-3" aria-hidden />
                          {address}
                        </Chip>
                      ))}
                    </div>
                  )}
                </Field>
                <Field label="CC" htmlFor="outreach-cc">
                  <Input
                    id="outreach-cc"
                    className="input w-full"
                    type="text"
                    value={ccRecipient}
                    onChange={(event) => setCcRecipient(event.target.value)}
                    disabled={locked}
                    placeholder="Optional"
                  />
                  {suggestedCc.length > 0 && !portal && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-caption text-muted">CC requested:</span>
                      {suggestedCc.map((address) => (
                        <Chip key={address} disabled={locked} onClick={() => setCcRecipient((value) => addAddress(value, address))}>
                          <Plus className="h-3 w-3" aria-hidden />
                          {address}
                        </Chip>
                      ))}
                    </div>
                  )}
                </Field>
                <Field
                  label="Subject"
                  htmlFor="outreach-subject"
                  help={job.requested_subject && subject === job.requested_subject ? 'The subject the advertisement asks for.' : undefined}
                >
                  <Input
                    id="outreach-subject"
                    className="input w-full"
                    value={subject}
                    maxLength={200}
                    onChange={(event) => setSubject(event.target.value)}
                    disabled={locked}
                  />
                </Field>
              </div>

              <Field
                label="Application email"
                htmlFor="outreach-body"
                hint={body.trim() ? `${wordCount(body)} words` : undefined}
              >
                <Textarea
                  id="outreach-body"
                  rows={14}
                  value={body}
                  maxLength={10000}
                  onChange={(event) => setBody(event.target.value)}
                  disabled={locked}
                  placeholder={portal ? '' : 'Write your application email, or let Ansly write it.'}
                  className="resize-y"
                />
              </Field>

              {!portal && (
                <div className="space-y-3 rounded-lg border border-border p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="text-body-sm font-medium text-fg">
                        {body.trim() ? 'Want a different version?' : 'Let Ansly write this email'}
                      </p>
                      <p className="text-caption text-muted">
                        Ansly rewrites it for the selected resume. Tell it what to change, or add facts it should mention.
                      </p>
                    </div>
                    {!rewriteOpen && (
                      <Button variant="secondary" icon={WandSparkles} disabled={Boolean(busy)} onClick={() => setRewriteOpen(true)}>
                        {body.trim() ? 'Rewrite email' : 'Write email'}
                      </Button>
                    )}
                  </div>
                  {rewriteOpen && (
                    <div className="space-y-3">
                      <div className="flex flex-wrap gap-1.5">
                        {REWRITE_HINTS.map((hint) => (
                          <Chip
                            key={hint}
                            selected={rewriteNotes.includes(hint)}
                            disabled={Boolean(busy)}
                            onClick={() =>
                              setRewriteNotes((notes) =>
                                notes.includes(hint)
                                  ? notes.replace(hint, '').replace(/\n{2,}/g, '\n').trim()
                                  : [notes.trim(), hint].filter(Boolean).join('\n'),
                              )
                            }
                          >
                            {hint}
                          </Chip>
                        ))}
                      </div>
                      <Textarea
                        aria-label="What should change"
                        rows={3}
                        maxLength={2000}
                        value={rewriteNotes}
                        disabled={Boolean(busy)}
                        onChange={(event) => setRewriteNotes(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !busy) void rewrite()
                        }}
                        placeholder="Optional, e.g. “Mention I can start in two weeks” or “Focus on my React Native work”."
                      />
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button variant="ghost" disabled={busy === 'rewrite'} onClick={() => setRewriteOpen(false)}>
                          Cancel
                        </Button>
                        <Button icon={WandSparkles} loading={busy === 'rewrite'} disabled={Boolean(busy)} onClick={() => void rewrite()}>
                          {body.trim() ? 'Rewrite' : 'Write'}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <Field
                label="Resume attachment"
                htmlFor="outreach-resume"
                help={result.match_reason ?? 'Select a resume from your Roles Resume library.'}
              >
                <div className="flex flex-wrap items-center gap-3">
                  <Select
                    id="outreach-resume"
                    value={resumeId}
                    onChange={(event) => setResumeId(event.target.value)}
                    disabled={locked}
                  >
                    <option value="">Choose a resume</option>
                    {libraryItems.map((resume) => (
                      <option key={resume.id} value={resume.id}>
                        {resume.label || resume.name}
                        {resume.id === result.recommended_resume?.id ? ' (best match)' : ''}
                      </option>
                    ))}
                  </Select>
                  {!libraryItems.length && <span className="text-body-sm text-muted">No role resumes found.</span>}
                  <Link href="/resume/roles" className="text-body-sm font-medium text-accent hover:underline">
                    Manage role resumes
                  </Link>
                </div>
                {result.match_confidence && (
                  <p className="mt-2 flex items-center gap-1.5 text-caption text-muted">
                    <FileText className="h-3.5 w-3.5" aria-hidden />
                    Resume match: {result.match_confidence}
                  </p>
                )}
              </Field>

              <div className="flex flex-wrap items-start justify-between gap-3 border-t border-border pt-4">
                <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void startOver()}>
                  Start another application
                </Button>
                <div className="flex flex-col items-end gap-2">
                  <Button
                    icon={Mail}
                    loading={busy === 'send'}
                    disabled={!canSend}
                    onClick={() => void send()}
                  >
                    {result.previous_contacts.length > 0 ? 'Send Again' : 'Send Email'}
                  </Button>
                  {blockers.length > 0 && busy === null && (
                    <ul className="space-y-0.5 text-right text-caption text-muted" aria-live="polite">
                      {blockers.map((blocker) => (
                        <li key={blocker} className="flex items-center justify-end gap-1.5">
                          <AlertCircle className="h-3.5 w-3.5 text-warning" aria-hidden />
                          {blocker}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </Card>
          )}
        </>
      )}

      {library.error && <p className="text-caption text-danger">{library.error}</p>}
    </div>
  )
}
