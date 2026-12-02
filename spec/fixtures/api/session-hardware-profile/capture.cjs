'use strict';
module.exports = function captureHardware() {
  return {
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    hasMaxTouchPoints: 'maxTouchPoints' in navigator,
    maxTouchPoints: 'maxTouchPoints' in navigator ? navigator.maxTouchPoints : null,
    secureContext: isSecureContext,
    url: location.href
  };
};
