'use strict';
const { ipcRenderer } = require('electron');
ipcRenderer.send('session-hardware-preload', {
  hardwareConcurrency: navigator.hardwareConcurrency,
  deviceMemory: navigator.deviceMemory,
  hasMaxTouchPoints: 'maxTouchPoints' in navigator,
  maxTouchPoints: navigator.maxTouchPoints,
  secureContext: isSecureContext,
  url: location.href
});
