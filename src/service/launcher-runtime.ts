import type {
  LogLevel,
  ResolvedWdioPuppeteerVideoServiceOptions,
  WdioPuppeteerVideoServiceOptions,
} from '../types.js'
import {
  createLauncherCompositionRoot,
  type LauncherCompositionOverrides,
  type LauncherCompositionRoot,
} from './composition.js'
import {
  arePlainDirectories,
  type RunDirectories,
  resolveConfiguredDirectory,
  resolveRunDirectories,
} from './global-slot-directory.js'
import {
  assignLauncherWorkerContext,
  createLauncherRegistrationError,
} from './launcher-context.js'
import * as logging from './logging.js'
import {
  assignManifestRunContext,
  assignManifestWorkerContext,
  type ManifestRunContext,
} from './manifest-runtime.js'
import * as normalization from './normalization.js'
import { resolveServiceConfiguration } from './options.js'
import { buildSpecRetryKey } from './retry-state.js'

export class LauncherRuntime {
  private readonly _options: ResolvedWdioPuppeteerVideoServiceOptions
  private readonly _composition: LauncherCompositionRoot
  private readonly _logLevel: LogLevel
  private readonly _specRetryAttempts = new Map<string, number>()
  private _manifestRunContext: ManifestRunContext | undefined
  private _directories: RunDirectories | undefined
  private _prepared = false
  private _runId: string | undefined

  constructor(
    options: WdioPuppeteerVideoServiceOptions = {},
    config?: unknown,
    compositionOverrides?: LauncherCompositionOverrides,
  ) {
    this._composition = createLauncherCompositionRoot(compositionOverrides)
    const resolvedConfiguration = resolveServiceConfiguration(options)
    this._options = resolvedConfiguration.options
    const inherited =
      config && typeof config === 'object' && 'logLevel' in config
        ? config.logLevel
        : undefined
    this._logLevel = resolvedConfiguration.hasExplicitLogLevel
      ? resolvedConfiguration.logLevel
      : logging.normalizeLogLevel(
          typeof inherited === 'string' ? inherited : undefined,
        )
  }

  async onPrepare(): Promise<void> {
    this._specRetryAttempts.clear()
    const runId = this._composition.uuid()
    this._runId = runId
    try {
      const { outputDir, concurrency, failurePolicy } = this._options
      const resolveExternalLock =
        failurePolicy === 'warn'
          ? (directory: string) =>
              this._runManifestTask('resolve the global slot directory', () =>
                resolveConfiguredDirectory(directory),
              )
          : undefined
      const directories = await this._runManifestTask(
        'resolve configured directories',
        () =>
          resolveRunDirectories(
            outputDir,
            concurrency.lockDir,
            resolveExternalLock,
          ),
      )
      this._directories = directories
      this._manifestRunContext = directories
        ? await this._runManifestTask('initialize manifest journaling', () =>
            this._composition.createManifestRunContext(
              directories.outputDir,
              runId,
              'plain',
            ),
          )
        : undefined
      this._prepared = true
    } catch (error) {
      this._clearRun()
      throw error
    }
  }

  private _clearRun(): void {
    this._directories = undefined
    this._manifestRunContext = undefined
    this._runId = undefined
    this._prepared = false
  }

  onWorkerStart(
    cid: string,
    capabilities: WebdriverIO.Capabilities,
    specs: string[],
    args?: object,
  ): void {
    const runId = this._runId
    if (!this._prepared || !args || !runId) {
      throw createLauncherRegistrationError('missing')
    }

    assignLauncherWorkerContext(
      args,
      this._manifestRunContext !== undefined,
      runId,
      this._directories,
    )
    if (this._manifestRunContext) {
      assignManifestRunContext(args, this._manifestRunContext)
    }

    const specRetryKey = `${cid}\0${buildSpecRetryKey(specs, capabilities)}`
    const specFileRetryAttempt = this._specRetryAttempts.get(specRetryKey) ?? 0
    this._specRetryAttempts.set(specRetryKey, specFileRetryAttempt + 1)
    assignManifestWorkerContext(args, cid, { specFileRetryAttempt })
    this._log(
      'debug',
      `[WdioPuppeteerVideoService] Worker start retry context cid=${cid} specFileRetryAttempt=${specFileRetryAttempt} specs=${specs.length.toString()}`,
    )
  }

  onWorkerEnd(
    cid: string,
    exitCode: number,
    specs: string[],
    retries: number,
  ): void {
    this._log(
      'trace',
      `[WdioPuppeteerVideoService] Worker end cid=${cid} exitCode=${exitCode.toString()} retries=${retries.toString()} specs=${specs.length.toString()}`,
    )
  }

  async onComplete(exitCode = 0): Promise<void> {
    this._specRetryAttempts.clear()
    const runId = this._runId
    const manifestRunContext = this._manifestRunContext
    const directories = this._directories
    this._clearRun()
    // The first error raised is the one thrown: later steps still run, and a
    // failure of theirs is logged but never replaces it.
    let failure: { readonly error: unknown } | undefined
    try {
      if (manifestRunContext) {
        await this._completeManifest(manifestRunContext, exitCode)
      }
    } catch (error) {
      failure = { error }
    }
    if (runId && directories) {
      try {
        await this._recoverSpools(runId, directories.outputDir)
      } catch (error) {
        failure ??= { error }
      }
      await this._cleanupGlobalSlots(runId, directories)
    }
    if (failure) {
      throw failure.error
    }
  }

  private async _completeManifest(
    manifestRunContext: ManifestRunContext,
    exitCode: number,
  ): Promise<void> {
    const manifest = await this._runManifestTask(
      'aggregate manifest journals',
      () =>
        this._composition.aggregateManifestRun(
          manifestRunContext,
          exitCode,
          (error) => {
            this._log(
              'warn',
              `[WdioPuppeteerVideoService] Published manifest.json but journal cleanup failed: ${normalization.describeError(error)}.`,
            )
          },
        ),
    )
    if (!manifest) {
      return
    }
    const report = await this._runManifestTask(
      'generate the static video report',
      () =>
        this._composition.generateVideoReportForRun({
          outputDir: manifestRunContext.outputDir,
          rootKind: 'plain',
          runId: manifestRunContext.runId,
          manifest,
        }),
    )
    if (report) {
      await this._removeReporterFragments(manifestRunContext)
    }
  }

  /**
   * The fragments are only the report's inputs, so they go once it is
   * written; one that cannot be removed is left with a warning.
   */
  private async _removeReporterFragments(
    manifestRunContext: ManifestRunContext,
  ): Promise<void> {
    try {
      await this._composition.removeReporterFragments(
        manifestRunContext.outputDir,
        manifestRunContext.runId,
        'plain',
      )
    } catch (error) {
      this._log(
        'warn',
        `[WdioPuppeteerVideoService] Failed to remove the reporter fragments of the completed run: ${normalization.describeError(error)}.`,
      )
    }
  }

  private async _recoverSpools(
    runId: string,
    outputDir: string,
  ): Promise<void> {
    await this._runManifestTask('recover orphaned frame spools', async () => {
      await arePlainDirectories(
        [outputDir],
        (dir) => `Refusing to recover spools in ${dir}`,
      )
      return this._composition.recoverOrphanedSpools({
        log: (level, message, details) => {
          this._log(level, message, details)
        },
        outputDir,
        runId,
      })
    })
  }

  private async _cleanupGlobalSlots(
    runId: string,
    { outputDir, lockDir }: RunDirectories,
  ): Promise<void> {
    // Never clean a pool whose target could not be established at setup.
    if (this._options.concurrency.lockDir && !lockDir) {
      return
    }
    try {
      await arePlainDirectories(
        [outputDir],
        (dir) => `Refusing to clean slots in ${dir}`,
      )
      await this._composition.cleanupGlobalSlotRunDirectory({
        ...(lockDir ? { lockDir } : {}),
        outputDir,
        runId,
      })
    } catch (error) {
      this._log(
        'warn',
        `[WdioPuppeteerVideoService] Failed to clean the completed run's global slot directory: ${normalization.describeError(error)}. Later runs remain isolated by run ID.`,
      )
    }
  }

  private async _runManifestTask<T>(
    operation: string,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await task()
    } catch (error) {
      this._log(
        'warn',
        `[WdioPuppeteerVideoService] Failed to ${operation}: ${normalization.describeError(error)}.`,
      )
      if (this._options.failurePolicy === 'error') {
        throw error
      }
      return undefined
    }
  }

  private _log(level: LogLevel, message: string, details?: unknown): void {
    this._composition.writeLog(this._logLevel, level, message, details)
  }
}
