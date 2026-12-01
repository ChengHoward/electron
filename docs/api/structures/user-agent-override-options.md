# UserAgentOverrideOptions Object

Optional second argument to
[`ses.setUserAgent`](../session.md#sessetuseragentuseragent-options) and
[`contents.setUserAgent`](../web-contents.md#contentssetuseragentuseragent-options).
Aligned with CDP `Emulation.setUserAgentOverride`.

* `platform` string (optional) - Overrides `navigator.platform`
  (e.g. `"Win32"`, `"MacIntel"`, `"Linux x86_64"`). Empty or omitted means
  no override.
* `hideChrome` boolean (optional) - If `true`, hide `window.chrome` in webpage
  script contexts (`typeof chrome === 'undefined'`). Does not affect
  extension or content-script worlds. Default is `false`. Can be changed later
  via another `setUserAgent` call (runtime).
* `acceptLanguage` string (optional) - Comma-separated Accept-Language list,
  e.g. `"en-US,fr,de"`. Alias: `acceptLanguages` (legacy session API name).
* `userAgentMetadata` [UserAgentMetadata](user-agent-metadata.md) | null (optional) - Overrides `Sec-CH-UA-*` request headers and `navigator.userAgentData`. When omitted, Electron's default metadata is used. When `null`, UA Client Hints (`Sec-CH-UA-*`) are disabled. When an object is provided, missing fields are filled from defaults.

When `hideChrome` is `false`, the ordinary webpage main world receives Chromium's
`chrome.csi` and `chrome.loadTimes` bindings and a `chrome.app` compatibility
surface. `chrome.app.isInstalled` and `getIsInstalled()` return `false`,
`getDetails()` returns `null`, `runningState()` returns `'cannot_run'`, and
`installState(callback)` asynchronously calls a function callback with
`'not_installed'`. Assignment to `isInstalled` is ignored. An existing object at
`chrome.app` is left intact.

This is a webpage-world surface, not an Electron `chrome` module export or a
Chrome extension/application installation API. Electron's generated definitions
type the `hideChrome` control option; they do not declare a global `window.chrome`
surface. Extension and content-script worlds keep their own bindings.
