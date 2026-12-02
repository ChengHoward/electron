# Response body observation acceptance

The `response-body-observation` suite has 22 literal cases in `acceptance.cjs`.
It runs against a real Electron executable, using HTTP servers bound to loopback
and a private user-data directory supplied by the owning test harness. It writes
its actual summary to `RESPONSE_BODY_OBSERVATION_REPORT`, prints the same JSON,
and exits with 0 only when every case and owned-resource cleanup pass.

The cases cover document authorization, next-navigation first-inline fetch,
same-origin subframes and explicit-origin OOPIFs, binary and UTF-8 chunks,
gzip/Brotli client-side decoding, network errors, body/queue/request limits,
cancellation, debugger/webRequest coexistence, navigation and renderer teardown.
Closing an observer must leave the original response intact. No external site
is contacted. Worker-owned requests, service-worker synthetic responses,
renderer-memory cache and extension-replaced factories are outside this scope.
Sandbox security is not validated by this functional suite.

`self-check.cjs` performs eight pure Node tests of the public pull wrapper with
a fake native endpoint; it is not native acceptance. Supply a TypeScript module
directory as its first argument. The native 22 cases require a newly built
runtime containing the C++ implementation; syntax or declaration checks do not
establish that they pass.
