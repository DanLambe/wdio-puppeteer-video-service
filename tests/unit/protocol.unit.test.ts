import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifySessionProtocol,
  connectPuppeteerWithTimeout,
  describePuppeteerConnectionFailure,
  describeUnsupportedWorker,
  isChromiumSession,
  type ProtocolBrowser,
  readCapabilities,
} from '../../src/service/protocol.js'

const chromeCapabilities = {
  browserName: 'chrome',
} as WebdriverIO.Capabilities

describe('WDIO and Puppeteer protocol compatibility', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('recognizes Chrome and Chromium Edge sessions', () => {
    expect(isChromiumSession(chromeCapabilities)).toBe(true)
    expect(isChromiumSession({ browserName: 'MicrosoftEdge' })).toBe(true)
    expect(isChromiumSession({ 'goog:chromeOptions': {} })).toBe(true)
    expect(isChromiumSession({ browserName: 'firefox' })).toBe(false)
    expect(isChromiumSession(undefined)).toBe(false)
  })

  it('uses defined flat properties without erasing wrapped capabilities with undefined', () => {
    const caps = {
      alwaysMatch: {
        browserName: 'chrome',
        browserVersion: '158',
        'wdio:experimentalBiDiCommands': true,
      },
      browserName: undefined,
      browserVersion: '159',
      'wdio:experimentalBiDiCommands': false,
    }
    expect(isChromiumSession(caps)).toBe(true)
    expect(readCapabilities(caps)).toMatchObject({
      browserName: 'chrome',
      browserVersion: '159',
      'wdio:experimentalBiDiCommands': false,
    })
  })

  it.each(['goog:chromeOptions', 'ms:edgeOptions'])(
    'validates wrapped %s before detecting Chromium and diagnosing CDP',
    (key) => {
      for (const value of [undefined, null, false, 'invalid', []]) {
        expect(
          isChromiumSession({
            alwaysMatch: { browserName: 'firefox', [key]: value },
          }),
        ).toBe(false)
      }
      const capabilities = {
        alwaysMatch: { [key]: { args: ['--remote-debugging-pipe'] } },
      } as WebdriverIO.Capabilities
      expect(
        describePuppeteerConnectionFailure(
          { capabilities },
          new Error('connection failed'),
        ),
      ).toContain('remove that argument')
    },
  )

  it('classifies BiDi control separately from the required CDP capture path', () => {
    expect(
      classifySessionProtocol(
        {
          ...chromeCapabilities,
          webSocketUrl: 'ws://localhost/bidi',
        } as unknown as WebdriverIO.Capabilities,
        true,
      ),
    ).toBe('bidi+cdp')
    expect(classifySessionProtocol(chromeCapabilities, true)).toBe(
      'classic+cdp',
    )
    expect(classifySessionProtocol(chromeCapabilities, false)).toBe(
      'unsupported',
    )
    expect(classifySessionProtocol({ browserName: 'firefox' }, true)).toBe(
      'unsupported',
    )
  })

  it('prefers the session flag WDIO reports over the webSocketUrl capability', () => {
    const withSocket = {
      ...chromeCapabilities,
      webSocketUrl: 'ws://localhost/bidi',
    } as unknown as WebdriverIO.Capabilities

    expect(classifySessionProtocol(chromeCapabilities, true, true)).toBe(
      'bidi+cdp',
    )
    expect(classifySessionProtocol(withSocket, true, false)).toBe('classic+cdp')
    expect(classifySessionProtocol(chromeCapabilities, false, true)).toBe(
      'unsupported',
    )
  })

  it('returns the WDIO Puppeteer connection before the configured deadline', async () => {
    const puppeteerBrowser = { connected: true }
    const browser = {
      capabilities: chromeCapabilities,
      getPuppeteer: vi.fn(async () => puppeteerBrowser),
    } satisfies ProtocolBrowser

    await expect(connectPuppeteerWithTimeout(browser, 1000)).resolves.toBe(
      puppeteerBrowser,
    )
    expect(browser.getPuppeteer).toHaveBeenCalledOnce()
  })

  it('bounds a Puppeteer connection that never settles', async () => {
    vi.useFakeTimers()
    const connection = connectPuppeteerWithTimeout(
      {
        capabilities: chromeCapabilities,
        getPuppeteer: async () => new Promise<never>(() => {}),
      },
      25,
    )

    const rejection = expect(connection).rejects.toThrow(
      'Puppeteer CDP connection timed out after 25ms',
    )
    await vi.advanceTimersByTimeAsync(25)
    await rejection
  })

  it.each([
    [
      {
        capabilities: chromeCapabilities,
        isMultiRemote: true,
      },
      new Error('ignored'),
      'multiremote sessions are not supported',
    ],
    [
      { capabilities: chromeCapabilities },
      new Error('Puppeteer is not supported in browser runner'),
      'browser/component runner sessions do not expose',
    ],
    [
      { capabilities: { browserName: 'firefox' } },
      new Error('unsupported'),
      'only local Chrome and Chromium Edge',
    ],
    [
      {
        capabilities: {
          ...chromeCapabilities,
          'goog:chromeOptions': { args: ['--remote-debugging-pipe'] },
        },
      },
      new Error('pipe unsupported'),
      'remove that argument',
    ],
    [
      { capabilities: chromeCapabilities },
      new Error('Cannot attach when args include --remote-debugging-pipe'),
      'remove that argument',
    ],
    [
      {
        capabilities: chromeCapabilities,
        options: { hostname: 'grid.example.test' },
      },
      new Error('missing se:cdp'),
      'remote/cloud endpoint grid.example.test',
    ],
    [
      { capabilities: chromeCapabilities },
      new Error('missing endpoint'),
      'WDIO may control through WebDriver BiDi',
    ],
  ])(
    'provides an actionable unsupported-session diagnostic %#',
    (browser, error, expected) => {
      expect(describePuppeteerConnectionFailure(browser, error)).toContain(
        expected,
      )
    },
  )
})

describe('worker eligibility before WDIO constructs the service', () => {
  it('uses known W3C capabilities without selecting a firstMatch candidate', () => {
    expect(
      describeUnsupportedWorker({ alwaysMatch: { 'ms:edgeOptions': {} } }),
    ).toBeUndefined()
    expect(
      describeUnsupportedWorker({
        alwaysMatch: {},
        firstMatch: [{ browserName: 'chrome' }, { browserName: 'firefox' }],
      }),
    ).toMatch(/Chromium-based/u)
    expect(
      describeUnsupportedWorker({
        alwaysMatch: { capabilities: { browserName: 'chrome' } },
      }),
    ).toMatch(/multiremote/u)
    expect(
      describeUnsupportedWorker({ alwaysMatch: { browserName: 42 } }),
    ).toMatch(/Chromium-based/u)
  })

  it('accepts a single Chromium browser', () => {
    expect(describeUnsupportedWorker({ browserName: 'chrome' })).toBeUndefined()
    expect(describeUnsupportedWorker({ 'ms:edgeOptions': {} })).toBeUndefined()
  })

  it('names why multiremote and non-Chromium workers cannot record', () => {
    expect(
      describeUnsupportedWorker({
        first: { capabilities: { browserName: 'chrome' } },
        second: { capabilities: { browserName: 'chrome' } },
      }),
    ).toMatch(/multiremote/u)
    expect(describeUnsupportedWorker({ browserName: 'firefox' })).toMatch(
      /Chromium-based/u,
    )
    expect(describeUnsupportedWorker({})).toMatch(/Chromium-based/u)
    expect(describeUnsupportedWorker(undefined)).toMatch(/Chromium-based/u)
  })
})
