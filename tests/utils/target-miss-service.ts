import { appendFile } from 'node:fs/promises'
import type { CDPSession } from 'puppeteer-core'
import type { Browser } from 'webdriverio'
import WdioPuppeteerVideoService, { launcher } from '../../src/index.js'
import { WdioPuppeteerVideoWorkerRuntime } from '../../src/service/worker-runtime.js'

/**
 * The service with every CDP target id altered, so no BiDi context id matches
 * one and each recorded page is found by its marker instead. The browser, the
 * marker search and the capture stay real. `WDIO_TARGET_MISS_LOG` names a file
 * that gains a line for each altered answer, which the runner checks.
 */
const missLog = process.env.WDIO_TARGET_MISS_LOG

if (!missLog) {
  throw new TypeError('WDIO_TARGET_MISS_LOG must name a file')
}

/** Page prototypes already altered, so no second hook doubles the log. */
const alteredPrototypes = new WeakSet<object>()

const alterTargetIds = (session: CDPSession): void => {
  const { send } = session
  const altered = async (...args: unknown[]): Promise<unknown> => {
    const answer: unknown = await Reflect.apply(send, session, args)
    if (args[0] !== 'Target.getTargetInfo') {
      return answer
    }
    await appendFile(missLog, 'Target.getTargetInfo\n')
    const { targetInfo } = answer as { readonly targetInfo: object }
    return { targetInfo: { ...targetInfo, targetId: 'no-such-target' } }
  }
  Reflect.set(session, 'send', altered)
}

export default class TargetMissService extends WdioPuppeteerVideoWorkerRuntime {
  static shouldRun = WdioPuppeteerVideoService.shouldRun

  override async before(
    capabilities: WebdriverIO.Capabilities,
    specs: string[],
    browser: Browser,
  ): Promise<void> {
    const [page] = await (await browser.getPuppeteer()).pages()
    if (!page) {
      throw new Error('Expected the session to open with a page')
    }
    // Pages share a prototype, so tabs opened later are covered too.
    const prototype: typeof page = Object.getPrototypeOf(page)
    if (!alteredPrototypes.has(prototype)) {
      alteredPrototypes.add(prototype)
      const { createCDPSession } = prototype
      prototype.createCDPSession = async function (this: typeof page) {
        const session = await createCDPSession.call(this)
        alterTargetIds(session)
        return session
      }
    }
    await super.before(capabilities, specs, browser)
  }
}

export { launcher }
