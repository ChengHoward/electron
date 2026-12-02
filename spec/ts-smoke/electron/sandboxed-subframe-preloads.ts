import { BrowserWindow, WebContentsView } from 'electron';
import type { WebPreferences } from 'electron';

const preferences: WebPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  sandboxedSubframePreloads: true
};
const window = new BrowserWindow({ webPreferences: preferences });
const enabled: boolean = window.webContents.getSandboxedSubframePreloads();
const view = new WebContentsView({ webPreferences: preferences });
view.webContents.getSandboxedSubframePreloads();
// @ts-expect-error Only a boolean is accepted.
const invalid: WebPreferences = { sandboxedSubframePreloads: 'true' };
// @ts-expect-error No mutable setter is exposed.
window.webContents.setSandboxedSubframePreloads(false);
export { enabled, invalid };
