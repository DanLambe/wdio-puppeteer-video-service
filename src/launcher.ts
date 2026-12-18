import type { Services } from '@wdio/types'
import { LauncherRuntime } from './service/launcher-runtime.js'
import type { WdioPuppeteerVideoServiceOptions } from './types.js'

/** WebdriverIO launcher hooks. The runtime owns the state of a single run. */
export default class WdioPuppeteerVideoLauncher
  implements Services.ServiceInstance
{
  private readonly runtime: LauncherRuntime

  constructor(
    options: WdioPuppeteerVideoServiceOptions = {},
    _capabilities?: unknown,
    config?: unknown,
  ) {
    this.runtime = new LauncherRuntime(options, config)
  }

  onPrepare(): Promise<void> {
    return this.runtime.onPrepare()
  }

  onWorkerStart(
    cid: string,
    capabilities: WebdriverIO.Capabilities,
    specs: string[],
    args?: object,
  ): void {
    this.runtime.onWorkerStart(cid, capabilities, specs, args)
  }

  onWorkerEnd(
    cid: string,
    exitCode: number,
    specs: string[],
    retries: number,
  ): void {
    this.runtime.onWorkerEnd(cid, exitCode, specs, retries)
  }

  onComplete(exitCode = 0): Promise<void> {
    return this.runtime.onComplete(exitCode)
  }
}
