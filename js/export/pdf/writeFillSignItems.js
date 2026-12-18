// These ops are only correct inside the caller's overlay `cm`, which applies px-to-pt scaling and page rotation.
import { createImageObjects, drawImageCommands } from './writePdfImages.js';
import { base64ToBytes } from '../../utils/imageUtils.js';

/**
 * Build the content operators for a page's fill & sign items.
 * @param {Object} args
 * @param {Annotation[]} args.pageAnnotations
 * @param {?{width: number, height: number}} args.pixelDims
 * @param {() => number} args.allocObjNum
 * @param {(obj: {objNum: number, content: string | import('./writePdfStreams.js').PdfBinaryObject}) => void} args.pushObj
 * @param {boolean} args.humanReadable
 * @param {?function(string): void} [args.warningHandler]
 * @returns {Promise<?{ ops: string, xobjEntriesStr: string }>}
 */
export async function buildFillItemOps({
  pageAnnotations, pixelDims, allocObjNum, pushObj, humanReadable, warningHandler,
}) {
  const items = /** @type {Array<AnnotationInk | AnnotationScribeFillSignImage>} */ (pageAnnotations.filter((a) => a.type === 'ink' || a.type === 'scribeFillSignImage'));
  if (items.length === 0 || !pixelDims) return null;
  const pixH = pixelDims.height;
  const fmt = (v) => String(Math.round(v * 100) / 100);
  let ops = '';
  let xobjEntriesStr = '';

  for (const item of items) {
    if (item.type === 'ink') {
      const colorM = /^#([0-9A-Fa-f]{6})$/.exec(item.color || '#000000');
      const [r, g, b] = colorM
        ? [0, 2, 4].map((o) => Math.round((parseInt(colorM[1].slice(o, o + 2), 16) / 255) * 1000) / 1000)
        : [0, 0, 0];
      ops += `q\n${r} ${g} ${b} RG\n${fmt(item.width)} w\n1 J\n1 j\n`;
      for (const stroke of item.strokes || []) {
        if (!stroke.length) continue;
        ops += `${fmt(stroke[0][0])} ${fmt(pixH - stroke[0][1])} m\n`;
        for (let p = 1; p < stroke.length; p++) ops += `${fmt(stroke[p][0])} ${fmt(pixH - stroke[p][1])} l\n`;
        // A single tap still draws because round caps turn a zero-length segment into a dot.
        if (stroke.length === 1) ops += `${fmt(stroke[0][0])} ${fmt(pixH - stroke[0][1])} l\n`;
        ops += 'S\n';
      }
      ops += 'Q\n';
      continue;
    }

    if (!/^data:image\/(png|jpeg);base64,/.test(item.imageData || '')) {
      if (typeof warningHandler === 'function') warningHandler('A placed image is not a PNG/JPEG data URL; it was left out of the export.');
      continue;
    }
    let objNum;
    let orientation = 1;
    try {
      const made = await createImageObjects(base64ToBytes(item.imageData), allocObjNum, { alpha: 'smask', humanReadable });
      for (const o of made.objects) pushObj(o);
      objNum = made.objNum;
      orientation = made.orientation;
    } catch (err) {
      if (typeof warningHandler === 'function') warningHandler(`A placed image could not be embedded (${err instanceof Error ? err.message : String(err)}); it was left out of the export.`);
      continue;
    }
    const name = `SigImg${objNum}`;
    xobjEntriesStr += `/${name} ${objNum} 0 R\n`;
    const {
      left, top, right, bottom,
    } = item.bbox;
    ops += drawImageCommands(name, left, pixH - bottom, right - left, bottom - top, 0, orientation);
  }

  if (!ops) return null;
  return { ops, xobjEntriesStr };
}
