const DISMISSED_PREFIX = 'ansly:apply-offer-dismissed:'
const ANSWER_PREFIX = 'ansly:application-answer:'

export function wasApplyOfferDismissed(sessionKey: string): boolean {
  try {
    return window.sessionStorage.getItem(`${DISMISSED_PREFIX}${sessionKey}`) === '1'
  } catch {
    return false
  }
}

export function rememberApplyOfferDismissal(sessionKey: string): void {
  try {
    window.sessionStorage.setItem(`${DISMISSED_PREFIX}${sessionKey}`, '1')
  } catch {
    // The in-memory dismissal state remains active when session storage is unavailable.
  }
}

export function rememberApplicationAnswer(sessionKey: string, question: string, answer: string): void {
  try {
    window.sessionStorage.setItem(`${ANSWER_PREFIX}${sessionKey}:${question.toLowerCase()}`, answer)
  } catch {
    // The in-memory workflow retains answers as the component remains mounted.
  }
}

export function recallApplicationAnswer(sessionKey: string, question: string): string | null {
  try {
    return window.sessionStorage.getItem(`${ANSWER_PREFIX}${sessionKey}:${question.toLowerCase()}`)
  } catch {
    return null
  }
}
