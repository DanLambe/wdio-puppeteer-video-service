---
'wdio-puppeteer-video-service': patch
---

Restore recording and report publication through configured symlinks and Windows junctions. Recover abandoned manifest locks after launcher PID reuse and distinguish known loader warnings from FFmpeg errors.

Report failed Classic tab restarts as incomplete captures. Keep a complete surviving recording marked `recorded` when only the merge or transcode fails, with `processing.outcome` set to `failed` for either timing.

Show failed Mocha teardown hooks in the HTML report and remove terminal formatting from errors and search text.
