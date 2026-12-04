import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStepRequest, AgentStepResponse } from '@ansly/types'
import type { DetectedJob } from '@/lib/job/detect'
import type { RequestType } from '@/lib/messages'
import { ApplyCard } from '../ApplyCard'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mockState = vi.hoisted(() => ({
  calls: [] as { type: string; payload: unknown }[],
  steps: [] as AgentStepRequest[],
  plan: (_request: AgentStepRequest): AgentStepResponse => ({ thought: '', status: '', phase: 'filling', actions: [] }),
  stored: null as unknown,
  match: { resumeId: null, confidence: 'none', reason: '', gaps: [] } as Record<string, unknown>,
  library: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/messages', () => ({
  send: vi.fn(async (type: RequestType, payload: unknown) => {
    mockState.calls.push({ type, payload })
    switch (type) {
      case 'agentStep':
        mockState.steps.push(payload as AgentStepRequest)
        return { ok: true, data: mockState.plan(payload as AgentStepRequest) }
      case 'agentSaveRun':
        mockState.stored = payload
        return { ok: true, data: null }
      case 'agentGetRun':
        return { ok: true, data: mockState.stored }
      case 'matchRoleResume':
        return { ok: true, data: mockState.match }
      case 'getRoleResumes':
        return { ok: true, data: { items: mockState.library } }
      default:
        return { ok: true, data: null }
    }
  }),
}))

vi.mock('@/lib/agent/execute', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/agent/execute')>()
  return { ...original, waitForSettle: () => Promise.resolve() }
})

const JOB: DetectedJob = {
  title: 'Software Engineer',
  company: 'Example Co',
  location: null,
  employmentType: null,
  description: '',
  source: 'indeed',
}

let container: HTMLDivElement
let root: Root

function indexOf(snapshot: string, text: string): number {
  const line = snapshot.split('\n').find((l) => l.includes(text))
  const match = line && /^\[(\d+)\]/.exec(line)
  if (!match) throw new Error(`"${text}" is not in the snapshot:\n${snapshot}`)
  return Number(match[1])
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  if (!found) throw new Error(`No "${label}" button in: ${container.textContent}`)
  return found
}

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out. Card: ${container.textContent}`)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

function render(props: Partial<Parameters<typeof ApplyCard>[0]> = {}) {
  return act(async () => {
    root.render(
      <ApplyCard
        job={JOB}
        jobKey="indeed-job:1"
        autoOffer
        extract={() => ({
          ok: true,
          job: { ...JOB, description: 'Build web apps with React.', url: 'https://pk.indeed.com/viewjob?jk=abc', source: 'indeed' },
        })}
        mode="normal"
        automaticSubmissionEnabled={false}
        stacked={false}
        onDismiss={vi.fn()}
        {...props}
      />,
    )
  })
}

beforeEach(() => {
  mockState.calls.length = 0
  mockState.steps.length = 0
  mockState.stored = null
  mockState.match = { resumeId: null, confidence: 'none', reason: '', gaps: [] }
  mockState.library = []
  document.body.innerHTML = ''
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('ApplyCard (Ansly Agent)', () => {
  it('starts as a pill and opens the offer without calling the agent', async () => {
    await render({ autoOffer: false })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => button('Apply with Ansly').click())
    expect(container.textContent).toContain('Not now')
    expect(mockState.steps).toHaveLength(0)
  })

  it('clicks the job\'s Apply button, never the search bar, and finishes on confirmation', async () => {
    const page = document.createElement('div')
    page.innerHTML = `
      <form role="search"><input aria-label="Job title, keywords" name="q"><button>Find jobs</button></form>
      <div id="jobsearch-ViewJobLayout"><h1>Software Engineer</h1><button id="apply">Apply now</button></div>`
    document.body.appendChild(page)
    const apply = page.querySelector<HTMLButtonElement>('#apply')!
    const clicked = vi.fn()
    apply.addEventListener('click', clicked)

    mockState.plan = (request) => {
      if (request.step === 0) {
        expect(request.snapshot).toMatch(/"Job title, keywords".*@search/)
        return {
          thought: 'Listing page', status: 'Opening the application', phase: 'finding_application',
          actions: [{ type: 'click', index: indexOf(request.snapshot, '"Apply now"'), reason: 'Apply now' }],
        }
      }
      return { thought: '', status: 'Done', phase: 'complete', actions: [{ type: 'done', outcome: 'submitted', reason: 'Confirmation shown' }] }
    }

    await render()
    await act(async () => button('Apply with Ansly').click())
    await until(() => container.textContent?.includes('Application submitted') ?? false)

    expect(clicked).toHaveBeenCalledOnce()
    expect(page.querySelector<HTMLInputElement>('input[name=q]')!.value).toBe('')
    expect(mockState.steps[1]!.history[0]!.results.join(' ')).toContain('clicked')
    expect(mockState.calls.some((c) => c.type === 'completeApplication')).toBe(true)
  })

  it('asks the user, then continues with the answer as a note', async () => {
    mockState.plan = (request) =>
      request.userNotes.length
        ? { thought: '', status: '', phase: 'complete', actions: [{ type: 'done', outcome: 'submitted', reason: 'ok' }] }
        : { thought: '', status: '', phase: 'blocked', actions: [{ type: 'ask_user', question: 'What is your expected salary?', reason: 'required' }] }

    await render()
    await act(async () => button('Apply with Ansly').click())
    await until(() => container.textContent?.includes('What is your expected salary?') ?? false)

    const textarea = container.querySelector('textarea')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '$90,000')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button('Answer and continue').click())
    await until(() => container.textContent?.includes('Application submitted') ?? false)
    expect(mockState.steps.at(-1)!.userNotes).toEqual(['Q: What is your expected salary? A: $90,000'])
  })

  it('sends the listing location, attaches the city version under its professional name, and says why', async () => {
    mockState.match = {
      resumeId: 'sfe-lhr', confidence: 'high', reason: 'Fits.', gaps: [], roleLabel: 'Senior Full Stack Engineer',
      location: 'Lahore', matchedLocation: 'Lahore', usedDefault: false,
      fileName: 'Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf',
    }
    mockState.library = [{
      id: 'sfe-lhr', name: 'Senior Full Stack Engineer - Lahore.pdf', fileType: 'pdf', location: 'Lahore',
      roleLabel: 'Senior Full Stack Engineer', fileName: 'Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf',
    }]
    mockState.plan = () => ({ thought: '', status: 'Waiting', phase: 'filling', actions: [{ type: 'ask_user', question: 'Salary?', reason: 'needed' }] })

    await render({
      extract: () => ({
        ok: true,
        job: { ...JOB, location: 'Lahore, Punjab, Pakistan', description: 'Build web apps.', url: 'https://pk.indeed.com/viewjob?jk=abc', source: 'indeed' },
      }),
    })
    await act(async () => button('Apply with Ansly').click())
    await until(() => mockState.steps.length > 0 && (container.textContent?.includes('Matched location') ?? false))

    const matchCall = mockState.calls.find((c) => c.type === 'matchRoleResume')!.payload as { location: string }
    expect(matchCall.location).toBe('Lahore, Punjab, Pakistan')
    expect(mockState.steps[0]!.resume).toEqual({
      name: 'Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf',
      fileName: 'Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf',
    })
    expect(JSON.stringify(mockState.steps[0])).not.toContain('Lahore.pdf')
    expect(container.textContent).toContain('Resume selected: Muhammad_Abrar_Ahmed_Senior_Full_Stack_Engineer.pdf')
    expect(container.textContent).toContain('Matched role: Senior Full Stack Engineer · Matched location: Lahore')
  })

  it('says when the role default resume is used for a city without a version', async () => {
    mockState.match = {
      resumeId: 'sfe', confidence: 'high', reason: 'Fits.', gaps: [], roleLabel: 'Senior Full Stack Engineer',
      location: 'Multan', matchedLocation: null, usedDefault: true, fileName: 'Abrar_Ahmed_Resume.pdf',
    }
    mockState.library = [{ id: 'sfe', name: 'SFE Islamabad.pdf', fileType: 'pdf', roleLabel: 'Senior Full Stack Engineer', fileName: 'Abrar_Ahmed_Resume.pdf' }]
    mockState.plan = () => ({ thought: '', status: 'Waiting', phase: 'filling', actions: [{ type: 'ask_user', question: 'Salary?', reason: 'needed' }] })

    await render()
    await act(async () => button('Apply with Ansly').click())
    await until(() => container.textContent?.includes('Default resume (no Multan version)') ?? false)
    expect(container.textContent).toContain('Resume selected: Abrar_Ahmed_Resume.pdf')
  })

  it('waits for approval before pressing the final submit button', async () => {
    const page = document.createElement('form')
    page.innerHTML = '<input aria-label="Email" value="sam@example.com"><button type="button" id="submit">Submit application</button>'
    document.body.appendChild(page)
    const submit = vi.fn()
    page.querySelector('#submit')!.addEventListener('click', submit)

    let submitted = false
    mockState.plan = (request) => {
      if (submitted) return { thought: '', status: '', phase: 'complete', actions: [{ type: 'done', outcome: 'submitted', reason: 'sent' }] }
      return {
        thought: '', status: 'Submitting', phase: 'submitting',
        actions: [{ type: 'submit', index: indexOf(request.snapshot, '"Submit application"'), reason: 'final' }],
      }
    }

    await render()
    await act(async () => button('Apply with Ansly').click())
    await until(() => container.textContent?.includes('Ready to submit') ?? false)
    expect(submit).not.toHaveBeenCalled()

    submitted = true
    await act(async () => button('Submit application').click())
    await until(() => container.textContent?.includes('Application submitted') ?? false)
    expect(submit).toHaveBeenCalledOnce()
  })
})
