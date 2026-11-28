import type { DiscoveryPosting, DiscoveryPostingDetail, DiscoveryProfile, DiscoveryRun } from '@ansly/types'
import {
  DEFAULT_SEARCH,
  activeFilterCount,
  canBulkEmail,
  emailRoute,
  needsRefresh,
  outreachJobText,
  profileFromSearch,
  searchFromProfile,
  toFilters,
} from '@/lib/job-discovery'

const NOW = Date.parse('2026-11-29T12:00:00Z')

function run(overrides: Partial<DiscoveryRun>): DiscoveryRun {
  return {
    id: 'r1',
    status: 'completed',
    boards_checked: 1,
    discovered_count: 0,
    updated_count: 0,
    expired_count: 0,
    duplicates_skipped: 0,
    errors_count: 0,
    started_at: '2026-11-29T11:00:00Z',
    completed_at: '2026-11-29T11:01:00Z',
    summary: {},
    ...overrides,
  }
}

function posting(contacts: DiscoveryPosting['contacts']): Pick<DiscoveryPosting, 'contacts'> {
  return { contacts }
}

const CONTACT = (email: string, contact_type: 'recruitment' | 'general_company_contact') => ({
  email,
  contact_type,
  verification_status: 'source_field_only',
  discovery_method: 'listing_text',
})

describe('toFilters', () => {
  it('turns the default search into an unfiltered query with paging', () => {
    const filters = toFilters(DEFAULT_SEARCH, { limit: 25, offset: 50 })
    expect(filters.status).toBeUndefined()
    expect(filters.visa).toBe('any')
    expect(filters.limit).toBe(25)
    expect(filters.offset).toBe(50)
    expect(filters.q).toBeUndefined()
  })

  it('sends one status tab and trims free text', () => {
    const filters = toFilters({ ...DEFAULT_SEARCH, status: 'applied', q: '  react  ', company: ' Acme ' })
    expect(filters.status).toEqual(['applied'])
    expect(filters.q).toBe('react')
    expect(filters.company).toBe('Acme')
  })
})

describe('profile round trip', () => {
  it('keeps the filter fields the profile stores', () => {
    const state = {
      ...DEFAULT_SEARCH,
      workModes: ['remote' as const],
      regions: ['asia' as const, 'pakistan' as const],
      excludeRegions: ['europe' as const],
      includeUnknownRegion: true,
      visa: 'no_authorization_required' as const,
      include: ['python'],
      exclude: ['php'],
    }
    const profile = profileFromSearch(state, { name: 'Remote Asia', target_roles: ['Backend Engineer'] })
    expect(profile.regions).toEqual(['asia', 'pakistan'])
    expect(profile.auto_outreach).toBe(false)
    const back = searchFromProfile(profile as DiscoveryProfile)
    expect(back.workModes).toEqual(['remote'])
    expect(back.excludeRegions).toEqual(['europe'])
    expect(back.includeUnknownRegion).toBe(true)
    expect(back.visa).toBe('no_authorization_required')
  })

  it('reads nothing when there is no saved profile', () => {
    expect(searchFromProfile(null)).toEqual({})
  })
})

describe('activeFilterCount', () => {
  it('counts only filters that narrow the list', () => {
    expect(activeFilterCount(DEFAULT_SEARCH)).toBe(0)
    expect(activeFilterCount({ ...DEFAULT_SEARCH, workModes: ['remote', 'hybrid'], visa: 'sponsorship_offered' })).toBe(3)
    expect(activeFilterCount({ ...DEFAULT_SEARCH, sort: 'newest' })).toBe(0)
  })
})

describe('needsRefresh', () => {
  it('refreshes when there was never a run or the last one is old', () => {
    expect(needsRefresh(null, NOW)).toBe(true)
    expect(needsRefresh(run({ completed_at: '2026-11-29T01:00:00Z' }), NOW)).toBe(true)
    expect(needsRefresh(run({ completed_at: '2026-11-29T10:00:00Z' }), NOW)).toBe(false)
  })

  it('leaves a live refresh alone but retries one with a stale heartbeat', () => {
    expect(
      needsRefresh(
        run({ status: 'running', completed_at: null, summary: { heartbeat_at: '2026-11-29T11:59:00Z' } }),
        NOW,
      ),
    ).toBe(false)
    expect(
      needsRefresh(
        run({ status: 'running', completed_at: null, started_at: '2026-11-29T11:55:00Z' }),
        NOW,
      ),
    ).toBe(true)
  })
})

describe('emailRoute', () => {
  it('prefers the recruitment address over a general company address', () => {
    const route = emailRoute(posting([
      CONTACT('hello@acme.io', 'general_company_contact'),
      CONTACT('jobs@acme.io', 'recruitment'),
    ]))
    expect(route?.email).toBe('jobs@acme.io')
  })

  it('returns null when the listing prints no address', () => {
    expect(emailRoute(posting([]))).toBeNull()
  })
})

describe('outreachJobText', () => {
  it('leads with title, company and location, then the full description', () => {
    const detail = {
      title: 'Backend Engineer',
      company_name: 'Acme',
      location: 'Remote - Asia',
      description: 'Send your CV to jobs@acme.io',
    } as DiscoveryPostingDetail
    expect(outreachJobText(detail)).toBe('Backend Engineer\nAcme\nRemote - Asia\n\nSend your CV to jobs@acme.io')
  })
})

describe('canBulkEmail', () => {
  const state = { statuses: [], saved: false, hidden: false, clicked_at: null, applied_at: null, outreach_id: null,
    outreach_status: null, outreach_sent_at: null, notes: null } as DiscoveryPosting['state']

  it('allows only listed addresses that were not emailed or hidden', () => {
    const contacts = [CONTACT('jobs@acme.io', 'recruitment')]
    expect(canBulkEmail({ contacts, state })).toBe(true)
    expect(canBulkEmail({ contacts: [], state })).toBe(false)
    expect(canBulkEmail({ contacts, state: { ...state, outreach_status: 'sent' } })).toBe(false)
    expect(canBulkEmail({ contacts, state: { ...state, hidden: true } })).toBe(false)
    expect(canBulkEmail({ contacts, state: { ...state, outreach_status: 'needs_review' } })).toBe(true)
  })
})
