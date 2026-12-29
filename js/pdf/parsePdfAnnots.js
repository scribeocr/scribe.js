import {
  resolveArrayValue, parsePdfDate, resolveBoolValue, resolveNameValue, resolveNumValue, resolveIntValue,
  resolveStringValue, parsePdfLiteralString, resolveDictValue, decodePdfString, decodePdfName, scopeDictKeys, bytesToLatin1,
} from './pdfPrimitives.js';
import { resolveItemDest } from './parseOutline.js';
import { tokenizeContentStream } from './contentStream.js';

// Bounding-box size in pixels imposed on a /Text annotation.
// The size is nominal because the marker renders at a fixed on-screen size regardless of the box.
// Shared with the create paths so imported and newly-placed text annotations are one size.
export const TEXT_ANNOT_ICON_PX = 24;

/**
 * @typedef {Object} PdfHighlightRaw
 * @property {number} objNum
 * @property {'Highlight'|'Underline'|'StrikeOut'} subtype - PDF /Subtype: the text-markup kind.
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {number[]|null} quadPoints - /QuadPoints: flat array of 8*N floats, pts, bottom-left origin.
 *   Each quad is listed as the text's upper left, upper right, lower left and lower right, whatever order the file used.
 * @property {[number, number, number]|null} color - /C normalized 0..1, or null if absent.
 * @property {number} opacity - /CA, defaults to 1 when absent.
 * @property {string} comment - /Contents text (UTF-16BE or PDFDocEncoding decoded), '' when absent.
 * @property {string} author - /T text, '' when absent.
 * @property {?string} createdAt - /CreationDate as UTC ISO-8601, null when absent or unparseable.
 * @property {AnnotationReply[]} [replies] - Lifted /IRT reply thread, oldest first.
 */

/**
 * @typedef {Object} PdfShapeRaw
 * @property {number} objNum
 * @property {'Square'|'Circle'|'Line'|'Polygon'|'PolyLine'} subtype - PDF /Subtype: the shape kind.
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {[number, number, number]|null} color - /C stroke color normalized 0..1, or null if absent.
 * @property {[number, number, number]|null} interiorColor - /IC fill color normalized 0..1, or null if absent.
 * @property {number} opacity - /CA, defaults to 1 when absent.
 * @property {number} borderWidth - Border width in pts from /BS /W, or the legacy /Border array, defaulting to 1 when absent.
 * @property {number[]|null} points - /L endpoints in pts for a Line, null otherwise.
 * @property {number[]|null} vertices - /Vertices in pts for a Polygon or PolyLine, null otherwise.
 * @property {string} comment - /Contents text (UTF-16BE or PDFDocEncoding decoded), '' when absent.
 * @property {string} author - /T text, '' when absent.
 * @property {?string} createdAt - /CreationDate as UTC ISO-8601, null when absent or unparseable.
 * @property {AnnotationReply[]} [replies] - Lifted /IRT reply thread, oldest first.
 */

/**
 * Read the decoded PDF string value for `key` from an annotation's scoped key reader.
 * Returns '' when the key is absent.
 * @param {{ keyText: (key: string) => string }} annotKeys
 * @param {string} key - The dict key without the leading slash, e.g. 'Contents' or 'T'.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {string}
 */
function parseAnnotPdfString(annotKeys, key, objCache) {
  return resolveStringValue(annotKeys.keyText(key), key, objCache) ?? '';
}

/**
 * @typedef {Object} PdfFreeTextRaw
 * @property {number} objNum
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {string} contents - /Contents text, '' when absent.
 * @property {number} fontSize - Tf size from /DA, 10 when absent.
 * @property {[number, number, number]|null} textColor - rg fill from /DA normalized 0..1, or null.
 * @property {[number, number, number]|null} fillColor - /C normalized 0..1, or null if absent.
 * @property {number} opacity - /CA, defaults to 1 when absent.
 * @property {AnnotationReply[]} [replies] - Lifted /IRT reply thread, oldest first.
 */

/**
 * @typedef {Object} PdfTextAnnotRaw
 * @property {number} objNum
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {[number, number, number]|null} color - /C normalized 0..1, or null if absent.
 * @property {number} opacity - /CA, defaults to 1 when absent.
 * @property {string} contents - /Contents text, '' when absent.
 * @property {boolean} open - /Open, false when absent.
 * @property {string} iconName - /Name icon, 'Comment' when absent.
 * @property {string} author - /T text, '' when absent.
 * @property {?string} createdAt - /CreationDate as UTC ISO-8601, null when absent or unparseable.
 * @property {AnnotationReply[]} [replies] - Lifted /IRT reply thread, oldest first.
 */

const SHAPE_SUBTYPE_RE = /\/Subtype\s*\/(Square|Circle|Line|Polygon|PolyLine)\b/;

/**
 * Return a shape annotation's border width in points.
 * @param {{ keyText: (key: string) => string }} annotKeys
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {number}
 */
function shapeBorderWidth(annotKeys, objCache) {
  const bs = resolveDictValue(annotKeys.keyText('BS'), 'BS', objCache);
  if (bs) return resolveNumValue(bs, 'W', objCache, 1) ?? 1;
  const border = resolveArrayValue(annotKeys.keyText('Border'), 'Border', objCache);
  const nums = border ? border.trim().split(/\s+/).map(Number) : null;
  return nums && nums.length >= 3 && !Number.isNaN(nums[2]) ? nums[2] : 1;
}

/**
 * Return true when a shape annotation uses only properties and appearance operators the writer can reproduce.
 * @param {string} subtype - The /Subtype name: Square, Circle, Line, Polygon or PolyLine.
 * @param {{ keyText: (key: string) => string, has: (key: string) => boolean }} annotKeys
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {boolean}
 */
function shapeIsReproducible(subtype, annotKeys, objCache) {
  // Cloudy borders (/BE), rect insets (/RD), line endings (/LE), rich-text bodies (/RC), and blend modes (/BM) have no representation in the lifted copy.
  if (['BE', 'RD', 'LE', 'RC', 'BM'].some((key) => annotKeys.has(key))) return false;
  // The writer emits a solid border of one width, so a dashed or non-solid /BS is out of reach.
  const bs = resolveDictValue(annotKeys.keyText('BS'), 'BS', objCache);
  if (bs && (/\/D(?![A-Za-z0-9])/.test(bs) || /\/S\s*\/(?!S\b)/.test(bs))) return false;
  // A legacy /Border array carries its dash pattern in a fourth element.
  const border = resolveArrayValue(annotKeys.keyText('Border'), 'Border', objCache);
  if (border && border.trim() && border.trim().split(/\s+/).length > 3) return false;
  const apDict = resolveDictValue(annotKeys.keyText('AP'), 'AP', objCache);
  if (!apDict) return true;
  const apKeys = scopeDictKeys(apDict);
  if (!apKeys.has('N')) return true;
  // Reject per-state /AP /N subdictionaries, whether inline or an indirect object without /BBox.
  const normalRef = /^<<\s*\/N\s+(\d+)\s+\d+\s+R\s*>>$/.exec(apKeys.keyText('N').trim());
  if (!normalRef) return false;
  const apObjNum = Number(normalRef[1]);
  const apObjText = objCache.getObjectText(apObjNum);
  // A shape whose appearance object is missing is drawn from the properties the writer reproduces.
  if (!apObjText) return true;
  if (!/\/BBox(?![A-Za-z0-9])/.test(apObjText)) return false;
  const apBytes = objCache.getStreamBytes(apObjNum);
  if (!apBytes) return true;
  const icNums = (resolveArrayValue(annotKeys.keyText('IC'), 'IC', objCache) || '').trim().split(/\s+/).map(Number);
  const paintsFill = subtype !== 'Line' && subtype !== 'PolyLine' && icNums.length >= 3 && !icNums.some(Number.isNaN);
  const paintsNothing = !(shapeBorderWidth(annotKeys, objCache) > 0) && !paintsFill;
  let afterName = false;
  for (const token of tokenizeContentStream(bytesToLatin1(apBytes))) {
    if (token.type === 'inlineImage') return false;
    if (token.type !== 'operator') {
      afterName = token.type === 'name';
      continue;
    }
    const op = token.value;
    if (op === 'Do' || op === 'sh' || op === 'Tj' || op === 'TJ' || op === "'" || op === '"') return false;
    // A name operand to scn or SCN selects a pattern.
    if ((op === 'scn' || op === 'SCN') && afterName) return false;
    if (paintsNothing && (op === 'S' || op === 's' || op === 'f' || op === 'F' || op === 'f*' || op === 'B' || op === 'B*' || op === 'b' || op === 'b*')) return false;
    afterName = false;
  }
  return true;
}

/**
 * True when the annotation is one the importer lifts into the editable model rather than passing through.
 * The model re-emits these on export, so the source copy must be dropped or the annotation duplicates each round-trip.
 * @param {string} annotText - The raw annotation object text.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {boolean}
 */
export function annotIsModelManaged(annotText, objCache) {
  const annotKeys = scopeDictKeys(annotText);
  const subtypeText = annotKeys.keyText('Subtype');
  // A pending /Redact counts even when the visibility flags below would hide it: a hidden redaction must still remove its content at export.
  if (/\/Subtype\s*\/Redact\b/.test(subtypeText)) return true;
  // Invisible (bit 1), Hidden (bit 2), or NoView (bit 6).
  const flags = resolveIntValue(annotKeys.keyText('F'), 'F', objCache, 0);
  if (flags & 1 || flags & 2 || flags & 32) return false;
  // /Squiggly is deliberately absent: it stays a passthrough annotation.
  if (/\/Subtype\s*\/(?:Highlight|Underline|StrikeOut)\b/.test(subtypeText) || /\/Subtype\s*\/FreeText\b/.test(subtypeText)) return true;
  const shapeMatch = SHAPE_SUBTYPE_RE.exec(subtypeText);
  if (shapeMatch) return shapeIsReproducible(shapeMatch[1], annotKeys, objCache);
  // Replies (/IRT) are excluded here because they are lifted into their root's thread instead.
  return /\/Subtype\s*\/Text\b/.test(subtypeText) && !annotKeys.has('IRT');
}

const IRT_RE = /\/IRT\s+(\d+)\s+\d+\s+R/;

/**
 * Walk a /Text reply's /IRT chain to its root, flattening nested reply-to-reply chains onto one thread.
 * Null when the annotation is not a reply, or its chain is broken or cyclic.
 * @param {string} annotText
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {?{rootRef: number, rootText: string}}
 */
export function resolveReplyRoot(annotText, objCache) {
  const annotKeys = scopeDictKeys(annotText);
  if (!/\/Subtype\s*\/Text\b/.test(annotKeys.keyText('Subtype'))) return null;
  // /RT /Group marks grouped markup, not a comment thread.
  if (/\/RT\s*\/Group\b/.test(annotKeys.keyText('RT'))) return null;
  // A /State annotation has empty /Contents, so lifting it would create a blank reply.
  if (/\/State\s*\/\w/.test(annotKeys.keyText('State')) || /\/StateModel\s*\/\w/.test(annotKeys.keyText('StateModel'))) return null;
  let irt = IRT_RE.exec(annotKeys.keyText('IRT'));
  if (!irt) return null;
  // The depth cap guards malformed cyclic chains.
  for (let depth = 0; depth < 8; depth++) {
    const ref = Number(irt[1]);
    const text = objCache.getObjectText(ref);
    if (!text) return null;
    const parentIrt = IRT_RE.exec(scopeDictKeys(text).keyText('IRT'));
    if (!parentIrt) return { rootRef: ref, rootText: text };
    irt = parentIrt;
  }
  return null;
}

/**
 * True when the annotation is a comment reply whose thread root is model-managed.
 * The reply is re-emitted with its root on export, so the source copy must be dropped.
 * @param {string} annotText
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {boolean}
 */
export function annotIsLiftedReply(annotText, objCache) {
  const root = resolveReplyRoot(annotText, objCache);
  return !!root && annotIsModelManaged(root.rootText, objCache);
}

/**
 * Find `/Subtype /Popup` object numbers in `annotRefs` whose parent annotation is absent from `annotRefs`.
 * @param {number[]} annotRefs - Annotation object numbers remaining on the page.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {Set<number>}
 */
export function popupRefsWithoutParent(annotRefs, objCache) {
  /** @type {Map<number, number>} */
  const parentByPopup = new Map();
  /** @type {number[]} */
  const popups = [];
  for (const ref of annotRefs) {
    const annotText = objCache.getObjectText(ref);
    if (!annotText) continue;
    const annotKeys = scopeDictKeys(annotText);
    if (/\/Subtype\s*\/Popup\b/.test(annotKeys.keyText('Subtype'))) {
      popups.push(ref);
      const parentMatch = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(annotKeys.keyText('Parent'));
      if (parentMatch) parentByPopup.set(ref, Number(parentMatch[1]));
    } else {
      // Some producers link only from the parent's /Popup entry and omit /Parent on the popup itself.
      const popupMatch = /\/Popup\s+(\d+)\s+\d+\s+R/.exec(annotKeys.keyText('Popup'));
      if (popupMatch && !parentByPopup.has(Number(popupMatch[1]))) parentByPopup.set(Number(popupMatch[1]), ref);
    }
  }
  const present = new Set(annotRefs);
  return new Set(popups.filter((ref) => {
    const parent = parentByPopup.get(ref);
    return parent === undefined || !present.has(parent);
  }));
}

/**
 * True when the annotation is a /Link the importer lifts into the document's annotations.
 * Export drops the source copy of every lifted link, so this verdict must match the parse-side lift.
 * `linkDestInfo` must cover the full source page set, not an export's kept pages, or a lifted link whose target page was deleted resurrects in the output.
 * @param {string} annotText
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {{ nameDests: Map<string, string>, objNumToIndex: Map<number, number> }} linkDestInfo
 * @returns {boolean}
 */
export function linkAnnotIsLifted(annotText, objCache, linkDestInfo) {
  const annotKeys = scopeDictKeys(annotText);
  if (!/\/Subtype\s*\/Link\b/.test(annotKeys.keyText('Subtype'))) return false;
  const flags = resolveIntValue(annotKeys.keyText('F'), 'F', objCache, 0);
  if (flags & 1 || flags & 2 || flags & 32) return false;
  const rectStr = resolveArrayValue(annotKeys.keyText('Rect'), 'Rect', objCache);
  const rect = rectStr ? rectStr.split(/\s+/).map(Number) : [];
  if (rect.length < 4 || rect.slice(0, 4).some(Number.isNaN)) return false;
  if (resolveLinkUri(annotText, objCache)) return true;
  const { dest } = resolveItemDest(annotText, linkDestInfo.nameDests, linkDestInfo.objNumToIndex, objCache);
  return !!dest;
}

/**
 * @typedef {Object} PdfRedactRaw
 * @property {number} objNum
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {number[]|null} quadPoints - /QuadPoints: flat array of 8*N floats, pts, bottom-left origin.
 */

/**
 * @typedef {Object} PdfLinkRaw
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {string} [uri] - URL from the link's /A /URI action; absent for an internal link.
 * @property {string} [annotText] - Raw annotation object text of a non-URI link, for the caller to resolve its /Dest or /GoTo target.
 */

/**
 * Resolve a /Link annotation's target URL, following the /A action whether it is an indirect ref or a dict inline in the annotation.
 * Returns null when there is no /URI action, which is the case for an internal /Dest page jump since that is not a URL.
 * @param {string} annotText
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {?string}
 */
function resolveLinkUri(annotText, objCache) {
  const aText = scopeDictKeys(annotText).keyText('A');
  const refMatch = /\/A\s+(\d+)\s+\d+\s+R/.exec(aText);
  let actionText = refMatch ? objCache.getObjectText(Number(refMatch[1])) : aText;
  if (!actionText) return null;
  // buildLinkAnnotObjects emits /URI as a hex string, so this branch is what makes this library's own exports re-lift.
  const hexMatch = /\/URI\s*<(?!<)([0-9a-fA-F\s]*)>/.exec(actionText);
  if (hexMatch) {
    let hex = hexMatch[1].replace(/\s+/g, '');
    if (hex.length % 2 === 1) hex += '0';
    let uri = '';
    for (let hi = 0; hi < hex.length; hi += 2) uri += String.fromCharCode(parseInt(hex.slice(hi, hi + 2), 16));
    return uri.replace(/\0+$/, '') || null;
  }
  let keyMatch = /\/URI\s*\(/.exec(actionText);
  if (!keyMatch) {
    const uriRef = /\/URI\s+(\d+)\s+\d+\s+R/.exec(actionText);
    const uriText = uriRef ? objCache.getObjectText(Number(uriRef[1])) : null;
    if (!uriText) return null;
    actionText = uriText;
    keyMatch = { index: 0 };
  }
  // A URL can contain balanced unescaped parens, which is legal in a PDF literal string but cannot be matched by a regex.
  const parenOpen = actionText.indexOf('(', keyMatch.index);
  if (parenOpen === -1) return null;
  const bytes = Uint8Array.from(actionText, (c) => c.charCodeAt(0) & 0xFF);
  const { value } = parsePdfLiteralString(bytes, parenOpen);
  let uri = '';
  for (const b of value) uri += String.fromCharCode(b);
  return uri.replace(/\0+$/, '') || null;
}

/**
 * Form-field widget annotation parsed from a page's /Annots.
 * @typedef {Object} PdfWidgetRaw
 * @property {number} objNum
 * @property {number} rootRef - Topmost /Parent object number, or the widget itself when parentless.
 * @property {number} valueRef - Target object number for writing /V.
 *   Points to the nearest level declaring /T, or the widget itself when no level declares /T.
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {?string} ft - /FT, inherited.
 * @property {string} name - Fully-qualified field name, or '(unnamed)' when no level declares /T.
 * @property {?string} value - Decoded /V, or /AS on a /Btn without /V, with an unchecked /Btn normalized to null.
 * @property {boolean} signed
 * @property {number} ff - Field flags (/Ff), inherited.
 * @property {number} flags - Annotation flags (/F).
 * @property {?number} maxLen - /MaxLen, inherited.
 * @property {number} quadding - /Q text alignment, inherited.
 * @property {?string} da - /DA default-appearance string, inherited.
 * @property {?string} onState - Checkbox/radio on-state name.
 * @property {?string[]} options - /Ch option display strings from /Opt, inherited.
 * @property {?number} apRef - Object number of the /AP /N appearance stream for the widget's current state.
 * @property {?Object<string, number>} apStates - State name to stream object number when /AP /N is a per-state dict.
 */

/**
 * @typedef {Object} PdfStampRaw
 * @property {number} objNum
 * @property {[number, number, number, number]} rect - /Rect in pts, bottom-left origin.
 * @property {number} flags - Annotation flags (/F).
 * @property {?string} name - /Name, a standard icon name or the producer's own identifier, with `#xx` escapes decoded. Null when absent.
 * @property {string} subject - /Subj text, '' when absent.
 * @property {string} comment - /Contents text, '' when absent.
 * @property {string} author - /T text, '' when absent.
 * @property {?string} createdAt - /CreationDate as UTC ISO-8601, null when absent or unparseable.
 * @property {?number} popupRef - Object number of the /Popup annotation, null when absent.
 * @property {AnnotationReply[]} [replies] - Lifted /IRT reply thread, oldest first.
 */

/**
 * True when `annotText` is a visible `/Subtype /Stamp` annotation with a normal appearance (`/AP /N`).
 * @param {string} annotText
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {boolean}
 */
function stampIsLiftable(annotText, objCache) {
  const annotKeys = scopeDictKeys(annotText);
  if (!/\/Subtype\s*\/Stamp\b/.test(annotKeys.keyText('Subtype'))) return false;
  const flags = resolveIntValue(annotKeys.keyText('F'), 'F', objCache, 0);
  if (flags & 1 || flags & 2 || flags & 32) return false;
  const apText = resolveDictValue(annotKeys.keyText('AP'), 'AP', objCache);
  return !!apText && scopeDictKeys(apText).has('N');
}

/**
 * Read one entry of an annotation's appearance dictionary.
 * @param {{ keyText: (key: string) => string }} annotKeys
 * @param {'N'|'D'} key
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @returns {{ stream: ?number, states: ?Object<string, number> }} `stream` is the stream's object number, null for a subdictionary.
 *   `states` maps each state name to its stream's object number, null for a stream.
 *   Both are null when the entry is absent or refers to a missing object.
 */
export function readAppearanceEntry(annotKeys, key, objCache) {
  const apText = resolveDictValue(annotKeys.keyText('AP'), 'AP', objCache);
  const entry = apText ? scopeDictKeys(apText).keyText(key) : '';
  const entryText = resolveDictValue(entry, key, objCache);
  if (!entryText) return { stream: null, states: null };
  if (/\/(?:BBox|Length)(?![A-Za-z0-9])/.test(entryText)) {
    const refMatch = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(entry);
    return { stream: refMatch ? Number(refMatch[1]) : null, states: null };
  }
  /** @type {Object<string, number>} */
  const states = {};
  for (const m of entryText.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) states[decodePdfName(m[1])] = Number(m[2]);
  return { stream: null, states };
}

/**
 * Sorts a page's /Annots into the buckets the importer lifts, plus the refs of the remaining visible annotations.
 * Lifting a Widget into `widgets` or a stamp annotation into `stamps` does not remove it from `passthroughRefs`, so its source object still renders and survives export.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {string} pageObjText
 * @returns {{ highlights: PdfHighlightRaw[], freeTexts: PdfFreeTextRaw[], textAnnots: PdfTextAnnotRaw[],
 *   shapes: PdfShapeRaw[], redacts: PdfRedactRaw[], links: PdfLinkRaw[], widgets: PdfWidgetRaw[], stamps: PdfStampRaw[], passthroughRefs: number[] }}
 */
export function extractPdfAnnotations(objCache, pageObjText) {
  /** @type {PdfHighlightRaw[]} */
  const highlights = [];
  /** @type {PdfFreeTextRaw[]} */
  const freeTexts = [];
  /** @type {PdfTextAnnotRaw[]} */
  const textAnnots = [];
  /** @type {PdfShapeRaw[]} */
  const shapes = [];
  /** @type {PdfRedactRaw[]} */
  const redacts = [];
  /** @type {PdfLinkRaw[]} */
  const links = [];
  /** @type {PdfWidgetRaw[]} */
  const widgets = [];
  /** @type {PdfStampRaw[]} */
  const stamps = [];
  /** @type {number[]} */
  const passthroughRefs = [];

  const annotsContent = resolveArrayValue(pageObjText, 'Annots', objCache);
  const annotRefs = annotsContent ? [...annotsContent.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => Number(m[1])) : null;
  if (!annotRefs || annotRefs.length === 0) {
    return {
      highlights, freeTexts, textAnnots, shapes, redacts, links, widgets, stamps, passthroughRefs,
    };
  }

  /** @type {Map<number, Array<{objNum: number, text: string, author: string, createdAt: ?string}>>} */
  const repliesByRoot = new Map();
  /** @type {Set<number>} */
  const liftedRefs = new Set();

  for (const annotRef of annotRefs) {
    const annotText = objCache.getObjectText(annotRef);
    if (!annotText) continue;
    const annotKeys = scopeDictKeys(annotText);

    if (!annotIsModelManaged(annotText, objCache)) {
      // Flags are ignored here: a reply is thread content, not a page icon.
      const root = resolveReplyRoot(annotText, objCache);
      const rootManaged = !!root && annotIsModelManaged(root.rootText, objCache);
      if (root && (rootManaged || stampIsLiftable(root.rootText, objCache))) {
        const creationDateStr = parseAnnotPdfString(annotKeys, 'CreationDate', objCache);
        if (!repliesByRoot.has(root.rootRef)) repliesByRoot.set(root.rootRef, []);
        /** @type {Array<{objNum: number, text: string, author: string, createdAt: ?string}>} */ (repliesByRoot.get(root.rootRef)).push({
          objNum: annotRef,
          text: parseAnnotPdfString(annotKeys, 'Contents', objCache),
          author: parseAnnotPdfString(annotKeys, 'T', objCache),
          createdAt: creationDateStr ? parsePdfDate(creationDateStr) : null,
        });
        // A reply under a stamp annotation keeps its source object, like the annotation it answers, so it falls through to the passthrough set.
        if (rootManaged) {
          liftedRefs.add(annotRef);
          continue;
        }
      }
      const flags = resolveIntValue(annotKeys.keyText('F'), 'F', objCache, 0);

      if (stampIsLiftable(annotText, objCache)) {
        const sRectStr = resolveArrayValue(annotKeys.keyText('Rect'), 'Rect', objCache);
        const sRectNums = sRectStr ? sRectStr.split(/\s+/).map(Number) : [];
        if (sRectNums.length >= 4 && !sRectNums.slice(0, 4).some(Number.isNaN)) {
          // Some producers write /Name as a string.
          const nameToken = resolveNameValue(annotKeys.keyText('Name'), 'Name', objCache);
          const name = nameToken != null ? nameToken.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
            : resolveStringValue(annotKeys.keyText('Name'), 'Name', objCache);
          const popupMatch = /\/Popup\s+(\d+)\s+\d+\s+R/.exec(annotKeys.keyText('Popup'));
          const sCreatedAt = parseAnnotPdfString(annotKeys, 'CreationDate', objCache);
          stamps.push({
            objNum: annotRef,
            rect: [sRectNums[0], sRectNums[1], sRectNums[2], sRectNums[3]],
            flags,
            name: name || null,
            subject: parseAnnotPdfString(annotKeys, 'Subj', objCache),
            comment: parseAnnotPdfString(annotKeys, 'Contents', objCache),
            author: parseAnnotPdfString(annotKeys, 'T', objCache),
            createdAt: sCreatedAt ? parsePdfDate(sCreatedAt) : null,
            popupRef: popupMatch ? Number(popupMatch[1]) : null,
          });
        }
      }

      if (/\/Subtype\s*\/Widget\b/.test(annotKeys.keyText('Subtype'))) {
        try {
          const chainDicts = [annotKeys];
          const chainRefs = [annotRef];
          let curKeys = annotKeys;
          let rootRef = annotRef;
          const visitedParents = new Set([annotRef]);
          for (let depth = 0; depth < 16; depth++) {
            const pm = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(curKeys.keyText('Parent'));
            if (!pm) break;
            const parentNum = Number(pm[1]);
            if (visitedParents.has(parentNum)) break;
            visitedParents.add(parentNum);
            const parentText = objCache.getObjectText(parentNum);
            if (!parentText) break;
            rootRef = parentNum;
            curKeys = scopeDictKeys(parentText);
            chainDicts.push(curKeys);
            chainRefs.push(parentNum);
          }

          let ft = null;
          for (const k of chainDicts) { if (k.has('FT')) { ft = resolveNameValue(k.keyText('FT'), 'FT', objCache); break; } }
          let ff = 0;
          for (const k of chainDicts) { if (k.has('Ff')) { ff = resolveIntValue(k.keyText('Ff'), 'Ff', objCache, 0); break; } }
          let maxLen = null;
          for (const k of chainDicts) { if (k.has('MaxLen')) { maxLen = resolveIntValue(k.keyText('MaxLen'), 'MaxLen', objCache, 0) || null; break; } }
          let quadding = 0;
          for (const k of chainDicts) { if (k.has('Q')) { quadding = resolveIntValue(k.keyText('Q'), 'Q', objCache, 0); break; } }
          let da = null;
          for (const k of chainDicts) { if (k.has('DA')) { da = resolveStringValue(k.keyText('DA'), 'DA', objCache); break; } }
          const nameParts = [];
          // The fully-qualified field name is every level's own /T, root-to-leaf.
          for (const k of chainDicts) { if (k.has('T')) nameParts.push(resolveStringValue(k.keyText('T'), 'T', objCache) || ''); }
          const name = nameParts.length ? nameParts.reverse().join('.') : '(unnamed)';

          const vLevelKeys = chainDicts.find((k) => k.has('V')) || null;
          let value = null;
          let signed = false;
          if (vLevelKeys) {
            const vText = vLevelKeys.keyText('V');
            if (ft === 'Btn') {
              // Apple Preview writes the checked state as a string rather than a name.
              value = resolveNameValue(vText, 'V', objCache) ?? resolveStringValue(vText, 'V', objCache);
            } else if (ft === 'Sig') {
              signed = resolveDictValue(vText, 'V', objCache) !== null;
            } else {
              value = resolveStringValue(vText, 'V', objCache);
              if (value == null && ft === 'Ch') {
                const arr = resolveArrayValue(vText, 'V', objCache);
                if (arr != null) {
                  const parts = [...arr.matchAll(/\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]*>/g)].map((m) => decodePdfString(m[0]));
                  if (parts.length > 0) value = parts.join('; ');
                }
              }
            }
            if (value && value.charCodeAt(0) === 0xfeff) value = value.slice(1);
          }
          if (ft === 'Btn' && (value === 'Off' || value === '')) value = null;

          // Writing /V on a nameless widget kid leaves the field unset, while writing it on a shared /Parent container above /T sets every sibling field.
          let valueRef = annotRef;
          const tIdx = chainDicts.findIndex((k) => k.has('T'));
          if (tIdx >= 0) valueRef = chainRefs[tIdx];

          const normal = readAppearanceEntry(annotKeys, 'N', objCache);
          let onState = null;
          if (ft === 'Btn' && !(ff & 0x10000)) {
            onState = Object.keys(normal.states ?? {}).find((state) => state !== 'Off') ?? null;
            // When a producer such as Apple Preview replaces /N with a single stream, /D can still hold the per-state dictionary.
            if (onState == null) onState = Object.keys(readAppearanceEntry(annotKeys, 'D', objCache).states ?? {}).find((state) => state !== 'Off') ?? value;
            if (onState == null) {
              onState = 'Yes';
              const kids = (ff & 0x8000) && chainDicts[1] ? resolveArrayValue(chainDicts[1].keyText('Kids'), 'Kids', objCache) : null;
              const kidIdx = kids ? [...kids.matchAll(/(\d+)\s+\d+\s+R/g)].findIndex((m) => Number(m[1]) === annotRef) : -1;
              if (kidIdx >= 0) onState = String(kidIdx);
            }
            if (!vLevelKeys) {
              const as = resolveNameValue(annotKeys.keyText('AS'), 'AS', objCache);
              if (as != null && as !== 'Off') value = as;
            }
          }

          let options = null;
          if (ft === 'Ch') {
            const optLevel = chainDicts.find((k) => k.has('Opt'));
            const optArr = optLevel ? resolveArrayValue(optLevel.keyText('Opt'), 'Opt', objCache) : null;
            if (optArr != null) {
              options = [];
              // The last string of an [export, display] pair is the user-visible text.
              for (const m of optArr.matchAll(/\[((?:\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]*>|[^\]])*)\]|\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]*>/g)) {
                let entry = m[0];
                if (m[1] !== undefined) {
                  const strs = [...m[1].matchAll(/\((?:[^()\\]|\\.)*\)|<[0-9A-Fa-f\s]*>/g)];
                  if (strs.length === 0) continue;
                  entry = strs[strs.length - 1][0];
                }
                let s = decodePdfString(entry);
                if (s && s.charCodeAt(0) === 0xfeff) s = s.slice(1);
                options.push(s);
              }
            }
          }

          let apRef = normal.stream;
          if (normal.states) {
            const as = resolveNameValue(annotKeys.keyText('AS'), 'AS', objCache);
            const current = as ?? (ft === 'Btn' ? (value != null && onState != null ? onState : 'Off') : null);
            if (current != null) apRef = normal.states[current] ?? null;
          }

          const wRectStr = resolveArrayValue(annotKeys.keyText('Rect'), 'Rect', objCache);
          const wRectNums = wRectStr ? wRectStr.split(/\s+/).map(Number) : [];
          if (wRectNums.length >= 4 && !wRectNums.slice(0, 4).some(Number.isNaN)) {
            widgets.push({
              objNum: annotRef,
              rootRef,
              valueRef,
              rect: [wRectNums[0], wRectNums[1], wRectNums[2], wRectNums[3]],
              ft,
              name,
              value,
              signed,
              ff,
              flags,
              maxLen,
              quadding,
              da,
              onState,
              options,
              apRef,
              apStates: normal.states,
            });
          }
        } catch { /* skip this malformed widget */ }
      }

      // Of these not-lifted annotations, Invisible/Hidden/NoView are dropped entirely.
      // Every other visible annotation passes through on export unchanged, except lifted /Links, which export drops and re-emits from the document's annotations.
      if (!(flags & 1 || flags & 2 || flags & 32)) {
        passthroughRefs.push(annotRef);
        // Links stay in passthroughRefs as well, so the renderer still paints their source appearance streams.
        if (/\/Subtype\s*\/Link\b/.test(annotKeys.keyText('Subtype'))) {
          const linkUri = resolveLinkUri(annotText, objCache);
          const linkRectStr = resolveArrayValue(annotKeys.keyText('Rect'), 'Rect', objCache);
          const linkRect = linkRectStr ? linkRectStr.split(/\s+/).map(Number) : [];
          if (linkRect.length >= 4 && !linkRect.slice(0, 4).some(Number.isNaN)) {
            /** @type {[number, number, number, number]} */
            const rect = [linkRect[0], linkRect[1], linkRect[2], linkRect[3]];
            if (linkUri) links.push({ rect, uri: linkUri });
            else links.push({ rect, annotText });
          }
        }
      }
      continue;
    }

    liftedRefs.add(annotRef);
    const subtypeText = annotKeys.keyText('Subtype');
    const isFreeText = /\/Subtype\s*\/FreeText\b/.test(subtypeText);
    const isTextAnnot = /\/Subtype\s*\/Text\b/.test(subtypeText);
    const isRedact = /\/Subtype\s*\/Redact\b/.test(subtypeText);

    const rectStr = resolveArrayValue(annotKeys.keyText('Rect'), 'Rect', objCache);
    const rectNums = rectStr ? rectStr.split(/\s+/).map(Number) : [];
    const rectValid = rectNums.length >= 4 && !rectNums.slice(0, 4).some(Number.isNaN);
    // A /Text annotation tolerates a missing/invalid rect (defaulted below) so a model-managed one is never silently lost.
    if (!rectValid && !isTextAnnot) continue;
    /** @type {[number, number, number, number]} */
    const rect = rectValid ? [rectNums[0], rectNums[1], rectNums[2], rectNums[3]] : [0, 0, TEXT_ANNOT_ICON_PX, TEXT_ANNOT_ICON_PX];

    if (isRedact) {
      // Appearance entries (/IC, /RO, /OverlayText) are ignored because the applied redaction always paints an opaque black box.
      const rQpStr = resolveArrayValue(annotKeys.keyText('QuadPoints'), 'QuadPoints', objCache);
      redacts.push({ objNum: annotRef, rect, quadPoints: rQpStr ? rQpStr.split(/\s+/).map(Number) : null });
      continue;
    }

    const cStr = resolveArrayValue(annotKeys.keyText('C'), 'C', objCache);
    const cNums = cStr ? cStr.split(/\s+/).map(Number) : null;
    /** @type {[number, number, number]|null} */
    const color = cNums && cNums.length >= 3 && !cNums.some(Number.isNaN)
      ? [cNums[0], cNums[1], cNums[2]] : null;

    const opacity = resolveNumValue(annotKeys.keyText('CA'), 'CA', objCache, 1);

    const shapeMatch = SHAPE_SUBTYPE_RE.exec(subtypeText);
    if (shapeMatch) {
      const icStr = resolveArrayValue(annotKeys.keyText('IC'), 'IC', objCache);
      const icNums = icStr ? icStr.split(/\s+/).map(Number) : null;
      const lStr = resolveArrayValue(annotKeys.keyText('L'), 'L', objCache);
      const vStr = resolveArrayValue(annotKeys.keyText('Vertices'), 'Vertices', objCache);
      const shapeCreatedAt = parseAnnotPdfString(annotKeys, 'CreationDate', objCache);
      shapes.push({
        objNum: annotRef,
        subtype: /** @type {'Square'|'Circle'|'Line'|'Polygon'|'PolyLine'} */ (shapeMatch[1]),
        rect,
        color,
        interiorColor: icNums && icNums.length >= 3 && !icNums.some(Number.isNaN)
          ? [icNums[0], icNums[1], icNums[2]] : null,
        opacity,
        borderWidth: shapeBorderWidth(annotKeys, objCache),
        points: lStr ? lStr.split(/\s+/).map(Number) : null,
        vertices: vStr ? vStr.split(/\s+/).map(Number) : null,
        comment: parseAnnotPdfString(annotKeys, 'Contents', objCache),
        author: parseAnnotPdfString(annotKeys, 'T', objCache),
        createdAt: shapeCreatedAt ? parsePdfDate(shapeCreatedAt) : null,
      });
      continue;
    }

    if (isFreeText) {
      const da = resolveStringValue(annotKeys.keyText('DA'), 'DA', objCache) ?? '';
      const tfMatch = /([\d.]+)\s+Tf/.exec(da);
      const rgMatch = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/.exec(da);
      freeTexts.push({
        objNum: annotRef,
        rect,
        contents: parseAnnotPdfString(annotKeys, 'Contents', objCache),
        fontSize: tfMatch ? Number(tfMatch[1]) : 10,
        textColor: rgMatch ? [Number(rgMatch[1]), Number(rgMatch[2]), Number(rgMatch[3])] : null,
        fillColor: color,
        opacity,
      });
      continue;
    }

    if (isTextAnnot) {
      const creationDateStr = parseAnnotPdfString(annotKeys, 'CreationDate', objCache);
      textAnnots.push({
        objNum: annotRef,
        rect,
        color,
        opacity,
        contents: parseAnnotPdfString(annotKeys, 'Contents', objCache),
        open: resolveBoolValue(annotKeys.keyText('Open'), 'Open', objCache, false),
        iconName: resolveNameValue(annotKeys.keyText('Name'), 'Name', objCache) || 'Comment',
        author: parseAnnotPdfString(annotKeys, 'T', objCache),
        createdAt: creationDateStr ? parsePdfDate(creationDateStr) : null,
      });
      continue;
    }

    const qpStr = resolveArrayValue(annotKeys.keyText('QuadPoints'), 'QuadPoints', objCache);
    // Writers list a quad's points in different orders: upper edge first, lower edge first, or around the perimeter.
    // In each, text reads from the first point to the second (ISO 32000-2, 12.5.6.10).
    /** @type {?number[]} */
    let quadPoints = null;
    if (qpStr) {
      const raw = qpStr.split(/\s+/).map(Number);
      quadPoints = [];
      for (let qi = 0; qi + 7 < raw.length; qi += 8) {
        const [x1, y1, x2, y2, x3, y3, x4, y4] = raw.slice(qi, qi + 8);
        // Joined in sequence, the points cross between 2-3 and 4-1 when point 3 lies at point 1's end of the text, and do not when the quad is listed around its perimeter.
        const side23 = (x3 - x2) * (y4 - y2) - (y3 - y2) * (x4 - x2);
        const side23b = (x3 - x2) * (y1 - y2) - (y3 - y2) * (x1 - x2);
        const side41 = (x1 - x4) * (y2 - y4) - (y1 - y4) * (x2 - x4);
        const side41b = (x1 - x4) * (y3 - y4) - (y1 - y4) * (x3 - x4);
        const crosses = side23 * side23b < 0 && side41 * side41b < 0;
        const [ax, ay, bx, by] = crosses ? [x3, y3, x4, y4] : [x4, y4, x3, y3];
        // Text is not mirrored, so the second edge lies above the first when it is to the left of the reading direction.
        const above = (x2 - x1) * (ay - y1) - (y2 - y1) * (ax - x1);
        if (!(Math.abs(above) + Math.abs((x2 - x1) * (by - y1) - (y2 - y1) * (bx - x1)) > 1e-6)) continue;
        if (above > 0) quadPoints.push(ax, ay, bx, by, x1, y1, x2, y2);
        else quadPoints.push(x1, y1, x2, y2, ax, ay, bx, by);
      }
    }

    const subtypeMatch = /\/Subtype\s*\/(Underline|StrikeOut)\b/.exec(subtypeText);
    const createdAtStr = parseAnnotPdfString(annotKeys, 'CreationDate', objCache);
    highlights.push({
      objNum: annotRef,
      subtype: subtypeMatch ? /** @type {'Underline'|'StrikeOut'} */ (subtypeMatch[1]) : 'Highlight',
      rect,
      quadPoints,
      color,
      opacity,
      comment: parseAnnotPdfString(annotKeys, 'Contents', objCache),
      author: parseAnnotPdfString(annotKeys, 'T', objCache),
      createdAt: createdAtStr ? parsePdfDate(createdAtStr) : null,
    });
  }

  if (repliesByRoot.size > 0) {
    for (const raws of [highlights, freeTexts, textAnnots, shapes, stamps]) {
      for (const raw of raws) {
        const found = repliesByRoot.get(raw.objNum);
        if (!found) continue;
        found.sort((a, b) => {
          const da = a.createdAt || '';
          const db = b.createdAt || '';
          if (da !== db) return da < db ? -1 : 1;
          // Object order breaks date ties and orders undated replies.
          return a.objNum - b.objNum;
        });
        raw.replies = found.map((r) => {
          /** @type {AnnotationReply} */
          const reply = { text: r.text };
          if (r.author) reply.author = r.author;
          if (r.createdAt) reply.createdAt = r.createdAt;
          return reply;
        });
      }
    }
  }

  const orphanPopups = popupRefsWithoutParent(annotRefs.filter((ref) => !liftedRefs.has(ref)), objCache);

  return {
    highlights, freeTexts, textAnnots, shapes, redacts, links, widgets, stamps, passthroughRefs: passthroughRefs.filter((ref) => !orphanPopups.has(ref)),
  };
}

/**
 * Convert a user-space /Redact annotation to pixel-space redaction marks: one per quad, or one from /Rect when there are no QuadPoints, all sharing the given group id.
 * @param {PdfRedactRaw} raw
 * @param {{ scale: number, visualHeightPts: number, initialCtm: number[], groupId: string }} transform
 * @returns {AnnotationRedact[]}
 */
export function pdfRedactToAnnotations(raw, transform) {
  const {
    scale, visualHeightPts, initialCtm, groupId,
  } = transform;
  const mapPoint = (x, y) => {
    const cx = initialCtm[0] * x + initialCtm[2] * y + initialCtm[4];
    const cy = initialCtm[1] * x + initialCtm[3] * y + initialCtm[5];
    return { x: cx * scale, y: (visualHeightPts - cy) * scale };
  };
  /** @param {Array<{x: number, y: number}>} corners @returns {bbox} */
  const bboxFromCorners = (corners) => {
    let left = Infinity; let right = -Infinity; let top = Infinity; let bottom = -Infinity;
    for (const c of corners) {
      if (c.x < left) left = c.x;
      if (c.x > right) right = c.x;
      if (c.y < top) top = c.y;
      if (c.y > bottom) bottom = c.y;
    }
    return {
      left, top, right, bottom,
    };
  };
  /** @type {AnnotationRedact[]} */
  const out = [];
  if (raw.quadPoints && raw.quadPoints.length >= 8) {
    for (let qi = 0; qi + 7 < raw.quadPoints.length; qi += 8) {
      const corners = [
        mapPoint(raw.quadPoints[qi], raw.quadPoints[qi + 1]),
        mapPoint(raw.quadPoints[qi + 2], raw.quadPoints[qi + 3]),
        mapPoint(raw.quadPoints[qi + 4], raw.quadPoints[qi + 5]),
        mapPoint(raw.quadPoints[qi + 6], raw.quadPoints[qi + 7]),
      ];
      out.push({ type: 'redact', bbox: bboxFromCorners(corners), groupId });
    }
    return out;
  }
  const corners = [
    mapPoint(raw.rect[0], raw.rect[1]),
    mapPoint(raw.rect[2], raw.rect[1]),
    mapPoint(raw.rect[0], raw.rect[3]),
    mapPoint(raw.rect[2], raw.rect[3]),
  ];
  out.push({ type: 'redact', bbox: bboxFromCorners(corners), groupId });
  return out;
}

/**
 * Convert a PDF user-space highlight to the pixel-space `AnnotationHighlight` shape.
 * @param {PdfHighlightRaw} raw
 * @param {{ scale: number, visualHeightPts: number, initialCtm: number[], groupId: string }} transform
 * @returns {AnnotationHighlight}
 */
export function pdfHighlightToAnnotation(raw, transform) {
  const {
    scale, visualHeightPts, initialCtm, groupId,
  } = transform;

  // `initialCtm` bakes in any /Rotate, so the Y-flip is against the post-rotate visual height.
  const mapPoint = (x, y) => {
    const cx = initialCtm[0] * x + initialCtm[2] * y + initialCtm[4];
    const cy = initialCtm[1] * x + initialCtm[3] * y + initialCtm[5];
    return { x: cx * scale, y: (visualHeightPts - cy) * scale };
  };

  const bboxFromCorners = (corners) => {
    let left = Infinity; let right = -Infinity;
    let top = Infinity; let bottom = -Infinity;
    for (const c of corners) {
      if (c.x < left) left = c.x;
      if (c.x > right) right = c.x;
      if (c.y < top) top = c.y;
      if (c.y > bottom) bottom = c.y;
    }
    return {
      left, top, right, bottom,
    };
  };

  // /Rect — apply full transform to all 4 corners, take bbox of the result.
  const rectCorners = [
    mapPoint(raw.rect[0], raw.rect[1]),
    mapPoint(raw.rect[2], raw.rect[1]),
    mapPoint(raw.rect[0], raw.rect[3]),
    mapPoint(raw.rect[2], raw.rect[3]),
  ];
  const bbox = bboxFromCorners(rectCorners);

  /** @type {number[][]} */
  const quadCorners = [];
  if (raw.quadPoints) {
    for (let qi = 0; qi + 7 < raw.quadPoints.length; qi += 8) {
      const quad = [];
      for (let k = 0; k < 8; k += 2) {
        const p = mapPoint(raw.quadPoints[qi + k], raw.quadPoints[qi + k + 1]);
        quad.push(p.x, p.y);
      }
      quadCorners.push(quad);
    }
  }

  const color = raw.color || [1, 1, 0];
  const hex = `#${color.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0')).join('')}`;

  /** @type {AnnotationHighlight} */
  const annot = {
    type: raw.subtype === 'Underline' ? 'underline' : (raw.subtype === 'StrikeOut' ? 'strikeout' : 'highlight'),
    bbox,
    color: hex,
    opacity: raw.opacity,
    groupId,
  };
  if (raw.comment) annot.comment = raw.comment;
  if (raw.author) annot.author = raw.author;
  if (raw.createdAt) annot.createdAt = raw.createdAt;
  if (raw.replies && raw.replies.length > 0) annot.replies = raw.replies;
  if (quadCorners.length > 0) annot.quadCorners = quadCorners;
  return annot;
}

/**
 * Convert a PDF user-space FreeText annotation to the pixel-space
 * `AnnotationFreeText` shape used by `scribe.data.annotations.pages[i]`.
 * Coordinate handling matches `pdfHighlightToAnnotation`.
 * `fontSize` is scaled into the same pixel frame as the bbox, which the writer reverses on export.
 *
 * @param {PdfFreeTextRaw} raw
 * @param {{ scale: number, visualHeightPts: number, initialCtm: number[] }} transform
 * @returns {AnnotationFreeText}
 */
export function pdfFreeTextToAnnotation(raw, transform) {
  const { scale, visualHeightPts, initialCtm } = transform;

  const mapPoint = (x, y) => {
    const cx = initialCtm[0] * x + initialCtm[2] * y + initialCtm[4];
    const cy = initialCtm[1] * x + initialCtm[3] * y + initialCtm[5];
    return { x: cx * scale, y: (visualHeightPts - cy) * scale };
  };

  const corners = [
    mapPoint(raw.rect[0], raw.rect[1]),
    mapPoint(raw.rect[2], raw.rect[1]),
    mapPoint(raw.rect[0], raw.rect[3]),
    mapPoint(raw.rect[2], raw.rect[3]),
  ];
  let left = Infinity; let right = -Infinity;
  let top = Infinity; let bottom = -Infinity;
  for (const c of corners) {
    if (c.x < left) left = c.x;
    if (c.x > right) right = c.x;
    if (c.y < top) top = c.y;
    if (c.y > bottom) bottom = c.y;
  }

  const toHex = (rgb) => `#${rgb.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0')).join('')}`;

  /** @type {AnnotationFreeText} */
  const annot = {
    type: 'freetext',
    bbox: {
      left, top, right, bottom,
    },
    contents: raw.contents,
    // fontSize is a vertical distance, so like the rect corners it scales by the page CTM's vertical magnitude.
    // hypot(ctm[2], ctm[3]) gives that magnitude even on rotated pages, where ctm[3] alone would be 0.
    fontSize: raw.fontSize * scale * Math.hypot(initialCtm[2], initialCtm[3]),
    textColor: toHex(raw.textColor || [0, 0, 0]),
    opacity: raw.opacity,
  };
  if (raw.fillColor) annot.fillColor = toHex(raw.fillColor);
  if (raw.replies && raw.replies.length > 0) annot.replies = raw.replies;
  return annot;
}

/**
 * Convert a PDF user-space /Text annotation to the pixel-space `AnnotationText` model.
 * Maps the /Rect corners like `pdfHighlightToAnnotation`, then imposes a fixed icon size on the top-left
 * (a point icon's source rect size is not meaningful and varies wildly between producers).
 * @param {PdfTextAnnotRaw} raw
 * @param {{ scale: number, visualHeightPts: number, initialCtm: number[] }} transform
 * @returns {AnnotationText}
 */
export function pdfTextAnnotToAnnotation(raw, transform) {
  const { scale, visualHeightPts, initialCtm } = transform;
  const mapPoint = (x, y) => {
    const cx = initialCtm[0] * x + initialCtm[2] * y + initialCtm[4];
    const cy = initialCtm[1] * x + initialCtm[3] * y + initialCtm[5];
    return { x: cx * scale, y: (visualHeightPts - cy) * scale };
  };
  const corners = [
    mapPoint(raw.rect[0], raw.rect[1]),
    mapPoint(raw.rect[2], raw.rect[1]),
    mapPoint(raw.rect[0], raw.rect[3]),
    mapPoint(raw.rect[2], raw.rect[3]),
  ];
  let left = Infinity;
  let top = Infinity;
  for (const c of corners) {
    if (c.x < left) left = c.x;
    if (c.y < top) top = c.y;
  }

  /** @type {AnnotationText} */
  const annot = {
    type: 'text',
    bbox: {
      left, top, right: left + TEXT_ANNOT_ICON_PX, bottom: top + TEXT_ANNOT_ICON_PX,
    },
    comment: raw.contents,
    open: raw.open,
  };
  if (raw.color) {
    annot.color = `#${raw.color.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0')).join('')}`;
  }
  if (raw.author) annot.author = raw.author;
  if (raw.createdAt) annot.createdAt = raw.createdAt;
  if (raw.replies && raw.replies.length > 0) annot.replies = raw.replies;
  return annot;
}

/**
 * Convert a PDF user-space shape annotation to the pixel-space `AnnotationShape` model.
 *
 * @param {PdfShapeRaw} raw
 * @param {{ scale: number, visualHeightPts: number, initialCtm: number[] }} transform
 * @returns {AnnotationShape}
 */
export function pdfShapeToAnnotation(raw, transform) {
  const { scale, visualHeightPts, initialCtm } = transform;

  const mapPoint = (x, y) => {
    const cx = initialCtm[0] * x + initialCtm[2] * y + initialCtm[4];
    const cy = initialCtm[1] * x + initialCtm[3] * y + initialCtm[5];
    return { x: cx * scale, y: (visualHeightPts - cy) * scale };
  };
  const toHex = (rgb) => `#${rgb.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0')).join('')}`;

  /** @type {AnnotationShapeStyle} */
  const style = {
    borderColor: toHex(raw.color || [0, 0, 0]),
    opacity: raw.opacity,
    // The stroke is a distance, so it scales into the bbox's pixel frame like a FreeText font size.
    borderWidth: raw.borderWidth * scale * Math.hypot(initialCtm[2], initialCtm[3]),
  };
  if (raw.interiorColor) style.fillColor = toHex(raw.interiorColor);
  if (raw.comment) style.comment = raw.comment;
  if (raw.author) style.author = raw.author;
  if (raw.createdAt) style.createdAt = raw.createdAt;
  if (raw.replies && raw.replies.length > 0) style.replies = raw.replies;

  // The writer re-emits this geometry, so falling back to the bbox would flatten a line or polygon onto the rectangle that bounds it.
  if (raw.subtype === 'Line' && raw.points && raw.points.length >= 4) {
    const a = mapPoint(raw.points[0], raw.points[1]);
    const b = mapPoint(raw.points[2], raw.points[3]);
    return { ...style, type: 'line', points: [a.x, a.y, b.x, b.y] };
  }
  if ((raw.subtype === 'Polygon' || raw.subtype === 'PolyLine') && raw.vertices && raw.vertices.length >= 4) {
    const vertices = [];
    for (let i = 0; i + 1 < raw.vertices.length; i += 2) {
      const p = mapPoint(raw.vertices[i], raw.vertices[i + 1]);
      vertices.push(p.x, p.y);
    }
    return { ...style, type: raw.subtype === 'Polygon' ? 'polygon' : 'polyline', vertices };
  }

  // The writer pads /Rect outward by the border width, so undo that here or every round-trip grows the box.
  // It stays in points because /Rect has not been mapped into the pixel frame yet.
  const inset = raw.borderWidth;
  const corners = [
    mapPoint(raw.rect[0] + inset, raw.rect[1] + inset),
    mapPoint(raw.rect[2] - inset, raw.rect[1] + inset),
    mapPoint(raw.rect[0] + inset, raw.rect[3] - inset),
    mapPoint(raw.rect[2] - inset, raw.rect[3] - inset),
  ];
  let left = Infinity; let right = -Infinity;
  let top = Infinity; let bottom = -Infinity;
  for (const c of corners) {
    if (c.x < left) left = c.x;
    if (c.x > right) right = c.x;
    if (c.y < top) top = c.y;
    if (c.y > bottom) bottom = c.y;
  }
  return {
    ...style,
    type: raw.subtype === 'Circle' ? 'circle' : 'square',
    bbox: {
      left, top, right, bottom,
    },
  };
}
