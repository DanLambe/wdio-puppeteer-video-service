import { heldContext } from '../utils/held-context.js'

const pauseForRecording = async (ms = 1200) => {
  await browser.pause(ms)
}

// A rejected switch leaves WebdriverIO's current context on the closed window
// (WebdriverIO #16385), so these tests have a spec file, and a browser session,
// of their own.
describe('Video Recording Service E2E Verification - Rejected Switch (BiDi)', () => {
  it('should return to its window when a switch to a closed one is rejected', async () => {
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
    await browser.switchToWindow(page.contextId)
    await pauseForRecording()

    // CDP sees the close before the cached BiDi tree does. The recorder must
    // keep the red segment running while WDIO rejects the stale handle.
    const pages = await (await browser.getPuppeteer()).pages()
    const blue = pages.find((candidate) =>
      candidate.url().endsWith('/color/blue'),
    )
    if (!blue) {
      throw new Error('Expected the blue tab to be open')
    }
    await blue.close()
    let rejected = false
    try {
      await browser.switchToWindow(tab.contextId)
    } catch {
      rejected = true
    }
    await browser.keys('x')
    await pauseForRecording()

    expect(rejected).toBe(true)
    await expect(page.$('#keys')).toHaveText('x')
  })

  // Runs in the session the test above left with a stale context.
  it('should record the test after a rejected switch', async () => {
    await browser.switchToWindow(await browser.getWindowHandle())
    const page = await browser.url('/color/green')
    await pauseForRecording(2000)

    const tab = heldContext(
      await browser.newWindow(
        new URL('/color/blue', await page.getUrl()).href,
        { type: 'tab' },
      ),
    )
    await tab.$('#act').click()
    await pauseForRecording()
  })
})
