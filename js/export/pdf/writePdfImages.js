import { ca } from '../../canvasAdapter.js';
import { deflateBytes } from './writePdfStreams.js';
import { base64ToBytes, getPngIHDRInfo, upFilterRows } from '../../utils/imageUtils.js';
import { hex } from './writePdfFonts.js';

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
 * The frame header of a JPEG, and whether an Adobe APP14 segment precedes it.
 * @param {Uint8Array} bytes
 * @returns {?{ width: number, height: number, components: number, adobe: boolean }}
 */
function parseJpegHeader(bytes) {
  let adobe = false;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xFF) { i++; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xFF) { i++; continue; }
    // Standalone markers carry no length.
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
    if (marker === 0xDA || marker === 0xD9) return null;
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (marker === 0xEE && bytes[i + 4] === 0x41 && bytes[i + 5] === 0x64 && bytes[i + 6] === 0x6F && bytes[i + 7] === 0x62 && bytes[i + 8] === 0x65) adobe = true;
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      return {
        height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8], components: bytes[i + 9], adobe,
      };
    }
    i += 2 + length;
  }
  return null;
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
function imageObject(objNum, entries, stream, filter, parms, humanReadable) {
  const dict = `${objNum} 0 obj\n<</Type /XObject\n/Subtype /Image\n${entries}`;
  if (humanReadable) {
    const hexStr = hex(stream.slice().buffer);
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
 * Build PDF image XObjects for a PNG or JPEG data URL.
 * @param {string} dataUrl
 * @param {() => number} allocObjNum
 * @param {object} options
 * @param {'flatten'|'smask'} options.alpha - `'flatten'` composites transparent PNGs onto white, while `'smask'` preserves transparency under a soft mask.
 * @param {boolean} options.humanReadable
 * @returns {Promise<{ objNum: number, objects: ImageObject[] }>} Image XObjects in `allocObjNum` allocation order.
 */
export async function createImageObjects(dataUrl, allocObjNum, { alpha, humanReadable }) {
  const bytes = base64ToBytes(dataUrl);
  if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
    const frame = parseJpegHeader(bytes);
    if (!frame) throw new Error('The JPEG has no frame header.');
    const colorSpace = { 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' }[frame.components];
    if (!colorSpace) throw new Error(`Unsupported JPEG component count: ${frame.components}`);
    // Adobe writes CMYK samples inverted, which the Decode array undoes.
    const decode = frame.components === 4 && frame.adobe ? '/Decode [1 0 1 0 1 0 1 0]\n' : '';
    const objNum = allocObjNum();
    return { objNum, objects: [imageObject(objNum, `/Width ${frame.width}\n/Height ${frame.height}\n/ColorSpace /${colorSpace}\n/BitsPerComponent 8\n${decode}`, bytes, 'DCTDecode', null, humanReadable)] };
  }
  const ihdr = getPngIHDRInfo(bytes);
  const { idat, hasTrns } = readPngChunks(bytes);
  if ((ihdr.colorType === 0 || ihdr.colorType === 2) && ihdr.interlaceMethod === 0 && !hasTrns) {
    const colors = ihdr.colorType === 2 ? 3 : 1;
    const objNum = allocObjNum();
    // The predictor's own BitsPerComponent defaults to 8, so any other depth must be repeated in the parameters.
    return { objNum, objects: [imageObject(objNum, `/Width ${ihdr.width}\n/Height ${ihdr.height}\n/ColorSpace /${colors === 3 ? 'DeviceRGB' : 'DeviceGray'}\n/BitsPerComponent ${ihdr.bitDepth}\n`, idat, 'FlateDecode', `<</Predictor 15 /Colors ${colors} /BitsPerComponent ${ihdr.bitDepth} /Columns ${ihdr.width} >>`, humanReadable)] };
  }
  const bitmap = await ca.getImageBitmap(dataUrl);
  const canvas = await ca.createCanvas(ihdr.width, ihdr.height);
  const ctx = canvas.getContext('2d');
  if (alpha === 'flatten') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, ihdr.width, ihdr.height);
  }
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, ihdr.width, ihdr.height);
  ca.closeDrawable(bitmap);
  ca.closeDrawable(canvas);
  return imageDataToObjects(imageData, allocObjNum, { alpha, gray: ihdr.colorType === 0 || ihdr.colorType === 4, humanReadable });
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

/**
 * Generates PDF drawing commands to place an image on a page with optional rotation
 * @param {string} imageName
 * @param {number} x - X position
 * @param {number} y - Y position
 * @param {number} width - Display width
 * @param {number} height - Display height
 * @param {number} rotation - Rotation angle in degrees (default: 0)
 * @returns {string} PDF drawing commands
 */
export function drawImageCommands(imageName, x, y, width, height, rotation = 0) {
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

  return `q\n${formatNum(a)} ${formatNum(b)} ${formatNum(c)} ${formatNum(d)} ${formatNum(e)} ${formatNum(f)} cm\n/${imageName} Do\nQ\n`;
}
