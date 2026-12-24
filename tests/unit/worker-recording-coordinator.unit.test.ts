import type { Frameworks } from '@wdio/types'
import { describe, expect, it, vi } from 'vitest'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import { PARALLEL_MODE_UNSUPPORTED_REASON } from '../../src/service/parallel-mode.js'
import {
  normalizeScenarioEntity,
  normalizeTestEntity,
} from '../../src/service/recording-entity.js'
import {
  type RecordingAllurePort,
  type RecordingManifestPort,
  type RecordingMediaFinalization,
  type WorkerRecordingActions,
  WorkerRecordingCoordinator,
} from '../../src/service/worker-recording-coordinator.js'
import type { WdioPuppeteerVideoServiceOptions } from '../../src/types.js'
import type { SlugMetadata } from '../../src/video-name-utils.js'

const createEntity = (
  title = 'records checkout',
  overrides: Partial<Frameworks.Test> = {},
  context: unknown = {},
) =>
  normalizeTestEntity(
    {
      type: 'test',
      title,
      fullTitle: `suite ${title}`,
      file: 'tests/specs/checkout.spec.ts',
      pending: false,
      ...overrides,
    } as Frameworks.Test,
    context,
    'mocha',
    'test',
  )

const createScenarioEntity = (
  pickleId: string,
  name = 'customer retries checkout',
) =>
  normalizeScenarioEntity(
    { pickle: { id: pickleId, name } } as Frameworks.World,
    { uri: 'features/checkout.feature' },
    'test',
  )

class FakeManifest implements RecordingManifestPort {
  currentEntryId: string | undefined
  readonly events: string[]
  readonly completed: unknown[] = []
  readonly attempts: number[] = []
  readonly results: [string, string][] = []
  failRecordResult: Error | undefined

  constructor(events: string[]) {
    this.events = events
  }

  async beginEntity(input: {
    scope: 'spec' | 'test'
    attempt?: number
  }): Promise<string> {
    this.events.push(`manifest:begin:${input.scope}`)
    this.attempts.push(input.attempt ?? 1)
    this.currentEntryId ??= `entry-${(this.completed.length + 1).toString()}`
    return this.currentEntryId
  }

  async completeCurrent(options: unknown): Promise<string | undefined> {
    this.events.push('manifest:complete')
    this.completed.push(options)
    const completedId = this.currentEntryId
    this.currentEntryId = undefined
    return completedId
  }

  async recordResult(result: string, entryId: string): Promise<void> {
    this.results.push([entryId, result])
    this.events.push(`manifest:result:${result}`)
    if (this.failRecordResult) {
      throw this.failRecordResult
    }
  }

  async recordSkippedEntity(
    input: {
      scope: 'spec' | 'test'
      test?: { title?: string }
      attempt?: number
    },
    options: { reason: string; result: string },
  ): Promise<string> {
    this.attempts.push(input.attempt ?? 1)
    this.events.push(
      `manifest:skipped:${input.scope}:${input.test?.title ?? ''}:${options.result}`,
    )
    this.completed.push(options)
    return 'skipped-entry'
  }
}

const createHarness = (
  serviceOptions: WdioPuppeteerVideoServiceOptions = {},
  harnessOptions: {
    availability?: { available: boolean; reason?: string }
    allureError?: Error
    finalization?: RecordingMediaFinalization
    finalizeError?: Error
    startError?: Error
    startResult?: boolean
  } = {},
) => {
  const events: string[] = []
  const manifest = new FakeManifest(events)
  const starts: Array<{
    metadata: Readonly<SlugMetadata>
    retryCount: number
  }> = []
  let active = false
  const paths = ['capture.webm']
  const actions: WorkerRecordingActions = {
    finalizeMedia: async (passed, keepArtifacts) => {
      events.push(
        `media:finalize:${passed.toString()}:${keepArtifacts.toString()}`,
      )
      if (harnessOptions.finalizeError) {
        throw harnessOptions.finalizeError
      }
      if (harnessOptions.finalization) {
        return harnessOptions.finalization
      }
      return { deferred: false, paths: keepArtifacts ? paths : [] }
    },
    finalizeMediaWithoutOutcome: async () => {
      events.push('media:finalize-without-outcome')
      if (harnessOptions.finalizeError) {
        throw harnessOptions.finalizeError
      }
      return harnessOptions.finalization ?? { deferred: false, paths }
    },
    getAvailability: () => harnessOptions.availability ?? { available: true },
    getRecordedPaths: () => paths,
    isRecordingActive: () => active,
    resetRecording: async () => {
      events.push('media:reset')
      active = false
    },
    runSerialized: async (task) => {
      events.push('serialized:begin')
      await task()
      events.push('serialized:end')
    },
    startRecording: async (metadata, retryCount) => {
      events.push(`media:start:${retryCount.toString()}`)
      starts.push({ metadata, retryCount })
      if (harnessOptions.startError) {
        throw harnessOptions.startError
      }
      const started = harnessOptions.startResult ?? true
      active = started
      return started
    },
  }
  const allure: RecordingAllurePort = {
    attachRetainedVideos: async (retainedPaths, passed) => {
      events.push(
        `allure:attach:${retainedPaths.join(',')}:${passed.toString()}`,
      )
      return {
        attachedPaths: [...retainedPaths],
        ...(harnessOptions.allureError
          ? { error: harnessOptions.allureError }
          : {}),
      }
    },
  }
  const log = vi.fn()
  const coordinator = new WorkerRecordingCoordinator({
    actions,
    allure,
    getLogLevel: () => 'trace',
    log,
    options: resolveServiceConfiguration(serviceOptions).options,
  })
  coordinator.configureSession({
    framework: 'mocha',
    manifest,
    specFileRetryAttempt: 0,
  })
  coordinator.beginWorker(['tests/specs/checkout.spec.ts'])

  return {
    coordinator,
    events,
    log,
    manifest,
    setActive(value: boolean) {
      active = value
    },
    starts,
  }
}

describe('worker recording coordinator', () => {
  it('infers retry-only attempts and starts the retry', async () => {
    const harness = createHarness({ recording: { attempts: 'retries' } })
    const entity = createEntity()

    await harness.coordinator.beginEntity(entity)
    await harness.coordinator.beginEntity(entity)

    expect(harness.starts).toHaveLength(1)
    expect(harness.starts[0]).toMatchObject({
      retryCount: 1,
      metadata: { retryToken: '_retry1' },
    })
    expect(harness.manifest.completed[0]).toMatchObject({
      decision: 'skipped',
      reason: 'not-a-retry-attempt',
    })
    expect(harness.manifest.attempts).toEqual([1, 2])
    expect(harness.log).toHaveBeenCalledWith(
      'debug',
      expect.stringContaining('retryCount=0'),
    )
  })

  it.each([
    {
      name: 'framework retry',
      entity: createEntity('framework retry', { _currentRetry: 3 }),
      specRetry: 1,
      expected: 3,
    },
    {
      name: 'spec-file retry',
      entity: createEntity('spec retry'),
      specRetry: 2,
      expected: 2,
    },
  ])('preserves $name precedence', async (scenario) => {
    const harness = createHarness({ recording: { attempts: 'retries' } })
    harness.coordinator.configureSession({
      framework: 'mocha',
      manifest: harness.manifest,
      specFileRetryAttempt: scenario.specRetry,
    })

    await harness.coordinator.beginEntity(scenario.entity)

    expect(harness.starts[0]?.retryCount).toBe(scenario.expected)
    expect(harness.manifest.attempts).toEqual([scenario.expected + 1])
  })

  it.each([
    {
      name: 'unavailable recording',
      availability: { available: false, reason: 'missing CDP' },
      options: {},
      expectedReason: 'missing CDP',
      entity: createEntity(),
    },
    {
      name: 'spec filtering',
      availability: { available: true },
      options: {
        recording: { filters: { excludeSpecs: ['*checkout.spec.ts'] } },
      },
      expectedReason: 'filtered',
      entity: createEntity(),
    },
    {
      name: 'pending filtering',
      availability: { available: true },
      options: {
        recording: { filters: { excludeTags: ['@skip-video'] } },
      },
      expectedReason: 'filtered',
      entity: createEntity(
        'pending test',
        { pending: true },
        { tags: ['@skip-video'] },
      ),
      expectedResult: 'skipped',
    },
  ])('journals $name before starting media', async (scenario) => {
    const harness = createHarness(scenario.options, {
      availability: scenario.availability,
    })

    await harness.coordinator.beginEntity(scenario.entity)

    expect(harness.starts).toHaveLength(0)
    expect(harness.manifest.completed[0]).toMatchObject({
      decision: 'skipped',
      reason: scenario.expectedReason,
      result: scenario.expectedResult ?? 'unknown',
    })
  })

  it.each(['filtered', PARALLEL_MODE_UNSUPPORTED_REASON])(
    'keeps worker retries on %s entries',
    async (reason) => {
      const harness = createHarness(
        {},
        { availability: { available: false, reason } },
      )
      harness.coordinator.configureSession({
        framework: 'mocha',
        manifest: harness.manifest,
        specFileRetryAttempt: 1,
      })
      await harness.coordinator.beginEntity(
        createEntity('retry', { _currentRetry: 1 }),
      )
      expect(harness.manifest.attempts).toEqual([2])
      expect(harness.starts).toHaveLength(0)
    },
  )

  it('aggregates spec results and finalizes one spec recording', async () => {
    const harness = createHarness({
      recording: { scope: 'spec', retain: 'failures' },
    })

    await harness.coordinator.beginEntity(createEntity('first test'))
    await harness.coordinator.beginEntity(createEntity('second test'))
    await harness.coordinator.endEntity({
      manifestResult: 'failed',
      passed: false,
    })
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })
    await harness.coordinator.finalizeSpecRecording()

    expect(harness.starts).toHaveLength(1)
    expect(
      harness.events.filter((event) => event.startsWith('media:finalize')),
    ).toEqual(['media:finalize:false:true'])
    expect(harness.manifest.completed).toHaveLength(1)
  })

  it.each(['test', 'spec'] as const)(
    'does not treat a runtime skip as failure for %s retention or Allure',
    async (scope) => {
      const harness = createHarness({
        recording: { scope, retain: 'failures' },
      })
      await harness.coordinator.beginEntity(createEntity('runtime pending'))
      await harness.coordinator.endEntity({
        manifestResult: 'skipped',
        passed: false,
      })
      if (scope === 'spec') {
        await harness.coordinator.finalizeSpecRecording()
      }
      expect(harness.events).toContain('manifest:result:skipped')
      expect(harness.events).toContain('media:finalize:true:false')
      expect(harness.events).toContain('allure:attach::true')
      expect(harness.events).not.toContain('media:finalize:false:true')
      expect(harness.manifest.completed[0]).toMatchObject({
        result: scope === 'spec' ? 'unknown' : 'skipped',
      })
    },
  )

  it('writes a whole skipped entry for each overlapping parallelMode test', async () => {
    const harness = createHarness(
      {},
      {
        availability: {
          available: false,
          reason: PARALLEL_MODE_UNSUPPORTED_REASON,
        },
      },
    )

    // parallelMode runs both tests' hooks at once.
    await Promise.all([
      harness.coordinator.beginEntity(createEntity('first parallel test')),
      harness.coordinator.beginEntity(createEntity('second parallel test')),
    ])
    await Promise.all([
      harness.coordinator.endEntity({ manifestResult: 'passed', passed: true }),
      harness.coordinator.endEntity({
        manifestResult: 'failed',
        passed: false,
      }),
    ])

    expect(harness.events).toEqual([
      'manifest:skipped:test:first parallel test:unknown',
      'manifest:skipped:test:second parallel test:unknown',
    ])
    expect(harness.manifest.completed).toEqual([
      { reason: PARALLEL_MODE_UNSUPPORTED_REASON, result: 'unknown' },
      { reason: PARALLEL_MODE_UNSUPPORTED_REASON, result: 'unknown' },
    ])
  })

  it('writes one skipped spec entry for a parallelMode spec', async () => {
    const harness = createHarness(
      { recording: { scope: 'spec' } },
      {
        availability: {
          available: false,
          reason: PARALLEL_MODE_UNSUPPORTED_REASON,
        },
      },
    )

    await harness.coordinator.beginEntity(createEntity('first parallel test'))
    await harness.coordinator.beginEntity(createEntity('second parallel test'))
    harness.coordinator.resetWorkerState()
    await harness.coordinator.beginEntity(createEntity('next spec test'))

    expect(harness.events).toEqual([
      'manifest:skipped:spec:first parallel test:unknown',
      'manifest:skipped:spec:next spec test:unknown',
    ])
  })

  it('keeps an earlier spec failure when a later entity is skipped', async () => {
    const harness = createHarness({
      recording: { scope: 'spec', retain: 'failures' },
    })
    await harness.coordinator.beginEntity(createEntity('failed test'))
    await harness.coordinator.endEntity({
      manifestResult: 'failed',
      passed: false,
    })
    await harness.coordinator.beginEntity(createEntity('runtime pending'))
    await harness.coordinator.endEntity({
      manifestResult: 'skipped',
      passed: false,
    })
    await harness.coordinator.finalizeSpecRecording()
    expect(harness.events).toContain('media:finalize:false:true')
  })

  it('retains an active spec recording after a retry begins', async () => {
    const harness = createHarness({
      recording: { attempts: 'all', retain: 'retries', scope: 'spec' },
    })

    await harness.coordinator.beginEntity(createEntity('retried spec'))
    await harness.coordinator.endEntity({
      manifestResult: 'failed',
      passed: false,
    })
    await harness.coordinator.beginEntity(
      createEntity('retried spec', { _currentRetry: 1 }),
    )
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })
    await harness.coordinator.finalizeSpecRecording()

    expect(
      harness.events.filter((event) => event.startsWith('media:finalize')),
    ).toEqual(['media:finalize:false:true'])
  })

  it('isolates an excluded failure between independent eligible spans', async () => {
    const harness = createHarness({
      recording: {
        scope: 'spec',
        retain: 'failures',
        filters: { excludeTags: ['@skip-video'] },
      },
    })

    await harness.coordinator.beginEntity(createEntity('recorded test'))
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })
    await harness.coordinator.beginEntity(
      createEntity('filtered test', {}, { tags: ['@skip-video'] }),
    )

    await harness.coordinator.endEntity({
      manifestResult: 'failed',
      passed: false,
    })
    await harness.coordinator.beginEntity(createEntity('next test'))
    await harness.coordinator.endEntity({
      manifestResult: 'failed',
      passed: false,
    })
    await harness.coordinator.finalizeSpecRecording()
    expect(harness.starts).toHaveLength(2)
    expect(harness.manifest.completed).toMatchObject([
      { decision: 'discarded' },
      { decision: 'skipped', reason: 'filtered' },
      { decision: 'recorded' },
    ])
    expect(
      harness.events.filter((event) => event.startsWith('media:finalize')),
    ).toEqual(['media:finalize:true:false', 'media:finalize:false:true'])
  })

  it.each(['test', 'spec'] as const)(
    'routes %s results without a reporter across reload, a gap and a retry',
    async (scope) => {
      const { coordinator, manifest, starts } = createHarness({
        recording: { scope, attempts: 'retries', retain: 'retries' },
      })
      const run = async (id: string, passed: boolean, reload = false) => {
        await coordinator.beginEntity(createScenarioEntity(id))
        if (reload) {
          await coordinator.finalizeInterruptedRecording()
        }
        await coordinator.endEntity({
          passed,
          manifestResult: passed ? 'passed' : 'failed',
        })
      }
      await run('one', false)
      await run('one', true, true)
      await run('two', false)
      await run('two', true)
      await run('three', false)
      await run('three', true)
      if (scope === 'spec') {
        await coordinator.finalizeSpecRecording()
      }
      await coordinator.endEntity({ passed: false, manifestResult: 'failed' })
      expect(starts.map((start) => start.retryCount)).toEqual([1, 1, 1])
      expect(manifest.attempts).toEqual([1, 2, 1, 2, 1, 2])
      expect(manifest.results).toEqual([
        ['entry-1', 'failed'],
        ['entry-2', 'passed'],
        ['entry-3', 'failed'],
        ['entry-4', 'passed'],
        ['entry-5', 'failed'],
        ['entry-6', 'passed'],
      ])
      expect(manifest.completed).toMatchObject([
        { decision: 'skipped' },
        { decision: 'recorded' },
        { decision: 'skipped' },
        { decision: 'recorded' },
        { decision: 'skipped' },
        { decision: 'recorded' },
      ])
    },
  )

  it('treats finalization without an active recording as a no-op', async () => {
    const harness = createHarness({ recording: { scope: 'spec' } })

    await expect(
      harness.coordinator.finalizeSpecRecording(),
    ).resolves.toBeUndefined()

    expect(harness.events).not.toContain('media:reset')
  })

  it('completes the manifest, attaches Allure, then resets recording state', async () => {
    const harness = createHarness({ recording: { retain: 'all' } })
    await harness.coordinator.beginEntity(createEntity())

    await harness.coordinator.endEntity({
      manifestResult: 'failed',
      passed: false,
    })

    const finalizationEvents = harness.events.filter(
      (event) =>
        event.startsWith('media:finalize') ||
        event === 'manifest:complete' ||
        event.startsWith('allure:attach') ||
        event === 'media:reset',
    )
    expect(finalizationEvents.slice(-4)).toEqual([
      'media:finalize:false:true',
      'manifest:complete',
      'allure:attach:capture.webm:false',
      'media:reset',
    ])
  })

  it('defers manifest result failures until media cleanup completes', async () => {
    const harness = createHarness({ recording: { retain: 'all' } })
    await harness.coordinator.beginEntity(createEntity())
    harness.manifest.failRecordResult = new Error('journal unavailable')

    await expect(
      harness.coordinator.endEntity({
        manifestResult: 'failed',
        passed: false,
      }),
    ).rejects.toThrow('journal unavailable')
    expect(harness.events).toContain('media:reset')
  })

  it('journals media failures, preserves recorded paths, and resets', async () => {
    const mediaError = new Error('merge failed')
    const harness = createHarness(
      { recording: { retain: 'all' } },
      { finalizeError: mediaError },
    )
    await harness.coordinator.beginEntity(createEntity())

    await expect(
      harness.coordinator.endEntity({
        manifestResult: 'failed',
        passed: false,
      }),
    ).rejects.toBe(mediaError)

    expect(harness.manifest.completed.at(-1)).toMatchObject({
      decision: 'failed',
      paths: ['capture.webm'],
      processingOutcome: 'failed',
      reason: 'merge failed',
    })
    expect(harness.events.at(-1)).toBe('media:reset')
  })

  it.each(['warn', 'error'] as const)(
    'reports failed processing, attaches only its video files, then throws its error with failurePolicy=%s',
    async (failurePolicy) => {
      const processingError = new Error('transcode failed')
      const tabs = new Map([
        [1, { contextId: 'tab-a', ordinal: 1, reason: 'start' as const }],
        [2, { contextId: 'tab-b', ordinal: 2, reason: 'command' as const }],
      ])
      const harness = createHarness(
        { failurePolicy, recording: { retain: 'all' } },
        {
          allureError: new Error('allure unavailable'),
          finalization: {
            captureFailure: 'stream incomplete',
            deferred: false,
            paths: ['t_part1.mp4', 't_part2.frames.mkv'],
            processingFailure: { error: processingError },
            tabs,
          },
        },
      )
      await harness.coordinator.beginEntity(createEntity())

      await expect(
        harness.coordinator.endEntity({
          manifestResult: 'failed',
          passed: false,
        }),
      ).rejects.toBe(processingError)

      expect(harness.manifest.completed).toEqual([
        {
          decision: 'failed',
          paths: ['t_part1.mp4', 't_part2.frames.mkv'],
          processingOutcome: 'failed',
          reason: 'transcode failed',
          result: 'failed',
          tabs,
        },
      ])
      expect(harness.events.slice(-3)).toEqual([
        'manifest:complete',
        'allure:attach:t_part1.mp4:false',
        'media:reset',
      ])
    },
  )

  it.each(['warn', 'error'] as const)(
    'applies Allure failures after reset with failurePolicy=%s',
    async (failurePolicy) => {
      const allureError = new Error('allure unavailable')
      const harness = createHarness(
        { failurePolicy, recording: { retain: 'all' } },
        { allureError },
      )
      await harness.coordinator.beginEntity(createEntity())
      const result = harness.coordinator.endEntity({
        manifestResult: 'passed',
        passed: true,
      })

      if (failurePolicy === 'error') {
        await expect(result).rejects.toBe(allureError)
      } else {
        await expect(result).resolves.toBeUndefined()
      }
      expect(harness.events.indexOf('media:reset')).toBeGreaterThan(
        harness.events.indexOf('allure:attach:capture.webm:true'),
      )
    },
  )

  it('journals and resets a failed recording start', async () => {
    const harness = createHarness({}, { startResult: false })

    await harness.coordinator.beginEntity(createEntity())

    expect(harness.manifest.completed[0]).toMatchObject({
      decision: 'failed',
      processingOperation: 'capture',
      reason: 'recording-start-failed',
    })
    expect(harness.events).toContain('media:reset')
  })

  it('applies error policy only after a failed start is journaled and reset', async () => {
    const harness = createHarness(
      { failurePolicy: 'error' },
      { startResult: false },
    )

    await expect(
      harness.coordinator.beginEntity(createEntity()),
    ).rejects.toThrow('recording-start-failed')
    expect(harness.manifest.completed[0]).toMatchObject({
      decision: 'failed',
      processingOperation: 'capture',
    })
    expect(harness.events.at(-1)).toBe('media:reset')
  })

  it('preserves a thrown start error until journaling and reset complete', async () => {
    const startError = new Error('capture setup failed')
    const harness = createHarness({}, { startError })

    await expect(harness.coordinator.beginEntity(createEntity())).rejects.toBe(
      startError,
    )
    expect(harness.manifest.completed[0]).toMatchObject({
      decision: 'failed',
      reason: 'capture setup failed',
    })
    expect(harness.events.at(-1)).toBe('media:reset')
  })

  it('resets attempt state between workers and exposes framework/scope', async () => {
    const harness = createHarness({ recording: { attempts: 'retries' } })
    expect(harness.coordinator.framework).toBe('mocha')
    expect(harness.coordinator.isSpecScope).toBe(false)
    await harness.coordinator.beginEntity(createEntity())
    harness.coordinator.resetWorkerState()
    harness.coordinator.beginWorker(['tests/specs/checkout.spec.ts'])
    await harness.coordinator.beginEntity(createEntity())

    expect(harness.starts).toHaveLength(0)
    expect(harness.manifest.completed).toHaveLength(2)
  })

  it('preserves spec identity when a session reload resets entity state', async () => {
    const harness = createHarness({ recording: { scope: 'spec' } })
    await harness.coordinator.beginEntity(createEntity('before reload'))
    harness.setActive(false)

    harness.coordinator.resetWorkerState()
    await harness.coordinator.beginEntity(createEntity('after reload'))

    expect(harness.starts.at(-1)?.metadata).toMatchObject({
      fileToken: 'checkout_spec',
      testNameToken: 'checkout_spec',
    })
  })

  it.each([
    { attempts: 'all' as const, expectedSkips: 0 },
    { attempts: 'retries' as const, expectedSkips: 1 },
  ])(
    'infers a Cucumber scenario retry with attempts: $attempts',
    async ({ attempts, expectedSkips }) => {
      const harness = createHarness({
        recording: { attempts, retain: 'retries' },
      })
      harness.coordinator.configureSession({
        framework: 'cucumber',
        manifest: harness.manifest,
        specFileRetryAttempt: 0,
      })

      // Cucumber reuses the pickle id when it retries a scenario and never
      // exposes an attempt number of its own.
      await harness.coordinator.beginEntity(createScenarioEntity('pickle-a'))
      await harness.coordinator.endEntity({
        manifestResult: 'failed',
        passed: false,
      })
      await harness.coordinator.beginEntity(createScenarioEntity('pickle-a'))
      await harness.coordinator.endEntity({
        manifestResult: 'passed',
        passed: true,
      })

      expect(harness.manifest.attempts).toEqual([1, 2])
      expect(harness.starts.at(-1)).toMatchObject({
        retryCount: 1,
        metadata: { retryToken: '_retry1' },
      })
      expect(
        harness.manifest.completed.filter(
          (entry) =>
            (entry as { decision?: string }).decision === 'skipped' &&
            (entry as { reason?: string }).reason === 'not-a-retry-attempt',
        ),
      ).toHaveLength(expectedSkips)
      // retain: 'retries' must keep the second attempt's media.
      expect(harness.events).toContain('media:finalize:true:true')
    },
  )

  it('does not treat same-named Cucumber scenarios as retries of each other', async () => {
    const harness = createHarness({
      recording: { attempts: 'all', retain: 'retries' },
    })
    harness.coordinator.configureSession({
      framework: 'cucumber',
      manifest: harness.manifest,
      specFileRetryAttempt: 0,
    })

    await harness.coordinator.beginEntity(
      createScenarioEntity('pickle-a', 'shared name'),
    )
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })
    await harness.coordinator.beginEntity(
      createScenarioEntity('pickle-b', 'shared name'),
    )
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })

    expect(harness.manifest.attempts).toEqual([1, 1])
    expect(harness.starts.map((start) => start.retryCount)).toEqual([0, 0])
    // retain: 'retries' must discard both first attempts.
    expect(harness.events).not.toContain('media:finalize:true:true')
  })

  it('keeps Mocha attempt numbers framework-authoritative for repeated titles', async () => {
    const harness = createHarness({
      recording: { attempts: 'all', retain: 'retries' },
    })
    const duplicateTitle = createEntity('records checkout', {
      _currentRetry: 0,
    } as Partial<Frameworks.Test>)

    await harness.coordinator.beginEntity(duplicateTitle)
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })
    await harness.coordinator.beginEntity(duplicateTitle)
    await harness.coordinator.endEntity({
      manifestResult: 'passed',
      passed: true,
    })

    // `_currentRetry` stays 0, so neither execution may be inferred as a retry.
    expect(harness.manifest.attempts).toEqual([1, 1])
    expect(harness.starts.map((start) => start.retryCount)).toEqual([0, 0])
    expect(harness.events).not.toContain('media:finalize:true:true')
  })

  it('preserves spec-file retry precedence for entities without framework retries', async () => {
    const harness = createHarness({
      recording: { attempts: 'all', retain: 'retries' },
    })
    harness.coordinator.configureSession({
      framework: 'cucumber',
      manifest: harness.manifest,
      specFileRetryAttempt: 2,
    })

    await harness.coordinator.beginEntity(createScenarioEntity('pickle-a'))

    expect(harness.starts[0]?.retryCount).toBe(2)
    expect(harness.manifest.attempts).toEqual([3])
  })

  it('records warn-only merge processing failures in the manifest without throwing', async () => {
    const harness = createHarness(
      {
        failurePolicy: 'warn',
        recording: { retain: 'all' },
        processing: { merge: { enabled: true } },
      },
      {
        finalization: {
          deferred: false,
          paths: ['part1.webm'],
          processingFailure: {
            error: new Error('Merge failed, keeping 1 original segment(s).'),
            operation: 'merge',
            warnOnly: true,
          },
        },
      },
    )

    await harness.coordinator.beginEntity(createEntity('warn merge'))
    await expect(
      harness.coordinator.endEntity({
        manifestResult: 'passed',
        passed: true,
      }),
    ).resolves.toBeUndefined()

    expect(harness.manifest.completed.at(-1)).toMatchObject({
      decision: 'recorded',
      paths: ['part1.webm'],
      processingOperation: 'merge',
      processingOutcome: 'failed',
      reason: 'Merge failed, keeping 1 original segment(s).',
    })
  })

  it('records error-policy merge failures, attaches surviving evidence, resets, and rejects', async () => {
    const mergeError = new Error('Merge failed, keeping 1 original segment(s).')
    const tabs = new Map([
      [1, { contextId: 'tab-a', ordinal: 1, reason: 'start' as const }],
    ])
    const harness = createHarness(
      {
        failurePolicy: 'error',
        processing: { merge: { enabled: true } },
        recording: { retain: 'all' },
      },
      {
        finalization: {
          deferred: false,
          paths: ['part1.webm'],
          processingFailure: {
            error: mergeError,
            operation: 'merge',
          },
          tabs,
        },
      },
    )

    await harness.coordinator.beginEntity(createEntity('error merge'))
    await expect(
      harness.coordinator.endEntity({
        manifestResult: 'passed',
        passed: true,
      }),
    ).rejects.toBe(mergeError)

    expect(harness.manifest.completed.at(-1)).toEqual({
      decision: 'recorded',
      paths: ['part1.webm'],
      processingOperation: 'merge',
      processingOutcome: 'failed',
      reason: 'Merge failed, keeping 1 original segment(s).',
      result: 'passed',
      tabs,
    })
    expect(harness.events.slice(-3)).toEqual([
      'manifest:complete',
      'allure:attach:part1.webm:true',
      'media:reset',
    ])
  })
})
