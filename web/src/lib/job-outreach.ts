import type { JobOutreachResponse } from '@ansly/types'

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** A template slot left in the subject ("[Position Title]"): never sent as is. */
const SUBJECT_SLOT = /\[[^\]\n]{1,40}\]|<[^>\n]{1,40}>|\{[^}\n]{1,40}\}|\b(?:position|job) title\b/i

/** "a@x.com, b@y.com; c@z.com" -> ["a@x.com", "b@y.com", "c@z.com"]. */
export function splitAddresses(value: string): string[] {
  return value.split(/[,\s;]+/).filter(Boolean)
}

export function validAddresses(value: string): boolean {
  return splitAddresses(value).every((address) => ADDRESS.test(address))
}

/** Adds `address` to a comma-separated list unless it is already there. */
export function addAddress(value: string, address: string): string {
  const current = splitAddresses(value)
  if (current.some((item) => item.toLowerCase() === address.toLowerCase())) return current.join(', ')
  return [...current, address].join(', ')
}

export function hasAddress(value: string, address: string): boolean {
  return splitAddresses(value).some((item) => item.toLowerCase() === address.toLowerCase())
}

export interface OutreachEdits {
  recipient: string
  cc: string
  subject: string
  body: string
  resumeId: string
  resumeIds: string[]
}

/** What still stops this email from being sent, in the order the user would fix it. Empty means ready. */
export function sendBlockers(result: JobOutreachResponse, edits: OutreachEdits): string[] {
  if (!['draft', 'needs_review', 'failed'].includes(result.status)) return []
  if (result.error_code === 'outcome_unknown') return ['This email may already have been sent. Check Gmail\'s Sent folder.']
  if (result.job_info.application_method === 'portal') return ['This job takes applications through its own website.']
  const blockers: string[] = []
  const to = splitAddresses(edits.recipient)
  if (!to.length) blockers.push('Add the recipient\'s email address.')
  else if (!validAddresses(edits.recipient)) blockers.push('Fix the recipient email address.')
  if (!validAddresses(edits.cc)) blockers.push('Fix the CC email address.')
  if (to.some((address) => hasAddress(edits.cc, address))) blockers.push('Remove the recipient from CC.')
  if (!edits.subject.trim()) blockers.push('Add a subject.')
  else {
    const slot = edits.subject.match(SUBJECT_SLOT)?.[0]
    if (slot) blockers.push(`Replace ${slot} in the subject.`)
  }
  if (!edits.body.trim()) blockers.push('Write the email.')
  if (!edits.resumeIds.includes(edits.resumeId)) blockers.push('Choose a resume to attach.')
  return blockers
}

/**
 * The server's review reasons, minus the ones the user has since dealt with in the form
 * (a recipient typed in, a resume chosen), so the warning only lists what is still open.
 */
export function openReviewReasons(result: JobOutreachResponse, edits: OutreachEdits): string[] {
  const hasRecipient = splitAddresses(edits.recipient).length > 0 && validAddresses(edits.recipient)
  // A chosen resume's match note is still shown under the resume picker.
  const resumeChosen = edits.resumeIds.includes(edits.resumeId)
  return result.review_reasons.filter((reason) => {
    if (hasRecipient && /no valid application email address|more than one application recipient/i.test(reason)) {
      return false
    }
    if (resumeChosen && (reason === result.match_reason || /no suitable resume|resume matching|choose a resume/i.test(reason))) {
      return false
    }
    // Errors are shown on their own.
    return reason !== result.error_message
  })
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"')\]]+/gi

/** Web addresses in the advertisement, for jobs that take applications through a website. */
export function applicationLinks(jobText: string, limit = 3): { url: string; host: string }[] {
  const links: { url: string; host: string }[] = []
  for (const match of jobText.match(URL_PATTERN) ?? []) {
    const url = match.replace(/[.,;:!?]+$/, '')
    let host: string
    try {
      host = new URL(url).hostname.replace(/^www\./, '')
    } catch {
      continue
    }
    if (!links.some((link) => link.url === url)) links.push({ url, host })
    if (links.length >= limit) break
  }
  return links
}

/** Removes `address` from a comma-separated list. */
export function removeAddress(value: string, address: string): string {
  return splitAddresses(value).filter((item) => item.toLowerCase() !== address.toLowerCase()).join(', ')
}

export function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0
}
