import type { Experience, Profile, ProfileValues } from '@ansly/types'
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config'

/** City from a location like "Berlin, Germany" or "Austin, TX". "Remote" isn't a city. */
function cityOf(location: string | null): string | undefined {
  const first = location?.split(',')[0]?.trim()
  return first && !/^remote\b/i.test(first) ? first : undefined
}

/** What Ansly fills into `profile` fields, straight from the profile (no LLM). */
export function profileValues(profile: Profile | null, experiences: Experience[] = []): ProfileValues {
  if (!profile) return {}
  const name = profile.full_name?.trim() || undefined
  const parts = name?.split(/\s+/) ?? []
  const current = experiences.find((e) => e.is_current) ?? null
  const values: ProfileValues = {
    full_name: name,
    first_name: parts.length > 1 ? parts.slice(0, -1).join(' ') : name,
    last_name: parts.length > 1 ? parts.at(-1) : undefined,
    email: profile.email ?? undefined,
    date_of_birth: profile.date_of_birth ?? undefined,
    gender: profile.gender ?? undefined,
    phone: profile.phone ?? undefined,
    location: profile.location ?? undefined,
    city: cityOf(profile.location),
    headline: profile.headline ?? undefined,
    linkedin: profile.links?.linkedin,
    github: profile.links?.github,
    website: profile.links?.website ?? profile.links?.portfolio,
    portfolio: profile.links?.portfolio ?? profile.links?.website,
    current_company: current?.company,
    current_title: current?.title ?? profile.headline ?? undefined,
    work_authorization: profile.work_authorization ?? undefined,
    requires_sponsorship: profile.requires_sponsorship == null ? undefined : (profile.requires_sponsorship ? 'Yes' : 'No'),
    notice_period: profile.notice_period ?? undefined,
    salary_expectation: profile.salary_expectation ?? undefined,
    willing_to_relocate: profile.willing_to_relocate == null ? undefined : (profile.willing_to_relocate ? 'Yes' : 'No'),
    preferred_work_mode: profile.preferred_work_mode ?? undefined,
  }
  return Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'string' && v.trim())) as ProfileValues
}

/** Reads the user's own profile row and current role (row-level security scopes it to them). */
export async function fetchProfileValues(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<ProfileValues> {
  const get = async (path: string) => {
    const response = await fetchImpl(`${SUPABASE_URL}/rest/v1/${path}`, {
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) throw new Error(`Could not load your profile (${response.status})`)
    return response.json()
  }
  const [profiles, experiences] = await Promise.all([
    get('profiles?select=*&limit=1'),
    get('experiences?select=company,title,is_current&is_current=eq.true&limit=1'),
  ])
  return profileValues(profiles[0] ?? null, experiences)
}

/** Creates a short lived download URL for the current user's private profile photo. */
export async function fetchProfileAvatar(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<{ url: string; fileName: string } | null> {
  const response = await fetchImpl(`${SUPABASE_URL}/rest/v1/profiles?select=avatar_path&limit=1`, {
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) throw new Error(`Could not load your profile photo (${response.status})`)
  const [profile] = await response.json() as { avatar_path: string | null }[]
  if (!profile?.avatar_path) return null
  const signed = await fetchImpl(`${SUPABASE_URL}/storage/v1/object/sign/avatars/${profile.avatar_path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn: 120 }),
  })
  if (!signed.ok) throw new Error(`Could not access your profile photo (${signed.status})`)
  const data = await signed.json() as { signedURL: string }
  const ext = profile.avatar_path.split('.').pop()?.toLowerCase() || 'png'
  return { url: data.signedURL.startsWith('http') ? data.signedURL : `${SUPABASE_URL}/storage/v1${data.signedURL}`, fileName: `profile-photo.${ext}` }
}
