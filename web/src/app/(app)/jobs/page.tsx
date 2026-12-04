'use client'

import { clsx } from 'clsx'
import type { DiscoveryBoard, DiscoveryPage, DiscoveryPosting, DiscoveryPostingDetail, DiscoveryProfile, DiscoveryRun, DiscoveryState } from '@ansly/types'
import { ArrowUp, Columns2, Columns3, LayoutGrid, List, MailCheck, RefreshCw, Search, Send, SlidersHorizontal, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { useConfirm } from '@/components/dialog'
import { BoardsPanel } from '@/components/jobs/boards-panel'
import { DiscoveryFilters } from '@/components/jobs/discovery-filters'
import { PostingCard, type PostingBusy } from '@/components/jobs/posting-card'
import { ContactsSheet } from '@/components/jobs/contacts-sheet'
import { PostingDetail } from '@/components/jobs/posting-detail'
import { Alert, Button, EmptyState, PageHeader, SearchInput, SegmentedControl, Skeleton } from '@/components/ui'
import {
  ApiError,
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
  activeFilterCount,
  canBulkEmail,
  emailRoute,
  isStalled,
  needsRefresh,
  outreachJobText,
  profileFromSearch,
  searchFromProfile,
  toFilters,
  type JobSearchState,
} from '@/lib/job-discovery'

const PAGE_SIZE = 24
type Columns = '1' | '2' | '3' | '4'
const LAYOUTS: { value: Columns; label: string; icon: typeof List }[] = [
  { value: '1', label: 'One per row', icon: List },
  { value: '2', label: 'Two per row', icon: Columns2 },
  { value: '3', label: 'Three per row', icon: Columns3 },
  { value: '4', label: 'Four per row', icon: LayoutGrid },
]
const GRID_CLASSES: Record<Columns, string> = {
  '1': 'grid-cols-1',
  '2': 'grid-cols-1 md:grid-cols-2',
  '3': 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3',
  '4': 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4',
}
const VIEW_KEY = 'ansly.jobs.view'

/** Filters open or closed and cards per row, remembered on this device. */
function useView() {
  const [view, setView] = useState<{ filtersOpen: boolean; columns: Columns }>({ filtersOpen: true, columns: '1' })
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(VIEW_KEY) ?? 'null')
      if (saved && typeof saved.filtersOpen === 'boolean' && ['1', '2', '3', '4'].includes(saved.columns)) setView(saved)
      // No saved choice on a small screen: start with the jobs, not a full page of filters.
      else if (window.matchMedia('(max-width: 1023px)').matches) setView((current) => ({ ...current, filtersOpen: false }))
    } catch {
      // A bad saved value falls back to the default view.
    }
  }, [])
  const update = (change: Partial<typeof view>) =>
    setView((current) => {
      const next = { ...current, ...change }
      window.localStorage.setItem(VIEW_KEY, JSON.stringify(next))
      return next
    })
  return [view, update] as const
}
const STATUS_TABS = ['all', 'new', 'saved', 'clicked', 'applied', 'emailed', 'hidden'] as const
/** Largest selection one "Select all with email" gathers (the API pages 200 at a time). */
const MAX_BULK_SELECTION = 1000

type OutreachResult = 'sent' | 'draft' | 'needs_review' | 'failed'

export default function JobDiscoveryPage() {
  const [search, setSearch] = useState<JobSearchState>(DEFAULT_SEARCH)
  const [roles, setRoles] = useState<string[]>([])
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
  // Jobs picked for a bulk send, keyed by id. Kept across pages and filter changes until sent or cleared.
  const [selected, setSelected] = useState<Map<string, DiscoveryPosting>>(new Map())
  const [selecting, setSelecting] = useState(false)
  const [sending, setSending] = useState(false)
  const [confirm, confirmElement] = useConfirm()
  const [view, setView] = useView()
  const [contactsFor, setContactsFor] = useState<DiscoveryPosting | null>(null)
  const descriptions = useRef<Map<string, string>>(new Map())

  const loadDescription = useCallback(async (id: string) => {
    const known = descriptions.current.get(id)
    if (known !== undefined) return known
    const detail = await getDiscoveryPosting(id)
    descriptions.current.set(id, detail.description)
    return detail.description
  }, [])
  const requestSeq = useRef(0)
  const runCountRef = useRef(0) // the running search's discovered_count, for the "new jobs" button

  const running = run?.status === 'running'

  const loadBoards = useCallback(async () => {
    try {
      setBoards(await listDiscoveryBoards())
    } catch (reason) {
      toast.error(errorMessage(reason))
    }
  }, [])

  // Jobs the running search stored since the list was last loaded. Shown as a button, never forced into the list,
  // so nothing moves under the user while they read, save or apply.
  const [freshCount, setFreshCount] = useState(0)
  const listedAt = useRef(0) // run.discovered_count when the list was last loaded

  const loadList = useCallback(async (state: JobSearchState, offset: number) => {
    const seq = ++requestSeq.current
    const cacheKey = `ansly.jobs.list:${JSON.stringify(toFilters(state))}`
    if (offset === 0) {
      try {
        const cached = window.sessionStorage.getItem(cacheKey)
        if (cached) setPage((current) => current ?? JSON.parse(cached))
      } catch {
        // No cached page: wait for the server.
      }
    }
    setLoading(true)
    setLoadError(null)
    if (offset === 0) {
      listedAt.current = runCountRef.current
      setFreshCount(0)
    }
    try {
      const next = await listDiscoveryPostings(toFilters(state, { limit: PAGE_SIZE, offset }))
      if (seq !== requestSeq.current) return
      if (offset === 0) {
        try {
          window.sessionStorage.setItem(cacheKey, JSON.stringify(next))
        } catch {
          // Storage full or blocked: caching is only a speed-up.
        }
      }
      setPage((current) =>
        offset === 0 || !current ? next : { ...next, items: [...current.items, ...next.items] },
      )
    } catch (reason) {
      if (seq === requestSeq.current) setLoadError(errorMessage(reason))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [])

  const starting = useRef(false)
  const startRefresh = useCallback(async () => {
    if (starting.current) return // one start at a time, even if the first-visit effect runs twice
    starting.current = true
    try {
      setRun(await refreshDiscovery())
    } catch (reason) {
      toast.error(errorMessage(reason))
    } finally {
      starting.current = false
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
        // Refresh when the last run is old, or when some source has never been read (new sources, or a run that
        // stopped early), so nothing waits the full 6 hours.
        if (
          needsRefresh(lastRun, Date.now()) ||
          (lastRun?.status !== 'running' && boardList.some((b) => !b.last_checked_at))
        ) {
          await startRefresh()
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
    setProfileName(profile.name)
  }

  // Filters: a short debounce, then a fresh first page.
  useEffect(() => {
    if (!profileLoaded) return
    const timer = window.setTimeout(() => void loadList(search, 0), 200)
    return () => window.clearTimeout(timer)
  }, [search, profileLoaded, loadList])

  // While a refresh runs, jobs arrive source by source. Poll the run; the list itself only reloads when it is empty
  // (first visit). Otherwise a "Show N new jobs" button appears and the user decides when to see them.
  const searchRef = useRef(search)
  searchRef.current = search
  const itemCountRef = useRef(0)
  itemCountRef.current = page?.items.length ?? 0
  const runId = run?.id
  useEffect(() => {
    if (!running || !runId) return
    let tries = 0
    let seen = -1
    const timer = window.setInterval(async () => {
      tries += 1
      try {
        const latest = await latestDiscoveryRun()
        if (!latest || latest.id !== runId) return
        if (isStalled(latest, Date.now())) {
          // The server restarted mid-run. Start a fresh one; what the old run stored stays.
          window.clearInterval(timer)
          void startRefresh()
          return
        }
        setRun(latest)
        runCountRef.current = latest.discovered_count
        if (latest.boards_checked !== seen) {
          seen = latest.boards_checked
          if (itemCountRef.current === 0) void loadList(searchRef.current, 0)
          else setFreshCount(Math.max(0, latest.discovered_count - listedAt.current))
        }
        if (latest.status !== 'running') {
          window.clearInterval(timer)
          void loadBoards()
          if (itemCountRef.current === 0) void loadList(searchRef.current, 0)
          const found = latest.discovered_count
          if (latest.status === 'failed') toast.error('The refresh stopped early. Jobs found so far are shown.')
          else toast.success(found ? `${found.toLocaleString()} new job${found === 1 ? '' : 's'} found.` : 'No new jobs since the last refresh.')
        }
      } catch {
        // A failed poll is retried on the next tick.
      }
      if (tries > 400) window.clearInterval(timer)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [running, runId, loadBoards, loadList, startRefresh])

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

  /** One job through Job Outreach: analyze, write, then send only when Job Outreach says the send is confident. */
  const emailPosting = useCallback(async (posting: DiscoveryPosting, quiet = false, recipient?: string): Promise<OutreachResult> => {
    setBusyFor(posting.id, 'email')
    try {
      const full = await getDiscoveryPosting(posting.id)
      // A contact picked in Find Direct Contact becomes the application address Job Outreach reads.
      const jobText = outreachJobText(full) + (recipient ? `\n\nSend your application by email to ${recipient}.` : '')
      const analysis = await analyzeJobOutreach({ id: crypto.randomUUID(), job_text: jobText })
      if (analysis.status !== 'analyzed' && !analysis.body) {
        if (!quiet) {
          toast.error(analysis.error_message || 'Job Outreach could not read this listing. Use the application link instead.')
        }
        return 'failed'
      }
      const composed = await composeJobOutreach(analysis.id, 'analyze_and_send')
      let status: 'sent' | 'draft' | 'needs_review' = composed.status === 'draft' ? 'draft' : 'needs_review'
      if (composed.can_auto_send) {
        const sent = await sendJobOutreach(composed.id, { automatic: true })
        status = sent.status === 'sent' ? 'sent' : 'needs_review'
      }
      const state = await recordDiscoveryOutreach(posting.id, { outreach_id: composed.id, status })
      applyState(posting.id, state)
      if (!quiet) {
        if (status === 'sent') toast.success(`Emailed ${emailRoute(posting)?.email ?? 'the recruiter'} through Job Outreach.`)
        else toast(`Draft saved in Job Outreach for ${posting.company_name}. Review it there before sending.`)
      }
      return status
    } catch (reason) {
      if (!quiet) toast.error(errorMessage(reason))
      return 'failed'
    } finally {
      setBusyFor(posting.id, null)
    }
    // applyState reads only the stable setter; the busy setter is stable too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patchPosting])

  const toggleSelect = (posting: DiscoveryPosting, on: boolean) => {
    setSelected((current) => {
      const next = new Map(current)
      if (on) next.set(posting.id, posting)
      else next.delete(posting.id)
      return next
    })
  }

  /** Every job matching the current filters that lists an email address and was not emailed yet, across all pages. */
  const selectAllWithEmail = async () => {
    setSelecting(true)
    try {
      const picked = new Map<string, DiscoveryPosting>()
      for (let offset = 0; offset < MAX_BULK_SELECTION; offset += 200) {
        const batch = await listDiscoveryPostings({ ...toFilters(search, { limit: 200, offset }), has_email: true })
        batch.items.filter(canBulkEmail).forEach((p) => picked.set(p.id, p))
        if (offset + batch.items.length >= batch.total || batch.items.length === 0) break
      }
      setSelected(picked)
      if (picked.size === 0) toast('No job here lists an email address that has not been emailed yet.')
    } catch (reason) {
      toast.error(errorMessage(reason))
    } finally {
      setSelecting(false)
    }
  }

  const sendSelected = async () => {
    const queue = [...selected.values()].filter(canBulkEmail)
    if (queue.length === 0) return
    const ok = await confirm({
      title: `Send ${queue.length} email${queue.length === 1 ? '' : 's'}?`,
      description:
        'Each job goes through Job Outreach: it reads the listing, writes an email from your profile and attaches the matching role resume. ' +
        'An email is sent only when the recipient, the instructions and the resume match are confident; the others are saved as drafts in Job Outreach for you to review.',
      confirmLabel: `Send ${queue.length}`,
      tone: 'neutral',
    })
    if (!ok) return
    setSending(true)
    const progress = toast.loading(`Sending emails… 0 of ${queue.length}`)
    const tally: Record<OutreachResult, number> = { sent: 0, draft: 0, needs_review: 0, failed: 0 }
    try {
      for (const [index, posting] of queue.entries()) {
        tally[await emailPosting(posting, true)] += 1
        toast.loading(`Sending emails… ${index + 1} of ${queue.length}`, { id: progress })
      }
    } finally {
      setSending(false)
      setSelected(new Map())
      const review = tally.draft + tally.needs_review
      const parts = [
        `${tally.sent} sent`,
        review ? `${review} saved for review in Job Outreach` : '',
        tally.failed ? `${tally.failed} could not be processed` : '',
      ].filter(Boolean)
      toast[tally.failed && !tally.sent ? 'error' : 'success'](parts.join(' · '), { id: progress })
    }
  }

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
      // 410: the application page is gone, and the API marked the job closed. Take it off the list.
      if (reason instanceof ApiError && reason.status === 410) {
        setPage((current) =>
          current ? { ...current, total: Math.max(0, current.total - 1), items: current.items.filter((p) => p.id !== posting.id) } : current,
        )
        toggleSelect(posting, false)
      }
    } finally {
      setBusyFor(posting.id, null)
    }
  }

  // Save and Hide answer instantly: the card changes first, and the change is undone if the server refuses it.
  const toggleSave = async (posting: DiscoveryPosting) => {
    const saved = !posting.state.saved
    applyState(posting.id, {
      ...posting.state,
      saved,
      statuses: saved ? [...new Set([...posting.state.statuses, 'saved' as const])] : posting.state.statuses.filter((s) => s !== 'saved'),
    })
    try {
      applyState(posting.id, await setDiscoveryState(posting.id, { saved }))
    } catch (reason) {
      applyState(posting.id, posting.state)
      toast.error(errorMessage(reason))
    }
  }

  const hide = async (posting: DiscoveryPosting) => {
    const before = page
    toggleSelect(posting, false)
    if (search.status !== 'hidden') {
      setPage((current) =>
        current ? { ...current, total: Math.max(0, current.total - 1), items: current.items.filter((p) => p.id !== posting.id) } : current,
      )
    }
    try {
      await setDiscoveryState(posting.id, { hidden: true })
      toast.success('Hidden. Find it again under Hidden.')
    } catch (reason) {
      setPage(before)
      toast.error(errorMessage(reason))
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
        ...profileFromSearch(search, { name: profileName, target_roles: roles }),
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

  // Load the next page on its own when the "Show more" row scrolls into view; the button stays for keyboards.
  const moreRef = useRef<HTMLDivElement | null>(null)
  const nextOffset = items.length
  useEffect(() => {
    const target = moreRef.current
    if (!target || !hasMore || loading) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadList(search, nextOffset)
    }, { rootMargin: '600px 0px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [hasMore, loading, nextOffset, search, loadList])
  const emailable = items.filter(canBulkEmail)
  const allShownSelected = emailable.length > 0 && emailable.every((p) => selected.has(p.id))

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title="Job Discovery"
        description="Jobs from worldwide job feeds and hundreds of company career boards, refreshed automatically, de-duplicated, checked for closed listings, and scored against your profile."
        actions={
          <>
            <Button variant="secondary" icon={SlidersHorizontal} aria-expanded={view.filtersOpen}
              onClick={() => setView({ filtersOpen: !view.filtersOpen })}>
              {view.filtersOpen ? 'Hide filters' : `Filters${activeFilterCount(search) ? ` (${activeFilterCount(search)})` : ''}`}
            </Button>
            <Button variant="secondary" icon={RefreshCw} loading={running} disabled={running}
              onClick={() => void startRefresh()}>
              {running ? 'Refreshing…' : 'Refresh now'}
            </Button>
          </>
        }
      />

      <div className={clsx('grid gap-6', view.filtersOpen && 'lg:grid-cols-[300px_minmax(0,1fr)]')}>
        {view.filtersOpen && (
        <aside className="lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:self-start lg:overflow-y-auto">
          {profileLoaded ? (
            <DiscoveryFilters
              state={search}
              onChange={setSearch}
              roles={roles}
              onRolesChange={setRoles}
              onSaveDefaults={() => void saveDefaults()}
              saving={savingDefaults}
            />
          ) : (
            // Your saved filters are still loading: editable defaults here would be overwritten a moment later.
            <div className="space-y-5 rounded-xl border border-border bg-surface p-5 shadow-card" aria-busy="true" aria-label="Loading filters">
              <Skeleton className="h-5 w-20" />
              {[0, 1, 2].map((i) => (
                <div key={i} className="space-y-2">
                  <Skeleton className="h-3.5 w-24" />
                  <div className="flex flex-wrap gap-1.5">
                    {['w-16', 'w-20', 'w-14', 'w-24'].map((w) => <Skeleton key={w} className={clsx('h-6 rounded-full', w)} />)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </aside>
        )}

        <section className="min-w-0 space-y-6">
          {profileLoaded ? (
            <BoardsPanel boards={boards} now={now} onAdded={(board) => setBoards((current) => [...current, board])} />
          ) : (
            <div className="space-y-3 rounded-xl border border-border bg-surface p-5 shadow-card" aria-busy="true" aria-label="Loading sources">
              <Skeleton className="h-5 w-20" />
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-2/3" />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <SearchInput value={search.q} onChange={(q) => setSearch({ ...search, q })} icon={Search}
              placeholder="Search title, company or description" className="min-w-[220px] flex-1" />
            <SegmentedControl
              label="Cards per row"
              options={LAYOUTS}
              value={view.columns}
              onChange={(columns) => setView({ columns })}
              size="sm"
              iconOnly
            />
          </div>

          <SegmentedControl
            label="Job status"
            options={tabOptions}
            value={search.status}
            onChange={(status) => setSearch({ ...search, status })}
            size="sm"
          />

          {run && running && (
            <div className="space-y-1.5" aria-live="polite">
              <p className="text-caption text-muted">
                Finding jobs in the background:{' '}
                {run.summary.total_boards ? `${run.boards_checked} of ${run.summary.total_boards}` : run.boards_checked} sources read ·{' '}
                {run.discovered_count.toLocaleString()} new so far. Results update as they arrive.
              </p>
              <div className="h-1 overflow-hidden rounded-full bg-surface-muted">
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${run.summary.total_boards ? Math.min(100, (run.boards_checked / run.summary.total_boards) * 100) : 5}%` }}
                />
              </div>
            </div>
          )}

          {run && run.status !== 'running' && (
            <p className="text-caption text-muted">
              Last refresh: {run.completed_at ? new Date(run.completed_at).toLocaleString() : 'not finished'} · {run.discovered_count} new ·{' '}
              {run.expired_count.toLocaleString()} closed or no longer listed
              {run.errors_count > 0 && ` · ${run.errors_count} board${run.errors_count === 1 ? '' : 's'} could not be read`}
            </p>
          )}

          {loadError && <Alert tone="danger">{loadError}</Alert>}

          {!page && (loading || !profileLoaded) && !loadError && (
            <div className="space-y-4">
              <Skeleton className="h-40 w-full" />
              <Skeleton className="h-40 w-full" />
            </div>
          )}

          {page && (
            <div className="flex flex-wrap items-center gap-3 text-body-sm text-muted">
              <span aria-live="polite">
                {page.total} {page.total === 1 ? 'job' : 'jobs'} match
              </span>
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={allShownSelected}
                  disabled={emailable.length === 0}
                  onChange={(event) =>
                    setSelected((current) => {
                      const next = new Map(current)
                      emailable.forEach((p) => (event.target.checked ? next.set(p.id, p) : next.delete(p.id)))
                      return next
                    })
                  }
                  className="h-4 w-4 cursor-pointer rounded border-border accent-[rgb(var(--accent))]"
                />
                Select shown with email ({emailable.length})
              </label>
              <Button size="sm" variant="ghost" icon={MailCheck} loading={selecting} onClick={() => void selectAllWithEmail()}>
                Select all with email
              </Button>
            </div>
          )}

          {selected.size > 0 && (
            <div
              role="toolbar"
              aria-label="Selected jobs"
              className="sticky top-4 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-accent/30 bg-surface px-4 py-3 shadow-lg"
            >
              <span className="mr-auto text-body-sm font-medium">
                {selected.size} selected · each lists an email address
              </span>
              <Button size="sm" icon={Send} loading={sending} onClick={() => void sendSelected()}>
                Send email{selected.size === 1 ? '' : 's'} ({selected.size})
              </Button>
              <Button size="sm" variant="secondary" icon={X} disabled={sending} onClick={() => setSelected(new Map())}>
                Clear
              </Button>
            </div>
          )}

          {page && page.total === 0 && !loading && (
            <EmptyState
              icon={Search}
              title={running ? 'Finding jobs…' : 'No jobs match these filters'}
              description={
                running
                  ? 'Jobs appear here as each source is read. Your filters already apply to them.'
                  : 'Loosen a filter, or refresh to look for new listings.'
              }
              action={
                running ? undefined : activeFilterCount({ ...search, status: 'all' }) > 0 ? (
                  <Button variant="secondary" icon={X} onClick={() => setSearch({ ...DEFAULT_SEARCH, status: search.status })}>
                    Clear filters
                  </Button>
                ) : (
                  <Button variant="secondary" icon={RefreshCw} onClick={() => void startRefresh()}>
                    Refresh now
                  </Button>
                )
              }
            />
          )}

          {freshCount > 0 && (
            <div className="sticky top-4 z-10 flex justify-center">
              <Button size="sm" icon={ArrowUp} className="shadow-lg"
                onClick={() => {
                  window.scrollTo({ top: 0, behavior: 'smooth' })
                  void loadList(search, 0)
                }}>
                {freshCount.toLocaleString()} new job{freshCount === 1 ? '' : 's'} found · Show
              </Button>
            </div>
          )}

          <div
            className={clsx('grid gap-4 transition-opacity', GRID_CLASSES[view.columns], loading && items.length > 0 && 'opacity-80')}
            aria-busy={loading}
          >
            {items.map((posting) => (
              <PostingCard
                key={posting.id}
                posting={posting}
                busy={busy[posting.id] ?? null}
                compact={view.columns !== '1'}
                loadDescription={() => loadDescription(posting.id)}
                selected={canBulkEmail(posting) ? selected.has(posting.id) : undefined}
                onSelect={canBulkEmail(posting) ? (on) => toggleSelect(posting, on) : undefined}
                onOpen={() => void openDetail(posting.id)}
                onApply={() => void applyWithAnsly(posting)}
                onEmail={() => void emailPosting(posting).then(() => toggleSelect(posting, false))}
                onToggleSave={() => void toggleSave(posting)}
                onHide={() => void hide(posting)}
                onFindContact={() => setContactsFor(posting)}
              />
            ))}
          </div>

          {hasMore && (
            <div ref={moreRef} className="flex justify-center">
              <Button variant="secondary" loading={loading} onClick={() => void loadList(search, items.length)}>
                Show more ({(page!.total - items.length).toLocaleString()} left)
              </Button>
            </div>
          )}
        </section>
      </div>

      <ContactsSheet
        posting={contactsFor}
        onClose={() => setContactsFor(null)}
        onEmail={(posting, email) => void emailPosting(posting, false, email)}
      />

      <PostingDetail
        open={detailId !== null}
        onClose={() => setDetailId(null)}
        detail={detail}
        loading={detailLoading}
        error={detailError}
      />
      {confirmElement}
    </div>
  )
}
