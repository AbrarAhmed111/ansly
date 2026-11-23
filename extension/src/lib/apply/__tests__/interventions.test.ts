import { beforeEach, describe, expect, it } from 'vitest'
import { detectCaptcha } from '../interventions'

function setRect(element: HTMLElement, width: number, height: number) {
  const rect = new DOMRect(0, 0, width, height)
  Object.defineProperty(element, 'getBoundingClientRect', { configurable: true, value: () => rect })
}

function visibleChallengeFrame(title = 'CAPTCHA challenge'): HTMLIFrameElement {
  const frame = document.createElement('iframe')
  frame.title = title
  document.body.append(frame)
  setRect(frame, 300, 400)
  return frame
}

function mockFrameSource(frame: HTMLIFrameElement, source: string) {
  const getAttribute = frame.getAttribute.bind(frame)
  Object.defineProperty(frame, 'getAttribute', {
    configurable: true,
    value: (name: string) => (name.toLowerCase() === 'src' ? source : getAttribute(name)),
  })
}

describe('detectCaptcha', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('continues past the standard reCAPTCHA privacy disclosure', () => {
    document.body.innerHTML =
      '<footer>This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.</footer>'
    expect(detectCaptcha(document)).toBeNull()
  })

  it('ignores hidden challenge frames, scripts, and verification inputs', () => {
    document.body.innerHTML = `
      <iframe title="CAPTCHA challenge" style="display:none"></iframe>
      <input type="hidden" name="g-recaptcha-response" value="">
      <script>window.captchaProvider = "recaptcha";</script>`
    expect(detectCaptcha(document)).toBeNull()
  })

  it('ignores an invisible reCAPTCHA badge without an active challenge', () => {
    const badge = document.createElement('div')
    badge.className = 'grecaptcha-badge'
    const frame = document.createElement('iframe')
    frame.title = 'reCAPTCHA'
    mockFrameSource(frame, 'https://www.google.com/recaptcha/api2/anchor?size=invisible')
    badge.append(frame)
    document.body.append(badge)
    setRect(frame, 256, 60)
    expect(detectCaptcha(document)).toBeNull()
  })

  it('ignores a visible-sized anchor belonging to an invisible reCAPTCHA integration', () => {
    const frame = document.createElement('iframe')
    frame.title = 'reCAPTCHA'
    mockFrameSource(frame, 'https://www.google.com/recaptcha/api2/anchor?size=invisible')
    document.body.append(frame)
    setRect(frame, 304, 78)
    expect(detectCaptcha(document)).toBeNull()
  })

  it('pauses for a visible challenge iframe', () => {
    visibleChallengeFrame()
    expect(detectCaptcha(document)?.kind).toBe('captcha')
  })

  it('pauses for an interactive reCAPTCHA checkbox', () => {
    const frame = document.createElement('iframe')
    frame.title = 'reCAPTCHA'
    mockFrameSource(frame, 'https://www.google.com/recaptcha/api2/anchor?k=site-key')
    document.body.append(frame)
    setRect(frame, 304, 78)
    expect(detectCaptcha(document)?.kind).toBe('captcha')
  })

  it('pauses when a visible prompt and interactive checkbox appear during the application', () => {
    document.body.innerHTML = '<main>Application form</main>'
    expect(detectCaptcha(document)).toBeNull()

    document.body.insertAdjacentHTML(
      'beforeend',
      '<div class="captcha-widget"><label>I’m not a robot <input type="checkbox"></label></div>',
    )
    const container = document.querySelector<HTMLElement>('.captcha-widget')!
    const label = container.querySelector<HTMLElement>('label')!
    const checkbox = container.querySelector<HTMLElement>('input')!
    setRect(container, 300, 80)
    setRect(label, 280, 40)
    setRect(checkbox, 20, 20)
    expect(detectCaptcha(document)?.kind).toBe('captcha')
  })
})
