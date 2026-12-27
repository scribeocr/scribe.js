import ocr, { parIsFurniture } from '../objects/ocrObjects.js';
import {
  calcBboxUnion, calcLang, cleanFamilyName, mean50, round3, round6,
} from '../utils/miscUtils.js';
import {
  findXrefOffset, parseXref, getPageObjects, getPageContentStream, getPageContentStreams, findFormXObjects, parseFormBBox, parseFormMatrix, findRootObjNum,
  parseHiddenOCMCNames,
} from './parsePdfUtils.js';
import { resolveItemDest, buildNameDests, setDestYFrac } from './parseOutline.js';
import {
  bytesToLatin1, extractDict, decodePdfName, matMul, decodeTextCodes, resolveNumValue, findTopLevelKeyIndex,
} from './pdfPrimitives.js';
import { formatPdfNumber, serializeContentToken, tokenizeContentStream } from './contentStream.js';
import { applyTextPatchRecords, patchPageContents } from './textPatch.js';
import { isFullPageImage, FULL_PAGE_IMAGE_MIN } from './ocrPageSelection.js';
import { layoutFieldValue } from './formFieldLayout.js';
import { ObjectCache } from './objectCache.js';

import {
  parsePageFonts, glyphInkBox, glyphOutlineEmpty, zeroAdvanceGlyphSpan, verticalGlyphMetrics,
} from './fonts/parsePdfFonts.js';
import { parsePagePaths } from './parsePdfPaths.js';
import { detectTableRegions, NUM_TOKEN_RE } from './detectPdfTables.js';
import {
  extractPdfAnnotations, pdfHighlightToAnnotation, pdfFreeTextToAnnotation, pdfTextAnnotToAnnotation, pdfShapeToAnnotation, pdfRedactToAnnotations,
} from './parsePdfAnnots.js';
import { cmykToRgb, parseTintColorSpace, tintComponentsToRGB } from './pdfColorFunctions.js';
import { assignParagraphs } from '../utils/reflowPars.js';
import { analyzeLayout } from '../import/analyzeLayout.js';
import { assignPageLineNums } from '../import/assignPageLineNums.js';
import { buildStructElemMap, resolveStructElems, docAuthoredByWord } from './structTree.js';
import { buildOutlineHeadingIndex } from './outlineIndex.js';

/** @typedef {import('./parsePdfUtils.js').PDFToken} PDFToken */
/** @typedef {import('../objects/ocrObjects.js').OcrPage} OcrPage */
import {
  LayoutDataTable, LayoutDataColumn, LayoutDataTablePage, calcTableBbox,
} from '../objects/layoutObjects.js';
import { extractTextFromTables } from '../extractTables.js';
import { substituteFaceResourceEntries } from './substituteFaces.js';

// Above this size a page skips path parsing, which disables table detection, underline detection, and the path-edit inventory (the page reports path-ineligible).
// Path rendering is unaffected.
const GRAPHICS_HEAVY_STREAM_BYTES = 2_000_000;

// A glyph-op map tracks clips, so it needs the path and clip operators textOnly drops.
/**
 * @param {string} streamText
 * @param {?GlyphOpMap} glyphOpMap
 */
const textPassTokenizerOpts = (streamText, glyphOpMap) => (!glyphOpMap && streamText.length > GRAPHICS_HEAVY_STREAM_BYTES ? { textOnly: true } : null);

/** Per-page token budget for re-reading Form XObjects after their first draw. */
const REPEAT_FORM_TOKEN_BUDGET = 2_000_000;
/** Fixed token overhead charged for each repeat Form XObject draw. */
const REPEAT_FORM_DRAW_TOKENS = 50;

/**
 * Cached stream and resource data for a Form XObject, shared across its draws on a page.
 * `extGStates` caches the parsed state maps without (`[0]`) and with (`[1]`) paint keys.
 * @typedef {{
 *   objText: string, text: string, tokens: Array<PDFToken>, showsText: boolean, hasForms: boolean,
 *   fonts: Map<string, object>, colorSpaces: Map<string, {nInputs: number, tint: object}>, matrix: number[],
 *   extGStates: [?Map<string, ExtGStatePaint>, ?Map<string, ExtGStatePaint>],
 *   bbox?: ?[number, number, number, number],
 * }} ParsedForm
 */

/**
 * Per-page state for walking Form XObject draws.
 * `open` holds object numbers on the active recursion branch.
 * `drawn` holds object numbers already read on the page.
 * @typedef {{ open: Set<number>, drawn: Set<number>, repeatTokens: number, forms: Map<number, ?ParsedForm> }} FormWalk
 */

// A filter miss means the exact map or ring lookup behind it would also miss.
// A filter hit can be a false positive, so it must fall through to that lookup.
let dedupFilterBits = 20;
let dedupFilterMask = (1 << dedupFilterBits) - 1;
class PresenceFilter {
  constructor() {
    this.slots = new Uint16Array(1 << dedupFilterBits);
    this.gen = 0;
  }

  /** Resize the slot table to match `dedupFilterBits`. */
  resize() {
    if (this.slots.length === 1 << dedupFilterBits) return;
    this.slots = new Uint16Array(1 << dedupFilterBits);
    this.gen = 0;
  }

  next() {
    this.gen++;
    if (this.gen > 65535) { this.slots.fill(0); this.gen = 1; }
  }

  /** @param {number} h */
  has(h) { return this.slots[h] === this.gen; }

  /** @param {number} h */
  add(h) { this.slots[h] = this.gen; }
}
/** @type {?PresenceFilter} */
let dedupBucketFilter = null;
/** @type {?PresenceFilter} */
let dedupTmFilter = null;
const dedupHash = (a, b, c) => (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791)) & dedupFilterMask;
/**
 * Grow the deduplication presence filters to fit the page's glyph count.
 * Each filter is capped at 2^22 slots (8 MB) because larger tables measured slower, with extra cache misses costing more than the lookups avoided.
 * @param {number} glyphCount
 */
function sizeDedupFilters(glyphCount) {
  let bits = 20;
  while ((1 << bits) < glyphCount * 8 && bits < 22) bits++;
  if (bits === dedupFilterBits) return;
  dedupFilterBits = bits;
  dedupFilterMask = (1 << bits) - 1;
  if (dedupBucketFilter) dedupBucketFilter.resize();
  if (dedupTmFilter) dedupTmFilter.resize();
}
const SAME_TM_LOOKBACK = 500;
const sameTmRing = new Float64Array(SAME_TM_LOOKBACK);
let anchorBaselineScratch = new Float64Array(512);
let bucketCellKeys = new Float64Array(0);
let bucketCellGens = new Uint16Array(0);
let bucketCellHeads = new Int32Array(0);
let bucketCellTails = new Int32Array(0);
let bucketNextGlyph = new Int32Array(0);
let bucketTableGen = 0;

// Glyphs of one font share these fontInfo objects, so never mutate a glyph's fontInfo.
/** @type {WeakMap<object, Array<object|undefined>>} */
const fontInfoVariants = new WeakMap();
/**
 * @param {any} font
 * @param {boolean} boldExtra
 * @param {boolean} italicExtra
 */
function fontInfoFor(font, boldExtra, italicExtra) {
  const build = () => ({
    baseName: font.baseName,
    bold: font.bold || boldExtra,
    italic: font.italic || italicExtra,
    smallCaps: font.smallCaps,
    familyName: font.familyName,
    ascent: font.ascent,
    descent: font.descent,
  });
  if (!font || typeof font !== 'object') return build();
  let variants = fontInfoVariants.get(font);
  if (!variants) { variants = [undefined, undefined, undefined, undefined]; fontInfoVariants.set(font, variants); }
  const slot = (boldExtra ? 2 : 0) + (italicExtra ? 1 : 0);
  let info = variants[slot];
  if (!info) { info = build(); variants[slot] = info; }
  return info;
}

/**
 * Empty a reusable operand stack in place.
 * Use this instead of `stack.length = 0`, which makes V8 drop the backing store and reallocate it on the next push.
 * @param {Array<any>} stack
 */
function clearStack(stack) {
  while (stack.length > 0) stack.pop();
}

// A page whose grouped path placements exceed this cap reports path-ineligible instead of exposing a partial inventory.
// Designed reports measure ~650 placements per page and chart pages ~1,250, so real documents fit under it.
const PATH_PLACEMENT_CAP = 2000;

// Inline and illustrative marked-content tags (/Span, /Figure, /Artifact) are excluded: they do not mark paragraph boundaries.
const STRUCTURAL_MC_TAGS = new Set(['P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LBody', 'Lbl', 'LI', 'Title', 'Caption', 'BlockQuote', 'Note', 'TOCI', 'Reference', 'Quote', 'Code']);

/** Min height, in pt, for a vector path or image strip to count as glyph-like. */
const PATH_TEXT_H_MIN = 3;
/** Max height, in pt, for a vector path or image strip to count as glyph-like. */
const PATH_TEXT_H_MAX = 80;

/**
 * Normalize a PDF color to [r,g,b] in 0-1 for cross-color-space comparison.
 * @param {number[]} c
 */
export function colorToRgb(c) {
  if (c.length === 1) return [c[0], c[0], c[0]];
  if (c.length === 3) return [c[0], c[1], c[2]];
  if (c.length === 4) {
    const [r, g, b] = cmykToRgb(c[0], c[1], c[2], c[3]);
    return [r / 255, g / 255, b / 255];
  }
  return null;
}

/**
 * Format an [r,g,b] (0..1) tuple as a lowercase '#rrggbb' hex string.
 * @param {number[]} rgb
 */
export function rgbToHex(rgb) {
  /** @param {number} x */
  const clamp = (x) => Math.max(0, Math.min(255, Math.round(x * 255)));
  /** @param {number} x */
  const hex = (x) => clamp(x).toString(16).padStart(2, '0');
  return `#${hex(rgb[0])}${hex(rgb[1])}${hex(rgb[2])}`;
}

/**
 * @typedef {{ fillAlpha: ?number, softMask?: ?boolean, blendNormal?: ?boolean, overprint?: ?boolean }} ExtGStatePaint
 *   What one ExtGState dictionary sets of the state that decides whether a paint is opaque.
 *   A null or absent field leaves that state as it was.
 */

/**
 * Parse the ExtGState dictionary from a page (or Form XObject) /Resources entry,
 * returning a map of GS name → { fillAlpha }.
 * @param {string} containerObjText
 * @param {ObjectCache} objCache
 * @param {boolean} [paint] - Also read the soft mask, blend mode and overprint each entry sets.
 */
function parseFillAlphaExtGStates(containerObjText, objCache, paint = false) {
  /** @type {Map<string, ExtGStatePaint>} */
  const states = new Map();

  let resourcesText = containerObjText;
  const resRefMatch = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(containerObjText);
  if (resRefMatch) {
    const resObj = objCache.getObjectText(Number(resRefMatch[1]));
    if (resObj) resourcesText = resObj;
  }

  const gsStart = resourcesText.indexOf('/ExtGState');
  if (gsStart === -1) return states;

  let gsDictText;
  const afterGs = resourcesText.substring(gsStart + 10).trim();
  if (afterGs.startsWith('<<')) {
    gsDictText = extractDict(resourcesText, gsStart + 10 + resourcesText.substring(gsStart + 10).indexOf('<<'));
  } else {
    const gsRefMatch = /^(\d+)\s+\d+\s+R/.exec(afterGs);
    if (gsRefMatch) {
      const gsObj = objCache.getObjectText(Number(gsRefMatch[1]));
      if (gsObj) gsDictText = gsObj;
    }
  }
  if (!gsDictText) return states;

  let i = 2;
  while (i < gsDictText.length) {
    if (gsDictText[i] !== '/') { i++; continue; }
    let j = i + 1;
    while (j < gsDictText.length && !/[\s/<>[\]]/.test(gsDictText[j])) j++;
    const gsName = gsDictText.substring(i + 1, j);
    while (j < gsDictText.length && /\s/.test(gsDictText[j])) j++;
    let gsBody;
    if (gsDictText.startsWith('<<', j)) {
      gsBody = extractDict(gsDictText, j);
      i = j + gsBody.length;
    } else {
      const refMatch = /^(\d+)\s+\d+\s+R/.exec(gsDictText.substring(j));
      if (refMatch) {
        const refObj = objCache.getObjectText(Number(refMatch[1]));
        gsBody = refObj || '';
        i = j + refMatch[0].length;
      } else {
        i = j + 1;
        continue;
      }
    }
    const ca = resolveNumValue(gsBody, 'ca', objCache, Number.NaN);
    /** @type {ExtGStatePaint} */
    const state = { fillAlpha: Number.isNaN(ca) ? null : ca };
    if (paint) {
      const blend = /\/BM\s*\[?\s*\/(\w+)/.exec(gsBody);
      // An `OP` entry sets the non-stroking overprint too when the dictionary has no `op`.
      const overprint = /\/op\s+(true|false)\b/.exec(gsBody) || /\/OP\s+(true|false)\b/.exec(gsBody);
      state.softMask = /\/SMask\b/.test(gsBody) ? !/\/SMask\s*\/None\b/.test(gsBody) : null;
      state.blendNormal = blend ? blend[1] === 'Normal' || blend[1] === 'Compatible' : null;
      state.overprint = overprint ? overprint[1] === 'true' : null;
    }
    states.set(gsName, state);
  }
  return states;
}

const SYMBOL_FONT_RE = /^(?:Webdings|Wingdings|ZapfDingbats|Dingbats|Symbol|SymbolMT|Quivira)(?:[-\s].*)?$/i;

/**
 * @param {{ familyName?: string, symbolicFlag?: boolean } | null | undefined} fontInfo
 */
function isSymbolFont(fontInfo) {
  if (!fontInfo) return false;
  return SYMBOL_FONT_RE.test(fontInfo.familyName || '');
}

const SYMBOL_CHAR_RE = /[•‣⁃∙─-➿]/;

function isSymbolChar(text = '') {
  return text.length > 0 && SYMBOL_CHAR_RE.test(text);
}

// Fonts used essentially only for mathematics: TeX Computer Modern and Latin Modern math faces, the AMS, Euler, and formal-script alphabets, MathTime, MathJax, and OpenType "...Math" families.
// Text Computer Modern faces (CMR, CMBX, CMTI) are deliberately not matched: they set ordinary TeX prose, which must not read as math.
// baseName is already subset-prefix-stripped upstream, so the anchored test works.
const MATH_FONT_RE = /^(?:CM(?:MI|SY|EX)|lm(?:mi|sy|ex)|MS[AB]M|EUF[MB]|EUS[MB]|RSFS|MT(?:MI|SY|EX))|MathJax|[A-Za-z]*Math\b/i;

// Unicode near-exclusive to mathematics: the Mathematical Operators, Miscellaneous Mathematical Symbols-A/B, and Supplemental Operators blocks, the math alphanumerics, and math letterlike symbols.
// Prose-common symbols (plus-minus, degree, section, dashes, primes) and Greek are deliberately excluded, since both are routine in ordinary text.
const MATH_CHAR_RE = /[ℂℏℑℕ℘ℚℜℝℤℵ∀-⋿⟀-⟯⦀-⧿⨀-⫿\u{1D400}-\u{1D7FF}]/u;

/** @type {WeakMap<object, boolean>} */
const mathFontCache = new WeakMap();
/** @type {WeakMap<object, boolean>} */
const symbolFontCache = new WeakMap();

/** @param {PositionedChar} ch */
function isMathFontChar(ch) {
  const font = ch._font;
  if (!font || typeof font !== 'object') return MATH_FONT_RE.test(ch.fontInfo.baseName || '');
  let hit = mathFontCache.get(font);
  if (hit === undefined) {
    hit = MATH_FONT_RE.test(ch.fontInfo.baseName || '');
    mathFontCache.set(font, hit);
  }
  return hit;
}

/** @param {PositionedChar} ch */
function isSymbolFontChar(ch) {
  const font = ch._font;
  if (!font || typeof font !== 'object') return isSymbolFont(ch.fontInfo);
  let hit = symbolFontCache.get(font);
  if (hit === undefined) {
    hit = isSymbolFont(ch.fontInfo);
    symbolFontCache.set(font, hit);
  }
  return hit;
}

/**
 * @param {string} text
 */
function isRadicalText(text) {
  if (text.length !== 1) return false;
  const cc = text.charCodeAt(0);
  return cc === 0x221A || cc === 0x221B || cc === 0x221C;
}

const BULLET_CHAR_RE = /[·•‣⁃∙■-◿・]/;

function isBulletChar(text = '') {
  return text.length > 0 && BULLET_CHAR_RE.test(text);
}

/**
 * @param {Array<PDFToken>} tokens
 * @param {Map<string, { objNum: number }>} formXObjects
 * @param {number[]} initialCtm
 * @param {{ tc: number, tw: number, tl: number, tz: number, trise: number, artifact?: boolean }} [initialTextState]
 */
function findDoOperators(tokens, formXObjects, initialCtm, initialTextState) {
  const doOps = [];
  let ctm = initialCtm.slice();
  const ctmStack = [];
  const operandStack = [];
  let tc = initialTextState ? initialTextState.tc : 0;
  let tw = initialTextState ? initialTextState.tw : 0;
  let tl = initialTextState ? initialTextState.tl : 0;
  let tz = initialTextState ? initialTextState.tz : 100;
  let trise = initialTextState ? initialTextState.trise : 0;
  // Track /Artifact marked-content spans so a Form XObject invoked inside one inherits the furniture flag (matching executeTextOperators).
  /** @type {Array<boolean>} */
  const mcStack = [];
  let artifactDepth = (initialTextState && initialTextState.artifact) ? 1 : 0;
  /** @type {Array<{ ctm: number[], tc: number, tw: number, tl: number, tz: number, trise: number }>} */
  const gsStack = [];

  // for...of can allocate an iterator result object per token, which adds up on pages with millions of tokens.
  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti];
    if (tok.type !== 'operator') {
      operandStack.push(tok);
      continue;
    }
    switch (tok.value) {
      case 'BDC':
      case 'BMC': {
        const tagTok = operandStack[0];
        const isArtifact = !!(tagTok && tagTok.type === 'name' && tagTok.value === 'Artifact');
        mcStack.push(isArtifact);
        if (isArtifact) artifactDepth++;
        break;
      }
      case 'EMC': {
        const wasArtifact = mcStack.pop();
        if (wasArtifact && artifactDepth > 0) artifactDepth--;
        break;
      }
      case 'q':
        ctmStack.push(ctm.slice());
        gsStack.push({
          ctm: ctm.slice(), tc, tw, tl, tz, trise,
        });
        break;
      case 'Q':
        if (ctmStack.length > 0) ctm = ctmStack.pop();
        if (gsStack.length > 0) {
          const saved = /** @type {NonNullable<ReturnType<typeof gsStack.pop>>} */ (gsStack.pop());
          tc = saved.tc; tw = saved.tw; tl = saved.tl; tz = saved.tz; trise = saved.trise;
        }
        break;
      case 'cm':
        if (operandStack.length >= 6) {
          const n = operandStack.length;
          ctm = matMul([operandStack[n - 6].value, operandStack[n - 5].value, operandStack[n - 4].value, operandStack[n - 3].value, operandStack[n - 2].value, operandStack[n - 1].value], ctm);
        }
        break;
      case 'Tc':
        if (operandStack.length >= 1) tc = operandStack[operandStack.length - 1].value;
        break;
      case 'Tw':
        if (operandStack.length >= 1) tw = operandStack[operandStack.length - 1].value;
        break;
      case 'TL':
        if (operandStack.length >= 1) tl = operandStack[operandStack.length - 1].value;
        break;
      case 'Tz':
        if (operandStack.length >= 1) tz = operandStack[operandStack.length - 1].value;
        break;
      case 'Ts':
        if (operandStack.length >= 1) trise = operandStack[operandStack.length - 1].value;
        break;
      case 'TD':
        // TD also sets leading: -ty.
        if (operandStack.length >= 2) tl = -operandStack[operandStack.length - 1].value;
        break;
      case 'Do':
        if (operandStack.length >= 1) {
          const name = operandStack[operandStack.length - 1].value;
          if (formXObjects.has(name)) {
            doOps.push({
              name,
              ctm: ctm.slice(),
              textState: {
                tc, tw, tl, tz, trise, artifact: artifactDepth > 0,
              },
            });
          }
        }
        break;
      default:
        break;
    }
    clearStack(operandStack);
  }

  return doOps;
}

/**
 * Parse the Separation/DeviceN color space entries of a page or Form XObject /Resources dict.
 * These are the spaces a text fill color can select via `cs` + `scn`.
 * @param {string} containerObjText
 * @param {ObjectCache} objCache
 * @returns {Map<string, {nInputs: number, tint: object}>}
 */
function parseTextColorSpaces(containerObjText, objCache) {
  const map = new Map();
  let resourcesText = null;
  const resRefMatch = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(containerObjText);
  if (resRefMatch) {
    resourcesText = objCache.getObjectText(Number(resRefMatch[1])) || null;
  } else {
    const resIdx = containerObjText.indexOf('/Resources');
    if (resIdx !== -1) {
      const dictStart = containerObjText.indexOf('<<', resIdx);
      if (dictStart !== -1) resourcesText = extractDict(containerObjText, dictStart);
    }
  }
  if (!resourcesText) return map;
  // Nested Shading/Pattern dicts carry their own /ColorSpace keys.
  const resBody = resourcesText.startsWith('<<') ? resourcesText.slice(2) : resourcesText;
  const csIdx = findTopLevelKeyIndex(resBody, '/ColorSpace');
  if (csIdx === -1) return map;
  let csDictText = null;
  const afterCs = resBody.substring(csIdx + 11).trim();
  if (afterCs.startsWith('<<')) {
    csDictText = extractDict(resBody, csIdx + 11 + resBody.substring(csIdx + 11).indexOf('<<'));
  } else {
    const refMatch = /^(\d+)\s+\d+\s+R/.exec(afterCs);
    if (refMatch) csDictText = objCache.getObjectText(Number(refMatch[1]));
  }
  if (!csDictText) return map;
  /** @param {string} name @param {?string} csText */
  const addEntry = (name, csText) => {
    if (!csText || !/\/(Separation|DeviceN)\b/.test(csText)) return;
    const tint = parseTintColorSpace(csText, objCache);
    if (tint && tint.tintFn) map.set(name, { nInputs: tint.nInputs, tint });
  };
  for (const m of csDictText.matchAll(/\/([^\s/<>[\]]+)\s+(\d+)\s+\d+\s+R/g)) {
    addEntry(m[1], objCache.getObjectText(Number(m[2])));
  }
  // A Separation/DeviceN array nests its alternate space, as in `[/Separation /Black [/ICCBased 27 0 R] 28 0 R]`, so the entry runs to the balanced close bracket.
  // Stopping at the first one drops the tint function that follows it.
  for (const m of csDictText.matchAll(/\/([^\s/<>[\]]+)\s*\[/g)) {
    const arrStart = m.index + m[0].length - 1;
    let depth = 0;
    let arrEnd = -1;
    for (let i = arrStart; i < csDictText.length; i++) {
      if (csDictText[i] === '[') depth++;
      else if (csDictText[i] === ']') {
        depth--;
        if (depth === 0) {
          arrEnd = i + 1;
          break;
        }
      }
    }
    if (arrEnd > 0) addEntry(m[1], csDictText.substring(arrStart, arrEnd));
  }
  return map;
}

/**
 * The bounds of a rectangle after a matrix maps its corners, as `[x0, y0, x1, y1]`.
 * @param {number[]} rect - `[x0, y0, x1, y1]`
 * @param {number[]} m
 * @returns {number[]}
 */
function transformedRectBounds(rect, m) {
  const xs = [];
  const ys = [];
  for (const [x, y] of [[rect[0], rect[1]], [rect[2], rect[1]], [rect[2], rect[3]], [rect[0], rect[3]]]) {
    xs.push(m[0] * x + m[2] * y + m[4]);
    ys.push(m[1] * x + m[3] * y + m[5]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * The intersection of two regions, where null stands for no bound.
 * @param {?number[]} a
 * @param {?number[]} b
 * @returns {?number[]}
 */
function intersectRects(a, b) {
  if (!a) return b ? b.slice() : null;
  if (!b) return a.slice();
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

/**
 * Whether a matrix maps an upright rectangle to an upright rectangle.
 * @param {number[]} m
 */
function uprightMatrix(m) {
  const straight = Math.abs(m[0]) + Math.abs(m[3]);
  const crossed = Math.abs(m[1]) + Math.abs(m[2]);
  return crossed < 1e-3 * straight || straight < 1e-3 * crossed;
}

/**
 * Mark as invisible every glyph of one content stream that lies under an opaque full-page image the same stream paints after it.
 * Such text is an OCR layer drawn with ordinary attributes, which the producer hid by painting the page scan over it.
 * An image counts when it alone is certain to paint at least `FULL_PAGE_IMAGE_MIN` of the page.
 * When the stream's paints are walked, each record of `dos` learns whether its operator paints opaquely.
 * @param {Array<PositionedChar>} chars - The glyphs the stream itself drew, in stream order.
 * @param {Array<StreamDo>} dos - The stream's `Do` operators as its executor recorded them.
 * @param {Array<PDFToken>} tokens - The stream's tokens, with their path and clip operators.
 * @param {number[]} initialCtm - The matrix the stream starts under.
 * @param {Map<string, ExtGStatePaint>|undefined} extGStates - The stream's graphics states, read with their paint entries.
 * @param {string} containerObjText - The page or form whose resources name the stream's XObjects.
 * @param {ObjectCache} objCache
 * @param {number[]} pageBox - The page's box in the page frame, `[0, 0, width, height]` in points.
 * @param {number} scale - Page pixels per point.
 * @param {Map<string, number>} images - The container's image XObjects, as name -> object number.
 * @param {?(() => boolean)} paintsOpaquely - Tells whether the stream's own `Do` and every `Do` above it paint opaquely.
 *   Null when the walk runs only for a form of the stream to learn how its `Do` paints.
 */
function hideCharsUnderFullPageImage(chars, dos, tokens, initialCtm, extGStates, containerObjText, objCache, pageBox, scale, images, paintsOpaquely) {
  const minArea = FULL_PAGE_IMAGE_MIN * pageBox[2] * pageBox[3];
  // The area a paint is certain to reach under the clips in force, which only a clip made of one upright rectangle narrows exactly.
  let clip = pageBox;
  if (paintsOpaquely) {
    let firstShown = 0;
    while (firstShown < chars.length && chars[firstShown].invisible) firstShown += 1;
    const mayCover = dos.some((record) => {
      if (record.charsBefore <= firstShown || !images.has(record.name)) return false;
      const placed = /** @type {number[]} */ (intersectRects(pageBox, transformedRectBounds([0, 0, 1, 1], record.ctm)));
      return placed[0] < placed[2] && placed[1] < placed[3] && (placed[2] - placed[0]) * (placed[3] - placed[1]) >= minArea;
    });
    if (!mayCover || !paintsOpaquely()) return;
    // A form's paints start inside its box, and nowhere for certain when that box lands rotated or skewed.
    const formBox = parseFormBBox(containerObjText, objCache);
    if (formBox) clip = /** @type {number[]} */ (intersectRects(pageBox, uprightMatrix(initialCtm) ? transformedRectBounds(formBox, initialCtm) : [0, 0, 0, 0]));
  }
  const offOCGs = objCache.getOffOCGs();
  const hiddenOC = offOCGs.size > 0 ? parseHiddenOCMCNames(containerObjText, objCache, offOCGs) : null;

  let ctm = initialCtm;
  let fillAlpha = 1;
  let softMask = false;
  let blendNormal = true;
  let overprint = false;
  let tr = 0;
  /** @type {Array<{ ctm: number[], clip: number[], fillAlpha: number, softMask: boolean, blendNormal: boolean, overprint: boolean, tr: number }>} */
  const gsStack = [];
  /** @type {?number[]} */
  let rectPath = null;
  let pathOther = false;
  let pendingClip = false;
  let textClip = false;
  /** @type {Array<boolean>} */
  const mcHidden = [];
  let hiddenDepth = 0;
  /** @type {Array<PDFToken>} */
  const operandStack = [];
  let doIdx = 0;
  /** @type {Array<{ area: number[], charsBefore: number }>} */
  const fullImages = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'operator') {
      operandStack.push(tok);
      continue;
    }
    switch (tok.value) {
      case 'q':
        gsStack.push({
          ctm, clip, fillAlpha, softMask, blendNormal, overprint, tr,
        });
        break;
      case 'Q': {
        const saved = gsStack.pop();
        if (saved) {
          ctm = saved.ctm;
          clip = saved.clip;
          fillAlpha = saved.fillAlpha;
          softMask = saved.softMask;
          blendNormal = saved.blendNormal;
          overprint = saved.overprint;
          tr = saved.tr;
        }
        break;
      }
      case 'cm':
        if (operandStack.length >= 6) {
          const n = operandStack.length;
          ctm = matMul([operandStack[n - 6].value, operandStack[n - 5].value, operandStack[n - 4].value, operandStack[n - 3].value, operandStack[n - 2].value, operandStack[n - 1].value], ctm);
        }
        break;
      case 'gs': {
        const nameTok = operandStack[operandStack.length - 1];
        const entry = extGStates && nameTok && nameTok.type === 'name' ? extGStates.get(nameTok.value) : undefined;
        if (!entry) {
          // A state the resources do not list may set any of these, so nothing painted under it is taken as opaque.
          softMask = true;
        } else {
          if (entry.fillAlpha !== null) fillAlpha = entry.fillAlpha;
          if (entry.softMask !== null && entry.softMask !== undefined) softMask = entry.softMask;
          if (entry.blendNormal !== null && entry.blendNormal !== undefined) blendNormal = entry.blendNormal;
          if (entry.overprint !== null && entry.overprint !== undefined) overprint = entry.overprint;
        }
        break;
      }
      case 'Tr':
        if (operandStack.length >= 1) tr = operandStack[operandStack.length - 1].value;
        break;
      case 'Tj': case 'TJ': case "'": case '"':
        if (tr >= 4) textClip = true;
        break;
      case 'ET':
        // An image painted through a clip of glyph outlines draws those glyphs, so nothing it paints is certain to hide what lies under it.
        if (textClip) clip = [0, 0, 0, 0];
        textClip = false;
        break;
      case 'BDC': case 'BMC': {
        const tagTok = operandStack[0];
        const propsTok = operandStack[1];
        // An optional-content span names its layer through the resources' property list, and one that names it any other way counts as switched off.
        const hidden = !!hiddenOC && !!tagTok && tagTok.type === 'name' && tagTok.value === 'OC'
          && !(propsTok && propsTok.type === 'name' && !hiddenOC.has(propsTok.value));
        mcHidden.push(hidden);
        if (hidden) hiddenDepth += 1;
        break;
      }
      case 'EMC':
        if (mcHidden.pop()) hiddenDepth -= 1;
        break;
      case 'm': case 'l': case 'c': case 'v': case 'y':
        pathOther = true;
        break;
      case 're':
        if (rectPath || pathOther || operandStack.length < 4 || !uprightMatrix(ctm)) {
          pathOther = true;
        } else {
          const n = operandStack.length;
          const x = operandStack[n - 4].value; const y = operandStack[n - 3].value; const w = operandStack[n - 2].value; const h = operandStack[n - 1].value;
          rectPath = transformedRectBounds([x, y, x + w, y + h], ctm);
        }
        break;
      case 'W': case 'W*':
        pendingClip = true;
        break;
      case 'n': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': case 'S': case 's':
        if (pendingClip) clip = rectPath && !pathOther ? /** @type {number[]} */ (intersectRects(clip, rectPath)) : [0, 0, 0, 0];
        pendingClip = false;
        rectPath = null;
        pathOther = false;
        break;
      case 'Do': {
        const record = dos[doIdx];
        if (record && record.tokIdx === i) {
          doIdx += 1;
          record.opaque = fillAlpha === 1 && !softMask && blendNormal && !overprint && hiddenDepth === 0;
          const imageObjNum = images.get(record.name);
          if (paintsOpaquely && record.opaque && imageObjNum !== undefined && record.charsBefore > 0 && uprightMatrix(ctm)) {
            const area = /** @type {number[]} */ (intersectRects(clip, transformedRectBounds([0, 0, 1, 1], ctm)));
            if (area[0] < area[2] && area[1] < area[3] && (area[2] - area[0]) * (area[3] - area[1]) >= minArea
              && !/\/ImageMask\s+true|\/SMask\b|\/Mask\b|\/SMaskInData\s+[12]|\/OC\b/.test(objCache.getObjectText(imageObjNum) || '')) {
              fullImages.push({ area, charsBefore: record.charsBefore });
            }
          }
        }
        break;
      }
      default:
        break;
    }
    clearStack(operandStack);
  }

  for (const image of fullImages) {
    for (let ci = 0; ci < image.charsBefore; ci++) {
      const ch = chars[ci];
      if (ch.invisible) continue;
      // The test point is the middle of the glyph's advance, a third of its size above the baseline.
      const mag = Math.hypot(ch.dirX, ch.dirY) || 1;
      const ux = ch.dirX / mag;
      const uy = ch.dirY / mag;
      const px = (ch.x + ux * (ch.inkLeft + ch.inkRight) / 2 + uy * ch.fontSize * 0.3) / scale;
      const py = pageBox[3] - (ch.y + uy * (ch.inkLeft + ch.inkRight) / 2 - ux * ch.fontSize * 0.3) / scale;
      if (px >= image.area[0] && px <= image.area[2] && py >= image.area[1] && py <= image.area[3]) ch.invisible = true;
    }
  }
}

/**
 * Recursively extract text from Form XObjects referenced by Do operators.
 * With `underImage`, the container's own glyphs first take the test for text under a full-page image.
 * @param {string} containerObjText
 * @param {Array<PDFToken>} containerTokens
 * @param {Map} parentFonts
 * @param {number} scale
 * @param {number} pageHeightPts
 * @param {number[]} containerCtm
 * @param {ObjectCache} objCache
 * @param {FormWalk} formWalk
 * @param {Map<string, ExtGStatePaint>} [parentExtGStates]
 * @param {{ tc: number, tw: number, tl: number, tz: number, trise: number }} [parentTextState]
 * @param {Map<string, {nInputs: number, tint: object}>} [parentColorSpaces]
 * @param {?GlyphOpMap} [glyphOpMap]
 * @param {?Array<ContentEdit>} [records] - The page's edit records.
 * @param {string} [pathPrefix] - The name path of the enclosing form plus a slash, empty at page level.
 * @param {?Array<StreamDo>} [containerDos] - The container's `Do` operators as its executor recorded them, given with a glyph-op map or `underImage`.
 * @param {?{ pageBox: number[], chars: Array<PositionedChar>, paintsOpaquely: () => boolean }} [underImage] - Given when the container's stream takes the test for text under a full-page image.
 *   It holds the page's box in the page frame, the glyphs the container's own stream drew, and whether the container's `Do` and every `Do` above it paint opaquely.
 * @param {boolean} [containerShared] - Whether the container, or a form above it, is drawn more than once under one name.
 */
function extractFormXObjectText(containerObjText, containerTokens, parentFonts, scale, pageHeightPts, containerCtm,
  objCache, formWalk, parentExtGStates, parentTextState, parentColorSpaces, glyphOpMap = null, records = null, pathPrefix = '', containerDos = null, underImage = null,
  containerShared = false) {
  const chars = [];
  /** @type {?Map<string, number>} */
  const images = underImage && containerDos && containerDos.length > 0 ? new Map() : null;
  const formXObjects = findFormXObjects(containerObjText, objCache, images || undefined);
  if (underImage && containerDos && images) {
    hideCharsUnderFullPageImage(
      underImage.chars, containerDos, containerTokens, containerCtm, parentExtGStates, containerObjText, objCache, underImage.pageBox, scale, images, underImage.paintsOpaquely,
    );
  }
  if (formXObjects.size === 0) return chars;

  const doOps = findDoOperators(containerTokens, formXObjects, containerCtm, parentTextState);
  /** @type {Map<string, number>} */
  const drawsByName = new Map();
  for (const doOp of doOps) drawsByName.set(doOp.name, (drawsByName.get(doOp.name) || 0) + 1);
  // Both walks list the container's Do operators in stream order, so each form's record is the next one of its name.
  let doCursor = 0;
  for (const doOp of doOps) {
    /** @type {?StreamDo} */
    let doRecord = null;
    if (containerDos) {
      while (doCursor < containerDos.length && containerDos[doCursor].name !== doOp.name) doCursor += 1;
      if (doCursor < containerDos.length) doRecord = containerDos[doCursor];
      doCursor += 1;
    }
    const form = formXObjects.get(doOp.name);
    if (formWalk.open.has(form.objNum)) continue;

    let parsed = formWalk.forms.get(form.objNum);
    if (parsed === undefined) {
      parsed = null;
      const objText = objCache.getObjectText(form.objNum);
      const bytes = objText ? objCache.getStreamBytes(form.objNum) : null;
      if (objText && bytes) {
        const text = bytesToLatin1(bytes);
        const tokens = tokenizeContentStream(text, textPassTokenizerOpts(text, glyphOpMap));
        parsed = {
          objText,
          text,
          tokens,
          showsText: tokens.some((t) => t.type === 'operator' && (t.value === 'Tj' || t.value === 'TJ' || t.value === '\'' || t.value === '"')),
          hasForms: findFormXObjects(objText, objCache).size > 0,
          fonts: parsePageFonts(objText, objCache),
          colorSpaces: parseTextColorSpaces(objText, objCache),
          matrix: parseFormMatrix(objText, objCache),
          extGStates: [null, null],
        };
      }
      formWalk.forms.set(form.objNum, parsed);
    }
    // A form with no text to give is skipped before the budget is charged, or a page that draws one tens of thousands of times would spend it all on nothing.
    if (!parsed || (!parsed.showsText && !parsed.hasForms)) continue;
    if (formWalk.drawn.has(form.objNum)) {
      const cost = parsed.tokens.length + REPEAT_FORM_DRAW_TOKENS;
      if (formWalk.repeatTokens < cost) continue;
      formWalk.repeatTokens -= cost;
    } else {
      formWalk.drawn.add(form.objNum);
    }

    const formPath = `${pathPrefix}${doOp.name}`;
    const formStream = { kind: /** @type {'form'} */ ('form'), path: formPath };
    // A patch record names a stream by its path, so only the unpatched text and its tokens are the same for every draw.
    const formPatched = glyphOpMap || (records && records.length > 0) ? applyTextPatchRecords(parsed.text, records, formStream) : null;
    const formContentStream = formPatched ? formPatched.text : parsed.text;
    const formTokens = formContentStream === parsed.text
      ? parsed.tokens
      : tokenizeContentStream(formContentStream, textPassTokenizerOpts(formContentStream, glyphOpMap));
    const mergedFonts = new Map([...parentFonts, ...parsed.fonts]);
    // A stream over the size limit is tokenized without the clip operators the test needs.
    const formMayTakeTest = !!underImage && !!doRecord && formContentStream.length <= GRAPHICS_HEAVY_STREAM_BYTES;
    let formExtGStates = parsed.extGStates[formMayTakeTest ? 1 : 0];
    if (!formExtGStates) {
      formExtGStates = parseFillAlphaExtGStates(parsed.objText, objCache, formMayTakeTest);
      parsed.extGStates[formMayTakeTest ? 1 : 0] = formExtGStates;
    }
    const mergedExtGStates = formExtGStates.size > 0
      ? new Map([...(parentExtGStates || []), ...formExtGStates])
      : parentExtGStates;
    const mergedColorSpaces = parsed.colorSpaces.size > 0
      ? new Map([...(parentColorSpaces || []), ...parsed.colorSpaces])
      : parentColorSpaces;
    const formCtm = matMul(parsed.matrix, doOp.ctm);
    /** @type {?number[]} */
    let formVisible = null;
    if (glyphOpMap) {
      if (parsed.bbox === undefined) parsed.bbox = parseFormBBox(parsed.objText, objCache);
      const { bbox } = parsed;
      const visibleAtDo = doRecord ? doRecord.visible : null;
      formVisible = bbox ? intersectRects(visibleAtDo, transformedRectBounds(bbox, formCtm)) : visibleAtDo;
      glyphOpMap.stream = formStream;
      glyphOpMap.streams.push({
        stream: glyphOpMap.stream,
        text: formContentStream,
        tokens: formTokens,
        segments: /** @type {NonNullable<typeof formPatched>} */ (formPatched).segments,
        fonts: mergedFonts,
        extGStates: mergedExtGStates,
        colorSpaces: mergedColorSpaces,
        dos: [],
      });
    }
    const formEntry = glyphOpMap ? glyphOpMap.streams[glyphOpMap.streams.length - 1] : null;
    /** @type {?Array<StreamDo>} */
    const formDos = formEntry ? formEntry.dos : (formMayTakeTest ? [] : null);
    formWalk.open.add(form.objNum);
    const formChars = executeTextOperators(
      formTokens, mergedFonts, scale, pageHeightPts, formCtm, mergedExtGStates, doOp.textState, mergedColorSpaces, glyphOpMap, formVisible, formDos,
    );
    // Text patches target a form by resource-name path, so only draws sharing a name share a patch target.
    const sharedStream = containerShared || /** @type {number} */ (drawsByName.get(doOp.name)) > 1;
    if (sharedStream) for (let ci = 0; ci < formChars.length; ci++) formChars[ci].sharedStream = true;
    /** @type {?{ pageBox: number[], chars: Array<PositionedChar>, paintsOpaquely: () => boolean }} */
    let formUnderImage = null;
    if (formMayTakeTest && underImage && containerDos && images && doRecord && formDos && formDos.length > 0) {
      formUnderImage = {
        pageBox: underImage.pageBox,
        chars: formChars,
        paintsOpaquely: () => {
          // A walk of the container's paints sets `opaque` on every record, so an unset one means none has run.
          if (doRecord.opaque === undefined) {
            hideCharsUnderFullPageImage(
              underImage.chars, containerDos, containerTokens, containerCtm, parentExtGStates, containerObjText, objCache, underImage.pageBox, scale, images, null,
            );
          }
          return doRecord.opaque === true && underImage.paintsOpaquely();
        },
      };
    }
    for (let ci = 0; ci < formChars.length; ci++) chars.push(formChars[ci]);

    // Recurse into nested form XObjects within this form's content stream.
    if (parsed.hasForms || formUnderImage) {
      const nestedChars = extractFormXObjectText(
        parsed.objText, formTokens, mergedFonts, scale, pageHeightPts, formCtm, objCache, formWalk, mergedExtGStates, doOp.textState, mergedColorSpaces,
        glyphOpMap, records, `${formPath}/`, formDos, formUnderImage, sharedStream,
      );
      for (let ci = 0; ci < nestedChars.length; ci++) chars.push(nestedChars[ci]);
    }
    formWalk.open.delete(form.objNum);
  }

  return chars;
}

/**
 * @typedef {{ printable: number, printableVis: number, pua: number, control: number, controlVis: number, visibleAll: number,
 *   longestBrokenRun: number, printableVisNonBroken: number, bodyReadableChars: number, mathFontGlyphs: number, mathCharGlyphs: number }} CharStats
 */

/**
 * Categorize positioned characters for type-detection scoring.
 * The tallies from `longestBrokenRun` on are counted only when the body band is given, and are 0 otherwise.
 * @param {Array<PositionedChar>} chars
 * @param {number} [bodyTop] - Top of the band `bodyReadableChars` counts in.
 * @param {number} [bodyBottom] - Bottom of that band.
 * @returns {CharStats}
 */
function scorePageChars(chars, bodyTop, bodyBottom) {
  let printable = 0;
  let printableVis = 0;
  let pua = 0;
  let control = 0;
  let controlVis = 0;
  let visibleAll = 0;
  const tally = bodyTop !== undefined;
  let longestBrokenRun = 0;
  let brokenRun = 0;
  let printableVisNonBroken = 0;
  let bodyReadableChars = 0;
  let mathFontGlyphs = 0;
  let mathCharGlyphs = 0;
  let runFont = null;
  let runBroken = false;
  /** @type {boolean|undefined} */
  let runMathFont;
  for (let chI = 0; chI < chars.length; chI++) {
    const ch = chars[chI];
    const codePoint = ch.text.codePointAt(0);
    const unmapped = codePoint === 0xFFFD;
    if (tally) {
      const font = ch._font;
      if (font !== runFont) {
        runFont = font;
        runBroken = brokenToUnicodeFont(font);
        runMathFont = undefined;
      }
      if (runBroken || unmapped) {
        brokenRun++;
        if (brokenRun > longestBrokenRun) longestBrokenRun = brokenRun;
      } else {
        brokenRun = 0;
      }
    }
    if (codePoint === undefined) continue;
    const readable = tally && !runBroken && !unmapped && !ch.invisible;
    if (readable) {
      // Without a font object, isMathFontChar tests the glyph's own baseName.
      if (runMathFont === undefined || !runFont || typeof runFont !== 'object') runMathFont = isMathFontChar(ch);
      if (runMathFont) mathFontGlyphs++;
      // The pattern matches nothing below U+2102.
      if ((codePoint >= 0x2102 || ch.text.length !== 1) && MATH_CHAR_RE.test(ch.text)) mathCharGlyphs++;
    }
    if (unmapped) {
      // Count U+FFFD in pua so callers treat unmapped glyphs like private-use glyphs and keep them out of the printable tally.
      pua++;
      if (!ch.invisible) visibleAll++;
    } else if ((codePoint >= 33 && codePoint <= 127) || (codePoint >= 161 && !(codePoint >= 0xE000 && codePoint <= 0xF8FF))) {
      printable++;
      if (!ch.invisible) {
        printableVis++;
        visibleAll++;
        if (readable) {
          printableVisNonBroken++;
          if (ch.y >= bodyTop && ch.y <= /** @type {number} */ (bodyBottom)) bodyReadableChars++;
        }
      }
    } else if (codePoint >= 0xE000 && codePoint <= 0xF8FF) {
      pua++;
      if (!ch.invisible) visibleAll++;
    } else if (codePoint < 32) {
      control++;
      if (!ch.invisible) { controlVis++; visibleAll++; }
    }
  }
  return {
    printable, printableVis, pua, control, controlVis, visibleAll, longestBrokenRun, printableVisNonBroken, bodyReadableChars, mathFontGlyphs, mathCharGlyphs,
  };
}

/**
 * Determine PDF type from per-page character statistics.
 * @param {Array<{ invisibleTextChars: number, printableVis: number, control: number, controlVis: number }>} pageStats
 * @param {number} pageCount
 */
export function determinePdfType(pageStats, pageCount) {
  let letterCountTotal = 0;
  let letterCountVis = 0;
  let pageCountTotalText = 0;
  let pageCountVisText = 0;
  for (const s of pageStats) {
    const printable = s.invisibleTextChars + s.printableVis;
    const pageScoreTotal = printable - 5 * s.control;
    const pageScoreVis = s.printableVis - 5 * s.controlVis;
    letterCountTotal += pageScoreTotal;
    letterCountVis += pageScoreVis;
    if (pageScoreTotal >= 100) pageCountTotalText++;
    if (pageScoreVis >= 100) pageCountVisText++;
  }

  /** @type {"image" | "text" | "ocr"} */
  let type = 'image';
  if (letterCountTotal >= pageCount * 100
    && letterCountVis >= letterCountTotal * 0.9
    && pageCountVisText >= pageCount / 2) {
    type = 'text';
  } else if (letterCountTotal >= pageCount * 100
    && pageCountTotalText >= pageCount / 2) {
    type = 'ocr';
  }

  return { type };
}

/**
 * @typedef {Object} LinkDestInfo
 * Document-level context for resolving an internal /Link annotation's destination to a page index.
 * @property {Map<number, number>} objNumToIndex - Page object number to zero-based page index.
 * @property {Array<{ objNum: number, mediaBox: number[], cropBox: number[]|null, rotate: number }>} pages - Page objects in document order.
 * @property {?Map<string, string>} nameDests - Named-destination map, filled lazily on the first internal link and memoized across pages.
 */

const brokenFontCache = new WeakMap();
const brokenToUnicodeFont = (f) => {
  if (f?.unmapped) return true;
  if (!f || !f.toUnicode || f.toUnicode.size === 0) return false;
  const cached = brokenFontCache.get(f);
  if (cached !== undefined) return cached;
  const fillerHashes = new Set();
  // Subset producers pad Type3 fonts by repeating one filler outline across unused charCodes.
  if (f.type3) {
    const enc = f.type3.encoding || {};
    const glyphs = f.type3.glyphs || {};
    const hashCount = new Map();
    for (const [cc] of f.toUnicode) {
      const g = glyphs[enc[cc]];
      if (g && g.pathHash) hashCount.set(g.pathHash, (hashCount.get(g.pathHash) || 0) + 1);
    }
    for (const [hash, count] of hashCount) {
      if (count >= 3) fillerHashes.add(hash);
    }
  }
  let mapped = 0;
  let broken = 0;
  for (const [cc, str] of f.toUnicode) {
    if (fillerHashes.size > 0) {
      const g = f.type3.glyphs?.[f.type3.encoding?.[cc]];
      if (g && g.pathHash && fillerHashes.has(g.pathHash)) continue;
    }
    mapped++;
    if (!str) continue;
    const cp = str.codePointAt(0);
    if ((cp >= 0xE000 && cp <= 0xF8FF) || cp === 0xFFFD) broken++;
  }
  const isBroken = broken >= 3 && broken >= mapped * 0.5;
  brokenFontCache.set(f, isBroken);
  return isBroken;
};

/**
 * A page's geometry for the parse at `dpi`.
 * @param {{ mediaBox: number[], cropBox: number[]|null, rotate: number }} page
 * @param {number} dpi
 */
export function pageGeometry(page, dpi) {
  const { mediaBox, cropBox, rotate } = page;
  const effectiveBox = cropBox || mediaBox;
  // Box corners may be stored in either order, so use absolute size and a lower-left origin.
  const contentWidthPts = Math.abs(effectiveBox[2] - effectiveBox[0]);
  const contentHeightPts = Math.abs(effectiveBox[3] - effectiveBox[1]);

  // Baking the box origin into the CTM matches how the renderer handles CropBox offsets.
  const boxOriginX = Math.min(effectiveBox[0], effectiveBox[2]);
  const boxOriginY = Math.min(effectiveBox[1], effectiveBox[3]);
  let initialCtm = [1, 0, 0, 1, -boxOriginX, -boxOriginY];
  let visualWidthPts = contentWidthPts;
  let visualHeightPts = contentHeightPts;
  if (rotate === 90) {
    initialCtm = [0, -1, 1, 0, -boxOriginY, contentWidthPts + boxOriginX];
    visualWidthPts = contentHeightPts;
    visualHeightPts = contentWidthPts;
  } else if (rotate === 180) {
    initialCtm = [-1, 0, 0, -1, contentWidthPts + boxOriginX, contentHeightPts + boxOriginY];
  } else if (rotate === 270) {
    initialCtm = [0, 1, -1, 0, contentHeightPts + boxOriginY, -boxOriginX];
    visualWidthPts = contentHeightPts;
    visualHeightPts = contentWidthPts;
  }

  // The width cap matches renderPdfPage.js and imageContainer.js.
  // Without it, wide pages produce text positions in a larger coordinate space than the rendered image, misaligning the overlay.
  const maxWidth = 3500;
  const scale300 = dpi / 72;
  const fullWidth = Math.round(visualWidthPts * scale300);
  const scale = fullWidth > maxWidth ? maxWidth / visualWidthPts : scale300;

  const pageWidth = Math.round(visualWidthPts * scale);
  const pageHeight = Math.round(visualHeightPts * scale);
  return {
    initialCtm, visualWidthPts, visualHeightPts, scale, pageWidth, pageHeight, boxOriginX, boxOriginY,
  };
}

/**
 * A page's own annotations, lifted from its dictionary.
 * With `textLayer`, the words a URL covers are marked with it, and a visible text or choice field's value becomes text lines of the page.
 * @param {{ objText: string, mediaBox: number[], cropBox: number[]|null, rotate: number }} page
 * @param {ObjectCache} objCache
 * @param {number} n
 * @param {{initialCtm: Array<number>, visualWidthPts: number, visualHeightPts: number, scale: number}} geometry - From `pageGeometry` at the parse's dpi.
 * @param {LinkDestInfo} [destInfo] - When present, internal /Link annotations are lifted.
 * @param {?{pageObj: OcrPage, langSet: Set<string>, pageStats: {printableVis: number}}} [textLayer]
 * @returns {Annotation[]}
 */
export function liftPageAnnotations(page, objCache, n, geometry, destInfo, textLayer = null) {
  const { objText } = page;
  const {
    initialCtm, visualWidthPts, visualHeightPts, scale,
  } = geometry;
  const {
    highlights: highlightsRaw, freeTexts: freeTextsRaw, textAnnots: textAnnotsRaw, shapes: shapesRaw, redacts: redactsRaw, links: linksRaw, widgets: widgetsRaw,
    stamps: stampsRaw,
  } = extractPdfAnnotations(objCache, objText);

  const mapPoint = (x, y) => {
    const cx = initialCtm[0] * x + initialCtm[2] * y + initialCtm[4];
    const cy = initialCtm[1] * x + initialCtm[3] * y + initialCtm[5];
    return { x: cx * scale, y: (visualHeightPts - cy) * scale };
  };

  // URLs also mark the words their rect covers, so text consumers (e.g. the citation-leading exemption in analyzeLayout) can see the hyperlink.
  // Internal links never touch words, since a word-level link marker would trip that same exemption on link-dense TOC pages.
  // A link that resolves to neither a URL nor a destination (exotic action, dangling dest) stays passthrough, so its source object survives export verbatim.
  /** @type {AnnotationLink[]} */
  const linkAnnots = [];
  if (linksRaw.length > 0) {
    /** @type {Array<{left: number, top: number, right: number, bottom: number, uri: string}>} */
    const uriBoxes = [];
    for (const l of linksRaw) {
      const p1 = mapPoint(l.rect[0], l.rect[1]);
      const p2 = mapPoint(l.rect[2], l.rect[3]);
      const bbox = {
        left: Math.min(p1.x, p2.x), top: Math.min(p1.y, p2.y), right: Math.max(p1.x, p2.x), bottom: Math.max(p1.y, p2.y),
      };
      if (l.uri) {
        linkAnnots.push({ type: 'link', bbox, uri: l.uri });
        uriBoxes.push({ ...bbox, uri: l.uri });
      } else if (l.annotText && destInfo) {
        if (!destInfo.nameDests) {
          const catalogObjNum = findRootObjNum(objCache.pdfBytes);
          const catalogText = (catalogObjNum && objCache.getObjectText(catalogObjNum)) || '';
          destInfo.nameDests = buildNameDests(objCache, catalogText);
        }
        const { dest } = resolveItemDest(l.annotText, destInfo.nameDests, destInfo.objNumToIndex, objCache);
        if (dest) {
          setDestYFrac(dest, destInfo.pages[dest.pageIndex]);
          linkAnnots.push({ type: 'link', bbox, dest });
        }
      }
    }
    if (uriBoxes.length > 0 && textLayer) {
      for (const line of textLayer.pageObj.lines) {
        for (const word of line.words) {
          const cx = (word.bbox.left + word.bbox.right) / 2;
          const cy = (word.bbox.top + word.bbox.bottom) / 2;
          const hit = uriBoxes.find((b) => cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom);
          if (hit) word.style.link = hit.uri;
        }
      }
    }
  }
  /** @type {Annotation[]} */
  const annotations = highlightsRaw.map((raw) => pdfHighlightToAnnotation(raw, {
    scale,
    visualHeightPts,
    initialCtm,
    groupId: `_pdf_p${n}_a${raw.objNum}`,
  }));
  for (const raw of freeTextsRaw) {
    annotations.push(pdfFreeTextToAnnotation(raw, { scale, visualHeightPts, initialCtm }));
  }
  for (const raw of textAnnotsRaw) {
    annotations.push(pdfTextAnnotToAnnotation(raw, { scale, visualHeightPts, initialCtm }));
  }
  for (const raw of shapesRaw) {
    annotations.push(pdfShapeToAnnotation(raw, { scale, visualHeightPts, initialCtm }));
  }
  // A source /Redact is a pending redaction from another tool, lifted into marks so apply-at-export honors it.
  for (const raw of redactsRaw) {
    annotations.push(...pdfRedactToAnnotations(raw, {
      scale, visualHeightPts, initialCtm, groupId: `_pdf_p${n}_a${raw.objNum}`,
    }));
  }

  annotations.push(...linkAnnots);

  // The box is kept unrounded so an untouched row compares equal to the annotation's own /Rect at export.
  // A stamp annotation wholly off the page cannot be reached on screen, so it stays a passthrough annotation.
  for (const s of stampsRaw) {
    const p1 = mapPoint(s.rect[0], s.rect[1]);
    const p2 = mapPoint(s.rect[2], s.rect[3]);
    const bbox = {
      left: Math.min(p1.x, p2.x), top: Math.min(p1.y, p2.y), right: Math.max(p1.x, p2.x), bottom: Math.max(p1.y, p2.y),
    };
    if (bbox.right <= 0 || bbox.bottom <= 0 || bbox.left >= visualWidthPts * scale || bbox.top >= visualHeightPts * scale) continue;
    /** @type {AnnotationStamp} */
    const row = { type: 'stamp', bbox, srcRef: s.objNum };
    if (s.name) row.name = s.name;
    if (s.subject) row.subject = s.subject;
    if (s.comment) row.comment = s.comment;
    if (s.author) row.author = s.author;
    if (s.createdAt) row.createdAt = s.createdAt;
    if (s.replies && s.replies.length > 0) row.replies = s.replies;
    annotations.push(row);
  }

  let fieldIdx = 0;
  for (const w of widgetsRaw) {
    const p1 = mapPoint(w.rect[0], w.rect[1]);
    const p2 = mapPoint(w.rect[2], w.rect[3]);
    const bbox = {
      left: Math.round(Math.min(p1.x, p2.x)), top: Math.round(Math.min(p1.y, p2.y)), right: Math.round(Math.max(p1.x, p2.x)), bottom: Math.round(Math.max(p1.y, p2.y)),
    };
    /** @type {AnnotationField['fieldType']} */
    let fieldType = 'text';
    if (w.ft === 'Ch') fieldType = 'choice';
    else if (w.ft === 'Sig') fieldType = 'signature';
    else if (w.ft === 'Btn') {
      if (w.ff & 0x10000) fieldType = 'button';
      else if (w.ff & 0x8000) fieldType = 'radio';
      else fieldType = 'checkbox';
    }
    /** @type {AnnotationField} */
    const field = {
      type: 'field', fieldType, name: w.name, bbox, value: w.value, srcRef: w.objNum,
    };
    if (w.ff & 1) field.readOnly = true;
    if (w.ff & 2) field.required = true;
    if (w.ft === 'Tx' && (w.ff & 0x1000)) field.multiline = true;
    if (w.ft === 'Tx' && (w.ff & 0x1000000)) field.comb = true;
    if (field.comb && w.maxLen) field.maxLen = w.maxLen;
    if (w.signed) field.signed = true;
    if ((w.flags & 2) || (w.flags & 32)) field.hidden = true;
    if (w.quadding) field.quadding = w.quadding;
    if (w.da) field.da = w.da;
    if (w.onState != null && (fieldType === 'checkbox' || fieldType === 'radio')) field.onState = w.onState;
    if (w.options != null && fieldType === 'choice') field.options = w.options;
    annotations.push(field);

    if (!textLayer) continue;
    if ((w.flags & 2) || (w.flags & 32)) continue;
    if (!(w.ft === 'Tx' || w.ft === 'Ch') || !w.value || w.value.trim().length === 0) continue;
    const rectW = Math.abs(w.rect[2] - w.rect[0]);
    const rectH = Math.abs(w.rect[3] - w.rect[1]);
    if (rectW <= 0 || rectH <= 0) continue;
    const llx = Math.min(w.rect[0], w.rect[2]);
    const lly = Math.min(w.rect[1], w.rect[3]);
    const layout = layoutFieldValue(w.value, rectW, rectH, {
      multiline: !!field.multiline, comb: !!field.comb, maxLen: w.maxLen, quadding: w.quadding, da: w.da,
    });
    fieldIdx++;
    const asc = layout.fontSize * 0.8;
    const desc = layout.fontSize * 0.2;
    let liftLineIdx = 0;
    for (const ll of layout.lines) {
      if (ll.words.length === 0) continue;
      liftLineIdx++;
      const wordSpecs = ll.words.map((lw) => {
        const pa = mapPoint(llx + lw.x0, lly + ll.y + asc);
        const pb = mapPoint(llx + lw.x1, lly + ll.y - desc);
        return {
          text: lw.text,
          bbox: {
            left: Math.round(Math.min(pa.x, pb.x)), top: Math.round(Math.min(pa.y, pb.y)), right: Math.round(Math.max(pa.x, pb.x)), bottom: Math.round(Math.max(pa.y, pb.y)),
          },
        };
      });
      const lineBbox = {
        left: Math.min(...wordSpecs.map((s) => s.bbox.left)),
        top: Math.min(...wordSpecs.map((s) => s.bbox.top)),
        right: Math.max(...wordSpecs.map((s) => s.bbox.right)),
        bottom: Math.max(...wordSpecs.map((s) => s.bbox.bottom)),
      };
      const baseP = mapPoint(llx + ll.x, lly + ll.y);
      const lineObj = new ocr.OcrLine(textLayer.pageObj, lineBbox, [0, Math.round(baseP.y) - lineBbox.bottom], asc * scale, null);
      for (let wi = 0; wi < wordSpecs.length; wi++) {
        const wordID = `word_${n + 1}_f${fieldIdx}_${liftLineIdx}_${wi + 1}`;
        const wordObj = new ocr.OcrWord(lineObj, wordID, wordSpecs[wi].text, wordSpecs[wi].bbox);
        wordObj.conf = 100;
        wordObj.visualCoords = false;
        wordObj.lang = calcLang(wordSpecs[wi].text);
        textLayer.langSet.add(wordObj.lang);
        wordObj.style.font = 'Helvetica';
        wordObj.style.size = round3(layout.fontSize * scale);
        lineObj.words.push(wordObj);
      }
      // Field values count toward the document's text-native vs. image-based verdict, so a form with no other text can still classify as text-native.
      textLayer.pageStats.printableVis += wordSpecs.reduce((acc, s) => acc + s.text.length, 0);
      const insertAt = textLayer.pageObj.lines.findIndex((l) => l.bbox.top > lineBbox.top);
      if (insertAt === -1) textLayer.pageObj.lines.push(lineObj);
      else textLayer.pageObj.lines.splice(insertAt, 0, lineObj);
    }
  }
  return annotations;
}

/**
 * Process a single PDF page: parse fonts, extract text, compute type-detection scores.
 * @param {{ objText: string, mediaBox: number[], cropBox: number[]|null, rotate: number }} page
 * @param {ObjectCache} objCache
 * @param {number} n - Page index
 * @param {number} dpi
 * @param {Map<string, string>} [type3GlyphMappings] - See `extractPDFTextDirect`.
 * @param {LinkDestInfo} [destInfo] - When present, internal /Link annotations are lifted.
 *   Without it only URI links are captured.
 * @param {?GlyphOpMap} [glyphOpMap] - When given, receives the page's streams, show operators, glyphs and words.
 * @param {?Array<ContentEdit>} [records] - The page's edit records, whose text patches are applied to its streams before they are parsed.
 */
export function parseSinglePage(page, objCache, n, dpi, type3GlyphMappings, destInfo, glyphOpMap = null, records = null) {
  const { objText, rotate } = page;
  const {
    initialCtm, visualWidthPts, visualHeightPts, scale, pageWidth, pageHeight, boxOriginX, boxOriginY,
  } = pageGeometry(page, dpi);

  const fonts = parsePageFonts(objText, objCache, type3GlyphMappings);
  // A patched stream can name a synthesized substitute face that the page's /Resources do not list.
  const substituteEntries = substituteFaceResourceEntries(objCache, records);
  if (substituteEntries) for (const [tag, f] of parsePageFonts(`<</Resources<</Font<<${substituteEntries}>>>>>>`, objCache, type3GlyphMappings)) fonts.set(tag, f);

  const contentEntries = getPageContentStreams(objText, objCache);
  const pagePatched = contentEntries && contentEntries.length > 0 ? patchPageContents(contentEntries, records) : null;
  const contentStreamText = pagePatched ? pagePatched.text : null;
  if (!contentStreamText) {
    const pageObj = new ocr.OcrPage(n, { width: pageWidth, height: pageHeight });
    const pageStats = {
      largestImageFrac: 0,
      invisibleTextChars: 0,
      visibleChars: 0,
      visibleReadableChars: 0,
      printableVis: 0,
      control: 0,
      controlVis: 0,
      pathTextCandidates: 0,
      imageTextCandidates: 0,
      longestBrokenRun: 0,
      pageSize: [Math.round(visualWidthPts), Math.round(visualHeightPts)],
    };
    return {
      pageObj, langSet: new Set(), fontSet: new Set(), dataTablePage: new LayoutDataTablePage(n), pageStats,
    };
  }

  const tokens = tokenizeContentStream(contentStreamText, textPassTokenizerOpts(contentStreamText, glyphOpMap));

  const graphicsHeavy = contentStreamText.length > GRAPHICS_HEAVY_STREAM_BYTES;
  /** @type {Array<{left: number, bottom: number, right: number, top: number}>} */
  const imagePlacements = [];
  /** @type {Array<{left: number, bottom: number, right: number, top: number, paint: 'f'|'s'|'fs', commands: number}>} */
  const pathPlacements = [];
  const paths = graphicsHeavy
    ? []
    : parsePagePaths(objText, objCache, tokens, { imagePlacements, pathPlacements, initialCtm });
  // parsePagePaths applies initialCtm only to the placements it collects, so the returned commands are still in raw user space.
  // Consumers subtract the box origin themselves, so it is added back here.
  if (rotate === 90 || rotate === 180 || rotate === 270) {
    const [a, b, c, d, e, f] = initialCtm;
    for (let pathI = 0; pathI < paths.length; pathI++) {
      const path = paths[pathI];
      for (let cmdI = 0; cmdI < path.commands.length; cmdI++) {
        const cmd = path.commands[cmdI];
        if (cmd.type === 'Z') continue;
        if (cmd.type === 'C') {
          const x1 = a * cmd.x1 + c * cmd.y1 + e + boxOriginX;
          cmd.y1 = b * cmd.x1 + d * cmd.y1 + f + boxOriginY;
          cmd.x1 = x1;
          const x2 = a * cmd.x2 + c * cmd.y2 + e + boxOriginX;
          cmd.y2 = b * cmd.x2 + d * cmd.y2 + f + boxOriginY;
          cmd.x2 = x2;
        }
        const x = a * cmd.x + c * cmd.y + e + boxOriginX;
        cmd.y = b * cmd.x + d * cmd.y + f + boxOriginY;
        cmd.x = x;
      }
    }
  }
  if (graphicsHeavy) {
    // Heavy streams skip path extraction (cost), but image placements must still be collected:
    // a scanned page must not lose its full-page-image classification (largestImageFrac).
    let ctmH = initialCtm.slice();
    const ctmStackH = [];
    const numsH = [];
    /** @type {Map<string, number>} */
    const imageObjNumsH = new Map();
    const formsH = findFormXObjects(objText, objCache, imageObjNumsH);
    let lastNameH = null;
    for (let ti = 0; ti < tokens.length; ti++) {
      const t = tokens[ti];
      if (t.type === 'number') { numsH.push(t.value); continue; }
      if (t.type === 'name') { lastNameH = t.value; clearStack(numsH); continue; }
      if (t.type === 'operator' && t.value === 'Do' && lastNameH !== null && formsH.has(lastNameH)) { lastNameH = null; clearStack(numsH); continue; }
      if (t.type === 'inlineImage' || (t.type === 'operator' && t.value === 'Do')) {
        const corners = [
          [ctmH[4], ctmH[5]],
          [ctmH[0] + ctmH[4], ctmH[1] + ctmH[5]],
          [ctmH[2] + ctmH[4], ctmH[3] + ctmH[5]],
          [ctmH[0] + ctmH[2] + ctmH[4], ctmH[1] + ctmH[3] + ctmH[5]],
        ];
        let minX = Infinity; let maxX = -Infinity;
        let minY = Infinity; let maxY = -Infinity;
        for (const [px, py] of corners) {
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
        const placementH = {
          left: minX, bottom: minY, right: maxX, top: maxY,
        };
        if (t.type === 'operator' && lastNameH !== null && imageObjNumsH.has(lastNameH)) placementH.objNum = imageObjNumsH.get(lastNameH);
        imagePlacements.push(placementH);
        lastNameH = null;
        clearStack(numsH);
        continue;
      }
      if (t.type !== 'operator') { lastNameH = null; clearStack(numsH); continue; }
      if (t.value === 'q') ctmStackH.push(ctmH.slice());
      else if (t.value === 'Q') { if (ctmStackH.length > 0) ctmH = ctmStackH.pop(); } else if (t.value === 'cm' && numsH.length >= 6) {
        const nh = numsH.length;
        const a = numsH[nh - 6]; const b = numsH[nh - 5];
        const c = numsH[nh - 4]; const d = numsH[nh - 3];
        const e = numsH[nh - 2]; const fv = numsH[nh - 1];
        ctmH = [
          a * ctmH[0] + b * ctmH[2], a * ctmH[1] + b * ctmH[3],
          c * ctmH[0] + d * ctmH[2], c * ctmH[1] + d * ctmH[3],
          e * ctmH[0] + fv * ctmH[2] + ctmH[4], e * ctmH[1] + fv * ctmH[3] + ctmH[5],
        ];
      }
      lastNameH = null;
      clearStack(numsH);
    }
  }

  // Reassemble band-sliced images before classifying: a picture may be drawn as contiguous horizontal strips.
  /** @type {Array<{left: number, bottom: number, right: number, top: number, sites: Array<{left: number, bottom: number, right: number, top: number, objNum?: number}>}>} */
  const mergedPlacements = [];
  const placementCols = new Map();
  for (const p of imagePlacements) {
    const key = `${Math.round(p.left * 2)}_${Math.round((p.right - p.left) * 2)}`;
    if (!placementCols.has(key)) placementCols.set(key, []);
    placementCols.get(key).push(p);
  }
  const placementSite = (p) => {
    const site = {
      left: p.left, bottom: p.bottom, right: p.right, top: p.top,
    };
    if (p.objNum !== undefined) site.objNum = p.objNum;
    return site;
  };
  const mergedFrom = (p) => ({
    left: p.left, bottom: p.bottom, right: p.right, top: p.top, sites: [placementSite(p)],
  });
  for (const group of placementCols.values()) {
    group.sort((a, b) => b.top - a.top);
    let cur = mergedFrom(group[0]);
    for (let gi = 1; gi < group.length; gi++) {
      const nxt = group[gi];
      if (cur.bottom - nxt.top <= 1.5) {
        if (nxt.bottom < cur.bottom) cur.bottom = nxt.bottom;
        cur.sites.push(placementSite(nxt));
      } else {
        mergedPlacements.push(cur);
        cur = mergedFrom(nxt);
      }
    }
    mergedPlacements.push(cur);
  }

  // Criterion 1: largest image placement as a fraction of the page area.
  const pageAreaPts = visualWidthPts * visualHeightPts;
  let largestImageFrac = 0;
  for (const p of mergedPlacements) {
    const w = Math.min(p.right, visualWidthPts) - Math.max(p.left, 0);
    const h = Math.min(p.top, visualHeightPts) - Math.max(p.bottom, 0);
    if (w <= 0 || h <= 0) continue;
    const frac = (w * h) / pageAreaPts;
    if (frac > largestImageFrac) largestImageFrac = frac;
  }
  largestImageFrac = Math.round(largestImageFrac * 10000) / 10000;

  // The test for text under a full-page image is gated here, before the text pass, so that a page without such an image records nothing during it.
  // A stream over the size limit is tokenized without the clip operators the test needs.
  const pageBox = !graphicsHeavy && largestImageFrac >= FULL_PAGE_IMAGE_MIN ? [0, 0, visualWidthPts, visualHeightPts] : null;

  const extGStates = parseFillAlphaExtGStates(objText, objCache, !!pageBox);
  const textColorSpaces = parseTextColorSpaces(objText, objCache);
  if (glyphOpMap) {
    glyphOpMap.stream = { kind: 'page' };
    glyphOpMap.pageHeightPts = visualHeightPts;
    glyphOpMap.scale = scale;
    glyphOpMap.streams.push({
      stream: glyphOpMap.stream,
      text: contentStreamText,
      tokens,
      segments: pagePatched.segments,
      fonts,
      extGStates,
      colorSpaces: textColorSpaces,
      dos: [],
    });
  }
  /** @type {?Array<StreamDo>} */
  const pageDos = glyphOpMap ? glyphOpMap.streams[0].dos : (pageBox ? [] : null);
  let chars = executeTextOperators(tokens, fonts, scale, visualHeightPts, initialCtm, extGStates, undefined, textColorSpaces, glyphOpMap,
    glyphOpMap ? [0, 0, visualWidthPts, visualHeightPts] : null, pageDos);

  const formChars = extractFormXObjectText(
    objText, tokens, fonts, scale, visualHeightPts, initialCtm, objCache,
    {
      open: new Set(), drawn: new Set(), repeatTokens: REPEAT_FORM_TOKEN_BUDGET, forms: new Map(),
    },
    extGStates, undefined, textColorSpaces, glyphOpMap, records, '', pageDos,
    pageBox ? { pageBox, chars, paintsOpaquely: () => true } : null,
  );
  for (let ci = 0; ci < formChars.length; ci++) chars.push(formChars[ci]);

  // Keep filterPageChars and measureCharStats out of parseSinglePage's frame so V8 optimizes the dedupe's glyph loop without waiting to compile all of parseSinglePage.
  const filterPageChars = (/** @type {Array<PositionedChar>} */ pageChars, /** @type {number} */ pageW, /** @type {number} */ pageH) => {
    // The dedup bucket scales with font size because narrow adjacent chars can sit less than 1 unit apart.
    const DEDUP_COORD_OFF = 33554432; // 2^25, biases bucket indices non-negative and sits above any index the 0.25 minimum bucket size can produce
    const DEDUP_COORD_MUL = 67108864; // 2^26, spaces the x bucket above the y bucket so the two never overlap
    sizeDedupFilters(pageChars.length);
    if (!dedupBucketFilter) dedupBucketFilter = new PresenceFilter();
    const bucketFilter = dedupBucketFilter;
    bucketFilter.next();
    let tableSize = 256;
    while (tableSize < pageChars.length * 2) tableSize *= 2;
    if (bucketCellKeys.length < tableSize) {
      bucketCellKeys = new Float64Array(tableSize);
      bucketCellGens = new Uint16Array(tableSize);
      bucketCellHeads = new Int32Array(tableSize);
      bucketCellTails = new Int32Array(tableSize);
      bucketNextGlyph = new Int32Array(tableSize);
    }
    bucketTableGen++;
    if (bucketTableGen > 65535) { bucketCellGens.fill(0); bucketTableGen = 1; }
    const cellKeys = bucketCellKeys;
    const cellGens = bucketCellGens;
    const cellHeads = bucketCellHeads;
    const cellTails = bucketCellTails;
    const nextGlyph = bucketNextGlyph;
    const tableGen = bucketTableGen;
    const tableMask = tableSize - 1;
    const tableShift = Math.clz32(tableMask);
    /** @type {Array<PositionedChar>} */
    const dedupedChars = [];
    const classOf = (/** @type {PositionedChar} */ g) => Math.round(g.fontSize * 10) * 4 + (g.fontInfo.bold ? 2 : 0) + (g.fontInfo.italic ? 1 : 0);
    for (let i = 0; i < pageChars.length; i++) {
      const ch = pageChars[i];
      // Producers place slug metadata outside the CropBox, which must not reach the extracted text.
      const margin = ch.fontSize || 0;
      if (ch.x + margin < 0 || ch.x > pageW + margin
          || ch.y + margin < 0 || ch.y > pageH + margin) continue;
      const flagsSize = classOf(ch);
      const bucketSize = Math.max(0.25, ch.fontSize * 0.05);
      const xb = Math.round(ch.x / bucketSize);
      const yb = Math.round(ch.y / bucketSize);
      let occupied = false;
      for (let dx = -1; dx <= 1 && !occupied; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          if (bucketFilter.has(dedupHash(xb + dx, yb + dy, 0))) { occupied = true; break; }
        }
      }
      // Even on a filter miss, probe (0, 0) to set ownKey and ownSlot for insertion below.
      const reach = occupied ? 1 : 0;
      let dupIdx = -1;
      let ownKey = 0;
      let ownSlot = 0;
      for (let dx = -reach; dx <= reach && dupIdx < 0; dx++) {
        for (let dy = -reach; dy <= reach && dupIdx < 0; dy++) {
          const key = (xb + dx + DEDUP_COORD_OFF) * DEDUP_COORD_MUL + (yb + dy + DEDUP_COORD_OFF);
          // Shift down the top bits rather than masking low bits, since xb's low bits sit in bits 26..31 and never affect lower product bits.
          let slot = Math.imul((key | 0) ^ Math.imul((key / 4294967296) | 0, 0x9E3779B1), 0x9E3779B1) >>> tableShift;
          for (; cellGens[slot] === tableGen; slot = (slot + 1) & tableMask) {
            const k = cellKeys[slot];
            if (k === key || (Number.isNaN(k) && Number.isNaN(key))) break;
          }
          if (dx === 0 && dy === 0) { ownKey = key; ownSlot = slot; }
          if (!occupied || cellGens[slot] !== tableGen) continue;
          for (let g = cellHeads[slot]; g >= 0; g = nextGlyph[g]) {
            const placed = dedupedChars[g];
            if (placed.text === ch.text && placed.fontInfo.familyName === ch.fontInfo.familyName && classOf(placed) === flagsSize) { dupIdx = g; break; }
          }
        }
      }
      if (dupIdx >= 0) {
        if (dedupedChars[dupIdx].invisible && !ch.invisible) dedupedChars[dupIdx] = ch;
        continue;
      }
      const idx = dedupedChars.length;
      if (cellGens[ownSlot] === tableGen) {
        nextGlyph[cellTails[ownSlot]] = idx;
      } else {
        cellGens[ownSlot] = tableGen;
        cellKeys[ownSlot] = ownKey;
        cellHeads[ownSlot] = idx;
      }
      cellTails[ownSlot] = idx;
      nextGlyph[idx] = -1;
      bucketFilter.add(dedupHash(xb, yb, 0));
      dedupedChars.push(ch);
    }
    return dedupedChars;
  };
  chars = filterPageChars(chars, pageWidth, pageHeight);

  const measureCharStats = (/** @type {Array<PositionedChar>} */ pageChars, /** @type {number} */ pageH) => {
    // bodyReadableChars excludes the top/bottom 10% header/footer band to avoid counting header/footer text added in processing.
    const charStats = scorePageChars(pageChars, pageH * 0.1, pageH * 0.9);

    // A false positive relaxes line grouping on a prose page, which merges headings, URLs, and table cells into neighboring lines.
    const pageHasMath = charStats.mathFontGlyphs >= 8
      || (charStats.mathCharGlyphs >= 6 && charStats.mathCharGlyphs >= charStats.printableVisNonBroken * 0.0008);
    return {
      charStats,
      longestBrokenRun: charStats.longestBrokenRun,
      printableVisNonBroken: charStats.printableVisNonBroken,
      bodyReadableChars: charStats.bodyReadableChars,
      pageHasMath,
    };
  };
  const {
    charStats, longestBrokenRun, printableVisNonBroken, bodyReadableChars, pageHasMath,
  } = measureCharStats(chars, pageHeight);

  // Criterion 1b: line-shaped image placements. These are text rendered as raster images interleaved with content
  // (e.g. full paragraph lines as images, each ~14pt tall and hundreds of points wide).
  // No single such strip covers a meaningful page fraction, so count placements whose height sits in the glyph band and whose aspect is wide like a text line.
  // Icons and photos fail the aspect test, full-page scans fail the height band.
  let imageTextCandidates = 0;
  for (const p of mergedPlacements) {
    const w = Math.abs(p.right - p.left);
    const h = Math.abs(p.top - p.bottom);
    if (!(h >= PATH_TEXT_H_MIN && h <= PATH_TEXT_H_MAX)) continue;
    if (w < h * 4) continue;
    // A line-shaped image only represents MISSING text when the native layer does not already cover it
    // (diagram labels drawn as image-over-native-text are extractable without OCR).
    const pxLeft = p.left * scale;
    const pxRight = p.right * scale;
    const pxTop = (visualHeightPts - p.top) * scale;
    const pxBottom = (visualHeightPts - p.bottom) * scale;
    let coveredWidth = 0;
    for (let chI = 0; chI < chars.length; chI++) {
      const ch = chars[chI];
      const cx = ch.x + (ch.inkLeft + ch.inkRight) / 2;
      if (cx < pxLeft || cx > pxRight) continue;
      // Approximate glyph box from the baseline: ascent above, ~20% below.
      const chTop = ch.y - ch.fontSize * 0.8;
      const chBottom = ch.y + ch.fontSize * 0.2;
      const overlap = Math.min(chBottom, pxBottom) - Math.max(chTop, pxTop);
      if (overlap < (chBottom - chTop) * 0.5) continue;
      coveredWidth += ch.inkRight - ch.inkLeft;
    }
    if (coveredWidth >= (pxRight - pxLeft) * 0.3) continue;
    imageTextCandidates++;
  }

  // Criterion 2: filled, non-rectangular, glyph-height vector paths.
  // Perfect rectangles (layout lines, table borders, fill boxes) are excluded.
  let pathTextCandidates = 0;
  for (let pathI = 0; pathI < paths.length; pathI++) {
    const path = paths[pathI];
    if (!path.fill) continue;
    let minX = Infinity; let maxX = -Infinity;
    let minY = Infinity; let maxY = -Infinity;
    let hasCurve = false;
    for (let cmdI = 0; cmdI < path.commands.length; cmdI++) {
      const cmd = path.commands[cmdI];
      if (cmd.type === 'C') {
        hasCurve = true;
        if (cmd.x1 < minX) minX = cmd.x1; if (cmd.x1 > maxX) maxX = cmd.x1;
        if (cmd.y1 < minY) minY = cmd.y1; if (cmd.y1 > maxY) maxY = cmd.y1;
        if (cmd.x2 < minX) minX = cmd.x2; if (cmd.x2 > maxX) maxX = cmd.x2;
        if (cmd.y2 < minY) minY = cmd.y2; if (cmd.y2 > maxY) maxY = cmd.y2;
      }
      if (cmd.type === 'M' || cmd.type === 'L' || cmd.type === 'C') {
        if (cmd.x < minX) minX = cmd.x; if (cmd.x > maxX) maxX = cmd.x;
        if (cmd.y < minY) minY = cmd.y; if (cmd.y > maxY) maxY = cmd.y;
      }
    }
    const h = maxY - minY;
    if (!(h >= PATH_TEXT_H_MIN && h <= PATH_TEXT_H_MAX)) continue;
    let allRect = !hasCurve;
    if (allRect) {
      // Each subpath (split at M) must be a 4- or 5-point polygon with axis-parallel sides, the closing side included.
      const cmds = path.commands;
      let ptCount = 0; let firstX = 0; let firstY = 0; let prevX = 0; let prevY = 0;
      for (let cmdI = 0; cmdI <= cmds.length; cmdI++) {
        const cmd = cmdI < cmds.length ? cmds[cmdI] : null;
        if ((cmd === null || cmd.type === 'M') && ptCount > 0) {
          if (ptCount < 4 || ptCount > 5 || (Math.abs(firstX - prevX) > 0.01 && Math.abs(firstY - prevY) > 0.01)) { allRect = false; break; }
          ptCount = 0;
        }
        if (cmd === null) break;
        if (cmd.type !== 'M' && cmd.type !== 'L') continue;
        if (ptCount > 0) {
          if (Math.abs(cmd.x - prevX) > 0.01 && Math.abs(cmd.y - prevY) > 0.01) { allRect = false; break; }
        } else { firstX = cmd.x; firstY = cmd.y; }
        prevX = cmd.x; prevY = cmd.y;
        ptCount++;
      }
    }
    if (allRect) continue;
    pathTextCandidates++;
  }

  const pageStats = {
    largestImageFrac,
    invisibleTextChars: charStats.printable - charStats.printableVis,
    visibleChars: charStats.visibleAll,
    visibleReadableChars: printableVisNonBroken,
    bodyReadableChars,
    printableVis: charStats.printableVis,
    control: charStats.control,
    controlVis: charStats.controlVis,
    pathTextCandidates,
    imageTextCandidates,
    longestBrokenRun,
    pageSize: [Math.round(visualWidthPts), Math.round(visualHeightPts)],
  };
  /** @type {Array<{left: number, right: number, y: number, color: number[], isUnderline?: boolean}>} */
  const underlineRects = [];
  // Small squares drawn as paths are raw material for fillable-area detection, collected here because this loop already walks and rect-classifies every subpath.
  // The context gates that separate a form checkbox from chart and table furniture live in the detector, not here.
  /** @type {Array<{left: number, top: number, right: number, bottom: number, stroke: boolean}>} */
  const fillSquares = [];
  // Ink that can sit inside or over a checkbox, so detection can withhold boxes that are already marked.
  // Thin long lines (dividers, table borders) are excluded, since crossing a box is not marking it.
  /** @type {Array<{left: number, top: number, right: number, bottom: number}>} */
  const fillMarks = [];
  // Overflowing the mark cap is itself a signal: a page with hundreds of ink marks is dense vector art, where a drawn square is furniture rather than a form checkbox.
  let fillMarksOverflow = false;
  const pushFillMark = (x0, y0, x1, y1) => {
    const mw = x1 - x0;
    const mh = y1 - y0;
    if (!(mw > 0.2) || !(mh > 0.2) || mw > 50 || mh > 50) return;
    if (Math.min(mw, mh) < 1.5 && Math.max(mw, mh) > 10) return;
    if (fillMarks.length >= 500) {
      fillMarksOverflow = true;
      return;
    }
    fillMarks.push({
      left: (x0 - boxOriginX) * scale,
      top: (visualHeightPts - (y1 - boxOriginY)) * scale,
      right: (x1 - boxOriginX) * scale,
      bottom: (visualHeightPts - (y0 - boxOriginY)) * scale,
    });
  };
  for (let pathI = 0; pathI < paths.length; pathI++) {
    const path = paths[pathI];
    if (!path.fill && !path.stroke) continue;
    const lineColor = path.stroke ? path.strokeColor : path.fillColor;
    const fc = path.fill ? path.fillColor : null;
    // A dark or colored fill can never read as an empty checkbox; it is ink that can mark one.
    // Value semantics differ by color space: gray/RGB are brightness (1 = white), while CMYK and named-space tints are coverage (1 = full ink).
    // Lab-style triples carry lightness 0-100 in the first component.
    let inkFill = false;
    if (fc) {
      const cs = path.fillColorSpace || '';
      if (fc.length === 4) inkFill = Math.max(...fc) > 0.15;
      else if (fc.length === 1) inkFill = cs === 'gray' ? fc[0] < 0.85 : fc[0] > 0.15;
      else if (fc.length === 3) inkFill = fc.some((v) => v > 1.5) ? fc[0] < 85 : Math.min(...fc) < 0.85;
    }
    const drawsInk = !!path.stroke || inkFill;
    let minX = Infinity; let maxX = -Infinity;
    let minY = Infinity; let maxY = -Infinity;
    let hasCurve = false;
    // Full extents (curve endpoints and controls included) for the ink-mark bbox.
    // The thin-bar separator test below keeps its M/L-only extents.
    let fMinX = Infinity; let fMaxX = -Infinity;
    let fMinY = Infinity; let fMaxY = -Infinity;
    for (let cmdI = 0; cmdI < path.commands.length; cmdI++) {
      const cmd = path.commands[cmdI];
      if (cmd.type === 'C') {
        hasCurve = true;
        if (cmd.x1 < fMinX) fMinX = cmd.x1; if (cmd.x1 > fMaxX) fMaxX = cmd.x1;
        if (cmd.y1 < fMinY) fMinY = cmd.y1; if (cmd.y1 > fMaxY) fMaxY = cmd.y1;
        if (cmd.x2 < fMinX) fMinX = cmd.x2; if (cmd.x2 > fMaxX) fMaxX = cmd.x2;
        if (cmd.y2 < fMinY) fMinY = cmd.y2; if (cmd.y2 > fMaxY) fMaxY = cmd.y2;
        if (cmd.x < fMinX) fMinX = cmd.x; if (cmd.x > fMaxX) fMaxX = cmd.x;
        if (cmd.y < fMinY) fMinY = cmd.y; if (cmd.y > fMaxY) fMaxY = cmd.y;
      }
      if (cmd.type === 'M' || cmd.type === 'L') {
        if (cmd.x < minX) minX = cmd.x;
        if (cmd.x > maxX) maxX = cmd.x;
        if (cmd.y < minY) minY = cmd.y;
        if (cmd.y > maxY) maxY = cmd.y;
        if (cmd.x < fMinX) fMinX = cmd.x;
        if (cmd.x > fMaxX) fMaxX = cmd.x;
        if (cmd.y < fMinY) fMinY = cmd.y;
        if (cmd.y > fMaxY) fMaxY = cmd.y;
      }
    }
    const w = maxX - minX;
    const h = maxY - minY;
    if (h < 2 && w > 10) {
      underlineRects.push({
        left: (minX - boxOriginX) * scale,
        right: (maxX - boxOriginX) * scale,
        y: (visualHeightPts - (maxY - boxOriginY)) * scale,
        color: lineColor,
      });
      continue;
    }
    // A drawn separator can pack several thin bars into one filled path (a decorative double line) whose combined bbox is too tall to pass the test above.
    // Mine the subpaths for thin, wide bars, but only when the path is curve-free and every subpath is an axis-aligned rectangle.
    // A glyph, chart, or logo has curves or non-orthogonal edges, so this never pulls a thin sliver out of one.
    if (hasCurve) {
      // A curved painted path at mark size is a drawn check, dot, or ring.
      if (drawsInk) pushFillMark(fMinX, fMinY, fMaxX, fMaxY);
      continue;
    }
    const cmds = path.commands;
    let open = false; let ptCount = 0; let diag = false;
    let firstX = 0; let firstY = 0; let prevX = 0; let prevY = 0;
    let sMinX = Infinity; let sMaxX = -Infinity; let sMinY = Infinity; let sMaxY = -Infinity;
    for (let cmdI = 0; cmdI <= cmds.length; cmdI++) {
      const cmd = cmdI < cmds.length ? cmds[cmdI] : null;
      if (cmd !== null && cmd.type === 'L') {
        if (!open) continue;
        if (Math.abs(cmd.x - prevX) > 0.01 && Math.abs(cmd.y - prevY) > 0.01) diag = true;
        prevX = cmd.x; prevY = cmd.y; ptCount++;
        if (cmd.x < sMinX) sMinX = cmd.x; if (cmd.x > sMaxX) sMaxX = cmd.x;
        if (cmd.y < sMinY) sMinY = cmd.y; if (cmd.y > sMaxY) sMaxY = cmd.y;
        continue;
      }
      if (cmd !== null && cmd.type !== 'M') continue;
      if (open) {
        const rect = ptCount >= 4 && ptCount <= 5 && !diag && !(Math.abs(firstX - prevX) > 0.01 && Math.abs(firstY - prevY) > 0.01);
        if (!rect) {
          // Bare line and polyline subpaths are the check and X strokes themselves.
          if (drawsInk) pushFillMark(sMinX, sMinY, sMaxX, sMaxY);
        } else {
          const sw = sMaxX - sMinX;
          const sh = sMaxY - sMinY;
          if (sh < 2 && sw > 10) {
            underlineRects.push({
              left: (sMinX - boxOriginX) * scale,
              right: (sMaxX - boxOriginX) * scale,
              y: (visualHeightPts - (sMaxY - boxOriginY)) * scale,
              color: lineColor,
            });
          } else if (sw >= 5 && sw <= 24 && sh >= 5 && sh <= 24 && sw / sh > 0.7 && sw / sh < 1.43
            && fillSquares.length < 200 && !inkFill) {
            fillSquares.push({
              left: (sMinX - boxOriginX) * scale,
              top: (visualHeightPts - (sMaxY - boxOriginY)) * scale,
              right: (sMaxX - boxOriginX) * scale,
              bottom: (visualHeightPts - (sMinY - boxOriginY)) * scale,
              stroke: !!path.stroke,
            });
          } else if (inkFill) {
            // A colored filled rectangle can cover a stroked twin that did qualify as a candidate.
            pushFillMark(sMinX, sMinY, sMaxX, sMaxY);
          }
        }
      }
      if (cmd === null) break;
      open = true; ptCount = 1; diag = false;
      firstX = cmd.x; prevX = cmd.x; sMinX = cmd.x; sMaxX = cmd.x;
      firstY = cmd.y; prevY = cmd.y; sMinY = cmd.y; sMaxY = cmd.y;
    }
  }
  // Producers draw one visible checkbox as a white-filled path plus a stroked path with identical geometry.
  // Collapsing those pairs keeps one drawn box to one candidate.
  const squaresByKey = new Map();
  for (const sq of fillSquares) {
    const key = `${Math.round(sq.left)},${Math.round(sq.top)},${Math.round(sq.right)},${Math.round(sq.bottom)}`;
    const prev = squaresByKey.get(key);
    if (prev) prev.stroke = prev.stroke || sq.stroke;
    else squaresByKey.set(key, sq);
  }
  const fillSquaresDeduped = [...squaresByKey.values()];

  // Image placements in the same page-pixel space, so detection can withhold a box whose interior is painted by a raster.
  /** @type {Array<{left: number, top: number, right: number, bottom: number, sites: Array<{left: number, top: number, right: number, bottom: number, objNum?: number}>}>} */
  const fillImages = [];
  // Both collectors bake `initialCtm` into the placements, so subtracting the box origin again here would double-shift them.
  const placementToPagePx = (p) => ({
    left: p.left * scale,
    top: (visualHeightPts - p.top) * scale,
    right: p.right * scale,
    bottom: (visualHeightPts - p.bottom) * scale,
  });
  for (const p of mergedPlacements) {
    if (fillImages.length >= 100) break;
    const entry = placementToPagePx(p);
    entry.sites = p.sites.map((s) => {
      const site = placementToPagePx(s);
      if (s.objNum !== undefined) site.objNum = s.objNum;
      return site;
    });
    fillImages.push(entry);
  }

  // Co-extent paint ops group into one placement holding a site per op, so one visible mark is one selectable entry.
  /** @type {Array<{left: number, top: number, right: number, bottom: number, sites: Array<{left: number, top: number, right: number, bottom: number, paint: 'f'|'s'|'fs', commands: number}>}>} */
  let fillPaths = [];
  const fillPathsByKey = new Map();
  for (const p of pathPlacements) {
    const site = placementToPagePx(p);
    site.paint = p.paint;
    site.commands = p.commands;
    const key = `${Math.round(site.left)},${Math.round(site.top)},${Math.round(site.right)},${Math.round(site.bottom)}`;
    const prev = fillPathsByKey.get(key);
    if (prev) {
      prev.sites.push(site);
    } else {
      const entry = {
        left: site.left, top: site.top, right: site.right, bottom: site.bottom, sites: [site],
      };
      fillPathsByKey.set(key, entry);
      fillPaths.push(entry);
      if (fillPaths.length > PATH_PLACEMENT_CAP) break;
    }
  }
  let fillPathsIneligible = graphicsHeavy;
  if (fillPaths.length > PATH_PLACEMENT_CAP) {
    fillPaths = [];
    fillPathsIneligible = true;
  }

  const {
    pageObj, langSet, fontSet, wordSignals, nativeText, dataTablePage, provisionalTables, fillGlyphBoxes,
  } = groupCharsIntoPage(chars, n, pageWidth, pageHeight, underlineRects, paths, scale, visualHeightPts, boxOriginX, boxOriginY, pageHasMath, glyphOpMap);

  // Carry the page's thin horizontal lines (same scaled top-left space as line bboxes) onto the page so analyzeLayout can split paragraphs at a drawn separator line.
  // Rects consumed as text underlines are excluded: on a page where every line carries a hyperlink underline, treating them as separators would shatter each paragraph into single lines.
  pageObj.graphicLines = underlineRects.filter((r) => !r.isUnderline).map((r) => ({ y: r.y, left: r.left, right: r.right }));

  const annotations = liftPageAnnotations(page, objCache, n, {
    initialCtm, visualWidthPts, visualHeightPts, scale,
  }, destInfo, { pageObj, langSet, pageStats });

  return {
    pageObj,
    langSet,
    fontSet,
    wordSignals,
    nativeText,
    dataTablePage,
    provisionalTables,
    pageStats,
    annotations,
    fillSquares: fillSquaresDeduped,
    fillMarks,
    fillMarksOverflow,
    fillImages,
    fillPaths,
    fillPathsIneligible,
    fillGlyphBoxes,
  };
}

/**
 * Table-continuation state carried from the last page of a chunk to the next.
 * @typedef {object} TableCarry
 * @property {Array<Array<number>>} grids - Column edges of each grid-strong table on the last page.
 * @property {?{n: number, id: string, xs: Array<number>, top: number, bottom: number, pageHeight: number, title: ?string, row0: ?string,
 *   tailBlock: boolean, contWordingTail: boolean, echo: Array<string>, chain: ?{headerRow: ?string, title: ?string}}} bottom - Lowest table on the last page, or null if none.
 */

/**
 * Promote provisional open-top tables and link continuing tables across page breaks in place.
 * Confident continuations set `continuesPrev` on the table, and ambiguous candidates are returned in `suggestions`.
 * @param {Array<{pageObj: OcrPage, dataTablePage?: LayoutDataTablePage, provisionalTables?: Array<import('./detectPdfTables.js').DetectedTable>}|null>} results
 *   Consecutive pages in page order, with null for unparsed pages.
 * @param {?TableCarry} [carry]
 * @returns {{suggestions: Array<{n: number, prevN: number, tableId: string, prevTableId: string, reason: string}>, carry: TableCarry}}
 */
export function promoteContinuationTables(results, carry = null) {
  /** @param {typeof results[number]|undefined} r */
  const gridXs = (r) => (r?.dataTablePage?.tables || []).filter((pt) => pt.detectionMethod === 'grid-strong' && pt.boxes.length)
    .map((pt) => [...pt.boxes.map((b) => b.coords.left), pt.boxes[pt.boxes.length - 1].coords.right]);
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!r || !r.pageObj || !r.dataTablePage || !r.provisionalTables?.length) continue;
    const prevGrids = i > 0 ? gridXs(results[i - 1]) : (carry ? carry.grids : []);
    for (const dt of r.provisionalTables) {
      const xs = [dt.bbox.left, ...dt.colSeparators, dt.bbox.right];
      if (!prevGrids.some((g) => g.length === xs.length && g.every((x, xi) => Math.abs(x - xs[xi]) < 10))) continue;
      // The promoted grid replaces text-derived tables covering its region; an overlapping real grid means the region is claimed and the provisional stays out.
      const overlapsEnough = (pt) => {
        let l = Infinity; let t = Infinity; let rt = -Infinity; let b = -Infinity;
        for (const col of pt.boxes) {
          const c = col.coords;
          if (c.left < l) l = c.left;
          if (c.top < t) t = c.top;
          if (c.right > rt) rt = c.right;
          if (c.bottom > b) b = c.bottom;
        }
        const ix = Math.min(rt, dt.bbox.right) - Math.max(l, dt.bbox.left);
        const iy = Math.min(b, dt.bbox.bottom) - Math.max(t, dt.bbox.top);
        if (ix <= 0 || iy <= 0) return false;
        const minArea = Math.min((rt - l) * (b - t), (dt.bbox.right - dt.bbox.left) * (dt.bbox.bottom - dt.bbox.top));
        return (ix * iy) / minArea > 0.3;
      };
      const tables = r.dataTablePage.tables;
      if (tables.some((pt) => pt.detectionMethod === 'grid-strong' && overlapsEnough(pt))) continue;
      for (let ti = tables.length - 1; ti >= 0; ti--) {
        if (overlapsEnough(tables[ti])) tables.splice(ti, 1);
      }
      tables.push(convertDetectedTable(dt, r.dataTablePage, r.pageObj));
    }
  }

  /** @type {Array<{n: number, prevN: number, tableId: string, prevTableId: string, reason: string}>} */
  const suggestions = [];
  const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const CONT_RE = /\bcont(?:inued|'?d)\b|\(\s*cont/i;
  // Continuation captions repeat the previous title with wording like "(continued)", so titles compare with that wording removed.
  const stripCont = (s) => norm(s).replace(/[([]\s*cont(?:inued|'?d)?\.?\s*[)\]]/g, '').replace(/\bcontinued\b/g, '').replace(/\s+/g, ' ')
    .trim();
  const lineText = (ln) => ln.words.map((w) => w.text).join(' ');
  const tableXs = (t) => {
    const xs = t.boxes.map((b) => b.coords.left).sort((a, b) => a - b);
    xs.push(Math.max(...t.boxes.map((b) => b.coords.right)));
    return xs;
  };
  /** @type {Map<LayoutDataTable, ?string>} */
  const row0Cache = new Map();
  const row0Text = (pageObj, t) => {
    if (row0Cache.has(t)) return row0Cache.get(t) ?? null;
    const rows = extractTextFromTables(pageObj, /** @type {LayoutDataTablePage} */ ({ tables: [t] }), { maxRows: 1 })[0]?.rows;
    const text = rows?.length ? norm(rows[0].join(' ')) : null;
    row0Cache.set(t, text);
    return text;
  };
  /**
   * Scan lines around a page's lowest table for blocking text, continuation wording, and repeatable headings above it.
   * @param {OcrPage} pageObj
   * @param {{top: number, bottom: number}} bb
   * @returns {{tailBlock: boolean, contWordingTail: boolean, echo: Array<string>}}
   */
  const tailScan = (pageObj, bb) => {
    const h = pageObj.dims.height;
    let tailBlock = false;
    let contWordingTail = false;
    for (const ln of pageObj.lines) {
      if (ln.bbox.top <= bb.bottom + 4) continue;
      if (parIsFurniture(ln.par) || ln.bbox.top > h * 0.915) continue;
      const raw = lineText(ln);
      if (CONT_RE.test(raw)) {
        contWordingTail = true;
        if (!stripCont(raw)) continue;
      }
      tailBlock = true;
      break;
    }
    /** @type {Array<string>} */
    const echo = [];
    for (const ln of pageObj.lines) {
      if (ln.bbox.bottom > bb.top || ln.bbox.bottom < bb.top - h * 0.12) continue;
      const nt = stripCont(lineText(ln));
      if (nt) echo.push(nt);
    }
    return { tailBlock, contWordingTail, echo };
  };
  /** @type {?{headerRow: ?string, title: ?string}} */
  let chain = null;
  /** @type {?LayoutDataTable} */
  let prevLinked = null;
  for (let i = 0; i < results.length; i++) {
    const A = i > 0 ? results[i - 1] : null;
    const B = results[i];
    const tablesA = A?.pageObj ? A.dataTablePage?.tables : null;
    const tablesB = B?.dataTablePage?.tables;
    const carried = i === 0 && carry ? carry.bottom : null;
    if (!(tablesA?.length || carried) || !B?.pageObj || !tablesB?.length) {
      chain = null;
      prevLinked = null;
      continue;
    }
    const TA = tablesA?.length ? tablesA.reduce((m, t) => (calcTableBbox(t).bottom > calcTableBbox(m).bottom ? t : m)) : null;
    const TB = tablesB.reduce((m, t) => (calcTableBbox(t).top < calcTableBbox(m).top ? t : m));
    if (carried) chain = carried.chain;
    else if (chain && TA !== prevLinked) chain = null;
    prevLinked = null;
    const bbA = TA ? calcTableBbox(TA) : carried;
    const bbB = calcTableBbox(TB);
    const hA = TA ? A.pageObj.dims.height : carried.pageHeight;
    const hB = B.pageObj.dims.height;

    // Books mirror recto and verso margins, so columns are compared after removing the median offset.
    const xsA = TA ? tableXs(TA) : carried.xs;
    const xsB = tableXs(TB);
    let residual = Infinity;
    if (xsA.length === xsB.length && xsA.length >= 2) {
      const deltas = xsA.map((x, k) => xsB[k] - x).sort((a, b) => a - b);
      const off = deltas[Math.floor(deltas.length / 2)];
      residual = Math.max(...deltas.map((d) => Math.abs(d - off)));
    }
    // Text-detected columns jitter across pages, so bare geometry is held tighter than a boundary backed by a repeated header row.
    if (residual > 30) { chain = null; continue; }

    const { tailBlock, contWordingTail, echo } = TA ? tailScan(A.pageObj, bbA) : carried;
    const titleA = TA ? (TA.title ? TA.title.text : null) : carried.title;
    const chainTitle = chain ? chain.title : (titleA ? stripCont(titleA) : null);
    const echoSet = new Set(echo);
    if (chainTitle) echoSet.add(chainTitle);
    let contWording = contWordingTail || !!(TB.title && CONT_RE.test(TB.title.text));
    let headBlock = false;
    for (const ln of B.pageObj.lines) {
      if (ln.bbox.bottom >= bbB.top - 4) continue;
      if (parIsFurniture(ln.par) || ln.bbox.bottom < hB * 0.085) continue;
      if (TB.title && ln.bbox.top < TB.title.bbox.bottom && ln.bbox.bottom > TB.title.bbox.top) continue;
      const raw = lineText(ln);
      if (CONT_RE.test(raw)) { contWording = true; if (!stripCont(raw)) continue; }
      if (echoSet.has(stripCont(raw))) continue;
      headBlock = true; break;
    }
    if (tailBlock || headBlock) { chain = null; continue; }

    // A fresh independent caption on the continuation candidate means a different table.
    const tbTitle = TB.title ? stripCont(TB.title.text) : null;
    const titleDiff = tbTitle !== null && (chainTitle !== null
      ? tbTitle !== chainTitle
      : !CONT_RE.test(TB.title.text));
    if (titleDiff) { chain = null; continue; }

    const headerRow = chain ? chain.headerRow : (TA ? row0Text(A.pageObj, TA) : carried.row0);
    const rowB0 = row0Text(B.pageObj, TB);
    const repeatedHeader = !!headerRow && headerRow.length >= 6 && headerRow === rowB0;
    // Silent linking takes explicit "continued" wording plus tight geometry and a first fragment that actually ran out of page.
    // A repeated header row must not promote a boundary to a silent link, however tight its geometry.
    // Sibling tables that repeat one header down a section (per-period statements, per-section spec tables) are the largest source of wrong links, and they clear every other test here.
    if (contWording && residual <= 8 && bbA.bottom >= hA * 0.72) {
      TB.continuesPrev = true;
      chain = { headerRow, title: chainTitle ?? tbTitle };
      prevLinked = TB;
    } else if (repeatedHeader || residual <= 15) {
      suggestions.push({
        n: B.pageObj.n, prevN: TA ? A.pageObj.n : carried.n, tableId: TB.id, prevTableId: TA ? TA.id : carried.id, reason: repeatedHeader ? 'repeated header' : 'columns align',
      });
      chain = null;
    } else {
      chain = null;
    }
  }

  const last = results[results.length - 1];
  const lastTables = last?.pageObj ? last.dataTablePage?.tables : null;
  /** @type {TableCarry['bottom']} */
  let bottom = null;
  if (lastTables?.length) {
    const T = lastTables.reduce((m, t) => (calcTableBbox(t).bottom > calcTableBbox(m).bottom ? t : m));
    const bb = calcTableBbox(T);
    bottom = {
      n: last.pageObj.n,
      id: T.id,
      xs: tableXs(T),
      top: bb.top,
      bottom: bb.bottom,
      pageHeight: last.pageObj.dims.height,
      title: T.title ? T.title.text : null,
      row0: row0Text(last.pageObj, T),
      ...tailScan(last.pageObj, bb),
      chain: chain && T === prevLinked ? chain : null,
    };
  }
  return { suggestions, carry: { grids: gridXs(last), bottom } };
}

/**
 * Return a parsed page's fill shapes, or `null` when the page has none.
 * @param {ReturnType<typeof parseSinglePage>} result
 * @returns {?PageFillShapes}
 */
export function pageFillShapes(result) {
  /** @type {PageFillShapes} */
  const shapes = {
    squares: result.fillSquares,
    marks: result.fillMarks,
    marksOverflow: result.fillMarksOverflow,
    images: result.fillImages,
    paths: result.fillPaths,
    pathsIneligible: result.fillPathsIneligible,
    glyphBoxes: result.fillGlyphBoxes,
  };
  return (shapes.squares?.length || shapes.marks?.length || shapes.images?.length
    || shapes.paths?.length || shapes.pathsIneligible || shapes.glyphBoxes?.length) ? shapes : null;
}

/**
 * Build the `PdfWordSignal` map for `page` from serialized signal rows.
 * @param {OcrPage} page
 * @param {Array<[string, boolean, ?number, boolean]>} rows - Tuples of `[wordId, artifact, mcid, brokenFont]`.
 * @returns {Map<OcrWord, PdfWordSignal>}
 */
export function wordSignalsOf(page, rows) {
  /** @type {Map<OcrWord, PdfWordSignal>} */
  const signals = new Map();
  if (rows.length === 0) return signals;
  const byId = new Map(rows.map((row) => [row[0], row]));
  for (const line of page.lines) {
    for (const word of line.words) {
      const row = byId.get(word.id);
      if (row) {
        signals.set(word, {
          artifact: row[1], mcid: row[2], structElemId: null, structElemTag: null, brokenFont: row[3],
        });
      }
    }
  }
  return signals;
}

/**
 * Document-level PDF inputs for the layout pass.
 * @typedef {object} LayoutDocInputs
 * @property {?Map<string, {elemNum: number, tag: string}>} elemMap - Owning structure element of each marked-content id, keyed by `${pageIndex}:${mcid}`.
 * @property {?Map<number, Set<string>>} headingIndex - Outline heading titles by 0-based page index.
 * @property {boolean} elementFaithful - Whether the producer tags one structure element per paragraph.
 */

/**
 * Read document-level inputs for the layout pass.
 * @param {ObjectCache} objCache
 * @param {Uint8Array} pdfBytes
 * @param {Array<{objNum: number, objText: string}>} pages
 * @returns {LayoutDocInputs}
 */
export function readLayoutDocInputs(objCache, pdfBytes, pages) {
  let elemMap = null;
  try { elemMap = buildStructElemMap(objCache, pdfBytes, pages); } catch { /* */ }
  let headingIndex = null;
  try { headingIndex = buildOutlineHeadingIndex(objCache, pdfBytes, pages); } catch { /* */ }
  let elementFaithful = false;
  try { elementFaithful = docAuthoredByWord(objCache, pdfBytes); } catch { /* */ }
  return { elemMap, headingIndex, elementFaithful };
}

/**
 * Run layout and paragraph detection on parsed pages in place.
 * @param {LayoutDocInputs} docInputs
 * @param {Array<{pageObj: OcrPage, wordSignals?: Map<OcrWord, PdfWordSignal>, dataTablePage?: LayoutDataTablePage}|null>} results - Parsed pages in page order.
 * @param {Object} [opts]
 * @param {"image"|"text"|"ocr"} [opts.pdfType]
 * @param {?import('../import/analyzeLayout.js').LayoutCarry} [opts.carry]
 * @param {number} [opts.docPageCount] - Number of pages with text in the full document when laying out a chunk.
 * @returns {{carry: ?import('../import/analyzeLayout.js').LayoutCarry, notePatches: Array<{n: number, wordId: string, parId: string}>}} Carry state and `footnoteParId` patches for earlier pages.
 */
export function applyDocParagraphLayout(docInputs, results, opts = {}) {
  try {
    if (docInputs.elemMap) resolveStructElems(results, docInputs.elemMap);
  } catch { /* */ }

  // The per-page signal maps merge into one doc-level map because analyzeLayout sees a filtered page array that no longer aligns with `results` by index.
  /** @type {Map<OcrWord, PdfWordSignal>} */
  const wordSignals = new Map();
  for (const r of results) {
    if (!r || !r.wordSignals) continue;
    for (const [word, sig] of r.wordSignals) wordSignals.set(word, sig);
  }

  /** @type {Map<OcrPage, Set<string>>} */
  const outlineHeadings = new Map();
  if (docInputs.headingIndex) {
    for (const r of results) {
      const set = r && r.pageObj ? docInputs.headingIndex.get(r.pageObj.n) : undefined;
      if (set) outlineHeadings.set(r.pageObj, set);
    }
  }
  // Lone-integer cells inside a data table match the margin page-number and line-number rules unless analyzeLayout knows the table bounds.
  for (const r of results) {
    if (!r || !r.pageObj || !r.dataTablePage) continue;
    r.pageObj.tableBoxes = r.dataTablePage.tables.map((tbl) => {
      let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
      for (const col of tbl.boxes) {
        const c = col.coords;
        if (c.left < left) left = c.left;
        if (c.top < top) top = c.top;
        if (c.right > right) right = c.right;
        if (c.bottom > bottom) bottom = c.bottom;
      }
      if (!(right > left)) return null;
      // Trust a table as a furniture-suppression region only when its content is predominantly numeric, i.e. a genuine data table.
      // A deposition or pleading transcript is also detected as a columnar table, but its line-number margin and page numbers are real furniture that must stay eligible for those rules.
      let numeric = 0; let total = 0;
      for (const line of r.pageObj.lines) {
        for (const w of line.words) {
          const cx = (w.bbox.left + w.bbox.right) / 2; const cy = (w.bbox.top + w.bbox.bottom) / 2;
          if (cx < left || cx > right || cy < top || cy > bottom) continue;
          total++;
          const wt = w.text.trim();
          if (/\d/.test(wt) && /^[\d.,%()$/-]+$/.test(wt)) numeric++;
        }
      }
      if (total < 6 || numeric / total < 0.5) return null;
      return {
        left, top, right, bottom,
      };
    }).filter((b) => b !== null);
  }
  const kept = results.filter((r) => r && r.pageObj && r.pageObj.lines.length > 0);
  const docPages = kept.map((r) => r.pageObj);
  // A run with no text hands on the carry it was given, since the pages after it follow the last page that held text.
  if (docPages.length === 0) return { carry: opts.carry || null, notePatches: [] };
  const model = analyzeLayout(docPages, {
    elementFaithful: docInputs.elementFaithful,
    pdfType: opts.pdfType || 'text',
    wordSignals: wordSignals.size ? wordSignals : null,
    outlineHeadings,
    fullPageImagePages: kept.map((r) => (r.pageStats ? isFullPageImage(r.pageStats) : false)),
    carry: opts.carry,
    docPageCount: opts.docPageCount,
  });
  return { carry: model.carry, notePatches: model.notePatches };
}

/**
 * State carried from one page chunk to the next.
 * @typedef {object} ChunkCarry
 * @property {?import('../import/analyzeLayout.js').LayoutCarry} layout
 * @property {{label: ?number}} lineNums
 * @property {TableCarry} tables
 */

/**
 * Give laid-out pages' lines, paragraphs and tables their ids.
 * The note patches, table links and carried table take the new ids.
 * Runs last, since the ids hash each page's final lines and tables.
 * @param {Array<?{pageObj: OcrPage, dataTablePage?: LayoutDataTablePage}>} results
 * @param {Array<{n: number, wordId: string, parId: string}>} notePatches
 * @param {ReturnType<typeof promoteContinuationTables>} tables
 */
function assignResultIds(results, notePatches, tables) {
  /** @type {Parameters<typeof ocr.assignPageIds>[0]} */
  const pages = [];
  for (const r of results) if (r && r.pageObj) pages.push({ pageObj: r.pageObj, dataTables: r.dataTablePage });
  const ids = ocr.assignPageIds(pages);
  for (const patch of notePatches) patch.parId = ids.pars.get(patch.parId) ?? patch.parId;
  for (const link of tables.suggestions) {
    link.tableId = ids.tables.get(link.tableId) ?? link.tableId;
    // A link to the last table of the chunk before names an id that chunk already settled.
    link.prevTableId = ids.tables.get(link.prevTableId) ?? link.prevTableId;
  }
  if (tables.carry.bottom) tables.carry.bottom.id = ids.tables.get(tables.carry.bottom.id) ?? tables.carry.bottom.id;
}

/**
 * Run paragraph, line-number, and table-continuation passes on consecutive parsed pages in place.
 * @param {?LayoutDocInputs} docInputs - Null runs the per-page paragraph pass in place of the document pass.
 * @param {Array<{pageObj: OcrPage, wordSignals?: Map<OcrWord, PdfWordSignal>, dataTablePage?: LayoutDataTablePage,
 *   provisionalTables?: Array<import('./detectPdfTables.js').DetectedTable>}>} results
 * @param {Object} opts
 * @param {"image"|"text"|"ocr"} opts.pdfType
 * @param {?ChunkCarry} [opts.carry]
 * @param {number} [opts.docPageCount] - Number of pages with text in the full document.
 * @returns {{tableLinkSuggestions: Array<{n: number, prevN: number, tableId: string, prevTableId: string, reason: string}>, carry: ChunkCarry,
 *   notePatches: Array<{n: number, wordId: string, parId: string}>}}
 */
export function layoutPdfChunk(docInputs, results, opts) {
  const carry = opts.carry || null;
  /** @type {ReturnType<typeof applyDocParagraphLayout>} */
  let layout = { carry: carry ? carry.layout : null, notePatches: [] };
  let docPassDone = false;
  try {
    if (docInputs) {
      layout = applyDocParagraphLayout(docInputs, results.map(({ pageObj, wordSignals }) => ({ pageObj, wordSignals })), {
        pdfType: opts.pdfType, carry: carry ? carry.layout : null, docPageCount: opts.docPageCount,
      });
      docPassDone = true;
    }
  } catch { /* */ }
  if (!docPassDone) {
    for (const { pageObj } of results) {
      if (pageObj.lines.length === 0 || pageObj.pars.length > 0) continue;
      const allLines = pageObj.lines;
      // Skip form-field lines spliced in by liftPageAnnotations (word_<page>_f...) so this per-page fallback groups only content-stream lines.
      const groupedLines = allLines.filter((line) => !(line.words.length > 0 && /^word_\d+_f\d+_/.test(line.words[0].id)));
      if (groupedLines.length === 0) continue;
      pageObj.lines = groupedLines;
      assignParagraphs(pageObj, pageObj.angle);
      pageObj.lines = allLines;
    }
  }
  const lineNums = assignPageLineNums(results.map((r) => r.pageObj), carry ? carry.lineNums : null);
  const tables = promoteContinuationTables(results, carry ? carry.tables : null);
  assignResultIds(results, layout.notePatches, tables);
  return { tableLinkSuggestions: tables.suggestions, carry: { layout: layout.carry, lineNums, tables: tables.carry }, notePatches: layout.notePatches };
}

/**
 * Extract text content directly from PDF raw bytes into OcrPage objects.
 * @param {Uint8Array} pdfBytes
 * @param {{ dpi?: number, pageIndices?: number[], type3GlyphMappings?: Map<string, string> }} [options]
 *   `type3GlyphMappings` is a Type3 ToUnicode override keyed by the path-content hash
 *   from `extractType3DistinctGlyphs`. Fills only-missing entries (existing /ToUnicode wins).
 *   Values are arbitrary strings, so a ligature glyph can map to e.g. "fi".
 */
export function extractPDFTextDirect(pdfBytes, options = {}) {
  const dpi = options.dpi || 300;
  const pageIndices = options.pageIndices || null;
  const type3GlyphMappings = options.type3GlyphMappings;

  const xrefOffset = findXrefOffset(pdfBytes);
  const xrefEntries = parseXref(pdfBytes, xrefOffset);
  const objCache = new ObjectCache(pdfBytes, xrefEntries);

  const pages = getPageObjects(objCache);
  /** @type {LinkDestInfo} */
  const destInfo = { objNumToIndex: new Map(pages.map((p, i) => [p.objNum, i])), pages, nameDests: null };
  const results = [];

  if (pageIndices) {
    const pageSet = new Set(pageIndices);
    for (let n = 0; n < pages.length; n++) {
      if (pageSet.has(n)) {
        results.push(parseSinglePage(pages[n], objCache, n, dpi, type3GlyphMappings, destInfo));
      } else {
        results.push(null);
      }
    }
  } else {
    for (let n = 0; n < pages.length; n++) {
      results.push(parseSinglePage(pages[n], objCache, n, dpi, type3GlyphMappings, destInfo));
    }
  }

  let pdfType = 'text';
  try { pdfType = determinePdfType(results.map((r) => r && r.pageStats).filter(Boolean), results.length).type; } catch { /*  */ }
  const layout = applyDocParagraphLayout(readLayoutDocInputs(objCache, pdfBytes, pages), results, { pdfType });
  assignPageLineNums(results.map((r) => (r ? r.pageObj : null)));
  const tables = promoteContinuationTables(results);
  assignResultIds(results, layout.notePatches, tables);
  results.tableLinkSuggestions = tables.suggestions;

  return results;
}

/**
 * Detect PDF type (text-native, OCR, or image) by counting visible vs invisible characters.
 * @param {Uint8Array} pdfBytes
 */
export function detectPdfType(pdfBytes) {
  const xrefOffset = findXrefOffset(pdfBytes);
  const xrefEntries = parseXref(pdfBytes, xrefOffset);
  const objCache = new ObjectCache(pdfBytes, xrefEntries);

  const pages = getPageObjects(objCache);
  const pageStats = [];

  for (let n = 0; n < pages.length; n++) {
    const { objText } = pages[n];
    const fonts = parsePageFonts(objText, objCache);
    const contentStreamText = getPageContentStream(objText, objCache);
    if (!contentStreamText) continue;

    // The page frame, the tokenization and the stream-size limit are those of the full parse, so the two agree on which text lies under a full-page image.
    const {
      initialCtm, visualWidthPts, visualHeightPts, scale,
    } = pageGeometry(pages[n], 72);
    const tokens = tokenizeContentStream(contentStreamText, textPassTokenizerOpts(contentStreamText, null));
    const pageBox = contentStreamText.length <= GRAPHICS_HEAVY_STREAM_BYTES ? [0, 0, visualWidthPts, visualHeightPts] : null;
    // Without ExtGStates, text hidden by zero fill alpha counts as visible and skews the verdict.
    const extGStates = parseFillAlphaExtGStates(objText, objCache, !!pageBox);
    /** @type {?Array<StreamDo>} */
    const pageDos = pageBox ? [] : null;
    const chars = executeTextOperators(tokens, fonts, scale, visualHeightPts, initialCtm, extGStates, undefined, undefined, null, null, pageDos);

    // Also count text inside Form XObjects: a document whose entire text layer lives there would otherwise misclassify as image-based.
    // Without the page box, text under the page scan counts as visible and skews the verdict.
    const formChars = extractFormXObjectText(
      objText, tokens, fonts, scale, visualHeightPts, initialCtm, objCache,
      {
        open: new Set(), drawn: new Set(), repeatTokens: REPEAT_FORM_TOKEN_BUDGET, forms: new Map(),
      },
      extGStates, undefined, undefined, null, null, '', pageDos,
      pageBox ? { pageBox, chars, paintsOpaquely: () => true } : null,
    );
    for (let ci = 0; ci < formChars.length; ci++) chars.push(formChars[ci]);

    const cs = scorePageChars(chars);
    pageStats.push({
      invisibleTextChars: cs.printable - cs.printableVis,
      printableVis: cs.printableVis,
      control: cs.control,
      controlVis: cs.controlVis,
    });
  }

  return determinePdfType(pageStats, pages.length);
}

/**
 * @typedef {{
 *   text: string, x: number, y: number, width: number, fontSize: number,
 *   zeroAdv: boolean, inkLeft: number, inkRight: number,
 *   fontInfo: { baseName: string, bold: boolean, italic: boolean, smallCaps: boolean,
 *     familyName: string, ascent: number, descent: number },
 *   _font?: any,
 *   _charCode?: number,
 *   superior?: boolean,
 *   skew?: number,
 *   stretch?: number,
 *   invisible: boolean,
 *   orientation: number,
 *   dirX: number, dirY: number,
 *   textColor?: ?number[],
 *   alpha?: number,
 *   renderMode?: number,
 *   strokeWidthPx?: number,
 *   strokeColor?: ?number[],
 *   artifact?: boolean,
 *   structTag?: ?string,
 *   mcid?: (number|null),
 *   _perpDist?: number,
 *   sharedStream?: boolean,
 *   _src?: ?{ op: number, elem: number, byte: number, nBytes: number, advPx: number, space: boolean, tx: number, ty: number, adv: number, ext: number, noAdv: boolean }
 * }} PositionedChar
 */

// Force Tagged fields for direction, skew and stretch on V8's shared glyph shape, so their usual whole values stay inline and only a fractional one allocates a `HeapNumber`.
// The keys are those of the creation literal in showLiteralString, in its order.
// The dummy glyph is rooted on `globalThis`, since a minifier drops an unused module constant.
Reflect.set(globalThis, Symbol.for('scribe.js tagged glyph'), {
  superior: false,
  zeroAdv: false,
  text: '',
  x: 0,
  y: 0,
  width: 0,
  inkLeft: 0,
  inkRight: 0,
  fontSize: 0,
  fontInfo: null,
  skew: null,
  stretch: null,
  _font: null,
  _charCode: 0,
  invisible: false,
  orientation: 0,
  dirX: null,
  dirY: null,
  _src: null,
  textColor: null,
  alpha: undefined,
  renderMode: undefined,
  strokeWidthPx: undefined,
  strokeColor: null,
  artifact: false,
  structTag: null,
  mcid: undefined,
  sharedStream: false,
  _perpDist: undefined,
});

/**
 * A font of a page's resources as parsePageFonts builds it.
 * Only the fields that text edits read are listed.
 * @typedef {{
 *   fontObjNum: ?number,
 *   baseName: string,
 *   familyName: string,
 *   toUnicode: Map<number, string>,
 *   encodingUnicode: Map<number, string>,
 *   widths: Map<number, number>,
 *   widthsUnreliable: boolean,
 *   defaultWidth: number,
 *   ascent: number,
 *   descent: number,
 *   bold: boolean,
 *   italic: boolean,
 *   type0: ?object,
 *   type3: ?object,
 *   isCIDFont: boolean,
 *   validCIDs: ?Set<number>,
 *   charCodeToCID: ?Map<number, number>,
 *   codespaceRanges: ?Array<{ bytes: number, low: number, high: number }>,
 *   verticalMode: boolean
 * }} PageFont
 */

/**
 * @typedef {{
 *   stream: TextPatchStream,
 *   streamIdx: number,
 *   tokIdx: number,
 *   start: number,
 *   end: number,
 *   op: string,
 *   tm: number[], tlm: number[], ctm: number[],
 *   tc: number, tw: number, tz: number, tl: number, trise: number, tr: number,
 *   fontTag: ?string, fontObjNum: ?number, fontSize: number, font: ?PageFont,
 *   textColor: number[], strokeColor: number[], lineWidth: number, fillAlpha: number,
 *   fillColorSrc: string, strokeColorSrc: string,
 *   tmAfter: number[], tlmAfter: number[],
 *   visible: ?number[]
 * }} ShowOp
 *   One show operator as the executor ran it.
 *   `start` and `end` span its operands and operator in its stream.
 *   `fillColorSrc` and `strokeColorSrc` are the content-stream operators that set its fill and stroke colors.
 *   `visible` is the region the operator paints into, in the page frame.
 *   It is the page box cut down by the clips and form boxes in force.
 *   A non-rectangular clip counts as its bounding box, so the region is never smaller than what the page shows.
 */

/**
 * @typedef {{ name: string, tokIdx: number, charsBefore: number, ctm: number[], visible: ?number[], opaque?: boolean }} StreamDo
 *   One `Do` operator of a stream as its executor met it.
 *   `charsBefore` counts the glyphs the stream had drawn by then.
 *   `visible` is the region visible at the operator, kept only for a glyph-op map.
 *   `opaque` is absent until the stream's paints are walked for the test for text under a full-page image.
 */

/**
 * @typedef {{
 *   stream: TextPatchStream,
 *   streams: Array<{ stream: TextPatchStream, text: string, tokens: Array<PDFToken>, segments: Array<import('./textPatch.js').PatchSegment>,
 *     fonts: Map<string, PageFont>, extGStates: Map<string, ExtGStatePaint>, colorSpaces: Map<string, {nInputs: number, tint: object}>,
 *     dos: Array<StreamDo> }>,
 *   ops: Array<ShowOp>,
 *   words: Map<string, Array<PositionedChar>>,
 *   glyphs: Array<PositionedChar>,
 *   pageHeightPts: number,
 *   scale: number
 * }} GlyphOpMap
 *   Maps each glyph a page's streams drew to the show op and the bytes that drew it, and carries the ops' state and the streams they index.
 *   `glyphs` lists every glyph the streams drew, in stream order and each once, before the parse merged duplicates.
 *   `words` maps each word to the glyphs that survived the merge.
 *   Each stream keeps the resource maps its operators ran with, so one of them can run again in a rewritten form.
 */

/**
 * Run a rewritten show operator under the state its original ran in.
 * The chars come out in the map's page-pixel frame, as the parser would place them once the rewrite is in the stream.
 * @param {GlyphOpMap} glyphOpMap
 * @param {ShowOp} op - The operator the rewrite replaces.
 * @param {string} text - The content-stream text that replaces the operator.
 * @param {Map<string, PageFont>} extraFonts - Faces the rewrite names that the stream's resources do not list.
 * @param {number} scale - Page pixels per point, as the map was parsed at.
 * @returns {{ chars: Array<PositionedChar>, ops: Array<ShowOp> }} The chars, each tagged with its place in one of `ops`, which carry the original's visible region.
 */
export function executeRewrittenOperator(glyphOpMap, op, text, extraFonts, scale) {
  const stream = glyphOpMap.streams[op.streamIdx];
  /** @type {GlyphOpMap} */
  const run = {
    stream: op.stream, streams: [{ ...stream, dos: [] }], ops: [], words: new Map(), glyphs: [], pageHeightPts: glyphOpMap.pageHeightPts,
  };
  const fonts = extraFonts.size > 0 ? new Map([...stream.fonts, ...extraFonts]) : stream.fonts;
  const extGStates = new Map(stream.extGStates);
  extGStates.set('GSpreview', { fillAlpha: op.fillAlpha });
  // The line-advancing forms move the line matrix before drawing, so they start from the line matrix and its leading.
  const lineOp = op.op === "'" || op.op === '"';
  const preamble = [
    'BT',
    `${(lineOp ? op.tlm : op.tm).map(formatPdfNumber).join(' ')} Tm`,
    lineOp ? `${formatPdfNumber(op.tl)} TL` : '',
    `${formatPdfNumber(op.tc)} Tc ${formatPdfNumber(op.tw)} Tw ${formatPdfNumber(op.tz)} Tz ${formatPdfNumber(op.trise)} Ts ${op.tr} Tr`,
    op.fontTag ? `/${op.fontTag} ${formatPdfNumber(op.fontSize)} Tf` : '',
    op.fillColorSrc,
    op.strokeColorSrc,
    `${formatPdfNumber(op.lineWidth)} w /GSpreview gs`,
  ].join('\n');
  const tokens = tokenizeContentStream(`${preamble}\n${text}\nET`);
  const chars = executeTextOperators(tokens, fonts, scale, glyphOpMap.pageHeightPts, op.ctm, extGStates, undefined, stream.colorSpaces, run, op.visible);
  return { chars, ops: run.ops };
}

/**
 * Execute text operators from tokenized content stream and extract positioned characters.
 * @param {Array<PDFToken>} tokens
 * @param {Map<string, object>} fonts
 * @param {number} scale - DPI scale factor (dpi/72)
 * @param {number} pageHeightPts - visual page height in PDF points (after /Rotate)
 * @param {number[]} [initialCtm] - initial CTM incorporating /Rotate transform
 * @param {Map<string, ExtGStatePaint>} [extGStates]
 * @param {{ tc: number, tw: number, tl: number, tz: number, trise: number, artifact?: boolean }} [inheritedTextState] - Text state inherited at Form XObject `Do` call time
 * @param {Map<string, {nInputs: number, tint: object}>} [colorSpaces] - Separation/DeviceN color spaces from /Resources
 * @param {?GlyphOpMap} [glyphOpMap] - When given, every show operator is recorded with the text state it ran in, and every emitted character records its place in that operator.
 * @param {?number[]} [initialVisible] - With a glyph-op map, the region visible when the stream starts, in the page frame.
 * @param {?Array<StreamDo>} [dos] - When given, receives every `Do` operator of the stream, in stream order.
 * @returns {Array<PositionedChar>}
 */
function executeTextOperators(tokens, fonts, scale, pageHeightPts, initialCtm, extGStates, inheritedTextState, colorSpaces, glyphOpMap = null, initialVisible = null, dos = null) {
  const chars = /** @type {Array<PositionedChar>} */ ([]);
  const streamIdx = glyphOpMap ? glyphOpMap.streams.length - 1 : -1;
  // The visible region and the path under construction, kept only for a glyph-op map, so an edit can tell a glyph it would push out of view.
  /** @type {?number[]} */
  let visible = initialVisible ? initialVisible.slice() : null;
  /** @type {?number[]} */
  let path = null;
  let pendingClip = false;
  const addPathPoint = (/** @type {number} */ x, /** @type {number} */ y) => {
    const px = ctm[0] * x + ctm[2] * y + ctm[4];
    const py = ctm[1] * x + ctm[3] * y + ctm[5];
    if (!path) path = [px, py, px, py];
    else {
      path[0] = Math.min(path[0], px);
      path[1] = Math.min(path[1], py);
      path[2] = Math.max(path[2], px);
      path[3] = Math.max(path[3], py);
    }
  };
  /** @type {?string} */
  let currentFontTag = null;

  // Graphics state
  let ctm = initialCtm ? initialCtm.slice() : [1, 0, 0, 1, 0, 0]; // current transformation matrix
  let tr = 0; // text rendering mode (0-7; mode 3 = invisible)
  /** @type {number[]} */
  let textColor = [0]; // current non-stroking (fill) color — default black
  let fillTintCS = null;
  let fillAlpha = 1; // current non-stroking alpha (from ExtGState /ca via `gs`)
  /** @type {number[]} */
  let strokeColor = [0];
  let strokeTintCS = null;
  let lineWidth = 1;
  // The operators that last set each color, kept only for a glyph-op map, so an edit can restore the page's ink after its own.
  let fillColorSrc = '0 g';
  let strokeColorSrc = '0 G';
  let fillCsSrc = '';
  let strokeCsSrc = '';
  /**
   * @type {Array<{ ctm: number[], tr: number, tc: number, tw: number, tz: number, tl: number, trise: number,
   *   fontSize: number, currentFont: any, currentFontTag: ?string, textColor: number[], fillAlpha: number, fillTintCS: ?{nInputs: number, tint: object},
   *   strokeColor: number[], strokeTintCS: ?{nInputs: number, tint: object}, lineWidth: number,
   *   fillColorSrc: string, strokeColorSrc: string, fillCsSrc: string, strokeCsSrc: string, visible: ?number[] }>}
   */
  const gsStack = [];

  let tm = [1, 0, 0, 1, 0, 0]; // text matrix
  let tlm = [1, 0, 0, 1, 0, 0]; // text line matrix
  let currentFont = null;
  let fontSize = 12;
  let tc = inheritedTextState ? inheritedTextState.tc : 0;
  let tw = inheritedTextState ? inheritedTextState.tw : 0;
  let tz = inheritedTextState ? inheritedTextState.tz : 100;
  let tl = inheritedTextState ? inheritedTextState.tl : 0;
  let trise = inheritedTextState ? inheritedTextState.trise : 0;

  /** @type {Array<any>} */
  const operandStack = [];

  // inheritedTextState.artifact carries the flag into Form XObjects.
  /** @type {Array<{tag: string, mcid: (number|null), art: boolean}>} */
  const mcStack = [];
  let artifactDepth = (inheritedTextState && inheritedTextState.artifact) ? 1 : 0;

  /**
   * Vertical-writing glyphs in draw order with their cell geometry in page pixels.
   * `op` is the drawing operator's token index, and `(ux, uy)` is the unit vector down the column.
   * `(x, y)` is the point half an em down the cell on the column centerline, and `length` is the vertical advance capped at one em.
   * @type {Array<{ char: PositionedChar, op: number, x: number, y: number, em: number, length: number, ux: number, uy: number }>}
   */
  const verticalCells = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (tok.type !== 'operator') {
      operandStack.push(tok);
      continue;
    }

    const op = tok.value;
    const charsBeforeOp = chars.length;

    switch (op) {
      // Graphics state operators
      case 'q':
        gsStack.push({
          ctm: ctm.slice(),
          tr,
          tc,
          tw,
          tz,
          tl,
          trise,
          fontSize,
          currentFont,
          currentFontTag,
          textColor: textColor.slice(),
          fillAlpha,
          fillTintCS,
          strokeColor: strokeColor.slice(),
          strokeTintCS,
          lineWidth,
          fillColorSrc,
          strokeColorSrc,
          fillCsSrc,
          strokeCsSrc,
          visible: visible ? visible.slice() : null,
        });
        clearStack(operandStack);
        break;

      case 'Q':
        if (gsStack.length > 0) {
          const saved = /** @type {NonNullable<ReturnType<typeof gsStack.pop>>} */ (gsStack.pop());
          ctm = saved.ctm;
          tr = saved.tr;
          tc = saved.tc;
          tw = saved.tw;
          tz = saved.tz;
          tl = saved.tl;
          trise = saved.trise;
          fontSize = saved.fontSize;
          currentFont = saved.currentFont;
          currentFontTag = saved.currentFontTag;
          textColor = saved.textColor;
          fillAlpha = saved.fillAlpha;
          fillTintCS = saved.fillTintCS;
          strokeColor = saved.strokeColor;
          strokeTintCS = saved.strokeTintCS;
          lineWidth = saved.lineWidth;
          fillColorSrc = saved.fillColorSrc;
          strokeColorSrc = saved.strokeColorSrc;
          fillCsSrc = saved.fillCsSrc;
          strokeCsSrc = saved.strokeCsSrc;
          visible = saved.visible;
        }
        clearStack(operandStack);
        break;

      case 'cm': {
        if (operandStack.length >= 6) {
          const n = operandStack.length;
          ctm = matMul([operandStack[n - 6].value, operandStack[n - 5].value, operandStack[n - 4].value, operandStack[n - 3].value, operandStack[n - 2].value, operandStack[n - 1].value], ctm);
        }
        clearStack(operandStack);
        break;
      }

      // Text object operators
      case 'BT':
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
        clearStack(operandStack);
        break;

      case 'ET':
        clearStack(operandStack);
        break;

      case 'BDC':
      case 'BMC': {
        const tagTok = operandStack[0];
        const tag = (tagTok && tagTok.type === 'name') ? tagTok.value : '';
        const propsTok = operandStack[1];
        let mcid = null;
        if (propsTok && propsTok.type === 'dict' && typeof propsTok.value === 'string') {
          const mm = /\/MCID\s+(\d+)/.exec(propsTok.value);
          if (mm) mcid = parseInt(mm[1], 10);
        }
        const art = tag === 'Artifact';
        mcStack.push({ tag, mcid, art });
        if (art) artifactDepth++;
        clearStack(operandStack);
        break;
      }

      case 'EMC': {
        const popped = mcStack.pop();
        if (popped && popped.art && artifactDepth > 0) artifactDepth--;
        clearStack(operandStack);
        break;
      }

      case 'Tf': {
        const size = operandStack.length >= 2 ? operandStack[operandStack.length - 1] : null;
        const name = operandStack.length >= 2 ? operandStack[operandStack.length - 2] : null;
        if (name && name.type === 'name' && size && size.type === 'number') {
          currentFontTag = decodePdfName(name.value);
          currentFont = fonts.get(currentFontTag) || null;
          // Preserve the sign: PDFlib emits a negative font size with a Y-flip CTM and negative Tz that compose to a positive overall scale.
          // Taking abs() here flips the sign of the glyph advances and reverses the glyph order within each line.
          fontSize = size.value;
        }
        clearStack(operandStack);
        break;
      }

      case 'Tc':
        if (operandStack.length >= 1) tc = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      case 'Tw':
        if (operandStack.length >= 1) tw = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      case 'Tz':
        if (operandStack.length >= 1) tz = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      case 'TL':
        if (operandStack.length >= 1) tl = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      case 'Tr':
        if (operandStack.length >= 1) tr = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      case 'Ts':
        if (operandStack.length >= 1) trise = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      case 'Tm': {
        if (operandStack.length >= 6) {
          const n = operandStack.length;
          tm = [operandStack[n - 6].value, operandStack[n - 5].value, operandStack[n - 4].value, operandStack[n - 3].value, operandStack[n - 2].value, operandStack[n - 1].value];
          tlm = tm.slice();
        }
        clearStack(operandStack);
        break;
      }

      case 'Td': {
        if (operandStack.length >= 2) {
          const tx = operandStack[operandStack.length - 2].value;
          const ty = operandStack[operandStack.length - 1].value;
          tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
            tx * tlm[0] + ty * tlm[2] + tlm[4],
            tx * tlm[1] + ty * tlm[3] + tlm[5]];
          tm = tlm.slice();
        }
        clearStack(operandStack);
        break;
      }

      case 'TD': {
        if (operandStack.length >= 2) {
          const tx = operandStack[operandStack.length - 2].value;
          const ty = operandStack[operandStack.length - 1].value;
          tl = -ty;
          tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
            tx * tlm[0] + ty * tlm[2] + tlm[4],
            tx * tlm[1] + ty * tlm[3] + tlm[5]];
          tm = tlm.slice();
        }
        clearStack(operandStack);
        break;
      }

      case 'T*': {
        const tx = 0;
        const ty = -tl;
        tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
          tx * tlm[0] + ty * tlm[2] + tlm[4],
          tx * tlm[1] + ty * tlm[3] + tlm[5]];
        tm = tlm.slice();
        clearStack(operandStack);
        break;
      }

      case 'Tj':
      case 'TJ':
      case "'":
      case '"': {
        // The show op records the state the operator starts in, before the line-advancing forms move to the next line.
        /** @type {?ShowOp} */
        const showOp = glyphOpMap ? {
          stream: glyphOpMap.stream,
          streamIdx,
          tokIdx: i,
          start: operandStack.length > 0 && typeof operandStack[0].start === 'number' ? operandStack[0].start : tok.start,
          end: tok.start + op.length,
          op,
          tm: tm.slice(),
          tlm: tlm.slice(),
          ctm: ctm.slice(),
          tc,
          tw,
          tz,
          tl,
          trise,
          tr,
          fontTag: currentFontTag,
          fontObjNum: currentFont && Number.isFinite(currentFont.fontObjNum) ? currentFont.fontObjNum : null,
          fontSize,
          font: currentFont,
          textColor: textColor.slice(),
          strokeColor: strokeColor.slice(),
          lineWidth,
          fillAlpha,
          fillColorSrc,
          strokeColorSrc,
          tmAfter: tm,
          tlmAfter: tlm,
          visible: visible ? visible.slice() : null,
        } : null;
        const opIdx = glyphOpMap ? glyphOpMap.ops.length : -1;
        if (op === "'" || op === '"') {
          if (op === '"' && operandStack.length >= 3) {
            tw = operandStack[operandStack.length - 3].value;
            tc = operandStack[operandStack.length - 2].value;
            // The glyphs are drawn with the operands' spacing, so the show op records that instead of the spacing the operator starts in.
            if (showOp) {
              showOp.tc = tc;
              showOp.tw = tw;
            }
          }
          tlm = [tlm[0], tlm[1], tlm[2], tlm[3], -tl * tlm[2] + tlm[4], -tl * tlm[3] + tlm[5]];
          tm = tlm.slice();
        }
        if (operandStack.length >= 1 && currentFont) {
          const operand = operandStack[operandStack.length - 1];
          const elems = op === 'TJ' ? (operand.type === 'array' ? operand.value : []) : [operand];
          for (let ei = 0; ei < elems.length; ei++) {
            const elem = elems[ei];
            if (elem.type === 'hexstring') {
              showHexString(elem.value, currentFont, fontSize, tm, ctm, tc, tw, tz, tr, trise, chars, scale, pageHeightPts, opIdx, ei);
            } else if (elem.type === 'string') {
              showLiteralString(elem.value, currentFont, fontSize, tm, ctm, tc, tw, tz, tr, trise, chars, scale, pageHeightPts, opIdx, ei);
            } else if (elem.type === 'number') {
              if (currentFont.verticalMode) {
                const adjustment = elem.value / 1000 * fontSize;
                tm[4] -= adjustment * tm[2];
                tm[5] -= adjustment * tm[3];
              } else {
                const adjustment = elem.value / 1000 * fontSize * tz / 100;
                tm[4] -= adjustment * tm[0];
                tm[5] -= adjustment * tm[1];
              }
            }
          }
        }
        if (showOp) {
          showOp.tmAfter = tm.slice();
          showOp.tlmAfter = tlm.slice();
          glyphOpMap.ops.push(showOp);
        }
        clearStack(operandStack);
        break;
      }

      // These operators also select a device color space, deselecting any named color space chosen by `cs`.
      case 'g': case 'rg': case 'k':
        textColor = operandStack.map((t) => t.value);
        fillTintCS = null;
        if (glyphOpMap) { fillColorSrc = `${operandStack.map(serializeContentToken).join(' ')} ${op}`; fillCsSrc = ''; }
        clearStack(operandStack);
        break;

      case 'G': case 'RG': case 'K':
        strokeColor = operandStack.map((t) => t.value);
        strokeTintCS = null;
        if (glyphOpMap) { strokeColorSrc = `${operandStack.map(serializeContentToken).join(' ')} ${op}`; strokeCsSrc = ''; }
        clearStack(operandStack);
        break;

      case 'cs': {
        const csName = operandStack.length >= 1 ? operandStack[operandStack.length - 1].value : '';
        fillTintCS = (colorSpaces && colorSpaces.get(csName)) || null;
        if (glyphOpMap) { fillCsSrc = `${operandStack.map(serializeContentToken).join(' ')} cs`; fillColorSrc = fillCsSrc; }
        clearStack(operandStack);
        break;
      }

      case 'CS': {
        const csName = operandStack.length >= 1 ? operandStack[operandStack.length - 1].value : '';
        strokeTintCS = (colorSpaces && colorSpaces.get(csName)) || null;
        if (glyphOpMap) { strokeCsSrc = `${operandStack.map(serializeContentToken).join(' ')} CS`; strokeColorSrc = strokeCsSrc; }
        clearStack(operandStack);
        break;
      }

      // Stored raw, a Separation/DeviceN component reads as gray and inverts the color (tint 1 = full ink, gray 1 = white).
      case 'sc': case 'scn': {
        let resolved = null;
        if (fillTintCS) {
          const comps = operandStack.map((t) => t.value).filter((v) => typeof v === 'number');
          if (comps.length === fillTintCS.nInputs) {
            const rgb = tintComponentsToRGB(fillTintCS.tint, comps);
            if (rgb) resolved = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
          }
        }
        textColor = resolved || operandStack.map((t) => t.value);
        if (glyphOpMap) fillColorSrc = `${fillCsSrc ? `${fillCsSrc} ` : ''}${operandStack.map(serializeContentToken).join(' ')} ${op}`;
        clearStack(operandStack);
        break;
      }

      case 'SC': case 'SCN': {
        let resolved = null;
        if (strokeTintCS) {
          const comps = operandStack.map((t) => t.value).filter((v) => typeof v === 'number');
          if (comps.length === strokeTintCS.nInputs) {
            const rgb = tintComponentsToRGB(strokeTintCS.tint, comps);
            if (rgb) resolved = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
          }
        }
        strokeColor = resolved || operandStack.map((t) => t.value);
        if (glyphOpMap) strokeColorSrc = `${strokeCsSrc ? `${strokeCsSrc} ` : ''}${operandStack.map(serializeContentToken).join(' ')} ${op}`;
        clearStack(operandStack);
        break;
      }

      case 'w':
        if (operandStack.length >= 1) lineWidth = operandStack[operandStack.length - 1].value;
        clearStack(operandStack);
        break;

      // Graphics state parameters (sets non-stroking alpha via /ca).
      case 'gs': {
        if (operandStack.length >= 1 && extGStates) {
          const nameTok = operandStack[operandStack.length - 1];
          if (nameTok && nameTok.type === 'name') {
            const entry = extGStates.get(nameTok.value);
            if (entry && entry.fillAlpha !== null && entry.fillAlpha !== undefined) {
              fillAlpha = entry.fillAlpha;
            }
          }
        }
        clearStack(operandStack);
        break;
      }

      // Path construction and clipping, kept only for a glyph-op map.
      // The region an operator paints into is the page box cut down by the clips in force.
      case 'm': case 'l':
        if (visible && operandStack.length >= 2) addPathPoint(operandStack[operandStack.length - 2].value, operandStack[operandStack.length - 1].value);
        clearStack(operandStack);
        break;
      case 'c': case 'v': case 'y':
        if (visible) for (let k = 0; k + 1 < operandStack.length; k += 2) addPathPoint(operandStack[k].value, operandStack[k + 1].value);
        clearStack(operandStack);
        break;
      case 're':
        if (visible && operandStack.length >= 4) {
          const n = operandStack.length;
          const x = operandStack[n - 4].value; const y = operandStack[n - 3].value; const w = operandStack[n - 2].value; const h = operandStack[n - 1].value;
          addPathPoint(x, y);
          addPathPoint(x + w, y);
          addPathPoint(x + w, y + h);
          addPathPoint(x, y + h);
        }
        clearStack(operandStack);
        break;
      case 'W': case 'W*':
        pendingClip = true;
        clearStack(operandStack);
        break;
      case 'n': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': case 'S': case 's':
        if (pendingClip && visible) {
          visible = path ? intersectRects(visible, path) : [0, 0, 0, 0];
        }
        pendingClip = false;
        path = null;
        clearStack(operandStack);
        break;
      case 'Do':
        if (dos && operandStack.length >= 1) {
          dos.push({
            name: operandStack[operandStack.length - 1].value, tokIdx: i, charsBefore: chars.length, ctm, visible: visible ? visible.slice() : null,
          });
        }
        clearStack(operandStack);
        break;

      default:
        clearStack(operandStack);
        break;
    }

    // Tag newly-added chars with the current text color, alpha, artifact flag, and innermost structural tag/MCID.
    if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') {
      const inArtifact = artifactDepth > 0;
      let structTag = null; let mcid = null;
      for (let s = mcStack.length - 1; s >= 0; s--) {
        if (STRUCTURAL_MC_TAGS.has(mcStack[s].tag)) { structTag = mcStack[s].tag; mcid = mcStack[s].mcid; break; }
      }
      // Faux-bold state: modes 1/2 stroke the glyph outlines with the pen in user space, so the effective width scales with the CTM, not the text matrix.
      const stroked = tr === 1 || tr === 2;
      const strokeWidthPx = stroked ? lineWidth * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) * scale : 0;
      // Zero fill alpha paints nothing at a fill-only render mode, so it hides text the same way mode 3 does.
      // The stroking modes (1/2/5/6) get their ink from the stroke, which fill alpha does not govern.
      const fillHidden = fillAlpha === 0 && tr !== 1 && tr !== 2 && tr !== 5 && tr !== 6;
      for (let ci = charsBeforeOp; ci < chars.length; ci++) {
        chars[ci].textColor = textColor;
        chars[ci].alpha = fillAlpha;
        if (fillHidden) chars[ci].invisible = true;
        if (stroked) {
          chars[ci].renderMode = tr;
          chars[ci].strokeWidthPx = strokeWidthPx;
          chars[ci].strokeColor = strokeColor;
        }
        if (inArtifact) chars[ci].artifact = true;
        if (structTag) { chars[ci].structTag = structTag; chars[ci].mcid = mcid; }
        if (glyphOpMap) glyphOpMap.glyphs.push(chars[ci]);
      }
      if (currentFont?.verticalMode) {
        const m = matMul(tm, ctm);
        const yLen = Math.hypot(m[2], m[3]) || 1;
        const sign = fontSize < 0 ? -1 : 1;
        const em = Math.abs(fontSize) * yLen * scale;
        for (let ci = charsBeforeOp; ci < chars.length; ci++) {
          const char = chars[ci];
          const code = /** @type {number} */ (char._charCode);
          const cid = currentFont.charCodeToCID?.get(code) ?? code;
          const { w1, cellTop } = verticalGlyphMetrics(currentFont, cid);
          const dx = (currentFont.widths.get(cid) ?? currentFont.defaultWidth) / 2000 * fontSize * tz / 100;
          const dy = (cellTop - 0.5) * fontSize;
          verticalCells.push({
            char,
            op: i,
            x: char.x + (dx * m[0] + dy * m[2]) * scale,
            y: char.y - (dx * m[1] + dy * m[3]) * scale,
            em,
            length: em * Math.min(Math.abs(w1), 1),
            ux: (-m[2] * sign) / yLen,
            uy: (m[3] * sign) / yLen,
          });
        }
      }
    }
  }

  // Represent each vertical-writing column as a line rotated 90 degrees clockwise so downstream line grouping handles it.
  // Detect columns from the step between consecutive glyphs because PDF producers can place each column glyph separately or set a horizontal line in a vertical-writing font.
  if (verticalCells.length > 0) {
    /** @type {Map<PositionedChar['fontInfo'], PositionedChar['fontInfo']>} */
    const turnedInfo = new Map();
    /** @type {typeof verticalCells} */
    let run = [];
    let isColumn = false;
    /** @type {Set<(typeof verticalCells)[number]>} */
    const inColumn = new Set();
    const settle = () => {
      if (isColumn) for (const cell of run) inColumn.add(cell);
      for (const {
        char, x, y, em, length, ux, uy,
      } of isColumn ? run : []) {
        // Override ascent and descent to 500 and -500 so rotated word boxes span one em centered on the column centerline.
        let info = turnedInfo.get(char.fontInfo);
        if (!info) { info = { ...char.fontInfo, ascent: 500, descent: -500 }; turnedInfo.set(char.fontInfo, info); }
        char.fontInfo = info;
        char.x = x - (em / 2) * ux;
        char.y = y - (em / 2) * uy;
        char.width = length;
        char.inkLeft = 0;
        char.inkRight = length;
        char.dirX = ux;
        char.dirY = uy;
        char.orientation = (char.orientation + 1) % 4;
      }
      run = [];
      isColumn = false;
    };
    /** @type {?(typeof verticalCells)[number]} */
    let prev = null;
    for (const cell of verticalCells) {
      if (cell.char.text.trim() === '') {
        if (run.length > 0) run.push(cell);
        continue;
      }
      if (prev) {
        const dx = cell.x - prev.x;
        const dy = cell.y - prev.y;
        const down = (dx * prev.ux + dy * prev.uy) / prev.em;
        const aligned = Math.abs(dx * prev.uy - dy * prev.ux) <= 0.3 * prev.em && prev.char.orientation === cell.char.orientation;
        if (aligned && down >= 0.3 && down <= 3.5) isColumn = true;
        else if (!aligned || Math.abs(down) >= 0.3) settle();
      }
      run.push(cell);
      prev = cell;
    }
    settle();

    // Downstream duplicate filters miss vertical redraws offset beyond about 0.05 em, so snap a slightly offset redraw onto the first glyph's position.
    // Require a different operator because a single operator can set repeated characters tightly, whereas a redraw comes from a separate operator.
    /** @type {Map<string, typeof verticalCells>} */
    const firstPasses = new Map();
    for (const cell of [...inColumn, ...verticalCells.filter((c) => !inColumn.has(c))]) {
      const { char, em } = cell;
      const sameText = firstPasses.get(char.text) || [];
      const first = sameText.find((c) => c.op !== cell.op && c.char.fontInfo.baseName === char.fontInfo.baseName
        && Math.abs(c.em - em) < 0.05 * em && Math.abs(c.x - cell.x) < 0.2 * em && Math.abs(c.y - cell.y) < 0.2 * em);
      if (!first) {
        sameText.push(cell);
        firstPasses.set(char.text, sameText);
      } else if (inColumn.has(first) && !inColumn.has(cell)) {
        // The duplicate filter ignores orientation and keeps whichever glyph was drawn first, so snapping an earlier redraw would keep the unrotated copy.
        // Move it off the page so the page filter drops it instead.
        char.x = -Infinity;
      } else {
        char.x = first.char.x;
        char.y = first.char.y;
      }
    }
  }

  return chars;
}

// Combining and spacing-modifier marks are positioned with gaps that are accent placement, not word spacing, so a boundary touching one never splits under the per-font thresholds.
const WORDGAP_MARK_RE = /[\u0060\u00A8\u00B4\u02BB\u02BC\u02C6-\u02DF\u0300-\u036F]/;

/**
 * Decode a hex string operand and show its characters.
 * @param {string} hex
 * @param {object} font
 * @param {number} fontSize
 * @param {number[]} tm - text matrix (modified in place)
 * @param {number[]} ctm - current transformation matrix
 * @param {number} tc
 * @param {number} tw
 * @param {number} tz - horizontal scaling percentage (Tz, 100 = normal)
 * @param {number} tr - text rendering mode
 * @param {number} trise - text rise (unscaled text-space units)
 * @param {Array<PositionedChar>} chars
 * @param {number} scale
 * @param {number} pageHeightPts - page height in PDF points
 * @param {number} [opIdx] - Index of the show operator in the glyph-op map, or -1 without one.
 * @param {number} [elemIdx] - Index of the string within a TJ array, 0 for the other show operators.
 */
function showHexString(hex, font, fontSize, tm, ctm, tc, tw, tz, tr, trise, chars, scale, pageHeightPts, opIdx = -1, elemIdx = 0) {
  let str = '';
  for (let i = 0; i + 1 <= hex.length; i += 2) {
    str += String.fromCharCode(parseInt(hex.substring(i, i + 2), 16));
  }
  showLiteralString(str, font, fontSize, tm, ctm, tc, tw, tz, tr, trise, chars, scale, pageHeightPts, opIdx, elemIdx);
}

/**
 * Decode literal string and show characters.
 * @param {string} str
 * @param {any} font
 * @param {number} fontSize
 * @param {number[]} tm
 * @param {number[]} ctm
 * @param {number} tc
 * @param {number} tw
 * @param {number} tz - horizontal scaling percentage (Tz, 100 = normal)
 * @param {number} tr - text rendering mode
 * @param {number} trise - text rise (unscaled text-space units)
 * @param {Array<PositionedChar>} chars
 * @param {number} scale
 * @param {number} pageHeightPts
 * @param {number} [opIdx] - Index of the show operator in the glyph-op map, or -1 without one.
 * @param {number} [elemIdx] - Index of the string within a TJ array, 0 for the other show operators.
 */
function showLiteralString(str, font, fontSize, tm, ctm, tc, tw, tz, tr, trise, chars, scale, pageHeightPts, opIdx = -1, elemIdx = 0) {
  const hScale = Math.hypot(tm[0] * ctm[0] + tm[1] * ctm[2], tm[0] * ctm[1] + tm[1] * ctm[3]);
  // A faux-oblique shear lengthens the y axis without making the glyphs taller, so vScale is the y axis's extent perpendicular to the x axis.
  const trmA = tm[0] * ctm[0] + tm[1] * ctm[2];
  const trmB = tm[0] * ctm[1] + tm[1] * ctm[3];
  const trmC = tm[2] * ctm[0] + tm[3] * ctm[2];
  const trmD = tm[2] * ctm[1] + tm[3] * ctm[3];
  const vScale = hScale > 0 ? Math.abs(trmA * trmD - trmB * trmC) / hScale : Math.hypot(trmC, trmD);
  let byteOff = 0;

  const dirX = tm[0] * ctm[0] + tm[1] * ctm[2];
  const dirY = -(tm[0] * ctm[1] + tm[1] * ctm[3]);
  const dirMag = Math.hypot(dirX, dirY);
  let orientation = 0;
  if (dirMag > 0.001) {
    const ndx = dirX / dirMag;
    const ndy = dirY / dirMag;
    if (Math.abs(ndx) < 0.5 && ndy >= 0.5) orientation = 1;
    else if (ndx <= -0.5 && Math.abs(ndy) < 0.5) orientation = 2;
    else if (Math.abs(ndx) < 0.5 && ndy <= -0.5) orientation = 3;
  }

  // Type0/CID fonts typically use 2-byte encoding, but some CMaps define
  // 1-byte or mixed-width codespace ranges (e.g. OneByteIdentityH).
  const isCID = font.type0 || font.isCIDFont;
  const csRanges = font.codespaceRanges;
  const fixedWidth = isCID && csRanges ? 0 : (isCID ? 2 : 1);
  const codeIter = fixedWidth ? null : decodeTextCodes(str, csRanges, 2);
  for (let pos = 0; ; pos += fixedWidth) {
    let charCode;
    let numBytes;
    if (fixedWidth) {
      if (pos + fixedWidth > str.length) break;
      charCode = fixedWidth === 2 ? (str.charCodeAt(pos) << 8) | str.charCodeAt(pos + 1) : str.charCodeAt(pos);
      numBytes = fixedWidth;
    } else {
      const step = codeIter.next();
      if (step.done) break;
      charCode = step.value.charCode;
      numBytes = step.value.numBytes;
    }
    const codeByte = byteOff;
    byteOff += numBytes;
    const toUnicodeValue = font.toUnicode.get(charCode);
    const encodingValue = font.encodingUnicode?.get(charCode);
    let unicode = toUnicodeValue || encodingValue;

    // Broken ToUnicode maps can flip ASCII letter case while still mapping to the same underlying letter (e.g. E->e).
    // For fonts flagged by parsePageFonts, prefer encodingUnicode's case for those one-letter conflicts.
    if (font.preferEncodingCase
      && toUnicodeValue
      && encodingValue
      && toUnicodeValue.length === 1
      && encodingValue.length === 1
      && /[A-Za-z]/.test(toUnicodeValue)
      && /[A-Za-z]/.test(encodingValue)
      && toUnicodeValue !== encodingValue
      && toUnicodeValue.toLowerCase() === encodingValue.toLowerCase()) {
      unicode = encodingValue;
    }

    let fallbackUsed = false;
    if (!unicode) {
      // CFF charset says this CID has no glyph — skip emission and advance.
      if (isCID && font.validCIDs && !font.validCIDs.has(charCode)) continue;
      if (font.cmaplessNoToUnicode) {
        unicode = glyphOutlineEmpty(font, charCode) === true && (font.widths.get(charCode) ?? font.defaultWidth) > 0 ? ' ' : '�';
      } else {
        unicode = String.fromCharCode(charCode);
      }
      fallbackUsed = true;
    }
    // Collapse any all-whitespace mapping to a single U+0020.
    // Producers also pad a visible glyph's mapping with the break that followed it in their source, as in <0065000A> for a line-final "e".
    // Spacing between words comes from glyph positions here, so that padding would only end up inside a word.
    if (/^\s+$/.test(unicode)) unicode = ' ';
    else unicode = unicode.replace(/^\s+|\s+$/g, '');
    // A ToUnicode value of U+0000 declares that the glyph maps to no text, so it contributes no character while keeping its advance.
    // Falling through to the charCode fallback would instead fabricate a plausible-wrong letter for CID fonts.
    let dropNoTextMapping = false;
    if (!fallbackUsed && unicode.indexOf('\u0000') !== -1) {
      unicode = unicode.split('\u0000').join('');
      dropNoTextMapping = unicode === '';
    }
    // A CID font's /W advances are keyed by CID, which equals the content-stream code only under Identity encoding, so a non-Identity CMap needs the lookup by mapped CID.
    // Otherwise every code misses /W and falls to /DW, which some generators set to 0, collapsing every glyph advance to zero.
    // Simple fonts have no charCodeToCID and keep the code-keyed lookup.
    const widthKey = isCID && font.charCodeToCID ? (font.charCodeToCID.get(charCode) ?? charCode) : charCode;
    const glyphWidth = (font.widths.get(widthKey) ?? font.defaultWidth) / 1000 * fontSize;
    // For placeholder-d1 Type3 fonts, font.widths reports 1 em for every glyph.
    // visualGlyphWidth is the path-derived right edge, used for the emitted rectangle only.
    // Tm advance keeps glyphWidth so cursor positioning across glyphs is unchanged.
    let visualSpan = font.glyphVisualWidths?.get(charCode);
    // A code with no dictionary advance gets its ink span from the font program on first use, so its box covers the ink the raster paints.
    if (visualSpan === undefined && glyphWidth === 0 && !font.type3) visualSpan = zeroAdvanceGlyphSpan(font, charCode);
    // A Type 3 placeholder width draws the box from the glyph's own right edge; every other font keeps the dictionary advance as its box width and carries the ink span beside it.
    const visualGlyphWidth = font.type3 && visualSpan ? visualSpan.right / 1000 * fontSize : glyphWidth;
    const boxWidth = Math.abs(visualGlyphWidth * tz / 100) * hScale * scale;
    const zeroAdvanceSpan = !!visualSpan && glyphWidth === 0 && !font.type3;
    // Keep pxPerUnit signed so negative fontSize or Tz mirrors the ink span across the pen, then order the two endpoints.
    const pxPerUnit = fontSize * (tz / 100) * hScale * scale / 1000;
    const inkA = zeroAdvanceSpan ? visualSpan.left * pxPerUnit : 0;
    const inkB = zeroAdvanceSpan ? visualSpan.right * pxPerUnit : boxWidth;
    const inkLeft = Math.min(inkA, inkB, 0);
    const inkRight = Math.max(inkA, inkB);

    // Drop fallback emissions of unmapped control-byte glyph codes.
    const dropFallbackControl = fallbackUsed && !isCID && unicode.length === 1
      && (unicode.charCodeAt(0) < 0x20 || unicode.charCodeAt(0) === 0x7F);

    // Transform text position through CTM to get page-space coordinates.
    let ox = tm[2] * trise + tm[4];
    let oy = tm[3] * trise + tm[5];
    const vert = font.verticalMode ? verticalGlyphMetrics(font, widthKey) : null;
    if (vert) {
      const vx = vert.vx * fontSize * tz / 100;
      const vy = vert.vy * fontSize;
      ox -= vx * tm[0] + vy * tm[2];
      oy -= vx * tm[1] + vy * tm[3];
    }
    const pageX = ctm[0] * ox + ctm[2] * oy + ctm[4];
    const pageY = ctm[1] * ox + ctm[3] * oy + ctm[5];

    const isWordSpace = numBytes === 1 && charCode === 0x20;
    const advance = vert
      ? vert.w1 * fontSize + tc + (isWordSpace ? tw : 0)
      : (glyphWidth + tc + (isWordSpace ? tw : 0)) * tz / 100;

    // A damaged stream can run a transform out to infinity, and a glyph that gets no position from it is not placed.
    // Adobe PDFMaker's ZWAdobeF carries Word's hidden bookmark and footnote ids, which are not text; the codes keep their advance below.
    if (!dropFallbackControl && !dropNoTextMapping && font.baseName !== 'ZWAdobeF' && Number.isFinite(pageX) && Number.isFinite(pageY) && Number.isFinite(hScale) && Number.isFinite(vScale)) {
      const shearDen = tm[0] * tm[0] + tm[1] * tm[1];
      const shearRaw = shearDen > 0 ? (tm[0] * tm[2] + tm[1] * tm[3]) / shearDen : 0;
      const matrixShear = Math.abs(shearRaw) > 0.05 ? Math.round(shearRaw * 1e4) / 1e4 : 0;
      // The drawn glyph is this many times its normal width at the emitted fontSize.
      const matrixStretch = vScale > 0 ? Math.round(((hScale * tz) / (100 * vScale)) * 1e4) / 1e4 : 1;
      // OpenType superior figures (InDesign's sups feature) draw the superscript entirely in glyph ink.
      // The stream declares the surrounding size on the shared baseline, so glyph identity is the only superscript evidence.
      const glyphName = font.charCodeToGlyphName ? font.charCodeToGlyphName.get(charCode) : undefined;
      chars.push({
        superior: glyphName !== undefined && /\.(superior|sups)$/.test(glyphName),
        // A glyph with no advance (a back-kerned accent, a TeX accent, a combining mark) leaves the pen where it was, so the gap after it is measured from the word's running right extent.
        zeroAdv: glyphWidth === 0,
        text: unicode,
        x: pageX * scale,
        y: (pageHeightPts - pageY) * scale,
        width: boxWidth,
        // The ink's horizontal span from the pen, which for a mark drawn over the preceding glyph lies entirely left of it.
        inkLeft,
        inkRight,
        fontSize: Math.abs(fontSize * vScale * scale),
        fontInfo: fontInfoFor(font, tr === 1 || tr === 2, matrixShear !== 0),
        skew: matrixShear,
        stretch: Math.abs(matrixStretch - 1) > 0.01 ? matrixStretch : 0,
        _font: font,
        _charCode: charCode,
        invisible: tr === 3, // the per-op tag loop also sets this for zero-fill-alpha text, and hideCharsUnderFullPageImage for text under an opaque full-page image
        orientation,
        dirX,
        dirY,
        // Every field a glyph gets later is listed here, so all glyphs share one shape.
        _src: opIdx >= 0 ? {
          op: opIdx,
          elem: elemIdx,
          byte: codeByte,
          nBytes: numBytes,
          advPx: advance * hScale * scale,
          space: isWordSpace,
          tx: tm[4],
          ty: tm[5],
          adv: advance,
          // The glyph's extent along the line, built as `adv` is with the font's stated advance standing in for a dictionary advance of 0.
          // It carries the operator's spacing as `adv` does, since the edit planner subtracts that spacing from whichever of the two it is given.
          ext: zeroAdvanceSpan && visualSpan.adv > 0 ? advance + visualSpan.adv / 1000 * fontSize * tz / 100 : advance,
          // When visualSpan is null, an embedded font has no painted outline, whereas a non-embedded font has unknown metrics so edits must refuse it.
          // WORDGAP_MARK_RE also excludes spacing accents outside \p{M}, while \p{M} covers combining marks across all scripts.
          noAdv: glyphWidth === 0 && !font.type3 && unicode.trim() !== ''
            && (visualSpan ? visualSpan.adv === 0 : !(font.type0?.fontFile || font.type1?.fontFile))
            && !WORDGAP_MARK_RE.test(unicode) && !/\p{M}/u.test(unicode),
        } : null,
        textColor: null,
        alpha: undefined,
        renderMode: undefined,
        strokeWidthPx: undefined,
        strokeColor: null,
        artifact: false,
        structTag: null,
        mcid: undefined,
        sharedStream: false,
        _perpDist: undefined,
      });
    }

    tm[4] += advance * tm[vert ? 2 : 0];
    tm[5] += advance * tm[vert ? 3 : 1];
  }
}

/**
 * Convert one detected table into a LayoutDataTable attached to `dataTablePage`.
 * Row bounds prefer exact drawn-line bottoms, then disjoint row-band bottoms, then text bottoms.
 * @param {import("./detectPdfTables.js").DetectedTable} dt
 * @param {LayoutDataTablePage} dataTablePage
 * @param {OcrPage} pageObj
 */
function convertDetectedTable(dt, dataTablePage, pageObj) {
  const dataTable = new LayoutDataTable(dataTablePage);
  // Build column bboxes from colSeparators, spanning the full table height.
  const separators = [dt.bbox.left, ...dt.colSeparators, dt.bbox.right];
  for (let i = 0; i < separators.length - 1; i++) {
    const colBbox = {
      left: separators[i], top: dt.bbox.top, right: separators[i + 1], bottom: dt.bbox.bottom,
    };
    dataTable.boxes.push(new LayoutDataColumn(colBbox, dataTable));
  }
  dataTable.detectionMethod = dt.detectionMethod || 'text';
  dataTable.bandColor = dt.rowBandRegion?.bandColor ?? null;
  dataTable.title = dt.title || null;
  // Some candidates carry rows for only part of their final bbox, which would fuse everything above into one megarow.
  if (dt.rows && dt.rows.length > 0) {
    // A band overlapping another band is 2-D header geometry (a rowspan title, stacked colspan cells), not a row boundary.
    const bands = dt.rowBandRegion ? dt.rowBandRegion.rowYs : null;
    const bandUsable = bands ? bands.map((b, i) => bands.every((o, j) => j === i || o.bottom <= b.top + 1 || o.top >= b.bottom - 1)) : null;
    let usedExact = false;
    /** @type {number[]} */
    const bottoms = [];
    /** @type {number[]} */
    const tops = [];
    for (const row of dt.rows) {
      const lineBottoms = row.lineIndices.map((li) => pageObj.lines[li].bbox.bottom).filter(Number.isFinite);
      const lineTops = row.lineIndices.map((li) => pageObj.lines[li].bbox.top).filter(Number.isFinite);
      if (lineTops.length > 0) tops.push(Math.min(...lineTops));
      let bottom = lineBottoms.length > 0 ? Math.max(...lineBottoms) : NaN;
      if (Number.isFinite(row.bottom)) {
        bottom = /** @type {number} */ (row.bottom);
        usedExact = true;
      } else if (bands && bandUsable && lineTops.length > 0 && lineBottoms.length > 0) {
        const mid = (Math.min(...lineTops) + Math.max(...lineBottoms)) / 2;
        const bi = bands.findIndex((b) => mid >= b.top && mid <= b.bottom);
        // The band bottom must clear the row's own text, or a mis-assigned band would draw a separator through it.
        if (bi >= 0 && bandUsable[bi] && bands[bi].bottom >= bottom - 1) {
          bottom = bands[bi].bottom;
          usedExact = true;
        }
      }
      if (Number.isFinite(bottom)) bottoms.push(bottom);
    }
    bottoms.sort((a, b) => a - b);
    // Two text rows in one band are one visual row (a wrapped cell), so near-equal bottoms collapse.
    const deduped = bottoms.filter((b, i) => i === 0 || b > bottoms[i - 1] + 1);
    const rowSpan = deduped.length > 0 && tops.length > 0 ? deduped[deduped.length - 1] - Math.min(...tops) : 0;
    if (deduped.length > 0 && (usedExact || rowSpan >= (dt.bbox.bottom - dt.bbox.top) * 0.8)) dataTable.rowBounds = deduped;
  }
  const sortedRows = [...dt.rows].sort((a, b) => a.y - b.y);
  const rowTokens = (row) => row.lineIndices.flatMap((li) => pageObj.lines[li].words.map((w) => w.text));
  const isDataTok = (t) => NUM_TOKEN_RE.test(t) && /\d/.test(t) && !/^(?:19|20)\d\d$/.test(t);
  // For 'text' tables, dt.rows includes header lines, so leading non-data rows can be counted directly before the header-band check.
  if (dataTable.detectionMethod === 'text' && sortedRows.length >= 2) {
    const lead = sortedRows.findIndex((row) => rowTokens(row).some(isDataTok));
    if (lead >= 0 && lead <= 5) dataTable.headerRows = lead;
  }
  // A weak band frequently lands on a title line above the real header row, so deriving from one would wrongly zero the header.
  // The band's own lines are usually absent from dt.rows, which is why they are counted off pageObj.lines here.
  if (dataTable.headerRows === null && dt.headers && dt.headers.confidence === 'strong'
      && Number.isFinite(dt.headers.bandTop) && Number.isFinite(dt.headers.bandBottom)) {
    /** @type {number[]} */
    const bandLineTops = [];
    for (const line of pageObj.lines) {
      const yC = (line.bbox.top + line.bbox.bottom) / 2;
      if (yC <= dt.bbox.top || yC < dt.headers.bandTop - 2 || yC >= dt.headers.bandBottom - 2) continue;
      if (line.bbox.right < dt.bbox.left || line.bbox.left > dt.bbox.right) continue;
      if (!bandLineTops.some((t) => Math.abs(t - line.bbox.top) < 5)) bandLineTops.push(line.bbox.top);
    }
    if (bandLineTops.length > 0) {
      if (dataTable.rowBounds) {
        // A malformed candidate can carry row bounds above its own top, which would count phantom header rows.
        const boundsInBand = dataTable.rowBounds.filter((b) => b > dt.bbox.top && b <= dt.headers.bandBottom + 2).length;
        dataTable.headerRows = boundsInBand > 0 ? Math.min(boundsInBand, dataTable.detectionMethod === 'text' ? 5 : Infinity) : 1;
      } else {
        dataTable.headerRows = Math.min(bandLineTops.length, 5);
      }
    } else if (['text', 'row-band'].includes(dt.detectionMethod || 'text') && !dt.splitTopLocked) {
      // An empty strong band means the header-like cells sit above the refined top, leaving row 0 as data.
      dataTable.headerRows = 0;
    }
  }
  // The band scan only looks above the rows, so it never classifies row 0 itself, and its content has to decide.
  // A first row carrying data values is the shape of a table continuing from a prior page, which has no header row at all.
  if (dataTable.headerRows === null && sortedRows.length >= 2) {
    const firstToks = rowTokens(sortedRows[0]);
    const firstData = firstToks.filter(isDataTok).length;
    const bodyRows = sortedRows.slice(1);
    const bodyData = bodyRows.reduce((s, r) => s + rowTokens(r).filter(isDataTok).length, 0) / bodyRows.length;
    if (firstData >= 2 || (firstData >= 1 && bodyData >= 1)) dataTable.headerRows = 0;
    else if (firstData === 0 && firstToks.some((t) => /\p{L}/u.test(t))) dataTable.headerRows = 1;
  }
  return dataTable;
}

/**
 * Group positioned characters into OcrPage with lines and words.
 * @param {Array<PositionedChar>} chars
 * @param {number} n - page number (0-indexed)
 * @param {number} pageWidth - in pixels at target DPI
 * @param {number} pageHeight - in pixels at target DPI
 * @param {Array<{left: number, right: number, y: number, color?: number[], isUnderline?: boolean}>} [underlineRects] - thin horizontal rectangles to match against words as underlines.
 *   Matched rects are flagged in place with `isUnderline`.
 * @param {Array} [paths] - raw vector paths from parsePagePaths
 * @param {number} [scale] - DPI scale factor
 * @param {number} [visualHeightPts] - page height in points
 * @param {number} [boxOriginX] - X origin of effective page box in points
 * @param {number} [boxOriginY] - Y origin of effective page box in points
 * @param {boolean} [pageHasMath] - page contains mathematics (enables the built-up-math line rule)
 * @param {?GlyphOpMap} [glyphOpMap] - When given, receives each word's characters under the word's id.
 */
export function groupCharsIntoPage(
  chars, n, pageWidth, pageHeight, underlineRects = [], paths = [], scale = 1, visualHeightPts = 0, boxOriginX = 0, boxOriginY = 0, pageHasMath = false, glyphOpMap = null,
) {
  const pageObj = new ocr.OcrPage(n, { width: pageWidth, height: pageHeight });
  pageObj.textSource = 'pdf';
  const langSet = new Set();
  const fontSet = new Set();
  /** @type {Map<OcrWord, PdfWordSignal>} */
  const wordSignals = new Map();
  /** @type {Record<string, NativeTextWord>} */
  const nativeText = {};
  // Drawn extents of lone symbol glyphs, so the fill detector can offer the box a reader sees rather than the font's em box.
  /** @type {Array<{id: string, bbox: {left: number, top: number, right: number, bottom: number}}>} */
  const fillGlyphBoxes = [];

  if (chars.length === 0) {
    return {
      pageObj, langSet, fontSet, wordSignals, nativeText, dataTablePage: new LayoutDataTablePage(n), fillGlyphBoxes,
    };
  }

  for (let chI = 0; chI < chars.length; chI++) {
    const ch = chars[chI];
    if (/^\s$/.test(ch.text)) ch.text = ' ';
  }

  // Dedupe glyphs double-rendered as a stroke pass plus a fill pass. Two shapes:
  //   1. Identical Tm: the same Tj re-emitted at the same position (Tr 1 stroke, then Tr 0 fill).
  //   2. Slightly-offset overlap: the same glyph drawn again 1-5 pt away for a fake-bold outline.
  // Both copies are emitted adjacently, so a bounded lookback catches them.
  chars = (() => {
    const result = [];
    const POS_OFF = 4194304; // 2^22, biases the rounded coordinates non-negative (above any |round(px*100)| on a real page)
    const POS_MUL = 67108864; // 2^26, spaces the x field above the packed (y, orientation) so the fields never overlap
    sizeDedupFilters(chars.length);
    if (!dedupTmFilter) dedupTmFilter = new PresenceFilter();
    const tmFilter = dedupTmFilter;
    tmFilter.next();
    const ringLeft = new Float64Array(8);
    const ringRight = new Float64Array(8);
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const xr = Math.round(ch.x * 100);
      const yr = Math.round(ch.y * 100);
      const posNum = (xr + POS_OFF) * POS_MUL + (yr + POS_OFF) * 4 + ch.orientation;
      const tmHash = dedupHash(xr, yr, ch.orientation);
      let dupeIdx = -1;
      let dupeKind = '';
      if (tmFilter.has(tmHash)) {
        for (let idx = result.length - 1; idx >= Math.max(0, result.length - SAME_TM_LOOKBACK); idx--) {
          if (sameTmRing[idx % SAME_TM_LOOKBACK] !== posNum) continue;
          const g = result[idx];
          if (g.text === ch.text && g.fontInfo.baseName === ch.fontInfo.baseName) { dupeIdx = idx; dupeKind = 'sameTm'; break; }
        }
      }
      // `remapCharCoords` runs after this pass, so a quarter-turned line still runs along y here.
      const sideways = ch.orientation % 2 === 1;
      const chLeft = sideways ? ch.y : ch.x;
      const chRight = chLeft + ch.width;
      if (dupeIdx < 0) {
        for (let j = result.length - 1; j >= Math.max(0, result.length - 8); j--) {
          if (ringRight[j & 7] <= chLeft || ringLeft[j & 7] >= chRight) continue;
          const prev = result[j];
          if (prev.text !== ch.text
              || prev.fontInfo.baseName !== ch.fontInfo.baseName
              || prev.orientation !== ch.orientation
              // The box of a vertical glyph is its cell, which reaches past the next character in a tightly set column.
              || ch._font?.verticalMode) continue;
          if (Math.abs(prev.fontSize - ch.fontSize) < ch.fontSize * 0.05
              && Math.abs(sideways ? prev.x - ch.x : prev.y - ch.y) < ch.fontSize * 0.2) {
            const overlap = Math.min(ringRight[j & 7], chRight) - Math.max(ringLeft[j & 7], chLeft);
            const minWidth = Math.min(prev.width, ch.width);
            if (overlap > 0 && minWidth > 0 && overlap / minWidth > 0.5) {
              dupeIdx = j; dupeKind = 'overlap'; break;
            }
          }
        }
      }
      if (dupeIdx >= 0) {
        const prev = result[dupeIdx];
        // fontInfo objects are shared per font, so copy rather than mutate.
        if (ch.fontInfo.bold && !prev.fontInfo.bold) prev.fontInfo = { ...prev.fontInfo, bold: true };
        if (!ch.invisible) prev.invisible = false;
        // The stroke is emitted first at a wider, offset position and the fill drawn on top where the glyph visually belongs, so the later position is the correct one.
        // Keeping the stroke's geometry would skew the x-gaps that word splitting reads later.
        if (dupeKind === 'overlap') {
          prev.x = ch.x;
          prev.y = ch.y;
          prev.width = ch.width;
          prev.inkLeft = ch.inkLeft;
          prev.inkRight = ch.inkRight;
          prev.zeroAdv = ch.zeroAdv;
          prev.fontSize = ch.fontSize;
          ringLeft[dupeIdx & 7] = chLeft;
          ringRight[dupeIdx & 7] = chRight;
        }
        continue;
      }
      sameTmRing[result.length % SAME_TM_LOOKBACK] = posNum;
      tmFilter.add(tmHash);
      ringLeft[result.length & 7] = chLeft;
      ringRight[result.length & 7] = chRight;
      result.push(ch);
    }
    return result;
  })();

  // Each stage below is a closure, which the engine compiles apart from this function, so a deoptimization in one stage does not discard the optimized code of the others.
  // A stage copies what its inner loops read into locals first, since a captured variable is read through the closure's context.
  const groupLines = () => {
    const remapCharCoords = () => {
      const dedupedChars = chars;
      const pageW = pageWidth;
      const pageH = pageHeight;

      // Remapping rotated glyphs into a virtual horizontal system lets the line grouping and word splitting below assume horizontal text.
      for (let chI = 0; chI < dedupedChars.length; chI++) {
        const ch = dedupedChars[chI];
        if (ch.orientation === 1) {
          const vx = ch.y;
          const vy = pageW - ch.x;
          ch.x = vx;
          ch.y = vy;
        } else if (ch.orientation === 2) {
          ch.x = pageW - ch.x;
          ch.y = pageH - ch.y;
        } else if (ch.orientation === 3) {
          const vx = pageH - ch.y;
          const vy = ch.x;
          ch.x = vx;
          ch.y = vy;
        }
      }

      // Grouping on distance perpendicular to the average text direction keeps slightly rotated text from splitting one baseline across many lines.
      let avgDirX = 0;
      let avgDirY = 0;
      let orient0Count = 0;
      for (let chI = 0; chI < dedupedChars.length; chI++) {
        const ch = dedupedChars[chI];
        if (ch.orientation === 0) {
          avgDirX += ch.dirX;
          avgDirY += ch.dirY;
          orient0Count++;
        }
      }
      if (orient0Count > 0) {
        const mag = Math.hypot(avgDirX, avgDirY);
        if (mag > 0) { avgDirX /= mag; avgDirY /= mag; }
      }
      if (orient0Count === 0 || (avgDirX === 0 && avgDirY === 0)) {
        avgDirX = 1; avgDirY = 0;
      }

      for (let chI = 0; chI < dedupedChars.length; chI++) {
        const ch = dedupedChars[chI];
        if (ch.orientation === 0) {
          ch._perpDist = -ch.x * avgDirY + ch.y * avgDirX;
        }
      }
    };
    remapCharCoords();

    const clusterLines = () => {
      const dedupedChars = chars;
      const hasMath = pageHasMath;

      const lines = [];
      let currentLine = [dedupedChars[0]];
      // The anchor holds the baseline and size of the line's first full-size char, so a superscript sitting between two baselines cannot bridge them into one line.
      let anchorY = dedupedChars[0]._perpDist ?? dedupedChars[0].y;
      let anchorFontSize = dedupedChars[0].fontSize;
      // Body band of the current line, for the no-overlap cut below: the baseline and size of the line's full-size text, promoted past any leading reduced-size marker.
      // Kept separate from anchorY/anchorFontSize so the superscript and math rules that read the anchor are unaffected.
      let lineBodyY = dedupedChars[0].text === ' ' ? null : (dedupedChars[0]._perpDist ?? dedupedChars[0].y);
      let lineBodySize = dedupedChars[0].text === ' ' ? 0 : dedupedChars[0].fontSize;

      for (let i = 1; i < dedupedChars.length; i++) {
        const ch = dedupedChars[i];

        // Without this cut, the orphan-merge pass below re-attaches the next char through the bridging space.
        // The font-size gate is required because same-size y-jumps are routine in multi-column tables.
        if (ch.text === ' ') {
          if (ch.orientation !== currentLine[0].orientation) continue;
          let lastNonSpace = null;
          for (let j = currentLine.length - 1; j >= 0; j--) {
            if (currentLine[j].text !== ' ') { lastNonSpace = currentLine[j]; break; }
          }
          if (lastNonSpace) {
            const spMaxFs = Math.max(ch.fontSize, lastNonSpace.fontSize);
            const spFsChange = Math.abs(ch.fontSize - lastNonSpace.fontSize) > spMaxFs * 0.1;
            const spYGap = Math.abs((ch._perpDist ?? ch.y) - (lastNonSpace._perpDist ?? lastNonSpace.y));
            if (spFsChange) {
              const spMinFs = Math.min(ch.fontSize, lastNonSpace.fontSize);
              if (spYGap > spMaxFs * 0.7 || spYGap > spMinFs * 1.5) {
                lines.push(currentLine);
                currentLine = [ch];
                anchorY = ch._perpDist ?? ch.y;
                anchorFontSize = ch.fontSize;
                lineBodyY = null;
                lineBodySize = 0;
                continue;
              }
            }
          }
          currentLine.push(ch);
          continue;
        }

        // For comparison, use the last non-space char (spaces have unreliable font metrics).
        let compPrev = dedupedChars[i - 1];
        if (compPrev.text === ' ') {
          // The previous glyph may be a space the branch above dropped, so the fallback is the line's own last glyph.
          compPrev = currentLine[currentLine.length - 1];
          for (let j = currentLine.length - 1; j >= 0; j--) {
            if (currentLine[j].text !== ' ') {
              compPrev = currentLine[j];
              break;
            }
          }
        }

        const chY = ch._perpDist ?? ch.y;
        const prevY = compPrev._perpDist ?? compPrev.y;
        const yGap = Math.abs(chY - prevY);
        const xGap = ch.x - (compPrev.x + compPrev.width);
        // Type3 fonts with a non-standard FontMatrix (e.g. identity) can carry a Tf-derived fontSize far smaller than the glyphs' device-space size.
        const chSize = Math.max(ch.fontSize, ch.width);
        const prevSize = Math.max(compPrev.fontSize, compPrev.width);
        const maxFont = Math.max(chSize, prevSize);
        const minFont = Math.min(chSize, prevSize);
        // The ratio compares Tf directly rather than the floored sizes, so natural advance variation ("i" vs "M") cannot read as a size change.
        const fontRatio = ch.fontSize / compPrev.fontSize;
        // Symbol glyphs set inline, such as Webdings arrows between words, can report a different orientation and font size while still belonging to the same visual line.
        const symbolBoundary = isSymbolFontChar(ch)
          || isSymbolFontChar(compPrev);
        const inlineSymbolBoundary = symbolBoundary
          && yGap < maxFont * 0.5
          && xGap > -maxFont * 0.2
          && xGap < maxFont;

        // Inline mathematics sets a few glyphs off the main baseline within one visual line, so the y-jump cuts below would tear them onto their own line without these exemptions.
        // The exemptions must stay narrow, since a general baseline-shift exemption merges headings, captions, and table cells into adjacent lines.
        const reducedScript = ch.fontSize < anchorFontSize * 0.85
          && chY - ch.fontSize * 0.8 < anchorY + anchorFontSize * 0.2
          && chY + ch.fontSize * 0.2 > anchorY - anchorFontSize * 0.8;
        const radicalRadicand = (isRadicalText(compPrev.text) || isRadicalText(ch.text))
          && fontRatio > 0.8 && fontRatio < 1.25
          && xGap > -maxFont * 0.2 && xGap < maxFont * 0.5
          && yGap < maxFont * 1.1;
        // builtUpMath: built-up expressions (a fraction under a radical, nested scripts) stack glyphs at several vertical offsets within one line, beyond what reducedScript tolerates.
        // Gated on hasMath because this wider envelope would merge adjacent lines on prose pages.
        // The envelope is measured from anchorY rather than the previous char, which may itself be a displaced numerator or radicand.
        const mathContext = hasMath && (isMathFontChar(ch)
          || isMathFontChar(compPrev)
          || isRadicalText(compPrev.text) || isRadicalText(ch.text)
          || ch.fontSize < anchorFontSize * 0.85 || compPrev.fontSize < anchorFontSize * 0.85
          || (fontRatio > 0.8 && fontRatio < 1.25 && Math.abs(chY - anchorY) < anchorFontSize * 0.35));
        // 1.3 em covers built-up stacking yet stays below one line-pitch, so the first glyph of a true next line falls outside and still cuts.
        const withinEnvelope = Math.abs(chY - anchorY) < anchorFontSize * 1.3;
        // Horizontal continuity: a stacked script steps backward under the body glyph it modifies by up to ~1.5 body em.
        // A true line return travels many body em back to the margin and still cuts.
        // The backward bound is in body em rather than maxFont, since against a tiny script glyph a maxFont bound would sit inside the backward-x cut threshold and never suppress it.
        const horizontalContinuity = xGap > -anchorFontSize * 1.5 && xGap < maxFont * 4;
        const builtUpMath = hasMath && mathContext && withinEnvelope && horizontalContinuity;

        const inlineMath = reducedScript || radicalRadicand || builtUpMath;

        // Leading reduced-size marker: a line opening with a smaller raised glyph that resumes at full size on the same row, e.g. a footnote number starting its own definition.
        // Without this the resume reads as a size-up plus baseline jump off the still-small anchor, and the marker is torn onto its own line.
        const leadingMarker = anchorFontSize < ch.fontSize * 0.85
          && xGap > -maxFont * 0.3 && xGap < maxFont * 0.8
          && yGap < maxFont * 0.8;

        let isCut = false;

        if (ch.orientation !== compPrev.orientation) isCut = true;

        // No-overlap invariant: a reduced-size glyph whose baseline lies clearly outside the line's body band is on a different visual line and must cut, whatever the superscript rules below say.
        // A true sub/superscript keeps a small offset that intersects the band.
        // Full-size glyphs are exempt since a slightly-low one still overlaps the band, and a full-size next line is already cut by the y-jump rule below.
        // leadingMarker and builtUpMath are exempt because a resuming body line and stacked math legitimately place reduced glyphs outside the band.
        else if (lineBodySize > 0 && !leadingMarker && !builtUpMath
          && ch.fontSize < lineBodySize * 0.85
          && (chY - lineBodyY > lineBodySize * 0.4 || chY - lineBodyY < -lineBodySize * 0.9)) isCut = true;

        else if ((yGap > maxFont * 0.7 || yGap > minFont * 1.5) && !inlineMath && !leadingMarker) isCut = true;

        else if (xGap < -maxFont * 2 && !builtUpMath) isCut = true;

        else if (xGap > maxFont * 4) isCut = true;

        // The x-proximity guard avoids false cuts from glyph-metric noise on adjacent chars.
        // The y-threshold loosens past one full font size of x-gap, where sustained mid-line baseline drift is implausible.
        else if (!inlineMath && !leadingMarker && fontRatio > 0.8 && fontRatio < 1.25
          && (xGap < -maxFont * 0.1 || xGap > maxFont * 0.5 || yGap > minFont * 0.5)
          && yGap > (xGap > maxFont ? minFont * 0.2 : minFont * 0.3)) isCut = true;

        // builtUpMath is exempt because a built-up expression is itself a size change beside full-size body text, and this cut would tear it apart.
        else if (!inlineSymbolBoundary && !builtUpMath
          && yGap > minFont * 0.1 && (fontRatio > 1.75 || fontRatio < 1 / 1.75)
          && (xGap < -maxFont * 0.1 || xGap > maxFont * 0.5)) isCut = true;

        // A size change that persists for several chars is a line transition, not a one-off superscript.
        else if (!inlineSymbolBoundary && !builtUpMath && yGap > minFont * 0.1 && (fontRatio < 0.8 || fontRatio > 1.25)) {
          let persistCount = 0;
          const targetSize = Math.min(ch.fontSize, compPrev.fontSize);
          for (let j = i + 1; j < dedupedChars.length && persistCount < 3; j++) {
            if (dedupedChars[j].text === ' ') continue;
            if (Math.abs(dedupedChars[j].fontSize - targetSize) < targetSize * 0.15) persistCount++;
            else break;
          }
          if (persistCount >= 3) isCut = true;
        }

        // Baseline drift: a same-size char whose baseline shifted from the anchor, bridged by an intervening superscript.
        // Kept independent of the chain above so the persistent-size-change branch cannot swallow it.
        // The size match is bidirectional because a line starting with a leading superscript followed by full-size text is promoting the anchor, not drifting from it.
        // builtUpMath is exempt because a same-size radical or operator entering raised from prose is an inline-math excursion, not a drifted line.
        if (!isCut && !builtUpMath
          && ch.fontSize >= anchorFontSize * 0.8 && ch.fontSize <= anchorFontSize * 1.25
          && Math.abs(chY - anchorY) > anchorFontSize * 0.3
          && xGap > maxFont * 0.5) isCut = true;

        if (isCut) {
          lines.push(currentLine);
          currentLine = [ch];
          anchorY = chY;
          anchorFontSize = ch.fontSize;
          lineBodyY = chY;
          lineBodySize = ch.fontSize;
        } else {
          currentLine.push(ch);
          // On a math page a full-size glyph raised well above the anchor, e.g. a full-size citation marker ("spectrum⁶"), is positionally a superscript and must not promote the baseline.
          // Promoting it would make the following baseline text read as drifted from the raised anchor and torn onto its own line.
          if (ch.fontSize >= anchorFontSize * 0.8
            && !(hasMath && chY < anchorY - anchorFontSize * 0.25)) {
            anchorY = chY;
          }
          if (ch.text !== ' ' && (lineBodySize === 0 || ch.fontSize >= lineBodySize * 0.95)) {
            lineBodySize = Math.max(lineBodySize, ch.fontSize);
            lineBodyY = chY;
          }
        }
      }
      if (currentLine.length > 0) lines.push(currentLine);
      return lines;
    };
    const clusteredLines = clusterLines();

    const mergeStrayLines = (/** @type {Array<Array<PositionedChar>>} */ lines) => {
      // Table pages with single-digit cells can produce thousands of single-char lines, so lines are indexed into vertical buckets to avoid scanning every line per orphan.
      // The per-class gather reach and line pre-check reuse the 0.5 factor from the same-size vertical merge test, so widening that test without updating them silently drops merges.
      let baseLo = Infinity;
      const lineExtents = lines.map((lineChars) => {
        let minX = Infinity;
        let maxRight = -Infinity;
        let maxFontSize = 0;
        let minY = Infinity;
        let maxY = -Infinity;
        let minTop = Infinity;
        let maxTop = -Infinity;
        for (let chI = 0; chI < lineChars.length; chI++) {
          const ch = lineChars[chI];
          if (ch.x < minX) minX = ch.x;
          const r = ch.x + ch.width;
          if (r > maxRight) maxRight = r;
          if (ch.fontSize > maxFontSize) maxFontSize = ch.fontSize;
          if (ch.y < minY) minY = ch.y;
          if (ch.y > maxY) maxY = ch.y;
          const top = ch.y - (ch.fontInfo.ascent / 1000) * ch.fontSize;
          if (top < minTop) minTop = top;
          if (top > maxTop) maxTop = top;
          // The marker reattach pass below uses this minimum as its grid origin, since each line's anchor baseline is a median of these values.
          const base = ch._perpDist ?? ch.y;
          if (base < baseLo) baseLo = base;
        }
        // Partition by font-size class so one oversized glyph only widens the vertical search reach for its own class.
        const cls = maxFontSize > 1 ? Math.min(12, Math.ceil(Math.log2(maxFontSize))) : 0;
        return {
          minX, maxRight, maxFontSize, minY, maxY, minTop, maxTop, cls,
        };
      });
      let yLo = Infinity;
      let yHi = -Infinity;
      let topLo = Infinity;
      let topHi = -Infinity;
      for (let lj = 0; lj < lineExtents.length; lj++) {
        const ext = lineExtents[lj];
        if (ext.minY < yLo) yLo = ext.minY;
        if (ext.maxY > yHi) yHi = ext.maxY;
        if (ext.minTop < topLo) topLo = ext.minTop;
        if (ext.maxTop > topHi) topHi = ext.maxTop;
      }
      const bucket = Math.max(1, (yHi - yLo) / 4096, (topHi - topLo) / 4096);
      /** @type {Array<Array<Array<number>|undefined>|undefined>} */
      const byYByClass = [];
      /** @type {Array<number>} */
      const classMaxFont = [];
      /** @type {Array<Array<number>|undefined>} */
      const byTop = [];
      const file = (grid, lj, lo, hi, base, oldLo, oldHi) => {
        if (!(lo <= hi)) return;
        const had = oldLo <= oldHi;
        const k0 = had ? Math.floor((oldLo - base) / bucket) : 0;
        const k1 = had ? Math.floor((oldHi - base) / bucket) : -1;
        for (let k = Math.floor((lo - base) / bucket); k <= Math.floor((hi - base) / bucket); k++) {
          if (had && k >= k0 && k <= k1) continue;
          (grid[k] ||= []).push(lj);
        }
      };
      for (let lj = 0; lj < lines.length; lj++) {
        const ext = lineExtents[lj];
        file(byYByClass[ext.cls] ||= [], lj, ext.minY, ext.maxY, yLo, Infinity, -Infinity);
        if (!(classMaxFont[ext.cls] >= ext.maxFontSize)) classMaxFont[ext.cls] = ext.maxFontSize;
        file(byTop, lj, ext.minTop, ext.maxTop, topLo, Infinity, -Infinity);
      }
      const gather = (grid, lo, hi, base, out, gatheredBy, mark) => {
        if (!(lo <= hi)) return;
        const kEnd = Math.min(grid.length - 1, Math.floor((hi - base) / bucket));
        for (let k = Math.max(0, Math.floor((lo - base) / bucket)); k <= kEnd; k++) {
          const arr = grid[k];
          if (!arr) continue;
          for (let a = 0; a < arr.length; a++) {
            if (gatheredBy[arr[a]] === mark) continue;
            gatheredBy[arr[a]] = mark;
            out.push(arr[a]);
          }
        }
      };
      const gatheredBy = new Int32Array(lines.length);
      const removed = new Uint8Array(lines.length);
      /** @type {Array<number>} */
      const cands = [];
      const absorb = (li, lj, insertIdx) => {
        const orphan = lines[li][0];
        const orphanRight = orphan.x + orphan.width;
        const orphanTop = orphan.y - (orphan.fontInfo.ascent / 1000) * orphan.fontSize;
        const ext = lineExtents[lj];
        lines[lj].splice(insertIdx, 0, orphan);
        if (orphan.x < ext.minX) ext.minX = orphan.x;
        if (orphanRight > ext.maxRight) ext.maxRight = orphanRight;
        if (orphan.fontSize > ext.maxFontSize) ext.maxFontSize = orphan.fontSize;
        const {
          minY, maxY, minTop, maxTop, cls,
        } = ext;
        if (orphan.y < ext.minY) ext.minY = orphan.y;
        if (orphan.y > ext.maxY) ext.maxY = orphan.y;
        if (orphanTop < ext.minTop) ext.minTop = orphanTop;
        if (orphanTop > ext.maxTop) ext.maxTop = orphanTop;
        // Leaving the old entry in the previous class is harmless because candidates are deduplicated and checked against the live line.
        ext.cls = ext.maxFontSize > 1 ? Math.min(12, Math.ceil(Math.log2(ext.maxFontSize))) : 0;
        if (!(classMaxFont[ext.cls] >= ext.maxFontSize)) classMaxFont[ext.cls] = ext.maxFontSize;
        if (ext.cls === cls) file(byYByClass[cls], lj, ext.minY, ext.maxY, yLo, minY, maxY);
        else file(byYByClass[ext.cls] ||= [], lj, ext.minY, ext.maxY, yLo, Infinity, -Infinity);
        file(byTop, lj, ext.minTop, ext.maxTop, topLo, minTop, maxTop);
        removed[li] = 1;
      };
      for (let li = lines.length - 1; li >= 0; li--) {
        if (lines[li].length !== 1) continue;
        const orphan = lines[li][0];
        const orphanRight = orphan.x + orphan.width;
        const orphanTop = orphan.y - (orphan.fontInfo.ascent / 1000) * orphan.fontSize;
        cands.length = 0;
        for (let cls = 0; cls < byYByClass.length; cls++) {
          const grid = byYByClass[cls];
          if (!grid) continue;
          const reach = Math.max(orphan.fontSize, classMaxFont[cls]) * 0.5;
          gather(grid, orphan.y - reach, orphan.y + reach, yLo, cands, gatheredBy, li + 1);
        }
        // The capital merge requires ch.fontSize < orphan.fontSize / 2 and a top gap under ch.fontSize * 0.25, which bounds the top gap by orphan.fontSize * 0.125.
        gather(byTop, orphanTop - orphan.fontSize * 0.125, orphanTop + orphan.fontSize * 0.125, topLo, cands, gatheredBy, li + 1);
        let bestLj = -1;
        let bestIdx = 0;
        for (let c = 0; c < cands.length; c++) {
          const lj = cands[c];
          if (lj === li || removed[lj] || (bestLj >= 0 && lj > bestLj)) continue;
          const target = lines[lj];
          const ext = lineExtents[lj];
          const reachLine = Math.max(orphan.fontSize, ext.maxFontSize) * 0.5;
          if (!(ext.maxY > orphan.y - reachLine && ext.minY < orphan.y + reachLine)
            && !(ext.maxTop > orphanTop - orphan.fontSize * 0.125 && ext.minTop < orphanTop + orphan.fontSize * 0.125)) continue;
          const slack = Math.max(orphan.fontSize, ext.maxFontSize) * 0.1;
          if (orphanRight < ext.minX - slack || orphan.x > ext.maxRight + slack) continue;
          for (const ch of target) {
            if (orphan.orientation !== ch.orientation) continue;
            if (orphan.fontInfo.familyName !== ch.fontInfo.familyName) continue;
            const chRight = ch.x + ch.width;
            const maxFont = Math.max(orphan.fontSize, ch.fontSize);
            const minFont = Math.min(orphan.fontSize, ch.fontSize);

            const sameSize = Math.abs(orphan.fontSize - ch.fontSize) < maxFont * 0.1;
            const xAdj = (orphanRight >= ch.x - maxFont * 0.1 && orphan.x <= chRight + maxFont * 0.1);

            if (sameSize && xAdj && Math.abs(orphan.y - ch.y) < maxFont * 0.5) {
              let insertIdx = target.length;
              for (let k = 0; k < target.length; k++) {
                if (target[k].x > orphan.x) { insertIdx = k; break; }
              }
              bestLj = lj;
              bestIdx = insertIdx;
              break;
            }

            if (!sameSize && orphan.fontSize > ch.fontSize * 2
                && /[A-Z]/.test(orphan.text) && xAdj) {
              const chTop = ch.y - (ch.fontInfo.ascent / 1000) * ch.fontSize;
              if (Math.abs(orphanTop - chTop) < minFont * 0.25) {
                let insertIdx = target.length;
                for (let k = 0; k < target.length; k++) {
                  if (target[k].x > orphan.x) { insertIdx = k; break; }
                }
                bestLj = lj;
                bestIdx = insertIdx;
                break;
              }
            }
          }
        }
        if (bestLj >= 0) absorb(li, bestLj, bestIdx);
      }
      let kept = 0;
      for (let i = 0; i < lines.length; i++) if (!removed[i]) lines[kept++] = lines[i];
      lines.length = kept;

      // Merge line fragments split by an inline superscript's y-shift.
      // The superscript-size check is what gates the merge, because a shared baseline and small gap alone would also merge unrelated column-aligned lines.
      const lineAnchorOf = (lineChars) => {
        let maxSize = 0;
        let anchorFamily = null;
        let anchorOrientation = 0;
        for (let chI = 0; chI < lineChars.length; chI++) {
          const ch = lineChars[chI];
          if (ch.text !== ' ' && ch.fontSize > maxSize) { maxSize = ch.fontSize; anchorFamily = ch.fontInfo.familyName; anchorOrientation = ch.orientation; }
        }
        if (maxSize === 0) return null;
        let nBase = 0;
        let leftX = Infinity;
        let rightX = -Infinity;
        for (let chI = 0; chI < lineChars.length; chI++) {
          const ch = lineChars[chI];
          if (ch.text === ' ') continue;
          if (ch.fontSize >= maxSize * 0.8) {
            if (nBase === anchorBaselineScratch.length) { const grown = new Float64Array(nBase * 2); grown.set(anchorBaselineScratch); anchorBaselineScratch = grown; }
            anchorBaselineScratch[nBase++] = ch._perpDist ?? ch.y;
          }
          if (ch.x < leftX) leftX = ch.x;
          const r = ch.x + ch.width;
          if (r > rightX) rightX = r;
        }
        if (nBase === 0) return null;
        const ys = anchorBaselineScratch.subarray(0, nBase).sort();
        return {
          anchorFontSize: maxSize,
          anchorFamily,
          anchorOrientation,
          baselineY: ys[Math.floor(nBase / 2)],
          leftX,
          rightX,
        };
      };
      const anchors = lines.map(lineAnchorOf);
      for (let li = lines.length - 2; li >= 0; li--) {
        const a = anchors[li];
        const b = anchors[li + 1];
        if (!a || !b) continue;
        if (a.anchorOrientation !== b.anchorOrientation) continue;
        const anchorSize = Math.max(a.anchorFontSize, b.anchorFontSize);
        const gap = b.leftX - a.rightX;
        if (gap < -anchorSize * 0.1 || gap > anchorSize) continue;
        // A sup-sized continuation reports its baselineY at the shifted superscript baseline, not the body baseline.
        // The looser tolerance is confined to that geometry so a small sub-heading beside a heading with a real column gap is not merged into it.
        const smallerIsA = a.anchorFontSize < b.anchorFontSize * 0.85;
        const smallerIsB = b.anchorFontSize < a.anchorFontSize * 0.85;
        const supContinuation = Math.abs(gap) < anchorSize * 0.1
          && ((smallerIsA && a.baselineY < b.baselineY)
            || (smallerIsB && b.baselineY < a.baselineY));
        const baselineTol = supContinuation ? anchorSize * 0.5 : anchorSize * 0.25;
        if (Math.abs(a.baselineY - b.baselineY) > baselineTol) continue;
        let lastA = null;
        for (let k = lines[li].length - 1; k >= 0; k--) {
          if (lines[li][k].text !== ' ') { lastA = lines[li][k]; break; }
        }
        let firstB = null;
        for (let k = 0; k < lines[li + 1].length; k++) {
          if (lines[li + 1][k].text !== ' ') { firstB = lines[li + 1][k]; break; }
        }
        const supBoundary = (lastA && lastA.fontSize < anchorSize * 0.85)
          || (firstB && firstB.fontSize < anchorSize * 0.85);
        if (!supBoundary) continue;
        lines[li] = [...lines[li], ...lines[li + 1]];
        lines.splice(li + 1, 1);
        anchors[li] = lineAnchorOf(lines[li]);
        anchors.splice(li + 1, 1);
      }

      // The reattach pass below reads the anchors computed above, since recomputing them for every fragment and line pair dominates a page of thousands of numeric cells.

      // Some generators (web print-to-PDF among them) emit a page's superscript markers, footnote numerals and reference symbols, as a trailing block at the end of the content stream.
      // Each lands as its own reduced-size line in a band a full-size line already occupies, which the neighbor-only superscript merges above never reach.
      // Only marker-shaped content is moved, so a genuinely separate reduced-size line is never absorbed.
      const refMarker = /^[0-9,]+$|^[®*†‡§]+$/;
      // The "FN"+number convention sets its in-text reference at full body size but raised, so the size-gated superscript merges above never claim it and it strands the same way.
      const fnMarker = /^FN\d{1,3}$/;
      // The 0.4 size floor caps host size at 2.5 * fragSize, so the -0.1 to 0.8 drop limits bound host.baselineY to [fragBaseline - 0.25 * fragSize, fragBaseline + 2 * fragSize].
      /** @type {Array<Array<number>|undefined>} */
      const byBaseline = [];
      const fileHost = (lj) => {
        const a = anchors[lj];
        if (a && Number.isFinite(a.baselineY)) (byBaseline[Math.floor((a.baselineY - baseLo) / bucket)] ||= []).push(lj);
      };
      for (let lj = 0; lj < lines.length; lj++) fileHost(lj);
      const hostGatheredBy = new Int32Array(lines.length);
      const dropped = new Uint8Array(lines.length);
      /** @type {Array<number>} */
      const hosts = [];
      for (let li = lines.length - 1; li >= 0; li--) {
        const frag = lines[li].filter((c) => c.text !== ' ');
        if (frag.length === 0 || frag.length > 6) continue;
        const fragText = frag.map((c) => c.text).join('');
        const isFnMarker = fnMarker.test(fragText);
        if (!refMarker.test(fragText) && !isFnMarker) continue;
        let fragSize = 0;
        let fragFamily = null;
        let fragLeft = Infinity;
        let fragBaseline = 0;
        const fragOrientation = frag[0].orientation;
        for (const c of frag) {
          if (c.fontSize > fragSize) { fragSize = c.fontSize; fragFamily = c.fontInfo.familyName; }
          if (c.x < fragLeft) fragLeft = c.x;
          fragBaseline = c._perpDist ?? c.y;
        }
        hosts.length = 0;
        gather(byBaseline, fragBaseline - fragSize * 0.25, fragBaseline + fragSize * 2, baseLo, hosts, hostGatheredBy, li + 1);
        let best = -1;
        let bestDist = Infinity;
        for (let h = 0; h < hosts.length; h++) {
          const lj = hosts[h];
          if (lj === li || dropped[lj]) continue;
          const host = anchors[lj];
          if (!host) continue;
          // The marker must be superscript-scaled for its host: reduced, but not below ~0.4x, since a body-size line number beside an oversized garbage line is not that line's superscript.
          if (isFnMarker) {
            if (fragSize < host.anchorFontSize * 0.7 || fragSize > host.anchorFontSize * 1.15) continue;
          } else if (fragSize >= host.anchorFontSize * 0.85 || fragSize < host.anchorFontSize * 0.4) continue;
          if (host.anchorOrientation !== fragOrientation) continue;
          if (host.anchorFamily !== fragFamily) continue;
          const drop = host.baselineY - fragBaseline;
          if (drop < -host.anchorFontSize * 0.1 || drop > host.anchorFontSize * 0.8) continue;
          if (fragLeft < host.leftX - host.anchorFontSize * 0.5) continue;
          if (fragLeft > host.rightX + host.anchorFontSize) continue;
          const dist = Math.abs(drop);
          if (dist < bestDist || (dist === bestDist && lj < best)) { bestDist = dist; best = lj; }
        }
        if (best < 0) continue;
        const target = lines[best];
        let insertIdx = target.length;
        for (let k = 0; k < target.length; k++) {
          if (target[k].x > fragLeft) { insertIdx = k; break; }
        }
        target.splice(insertIdx, 0, ...lines[li]);
        anchors[best] = lineAnchorOf(target);
        // Re-anchoring can shift the host's baseline into a different bucket, so file it again for later fragments.
        fileHost(best);
        dropped[li] = 1;
      }
      let left = 0;
      for (let i = 0; i < lines.length; i++) if (!dropped[i]) lines[left++] = lines[i];
      lines.length = left;
    };
    mergeStrayLines(clusteredLines);

    const measureWordGaps = (/** @type {Array<Array<PositionedChar>>} */ lines) => {
      // Some producers emit no space glyphs and justify so tightly that word gaps fall under the 0.15 em fallback, so whole sentences would extract as one token.
      // For each such font on this page, find the empty band separating its intra-word gap cluster from its word-gap cluster and split at that per-font threshold instead.
      // The guards keep kerned faces, whose small gaps form a continuum rather than two clusters, and letter-spaced faces, whose gaps are all wide, at the 0.15 rule.
      /** @type {Map<number|string, number>} */
      const wordGapThresholds = new Map();
      /** @type {Map<string, number>} */
      const gapFamilyIds = new Map();
      const keyOf = (/** @type {PositionedChar} */ c) => {
        const fam = (c.fontInfo && c.fontInfo.familyName) || '?';
        const sz = Math.round(c.fontSize);
        if (Number.isNaN(sz)) return `${fam}|NaN`;
        let id = gapFamilyIds.get(fam);
        if (id === undefined) { id = gapFamilyIds.size; gapFamilyIds.set(fam, id); }
        return id * 4294967296 + sz;
      };
      {
        const fontStats = new Map();
        let runStats;
        let runFamily;
        let runSize = NaN;
        for (let lI = 0; lI < lines.length; lI++) {
          const lineChars = lines[lI];
          let prevNS = null;
          for (let cI = 0; cI < lineChars.length; cI++) {
            const c = lineChars[cI];
            if (c.fontSize !== runSize || c.fontInfo.familyName !== runFamily) {
              const k = keyOf(c);
              runStats = fontStats.get(k);
              if (!runStats) { runStats = { chars: 0, spaces: 0, ratios: [] }; fontStats.set(k, runStats); }
              runSize = c.fontSize;
              runFamily = c.fontInfo.familyName;
            }
            if (c.text === ' ') { runStats.spaces++; continue; }
            if (runStats.spaces === 0) {
              runStats.chars++;
              if (prevNS && c.fontSize > 0
            && prevNS.fontInfo.familyName === c.fontInfo.familyName) {
                runStats.ratios.push((c.x - (prevNS.x + prevNS.width)) / c.fontSize);
              }
            }
            prevNS = c;
          }
        }
        for (const [k, st] of fontStats) {
          // A font with real spaces already has its word boundaries, and its small gaps are kerning that must not be cut.
          if (st.chars < 100 || st.spaces > 0 || st.ratios.length < 200) continue;
          const a = st.ratios.slice().sort((p, q) => p - q);
          const nR = a.length;
          const prefix = new Float64Array(nR + 1);
          for (let i = 0; i < nR; i++) prefix[i + 1] = prefix[i] + a[i];
          const idxOf = (v) => {
            let lo = 0;
            let hi = nR;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] < v) lo = mid + 1; else hi = mid; }
            return lo;
          };
          let theta;
          for (const w of [0.04, 0.03, 0.02]) {
            for (let x = 0.02; x <= 0.16 && theta === undefined; x += 0.005) {
              const iX = idxOf(x);
              if ((idxOf(x + w) - iX) / nR >= 0.005) continue;
              const iLo = idxOf(x + w);
              const iHi = idxOf(0.45 + 1e-9);
              const share = (iHi - iLo) / nR;
              if (share < 0.03 || share > 0.40) continue;
              if (iX / nR < 0.5) continue;
              const aMean = (prefix[iHi] - prefix[iLo]) / (iHi - iLo);
              if (aMean - x < 0.08) continue;
              // A thin tail of kern or ligature gaps reaching into the window means the band cuts through real words, so the intra-word cluster must end well below it.
              if (iX > 0 && a[Math.min(iX - 1, Math.floor(0.995 * iX))] > x - 0.015) continue;
              theta = x + w / 2;
            }
            if (theta !== undefined) break;
          }
          if (theta !== undefined && theta < 0.15) wordGapThresholds.set(k, theta);
        }
        // Each accepted threshold is simulated over its own font's runs, and a font whose pieces are letter stubs reverts to 0.15.
        if (wordGapThresholds.size > 0) {
          const pieceStats = new Map();
          for (const lineChars of lines) {
            let prevNS = null;
            let runKey = null;
            let piece = 0;
            const closePiece = (k) => {
              if (piece === 0 || k === null) return;
              let st = pieceStats.get(k);
              if (!st) { st = { n: 0, len: 0, single: 0 }; pieceStats.set(k, st); }
              st.n++;
              st.len += piece;
              if (piece === 1) st.single++;
              piece = 0;
            };
            for (let cI = 0; cI < lineChars.length; cI++) {
              const c = lineChars[cI];
              if (c.text === ' ') { closePiece(runKey); prevNS = null; runKey = null; continue; }
              const k = keyOf(c);
              const th = wordGapThresholds.get(k);
              if (th === undefined || (prevNS && prevNS.fontInfo.familyName !== c.fontInfo.familyName)) {
                closePiece(runKey); prevNS = c; runKey = null; continue;
              }
              if (prevNS && c.fontSize > 0) {
                const r = (c.x - (prevNS.x + prevNS.width)) / c.fontSize;
                if (r > th) closePiece(k);
              }
              runKey = k;
              if (/[A-Za-zÀ-ɏ]/.test(c.text)) piece++;
              prevNS = c;
            }
            closePiece(runKey);
          }
          for (const [k, st] of pieceStats) {
            if (st.n > 0 && (st.len / st.n < 3.2 || st.single / st.n > 0.2)) wordGapThresholds.delete(k);
          }
        }
      }
      return { wordGapThresholds, keyOf };
    };
    const { wordGapThresholds, keyOf } = measureWordGaps(clusteredLines);
    return { lines: clusteredLines, wordGapThresholds, keyOf };
  };
  const { lines, wordGapThresholds, keyOf } = groupLines();

  const buildPageLine = (/** @type {Array<PositionedChar>} */ groupedChars) => {
    const splitLineWords = (/** @type {Array<PositionedChar>} */ lineChars) => {
      const gapThresholds = wordGapThresholds;
      const gapKeyOf = keyOf;
      const markRe = WORDGAP_MARK_RE;

      const wordsInitial = [];
      let currentWord = [];
      // The right edge of the current word so far, kept as a scalar so the per-character loop allocates nothing.
      let runningRight = -Infinity;
      const adaptiveSplitAfter = new Set();
      for (let i = 0; i < lineChars.length; i++) {
        const ch = lineChars[i];
        if (ch.text === ' ') {
          // A space glyph can be TJ kerning rather than a real word gap.
          if (currentWord.length > 0) {
            let nextNonSpace = null;
            for (let j = i + 1; j < lineChars.length; j++) {
              if (lineChars[j].text !== ' ') {
                nextNonSpace = lineChars[j];
                break;
              }
            }
            if (nextNonSpace) {
              const prevCh = currentWord[currentWord.length - 1];
              const visualGap = nextNonSpace.x - (prevCh.x + prevCh.width);
              // The positive tolerance must stay far below the space-glyph advance, since justified text often shrinks real inter-word gaps to a fraction of it.
              const adjacencyTol = prevCh.fontSize * 0.15;
              const positiveTol = Math.max(prevCh.fontSize * 0.01, ch.width * 0.1);
              const isKerningArtifact = visualGap >= -adjacencyTol && visualGap < positiveTol;
              // A space after a comma is never dropped, since negative Tc routinely compresses that real space to visual adjacency.
              if (isKerningArtifact && prevCh.text !== ',') {
                continue;
              }
            }
            wordsInitial.push(currentWord);
            currentWord = [];
          }
          continue;
        }
        if (currentWord.length > 0) {
          const prevCh = currentWord[currentWord.length - 1];
          // A glyph arrives at its ink's left edge when that lies left of its pen, as a mark drawn back over the preceding glyph does.
          const gapBack = ch.x + ch.inkLeft - (prevCh.x + prevCh.width);
          // Only measure forward gaps from runningRight after zero-advance glyphs or marks, because doing so for positive-advance glyphs changes word splitting on ordinary text.
          // Keep gapBack separate so backward-jump checks below still measure from prevCh's right edge.
          const gap = prevCh.zeroAdv || markRe.test(prevCh.text) ? Math.min(gapBack, ch.x - runningRight) : gapBack;
          const fontSizeMin = Math.min(ch.fontSize, prevCh.fontSize);
          // Sentence-terminal plus em-dash is a definitional break ("COMMITTEES.—The…"), not a closed compound ("respond—this").
          if (ch.text === '—' && /[.!?]/.test(prevCh.text)) {
            wordsInitial.push(currentWord);
            wordsInitial.push([ch]);
            currentWord = [];
            continue;
          }
          // Same-family bullets share size/gap with the following glyph, so the family-change rule can't catch them.
          if (currentWord.length === 1
            && isBulletChar(prevCh.text)
            && /[A-Za-z0-9]/.test(ch.text)) {
            wordsInitial.push(currentWord);
            currentWord = [];
            runningRight = ch.x + ch.inkRight;
            currentWord.push(ch);
            continue;
          }
          if ((ch.fontInfo.bold !== prevCh.fontInfo.bold
            || ch.fontInfo.italic !== prevCh.fontInfo.italic)
            && !(',.;:!?)]}”’'.includes(ch.text) && gap <= fontSizeMin * 0.15)
            && !(('—–'.includes(ch.text) || '—–'.includes(prevCh.text)) && gap <= fontSizeMin * 0.15)) {
            wordsInitial.push(currentWord);
            currentWord = [];
          // A family change splits only across a visible gap, since typeset documents often set punctuation in a different font from the digits beside it.
          // Symbol fonts and symbol-block codepoints split regardless of gap: an icon or marker glued to text is still not part of the word.
          } else if (ch.fontInfo.familyName !== prevCh.fontInfo.familyName
            && (gap > fontSizeMin * 0.15
              || isSymbolFontChar(ch)
              || isSymbolFontChar(prevCh)
              || isSymbolChar(ch.text)
              || isSymbolChar(prevCh.text))) {
            wordsInitial.push(currentWord);
            currentWord = [];
          } else if (prevCh.text === '\u201D' && /[A-Za-z]/.test(ch.text)) {
            wordsInitial.push(currentWord);
            currentWord = [];
          } else if (gap > ch.fontSize * 0.15) {
            wordsInitial.push(currentWord);
            currentWord = [];
          } else if (fontSizeMin > 0 && Math.abs(ch.y - prevCh.y) > fontSizeMin * 0.25) {
            wordsInitial.push(currentWord);
            currentWord = [];
          // ch.x < prevCh.x is required because an oversized advance width (e.g., a wide curly apostrophe U+2019) can put the next char's x inside the previous glyph's bbox with no real jump.
          } else if (gapBack < -ch.fontSize * 0.5 && ch.x < prevCh.x) {
            wordsInitial.push(currentWord);
            currentWord = [];
          // A backward x with a size increase starts a new small-caps title-case word.
          } else if (gapBack < -fontSizeMin * 0.1 && fontSizeMin > 0 && ch.fontSize > prevCh.fontSize * 1.1) {
            wordsInitial.push(currentWord);
            currentWord = [];
          // An oversized ornamental glyph beside body text shares its neighbors' baseline and font family, and its wide bbox swallows the gap, so the size mismatch is the only break signal.
          } else if (fontSizeMin > 0 && Math.max(ch.fontSize, prevCh.fontSize) >= fontSizeMin * 2) {
            wordsInitial.push(currentWord);
            currentWord = [];
          } else if (ch.text === '.' && prevCh.text !== '.') {
            let dotCount = 0;
            for (let j = i; j < lineChars.length && lineChars[j].text === '.'; j++) dotCount++;
            if (dotCount >= 5) {
              wordsInitial.push(currentWord);
              currentWord = [];
            }
          // Last in the ladder, so it decides only boundaries no other rule claims and the backstop below can undo exactly its splits.
          // A split landing before a dash would cut inside a compound token, so those boundaries never split here.
          } else if (gapThresholds.size > 0
            && ch.fontInfo.familyName === prevCh.fontInfo.familyName
            && !/[-\u2010\u2011\u2013\u2014]/.test(ch.text)
            && !markRe.test(ch.text) && !markRe.test(prevCh.text)) {
            const th = gapThresholds.get(gapKeyOf(ch));
            if (th !== undefined && gap > ch.fontSize * th) {
              adaptiveSplitAfter.add(prevCh);
              wordsInitial.push(currentWord);
              currentWord = [];
            }
          }
        }
        runningRight = currentWord.length === 0 ? ch.x + ch.inkRight : Math.max(runningRight, ch.x + ch.inkRight);
        currentWord.push(ch);
      }
      if (currentWord.length > 0) wordsInitial.push(currentWord);
      // A line whose adaptive splits leave it mostly one-letter tokens is letter-spaced or stretch-justified, so undo exactly those splits.
      if (adaptiveSplitAfter.size > 0) {
        let single = 0;
        for (let wI = 0; wI < wordsInitial.length; wI++) {
          const w = wordsInitial[wI];
          if (w.length === 1 && /[A-Za-z]/.test(w[0].text)) single++;
        }
        if (single / wordsInitial.length > 0.4) {
          for (let wi = wordsInitial.length - 2; wi >= 0; wi--) {
            const w = wordsInitial[wi];
            if (adaptiveSplitAfter.has(w[w.length - 1])) {
              w.push(...wordsInitial[wi + 1]);
              wordsInitial.splice(wi + 1, 1);
            }
          }
        }
      }

      wordsInitial.sort((a, b) => a[0].x - b[0].x);

      for (let wi = 0; wi < wordsInitial.length; wi++) {
        const curr = wordsInitial[wi];
        const next = wordsInitial[wi + 1];
        if (curr.length === 1 && /[A-Z]/.test(curr[0].text) && next && next.length > 0
          && /[A-Z]/.test(next[0].text)
          && curr[0].fontInfo.familyName === next[0].fontInfo.familyName
          && next[0].fontSize < curr[0].fontSize * 0.95
          && Math.abs(next[0].y - curr[0].y) / Math.min(next[0].fontSize, curr[0].fontSize) < 0.15) {
          // Merging split fake small caps by size and baseline alone would also join a separate label like "A Reach", so require visual adjacency.
          const lastChar = curr[curr.length - 1];
          const nextChar = next[0];
          const gap = nextChar.x - (lastChar.x + lastChar.width);
          if (gap <= nextChar.fontSize * 0.3) wordsInitial.splice(wi, 2, [...curr, ...next]);
        }
      }

      let wordsAfterCJK = wordsInitial;
      const textsAfterCJK = [];
      for (let wmI = 0; wmI < wordsInitial.length; wmI++) {
        const wordChars = wordsInitial[wmI];
        const wordText = wordChars.map((c) => c.text).join('');
        if (calcLang(wordText) === 'chi_sim') {
          if (wordsAfterCJK === wordsInitial) wordsAfterCJK = wordsInitial.slice(0, wmI);
          const cjkLike = (/** @type {string} */ t) => {
            const code = t.codePointAt(0) || 0;
            return calcLang(t) === 'chi_sim'
              || (code >= 0x3000 && code <= 0x30FF) // CJK symbols and punctuation, hiragana, katakana
              || (code >= 0x31F0 && code <= 0x31FF) // katakana phonetic extensions
              || (code >= 0x1100 && code <= 0x11FF) || (code >= 0x3130 && code <= 0x318F) || (code >= 0xAC00 && code <= 0xD7AF) // hangul
              || (code >= 0xFF00 && code <= 0xFFEF); // halfwidth and fullwidth forms
          };
          let run = [];
          for (let chI = 0; chI < wordChars.length; chI++) {
            const ch = wordChars[chI];
            if (cjkLike(ch.text)) {
              if (run.length > 0) {
                wordsAfterCJK.push(run);
                run = [];
              }
              wordsAfterCJK.push([ch]);
            } else {
              run.push(ch);
            }
          }
          if (run.length > 0) wordsAfterCJK.push(run);
        } else if (wordsAfterCJK === wordsInitial) {
          textsAfterCJK[wmI] = wordText;
        } else {
          textsAfterCJK[wordsAfterCJK.length] = wordText;
          wordsAfterCJK.push(wordChars);
        }
      }
      return { wordsAfterCJK, textsAfterCJK };
    };
    const { wordsAfterCJK, textsAfterCJK } = splitLineWords(groupedChars);

    if (wordsAfterCJK.length === 0) return;

    const adjustWords = () => {
      const words = [];
      /** Baseline Y of the first non-superscript word, for bbox correction. */
      let normalBaselineY = null;
      /** Whether small caps (via font size reduction without baseline shift) is currently active. */
      let smallCapsAltActive = false;

      for (let wi = 0; wi < wordsAfterCJK.length; wi++) {
        const wordChars = wordsAfterCJK[wi];
        const wordText = textsAfterCJK[wi] ?? wordChars.map((c) => c.text).join('');
        const splitPoints = [];
        for (let ci = 1; ci < wordChars.length; ci++) {
          const prev = wordChars[ci - 1];
          const curr = wordChars[ci];
          const fontSizeMin = Math.min(prev.fontSize, curr.fontSize);
          if (fontSizeMin === 0) continue;
          const baselineDelta = (curr.y - prev.y) / fontSizeMin;
          const sizeDelta = (curr.fontSize - prev.fontSize) / fontSizeMin;

          if (Number.isFinite(baselineDelta) && Number.isFinite(sizeDelta)
            && ((baselineDelta < -0.25 && sizeDelta < -0.05) || (baselineDelta > 0.25 && sizeDelta > 0.05))) {
            splitPoints.push({ index: ci, sizeDelta });
          } else if (!!prev.superior !== !!curr.superior) {
            // A superior-glyph boundary carries no size or baseline delta, so segment supness resolves by the flag itself rather than the delta rules.
            splitPoints.push({ index: ci, sizeDelta: 0, bySuperior: true });
          } else if (ci === 1 && /[A-Z]/.test(prev.text) && curr.fontSize < prev.fontSize
            && prev.fontSize > 0 && Math.abs(baselineDelta) < 0.1) {
            // Fake small caps are handled by the word pass below rather than split here.
          }
        }

        // Split a run of footnote refs such as "(1)(3)" or "[1][2][3]".
        let forceSupForSplits = false;
        if (splitPoints.length === 0 && wordChars.length > 4) {
          let openClose = null;
          const wordFirst = wordText[0];
          if (wordFirst === '(' && /^(\(\d+\))+$/.test(wordText)) openClose = ['(', ')'];
          else if (wordFirst === '[' && /^(\[\d+\])+$/.test(wordText)) openClose = ['[', ']'];
          if (openClose) {
            const [open, close] = openClose;
            for (let ci = 1; ci < wordChars.length; ci++) {
              if (wordChars[ci - 1].text === close && wordChars[ci].text === open) {
                splitPoints.push({ index: ci, sizeDelta: 0 });
              }
            }
            const wFontSize = wordChars[0].fontSize;
            const prevNeighbor = wi > 0 ? wordsAfterCJK[wi - 1] : null;
            const nextNeighbor = wi + 1 < wordsAfterCJK.length ? wordsAfterCJK[wi + 1] : null;
            const prevFontSize = prevNeighbor && prevNeighbor.length > 0 ? prevNeighbor[0].fontSize : 0;
            const nextFontSize = nextNeighbor && nextNeighbor.length > 0 ? nextNeighbor[0].fontSize : 0;
            if ((prevFontSize > 0 && wFontSize < prevFontSize * 0.95)
              || (nextFontSize > 0 && wFontSize < nextFontSize * 0.95)) {
              forceSupForSplits = true;
            }
          }
        }

        if (splitPoints.length === 0) {
          // A word set entirely in superior glyphs (a standalone note marker) is superscript with no boundary to detect.
          words.push({
            chars: wordChars, text: wordText, sup: wordChars.every((c) => c.superior), dropcap: false, smallCapsAlt: smallCapsAltActive, smallCapsAltTitleCase: false, smallCapsLargeFontSize: 0,
          });
        } else {
          let start = 0;
          let prevWasSup = false;
          for (const sp of splitPoints) {
            if (sp.index > start) {
              let supForSegment;
              if (forceSupForSplits) {
                supForSegment = true;
              } else if (sp.bySuperior) {
                supForSegment = !!wordChars[start].superior;
              } else if (sp.sizeDelta > 0) {
                supForSegment = prevWasSup;
              } else {
                supForSegment = sp.sizeDelta < 0;
              }
              const segChars = wordChars.slice(start, sp.index);
              words.push({
                chars: segChars, text: segChars.map((c) => c.text).join(''), sup: supForSegment, dropcap: false, smallCapsAlt: false, smallCapsAltTitleCase: false, smallCapsLargeFontSize: 0,
              });
              if (!supForSegment && normalBaselineY === null) {
                normalBaselineY = wordChars[start].y;
              }
              prevWasSup = supForSegment;
            }
            start = sp.index;
            prevWasSup = sp.bySuperior ? !!wordChars[sp.index].superior : (forceSupForSplits ? true : sp.sizeDelta < 0);
          }
          if (start < wordChars.length) {
            const segChars = wordChars.slice(start);
            words.push({
              chars: segChars, text: segChars.map((c) => c.text).join(''), sup: prevWasSup, dropcap: false, smallCapsAlt: false, smallCapsAltTitleCase: false, smallCapsLargeFontSize: 0,
            });
            if (!prevWasSup && normalBaselineY === null) {
              normalBaselineY = wordChars[start].y;
            }
          }
        }

        if (normalBaselineY === null && words.length > 0 && !words[words.length - 1].sup) {
          normalBaselineY = words[words.length - 1].chars[0].y;
        }
      }

      // A drop cap descends across several lines, so its baseline sits below the following word's.
      for (let i = 0; i < words.length; i++) {
        if (words[i].sup || words[i].chars.length !== 1) continue;
        const nextIdx = i + 1;
        if (nextIdx >= words.length || words[nextIdx].chars.length === 0) continue;
        const dcFontSize = words[i].chars[0].fontSize;
        const nextFontSize = words[nextIdx].chars[0].fontSize;
        if (dcFontSize > nextFontSize * 2 && words[i].chars[0].y > words[nextIdx].chars[0].y) {
          words[i].dropcap = true;
        }
      }

      let supChanged = true;
      while (supChanged) {
        supChanged = false;
        for (let i = 0; i < words.length; i++) {
          if (words[i].sup || words[i].dropcap || words[i].chars.length === 0) continue;
          if (words[i].chars.length > 4) {
            const wText = words[i].text;
            const wFirst = wText[0];
            if ((wFirst !== '(' && wFirst !== '[') || !/^[([]\d+[)\]]$/.test(wText)) continue;
          }
          const wChars = words[i].chars;
          const wFontSize = wChars.reduce((sum, c) => sum + c.fontSize, 0) / wChars.length;
          const wBaseline = wChars.reduce((sum, c) => sum + c.y, 0) / wChars.length;

          // A following word at the same small size makes this a size transition rather than a superscript.
          let followIdx = i + 1;
          while (followIdx < words.length && (words[followIdx].sup || words[followIdx].dropcap)) followIdx++;
          let sizeTransition = false;
          if (followIdx < words.length && words[followIdx].chars.length > 0) {
            const followFontSize = words[followIdx].chars.reduce((sum, c) => sum + c.fontSize, 0) / words[followIdx].chars.length;
            sizeTransition = Math.abs(wFontSize - followFontSize) < Math.max(wFontSize, followFontSize) * 0.1;
          }

          let prevIdx = i - 1;
          while (prevIdx >= 0 && (words[prevIdx].sup || words[prevIdx].dropcap)) prevIdx--;
          if (!sizeTransition && prevIdx >= 0 && words[prevIdx].chars.length > 0) {
            const prevChars = words[prevIdx].chars;
            const prevFontSize = prevChars.reduce((sum, c) => sum + c.fontSize, 0) / prevChars.length;
            const prevBaseline = prevChars.reduce((sum, c) => sum + c.y, 0) / prevChars.length;
            const fontSizeMin = Math.min(wFontSize, prevFontSize);
            if (fontSizeMin > 0) {
              const sizeDelta = (wFontSize - prevFontSize) / fontSizeMin;
              const baselineDelta = (wBaseline - prevBaseline) / fontSizeMin;
              if (sizeDelta < -0.05 && baselineDelta < -0.25) {
                words[i].sup = true;
                supChanged = true;
                if (normalBaselineY === null) normalBaselineY = prevBaseline;
                continue;
              }
              // Even a large size drop requires a raised baseline so on-baseline small text and subscripts are not marked as superscripts.
              if (sizeDelta < -0.3 && baselineDelta < -0.05) {
                words[i].sup = true;
                supChanged = true;
                if (normalBaselineY === null) normalBaselineY = prevBaseline;
                continue;
              }
            }
          }

          let nextNonSupIdx = i + 1;
          while (nextNonSupIdx < words.length && (words[nextNonSupIdx].sup || words[nextNonSupIdx].dropcap)) nextNonSupIdx++;
          if (nextNonSupIdx < words.length && words[nextNonSupIdx].chars.length > 0) {
            const nextChars = words[nextNonSupIdx].chars;
            const nextFontSize = nextChars.reduce((sum, c) => sum + c.fontSize, 0) / nextChars.length;
            const nextBaseline = nextChars.reduce((sum, c) => sum + c.y, 0) / nextChars.length;
            const fontSizeMin = Math.min(wFontSize, nextFontSize);
            if (fontSizeMin > 0) {
              const sizeDelta = (wFontSize - nextFontSize) / fontSizeMin;
              const baselineDelta = (wBaseline - nextBaseline) / fontSizeMin;
              if (sizeDelta < -0.05 && baselineDelta < -0.25) {
                words[i].sup = true;
                supChanged = true;
                if (normalBaselineY === null) normalBaselineY = nextBaseline;
                continue;
              }
              if (sizeDelta < -0.3 && baselineDelta < -0.05) {
                words[i].sup = true;
                supChanged = true;
                if (normalBaselineY === null) normalBaselineY = nextBaseline;
                continue;
              }
            }
          }
        }
      }

      // normalBaselineY is recomputed after the word-level detection, so a line-leading superscript cannot have set it.
      normalBaselineY = null;
      for (let wI = 0; wI < words.length; wI++) {
        const w = words[wI];
        if (!w.sup && !w.dropcap && w.chars.length > 0) {
          normalBaselineY = w.chars[0].y;
          break;
        }
      }

      // A full-size "FN"+number reference (the Westlaw footnote-marker convention) never drops in size, so the size-delta tests above miss it.
      if (normalBaselineY !== null) {
        for (let wI = 0; wI < words.length; wI++) {
          const w = words[wI];
          if (w.sup || w.dropcap || w.chars.length === 0) continue;
          const wText = w.text;
          if (wText[0] !== 'F' || !/^FN\d{1,3}$/.test(wText)) continue;
          if (w.chars[0].y < normalBaselineY - w.chars[0].fontSize * 0.2) w.sup = true;
        }
      }

      let smallCapsBaseFontSize = 0;
      for (let i = 0; i < words.length; i++) {
        if (words[i].sup) continue;
        const wc = words[i].chars;
        if (wc.length < 2) continue;
        let maxFontSize = 0;
        let minFontSize = Infinity;
        for (let cI = 0; cI < wc.length; cI++) {
          const c = wc[cI];
          if (c.fontSize > maxFontSize) maxFontSize = c.fontSize;
          if (c.fontSize < minFontSize) minFontSize = c.fontSize;
        }
        const hasMixedSizes = maxFontSize > 0 && minFontSize < maxFontSize * 0.95;
        if (hasMixedSizes) {
          const allText = words[i].text;
          if (!/[a-z]/.test(allText) && /[A-Z]/.test(allText)) {
            const largeChar = wc.find((c) => c.fontSize >= maxFontSize * 0.95);
            const smallChar = wc.find((c) => c.fontSize <= minFontSize * 1.05);
            const baselineDelta = largeChar && smallChar ? Math.abs(smallChar.y - largeChar.y) / minFontSize : 0;
            if (baselineDelta < 0.15) {
              words[i].smallCapsAlt = true;
              words[i].smallCapsLargeFontSize = maxFontSize;
              const firstAlpha = wc.find((c) => /[A-Z]/.test(c.text));
              if (firstAlpha && firstAlpha.fontSize >= maxFontSize * 0.95) {
                words[i].smallCapsAltTitleCase = true;
              }
              smallCapsAltActive = true;
              smallCapsBaseFontSize = maxFontSize;
            }
          }
        } else if (smallCapsAltActive) {
          const firstCharFontSize = wc[0].fontSize;
          const secondCharFontSize = wc[1].fontSize;
          const fontSizeMin = Math.min(firstCharFontSize, secondCharFontSize);
          const sizeDelta = fontSizeMin > 0 ? (secondCharFontSize - firstCharFontSize) / fontSizeMin : 0;
          if (Number.isFinite(sizeDelta) && sizeDelta > 0.05) {
            smallCapsAltActive = false;
          } else {
            words[i].smallCapsAlt = true;
            words[i].smallCapsLargeFontSize = smallCapsBaseFontSize;
          }
        }
      }
      return { words, normalBaselineY };
    };
    const { words, normalBaselineY } = adjustWords();

    const buildLineObjects = () => {
      const rects = underlineRects;

      let boxFrom = words.findIndex((w) => !w.sup);
      const supOnly = boxFrom < 0;
      if (supOnly) boxFrom = 0;
      let lineLeft = Infinity;
      let lineRight = -Infinity;
      let lineTop = Infinity;
      let lineBottom = -Infinity;
      // The baseline slope comes from the text direction vector, which is steadier than a char position delta.
      let sumDirX = 0;
      let sumDirY = 0;
      for (let wI = boxFrom; wI < words.length; wI++) {
        const w = words[wI];
        if (w.sup && !supOnly) continue;
        for (let cI = 0; cI < w.chars.length; cI++) {
          const c = w.chars[cI];
          const l = Math.round(c.x + c.inkLeft);
          const r = Math.round(c.x + c.inkRight);
          const t = Math.round(c.y - (c.fontInfo.ascent / 1000) * c.fontSize);
          const b = Math.round(c.y - (c.fontInfo.descent / 1000) * c.fontSize);
          if (l < lineLeft) lineLeft = l;
          if (r > lineRight) lineRight = r;
          if (t < lineTop) lineTop = t;
          if (b > lineBottom) lineBottom = b;
          sumDirX += c.dirX;
          sumDirY += c.dirY;
        }
      }

      const baselineY = normalBaselineY ?? words[0].chars[0].y;
      const baselineOffset = Math.round(baselineY - lineBottom);
      const ascHeight = words[boxFrom].chars[0].fontSize * 0.6;

      let baselineSlope = 0;
      const lineOrientation = words[0].chars[0].orientation;
      const lineDirMag = Math.hypot(sumDirX, sumDirY);
      if (lineDirMag > 0) {
        const ndx = sumDirX / lineDirMag;
        const ndy = sumDirY / lineDirMag;
        if (lineOrientation === 1) {
          baselineSlope = round6(-ndx);
        } else if (lineOrientation === 2) {
          baselineSlope = round6(-ndy);
        } else if (lineOrientation === 3) {
          baselineSlope = round6(ndx);
        } else if (Math.abs(ndx) > 0.01) {
          // The slope is ndy, a sine, which the page angle in finishPage converts back with asin.
          baselineSlope = round6(ndy);
        }
      }

      const lineBbox = {
        left: lineLeft, top: lineTop, right: lineRight, bottom: lineBottom,
      };
      const lineObj = new ocr.OcrLine(pageObj, lineBbox, [baselineSlope, baselineOffset], ascHeight, null);

      lineObj.orientation = lineOrientation;

      for (let wi = 0; wi < words.length; wi++) {
        const wordChars = words[wi].chars;
        const isSup = words[wi].sup;
        const wordText = words[wi].text;
        if (wordText.trim() === '') continue;

        let wordTop = Infinity;
        let wordBottom = -Infinity;
        let artifact = false;
        let sChar = /** @type {?PositionedChar} */ (null);
        let brokenFont = false;
        /** @type {?PositionedChar} */
        let alphaNumChar = null;
        let hidden = false;
        let uneditable = false;
        let skewed = false;
        let stretched = false;
        let hasPlaceholder = false;
        // A character recorded later replaces a placeholder's U+E000 + code text in place, so the code is kept to find the glyph again.
        const placeholderCode = (c) => (c._font?.type3 && Number.isInteger(c._charCode) && c.text === String.fromCodePoint(0xE000 + c._charCode) ? c._charCode : -1);
        const charObjs = wordChars.map((c) => {
          let charTop = Math.round(c.y - (c.fontInfo.ascent / 1000) * c.fontSize);
          let charBottom = Math.round(c.y - (c.fontInfo.descent / 1000) * c.fontSize);
          wordTop = Math.min(wordTop, charTop);
          wordBottom = Math.max(wordBottom, charBottom);
          if (c.artifact) artifact = true;
          if (!sChar && c.structTag) sChar = c;
          if (!brokenFont && brokenToUnicodeFont(c._font)) brokenFont = true;
          // The word's style comes from its first alphanumeric char, so leading punctuation in another font does not set it.
          if (!alphaNumChar && /[A-Za-z\d]/.test(c.text)) alphaNumChar = c;
          if (c.invisible || c.alpha === 0) hidden = true;
          // The edit path re-typesets along a horizontal pen with the font's own codes, which a Type 3 font or vertical writing does not give it.
          if ((c._font && (c._font.type3 || c._font.verticalMode)) || c.sharedStream) uneditable = true;
          if (c.skew) skewed = true;
          if (c.stretch) stretched = true;
          if (placeholderCode(c) >= 0) hasPlaceholder = true;
          if (isSup && normalBaselineY !== null) {
            const supBaselineOffset = c.y - normalBaselineY;
            charTop -= Math.round(supBaselineOffset);
            charBottom -= Math.round(supBaselineOffset);
          }
          return new ocr.OcrChar(c.text, {
            left: Math.round(c.x + c.inkLeft), top: charTop, right: Math.round(c.x + c.inkRight), bottom: charBottom,
          });
        });

        const wordLang = calcLang(wordText);
        langSet.add(wordLang);

        // The word spans its leftmost and rightmost glyph boxes, which the first and last glyph are not for a right-to-left word or one that ends in a back-kerned mark.
        let wordLeft = Infinity;
        let wordRight = -Infinity;
        for (const c of wordChars) {
          if (c.x + c.inkLeft < wordLeft) wordLeft = c.x + c.inkLeft;
          if (c.x + c.inkRight > wordRight) wordRight = c.x + c.inkRight;
        }
        wordLeft = Math.round(wordLeft);
        wordRight = Math.round(wordRight);

        const wordBbox = {
          left: wordLeft, top: wordTop, right: wordRight, bottom: wordBottom,
        };

        const wordID = `word_${n + 1}_${pageObj.lines.length + 1}_${wi + 1}`;
        if (glyphOpMap) glyphOpMap.words.set(wordID, wordChars);

        // Where a lone symbol glyph is actually drawn, for the fill detector's checkbox arm.
        // The bbox above is the descriptor's em box, which for symbol fonts describes the Latin face they were cut from, so a checkbox glyph's square can sit a quarter of its height below it.
        // Latin codepoints are skipped because no box glyph is one, and measuring every "a" and "1" would mean parsing outlines for every text font in the document.
        if (wordChars.length === 1 && !wordChars[0].orientation && wordText.codePointAt(0) > 0xFF) {
          const glyphChar = wordChars[0];
          const ink = glyphChar._font ? glyphInkBox(glyphChar._font, glyphChar._charCode) : null;
          if (ink) {
            fillGlyphBoxes.push({
              id: wordID,
              bbox: {
                left: Math.round(glyphChar.x + ink.left * glyphChar.fontSize),
                top: Math.round(glyphChar.y - ink.yMax * glyphChar.fontSize),
                right: Math.round(glyphChar.x + ink.right * glyphChar.fontSize),
                bottom: Math.round(glyphChar.y - ink.yMin * glyphChar.fontSize),
              },
            });
          }
        }
        const wordObj = new ocr.OcrWord(lineObj, wordID, wordText, wordBbox);
        wordObj.conf = 100;
        wordObj.visualCoords = false;
        wordObj.lang = wordLang;
        // On OcrWord these signals would serialize into every .scribe export and outlive their only consumer, the layout pass.
        if (artifact || sChar || brokenFont) {
          wordSignals.set(wordObj, {
            artifact, mcid: sChar?.mcid ?? null, structElemId: null, structElemTag: null, brokenFont,
          });
        }

        const firstAlphaNum = alphaNumChar || wordChars[0];

        // Presence of a native-text entry is what marks a word editable, so only visibly drawn words get one.
        // Sup words keep their true raised y here even though their char bboxes below are normalized onto the body line.
        if (!hidden) {
          /** @type {NativeTextWord} */
          const ntEntry = { baselineY: round3(wordChars[0].y) };
          if (Number.isFinite(firstAlphaNum._font?.fontObjNum)) ntEntry.fontObjNum = firstAlphaNum._font.fontObjNum;
          if (uneditable) ntEntry.uneditable = true;
          // Faux-bold words are redrawn with the same stroke, or the edit visibly thins them.
          if ((firstAlphaNum.renderMode === 1 || firstAlphaNum.renderMode === 2) && firstAlphaNum.strokeWidthPx > 0) {
            ntEntry.renderMode = firstAlphaNum.renderMode;
            ntEntry.strokeWidthPx = round3(firstAlphaNum.strokeWidthPx);
            const strokeRgb = firstAlphaNum.strokeColor ? colorToRgb(firstAlphaNum.strokeColor) : null;
            if (strokeRgb) ntEntry.strokeColor = rgbToHex(strokeRgb);
          }
          nativeText[wordID] = ntEntry;
        }

        wordObj.style.font = firstAlphaNum.fontInfo.familyName;
        wordObj.style.bold = firstAlphaNum.fontInfo.bold;
        wordObj.style.italic = firstAlphaNum.fontInfo.italic;

        if (firstAlphaNum.textColor) {
          const rgb = colorToRgb(firstAlphaNum.textColor);
          if (rgb) wordObj.style.color = rgbToHex(rgb);
        }
        if (firstAlphaNum.invisible) {
          wordObj.style.opacity = 0;
        } else if (typeof firstAlphaNum.alpha === 'number') {
          wordObj.style.opacity = firstAlphaNum.alpha;
        }

        // round3 removes the float drift the 300/72 scale chain leaves in the size.
        if (isSup) {
          wordObj.style.size = round3(wordChars[0].fontSize);
          wordObj.style.sup = true;
        } else if (words[wi].dropcap) {
          wordObj.style.size = round3(wordChars[0].fontSize);
          wordObj.style.dropcap = true;
        } else {
          wordObj.style.size = round3(firstAlphaNum.fontSize);
        }

        if (firstAlphaNum.fontInfo.smallCaps) {
          wordObj.style.smallCaps = true;
        } else if (words[wi].smallCapsAlt) {
          if (!/[a-z]/.test(wordObj.text) && /[A-Z].?[A-Z]/.test(wordObj.text)) {
            wordObj.style.smallCaps = true;
            if (words[wi].smallCapsLargeFontSize > 0) {
              wordObj.style.size = round3(words[wi].smallCapsLargeFontSize);
            }
          }
        }

        if (rects.length > 0) {
          const baselineYWord = wordChars[0].y;
          const charColor = wordChars[0].textColor;
          // A rect extending well past the line's text on either side is a table-row divider or section line passing under the word, not an underline.
          // The tolerance absorbs the slight overshoot real underlines get from stroke caps and trailing spaces.
          const lineOverhangLimit = wordChars[0].fontSize * 0.5;
          // Pick the matching rect with the lowest stream index, because stopping at the first match in y order can exclude a different rect from pageObj.graphicLines.
          const bandLo = baselineYWord - wordChars[0].fontSize * 0.1;
          const bandHi = baselineYWord + wordChars[0].fontSize * 0.35;
          let bestRectI = -1;
          if (bandLo <= bandHi) {
            let k = 0;
            let kHi = rectYs.length;
            while (k < kHi) {
              const mid = (k + kHi) >> 1;
              if (rectYs[mid] < bandLo) k = mid + 1; else kHi = mid;
            }
            for (; k < rectYs.length && rectYs[k] <= bandHi; k++) {
              const rectI = rectOrder[k];
              if (bestRectI >= 0 && rectI > bestRectI) continue;
              const rect = rects[rectI];
              if (rect.right > wordLeft && rect.left < wordRight
                && rect.left >= lineLeft - lineOverhangLimit
                && rect.right <= lineRight + lineOverhangLimit) {
                // Normalize across color spaces first, since the same black may be stored as DeviceGray for the text and DeviceRGB for the path.
                // Exempt grayscale rects from the color check because producers draw hyperlink underlines in neutral gray under black link text.
                if (rect.color && charColor) {
                  const rectRgb = colorToRgb(rect.color);
                  const charRgb = colorToRgb(charColor);
                  const rectGray = rectRgb && Math.max(rectRgb[0], rectRgb[1], rectRgb[2]) - Math.min(rectRgb[0], rectRgb[1], rectRgb[2]) < 0.1;
                  const bothDark = rectRgb && charRgb
                    && rectRgb.every((v) => v < 0.3) && charRgb.every((v) => v < 0.3);
                  if (rectRgb && charRgb && !bothDark && !rectGray
                    && rectRgb.some((v, ci) => Math.abs(v - charRgb[ci]) > 0.1)) {
                    continue;
                  }
                }
                bestRectI = rectI;
              }
            }
          }
          if (bestRectI >= 0) {
            wordObj.style.underline = true;
            // Mark the rect as consumed so parseSinglePage does not carry it into pageObj.graphicLines as a paragraph separator.
            rects[bestRectI].isUnderline = true;
          }
        }

        fontSet.add(cleanFamilyName(wordObj.style.font));

        wordObj.chars = charObjs;

        // Char bboxes are rounded, so edited text redrawn from them has visibly wrong letter spacing.
        const ntEntry = nativeText[wordID];
        if (ntEntry) {
          ntEntry.penX = wordChars.map((c) => round3(c.x));
          // The Edit Text controls read the shear to tell a sheared word from one whose font is italic; nothing in js/ does.
          if (skewed) ntEntry.skew = wordChars.map((c) => c.skew || 0);
          if (stretched) ntEntry.stretch = wordChars.map((c) => c.stretch || 0);
          if (hasPlaceholder) ntEntry.codes = wordChars.map(placeholderCode);
        }

        // Fake small caps are set in uppercase, so the small letters are restored to lowercase.
        if (wordObj.style.smallCaps && words[wi].smallCapsAlt) {
          const lgFont = words[wi].smallCapsLargeFontSize;
          const wc = words[wi].chars;
          if (lgFont > 0) {
            for (let ci = 0; ci < wordObj.chars.length; ci++) {
              if (wc[ci].fontSize < lgFont * 0.95) {
                wordObj.chars[ci].text = wordObj.chars[ci].text.toLowerCase();
              }
            }
          } else if (words[wi].smallCapsAltTitleCase) {
            wordObj.chars.slice(1).forEach((x) => { x.text = x.text.toLowerCase(); });
          } else {
            wordObj.chars.forEach((x) => { x.text = x.text.toLowerCase(); });
          }
          wordObj.text = wordObj.chars.map((x) => x.text).join('');
        }

        wordObj.text = ocr.replaceLigatures(wordObj.text);

        // Run indices count ligature-expanded text, matching the replaceLigatures rewrite of the word text above.
        // A word whose first char's style differs from the word style is skipped, since a run cannot express a styled prefix.
        if (wordChars[0].fontInfo.bold === wordObj.style.bold
          && wordChars[0].fontInfo.italic === wordObj.style.italic
          && wordChars[0].fontInfo.smallCaps === wordObj.style.smallCaps) {
          let textOffset = ocr.replaceLigatures(wordChars[0].text).length;
          for (let ci = 1; ci < wordChars.length; ci++) {
            const prevFi = wordChars[ci - 1].fontInfo;
            const fi = wordChars[ci].fontInfo;
            if (fi.bold !== prevFi.bold || fi.italic !== prevFi.italic || fi.smallCaps !== prevFi.smallCaps) {
              const delta = {};
              if (fi.bold !== wordObj.style.bold) delta.bold = fi.bold;
              if (fi.italic !== wordObj.style.italic) delta.italic = fi.italic;
              if (fi.smallCaps !== wordObj.style.smallCaps) delta.smallCaps = fi.smallCaps;
              wordObj.styleRuns = wordObj.styleRuns || [];
              wordObj.styleRuns.push({ i: textOffset, style: delta });
            }
            textOffset += ocr.replaceLigatures(wordChars[ci].text).length;
          }
        }

        lineObj.words.push(wordObj);
      }

      if (lineObj.words.length === 0) return;

      ocr.updateLineBbox(lineObj);
      pageObj.lines.push(lineObj);
    };
    buildLineObjects();
  };
  const rectOrder = [];
  for (let i = 0; i < underlineRects.length; i++) if (Number.isFinite(underlineRects[i].y)) rectOrder.push(i);
  rectOrder.sort((a, b) => underlineRects[a].y - underlineRects[b].y);
  const rectYs = new Float64Array(rectOrder.length);
  for (let k = 0; k < rectOrder.length; k++) rectYs[k] = underlineRects[rectOrder[k]].y;
  for (const lineChars of lines) buildPageLine(lineChars);

  const finishPage = () => {
    // Only invisible OCR lines reflect scan skew, so visible lines contribute 0 to the page deskew angle.
    const angleRisePage = pageObj.lines
      .filter((l) => l.orientation === 0)
      .map((l) => (l.words.every((w) => w.style.opacity === 0) ? l.baseline[0] : 0))
      .filter((s) => Math.abs(s) < 0.3);
    const angleRiseMedian = mean50(angleRisePage) || 0;
    pageObj.angle = Math.asin(angleRiseMedian) * (180 / Math.PI);

    // Provisional open-top grids are carried raw for the cross-page promotion pass instead of converting here.
    const detectedTables = detectTableRegions(pageObj, paths, scale, visualHeightPts, boxOriginX, boxOriginY,
      underlineRects.filter((r) => r.isUnderline));
    const provisionalTables = detectedTables.filter((dt) => dt.provisionalTopOpen);
    const dataTablePage = new LayoutDataTablePage(n);
    for (const dt of detectedTables) {
      if (dt.provisionalTopOpen) continue;
      dataTablePage.tables.push(convertDetectedTable(dt, dataTablePage, pageObj));
    }

    // Split rows that the stream draws across side-by-side pages, since line grouping keeps such a row as one line when the gutter is under four em.
    for (const dt of dataTablePage.tables) {
      if (dt.boxes.length < 2) continue;
      const cols = dt.boxes.map((c) => c.coords);
      const regionLeft = Math.min(...cols.map((c) => c.left));
      const regionRight = Math.max(...cols.map((c) => c.right));
      const regionTop = Math.min(...cols.map((c) => c.top));
      const regionBottom = Math.max(...cols.map((c) => c.bottom));
      if (regionBottom - regionTop < 0.5 * pageHeight) continue;
      /** @type {Set<OcrLine>} */
      const rows = new Set();
      for (const l of pageObj.lines) {
        const cy = (l.bbox.top + l.bbox.bottom) / 2;
        if (cy >= regionTop && cy <= regionBottom && l.bbox.right > regionLeft && l.bbox.left < regionRight) rows.add(l);
      }
      if (rows.size < 8) continue;
      let numeric = 0;
      let total = 0;
      const colRows = cols.map(() => 0);
      const colWords = cols.map(() => 0);
      for (const l of rows) {
        const seen = cols.map(() => false);
        for (const w of l.words) {
          const cx = (w.bbox.left + w.bbox.right) / 2;
          if (cx < regionLeft || cx > regionRight) continue;
          total++;
          const wt = w.text.trim();
          if (/\d/.test(wt) && /^[\d.,%()$/-]+$/.test(wt)) numeric++;
          const ci = cols.findIndex((c) => cx >= c.left && cx <= c.right);
          if (ci >= 0) {
            colWords[ci]++;
            seen[ci] = true;
          }
        }
        seen.forEach((v, ci) => { if (v) colRows[ci]++; });
      }
      if (total === 0 || numeric / total >= 0.5) continue;
      if (cols.some((c, ci) => colRows[ci] > 0 && colWords[ci] / colRows[ci] < 3)) continue;
      for (let ci = 1; ci < cols.length; ci++) {
        const x = (cols[ci - 1].right + cols[ci].left) / 2;
        for (let li = 0; li < pageObj.lines.length; li++) {
          const l = pageObj.lines[li];
          if (!rows.has(l) || l.orientation !== 0 || l.words.length < 2 || !(l.bbox.left < x && l.bbox.right > x)) continue;
          const size = l.words[0].style.size || (l.bbox.bottom - l.bbox.top);
          // Cutting by word centers lets a row that an edit grew past the gutter's middle still part from the row beside it.
          const at = l.words.findIndex((w) => (w.bbox.left + w.bbox.right) / 2 > x);
          if (at < 1 || l.words[at].bbox.left - l.words[at - 1].bbox.right < 0.5 * size) continue;
          const tail = l.words.splice(at);
          const baselineY = l.bbox.bottom + l.baseline[1];
          const tailBbox = calcBboxUnion(tail.map((w) => w.bbox));
          const lineNew = new ocr.OcrLine(pageObj, tailBbox, [l.baseline[0], baselineY - tailBbox.bottom], l.ascHeight, l.xHeight);
          lineNew.words = tail;
          for (const w of tail) w.line = lineNew;
          lineNew.orientation = l.orientation;
          l.bbox = calcBboxUnion(l.words.map((w) => w.bbox));
          l.baseline = [l.baseline[0], baselineY - l.bbox.bottom];
          rows.add(lineNew);
          pageObj.lines.splice(li + 1, 0, lineNew);
        }
      }
    }
    return { dataTablePage, provisionalTables };
  };
  const { dataTablePage, provisionalTables } = finishPage();

  return {
    pageObj, langSet, fontSet, wordSignals, nativeText, dataTablePage, provisionalTables, fillGlyphBoxes,
  };
}
