import { registerFallbackFonts } from './fallbackFonts.js';

export class ca {
  static CanvasNode;

  static _initPromise = null;

  /**
   * Load Node.js canvas module.
   * Must be called at least once before any canvas operations in Node.
   */
  static getCanvasNode = async () => {
    if (typeof process !== 'undefined') {
      if (!ca._initPromise) {
        ca._initPromise = (async () => {
          ca.CanvasNode = await import('@scribe.js/canvas');
          globalThis.ImageData = ca.CanvasNode.ImageData;
          globalThis.DOMMatrix = ca.CanvasNode.DOMMatrix;
          await registerFallbackFonts(ca.CanvasNode);
          return ca.CanvasNode;
        })();
      }
      return ca._initPromise;
    }
    return undefined;
  };

  static getCanvasNodeSync = () => {
    if (!ca.CanvasNode) throw new Error('@scribe.js/canvas not initialized — call await ca.getCanvasNode() first');
    return ca.CanvasNode;
  };

  /**
   * Create a canvas. Sync — @scribe.js/canvas must already be loaded in Node.js.
   * @param {number} width
   * @param {number} height
   */
  static makeCanvas = (width, height) => {
    if (typeof process !== 'undefined') {
      return ca.getCanvasNodeSync().createCanvas(width, height);
    }
    return new OffscreenCanvas(width, height);
  };

  /**
   * @param {number} width
   * @param {number} height
   */
  static createCanvas = async (width, height) => {
    if (typeof process !== 'undefined') {
      if (!width || !height || width <= 0 || height <= 0) {
        throw new Error(`Invalid canvas size: ${width}x${height}`);
      }
      const CanvasNode = await ca.getCanvasNode();
      return CanvasNode.createCanvas(width, height);
    }
    return new OffscreenCanvas(width, height);
  };

  /**
   * Synchronously release a drawable's native resources.
   * @param {*} d
   */
  static closeDrawable = (d) => {
    if (!d) return;
    if (typeof d.dispose === 'function') { d.dispose(); return; }
    if (typeof d.close === 'function') d.close();
  };

  /**
   * Decode encoded image bytes (PNG, JPEG, WebP) into a drawable for `ctx.drawImage()`.
   * @param {Uint8Array} data
   */
  static createImageBitmapFromData = async (data) => {
    if (typeof process !== 'undefined') {
      const CanvasNode = await ca.getCanvasNode();
      return CanvasNode.loadImage(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    }
    return createImageBitmap(new Blob([data]));
  };

  /**
   * Create a drawable from an ImageData object.
   * Browser: createImageBitmap(imageData).
   * Node: putImageData onto a fresh Canvas — @scribe.js/canvas drawImage
   * accepts Canvas directly so we can return the canvas itself.
   * @param {ImageData} imgData
   */
  static createImageBitmapFromImageData = async (imgData) => {
    // Chrome's createImageBitmap(imgData) is slower than copying into a canvas first.
    // Use willReadFrequently so this canvas stays in software memory like the page canvas and avoids a GPU readback when drawn.
    const canvas = ca.makeCanvas(imgData.width, imgData.height);
    canvas.getContext('2d', { willReadFrequently: true }).putImageData(imgData, 0, 0);
    return typeof process !== 'undefined' ? canvas : /** @type {OffscreenCanvas} */ (canvas).transferToImageBitmap();
  };

  /**
   * Create a drawable from a canvas (snapshot).
   * Browser: createImageBitmap(canvas).
   * Node: pass through — @scribe.js/canvas drawImage accepts Canvas directly.
   * @param {*} canvas
   */
  static createImageBitmapFromCanvas = async (canvas) => {
    if (typeof process !== 'undefined') return canvas;
    return createImageBitmap(canvas);
  };

  /**
   * Encode a canvas to image bytes.
   * @param {OffscreenCanvas|import('@scribe.js/canvas').Canvas} canvas
   * @param {'image/png'|'image/jpeg'|'image/webp'} mime
   * @param {number} [quality] - JPEG or WebP quality, 0 to 1.
   * @returns {Promise<Uint8Array>} Encoded bytes backed by a transferable `ArrayBuffer` of the exact length.
   */
  static encodeCanvas = async (canvas, mime, quality) => {
    if (typeof process !== 'undefined') {
      const node = /** @type {import('@scribe.js/canvas').Canvas} */ (canvas);
      // Copy the buffer because canvas.encode() returns an external Buffer that Node 22+ refuses to transfer.
      const buf = mime === 'image/png' ? await node.encode('png')
        : await node.encode(mime === 'image/webp' ? 'webp' : 'jpeg', quality != null ? Math.round(quality * 100) : undefined);
      return new Uint8Array(buf);
    }
    const blob = await /** @type {OffscreenCanvas} */ (canvas).convertToBlob({ type: mime, quality });
    return new Uint8Array(await blob.arrayBuffer());
  };

  /**
   * Composite key `${fontFaceName}:${fontFaceStyle}:${fontFaceWeight}` →
   * `{ fontKey, fontFaceName }`.
   * @type {Map<string, {fontKey: *, fontFaceName: string}>|null}
   */
  static _registeredFonts = null;

  /**
   * Register a font from raw bytes. Callers must pass stable family names
   * for the same bytes (embedded: `_pdf_d${docId}_f${fontObjNum}` via
   * `pdfFontFamilyName`; substitutes: `_scribe_*`) to avoid re-registration.
   * A name registered again with different bytes replaces the earlier face, as a browser's FontFace does.
   *
   * @param {FontContainerFont} fontObj
   */
  static registerFontObj = async (fontObj) => {
    if (typeof process !== 'undefined') {
      const CanvasNode = await ca.getCanvasNode();
      if (!ca._registeredFonts) ca._registeredFonts = new Map();
      const dedupKey = `${fontObj.fontFaceName}:${fontObj.fontFaceStyle}:${fontObj.fontFaceWeight}`;
      const fontBuffer = typeof fontObj.src === 'string'
        ? (await import('node:fs')).readFileSync(fontObj.src)
        : Buffer.from(fontObj.src);
      const hash = (await import('node:crypto')).createHash('sha256').update(fontBuffer).digest('base64');
      const existing = ca._registeredFonts.get(dedupKey);
      if (existing) {
        if (existing.hash === hash) return;
        CanvasNode.GlobalFonts.remove(existing.fontKey);
      }
      const weight = fontObj.fontFaceWeight === 'bold' ? 700 : 400;
      const fontKey = CanvasNode.GlobalFonts.register(fontBuffer, fontObj.fontFaceName, {
        style: fontObj.fontFaceStyle,
        weight,
      });
      // GlobalFonts.register returns null on invalid bytes, so throw to match browser FontFace.load() rejection.
      if (fontKey === null) throw new Error(`Font "${fontObj.fontFaceName}" could not be registered.`);
      ca._registeredFonts.set(dedupKey, { fontKey, fontFaceName: fontObj.fontFaceName, hash });
    }
  };

  /**
   * Unregister the optimized fonts of the given owning document.
   * Embedded PDF fonts (`_pdf_d*`) are named after the object cache that loaded them, not the document, and `PdfCore.unload` releases them.
   * Process-global `_scribe_*` substitute aliases and other docs' fonts are left untouched.
   * @param {number} docId
   */
  static unregisterFontsForDoc = (docId) => {
    const optSuffix = ` Opt d${docId}`;
    ca.unregisterFontsMatching((name) => name.endsWith(optSuffix));
  };

  /**
   * Bulk-unregister every font whose family name matches `predicate`.
   * `_scribe_*` substitute aliases are process-global; callers should
   * scope their predicate so those are not removed.
   * Prefer `unregisterFontsForDoc` for the common "release a doc's fonts" case.
   *
   * @param {(name: string) => boolean} predicate - receives the font family
   *   name, i.e. the `fontFaceName` portion of the composite dedup key.
   */
  static unregisterFontsMatching = (predicate) => {
    if (typeof process !== 'undefined') {
      if (!ca._registeredFonts) return;
      const toRemove = [];
      for (const [dedupKey, value] of ca._registeredFonts.entries()) {
        if (predicate(value.fontFaceName)) toRemove.push(dedupKey);
      }
      if (toRemove.length === 0) return;
      const CanvasNode = ca.getCanvasNodeSync();
      const keys = [];
      for (const dedupKey of toRemove) {
        const v = ca._registeredFonts.get(dedupKey);
        if (v && v.fontKey) keys.push(v.fontKey);
        ca._registeredFonts.delete(dedupKey);
      }
      if (keys.length > 0) CanvasNode.GlobalFonts.removeBatch(keys);
    }
  };
}
