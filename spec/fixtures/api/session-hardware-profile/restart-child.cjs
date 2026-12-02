'use strict';
const { app, BrowserWindow, session, webContents } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const entry = process.argv.findIndex(value => path.resolve(value) === __filename);
assert.ok(entry >= 1);
// Keep the URL last: Windows rejects additional command arguments after a URL.
const [mode, privateRoot, after, origin] = process.argv.slice(entry + 1);
app.setPath('userData', path.join(privateRoot, 'user-data'));
app.commandLine.appendSwitch('disable-background-networking');
if (mode === 'single-process') app.commandLine.appendSwitch('single-process');
app.on('window-all-closed', () => {});
const profile = { hardwareConcurrency: 3, deviceMemory: 4, maxTouchPoints: 7 };
const timer = setTimeout(() => app.exit(1), 20000);
app.whenReady().then(async () => {
  if (mode === 'single-process') {
    assert.throws(() => session.fromPartition('single-process-profile', { hardwareProfile: profile }), /single-process/);
    process.stdout.write(JSON.stringify({ status: 'passed', mode, runtimeVersions: process.versions }) + '\n');
    clearTimeout(timer); app.exit(0); return;
  }
  assert.ok(['register', 'start'].includes(mode));
  fs.mkdirSync(path.join(privateRoot, 'partition'), { recursive: true });
  const ses = session.fromPath(path.join(privateRoot, 'partition'), { hardwareProfile: profile });
  assert.deepEqual(ses.getHardwareProfile(), profile);
  let window;
  assert.equal(webContents.getAllWebContents().length, 0);
  if (mode === 'register') {
    window = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true } });
    await window.loadURL(origin + '/document');
    await window.webContents.executeJavaScript(`(async()=>{
      await navigator.serviceWorker.register('/sw.js?tenant=restart',{scope:'/'});
      await navigator.serviceWorker.ready;
    })()`);
  } else {
    await ses.serviceWorkers.startWorkerForScope(origin + '/');
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    assert.equal(webContents.getAllWebContents().length, 0);
  }
  const response = await fetch(origin + '/wait-worker-report?tenant=restart&after=' + after);
  assert.equal(response.status, 200);
  const workerReport = await response.json();
  assert.equal(workerReport.snapshot.hardwareConcurrency, profile.hardwareConcurrency);
  assert.equal(workerReport.snapshot.deviceMemory, profile.deviceMemory);
  assert.equal(workerReport.snapshot.hasMaxTouchPoints, false);
  assert.equal(workerReport.snapshot.maxTouchPoints, null);
  assert.equal(workerReport.snapshot.secureContext, true);
  await ses.serviceWorkers._stopAllWorkers();
  if (window) {
    const destroyed = once(window.webContents, 'destroyed', { signal: AbortSignal.timeout(5000) });
    window.destroy(); await destroyed;
  }
  assert.equal(webContents.getAllWebContents().length, 0);
  ses.flushStorageData();
  process.stdout.write(JSON.stringify({ status: 'passed', mode, runtimeVersions: process.versions,
    profile: ses.getHardwareProfile(), windows: BrowserWindow.getAllWindows().length,
    webContents: webContents.getAllWebContents().length, workerReport }) + '\n');
  clearTimeout(timer); app.exit(0);
}).catch(error => { process.stderr.write(String(error.stack || error) + '\n'); clearTimeout(timer); app.exit(1); });
