/**
 * Filesystem discovery and atomic I/O for `details.json` in Node.js.
 */
import { DocDetails, canonicalKey } from './docDetails.js';

/** Subdirectory name under platform app-data for the desktop app's files. */
const APP_DATA_DIR_NAME = 'ai.21.viewer';
const SAVED_WORK = 'saved-work';
/** The desktop app's mirror of its root folders' ids and real paths, written beside `saved-work`. */
const FOLDERS_FILE = 'folders.json';
const FOLDER_RECORD = 'folder.json';
const DATA_DIR = '.scribe';
const DETAILS_FILE = 'details.json';
const FOLDER_ID = /^[0-9a-f]{16}$/;

// Import Node built-ins lazily so browser builds can traverse this file without failing.
/** @returns {Promise<{fs: typeof import('node:fs'), path: typeof import('node:path'), os: typeof import('node:os'), crypto: typeof import('node:crypto')}>} */
const nodeModules = async () => ({
  fs: (await import('node:fs')).default,
  path: (await import('node:path')).default,
  os: (await import('node:os')).default,
  crypto: (await import('node:crypto')).default,
});

/**
 * The desktop app's data directory, from `VIEWER_21_DATA_DIR` or the platform's application-data directory.
 */
export const appDataDir = async () => {
  const { path, os } = await nodeModules();
  // Matches savedWorkRoot in electron/main.js so CLI and the desktop app resolve the same directory.
  const env = globalThis.process?.env ?? {};
  if (env.VIEWER_21_DATA_DIR) return env.VIEWER_21_DATA_DIR;
  const home = os.homedir();
  const platform = globalThis.process?.platform;
  const base = platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : platform === 'win32' ? (env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'))
      : (env.XDG_DATA_HOME || path.join(home, '.local', 'share'));
  return path.join(base, APP_DATA_DIR_NAME);
};

/** @param {string} p */
const realPath = async (p) => {
  const { fs } = await nodeModules();
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};

/** Normalize a real path for map lookup (lowercased on Windows). @param {string} p */
const pathKey = async (p) => {
  const platform = globalThis.process?.platform;
  return platform === 'win32' ? p.toLowerCase() : p;
};

/**
 * Map every root folder known to the desktop app from its normalized real path to its folder id.
 * @returns {Promise<Map<string, string>>} Normalized real path to folder id.
 */
export const folderBindings = async () => {
  const { fs, path } = await nodeModules();
  const data = await appDataDir();
  /** @type {Map<string, string>} */
  const out = new Map();
  const savedWork = path.join(data, SAVED_WORK);
  for (const id of await fs.promises.readdir(savedWork).catch(() => [])) {
    if (!FOLDER_ID.test(id)) continue;
    try {
      const record = JSON.parse(await fs.promises.readFile(path.join(savedWork, id, FOLDER_RECORD), 'utf8'));
      if (typeof record?.path === 'string' && record.path) out.set(await pathKey(record.path), id);
    } catch { /* Missing or unreadable folder.json. */ }
  }
  try {
    const map = JSON.parse(await fs.promises.readFile(path.join(data, FOLDERS_FILE), 'utf8'));
    // Read folders.json second so an active shell binding overrides any unclaimed folder.json for the same path.
    for (const [id, p] of Object.entries(map)) if (FOLDER_ID.test(id) && typeof p === 'string' && p) out.set(await pathKey(p), id);
  } catch { /* Missing folders.json. */ }
  return out;
};

/**
 * @typedef {Object} DetailsLocation
 * @property {string} root - The document library root's real path.
 * @property {'beside'|'app'} mode - Beside the documents, in `<root>/.scribe/docs/`, or in the desktop app's saved-work directory.
 * @property {string} file - The path of `details.json`, whether or not it exists yet.
 * @property {string} [id] - The root folder's id, under the app mode.
 */

/**
 * Where a root folder keeps its details, by the folder's storage setting.
 * That is beside the documents when `.scribe/docs` exists, else in the app's saved-work directory when the app has bound the folder, else null.
 * @param {string} rootPath
 * @returns {Promise<?DetailsLocation>}
 */
export const locateDetails = async (rootPath) => {
  const { fs, path } = await nodeModules();
  const root = await realPath(rootPath);
  if (!root) return null;
  const besideDocs = path.join(root, DATA_DIR, 'docs');
  if (fs.existsSync(besideDocs) && fs.statSync(besideDocs).isDirectory()) return { root, mode: 'beside', file: path.join(besideDocs, DETAILS_FILE) };
  const id = (await folderBindings()).get(await pathKey(root));
  if (id) return { root, mode: 'app', id, file: path.join(await appDataDir(), SAVED_WORK, id, DETAILS_FILE) };
  return null;
};

/**
 * The document library root of a path, or null.
 * It is the nearest directory, from the path upward, that keeps details beside its documents or that the desktop app has bound.
 * @param {string} startPath - A root folder, a subfolder or a file.
 * @returns {Promise<?DetailsLocation>}
 */
export const findRoot = async (startPath) => {
  const { fs, path } = await nodeModules();
  let dir = await realPath(startPath);
  if (!dir) return null;
  if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  const bindings = await folderBindings();
  const data = await appDataDir();
  for (;;) {
    const besideDocs = path.join(dir, DATA_DIR, 'docs');
    if (fs.existsSync(besideDocs) && fs.statSync(besideDocs).isDirectory()) return { root: dir, mode: 'beside', file: path.join(besideDocs, DETAILS_FILE) };
    const id = bindings.get(await pathKey(dir));
    if (id) return { root: dir, mode: 'app', id, file: path.join(data, SAVED_WORK, id, DETAILS_FILE) };
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

/**
 * Initialize details storage for `rootPath`, either in `<root>/.scribe/docs/` (`beside`) or in the desktop app's `saved-work` directory.
 * @param {string} rootPath
 * @param {{beside?: boolean}} [options]
 * @returns {Promise<DetailsLocation>}
 */
export const initDetails = async (rootPath, { beside = false } = {}) => {
  const { fs, path, crypto } = await nodeModules();
  const root = await realPath(rootPath);
  if (!root || !fs.statSync(root).isDirectory()) throw new Error(`${rootPath} is not a directory.`);
  const found = await locateDetails(root);
  if (found && (found.mode === 'beside' || !beside)) return found;
  if (found) throw new Error(`The desktop app keeps the notes of ${root} in the app. Choose "Beside the documents" under Library Storage there first.`);
  if (beside) {
    const besideDocs = path.join(root, DATA_DIR, 'docs');
    await fs.promises.mkdir(besideDocs, { recursive: true });
    return { root, mode: 'beside', file: path.join(besideDocs, DETAILS_FILE) };
  }
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(await appDataDir(), SAVED_WORK, id);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, FOLDER_RECORD), JSON.stringify({ name: path.basename(root), path: root, lastOpened: 0 }));
  return { root, mode: 'app', id, file: path.join(dir, DETAILS_FILE) };
};

/** @param {string} file @returns {Promise<?string>} */
export const readDetailsText = async (file) => {
  const { fs } = await nodeModules();
  try {
    const text = await fs.promises.readFile(file, 'utf8');
    return text.length ? text : null;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
};

let writes = 0;
/**
 * Atomically write `text` to `location.file`, creating `folder.json` first when an app-mode directory lacks one.
 * @param {DetailsLocation} location
 * @param {string} text
 */
export const writeDetailsText = async (location, text) => {
  const { fs, path } = await nodeModules();
  const dir = path.dirname(location.file);
  await fs.promises.mkdir(dir, { recursive: true });
  if (location.mode === 'app' && !fs.existsSync(path.join(dir, FOLDER_RECORD))) {
    await fs.promises.writeFile(path.join(dir, FOLDER_RECORD), JSON.stringify({ name: path.basename(location.root), path: location.root, lastOpened: 0 }));
  }
  const temp = `${location.file}.${globalThis.process?.pid ?? 0}-${++writes}.tmp`;
  try {
    const handle = await fs.promises.open(temp, 'w');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(temp, location.file);
  } catch (err) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
};

/**
 * A session on a location's file.
 * @param {DetailsLocation} location
 */
export const openDetails = (location) => new DocDetails({ read: () => readDetailsText(location.file), write: (text) => writeDetailsText(location, text) });

/**
 * The first 16 hex characters of a file's SHA-256, the hash the app records for a document.
 * @param {string} filePath
 */
export const hashFile = async (filePath) => {
  const { fs, crypto } = await nodeModules();
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex').slice(0, 16);
};

/**
 * The keys of the files under a root outside dot-folders, in path order.
 * By default these are the PDFs the app lists.
 * @param {string} root
 * @param {?Set<string>} [extensions] - Lowercase extensions with their dot, or null for every file.
 * @returns {Promise<string[]>}
 */
export const listDocKeys = async (root, extensions = new Set(['.pdf'])) => {
  const { fs, path } = await nodeModules();
  /** @type {string[]} */
  const out = [];
  const walk = async (dir, prefix) => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && (!extensions || extensions.has(path.extname(entry.name).toLowerCase()))) out.push(canonicalKey(`${prefix}${entry.name}`));
    }
  };
  await walk(root, '');
  return out.sort();
};

/** Whether a key names a file under the root. @param {string} root @param {string} key */
export const docExists = async (root, key) => {
  const { fs, path } = await nodeModules();
  try {
    return fs.statSync(path.join(root, ...key.split('/'))).isFile();
  } catch {
    return false;
  }
};
