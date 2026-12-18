/**
 * The format of an encoded image, read from its signature bytes.
 * @param {Uint8Array} bytes
 * @returns {('png'|'jpeg'|'webp')}
 */
export function detectImageFormat(bytes) {
  if (bytes[0] === 0xFF && bytes[1] === 0xD8) return 'jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp';
  throw new Error('Unsupported image type');
}

export function imageStrToBlob(imgStr) {
  const imgData = base64ToBytes(imgStr);

  const imgBlob = new Blob([imgData], { type: 'application/octet-stream' });

  return imgBlob;
}

/**
 * Decode base64, bare or in a data URL, to bytes.
 * @param {string} base64
 * @returns {Uint8Array} Plain Uint8Array backed by an exact-sized ArrayBuffer that is safe to transfer.
 */
export function base64ToBytes(base64) {
  const commaIndex = base64.slice(0, 100).indexOf(',');
  if (commaIndex > 0) {
    base64 = base64.slice(commaIndex + 1);
  }
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64);
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    // Small Buffer.from results share Node's internal pool, so copy them to get an exact-sized ArrayBuffer that can be transferred.
    return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength ? new Uint8Array(buf.buffer) : new Uint8Array(buf);
  }
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encode bytes as base64.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  // `String.fromCharCode(...arr)` throws RangeError above ~125k bytes.
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return btoa(binary);
}

/**
 * Encode image bytes as a `data:image/...;base64,` URL.
 * @param {Uint8Array} bytes
 * @param {'png'|'jpeg'|'webp'} format
 * @returns {string}
 */
export function bytesToDataUrl(bytes, format) {
  return `data:image/${format};base64,${bytesToBase64(bytes)}`;
}

/**
 * The IHDR chunk of a PNG.
 *
 * @param {Uint8Array<ArrayBufferLike>} bytes
 * @returns {PngIHDRInfo}
 */
export function getPngIHDRInfo(bytes) {
  // The IHDR chunk data starts at byte 16 (after PNG signature and IHDR chunk header)
  // Width: bytes 16-19 (4 bytes, big-endian)
  const width = (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];

  // Height: bytes 20-23 (4 bytes, big-endian)
  const height = (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];

  // Bit depth: byte 24 (1 byte)
  const bitDepth = bytes[24];

  // Color type: byte 25 (1 byte)
  const colorType = bytes[25];

  // Compression method: byte 26 (1 byte, always 0 for PNG)
  const compressionMethod = bytes[26];

  // Filter method: byte 27 (1 byte, always 0 for PNG)
  const filterMethod = bytes[27];

  // Interlace method: byte 28 (1 byte, 0=none, 1=Adam7)
  const interlaceMethod = bytes[28];

  return {
    width,
    height,
    bitDepth,
    colorType,
    compressionMethod,
    filterMethod,
    interlaceMethod,
  };
}

/**
 * The frame header of a JPEG, its EXIF orientation, and whether an Adobe APP14 segment is present.
 * @param {Uint8Array} bytes
 * @returns {?{ width: number, height: number, components: number, adobe: boolean, orientation: number }}
 *   `orientation` is the EXIF Orientation value, 1 to 8, and 1 when the tag is absent or out of range.
 *   Null when no frame header is found.
 */
export function parseJpegHeader(bytes) {
  /** @type {?{ width: number, height: number, components: number }} */
  let frame = null;
  let adobe = false;
  let orientation = 1;
  let exifSeen = false;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xFF) { i++; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xFF) { i++; continue; }
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
    if (marker === 0xDA || marker === 0xD9) break;
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    const end = i + 2 + length;
    if (length < 2 || end > bytes.length) break;
    if (marker === 0xEE && length >= 7 && bytes[i + 4] === 0x41 && bytes[i + 5] === 0x64 && bytes[i + 6] === 0x6F && bytes[i + 7] === 0x62 && bytes[i + 8] === 0x65) {
      adobe = true;
    } else if (marker === 0xE1 && !exifSeen && length >= 16
      && bytes[i + 4] === 0x45 && bytes[i + 5] === 0x78 && bytes[i + 6] === 0x69 && bytes[i + 7] === 0x66 && bytes[i + 8] === 0 && bytes[i + 9] === 0) {
      exifSeen = true;
      const tiff = i + 10;
      const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      if (little || (bytes[tiff] === 0x4D && bytes[tiff + 1] === 0x4D)) {
        const u16 = (/** @type {number} */ p) => (little ? bytes[p] | (bytes[p + 1] << 8) : (bytes[p] << 8) | bytes[p + 1]);
        const ifd = tiff + ((little ? bytes[tiff + 4] | (bytes[tiff + 5] << 8) | (bytes[tiff + 6] << 16) | (bytes[tiff + 7] << 24)
          : (bytes[tiff + 4] << 24) | (bytes[tiff + 5] << 16) | (bytes[tiff + 6] << 8) | bytes[tiff + 7]) >>> 0);
        const entries = ifd + 2 <= end ? u16(ifd) : 0;
        for (let e = ifd + 2; e + 12 <= end && e < ifd + 2 + entries * 12; e += 12) {
          if (u16(e) === 0x0112) {
            const value = u16(e + 2) === 3 ? u16(e + 8) : 0;
            if (value >= 1 && value <= 8) orientation = value;
            break;
          }
        }
      }
    } else if (!frame && marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC && length >= 8) {
      frame = { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8], components: bytes[i + 9] };
    }
    i = end;
  }
  return frame ? { ...frame, adobe, orientation } : null;
}

/**
 * The canvas size of a WebP image, read from its first chunk.
 * @param {Uint8Array} bytes
 * @returns {dims}
 */
export function getWebpDimensions(bytes) {
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
    return { width: (bytes[26] | (bytes[27] << 8)) & 0x3FFF, height: (bytes[28] | (bytes[29] << 8)) & 0x3FFF };
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2F) {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return { width: (bits & 0x3FFF) + 1, height: ((bits >>> 14) & 0x3FFF) + 1 };
  }
  if (chunk === 'VP8X' && bytes.length >= 30) {
    return { width: (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1, height: (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1 };
  }
  throw new Error('Could not find dimensions in the WebP image.');
}

/**
 * Apply the PNG Up filter to RGBA pixel data, keeping only the channels `output` names.
 * @param {Uint8ClampedArray|Uint8Array} data - RGBA pixel bytes, length width*height*4.
 * @param {number} width
 * @param {number} height
 * @param {'rgb'|'gray'|'alpha'} output - `gray` keeps the red channel, `alpha` the alpha channel.
 * @returns {Uint8Array} One filter-type byte (2) per row, followed by the row's filtered samples.
 */
export function upFilterRows(data, width, height, output) {
  // Rewriting the running pointers and unrolled inner loop as per-pixel indexing costs about a third of the throughput on page-sized inputs.
  const channels = output === 'rgb' ? 3 : 1;
  const single = output === 'alpha' ? 3 : 0;
  const raw = new Uint8Array(height * (1 + width * channels));
  let d = 0;
  let s = 0;

  raw[d++] = 2;
  const row0End = width * 4;
  if (channels === 1) {
    while (s < row0End) { raw[d++] = data[s + single]; s += 4; }
  } else {
    while (s < row0End) {
      raw[d++] = data[s];
      raw[d++] = data[s + 1];
      raw[d++] = data[s + 2];
      s += 4;
    }
  }

  const rowStride = width * 4;
  for (let y = 1; y < height; y++) {
    raw[d++] = 2;
    let a = s - rowStride;
    const rowEnd = s + rowStride;
    if (channels === 1) {
      while (s < rowEnd) {
        raw[d++] = (data[s + single] - data[a + single]) & 0xFF;
        s += 4; a += 4;
      }
    } else {
      const evenEnd = s + (width & ~1) * 4;
      while (s < evenEnd) {
        raw[d++] = (data[s] - data[a]) & 0xFF;
        raw[d++] = (data[s + 1] - data[a + 1]) & 0xFF;
        raw[d++] = (data[s + 2] - data[a + 2]) & 0xFF;
        raw[d++] = (data[s + 4] - data[a + 4]) & 0xFF;
        raw[d++] = (data[s + 5] - data[a + 5]) & 0xFF;
        raw[d++] = (data[s + 6] - data[a + 6]) & 0xFF;
        s += 8; a += 8;
      }
      while (s < rowEnd) {
        raw[d++] = (data[s] - data[a]) & 0xFF;
        raw[d++] = (data[s + 1] - data[a + 1]) & 0xFF;
        raw[d++] = (data[s + 2] - data[a + 2]) & 0xFF;
        s += 4; a += 4;
      }
    }
  }
  return raw;
}
