/**
 * Executes the Apply Agent's actions on the live page.
 *
 * Interactions go through the page's own event handlers (pointer/mouse events
 * and click for buttons, the native value setter + input/change for fields), so
 * React/Vue/Angular forms see real edits. Each action reports what happened so
 * the agent can correct itself on the next step. Final submission, navigation,
 * questions for the user and completion are returned to the runner, which owns
 * those decisions.
 */

import type { AgentAction, AgentOutcome } from '@ansly/types'
import { isHidden } from '../detection/classify'
import { cleanText, optionLabel } from '../detection/question'
import { allRoots } from '../detection/scan'
import { fillChoice, fillField, readFieldValue } from '../fill'

/** Labels of a control that sends the application ("Submit your application", "Send application"). */
const FINAL_SUBMIT = /\b(?:submit|send)\s+(?:your\s+|my\s+|the\s+)?application\b/i

export type StepOutcome =
  | { kind: 'continue' }
  | { kind: 'ask_user'; question: string }
  | { kind: 'done'; outcome: AgentOutcome; detail: string }
  | { kind: 'navigate'; url: string }
  | { kind: 'submit'; element: HTMLElement; label: string }

export interface ExecuteContext {
  elements: HTMLElement[]
  /** Attaches the matched resume to a file input; returns a short result for the agent. */
  uploadResume: (input: HTMLInputElement) => Promise<string>
  sleep?: (ms: number) => Promise<void>
  /** Stops between actions when the user pauses or stops the run. */
  cancelled?: () => boolean
}

export interface ExecuteResult {
  results: string[]
  outcome: StepOutcome
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const norm = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const clip = (text: string, limit = 60) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text)

export function elementLabel(el: HTMLElement): string {
  return clip(cleanText(
    el.getAttribute('aria-label') ||
      (el instanceof HTMLInputElement && ['button', 'submit'].includes(el.type) ? el.value : '') ||
      el.innerText ||
      el.textContent ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      el.tagName.toLowerCase(),
  ))
}

/** A click the page can't tell from a person's: pointer + mouse events, focus, then click(). */
export function realClick(el: HTMLElement): void {
  try {
    el.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  } catch {
    // Older engines: no options object.
  }
  const view = el.ownerDocument.defaultView ?? window
  const rect = el.getBoundingClientRect()
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    button: 0,
    view,
  }
  const Pointer = (view as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent
  if (Pointer) el.dispatchEvent(new Pointer('pointerdown', { ...init, pointerType: 'mouse', isPrimary: true }))
  el.dispatchEvent(new view.MouseEvent('mousedown', init))
  if (typeof el.focus === 'function') el.focus({ preventScroll: true })
  if (Pointer) el.dispatchEvent(new Pointer('pointerup', { ...init, pointerType: 'mouse', isPrimary: true }))
  el.dispatchEvent(new view.MouseEvent('mouseup', init))
  el.click()
}

const isToggle = (el: HTMLElement) =>
  (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) ||
  ['radio', 'checkbox', 'switch'].includes(el.getAttribute('role') ?? '')

const isChecked = (el: HTMLElement) =>
  el instanceof HTMLInputElement ? el.checked : el.getAttribute('aria-checked') === 'true'

/** The control a label/wrapper stands for, when the agent picked the visible wrapper. */
function toggleIn(el: HTMLElement): HTMLElement | null {
  if (isToggle(el)) return el
  if (el instanceof HTMLLabelElement && el.control instanceof HTMLElement && isToggle(el.control)) return el.control
  return el.querySelector<HTMLElement>('input[type=radio], input[type=checkbox], [role=radio], [role=checkbox], [role=switch]')
}

async function setToggle(el: HTMLElement, checked: boolean, sleep: (ms: number) => Promise<void>): Promise<string> {
  const control = toggleIn(el)
  if (!control) {
    realClick(el)
    return 'clicked (no checkbox state to verify)'
  }
  if (isChecked(control) === checked) return checked ? 'already checked' : 'already unchecked'
  // Styled inputs hide the native control: click what the user sees.
  const label = control instanceof HTMLInputElement ? (control.labels?.[0] ?? control.closest('label')) : null
  realClick(label && !isHidden(label) && isHidden(control) ? label : control)
  await sleep(60)
  if (isChecked(control) !== checked && control instanceof HTMLInputElement) {
    control.checked = checked
    control.dispatchEvent(new Event('input', { bubbles: true }))
    control.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return isChecked(control) === checked ? (checked ? 'checked ✓' : 'unchecked ✓') : 'state did not change ✗'
}

/** Visible options of an open dropdown anywhere on the page (menus are often portaled to <body>). */
function visibleOptions(doc: Document): HTMLElement[] {
  return allRoots(doc).flatMap((root) => [
    ...root.querySelectorAll<HTMLElement>('[role=option], [role=menuitem], [role=menuitemradio], [role=listbox] li, [class*="option" i]:not(select *)'),
  ]).filter((el) => !isHidden(el) && cleanText(el.textContent).length > 0)
}

function bestMatch<T>(items: T[], label: (item: T) => string, wanted: string): T | undefined {
  const key = norm(wanted)
  if (!key) return undefined
  return (
    items.find((item) => norm(label(item)) === key) ??
    items.find((item) => norm(label(item)).startsWith(key)) ??
    items.find((item) => key.startsWith(norm(label(item))) && norm(label(item)).length > 1) ??
    items.find((item) => norm(label(item)).includes(key))
  )
}

async function chooseOption(el: HTMLElement, value: string, sleep: (ms: number) => Promise<void>): Promise<string> {
  if (el instanceof HTMLSelectElement) {
    const ok = await fillChoice([el], value)
    return ok ? `selected "${clip(cleanText(el.selectedOptions[0]?.textContent ?? value))}" ✓` : `no option matching "${clip(value)}" ✗`
  }
  // A radio/checkbox picked by its group: choose the sibling whose label matches.
  const toggle = toggleIn(el)
  if (toggle && toggle instanceof HTMLInputElement && toggle.name) {
    const root = toggle.getRootNode() as Document | ShadowRoot
    const group = [...root.querySelectorAll<HTMLInputElement>(`input[name="${toggle.name.replace(/["\\]/g, '\\$&')}"]`)]
    const match = bestMatch(group, (input) => optionLabel(input), value)
    if (match) return `option "${clip(optionLabel(match))}" ${await setToggle(match, true, sleep)}`
  }
  if (el.getAttribute('role') === 'combobox') {
    const ok = await fillChoice([el], value).catch(() => false)
    if (ok) return `chose "${clip(value)}" ✓`
  }
  // Custom dropdown: open it, then click the matching option.
  realClick(el)
  await sleep(350)
  let option = bestMatch(visibleOptions(el.ownerDocument), (o) => cleanText(o.textContent), value)
  if (!option && el instanceof HTMLInputElement) {
    fillField(el, value)
    await sleep(600)
    option = bestMatch(visibleOptions(el.ownerDocument), (o) => cleanText(o.textContent), value)
  }
  if (option) {
    realClick(option)
    await sleep(150)
    return `chose "${clip(cleanText(option.textContent))}" ✓`
  }
  return `opened the dropdown but no option matched "${clip(value)}" ✗ (pick from the visible options next step)`
}

async function fill(el: HTMLElement, value: string, sleep: (ms: number) => Promise<void>): Promise<string> {
  if (el instanceof HTMLSelectElement) return chooseOption(el, value, sleep)
  if (isToggle(el)) return setToggle(el, /^(y|yes|true|1|on|checked)$/i.test(value.trim()), sleep)
  if (el.getAttribute('role') === 'combobox' && !(el instanceof HTMLInputElement)) return chooseOption(el, value, sleep)
  if (el instanceof HTMLInputElement && el.type === 'file') return 'file inputs take upload_resume, not fill ✗'
  if (el instanceof HTMLInputElement && el.type === 'password') return 'Ansly never types passwords; ask the user ✗'
  const target = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable
    ? el
    : el.querySelector<HTMLElement>('input, textarea, [contenteditable]:not([contenteditable="false"])') ?? el
  try {
    target.scrollIntoView?.({ block: 'center' })
  } catch {
    // Not supported: fill anyway.
  }
  const result = fillField(target, value)
  target.dataset.anslyTouched = '1'
  // Typeaheads (location, school...) open suggestions: the agent picks one on the next step.
  const typeahead = target.getAttribute('role') === 'combobox' || Boolean(target.getAttribute('aria-autocomplete'))
  if (!typeahead) target.dispatchEvent(new FocusEvent('blur', { bubbles: false }))
  if (!typeahead) target.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await sleep(typeahead ? 450 : 40)
  const now = readFieldValue(target).replace(/\s+/g, ' ').trim()
  if (result.ok) return typeahead ? 'typed ✓ (choose the matching suggestion if a list opened)' : 'filled ✓'
  return now ? `field now shows "${clip(now)}" (expected "${clip(value)}") ✗` : 'value did not stick ✗'
}

function fileInputFor(el: HTMLElement): HTMLInputElement | null {
  if (el instanceof HTMLInputElement && el.type === 'file') return el
  const inside = el.querySelector<HTMLInputElement>('input[type=file]')
  if (inside) return inside
  for (let node: HTMLElement | null = el.parentElement, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
    const near = node.querySelector<HTMLInputElement>('input[type=file]')
    if (near) return near
  }
  return null
}

export function describeAction(action: AgentAction, elements: HTMLElement[]): string {
  const el = action.index != null ? elements[action.index] : undefined
  const target = el ? ` [${action.index}] "${elementLabel(el)}"` : action.index != null ? ` [${action.index}]` : ''
  switch (action.type) {
    case 'fill':
    case 'select':
      return `${action.type}${target} = "${clip(action.value ?? '', 80)}"`
    case 'check':
      return `check${target} ${action.checked === false ? 'off' : 'on'}`
    case 'navigate':
      return `navigate ${clip(action.url ?? '', 120)}`
    case 'ask_user':
      return `ask_user "${clip(action.question ?? action.reason, 120)}"`
    case 'done':
      return `done ${action.outcome ?? ''}`
    case 'scroll':
      return `scroll ${action.direction ?? 'down'}`
    case 'wait':
      return `wait ${action.seconds ?? 1}s`
    default:
      return `${action.type}${target}`
  }
}

export async function executeActions(actions: AgentAction[], ctx: ExecuteContext): Promise<ExecuteResult> {
  const sleep = ctx.sleep ?? defaultSleep
  const results: string[] = []
  for (const action of actions) {
    if (ctx.cancelled?.()) {
      results.push('stopped by the user')
      break
    }
    switch (action.type) {
      case 'ask_user':
        return { results, outcome: { kind: 'ask_user', question: action.question || action.reason } }
      case 'done':
        return { results, outcome: { kind: 'done', outcome: action.outcome ?? 'submitted', detail: action.reason } }
      case 'navigate':
        return { results, outcome: { kind: 'navigate', url: action.url ?? '' } }
      case 'scroll': {
        const view = document.defaultView ?? window
        view.scrollBy?.({ top: (action.direction === 'up' ? -1 : 1) * view.innerHeight * 0.8, behavior: 'instant' as ScrollBehavior })
        results.push('scrolled')
        await sleep(250)
        continue
      }
      case 'wait':
        await sleep(Math.max(500, Math.min(8000, (action.seconds ?? 1.5) * 1000)))
        results.push('waited')
        continue
      default:
        break
    }

    const el = action.index != null ? ctx.elements[action.index] : undefined
    if (!el) {
      results.push(`${action.type} [${action.index}]: no such element ✗`)
      continue
    }
    if (!el.isConnected) {
      // The page re-rendered: later indexes may point elsewhere. Look again next step.
      results.push(`${action.type} [${action.index}]: element no longer on the page (page changed) ✗`)
      break
    }
    const disabled = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true'

    try {
      switch (action.type) {
        case 'click': {
          if (disabled) {
            results.push(`click [${action.index}]: control is disabled ✗ (a required field is probably missing)`)
            break
          }
          // The final submit always goes through the runner (approval, cover letter check), even when the
          // planner sends it as a plain click.
          if (FINAL_SUBMIT.test(elementLabel(el))) {
            return { results, outcome: { kind: 'submit', element: el, label: elementLabel(el) } }
          }
          realClick(el)
          results.push(`clicked [${action.index}] "${elementLabel(el)}" ✓`)
          await sleep(120)
          break
        }
        case 'fill':
          results.push(`fill [${action.index}]: ${await fill(el, action.value ?? '', sleep)}`)
          break
        case 'select':
          results.push(`select [${action.index}]: ${await chooseOption(el, action.value ?? '', sleep)}`)
          break
        case 'check':
          results.push(`check [${action.index}]: ${await setToggle(el, action.checked !== false, sleep)}`)
          break
        case 'upload_resume': {
          const input = fileInputFor(el)
          results.push(`upload_resume [${action.index}]: ${input ? await ctx.uploadResume(input) : 'no file input found near this element ✗'}`)
          break
        }
        case 'submit': {
          if (disabled) {
            results.push(`submit [${action.index}]: the submit control is disabled ✗ (fix missing/invalid fields)`)
            return { results, outcome: { kind: 'continue' } }
          }
          return { results, outcome: { kind: 'submit', element: el, label: elementLabel(el) } }
        }
        default:
          results.push(`${action.type}: unsupported ✗`)
      }
    } catch (error) {
      results.push(`${action.type} [${action.index}]: failed (${error instanceof Error ? error.message : String(error)}) ✗`)
    }
    await sleep(70)
  }
  return { results, outcome: { kind: 'continue' } }
}

/** Resolves once the page stops changing (or after `maxMs`), so the next snapshot sees the new state. */
export function waitForSettle(doc: Document, quietMs = 600, maxMs = 5000): Promise<void> {
  const view = doc.defaultView
  if (!view || !doc.documentElement) return Promise.resolve()
  return new Promise((resolve) => {
    let quiet = view.setTimeout(finish, quietMs)
    const hard = view.setTimeout(finish, maxMs)
    const observer = new view.MutationObserver(() => {
      view.clearTimeout(quiet)
      quiet = view.setTimeout(finish, quietMs)
    })
    observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, characterData: true })
    function finish() {
      observer.disconnect()
      view!.clearTimeout(quiet)
      view!.clearTimeout(hard)
      resolve()
    }
  })
}
