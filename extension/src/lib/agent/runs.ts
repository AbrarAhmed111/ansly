/**
 * Apply Agent runs, per tab, in session storage (background only).
 *
 * A run outlives the page that started it: the next page in the same tab, or a
 * tab the application opened (Indeed's "Apply now", "Apply on company site"),
 * continues it.
 */

import { storage } from 'wxt/utils/storage'
import { isActiveRun, type AgentRun } from './runner'

export { isActiveRun }

const key = (tabId: number) => `session:agentRun:${tabId}` as const
/** A tab opened this soon after the agent's last action is the application it opened. */
const HANDOFF_WINDOW_MS = 20_000

export async function getRun(tabId: number): Promise<AgentRun | null> {
  return (await storage.getItem<AgentRun>(key(tabId))) ?? null
}

export async function saveRun(tabId: number, run: AgentRun): Promise<void> {
  await storage.setItem(key(tabId), run)
}

export async function clearRun(tabId: number): Promise<void> {
  await storage.removeItem(key(tabId))
}

/** Moves a running agent to the tab its last click opened. Returns whether it did. */
export async function handOffToNewTab(openerTabId: number, newTabId: number, now = Date.now()): Promise<boolean> {
  const run = await getRun(openerTabId)
  if (!run || run.status !== 'running' || now - run.updatedAt > HANDOFF_WINDOW_MS) return false
  await saveRun(newTabId, { ...run, activity: 'Continuing in the new tab', updatedAt: now })
  await saveRun(openerTabId, {
    ...run,
    status: 'paused',
    phase: 'blocked',
    activity: 'Continued in a new tab',
    pause: { title: 'Continued in a new tab', detail: 'The application opened in a new tab; Ansly is working there.' },
    updatedAt: now + 1,
  })
  return true
}
