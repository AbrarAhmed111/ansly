'use client'

import { Brain, CheckCircle2, FileText, Mail, MousePointer2, Pause, PauseCircle, Play, ScanSearch, Send, ShieldCheck, Sparkles } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { Reveal } from '@/components/reveal'
import { Container } from '@/components/site'
import { buttonStyles } from '@/components/ui'
import { prefersReducedMotion, useInView, useSteps } from './motion'

/* ---------------------------------------------------------------------------------------------------------------- */
/* The run, scripted. Each step is one agent move: what it sees, where the cursor goes, what it says and does.      */

const PHASES = ['Open', 'Fill', 'Review', 'Submit'] as const
const STEP_MS = 3400

type LogLine = { ok: boolean; text: string }
type Step = {
  phase: number
  cursor: [number, number]
  thought: string
  log: LogLine[]
}

const STEPS: Step[] = [
  {
    phase: 0,
    cursor: [74, 27],
    thought: 'Job posting for Frontend Engineer at Northwind. The starred Apply now sits in job details. Clicking it.',
    log: [
      { ok: true, text: 'Read the page: 38 controls in 3 regions' },
      { ok: true, text: 'Clicked “Apply now” in job details' },
    ],
  },
  {
    phase: 1,
    cursor: [34, 40],
    thought: 'Application form. Name, email and phone are in your profile, so I fill them now.',
    log: [{ ok: true, text: 'Filled name, email and phone from your profile' }],
  },
  {
    phase: 1,
    cursor: [34, 67],
    thought: 'Resume and cover letter. I attach your strongest role resume and write a letter from your projects.',
    log: [
      { ok: true, text: 'Attached Frontend_Engineer.docx (strongest match)' },
      { ok: true, text: 'Wrote a 120-word cover letter from your projects' },
    ],
  },
  {
    phase: 2,
    cursor: [34, 88],
    thought: 'Notice period is required and not in your profile. I stop and ask instead of guessing.',
    log: [{ ok: false, text: 'Asked you: notice period?' }],
  },
  {
    phase: 3,
    cursor: [82, 92],
    thought: 'Every required field is filled and checked. I wait for your approval before the final click.',
    log: [{ ok: true, text: 'Answer received: 2 weeks. Ready to submit' }],
  },
]

const COVER_LETTER =
  'Your design system work at Northwind is close to what I built as lead of a component library used by six product teams.'

/* ---------------------------------------------------------------------------------------------------------------- */

/** Types `text` once `start` is true; clears when `start` goes false (the loop restarts). */
function Typed({ text, start, speed = 22 }: { text: string; start: boolean; speed?: number }) {
  const [n, setN] = useState(0)
  useEffect(() => {
    if (!start) {
      setN(0)
      return
    }
    if (prefersReducedMotion()) {
      setN(text.length)
      return
    }
    const id = window.setInterval(() => {
      setN((v) => {
        if (v >= text.length) {
          window.clearInterval(id)
          return v
        }
        return v + 1
      })
    }, speed)
    return () => window.clearInterval(id)
  }, [start, text, speed])
  const done = n >= text.length
  return (
    <>
      {text.slice(0, n)}
      {start && !done && <span className="ml-px inline-block h-[1em] w-[2px] translate-y-[0.15em] animate-pulse bg-accent" aria-hidden />}
    </>
  )
}

/** A small index badge, the number the agent uses for the element. */
function Index({ n, show }: { n: number; show: boolean }) {
  return (
    <span
      className={`absolute right-0 top-0 z-[1] rounded bg-accent px-1.5 py-0.5 font-mono text-[10px] leading-none text-accent-fg shadow-xs transition-all duration-500 ${show ? 'scale-100 opacity-100' : 'scale-75 opacity-0'}`}
      aria-hidden
    >
      [{n}]
    </span>
  )
}

function Field({ label, value, step, index, children }: { label: string; value?: string; step: number; index: number; children?: ReactNode }) {
  return (
    <div className="relative">
      <Index n={index} show={step >= 1} />
      <p className="mb-1.5 text-caption font-medium text-muted">{label}</p>
      <div className="flex h-10 items-center rounded-lg border border-border bg-bg px-3 text-body-sm transition-colors duration-500">
        {children ?? <span className="text-fg">{value}</span>}
      </div>
    </div>
  )
}

/** The mock application page: a job card, then the form the agent fills. */
function MockPage({ step }: { step: number }) {
  const onForm = step >= 1
  const submitting = step >= 4
  return (
    <div className="relative h-full min-h-[340px] overflow-hidden bg-surface p-5 sm:p-6">
      {/* Job card */}
      <div className={`transition-all duration-700 ${onForm ? 'pointer-events-none absolute inset-x-5 top-5 opacity-0 sm:inset-x-6 sm:top-6' : 'opacity-100'}`}>
        <p className="text-caption text-subtle">indeed.com · Northwind</p>
        <h3 className="mt-2 text-h3 tracking-tight">Frontend Engineer</h3>
        <p className="mt-1 text-body-sm text-muted">Remote · Full-time · 4+ years React</p>
        <div className="mt-6 flex flex-wrap gap-2">
          {['React', 'TypeScript', 'Design systems'].map((t) => (
            <span key={t} className="rounded-full border border-border px-2.5 py-1 text-caption text-muted">
              {t}
            </span>
          ))}
        </div>
        <div className="relative mt-8 inline-flex">
          {step === 0 && <span className="absolute inset-0 animate-ping rounded-full bg-accent/40 motion-reduce:hidden" aria-hidden />}
          <span className={`relative inline-flex h-10 items-center rounded-full px-5 text-body-sm font-medium transition-transform duration-300 ${step >= 1 ? 'scale-95 bg-surface-muted text-muted' : 'bg-accent text-accent-fg'}`}>
            {step >= 1 ? 'Applying…' : 'Apply now'}
          </span>
        </div>
      </div>

      {/* Application form */}
      <div className={`space-y-3 transition-all duration-700 ${onForm ? 'opacity-100' : 'pointer-events-none translate-y-3 opacity-0'}`}>
        <p className="text-caption text-subtle">Step 2 of 3 · Contact and documents</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Full name" value={step >= 1 ? 'Sam Rivera' : ''} step={step} index={12} />
          <Field label="Email" value={step >= 1 ? 'sam@example.com' : ''} step={step} index={13} />
          <Field label="Phone" value={step >= 1 ? '+1 555 0142' : ''} step={step} index={14} />
          <div className="relative">
            <Index n={15} show={step >= 2} />
            <p className="mb-1.5 text-caption font-medium text-muted">Resume</p>
            <div
              className={`flex h-10 items-center gap-2 rounded-lg border px-3 text-body-sm transition-all duration-500 ${
                step >= 2 ? 'border-success/50 bg-success-soft text-success' : 'border-border text-subtle'
              }`}
            >
              <FileText className="h-4 w-4" aria-hidden />
              {step >= 2 ? 'Frontend_Engineer.docx' : 'Choose file'}
            </div>
          </div>
        </div>
        <div className="relative">
          <Index n={16} show={step >= 2} />
          <p className="mb-1.5 text-caption font-medium text-muted">Cover letter</p>
          <div className="min-h-[56px] rounded-lg border border-border bg-bg p-3 text-body-sm leading-relaxed">
            <Typed text={COVER_LETTER} start={step >= 2} speed={18} />
          </div>
        </div>
        <div className="flex items-end gap-3">
          <div className="relative min-w-0 flex-1">
            <Index n={17} show={step >= 3} />
            <p className="mb-1.5 text-caption font-medium text-muted">
              Notice period <span className="text-warning">required</span>
            </p>
            <div
              className={`flex h-10 items-center rounded-lg border px-3 text-body-sm transition-all duration-500 ${
                step === 3 ? 'border-warning bg-warning-soft/60' : 'border-border bg-bg'
              }`}
            >
              {step >= 4 ? (
                <span className="text-fg">2 weeks</span>
              ) : step === 3 ? (
                <Typed text="2 weeks" start speed={120} />
              ) : (
                <span className="text-subtle">Enter notice period</span>
              )}
            </div>
          </div>
          <span
            className={`inline-flex h-10 shrink-0 items-center rounded-full px-5 text-body-sm font-medium transition-all duration-500 ${
              submitting ? 'bg-accent text-accent-fg shadow-glow' : 'bg-surface-muted text-subtle'
            }`}
          >
            {submitting ? 'Submit application' : 'Continue'}
          </span>
        </div>
      </div>
    </div>
  )
}

/** The agent's side of the screen: the phase, what it is thinking, and the actions it has taken. */
function AgentPanel({ step, paused }: { step: number; paused: boolean }) {
  const current = STEPS[step] ?? STEPS[0]!
  const log = STEPS.slice(0, step + 1).flatMap((s) => s.log).slice(-6)
  const gate = step >= 4
  return (
    <div className="flex h-full flex-col bg-fg text-bg">
      <div className="flex items-center gap-3 border-b border-bg/10 px-5 py-4 sm:px-6">
        <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-bg/10">
          <Sparkles className="h-4 w-4" aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="text-body-sm font-medium">Ansly Agent</p>
          <p className="text-caption opacity-60">{paused ? 'Paused' : 'Working on Frontend Engineer, Northwind'}</p>
        </div>
        <span className="ml-auto inline-flex items-center gap-1.5 text-caption">
          <span className={`h-1.5 w-1.5 rounded-full ${paused ? 'bg-bg/40' : 'animate-pulse bg-success'} motion-reduce:animate-none`} aria-hidden />
          {gate ? 'Waiting for you' : paused ? 'Paused' : 'Live'}
        </span>
      </div>

      <div className="px-5 pt-5 sm:px-6">
        <ol className="grid grid-cols-4 gap-1.5 text-caption" aria-label="Progress">
          {PHASES.map((p, i) => {
            const done = i < current.phase
            const active = i === current.phase
            return (
              <li
                key={p}
                className={`rounded-full px-2 py-1 text-center transition-colors duration-500 ${
                  active ? 'bg-accent text-accent-fg' : done ? 'bg-bg/20 text-bg' : 'bg-bg/5 opacity-50'
                }`}
              >
                {p}
              </li>
            )
          })}
        </ol>
      </div>

      <div className="flex-1 space-y-4 px-5 py-4 sm:px-6">
        <div className="rounded-2xl bg-bg/[0.06] p-4">
          <p className="mb-2 flex items-center gap-1.5 text-caption uppercase tracking-[0.14em] opacity-60">
            <Brain className="h-3.5 w-3.5" aria-hidden /> Thinking
          </p>
          <p className="min-h-[4.5rem] text-body-sm leading-relaxed">
            <Typed key={step} text={current.thought} start speed={16} />
          </p>
        </div>

        <ul className="space-y-2.5" aria-live="polite">
          {log.map((line, i) => (
            <li key={`${step}-${i}-${line.text}`} className="flex animate-fade-up items-start gap-2.5 text-body-sm">
              {line.ok ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
              ) : (
                <PauseCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
              )}
              <span className={line.ok ? 'opacity-85' : 'font-medium'}>{line.text}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="border-t border-bg/10 px-5 py-4 sm:px-6">
        {gate ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto flex items-center gap-1.5 text-body-sm">
              <ShieldCheck className="h-4 w-4 text-success" aria-hidden /> Ready to submit
            </span>
            <span className="rounded-full bg-accent px-4 py-1.5 text-caption font-medium text-accent-fg">Submit application</span>
            <span className="rounded-full border border-bg/20 px-4 py-1.5 text-caption opacity-80">I’ll submit myself</span>
          </div>
        ) : (
          <p className="text-caption opacity-60">Stops at Ready to submit. You press the final button.</p>
        )}
      </div>
    </div>
  )
}

/** The live stage: the agent plays a run, and you can pick a phase or pause it. */
function AgentStage() {
  const [ref, inView] = useInView<HTMLDivElement>(0.3)
  const [manualPause, setManualPause] = useState(false)
  const [hover, setHover] = useState(false)
  const paused = manualPause || hover
  const [step, setStep] = useSteps(STEPS.length, STEP_MS, inView && !paused)
  const current = STEPS[step] ?? STEPS[0]!
  const [cx, cy] = current.cursor

  // Phase pills jump to the first step of that phase.
  const jump = (phase: number) => {
    const first = STEPS.findIndex((s) => s.phase === phase)
    setStep(first < 0 ? 0 : first)
    setManualPause(true)
  }

  return (
    <div ref={ref} className="relative">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Jump to a phase">
          {PHASES.map((p, i) => (
            <button
              key={p}
              type="button"
              onClick={() => jump(i)}
              aria-pressed={current.phase === i}
              className={`rounded-full border px-3.5 py-1.5 text-body-sm transition-colors duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
                current.phase === i ? 'border-accent bg-accent text-accent-fg' : 'border-border text-muted hover:border-border-strong hover:text-fg'
              }`}
            >
              {i + 1}. {p}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setManualPause((v) => !v)}
          className="inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-body-sm text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
          aria-label={manualPause ? 'Play the run' : 'Pause the run'}
        >
          {manualPause ? <Play className="h-4 w-4" aria-hidden /> : <Pause className="h-4 w-4" aria-hidden />}
          {manualPause ? 'Play' : 'Pause'}
        </button>
      </div>

      <div
        className="grid overflow-hidden rounded-3xl border border-border bg-surface shadow-raised lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
      >
        <div className="relative border-b border-border lg:border-b-0 lg:border-r">
          <div className="flex h-10 items-center gap-2 border-b border-border bg-surface-muted/60 px-4">
            <span className="h-2.5 w-2.5 rounded-full bg-border-strong" aria-hidden />
            <span className="h-2.5 w-2.5 rounded-full bg-border-strong" aria-hidden />
            <span className="h-2.5 w-2.5 rounded-full bg-border-strong" aria-hidden />
            <span className="ml-3 truncate text-caption text-subtle">indeed.com/viewjob → application</span>
          </div>
          <div className="relative">
            <MockPage step={step} />
            <div
              className="pointer-events-none absolute z-20 transition-all duration-700 ease-out"
              style={{ left: `${cx}%`, top: `${cy}%` }}
              aria-hidden
            >
              <MousePointer2 className="h-5 w-5 -translate-x-1 -translate-y-1 fill-fg text-bg drop-shadow" />
            </div>
          </div>
        </div>
        <AgentPanel step={step} paused={paused} />
      </div>

      <div className="mt-4 flex justify-center gap-1.5" aria-hidden>
        {STEPS.map((_, i) => (
          <span
            key={i}
            className={`h-1 rounded-full transition-all duration-500 ${i === step ? 'w-8 bg-accent' : 'w-3 bg-border-strong'}`}
          />
        ))}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------------------------------------------------------- */

const SMART: { icon: ComponentType<{ className?: string }>; title: string; body: string; detail: string }[] = [
  {
    icon: ScanSearch,
    title: 'It sees the page like you do',
    body: 'Every control gets a number and a region: job details, a dialog, the search bar.',
    detail: 'So it never types into the search box or clicks another listing. The job you selected is the only one it touches.',
  },
  {
    icon: Sparkles,
    title: 'It decides before it clicks',
    body: 'It plans the next few moves from the page in front of it.',
    detail: 'Each answer comes from your profile, Application Memory or a saved answer you confirmed. It never invents experience, dates or salary.',
  },
  {
    icon: CheckCircle2,
    title: 'It checks its own work',
    body: 'After every move it reads the page again and looks for errors.',
    detail: 'A failed move is never repeated. After two tries on the same page, it asks you what to do.',
  },
  {
    icon: PauseCircle,
    title: 'It asks instead of guessing',
    body: 'Questions it cannot ground pause the run with the exact question.',
    detail: 'Work authorization, visa status, salary and legal declarations are never filled in from a guess.',
  },
  {
    icon: Mail,
    title: 'It picks the right route',
    body: 'If the posting asks for email, it writes and sends from your Gmail. Otherwise it fills the form.',
    detail: 'Email and website submission are mutually exclusive: one application, one successful outcome.',
  },
  {
    icon: Send,
    title: 'You hold the last click',
    body: 'Unless you allowed automatic submission for that application, it stops at Ready to submit.',
    detail: 'Your authorization covers one application, not the next one.',
  },
]

function SmartTabs() {
  const [active, setActive] = useState(0)
  const item = SMART[active] ?? SMART[0]!
  const Icon = item.icon
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-14">
      <ul className="space-y-1.5" role="tablist" aria-label="Why the agent is careful">
        {SMART.map(({ icon: TabIcon, title }, i) => {
          const on = i === active
          return (
            <li key={title}>
              <button
                type="button"
                role="tab"
                aria-selected={on}
                onMouseEnter={() => setActive(i)}
                onFocus={() => setActive(i)}
                onClick={() => setActive(i)}
                className={`group flex w-full items-center gap-4 rounded-2xl border px-5 py-4 text-left transition-all duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
                  on ? 'border-accent bg-accent-soft/40 shadow-card' : 'border-transparent hover:bg-surface-muted/60'
                }`}
              >
                <span
                  className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors duration-300 ${
                    on ? 'bg-accent text-accent-fg' : 'bg-surface-muted text-muted group-hover:text-fg'
                  }`}
                >
                  <TabIcon className="h-4 w-4" aria-hidden />
                </span>
                <span className={`text-title transition-colors ${on ? 'text-fg' : 'text-muted group-hover:text-fg'}`}>{title}</span>
              </button>
            </li>
          )
        })}
      </ul>

      <div className="relative min-h-[240px] overflow-hidden rounded-3xl border border-border bg-surface p-8 shadow-card sm:p-10" role="tabpanel" aria-live="polite">
        <span className="pointer-events-none absolute -right-10 -top-10 h-48 w-48 rounded-full bg-accent-soft blur-3xl" aria-hidden />
        <div key={active} className="relative animate-fade-up">
          <span className="inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-accent-fg shadow-glow">
            <Icon className="h-5 w-5" aria-hidden />
          </span>
          <p className="mt-6 text-h3 tracking-tight">{item.body}</p>
          <p className="mt-4 max-w-[52ch] text-body-lg leading-relaxed text-muted">{item.detail}</p>
        </div>
      </div>
    </div>
  )
}

const CAPABILITIES: { icon: ComponentType<{ className?: string }>; title: string; body: string }[] = [
  { icon: MousePointer2, title: 'Finds the apply button', body: 'Apply now, Easy Apply or company site, for the job you selected.' },
  { icon: FileText, title: 'Picks your best resume', body: 'Matches the job to your role resumes. Uses a resume the site already stores.' },
  { icon: Sparkles, title: 'Answers every question', body: 'Contact details, work history and screening questions, from what you confirmed.' },
  { icon: Send, title: 'Writes the cover letter', body: 'Fills it from your own projects, even under “Supporting documents”.' },
  { icon: Mail, title: 'Emails when asked', body: 'Writes and sends from your Gmail when a posting asks for direct email.' },
  { icon: PauseCircle, title: 'Pauses for you', body: 'Logins, verification codes, CAPTCHAs and unanswerable questions.' },
]

/** Landing section for the Apply Agent: a live, playable run, then the reasons it is careful. */
export function AgentSection() {
  return (
    <section id="agent" className="scroll-mt-20 border-t border-border">
      <Container className="py-16 lg:py-20">
        <Reveal className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] lg:items-end lg:gap-16">
          <div>
            <p className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1 text-caption text-muted">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success motion-reduce:animate-none" aria-hidden />
              Ansly Agent
            </p>
            <h2 className="mt-6 max-w-[16ch] text-[clamp(2.25rem,4.8vw,3.75rem)] font-semibold leading-[1.02] tracking-[-0.03em]">
              Watch it apply, one careful step at a time.
            </h2>
          </div>
          <p className="max-w-md text-body-lg leading-relaxed text-muted">
            Pick a job and press Apply with Ansly. The agent opens the application, chooses your resume, answers from your
            own record and stops wherever you should decide. Hover the run to read its reasoning.
          </p>
        </Reveal>

        <Reveal delay={80} className="mt-10">
          <AgentStage />
        </Reveal>

        <div className="mt-24">
          <Reveal>
            <p className="text-caption uppercase tracking-[0.16em] text-subtle">Why it is smart</p>
            <h3 className="mt-3 max-w-[24ch] text-h1 tracking-tight">Careful by design, not by luck.</h3>
          </Reveal>
          <Reveal delay={80} className="mt-12">
            <SmartTabs />
          </Reveal>
        </div>

        <div className="mt-24">
          <Reveal>
            <p className="text-caption uppercase tracking-[0.16em] text-subtle">What it does</p>
          </Reveal>
          <ul className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {CAPABILITIES.map(({ icon: Icon, title, body }, i) => (
              <Reveal as="li" key={title} delay={(i % 3) * 70} className="group relative overflow-hidden rounded-2xl border border-border bg-surface p-6 transition-all duration-300 hover:-translate-y-1 hover:border-accent/50 hover:shadow-raised">
                <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent transition-transform duration-500 group-hover:rotate-[-8deg] group-hover:scale-110">
                  <Icon className="h-5 w-5" aria-hidden />
                </span>
                <p className="mt-5 text-title">{title}</p>
                <p className="mt-2 leading-relaxed text-muted">{body}</p>
              </Reveal>
            ))}
          </ul>
        </div>

        <Reveal className="mt-24 flex flex-col gap-6 rounded-3xl bg-fg p-8 text-bg sm:p-12 lg:flex-row lg:items-center lg:justify-between">
          <div className="max-w-xl">
            <p className="text-h2 tracking-tight">Let the agent do the form work. Keep the last click.</p>
            <p className="mt-3 leading-relaxed opacity-70">
              Strongest on Indeed today, and it handles company application forms too.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/extension" className={buttonStyles({ size: 'lg', variant: 'secondary' })}>
              Set up the extension
            </Link>
            <Link href="/login?mode=signup" className={buttonStyles({ size: 'lg' })}>
              Create your profile
            </Link>
          </div>
        </Reveal>
      </Container>
    </section>
  )
}
