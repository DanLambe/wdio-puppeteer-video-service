import Service, {
  launcher,
  WdioPuppeteerVideoService,
} from 'wdio-puppeteer-video-service'

const config = { logLevel: 'warn' }
new Service({}, {}, config)
new WdioPuppeteerVideoService({}, {}, config)
new launcher({}, {}, config)

// @ts-expect-error Worker dependencies are internal.
new Service({}, {}, config, {})
// @ts-expect-error The named worker export must have the same constructor.
new WdioPuppeteerVideoService({}, {}, config, {})
// @ts-expect-error Launcher dependencies are internal.
new launcher({}, {}, config, {})
