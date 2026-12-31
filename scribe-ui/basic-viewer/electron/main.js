const {
  app, BrowserWindow, ipcMain, powerMonitor, powerSaveBlocker, nativeTheme, Menu, shell, protocol, net, screen, session, dialog,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const { pathToFileURL } = require('url');

// Module workers must be same-origin under COEP, and file:// origins are opaque, so every worker dies at spawn.
// Serving the bundle over a registered scheme gives the app a real origin, which is what makes crossOriginIsolated PDF sharing possible.
const APP_SCHEME = 'app';
// Both dev (repo checkout) and the packaged staging tree keep main.js at scribe-ui/basic-viewer/electron/, three levels below the bundle root.
const APP_ROOT = path.join(__dirname, '..', '..', '..');
// Electron defaults userData to package.json's productName, so pinning it keeps a product-name change from moving the profile directory.
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(app.getPath('appData'), '21 Viewer'));
protocol.registerSchemesAsPrivileged([{
  scheme: APP_SCHEME,
  privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
  },
}]);

/** @typedef {import('../pdf-viewer.js').MenuState} MenuState */
/**
 * One open window and what the shell tracks about it.
 * @typedef {{win: import('electron').BrowserWindow, shuttingDown: boolean, rendererReady: boolean, closeQuery: boolean,
 *   menuState: ?MenuState, folderId: ?string, finish: ?(() => void), beginTeardown: ?(() => void), holdAwake: boolean,
 *   openDialog: boolean, heldFiles: Array<{file: string, page: ?number}>}} WindowState
 *   `holdAwake` is true while the window is running user-initiated text recognition.
 *   `openDialog` is true while the window's Open dialog is up.
 *   `heldFiles` are files to offer once the page has loaded.
 */
/** @type {Map<number, WindowState>} */
const windows = new Map();
/** @type {?number} */
let lastFocusedId = null;
let quitting = false;
/**
 * Whether a window is wanted once the ones tearing down have closed.
 * Opening it sooner would race the closing window's teardown, which still holds its folder's lock and has yet to write the resume record.
 * @type {boolean}
 */
let reopenPending = false;
/** @type {?string} */
let pendingMenuAction = null;
// The launch arguments reach the first window only, so a window reopened later does not reload the launch file.
let launchArgs = parseArgs(process.argv);
// macOS delivers file opens (double-click, "Open With", drag onto the Dock icon) as events rather than argv, and they can arrive before a renderer has its listeners.
/** @type {?string} */
let pendingOpenFile = null;

const liveWindows = () => [...windows.values()].filter((s) => !s.shuttingDown);
/**
 * The window a command or file goes to.
 * @returns {?WindowState}
 */
function targetWindow() {
  const focused = BrowserWindow.getFocusedWindow();
  const byFocus = focused ? windows.get(focused.id) : null;
  if (byFocus && !byFocus.shuttingDown) return byFocus;
  const last = lastFocusedId !== null ? windows.get(lastFocusedId) : null;
  if (last && !last.shuttingDown) return last;
  return liveWindows()[0] ?? null;
}
/** @param {import('electron').WebContents} webContents */
const stateOf = (webContents) => {
  const win = BrowserWindow.fromWebContents(webContents);
  return win ? windows.get(win.id) ?? null : null;
};
/** @typedef {{'recent-files': Array<{label: string, dir: string}>}} BroadcastPayloads */
/**
 * @template {keyof BroadcastPayloads} K
 * @param {K} channel
 * @param {BroadcastPayloads[K]} payload
 */
const broadcast = (channel, payload) => {
  for (const s of windows.values()) if (!s.win.isDestroyed()) s.win.webContents.send(channel, payload);
};
function pushFoldersOpenElsewhere() {
  const open = [...windows.values()].filter((s) => !s.win.isDestroyed());
  for (const s of open) s.win.webContents.send('folders-open-elsewhere', open.filter((o) => o !== s && o.folderId).map((o) => o.folderId));
}

// The Linux window is transparent so the renderer can round its corners the way GNOME rounds every window.
if (process.platform === 'linux') app.commandLine.appendSwitch('enable-transparent-visuals');

// The bounds and maximize flag of the window last moved, resized or closed, and the recent-files list, survive relaunches here.
const shellStatePath = path.join(app.getPath('userData'), 'shell-state.json');
let shellState = {
  bounds: null,
  isMaximized: false,
  recentFiles: [],
  /** @type {Object<string, string>} Each root folder's real path, by the folder's registry id. */
  folderPaths: {},
};
try {
  shellState = { ...shellState, ...JSON.parse(fs.readFileSync(shellStatePath, 'utf8')) };
} catch { /* First run, or an unreadable state file: start from the defaults. */ }
function saveShellState() {
  try { fs.writeFileSync(shellStatePath, JSON.stringify(shellState)); } catch { /* A failed save only loses state memory. */ }
}

// The values of the app's --scribe-surface/--scribe-ink tokens, so the Windows caption buttons sit on the bar seamlessly.
// Electron takes literals here, so a token change must be mirrored.
const overlayColors = (dark) => (dark
  ? { color: '#1c2028', symbolColor: '#e8ebf2' }
  : { color: '#ffffff', symbolColor: '#1f2530' });

/** @param {NodeJS.ErrnoException} err */
const isGone = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';
/** @param {string} file */
const fileKey = (file) => (process.platform === 'win32' ? file.toLowerCase() : file);
/** @param {string} dir */
const tildeDir = (dir) => {
  const home = app.getPath('home');
  return dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
};

/** @param {string[]} files */
function setRecentFiles(files) {
  shellState.recentFiles = files;
  saveShellState();
  app.clearRecentDocuments();
  for (const f of [...files].reverse()) app.addRecentDocument(f);
}

async function pushRecentFiles() {
  const present = [];
  for (const f of shellState.recentFiles) {
    try {
      await fs.promises.access(f);
      present.push(f);
    } catch (err) {
      if (!isGone(err)) present.push(f);
    }
  }
  if (present.length !== shellState.recentFiles.length) setRecentFiles(present);
  broadcast('recent-files', present.map((f) => ({ label: path.basename(f), dir: tildeDir(path.dirname(f)) })));
  if (process.platform !== 'darwin') return;
  const front = targetWindow();
  if (front?.menuState) applyMenuState(front.menuState);
  else setAppMenu(closeTabShown, recentFolderRowsShown);
}

function recordRecentFile(file) {
  shellState.recentFiles = [file, ...shellState.recentFiles.filter((f) => fileKey(f) !== fileKey(file))].slice(0, 10);
  saveShellState();
  app.addRecentDocument(file);
  pushRecentFiles();
}

/**
 * Parse --key=value arguments from an argv array.
 * A bare positional .pdf/.scribe path is a file to open (what a double-clicked file association passes on Windows and Linux).
 * @param {string[]} argv
 * @returns {Object<string, string>}
 */
function parseArgs(argv) {
  const args = {};
  for (const arg of argv.slice(1)) {
    const match = arg.match(/^--(\w+)=(.+)$/);
    if (match) args[match[1]] = match[2];
    else if (!args.file && /\.(pdf|scribe)$/i.test(arg) && fs.existsSync(arg)) args.file = arg;
  }
  return args;
}

/**
 * @param {object} [options]
 * @param {boolean} [options.fresh] - Start empty instead of resuming the last folder and tabs.
 */
function createWindow({ fresh = false } = {}) {
  reopenPending = false;
  // A remembered position must still be mostly on some connected display, or the window comes back stranded off-screen.
  let restoredBounds = shellState.bounds;
  if (restoredBounds) {
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return restoredBounds.x < a.x + a.width - 40 && restoredBounds.x + restoredBounds.width > a.x + 40
        && restoredBounds.y >= a.y - 20 && restoredBounds.y < a.y + a.height - 40;
    });
    if (!visible) restoredBounds = null;
  }
  const front = targetWindow()?.win;
  const cascade = front && !front.isDestroyed() ? front.getNormalBounds() : null;
  const bounds = cascade ? {
    x: cascade.x + 28, y: cascade.y + 28, width: cascade.width, height: cascade.height,
  } : restoredBounds;
  const { workArea } = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();
  // Wide enough for the whole toolbar with a folder open and the rotate pair shed.
  // Windows counts its 138px caption-button overlay, Linux the shell's 1px borders.
  const minWidth = process.platform === 'darwin' ? 788 : process.platform === 'win32' ? 878 : 850;
  const width = Math.min(Math.max(minWidth, bounds ? bounds.width : 1300), Math.max(minWidth, workArea.width));
  const height = Math.min(bounds ? bounds.height : Math.min(1100, workArea.height - 40), workArea.height);
  const win = new BrowserWindow({
    width,
    height,
    ...(bounds ? {
      x: Math.min(Math.max(bounds.x, workArea.x), workArea.x + Math.max(0, workArea.width - width)),
      y: Math.min(Math.max(bounds.y, workArea.y), workArea.y + workArea.height - height),
    } : {}),
    minWidth,
    minHeight: 440,
    // macOS: decorated window with the native traffic lights overlaying the toolbar.
    // Windows: hidden title bar with the native caption buttons, which is what keeps the Snap Layouts flyout.
    // Linux: frameless, with the caption trio the renderer supplies.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' }
      : process.platform === 'win32' ? {
        titleBarStyle: 'hidden',
        titleBarOverlay: { height: 40, ...overlayColors(nativeTheme.shouldUseDarkColors) },
      } : {
        frame: false,
        transparent: true,
        // The renderer draws the corners, since native rounding does not reach every desktop.
        // Leaving it on would clip those corners where it does engage.
        roundedCorners: false,
      }),
    title: '21 Viewer',
    // Match the app's canvas token so the first paint does not flash a mismatched color.
    // Linux stays fully transparent, since any opaque fill would square off the renderer's rounded corners.
    backgroundColor: process.platform === 'linux' ? '#00000000'
      : nativeTheme.shouldUseDarkColors ? '#12151b' : '#f4f6fa',
    // Windows and Linux take the window icon from here.
    // macOS ignores it and uses the icon from the app bundle instead.
    // Linux gets the full-bleed square its launcher icons use.
    // Windows keeps the rounded tile that matches the executable's ICO.
    icon: path.join(__dirname, process.platform === 'linux' ? '../icons/icon-512-linux.png' : '../icons/icon-512.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      // The renderer parses untrusted documents, so the OS sandbox stays on.
      // The preload only uses ipcRenderer and contextBridge, which sandboxed preloads keep.
      sandbox: true,
      // Lets the preload tell the renderer whether it runs from a packaged app, which carries its own OCR language data.
      additionalArguments: [
        ...(app.isPackaged ? ['--scribe-packaged'] : []),
        ...(pendingOpenFile || launchArgs.file ? ['--scribe-launch-file'] : []),
        ...(fresh ? ['--scribe-fresh-window'] : []),
      ],
    },
  });
  /** @type {WindowState} */
  const state = {
    win, shuttingDown: false, rendererReady: false, closeQuery: false, menuState: null, folderId: null, finish: null, beginTeardown: null, holdAwake: false, openDialog: false, heldFiles: [],
  };
  windows.set(win.id, state);
  if (shellState.isMaximized && !cascade) win.maximize();
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });

  let saveTimer = null;
  const noteBounds = () => {
    if (win.isDestroyed()) return;
    shellState.bounds = win.getNormalBounds();
    shellState.isMaximized = win.isMaximized();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveShellState, 500);
  };
  win.on('resize', noteBounds);
  win.on('move', noteBounds);
  // The Linux caption trio swaps its maximize glyph for a restore glyph while maximized, and the rounded corners square off.
  win.on('maximize', () => { noteBounds(); win.webContents.send('window-maximized', true); });
  win.on('unmaximize', () => { noteBounds(); win.webContents.send('window-maximized', false); });
  win.on('enter-full-screen', () => win.webContents.send('window-fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('window-fullscreen', false));
  state.beginTeardown = () => {
    if (state.shuttingDown || win.isDestroyed()) return;
    // The renderer flushes dirty library sidecars while their documents are still alive, then winds down its worker pools.
    // Hiding first keeps the close feeling instant.
    // The failsafe destroys the window regardless, so a stuck renderer cannot turn the close into a hang.
    state.shuttingDown = true;
    syncSleepBlocker();
    win.hide();
    // A relaunch resumes a single window, the last one standing or, at a quit, the one focused last.
    const resume = quitting ? win.id === lastFocusedId : liveWindows().length === 0;
    win.webContents.send('app-teardown', { resume });
    let failsafe = null;
    state.finish = () => {
      if (failsafe) clearTimeout(failsafe);
      state.finish = null;
      if (!win.isDestroyed()) win.destroy();
    };
    failsafe = setTimeout(state.finish, 3000);
  };
  let preloadFailed = false;
  win.on('close', (event) => {
    clearTimeout(saveTimer);
    shellState.bounds = win.getNormalBounds();
    shellState.isMaximized = win.isMaximized();
    saveShellState();
    // Without the preload bridge there is no one to answer a close query.
    if (preloadFailed) return;
    event.preventDefault();
    // A quit re-closes the window while teardown is already under way, or while the renderer is still being asked.
    // Restarting the pass would re-send the IPC and re-arm the failsafe, so let the scheduled destroy finish the job.
    if (state.shuttingDown || state.closeQuery) return;
    if (!state.rendererReady) {
      state.beginTeardown?.();
      return;
    }
    state.closeQuery = true;
    win.webContents.send('app-close-query');
  });

  // A remote page navigated into this window would inherit the preload bridge.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${APP_SCHEME}://`)) return;
    event.preventDefault();
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
  });

  // Native cut/copy/paste menu in editable fields, and Copy on selected text elsewhere, neither of which Electron provides on its own.
  // The app draws its own menus everywhere else (bookmarks, comments, layout boxes), and a right-click it handles never arrives here.
  win.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) {
      if (params.selectionText.trim()) Menu.buildFromTemplate([{ role: 'copy' }]).popup();
      return;
    }
    Menu.buildFromTemplate([
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
      { type: 'separator' }, { role: 'selectAll' },
    ]).popup();
  });

  win.webContents.on('did-navigate', () => {
    preloadFailed = false;
    state.rendererReady = false;
  });
  win.webContents.on('preload-error', (_event, file, error) => {
    preloadFailed = true;
    console.error(`Failed to load ${file}`, error);
  });
  // Make startup errors visible in the terminal running npm start.
  win.webContents.on('console-message', (details) => {
    if (app.isPackaged || state.rendererReady || details.level !== 'error') return;
    const { sourceId, lineNumber, message } = details;
    console.error(sourceId ? `${sourceId}:${lineNumber} ${message}` : message);
  });
  win.webContents.on('render-process-gone', () => {
    state.rendererReady = false;
    dropBatchesOf(state);
    if (state.closeQuery && !win.isDestroyed()) win.destroy();
  });
  win.webContents.on('did-finish-load', () => {
    dropBatchesOf(state);
    state.rendererReady = true;
    pushRecentFiles();
    // A focus change that arrived before the renderer listened was lost, so the window's role is restated here.
    win.webContents.send('window-focused', win.isFocused());
    pushFoldersOpenElsewhere();
    if (pendingOpenFile) {
      sendArgsToRenderer({ file: pendingOpenFile }, state);
      pendingOpenFile = null;
    } else {
      sendArgsToRenderer(launchArgs, state);
    }
    launchArgs = {};
    if (state.heldFiles.length) offerFiles(state, state.heldFiles.splice(0));
    if (pendingMenuAction) {
      if (pendingMenuAction === 'open') showOpenDialogFor(state);
      else runMenuAction(win, pendingMenuAction);
      pendingMenuAction = null;
    }
  });

  win.loadURL(`${APP_SCHEME}://bundle/scribe-ui/basic-viewer/electron/electron.html`);

  win.on('closed', () => {
    windows.delete(win.id);
    dropBatchesOf(state);
    syncSleepBlocker();
    pushFoldersOpenElsewhere();
    if (quitting || process.platform !== 'darwin' || windows.size) return;
    // No renderer is left to push menu state, so the menu resets here.
    setAppMenu(false, []);
    if (reopenPending || pendingOpenFile || pendingMenuAction) createWindow();
  });
}

/** @param {string} filePath */
function openFilePath(filePath) {
  const target = targetWindow();
  if (target?.rendererReady) {
    sendArgsToRenderer({ file: filePath }, target);
    return;
  }
  pendingOpenFile = filePath;
  // Before the app is ready, the first window delivers the held file.
  if (app.isReady() && !windows.size && !quitting) createWindow();
  else if (windows.size && !liveWindows().length) reopenPending = true;
}
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  openFilePath(filePath);
});

/**
 * @param {{file?: string, page?: string, action?: string, highlights?: string}} args
 * @param {?WindowState} [target]
 */
function sendArgsToRenderer(args, target = targetWindow()) {
  if (!target) return;
  const { win } = target;

  const action = args.action || 'load';

  if (action === 'navigate') {
    win.webContents.send('viewer-navigate', {
      page: parseInt(args.page || '0', 10),
    });
    return;
  }

  if (action === 'highlight') {
    let highlights = [];
    try {
      highlights = JSON.parse(args.highlights || '[]');
    } catch (e) {
      // ignore parse errors
    }
    win.webContents.send('viewer-highlight', { highlights });
    return;
  }

  // Default: load file
  if (!args.file) return;
  // Send null instead of 0 when no page is specified so the renderer keeps an already-open tab on its current page.
  const page = args.page === undefined ? NaN : Number(args.page);
  offerFiles(target, [{ file: path.resolve(args.file), page: Number.isInteger(page) ? page : null }]);
}

// Mirrors SUPPORTED_OPEN_EXT in pdf-viewer.js, which this CommonJS file cannot import and which ships apart from it in the packaged app.
const OPEN_EXTENSIONS = new Set(['pdf', 'png', 'jpg', 'jpeg', 'webp', 'hocr', 'xml', 'html', 'htm', 'stext', 'gz', 'json', 'scribe']);
// fs.promises.readFile refuses a larger file.
const MAX_OPEN_BYTES = 2 ** 31 - 1;
/** @param {string} file */
const isDocPath = (file) => /\.(pdf|scribe)$/i.test(file);

/**
 * Files offered to a window's page and not yet reported on, by batch number.
 * The renderer replies with these IDs so no IPC channel reads a filesystem path supplied by the renderer.
 * @type {Map<number, {state: WindowState, stage: 'offered'|'loading', files: Map<number, {file: string, name: string, size: number, page: ?number}>}>}
 */
const openBatches = new Map();
let nextBatch = 0;
let nextFileId = 0;
/** @param {WindowState} state */
function dropBatchesOf(state) {
  for (const [batch, b] of openBatches) if (b.state === state) openBatches.delete(batch);
}
/**
 * Whether `ids` names files of `batch`, each once at most.
 * @param {{files: Map<number, unknown>}} batch
 * @param {unknown} ids
 * @returns {ids is number[]}
 */
const idsOf = (batch, ids) => Array.isArray(ids) && ids.every((id) => Number.isInteger(id) && batch.files.has(id)) && new Set(ids).size === ids.length;

/**
 * Tell a window's page that a file was not opened.
 * Removes the file from Recent when `reason` is `'missing'`.
 * @param {WindowState} state
 * @param {string} file
 * @param {'missing'|'not-a-file'|'too-large'|'unsupported'|'unreadable'} reason
 */
function refuseFile(state, file, reason) {
  let listed = false;
  if (reason === 'missing') {
    const kept = shellState.recentFiles.filter((f) => fileKey(f) !== fileKey(file));
    listed = kept.length !== shellState.recentFiles.length;
    if (listed) {
      setRecentFiles(kept);
      pushRecentFiles();
    }
  }
  if (!state.win.isDestroyed()) state.win.webContents.send('file-refused', { name: path.basename(file), reason, listed });
}

/**
 * Validate and offer files to a window's page.
 * @param {WindowState} state
 * @param {Array<{file: string, page: ?number}>} entries - Absolute paths chosen by the main process.
 */
async function offerFiles(state, entries) {
  if (state.win.isDestroyed() || state.shuttingDown) return;
  if (!state.rendererReady) {
    state.heldFiles.push(...entries);
    return;
  }
  const files = new Map();
  for (const { file, page } of entries) {
    if (!OPEN_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase())) {
      refuseFile(state, file, 'unsupported');
      continue;
    }
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch (err) {
      refuseFile(state, file, isGone(err) ? 'missing' : 'unreadable');
      continue;
    }
    if (!stat.isFile()) refuseFile(state, file, 'not-a-file');
    else if (stat.size > MAX_OPEN_BYTES) refuseFile(state, file, 'too-large');
    else {
      files.set(++nextFileId, {
        file, name: path.basename(file), size: stat.size, page,
      });
    }
  }
  if (!files.size || state.win.isDestroyed()) return;
  const batch = ++nextBatch;
  openBatches.set(batch, { state, stage: 'offered', files });
  state.win.webContents.send('open-offer', {
    batch,
    files: [...files].map(([id, f]) => ({
      id, file: f.file, name: f.name, size: f.size, page: f.page,
    })),
  });
}

ipcMain.on('open-want', (event, batch, want, shown) => {
  const b = openBatches.get(batch);
  const s = stateOf(event.sender);
  if (!b || !s || b.state !== s || b.stage !== 'offered' || !idsOf(b, want) || !idsOf(b, shown)) return;
  // Switch to loading synchronously before any await so a duplicate open-want cannot read and send the batch twice.
  b.stage = 'loading';
  for (const id of shown) {
    const { file } = /** @type {{file: string}} */ (b.files.get(id));
    if (isDocPath(file)) recordRecentFile(file);
  }
  if (!want.length) {
    openBatches.delete(batch);
    return;
  }
  (async () => {
    for (const id of want) {
      const f = /** @type {{file: string, name: string, page: ?number}} */ (b.files.get(id));
      let bytes;
      try {
        bytes = await fs.promises.readFile(f.file);
      } catch (err) {
        if (!isGone(err)) console.error(`Could not read ${f.file}: ${err.message}`);
        refuseFile(s, f.file, isGone(err) ? 'missing' : 'unreadable');
        continue;
      }
      if (s.win.isDestroyed()) return;
      s.win.webContents.send('load-files', {
        batch, id, file: f.file, name: f.name, bytes, page: f.page,
      });
    }
    if (!s.win.isDestroyed()) s.win.webContents.send('load-files', { batch, last: true });
  })();
});

ipcMain.on('open-result', (event, batch, opened, failed) => {
  const b = openBatches.get(batch);
  const s = stateOf(event.sender);
  if (!b || !s || b.state !== s || b.stage !== 'loading' || !idsOf(b, opened) || !idsOf(b, failed)) return;
  openBatches.delete(batch);
  /** @param {number} id */
  const pathOf = (id) => /** @type {{file: string}} */ (b.files.get(id)).file;
  for (const file of opened.map(pathOf)) if (isDocPath(file)) recordRecentFile(file);
  const gone = failed.map(pathOf).filter(isDocPath).map(fileKey);
  const kept = shellState.recentFiles.filter((f) => !gone.includes(fileKey(f)));
  if (kept.length !== shellState.recentFiles.length) {
    setRecentFiles(kept);
    pushRecentFiles();
  }
});

/**
 * Show the native Open dialog for a window and offer the selected files to it.
 * @param {?WindowState} state
 */
async function showOpenDialogFor(state) {
  if (!state || state.openDialog || state.win.isDestroyed()) return;
  state.openDialog = true;
  let picked;
  try {
    picked = await dialog.showOpenDialog(state.win, {
      properties: ['openFile', 'multiSelections'],
      // Omit an All Files filter because offerFiles rejects any file whose extension is not in OPEN_EXTENSIONS.
      filters: [{ name: 'Documents and images', extensions: [...OPEN_EXTENSIONS] }],
    });
  } finally {
    state.openDialog = false;
  }
  if (picked.canceled) return;
  offerFiles(state, picked.filePaths.map((file) => ({ file, page: null })));
}
ipcMain.on('open-file-dialog', (event) => { showOpenDialogFor(stateOf(event.sender)); });

let closeTabShown = false;
/** @type {MenuState['recentFolderRows']} */
let recentFolderRowsShown = [];
/**
 * Run a native menu's action in a window's page.
 * @param {import('electron').BrowserWindow} win
 * @param {string} id
 */
const runMenuAction = (win, id) => {
  // A click in the native menu is the user's gesture, but a message to the page carries none.
  // The File System Access picker behind Open Folder opens only while the page holds one, so the action runs as a gesture in the page itself.
  win.webContents.executeJavaScript(`window.electronAPI.runMenuAction(${JSON.stringify(id)})`, true).catch(() => {});
};
/**
 * Build the macOS application menu.
 * @param {boolean} closeTab - Whether Cmd+W closes a tab rather than the window.
 * @param {MenuState['recentFolderRows']} recentFolderRows
 */
function buildAppMenu(closeTab, recentFolderRows) {
  const send = (id) => () => {
    const target = targetWindow();
    if (target) {
      runMenuAction(target.win, id);
      return;
    }
    if (id !== 'open') return;
    pendingMenuAction = id;
    if (windows.size) reopenPending = true;
    else createWindow();
  };
  const folderRows = recentFolderRows.map((f, i) => ({
    name: f.label,
    dir: f.dir,
    // Forward clicks on the front window's root folder to its renderer, since focusing an already-front window is a no-op.
    click: () => { if (targetWindow()?.folderId === f.id || !focusFolderWindow(f.id)) send(`recent-folder-${i}`)(); },
  }));
  const fileRows = shellState.recentFiles.map((file) => ({
    name: path.basename(file),
    dir: tildeDir(path.dirname(file)),
    click: () => openFilePath(file),
  }));
  /** @param {typeof fileRows[number]} row */
  const recentItem = (row) => ({
    // Electron drops a lone `&` from a label as a Windows accelerator mark, on macOS as well, so a literal one is doubled.
    label: (row.dir && [...folderRows, ...fileRows].some((o) => o !== row && o.name === row.name) ? `${row.name} — ${row.dir}` : row.name).replace(/&/g, '&&'),
    toolTip: row.dir ? path.join(row.dir, row.name) : '',
    click: row.click,
  });
  /** @type {import('electron').MenuItemConstructorOptions[]} */
  const recentItems = folderRows.map(recentItem);
  if (folderRows.length && fileRows.length) recentItems.push({ type: 'separator' });
  recentItems.push(...fileRows.map(recentItem));
  if (recentItems.length) recentItems.push({ type: 'separator' });
  recentItems.push({
    label: 'Clear Menu',
    enabled: recentItems.length > 0,
    click: () => {
      if (targetWindow()) {
        send('clear-recent')();
        return;
      }
      setRecentFiles([]);
      pushRecentFiles();
    },
  });
  return Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { id: 'new-window', label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => createWindow({ fresh: true }) },
        {
          id: 'open',
          label: 'Open…',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            const target = targetWindow();
            if (target) showOpenDialogFor(target);
            else send('open')();
          },
        },
        { label: 'Open Recent', submenu: recentItems },
        { id: 'open-folder', label: 'Open Folder…', enabled: false, click: send('open-folder') },
        { id: 'close-folder', label: 'Close Folder', enabled: false, click: send('close-folder') },
        { id: 'pause-indexing', label: 'Pause Indexing', enabled: false, click: send('pause-indexing') },
        { id: 'recognize-all', label: 'Recognize Text', enabled: false, click: send('recognize-all') },
        {
          id: 'recognize-auto',
          label: 'Recognize New Documents Automatically',
          type: 'checkbox',
          enabled: false,
          // The page count is the cap the document library applies, which this process cannot read from the renderer's code.
          toolTip: 'New documents totaling 100 pages or fewer are recognized as they arrive. Larger additions ask first.',
          click: send('recognize-auto'),
        },
        { id: 'library-storage', label: 'Library Storage', enabled: false, click: send('library-storage') },
        { type: 'separator' },
        ...(closeTab ? [
          { id: 'close-tab', label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: send('close-tab') },
          { role: 'close', label: 'Close Window', accelerator: 'Shift+CmdOrCtrl+W' },
        ] : [{ role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+W' }]),
        { type: 'separator' },
        { id: 'export-pdf', label: 'Export as PDF…', enabled: false, click: send('export-pdf') },
        {
          id: 'export-as',
          label: 'Export As',
          enabled: false,
          submenu: [
            { id: 'export-docx', label: 'Word (.docx)…', click: send('export-docx') },
            { id: 'export-xlsx', label: 'Excel (.xlsx)…', click: send('export-xlsx') },
            { id: 'export-html', label: 'HTML (.html)…', click: send('export-html') },
            { id: 'export-txt', label: 'Text (.txt)…', click: send('export-txt') },
            { id: 'export-md', label: 'Markdown (.md)…', click: send('export-md') },
            { id: 'export-hocr', label: 'hOCR (.hocr)…', click: send('export-hocr') },
            { id: 'export-alto', label: 'ALTO XML (.xml)…', click: send('export-alto') },
          ],
        },
        { id: 'save-session', label: 'Save Session (.scribe)…', enabled: false, click: send('save-session') },
        { id: 'split', label: 'Split at Bookmarks', enabled: false, click: send('split') },
        { type: 'separator' },
        { id: 'print', label: 'Print…', accelerator: 'CmdOrCtrl+P', enabled: false, click: send('print') },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        // The undo and redo roles act only on text fields, which would leave the document's history unreachable from the menu.
        { id: 'undo', label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: send('undo') },
        { id: 'redo', label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: send('redo') },
        { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        { type: 'separator' },
        { id: 'find', label: 'Find…', accelerator: 'CmdOrCtrl+F', click: send('find') },
        { id: 'find-next', label: 'Find Next', accelerator: 'CmdOrCtrl+G', enabled: false, click: send('find-next') },
        { id: 'find-prev', label: 'Find Previous', accelerator: 'Shift+CmdOrCtrl+G', enabled: false, click: send('find-prev') },
      ],
    },
    {
      label: 'View',
      submenu: [
        // The page claims these keys before the menu sees them, so the accelerators only label the rows.
        { id: 'zoom-in', label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', enabled: false, click: send('zoom-in') },
        { id: 'zoom-out', label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', enabled: false, click: send('zoom-out') },
        { id: 'zoom-reset', label: 'Reset Zoom', accelerator: 'CmdOrCtrl+0', enabled: false, click: send('zoom-reset') },
        { type: 'separator' },
        { id: 'fit-width', label: 'Fit Width', enabled: false, click: send('fit-width') },
        { id: 'fit-page', label: 'Fit Page', enabled: false, click: send('fit-page') },
        { type: 'separator' },
        { id: 'rotate-left', label: 'Rotate Left', accelerator: 'Shift+CmdOrCtrl+L', enabled: false, click: send('rotate-left') },
        { id: 'rotate-right', label: 'Rotate Right', accelerator: 'Shift+CmdOrCtrl+R', enabled: false, click: send('rotate-right') },
        { type: 'separator' },
        { id: 'cover-alone', label: 'Separate Cover Page', type: 'checkbox', enabled: false, click: send('cover-alone') },
        { id: 'highlight-fields', label: 'Highlight Fields', type: 'checkbox', enabled: false, click: send('highlight-fields') },
        { id: 'dark-mode', label: 'Dark Mode', type: 'checkbox', visible: false, click: send('dark-mode') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'toggleDevTools' }]),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ label: '21 Viewer Website', click: () => shell.openExternal('https://viewer.21.ai') }],
    },
  ]);
}

/** The menu this shell last installed. */
let appMenu = null;
let appMenuKey = '';
/**
 * Install the macOS application menu.
 * @param {boolean} closeTab
 * @param {MenuState['recentFolderRows']} recentFolderRows
 */
function setAppMenu(closeTab, recentFolderRows) {
  // Electron cannot add or remove rows in an installed application menu, so a change to the Recent list or to the Close Tab row rebuilds it.
  const key = JSON.stringify([closeTab, recentFolderRows, shellState.recentFiles]);
  if (appMenu && Menu.getApplicationMenu() === appMenu && key === appMenuKey) return;
  appMenuKey = key;
  closeTabShown = closeTab;
  recentFolderRowsShown = recentFolderRows;
  appMenu = buildAppMenu(closeTab, recentFolderRows);
  Menu.setApplicationMenu(appMenu);
}

/** @param {MenuState} state */
function applyMenuState(state) {
  if (process.platform === 'darwin') {
    setAppMenu(
      typeof state.closeTab === 'boolean' ? state.closeTab : closeTabShown,
      // Accept or reject the array as a whole, since click handlers address each folder by its index in the renderer's list.
      Array.isArray(state.recentFolderRows) && state.recentFolderRows.every((f) => typeof f?.label === 'string' && typeof f?.dir === 'string' && typeof f?.id === 'string')
        ? state.recentFolderRows : recentFolderRowsShown,
    );
  }
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  const set = (id, props) => {
    const item = menu.getMenuItemById(id);
    if (item) Object.assign(item, props);
  };
  set('print', { enabled: state.docOpen });
  set('find-next', { enabled: state.docOpen });
  set('find-prev', { enabled: state.docOpen });
  set('export-pdf', { enabled: state.docOpen });
  set('export-as', { enabled: state.docOpen });
  set('save-session', { enabled: state.docOpen });
  set('rotate-left', { enabled: state.docOpen });
  set('rotate-right', { enabled: state.docOpen });
  set('zoom-in', { enabled: state.docOpen });
  set('zoom-out', { enabled: state.docOpen });
  set('zoom-reset', { enabled: state.docOpen });
  set('fit-width', { enabled: state.docOpen });
  set('fit-page', { enabled: state.docOpen });
  set('split', { enabled: state.split });
  set('cover-alone', { enabled: state.coverEnabled, checked: state.coverChecked });
  set('highlight-fields', { enabled: state.fieldsEnabled, checked: state.fieldsChecked });
  set('dark-mode', { checked: state.darkChecked });
  set('open-folder', { enabled: state.library });
  set('pause-indexing', { enabled: state.libraryConnected && state.indexing !== 'idle', label: state.indexing === 'paused' ? 'Resume Indexing' : 'Pause Indexing' });
  const recognition = state.recognition ?? { state: 'none', docs: 0, pages: 0 };
  const counts = `${recognition.docs.toLocaleString()} document${recognition.docs === 1 ? '' : 's'}, ${recognition.pages.toLocaleString()} page${recognition.pages === 1 ? '' : 's'}`;
  set('recognize-all', {
    enabled: state.libraryConnected && recognition.state !== 'none',
    label: recognition.state === 'running' ? 'Pause Text Recognition' : recognition.state === 'paused' ? 'Resume Text Recognition'
      : recognition.state === 'idle' ? `Recognize Text (${counts})` : 'Recognize Text',
    toolTip: state.libraryConnected && recognition.state === 'none' ? 'Every document is searchable.' : '',
  });
  set('recognize-auto', { enabled: state.libraryConnected && typeof state.recognizeAuto === 'boolean', checked: !!state.recognizeAuto });
  set('library-storage', { enabled: state.libraryConnected });
  set('close-folder', { enabled: state.libraryConnected });
  if (typeof state.closeFolderLabel === 'string') set('close-folder', { label: state.closeFolderLabel });
}

// The application menu shows the window in front, so another window's push is kept until that window is focused.
// The Windows overlay follows the app's own dark-mode setting, which the OS theme does not track.
ipcMain.on('menu-state', (event, /** @type {MenuState} */ state) => {
  const s = stateOf(event.sender);
  if (!s) return;
  s.menuState = state;
  const folderId = typeof state.folderId === 'string' && state.folderId ? state.folderId : null;
  const folderChanged = folderId !== s.folderId;
  s.folderId = folderId;
  if (process.platform === 'win32') s.win.setTitleBarOverlay(overlayColors(!!state.darkChecked));
  if (targetWindow() === s) applyMenuState(state);
  if (folderChanged) pushFoldersOpenElsewhere();
});

// The library writes what a relaunch resumes only from the window in front, so every window is told whether it is.
app.on('browser-window-focus', (_event, win) => {
  // Once a quit begins, the window focused last keeps the resume, whatever focus does as the windows close.
  if (quitting) return;
  lastFocusedId = win.id;
  const s = windows.get(win.id);
  for (const other of windows.values()) {
    if (!other.win.isDestroyed()) other.win.webContents.send('window-focused', other === s);
  }
  if (s?.menuState) applyMenuState(s.menuState);
});

/**
 * Focus the window that has a root folder open.
 * @param {string} id - The root folder's registry id.
 * @returns {boolean} Whether a window had the root folder open.
 */
function focusFolderWindow(id) {
  const s = liveWindows().find((w) => w.folderId === id);
  if (!s) return false;
  if (s.win.isMinimized()) s.win.restore();
  s.win.focus();
  return true;
}
ipcMain.on('focus-folder-window', (_event, /** @type {string} */ id) => { focusFolderWindow(id); });
ipcMain.on('new-window', () => createWindow({ fresh: true }));

const FOLDER_ID = /^[0-9a-f]{16}$/;
/** Filename pattern `<docHash>.<originKey>.pdf` for a saved-work PDF holding pages from another source. */
const ORIGIN_FILE = /^[0-9a-f]{16}\.[0-9a-f]{16}\.pdf$/;
const SAVED_FILE = /^[0-9a-f]{16}\.(?:work(?:\.bak)?|[0-9a-f]{16}\.pdf)$/;
const DETAILS_FILE = 'details.json';

// Kept outside Electron's userData directory so clearing or resetting the Chromium profile does not delete saved work.
// VIEWER_21_DATA_DIR overrides the root for isolated test launches.
const savedWorkRoot = path.join(process.env.VIEWER_21_DATA_DIR || path.join(
  process.platform === 'darwin' ? app.getPath('appData')
    : process.platform === 'win32' ? (process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'))
      : (process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share')),
  'ai.21.viewer',
), 'saved-work');

// Mirror folderPaths beside saved-work so CLI and MCP tools can locate bound folders without knowing the Electron profile directory.
const folderPathsFile = path.join(path.dirname(savedWorkRoot), 'folders.json');
const writeFolderPathsFile = () => fs.promises.mkdir(path.dirname(folderPathsFile), { recursive: true })
  .then(() => fs.promises.writeFile(folderPathsFile, JSON.stringify(shellState.folderPaths))).catch(() => {});
if (Object.keys(shellState.folderPaths).length && !fs.existsSync(folderPathsFile)) writeFolderPathsFile();

/**
 * Filesystem path to a root folder's saved-work directory, or to `name` inside it.
 * @param {string} id
 * @param {string} [name]
 * @returns {string}
 */
const savedWorkPath = (id, name) => {
  if (typeof id !== 'string' || !FOLDER_ID.test(id) || (name !== undefined && (typeof name !== 'string' || !(SAVED_FILE.test(name) || name === DETAILS_FILE)))) {
    throw new Error('Not a saved-work file.');
  }
  return name === undefined ? path.join(savedWorkRoot, id) : path.join(savedWorkRoot, id, name);
};

/**
 * List the saved-work files in `dir`, or return `[]` when `dir` does not exist.
 * @param {string} dir
 * @returns {Promise<Array<{name: string, size: number}>>}
 */
const savedWorkFiles = async (dir) => {
  const out = [];
  for (const name of await fs.promises.readdir(dir).catch(() => [])) {
    if (!SAVED_FILE.test(name) && name !== DETAILS_FILE) continue;
    const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
    if (stat) out.push({ name, size: stat.size });
  }
  return out;
};

/**
 * Every saved-work directory that holds saved work, with the root folder it records.
 * @returns {Promise<Array<{id: string, name: ?string, path: ?string, lastOpened: number, files: Array<{name: string, size: number}>}>>}
 */
const folderRecords = async () => {
  const out = [];
  for (const id of await fs.promises.readdir(savedWorkRoot).catch(() => [])) {
    if (!FOLDER_ID.test(id)) continue;
    const files = await savedWorkFiles(path.join(savedWorkRoot, id));
    if (files.every((file) => ORIGIN_FILE.test(file.name))) continue;
    let record = null;
    try {
      record = JSON.parse(await fs.promises.readFile(path.join(savedWorkRoot, id, 'folder.json'), 'utf8'));
    } catch { /* A directory without a readable record is still listed. */ }
    out.push({
      id,
      name: typeof record?.name === 'string' ? record.name : null,
      path: typeof record?.path === 'string' ? record.path : null,
      lastOpened: typeof record?.lastOpened === 'number' ? record.lastOpened : 0,
      files,
    });
  }
  return out;
};

/** @type {Map<string, string>} Each root folder's name as its page last reported it, by id. */
const folderNames = new Map();
/**
 * Write `folder.json` in a root folder's saved-work directory.
 * @param {string} id
 */
const writeFolderRecord = async (id) => {
  // Ties the directory back to its root folder if the renderer's IndexedDB registry is cleared.
  const record = { name: folderNames.get(id) ?? null, path: shellState.folderPaths[id] ?? null, lastOpened: Date.now() };
  await fs.promises.writeFile(path.join(savedWorkPath(id), 'folder.json'), JSON.stringify(record)).catch(() => {});
};

/** @type {Map<string, Promise<unknown>>} The change last started in each root folder's saved-work directory. */
const savedWorkTurns = new Map();
/**
 * Run a change to a root folder's saved-work directory once the changes started before it have finished.
 * @template T
 * @param {string} id
 * @param {() => Promise<T>} change
 * @returns {Promise<T>}
 */
const inTurn = (id, change) => {
  // Deleting the last file removes the directory, which must not race a concurrent write into it.
  const turn = (savedWorkTurns.get(id) ?? Promise.resolve()).then(change);
  savedWorkTurns.set(id, turn.catch(() => {}));
  return turn;
};

/**
 * Remove a saved-work directory that holds no saved work.
 * @param {string} dir
 * @returns {Promise<boolean>} Whether the directory was removed.
 */
const removeIfNoSavedWork = async (dir) => {
  if ((await savedWorkFiles(dir)).length) return false;
  await fs.promises.rm(dir, { recursive: true, force: true });
  return true;
};

ipcMain.handle('saved-work-opened', async (_event, id, name) => {
  const dir = savedWorkPath(id);
  if (typeof name === 'string') folderNames.set(id, name);
  return inTurn(id, async () => {
    const names = await fs.promises.readdir(dir).catch(() => null);
    if (!names) return;
    for (const left of names) if (left.endsWith('.tmp')) await fs.promises.rm(path.join(dir, left), { force: true });
    if (!(await removeIfNoSavedWork(dir))) await writeFolderRecord(id);
  });
});
let savedWorkWrites = 0;
ipcMain.handle('saved-work-write', async (_event, id, name, /** @type {ArrayBuffer} */ bytes) => {
  const file = savedWorkPath(id, name);
  return inTurn(id, async () => {
    const created = await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}-${++savedWorkWrites}.tmp`;
    try {
      const handle = await fs.promises.open(temp, 'w');
      try {
        await handle.writeFile(new Uint8Array(bytes));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(temp, file);
    } catch (err) {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
      throw err;
    }
    if (created) await writeFolderRecord(id);
  });
});
ipcMain.handle('saved-work-delete', async (_event, id, name) => {
  const file = savedWorkPath(id, name);
  return inTurn(id, async () => {
    await fs.promises.rm(file, { force: true });
    await removeIfNoSavedWork(path.dirname(file));
  });
});
ipcMain.handle('saved-work-list', (_event, id) => savedWorkFiles(savedWorkPath(id)));
ipcMain.handle('saved-work-dirs', async () => (await folderRecords()).map(({
  id, name, path: folderPath, lastOpened, files,
}) => ({
  id, name, path: folderPath, lastOpened, files,
})));
ipcMain.handle('saved-work-remove', async (_event, id) => {
  const dir = savedWorkPath(id);
  return inTurn(id, async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
    // The folder is forgotten with its data, so a path left behind would send the command line's next write to a directory the app no longer knows.
    if (id in shellState.folderPaths) {
      delete shellState.folderPaths[id];
      saveShellState();
      await writeFolderPathsFile();
    }
  });
});
ipcMain.handle('folder-rebind', async (_event, fromId, toId) => {
  if (!FOLDER_ID.test(fromId) || !FOLDER_ID.test(toId) || fromId === toId) throw new Error('Not a folder.');
  const real = shellState.folderPaths[fromId];
  if (!real) return { path: null, dir: null };
  delete shellState.folderPaths[fromId];
  shellState.folderPaths[toId] = real;
  saveShellState();
  await writeFolderPathsFile();
  await inTurn(toId, async () => {
    if (fs.existsSync(savedWorkPath(toId))) await writeFolderRecord(toId);
  });
  const home = app.getPath('home');
  const parent = path.dirname(real);
  return { path: real, dir: parent === home || parent.startsWith(home + path.sep) ? `~${parent.slice(home.length)}` : parent };
});

// File System Access handles carry no path, so permission traffic is the only place the shell sees where a root folder sits on disk.
/**
 * Directories a window's folder picker asked permission for since `folder-pick-begin`.
 * @type {Map<number, string[]>}
 */
const pickedDirs = new Map();
/**
 * Directories named by recent file-system permission checks, newest last.
 * @type {Set<string>}
 */
const checkedDirs = new Set();
ipcMain.on('folder-pick-begin', (event) => { pickedDirs.set(event.sender.id, []); });
ipcMain.on('folder-pick-cancel', (event) => { pickedDirs.delete(event.sender.id); });

/**
 * Bind a root folder's registry id to its real OS path.
 * @param {{id: ?string, freshId: string, name: string, listing: ?{count: number, head: Array<[string, number]>}}} folder - `id` is null when the root folder has no registry record.
 * @returns {Promise<{id: string, path: ?string, dir: ?string, needsListing?: boolean}>} `needsListing` asks the caller to retry with `listing`.
 *    `id` reuses a recorded saved-work directory's id when an unrecorded root folder opens at that path.
 */
ipcMain.handle('folder-bind', async (event, folder) => {
  if (!folder || !FOLDER_ID.test(folder.freshId) || (folder.id !== null && !FOLDER_ID.test(folder.id)) || typeof folder.name !== 'string') throw new Error('Not a folder.');
  const picked = [...new Set(pickedDirs.get(event.sender.id) ?? [])];
  pickedDirs.delete(event.sender.id);
  let dir = picked.length === 1 ? picked[0] : null;
  if (!dir && !folder.listing) {
    return {
      id: folder.id ?? folder.freshId, path: null, dir: null, needsListing: true,
    };
  }
  if (!dir) {
    // Permission checks carry no webContents, so a checked path matches only when its listing equals the handle's.
    const wanted = JSON.stringify(folder.listing);
    const matches = [...checkedDirs].filter((p) => {
      if (path.basename(p) !== folder.name) return false;
      try {
        // Symbolic links are left out, since a folder handle never lists them.
        const entries = fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isFile() || e.isDirectory())
          .map((e) => ({ name: e.name.normalize('NFC'), file: e.isFile() ? e.name : null }))
          .sort((x, y) => (x.name < y.name ? -1 : 1));
        const head = entries.slice(0, 200).map((e) => [e.name, e.file === null ? -1 : fs.statSync(path.join(p, e.file)).size]);
        return JSON.stringify({ count: entries.length, head }) === wanted;
      } catch {
        return false;
      }
    });
    if (matches.length === 1) [dir] = matches;
  }
  let real = dir;
  if (dir) {
    try {
      real = fs.realpathSync.native(dir);
    } catch { /* The path as the permission traffic gave it. */ }
  }
  const recorded = !folder.id && real ? (await folderRecords()).filter((r) => r.path === real).sort((x, y) => y.lastOpened - x.lastOpened)[0] : undefined;
  /** @type {string} */
  const id = folder.id ?? recorded?.id ?? folder.freshId;
  if (!real) return { id, path: null, dir: null };
  if (shellState.folderPaths[id] !== real) {
    shellState.folderPaths[id] = real;
    saveShellState();
    await writeFolderPathsFile();
  }
  await inTurn(id, async () => {
    if (fs.existsSync(savedWorkPath(id))) {
      await writeFolderRecord(id);
      return;
    }
    // A directory the command line made for the folder before the app bound it, under an id of its own, becomes the folder's.
    const unclaimed = folder.id ? (await folderRecords()).find((r) => r.path === real && !(r.id in shellState.folderPaths)) : undefined;
    if (!unclaimed) return;
    await fs.promises.rename(savedWorkPath(unclaimed.id), savedWorkPath(id)).catch(() => {});
    await writeFolderRecord(id);
  });
  return { id, path: real, dir: tildeDir(path.dirname(real)) };
});

// Take only a root folder's id and a relative path inside it so the renderer cannot reveal arbitrary files.
/** @param {string} id */
const folderPathFor = (id) => (typeof id === 'string' && FOLDER_ID.test(id) ? shellState.folderPaths[id] ?? null : null);
ipcMain.handle('folder-path', (_event, id) => {
  const p = folderPathFor(id);
  if (!p) return null;
  return { path: p, dir: tildeDir(path.dirname(p)) };
});
ipcMain.on('reveal-folder', (_event, id) => {
  const p = folderPathFor(id);
  if (p) shell.showItemInFolder(p);
});
ipcMain.on('reveal-file', (_event, id, relPath) => {
  const folder = folderPathFor(id);
  if (!folder || typeof relPath !== 'string' || !relPath || relPath.includes('\0')) return;
  const root = path.resolve(folder);
  const target = path.resolve(root, relPath);
  if (!target.startsWith(root + path.sep)) return;
  shell.showItemInFolder(target);
});

/** @type {?number} */
let sleepBlocker = null;
function syncSleepBlocker() {
  const wanted = !powerMonitor.isOnBatteryPower() && [...windows.values()].some((s) => s.holdAwake && !s.shuttingDown);
  if (wanted && sleepBlocker === null) {
    sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!wanted && sleepBlocker !== null) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
  }
}
ipcMain.on('hold-awake', (event, on) => {
  const s = stateOf(event.sender);
  if (!s) return;
  s.holdAwake = !!on;
  syncSleepBlocker();
});

ipcMain.on('window-minimize', (event) => stateOf(event.sender)?.win.minimize());
ipcMain.on('window-maximize-toggle', (event) => {
  const win = stateOf(event.sender)?.win;
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window-fullscreen-toggle', (event) => {
  const win = stateOf(event.sender)?.win;
  if (win) win.setFullScreen(!win.isFullScreen());
});
ipcMain.on('app-teardown-done', (event) => stateOf(event.sender)?.finish?.());
ipcMain.on('app-close-answer', (event, proceed) => {
  const s = stateOf(event.sender);
  if (!s || !s.closeQuery) return;
  s.closeQuery = false;
  if (proceed) s.beginTeardown?.();
  else quitting = false;
});

// The renderer names recents by index into the main-owned list, never by path.
ipcMain.on('open-recent', (event, index) => {
  if (!Number.isInteger(index)) return;
  const file = shellState.recentFiles[index];
  if (file) sendArgsToRenderer({ file }, stateOf(event.sender) ?? targetWindow());
});
ipcMain.on('clear-recent', () => {
  setRecentFiles([]);
  pushRecentFiles();
});
ipcMain.on('remove-recent', (_event, index) => {
  if (!Number.isInteger(index) || !shellState.recentFiles[index]) return;
  setRecentFiles(shellState.recentFiles.filter((_f, i) => i !== index));
  pushRecentFiles();
});

// Preventing a window's close for its teardown aborts Electron's quit, so this flag is what finishes it once the last window closes.
app.on('before-quit', () => { quitting = true; });
// A main process that stalls on the way out is invisible yet still owns the single-instance lock, so every relaunch bounces off it and dies silently.
// Shell state reached disk in the windows' close handlers, so forcing the exit loses nothing.
app.on('will-quit', () => {
  setTimeout(() => app.exit(0), 4000).unref();
});

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  let relaunchScheduled = false;
  app.on('second-instance', (_event, argv) => {
    const args = parseArgs(argv);
    const target = targetWindow();
    if (target) {
      sendArgsToRenderer(args, target);
      if (target.win.isMinimized()) target.win.restore();
      target.win.focus();
      return;
    }
    if (args.file) pendingOpenFile = args.file;
    if (!quitting && !windows.size) {
      // A second launch can arrive before the window exists, so hold the file for did-finish-load to deliver.
      // On macOS it can also arrive with every window closed, and then opens a fresh one.
      if (app.isReady()) createWindow();
      return;
    }
    if (!quitting && process.platform === 'darwin') {
      // Every window is tearing down, but the process lives on, so the closed handler opens the window for this launch.
      reopenPending = true;
      return;
    }
    // The windows are gone but this process still holds the lock, so the launch that just bounced off it would otherwise vanish with no window and no error.
    // app.relaunch hands it to a fresh instance, which Electron spawns once this process exits.
    if (!relaunchScheduled) {
      relaunchScheduled = true;
      app.relaunch({ args: argv.slice(1) });
    }
    // Exiting while teardown is still running would cut off in-flight sidecar writes, so only the already-torn-down case exits early.
    // The other case exits through the teardown-done or failsafe path instead.
    if (!windows.size) app.exit(0);
  });

  app.whenReady().then(() => {
    // The viewer is always light while `DARK_MODE` in scribe-ui/devFlags.js is off, so a dark OS must not darken the window's first paint, caption buttons or native dialogs.
    nativeTheme.themeSource = 'light';
    // macOS gets a real application menu carrying the app's commands; the in-window menu button is hidden there.
    // Other platforms keep the in-window menu, and their window styling is unchanged.
    if (process.platform === 'darwin') {
      setAppMenu(closeTabShown, recentFolderRowsShown);
    } else {
      // Electron otherwise installs its default menu, whose accelerators fire even though a frameless window never draws it.
      // Ctrl+W quits, Ctrl+R reloads and loses the session, and Ctrl+0 and Ctrl+plus/minus drive Chromium page zoom over the app's own.
      Menu.setApplicationMenu(null);
    }
    // Electron grants renderer permission requests by default when no handler is installed, so everything but the three the app uses is denied here.
    // The File System Access API arrives as `fileSystem` when the library's folder picker asks for write access to the chosen folder; denying it leaves the picker failing silently.
    // Electron never evicts an origin's storage, so granting `persistent-storage` changes only the answer the page's request gets.
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      const asked = /** @type {{filePath?: string, isDirectory?: boolean}} */ (details);
      if (permission === 'fileSystem' && asked.isDirectory && asked.filePath) pickedDirs.get(wc.id)?.push(asked.filePath);
      callback(permission === 'clipboard-sanitized-write' || permission === 'fileSystem' || permission === 'persistent-storage');
    });
    // Without a check handler a folder handle restored from storage reports 'prompt' after a relaunch, and reopening the folder costs a click.
    // A check answered false makes the handle 'denied' for good, with no request to fall back on, so the check cannot be narrowed to recorded paths.
    // Granting every file-system check is safe because the renderer runs only this app's code, which stores handles only from the folder picker.
    // Other checks pass as they do with no handler installed, except the deprecated synchronous clipboard read, which nothing in the app uses.
    session.defaultSession.setPermissionCheckHandler((_wc, permission, _origin, details) => {
      if (permission === 'fileSystem' && details.isDirectory && details.filePath) {
        checkedDirs.delete(details.filePath);
        checkedDirs.add(details.filePath);
        if (checkedDirs.size > 64) {
          const [oldest] = checkedDirs;
          checkedDirs.delete(oldest);
        }
      }
      return permission !== 'deprecated-sync-clipboard-read';
    });
    // The isolation headers make the renderer crossOriginIsolated, which is what lets PDF bytes be shared across workers instead of cloned per worker.
    // They must be set only here: adding a webRequest hook as well stacks duplicate values ("require-corp, require-corp"), which silently voids the policies.
    // A webRequest hook cannot replace this either, since it never decorates worker-script responses, which must carry COEP themselves to spawn.
    // The CSP allows blob: in frame-src for the frame Print loads and in worker-src for the worker zip.js starts to read a Word file.
    // Packaged builds do not download language data from cdn.jsdelivr.net or ship with Automate enabled for api.anthropic.com.
    const responseHeaders = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': [
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "worker-src 'self' blob:",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' blob: data:",
        "font-src 'self' blob: data:",
        `connect-src 'self' blob: data:${app.isPackaged ? '' : ' https://cdn.jsdelivr.net https://api.anthropic.com'}`,
        'frame-src blob:',
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; '),
    };
    protocol.handle(APP_SCHEME, async (request) => {
      const { pathname } = new URL(request.url);
      const saved = /^\/_saved-work\/([0-9a-f]{16})\/([0-9a-f]{16}\.(?:work(?:\.bak)?|[0-9a-f]{16}\.pdf)|details\.json)$/.exec(pathname);
      if (saved) {
        const file = path.join(savedWorkRoot, saved[1], saved[2]);
        const stat = await fs.promises.stat(file).catch(() => null);
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') || '');
        const start = range ? Number(range[1]) : 0;
        const end = stat ? Math.min(range ? Number(range[2]) : Infinity, stat.size - 1) : -1;
        const headers = {
          ...responseHeaders,
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Content-Length': String(Math.max(0, end - start + 1)),
        };
        if (!stat) return new Response(null, { status: 404, headers });
        if (end < start) return new Response(null, { status: range ? 416 : 200, headers });
        return new Response(/** @type {ReadableStream} */ (Readable.toWeb(fs.createReadStream(file, { start, end }))), {
          status: range ? 206 : 200,
          headers: range ? { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : headers,
        });
      }
      const target = path.normalize(path.join(APP_ROOT, decodeURIComponent(pathname)));
      if (!target.startsWith(APP_ROOT + path.sep)) return new Response('Not found', { status: 404, headers: responseHeaders });
      // Without this the inner fetch outlives an abandoned request (window closed mid-load) and its stream holds the main process open on exit.
      const res = await net.fetch(pathToFileURL(target).toString(), { signal: request.signal });
      const headers = new Headers(res.headers);
      for (const [name, value] of Object.entries(responseHeaders)) headers.set(name, value);
      return new Response(res.body, { status: res.status, headers });
    });
    powerMonitor.on('on-battery', syncSleepBlocker);
    powerMonitor.on('on-ac', syncSleepBlocker);
    createWindow();
    app.on('activate', () => {
      if (quitting || liveWindows().length) return;
      if (windows.size) reopenPending = true;
      else createWindow();
    });
  });

  app.on('window-all-closed', () => {
    // macOS apps stay in the Dock with their windows closed, unless a quit is what closed them; elsewhere the window is the app.
    if (process.platform !== 'darwin' || quitting) app.quit();
  });
}
