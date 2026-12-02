// Actual native .3 acceptance. All active HTTP/STUN destinations are loopback.
const { app, BrowserWindow, session, webContents } = require('electron');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const gather = require('./probe.cjs');
const { createStunServer } = require('./stun-server.cjs');
const { localOnlySwitches, timeout, destroyWindowsAndWait, validateRendererProbe } = require('./lifecycle.cjs');

const requiredCases = [
  'default-omitted-preserves-native',
  'four-explicit-policies',
  'invalid-policy-values-and-types',
  'own-property-and-single-getter',
  'atomic-failure-does-not-create-session',
  'partition-reuse-and-conflicts',
  'path-reuse-and-conflicts',
  'parallel-session-isolation',
  'late-webcontents-inheritance',
  'popup-first-script-inheritance',
  'oopif-first-script-inheritance',
  'navigation-and-renderer-restart',
  'persistent-app-restart-explicit-policy',
  'webcontents-explicit-override-survives-refresh',
  'stun-udp-default-positive-control',
  'stun-udp-restricted-and-proxy-failure-no-direct'
];
const policies = ['default', 'default_public_and_private_interfaces', 'default_public_interface_only', 'disable_non_proxied_udp'];
const blocked = 'disable_non_proxied_udp';
const observationMs = 1500;
const root = process.env.ELECTRON_TEST_USER_DATA || app.getPath('userData');
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
if (process.env.ELECTRON_TEST_USER_DATA) app.setPath('userData', root);
localOnlySwitches(app);
app.on('window-all-closed', () => {});
const cases = [];
const networkProbes = [];
const udpServers = new Set();
const childProcesses = new Set();
const childPhases = [];
const proxies = new Set();
let server;
let origin;
let positiveControls = 0;
let nativeDefaults;
let proxyTargetRequests = 0;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const options = (policy) => ({ webRTCIPHandlingPolicy: policy });
const makeSession = (name, policy) => session.fromPartition('webrtc-' + name, options(policy));

function createWindow(ses) {
  return new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true } });
}

function probeURL(port, suffix = '') {
  return origin + '/probe?stunPort=' + port + '&observationMs=' + observationMs + suffix;
}

async function run(name, callback) {
  assert.equal(name, requiredCases[cases.length]);
  try {
    const detail = await callback();
    cases.push({ name, status: 'passed', ok: true, ...(detail ? { detail } : {}) });
  } catch (error) {
    cases.push({ name, status: 'failed', ok: false, error: String(error.stack || error) });
    throw error;
  }
}

async function measured(label, expectation, callback) {
  const udp = await createStunServer();
  udpServers.add(udp);
  const row = { label, expectation, observationMs, startedUtc: new Date().toISOString() };
  const started = process.hrtime.bigint();
  networkProbes.push(row);
  try {
    row.renderer = await timeout(callback(udp.port), 12000, label);
    validateRendererProbe(row.renderer, observationMs);
    // Keep the socket alive briefly after the browser closes its connection.
    await delay(150);
  } finally {
    row.stun = await udp.close();
    udpServers.delete(udp);
    row.finishedUtc = new Date().toISOString();
    row.measuredMs = Number(process.hrtime.bigint() - started) / 1e6;
  }
  assert.deepEqual(row.stun.errors, []);
  assert.equal(row.stun.responseErrors, 0);
  assert.equal(row.stun.invalidDatagrams, 0);
  assert.equal(row.stun.closed, true);
  if (expectation === 'positive') {
    assert.ok(row.stun.validBindingRequests > 0, 'actual valid STUN Binding request required');
    assert.ok(row.stun.loopbackBindingRequests > 0, 'positive control must include a loopback-bound transaction');
    assert.ok(row.stun.successfulResponses > 0, 'correct matching Binding response must actually be sent');
    assert.ok(row.stun.uniqueTransactions > 0);
    positiveControls++;
  } else {
    assert.equal(expectation, 'restricted');
    assert.equal(row.stun.totalDatagrams, 0, 'restricted policy must send no UDP to the local STUN observer');
    assert.equal(row.stun.validBindingRequests, 0);
  }
  row.status = 'passed';
  return row.renderer;
}

async function windowProbe(label, ses, expectation, configure) {
  const window = createWindow(ses);
  try {
    if (configure) configure(window.webContents);
    return await measured(label, expectation, async (port) => {
      await window.loadURL(probeURL(port));
      return window.webContents.executeJavaScript('window.firstProbe');
    });
  } finally { await destroyWindowsAndWait([window]); }
}

async function startHTTP() {
  server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/html');
    if (url.pathname === '/probe') {
      const port = Number(url.searchParams.get('stunPort'));
      const milliseconds = Number(url.searchParams.get('observationMs'));
      if (!Number.isInteger(port) || port <= 0 || port >= 65536 || milliseconds !== observationMs) {
        response.writeHead(400).end();
        return;
      }
      response.end('<!doctype html><script>window.firstProbe=(' + gather.toString() + ')(' + port + ',' + milliseconds + ')</script><body>local WebRTC policy probe</body>');
    } else if (url.pathname === '/empty' || url.pathname === '/proxy-proof') {
      if (url.pathname === '/proxy-proof') proxyTargetRequests++;
      response.end('<!doctype html><body>local WebRTC fixture</body>');
    } else response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
}

async function restartChild(mode, url) {
  const childRoot = path.join(root, 'persistent-restart-child');
  fs.mkdirSync(childRoot, { recursive: true, mode: 0o700 });
  const args = [];
  for (const flag of ['no-sandbox', 'disable-dev-shm-usage']) if (app.commandLine.hasSwitch(flag)) args.push('--' + flag);
  args.push(path.join(__dirname, 'restart-child.cjs'), mode, childRoot, url);
  const env = { ...process.env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_TEST_USER_DATA', 'SESSION_WEBRTC_POLICY_REPORT']) delete env[name];
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  childProcesses.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; if (stdout.length > 1048576) child.kill(); });
  child.stderr.on('data', (data) => { stderr += data; if (stderr.length > 1048576) child.kill(); });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('owned restart child deadline')); }, 18000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(timer); childProcesses.delete(child); resolve({ code, signal }); });
  });
  const phase = { mode, exitCode: exit.code, signal: exit.signal, stdout, stderr };
  childPhases.push(phase);
  assert.equal(exit.code, 0, stderr);
  assert.equal(exit.signal, null);
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith('{'));
  assert.equal(lines.length, 1, stdout);
  const value = JSON.parse(lines[0]);
  assert.equal(value.status, 'passed');
  assert.equal(value.mode, mode);
  assert.equal(value.platform, process.platform);
  assert.equal(value.architecture, process.arch);
  assert.deepEqual(value.runtimeVersions, process.versions);
  assert.equal(value.policy, blocked);
  assert.equal(value.windows, 0);
  assert.equal(value.webContents, 0);
  phase.report = value;
  return value;
}

async function main() {
  await app.whenReady();
  await startHTTP();
  await run(requiredCases[0], async () => {
    const ses = session.fromPartition('webrtc-omitted');
    assert.equal(typeof ses.getWebRTCIPHandlingPolicy, 'function', 'actual .3 Session API is required');
    assert.equal(ses.getWebRTCIPHandlingPolicy(), null);
    const window = createWindow(ses);
    try {
      nativeDefaults = window.webContents.getWebRTCIPHandlingPolicy();
      assert.equal(nativeDefaults, 'default');
      window.webContents.setWebRTCIPHandlingPolicy('default_public_interface_only');
      assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), 'default_public_interface_only');
      assert.equal(ses.getWebRTCIPHandlingPolicy(), null);
    } finally { await destroyWindowsAndWait([window]); }
  });
  await run(requiredCases[1], async () => {
    for (const policy of policies) {
      const ses = makeSession('explicit-' + policy, policy);
      assert.equal(ses.getWebRTCIPHandlingPolicy(), policy);
      const window = createWindow(ses);
      try { assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), policy); }
      finally { await destroyWindowsAndWait([window]); }
    }
  });
  await run(requiredCases[2], async () => {
    const invalid = [null, '', 'Default', 'disable-non-proxied-udp', 0, false, [], {}, () => {}, Symbol('policy'), 1n, new String('default')];
    for (const [index, policy] of invalid.entries()) {
      assert.throws(() => makeSession('invalid-' + index, policy), /webRTCIPHandlingPolicy/);
      assert.equal(makeSession('invalid-' + index, blocked).getWebRTCIPHandlingPolicy(), blocked);
    }
    assert.equal(makeSession('explicit-undefined', undefined).getWebRTCIPHandlingPolicy(), null);
  });
  await run(requiredCases[3], async () => {
    let inheritedReads = 0;
    const inherited = Object.create({ get webRTCIPHandlingPolicy() { inheritedReads++; return blocked; } });
    assert.throws(() => session.fromPartition('webrtc-inherited', inherited), /own property/);
    assert.equal(inheritedReads, 0);
    assert.equal(makeSession('inherited', blocked).getWebRTCIPHandlingPolicy(), blocked);
    let reads = 0;
    const own = { get webRTCIPHandlingPolicy() { return ++reads === 1 ? blocked : 'default'; } };
    assert.equal(session.fromPartition('webrtc-one-getter', own).getWebRTCIPHandlingPolicy(), blocked);
    assert.equal(reads, 1);
    const nonEnumerable = Object.defineProperty({}, 'webRTCIPHandlingPolicy', { value: blocked });
    assert.equal(session.fromPartition('webrtc-nonenumerable', nonEnumerable).getWebRTCIPHandlingPolicy(), blocked);
    const directory = path.join(root, 'getter-path');
    let pathReads = 0;
    assert.equal(session.fromPath(directory, { get webRTCIPHandlingPolicy() { pathReads++; return blocked; } }).getWebRTCIPHandlingPolicy(), blocked);
    assert.equal(pathReads, 1);
  });
  await run(requiredCases[4], async () => {
    const marker = new Error('policy getter marker');
    assert.throws(() => session.fromPartition('webrtc-throwing-getter', { get webRTCIPHandlingPolicy() { throw marker; } }),
      (error) => error === marker);
    assert.equal(makeSession('throwing-getter', 'default').getWebRTCIPHandlingPolicy(), 'default');
    const a = { locale: 'en-US', languages: ['en-US'], timezoneId: 'UTC' };
    const b = { locale: 'de-DE', languages: ['de-DE'], timezoneId: 'Asia/Tokyo' };
    assert.throws(() => session.fromPartition('webrtc-combined-invalid', { environment: a, webRTCIPHandlingPolicy: 'invalid' }), /webRTCIPHandlingPolicy/);
    const clean = session.fromPartition('webrtc-combined-invalid', { environment: b, webRTCIPHandlingPolicy: blocked });
    assert.deepEqual(clean.getEnvironment(), b);
    assert.equal(clean.getWebRTCIPHandlingPolicy(), blocked);
    const beforeUA = clean.getUserAgent();
    assert.throws(() => session.fromPartition('webrtc-combined-invalid', { environment: a, webRTCIPHandlingPolicy: 'default' }), /frozen|conflict/);
    assert.deepEqual(clean.getEnvironment(), b);
    assert.equal(clean.getWebRTCIPHandlingPolicy(), blocked);
    assert.equal(clean.getUserAgent(), beforeUA);
    const directory = path.join(root, 'atomic-path');
    assert.throws(() => session.fromPath(directory, options('invalid')), /webRTCIPHandlingPolicy/);
    assert.equal(session.fromPath(directory, options(blocked)).getWebRTCIPHandlingPolicy(), blocked);
  });
  await run(requiredCases[5], async () => {
    const ses = makeSession('partition-reuse', blocked);
    assert.equal(session.fromPartition('webrtc-partition-reuse'), ses);
    assert.equal(makeSession('partition-reuse', undefined), ses);
    assert.equal(makeSession('partition-reuse', blocked), ses);
    assert.throws(() => makeSession('partition-reuse', 'default'), /frozen/);
    assert.equal(ses.getWebRTCIPHandlingPolicy(), blocked);
    session.fromPartition('webrtc-old-unconfigured');
    assert.throws(() => makeSession('old-unconfigured', 'default'), /frozen/);
  });
  await run(requiredCases[6], async () => {
    const directory = path.join(root, 'path-reuse');
    const ses = session.fromPath(directory, options(blocked));
    assert.equal(session.fromPath(directory), ses);
    assert.equal(session.fromPath(directory, options(undefined)), ses);
    assert.equal(session.fromPath(directory, options(blocked)), ses);
    assert.throws(() => session.fromPath(directory, options('default')), /frozen/);
    const legacy = path.join(root, 'path-unconfigured');
    session.fromPath(legacy);
    assert.throws(() => session.fromPath(legacy, options('default')), /frozen/);
    assert.equal(ses.getWebRTCIPHandlingPolicy(), blocked);
  });
  await run(requiredCases[7], async () => {
    const a = makeSession('parallel-default', 'default');
    const b = makeSession('parallel-blocked', blocked);
    const wa = createWindow(a);
    const wb = createWindow(b);
    try {
      assert.equal(wa.webContents.getWebRTCIPHandlingPolicy(), 'default');
      assert.equal(wb.webContents.getWebRTCIPHandlingPolicy(), blocked);
      await Promise.all([
        measured('parallel-default', 'positive', async (port) => { await wa.loadURL(probeURL(port)); return wa.webContents.executeJavaScript('window.firstProbe'); }),
        measured('parallel-blocked', 'restricted', async (port) => { await wb.loadURL(probeURL(port)); return wb.webContents.executeJavaScript('window.firstProbe'); })
      ]);
      assert.notEqual(wa.webContents.getOSProcessId(), wb.webContents.getOSProcessId());
      assert.equal(a.getWebRTCIPHandlingPolicy(), 'default');
      assert.equal(b.getWebRTCIPHandlingPolicy(), blocked);
    } finally { await destroyWindowsAndWait([wa, wb]); }
  });
  await run(requiredCases[8], async () => {
    const ses = makeSession('late-window', blocked);
    const first = createWindow(ses);
    first.webContents.setWebRTCIPHandlingPolicy('default');
    const later = createWindow(ses);
    try {
      await Promise.all([first.loadURL(origin + '/empty'), later.loadURL(origin + '/empty')]);
      assert.equal(first.webContents.getWebRTCIPHandlingPolicy(), 'default');
      assert.equal(later.webContents.getWebRTCIPHandlingPolicy(), blocked);
      assert.equal(ses.getWebRTCIPHandlingPolicy(), blocked);
    } finally { await destroyWindowsAndWait([first, later]); }
    const replacement = createWindow(ses);
    try { assert.equal(replacement.webContents.getWebRTCIPHandlingPolicy(), blocked); }
    finally { await destroyWindowsAndWait([replacement]); }
  });
  await run(requiredCases[9], async () => {
    const ses = makeSession('popup', blocked);
    const parent = createWindow(ses);
    let popup;
    parent.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { show: false } }));
    try {
      await parent.loadURL(origin + '/empty');
      await measured('popup-first-script', 'restricted', async (port) => {
        let listener;
        try {
          const created = new Promise((resolve) => {
            listener = (window) => resolve(window);
            parent.webContents.once('did-create-window', listener);
          });
          await parent.webContents.executeJavaScript('window.open(' + JSON.stringify(probeURL(port)) + ');void 0', true);
          popup = await timeout(created, 5000, 'popup creation');
        } finally { if (listener) parent.webContents.removeListener('did-create-window', listener); }
        assert.equal(popup.webContents.session, ses);
        assert.equal(popup.webContents.getWebRTCIPHandlingPolicy(), blocked);
        await timeout((async () => {
          while (popup.webContents.getURL() !== probeURL(port) || popup.webContents.isLoading()) await delay(10);
        })(), 5000, 'popup first document load');
        return popup.webContents.executeJavaScript('window.firstProbe');
      });
    } finally { await destroyWindowsAndWait([parent, ...(popup ? [popup] : [])]); }
  });
  await run(requiredCases[10], async () => {
    const ses = makeSession('oopif', blocked);
    const window = createWindow(ses);
    try {
      await window.loadURL(origin + '/empty');
      await measured('oopif-first-script', 'restricted', async (port) => {
        const remote = probeURL(port).replace('127.0.0.1', 'localhost');
        await window.webContents.executeJavaScript('new Promise((resolve,reject)=>{const frame=document.createElement("iframe");frame.onload=resolve;frame.onerror=reject;frame.src=' + JSON.stringify(remote) + ';document.body.appendChild(frame)})');
        const frame = window.webContents.mainFrame.frames.find((value) => value.url === remote);
        assert.ok(frame, 'cross-site child frame must exist');
        assert.notEqual(frame.processId, window.webContents.mainFrame.processId, 'test must actually exercise OOPIF');
        return frame.executeJavaScript('window.firstProbe');
      });
    } finally { await destroyWindowsAndWait([window]); }
  });
  await run(requiredCases[11], async () => {
    const ses = makeSession('renderer-restart', blocked);
    const window = createWindow(ses);
    try {
      for (const label of ['first-navigation', 'second-navigation']) {
        await measured(label, 'restricted', async (port) => {
          await window.loadURL(probeURL(port, '&phase=' + label));
          assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), blocked);
          return window.webContents.executeJavaScript('window.firstProbe');
        });
      }
      const previousPid = window.webContents.getOSProcessId();
      const gone = new Promise((resolve) => window.webContents.once('render-process-gone', (_event, details) => resolve(details)));
      window.webContents.forcefullyCrashRenderer();
      const termination = await timeout(gone, 5000, 'owned renderer crash');
      assert.equal(typeof termination.reason, 'string');
      await measured('after-renderer-restart', 'restricted', async (port) => {
        await window.loadURL(probeURL(port, '&phase=restarted'));
        assert.notEqual(window.webContents.getOSProcessId(), previousPid);
        assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), blocked);
        return window.webContents.executeJavaScript('window.firstProbe');
      });
    } finally { await destroyWindowsAndWait([window]); }
  });
  await run(requiredCases[12], async () => {
    const children = [];
    for (const mode of ['restart-first', 'restart-second']) {
      await measured(mode, 'restricted', async (port) => {
        const value = await restartChild(mode, probeURL(port));
        children.push(value);
        return value.firstProbe;
      });
    }
    assert.notEqual(children[0].pid, children[1].pid, 'application restart must use distinct real child processes');
    return { explicitPolicyProvidedAfterRestart: true, childProcesses: children.length };
  });
  await run(requiredCases[13], async () => {
    const ses = makeSession('wc-override', blocked);
    const window = createWindow(ses);
    try {
      window.webContents.setWebRTCIPHandlingPolicy(blocked); // Exercise same-value setter path.
      window.webContents.setWebRTCIPHandlingPolicy('default');
      assert.equal(ses.getWebRTCIPHandlingPolicy(), blocked);
      for (const label of ['explicit-before-refresh', 'explicit-after-refresh']) {
        if (label.endsWith('after-refresh')) {
          window.webContents.setUserAgent(window.webContents.getUserAgent() + ' fixture-policy-refresh');
          window.webContents.setBackgroundThrottling(false);
        }
        await measured(label, 'positive', async (port) => {
          await window.loadURL(probeURL(port, '&phase=' + label));
          assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), 'default');
          return window.webContents.executeJavaScript('window.firstProbe');
        });
      }
      await windowProbe('new-window-after-explicit-override', ses, 'restricted');
      assert.equal(ses.getWebRTCIPHandlingPolicy(), blocked);
    } finally { await destroyWindowsAndWait([window]); }
  });
  await run(requiredCases[14], async () => {
    await windowProbe('default-positive-control', makeSession('stun-positive', 'default'), 'positive');
    assert.ok(positiveControls >= 1, 'zero-packet restrictions require an actual valid positive control');
  });
  await run(requiredCases[15], async () => {
    assert.ok(positiveControls >= 1);
    const ses = makeSession('stun-restricted', blocked);
    await windowProbe('restricted-no-proxy', ses, 'restricted');
    const window = createWindow(ses);
    let connections = 0;
    const proxy = net.createServer((socket) => { connections++; socket.destroy(); });
    proxies.add(proxy);
    try {
      await window.loadURL(origin + '/empty');
      await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
      await ses.setProxy({ proxyRules: 'http=127.0.0.1:' + proxy.address().port, proxyBypassRules: '<-loopback>' });
      const targetsBefore = proxyTargetRequests;
      await assert.rejects(timeout(ses.fetch(origin + '/proxy-proof'), 5000, 'local failed HTTP proxy'), /ERR_|fetch|Failed|net::/);
      assert.ok(connections > 0, 'local proxy failure must actually be exercised');
      assert.equal(proxyTargetRequests, targetsBefore, 'failed proxy must not silently connect directly to the HTTP target');
      await measured('restricted-after-observed-proxy-failure', 'restricted', (port) =>
        window.webContents.executeJavaScript('(' + gather.toString() + ')(' + port + ',' + observationMs + ')'));
      assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), blocked);
      return { localProxyConnections: connections, proxyFailureObserved: true,
        directHttpTargetRequests: proxyTargetRequests - targetsBefore, turnFallback: 'not-tested' };
    } finally {
      await ses.setProxy({ mode: 'direct' });
      await destroyWindowsAndWait([window]);
      if (proxy.listening) await new Promise((resolve) => proxy.close(resolve));
      proxies.delete(proxy);
    }
  });
  assert.deepEqual(cases.map((value) => value.name), requiredCases);
}

let finished = false;
const deadline = setTimeout(() => finish(new Error('Session WebRTC policy acceptance deadline exceeded')), 120000);
main().then(() => finish(null), (error) => finish(error));

async function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  let cleanupError;
  try {
    for (const child of childProcesses) child.kill();
    await timeout(Promise.all([...childProcesses].map((child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', resolve);
    }))), 5000, 'owned child cleanup');
    await destroyWindowsAndWait(BrowserWindow.getAllWindows());
    for (const udp of udpServers) await udp.close();
    udpServers.clear();
    for (const proxy of proxies) if (proxy.listening) await new Promise((resolve) => proxy.close(resolve));
    proxies.clear();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch (failure) { cleanupError = failure; }
  const cleanup = { windowsRemaining: BrowserWindow.getAllWindows().length,
    webContentsRemaining: webContents.getAllWebContents().length,
    childrenRemaining: childProcesses.size, udpServersRemaining: udpServers.size,
    proxyServersRemaining: proxies.size, serverClosed: !server || !server.listening };
  if (!error && !cleanupError && (cleanup.windowsRemaining || cleanup.webContentsRemaining || cleanup.childrenRemaining ||
      cleanup.udpServersRemaining || cleanup.proxyServersRemaining || !cleanup.serverClosed)) cleanupError = new Error('owned fixture resources remain');
  const summary = { suite: 'session-webrtc-policy', status: error || cleanupError ? 'failed' : 'passed',
    platform: process.platform, architecture: process.arch, runtimeVersions: process.versions,
    sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'), sandboxSecurityValidated: false,
    testRequestsLocalOnly: true, requiredCases, cases, childPhases, networkProbes, positiveControls,
    coverage: { ipv4LoopbackStun: 'actual-transactions-required', ipv6: 'not-tested', turn: 'not-tested',
      mediaCapture: 'not-tested', loopbackTestSwitch: true, multicastMdnsDisabledForFixture: true },
    nativeDefaults, cleanup,
    ...(error || cleanupError ? { error: String((error || cleanupError).stack || error || cleanupError) } : {}) };
  const value = JSON.stringify(summary);
  if (process.env.SESSION_WEBRTC_POLICY_REPORT) fs.writeFileSync(process.env.SESSION_WEBRTC_POLICY_REPORT, value + '\n');
  process.stdout.write(value + '\n');
  app.exit(summary.status === 'passed' ? 0 : 1);
}
