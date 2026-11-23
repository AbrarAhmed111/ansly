import { describe, expect, it, vi } from 'vitest'
import { whileAlive } from '../keepalive'

describe('whileAlive', () => {
  it('pings the extension while requests are pending, then stops', async () => {
    vi.useFakeTimers()
    const ping = vi.fn()
    let finishFirst!: () => void
    let finishSecond!: () => void
    const first = whileAlive(() => new Promise<string>((resolve) => (finishFirst = () => resolve('a'))), { ping })
    const second = whileAlive(() => new Promise<string>((resolve) => (finishSecond = () => resolve('b'))), { ping })

    vi.advanceTimersByTime(45_000)
    expect(ping).toHaveBeenCalledTimes(2)

    finishFirst()
    expect(await first).toBe('a')
    vi.advanceTimersByTime(20_000)
    expect(ping).toHaveBeenCalledTimes(3) // still one request pending

    finishSecond()
    expect(await second).toBe('b')
    vi.advanceTimersByTime(60_000)
    expect(ping).toHaveBeenCalledTimes(3)
    vi.useRealTimers()
  })

  it('stops pinging when the request fails', async () => {
    vi.useFakeTimers()
    const ping = vi.fn()
    await expect(whileAlive(() => Promise.reject(new Error('boom')), { ping })).rejects.toThrow('boom')
    vi.advanceTimersByTime(60_000)
    expect(ping).not.toHaveBeenCalled()
    vi.useRealTimers()
  })
})
