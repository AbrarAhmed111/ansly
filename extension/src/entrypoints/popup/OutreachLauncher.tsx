import { useEffect, useState } from 'react'
import { Icon, IconTile } from '@/components/brand'
import { Outreach, type PageTextSource } from '@/components/outreach/Outreach'
import { quickOutreachItem, type QuickOutreachState } from '@/lib/outreach/quick'
import { injectIntoTab } from '@/lib/sites'

/** Text the user selected on the current tab (any frame). Opening the popup grants activeTab for this. */
async function tabSelection(): Promise<string> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  if (tab?.id == null || !tab.url?.startsWith('http')) return ''
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => window.getSelection()?.toString() ?? '',
    })
    return results
      .map((r) => (typeof r.result === 'string' ? r.result : ''))
      .sort((a, b) => b.length - a.length)[0]
      ?.trim() ?? ''
  } catch {
    return ''
  }
}

const TAB_SELECTION: PageTextSource = {
  label: 'Use selected text',
  title: 'Use the text selected on this page',
  read: tabSelection,
  emptyHint: 'Select the job ad on the page first, then click this again.',
}

/** Opens the Job Outreach card at the bottom right of the current page (injecting Ansly once if needed). */
async function openOnPage(): Promise<boolean> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  if (tab?.id == null || !tab.url?.startsWith('http')) return false
  const message = { ansly: true, type: 'openOutreach' } as const
  const ask = async () => {
    try {
      return Boolean(await browser.tabs.sendMessage(tab.id!, message, { frameId: 0 }))
    } catch {
      return false
    }
  }
  if (await ask()) return true
  try {
    await injectIntoTab(tab.id)
  } catch {
    return false
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (await ask()) return true
  }
  return false
}

function statusLine(state: QuickOutreachState | null): { text: string; tone: 'accent' | 'success' | 'warning' } | null {
  if (!state) return null
  if (state.phase === 'working') return { text: 'Writing your email…', tone: 'accent' }
  if (state.phase === 'review') return { text: state.sending ? 'Sending…' : 'An email is waiting for your review.', tone: 'warning' }
  if (state.phase === 'sent') return { text: `Sent to ${state.result.recipient_email ?? 'the employer'}.`, tone: 'success' }
  return null
}

/**
 * The popup's Job Outreach entry: opens the card on the page (bottom right, beside Apply with Ansly).
 * Pages Ansly can't run on (browser pages, the web store) get the same form here instead.
 */
export function OutreachLauncher() {
  const [inline, setInline] = useState(false)
  const [opening, setOpening] = useState(false)
  const [state, setState] = useState<QuickOutreachState | null>(null)
  const [shortcut, setShortcut] = useState<string | null>(null)

  useEffect(() => {
    void quickOutreachItem.getValue().then(setState)
    void browser.commands.getAll().then((commands) => {
      setShortcut(commands.find((c) => c.name === 'outreach-selection')?.shortcut || null)
    })
    return quickOutreachItem.watch(setState)
  }, [])

  if (inline) return <Outreach source={TAB_SELECTION} surface="popup" />

  const open = async () => {
    setOpening(true)
    if (await openOnPage()) window.close()
    else setInline(true)
    setOpening(false)
  }

  const status = statusLine(state)
  return (
    <section className="card" aria-label="Job Outreach">
      <div className="card-head">
        <IconTile icon="mail" tone="accent" />
        <div className="card-head-text">
          <h2>Job Outreach</h2>
          <p className="muted">Paste a job ad. Ansly writes the email and sends it from your Gmail.</p>
        </div>
      </div>
      {status && (
        <p className={`badge t-${status.tone} launcher-status`}>
          <span className="dot" />
          {status.text}
        </p>
      )}
      {shortcut && !status && (
        <p className="launcher-tip">
          <span>Faster: select a job post on any page and press</span>
          <span className="kbd static">{shortcut}</span>
        </p>
      )}
      <div className="actions">
        <button className="btn primary" disabled={opening} onClick={() => void open()}>
          <Icon name="mail" size={15} />
          {opening ? 'Opening…' : status ? 'Open Job Outreach' : 'Write an email'}
        </button>
      </div>
    </section>
  )
}
