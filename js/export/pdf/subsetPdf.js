import {
  findXrefOffset, parseXref, getPageContentStreams,
  getPageObjects, collectPageTreeObjNums, findRootObjNum,
} from '../../pdf/parsePdfUtils.js';
import {
  extractDict, parseDictEntries, bytesToLatin1, decodePdfName, mergeResources, findTopLevelKeyIndex, resolveArrayValue, resolveDictValue, scopeDictKeys,
  resolveNameValue, resolveStringValue, dictValueEnd,
} from '../../pdf/pdfPrimitives.js';
import {
  reconcileStructTree, readPageLabelRanges, pageLabelAt, pageLabelsTree,
} from '../../pdf/structTree.js';
import { scanResourceOps } from './resourceOpScan.js';
import { ObjectCache } from '../../pdf/objectCache.js';
import { createEmbeddedFontType0 } from './writePdfFonts.js';
import { buildOutlineObjects } from './writeOutline.js';
import { ocrPageToPDFStream } from './writePdfText.js';
import { isFillTextRow, isFillTextLine } from '../../fillSign.js';
import {
  buildHighlightAnnotObjects, buildFreeTextAnnotObjects, buildShapeAnnotObjects, buildTextAnnotObjects, buildLinkAnnotObjects,
} from './writePdfAnnots.js';
import { SHAPE_ANNOT_TYPES, TEXT_MARKUP_ANNOT_TYPES, upgradeTextMarkupRows } from '../../addHighlights.js';
import { encodeStreamObject } from './writePdfStreams.js';
import { buildFillItemOps } from './writeFillSignItems.js';
import { pageStampEdits } from './writePdfStampEdits.js';
import { pageGeometry, pageRectToContentRect, unroundedPageDims } from '../../pdf/pageGeometry.js';
import {
  sanitizePageDictText, sanitizeReferencedObject, catalogKeepEntries, defaultSanitizeOpts,
} from '../../pdf/metadata/sanitizeMetadata.js';
import { extractImages } from '../../pdf/parsePdfImages.js';
import { extractPdfAnnotations } from '../../pdf/parsePdfAnnots.js';
import {
  traceReferencedObjects,
  buildFullXrefAndTrailer,
  copyRawObjectBytes,
  parseTrailerInfo,
  buildInfoDictBody,
  readSourceInfoBody,
  patchFileId,
  FILE_ID_PLACEHOLDER,
} from './pdfObjectGraph.js';
import {
  parseExistingContents,
  rewriteContentsStripAndConvert,
  resolvePageResources,
  buildReplacementPageDict,
  composePageRotation,
  overlayAnnotationBbox,
  rowsLeftToSource,
  annotLinkTargetsDroppedPage, writeInheritedPageAttrs, pageHasSourceAnnotsToDrop, appearanceBakeOp,
} from './pdfPageRewrite.js';
import {
  readDigitalSignatures, removeArrayRefs, stripTopLevelKey,
} from './writePdfFormFields.js';
import { createConversionState } from './convertTextRegionsToPaths.js';
import { buildNameDests } from '../../pdf/parseOutline.js';

/** Warning emitted when redaction or a text edit drops the PDF structure tree. */
export const STRUCT_TREE_REMOVED_WARNING = 'Redaction removed the document structure tree (tagged-PDF accessibility data), which can embed page text.';

/** @typedef {import('../../containers/fontContainer.js').DocFonts} DocFonts */

/**
 * Rewrite a page dict's /Annots entry without the link annotations whose destination resolves to a dropped page and without `dropObjNums`.
 * An indirect /Annots array is always inlined, even when no annotation is dropped.
 * @param {string} pageText
 * @param {import('../../pdf/objectCache.js').ObjectCache} objCache
 * @param {?Set<number>} keptPageObjNums - Null skips the dropped-page test.
 * @param {?Set<number>} [dropObjNums=null]
 */
export function filterPageAnnots(pageText, objCache, keptPageObjNums, dropObjNums = null) {
  const arrayMatch = /\/Annots\s*\[([\s\S]*?)\]/.exec(pageText);
  const indirectMatch = arrayMatch ? null : /\/Annots\s+(\d+)\s+\d+\s+R/.exec(pageText);

  /** @type {string[]} */
  const refs = [];
  if (arrayMatch) {
    for (const m of arrayMatch[1].matchAll(/(\d+\s+\d+\s+R)/g)) refs.push(m[1]);
  } else if (indirectMatch) {
    const arrayText = objCache.getObjectText(Number(indirectMatch[1]));
    if (!arrayText) return pageText;
    for (const m of arrayText.matchAll(/(\d+\s+\d+\s+R)/g)) refs.push(m[1]);
  } else {
    return pageText;
  }

  const filtered = refs.filter((ref) => {
    const m = /^(\d+)\s+\d+\s+R$/.exec(ref);
    if (!m) return true;
    if (dropObjNums && dropObjNums.has(Number(m[1]))) return false;
    return !keptPageObjNums || !annotLinkTargetsDroppedPage(Number(m[1]), objCache, keptPageObjNums);
  });
  if (filtered.length === refs.length && arrayMatch) return pageText;

  const replacement = filtered.length > 0 ? `/Annots[${filtered.join(' ')}]` : '';
  if (arrayMatch) {
    return pageText.slice(0, arrayMatch.index) + replacement + pageText.slice(arrayMatch.index + arrayMatch[0].length);
  }
  // indirectMatch: replace the indirect ref with an inline (possibly empty) array
  return pageText.slice(0, indirectMatch.index) + replacement + pageText.slice(indirectMatch.index + indirectMatch[0].length);
}

const RESOURCE_KEYS = ['/Font', '/XObject', '/ExtGState'];

/**
 * A page's /Resources dict with its /Font, /XObject and /ExtGState subdicts cut down to the names the page uses.
 * @param {string} pageObjText
 * @param {ObjectCache} objCache
 */
export function prunePageResources(pageObjText, objCache) {
  const resourcesDictText = resolvePageResources(pageObjText, objCache);
  if (!resourcesDictText.startsWith('<<') || !resourcesDictText.endsWith('>>')) return resourcesDictText;

  /** @type {Array<?{body: string, entries: Array<{name: string, valueText: string}>}>} */
  const parsed = [null, null, null];
  const allKept = pruneResourcesDict(resourcesDictText, null, objCache, parsed);
  const declared = parsed.map((sub) => new Set(sub ? sub.entries.map((e) => decodePdfName(e.name)) : []));
  let unmatched = declared[0].size + declared[1].size + declared[2].size;
  if (unmatched === 0) return allKept;

  /** @type {Map<string, ?number>} */
  const xobjectNums = new Map();
  for (const e of parsed[1] ? parsed[1].entries : []) {
    const name = decodePdfName(e.name);
    const m = /^(\d+)\s+\d+\s+R/.exec(e.valueText.trim());
    if (!xobjectNums.has(name)) xobjectNums.set(name, m ? Number(m[1]) : null);
  }

  const used = [new Set(), new Set(), new Set()];
  const visited = new Set();
  /** @type {number[]} */
  const xobjectQueue = [];
  /**
   * @param {number} key - Index into RESOURCE_KEYS.
   * @param {string} rawName
   * @returns {boolean}
   */
  const onUse = (key, rawName) => {
    const name = rawName.includes('#') ? decodePdfName(rawName) : rawName;
    if (!used[key].has(name)) {
      used[key].add(name);
      if (declared[key].has(name) && --unmatched === 0) return true;
    }
    if (key === 1) {
      const objNum = xobjectNums.get(name);
      if (objNum != null && !visited.has(objNum)) { visited.add(objNum); xobjectQueue.push(objNum); }
    }
    return false;
  };

  // A page's content streams are read as one because an operand and its operator can sit in different streams.
  const streams = getPageContentStreams(pageObjText, objCache);
  let allMatched = !!streams && scanResourceOps(streams.join('\n'), onUse);

  // A form XObject resolves a name in its own /Resources first and then in the page's (PDF 32000-1:2008 7.8.3), so a name its content uses counts as used by the page.
  for (let k = 0; k < xobjectQueue.length && !allMatched; k++) {
    const xobjText = objCache.getObjectText(xobjectQueue[k]);
    if (!xobjText || !/\/Subtype\s*\/Form\b/.test(xobjText)) continue;
    let formStreamBytes;
    try { formStreamBytes = objCache.getStreamBytes(xobjectQueue[k]); } catch { formStreamBytes = null; }
    if (formStreamBytes) allMatched = scanResourceOps(bytesToLatin1(formStreamBytes), onUse);
  }

  return allMatched ? allKept : pruneResourcesDict(resourcesDictText, used, objCache, parsed);
}

/**
 * Locate the subdict of a /Resources dict that `key` names, such as /Font.
 * @param {string} resourcesDictBody
 * @param {string} key
 * @param {ObjectCache} objCache
 */
function locateResourceSubdict(resourcesDictBody, key, objCache) {
  const keyIdx = findTopLevelKeyIndex(resourcesDictBody, key);
  if (keyIdx < 0) return null;
  let i = keyIdx + key.length;
  while (i < resourcesDictBody.length && /\s/.test(resourcesDictBody[i])) i++;

  if (resourcesDictBody[i] === '<' && resourcesDictBody[i + 1] === '<') {
    const full = extractDict(resourcesDictBody, i);
    return {
      body: full.slice(2, -2),
      original: resourcesDictBody.slice(keyIdx, i + full.length),
      startInBody: keyIdx,
      endInBody: i + full.length,
    };
  }
  const refMatch = /^(\d+)\s+\d+\s+R/.exec(resourcesDictBody.slice(i));
  if (refMatch) {
    const refObjNum = Number(refMatch[1]);
    const refText = objCache.getObjectText(refObjNum);
    if (!refText) return null;
    const dictStart = refText.indexOf('<<');
    if (dictStart < 0) return null;
    const full = extractDict(refText, dictStart);
    return {
      body: full.slice(2, -2),
      original: resourcesDictBody.slice(keyIdx, i + refMatch[0].length),
      startInBody: keyIdx,
      endInBody: i + refMatch[0].length,
    };
  }
  return null;
}

/**
 * Prune a /Resources dict's /Font, /XObject and /ExtGState subdicts to the names in `used`.
 * Other subdicts pass through unchanged.
 * With `used` null every entry is kept.
 * @param {string} resourcesDictText - Full /Resources dict including outer << >>
 * @param {?Array<Set<string>>} used - Decoded names in use, in the order of RESOURCE_KEYS.
 * @param {ObjectCache} objCache
 * @param {Array<?{body: string, entries: Array<{name: string, valueText: string}>}>} parsed - Each subdict's text and entries as last parsed.
 */
function pruneResourcesDict(resourcesDictText, used, objCache, parsed) {
  let body = resourcesDictText.slice(2, -2);
  RESOURCE_KEYS.forEach((key, k) => {
    const loc = locateResourceSubdict(body, key, objCache);
    if (!loc) return;
    let sub = parsed[k];
    if (!sub || sub.body !== loc.body) {
      sub = { body: loc.body, entries: parseDictEntries(loc.body) };
      parsed[k] = sub;
    }
    const kept = used ? sub.entries.filter((e) => used[k].has(decodePdfName(e.name))) : sub.entries;
    const replacement = kept.length === 0 ? '' : `${key}<<${kept.map((e) => `/${e.name} ${e.valueText}`).join(' ')}>>`;
    body = body.slice(0, loc.startInBody) + replacement + body.slice(loc.endInBody);
  });
  return `<<${body}>>`;
}

/**
 * Replace the page dict's /Resources entry with the given inline dict text.
 * Handles inline, indirect, and absent /Resources forms.
 * @param {string} pageObjText
 * @param {string} newResourcesDictText
 */
export function replacePageResources(pageObjText, newResourcesDictText) {
  const resIdx = pageObjText.indexOf('/Resources');
  if (resIdx < 0) {
    const insertPos = pageObjText.lastIndexOf('>>');
    if (insertPos < 0) return pageObjText;
    return `${pageObjText.slice(0, insertPos)}/Resources ${newResourcesDictText}${pageObjText.slice(insertPos)}`;
  }
  let afterKey = resIdx + '/Resources'.length;
  while (afterKey < pageObjText.length && /\s/.test(pageObjText[afterKey])) afterKey++;
  if (pageObjText[afterKey] === '<' && pageObjText[afterKey + 1] === '<') {
    const full = extractDict(pageObjText, afterKey);
    return `${pageObjText.slice(0, resIdx)}/Resources ${newResourcesDictText}${pageObjText.slice(afterKey + full.length)}`;
  }
  const refMatch = /^(\d+)\s+(\d+)\s+R/.exec(pageObjText.slice(afterKey));
  if (refMatch) {
    return `${pageObjText.slice(0, resIdx)}/Resources ${newResourcesDictText}${pageObjText.slice(afterKey + refMatch[0].length)}`;
  }
  return pageObjText;
}

/**
 * Append a content stream drawing `ops` after a page's existing streams and replace its /Resources inline with `resourcesDictText`.
 * A leading `q` stream and a `Q q` prefix on the new stream clear any graphics state left by the page without popping an empty stack, keeping `ops` in page space.
 * @param {string} pageText
 * @param {string[]} contentsRefs - The page's existing content stream references in order.
 * @param {string} ops
 * @param {string} resourcesDictText
 * @param {() => number} allocObjNum
 * @param {(obj: {objNum: number, content: string | Uint8Array | import('./writePdfStreams.js').PdfBinaryObject}) => void} pushObj
 */
export async function appendPageBake(pageText, contentsRefs, ops, resourcesDictText, allocObjNum, pushObj) {
  const qSaveObjNum = allocObjNum();
  pushObj({ objNum: qSaveObjNum, content: `${qSaveObjNum} 0 obj\n<</Length 2>>\nstream\nq\nendstream\nendobj\n\n` });
  const bakeObjNum = allocObjNum();
  pushObj({ objNum: bakeObjNum, content: await encodeStreamObject(bakeObjNum, `Q\nq\n${ops}Q\n`, { humanReadable: false }) });
  const contents = `/Contents [${[`${qSaveObjNum} 0 R`, ...contentsRefs, `${bakeObjNum} 0 R`].join(' ')}]`;
  const m = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(pageText);
  const closeIdx = pageText.lastIndexOf('>>');
  const withContents = m
    ? `${pageText.slice(0, m.index)}${contents}${pageText.slice(m.index + m[0].length)}`
    : `${pageText.slice(0, closeIdx)}${contents}${pageText.slice(closeIdx)}`;
  return replacePageResources(withContents, resourcesDictText);
}

/**
 * Metadata-sanitization configuration; `opts` overrides the balanced defaults (`defaultSanitizeOpts`).
 * @typedef {{ opts?: ReturnType<typeof import('../../pdf/metadata/sanitizeMetadata.js').defaultSanitizeOpts> }} SanitizeConfig
 */

/**
 * Rebuild a PDF containing only the selected pages, optionally with OCR overlay text.
 * @param {Object} params
 * @param {Uint8Array} params.pdfBytes
 * @param {ObjectCache} params.objCache
 * @param {Object} params.xrefEntries
 * @param {any[]} params.pages
 * @param {number[]} params.pageIndices
 * @param {number} params.startingNextObjNum
 * @param {any[]} [params.ocrArr]
 * @param {?any[]} [params.annotationOcrArr=null] - Real per-page OCR geometry for highlight consolidation.
 *    Falls back to `ocrArr`.
 * @param {any[]} [params.pageMetricsArr]
 * @param {*} [params.pdfFonts]
 * @param {string} [params.textMode]
 * @param {boolean} [params.rotateText]
 * @param {boolean} [params.rotateBackground]
 * @param {number} [params.confThreshHigh]
 * @param {number} [params.confThreshMed]
 * @param {boolean} [params.ligatures]
 * @param {boolean} [params.kerning]
 * @param {number} [params.proofOpacity]
 * @param {boolean} [params.humanReadable=false]
 * @param {Array<Array<Annotation>>} [params.annotationsPages=[]]
 * @param {Array<Set<string>>} [params.liftedAnnotTypesPages=[]] - Per page, the annotation types lifted from the PDF into `annotationsPages`.
 *   Source annotations of those types are dropped on rebuild.
 *   A page without an entry is treated as having lifted every type.
 * @param {Array<?Array<{srcRef: number, bbox: bbox}>>} [params.stampSourcesPages=[]] - Per page, the stamp annotations lifted at import with their original boxes, used to detect deletions.
 * @param {Array<?Array<{srcRef: number, row: AnnotationHighlight}>>} [params.markupSourcesPages=[]] - Per page, the text markup lifted at import with the rows as read.
 * @param {?Array<{ page: number, bbox: [number, number, number, number] }>} [params.convertRegionsToPaths=null]
 * @param {?number[]} [params.convertFullPages=null] - Page indices to flatten (whole-page conversion of visible source text that also runs without overlay text).
 *   Hidden (`Tr 3`) source text stays as text, and is removed only from a page that gets a replacement text layer.
 * @param {boolean} [params.convertBrokenType3ToPaths=false] - Convert glyphs drawn by broken-ToUnicode Type3 fonts to paths on every page.
 * @param {DocFonts} [params.docFonts] - Per-document fonts for the OCR overlay text layer.
 * @param {(message: string) => void} [params.warningHandler]
 * @param {?Array<import('../../objects/outlineObjects.js').OutlineNode>} [params.outline=null] - Bookmark tree with destinations indexed into the output page order.
 * @param {?SanitizeConfig} [params.sanitize=null]
 * @param {?Map<number, Array<[number, number, number, number]>>} [params.redactRegionsByPage=null] - Per-page rects whose content is destructively removed and covered with an opaque black box.
 *    Rects are in the source page's user space.
 * @param {?Map<number, import('../../pdf/pageGeometry.js').RedactFrame>} [params.redactFrameByPage=null]
 * @param {?Map<number, Array<TextPatch>>} [params.textPatchesByPage=null] - Per-page native text edits as byte-range patches of the page's own streams.
 * @param {?Map<number, Array<{rect: [number, number, number, number], sites: Array<{objNum: ?number, rect: [number, number, number, number]}>, tol: number}>>} [params.imageDeleteByPage=null]
 * @param {?Map<number, Array<{rect: [number, number, number, number],
 *    sites: Array<{rect: [number, number, number, number], paint: string, commands: number}>, tol: number}>>} [params.pathDeleteByPage=null]
 * @param {?Map<number, Map<string, number>>} [params.editFontRefsByPage=null] - Per-page font resource entries for the substitute faces the text patches draw with.
 * @param {?Array<{objNum: number, content: string | Uint8Array | import('./writePdfStreams.js').PdfBinaryObject}>} [params.editFontObjects=null]
 *    Pre-embedded edit font objects (allocated by the caller before `startingNextObjNum`).
 * @param {?Object<string, ?string>} [params.docInfo=null] - Document information entries overriding the source's; a null value drops that key.
 * @param {?ReturnType<typeof import('./writePdfFormFields.js').buildFormFieldUpdates>} [params.formFieldUpdates=null]
 *    Replacement widget objects carrying edited form-field values, plus the catalog /AcroForm entry to synthesize when the source has none.
 * @param {boolean} [params.flattenFormFields=false] - Paint each visible widget's current appearance into page content, drop the widget annotations, and omit /AcroForm from the rebuilt catalog.
 * @param {'strip'|'preserve'} [params.signatures='strip'] - How to handle digital signatures on rebuild.
 *    'strip' removes signature dictionaries, signed fields, and /Perms, bakes signed widget appearances into page content unless sanitizing, and updates /SigFlags.
 *    'preserve' leaves signature objects, widgets, and page content unchanged for a later stage.
 */
export async function rebuildPdfSubset({
  pdfBytes, objCache, xrefEntries, pages,
  pageIndices, startingNextObjNum,
  ocrArr, annotationOcrArr = null, pageMetricsArr, pdfFonts,
  textMode, rotateText, rotateBackground,
  confThreshHigh, confThreshMed, ligatures, kerning, proofOpacity,
  humanReadable = false,
  annotationsPages = [],
  liftedAnnotTypesPages = [],
  stampSourcesPages = [],
  markupSourcesPages = [],
  convertRegionsToPaths = null,
  convertFullPages = null,
  convertBrokenType3ToPaths = false,
  docFonts,
  warningHandler,
  outline = null,
  sanitize = null,
  redactRegionsByPage = null,
  redactFrameByPage = null,
  textPatchesByPage = null,
  imageDeleteByPage = null,
  pathDeleteByPage = null,
  editFontRefsByPage = null,
  editFontObjects = null,
  docInfo = null,
  formFieldUpdates = null,
  flattenFormFields = false,
  signatures = 'strip',
}) {
  const overlayEnabled = !!(ocrArr && pageMetricsArr && pdfFonts);
  let nextObjNum = startingNextObjNum;
  const redactByPage = redactRegionsByPage || new Map();
  const textPatches = textPatchesByPage || new Map();
  const imageDeletes = imageDeleteByPage || new Map();
  const pathDeletes = pathDeleteByPage || new Map();
  // The redaction and content-edit machinery lives in the overlay page loop below, so without overlay data the marked content would pass through verbatim.
  if (redactByPage.size > 0 && !overlayEnabled) {
    throw new Error('Cannot apply redactions: rebuild was invoked without page overlay data.');
  }
  if (imageDeletes.size > 0 && !overlayEnabled) {
    throw new Error('Cannot apply image deletions: rebuild was invoked without page overlay data.');
  }
  if (pathDeletes.size > 0 && !overlayEnabled) {
    throw new Error('Cannot apply path deletions: rebuild was invoked without page overlay data.');
  }
  if (textPatches.size > 0 && !overlayEnabled) {
    throw new Error('Cannot apply text edits: rebuild was invoked without page overlay data.');
  }
  if (flattenFormFields && !overlayEnabled) {
    throw new Error('Cannot flatten form fields: rebuild was invoked without page overlay data.');
  }

  let sanitizeState = null;
  if (sanitize) {
    let imageMap = new Map();
    try { for (const [n, meta] of Object.entries(extractImages(pdfBytes) || {})) imageMap.set(Number(n), meta.filter || null); } catch { imageMap = new Map(); }
    sanitizeState = { imageFilter: (n) => imageMap.get(n) || null, ocgCounter: { n: 0 } };
  }

  // The rebuilt catalog is written from scratch, so document-level keys survive only by being listed here.
  /** @type {Array<{ name: string, valueText: string, tracing: string }>} */
  let catalogKeep = [];
  const rootNum0 = findRootObjNum(pdfBytes);
  const catText0 = rootNum0 != null ? objCache.getObjectText(rootNum0) : null;
  const catStart0 = catText0 ? catText0.indexOf('<<') : -1;
  const catBody0 = catStart0 !== -1 ? extractDict(catText0, catStart0).slice(2, -2) : '';
  const identityPages = pageIndices.length === pages.length && pageIndices.every((v, i) => v === i);
  const sigs = signatures === 'strip' && catText0 ? readDigitalSignatures(objCache, catText0, pages) : null;
  const signedWidgetObjNums = new Set(sigs ? sigs.signedFields.flatMap((f) => f.widgetObjNums) : []);
  /** Object numbers the signature removal keeps out of the output and out of the reference walk. */
  const sigExclude = new Set();
  if (sigs) {
    for (const d of sigs.dicts) if (d.objNum != null) sigExclude.add(d.objNum);
    if (sigs.perms?.objNum != null) sigExclude.add(sigs.perms.objNum);
    for (const f of sigs.signedFields) {
      sigExclude.add(f.fieldObjNum);
      for (const w of f.widgetObjNums) sigExclude.add(w);
    }
  }
  if (catBody0) {
    catalogKeep = catalogKeepEntries(catBody0, sanitize?.opts || {});
    if (!sanitize) {
      const xmpEntry = parseDictEntries(catBody0).find((e) => e.name === 'Metadata');
      if (xmpEntry) catalogKeep.push({ name: 'Metadata', valueText: xmpEntry.valueText, tracing: xmpEntry.valueText });
    }
    const labelsEntry = identityPages ? undefined : catalogKeep.find((k) => k.name === 'PageLabels');
    if (labelsEntry) {
      const ranges = readPageLabelRanges(objCache, catBody0);
      if (ranges) {
        labelsEntry.valueText = pageLabelsTree(pageIndices.filter((i) => i >= 0 && i < pages.length).map((i) => pageLabelAt(ranges, i)));
        labelsEntry.tracing = '';
      } else {
        catalogKeep = catalogKeep.filter((k) => k !== labelsEntry);
      }
    }
    // On a full identity subset with no supplied outline, the source /Outlines' /Dest refs still resolve (kept pages keep their object numbers), so carry it forward verbatim.
    // A subset or reorder rebuilds bookmarks from the remapped `outline` instead (buildOutlineObjects below).
    if (identityPages && !outline) {
      const outlinesEntry = parseDictEntries(catBody0).find((e) => e.name === 'Outlines');
      const outlineRef = outlinesEntry && outlinesEntry.valueText.trim();
      if (outlineRef && /^\d+\s+\d+\s+R$/.test(outlineRef)) {
        catalogKeep.push({ name: 'Outlines', valueText: outlineRef, tracing: outlineRef });
      }
    }
  }

  const infoBody = sanitize ? null : buildInfoDictBody(readSourceInfoBody(pdfBytes, objCache), docInfo);
  const { id0Hex: sourceId0Hex } = parseTrailerInfo(pdfBytes, findXrefOffset(pdfBytes));

  // The structure tree can duplicate page text in /ActualText, so carrying it over would expose redacted or pre-edit text.
  if ((redactByPage.size > 0 || textPatches.size > 0)
    && catalogKeep.some((k) => k.name === 'StructTreeRoot' || k.name === 'MarkInfo')) {
    catalogKeep = catalogKeep.filter((k) => k.name !== 'StructTreeRoot' && k.name !== 'MarkInfo');
    if (typeof warningHandler === 'function') {
      warningHandler(STRUCT_TREE_REMOVED_WARNING);
    }
  }

  const regionsByPage = new Map();
  if (convertRegionsToPaths) {
    for (const r of convertRegionsToPaths) {
      if (!regionsByPage.has(r.page)) regionsByPage.set(r.page, []);
      regionsByPage.get(r.page).push(r.bbox);
    }
  }
  // Pages listed in `convertFullPages` are flattened (whole-page text-to-paths).
  const fullPageSet = new Set(convertFullPages || []);
  const conversionState = (regionsByPage.size > 0 || convertBrokenType3ToPaths || redactByPage.size > 0
    || textPatches.size > 0 || imageDeletes.size > 0 || pathDeletes.size > 0)
    ? createConversionState() : null;

  const { pageTreeObjNums } = collectPageTreeObjNums(objCache);

  /** @type {Set<number>} */
  const keptPageObjNums = new Set();
  for (const i of pageIndices) {
    if (i >= 0 && i < pages.length) keptPageObjNums.add(pages[i].objNum);
  }

  // With no annotations supplied (a raw-bytes utility call), nothing re-emits links, so both stay null and source /Link objects pass through untouched.
  /** @type {?Array<number|undefined>} */
  let linkPageObjNums = null;
  /** @type {?{ nameDests: Map<string, string>, objNumToIndex: Map<number, number> }} */
  let linkDestInfo = null;
  if (annotationsPages.length > 0) {
    const keptIdx = new Set(pageIndices);
    linkPageObjNums = pages.map((p, idx) => (keptIdx.has(idx) ? p.objNum : undefined));
    const rootNumLink = findRootObjNum(pdfBytes);
    const catTextLink = (rootNumLink != null && objCache.getObjectText(rootNumLink)) || '';
    linkDestInfo = { nameDests: buildNameDests(objCache, catTextLink), objNumToIndex: new Map(pages.map((p, idx) => [p.objNum, idx])) };
  }

  // Assign new object numbers for catalog and pages root
  const catalogObjNum = nextObjNum++;
  const pagesRootObjNum = nextObjNum++;
  const infoObjNum = infoBody ? nextObjNum++ : 0;

  /** @type {Set<PdfFontInfo>} */
  const pdfFontsUsed = new Set();

  /** @type {Array<{objNum: number, content: string | Uint8Array | import('./writePdfStreams.js').PdfBinaryObject}>} */
  const allOutputObjects = [];
  const allocObjNum = () => nextObjNum++;
  /** @param {{objNum: number, content: string | Uint8Array | import('./writePdfStreams.js').PdfBinaryObject}} obj */
  const pushOutputObj = (obj) => allOutputObjects.push(obj);

  /** @type {Map<number, string>} */
  const replacementPageTexts = new Map();
  /** The `/Resources` dict text written for each kept page, by page object number. @type {Map<number, string>} */
  const outputResourcesByPage = new Map();

  // Appearance streams the flatten bake references, so synthesized ones still ship when the widgets that owned them do not.
  /** @type {Set<number>} */
  const bakedApObjNums = new Set();
  /** @type {Set<number>} */
  const patchSubtypeApObjNums = new Set();

  // Generate overlay content for each kept page that has OCR data (only if overlay enabled)
  if (overlayEnabled) {
    for (const i of pageIndices) {
      if (i >= pages.length) continue;

      const pageInfo = pages[i];
      const pageObj = ocrArr?.[i];
      const pixelDims = pageMetricsArr[i].dims ? unroundedPageDims(pageMetricsArr[i].dims, pageGeometry(pageInfo)) : undefined;
      const pageAnnotations = annotationsPages[i] || [];

      // pixelDims is the rasterised CropBox region; scale and translate the overlay relative
      // to CropBox so it lands inside the visible area on pages where MediaBox is larger.
      const overlayBox = pageInfo.cropBox || pageInfo.mediaBox;
      // Box corners may be stored in either order, so use absolute size and a lower-left origin.
      const baseWidth = Math.abs(overlayBox[2] - overlayBox[0]);
      const baseHeight = Math.abs(overlayBox[3] - overlayBox[1]);
      const scaleX = pixelDims ? baseWidth / pixelDims.width : 1;
      const scaleY = pixelDims ? baseHeight / pixelDims.height : 1;
      const tx = Math.min(overlayBox[0], overlayBox[2]);
      const ty = Math.min(overlayBox[1], overlayBox[3]);
      // rotScale is cross-axis because a quarter-turn /Rotate page's pixelDims have swapped axes relative to the box.
      const pageRotate = ((((pageInfo.rotate || 0) % 360) + 360) % 360);
      const rotScale = pixelDims ? baseWidth / pixelDims.height : 1;

      const fillResult = await buildFillItemOps({
        pageAnnotations, pixelDims: pixelDims || null, allocObjNum, pushObj: pushOutputObj, humanReadable, warningHandler,
      });

      // The replacement bypasses sanitization of referenced objects below, so it strips the reviewer's identity itself.
      const stampEdits = pixelDims ? pageStampEdits({
        objCache,
        pageInfo,
        pageAnnotations,
        liftedStamps: stampSourcesPages[i] ?? null,
        toRect: (b) => pageRectToContentRect(b, pixelDims, overlayBox, pageRotate),
        sanitize: !!sanitize,
        warningHandler,
      }) : { replacements: [], dropObjNums: new Set() };
      for (const r of stampEdits.replacements) allOutputObjects.push(r);
      const hasStampDrops = stampEdits.dropObjNums.size > 0;

      const fillTextActive = pageAnnotations.some((a) => a.type === 'freetext' && isFillTextRow(a));

      let textContentObjStr = '';
      let fillTextObjStr = '';
      /** @type {Set<PdfFontInfo>} */
      let pageFontsUsed = new Set();
      if (pageObj && pageObj.lines.length > 0) {
        const angle = pageMetricsArr[i].angle || 0;
        // Fill-text lines are re-emitted as a visible stream below, so keeping them in the main layer would make the text extract twice.
        const mainPage = fillTextActive ? { ...pageObj, lines: pageObj.lines.filter((l) => !isFillTextLine(l)) } : pageObj;
        if (mainPage.lines.length > 0) {
          const res = await ocrPageToPDFStream(
            mainPage, pixelDims, pdfFonts, /** @type {'ebook'|'eval'|'proof'|'invis'} */ (textMode), angle, docFonts,
            rotateText, rotateBackground, confThreshHigh, confThreshMed, { ligatures, kerning },
          );
          textContentObjStr = res.textContentObjStr || '';
          pageFontsUsed = res.pdfFontsUsed;
        }
      }
      // /GSF resets fill alpha in case a proof/eval-mode main layer's ExtGState precedes it.
      if (fillTextActive && pageObj && pixelDims) {
        const fillLines = pageObj.lines.filter((l) => isFillTextLine(l));
        if (fillLines.length > 0) {
          const res = await ocrPageToPDFStream(
            { ...pageObj, lines: fillLines }, pixelDims, pdfFonts, 'ebook', 0, docFonts,
            false, false, confThreshHigh, confThreshMed, { ligatures, kerning },
          );
          if (res.textContentObjStr) {
            fillTextObjStr = `/GSF gs\n${res.textContentObjStr}`;
            for (const f of res.pdfFontsUsed) pageFontsUsed.add(f);
          }
        }
      }

      /** @type {?Array<[number, number, number, number]>} */
      const redactRects = redactByPage.get(i) || null;
      /** @param {[number, number, number, number]} rect */
      const underRedaction = (rect) => !!redactRects && redactRects.some((r) => Math.min(rect[0], rect[2]) < r[2] && Math.max(rect[0], rect[2]) > r[0]
        && Math.min(rect[1], rect[3]) < r[3] && Math.max(rect[1], rect[3]) > r[1]);
      // Flattening bakes each visible widget's current normal appearance into page content at its /Rect, so the printed look survives while the interactive field is removed below.
      /** @type {?{ops: string, xobjRefs: Map<string, number>, dropObjNums: Set<number>}} */
      let widgetBake = null;
      if (flattenFormFields) {
        const { widgets } = extractPdfAnnotations(objCache, pageInfo.objText);
        if (widgets.length > 0) {
          const xobjRefs = new Map();
          const dropObjNums = new Set();
          let ops = '';
          for (const w of widgets) {
            dropObjNums.add(w.objNum);
            // Hidden / NoView widgets are removed without painting, matching how they display.
            if (w.flags & 2 || w.flags & 32) continue;
            // A signed widget's appearance can carry the signer's identity, which a sanitized copy must not keep.
            if (sanitize && signedWidgetObjNums.has(w.objNum)) continue;
            let apNum = w.apRef;
            const repl = formFieldUpdates?.replacements.get(w.objNum);
            if (repl) {
              if (w.ft === 'Btn') {
                const asM = /\/AS\s*\/([^\s/<>[\]()]+)/.exec(repl);
                const state = asM ? asM[1].replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : null;
                const nM = /\/AP\s*<<\s*\/N\s*<<([^>]*)>>/.exec(repl);
                const states = nM
                  ? Object.fromEntries([...nM[1].matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)]
                    .map((m) => [m[1].replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), Number(m[2])]))
                  : w.apStates;
                apNum = state != null && states && states[state] != null ? states[state] : null;
              } else {
                const apM = /\/AP\s*<<\s*\/N\s+(\d+)\s+\d+\s+R\s*>>/.exec(repl);
                if (apM) {
                  apNum = Number(apM[1]);
                } else if (typeof warningHandler === 'function') {
                  warningHandler(`The value of form field "${w.name}" cannot be drawn by the appearance synthesizer, so the flattened page keeps the field's previous appearance.`);
                }
              }
            }
            if (apNum == null) continue;
            // A widget under a redaction rect is removed without baking, since its appearance can carry redacted content.
            if (underRedaction(w.rect)) continue;
            let apText = objCache.getObjectText(apNum);
            // A synthesized appearance lives in formFieldUpdates.newObjects rather than the source file.
            if (!apText) apText = formFieldUpdates?.newObjects.find((o) => o.objNum === apNum && typeof o.content === 'string')?.content ?? null;
            if (!apText) continue;
            const op = appearanceBakeOp(apText, w.rect, `WgtAP${apNum}`);
            if (!op) continue;
            xobjRefs.set(`WgtAP${apNum}`, apNum);
            bakedApObjNums.add(apNum);
            if (!/\/Subtype\s*\/Form\b/.test(apText)) patchSubtypeApObjNums.add(apNum);
            ops += op;
          }
          widgetBake = { ops, xobjRefs, dropObjNums };
        }
      } else if (signedWidgetObjNums.size > 0) {
        const signedHere = extractPdfAnnotations(objCache, pageInfo.objText).widgets.filter((w) => signedWidgetObjNums.has(w.objNum));
        if (signedHere.length > 0) {
          const xobjRefs = new Map();
          const dropObjNums = new Set();
          let ops = '';
          for (const w of signedHere) {
            dropObjNums.add(w.objNum);
            if (sanitize || w.flags & 2 || w.flags & 32 || w.apRef == null || underRedaction(w.rect)) continue;
            const apText = objCache.getObjectText(w.apRef);
            if (!apText) continue;
            const op = appearanceBakeOp(apText, w.rect, `SigAP${w.apRef}`);
            if (!op) continue;
            xobjRefs.set(`SigAP${w.apRef}`, w.apRef);
            bakedApObjNums.add(w.apRef);
            if (!/\/Subtype\s*\/Form\b/.test(apText)) patchSubtypeApObjNums.add(w.apRef);
            ops += op;
          }
          widgetBake = { ops, xobjRefs, dropObjNums };
        }
      }
      const hasWidgetBake = !!widgetBake;

      const hasText = textContentObjStr && textContentObjStr.length > 0;
      // Sanitization writes every markup from its row, because the source annotation holds its author's name and dates.
      // On a redacted page, `buildReplacementPageDict` drops source annotations under redaction rects by its own test, so surviving markups must be written from rows.
      /** @type {Map<Annotation, number>} */
      const keptMarkup = sanitize || redactByPage.has(i) ? new Map() : rowsLeftToSource(pageAnnotations, markupSourcesPages[i], pageInfo.objText, objCache);
      const keptMarkupObjNums = new Set(keptMarkup.values());
      // Redact marks and fill & sign items reach the output as page content, and a stamp annotation row edits its source object in place, so none is an annotation to write.
      const hasAnnots = pageAnnotations.some((a) => a.type !== 'redact' && a.type !== 'ink' && a.type !== 'scribeFillSignImage' && a.type !== 'stamp'
        && !(a.type === 'freetext' && isFillTextRow(a)) && !keptMarkup.has(a));
      const hasFill = !!fillResult || !!fillTextObjStr;
      // Region conversion (`convertRegionsToPaths`), full-page flatten, and broken-Type3 all convert text to paths without an overlay text layer, so this gate must stay independent of `hasText`.
      const hasConvert = convertBrokenType3ToPaths || fullPageSet.has(i) || regionsByPage.has(i);
      const hasRedact = redactByPage.has(i);
      const hasTextEdits = textPatches.has(i);
      const hasImageDeletes = imageDeletes.has(i);
      const hasPathDeletes = pathDeletes.has(i);
      const hasSourceAnnotsToDrop = annotationsPages.length > 0 && pageHasSourceAnnotsToDrop(pageInfo.objText, objCache, linkDestInfo, keptMarkupObjNums, liftedAnnotTypesPages[i] ?? null);
      if (!hasText && !hasAnnots && !hasConvert && !hasRedact && !hasTextEdits && !hasImageDeletes && !hasPathDeletes && !hasFill && !hasWidgetBake
        && !hasSourceAnnotsToDrop && !hasStampDrops) continue;

      /** @type {string[]|null} */
      let newContentsArray = null;
      /** @type {number|null} */
      let resourcesObjNum = null;
      /** @type {?string} */
      let pageResourcesTraceStr = null;

      if (hasText || hasConvert || hasRedact || hasTextEdits || hasImageDeletes || hasPathDeletes || hasFill || hasWidgetBake) {
        for (const font of pageFontsUsed) pdfFontsUsed.add(font);

        const existingContentsRefs = parseExistingContents(pageInfo.objText, objCache);
        const stripConvertResult = await rewriteContentsStripAndConvert({
          existingContentsRefs,
          pageObjText: pageInfo.objText,
          bboxes: regionsByPage.get(i) || null,
          conversionState,
          objCache,
          allocObjNum,
          pushObj: pushOutputObj,
          humanReadable,
          convertBrokenType3ToPaths,
          redactBboxes: redactByPage.get(i) || null,
          redactFrame: redactFrameByPage?.get(i) || null,
          imageDeletes: imageDeletes.get(i) || null,
          pathDeletes: pathDeletes.get(i) || null,
          textPatches: textPatches.get(i) || null,
          editFontRefs: editFontRefsByPage?.get(i) || null,
          stripInvisibleText: !!hasText,
        });

        // When broken-Type3 conversion is the only reason this page is here and nothing changed,
        // leave it for the copy-through loop rather than rewrite it.
        const convertChanged = stripConvertResult.refs !== existingContentsRefs
          || stripConvertResult.xobjEntries.size > 0;
        if (!hasText && !hasAnnots && !convertChanged && !hasRedact && !hasFill && !hasWidgetBake && !hasSourceAnnotsToDrop && !hasStampDrops) continue;

        if (hasText || hasFill) {
          const qSaveStr = 'q\n';
          const qSaveObjNum = nextObjNum++;
          allOutputObjects.push({ objNum: qSaveObjNum, content: `${qSaveObjNum} 0 obj\n<</Length ${qSaveStr.length}>>\nstream\n${qSaveStr}endstream\nendobj\n\n` });

          // The text stream is in the post-rotation display frame while the page keeps its source /Rotate.
          let overlayCm = `${scaleX} 0 0 ${scaleY} ${tx} ${ty}`;
          if (pageRotate === 90 || pageRotate === 270) {
            const rotScaleY = pixelDims ? baseHeight / pixelDims.width : 1;
            overlayCm = pageRotate === 90
              ? `0 ${rotScaleY} ${-rotScale} 0 ${tx + baseWidth} ${ty}`
              : `0 ${-rotScaleY} ${rotScale} 0 ${tx} ${ty + baseHeight}`;
          } else if (pageRotate === 180) {
            overlayCm = `${-scaleX} 0 0 ${-scaleY} ${tx + baseWidth} ${ty + baseHeight}`;
          }
          const qOverlayStr = `Q\nq ${overlayCm} cm\n${textContentObjStr}${fillTextObjStr}${fillResult ? fillResult.ops : ''}Q\n`;
          const qOverlayObjNum = nextObjNum++;
          allOutputObjects.push({ objNum: qOverlayObjNum, content: await encodeStreamObject(qOverlayObjNum, qOverlayStr, { humanReadable }) });

          newContentsArray = [
            `${qSaveObjNum} 0 R`,
            ...stripConvertResult.refs,
            `${qOverlayObjNum} 0 R`,
          ];
        } else {
          newContentsArray = [...stripConvertResult.refs];
        }

        // Whether the streams so far leave the graphics state at the page default.
        // The overlay sandwich ends at base, while raw source refs can leave dangling saves.
        let contentAtBaseState = !!(hasText || hasFill);

        if (widgetBake && widgetBake.ops) {
          if (!contentAtBaseState) {
            const qSaveStr = 'q\n';
            const qSaveObjNum = nextObjNum++;
            allOutputObjects.push({ objNum: qSaveObjNum, content: `${qSaveObjNum} 0 obj\n<</Length ${qSaveStr.length}>>\nstream\n${qSaveStr}endstream\nendobj\n\n` });
            newContentsArray.unshift(`${qSaveObjNum} 0 R`);
          }
          const bakeStr = `${contentAtBaseState ? 'q\n' : 'Q\nq\n'}${widgetBake.ops}Q\n`;
          const bakeObjNum = nextObjNum++;
          allOutputObjects.push({ objNum: bakeObjNum, content: await encodeStreamObject(bakeObjNum, bakeStr, { humanReadable }) });
          newContentsArray.push(`${bakeObjNum} 0 R`);
          contentAtBaseState = true;
        }

        // Paint the redaction boxes as the LAST content stream so they cover everything.
        // The content itself is removed from the streams above; the box is the visible marking.
        // Without an overlay text stream there is no balancing q/Q pair around the original content,
        // so the box stream leads with a Q against a fresh q prepended here, the same neutralization the overlay uses for its own text.
        if (hasRedact) {
          if (!contentAtBaseState) {
            const qSaveStr = 'q\n';
            const qSaveObjNum = nextObjNum++;
            allOutputObjects.push({ objNum: qSaveObjNum, content: `${qSaveObjNum} 0 obj\n<</Length ${qSaveStr.length}>>\nstream\n${qSaveStr}endstream\nendobj\n\n` });
            newContentsArray.unshift(`${qSaveObjNum} 0 R`);
          }
          const fmtN = (v) => String(Math.round(v * 10000) / 10000);
          let boxStr = contentAtBaseState ? 'q\n0 g\n' : 'Q\nq\n0 g\n';
          // A zero-width or zero-height rect fills nothing on Canvas and at most a 1-device-pixel hairline in PDF.
          const [px, py] = redactFrameByPage?.get(i)?.pixel || [0, 0];
          for (const [bx0, by0, bx1, by1] of redactByPage.get(i)) {
            boxStr += `${fmtN(bx0)} ${fmtN(by0)} ${fmtN(Math.max(bx1 - bx0, px))} ${fmtN(Math.max(by1 - by0, py))} re f\n`;
          }
          boxStr += 'Q\n';
          const boxObjNum = nextObjNum++;
          allOutputObjects.push({ objNum: boxObjNum, content: await encodeStreamObject(boxObjNum, boxStr, { humanReadable }) });
          newContentsArray.push(`${boxObjNum} 0 R`);
        }

        // A name the page never draws would carry its object into the output, such as the original of an image redacted on another page.
        let existingResourcesStr = prunePageResources(pageInfo.objText, objCache);
        // The original forms still hold the removed text.
        // Any name left in /XObject keeps them referenced, so they ship in the output.
        if ((hasRedact || hasTextEdits || hasImageDeletes || hasPathDeletes) && stripConvertResult.redactedFormNames && stripConvertResult.redactedFormNames.size > 0
          && existingResourcesStr && existingResourcesStr.startsWith('<<')) {
          const resBody = existingResourcesStr.slice(2, -2);
          const loc = locateResourceSubdict(resBody, '/XObject', objCache);
          if (loc) {
            const kept = parseDictEntries(loc.body).filter((e) => !stripConvertResult.redactedFormNames.has(e.name));
            const inner = kept.map((e) => `/${e.name} ${e.valueText}`).join(' ');
            existingResourcesStr = `<<${resBody.slice(0, loc.startInBody)}/XObject<<${inner}>>${resBody.slice(loc.endInBody)}>>`;
          }
        }
        let overlayFontsStr = '';
        for (const font of pageFontsUsed) {
          overlayFontsStr += `${font.name} ${font.objN} 0 R\n`;
        }
        const pageEditFonts = editFontRefsByPage?.get(i);
        if (pageEditFonts) {
          for (const [name, objN] of pageEditFonts) overlayFontsStr += `${name} ${objN} 0 R\n`;
        }
        let overlayXObjectsStr = '';
        for (const [tag, objN] of stripConvertResult.xobjEntries) {
          overlayXObjectsStr += `/${tag} ${objN} 0 R\n`;
        }
        if (stripConvertResult.formClones) {
          for (const [name, objN] of stripConvertResult.formClones) {
            overlayXObjectsStr += `/${name} ${objN} 0 R\n`;
          }
        }
        if (fillResult) overlayXObjectsStr += fillResult.xobjEntriesStr;
        if (widgetBake) {
          for (const [tag, objN] of widgetBake.xobjRefs) overlayXObjectsStr += `/${tag} ${objN} 0 R\n`;
        }
        const overlayExtGStateStr = (hasText && ['proof', 'eval'].includes(textMode) ? `/GSO1 <</ca ${proofOpacity}>>` : '')
          + (fillTextObjStr ? '/GSF <</ca 1 /CA 1>>' : '');
        const mergedResourcesStr = mergeResources(existingResourcesStr, overlayFontsStr, overlayExtGStateStr, objCache, overlayXObjectsStr);

        resourcesObjNum = nextObjNum++;
        allOutputObjects.push({ objNum: resourcesObjNum, content: `${resourcesObjNum} 0 obj\n${mergedResourcesStr}\nendobj\n\n` });
        pageResourcesTraceStr = mergedResourcesStr;
      } else {
        // A page rewritten for its annotations alone gets pruned resources as well, so a name it never draws carries nothing into the output.
        pageResourcesTraceStr = prunePageResources(pageInfo.objText, objCache);
        resourcesObjNum = nextObjNum++;
        allOutputObjects.push({ objNum: resourcesObjNum, content: `${resourcesObjNum} 0 obj\n${pageResourcesTraceStr}\nendobj\n\n` });
      }

      /** @type {string[]} */
      let extraAnnotRefs = [];
      if (hasAnnots) {
        const outputDims = { width: baseWidth, height: baseHeight };
        // `type == null` is a legacy highlight (UI/consolidated annots omit `type`).
        // 'redact' must never be emitted as an annotation; marks are applied destructively instead.
        const highlightAnns = pageAnnotations.filter((a) => (a.type == null || TEXT_MARKUP_ANNOT_TYPES.has(a.type)) && !keptMarkup.has(a));
        const transformed = upgradeTextMarkupRows(highlightAnns, annotationOcrArr?.[i] || pageObj, docFonts)
          .map((a) => overlayAnnotationBbox(a, pixelDims || null, overlayBox, pageRotate));
        const { objectTexts, annotRefs } = buildHighlightAnnotObjects(transformed, nextObjNum, outputDims, warningHandler, !!sanitize);
        for (const t of objectTexts) allOutputObjects.push({ objNum: nextObjNum++, content: t });
        const shapeAnns = pageAnnotations.filter((a) => SHAPE_ANNOT_TYPES.has(a.type))
          .map((a) => overlayAnnotationBbox(a, pixelDims || null, overlayBox, pageRotate));
        const shapes = buildShapeAnnotObjects(shapeAnns, nextObjNum, outputDims, warningHandler, !!sanitize);
        for (const t of shapes.objectTexts) allOutputObjects.push({ objNum: nextObjNum++, content: t });
        const freeTextAnns = pageAnnotations.filter((a) => a.type === 'freetext' && !isFillTextRow(a))
          .map((a) => overlayAnnotationBbox(a, pixelDims || null, overlayBox, pageRotate));
        const ft = buildFreeTextAnnotObjects(freeTextAnns, nextObjNum, outputDims, warningHandler, !!sanitize);
        for (const t of ft.objectTexts) allOutputObjects.push({ objNum: nextObjNum++, content: t });
        const textAnns = pageAnnotations.filter((a) => a.type === 'text')
          .map((a) => overlayAnnotationBbox(a, pixelDims || null, overlayBox, pageRotate, pageMetricsArr[i].rotation || 0));
        const textAnnots = buildTextAnnotObjects(textAnns, nextObjNum, outputDims, warningHandler, !!sanitize);
        for (const t of textAnnots.objectTexts) allOutputObjects.push({ objNum: nextObjNum++, content: t });
        const linkAnns = pageAnnotations.filter((a) => a.type === 'link')
          .map((a) => overlayAnnotationBbox(a, pixelDims || null, overlayBox, pageRotate));
        const linkAnnots = buildLinkAnnotObjects(linkAnns, nextObjNum, outputDims, linkPageObjNums || [], warningHandler);
        for (const t of linkAnnots.objectTexts) allOutputObjects.push({ objNum: nextObjNum++, content: t });
        extraAnnotRefs = [...annotRefs, ...shapes.annotRefs, ...ft.annotRefs, ...textAnnots.annotRefs, ...linkAnnots.annotRefs];
      }

      const dropAnnotObjNums = widgetBake || hasStampDrops ? new Set([...(widgetBake ? widgetBake.dropObjNums : []), ...stampEdits.dropObjNums]) : null;
      const newPageObj = buildReplacementPageDict(pageInfo.objNum, pageInfo.objText, newContentsArray, resourcesObjNum, pagesRootObjNum,
        extraAnnotRefs, objCache, keptPageObjNums, pageMetricsArr[i].rotation || 0, redactByPage.get(i) || null, linkDestInfo,
        dropAnnotObjNums, keptMarkupObjNums, liftedAnnotTypesPages[i] ?? null);
      allOutputObjects.push({ objNum: pageInfo.objNum, content: newPageObj });

      // The rebuilt resources text rides along because the trace resolves refs only against the original file and would otherwise never reach the original fonts/xobjects the page still needs.
      replacementPageTexts.set(pageInfo.objNum, pageResourcesTraceStr ? `${newPageObj}\n${pageResourcesTraceStr}` : newPageObj);
      outputResourcesByPage.set(pageInfo.objNum, pageResourcesTraceStr || prunePageResources(pageInfo.objText, objCache));
    }

    for (const pdfFont of pdfFontsUsed) {
      const objStrArr = await createEmbeddedFontType0({
        font: pdfFont.opentype,
        firstObjIndex: pdfFont.objN,
        humanReadable,
        toUnicodeOverride: pdfFont.toUnicodeOverride,
        widthScale: pdfFont.widthScale || 1,
        baseDescriptorObjN: pdfFont.baseDescriptorObjN,
        baseToUnicodeObjN: pdfFont.baseToUnicodeObjN,
      });
      // A variant block has null slots (the base's shared FontDescriptor/FontFile/ToUnicode).
      // Skip them so only real objects are written, leaving the gaps to be free-filled by the rebuilt xref.
      for (let j = 0; j < objStrArr.length; j++) {
        const obj = objStrArr[j];
        if (obj) allOutputObjects.push({ objNum: pdfFont.objN + j, content: obj });
      }
    }
    if (editFontObjects) for (const o of editFontObjects) allOutputObjects.push(o);
  }

  /** @type {Map<number, string>} */
  const rewrittenPageTexts = new Map();
  for (const i of pageIndices) {
    if (i >= pages.length) continue;
    const pageInfo = pages[i];
    if (replacementPageTexts.has(pageInfo.objNum)) continue;

    // Must run before composePageRotation, which takes the base /Rotate from the page itself because the new root carries none.
    let pageText = writeInheritedPageAttrs(pageInfo.objText, pageInfo);

    if (/\/Parent\s+\d+\s+\d+\s+R/.test(pageText)) {
      pageText = pageText.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${pagesRootObjNum} 0 R`);
    }

    const prunedRes = prunePageResources(pageInfo.objText, objCache);
    pageText = replacePageResources(pageText, prunedRes);
    let pageResources = prunedRes;
    const signedHere = signedWidgetObjNums.size > 0 ? extractPdfAnnotations(objCache, pageInfo.objText).widgets.filter((w) => signedWidgetObjNums.has(w.objNum)) : [];
    pageText = filterPageAnnots(pageText, objCache, keptPageObjNums, signedHere.length > 0 ? new Set(signedHere.map((w) => w.objNum)) : null);
    if (signedHere.length > 0 && !sanitize) {
      let ops = '';
      let xobjectEntries = '';
      for (const w of signedHere) {
        if (w.flags & 2 || w.flags & 32 || w.apRef == null) continue;
        const apText = objCache.getObjectText(w.apRef);
        if (!apText) continue;
        const op = appearanceBakeOp(apText, w.rect, `SigAP${w.apRef}`);
        if (!op) continue;
        ops += op;
        xobjectEntries += `/SigAP${w.apRef} ${w.apRef} 0 R\n`;
        bakedApObjNums.add(w.apRef);
        if (!/\/Subtype\s*\/Form\b/.test(apText)) patchSubtypeApObjNums.add(w.apRef);
      }
      if (ops) {
        pageResources = mergeResources(prunedRes, '', '', objCache, xobjectEntries);
        pageText = await appendPageBake(pageText, parseExistingContents(pageInfo.objText, objCache), ops, pageResources, allocObjNum, pushOutputObj);
      }
    }
    outputResourcesByPage.set(pageInfo.objNum, pageResources);
    if (pageMetricsArr?.[i]?.rotation) pageText = composePageRotation(pageText, pageMetricsArr[i].rotation, objCache);

    if (sanitize) pageText = sanitizePageDictText(pageText);
    rewrittenPageTexts.set(pageInfo.objNum, pageText);
    allOutputObjects.push({ objNum: pageInfo.objNum, content: `${pageInfo.objNum} 0 obj\n${pageText}\nendobj\n\n` });
  }

  // An appearance stream may omit /Subtype, which readers tolerate for an annotation appearance but not for a page-content XObject.
  for (const apNum of patchSubtypeApObjNums) {
    const entry = xrefEntries[apNum];
    if (!entry || entry.type !== 1) continue;
    const raw = copyRawObjectBytes(pdfBytes, objCache, entry, apNum);
    if (!raw) continue;
    const dictStart = bytesToLatin1(raw).indexOf('<<');
    if (dictStart === -1) continue;
    const insert = '/Subtype/Form';
    const patched = new Uint8Array(raw.length + insert.length);
    patched.set(raw.subarray(0, dictStart + 2), 0);
    for (let ci = 0; ci < insert.length; ci++) patched[dictStart + 2 + ci] = insert.charCodeAt(ci);
    patched.set(raw.subarray(dictStart + 2), dictStart + 2 + insert.length);
    allOutputObjects.push({ objNum: apNum, content: patched });
  }

  const tracingTexts = [];
  for (const i of pageIndices) {
    if (i >= pages.length) continue;
    const rewritten = rewrittenPageTexts.get(pages[i].objNum);
    // Walking the original page dict for a replaced page would copy dropped content streams and annotations into the output as orphans.
    tracingTexts.push(rewritten || replacementPageTexts.get(pages[i].objNum) || pages[i].objText);
  }
  // Form clones created for redaction reference fonts/images the original (untraced) form dicts used to reach, so their generated dict texts stand in for those originals here.
  if (conversionState && Array.isArray(conversionState.redactTraceTexts)) {
    for (const t of conversionState.redactTraceTexts) tracingTexts.push(t);
  }

  /** The annotation object numbers a page dict lists. @param {string} text */
  const annotsOf = (text) => {
    const dictStart = text.indexOf('<<');
    const list = dictStart === -1 ? null : resolveArrayValue(extractDict(text, dictStart), 'Annots', objCache);
    return new Set((list ? list.match(/\d+\s+\d+\s+R/g) || [] : []).map((ref) => parseInt(ref, 10)));
  };
  const omitsPages = keptPageObjNums.size < pages.length;
  const tagged = catalogKeep.some((k) => k.name === 'StructTreeRoot');
  /** @type {Map<number, Set<number>>} */
  const outputAnnotsByPage = new Map();
  /** Source annotation object numbers from the inspected kept pages. @type {Set<number>} */
  const sourceAnnots = new Set();
  let annotDropped = false;
  let widgetDropped = false;
  /**
   * Record what a kept page lists in the output and what it listed in the source.
   * @param {{objNum: number, objText: string}} pg
   */
  const listAnnots = (pg) => {
    const outputAnnots = annotsOf(rewrittenPageTexts.get(pg.objNum) || replacementPageTexts.get(pg.objNum) || pg.objText);
    outputAnnotsByPage.set(pg.objNum, outputAnnots);
    for (const n of annotsOf(pg.objText)) {
      sourceAnnots.add(n);
      if (outputAnnots.has(n)) continue;
      annotDropped = true;
      if ((objCache.getObjectText(n) || '').includes('/Widget')) widgetDropped = true;
    }
  };
  // Non-replaced pages only drop source annotations for omitted-page links or signed widgets.
  for (const i of pageIndices) {
    if (i < pages.length && (omitsPages || tagged || signedWidgetObjNums.size > 0 || replacementPageTexts.has(pages[i].objNum))) listAnnots(pages[i]);
  }

  let structTreeExclude = null;
  if ((omitsPages || annotDropped) && tagged) {
    const res = reconcileStructTree(objCache, catBody0, {
      keptPageObjNums,
      allPageObjNums: new Set(pages.map((p) => p.objNum)),
      outputAnnotsByPage,
      resourcesByPage: outputResourcesByPage,
      allocObjNum,
      sanitizeDictText: sanitize ? sanitizePageDictText : null,
    });
    if (res.action === 'drop') {
      catalogKeep = catalogKeep.filter((k) => k.name !== 'StructTreeRoot' && k.name !== 'MarkInfo');
    } else if (res.action === 'rewrite') {
      for (const o of res.objects) {
        allOutputObjects.push(o);
        tracingTexts.push(o.content);
      }
      const entry = catalogKeep.find((k) => k.name === 'StructTreeRoot');
      if (entry) {
        entry.valueText = `${res.rootObjNum} 0 R`;
        entry.tracing = '';
      }
      structTreeExclude = res.excludeObjNums;
    }
  }

  // The reference walk reaches fields through /AcroForm and through /Parent links from kept widgets, leaking their values unless fields with no kept widget are pruned first.
  const acroFormText = catText0 ? resolveDictValue(scopeDictKeys(catText0).keyText('AcroForm'), 'AcroForm', objCache) : null;
  /** Field-tree objects left out of the output. @type {Set<number>} */
  const goneFields = new Set();
  /** Kept fields that lose kids, with the object numbers to remove. @type {Map<number, Set<number>>} */
  const kidsToRemove = new Map();
  // An XFA form holds a second copy of every value, with nothing tying a value to a page.
  let dropsXfa = omitsPages;
  if (omitsPages || widgetDropped || (sigs && sigs.signedFields.length > 0)) {
    for (const i of pageIndices) {
      if (i < pages.length && !outputAnnotsByPage.has(pages[i].objNum)) listAnnots(pages[i]);
    }
    const listed = new Set([...outputAnnotsByPage.values()].flatMap((annots) => [...annots]));
    /** Ancestor fields above a listed widget. @type {Set<number>} */
    const ancestors = new Set();
    /** Starting field object numbers for the field-tree walk. @type {Set<number>} */
    const tops = new Set(((resolveArrayValue(scopeDictKeys(acroFormText || '').keyText('Fields'), 'Fields', objCache) || '').match(/\d+\s+\d+\s+R/g) || []).map((ref) => parseInt(ref, 10)));
    /** @type {Set<number>} */
    const climbed = new Set();
    // Process listed widgets before sourceAnnots so stopping early at an already-climbed parent never misses a higher ancestor.
    for (const annotObjNum of [...listed, ...sourceAnnots]) {
      if (climbed.has(annotObjNum)) continue;
      const annotText = objCache.getObjectText(annotObjNum) || '';
      if (!annotText.includes('/Widget') || !/\/Widget\b/.test(scopeDictKeys(annotText).keyText('Subtype'))) continue;
      let top = annotObjNum;
      while (!climbed.has(top)) {
        climbed.add(top);
        const parentM = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(scopeDictKeys(objCache.getObjectText(top) || '').keyText('Parent'));
        if (!parentM || pageTreeObjNums.has(Number(parentM[1]))) break;
        top = Number(parentM[1]);
        if (listed.has(annotObjNum)) ancestors.add(top);
      }
      tops.add(top);
    }
    /** Whether each visited field object stays. @type {Map<number, boolean>} */
    const stays = new Map();
    /** @param {number} objNum */
    const visitField = (objNum) => {
      if (stays.has(objNum) || pageTreeObjNums.has(objNum)) return;
      stays.set(objNum, false);
      const text = objCache.getObjectText(objNum);
      if (!text) return;
      const kids = ((resolveArrayValue(scopeDictKeys(text).keyText('Kids'), 'Kids', objCache) || '').match(/\d+\s+\d+\s+R/g) || []).map((ref) => parseInt(ref, 10));
      for (const k of kids) visitField(k);
      const lost = kids.filter((k) => goneFields.has(k));
      // Preserve /AcroForm fields absent from every page's /Annots when all pages are kept, so signature or widget removal leaves unplaced fields intact.
      const keep = !sigExclude.has(objNum) && (listed.has(objNum) || ancestors.has(objNum) || kids.some((k) => stays.get(k))
        || (!omitsPages && lost.length === 0 && !sourceAnnots.has(objNum)));
      stays.set(objNum, keep);
      if (!keep) {
        goneFields.add(objNum);
        if (!sigExclude.has(objNum) && sourceAnnots.has(objNum)) dropsXfa = true;
      } else if (lost.length > 0) {
        kidsToRemove.set(objNum, new Set(lost));
      }
    };
    for (const n of tops) visitField(n);
  }
  for (const [objNum, lost] of kidsToRemove) {
    // Flattened exports do not emit formFieldUpdates.replacements below, so edit the source object directly.
    const replaced = flattenFormFields ? undefined : formFieldUpdates?.replacements.get(objNum);
    const fieldSource = replaced ?? objCache.getObjectText(objNum) ?? '';
    const kids = ((resolveArrayValue(scopeDictKeys(fieldSource).keyText('Kids'), 'Kids', objCache) || '').match(/\d+\s+\d+\s+R/g) || []).map((ref) => parseInt(ref, 10));
    let fieldText = removeArrayRefs(fieldSource, 'Kids', lost, objCache);
    /** @type {?string} */
    let fieldType = null;
    /** @type {?number} */
    let level = objNum;
    for (let depth = 0; level != null && fieldType == null && depth < 16; depth++) {
      const levelKeys = scopeDictKeys(objCache.getObjectText(level) || '');
      fieldType = resolveNameValue(levelKeys.keyText('FT'), 'FT', objCache);
      const parentM = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(levelKeys.keyText('Parent'));
      level = parentM ? Number(parentM[1]) : null;
    }
    // Per ISO 32000-2 (12.7.5.2.4 and Table 230), a button field's /V names the selected widget's on-state and /Opt has one entry per /Kids element.
    if (fieldType === 'Btn') {
      /** @type {Set<string>} */
      const states = new Set();
      for (const kid of kids) {
        if (lost.has(kid)) continue;
        const kidKeys = scopeDictKeys(formFieldUpdates?.replacements.get(kid) ?? objCache.getObjectText(kid) ?? '');
        const appearanceState = resolveNameValue(kidKeys.keyText('AS'), 'AS', objCache);
        if (appearanceState != null) states.add(decodePdfName(appearanceState));
        const appearances = resolveDictValue(kidKeys.keyText('AP'), 'AP', objCache) || '';
        for (const key of ['N', 'D']) {
          const stateDict = resolveDictValue(appearances, key, objCache);
          if (!stateDict || /\/BBox(?![A-Za-z0-9])/.test(stateDict)) continue;
          for (const e of parseDictEntries(stateDict.slice(2, -2))) states.add(decodePdfName(e.name));
        }
      }
      for (const key of ['V', 'DV']) {
        const pair = scopeDictKeys(fieldText).keyText(key);
        const stateName = resolveNameValue(pair, key, objCache);
        const state = stateName != null ? decodePdfName(stateName) : resolveStringValue(pair, key, objCache);
        if (!state || state === 'Off' || states.has(state)) continue;
        fieldText = stripTopLevelKey(fieldText, key);
        if (key === 'V') {
          const close = fieldText.lastIndexOf('>>');
          fieldText = `${fieldText.slice(0, close)} /V /Off${fieldText.slice(close)}`;
        }
      }
      const options = resolveArrayValue(scopeDictKeys(fieldText).keyText('Opt'), 'Opt', objCache);
      /** @type {string[]} */
      const entries = [];
      for (let at = 0; options != null && at < options.length;) {
        if (/\s/.test(options[at])) {
          at++;
        } else {
          const end = Math.max(dictValueEnd(options, at), at + 1);
          entries.push(options.slice(at, end));
          at = end;
        }
      }
      if (entries.length > 0 && entries.length === kids.length) {
        fieldText = stripTopLevelKey(fieldText, 'Opt');
        const close = fieldText.lastIndexOf('>>');
        fieldText = `${fieldText.slice(0, close)} /Opt [${entries.filter((_, k) => !lost.has(kids[k])).join(' ')}]${fieldText.slice(close)}`;
      }
    }
    if (replaced !== undefined && formFieldUpdates) formFieldUpdates.replacements.set(objNum, fieldText);
    else allOutputObjects.push({ objNum, content: `${objNum} 0 obj\n${sanitize ? sanitizePageDictText(fieldText) : fieldText}\nendobj\n\n` });
  }
  const traceExclude = new Set([...pageTreeObjNums, ...(structTreeExclude || []), ...sigExclude, ...goneFields]);

  // Preserve the catalog's /OCProperties (optional-content configuration) on the rebuilt catalog.
  // Without this, ObjectCache.getOffOCGs() finds no OFF groups and every OFF layer (e.g. alternate values or registration/crop marks) paints.
  let ocPropertiesEntry = '';
  const rootObjNum = findRootObjNum(pdfBytes);
  const catText = rootObjNum != null ? objCache.getObjectText(rootObjNum) : null;
  // Follow the keep-by-default catalog structure (accessibility, page labels, viewer prefs) so sanitization does not orphan and silently strip it.
  for (const k of catalogKeep) if (k.tracing) tracingTexts.push(k.tracing);
  // A preserved /Info value can itself be a reference to a string object, which the reference walk has to reach.
  if (infoBody) tracingTexts.push(infoBody);
  if (catText && !(sanitize && sanitize.opts && sanitize.opts.dropOCProperties)) {
    const ocIdx = catText.indexOf('/OCProperties');
    if (ocIdx >= 0) {
      const after = catText.slice(ocIdx + '/OCProperties'.length).replace(/^\s+/, '');
      if (after.startsWith('<<')) {
        const dict = extractDict(catText, catText.indexOf('<<', ocIdx));
        if (dict) { ocPropertiesEntry = `/OCProperties ${dict}`; tracingTexts.push(dict); }
      } else {
        const refM = /^(\d+)\s+(\d+)\s+R/.exec(after);
        if (refM) { ocPropertiesEntry = `/OCProperties ${refM[1]} ${refM[2]} R`; tracingTexts.push(`${refM[1]} ${refM[2]} R`); }
      }
    }
  }

  let acroFormEntry = '';
  if (catText && !sanitize && !flattenFormFields) {
    const acroRefM = /\/AcroForm\s+(\d+)\s+(\d+)\s+R/.exec(catText);
    /** @type {?number} */
    const acroObjNum = acroRefM ? Number(acroRefM[1]) : null;
    const replacedForm = acroObjNum != null ? formFieldUpdates?.replacements.get(acroObjNum) : undefined;
    const sourceForm = replacedForm ?? acroFormText ?? '';
    let formText = sourceForm;
    if (goneFields.size > 0) formText = removeArrayRefs(removeArrayRefs(formText, 'Fields', goneFields, objCache), 'CO', goneFields, objCache);
    if (dropsXfa) formText = stripTopLevelKey(formText, 'XFA');
    if (sigs?.acroForm && (sigs.signedFields.length > 0 || sigs.acroForm.sigFlags !== 0)) {
      // Recompute /SigFlags to SignaturesExist (1) only if unsigned signature fields remain, always clearing AppendOnly (2) since no signature survives a rebuild.
      formText = stripTopLevelKey(formText, 'SigFlags');
      if ([...sigs.sigFieldObjNums].some((n) => !goneFields.has(n))) {
        const close = formText.lastIndexOf('>>');
        formText = `${formText.slice(0, close)} /SigFlags 1${formText.slice(close)}`;
      }
    }
    if (formText === sourceForm) {
      if (acroRefM) acroFormEntry = `/AcroForm ${acroRefM[1]} ${acroRefM[2]} R`;
      else if (formText) acroFormEntry = `/AcroForm ${formText}`;
      if (acroFormEntry) tracingTexts.push(acroFormEntry);
    } else {
      if (replacedForm) formFieldUpdates?.replacements.delete(/** @type {number} */ (acroObjNum));
      if (/\d+\s+\d+\s+R/.test(resolveArrayValue(scopeDictKeys(formText).keyText('Fields'), 'Fields', objCache) || '')) {
        acroFormEntry = acroRefM ? `/AcroForm ${acroRefM[1]} ${acroRefM[2]} R` : `/AcroForm ${formText}`;
        if (acroObjNum != null) allOutputObjects.push({ objNum: acroObjNum, content: replacedForm ? formText : `${acroObjNum} 0 obj\n${formText}\nendobj\n\n` });
        tracingTexts.push(formText);
      }
    }
  }
  // Replacements reuse the source object numbers, so the dedupe below drops the unedited originals from the verbatim-copy set.
  // A flatten ships neither, keeping only the appearance streams its bake references.
  if (formFieldUpdates && !flattenFormFields) {
    let goneText = '';
    for (const [objNum, content] of formFieldUpdates.replacements) {
      if (goneFields.has(objNum)) goneText += content;
      else allOutputObjects.push({ objNum, content });
    }
    // When the source has no /AcroForm, buildFormFieldUpdates builds one from the unedited source pages, so its /Fields can still list dropped fields.
    const madeForm = acroFormEntry ? '' : formFieldUpdates.catalogInsertRef.trim();
    for (const o of formFieldUpdates.newObjects) {
      // An appearance stream written for a field that is gone draws the field's new value.
      if (new RegExp(`\\s${o.objNum} 0 R`).test(goneText)) continue;
      if (madeForm !== `/AcroForm ${o.objNum} 0 R`) {
        allOutputObjects.push(o);
        continue;
      }
      const madeText = removeArrayRefs(o.content, 'Fields', goneFields, objCache);
      if (!/\d+\s+\d+\s+R/.test(resolveArrayValue(scopeDictKeys(madeText).keyText('Fields'), 'Fields', objCache) || '')) continue;
      allOutputObjects.push({ objNum: o.objNum, content: madeText });
      acroFormEntry = madeForm;
    }
  } else if (formFieldUpdates) {
    for (const o of formFieldUpdates.newObjects) if (bakedApObjNums.has(o.objNum)) allOutputObjects.push(o);
  }

  // When sanitizing, sanitizePageDictText strips dropped metadata keys from the text the BFS scans,
  // so the walk skips refs under those keys (e.g. a StructElem's /Info to a document-properties dict)
  // and their targets orphan instead of being copied verbatim.
  const referencedObjNums = traceReferencedObjects(
    tracingTexts, objCache, traceExclude, sanitize ? sanitizePageDictText : null,
  );

  for (const i of pageIndices) {
    if (i >= pages.length) continue;
    referencedObjNums.delete(pages[i].objNum);
  }
  for (const obj of allOutputObjects) {
    referencedObjNums.delete(obj.objNum);
  }

  for (const objNum of referencedObjNums) {
    const entry = xrefEntries[objNum];
    if (!entry) continue;

    // Drop any /Sig or /DocTimeStamp object still reached outside signature fields or /Perms.
    if (sigs && sigs.dicts.length > 0 && objNum !== rootNum0 && /\/Type\s*\/(Sig|DocTimeStamp)\b/.test(objCache.getObjectText(objNum) || '')) continue;
    if (sanitize) {
      const objTextForSanitize = objCache.getObjectText(objNum);
      if (objTextForSanitize && /\/Type\s*\/(Metadata|Filespec|EmbeddedFile)\b/.test(objTextForSanitize)) continue;
      const replacement = sanitizeReferencedObject(pdfBytes, objCache, entry, objNum, sanitizeState);
      if (replacement != null) { allOutputObjects.push({ objNum, content: replacement }); continue; }
    }

    if (entry.type === 1) {
      const rawCopy = copyRawObjectBytes(pdfBytes, objCache, entry, objNum);
      if (!rawCopy) continue;
      allOutputObjects.push({ objNum, content: rawCopy });
    } else if (entry.type === 2) {
      // ObjStm object: write as standalone
      const objText = objCache.getObjectText(objNum);
      if (!objText) continue;
      allOutputObjects.push({ objNum, content: `${objNum} 0 obj\n${objText}\nendobj\n\n` });
    }
  }

  const keptPageRefs = [];
  const pageObjNumByIndex = [];
  for (const i of pageIndices) {
    if (i >= pages.length) continue;
    keptPageRefs.push(`${pages[i].objNum} 0 R`);
    pageObjNumByIndex.push(pages[i].objNum);
  }

  // The caller supplies `outline` with destinations already indexed into the output page order, so each /Dest maps to the kept page's preserved object number.
  let outlineEntry = '';
  if (outline && outline.length) {
    const built = buildOutlineObjects(outline, pageObjNumByIndex, nextObjNum);
    if (built) {
      for (const o of built.objects) allOutputObjects.push(o);
      nextObjNum = built.nextObjNum;
      outlineEntry = ` /Outlines ${built.rootObjNum} 0 R`;
    }
  }

  const catalogKeepEntry = catalogKeep.map((k) => `/${k.name} ${k.valueText}`).join(' ');
  allOutputObjects.push({ objNum: catalogObjNum, content: `${catalogObjNum} 0 obj\n<</Type/Catalog/Pages ${pagesRootObjNum} 0 R${ocPropertiesEntry ? ` ${ocPropertiesEntry}` : ''}${acroFormEntry ? ` ${acroFormEntry}` : ''}${catalogKeepEntry ? ` ${catalogKeepEntry}` : ''}${outlineEntry}>>\nendobj\n\n` });
  allOutputObjects.push({ objNum: pagesRootObjNum, content: `${pagesRootObjNum} 0 obj\n<</Type/Pages/Kids[${keptPageRefs.join(' ')}]/Count ${keptPageRefs.length}>>\nendobj\n\n` });
  if (infoBody) allOutputObjects.push({ objNum: infoObjNum, content: `${infoObjNum} 0 obj\n<<${infoBody}>>\nendobj\n\n` });

  // Build the new PDF
  const pdfHeader = '%PDF-1.7\n';
  /** @type {(string | Uint8Array)[]} */
  const parts = [pdfHeader];
  let byteLen = pdfHeader.length;

  const xrefEntryList = [];

  for (const obj of allOutputObjects) {
    xrefEntryList.push({ objNum: obj.objNum, offset: byteLen });
    const c = obj.content;
    if (typeof c === 'string') {
      parts.push(c);
      byteLen += c.length;
    } else if (c instanceof Uint8Array) {
      // Raw byte copy of original PDF object
      parts.push(c);
      byteLen += c.length;
    } else {
      // PdfBinaryObject: header + streamData + trailer
      parts.push(c.header);
      byteLen += c.header.length;
      parts.push(c.streamData);
      byteLen += c.streamData.length;
      parts.push(c.trailer);
      byteLen += c.trailer.length;
    }
  }

  const newXrefOffset = byteLen;
  let totalSize = nextObjNum;
  for (const o of allOutputObjects) {
    if (o.objNum + 1 > totalSize) totalSize = o.objNum + 1;
  }
  // The output is a derivative of the same source document, so it keeps the permanent element and recomputes the changing one.
  const idHexPair = sanitize ? null : /** @type {[string, string]} */ ([sourceId0Hex || FILE_ID_PLACEHOLDER, FILE_ID_PLACEHOLDER]);
  const xrefStr = buildFullXrefAndTrailer(xrefEntryList, totalSize, `${catalogObjNum} 0 R`, newXrefOffset,
    { infoRef: infoBody ? `${infoObjNum} 0 R` : null, idHexPair });
  parts.push(xrefStr);
  byteLen += xrefStr.length;

  // Concatenate all parts into a single byte array
  const result = new Uint8Array(byteLen);
  let writeOffset = 0;
  for (const part of parts) {
    if (typeof part === 'string') {
      for (let ci = 0; ci < part.length; ci++) {
        result[writeOffset++] = part.charCodeAt(ci);
      }
    } else {
      result.set(part, writeOffset);
      writeOffset += part.length;
    }
  }

  await patchFileId(result, xrefStr, newXrefOffset, 0, newXrefOffset);

  return result.buffer;
}

/**
 * Produce a new PDF containing only the specified pages of the input PDF.
 *
 * @param {ArrayBuffer | Uint8Array} basePdfData
 * @param {number[]} pageIndices
 * @param {{ outline?: Array<import('../../objects/outlineObjects.js').OutlineNode>, sanitize?: SanitizeConfig,
 *   warningHandler?: (message: string) => void, signatures?: 'strip'|'preserve' }} [options]
 *   `outline`: bookmark tree written as `/Outlines`.
 *   Outline destinations must be indices into `pageIndices`.
 *   `sanitize`: sanitizes identifying metadata when set.
 *   `signatures`: `'strip'` (the default) removes digital signatures and bakes their widget appearances into the pages.
 *   Pass `'preserve'` to leave signatures intact for a later stage.
 */
export async function subsetPdf(basePdfData, pageIndices, options = {}) {
  const pdfBytes = basePdfData instanceof Uint8Array ? basePdfData : new Uint8Array(basePdfData);

  const xrefOffset = findXrefOffset(pdfBytes);
  const xrefEntries = parseXref(pdfBytes, xrefOffset);
  const objCache = new ObjectCache(pdfBytes, xrefEntries);
  // The object-number scan below needs the complete xref, so finish the deferred repair.
  objCache.ensureXrefRepaired();
  const pages = getPageObjects(objCache);

  if (pageIndices.length === 0) throw new Error('subsetPdf: pageIndices is empty');
  for (const i of pageIndices) {
    if (!Number.isInteger(i) || i < 0 || i >= pages.length) {
      throw new RangeError(`subsetPdf: page ${i} out of range (0-${pages.length - 1})`);
    }
  }

  let startingNextObjNum = 0;
  for (const k in xrefEntries) {
    const n = Number(k);
    if (n > startingNextObjNum) startingNextObjNum = n;
  }
  startingNextObjNum += 1;

  return rebuildPdfSubset({
    pdfBytes,
    objCache,
    xrefEntries,
    pages,
    pageIndices,
    startingNextObjNum,
    outline: options.outline || null,
    sanitize: options.sanitize || null,
    warningHandler: options.warningHandler,
    signatures: options.signatures || 'strip',
  });
}

/**
 * Produce a metadata-sanitized copy of a PDF while keeping all pages.
 * Performs a full object-level rewrite that drops prior revisions, orphans, /Info, catalog XMP, and /Encrypt.
 * Sanitizes per-object metadata and strips embedded-image EXIF.
 * @param {Uint8Array|ArrayBuffer} basePdfData
 * @param {import('../../pdf/metadata/sanitizeMetadata.js').SanitizeOptions} [opts] - Overrides for the default sanitize options.
 * @param {(message: string) => void} [warningHandler]
 * @returns {Promise<Uint8Array>}
 */
export async function stripMetadataPdf(basePdfData, opts = {}, warningHandler = undefined) {
  const pdfBytes = basePdfData instanceof Uint8Array ? basePdfData : new Uint8Array(basePdfData);
  const xrefEntries = parseXref(pdfBytes, findXrefOffset(pdfBytes));
  const objCache = new ObjectCache(pdfBytes, xrefEntries);
  objCache.ensureXrefRepaired();
  const pageCount = getPageObjects(objCache).length;
  const allPages = Array.from({ length: pageCount }, (_, i) => i);
  const out = await subsetPdf(pdfBytes, allPages, { sanitize: { opts: { ...defaultSanitizeOpts(), ...opts } }, warningHandler });
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}
