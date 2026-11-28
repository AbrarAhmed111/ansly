'use client'

import type { DiscoveryBoard, DiscoveryPage, DiscoveryPosting, DiscoveryPostingDetail, DiscoveryProfile, DiscoveryRun, DiscoveryState } from '@ansly/types'
import { RefreshCw, Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { BoardsPanel } from '@/components/jobs/boards-panel'
import { DiscoveryFilters } from '@/components/jobs/discovery-filters'
import { PostingCard, type PostingBusy } from '@/components/jobs/posting-card'
import { PostingDetail } from '@/components/jobs/posting-detail'
import { Alert, Button, EmptyState, PageHeader, SearchInput, SegmentedControl, Skeleton } from '@/components/ui'
import {
  analyzeJobOutreach,
  composeJobOutreach,
  getDiscoveryPosting,
  getDiscoveryProfile,
  latestDiscoveryRun,
  listDiscoveryBoards,
  listDiscoveryPostings,
  openDiscoveryApplication,
  recordDiscoveryOutreach,
  refreshDiscovery,
  saveDiscoveryProfile,
  sendJobOutreach,
  setDiscoveryState,
} from '@/lib/api'
import { errorMessage } from '@/lib/format'
import {
  DEFAULT_SEARCH,
  STATUS_LABELS,
  emailRoute,
  needsRefresh,
  outreachJobText,
  profileFromSearch,
  searchFromProfile,
  toFilters,
  type JobSearchState,
} from '@/lib/job-discovery'

const PAGE_SIZE = 25
const STATUS_TABS = ['all', 'new', 'saved', 'clicked', 'applied', 'emailed', 'hidden'] as const
/** Most auto-emails one page visit may start. The rest wait for the next visit or a manual Email with Ansly. */
const AUTO_EMAILS_PER_VISIT = 3

export default function JobDiscoveryPage() {
  const [search, setSearch] = useState<JobSearchState>(DEFAULT_SEARCH)
  const [roles, setRoles] = useState<string[]>([])
  const [autoOutreach, setAutoOutreach] = useState(false)
  const [profileName, setProfileName] = useState('My job search')
  const [profileLoaded, setProfileLoaded] = useState(false)
  const [boards, setBoards] = useState<DiscoveryBoard[]>([])
  const [run, setRun] = useState<DiscoveryRun | null>(null)
  const [page, setPage] = useState<DiscoveryPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<Record<string, PostingBusy>>({})
  const [savingDefaults, setSavingDefaults] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detail, setDetail] = useState<DiscoveryPostingDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const attempted = useRef<Set<string>>(new Set())
  const requestSeq = useRef(0)

  const running = run?.status === 'running'

  const loadBoards = useCallback(async () => {
    try {
      setBoards(await listDiscoveryBoards())
    } catch (reason) {
      toast.error(errorMessage(reason))
    }
  }, [])

  const loadList = useCallback(async (state: JobSearchState, offset: number) => {
    const seq = ++requestSeq.current
    setLoading(true)
    setLoadError(null)
    try {
      const next = await listDiscoveryPostings(toFilters(state, { limit: PAGE_SIZE, offset }))
      if (seq !== requestSeq.current) return
      setPage((current) =>
        offset === 0 || !current ? next : { ...next, items: [...current.items, ...next.items] },
      )
    } catch (reason) {
      if (seq === requestSeq.current) setLoadError(errorMessage(reason))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [])

  const startRefresh = useCallback(async () => {
    try {
      setRun(await refreshDiscovery())
    } catch (reason) {
      toast.error(errorMessage(reason))
    }
  }, [])

  // First visit: load the saved defaults, the boards and the last run, then refresh when the data is stale.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [profile, boardList, lastRun] = await Promise.all([
          getDiscoveryProfile(),
          listDiscoveryBoards(),
          latestDiscoveryRun(),
        ])
        if (cancelled) return
        applyProfile(profile)
        setBoards(boardList)
        setRun(lastRun)
        setProfileLoaded(true)
        if (boardList.length > 0 && needsRefresh(lastRun, Date.now())) {
          const started = await refreshDiscovery()
          if (!cancelled) setRun(started)
        }
      } catch (reason) {
        if (!cancelled) {
          setLoadError(errorMessage(reason))
          setProfileLoaded(true)
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // The first visit runs once; later changes go through the filters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function applyProfile(profile: DiscoveryProfile | null) {
    if (!profile) return
    setSearch({ ...DEFAULT_SEARCH, ...searchFromProfile(profile) })
    setRoles(profile.target_roles)
    setAutoOutreach(profile.auto_outreach)
    setProfileName(profile.name)
  }

  // Filters: a short debounce, then a fresh first page.
  useEffect(() => {
    if (!profileLoaded) return
    const timer = window.setTimeout(() => void loadList(search, 0), 200)
    return () => window.clearTimeout(timer)
  }, [search, profileLoaded, loadList])

  // While a refresh runs, poll its row until it finishes (bounded), then reload results and boards.
  useEffect(() => {
    if (!running || !run) return
    let tries = 0
    const timer = window.setInterval(async () => {
      tries += 1
      try {
        const latest = await latestDiscoveryRun()
        if (latest && latest.id === run.id && latest.status !== 'running') {
          window.clearInterval(timer)
          setRun(latest)
          void loadBoards()
          void loadList(search, 0)
          const found = latest.discovered_count
          if (latest.status === 'failed') toast.error('The refresh stopped early. Try again in a few minutes.')
          else toast.success(found ? `${found} new job${found === 1 ? '' : 's'} found.` : 'No new jobs since the last refresh.')
        }
      } catch {
        // A failed poll is retried on the next tick.
      }
      if (tries > 60) window.clearInterval(timer)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [running, run, loadBoards, loadList, search])

  // Keep the "checked X ago" labels fresh without refetching anything.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const patchPosting = useCallback((id: string, change: (posting: DiscoveryPosting) => DiscoveryPosting) => {
    setPage((current) => (current ? { ...current, items: current.items.map((p) => (p.id === id ? change(p) : p)) } : current))
  }, [])

  const setBusyFor = (id: string, value: PostingBusy) => setBusy((current) => ({ ...current, [id]: value }))

  const applyState = (id: string, state: DiscoveryState) => {
    patchPosting(id, (posting) => ({ ...posting, state }))
  }

  const emailPosting = useCallback(async (posting: DiscoveryPosting) => {
    setBusyFor(posting.id, 'email')
    try {
      const full = await getDiscoveryPosting(posting.id)
      const analysis = await analyzeJobOutreach({ id: crypto.randomUUID(), job_text: outreachJobText(full) })
      if (analysis.status !== 'analyzed' && !analysis.body) {
        toast.error(analysis.error_message || 'Job Outreach could not read this listing. Use the application link instead.')
        return
      }
      const composed = await composeJobOutreach(analysis.id, 'analyze_and_send')
      let status: 'sent' | 'draft' | 'needs_review' = composed.status === 'draft' ? 'draft' : 'needs_review'
      if (composed.can_auto_send) {
        const sent = await sendJobOutreach(composed.id, { automatic: true })
        status = sent.status === 'sent' ? 'sent' : 'needs_review'
      }
      const state = await recordDiscoveryOutreach(posting.id, { outreach_id: composed.id, status })
      applyState(posting.id, state)
      if (status === 'sent') toast.success(`Emailed ${emailRoute(posting)?.email ?? 'the recruiter'} through Job Outreach.`)
      else toast(`Draft saved in Job Outreach for ${posting.company_name}. Review it there before sending.`)
    } catch (reason) {
      toast.error(errorMessage(reason))
    } finally {
      setBusyFor(posting.id, null)
    }
    // applyState reads only the stable setter; the busy setter is stable too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patchPosting])

  // Auto-outreach: recruitment addresses printed in a new listing, a few per visit, each through Job Outreach.
  useEffect(() => {
    if (!autoOutreach || !page) return
    const queue = page.items
      .filter((p) => !attempted.current.has(p.id))
      .filter((p) => emailRoute(p)?.contact_type === 'recruitment')
      .filter((p) => !p.state.hidden && p.state.outreach_status !== 'sent' && !p.state.outreach_id)
      .slice(0, AUTO_EMAILS_PER_VISIT)
    if (queue.length === 0) return
    queue.forEach((p) => attempted.current.add(p.id))
    void (async () => {
      for (const posting of queue) await emailPosting(posting)
    })()
  }, [page, autoOutreach, emailPosting])

  const applyWithAnsly = async (posting: DiscoveryPosting) => {
    // Open the tab inside the click so the browser allows it; point it at the application once the link is known.
    const tab = window.open('about:blank', '_blank')
    setBusyFor(posting.id, 'apply')
    try {
      const { url, clicked_at } = await openDiscoveryApplication(posting.id)
      if (tab) {
        tab.opener = null
        tab.location.href = url
      } else {
        toast(`Popup blocked. Open the application: ${url}`)
      }
      patchPosting(posting.id, (p) => ({
        ...p,
        state: { ...p.state, clicked_at: p.state.clicked_at ?? clicked_at },
      }))
      toast('Application opened. Ansly fills it with you in the extension; nothing is submitted without your go-ahead.')
    } catch (reason) {
      tab?.close()
      toast.error(errorMessage(reason))
    } finally {
      setBusyFor(posting.id, null)
    }
  }

  const toggleSave = async (posting: DiscoveryPosting) => {
    setBusyFor(posting.id, 'save')
    try {
      applyState(posting.id, await setDiscoveryState(posting.id, { saved: !posting.state.saved }))
    } catch (reason) {
      toast.error(errorMessage(reason))
    } finally {
      setBusyFor(posting.id, null)
    }
  }

  const hide = async (posting: DiscoveryPosting) => {
    setBusyFor(posting.id, 'hide')
    try {
      await setDiscoveryState(posting.id, { hidden: true })
      if (search.status !== 'hidden') {
        setPage((current) =>
          current ? { ...current, total: Math.max(0, current.total - 1), items: current.items.filter((p) => p.id !== posting.id) } : current,
        )
      } else {
        applyState(posting.id, { ...posting.state, hidden: true, statuses: [...posting.state.statuses, 'hidden'] })
      }
      toast.success('Hidden. Find it again under Hidden.')
    } catch (reason) {
      toast.error(errorMessage(reason))
    } finally {
      setBusyFor(posting.id, null)
    }
  }

  const openDetail = async (id: string) => {
    setDetailId(id)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    try {
      setDetail(await getDiscoveryPosting(id))
    } catch (reason) {
      setDetailError(errorMessage(reason))
    } finally {
      setDetailLoading(false)
    }
  }

  const saveDefaults = async () => {
    setSavingDefaults(true)
    try {
      const saved = await saveDiscoveryProfile({
        ...profileFromSearch(search, { name: profileName, target_roles: roles, auto_outreach: autoOutreach }),
      })
      setProfileName(saved.name)
      toast.success('Saved. These filters open by default next time.')
    } catch (reason) {
      toast.error(errorMessage(reason))
    } finally {
      setSavingDefaults(false)
    }
  }

  const counts = page?.status_counts
  const tabOptions = STATUS_TABS.map((value) => ({
    value,
    label: counts && value !== 'all' ? `${STATUS_LABELS[value]} ${counts[value] ?? 0}` : STATUS_LABELS[value],
  }))
  const items = page?.items ?? []
  const hasMore = page ? items.length < page.total : false

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        eyebrow="Jobs"
        title="Job Discovery"
        description="Jobs from the company boards you add, scored against your profile. Filter by work mode, region, visa and keywords. Apply yourself, or let Ansly email a recruiter."
        actions={
          <Button variant="secondary" icon={RefreshCw} loading={running} disabled={boards.length === 0 || running}
            onClick={() => void startRefresh()}>
            {running ? 'Refreshing…' : 'Refresh now'}
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        <aside className="lg:sticky lg:top-6 lg:self-start">
          <DiscoveryFilters
            state={search}
            onChange={setSearch}
            roles={roles}
            onRolesChange={setRoles}
            autoOutreach={autoOutreach}
            onAutoOutreachChange={setAutoOutreach}
            onSaveDefaults={() => void saveDefaults()}
            saving={savingDefaults}
          />
        </aside>

        <section className="min-w-0 space-y-6">
          <BoardsPanel boards={boards} now={now} onAdded={(board) => setBoards((current) => [...current, board])} />

          <div className="flex flex-wrap items-center gap-3">
            <SearchInput value={search.q} onChange={(q) => setSearch({ ...search, q })} icon={Search}
              placeholder="Search title, company or description" className="min-w-[220px] flex-1" />
          </div>

          <SegmentedControl
            label="Job status"
            options={tabOptions}
            value={search.status}
            onChange={(status) => setSearch({ ...search, status })}
            size="sm"
          />

          {run && run.status !== 'running' && (
            <p className="text-caption text-muted">
              Last refresh: {run.completed_at ? new Date(run.completed_at).toLocaleString() : 'not finished'} · {run.discovered_count} new ·{' '}
              {run.expired_count} no longer listed
              {run.errors_count > 0 && ` · ${run.errors_count} board${run.errors_count === 1 ? '' : 's'} could not be read`}
            </p>
          )}

          {loadError && <Alert tone="danger">{loadError}</Alert>}

          {!page && loading && (
            <div className="space-y-4">
              <Skeleton className="h-40 w-full" />
              <Skeleton className="h-40 w-full" />
            </div>
          )}

          {page && (
            <p className="text-caption text-muted" aria-live="polite">
              {page.total} {page.total === 1 ? 'job' : 'jobs'} match
            </p>
          )}

          {page && page.total === 0 && !loading && (
            <EmptyState
              icon={Search}
              title={boards.length === 0 ? 'Add a company job board' : 'No jobs match these filters'}
              description={
                boards.length === 0
                  ? 'Paste a Greenhouse, Lever or Ashby board link above. Ansly reads its public roles and scores them against your profile.'
                  : 'Loosen a filter, or refresh to look for new listings.'
              }
            />
          )}

          <div className="space-y-4">
            {items.map((posting) => (
              <PostingCard
                key={posting.id}
                posting={posting}
                busy={busy[posting.id] ?? null}
                onOpen={() => void openDetail(posting.id)}
                onApply={() => void applyWithAnsly(posting)}
                onEmail={() => void emailPosting(posting)}
                onToggleSave={() => void toggleSave(posting)}
                onHide={() => void hide(posting)}
              />
            ))}
          </div>

          {hasMore && (
            <div className="flex justify-center">
              <Button variant="secondary" loading={loading} onClick={() => void loadList(search, items.length)}>
                Show more
              </Button>
            </div>
          )}
        </section>
      </div>

      <PostingDetail
        open={detailId !== null}
        onClose={() => setDetailId(null)}
        detail={detail}
        loading={detailLoading}
        error={detailError}
      />
    </div>
  )
}
