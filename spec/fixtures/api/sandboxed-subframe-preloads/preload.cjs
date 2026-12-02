'use strict';
const { contextBridge, ipcRenderer } = require('electron');
let fsDenied = false;
try { require('fs'); } catch { fsDenied = true; }
globalThis.__c16PreloadPrivate = 'isolated-only';
const state = Object.freeze({
  marker: 'c16-session-preload',
  sandboxed: process.sandboxed === true,
  fsDenied,
  mainFrame: process.isMainFrame === true
});
contextBridge.exposeInMainWorld('c16SessionPreload', state);
if (process.isMainFrame) {
  const released = [];
  globalThis.__c16ChildReleaseSink = url => released.push(String(url));
  contextBridge.exposeInMainWorld('c16ReleaseState', {
    released: () => [...released]
  });
} else {
  // The same-origin parent remains alive while this child navigates. Capture
  // its function and this URL now; do not inspect a cleared document at exit.
  const startupURL = String(location.href);
  let sink;
  try { sink = parent.__c16ChildReleaseSink; } catch {}
  if (typeof sink === 'function') process.on('exit', () => sink(startupURL));
}
ipcRenderer.send('c16-preload-started', { url: location.href, ...state });
