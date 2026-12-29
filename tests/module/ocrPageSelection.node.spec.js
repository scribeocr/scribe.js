import {
  describe, test, expect, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import {
  selectOcrPages, isFullPageImage, isScanPage, mayHaveBakedText, isEmpty,
  hasRealText, isScanOrUnreadable, hasBrokenFontRun,
} from '../../js/pdf/ocrPageSelection.js';
import { ocrAddsNewText } from '../../js/recognizeConvert.js';
import { ASSETS_PATH, LANG_PATH } from './_paths.js';

// Set scribe's worker count and data path for the gate-wiring tests below, which run recognize() with a stub model.
scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// OCR selection on a real document (TSLA-Q4-2020-Update.pdf, a publicly distributed Tesla investor deck).
// This is a single, born-digital, TEXT-NATIVE slide deck: `pdfType` is `text` and the page geometry is uniform throughout.
// It contains a run of slides dominated by a large image (indices 12-22, ~73% page coverage), an embedded raster figure (index 23), and a native slide carrying image-borne text (index 32).
// All are baked-text candidates, but none is a full-page scan.
//
// It pins two things.
// First, the document-level `autoShallow` rule: a text-native deck is left entirely alone, so `autoShallow` selects nothing.
// Second, the full-page-scan threshold: a ~73% image is below `isFullPageImage`, so `autoDeep` keys on the baked-text signal rather than on scans.
// This CI test pins the deterministic decision only.

const IMAGE_SLIDE_START = 12;
const IMAGE_SLIDE_END = 22; // inclusive (11 large-image slides)
const IMAGE_FIGURE_PAGE = 23; // embedded raster photos, ~21% coverage
const IMAGE_TEXT_PAGE = 32;
const PAGE_COUNT = 34;

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const selectedIdx = (mask) => mask.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let doc;

// `doc` stays open so the assertion covers terminate() closing a live document's own worker pool.
afterAll(async () => {
  await scribe.terminate();
  const liveWorkerPorts = process.getActiveResourcesInfo().filter((r) => r === 'MessagePort').length;
  expect(liveWorkerPorts, 'scribe.terminate() left worker threads running, so a Node process using scribe would never exit').toBe(0);
}, 30000);

describe('per-page OCR selection on a text-native deck (TSLA investor deck)', () => {
  test('measures the deck as a text document with no full-page scans', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/TSLA-Q4-2020-Update.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (doc.inputData.pageStats);

    expect(doc.inputData.pageCount).toBe(PAGE_COUNT);
    expect(stats.length).toBe(PAGE_COUNT);
    expect(doc.inputData.pdfType).toBe('text');

    // A large-image slide: ~73% coverage is a baked-text candidate but below the full-page-scan band,
    // so it is not a scan.
    expect(stats[12].largestImageFrac).toBe(0.735);
    expect(mayHaveBakedText(stats[12])).toBe(true);
    expect(isFullPageImage(stats[12])).toBe(false);
    expect(isScanPage(stats[12])).toBe(false);

    // An embedded raster figure (idx 23, ~21% coverage): a `deep` baked-text trigger, but below the full-page-scan band.
    // The vector bar charts at idx 24/25 carry no raster image (frac 0) and their labels are native extractable text, so they are NOT baked-text candidates.
    expect(stats[23].largestImageFrac).toBe(0.2088);
    expect(mayHaveBakedText(stats[23])).toBe(true);
    expect(isScanPage(stats[23])).toBe(false);
    expect(stats[24].largestImageFrac).toBe(0);
    expect(mayHaveBakedText(stats[24])).toBe(false);
    expect(mayHaveBakedText(stats[25])).toBe(false);
    expect(isScanPage(stats[0])).toBe(false);
    // idx 32 carries image-borne text (line-shaped image strips), not a sizeable image.
    expect(stats[32].largestImageFrac).toBe(0.0082);
    expect(mayHaveBakedText(stats[32])).toBe(true);
    expect(isScanPage(stats[32])).toBe(false);
    expect(isEmpty(stats[33])).toBe(true);

    // Document-level recommendation flag (autoDeep would still OCR baked-text pages).
    expect(doc.inputData.requiresOCR).toBe(true);
  }, 60000);

  test('autoShallow selects nothing; autoDeep takes the large-image slides and the image-text page', async () => {
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (doc.inputData.pageStats);
    const { pdfType } = doc.inputData;

    // autoShallow: a text-native deck is left entirely alone.
    expect(selectedIdx(selectOcrPages(stats, pdfType, 'autoShallow'))).toEqual([]);

    // autoDeep: the large-image slides and the embedded raster figure (plausible baked-in text), plus the image-borne-text page.
    expect(selectedIdx(selectOcrPages(stats, pdfType, 'autoDeep')))
      .toEqual([...range(IMAGE_SLIDE_START, IMAGE_SLIDE_END), IMAGE_FIGURE_PAGE, IMAGE_TEXT_PAGE]);

    // all / none bounds.
    expect(selectOcrPages(stats, pdfType, 'all').filter(Boolean).length).toBe(PAGE_COUNT);
    expect(selectOcrPages(stats, pdfType, 'none').filter(Boolean).length).toBe(0);
  }, 30000);
});

// `autoShallow`'s narrow category for a text-native document. Each fixture's PageStats are modeled on real corpus pages, and its `name` says which scenario.
describe('autoShallow narrow scan/unreadable category', () => {
  /**
   * A PageStats with the given fields over all-zero defaults.
   * @param {Partial<import('../../js/pdf/ocrPageSelection.js').PageStats>} o
   * @returns {import('../../js/pdf/ocrPageSelection.js').PageStats}
   */
  const mkStats = (o) => ({
    largestImageFrac: 0,
    invisibleTextChars: 0,
    visibleChars: 0,
    visibleReadableChars: 0,
    bodyReadableChars: 0,
    printableVis: 0,
    control: 0,
    controlVis: 0,
    pathTextCandidates: 0,
    imageTextCandidates: 0,
    longestBrokenRun: 0,
    pageSize: [612, 792],
    ...o,
  });

  const cases = [
    { name: 'full-bleed scan (header only)', s: mkStats({ largestImageFrac: 1.0, visibleReadableChars: 105 }), shallow: true },
    { name: 'full-bleed scan (header + caption)', s: mkStats({ largestImageFrac: 1.0, visibleReadableChars: 221 }), shallow: true },
    // A multi-line ECF/Bates header pushes the total over the old 250 floor, but it is all header band, so the body count still flags the scan.
    { name: 'full-bleed scan, header above the old 250 total', s: mkStats({ largestImageFrac: 1.0, visibleReadableChars: 300 }), shallow: true },
    { name: 'inset scan below 0.95 (accepted miss)', s: mkStats({ largestImageFrac: 0.78, visibleReadableChars: 150 }), shallow: false },
    { name: 'native photo slide', s: mkStats({ largestImageFrac: 0.735, visibleReadableChars: 27 }), shallow: false },
    { name: 'text page with a figure', s: mkStats({ largestImageFrac: 0.45, visibleReadableChars: 900, bodyReadableChars: 820 }), shallow: false },
    { name: 'significant broken ToUnicode', s: mkStats({ visibleChars: 1400, visibleReadableChars: 58, longestBrokenRun: 1500 }), shallow: true },
    { name: 'incidental broken glyphs', s: mkStats({ visibleReadableChars: 66, longestBrokenRun: 5 }), shallow: false },
    { name: 'clean native text', s: mkStats({ visibleReadableChars: 1500, bodyReadableChars: 1400 }), shallow: false },
  ];
  const stats = cases.map((c) => c.s);

  test('selects exactly the full-page scans and significant broken-text pages', () => {
    expect(selectOcrPages(stats, 'text', 'autoShallow')).toEqual(cases.map((c) => c.shallow));
  });

  test('a full-page scan with a trusted existing OCR layer is not re-OCR\'d', () => {
    const s = mkStats({ largestImageFrac: 1.0, visibleReadableChars: 90, invisibleTextChars: 800 });
    const trust = { native: { supp: true, main: true }, ocr: { supp: true, main: true } };
    const distrust = { native: { supp: true, main: true }, ocr: { supp: true, main: false } };
    expect(selectOcrPages([s], 'text', 'autoShallow', trust)[0]).toBe(false);
    expect(selectOcrPages([s], 'text', 'autoShallow', distrust)[0]).toBe(true);
  });

  test('autoShallow is a strict subset of autoDeep', () => {
    const shallow = selectOcrPages(stats, 'text', 'autoShallow');
    const deep = selectOcrPages(stats, 'text', 'autoDeep');
    shallow.forEach((v, i) => {
      if (v) expect(deep[i]).toBe(true);
    });
  });
});

// A real document run end-to-end through openDocument, exercising selectOcrPages on actual parser output.
const TEXT_PAGES = range(0, 7);
const SCAN_PAGES = range(8, 11);
const BROKEN_PAGES = range(12, 15);

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let mixedDoc;

afterAll(async () => {
  if (mixedDoc) await mixedDoc.close();
}, 30000);

describe('page-category signals on a mixed text / scan / broken-encoding document', () => {
  test('per-page stats separate body text, full-page scans, and broken encoding', async () => {
    mixedDoc = await scribe.openDocument([`${ASSETS_PATH}/gov.uscourts.cand.431002.77.1_p76-83+86-89+148-151.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (mixedDoc.inputData.pageStats);

    expect(mixedDoc.inputData.pageCount).toBe(16);
    expect(mixedDoc.inputData.pdfType).toBe('text');

    // Text-native page: real body text, no image.
    expect(stats[0].largestImageFrac).toBe(0);
    expect(stats[0].bodyReadableChars).toBe(917);
    expect(hasRealText(stats[0])).toBe(true);
    expect(isScanOrUnreadable(stats[0])).toBe(false);

    // Full-page scan: a 100%-coverage image whose only readable text is a header (the body band is empty).
    expect(stats[8].largestImageFrac).toBe(1);
    expect(stats[8].visibleReadableChars).toBe(57);
    expect(stats[8].bodyReadableChars).toBe(0);
    expect(isFullPageImage(stats[8])).toBe(true);
    expect(isScanOrUnreadable(stats[8])).toBe(true);

    // Broken-ToUnicode page: plenty of visible glyphs, but a long broken run and no readable body text.
    expect(stats[12].longestBrokenRun).toBe(1603);
    expect(stats[12].bodyReadableChars).toBe(0);
    expect(hasBrokenFontRun(stats[12])).toBe(true);
    expect(isScanOrUnreadable(stats[12])).toBe(true);
  }, 60000);

  test('autoShallow OCRs the scans and broken pages and leaves the text-native pages alone', () => {
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (mixedDoc.inputData.pageStats);
    const { pdfType } = mixedDoc.inputData;

    const shallow = selectOcrPages(stats, pdfType, 'autoShallow');
    const deep = selectOcrPages(stats, pdfType, 'autoDeep');
    expect(selectedIdx(shallow)).toEqual([...SCAN_PAGES, ...BROKEN_PAGES]);
    // No image-bearing page below the scan band here, so autoDeep adds nothing over autoShallow.
    expect(selectedIdx(deep)).toEqual([...SCAN_PAGES, ...BROKEN_PAGES]);

    for (const i of TEXT_PAGES) expect(shallow[i]).toBe(false);
    shallow.forEach((v, i) => {
      if (v) expect(deep[i]).toBe(true);
    });
  }, 30000);
});

// The post-OCR keep/discard gate (ocrAddsNewText): a selected text-native page keeps its OCR only
// when OCR recovered text the native layer lacks. The pure OCR is pre-generated as committed .hocr,
// so these exercise the gate decision without running recognition.
describe('autoDeep OCR keep/discard gate', () => {
  test('discards OCR on a text-native page whose image holds no text, keeping native', async () => {
    // intel-history-1996-annual-report.pdf page 6 is a text-native page carrying a large photo.
    // autoDeep selects it as a baked-text candidate, but the photo has no text the native layer lacks.
    const pdfDoc = await scribe.openDocument([`${ASSETS_PATH}/intel-history-1996-annual-report.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (pdfDoc.inputData.pageStats);
    expect(selectOcrPages(stats, pdfDoc.inputData.pdfType, 'autoDeep')[6]).toBe(true);
    expect(stats[5].largestImageFrac, 'a full-page image overhanging the page edges must measure as covering exactly the page').toBe(1);
    const ocrDoc = await scribe.openDocument([`${ASSETS_PATH}/intel-history-1996-annual-report.p6.tesseract.hocr`]);
    expect(ocrAddsNewText(pdfDoc.getPage(6, { layer: 'pdf' }), ocrDoc.getPage(0))).toBe(false);
    await pdfDoc.close();
    await ocrDoc.close();
  });

  test('keeps OCR on scan and broken-encoding pages, whose native layer is useless', async () => {
    // Fixture page 8 is a full-page scan (header-only native), and page 12 a broken-ToUnicode page (garbage native).
    // OCR recovers real text absent from both, so the gate keeps the OCR.
    const fix = 'gov.uscourts.cand.431002.77.1_p76-83+86-89+148-151';
    const pdfDoc = await scribe.openDocument([`${ASSETS_PATH}/${fix}.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (pdfDoc.inputData.pageStats);
    const mask = selectOcrPages(stats, pdfDoc.inputData.pdfType, 'autoDeep');
    expect(mask[8]).toBe(true);
    expect(mask[12]).toBe(true);
    const ocr8 = await scribe.openDocument([`${ASSETS_PATH}/${fix}.p8.tesseract.hocr`]);
    const ocr12 = await scribe.openDocument([`${ASSETS_PATH}/${fix}.p12.tesseract.hocr`]);
    // Compare against clone of input text as a control
    expect(ocrAddsNewText(pdfDoc.getPage(8, { layer: 'pdf' }), scribe.utils.ocr.clonePage(pdfDoc.getPage(8, { layer: 'pdf' })))).toBe(false);
    expect(ocrAddsNewText(pdfDoc.getPage(12, { layer: 'pdf' }), scribe.utils.ocr.clonePage(pdfDoc.getPage(12, { layer: 'pdf' })))).toBe(false);
    expect(ocrAddsNewText(pdfDoc.getPage(8, { layer: 'pdf' }), ocr8.getPage(0))).toBe(true);
    expect(ocrAddsNewText(pdfDoc.getPage(12, { layer: 'pdf' }), ocr12.getPage(0))).toBe(true);
    await pdfDoc.close();
    await ocr8.close();
    await ocr12.close();
  });
});

// A stand-in for a per-page custom OCR model (AWS Textract, Google Vision, etc.),
// proving the autoDeep keep/discard gate is wired into recognize() for any such model, not just the built-in engine.
// It returns the same .hocr for every page, so each test below asserts only its target page.
class StubOcrModel {
  /** @type {RecognitionModelConfig} */
  static config = { name: 'Mock Cloud OCR', outputFormat: 'hocr' };

  static hocr = '';

  /** @type {Set<string>} Width and height of every PNG the model was handed. */
  static imageSizes = new Set();

  /** @param {Uint8Array} png */
  static async recognizeImage(png) {
    StubOcrModel.imageSizes.add(`${((png[16] << 24) | (png[17] << 16) | (png[18] << 8) | png[19])}x${((png[20] << 24) | (png[21] << 16) | (png[22] << 8) | png[23])}`);
    return { success: true, rawData: StubOcrModel.hocr, format: 'hocr' };
  }
}

/**
 * Read a file's text, in Node or the browser.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function readFileContent(filePath) {
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    const fs = await import('node:fs/promises');
    return fs.readFile(filePath, 'utf-8');
  }
  const response = await fetch(filePath);
  return response.text();
}

describe('autoDeep gate wiring through a custom OCR model', () => {
  /** @type {ArrayBuffer} */
  let page6Pdf;
  /** @type {string} */
  let page6NativeText;

  test('discards a custom model\'s OCR on a text-native page that adds no new text, and exports that page untouched', async () => {
    // intel page 6 is a text-native page carrying a photo. autoDeep selects it, but the photo's OCR adds
    // nothing the native layer lacks. The stub stands in for a cloud model (Textract/Vision/etc.).
    StubOcrModel.hocr = await readFileContent(`${ASSETS_PATH}/intel-history-1996-annual-report.p6.tesseract.hocr`);
    const intelDoc = await scribe.openDocument([`${ASSETS_PATH}/intel-history-1996-annual-report.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (intelDoc.inputData.pageStats);
    const mask = selectOcrPages(stats, intelDoc.inputData.pdfType, 'autoDeep');
    expect(mask[6]).toBe(true);
    expect(mask.every(Boolean)).toBe(false); // partial selection, so the gate runs

    const parsBefore6 = intelDoc.getPage(6, { layer: 'pdf' }).pars.length;
    const parsBefore12 = intelDoc.getPage(12, { layer: 'pdf' }).pars.length;

    page6Pdf = /** @type {ArrayBuffer} */ (await intelDoc.exportData('pdf', { pageArr: [6] }));
    page6NativeText = scribe.utils.ocr.getPageText(intelDoc.getPage(6, { layer: 'pdf' }));

    StubOcrModel.imageSizes.clear();
    await intelDoc.recognize({ model: StubOcrModel, ocrPages: 'autoDeep' });
    expect([...StubOcrModel.imageSizes], 'the image a recognition model is handed is not the size of the page its words are placed on').toEqual(['3500x2333']);

    // `active` is reference-identical to the named 'Combined' layer, which is how GUI version-switching identifies the active version.
    expect(intelDoc.activeLayer).toBe('Combined');
    expect(intelDoc.pageMetrics.map((pm) => pm.angle), 'a page\'s angle does not follow its active page after a partial recognition through a custom model').toEqual(Array.from({ length: 22 }, () => 0));
    // Page 6 reverted to native: a clone of the 90-line native text, not the model's 104-line OCR.
    expect(intelDoc.getPage(6).lines.length).toBe(90);
    expect(intelDoc.getPage(6)).not.toBe(intelDoc.getPage(6, { layer: 'pdf' }));
    // Non-destructive: the model's own layer still holds its parsed OCR for page 6, available to export.
    expect(intelDoc.getPage(6, { layer: 'Mock Cloud OCR' }).lines.length).toBe(104);

    expect(intelDoc.getPage(6).textSource, 'a gate-reverted page keeps its pdf text source through partial recognition').toBe('pdf');
    expect(intelDoc.getPage(6).pars.length, 'a gate-reverted page keeps its analyzed paragraphs through partial recognition').toBe(parsBefore6);
    expect(intelDoc.getPage(12).textSource, 'a page never selected for OCR keeps its pdf text source through partial recognition').toBe('pdf');
    expect(intelDoc.getPage(12).pars.length, 'a page never selected for OCR keeps its analyzed paragraphs through partial recognition').toBe(parsBefore12);
    intelDoc.getPage(12, { layer: 'Mock Cloud OCR' }).lines[0].words[0].text = 'edited';
    expect(intelDoc.getPage(12, { layer: 'pdf' }).lines[0].words[0].text, 'editing a skipped page in the model\'s layer changed the PDF\'s own text layer').toBe('market');

    // Regression: the export keyed on the pages sent to OCR, not the pages whose OCR was kept.
    // That flattened this page to outlines and re-typeset its text, splitting "4004" into four words.
    const exportedPdf = await intelDoc.exportData('pdf', { pageArr: [6] });
    const reimported = await scribe.openDocument({ pdfFiles: [exportedPdf] });
    const page = reimported.getPage(0, { layer: 'pdf' });
    const wordCount = page.lines.reduce((total, line) => total + line.words.length, 0);
    expect(wordCount, 'exporting a gate-rejected page destroyed its word segmentation').toBe(337);
    expect(page.lines[11].words.map((w) => w.text).join(' '), 'exporting a gate-rejected page re-typeset its text').toBe('4004');
    await reimported.close();

    await intelDoc.close();
  }, 60000);

  test('keeps a custom model\'s OCR on a scan page whose native layer is useless', async () => {
    // Fixture page 8 is a full-page scan with header-only native text.
    // The stub's OCR recovers real body text, so the gate keeps it.
    const fix = 'gov.uscourts.cand.431002.77.1_p76-83+86-89+148-151';
    StubOcrModel.hocr = await readFileContent(`${ASSETS_PATH}/${fix}.p8.tesseract.hocr`);
    const candDoc = await scribe.openDocument([`${ASSETS_PATH}/${fix}.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (candDoc.inputData.pageStats);
    expect(selectOcrPages(stats, candDoc.inputData.pdfType, 'autoDeep')[8]).toBe(true);

    await candDoc.recognize({ model: StubOcrModel, ocrPages: 'autoDeep' });

    // `active` is the canonical 'Combined' layer. Page 8 kept the OCR as a clone of the model's 37-line scan result,
    // not the 1-line native header.
    expect(candDoc.activeLayer).toBe('Combined');
    expect(candDoc.getPage(8).lines.length).toBe(37);
    expect(candDoc.getPage(8)).not.toBe(candDoc.getPage(8, { layer: 'Mock Cloud OCR' }));
    expect(candDoc.getPage(8, { layer: 'pdf' }).lines.length).toBe(1);

    expect(candDoc.getPage(8).pars.length, 'the kept page carries stored paragraphs, so the break-count assertion below no longer exercises the reflow fallback').toBe(0);
    const keptTxt = /** @type {string} */ (await candDoc.exportData('txt', { reflow: true, pageArr: [8] }));
    expect((keptTxt.match(/\n/g) || []).length, 'a kept-OCR page exported reflowed text as a single run-on block').toBe(27);
    const parsNative = candDoc.getPage(0).pars.map((par) => par.id);
    const nativeTxt = /** @type {string} */ (await candDoc.exportData('txt', { reflow: true, pageArr: [0] }));
    expect((nativeTxt.match(/\n/g) || []).length, 'analyzed paragraphs stopped driving a native page\'s reflowed export').toBe(candDoc.getPage(0).pars.length - 1);
    expect(candDoc.getPage(0).pars.map((par) => par.id), 'reflow export rebuilt the analyzed paragraphs on a native page').toEqual(parsNative);
    await candDoc.close();
  }, 60000);

  test('keeps a custom model\'s OCR on a text-native document whose every page the automatic modes select', async () => {
    const [head, ...pageDivs] = (await readFileContent(`${ASSETS_PATH}/academic_article_3.tesseract.hocr`)).split(/(?=<div class=['"]ocr_page['"])/);
    class ArticleModel {
      /** @type {RecognitionModelConfig} */
      static config = { name: 'Mock Cloud OCR', outputFormat: 'hocr', documentMode: true };

      static async* recognizeDocument() {
        for (let n = 0; n < pageDivs.length; n++) yield { pageNum: n, rawData: head + pageDivs[n] };
      }
    }
    const articleDoc = await scribe.openDocument([`${ASSETS_PATH}/academic_article_3.pdf`]);
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (articleDoc.inputData.pageStats);
    expect(articleDoc.inputData.pdfType, 'the two-page cut must read as text-native, or the document-level rule and not per-page selection decides it').toBe('text');
    expect(selectOcrPages(stats, 'text', 'autoShallow'), 'autoShallow must select both pages for the selection to be complete').toEqual([true, true]);
    expect(selectOcrPages(stats, 'text', 'autoDeep'), 'autoDeep must select both pages for the selection to be complete').toEqual([true, true]);

    for (const ocrPages of /** @type {const} */ (['autoShallow', 'autoDeep'])) {
      await articleDoc.recognize({ model: ArticleModel, ocrPages });
      expect(articleDoc.activeLayer, `under ${ocrPages} a complete selection must assemble the 'Combined' layer page by page, as a partial selection does`).toBe('Combined');
      expect(articleDoc.inputData.ocrApplied, `under ${ocrPages} both readings are kept, since each holds text the 15-word header lacks`).toEqual([true, true]);
      const words = [0, 1].map((n) => articleDoc.getPage(n).lines.reduce((total, line) => total + line.words.length, 0));
      expect(words, `under ${ocrPages} each page holds the model's reading of that page, not the 15 header words the whole-document merge left`).toEqual([1107, 430]);
    }
    await articleDoc.close();
  }, 60000);

  test('discards a custom model\'s OCR on a text-native page that adds no new text when that page is the whole selection', async () => {
    StubOcrModel.hocr = await readFileContent(`${ASSETS_PATH}/intel-history-1996-annual-report.p6.tesseract.hocr`);
    const pageDoc = await scribe.openDocument({ pdfFiles: [page6Pdf] });
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (pageDoc.inputData.pageStats);
    expect(selectOcrPages(stats, pageDoc.inputData.pdfType, 'autoDeep'), 'autoDeep must select the lone page, so the selection is complete').toEqual([true]);

    await pageDoc.recognize({ model: StubOcrModel, ocrPages: 'autoDeep' });

    expect(pageDoc.activeLayer, 'a complete selection must assemble the \'Combined\' layer page by page, as a partial selection does').toBe('Combined');
    expect(pageDoc.inputData.ocrApplied, 'a discarded reading leaves the page not OCR-applied, so the searchable-PDF export does not flatten it').toEqual([false]);
    expect(scribe.utils.ocr.getPageText(pageDoc.getPage(0)), 'the page keeps its native text word for word when the reading adds nothing').toBe(page6NativeText);
    expect(pageDoc.getPage(0, { layer: 'Mock Cloud OCR' }).lines.length, 'the model\'s own layer still holds its 104-line reading of the page').toBe(104);
    await pageDoc.close();
  }, 60000);
});
