describe('Advanced E2E - Grouped spec recording', () => {
  it('shares the recording from the first file in its group', async () => {
    await browser.url('/color/green')
    await expect(browser).toHaveTitle('green tab')
  })
})
