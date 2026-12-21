import {
  type ContextLevel,
  type ContextSignal,
  classifyCommand,
  introductionLevel,
  readIntroducedContexts,
} from './context-signals.js'
import { runInternal } from './internal-operation.js'
import type { ServiceLogger } from './logging.js'
import { describeError } from './normalization.js'

export type FollowReason = 'command' | 'switch-to-window' | 'switch-failed'

/** The recording operations a context change drives. */
export interface ContextFollowerTarget {
  /** The context recording follows, whether or not capture is running. */
  readonly recordedContextId: string | undefined
  /** Whether a capture is attached for the followed context. */
  readonly hasActiveCapture: boolean
  followContext(contextId: string, reason: FollowReason): Promise<void>
  stopClosingContext(contextId: string): Promise<void>
  /** A close that stopped capture failed; the tab is still open. */
  recoverFailedClose(contextId: string): Promise<void>
  resumeAfterClose(): Promise<void>
}

/** A switch the browser has not accepted yet. */
interface PendingSwitch {
  readonly contextId: string
  readonly previousLevel: ContextLevel | undefined
}

type DriveSignal = Extract<ContextSignal, { kind: 'drive' | 'script' }>

interface ContextTreeNode {
  readonly context: string
  readonly children?: readonly ContextTreeNode[] | null
}

export interface ContextFollowerBrowser {
  browsingContextGetTree(
    parameters: Record<string, never>,
  ): Promise<{ readonly contexts: readonly ContextTreeNode[] }>
  getWindowHandle(): Promise<string>
}

export interface ContextFollowerOptions {
  readonly isTabClosed?: (contextId: string) => boolean
  readonly getBrowser: () => ContextFollowerBrowser | undefined
  readonly log: ServiceLogger
  readonly target: ContextFollowerTarget
}

/**
 * Follows the top-level browsing context a WebDriver BiDi test is driving.
 * A command aimed at a different tab or window starts a new segment there
 * before the command runs, so the action itself is filmed. Frames count as the
 * tab that contains them.
 *
 * Only contexts the test knows are followed: those a command result has
 * handed to it, those it names in `switchToWindow`, and WDIO's current window,
 * which browser-level commands use implicitly. WDIO and other services also
 * run commands in the background, for example to install WDIO's scripts in an
 * iframe or window a page has just opened; those must not move the recording.
 *
 * Scripts need more than a window handle: `getWindowHandles()` lists a window
 * WDIO is still setting up, so a script there follows only a context the test
 * holds or has switched to (`addressable`), WDIO's current window, or the
 * recorded tab. Other commands on a listed window are the test's own, and
 * make its tab addressable once followed.
 */
export class ContextFollower {
  private currentWindow: string | undefined
  private decisions = 0
  private readonly getBrowser: () => ContextFollowerBrowser | undefined
  private readonly isTabClosed: ContextFollowerOptions['isTabClosed']
  /** How the test came to know each context; only ever raised. */
  private readonly levels = new Map<string, ContextLevel>()
  private readonly log: ServiceLogger
  private readonly windowCloses: { targeted: boolean }[] = []
  private pendingSwitch: PendingSwitch | undefined
  private readonly target: ContextFollowerTarget
  private readonly topLevelByContext = new Map<string, string>()
  /**
   * Advanced whenever closed tabs or resets invalidate cached browsing-context
   * trees. A tree read that started before such a change is discarded.
   */
  private treeGeneration = 0
  /**
   * Advanced by every change to the current window the follower is told
   * about. A read of the current window that started before such a change
   * answered for an older state, so its answer is not used.
   */
  private windowGeneration = 0

  constructor(options: ContextFollowerOptions) {
    this.getBrowser = options.getBrowser
    this.isTabClosed = options.isTabClosed
    this.log = options.log
    this.target = options.target
  }

  reset(): void {
    this.setCurrentWindow(undefined)
    this.treeGeneration += 1
    this.pendingSwitch = undefined
    this.windowCloses.length = 0
    this.levels.clear()
    this.topLevelByContext.clear()
  }

  /** Evicts a closed tab and its frames from cached tab state. */
  forgetClosedContext(contextId: string): void {
    for (const [context, topLevel] of this.topLevelByContext) {
      if (topLevel === contextId) {
        this.topLevelByContext.delete(context)
        this.levels.delete(context)
      }
    }
    this.topLevelByContext.delete(contextId)
    this.levels.delete(contextId)
    // Always advance windowGeneration even when the cache is empty so an
    // in-flight getWindowHandle() started before eviction cannot restore it.
    this.setCurrentWindow(
      this.currentWindow === contextId ? undefined : this.currentWindow,
    )
    this.treeGeneration += 1
    if (this.pendingSwitch?.contextId === contextId) {
      this.pendingSwitch = undefined
    }
  }

  async beforeCommand(
    commandName: string,
    args: readonly unknown[],
  ): Promise<void> {
    if (commandName === 'closeWindow') {
      this.windowCloses.push({ targeted: false })
      return
    }
    const signal = classifyCommand(commandName, args)
    if (!signal) {
      return
    }
    switch (signal.kind) {
      case 'current':
        await this.followCurrentWindow()
        return
      case 'switch':
        await this.beforeSwitch(commandName, signal.contextId)
        return
      case 'close':
        await this.beforeClose(signal.contextId)
        return
      default:
        await this.beforeDrive(commandName, signal)
    }
  }

  async afterCommand(
    commandName: string,
    args: readonly unknown[],
    result: unknown,
    error: unknown,
  ): Promise<void> {
    if (error === undefined) {
      this.learnContexts(commandName, result)
    }
    if (commandName === 'switchToWindow') {
      await this.afterSwitch(error)
    } else if (commandName === 'browsingContextClose') {
      // A held closeWindow delegates to this command. Its outer hook must
      // not repeat either the close recovery or the successful resume.
      const outer = this.windowCloses.at(-1)
      if (outer) {
        outer.targeted = true
      }
      await this.afterContextClose(args, error)
    } else if (commandName === 'closeWindow') {
      const outer = this.windowCloses.pop()
      // With no paired before hook, only a void success suggests a held close.
      const handled =
        outer?.targeted ?? (result === undefined && error === undefined)
      if (!handled) {
        await this.afterCloseWindow(error)
      }
    }
  }

  private learnContexts(commandName: string, result: unknown): void {
    const level = introductionLevel(commandName)
    for (const contextId of readIntroducedContexts(commandName, result)) {
      this.raiseLevel(contextId, level)
      if (commandName === 'getWindowHandle') {
        // The singular handle is WDIO's current window.
        this.setCurrentWindow(contextId)
      }
    }
  }

  private raiseLevel(contextId: string, level: ContextLevel): void {
    if (level === 'addressable' || !this.levels.has(contextId)) {
      this.levels.set(contextId, level)
    }
  }

  async followCurrentWindow(): Promise<void> {
    const current = await this.readCurrentWindow()
    if (current) {
      await this.follow(current, 'command')
    }
  }

  private ignoreClosedTab(commandName: string, topLevel: string): boolean {
    if (!this.isTabClosed?.(topLevel)) {
      return false
    }
    this.forgetClosedContext(topLevel)
    this.traceDecision(commandName, topLevel, 'ignored: page already closed')
    return true
  }

  private async beforeSwitch(
    commandName: string,
    contextId: string,
  ): Promise<void> {
    // A cached tree can outlive a background page. Waiting to start capture on
    // that page delays WDIO's switch past its context-destroyed event (#16385).
    if (this.ignoreClosedTab(commandName, contextId)) {
      return
    }
    // The browser rejects a window it does not know, and the recording stays
    // where it is. A known window is followed before the switch, so capture
    // is ready for the next action; a rejection is undone afterwards.
    if (!(await this.isOpenWindow(contextId))) {
      this.traceDecision(commandName, contextId, 'ignored: not an open window')
      return
    }
    this.traceDecision(commandName, contextId, 'follow (switch-to-window)')
    this.pendingSwitch = {
      contextId,
      previousLevel: this.levels.get(contextId),
    }
    this.levels.set(contextId, 'addressable')
    this.setCurrentWindow(contextId)
    await this.follow(contextId, 'switch-to-window')
  }

  private async beforeClose(contextId: string): Promise<void> {
    if (!this.isKnown(contextId)) {
      return
    }
    const topLevel = await this.resolveTopLevel(contextId)
    // Only a top-level context can be closed; the browser rejects a frame,
    // which leaves its tab and the recording untouched.
    if (topLevel === contextId && topLevel === this.target.recordedContextId) {
      await this.target.stopClosingContext(topLevel)
    }
  }

  private async beforeDrive(
    commandName: string,
    signal: DriveSignal,
  ): Promise<void> {
    const { contextId } = signal
    const isScript = signal.kind === 'script'
    const eligible = isScript
      ? await this.isScriptTarget(contextId)
      : this.isKnown(contextId)
    if (!eligible) {
      const why = isScript
        ? 'ignored: script on a context the test has not addressed'
        : 'ignored: unknown context'
      this.traceDecision(commandName, contextId, why)
      return
    }
    const topLevel = await this.resolveTopLevel(contextId)
    if (!topLevel) {
      this.traceDecision(commandName, contextId, 'ignored: not in the tree')
      return
    }
    if (this.ignoreClosedTab(commandName, topLevel)) {
      return
    }
    this.traceDecision(commandName, contextId, `follow ${topLevel} (command)`)
    if (!isScript) {
      // The test drove the tab itself, so its later scripts there are too.
      this.levels.set(topLevel, 'addressable')
    }
    await this.follow(topLevel, 'command')
  }

  private async afterSwitch(error: unknown): Promise<void> {
    const pending = this.pendingSwitch
    this.pendingSwitch = undefined
    if (!pending) {
      return
    }
    if (error === undefined) {
      // The browser is on the window now, whatever a read started earlier saw.
      this.setCurrentWindow(pending.contextId)
      return
    }
    await this.recoverFailedSwitch(pending)
  }

  private async afterContextClose(
    args: readonly unknown[],
    error: unknown,
  ): Promise<void> {
    const signal = classifyCommand('browsingContextClose', args)
    if (error !== undefined && signal?.kind === 'close') {
      await this.target.recoverFailedClose(signal.contextId)
      return
    }
    if (signal?.kind === 'close') {
      this.forgetClosedContext(signal.contextId)
    }
    await this.target.resumeAfterClose()
  }

  private async afterCloseWindow(error: unknown): Promise<void> {
    // A Classic close of the current window leaves no current window until
    // WDIO switches to another, which the next switchToWindow reports.
    if (error === undefined) {
      this.setCurrentWindow(undefined)
      this.treeGeneration += 1
      // The closed window is not named, so the next lookup reads the tree.
      this.topLevelByContext.clear()
    }
    await this.target.resumeAfterClose()
  }

  /**
   * The browser kept its current window, typically because the requested one
   * had closed. The window is known as it was before the switch, and
   * recording returns to WDIO's current window.
   */
  private async recoverFailedSwitch(pending: PendingSwitch): Promise<void> {
    this.topLevelByContext.delete(pending.contextId)
    if (pending.previousLevel) {
      this.levels.set(pending.contextId, pending.previousLevel)
    } else {
      this.levels.delete(pending.contextId)
    }
    // A read that started before the rollback saw the requested window.
    this.setCurrentWindow(
      this.currentWindow === pending.contextId ? undefined : this.currentWindow,
    )
    this.traceDecision(
      'switchToWindow',
      pending.contextId,
      'rejected: level restored',
    )
    const current = await this.readCurrentWindow()
    if (current && current !== pending.contextId) {
      await this.follow(current, 'switch-failed')
    }
  }

  private async follow(contextId: string, reason: FollowReason): Promise<void> {
    // Equality alone would hide a stopped or failed capture of the same tab;
    // the controller decides whether that tab is recorded again.
    if (
      contextId === this.target.recordedContextId &&
      this.target.hasActiveCapture
    ) {
      return
    }
    await this.target.followContext(contextId, reason)
  }

  /** Whether a non-script command on the context is the test's own. */
  private isKnown(contextId: string): boolean {
    return (
      this.levels.has(contextId) ||
      contextId === this.currentWindow ||
      contextId === this.target.recordedContextId
    )
  }

  /**
   * Whether a script in the context is the test's own. Root `execute()` runs
   * in WDIO's current window, which may only have been listed so far, so an
   * empty current-window cache is filled before deciding.
   */
  private async isScriptTarget(contextId: string): Promise<boolean> {
    if (
      this.levels.get(contextId) === 'addressable' ||
      contextId === this.currentWindow ||
      contextId === this.target.recordedContextId
    ) {
      return true
    }
    if (this.currentWindow !== undefined) {
      return false
    }
    return contextId === (await this.readCurrentWindow())
  }

  /** One line per decision, for diagnosing which command moved recording. */
  private traceDecision(
    commandName: string,
    contextId: string,
    decision: string,
  ): void {
    this.decisions += 1
    const level = this.levels.get(contextId) ?? 'unknown'
    const recorded = this.target.recordedContextId ?? 'none'
    const current = this.currentWindow ?? 'unknown'
    this.log(
      'trace',
      `[WdioPuppeteerVideoService] Tab decision #${this.decisions}: ${commandName} on ${contextId} (${level}), recorded ${recorded}, current ${current}: ${decision}.`,
    )
  }

  private setCurrentWindow(contextId: string | undefined): void {
    this.currentWindow = contextId
    this.windowGeneration += 1
  }

  /**
   * The cached current window, or the browser's answer when there is none. An
   * answer that arrives after a switch, close, rollback or reset is dropped,
   * and the window as it now stands is returned instead.
   */
  private async readCurrentWindow(): Promise<string | undefined> {
    if (this.currentWindow) {
      return this.currentWindow
    }
    const browser = this.getBrowser()
    if (!browser) {
      return undefined
    }
    const generation = this.windowGeneration
    try {
      const handle = await runInternal(() => browser.getWindowHandle())
      if (generation === this.windowGeneration) {
        this.currentWindow = handle
        this.levels.set(handle, 'addressable')
      } else {
        this.log(
          'trace',
          `[WdioPuppeteerVideoService] Ignored WDIO's current window ${handle}: the window changed while it was read.`,
        )
      }
    } catch (error) {
      this.log(
        'debug',
        `[WdioPuppeteerVideoService] Could not read WDIO's current window: ${describeError(error)}`,
      )
    }
    return this.currentWindow
  }

  /**
   * Whether a window handle names an open top-level context. When the tree
   * cannot be read, the browser's answer to the command decides instead.
   */
  private async isOpenWindow(contextId: string): Promise<boolean> {
    const known = this.topLevelByContext.get(contextId)
    if (known) {
      return known === contextId
    }
    const generation = this.treeGeneration
    const status = await this.readTree()
    if (status === 'failed') {
      // Only trust an unverified switch if no close or reset invalidated
      // the lookup. This covers a rejection on either the first read or its retry.
      return generation === this.treeGeneration
    }
    if (status === 'stale') {
      return false
    }
    return this.topLevelByContext.get(contextId) === contextId
  }

  private async resolveTopLevel(
    contextId: string,
  ): Promise<string | undefined> {
    const known = this.topLevelByContext.get(contextId)
    if (known) {
      return known
    }
    if ((await this.readTree()) !== 'updated') {
      return undefined
    }
    return this.topLevelByContext.get(contextId)
  }

  private async readTree(): Promise<'updated' | 'stale' | 'failed'> {
    const browser = this.getBrowser()
    if (!browser) {
      return 'failed'
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const generation = this.treeGeneration
      try {
        const { contexts } = await runInternal(() =>
          browser.browsingContextGetTree({}),
        )
        if (generation !== this.treeGeneration) {
          this.log(
            'trace',
            '[WdioPuppeteerVideoService] Ignored browsing context tree: tab state changed while it was read.',
          )
          continue
        }
        this.topLevelByContext.clear()
        for (const root of contexts) {
          this.indexTree(root, root.context)
        }
        return 'updated'
      } catch (error) {
        this.log(
          'debug',
          `[WdioPuppeteerVideoService] Could not read the browsing context tree: ${describeError(error)}`,
        )
        return 'failed'
      }
    }
    return 'stale'
  }

  private indexTree(node: ContextTreeNode, topLevel: string): void {
    this.topLevelByContext.set(node.context, topLevel)
    for (const child of node.children ?? []) {
      this.indexTree(child, topLevel)
    }
  }
}
