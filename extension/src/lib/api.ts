/**
 * Ansly API client. Runs in the background service worker, which holds the
 * session and the host permission for the API (so no CORS is involved).
 */

import type { ExtensionSession } from '@ansly/types'
import { API_URL } from './config'
import type { ApiFailure, ErrorCode, Result } from './messages'

const TIMEOUT_MS = 60_000

export interface ApiDeps {
  getSession: (force?: boolean) => Promise<ExtensionSession | null>
  onUnauthorized: () => Promise<void>
  fetchImpl?: typeof fetch
}

const fail = (code: ErrorCode, message: string): { ok: false; error: ApiFailure } => ({ ok: false, error: { code, message } })

function errorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return typeof body === 'string' ? body : null
  const record = body as Record<string, unknown>
  if (typeof record.detail === 'string') return record.detail
  if (Array.isArray(record.detail)) {
    return record.detail.map((item: unknown) => {
      if (!item || typeof item !== 'object') return ''
      const detail = item as { msg?: unknown; loc?: unknown }
      const message = typeof detail.msg === 'string' ? detail.msg : 'Invalid value'
      const location = Array.isArray(detail.loc) && detail.loc.every((part) => typeof part === 'string')
        ? detail.loc.join('.')
        : ''
      return location ? `${location}: ${message}` : message
    }).filter(Boolean).join('; ')
  }
  if (record.detail && typeof record.detail === 'object') return JSON.stringify(record.detail)
  return typeof record.message === 'string' ? record.message : null
}

async function detail(response: Response): Promise<string | null> {
  const text = (await response.text()).trim()
  if (!text) return null

  try {
    const parsed: unknown = JSON.parse(text)
    const message = errorMessage(parsed)
    if (message) return message.slice(0, 500)
  } catch {
    if (response.headers.get('content-type')?.includes('text/plain') && !text.startsWith('<')) {
      return text.slice(0, 500)
    }
  }
  return null
}

export async function apiRequest<T>(
  deps: ApiDeps,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  options: { timeoutMs?: number } = {},
): Promise<Result<T>> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const call = async (session: ExtensionSession) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? TIMEOUT_MS)
    try {
      return await fetchImpl(`${API_URL}${path}`, {
        method,
        headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  let session: ExtensionSession | null
  try {
    session = await deps.getSession()
  } catch {
    return fail('network', "Can't reach Ansly. Check your internet connection and try again.")
  }
  if (!session) return fail('not_connected', 'Connect Ansly to your account to generate answers.')

  let response: Response
  try {
    response = await call(session)
    if (response.status === 401) {
      // The token may have been revoked or rotated elsewhere: refresh once and retry.
      session = await deps.getSession(true)
      if (!session) {
        await deps.onUnauthorized()
        return fail('not_connected', 'Your Ansly session ended. Reconnect the extension to continue.')
      }
      response = await call(session)
    }
  } catch (e) {
    const aborted = e instanceof DOMException && e.name === 'AbortError'
    return fail('network', aborted ? 'Ansly took too long to respond. Please try again.' : "Can't reach Ansly. Check your internet connection and try again.")
  }

  if (response.ok) {
    const data = response.status === 204 ? null : await response.json()
    return { ok: true, data: data as T }
  }
  const message = await detail(response)
  if (response.status === 401) {
    await deps.onUnauthorized()
    return fail('not_connected', 'Your Ansly session ended. Reconnect the extension to continue.')
  }
  if (response.status === 429) return fail('rate_limited', message ?? 'Too many requests. Please wait a moment.')
  if (response.status === 503) return fail('unavailable', message ?? 'The AI providers are busy. Please try again in a minute.')
  if (response.status === 409) return fail('conflict', message ?? 'Ansly needs something from you first.')
  if (response.status === 422 || response.status === 400) return fail('bad_request', message ?? 'Ansly could not read this question.')
  return fail('server', message ?? `Something went wrong (HTTP ${response.status}). Please try again.`)
}
