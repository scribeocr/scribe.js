import { ensureGlyphSetForText } from './fontContainerMain.js';
import { gs } from './generalWorkerMain.js';
import { ca } from './canvasAdapter.js';
import { scribeDocDefaults } from './containers/scribeDocDefaults.js';
import ocr from './objects/ocrObjects.js';

/** @typedef {import('./containers/scribeDoc.js').ScribeDoc} ScribeDoc */

/**
 * @typedef {Object} CompDebugParams
 * @property {HTMLCanvasElement|OffscreenCanvas} [canvas] - Existing canvas to draw onto, or omit to create a new one.
 * @property {Array<Array<CompDebug>>} compDebugArrArr
 */

/**
 * @param {CompDebugParams} args
 */
export async function drawDebugImages(args) {
  let canvas = args.canvas;
  const compDebugArrArr = args.compDebugArrArr;

  let top = 5;

  let canvasHeight = 5;
  let canvasWidth = 200;

  compDebugArrArr.forEach((a) => {
    a.forEach((x) => {
      canvasHeight += x.dims.height + 25;
      canvasWidth = Math.max(x.dims.width * 3 + 30, canvasWidth);
    });
  });

  if (!canvas) {
    canvas = await ca.createCanvas(canvasWidth, canvasHeight);
  } else {
    canvas.height = canvasHeight;
    canvas.width = canvasWidth;
  }

  const ctx = canvas.getContext('2d');

  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  const fontSize = 10;
  ctx.fillStyle = 'black';
  ctx.font = `${fontSize}px NimbusSans`;

  for (const compDebugArr of compDebugArrArr) {
    for (const compDebugObj of compDebugArr) {
      // Whether "B" option is chosen
      let chosen = compDebugObj.errorRawB < compDebugObj.errorRawA;
      if (compDebugObj.errorAdjB && compDebugObj.errorAdjA) {
        chosen = compDebugObj.errorAdjB < compDebugObj.errorAdjA;
      }

      // Set a minimum width so the metrics are always readable
      const colWidth = Math.max(compDebugObj.dims.width, 50);

      // Calculating position and size based on provided values
      const rectX = 5 + colWidth + 10 + Number(chosen) * (colWidth + 10) - 3;
      const rectY = top - 3;
      const rectWidth = compDebugObj.dims.width + 6;
      const rectHeight = compDebugObj.dims.height + 6;

      // Drawing the rectangle
      ctx.fillRect(rectX, rectY, rectWidth, rectHeight);

      const images = await Promise.all([compDebugObj.imageRaw, compDebugObj.imageA, compDebugObj.imageB]
        .map((image) => (image ? ca.createImageBitmapFromData(image) : null)));
      for (let i = 0; i < images.length; i++) {
        if (images[i]) ctx.drawImage(images[i], 5 + i * (colWidth + 10), top);
      }

      if (compDebugObj.errorRawA || compDebugObj.errorAdjA) {
        let debugStr1 = '';
        if (compDebugObj.errorAdjA) debugStr1 += `${String(Math.round((compDebugObj.errorAdjA) * 1e3) / 1e3)} `;
        if (compDebugObj.errorRawA) debugStr1 += `[${String(Math.round((compDebugObj.errorRawA) * 1e3) / 1e3)}]`;
        ctx.fillText(debugStr1, 5 + colWidth + 10, top + compDebugObj.dims.height + fontSize + 3);
      }

      if (compDebugObj.errorRawB || compDebugObj.errorAdjB) {
        let debugStr2 = '';
        if (compDebugObj.errorRawB) debugStr2 += `${String(Math.round((compDebugObj.errorRawB) * 1e3) / 1e3)} `;
        if (compDebugObj.errorAdjB) debugStr2 += `[${String(Math.round((compDebugObj.errorAdjB) * 1e3) / 1e3)}]`;
        ctx.fillText(debugStr2, 5 + 2 * (colWidth + 10), top + compDebugObj.dims.height + fontSize + 3);
      }

      top += compDebugObj.dims.height + 25;
    }
  }

  return canvas;
}

/**
 * Render a page to a canvas, including the OCR text drawn over the page image.
 * @param {ScribeDoc} doc
 * @param {OcrPage} page
 * @param {Object} [options]
 * @param {boolean} [options.autoRotate] - Defaults to `scribeDocDefaults.autoRotate`.
 */
export async function renderPageStatic(doc, page, options = {}) {
  const autoRotate = options.autoRotate ?? scribeDocDefaults.autoRotate;
  await ensureGlyphSetForText(ocr.getPageText(page), doc);
  const image = await doc.images.getNative(page.n);

  return gs.renderPageStaticImp({
    page,
    image,
    angle: doc.pageMetrics[page.n].angle,
    autoRotate,
    docId: doc.fonts.id,
  });
}
