import {
  findXrefOffset, parseXref, getPageObjects,
} from '../js/pdf/parsePdfUtils.js';
import { ObjectCache } from '../js/pdf/objectCache.js';
import { renderPdfPageAsImage } from '../js/pdf/renderPdfPage.js';
import { ca } from '../js/canvasAdapter.js';

/**
 * Render one page of a PDF to a PNG data URL.
 * @param {Uint8Array|ArrayBuffer} pdfData
 * @param {number} pageIndex
 * @returns {Promise<{dataUrl: string}>}
 */
export async function renderPdfPage(pdfData, pageIndex) {
  if (typeof process !== 'undefined') await ca.getCanvasNode();
  const bytes = pdfData instanceof Uint8Array ? pdfData : new Uint8Array(pdfData);
  const objCache = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
  const page = getPageObjects(objCache)[pageIndex];
  try {
    return await renderPdfPageAsImage(
      page.objText, objCache, page.cropBox || page.mediaBox,
      pageIndex, page.rotate,
    );
  } finally {
    if (typeof process !== 'undefined') {
      ca.unregisterFontsMatching((n) => n.startsWith(`_pdf_d${objCache.docId}_`));
    }
  }
}
