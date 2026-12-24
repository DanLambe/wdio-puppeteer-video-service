// The optional reporter consumes one binding per execution. The service
// publishes it at every begin, including continued spans and exclusions.
// Service completion (including reload) never consumes a reporter binding.
const entries = new Map<string, string | null | undefined>()

const workerKey = (runId: string, cid: string): string =>
  JSON.stringify([runId, cid])

interface ManifestEntryTracker {
  readonly current: string | null | undefined
  finishEntity(): void
  dispose(): void
}

export const trackManifestEntry = (
  runId: string,
  cid: string,
): ManifestEntryTracker => {
  const key = workerKey(runId, cid)
  entries.set(key, null)
  return {
    get current() {
      return entries.get(key)
    },
    finishEntity() {
      if (entries.get(key) !== undefined) {
        entries.set(key, null)
      }
    },
    dispose: () => entries.delete(key),
  }
}

export const noteManifestEntry = (
  runId: string,
  cid: string,
  id: string | undefined,
): void => {
  const key = workerKey(runId, cid)
  if (entries.has(key)) {
    entries.set(key, id)
  }
}
