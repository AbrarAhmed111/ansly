import { isHidden } from '../detection/classify'
import { allRoots } from '../detection/scan'

export type InterventionKind =
  | 'captcha'
  | 'login'
  | 'two_factor'
  | 'unknown_required_field'
  | 'unsupported_upload'
  | 'session_expired'

export interface Intervention {
  kind: InterventionKind
  title: string
  detail: string
}

const CHALLENGE_PROMPT =
  /\b(?:i['’]m not a robot|verify (?:that )?you(?:'re| are) human|prove (?:that )?you(?:'re| are) human|complete (?:the )?(?:captcha|security check|challenge)|select all (?:the )?(?:images|squares)|click (?:on )?(?:all )?(?:the )?(?:images|squares)|solve (?:the )?(?:captcha|puzzle)|security challenge required)\b/i
const CHALLENGE_CONTAINERS =
  '[role="dialog"], [role="alertdialog"], [class*="captcha" i], [id*="captcha" i], ' +
  '[class*="challenge" i], [id*="challenge" i], [aria-label*="captcha" i], [aria-label*="challenge" i], label'
const INTERACTIVE_CHALLENGE_CONTROLS =
  'button, input[type="checkbox"], [role="button"], [role="checkbox"], canvas, [tabindex]:not([tabindex="-1"])'

function isRendered(element: HTMLElement): boolean {
  if (isHidden(element)) return false
  const view = element.ownerDocument.defaultView
  if (!view) return false
  for (
    let node: Element | null = element;
    node;
    node = node.parentElement ?? shadowHost(node)
  ) {
    const style = view.getComputedStyle(node)
    const opacity = style.opacity.trim()
    if (style.display === 'none' || style.visibility === 'hidden' || (opacity && Number(opacity) === 0)) return false
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function shadowHost(element: Element): Element | null {
  const root = element.getRootNode()
  return root instanceof ShadowRoot ? root.host : null
}

function hasVisibleChallengeFrame(doc: Document): boolean {
  return allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLIFrameElement>('iframe')].some((frame) => {
      if (!isRendered(frame)) return false
      const label = `${frame.title} ${frame.getAttribute('aria-label') ?? ''}`.toLowerCase()
      if (/\b(challenge|checkbox|select images|select squares)\b/.test(label)) return true

      const source = frame.getAttribute('src') ?? ''
      const rect = frame.getBoundingClientRect()
      if (/challenges\.cloudflare\.com/i.test(source) && rect.width >= 240 && rect.height >= 80) return true
      if (!/^recaptcha$/i.test(frame.title.trim()) || !/\/recaptcha\/(?:enterprise\/)?api2\/anchor/i.test(source)) {
        return false
      }
      if (
        /[?&]size=invisible(?:&|$)/i.test(source) ||
        frame.closest('.grecaptcha-badge, [class*="grecaptcha-badge" i], [data-size="invisible"]')
      ) return false
      return (rect.width >= 280 && rect.height >= 70) || (rect.width >= 160 && rect.height >= 120)
    }),
  )
}

function hasVisibleChallengePrompt(doc: Document): boolean {
  return allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLElement>(CHALLENGE_CONTAINERS)].some((container) => {
      if (!isRendered(container)) return false
      const text = container.innerText ?? container.textContent ?? ''
      if (!CHALLENGE_PROMPT.test(text)) return false
      if (container.matches(INTERACTIVE_CHALLENGE_CONTROLS)) return true
      return [...container.querySelectorAll<HTMLElement>(INTERACTIVE_CHALLENGE_CONTROLS)].some(isRendered)
    }),
  )
}

export function detectCaptcha(doc: Document): Intervention | null {
  if (hasVisibleChallengeFrame(doc) || hasVisibleChallengePrompt(doc)) {
    return {
      kind: 'captcha',
      title: 'Complete CAPTCHA verification',
      detail: 'Ansly paused before any further interaction. Complete the challenge manually, then press Resume.',
    }
  }
  return null
}

/** Response tokens the reCAPTCHA, hCaptcha and Turnstile widgets write once the user completes them. */
const CAPTCHA_TOKENS =
  '[name="g-recaptcha-response"], [name="h-captcha-response"], [name="cf-turnstile-response"]'
const CAPTCHA_MARKER = /captcha|recaptcha|hcaptcha|turnstile/i
const FORM_FIELDS =
  'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), textarea, select'

/** The user completed a CAPTCHA widget on the page (its response token is filled in). */
export function captchaSolved(doc: Document): boolean {
  return allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(CAPTCHA_TOKENS)].some(
      (field) => field.value.trim().length > 0,
    ),
  )
}

/** A visible CAPTCHA the user has not completed yet: the application must not be submitted. */
export function captchaBlocksSubmit(doc: Document): boolean {
  return detectCaptcha(doc) !== null && !captchaSolved(doc)
}

function isCaptchaField(field: HTMLElement): boolean {
  for (let node: Element | null = field; node; node = node.parentElement) {
    const attrs = `${node.id} ${node.getAttribute('class') ?? ''} ${node.getAttribute('name') ?? ''}`
    if (CAPTCHA_MARKER.test(attrs)) return true
  }
  return false
}

/**
 * A CAPTCHA that guards the whole page (a challenge screen with no application form to fill): Ansly can do
 * nothing until the user completes it. A CAPTCHA inside an application form is not a gate: Ansly fills the
 * form and only holds the submit.
 */
export function detectCaptchaGate(doc: Document): Intervention | null {
  const captcha = detectCaptcha(doc)
  if (!captcha || captchaSolved(doc)) return null
  const hasForm = allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLElement>(FORM_FIELDS)].some((field) => !isCaptchaField(field) && isRendered(field)),
  )
  return hasForm ? null : captcha
}

export function detectLoginOrSession(doc: Document): Intervention | null {
  const text = `${doc.title} ${doc.body?.innerText ?? ''}`.toLowerCase()
  if (/\b(two[- ]factor|2fa|verification code|enter the code)\b/.test(text)) {
    return {
      kind: 'two_factor',
      title: 'Verification required',
      detail: 'Complete the login or two-factor verification in the browser, then press Resume.',
    }
  }
  if (/\b(sign in|log in|login|required to continue)\b/.test(text) && !/\b(job|application|employee)\b/.test(text)) {
    return {
      kind: 'login',
      title: 'Sign in required',
      detail: 'Ansly cannot continue until the application session is valid. Sign in, then press Resume.',
    }
  }
  return null
}

export function fingerprintPage(doc: Document): string {
  const text = `${doc.title}|${doc.body?.innerText ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 4000)
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${(hash >>> 0).toString(16)}:${text.length}`
}
