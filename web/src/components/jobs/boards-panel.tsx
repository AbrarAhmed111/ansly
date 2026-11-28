'use client'

import type { DiscoveryBoard } from '@ansly/types'
import { CheckCircle2, CircleAlert, ExternalLink, Plus } from 'lucide-react'
import { useState } from 'react'
import { Alert, Badge, Button, Card, Field, Input } from '@/components/ui'
import { addDiscoveryBoard } from '@/lib/api'
import { errorMessage } from '@/lib/format'
import { timeAgo } from '@/lib/job-discovery'

const PROVIDER_NAMES: Record<DiscoveryBoard['provider'], string> = {
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  ashby: 'Ashby',
}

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

  const add = async () => {
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const board = await addDiscoveryBoard({ url: url.trim(), company_name: company.trim() })
      onAdded(board)
      setUrl('')
      setCompany('')
      setNotice(`${board.company_name} is on your boards. Its open roles are being read now.`)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="space-y-4">
      <div>
        <h2 className="text-h5">Company job boards</h2>
        <p className="mt-1 text-caption text-muted">
          Ansly reads public Greenhouse, Lever and Ashby boards. Add the link to a company&apos;s job board. Discovery
          covers the boards listed here, not every employer.
        </p>
      </div>

      {boards.length === 0 ? (
        <p className="text-body text-muted">No boards yet. Add one below to start discovering roles.</p>
      ) : (
        <ul className="divide-y divide-border">
          {boards.map((board) => (
            <li key={board.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-body font-medium">{board.company_name}</p>
                <p className="text-caption text-subtle">
                  {PROVIDER_NAMES[board.provider]} · checked {timeAgo(board.last_checked_at, now)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {board.verification_status === 'failing' ? (
                  <Badge tone="warning">
                    <CircleAlert className="mr-1 size-3" aria-hidden />
                    {board.last_error_code === 'rate_limited' ? 'Rate limited' : 'Not reachable'}
                  </Badge>
                ) : (
                  <Badge tone="success">
                    <CheckCircle2 className="mr-1 size-3" aria-hidden />
                    {board.verification_status === 'verified' ? 'Verified' : 'Checking'}
                  </Badge>
                )}
                {board.careers_url && (
                  <a href={board.careers_url} target="_blank" rel="noreferrer" className="text-subtle hover:text-fg"
                    aria-label={`Open ${board.company_name}'s board`}>
                    <ExternalLink className="size-4" aria-hidden />
                  </a>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-3 border-t border-border pt-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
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
    </Card>
  )
}
