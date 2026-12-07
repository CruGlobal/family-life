import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resetConfig } from '@/config/index.js'

vi.mock('@/core/orchestrator.js', () => ({
  runRegistrationsToSF: vi.fn(),
}))

vi.mock('@/services/index.js', () => ({
  createServices: vi.fn(() => ({
    ert: {},
    salesforce: {},
    ssm: {},
  })),
}))

vi.mock('@/config/rollbar.js', () => ({
  reportError: vi.fn(),
  flushErrors: vi.fn().mockResolvedValue(undefined),
}))

describe('registrationsToSF handler', () => {
  beforeEach(() => {
    resetConfig()
    process.env.ERT_BASE_URL = 'https://api.test.com'
    process.env.ERT_API_KEY = 'test-key'
    process.env.SF_LOGIN_URL = 'https://test.sf.com'
    process.env.SF_CLIENT_ID = 'sf-id'
    process.env.SF_CLIENT_SECRET = 'sf-secret'
    process.env.SSM_LAST_IMPORT_DATE_PARAM = '/test/param'
  })

  afterEach(() => {
    resetConfig()
    vi.clearAllMocks()
  })

  it('calls runRegistrationsToSF with created services', async () => {
    const { runRegistrationsToSF } = await import('@/core/orchestrator.js')
    ;(runRegistrationsToSF as ReturnType<typeof vi.fn>).mockResolvedValue({
      conferencesProcessed: 1,
      totalRecords: 2,
      insertResult: { successCount: 2, errorCount: 0, errors: [] },
    })

    const { handler } = await import('@/handlers/registrations-to-sf.js')
    await handler({} as never)

    expect(runRegistrationsToSF).toHaveBeenCalled()
  })

  it('reports nothing on success', async () => {
    const { runRegistrationsToSF } = await import('@/core/orchestrator.js')
    ;(runRegistrationsToSF as ReturnType<typeof vi.fn>).mockResolvedValue({
      conferencesProcessed: 1,
      totalRecords: 2,
      insertResult: { successCount: 2, errorCount: 0, errors: [] },
    })
    const { reportError } = await import('@/config/rollbar.js')

    const { handler } = await import('@/handlers/registrations-to-sf.js')
    await handler({} as never)

    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports the error, flushes, then re-throws on failure', async () => {
    const { runRegistrationsToSF } = await import('@/core/orchestrator.js')
    const failure = new Error('Sync failed')
    ;(runRegistrationsToSF as ReturnType<typeof vi.fn>).mockRejectedValue(failure)

    const { reportError, flushErrors } = await import('@/config/rollbar.js')
    let finishFlush: () => void = () => {}
    ;(flushErrors as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishFlush = resolve
      })
    )

    const { handler } = await import('@/handlers/registrations-to-sf.js')
    let settled = false
    const run = handler({} as never).finally(() => {
      settled = true
    })

    await vi.waitFor(() => expect(flushErrors).toHaveBeenCalled())
    expect(reportError).toHaveBeenCalledWith(failure)
    const reportOrder = (reportError as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const flushOrder = (flushErrors as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    expect(reportOrder).toBeLessThan(flushOrder)

    // The handler must not return until the flush is done.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)

    finishFlush()
    await expect(run).rejects.toThrow('Sync failed')
    expect(settled).toBe(true)
  })

  it('wraps a non-Error failure before reporting it', async () => {
    const { runRegistrationsToSF } = await import('@/core/orchestrator.js')
    ;(runRegistrationsToSF as ReturnType<typeof vi.fn>).mockRejectedValue('plain string')
    const { reportError, flushErrors } = await import('@/config/rollbar.js')

    const { handler } = await import('@/handlers/registrations-to-sf.js')
    await expect(handler({} as never)).rejects.toBe('plain string')

    expect(reportError).toHaveBeenCalledWith(new Error('plain string'))
    expect(flushErrors).toHaveBeenCalled()
  })
})
