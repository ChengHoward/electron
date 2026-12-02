# Sandboxed subframe preload acceptance

Runs 16 actual local cases against the new native opt-in. It writes
`SANDBOXED_SUBFRAME_PRELOADS_REPORT` when specified and exits through
`app.exit(0/1)`. An owning acceptance wrapper must provide fresh private userData,
bounded process lifetime and owned-tree cleanup. This fixture does not change
the user's profile and makes only loopback HTTP(S) requests.

The two `fixture-server` certificate files are copies of Electron's existing
public test certificate/key in `spec/fixtures/certificates`. They are test
credentials, never production keys. Certificate acceptance is restricted to
the exact fixture certificate fingerprint and loopback hostnames in each test
Session; no global certificate-error switch is used.

The supported positive scope is committed, non-opaque HTTP(S) subframes, with
an explicit OOPIF process check and first-inline-script observations. Initial
blank, srcdoc, data, blob and opaque-origin documents are negative tests. The
fixture tests sandboxed preload API isolation, not OS sandbox security. Linux
container acceptance may need separately recorded sandbox infrastructure
fallback. Ordinary per-window preloads are never broadened by this opt-in.

The navigation case also captures a same-origin parent's isolated-world
function before child teardown. It checks that the old preload's `exit` event
is delivered once and that the replacement document receives a fresh preload.
This lifecycle observation does not depend on the child IPC channel.

No test result is recorded as passed until this exact script and its helpers
actually run against a newly built round-two binary.
