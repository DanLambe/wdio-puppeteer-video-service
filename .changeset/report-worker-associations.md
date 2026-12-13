---
'wdio-puppeteer-video-service': patch
---

Keep HTML report videos associated with the correct tests across grouped spec files, session reloads and nested retries. Resolve concurrent Cucumber steps through their owning scenarios. Preserve report inputs when a worker fragment cannot be read, and defer metadata loading for more than 20 video players even when they share a recording.
