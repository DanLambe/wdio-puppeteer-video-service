# Changelog

## 2.0.0-rc.3

### Patch Changes

- Direct MP4 recording now writes one-second fragments so completed fragments remain playable if the encoder is killed during capture.
- 76e6821: Harden capture lifecycle ownership, disconnection handling, and multi-segment merges:

  - **Unexpected tab close and CDP/browser disconnect recovery:** When a recorded popup closes itself outside explicit close commands, capture ends at the exact close timestamp without post-close padding, evicts the closed context from tab tracking, and resumes on a verified surviving tab (or marks the recording `capture-incomplete` when no surviving tab can be verified). When Puppeteer disconnects unexpectedly, capture stops immediately at loss time, preserves captured footage, invalidates the dead connection for subsequent tests, and reports `capture-incomplete` rather than stretching the held frame into a seemingly healthy recording. When a CDP session detaches unexpectedly on an open tab, capture stops immediately at loss time, preserves captured footage, and reports `capture-incomplete` while keeping a still-connected browser intact for subsequent captures. Targeted close-intent tracking preserves explicit `browsingContextClose` and `closeWindow` commands without letting unrelated closes mask another tab's loss, and delayed context reads invalidated by eviction or reset are discarded before mutating tab selection.
  - **Owned segment tracking and complete merges:** Segment merging and tab metadata now track owned segment parts and their actual published paths directly instead of matching filename prefixes. Collision-renamed segments (such as `_run2_part2.webm`) stay included in part order across both `after-test` and `after-worker` merges and tab provenance. Service-controlled concat runs with `-v error -xerror` and full error-stream checking, and both immediate and deferred merges reject empty, missing, or unreadable inputs before publishing. If a part is missing, empty, unreadable, or concat fails, publication and deletion are suppressed, surviving inputs remain intact, nonexistent or empty paths are excluded from manifest outputs, and the manifest reports a failed merge operation. Interrupted finalizations (such as session reloads) apply the same missing-parts check while keeping media unmerged. Segment-started state is also tracked independently of optional tab handles.
  - **Deferred promotion startup ownership and generation guards:** Spool-to-live promotion now waits until screencast startup commits, so a failed startup never reserves an output file or spawns an encoder while retaining first-byte budget and low-space checks. Stale queued BiDi and Classic window-change tasks are dropped across recording resets and new starts, per-recording capture failures clear on new recordings, and a failed `onReload` teardown still rebinds the reloaded session and restores worker state while surfacing the error.
  - **Post-processing cleanup:** Missing deferred transcode inputs no longer emit phantom zero-byte `capture.final` artifacts, and aborting a recorder while waiting on a cancelled promotion skips closing its sink.

- 76e6821: Document how to fail a CI job when a recording is missing or incomplete. WebdriverIO logs errors from service hooks without changing its exit code, so `failurePolicy: 'error'` alone does not fail a passing run; the README now has a script that checks `manifest.json`.
- 76e6821: Follow root and held-tab refreshes in WebDriver BiDi sessions. Preserve the
  surviving window when a held tab closes and keep recording through attempts
  to switch to a tab Puppeteer has already seen close. When a CDP target ID
  does not match, verify the resolved BiDi context before recording it.

  Recognize W3C `alwaysMatch` capabilities when selecting recording workers,
  identifying browsers in reports and checking for unsupported parallel mode.

- 76e6821: Protect concurrent workers from stale lock recovery races. The launcher rechecks ownership before publishing a manifest and keeps the previous manifest and pending journals if it loses the lock. Service-owned directories and files now reject unsafe links during recovery. Windows publication retries brief sharing violations without overwriting existing files.

  Detect FFmpeg decoding errors even when the encoder or validator exits successfully. Deferred encoding can retry a temporary spawn failure without disabling later recordings. Cancellation releases drain listeners and preserves files that FFmpeg may still have open. See the troubleshooting guide for manual recovery.

- 76e6821: Restore recording and report publication through configured symlinks and Windows junctions. Recover abandoned manifest locks after launcher PID reuse and distinguish known loader warnings from FFmpeg errors.

  Report failed Classic tab restarts as incomplete captures. Keep a complete surviving recording marked `recorded` when only the merge or transcode fails, with `processing.outcome` set to `failed` for either timing.

  Show failed Mocha teardown hooks in the HTML report and remove terminal formatting from errors and search text.

- 76e6821: Honor Cucumber tag and feature filters and separate spec recordings at excluded tests and first attempts in retry-only mode. Keep results and report videos linked to the right execution across skips, retries and reloads. Report actual media processing, validate manifest updates before publication, and limit report playback to media inside the output directory.
- 76e6821: Reject contradictory WebM and MP4 settings, crops outside an explicit viewport, blank reporter output directories and segment filename limits below 30. See the migration guide for compatible options.

  The reporter and service now trim the same surrounding whitespace from `outputDir`. The service checks directory names against platform length limits before recording. Windows filenames leave room for temporary files and nested spools. Long titles correctly fall back to session names when configured.

  TypeScript accepts readonly filter and FFmpeg argument lists, catches misspelled reporter options and exposes only the three WebdriverIO constructor arguments on the worker and launcher.

## 2.0.0-rc.2

### Major Changes

- 24fcf6c: 2.x requires Node.js `^24.22.1 || >=26.12.1` to match WebdriverIO 10.2 on the supported Node lines. Use the latest Node.js 26.x or 24.x before upgrading. The WebdriverIO peer minimum remains 10.1.0.

### Patch Changes

- 24fcf6c: Every file name now reaches FFmpeg as an absolute path. 2.0.0-rc.1 did this only for the capture encoder. A recording promoted from deferred to live encoding, and MP4 transcodes, merges and their checks, still passed a relative `outputDir` as given. FFmpeg reads a name that starts with `-` as an option and one that contains a colon, such as `ci:1/videos`, as a protocol, so those steps failed for such a directory.
- 24fcf6c: With `processing.timing: 'after-worker'`, an incomplete recording now leaves the same files as with `'after-test'`. When one segment of an MP4 recording was incomplete, `after-test` transcoded the recording's complete segments while `after-worker` left them as WebM. They are now transcoded when the worker ends; the incomplete segment stays as it was, and nothing is merged. The same applies to a recording that a session reload or the worker's end stops before its test's result: with `after-worker` and merging on, its segments were never transcoded, and now they are.
- 24fcf6c: A deferred encode that stops waiting for a post-processing slot now stops the wait itself. Before, when the encode gave up after its 30-second slot wait, or was cancelled at shutdown, the wait for the slot kept going: a slot shared across workers (`concurrency.maxPostProcessesGlobal`, which the `ci` profile sets to 1) was still polled every 100 ms for up to 120 seconds. That kept a finished worker running, and once the slot freed it was taken and released unused. A cancelled wait now ends at once and takes nothing, and a freed slot goes to the next waiter.
- 24fcf6c: Two clean-ups of files a run leaves behind:

  - **Reporter fragments are removed once the report is written.** The reporter's per-worker files in `outputDir/.wdio-video-report/<run>` were never deleted, so they piled up locally run after run and were uploaded with the videos from CI. They now go once `video-report.html` is written, and stay if the report could not be written.
  - **A discarded recording's earlier segments are deleted even when briefly locked.** When a recording with several segments was discarded, its earlier segments were each deleted with a single attempt, so on Windows a segment that a virus scanner or indexer still held open could stay behind in `outputDir`. They are now retried, as the last segment already was, and a file that stays locked is named in a warning.

- 24fcf6c: Fast-fail waits for recording and post-processing slots within a worker now wake when a slot is released. Previously, a 25 ms polling interval could cause a recording to be skipped even when capacity became available before the configured timeout.
- 24fcf6c: An `ffmpeg-static` installed by your project is now found under package managers that do not hoist it. With npm it was found from this package's own directory, but pnpm with an isolated or global store, and Yarn Plug'n'Play, resolve a package only from a project that declares it, so FFmpeg was reported missing unless `processing.ffmpeg.path` was set. When this package cannot resolve `ffmpeg-static` itself, it now resolves it from the working directory's project.
- 24fcf6c: Long test titles no longer break recording on Linux and macOS. A file name there can be at most 255 bytes, and the service fitted only the segment's own name to it, not the longer names it derives from a segment. A title of about 180 characters or more could make the temporary file of an MP4 transcode or a merge too long to create, and on a retry the deferred-encoding spool too, so that segment failed. The part of a name that comes from the test is now at most 179 characters on every platform, so every derived name fits. Names on Windows, whose default `maxLength` is 180, are unchanged.
- 24fcf6c: In a WebDriver BiDi session, a tab that has closed no longer counts as open. Before, a test that switched to a tab it had already closed, for example to check that the switch fails, ended the recorded tab's segment, spent up to 2 seconds looking for the closed tab, and then started a new segment of the same tab. That switch now leaves the recording alone, as a switch to any other unknown window does.
- 24fcf6c: Each test's manifest entry now describes that test's own recording when hooks overlap or a recording ends early.

  - **A completion hook that times out.** When a framework timed out `afterTest` or `afterScenario` while a recording was still being encoded and started the next test, the next test's entry took the earlier test's result and video. The earlier test's entry stayed marked as interrupted with no video. Every manifest step now runs in recording order, so each entry keeps its own result and video.
  - **A session that reloads mid-test, or a worker that ends mid-test.** `browser.reloadSession()` or the worker ending kept the recording's video on disk, but its entry stayed marked as interrupted with no video, so the HTML report showed no video. The entry now lists the kept video, and a result that arrives after a reload is added to it.

- 24fcf6c: The HTML report of a suite that also runs Firefox, Safari or multiremote workers no longer lists a diagnostic for every one of their tests. The service skips those workers before they start, so they have no manifest entries, and the report used to flag each of their outcomes as `unmatched-test-outcome`. The reporter now notes why such a worker is not recorded, and the report shows its tests with `capture: skipped` and that reason. A Chromium test with no capture is still flagged.
- 24fcf6c: `browser.reloadSession()` in the middle of a test no longer adds a short extra segment to that test's recording. WebdriverIO sets the new session up with commands of its own before the service hears of the reload, and those commands moved recording to the new session's tab, which was filmed for a moment as the test's next part. Commands sent after the old session is deleted and before the reload completes no longer move recording.
- 24fcf6c: A mid-test `browser.reloadSession()` now keeps what a spec-scoped recording captured, and no longer resets retry counting.

  - **`recording.scope: 'spec'`.** With `retain: 'failures'`, a reload decided the spec's recording as if the spec had passed, before the test in progress had a result, so the video was deleted even when that test then failed. The recording up to the reload is now kept and listed, as for a test-scoped one. The spec's later tests start a new recording that is kept or discarded by their own results.
  - **Cucumber retries.** Cucumber reports no attempt number, so the service counts each scenario's runs, and a reload reset that count. A scenario that reloaded and then failed was retried as if it were its first attempt: `recording.attempts: 'retries'` skipped recording it, and `retain: 'retries'` discarded it. The count now survives a reload.

- 24fcf6c: The HTML report is easier to use on larger suites:

  - A search box filters the tests by name, spec, browser or error message, alongside the existing filters.
  - The summary shows how many videos the report holds and their total size, and links `manifest.json` when it sits beside the report.
  - In a report with more than 20 videos, each loads only when played (`preload="none"`), so opening a large report from disk or a downloaded CI artifact no longer reads every video's metadata at once.

- 24fcf6c: Keep HTML report videos associated with the correct tests across grouped spec files, session reloads and nested retries. Resolve concurrent Cucumber steps through their owning scenarios. Preserve report inputs when a worker fragment cannot be read, and defer metadata loading for more than 20 video players even when they share a recording.

## 2.0.0-rc.1

### Patch Changes

- 46cd18e: The service looks for FFmpeg before a worker's first test, while the browser warms up, instead of inside the first test, and runs `ffmpeg -version` once for each candidate instead of twice. On Windows each run takes about 34 ms. A missing FFmpeg is still reported once, and recording is still disabled for that worker.
- 46cd18e: New option `capture.encoding` (`'live'`, `'auto'` or `'deferred'`, default `'live'`). With `'deferred'`, no encoder runs while a test runs: its frames are written to disk, deleted unencoded if the recording is discarded while still spooled, and encoded per kept segment when the test ends (a large spool or low disk space can start a live encoder sooner). `'auto'` does this only for recordings that may be discarded, such as passing tests under `retain: 'failures'`, and encodes the rest live. Kept recordings produce the same files and manifest entries as live ones. A kept recording that cannot be encoded keeps its frames as a `.frames.mkv` file, with a warning that says how to convert it, and is reported as incomplete; frames a crashed worker left behind are recovered the same way when the run ends. That recovery only touches spool files a worker named, deletes only a spool it can show holds no image, keeps anything it cannot read that way as a `.frames.mkv` file, and does nothing if the spool directory is a link. A deferred recording that spools more than 256 MiB continues as live encoding mid-recording, one that would pass 1 GiB stops and is reported as incomplete, and low free disk space promotes it and then stops it, so a worker's disk use stays bounded. The default, `'live'`, records as before.

  The README's performance tuning section now says when to choose each encoding, with measured numbers.

- 46cd18e: A tab move no longer transcodes the segment it ends. Before, with `format: 'mp4'` and the default `processing.timing: 'after-test'`, the command that moved recording to another tab waited while the previous segment was transcoded, and if the test then passed under `retain: 'failures'` that work was thrown away. Segments are now processed when the test ends, only when the recording is kept; a discarded recording is not transcoded or merged. Kept recordings produce the same files and manifest entries as before.
- 46cd18e: In WebDriver BiDi sessions, recording no longer jumps to a newly opened window because of WebdriverIO's own setup script before the test switches to it. A script now moves recording only to a tab the test holds (from `browser.url()`, `browser.newWindow()`, `browser.browsingContexts()` or a context's `frame()`), a window it has switched to, WebdriverIO's current window, or the recorded tab. A raw `browser.scriptCallFunction()` or `browser.scriptEvaluate()` on a tab known only from `browser.getWindowHandles()` no longer moves recording there; switch to the tab first or use a held context. See the [migration guide](https://github.com/DanLambe/wdio-puppeteer-video-service/blob/master/MIGRATION.md#what-changes-in-webdriver-bidi-sessions).

  An implicit action after `browser.switchToWindow()`, such as `browser.keys()`, no longer moves recording back to the previous tab when a current-window lookup the service started before the switch answers late. Likewise, such a late answer no longer sends recording to a tab that `browser.browsingContextClose()` has closed.

- 46cd18e: A recording now ends on the last change the test made. Before, a change made just before a test ended, or just before recording moved to another tab, was often missing from that video or segment, because Chrome was still capturing its frame when recording stopped. Stopping now waits up to 125 ms for that frame, so each kept stop and each tab move can take up to 125 ms longer; on a page that keeps changing the wait ends after two frames.
- 46cd18e: WebM recordings now carry their length and a seek index. Before, a kept WebM that was not merged or transcoded had neither, so video players and the HTML report could not show how long a recording was, and the scrub bar could not seek to a point in proportion to its length. FFmpeg now writes each recording file itself, which fixes both.

## 2.0.0-rc.0

### Major Changes

- cdaed50: Support WebdriverIO 10. 2.0 requires WebdriverIO `>=10.1.0 <11` and Puppeteer Core `>=25.0.2 <26`; projects on WebdriverIO 9 keep using 1.x (`wdio-puppeteer-video-service@^1`), whose fixes are published under the `wdio9` npm tag. The options are unchanged. See the [migration guide](https://github.com/DanLambe/wdio-puppeteer-video-service/blob/master/MIGRATION.md#migrating-from-1x-to-20).

  - In WebDriver BiDi sessions, recording follows the tab the test drives: a command on a held browsing context from `browser.url()`, `browser.newWindow()` or `browser.browsingContexts()`, a `switchToWindow`, or an element-free action such as `browser.keys()` on WebdriverIO's current window. Recording moves before the command runs, and the recorded tab is brought to the front. Sessions that enforce classic WebDriver keep 1.x behavior.
  - A tab the test drives but the service cannot record leaves the recording `failed` with reason `capture-incomplete`; no other tab is filmed in its place.
  - The VP9 encoder no longer keeps a lookahead buffer, so a recording stops sooner (on a tab switch and at the end of a test) and the encoder holds fewer frames in memory.
  - Manifest v1 segments now record which tab they filmed (`tab`), and merged and final files list their tabs (`tabs`). The HTML report labels multi-tab videos. Manifests still validate with 1.x.
  - Workers on non-Chromium browsers or multiremote sessions no longer start the service, so they write no manifest entries; 1.x wrote a `skipped` entry for each test.
  - WebdriverIO's `parallelMode` is not recorded: the service warns once and lists each test as `skipped` with the reason.

## 1.0.0

The first stable release. 1.0 is a rewrite of the 0.8 service. It records
through its own Chrome DevTools Protocol (CDP) screencast and a streaming FFmpeg
encoder, and adds retry-aware retention, cross-worker limits, a run manifest and
an offline HTML report. Upgrading from 0.8 requires configuration changes; see
the [migration guide](https://github.com/DanLambe/wdio-puppeteer-video-service/blob/master/MIGRATION.md).

### Breaking changes

- Options are grouped into `recording`, `capture`, `processing`, `concurrency`,
  `artifacts`, and `integrations`, and validated when the service starts. Each
  0.8 option is rejected with an error naming its replacement.
- Register the service by package name, `services: [['puppeteer-video', options]]`,
  so WebdriverIO loads both its launcher and worker. Registering the imported
  class is rejected.
- The package is ESM-only and requires Node.js 24 or newer.
- Requires WebdriverIO `>=9.29.1 <10` and Puppeteer Core `>=24.11.2 <25`.
  WebdriverIO 10 support is coming soon; see
  [WebdriverIO 10](https://github.com/DanLambe/wdio-puppeteer-video-service/blob/master/SUPPORT.md#webdriverio-10).

### Recording

- Record each test or Cucumber scenario, or each spec file (`recording.scope`).
- Capture every attempt or only retries (`recording.attempts`), and keep
  failures, retries, or every recording (`recording.retain`). WebdriverIO
  `specFileRetries` count as retries.
- Follow the active tab. Window changes start a new segment, and segments can be
  merged into one video (`recording.windowChanges`, `processing.merge`).
- Include or exclude specs and tags (`recording.filters`).
- Choose a `default`, `parallel`, or `ci` profile for a tuned set of defaults.
  Explicit options always take precedence.

### Video quality and performance

- Videos play back in real time at `capture.fps`. An unchanged page is held as a
  single frame rather than re-encoded, which keeps CPU use and file size low.
- Encoding runs during the test and keeps pace with capture on small CI runners,
  so recordings stop quickly.
- Output is VP9 WebM in 4:2:0 color, which browsers, including Safari, and
  hardware decoders play. MP4 is available directly or by H.264 transcoding
  (`processing.format`, `processing.mp4Mode`, `processing.transcode`).
- Capture controls cover viewport, frame rate, quality, scale, speed, crop, and
  a maximum frame size (`capture.maxWidth`, `capture.maxHeight`). The `ci`
  profile caps frame width at 1280.
- Static pages and freshly launched browsers are recorded from their first frame.

### Reliability

- Memory used by frames waiting for the encoder is bounded. A recording that
  cannot be completed, because the encoder fell behind, failed, or did not stop
  in time, is reported as incomplete (`capture-incomplete`) instead of being
  presented as a full video.
- Recording and post-processing limits apply per worker and across workers
  (`concurrency`). The service cleans up the FFmpeg processes it starts,
  including process trees on Windows, and recovers from interrupted runs.
- Artifacts never overwrite existing files, and source recordings are kept when
  processing fails. `failurePolicy` decides whether failures warn or fail the
  run.
- File names stay within platform path limits (`artifacts.naming`).

### Reports and integrations

- A Manifest v1 file lists every capture decision, attempt, outcome, and
  artifact. Its types and validator are exported from
  `wdio-puppeteer-video-service/manifest`.
- An offline HTML report links each test outcome to its videos, with filters,
  and flags ambiguous or unmatched results rather than guessing. Use the
  `wdio-puppeteer-video-service/reporter` export.
- Attach failed or all retained recordings to Allure (`integrations.allure`).
- Each session is classified as `bidi+cdp`, `classic+cdp`, or unsupported, with
  the reason when recording is not possible.

### Compatibility

- WebdriverIO 9 with Mocha, Jasmine, and Cucumber.
- Chrome through WebDriver BiDi or classic WebDriver, and Microsoft Edge.
- Validated on Ubuntu and Windows, with FFmpeg 4.4 or newer.

### Changes since 1.0.0-rc.6

- Documentation only: WebdriverIO 9 support and the plan for WebdriverIO 10,
  install commands pinned to WebdriverIO 9, and updated guidance for advisories
  reported through WebdriverIO and Puppeteer dependencies.

## Release candidates

Six release candidates, `1.0.0-rc.1` through `1.0.0-rc.6`, were published under
the `next` npm tag before 1.0.0. Their changes are included above. Detailed
notes for each are on the
[GitHub releases page](https://github.com/DanLambe/wdio-puppeteer-video-service/releases).
