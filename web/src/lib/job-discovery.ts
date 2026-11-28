import type {
  DiscoveryContact,
  DiscoveryFilters,
  DiscoveryMatchCategory,
  DiscoveryPosting,
  DiscoveryPostingDetail,
  DiscoveryProfile,
  DiscoveryRegion,
  DiscoveryRun,
  DiscoveryStatus,
  DiscoverySort,
  DiscoveryVisaPreference,
  DiscoveryWorkMode,
} from '@ansly/types'

/** What the Job Discovery search bar and filter panel hold. Saved to the profile as the user's defaults. */
export interface JobSearchState {
  q: string
  company: string
  status: DiscoveryStatus | 'all'
  workModes: DiscoveryWorkMode[]
  regions: DiscoveryRegion[]
  excludeRegions: DiscoveryRegion[]
  includeUnknownRegion: boolean
  visa: DiscoveryVisaPreference
  include: string[]
  includeMode: 'any' | 'all'
  exclude: string[]
  postedWithinDays: number
  minScore: number
  sort: DiscoverySort
  /** Only listings that print a recruitment or company email address. */
  hasEmail: boolean
}

export const DEFAULT_SEARCH: JobSearchState = {
  q: '',
  company: '',
  status: 'all',
  workModes: [],
  regions: [],
  excludeRegions: [],
  includeUnknownRegion: false,
  visa: 'any',
  include: [],
  includeMode: 'any',
  exclude: [],
  postedWithinDays: 0,
  minScore: 0,
  sort: 'relevance',
  hasEmail: false,
}

export const WORK_MODE_LABELS: Record<DiscoveryWorkMode, string> = {
  remote: 'Remote',
  hybrid: 'Hybrid',
  onsite: 'On-site',
}

export const REGION_LABELS: Record<DiscoveryRegion, string> = {
  worldwide: 'Worldwide',
  asia: 'Asia',
  pakistan: 'Pakistan',
  india: 'India',
  europe: 'Europe',
  north_america: 'North America',
  latam: 'Latin America',
  africa: 'Africa',
  oceania: 'Oceania',
  middle_east: 'Middle East',
}

export const REGIONS = Object.keys(REGION_LABELS) as DiscoveryRegion[]

export const VISA_LABELS: Record<DiscoveryVisaPreference, string> = {
  any: 'Any visa situation',
  sponsorship_offered: 'Visa sponsorship offered',
  no_authorization_required: 'Hide "work authorization required"',
}

export const STATUS_LABELS: Record<DiscoveryStatus | 'all', string> = {
  all: 'All',
  new: 'New',
  saved: 'Saved',
  clicked: 'Clicked',
  applied: 'Applied',
  emailed: 'Emailed',
  hidden: 'Hidden',
}

export const SORT_LABELS: Record<DiscoverySort, string> = {
  relevance: 'Best match',
  newest: 'Newest',
  company: 'Company',
}

export const POSTED_LABELS: Record<number, string> = {
  0: 'Any time',
  3: 'Last 3 days',
  7: 'Last 7 days',
  14: 'Last 2 weeks',
  30: 'Last 30 days',
}

export const SCORE_THRESHOLDS: Record<number, string> = {
  0: 'Any match',
  40: 'Partial match or better',
  70: 'Strong match only',
}

/** The filter-panel state as the API query. Paging is added by the caller. */
export function toFilters(state: JobSearchState, page: { limit?: number; offset?: number } = {}): DiscoveryFilters {
  return {
    work_mode: state.workModes,
    region: state.regions,
    exclude_region: state.excludeRegions,
    include_unknown_region: state.includeUnknownRegion,
    visa: state.visa,
    include: state.include,
    include_mode: state.includeMode,
    exclude: state.exclude,
    q: state.q.trim() || undefined,
    status: state.status === 'all' ? undefined : [state.status],
    posted_within_days: state.postedWithinDays || undefined,
    min_score: state.minScore || undefined,
    company: state.company.trim() || undefined,
    sort: state.sort,
    has_email: state.hasEmail || undefined,
    limit: page.limit,
    offset: page.offset,
  }
}

/** Saved profile -> search state (only the fields the profile keeps). */
export function searchFromProfile(profile: DiscoveryProfile | null): Partial<JobSearchState> {
  if (!profile) return {}
  return {
    workModes: profile.work_modes,
    regions: profile.regions,
    excludeRegions: profile.exclude_regions,
    includeUnknownRegion: profile.include_unknown_region,
    visa: profile.visa_preference,
    include: profile.include_keywords,
    exclude: profile.exclude_keywords,
  }
}

/** Search state -> the profile saved as the user's defaults. Emails are only ever sent from a selection, never
 * automatically, so auto_outreach is always saved off. */
export function profileFromSearch(
  state: JobSearchState,
  base: Pick<DiscoveryProfile, 'name' | 'target_roles'>,
): DiscoveryProfile {
  return {
    name: base.name || 'My job search',
    target_roles: base.target_roles,
    include_keywords: state.include,
    exclude_keywords: state.exclude,
    work_modes: state.workModes,
    regions: state.regions,
    exclude_regions: state.excludeRegions,
    include_unknown_region: state.includeUnknownRegion,
    visa_preference: state.visa,
    auto_outreach: false,
  }
}

export function activeFilterCount(state: JobSearchState): number {
  return (
    (state.q.trim() ? 1 : 0) +
    (state.company.trim() ? 1 : 0) +
    (state.status !== 'all' ? 1 : 0) +
    state.workModes.length +
    state.regions.length +
    state.excludeRegions.length +
    (state.includeUnknownRegion ? 1 : 0) +
    (state.visa !== 'any' ? 1 : 0) +
    state.include.length +
    state.exclude.length +
    (state.postedWithinDays ? 1 : 0) +
    (state.minScore ? 1 : 0) +
    (state.hasEmail ? 1 : 0)
  )
}

export function scoreTone(category: DiscoveryMatchCategory): 'success' | 'accent' | 'warning' | 'neutral' {
  if (category === 'strong_match') return 'success'
  if (category === 'partial_match') return 'accent'
  if (category === 'weak_match') return 'warning'
  return 'neutral'
}

export const MATCH_LABELS: Record<DiscoveryMatchCategory, string> = {
  strong_match: 'Strong match',
  partial_match: 'Partial match',
  weak_match: 'Weak match',
  no_match: 'No match',
}

/** The recruitment route first, then the general company address. Never a guessed address. */
export function emailRoute(posting: Pick<DiscoveryPosting, 'contacts'>): DiscoveryContact | null {
  return posting.contacts.find((c) => c.contact_type === 'recruitment') ?? posting.contacts[0] ?? null
}

export function regionSummary(regions: DiscoveryRegion[]): string {
  if (regions.length === 0) return 'Region not stated'
  return regions.map((r) => REGION_LABELS[r]).join(', ')
}

/** The job text Job Outreach analyzes: the listing's title, company, location, and full description. */
export function outreachJobText(detail: DiscoveryPostingDetail): string {
  const header = [detail.title, detail.company_name, detail.location].filter(Boolean).join('\n')
  return `${header}\n\n${detail.description}`.trim()
}

/** A "running" run that has not saved progress for 3 minutes: its server stopped, so it will never finish. */
export function isStalled(run: DiscoveryRun | null, now: number): boolean {
  if (!run || run.status !== 'running') return false
  const beat = Date.parse(run.summary.heartbeat_at ?? run.started_at)
  return Number.isNaN(beat) || now - beat > 3 * 60 * 1000
}

/** Pages to refresh on open: never run, a stalled run, or last finished more than `maxAgeMs` ago. */
export function needsRefresh(run: DiscoveryRun | null, now: number, maxAgeMs = 6 * 60 * 60 * 1000): boolean {
  if (!run) return true
  if (run.status === 'running') return isStalled(run, now)
  const finished = run.completed_at ? Date.parse(run.completed_at) : Date.parse(run.started_at)
  return Number.isNaN(finished) || now - finished > maxAgeMs
}

export function isEmailed(posting: Pick<DiscoveryPosting, 'state'>): boolean {
  return posting.state.outreach_status === 'sent'
}

/** Jobs a bulk "Send emails" can include: an address is printed in the listing and it was not emailed already. */
export function canBulkEmail(posting: Pick<DiscoveryPosting, 'contacts' | 'state'>): boolean {
  return emailRoute(posting) !== null && !isEmailed(posting) && !posting.state.hidden
}

export function timeAgo(iso: string | null, now: number): string {
  if (!iso) return 'never'
  const minutes = Math.round((now - Date.parse(iso)) / 60000)
  if (Number.isNaN(minutes)) return 'unknown'
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} days ago`
}

/** Calendar date for a posting, or the day Ansly first saw it when the board gave no date. */
export function postedLabel(posting: Pick<DiscoveryPosting, 'published_at' | 'first_seen_at'>): string {
  const stamp = posting.published_at ?? posting.first_seen_at
  const date = new Date(stamp)
  if (Number.isNaN(date.getTime())) return ''
  const prefix = posting.published_at ? 'Posted' : 'Seen'
  return `${prefix} ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`
}
