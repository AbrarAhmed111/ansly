import type { AgentStepResponse } from '@ansly/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentRunner, newRun, type AgentRun } from '../runner'

function setRect(element: Element, width: number, height: number) {
  const rect = new DOMRect(0, 0, width, height)
  Object.defineProperty(element, 'getBoundingClientRect', { configurable: true, value: () => rect })
}

/** An application form with a reCAPTCHA checkbox the user has not completed. */
function formWithCaptcha() {
  document.body.innerHTML = `
    <form>
      <label for="name">Full name</label><input id="name" name="name">
      <div class="g-recaptcha"><iframe title="reCAPTCHA"></iframe>
        <textarea name="g-recaptcha-response" style="display:none"></textarea></div>
      <button type="submit">Submit application</button>
    </form>`
  const frame = document.querySelector('iframe')!
  const getAttribute = frame.getAttribute.bind(frame)
  Object.defineProperty(frame, 'getAttribute', {
    configurable: true,
    value: (name: string) => (name === 'src' ? 'https://www.google.com/recaptcha/api2/anchor?k=key' : getAttribute(name)),
  })
  setRect(frame, 304, 78)
  setRect(document.querySelector('#name')!, 300, 30)
  setRect(document.querySelector('button')!, 120, 30)
}

function solveCaptcha() {
  document.querySelector<HTMLTextAreaElement>('[name="g-recaptcha-response"]')!.value = 'token'
}

function runner(submitAllowed: boolean, plan: (snapshot: string) => AgentStepResponse) {
  let stored: AgentRun | null = null
  const submitted = vi.fn()
  document.querySelector('form')!.addEventListener('submit', (e) => {
    e.preventDefault()
    submitted()
  })
  const step = vi.fn(async (request: { snapshot: string }) => ({ ok: true as const, data: plan(request.snapshot) }))
  const run = newRun({ id: 'r', job: { title: 'SE', company: 'X', url: '', description: '' }, mode: 'normal', submitAllowed, resume: null })
  const agent = new AgentRunner(
    {
      doc: document,
      step: step as never,
      save: async (r) => { stored = r },
      load: async () => stored,
      uploadResume: async () => '',
      onChange: () => {},
      navigate: () => {},
      sleep: () => Promise.resolve(),
      settle: () => Promise.resolve(),
    },
    run,
  )
  return { agent, step, submitted }
}

function indexOf(label: string, snapshot: string): number {
  const line = snapshot.split('\n').find((l) => l.includes(label) && /\[\d+\]/.test(l))
  if (!line) throw new Error(`"${label}" not in snapshot:\n${snapshot}`)
  return Number(/\[(\d+)\]/.exec(line)![1])
}

/** Fills the name, then submits. */
function fillThenSubmit(snapshot: string): AgentStepResponse {
  const name = document.querySelector<HTMLInputElement>('#name')!
  if (!name.value) {
    return { thought: '', status: 'Filling', phase: 'filling', actions: [{ type: 'fill', index: indexOf('Full name', snapshot), value: 'Sam', reason: '' }] } as AgentStepResponse
  }
  return { thought: '', status: 'Submitting', phase: 'submitting', actions: [{ type: 'submit', index: indexOf('Submit application', snapshot), reason: '' }] } as AgentStepResponse
}

describe('CAPTCHA in the application form', () => {
  beforeEach(formWithCaptcha)

  it('fills the form and tells the agent to leave the CAPTCHA to the user', async () => {
    const { agent, step } = runner(false, fillThenSubmit)
    await agent.start()
    expect(document.querySelector<HTMLInputElement>('#name')!.value).toBe('Sam')
    expect(step.mock.calls[0]?.[0].snapshot).toContain('ANSLY CHECK: this page has a CAPTCHA')
  })

  it('holds the submit until the CAPTCHA is completed', async () => {
    const { agent, submitted } = runner(false, fillThenSubmit)
    await agent.start()
    expect(agent.run.status).toBe('awaiting_submit')
    expect(agent.run.pause?.title).toBe('Complete the CAPTCHA to submit')
    expect(submitted).not.toHaveBeenCalled()
  })

  it('submits on its own once the user completes the CAPTCHA, when submitting is allowed', async () => {
    const { agent, submitted } = runner(true, fillThenSubmit)
    await agent.start()
    expect(agent.run.status).toBe('awaiting_submit')
    expect(submitted).not.toHaveBeenCalled()
    solveCaptcha()
    // (The test page never shows a confirmation, so the agent keeps submitting until stopped.)
    await vi.waitFor(() => expect(submitted).toHaveBeenCalled())
    await agent.stop()
  })

  it('submits right away when the CAPTCHA is already completed', async () => {
    solveCaptcha()
    const { agent, submitted } = runner(true, fillThenSubmit)
    await agent.start()
    await vi.waitFor(() => expect(submitted).toHaveBeenCalled())
    await agent.stop()
  })

  it('still pauses at once on a CAPTCHA screen with no form to fill', async () => {
    document.querySelector('#name')!.remove()
    const { agent, step } = runner(true, fillThenSubmit)
    await agent.start()
    expect(agent.run.status).toBe('paused')
    expect(step).not.toHaveBeenCalled()
  })
})
