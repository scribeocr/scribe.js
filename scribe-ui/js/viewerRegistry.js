// This module imports nothing, so that any viewer module can import it without forming an import cycle.

/** Registry of all live viewer instances. */
const _allViewers = new Set();

/** @type {?import('../viewer.js').ScribeViewer} */
let _activeViewer = null;

/** @type {?import('../viewer.js').ScribeViewer} */
let _defaultViewer = null;

/**
 * The viewer class, which `viewer.js` sets when it loads.
 * @type {?typeof import('../viewer.js').ScribeViewer}
 */
let _ViewerClass = null;

/** @returns {Set<import('../viewer.js').ScribeViewer>} */
export const getAllViewers = () => _allViewers;

/** @returns {?import('../viewer.js').ScribeViewer} */
export const getActiveViewer = () => _activeViewer;

/** @param {?import('../viewer.js').ScribeViewer} v */
export const setActiveViewer = (v) => { _activeViewer = v; };

/** @returns {?import('../viewer.js').ScribeViewer} */
export const getDefaultViewer = () => _defaultViewer;

/** @param {?import('../viewer.js').ScribeViewer} v */
export const setDefaultViewer = (v) => { _defaultViewer = v; };

/** @param {typeof import('../viewer.js').ScribeViewer} viewerClass */
export const setViewerClass = (viewerClass) => { _ViewerClass = viewerClass; };

/**
 * Return the default viewer, constructing one if no viewer exists yet.
 * @returns {import('../viewer.js').ScribeViewer}
 */
export function getDefault() {
  if (_defaultViewer) return _defaultViewer;
  if (!_ViewerClass) throw new Error('No viewer exists, and scribe-ui/viewer.js is not loaded to construct one.');
  return new _ViewerClass();
}

/**
 * Register a newly constructed viewer, making it the default if none exists yet.
 * @param {import('../viewer.js').ScribeViewer} v
 */
export const registerViewer = (v) => {
  _allViewers.add(v);
  if (!_defaultViewer) _defaultViewer = v;
};

/**
 * Remove a destroyed viewer from the registry, clearing it as the active/default viewer if it held either role.
 * @param {import('../viewer.js').ScribeViewer} v
 */
export const unregisterViewer = (v) => {
  _allViewers.delete(v);
  if (_defaultViewer === v) _defaultViewer = null;
  if (_activeViewer === v) _activeViewer = null;
};

/**
 * Find the viewer whose element contains the given DOM node.
 * @param {Node} target
 * @returns {?import('../viewer.js').ScribeViewer}
 */
export function findViewerForTarget(target) {
  for (const v of _allViewers) {
    if (v.elem && v.elem.contains(target)) return v;
  }
  return null;
}

/**
 * Return whether a document-level keystroke belongs to `viewer`.
 * `rootElem` defaults to `viewer.elem` and can be widened to an outer container that includes the viewer's surrounding controls.
 * @param {?import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 * @param {?Element} [rootElem]
 * @returns {boolean}
 */
export function viewerClaimsKeystroke(viewer, event, rootElem = viewer?.elem ?? null) {
  if (!viewer || viewer.opt.keyboardScope === 'off') return false;
  const target = event.target instanceof Node ? event.target : null;
  if (target && rootElem && rootElem.contains(target)) return true;
  if (viewer.opt.keyboardScope === 'global') return (_activeViewer || _defaultViewer) === viewer;
  if (target && target !== document.body && target !== document.documentElement) return false;
  return _activeViewer === viewer;
}
