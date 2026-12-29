import type { Logger } from 'homebridge'

/**
 * Centralized error handling utilities
 */

/** The cloud could not be reached, or had a problem of its own. Trying again later can work. */
export class CloudUnreachableError extends Error {}

/** Whether an HTTP status is a problem of the cloud, and not a refusal of what was asked */
export function isCloudProblem(status: number): boolean {
  return status >= 500 || status === 408 || status === 429
}

/** The error for an answer with this HTTP status */
export function responseError(message: string, status: number): Error {
  return isCloudProblem(status)
    ? new CloudUnreachableError(message)
    : new Error(message)
}

/** The same as fetch, with a CloudUnreachableError when there is no connection */
export async function cloudFetch(...request: Parameters<typeof fetch>): Promise<Response> {
  try {
    return await fetch(...request)
  } catch (error: any) {
    throw new CloudUnreachableError(`Could not reach the SharkNinja cloud: ${error?.cause?.message || error?.message || error}`, { cause: error })
  }
}

/**
 * Logs a rejected promise with consistent formatting
 * @param log - The logger instance
 * @param operation - Description of the operation that failed
 * @param error - Optional error details
 */
export function logRejectedPromise(log: Logger, operation: string, error?: unknown): void {
  log.debug(`Promise Rejected with ${operation}.`)
  if (error) {
    log.debug(`Error details: ${error}`)
  }
}

/**
 * Creates a promise rejection handler that logs the error
 * @param log - The logger instance
 * @param operation - Description of the operation that failed
 * @returns A function that can be used with .catch()
 */
export function createPromiseRejectionHandler(log: Logger, operation: string) {
  return (error?: unknown) => {
    logRejectedPromise(log, operation, error)
  }
}
