import {
  detectImageFormat, getPngIHDRInfo, getWebpDimensions, parseJpegHeader,
} from '../utils/imageUtils.js';

export class ImageWrapper {
  /**
   * Create an image wrapper for a page.
   * All properties must be serializable because ImageWrapper instances are sent between threads.
   * `imageBitmap` is populated only on the browser main thread and is `null` on wrappers sent across worker boundaries.
   * @param {number} n - Page number.
   * @param {?Uint8Array} bytes - Encoded PNG, JPEG, or WebP bytes, or `null` for a bitmap-backed wrapper.
   * @param {string} colorMode - Color mode ("color", "binary", or "native" for an uploaded image).
   * @param {number} [angle=0] - Deskew angle baked into the pixels, in degrees.
   * @param {number} [scale=1] - Pixel scale factor (1, or 2 for an upscaled image).
   */
  constructor(n, bytes, colorMode, angle = 0, scale = 1) {
    this.n = n;
    /**
     * Encoded image bytes, `null` on a bitmap-backed wrapper.
     * @type {?Uint8Array}
     */
    this.bytes = bytes;
    /** @type {'png'|'jpeg'|'webp'} */
    this.format = bytes ? detectImageFormat(bytes) : 'png';
    this._dims = null;
    this.angle = angle;
    this.scale = scale;
    this.colorMode = colorMode;
    /** @type {?ImageBitmap} */
    this.imageBitmap = null;
  }

  /**
   * Build a wrapper backed directly by a rendered `ImageBitmap`, with no encoded bytes.
   * @param {number} n - Page number
   * @param {ImageBitmap} imageBitmap - Rendered page pixels.
   * @param {string} colorMode - Color mode ("color", "binary", or "native" for an uploaded image).
   * @param {number} [angle=0] - Deskew angle baked into the pixels, in degrees.
   * @param {number} [scale=1] - Pixel scale factor (1, or 2 for an upscaled image).
   * @returns {ImageWrapper} The bitmap-backed wrapper.
   */
  static fromBitmap(n, imageBitmap, colorMode, angle = 0, scale = 1) {
    const img = new ImageWrapper(n, null, colorMode, angle, scale);
    img.imageBitmap = imageBitmap;
    return img;
  }
}

/**
 * Pixel dimensions of an image after EXIF orientation, read from its bitmap or encoded header.
 * @param {ImageWrapper} img
 * @returns {dims}
 */
const getDims = (img) => {
  if (!img._dims) {
    if (img.imageBitmap) {
      img._dims = { width: img.imageBitmap.width, height: img.imageBitmap.height };
    } else if (img.format === 'jpeg') {
      const frame = parseJpegHeader(/** @type {Uint8Array} */ (img.bytes));
      if (!frame) throw new Error('The JPEG has no frame header.');
      img._dims = frame.orientation >= 5 ? { width: frame.height, height: frame.width } : { width: frame.width, height: frame.height };
    } else if (img.format === 'webp') {
      img._dims = getWebpDimensions(/** @type {Uint8Array} */ (img.bytes));
    } else {
      const { width, height } = getPngIHDRInfo(/** @type {Uint8Array} */ (img.bytes));
      img._dims = { width, height };
    }
  }
  return img._dims;
};

export const imageUtils = {
  getDims,
};
