'use client'

import type { DiscoveryBoard } from '@ansly/types'
import { ChevronDown, CircleAlert, Plus } from 'lucide-react'
import { useState } from 'react'
import { Alert, Badge, Button, Card, Field, Input } from '@/components/ui'
import { addDiscoveryBoard } from '@/lib/api'
import { errorMessage } from '@/lib/format'
import { timeAgo } from '@/lib/job-discovery'

const PROVIDER_NAMES: Record<DiscoveryBoard['provider'], string> = {
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  ashby: 'Ashby',
  remoteok: 'Remote OK',
  remotive: 'Remotive',
  himalayas: 'Himalayas',
  jobicy: 'Jobicy',
  arbeitnow: 'Arbeitnow',
  weworkremotely: 'We Work Remotely',
  workingnomads: 'Working Nomads',
  hackernews: 'Hacker News',
  getonboard: 'GetOnBoard',
}

/** Where Discovery reads jobs from. Everything here is automatic; adding a company board is optional. */
export function BoardsPanel({
  boards,
  now,
  onAdded,
}: {
  boards: DiscoveryBoard[]
  now: number
  onAdded: (board: DiscoveryBoard) => void
}) {
  const [url, setUrl] = useState('')
  const [company, setCompany] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const feeds = boards.filter((b) => b.source_kind === 'job_feed')
  const companies = boards.filter((b) => b.source_kind !== 'job_feed')
  const failing = boards.filter((b) => b.verification_status === 'failing')
  const lastChecked = boards
    .map((b) => b.last_checked_at)
    .filter((v): v is string => Boolean(v))
    .sort()
    .at(-1) ?? null

  const add = async () => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const board = await addDiscoveryBoard({ url: url.trim(), company_name: company.trim() })
      onAdded(board)
      setUrl('')
      setCompany('')
      setNotice(`${board.company_name} added. Its open roles are in your results now.`)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-title">Sources</h2>
          <p className="mt-1 text-caption text-muted">
            {feeds.map((f) => PROVIDER_NAMES[f.provider] ?? f.company_name).join(', ') || 'Job feeds'} and {companies.length} company career
            boards. {lastChecked ? `Checked automatically, ${timeAgo(lastChecked, now)}.` : 'Checked automatically once a refresh runs.'} The same job found on two sources is shown once.
          </p>
        </div>
        {failing.length > 0 && (
          <Badge tone="warning">
            <CircleAlert className="mr-1 size-3" aria-hidden />
            {failing.length} not reachable right now
          </Badge>
        )}
      </div>

      <details className="group rounded-lg border border-border">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-body-sm font-medium">
          Add a company board (optional)
          <ChevronDown className="size-4 transition group-open:rotate-180" aria-hidden />
        </summary>
        <div className="space-y-3 border-t border-border p-3">
          <p className="text-caption text-muted">
            Only for a company Ansly doesn&apos;t cover yet. Paste its Greenhouse, Lever or Ashby job board link.
          </p>
          <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <Field label="Job board link" htmlFor="board-url" help="e.g. https://jobs.lever.co/company">
              <Input id="board-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
            </Field>
            <Field label="Company" htmlFor="board-company">
              <Input id="board-company" value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Company name" />
            </Field>
            <Button icon={Plus} loading={saving} disabled={!url.trim() || !company.trim()} onClick={() => void add()}>
              Add board
            </Button>
          </div>
          {error && <Alert tone="danger">{error}</Alert>}
          {notice && <Alert tone="success">{notice}</Alert>}
          {companies.length > 0 && (
            <p className="text-caption text-subtle">
              Company boards: {companies.map((b) => b.company_name).sort((a, b) => a.localeCompare(b)).join(', ')}
            </p>
          )}
        </div>
      </details>
    </Card>
  )
}
