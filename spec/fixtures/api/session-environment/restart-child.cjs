const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const scriptIndex = process.argv.findIndex((argument) => path.resolve(argument) === __filename);
assert.ok(scriptIndex >= 1, 'child fixture entry is present in argv');
const [mode, origin, privateRoot, after = '0'] = process.argv.slice(scriptIndex + 1);
app.setPath('userData', path.join(privateRoot, 'user-data'));
app.commandLine.appendSwitch('disable-background-networking');
if (mode === 'single-process') app.commandLine.appendSwitch('single-process');
const environment = {
  locale: 'en-US',
  languages: ['en-US', 'en'],
  timezoneId: 'America/New_York'
};
app.on('window-all-closed', () => {});
app
  .whenReady()
  .then(async () => {
    if (mode === 'single-process') {
      assert.throws(() => session.fromPartition('rejected', { environment }), /single-process/);
      process.stdout.write(JSON.stringify({ status: 'passed', mode, electron: process.versions.electron }) + '\n');
      app.quit();
      return;
    }
    const partition = path.join(privateRoot, 'partition');
    fs.mkdirSync(partition, { recursive: true });
    const ses = session.fromPath(partition, { environment });
    assert.deepEqual(ses.getEnvironment(), environment);
    let window;
    if (mode === 'register') {
      window = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true } });
      await window.loadURL(origin + '/?tenant=restart');
      await window.webContents.executeJavaScript(`(async () => {
      await navigator.serviceWorker.register('/sw.js?tenant=restart', { scope: '/' });
      await navigator.serviceWorker.ready;
    })()`);
    } else {
      assert.equal(mode, 'start');
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      await ses.serviceWorkers.startWorkerForScope(origin + '/');
    }
    const response = await fetch(origin + '/wait-worker-report?tenant=restart&after=' + after);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.snapshot.timezoneId, environment.timezoneId);
    assert.deepEqual(report.snapshot.languages, environment.languages);
    await ses.serviceWorkers._stopAllWorkers();
    if (window) window.destroy();
    ses.flushStorageData();
    process.stdout.write(
      JSON.stringify({
        status: 'passed',
        mode,
        electron: process.versions.electron,
        environment: ses.getEnvironment(),
        windows: BrowserWindow.getAllWindows().length
      }) + '\n'
    );
    app.quit();
  })
  .catch((error) => {
    process.stderr.write(error.stack + '\n');
    app.exit(1);
  });
