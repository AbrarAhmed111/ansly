import { allRoots, scanAll, type TrackedField } from '../detection/scan'
import { fillChoice, fillField, hasValue } from '../fill'
import type { FieldContext } from '@ansly/types'
import { send } from '../messages'
import type { JobPosting, ProfileValues } from '@ansly/types'

export interface ValidationIssue {
  message: string
  field: TrackedField | null
  control: HTMLElement | null
}

const VALIDATION_RE =
  /(?:answer (?:must be|is) a valid number|valid number|select (?:an option|a value)|choose an option|required|invalid (?:email|phone|date)|is not valid|cannot be blank|this field is required|please (?:enter|select|choose)|enter a valid)/i

function fillAnswer(field: TrackedField, answer: string): Promise<boolean> | boolean {
  if (field.kind === 'choice_single' || field.kind === 'choice_multi' || field.control === 'select' ||
      field.control === 'combobox' || field.control === 'listbox') {
    return fillChoice(field.controls, answer, field.options ?? [])
  }
  return fillField(field.controls[0]!, answer).ok
}

function fieldContext(field: TrackedField): FieldContext {
  const choice = field.kind === 'choice_single' || field.kind === 'choice_multi'
  let kind: FieldContext['kind'] = null
  if (choice) kind = field.options?.length
    ? (field.kind === 'choice_multi' ? 'choice_multi' : 'choice_single')
    : 'short_text'
  else if (field.kind === 'number') kind = 'number'
  else if (field.control === 'textarea') kind = 'textarea'
  else if (field.control === 'input') kind = 'short_text'
  else if (field.control === 'contenteditable') kind = 'contenteditable'
  else if (field.kind === 'open_text') kind = 'open_text'
  return {
    label: field.question.text,
    maxLength: field.maxLength,
    ...(field.maxWords ? { maxWords: field.maxWords } : {}),
    ...(field.minLength ? { minLength: field.minLength } : {}),
    kind,
    options: choice ? (field.options ?? null) : null,
  }
}

export function readValidationIssues(doc: Document): ValidationIssue[] {
  const fields = scanAll(doc)
  const issues: ValidationIssue[] = []
  const seen = new Set<string>()

  for (const root of allRoots(doc)) {
    const candidates = [
      ...root.querySelectorAll<HTMLElement>(
        '[role="alert"], [aria-live="polite"], [aria-live="assertive"], [aria-invalid="true"], ' +
        '[class*="error" i], [class*="validation" i], [class*="invalid" i], [id*="error" i]',
      ),
    ]
    for (const element of candidates) {
      const message = (element.innerText ?? element.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (!message || !VALIDATION_RE.test(message) || seen.has(message)) continue
      seen.add(message)

      const describedIds = element.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? []
      const control =
        (element.matches('input, textarea, select, [role="combobox"]')
          ? element as HTMLElement
          : element.closest<HTMLElement>('input, textarea, select, [role="combobox"]')) ??
        describedIds
          .map((id) => {
            const found = allRoots(doc)
              .map((scope) => scope.querySelector<HTMLElement>(`#${CSS.escape(id)}`))
              .find(Boolean)
            return found as HTMLElement | undefined
          })
          .find(Boolean) ??
        fields
          .find((field) => field.controls.some((candidate) => {
            const aria = `${candidate.getAttribute('aria-describedby') ?? ''} ${candidate.getAttribute('aria-errormessage') ?? ''}`
            return describedIds.includes(candidate.id) || aria.includes(describedIds.join(' '))
          }))?.controls[0] ??
        null
      const field = control ? fields.find((candidate) => candidate.controls.includes(control as HTMLElement)) ?? null : null
      issues.push({ message, field, control })
    }
  }

  if (!issues.length) {
    for (const field of fields) {
      if (!field.required || hasValue(field.controls)) continue
      const fieldText = field.question.text
      if (fieldText) issues.push({
        message: 'Required field has not been selected or completed.',
        field,
        control: field.controls[0] ?? null,
      })
    }
  }
  return issues
}

export function normalizeApplicationAnswer(question: string, answer: string): string {
  const normalized = answer.replace(/\s+/g, ' ').trim()
  if (/salary|current salary|expected salary|pay/i.test(question)) {
    const number = normalized.match(/-?\d+(?:\.\d+)?/)
    if (number) return String(Math.trunc(Number(number[0]))).replace(/^-/, '-')
  }
  if (/notice period/i.test(question)) {
    if (/immediately|immediate|no notice|no notice period|join immediately|available immediately|available right away/i.test(normalized)) {
      return '0 Days'
    }
    const dayMatch = normalized.match(/(\d+)\s*(?:day|days)/i)
    if (dayMatch) return `${dayMatch[1]} Days`
    const monthMatch = normalized.match(/(\d+)\s*(?:month|months)/i)
    if (monthMatch) return `${Number(monthMatch[1]) * 30} Days`
  }
  return normalized
}

export function optionForAnswer(question: string, answer: string, options: string[] = []): string | null {
  const normalizedAnswer = normalizeApplicationAnswer(question, answer)
  const exact = options.find((option) => option.trim().toLowerCase() === normalizedAnswer.trim().toLowerCase())
  if (exact) return exact

  if (/notice period/i.test(question) && /0 days/i.test(normalizedAnswer)) {
    const semantic = options.find((option) =>
      /^(?:0(?:\.0)?|0\s*days?|immediate(?:ly)?|no notice period|available immediately|immediate joining)$/i.test(option.trim()),
    )
    if (semantic) return semantic
  }

  const digits = normalizedAnswer.match(/\d+/)?.[0]
  if (digits) {
    const numeric = options.find((option) => option.includes(digits))
    if (numeric) return numeric
  }
  return null
}

export type ResolvedNoticePeriod =
  | { kind: 'resolved'; canonical: '0'; answer: '0 Days'; alternatives: string[] }
  | { kind: 'unknown'; canonical: null; answer: null; alternatives: string[] }

export function resolveNoticePeriod(profileValues: ProfileValues, existingValue?: string | null): ResolvedNoticePeriod {
  const raw = [
    existingValue,
    profileValues.notice_period,
  ].filter((value): value is string => Boolean(value?.trim()))

  for (const value of raw) {
    const text = value.trim().toLowerCase()
    if (
      text === '0' ||
      text === '0 days' ||
      /immediately|immediate|no notice|join immediately|available right away|available immediately/.test(text)
    ) {
      return {
        kind: 'resolved',
        canonical: '0',
        answer: '0 Days',
        alternatives: ['0', '0 days', 'Immediately', 'Immediate', 'No notice period', 'Available immediately'],
      }
    }
  }
  return { kind: 'unknown', canonical: null, answer: null, alternatives: [] }
}

export async function fillEmptyFormFields(
  doc: Document,
  job: JobPosting,
  profileValues: ProfileValues,
): Promise<{ filled: number; unknown: TrackedField[] }> {
  const fields = scanAll(doc).filter((field) =>
    field.kind !== 'ignored' &&
    field.control !== null &&
    !field.control.match(/file|hidden/i) &&
    !hasValue(field.controls),
  )
  if (!fields.length) return { filled: 0, unknown: [] }

  const profiled = fields.filter((field) => field.kind === 'profile')
  let filled = 0
  for (const field of profiled) {
    const value = field.profileKey ? profileValues[field.profileKey] : undefined
    if (value && await fillAnswer(field, value)) filled++
  }

  const remaining = fields.filter((field) => field.kind !== 'profile' && !hasValue(field.controls))
  if (!remaining.length) return { filled, unknown: [] }

  const response = await send('generateBatch', {
    job_context: {
      role: job.title,
      company: job.company,
      description: job.description,
      url: job.url,
    },
    style: { length: 'auto', tone: 'professional' },
    items: remaining.map((field) => ({
      id: field.id,
      question: field.question.text,
      field: fieldContext(field),
    })),
    check_saved: true,
  })
  if (!response.ok) return { filled, unknown: remaining }

  const unknown: TrackedField[] = []
  for (const field of remaining) {
    const result = response.data.results.find((item) => item.id === field.id)
    let answer = result?.answer?.trim() ?? ''
    if (!answer || result?.status === 'insufficient_information') {
      unknown.push(field)
      continue
    }
    answer = normalizeApplicationAnswer(field.question.text, answer)
    if (field.options?.length) {
      answer = optionForAnswer(field.question.text, answer, field.options) ?? answer
    }
    if (await fillAnswer(field, answer)) filled++
    else unknown.push(field)
  }
  return { filled, unknown }
}

export async function recoverValidationIssues(
  doc: Document,
  job: JobPosting,
  profileValues: ProfileValues,
): Promise<{ corrected: number; unknown: TrackedField[] }> {
  const issues = readValidationIssues(doc)
  let corrected = 0
  for (const issue of issues) {
    const field = issue.field
    if (!field) continue
    if (/salary/i.test(field.question.text)) {
      const current = field.controls.map((control) =>
        control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement
          ? control.value
          : control.textContent ?? '',
      ).join(' ')
      const whole = normalizeApplicationAnswer(field.question.text, current)
      if (whole && await fillAnswer(field, whole)) corrected++
    }
  }
  const result = await fillEmptyFormFields(doc, job, profileValues)
  return { corrected: corrected + result.filled, unknown: result.unknown }
}
