# Session hardware profile local acceptance

Run `acceptance.cjs` using the newly built round-two Electron, inside the native
acceptance driver's private process tree and user-data directory. Set
`SESSION_HARDWARE_PROFILE_REPORT` for an independent JSON report. The fixture
requires the actual API and never substitutes JavaScript property overrides.

All traffic stays on IPv4 loopback (`127.0.0.1` / `localhost`). Chromium treats
these origins as trustworthy; each measured JavaScript snapshot asserts an
actual secure context. Three worker types report concurrency and memory, while
the Window-only touch API must remain absent in workers. Browser navigation,
redirect, frame fetch and an actually observed prefetch request separately
check negotiated old and new Device-Memory hints. The prefetch test does not
claim to inspect Chromium's internal FrameTreeNode/null-frame branch. Worker
fetch headers are recorded but no worker Client Hints feature is claimed.

Independent child application processes test persistent service-worker-only
cold startup and single-process rejection. Child argv keeps the URL last and
inherits only the outer runner's sandbox/dev-shm switches and ownership token.
Every child phase reports its actual exit, versions and worker assertions.

This suite validates reported test capabilities and local consistency. It does
not validate physical hardware, media/touch input, IPv6, OS resource allocation
or sandbox security. A `--no-sandbox` outer run remains explicitly labelled.
