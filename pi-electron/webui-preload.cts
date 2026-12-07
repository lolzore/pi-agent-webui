/* The WebUI's bridge to the Electron shell.
 *
 * Expose the split-pane's one-way postMessage channel (and a small state query)
 * under a namespaced object; web/shorts.js checks for it before falling back to
 * the browser iframe.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('piDesktop', {
  postMessage: (msg?: any) => ipcRenderer.send('piagent:webview', String(msg)),
  embedState: () => ipcRenderer.invoke('piagent:embed-state'),
  /* Editable right-clicks are rendered by the page's own menu component, with
   * the suggestions Electron's spellchecker found; the native GTK menu looked
   * nothing like the rest of the app. */
  onContextMenu: (cb?: any) => ipcRenderer.on('piagent:context-menu', (_e?: any, data?: any) => cb(data)),
  contextAction: (action?: any, value?: any) => ipcRenderer.send('piagent:context-action', String(action), value == null ? '' : String(value)),
});
