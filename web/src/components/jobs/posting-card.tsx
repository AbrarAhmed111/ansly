'use client'

import { clsx } from 'clsx'
import type { DiscoveryPosting } from '@ansly/types'
import { Bookmark, BookmarkCheck, EyeOff, ExternalLink, Globe, Mail, Send, Sparkles, UserSearch } from 'lucide-react'
import { useState } from 'react'
import { Badge, Button, Card, IconButton, Spinner } from '@/components/ui'
import {
  MATCH_LABELS,
  WORK_MODE_LABELS,
  emailRoute,
  postedLabel,
  regionSummary,
  scoreTone,
} from '@/lib/job-discovery'

export type PostingBusy = 'email' | 'apply' | 'save' | 'hide' | null

/** The listing's description: a short preview, and the full text in place on "Show more". */
function Description({ snippet, load }: { snippet: string | null; load: () => Promise<string> }) {
  const [full, setFull] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  const toggle = async () => {
    if (open) return setOpen(false)
    if (full === null) {
      setLoading(true)
      setFailed(false)
      try {
        setFull(await load())
      } catch {
        setFailed(true)
        return
      } finally {
        setLoading(false)
      }
    }
    setOpen(true)
  }

  if (!snippet && !open) {
    return (
      <button type="button" onClick={() => void toggle()} className="self-start text-caption text-accent hover:underline">
        {loading ? 'Loading description…' : 'Show description'}
      </button>
    )
  }
  return (
    <div className="text-body-sm text-muted">
      {open && full !== null ? (
        <p className="max-h-[28rem] overflow-y-auto whitespace-pre-line pr-1 text-fg">
          {full || 'The source did not include a description.'}
        </p>
      ) : (
        <p className="line-clamp-3">{snippet}</p>
      )}
      <button type="button" onClick={() => void toggle()} disabled={loading}
        className="mt-1 inline-flex items-center gap-1.5 text-caption font-medium text-accent hover:underline">
        {loading && <Spinner className="size-3" />}
        {open ? 'Show less' : 'Show more'}
      </button>
      {failed && <span className="ml-2 text-caption text-danger">Could not load the description.</span>}
    </div>
  )
}

export function PostingCard({
  posting,
  busy,
  compact = false,
  selected,
  onSelect,
  onOpen,
  onApply,
  onEmail,
  onToggleSave,
  onHide,
  onFindContact,
  loadDescription,
}: {
  posting: DiscoveryPosting
  busy: PostingBusy
  /** Several cards per row: fewer details, the same actions. */
  compact?: boolean
  /** Undefined when this job cannot be emailed (no listed address, or already emailed). */
  selected?: boolean
  onSelect?: (selected: boolean) => void
  onOpen: () => void
  onApply: () => void
  onEmail: () => void
  onToggleSave: () => void
  onHide: () => void
  onFindContact: () => void
  loadDescription: () => Promise<string>
}) {
  const route = emailRoute(posting)
  const { state } = posting
  const visa = posting.visa_status
  const mode = posting.work_mode === 'unknown' ? null : WORK_MODE_LABELS[posting.work_mode]
  const applyTarget = posting.application_url || posting.canonical_url

  return (
    <Card className={clsx('flex h-full flex-col', compact ? 'gap-3' : 'gap-4', selected && 'border-accent/50 ring-2 ring-accent/15')}>
      <div className="flex items-start justify-between gap-3">
        {onSelect && (
          <input
            type="checkbox"
            checked={Boolean(selected)}
            onChange={(event) => onSelect(event.target.checked)}
            aria-label={`Select ${posting.title} at ${posting.company_name} for email`}
            className="mt-1.5 h-4 w-4 shrink-0 cursor-pointer rounded border-border accent-[rgb(var(--accent))]"
          />
        )}
        <div className="min-w-0 flex-1">
          <button type="button" onClick={onOpen} className={clsx('text-left hover:underline', compact ? 'text-title' : 'text-title')}>
            {posting.title}
          </button>
          <p className="mt-0.5 truncate text-body text-muted" title={posting.location ?? undefined}>
            {posting.company_website ? (
              <a href={posting.company_website} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 hover:text-fg hover:underline" title={posting.company_website}>
                {posting.company_name}
                <Globe className="size-3.5" aria-label="Company website" />
              </a>
            ) : (
              posting.company_name
            )}
            {posting.location ? ` · ${posting.location}` : ''}
          </p>
        </div>
        <Badge tone={scoreTone(posting.match_category)} className="shrink-0">
          {compact ? posting.score : `${posting.score} · ${MATCH_LABELS[posting.match_category]}`}
        </Badge>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {mode && <Badge>{mode}</Badge>}
        <Badge tone={posting.regions.length ? 'accent' : 'neutral'}>{regionSummary(posting.regions)}</Badge>
        {visa === 'sponsorship_offered' && <Badge tone="success">Sponsors visas</Badge>}
        {(visa === 'no_sponsorship' || visa === 'authorization_required') && (
          <Badge tone="warning">{visa === 'no_sponsorship' ? 'No sponsorship' : 'Work authorization required'}</Badge>
        )}
        {!compact && posting.department && <Badge>{posting.department}</Badge>}
        {state.saved && <Badge tone="accent">Saved</Badge>}
        {state.clicked_at && <Badge tone="accent">Clicked</Badge>}
        {state.applied_at && <Badge tone="success">Applied</Badge>}
        {state.outreach_status === 'sent' && <Badge tone="success">Emailed</Badge>}
        {state.outreach_status && state.outreach_status !== 'sent' && (
          <Badge tone="warning">Outreach: {state.outreach_status.replace('_', ' ')}</Badge>
        )}
        {state.hidden && <Badge>Hidden</Badge>}
      </div>

      <p className="text-caption text-subtle">
        {postedLabel(posting)} · via{' '}
        <a href={posting.canonical_url} target="_blank" rel="noopener" className="underline-offset-2 hover:underline">
          {posting.source_name || posting.provider}
        </a>
        {posting.also_listed_on.length > 0 && (
          <>
            {' '}· also on{' '}
            {posting.also_listed_on.map((link, index) => (
              <span key={link.url}>
                {index > 0 && ', '}
                <a href={link.url} target="_blank" rel="noopener" className="underline-offset-2 hover:underline">
                  {link.source_name}
                </a>
              </span>
            ))}
          </>
        )}
      </p>

      <Description snippet={posting.snippet} load={loadDescription} />

      {posting.matched_skills.length > 0 && (
        <p className="text-body-sm text-fg">
          <span className="text-muted">Matches you: </span>
          {posting.matched_skills.join(', ')}
        </p>
      )}
      {!compact && posting.missing_skills.length > 0 && (
        <p className="text-caption text-muted">Not on your profile: {posting.missing_skills.join(', ')}</p>
      )}
      {!compact && <p className="text-caption text-subtle">{posting.reason}</p>}

      <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button size="sm" icon={Sparkles} onClick={onApply} loading={busy === 'apply'} disabled={!applyTarget}>
          {compact ? 'Apply' : 'Apply with Ansly'}
        </Button>
        {route && (
          <Button size="sm" variant="secondary" icon={Send} onClick={onEmail} loading={busy === 'email'}
            disabled={state.outreach_status === 'sent'}>
            {state.outreach_status === 'sent' ? 'Emailed' : compact ? 'Email' : 'Email with Ansly'}
          </Button>
        )}
        <Button size="sm" variant="secondary" icon={UserSearch} onClick={onFindContact}>
          {compact ? 'Contact' : 'Find direct contact'}
        </Button>
        <IconButton icon={state.saved ? BookmarkCheck : Bookmark} label={state.saved ? 'Saved' : 'Save'}
          onClick={onToggleSave} disabled={busy === 'save'} aria-pressed={state.saved} />
        {!compact && (
          <Button size="sm" variant="ghost" icon={ExternalLink} onClick={onOpen}>
            Details
          </Button>
        )}
        <div className="ml-auto flex items-center gap-1">
          {route && !compact && (
            <span className="inline-flex items-center gap-1 text-caption text-muted" title="Address printed in the listing">
              <Mail className="size-3.5" aria-hidden />
              {route.contact_type === 'recruitment' ? 'Recruiting' : 'Company'} address listed
            </span>
          )}
          {route && compact && <Mail className="size-3.5 text-muted" aria-label="Email address listed" />}
          <IconButton icon={EyeOff} label="Hide this job" onClick={onHide} disabled={busy === 'hide'} />
        </div>
      </div>
    </Card>
  )
}
