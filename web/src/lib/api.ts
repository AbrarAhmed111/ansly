import type {
  AnalyzeJobRequest,
  AnalyzeJobResponse,
  JobOutreachResponse,
  RegenerateJobOutreachRequest,
  SendJobOutreachRequest,
  AnswerResponse,
  CleanupResponse,
  CleanupResult,
  CreateLeadRequest,
  EmailConnection,
  EmailDraft,
  EmailDraftListResponse,
  GeneratePreviewResponse,
  GenerateResult,
  ReplaceResumeRequest,
  ReplaceResumeResponse,
  SendPreviewResponse,
  SendResponse,
  UpdateDraftRequest,
  WriteAndSendResponse,
  CreateResumeRequest,
  CreateSavedAnswerRequest,
  GenerateAnswerRequest,
  Lead,
  LeadListResponse,
  MasterResumeResponse,
  MemoryItem,
  MemoryResponse,
  RegenerateAnswerRequest,
  ResolveConflictRequest,
  RewriteRequest,
  RewriteResponse,
  UpdateMemoryRequest,
  ResumeListResponse,
  ResumeRecord,
  SavedAnswer,
  SaveMissingRequest,
  SaveMissingResponse,
  TrackEventRequest,
  StartTailoringRequest,
  StartTailoringResponse,
  TailoringDownloadResponse,
  TailoringFilesResponse,
  TailoringListResponse,
  TailoringResponse,
  UpdateTailoringChangeRequest,
  UpdateResumeRequest,
  DiscoveryBoard,
  DiscoveryFilters,
  DiscoveryPage,
  DiscoveryPostingDetail,
  DiscoveryProfile,
  DiscoveryRun,
  DiscoveryState,
  DirectContactsResult,
} from '@ansly/types'
import { invalidate } from '@/lib/cache'
import { createClient } from '@/lib/supabase/client'

// Referenced as a literal so Next.js inlines it into the browser bundle.
const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** Calls the llm API as the signed-in user (the API checks the Supabase JWT). */
async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  if (!BASE_URL) throw new ApiError('The Ansly API is not configured (NEXT_PUBLIC_BASE_URL).', 0)
  const {
    data: { session },
  } = await createClient().auth.getSession()
  if (!session) throw new ApiError('Your session has expired. Sign in again.', 401)

  let res: Response
  try {
    res = await fetch(`${BASE_URL.replace(/\/$/, '')}${path}`, {
      method,
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('Could not reach the Ansly API. Check that it is running and try again.', 0)
  }
  if (!res.ok) {
    let detail =
      res.status === 404 && !path.match(/\/(resumes|tailorings)\//)
        ? `The Ansly API wasn't found at ${BASE_URL}. Check NEXT_PUBLIC_BASE_URL in web/.env (the llm service, usually http://localhost:8000).`
        : `Request failed (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (typeof data?.detail === 'string') detail = data.detail
    } catch {
      // Non-JSON error body.
    }
    throw new ApiError(detail, res.status)
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T)
}

const call = <T>(path: string, body: unknown) => request<T>('POST', path, body)

export const generateAnswer = (req: GenerateAnswerRequest) => call<AnswerResponse>('/api/v1/answers/generate', req)

export const regenerateAnswer = (req: RegenerateAnswerRequest) => call<AnswerResponse>('/api/v1/answers/regenerate', req)

export const saveAnswer = (req: CreateSavedAnswerRequest) => call<SavedAnswer>('/api/v1/saved-answers', req)

export const listLeads = () => request<LeadListResponse>('GET', '/api/v1/leads')


export const createLead = (req: CreateLeadRequest) => call<Lead>('/api/v1/leads', req)

/** Ansly Cleanup for up to 50 leads: confident non-matches are deleted, unsure ones come back for review. */
export const cleanupLeads = (leadIds: string[]) => call<CleanupResponse>('/api/v1/leads/cleanup', { lead_ids: leadIds })

/** Removes review-list leads the user chose. They are hidden, not deleted, so the post isn't collected again. */
export const confirmCleanupRemoval = (items: Pick<CleanupResult, 'lead_id' | 'category' | 'reason'>[]) =>
  call<{ removed_lead_ids: string[] }>('/api/v1/leads/cleanup/confirm', {
    items: items.map(({ lead_id, category, reason }) => ({ lead_id, category, reason: reason.slice(0, 500) })),
  })

/** Saves answers to the questions a resume doesn't cover (onboarding) or that Ansly asked for. */
export const saveMissing = (req: SaveMissingRequest) => call<SaveMissingResponse>('/api/v1/profile/missing', req)

/** A non-sensitive product event (no question or answer text). Never fails the caller. */
export const trackEvent = (req: TrackEventRequest) => call<null>('/api/v1/events', req).catch(() => null)

export const rewriteAnswer = (req: RewriteRequest) => call<RewriteResponse>('/api/v1/answers/rewrite', req)

// Application Memory: everything Ansly learned, with provenance (see llm/src/app/memory).

export const getMemory = () => request<MemoryResponse>('GET', '/api/v1/memory')

export const updateMemory = (id: string, req: UpdateMemoryRequest) =>
  request<MemoryItem>('PATCH', `/api/v1/memory/${encodeURIComponent(id)}`, req)

export const confirmMemory = (id: string) => call<MemoryItem>(`/api/v1/memory/${encodeURIComponent(id)}/confirm`, {})

export const deleteMemory = (id: string) => request<void>('DELETE', `/api/v1/memory/${encodeURIComponent(id)}`)

export const resolveMemoryConflict = (req: ResolveConflictRequest) =>
  call<MemoryResponse>('/api/v1/memory/conflicts/resolve', req)

// v1.2 resume tailoring. Reads go through `@/lib/cache` (see the KEYS); every write invalidates what it changes.

export const KEYS = {
  master: 'resumes:master',
  resumes: 'resumes:list',
  tailorings: 'tailorings:list',
  tailoring: (id: string) => `tailorings:${id}`,
}

const changedResumes = <T>(p: Promise<T>) => p.then((v) => (invalidate('resumes:'), v))
const changedTailorings = <T>(p: Promise<T>) => p.then((v) => (invalidate('tailorings:list'), v))

export const createResume = (req: CreateResumeRequest) => changedResumes(call<ResumeRecord>('/api/v1/resumes', req))

export const listResumes = () => request<ResumeListResponse>('GET', '/api/v1/resumes')

export const getMasterResume = () => request<MasterResumeResponse>('GET', '/api/v1/resumes/master')

export const updateResume = (id: string, req: UpdateResumeRequest) =>
  changedResumes(request<ResumeRecord>('PATCH', `/api/v1/resumes/${encodeURIComponent(id)}`, req))

export const makeMasterResume = (id: string) =>
  changedResumes(call<ResumeRecord>(`/api/v1/resumes/${encodeURIComponent(id)}/master`, {}))

export const deleteResume = (id: string) =>
  changedResumes(request<void>('DELETE', `/api/v1/resumes/${encodeURIComponent(id)}`))

// Role resume library (Leads)

export const listRoleResumes = () => request<ResumeListResponse>('GET', '/api/v1/resumes?library=true')

/** Makes this version the one attached when no version matches a job's location. */
export const setRoleDefaultResume = (id: string) =>
  changedResumes(call<ResumeRecord>(`/api/v1/resumes/${encodeURIComponent(id)}/default`, {}))

export const replaceRoleResume = (id: string, req: ReplaceResumeRequest) =>
  changedResumes(call<ReplaceResumeResponse>(`/api/v1/resumes/${encodeURIComponent(id)}/replace`, req))

/** A short-lived link to the original file; `inline` opens it in the browser instead of downloading. */
export const resumeFileLink = (id: string, inline = false) =>
  request<{ url: string }>('GET', `/api/v1/resumes/${encodeURIComponent(id)}/download${inline ? '?inline=true' : ''}`)

// Lead emails

const lead = (id: string) => `/api/v1/leads/${encodeURIComponent(id)}/email-draft`

export const listEmailDrafts = (leadIds?: string[]) =>
  request<EmailDraftListResponse>(
    'GET',
    `/api/v1/leads/email-drafts${leadIds?.length ? `?lead_ids=${leadIds.map(encodeURIComponent).join(',')}` : ''}`,
  )

export const previewEmailGeneration = (req: { lead_ids?: string[]; all_eligible?: boolean }) =>
  call<GeneratePreviewResponse>('/api/v1/leads/email-drafts/preview', req)

export const generateEmailDrafts = (previewToken: string, leadIds: string[]) =>
  call<{ results: GenerateResult[] }>('/api/v1/leads/email-drafts/generate', {
    preview_token: previewToken,
    lead_ids: leadIds,
  })

/** The fast path: write each email and send it at once when its resume match is confident. */
export const writeAndSendEmails = (previewToken: string, leadIds: string[]) =>
  call<WriteAndSendResponse>('/api/v1/leads/email-drafts/write-and-send', {
    preview_token: previewToken,
    lead_ids: leadIds,
    confirm_send: true,
  })

/** Match resumes again for drafts still waiting for one; confident matches are attached (nothing is sent). */
export const rematchEmailDrafts = (draftIds: string[]) =>
  call<{ checked: number; matched: number; drafts: EmailDraft[] }>('/api/v1/leads/email-drafts/rematch', {
    draft_ids: draftIds,
  })

/** Approve every unsent draft whose only remaining step is approval (nothing is sent). */
export const approveReadyEmailDrafts = (draftIds: string[] = []) =>
  call<{ approved: number; drafts: EmailDraft[] }>('/api/v1/leads/email-drafts/approve-ready', { draft_ids: draftIds })

export const updateEmailDraft = (leadId: string, req: UpdateDraftRequest) =>
  request<EmailDraft>('PATCH', lead(leadId), req)

export const approveEmailDraft = (leadId: string, expectedVersion: number) =>
  call<EmailDraft>(`${lead(leadId)}/approve`, { expected_version: expectedVersion })

export const unapproveEmailDraft = (leadId: string, expectedVersion: number) =>
  call<EmailDraft>(`${lead(leadId)}/unapprove`, { expected_version: expectedVersion })

export const regenerateEmailDraft = (
  leadId: string,
  req: { expected_version: number; confirm_replace: true; confirm_discard_edits?: boolean; rematch_resume?: boolean },
) => call<EmailDraft>(`${lead(leadId)}/regenerate`, req)

export const previewSend = (req: { draft_ids?: string[]; all_ready?: boolean; retry?: boolean }) =>
  call<SendPreviewResponse>('/api/v1/leads/email-drafts/send-preview', req)

export const sendEmailDrafts = (
  confirmToken: string,
  draftIds: string[],
  confirmMayDuplicate = false,
  confirmDuplicateDraftIds: string[] = [],
) =>
  call<SendResponse>('/api/v1/leads/email-drafts/send', {
    confirm_token: confirmToken,
    draft_ids: draftIds,
    confirm_may_duplicate: confirmMayDuplicate,
    confirm_duplicate_draft_ids: confirmDuplicateDraftIds,
  })

// Email connection (Gmail, send-only)

export const getEmailConnection = () => request<EmailConnection>('GET', '/api/v1/email/connection')

export const startGmailConnect = () => call<{ authorization_url: string }>('/api/v1/email/gmail/connect', {})

export const finishGmailConnect = (code: string, state: string) =>
  call<EmailConnection>('/api/v1/email/gmail/callback', { code, state })

export const disconnectEmail = () => request<void>('DELETE', '/api/v1/email/connection')

export const analyzeJob = (req: AnalyzeJobRequest) => call<AnalyzeJobResponse>('/api/v1/jobs/analyze', req)

export const analyzeJobOutreach = (req: { id: string; job_text: string }) =>
  call<JobOutreachResponse>('/api/v1/job-outreach/analyze', req)

export const composeJobOutreach = (id: string, mode: 'analyze' | 'analyze_and_send', notes?: string) =>
  call<JobOutreachResponse>(`/api/v1/job-outreach/${encodeURIComponent(id)}/compose`, {
    mode,
    ...(notes ? { notes } : {}),
  })

export const sendJobOutreach = (id: string, req: SendJobOutreachRequest) =>
  call<JobOutreachResponse>(`/api/v1/job-outreach/${encodeURIComponent(id)}/send`, req)

export const regenerateJobOutreach = (id: string, req: RegenerateJobOutreachRequest) =>
  call<JobOutreachResponse>(`/api/v1/job-outreach/${encodeURIComponent(id)}/regenerate`, req)

export const deleteJobOutreach = (id: string) =>
  request<void>('DELETE', `/api/v1/job-outreach/${encodeURIComponent(id)}`)

export const startTailoring = (req: StartTailoringRequest) =>
  changedTailorings(call<StartTailoringResponse>('/api/v1/tailorings', req))

export const getTailoring = (id: string, detail = false) =>
  request<TailoringResponse>('GET', `/api/v1/tailorings/${encodeURIComponent(id)}${detail ? '?detail=true' : ''}`)

export const updateTailoringChange = (id: string, changeId: string, req: UpdateTailoringChangeRequest) =>
  request<TailoringResponse>(
    'PATCH',
    `/api/v1/tailorings/${encodeURIComponent(id)}/changes/${encodeURIComponent(changeId)}`,
    req,
  ).then((response) => {
    invalidate(`${KEYS.tailoring(id)}:detail`)
    invalidate('tailorings:list')
    return response
  })

export const listTailorings = () => request<TailoringListResponse>('GET', '/api/v1/tailorings')

/** Signed URL that downloads the tailored .docx. */
export const tailoringFileUrl = (id: string) =>
  request<TailoringDownloadResponse>('GET', `/api/v1/tailorings/${encodeURIComponent(id)}/download`)

/** Signed URLs for the preview: the tailored document and the original it was made from. */
export const tailoringFiles = (id: string) =>
  request<TailoringFilesResponse>('GET', `/api/v1/tailorings/${encodeURIComponent(id)}/files`)

export const deleteTailoring = (id: string) =>
  request<void>('DELETE', `/api/v1/tailorings/${encodeURIComponent(id)}`).then(() => {
    invalidate('tailorings:')
  })

// Job Discovery ------------------------------------------------------------------------------------------------------

const discoveryQuery = (filters: DiscoveryFilters): string => {
  const params = new URLSearchParams()
  const add = (key: string, values: readonly (string | number | boolean)[] | undefined) =>
    values?.forEach((value) => params.append(key, String(value)))
  add('work_mode', filters.work_mode)
  add('region', filters.region)
  add('exclude_region', filters.exclude_region)
  if (filters.include_unknown_region) params.set('include_unknown_region', 'true')
  if (filters.visa && filters.visa !== 'any') params.set('visa', filters.visa)
  add('include', filters.include)
  if (filters.include_mode) params.set('include_mode', filters.include_mode)
  add('exclude', filters.exclude)
  if (filters.q) params.set('q', filters.q)
  add('status', filters.status)
  if (filters.posted_within_days) params.set('posted_within_days', String(filters.posted_within_days))
  if (filters.min_score) params.set('min_score', String(filters.min_score))
  if (filters.company) params.set('company', filters.company)
  if (filters.sort) params.set('sort', filters.sort)
  if (filters.has_email) params.set('has_email', 'true')
  params.set('limit', String(filters.limit ?? 50))
  params.set('offset', String(filters.offset ?? 0))
  return params.toString()
}

export const listDiscoveryPostings = (filters: DiscoveryFilters) =>
  request<DiscoveryPage>('GET', `/api/v1/jobs/discovery/postings?${discoveryQuery(filters)}`)

export const getDiscoveryPosting = (id: string) =>
  request<DiscoveryPostingDetail>('GET', `/api/v1/jobs/discovery/postings/${encodeURIComponent(id)}`)

export const getDiscoveryProfile = () => request<DiscoveryProfile | null>('GET', '/api/v1/jobs/discovery/profile')

export const saveDiscoveryProfile = (profile: DiscoveryProfile) =>
  request<DiscoveryProfile>('PUT', '/api/v1/jobs/discovery/profile', profile)

export const listDiscoveryBoards = () => request<DiscoveryBoard[]>('GET', '/api/v1/jobs/discovery/boards')

export const addDiscoveryBoard = (req: { url: string; company_name: string }) =>
  call<DiscoveryBoard>('/api/v1/jobs/discovery/boards', req)

export const refreshDiscovery = (boardIds: string[] = []) =>
  call<DiscoveryRun>('/api/v1/jobs/discovery/refresh', { board_ids: boardIds })

export const latestDiscoveryRun = () => request<DiscoveryRun | null>('GET', '/api/v1/jobs/discovery/runs/latest')

export const setDiscoveryState = (id: string, req: { saved?: boolean; hidden?: boolean; notes?: string }) =>
  request<DiscoveryState>('PUT', `/api/v1/jobs/discovery/postings/${encodeURIComponent(id)}/state`, req)

export const openDiscoveryApplication = (id: string) =>
  call<{ url: string; clicked_at: string }>(`/api/v1/jobs/discovery/postings/${encodeURIComponent(id)}/apply`, {})

export const recordDiscoveryOutreach = (
  id: string,
  req: { outreach_id: string; status: 'sent' | 'draft' | 'needs_review' | 'failed' },
) => request<DiscoveryState>('PUT', `/api/v1/jobs/discovery/postings/${encodeURIComponent(id)}/outreach`, req)

export const getDirectContacts = (postingId: string) =>
  request<DirectContactsResult>('GET', `/api/v1/jobs/discovery/postings/${encodeURIComponent(postingId)}/contacts`)

export const findDirectContacts = (postingId: string, refresh = false) =>
  call<DirectContactsResult>(`/api/v1/jobs/discovery/postings/${encodeURIComponent(postingId)}/contacts`, { refresh })

export const setDirectContactAction = (
  postingId: string,
  req: { contact_key: string; contact: Record<string, unknown>; saved?: boolean; verified?: boolean },
) =>
  request<{ contact_key: string; saved: boolean; verified_by_user: boolean }>(
    'PUT',
    `/api/v1/jobs/discovery/postings/${encodeURIComponent(postingId)}/contacts/actions`,
    req,
  )
