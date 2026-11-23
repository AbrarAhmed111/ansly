import { beforeEach, describe, expect, it } from 'vitest'
import {
  clickAndWaitForIndeedStep,
  clickIndeedApplyAction,
  findIndeedApplyAction,
  findIndeedNextAction,
  type IndeedJobIdentity,
} from '../navigation'

const INDEED_URL = 'https://pk.indeed.com/?vjk=job-1'
const JOB: IndeedJobIdentity = {
  id: 'job-1',
  title: 'Software Engineer',
  company: 'Example Co',
  url: 'https://pk.indeed.com/viewjob?jk=job-1',
}

describe('Indeed step navigation', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('finds a clearly labeled non-submit action', () => {
    document.body.innerHTML = '<button>Save &amp; Continue</button>'

    expect(findIndeedNextAction(document)?.textContent).toBe('Save & Continue')
  })

  it('accepts the initial Apply action outside the application form', () => {
    document.body.innerHTML = '<button>Apply now</button>'

    expect(findIndeedNextAction(document)?.textContent).toBe('Apply now')
  })

  it('does not click another Apply action after the application has started', () => {
    document.body.innerHTML = '<button>Apply now</button>'

    expect(findIndeedNextAction(document, false)).toBeNull()
  })

  it('finds step controls inside open shadow roots', () => {
    const host = document.createElement('indeed-step')
    const shadow = host.attachShadow({ mode: 'open' })
    const button = document.createElement('button')
    button.textContent = 'Continue'
    shadow.append(button)
    document.body.append(host)

    expect(findIndeedNextAction(document)).toBe(button)
  })

  it('does not click final-submit controls', () => {
    document.body.innerHTML = '<form><button type="submit">Submit application</button></form>'

    expect(findIndeedNextAction(document)).toBeNull()
  })

  it('does not mistake an Apply control in the application dialog for navigation', () => {
    document.body.innerHTML = '<div role="dialog"><button>Apply now</button></div>'

    expect(findIndeedNextAction(document)).toBeNull()
  })

  it('rejects ambiguous actions rather than choosing an arbitrary button', () => {
    document.body.innerHTML = '<button>Continue</button><button>Next</button>'

    expect(findIndeedNextAction(document)).toBeNull()
  })

  it('prefers one action inside an application dialog', () => {
    document.body.innerHTML = '<button>Apply now</button><div role="dialog"><button>Continue</button></div>'

    expect(findIndeedNextAction(document)?.textContent).toBe('Continue')
  })

  it('waits for the page to change after clicking a step action', async () => {
    document.body.innerHTML = '<button>Continue</button><main>Step one</main>'
    const button = findIndeedNextAction(document)!
    button.click = () => {
      document.querySelector('main')!.textContent = 'Step two'
    }

    await expect(clickAndWaitForIndeedStep(button, document)).resolves.toBe(true)
  })

  it('targets the selected job application control, never Indeed search controls', () => {
    document.body.innerHTML = `
      <form role="search">
        <input aria-label="Job title search" value="engineer">
        <input aria-label="Location" value="Karachi">
        <button>Find jobs</button>
      </form>
      <section id="jobsearch-ViewJobLayout">
        <h1 data-testid="jobsearch-JobInfoHeader-title">Software Engineer - job post</h1>
        <div data-testid="inlineHeader-companyName">Example Co</div>
        <div id="jobDescriptionText">Build reliable software.</div>
        <button id="indeedApplyButton">Apply with Indeed</button>
      </section>`

    const result = findIndeedApplyAction(document, JOB, INDEED_URL)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.element.id).toBe('indeedApplyButton')
    expect((document.querySelector('[aria-label="Location"]') as HTMLInputElement).value).toBe('Karachi')
    expect((document.querySelector('[aria-label="Job title search"]') as HTMLInputElement).value).toBe('engineer')
  })

  it('does not trust a stale Indeed URL after a different job is selected', () => {
    document.body.innerHTML = `
      <section id="jobsearch-ViewJobLayout">
        <h1 data-testid="jobsearch-JobInfoHeader-title">Software Engineer</h1>
        <div data-testid="inlineHeader-companyName">Example Co</div>
        <article data-jk="other-job"><button>Apply now</button></article>
        <button>Apply now</button>
      </section>`

    const result = findIndeedApplyAction(document, JOB, 'https://pk.indeed.com/?vjk=other-job')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.diagnostic.reason).toContain('no longer identifies the selected job')
  })

  it('uses the detail panel for the preserved job when multiple job cards exist', () => {
    document.body.innerHTML = `
      <article data-jk="other-job">
        <h2>Designer</h2><button>Apply now</button>
      </article>
      <section id="jobsearch-ViewJobLayout">
        <h1 data-testid="jobsearch-JobInfoHeader-title">Software Engineer</h1>
        <div data-testid="inlineHeader-companyName">Example Co</div>
        <button>Apply now</button>
      </section>`

    const result = findIndeedApplyAction(document, JOB, INDEED_URL)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.element.closest('#jobsearch-ViewJobLayout')).not.toBeNull()
  })

  it('recognizes custom accessible application controls in the selected detail panel', () => {
    document.body.innerHTML = `
      <section id="jobsearch-ViewJobLayout">
        <h1 data-testid="jobsearch-JobInfoHeader-title">Software Engineer</h1>
        <div data-testid="inlineHeader-companyName">Example Co</div>
        <div role="button" aria-label="Continue applying"><span>Continue</span></div>
      </section>`

    const result = findIndeedApplyAction(document, JOB, INDEED_URL)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.element.getAttribute('aria-label')).toBe('Continue applying')
  })

  it('rejects missing, disabled, and ambiguous application actions instead of guessing', () => {
    document.body.innerHTML = `
      <button>Apply now</button>
      <section id="jobsearch-ViewJobLayout">
        <h1 data-testid="jobsearch-JobInfoHeader-title">Software Engineer</h1>
        <div data-testid="inlineHeader-companyName">Example Co</div>
        <button disabled>Apply with Indeed</button>
      </section>`
    const disabled = findIndeedApplyAction(document, JOB, INDEED_URL)
    expect(disabled.ok).toBe(false)
    if (!disabled.ok) expect(disabled.diagnostic.reason).toContain('hidden or disabled')

    document.querySelector<HTMLButtonElement>('#jobsearch-ViewJobLayout button')!.disabled = false
    document.querySelector('#jobsearch-ViewJobLayout')!.innerHTML += '<button>Continue applying</button>'
    const ambiguous = findIndeedApplyAction(document, JOB, INDEED_URL)
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) expect(ambiguous.diagnostic.reason).toContain('refusing to guess')
  })

  it('reacquires the control and verifies the application surface after clicking', async () => {
    document.body.innerHTML = `
      <section id="jobsearch-ViewJobLayout">
        <h1 data-testid="jobsearch-JobInfoHeader-title">Software Engineer</h1>
        <div data-testid="inlineHeader-companyName">Example Co</div>
        <div id="jobDescriptionText">Build reliable software.</div>
        <button id="indeedApplyButton" aria-label="Apply now">Apply</button>
      </section>`
    const oldButton = document.querySelector('button')!
    const freshButton = oldButton.cloneNode(true) as HTMLButtonElement
    oldButton.replaceWith(freshButton)
    freshButton.addEventListener('click', () => {
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div role="dialog" aria-label="Job application"><form><input aria-label="Resume"></form></div>',
      )
    })

    const result = await clickIndeedApplyAction(document, JOB, INDEED_URL, 500)
    expect(result).toMatchObject({ clicked: true, transitioned: true })
    expect(oldButton.isConnected).toBe(false)
  })

  it('does not click a global application-looking control without a matching job panel', () => {
    document.body.innerHTML = '<button>Apply now</button><input aria-label="Location" value="Karachi">'
    const result = findIndeedApplyAction(document, JOB, INDEED_URL)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.diagnostic.reason).toContain('detail panel could not be verified')
  })
})
