# SessionHardwareProfile Object

* `hardwareConcurrency` Integer - Reported logical processor count, from 1 to 256.
* `deviceMemory` Integer - Reported approximate memory in GiB. Must be one of
  `2`, `4`, `8`, `16` or `32`, the desktop Chromium 160 memory buckets.
* `maxTouchPoints` Integer - Reported maximum simultaneous touch points, from
  0 to 16. This is a bounded test profile, not a physical touchscreen device.

All three fields are required. Values must be finite integer numbers; strings,
booleans, unknown own properties (including symbols), missing fields and
inherited fields are rejected. Supported getters are evaluated once and
throwing getters retain their original exception. Validation finishes before
any new Session is created. Optional `hardwareProfile: undefined` is omission.

The profile is immutable for the BrowserContext lifetime. Supply it on the
first `session.fromPartition` or `session.fromPath` call. Reusing the Session
with no profile or an identical profile is allowed. Replacing a profile, or
adding one to an existing unconfigured Session, throws. It is supplied again
when an application reopens a persistent partition; it is not written as a
hardware setting to the profile directory. Single-process mode is rejected.

Pages, OOPIFs and dedicated/shared/service workers report the same concurrency
and secure-context device memory. `maxTouchPoints` remains a Window-only API;
WorkerNavigator does not gain it. Negotiated `Device-Memory` and
`Sec-CH-Device-Memory` request hints use the same Session value. Existing secure
origin, Accept-CH and permissions-policy gates remain in effect; this option
does not add unnegotiated headers to arbitrary requests.

For a configured Session, conflicting CDP hardware-concurrency overrides and
all CDP touch-emulation overrides are rejected before mutation. Closing or
detaching DevTools does not clear the Session profile. Unconfigured Sessions
keep native values and existing DevTools behavior.

This changes reported testing capabilities. It does not allocate processors or
RAM, implement touch input, change display/DPR/GPU properties or emulate a
different operating system. The profile must not be interpreted as validation
of physical hardware, a real desktop or sandbox security.
