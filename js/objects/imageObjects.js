import { getJpegDimensions, getPngDimensions } from '../utils/imageUtils.js';

export class ImageWrapper {
  /**
   * @param {number} n - Page number
   * @param {?string} imageStr - Base-64 image data URL ("data:image/png..." or "data:image/jpeg..."), or `null` for a bitmap-backed wrapper.
   * @param {string} colorMode - Color mode ("color", "binary", or "native" for an uploaded image).
   * @param {number} [angle=0] - Deskew angle baked into the pixels, in degrees (0 for unrotated page images).
   * @param {number} [scale=1] - Pixel scale factor (1, or 2 for an upscaled image).
   *
   * All properties of this object must be serializable, as ImageWrapper objects are sent between threads.
   * This means that no promises can be used.
   * `imageBitmap` is null on any wrapper that crosses a worker boundary.
   * It is only populated on the browser main thread.
   */
  constructor(n, imageStr, colorMode, angle = 0, scale = 1) {
    this.n = n;
    /**
     * Base-64 data URL.
     * May be `null` on a bitmap-backed wrapper until `ensureSrc()` materializes it.
     * @type {?string}
     */
    this.src = imageStr;
    if (imageStr) {
      const format0 = /** @type {'png'|'jpeg'|undefined} */ (imageStr.match(/^data:image\/(png|jpeg)/)?.[1]);
      if (!format0 || !['png', 'jpeg'].includes(format0)) throw new Error(`Invalid image format: ${format0}`);
      /** @type {'png'|'jpeg'} */
      this.format = format0;
    } else {
      // Bitmap-backed wrapper: `src` is materialized (as PNG) on demand by `ensureSrc()`.
      this.format = 'png';
    }
    this._dims = null;
    this.angle = angle;
    this.scale = scale;
    this.colorMode = colorMode;
    /** @type {?ImageBitmap} */
    this.imageBitmap = null;
  }

  /**
   * Build a wrapper backed directly by a rendered `ImageBitmap`.
   * `src` stays `null` until a caller invokes `ensureSrc()`, deferring PNG encoding until needed.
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

  /**
   * Ensure `src` exists, materializing it (as PNG) from the backing `ImageBitmap` if this is a bitmap-backed wrapper whose bytes were never encoded.
   * Synchronous, and only valid on the browser main thread (a bitmap-backed wrapper can only exist there).
   * A no-op on a normal string-backed wrapper.
   * @returns {?string} The base-64 data URL.
   */
  ensureSrc() {
    if (this.src == null && this.imageBitmap) {
      const canvas = document.createElement('canvas');
      canvas.width = this.imageBitmap.width;
      canvas.height = this.imageBitmap.height;
      /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d')).drawImage(this.imageBitmap, 0, 0);
      this.src = canvas.toDataURL('image/png');
    }
    return this.src;
  }
}

/**
 *
 * @param {ImageWrapper} img
 * @returns {dims}
 */
const getDims = (img) => {
  if (!img._dims) {
    if (img.imageBitmap) {
      // Bitmap-backed wrapper: read dimensions off the bitmap so `src` need not be materialized.
      img._dims = { width: img.imageBitmap.width, height: img.imageBitmap.height };
    } else if (img.format === 'jpeg') {
      img._dims = getJpegDimensions(img.src);
    } else {
      img._dims = getPngDimensions(img.src);
    }
  }
  return img._dims;
};

export const imageUtils = {
  getDims,
};
