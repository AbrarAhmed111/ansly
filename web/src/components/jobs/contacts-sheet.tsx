'use client'

import type { DirectContact, DirectContactsResult, DiscoveryPosting } from '@ansly/types'
import {
  BadgeCheck,
  Bookmark,
  BookmarkCheck,
  Copy,
  ExternalLink,
  Globe,
  Linkedin,
  Mail,
  RefreshCw,
  Send,
  UserSearch,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { Sheet } from '@/components/dialog'
import { Alert, Badge, Button, EmptyState, IconButton, SkeletonText } from '@/components/ui'
import { findDirectContacts, getDirectContacts, setDirectContactAction } from '@/lib/api'
import { errorMessage } from '@/lib/format'
import { timeAgo } from '@/lib/job-discovery'

const TYPE_LABELS: Record<DirectContact['contact_type'], string> = {
  direct_recruiter: 'Direct recruiter',
  hiring_manager: 'Hiring manager',
  talent_hr: 'Talent / HR',
  careers_email: 'Careers inbox',
  founder: 'Founder / CEO',
  general_contact: 'General company contact',
}
const EMAIL_LABELS: Record<DirectContact['email_status'], string> = {
  official_site: 'On the company site',
  public_listing: 'Publicly listed',
  none: 'No email found',
}
const SOURCE_LABELS: Record<DirectContact['sources'][number]['kind'], string> = {
  job_listing: 'This job listing',
  official_site: 'Company website',
  linkedin_profile: 'LinkedIn profile',
  linkedin_post: 'LinkedIn post',
  web: 'Web page',
}
const CONFIDENCE_TONE = { high: 'success', medium: 'accent', low: 'warning' } as const
const ERROR_TEXT: Record<string, string> = {
  search_rate_limited: 'The search service is busy; some searches were skipped.',
  search_key_rejected: 'The search API key was rejected; only the company website was read.',
  search_out_of_credits: 'The search API has no credits left; only the company website was read.',
  search_failed: 'Some searches failed.',
  search_unreachable: 'The search service could not be reached.',
  searxng_json_disabled: 'SearXNG refused JSON results; add json to search.formats in its settings.yml.',
  site_unreachable: 'The company website could not be read.',
  unexpected: 'Research stopped early.',
}
const POLL_MS = 2500
const POLL_LIMIT = 80 // about 3 minutes

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(done)
  } catch {
    toast.error('Copy failed. Select the text and copy it instead.')
  }
}

function ContactRow({
  contact,
  onSave,
  onVerify,
  onEmail,
}: {
  contact: DirectContact
  onSave: () => void
  onVerify: () => void
  onEmail: (email: string) => void
}) {
  const title = contact.name || (contact.contact_type === 'careers_email' ? 'Recruitment team' : contact.email) || 'Contact'
  return (
    <li className="rounded-lg border border-border p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-title">{title}</p>
          {contact.role && <p className="text-body-sm text-muted">{contact.role}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton icon={contact.saved ? BookmarkCheck : Bookmark} label={contact.saved ? 'Saved' : 'Save contact'}
            onClick={onSave} aria-pressed={contact.saved} />
          <IconButton icon={BadgeCheck} label={contact.verified_by_user ? 'Marked verified' : 'Mark as verified'}
            onClick={onVerify} aria-pressed={contact.verified_by_user}
            className={contact.verified_by_user ? 'text-success' : undefined} />
        </div>
      </div>

      <div className="mt-2 flex flex-wrap gap-1.5">
        <Badge tone="accent">{TYPE_LABELS[contact.contact_type]}</Badge>
        <Badge tone={CONFIDENCE_TONE[contact.confidence]}>{contact.confidence} confidence</Badge>
        {contact.verified_by_user && <Badge tone="success">Verified by you</Badge>}
        {contact.relevant_to_role && <Badge tone="success">Linked to this role</Badge>}
        {contact.flags.includes('possibly_former') && <Badge tone="warning">May have left the company</Badge>}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-body-sm">
        {contact.email ? (
          <>
            <Mail className="size-4 text-muted" aria-hidden />
            <span className="font-medium">{contact.email}</span>
            <span className="text-caption text-subtle">· {EMAIL_LABELS[contact.email_status]}</span>
            <IconButton icon={Copy} label="Copy email" onClick={() => void copy(contact.email!, 'Email copied.')} />
            <Button size="sm" variant="secondary" icon={Send} onClick={() => onEmail(contact.email!)}>
              Email with Ansly
            </Button>
          </>
        ) : (
          <span className="text-caption text-muted">No email address is published for this person.</span>
        )}
        {contact.linkedin_url && (
          <a href={contact.linkedin_url} target="_blank" rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-accent hover:underline">
            <Linkedin className="size-4" aria-hidden /> LinkedIn
          </a>
        )}
      </div>

      <p className="mt-2 text-caption text-muted">{contact.reason}</p>

      {contact.sources.length > 0 && (
        <details className="mt-2 text-caption">
          <summary className="cursor-pointer text-subtle hover:text-fg">
            {contact.sources.length} source{contact.sources.length === 1 ? '' : 's'}
          </summary>
          <ul className="mt-1.5 space-y-1.5">
            {contact.sources.map((source) => (
              <li key={source.url}>
                <a href={source.url} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-accent hover:underline">
                  <ExternalLink className="size-3" aria-hidden /> {SOURCE_LABELS[source.kind]}
                </a>
                {source.excerpt && <p className="mt-0.5 line-clamp-2 text-subtle">“{source.excerpt}”</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  )
}

/** "Find Direct Contact" for one job: starts (or reuses) research, polls while it runs, lists ranked contacts. */
export function ContactsSheet({
  posting,
  onClose,
  onEmail,
}: {
  posting: DiscoveryPosting | null
  onClose: () => void
  onEmail: (posting: DiscoveryPosting, email: string) => void
}) {
  const [result, setResult] = useState<DirectContactsResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const pollRef = useRef<number | null>(null)
  const id = posting?.id

  const stopPolling = () => {
    if (pollRef.current) window.clearInterval(pollRef.current)
    pollRef.current = null
  }

  const poll = useCallback((postingId: string) => {
    stopPolling()
    let tries = 0
    pollRef.current = window.setInterval(async () => {
      tries += 1
      try {
        const next = await getDirectContacts(postingId)
        setResult(next)
        if (next.status !== 'running' || tries > POLL_LIMIT) stopPolling()
      } catch {
        // A failed poll is retried on the next tick.
      }
    }, POLL_MS)
  }, [])

  const start = useCallback(async (postingId: string, refresh = false) => {
    setStarting(true)
    setError(null)
    try {
      const next = await findDirectContacts(postingId, refresh)
      setResult(next)
      if (next.status === 'running') poll(postingId)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setStarting(false)
    }
  }, [poll])

  useEffect(() => {
    setResult(null)
    if (id) void start(id)
    return stopPolling
  }, [id, start])

  const act = async (contact: DirectContact, change: { saved?: boolean; verified?: boolean }) => {
    if (!posting) return
    // Optimistic: show the change at once, undo it if the server says no.
    const apply = (c: DirectContact, saved: boolean, verified: boolean) =>
      setResult((current) => current && {
        ...current,
        contacts: current.contacts.map((x) => (x.key === c.key ? { ...x, saved, verified_by_user: verified } : x)),
      })
    apply(contact, change.saved ?? contact.saved, change.verified ?? contact.verified_by_user)
    try {
      await setDirectContactAction(posting.id, {
        contact_key: contact.key,
        contact: contact as unknown as Record<string, unknown>,
        ...change,
      })
    } catch (reason) {
      apply(contact, contact.saved, contact.verified_by_user)
      toast.error(errorMessage(reason))
    }
  }

  const contacts = result?.contacts ?? []
  const emails = Array.from(new Set(contacts.map((c) => c.email).filter((e): e is string => Boolean(e))))
  const running = result?.status === 'running' || starting
  const website = result?.website ?? posting?.company_website ?? null
  const canRefresh = Boolean(result?.searched_at) && Date.now() - Date.parse(result!.searched_at!) > 60 * 60 * 1000

  return (
    <Sheet
      open={posting !== null}
      onClose={() => {
        stopPolling()
        onClose()
      }}
      title={posting ? `${posting.company_name}: direct contacts` : 'Direct contacts'}
      description={posting?.title}
      footer={
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" icon={Copy} disabled={emails.length === 0}
            onClick={() => void copy(emails.join(', '), `${emails.length} email${emails.length === 1 ? '' : 's'} copied.`)}>
            Copy all emails
          </Button>
          <Button variant="ghost" icon={RefreshCw} disabled={!canRefresh || running}
            title={canRefresh ? 'Search again for newer information' : 'Results are less than an hour old'}
            onClick={() => posting && void start(posting.id, true)}>
            Search again
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {website && (
          <a href={website} target="_blank" rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-body-sm text-accent hover:underline">
            <Globe className="size-4" aria-hidden /> {website.replace(/^https?:\/\//, '')}
          </a>
        )}

        {error && <Alert tone="danger">{error}</Alert>}

        {running && (
          <div className="space-y-2" aria-live="polite">
            <p className="text-body-sm text-muted">
              Researching {posting?.company_name}: its careers and contact pages, recruiters, hiring managers and public
              hiring posts. Contacts appear as soon as they&apos;re found.
            </p>
            {contacts.length === 0 && <SkeletonText lines={5} />}
          </div>
        )}

        {result && result.status !== 'running' && (
          <p className="text-caption text-subtle">
            Checked {timeAgo(result.searched_at, Date.now())} · {result.queries_used} searches · {result.pages_read} company
            pages read
          </p>
        )}

        {result && !result.search_enabled && result.status !== 'running' && (
          <Alert tone="warning" title="Company website only">
            Web search isn&apos;t set up on the server, so Ansly read only {posting?.company_name}&apos;s own site and
            this listing. Set SEARXNG_URL (free, self-hosted), SERPER_API_KEY or BRAVE_SEARCH_API_KEY on the API to find
            recruiters and LinkedIn hiring posts too.
          </Alert>
        )}

        {result?.errors.filter((e) => ERROR_TEXT[e]).map((e) => (
          <Alert key={e} tone="warning">{ERROR_TEXT[e]}</Alert>
        ))}

        {result && !running && contacts.length === 0 && (
          <EmptyState
            icon={UserSearch}
            title="No public contact found"
            description="Nothing published names a recruiter or a hiring address for this company. Apply through the listing; it is the official route."
          />
        )}

        {contacts.length > 0 && (
          <ul className="space-y-3">
            {contacts.map((contact) => (
              <ContactRow
                key={contact.key}
                contact={contact}
                onSave={() => void act(contact, { saved: !contact.saved })}
                onVerify={() => void act(contact, { verified: !contact.verified_by_user })}
                onEmail={(email) => posting && onEmail(posting, email)}
              />
            ))}
          </ul>
        )}

        <p className="text-caption text-subtle">
          Only publicly published information, with its source. Ansly never guesses an email address; check before you
          send.
        </p>
      </div>
    </Sheet>
  )
}
