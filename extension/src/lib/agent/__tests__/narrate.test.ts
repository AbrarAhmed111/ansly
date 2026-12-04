import type { AgentAction } from '@ansly/types'
import { beforeEach, describe, expect, it } from 'vitest'
import { narrate } from '../execute'
import { checkingText } from '../runner'
import type { PageSnapshot } from '../snapshot'

const action = (a: Partial<AgentAction>): AgentAction => ({ type: 'click', reason: '', ...a }) as AgentAction
const snap = (text: string) => ({ text }) as PageSnapshot

beforeEach(() => {
  document.body.innerHTML = `
    <label for="name">Full name</label><input id="name">
    <label for="cl">Cover letter</label><textarea id="cl"></textarea>
    <fieldset><legend>Are you authorized to work in Pakistan?</legend>
      <label><input type="radio" name="auth" id="yes"> Yes</label>
      <label><input type="radio" name="auth"> No</label></fieldset>
    <button id="next">Continue</button>`
})

const $ = (id: string) => document.getElementById(id)!

describe('narrate', () => {
  it('names the field and the value', () => {
    expect(narrate(action({ type: 'fill', value: 'Sam Rivera' }), $('name'), 'fill [0]: filled ✓')?.text)
      .toBe('Filled “Full name” with “Sam Rivera”')
  })

  it('describes long text by its length', () => {
    const letter = 'I am excited to apply for this role because '.repeat(5)
    expect(narrate(action({ type: 'fill', value: letter }), $('cl'), 'fill [1]: filled ✓')?.text)
      .toBe('Filled “Cover letter” with 45 words')
  })

  it('says which question a radio option answers', () => {
    expect(narrate(action({ type: 'check', checked: true }), $('yes'), 'check [2]: checked ✓')?.text)
      .toBe('Answered “Are you authorized to work in Pakistan?”: “Yes”')
  })

  it('names the button and adds the reason only when it says more', () => {
    expect(narrate(action({ reason: 'Continue' }), $('next'), 'clicked [4] "Continue" ✓')?.text).toBe('Clicked “Continue”')
    expect(narrate(action({ reason: 'Go to the screening questions' }), $('next'), 'clicked [4] "Continue" ✓')?.text)
      .toBe('Clicked “Continue” (go to the screening questions)')
  })

  it('explains failures in plain words', () => {
    const entry = narrate(action({ type: 'fill', value: 'Sam' }), $('name'), 'fill [0]: value did not stick ✗')
    expect(entry).toEqual({ text: 'Could not fill “Full name”: the page did not keep the value', ok: false })
  })

  it('never shows a bare "ok"', () => {
    expect(narrate(action({ type: 'click' }), undefined, 'ok')).toBeNull()
  })
})

describe('checkingText', () => {
  it('says how many required fields are still empty', () => {
    const text = '[0] input[text] "Full name" value="" required @form\n[1] input[email] "Email" value="a@b.c" required @form'
    expect(checkingText(snap(text), 2)).toBe('Reviewing the form: 1 required field still empty')
  })

  it('puts validation errors first', () => {
    expect(checkingText(snap('[0] input[tel] "Phone" value="1" required invalid="Enter a valid phone" @form'), 3))
      .toBe('Fixing 1 field the page marked as invalid')
  })

  it('reads a page without a form', () => {
    expect(checkingText(snap('[0] button "Apply now" ★ @job-details'), 0)).toBe('Reading the job page to find where to apply')
  })
})
