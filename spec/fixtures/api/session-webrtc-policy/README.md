# Session WebRTC policy acceptance

The suite ID is `session-webrtc-policy`; the entry is `acceptance.cjs`. It uses
the actual Session creation option and getter from the .3 native build. Existing
per-WebContents setters remain explicit overrides. No mock or compatibility
fallback can turn an older executable into a Session API pass.

The 16 literal case names are in `requiredCases` in the entry. A successful run
executes them in order; cases are appended only after real assertions finish.
The report contains `suite`, `status`, `platform`, `architecture`, complete
`runtimeVersions`, `requiredCases`, `cases`, `childPhases`, `networkProbes` and
owned-resource `cleanup`. `SESSION_WEBRTC_POLICY_REPORT` selects an independent
JSON report file. The final exit code is zero only for a full successful run.

Use an outer acceptance driver that sets a fresh private `userData` directory,
binds the actual build/source/executable hash and owns the entire process tree.
The entry can be required by that driver's launcher. It respects an already-set
profile and the optional `ELECTRON_TEST_USER_DATA`. It does not launch the actual
application, access remote services, change system network settings, or reuse a
normal user profile. The two owned restart phases are `restart-first` and
`restart-second`; the parent checks actual child exit, full runtime identity and
clean window disposal. Child URLs stay last in argv for Windows safety.

## Network evidence

The HTTP and UDP observers bind only IPv4 loopback on ephemeral ports. Every
configured STUN destination is `127.0.0.1`. Only loopback source addresses receive
responses. Chromium's test-only `allow-loopback-in-peer-connection` switch makes
that interface observable; the fixture disables mDNS candidate obfuscation to
avoid multicast discovery. Neither setting is an application recommendation.

The STUN observer validates Binding type, cookie, attribute lengths and the
transaction ID. Its success reply echoes the transaction and contains the
correct XOR-MAPPED-ADDRESS. Positive controls require actual valid requests,
loopback transactions and successful matching replies. Merely returning an API
string or receiving zero packets is insufficient. Restricted observations must
receive zero total UDP datagrams across the complete 1500 ms renderer interval
and a short post-close drain; each row records actual elapsed time and all
valid/invalid/response counters. A failed positive control fails the suite.

The proxy case first loads the page directly, then installs a failing local HTTP
proxy with `proxyBypassRules: '<-loopback>'`. It requires a real proxy connection,
an HTTP failure and zero direct target requests before observing restricted
WebRTC UDP. This tests no direct UDP after an observed local proxy failure; it
does not claim TURN negotiation or media-over-proxy coverage.

IPv6, TURN/TCP/TLS, media capture, remote peers, real-world public IP exposure,
sandbox security and production desktop behavior are **not tested** by this
suite. These omissions remain explicit in its report.

## Independent checks

`node self-check.cjs` performs pure Node syntax/case-list and real loopback STUN
transaction checks. It does not execute native Session acceptance.

`infrastructure-probe.cjs` deliberately uses only the legacy WebContents policy
setter. An outer owned-process driver can run it on an accepted .2 binary with
a fresh `ELECTRON_TEST_USER_DATA` and optional `SESSION_WEBRTC_INFRA_REPORT` to
verify the local browser STUN positive/negative controls. Its independent report
explicitly says `newSessionAPIExecuted: false`; it never substitutes for .3
acceptance.
