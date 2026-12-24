import { fileURLToPath } from 'node:url'

// A run that sets WDIO_SPOOL_PROMOTE_BYTES loads the service with that spool
// promote limit, and one that sets WDIO_TARGET_MISS_LOG the service that finds
// no page by its target id; otherwise the service as published.
const resolveServiceModule = (): string => {
  if (process.env.WDIO_SPOOL_PROMOTE_BYTES) {
    return './promote-limit-service.ts'
  }
  if (process.env.WDIO_TARGET_MISS_LOG) {
    return './target-miss-service.ts'
  }
  return '../../src/index.ts'
}

export const videoServiceModulePath = fileURLToPath(
  new URL(resolveServiceModule(), import.meta.url),
)
