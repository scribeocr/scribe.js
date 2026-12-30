import { GlobalFonts } from '../../containers/fontContainer.js';

import { createEmbeddedFontType0, createEmbeddedFontType1, createPdfFontRefs } from './writePdfFonts.js';
import { createImageObjects, createImageResourceDict, drawImageCommands } from './writePdfImages.js';

import { ocrPageToPDFStream } from './writePdfText.js';
import {
  buildHighlightAnnotObjects, buildFreeTextAnnotObjects, buildShapeAnnotObjects, buildTextAnnotObjects, buildLinkAnnotObjects,
} from './writePdfAnnots.js';
import {
  SHAPE_ANNOT_TYPES, TEXT_MARKUP_ANNOT_TYPES, upgradeTextMarkupRows, straightenAnnotation,
} from '../../addHighlights.js';
import { encodeStreamObject } from './writePdfStreams.js';
import { buildInfoDictBody, patchFileId, FILE_ID_PLACEHOLDER } from './pdfObjectGraph.js';

/**
 * Create a PDF from an array of ocrPage objects.
 * A valid PDF will be created if an empty array is provided for `ocrArr`, as long as `pageArr` is non-empty.
 *
 * @param {Object} params
 * @param {PageMetrics[]} params.pageMetricsArr
 * @param {?Array<OcrPage>} [params.ocrArr]
 * @param {Map<number, number>} [params.pointScales] - Points per unit of each page's coordinates in `ocrArr`, by document page index.
 *   A page without an entry shares the units of its `pageMetricsArr` dims.
 * @param {?Array<number>} [params.pageArr=null] - Array of 0-based page indices to include.
 *   Overrides `minpage` and `maxpage` when provided.
 * @param {number} [params.minpage=0]
 * @param {number} [params.maxpage=-1]
 * @param {('ebook'|'eval'|'proof'|'invis')} [params.textMode='ebook']
 * @param {boolean} [params.rotateText=false]
 * @param {boolean} [params.rotateBackground=false]
 * @param {boolean} [params.rotateOrientation=false] - If true, flip page width and height to account for 90 or 270 degree image rotation.
 * @param {dims} [params.dimsLimit]
 * @param {number} [params.confThreshHigh=85]
 * @param {number} [params.confThreshMed=75]
 * @param {boolean} [params.ligatures] - Defaults to `scribeDocDefaults.ligatures`.
 * @param {boolean} [params.kerning] - Defaults to `scribeDocDefaults.kerning`.
 * @param {number} [params.proofOpacity=0.8]
 * @param {?Array<ImageWrapper>} [params.images=null]
 * @param {boolean} [params.includeImages=false]
 * @param {?Array<?Array<{image: ImageWrapper, bbox: bbox, rotation?: number}>>} [params.pageImages=null] - Per-page sub-page images, indexed by document page index.
 *   Each entry is drawn at its bbox (top-left origin, same frame as the page dims) under the page's text content.
 * @param {?Array<Array<Annotation>>} [params.annotationsPages=null]
 * @param {boolean} [params.humanReadable=false] - If true, emit uncompressed streams and hex-wrapped fonts for diffing.
 *   Default emits FlateDecode.
 * @param {import('../../containers/fontContainer.js').DocFonts} [params.docFonts] - Per-document fonts.
 * @param {?import('../../containers/scribeDoc.js').ScribeDoc} [params.doc=null] - Owning document for progress reporting.
 * @param {(message: string) => void} [params.warningHandler] - Reports each annotation skipped on error.
 * @param {?Object<string, ?string>} [params.docInfo=null] - Document information entries.
 *   There is no source document here, so the output carries only what the caller supplies.
 */
export async function writePdf({
  pageMetricsArr,
  ocrArr = null,
  pointScales = new Map(),
  pageArr = null,
  minpage = 0,
  maxpage = -1,
  textMode = 'ebook',
  rotateText = false,
  rotateBackground = false,
  rotateOrientation = false,
  dimsLimit = { width: -1, height: -1 },
  confThreshHigh = 85,
  confThreshMed = 75,
  ligatures,
  kerning,
  proofOpacity = 0.8,
  images = null,
  includeImages = false,
  pageImages = null,
  annotationsPages = null,
  humanReadable = false,
  docFonts,
  doc = null,
  warningHandler,
  docInfo = null,
}) {
  if (!GlobalFonts.raw) throw new Error('No fonts loaded.');

  if (!pageArr) {
    const start = Math.max(0, minpage);
    const end = maxpage >= 0 ? Math.min(maxpage, pageMetricsArr.length - 1) : pageMetricsArr.length - 1;
    pageArr = [];
    for (let i = start; i <= end; i++) pageArr.push(i);
  }
  if (pageArr.length === 0) throw new Error('PDF with zero pages requested.');

  let objectI = 3;
  /** @type {Object<string, PdfFontFamily>} */
  let pdfFonts = {};
  /** @type {{familyKey: string, key: string}[]} */
  let pdfFontRefs = [];
  /** @type {Array<Array<string | import('./writePdfStreams.js').PdfBinaryObject> | null>} */
  let pdfFontObjStrArr = [];

  if (ocrArr && ocrArr.length > 0) {
    const fontRefs = await createPdfFontRefs(objectI, ocrArr, docFonts, { ligatures });
    pdfFonts = fontRefs.pdfFonts;
    pdfFontRefs = fontRefs.pdfFontRefs;
    pdfFontObjStrArr = fontRefs.pdfFontObjStrArr;
    objectI = fontRefs.objectI;
  }

  /** @type {Set<PdfFontInfo>} */
  const pdfFontsUsed = new Set();

  /** @type {Array<string | import('./writePdfStreams.js').PdfBinaryObject>} */
  const pdfImageObjStrArr = [];
  const imageObjIndices = [];
  /** @type {Array<number>} EXIF orientation for each full-page image, in `imageObjIndices` order. */
  const imageOrientations = [];

  const fullPageImages = includeImages && images && images.length > 0 ? images : null;

  /** @type {Array<{i: number, image: ImageWrapper, bbox: bbox, rotation: number}>} */
  const regionImageArr = [];
  if (pageImages) {
    for (const i of pageArr) {
      for (const r of pageImages[i] || []) regionImageArr.push({
        i, image: r.image, bbox: r.bbox, rotation: r.rotation || 0,
      });
    }
  }
  /** @type {Map<number, Array<{objIndex: number, bbox: bbox, rotation: number, orientation: number}>>} */
  const regionPlacementsByPage = new Map();

  if (fullPageImages || regionImageArr.length > 0) {
    const allocObjNum = () => objectI++;
    for (const image of fullPageImages || []) {
      const { objNum, orientation, objects } = await createImageObjects(/** @type {Uint8Array} */ (image.bytes), allocObjNum, { alpha: 'flatten', humanReadable });
      for (const o of objects) pdfImageObjStrArr.push(o.content);
      imageObjIndices.push(objNum);
      imageOrientations.push(orientation);
    }
    for (const r of regionImageArr) {
      const { objNum, orientation, objects } = await createImageObjects(/** @type {Uint8Array} */ (r.image.bytes), allocObjNum, { alpha: 'smask', humanReadable });
      for (const o of objects) pdfImageObjStrArr.push(o.content);
      if (!regionPlacementsByPage.has(r.i)) regionPlacementsByPage.set(r.i, []);
      regionPlacementsByPage.get(r.i)?.push({
        objIndex: objNum, bbox: r.bbox, rotation: r.rotation, orientation,
      });
    }
  }

  /** @type {Array<string | import('./writePdfStreams.js').PdfBinaryObject>} */
  const pdfPageObjArr = [];

  // Link annotations are emitted in a patch pass after the loop.
  // A /Dest needs its target page's object number, which is unknown until every page is built.
  /** @type {Array<{ linkAnns: AnnotationLink[], pageDictIdx: number, outputDims: dims }>} */
  const linkAnnotPatches = [];

  const pageIndexArr = [];
  for (const [k, i] of pageArr.entries()) {
    const angle = pageMetricsArr[i].angle || 0;
    const { dims } = pageMetricsArr[i];

    const hasImage = includeImages && images && images.length > 0;
    const imageName = hasImage ? 'Im0' : null;
    // `images` is packed in pageArr order, so it is indexed by export position, not by document page index.
    const pageImageObjIndices = hasImage ? [imageObjIndices[k % images.length]] : [];
    const regionImages = regionPlacementsByPage.get(i) || [];

    // `type == null` is a legacy highlight (UI/consolidated annots omit `type`).
    // Never emit 'redact' as an annotation; its marks are applied destructively at export instead.
    let pageAnnotations = [
      ...upgradeTextMarkupRows((annotationsPages?.[i] || []).filter((a) => a.type == null || TEXT_MARKUP_ANNOT_TYPES.has(a.type)), ocrArr?.[i], docFonts),
      ...(annotationsPages?.[i] || []).filter((a) => SHAPE_ANNOT_TYPES.has(a.type)),
      ...(annotationsPages?.[i] || []).filter((a) => a.type === 'freetext'),
      ...(annotationsPages?.[i] || []).filter((a) => a.type === 'text'),
    ];
    let linkAnns = /** @type {AnnotationLink[]} */ ((annotationsPages?.[i] || []).filter((a) => a.type === 'link'));
    if (rotateBackground && Math.abs(angle) > 0.05) {
      /** @type {<T extends Annotation>(row: T) => T} */
      const straightened = (row) => {
        const turned = structuredClone(row);
        straightenAnnotation(turned, angle, dims);
        return turned;
      };
      pageAnnotations = pageAnnotations.map(straightened);
      linkAnns = linkAnns.map(straightened);
    }

    const { pdfObj, pdfFontsUsed: pdfFontsUsedI } = (await ocrPageToPDF({
      pageObj: ocrArr?.[i],
      textScale: pointScales.get(i) ?? 1,
      inputDims: dims,
      outputDims: dimsLimit,
      firstObjIndex: objectI,
      parentIndex: 2,
      proofOpacity,
      pdfFonts,
      textMode,
      angle,
      pageRotation: pageMetricsArr[i].rotation || 0,
      rotateOrientation,
      rotateText,
      rotateBackground,
      confThreshHigh,
      confThreshMed,
      ligatures,
      kerning,
      imageObjIndices: pageImageObjIndices,
      imageName,
      imageAngle: hasImage ? images[k % images.length].angle || 0 : 0,
      imageOrientation: hasImage ? imageOrientations[k % images.length] : 1,
      regionImages,
      pageAnnotations,
      humanReadable,
      docFonts,
      warningHandler,
    }));

    for (const font of pdfFontsUsedI) {
      pdfFontsUsed.add(font);
    }

    if (linkAnns.length > 0) {
      linkAnnotPatches.push({
        linkAnns, pageDictIdx: pdfPageObjArr.length, outputDims: dimsLimit.width < 1 ? dims : dimsLimit,
      });
    }

    for (let j = 0; j < pdfObj.length; j++) {
      pdfPageObjArr.push(pdfObj[j]);
    }

    // This assumes the "page" is always the first object returned by `ocrPageToPDF`.
    pageIndexArr.push(objectI);

    objectI += pdfObj.length;

    doc?.progressHandler({ n: i, type: 'export', info: { } });
  }

  if (linkAnnotPatches.length > 0) {
    // Link dests are document page indices, so a doc-index map covers exports of any page subset.
    /** @type {Array<number|undefined>} */
    const linkPageObjNums = [];
    pageArr.forEach((docIdx, k) => { linkPageObjNums[docIdx] = pageIndexArr[k]; });
    for (const patch of linkAnnotPatches) {
      const built = buildLinkAnnotObjects(patch.linkAnns, objectI, patch.outputDims, linkPageObjNums, warningHandler);
      if (built.annotRefs.length === 0) continue;
      for (const t of built.objectTexts) pdfPageObjArr.push(t);
      objectI += built.objectTexts.length;
      let dictStr = /** @type {string} */ (pdfPageObjArr[patch.pageDictIdx]);
      const refsStr = built.annotRefs.join(' ');
      if (/\/Annots \[/.test(dictStr)) {
        dictStr = dictStr.replace(/\/Annots \[([^\]]*)\]/, (m, inner) => `/Annots [${inner} ${refsStr}]`);
      } else {
        const at = dictStr.lastIndexOf('>>\nendobj');
        dictStr = `${dictStr.slice(0, at)}/Annots [${refsStr}]${dictStr.slice(at)}`;
      }
      pdfPageObjArr[patch.pageDictIdx] = dictStr;
    }
  }

  // Create font objects for fonts that are used
  for (const pdfFont of pdfFontsUsed) {
    // Type 1 fonts are currently never used.
    const isStandardFont = false;
    if (isStandardFont) {
      pdfFontObjStrArr[pdfFont.index] = await createEmbeddedFontType1(pdfFont.opentype, pdfFont.objN, false, false, humanReadable);
    } else {
      pdfFontObjStrArr[pdfFont.index] = await createEmbeddedFontType0({
        font: pdfFont.opentype,
        firstObjIndex: pdfFont.objN,
        humanReadable,
        toUnicodeOverride: pdfFont.toUnicodeOverride,
        widthScale: pdfFont.widthScale || 1,
        baseDescriptorObjN: pdfFont.baseDescriptorObjN,
        baseToUnicodeObjN: pdfFont.baseToUnicodeObjN,
      });
    }
  }

  let pagesObjStr = '2 0 obj\n<</Type /Pages\n/Kids [';
  for (let i = 0; i < pageArr.length; i++) {
    pagesObjStr += `${String(pageIndexArr[i])} 0 R\n`;
  }
  pagesObjStr += `]\n/Count ${String(pageArr.length)}>>\nendobj\n\n`;

  /** @type {(string | Uint8Array)[]} */
  const parts = [];
  /** @type {{type: string, offset: number}[]} */
  const xrefArr = [];
  let byteLen = 0;

  // The first %PDF line is ASCII; the binary-marker line has four bytes ≥ 0x80
  // (`µ¶` UTF-8) that tells viewers the file is binary.
  const header = new TextEncoder().encode('%PDF-1.7\n%µ¶n\n');
  parts.push(header);
  byteLen += header.length;

  /** @param {string | import('./writePdfStreams.js').PdfBinaryObject} obj */
  const pushObj = (obj) => {
    xrefArr.push({ type: 'obj', offset: byteLen });
    if (typeof obj === 'string') {
      parts.push(obj);
      byteLen += obj.length;
    } else {
      parts.push(obj.header);
      byteLen += obj.header.length;
      parts.push(obj.streamData);
      byteLen += obj.streamData.length;
      parts.push(obj.trailer);
      byteLen += obj.trailer.length;
    }
  };

  // Objects 1 and 2: catalog + pages tree.
  pushObj('1 0 obj\n<</Type /Catalog\n/Pages 2 0 R>>\nendobj\n\n');
  pushObj(pagesObjStr);

  // Font objects, 6 object slots per font ref.
  // Free xref entries fill an unused font's six slots and the three slots a width-scaled variant shares from its base font.
  for (let i = 0; i < pdfFontRefs.length; i++) {
    const fontObjs = pdfFontObjStrArr[i];
    if (fontObjs) {
      for (const obj of fontObjs) {
        if (obj) pushObj(obj);
        else xrefArr.push({ type: 'free', offset: 0 });
      }
    } else {
      for (let j = 0; j < 6; j++) xrefArr.push({ type: 'free', offset: 0 });
    }
  }

  for (const imgObj of pdfImageObjStrArr) pushObj(imgObj);
  for (const pageObj of pdfPageObjArr) pushObj(pageObj);

  // The information dictionary goes last, at the highest free number.
  // Object numbers are baked as text into the objects already generated above, and nothing renumbers them, so inserting anywhere else would silently misdirect those references.
  const infoBody = buildInfoDictBody(null, docInfo);
  if (infoBody) pushObj(`${objectI} 0 obj\n<<${infoBody}>>\nendobj\n\n`);

  const objCount = 2 + pdfFontRefs.length * 6 + pdfImageObjStrArr.length + pdfPageObjArr.length + 1 + (infoBody ? 1 : 0);

  const xrefOffset = byteLen;

  // The trailing space pads each entry to the 20 bytes the spec requires.
  let xrefStr = `xref\n0 ${objCount}\n`;
  xrefStr += '0000000000 65535 f \n';
  for (let i = 0; i < xrefArr.length; i++) {
    if (xrefArr[i].type === 'obj') {
      xrefStr += `${String(xrefArr[i].offset).padStart(10, '0')} 00000 n \n`;
    } else {
      xrefStr += '0000000000 65535 f \n';
    }
  }

  // A first write sets both identifier elements to the same value.
  const infoEntry = infoBody ? `\n      /Info ${objectI} 0 R` : '';
  xrefStr += `trailer
  <<  /Root 1 0 R
      /Size ${objCount}
      /ID [<${FILE_ID_PLACEHOLDER}><${FILE_ID_PLACEHOLDER}>]${infoEntry}
  >>
startxref
${xrefOffset}
%%EOF`;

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

  await patchFileId(result, xrefStr, xrefOffset, 0, xrefOffset);

  return result.buffer;
}

/**
 * Generates PDF objects for a single page of OCR data.
 * @param {Object} params
 * @param {OcrPage} [params.pageObj]
 * @param {number} [params.textScale=1] - Points per unit of `pageObj`'s coordinates.
 * @param {dims} params.inputDims
 * @param {dims} params.outputDims
 * @param {number} params.firstObjIndex
 * @param {number} params.parentIndex
 * @param {number} params.proofOpacity
 * @param {Object<string, PdfFontFamily>} params.pdfFonts
 * @param {('ebook'|'eval'|'proof'|'invis')} params.textMode
 * @param {number} params.angle
 * @param {boolean} [params.rotateOrientation=false] - If true, flip page width and height to account for 90 or 270 degree rotation.
 * @param {boolean} [params.rotateText=false]
 * @param {boolean} [params.rotateBackground=false]
 * @param {number} [params.confThreshHigh=85]
 * @param {number} [params.confThreshMed=75]
 * @param {boolean} [params.ligatures]
 * @param {boolean} [params.kerning]
 * @param {Array<number>} [params.imageObjIndices=[]]
 * @param {?string} [params.imageName=null]
 * @param {number} [params.imageAngle=0] - Angle the full-page image was already deskewed by, in degrees.
 * @param {number} [params.imageOrientation=1] - EXIF orientation of the full-page image's stored pixels.
 * @param {Array<{objIndex: number, bbox: bbox, rotation: number, orientation: number}>} [params.regionImages=[]] - Sub-page images drawn at their bboxes under the text content.
 * @param {number} [params.pageRotation=0] - User rotation (multiple of 90) written as the page's /Rotate.
 * @param {Array<Annotation>} [params.pageAnnotations=[]]
 * @param {boolean} [params.humanReadable=false]
 * @param {import('../../containers/fontContainer.js').DocFonts} [params.docFonts] - Per-document fonts.
 * @param {(message: string) => void} [params.warningHandler] - Reports each annotation skipped on error.
 */
async function ocrPageToPDF({
  pageObj,
  textScale = 1,
  inputDims,
  outputDims,
  firstObjIndex,
  parentIndex,
  proofOpacity,
  pdfFonts,
  textMode,
  angle,
  pageRotation = 0,
  rotateOrientation = false,
  rotateText = false,
  rotateBackground = false,
  confThreshHigh = 85,
  confThreshMed = 75,
  ligatures,
  kerning,
  imageObjIndices = [],
  imageName = null,
  imageAngle = 0,
  imageOrientation = 1,
  regionImages = [],
  pageAnnotations = [],
  humanReadable = false,
  docFonts,
  warningHandler,
}) {
  if (outputDims.width < 1) {
    outputDims = inputDims;
  }

  const noTextContent = !pageObj || pageObj.lines.length === 0;
  const noImageContent = (!imageName || !imageObjIndices || imageObjIndices.length === 0) && regionImages.length === 0;

  const pageIndex = firstObjIndex;
  let pageObjStr = `${String(pageIndex)} 0 obj\n<</Type/Page/MediaBox[0 0 ${String(outputDims.width)} ${String(outputDims.height)}]`;

  if (rotateOrientation && (angle > 45 && angle < 135 || angle > 225 && angle < 315)) {
    pageObjStr = `${String(pageIndex)} 0 obj\n<</Type/Page/MediaBox[0 0 ${String(outputDims.height)} ${String(outputDims.width)}]`;
  }

  pageObjStr += `/Parent ${parentIndex} 0 R`;
  if (pageRotation) pageObjStr += `/Rotate ${((pageRotation % 360) + 360) % 360}`;

  /** @type {Array<string | import('./writePdfStreams.js').PdfBinaryObject>} */
  const pdfObj = [];
  let pdfFontsUsed = /** @type {Set<PdfFontInfo>} */ (new Set());

  if (noTextContent && noImageContent) {
    pageObjStr += '/Resources<<>>';
    pageObjStr += `/Contents ${String(firstObjIndex + 1)} 0 R`;
    // Empty content stream: keep uncompressed — a FlateDecode header would
    // grow it from 0 bytes to ~10 bytes of overhead for no win.
    pdfObj.push(`${String(firstObjIndex + 1)} 0 obj\n<</Length 0 >>\nstream\n\nendstream\nendobj\n\n`);
  } else {
    let resourceDictObjStr = `${String(firstObjIndex + 1)} 0 obj\n<<`;

    pageObjStr += `/Contents ${String(firstObjIndex + 2)} 0 R`;
    pageObjStr += `/Resources ${String(firstObjIndex + 1)} 0 R`;

    let imageResourceStr = '';
    let imageContentObjStr = '';

    const hasFullPageImage = imageName && imageObjIndices.length > 0;
    if (hasFullPageImage || regionImages.length > 0) {
      imageResourceStr = createImageResourceDict([...imageObjIndices, ...regionImages.map((r) => r.objIndex)]);
    }

    if (hasFullPageImage) {
      let rotation = (rotateBackground ? (angle ?? 0) : 0) - imageAngle;
      if (Math.abs(rotation) <= 0.05) rotation = 0;

      let x = 0;
      let y = 0;
      if (rotateOrientation && (rotation > 45 && rotation < 135 || rotation > 225 && rotation < 315)) {
        x = (outputDims.height - outputDims.width) / 2;
        y = (outputDims.width - outputDims.height) / 2;
      }

      imageContentObjStr += drawImageCommands(imageName, x, y, outputDims.width, outputDims.height, rotation, imageOrientation);
    }

    // Resource names are positional in the combined index list, so region names start after the full-page entries.
    regionImages.forEach((r, j) => {
      const w = r.bbox.right - r.bbox.left;
      const h = r.bbox.bottom - r.bbox.top;
      imageContentObjStr += drawImageCommands(`Im${imageObjIndices.length + j}`, r.bbox.left, outputDims.height - r.bbox.bottom, w, h, r.rotation, r.orientation);
    });

    if (noTextContent) {
      resourceDictObjStr += imageResourceStr;
      resourceDictObjStr += '>>\nendobj\n\n';
      pdfObj.push(resourceDictObjStr);
      pdfObj.push(await encodeStreamObject(firstObjIndex + 2, imageContentObjStr, { humanReadable }));
    } else {
      const textDims = { width: outputDims.width / textScale, height: outputDims.height / textScale };
      const textResult = await ocrPageToPDFStream(pageObj, textDims, pdfFonts, textMode, angle, docFonts,
        rotateText, rotateBackground, confThreshHigh, confThreshMed, { ligatures, kerning });
      pdfFontsUsed = textResult.pdfFontsUsed;
      let textStr = textResult.textContentObjStr;
      // `ocrPageToPDFStream` rounds font sizes to whole units of `pageObj`.
      // Scaling the emitted stream with `cm` keeps `pageObj` in its finer units so font sizes do not round to whole points.
      if (textScale !== 1 && textStr) textStr = `q ${textScale} 0 0 ${textScale} 0 0 cm\n${textStr}Q\n`;

      let pdfFontsStr = '';
      for (const font of pdfFontsUsed) {
        pdfFontsStr += `${String(font.name)} ${String(font.objN)} 0 R\n`;
      }

      resourceDictObjStr += `/Font<<${pdfFontsStr}>>`;
      resourceDictObjStr += imageResourceStr;

      // Use `GSO` prefix to avoid conflicts with other graphics states, which are normally named `/GS[n]` by convention.
      if (['proof', 'eval'].includes(textMode)) {
        resourceDictObjStr += `/ExtGState<</GSO1 <</ca ${proofOpacity}>>>>`;
      }

      resourceDictObjStr += '>>\nendobj\n\n';

      pdfObj.push(resourceDictObjStr);
      pdfObj.push(await encodeStreamObject(firstObjIndex + 2, `${imageContentObjStr}${textStr}`, { humanReadable }));
    }
  }

  // Build annotation objects.
  // pdfObj contains 0 items (empty page) or 2 items (resourceDict + contentStream).
  // The page dict (prepended below) is always at firstObjIndex, so annotation objects
  // start at firstObjIndex + pdfObj.length + 1.
  if (pageAnnotations.length > 0) {
    const annotObjStart = firstObjIndex + pdfObj.length + 1;
    const highlightAnns = pageAnnotations.filter((a) => a.type == null || TEXT_MARKUP_ANNOT_TYPES.has(a.type));
    const { objectTexts, annotRefs } = buildHighlightAnnotObjects(highlightAnns, annotObjStart, outputDims, warningHandler);
    for (const text of objectTexts) pdfObj.push(text);
    const shapes = buildShapeAnnotObjects(pageAnnotations.filter((a) => SHAPE_ANNOT_TYPES.has(a.type)), annotObjStart + objectTexts.length, outputDims, warningHandler);
    for (const text of shapes.objectTexts) pdfObj.push(text);
    const ft = buildFreeTextAnnotObjects(pageAnnotations.filter((a) => a.type === 'freetext'), annotObjStart + objectTexts.length + shapes.objectTexts.length, outputDims, warningHandler);
    for (const text of ft.objectTexts) pdfObj.push(text);
    const textAnnotStart = annotObjStart + objectTexts.length + shapes.objectTexts.length + ft.objectTexts.length;
    const textAnnots = buildTextAnnotObjects(pageAnnotations.filter((a) => a.type === 'text'), textAnnotStart, outputDims, warningHandler);
    for (const text of textAnnots.objectTexts) pdfObj.push(text);
    pageObjStr += `/Annots [${[...annotRefs, ...shapes.annotRefs, ...ft.annotRefs, ...textAnnots.annotRefs].join(' ')}]`;
  }

  pageObjStr += '>>\nendobj\n\n';
  pdfObj.unshift(pageObjStr);

  return { pdfObj, pdfFontsUsed };
}
