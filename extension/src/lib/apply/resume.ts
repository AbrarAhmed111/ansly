import { allRoots } from '../detection/scan'
import { isHidden } from '../detection/classify'

const SELECTED_RESUME_CONTROLS =
  'input[type="radio"]:checked, input[type="checkbox"]:checked, [role="radio"][aria-checked="true"], ' +
  '[role="option"][aria-selected="true"], [aria-pressed="true"], [data-selected="true"]'
const RESUME_OPTIONS = 'input[type="radio"], [role="radio"], button, [role="button"], label'
const RESUME_NAME = /\b(resume|cv)\b|\.(?:pdf|docx?)\b/i
const NO_RESUME = /\b(?:apply without (?:a )?resume|without (?:a )?resume|no resume)\b/i

function optionContainer(element: HTMLElement): HTMLElement {
  return (
    element.closest<HTMLElement>(
      'label, [role="radio"], [role="option"], [data-testid*="resume" i], [class*="resume" i]',
    ) ?? element
  )
}

function optionText(element: HTMLElement): string {
  const container = optionContainer(element)
  const inputLabel = element instanceof HTMLInputElement
    ? [...(element.labels ?? [])].map((label) => label.textContent ?? '').join(' ')
    : ''
  return [
    element.getAttribute('aria-label') ?? '',
    element.getAttribute('title') ?? '',
    container.innerText ?? container.textContent ?? '',
    inputLabel,
  ].join(' ').replace(/\s+/g, ' ').trim()
}

function isEnabledOption(element: HTMLElement): boolean {
  return (
    !isHidden(optionContainer(element)) &&
    !(element instanceof HTMLButtonElement && element.disabled) &&
    !(element instanceof HTMLInputElement && element.disabled) &&
    element.getAttribute('aria-disabled') !== 'true'
  )
}

export function isIndeedResumeSelectionStep(doc: Document): boolean {
  return allRoots(doc).some((root) => {
    const text = 'body' in root ? root.body?.innerText ?? '' : root.textContent ?? ''
    return /\b(?:add a resume|use your indeed resume|apply without (?:a )?resume)\b/i.test(text)
  })
}

export function hasSelectedResumeOption(doc: Document): boolean {
  return allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLElement>(SELECTED_RESUME_CONTROLS)].some((element) => {
      const text = optionText(element)
      return isEnabledOption(element) && RESUME_NAME.test(text) && !NO_RESUME.test(text)
    }),
  )
}

export function hasSelectedNoResumeOption(doc: Document): boolean {
  return allRoots(doc).some((root) =>
    [...root.querySelectorAll<HTMLElement>(SELECTED_RESUME_CONTROLS)].some((element) =>
      isEnabledOption(element) && NO_RESUME.test(optionText(element)),
    ),
  )
}

export function findIndeedResumeOption(doc: Document): HTMLElement | null {
  const matches = allRoots(doc)
    .flatMap((root) => [...root.querySelectorAll<HTMLElement>(RESUME_OPTIONS)])
    .filter((element) => isEnabledOption(element) && /\buse your indeed resume\b/i.test(optionText(element)))
  const outermost = matches.filter((element) => !matches.some((other) => other !== element && other.contains(element)))
  return outermost.length === 1 ? outermost[0]! : null
}

export function findResumeInputs(doc: Document): HTMLInputElement[] {
  return allRoots(doc)
    .flatMap((root) => [...root.querySelectorAll<HTMLInputElement>('input[type="file"]')])
    .filter((input) => {
      const accept = (input.accept ?? '').toLowerCase()
      return accept === '' || accept.includes('pdf') || accept.includes('doc') || accept.includes('word')
    })
}

export function attachedResumeNames(doc: Document): string[] {
  const names = new Set<string>()
  for (const root of allRoots(doc)) {
    root.querySelectorAll<HTMLInputElement>('input[type="file"]').forEach((input) => {
      for (const file of Array.from(input.files ?? [])) names.add(file.name)
    })
    root.querySelectorAll<HTMLElement>('a[href], [data-file-name], [title]').forEach((element) => {
      const text =
        element.getAttribute('data-file-name') ??
        element.getAttribute('title') ??
        element.textContent?.trim() ??
        ''
      if (/\.pdf\b|\.docx?\b/i.test(text)) names.add(text.trim())
    })
  }
  return [...names]
}

export async function uploadResumeToInput(input: HTMLInputElement, url: string, name: string): Promise<boolean> {
  if (!input.isConnected) return false
  const response = await fetch(url)
  if (!response.ok) return false
  const blob = await response.blob()
  const mime =
    blob.type ||
    (name.toLowerCase().endsWith('.pdf')
      ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  const file = new File([blob], name, { type: mime, lastModified: Date.now() })
  const transfer = new DataTransfer()
  transfer.items.add(file)
  input.files = transfer.files
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 300))
  return Array.from(input.files ?? []).some((candidate) => candidate.name === name)
}
