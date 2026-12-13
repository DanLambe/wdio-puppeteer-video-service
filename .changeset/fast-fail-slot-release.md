---
'wdio-puppeteer-video-service': patch
---

Fast-fail waits for recording and post-processing slots within a worker now wake when a slot is released. Previously, a 25 ms polling interval could cause a recording to be skipped even when capacity became available before the configured timeout.
