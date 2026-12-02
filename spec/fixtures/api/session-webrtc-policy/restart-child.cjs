// Parent-owned child application; origin URL stays last for Windows argv safety.
const { app, BrowserWindow, session, webContents } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { localOnlySwitches, destroyWindowsAndWait, validateRendererProbe } = require('./lifecycle.cjs');

const index = process.argv.findIndex((argument) => path.resolve(argument) === __filename);
assert.ok(index >= 1, 'child fixture script must be present in argv');
const [mode, privateRoot, probeURL] = process.argv.slice(index + 1);
assert.ok(['restart-first', 'restart-second'].includes(mode));
assert.ok(path.isAbsolute(privateRoot));
const url = new URL(probeURL);
assert.equal(url.protocol, 'http:');
assert.equal(url.hostname, '127.0.0.1');
fs.mkdirSync(path.join(privateRoot, 'user-data'), { recursive: true, mode: 0o700 });
app.setPath('userData', path.join(privateRoot, 'user-data'));
localOnlySwitches(app);
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => app.exit(1), 15000);

app.whenReady().then(async () => {
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  assert.equal(webContents.getAllWebContents().length, 0);
  const partition = path.join(privateRoot, 'partition');
  fs.mkdirSync(partition, { recursive: true, mode: 0o700 });
  const policy = 'disable_non_proxied_udp';
  const ses = session.fromPath(partition, { webRTCIPHandlingPolicy: policy });
  assert.equal(ses.getWebRTCIPHandlingPolicy(), policy);
  const window = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true } });
  assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), policy);
  await window.loadURL(probeURL);
  const firstProbe = await window.webContents.executeJavaScript('window.firstProbe');
  validateRendererProbe(firstProbe, 1500);
  assert.equal(window.webContents.getWebRTCIPHandlingPolicy(), policy);
  await destroyWindowsAndWait([window]);
  assert.equal(webContents.getAllWebContents().length, 0);
  ses.flushStorageData();
  clearTimeout(deadline);
  process.stdout.write(JSON.stringify({ status: 'passed', mode, platform: process.platform,
    architecture: process.arch, runtimeVersions: process.versions, pid: process.pid,
    policy: ses.getWebRTCIPHandlingPolicy(), windows: 0, webContents: 0, firstProbe }) + '\n');
  app.exit(0);
}).catch((error) => {
  clearTimeout(deadline);
  process.stderr.write(String(error.stack || error) + '\n');
  app.exit(1);
});
