/**
 * Tests that fail under `'wdio:experimentalBiDiCommands': true` with recording
 * off as well as on (WebdriverIO 10.2.0). There a click is `performActions`
 * then `releaseActions`; when the click closes its window or opens a dialog,
 * the release is rejected and WebdriverIO clicks again. The default BiDi and
 * Classic runs keep both.
 */
export const EXPERIMENTAL_UNSUPPORTED_TITLES: readonly string[] = [
  'should tolerate a browser target closing itself',
  'should handle alert, confirm, and prompt dialogs',
]
