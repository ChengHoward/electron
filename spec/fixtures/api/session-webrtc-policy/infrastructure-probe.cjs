// Deliberately uses only legacy per-WebContents APIs, so .2 can check the local
// STUN observer before a .3 build exists. This is not Session API acceptance.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const gather = require('./probe.cjs');
const { createStunServer } = require('./stun-server.cjs');
const { localOnlySwitches, destroyWindowsAndWait, validateRendererProbe } = require('./lifecycle.cjs');
assert.ok(process.env.ELECTRON_TEST_USER_DATA, 'private test profile must be supplied');
fs.mkdirSync(process.env.ELECTRON_TEST_USER_DATA, { recursive: true });
app.setPath('userData', process.env.ELECTRON_TEST_USER_DATA);
localOnlySwitches(app);
app.on('window-all-closed', () => {});
const observations = [];
const active = new Set();
const deadline = setTimeout(() => app.exit(1), 20000);

async function main() {
  await app.whenReady();
  for (const policy of ['default', 'disable_non_proxied_udp']) {
    const udp = await createStunServer();
    active.add(udp);
    const window = new BrowserWindow({ show: false,
      webPreferences: { session: session.fromPartition('infrastructure-' + policy), sandbox: true } });
    let result;
    let stats;
    try {
      window.webContents.setWebRTCIPHandlingPolicy(policy);
      assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), policy);
      await window.loadURL('data:text/html,<body>local-stun-infrastructure</body>');
      result = await window.webContents.executeJavaScript('(' + gather.toString() + ')(' + udp.port + ',1500)');
      validateRendererProbe(result, 1500);
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      stats = await udp.close();
      active.delete(udp);
      await destroyWindowsAndWait([window]);
    }
    observations.push({ policy, renderer: result, stun: stats });
    assert.deepEqual(stats.errors, []);
    assert.equal(stats.invalidDatagrams, 0);
    assert.equal(stats.responseErrors, 0);
    if (policy === 'default') {
      assert.ok(stats.validBindingRequests > 0, 'real browser must send valid STUN Binding requests');
      assert.ok(stats.loopbackBindingRequests > 0, 'loopback network adapter must participate');
      assert.ok(stats.successfulResponses > 0);
    } else assert.equal(stats.totalDatagrams, 0, 'legacy restricted policy must suppress direct UDP');
  }
}
main().then(() => finish(), (error) => finish(error));
async function finish(error) {
  clearTimeout(deadline);
  try {
    await destroyWindowsAndWait(BrowserWindow.getAllWindows());
    for (const udp of active) await udp.close();
  } catch (cleanupError) { error ||= cleanupError; }
  const report = { suite: 'session-webrtc-policy-infrastructure', status: error ? 'failed' : 'passed',
    platform: process.platform, architecture: process.arch, runtimeVersions: process.versions,
    observations, newSessionAPIExecuted: false, testRequestsLocalOnly: true,
    ipv6: 'not-tested', turn: 'not-tested', sandboxSecurityValidated: false,
    ...(error ? { error: String(error.stack || error) } : {}) };
  if (process.env.SESSION_WEBRTC_INFRA_REPORT) fs.writeFileSync(process.env.SESSION_WEBRTC_INFRA_REPORT, JSON.stringify(report) + '\n');
  process.stdout.write(JSON.stringify(report) + '\n');
  app.exit(error ? 1 : 0);
}
