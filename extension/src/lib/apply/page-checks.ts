/**
 * Deterministic checks the Apply Agent runs on every page, so two things never
 * depend on the planner noticing them:
 *
 * - The resume a site already has attached (Indeed keeps the last one you
 *   uploaded) is the one Ansly chose for this job; otherwise it is replaced.
 * - A cover letter is added before submitting when the page says none is
 *   ("No cover letter or additional documents added. This is optional to add.").
 */

import { isHidden } from '../detection/classify'
import { cleanText } from '../detection/question'
import { allRoots } from '../detection/scan'
import { findResumeInputs, isIndeedResumeSelectionStep } from './resume'

const FILE_NAME = /^[^\n\\/:*?"<>|]{1,140}\.(?:pdf|docx?|rtf|txt)$/i
const RESUME_PAGE = /\b(?:resume|cv)\b/i
const NO_COVER_LETTER = /\bno (?:cover letter|supporting documents?|additional documents?)\b[^.]{0,80}\badded\b/i
const SUPPORTING_HEADING = /\b(?:supporting documents?|cover letter|additional documents?)\b/i
const OPEN_DOCUMENTS = /\b(?:edit|add|change|update|write|attach)\b/i

/** Lower-case, no extension, letters and digits only: "Saim_Resume (2).PDF" -> "saim resume 2". */
export function normalizeFileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.(?:pdf|docx?|rtf|txt)$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Whether a name shown on the page is the same file as `expected` (sites trim or suffix names). */
export function sameResumeFile(shown: string, expected: string): boolean {
  const a = normalizeFileName(shown)
  const b = normalizeFileName(expected)
  if (!a || !b) return false
  if (a === b) return true
  // "my resume" vs "my resume 1" (re-upload suffix), or a trimmed display name.
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return short.length >= 6 && long.startsWith(short)
}

function leafText(el: HTMLElement): string {
  return cleanText(el.innerText ?? el.textContent ?? '')
}

/** Resume file names the page shows as attached or selectable (file cards, chosen inputs). */
export function shownResumeFiles(doc: Document): string[] {
  const names = new Set<string>()
  for (const root of allRoots(doc)) {
    root.querySelectorAll<HTMLInputElement>('input[type="file"]').forEach((input) => {
      for (const file of Array.from(input.files ?? [])) names.add(file.name)
    })
    root.querySelectorAll<HTMLElement>('[data-file-name], [title], span, div, p, a, strong, h3, h4, label').forEach((el) => {
      if (isHidden(el)) return
      const attr = el.getAttribute('data-file-name') ?? ''
      if (FILE_NAME.test(attr.trim())) names.add(attr.trim())
      // Only elements whose whole text is a file name: not a paragraph that mentions one.
      if (el.childElementCount > 1) return
      const text = leafText(el)
      if (FILE_NAME.test(text)) names.add(text)
    })
  }
  return [...names]
}

function pageText(doc: Document): string {
  return allRoots(doc)
    .map((root) => ('body' in root ? root.body?.innerText ?? root.body?.textContent ?? '' : root.textContent ?? ''))
    .join(' ')
    .replace(/\s+/g, ' ')
}

export type ResumeCheck =
  | { kind: 'none' }
  /** The chosen resume is on the page already. */
  | { kind: 'matches'; shown: string }
  /** Another file is attached; ours is not offered. */
  | { kind: 'mismatch'; shown: string[]; input: HTMLInputElement | null }
  /**
   * A file with the chosen name is on the page, but Ansly has not uploaded it in this run. Every location version
   * of a role shares one employer-facing name, so it may be another version (e.g. the default Indeed kept from an
   * earlier application): replace it.
   */
  | { kind: 'unverified'; shown: string[]; input: HTMLInputElement | null }

/**
 * On a resume step: is the attached resume the one Ansly chose? `uploaded` says whether Ansly has attached the
 * chosen file during this run; until it has, a same-named file is not trusted.
 */
export function checkAttachedResume(
  doc: Document,
  expected: string | null | undefined,
  uploaded = true,
): ResumeCheck {
  if (!expected) return { kind: 'none' }
  const onResumeStep = isIndeedResumeSelectionStep(doc) || RESUME_PAGE.test(pageText(doc).slice(0, 4000))
  if (!onResumeStep) return { kind: 'none' }
  const shown = shownResumeFiles(doc).filter((name) => !/cover/i.test(name))
  if (shown.length === 0) return { kind: 'none' }
  const match = shown.find((name) => sameResumeFile(name, expected))
  if (match) return uploaded ? { kind: 'matches', shown: match } : { kind: 'unverified', shown, input: findResumeInputs(doc)[0] ?? null }
  return { kind: 'mismatch', shown, input: findResumeInputs(doc)[0] ?? null }
}

/** The page states that no cover letter has been added (Indeed's review step does). */
export function coverLetterMissing(doc: Document): boolean {
  return NO_COVER_LETTER.test(pageText(doc))
}

const CONTROLS = 'button, a[href], [role="button"], [role="link"]'

function controlLabel(el: HTMLElement): string {
  return cleanText(el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('title') || '')
}

/**
 * The control that opens the supporting documents / cover letter section: an
 * "Edit" or "Add" next to the "Supporting documents" heading or the "No cover
 * letter" notice, or a control that names it outright.
 */
export function findSupportingDocumentsControl(doc: Document): HTMLElement | null {
  const usable = (el: HTMLElement) =>
    !isHidden(el) && !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true'
  for (const root of allRoots(doc)) {
    const controls = [...root.querySelectorAll<HTMLElement>(CONTROLS)].filter(usable)
    const named = controls.find((el) => {
      const label = controlLabel(el)
      return OPEN_DOCUMENTS.test(label) && SUPPORTING_HEADING.test(label)
    })
    if (named) return named
  }
  for (const root of allRoots(doc)) {
    const anchors = [...root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, legend, [role="heading"], p, span, div')]
      .filter((el) => !isHidden(el) && el.childElementCount <= 3)
      .filter((el) => {
        const text = leafText(el)
        return text.length < 160 && (NO_COVER_LETTER.test(text) || /^(?:supporting documents?|cover letter)\b/i.test(text))
      })
    for (const anchor of anchors) {
      // Walk up to the section and take its Edit/Add control.
      for (let node: HTMLElement | null = anchor, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
        const control = [...node.querySelectorAll<HTMLElement>(CONTROLS)]
          .filter(usable)
          .find((el) => OPEN_DOCUMENTS.test(controlLabel(el)) && !/\bresume|cv\b/i.test(controlLabel(el)))
        if (control) return control
      }
    }
  }
  return null
}

/** Notes added to the snapshot so the planner sees what Ansly checked. */
export function pageCheckNotes(doc: Document, expectedResume: string | null | undefined, uploaded = true): string[] {
  const notes: string[] = []
  const resume = checkAttachedResume(doc, expectedResume, uploaded)
  if (resume.kind === 'unverified') {
    notes.push(
      `ANSLY CHECK: a file named "${expectedResume}" is on this page, but Ansly has not uploaded the resume chosen for ` +
        'this job yet; that file may be an older or different version with the same name. Replace it: use ' +
        'upload_resume on the resume upload/replace control, then make sure the new file is the selected one.',
    )
  } else if (resume.kind === 'mismatch') {
    notes.push(
      `ANSLY CHECK: the resume on this page (${resume.shown.slice(0, 3).map((n) => `"${n}"`).join(', ')}) is NOT the ` +
        `resume chosen for this job ("${expectedResume}"). Replace it: use upload_resume on the resume upload/replace ` +
        'control, then make sure the new file is the selected one.',
    )
  } else if (resume.kind === 'matches') {
    notes.push(`ANSLY CHECK: the chosen resume "${resume.shown}" is on this page; make sure it is the selected one.`)
  }
  if (coverLetterMissing(doc)) {
    notes.push(
      'ANSLY CHECK: no cover letter is added yet. Do not submit: open the supporting documents / cover letter ' +
        'section (its Edit or Add control), choose to write a cover letter, and fill it.',
    )
  }
  return notes
}
