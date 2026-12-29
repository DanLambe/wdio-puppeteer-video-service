import { heldContext } from '../utils/held-context.js'

const pauseForRecording = async (ms = 1200) => {
  await browser.pause(ms)
}

// Each tab paints one solid color, so the runner can decode which tab every
// segment recorded. The tests drive held browsing contexts without switching.
describe('Video Recording Service E2E Verification - Tab Following (BiDi)', () => {
  beforeEach(async () => {
    // Recording starts before the test navigates. A previous test's last
    // color must not count as a tab when the first navigation is slow.
    await browser.url('about:blank')
  })

  it('should follow root and held tab refreshes', async () => {
    const root = await browser.url('/color/red')
    await pauseForRecording()
    const tab = heldContext(
      await browser.newWindow(
        new URL('/color/blue', await root.getUrl()).href,
        { type: 'tab' },
      ),
    )
    await tab.$('#act').click()
    await pauseForRecording()

    // Observe reloads via CDP so the assertions cannot move the recorder.
    const pages = await (await browser.getPuppeteer()).pages()
    const origin = async (color: string) => {
      const page = pages.find((item) => item.url().endsWith(`/color/${color}`))
      if (!page) {
        throw new Error(`Missing ${color} tab`)
      }
      return page.evaluate(() => performance.timeOrigin)
    }
    const red = await origin('red')
    const blue = await origin('blue')
    // A held refresh while already recording blue must not detour to red.
    await tab.refresh()
    const refreshedBlue = await origin('blue')
    expect(refreshedBlue).toBeGreaterThan(blue)
    expect(await origin('red')).toBe(red)

    await browser.refresh()
    await pauseForRecording()
    expect(await origin('red')).toBeGreaterThan(red)
    expect(await origin('blue')).toBe(refreshedBlue)
    await tab.refresh()
    await pauseForRecording()
    expect(await origin('blue')).toBeGreaterThan(refreshedBlue)
    await tab.closeWindow()
    await pauseForRecording()
  })

  it('should follow a held new window', async () => {
    // Clicking the red tab turns it green.
    const page = await browser.url('/color/red?then=green')
    await pauseForRecording()

    const tab = heldContext(
      await browser.newWindow(
        new URL('/color/blue', await page.getUrl()).href,
        {
          type: 'tab',
        },
      ),
    )
    await tab.$('#act').click()
    await pauseForRecording()

    await page.$('#act').click()
    await pauseForRecording()
    await tab.closeWindow()
  })

  it('should follow a tab the page opens', async () => {
    const page = await browser.url('/color/red')
    await pauseForRecording()

    await page.$('#open-blank').click()
    const tab = await browser.waitUntil(async () => {
      const contexts = await browser.browsingContexts()
      return contexts.find((context) => context.url.endsWith('/color/green'))
    })
    await tab.$('#act').click()
    await pauseForRecording()

    await tab.closeWindow()
    await page.$('#act').click()
    await pauseForRecording()
  })

  // A documented limitation: recording cannot tell who sent a command, so a
  // command on a held tab moves recording there even when the test is busy
  // elsewhere, as another service's background work would.
  it('should follow a background command on a held tab', async () => {
    const page = await browser.url('/color/red')
    await pauseForRecording()
    const tab = heldContext(
      await browser.newWindow(
        new URL('/color/blue', await page.getUrl()).href,
        { type: 'tab' },
      ),
    )
    await tab.$('#act').click()
    await pauseForRecording()
    await page.$('#act').click()
    await pauseForRecording()

    const background = new Promise((resolve) => setTimeout(resolve, 300)).then(
      async () => tab.$('#act').click(),
    )
    // The test drives nothing here; pausing sends no command to a tab.
    await pauseForRecording(1500)
    await background

    await page.$('#act').click()
    await pauseForRecording()
    await tab.closeWindow()
  })
})
