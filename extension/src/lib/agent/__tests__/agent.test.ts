import { beforeEach, describe, expect, it, vi } from 'vitest'
import { executeActions } from '../execute'
import { newRun } from '../runner'
import { getRun, handOffToNewTab, saveRun } from '../runs'
import { snapshotPage } from '../snapshot'

const noSleep = () => Promise.resolve()

function lineFor(text: string, snapshot: string): string {
  const line = snapshot.split('\n').find((l) => l.includes(text))
  if (!line) throw new Error(`"${text}" not in snapshot:\n${snapshot}`)
  return line
}
const indexIn = (text: string, snapshot: string) => Number(/^\[(\d+)\]/.exec(lineFor(text, snapshot))![1])

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('snapshotPage', () => {
  it('labels regions, states and options, and hides passwords', () => {
    document.body.innerHTML = `
      <header><nav><a href="/jobs">Find jobs</a></nav></header>
      <form role="search"><input name="q" aria-label="What"></form>
      <div id="jobsearch-ViewJobLayout"><button id="apply"><span>Apply now</span></button></div>
      <form>
        <label for="email">Email</label><input id="email" type="email" required value="sam@example.com">
        <label for="pw">Password</label><input id="pw" type="password" value="secret">
        <label for="country">Country</label>
        <select id="country"><option>Select</option><option>Canada</option><option>United States</option></select>
        <fieldset><legend>Authorized to work?</legend>
          <label><input type="radio" name="auth" value="y"> Yes</label>
          <label><input type="radio" name="auth" value="n"> No</label>
        </fieldset>
      </form>
      <div hidden><button>Invisible</button></div>`
    const starred = document.querySelector<HTMLElement>('#apply')!
    const snap = snapshotPage(document, { starred: [starred] })

    expect(lineFor('"What"', snap.text)).toContain('@search')
    expect(lineFor('"Find jobs"', snap.text)).toContain('@nav')
    expect(lineFor('"Apply now"', snap.text)).toMatch(/★ @job-details$/)
    expect(lineFor('"Email"', snap.text)).toContain('value="sam@example.com" required')
    expect(lineFor('"Password"', snap.text)).toContain('value=<hidden>')
    expect(snap.text).not.toContain('secret')
    expect(lineFor('"Country"', snap.text)).toContain('options=["Select","Canada","United States"]')
    expect(lineFor('input[radio] "Yes"', snap.text)).toContain('group="Authorized to work?"')
    const elements = snap.text.slice(snap.text.indexOf('ELEMENTS:'))
    expect(elements).not.toContain('Invisible')
    // The span inside the button is the same target, not a second element.
    expect(elements.match(/Apply now/g)).toHaveLength(1)
    expect(snap.elements[indexIn('"Apply now"', snap.text)]).toBe(starred)
  })

  it('keeps a long link URL whole so the agent can navigate to it', () => {
    const url = `https://jobs.example.com/apply?token=${'a'.repeat(400)}&lang=en`
    document.body.innerHTML = `<main><a href="${url}">Apply on company site</a></main>`
    const snap = snapshotPage(document)
    expect(snap.text).toContain(`href="${url}"`)
  })

  it('changes its fingerprint when a field changes', () => {
    document.body.innerHTML = '<input aria-label="Name">'
    const before = snapshotPage(document).fingerprint
    document.querySelector('input')!.value = 'Sam'
    expect(snapshotPage(document).fingerprint).not.toBe(before)
  })
})

describe('executeActions', () => {
  it('shows segmented pressed-button groups as selectable choices', async () => {
    document.body.innerHTML = `<form><div><label>Are you comfortable working in a Full-Time Onsite role?</label>
      <div role="group"><button type="button" aria-pressed="false">YES</button><button type="button" aria-pressed="false">NO</button></div>
    </div></form>`
    const snap = snapshotPage(document)
    const questionLine = snap.text.split('\n').find((line) => /^\[\d+\]/.test(line) && line.includes('Full-Time Onsite')) ?? ''
    expect(questionLine).toContain('radio-group')
    expect(questionLine).toContain('options=["YES","NO"]')
    const index = Number(/^\[(\d+)\]/.exec(questionLine)![1])
    const group = snap.elements[index]!
    group.querySelectorAll('button').forEach((button) => button.addEventListener('click', () => {
      group.querySelectorAll('button').forEach((option) => option.setAttribute('aria-pressed', String(option === button)))
    }))
    const { results } = await executeActions([{ type: 'select', index, value: 'YES', reason: '' }], {
      elements: snap.elements, uploadResume: async () => '', sleep: noSleep,
    })
    expect(results[0]).toContain('selected "YES" ✓')
    expect(group.querySelector('button')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('shows plain unannotated Yes/No buttons as a selectable field', async () => {
    document.body.innerHTML = `<form><div><label>Do you have at least 3 years of professional experience?</label>
      <div><button type="button">YES</button><button type="button">NO</button></div>
    </div></form>`
    const snap = snapshotPage(document)
    const line = snap.text.split('\n').find((item) => /^\[\d+\]/.test(item) && item.includes('professional experience')) ?? ''
    expect(line).toContain('radio-group')
    expect(line).toContain('options=["YES","NO"]')
    const index = Number(/^\[(\d+)\]/.exec(line)![1])
    const group = snap.elements[index]!
    const buttons = [...group.querySelectorAll('button')]
    buttons.forEach((button) => button.addEventListener('click', () => {
      buttons.forEach((option) => option.setAttribute('aria-pressed', String(option === button)))
    }))
    const { results } = await executeActions([{ type: 'select', index, value: 'YES', reason: '' }], {
      elements: snap.elements, uploadResume: async () => '', sleep: noSleep,
    })
    expect(results[0]).toContain('selected "YES" ✓')
    expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true')
  })

  it('fills, selects and checks, reporting each result', async () => {
    document.body.innerHTML = `
      <label for="name">Name</label><input id="name">
      <label for="country">Country</label><select id="country"><option>Select</option><option>Canada</option></select>
      <label><input type="checkbox" id="terms"> I agree</label>
      <label><input type="radio" name="auth" id="yes"> Yes</label><label><input type="radio" name="auth" id="no"> No</label>`
    const snap = snapshotPage(document)
    const { results, outcome } = await executeActions([
      { type: 'fill', index: indexIn('"Name"', snap.text), value: 'Sam Rivera', reason: '' },
      { type: 'select', index: indexIn('"Country"', snap.text), value: 'canada', reason: '' },
      { type: 'check', index: indexIn('"I agree"', snap.text), checked: true, reason: '' },
      { type: 'select', index: indexIn('input[radio] "No"', snap.text), value: 'Yes', reason: '' },
    ], { elements: snap.elements, uploadResume: async () => '', sleep: noSleep })

    expect(outcome).toEqual({ kind: 'continue' })
    expect(document.querySelector<HTMLInputElement>('#name')!.value).toBe('Sam Rivera')
    expect(document.querySelector<HTMLSelectElement>('#country')!.value).toBe('Canada')
    expect(document.querySelector<HTMLInputElement>('#terms')!.checked).toBe(true)
    expect(document.querySelector<HTMLInputElement>('#yes')!.checked).toBe(true)
    expect(results.every((r) => r.includes('✓'))).toBe(true)
  })

  it('never types passwords and stops at terminal actions', async () => {
    document.body.innerHTML = '<label for="pw">Password</label><input id="pw" type="password"><button>Submit</button>'
    const snap = snapshotPage(document)
    const { results, outcome } = await executeActions([
      { type: 'fill', index: indexIn('"Password"', snap.text), value: 'hunter2', reason: '' },
      { type: 'submit', index: indexIn('"Submit"', snap.text), reason: '' },
      { type: 'click', index: 0, reason: 'never runs' },
    ], { elements: snap.elements, uploadResume: async () => '', sleep: noSleep })

    expect(document.querySelector<HTMLInputElement>('#pw')!.value).toBe('')
    expect(results[0]).toContain('never types passwords')
    expect(outcome.kind).toBe('submit')
  })

  it('reports a disabled button instead of clicking it', async () => {
    document.body.innerHTML = '<button disabled>Continue</button>'
    const click = vi.fn()
    document.querySelector('button')!.addEventListener('click', click)
    const snap = snapshotPage(document)
    const { results } = await executeActions([{ type: 'click', index: 0, reason: '' }], {
      elements: snap.elements, uploadResume: async () => '', sleep: noSleep,
    })
    expect(click).not.toHaveBeenCalled()
    expect(results[0]).toContain('disabled')
  })
})

describe('run hand-off', () => {
  it('moves a running agent to the tab its click just opened', async () => {
    const run = newRun({ id: 'r1', job: { title: 'SE', company: 'X', url: '', description: '' }, mode: 'normal', submitAllowed: false, resume: null })
    await saveRun(1, run)
    expect(await handOffToNewTab(1, 2, run.updatedAt + 1000)).toBe(true)
    expect((await getRun(2))?.status).toBe('running')
    expect((await getRun(1))?.status).toBe('paused')
  })

  it('ignores tabs opened long after the agent acted', async () => {
    const run = newRun({ id: 'r2', job: { title: 'SE', company: 'X', url: '', description: '' }, mode: 'normal', submitAllowed: false, resume: null })
    await saveRun(3, run)
    expect(await handOffToNewTab(3, 4, run.updatedAt + 60_000)).toBe(false)
    expect(await getRun(4)).toBeNull()
  })
})
