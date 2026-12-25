import { tokenizeContentStream } from './contentStream.js';
import { decodePdfName, matMul, decodeTextCodes } from './pdfPrimitives.js';
import { cmykToRgb, tintComponentsToRGB, xyzToSRGB } from './pdfColorFunctions.js';
import {
  cidCodepoint, isCombiningOrIndicMark, isDefaultIgnorable, isComplexShapingScript, drawnGlyphNeedsPUA,
} from './fonts/convertFontToOTF.js';
import { verticalGlyphMetrics } from './fonts/parsePdfFonts.js';

/**
 * Decode a PDF hex-string token (raw hex digits, no delimiters) to a latin1 byte string.
 * @param {string} hex
 */
function hexToLatin1(hex) {
  let str = '';
  for (let i = 0; i + 2 <= hex.length; i += 2) {
    str += String.fromCharCode(parseInt(hex.substring(i, i + 2), 16));
  }
  return str;
}

/**
 * @typedef {{ type: 'M', x: number, y: number }
 *   | { type: 'L', x: number, y: number }
 *   | { type: 'C', x1: number, y1: number, x2: number, y2: number, x: number, y: number }
 *   | { type: 'Z' }} PathCommand
 */

/**
 * outerSmask and groupId are set only during form XObject flattening in the renderer.
 *
 * @typedef {{ formObjNum: number, type: string, parentCtm?: number[], tr?: object|null, bc?: number[]|null }} SmaskRef
 * @typedef {{ path?: any[]|null, ctm: number[], evenOdd: boolean, textClip?: any[], fromFormObjNum?: number }} ClipEntry
 *
 * @typedef {{ isolated: boolean, knockout: boolean, blendMode?: string,
 *   fillAlpha: number, strokeAlpha: number, smask?: SmaskRef|null,
 *   parentGroupId: number|null }} TransparencyGroupAttrs
 *
 * @typedef {{ patName: string, objNum: number, bbox: number[], xStep: number, yStep: number, matrix: number[], paintType: number, paintColor?: string }} TilingPatternRef
 * @typedef {{ type: number, coords: number[], stops: Array<{offset: number, color: string}>,
 *   extend?: boolean[], bbox?: number[], matrix?: number[], multiply?: boolean }
 *   | { type: 'gouraud', triangles: Array<{vertices: number[][], colors: number[][]}>, matrix?: number[], stops?: undefined }
 *   | { type: 'mesh', patches: Array<{points: number[][][], colors: number[][]}>, matrix?: number[], stops?: undefined }} PatternShading
 *
 * @typedef {{ type: 'image', name: string, ctm: number[], fillAlpha: number, strokeAlpha: number,
 *   fillColor: string, strokeColor?: string|null,
 *   patternShading?: PatternShading|null, tilingPattern?: TilingPatternRef|null,
 *   overprint?: boolean, fillColorInherited?: boolean, strokeColorInherited?: boolean,
 *   fillAlphaInherited?: boolean, strokeAlphaInherited?: boolean,
 *   smask?: SmaskRef|null, outerSmask?: SmaskRef|null, groupId?: number,
 *   blendMode?: string|null, clips?: ClipEntry[]|null,
 *   textState?: { tc: number, tw: number, tl: number, tz: number, trise: number }|null }} ImageDrawOp
 * @typedef {{ type: 'type3glyph', charProcObjNum: number, transform: number[], ctm?: number[],
 *   advEm?: number,
 *   fillColor: string, fillAlpha: number, strokeAlpha?: number,
 *   strokeColor?: string, type3XObjects?: { [name: string]: number },
 *   patternShading?: PatternShading, tilingPattern?: TilingPatternRef,
 *   overprint?: boolean, fillColorInherited?: boolean, strokeColorInherited?: boolean,
 *   fillAlphaInherited?: boolean, strokeAlphaInherited?: boolean,
 *   smask?: SmaskRef|null, outerSmask?: SmaskRef|null, groupId?: number,
 *   blendMode?: string, clips?: ClipEntry[] }} Type3GlyphOp
 * @typedef {{
 *   type: 'type0text', text: string, fontSize: number, fontFamily: string,
 *   bold: boolean, italic: boolean, x: number, y: number,
 *   a: number, b: number, c: number, d: number, fillColor: string, fillAlpha: number,
 *   textRenderMode: number, strokeColor: string, strokeAlpha: number, lineWidth: number,
 *   ctm?: number[], patternShading?: PatternShading|null, tilingPattern?: TilingPatternRef|null,
 *   overprint?: boolean, fillColorInherited?: boolean, strokeColorInherited?: boolean,
 *   fillAlphaInherited?: boolean, strokeAlphaInherited?: boolean,
 *   smask?: SmaskRef|null, outerSmask?: SmaskRef|null, groupId?: number,
 *   blendMode?: string|null, clips?: ClipEntry[]|null,
 *   pdfGlyphWidth?: number,
 *   advEm?: number, vertical?: boolean,
 * }} Type0TextOp
 * @typedef {{
 *   type: 'path', commands: PathCommand[], ctm: number[],
 *   fill: boolean, stroke: boolean, evenOdd: boolean,
 *   fillColor: string, strokeColor: string,
 *   lineWidth: number, lineCap: number, lineJoin: number,
 *   miterLimit: number, dashArray: number[], dashPhase: number,
 *   fillAlpha: number, strokeAlpha: number,
 *   patternShading?: PatternShading|null, strokePatternShading?: PatternShading|null,
 *   tilingPattern?: TilingPatternRef|null, strokeTilingPattern?: TilingPatternRef|null,
 *   overprint?: boolean, fillColorInherited?: boolean, strokeColorInherited?: boolean,
 *   fillAlphaInherited?: boolean, strokeAlphaInherited?: boolean,
 *   smask?: SmaskRef|null, outerSmask?: SmaskRef|null, groupId?: number,
 *   blendMode?: string|null, clips?: ClipEntry[]|null,
 * }} PathDrawOp
 * @typedef {{ type: 'shading', shading: object, ctm: number[], fillAlpha: number,
 *   fillColor?: string, strokeColor?: string, strokeAlpha?: number,
 *   patternShading?: PatternShading|null, tilingPattern?: TilingPatternRef|null,
 *   overprint?: boolean, fillColorInherited?: boolean, strokeColorInherited?: boolean,
 *   fillAlphaInherited?: boolean, strokeAlphaInherited?: boolean,
 *   smask?: SmaskRef|null, outerSmask?: SmaskRef|null, groupId?: number,
 *   blendMode?: string|null, clips?: ClipEntry[]|null }} ShadingDrawOp
 * @typedef {{ type: 'inlineImage', dictText: string, imageData: string, ctm: number[],
 *   fillColor: string, fillAlpha: number, strokeColor?: string, strokeAlpha?: number,
 *   patternShading?: PatternShading|null, tilingPattern?: TilingPatternRef|null,
 *   overprint?: boolean, fillColorInherited?: boolean, strokeColorInherited?: boolean,
 *   fillAlphaInherited?: boolean, strokeAlphaInherited?: boolean,
 *   smask?: SmaskRef|null, outerSmask?: SmaskRef|null, groupId?: number,
 *   blendMode?: string|null, clips?: ClipEntry[]|null,
 *   colorSpaces?: Map<string, {type: string, tintSamples: Uint8Array|null, nComponents: number, deviceNGrid?: object|null, indexedInfo?: object|null, labWhitePoint?: number[]|null}>,
 * }} InlineImageOp
 * @typedef {ImageDrawOp | Type3GlyphOp | Type0TextOp | PathDrawOp | ShadingDrawOp | InlineImageOp} DrawOp
 */

const IDENTITY_TRANSFORM = [1, 0, 0, 1, 0, 0];
// Transition to PACKED_DOUBLE_ELEMENTS so slices share one V8 elements kind with fractional transforms.
IDENTITY_TRANSFORM[0] = 0.5;
IDENTITY_TRANSFORM[0] = 1;

// Dummy ops that force every field of V8's shared op shapes to Tagged, so a page whose numbers switch between whole and fractional keeps one hidden class per op kind.
// The keys are those of the op literals in parseDrawOps, in their order.
// They are rooted on `globalThis`, since a minifier drops an unused module constant.
Reflect.set(globalThis, Symbol.for('scribe.js tagged draw ops'), [
  {
    type: 'type0text',
    text: '',
    fontSize: null,
    fontFamily: '',
    bold: false,
    italic: false,
    x: null,
    y: null,
    a: null,
    b: null,
    c: null,
    d: null,
    fillColor: '',
    fillAlpha: null,
    textRenderMode: null,
    strokeColor: '',
    strokeAlpha: null,
    lineWidth: null,
    advEm: null,
    vertical: false,
    pdfGlyphWidth: undefined,
    fillColorInherited: false,
    fillAlphaInherited: false,
    strokeColorInherited: false,
    strokeAlphaInherited: false,
    clips: null,
    patternShading: null,
    tilingPattern: null,
    smask: null,
    outerSmask: null,
    blendMode: null,
    overprint: false,
    groupId: undefined,
  },
  {
    type: 'path',
    commands: null,
    ctm: null,
    fill: false,
    stroke: false,
    evenOdd: false,
    fillColor: '',
    strokeColor: '',
    lineWidth: null,
    lineCap: null,
    lineJoin: null,
    miterLimit: null,
    dashArray: null,
    dashPhase: null,
    fillAlpha: null,
    strokeAlpha: null,
    smask: null,
    blendMode: null,
    patternShading: null,
    tilingPattern: null,
    strokePatternShading: null,
    strokeTilingPattern: null,
    fillColorInherited: false,
    fillAlphaInherited: false,
    strokeColorInherited: false,
    strokeAlphaInherited: false,
    clips: null,
    outerSmask: null,
    overprint: false,
    groupId: undefined,
  },
  {
    type: 'image',
    name: '',
    ctm: null,
    fillAlpha: null,
    strokeAlpha: null,
    fillColor: '',
    strokeColor: null,
    tilingPattern: null,
    patternShading: null,
    overprint: false,
    blendMode: null,
    clips: null,
    smask: null,
    fillColorInherited: false,
    fillAlphaInherited: false,
    strokeColorInherited: false,
    strokeAlphaInherited: false,
    textState: null,
    outerSmask: null,
    groupId: undefined,
  },
  {
    type: 'shading',
    shading: null,
    ctm: null,
    fillAlpha: null,
    clips: null,
    smask: null,
    blendMode: null,
    outerSmask: null,
    overprint: false,
    groupId: undefined,
  },
  {
    type: 'inlineImage',
    dictText: '',
    imageData: '',
    ctm: null,
    fillColor: '',
    fillAlpha: null,
    colorSpaces: null,
    tilingPattern: null,
    patternShading: null,
    clips: null,
    fillColorInherited: false,
    fillAlphaInherited: false,
    smask: null,
    outerSmask: null,
    blendMode: null,
    overprint: false,
    groupId: undefined,
  },
]);

/**
 * Parse a content stream and extract image draw operations, Type3 glyph
 * draw operations, and vector path draw operations with their full transforms.
 *
 * @param {string} contentStream - A page's /Contents entries joined with newlines, or one form, pattern or mask stream.
 * @param {Map<string, object>} fonts - Font map from parsePageFonts
 * @param {Map<string, ExtGStateEntry>} [extGStates] - ExtGState map
 * @param {Map<string, string>} [registeredFontNames]
 * @param {Map<string, {type: string, tintSamples: Uint8Array|null, nComponents: number, deviceNGrid?: object|null, indexedInfo?: object|null, labWhitePoint?: number[]|null}>} [colorSpaces]
 * @param {Set<string>} [symbolFontTags]
 * @param {Set<string>} [cidPUATags]
 * @param {Set<string>} [rawCharCodeTags]
 * @param {Map<string, object>} [shadings]
 * @param {Map<string, object>} [patterns]
 * @param {Map<string, Set<number>>} [cidCollisionMap]
 * @param {object|null} [inheritedTextState] - Text state carried in from an enclosing form XObject
 * @param {Set<string>} [hiddenOCMCNames] - Names in /Resources/Properties whose OCG is OFF; content inside `/OC /<name> BDC ... EMC` for these is not painted
 * @param {boolean[]} [recoveredStreamFlags] - Per-entry flags, index-aligned with the page's /Contents entries.
 *    An entry that only decoded via partial-recovery inflate suppresses painting from its first syntactic anomaly onward.
 * @param {number[]} [streamBoundaryOffsets] - Offsets in `contentStream` at which each /Contents entry after the first begins.
 *    Corruption suppression resets at each boundary, so a damaged entry cannot blank the intact entries after it.
 * @returns {Array<DrawOp>}
 */
export function parseDrawOps(
  contentStream, fonts, extGStates, registeredFontNames, colorSpaces = new Map(),
  symbolFontTags = new Set(), cidPUATags = new Set(), rawCharCodeTags = new Set(),
  shadings = new Map(), patterns = new Map(), cidCollisionMap = new Map(),
  inheritedTextState = null, hiddenOCMCNames = new Set(), recoveredStreamFlags = [], streamBoundaryOffsets = [],
) {
  /** @type {Array<DrawOp>} */
  const ops = [];

  const tokens = tokenizeContentStream(contentStream);
  let nextStreamBoundaryIdx = 0;

  // Graphics state
  let ctm = IDENTITY_TRANSFORM.slice();
  /** @type {any[]} */
  const gsStack = [];

  // Synthetic small-caps multiplier — must match FontContainerFont.smallCapsMult
  // (js/containers/fontContainer.js) so the rendered page agrees with the
  // viewer/OCR small-caps treatment.
  const SMALL_CAPS_MULT = 0.75;

  /**
   * Emulate non-embedded small-caps by uppercasing the text and scaling down the font size.
   *
   * @param {string} drawText
   * @param {number[]} trm - per-glyph transform [a,b,c,d,e,f]; mutated when applied.
   * @param {boolean} smallCaps
   */
  function applySmallCaps(drawText, trm, smallCaps) {
    if (!smallCaps) return { text: drawText, applied: false };
    const upper = drawText.toUpperCase();
    if (upper === drawText) return { text: drawText, applied: false };
    trm[0] *= SMALL_CAPS_MULT;
    trm[1] *= SMALL_CAPS_MULT;
    trm[2] *= SMALL_CAPS_MULT;
    trm[3] *= SMALL_CAPS_MULT;
    return { text: upper, applied: true };
  }

  // Text state
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  /** @type {any} */
  let currentFont = null;
  let currentFontTag = '';
  /** @type {Set<string>} Tf tags already warned about, to avoid repeat logs in one stream. */
  const warnedMissingFontTags = new Set();
  let fontSize = 12;
  let tc = inheritedTextState ? inheritedTextState.tc : 0;
  let tw = inheritedTextState ? inheritedTextState.tw : 0;
  let tl = inheritedTextState ? inheritedTextState.tl : 0;
  let tz = inheritedTextState ? inheritedTextState.tz : 100;
  let trise = inheritedTextState ? inheritedTextState.trise : 0;
  let textRenderMode = inheritedTextState ? inheritedTextState.textRenderMode : 0;
  let fillColor = 'black';
  // Per PDF spec §8.10.1, a Form XObject's content stream inherits the graphics
  // state from the caller at the time of `Do`. parseDrawOps starts every stream
  // (including form streams) with parser-default colors, so we track whether the
  // current stream has explicitly set a fill/stroke color yet. Ops emitted while
  // false get an inheritance marker that flattenDrawOps resolves against the
  // parent op's color when expanding the form.
  let fillColorExplicit = false;
  /** @type {PatternShading|null} */
  let fillPatternShading = null; // shading data for pattern fills (gradient info)
  /** @type {TilingPatternRef|null} */
  let fillTilingPattern = null; // tiling pattern data for pattern fills
  let strokeColor = 'rgb(0,0,0)';
  let strokeColorExplicit = false;
  /** @type {PatternShading|null} */
  let strokePatternShading = null; // shading data for pattern strokes
  /** @type {TilingPatternRef|null} */
  let strokeTilingPattern = null; // tiling pattern data for pattern strokes
  let fillColorSpaceType = '';
  let strokeColorSpaceType = '';
  /** @type {Uint8Array|null} */
  let fillTintSamples = null;
  let fillTintNComponents = 3;
  let fillDeviceNGrid = null;
  /** @type {{palette: Uint8Array, hival: number, base: string}|null} */
  let fillIndexedInfo = null;
  /** @type {{palette: Uint8Array, hival: number, base: string}|null} */
  let strokeIndexedInfo = null;
  /** @type {Uint8Array|null} */
  let strokeTintSamples = null;
  let strokeTintNComponents = 3;
  let strokeDeviceNGrid = null;
  /** @type {number[]|null} */
  let fillLabWhitePoint = null;
  /** @type {number[]|null} */
  let strokeLabWhitePoint = null;
  let fillAlpha = 1;
  let strokeAlpha = 1;
  // A `gs` inside a form replaces the inherited fill/stroke alpha rather than
  // compounding with it, so ops emitted before the first alpha-setting `gs` get
  // an inheritance marker and the rest do not.
  let fillAlphaExplicit = false;
  let strokeAlphaExplicit = false;
  let overprint = false;
  let blendMode = 'Normal';
  let lineWidth = 1;
  let lineCap = 0;
  let lineJoin = 0;
  let miterLimit = 10;
  let dashArray = /** @type {number[]} */ ([]);
  let dashPhase = 0;

  // Path construction state
  /** @type {PathCommand[]} */
  let currentPath = [];
  let curX = 0;
  let curY = 0;
  let pathStartX = 0;
  let pathStartY = 0;

  // Clipping state
  let pendingClip = false; // true after W/W* until next paint/n
  let pendingClipEvenOdd = false; // true if W* (even-odd clipping)
  /** @type {Array<{path: PathCommand[], ctm: number[], evenOdd: boolean}>} */
  /** @type {ClipEntry[]} */
  let clipStack = [];

  // Text clipping: Tr modes 4-7 accumulate text outlines for clipping.
  // At ET, the accumulated text shapes become a clip that affects subsequent ops.
  /** @type {Array<{text: string, fontFamily: string, fontSize: number, a: number, b: number, c: number, d: number, x: number, y: number}>} */
  let textClipChars = [];

  // Soft mask state (from ExtGState /SMask)
  /** @type {{ formObjNum: number, type: string }|null} */
  /** @type {SmaskRef|null} */
  let currentSmask = null;

  /** @type {Array<any>} */
  const operandStack = [];

  // When a non-finite number (NaN) is detected in the token stream, it signals
  // corrupted content data. In that case we flush the current path and enter
  // skip mode: discard path construction ops until a painting op resets state.
  let skipCorruptedPath = false;

  // Corruption detection: count path-op anomalies (excess operands, out-of-bounds
  // coordinates, leftover operands at paint ops). A high count signals a corrupted
  // deflate stream where missing whitespace/periods produce garbled tokens. Once
  // the threshold is reached, stop emitting all subsequent draw ops to prevent
  // garbled fills from covering correctly-rendered content.
  let pathAnomalyCount = 0;
  let streamCorrupted = false;

  // A stream recovered via partial-recovery inflate is known-corrupt.
  // Its valid prefix is anomaly-free, so the first syntactic anomaly marks the garbled tail.
  // A clean stream uses a higher threshold so ordinary content is never suppressed.
  // Updated at each stream boundary from the current stream's recovery flag.
  let corruptionThreshold = recoveredStreamFlags[0] ? 1 : 5;

  /** @type {boolean[]} Nesting of BDC/BMC marked-content blocks; entry = whether hidden by OC */
  const mcStack = [];
  let ocHidden = false;

  /**
   * Emit Type3 glyph ops for a literal string.
   * @param {string} str
   */
  function showType3Literal(str) {
    if (!currentFont || !currentFont.type3) return;
    const { encoding, charProcObjNums, fontMatrix } = currentFont.type3;
    for (let i = 0; i < str.length; i++) {
      const charCode = str.charCodeAt(i);
      const glyphName = encoding[charCode];
      const charProcObjNum = glyphName ? charProcObjNums[glyphName] : undefined;
      const rawWidth = currentFont.widths.get(charCode) ?? currentFont.defaultWidth;
      const glyphWidth = rawWidth / 1000 * fontSize;

      if (charProcObjNum !== undefined && textRenderMode !== 3) {
        // Compute text rendering matrix: Trm = [fontSize, 0, 0, fontSize, 0, 0] * Tm * CTM
        const trm = matMul([fontSize * tz / 100, 0, 0, fontSize, 0, trise], matMul(tm, ctm));
        const transform = matMul(fontMatrix, trm);
        const type3XObjects = currentFont.type3?.xobjectResources;
        /** @type {Type3GlyphOp} */
        const type3Op = {
          type: 'type3glyph', charProcObjNum, transform, fillColor, fillAlpha, type3XObjects,
        };
        type3Op.advEm = rawWidth / 1000;
        if (!fillColorExplicit) type3Op.fillColorInherited = true;
        if (!fillAlphaExplicit) type3Op.fillAlphaInherited = true;
        ops.push(type3Op);
      }

      const advance = (glyphWidth + tc + (charCode === 0x20 ? tw : 0)) * tz / 100;
      tm[4] += advance * tm[0];
      tm[5] += advance * tm[1];
    }
  }

  /**
   * Compute the text rendering matrix at a glyph's horizontal origin.
   * @param {?{ vx: number, vy: number }} vert - Vertical origin offset in em, or null in horizontal writing.
   */
  function glyphMatrix(vert) {
    const trm = matMul([fontSize * tz / 100, 0, 0, fontSize, 0, trise], matMul(tm, ctm));
    return vert ? matMul([1, 0, 0, 1, -vert.vx, -vert.vy], trm) : trm;
  }

  /**
   * Advance the text position past a glyph in vertical writing mode.
   * @param {{ w1: number }} vert
   * @param {boolean} isWordSpace
   */
  function advanceVertical(vert, isWordSpace) {
    const ty = vert.w1 * fontSize + tc + (isWordSpace ? tw : 0);
    tm[4] += ty * tm[2];
    tm[5] += ty * tm[3];
  }

  /**
   * Advance text position for standard fonts (with optional CSS text rendering).
   * @param {string} str
   */
  function advanceLiteral(str) {
    if (!currentFont) return;
    const registeredName = registeredFontNames && registeredFontNames.get(currentFontTag);
    // See the long comment in advanceHex for why codespace ranges matter here:
    // a non-embedded Type0 CID font with a mixed 1-byte/2-byte predefined CMap
    // (e.g. /83pv-RKSJ-H) must decode 1-byte ASCII codes as 1 byte, not 2.
    const csRanges = currentFont.codespaceRanges;
    for (const { charCode, numBytes } of decodeTextCodes(str, csRanges, currentFont.isCIDFont ? 2 : 1)) {
      const cid = currentFont.charCodeToCID?.get(charCode) ?? charCode;
      const rawWidth = currentFont.widths.get(cid) ?? currentFont.defaultWidth;
      const glyphWidth = rawWidth / 1000 * fontSize;
      const vert = currentFont.verticalMode ? verticalGlyphMetrics(currentFont, cid) : null;
      const unicode = currentFont.toUnicode.get(charCode)
        || String.fromCharCode(charCode);
      const drawText = currentFont.encodingUnicode?.get(charCode) || unicode;
      if (registeredName && textRenderMode !== 3 && drawText && drawText.trim().length > 0) {
        const trm = glyphMatrix(vert);
        const sc = applySmallCaps(drawText, trm, !!currentFont.smallCaps);
        /** @type {Type0TextOp} */
        const textOp = {
          type: 'type0text',
          text: sc.text,
          fontSize,
          fontFamily: registeredName,
          bold: currentFont.bold,
          italic: currentFont.italic,
          x: trm[4],
          y: trm[5],
          a: trm[0],
          b: trm[1],
          c: trm[2],
          d: trm[3],
          fillColor,
          fillAlpha,
          textRenderMode,
          strokeColor,
          strokeAlpha,
          lineWidth: lineWidth * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])),
          advEm: rawWidth / 1000,
          vertical: !!currentFont.verticalMode,
          pdfGlyphWidth: undefined,
          fillColorInherited: !fillColorExplicit,
          fillAlphaInherited: !fillAlphaExplicit,
          strokeColorInherited: !strokeColorExplicit,
          strokeAlphaInherited: !strokeAlphaExplicit,
          clips: null,
          patternShading: null,
          tilingPattern: null,
          smask: null,
          outerSmask: null,
          blendMode: null,
          overprint: false,
          groupId: undefined,
        };
        ops.push(textOp);
      }
      const isWordSpace = numBytes === 1 && charCode === 0x20;
      if (vert) {
        advanceVertical(vert, isWordSpace);
      } else {
        const advance = (glyphWidth + tc + (isWordSpace ? tw : 0)) * tz / 100;
        tm[4] += advance * tm[0];
        tm[5] += advance * tm[1];
      }
    }
  }

  // Track last drawn hex string to detect duplicate rendering across font switches.
  // PDFs may interleave embedded and non-embedded sibling CID fonts where both render
  // the same hex string — the embedded font draws the glyphs, the non-embedded font
  // provides advance widths. Without dedup, characters appear doubled.
  let lastDrawnHex = '';
  let lastDrawnFontTag = '';

  /**
   * Advance text position for standard font hex strings (with optional CSS text rendering).
   * @param {string} hex
   */
  function advanceHex(hex) {
    if (!currentFont) return;
    const registeredName = registeredFontNames && registeredFontNames.get(currentFontTag);
    const usePUA = cidPUATags.has(currentFontTag);
    // Some Type0 CID fonts reach this function because their descendant CIDFont
    // has no embedded FontFile (fontObj.type0 is null), so showString routes
    // them here instead of to showType0Hex. Such fonts may carry codespaceRanges
    // from a predefined CMap like /83pv-RKSJ-H that mixes 1-byte ASCII with
    // 2-byte Shift-JIS codes; without honoring those ranges, ASCII hex like
    // <4E6F7420> ("Not ") gets decoded as two 2-byte CIDs (0x4E6F, 0x7420) and
    // fed to String.fromCharCode, producing CJK codepoints (乯, 琠) instead of Latin letters.
    const csRanges = currentFont.codespaceRanges;
    // Dedup: if the exact same hex string was just drawn by a different font (sibling),
    // skip drawing entirely — just advance the text position.
    const isDup = hex === lastDrawnHex && lastDrawnFontTag !== currentFontTag && lastDrawnHex.length > 0;
    for (const { charCode, numBytes } of decodeTextCodes(hexToLatin1(hex), csRanges, currentFont.isCIDFont ? 2 : 1)) {
      const cid = currentFont.charCodeToCID?.get(charCode) ?? charCode;
      const rawWidth = currentFont.widths.get(cid) ?? currentFont.defaultWidth;
      const glyphWidth = rawWidth / 1000 * fontSize;
      const vert = currentFont.verticalMode ? verticalGlyphMetrics(currentFont, cid) : null;
      if (!isDup) {
        const tuStr = currentFont.toUnicode.get(charCode);
        const encStr = currentFont.encodingUnicode?.get(charCode);
        // Draw nothing rather than fabricating String.fromCharCode(charCode) for a glyph we cannot render.
        // usePUA false with an embedded CID fontFile and no ToUnicode means the rebuild failed, so the code is a glyph index, not Unicode.
        const embeddedGlyphUnavailable = !usePUA && !tuStr && !encStr && !!currentFont.type0?.fontFile && !(currentFont.toUnicode?.size);
        const collided = cidCollisionMap.get(currentFontTag)?.has(charCode);
        const drawText = usePUA
          ? String.fromCodePoint(cidCodepoint(collided ? undefined : tuStr, charCode, currentFont.widths.get(charCode)).codepoint)
          : (embeddedGlyphUnavailable ? '' : (encStr || tuStr || String.fromCharCode(charCode)));
        if (registeredName && textRenderMode !== 3 && drawText && drawText.trim().length > 0) {
          const trm = glyphMatrix(vert);
          const sc = applySmallCaps(drawText, trm, !!currentFont.smallCaps);
          /** @type {Type0TextOp} */
          const textOp = {
            type: 'type0text',
            text: sc.text,
            fontSize,
            fontFamily: registeredName,
            bold: currentFont.bold,
            italic: currentFont.italic,
            x: trm[4],
            y: trm[5],
            a: trm[0],
            b: trm[1],
            c: trm[2],
            d: trm[3],
            fillColor,
            fillAlpha,
            textRenderMode,
            strokeColor,
            strokeAlpha,
            lineWidth: lineWidth * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])),
            advEm: rawWidth / 1000,
            vertical: !!currentFont.verticalMode,
            pdfGlyphWidth: undefined,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            patternShading: null,
            tilingPattern: null,
            smask: null,
            outerSmask: null,
            blendMode: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(textOp);
        }
      }
      const isWordSpace = numBytes === 1 && charCode === 0x20;
      if (vert) {
        advanceVertical(vert, isWordSpace);
      } else {
        const advance = (glyphWidth + tc + (isWordSpace ? tw : 0)) * tz / 100;
        tm[4] += advance * tm[0];
        tm[5] += advance * tm[1];
      }
    }
    lastDrawnHex = hex;
    lastDrawnFontTag = currentFontTag;
  }

  /**
   * Emit Type0 text ops for a hex string by decoding it to bytes and running the shared literal path.
   * @param {string} hex
   */
  function showType0Hex(hex) {
    if (!currentFont || !currentFont.type0) return;
    const registeredName = registeredFontNames && registeredFontNames.get(currentFontTag);
    if (!registeredName) return;
    showType0Literal(hexToLatin1(hex));
    lastDrawnHex = hex;
    lastDrawnFontTag = currentFontTag;
  }

  /**
   * Check whether the current embedded font face has a glyph for every code point in `text`.
   * Returns false when the font uses a substitute face.
   * Used on zero-advance glyphs so unmapped code points do not fall back to a system font, Noto, or a Firefox hex box.
   * @param {string} text
   */
  function faceKeys(text) {
    const set = currentFont.drawnKeys;
    if (!set) return false;
    for (let k = 0; k < text.length; k++) {
      const cp = /** @type {number} */ (text.codePointAt(k));
      if (cp > 0xFFFF) k++;
      if (!set.has(cp)) return false;
    }
    return true;
  }

  /**
   * Emit Type0 text ops for a literal string (single-byte encoding).
   * @param {string} str
   */
  function showType0Literal(str) {
    if (!currentFont || !currentFont.type0) return;
    const registeredName = registeredFontNames && registeredFontNames.get(currentFontTag);
    if (!registeredName) return;
    const usePUA = cidPUATags.has(currentFontTag);
    const cmapLookup = currentFont.charCodeToCID;
    const csRanges = currentFont.codespaceRanges;
    // Type0/CID fonts typically use 2-byte encoding, but some CMaps define
    // mixed-width codespace ranges (e.g. 1-byte for space, 2-byte for CIDs).
    for (const { charCode, numBytes } of decodeTextCodes(str, csRanges, 2)) {
      const cid = cmapLookup ? (cmapLookup.get(charCode) ?? charCode) : charCode;
      const rawWidth = currentFont.widths.get(cid) ?? currentFont.defaultWidth;
      const glyphWidth = rawWidth / 1000 * fontSize;
      const vert = currentFont.verticalMode ? verticalGlyphMetrics(currentFont, cid) : null;
      // allGlyphsEmpty: a metrics-only embedded CID subset advances but paints nothing.
      if (textRenderMode !== 3 && !currentFont.allGlyphsEmpty) {
        const trm = glyphMatrix(vert);
        // Use cidCodepoint() to select real Unicode or PUA — must match the font builder.
        // ToUnicode CMap maps charCodes (not CIDs) to Unicode, so use charCode for lookup.
        const collided = cidCollisionMap.get(currentFontTag)?.has(cid);
        const tuStr = currentFont.toUnicode?.get(charCode);
        // For a glyph from an embedded CID font we could not rebuild, draw nothing (advance only),
        // rather than fabricating String.fromCharCode(charCode), as the empty embedded glyph would.
        // A successful no-ToUnicode embedded rebuild keys its glyphs in the PUA and sets usePUA,
        // so reaching here with usePUA false (an embedded fontFile, no ToUnicode) means the code is a glyph index into a font we cannot render, not Unicode.
        // Exception: a predefined Unicode CMap (UCS2/UTF16) makes the charCode the Unicode codepoint itself,
        // so String.fromCharCode is correct even for such an embedded font (whose glyphs we can't rebuild without the bundled charCode->CID table).
        const embeddedGlyphUnavailable = !usePUA && !tuStr
          && !!currentFont.type0?.fontFile && !(currentFont.toUnicode?.size)
          && !currentFont.type0?.unicodeCMap;
        // CID 0 is the .notdef glyph, whose ToUnicode (if any) is meaningless filler: a producer may map code 0 to a real letter,
        // so it must never pick the drawn glyph. Address the embedded notdef by its PUA codepoint, where the rebuild keyed its outline,
        // so the font's own notdef is drawn rather than a fabricated character.
        const unicode = cid === 0
          ? String.fromCodePoint(cidCodepoint(undefined, cid, currentFont.widths.get(cid)).codepoint)
          : (usePUA
            ? String.fromCodePoint(cidCodepoint(collided ? undefined : tuStr, cid, currentFont.widths.get(cid)).codepoint)
            : (embeddedGlyphUnavailable ? '' : (tuStr || String.fromCharCode(charCode))));
        if (unicode && unicode.trim().length > 0) {
          const isNonEmbedded = !!(currentFont.type0 && !currentFont.type0.fontFile);
          const sc = applySmallCaps(unicode, trm, isNonEmbedded && !!currentFont.smallCaps);
          /** @type {Type0TextOp} */
          const opObj = {
            type: 'type0text',
            text: sc.text,
            fontSize,
            fontFamily: registeredName,
            bold: currentFont.bold,
            italic: currentFont.italic,
            x: trm[4],
            y: trm[5],
            a: trm[0],
            b: trm[1],
            c: trm[2],
            d: trm[3],
            fillColor,
            fillAlpha,
            textRenderMode,
            strokeColor,
            strokeAlpha,
            lineWidth: lineWidth * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])),
            advEm: rawWidth / 1000,
            vertical: !!currentFont.verticalMode,
            pdfGlyphWidth: isNonEmbedded && !sc.applied && !currentFont.widthsUnreliable ? rawWidth : undefined,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            patternShading: null,
            tilingPattern: null,
            smask: null,
            outerSmask: null,
            blendMode: null,
            overprint: false,
            groupId: undefined,
          };
          if (rawWidth !== 0 || isNonEmbedded || faceKeys(sc.text)) ops.push(opObj);
        }
      }
      const isWordSpace = numBytes === 1 && charCode === 0x20;
      if (vert) {
        advanceVertical(vert, isWordSpace);
      } else {
        const advance = (glyphWidth + tc + (isWordSpace ? tw : 0)) * tz / 100;
        tm[4] += advance * tm[0];
        tm[5] += advance * tm[1];
      }
    }
  }

  /**
   * Emit text ops for a Type1/TrueType literal string (single-byte encoding).
   * @param {string} str
   */
  function showType1Literal(str) {
    if (!currentFont || !currentFont.type1) return;
    const registeredName = registeredFontNames && registeredFontNames.get(currentFontTag);
    if (!registeredName) return;
    const isSymbol = symbolFontTags.has(currentFontTag);
    const isRawCharCode = rawCharCodeTags.has(currentFontTag);
    const hasPUA = cidPUATags.has(currentFontTag);
    const isNonEmbedded = !currentFont.type1.fontFile;
    const hasDifferences = !!(currentFont.differences && Object.keys(currentFont.differences).length > 0);
    // For rawCharCode fonts: the set of codepoints that some byte's ToUnicode resolves to.
    let rawCharToUniTargets = null;
    if (isRawCharCode) {
      rawCharToUniTargets = new Set();
      for (const [, u] of currentFont.toUnicode) {
        if (u && [...u].length === 1) rawCharToUniTargets.add(u.codePointAt(0));
      }
    }
    for (let i = 0; i < str.length; i++) {
      const charCode = str.charCodeAt(i);
      const rawWidth = currentFont.widths.get(charCode) ?? currentFont.defaultWidth;
      const glyphWidth = rawWidth / 1000 * fontSize;
      const unicode = currentFont.toUnicode.get(charCode) || str[i];
      // A glyph's ToUnicode can be whitespace even when the glyph is visible (e.g. a leader-dot period whose ToUnicode is a space).
      // Gate rendering on drawDefault, which prefers the encoding glyph, so it is not skipped.
      const drawDefault = currentFont.encodingUnicode?.get(charCode) || unicode;
      // When the font has PUA cmap entries, reroute a charCode through its PUA codepoint
      // (0xE000 + charCode, always non-whitespace) so it bypasses the trim() skip below.
      // Applies when the charCode is overridden by /Differences (which may name a non-AGL glyph like "boxcheckbld" that exists only in the CFF font's PUA cmap),
      // or, in a font with no /Differences (relying on the CFF built-in encoding, e.g. TeX CMSY10), when the charCode is a control char or has no AGL/encoding mapping.
      const inDifferences = !!(currentFont.differences && currentFont.differences[charCode] !== undefined);
      // Some subsetters store a visible outline under a glyph name that resolves to
      // whitespace (e.g. a letter named "space"). fillText() silently skips whitespace,
      // so route such codes through their PUA codepoint instead.
      const encWhitespace = charCode >= 0x20 && (currentFont.encodingUnicode?.get(charCode) ?? 'x').trim() === '';
      const usesPUA = hasPUA && charCode > 0 && (
        (hasDifferences && inDifferences)
        || (!hasDifferences && (charCode < 0x20 || !currentFont.encodingUnicode?.has(charCode)))
        || encWhitespace
        // charCode has a /Widths entry but no ToUnicode and no encoding mapping: route through PUA so buildFontFromCFF resolves it via the embedded font's built-in CFF Encoding.
        // Otherwise control bytes trim to empty and bytes >= 0x20 fall back to the literal byte as Unicode, which is the wrong glyph when the CFF encoding diverges from byte-as-Unicode.
        || (currentFont.widths.has(charCode)
          && !currentFont.toUnicode.has(charCode)
          && !currentFont.encodingUnicode?.has(charCode))
      );
      // Skip Adobe PDFMaker's ZWAdobeF font, which encodes hidden Word bookmark and footnote IDs as tiny 0.06 em dots.
      if (!currentFont.allGlyphsEmpty && textRenderMode !== 3 && currentFont.baseName !== 'ZWAdobeF' && (isSymbol || usesPUA || (drawDefault && drawDefault.trim().length > 0))) {
        const baseTrm = matMul([fontSize * tz / 100, 0, 0, fontSize, 0, trise], matMul(tm, ctm));
        // Apply non-standard FontMatrix (shear/flip) from embedded Type1 font program
        const fm = currentFont.type1.fontMatrix;
        const trm = fm ? matMul(fm, baseTrm) : baseTrm;
        // Pick the codepoint to draw, by branch:
        // a Symbol-encoded font draws from the 0xF000 PUA block, a PUA-reroute font (usesPUA) from the 0xE000 PUA block,
        // a Mac-cmap font (isRawCharCode) through its toUnicode/PUA logic below, and any other font from drawDefault (rerouted to PUA when the glyph would not render bare).
        let drawText;
        if (isSymbol) {
          drawText = String.fromCharCode(0xF000 + charCode);
        } else if (usesPUA) {
          drawText = String.fromCharCode(0xE000 + charCode);
        } else if (isRawCharCode) {
          // isRawCharCode (Mac-cmap) fonts draw a string that the font's cmap resolves to glyphs by byte value.
          // Route the charCode through PUA (0xE000 + charCode) when its toUnicode is multi-codepoint or its first codepoint is a combining/Indic mark, default-ignorable, or complex-shaping script,
          // since drawn bare these collide or mis-render in the canvas text shaper of both backends.
          // Otherwise draw the toUnicode codepoint directly, falling back to the raw charCode when there is no toUnicode,
          // or to PUA when that raw value is another byte's toUnicode target and would otherwise collide.
          // Must match convertFontToOTF's rawCharCode path.
          {
            const uniStr = currentFont.toUnicode.get(charCode);
            const firstCp = uniStr ? uniStr.codePointAt(0) : 0;
            const needsPUA = uniStr && ([...uniStr].length > 1 || isCombiningOrIndicMark(firstCp) || isDefaultIgnorable(firstCp) || isComplexShapingScript(firstCp));
            if (needsPUA) {
              drawText = String.fromCharCode(0xE000 + charCode);
            } else if (uniStr) {
              drawText = String.fromCodePoint(firstCp);
            } else {
              drawText = String.fromCharCode(rawCharToUniTargets.has(charCode) ? 0xE000 + charCode : charCode);
            }
          }
        } else {
          // A positive-width glyph whose drawn codepoint would not render correctly drawn bare
          // (a combining mark, default-ignorable, or complex-shaping script) must be rerouted through a PUA codepoint.
          const ddCp = drawDefault && [...drawDefault].length === 1 ? drawDefault.codePointAt(0) : undefined;
          drawText = (ddCp !== undefined && drawnGlyphNeedsPUA(ddCp, rawWidth))
            ? String.fromCharCode(0xE000 + charCode)
            : drawDefault;
        }
        const sc = applySmallCaps(drawText, trm, isNonEmbedded && !!currentFont.smallCaps);
        /** @type {Type0TextOp} */
        const opObj = {
          type: 'type0text',
          text: sc.text,
          fontSize,
          fontFamily: registeredName,
          bold: currentFont.bold,
          italic: currentFont.italic,
          x: trm[4],
          y: trm[5],
          a: trm[0],
          b: trm[1],
          c: trm[2],
          d: trm[3],
          fillColor,
          fillAlpha,
          textRenderMode,
          strokeColor,
          strokeAlpha,
          lineWidth: lineWidth * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])),
          advEm: rawWidth / 1000,
          vertical: !!currentFont.verticalMode,
          pdfGlyphWidth: isNonEmbedded && !sc.applied && !currentFont.widthsUnreliable ? rawWidth : undefined,
          fillColorInherited: !fillColorExplicit,
          fillAlphaInherited: !fillAlphaExplicit,
          strokeColorInherited: !strokeColorExplicit,
          strokeAlphaInherited: !strokeAlphaExplicit,
          clips: null,
          patternShading: null,
          tilingPattern: null,
          smask: null,
          outerSmask: null,
          blendMode: null,
          overprint: false,
          groupId: undefined,
        };
        if (rawWidth !== 0 || isNonEmbedded || faceKeys(sc.text)) ops.push(opObj);
      }
      const advance = (glyphWidth + tc + (charCode === 0x20 ? tw : 0)) * tz / 100;
      tm[4] += advance * tm[0];
      tm[5] += advance * tm[1];
    }
  }

  /**
   * Show a string token — dispatches to Type3, Type0, Type1, or advance-only.
   * @param {{ type: string, value: string }} strTok
   */
  function showString(strTok) {
    if (!currentFont) return;
    const isType3 = !!currentFont.type3;
    const isType0 = !!currentFont.type0;
    const isType1 = !!currentFont.type1;
    if (strTok.type === 'hexstring') {
      if (isType3) showType3Literal(hexToLatin1(strTok.value));
      else if (isType0) showType0Hex(strTok.value);
      else if (isType1) showType1Literal(hexToLatin1(strTok.value));
      else advanceHex(strTok.value);
    } else if (strTok.type === 'string') {
      if (isType3) showType3Literal(strTok.value);
      else if (isType0) showType0Literal(strTok.value);
      else if (isType1) showType1Literal(strTok.value);
      else advanceLiteral(strTok.value);
    }
  }

  // The operator switch is split into one closure per operator group, so each tiers on its own and stays compiled across calls while the token loop stays short.
  /**
   * Execute a graphics-state operator.
   * @param {string} op
   */
  function graphicsStateOperators(op) {
    switch (op) {
      // Graphics state
      case 'q':
        gsStack.push({
          ctm: ctm.slice(),
          fillColor,
          fillColorExplicit,
          fillPatternShading,
          fillTilingPattern,
          strokeColor,
          strokeColorExplicit,
          strokePatternShading,
          strokeTilingPattern,
          fillColorSpaceType,
          strokeColorSpaceType,
          fillTintSamples,
          fillTintNComponents,
          strokeTintSamples,
          strokeTintNComponents,
          fillDeviceNGrid,
          strokeDeviceNGrid,
          fillIndexedInfo,
          strokeIndexedInfo,
          fillLabWhitePoint,
          strokeLabWhitePoint,
          fillAlpha,
          strokeAlpha,
          fillAlphaExplicit,
          strokeAlphaExplicit,
          lineWidth,
          lineCap,
          lineJoin,
          miterLimit,
          dashArray: dashArray.length > 0 ? dashArray.slice() : [],
          dashPhase,
          tc,
          tw,
          tl,
          tz,
          trise,
          textRenderMode,
          fontSize,
          currentFont,
          currentFontTag,
          clipStack: clipStack.length > 0 ? clipStack.map((c) => {
            /** @type {ClipEntry} */
            const entry = {
              path: c.path ? c.path.slice() : null, ctm: c.ctm.slice(), evenOdd: c.evenOdd, textClip: c.textClip, fromFormObjNum: undefined,
            };
            return entry;
          }) : [],
          currentSmask,
          overprint,
          blendMode,
          pendingClip,
          pendingClipEvenOdd,
        });
        operandStack.length = 0;
        break;
      case 'Q':
        if (gsStack.length > 0) {
          const saved = gsStack.pop();
          ctm = saved.ctm;
          fillColor = saved.fillColor;
          fillColorExplicit = saved.fillColorExplicit;
          fillPatternShading = saved.fillPatternShading;
          fillTilingPattern = saved.fillTilingPattern;
          strokeColor = saved.strokeColor;
          strokeColorExplicit = saved.strokeColorExplicit;
          strokePatternShading = saved.strokePatternShading;
          strokeTilingPattern = saved.strokeTilingPattern;
          fillColorSpaceType = saved.fillColorSpaceType;
          strokeColorSpaceType = saved.strokeColorSpaceType;
          fillTintSamples = saved.fillTintSamples;
          fillTintNComponents = saved.fillTintNComponents;
          strokeTintSamples = saved.strokeTintSamples;
          strokeTintNComponents = saved.strokeTintNComponents;
          fillDeviceNGrid = saved.fillDeviceNGrid;
          strokeDeviceNGrid = saved.strokeDeviceNGrid;
          fillIndexedInfo = saved.fillIndexedInfo;
          strokeIndexedInfo = saved.strokeIndexedInfo;
          fillLabWhitePoint = saved.fillLabWhitePoint;
          strokeLabWhitePoint = saved.strokeLabWhitePoint;
          fillAlpha = saved.fillAlpha;
          strokeAlpha = saved.strokeAlpha;
          fillAlphaExplicit = saved.fillAlphaExplicit;
          strokeAlphaExplicit = saved.strokeAlphaExplicit;
          overprint = saved.overprint;
          blendMode = saved.blendMode;
          lineWidth = saved.lineWidth;
          lineCap = saved.lineCap;
          lineJoin = saved.lineJoin;
          miterLimit = saved.miterLimit;
          dashArray = saved.dashArray;
          dashPhase = saved.dashPhase;
          tc = saved.tc;
          tw = saved.tw;
          tl = saved.tl;
          tz = saved.tz;
          trise = saved.trise;
          textRenderMode = saved.textRenderMode;
          fontSize = saved.fontSize;
          currentFont = saved.currentFont;
          currentFontTag = saved.currentFontTag;
          clipStack = saved.clipStack;
          currentSmask = saved.currentSmask;
          pendingClip = saved.pendingClip;
          pendingClipEvenOdd = saved.pendingClipEvenOdd;
        }
        operandStack.length = 0;
        break;
      case 'cm':
        if (operandStack.length >= 6) {
          const m = operandStack.slice(operandStack.length - 6).map((t) => t.value);
          ctm = matMul(m, ctm);
        }
        operandStack.length = 0;
        break;
      case 'gs':
        if (operandStack.length >= 1 && extGStates) {
          const gsName = String(operandStack[operandStack.length - 1].value).replace(/^\//, '');
          const gs = extGStates.get(gsName);
          if (gs) {
            if (gs.fillAlpha !== undefined) { fillAlpha = gs.fillAlpha; fillAlphaExplicit = true; }
            if (gs.strokeAlpha !== undefined) { strokeAlpha = gs.strokeAlpha; strokeAlphaExplicit = true; }
            if (gs.overprint !== undefined) overprint = gs.overprint;
            if (gs.blendMode !== undefined) blendMode = gs.blendMode;
            if (gs.lineWidth !== undefined) lineWidth = gs.lineWidth;
            if (gs.lineCap !== undefined) lineCap = gs.lineCap;
            if (gs.lineJoin !== undefined) lineJoin = gs.lineJoin;
            if (gs.miterLimit !== undefined) miterLimit = gs.miterLimit;
            if (gs.dashArray !== undefined) { dashArray = gs.dashArray; dashPhase = gs.dashPhase ?? 0; }
            if (gs.smask !== undefined) {
              // PDF spec §11.6.5.1: SMask transparency group is positioned by the
              // parent CTM at the time the soft mask was set, NOT the form's local
              // matrix alone.  Capture the current CTM so renderSMaskToCanvas can
              // apply it as a base transform.
              currentSmask = gs.smask
                ? { ...gs.smask, parentCtm: ctm.slice() }
                : gs.smask;
            }
          }
        }
        operandStack.length = 0;
        break;
      default:
        break;
    }
  }

  /**
   * Execute an XObject or shading paint operator.
   * @param {string} op
   */
  function objectOperators(op) {
    switch (op) {
      // XObject
      case 'Do':
        if (operandStack.length >= 1) {
          const name = operandStack[operandStack.length - 1].value;
          /** @type {ImageDrawOp} */
          const doOp = {
            type: 'image',
            name,
            ctm: ctm.slice(),
            fillAlpha,
            strokeAlpha,
            fillColor,
            strokeColor,
            tilingPattern: fillTilingPattern || null,
            patternShading: fillPatternShading || null,
            overprint,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            clips: null,
            smask: currentSmask || null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            // Form XObject inherits the caller's text state at Do time.
            textState: {
              tc, tw, tl, tz, trise,
            },
            outerSmask: null,
            groupId: undefined,
          };
          if (clipStack.length > 0) {
            doOp.clips = clipStack.map((c) => {
              /** @type {ClipEntry} */
              const entry = {
                path: c.path ? c.path.slice() : null, ctm: c.ctm.slice(), evenOdd: c.evenOdd, textClip: c.textClip, fromFormObjNum: undefined,
              };
              return entry;
            });
          }
          ops.push(doOp);
        }
        operandStack.length = 0;
        break;

      // Shading fill
      case 'sh':
        if (operandStack.length >= 1) {
          const shName = operandStack[operandStack.length - 1].value;
          const shading = shadings.get(shName);
          if (shading) {
            /** @type {ShadingDrawOp} */
            const shOp = {
              type: 'shading',
              shading,
              ctm: ctm.slice(),
              fillAlpha,
              clips: null,
              smask: currentSmask || null,
              blendMode: blendMode !== 'Normal' ? blendMode : null,
              outerSmask: null,
              overprint: false,
              groupId: undefined,
            };
            if (clipStack.length > 0) {
              shOp.clips = clipStack.map((c) => {
                /** @type {ClipEntry} */
                const entry = {
                  path: c.path ? c.path.slice() : null, ctm: c.ctm.slice(), evenOdd: c.evenOdd, textClip: c.textClip, fromFormObjNum: undefined,
                };
                return entry;
              });
            }
            ops.push(shOp);
          }
        }
        operandStack.length = 0;
        break;
      default:
        break;
    }
  }

  /**
   * Execute a text-object, text-state, or text-positioning operator.
   * @param {string} op
   */
  function textStateOperators(op) {
    switch (op) {
      // Text object
      case 'BT':
        skipCorruptedPath = false;
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
        textClipChars = [];
        operandStack.length = 0;
        break;
      case 'ET':
        // Text rendering modes 4-7 accumulate text into the clipping path.
        // At ET, push the accumulated text shapes as a text clip entry.
        if (textClipChars.length > 0) {
          clipStack.push({
            path: null, ctm: IDENTITY_TRANSFORM.slice(), evenOdd: false, textClip: textClipChars.slice(), fromFormObjNum: undefined,
          });
          textClipChars = [];
        }
        operandStack.length = 0;
        break;

      // Text state
      case 'Tf': {
        const size = operandStack.length >= 2 ? operandStack[operandStack.length - 1] : null;
        const name = operandStack.length >= 2 ? operandStack[operandStack.length - 2] : null;
        if (name && name.type === 'name' && size && size.type === 'number') {
          const fontTag = decodePdfName(name.value);
          currentFont = fonts.get(fontTag) || null;
          currentFontTag = fontTag;
          fontSize = size.value;
          if (!currentFont && !warnedMissingFontTags.has(fontTag)) {
            warnedMissingFontTags.add(fontTag);
            // No font object resolved -> the run's text is dropped (no encoding, widths, or family to render it).
            // Surface it so this failure mode is diagnosable instead of silently invisible.
            console.warn(`[parseDrawOps] Tf references font "${fontTag}" not found in resources; its text will not render`);
          }
        }
        operandStack.length = 0;
        break;
      }
      case 'Tc':
        if (operandStack.length >= 1) tc = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'Tw':
        if (operandStack.length >= 1) tw = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'Tz':
        if (operandStack.length >= 1) tz = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'Tr':
        if (operandStack.length >= 1) textRenderMode = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'Ts':
        if (operandStack.length >= 1) trise = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'TL':
        if (operandStack.length >= 1) tl = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'Tm':
        if (operandStack.length >= 6) {
          tm = operandStack.slice(operandStack.length - 6).map((t) => t.value);
          tlm = tm.slice();
        }
        operandStack.length = 0;
        break;
      case 'Td': {
        if (operandStack.length >= 2) {
          const tx = operandStack[operandStack.length - 2].value;
          const ty = operandStack[operandStack.length - 1].value;
          tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
            tx * tlm[0] + ty * tlm[2] + tlm[4],
            tx * tlm[1] + ty * tlm[3] + tlm[5]];
          tm = tlm.slice();
        }
        operandStack.length = 0;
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
        operandStack.length = 0;
        break;
      }
      case 'T*': {
        const tx = 0;
        const ty = -tl;
        tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
          tx * tlm[0] + ty * tlm[2] + tlm[4],
          tx * tlm[1] + ty * tlm[3] + tlm[5]];
        tm = tlm.slice();
        operandStack.length = 0;
        break;
      }
      default:
        break;
    }
  }

  /**
   * Execute a text-showing operator.
   * @param {string} op
   */
  function showTextOperators(op) {
    switch (op) {
      // Show string operators
      case 'Tj':
        if (operandStack.length >= 1 && currentFont) {
          showString(operandStack[operandStack.length - 1]);
        }
        operandStack.length = 0;
        break;
      case 'TJ': {
        if (operandStack.length >= 1 && currentFont) {
          const arrTok = operandStack[operandStack.length - 1];
          if (arrTok.type === 'array') {
            for (const elem of arrTok.value) {
              if (elem.type === 'hexstring' || elem.type === 'string') {
                showString(elem);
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
        }
        operandStack.length = 0;
        break;
      }
      case "'": {
        const txP = 0;
        const tyP = -tl;
        tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
          txP * tlm[0] + tyP * tlm[2] + tlm[4],
          txP * tlm[1] + tyP * tlm[3] + tlm[5]];
        tm = tlm.slice();
        if (operandStack.length >= 1 && currentFont) {
          showString(operandStack[operandStack.length - 1]);
        }
        operandStack.length = 0;
        break;
      }
      case '"': {
        if (operandStack.length >= 3) {
          tw = operandStack[operandStack.length - 3].value;
          tc = operandStack[operandStack.length - 2].value;
        }
        const txQ = 0;
        const tyQ = -tl;
        tlm = [tlm[0], tlm[1], tlm[2], tlm[3],
          txQ * tlm[0] + tyQ * tlm[2] + tlm[4],
          txQ * tlm[1] + tyQ * tlm[3] + tlm[5]];
        tm = tlm.slice();
        if (operandStack.length >= 1 && currentFont) {
          showString(operandStack[operandStack.length - 1]);
        }
        operandStack.length = 0;
        break;
      }
      default:
        break;
    }
  }

  /**
   * Execute a color or color-space operator.
   * @param {string} op
   */
  function colorOperators(op) {
    switch (op) {
      // ── Fill color operators ──────────────────────────────────────
      case 'g':
        fillPatternShading = null;
        fillTilingPattern = null;
        fillColorExplicit = true;
        fillColorSpaceType = 'DeviceGray';
        fillTintSamples = null;
        fillTintNComponents = 1;
        fillDeviceNGrid = null;
        fillIndexedInfo = null;
        if (operandStack.length !== 1) pathAnomalyCount++;
        if (operandStack.length >= 1) {
          const gv = Math.round(operandStack[operandStack.length - 1].value * 255);
          fillColor = `rgb(${gv},${gv},${gv})`;
        }
        operandStack.length = 0;
        break;
      case 'rg':
        fillPatternShading = null;
        fillTilingPattern = null;
        fillColorExplicit = true;
        fillColorSpaceType = 'DeviceRGB';
        fillTintSamples = null;
        fillTintNComponents = 3;
        fillDeviceNGrid = null;
        fillIndexedInfo = null;
        if (operandStack.length !== 3) pathAnomalyCount++;
        if (operandStack.length >= 3) {
          const r = Math.round(operandStack[operandStack.length - 3].value * 255);
          const gv = Math.round(operandStack[operandStack.length - 2].value * 255);
          const b = Math.round(operandStack[operandStack.length - 1].value * 255);
          fillColor = `rgb(${r},${gv},${b})`;
        }
        operandStack.length = 0;
        break;
      case 'k':
        fillPatternShading = null;
        fillTilingPattern = null;
        fillColorExplicit = true;
        fillColorSpaceType = 'DeviceCMYK';
        fillTintSamples = null;
        fillTintNComponents = 4;
        fillDeviceNGrid = null;
        fillIndexedInfo = null;
        if (operandStack.length !== 4) pathAnomalyCount++;
        if (operandStack.length >= 4) {
          const ck = operandStack[operandStack.length - 4].value;
          const mk = operandStack[operandStack.length - 3].value;
          const yk = operandStack[operandStack.length - 2].value;
          const kk = operandStack[operandStack.length - 1].value;
          // Skip obviously corrupt CMYK values (valid range is [0,1])
          if (ck >= -0.1 && ck <= 1.1 && mk >= -0.1 && mk <= 1.1
              && yk >= -0.1 && yk <= 1.1 && kk >= -0.1 && kk <= 1.1) {
            const [rk, gk, bk] = cmykToRgb(ck, mk, yk, kk);
            fillColor = `rgb(${rk},${gk},${bk})`;
          }
        }
        operandStack.length = 0;
        break;

      // ── Stroke color operators ─────────────────────────────────────
      case 'G':
        strokePatternShading = null;
        strokeTilingPattern = null;
        strokeColorExplicit = true;
        strokeColorSpaceType = 'DeviceGray';
        strokeTintSamples = null;
        strokeTintNComponents = 1;
        strokeDeviceNGrid = null;
        strokeIndexedInfo = null;
        if (operandStack.length >= 1) {
          const gv = Math.round(operandStack[operandStack.length - 1].value * 255);
          strokeColor = `rgb(${gv},${gv},${gv})`;
        }
        operandStack.length = 0;
        break;
      case 'RG':
        strokePatternShading = null;
        strokeTilingPattern = null;
        strokeColorExplicit = true;
        strokeColorSpaceType = 'DeviceRGB';
        strokeTintSamples = null;
        strokeTintNComponents = 3;
        strokeDeviceNGrid = null;
        strokeIndexedInfo = null;
        if (operandStack.length >= 3) {
          const r = Math.round(operandStack[operandStack.length - 3].value * 255);
          const gv = Math.round(operandStack[operandStack.length - 2].value * 255);
          const b = Math.round(operandStack[operandStack.length - 1].value * 255);
          strokeColor = `rgb(${r},${gv},${b})`;
        }
        operandStack.length = 0;
        break;
      case 'K':
        strokePatternShading = null;
        strokeTilingPattern = null;
        strokeColorExplicit = true;
        strokeColorSpaceType = 'DeviceCMYK';
        strokeTintSamples = null;
        strokeTintNComponents = 4;
        strokeDeviceNGrid = null;
        strokeIndexedInfo = null;
        if (operandStack.length !== 4) pathAnomalyCount++;
        if (operandStack.length >= 4) {
          const cK = operandStack[operandStack.length - 4].value;
          const mK = operandStack[operandStack.length - 3].value;
          const yK = operandStack[operandStack.length - 2].value;
          const kK = operandStack[operandStack.length - 1].value;
          if (cK >= -0.1 && cK <= 1.1 && mK >= -0.1 && mK <= 1.1
              && yK >= -0.1 && yK <= 1.1 && kK >= -0.1 && kK <= 1.1) {
            const [rK, gK, bK] = cmykToRgb(cK, mK, yK, kK);
            strokeColor = `rgb(${rK},${gK},${bK})`;
          }
        }
        operandStack.length = 0;
        break;

      // ── General color space operators ──────────────────────────────
      case 'cs': {
        // Track fill color space type and tint samples for Separation handling
        const csName = operandStack.length >= 1 ? operandStack[operandStack.length - 1].value : '';
        const csInfo = colorSpaces.get(csName);
        fillColorSpaceType = csInfo ? csInfo.type : csName;
        fillTintSamples = csInfo ? csInfo.tintSamples : null;
        fillTintNComponents = csInfo ? csInfo.nComponents : 3;
        fillDeviceNGrid = csInfo ? csInfo.deviceNGrid : null;
        fillIndexedInfo = csInfo ? csInfo.indexedInfo : null;
        fillLabWhitePoint = csInfo ? csInfo.labWhitePoint : null;
        operandStack.length = 0;
        break;
      }
      case 'CS': {
        const csNameS = operandStack.length >= 1 ? operandStack[operandStack.length - 1].value : '';
        const csInfoS = colorSpaces.get(csNameS);
        strokeColorSpaceType = csInfoS ? csInfoS.type : csNameS;
        strokeTintSamples = csInfoS ? csInfoS.tintSamples : null;
        strokeTintNComponents = csInfoS ? csInfoS.nComponents : 3;
        strokeDeviceNGrid = csInfoS ? csInfoS.deviceNGrid : null;
        strokeIndexedInfo = csInfoS ? csInfoS.indexedInfo : null;
        strokeLabWhitePoint = csInfoS ? csInfoS.labWhitePoint : null;
        strokePatternShading = null;
        strokeTilingPattern = null;
        operandStack.length = 0;
        break;
      }
      case 'sc': case 'scn': {
        fillColorExplicit = true;
        if (operandStack.length >= 1) {
          // Pattern color space: last operand is a pattern name (string), not a number
          if (fillColorSpaceType === 'Pattern') {
            const patName = operandStack[operandStack.length - 1].value;
            const patInfo = typeof patName === 'string' && patterns.get(patName);
            if (patInfo) {
              fillColor = patInfo.color;
              fillPatternShading = patInfo.shading || null;
              fillTilingPattern = patInfo.tiling
                ? { patName, ...patInfo.tiling }
                : null;
              if (fillTilingPattern && patInfo.tiling.paintType === 2) {
                const comps = operandStack.slice(0, -1).map((t) => t.value).filter((v) => typeof v === 'number');
                if (comps.length === 1) {
                  const g = Math.round(comps[0] * 255);
                  fillTilingPattern.paintColor = `rgb(${g},${g},${g})`;
                } else if (comps.length === 3) {
                  fillTilingPattern.paintColor = `rgb(${Math.round(comps[0] * 255)},${Math.round(comps[1] * 255)},${Math.round(comps[2] * 255)})`;
                } else if (comps.length === 4) {
                  const [c, m, y, k] = comps;
                  fillTilingPattern.paintColor = `rgb(${Math.round(255 * (1 - c) * (1 - k))},${Math.round(255 * (1 - m) * (1 - k))},${Math.round(255 * (1 - y) * (1 - k))})`;
                }
              }
            }
            operandStack.length = 0;
            break;
          }
          fillPatternShading = null;
          fillTilingPattern = null;
          const vals = operandStack.map((t) => t.value);
          // Multi-component DeviceN: evaluate the pre-computed RGB grid via interpolation
          if (fillDeviceNGrid && vals.length === fillDeviceNGrid.nInputs) {
            const grid = fillDeviceNGrid;
            if (grid.parsedTint) {
              const rgb = tintComponentsToRGB(grid.parsedTint, vals);
              if (rgb) {
                fillColor = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
                operandStack.length = 0;
                break;
              }
            }
            const rgb = grid.rgbSamples;
            const nc = grid.nComponents; // RGB components per sample (3)
            if (grid.nInputs === 2) {
              // Bilinear interpolation on a 2D grid
              const s0 = grid.sizes[0];
              const s1 = grid.sizes[1];
              const fx = vals[0] * (s0 - 1);
              const fy = vals[1] * (s1 - 1);
              const x0 = Math.min(Math.floor(fx), s0 - 1);
              const y0 = Math.min(Math.floor(fy), s1 - 1);
              const x1 = Math.min(x0 + 1, s0 - 1);
              const y1 = Math.min(y0 + 1, s1 - 1);
              const dx = fx - x0;
              const dy = fy - y0;
              const i00 = (y0 * s0 + x0) * nc;
              const i10 = (y0 * s0 + x1) * nc;
              const i01 = (y1 * s0 + x0) * nc;
              const i11 = (y1 * s0 + x1) * nc;
              const r = Math.round((rgb[i00] * (1 - dx) + rgb[i10] * dx) * (1 - dy) + (rgb[i01] * (1 - dx) + rgb[i11] * dx) * dy);
              const g = Math.round((rgb[i00 + 1] * (1 - dx) + rgb[i10 + 1] * dx) * (1 - dy) + (rgb[i01 + 1] * (1 - dx) + rgb[i11 + 1] * dx) * dy);
              const b = Math.round((rgb[i00 + 2] * (1 - dx) + rgb[i10 + 2] * dx) * (1 - dy) + (rgb[i01 + 2] * (1 - dx) + rgb[i11 + 2] * dx) * dy);
              fillColor = `rgb(${r},${g},${b})`;
            } else {
              // For higher-dimensional DeviceN, use nearest-neighbor lookup
              // PDF spec: first input dimension varies fastest in the sample array
              let flatIdx = 0;
              let stride = 1;
              for (let d = 0; d < grid.nInputs; d++) {
                const si = Math.min(Math.round(vals[d] * (grid.sizes[d] - 1)), grid.sizes[d] - 1);
                flatIdx += si * stride;
                stride *= grid.sizes[d];
              }
              const ri = flatIdx * nc;
              fillColor = `rgb(${rgb[ri]},${rgb[ri + 1]},${rgb[ri + 2]})`;
            }
            operandStack.length = 0;
            break;
          }
          if (vals.length === 1 && fillColorSpaceType === 'Indexed' && fillIndexedInfo) {
            const idx = Math.max(0, Math.min(fillIndexedInfo.hival, Math.round(vals[0])));
            const base = fillIndexedInfo.base;
            const nComp = base === 'DeviceCMYK' ? 4 : (base === 'DeviceGray' || base === 'CalGray' ? 1 : 3);
            const po = idx * nComp;
            const pal = fillIndexedInfo.palette;
            if (nComp === 3) {
              fillColor = `rgb(${pal[po]},${pal[po + 1]},${pal[po + 2]})`;
            } else if (nComp === 1) {
              fillColor = `rgb(${pal[po]},${pal[po]},${pal[po]})`;
            } else if (nComp === 4) {
              const [ri, gi, bi] = cmykToRgb(pal[po] / 255, pal[po + 1] / 255, pal[po + 2] / 255, pal[po + 3] / 255);
              fillColor = `rgb(${ri},${gi},${bi})`;
            }
            operandStack.length = 0;
            break;
          }
          if (vals.length === 1) {
            if (fillColorSpaceType === 'Separation' && fillTintSamples && fillTintSamples.length >= fillTintNComponents) {
              // Evaluate sampled tint function with linear interpolation: tint 0=no ink, 1=full ink
              const nSamples = Math.floor(fillTintSamples.length / fillTintNComponents);
              const fi = Math.min(vals[0] * (nSamples - 1), nSamples - 1);
              const i0 = Math.min(Math.floor(fi), nSamples - 1);
              const i1 = Math.min(i0 + 1, nSamples - 1);
              const frac = fi - i0;
              if (fillTintNComponents >= 3) {
                const r = Math.round(fillTintSamples[i0 * 3] * (1 - frac) + fillTintSamples[i1 * 3] * frac);
                const g = Math.round(fillTintSamples[i0 * 3 + 1] * (1 - frac) + fillTintSamples[i1 * 3 + 1] * frac);
                const b = Math.round(fillTintSamples[i0 * 3 + 2] * (1 - frac) + fillTintSamples[i1 * 3 + 2] * frac);
                fillColor = `rgb(${r},${g},${b})`;
              } else {
                const v = Math.round(fillTintSamples[i0] * (1 - frac) + fillTintSamples[i1] * frac);
                fillColor = `rgb(${v},${v},${v})`;
              }
            } else if (fillColorSpaceType === 'Separation') {
              // No tint samples — simple inversion
              const gv = Math.round(255 * (1 - vals[0]));
              fillColor = `rgb(${gv},${gv},${gv})`;
            } else {
              const gv = Math.round(vals[0] * 255);
              fillColor = `rgb(${gv},${gv},${gv})`;
            }
          } else if (vals.length === 3) {
            if (fillColorSpaceType === 'Lab') {
              const fy = (vals[0] + 16) / 116;
              const fx = fy + vals[1] / 500;
              const fz = fy - vals[2] / 200;
              const delta = 6 / 29;
              const fInv = (ft) => (ft > delta ? ft * ft * ft : 3 * delta * delta * (ft - 4 / 29));
              const wp = fillLabWhitePoint || [0.9642, 1.0, 0.8249];
              const [r, g, b] = xyzToSRGB(wp[0] * fInv(fx), wp[1] * fInv(fy), wp[2] * fInv(fz), wp);
              fillColor = `rgb(${r},${g},${b})`;
            } else {
              fillColor = `rgb(${Math.round(vals[0] * 255)},${Math.round(vals[1] * 255)},${Math.round(vals[2] * 255)})`;
            }
          } else if (vals.length === 4) {
            const [rf, gf, bf] = cmykToRgb(vals[0], vals[1], vals[2], vals[3]);
            fillColor = `rgb(${rf},${gf},${bf})`;
          }
        }
        operandStack.length = 0;
        break;
      }
      case 'SC': case 'SCN': {
        strokeColorExplicit = true;
        if (operandStack.length >= 1) {
          if (strokeColorSpaceType === 'Pattern') {
            const patName = operandStack[operandStack.length - 1].value;
            const patInfo = typeof patName === 'string' && patterns.get(patName);
            if (patInfo) {
              strokeColor = patInfo.color;
              strokePatternShading = patInfo.shading || null;
              strokeTilingPattern = patInfo.tiling
                ? { patName, ...patInfo.tiling }
                : null;
            }
            operandStack.length = 0;
            break;
          }
          strokePatternShading = null;
          strokeTilingPattern = null;
          const vals = operandStack.map((t) => t.value);
          if (vals.length === 1 && strokeColorSpaceType === 'Indexed' && strokeIndexedInfo) {
            const idx = Math.max(0, Math.min(strokeIndexedInfo.hival, Math.round(vals[0])));
            const base = strokeIndexedInfo.base;
            const nComp = base === 'DeviceCMYK' ? 4 : (base === 'DeviceGray' || base === 'CalGray' ? 1 : 3);
            const po = idx * nComp;
            const pal = strokeIndexedInfo.palette;
            if (nComp === 3) {
              strokeColor = `rgb(${pal[po]},${pal[po + 1]},${pal[po + 2]})`;
            } else if (nComp === 1) {
              strokeColor = `rgb(${pal[po]},${pal[po]},${pal[po]})`;
            } else if (nComp === 4) {
              const [ri, gi, bi] = cmykToRgb(pal[po] / 255, pal[po + 1] / 255, pal[po + 2] / 255, pal[po + 3] / 255);
              strokeColor = `rgb(${ri},${gi},${bi})`;
            }
            operandStack.length = 0;
            break;
          }
          if (strokeDeviceNGrid && vals.length === strokeDeviceNGrid.nInputs) {
            const grid = strokeDeviceNGrid;
            if (grid.parsedTint) {
              const rgb = tintComponentsToRGB(grid.parsedTint, vals);
              if (rgb) {
                strokeColor = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
                operandStack.length = 0;
                break;
              }
            }
            const rgb = grid.rgbSamples;
            const nc = grid.nComponents;
            if (grid.nInputs === 2) {
              const s0 = grid.sizes[0];
              const s1 = grid.sizes[1];
              const fx = vals[0] * (s0 - 1);
              const fy = vals[1] * (s1 - 1);
              const x0 = Math.min(Math.floor(fx), s0 - 1);
              const y0 = Math.min(Math.floor(fy), s1 - 1);
              const x1 = Math.min(x0 + 1, s0 - 1);
              const y1 = Math.min(y0 + 1, s1 - 1);
              const dx = fx - x0;
              const dy = fy - y0;
              const i00 = (y0 * s0 + x0) * nc;
              const i10 = (y0 * s0 + x1) * nc;
              const i01 = (y1 * s0 + x0) * nc;
              const i11 = (y1 * s0 + x1) * nc;
              const r = Math.round((rgb[i00] * (1 - dx) + rgb[i10] * dx) * (1 - dy) + (rgb[i01] * (1 - dx) + rgb[i11] * dx) * dy);
              const g = Math.round((rgb[i00 + 1] * (1 - dx) + rgb[i10 + 1] * dx) * (1 - dy) + (rgb[i01 + 1] * (1 - dx) + rgb[i11 + 1] * dx) * dy);
              const bv = Math.round((rgb[i00 + 2] * (1 - dx) + rgb[i10 + 2] * dx) * (1 - dy) + (rgb[i01 + 2] * (1 - dx) + rgb[i11 + 2] * dx) * dy);
              strokeColor = `rgb(${r},${g},${bv})`;
            } else {
              let flatIdx = 0;
              let stride = 1;
              for (let d = 0; d < grid.nInputs; d++) {
                const si = Math.min(Math.round(vals[d] * (grid.sizes[d] - 1)), grid.sizes[d] - 1);
                flatIdx += si * stride;
                stride *= grid.sizes[d];
              }
              const ri = flatIdx * nc;
              strokeColor = `rgb(${rgb[ri]},${rgb[ri + 1]},${rgb[ri + 2]})`;
            }
            operandStack.length = 0;
            break;
          }
          if (vals.length === 1) {
            if (strokeColorSpaceType === 'Separation' && strokeTintSamples && strokeTintSamples.length >= strokeTintNComponents) {
              // Evaluate sampled tint function with linear interpolation
              const nSamples = Math.floor(strokeTintSamples.length / strokeTintNComponents);
              const fi = Math.min(vals[0] * (nSamples - 1), nSamples - 1);
              const i0 = Math.min(Math.floor(fi), nSamples - 1);
              const i1 = Math.min(i0 + 1, nSamples - 1);
              const frac = fi - i0;
              if (strokeTintNComponents >= 3) {
                const r = Math.round(strokeTintSamples[i0 * 3] * (1 - frac) + strokeTintSamples[i1 * 3] * frac);
                const g = Math.round(strokeTintSamples[i0 * 3 + 1] * (1 - frac) + strokeTintSamples[i1 * 3 + 1] * frac);
                const b = Math.round(strokeTintSamples[i0 * 3 + 2] * (1 - frac) + strokeTintSamples[i1 * 3 + 2] * frac);
                strokeColor = `rgb(${r},${g},${b})`;
              } else {
                const v = Math.round(strokeTintSamples[i0] * (1 - frac) + strokeTintSamples[i1] * frac);
                strokeColor = `rgb(${v},${v},${v})`;
              }
            } else if (strokeColorSpaceType === 'Separation') {
              const gv = Math.round(255 * (1 - vals[0]));
              strokeColor = `rgb(${gv},${gv},${gv})`;
            } else {
              const gv = Math.round(vals[0] * 255);
              strokeColor = `rgb(${gv},${gv},${gv})`;
            }
          } else if (vals.length === 3) {
            if (strokeColorSpaceType === 'Lab') {
              const fy = (vals[0] + 16) / 116;
              const fx = fy + vals[1] / 500;
              const fz = fy - vals[2] / 200;
              const delta = 6 / 29;
              const fInv = (ft) => (ft > delta ? ft * ft * ft : 3 * delta * delta * (ft - 4 / 29));
              const wp = strokeLabWhitePoint || [0.9642, 1.0, 0.8249];
              const [r, g, b] = xyzToSRGB(wp[0] * fInv(fx), wp[1] * fInv(fy), wp[2] * fInv(fz), wp);
              strokeColor = `rgb(${r},${g},${b})`;
            } else {
              strokeColor = `rgb(${Math.round(vals[0] * 255)},${Math.round(vals[1] * 255)},${Math.round(vals[2] * 255)})`;
            }
          } else if (vals.length === 4) {
            const [rs, gs, bs] = cmykToRgb(vals[0], vals[1], vals[2], vals[3]);
            strokeColor = `rgb(${rs},${gs},${bs})`;
          }
        }
        operandStack.length = 0;
        break;
      }
      default:
        break;
    }
  }

  /**
   * Execute a line-style operator.
   * @param {string} op
   */
  function lineStyleOperators(op) {
    switch (op) {
      // ── Line style operators ───────────────────────────────────────
      case 'w': // line width
        if (operandStack.length >= 1) lineWidth = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'J': // line cap
        if (operandStack.length >= 1) lineCap = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'j': // line join
        if (operandStack.length >= 1) lineJoin = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'M': // miter limit (uppercase, distinct from 'm' moveto)
        if (operandStack.length >= 1) miterLimit = operandStack[operandStack.length - 1].value;
        operandStack.length = 0;
        break;
      case 'd': // dash pattern: [array] phase d
        if (operandStack.length >= 2) {
          const phase = operandStack[operandStack.length - 1];
          const arr = operandStack[operandStack.length - 2];
          dashPhase = phase.value;
          dashArray = arr.type === 'array' ? arr.value.map((v) => v.value) : [];
        }
        operandStack.length = 0;
        break;
      default:
        break;
    }
  }

  /**
   * Execute a path-construction operator.
   * @param {string} op
   */
  function pathConstructionOperators(op) {
    switch (op) {
      // ── Path construction operators ────────────────────────────────
      case 'm': { // moveto
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        if (operandStack.length !== 2) pathAnomalyCount++;
        if (operandStack.length >= 2) {
          if (operandStack.length > 2) { currentPath = []; operandStack.length = 0; break; }
          pathAnomalyCount = Math.max(0, pathAnomalyCount - 1);
          curX = operandStack[operandStack.length - 2].value;
          curY = operandStack[operandStack.length - 1].value;
          pathStartX = curX;
          pathStartY = curY;
          currentPath.push({ type: 'M', x: curX, y: curY });
        }
        operandStack.length = 0;
        break;
      }
      case 'l': { // lineto
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        if (operandStack.length !== 2) pathAnomalyCount++;
        if (operandStack.length >= 2) {
          if (operandStack.length > 2) { pathAnomalyCount++; currentPath = []; operandStack.length = 0; break; }
          pathAnomalyCount = Math.max(0, pathAnomalyCount - 1);
          curX = operandStack[operandStack.length - 2].value;
          curY = operandStack[operandStack.length - 1].value;
          currentPath.push({ type: 'L', x: curX, y: curY });
        }
        operandStack.length = 0;
        break;
      }
      case 'c': { // curveto (x1 y1 x2 y2 x3 y3)
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        if (operandStack.length !== 6) pathAnomalyCount++;
        if (operandStack.length >= 6) {
          if (operandStack.length > 6) { currentPath = []; operandStack.length = 0; break; }
          const x1 = operandStack[operandStack.length - 6].value;
          const y1 = operandStack[operandStack.length - 5].value;
          const x2 = operandStack[operandStack.length - 4].value;
          const y2 = operandStack[operandStack.length - 3].value;
          const x3 = operandStack[operandStack.length - 2].value;
          const y3 = operandStack[operandStack.length - 1].value;
          pathAnomalyCount = Math.max(0, pathAnomalyCount - 1);
          curX = x3;
          curY = y3;
          currentPath.push({
            type: 'C', x1, y1, x2, y2, x: curX, y: curY,
          });
        }
        operandStack.length = 0;
        break;
      }
      case 'v': { // curveto: cp1 = current point
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        if (operandStack.length !== 4) pathAnomalyCount++;
        if (operandStack.length >= 4) {
          if (operandStack.length > 4) { currentPath = []; operandStack.length = 0; break; }
          const x2 = operandStack[operandStack.length - 4].value;
          const y2 = operandStack[operandStack.length - 3].value;
          const x3 = operandStack[operandStack.length - 2].value;
          const y3 = operandStack[operandStack.length - 1].value;
          pathAnomalyCount = Math.max(0, pathAnomalyCount - 1);
          currentPath.push({
            type: 'C', x1: curX, y1: curY, x2, y2, x: x3, y: y3,
          });
          curX = x3; curY = y3;
        }
        operandStack.length = 0;
        break;
      }
      case 'y': { // curveto: cp2 = endpoint
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        if (operandStack.length !== 4) pathAnomalyCount++;
        if (operandStack.length >= 4) {
          if (operandStack.length > 4) { currentPath = []; operandStack.length = 0; break; }
          const x1 = operandStack[operandStack.length - 4].value;
          const y1 = operandStack[operandStack.length - 3].value;
          const yx = operandStack[operandStack.length - 2].value;
          const yy = operandStack[operandStack.length - 1].value;
          pathAnomalyCount = Math.max(0, pathAnomalyCount - 1);
          curX = yx;
          curY = yy;
          currentPath.push({
            type: 'C', x1, y1, x2: curX, y2: curY, x: curX, y: curY,
          });
        }
        operandStack.length = 0;
        break;
      }
      case 'h': // closepath
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        currentPath.push({ type: 'Z' });
        curX = pathStartX;
        curY = pathStartY;
        operandStack.length = 0;
        break;
      case 're': { // rectangle (x y w h)
        if (skipCorruptedPath) { operandStack.length = 0; break; }
        if (operandStack.length !== 4) pathAnomalyCount++;
        if (operandStack.length >= 4) {
          if (operandStack.length > 4) { currentPath = []; operandStack.length = 0; break; }
          const rx = operandStack[operandStack.length - 4].value;
          const ry = operandStack[operandStack.length - 3].value;
          const rw = operandStack[operandStack.length - 2].value;
          const rh = operandStack[operandStack.length - 1].value;
          pathAnomalyCount = Math.max(0, pathAnomalyCount - 1);
          currentPath.push({ type: 'M', x: rx, y: ry });
          currentPath.push({ type: 'L', x: rx + rw, y: ry });
          currentPath.push({ type: 'L', x: rx + rw, y: ry + rh });
          currentPath.push({ type: 'L', x: rx, y: ry + rh });
          currentPath.push({ type: 'Z' });
          curX = rx; curY = ry;
          pathStartX = rx; pathStartY = ry;
        }
        operandStack.length = 0;
        break;
      }
      default:
        break;
    }
  }

  /**
   * Execute a path-painting or clipping operator.
   * @param {string} op
   */
  function pathPaintingOperators(op) {
    switch (op) {
      // ── Path painting operators ────────────────────────────────────
      case 'S': // stroke
        if (operandStack.length > 0) pathAnomalyCount++;
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpS = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: false,
            stroke: true,
            evenOdd: false,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: null,
            tilingPattern: null,
            strokePatternShading: strokePatternShading || null,
            strokeTilingPattern: strokeTilingPattern || null,
            fillColorInherited: false,
            fillAlphaInherited: false,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpS);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 's': // close + stroke
        if (operandStack.length > 0) pathAnomalyCount++;
        currentPath.push({ type: 'Z' });
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOps2 = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: false,
            stroke: true,
            evenOdd: false,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: null,
            tilingPattern: null,
            strokePatternShading: strokePatternShading || null,
            strokeTilingPattern: strokeTilingPattern || null,
            fillColorInherited: false,
            fillAlphaInherited: false,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOps2);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'f': case 'F': // fill (non-zero winding)
        if (operandStack.length > 0) pathAnomalyCount++;
        if (pathAnomalyCount >= corruptionThreshold) { streamCorrupted = true; currentPath = []; operandStack.length = 0; break; }
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpF = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: true,
            stroke: false,
            evenOdd: false,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: fillPatternShading || null,
            tilingPattern: fillTilingPattern || null,
            strokePatternShading: null,
            strokeTilingPattern: null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: false,
            strokeAlphaInherited: false,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpF);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'f*': // fill (even-odd)
        if (operandStack.length > 0) pathAnomalyCount++;
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpFS = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: true,
            stroke: false,
            evenOdd: true,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: fillPatternShading || null,
            tilingPattern: fillTilingPattern || null,
            strokePatternShading: null,
            strokeTilingPattern: null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: false,
            strokeAlphaInherited: false,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpFS);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'B': // fill + stroke (non-zero)
        if (operandStack.length > 0) pathAnomalyCount++;
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpB = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: true,
            stroke: true,
            evenOdd: false,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: fillPatternShading || null,
            tilingPattern: fillTilingPattern || null,
            strokePatternShading: strokePatternShading || null,
            strokeTilingPattern: strokeTilingPattern || null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpB);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'B*': // fill + stroke (even-odd)
        if (operandStack.length > 0) pathAnomalyCount++;
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpBS = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: true,
            stroke: true,
            evenOdd: true,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: fillPatternShading || null,
            tilingPattern: fillTilingPattern || null,
            strokePatternShading: strokePatternShading || null,
            strokeTilingPattern: strokeTilingPattern || null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpBS);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'b': // close + fill + stroke (non-zero)
        if (operandStack.length > 0) pathAnomalyCount++;
        currentPath.push({ type: 'Z' });
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpb = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: true,
            stroke: true,
            evenOdd: false,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: fillPatternShading || null,
            tilingPattern: fillTilingPattern || null,
            strokePatternShading: strokePatternShading || null,
            strokeTilingPattern: strokeTilingPattern || null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpb);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'b*': // close + fill + stroke (even-odd)
        if (operandStack.length > 0) pathAnomalyCount++;
        currentPath.push({ type: 'Z' });
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const pathOpbS = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: true,
            stroke: true,
            evenOdd: true,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: fillPatternShading || null,
            tilingPattern: fillTilingPattern || null,
            strokePatternShading: strokePatternShading || null,
            strokeTilingPattern: strokeTilingPattern || null,
            fillColorInherited: !fillColorExplicit,
            fillAlphaInherited: !fillAlphaExplicit,
            strokeColorInherited: !strokeColorExplicit,
            strokeAlphaInherited: !strokeAlphaExplicit,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(pathOpbS);
        }
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'n': // end path (no paint — used for clipping)
        if (operandStack.length > 0) pathAnomalyCount++;
        if (pendingClip && currentPath.length > 0) {
          clipStack.push({
            path: currentPath.slice(), ctm: ctm.slice(), evenOdd: pendingClipEvenOdd, textClip: undefined, fromFormObjNum: undefined,
          });
        }
        pendingClip = false;
        pendingClipEvenOdd = false;
        currentPath = [];
        operandStack.length = 0;
        break;
      case 'W': case 'W*': // clipping (path stays for next paint/n)
        pendingClip = true;
        pendingClipEvenOdd = (op === 'W*');
        operandStack.length = 0;
        break;
      default:
        break;
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Handle inline images (BI/ID/EI) — the tokenizer produces a single 'inlineImage' token
    // containing the image dict text and binary data.
    if (tok.type === 'inlineImage') {
      if (ocHidden) continue;
      const { dictText, imageData } = tok.value;
      /** @type {InlineImageOp} */
      const inlineOp = {
        type: 'inlineImage',
        dictText,
        imageData,
        ctm: ctm.slice(),
        fillColor,
        fillAlpha,
        colorSpaces, // carry the active color space registry so Form XObject inline images resolve correctly
        tilingPattern: fillTilingPattern || null,
        patternShading: fillPatternShading || null,
        clips: null,
        fillColorInherited: !fillColorExplicit,
        fillAlphaInherited: !fillAlphaExplicit,
        smask: null,
        outerSmask: null,
        blendMode: null,
        overprint: false,
        groupId: undefined,
      };
      if (clipStack.length > 0) {
        inlineOp.clips = clipStack.map((c) => {
          /** @type {ClipEntry} */
          const entry = {
            path: c.path ? c.path.slice() : null, ctm: c.ctm.slice(), evenOdd: c.evenOdd, textClip: c.textClip, fromFormObjNum: undefined,
          };
          return entry;
        });
      }
      ops.push(inlineOp);
      continue;
    }

    if (tok.type !== 'operator') {
      // Non-finite numbers (NaN from garbled tokens like "4.58984938980.04") signal
      // corrupted content stream data. Flush the current path to preserve clean content
      // already accumulated, and enter corruption-skip mode: discard all subsequent
      // path construction until a painting operator resets the state.
      if (tok.type === 'number' && !Number.isFinite(tok.value)) {
        operandStack.length = 0;
        if (currentPath.length > 0) {
          /** @type {PathDrawOp} */
          const flushOp = {
            type: 'path',
            commands: currentPath,
            ctm: ctm.slice(),
            fill: false,
            stroke: true,
            evenOdd: false,
            fillColor,
            strokeColor,
            lineWidth,
            lineCap,
            lineJoin,
            miterLimit,
            dashArray: dashArray.length > 0 ? dashArray.slice() : dashArray,
            dashPhase,
            fillAlpha,
            strokeAlpha,
            smask: currentSmask || null,
            blendMode: blendMode !== 'Normal' ? blendMode : null,
            patternShading: null,
            tilingPattern: null,
            strokePatternShading: null,
            strokeTilingPattern: null,
            fillColorInherited: false,
            fillAlphaInherited: false,
            strokeColorInherited: false,
            strokeAlphaInherited: false,
            clips: null,
            outerSmask: null,
            overprint: false,
            groupId: undefined,
          };
          ops.push(flushOp);
          currentPath = [];
        }
        skipCorruptedPath = true;
        continue;
      }
      operandStack.push(tok);
      continue;
    }

    // Stream boundary: corruption doesn't carry across /Contents entries, so reset
    // the suppression state here. A corrupted entry may also leave operands dangling.
    if (nextStreamBoundaryIdx < streamBoundaryOffsets.length && tok.start != null
      && tok.start >= streamBoundaryOffsets[nextStreamBoundaryIdx]) {
      while (nextStreamBoundaryIdx < streamBoundaryOffsets.length
        && tok.start >= streamBoundaryOffsets[nextStreamBoundaryIdx]) nextStreamBoundaryIdx++;
      if (streamCorrupted || skipCorruptedPath) operandStack.length = 0;
      pathAnomalyCount = 0;
      streamCorrupted = false;
      skipCorruptedPath = false;
      corruptionThreshold = recoveredStreamFlags[nextStreamBoundaryIdx] ? 1 : 5;
    }

    // If enough path anomalies accumulated (excess operands, leftover operands before paint ops),
    // the content stream is corrupted (e.g. damaged deflate data).
    // Stop emitting draw ops to prevent garbled fills from covering valid content.
    // A partially-recovered stream trips on the first anomaly.
    if (pathAnomalyCount >= corruptionThreshold && !streamCorrupted) {
      streamCorrupted = true;
      console.warn(`[renderPdfPage] Content stream appears corrupted (${pathAnomalyCount} path/color operand anomalies). Suppressing remaining draw operations to preserve valid content.`);
    }
    if (streamCorrupted) {
      operandStack.length = 0;
      continue;
    }

    // Content inside an `/OC /<name> BDC ... EMC` whose OCG is OFF is still
    // processed for graphics-state changes, but nothing it would paint is kept.
    if (tok.value === 'BDC' || tok.value === 'BMC') {
      let nowHidden = ocHidden;
      if (!nowHidden && tok.value === 'BDC' && hiddenOCMCNames.size > 0) {
        const tagTok = operandStack[operandStack.length - 2];
        const propTok = operandStack[operandStack.length - 1];
        if (tagTok && tagTok.type === 'name' && tagTok.value === 'OC'
          && propTok && propTok.type === 'name' && hiddenOCMCNames.has(propTok.value)) {
          nowHidden = true;
        }
      }
      mcStack.push(nowHidden);
      ocHidden = nowHidden;
      operandStack.length = 0;
      continue;
    }
    if (tok.value === 'EMC') {
      if (mcStack.length > 0) mcStack.pop();
      ocHidden = mcStack.length > 0 && mcStack[mcStack.length - 1];
      operandStack.length = 0;
      continue;
    }

    const opsLenBeforeOp = ops.length;

    switch (tok.value) {
      case 'q': case 'Q': case 'cm': case 'gs':
        graphicsStateOperators(tok.value);
        break;
      case 'Do': case 'sh':
        objectOperators(tok.value);
        break;
      case 'BT': case 'ET': case 'Tf': case 'Tc': case 'Tw': case 'Tz': case 'Tr': case 'Ts': case 'TL':
      case 'Tm': case 'Td': case 'TD': case 'T*':
        textStateOperators(tok.value);
        break;
      case 'Tj': case 'TJ': case "'": case '"':
        showTextOperators(tok.value);
        break;
      case 'g': case 'rg': case 'k': case 'G': case 'RG': case 'K': case 'cs': case 'CS': case 'sc':
      case 'scn': case 'SC': case 'SCN':
        colorOperators(tok.value);
        break;
      case 'w': case 'J': case 'j': case 'M': case 'd':
        lineStyleOperators(tok.value);
        break;
      case 'm': case 'l': case 'c': case 'v': case 'y': case 'h': case 're':
        pathConstructionOperators(tok.value);
        break;
      case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*':
      case 'n': case 'W': case 'W*':
        pathPaintingOperators(tok.value);
        break;
      default:
        operandStack.length = 0;
        break;
    }

    // Inside a hidden optional-content block: drop anything painted, keep the
    // graphics-state changes already applied above.
    if (ocHidden && ops.length > opsLenBeforeOp) ops.length = opsLenBeforeOp;

    // Attach active clip path to any ops pushed during this operator.
    // The clip from W/W* applies to all subsequent drawing operations until Q restores state.
    if (clipStack.length > 0) {
      for (let j = opsLenBeforeOp; j < ops.length; j++) {
        if (!ops[j].clips && !(textRenderMode === 7 && ops[j].type === 'type0text')) {
          ops[j].clips = clipStack.map((c) => {
            /** @type {ClipEntry} */
            const entry = {
              path: c.path ? c.path.slice() : null, ctm: c.ctm.slice(), evenOdd: c.evenOdd, textClip: c.textClip, fromFormObjNum: undefined,
            };
            return entry;
          });
        }
      }
    }

    // Attach pattern fill info to text ops (tiling patterns and shading patterns for text fills).
    if (fillPatternShading || fillTilingPattern) {
      for (let j = opsLenBeforeOp; j < ops.length; j++) {
        if (ops[j].type === 'type0text') {
          if (fillPatternShading) ops[j].patternShading = fillPatternShading;
          if (fillTilingPattern) ops[j].tilingPattern = fillTilingPattern;
        }
      }
    }

    // Accumulate text for clipping when Tr mode is 4-7
    if (textRenderMode >= 4) {
      for (let j = opsLenBeforeOp; j < ops.length; j++) {
        const op = ops[j];
        if (op.type === 'type0text' && op.fontFamily && op.text) {
          textClipChars.push({
            text: op.text,
            fontFamily: op.fontFamily,
            fontSize: op.fontSize,
            a: op.a,
            b: op.b,
            c: op.c,
            d: op.d,
            x: op.x,
            y: op.y,
          });
        }
      }
    }
  }

  return ops;
}
