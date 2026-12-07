import type { AnswerResponse, ExtensionSession, MatchSavedAnswerResponse, ResolveAnswerResponse, TailoringDownloadResponse } from '@ansly/types'
import { apiRequest, type ApiDeps } from '@/lib/api'
import { whileAlive } from '@/lib/keepalive'
import { WEB_URL } from '@/lib/config'
import {
  isRequest,
  type ConnectionState,
  type Request,
  type RequestMap,
  type RequestType,
  type Result,
  type TabMessage,
} from '@/lib/messages'
import { fetchProfileSummary } from '@/lib/profile-summary'
import { fetchProfileAvatar, fetchProfileValues } from '@/lib/profile-values'
import { getValidSession, isValidSession, sessionItem } from '@/lib/session'
import { clearRun, getRun, handOffToNewTab, isActiveRun, saveRun } from '@/lib/agent/runs'
import {
  quickOutreachItem,
  outreachQueueItem,
  drainQueue,
  recoverOutreach,
  enqueueOutreach,
  removeQueued,
  resetQuickOutreach,
  runQuickOutreach,
  sendReviewed,
  type OutreachQueueApi,
  type QuickOutreachApi,
} from '@/lib/outreach/quick'
import { firstTailorOffer, getSettings, migrateFromV1, settingsItem, sitesNoticeItem } from '@/lib/settings'
import {
  enabledSites,
  injectIntoOpenTabs,
  injectIntoTab,
  reconcileSites,
  registerSite,
  removeSite,
  siteDomain,
  sitesIn,
  unregisterSite,
} from '@/lib/sites'

const deps: ApiDeps = {
  getSession: (force) => getValidSession(force),
  onUnauthorized: () => sessionItem.setValue(null),
}

async function connection(): Promise<ConnectionState> {
  const session = await sessionItem.getValue()
  return {
    connected: Boolean(session),
    email: session?.user.email ?? null,
    version: browser.runtime.getManifest().version,
  }
}

const ok = <T>(data: T): Result<T> => ({ ok: true, data })

/** Runs `fn` with a fresh access token, mapping "not connected" / network failures to Results. */
async function withSession<T>(fn: (token: string) => Promise<T>): Promise<Result<T>> {
  let session
  try {
    session = await getValidSession()
  } catch {
    return { ok: false, error: { code: 'network', message: "Can't reach Ansly." } }
  }
  if (!session) return { ok: false, error: { code: 'not_connected', message: 'Not connected' } }
  try {
    return ok(await fn(session.access_token))
  } catch (e) {
    return { ok: false, error: { code: 'server', message: e instanceof Error ? e.message : String(e) } }
  }
}

const CONTEXT_MENU_ID = 'ansly-answer'
const OUTREACH_MENU_ID = 'ansly-outreach'

/** The longest text selection in the tab's frames, line breaks kept (the shortcut / menu click grants activeTab). */
async function tabSelection(tabId: number): Promise<string> {
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => window.getSelection()?.toString() ?? '',
    })
    return results
      .map((r) => (typeof r.result === 'string' ? r.result.trim() : ''))
      .sort((a, b) => b.length - a.length)[0] ?? ''
  } catch {
    return ''
  }
}

/** Ctrl+Shift+E / right-click: the selected job post goes to the outreach card, which starts writing at once. */
async function outreachFromSelection(tabId: number, fallbackText = ''): Promise<void> {
  if (!(await getSettings()).quickOutreach) return
  const text = (await tabSelection(tabId)) || fallbackText.trim()
  await sendToTab(tabId, { ansly: true, type: 'openOutreach', ...(text ? { text } : {}) }, 0)
}

/**
 * Sends a message to a tab's content script. On a site that isn't enabled there is
 * none yet, so it is injected once (the shortcut / context menu click grants activeTab).
 */
async function sendToTab(tabId: number, message: TabMessage, frameId?: number): Promise<void> {
  const options = frameId == null ? undefined : { frameId }
  try {
    await browser.tabs.sendMessage(tabId, message, options)
    return
  } catch {
    // No content script yet.
  }
  try {
    await injectIntoTab(tabId)
  } catch {
    return // chrome:// pages, the web store, etc.
  }
  // The freshly injected script needs a moment to mount its listener.
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise((r) => setTimeout(r, 150))
    try {
      await browser.tabs.sendMessage(tabId, message, options)
      return
    } catch {
      // Not listening yet.
    }
  }
}

/** What a handler knows about who sent the message (the tab, for per-tab Apply Agent runs). */
interface Sender {
  tab?: { id?: number }
}

type Handlers = {
  [K in RequestType]: (payload: RequestMap[K]['payload'], sender: Sender) => Promise<Result<RequestMap[K]['response']>>
}

/** One agent step is a large model call; give it longer than ordinary requests. */
const AGENT_STEP_TIMEOUT_MS = 150_000

/** Writing the email is one large model call. */
const OUTREACH_COMPOSE_TIMEOUT_MS = 150_000

const quickOutreach: QuickOutreachApi & OutreachQueueApi = {
  analyze: (req) => apiRequest(deps, 'POST', '/api/v1/job-outreach/analyze', req, { timeoutMs: OUTREACH_COMPOSE_TIMEOUT_MS }),
  compose: (id, notes) =>
    apiRequest(deps, 'POST', `/api/v1/job-outreach/${encodeURIComponent(id)}/compose`, {
      mode: 'analyze_and_send',
      ...(notes ? { notes } : {}),
    }, { timeoutMs: OUTREACH_COMPOSE_TIMEOUT_MS }),
  send: (id, req) => apiRequest(deps, 'POST', `/api/v1/job-outreach/${encodeURIComponent(id)}/send`, req),
  remove: (id) => apiRequest(deps, 'DELETE', `/api/v1/job-outreach/${encodeURIComponent(id)}`),
  save: (state) => quickOutreachItem.setValue(state),
  load: () => quickOutreachItem.getValue(),
  loadQueue: () => outreachQueueItem.getValue(),
  saveQueue: (queue) => outreachQueueItem.setValue(queue),
  detach: (work) => void whileAlive(work, { ping: () => browser.runtime.getPlatformInfo() }),
  async notify(title, message) {
    // Only when the popup is closed: an open popup already shows the result.
    try {
      const runtime = browser.runtime as unknown as {
        getContexts?: (filter: { contextTypes: string[] }) => Promise<unknown[]>
      }
      if (runtime.getContexts && (await runtime.getContexts({ contextTypes: ['POPUP'] })).length) return
    } catch {
      // Older browsers: notify anyway.
    }
    try {
      await browser.notifications.create(`ansly-outreach-${Date.now()}`, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('/icon/128.png'),
        title,
        message,
      })
    } catch {
      // Notifications blocked: the popup shows the result next time it opens.
    }
  },
}

const outreachFailure = (message: string) => ({ ok: false as const, error: { code: 'bad_request' as const, message } })

const noTab = { ok: false as const, error: { code: 'bad_request' as const, message: 'The Apply Agent runs in a browser tab.' } }

const handlers: Handlers = {
  getSettings: async () => ok(await getSettings()),
  firstTailorOffer: async ({ key }) => ok(await firstTailorOffer(key)),
  generate: (payload) => apiRequest(deps, 'POST', '/api/v1/answers/generate', payload),
  async resolve(payload) {
    const resolved = await apiRequest<ResolveAnswerResponse>(deps, 'POST', '/api/v1/answers/resolve', payload)
    // An API deployed before /resolve existed: match, then generate, as two requests.
    if (resolved.ok || resolved.error.code !== 'server' || resolved.error.message !== 'Not Found') return resolved
    const matched = await apiRequest<MatchSavedAnswerResponse>(deps, 'POST', '/api/v1/saved-answers/match', { question: payload.question })
    if (matched.ok && matched.data.match) return ok({ savedMatch: matched.data.match, score: matched.data.score, answer: null })
    const generated = await apiRequest<AnswerResponse>(deps, 'POST', '/api/v1/answers/generate', payload)
    return generated.ok ? ok({ savedMatch: null, score: 0, answer: generated.data }) : generated
  },
  regenerate: (payload) => apiRequest(deps, 'POST', '/api/v1/answers/regenerate', payload),
  matchSaved: (payload) => apiRequest(deps, 'POST', '/api/v1/saved-answers/match', payload),
  saveAnswer: (payload) => apiRequest(deps, 'POST', '/api/v1/saved-answers', payload),
  saveMemory: (payload) => apiRequest(deps, 'POST', '/api/v1/memory', payload),
  useSaved: ({ id }) => apiRequest(deps, 'POST', `/api/v1/saved-answers/${encodeURIComponent(id)}/use`),
  async track(payload) {
    if (!(await getSettings()).analytics) return ok(null)
    return apiRequest(deps, 'POST', '/api/v1/events', payload)
  },
  generateBatch: (payload) => apiRequest(deps, 'POST', '/api/v1/answers/generate-batch', payload),
  matchSavedBatch: (payload) => apiRequest(deps, 'POST', '/api/v1/saved-answers/match-batch', payload),
  saveMissing: (payload) => apiRequest(deps, 'POST', '/api/v1/profile/missing', payload),
  rewrite: (payload) => apiRequest(deps, 'POST', '/api/v1/answers/rewrite', payload),
  updateMemory: ({ id, changes }) => apiRequest(deps, 'PATCH', `/api/v1/memory/${encodeURIComponent(id)}`, changes),
  getProfileValues: () => withSession(fetchProfileValues),
  getProfileAvatar: () => withSession(fetchProfileAvatar),
  getConnection: async () => ok(await connection()),
  getProfileSummary: () => withSession(fetchProfileSummary),
  async connect(session: ExtensionSession) {
    if (!isValidSession(session)) {
      return { ok: false, error: { code: 'bad_request', message: 'The web app sent an invalid session.' } }
    }
    await sessionItem.setValue(session)
    return ok(await connection())
  },
  async disconnect() {
    await sessionItem.setValue(null)
    return ok(await connection())
  },
  async openWebApp({ path }) {
    const safePath = path.startsWith('/') && !path.startsWith('//') ? path : '/'
    await browser.tabs.create({ url: `${WEB_URL}${safePath}` })
    return ok(null)
  },
  getSites: async () => ok(await enabledSites()),
  async removeSite({ domain }) {
    await removeSite(domain)
    return ok(await enabledSites())
  },
  getMasterResume: () => apiRequest(deps, 'GET', '/api/v1/resumes/master'),
  analyzeJob: (payload) => apiRequest(deps, 'POST', '/api/v1/jobs/analyze', payload),
  startTailoring: (payload) => apiRequest(deps, 'POST', '/api/v1/tailorings', payload),
  getTailoring: ({ id }) => apiRequest(deps, 'GET', `/api/v1/tailorings/${encodeURIComponent(id)}`),
  async downloadTailoring({ id }) {
    const result = await apiRequest<TailoringDownloadResponse>(
      deps,
      'GET',
      `/api/v1/tailorings/${encodeURIComponent(id)}/download`,
    )
    if (!result.ok) return result
    // Signed Supabase Storage URL that downloads the tailored .docx (the preview lives in the web app).
    await browser.tabs.create({ url: result.data.url })
    return ok(null)
  },
  collectLinkedInLeads: (payload) => apiRequest(deps, 'POST', '/api/v1/leads/collect', payload),
  analyzeJobOutreach: (payload) => apiRequest(deps, 'POST', '/api/v1/job-outreach/analyze', payload),
  composeJobOutreach: ({ id, request }) =>
    apiRequest(deps, 'POST', `/api/v1/job-outreach/${encodeURIComponent(id)}/compose`, request),
  sendJobOutreach: ({ id, request }) =>
    apiRequest(deps, 'POST', `/api/v1/job-outreach/${encodeURIComponent(id)}/send`, request),
  matchRoleResume: (payload) => apiRequest(deps, 'POST', '/api/v1/resumes/match', payload),
  getRoleResumes: () => apiRequest(deps, 'GET', '/api/v1/resumes?library=true'),
  downloadRoleResume: ({ id }) =>
    apiRequest(deps, 'GET', `/api/v1/resumes/${encodeURIComponent(id)}/download`),
  startApplication: (payload) => apiRequest(deps, 'POST', '/api/v1/applications/start', payload),
  authorizeApplication: ({ id, request }) =>
    apiRequest(deps, 'POST', `/api/v1/applications/${encodeURIComponent(id)}/authorize`, request),
  setApplicationStatus: ({ id, request }) =>
    apiRequest(deps, 'POST', `/api/v1/applications/${encodeURIComponent(id)}/status`, request),
  completeApplication: ({ id, request }) =>
    apiRequest(deps, 'POST', `/api/v1/applications/${encodeURIComponent(id)}/outcome`, request),
  async quickOutreachStart(payload) {
    const run = await runQuickOutreach(quickOutreach, payload)
    if (run.ok) quickOutreach.detach?.(() => drainQueue(quickOutreach))
    return run.ok ? ok(run.state) : outreachFailure(run.message)
  },
  async quickOutreachSend(payload) {
    const run = await sendReviewed(quickOutreach, payload)
    // Sent: the next queued job starts after a short pause on the sent screen (the caller doesn't wait for it).
    if (run.ok) quickOutreach.detach?.(() => drainQueue(quickOutreach))
    return run.ok ? ok(run.state) : outreachFailure(run.message)
  },
  async quickOutreachReset() {
    try {
      await resetQuickOutreach(quickOutreach)
    } catch {
      await quickOutreachItem.setValue({ phase: 'idle' })
    }
    // Discarded, or done with the sent email: the next queued job starts (the caller doesn't wait for it).
    quickOutreach.detach?.(() => drainQueue(quickOutreach))
    return ok(null)
  },
  async quickOutreachEnqueue(payload) {
    const result = await enqueueOutreach(quickOutreach, payload)
    if (!result.ok) return outreachFailure(result.message)
    return ok(result.queued ? { queued: true as const, position: result.position } : { queued: false as const })
  },
  async quickOutreachDequeue({ id }) {
    await removeQueued(quickOutreach, id)
    return ok(null)
  },
  agentStep: (payload) =>
    apiRequest(deps, 'POST', '/api/v1/applications/agent/step', payload, { timeoutMs: AGENT_STEP_TIMEOUT_MS }),
  async agentGetRun(_payload, sender) {
    const tabId = sender.tab?.id
    if (tabId == null) return noTab
    return ok(await getRun(tabId))
  },
  async agentSaveRun(run, sender) {
    const tabId = sender.tab?.id
    if (tabId == null) return noTab
    // Never overwrite a newer state (a stop, or a hand-off to the tab the application opened in).
    const stored = await getRun(tabId)
    if (stored && stored.id === run.id && stored.updatedAt > run.updatedAt) return ok(null)
    await saveRun(tabId, run)
    return ok(null)
  },
  async agentClearRun(_payload, sender) {
    const tabId = sender.tab?.id
    if (tabId == null) return noTab
    await clearRun(tabId)
    return ok(null)
  },
  async enableSite({ domain }) {
    if (!(await enabledSites()).includes(domain)) {
      return { ok: false, error: { code: 'bad_request', message: `Ansly doesn't have access to ${domain}.` } }
    }
    await registerSite(domain)
    await injectIntoOpenTabs(domain)
    return ok(null)
  },
}

export default defineBackground(() => {
  // Job Outreach runs live in the worker's memory: resume the queue a previous worker left behind.
  quickOutreach.detach?.(() => recoverOutreach(quickOutreach))
  settingsItem.watch(async () => {
    const settings = await getSettings()
    const tabs = await browser.tabs.query({})
    await Promise.all(
      tabs.map((tab) =>
        tab.id == null
          ? undefined
          : browser.tabs
              .sendMessage(tab.id, { ansly: true, type: 'settingsChanged', settings })
              .catch(() => undefined),
      ),
    )
  })

  browser.runtime.onMessage.addListener((message: unknown, sender) => {
    if (!isRequest(message)) return undefined
    // Only our own extension pages and content scripts can talk to the background.
    if (sender.id !== browser.runtime.id) return undefined
    const { type, payload } = message as Request
    const handler = handlers[type] as (p: unknown, sender: Sender) => Promise<Result<unknown>>
    if (!handler) return undefined
    // Long requests (an Apply Agent step) must not outlive the worker's idle timeout.
    return whileAlive(() => handler(payload, sender as Sender), {
      ping: () => browser.runtime.getPlatformInfo(),
    }).catch((e: unknown) => ({
      ok: false,
      error: { code: 'server', message: e instanceof Error ? e.message : String(e) },
    }))
  })

  // Keyboard shortcut: ask the active tab to open Ansly for the focused field.
  // On a site that isn't enabled, the shortcut is a one-time "Scan this page" (activeTab).
  browser.commands.onCommand.addListener(async (command) => {
    if (command !== 'generate-answer' && command !== 'outreach-selection' && command !== 'start-apply-agent') return
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    if (tab?.id == null) return
    if (command === 'outreach-selection') await outreachFromSelection(tab.id)
    else if (command === 'start-apply-agent') await sendToTab(tab.id, { ansly: true, type: 'startApplyAgent' }, 0)
    else await sendToTab(tab.id, { ansly: true, type: 'shortcut' })
  })

  // Right-click → "Answer with Ansly": works on any editable field, detected or not.
  browser.contextMenus.onClicked.addListener(async (info, tab) => {
    if (tab?.id == null) return
    if (info.menuItemId === OUTREACH_MENU_ID) return outreachFromSelection(tab.id, info.selectionText ?? '')
    if (info.menuItemId !== CONTEXT_MENU_ID) return
    await sendToTab(tab.id, { ansly: true, type: 'contextAnswer' }, info.frameId)
  })

  // Enabling a site = granting its host permission (from the popup). Doing the
  // registration here keeps working even if the permission prompt closes the popup.
  browser.permissions.onAdded.addListener(async ({ origins }) => {
    for (const domain of sitesIn(origins)) {
      await registerSite(domain)
      await injectIntoOpenTabs(domain)
    }
  })
  browser.permissions.onRemoved.addListener(async ({ origins }) => {
    for (const domain of sitesIn(origins)) await unregisterSite(domain)
  })

  // Apply Agent: a tab opened by the agent's click (Indeed "Apply now", "Apply on company site") continues the run.
  browser.tabs.onCreated.addListener((tab) => {
    if (tab.id == null || tab.openerTabId == null) return
    void handOffToNewTab(tab.openerTabId, tab.id)
  })
  browser.tabs.onRemoved.addListener((tabId) => void clearRun(tabId))
  // The run reached a site Ansly isn't enabled on: say how to continue (enabling it resumes the run there).
  browser.tabs.onUpdated.addListener(async (tabId, change, tab) => {
    if (change.status !== 'complete' || !tab.url?.startsWith('https://')) return
    const run = await getRun(tabId)
    if (!isActiveRun(run)) return
    const domain = siteDomain(new URL(tab.url).hostname)
    if (!domain || (await enabledSites()).includes(domain)) return
    await saveRun(tabId, {
      ...run,
      status: 'paused',
      phase: 'blocked',
      activity: `Enable Ansly on ${domain}`,
      pause: {
        title: `Enable Ansly on ${domain}`,
        detail: `The application continues on ${domain}. Open the Ansly popup and enable this site; Ansly then resumes here.`,
      },
      updatedAt: Date.now(),
    })
    try {
      await browser.notifications.create(`ansly-agent-${tabId}`, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('/icon/128.png'),
        title: `Enable Ansly on ${domain}`,
        message: 'The application moved to a new site. Open the Ansly popup and enable it to let Ansly continue.',
      })
    } catch {
      // Notifications blocked: the run waits, paused, for the site to be enabled.
    }
  })

  browser.runtime.onStartup.addListener(() => void reconcileSites())

  browser.runtime.onInstalled.addListener(async ({ reason }) => {
    await browser.contextMenus.removeAll()
    browser.contextMenus.create({ id: CONTEXT_MENU_ID, title: 'Answer with Ansly', contexts: ['editable'] })
    browser.contextMenus.create({ id: OUTREACH_MENU_ID, title: 'Email this job with Ansly', contexts: ['selection'] })
    if (reason === 'install') {
      await sitesNoticeItem.setValue(false)
      await browser.tabs.create({ url: `${WEB_URL}/extension` })
    } else if (reason === 'update') {
      await migrateFromV1()
    }
    await reconcileSites()
  })
})
