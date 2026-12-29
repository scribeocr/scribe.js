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

/** Matches the viewer elements mounted on `<body>` that the user can press or focus. */
export const BODY_MOUNTED_SELECTOR = '#scribe-context-menu, #scribe-touch-callout, .scribe-readings, .scribe-edit-text-input';

/**
 * Return whether a document-level keystroke belongs to `viewer`.
 * @param {?import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function viewerClaimsKeystroke(viewer, event) {
  if (!viewer || viewer.opt.keyboardScope === 'off') return false;
  const target = event.target instanceof Node ? event.target : null;
  const holder = target && findViewerForTarget(target);
  if (holder) return holder === viewer;
  const rootElem = viewer.outerElem || viewer.elem;
  if (target && rootElem?.contains(target)) {
    const sharing = [..._allViewers].filter((v) => (v.outerElem || v.elem) === rootElem);
    return (sharing.find((v) => v === _activeViewer) || sharing[0]) === viewer;
  }
  if (viewer.opt.keyboardScope === 'global') return (_activeViewer || _defaultViewer) === viewer;
  const nothingFocused = !target || target === document.body || target === document.documentElement;
  if (!nothingFocused && !(target instanceof Element && target.closest(BODY_MOUNTED_SELECTOR))) return false;
  return _activeViewer === viewer;
}

/**
 * Return whether a document-level keystroke belongs to `viewer` or another viewer in the same viewer app.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function appClaimsKeystroke(viewer, event) {
  if (viewerClaimsKeystroke(viewer, event)) return true;
  if (!viewer.outerElem) return false;
  return [..._allViewers].some((v) => v.outerElem === viewer.outerElem && viewerClaimsKeystroke(v, event));
}

/**
 * Return whether a document-level keystroke belongs to the tool mode running in `viewer`.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function modeClaimsKeystroke(viewer, event) {
  if (event.key !== 'Escape') return viewerClaimsKeystroke(viewer, event);
  const target = event.target instanceof Element ? event.target : null;
  const holder = target && findViewerForTarget(target);
  if (holder && holder !== viewer && (holder.scrollContainer?.contains(target) || target.closest('.scribe-cmt-card'))) return false;
  return appClaimsKeystroke(viewer, event);
}

/**
 * Return whether a document-level keystroke belongs to the bookmarks or comments panel of `viewer`.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 * @param {Element} panelElem
 * @param {Element} menuElem - The panel's menu, which is mounted outside it.
 * @returns {boolean}
 */
export function panelClaimsKeystroke(viewer, event, panelElem, menuElem) {
  if (viewer.opt.keyboardScope === 'off') return false;
  const target = event.target instanceof Element ? event.target : null;
  if (panelElem.contains(target) || menuElem.contains(target)) return true;
  if (target?.closest('.scribe-thumb-panel, .scribe-bookmarks-panel, .scribe-comments-panel')) return false;
  return viewerClaimsKeystroke(viewer, event);
}
