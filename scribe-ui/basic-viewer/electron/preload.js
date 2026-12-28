const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** @type {?((id: string) => void)} */
let menuActionHandler = null;

// Electron can finish loading the HTML even when a viewer module fails to import.
// Answer both close messages from preload so an empty window can still close.
/** @type {?(() => Promise<boolean>)} */
let confirmClose = null;
/** @type {?((data: {resume: boolean}) => Promise<void>)} */
let teardown = null;
ipcRenderer.on('app-close-query', async () => {
  let proceed = true;
  try {
    if (confirmClose) proceed = await confirmClose();
  } catch { /* Never block window close on error. */ }
  ipcRenderer.send('app-close-answer', !!proceed);
});
ipcRenderer.on('app-teardown', async (_event, data) => {
  try {
    await teardown?.(data);
  } catch { /* Best effort. */ }
  ipcRenderer.send('app-teardown-done');
});

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  isPackaged: process.argv.includes('--scribe-packaged'),
  launchedWithFile: process.argv.includes('--scribe-launch-file'),
  // Set for a window opened by New Window, which starts empty rather than resuming the last folder and tabs.
  freshWindow: process.argv.includes('--scribe-fresh-window'),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  getFolderPath: (id) => ipcRenderer.invoke('folder-path', id),
  revealFolder: (id) => ipcRenderer.send('reveal-folder', id),
  revealFile: (id, relPath) => ipcRenderer.send('reveal-file', id, relPath),
  focusFolderWindow: (id) => ipcRenderer.send('focus-folder-window', id),
  folderPickBegin: () => ipcRenderer.send('folder-pick-begin'),
  folderPickCancel: () => ipcRenderer.send('folder-pick-cancel'),
  bindFolder: (folder) => ipcRenderer.invoke('folder-bind', folder),
  rebindFolder: (fromId, toId) => ipcRenderer.invoke('folder-rebind', fromId, toId),
  // Reads go through `/_saved-work/<id>/<name>` on the app's origin.
  savedWork: {
    opened: (id, name) => ipcRenderer.invoke('saved-work-opened', id, name),
    write: (id, name, bytes) => ipcRenderer.invoke('saved-work-write', id, name, bytes),
    delete: (id, name) => ipcRenderer.invoke('saved-work-delete', id, name),
    list: (id) => ipcRenderer.invoke('saved-work-list', id),
    dirs: () => ipcRenderer.invoke('saved-work-dirs'),
    remove: (id) => ipcRenderer.invoke('saved-work-remove', id),
  },
  newWindow: () => ipcRenderer.send('new-window'),
  onWindowFocused: (callback) => ipcRenderer.on('window-focused', (_event, on) => callback(on)),
  onFoldersOpenElsewhere: (callback) => ipcRenderer.on('folders-open-elsewhere', (_event, ids) => callback(ids)),
  openFileDialog: () => ipcRenderer.send('open-file-dialog'),
  onOpenOffer: (callback) => ipcRenderer.on('open-offer', (_event, offer) => callback(offer)),
  openWant: (batch, want, shown) => ipcRenderer.send('open-want', batch, want, shown),
  onLoadFiles: (callback) => ipcRenderer.on('load-files', (_event, data) => callback(data)),
  openResult: (batch, opened, failed) => ipcRenderer.send('open-result', batch, opened, failed),
  onFileRefused: (callback) => ipcRenderer.on('file-refused', (_event, data) => callback(data)),
  onNavigate: (callback) => ipcRenderer.on('viewer-navigate', (_event, data) => callback(data)),
  onHighlight: (callback) => ipcRenderer.on('viewer-highlight', (_event, data) => callback(data)),
  onMenuAction: (callback) => { menuActionHandler = callback; },
  // The shell runs a native menu's action here as a user gesture, since a file or folder picker opens only under one.
  runMenuAction: (id) => { if (menuActionHandler) menuActionHandler(id); },
  sendMenuState: (state) => ipcRenderer.send('menu-state', state),
  holdAwake: (on) => ipcRenderer.send('hold-awake', !!on),
  minimize: () => ipcRenderer.send('window-minimize'),
  toggleMaximize: () => ipcRenderer.send('window-maximize-toggle'),
  toggleFullScreen: () => ipcRenderer.send('window-fullscreen-toggle'),
  onMaximizedChange: (callback) => ipcRenderer.on('window-maximized', (_event, on) => callback(on)),
  onFullScreenChange: (callback) => ipcRenderer.on('window-fullscreen', (_event, on) => callback(on)),
  onRecentFiles: (callback) => ipcRenderer.on('recent-files', (_event, files) => callback(files)),
  openRecent: (index) => ipcRenderer.send('open-recent', index),
  clearRecent: () => ipcRenderer.send('clear-recent'),
  removeRecent: (index) => ipcRenderer.send('remove-recent', index),
  onAppCloseQuery: (callback) => { confirmClose = callback; },
  onAppTeardown: (callback) => { teardown = callback; },
});
