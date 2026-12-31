import { ca } from '../canvasAdapter.js';
import { unregisterFontFacesMatching } from '../containers/fontContainer.js';
import { ObjectCache } from './objectCache.js';
import {
  buildType3OpentypeFont, enumerateType3Fonts, familiesCompatible, normalizeFamilyForMatch, parsePageFonts, zeroAdvanceGlyphSpan,
} from './fonts/parsePdfFonts.js';
import { parseAttachments } from './parseAttachments.js';
import { parseOutline } from './parseOutline.js';
import ocr, { bboxToPageSpace } from '../objects/ocrObjects.js';
import {
  colorToRgb, executeRewrittenOperator, parseSinglePage, rgbToHex, liftPageAnnotations, readLayoutDocInputs, layoutPdfChunk,
} from './parsePdfDoc.js';
import { findXrefOffset, getPageObjects, parseXref } from './parsePdfUtils.js';
import {
  pageGeometry, pagePointToContentPoint, mapImageDelete, mapPathDelete, redactMarksToContent, unroundedPageDims,
} from './pageGeometry.js';
import { resolveNumArray } from './pdfPrimitives.js';
import { formatPdfNumber } from './contentStream.js';
import {
  charStateKey, codesForText, drawnPen, editsFromPlans, fontCodeTable, glyphCopies, glyphVisible, locateWords, planTextEdit, rewriteShowOperator, segmentAt, typedAdvance,
} from './textPatch.js';
import {
  builtInFit, parseEditFontPayload, resolveReplacementChar, substituteFaceFor,
} from './glyphResolve.js';
import {
  ensureSubstituteFace, ensureSubstituteFacesForRecords, substituteFaceByObjNum, substituteFaceResourceEntries, loadSubstituteProgram, recordFaceTag,
} from './substituteFaces.js';
import { getRandomAlphanum } from '../utils/miscUtils.js';

/** @typedef {import('./parsePdfDoc.js').GlyphOpMap} GlyphOpMap */
/** @typedef {import('./parsePdfDoc.js').ShowOp} ShowOp */
/** @typedef {import('./parsePdfDoc.js').PositionedChar} PositionedChar */

/**
 * One loaded PDF and the page operations over it (parse, render).
 * Shared by the worker shell (js/worker/pdfWorker.js) and the in-process
 * scheduler (PdfSchedulerInProcess in js/pdfWorkerMain.js); each owns one instance.
 */
export class PdfCore {
  /** @type {?ObjectCache} */
  #objCache = null;

  /** @type {?ReturnType<typeof getPageObjects>} */
  #pages = null;

  /** @type {?import('./parsePdfDoc.js').LinkDestInfo} */
  #linkDestInfo = null;

  /** @type {?number} The decoded-image cache budget a host set, kept across reloads; null leaves the renderer's default. */
  #imageCacheBudget = null;

  /**
   * Load PDF bytes and parse the document structure.
   * @param {Uint8Array | ArrayBuffer} pdfBytes
   */
  async load(pdfBytes) {
    await this.unload();
    const arr = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
    const xrefOffset = findXrefOffset(arr);
    const xrefEntries = parseXref(arr, xrefOffset);
    this.#objCache = new ObjectCache(arr, xrefEntries);
    if (this.#imageCacheBudget !== null) this.#objCache.decodedImageCacheBudget = this.#imageCacheBudget;
    this.#pages = getPageObjects(this.#objCache);
    // Shared across parsePage calls so the lazily-built named-destination map is walked at most once per document.
    this.#linkDestInfo = { objNumToIndex: new Map(this.#pages.map((p, i) => [p.objNum, i])), pages: this.#pages, nameDests: null };
    return {
      pageCount: this.#pages.length,
      pages: this.#pages.map((p) => ({ mediaBox: p.cropBox || p.mediaBox, rotate: p.rotate })),
      // Document outline (bookmarks), page-index-normalized; serializable across the worker boundary.
      outline: parseOutline(this.#objCache, this.#pages),
      // Embedded files and the portfolio collection, a name-tree walk with no stream decoded.
      attachments: parseAttachments(this.#objCache),
    };
  }

  /**
   * Parse a single page for text extraction + type-detection scoring.
   * @param {{ pageIndex: number, dpi: number }} args
   */
  parsePage({ pageIndex, dpi }) {
    if (!this.#objCache || !this.#pages) throw new Error('PDF not loaded');
    return parseSinglePage(this.#pages[pageIndex], this.#objCache, pageIndex, dpi, undefined, this.#linkDestInfo ?? undefined);
  }

  /**
   * Document-level layout inputs cached across chunk calls.
   * @type {?import('./parsePdfDoc.js').LayoutDocInputs}
   */
  #layoutDocInputs = null;

  /**
   * Lay out a run of consecutive parsed pages in place.
   * @param {{ results: Parameters<typeof layoutPdfChunk>[1], pdfType: "image"|"text"|"ocr", carry?: ?import('./parsePdfDoc.js').ChunkCarry, docPageCount?: number }} args
   */
  layoutChunk({
    results, pdfType, carry, docPageCount,
  }) {
    // Allow an unloaded core here so closing a document mid-extraction settles without throwing.
    if (!this.#layoutDocInputs && this.#objCache && this.#pages) this.#layoutDocInputs = readLayoutDocInputs(this.#objCache, this.#objCache.pdfBytes, this.#pages);
    return layoutPdfChunk(this.#layoutDocInputs, results, { pdfType, carry, docPageCount });
  }

  /**
   * @param {{ pageIndex: number, dpi: number }} args
   */
  parsePageAnnotations({ pageIndex, dpi }) {
    if (!this.#objCache || !this.#pages) throw new Error('PDF not loaded');
    const page = this.#pages[pageIndex];
    return liftPageAnnotations(page, this.#objCache, pageIndex, pageGeometry(page, dpi), this.#linkDestInfo ?? undefined);
  }

  /**
   * @typedef {{ glyphOpMap: GlyphOpMap, pageObj: OcrPage, nativeText: Record<string, NativeTextWord>,
   *   fonts: Map<import('./parsePdfDoc.js').PageFont, { table: ?Map<string, import('./textPatch.js').FontCode>, substitute: ?SubstituteFace }> }} OpMappedPage
   */
  /**
   * @typedef {{ tag: string, font: import('../font-parser/src/index.js').Font, family: string, styleKey: string, sizeMult: number, stretch: number,
   *   metrics: ?{ ascent: number, descent: number } }} SubstituteFace
   */

  /**
   * The last op-mapped pages, keyed by page and the records they were parsed with.
   * An open, its previews and its commit parse the page once, and the parse that verified a commit serves the next open.
   * @type {Map<string, OpMappedPage>}
   */
  #opMappedPages = new Map();

  /**
   * Parse a page into its glyph-op map with the given edit records applied to its streams, or take it from the cache.
   * @param {number} pageIndex
   * @param {number} dpi
   * @param {?Array<ContentEdit>} records
   * @returns {Promise<OpMappedPage>}
   */
  async #opMappedPage(pageIndex, dpi, records) {
    if (!this.#objCache || !this.#pages) throw new Error('PDF not loaded');
    const recs = (records || []).filter((r) => r && r.type === 'patchText');
    const key = `${pageIndex}:${dpi}:${JSON.stringify(recs)}`;
    const hit = this.#opMappedPages.get(key);
    if (hit) return hit;
    await ensureSubstituteFacesForRecords(this.#objCache, recs);
    /** @type {GlyphOpMap} */
    const glyphOpMap = {
      stream: { kind: 'page' }, streams: [], ops: [], words: new Map(), glyphs: [], pageHeightPts: 0, scale: 1,
    };
    const parsed = parseSinglePage(this.#pages[pageIndex], this.#objCache, pageIndex, dpi, undefined, this.#linkDestInfo ?? undefined, glyphOpMap, recs);
    /** @type {OpMappedPage} */
    const entry = {
      glyphOpMap, pageObj: parsed.pageObj, nativeText: parsed.nativeText, fonts: new Map(),
    };
    this.#opMappedPages.set(key, entry);
    if (this.#opMappedPages.size > 4) this.#opMappedPages.delete(/** @type {string} */ (this.#opMappedPages.keys().next().value));
    return entry;
  }

  /**
   * The planner's font lookups for a replacement of the found words.
   * @param {OpMappedPage} entry
   * @param {number} pageIndex
   * @param {Array<?import('./textPatch.js').LocatedWord>} found
   * @param {Array<?{ font?: string, fontObjNum?: number, bold?: boolean, italic?: boolean }>} [styles]
   */
  async #codeInputs(entry, pageIndex, found, styles) {
    /** @type {Set<import('./parsePdfDoc.js').PageFont>} */
    const fontObjs = new Set();
    for (const w of found) {
      for (const c of w ? w.chars : []) {
        for (const d of glyphCopies(entry.glyphOpMap, c)) {
          if (d._font) fontObjs.add(d._font);
        }
      }
    }
    // The planner can retype a word in a page font the request names, or in a font of the word's family for a weight or lean toggle, so those fonts get code tables too.
    const streamFonts = entry.glyphOpMap.streams.map((st) => st.fonts);
    const wantedObjNums = new Set((styles || []).filter((s) => s && Number.isFinite(s.fontObjNum)).map((s) => /** @type {number} */ (s.fontObjNum)));
    const ownFamilies = [...fontObjs].map((f) => normalizeFamilyForMatch(f.familyName));
    for (const fonts of streamFonts) {
      for (const f of fonts.values()) {
        if (fontObjs.has(f)) continue;
        const fam = normalizeFamilyForMatch(f.familyName);
        if (wantedObjNums.has(/** @type {number} */ (f.fontObjNum)) || ownFamilies.some((own) => familiesCompatible(own, fam))) fontObjs.add(f);
      }
    }
    for (const fontObj of fontObjs) {
      if (entry.fonts.has(fontObj)) continue;
      if (fontObj.type3 || fontObj.verticalMode) { entry.fonts.set(fontObj, { table: null, substitute: null }); continue; }
      let program = null;
      if (Number.isFinite(fontObj.fontObjNum)) {
        let pending = this.#editPrograms.get(fontObj.fontObjNum);
        if (!pending) {
          pending = this.getFontBytes({ fontObjNum: fontObj.fontObjNum, pageIndex }).then((payload) => parseEditFontPayload(payload));
          this.#editPrograms.set(fontObj.fontObjNum, pending);
          pending.catch(() => this.#editPrograms.delete(fontObj.fontObjNum));
        }
        program = await pending;
      }
      const drawText = program && program.font ? await this.#rasterFont(fontObj) : null;
      // The code's own glyph decides, since the glyph its text reaches in the program can be another one.
      const drawable = program && program.font && drawText ? (/** @type {number} */ code, /** @type {number} */ nBytes) => {
        const text = drawText(code, nBytes);
        return !!text && [...text].every((ch) => resolveReplacementChar(ch, program, {}).kind === 'orig');
      } : null;
      const table = fontCodeTable(fontObj, entry.glyphOpMap, drawable, (/** @type {number} */ code) => {
        const span = zeroAdvanceGlyphSpan(fontObj, code);
        return span && span.adv > 0 ? span.adv / 1000 : 0;
      });
      /** @type {?SubstituteFace} */
      let substitute = null;
      const face = substituteFaceFor(program, { bold: !!program?.bold, italic: !!program?.italic });
      if (face) {
        try {
          const font = await loadSubstituteProgram(face.family, face.styleKey);
          const fit = program && program.font ? builtInFit(program, font) : null;
          const sizeMult = fit?.sizeMult ?? 1;
          // The face declares the page font's ascent and descent, per em of the face at its fitted size, so a glyph it draws parses to the box its neighbors have.
          const metrics = Number.isFinite(fontObj.ascent) && Number.isFinite(fontObj.descent)
            ? { ascent: Math.round(fontObj.ascent / sizeMult), descent: Math.round(fontObj.descent / sizeMult) } : null;
          const faceEntry = await ensureSubstituteFace(this.#objCache, face.family, face.styleKey, metrics);
          substitute = {
            tag: faceEntry.tag, font: faceEntry.font, family: face.family, styleKey: face.styleKey, sizeMult, stretch: fit?.stretch ?? 1, metrics,
          };
        } catch (e) {
          console.warn(`[applyTextEdit] page ${pageIndex + 1}: the substitute face ${face.family}/${face.styleKey} is unavailable: ${e?.message || e}`);
        }
      }
      entry.fonts.set(fontObj, { table, substitute });
    }
    // Every variant of each chosen family, and of each family a found word already draws in, is loaded so a word draws its weight and lean in the real program.
    /** @type {Map<string, import('./substituteFaces.js').SubstituteFaceEntry>} */
    const chosen = new Map();
    const families = new Set((styles || []).filter((s) => s && s.font).map((s) => /** @type {string} */ (s.font)));
    for (const fontObj of fontObjs) {
      const face = substituteFaceByObjNum(this.#objCache, fontObj.fontObjNum);
      if (face) families.add(face.family);
    }
    for (const family of families) {
      for (const styleKey of ['normal', 'bold', 'italic', 'boldItalic']) {
        try {
          chosen.set(`${family}/${styleKey}`, await ensureSubstituteFace(this.#objCache, family, styleKey, null));
        } catch (e) {
          console.warn(`[applyTextEdit] page ${pageIndex + 1}: the face ${family}/${styleKey} is unavailable: ${e?.message || e}`);
        }
      }
    }
    return {
      chosenGlyph: (/** @type {string} */ family, /** @type {string} */ styleKey, /** @type {string} */ text) => {
        const fb = chosen.get(`${family}/${styleKey}`);
        if (!fb || [...text].length !== 1) return null;
        const gid = fb.font.charToGlyphIndex(text);
        if (!(gid > 0)) return null;
        const glyph = fb.font.glyphs.get(gid);
        if (!glyph || !(glyph.advanceWidth >= 0)) return null;
        // The writer declares widths to the thousandth of an em, so the planner must count the advance the parser will read back.
        return {
          tag: fb.tag, gid, advEm: Math.round((glyph.advanceWidth * 1000) / fb.font.unitsPerEm) / 1000, sizeMult: 1, stretch: 1, family, styleKey,
        };
      },
      codeTable: (/** @type {import('./parsePdfDoc.js').PageFont} */ fontObj) => entry.fonts.get(fontObj)?.table ?? null,
      faceOf: (/** @type {import('./parsePdfDoc.js').PageFont} */ fontObj) => substituteFaceByObjNum(this.#objCache, fontObj.fontObjNum),
      pageFont: (/** @type {number} */ fontObjNum, /** @type {number} */ streamIdx) => {
        for (const [tag, f] of streamFonts[streamIdx] || []) if (f.fontObjNum === fontObjNum) return { fontObj: f, tag };
        return null;
      },
      siblingFont: (
        /** @type {import('./parsePdfDoc.js').PageFont} */ own,
        /** @type {boolean} */ bold,
        /** @type {boolean} */ italic,
        /** @type {string} */ text,
        /** @type {number} */ streamIdx,
      ) => {
        const fam = normalizeFamilyForMatch(own.familyName);
        for (const [tag, f] of streamFonts[streamIdx] || []) {
          if (f === own || f.type3 || f.verticalMode || !!f.bold !== bold || !!f.italic !== italic) continue;
          if (!familiesCompatible(fam, normalizeFamilyForMatch(f.familyName))) continue;
          const table = entry.fonts.get(f)?.table;
          if (!table || !codesForText(table, text)) continue;
          return { fontObj: f, tag };
        }
        return null;
      },
      substituteFor: (/** @type {import('./parsePdfDoc.js').PageFont} */ fontObj, /** @type {string} */ text) => {
        const fb = entry.fonts.get(fontObj)?.substitute;
        if (!fb || [...text].length !== 1) return null;
        const gid = fb.font.charToGlyphIndex(text);
        if (!(gid > 0)) return null;
        const glyph = fb.font.glyphs.get(gid);
        if (!glyph || !(glyph.advanceWidth >= 0)) return null;
        return {
          tag: fb.tag,
          gid,
          advEm: Math.round((glyph.advanceWidth * 1000) / fb.font.unitsPerEm) / 1000,
          sizeMult: fb.sizeMult,
          stretch: fb.stretch,
          family: fb.family,
          styleKey: fb.styleKey,
          ascent: fb.metrics ? fb.metrics.ascent : undefined,
          descent: fb.metrics ? fb.metrics.descent : undefined,
        };
      },
    };
  }

  /**
   * A glyph as the line editor draws it.
   * @param {PositionedChar} c
   * @returns {LineGlyph}
   */
  #lineGlyph(c) {
    const fill = c.textColor ? colorToRgb(c.textColor) : null;
    /** @type {LineGlyph} */
    const g = {
      text: c.text,
      penX: c.x,
      penY: c.y,
      // For zero-advance glyphs, use inkRight when the font has an advance outside the dictionary or the glyph is an inked letter without one.
      // Zero-advance marks keep widthPx at 0 so the line editor caret does not step past them.
      widthPx: c.zeroAdv ? (c._src && (c._src.ext > c._src.adv || c._src.noAdv) && c.inkRight > 0 ? c.inkRight : 0) : c.width,
      sizePx: c.fontSize,
      fontObjNum: Number.isFinite(c._font?.fontObjNum) ? c._font.fontObjNum : null,
      fillColor: fill ? rgbToHex(fill) : '#000000',
      skew: c.skew || 0,
      stretch: c.stretch || 0,
    };
    if (c._font?.widthsUnreliable) g.widthsUnreliable = true;
    const face = substituteFaceByObjNum(/** @type {ObjectCache} */ (this.#objCache), g.fontObjNum);
    if (face) g.face = face;
    if ((c.renderMode === 1 || c.renderMode === 2) && c.strokeWidthPx > 0) {
      g.renderMode = c.renderMode;
      g.strokeWidthPx = c.strokeWidthPx;
      const stroke = c.strokeColor ? colorToRgb(c.strokeColor) : null;
      if (stroke) g.strokeColor = rgbToHex(stroke);
    }
    return g;
  }

  /**
   * Fonts registered with the raster, by font object number.
   * @type {Map<number, Promise<?((code: number, nBytes: number) => ?string)>>}
   */
  #rasterFonts = new Map();

  /**
   * Convert and register a font as the raster does, once per font.
   * @param {import('./parsePdfDoc.js').PageFont} fontObj
   * @returns {Promise<?(code: number, nBytes: number) => ?string>} The text the raster draws for one character code of the font, which is null for a code it draws nothing for.
   *   Null when the raster draws the font from no embedded program.
   */
  #rasterFont(fontObj) {
    const objNum = /** @type {number} */ (fontObj.fontObjNum);
    let pending = this.#rasterFonts.get(objNum);
    if (!pending) {
      pending = (async () => {
        const { registerFontForEditing } = await import('./renderPdfPage.js');
        if (typeof process !== 'undefined') await ca.getCanvasNode();
        return registerFontForEditing(fontObj, /** @type {ObjectCache} */ (this.#objCache));
      })();
      this.#rasterFonts.set(objNum, pending);
      pending.catch(() => this.#rasterFonts.delete(objNum));
    }
    return pending;
  }

  /** @type {Map<number, Promise<?import('./glyphResolve.js').EditFontProgram>>} */
  #editPrograms = new Map();

  /**
   * The glyphs of a page's words as the content stream draws them.
   * @param {{ pageIndex: number, dpi: number, records: ?Array<ContentEdit>, words: Array<TextEditWordSpec> }} args
   *   `dpi` must be the resolution the words' pens were recorded at.
   * @returns {Promise<LineState>}
   */
  async getLineState({
    pageIndex, dpi, records, words: specs,
  }) {
    const { glyphOpMap } = await this.#opMappedPage(pageIndex, dpi, records);
    const located = locateWords(glyphOpMap, specs);
    const words = located.map((found, wi) => (found ? { id: specs[wi].id, glyphs: found.chars.map((c) => this.#lineGlyph(c)) } : null));
    /** @type {LineState['hide']} */
    let hide = null;
    if (located.every((w) => w)) {
      const { plans } = planTextEdit(glyphOpMap, { kind: 'delete', words: specs });
      const { edits, folded } = editsFromPlans(glyphOpMap, plans);
      const foldedIds = new Set(folded.map((r) => r.id));
      hide = [
        ...(records || []).filter((r) => r && !foldedIds.has(r.id)),
        ...[...edits].map(([streamIdx, list]) => /** @type {TextPatch} */ ({
          type: 'patchText', id: `hide${streamIdx}`, stream: glyphOpMap.streams[streamIdx].stream, edits: list,
        })),
      ];
    }
    return { words, hide };
  }

  /**
   * What a PDF export removes from one page for its redaction marks.
   * A mark index points into the request's `marks`.
   * @typedef {Object} PageRedactionWalk
   * @property {boolean} sameStream - Whether the export walk and parser read identical page stream text.
   *   Each entry in `words` has an empty `removed` array when false.
   * @property {Array<{ text: string, bbox: bbox, penX: Array<number>, baselineY: number, removed: Array<number>, removedText: Array<string>, removedBy: Array<Array<number>> }>} words
   *   Each word that loses a character or lies under a mark, as the parser read it and in the order the parser read the page's lines.
   *   `removed` holds the indices of the characters it loses, `removedText` their text, and `removedBy` the marks that take each.
   * @property {number} glyphs - Glyphs removed.
   * @property {number} glyphsUnmatched - Removed glyphs the parser holds no glyph for, such as a control code that maps to no character.
   * @property {Array<{ marks: Array<number> }>} paths - Paths removed whole.
   * @property {Array<{ marks: Array<number> }>} shadings - Shadings removed whole.
   * @property {Array<{ marks: Array<number>, objNum: number, whole: ?('no-rect'|'degenerate'|'unreadable'|'decode') }>} images
   *   Image objects a mark touches, stencil masks included.
   *   `whole` is null when redacted in place, or the reason the image is replaced whole.
   * @property {Array<{ marks: Array<number>, whole: ?('no-rect'|'degenerate'|'decode') }>} inlineImages
   *   Inline images a mark touches.
   *   `whole` is null when redacted in place, or the reason the image is replaced whole.
   * @property {?string} error - The message of the error an export of the page throws, or null.
   */

  /**
   * Report what a PDF export removes from a page for its redaction marks without decoding images or writing output objects.
   * Unlike an export that writes a replacement text overlay, this walk does not pre-strip invisible (`Tr 3`) text.
   * @param {{ pageIndex: number, dpi: number, records: ?Array<ContentEdit>, marks: Array<bbox>, dims: dims }} args
   *   `marks` are in the page-pixel frame of `dims`, and `dpi` is the resolution the page's words were parsed at.
   * @returns {Promise<PageRedactionWalk>}
   */
  async redactionReport({
    pageIndex, dpi, records, marks, dims,
  }) {
    const { glyphOpMap, pageObj } = await this.#opMappedPage(pageIndex, dpi, records);
    const objCache = /** @type {ObjectCache} */ (this.#objCache);
    const page = /** @type {ReturnType<typeof getPageObjects>} */ (this.#pages)[pageIndex];
    const box = page.cropBox || page.mediaBox || [0, 0, 612, 792];
    const rotate = page.rotate || 0;
    const { rects, frame } = redactMarksToContent(marks, dims, box, rotate);
    /** @type {PageRedactionWalk} */
    const out = {
      sameStream: false,
      words: [],
      glyphs: 0,
      glyphsUnmatched: 0,
      paths: [],
      shadings: [],
      images: [],
      inlineImages: [],
      error: null,
    };
    if (rects.length === 0) return out;

    const recs = (records || []).filter((r) => r);
    const imageDeletes = recs.filter((r) => r.type === 'deleteImage').map((r) => mapImageDelete(/** @type {ImageEditDelete} */ (r), dims, box, rotate)).filter((g) => g);
    const pathDeletes = recs.filter((r) => r.type === 'deletePath').map((r) => mapPathDelete(/** @type {PathEditDelete} */ (r), dims, box, rotate)).filter((g) => g);
    const textPatches = /** @type {Array<TextPatch>} */ (recs.filter((r) => r.type === 'patchText'));
    // Lazy import so the page rewriter stays out of a load that never exports or redacts.
    const { parseExistingContents, rewriteContentsStripAndConvert } = await import('../export/pdf/pdfPageRewrite.js');
    const { createConversionState } = await import('../export/pdf/convertTextRegionsToPaths.js');
    let walk;
    try {
      walk = await rewriteContentsStripAndConvert({
        existingContentsRefs: parseExistingContents(page.objText, objCache),
        pageObjText: page.objText,
        bboxes: null,
        conversionState: createConversionState(),
        objCache,
        allocObjNum: () => 0,
        pushObj: () => {},
        humanReadable: false,
        redactBboxes: rects,
        redactFrame: frame,
        imageDeletes: imageDeletes.length > 0 ? imageDeletes : null,
        pathDeletes: pathDeletes.length > 0 ? pathDeletes : null,
        textPatches: textPatches.length > 0 ? textPatches : null,
        stripInvisibleText: false,
        reportOnly: true,
      });
    } catch (e) {
      out.error = e instanceof Error ? e.message : String(e);
      return out;
    }

    out.sameStream = glyphOpMap.streams.length > 0 && glyphOpMap.streams[0].text === walk.walkedText;
    /** @type {Map<string, Array<PositionedChar>>} */
    const byPlace = new Map();
    /** @type {Map<string, Array<PositionedChar>>} */
    const byShow = new Map();
    if (out.sameStream) {
      for (const g of glyphOpMap.glyphs) {
        if (!g._src) continue;
        const op = glyphOpMap.ops[g._src.op];
        const show = `${op.stream.kind === 'page' ? '' : op.stream.path}|${op.tokIdx}`;
        const place = `${show}|${g._src.elem}|${g._src.byte}`;
        const atPlace = byPlace.get(place);
        if (atPlace) atPlace.push(g);
        else byPlace.set(place, [g]);
        const inShow = byShow.get(show);
        if (inShow) inShow.push(g);
        else byShow.set(show, [g]);
      }
    }
    /** @type {Map<PositionedChar, Set<number>>} */
    const removedBy = new Map();
    for (const r of walk.removed || []) {
      const markIdx = r.rects;
      if (r.kind === 'path') {
        out.paths.push({ marks: markIdx });
      } else if (r.kind === 'shading') {
        out.shadings.push({ marks: markIdx });
      } else if (r.kind === 'inlineImage') {
        out.inlineImages.push({ marks: markIdx, whole: r.whole });
      } else if (r.kind === 'image') {
        out.images.push({ marks: markIdx, objNum: r.objNum, whole: r.whole });
      } else {
        let hit = r.kind === 'show' ? byShow.get(`${r.stream}|${r.tok}`) : byPlace.get(`${r.stream}|${r.tok}|${r.elem}|${r.byte}`);
        if (r.kind === 'glyph') {
          out.glyphs++;
          if (!hit) out.glyphsUnmatched++;
          // When a Form XObject is drawn multiple times on a page, its placements share stream offsets and are disambiguated by nearest glyph origin.
          if (hit && hit.length > 1) {
            let best = hit[0];
            let bestDist = Infinity;
            // Glyph coordinates on rotated lines are stored relative to the rounded `pageObj.dims`, while `pagePointToContentPoint` expects unrounded dimensions.
            const turn = pageObj.dims;
            const parsedDims = unroundedPageDims(pageGeometry(page, dpi));
            for (const g of hit) {
              const px = g.orientation === 1 ? turn.width - g.y : g.orientation === 2 ? turn.width - g.x : g.orientation === 3 ? g.y : g.x;
              const py = g.orientation === 1 ? g.x : g.orientation === 2 ? turn.height - g.y : g.orientation === 3 ? turn.height - g.x : g.y;
              const [cx, cy] = pagePointToContentPoint(px, py, parsedDims, box, rotate);
              const dist = Math.hypot(cx - r.x, cy - r.y);
              if (dist < bestDist) {
                bestDist = dist;
                best = g;
              }
            }
            hit = [best];
          }
        }
        for (const g of hit || []) {
          let by = removedBy.get(g);
          if (!by) {
            by = new Set();
            removedBy.set(g, by);
          }
          for (const m of markIdx) by.add(m);
        }
      }
    }

    for (const line of pageObj.lines) {
      for (const word of line.words) {
        const chars = glyphOpMap.words.get(word.id);
        if (!chars) continue;
        const removed = chars.flatMap((c, i) => (removedBy.has(c) ? [i] : []));
        // Include PDF words whose word bbox overlaps a mark even when `removed` is empty, so `pagesWithRedactionsApplied` does not mistake them for non-PDF words and drop them whole.
        const wordBox = bboxToPageSpace(word.bbox, line.orientation, pageObj.dims);
        if (removed.length === 0 && !marks.some((m) => wordBox.left < m.right && wordBox.right > m.left && wordBox.top < m.bottom && wordBox.bottom > m.top)) continue;
        out.words.push({
          text: word.text,
          bbox: word.bbox,
          penX: chars.map((c) => Math.round(c.x * 1000) / 1000),
          baselineY: Math.round(chars[0].y * 1000) / 1000,
          removed,
          removedText: removed.map((i) => word.chars?.[i]?.text ?? chars[i].text),
          removedBy: removed.map((i) => [...(removedBy.get(chars[i]) || [])].sort((a, b) => a - b)),
        });
      }
    }
    return out;
  }

  /**
   * The glyphs of a line as a replacement of it would draw them, for the editor's preview.
   * @param {{ pageIndex: number, dpi: number, records: ?Array<ContentEdit>, req: import('./textPatch.js').TextEditRequest }} args
   * @returns {Promise<TextEditPreview>}
   */
  async previewTextEdit({
    pageIndex, dpi, records, req,
  }) {
    const entry = await this.#opMappedPage(pageIndex, dpi, records);
    const { glyphOpMap } = entry;
    const found = locateWords(glyphOpMap, req.words);
    if (found.some((w) => !w)) return { refused: `The page's stream has no glyphs at the pens of ${req.words.filter((w, i) => !found[i]).map((w) => w.id).join(', ')}.` };
    const {
      plans, predictedWords, refused, faces,
    } = planTextEdit(glyphOpMap, { ...req, ...(await this.#codeInputs(entry, pageIndex, found, req.styles)) });
    if (refused) return { refused };
    const { scale } = glyphOpMap;
    const extraFonts = faces && faces.length > 0
      ? parsePageFonts(`<</Resources<</Font<<${substituteFaceResourceEntries(this.#objCache, [{ type: 'patchText', fonts: faces }])}>>>>>>`, this.#objCache)
      : new Map();
    /** @type {Map<number, { chars: Array<PositionedChar>, ops: Array<ShowOp> }>} */
    const rewritten = new Map();
    for (const [opIdx, plan] of plans) {
      const stream = glyphOpMap.streams[plan.op.streamIdx];
      rewritten.set(opIdx, executeRewrittenOperator(glyphOpMap, plan.op, rewriteShowOperator(plan.op, stream.tokens, plan.actions, plan.pens), extraFonts, scale));
    }
    /** @type {Map<number, Array<PositionedChar>>} */
    const untouched = new Map();
    for (const chars of glyphOpMap.words.values()) {
      for (const c of chars) {
        if (!c._src) continue;
        const list = untouched.get(c._src.op) || [];
        untouched.set(c._src.op, list);
        list.push(c);
      }
    }
    /** @type {(opIdx: number) => { chars: Array<PositionedChar>, ops: Array<ShowOp> }} */
    const poolOf = (opIdx) => {
      const run = rewritten.get(opIdx);
      return run ? { chars: run.chars, ops: run.ops } : { chars: untouched.get(opIdx) || [], ops: glyphOpMap.ops };
    };
    /** @type {TextEditPreview['words']} */
    const words = [];
    for (const p of predictedWords || []) {
      const op = glyphOpMap.ops[p.op];
      let { chars: pool, ops } = poolOf(p.op);
      let start = -1;
      let best = Infinity;
      pool.forEach((c, i) => {
        if (!c._src) return;
        const d = Math.abs(c._src.tx - p.pen[0]) + Math.abs(c._src.ty - p.pen[1]);
        if (d < best) { best = d; start = i; }
      });
      if (start < 0 || best > 0.5 * Math.abs(op.fontSize)) return { refused: `"${p.text}" has no glyph at its pen in the preview.` };
      const target = p.text.toLowerCase();
      /** @type {Array<PositionedChar>} */
      const glyphs = [];
      /** @type {Array<Array<ShowOp>>} */
      const opsOf = [];
      let spelled = '';
      let opIdx = p.op;
      let i = start;
      while (spelled.length < target.length) {
        if (i >= pool.length) {
          // A word the page draws with more than one show operator continues in the next operator of the same stream.
          opIdx += 1;
          if (opIdx >= glyphOpMap.ops.length || glyphOpMap.ops[opIdx].streamIdx !== op.streamIdx) break;
          ({ chars: pool, ops } = poolOf(opIdx));
          i = 0;
          continue;
        }
        const c = pool[i];
        i += 1;
        if (c.text.trim() === '') {
          if (glyphs.length === 0) continue;
          // The parser does not end a word at a space glyph that leaves no word gap between its neighbors.
          const last = glyphs[glyphs.length - 1];
          const next = pool.slice(i).find((d) => d.text.trim() !== '');
          if (next && next.x - (last.x + last.width) <= 0.15 * last.fontSize) continue;
          break;
        }
        glyphs.push(c);
        opsOf.push(ops);
        spelled += ocr.replaceLigatures(c.text).toLowerCase();
      }
      if (spelled !== target) return { refused: `"${p.text}" previews as "${spelled}".` };
      if (!req.tolerant && glyphs.some((c, k) => c._src && !glyphVisible(opsOf[k][c._src.op], c._src))) return { refused: `"${p.text}" would run past the edge of what the page shows.` };
      words.push({ text: p.text, oldId: p.oldId, glyphs: glyphs.map((c) => this.#lineGlyph(c)) });
    }
    return { words };
  }

  /**
   * Turn a deletion or a replacement of a line's words into content-stream patch records.
   * A re-parse of the patched page must show every glyph outside the edit unmoved and a replaced line that reads back as typed, or the edit is refused.
   * @param {{ pageIndex: number, dpi: number, records: ?Array<ContentEdit>, req: import('./textPatch.js').TextEditRequest, groupId?: string }} args
   * @returns {Promise<TextEditResult>}
   */
  async applyTextEdit({
    pageIndex, dpi, records, req, groupId,
  }) {
    const recs = (records || []).filter((r) => r && r.type === 'patchText');
    const before = await this.#opMappedPage(pageIndex, dpi, recs);
    const { glyphOpMap, pageObj: beforePage } = before;
    const foundWords = locateWords(glyphOpMap, req.words);
    const missingIds = req.words.filter((w, i) => !foundWords[i]).map((w) => w.id);
    if (missingIds.length > 0) return { refused: `The page's stream has no glyphs at the pens of ${missingIds.join(', ')}.` };
    const request = req.kind === 'replace' ? { ...req, ...(await this.#codeInputs(before, pageIndex, foundWords, req.styles)) } : req;
    const {
      plans, located, twinIds, dropped, wordGlyphs, predictedWords, refused, faces,
    } = planTextEdit(glyphOpMap, request);
    if (refused) return { refused };
    if (plans.size === 0) return { unchanged: true };
    const { edits, folded } = editsFromPlans(glyphOpMap, plans);
    // The cached map's segments hold the records of the parse that built it, so a folded record is matched by id.
    const foldedIds = new Set(folded.map((r) => r.id));
    // A folded record's faces stay declared, since glyphs of its edits that survive the fold still draw with them.
    /** @type {Map<string, NonNullable<TextPatch['fonts']>[number]>} */
    const fonts = new Map();
    for (const r of folded) for (const f of r.fonts || []) fonts.set(recordFaceTag(f), f);
    for (const f of faces || []) {
      fonts.set(f.tag, Number.isFinite(f.ascent) && Number.isFinite(f.descent)
        ? {
          family: f.family, styleKey: f.styleKey, ascent: /** @type {number} */ (f.ascent), descent: /** @type {number} */ (f.descent),
        }
        : { family: f.family, styleKey: f.styleKey });
    }
    /** @type {Array<TextPatch>} */
    const newRecords = [];
    for (const [streamIdx, list] of edits) {
      /** @type {TextPatch} */
      const rec = {
        type: 'patchText', id: getRandomAlphanum(10), stream: glyphOpMap.streams[streamIdx].stream, edits: list,
      };
      if (groupId) rec.groupId = groupId;
      if (fonts.size > 0) rec.fonts = [...fonts.values()];
      newRecords.push(rec);
    }

    // A replacement leaves every glyph of the replaced line's operators, patched or not, out of the before/after glyph comparison, since glyphs after the changed word move by design.
    // The read-back of the changed words below checks that line instead.
    /** @type {(map: GlyphOpMap, opIdx: number) => string} */
    const originOf = (map, opIdx) => {
      const op = map.ops[opIdx];
      const seg = segmentAt(map.streams[op.streamIdx].segments, op.start);
      if (!seg) return `${op.streamIdx}:?`;
      return `${op.streamIdx}:${seg.rec ? seg.origStart : seg.origStart + (op.start - seg.start)}`;
    };
    /** @type {Set<string>} */
    const lineOrigins = new Set();
    if (req.kind === 'replace') {
      for (const d of wordGlyphs) if (d._src) lineOrigins.add(originOf(glyphOpMap, d._src.op));
      for (const opIdx of plans.keys()) lineOrigins.add(originOf(glyphOpMap, opIdx));
    }
    const touched = new Set([...wordGlyphs, ...dropped]);
    if (req.kind === 'replace') {
      for (const d of glyphOpMap.glyphs) {
        if (d._src && lineOrigins.has(originOf(glyphOpMap, d._src.op))) touched.add(d);
      }
    }
    // Glyphs are compared at the pen the stream drew them at, in user space, not at the parser's position.
    // A duplicate-glyph merge moves the survivor onto the later copy, so the parser's position changes with which copy an edit leaves standing.
    const TOL = 0.02;
    /** @type {(map: GlyphOpMap, c: PositionedChar) => [number, number]} */
    const drawnAt = (map, c) => (c._src ? drawnPen(map.ops[c._src.op], c._src.tx, c._src.ty) : [c.x, c.y]);
    /** @type {Map<string, Array<{ c: PositionedChar, at: [number, number] }>>} */
    const expected = new Map();
    for (const d of glyphOpMap.glyphs) {
      if (touched.has(d)) continue;
      const k = charStateKey(d);
      let list = expected.get(k);
      if (!list) { list = []; expected.set(k, list); }
      list.push({ c: d, at: drawnAt(glyphOpMap, d) });
    }
    const after = await this.#opMappedPage(pageIndex, dpi, [...recs.filter((r) => !foldedIds.has(r.id)), ...newRecords]);
    const kept = new Set();
    if (req.kind === 'replace') {
      for (const d of after.glyphOpMap.glyphs) {
        if (d._src && lineOrigins.has(originOf(after.glyphOpMap, d._src.op))) kept.add(d);
      }
    }
    /** @type {Map<string, Array<{ c: PositionedChar, at: [number, number] }>>} */
    const actual = new Map();
    for (const d of after.glyphOpMap.glyphs) {
      if (kept.has(d)) continue;
      const k = charStateKey(d);
      let list = actual.get(k);
      if (!list) { list = []; actual.set(k, list); }
      list.push({ c: d, at: drawnAt(after.glyphOpMap, d) });
    }
    const describe = (/** @type {PositionedChar} */ c) => `"${c.text}" at ${c.x.toFixed(2)},${c.y.toFixed(2)} size ${c.fontSize.toFixed(2)}`;
    for (const [k, list] of expected) {
      const candidates = (actual.get(k) || []).slice();
      for (const e of list) {
        const j = candidates.findIndex((a) => Math.abs(a.at[0] - e.at[0]) <= TOL && Math.abs(a.at[1] - e.at[1]) <= TOL && Math.abs(a.c.fontSize - e.c.fontSize) <= TOL);
        if (j === -1) return { refused: `A glyph outside the edited words changed: ${describe(e.c)} is not drawn there after the edit.` };
        candidates.splice(j, 1);
      }
      if (candidates.length > 0) return { refused: `The patched page draws a glyph the source did not: ${describe(candidates[0].c)}.` };
      actual.delete(k);
    }
    if (actual.size > 0) {
      const [list] = actual.values();
      return { refused: `The patched page draws a glyph the source did not: ${describe(list[0].c)}.` };
    }

    // The surrounding checks verify extracted text and initial pen positions, which glyphs stacked at the same spot still pass.
    if (req.kind === 'replace') {
      /** @type {(map: GlyphOpMap, inLine: (d: PositionedChar) => boolean) => Array<string>} */
      const stackedPairs = (map, inLine) => {
        /** @type {Array<string>} */
        const pairs = [];
        /** @type {?PositionedChar} */
        let prev = null;
        for (const d of map.glyphs) {
          if (!d._src || d.invisible || d.text.trim() === '' || !inLine(d)) continue;
          if (prev && prev._src.op === d._src.op && prev._src.ext > prev._src.adv) {
            const op = map.ops[d._src.op];
            const den = op.tm[0] * op.tm[0] + op.tm[1] * op.tm[1];
            const step = den > 0 ? ((d._src.tx - prev._src.tx) * op.tm[0] + (d._src.ty - prev._src.ty) * op.tm[1]) / den : 0;
            if (Math.abs(step) < 0.5 * prev._src.ext) pairs.push(`${prev.text}\u0000${d.text}`);
          }
          prev = d;
        }
        return pairs;
      };
      const sourcePairs = new Set(stackedPairs(glyphOpMap, (d) => lineOrigins.has(originOf(glyphOpMap, d._src.op))));
      const stacked = stackedPairs(after.glyphOpMap, (d) => kept.has(d)).find((pair) => !sourcePairs.has(pair));
      if (stacked) return { refused: `"${stacked.split('\u0000').join('" and "')}" would be drawn on top of each other.` };
    }

    if (req.kind === 'delete') {
      const twins = twinIds.map((id) => {
        const chars = /** @type {Array<PositionedChar>} */ (glyphOpMap.words.get(id));
        return { penX: chars.map((c) => Math.round(c.x * 1000) / 1000), baselineY: Math.round(chars[0].y * 1000) / 1000 };
      });
      return { records: newRecords, foldedIds: [...foldedIds], twins };
    }

    /** @type {Map<string, OcrWord>} */
    const byId = new Map();
    for (const line of after.pageObj.lines) for (const word of line.words) byId.set(word.id, word);
    // Words are matched by the user-space pen of their first glyph, because cells that set their own transform can share a text-space pen.
    /** @type {Map<number, Array<[string, [number, number]]>>} */
    const byFirstPen = new Map();
    for (const [id, chars] of after.glyphOpMap.words) {
      if (chars.length === 0 || !chars[0]._src || !byId.has(id)) continue;
      const pen = drawnPen(after.glyphOpMap.ops[chars[0]._src.op], chars[0]._src.tx, chars[0]._src.ty);
      const key = Math.round(pen[0] * 1000);
      let list = byFirstPen.get(key);
      if (!list) { list = []; byFirstPen.set(key, list); }
      list.push([id, pen]);
    }
    const PEN_TOL = 0.005;
    /** @type {Array<string>} */
    const lineWordIds = [];
    for (const p of predictedWords || []) {
      // The parse drops glyphs past the page's edge, so a word that runs past it would otherwise read back truncated.
      if (!glyphVisible(glyphOpMap.ops[p.op], { tx: p.pen[0], ty: p.pen[1], adv: p.adv })) return { refused: `"${p.text}" would run past the edge of what the page shows.` };
      const pen = drawnPen(glyphOpMap.ops[p.op], p.pen[0], p.pen[1]);
      const k = Math.round(pen[0] * 1000);
      const candidates = [k - 1, k, k + 1].flatMap((key) => byFirstPen.get(key) || [])
        .filter(([, at]) => Math.abs(at[0] - pen[0]) <= PEN_TOL && Math.abs(at[1] - pen[1]) <= PEN_TOL)
        .map(([id]) => id);
      const hit = candidates.find((id) => /** @type {OcrWord} */ (byId.get(id)).text === p.text);
      if (!hit) {
        const found = candidates.map((id) => /** @type {OcrWord} */ (byId.get(id)).text);
        return { refused: `"${p.text}" reads back ${found.length ? `as "${found.join('", "')}"` : 'as nothing'} at its pen.` };
      }
      lineWordIds.push(hit);
    }
    // A hole a deletion leaves can push the words after it onto a line of their own.
    // A grown word can pull a table cell or column beside it into the line.
    const afterLine = /** @type {OcrLine} */ (after.pageObj.lines.find((line) => line.words.some((word) => word.id === lineWordIds[0])));
    const split = lineWordIds.find((id) => !afterLine.words.some((word) => word.id === id));
    if (split) return { refused: `The line would split before "${/** @type {OcrWord} */ (byId.get(split)).text}".` };
    /** @type {(map: GlyphOpMap, id: string) => ?string} */
    const penKeyOf = (map, id) => {
      const chars = map.words.get(id);
      if (!chars || chars.length === 0 || !chars[0]._src) return null;
      const pen = drawnPen(map.ops[chars[0]._src.op], chars[0]._src.tx, chars[0]._src.ty);
      return `${Math.round(pen[0] * 100)}:${Math.round(pen[1] * 100)}`;
    };
    const beforeIds = new Set(located.filter((w) => w).map((w) => /** @type {{parseId: string}} */ (w).parseId));
    const beforeLine = beforePage.lines.find((line) => line.words.some((word) => beforeIds.has(word.id)));
    const beforePens = new Set((beforeLine ? beforeLine.words : []).map((word) => penKeyOf(glyphOpMap, word.id)).filter((k) => k));
    const merged = afterLine.words.filter((word) => !lineWordIds.includes(word.id) && !beforePens.has(penKeyOf(after.glyphOpMap, word.id)));
    if (merged.length > 0) return { refused: `The line would merge with the text beside it ("${merged.map((word) => word.text).join(' ')}").` };
    for (const id of lineWordIds) {
      for (const c of after.glyphOpMap.words.get(id) || []) {
        if (c._src && !glyphVisible(after.glyphOpMap.ops[c._src.op], c._src)) return { refused: `"${/** @type {OcrWord} */ (byId.get(id)).text}" would run past the edge of what the page shows.` };
      }
    }
    const invisible = lineWordIds.find((id) => !after.nativeText[id]);
    if (invisible) return { refused: `"${/** @type {OcrWord} */ (byId.get(invisible)).text}" reads back as text the page does not show.` };
    const lineWords = lineWordIds.map((id, i) => {
      const word = /** @type {OcrWord} */ (byId.get(id));
      return {
        oldId: /** @type {Array<{oldId: ?string}>} */ (predictedWords)[i].oldId,
        text: word.text,
        bbox: { ...word.bbox },
        chars: (word.chars || []).map((c) => ({ text: c.text, bbox: { ...c.bbox } })),
        style: { ...word.style },
        lang: word.lang,
        entry: after.nativeText[id],
      };
    });
    return { records: newRecords, foldedIds: [...foldedIds], lineWords };
  }

  /**
   * Turn edits to a page's hidden words into content-stream patch records.
   * @param {{ pageIndex: number, dpi: number, records: ?Array<ContentEdit>, words: Array<{ id: string, text: string, bbox: bbox }> }} args
   *   `words` are the page's current hidden words, and `dpi` is the resolution they were parsed at.
   * @returns {Promise<{ records: Array<TextPatch>, foldedIds: Array<string> } | { declined: string }>}
   *   `records` is empty when no hidden words changed, and `foldedIds` lists prior `records` replaced by the new ones.
   *   `declined` explains why the edits could not be written as patches.
   */
  async invisibleTextPatches({
    pageIndex, dpi, records, words,
  }) {
    const recs = (records || []).filter((r) => r && r.type === 'patchText');
    const before = await this.#opMappedPage(pageIndex, dpi, recs);
    const { glyphOpMap } = before;
    const boxKey = (/** @type {bbox} */ b) => `${b.left},${b.top},${b.right},${b.bottom}`;
    /** @type {Map<string, Array<OcrWord>>} */
    const sourceByBox = new Map();
    for (const line of before.pageObj.lines) {
      for (const word of line.words) {
        if (word.style.opacity !== 0) continue;
        const list = sourceByBox.get(boxKey(word.bbox));
        if (list) list.push(word);
        else sourceByBox.set(boxKey(word.bbox), [word]);
      }
    }
    /** @type {Array<{ source: OcrWord, text: string }>} */
    const retyped = [];
    for (const w of words) {
      const list = sourceByBox.get(boxKey(w.bbox));
      if (!list || list.length === 0) return { declined: `"${w.text}" is not at the place of a hidden word the page draws.` };
      let at = list.findIndex((sw) => sw.id === w.id);
      if (at < 0) at = list.findIndex((sw) => sw.text === w.text);
      const [source] = list.splice(Math.max(at, 0), 1);
      if (source.text !== w.text) retyped.push({ source, text: w.text });
    }
    // Process deleted words before retyped ones so a replacement overwrites a drop if both share a glyph.
    /** @type {Array<{ source: OcrWord, text: ?string }>} */
    const changed = [...[...sourceByBox.values()].flat().map((source) => ({ source, text: null })), ...retyped];
    if (changed.length === 0) return { records: [], foldedIds: [] };

    /** @type {ReturnType<typeof planTextEdit>['plans']} */
    const plans = new Map();
    /** @type {Set<PositionedChar>} */
    const touched = new Set();
    /** @type {Map<import('./parsePdfDoc.js').PageFont, Map<string, import('./textPatch.js').FontCode>>} */
    const tables = new Map();
    /** @type {Array<{ text: string, spelled: string, start: [number, number], end: [number, number] }>} */
    const spans = [];
    /** @type {Map<OcrWord, string>} */
    const typedTexts = new Map();
    /** @type {Map<string, NonNullable<TextPatch['fonts']>[number]>} */
    const faces = new Map();
    for (const { source, text } of changed) {
      const chars = glyphOpMap.words.get(source.id);
      if (!chars || chars.length === 0 || chars.some((c) => !c._src)) return { declined: `"${source.text}" has no glyphs in the page stream.` };
      if (chars.some((c) => !c.invisible)) return { declined: `Part of "${source.text}" is text the page shows.` };
      if (chars.some((c) => c.sharedStream)) return { declined: 'The hidden text sits in a form the page draws more than once.' };
      const last = chars[chars.length - 1];
      const lastOp = glyphOpMap.ops[last._src.op];
      const start = drawnPen(glyphOpMap.ops[chars[0]._src.op], chars[0]._src.tx, chars[0]._src.ty);
      const end = drawnPen(lastOp, last._src.tx + last._src.adv * lastOp.tm[0], last._src.ty + last._src.adv * lastOp.tm[1]);
      for (let gi = 0; gi < chars.length; gi++) {
        for (const d of glyphCopies(glyphOpMap, chars[gi])) {
          if (!d._src || !d.invisible) continue;
          touched.add(d);
          let plan = plans.get(d._src.op);
          if (!plan) { plan = { op: glyphOpMap.ops[d._src.op], actions: new Map(), pens: new Map() }; plans.set(d._src.op, plan); }
          const key = `${d._src.elem}:${d._src.byte}`;
          if (text === null || gi > 0) { plan.actions.set(key, { drop: true }); continue; }
          const { op } = plan;
          if (!op.font || op.font.verticalMode) return { declined: 'The hidden text is set in a font that cannot be retyped.' };
          let table = tables.get(op.font);
          if (!table) { table = fontCodeTable(op.font, glyphOpMap, null); tables.set(op.font, table); }
          /** @type {?Array<import('./textPatch.js').FontCode & { text: string }>} */
          let codes = codesForText(table, text);
          /** @type {?import('./substituteFaces.js').SubstituteFaceEntry} */
          let face = null;
          if (!codes && op.fontTag) {
            const sub = substituteFaceFor({
              kind: 'none',
              font: null,
              allGlyphsEmpty: false,
              baseName: op.font.baseName,
              familyName: op.font.familyName,
              bold: !!op.font.bold,
              italic: !!op.font.italic,
              serifFlag: /** @type {{ serifFlag?: boolean }} */ (op.font).serifFlag ?? null,
            }, { bold: !!op.font.bold, italic: !!op.font.italic });
            if (sub) {
              const metrics = Number.isFinite(op.font.ascent) && Number.isFinite(op.font.descent) ? { ascent: Math.round(op.font.ascent), descent: Math.round(op.font.descent) } : null;
              const entry = await ensureSubstituteFace(/** @type {ObjectCache} */ (this.#objCache), sub.family, sub.styleKey, metrics);
              /** @type {Array<import('./textPatch.js').FontCode & { text: string }>} */
              const typed = [];
              for (const ch of text) {
                const gid = entry.font.charToGlyphIndex(ch);
                const glyph = gid > 0 ? entry.font.glyphs.get(gid) : null;
                if (!glyph || !(glyph.advanceWidth >= 0)) break;
                // Round to thousandths of an em to match the font widths the writer outputs and the parser reads back.
                typed.push({
                  code: gid, nBytes: 2, advEm: Math.round((glyph.advanceWidth * 1000) / entry.font.unitsPerEm) / 1000, used: false, text: ch,
                });
              }
              if (typed.length === [...text].length) {
                codes = typed;
                face = entry;
                faces.set(entry.tag, metrics ? { family: sub.family, styleKey: sub.styleKey, ...metrics } : { family: sub.family, styleKey: sub.styleKey });
              }
            }
          }
          if (!codes) return { declined: `The font of the page's hidden text has no code for a character of "${text}".` };
          const natural = typedAdvance(codes, {
            size: op.fontSize, tc: op.tc, tw: op.tw, tz: op.tz,
          });
          const perUnit = Math.hypot(op.ctm[0] * op.tm[0] + op.ctm[2] * op.tm[1], op.ctm[1] * op.tm[0] + op.ctm[3] * op.tm[1]) || 1;
          const extent = Math.hypot(end[0] - start[0], end[1] - start[1]) / perUnit;
          if (!(Math.abs(natural) > 0) || !(extent > 0)) return { declined: `"${text}" has no width in the font of the page's hidden text.` };
          const tz = op.tz * (extent / Math.abs(natural));
          const spelled = codes.map((c) => c.canon ?? c.text).join('');
          typedTexts.set(source, spelled);
          const dStart = drawnPen(op, d._src.tx, d._src.ty);
          spans.push({
            text, spelled: spelled.replace(/\s/g, ''), start: dStart, end: [dStart[0] + (end[0] - start[0]), dStart[1] + (end[1] - start[1])],
          });
          const size = formatPdfNumber(op.fontSize);
          plan.actions.set(key, {
            replace: {
              hex: codes.map((c) => c.code.toString(16).padStart(c.nBytes * 2, '0')).join(''),
              adv: (natural * tz) / op.tz,
              size: op.fontSize,
              tz,
              wrap: {
                before: [...(face ? [`/${face.tag} ${size} Tf`] : []), `${formatPdfNumber(tz)} Tz`],
                after: [...(face ? [`/${op.fontTag} ${size} Tf`] : []), `${formatPdfNumber(op.tz)} Tz`],
              },
            },
          });
        }
      }
    }
    for (const c of glyphOpMap.glyphs) {
      if (!c._src) continue;
      const plan = plans.get(c._src.op);
      if (plan) plan.pens.set(`${c._src.elem}:${c._src.byte}`, [c._src.tx, c._src.ty, c._src.adv]);
    }

    const { edits, folded } = editsFromPlans(glyphOpMap, plans);
    const foldedIds = new Set(folded.map((r) => r.id));
    // Carry over fonts from folded records because their surviving edits still reference those font tags.
    /** @type {Map<string, NonNullable<TextPatch['fonts']>[number]>} */
    const fonts = new Map();
    for (const r of folded) for (const f of r.fonts || []) fonts.set(recordFaceTag(f), f);
    for (const [tag, f] of faces) fonts.set(tag, f);
    /** @type {Array<TextPatch>} */
    const newRecords = [];
    for (const [streamIdx, list] of edits) {
      /** @type {TextPatch} */
      const rec = {
        type: 'patchText', id: getRandomAlphanum(10), stream: glyphOpMap.streams[streamIdx].stream, edits: list,
      };
      if (fonts.size > 0) rec.fonts = [...fonts.values()];
      newRecords.push(rec);
    }

    const after = await this.#opMappedPage(pageIndex, dpi, [...recs.filter((r) => !foldedIds.has(r.id)), ...newRecords]);
    const TOL = 0.02;
    /** @type {(map: GlyphOpMap, c: PositionedChar) => [number, number]} */
    const drawnAt = (map, c) => (c._src ? drawnPen(map.ops[c._src.op], c._src.tx, c._src.ty) : [c.x, c.y]);
    const describe = (/** @type {PositionedChar} */ c) => `"${c.text}" at ${c.x.toFixed(2)},${c.y.toFixed(2)} size ${c.fontSize.toFixed(2)}`;
    /** @type {Map<string, Array<{ c: PositionedChar, at: [number, number] }>>} */
    const actual = new Map();
    for (const d of after.glyphOpMap.glyphs) {
      const k = charStateKey(d);
      const list = actual.get(k);
      if (list) list.push({ c: d, at: drawnAt(after.glyphOpMap, d) });
      else actual.set(k, [{ c: d, at: drawnAt(after.glyphOpMap, d) }]);
    }
    for (const d of glyphOpMap.glyphs) {
      if (touched.has(d)) continue;
      const at = drawnAt(glyphOpMap, d);
      const candidates = actual.get(charStateKey(d)) || [];
      const j = candidates.findIndex((a) => Math.abs(a.at[0] - at[0]) <= TOL && Math.abs(a.at[1] - at[1]) <= TOL && Math.abs(a.c.fontSize - d.fontSize) <= TOL);
      if (j === -1) return { declined: `A glyph outside the edited words changed: ${describe(d)} is not drawn there after the edit.` };
      candidates.splice(j, 1);
    }
    /** @type {Map<number, Array<{ c: PositionedChar, at: [number, number] }>>} Remaining retyped glyphs grouped by show operator. */
    const typedByOp = new Map();
    for (const list of actual.values()) {
      for (const e of list) {
        if (!e.c._src || !e.c.invisible) return { declined: `The patched page draws a glyph the source did not: ${describe(e.c)}.` };
        const run = typedByOp.get(e.c._src.op);
        if (run) run.push(e);
        else typedByOp.set(e.c._src.op, [e]);
      }
    }
    const runs = [...typedByOp.values()];
    for (const run of runs) run.sort((x, y) => (x.c._src.elem - y.c._src.elem) || (x.c._src.byte - y.c._src.byte));
    for (const want of spans) {
      const at = runs.findIndex((run) => Math.abs(run[0].at[0] - want.start[0]) <= TOL && Math.abs(run[0].at[1] - want.start[1]) <= TOL
        && run.map((e) => e.c.text).join('').replace(/\s/g, '') === want.spelled);
      if (at === -1) return { declined: `"${want.text}" does not read back at its place.` };
      const [run] = runs.splice(at, 1);
      const tail = run[run.length - 1].c;
      const tailOp = after.glyphOpMap.ops[tail._src.op];
      const end = drawnPen(tailOp, tail._src.tx + tail._src.ext * tailOp.tm[0], tail._src.ty + tail._src.ext * tailOp.tm[1]);
      if (Math.hypot(end[0] - want.end[0], end[1] - want.end[1]) > 0.5) return { declined: `"${want.text}" would not end where the word it replaces ends.` };
    }
    if (runs.length > 0) return { declined: `The patched page draws a glyph the source did not: ${describe(runs[0][0].c)}.` };

    // Verify parsed words across the whole page too, since glyph edits can change word breaks or merges on untouched words.
    const changedSources = new Set(changed.map((ch) => ch.source));
    /** @type {Map<string, Array<OcrWord>>} */
    const afterByText = new Map();
    for (const line of after.pageObj.lines) {
      for (const word of line.words) {
        const list = afterByText.get(word.text);
        if (list) list.push(word);
        else afterByText.set(word.text, [word]);
      }
    }
    for (const line of before.pageObj.lines) {
      for (const word of line.words) {
        if (changedSources.has(word)) continue;
        const list = afterByText.get(word.text) || [];
        const j = list.findIndex((w) => Math.abs(w.bbox.left - word.bbox.left) <= 1 && Math.abs(w.bbox.top - word.bbox.top) <= 1
          && Math.abs(w.bbox.right - word.bbox.right) <= 1 && Math.abs(w.bbox.bottom - word.bbox.bottom) <= 1);
        if (j === -1) return { declined: `"${word.text}", which the edit leaves alone, would not read back as it does now.` };
        list.splice(j, 1);
      }
    }
    const left = [...afterByText.values()].flat();
    for (const { source, text } of retyped) {
      const b = source.bbox;
      const got = left.filter((w) => {
        const cx = (w.bbox.left + w.bbox.right) / 2;
        const cy = (w.bbox.top + w.bbox.bottom) / 2;
        return cx >= b.left - 1 && cx <= b.right + 1 && cy >= b.top - 1 && cy <= b.bottom + 1;
      }).sort((x, y) => x.bbox.left - y.bbox.left);
      const typed = /** @type {string} */ (typedTexts.get(source)).trim().split(/\s+/);
      if (got.length !== typed.length || got.some((w, i) => w.text !== typed[i] || w.style.opacity !== 0)) {
        return { declined: `"${text}" would read back as ${got.length ? `"${got.map((w) => w.text).join(' ')}"` : 'nothing'} in the space of the word it replaces.` };
      }
      for (const w of got) left.splice(left.indexOf(w), 1);
    }
    if (left.length > 0) return { declined: `The patched page would read a word the document does not hold: "${left[0].text}".` };
    return { records: newRecords, foldedIds: [...foldedIds] };
  }

  /**
   * Render a single page to encoded image bytes or a transferable ImageBitmap.
   * @param {{ pageIndex: number, dpi?: number, targetWidth?: number, pageFrame?: boolean,
   * outputFormat?: 'png'|'jpeg'|'webp'|'bitmap', quality?: number,
   * edits?: ?RenderEdits }} args - `targetWidth` renders the page exactly that many pixels wide, taking precedence over `dpi`.
   *   `pageFrame` draws the page in its page-pixel frame, taking precedence over both.
   * @returns {Promise<{ bytes?: Uint8Array, bitmap?: ImageBitmap, ok: boolean, dpi: number, failReason?: string, failDetail?: string,
   *   perf?: { prepMs: number, drawMs: number, decodeMs: number, flushMs: number } }>}
   */
  async renderPage({
    pageIndex, dpi, targetWidth, pageFrame = false, outputFormat = 'png', quality = 0.6, edits = null,
  }) {
    if (!this.#objCache || !this.#pages) throw new Error('PDF not loaded');
    // Lazy import so the renderer stays out of main-thread bundles that never render in-process.
    const { renderPdfPageAsImage } = await import('./renderPdfPage.js');
    if (typeof process !== 'undefined') await ca.getCanvasNode();
    const page = this.#pages[pageIndex];
    const box = page.cropBox || page.mediaBox;
    if (targetWidth) dpi = (72 * targetWidth) / pageGeometry(page).visualWidthPts;
    return renderPdfPageAsImage(page.objText, this.#objCache, box, pageIndex, page.rotate, dpi, outputFormat, quality, edits, { pageFrame });
  }

  /**
   * Render one of a page's annotations alone, on a transparent background, as PNG bytes the size of its /Rect.
   * The page's /Rotate applies, so the image is the annotation as the page shows it.
   * @param {{ pageIndex: number, annotRef: number, dpi?: number }} args
   * @returns {Promise<{ bytes?: Uint8Array, ok: boolean, failReason?: string, failDetail?: string }>}
   */
  async renderAnnotation({ pageIndex, annotRef, dpi = 300 }) {
    if (!this.#objCache || !this.#pages) throw new Error('PDF not loaded');
    const { renderPdfPageAsImage } = await import('./renderPdfPage.js');
    if (typeof process !== 'undefined') await ca.getCanvasNode();
    const page = this.#pages[pageIndex];
    const annotText = this.#objCache.getObjectText(annotRef);
    const rect = annotText ? resolveNumArray(annotText, 'Rect', this.#objCache, null) : null;
    if (!rect || rect.length < 4) throw new Error(`Annotation ${annotRef} has no /Rect to render.`);
    const box = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
    const pageText = `<</Type/Page/MediaBox[${box.join(' ')}]${page.rotate ? `/Rotate ${page.rotate}` : ''}/Annots[${annotRef} 0 R]>>`;
    return renderPdfPageAsImage(pageText, this.#objCache, box, pageIndex, page.rotate, dpi, 'png', 0.6, null, { transparent: true });
  }

  /**
   * Every Type 3 font in the file with the outline hash of the glyph bound to each character code.
   * @returns {{ fonts: Array<{ objNum: number, codes: number[], hashes: Array<?string>, blank: boolean[] }> }}
   *   `hashes[i]` is null when the procedure bound to `codes[i]` could not be read.
   *   `blank[i]` marks a procedure that draws nothing.
   */
  getType3GlyphHashes() {
    if (!this.#objCache) throw new Error('PDF not loaded');
    const fonts = [];
    for (const [objNum, info] of enumerateType3Fonts(this.#objCache)) {
      const codes = [];
      const hashes = [];
      const blank = [];
      for (const [codeStr, name] of Object.entries(info.encoding)) {
        const glyph = info.glyphs[name];
        codes.push(Number(codeStr));
        hashes.push(glyph?.pathHash ?? null);
        blank.push(!glyph || glyph.bbox === null);
      }
      fonts.push({
        objNum, codes, hashes, blank,
      });
    }
    return { fonts };
  }

  /**
   * The font program the renderer draws the given embedded font with, plus the cascade inputs native-text editing needs.
   * @param {{ fontObjNum: number, pageIndex?: number }} args - `pageIndex` is a page the font is used on, letting this instance resolve a font from a page it never parsed.
   * @returns {Promise<?{ kind: 'original'|'rebuilt'|'type3'|'none', bytes?: ArrayBuffer, allGlyphsEmpty?: boolean,
   *   glyphs?: Array<{ name: string, codes: number[], text: ?string, pathHash: ?string, hasOutline: boolean }>,
   *   baseName: string, familyName: string, bold: boolean, italic: boolean, serifFlag: boolean|null, capHeightPdf: ?number, xHeightPdf: ?number }>}
   *   `kind: 'none'` means the font has no usable embedded program, so editing must fall back the same way the renderer did.
   *   `kind: 'type3'` is a program built from a Type 3 font's CharProcs, which the Inspect panel draws with but edited text does not.
   *   `glyphs` names each CharProc with the codes that reach it and the text they extract as.
   *   Null means the `fontObjNum` is unknown.
   */
  async getFontBytes({ fontObjNum, pageIndex }) {
    if (!this.#objCache) throw new Error('PDF not loaded');
    let fontObj = this.#objCache.fontCache.get(fontObjNum);
    if (!fontObj && pageIndex !== undefined && this.#pages?.[pageIndex]) {
      this.parsePage({ pageIndex, dpi: 300 });
      fontObj = this.#objCache.fontCache.get(fontObjNum);
    }
    if (!fontObj) return null;
    await this.#rasterFont(fontObj);
    // The program's glyphs answer to the text the parser gave each code, so the words it extracted draw in the font's own glyphs.
    // That text is often a private-use placeholder rather than a real character.
    if (fontObj.type3 && !this.#objCache.fontBytesCache.has(fontObjNum)) {
      const t3 = fontObj.type3;
      const overrides = new Map();
      const table = [];
      const taken = new Set();
      for (const name of Object.keys(t3.charProcObjNums)) {
        const info = t3.glyphs[name];
        const hasOutline = !!(info && info.commands && info.commands.some((c) => c.type === 'L' || c.type === 'C'));
        const codes = Object.entries(t3.encoding).filter(([, n]) => n === name).map(([c]) => Number(c)).sort((a, b) => a - b);
        const unicodes = [];
        for (const code of codes) {
          const text = fontObj.toUnicode.get(code);
          if (!text || [...text].length !== 1) continue;
          const cp = /** @type {number} */ (text.codePointAt(0));
          if (taken.has(cp)) continue;
          taken.add(cp);
          unicodes.push(cp);
        }
        // A placeholder d1 carries no usable advance, so the glyph's own ink sets the width instead.
        const advanceWidth = info && info.placeholderD1 && info.bbox && info.bbox.x1 > 0 ? info.bbox.x1 + Math.max(0, info.bbox.x0) : (info ? info.advanceWidth : 0);
        overrides.set(name, { unicodes, advanceWidth });
        table.push({
          name, codes, text: codes.length ? (fontObj.toUnicode.get(codes[0]) ?? null) : null, pathHash: (info && info.pathHash) || null, hasOutline,
        });
      }
      const objText = this.#objCache.getObjectText(fontObjNum);
      const built = objText && table.some((g) => g.hasOutline) ? buildType3OpentypeFont(objText, this.#objCache, overrides) : null;
      if (built) {
        const file = built.fontFile;
        this.#objCache.fontBytesCache.set(fontObjNum, { bytes: file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), kind: 'type3', glyphs: table });
      }
    }
    const meta = {
      baseName: fontObj.baseName,
      familyName: fontObj.familyName,
      bold: !!fontObj.bold,
      italic: !!fontObj.italic,
      serifFlag: fontObj.serifFlag ?? null,
      capHeightPdf: fontObj.capHeightPdf ?? null,
      xHeightPdf: fontObj.xHeightPdf ?? null,
    };
    const entry = this.#objCache.fontBytesCache.get(fontObjNum);
    if (!entry) return { kind: 'none', ...meta };
    const allGlyphsEmpty = !!(fontObj.allGlyphsEmpty
      || this.#objCache.fontConversionCache.get(fontObjNum)?.allGlyphsEmpty);
    // Copied so the postMessage transfer can never detach the cached buffer.
    return {
      kind: entry.kind, bytes: entry.bytes.slice(0), allGlyphsEmpty, ...meta, ...(entry.glyphs ? { glyphs: entry.glyphs } : {}),
    };
  }

  /**
   * The decoded bytes of an embedded file stream (a portfolio member or a plain attachment), by the object number `doc.attachments.files[].objNum` carries.
   * @param {{ objNum: number }} args
   * @returns {?{ bytes: ArrayBuffer }} A fresh buffer, so the postMessage transfer can never detach cached data.
   *   Null when the object is not a readable stream.
   */
  getEmbeddedFileBytes({ objNum }) {
    if (!this.#objCache) throw new Error('PDF not loaded');
    const bytes = this.#objCache.getStreamBytes(objNum);
    if (!bytes) return null;
    return { bytes: bytes.slice().buffer };
  }

  /**
   * Set the decoded-image cache budget. A cache already over it shrinks on its next insertion.
   * @param {number} bytes
   */
  setImageCacheBudget(bytes) {
    this.#imageCacheBudget = bytes;
    if (this.#objCache) this.#objCache.decodedImageCacheBudget = bytes;
  }

  /**
   * Release `_pdf_d${docId}_*` fonts (Node + browser registries) and clear the parsed document state.
   */
  async unload() {
    if (!this.#objCache) return;
    const { docId } = this.#objCache;
    const prefix = `_pdf_d${docId}_`;
    ca.unregisterFontsMatching((name) => name.startsWith(prefix));
    unregisterFontFacesMatching((family) => family.startsWith(prefix));
    // Free decoded-image bitmaps retained for the document's lifetime.
    const imgCache = this.#objCache.decodedImageCache;
    if (imgCache) {
      for (const entry of imgCache.values()) ca.closeDrawable(entry.bitmap);
      imgCache.clear();
      this.#objCache.decodedImageCacheBytes = 0;
    }
    for (const bitmap of this.#objCache.type3GlyphBitmapCache.values()) ca.closeDrawable(bitmap);
    this.#objCache.type3GlyphBitmapCache.clear();
    this.#objCache.type3GlyphBitmapCacheBytes = 0;
    this.#objCache = null;
    this.#pages = null;
    this.#linkDestInfo = null;
    this.#layoutDocInputs = null;
    this.#editPrograms.clear();
    this.#rasterFonts.clear();
    this.#opMappedPages.clear();
  }
}
