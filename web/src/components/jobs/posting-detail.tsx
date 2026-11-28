'use client'

import type { DiscoveryPostingDetail } from '@ansly/types'
import { ExternalLink } from 'lucide-react'
import { Sheet } from '@/components/dialog'
import { Alert, Badge, Button, SkeletonText } from '@/components/ui'
import { MATCH_LABELS, WORK_MODE_LABELS, postedLabel, regionSummary, scoreTone } from '@/lib/job-discovery'

export function PostingDetail({
  open,
  onClose,
  detail,
  loading,
  error,
}: {
  open: boolean
  onClose: () => void
  detail: DiscoveryPostingDetail | null
  loading: boolean
  error: string | null
}) {
  return (
    <Sheet open={open} onClose={onClose} title={detail?.title ?? 'Job'} description={detail?.company_name}
      footer={
        detail ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" icon={ExternalLink} onClick={() => window.open(detail.application_url || detail.canonical_url, '_blank', 'noopener,noreferrer')}>
              Open application
            </Button>
            <Button variant="ghost" icon={ExternalLink} onClick={() => window.open(detail.canonical_url, '_blank', 'noopener,noreferrer')}>
              Original listing
            </Button>
          </div>
        ) : null
      }>
      {error && <Alert tone="danger">{error}</Alert>}
      {loading && !detail && <SkeletonText lines={6} />}
      {detail && (
        <div className="space-y-5">
          <div className="flex flex-wrap gap-1.5">
            <Badge tone={scoreTone(detail.match_category)}>
              {detail.score} · {MATCH_LABELS[detail.match_category]}
            </Badge>
            {detail.work_mode !== 'unknown' && <Badge>{WORK_MODE_LABELS[detail.work_mode]}</Badge>}
            <Badge tone={detail.regions.length ? 'accent' : 'neutral'}>{regionSummary(detail.regions)}</Badge>
            <Badge>{postedLabel(detail)}</Badge>
            {detail.listing_status === 'expired' && <Badge tone="warning">No longer listed</Badge>}
          </div>

          <section>
            <h3 className="mb-1 text-caption font-medium uppercase tracking-wide text-muted">Why it fits</h3>
            <p className="text-body">{detail.reason}</p>
            {detail.matched_skills.length > 0 && <p className="mt-2 text-body">Matches: {detail.matched_skills.join(', ')}</p>}
            {detail.missing_skills.length > 0 && (
              <p className="mt-1 text-body text-muted">Not on your profile: {detail.missing_skills.join(', ')}</p>
            )}
          </section>

          <section>
            <h3 className="mb-1 text-caption font-medium uppercase tracking-wide text-muted">Contact routes</h3>
            {detail.contacts.length === 0 ? (
              <p className="text-body text-muted">
                No email address is printed in this listing. The application link is the way to apply.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {detail.contacts.map((contact) => (
                  <li key={contact.email} className="text-body">
                    <span className="font-medium">{contact.email}</span>{' '}
                    <span className="text-caption text-muted">
                      {contact.contact_type === 'recruitment' ? 'recruitment' : 'general company contact'} · printed in the listing
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3 className="mb-1 text-caption font-medium uppercase tracking-wide text-muted">Listing</h3>
            <p className="whitespace-pre-line text-body text-fg">{detail.description || 'The board did not include a description.'}</p>
          </section>
        </div>
      )}
    </Sheet>
  )
}
