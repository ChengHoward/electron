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
ipcRenderer.send('c16-preload-started', { url: location.href, ...state });
