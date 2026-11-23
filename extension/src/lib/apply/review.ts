import { allRoots } from '../detection/scan'
import { isHidden } from '../detection/classify'

export interface SubmitControl {
  element: HTMLElement
  label: string
  enabled: boolean
  kind: 'native' | 'role' | 'custom'
  disabledReason: string | null
}

const SUBMIT_TEXT =
  /\b(?:submit|send|complete|finish)(?:\s+(?:the\s+)?(?:job\s+)?(?:application|submission))?\b/i

function controlLabel(element: HTMLElement): string {
  const labelledBy = element.getAttribute('aria-labelledby')
  const labels = labelledBy
    ? labelledBy
        .split(/\s+/)
        .map((id) => element.getRootNode() instanceof Document
          ? (element.getRootNode() as Document).getElementById(id)?.innerText
          : (element.getRootNode() as ShadowRoot).getElementById(id)?.innerText)
        .filter(Boolean)
        .join(' ')
    : ''
  return [
    element.getAttribute('aria-label') ?? '',
    labels,
    element instanceof HTMLInputElement ? element.value : '',
    element.innerText ?? element.textContent ?? '',
    element.getAttribute('title') ?? '',
  ].join(' ').replace(/\s+/g, ' ').trim()
}

export function findSubmitControls(doc: Document): SubmitControl[] {
  const controls: SubmitControl[] = []
  const seen = new Set<HTMLElement>()

  for (const root of allRoots(doc)) {
    for (const element of root.querySelectorAll<HTMLElement>(
      'button, input[type="submit"], input[type="button"], [role="button"], [role="submit"], [aria-label], [data-testid]',
    )) {
      if (seen.has(element) || isHidden(element)) continue
      seen.add(element)
      const label = controlLabel(element)
      if (!SUBMIT_TEXT.test(label)) continue

      const nativeDisabled =
        (element instanceof HTMLButtonElement && element.disabled) ||
        (element instanceof HTMLInputElement && element.disabled) ||
        element.getAttribute('aria-disabled') === 'true'
      const disabledReason = nativeDisabled
        ? 'The control is disabled or marked aria-disabled.'
        : null
      controls.push({
        element,
        label,
        enabled: !nativeDisabled,
        kind: element instanceof HTMLButtonElement || element instanceof HTMLInputElement
          ? 'native'
          : element.getAttribute('role') === 'button'
            ? 'role'
            : 'custom',
        disabledReason,
      })
    }
  }
  return controls
}

export function findVisibleReviewSubmit(doc: Document): SubmitControl | null {
  const candidates = findSubmitControls(doc)
  const enabled = candidates.filter((candidate) => candidate.enabled)
  if (enabled.length === 1) return enabled[0]!
  if (enabled.length > 1) {
    const final = enabled.filter((candidate) =>
      /\bsubmit(?:\s+(?:the\s+)?(?:job\s+)?(?:application|submission))?\b/i.test(candidate.label),
    )
    if (final.length === 1) return final[0]!
  }
  if (candidates.length === 1) return candidates[0]!
  return null
}
