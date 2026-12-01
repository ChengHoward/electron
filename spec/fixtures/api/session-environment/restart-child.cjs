const { app, BrowserWindow, session, webContents } = require('electron');
const { once } = require('node:events');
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
      assert.equal(webContents.getAllWebContents().length, 0);
      await ses.serviceWorkers.startWorkerForScope(origin + '/');
      assert.equal(BrowserWindow.getAllWindows().length, 0);
      assert.equal(webContents.getAllWebContents().length, 0);
    }
    const response = await fetch(origin + '/wait-worker-report?tenant=restart&after=' + after);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.snapshot.locale, environment.locale);
    assert.equal(report.snapshot.numberLocale, environment.locale);
    assert.equal(report.snapshot.timezoneId, environment.timezoneId);
    assert.equal(report.snapshot.language, environment.languages[0]);
    assert.deepEqual(report.snapshot.languages, environment.languages);
    assert.deepEqual([report.snapshot.winterOffset, report.snapshot.summerOffset], [300, 240]);
    assert.equal(report.snapshot.number, '1,234.5');
    assert.match(report.headers['accept-language'], /^en-US,en;q=/);
    await ses.serviceWorkers._stopAllWorkers();
    if (window) {
      const destroyed = once(window.webContents, 'destroyed', { signal: AbortSignal.timeout(5000) });
      window.destroy();
      await destroyed;
    }
    assert.equal(webContents.getAllWebContents().length, 0);
    ses.flushStorageData();
    process.stdout.write(
      JSON.stringify({
        status: 'passed',
        mode,
        electron: process.versions.electron,
        environment: ses.getEnvironment(),
        windows: BrowserWindow.getAllWindows().length,
        webContents: webContents.getAllWebContents().length,
        workerReport: report
      }) + '\n'
    );
    app.quit();
  })
  .catch((error) => {
    process.stderr.write(error.stack + '\n');
    app.exit(1);
  });
