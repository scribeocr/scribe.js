import {
  findXrefOffset, parseXref, extractRawStreamBytes, findRootObjNum,
  getPageObjects, collectPageTreeObjNums,
} from '../../pdf/parsePdfUtils.js';
import {
  bytesToLatin1, byteIndexOf, extractDict, matchesStreamEnd, resolveIntValue, mergeResources,
} from '../../pdf/pdfPrimitives.js';
import { extractPdfAnnotations } from '../../pdf/parsePdfAnnots.js';
import { ObjectCache } from '../../pdf/objectCache.js';
import { readPageLabelRanges, pageLabelAt, pageLabelsTree } from '../../pdf/structTree.js';
import {
  traceReferencedObjects,
  buildFullXrefAndTrailer,
  locateObjectByteRange,
  setStreamLength,
  buildInfoDictBody,
  readSourceInfoBody,
  patchFileId,
  FILE_ID_PLACEHOLDER,
} from './pdfObjectGraph.js';
import { buildOutlineObjects } from './writeOutline.js';
import {
  writeInheritedPageAttrs, appearanceBakeOp, resolvePageResources, parseExistingContents,
} from './pdfPageRewrite.js';
import { readDigitalSignatures, removeArrayRefs } from './writePdfFormFields.js';
import { filterPageAnnots, appendPageBake } from './subsetPdf.js';

/**
 * Extract the value of a dict key from PDF dict text.
 * Returns the raw `<<...>>` or `N M R` substring, or null when the key is absent or its value is any other type.
 * @param {string} dictText
 * @param {string} key e.g. '/OCProperties'
 */
function extractDictKeyValue(dictText, key) {
  const re = new RegExp(`${key.replace(/[/]/g, '\\/')}(?![A-Za-z0-9_])`, 'g');
  const match = re.exec(dictText);
  if (!match) return null;
  let i = match.index + match[0].length;
  while (i < dictText.length && /\s/.test(dictText[i])) i++;
  if (i >= dictText.length) return null;
  if (dictText[i] === '<' && dictText[i + 1] === '<') {
    let depth = 0;
    let p = i;
    while (p < dictText.length) {
      if (dictText[p] === '<' && dictText[p + 1] === '<') {
        depth++;
        p += 2;
        continue;
      }
      if (dictText[p] === '>' && dictText[p + 1] === '>') {
        depth--;
        p += 2;
        if (depth === 0) return dictText.substring(i, p);
        continue;
      }
      p++;
    }
    return null;
  }
  const refMatch = /^\s*(\d+)\s+(\d+)\s+R/.exec(dictText.substring(i));
  if (refMatch) return `${refMatch[1]} ${refMatch[2]} R`;
  return null;
}

/**
 * Rewrite all indirect references `N M R` in PDF dict text using an oldObjNum-to-newObjNum map.
 * Refs whose old obj num is not in the map are left untouched.
 * @param {string} dictText
 * @param {Map<number, number>} objNumMap
 */
function rewriteIndirectRefs(dictText, objNumMap) {
  return dictText.replace(/(\d+)\s+(\d+)\s+R/g, (match, n, m) => {
    const mapped = objNumMap.get(Number(n));
    return mapped !== undefined ? `${mapped} ${m} R` : match;
  });
}

/**
 * For an encrypted source, replace every PDF string in the slice with its decrypted equivalent.
 * Returns the latin1-decoded text.
 * @param {Uint8Array} sliceBytes
 * @param {number} oldObjNum
 * @param {ObjectCache} objCache
 * @param {number} [streamLength=-1]
 */
function decryptObjectSliceToText(sliceBytes, oldObjNum, objCache, streamLength = -1) {
  const decryptedBytes = objCache.decryptObjectStrings(sliceBytes, oldObjNum);
  let text = bytesToLatin1(decryptedBytes);
  if (streamLength >= 0) text = setStreamLength(text, streamLength);
  return text;
}

/**
 * Parse one input PDF to collect its pages, reachable objects, page-label ranges, and the digital signatures a strip-mode merge removes.
 * @param {ArrayBuffer | Uint8Array} input
 * @param {'strip'|'preserve'} signatures
 */
function parseMergeSource(input, signatures) {
  const pdfBytes = input instanceof Uint8Array ? input : new Uint8Array(input);

  const xrefOffset = findXrefOffset(pdfBytes);
  const xrefEntries = parseXref(pdfBytes, xrefOffset);
  const objCache = new ObjectCache(pdfBytes, xrefEntries);
  const pages = getPageObjects(objCache);
  if (pages.length === 0) throw new Error('mergePdfs: an input PDF has zero pages');

  const { pageTreeObjNums } = collectPageTreeObjNums(objCache);
  const rootNum = findRootObjNum(pdfBytes);
  const catText = rootNum != null ? objCache.getObjectText(rootNum) : null;
  const sigs = signatures === 'strip' && catText ? readDigitalSignatures(objCache, catText, pages) : null;
  const exclude = new Set(pageTreeObjNums);
  /** @type {Set<number>} */
  const removedObjNums = new Set();
  /** @type {Map<number, Set<number>>} */
  const kidsToRemove = new Map();
  /** @type {Map<number, Array<import('../../pdf/parsePdfAnnots.js').PdfWidgetRaw>>} */
  const bakeByPage = new Map();
  if (sigs) {
    for (const d of sigs.dicts) if (d.objNum != null) removedObjNums.add(d.objNum);
    if (sigs.perms?.objNum != null) removedObjNums.add(sigs.perms.objNum);
    const signedWidgets = new Set();
    for (const f of sigs.signedFields) {
      removedObjNums.add(f.fieldObjNum);
      for (const w of f.widgetObjNums) {
        removedObjNums.add(w);
        signedWidgets.add(w);
      }
      if (f.parents.length > 0) {
        const set = kidsToRemove.get(f.parents[0]) || new Set();
        set.add(f.fieldObjNum);
        kidsToRemove.set(f.parents[0], set);
      }
    }
    for (const n of removedObjNums) exclude.add(n);
    for (const page of pages) {
      const here = extractPdfAnnotations(objCache, page.objText).widgets.filter((w) => signedWidgets.has(w.objNum));
      if (here.length > 0) bakeByPage.set(page.objNum, here);
    }
  }
  const pageTexts = pages.map((p) => p.objText);
  const copySet = traceReferencedObjects(pageTexts, objCache, exclude);
  for (const widgets of bakeByPage.values()) {
    for (const w of widgets) {
      if (w.apRef == null || w.flags & 2 || w.flags & 32) continue;
      const apText = objCache.getObjectText(w.apRef);
      if (!apText) continue;
      copySet.add(w.apRef);
      for (const n of traceReferencedObjects([apText], objCache, exclude)) copySet.add(n);
    }
  }
  for (const page of pages) copySet.add(page.objNum);

  const catStart = catText ? catText.indexOf('<<') : -1;
  const labelRanges = catText && catStart !== -1 ? readPageLabelRanges(objCache, extractDict(catText, catStart).slice(2, -2)) : null;

  /** Baked appearance streams that omit /Subtype, which a page-content XObject needs. @type {Set<number>} */
  const patchSubtype = new Set();
  return {
    pdfBytes, xrefEntries, objCache, pages, copySet, labelRanges, removedObjNums, kidsToRemove, bakeByPage, patchSubtype,
  };
}

/**
 * Merge multiple PDFs into a single PDF whose pages are the concatenation of all input pages in input order.
 * Page content is never re-rendered.
 * If any input has page labels, each input's labels are remapped to its output pages and unlabeled inputs are numbered from 1.
 * @param {Array<ArrayBuffer | Uint8Array>} pdfInputs - PDFs in merge order
 * @param {{ outline?: Array<import('../../objects/outlineObjects.js').OutlineNode>, objectMaps?: Array<Map<number, number>>,
 *   signatures?: 'strip'|'preserve' }} [options]
 *   `outline`: a bookmark tree written as the output's `/Outlines`.
 *   Its destinations are indices into the merged page sequence (0-based over all input pages in order).
 *   `objectMaps`: an array the merge fills with one map per input, from input object numbers to output object numbers.
 *   `signatures`: `'strip'` (the default) removes the inputs' digital signatures and bakes their widget appearances into the pages.
 *   Pass `'preserve'` to leave signatures intact for a later stage.
 */
export async function mergePdfs(pdfInputs, options = {}) {
  if (!Array.isArray(pdfInputs) || pdfInputs.length === 0) {
    throw new Error('mergePdfs: pdfInputs must be a non-empty array');
  }

  // Phase 1: parse every source and collect its copy set.
  const signatures = options.signatures || 'strip';
  const sources = pdfInputs.map((input) => parseMergeSource(input, signatures));

  // Phase 2: allocate new object numbers.
  const catalogObjNum = 1;
  const pagesRootObjNum = 2;
  let nextObjNum = 3;

  /** @type {Array<Map<number, number>>} */
  const sourceMaps = [];

  for (const src of sources) {
    /** @type {Map<number, number>} */
    const map = new Map();
    const pageObjNumSet = new Set(src.pages.map((p) => p.objNum));
    // Pages first (keeps them contiguous in the output, cosmetic only).
    for (const page of src.pages) {
      map.set(page.objNum, nextObjNum++);
    }
    // Other referenced objects, sorted for deterministic output.
    const otherNums = [...src.copySet]
      .filter((n) => !pageObjNumSet.has(n))
      .sort((a, b) => a - b);
    for (const oldNum of otherNums) {
      map.set(oldNum, nextObjNum++);
    }
    // Assign each removed object its own output number (backfilled as null below) so any remaining reference resolves to null instead of colliding with another object.
    for (const oldNum of [...src.removedObjNums].sort((a, b) => a - b)) {
      if (!map.has(oldNum)) map.set(oldNum, nextObjNum++);
    }
    sourceMaps.push(map);
  }
  if (Array.isArray(options.objectMaps)) options.objectMaps.push(...sourceMaps);

  // Metadata comes from the first input, matching how the merge keeps only the first source's optional-content layers.
  // The identifier is fresh because a merge is a new document, not a revision of any input.
  const infoBody = buildInfoDictBody(readSourceInfoBody(sources[0].pdfBytes, sources[0].objCache), null);
  const infoObjNum = infoBody ? nextObjNum++ : 0;

  // Phase 3: emit all copied objects with rewritten references.
  /** @type {Array<{objNum: number, content: string | Uint8Array | import('./writePdfStreams.js').PdfBinaryObject}>} */
  const allOutputObjects = [];
  const allocObjNum = () => nextObjNum++;
  /** @param {{objNum: number, content: string | Uint8Array | import('./writePdfStreams.js').PdfBinaryObject}} obj */
  const pushOutputObj = (obj) => allOutputObjects.push(obj);
  /** @type {string[]} */
  const keptPageRefs = [];
  /** @type {number[]} Merged page index → output page object number, for the /Outlines writer. */
  const pageObjNumByIndex = [];

  for (let s = 0; s < sources.length; s++) {
    const src = sources[s];
    const map = sourceMaps[s];
    const pageObjNumSet = new Set(src.pages.map((p) => p.objNum));
    const isEncryptedSrc = !!src.objCache.encryptionKey;

    // Emit each page dict with /Parent re-pointed at the new pages root.
    for (const page of src.pages) {
      const newObjNum = /** @type {number} */ (map.get(page.objNum));
      let pageText;
      const entry = src.xrefEntries[page.objNum];
      if (isEncryptedSrc && page.objNum !== src.objCache.encryptObjNum
          && entry && entry.type === 1 && entry.offset !== undefined) {
        const range = locateObjectByteRange(src.pdfBytes, src.objCache,
          /** @type {{type: number, offset: number}} */ (entry));
        if (!range) continue;
        const slice = src.pdfBytes.subarray(range.start, range.end);
        const decryptedText = decryptObjectSliceToText(slice, page.objNum, src.objCache);
        pageText = decryptedText.replace(/^\d+\s+\d+\s+obj\s*/, '').replace(/\s*endobj\s*$/, '');
      } else {
        pageText = page.objText;
      }
      // Filter /Annots and resolve source /Contents and /Resources before rewriteIndirectRefs because src.objCache and signedHere use source object numbers.
      const signedHere = src.bakeByPage.get(page.objNum) || [];
      if (signedHere.length > 0) pageText = filterPageAnnots(pageText, src.objCache, null, new Set(signedHere.map((w) => w.objNum)));
      const contentsRefs = signedHere.length > 0 ? parseExistingContents(page.objText, src.objCache) : null;
      const resourcesDict = signedHere.length > 0 ? resolvePageResources(page.objText, src.objCache) : null;
      pageText = rewriteIndirectRefs(pageText, map);
      pageText = writeInheritedPageAttrs(pageText, page);
      if (/\/Parent\s+\d+\s+\d+\s+R/.test(pageText)) {
        pageText = pageText.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${pagesRootObjNum} 0 R`);
      } else {
        // No /Parent — inject one at the start of the dict.
        pageText = pageText.replace(/<<\s*/, `<</Parent ${pagesRootObjNum} 0 R `);
      }
      if (contentsRefs && resourcesDict) {
        let ops = '';
        let xobjectEntries = '';
        for (const w of signedHere) {
          if (w.flags & 2 || w.flags & 32 || w.apRef == null) continue;
          const apText = src.objCache.getObjectText(w.apRef);
          if (!apText) continue;
          const op = appearanceBakeOp(apText, w.rect, `SigAP${w.apRef}`);
          if (!op) continue;
          ops += op;
          xobjectEntries += `/SigAP${w.apRef} ${w.apRef} 0 R\n`;
          if (!/\/Subtype\s*\/Form\b/.test(apText)) src.patchSubtype.add(w.apRef);
        }
        if (ops) {
          const resources = rewriteIndirectRefs(mergeResources(resourcesDict, '', '', src.objCache, xobjectEntries), map);
          pageText = await appendPageBake(pageText, contentsRefs.map((ref) => rewriteIndirectRefs(ref, map)), ops, resources, allocObjNum, pushOutputObj);
        }
      }
      allOutputObjects.push({
        objNum: newObjNum,
        content: `${newObjNum} 0 obj\n${pageText}\nendobj\n\n`,
      });
      keptPageRefs.push(`${newObjNum} 0 R`);
      pageObjNumByIndex.push(newObjNum);
    }

    // Emit every other referenced object.
    for (const oldObjNum of src.copySet) {
      if (pageObjNumSet.has(oldObjNum)) continue;
      const newObjNum = /** @type {number} */ (map.get(oldObjNum));
      const entry = src.xrefEntries[oldObjNum];
      if (!entry) continue;
      const isObjEncrypted = isEncryptedSrc && oldObjNum !== src.objCache.encryptObjNum;

      if (entry.type === 1) {
        const range = locateObjectByteRange(src.pdfBytes, src.objCache, entry);
        if (!range) continue;

        const isStream = range.streamStart !== range.start;
        if (!isStream) {
          let objText;
          if (isObjEncrypted) {
            const slice = src.pdfBytes.subarray(range.start, range.end);
            objText = decryptObjectSliceToText(slice, oldObjNum, src.objCache);
          } else {
            objText = bytesToLatin1(src.pdfBytes, range.start, range.end);
          }
          const dropKids = src.kidsToRemove.get(oldObjNum);
          if (dropKids) objText = removeArrayRefs(objText, 'Kids', dropKids, src.objCache);
          const rewritten = rewriteIndirectRefs(objText, map)
            .replace(/^\d+\s+\d+\s+obj/, `${newObjNum} 0 obj`);
          allOutputObjects.push({ objNum: newObjNum, content: `${rewritten}\n\n` });
        } else {
          let headerText;
          let streamBytes;
          let trailerText;
          if (isObjEncrypted && entry.offset !== undefined) {
            const raw = extractRawStreamBytes(
              src.pdfBytes, entry.offset,
              src.objCache.encryptionKey, src.objCache.encryptObjNum, src.objCache.cipherMode, oldObjNum,
              src.objCache,
            );
            if (!raw) continue;
            const headerSlice = new Uint8Array(raw.dictText.length);
            for (let i = 0; i < raw.dictText.length; i++) headerSlice[i] = raw.dictText.charCodeAt(i) & 0xFF;
            headerText = `${decryptObjectSliceToText(headerSlice, oldObjNum, src.objCache, raw.data.length)}stream\n`;
            streamBytes = raw.data;
            trailerText = '\nendstream\nendobj';
          } else {
            // Check /Length before scanning for endstream, because unfiltered stream payloads can contain literal endstream bytes.
            const headerStr = bytesToLatin1(src.pdfBytes, range.start, range.streamStart - 7);
            const declared = resolveIntValue(headerStr, 'Length', src.objCache, -1);
            const consistent = declared >= 0 && matchesStreamEnd(src.pdfBytes, range.streamStart + declared);
            let actualLength = range.streamEnd - range.streamStart;
            if (consistent) {
              actualLength = declared;
            } else {
              const endStreamIdx = byteIndexOf(src.pdfBytes, 'endstream', range.streamStart);
              if (endStreamIdx >= 0) actualLength = endStreamIdx - range.streamStart;
            }
            const fullHeader = bytesToLatin1(src.pdfBytes, range.start, range.streamStart);
            headerText = setStreamLength(fullHeader, actualLength);
            streamBytes = src.pdfBytes.subarray(range.streamStart, range.streamStart + actualLength);
            trailerText = '\nendstream\nendobj';
          }
          if (src.patchSubtype.has(oldObjNum)) headerText = headerText.replace('<<', '<</Subtype/Form');
          const rewrittenHeader = rewriteIndirectRefs(headerText, map)
            .replace(/^\d+\s+\d+\s+obj/, `${newObjNum} 0 obj`);
          const rewrittenTrailer = `${rewriteIndirectRefs(trailerText, map)}\n\n`;
          allOutputObjects.push({
            objNum: newObjNum,
            content: {
              header: rewrittenHeader,
              streamData: streamBytes,
              trailer: rewrittenTrailer,
            },
          });
        }
      } else if (entry.type === 2) {
        // Compressed-stream objects come from object streams, which the parser already decrypts, so getObjectText is plaintext here.
        let objText = src.objCache.getObjectText(oldObjNum);
        if (!objText) continue;
        const dropKids = src.kidsToRemove.get(oldObjNum);
        if (dropKids) objText = removeArrayRefs(objText, 'Kids', dropKids, src.objCache);
        const rewritten = rewriteIndirectRefs(objText, map);
        allOutputObjects.push({
          objNum: newObjNum,
          content: `${newObjNum} 0 obj\n${rewritten}\nendobj\n\n`,
        });
      }
    }
  }

  // Phase 4: catalog and pages root.
  // Preserve the first source's /OCProperties so OCG visibility (watermarks, layered drawings) renders consistently with the source.
  let extraCatalogKeys = '';
  const firstSrc = sources[0];
  const firstMap = sourceMaps[0];
  const firstCatNum = findRootObjNum(firstSrc.pdfBytes);
  if (firstCatNum) {
    const catText = firstSrc.objCache.getObjectText(firstCatNum);
    if (catText) {
      const ocpValue = extractDictKeyValue(catText, '/OCProperties');
      if (ocpValue) extraCatalogKeys += `/OCProperties ${rewriteIndirectRefs(ocpValue, firstMap)}`;
    }
  }
  if (sources.some((src) => src.labelRanges)) {
    /** @type {import('../../pdf/structTree.js').PageLabel[]} */
    const labels = [];
    for (const src of sources) {
      src.pages.forEach((_, j) => labels.push(src.labelRanges ? pageLabelAt(src.labelRanges, j) : { style: 'D', prefix: '', number: j + 1 }));
    }
    extraCatalogKeys += `/PageLabels ${pageLabelsTree(labels)}`;
  }
  if (options.outline && options.outline.length) {
    const built = buildOutlineObjects(options.outline, pageObjNumByIndex, nextObjNum);
    if (built) {
      for (const o of built.objects) allOutputObjects.push(o);
      nextObjNum = built.nextObjNum;
      extraCatalogKeys += `/Outlines ${built.rootObjNum} 0 R`;
    }
  }

  allOutputObjects.push({
    objNum: catalogObjNum,
    content: `${catalogObjNum} 0 obj\n<</Type/Catalog/Pages ${pagesRootObjNum} 0 R${extraCatalogKeys}>>\nendobj\n\n`,
  });
  allOutputObjects.push({
    objNum: pagesRootObjNum,
    content: `${pagesRootObjNum} 0 obj\n<</Type/Pages/Kids[${keptPageRefs.join(' ')}]/Count ${keptPageRefs.length}>>\nendobj\n\n`,
  });
  if (infoBody) allOutputObjects.push({ objNum: infoObjNum, content: `${infoObjNum} 0 obj\n<<${infoBody}>>\nendobj\n\n` });

  // A source PDF can reference obj numbers its own xref never defines, leaving allocated numbers with no content to emit.
  // Backfill those with null objects, the value the spec gives an undefined ref anyway.
  const emittedObjNums = new Set(allOutputObjects.map((o) => o.objNum));
  for (const map of sourceMaps) {
    for (const newObjNum of map.values()) {
      if (!emittedObjNums.has(newObjNum)) {
        allOutputObjects.push({
          objNum: newObjNum,
          content: `${newObjNum} 0 obj\nnull\nendobj\n\n`,
        });
        emittedObjNums.add(newObjNum);
      }
    }
  }

  // Phase 5: write header, objects, xref, trailer.
  const pdfHeader = '%PDF-1.7\n';
  /** @type {(string | Uint8Array)[]} */
  const parts = [pdfHeader];
  let byteLen = pdfHeader.length;

  /** @type {Array<{objNum: number, offset: number}>} */
  const xrefEntryList = [];

  for (const obj of allOutputObjects) {
    xrefEntryList.push({ objNum: obj.objNum, offset: byteLen });
    const c = obj.content;
    if (typeof c === 'string') {
      parts.push(c);
      byteLen += c.length;
    } else if (c instanceof Uint8Array) {
      parts.push(c);
      byteLen += c.length;
    } else {
      const hdr = c.header;
      if (typeof hdr === 'string') {
        parts.push(hdr);
        byteLen += hdr.length;
      } else {
        parts.push(hdr);
        byteLen += hdr.length;
      }
      parts.push(c.streamData);
      byteLen += c.streamData.length;
      const tr = c.trailer;
      if (typeof tr === 'string') {
        parts.push(tr);
        byteLen += tr.length;
      } else {
        parts.push(tr);
        byteLen += tr.length;
      }
    }
  }

  const newXrefOffset = byteLen;
  let totalSize = nextObjNum;
  for (const o of allOutputObjects) if (o.objNum + 1 > totalSize) totalSize = o.objNum + 1;
  const xrefStr = buildFullXrefAndTrailer(xrefEntryList, totalSize, `${catalogObjNum} 0 R`, newXrefOffset,
    { infoRef: infoBody ? `${infoObjNum} 0 R` : null, idHexPair: [FILE_ID_PLACEHOLDER, FILE_ID_PLACEHOLDER] });
  parts.push(xrefStr);
  byteLen += xrefStr.length;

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
