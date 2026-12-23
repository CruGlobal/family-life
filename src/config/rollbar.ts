// Error reporting to Flightdeck, through the Rollbar SDK (Flightdeck speaks
// Rollbar's protocol).
//
// The Lambda's Terraform (`flightdeck = { errors = true }`) sets
// ROLLBAR_ACCESS_TOKEN (an SSM parameter), ROLLBAR_ENDPOINT and ENVIRONMENT in
// stage and production. They are absent locally and in CI, which is normal:
// then nothing is reported and nothing warns about it.
import Rollbar from 'rollbar'

// The longest the handler waits for its reports to send.
export const FLUSH_TIMEOUT_MS = 5000

// A notifier, or null unless both the token and the endpoint are set.
export function createErrorReporter(): Rollbar | null {
  const { ROLLBAR_ACCESS_TOKEN, ROLLBAR_ENDPOINT } = process.env
  if (!ROLLBAR_ACCESS_TOKEN || !ROLLBAR_ENDPOINT) return null

  return new Rollbar({
    accessToken: ROLLBAR_ACCESS_TOKEN,
    // Without it the SDK sends to rollbar.com, where nobody sees the errors.
    endpoint: ROLLBAR_ENDPOINT,
    environment: process.env.ENVIRONMENT,
    // GIT_SHA is the commit the pipeline built the image from. A local build has
    // none, so it falls back to the git short hash esbuild writes in at build
    // time. Keep `process.env.SOURCEMAP_VERSION` spelled out like this: esbuild
    // only replaces that exact expression.
    codeVersion: process.env.GIT_SHA || process.env.SOURCEMAP_VERSION || undefined
  })
}

// Created on first use, so env set after the imports counts.
let reporter: Rollbar | null | undefined

export function getErrorReporter(): Rollbar | null {
  if (reporter === undefined) reporter = createErrorReporter()
  return reporter
}

// Queues one error. `extra` is plain details only (ids, counts). Never pass a
// raw event or an ERT or Salesforce response: they carry tokens and personal
// data.
export function reportError(
  error: Error,
  extra: Record<string, unknown> = {},
  notifier: Rollbar | null = getErrorReporter()
): void {
  notifier?.error(error, extra)
}

// Waits for queued reports to send, but never longer than `ms`. The SDK's own
// wait has no time limit.
export function flushErrors(
  ms: number = FLUSH_TIMEOUT_MS,
  notifier: Rollbar | null = getErrorReporter()
): Promise<void> {
  if (!notifier) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    notifier.wait(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}
