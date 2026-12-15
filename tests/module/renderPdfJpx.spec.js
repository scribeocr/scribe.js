import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { findXrefOffset, parseXref, getPageObjects } from '../../js/pdf/parsePdfUtils.js';
import { ObjectCache } from '../../js/pdf/objectCache.js';
import { renderPdfPageAsImage } from '../../js/pdf/renderPdfPage.js';
import { ca } from '../../js/canvasAdapter.js';
import { ASSETS_PATH } from './_paths.js';

scribe.opt.workerN = 1;

const sameBytes = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) => a.length === b.length && a.every((v, i) => v === b[i]);

// The page of snow_drops.pdf draws two JPEG 2000 images: a 777 x 1344 background and a 2330 x 4031 foreground under a soft mask.
// The background's stream starts at byte 2452 of the file, after a dictionary whose `/Length 4548` starts at byte 2410.
// Its codestream is one tile-part, whose marker sits 302 bytes into the stream and whose 4-byte length field follows 6 bytes later.
const LENGTH_AT = 2410;
const DATA_AT = 2452;
const TILE_PART_AT = DATA_AT + 302;

describe('Check JPEG 2000 images render from damaged codestreams and through the decoded-image cache.', () => {
  /** @type {Uint8Array} */
  let bytes;

  beforeAll(async () => {
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
      const fs = await import('node:fs/promises');
      bytes = new Uint8Array(await fs.readFile(`${ASSETS_PATH}/snow_drops.pdf`));
    } else {
      bytes = new Uint8Array(await (await fetch(`${ASSETS_PATH}/snow_drops.pdf`)).arrayBuffer());
    }
  });

  afterAll(async () => {
    await scribe.terminate();
  });

  test('a page renders when its JPEG 2000 image leaves a tile-part length open, states one shorter than its header, or is cut short', async () => {
    expect([bytes[TILE_PART_AT], bytes[TILE_PART_AT + 1]], 'the fixture no longer has a tile-part marker where the test patches its length').toEqual([0xff, 0x90]);
    expect(String.fromCharCode(...bytes.subarray(LENGTH_AT, LENGTH_AT + 12)), 'the fixture no longer has the stream length where the test patches it').toBe('/Length 4548');

    const render = async (/** @type {Uint8Array} */ pdfBytes) => {
      const doc = await scribe.openDocument({ pdfFiles: [pdfBytes.buffer] });
      const image = await doc.renderPageImage(0, { dpi: 72 });
      await doc.close();
      return image;
    };
    const pngSize = (/** @type {Uint8Array} */ png) => {
      const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
      return [header.getUint32(16), header.getUint32(20)];
    };

    const intact = await render(bytes.slice());

    // A tile-part length (Psot) of 0 is valid and means the tile-part runs to the end of the codestream.
    const openLength = bytes.slice();
    openLength.set([0, 0, 0, 0], TILE_PART_AT + 6);
    const openLengthImage = await render(openLength);
    expect(sameBytes(/** @type {Uint8Array} */ (openLengthImage.bytes), /** @type {Uint8Array} */ (intact.bytes)),
      'a JPEG 2000 image whose tile-part length is left open renders differently from the same image with the length written out').toBe(true);

    // Psot = 12 covers only the 12-byte SOT segment, ending before the 2-byte SOD marker.
    const shortLength = bytes.slice();
    shortLength.set([0, 0, 0, 12], TILE_PART_AT + 6);
    const shortLengthImage = await render(shortLength);
    expect(shortLengthImage.ok, 'a page failed to render when a JPEG 2000 tile-part states a length shorter than its header').toBe(true);
    expect(pngSize(/** @type {Uint8Array} */ (shortLengthImage.bytes)), 'a page with a JPEG 2000 tile-part shorter than its header rendered at the wrong size').toEqual([335, 580]);

    // Cut the 4548-byte stream at byte 4224, mid-packet-header, leaving the trailing bytes in place so later xref offsets stay valid.
    const cut = bytes.slice();
    cut.set(Array.from('/Length 4224', (c) => c.charCodeAt(0)), LENGTH_AT);
    cut.set(Array.from('\nendstream\nendobj\n', (c) => c.charCodeAt(0)), DATA_AT + 4224);
    const cutImage = await render(cut);
    expect(cutImage.ok, 'a page failed to render when its JPEG 2000 stream is cut short inside a packet header').toBe(true);
    expect(pngSize(/** @type {Uint8Array} */ (cutImage.bytes)), 'a page with a JPEG 2000 stream cut short rendered at the wrong size').toEqual([335, 580]);
  }, 30000);

  test('a page keeps its decoded images when its thumbnail is rendered, and the cache holds no JPEG 2000 bitmap larger than its budget', async () => {
    if (typeof process !== 'undefined') await ca.getCanvasNode();
    const render = async (/** @type {ObjectCache} */ objCache, /** @type {number} */ dpi) => {
      const page = getPageObjects(objCache)[0];
      return /** @type {Uint8Array} */ ((await renderPdfPageAsImage(page.objText, objCache, page.mediaBox, 0, page.rotate, dpi)).bytes);
    };

    const objCache = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
    const page1 = await render(objCache, 100);
    const thumb1 = await render(objCache, 20);
    expect(objCache.decodedImageCacheBytes, 'rendering a thumbnail dropped the page-size decodes from the decoded-image cache').toBe(14077440);
    const page2 = await render(objCache, 100);
    const thumb2 = await render(objCache, 20);
    expect(sameBytes(page2, page1), 'a page rendered again after its thumbnail differs from its first render').toBe(true);
    expect(sameBytes(thumb2, thumb1), 'a thumbnail rendered again from the cache differs from its first render').toBe(true);

    // At 100 dpi the 9,394,560-byte foreground bitmap exceeds 8 MiB, leaving only the 4,177,152-byte background bitmap cached.
    const small = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
    small.decodedImageCacheBudget = 8 * 1024 * 1024;
    await render(small, 100);
    expect(small.decodedImageCacheBytes, 'the decoded-image cache holds a JPEG 2000 bitmap larger than its whole budget').toBe(4177152);

    if (typeof process !== 'undefined') {
      ca.unregisterFontsMatching((n) => n.startsWith(`_pdf_d${objCache.docId}_`) || n.startsWith(`_pdf_d${small.docId}_`));
    }
  }, 30000);
});
