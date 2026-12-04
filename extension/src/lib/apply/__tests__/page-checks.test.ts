import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentRunner, newRun, type RunnerDeps } from '../../agent/runner'
import {
  checkAttachedResume,
  coverLetterMissing,
  findSupportingDocumentsControl,
  pageCheckNotes,
  sameResumeFile,
} from '../page-checks'

const INDEED_RESUME_STEP = `
  <main>
    <h1>Add a resume for the employer</h1>
    <div data-testid="resume-card"><span>Old_Generic_Resume.pdf</span><span>Uploaded 3 days ago</span></div>
    <button>Upload a different file</button>
    <input type="file" accept=".pdf,.doc,.docx" hidden>
    <label><input type="radio" name="r"> Use your Indeed resume</label>
    <button>Continue</button>
  </main>`

const INDEED_REVIEW = `
  <main>
    <h1>Please review your application</h1>
    <section>
      <div><h2>Supporting documents</h2><a href="/documents" aria-label="Edit supporting documents">Edit</a></div>
      <p>No cover letter or additional documents added. This is optional to add.</p>
    </section>
    <button>Submit your application</button>
  </main>`

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('sameResumeFile', () => {
  it('ignores case, extension, separators and re-upload suffixes', () => {
    expect(sameResumeFile('Saim_Resume_Backend.PDF', 'saim resume backend.pdf')).toBe(true)
    expect(sameResumeFile('Saim Resume Backend (1).pdf', 'Saim_Resume_Backend.pdf')).toBe(true)
    expect(sameResumeFile('Old_Generic_Resume.pdf', 'Saim_Resume_Backend.pdf')).toBe(false)
    expect(sameResumeFile('cv.pdf', 'cv_final.pdf')).toBe(false)
  })
})

describe('checkAttachedResume', () => {
  it('flags a different resume attached on the Indeed resume step', () => {
    document.body.innerHTML = INDEED_RESUME_STEP
    const check = checkAttachedResume(document, 'Saim_Resume_Backend.pdf')
    expect(check.kind).toBe('mismatch')
    if (check.kind === 'mismatch') {
      expect(check.shown).toEqual(['Old_Generic_Resume.pdf'])
      expect(check.input).toBe(document.querySelector('input[type=file]'))
    }
    expect(pageCheckNotes(document, 'Saim_Resume_Backend.pdf')[0]).toContain('is NOT the resume chosen')
  })

  it('accepts the chosen resume when the page already has it', () => {
    document.body.innerHTML = INDEED_RESUME_STEP.replace('Old_Generic_Resume.pdf', 'Saim_Resume_Backend.pdf')
    expect(checkAttachedResume(document, 'Saim_Resume_Backend.pdf').kind).toBe('matches')
  })

  it('does not trust a same-named file until Ansly uploaded the chosen version this run', () => {
    // Every location version shares one employer-facing name: Indeed's kept upload may be the default version.
    document.body.innerHTML = INDEED_RESUME_STEP.replace('Old_Generic_Resume.pdf', 'Saim_Resume_Backend.pdf')
    const check = checkAttachedResume(document, 'Saim_Resume_Backend.pdf', false)
    expect(check.kind).toBe('unverified')
    if (check.kind === 'unverified') expect(check.input).toBe(document.querySelector('input[type=file]'))
    expect(pageCheckNotes(document, 'Saim_Resume_Backend.pdf', false)[0]).toContain('Replace it')
    expect(checkAttachedResume(document, 'Saim_Resume_Backend.pdf', true).kind).toBe('matches')
  })

  it('does nothing without a chosen resume or without a shown file', () => {
    document.body.innerHTML = INDEED_RESUME_STEP
    expect(checkAttachedResume(document, null).kind).toBe('none')
    document.body.innerHTML = '<main><h1>Add a resume</h1><input type="file"></main>'
    expect(checkAttachedResume(document, 'a.pdf').kind).toBe('none')
  })
})

describe('cover letter on the review step', () => {
  it('sees the missing cover letter and finds the Edit control of that section', () => {
    document.body.innerHTML = INDEED_REVIEW
    expect(coverLetterMissing(document)).toBe(true)
    expect(findSupportingDocumentsControl(document)?.textContent).toBe('Edit')
    expect(pageCheckNotes(document, null).join(' ')).toContain('no cover letter is added yet')
  })

  it('stays quiet once a cover letter is attached', () => {
    document.body.innerHTML = INDEED_REVIEW.replace(
      'No cover letter or additional documents added. This is optional to add.',
      'Cover letter: Dear hiring team…',
    )
    expect(coverLetterMissing(document)).toBe(false)
  })
})

function deps(overrides: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    doc: document,
    step: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    load: vi.fn().mockResolvedValue(null),
    uploadResume: vi.fn().mockResolvedValue('attached Saim_Resume_Backend.pdf ✓'),
    onChange: vi.fn(),
    navigate: vi.fn(),
    sleep: () => Promise.resolve(),
    settle: () => Promise.resolve(),
    ...overrides,
  }
}

const resume = { id: 'r1', name: 'Backend', fileName: 'Saim_Resume_Backend.pdf' }
const job = { title: 'Backend Engineer', company: 'Acme', url: 'https://www.indeed.com/viewjob?jk=1', description: '' }

describe('AgentRunner page checks', () => {
  it('replaces a wrong attached resume once before asking the planner', async () => {
    document.body.innerHTML = INDEED_RESUME_STEP
    const step = vi.fn().mockResolvedValue({
      ok: true,
      data: { thought: '', status: 'Paused', phase: 'blocked', actions: [{ type: 'ask_user', question: 'stop here', reason: 'test' }] },
    })
    const d = deps({ step })
    const runner = new AgentRunner(d, newRun({ id: 'run', job, mode: 'normal', submitAllowed: false, resume }))
    await runner.start()

    expect(d.uploadResume).toHaveBeenCalledTimes(1)
    expect(vi.mocked(d.uploadResume).mock.calls[0]![1]).toBe(document.querySelector('input[type=file]'))
    expect(runner.run.resumeSwaps).toBe(1)
    expect(runner.run.resumeUploads).toBe(1)
    // The page still shows the old file in this test: the planner is told, and no second swap happens.
    expect(step).toHaveBeenCalledTimes(1)
    expect(step.mock.calls[0]![0].snapshot).toContain('ANSLY CHECK')
  })

  it('uploads the chosen city version over a same-named file the site kept from before', async () => {
    document.body.innerHTML = INDEED_RESUME_STEP.replace('Old_Generic_Resume.pdf', 'Saim_Resume_Backend.pdf')
    const step = vi.fn().mockResolvedValue({
      ok: true,
      data: { thought: '', status: 'Paused', phase: 'blocked', actions: [{ type: 'ask_user', question: 'stop here', reason: 'test' }] },
    })
    const d = deps({ step })
    const runner = new AgentRunner(d, newRun({ id: 'run-city', job, mode: 'normal', submitAllowed: false, resume }))
    await runner.start()

    expect(d.uploadResume).toHaveBeenCalledTimes(1)
    expect(runner.run.resumeUploads).toBe(1)
    // After the upload the same name is trusted: the planner is told it is the chosen file.
    expect(step.mock.calls[0]![0].snapshot).toContain('the chosen resume "Saim_Resume_Backend.pdf" is on this page')
  })

  it('holds the submit and opens supporting documents when no cover letter was added', async () => {
    document.body.innerHTML = INDEED_REVIEW
    const edit = document.querySelector<HTMLElement>('a[aria-label="Edit supporting documents"]')!
    const clicked = vi.fn((event: Event) => event.preventDefault())
    edit.addEventListener('click', clicked)
    let calls = 0
    const step = vi.fn().mockImplementation(async (request: { snapshot: string }) => {
      calls += 1
      const index = Number(/\[(\d+)\][^\n]*Submit your application/.exec(request.snapshot)![1])
      if (calls === 1) return { ok: true, data: { thought: '', status: 'Submitting', phase: 'submitting', actions: [{ type: 'submit', index, reason: 'final' }] } }
      return { ok: true, data: { thought: '', status: 'Paused', phase: 'blocked', actions: [{ type: 'ask_user', question: 'stop', reason: 'test' }] } }
    })
    const runner = new AgentRunner(deps({ step }), newRun({ id: 'run2', job, mode: 'normal', submitAllowed: true, resume: null }))
    await runner.start()

    expect(clicked).toHaveBeenCalledTimes(1)
    expect(runner.run.coverLetterHolds).toBe(1)
    expect(runner.run.history[0]!.results.join(' ')).toContain('no cover letter added yet')
    expect(runner.run.status).toBe('paused')
  })

  it('holds a plain click on "Submit your application" too, and opens the "Add" control', async () => {
    document.body.innerHTML = INDEED_REVIEW.replace(
      '<a href="/documents" aria-label="Edit supporting documents">Edit</a>',
      '<a class="link">Add</a>',
    )
    const add = document.querySelector<HTMLElement>('a.link')!
    const addClicked = vi.fn()
    add.addEventListener('click', addClicked)
    const submitClicked = vi.fn()
    document.querySelector('button')!.addEventListener('click', submitClicked)
    let calls = 0
    const step = vi.fn().mockImplementation(async (request: { snapshot: string }) => {
      calls += 1
      const index = Number(/\[(\d+)\][^\n]*Submit your application/.exec(request.snapshot)![1])
      if (calls === 1) return { ok: true, data: { thought: '', status: 'Submitting', phase: 'submitting', actions: [{ type: 'click', index, reason: 'final' }] } }
      return { ok: true, data: { thought: '', status: 'Paused', phase: 'blocked', actions: [{ type: 'ask_user', question: 'stop', reason: 'test' }] } }
    })
    const runner = new AgentRunner(deps({ step }), newRun({ id: 'run3', job, mode: 'normal', submitAllowed: true, resume: null }))
    await runner.start()

    expect(submitClicked).not.toHaveBeenCalled()
    expect(addClicked).toHaveBeenCalledTimes(1)
    expect(runner.run.coverLetterHolds).toBe(1)
  })
})

describe('cover letter page notes', () => {
  it('tells the planner to fill an empty cover letter box', () => {
    document.body.innerHTML = `<main><h1>Add supporting documents</h1>
      <label for="cl">Cover letter</label><textarea id="cl"></textarea><button>Continue</button></main>`
    expect(pageCheckNotes(document, null).join(' ')).toContain('cover letter box on this page is empty')
    document.querySelector('textarea')!.value = 'Dear hiring team'
    expect(pageCheckNotes(document, null)).toEqual([])
  })

  it('after Ansly opened the section, tells the planner to write one instead of continuing', () => {
    document.body.innerHTML = `<main><h1>Supporting documents</h1>
      <button>Write cover letter</button><button>Upload cover letter</button><button>Continue</button></main>`
    expect(pageCheckNotes(document, null, true, false)).toEqual([])
    expect(pageCheckNotes(document, null, true, true).join(' ')).toContain('Ansly opened this section to add a cover letter')
  })
})
