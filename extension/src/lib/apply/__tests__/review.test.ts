import { beforeEach, describe, expect, it } from 'vitest'
import { findSubmitControls, findVisibleReviewSubmit } from '../review'

function setVisible(element: HTMLElement) {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(0, 0, 200, 40),
  })
}

describe('final review submission detection', () => {
  beforeEach(() => document.body.replaceChildren())

  it('finds a visible native Submit Application button', () => {
    document.body.innerHTML = '<footer><button type="submit">Submit Application</button></footer>'
    setVisible(document.querySelector('button')!)
    expect(findVisibleReviewSubmit(document)?.label).toBe('Submit Application')
  })

  it('finds a custom role button with an accessible name', () => {
    document.body.innerHTML = '<main><div role="button" aria-label="Complete your application"></div></main>'
    setVisible(document.querySelector('[role="button"]')!)
    expect(findVisibleReviewSubmit(document)?.label).toBe('Complete your application')
  })

  it('returns an identified disabled submit instead of using Continue', () => {
    document.body.innerHTML = '<button type="submit" disabled>Submit your application</button><button>Continue</button>'
    setVisible(document.querySelector('button')!)
    setVisible(document.querySelectorAll('button')[1]!)
    const candidate = findVisibleReviewSubmit(document)
    expect(candidate?.enabled).toBe(false)
    expect(candidate?.label).toBe('Submit your application')
  })

  it('distinguishes ordinary Continue controls from final submit', () => {
    document.body.innerHTML = '<button>Continue</button><button>Save for later</button>'
    setVisible(document.querySelectorAll('button')[0]!)
    setVisible(document.querySelectorAll('button')[1]!)
    expect(findSubmitControls(document)).toHaveLength(0)
  })
})
