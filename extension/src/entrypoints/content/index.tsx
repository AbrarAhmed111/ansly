import { createRoot } from 'react-dom/client'
import { App, type OutreachInbox } from '@/components/content/App'
import { CONTENT_CSS } from '@/components/content/styles'
import { peekJob } from '@/lib/job/detect'
import { isLinkedInPostSearchUrl } from '@/lib/leads/linkedin-posts'
import { send, type TabMessage } from '@/lib/messages'
import type { Settings } from '@/lib/settings'

const WEB_ORIGIN = (import.meta.env.WXT_WEB_URL || 'http://localhost:3000').replace(/\/+$/, '')

// Set while a live copy of this script is running in this frame.
const LOADED = Symbol.for('ansly.content')

// Not declared in the manifest: the background registers it per enabled site,
// and the popup / shortcut inject it once for "Scan this page" (see lib/sites.ts).
export default defineContentScript({
  registration: 'runtime',
  async main(ctx) {
    // Not on the Ansly web app itself (its own forms are the profile).
    if (window.location.origin === WEB_ORIGIN) return
    // A one-time scan on an enabled site, or a second scan, must not mount twice.
    const w = window as unknown as Record<symbol, boolean>
    if (w[LOADED]) return
    w[LOADED] = true
    ctx.onInvalidated(() => delete w[LOADED])

    // The popup's Job Outreach button and Ctrl+Shift+E can open the card on any page, before anything else would
    // show UI here. This listener stays for the page's life: requests that arrive before the App mounts wait in
    // `pending` (in order, none dropped), later ones go straight to the App.
    const pending: (string | undefined)[] = []
    let deliver: ((text?: string) => void) | null = null
    const outreachInbox: OutreachInbox = {
      connect(fn) {
        deliver = fn
        for (const text of pending.splice(0)) fn(text)
        return () => {
          deliver = null
        }
      },
    }
    let wake: (() => void) | null = null
    // With Job Outreach on, its pill shows on every page Ansly runs on (top frame), form or not.
    const outreachEverywhere = (s: Settings) => window.top === window && s.enabled && s.quickOutreach
    const earlyListener = (message: TabMessage) => {
      if (message?.type === 'settingsChanged' && outreachEverywhere(message.settings)) {
        wake?.()
        return undefined
      }
      if (message?.type !== 'openOutreach' || window.top !== window) return undefined
      if (deliver) deliver(message.text)
      else pending.push(message.text)
      wake?.()
      return Promise.resolve({ ok: true })
    }
    browser.runtime.onMessage.addListener(earlyListener)
    ctx.onInvalidated(() => browser.runtime.onMessage.removeListener(earlyListener))

    // Pages without text fields or a job posting never get UI.
    const hasFields = () => Boolean(document.querySelector('textarea, input, [contenteditable]'))
    const hasJob = () => Boolean(peekJob(document))
    const hasPostSearch = () => isLinkedInPostSearchUrl(window.location.href)
    const early = await send('getSettings', null)
    const always = early.ok && outreachEverywhere(early.data)
    if (!always && !hasFields() && !hasJob() && !hasPostSearch() && pending.length === 0) {
      // ...unless they arrive later (single-page apps). The job check is throttled: it reads more of the page.
      await new Promise<void>((resolve) => {
        wake = () => {
          observer.disconnect()
          resolve()
        }
        let lastJobCheck = 0
        const observer = new MutationObserver(() => {
          const now = Date.now()
          const jobReady = now - lastJobCheck > 1000 && ((lastJobCheck = now), hasJob())
          if (hasFields() || jobReady) {
            observer.disconnect()
            resolve()
          }
        })
        observer.observe(document.documentElement, { childList: true, subtree: true })
        ctx.onInvalidated(() => observer.disconnect())
      })
    }
    if (ctx.isInvalid) return

    // Our own element + shadow root: page CSS can't style our UI, and ours can't leak into the page.
    const host = document.createElement('ansly-root')
    host.style.cssText = 'position: static !important; display: block !important;'
    const shadow = host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = CONTENT_CSS
    shadow.appendChild(style)
    const mount = document.createElement('div')
    shadow.appendChild(mount)
    document.documentElement.appendChild(host)

    const subscribe = (onChange: (s: Settings) => void) => {
      const listener = (message: TabMessage) => {
        if (message.type === 'settingsChanged') onChange(message.settings)
      }
      browser.runtime.onMessage.addListener(listener)
      return () => browser.runtime.onMessage.removeListener(listener)
    }

    const settings = await send('getSettings', null)
    if (!settings.ok) throw new Error(`Could not load Ansly settings: ${settings.error.message}`)
    wake = null
    const root = createRoot(mount)
    root.render(<App host={host} initialSettings={settings.data} subscribe={subscribe} outreachInbox={outreachInbox} />)

    ctx.onInvalidated(() => {
      root.unmount()
      host.remove()
    })
  },
})
