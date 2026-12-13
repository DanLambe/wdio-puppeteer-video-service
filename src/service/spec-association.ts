// The service and reporter share a WDIO worker. A reload can close a spec
// recording before the test's outcome arrives, or between tests. Retire its
// ID once both the recording and its last test or scenario have finished.
interface SpecAssociation {
  id: string | null
  closed: boolean
  reported: boolean
}

const entries = new Map<string, SpecAssociation | undefined>()

const workerKey = (runId: string, cid: string): string =>
  JSON.stringify([runId, cid])

interface SpecEntryTracker {
  readonly current: string | null | undefined
  finishEntity(): void
  dispose(): void
}

export const trackSpecEntry = (
  runId: string,
  cid: string,
): SpecEntryTracker => {
  const key = workerKey(runId, cid)
  entries.set(key, undefined)
  return {
    get current() {
      return entries.get(key)?.id
    },
    finishEntity() {
      const entry = entries.get(key)
      if (entry) {
        entry.reported = true
        if (entry.closed) {
          entry.id = null
        }
      }
    },
    dispose: () => entries.delete(key),
  }
}

export const noteSpecEntry = (runId: string, cid: string, id: string): void => {
  const key = workerKey(runId, cid)
  if (entries.has(key)) {
    entries.set(key, { id, closed: false, reported: false })
  }
}

export const closeSpecEntry = (
  runId: string,
  cid: string,
  id: string,
): void => {
  const entry = entries.get(workerKey(runId, cid))
  if (entry?.id === id) {
    entry.closed = true
    if (entry.reported) {
      entry.id = null
    }
  }
}
