/**
 * Indeed job pages: /viewjob?jk= and the split view (?vjk=) on any Indeed country site.
 * Kept small on purpose.
 */

import { cleanText, visibleText } from '../../detection/question'
import { largestDescriptionBlock } from '../json-ld'
import type { DetectedJob } from '../types'

const APPLICATION_TITLE = [
  '[data-testid*="job-title" i]',
  '[data-testid*="jobTitle" i]',
  '[class*="job-title" i]',
  '[class*="jobTitle" i]',
  'h1',
]
const APPLICATION_COMPANY = [
  '[data-testid*="company" i]',
  '[data-automation-id*="company" i]',
  '[class*="company-name" i]',
  '[class*="companyName" i]',
  '[class*="employer-name" i]',
]
const APPLICATION_STEP_TITLE = /^(application|apply(?: now)?|apply for (?:this )?job|indeed apply|resume|resume selection|select a resume|tell us about yourself|about you|personal information|contact information|application questions|review(?: your application)?|complete your application|continue|step \d+(?: of \d+)?)$/i

const TITLE = [
  '[data-testid="jobsearch-JobInfoHeader-title"]',
  'h1.jobsearch-JobInfoHeader-title',
  '.jobsearch-JobInfoHeader-title',
]
const COMPANY = [
  '[data-testid="inlineHeader-companyName"]',
  '[data-company-name="true"]',
  '.jobsearch-InlineCompanyRating > div:first-child',
]
const LOCATION = ['[data-testid="inlineHeader-companyLocation"]', '[data-testid="job-location"]', '.jobsearch-JobInfoHeader-subtitle > div:last-child']
const DESCRIPTION = '#jobDescriptionText, .jobsearch-jobDescriptionText'

const activeJob = (doc: Document): HTMLElement | null => {
  const candidates = [
    '[data-jk][aria-current="true"]',
    '[data-jk][aria-selected="true"]',
    '[data-jk].jcs-JobTitle-selected',
    '[data-jk].jcs-JobTitle--selected',
    '[data-jk].is-selected',
  ]
  for (const selector of candidates) {
    const el = doc.querySelector<HTMLElement>(selector)
    if (el) return el
  }
  return doc.querySelector<HTMLElement>('.jobsearch-ResultsList [data-jk][class*="selected" i]')
}

const activeJobTitle = (doc: Document): string => {
  const active = activeJob(doc)
  if (active) {
    const title = active.querySelector<HTMLElement>('h2, [class*="jobTitle" i]')
      ?? (active.matches('h2, [class*="jobTitle" i]') ? active : null)
    const text = title ? cleanText(visibleText(title)) : cleanText(visibleText(active))
    if (text) return text
  }
  return ''
}

const first = (doc: Document, selectors: string[]) => {
  for (const selector of selectors) {
    const el = doc.querySelector<HTMLElement>(selector)
    const text = el ? cleanText(visibleText(el)) : ''
    if (text) return text
  }
  return ''
}

export function isIndeedJob(url: URL): boolean {
  return (
    /(^|\.)indeed\.[a-z.]+$/.test(url.hostname) &&
    (url.pathname.startsWith('/viewjob') || url.searchParams.has('vjk') || url.searchParams.has('jk'))
  )
}

export function isIndeedApplicationPage(url: URL): boolean {
  return url.hostname === 'smartapply.indeed.com' && url.pathname.startsWith('/beta/indeedapply/')
}

export function indeedJobUrl(url: URL): string {
  const id = url.searchParams.get('vjk') ?? url.searchParams.get('jk')
  return id ? `${url.origin}/viewjob?jk=${encodeURIComponent(id)}` : `${url.origin}${url.pathname}`
}

export function indeedApplicationJobUrl(url: URL): string {
  const pingback = url.searchParams.get('pingbackUrl')
  if (pingback) {
    try {
      const pingbackUrl = new URL(pingback)
      const id = pingbackUrl.searchParams.get('jk')
      if (id) {
        const country = pingbackUrl.searchParams.get('co')?.toLowerCase()
        const host = country && /^[a-z]{2}$/.test(country) ? `${country}.indeed.com` : 'www.indeed.com'
        return `https://${host}/viewjob?jk=${encodeURIComponent(id)}`
      }
    } catch {
      // Fall through to the stable SmartApply identifier when pingbackUrl is absent or malformed.
    }
  }

  const applicationId = url.searchParams.get('indeedApplyableJobId')
  const query = applicationId ? `?indeedApplyableJobId=${encodeURIComponent(applicationId)}` : ''
  return `https://smartapply.indeed.com${url.pathname}${query}`
}

export function indeedApplicationSessionKey(url: URL, job: Pick<DetectedJob, 'title' | 'company'>): string {
  const applicationId = url.searchParams.get('indeedApplyableJobId')
  if (applicationId) return `application:${applicationId}`
  const pingback = url.searchParams.get('pingbackUrl')
  if (pingback) {
    try {
      const jobId = new URL(pingback).searchParams.get('jk')
      if (jobId) return `job:${jobId}`
    } catch {
      // Use the generic application key when the URL does not contain a readable job ID.
    }
  }
  const title = job.title.trim().toLowerCase()
  const company = job.company.trim().toLowerCase()
  if ((title && title !== 'selected indeed job') || company) return `job:${title}|${company}`
  return 'application:unknown'
}

function applicationTitle(doc: Document): string {
  for (const selector of APPLICATION_TITLE) {
    for (const element of doc.querySelectorAll<HTMLElement>(selector)) {
      const title = cleanText(visibleText(element))
      if (title && title.length <= 300 && !APPLICATION_STEP_TITLE.test(title)) return title
    }
  }
  return 'Selected Indeed job'
}

function applicationCompany(doc: Document): string {
  const company = first(doc, APPLICATION_COMPANY)
  return /^indeed(?: apply)?$/i.test(company) ? '' : company
}

export function fromIndeedApplication(doc: Document, url: URL): DetectedJob | null {
  if (!isIndeedApplicationPage(url)) return null
  return {
    title: applicationTitle(doc),
    company: applicationCompany(doc),
    location: null,
    employmentType: null,
    description: '',
    source: 'indeed',
  }
}

export function fromIndeed(doc: Document, url: URL, withDescription: boolean): DetectedJob | null {
  if (!isIndeedJob(url)) return null
  // Indeed appends " - job post" to the visible title for screen readers.
  const title = (activeJobTitle(doc) || first(doc, TITLE)).replace(/\s*-\s*job post$/i, '')
  if (!title) return null
  return {
    title,
    company: first(doc, COMPANY),
    location: first(doc, LOCATION) || null,
    employmentType: null,
    description: withDescription ? largestDescriptionBlock(doc, DESCRIPTION) : '',
    source: 'indeed',
  }
}
