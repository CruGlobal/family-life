import type { ScheduledEvent } from 'aws-lambda'
import { runRegistrationsToSF } from '../core/orchestrator.js'
import { createServices } from '../services/index.js'
import { flushErrors, reportError } from '../config/index.js'
import { logger } from '../utils/logging.js'

export async function handler(_event: ScheduledEvent): Promise<void> {
  logger.info('registrationsToSF handler invoked')

  try {
    const services = createServices()
    const result = await runRegistrationsToSF(services)

    logger.info('registrationsToSF handler complete', {
      conferencesProcessed: result.conferencesProcessed,
      totalRecords: result.totalRecords,
      insertSuccess: result.insertResult.successCount,
    })
  } catch (err) {
    logger.error('registrationsToSF handler failed', err)
    reportError(err instanceof Error ? err : new Error(String(err)))
    // Send it before the Lambda freezes, but never wait more than 5 seconds.
    await flushErrors()
    throw err
  }
}
