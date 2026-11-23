import { beforeEach, describe, expect, it } from 'vitest'
import {
  attachedResumeNames,
  findIndeedResumeOption,
  findResumeInputs,
  hasSelectedNoResumeOption,
  hasSelectedResumeOption,
  isIndeedResumeSelectionStep,
} from '../resume'

describe('resume application controls', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('finds supported file inputs inside open shadow roots', () => {
    const host = document.createElement('resume-upload')
    const shadow = host.attachShadow({ mode: 'open' })
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pdf,.doc,.docx'
    shadow.append(input)
    document.body.append(host)

    expect(findResumeInputs(document)).toEqual([input])
  })

  it('preserves an existing attachment surfaced in an open shadow root', () => {
    const host = document.createElement('resume-upload')
    const shadow = host.attachShadow({ mode: 'open' })
    const file = document.createElement('span')
    file.dataset.fileName = 'selected-resume.pdf'
    shadow.append(file)
    document.body.append(host)

    expect(attachedResumeNames(document)).toContain('selected-resume.pdf')
  })

  it('recognizes a selected Indeed resume and a clearly labeled resume-selection step', () => {
    document.body.innerHTML = `
      <fieldset>
        <label><input type="radio" name="resume" checked>Use your Indeed Resume</label>
        <label><input type="radio" name="resume">Apply without a resume</label>
      </fieldset>`

    expect(hasSelectedResumeOption(document)).toBe(true)
    expect(hasSelectedNoResumeOption(document)).toBe(false)
    expect(isIndeedResumeSelectionStep(document)).toBe(true)
  })

  it('distinguishes an explicit no-resume choice and finds the Indeed resume option', () => {
    document.body.innerHTML = `
      <fieldset>
        <label><input type="radio" name="resume">Use your Indeed Resume</label>
        <label><input type="radio" name="resume" checked>Apply without a resume</label>
      </fieldset>`

    expect(hasSelectedResumeOption(document)).toBe(false)
    expect(hasSelectedNoResumeOption(document)).toBe(true)
    expect(findIndeedResumeOption(document)).not.toBeNull()
  })

  it('recognizes the exact resume-selection interface while preserving an existing resume', () => {
    document.body.innerHTML = `
      <main>
        <h1>Add a resume</h1>
        <label><input type="radio" name="resume">Use your Indeed Resume</label>
        <article data-testid="resume-option">
          <strong>Existing resume</strong>
          <span>Abrar_Ahmed_Resume_Full_Stack_Engineer.pdf</span>
        </article>
        <label><input type="radio" name="resume">Apply without a resume</label>
      </main>
      <footer>This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.</footer>`

    expect(isIndeedResumeSelectionStep(document)).toBe(true)
    expect(findIndeedResumeOption(document)?.textContent).toContain('Use your Indeed Resume')
  })
})
