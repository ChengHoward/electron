// Run with the newly built Electron 46 executable, never with a 45 binary.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { app, BrowserWindow, Menu } = electron;

const results = [];
const reportPath = process.env.CLOUDBYPASS_EDITION_REPORT ||
  path.join(os.tmpdir(), 'electron-46-cloudbypass-edition.json');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'cloudbypass-edition-')));
app.on('window-all-closed', () => {});

async function check(name, body) {
  try {
    await body();
    results.push({ name, passed: true });
    console.log('PASS', name);
  } catch (error) {
    results.push({ name, passed: false, error: error.stack || String(error) });
    console.error('FAIL', name, error.message);
  }
}

async function main() {
  // Reject the old runtime before app readiness, so this cannot count as 46 evidence.
  assert.equal(process.versions.electron.split('.')[0], '46', 'A newly built Electron 46 runtime is required');
  await app.whenReady();
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await win.loadURL('data:text/html,<title>foundation edition</title><button id="test">Test</button>');
    const wc = win.webContents;
    await check('runtime Chromium matches this source DEPS', () => {
      const deps = fs.readFileSync(path.join(__dirname, '../DEPS'), 'utf8');
      const match = deps.match(/['"]chromium_version['"]\s*:\s*['"]([^'"]+)['"]/);
      assert.ok(match, 'Source DEPS must expose chromium_version');
      assert.equal(process.versions.chrome, match[1]);
    });
    await check('foundation DOM, input, files and Agent methods are exported', () => {
      for (const method of ['querySelectorDeep', 'querySelectorAcrossDocuments', 'getNodeBoxModel',
        'dispatchMouseEvent', 'dispatchKeyEvent', 'setFileInputFiles', 'setJsDialogHandler',
        'loadURLWithResponse', 'findAgentElements', 'getAgentSnapshot']) {
        assert.equal(typeof wc[method], 'function', method);
      }
    });
    await check('NativePanel is not exported', () => {
      assert.equal(Object.hasOwn(electron, 'NativePanel'), false);
      assert.equal(electron.NativePanel, undefined);
    });
    await check('desktop page info and certificate endpoints are absent', () => {
      for (const method of ['showPageInfoDialog', '_getPageInfo', '_showCertificateViewer',
        '_closeCertificateViewer', '_getCertificateViewerState']) {
        assert.equal(wc[method], undefined, method);
      }
    });
    await check('desktop virtual cursor and focus/rendering options are absent', () => {
      for (const method of ['setVirtualCursorEnabled', 'setVirtualCursorImage', 'setVirtualCursorFrameRate',
        '_getVirtualCursorState', 'setAutomationOptions', 'resetAutomationOptions',
        '_setAutomationOptions', '_resetAutomationOptions', '_getAutomationState', '_beginAutomationReset']) {
        assert.equal(wc[method], undefined, method);
      }
    });
    await check('desktop menu refresh API is absent', () => {
      assert.equal(new Menu().refresh, undefined);
    });
  } finally {
    win.destroy();
  }
}

main().catch((error) => {
  results.push({ name: 'suite infrastructure or wrong runtime', passed: false, error: error.stack || String(error) });
}).finally(() => {
  const report = {
    edition: 'cloudbypass', platform: process.platform, arch: process.arch,
    versions: process.versions, executable: process.execPath,
    executableSha256: crypto.createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex'),
    passed: results.filter((item) => item.passed).length,
    failed: results.filter((item) => !item.passed).length,
    note: 'Edition/export boundary only; foundation behavior and package installation require separate suites.',
    results
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log('Report:', reportPath);
  app.exit(report.failed ? 1 : 0);
});
