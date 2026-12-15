const parentPort = typeof process === 'undefined' ? globalThis : (await import('node:worker_threads')).parentPort;
if (!parentPort) throw new Error('This file must be run in a worker');

/**
 * Decode encoded image bytes to an ImageBitmap.
 *
 * @param {[Uint8Array]} img
 * @returns {Promise<ImageBitmap>}
 */
export async function getImageBitmap(img) {
  return createImageBitmap(new Blob([img[0]]));
}

/**
 * Encode an ImageBitmap as PNG bytes.
 * @param {ImageBitmap} bitmap
 * @returns {Promise<Uint8Array>}
 */
export async function compressBitmap(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d')).drawImage(bitmap, 0, 0);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

const handleMessage = async (data) => {
  const func = data[0];
  const args = data[1];
  const id = data[2];

  ({
    // Convert page functions
    getImageBitmap,
    compressBitmap,
  })[func](args)
    .then((x) => {
      const transfer = (typeof ImageBitmap !== 'undefined' && x instanceof ImageBitmap) ? [x] : (x instanceof Uint8Array ? [x.buffer] : []);
      parentPort.postMessage({ data: x, id, status: 'resolve' }, transfer);
    })
    .catch((err) => parentPort.postMessage({ data: err, id, status: 'reject' }));
};

if (typeof process === 'undefined') {
  onmessage = (event) => handleMessage(event.data);
} else {
  parentPort.on('message', handleMessage);
}

parentPort.postMessage({ data: 'ready', id: 0, status: 'resolve' });
