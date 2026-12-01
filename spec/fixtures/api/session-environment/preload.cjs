const { ipcRenderer } = require('electron');
const capture = require('./capture.cjs');
ipcRenderer.send('session-environment-preload', capture());
