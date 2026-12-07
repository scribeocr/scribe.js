const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** @type {?((id: string) => void)} */
let menuActionHandler = null;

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
  onLoadFile: (callback) => ipcRenderer.on('load-file', (_event, data) => callback(data)),
  onFileMissing: (callback) => ipcRenderer.on('file-missing', (_event, data) => callback(data)),
  onNavigate: (callback) => ipcRenderer.on('viewer-navigate', (_event, data) => callback(data)),
  onHighlight: (callback) => ipcRenderer.on('viewer-highlight', (_event, data) => callback(data)),
  onMenuAction: (callback) => { menuActionHandler = callback; },
  // The shell runs a native menu's action here as a user gesture, since a file or folder picker opens only under one.
  runMenuAction: (id) => { if (menuActionHandler) menuActionHandler(id); },
  sendMenuState: (state) => ipcRenderer.send('menu-state', state),
  getPowerState: () => ipcRenderer.invoke('power-state'),
  onPowerChanged: (callback) => ipcRenderer.on('power-changed', (_event, data) => callback(data)),
  minimize: () => ipcRenderer.send('window-minimize'),
  toggleMaximize: () => ipcRenderer.send('window-maximize-toggle'),
  toggleFullScreen: () => ipcRenderer.send('window-fullscreen-toggle'),
  onMaximizedChange: (callback) => ipcRenderer.on('window-maximized', (_event, on) => callback(on)),
  onFullScreenChange: (callback) => ipcRenderer.on('window-fullscreen', (_event, on) => callback(on)),
  onRecentFiles: (callback) => ipcRenderer.on('recent-files', (_event, files) => callback(files)),
  openRecent: (index) => ipcRenderer.send('open-recent', index),
  clearRecent: () => ipcRenderer.send('clear-recent'),
  removeRecent: (index) => ipcRenderer.send('remove-recent', index),
  onAppCloseQuery: (callback) => ipcRenderer.on('app-close-query', () => callback()),
  appCloseAnswer: (proceed) => ipcRenderer.send('app-close-answer', !!proceed),
  onAppTeardown: (callback) => ipcRenderer.on('app-teardown', (_event, data) => callback(data)),
  appTeardownDone: () => ipcRenderer.send('app-teardown-done'),
});
