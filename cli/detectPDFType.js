import fs from 'node:fs';

import { detectPdfType } from '../js/pdf/parsePdfDoc.js';
import { writeTextChunks } from '../js/export/writeText.js';

const typeMap = {
  text: 'Text native',
  ocr: 'Image + OCR text',
  image: 'Image native',
};

/**
 * Detect a PDF file's content type and print it to the console.
 * @param {string} pdfFile - Path to PDF file.
 * @param {string} [outputPath] - Optional output path for extracted text.
 * @param {boolean} [ocrAccuracy=false] - Also print the estimated word accuracy of an existing OCR text layer.
 */
export const detectPDFType = async (pdfFile, outputPath, ocrAccuracy = false) => {
  if (!outputPath && !ocrAccuracy) {
    const pdfBytes = new Uint8Array(fs.readFileSync(pdfFile));
    const { type } = detectPdfType(pdfBytes);
    console.log('PDF Type:', typeMap[type] || 'Image native');
    return;
  }

  const { default: scribe } = await import('../scribe.js');
  const doc = await scribe.openDocument([pdfFile]);
  const type = typeMap[doc.inputData.pdfType] || 'Image native';

  if (outputPath) {
    const fd = fs.openSync(outputPath, 'w');
    try {
      for (const chunk of writeTextChunks({
        ocrCurrent: doc.pageStore.pageList(),
        reflowText: false,
        lineNumbers: false,
        pageMetrics: doc.pageMetrics,
      })) fs.writeFileSync(fd, chunk);
    } finally {
      fs.closeSync(fd);
    }
  }

  console.log('PDF Type:', type);

  if (ocrAccuracy) {
    const quality = await doc.estimateOcrLayerQuality();
    if (quality.status === 'scored') {
      console.log(`Estimated OCR layer accuracy: ${/** @type {number} */ (quality.estimatedAccuracy).toFixed(3)} (${quality.words} words on ${quality.pages} pages)`);
    } else {
      console.log(`OCR layer accuracy: not estimated (${quality.status})`);
    }
  }

  await scribe.terminate();
};
