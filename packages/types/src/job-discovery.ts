// Job Discovery API contract. Keep in sync with llm/src/app/schemas/job_discovery.py.

export type DiscoveryWorkMode = 'remote' | 'hybrid' | 'onsite'
export type DiscoveryVisaPreference = 'any' | 'sponsorship_offered' | 'no_authorization_required'
export type DiscoveryStatus = 'new' | 'saved' | 'clicked' | 'applied' | 'emailed' | 'hidden'
export type DiscoveryRegion =
  | 'worldwide'
  | 'asia'
  | 'pakistan'
  | 'india'
  | 'europe'
  | 'north_america'
  | 'latam'
  | 'africa'
  | 'oceania'
  | 'middle_east'
export type DiscoveryVisaStatus = 'sponsorship_offered' | 'no_sponsorship' | 'authorization_required' | 'unknown'
export type DiscoveryMatchCategory = 'strong_match' | 'partial_match' | 'weak_match' | 'no_match'
export type DiscoverySort = 'relevance' | 'newest' | 'company'

export type DiscoveryProvider =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'remoteok'
  | 'remotive'
  | 'himalayas'
  | 'jobicy'
  | 'arbeitnow'
  | 'weworkremotely'
  | 'workingnomads'
  | 'hackernews'
  | 'getonboard'

export interface DiscoveryBoard {
  id: string
  provider: DiscoveryProvider
  source_kind: 'company_board' | 'job_feed'
  board_key: string
  company_name: string
  careers_url: string | null
  verification_status: 'nominated' | 'verified' | 'failing' | 'disabled'
  is_enabled: boolean
  last_checked_at: string | null
  last_success_at: string | null
  last_error_code: string | null
}

export interface DiscoveryProfile {
  id?: string
  name: string
  target_roles: string[]
  include_keywords: string[]
  exclude_keywords: string[]
  work_modes: DiscoveryWorkMode[]
  regions: DiscoveryRegion[]
  exclude_regions: DiscoveryRegion[]
  include_unknown_region: boolean
  visa_preference: DiscoveryVisaPreference
  auto_outreach: boolean
  updated_at?: string | null
}

export interface DiscoveryContact {
  email: string
  contact_type: 'recruitment' | 'general_company_contact'
  verification_status: string
  discovery_method: string
}

export interface DiscoveryState {
  statuses: DiscoveryStatus[]
  saved: boolean
  hidden: boolean
  clicked_at: string | null
  applied_at: string | null
  outreach_id: string | null
  outreach_status: 'sent' | 'draft' | 'needs_review' | 'failed' | null
  outreach_sent_at: string | null
  notes: string | null
}

export interface DiscoverySourceLink {
  provider: string
  source_name: string
  url: string
}

export interface DiscoveryPosting {
  id: string
  title: string
  company_name: string
  provider: string
  /** Who published the listing (credited, with a link back, on every card). */
  source_name: string
  source_kind: 'company_board' | 'job_feed'
  /** The same job found on other sources; shown once, with these links. */
  also_listed_on: DiscoverySourceLink[]
  location: string | null
  work_mode: DiscoveryWorkMode | 'unknown'
  regions: DiscoveryRegion[]
  visa_status: DiscoveryVisaStatus
  employment_type: string | null
  department: string | null
  published_at: string | null
  first_seen_at: string
  last_seen_at: string
  listing_status: 'active' | 'expired'
  canonical_url: string
  application_url: string | null
  /** The opening of the description (about 400 characters); the full text comes from the detail endpoint. */
  snippet: string | null
  /** The employer's own site, when the listing or contact research makes it clear. */
  company_website: string | null
  contacts: DiscoveryContact[]
  score: number
  match_category: DiscoveryMatchCategory
  matched_skills: string[]
  missing_skills: string[]
  reason: string
  state: DiscoveryState
}

export interface DiscoveryPostingDetail extends DiscoveryPosting {
  description: string
}

export interface DiscoveryPage {
  total: number
  limit: number
  offset: number
  status_counts: Record<DiscoveryStatus, number>
  items: DiscoveryPosting[]
}

export interface DiscoveryRun {
  id: string
  status: 'running' | 'completed' | 'failed'
  boards_checked: number
  discovered_count: number
  updated_count: number
  expired_count: number
  duplicates_skipped: number
  errors_count: number
  started_at: string
  completed_at: string | null
  summary: {
    errors?: { company: string; code: string }[]
    failure?: string
    /** Sources this run reads; boards_checked counts up to it while the run is going. */
    total_boards?: number
    /** Last progress save; a running run silent for 3 minutes was interrupted. */
    heartbeat_at?: string
    liveness?: { checked: number; closed: number; unknown: number }
  }
}

export interface DiscoveryFilters {
  work_mode?: DiscoveryWorkMode[]
  region?: DiscoveryRegion[]
  exclude_region?: DiscoveryRegion[]
  include_unknown_region?: boolean
  visa?: DiscoveryVisaPreference
  include?: string[]
  include_mode?: 'any' | 'all'
  exclude?: string[]
  q?: string
  status?: DiscoveryStatus[]
  posted_within_days?: number
  min_score?: number
  company?: string
  sort?: DiscoverySort
  has_email?: boolean
  limit?: number
  offset?: number
}

// Find Direct Contact -------------------------------------------------------------------------------------------------

export type DirectContactType =
  | 'direct_recruiter'
  | 'hiring_manager'
  | 'talent_hr'
  | 'careers_email'
  | 'founder'
  | 'general_contact'

export interface DirectContactSource {
  url: string
  kind: 'job_listing' | 'official_site' | 'linkedin_profile' | 'linkedin_post' | 'web'
  excerpt: string
  query: string | null
}

export interface DirectContact {
  key: string
  name: string | null
  role: string | null
  email: string | null
  /** official_site: on the company's own site. public_listing: in a job ad or public post. none: no email found.
   * Ansly never guesses an address from a name pattern. */
  email_status: 'official_site' | 'public_listing' | 'none'
  linkedin_url: string | null
  contact_type: DirectContactType
  confidence: 'high' | 'medium' | 'low'
  reason: string
  relevant_to_role: boolean
  flags: string[]
  sources: DirectContactSource[]
  saved: boolean
  verified_by_user: boolean
}

export interface DirectContactsResult {
  status: 'none' | 'running' | 'completed' | 'partial' | 'failed'
  contacts: DirectContact[]
  website: string | null
  searched_at: string | null
  /** False when the server has no web-search key: only the company's own site was read. */
  search_enabled: boolean
  queries_used: number
  pages_read: number
  errors: string[]
}
