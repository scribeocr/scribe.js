import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { selectOcrPages } from '../../js/pdf/ocrPageSelection.js';
import { subsetPdf } from '../../js/export/pdf/subsetPdf.js';
import { mergePdfs } from '../../js/export/pdf/mergePdfs.js';
import { readPageLabels } from '../../js/pdf/structTree.js';
import { extractDict, parseDictEntries, resolveArrayValue } from '../../js/pdf/pdfPrimitives.js';
import {
  findXrefOffset, parseXref, findRootObjNum, getPageObjects, getPageContentStream, getPageContentStreams,
} from '../../js/pdf/parsePdfUtils.js';
import { ObjectCache } from '../../js/pdf/objectCache.js';
import { resolvePageResources } from '../../js/export/pdf/pdfPageRewrite.js';
import { resolveRegionImage } from '../../js/export/export.js';
import { writeSavedDoc } from '../../js/export/writeSavedDoc.js';
import { writePdf } from '../../js/export/pdf/writePdf.js';
import { imageUtils } from '../../js/objects/imageObjects.js';
import { pageImagePlacements, pagePathPlacements } from '../../js/fillSign.js';
import { getMetadata } from '../../js/pdf/metadata/metadataInspect.js';
import { bboxToPageSpace } from '../../js/objects/ocrObjects.js';
import { ca } from '../../js/canvasAdapter.js';
import { renderPdfPage } from '../_renderPdfPage.js';
import { ASSETS_PATH, LANG_PATH, readAssetBytes } from './_paths.js';
import { orientedJpeg } from './_exifJpeg.js';
import { NO_PARAGRAPH_FAULTS, paragraphFaults, strayFields } from './_ocrFields.js';
import { docPages, expectSamePage } from './_pages.js';
import { docxPart } from './_docx.js';
import { hocrAtScale } from './_scaledOcr.js';

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let doc;

const FREETEXT_LABEL = 'Page label — review ✓';
const FREETEXT_SPEC = {
  page: 0,
  bbox: {
    left: 100, top: 50, right: 400, bottom: 80,
  },
  contents: FREETEXT_LABEL,
  fontSize: 9,
  textColor: '#cc0000',
  fillColor: '#ffffcc',
  opacity: 1,
};

const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

/**
 * The words of `page` whose middle lies inside one of a text markup's quads, each as `line index:text`.
 * @param {OcrPage} page
 * @param {AnnotationHighlight} annot
 */
function wordsUnderMarkup(page, annot) {
  /** @type {Array<string>} */
  const found = [];
  page.lines.forEach((line, li) => {
    for (const word of line.words) {
      const b = bboxToPageSpace(word.bbox, line.orientation, page.dims);
      const x = (b.left + b.right) / 2;
      const y = (b.top + b.bottom) / 2;
      const inside = (annot.quadCorners || []).some((q) => {
        const ring = [[q[0], q[1]], [q[2], q[3]], [q[6], q[7]], [q[4], q[5]]];
        const sides = ring.map((p, k) => {
          const next = ring[(k + 1) % 4];
          return Math.sign((next[0] - p[0]) * (y - p[1]) - (next[1] - p[1]) * (x - p[0]));
        });
        return sides.every((v) => v === sides[0]) && sides[0] !== 0;
      });
      if (inside) found.push(`${li}:${word.text}`);
    }
  });
  return found;
}

/**
 * Read both elements of the output trailer's `/ID` array.
 * `getMetadata` reports only the first.
 * @param {ArrayBuffer|Uint8Array} data
 * @returns {?[string, string]}
 */
function trailerIdPair(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const text = new TextDecoder('latin1').decode(bytes);
  const tail = text.slice(text.lastIndexOf('trailer'));
  const m = /\/ID\s*\[\s*<([0-9A-Fa-f]*)>\s*<([0-9A-Fa-f]*)>\s*\]/.exec(tail);
  return m ? [m[1], m[2]] : null;
}

/**
 * Decode a `data:image/png;base64,...` URL into raw PNG bytes (Node + browser).
 * @param {string} dataUrl
 * @returns {Uint8Array}
 */
function dataUrlToPngBytes(dataUrl) {
  const base64 = dataUrl.slice('data:image/png;base64,'.length);
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(base64, 'base64'));
  const bin = atob(base64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

/**
 * Image dimensions from raw PNG bytes (IHDR width/height).
 * @param {Uint8Array} bytes
 * @returns {[number, number]}
 */
function pngDims(bytes) {
  return [(bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19],
    (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]];
}

/**
 * Image dimensions from raw JPEG bytes (first SOF marker).
 * @param {Uint8Array} bytes
 * @returns {?[number, number]}
 */
function jpegSofDims(bytes) {
  for (let i = 2; i < bytes.length - 9;) {
    if (bytes[i] !== 0xFF) { i += 1; continue; }
    const marker = bytes[i + 1];
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      return [(bytes[i + 7] << 8) | bytes[i + 8], (bytes[i + 5] << 8) | bytes[i + 6]];
    }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// Using arrow functions breaks references to `this`.

describe('Check export for .pdf files.', () => {
  test('Export -> import of simple text-only ebook-style PDF retains text content', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/text_simple.txt`]);

    const exportedText = await doc.exportData('text');

    // Inject an empty-text word to verify empty words do not cause errors during PDF export.
    // See: https://github.com/scribeocr/scribeocr/issues/91
    const line0 = doc.getPage(0).lines[0];
    line0.words.push(new scribe.utils.ocr.OcrWord(line0, 'empty_word_test', '', {
      left: 100, top: 100, right: 100, bottom: 120,
    }));

    const exportedPdf = await doc.exportData('pdf');

    const freshId = trailerIdPair(exportedPdf);
    expect(freshId !== null, 'a freshly built PDF must carry a file identifier').toBe(true);
    expect(freshId[0], 'a first write must set both file identifier elements alike').toBe(freshId[1]);

    const freshText = new TextDecoder('latin1').decode(new Uint8Array(exportedPdf));
    const xrefOffset = Number(/startxref\s+(\d+)/.exec(freshText.slice(freshText.lastIndexOf('startxref')))[1]);
    const xrefHeader = /^xref\n(\d+) (\d+)\n/.exec(freshText.slice(xrefOffset));
    expect(xrefHeader && xrefHeader[1], 'a fresh build writes one cross-reference subsection starting at object 0').toBe('0');
    expect(xrefHeader[2], 'the cross-reference subsection must cover every object in the fresh build').toBe('318');
    const entriesStart = xrefOffset + xrefHeader[0].length;
    expect(freshText.indexOf('trailer', entriesStart) - entriesStart,
      'ISO 32000-2 7.5.4 requires every cross-reference entry to be exactly 20 bytes, so 318 entries occupy 6360').toBe(6360);

    scribe.ScribeDoc.defaults.displayMode = 'ebook';

    const idBeforeClear = doc.id;
    await doc.clear();
    // Regression: the document id survived a clear, so a reimported file inherited its predecessor's identity in the OCR engines.
    expect(doc.id, 'doc.clear() must issue a new id, so a file imported after it is a new document').not.toBe(idBeforeClear);
    expect(doc.fonts.id, 'doc.clear() issued a new document id without repointing the fonts keyed by it').toBe(doc.id);
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;

    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    doc.activeLayer = 'pdf';
    const reExportedText = await doc.exportData('text');

    expect(reExportedText).toBe(exportedText);
    expect(reExportedText).toBe('Tesseract.js');
    await doc.clear();
  });

  test('Export -> import of image + text (visible, proofreading) PDF retains text content', async () => {
    scribe.ScribeDoc.defaults.displayMode = 'proof';

    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);

    const exportedPdf = await doc.exportData('pdf');
    const exportedText = await doc.exportData('text');

    // Inject an empty-text word to verify empty words do not cause errors during HTML export.
    // See: https://github.com/scribeocr/scribeocr/issues/91
    const line0html = doc.getPage(0).lines[0];
    line0html.words.push(new scribe.utils.ocr.OcrWord(line0html, 'empty_word_html_test', '', {
      left: 100, top: 100, right: 100, bottom: 120,
    }));

    const exportedHtml = await doc.exportData('html');
    expect(exportedHtml).toContain('>point<');

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;

    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    doc.activeLayer = 'pdf';
    const reExportedText = await doc.exportData('text');

    expect(reExportedText).toBe(exportedText);
    expect(reExportedText).toContain('This is a lot of 12 point text');
  });

  for (const mode of /** @type {const} */ (['invis', 'proof'])) {
    test(`Existing invisible OCR layer is stripped before overlaying (displayMode='${mode}')`, async () => {
      scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
      doc = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.pdf`]);
      expect(doc.inputData.pdfType).toBe('ocr');

      const sourceOcr = docPages(doc).length ? docPages(doc) : docPages(doc, 'pdf');
      let sourceLines = 0;
      let sourceWords = 0;
      for (const page of sourceOcr) {
        sourceLines += page.lines.length;
        for (const line of page.lines) sourceWords += line.words.length;
      }
      expect(sourceLines).toBe(58);
      expect(sourceWords).toBe(407);

      scribe.ScribeDoc.defaults.displayMode = mode;
      const exportedPdf = await doc.exportData('pdf');
      /** @type {?ArrayBuffer} */
      let inkedPdf = null;
      /** @type {?ArrayBuffer} */
      let inkedPage0Pdf = null;
      /** @type {Array<string>} */
      const warnings = [];
      if (mode === 'invis') {
        const records = new Blob((await writeSavedDoc(doc)).parts);
        doc.editWords([0, 1], 'Edited words', () => {
          doc.getPage(0).lines[3].words[0].text = 'Stunning';
          // The page's font is a subset that cannot type "K".
          doc.getPage(0).lines[4].words[4].text = 'Knave';
          // Nine letters squeezed into the box of "I" read back with letters merged, so the export cannot write this page's edits.
          doc.getPage(1).lines[4].words[1].text = 'committee';
        });
        const marked = doc.inputData.wordsEdited;
        expect(marked, 'an edit to a hidden word must mark its page, so a PDF export knows to write the edit').toEqual([true, true]);
        doc.inputData.wordsEdited = null;
        const work = new Blob((await writeSavedDoc(doc)).parts);
        doc.inputData.wordsEdited = marked;
        const reopened = await scribe.openDocument({ pdfFiles: [`${ASSETS_PATH}/scribe_test_pdf1.pdf`] }, { saved: { records, work } });
        await reopened.textReady;
        expect(reopened.inputData.wordsEdited, 'a document saved without a record of its edited pages reopens with every page marked whose hidden words differ from the ingested ones')
          .toEqual([true, true]);
        await reopened.close();

        doc.warningHandler = ({ message }) => { warnings.push(message); };
        doc.addInk(0, { strokes: [[[100, 100], [200, 130], [300, 100]]], width: 3 });
        inkedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));
        // This source is linearized, so its whole-document export rebuilds and only a page subset reaches the incremental writer.
        inkedPage0Pdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { pageArr: [0] }));
      }

      await doc.clear();
      scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
      scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
      doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });
      const ocr = docPages(doc).length ? docPages(doc) : docPages(doc, 'pdf');

      let lines = 0;
      let words = 0;
      const colors = new Set();
      const opacities = new Set();
      for (const page of ocr) {
        lines += page.lines.length;
        for (const line of page.lines) {
          for (const w of line.words) {
            words++;
            colors.add(w.style.color);
            opacities.add(w.style.opacity);
          }
        }
      }
      expect(lines).toBe(58);
      expect(words).toBe(407);
      expect(lines).toBe(sourceLines);
      expect(words).toBe(sourceWords);
      expect(colors.size).toBe(1);
      expect(opacities.size).toBe(1);
      if (mode === 'invis') {
        expect([...colors]).toEqual(['#000000']);
        expect([...opacities]).toEqual([0]);
        expect(doc.inputData.pdfType, 'a searchable (invis) export must re-import as an OCR-layer document, not text-native').toBe('ocr');
      } else {
        // Confidence buckets in the source PDF text default to high → green
        // (#00ff80) at proofOpacity 0.8 since no recognise pass was run.
        expect([...colors]).toEqual(['#00ff80']);
        expect([...opacities]).toEqual([0.8]);
      }

      if (inkedPdf) {
        const inked = await scribe.openDocument({ pdfFiles: [inkedPdf] });
        const inkedPages = docPages(inked).length ? docPages(inked) : docPages(inked, 'pdf');
        expect(inkedPages[0].lines.reduce((n, line) => n + line.words.length, 0),
          'a page rewritten for a fill item with no replacement text layer keeps its existing invisible OCR layer').toBe(187);
        expect(inkedPages[0].lines[3].words.map((w) => w.text).join(' '), 'a corrected hidden word is missing from the PDF the rebuild writer exports')
          .toBe('Stunning beside the consecrated mound,');
        expect(inkedPages[0].lines[4].words.map((w) => w.text).join(' '), 'a corrected hidden word with a letter the page font cannot type is missing from the PDF the rebuild writer exports')
          .toBe('That marked the narrow Knave wherein he lay,');
        expect(inkedPages[0].lines[4].words[4].style.opacity, 'a corrected hidden word typed in a built-in font must stay text the page does not show').toBe(0);
        expect(inkedPages[1].lines.reduce((n, line) => n + line.words.length, 0), 'a page whose edits the export cannot write keeps every hidden word the source has').toBe(220);
        expect(inkedPages[1].lines[4].words.map((w) => w.text).join(' '), 'a page whose edits the export cannot write keeps the text the source has, never a garbled retype')
          .toBe('As I look backward on the devious track,');
        expect(warnings, 'an export that cannot write a page\'s hidden-text edits must say so once, naming the page and the reason')
          .toEqual(['Page 2: the edits to this page\'s hidden text were not written to the PDF, which keeps the text it had. '
            + '"committee" would read back as "commite" in the space of the word it replaces.']);
        await inked.close();
      }
      if (inkedPage0Pdf) {
        const inkedPage0 = await scribe.openDocument({ pdfFiles: [inkedPage0Pdf] });
        const page0 = docPages(inkedPage0).length ? docPages(inkedPage0) : docPages(inkedPage0, 'pdf');
        expect((page0[0]?.lines ?? []).reduce((n, line) => n + line.words.length, 0),
          'a page the incremental writer rewrites for a fill item with no replacement text layer keeps its existing invisible OCR layer').toBe(187);
        expect(page0[0].lines[3].words.map((w) => w.text).join(' '), 'a corrected hidden word is missing from the PDF the incremental writer exports')
          .toBe('Stunning beside the consecrated mound,');
        expect(page0[0].lines[4].words.map((w) => w.text).join(' '), 'a corrected hidden word with a letter the page font cannot type is missing from the PDF the incremental writer exports')
          .toBe('That marked the narrow Knave wherein he lay,');
        await inkedPage0.close();
      }

      scribe.ScribeDoc.defaults.displayMode = 'invis';
      scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
      scribe.ScribeDoc.defaults.keepPDFTextAlways = false;
      await doc.clear();
    });
  }

  test('Export of text-native PDF preserves visible text when adding overlay', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/small_caps_examples.pdf`]);

    expect(doc.inputData.pdfType).toBe('text');

    // Delete the active OCR data before export so no invisible text overlay is added.
    // Without this, the native text extracted on import would be written back as an
    // invisible overlay, creating the same duplication issue tested above.
    doc.activeLayer = null;

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    const exportedPdf = await doc.exportData('pdf');

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    expect(doc.inputData.pdfType).toBe('text');

    const text = doc.getPage(0).lines[3].words.map((x) => x.text).join(' ');
    expect(text).toBe('Shubhdeep Deb');

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    await doc.clear();
  });

  test('Annotations container is initialized for each page on import', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);

    expect(Array.isArray(doc.annotations.pages[0])).toBe(true);
    expect(doc.annotations.pages[0].length).toBe(0);

    await expect(doc.renderPageImage(0), 'renderPageImage must refuse an image-input page rather than render it')
      .rejects.toThrow('not backed by a PDF');
  });

  test('Highlight annotations are preserved through .scribe export and import', async () => {
    doc.annotations.pages[0].push({
      bbox: {
        left: 100, top: 200, right: 300, bottom: 220,
      },
      color: '#ffff00',
      opacity: 0.35,
      groupId: 'test-export-1',
      comment: 'Flag this passage.',
      replies: [{ text: 'Flagged and cross-checked.', author: 'M. Vahl', createdAt: '2026-07-07T10:30:00.000Z' }],
    });
    doc.annotations.pages[0].push({
      type: 'underline',
      bbox: {
        left: 100, top: 400, right: 300, bottom: 420,
      },
      color: '#81c784',
      opacity: 1,
      groupId: 'test-export-2',
    });
    doc.addLinks([{
      page: 0,
      bbox: {
        left: 100, top: 600, right: 300, bottom: 620,
      },
      uri: 'scribe-doc://0123456789abcdef/4?q=THE+COURT%3A+YOUR+BIRTHDAY%3F&line=12',
    }]);

    scribe.ScribeDoc.defaults.compressScribe = false;
    const scribeData = await doc.exportData('scribe');

    await doc.clear();

    // A file written before a quad held four points carries each quad as an upright box under `quads`.
    const olderFile = JSON.parse(/** @type {string} */ (scribeData));
    olderFile.annotations[0].push({
      type: 'strikeout',
      bbox: {
        left: 100, top: 500, right: 300, bottom: 540,
      },
      color: '#e53935',
      opacity: 1,
      groupId: 'test-export-3',
      quads: [{
        left: 100, top: 500, right: 300, bottom: 518,
      }, {
        left: 100, top: 522, right: 220, bottom: 540,
      }],
    });

    const encoder = new TextEncoder();
    doc = await scribe.openDocument({ scribeFiles: [encoder.encode(JSON.stringify(olderFile)).buffer] });

    expect(doc.annotations.pages[0].length, 'the highlight, the underline, the address link and the older file\'s strikeout survive the .scribe round-trip').toBe(4);
    expect(doc.annotations.pages[0][3].quadCorners, 'an older file\'s upright quads reopen as four points each: top left, top right, bottom left, bottom right')
      .toEqual([[100, 500, 300, 500, 100, 518, 300, 518], [100, 522, 220, 522, 100, 540, 220, 540]]);
    expect('quads' in doc.annotations.pages[0][3], 'the older upright boxes are not kept beside the points').toBe(false);
    expect(doc.annotations.pages[0][2].type, 'the address link keeps its type through the .scribe round-trip').toBe('link');
    expect(doc.annotations.pages[0][2].uri, 'the address link keeps its exact address through the .scribe round-trip')
      .toBe('scribe-doc://0123456789abcdef/4?q=THE+COURT%3A+YOUR+BIRTHDAY%3F&line=12');
    expect(doc.annotations.pages[0][0].color).toBe('#ffff00');
    expect(doc.annotations.pages[0][0].opacity).toBe(0.35);
    expect(doc.annotations.pages[0][0].bbox.left).toBe(100);
    expect(doc.annotations.pages[0][0].bbox.right).toBe(300);
    expect(doc.annotations.pages[0][0].replies?.length, 'comment replies survive the .scribe round-trip').toBe(1);
    expect(doc.annotations.pages[0][0].replies?.[0].text, 'reply text survives the .scribe round-trip').toBe('Flagged and cross-checked.');
    expect(doc.annotations.pages[0][1].type, 'the underline keeps its markup type through the .scribe round-trip').toBe('underline');
    expect(doc.annotations.pages[0][1].color, 'the underline keeps its color through the .scribe round-trip').toBe('#81c784');
    expect(doc.annotations.pages[0][1].opacity, 'the underline keeps its opacity through the .scribe round-trip').toBe(1);

    scribe.ScribeDoc.defaults.compressScribe = true;
    await doc.clear();
  });

  test('Highlight, FreeText, and shape annotations are preserved through PDF export and re-import', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/complaint_1.pdf`, `${ASSETS_PATH}/complaint_1.abbyy.xml`]);
    expect(doc.images.native.filter(Boolean).length + doc.images.binary.filter(Boolean).length, 'opening a PDF with its OCR file kept the rasters the font evaluation read').toBe(0);
    doc.addHighlights([{ page: 0, startLine: 0, endLine: 2 }]);
    expect(doc.annotations.pages[0].length, 'addHighlights adds one annotation for the three lines and their 41 words').toBe(1);

    doc.addFreeText([FREETEXT_SPEC]);
    expect(doc.annotations.pages[0].length).toBe(2);

    const shapeResult = doc.addShapes([
      {
        page: 0,
        type: 'square',
        bbox: {
          left: 200, top: 250, right: 1200, bottom: 650,
        },
        borderColor: '#ff0000',
        borderWidth: 6,
      },
      {
        page: 0,
        type: 'circle',
        bbox: {
          left: 1400, top: 250, right: 2100, bottom: 950,
        },
        borderColor: '#0000ff',
        fillColor: '#00ff00',
        opacity: 0.4,
        borderWidth: 6,
      },
      {
        page: 0, type: 'line', points: [200, 1100, 2300, 1100], borderColor: '#000000', borderWidth: 10,
      },
      {
        page: 0, type: 'polygon', vertices: [450, 1400, 1350, 1400, 900, 2150], borderColor: '#ff00ff', borderWidth: 6,
      },
    ]);
    expect(shapeResult.shapesAdded).toBe(4);
    expect(doc.annotations.pages[0].length).toBe(6);

    for (const a of doc.annotations.pages[0]) {
      if (!(a.type == null || a.type === 'highlight')) continue;
      a.comment = 'Check the venue allegations against the exhibits.';
      a.author = 'J. Rondo';
      a.createdAt = '2026-07-06T09:00:00.000Z';
      a.replies = [
        { text: 'Exhibit 4 has the venue facts.', author: 'M. Vahl', createdAt: '2026-07-07T10:30:00.000Z' },
        { text: 'Scoped the claim to Exhibit 4.', author: 'J. Rondo', createdAt: '2026-07-08T16:45:00.000Z' },
      ];
    }
    doc.addTextAnnots([{
      page: 0,
      x: 500,
      y: 500,
      comment: 'Margins here are inconsistent with the exhibits.',
      author: 'J. Rondo',
      createdAt: '2026-07-06T09:00:00.000Z',
      replies: [{ text: 'The exhibits use the 2019 template.', author: 'M. Vahl', createdAt: '2026-07-07T11:00:00.000Z' }],
    }, {
      page: 1, x: 600, y: 700, comment: 'Second page note, put under a redaction mark below.',
    }]);
    expect(doc.annotations.pages[0].length, 'the note annotation was added').toBe(7);

    // A FreeText annotation never writes an author of its own, so its reply thread is the only place that type can leak identity through a sanitized export.
    const ftAnnot = /** @type {AnnotationFreeText} */ (doc.annotations.pages[0].find((a) => a.type === 'freetext'));
    ftAnnot.replies = [{ text: 'Confirmed against the caption block.', author: 'M. Vahl', createdAt: '2026-07-07T12:15:00.000Z' }];
    const squareAnnot = /** @type {AnnotationShapeStyle} */ (doc.annotations.pages[0].find((a) => a.type === 'square'));
    squareAnnot.comment = 'Venue paragraph boxed for review.';
    squareAnnot.author = 'J. Rondo';
    squareAnnot.createdAt = '2026-07-06T09:30:00.000Z';
    squareAnnot.replies = [{ text: 'Box the venue paragraph.', author: 'M. Vahl', createdAt: '2026-07-07T12:20:00.000Z' }];

    // The underline's groupId collides with the highlight's (both are the first group of their addHighlights call, `hl-0`), so these also guard against cross-type consolidation merges.
    // These carry no comments, replies, or authors, so the /IRT, warning, and sanitized-identity counts stay valid.
    doc.addHighlights([
      {
        page: 0, startLine: 3, endLine: 4, markup: 'underline', color: '#81c784',
      },
      {
        page: 0, text: 'billion in operating profit in the coming years.', markup: 'strikeout', color: '#e53935',
      },
    ]);
    // Lines 3-4 have 13 + 19 words, and the quote matches the 8 words of line 5.
    expect(doc.annotations.pages[0].length, 'the underline and the strikeout are one annotation each').toBe(9);

    // Exported before the malformed shape is injected below, so the skip-path warning count stays 1.
    const sanitizedBytes = await doc.exportData('pdf', { sanitize: true });

    // Inject a malformed shape past addShapes validation to exercise the export skip path.
    // @ts-expect-error - intentionally missing bbox.
    doc.annotations.pages[0].push({ type: 'square', borderColor: '#ff0000', borderWidth: 4 });
    const warnings = /** @type {string[]} */ ([]);
    const prevWarn = scribe.opt.warningHandler;
    scribe.opt.warningHandler = (msg) => warnings.push(msg);

    const pdfBytes = await doc.exportData('pdf');
    scribe.opt.warningHandler = prevWarn;

    // complaint_1's base MediaBox is 612x792 over 2550x3300 OCR space, so page coords scale by 0.24 and flip in y.
    const shapeText = new TextDecoder('latin1').decode(new Uint8Array(pdfBytes));
    expect(shapeText, 'the square border width is written in points, not pixel-frame units').toContain('/BS <</W 1.44>>');
    expect(shapeText).toContain('/Subtype /Square /Rect [46.56 634.56 289.44 733.44] /C [1 0 0]');
    expect(shapeText).toContain('/Subtype /Circle /Rect [334.56 562.56 505.44 733.44] /C [0 0 1] /IC [0 1 0] /CA 0.4');
    expect(shapeText).toContain('/Subtype /Line /Rect [45.6 525.6 554.4 530.4] /C [0 0 0]');
    expect(shapeText).toContain('/L [48 528 552 528]');
    expect(shapeText).toContain('/Subtype /Polygon /Rect [106.56 274.56 325.44 457.44] /C [1 0 1]');
    expect(shapeText).toContain('/Vertices [108 456 324 456 216 276]');
    // One /AP appearance Form XObject per shape; only the circle is filled (/IC).
    expect(shapeText.split('/Subtype /Form').length - 1).toBe(4);
    expect(shapeText.split('/IC ').length - 1).toBe(1);
    // The malformed square emitted nothing (only the one valid square is present) and was reported once.
    expect(shapeText.split('/Subtype /Square').length - 1).toBe(1);
    expect(warnings.filter((w) => w.includes('Skipped') && w.includes('square')).length).toBe(1);
    expect(shapeText.split('/IRT ').length - 1, 'each reply exports as a /Text annotation with /IRT').toBe(5);
    expect(shapeText.split('/Subtype /Underline').length - 1, 'the underline exports as a single consolidated /Underline annotation').toBe(1);
    expect(shapeText.split('/Subtype /StrikeOut').length - 1, 'the strikeout exports as a single consolidated /StrikeOut annotation').toBe(1);

    // Regression: a note was written with a 5.76 pt icon box and no popup annotation, and Apple Preview would not open it.
    const noteObjMatch = /(\d+) 0 obj\s*<<\/Type \/Annot \/Subtype \/Text \/Rect \[120 652 140 672\]/.exec(shapeText);
    expect(noteObjMatch, 'the note is written with a 20 pt icon box whose top-left corner is the point the note was placed at').toBeTruthy();
    const noteObjNum = Number(noteObjMatch[1]);
    const noteObjText = shapeText.slice(noteObjMatch.index, shapeText.indexOf('endobj', noteObjMatch.index));
    expect(/\/F 28(?!\d)/.test(noteObjText), 'the note is flagged to keep its size and orientation on screen').toBe(true);
    expect(noteObjText.includes(`/Popup ${noteObjNum + 1} 0 R`), 'the note names its popup, the object written right after it').toBe(true);
    expect(shapeText, 'the popup names the note as its parent and sits beside the icon')
      .toContain(`${noteObjNum + 1} 0 obj\n<</Type /Annot /Subtype /Popup /Parent ${noteObjNum} 0 R /Rect [144 552 324 672] /Open false /F 28>>`);
    expect(new RegExp(`/Annots\\[[^\\]]*\\b${noteObjNum} 0 R ${noteObjNum + 1} 0 R`).test(shapeText), 'the page lists the popup beside its note').toBe(true);
    expect(shapeText.split('/Subtype /Popup').length - 1, 'each of the two notes and each of the five replies gets exactly one popup').toBe(7);
    // Regression: a reply had no popup and sat across its parent's whole rect, so a viewer that does not thread replies drew it as a dead icon over the parent.
    expect(shapeText, 'the note reply follows the note\'s popup and sits in the note\'s icon box')
      .toContain(`${noteObjNum + 2} 0 obj\n<</Type /Annot /Subtype /Text /Rect [120 652 140 672] /IRT ${noteObjNum} 0 R /Contents <`);
    expect(shapeText, 'the note reply names the popup written right after it').toContain(`/Name /Comment /Open false /F 4 /Popup ${noteObjNum + 3} 0 R`);
    expect(shapeText, 'the reply popup names the reply as its parent and sits beside the icon')
      .toContain(`${noteObjNum + 3} 0 obj\n<</Type /Annot /Subtype /Popup /Parent ${noteObjNum + 2} 0 R /Rect [144 552 324 672] /Open false /F 28>>`);
    expect(shapeText, 'a highlight reply sits in a 20 pt box at the highlight\'s top-left corner, as Acrobat places one')
      .toContain('/Subtype /Text /Rect [71.75999999999999 757.7344 91.75999999999999 777.7344] /IRT ');

    const ownHocr = /** @type {string} */ (await doc.exportData('hocr'));
    await doc.clear();

    doc = await scribe.openDocument({ pdfFiles: [new Uint8Array(pdfBytes).buffer] });

    // The pdfType verdict counts only render mode 3 as invisible, so hiding the layer with a zero-alpha ExtGState instead would silently make this text-native.
    expect(doc.inputData.pdfType, 'a searchable (invis) export must re-import as an OCR-layer document, not text-native').toBe('ocr');

    const all = doc.annotations.pages.flatMap((p) => p || []);
    const highlights = all.filter((a) => a.type === 'highlight');
    const freeTexts = all.filter((a) => a.type === 'freetext');

    // Export consolidates the per-word highlights into a single multi-quad
    // annotation spanning lines 0-2.
    expect(highlights.length).toBe(1);
    expect(highlights[0].quadCorners.length).toBe(3);
    expect(highlights[0].color).toBe('#ffe93b');
    expect(highlights[0].opacity).toBe(0.4);

    const underlines = all.filter((a) => a.type === 'underline');
    expect(underlines.length, 'the underline round-trips as one consolidated annotation, unmerged with the same-groupId highlight').toBe(1);
    expect(underlines[0].quadCorners.length, 'the underline keeps one quad per line (lines 3-4)').toBe(2);
    expect(underlines[0].color, 'the underline color round-trips').toBe('#81c784');
    expect(underlines[0].opacity, 'the underline defaults to full opacity').toBe(1);
    const strikeouts = all.filter((a) => a.type === 'strikeout');
    expect(strikeouts.length, 'the strikeout round-trips as one consolidated annotation').toBe(1);
    expect(strikeouts[0].quadCorners.length, 'the single-line strikeout quote keeps one quad').toBe(1);
    expect(strikeouts[0].color, 'the strikeout color round-trips').toBe('#e53935');
    expect(strikeouts[0].opacity, 'the strikeout defaults to full opacity').toBe(1);

    expect(freeTexts.length).toBe(1);
    const ft = freeTexts[0];
    expect(ft.type).toBe('freetext');
    expect(ft.contents).toBe(FREETEXT_LABEL);
    expect(ft.fontSize).toBeCloseTo(9, 10);
    expect(ft.textColor).toBe('#cc0000');
    expect(ft.fillColor).toBe('#ffffcc');
    expect(ft.opacity).toBe(1);
    expect(ft.bbox.left).toBe(100);
    expect(ft.bbox.top).toBe(50);
    expect(ft.bbox.right).toBe(400);
    // The /Rect Y-flip round-trip (H - (H - 80)) leaves ~1e-13 float noise.
    expect(ft.bbox.bottom).toBeCloseTo(80, 10);

    const ftReplies = ft.replies || [];
    expect(ftReplies.length, 'the FreeText comment thread round-trips through /IRT annots').toBe(1);
    expect(ftReplies[0].text, 'FreeText reply text survives').toBe('Confirmed against the caption block.');
    expect(ftReplies[0].author, 'FreeText reply author survives an unsanitized export').toBe('M. Vahl');
    expect(ftReplies[0].createdAt, 'FreeText reply creation date survives an unsanitized export').toBe('2026-07-07T12:15:00.000Z');

    // A shape comment that reaches the exported bytes but not the model leaves our own reader redrawing the box with none of its text.
    const squares = all.filter((a) => a.type === 'square');
    expect(squares.length, 'the square is lifted into the model on re-import, not left as opaque passthrough bytes').toBe(1);
    expect(squares[0].comment, 'the shape comment reaches the model, so the reader can show it').toBe('Venue paragraph boxed for review.');
    expect(squares[0].borderColor, 'the square border color round-trips').toBe('#ff0000');
    expect(squares[0].borderWidth, 'the square border width round-trips in the frame it was authored in').toBeCloseTo(6, 10);
    expect(squares[0].author, 'the shape comment author survives an unsanitized export, so the reader can filter boxes by who drew them').toBe('J. Rondo');
    expect(squares[0].createdAt, 'the shape comment creation date survives an unsanitized export').toBe('2026-07-06T09:30:00.000Z');
    const sqReplies = squares[0].replies || [];
    expect(sqReplies.length, 'the shape comment thread round-trips through /IRT annots').toBe(1);
    expect(sqReplies[0].text, 'shape reply text survives').toBe('Box the venue paragraph.');
    expect(sqReplies[0].author, 'shape reply author survives an unsanitized export').toBe('M. Vahl');
    const circles = all.filter((a) => a.type === 'circle');
    expect(circles.length, 'the circle is lifted into the model on re-import').toBe(1);
    expect(circles[0].fillColor, 'the circle interior color round-trips').toBe('#00ff00');
    expect(circles[0].opacity, 'the circle opacity round-trips').toBe(0.4);
    expect(all.filter((a) => a.type === 'line').length, 'the line is lifted into the model on re-import').toBe(1);
    expect(all.filter((a) => a.type === 'polygon').length, 'the polygon is lifted into the model on re-import').toBe(1);

    const notes = all.filter((a) => a.type === 'text');
    expect(notes.length, 'both notes round-trip, and neither popup is lifted as a note').toBe(2);
    expect([Math.round(notes[0].bbox.left), Math.round(notes[0].bbox.top)], 'the note returns to the point it was placed at').toEqual([500, 500]);
    expect(highlights[0].comment, 'the highlight comment round-trips').toBe('Check the venue allegations against the exhibits.');
    const hlReplies = highlights[0].replies || [];
    expect(hlReplies.length, 'the highlight comment thread round-trips through /IRT annots').toBe(2);
    expect(hlReplies[0].text, 'first reply text survives').toBe('Exhibit 4 has the venue facts.');
    expect(hlReplies[0].author, 'first reply author survives').toBe('M. Vahl');
    expect(hlReplies[0].createdAt, 'first reply creation date survives').toBe('2026-07-07T10:30:00.000Z');
    expect(hlReplies[1].text, 'replies stay in chronological order').toBe('Scoped the claim to Exhibit 4.');
    expect(hlReplies[1].author, 'second reply author survives').toBe('J. Rondo');
    const noteReplies = notes[0].replies || [];
    expect(noteReplies.length, 'the note thread round-trips').toBe(1);
    expect(noteReplies[0].text, 'note reply text survives').toBe('The exhibits use the 2019 template.');

    const besideOcr = await scribe.openDocument({
      pdfFiles: [new Uint8Array(/** @type {ArrayBuffer} */ (pdfBytes)).buffer], ocrFiles: [new TextEncoder().encode(hocrAtScale(ownHocr, 0.5)).buffer],
    }, { skipFontOpt: true });
    expect(besideOcr.pageMetrics[0].dims, 'a PDF page took the size of the page of an OCR file opened beside it').toEqual({ width: 2550, height: 3300 });
    /** @type {Record<string, Array<number>>} */
    const besideOcrCorners = {};
    for (const a of besideOcr.annotations.pages[0]) {
      let corners;
      if ('points' in a) corners = a.points;
      else if ('vertices' in a) corners = a.vertices;
      else if ('quadCorners' in a && a.quadCorners) [corners] = a.quadCorners;
      else corners = [a.bbox.left, a.bbox.top, a.bbox.right, a.bbox.bottom];
      besideOcrCorners[a.type ?? 'highlight'] = corners.map((v) => Math.round(v * 10) / 10);
    }
    expect(besideOcrCorners, 'an annotation of the PDF is not where the PDF has it once an OCR file of another pixel size is opened beside it, or the note\'s box is not 24 px square').toEqual({
      highlight: [396, 59.4, 2154, 59.4, 396, 99.8, 2154, 99.8],
      underline: [300, 542.4, 2249, 542.4, 300, 582.8, 2249, 582.8],
      strikeout: [300, 771, 1246, 771, 300, 813, 1246, 813],
      freetext: [100, 50, 400, 80],
      text: [500, 500, 524, 524],
      square: [200, 250, 1200, 650],
      circle: [1400, 250, 2100, 950],
      line: [200, 1100, 2300, 1100],
      polygon: [450, 1400, 1350, 1400, 900, 2150],
    });
    const besideOcrText = /** @type {AnnotationFreeText} */ (besideOcr.annotations.pages[0].find((a) => a.type === 'freetext'));
    const besideOcrSquare = /** @type {AnnotationShapeStyle} */ (besideOcr.annotations.pages[0].find((a) => a.type === 'square'));
    expect([besideOcrText.fontSize, besideOcrSquare.borderWidth ?? 0].map((v) => Math.round(v * 100) / 100),
      'the text box\'s font size or the rectangle\'s stroke changed when an OCR file of another pixel size was opened beside the PDF').toEqual([9, 6]);
    await besideOcr.close();

    // Acrobat writes a follow-up as a reply to a reply, a nesting our own export never emits.
    const hlObjMatch = /(\d+) 0 obj\s*<<\/Type \/Annot \/Subtype \/Highlight/.exec(shapeText);
    expect(hlObjMatch, 'the exported highlight annotation object was found').toBeTruthy();
    const hlObjNum = Number(hlObjMatch[1]);
    const irtNeedle = `/IRT ${hlObjNum} 0 R`;
    const firstIrt = shapeText.indexOf(irtNeedle);
    const secondIrt = shapeText.indexOf(irtNeedle, firstIrt + 1);
    expect(secondIrt > 0, 'both highlight replies target the root').toBe(true);
    // Each reply is followed by its popup, so the first reply is hlObjNum + 1 and the second hlObjNum + 3.
    const nestedNeedle = `/IRT ${hlObjNum + 1} 0 R`;
    expect(nestedNeedle.length, 'patched ref keeps byte length (xref offsets unchanged)').toBe(irtNeedle.length);
    const patchedStr = shapeText.slice(0, secondIrt) + nestedNeedle + shapeText.slice(secondIrt + irtNeedle.length);
    const patched = Uint8Array.from(patchedStr, (c) => c.charCodeAt(0));
    await doc.clear();
    doc = await scribe.openDocument({ pdfFiles: [patched.buffer] });
    const all2 = doc.annotations.pages.flatMap((p) => p || []);
    const hl2 = all2.filter((a) => a.type === 'highlight');
    expect(hl2.length, 'the highlight still imports from the patched file').toBe(1);
    expect((hl2[0].replies || []).length, 'a nested reply chain flattens into the root thread').toBe(2);
    expect((hl2[0].replies || [])[1]?.text, 'flattened thread keeps chronological order').toBe('Scoped the claim to Exhibit 4.');

    // A review-state annotation (ISO 32000-2 12.5.6.3) is a /Text with /IRT that records a status on the thread rather than a message in it.
    // Acrobat leaves its /Contents empty, so lifting one as a reply would destroy the state and inject a blank message.
    const replyKeys = '/Name /Comment /Open false /F 4';
    const stateKeys = '/StateModel/Marked/State/Marked';
    expect(stateKeys.length, 'patched keys keep byte length (xref offsets unchanged)').toBe(replyKeys.length);
    const stateObjStart = shapeText.indexOf(`${hlObjNum + 3} 0 obj`);
    expect(stateObjStart > 0, 'the second highlight reply object was found').toBe(true);
    const keysAt = shapeText.indexOf(replyKeys, stateObjStart);
    expect(keysAt > stateObjStart, 'the reply keys to overwrite were found').toBe(true);
    const stateStr = shapeText.slice(0, keysAt) + stateKeys + shapeText.slice(keysAt + replyKeys.length);
    const stateBytes = Uint8Array.from(stateStr, (c) => c.charCodeAt(0));
    await doc.clear();
    doc = await scribe.openDocument({ pdfFiles: [stateBytes.buffer] });
    const all3 = doc.annotations.pages.flatMap((p) => p || []);
    const hl3 = all3.filter((a) => a.type === 'highlight');
    expect(hl3.length, 'the highlight still imports from the state-patched file').toBe(1);
    expect((hl3[0].replies || []).length, 'a review-state annotation is not lifted into the thread as a reply').toBe(1);
    expect((hl3[0].replies || [])[0]?.text, 'the sibling state annotation leaves the real reply intact').toBe('Exhibit 4 has the venue facts.');
    expect(all3.filter((a) => a.type === 'text').length, 'a review-state annotation is not lifted as a standalone note').toBe(2);

    await doc.clear();
    doc = await scribe.openDocument({ pdfFiles: [new Uint8Array(sanitizedBytes).buffer] });
    const allS = doc.annotations.pages.flatMap((p) => p || []);
    const ftS = allS.filter((a) => a.type === 'freetext');
    expect(ftS.length, 'the FreeText annotation survives a sanitized export').toBe(1);
    const ftSReplies = ftS[0].replies || [];
    expect(ftSReplies.length, 'the FreeText thread survives a sanitized export').toBe(1);
    expect(ftSReplies[0].text, 'a sanitized export keeps the FreeText reply text').toBe('Confirmed against the caption block.');
    expect(ftSReplies[0].author, 'a sanitized export omits the FreeText reply author').toBe(undefined);
    expect(ftSReplies[0].createdAt, 'a sanitized export omits the FreeText reply timestamp').toBe(undefined);
    const hlS = allS.filter((a) => a.type === 'highlight');
    expect((hlS[0].replies || [])[0]?.author, 'a sanitized export omits the highlight reply author').toBe(undefined);
    const sqS = allS.filter((a) => a.type === 'square');
    expect(sqS.length, 'the square survives a sanitized export').toBe(1);
    expect((sqS[0].replies || [])[0]?.text, 'a sanitized export keeps the shape reply text').toBe('Box the venue paragraph.');
    expect((sqS[0].replies || [])[0]?.author, 'a sanitized export omits the shape reply author').toBe(undefined);
    expect(sqS[0].author, 'a sanitized export omits the shape comment author').toBe(undefined);
    expect(sqS[0].createdAt, 'a sanitized export omits the shape comment timestamp').toBe(undefined);
    const sanitizedText = new TextDecoder('latin1').decode(new Uint8Array(sanitizedBytes));
    expect(sanitizedText.split('/T <').length - 1, 'a sanitized export writes no annotation author anywhere').toBe(0);

    // Regression: when all lifted annotations on a page were deleted, a rebuilt PDF export copied the page's source /Annots through verbatim and resurrected them.
    // Orphaned /Popup annotations also survived when their parent note was deleted or redacted, keeping the parent note object reachable via /Parent.
    const highlightHex = /\/Subtype \/Highlight[^<>]*\/Contents <([0-9A-Fa-f]+)>/.exec(sanitizedText)[1];
    const secondNoteHex = [...sanitizedText.matchAll(/\/Subtype \/Text \/Rect \[[^\]]+\] \/Contents <([0-9A-Fa-f]+)>/g)][1][1];
    doc.annotations.pages[0] = [];
    const secondNote = doc.annotations.pages[1].find((a) => a.type === 'text');
    doc.addRedactions([{
      page: 1,
      bbox: {
        left: secondNote.bbox.left - 10, top: secondNote.bbox.top - 10, right: secondNote.bbox.right + 10, bottom: secondNote.bbox.bottom + 10,
      },
    }]);
    const rebuiltBytes = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));
    const rebuiltText = new TextDecoder('latin1').decode(new Uint8Array(rebuiltBytes));
    expect(rebuiltText.split('/Subtype /Popup').length - 1, 'a popup stays in an export that dropped the note it belongs to').toBe(0);
    expect(rebuiltText.includes(highlightHex), 'a deleted highlight left its comment in an export that rebuilds the PDF').toBe(false);
    expect(rebuiltText.includes(secondNoteHex), 'a note under a redaction mark left its comment in the redacted export').toBe(false);
    await doc.clear();
    doc = await scribe.openDocument({ pdfFiles: [rebuiltBytes] });
    expect(doc.annotations.pages.map((p) => (p || []).length),
      'annotations deleted from the first page came back, or the note under the redaction mark on the second survived, in an export that rebuilds the PDF').toEqual([0, 0]);
    await doc.clear();
  });

  test('Exported PDF is compressed (FlateDecode) by default and larger under humanReadablePDF', async () => {
    // Regression gate for the compression + font-subsetting pipeline. The
    // compressed output on testocr.png + .abbyy.xml was ~220 KB before
    // FlateDecode + Latin-font subsetting landed; it is ~57 KB after. The
    // `humanReadablePDF` branch preserves pre-compression diffing by
    // emitting ASCII-hex streams, which bloats the output back up.
    scribe.ScribeDoc.defaults.displayMode = 'proof';
    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);

    scribe.ScribeDoc.defaults.humanReadablePDF = false;
    const compressed = await doc.exportData('pdf');
    expect(compressed.byteLength).toBeLessThan(70000);

    scribe.ScribeDoc.defaults.humanReadablePDF = true;
    const humanReadable = await doc.exportData('pdf');
    expect(humanReadable.byteLength).toBeGreaterThan(compressed.byteLength);

    scribe.ScribeDoc.defaults.humanReadablePDF = false;
    await doc.clear();
  });

  describe('Proof-mode round-trip preserves color, opacity, and text', () => {
    /** @type {Array<{ color: string, opacity: number }>} */
    let compressedWords;
    /** @type {string} */
    let textCompressed;
    /** @type {string} */
    let textHuman;

    beforeAll(async () => {
      scribe.ScribeDoc.defaults.displayMode = 'proof';
      doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);

      scribe.ScribeDoc.defaults.humanReadablePDF = false;
      const pdfCompressed = await doc.exportData('pdf');
      scribe.ScribeDoc.defaults.humanReadablePDF = true;
      const pdfHuman = await doc.exportData('pdf');
      scribe.ScribeDoc.defaults.humanReadablePDF = false;

      await doc.clear();
      scribe.ScribeDoc.defaults.usePDFText.native.main = true;
      doc = await scribe.openDocument({ pdfFiles: [pdfCompressed] });
      doc.activeLayer = 'pdf';
      compressedWords = [];
      for (const line of doc.getPage(0).lines) {
        for (const w of line.words) compressedWords.push({ color: w.style.color, opacity: w.style.opacity });
      }
      textCompressed = /** @type {string} */ (await doc.exportData('text'));

      await doc.clear();
      scribe.ScribeDoc.defaults.usePDFText.native.main = true;
      doc = await scribe.openDocument({ pdfFiles: [pdfHuman] });
      doc.activeLayer = 'pdf';
      textHuman = /** @type {string} */ (await doc.exportData('text'));
    });

    afterAll(async () => {
      await doc.clear();
    });

    test('Compressed export round-trips 59 high-confidence words coloured green (#00ff80)', () => {
      const greenCount = compressedWords.filter((w) => w.color === '#00ff80').length;
      expect(greenCount).toBe(59);
    });

    test('Compressed export round-trips 1 low-confidence word coloured red (#ff0000)', () => {
      const redCount = compressedWords.filter((w) => w.color === '#ff0000').length;
      expect(redCount).toBe(1);
    });

    test('Compressed export emits exactly the two confidence colours present in this fixture (no medium-confidence words)', () => {
      const distinctColors = new Set(compressedWords.map((w) => w.color));
      expect([...distinctColors].sort()).toEqual(['#00ff80', '#ff0000']);
    });

    test('Compressed export round-trips proofOpacity 0.8 for every word', () => {
      const distinctOpacities = new Set(compressedWords.map((w) => w.opacity));
      expect([...distinctOpacities]).toEqual([0.8]);
    });

    test('humanReadable export yields identical extracted text to compressed export', () => {
      expect(textHuman).toBe(textCompressed);
    });

    test('Round-tripped text contains the expected source content', () => {
      expect(textCompressed).toContain('This is a lot of 12 point text');
    });
  });

  test('PDF overlay with page subset exports only the requested pages and removes unreferenced objects, and a full-length pageArr reorder exports the pages in the requested order', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`]);

    expect(docPages(doc).length).toBe(3);
    expect(doc.getPage(0).lines[0].words[0].text).toBe('Iris');

    // Dimensions are asserted rather than encoded byte sizes because encoders differ between the Node canvas fork and browsers, while canvas sizing from dpi does not.
    const jpegRender = await doc.renderPageImage(0, { dpi: 150, format: 'jpeg', quality: 0.75 });
    expect(jpegRender.ok, 'renderPageImage failed to render a PDF-backed page as JPEG').toBe(true);
    const jpegBytes = /** @type {Uint8Array} */ (jpegRender.bytes);
    expect(jpegBytes instanceof Uint8Array, 'renderPageImage JPEG output is not a Uint8Array').toBe(true);
    expect([jpegBytes[0], jpegBytes[1]], 'renderPageImage JPEG output lacks the JPEG SOI marker').toEqual([0xFF, 0xD8]);
    expect(jpegSofDims(jpegBytes), 'renderPageImage did not honor dpi 150 in its JPEG output').toEqual([1275, 1650]);
    const pngRender = await doc.renderPageImage(0, { dpi: 72 });
    expect(pngRender.ok, 'renderPageImage failed to render a PDF-backed page as PNG').toBe(true);
    const pngBytes = /** @type {Uint8Array} */ (pngRender.bytes);
    expect(pngBytes instanceof Uint8Array && pngBytes[0] === 0x89 && pngBytes[1] === 0x50, 'renderPageImage PNG output is not PNG bytes').toBe(true);
    expect(pngDims(pngBytes), 'renderPageImage did not render at PDF point size under dpi 72').toEqual([612, 792]);
    expect(pngBytes[25], 'renderPageImage wrote a color page as something other than an RGB PNG (IHDR color type 2)').toBe(2);
    const wideRender = await doc.renderPageImage(0, { dpi: 450, format: 'jpeg', quality: 0.5 });
    expect([jpegSofDims(/** @type {Uint8Array} */ (wideRender.bytes)), wideRender.dpi, jpegRender.dpi, pngRender.dpi],
      'a render does not report the resolution it was drawn at, or a render above the width limit is not the page at that resolution')
      .toEqual([[3500, 4530], 3500 / 612 * 72, 150, 72]);

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    scribe.ScribeDoc.defaults.addOverlay = true;
    const fullExportPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { docInfo: { Creator: 'scribe-test v1' } }));
    const fullExportSize = fullExportPdf.byteLength;

    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { minPage: 1, maxPage: 2 }));
    const reorderedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { pageArr: [2, 1, 0] }));
    expect(exportedPdf.byteLength).toBeGreaterThan(1000);
    expect(exportedPdf.byteLength).toBeLessThan(fullExportSize);

    // The full export appends incrementally; the page subset forces the object-level rebuild.
    const fullMeta = getMetadata(new Uint8Array(fullExportPdf));
    expect(fullMeta.info?.Title, 'source /Info Title lost on an incremental overlay export').toBe('Iris (plant) - Wikipedia');
    expect(fullMeta.info?.Producer, 'source /Info Producer lost on an incremental overlay export').toBe('Skia/PDF m144');
    expect(fullMeta.info?.Creator, 'docInfo did not override the source /Info Creator').toBe('scribe-test v1');
    expect(fullMeta.docId, 'a source with no /ID must not gain one on the incremental path').toBe(null);

    const subsetMeta = getMetadata(new Uint8Array(exportedPdf));
    expect(subsetMeta.info?.Title, 'source /Info Title lost on a rebuild export').toBe('Iris (plant) - Wikipedia');
    expect(subsetMeta.info?.Producer, 'source /Info Producer lost on a rebuild export').toBe('Skia/PDF m144');
    expect(subsetMeta.info?.Creator, 'source /Info Creator lost on a rebuild export with no docInfo')
      .toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36');
    expect(subsetMeta.lang, 'catalog /Lang lost on a rebuild export').toBe('en');
    expect(subsetMeta.structTree, 'catalog /StructTreeRoot lost on a rebuild export').toBe(true);
    const subsetText = new TextDecoder('latin1').decode(new Uint8Array(exportedPdf));
    expect((subsetText.match(/\/wiki\/Iris_sibirica/g) || []).length, 'a page-subset export carried a link address of an omitted page').toBe(0);
    expect(getMetadata(new Uint8Array(reorderedPdf)).structTree, 'a full-length reorder export lost the structure tree').toBe(true);
    expect(subsetMeta.viewerPreferences, 'catalog /ViewerPreferences lost on a rebuild export').toBe(true);
    expect(readPageLabels(new Uint8Array(exportedPdf)), 'a subset of an unlabeled document gains no label tree').toBe(null);

    // A subset export writes twice: the rebuild mints an identifier, then the overlay updates its changing element.
    const subsetId = trailerIdPair(exportedPdf);
    expect(subsetId !== null, 'a rebuild export must write a file identifier').toBe(true);
    expect(subsetId.map((element) => element.length), 'each file identifier element must be 16 bytes of hex').toEqual([32, 32]);
    expect(subsetId[1] === subsetId[0], 'the changing /ID element must differ from the permanent one after the overlay update').toBe(false);

    doc.addRedactions([{
      page: 0,
      bbox: {
        left: 455, top: 3039, right: 612, bottom: 3095,
      },
    }]);
    const markedText = /** @type {string} */ (await doc.exportData('txt', { minPage: 0, maxPage: 0, reflow: false }));
    expect(markedText.split('\n').slice(42, 44), 'a mark made from the box of "species" must remove that word alone: "[6]" in the line below shares an edge with the mark and no area')
      .toEqual(['The bulbous also have 2–10 narrow leaves growing', 'from the bulb. [6]']);
    doc.removeRedactions();
    doc.addRedactions([{
      page: 0,
      bbox: {
        left: 455, top: 3095, right: 612, bottom: 3095,
      },
    }]);
    const edgeText = /** @type {string} */ (await doc.exportData('txt', { minPage: 0, maxPage: 0, reflow: false }));
    expect(edgeText.split('\n').slice(42, 44), 'a mark with no height on the edge two lines share must remove nothing from the text export')
      .toEqual(['The bulbous species also have 2–10 narrow leaves growing', 'from the bulb. [6]']);
    doc.removeRedactions();

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    doc.activeLayer = 'pdf';
    expect(docPages(doc).length).toBe(2);

    for (let i = 0; i < 2; i++) {
      const pageText = /** @type {string} */ (await doc.exportData('text', { minPage: i, maxPage: i }));
      expect(pageText.length).toBeGreaterThan(10);
    }

    const exportedPage0Text = /** @type {string} */ (await doc.exportData('text', { minPage: 0, maxPage: 0 }));
    expect(exportedPage0Text).not.toContain('Iris (plant)');

    // A full-length reorder of an unmodified document is the case where the export could wrongly pass the source bytes through with the reorder dropped.
    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [reorderedPdf] });
    doc.activeLayer = 'pdf';
    expect(docPages(doc).length, 'a full-length pageArr export keeps every page').toBe(3);
    expect(doc.getPage(0).lines[0].words.map((w) => w.text).join(' '), 'a pure page reorder passed as pageArr reaches the exported PDF: the source\'s last page comes first')
      .toBe('contact only with the non-receptive lower face of the stigma. Thus, an insect bearing pollen from one');
    expect(doc.getPage(2).lines[0].words[0].text, 'a pure page reorder passed as pageArr reaches the exported PDF: the source\'s first page comes last').toBe('Iris');
    expect(docPages(doc).map((p) => p.lines.reduce((n, l) => n + l.words.length, 0)), 'each reordered page carries its own text once').toEqual([452, 372, 240]);

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    await doc.clear();
  });

  test('subsetPdf keeps arbitrary pages and drops unreferenced resource objects', async () => {
    const originalBytes = (await readAssetBytes(`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`)).buffer;

    // Case 1: keep pages 0 and 2, drop the middle page.
    const subsetBytes02 = /** @type {ArrayBuffer} */ (await subsetPdf(originalBytes, [0, 2]));
    expect(subsetBytes02.byteLength).toBeGreaterThan(1000);
    expect(subsetBytes02.byteLength).toBeLessThan(originalBytes.byteLength);

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [subsetBytes02] });
    doc.activeLayer = 'pdf';

    expect(docPages(doc).length).toBe(2);
    expect(doc.getPage(0).lines[0].words[0].text).toBe('Iris');
    const subsetPage1Text = /** @type {string} */ (await doc.exportData('text', { minPage: 1, maxPage: 1 }));
    expect(subsetPage1Text).not.toContain('Iris (plant)');

    // Case 2: keep just the middle page.
    await doc.clear();
    const subsetBytes1 = /** @type {ArrayBuffer} */ (await subsetPdf(originalBytes, [1]));
    expect(subsetBytes1.byteLength).toBeGreaterThan(1000);

    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [subsetBytes1] });
    doc.activeLayer = 'pdf';

    expect(docPages(doc).length).toBe(1);
    const middlePageText = /** @type {string} */ (await doc.exportData('text', { minPage: 0, maxPage: 0 }));
    expect(middlePageText).not.toContain('Iris (plant)');

    await doc.clear();
  });

  test('mergePdfs concatenates pages from two input PDFs into one output', async () => {
    const originalBytes = (await readAssetBytes(`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`)).buffer;

    const mergedBytes = /** @type {ArrayBuffer} */ (await mergePdfs([originalBytes, originalBytes]));
    expect(mergedBytes.byteLength).toBeGreaterThan(1000);
    // Output should be roughly 2× the original.
    expect(mergedBytes.byteLength).toBeGreaterThan(originalBytes.byteLength * 1.5);
    expect(mergedBytes.byteLength).toBeLessThan(originalBytes.byteLength * 2.5);
    expect(readPageLabels(mergedBytes), 'a merge of unlabeled inputs writes no label tree').toBe(null);

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [mergedBytes] });
    doc.activeLayer = 'pdf';

    expect(docPages(doc).length).toBe(6);
    expect(doc.getPage(0).lines[0].words[0].text).toBe('Iris');
    expect(doc.getPage(3).lines[0].words[0].text).toBe('Iris');

    await doc.clear();
  });

  test('A PDF opened with the text options off reads its web links behind textReady and exports them in place', async () => {
    const textOff = { usePDFText: { native: { main: false, supp: false }, ocr: { main: false, supp: false } }, keepPDFTextAlways: false };
    const webLinks = (/** @type {typeof doc} */ shown) => shown.annotations.pages.map((rows) => rows.filter((a) => a.type === 'link' && a.uri).length);

    let startText = () => {};
    const textStart = new Promise((resolve) => { startText = () => resolve(null); });
    const unread = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`], { ...textOff, deferText: true, textStart });
    expect(webLinks(unread), 'a PDF\'s annotations were read before textStart settled').toEqual([0, 0, 0]);
    startText();
    await unread.textReady;
    expect(webLinks(unread), 'a PDF opened with the text options off holds no row for its web links once textReady resolves').toEqual([43, 25, 29]);

    const project = JSON.parse(/** @type {string} */ (await unread.exportData('scribe', { compressScribe: false })));
    expect(project.inputData.liftedAnnotationTypes?.includes('link'), 'a project saved with the text options off does not say that it holds the PDF\'s links, so a reopen beside the PDF doubles them')
      .toBe(true);
    const exportedPdf = /** @type {ArrayBuffer} */ (await unread.exportData('pdf', { displayMode: 'invis', addOverlay: true }));
    const rebuilt = new TextDecoder('latin1').decode(new Uint8Array(/** @type {ArrayBuffer} */ (await unread.exportData('pdf', { displayMode: 'invis', addOverlay: false, pageArr: [0] }))));
    expect(/\/MediaBox\s*\[([^\]]+)\]/.exec(rebuilt)?.[1].trim().split(/\s+/).map(Number), 'a Letter page rebuilt from its image with the text options off is not 612 x 792 pt')
      .toEqual([0, 0, 612, 792]);
    await unread.close();

    const exported = await scribe.openDocument({ pdfFiles: [exportedPdf] }, textOff);
    expect(webLinks(exported), 'a PDF export lost or doubled the web links of a PDF opened with the text options off').toEqual([43, 25, 29]);
    const firstLink = /** @type {AnnotationLink|undefined} */ (exported.annotations.pages[0].find((a) => a.type === 'link' && a.uri));
    expect(firstLink?.uri, 'the first web link of page 0 changed its address in the export').toBe('https://en.wikipedia.org/wiki/Template:Taxonomy/Iris');
    const box = firstLink?.bbox;
    expect(box && [box.left, box.top, box.right, box.bottom].map((v) => Math.round(v * 8) / 8), 'the first web link of page 0 is not where a default open puts it')
      .toEqual([2312.5, 1768.75, 2359.375, 1818.75]);
    await exported.close();
  });

  test('PDF overlay (annotationsOnly): all pages retained, text not duplicated, and a multi-line highlight round-trips as one consolidated annotation, un-duplicated on re-export', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`]);

    const countWords = (pages) => {
      let n = 0;
      for (const page of pages) {
        for (const line of page.lines) n += line.words.filter((w) => w.text).length;
      }
      return n;
    };
    expect(countWords(docPages(doc)), 'source PDF native word count baseline').toBe(1064);

    // A single-word highlight consolidates to one annotation regardless, so the span must cover multiple words to catch the regression.
    doc.addHighlights([{ page: 0, startLine: 0, endLine: 2 }]);
    const markupCount = () => doc.annotations.pages[0].filter((a) => a.type !== 'link').length;
    expect(markupCount(), 'addHighlights adds one annotation for lines 0-2 and their 5 words').toBe(1);
    doc.addHighlights([{
      page: 0, startLine: 3, markup: 'underline', color: '#81c784',
    }]);
    expect(markupCount(), 'the underline of line 3 is a second annotation').toBe(2);

    // Line 34 ends in a raised "[4]" whose box reaches one pixel into the line above, which the export once read as a word of that line being marked.
    doc.addHighlights([{
      page: 0, startLine: 34, markup: 'strikeout', color: '#e53935',
    }]);
    // Legacy per-word rows in one group over non-adjacent words once exported as separate annotations, duplicating comments and replies and dropping the author from every run but the last.
    const [olderFirst, , olderThird] = doc.getPage(0).lines[33].words;
    for (const word of [olderFirst, olderThird]) {
      doc.annotations.pages[0].push({
        type: 'strikeout',
        bbox: { ...word.bbox },
        color: '#7e57c2',
        opacity: 1,
        groupId: 'older-two-runs',
        comment: 'Two runs, one markup.',
        author: 'J. Rondo',
        createdAt: '2026-07-06T09:00:00.000Z',
        replies: [{ text: 'Seen.', author: 'M. Vahl', createdAt: '2026-07-07T11:00:00.000Z' }],
      });
    }

    doc.addLinks([
      {
        page: 0,
        bbox: {
          left: 200, top: 300, right: 600, bottom: 360,
        },
        dest: { pageIndex: 2, yFrac: 0.5 },
      },
      {
        page: 1,
        bbox: {
          left: 200, top: 300, right: 600, bottom: 360,
        },
        uri: 'https://example.com/added-by-test',
      },
      {
        page: 2,
        bbox: {
          left: 200, top: 300, right: 600, bottom: 360,
        },
        uri: 'scribe-doc://0123456789abcdef/41?cite=54%3A1-20',
      },
    ]);
    const linkCount = (pages) => pages.flatMap((p) => p || []).filter((a) => a.type === 'link').length;
    expect(linkCount(doc.annotations.pages), 'addLinks adds three link annotations beside the 97 lifted source URI links').toBe(100);

    await expect(doc.exportData('txt', { annotationsOnly: true }), 'a text export must not drop annotationsOnly without saying so').rejects.toThrow('annotationsOnly applies only to PDF exports');
    expect(await doc.exportData('pdf', { displayMode: /** @type {'invis'} */ (/** @type {string} */ ('annot')) })
      .then(() => 'exported', (err) => err.message), 'the removed mode must name its replacement')
      .toBe('Unknown displayMode \'annot\'. To save annotations alone, use annotationsOnly.');

    doc.addFillText(2, {
      x: 900, y: 3070, contents: 'John Q Public', fontSize: 40,
    });
    Object.assign(scribe.ScribeDoc.defaults, { displayMode: 'ebook', addOverlay: false, convertDupSourceTextToPaths: true });
    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { annotationsOnly: true }));
    Object.assign(scribe.ScribeDoc.defaults, { displayMode: 'invis', addOverlay: true, convertDupSourceTextToPaths: false });
    expect(exportedPdf.byteLength, 'the annotationsOnly export produces a non-trivial PDF').toBeGreaterThan(1000);

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    doc.activeLayer = 'pdf';
    expect(docPages(doc).length, 'all 3 source pages survive the overlay round-trip').toBe(3);
    expect(
      countWords(docPages(doc)),
      'an annotationsOnly export must add the three typed words and no text layer to the source text',
    ).toBe(1067);
    expect(docPages(doc).flatMap((page) => page.lines.flatMap((line) => line.words)).filter((w) => w.style.opacity === 0).length, 'the page text was replaced by a hidden copy').toBe(0);
    expect(pageImagePlacements(doc, 1).length, 'the pictures of page 1 must stay as the source has them').toBe(2);

    const page0Text = /** @type {string} */ (await doc.exportData('text', { minPage: 0, maxPage: 0 }));
    expect(page0Text, 'source page-0 text is preserved through the overlay round-trip').toContain('Iris');

    const highlights = doc.annotations.pages.flatMap((p) => p || []).filter((a) => a.type === 'highlight');
    expect(highlights.length, 'multi-line highlight did not consolidate to one annotation (word-level leak from the empty overlay page)').toBe(1);
    expect(highlights[0].quadCorners.length, 'consolidated highlight lost its per-line quads (expected one per line, lines 0-2)').toBe(3);
    const underlines = doc.annotations.pages.flatMap((p) => p || []).filter((a) => a.type === 'underline');
    expect(underlines.length, 'the underline round-trips through the overlay path as one annotation, unmerged with the same-groupId highlight').toBe(1);
    expect(underlines[0].quadCorners.length, 'the single-line underline keeps one quad').toBe(1);
    const struck = /** @type {AnnotationHighlight} */ (doc.annotations.pages[0].find((a) => a.type === 'strikeout' && a.color === '#e53935'));
    expect(wordsUnderMarkup(doc.getPage(0), struck), 'a strikeout of line 34 covers that line\'s six words and no word of the line above')
      .toEqual(['34:example', '34:of', '34:linear', '34:discriminant', '34:analysis.', '34:[4]']);
    const twoRuns = /** @type {Array<AnnotationHighlight>} */ (doc.annotations.pages[0].filter((a) => a.type === 'strikeout' && a.color === '#7e57c2'));
    expect(twoRuns.length, 'two runs of one markup on a line are written as one annotation').toBe(1);
    expect(wordsUnderMarkup(doc.getPage(0), twoRuns[0]), 'the markup covers its first and third words and not the word between them').toEqual(['33:multiple', '33:in']);
    expect([twoRuns[0].comment, twoRuns[0].author, twoRuns[0].replies?.length], 'the markup\'s comment, author and one reply are written once, on the one annotation')
      .toEqual(['Two runs, one markup.', 'J. Rondo', 1]);

    expect(linkCount(doc.annotations.pages), 'all 97 lifted source URI links plus the 3 added links survive the round-trip, un-duplicated').toBe(100);
    expect(
      doc.annotations.pages.map((p) => (p || []).filter((a) => a.type === 'link' && a.uri).length),
      'per-page URI link counts survive (43/25/29 from the source, plus the added page-1 and page-2 links)',
    ).toEqual([43, 26, 30]);
    const addressLink = (doc.annotations.pages[2] || []).find((a) => a.type === 'link' && a.uri && a.uri.startsWith('scribe-doc:'));
    expect(addressLink?.uri, 'a document address survives the PDF round-trip exactly: the export whose citations re-open only in this library')
      .toBe('scribe-doc://0123456789abcdef/41?cite=54%3A1-20');
    const firstUriLink = (doc.annotations.pages[0] || []).find((a) => a.type === 'link' && a.uri);
    expect(firstUriLink.uri, 'the first page-0 URI link keeps its exact target URL').toBe('https://en.wikipedia.org/wiki/Template:Taxonomy/Iris');
    const destLinks = (doc.annotations.pages[0] || []).filter((a) => a.type === 'link' && a.dest);
    expect(destLinks.length, 'the added internal link is the only dest link on page 0 (source internal links all dangle in this fixture)').toBe(1);
    expect(destLinks[0].dest.pageIndex, 'the added internal link still targets page 2 after the round-trip').toBe(2);
    expect(destLinks[0].dest.view, 'a yFrac-only added link exports as a page-level /Fit destination').toEqual(['Fit']);
    const addedUriLink = (doc.annotations.pages[1] || []).find((a) => a.type === 'link' && a.uri === 'https://example.com/added-by-test');
    expect(addedUriLink, 'the addLinks external link survives the round-trip with its exact URL').toBeTruthy();

    doc.addFillText(2, {
      x: 900, y: 3150, contents: 'Signed 2026', fontSize: 40,
    });
    // The highlight now lives in both the source /Annots and the model, so export must drop the source copy or each round-trip doubles the count.
    // That only happens after a round-trip, so only this second export can catch the duplication.
    const reExportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { annotationsOnly: true }));
    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [reExportedPdf] });
    expect(doc.getPage(2).lines.slice(-2).map((line) => line.words.map((w) => w.text).join(' ')), 'text typed before an earlier save changed once more text was typed and saved')
      .toEqual(['John Q Public', 'Signed 2026']);
    const reHighlights = doc.annotations.pages.flatMap((p) => p || []).filter((a) => a.type === 'highlight');
    expect(reHighlights.length, 'highlight duplicated on re-export: it survives in both the source /Annots and the model').toBe(1);
    expect(reHighlights[0].quadCorners.length, 'consolidated highlight lost its per-line quads on the second round-trip').toBe(3);
    const reUnderlines = doc.annotations.pages.flatMap((p) => p || []).filter((a) => a.type === 'underline');
    expect(reUnderlines.length, 'underline duplicated on re-export: it survives in both the source /Annots and the model').toBe(1);
    expect(reUnderlines[0].quadCorners.length, 'the underline lost its quad on the second round-trip').toBe(1);
    const reStruck = /** @type {AnnotationHighlight} */ (doc.annotations.pages[0].find((a) => a.type === 'strikeout' && a.color === '#e53935'));
    expect(wordsUnderMarkup(doc.getPage(0), reStruck), 'a second save leaves the strikeout of line 34 over the same six words')
      .toEqual(['34:example', '34:of', '34:linear', '34:discriminant', '34:analysis.', '34:[4]']);
    expect(linkCount(doc.annotations.pages), 'links duplicated or lost on re-export: each must survive as the lifted annotation only, with its source copy dropped').toBe(100);

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    await doc.clear();
  });

  test('Human-readable text-only PDF has uncompressed content streams and hex-encoded fonts', async () => {
    // scribeocr adds a font before it opens a file, so the font has to outlast the clear() that importFiles starts with.
    doc = new scribe.ScribeDoc();
    const fontDoc = doc;
    const pageFaces = () => [...document.fonts].filter((face) => face.family.includes('Hebrew')).length;
    const pageFacesBefore = isNode ? 0 : pageFaces();
    const fontBytes = await readAssetBytes(`${ASSETS_PATH}/../../fonts/fallback/NotoSansHebrew-Regular.ttf`);
    expect(await doc.addFont(fontBytes.buffer), 'doc.addFont must name the family and the style its file fills').toEqual({ family: 'Noto Sans Hebrew', style: 'normal' });
    if (!isNode) expect(pageFaces(), 'a font a document added is not registered with the page').toBe(pageFacesBefore + 1);
    await doc.importFiles([`${ASSETS_PATH}/text_simple.txt`]);
    const fontWord = doc.getPage(0).lines[0].words[0];
    fontWord.style.font = 'Noto Sans Hebrew';
    fontWord.styleRuns = [{ i: 9, style: { bold: true } }];

    scribe.ScribeDoc.defaults.displayMode = 'ebook';
    scribe.ScribeDoc.defaults.humanReadablePDF = true;
    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));
    scribe.ScribeDoc.defaults.humanReadablePDF = false;

    const pdfBytes = new Uint8Array(exportedPdf);
    const pdfText = new TextDecoder().decode(pdfBytes);

    // Content streams should contain readable PDF text operators (not compressed).
    expect(pdfText).toContain('BT');
    expect(pdfText).toContain('Tf');
    expect(pdfText).not.toContain('/Filter/FlateDecode');
    // Font streams should use ASCIIHexDecode.
    expect(pdfText).toContain('/Filter/ASCIIHexDecode');

    // Skip the first 30 bytes (well past the header + marker comment) when asserting
    // the rest of the file is human-readable ASCII.
    let allAsciiBody = true;
    for (let i = 30; i < pdfBytes.length; i++) {
      if (pdfBytes[i] > 127) { allAsciiBody = false; break; }
    }
    expect(allAsciiBody).toBe(true);

    const drawInC059 = async (bold) => {
      Object.assign(fontWord.style, { font: 'C059', bold });
      return doc.renderPageStatic(doc.getPage(0));
    };
    const drawnBefore = [await drawInC059(false), await drawInC059(true)];
    for (const file of ['Century-Regular', 'Century-Bold']) {
      await doc.addFont((await readAssetBytes(`${ASSETS_PATH}/../../fonts/latin/${file}.woff`)).buffer);
    }
    const drawnAfter = [await drawInC059(false), await drawInC059(true)];
    const lostStyles = ['regular', 'bold'].filter((_, i) => drawnAfter[i].length === drawnBefore[i].length && drawnAfter[i].every((v, k) => v === drawnBefore[i][k]));
    expect(lostStyles, 'the workers draw a style of an added family in a built-in font once another style of that family is added').toEqual([]);

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });
    doc.activeLayer = 'pdf';
    const reExportedText = await doc.exportData('text');
    expect(reExportedText).toBe('Tesseract.js');

    const fontWordRead = doc.getPage(0).lines[0].words[0];
    expect(fontWordRead.style.font, 'a word set in a font the document added before importing was written to the PDF in another font').toBe('NotoSansHebrew');
    expect(fontWordRead.styleRuns, 'a bold run in a family added without a bold file was not written in a built-in bold font').toEqual([{ i: 9, style: { bold: true } }]);
    expect(doc.fonts.getFont({ font: 'Noto Sans Hebrew' }).family, 'a font one document added is used by another document').toBe('NimbusSans');
    await fontDoc.close();
    expect(fontDoc.fonts.getFont({ font: 'Noto Sans Hebrew' }).family, 'doc.close() left a font the document added in use').toBe('NimbusSans');
    if (!isNode) expect(pageFaces(), 'doc.close() left the added font registered with the page').toBe(pageFacesBefore);

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    await doc.clear();
  });

  test('PDF export of encrypted source with proof overlay produces a valid (decrypted) PDF', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/intel-history-1996-annual-report.pdf`]);

    expect(doc.inputData.pageCount).toBe(22);
    expect(doc.inputData.pdfType).toBe('text');

    // The source is RC4-encrypted with an empty user password.
    // Its page text already decrypted while these Info strings came back as ciphertext.
    const sourceMeta = doc.getMetadata();
    expect(sourceMeta.encrypted, 'the source PDF is reported as encrypted').toBe(true);
    expect(sourceMeta.info.Title, 'an encrypted source’s Info Title reads decrypted').toBe('Intel Corporation Annual Report 1996');
    expect(sourceMeta.info.Author, 'an encrypted source’s Info Author reads decrypted').toBe('Intel Corporation');
    expect(sourceMeta.info.Producer, 'an encrypted source’s Info Producer reads decrypted')
      .toBe('Acrobat Distiller 3.0 for Power Macintosh; modified using iText® 5.1.0_SNAPSHOT ©2000-2011 1T3XT BVBA');
    expect(sourceMeta.info.CreationDate, 'an encrypted source’s Info CreationDate reads decrypted').toBe('D:19970408174938Z');
    expect(sourceMeta.info.ModDate, 'an encrypted source’s Info ModDate reads decrypted').toBe('D:20120222150555Z');
    // Before the fix a byte-per-character read of the packet turned its "®" into "Â®".
    expect(/<pdf:Producer>([^<]*)</.exec(sourceMeta.xmp.catalog)?.[1], 'the XMP packet reads as text').toBe('Acrobat Distiller 3.0 for Power Macintosh; modified using iText® 5.1.0_SNAPSHOT ©2000-2011 1T3XT BVBA');
    expect(sourceMeta.xmp.catalogBytes, 'the packet’s size on disk is reported in bytes').toBe(3570);

    // A drop cap once made the whole line's highlight as tall as the drop cap, so it covered the line below.
    doc.addHighlights([{ page: 1, startLine: 3 }]);
    const dropCapRow = /** @type {AnnotationHighlight} */ (doc.annotations.pages[1].at(-1));
    expect(wordsUnderMarkup(doc.getPage(1), dropCapRow), 'a highlight of the drop-cap line covers that line\'s 13 words and none of the line below')
      .toEqual(['3:I', '3:t', '3:has', '3:been', '3:25', '3:years', '3:since', '3:Intel', '3:introduced', '3:the', '3:world’s', '3:first', '3:microprocessor,']);
    expect(dropCapRow.quadCorners?.length, 'the drop cap has a quad of its own beside the quad of its line').toBe(2);
    doc.clearHighlights();

    const plainQuote = doc.addHighlights([{ page: 20, text: 'Pena' }]);
    expect(plainQuote.groups.flatMap((g) => doc.annotations.pages[20].filter((a) => a.groupId === g.groupId))
      .flatMap((a) => wordsUnderMarkup(doc.getPage(20), /** @type {AnnotationHighlight} */ (a))),
    'a highlight whose quote is typed "Pena" covers the word the page prints as "Peña,"').toEqual(['356:Peña,']);
    doc.clearHighlights();
    expect(doc.addRedactions([{ page: 20, text: 'Pena' }]).groups.map((g) => g.bbox), 'a redaction whose quote is typed "Pena" marks the box of "Peña,"').toEqual([{
      left: 2280, top: 1743, right: 2337, bottom: 1765,
    }]);
    doc.removeRedactions();
    expect(doc.addRedactions([{ page: 20, text: 'Pena', matchAccents: true }]).marksAdded, 'with matchAccents set, the unaccented quote marks nothing').toBe(0);
    expect([
      doc.addRedactions([{ page: 2, text: '$5.81' }, { page: 9, text: '$5.81' }]).marksAdded,
      doc.addRedactions([{ page: 2, text: '$581' }, { page: 9, text: '$581' }]).marksAdded,
    ], 'an amount is found typed with its decimal point, and not typed without it').toEqual([2, 0]);
    doc.removeRedactions();

    const originals = docPages(doc);
    const pageBudget = scribe.opt.pageBudget;
    scribe.opt.pageBudget = 1;
    doc.getPage(21);
    const bare = originals.map((_, n) => doc.getPage(n));
    const bareCharWords = bare.flatMap((page) => page.lines.flatMap((line) => line.words)).filter((word) => word.chars).length;
    const detailed = originals.map((_, n) => doc.getPage(n, { detail: true }));
    scribe.opt.pageBudget = pageBudget;
    expect(bareCharWords, 'a page read back without detail carries character boxes').toBe(0);
    expect(detailed.flatMap((page) => page.lines.flatMap((line) => line.words)).filter((word) => word.chars?.some((c) => c.text.length > 1)).length,
      'a ligature keeps its one box for several letters when its page is read back').toBe(240);
    for (let n = 0; n < 22; n++) {
      expectSamePage(originals[n], bare[n], `page ${n}'s record`, 'chars');
      expectSamePage(originals[n], detailed[n], `page ${n}'s page and detail records`);
    }

    const contacts = scribe.extractDocTableChains(originals, doc.layoutDataTables.pages, { cellFormats: true })[0];
    const contactsSheet = await docxPart(await scribe.utils.writeXlsxFromSheets([{
      name: 'Contacts',
      rows: contacts.rows,
      tableRanges: [{
        start: 0, rowCount: contacts.rows.length, headerRows: 0, pxPerPt: doc.images.pxPerPt(0)?.y,
      }],
    }]), 'xl/worksheets/sheet1.xml');
    expect(/<sz val="([\d.]+)"\/>(?:<[^>]+\/>)*<\/rPr><t xml:space="preserve">Phone:/.exec(contactsSheet || '')?.[1], 'a cell set in 8 pt on a page stored at 2.946 pixels per point is not written as 8 pt')
      .toBe('8');

    scribe.ScribeDoc.defaults.displayMode = 'proof';
    scribe.ScribeDoc.defaults.addOverlay = true;
    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));
    expect(exportedPdf.byteLength).toBeGreaterThan(1000);

    // The output must not retain a reference to the source PDF's /Encrypt dict.
    // When /Encrypt stays in the trailer chain, PDF readers RC4-decrypt the
    // unencrypted overlay objects with the file key, garbling them and breaking
    // every page (zlib "incorrect header check" on every FlateDecode stream).
    const exportedText = new TextDecoder('latin1').decode(new Uint8Array(exportedPdf));
    expect(exportedText.includes('/Encrypt')).toBe(false);

    // Acrobat is stricter than Chrome/Firefox about font dict syntax: PDF arrays use
    // whitespace as separators, never commas, and the CIDFont subtype must match the
    // embedded font program (CIDFontType0 for OpenType-CFF "OTTO", CIDFontType2 for
    // OpenType-TrueType). Either mismatch will silently drop the overlay glyphs in
    // Acrobat while browsers still render them.
    expect(exportedText.includes('FontBBox[0, 0, 0, 0]')).toBe(false);
    expect(exportedText.includes('/Subtype/CIDFontType2')).toBe(false);
    expect(exportedText.includes('/Subtype/CIDFontType0')).toBe(true);

    // Every FlateDecode stream copied from the encrypted source must inflate cleanly under a strict zlib reader.
    // Pre-fix, the EOL-strip heuristic in extractRawStreamBytes truncated the last data byte of
    // nine 1px image XObjects whose deflate stream happened to end on 0x0A/0x0D.
    // Use Node's inflateSync (strict) since scribe's own inflate path is tolerant of truncated streams and would mask the bug.
    // Node-only: the bug under test is in the writer (platform-independent), so checking in Node is sufficient.
    if (isNode) {
      const { inflateSync } = await import('node:zlib');
      const exportBytes = new Uint8Array(exportedPdf);
      const xrefOffset = findXrefOffset(exportBytes);
      const xrefEntries = parseXref(exportBytes, xrefOffset);
      const objCache = new ObjectCache(exportBytes, xrefEntries);
      let inflatedCount = 0;
      const failures = [];
      for (const [k, entry] of Object.entries(xrefEntries)) {
        if (entry.type !== 1) continue;
        const objNum = Number(k);
        const objText = objCache.getObjectText(objNum);
        if (!objText || !/\/Filter\s*\/FlateDecode\b/.test(objText)) continue;
        const objStart = entry.offset;
        let p = objStart;
        while (p < exportBytes.length - 6 && !(
          exportBytes[p] === 0x73 && exportBytes[p + 1] === 0x74
          && exportBytes[p + 2] === 0x72 && exportBytes[p + 3] === 0x65
          && exportBytes[p + 4] === 0x61 && exportBytes[p + 5] === 0x6D
        )) p++;
        if (p >= exportBytes.length - 6) continue;
        let s = p + 6;
        if (exportBytes[s] === 0x0D && exportBytes[s + 1] === 0x0A) s += 2;
        else if (exportBytes[s] === 0x0A || exportBytes[s] === 0x0D) s += 1;
        const lengthMatch = /\/Length\s+(\d+)/.exec(objText);
        if (!lengthMatch) continue;
        const len = Number(lengthMatch[1]);
        const slice = exportBytes.subarray(s, s + len);
        try {
          inflateSync(Buffer.from(slice));
          inflatedCount++;
        } catch (e) {
          failures.push({ objNum, length: len, msg: e.message });
        }
      }
      expect(failures, `expected all FlateDecode streams to inflate; failures: ${JSON.stringify(failures.slice(0, 5))}`).toEqual([]);
      expect(inflatedCount).toBeGreaterThan(50);
    }

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    expect(doc.inputData.pageCount).toBe(22);
    const page7Words = doc.getPage(7, { layer: 'pdf' }).lines.flatMap((l) => l.words.map((w) => w.text));
    expect(page7Words.slice(0, 5)).toEqual(['12', 'Intel', 'Corporation', '1996', 'www.intel.com']);
    // The second half of the same bug: the export copied the source's Info dict verbatim, ciphertext and all, into an output with no encryption.
    const exportedMeta = doc.getMetadata();
    expect(exportedMeta.encrypted, 'the export of an encrypted source is not itself encrypted').toBe(false);
    expect(exportedMeta.info.Title, 'the Info Title survives the decrypting export').toBe('Intel Corporation Annual Report 1996');
    expect(exportedMeta.info.Author, 'the Info Author survives the decrypting export').toBe('Intel Corporation');
    expect(exportedMeta.info.ModDate, 'the Info ModDate survives the decrypting export').toBe('D:20120222150555Z');

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = false;
    await doc.clear();
  });

  test('PDF overlay aligns with source text on pages where CropBox differs from MediaBox', async () => {
    // fti_filing_p25.pdf has CropBox [9 9 603 783] inside MediaBox [0 0 612 792]. The overlay
    // export must scale and offset relative to the CropBox (the visible region scribe rasterises
    // as 2475x3225 px), not the MediaBox — using MediaBox produces an overlay scaled ~1.03×
    // too large and translated to the MediaBox origin, so the proof-mode duplicates land off
    // the source text.
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/fti_filing_p25.pdf`]);

    expect(doc.inputData.pageCount).toBe(1);
    expect(doc.getPage(0).lines[0].words[0].text).toBe('UNITED');
    expect(doc.getPage(0).lines[0].words[0].bbox).toEqual({
      left: 1014, top: 83, right: 1234, bottom: 146,
    });

    scribe.ScribeDoc.defaults.displayMode = 'proof';
    scribe.ScribeDoc.defaults.addOverlay = true;
    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));

    // This fixture carries both an XMP packet and an /ID, which a rebuild must not drop as a side effect.
    const exportedMeta = getMetadata(new Uint8Array(exportedPdf));
    expect(exportedMeta.docId, 'source /ID first element must be carried unchanged').toBe('<678EED841A000148BA25DAE34641AA49>');

    await doc.clear();
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });

    // In proof mode the export keeps the source text and adds a coloured overlay copy.
    // Re-importing yields two "UNITED" words; they should sit at the same horizontal
    // position and approximately the same baseline. (The overlay uses scribe's NimbusRoman
    // metrics rather than the source's embedded font, so the bbox vertical extent differs
    // by a handful of pixels from font ascent/descent — this is not a positioning bug.)
    // Pre-fix the overlay was offset to (1007, 38, 1234, 118): dx=-7 px, dy=-45 px.
    const reImportedWords = doc.getPage(0, { layer: 'pdf' }).lines.flatMap((l) => l.words);
    const unitedWords = reImportedWords.filter((w) => w.text === 'UNITED');
    expect(unitedWords.length).toBe(2);
    const sortedByTop = unitedWords.slice().sort((a, b) => a.bbox.top - b.bbox.top);
    expect(sortedByTop[0].bbox).toEqual({
      left: 1014, top: 74, right: 1234, bottom: 152,
    });
    expect(sortedByTop[1].bbox).toEqual({
      left: 1014, top: 83, right: 1234, bottom: 146,
    });

    scribe.ScribeDoc.defaults.displayMode = 'invis';
    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = false;
    await doc.clear();
  });

  test('Human-readable PDF with images hex-encodes image streams', async () => {
    scribe.ScribeDoc.defaults.displayMode = 'proof';
    scribe.ScribeDoc.defaults.humanReadablePDF = true;

    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);
    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));

    scribe.ScribeDoc.defaults.humanReadablePDF = false;

    const pdfBytes = new Uint8Array(exportedPdf);
    const pdfText = new TextDecoder().decode(pdfBytes);

    // Image streams should use ASCIIHexDecode in a filter array.
    expect(pdfText).toContain('/ASCIIHexDecode');
    // No FlateDecode should appear as a standalone filter (only inside filter arrays).
    expect(pdfText).not.toContain('/Filter/FlateDecode');
    expect(pdfText).not.toContain('/Filter /FlateDecode');

    // Skip the first 30 bytes (well past the header + marker comment) when asserting
    // the rest of the file is human-readable ASCII.
    let allAsciiBody = true;
    for (let i = 30; i < pdfBytes.length; i++) {
      if (pdfBytes[i] > 127) { allAsciiBody = false; break; }
    }
    expect(allAsciiBody).toBe(true);

    await doc.clear();
  });

  test('Default (compressed) PDF with images embeds image streams as binary FlateDecode, not ASCIIHexDecode', async () => {
    // ASCIIHexDecode doubles every embedded image stream. It must be used only  under humanReadablePDF.
    // The default export embeds the raw binary image bytes under a single FlateDecode (PNG) / DCTDecode (JPEG) filter.
    scribe.ScribeDoc.defaults.displayMode = 'proof';
    scribe.ScribeDoc.defaults.humanReadablePDF = false;

    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);
    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));

    const pdfText = new TextDecoder('latin1').decode(new Uint8Array(exportedPdf));
    // The image is the only ASCIIHexDecode user in default mode, so none should remain.
    expect(pdfText).not.toContain('/ASCIIHexDecode');
    // The PNG image XObject carries a single binary FlateDecode filter.
    expect(pdfText).toMatch(/\/Subtype\s*\/Image[\s\S]{0,300}?\/Filter\s*\/FlateDecode\b/);

    await doc.clear();

    // The binary image stream must still decode to a non-blank page.
    const { dataUrl } = await renderPdfPage(new Uint8Array(exportedPdf), 0);
    const img = await ca.createImageBitmapFromData(dataUrlToPngBytes(dataUrl));
    const canvas = ca.makeCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    const seen = new Set();
    for (let i = 0; i < data.length; i += 1600) seen.add((data[i] + data[i + 1] + data[i + 2]) >> 2);
    expect(seen.size).toBeGreaterThanOrEqual(10);

    await doc.clear();
  });

  test('A WebP image imports at its pixel size and exports to a PDF that re-imports at the same page size (testocr.webp)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.webp`]);
    expect(doc.pageCount, 'a WebP file imports as one page').toBe(1);
    expect(doc.pageMetrics[0].dims, 'a WebP page takes the image pixel size').toEqual({ width: 640, height: 480 });

    const exportedPdf = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));
    await doc.clear();
    const pdfText = new TextDecoder('latin1').decode(new Uint8Array(exportedPdf));
    expect(pdfText, 'the WebP page is written as a 640 by 480 image XObject').toMatch(/\/Subtype\s*\/Image\s*\/Width\s*640\s*\/Height\s*480\b/);

    doc = await scribe.openDocument({ pdfFiles: [exportedPdf] });
    expect(doc.pageCount, 'the exported PDF re-imports with its one page').toBe(1);
    expect(doc.pageMetrics[0].dims, 'the exported page keeps the image size, 640 by 480 points, at 300 dpi').toEqual({ width: 2667, height: 2000 });
    const render = await doc.renderPageImage(0, { dpi: 72 });
    expect(render.ok, 'the re-imported WebP page renders').toBe(true);
    const img = await ca.createImageBitmapFromData(/** @type {Uint8Array} */ (render.bytes));
    expect([img.width, img.height], 'the re-imported page renders at the image size at 72 dpi').toEqual([640, 480]);
    const canvas = ca.makeCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 384) dark++;
    expect(dark, 'the image content survives into the exported page').toBe(29060);
    await doc.clear();
  });

  test('stripMetadata removes identifying metadata while text and page count survive re-import', async () => {
    // The metadata-strip export is a distinct operation from the overlay exports above, so this test opens the fixture itself rather than riding along.
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;

    const originalMeta = getMetadata(await readAssetBytes(`${ASSETS_PATH}/border_patrol_tables.pdf`));
    expect(originalMeta.info?.Author, 'fixture must carry an /Info author for the strip test to be meaningful').toBe('U.S. Border Patrol');
    expect(!!originalMeta.xmp.catalog, 'fixture must carry a document XMP packet').toBe(true);
    expect(originalMeta.docId, 'fixture must carry an /ID file identifier').toBe('<D718250D51E0394A8877AAF82E487583>');
    expect(originalMeta.priorRevisions, 'a linearized file with two incremental saves holds two prior saves').toBe(2);
    expect(originalMeta.marked, 'a catalog that sets /MarkInfo /Marked true reads as marked').toBe(true);

    expect(getMetadata(await readAssetBytes(`${ASSETS_PATH}/academic_article_1.pdf`)).priorRevisions, 'a file saved once holds no prior save').toBe(0);
    const linearizedMeta = getMetadata(await readAssetBytes(`${ASSETS_PATH}/fti_filing_p25.pdf`));
    expect(linearizedMeta.priorRevisions, 'a linearized file saved once holds no prior save').toBe(0);
    expect(linearizedMeta.marked, 'a catalog without /MarkInfo reads as not marked').toBe(false);
    expect(getMetadata(await readAssetBytes(`${ASSETS_PATH}/TSLA-Q4-2020-Update.pdf`)).priorRevisions,
      'a Microsoft Office file, whose one save ends in an empty cross-reference table, holds no prior save').toBe(0);
    expect(getMetadata(await readAssetBytes(`${ASSETS_PATH}/high-risk_protection_order_application_for_and_declaration_in_support_of_mandatory_use.pdf`)).priorRevisions,
      'a file with one incremental save holds one prior save').toBe(1);

    doc = await scribe.openDocument([`${ASSETS_PATH}/border_patrol_tables.pdf`]);
    const strippedBytes = new Uint8Array(await doc.stripMetadata());
    await doc.clear();

    const strippedMeta = getMetadata(strippedBytes);
    expect(strippedMeta.info, 'stripMetadata removes the /Info dictionary').toBe(null);
    expect(strippedMeta.docId, 'stripMetadata removes the /ID file identifier').toBe(null);
    expect(strippedMeta.xmp.catalog, 'stripMetadata removes the document XMP packet').toBe(null);
    expect(strippedMeta.xmp.perObject.length, 'stripMetadata removes per-object XMP packets').toBe(0);
    expect(strippedMeta.priorRevisions, 'stripMetadata leaves no prior save in the file').toBe(0);
    expect(strippedMeta.marked, 'the Tagged PDF mark survives a default metadata strip').toBe(true);

    doc = await scribe.openDocument({ pdfFiles: [strippedBytes.buffer] });
    expect(doc.inputData.pageCount, 'page count survives metadata strip').toBe(4);
    expect(doc.getPage(0).lines[0].words[0].text, 'body text survives metadata strip').toBe('SECTOR');

    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = false;
    await doc.clear();
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check page labels follow their pages through rebuilt PDF exports.', () => {
  // In Iris (plant) - Wikipedia_AdobePDF123.pdf, the catalog /PageLabels entry is 248 0 R (<</Nums[0 249 0 R]>>).
  // Object 249 is the single range dictionary <</S/D>>, which labels the three pages 1, 2, and 3.
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let labeledDoc;
  /** @type {Record<string, Uint8Array>} */
  const out = {};
  /** @type {number} */
  let pagesAfterUndo;
  /** @type {number} */
  let subsetPages;

  /**
   * Read the raw catalog value for `key` from a PDF and return it with the object cache.
   * @param {Uint8Array} bytes
   * @param {string} key
   */
  const catalogValue = async (bytes, key) => {
    const objCache = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
    const catText = objCache.getObjectText(/** @type {number} */ (findRootObjNum(bytes))) || '';
    const value = parseDictEntries(extractDict(catText, catText.indexOf('<<')).slice(2, -2)).find((e) => e.name === key)?.valueText.trim() ?? null;
    return { value, objCache };
  };

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    scribe.ScribeDoc.defaults.displayMode = 'invis';
    scribe.ScribeDoc.defaults.addOverlay = true;
    labeledDoc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_AdobePDF123.pdf`]);
    out.subset = new Uint8Array(/** @type {ArrayBuffer} */ (await labeledDoc.exportData('pdf', { pageArr: [1, 2] })));
    out.reordered = new Uint8Array(/** @type {ArrayBuffer} */ (await labeledDoc.exportData('pdf', { pageArr: [2, 1, 0] })));
    out.repeated = new Uint8Array(/** @type {ArrayBuffer} */ (await labeledDoc.exportData('pdf', { pageArr: [1, 1] })));
    out.untouched = new Uint8Array(/** @type {ArrayBuffer} */ (await labeledDoc.exportData('pdf')));
    out.sanitized = new Uint8Array(await labeledDoc.stripMetadata());
    out.exportedSanitizeNoLabels = new Uint8Array(/** @type {ArrayBuffer} */ (await labeledDoc.exportData('pdf', { sanitize: { stripPageLabels: true } })));
    out.merged = new Uint8Array(await mergePdfs([out.subset, out.untouched]));
    labeledDoc.deletePages([0]);
    out.sanitizedAfterDelete = new Uint8Array(await labeledDoc.stripMetadata());
    out.sanitizedNoLabels = new Uint8Array(await labeledDoc.stripMetadata({ stripPageLabels: true }));
    labeledDoc.undo();
    pagesAfterUndo = labeledDoc.pageCount;
    const plainDoc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`]);
    const pasted = plainDoc.copyPages([2]);
    await plainDoc.close();
    labeledDoc.insertPages(pasted, 2);
    out.mixed = new Uint8Array(/** @type {ArrayBuffer} */ (await labeledDoc.exportData('pdf')));
    const reopened = await scribe.openDocument({ pdfFiles: [out.subset.buffer] });
    subsetPages = reopened.pageCount;
    await reopened.close();
  });

  test('A page-subset export keeps each kept page\'s own label in one rebuilt range and leaves the source label objects behind', async () => {
    expect(readPageLabels(out.subset), 'a page-subset export keeps each kept page\'s own label').toEqual(['2', '3']);
    expect(subsetPages, 'the subset re-imports with its two pages').toBe(2);
    const { value, objCache } = await catalogValue(out.subset, 'PageLabels');
    expect(value?.startsWith('<<'), 'a rebuilt label tree is written inline in the catalog').toBe(true);
    expect((value?.match(/<</g) || []).length - 1, 'the consecutive labels 2 and 3 coalesce into one range').toBe(1);
    expect([objCache.getObjectText(248), objCache.getObjectText(249)], 'the source\'s label tree objects orphan when the tree is rebuilt').toEqual([null, null]);
  });

  test('A reorder export moves each label with its page, and a repeated page index labels both copies alike', () => {
    expect(readPageLabels(out.reordered), 'a reorder export moves each label with its page').toEqual(['3', '2', '1']);
    expect(readPageLabels(out.repeated), 'a page exported twice carries its label both times').toEqual(['2', '2']);
  });

  test('An untouched export and an untouched sanitized copy carry the source label tree as it is', async () => {
    expect(readPageLabels(out.untouched), 'an untouched export keeps every label').toEqual(['1', '2', '3']);
    const plain = await catalogValue(out.untouched, 'PageLabels');
    expect(plain.value, 'an untouched export keeps the catalog\'s reference to the source tree').toBe('248 0 R');
    expect([plain.objCache.getObjectText(248), plain.objCache.getObjectText(249)], 'an untouched export keeps the source tree objects as written').toEqual(['<</Nums[0 249 0 R]>>', '<</S/D>>']);
    expect(readPageLabels(out.sanitized), 'a sanitized copy of the whole document keeps every label').toEqual(['1', '2', '3']);
    expect((await catalogValue(out.sanitized, 'PageLabels')).value, 'an identity rebuild carries the source tree by reference rather than rewriting it').toBe('248 0 R');
  });

  test('A sanitized export after a page deletion relabels the kept pages, and stripPageLabels removes the catalog key', () => {
    expect(readPageLabels(out.sanitizedAfterDelete), 'a sanitized export after a page deletion relabels the kept pages').toEqual(['2', '3']);
    expect(readPageLabels(out.sanitizedNoLabels), 'stripPageLabels leaves no readable label tree').toBe(null);
    expect(getMetadata(out.sanitizedNoLabels).pageLabels, 'stripPageLabels removes the catalog key itself').toBe(false);
    expect(getMetadata(out.exportedSanitizeNoLabels).info, 'passing an options object to sanitize strips document metadata').toBe(null);
    expect(readPageLabels(out.exportedSanitizeNoLabels), 'exportData with sanitize.stripPageLabels leaves no readable label tree').toBe(null);
    expect(getMetadata(out.exportedSanitizeNoLabels).pageLabels, 'exportData with sanitize.stripPageLabels removes the catalog key itself').toBe(false);
    expect(pagesAfterUndo, 'undoing the deletion restores the third page before the paste').toBe(3);
  });

  test('A merge keeps each input\'s own labels, and a page pasted from an unlabeled PDF reads 1 between its labeled neighbors', () => {
    expect(readPageLabels(out.merged), 'a merge keeps each input\'s own labels').toEqual(['2', '3', '1', '2', '3']);
    expect(readPageLabels(out.mixed), 'a page pasted from an unlabeled PDF is numbered from 1 while its neighbors keep their labels').toEqual(['1', '2', '1', '3']);
  });

  afterAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = false;
    await labeledDoc.close();
    await scribe.terminate();
  });
});

describe('Check digital signatures are removed cleanly from rebuilt PDF exports.', () => {
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let signedDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let formDoc;
  /** @type {Record<string, Uint8Array>} */
  const out = {};
  /** @type {Array<string>} */
  let sourceLines = [];
  const EDITED_LINE = 'To express the sense of Parliament regarding the conflict in Darfur, Sudan, to provide';

  /**
   * Parse signature-related structures and counts from a PDF.
   * @param {Uint8Array} bytes
   */
  const inspect = (bytes) => {
    const xref = parseXref(bytes, findXrefOffset(bytes));
    const oc = new ObjectCache(bytes, xref);
    const pages = getPageObjects(oc);
    const catText = oc.getObjectText(/** @type {number} */ (findRootObjNum(bytes))) || '';
    let byteRangeHolders = 0;
    let sigObjs = 0;
    let widgetObjs = 0;
    for (const k of Object.keys(xref)) {
      const t = oc.getObjectText(Number(k)) || '';
      if (/\/ByteRange\s*\[/.test(t)) byteRangeHolders += 1;
      if (/\/Subtype\s*\/Widget\b/.test(t)) widgetObjs += 1;
      if (/\/Type\s*\/(Sig|DocTimeStamp)\b/.test(t) && !/\/Type\s*\/Catalog\b/.test(t)) sigObjs += 1;
    }
    const acroRefM = /\/AcroForm\s+(\d+)\s+\d+\s+R/.exec(catText);
    const acroIdx = catText.indexOf('/AcroForm');
    const acroText = acroRefM ? oc.getObjectText(Number(acroRefM[1])) || '' : (acroIdx >= 0 ? extractDict(catText, catText.indexOf('<<', acroIdx)) : '');
    const sigFlagsM = /\/SigFlags\s+(\d+)/.exec(acroText);
    /** @param {number} n */
    const page = (n) => {
      const text = pages[n].objText;
      const list = resolveArrayValue(extractDict(text, text.indexOf('<<')), 'Annots', oc);
      const annots = (list ? list.match(/\d+\s+\d+\s+R/g) || [] : []).map((ref) => parseInt(ref, 10));
      const resources = resolvePageResources(text, oc);
      const bakeTags = (resources.match(/\/(?:SigAP|WgtAP)\d+/g) || []).length;
      const content = getPageContentStreams(text, oc).join('\n');
      const bakeDraws = (content.match(/\/(?:SigAP|WgtAP)\d+\s+Do\b/g) || []).length;
      return { annots, bakeTags, bakeDraws };
    };
    return {
      byteRangeHolders,
      sigObjs,
      widgetObjs,
      hasPerms: /\/Perms\b/.test(catText),
      hasAcroForm: acroIdx >= 0,
      hasXfa: /\/XFA\b/.test(acroText),
      sigFlags: sigFlagsM ? Number(sigFlagsM[1]) : null,
      pageCount: pages.length,
      page,
    };
  };

  /** @param {Uint8Array} bytes */
  const reimport = (bytes) => scribe.openDocument({ pdfFiles: [bytes.slice().buffer] });

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    scribe.ScribeDoc.defaults.displayMode = 'invis';
    scribe.ScribeDoc.defaults.addOverlay = true;
    signedDoc = await scribe.openDocument([`${ASSETS_PATH}/STATUTE-118-Pg4012.pdf`]);
    await signedDoc.textReady;
    sourceLines = signedDoc.getPage(0, { layer: 'pdf' }).lines.map((l) => l.words.map((w) => w.text).join(' '));
    /**
     * @param {string} key
     * @param {() => Promise<string|ArrayBuffer|Uint8Array>} fn
     */
    const run = async (key, fn) => {
      out[key] = new Uint8Array(/** @type {ArrayBuffer|Uint8Array} */ (await fn()));
    };
    await run('subset', () => signedDoc.exportData('pdf', { pageArr: [1, 2, 3, 4, 5, 6, 7] }));
    signedDoc.rotatePages([0], 90);
    await run('rotated', () => signedDoc.exportData('pdf'));
    signedDoc.rotatePages([0], -90);
    await run('flattened', () => signedDoc.exportData('pdf', { flattenFormFields: true }));
    await run('sanitized', () => signedDoc.stripMetadata());
    const editedLine = signedDoc.getPage(0, { layer: 'pdf' }).lines.find((l) => l.words.map((w) => w.text).join(' ') === sourceLines[5]);
    await signedDoc.replaceTextLine(editedLine, EDITED_LINE);
    await run('editedSubset', () => signedDoc.exportData('pdf', { pageArr: [0, 1] }));
    const wiki = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`]);
    signedDoc.insertPages(wiki.copyPages([0]), 1);
    await wiki.close();
    await run('mixed', () => signedDoc.exportData('pdf'));

    formDoc = await scribe.openDocument([`${ASSETS_PATH}/DA FORM 4604.pdf`]);
    await formDoc.textReady;
    await run('formPlain', () => formDoc.exportData('pdf'));
    const markedField = formDoc.annotations.pages[0].find((a) => a.type === 'field' && a.name === 'form1[0].Page1[0].CONDITN[0]');
    formDoc.addRedactions([{ page: 0, bbox: { ...markedField.bbox } }]);
    await run('formMarked', () => formDoc.exportData('pdf'));

    const statuteBytes = await readAssetBytes(`${ASSETS_PATH}/STATUTE-118-Pg4012.pdf`);
    const formBytes = await readAssetBytes(`${ASSETS_PATH}/DA FORM 4604.pdf`);
    out.mergedRaw = new Uint8Array(/** @type {ArrayBuffer} */ (await mergePdfs([statuteBytes.buffer, formBytes.buffer])));
  });

  afterAll(async () => {
    await signedDoc.close();
    await formDoc.close();
  });

  test('A page-subset export carries no signature', () => {
    const f = inspect(out.subset);
    expect(f.byteRangeHolders, 'a page-subset export carried a signature byte range').toBe(0);
    expect(f.sigObjs, 'a page-subset export carried a signature dictionary').toBe(0);
    expect(f.hasPerms, 'a page-subset export kept /Perms after its signature was removed').toBe(false);
    expect(f.hasAcroForm, 'a page-subset export kept a form whose only field was the removed signature').toBe(false);
  });

  test('A rotation export bakes the seal into page 0, removes the widget, and re-imports unsigned', async () => {
    const f = inspect(out.rotated);
    expect(f.page(0).annots, 'page 0 of a rotation export still lists the signed widget').toEqual([]);
    expect(f.page(0).bakeTags, 'page 0 of a rotation export names the baked seal in its resources').toBe(1);
    expect(f.page(0).bakeDraws, 'page 0 of a rotation export draws the baked seal once').toBe(1);
    expect(f.byteRangeHolders, 'a rotation export carried a signature byte range').toBe(0);
    expect(f.hasAcroForm, 'a rotation export kept a form whose only field was the removed signature').toBe(false);
    expect(getMetadata(out.rotated).signatures.length, 'the metadata inspector lists a signature on a rotation export').toBe(0);
    const re = await reimport(out.rotated);
    expect((re.annotations.pages[0] || []).filter((a) => a.type === 'field').length, 'a rotation export re-imports with a signature field row on page 0').toBe(0);
    expect(re.getPage(0, { layer: 'pdf' }).lines.reduce((n, line) => n + line.words.length, 0), 'a rotation export changed the word count of page 0').toBe(364);
    await re.close();
  });

  test('A flattened export paints the seal once', () => {
    const f = inspect(out.flattened);
    expect(f.page(0).bakeDraws, 'a flattened export painted the signature appearance other than once').toBe(1);
    expect(f.page(0).annots, 'a flattened export still lists the signed widget').toEqual([]);
    expect(f.hasAcroForm, 'a flattened export kept the form').toBe(false);
    expect(f.byteRangeHolders, 'a flattened export carried a signature byte range').toBe(0);
  });

  test('A sanitized copy removes the signed widget without painting it', () => {
    const f = inspect(out.sanitized);
    expect(f.page(0).annots, 'a sanitized copy still lists the signed widget').toEqual([]);
    expect(f.page(0).bakeDraws, 'a sanitized copy painted the signature appearance').toBe(0);
    expect(f.sigObjs, 'a sanitized copy carried a signature dictionary').toBe(0);
    expect(f.byteRangeHolders, 'a sanitized copy carried a signature byte range').toBe(0);
  });

  test('A composed export applies a native text edit at its word beside the baked seal', async () => {
    const f = inspect(out.editedSubset);
    expect(f.pageCount, 'the composed export keeps the two requested pages').toBe(2);
    expect(f.page(0).bakeDraws, 'page 0 of the composed export draws the baked seal once').toBe(1);
    const re = await reimport(out.editedSubset);
    const lines = re.getPage(0, { layer: 'pdf' }).lines.map((l) => l.words.map((w) => w.text).join(' '));
    await re.close();
    expect(lines, 'the text edit landed at its line and every other line of page 0 survived the bake intact').toEqual(sourceLines.map((t, i) => (i === 5 ? EDITED_LINE : t)));
  });

  test('An export spanning two runs of the signed source bakes the seal once and carries no signature', () => {
    const f = inspect(out.mixed);
    expect(f.pageCount, 'the mixed export keeps the nine pages').toBe(9);
    expect(f.byteRangeHolders, 'a mixed export carried a signature byte range').toBe(0);
    expect(f.page(0).bakeDraws, 'page 0 of a mixed export draws the baked seal once').toBe(1);
  });

  test('A direct merge of two raw signed PDFs removes both signatures', () => {
    const f = inspect(out.mergedRaw);
    expect(f.pageCount, 'the merge keeps the nine pages').toBe(9);
    expect(f.byteRangeHolders, 'a merge carried a signature byte range').toBe(0);
    expect(f.sigObjs, 'a merge carried a signature dictionary').toBe(0);
    expect(f.page(0).bakeDraws, 'page 0 of a merge draws the baked seal once').toBe(1);
    expect(f.page(8).annots.length, 'the form\'s page lost an annotation in the merge; its 13 widgets, the unsigned signature field among them, all stay').toBe(13);
  });

  test('A rebuilt usage-rights form keeps its unsigned signature field and clears AppendOnly', async () => {
    const f = inspect(out.formPlain);
    expect(f.hasPerms, 'a rebuilt usage-rights form kept /Perms').toBe(false);
    expect(f.hasAcroForm, 'a rebuilt usage-rights form lost its form').toBe(true);
    expect(f.sigFlags, 'a rebuilt usage-rights form keeps SignaturesExist for its unsigned field and clears AppendOnly').toBe(1);
    expect(f.page(0).annots, 'the unsigned signature widget (object 143) left page 0').toContain(143);
    expect(f.page(0).annots.length, 'page 0 lost an annotation; its 13 widgets all stay').toBe(13);
    const re = await reimport(out.formPlain);
    const fields = (re.annotations.pages[0] || []).filter((a) => a.type === 'field' && a.fieldType === 'signature').map((a) => [a.name, a.signed ?? null]);
    await re.close();
    expect(fields, 'the unsigned signature field re-imports as an unsigned signature field').toEqual([['form1[0].Page1[0].signature_BUTTON1[0]', null]]);
  });

  test('A redaction mark over a field of the usage-rights form removes the field and the form\'s XFA packet', () => {
    const f = inspect(out.formMarked);
    expect(f.widgetObjs, 'the field under the mark is still in the exported file').toBe(12);
    expect(f.page(0).annots.length, 'page 0 lists other than its 12 fields outside the mark').toBe(12);
    expect(f.hasXfa, 'a form that lost a field to a redaction mark kept its XFA packet').toBe(false);
    expect(f.hasAcroForm, 'the fields outside the mark lost their form').toBe(true);
    expect(f.sigFlags, 'the unsigned signature field outside the mark no longer sets SignaturesExist').toBe(1);
    expect(inspect(out.formPlain).hasXfa, 'a rebuild that drops no field dropped the XFA packet').toBe(true);
  });
});

describe('Check form fields that leave the exported pages leave the exported PDF.', () => {
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let formDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let reimported;
  let raw = '';

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.displayMode = 'invis';
    scribe.ScribeDoc.defaults.addOverlay = true;
    formDoc = await scribe.openDocument([`${ASSETS_PATH}/high-risk_protection_order_application_for_and_declaration_in_support_of_mandatory_use.pdf`]);
    await formDoc.textReady;
    formDoc.setFormValue('Describe what kind of weapon was used or threatened', 'KEPTVALUE');
    formDoc.setFormValue('Check Box - Did Police Come', 'Yes');
    const yesBox = formDoc.annotations.pages[2].find((a) => a.type === 'field' && a.name === 'Check Box - Did Police Come' && a.onState === 'Yes');
    formDoc.addRedactions([{ page: 2, bbox: { ...yesBox.bbox } }]);
    formDoc.setFormValue('Check Box - Was anyone arrested', 'No');
    formDoc.setFormValue('Check Box - Were there any witnesses', 'Maybe');
    const pdfBuf = /** @type {ArrayBuffer} */ (await formDoc.exportData('pdf', { pageArr: [2] }));
    const bytes = new Uint8Array(pdfBuf);
    for (let i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
    reimported = await scribe.openDocument({ pdfFiles: [pdfBuf] });
  });

  afterAll(async () => {
    await formDoc.close();
    await reimported.close();
  });

  test('A page-subset export of a form holds the fields its page shows and no field of the pages left out', () => {
    expect(reimported.inputData.pageCount, 'the one-page export of the form re-imports with a different page count').toBe(1);
    expect((raw.match(/\/Subtype\s*\/Widget\b/g) || []).length, 'the exported file holds a form field that its page does not show').toBe(23);
    expect(raw.includes('(Court Code)'), 'the name of a field on a page left out reached the exported file').toBe(false);
  });

  test('A field on the exported page keeps the value typed into it', () => {
    const fields = reimported.annotations.pages[0].filter((a) => a.type === 'field');
    expect(fields.length, 'the exported page re-imports with other than its 24 fields less the one under the mark').toBe(23);
    expect(fields.find((a) => a.name === 'Describe what kind of weapon was used or threatened').value, 'a value typed into a field of the exported page was lost').toBe('KEPTVALUE');
  });

  test('A choice under a redaction mark is not reported by the other box of its group', () => {
    const boxes = reimported.annotations.pages[0].filter((a) => a.type === 'field' && a.name === 'Check Box - Did Police Come');
    expect(boxes.map((a) => [a.onState, a.value]), 'the box left outside the mark reports the choice that was under it').toEqual([['No', null]]);
    expect(/\/V\s*\/Yes\b/.test(raw), 'the choice under the mark is still the stored value of its field').toBe(false);
  });

  test('A group of boxes keeps a choice one of them shows and takes no state that none of them offers', () => {
    // No field group in this PDF spans multiple pages, so 'Maybe' stands in for a choice whose box was on an omitted page.
    // Each field entry on an exported page still stores the group's value from the whole document, so it can name a state none of the exported boxes offer.
    const rowsOf = (/** @type {string} */ name) => reimported.annotations.pages[0].filter((a) => a.type === 'field' && a.name === name).map((a) => [a.onState, a.value]);
    expect(rowsOf('Check Box - Was anyone arrested'), 'a choice that a box of the exported page shows was lost').toEqual([['Yes', 'No'], ['No', 'No']]);
    expect(rowsOf('Check Box - Were there any witnesses'), 'a group reports a state that none of its boxes offers').toEqual([['Yes', null], ['No', null]]);
    expect(/\/V\s*\/Maybe\b/.test(raw), 'a state that no box of the group offers is the stored value of its field').toBe(false);
  });
});

describe('Redaction marks are applied destructively on export.', () => {
  // Redaction removes content from every export, so it cannot ride along on another test's round-trip without breaking that test's own assertions.
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let redactDoc;
  /** @type {string} */
  let redactTxt;
  /** @type {string} */
  let redactHtml;
  /** @type {Awaited<ReturnType<import('../../js/containers/scribeDoc.js').ScribeDoc['images']['getRedactionReport']>>} */
  let redactReport;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let redactReimportDoc;
  /** @type {Uint8Array} */
  let redactPdfBytes;

  test('Should import document and export with a redaction mark applied', async () => {
    // Earlier tests in this file flip the shared defaults.
    // Quote-mode marking and the re-import check both read the PDF's native text.
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.displayMode = 'invis';
    redactDoc = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`]);
    const res = redactDoc.addRedactions([{ page: 0, text: 'misrepresentation' }]);
    expect(res.marksAdded, 'quote-mode redaction marks the unique target word').toBe(1);
    const wordMark = res.groups[0].bbox;
    redactDoc.addLinks([{
      page: 0,
      bbox: {
        left: wordMark.left - 200, top: wordMark.top, right: wordMark.right + 400, bottom: wordMark.bottom,
      },
      uri: 'https://example.com/across-the-mark',
    }]);
    // The replacement must end inside the page, because glyphs past the page edge parse as nothing and the replacement would be refused.
    const editLine = redactDoc.getPage(0).lines.find((line) => line.words.map((w) => w.text).join(' ')
      .startsWith('latory enforcement action.'));
    const editBox = { ...editLine.bbox };
    // The replacement keeps the line's word count, because fewer words would leave a hole the re-import splits the line at, which the edit refuses.
    const words = editLine.words.map((w) => w.text);
    words[0] = 'Short'; words[1] = 'REDKEPT'; words[4] = 'REDKEPT'; words[9] = 'REDLEAK';
    await redactDoc.replaceTextLine(editLine, words.join(' '));
    const leakWord = editLine.words[editLine.words.length - 1];
    expect(leakWord.text, 'the replacement must land with its last word running past the original line\'s end').toBe('REDLEAK');
    expect(leakWord.bbox.right > editBox.right, 'the marked word must run past the original line\'s end').toBe(true);
    redactDoc.addRedactions([{
      page: 0,
      bbox: {
        left: leakWord.bbox.left - 4,
        top: editBox.top - 8,
        right: redactDoc.getPage(0).dims.width - 10,
        bottom: editBox.bottom + 8,
      },
    }]);
    const markLine = redactDoc.getPage(0).lines.find((line) => line.words.map((w) => w.text).join(' ')
      === 'cial misrepresentation since the passage of the Sarbanes-Oxley Act of');
    await redactDoc.replaceTextLine(markLine, markLine.words.map((w) => w.text).join(' '), { wordStyles: markLine.words.map(() => ({ color: '#ff0000' })) });
    const deleteLine = redactDoc.getPage(0).lines.find((line) => line.words.map((w) => w.text).join(' ')
      === 'whistleblower awards, raising questions about the usefulness of whistleblow-');
    await redactDoc.deleteTextLines([deleteLine]);
    redactTxt = /** @type {string} */ (await redactDoc.exportData('txt'));
    redactHtml = /** @type {string} */ (await redactDoc.exportData('html'));
    redactReport = await redactDoc.images.getRedactionReport(0);
    const pdfBuf = /** @type {ArrayBuffer} */ (await redactDoc.exportData('pdf', { displayMode: 'invis', addOverlay: true }));
    redactPdfBytes = new Uint8Array(pdfBuf);
    redactReimportDoc = await scribe.openDocument({ pdfFiles: [pdfBuf] });
    expect(redactReimportDoc.inputData.pageCount, 'redacted export re-imports as a 1-page PDF').toBe(1);
  });

  test('the marked word is removed from the txt export and its neighbors survive', () => {
    expect(redactTxt.includes('misrepresentation'), 'redacted word must not reach the txt export').toBe(false);
    expect(redactTxt.includes('cial since the passage of the Sarbanes-Oxley Act of'), 'words around the redacted word must survive').toBe(true);
  });

  test('the text export and the report of each mark lose the same characters as the exported PDF', () => {
    const pdfLines = redactReimportDoc.getPage(0).lines.map((line) => line.words.map((w) => w.text).join(' '));
    expect(pdfLines.includes('2002 (hereafter, SOX) (Karpoff, Lee, and Martin [2008a,b], Karpoff'), 'the exported PDF must keep the line under the marked word whole').toBe(true);
    expect(pdfLines.includes('exploit variation in consequences to SEC and DOJ enforcement with and'), 'the exported PDF must keep the line under the marked box whole').toBe(true);
    expect(redactTxt.includes('the Sarbanes-Oxley Act of 2002 (hereafter, SOX) (Karpoff, Lee, and Martin'), 'the txt export must keep the line under the marked word whole').toBe(true);
    expect(redactTxt.includes('SEC and DOJ enforcement with and without whistleblower'), 'the txt export must keep the line under the marked box whole').toBe(true);
    expect(redactReport.words.map((w) => [w.removedText.join(''), w.removedBy[0]]), 'the report must list every character the PDF export removes, under the mark that takes it')
      .toEqual([['misrepresentation', [0]], ['REDLEAK', [1]]]);
  });

  test('a link over a mark is dropped from the HTML export as it is from the PDF export', () => {
    expect(redactHtml.includes('across-the-mark'), 'a link whose box a mark overlaps reached the HTML export').toBe(false);
    let raw = '';
    for (let i = 0; i < redactPdfBytes.length; i++) raw += String.fromCharCode(redactPdfBytes[i]);
    expect(raw.includes('across-the-mark'), 'a link whose box a mark overlaps reached the PDF export').toBe(false);
  });

  test('the marked word is not extractable from the exported PDF', () => {
    const words = [];
    for (const line of redactReimportDoc.getPage(0).lines) for (const w of line.words) words.push(w.text);
    expect(words.includes('misrepresentation'), 'redacted word must not be extractable from the exported PDF').toBe(false);
    expect(words.includes('passage'), 'neighboring word must survive in the exported PDF').toBe(true);
    expect(words.length, 'exact word count of the redacted page on re-import').toBe(486);
  });

  test('a line deleted and a line recolored beside the marks reach the exported PDF as edited, with the mark applied over the recolored line', () => {
    const lineText = (line) => line.words.map((w) => w.text).join(' ');
    expect(redactTxt.includes('whistleblower awards, raising questions'), 'the deleted line must not reach the txt export').toBe(false);
    const lines = redactReimportDoc.getPage(0).lines.map(lineText);
    expect(lines.includes('whistleblower awards, raising questions about the usefulness of whistleblow-'), 'the deleted line is still in the exported PDF').toBe(false);
    expect(lines[1], 'the line above the deletion was damaged by the export').toBe('the cracks. 1 Further, regulators have historically conferred relatively few');
    expect(lines[2], 'the line below the deletion was damaged by the export').toBe('ers in enforcement efforts. 2 Given that regulators have the power to sub-');
    const before = redactReimportDoc.getPage(0).lines.find((line) => lineText(line) === 'cial');
    const after = redactReimportDoc.getPage(0).lines.find((line) => lineText(line) === 'since the passage of the Sarbanes-Oxley Act of');
    expect(!!before && !!after, 'the recolored line must re-import around the redacted word').toBe(true);
    expect([...before.words, ...after.words].map((w) => w.style.color), 'every word of the recolored line must re-import in the new ink')
      .toEqual(new Array(9).fill('#ff0000'));
  });

  test('changed text under a mark is dropped from the exported PDF, and the rest of the replacement survives', () => {
    const words = [];
    for (const line of redactReimportDoc.getPage(0).lines) for (const w of line.words) words.push(w.text);
    expect(words.includes('REDLEAK'), 'a changed word under a redaction mark reached the exported PDF').toBe(false);
    expect(words.filter((w) => w === 'REDKEPT').length, 'the changed words outside the mark must survive the export').toBe(2);
    expect(words.includes('latory'), 'the replaced line\'s original text survived the export').toBe(false);
    expect(redactTxt.includes('REDLEAK'), 'the marked word must not reach the txt export').toBe(false);
  });

  test('the exported PDF contains no /Redact annotation and no raw copy of the word', () => {
    let raw = '';
    for (let i = 0; i < redactPdfBytes.length; i++) raw += String.fromCharCode(redactPdfBytes[i]);
    expect(/\/Subtype\s*\/Redact\b/.test(raw), 'marks are applied at export, never written as /Redact annots').toBe(false);
    expect(raw.includes('misrepresentation'), 'redacted word must not appear in the raw output bytes').toBe(false);
  });

  test('the live document keeps the word and the editable mark (apply-at-export)', () => {
    const words = [];
    for (const line of redactDoc.getPage(0).lines) for (const w of line.words) words.push(w.text);
    expect(words.includes('misrepresentation'), 'live document must keep the word after export').toBe(true);
    expect(redactDoc.annotations.pages[0].filter((a) => a.type === 'redact').length, 'live document must keep the redaction marks after export').toBe(2);
    redactDoc.removeRedactions();
    expect(redactDoc.annotations.pages[0].filter((a) => a.type === 'redact').length, 'removeRedactions clears the mark').toBe(0);
  });

  test('an export refuses a redaction mark that lies off a page it exports, and still exports the other pages', async () => {
    redactDoc.duplicatePages([0], 1);
    redactDoc.addRedactions([{
      page: 1,
      bbox: {
        left: 4000, top: 5000, right: 4300, bottom: 5060,
      },
    }]);
    const refusal = 'RedactionOffPageError: Redaction marks that lie outside their page cannot be applied (page 2). Move or delete them before exporting.';
    const outcome = (/** @type {Promise<unknown>} */ exported) => exported.then(() => 'exported', (err) => `${err.name}: ${err.message}`);
    expect(await outcome(redactDoc.exportData('pdf', { displayMode: 'invis', addOverlay: true })), 'a PDF export wrote a page whose redaction mark lies off it, without a word about the mark')
      .toBe(refusal);
    expect(await outcome(redactDoc.exportData('txt')), 'a text export wrote a page whose redaction mark lies off it, without a word about the mark').toBe(refusal);
    expect(await outcome(redactDoc.exportData('txt', { pageArr: [0] })), 'an export of the other page alone was refused for a mark on a page it does not export').toBe('exported');
  });
});

describe('Check addHighlights and clearHighlights.', () => {
  test('Should import document for highlight tests', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr_all_orientations.abbyy.xml`]);
    expect(docPages(doc).length).toBe(12);
    expect(doc.getPage(0).lines.length).toBe(8);
  });

  test('addHighlights with startLine/endLine creates one annotation for that line', async () => {
    const result = doc.addHighlights([{ page: 0, startLine: 0, endLine: 0 }]);
    expect(result.highlightsApplied).toBe(1);
    expect(result.totalLinesHighlighted).toBe(1);
    // Line 0 has 11 words: "This is a lot of 12 point text to test the"
    expect(doc.annotations.pages[0].length, 'the 11 words of the line share one annotation').toBe(1);
    expect(/** @type {AnnotationHighlight} */ (doc.annotations.pages[0][0]).quadCorners, 'the annotation holds one quad over the line, as tall as the highlight band')
      .toEqual([[36, 92.96, 580, 92.96, 36, 119.84, 580, 119.84]]);
  });

  test('clearHighlights removes all programmatic highlights', async () => {
    doc.clearHighlights();
    expect(doc.annotations.pages[0].length).toBe(0);
  });

  test('addHighlights with text in quote-only mode highlights matching words', async () => {
    // "ocr code" matches 2 words on line 1
    const result = doc.addHighlights([{ page: 0, text: 'ocr code' }]);
    expect(result.highlightsApplied).toBe(1);
    expect(doc.annotations.pages[0].length, 'the two matched words share one annotation').toBe(1);
    doc.clearHighlights();
  });

  test('addHighlights throws when neither startLine nor text is provided', async () => {
    expect(() => doc.addHighlights([{ page: 0 }])).toThrow(undefined);
  });

  test('addHighlights reports each applied highlight in groups with its union bbox (line mode)', async () => {
    doc.clearHighlights();
    const result = doc.addHighlights([{ page: 0, startLine: 0, endLine: 0 }]);
    expect(result.groups.length).toBe(1);
    expect(result.groups[0].page).toBe(0);
    expect(result.groups[0].groupId).toBe('hl-0');
    expect(result.groups[0].bbox).toEqual({
      left: 36, top: 92.96, right: 580, bottom: 119.84,
    });
    expect(doc.getPage(0).dims.height).toBe(480);
    const fracY = result.groups[0].bbox.top / doc.getPage(0).dims.height;
    expect(fracY).toBeCloseTo(0.1937, 4);
  });

  test('addHighlights groups: quote-only mode reports the bbox of the matched words', async () => {
    doc.clearHighlights();
    const result = doc.addHighlights([{ page: 0, text: 'ocr code' }]);
    expect(result.groups.length).toBe(1);
    expect(result.groups[0].groupId).toBe('hl-0');
    expect(result.groups[0].bbox).toEqual({
      left: 36, top: 126.96, right: 160, bottom: 153.84,
    });
  });

  // Rotated lines store word bboxes in scribe's internal "virtual horizontal" frame (see the page->virtual transform in parsePdfDoc.js).
  // A highlight annotation has no orientation, so its bbox must be the page-space inverse, or the highlight lands on empty space.
  // Pages 3/6/9 carry page 0's line 0 rotated to orientations 3/2/1.
  // Each expected bbox is the page-space inverse of page 0's line-mode group bbox {36, 92, 580, 122}.
  test('addHighlights emits rotated-line highlights in page space, not the virtual-horizontal frame', () => {
    const cases = [
      {
        page: 3,
        orientation: 3,
        expected: {
          left: 92.96, top: 60, right: 119.84, bottom: 604,
        },
      },
      {
        page: 6,
        orientation: 2,
        expected: {
          left: 60, top: 360.16, right: 604, bottom: 387.04,
        },
      },
      {
        page: 9,
        orientation: 1,
        expected: {
          left: 360.16, top: 36, right: 387.04, bottom: 580,
        },
      },
    ];
    for (const c of cases) {
      doc.clearHighlights();
      expect(doc.getPage(c.page).lines[0].orientation, `page ${c.page} orientation`).toBe(c.orientation);
      const result = doc.addHighlights([{ page: c.page, startLine: 0, endLine: 0 }]);
      expect(result.groups.length, `page ${c.page} group count`).toBe(1);
      expect(result.groups[0].bbox, `page ${c.page} bbox`).toEqual(c.expected);
    }
    doc.clearHighlights();
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check intra-word style runs survive a visible-text PDF export -> import round-trip.', () => {
  /** @type {string} */
  let pdfText;
  /** @type {ArrayBuffer} */
  let overlayExport;

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/E.D.Mich._2_12-cv-13821-AC-DRG_1_0.pdf`]);

    // No committed asset has a dash-joined style flip, so one word is rewritten in place to cover that case.
    // The bbox is narrowed to the new text's natural width, since the wider original makes the export letter-space the word enough for the reimporter to split it.
    const craft = doc.getPage(1).lines[18].words[3];
    craft.text = 'alpha—beta';
    craft.style.italic = true;
    craft.styleRuns = [{ i: 6, style: { italic: false } }];
    craft.chars = null;
    craft.bbox = {
      left: 604, top: 2255, right: 839, bottom: 2311,
    };

    doc.addHighlights([{ page: 0, startLine: 0, endLine: 0 }]);
    doc.addTextAnnots([{
      page: 1, x: 300, y: 400, comment: 'Note on the second page.',
    }]);
    // In browser runs, this PDF contains only characters in the initially loaded fonts, so these addFillText calls start downloading the missing fonts.
    // Those downloads are still in flight when doc.undo() runs, and the export below waits for them.
    doc.addFillText(5, {
      x: 300, y: 1600, contents: 'A typed note ±5½ Иван', fontSize: 40,
    });
    doc.addFillText(5, {
      x: 300, y: 2000, contents: 'Отменено', fontSize: 40,
    });
    doc.undo();

    // The overlay export keeps the source /Info, which the visible-text export below does not carry, so the /Info regression test reads this one.
    overlayExport = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { docInfo: { Subject: 'Hex-tail override' } }));

    scribe.ScribeDoc.defaults.displayMode = 'ebook';
    const pdfData = await doc.exportData('pdf');
    scribe.ScribeDoc.defaults.displayMode = 'invis';
    pdfText = new TextDecoder('latin1').decode(pdfData);
    await scribe.terminate();
    doc = await scribe.openDocument({ pdfFiles: [pdfData] });
  });

  test('Non-italic trailing comma of the italic citation survives as a style run', () => {
    const words = doc.getPage(0).lines[30].words;
    expect(words[10].text, 'mixed-style word changed on visible-text PDF round-trip').toBe('Ltd.,');
    expect(words[10].style.italic, 'italic body style lost on visible-text PDF round-trip').toBe(true);
    expect(words[10].styleRuns, 'intra-word style run lost on visible-text PDF round-trip').toEqual([{ i: 4, style: { italic: false } }]);
    expect(words[11].text, 'word after the mixed-style word changed on visible-text PDF round-trip').toBe('Case');
    expect(words[11].styleRuns, 'uniform-style word should carry no style runs after PDF round-trip').toBeUndefined();
  });

  test('Dash-joined style flip stays one word with the non-italic half captured as a style run', () => {
    const words = doc.getPage(1).lines[18].words;
    expect(words[3].text, 'dash-joined mixed-style token split or corrupted on PDF round-trip').toBe('alpha—beta');
    expect(words[3].style.italic, 'italic first half lost on the dash-joined token').toBe(true);
    expect(words[3].styleRuns, 'style flip at the dash not captured on PDF round-trip').toEqual([{ i: 6, style: { italic: false } }]);
  });

  // Regression: the visible-text build wrote the 300-DPI pixel dims as each page's /MediaBox, so a Letter page exported at roughly four times its physical size.
  // The re-import then tripped the 3500 px width cap instead of returning to the source pixel frame.
  test('Visible-text export of a physically-sized PDF writes point-frame pages', () => {
    const mediaBoxes = [...pdfText.matchAll(/\/MediaBox\[([^\]]*)\]/g)].map((m) => m[1]);
    expect(mediaBoxes, 'every exported page carries the physical page size in points as its MediaBox').toEqual(Array(6).fill('0 0 612 792'));
  });

  test('Re-import of the point-frame export parses at the true 300-DPI frame', () => {
    expect(doc.pageMetrics[0].dims, 'the re-import returns to the source pixel frame instead of tripping the width cap').toEqual({ width: 2550, height: 3300 });
  });

  test('A highlight added before the visible-text export returns to its original position on re-import', () => {
    const annots = doc.annotations.pages[0];
    expect(annots.length, 'the highlight survives the visible-text round-trip').toBe(1);
    const { bbox } = annots[0];
    const bboxRounded = {
      left: Math.round(bbox.left), top: Math.round(bbox.top), right: Math.round(bbox.right), bottom: Math.round(bbox.bottom),
    };
    expect(bboxRounded, 'the highlight bbox scales with the page, landing at its 300-DPI position').toEqual({
      left: 852, top: 310, right: 1698, bottom: 352,
    });
  });

  // Regression: both PDF export paths scaled a note's 24 px UI box down to a 5.76 pt icon.
  test('A note added before the exports is written with a 20 pt icon box by both builds and returns to its position on re-import', () => {
    const overlayText = new TextDecoder('latin1').decode(new Uint8Array(overlayExport));
    expect(overlayText.includes('/Subtype /Text /Rect [72 676 92 696]'), 'the overlay export writes the note with a 20 pt icon box').toBe(true);
    expect(pdfText.includes('/Subtype /Text /Rect [72 676 92 696]'), 'the visible-text export writes the note with a 20 pt icon box').toBe(true);
    const note = doc.annotations.pages[1].find((a) => a.type === 'text');
    expect([Math.round(note.bbox.left), Math.round(note.bbox.top)], 'the note returns to the point it was placed at after the visible-text round-trip').toEqual([300, 400]);
  });

  test('Typed text reaches an exported PDF with its signs and Cyrillic letters, and undone text does not', () => {
    const words = doc.getPage(5).lines.flatMap((line) => line.words.map((word) => word.text));
    expect(words.includes('±5½'), 'signs typed onto a page were dropped from the exported PDF').toBe(true);
    expect(words.includes('Иван'), 'a Cyrillic name typed onto a page was dropped from the exported PDF').toBe(true);
    expect(words.includes('Отменено'), 'typed text undone while the fonts for its letters were loading is in the exported PDF').toBe(false);
  });

  // Regression: the dictionary scanner took this /Title's closing '>' and the next '>' for the dictionary's '>>', so the copied /Title lost its '>' and the override was written inside it.
  test('A docInfo override reaches the exported /Info of a source whose last /Info value is a hex string closed directly by >>', () => {
    const info = getMetadata(new Uint8Array(overlayExport)).info;
    expect(info?.Subject, 'the docInfo override is missing from the exported /Info').toBe('Hex-tail override');
    expect(info?.Title, 'the source /Title, the last /Info value, changed on an export with a docInfo override').toBe('Microsoft Word - Complaint.doc');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

// Deleting a line is a destructive edit, so this feature gets its own round-trip instead of riding an existing one.
describe('Check native text line deletion and replacement survive .scribe persistence and apply on PDF export.', () => {
  const lineText = (line) => line.words.map((x) => x.text).join(' ');

  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let restoredDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let reDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let noCharsDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let noCharsReDoc;
  /** @type {ArrayBuffer} */
  let noCharsPdf;
  let strays;
  let parFaults;
  let standardObj;
  let sessionObj;
  /** @type {string} */
  let fillPageEdit;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let annotationsOnlyDoc;

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    const srcDoc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`]);
    // Call addFillText before later steps load page 2's detail, or the unloaded-detail path goes untested.
    srcDoc.addFillText(2, {
      x: 300, y: 300, contents: 'A typed note', fontSize: 40,
    });
    const target = srcDoc.getPage(0).lines.find((line) => lineText(line) === 'Three Iris varieties are used in the Iris flower data set');
    await srcDoc.replaceTextLine(target, 'Several Iris varieties are used in the Iris flower data set');
    await srcDoc.deleteTextLines([srcDoc.getPage(0).lines[21]]);
    const photoA = pageImagePlacements(srcDoc, 1)[0];
    srcDoc.deleteImages([{
      n: 1,
      rect: {
        left: photoA.left, top: photoA.top, right: photoA.right, bottom: photoA.bottom,
      },
    }]);
    const topLine = pagePathPlacements(srcDoc, 0)
      .find((e) => Math.abs(e.left - 150) <= 1 && Math.abs(e.top - 437.5) <= 1);
    srcDoc.deleteGraphics([{
      n: 0,
      rect: {
        left: topLine.left, top: topLine.top, right: topLine.right, bottom: topLine.bottom,
      },
      kind: 'path',
    }]);
    annotationsOnlyDoc = await scribe.openDocument({ pdfFiles: [await srcDoc.exportData('pdf', { annotationsOnly: true })] });
    strays = strayFields(srcDoc);
    parFaults = paragraphFaults(srcDoc);
    srcDoc.assistantChats.chats.push({
      id: 'c-test-1',
      title: 'Highlight the key passages',
      createdAt: '2026-08-19T01:00:00.000Z',
      updatedAt: '2026-08-19T01:05:00.000Z',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Highlight the key passages' }] },
        { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Done — three passages highlighted.' }] },
      ],
      log: [
        { kind: 'user', text: 'Highlight the key passages' },
        { kind: 'prose', md: 'Done — three passages highlighted.' },
        {
          kind: 'run',
          toolId: 'redact-terms',
          title: 'Redact terms',
          params: 'iris · whole words · all pages',
          time: '2026-08-19T01:04:00.000Z',
          state: 'done',
          rows: [{ kind: 'ok', text: '12 marks staged across 3 pages' }],
          relayed: false,
        },
      ],
    });
    srcDoc.truth.pages[1] = {
      page: {
        status: 'built', attributes: ['wholesale-disagreement'], process: 1, run: '2026-10-23T12-00-00-000Z-resolve',
      },
      words: { [srcDoc.getPage(1).lines[0].words[0].id]: { settledBy: 'control', kind: 'letters or digits', flags: ['lookalike'] } },
      unresolved: { [srcDoc.getPage(1).lines[1].words[0].id]: { reason: 'unclear', verdicts: ['run-a/batch-01/4'] } },
    };
    standardObj = JSON.parse(/** @type {string} */ (await srcDoc.exportData('scribe', { compressScribe: false })));
    sessionObj = JSON.parse(/** @type {string} */ (await srcDoc.exportData('scribe', { compressScribe: false, scribeSession: true })));
    const scribeData = await srcDoc.exportData('scribe', { scribeSession: true });
    // The library writes its sidecars without char boxes, so words restored from them carry no `chars`.
    const lineA = srcDoc.getPage(0).lines.find((line) => lineText(line).includes('junos'));
    await srcDoc.deleteTextLines([lineA]);
    srcDoc.removeLinks();
    const olderProject = JSON.parse(/** @type {string} */ (await srcDoc.exportData('scribe', { compressScribe: false, scribeSession: true, includeCharBoxesScribe: false })));
    delete olderProject.outline;
    delete olderProject.pageRotations;
    delete olderProject.pageDims;
    delete olderProject.inputData.liftedAnnotationTypes;
    for (const page of olderProject.ocr) {
      delete page.tableBoxes;
      delete page.graphicLines;
    }
    const noCharsScribeData = new TextEncoder().encode(JSON.stringify(olderProject)).buffer;
    const fillPageLine = srcDoc.getPage(2).lines.find((line) => lineText(line) === 'aril. [12]');
    fillPageEdit = await srcDoc.replaceTextLine(fillPageLine, 'aril. [12] X').then((res) => (res && !('refused' in res) ? 'applied' : JSON.stringify(res)), (err) => err.message);
    await srcDoc.close();
    restoredDoc = await scribe.openDocument({ scribeFiles: [scribeData] });
    const pdfData = await restoredDoc.exportData('pdf');
    // The edited export converts the source text to paths and carries the text as an invisible OCR layer, so re-importing it requires trusting that layer as main text.
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
    reDoc = await scribe.openDocument({ pdfFiles: [pdfData] });
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
    // The library opens a PDF beside its sidecar, so this leg models that pairing rather than the sidecar-only restore above.
    noCharsDoc = await scribe.openDocument({ pdfFiles: [`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`], scribeFiles: [noCharsScribeData] });
    const lineB = noCharsDoc.getPage(0).lines.find((line) => lineText(line).includes('horticulture'));
    await noCharsDoc.deleteTextLines([lineB]);
    // The sidecar restore skips the PDF parse, so this deletion can only work off placements restored from the session block.
    noCharsDoc.deleteGraphics([{
      n: 1,
      rect: {
        left: 1609.4, top: 2268.7, right: 2390.6, bottom: 2856.2,
      },
      kind: 'image',
    }]);
    noCharsPdf = /** @type {ArrayBuffer} */ (await noCharsDoc.exportData('pdf'));
    noCharsReDoc = await scribe.openDocument({ pdfFiles: [noCharsPdf] });
  });

  test('An annotationsOnly export saves the edits made to the document, typed text included', () => {
    const lines = [0, 1, 2].map((n) => annotationsOnlyDoc.getPage(n).lines.map(lineText));
    expect(lines[2].includes('A typed note'), 'typed Fill & Sign text is missing from the PDF').toBe(true);
    expect(lines[0].includes('Several Iris varieties are used in the Iris flower data set'), 'a replaced line kept its old text').toBe(true);
    expect(pageImagePlacements(annotationsOnlyDoc, 1).length, 'a deleted picture is still on page 1').toBe(1);
  });

  test('Edited pages leave no undeclared fields on OCR words or chars', () => {
    expect(strays.word, 'edit-time data was written onto OcrWord, so it serializes into every .scribe export').toEqual([]);
    expect(strays.char, 'edit-time data was written onto OcrChar, so it serializes into every .scribe export').toEqual([]);
    expect(parFaults, 'a text edit left a paragraph listing a line the page no longer has').toEqual(NO_PARAGRAPH_FAULTS);
  });

  test('Standard .scribe carries no app session data while the session save carries it all', () => {
    expect(Object.keys(standardObj).sort(), 'the standard .scribe export grew an undocumented top-level field')
      .toEqual(['annotations', 'fontState', 'inputData', 'layoutDataTables', 'layoutRegions', 'ocr', 'outline', 'pageDims', 'pageRotations']);
    expect(sessionObj.session?.v, 'the session block is missing from a session save').toBe(1);
    expect(sessionObj.session?.pageSourceIndices, 'page source indices are missing from the session block').toEqual([null, null, null]);
    expect(sessionObj.session?.contentEdits?.[0]?.length, 'edit records are missing from the session block').toBe(3);
    expect(sessionObj.session?.contentEdits?.[0]?.[2]?.type, 'the path-delete record is missing from the session block').toBe('deletePath');
    expect(sessionObj.session?.contentEdits?.[1]?.length, 'the image-delete record is missing from the session block').toBe(1);
    expect(sessionObj.session?.nativeText?.length, 'per-page native-text metadata is missing from the session block').toBe(3);
    expect(Object.keys(sessionObj.session?.nativeText?.[0] || {}).length, 'native-text entries were lost from the edited page\'s session block').toBe(228);
  });

  test('A page that fill text was placed on keeps its native text', () => {
    expect(Object.keys(sessionObj.session?.nativeText?.[2] || {}).length, 'the page\'s native-text entries were lost from the session block once fill text was placed on it').toBe(452);
    expect(fillPageEdit, 'a line the PDF itself draws could not be replaced on a page that fill text was placed on').toBe('applied');
  });

  test('Ground-truth process records survive the .scribe session round-trip and stay out of the standard file', () => {
    expect(JSON.stringify(standardObj).includes('wholesale-disagreement'), 'a ground-truth process record leaked into the standard .scribe export').toBe(false);
    expect(sessionObj.session?.truth?.length, 'the per-page truth records are missing from the session block').toBe(3);
    expect(sessionObj.session?.truth?.[0], 'a page that is no truth carries a record').toBe(null);
    expect(sessionObj.session?.truth?.[1]?.page?.attributes, 'the page attributes were lost from the session block').toEqual(['wholesale-disagreement']);
    expect(restoredDoc.truth.pages[1], 'the truth record changed on .scribe restore').toEqual(sessionObj.session.truth[1]);
    expect(restoredDoc.truth.pages[0], 'a page that is no truth gained a record on restore').toBe(null);
    const [settledId] = Object.keys(restoredDoc.truth.pages[1].words);
    expect(restoredDoc.getPage(1).lines[0].words[0].id, 'the restored record no longer keys the word it describes').toBe(settledId);
  });

  test('Assistant chat history survives the .scribe session round-trip', () => {
    expect(sessionObj.session?.assistantChats?.length, 'the chat store is missing from the session block').toBe(1);
    const chats = restoredDoc.assistantChats.chats;
    expect(chats.length, 'the chat record was lost on .scribe restore').toBe(1);
    expect(chats[0].title, 'the chat title changed on restore').toBe('Highlight the key passages');
    expect(chats[0].log.length, 'the chat log lost entries on restore').toBe(3);
    expect(chats[0].log[2].kind, 'the tool-run entry changed kind on restore').toBe('run');
    expect(chats[0].log[2].rows[0].text, 'the run outcome text changed on restore').toBe('12 marks staged across 3 pages');
    expect(chats[0].messages.length, 'the provider thread was lost on restore').toBe(2);
    expect(chats[0].messages[1].content[0].text, 'the reply text changed on restore').toBe('Done — three passages highlighted.');
  });

  test('Deleted line, replaced line, and their edit records survive the .scribe round-trip', () => {
    const page = restoredDoc.getPage(0);
    expect(page.lines.length, 'the deleted line returned to the restored model').toBe(43);
    expect(page.lines.some((line) => lineText(line).includes('As well as being the scientific name')),
      'the deleted line\'s text reappeared in the restored model').toBe(false);
    expect(lineText(page.lines[20]), 'the line above the deletion changed on .scribe restore')
      .toBe('Iris is a flowering plant genus of 310 accepted species [1] with');
    expect(lineText(page.lines[21]), 'the line below the deletion changed on .scribe restore')
      .toBe('widely used as a common name for all Iris species, as well as');
    expect(lineText(page.lines[30]), 'the replaced line\'s corrected text was lost on .scribe restore')
      .toBe('Several Iris varieties are used in the Iris flower data set');
    expect(restoredDoc.contentEdits.pages[0].length, 'a pending edit record was lost on .scribe restore').toBe(3);
    expect(restoredDoc.contentEdits.pages[0][0].type, 'the restored replacement record changed type').toBe('patchText');
    expect(restoredDoc.contentEdits.pages[0][0].edits.length, 'the restored replacement record lost operator rewrites, so part of the replaced line would revert on export')
      .toBe(11);
    expect(restoredDoc.contentEdits.pages[0][1].type, 'the restored deletion record changed type').toBe('patchText');
    expect(restoredDoc.contentEdits.pages[0][1].stream, 'the restored deletion record lost the stream it patches').toEqual({ kind: 'page' });
    expect(restoredDoc.contentEdits.pages[0][1].edits.length, 'the restored deletion record lost operator rewrites, so part of the line would survive the export').toBe(14);
    expect(restoredDoc.contentEdits.pages[0][2].type, 'the restored path-delete record changed type').toBe('deletePath');
    expect(restoredDoc.contentEdits.pages[0][2].sites.length, 'the restored path-delete record lost its placement site').toBe(1);
    expect(restoredDoc.contentEdits.pages[0][2].sites[0].paint, 'the restored path-delete record lost its paint-kind identity, so its rect would strike coincident paths of any paint kind').toBe('f');
    expect(restoredDoc.contentEdits.pages[0][2].sites[0].commands, 'the restored path-delete record lost its command-count identity, so its rect would strike different shapes sharing its hull').toBe(5);
    expect(restoredDoc.contentEdits.pages[1].length, 'the pending image-delete record was lost on .scribe restore').toBe(1);
    expect(restoredDoc.contentEdits.pages[1][0].type, 'the restored image-delete record changed type').toBe('deleteImage');
    expect(restoredDoc.contentEdits.pages[1][0].sites.length, 'the restored image-delete record lost its placement site').toBe(1);
    expect(restoredDoc.contentEdits.pages[1][0].sites[0].objNum, 'the restored image-delete record lost its site identity, so its rect would strike overlapping images geometrically').toBe(69);
  });

  test('Deleted line is gone from the exported PDF while its neighbors survive intact', () => {
    expect(docPages(reDoc).length, 'page count changed on export with a pending deletion').toBe(3);
    const page = reDoc.getPage(0);
    expect(page.lines.length, 'the deleted line still exports to the PDF').toBe(43);
    expect(page.lines.some((line) => lineText(line).includes('As well as being the scientific name')),
      'the deleted line\'s text is still in the exported PDF').toBe(false);
    expect(lineText(page.lines[20]), 'the line above the deletion was damaged by the export')
      .toBe('Iris is a flowering plant genus of 310 accepted species [1] with');
    expect(lineText(page.lines[21]), 'the line below the deletion was damaged by the export')
      .toBe('widely used as a common name for all Iris species, as well as');
    expect(lineText(reDoc.getPage(1).lines[0]), 'an untouched page was damaged by the export')
      .toBe('Hermodactyloides');
  });

  test('Deleted lines leave no residual space glyphs at their positions in the exported PDF', async () => {
    // Struck words leave the line's inter-word space glyphs behind, and other PDF viewers select and extract them.
    // Scribe's own parser never turns a space glyph into a word, so this must assert on the exported page stream rather than on a re-import.
    const bytes = new Uint8Array(noCharsPdf);
    const objCache = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
    const stream = getPageContentStream(getPageObjects(objCache)[0].objText, objCache) || '';
    const tmAt = (/** @type {number} */ x0, /** @type {number} */ x1, /** @type {number} */ y0, /** @type {number} */ y1) => [...stream.matchAll(/(-?[\d.]+)\s+(-?[\d.]+)\s+Tm/g)]
      .filter((m) => Number(m[1]) >= x0 && Number(m[1]) <= x1 && Number(m[2]) >= y0 && Number(m[2]) <= y1).length;
    expect(tmAt(5, 50, 224, 230), 'the stream scan no longer sees the kept neighbor line\'s text object').toBe(1);
    expect(tmAt(5, 370, 160, 166), 'the line deleted before the session save left text objects (residual space glyphs) at its position').toBe(0);
    expect(tmAt(5, 440, 245, 251), 'the line deleted before the chars-less save left text objects (residual space glyphs) at its position').toBe(0);
    expect(tmAt(5, 320, 267, 273), 'the line deleted after the chars-less restore left text objects (residual space glyphs) at its position').toBe(0);
  });

  test('Replaced line exports its corrected text in place with intact neighbors', () => {
    const page = reDoc.getPage(0);
    expect(lineText(page.lines[30]), 'the replacement text does not extract in place from the exported PDF')
      .toBe('Several Iris varieties are used in the Iris flower data set');
    expect(page.lines.some((line) => lineText(line).includes('Three Iris')),
      'the replaced word\'s original text is still in the exported PDF').toBe(false);
    expect(lineText(page.lines[29]), 'the line above the replacement was damaged by the export')
      .toBe('dichotoma) are currently included in Iris.');
    expect(lineText(page.lines[31]), 'the line below the replacement was damaged by the export')
      .toBe('outlined by Ronald Fisher in his 1936 paper The use of');
  });

  test('A line deleted after a chars-less .scribe restore is struck from the exported PDF', () => {
    const recB = noCharsDoc.contentEdits.pages[0][noCharsDoc.contentEdits.pages[0].length - 1];
    expect(recB.type, 'a chars-less word must still be found in the page stream by the pen origins its restored entry carries').toBe('patchText');
    expect(recB.edits.length, 'the deletion must rewrite both operators that draw the line').toBe(2);
    const page = noCharsReDoc.getPage(0);
    expect(page.lines.some((line) => lineText(line).includes('popular garden flower')),
      'the line deleted after a chars-less .scribe restore is still in the exported PDF').toBe(false);
    const neighbor = page.lines.find((line) => lineText(line).startsWith('name for some species'));
    expect(neighbor && lineText(neighbor), 'a neighbor of the chars-less deletions was damaged by the export')
      .toBe('name for some species is flags, while the plants of the');
  });

  test('Graphics placements survive the .scribe session round-trip beside the PDF', () => {
    expect(pageImagePlacements(noCharsDoc, 0).length, 'image placements were lost restoring the sidecar alongside the PDF').toBe(3);
    expect(pagePathPlacements(noCharsDoc, 0).length, 'path placements were lost restoring the sidecar alongside the PDF').toBe(60);
    expect(pageImagePlacements(noCharsDoc, 1).length, 'second-page image placements were lost on the sidecar restore').toBe(2);
    expect(pageImagePlacements(noCharsDoc, 1)[1].sites[0].objNum,
      'a placement lost its site identity on the sidecar restore, so deletion would strike overlapping images geometrically').toBe(70);
  });

  test('An image deleted through restored placements is struck from the exported PDF', () => {
    const recs = noCharsDoc.contentEdits.pages[1];
    expect(recs.length, 'the graphics deletion on the restored document failed to record').toBe(2);
    expect(recs[1].type, 'the graphics deletion on the restored document recorded the wrong edit type').toBe('deleteImage');
    expect(recs[1].sites[0].objNum, 'the deletion record lost the placement\'s site identity').toBe(70);
    // Both of the page's images carry pending deletes (one from the saved session, one made after the restore).
    expect(pageImagePlacements(noCharsReDoc, 1).length, 'an image deleted on the restored document still draws in the exported PDF').toBe(0);
  });

  test('A deletion saved into a chars-less sidecar strikes its line on export after the restore', () => {
    // Line A's deletion record follows the replacement, deletion, and path-delete records saved before it.
    const recA = noCharsDoc.contentEdits.pages[0][3];
    expect(recA.type, 'the saved deletion record was lost from the restored session').toBe('patchText');
    expect(recA.edits.length, 'the saved deletion record lost operator rewrites on the sidecar restore').toBe(12);
    const page = noCharsReDoc.getPage(0);
    expect(page.lines.some((line) => lineText(line).includes('known as junos')),
      'the saved deletion\'s line is still in the exported PDF').toBe(false);
  });

  test('A v0.13.0 project beside its PDF gets the web links it never held, and keeps them through a PDF export and a save', async () => {
    const webLinks = (/** @type {typeof noCharsDoc} */ shown) => shown.annotations.pages.map((rows) => rows.filter((a) => a.type === 'link' && a.uri).length);
    expect(webLinks(noCharsDoc), 'the web links a v0.13.0 project never held were not read from its PDF').toEqual([43, 25, 29]);
    expect(webLinks(noCharsReDoc), 'a PDF export lost or doubled the web links of a PDF opened with a v0.13.0 project').toEqual([43, 25, 29]);
    const savedAgain = JSON.parse(/** @type {string} */ (await noCharsDoc.exportData('scribe', { compressScribe: false })));
    expect(savedAgain.inputData.liftedAnnotationTypes?.includes('link'), 'a v0.13.0 project saved again does not say that it now holds the PDF\'s links, so a reopen beside the PDF doubles them')
      .toBe(true);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

// This needs its own round-trip because no other committed fixture has overlapping text layers.
// The asset stacks three complete web-article PDFs: pages 0-2 hold the menu and banner overlaps, pages 3-7 the faux-bold ghost copies, and pages 8-14 the white halo copies.
// The halo fonts on pages 8-14 have an em box far larger than the deletion band, which is the geometry a size-capped strike wrongly spares.
describe('Check deleting one of two visually-overlapping text layers removes only that layer on PDF export.', () => {
  const lineText = (line) => line.words.map((x) => x.text).join(' ');

  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let reDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let editDoc;
  /** @type {Array<[number, number]>} */
  let applBoxes;

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    editDoc = await scribe.openDocument([`${ASSETS_PATH}/online-articles-text-overlap.pdf`]);
    // The page draws this word's glyphs again as halo copies at offset pens, and the copy drawn last does not reach furthest right.
    applBoxes = editDoc.getPage(8).lines.flatMap((l) => l.words).filter((w) => w.text === 'Appl').map((w) => [w.bbox.left, w.bbox.right]);
    const find = (n, prefix) => {
      const line = editDoc.getPage(n).lines.find((l) => lineText(l).startsWith(prefix));
      if (!line) throw new Error(`fixture line not found on page ${n}: ${prefix}`);
      return line;
    };
    // A plain line with no overlapping layer.
    await editDoc.deleteTextLines([find(1, 'Bais Naftoli honored Baca')]);
    // The banner overprints two body lines in its own font, and the nav menu overprints one of those lines in a different font.
    await editDoc.deleteTextLines([find(1, 'SUPPORT THE JEWISH JOURNAL')]);
    await editDoc.deleteTextLines([find(1, 'HOME NEWS OPINION HOLLYWOOD CULTURE BLOG')]);
    // Both target lines have a coincident faux-bold second draw the deletion must fold.
    await editDoc.deleteTextLines([find(6, 'SFGate Screen Name:')]);
    await editDoc.deleteTextLines([find(6, 'Sign On to post your comment.')]);
    // The sentence carries six white halo copies of its bold phrase, all of which must fold.
    await editDoc.deleteTextLines([find(8, 'Justice made public this month')]);
    // The page-3 masthead is the one placement that genuinely overlaps others, so deleting it exercises the site-identity gate rather than plain geometry.
    const masthead = pageImagePlacements(editDoc, 3)
      .find((e) => Math.round(e.left) === 167 && Math.round(e.top) === 192);
    editDoc.deleteImages([{
      n: 3,
      rect: {
        left: masthead.left, top: masthead.top, right: masthead.right, bottom: masthead.bottom,
      },
    }]);
    // The page-3 header line sits flush against fills sharing its edges, so deleting it exercises per-site extent agreement on paths.
    const headerLine = pagePathPlacements(editDoc, 3)
      .find((e) => Math.abs(e.left - 75) <= 1 && Math.abs(e.top - 482.7) <= 1);
    editDoc.deleteGraphics([{
      n: 3,
      rect: {
        left: headerLine.left, top: headerLine.top, right: headerLine.right, bottom: headerLine.bottom,
      },
      kind: 'path',
    }]);
    // Neither line's font has an X, and both fall back to the same built-in face under their own ascent and descent.
    await editDoc.replaceTextLine(find(0, 'Twitter'), 'TwitterX');
    await editDoc.replaceTextLine(find(0, 'Jewish community.'), 'Jewish communityX.');
    const pdfData = await editDoc.exportData('pdf');
    reDoc = await scribe.openDocument({ pdfFiles: [pdfData] });
  });

  afterAll(async () => {
    await reDoc.close();
    await editDoc.close();
  });

  test('Pages whose only sizeable image sits wholly above the page are not autoDeep OCR candidates', () => {
    const selected = selectOcrPages(editDoc.inputData.pageStats, editDoc.inputData.pdfType, 'autoDeep');
    expect(selected.map((v, i) => (v ? i : -1)).filter((i) => i >= 0), 'an image placed entirely off the page selected its page for autoDeep OCR').toEqual([3, 11, 12, 13]);
  });

  test('A word drawn as overlapping glyph copies has a box that spans every copy', () => {
    expect(applBoxes, 'the box of a word drawn as overlapping glyph copies ends short of its widest copy').toEqual([[1449, 1531]]);
  });

  test('The HTML article keeps bold around a link whose neighbors are bold', async () => {
    const article = /** @type {string} */ (await editDoc.exportData('html', { reflow: true, pageArr: [3] }));
    expect(article, 'a bold link between bold words loses its bold wrapper')
      .toContain('<a href="http://www.sfgate.com/sports/"><b>SPORTS</b></a> <a href="http://www.sfgate.com/entertainment/"><b>ENTERTAINMENT</b></a>');
  });

  test('A plain non-overlapping line deletes cleanly with intact neighbors', () => {
    const lines = reDoc.getPage(1).lines.map(lineText);
    expect(lines.some((t) => t.includes('Bais Naftoli honored Baca')), 'the deleted plain line is still in the exported PDF').toBe(false);
    expect(lines.some((t) => t === '50 years of service to the county community and for his longstanding friendship to'),
      'a neighbor of the deleted plain line was damaged').toBe(true);
  });

  test('Body text survives deleting the different-font menu printed across it', () => {
    const lines = reDoc.getPage(1).lines.map(lineText);
    expect(lines.some((t) => t.includes('HOME NEWS OPINION HOLLYWOOD CULTURE BLOG')), 'the deleted menu line is still in the exported PDF').toBe(false);
    expect(lines.some((t) => t === 'what fate may await him. The 74-year-old member of the Catholic community said'),
      'the body line under the deleted menu was co-deleted').toBe(true);
  });

  test('Body text survives deleting a same-font banner printed over it', () => {
    const lines = reDoc.getPage(1).lines.map(lineText);
    expect(lines.some((t) => t.includes('SUPPORT THE JEWISH JOURNAL')), 'the deleted banner line is still in the exported PDF').toBe(false);
    expect(lines.some((t) => t === 'Actress Zooey Deschanel converts to Judaism'),
      'the headline under the deleted same-font banner was co-deleted').toBe(true);
    expect(lines.some((t) => t === 'what fate may await him. The 74-year-old member of the Catholic community said'),
      'the body line under the deleted same-font banner was co-deleted').toBe(true);
  });

  test('Faux-bold ghost copies fold with the deleted text and merged real text survives', () => {
    const lines = reDoc.getPage(6).lines.map(lineText);
    expect(lines.some((t) => t.includes('SFGate Screen Name:')), 'the deleted line is still in the exported PDF').toBe(false);
    expect(lines.some((t) => t.includes('SF ate Sc een Name:')), 'the faux-bold ghost copy was stranded by the deletion').toBe(false);
    expect(lines.some((t) => t.includes('Sign On to post')), 'the deleted comment-prompt line is still in the exported PDF').toBe(false);
    expect(lines.some((t) => t.includes('yo omm t')), 'the merged ghost copy was stranded by the deletion').toBe(false);
    expect(lines.some((t) => t.includes('Not Registered?')), 'real text sharing a line with a ghost copy was co-deleted').toBe(true);
  });

  test('Deleted image is gone from the exported PDF while the two images it overlapped survive', () => {
    const p3 = pageImagePlacements(reDoc, 3);
    expect(p3.length, 'the image-delete page has the wrong placement count in the exported PDF').toBe(17);
    expect(p3.some((e) => Math.abs(e.left - 166.7) <= 2 && Math.abs(e.top - 191.7) <= 2
      && Math.abs(e.right - 2408.3) <= 2 && Math.abs(e.bottom - 466.7) <= 2),
    'the deleted image still draws in the exported PDF').toBe(false);
    const overlapped = [[2345.8, 2375], [2375, 2404.2]].map(([left, right]) => p3.find((e) => Math.abs(e.left - left) <= 2
      && Math.abs(e.right - right) <= 2 && Math.abs(e.top - 433.3) <= 2 && Math.abs(e.bottom - 608.3) <= 2));
    expect(overlapped.filter(Boolean).length, 'an image the deleted one overlapped was co-deleted, so the strike used geometry instead of site identity').toBe(2);
    expect(lineText(reDoc.getPage(3).lines[0]), 'the image-delete page\'s text was damaged by the export').toBe('2/25/08 1:46 PM');
  });

  test('Deleted path is gone from the exported PDF while fills sharing its edges survive', () => {
    const p3 = pagePathPlacements(reDoc, 3);
    expect(p3.length, 'the path-delete page has the wrong path placement count in the exported PDF').toBe(100);
    expect(p3.some((e) => Math.abs(e.left - 75) <= 2 && Math.abs(e.top - 482.7) <= 2
      && Math.abs(e.right - 2475) <= 2 && Math.abs(e.bottom - 485.8) <= 2),
    'the deleted header line still draws in the exported PDF').toBe(false);
    expect(p3.some((e) => Math.abs(e.left - 75) <= 2 && Math.abs(e.top - 485.8) <= 2
      && Math.abs(e.right - 2475) <= 2 && Math.abs(e.bottom - 611.9) <= 2),
    'a fill sharing the deleted line\'s bottom edge was co-deleted, so the strike over-matched on geometry').toBe(true);
  });

  test('Two page fonts drawing with the same substitute face share one embedded copy of its program in the exported PDF', () => {
    const lines = reDoc.getPage(0).lines.map(lineText);
    expect(lines.includes('TwitterX'), 'the replacement in the first font must re-import from the exported PDF').toBe(true);
    expect(lines.includes('Jewish communityX.'), 'the replacement in the second font must re-import from the exported PDF').toBe(true);
    const faces = /** @type {NonNullable<ReturnType<typeof reDoc.getResourceInventory>>} */ (reDoc.getResourceInventory()).fonts.filter((f) => f.baseName === 'NimbusSans-Regular');
    expect(faces.map((f) => [f.embedded, f.fontObjNums.length]), 'the exported PDF must embed the substitute face\'s program once, shared by both fonts that draw with it')
      .toEqual([[true, 2]]);
  });

  test('White text-shadow halo copies fold with the deleted sentence', () => {
    const lines = reDoc.getPage(8).lines.map(lineText);
    expect(lines.some((t) => t.includes('Justice made public')), 'the deleted sentence is still in the exported PDF').toBe(false);
    expect(lines.some((t) => t.includes('antit ust lawsuit') || t.includes('antitrust lawsu it')),
      'a hidden white halo copy of the deleted sentence was stranded').toBe(false);
    expect(lines.some((t) => t.includes('against the company; the government redacted how')),
      'the line after the deleted sentence was co-deleted').toBe(true);
  });

  test('The edited document and its re-imported export read as the same text', async () => {
    const diff = await editDoc.diffText(reDoc);
    // Deleting the sentence with white halo copies also drops the "t" of "it" from the export, a defect in deleting overlapping text layers.
    expect(diff.changes.map((c) => `${c.kind}: ${c.a.text} -> ${c.b.text}`), 'a PDF export re-imported must diff to no changes against its source beyond the known glyph loss').toEqual(['replaced: it -> i']);
    expect([diff.changes[0].a.pageN, diff.changes[0].b.pageN], 'the known glyph loss is on page 9').toEqual([8, 8]);
    expect(diff.pages.length, 'every page of the source pairs with a page of the re-import').toBe(docPages(editDoc).length);
    expect(diff.lines.length, 'every text line of the source pairs with its line in the re-import, the glyph-loss line on its other words').toBe(675);
    expect(diff.lines[0], 'the first pair is the first text line of page 1 in both documents').toEqual({ a: { pageN: 0, wordId: 'word_1_1_1' }, b: { pageN: 0, wordId: 'word_1_1_1' } });
    const self = await reDoc.diffText(reDoc);
    expect([self.changes.length, self.pages.length], 'a document against itself has no changes and pairs every page').toEqual([0, docPages(reDoc).length]);
    expect(self.lines.length, 'a document against itself pairs every text line').toBe(675);
  });

  test('A line replaced after the round trip is one replaced change with the old and new wording', async () => {
    const line = reDoc.getPage(1).lines.find((l) => lineText(l) === '50 years of service to the county community and for his longstanding friendship to');
    await reDoc.replaceTextLine(line, '50 years of service to the county community and for his lasting friendship to');
    const diff = await editDoc.diffText(reDoc);
    expect(diff.changes.map((c) => `${c.kind}: ${c.a.text} -> ${c.b.text}`), 'one replaced word is one replaced change').toEqual(['replaced: longstanding -> lasting', 'replaced: it -> i']);
    expect([diff.changes[0].a.pageN, diff.changes[0].b.pageN], 'the change sits on page 2 of both documents').toEqual([1, 1]);
    expect(diff.changes[0].a.wordIds.length, 'the older side names the one word it covers').toBe(1);
    expect(diff.lines.length, 'the replaced line still pairs on its unchanged words').toBe(675);
  });

  test('A line deleted after the round trip is one removed change', async () => {
    const line = reDoc.getPage(2).lines[0];
    const text = lineText(line);
    await reDoc.deleteTextLines([line]);
    const diff = await editDoc.diffText(reDoc);
    expect(diff.changes.map((c) => `${c.kind}: ${c.a.text} -> ${c.b.text}`), 'the earlier replacement and the deleted line').toEqual(['replaced: longstanding -> lasting', `removed: ${text} -> `, 'replaced: it -> i']);
    expect(text, 'the deleted line is the first line of page 3').toBe('controversy, and you can’t just assume that everyone who uses force is doing it for');
    expect(diff.changes[1].b.anchorId, 'the removed line\'s newer side anchors on the word that follows it').toBe(reDoc.getPage(2).lines[0].words[0].id);
    expect([diff.lines.length, diff.lines.some((l) => l.a.wordId === diff.changes[1].a.wordIds[0])], 'the deleted line drops out of the pairs').toEqual([674, false]);
  });
});

// The replacement pipeline must carry the source's faux-bold stroke state, or every edited word visibly thins in the raster and the exported file.
// The fixture's DFKaiShu does not self-report bold, so the re-imported bold flag regresses too when the stroke is dropped.
// This needs its own round-trip: no other committed round-trip imports stroked text, and the edit is destructive.
describe('Check faux-bold (stroked) native text keeps its weight through edit and PDF export.', () => {
  const lineText = (line) => line.words.map((x) => x.text).join(' ');

  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let editDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let editReDoc;
  /** @type {string} */
  let exportRaw;
  /** @type {string} */
  let rebuiltRaw;
  /** @type {number} */
  let inkOriginal;
  /** @type {number} */
  let inkRedrawn;
  /** @type {number} */
  let inkPlainTwin;
  /** @type {number} */
  let inkBoldToggled;
  /** @type {number} */
  let inkAppended;

  /**
   * Dark pixels inside a page-px bbox of a rendered page data URL, composited on white.
   * @param {string} dataUrl
   * @param {bbox} box
   * @param {{width: number, height: number}} dims
   */
  const inkInBox = async (png, box, dims) => {
    const img = await ca.createImageBitmapFromData(png);
    const sx = img.width / dims.width;
    const sy = img.height / dims.height;
    const x = Math.floor(box.left * sx) - 2;
    const y = Math.floor(box.top * sy) - 2;
    const w = Math.ceil((box.right - box.left) * sx) + 4;
    const h = Math.ceil((box.bottom - box.top) * sy) + 4;
    const canvas = ca.makeCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, x, y, w, h, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    let ink = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 128) ink += 1;
    }
    return ink;
  };

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    // Uncompressed streams let the splice assertions read the replacement's drawing state directly.
    scribe.ScribeDoc.defaults.humanReadablePDF = true;
    editDoc = await scribe.openDocument([`${ASSETS_PATH}/chi_eng_mixed_sample.pdf`]);
    const page = editDoc.getPage(0);
    const line = page.lines[2];
    // 隔 already appears stroked at word 13 of the same line, so the redrawn glyph's weight can be compared against an untouched copy in the same render.
    await editDoc.replaceTextLine(line, line.words.map((w, i) => (i === 18 ? '隔' : w.text)).join(' '));
    // A second edit of the same line folds the first record, so word 18 now redraws from its post-edit entry rather than the source stream.
    await editDoc.replaceTextLine(line, line.words.map((w, i) => (i === 21 ? '利' : w.text)).join(' '));
    const boldLine = page.lines[18];
    await editDoc.replaceTextLine(boldLine, lineText(boldLine), { wordStyles: boldLine.words.map((w, i) => (i === 4 ? { bold: true } : null)) });
    const italicLine = page.lines[17];
    await editDoc.replaceTextLine(italicLine, lineText(italicLine), { wordStyles: italicLine.words.map((w, i) => (i === 4 ? { italic: true } : null)) });
    // A word appended past the line's last word erases nothing, so its record carries no rects.
    const appendLine = page.lines[4];
    await editDoc.replaceTextLine(appendLine, `${lineText(appendLine)} APPENDSENT`);
    if (isNode) {
      const img = await editDoc.images.getNative(0);
      inkOriginal = await inkInBox(img.bytes, line.words[13].bbox, page.dims);
      inkRedrawn = await inkInBox(img.bytes, line.words[18].bbox, page.dims);
      inkPlainTwin = await inkInBox(img.bytes, italicLine.words[0].bbox, page.dims);
      inkBoldToggled = await inkInBox(img.bytes, boldLine.words[4].bbox, page.dims);
      inkAppended = await inkInBox(img.bytes, appendLine.words[appendLine.words.length - 1].bbox, page.dims);
    }
    editDoc.addFillText(0, {
      x: 200, y: 3420, contents: 'EDGEMARK', fontSize: 40,
    });
    editDoc.addFillText(0, {
      x: 2200, y: 3420, contents: 'EDGEMARK', fontSize: 40,
    });
    const pdfData = /** @type {ArrayBuffer} */ (await editDoc.exportData('pdf'));
    exportRaw = new TextDecoder('latin1').decode(new Uint8Array(pdfData));
    editReDoc = await scribe.openDocument({ pdfFiles: [pdfData] });
    rebuiltRaw = new TextDecoder('latin1').decode(new Uint8Array(/** @type {ArrayBuffer} */ (await editDoc.exportData('pdf', { addOverlay: false }))));
  });

  test('Typed items placed 2000 px apart on a page of a fractional pixel width come back 2000 px apart', () => {
    const pens = editReDoc.getPage(0).lines.flatMap((line) => line.words).filter((word) => word.text === 'EDGEMARK')
      .map((word) => editReDoc.nativeText.pages[0][word.id].penX[0]);
    expect(pens.length, 'the two typed items did not both reach the exported PDF as text').toBe(2);
    expect(Math.round(Math.abs(pens[1] - pens[0]) * 10) / 10, 'two typed items 2000 px apart on a page 2480.5 px wide did not come back 2000 px apart').toBe(2000);
  });

  test('A PDF rebuilt from page images keeps the source page\'s size in points', () => {
    expect(/\/MediaBox\s*\[([^\]]+)\]/.exec(rebuiltRaw)?.[1].trim().split(/\s+/).map(Number), 'a page of 595.32 x 841.92 pt rebuilt from its image changed size').toEqual([0, 0, 595.32, 841.92]);
  });

  test('Replaced word extracts in place from the exported PDF with its faux-bold neighbors intact', () => {
    expect(lineText(editReDoc.getPage(0).lines[2]), 'the replacement text does not extract in place from the exported PDF')
      .toBe('嚴 重 特 殊 傳 染 性 肺 炎 指 定 處 所 隔 離 通 知 書 隔 提 審 利 利 告 知');
  });

  test('Replaced word re-imports as bold like the stroked text it replaced', () => {
    const words = editReDoc.getPage(0).lines[2].words;
    expect(words[18].style.bold, 'the folded first edit lost the faux-bold (render mode 2) weight on export').toBe(true);
    expect(words[21].style.bold, 'the second edit lost the faux-bold (render mode 2) weight on export').toBe(true);
    expect(words[13].style.bold, 'an untouched faux-bold word lost its weight on export').toBe(true);
  });

  test('Redrawn glyph keeps the original faux-bold ink weight in the rendered raster', () => {
    if (!isNode) return;
    // An exact pixel count would pin the renderer's antialiasing, not the invariant; the band asserts equal weight within AA noise.
    // Fill-only drawing of this glyph measures ~0.59 of the stroked original's ink.
    const ratio = inkRedrawn / inkOriginal;
    expect(ratio, 'the redrawn glyph renders lighter than the untouched copy of the same stroked glyph').toBeGreaterThan(0.9);
    expect(ratio, 'the redrawn glyph renders heavier than the untouched copy of the same stroked glyph').toBeLessThan(1.15);
  });

  test('Replacements in the page\'s font patch the operators that drew the words, and the second replacement of a line folds the first', () => {
    expect(editDoc.contentEdits.pages[0].map((r) => r.type), 'the replacements, the toggles and the substitute-face append must all be content-stream patches')
      .toEqual(['patchText', 'patchText', 'patchText', 'patchText']);
    expect(editDoc.contentEdits.pages[0].slice(0, 3).map((r) => r.fonts), 'a replacement the page font draws in full names no substitute face').toEqual([undefined, undefined, undefined]);
    expect(editDoc.contentEdits.pages[0][0].edits.length, 'both replacements of the line rewrite its one show operator').toBe(1);
  });

  test('Bold toggle on a plain word re-imports as bold and draws heavier than its plain twin', () => {
    const line = editReDoc.getPage(0).lines[18];
    expect(lineText(line), 'the bold-toggled line must keep its text in place')
      .toBe('public, please comply with the following regulations regarding designated residence isolation (home');
    expect(line.words[4].style.bold, 'a bold toggle on plain native text must survive export and re-import').toBe(true);
    expect(line.words[3].style.bold, 'a neighbor of the bold-toggled word must stay plain').toBe(false);
    if (!isNode) return;
    // The toggled "the" is compared against the untouched "the" one line up at the same size; a plain redraw would measure ~1.0.
    const ratio = inkBoldToggled / inkPlainTwin;
    expect(ratio, 'the bold-toggled word must draw heavier than its plain twin').toBeGreaterThan(1.15);
    expect(ratio, 'the bold-toggled word must stay in faux-bold range, not double weight').toBeLessThan(1.9);
  });

  test('Word appended past the end of a line survives export and draws in the raster', () => {
    expect(lineText(editReDoc.getPage(0).lines[4]), 'a pure-append replacement must extract in place from the exported PDF')
      .toBe('and Right to Petition for Habeas Corpus Relief APPENDSENT');
    if (!isNode) return;
    // The appended word draws about 7550 ink px, and a dropped one draws near zero.
    // An exact count would pin the renderer's antialiasing.
    expect(inkAppended, 'a pure-append replacement must draw in the rendered raster').toBeGreaterThan(3800);
  });

  test('Italic toggle on a plain word re-imports as italic with the synthesized shear', async () => {
    const line = editReDoc.getPage(0).lines[17];
    expect(lineText(line), 'the italic-toggled line must keep its text in place')
      .toBe('the spread of the disease and protect the health and safety of your friends, family members and the');
    expect(line.words[4].style.italic, 'an italic toggle on plain native text must survive export and re-import').toBe(true);
    expect(line.words[3].style.italic, 'a neighbor of the italic-toggled word must stay upright').toBe(false);
    const nt = editReDoc.nativeText.pages[0];
    const state = await editReDoc.images.getLineState(0, line.words.map((w) => ({
      id: w.id, text: w.text, penX: nt[w.id].penX, baselineY: nt[w.id].baselineY,
    })));
    expect(state?.words[4]?.glyphs[0].skew, 'the synthesized shear ratio must round-trip through the exported text matrix').toBe(0.25);
  });

  test('A bold toggle retypes the word in the page\'s own bold font, and an italic toggle with no italic font on the page leaves every box where the page drew it', () => {
    const boldWords = editDoc.getPage(0).lines[18].words;
    const nt = editDoc.nativeText.pages[0];
    expect(boldWords.slice(3, 6).map((w) => nt[w.id].fontObjNum), 'the bold toggle must draw the word in the page\'s Times New Roman Bold, object 135, and leave its neighbors in object 132')
      .toEqual([132, 135, 132]);
    expect(boldWords[4].bbox, 'the word in the page\'s bold font must take that font\'s width').toEqual({
      left: 813, top: 1484, right: 879, bottom: 1539,
    });
    expect(boldWords[4].chars.map((c) => [c.bbox.left, c.bbox.right, c.bbox.top, c.bbox.bottom]), 'the glyph boxes must span the bold font\'s widths')
      .toEqual([[813, 829, 1484, 1539], [829, 857, 1484, 1539], [857, 879, 1484, 1539]]);
    expect(boldWords[5].bbox, 'the word after the bold-toggled word must move by the width the bold font adds').toEqual({
      left: 892, top: 1484, right: 1087, bottom: 1539,
    });
    const italicWords = editDoc.getPage(0).lines[17].words;
    expect(italicWords[4].bbox, 'an italic toggle must not move or resize the word box').toEqual({
      left: 614, top: 1400, right: 759, bottom: 1456,
    });
    expect(italicWords[5].bbox, 'the word after an italic toggle must stay where the page drew it').toEqual({
      left: 774, top: 1400, right: 846, bottom: 1456,
    });
  });

  // Every native word carries the font box its PDF font declares, and consumers read a word's height and side bearings by that convention.
  // A word redrawn with a glyph-extent box shrinks the line box and misreports itself to every consumer, and a substitute face must not change the box either.
  test('Changed, appended and substitute-drawn words carry the font box the parser gives their neighbors', () => {
    const line = editDoc.getPage(0).lines[2];
    expect(line.words[18].bbox, 'a changed word must keep the font box of its line').toEqual({
      left: 1634, top: 270, right: 1701, bottom: 336,
    });
    expect(line.words[18].chars.map((c) => [c.bbox.left, c.bbox.right, c.bbox.top, c.bbox.bottom]), 'a changed glyph box must span the font box')
      .toEqual([[1634, 1701, 270, 336]]);
    expect(line.words[18].visualCoords, 'a changed word must keep its line\'s box convention').toBe(false);
    expect(line.words[21].bbox, 'a second replacement of the same line must keep the font box').toEqual({
      left: 1834, top: 270, right: 1901, bottom: 336,
    });
    expect(line.bbox, 'a replacement must not change the line box').toEqual({
      left: 433, top: 270, right: 2101, bottom: 336,
    });
    expect(line.baseline, 'a replacement must not move the line baseline').toEqual([0, -13]);
    const appendLine = editDoc.getPage(0).lines[4];
    const appended = appendLine.words[appendLine.words.length - 1];
    expect(appended.visualCoords, 'an appended word must carry its line\'s box convention').toBe(false);
    // The page kerns the last pair of the word before the append, so the appended word starts after that word's true end pen, not after its substitute-face width.
    expect(appended.bbox, 'an appended word drawn with a substitute face must get the PDF font\'s box').toEqual({
      left: 1955, top: 518, right: 2398, bottom: 591,
    });
    expect(appended.chars.map((c) => [c.bbox.left, c.bbox.right, c.bbox.top, c.bbox.bottom]), 'appended glyph boxes must span the declared widths at the drawn pens')
      .toEqual([[1955, 2003, 518, 591], [2003, 2043, 518, 591], [2043, 2084, 518, 591], [2084, 2128, 518, 591], [2128, 2176, 518, 591],
        [2176, 2224, 518, 591], [2224, 2261, 518, 591], [2261, 2306, 518, 591], [2306, 2354, 518, 591], [2354, 2398, 518, 591]]);
    expect(appendLine.words[appendLine.words.length - 2].bbox, 'the unchanged word redrawn with a substitute face must keep its font box').toEqual({
      left: 1767, top: 518, right: 1933, bottom: 591,
    });
    expect(appendLine.bbox, 'an append must extend the line box without changing its height').toEqual({
      left: 599, top: 518, right: 2398, bottom: 591,
    });
  });

  test('A bold toggle draws the word\'s codes in the page\'s own bold font, and an italic toggle sets the synthesized shear around the word\'s own codes in the page stream', () => {
    const flat = exportRaw.replace(/\s+/g, ' ');
    expect(flat.includes('] TJ /F4 12 Tf [<746865>] TJ /F3 12 Tf ['),
      'the bold toggle must switch to the page\'s bold font for the word\'s codes and restore the page\'s font after them').toBe(true);
    expect(flat.includes('1 0 0.25 1 147.432 495.19 Tm [<0047004c005600480044> 5 <0056> -10 <0048>] TJ 1 0 0 1 62.424 495.19 Tm [-9977 -5 <0003>'),
      'the italic toggle must shear the text matrix at the word\'s pen, draw its own codes, and carry the pen back to where the word ended').toBe(true);
  });

  afterAll(async () => {
    scribe.ScribeDoc.defaults.humanReadablePDF = false;
    await scribe.terminate();
  });
});

// A font with no program still declared the widths the page was laid out with.
// A replacement drawn with a substitute face must advance by those widths, not the substitute's own, or it sits off the rhythm of the text around it.
describe('Check a changed word in a non-embedded font takes the declared widths rather than the substitute face\'s.', () => {
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let subDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let subReDoc;

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    subDoc = await scribe.openDocument([`${ASSETS_PATH}/intel-history-1996-annual-report.pdf`]);
    const line = subDoc.getPage(0).lines[0];
    await subDoc.replaceTextLine(line, line.words.map((w, i) => (i === 1 ? 'Status' : w.text)).join(' '));
    const subPdf = /** @type {ArrayBuffer} */ (await subDoc.exportData('pdf'));
    subReDoc = await scribe.openDocument({ pdfFiles: [subPdf] });
  });

  test('Changed glyphs advance by the declared widths and keep the line\'s spacing', () => {
    const line = subDoc.getPage(0, { detail: true }).lines[0];
    expect(line.words.map((w) => w.text), 'the replaced line must keep its words').toEqual(['United', 'Status', 'and', 'Canada']);
    expect(line.words[1].bbox, 'the changed word box must end at its last declared width').toEqual({
      left: 193, top: 252, right: 275, bottom: 268,
    });
    expect(line.words[1].chars.map((c) => [c.bbox.left, c.bbox.right, c.bbox.top, c.bbox.bottom]), 'each changed glyph box must span its declared width from its pen')
      .toEqual([[193, 210, 252, 268], [210, 220, 252, 268], [220, 235, 252, 268], [236, 245, 252, 268], [245, 260, 252, 268], [260, 275, 252, 268]]);
    expect(subDoc.nativeText.pages[0][line.words[1].id].penX, 'the changed glyphs must sit at the page font\'s declared advances with the line\'s character spacing')
      .toEqual([192.553, 210.053, 220.04, 235.914, 245.071, 260.273]);
    expect(line.words[2].bbox, 'the word after the changed one must stay where the page drew it').toEqual({
      left: 281, top: 252, right: 327, bottom: 268,
    });
    expect(line.words[3].bbox, 'the last word must stay where the page drew it').toEqual({
      left: 336, top: 252, right: 430, bottom: 268,
    });
    expect(line.bbox, 'the line box must be unchanged by an equal-width replacement').toEqual({
      left: 106, top: 252, right: 430, bottom: 268,
    });
  });

  test('The replaced line re-imports from the export as the same four words with the editor\'s boxes and pens', () => {
    const line = subReDoc.getPage(0, { detail: true }).lines[0];
    expect(line.words.map((w) => w.text), 'the changed word must re-import as one word').toEqual(['United', 'Status', 'and', 'Canada']);
    expect(line.words.map((w) => w.bbox), 'the re-imported words must sit where the editor left them').toEqual([
      {
        left: 106, top: 252, right: 185, bottom: 268,
      },
      {
        left: 193, top: 252, right: 275, bottom: 268,
      },
      {
        left: 281, top: 252, right: 327, bottom: 268,
      },
      {
        left: 336, top: 252, right: 430, bottom: 268,
      },
    ]);
    expect(line.words[1].chars.map((c) => [c.bbox.left, c.bbox.right, c.bbox.top, c.bbox.bottom]), 'the re-imported glyph boxes must match the editor\'s')
      .toEqual([[193, 210, 252, 268], [210, 220, 252, 268], [220, 235, 252, 268], [236, 245, 252, 268], [245, 260, 252, 268], [260, 275, 252, 268]]);
    expect(subReDoc.nativeText.pages[0][line.words[1].id].penX, 'the re-imported pens must be the pens the replacement wrote')
      .toEqual([192.553, 210.053, 220.04, 235.914, 245.071, 260.273]);
  });

  afterAll(async () => {
    await subReDoc.close();
    await scribe.terminate();
  });
});

describe('Check replacements on the rotated superscript page and the transcript page re-import whole.', () => {
  const lineText = (line) => line.words.map((x) => x.text).join(' ');
  const rotateLongest = (line) => {
    let wi = 0;
    for (let i = 1; i < line.words.length; i++) if (line.words[i].text.length > line.words[wi].text.length) wi = i;
    return line.words.map((x, i) => (i === wi ? x.text.slice(1) + x.text[0] : x.text)).join(' ');
  };

  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let rotDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let rotReDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let flaDoc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let flaReDoc;

  beforeAll(async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    rotDoc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples_rotated.pdf`]);
    for (const li of [17, 34]) {
      const line = rotDoc.getPage(0).lines[li];
      await rotDoc.replaceTextLine(line, rotateLongest(line));
    }
    const rotPdf = /** @type {ArrayBuffer} */ (await rotDoc.exportData('pdf'));
    rotReDoc = await scribe.openDocument({ pdfFiles: [rotPdf] });
    flaDoc = await scribe.openDocument([`${ASSETS_PATH}/M.D.Fla._8_25-cv-03557-MSS-AEP_1_4_p5-8.pdf`]);
    const flaLine = /** @type {OcrLine} */ (flaDoc.getPage(0).lines.find((line) => lineText(line) === 'A It was damage to the roof caused by different'));
    await flaDoc.replaceTextLine(flaLine, rotateLongest(flaLine));
    const flaPdf = /** @type {ArrayBuffer} */ (await flaDoc.exportData('pdf'));
    flaReDoc = await scribe.openDocument({ pdfFiles: [flaPdf] });
  });

  test('The rotated page\'s replaced lines re-import with their first letters', () => {
    expect(rotDoc.contentEdits.pages[0].map((r) => r.type), 'both replacements must patch the page stream').toEqual(['patchText', 'patchText']);
    expect(lineText(rotReDoc.getPage(0).lines[17]), 'line 17 lost text on export after a replacement')
      .toBe('ributest 8.1% to the rise in the skill premium, and accounts for 54.8% of the increase');
    expect(lineText(rotReDoc.getPage(0).lines[34]), 'line 34 lost text on export after a replacement')
      .toBe('American Meeting in June 2021, scheduled to be held at the niversitéU du Québec à Montréal and delivered');
  });

  test('The transcript page\'s replaced row re-imports on its own, apart from its margin line number and the row printed beside it', () => {
    expect(flaDoc.contentEdits.pages[0].map((r) => r.type), 'the replacement must patch the page stream').toEqual(['patchText']);
    const reLines = flaReDoc.getPage(0).lines.map(lineText);
    expect(reLines.filter((t) => t.includes('ifferentd')), 'the replaced row must re-import as a line of its own').toEqual(['A It was damage to the roof caused by ifferentd']);
    expect(reLines.filter((t) => t === '15').length, 'the margin line numbers must stay lines of their own').toBe(2);
    expect(reLines.includes('15 A No. I just was saying that that\'s one of the'), 'the right-hand row printed beside the replaced one must stay its own line').toBe(true);
    expect(reLines.length, 'the page must re-import with the same line count').toBe(169);
  });

  afterAll(async () => {
    await rotDoc.close();
    await rotReDoc.close();
    await flaDoc.close();
    await flaReDoc.close();
    await scribe.terminate();
  });
});

describe('Check page-subset export of an image-input document keeps each page\'s own image.', () => {
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let doc;
  /** @type {string} */
  let pdfText;

  beforeAll(async () => {
    // Image inputs sort by filename, so the pages are ascenders (648x382), bill (957x307), simple (320x180).
    doc = await scribe.openDocument([
      `${ASSETS_PATH}/ascenders_descenders_test.png`,
      `${ASSETS_PATH}/bill.png`,
      `${ASSETS_PATH}/simple.jpg`,
    ]);
    const pdfData = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { minPage: 1 }));
    pdfText = new TextDecoder('latin1').decode(new Uint8Array(pdfData));
  });

  // Regression: writePdf indexed page images by document page index rather than export position.
  // A multi-page export not starting at page 0 then drew the wrong image on every page.
  test('Each page of a minPage export carries its own source image', () => {
    const imageDims = {};
    for (const m of pdfText.matchAll(/(\d+) 0 obj\s*<<\s*\/Type\s*\/XObject\s*\/Subtype\s*\/Image\s*\/Width\s+(\d+)\s*\/Height\s+(\d+)/g)) {
      imageDims[m[1]] = `${m[2]}x${m[3]}`;
    }
    const resourceImage = {};
    for (const m of pdfText.matchAll(/(\d+) 0 obj\s*<<\s*\/XObject\s*<<\s*\/Im0 (\d+) 0 R/g)) {
      resourceImage[m[1]] = m[2];
    }
    const pages = [];
    for (const m of pdfText.matchAll(/<<\/Type\/Page\/MediaBox\[0 0 (\d+) (\d+)\][^>]*?\/Resources (\d+) 0 R/g)) {
      pages.push(`${m[1]}x${m[2]}:${imageDims[resourceImage[m[3]]]}`);
    }
    // Image-input pages size the MediaBox from the image, so each page's embedded image dims must equal its MediaBox.
    expect(pages, 'a minPage: 1 export of a 3-page image document must contain exactly the last 2 pages, each embedding its own page\'s image').toEqual([
      '957x307:957x307',
      '320x180:320x180',
    ]);
  });

  test('Sub-page image regions crop from the page raster and embed at their rectangles', async () => {
    const raster = await doc.images.getNative(1);
    const regionPage = doc.layoutRegions.pages[1];
    const region1 = new scribe.layout.LayoutImageRegion(regionPage, {
      left: 100, top: 50, right: 400, bottom: 250,
    });
    const region2 = new scribe.layout.LayoutImageRegion(regionPage, {
      left: 500, top: 60, right: 650, bottom: 160,
    });

    const crop1 = await resolveRegionImage(region1, raster, doc.pageMetrics[1].dims);
    expect(crop1.format, 'a region crop encodes as JPEG').toBe('jpeg');
    expect(imageUtils.getDims(crop1), 'the crop has exactly the region rectangle dimensions').toEqual({ width: 300, height: 200 });
    expect(crop1.n, 'the crop carries its source page number').toBe(1);
    const crop2 = await resolveRegionImage(region2, raster, doc.pageMetrics[1].dims);

    const regionPageImages = [];
    regionPageImages[1] = [{ image: crop1, bbox: region1.coords }, { image: crop2, bbox: region2.coords }];
    const regionPdf = await writePdf({
      pageMetricsArr: doc.pageMetrics, ocrArr: [], pageArr: [1], textMode: 'ebook', docFonts: doc.fonts, pageImages: regionPageImages, humanReadable: true,
    });
    const regionPdfText = new TextDecoder('latin1').decode(regionPdf);

    expect([...regionPdfText.matchAll(/\/MediaBox\[([^\]]*)\]/g)].map((m) => m[1]), 'the export contains exactly the requested page at its own size').toEqual(['0 0 957 307']);

    const imageDims = {};
    for (const m of regionPdfText.matchAll(/(\d+) 0 obj\s*<<\s*\/Type\s*\/XObject\s*\/Subtype\s*\/Image\s*\/Width\s+(\d+)\s*\/Height\s+(\d+)/g)) {
      imageDims[m[1]] = `${m[2]}x${m[3]}`;
    }
    const resourceEntries = [...regionPdfText.matchAll(/\/(Im\d) (\d+) 0 R/g)].map((m) => `${m[1]}=${imageDims[m[2]]}`);
    expect(resourceEntries, 'both region crops embed as XObjects named by their page position').toEqual(['Im0=300x200', 'Im1=150x100']);

    const draws = [...regionPdfText.matchAll(/q\n([\d. -]+) cm\n\/(Im\d) Do\nQ/g)].map((m) => `${m[2]}@${m[1]}`);
    expect(draws, 'each region draws at its own rectangle in bottom-up page space').toEqual(['Im0@300 0 0 200 100 57', 'Im1@150 0 0 100 500 147']);
  });

  afterAll(async () => {
    if (doc) await doc.clear();
  });
});

// The overlay export wrapped the invisible text layer in a scale-only cm while keeping the page's /Rotate, so the layer sat 90 degrees out of alignment and body text selected bottom-to-top.
// Page 1 of the fixture is the reported shape: upright body text on a /Rotate 90 page, plus a genuinely sideways margin line.
describe('Check that EXIF-oriented JPEG pages export upright at their displayed size.', () => {
  const CORNER_COLORS = ['red', 'green', 'blue', 'yellow'];
  const NAMED_COLORS = {
    red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0], white: [255, 255, 255],
  };
  const PAGES = [
    { orientation: 2 }, { orientation: 3 }, { orientation: 4 }, { orientation: 5 }, { orientation: 6 }, { orientation: 7 }, { orientation: 8 },
    { orientation: 6, fill: 2 },
    { orientation: 8, afterSof: true },
  ];
  /** @type {Array<Uint8Array>} */
  const fixtures = [];
  /** @type {Array<dims>} */
  let importedDims = [];
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let outDoc;

  /**
   * Create a white `w` by `h` canvas with a distinct colored block in each corner.
   * @param {number} w
   * @param {number} h
   */
  const paintCorners = async (w, h) => {
    const canvas = await ca.createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    const blocks = [['#ff0000', 0, 0], ['#00ff00', (w * 3) / 4, 0], ['#0000ff', 0, (h * 2) / 3], ['#ffff00', (w * 3) / 4, (h * 2) / 3]];
    for (const [color, x, y] of blocks) {
      ctx.fillStyle = /** @type {string} */ (color);
      ctx.fillRect(/** @type {number} */ (x), /** @type {number} */ (y), w / 4, h / 3);
    }
    return canvas;
  };

  /**
   * Return the nearest named color for each corner of the `w` by `h` region at `x0`, `y0` in `bytes`.
   * @param {Uint8Array} bytes
   * @param {number} x0
   * @param {number} y0
   * @param {number} w
   * @param {number} h
   */
  const cornerNames = async (bytes, x0, y0, w, h) => {
    const bitmap = await ca.createImageBitmapFromData(bytes);
    const canvas = ca.makeCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const centers = [[x0 + w / 8, y0 + h / 6], [x0 + (w * 7) / 8, y0 + h / 6], [x0 + w / 8, y0 + (h * 5) / 6], [x0 + (w * 7) / 8, y0 + (h * 5) / 6]];
    const names = centers.map(([x, y]) => {
      const [r, g, b] = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
      const dist = (/** @type {Array<number>} */ c) => (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;
      return Object.keys(NAMED_COLORS).sort((p, q) => dist(NAMED_COLORS[p]) - dist(NAMED_COLORS[q]))[0];
    });
    ca.closeDrawable(bitmap);
    ca.closeDrawable(canvas);
    return names;
  };

  beforeAll(async () => {
    const picture = await paintCorners(96, 72);
    for (const page of PAGES) fixtures.push(await orientedJpeg(picture, page.orientation, page));
    ca.closeDrawable(picture);

    const imageDoc = await scribe.openDocument({ imageFiles: fixtures.map((jpeg) => jpeg.buffer) });
    importedDims = imageDoc.pageMetrics.map((pm) => ({ ...pm.dims }));
    const freshPdf = /** @type {ArrayBuffer} */ (await imageDoc.exportData('pdf'));
    await imageDoc.close();

    // Placed images are written by the overlay writer alone, so the placed JPEG goes onto the re-imported PDF and through a second export.
    const pdfDoc = await scribe.openDocument({ pdfFiles: [freshPdf] });
    const small = await paintCorners(48, 36);
    const placed = await orientedJpeg(small, 6);
    ca.closeDrawable(small);
    pdfDoc.addScribeFillSignImage(0, {
      bbox: {
        left: 100, top: 75, right: 300, bottom: 225,
      },
      imageData: `data:image/jpeg;base64,${btoa(Array.from(placed, (byte) => String.fromCharCode(byte)).join(''))}`,
    });
    const overlayPdf = /** @type {ArrayBuffer} */ (await pdfDoc.exportData('pdf'));
    await pdfDoc.close();
    outDoc = await scribe.openDocument({ pdfFiles: [overlayPdf] });
  });

  test('Each fixture decodes upright, so the checks below read the frame every decoder shows', async () => {
    for (const [i, jpeg] of fixtures.entries()) {
      expect(await cornerNames(jpeg, 0, 0, 96, 72), `fixture ${i} (orientation ${PAGES[i].orientation}) does not decode upright`).toEqual(CORNER_COLORS);
    }
  });

  test('An oriented JPEG page takes its displayed size', () => {
    expect(importedDims, 'the page size follows the stored frame instead of the displayed frame').toEqual(PAGES.map(() => ({ width: 96, height: 72 })));
  });

  test('Every exported page is the displayed size and renders upright', async () => {
    expect(outDoc.pageCount, 'the round trip changed the page count').toBe(PAGES.length);
    for (const [i, page] of PAGES.entries()) {
      const label = `page ${i} (orientation ${page.orientation}${page.fill ? ', fill bytes before APP1' : ''}${page.afterSof ? ', APP1 after SOF' : ''})`;
      expect(outDoc.pageMetrics[i].dims, `${label} is not 96 by 72 points`).toEqual({ width: 400, height: 300 });
      const render = await outDoc.renderPageImage(i, { dpi: 72 });
      expect(render.ok, `${label} did not render`).toBe(true);
      expect(await cornerNames(/** @type {Uint8Array} */ (render.bytes), 0, 0, 96, 72), `${label} does not render upright`).toEqual(CORNER_COLORS);
    }
  });

  test('A placed JPEG with an orientation draws upright inside its box', async () => {
    const render = await outDoc.renderPageImage(0, { dpi: 72 });
    expect(await cornerNames(/** @type {Uint8Array} */ (render.bytes), 24, 18, 48, 36), 'the placed JPEG does not draw upright').toEqual(CORNER_COLORS);
  });

  afterAll(async () => {
    if (outDoc) await outDoc.close();
  });
});

describe('Check invisible text layer orientation on source pages with /Rotate.', () => {
  const lineText = (line) => line.words.map((x) => x.text).join(' ');

  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let doc;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let reDoc;
  /** @type {ArrayBuffer} */
  let exportedBytes;

  beforeAll(async () => {
    doc = await scribe.openDocument([
      `${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.pdf`,
      `${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.abbyy.xml`,
    ]);
    doc.addTextAnnots([{
      page: 1, x: 900, y: 600, comment: 'Note on the rotated page.',
    }]);
    doc.addHighlights([{
      page: 1, text: 'on the Status', markup: 'underline', color: '#e53935',
    }, {
      page: 1, startLine: 99, color: '#4dd0e1',
    }]);
    const out = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', {
      displayMode: 'invis', addOverlay: true, minPage: 1, maxPage: 1,
    }));
    exportedBytes = out;
    // The export carries its text as an invisible OCR layer, so re-importing it requires trusting that layer as main text.
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
    reDoc = await scribe.openDocument({ pdfFiles: [out] });
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
    await reDoc.textReady;
  });

  test('Document metadata survives a page-subset rebuild', () => {
    const meta = getMetadata(new Uint8Array(exportedBytes));
    expect(meta.info?.Producer, 'source /Info Producer lost on a page-subset rebuild').toBe('Adobe PDF Library 17.0');
    expect(meta.info?.Creator, 'source /Info Creator lost on a page-subset rebuild').toBe('Adobe InDesign 19.4 (Macintosh)');

    expect(meta.docId, 'source /ID first element must be carried unchanged through a rebuild').toBe('<425F4742D93EEB4A910796B59A49E64B>');
    const idPair = trailerIdPair(exportedBytes);
    expect(idPair !== null, 'a rebuild export must write a file identifier').toBe(true);
    expect(idPair[1] === idPair[0], 'the changing /ID element must differ from the permanent one after an edit').toBe(false);
  });

  test('A PDF source exported without the overlay writes point-frame pages that re-import at the source pixel frame', async () => {
    const out = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { displayMode: 'invis', addOverlay: false, pageArr: [0, 1] }));
    const txt = new TextDecoder('latin1').decode(new Uint8Array(out));
    expect([...txt.matchAll(/\/MediaBox\[([^\]]*)\]/g)].map((m) => m[1]), 'a fresh PDF built from page renders carries each page\'s physical size in points, in display orientation')
      .toEqual(['0 0 612 792', '0 0 792 612']);

    scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
    const noOverlayDoc = await scribe.openDocument({ pdfFiles: [out] });
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
    await noOverlayDoc.textReady;
    expect(noOverlayDoc.pageMetrics.map((pm) => pm.dims), 'the re-import returns to the source pixel frame instead of tripping the width cap')
      .toEqual([{ width: 2550, height: 3300 }, { width: 3300, height: 2550 }]);
    expect(docPages(noOverlayDoc).map((page) => page.lines.reduce((n, line) => n + line.words.length, 0)),
      'the invisible text layer of a fresh PDF carries every word of both pages').toEqual([211, 208]);
    expect([21, 27].map((i) => lineText(noOverlayDoc.getPage(0).lines[i])), 'a doubled letter in sideways text is lost on re-import')
      .toEqual(['Controller', 'Tax Collector']);
    const mayor = noOverlayDoc.getPage(1).lines.filter((line) => lineText(line) === 'Mayor');
    expect(mayor.length, 'the body line "Mayor" survives the point-frame round-trip as one line').toBe(1);
    expect(mayor[0].words[0].style.size, 'text in a PDF written without its source pages changes size').toBe(53);
    expect(mayor[0].bbox, 'the text layer is scaled with the page, so the word returns to its source position').toEqual({
      left: 1501, top: 336, right: 1639, bottom: 409,
    });
    const freshNote = noOverlayDoc.annotations.pages[1].find((a) => a.type === 'text');
    expect([Math.round(freshNote.bbox.left), Math.round(freshNote.bbox.top)], 'a note on the rotated page returns to the point it was placed at through a fresh build')
      .toEqual([900, 600]);
    await noOverlayDoc.clear();
  });

  // Page 5 is exported because the font comparison at import has already cached the images of pages 0 to 4.
  // `autoRotate` is off because page 5 is skewed, and rotating it shifts the sampled background pixel close to page content.
  test('A color export without the overlay keeps a page\'s color after a black-and-white export of that page', async () => {
    await doc.exportData('pdf', {
      displayMode: 'invis', addOverlay: false, autoRotate: false, colorMode: 'binary', pageArr: [5],
    });
    const out = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', {
      displayMode: 'invis', addOverlay: false, autoRotate: false, pageArr: [5],
    }));
    const { dataUrl } = await renderPdfPage(new Uint8Array(out), 0);
    const img = await ca.createImageBitmapFromData(dataUrlToPngBytes(dataUrl));
    const ctx = ca.makeCanvas(1, 1).getContext('2d');
    ctx.drawImage(img, 1166, 2890, 1, 1, 0, 0, 1, 1);
    expect([...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)], 'a page exported in color after a black-and-white export of it lost its background color')
      .toEqual([255, 246, 210]);
  });

  test('An export without the overlay deskews a skewed page once and keeps a redaction mark, a highlight and a rectangle on their words, in color and in black and white', async () => {
    const marked = doc.addRedactions([{ page: 5, text: 'PublicWorks' }]);
    expect(marked.marksAdded, 'the redaction target on page 5 is one word').toBe(1);
    const mark = marked.groups[0].bbox;
    const { angle, dims } = doc.pageMetrics[5];
    const rowsBefore = doc.annotations.pages[5].length;
    doc.addHighlights([{ page: 5, startLine: 0, color: '#ffe93b' }]);
    doc.addShapes([{
      page: 5, type: 'square', bbox: { ...doc.getPage(5).lines[0].words[0].bbox }, borderColor: '#0000ff', borderWidth: 6,
    }]);
    /** @type {Array<Array<string>>} */
    const markGeometry = [];
    for (const colorMode of ['color', 'binary']) {
      const out = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', {
        displayMode: 'invis', addOverlay: false, colorMode, pageArr: [5],
      }));
      markGeometry.push([...new TextDecoder('latin1').decode(new Uint8Array(out)).matchAll(/\/(?:QuadPoints|Rect) \[[^\]]*\]/g)].map((m) => m[0]));
      if (colorMode === 'color') {
        scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
        const rebuilt = await scribe.openDocument({ pdfFiles: [out] });
        scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
        await rebuilt.textReady;
        const title = rebuilt.getPage(0).lines.find((line) => lineText(line) === 'SAN FRANCISCO: AN OVERVIEW');
        expect([title?.bbox, title?.words[0].bbox], 'the upright line of a skewed page, and its first word, are not level where the page turned level has them').toEqual([{
          left: 315, top: 3128, right: 1084, bottom: 3198,
        }, {
          left: 315, top: 3128, right: 418, bottom: 3198,
        }]);
        const highlight = /** @type {AnnotationHighlight} */ (rebuilt.annotations.pages[0].find((a) => a.type === 'highlight'));
        expect(highlight.quadCorners?.[0].map((v) => Math.round(v)), 'a highlight on a skewed page does not lie on its line in a PDF rebuilt from images')
          .toEqual([317, 3147, 1083, 3145, 317, 3190, 1083, 3188]);
        const square = /** @type {AnnotationSquare} */ (rebuilt.annotations.pages[0].find((a) => a.type === 'square'));
        expect([square.bbox.left, square.bbox.top, square.bbox.right, square.bbox.bottom].map((v) => Math.round(v)),
          'a rectangle around a word of a skewed page is not around it in a PDF rebuilt from images').toEqual([319, 3144, 415, 3188]);
        await rebuilt.clear();
      }
      const { dataUrl } = await renderPdfPage(new Uint8Array(out), 0);
      const img = await ca.createImageBitmapFromData(dataUrlToPngBytes(dataUrl));
      const ctx = ca.makeCanvas(img.width, img.height).getContext('2d');
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, img.width, img.height);
      const scale = img.width / dims.width;
      const baseline = (x0, x1) => {
        const bottoms = [];
        for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x += 2) {
          let bottom = -1;
          for (let y = 0; y < Math.round(300 * scale); y++) {
            const i = (y * img.width + x) * 4;
            if (data[i] + data[i + 1] + data[i + 2] < 600) bottom = y;
          }
          if (bottom >= 0) bottoms.push(bottom);
        }
        return bottoms.sort((a, b) => a - b)[Math.floor(bottoms.length / 2)];
      };
      const tilt = Math.atan2(baseline(1150, 1360) - baseline(480, 700), (1255 - 590) * scale) * (180 / Math.PI);
      expect(Math.abs(Math.round(tilt)), `the ${colorMode} export of a skewed page is not level`).toBe(0);
      const rad = -(angle || 0) * (Math.PI / 180);
      const cx = ((mark.left + mark.right) / 2) * scale - img.width / 2;
      const cy = ((mark.top + mark.bottom) / 2) * scale - img.height / 2;
      const x = Math.round(Math.cos(rad) * cx - Math.sin(rad) * cy + img.width / 2);
      const y = Math.round(Math.sin(rad) * cx + Math.cos(rad) * cy + img.height / 2);
      const i = (y * img.width + x) * 4;
      expect([data[i], data[i + 1], data[i + 2]], `the redaction mark of the ${colorMode} export does not cover its word`).toEqual([0, 0, 0]);
    }
    expect(markGeometry[1], 'the highlight and the rectangle of the black-and-white export are not where the color export has them').toEqual(markGeometry[0]);
    doc.annotations.pages[5].length = rowsBefore;
  });

  test('An HTML export with images turns a skewed page level and places its lines on the turned page', async () => {
    const html = /** @type {string} */ (await doc.exportData('html', { includeImages: true, pageArr: [5] }));
    const image = html.match(/<img class="scribe-image"[^>]*>/)?.[0] || '';
    expect(Number(image.match(/rotate\(([-\d.]+)deg\)/)?.[1]), 'the page image of a skewed page is not turned level').toBeCloseTo(4.978, 2);
    const line = html.match(/<div class="scribe-line"[^>]*style="left:([-\d.]+)px;top:([-\d.]+)px;/) || [];
    expect([Number(line[1]), Number(line[2])].map((v) => Math.round(v * 1000) / 1000), 'the first line of a skewed page is not placed on the page turned level').toEqual([314.809, 3127.682]);
  });

  // The icon box is written upright in the page's displayed orientation, so on a /Rotate page it extends from a different corner of the unrotated /Rect.
  test('A note on a /Rotate page is written with an upright 20 pt icon box and returns to its position on re-import', () => {
    const txt = new TextDecoder('latin1').decode(new Uint8Array(exportedBytes));
    expect(txt.includes('/Subtype /Text /Rect [144 216 164 236]'), 'the icon box is 20 pt with the placed point at the corner that displays top-left').toBe(true);
    const note = reDoc.annotations.pages[0].find((a) => a.type === 'text');
    expect([Math.round(note.bbox.left), Math.round(note.bbox.top)], 'a note on a /Rotate page returns to the point it was placed at').toEqual([900, 600]);
  });

  // The export mapped a quad's box through the page's /Rotate and wrote that box's corners, so the quad's first edge ran across the text and a reader drew the underline down the line's left end.
  test('An underline on a /Rotate page is written with its first edge along the text', () => {
    const underline = /** @type {AnnotationHighlight} */ (reDoc.annotations.pages[0].find((a) => a.type === 'underline'));
    const quad = underline.quadCorners?.[0] ?? [];
    expect([Math.round(quad[2] - quad[0]), Math.round(quad[3] - quad[1])], 'the first edge of the underline\'s quad runs along "on the Status", left to right')
      .toEqual([117, 0]);
    expect([Math.round(quad[4] - quad[0]), Math.round(quad[5] - quad[1])], 'the quad\'s second edge lies one band height below its first').toEqual([0, 18]);
  });

  // A sideways line's boxes are held in the line's frame, and the export once compared them with rows held on the page, so the highlight was written over another part of the page.
  test('A highlight of a sideways line is written over that line\'s words', () => {
    const sideways = /** @type {AnnotationHighlight} */ (reDoc.annotations.pages[0].find((a) => a.type === 'highlight'));
    expect(wordsUnderMarkup(reDoc.getPage(0), sideways), 'the highlight of the sideways margin line covers that line in the source text and in the invisible layer')
      .toEqual(['1:SAN', '1:FRANCISCO:', '1:AN', '1:OVERVIEW', '247:SAN', '247:FRANCISCO:', '247:AN', '247:OVERVIEW']);
  });

  test('OCR text over a /Rotate source page imports in the display frame', async () => {
    const page = doc.getPage(1);

    const body = page.lines.filter((line) => lineText(line) === 'Mayor');
    expect(body.length, 'the body line "Mayor" imports as one line over a /Rotate page').toBe(1);
    expect(body[0].orientation, 'upright body text imports at orientation 0 over a /Rotate page').toBe(0);

    const margin = page.lines.filter((line) => lineText(line) === 'SAN FRANCISCO: AN OVERVIEW');
    expect(margin.length, 'the sideways margin line imports as one line over a /Rotate page').toBe(1);
    expect(margin[0].orientation, 'the sideways margin line imports at orientation 1 over a /Rotate page').toBe(1);
  });

  test('Invisible text layer is written at display orientation on a /Rotate page', async () => {
    const page = reDoc.getPage(0);
    expect(page !== undefined, 'the exported page re-imports with a readable text layer').toBe(true);

    const body = page.lines.filter((line) => lineText(line) === 'Mayor');
    expect(body.length, 'body line "Mayor" appears in both the source text and the invisible layer').toBe(2);
    for (const line of body) {
      expect(line.orientation, 'body text must display upright, not rotated with the page\'s /Rotate').toBe(0);
    }

    const margin = page.lines.filter((line) => lineText(line) === 'SAN FRANCISCO: AN OVERVIEW');
    expect(margin.length, 'the sideways margin line appears in both the source text and the invisible layer').toBe(2);
    for (const line of margin) {
      expect(line.orientation, 'the sideways margin line must keep orientation 1 in the exported PDF').toBe(1);
    }
  });

  afterAll(async () => {
    if (doc) await doc.clear();
    if (reDoc) await reDoc.clear();
    await scribe.terminate();
  });
});
