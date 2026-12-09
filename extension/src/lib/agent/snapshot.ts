/**
 * Page snapshot for the Apply Agent.
 *
 * Turns the live page into a compact, indexed list of the visible interactive
 * elements (buttons, links, fields, options...) with their accessible name,
 * state, and the region they sit in (job details, search bar, dialog...), plus
 * the headings and messages that say what step this is. The agent reasons over
 * this text and answers with actions on the indexes; `elements[i]` is the live
 * element behind index i.
 *
 * Covers open shadow roots and same-origin iframes. Never includes password
 * values or Ansly's own UI.
 */

import { isHidden } from '../detection/classify'
import { cleanText, extractGroupQuestion, extractQuestion, optionLabel } from '../detection/question'
import { allRoots } from '../detection/scan'

export interface PageSnapshot {
  text: string
  elements: HTMLElement[]
  url: string
  title: string
  fingerprint: string
}

export interface SnapshotOptions {
  /** Elements to leave out (Ansly's own UI). */
  ignore?: (el: Element) => boolean
  /** Elements Ansly verified deterministically (e.g. the selected Indeed job's Apply button). */
  starred?: HTMLElement[]
  maxElements?: number
}

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type=hidden])', 'textarea', 'select', 'summary',
  '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=combobox]',
  '[role=group]',
  '[role=option]', '[role=menuitem]', '[role=menuitemradio]', '[role=tab]', '[role=textbox]',
  '[contenteditable]:not([contenteditable="false"])', 'button[aria-pressed]', 'button', '[tabindex]:not([tabindex="-1"])[onclick]',
].join(', ')
const CONTEXT_TEXT = 'h1, h2, h3, legend, [role=heading], [role=alert], [aria-live=assertive], [aria-live=polite], [class*="error" i]:not(input):not(select):not(textarea), [class*="alert" i]'
const CLICKABLE_CONTAINER = 'a[href], button, [role=button], [role=link], [role=option], [role=menuitem], [role=tab]'
const MAX_ELEMENTS = 320
const MAX_NAME = 110
const MAX_OPTIONS = 40

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text)
const quote = (text: string) => `"${text.replace(/"/g, "'")}"`
/** Limit for URLs the agent may navigate to; the backend requires them verbatim in the snapshot (max 4000). */
const MAX_URL_CHARS = 2000

function hasLayout(doc: Document): boolean {
  const rect = doc.documentElement.getBoundingClientRect()
  return rect.width > 0 || rect.height > 0
}

function visible(el: HTMLElement, layout: boolean): boolean {
  if (isHidden(el)) return false
  if (!layout) return true
  const rect = el.getBoundingClientRect()
  if (rect.width > 0 && rect.height > 0) return true
  // Styled radios/checkboxes hide the native input (0x0, opacity 0); its label is what people click.
  if (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox' || el.type === 'file')) {
    const label = el.labels?.[0] ?? el.closest('label')
    return Boolean(label && !isHidden(label as HTMLElement))
  }
  return false
}

/** Where an element sits, so the agent can tell the job's Apply button from the site's search bar. */
export function regionOf(el: HTMLElement): string {
  const within = (selector: string) => Boolean(el.closest(selector))
  if (within('dialog[open], [role=dialog], [role=alertdialog], [aria-modal="true"]')) return 'dialog'
  if (
    (el instanceof HTMLInputElement && el.type === 'search') ||
    within('[role=search], form[role=search], form[action*="search" i], #jobsearch-SearchBox, [data-testid*="searchbar" i], [class*="search-box" i], [class*="searchbox" i], [id*="search-box" i], [class*="SearchBar" i], [id*="searchbar" i]')
  ) return 'search'
  if (within('#jobsearch-ViewJobLayout, .jobsearch-RightPane, #jobsearch-ViewjobPaneWrapper, [data-testid*="jobsearch-ViewJob" i], [class*="jobs-details" i], [class*="job-details" i], [class*="jobDetails" i], [data-testid*="job-details" i], [class*="job-view-layout" i], [class*="jobs-unified-top-card" i]')) return 'job-details'
  if (within('#mosaic-jobResults, #mosaic-provider-jobcards, .jobsearch-LeftPane, [class*="jobs-search-results" i], [class*="job-list" i], [class*="jobList" i], [data-testid*="job-list" i]')) return 'job-list'
  if (within('nav, [role=navigation]')) return 'nav'
  if (within('header, [role=banner]')) return 'header'
  if (within('footer, [role=contentinfo]')) return 'footer'
  if (within('form')) return 'form'
  if (within('aside, [role=complementary]')) return 'sidebar'
  if (within('main, [role=main], article')) return 'main'
  return 'page'
}

function buttonName(el: HTMLElement): string {
  const labelledBy = el.getAttribute('aria-labelledby')
  const root = el.getRootNode() as Document | ShadowRoot
  const fromIds = labelledBy
    ? labelledBy.split(/\s+/).map((id) => root.getElementById?.(id)?.textContent ?? '').join(' ')
    : ''
  const text = cleanText(
    el.getAttribute('aria-label') ||
      fromIds ||
      (el instanceof HTMLInputElement ? el.value : '') ||
      el.innerText ||
      el.textContent ||
      el.getAttribute('title') ||
      el.querySelector('img[alt]')?.getAttribute('alt') ||
      '',
  )
  return clip(text, MAX_NAME)
}

function fieldName(el: HTMLElement): string {
  try {
    return clip(extractQuestion(el).text, MAX_NAME)
  } catch {
    return clip(cleanText(el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? el.getAttribute('name')), MAX_NAME)
  }
}

function invalidMessage(el: HTMLElement): string | null {
  const invalid = el.getAttribute('aria-invalid') === 'true' ||
    ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) &&
      el.matches(':invalid') && el.dataset.anslyTouched === '1')
  if (!invalid) return null
  const root = el.getRootNode() as Document | ShadowRoot
  const described = (el.getAttribute('aria-describedby') ?? el.getAttribute('aria-errormessage') ?? '')
    .split(/\s+/).filter(Boolean)
    .map((id) => root.getElementById?.(id)?.textContent ?? '').join(' ')
  return clip(cleanText(described) || 'invalid', 120)
}

function kindOf(el: HTMLElement): string {
  const role = el.getAttribute('role')
  if (el instanceof HTMLInputElement) return `input[${el.type || 'text'}]`
  if (el instanceof HTMLTextAreaElement) return 'textarea'
  if (el instanceof HTMLSelectElement) return 'select'
  if (el instanceof HTMLAnchorElement) return role && role !== 'link' ? role : 'a'
  if (el instanceof HTMLButtonElement) return role && role !== 'button' ? role : 'button'
  if (role) return role
  if (el.isContentEditable) return 'textbox'
  return el.tagName.toLowerCase()
}

const isField = (el: HTMLElement) =>
  el instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image'].includes(el.type) ||
  el instanceof HTMLTextAreaElement ||
  el instanceof HTMLSelectElement ||
  el.isContentEditable ||
  ['textbox', 'combobox', 'checkbox', 'radio', 'switch'].includes(el.getAttribute('role') ?? '')

const isToggleControl = (el: HTMLElement) =>
  (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) ||
  ['radio', 'checkbox', 'switch'].includes(el.getAttribute('role') ?? '') ||
  el instanceof HTMLButtonElement && el.hasAttribute('aria-pressed')

/** The name a person sees for a control: a field's question, an option's label, a button's text. */
export function controlName(el: HTMLElement): string {
  if (isToggleControl(el)) return clip(optionLabel(el), MAX_NAME) || fieldName(el)
  return isField(el) ? fieldName(el) : buttonName(el)
}

/** The question a radio/checkbox option answers ("Are you authorized to work?"), if the page shows one. */
export function groupQuestion(el: HTMLElement): string {
  try {
    return clip(extractGroupQuestion(el, [el]).text, MAX_NAME)
  } catch {
    return ''
  }
}

/** What the snapshot shows about the form: fields, required ones still empty, and validation errors. */
export function formSummary(text: string): { fields: number; emptyRequired: number; errors: number } {
  let fields = 0
  let emptyRequired = 0
  let errors = 0
  for (const line of text.split('\n')) {
    if (!/^\[\d+\]/.test(line)) continue
    const field = /^\[\d+\] (?:input|textarea|select|textbox|combobox)/.test(line)
    if (field && !/^\[\d+\] input\[(?:radio|checkbox|file|hidden)\]/.test(line)) {
      fields++
      if (/ required\b/.test(line) && / value=""/.test(line)) emptyRequired++
    }
    if (/ invalid="/.test(line)) errors++
  }
  return { fields, emptyRequired, errors }
}

function describe(el: HTMLElement, starred: boolean): string {
  const kind = kindOf(el)
  const parts: string[] = [kind]
  const role = el.getAttribute('role')
  const pressedOptions = el.matches('[role=group], [role=radiogroup], fieldset')
    ? [...el.querySelectorAll<HTMLElement>('button[aria-pressed]')]
    : []
  const localButtons = el.matches('div, section')
    ? [...el.children].filter((child): child is HTMLButtonElement => child instanceof HTMLButtonElement)
    : []
  const plainYesNo = localButtons.filter((button) => /^(yes|no)$/i.test(optionLabel(button)))
  const choiceButtons = pressedOptions.length ? pressedOptions : plainYesNo.length === 2 ? plainYesNo : []
  if (choiceButtons.length) {
    const question = extractGroupQuestion(el, choiceButtons).text
    parts[0] = 'radio-group'
    parts.push(quote(clip(question, MAX_NAME)))
    parts.push(`options=[${choiceButtons.map((option) => quote(clip(optionLabel(option), 60))).join(',')}]`)
    if (choiceButtons.some((option) => option.getAttribute('aria-pressed') === 'true')) parts.push('checked')
    if (choiceButtons.every((option) => (option as HTMLButtonElement).disabled)) parts.push('disabled')
    parts.push(`@${regionOf(el)}`)
    return parts.join(' ')
  }
  const toggle = (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) ||
    role === 'radio' || role === 'checkbox' || role === 'switch' ||
    el instanceof HTMLButtonElement && el.hasAttribute('aria-pressed')

  if (toggle) {
    parts.push(quote(clip(optionLabel(el), MAX_NAME) || fieldName(el)))
    const name = el instanceof HTMLInputElement ? el.name : ''
    const root = el.getRootNode() as Document | ShadowRoot
    const group = name
      ? [...root.querySelectorAll<HTMLInputElement>(`input[name="${name.replace(/["\\]/g, '\\$&')}"]`)]
      : [...(el.closest('[role=radiogroup], [role=group], fieldset')?.querySelectorAll<HTMLElement>('[role=radio], [role=checkbox], input[type=radio], input[type=checkbox], button[aria-pressed]') ?? [])]
    if (group.length > 1 || el.closest('fieldset, [role=radiogroup], [role=group]')) {
      try {
        const question = extractGroupQuestion(el, group.length ? group : [el]).text
        if (question) parts.push(`group=${quote(clip(question, MAX_NAME))}`)
      } catch {
        // No group question: the option label alone.
      }
    }
    const checked = el instanceof HTMLInputElement ? el.checked :
      el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true'
    parts.push(checked ? 'checked' : 'unchecked')
  } else if (isField(el)) {
    parts.push(quote(fieldName(el)))
    if (el instanceof HTMLInputElement && el.type === 'password') {
      parts.push(el.value ? 'value=<hidden>' : 'value=""')
    } else if (el instanceof HTMLInputElement && el.type === 'file') {
      const files = [...(el.files ?? [])].map((file) => file.name)
      parts.push(files.length ? `files=${quote(files.join(', '))}` : 'files=none')
      if (el.accept) parts.push(`accept=${quote(el.accept)}`)
    } else if (el instanceof HTMLSelectElement) {
      const selected = el.selectedOptions[0]
      parts.push(`value=${quote(clip(cleanText(selected?.textContent ?? ''), 80))}`)
      const options = [...el.options].map((o) => cleanText(o.textContent ?? '')).filter(Boolean)
      parts.push(`options=[${options.slice(0, MAX_OPTIONS).map((o) => quote(clip(o, 60))).join(',')}${options.length > MAX_OPTIONS ? ',…' : ''}]`)
    } else {
      const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
        ? el.value
        : role === 'combobox' && !(el instanceof HTMLInputElement)
          ? cleanText(el.textContent)
          : el.innerText ?? ''
      parts.push(`value=${quote(clip(value.replace(/\s+/g, ' ').trim(), 160))}`)
      const placeholder = el.getAttribute('placeholder')
      if (placeholder && !fieldName(el).includes(placeholder)) parts.push(`placeholder=${quote(clip(placeholder, 60))}`)
      const autocomplete = el.getAttribute('autocomplete')
      if (autocomplete && autocomplete !== 'on' && autocomplete !== 'off') parts.push(`autocomplete=${autocomplete}`)
      if (role === 'combobox' || el.getAttribute('aria-autocomplete') || el.getAttribute('list')) {
        parts.push(`combobox expanded=${el.getAttribute('aria-expanded') === 'true'}`)
      }
    }
    if ((el as HTMLInputElement).required || el.getAttribute('aria-required') === 'true') parts.push('required')
  } else {
    parts.push(quote(buttonName(el)))
    if (el instanceof HTMLAnchorElement && el.href && !el.href.startsWith('javascript:')) {
      // Full URL: the backend accepts `navigate` only when the URL appears verbatim in the snapshot.
      parts.push(`href=${quote(clip(el.href, MAX_URL_CHARS))}`)
      if (el.target === '_blank') parts.push('new-tab')
    }
    if (el instanceof HTMLButtonElement && el.type === 'submit') parts.push('type=submit')
    if (role === 'option' || role === 'tab' || role === 'menuitemradio') {
      if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-checked') === 'true') parts.push('selected')
    }
    if (el.getAttribute('aria-expanded')) parts.push(`expanded=${el.getAttribute('aria-expanded')}`)
  }
  const disabled = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true'
  if (disabled) parts.push('disabled')
  const invalid = invalidMessage(el)
  if (invalid) parts.push(`invalid=${quote(invalid)}`)
  if (starred) parts.push('★')
  parts.push(`@${regionOf(el)}`)
  return parts.join(' ')
}

/** Every searchable root: the document, open shadow roots, and same-origin iframes' documents. */
function snapshotRoots(doc: Document): { roots: (Document | ShadowRoot | Element)[]; crossOrigin: HTMLIFrameElement[] } {
  const roots: (Document | ShadowRoot | Element)[] = []
  const crossOrigin: HTMLIFrameElement[] = []
  const visit = (d: Document, depth: number) => {
    const found = allRoots(d)
    roots.push(...found)
    if (depth > 2) return
    for (const root of found) {
      for (const frame of root.querySelectorAll<HTMLIFrameElement>('iframe')) {
        if (isHidden(frame)) continue
        let inner: Document | null = null
        try {
          inner = frame.contentDocument
        } catch {
          inner = null
        }
        if (inner?.documentElement) visit(inner, depth + 1)
        else if (frame.src && /^https?:/.test(frame.src)) crossOrigin.push(frame)
      }
    }
  }
  visit(doc, 0)
  return { roots, crossOrigin }
}

function contextLines(roots: (Document | ShadowRoot | Element)[], ignore?: (el: Element) => boolean): string[] {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const root of roots) {
    for (const el of root.querySelectorAll<HTMLElement>(CONTEXT_TEXT)) {
      if (lines.length >= 40) return lines
      if (ignore?.(el) || isHidden(el)) continue
      const text = clip(cleanText(el.innerText ?? el.textContent ?? ''), 200)
      if (text.length < 2 || seen.has(text)) continue
      seen.add(text)
      const tag = el.matches('[role=alert], [aria-live], [class*="error" i], [class*="alert" i]') ? 'alert' : el.tagName.toLowerCase()
      lines.push(`TEXT ${tag} ${quote(text)} @${regionOf(el)}`)
    }
  }
  return lines
}

function pageExcerpt(doc: Document): string {
  const main = doc.querySelector<HTMLElement>('[role=dialog]:not([aria-hidden="true"]), dialog[open], main, [role=main]') ?? doc.body
  const text = (main?.innerText ?? main?.textContent ?? '').replace(/\s+/g, ' ').trim()
  return clip(text, 1800)
}

function hash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16)
}

/** Lower-priority elements dropped first when a page has too many (site chrome, other jobs). */
function priority(el: HTMLElement): number {
  const region = regionOf(el)
  if (region === 'dialog') return 0
  if (isField(el)) return 1
  if (region === 'job-details' || region === 'form' || region === 'main') return 2
  if (region === 'page' || region === 'sidebar') return 3
  if (region === 'job-list') return 4
  return 5
}

export function snapshotPage(doc: Document, options: SnapshotOptions = {}): PageSnapshot {
  const { ignore, starred = [], maxElements = MAX_ELEMENTS } = options
  const layout = hasLayout(doc)
  const { roots, crossOrigin } = snapshotRoots(doc)
  const seen = new Set<HTMLElement>()
  let candidates: HTMLElement[] = []
  for (const root of roots) {
    for (const el of root.querySelectorAll<HTMLElement>(INTERACTIVE)) {
      if (seen.has(el)) continue
      seen.add(el)
      if (el.tagName === 'ANSLY-ROOT' || ignore?.(el)) continue
      if (!visible(el, layout)) continue
      // A control inside another clickable control (an icon in a button) is the same target.
      const container = el.parentElement?.closest<HTMLElement>(CLICKABLE_CONTAINER)
      if (container && !isField(el) && seen.has(container) && candidates.includes(container)) continue
      candidates.push(el)
    }
  }
  // Plain segmented Yes/No widgets may have no ARIA roles or pressed state.
  // Add their local button wrapper as one selectable field for the agent.
  for (const root of roots) {
    for (const button of root.querySelectorAll<HTMLButtonElement>('button')) {
      const parent = button.parentElement
      if (!parent || candidates.includes(parent)) continue
      const buttons = [...parent.children].filter((child): child is HTMLButtonElement => child instanceof HTMLButtonElement)
      if (buttons.length !== 2 || !buttons.some((b) => /^yes$/i.test(optionLabel(b))) || !buttons.some((b) => /^no$/i.test(optionLabel(b)))) continue
      if (!visible(parent, layout) || !extractGroupQuestion(parent, buttons).text) continue
      candidates.push(parent)
    }
  }
  candidates = candidates.filter((el) => {
    const parent = el.parentElement
    return !(el instanceof HTMLButtonElement && parent && candidates.some((candidate) =>
      candidate !== el && candidate.contains(el) && [...candidate.children].filter((child) => child instanceof HTMLButtonElement).length === 2,
    ))
  })
  if (candidates.length > maxElements) {
    const ranked = candidates.map((el, order) => ({ el, order, rank: priority(el) }))
    ranked.sort((a, b) => a.rank - b.rank || a.order - b.order)
    const kept = new Set(ranked.slice(0, maxElements).map((item) => item.el))
    candidates = candidates.filter((el) => kept.has(el))
  }

  const starredSet = new Set(starred)
  const lines = candidates.map((el, index) => `[${index}] ${describe(el, starredSet.has(el))}`)
  const frames = crossOrigin.slice(0, 5).map((frame) =>
    `FRAME (cross-origin; contents not visible, open with navigate) title=${quote(clip(frame.title || '', 60))} src=${quote(clip(frame.src, MAX_URL_CHARS))} @${regionOf(frame)}`,
  )
  const context = contextLines(roots, ignore)
  const excerpt = pageExcerpt(doc)
  const text = [
    ...context,
    ...frames,
    excerpt ? `PAGE TEXT ${quote(excerpt)}` : '',
    'ELEMENTS:',
    ...lines,
  ].filter(Boolean).join('\n')

  const url = doc.defaultView?.location.href ?? ''
  return {
    text,
    elements: candidates,
    url,
    title: doc.title,
    fingerprint: hash(`${url}\n${lines.join('\n')}\n${context.join('\n')}`),
  }
}
