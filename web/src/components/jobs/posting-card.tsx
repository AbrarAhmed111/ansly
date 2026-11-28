'use client'

import type { DiscoveryPosting } from '@ansly/types'
import { Bookmark, BookmarkCheck, EyeOff, ExternalLink, Mail, Send, Sparkles } from 'lucide-react'
import { Badge, Button, Card, IconButton } from '@/components/ui'
import {
  MATCH_LABELS,
  WORK_MODE_LABELS,
  emailRoute,
  postedLabel,
  regionSummary,
  scoreTone,
} from '@/lib/job-discovery'

export type PostingBusy = 'email' | 'apply' | 'save' | 'hide' | null

export function PostingCard({
  posting,
  busy,
  onOpen,
  onApply,
  onEmail,
  onToggleSave,
  onHide,
}: {
  posting: DiscoveryPosting
  busy: PostingBusy
  onOpen: () => void
  onApply: () => void
  onEmail: () => void
  onToggleSave: () => void
  onHide: () => void
}) {
  const route = emailRoute(posting)
  const { state } = posting
  const visa = posting.visa_status
  const mode = posting.work_mode === 'unknown' ? null : WORK_MODE_LABELS[posting.work_mode]
  const applyTarget = posting.application_url || posting.canonical_url

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <button type="button" onClick={onOpen} className="text-left text-h5 hover:underline">
            {posting.title}
          </button>
          <p className="mt-0.5 text-body text-muted">
            {posting.company_name}
            {posting.location ? ` · ${posting.location}` : ''}
          </p>
        </div>
        <Badge tone={scoreTone(posting.match_category)}>
          {posting.score} · {MATCH_LABELS[posting.match_category]}
        </Badge>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {mode && <Badge>{mode}</Badge>}
        <Badge tone={posting.regions.length ? 'accent' : 'neutral'}>{regionSummary(posting.regions)}</Badge>
        {visa === 'sponsorship_offered' && <Badge tone="success">Sponsors visas</Badge>}
        {(visa === 'no_sponsorship' || visa === 'authorization_required') && (
          <Badge tone="warning">{visa === 'no_sponsorship' ? 'No sponsorship' : 'Work authorization required'}</Badge>
        )}
        {posting.department && <Badge>{posting.department}</Badge>}
        <span className="self-center text-caption text-subtle">
          {postedLabel(posting)} · {posting.provider}
        </span>
      </div>

      {state.statuses.some((s) => s !== 'new') && (
        <div className="flex flex-wrap gap-1.5">
          {state.saved && <Badge tone="accent">Saved</Badge>}
          {state.clicked_at && <Badge tone="accent">Clicked</Badge>}
          {state.applied_at && <Badge tone="success">Applied</Badge>}
          {state.outreach_status === 'sent' && <Badge tone="success">Emailed</Badge>}
          {state.outreach_status && state.outreach_status !== 'sent' && (
            <Badge tone="warning">Outreach: {state.outreach_status.replace('_', ' ')}</Badge>
          )}
          {state.hidden && <Badge>Hidden</Badge>}
        </div>
      )}

      {posting.matched_skills.length > 0 && (
        <p className="text-body text-fg">
          <span className="text-muted">Matches you: </span>
          {posting.matched_skills.join(', ')}
        </p>
      )}
      {posting.missing_skills.length > 0 && (
        <p className="text-caption text-muted">Not on your profile: {posting.missing_skills.join(', ')}</p>
      )}
      <p className="text-caption text-subtle">{posting.reason}</p>

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Button size="sm" icon={Sparkles} onClick={onApply} loading={busy === 'apply'} disabled={!applyTarget}>
          Apply with Ansly
        </Button>
        {route && (
          <Button size="sm" variant="secondary" icon={Send} onClick={onEmail} loading={busy === 'email'}
            disabled={state.outreach_status === 'sent'}>
            {state.outreach_status === 'sent' ? 'Emailed' : 'Email with Ansly'}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={state.saved ? BookmarkCheck : Bookmark} onClick={onToggleSave}
          loading={busy === 'save'} aria-pressed={state.saved}>
          {state.saved ? 'Saved' : 'Save'}
        </Button>
        <Button size="sm" variant="ghost" icon={ExternalLink} onClick={onOpen}>
          Details
        </Button>
        <div className="ml-auto flex items-center gap-1">
          {route && (
            <span className="inline-flex items-center gap-1 text-caption text-muted" title="Address printed in the listing">
              <Mail className="size-3.5" aria-hidden />
              {route.contact_type === 'recruitment' ? 'Recruiting' : 'Company'} address listed
            </span>
          )}
          <IconButton icon={EyeOff} label="Hide this job" onClick={onHide} disabled={busy === 'hide'} />
        </div>
      </div>
    </Card>
  )
}

