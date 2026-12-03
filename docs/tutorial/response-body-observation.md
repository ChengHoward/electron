# Response body observation contract

`webContents.observeResponseBodies(options)` returns a `ResponseBodyObserver`.
These types are included in the public Electron declarations.

Options are an own-property record. Unknown properties, symbols, proxy records,
invalid types and out-of-range limits are rejected before installation. Supported
getters run once and retain their original thrown exception. Filter arrays must
have 1..32 nonempty own string entries and may not be sparse.

* `urls: string[]` is required. Entries begin with `http://` or `https://` and
  match the canonical complete response URL using `*` / `?` glob matching.
  The initial request URL and method must match to install observation. Redirects
  are matched again against their final URL and method. To observe a redirected
  response, filters must cover both the initial and final request. Matching only
  the final URL does not retroactively observe an unmatched initial request.
* `methods?: string[]` contains uppercase method tokens. Omission accepts any.
* `mimeTypes?: string[]` matches the final response MIME using lowercase glob
  patterns such as `application/json` or `text/*`. Omission accepts any MIME.
* `format?: 'bytes' | 'utf8'` defaults to bytes. Body bytes are content-decoded,
  rather than HTTP framing or compressed wire bytes. Client-side content
  decoding, when required, runs on the network service on an independent copy;
  the browser process does not decompress untrusted data. UTF-8 mode performs
  streaming fatal decoding across chunk boundaries. A declared non-UTF-8/ASCII
  charset is not silently decoded as UTF-8. An invalid UTF-8 sequence emits an
  incomplete `response-end` and closes the observer; the page request continues.
* `scope?: 'current-document' | 'next-navigation'` defaults to current-document.
  Current-document requires a live committed non-opaque HTTP(S) main document.
* `navigationUrl?: string` is required only for next-navigation. It arms exactly
  the next cross-document primary-main-frame navigation whose initial HTTP(S)
  URL matches, ignoring its fragment. Userinfo URLs are rejected. Redirects may
  remain within that origin; a different committed origin rejects the capture.
  The browser binds navigation ID and an observer-issued unguessable document ID
  before first-script fetches. Data is held within the native budget until the
  matching navigation actually commits; errors and replacement navigations
  discard the held bytes. This does not initiate navigation itself.
  `documentToken` is this observation subsystem's browser-owned identity, not
  Blink's document token. Each cross-document replacement gets a fresh identity;
  same-document navigation retains it. A pending subframe's events are also held
  until that exact navigation commits, and cancellation discards its queued copy.
* `includeSubframes?: boolean` defaults to false. Explicit true includes
  committed non-opaque HTTP(S) subframes belonging to the same primary document,
  including OOPIFs. Same-origin frames are allowed; other frame origins require
  exact HTTP(S) origin entries in `documentOrigins?: string[]` (without a slash).
  Response URL filters do not grant authority to a different document. Initial
  blank, srcdoc, data, blob and opaque documents do not acquire authorization.
* `maxBodyBytes?: number`: decoded and encoded-copy bound, default 2097152,
  range 1..16777216. An over-limit response reports incomplete capture.
* `maxBufferedBytes?: number`: pending native chunk bytes for this observer,
  default 4194304, range 65536..33554432. In addition the process shares a
  64MiB queued-byte limit and at most 64 active body captures. These limits do
  not bound Buffers an application has already received and chosen to retain.
* `maxConcurrent?: number`: active captured bodies, default 4, range 1..16.
* `maxRequests?: number`: lifetime admitted body count, default 64, range 1..256.
* `timeoutMs?: number`: observer lifetime, default 30000, range 1..300000.

Limits must be finite integer numbers. A capture uses a bounded 256KiB copy
pipe and an independent 64KiB original-body relay. When the copy decoder or
observer cannot keep up, capture stops with an explicit reason, while the page
continues receiving its full original response. No JavaScript callback or
iterator read is awaited by that relay. Metadata event count is also bounded.
Matching requests awaiting response headers are limited to 64 per observer and
256 across the browser process. Exceeding this limit closes observation with
`request-capacity` while the original requests continue.

Only one live observer may own a WebContents. `next()` permits one pending read;
a second pending read rejects. It yields `response-start`, `chunk`,
`response-end` or `observer-end`. All response events share a `responseId`;
chunks have monotonically increasing `sequence` and either `data: Buffer` or
`text: string`. A `response-end` includes `complete`, `reason`, `capturedBytes`
and `networkError`; a complete body requires `complete: true`. Capacity rejection
can yield an incomplete end without a start/chunk. Copy backpressure, queue
capacity, size limits and decoding/network errors are distinguishable reasons.

`close()` is synchronous and idempotent: it drops queued bytes, settles a pending
read as done, cancels only copy decoding, and prevents late data delivery.
Async iteration's `return()` also closes. A new primary cross-document
navigation (including BFCache transition), renderer loss, destruction or the
deadline ends ownership and discards obsolete queued data. Hash/same-document
navigation retains ownership. Navigating a subframe revokes that document and
its queued chunks, without authorizing its replacement outside the same policy.
Automatic closure yields an `observer-end` reason followed by iterator done.

The API observes network body content available at the factory boundary.
Worker-owned, service-worker synthetic/CacheStorage and renderer memory-cache
responses can take different paths and are outside the initial coverage.
Filters and lifetime restrictions apply even when other WebContents use the
same Session. Existing CDP observers remain available for separate use cases.
