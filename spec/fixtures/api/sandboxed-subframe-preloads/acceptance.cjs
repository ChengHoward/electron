'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow, WebContentsView, webContents, session, ipcMain } = require('electron');

app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});

const REQUIRED_CASES = [
  'default-no-subframe-injection',
  'option-validation-before-window-creation',
  'native-readonly-configuration-getter',
  'same-origin-subframe-first-script',
  'oopif-subframe-first-script',
  'session-url-allow-and-exclude',
  'parallel-session-isolation',
  'ordinary-window-preload-not-expanded',
  'initial-blank-and-srcdoc-not-injected',
  'data-and-blob-navigation-clear-authorization',
  'opaque-http-document-not-injected',
  'navigation-refreshes-filtered-authorization',
  'unregister-affects-new-documents',
  'sandboxed-preload-and-page-node-boundary',
  'legacy-node-in-subframes-preserved',
  'renderer-restart-restores-explicit-opt-in'
];
const windows = new Set();
const sockets = new Set();
const events = [];
const cases = [];
const suffix = crypto.randomBytes(8).toString('hex');
let server, tlsServer, origin, otherOrigin, secureOrigin, serverClosed = false, requests = 0;
const fixtureCert = fs.readFileSync(path.join(__dirname, 'fixture-server.pem'));
const certificateFingerprint = new crypto.X509Certificate(fixtureCert).fingerprint256;
let stage = null;
const started = Date.now();
const reportPath = process.env.SANDBOXED_SUBFRAME_PRELOADS_REPORT ||
  path.join(app.getPath('userData'), 'sandboxed-subframe-preloads-report.json');

function snapshotSource() {
  return `({url:location.href,marker:globalThis.c16SessionPreload||null,windowPreload:globalThis.c16WindowPreload===true,` +
    `privateVisible:typeof globalThis.__c16PreloadPrivate!=='undefined',require:typeof require,process:typeof process,Buffer:typeof Buffer})`;
}
function childHTML() {
  return '<!doctype html><meta charset="utf-8"><script>' +
    'const first=' + snapshotSource() + ';parent.postMessage({c16:true,...first},"*");</script>';
}
function parentHTML(child, attributes = '') {
  return '<!doctype html><meta charset="utf-8"><script>window.__c16Reports=[];' +
    'addEventListener("message",e=>{if(e.data&&e.data.c16)window.__c16Reports.push(e.data)});</script>' +
    `<iframe id="frame" ${attributes} src="${child.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
}
function configuredOptions(ses, extra = {}) {
  return { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, sandboxedSubframePreloads: true, ...extra };
}
function newSession(label, registration = {}) {
  const ses = session.fromPartition(`c16-${suffix}-${label}`);
  ses.setCertificateVerifyProc((request, callback) => {
    let trusted = false;
    try {
      trusted = ['127.0.0.1', 'localhost'].includes(request.hostname) &&
        new crypto.X509Certificate(request.certificate.data).fingerprint256 === certificateFingerprint;
    } catch {}
    callback(trusted ? 0 : -3);
  });
  const id = registration.none ? null : ses.registerPreloadScript({ type: 'frame',
    filePath: path.join(__dirname, 'preload.cjs'),
    matches: ['http://127.0.0.1/*', 'http://localhost/*', 'https://127.0.0.1/*', 'https://localhost/*'], ...registration });
  return { ses, id };
}
function windowFor(ses, extra = {}) {
  const win = new BrowserWindow({ show: false, webPreferences: configuredOptions(ses, extra) });
  windows.add(win);
  win.once('closed', () => windows.delete(win));
  return win;
}
async function until(callback, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await callback();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('C16_TIMEOUT:' + message);
}
async function destroyWindow(win) {
  if (win.isDestroyed()) return;
  const wc = win.webContents;
  const destroyed = new Promise((resolve, reject) => {
    let timer;
    const finish = error => {
      clearTimeout(timer); wc.removeListener('destroyed', onDestroyed);
      error ? reject(error) : resolve();
    };
    const onDestroyed = () => finish();
    wc.once('destroyed', onDestroyed);
    timer = setTimeout(() => finish(new Error('C16_WEBCONTENTS_DESTROY_TIMEOUT')), 5000);
  });
  win.destroy();
  await destroyed;
}
async function withWindow(ses, extra, callback) {
  const win = windowFor(ses, extra);
  try { return await callback(win); } finally { await destroyWindow(win); }
}
async function navigateChild(win, child, attributes = '') {
  const target = origin + '/parent?child=' + encodeURIComponent(child) + '&attributes=' + encodeURIComponent(attributes);
  await win.loadURL(target);
  return nextReport(win);
}
async function nextReport(win, index = 0) {
  return until(async () => {
    const rows = await win.webContents.executeJavaScript('window.__c16Reports || []');
    return rows[index] || null;
  }, 'child-first-script-report');
}
function injected(row) {
  assert.equal(row.marker?.marker, 'c16-session-preload');
  assert.equal(row.marker.sandboxed, true);
  assert.equal(row.marker.fsDenied, true);
  assert.equal(row.marker.mainFrame, false);
  assert.equal(row.require, 'undefined'); assert.equal(row.process, 'undefined'); assert.equal(row.Buffer, 'undefined');
  assert.equal(row.privateVisible, false);
}
function absent(row) { assert.equal(row.marker, null); assert.equal(row.require, 'undefined'); }
async function runCase(name, callback) {
  stage = name;
  const before = Date.now();
  try { const detail = await callback(); cases.push({ name, ok: true, elapsedMs: Date.now() - before, detail: detail || null }); }
  catch (error) { cases.push({ name, ok: false, error: error.message, stack: error.stack }); throw error; }
}

async function main() {
  await app.whenReady();
  assert.equal(typeof BrowserWindow.prototype.constructor, 'function');
  ipcMain.on('c16-preload-started', onPreload);
  server = http.createServer((request, response) => {
    requests++;
    const url = new URL(request.url, origin || 'http://127.0.0.1');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(url.pathname === '/parent' ? parentHTML(url.searchParams.get('child') || 'about:blank', url.searchParams.get('attributes') || '') : childHTML());
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  otherOrigin = `http://localhost:${server.address().port}`;
  tlsServer = https.createServer({ key: fs.readFileSync(path.join(__dirname, 'fixture-server.key')), cert: fixtureCert }, (request, response) => {
    requests++; response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(childHTML());
  });
  tlsServer.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => tlsServer.listen(0, '127.0.0.1', resolve));
  secureOrigin = `https://127.0.0.1:${tlsServer.address().port}`;

  await runCase(REQUIRED_CASES[0], async () => {
    const { ses } = newSession('default');
    await withWindow(ses, { sandboxedSubframePreloads: false }, async win => {
      assert.equal(win.webContents.getSandboxedSubframePreloads(), false);
      absent(await navigateChild(win, origin + '/child'));
    });
  });
  await runCase(REQUIRED_CASES[1], async () => {
    const before = webContents.getAllWebContents().length;
    const good = configuredOptions(newSession('invalid', { none: true }).ses);
    const bad = [null, 1, 'true', [], {}, () => true].map(value => ({ ...good, sandboxedSubframePreloads: value }));
    bad.push({ ...good, sandbox: false }, { ...good, contextIsolation: false },
      { ...good, nodeIntegration: true }, { ...good, nodeIntegrationInWorker: true }, { ...good, nodeIntegrationInSubFrames: true });
    const missingSandbox = { ...good }; delete missingSandbox.sandbox; bad.push(missingSandbox);
    const missingIsolation = { ...good }; delete missingIsolation.contextIsolation; bad.push(missingIsolation);
    let getterCalls = 0;
    bad.push(Object.defineProperty({ ...good }, 'sandboxedSubframePreloads', { get() { getterCalls++; return true; } }));
    for (const options of bad) {
      assert.throws(() => new BrowserWindow({ show: false, webPreferences: options }), /sandboxedSubframePreloads|must be|requires/);
      assert.throws(() => new WebContentsView({ webPreferences: options }), /sandboxedSubframePreloads|must be|requires/);
      assert.throws(() => webContents.create(options), /sandboxedSubframePreloads|must be|requires/);
      assert.equal(webContents.getAllWebContents().length, before);
    }
    assert.equal(getterCalls, 0);
    const original = new Error('C16_TOP_LEVEL_PREFERENCES_GETTER');
    for (const create of [options => new BrowserWindow(options), options => new WebContentsView(options)]) {
      let reads = 0;
      const options = { get webPreferences() { reads++; throw original; } };
      assert.throws(() => create(options), error => error === original);
      assert.equal(reads, 1);
      assert.equal(webContents.getAllWebContents().length, before);
    }
    return { invalidOptionSets: bad.length, accessorNotInvoked: true };
  });
  await runCase(REQUIRED_CASES[2], async () => {
    await withWindow(newSession('getter').ses, {}, async win => {
      assert.equal(win.webContents.getSandboxedSubframePreloads(), true);
      assert.equal(typeof win.webContents.setSandboxedSubframePreloads, 'undefined');
      injected(await navigateChild(win, origin + '/getter-check'));
      assert.equal(win.webContents.getLastWebPreferences().nodeIntegrationInSubFrames, false);
    });
  });
  await runCase(REQUIRED_CASES[3], async () => withWindow(newSession('same').ses, {}, async win => {
    injected(await navigateChild(win, origin + '/child'));
    const secure = await navigateChild(win, secureOrigin + '/child'); injected(secure);
    assert.equal(new URL(secure.url).protocol, 'https:');
    return { schemesActuallyChecked: ['http:', 'https:'] };
  }));
  await runCase(REQUIRED_CASES[4], async () => withWindow(newSession('oopif').ses, {}, async win => {
    injected(await navigateChild(win, otherOrigin + '/child'));
    const frame = win.webContents.mainFrame.frames.find(frame => frame.url.startsWith(otherOrigin));
    assert(frame); assert.notEqual(frame.processId, win.webContents.mainFrame.processId);
    return { oopifConfirmed: true };
  }));
  await runCase(REQUIRED_CASES[5], async () => withWindow(newSession('filter', { excludeMatches: ['http://127.0.0.1/excluded*'] }).ses, {}, async win => {
    injected(await navigateChild(win, origin + '/permitted')); absent(await navigateChild(win, origin + '/excluded'));
  }));
  await runCase(REQUIRED_CASES[6], async () => {
    const a = newSession('parallel-a'), b = newSession('parallel-b', { none: true });
    await Promise.all([withWindow(a.ses, {}, async win => injected(await navigateChild(win, origin + '/same-url'))),
      withWindow(b.ses, {}, async win => absent(await navigateChild(win, origin + '/same-url')))]);
  });
  await runCase(REQUIRED_CASES[7], async () => withWindow(newSession('ordinary').ses,
    { preload: path.join(__dirname, 'window-preload.cjs') }, async win => {
      const row = await navigateChild(win, origin + '/child'); injected(row); assert.equal(row.windowPreload, false);
      assert.equal(await win.webContents.executeJavaScript('window.c16WindowPreload'), true);
    }));
  await runCase(REQUIRED_CASES[8], async () => withWindow(newSession('blank').ses, {}, async win => {
    await win.loadURL(origin + '/parent?child=about:blank');
    assert.equal(await win.webContents.executeJavaScript('document.querySelector("iframe").contentWindow.c16SessionPreload === undefined'), true);
    injected(await navigateChild(win, origin + '/before-blank'));
    await win.webContents.executeJavaScript('document.querySelector("iframe").src="about:blank"');
    await until(() => win.webContents.executeJavaScript('document.querySelector("iframe").contentWindow.location.href === "about:blank"'), 'blank-navigation');
    assert.equal(await win.webContents.executeJavaScript('document.querySelector("iframe").contentWindow.c16SessionPreload === undefined'), true);
    await win.webContents.executeJavaScript('document.querySelector("iframe").srcdoc = ' + JSON.stringify(childHTML()));
    absent(await nextReport(win, 1));
  }));
  await runCase(REQUIRED_CASES[9], async () => withWindow(newSession('data-blob').ses, {}, async win => {
    injected(await navigateChild(win, origin + '/child'));
    await win.webContents.executeJavaScript('document.querySelector("iframe").src=' + JSON.stringify('data:text/html,' + encodeURIComponent(childHTML())));
    absent(await nextReport(win, 1));
    await win.webContents.executeJavaScript('document.querySelector("iframe").src=URL.createObjectURL(new Blob([' + JSON.stringify(childHTML()) + '],{type:"text/html"}))');
    absent(await nextReport(win, 2));
  }));
  await runCase(REQUIRED_CASES[10], async () => withWindow(newSession('opaque').ses, {}, async win => absent(await navigateChild(win, origin + '/child', 'sandbox="allow-scripts"'))));
  await runCase(REQUIRED_CASES[11], async () => withWindow(newSession('refresh', { excludeMatches: ['http://localhost/excluded*'] }).ses, {}, async win => {
    const releasedOnce = url => until(async () => {
      const events = await win.webContents.executeJavaScript('c16ReleaseState.released()');
      const count = events.filter(eventURL => eventURL === url).length;
      assert.ok(count <= 1, 'C16_DUPLICATE_PRELOAD_EXIT:' + url);
      return count === 1 ? events : false;
    }, 'preload-exit:' + url);
    injected(await navigateChild(win, origin + '/child'));
    await win.webContents.executeJavaScript('document.querySelector("iframe").src=' + JSON.stringify(origin + '/same-origin-replacement'));
    injected(await nextReport(win, 1));
    let released = await releasedOnce(origin + '/child');
    assert.equal(released.includes(origin + '/same-origin-replacement'), false);
    await win.webContents.executeJavaScript('document.querySelector("iframe").src=' + JSON.stringify(otherOrigin + '/excluded'));
    absent(await nextReport(win, 2));
    released = await releasedOnce(origin + '/same-origin-replacement');
    await win.webContents.executeJavaScript('document.querySelector("iframe").src=' + JSON.stringify(otherOrigin + '/permitted'));
    injected(await nextReport(win, 3));
    return { sameOriginReleaseEvents: released, configuredExitAfterReplacement: true };
  }));
  await runCase(REQUIRED_CASES[12], async () => {
    const { ses, id } = newSession('unregister');
    await withWindow(ses, {}, async win => {
      injected(await navigateChild(win, origin + '/child'));
      ses.unregisterPreloadScript(id); assert.equal(ses.getPreloadScripts().length, 0);
      absent(await navigateChild(win, origin + '/new-document'));
    });
  });
  await runCase(REQUIRED_CASES[13], async () => withWindow(newSession('boundaries').ses, {}, async win => {
    const row = await navigateChild(win, otherOrigin + '/child'); injected(row);
    return { restrictedRequireFsDenied: row.marker.fsDenied, isolatedPrivateValueHidden: !row.privateVisible, pageNodeGlobalsAbsent: true };
  }));
  await runCase(REQUIRED_CASES[14], async () => withWindow(newSession('legacy').ses,
    { sandbox: false, sandboxedSubframePreloads: false, nodeIntegrationInSubFrames: true }, async win => {
      const row = await navigateChild(win, origin + '/child');
      assert.equal(row.marker?.marker, 'c16-session-preload'); assert.equal(row.marker.fsDenied, false);
      assert.equal(row.marker.sandboxed, false); assert.equal(win.webContents.getSandboxedSubframePreloads(), false);
    }));
  await runCase(REQUIRED_CASES[15], async () => withWindow(newSession('restart').ses, {}, async win => {
    injected(await navigateChild(win, origin + '/child'));
    const gone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { win.webContents.removeListener('render-process-gone', finish); reject(new Error('C16_CRASH_TIMEOUT')); }, 5000);
      const finish = () => { clearTimeout(timer); resolve(); }; win.webContents.once('render-process-gone', finish);
    });
    win.webContents.forcefullyCrashRenderer(); await gone;
    assert.equal(win.webContents.getSandboxedSubframePreloads(), true);
    injected(await navigateChild(win, origin + '/after-crash'));
  }));
}
function onPreload(event, detail) { events.push({ webContentsId: event.sender.id, frame: event.senderFrame?.url, detail }); }

(async () => {
  let error;
  try { await main(); } catch (failure) { error = failure; }
  finally {
    for (const win of [...windows]) { try { await destroyWindow(win); } catch (failure) { error ||= failure; } }
    ipcMain.removeListener('c16-preload-started', onPreload);
    for (const current of [server, tlsServer]) {
      if (current) await new Promise(resolve => { current.close(resolve); current.closeAllConnections(); });
    }
    serverClosed = Boolean(server && tlsServer && !server.listening && !tlsServer.listening);
    await until(() => sockets.size === 0, 'socket-cleanup').catch(failure => { error ||= failure; });
  }
  const cleanup = { windows: windows.size, webContents: webContents.getAllWebContents().length, sockets: sockets.size, serverClosed };
  if (cleanup.windows || cleanup.webContents || cleanup.sockets || !serverClosed) error ||= new Error('C16_CLEANUP_INCOMPLETE');
  const passed = !error && cases.length === REQUIRED_CASES.length && cases.every(row => row.ok === true);
  const report = { suite: 'sandboxed-subframe-preloads', status: passed ? 'passed' : 'failed', platform: process.platform,
    architecture: process.arch, runtimeVersions: process.versions, requiredCases: REQUIRED_CASES, cases, cleanup, requests,
    phase: stage, elapsedMs: Date.now() - started, preloadEvents: events,
    sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'), sandboxSecurityValidated: false, testRequestsLocalOnly: true,
    supportedScope: 'Committed non-opaque HTTP(S) subframes; isolated sandbox preload APIs, not OS sandbox security.',
    unsupportedDocumentScopes: ['initial-about-blank', 'srcdoc', 'data', 'blob', 'opaque-origin'],
    error: error ? { message: error.message, stack: error.stack } : undefined };
  fs.mkdirSync(path.dirname(reportPath), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify(report) + '\n'); app.exit(passed ? 0 : 1);
})();
