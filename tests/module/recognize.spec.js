import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { ca } from '../../js/canvasAdapter.js';
import { ASSETS_PATH, LANG_PATH, readAssetBytes } from './_paths.js';
import { docPages } from './_pages.js';
import { orientedJpeg } from './_exifJpeg.js';

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let doc;

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// Using arrow functions breaks references to `this`.

describe('Check basic recognition features.', () => {
  test('Should recognize basic .png image using single function', async () => {
    scribe.opt.dev.forceGPU = true;
    try {
      const gpuDoc = await scribe.openDocument([`${ASSETS_PATH}/simple.png`]);
      await gpuDoc.recognize({ langs: ['eng'] });
      const txt = await gpuDoc.exportData('txt');
      expect(txt, 'the words read under the GPU path').toBe('Tesseract.js');
      const timing = gpuDoc.ocrTiming[0].Combined;
      if (typeof process !== 'undefined' && process.versions && process.versions.node) {
        expect(timing.dev.gpu, 'Node has no GPU path').toBe(false);
        expect(timing.dev.gpuReason, 'why the GPU path was off in Node').toBe('no WebGPU: not a browser, or not a secure context');
      } else if (/Chrome/.test(navigator.userAgent)) {
        expect(timing.dev.gpu, 'the GPU path read the page in Chrome').toBe('split@4');
      }
      await gpuDoc.close();
    } finally {
      scribe.opt.dev.forceGPU = false;
    }
  });

  test('Should recognize basic .jpg image using single function', async () => {
    const txt = await scribe.extractText([`${ASSETS_PATH}/simple.jpg`]);
    expect(txt).toBe('Tesseract.js');
  });
});

describe('Check style detection.', () => {
  beforeAll(async () => {
    // This article page contains mostly italic text.
    doc = await scribe.openDocument([`${ASSETS_PATH}/italics_1.png`]);
    await doc.recognize({
      modeAdv: 'legacy',
    });
  });

  test('Italic words are identified correctly', async () => {
    expect(doc.getPage(0).lines[0].words[3].style.italic).toBe(false);
    expect(doc.getPage(0).lines[0].words[4].style.italic).toBe(true);
    expect(doc.getPage(0).lines[0].words[5].style.italic).toBe(true);
    expect(doc.getPage(0).lines[0].words[6].style.italic).toBe(false);
  });

  test('The page names the built-in engine as its text source', async () => {
    expect(doc.getPage(0).textSource, 'a page recognized by the built-in engine does not name it as the text source').toBe('scribe.js');
    // An exact id would pin every box the engine reads to the pixel, since the digest hashes them all.
    expect(doc.getPage(0).lines[0].id, 'a recognized line does not carry an id of the form its page gives it').toMatch(/^line_[A-Za-z][0-9A-Za-z]{7}_1$/);
    expect(doc.getPage(0).pars[0].id, 'a recognized paragraph does not carry an id of the form its page gives it').toMatch(/^par_[A-Za-z][0-9A-Za-z]{7}_1$/);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check font optimization features.', () => {
  beforeAll(async () => {
    // For this input image, font optimization significantly improves overlap quality.
    doc = await scribe.openDocument([`${ASSETS_PATH}/analyst_report.png`]);
    await doc.recognize({
      modeAdv: 'legacy',
    });
  });

  test('Font optimization improves overlap quality', async () => {
    if (!doc.fonts.rawMetrics) throw new Error('DebugData.evalRaw is not defined');
    if (!doc.fonts.optMetrics) throw new Error('DebugData.evalOpt is not defined');
    expect(doc.fonts.optMetrics.NimbusSans).toBeLessThan(doc.fonts.rawMetrics.NimbusSans);
    expect(doc.fonts.optMetrics.NimbusSans).toBeLessThan(0.47);
  });

  test('Font optimization should be enabled when it improves overlap quality', async () => {
    expect(doc.fonts.state.enableOpt).toBe(true);
  });

  test('An apostrophe between two letters is written as an apostrophe', async () => {
    const words = doc.getPage(0).lines.flatMap((line) => line.words.map((word) => word.text));
    expect(words.filter((text) => /^market.s$/.test(text)), 'an apostrophe between two letters came back as an opening quote').toEqual(['market’s', 'market’s', 'market’s']);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that font optimization works with italics.', () => {
  beforeAll(async () => {
    // This article page contains mostly italic text.
    doc = await scribe.openDocument([`${ASSETS_PATH}/article_italics.png`]);
    await doc.recognize({
      modeAdv: 'legacy',
    });
  });

  test('Font optimization improves overlap quality with italics', async () => {
    if (!doc.fonts.rawMetrics) throw new Error('DebugData.evalRaw is not defined');
    if (!doc.fonts.optMetrics) throw new Error('DebugData.evalOpt is not defined');
    expect(doc.fonts.optMetrics.Palatino).toBeLessThan(doc.fonts.rawMetrics.Palatino);
    expect(doc.fonts.optMetrics.Palatino).toBeLessThan(0.37);
  });

  test('Font optimization should be enabled when it improves overlap quality', async () => {
    expect(doc.fonts.state.enableOpt).toBe(true);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

/**
 * The largest difference between a box's edges and the expected `[left, top, right, bottom]`, in pixels.
 * @param {{left: number, top: number, right: number, bottom: number}} bbox
 * @param {Array<number>} expected
 */
const edgeDiff = (bbox, expected) => Math.max(...[bbox.left, bbox.top, bbox.right, bbox.bottom].map((v, i) => Math.abs(v - expected[i])));

describe('Check auto-rotate features.', () => {
  test('Baseline overlap is decent', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/simple_paragraph.png`]);
    const area = await doc.recognizePageImp(0, true, true, true, {
      rectangle: {
        left: 77, top: 10, width: 157, height: 36,
      },
      tessedit_pageseg_mode: '8',
    });
    expect(area.convert.page.pageObj.lines.flatMap((line) => line.words.map((word) => word.text)), 'an area read on a freshly opened image, before any recognition, does not return the boxed word').toEqual(['announced']);
    const area2x = await doc.recognizePageImp(0, true, true, true, {
      rectangle: {
        left: 77, top: 10, width: 157, height: 36,
      },
      tessedit_pageseg_mode: '8',
      upscale: true,
    });
    const word2x = area2x.convert.page.pageObj.lines[0]?.words[0];
    expect(word2x?.text, 'an area read with the 2x enlargement does not return the word boxed at 1x').toBe('announced');
    expect(edgeDiff(word2x.bbox, [85, 16, 226, 40]), 'the box of a word read at 2x does not land on the 1x read\'s box').toBeLessThanOrEqual(2);
    expect(edgeDiff(area2x.convert.page.pageObj.pars[0].bbox, [85, 16, 226, 40]), 'the paragraph box of a word read at 2x is not in the page\'s frame').toBeLessThanOrEqual(2);
    const lines = await doc.recognizePageImp(0, true, true, true, {
      rectangle: {
        left: 13, top: 48, width: 1180, height: 110,
      },
      tessedit_pageseg_mode: '6',
    });
    const linesPage = lines.convert.page.pageObj;
    expect(linesPage.lines.map((line) => line.words.map((word) => word.text).join(' ')), 'a three-line area read on a level page does not return its three lines').toEqual([
      'with a $350 million contingent development milestone. As a reminder, Aragon’s lead',
      'compound, ARN-509, is viewed as a direct 2nd generation androgen receptor inhibitor',
      'competitor to Xtandi. Also, recall that MDVN is suing Aragon as it claims to have',
    ]);
    expect(linesPage.lines.map((line, i) => edgeDiff(line.bbox, [[25, 51, 1180, 82], [25, 80, 1181, 118], [25, 124, 1178, 154]][i])), 'the line boxes of a three-line area on a level page do not land in the page\'s frame').toEqual([0, 0, 0]);
    expect(linesPage.pars.length, 'a three-line area read as one block does not return one paragraph').toBe(1);
    expect(edgeDiff(linesPage.pars[0].bbox, [25, 51, 1181, 154]), 'the paragraph box of a three-line area on a level page is not the box of its lines').toBeLessThanOrEqual(2);
    await doc.recognize({
      modeAdv: 'legacy',
    });

    if (!doc.fonts.rawMetrics) throw new Error('DebugData.evalRaw is not defined');
    if (!doc.fonts.optMetrics) throw new Error('DebugData.evalOpt is not defined');
    expect(doc.fonts.optMetrics.NimbusRoman).toBeLessThan(0.45);
  });

  test('Overlap with clockwise rotation is decent', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/simple_paragraph_rot5.png`]);
    const area = await doc.recognizePageImp(0, true, true, true, {
      rectangle: {
        left: 501, top: 57, width: 158, height: 41,
      },
      tessedit_pageseg_mode: '8',
    });
    expect(area.convert.page.pageObj.lines.flatMap((line) => line.words.map((word) => word.text)), 'an area read before the angle is known does not read the box as drawn on the page').toEqual(['acquisition']);
    expect(doc.pageMetrics[0].angle, 'an area read before the angle is known writes the detected angle to the page').toBe(null);
    // 'quality' must select both engines. The pass-time and alternative-reading assertions below fail if it selects one.
    await doc.recognize({
      mode: 'quality',
    });
    expect(doc.images.binary.filter(Boolean).length, 'a recognition left black-and-white pages in the store').toBe(0);

    if (!doc.fonts.rawMetrics) throw new Error('DebugData.evalRaw is not defined');
    if (!doc.fonts.optMetrics) throw new Error('DebugData.evalOpt is not defined');
    expect(doc.fonts.optMetrics.NimbusRoman).toBeLessThan(0.45);

    // Regression guard: recognition used to install the engine's deskewed copy as the page raster, holding a second full-page PNG per skewed page for the document's lifetime.
    const native0 = await doc.images.native[0];
    const upload0 = await doc.images.nativeSrc[0];
    expect(native0, 'recognition replaced the uploaded raster with a deskewed copy').toBe(upload0);
    expect(native0.angle, 'page raster is no longer in the upload frame after recognition').toBe(0);

    // Regression guard: the combined merge once decided which LSTM words belong to a Legacy line from page-frame boxes.
    // On a skewed page those are tall enough to reach the neighboring lines, so every line took words from above and below.
    const { lines } = doc.getPage(0);
    expect(lines.length, 'combined recognition of a skewed page lost or merged lines').toBe(14);
    expect(lines[0].words.map((w) => w.text).join(' '), 'a line of a skewed page took words from its neighbors')
      .toBe('JNJ announced this morning the acquisition of privately-held Aragon for $650 million');

    const words = lines.flatMap((line) => line.words);
    expect(words.find((w) => w.text === 'Aragon’s')?.lang, 'a recognized word carries the engine\'s language').toBe('eng');
    expect(doc.getPage(0).textSource, 'a page recognized by the built-in engine does not name it as the text source').toBe('scribe.js');
    expect(words.find((w) => w.text === 'compound,')?.readings,
      'a word with a classifier reading and a losing engine reading carries its own reading first, then both, higher confidence first, each naming its origin in msg')
      .toEqual([{
        source: 'scribe', text: 'compound,', conf: 80,
      }, {
        source: 'scribe', text: 'compound', conf: 79, rank: 2, msg: 'c1',
      }, {
        source: 'scribe', text: 'compound.', conf: 75, rank: 3, msg: 'a1',
      }]);
    expect(words.find((w) => w.text === '2012')?.readings, 'a word the engines disagreed on carries the other engine\'s reading with its confidence and the arbiter\'s rule').toEqual([{
      source: 'scribe', text: '2012', conf: 80,
    }, {
      source: 'scribe', text: '20l2', conf: 89, rank: 2, msg: 'a1',
    }]);
    expect(words.find((w) => w.text === 'be')?.readings, 'a word whose classifier preferred another reading carries that reading with its confidence').toEqual([{
      source: 'scribe', text: 'be', conf: 100,
    }, {
      source: 'scribe', text: 'bc', conf: 88, rank: 2, msg: 'c1',
    }]);
    expect(lines[0].words[0].readings, 'a word both engines agreed on carries no readings list, since nothing but the engine\'s own reading exists for it').toBe(undefined);
    const repeated = words.filter((w) => w.readings && new Set(w.readings.map((r) => r.text)).size !== w.readings.length);
    expect(repeated.length, 'a word lists the same reading twice').toBe(0);
    const ownFirst = words.filter((w) => w.readings && (w.readings[0].text !== w.text || (w.readings[0].rank || 1) !== 1));
    expect(ownFirst.length, 'a word\'s readings do not start with its own reading').toBe(0);

    // The core times its own passes; the dev telemetry and the timing runner read them from `doc.ocrTiming` by timing code.
    const timing = doc.ocrTiming[0].Combined;
    expect(typeof timing[0], 'the recognition run left no per-page timing record').toBe('number');
    expect(typeof timing[2], 'the core reported no Legacy pass time for a combined recognition').toBe('number');
    expect(typeof timing[3], 'the core reported no LSTM pass time for a combined recognition').toBe('number');

    const angleBefore = doc.pageMetrics[0].angle;
    const skewedWord = await doc.recognizePageImp(0, true, true, true, {
      rectangle: {
        left: 479, top: 56, width: 160, height: 53,
      },
      tessedit_pageseg_mode: '8',
    });
    const skewedWordPage = skewedWord.convert.page.pageObj;
    expect(skewedWordPage.lines.flatMap((line) => line.words.map((word) => word.text)), 'a word boxed on the deskewed page is not read').toEqual(['acquisition']);
    expect(edgeDiff(skewedWordPage.lines[0].words[0].bbox, [503, 63, 651, 102]), 'a word boxed on the deskewed page does not land in the page\'s frame').toBeLessThanOrEqual(2);
    expect(edgeDiff(skewedWordPage.pars[0].bbox, [503, 63, 651, 102]), 'the paragraph box of a word boxed on the deskewed page is not in the page\'s frame').toBeLessThanOrEqual(2);
    const skewedLines = await doc.recognizePageImp(0, true, true, true, {
      rectangle: {
        left: 33, top: 91, width: 1182, height: 124,
      },
      tessedit_pageseg_mode: '6',
    });
    const skewedLinesPage = skewedLines.convert.page.pageObj;
    // Node, Chrome, and Firefox resample the rotated crop differently, which changes a word or two on the first two lines.
    // The comma after "compound" reads as a period on Node and Chrome.
    expect(skewedLinesPage.lines.map((line) => line.words.slice(0, 4).map((word) => word.text)), 'a three-line area boxed on the deskewed page does not return its three lines').toEqual([
      ['with', 'a', '$350', 'million'],
      [expect.toBeOneOf(['compound,', 'compound.']), 'ARN-509.', 'is', 'viewed'],
      ['competitor', 'to', 'Xtandi.', 'Also,'],
    ]);
    expect(skewedLinesPage.lines[2].words.map((word) => word.text).join(' '), 'the third line of a three-line area boxed on the deskewed page is not read whole').toBe('competitor to Xtandi. Also, recall that MDVN is suing Aragon as it claims to have');
    expect(skewedLinesPage.lines.map((line, i) => edgeDiff(line.bbox, [[66, 57, 1215, 179], [63, 98, 1214, 214], [59, 134, 1208, 251]][i]) <= 2), 'the line boxes of a three-line area on a skewed page do not land in the page\'s frame').toEqual([true, true, true]);
    expect(skewedLinesPage.pars.length, 'a three-line area on a skewed page read as one block does not return one paragraph').toBe(1);
    expect(edgeDiff(skewedLinesPage.pars[0].bbox, [59, 57, 1215, 251]), 'the paragraph box of a three-line area on a skewed page is not the box of its lines in the page\'s frame').toBeLessThanOrEqual(2);
    expect(doc.pageMetrics[0].angle, 'an area read changed the page\'s angle').toBe(angleBefore);
  });

  test('Overlap with counterclockwise rotation is decent', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/simple_paragraph_rotc5.png`]);
    await doc.recognize({
      modeAdv: 'legacy',
    });

    if (!doc.fonts.rawMetrics) throw new Error('DebugData.evalRaw is not defined');
    if (!doc.fonts.optMetrics) throw new Error('DebugData.evalOpt is not defined');
    expect(doc.fonts.optMetrics.NimbusRoman).toBeLessThan(0.45);

    const native0 = await doc.images.native[0];
    const upload0 = await doc.images.nativeSrc[0];
    expect(native0, 'recognition replaced the uploaded raster with a deskewed copy').toBe(upload0);
    expect(native0.angle, 'page raster is no longer in the upload frame after recognition').toBe(0);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check Tesseract.js parameters can be set.', () => {
  test('Config option tessedit_char_whitelist can be set', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/simple.png`]);
    await doc.recognize({
      config: {
        tessedit_char_whitelist: '0123456789',
      },
    });
    const txt = await doc.exportData('text');
    expect(/\d{3,}/.test(txt) && !/[A-Za-z]/.test(txt)).toBe(true);
  });

  test('Config option tessedit_char_whitelist can be restored', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/simple.png`]);
    await doc.recognize({
      config: {
        tessedit_char_whitelist: '',
      },
    });
    const txt = await doc.exportData('text');
    expect(txt).toBe('Tesseract.js');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check comparison between OCR versions.', () => {
  test('Errors in uploaded OCR data are corrected', async () => {
    // These functions still require various dependencies to be loaded to run properly.
    // In some future version this should be fixed.
    await scribe.init({ ocr: true, font: true });

    /** @type {Parameters<typeof doc.compareOCR>[2]} */
    const compOptions = {
      mode: 'comb',
      supplementComp: false,
    };

    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr_errors.hocr`]);

    await doc.importFilesSupp([`${ASSETS_PATH}/testocr_missing_word.hocr`], 'Missing Word');

    const wordsA = doc.getPage(0, { layer: 'User Upload' }).lines[0].words;
    wordsA[4].readings = [{ source: 'hocr', text: 'of', conf: 55 }, {
      source: 'hocr', text: '0f', conf: 60, rank: 2, msg: 'c1',
    }];
    const wordsB = doc.getPage(0, { layer: 'Missing Word' }).lines[0].words;
    wordsB[0].readings = [{ source: 'hocr', text: 'This', conf: 90 }, {
      source: 'hocr', text: 'Th1s', conf: 50, rank: 2, msg: 'c1',
    }];
    wordsB[2].readings = [{ source: 'hocr', text: 'of', conf: 100 }, {
      source: 'hocr', text: 'of.', conf: 40, rank: 2, msg: 'c1',
    }];

    const res = await doc.compareOCR('User Upload', 'Missing Word', compOptions);

    // The first word is present in the 'Missing Word' OCR data.
    const { words } = res.ocr[0].lines[0];
    expect(words[0].text).toBe('This');
    expect(words[0].readings,
      'a word the layers read differently keeps the surviving reading first, at the confidence its layer wrote, and ranks the losing reading and the dropped word\'s second choice by confidence')
      .toEqual([{ source: 'hocr', text: 'This', conf: 90 }, {
        source: 'hocr', text: 'Th1s', conf: 50, rank: 3, msg: 'c1',
      }, {
        source: 'hocr', text: 'ThAs', conf: 100, rank: 2,
      }]);
    expect([words[0].compTruth, words[0].matchTruth], 'a word the layers read differently is marked compared and unmatched').toEqual([true, false]);
    expect(words[3].text).toBe('lot');
    expect(words[3].readings, 'a word both layers read alike carries no readings list').toBe(undefined);
    expect([words[3].conf, words[3].compTruth, words[3].matchTruth], 'a word both layers read alike is marked compared and matched at full confidence').toEqual([100, true, true]);
    expect(words[1].text).toBe('is');
    expect(words[1].readings, 'a word the other layer did not read carries no readings list').toBe(undefined);
    expect([words[1].conf, words[1].compTruth], 'a word the other layer did not read is marked uncompared at zero confidence').toEqual([0, false]);
    expect(words[4].text).toBe('of');
    expect(words[4].readings,
      'a word the layers read alike, where either carried a list, keeps its own entry first at the confidence its layer wrote and ranks both layers\' second choices by confidence')
      .toEqual([{ source: 'hocr', text: 'of', conf: 55 }, {
        source: 'hocr', text: '0f', conf: 60, rank: 2, msg: 'c1',
      }, {
        source: 'hocr', text: 'of.', conf: 40, rank: 3, msg: 'c1',
      }]);
    expect([words[4].conf, words[4].matchTruth], 'a word the layers read alike is matched at full confidence whatever list it carries').toEqual([100, true]);
  });

  test('Comparisons handled correctly when word is missing from comparison OCR', async () => {
    /** @type {Parameters<typeof doc.compareOCR>[2]} */
    const compOptions1 = {
      mode: 'comb',
      supplementComp: false,
    };

    const res1 = await doc.compareOCR('User Upload', 'Missing Word', compOptions1);

    // The second word is missing in the 'Missing Word' OCR data, so the confidence should be 0 when compared to itself.
    expect(res1.ocr[0].lines[0].words[2].conf).toBe(0);

    /** @type {Parameters<typeof doc.compareOCR>[2]} */
    const compOptions2 = {
      mode: 'comb',
      supplementComp: true,
    };

    const res2 = await doc.compareOCR('User Upload', 'Missing Word', compOptions2);

    // When the `supplementComp` option is set to `true`, missing words should be supplemented with new recognition, so the confidence should be 100.
    expect(res2.ocr[0].lines[0].words[2].conf).toBe(100);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check monospace font detection and optimization (M.D.Fla.).', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/M.D.Fla._8_25-cv-03557-MSS-AEP_1_4_p6.pdf`]);
    await doc.recognize({ modeAdv: 'combined' });
  });

  test('NimbusMono is selected as serif default for monospace legal document', async () => {
    expect(doc.fonts.state.serifDefaultName).toBe('NimbusMono');
  });

  test('Font optimization is enabled and improves quality for monospace document', async () => {
    expect(doc.fonts.state.enableOpt).toBe(true);
    expect(doc.fonts.optMetrics.NimbusMono).toBeLessThan(doc.fonts.rawMetrics.NimbusMono);
  });

  test('Optimized NimbusMono font maintains uniform advance widths', async () => {
    const optFont = doc.fonts.opt.NimbusMono.normal.opentype;
    const advances = new Set();
    for (const char of 'abcdefghijklmnopqrstuvwxyz') {
      const glyph = optFont.charToGlyph(char);
      if (glyph && glyph.advanceWidth) advances.add(glyph.advanceWidth);
    }
    expect(advances.size).toBe(1);
  });

  test('The page\'s angle is its active page\'s after a recognition over the sheet\'s own text', () => {
    expect(doc.pageMetrics[0].angle, 'the page\'s angle does not follow the active page after a recognition over existing text').toBe(0);
  });

  test('Each row of the four-up transcript sheet imports as its own line', () => {
    const page = doc.getPage(0, { layer: 'pdf' });
    const texts = page.lines.map((line) => line.words.map((w) => w.text).join(' '));
    expect(page.lines.length, 'the native line count of the four-up sheet').toBe(119);
    expect(texts.slice(15, 17), 'row 4 of the left page and row 4 of the page printed beside it must each import as a line of their own').toEqual([
      '4 Q When you say "second one," I\'m going to -- I\'ll',
      '4 Q I take it that you, Mr. Welsh, and Mr. McConnell',
    ]);
    expect(doc.getPage(0).lines.length, 'the combined layer after recognition keeps every row of the sheet as its own line').toBe(119);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check vanilla recognition engine.', () => {
  test('Enabling vanillaMode option should use unmodified recognition engine', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/bill.png`]);
    // Under vanillaMode 'quality' runs the LSTM engine alone, which is the only engine that reads the header row asserted below.
    await doc.recognize({
      vanillaMode: true, mode: 'quality',
    });
    // This region contains text that is recognized by the modified engine
    // however is missed by the unmodified ("vanilla") engine.
    // This test confirms that the unmodified Tesseract.js engine was used.
    const txt = scribe.utils.ocr.getRegionText(doc.getPage(0),
      {
        left: 24, top: 54, right: 930, bottom: 91,
      });

    expect(txt, 'the vanilla LSTM reading of the header row').toBe('Debits Credits Balance');
    const debits = doc.getPage(0).lines.flatMap((line) => line.words).find((w) => w.text === 'Debits');
    expect(debits?.lang, 'a word recognized by the vanilla engine carries its language').toBe('eng');
    // Vanilla Tesseract's font and style output is unreliable, so the vanilla converter should never read it.
    expect(debits?.style.font, 'a word recognized by the vanilla engine carries no Tesseract font').toBe(null);
    expect(doc.getPage(0).lines[0].id, 'a line recognized by the vanilla engine does not carry an id of the form its page gives it').toMatch(/^line_[A-Za-z][0-9A-Za-z]{7}_1$/);
    expect(doc.getPage(0).textSource, 'a page recognized by the vanilla engine does not name it as the text source').toBe('tesseract');
  });

  test('A vanilla area read takes no page angle from the slope of the crop\'s lines', async () => {
    const skewed = await scribe.openDocument([`${ASSETS_PATH}/simple_paragraph_rot5.png`]);
    const area = await skewed.recognizePageImp(0, false, true, true, {
      rectangle: {
        left: 61, top: 14, width: 600, height: 80,
      },
      tessedit_pageseg_mode: '6',
    }, false, null, true);
    const areaPage = area.convert.page.pageObj;
    expect(areaPage.textSource, 'an area read with vanillaMode did not use the vanilla engine').toBe('tesseract');
    // Chrome and Node produce slightly different canvas pixels, which adds a stray token to the second line in Chrome.
    expect(areaPage.lines.map((line) => line.words.slice(0, 3).map((word) => word.text)), 'a vanilla area read of two skewed lines does not return them').toEqual([['INJ', 'announced', 'thjg'], ['With', 'a', '$350']]);
    expect(areaPage.lines[0].words.map((word) => word.text).join(' '), 'the first of two skewed lines is not read whole by the vanilla engine').toBe('INJ announced thjg morning the acquisition');
    expect(areaPage.angle, 'a vanilla area read took a page angle from the slope of the crop\'s lines').toBe(0);
    expect(skewed.pageMetrics[0].angle, 'an area read set the page\'s angle').toBe(null);
    await skewed.close();
  });

  test('Combined mode is rejected with vanillaMode, whose cores carry no merge', async () => {
    await expect(doc.recognize({ vanillaMode: true, modeAdv: 'combined' }), 'a vanilla run with modeAdv combined must throw rather than run one engine')
      .rejects.toThrow("modeAdv 'combined' is not available with vanillaMode");
  });

  test('The built-in engine comes back after a vanilla run in the same session', async () => {
    await doc.recognize({ mode: 'quality' });
    expect(doc.getPage(0).textSource, 'a run after a vanilla run in the same session still used the vanilla engine').toBe('scribe.js');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that the font evaluation follows the recognized pages.', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([
      `${ASSETS_PATH}/simple.png`, `${ASSETS_PATH}/italics_1.png`, `${ASSETS_PATH}/bill.png`,
      `${ASSETS_PATH}/analyst_report.png`, `${ASSETS_PATH}/article_italics.png`, `${ASSETS_PATH}/simple_paragraph.png`,
    ]);
    doc.rotatePages([5], 90);
    await doc.recognize({ modeAdv: 'legacy', ocrPages: [false, false, false, false, false, true] });
  });

  test('Every page\'s angle is its active page\'s after a run over one page, and the turn the user gave that page survives it', () => {
    expect(doc.pageMetrics.map((pm) => pm.angle), 'a page\'s angle does not follow its active page after a run over one page').toEqual([0, 0, 0, 0, 0, 0]);
    expect(doc.pageMetrics[5].rotation, 'recognizing a page reset the rotation the user gave it').toBe(90);
  });

  test('A run over the sixth page alone evaluates the fonts on that page', () => {
    expect(doc.fonts.rawMetrics.NimbusRoman, 'a run that left out the first five pages scored no font against the sixth').toBeLessThan(0.45);
    expect(doc.fonts.optMetrics.NimbusRoman, 'the optimized fonts were not scored against the sixth page').toBeLessThan(0.45);
    expect(doc.images.binary.filter(Boolean).length, 'a recognition left black-and-white pages in the store').toBe(0);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that a JPEG with an EXIF orientation reads as the page every viewer shows.', () => {
  /** @type {Array<{ label: string, taggedDoc: import('../../js/containers/scribeDoc.js').ScribeDoc }>} */
  const tagged = [];

  beforeAll(async () => {
    const upright = await ca.createImageBitmapFromData(await readAssetBytes(`${ASSETS_PATH}/simple.jpg`));
    for (const littleEndian of [false, true]) {
      const jpeg = await orientedJpeg(upright, 6, { littleEndian });
      const taggedDoc = await scribe.openDocument({ imageFiles: [jpeg.buffer] });
      await taggedDoc.recognize({ langs: ['eng'] });
      tagged.push({ label: littleEndian ? 'little-endian EXIF' : 'big-endian EXIF', taggedDoc });
    }
    ca.closeDrawable(upright);
  });

  test('The page takes the displayed size', () => {
    for (const { label, taggedDoc } of tagged) {
      expect(taggedDoc.pageMetrics[0].dims, `${label}: the page size is the stored frame, not the displayed frame`).toEqual({ width: 320, height: 180 });
    }
  });

  test('The text reads upright and its box lands where the untagged picture puts it', async () => {
    for (const { label, taggedDoc } of tagged) {
      expect(await taggedDoc.exportData('txt'), `${label}: the engine did not read the page upright`).toBe('Tesseract.js');
      const words = docPages(taggedDoc)[0]?.lines.flatMap((line) => line.words) ?? [];
      expect(words.map((word) => word.text), `${label}: the page does not hold its one word`).toEqual(['Tesseract.js']);
      expect(edgeDiff(words[0].bbox, [82, 76, 216, 99]), `${label}: the word box is not in the displayed page's frame`).toBeLessThanOrEqual(2);
    }
  });

  test('The black-and-white page is made in the displayed frame', async () => {
    for (const { label, taggedDoc } of tagged) {
      const binary = /** @type {import('../../js/objects/imageObjects.js').ImageWrapper} */ (await taggedDoc.images.getBinary(0));
      const bitmap = await ca.createImageBitmapFromData(/** @type {Uint8Array} */ (binary.bytes));
      expect([bitmap.width, bitmap.height], `${label}: the black-and-white page is in the stored frame`).toEqual([320, 180]);
      ca.closeDrawable(bitmap);
    }
  });

  afterAll(async () => {
    for (const { taggedDoc } of tagged) await taggedDoc.close();
  });
});

describe('Check that a run which does not finish leaves the document as it was.', () => {
  const wordCount = (layer) => layer.reduce((n, page) => n + page.lines.reduce((m, line) => m + line.words.length, 0), 0);
  const rejection = (promise) => promise.then(() => null, (err) => err);

  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`]);
    await doc.textReady;
  });

  test('A run whose signal is already aborted rejects and changes nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await rejection(doc.recognize({ langs: ['eng'], ocrPages: 'all', signal: controller.signal }));
    expect(err?.name, 'a run on an aborted signal rejects with an AbortError').toBe('AbortError');
    expect(doc.activeLayer, 'the parsed text stays the active layer after an aborted run').toBe('pdf');
    expect(wordCount(docPages(doc)), 'the active text is untouched by an aborted run').toBe(497);
    expect(doc.getPage(0).lines[0].words[0].text, 'the first word after an aborted run').toBe('WHISTLEBLOWERS');
    expect(doc.inputData.ocrApplied, 'no page is marked OCR-applied by an aborted run').toBe(null);
  });

  // Regression: the run pointed the active layer at its empty result before any page landed, and a failure left it there.
  test('A run that fails on a missing language file rejects and changes nothing', async () => {
    const err = await rejection(doc.recognize({ langs: ['zzz'], ocrPages: 'all' }));
    expect(String(err?.message ?? err), 'a run on a language that cannot load rejects, naming the file').toMatch(/zzz\.traineddata/);
    expect(doc.activeLayer, 'the parsed text stays the active layer after a failed run').toBe('pdf');
    expect(wordCount(docPages(doc)), 'the active text is untouched by a failed run').toBe(497);
    expect(doc.getPage(0).lines[0].words[0].text, 'the first word after a failed run').toBe('WHISTLEBLOWERS');
    expect(doc.inputData.ocrApplied, 'no page is marked OCR-applied by a failed run').toBe(null);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});
