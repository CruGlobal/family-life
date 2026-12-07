import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type Rollbar from 'rollbar'

vi.mock('rollbar', () => ({
  default: vi.fn(function () {
    return { error: vi.fn(), wait: vi.fn() }
  }),
}))

const ROLLBAR_ENV = ['ROLLBAR_ACCESS_TOKEN', 'ROLLBAR_ENDPOINT', 'ENVIRONMENT', 'GIT_SHA', 'SOURCEMAP_VERSION']

function fakeNotifier(wait: (callback: () => void) => void = () => {}) {
  return { error: vi.fn(), wait: vi.fn(wait) } as unknown as Rollbar & {
    error: ReturnType<typeof vi.fn>
    wait: ReturnType<typeof vi.fn>
  }
}

describe('error reporting', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    for (const name of ROLLBAR_ENV) delete process.env[name]
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    vi.clearAllMocks()
    vi.useRealTimers()
    vi.resetModules()
  })

  describe('createErrorReporter', () => {
    it('builds no notifier when the token is missing', async () => {
      process.env.ROLLBAR_ENDPOINT = 'https://flightdeck.example/api/1/item/'
      const { default: RollbarMock } = await import('rollbar')
      const { createErrorReporter } = await import('@/config/rollbar.js')

      expect(createErrorReporter()).toBeNull()
      expect(RollbarMock).not.toHaveBeenCalled()
    })

    it('builds no notifier when the endpoint is missing', async () => {
      process.env.ROLLBAR_ACCESS_TOKEN = 'server-token'
      const { default: RollbarMock } = await import('rollbar')
      const { createErrorReporter } = await import('@/config/rollbar.js')

      expect(createErrorReporter()).toBeNull()
      expect(RollbarMock).not.toHaveBeenCalled()
    })

    it('points the SDK at the endpoint with the environment and code version', async () => {
      process.env.ROLLBAR_ACCESS_TOKEN = 'server-token'
      process.env.ROLLBAR_ENDPOINT = 'https://flightdeck.example/api/1/item/'
      process.env.ENVIRONMENT = 'staging'
      process.env.SOURCEMAP_VERSION = 'abc1234'
      const { default: RollbarMock } = await import('rollbar')
      const { createErrorReporter } = await import('@/config/rollbar.js')

      expect(createErrorReporter()).not.toBeNull()
      expect(RollbarMock).toHaveBeenCalledWith({
        accessToken: 'server-token',
        endpoint: 'https://flightdeck.example/api/1/item/',
        environment: 'staging',
        codeVersion: 'abc1234',
      })
    })

    it('prefers GIT_SHA over SOURCEMAP_VERSION for the code version', async () => {
      process.env.ROLLBAR_ACCESS_TOKEN = 'server-token'
      process.env.ROLLBAR_ENDPOINT = 'https://flightdeck.example/api/1/item/'
      process.env.GIT_SHA = 'def5678'
      process.env.SOURCEMAP_VERSION = 'abc1234'
      const { default: RollbarMock } = await import('rollbar')
      const { createErrorReporter } = await import('@/config/rollbar.js')

      createErrorReporter()
      expect(RollbarMock).toHaveBeenCalledWith(expect.objectContaining({ codeVersion: 'def5678' }))
    })

    it('leaves the code version unset when there is none', async () => {
      process.env.ROLLBAR_ACCESS_TOKEN = 'server-token'
      process.env.ROLLBAR_ENDPOINT = 'https://flightdeck.example/api/1/item/'
      const { default: RollbarMock } = await import('rollbar')
      const { createErrorReporter } = await import('@/config/rollbar.js')

      createErrorReporter()
      expect(RollbarMock).toHaveBeenCalledWith(expect.objectContaining({ codeVersion: undefined }))
    })
  })

  describe('getErrorReporter', () => {
    it('builds the notifier once, on first use', async () => {
      const { default: RollbarMock } = await import('rollbar')
      const { getErrorReporter } = await import('@/config/rollbar.js')

      // Set after the import: still counts, because nothing is built yet.
      process.env.ROLLBAR_ACCESS_TOKEN = 'server-token'
      process.env.ROLLBAR_ENDPOINT = 'https://flightdeck.example/api/1/item/'

      const first = getErrorReporter()
      expect(first).not.toBeNull()
      expect(getErrorReporter()).toBe(first)
      expect(RollbarMock).toHaveBeenCalledTimes(1)
    })

    it('is null locally and in CI', async () => {
      const { getErrorReporter, reportError, flushErrors } = await import('@/config/rollbar.js')

      expect(getErrorReporter()).toBeNull()
      expect(() => reportError(new Error('boom'))).not.toThrow()
      await expect(flushErrors()).resolves.toBeUndefined()
    })
  })

  describe('reportError', () => {
    it('sends the error with plain extra details', async () => {
      const { reportError } = await import('@/config/rollbar.js')
      const notifier = fakeNotifier()
      const error = new Error('boom')

      reportError(error, { conferenceId: 'c-1' }, notifier)

      expect(notifier.error).toHaveBeenCalledWith(error, { conferenceId: 'c-1' })
    })

    it('does nothing without a notifier', async () => {
      const { reportError } = await import('@/config/rollbar.js')

      expect(() => reportError(new Error('boom'), {}, null)).not.toThrow()
    })
  })

  describe('flushErrors', () => {
    it('resolves once the SDK says queued reports are sent', async () => {
      vi.useFakeTimers()
      const { flushErrors } = await import('@/config/rollbar.js')
      let sent: () => void = () => {}
      const notifier = fakeNotifier((callback) => {
        sent = callback
      })

      let done = false
      const flushed = flushErrors(5000, notifier).then(() => {
        done = true
      })

      await vi.advanceTimersByTimeAsync(1000)
      expect(done).toBe(false)

      sent()
      await flushed
      expect(done).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('resolves at the time limit when the SDK never calls back', async () => {
      vi.useFakeTimers()
      const { flushErrors, FLUSH_TIMEOUT_MS } = await import('@/config/rollbar.js')
      const notifier = fakeNotifier()

      let done = false
      const flushed = flushErrors(undefined, notifier).then(() => {
        done = true
      })

      await vi.advanceTimersByTimeAsync(FLUSH_TIMEOUT_MS - 1)
      expect(done).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await flushed
      expect(done).toBe(true)
      expect(notifier.wait).toHaveBeenCalledTimes(1)
    })

    it('defaults to a 5 second limit', async () => {
      const { FLUSH_TIMEOUT_MS } = await import('@/config/rollbar.js')

      expect(FLUSH_TIMEOUT_MS).toBe(5000)
    })

    it('resolves at once without a notifier', async () => {
      const { flushErrors } = await import('@/config/rollbar.js')

      await expect(flushErrors(5000, null)).resolves.toBeUndefined()
    })
  })
})
