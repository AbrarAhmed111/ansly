export type InterventionKind =
  | 'login'
  | 'two_factor'
  | 'unknown_required_field'
  | 'unsupported_upload'
  | 'session_expired'

export interface Intervention {
  kind: InterventionKind
  title: string
  detail: string
}

export function detectLoginOrSession(doc: Document): Intervention | null {
  const text = `${doc.title} ${doc.body?.innerText ?? ''}`.toLowerCase()
  if (/\b(two[- ]factor|2fa|verification code|enter the code)\b/.test(text)) {
    return {
      kind: 'two_factor',
      title: 'Verification required',
      detail: 'Complete the login or two-factor verification in the browser, then press Resume.',
    }
  }
  if (/\b(sign in|log in|login|required to continue)\b/.test(text) && !/\b(job|application|employee)\b/.test(text)) {
    return {
      kind: 'login',
      title: 'Sign in required',
      detail: 'Ansly cannot continue until the application session is valid. Sign in, then press Resume.',
    }
  }
  return null
}

export function fingerprintPage(doc: Document): string {
  const text = `${doc.title}|${doc.body?.innerText ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 4000)
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${(hash >>> 0).toString(16)}:${text.length}`
}
