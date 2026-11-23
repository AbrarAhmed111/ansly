import { isHidden } from '../detection/classify'
import { allRoots } from '../detection/scan'
import { isIndeedApplicationPage } from '../job/adapters/indeed'

const NON_SUBMIT_ACTIONS = new Set([
  'apply',
  'apply for this job',
  'apply now',
  'continue',
  'continue application',
  'continue to application',
  'next',
  'next step',
  'save and continue',
])
const APPLY_ACTIONS = new Set(['apply', 'apply for this job', 'apply now'])

const FINAL_ACTION = /\b(submit|send|complete|finish)\b/i
const INDEED_DETAIL_ROOTS =
  '#jobsearch-ViewJobLayout, [data-testid*="jobsearch-ViewJobLayout" i], [data-testid*="job-details" i], ' +
  '[data-testid*="jobDetail" i], [class*="jobsearch-ViewJobLayout" i]'
const INDEED_JOB_TITLES =
  '[data-testid="jobsearch-JobInfoHeader-title"], h1.jobsearch-JobInfoHeader-title, .jobsearch-JobInfoHeader-title, h1'
const INDEED_COMPANY =
  '[data-testid="inlineHeader-companyName"], [data-company-name="true"], .jobsearch-InlineCompanyRating > div:first-child'
const INDEED_APPLICATION_ACTION =
  /^(?:apply(?:\s+(?:with\s+indeed|now|for this job))?|continue applying|apply on company site)$/i
const INDEED_ACTION_SELECTOR =
  'button, [role="button"], input[type="button"], input[type="submit"], a[href]'

export interface IndeedJobIdentity {
  id: string
  title: string
  company: string
  url: string
}

export interface IndeedActionDiagnostic {
  reason: string
  jobId: string
  currentJobId: string | null
  inspected: Array<{
    tag: string
    label: string
    text: string
    dataJk: string | null
    href: string | null
    inSelectedJobContext: boolean
    acceptedReason?: string
  }>
}

export type IndeedApplyTarget =
  | { ok: true; element: HTMLElement; diagnostic: IndeedActionDiagnostic }
  | { ok: false; diagnostic: IndeedActionDiagnostic }

function normalizedText(value: string): string {
  return value.replace(/\s*-\s*job post$/i, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function jobIdFromUrl(value: string): string | null {
  try {
    const url = new URL(value)
    return url.searchParams.get('vjk') ?? url.searchParams.get('jk')
  } catch {
    return null
  }
}

function jobIdFromElement(element: HTMLElement): string | null {
  const dataJk = element.getAttribute('data-jk') ?? element.getAttribute('data-job-id')
  if (dataJk) return dataJk
  if (element instanceof HTMLAnchorElement) return jobIdFromUrl(element.href)
  return null
}

function matchingAncestorJobId(element: HTMLElement, root?: HTMLElement): string | null {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const jobId = jobIdFromElement(node)
    if (jobId) return jobId
    if (node === root) break
  }
  return null
}

function semanticLabels(element: HTMLElement): string[] {
  return [
    element.getAttribute('aria-label') ?? '',
    element.getAttribute('title') ?? '',
    element instanceof HTMLInputElement ? element.value : '',
    element.innerText ?? element.textContent ?? '',
  ]
    .map((label) => label.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

function isEnabled(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !isHidden(element) &&
    !(element instanceof HTMLButtonElement && element.disabled) &&
    !(element instanceof HTMLInputElement && element.disabled) &&
    element.getAttribute('aria-disabled') !== 'true'
  )
}

function selectedJobDetailRoots(doc: Document, identity: IndeedJobIdentity): HTMLElement[] {
  const roots = allRoots(doc).flatMap((root) =>
    [...root.querySelectorAll<HTMLElement>(INDEED_DETAIL_ROOTS)],
  )
  const expectedTitle = normalizedText(identity.title)
  const expectedCompany = normalizedText(identity.company)

  return roots.filter((root) => {
    const titlesMatch = [...root.querySelectorAll<HTMLElement>(INDEED_JOB_TITLES)]
      .some((title) => normalizedText(title.innerText ?? title.textContent ?? '') === expectedTitle)
    if (!titlesMatch) return false

    if (!expectedCompany) return true
    return [...root.querySelectorAll<HTMLElement>(INDEED_COMPANY)]
      .some((company) => normalizedText(company.innerText ?? company.textContent ?? '').includes(expectedCompany))
  })
}

function hasConflictingJobId(element: HTMLElement, root: HTMLElement, expectedId: string): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const jobId = jobIdFromElement(node)
    if (jobId && jobId !== expectedId) return true
    if (node === root) break
  }
  return false
}

/**
 * Finds a semantic Indeed application action only within the detail panel that
 * matches the preserved job identity, or on a control explicitly tagged with
 * that job ID. It intentionally has no page-wide or coordinate fallback.
 */
export function findIndeedApplyAction(
  doc: Document,
  identity: IndeedJobIdentity,
  currentUrl = doc.defaultView?.location.href ?? '',
): IndeedApplyTarget {
  const currentJobId = jobIdFromUrl(currentUrl)
  const diagnostic: IndeedActionDiagnostic = {
    reason: '',
    jobId: identity.id,
    currentJobId,
    inspected: [],
  }
  if (!identity.id) {
    diagnostic.reason = 'The selected job URL did not contain a job ID.'
    return { ok: false, diagnostic }
  }
  let pageHost = ''
  try {
    pageHost = new URL(currentUrl).hostname
  } catch {
    diagnostic.reason = 'The current page URL could not be verified.'
    return { ok: false, diagnostic }
  }
  if (!/(^|\.)indeed\.[a-z.]+$/i.test(pageHost) || pageHost === 'smartapply.indeed.com') {
    diagnostic.reason = 'The current page is not the selected Indeed job listing.'
    return { ok: false, diagnostic }
  }
  if (currentJobId !== identity.id) {
    diagnostic.reason = 'The current Indeed URL no longer identifies the selected job.'
    return { ok: false, diagnostic }
  }

  const details = selectedJobDetailRoots(doc, identity)
  const matchingActions: HTMLElement[] = []
  for (const root of allRoots(doc)) {
    for (const element of root.querySelectorAll<HTMLElement>(INDEED_ACTION_SELECTOR)) {
      const labels = semanticLabels(element)
      const label = labels.find((item) => INDEED_APPLICATION_ACTION.test(item))
      if (!label) continue

      const contextualRoot = details.find((detail) => detail.contains(element))
      const explicitJobId = matchingAncestorJobId(element, contextualRoot)
      const exactJobMarker = explicitJobId === identity.id
      const conflictingJobId =
        details.some((detail) => detail.contains(element) && hasConflictingJobId(element, detail, identity.id)) ||
        (!contextualRoot && explicitJobId !== null && !exactJobMarker)
      const inSelectedJobContext = Boolean((contextualRoot || exactJobMarker) && !conflictingJobId)
      const searchControl = Boolean(element.closest('nav, header, [role="search"], form[role="search"]'))
      const acceptedReason = exactJobMarker
        ? 'The control carries the selected Indeed job ID.'
        : contextualRoot
          ? 'The control is inside a detail panel matching the selected job title and company.'
          : undefined

      diagnostic.inspected.push({
        tag: element.tagName.toLowerCase(),
        label,
        text: (element.innerText ?? element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
        dataJk: element.getAttribute('data-jk') ?? element.getAttribute('data-job-id'),
        href: element instanceof HTMLAnchorElement ? element.href : null,
        inSelectedJobContext,
        ...(acceptedReason ? { acceptedReason } : {}),
      })

      if (inSelectedJobContext && !searchControl && !conflictingJobId) {
        matchingActions.push(element)
      }
    }
  }

  const enabledActions = matchingActions.filter(isEnabled)
  if (enabledActions.length === 1) {
    return { ok: true, element: enabledActions[0]!, diagnostic }
  }
  if (enabledActions.length > 1) {
    diagnostic.reason = `Found ${enabledActions.length} possible application actions in the selected job context; refusing to guess.`
    return { ok: false, diagnostic }
  }
  if (matchingActions.length) {
    diagnostic.reason = 'The application action in the selected job context is hidden or disabled.'
    return { ok: false, diagnostic }
  }
  diagnostic.reason = details.length
    ? 'No enabled application action was found in the selected job detail panel.'
    : 'The selected job detail panel could not be verified by job ID, title, and company.'
  return { ok: false, diagnostic }
}

function applicationDialogSignature(doc: Document): string {
  return allRoots(doc)
    .flatMap((root) => [...root.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"]')])
    .filter((dialog) => !isHidden(dialog))
    .map((dialog) => `${dialog.getAttribute('aria-label') ?? ''}|${dialog.innerText ?? dialog.textContent ?? ''}`)
    .join('\n')
}

function isIndeedApplicationTransition(
  doc: Document,
  expectedJobId: string,
  previousUrl: string,
  previousDialogs: string,
): boolean {
  const view = doc.defaultView
  if (!view) return false
  let url: URL
  try {
    url = new URL(view.location.href)
  } catch {
    return false
  }

  if (isIndeedApplicationPage(url)) {
    const pingback = url.searchParams.get('pingbackUrl')
    if (pingback) {
      const pingbackJobId = jobIdFromUrl(pingback)
      return !pingbackJobId || pingbackJobId === expectedJobId
    }
    return true
  }

  if (url.href !== previousUrl && /\/(?:apply|application)(?:\/|$)/i.test(url.pathname)) {
    return jobIdFromUrl(url.href) === expectedJobId
  }

  const currentDialogs = applicationDialogSignature(doc)
  if (!currentDialogs || currentDialogs === previousDialogs) return false
  return allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"]')].some((dialog) => {
      if (isHidden(dialog)) return false
      const text = `${dialog.getAttribute('aria-label') ?? ''} ${dialog.innerText ?? dialog.textContent ?? ''}`
      return /\b(application|resume|apply)\b/i.test(text) &&
        Boolean(dialog.querySelector('form, input, select, textarea, [role="button"]'))
    }),
  )
}

/** Reacquires and revalidates the selected job's control immediately before clicking. */
export function clickIndeedApplyAction(
  doc: Document,
  identity: IndeedJobIdentity,
  currentUrl = doc.defaultView?.location.href ?? '',
  timeoutMs = 8000,
): Promise<{ clicked: boolean; transitioned: boolean; diagnostic: IndeedActionDiagnostic }> {
  const target = findIndeedApplyAction(doc, identity, currentUrl)
  if (!target.ok) {
    return Promise.resolve({ clicked: false, transitioned: false, diagnostic: target.diagnostic })
  }

  const { element } = target
  const view = doc.defaultView
  if (!view || !element.isConnected || !isEnabled(element)) {
    return Promise.resolve({
      clicked: false,
      transitioned: false,
      diagnostic: { ...target.diagnostic, reason: 'The application control became stale or unavailable before the click.' },
    })
  }
  const win = view
  const previousUrl = win.location.href
  const previousDialogs = applicationDialogSignature(doc)

  element.click()
  return new Promise((resolve) => {
    let finished = false
    const observer = new win.MutationObserver(check)
    const interval = win.setInterval(check, 100)
    const timer = win.setTimeout(() => finish(false), timeoutMs)

    function check() {
      if (isIndeedApplicationTransition(doc, identity.id, previousUrl, previousDialogs)) finish(true)
    }
    function finish(transitioned: boolean) {
      if (finished) return
      finished = true
      observer.disconnect()
      win.clearInterval(interval)
      win.clearTimeout(timer)
      resolve({
        clicked: true,
        transitioned,
        diagnostic: {
          ...target.diagnostic,
          reason: transitioned
            ? 'The verified application action opened an Indeed application surface.'
            : 'The verified application action was clicked, but no Indeed application transition was detected.',
        },
      })
    }

    if (doc.documentElement) observer.observe(doc.documentElement, { childList: true, characterData: true, subtree: true })
    check()
  })
}

function labels(element: HTMLElement): string[] {
  const inputValue = element instanceof HTMLInputElement ? element.value : ''
  return [
    element.getAttribute('aria-label') ?? '',
    inputValue,
    element.innerText ?? element.textContent ?? '',
  ]
    .map((label) => label.replace(/\s*&\s*/g, ' and ').replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean)
}

function enabled(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !isHidden(element) &&
    !(element instanceof HTMLButtonElement && element.disabled) &&
    !(element instanceof HTMLInputElement && element.disabled) &&
    element.getAttribute('aria-disabled') !== 'true'
  )
}

/** Returns an unambiguous, clearly labeled Indeed step action, never a final-submit control. */
export function findIndeedNextAction(doc: Document, allowApply = true): HTMLElement | null {
  const candidates = allRoots(doc)
    .flatMap((root) => [...root.querySelectorAll<HTMLElement>('button, [role="button"], input[type="button"], input[type="submit"]')])
    .filter((element) => {
      if (!enabled(element)) return false
      const text = labels(element)
      if (text.some((label) => FINAL_ACTION.test(label))) return false
      if (!text.some((label) => NON_SUBMIT_ACTIONS.has(label) && (allowApply || !APPLY_ACTIONS.has(label)))) {
        return false
      }
      if (
        element.closest('form, dialog[open], [role="dialog"]') &&
        text.some((label) => label === 'apply' || label === 'apply now' || label === 'apply for this job')
      ) {
        return false
      }
      return true
    })

  const indeedApply = candidates.filter((element) =>
    element.matches('#indeedApplyButton, [data-testid="indeedApplyButton"]'),
  )
  if (indeedApply.length === 1) return indeedApply[0]!
  if (indeedApply.length > 1) return null

  const applicationDialog = candidates.filter((element) => element.closest('dialog[open], [role="dialog"]'))
  if (applicationDialog.length === 1) return applicationDialog[0]!
  if (applicationDialog.length > 1) return null

  return candidates.length === 1 ? candidates[0]! : null
}

function stepSignature(doc: Document): string {
  const roots = allRoots(doc)
  const fields = roots.flatMap((root) =>
    [...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      'input:not([type="file"]), textarea, select',
    )],
  )
    .map((field) => `${field.name}|${field.id}|${field.value}`)
    .join('\n')
  const text = roots
    .map((root) => ('body' in root ? `${root.body?.innerText ?? ''}\n${root.body?.textContent ?? ''}` : root.textContent) ?? '')
    .join('\n')
  return `${doc.defaultView?.location.href ?? ''}\n${text}\n${fields}`.slice(0, 12000)
}

/** Clicks the chosen step control and waits for visible page/form state to change. */
export function clickAndWaitForIndeedStep(element: HTMLElement, doc: Document, timeoutMs = 3000): Promise<boolean> {
  const before = stepSignature(doc)
  const view = doc.defaultView
  if (!view || !doc.documentElement) return Promise.resolve(false)
  const win = view

  return new Promise((resolve) => {
    let finished = false
    const observer = new win.MutationObserver(() => {
      if (stepSignature(doc) !== before) finish(true)
    })
    const timer = win.setTimeout(() => finish(stepSignature(doc) !== before), timeoutMs)

    function finish(changed: boolean) {
      if (finished) return
      finished = true
      observer.disconnect()
      win.clearTimeout(timer)
      resolve(changed)
    }

    observer.observe(doc.documentElement, { childList: true, characterData: true, subtree: true })
    element.click()
    if (stepSignature(doc) !== before) finish(true)
  })
}
