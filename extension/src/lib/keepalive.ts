/**
 * Keeps the MV3 service worker alive while a request is in flight.
 *
 * Chrome stops an idle extension service worker after about 30 seconds, and a pending fetch() does not count
 * as activity. An Apply Agent step (one large model call) often takes longer than that: the worker was stopped
 * mid-request and the page received no reply ("No response from the extension"). Calling a cheap extension
 * API resets the idle timer; we do that every 20 seconds while at least one request is pending.
 */

const PING_MS = 20_000

let pending = 0
let timer: ReturnType<typeof setInterval> | null = null

export interface KeepaliveDeps {
  ping: () => Promise<unknown> | unknown
  setInterval?: typeof setInterval
  clearInterval?: typeof clearInterval
}

export async function whileAlive<T>(work: () => Promise<T>, deps: KeepaliveDeps): Promise<T> {
  pending++
  if (timer == null) {
    timer = (deps.setInterval ?? setInterval)(() => {
      try {
        void Promise.resolve(deps.ping()).catch(() => undefined)
      } catch {
        // The ping is best effort.
      }
    }, PING_MS)
  }
  try {
    return await work()
  } finally {
    pending--
    if (pending === 0 && timer != null) {
      ;(deps.clearInterval ?? clearInterval)(timer)
      timer = null
    }
  }
}
