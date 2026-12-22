import { ca } from '../../canvasAdapter.js';
import { deflateBytes } from './writePdfStreams.js';
import {
  detectImageFormat, getPngIHDRInfo, parseJpegHeader, upFilterRows,
} from '../../utils/imageUtils.js';
import { hex } from './writePdfFonts.js';
import { JPEG_APP1_MARKERS, stripJpegMetadata } from '../../pdf/metadata/imageMetadata.js';

/**
 * @param {number} x
 */
const formatNum = (x) => String(Math.round(x * 1e6) / 1e6);

/**
 * @typedef {{ objNum: number, content: string | import('./writePdfStreams.js').PdfBinaryObject }} ImageObject
 */

/**
 * The concatenated IDAT payload of a PNG, and whether the file carries a tRNS chunk.
 * @param {Uint8Array} pngBytes
 * @returns {{ idat: Uint8Array, hasTrns: boolean }}
 */
function readPngChunks(pngBytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (pngBytes[i] !== signature[i]) throw new Error('Invalid PNG file signature');
  }
  let offset = 8;
  const idatChunks = [];
  let hasTrns = false;
  while (offset < pngBytes.length) {
    const length = ((pngBytes[offset] << 24) | (pngBytes[offset + 1] << 16) | (pngBytes[offset + 2] << 8) | pngBytes[offset + 3]) >>> 0;
    offset += 4;
    const type = String.fromCharCode(pngBytes[offset], pngBytes[offset + 1], pngBytes[offset + 2], pngBytes[offset + 3]);
    offset += 4;
    if (type === 'IDAT') idatChunks.push(pngBytes.subarray(offset, offset + length));
    else if (type === 'tRNS') hasTrns = true;
    else if (type === 'IEND') break;
    offset += length + 4;
  }
  if (idatChunks.length === 0) throw new Error('No IDAT chunks found in PNG file');
  const idat = new Uint8Array(idatChunks.reduce((acc, chunk) => acc + chunk.length, 0));
  let pos = 0;
  for (const chunk of idatChunks) {
    idat.set(chunk, pos);
    pos += chunk.length;
  }
  return { idat, hasTrns };
}

/**
 * An image XObject holding `stream`.
 * @param {number} objNum
 * @param {string} entries - The dictionary entries after `/Subtype /Image`, each ending in a newline.
 * @param {Uint8Array} stream
 * @param {'FlateDecode'|'DCTDecode'} filter
 * @param {?string} parms - The filter's decode parameters, or null.
 * @param {boolean} humanReadable - Wraps the stream in ASCIIHexDecode.
 * @returns {ImageObject}
 */
export function imageObject(objNum, entries, stream, filter, parms, humanReadable) {
  const dict = `${objNum} 0 obj\n<</Type /XObject\n/Subtype /Image\n${entries}`;
  if (humanReadable) {
    const hexStr = hex(stream);
    const decodeParms = parms ? `/DecodeParms [ null ${parms} ]\n` : '';
    return { objNum, content: `${dict}${decodeParms}/Filter [ /ASCIIHexDecode /${filter} ]\n/Length ${hexStr.length}\n>>\nstream\n${hexStr}\nendstream\nendobj\n\n` };
  }
  return {
    objNum,
    content: {
      header: `${dict}${parms ? `/DecodeParms ${parms}\n` : ''}/Filter /${filter}\n/Length ${stream.length}\n>>\nstream\n`,
      streamData: stream,
      trailer: '\nendstream\nendobj\n\n',
    },
  };
}

/**
 * Build PDF image XObjects from RGBA pixels as 8-bit gray or RGB samples.
 * @param {{ width: number, height: number, data: Uint8ClampedArray|Uint8Array }} imageData
 * @param {() => number} allocObjNum
 * @param {object} options
 * @param {'flatten'|'smask'} options.alpha - `'smask'` emits a soft mask when `alpha < 255` exists, while `'flatten'` expects pre-composited pixels.
 * @param {boolean} [options.gray=false] - Write the red channel alone as `/DeviceGray`.
 * @param {boolean} options.humanReadable
 * @returns {Promise<{ objNum: number, objects: ImageObject[] }>} Image XObjects in `allocObjNum` allocation order.
 */
export async function imageDataToObjects(imageData, allocObjNum, { alpha, gray = false, humanReadable }) {
  const { width, height, data } = imageData;
  const objects = [];
  let smaskEntry = '';
  if (alpha === 'smask') {
    let opaque = true;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 255) { opaque = false; break; }
    }
    if (!opaque) {
      // Allocate before the main image so `objects` stays in `allocObjNum` order for sequential xref writers.
      const smaskObjNum = allocObjNum();
      const mask = await deflateBytes(upFilterRows(data, width, height, 'alpha'));
      objects.push(imageObject(smaskObjNum, `/Width ${width}\n/Height ${height}\n/ColorSpace /DeviceGray\n/BitsPerComponent 8\n`, mask, 'FlateDecode', `<</Predictor 15 /Colors 1 /BitsPerComponent 8 /Columns ${width} >>`, humanReadable));
      smaskEntry = `/SMask ${smaskObjNum} 0 R\n`;
    }
  }
  const objNum = allocObjNum();
  const samples = await deflateBytes(upFilterRows(data, width, height, gray ? 'gray' : 'rgb'));
  objects.push(imageObject(objNum, `/Width ${width}\n/Height ${height}\n/ColorSpace /${gray ? 'DeviceGray' : 'DeviceRGB'}\n/BitsPerComponent 8\n${smaskEntry}`, samples, 'FlateDecode', `<</Predictor 15 /Colors ${gray ? 1 : 3} /BitsPerComponent 8 /Columns ${width} >>`, humanReadable));
  return { objNum, objects };
}

/**
 * Build PDF image XObjects for encoded PNG, JPEG or WebP bytes.
 * @param {Uint8Array} bytes
 * @param {() => number} allocObjNum
 * @param {object} options
 * @param {'flatten'|'smask'} options.alpha - `'flatten'` composites transparent images onto white, while `'smask'` preserves transparency under a soft mask.
 * @param {boolean} options.humanReadable
 * @returns {Promise<{ objNum: number, orientation: number, objects: ImageObject[] }>} Image XObjects in `allocObjNum` allocation order.
 *   `orientation` is the EXIF orientation to apply when drawing the image, or 1 for non-JPEGs and untagged JPEGs.
 */
export async function createImageObjects(bytes, allocObjNum, { alpha, humanReadable }) {
  const format = detectImageFormat(bytes);
  if (format === 'jpeg') {
    const frame = parseJpegHeader(bytes);
    if (!frame) throw new Error('The JPEG has no frame header.');
    const colorSpace = { 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' }[frame.components];
    if (!colorSpace) throw new Error(`Unsupported JPEG component count: ${frame.components}`);
    // Adobe writes CMYK samples inverted, which the Decode array undoes.
    const decode = frame.components === 4 && frame.adobe ? '/Decode [1 0 1 0 1 0 1 0]\n' : '';
    // Strip APP1 when the draw matrix applies EXIF orientation so EXIF-aware decoders do not apply it twice.
    const stream = frame.orientation === 1 ? bytes : stripJpegMetadata(bytes, JPEG_APP1_MARKERS);
    const objNum = allocObjNum();
    return { objNum, orientation: frame.orientation, objects: [imageObject(objNum, `/Width ${frame.width}\n/Height ${frame.height}\n/ColorSpace /${colorSpace}\n/BitsPerComponent 8\n${decode}`, stream, 'DCTDecode', null, humanReadable)] };
  }
  const ihdr = format === 'png' ? getPngIHDRInfo(bytes) : null;
  if (ihdr) {
    const { idat, hasTrns } = readPngChunks(bytes);
    if ((ihdr.colorType === 0 || ihdr.colorType === 2) && ihdr.interlaceMethod === 0 && !hasTrns) {
      const colors = ihdr.colorType === 2 ? 3 : 1;
      const objNum = allocObjNum();
      // FlateDecode /BitsPerComponent defaults to 8 and does not inherit from the image dictionary, so non-8-bit PNGs need it repeated here.
      return { objNum, orientation: 1, objects: [imageObject(objNum, `/Width ${ihdr.width}\n/Height ${ihdr.height}\n/ColorSpace /${colors === 3 ? 'DeviceRGB' : 'DeviceGray'}\n/BitsPerComponent ${ihdr.bitDepth}\n`, idat, 'FlateDecode', `<</Predictor 15 /Colors ${colors} /BitsPerComponent ${ihdr.bitDepth} /Columns ${ihdr.width} >>`, humanReadable)] };
    }
  }
  const bitmap = await ca.createImageBitmapFromData(bytes);
  const { width, height } = bitmap;
  const canvas = await ca.createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (alpha === 'flatten') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, width, height);
  ca.closeDrawable(bitmap);
  ca.closeDrawable(canvas);
  return { orientation: 1, ...await imageDataToObjects(imageData, allocObjNum, { alpha, gray: !!ihdr && (ihdr.colorType === 0 || ihdr.colorType === 4), humanReadable }) };
}

/**
 * Creates a resource dictionary entry for images
 * @param {Array<number>} imageObjIndices - Array of image object indices
 * @returns {string} Resource dictionary XObject entries
 */
export function createImageResourceDict(imageObjIndices) {
  if (imageObjIndices.length === 0) return '';

  let resourceStr = '/XObject<<';
  imageObjIndices.forEach((objIndex, i) => {
    resourceStr += `/Im${String(i)} ${String(objIndex)} 0 R\n`;
  });
  resourceStr += '>>';

  return resourceStr;
}

/** PDF unit-square `cm` matrices that transform stored JPEG pixels to upright display orientation, keyed by EXIF orientation (2-8). */
const EXIF_ORIENTATION_CM = {
  2: '-1 0 0 1 1 0', 3: '-1 0 0 -1 1 1', 4: '1 0 0 -1 0 1', 5: '0 -1 -1 0 1 1', 6: '0 -1 1 0 0 1', 7: '0 1 1 0 0 0', 8: '0 1 -1 0 1 0',
};

/**
 * Generates PDF drawing commands to place an image on a page with optional rotation.
 * @param {string} imageName
 * @param {number} x - X position
 * @param {number} y - Y position
 * @param {number} width - Display width
 * @param {number} height - Display height
 * @param {number} rotation - Rotation angle in degrees (default: 0)
 * @param {number} [orientation=1] - EXIF orientation (1-8) of the stored pixels, applied inside the display box.
 * @returns {string} PDF drawing commands
 */
export function drawImageCommands(imageName, x, y, width, height, rotation = 0, orientation = 1) {
  const angle = (rotation * Math.PI) / 180;

  const centerX = x + width / 2;
  const centerY = y + height / 2;

  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  const a = width * cos;
  const b = width * sin;
  const c = -height * sin;
  const d = height * cos;

  const e = centerX - (width * cos - height * sin) / 2;
  const f = centerY - (width * sin + height * cos) / 2;

  const turn = EXIF_ORIENTATION_CM[orientation] ? `${EXIF_ORIENTATION_CM[orientation]} cm\n` : '';
  return `q\n${formatNum(a)} ${formatNum(b)} ${formatNum(c)} ${formatNum(d)} ${formatNum(e)} ${formatNum(f)} cm\n${turn}/${imageName} Do\nQ\n`;
}
