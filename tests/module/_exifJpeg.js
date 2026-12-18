import { ca } from '../../js/canvasAdapter.js';

/**
 * An EXIF APP1 segment whose IFD0 holds one tag, Orientation.
 * @param {number} orientation - The EXIF value, 1 to 8.
 * @param {boolean} [littleEndian=false] - Write the TIFF header and values in the `II` byte order instead of `MM`.
 * @returns {Uint8Array}
 */
export function exifApp1(orientation, littleEndian = false) {
  const u16 = (v) => (littleEndian ? [v & 0xFF, v >> 8] : [v >> 8, v & 0xFF]);
  const u32 = (v) => (littleEndian ? [v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, v >>> 24] : [v >>> 24, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
  const tiff = [
    ...(littleEndian ? [0x49, 0x49] : [0x4D, 0x4D]), ...u16(42), ...u32(8),
    ...u16(1),
    ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0,
    ...u32(0),
  ];
  const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  return new Uint8Array([0xFF, 0xE1, (payload.length + 2) >> 8, (payload.length + 2) & 0xFF, ...payload]);
}

/**
 * Return a copy of `jpeg` with `segment` inserted after SOI or the SOF frame header.
 * @param {Uint8Array} jpeg
 * @param {Uint8Array} segment
 * @param {{ afterSof?: boolean, fill?: number }} [placement] - Insert after the SOF header when `afterSof` is true, preceded by `fill` 0xFF bytes.
 * @returns {Uint8Array}
 */
export function insertJpegSegment(jpeg, segment, { afterSof = false, fill = 0 } = {}) {
  let at = 2;
  if (afterSof) {
    let i = 2;
    while (i + 3 < jpeg.length) {
      const next = i + 2 + ((jpeg[i + 2] << 8) | jpeg[i + 3]);
      if (jpeg[i + 1] >= 0xC0 && jpeg[i + 1] <= 0xC2) { at = next; break; }
      i = next;
    }
  }
  const out = new Uint8Array(jpeg.length + fill + segment.length);
  out.set(jpeg.subarray(0, at), 0);
  out.fill(0xFF, at, at + fill);
  out.set(segment, at + fill);
  out.set(jpeg.subarray(at), at + fill + segment.length);
  return out;
}

/**
 * Encode `picture` as an EXIF-oriented JPEG that displays upright when `orientation` is applied.
 * @param {{ width: number, height: number }} picture - The upright picture, as a bitmap or canvas.
 * @param {number} orientation - The EXIF value, 1 to 8.
 * @param {{ littleEndian?: boolean, afterSof?: boolean, fill?: number }} [placement] - How the APP1 segment is written and placed.
 * @returns {Promise<Uint8Array>}
 */
export async function orientedJpeg(picture, orientation, placement = {}) {
  const w = picture.width;
  const h = picture.height;
  const canvas = await ca.createCanvas(orientation >= 5 ? h : w, orientation >= 5 ? w : h);
  const ctx = canvas.getContext('2d');
  const m = {
    1: [1, 0, 0, 1, 0, 0],
    2: [-1, 0, 0, 1, w, 0],
    3: [-1, 0, 0, -1, w, h],
    4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, -1, 1, 0, 0, w],
    7: [0, -1, -1, 0, h, w],
    8: [0, 1, -1, 0, h, 0],
  }[orientation];
  ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
  ctx.drawImage(/** @type {CanvasImageSource} */ (picture), 0, 0);
  const jpeg = await ca.encodeCanvas(canvas, 'image/jpeg', 1);
  ca.closeDrawable(canvas);
  return insertJpegSegment(jpeg, exifApp1(orientation, placement.littleEndian), placement);
}
