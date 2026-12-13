import {
  describe, test, expect,
} from 'vitest';
import { ca } from '../../js/canvasAdapter.js';
import { renderPdfPage } from '../_renderPdfPage.js';
import { ASSETS_PATH } from './_paths.js';

const PDF_FILE = `${ASSETS_PATH}/border_patrol_tables.pdf`;

/** @param {string} filePath */
async function readFileBytes(filePath) {
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    const fs = await import('node:fs/promises');
    const buf = await fs.readFile(filePath);
    return new Uint8Array(buf);
  }
  const response = await fetch(filePath);
  return new Uint8Array(await response.arrayBuffer());
}

/** Decode the base64 payload of a `data:image/png;base64,...` URL. */
function pngByteLength(dataUrl) {
  const prefix = 'data:image/png;base64,';
  expect(dataUrl.startsWith(prefix)).toBe(true);
  const base64 = dataUrl.slice(prefix.length);
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor(base64.length * 3 / 4) - padding;
}

/** Decode a `data:image/png;base64,...` URL into raw PNG bytes (Node + browser). */
function dataUrlToPngBytes(dataUrl) {
  const base64 = dataUrl.slice('data:image/png;base64,'.length);
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(base64, 'base64'));
  const bin = atob(base64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

describe('renderPdfPage PNG compression', () => {
  test('border_patrol_tables.pdf p0 compresses to under 1000 kB as an RGB PNG', async () => {
    // The platform built-in encoder produces ~969 kB, which is under the 1000 kB cap.
    // The IHDR color-type check catches a fallback to it because the built-in encoder keeps the alpha channel.
    const bytes = await readFileBytes(PDF_FILE);
    const { dataUrl } = await renderPdfPage(bytes, 0);
    const len = pngByteLength(dataUrl);
    expect(len).toBeLessThan(1000 * 1024);
    expect(dataUrlToPngBytes(dataUrl)[25], 'the page PNG is not alpha-stripped RGB (IHDR color type 2)').toBe(2);
  });

  test('renders a valid PNG (sanity — not accidentally an all-blank image)', async () => {
    // The getImageData path has previously regressed to all-zero pixels
    // (napi-rs `copy_from` bug), which compresses to a tiny but
    // visually-broken PNG. Size-only assertions above would pass in
    // that case. Decode the PNG and confirm it contains non-trivial
    // pixel variance.
    const bytes = await readFileBytes(PDF_FILE);
    const { dataUrl } = await renderPdfPage(bytes, 0);
    const pngBytes = dataUrlToPngBytes(dataUrl);
    const img = await ca.createImageBitmapFromData(pngBytes);
    const canvas = ca.makeCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    const seen = new Set();
    for (let i = 0; i < data.length; i += 1600) {
      const l = (data[i] + data[i + 1] + data[i + 2]) >> 2;
      seen.add(l);
    }
    expect(seen.size).toBeGreaterThanOrEqual(10);
  });
});
