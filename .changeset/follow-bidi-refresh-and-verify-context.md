---
'wdio-puppeteer-video-service': patch
---

Follow root and held-tab refreshes in WebDriver BiDi sessions. Preserve the
surviving window when a held tab closes and keep recording through attempts
to switch to a tab Puppeteer has already seen close. When a CDP target ID
does not match, verify the resolved BiDi context before recording it.

Recognize W3C `alwaysMatch` capabilities when selecting recording workers,
identifying browsers in reports and checking for unsupported parallel mode.
