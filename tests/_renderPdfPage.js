import {
  findXrefOffset, parseXref, getPageObjects,
} from '../js/pdf/parsePdfUtils.js';
import { ObjectCache } from '../js/pdf/objectCache.js';
import { renderPdfPageAsImage } from '../js/pdf/renderPdfPage.js';
import { ca } from '../js/canvasAdapter.js';
import { bytesToDataUrl } from '../js/utils/imageUtils.js';

/**
 * Render one page of a PDF to a PNG data URL.
 * @param {Uint8Array|ArrayBuffer} pdfData
 * @param {number} pageIndex
 * @returns {Promise<{dataUrl: string, ok: boolean}>}
 */
export async function renderPdfPage(pdfData, pageIndex) {
  if (typeof process !== 'undefined') await ca.getCanvasNode();
  const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData);
  const objCache = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
  const page = getPageObjects(objCache)[pageIndex];
  try {
    const result = await renderPdfPageAsImage(
      page.objText, objCache, page.cropBox || page.mediaBox,
      pageIndex, page.rotate,
    );
    return { dataUrl: bytesToDataUrl(/** @type {Uint8Array} */ (result.bytes), 'png'), ok: result.ok };
  } finally {
    if (typeof process !== 'undefined') {
      ca.unregisterFontsMatching((n) => n.startsWith(`_pdf_d${objCache.docId}_`));
    }
  }
}
