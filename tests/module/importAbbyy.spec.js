import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { ASSETS_PATH, LANG_PATH } from './_paths.js';

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let doc;

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// Using arrow functions breaks references to `this`.

describe('Check Abbyy XML import function.', () => {
  test('Should import Abbyy XML with PNG image', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/ascenders_descenders_test.png`,
      `${ASSETS_PATH}/ascenders_descenders_test.abbyy.xml`]);
    expect(await doc.images.native[0], 'the uploaded raster is no longer in its slot after an OCR-file import').toBe(await doc.images.nativeSrc[0]);
    expect(doc.images.binary[0], 'the import kept the black-and-white page its font evaluation read').toBe(undefined);
  });

  test('Should correctly import text content from Abbyy XML (default settings)', async () => {
    const text1 = doc.getPage(0).lines[0].words.map((x) => x.text).join(' ');
    const text2 = doc.getPage(0).lines[1].words.map((x) => x.text).join(' ');
    const text3 = doc.getPage(0).lines[2].words.map((x) => x.text).join(' ');

    expect(text1).toBe('Ascenders On');
    expect(text2).toBe('query png');
    expect(text3).toBe('we can');
    expect([doc.getPage(0).lines[0].id, doc.getPage(0).pars[0].id], 'a line or paragraph of an Abbyy import does not carry the id its page gives it')
      .toEqual(['line_FadXBVNG_1', 'par_FadXBVNG_1']);
  });

  test('A drop-cap word of only an unrecognized-character mark does not abort the font evaluation', async () => {
    const line = doc.getPage(0).lines[0];
    const height = line.bbox.bottom - line.bbox.top;
    const mark = new scribe.utils.ocr.OcrWord(line, 'word_mark', '■', {
      left: line.bbox.left, top: line.bbox.top, right: line.bbox.left + height, bottom: line.bbox.bottom,
    });
    mark.style.dropcap = true;
    mark.visualCoords = true;
    line.words.push(mark);
    await doc.runOptimization();
    expect(scribe.utils.calcWordMetrics(mark, doc.fonts).fontSize, 'a mark the font cannot measure is sized from its box height').toBeCloseTo(40.48, 2);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check Abbyy XML import function.', () => {
  test('Should import Abbyy XML without image/PDF inputs', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/econometrica_example.abbyy.xml`]);
  });

  test('Should correctly import smallcaps attribute', async () => {
    const text1 = doc.getPage(0).lines[4].words.map((x) => x.text).join(' ');

    const text2 = doc.getPage(0).lines[23].words.map((x) => x.text).join(' ');

    expect(text1).toBe('Shubhdeep Deb');

    expect(text2).toBe('Wage inequality in the United States has risen sharply since the 1980s. The skill');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that text orientation is handled correctly in Abbyy imports (simple layout).', () => {
  test('Lines printed at exactly 90/180/270 degrees have orientation detected correctly', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr_all_orientations.abbyy.xml`]);
    expect(doc.getPage(0).lines[0].words[0].line.orientation).toBe(0);
    expect(doc.getPage(1).lines[0].words[0].line.orientation).toBe(0);
    expect(doc.getPage(2).lines[0].words[0].line.orientation).toBe(0);
    expect(doc.getPage(3).lines[0].words[0].line.orientation).toBe(3);
    expect(doc.getPage(4).lines[0].words[0].line.orientation).toBe(3);
    expect(doc.getPage(5).lines[0].words[0].line.orientation).toBe(3);
    expect(doc.getPage(6).lines[0].words[0].line.orientation).toBe(2);
    expect(doc.getPage(7).lines[0].words[0].line.orientation).toBe(2);
    expect(doc.getPage(8).lines[0].words[0].line.orientation).toBe(2);
    expect(doc.getPage(9).lines[0].words[0].line.orientation).toBe(1);
    expect(doc.getPage(10).lines[0].words[0].line.orientation).toBe(1);
    expect(doc.getPage(11).lines[0].words[0].line.orientation).toBe(1);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that text orientation is handled correctly in Abbyy imports.', () => {
  test('Lines printed at exactly 90/180/270 degrees have orientation detected correctly', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.abbyy.xml`]);
    expect(doc.getPage(0).lines[2].words[0].line.orientation).toBe(3);
    expect(doc.getPage(3).lines[2].words[0].line.orientation).toBe(2);
    expect(doc.getPage(2).lines[2].words[0].line.orientation).toBe(1);
  });

  // The following tests compare the coordinates of a rotated line to the same line in a non-rotated version of the same document.
  test('Lines oriented at 90 degrees counterclockwise have coordinates calculated correctly', async () => {
    expect(Math.abs((doc.getPage(0).lines[2].words[0].bbox.left) - (doc.getPage(1).lines[2].words[0].bbox.left))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(0).lines[2].words[0].bbox.right) - (doc.getPage(1).lines[2].words[0].bbox.right))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(0).lines[2].words[0].bbox.top) - (doc.getPage(1).lines[2].words[0].bbox.top))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(0).lines[2].words[0].bbox.bottom) - (doc.getPage(1).lines[2].words[0].bbox.bottom))).toBeLessThanOrEqual(1);
  });

  test('Lines oriented at 90 degrees clockwise have coordinates calculated correctly', async () => {
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.left) - (doc.getPage(1).lines[2].words[0].bbox.left))).toBeLessThanOrEqual(1);
    // This requires a larger tolerance, however the issue appears to be with the input rather than the parsing.
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.right) - (doc.getPage(1).lines[2].words[0].bbox.right))).toBeLessThanOrEqual(2);
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.top) - (doc.getPage(1).lines[2].words[0].bbox.top))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.bottom) - (doc.getPage(1).lines[2].words[0].bbox.bottom))).toBeLessThanOrEqual(1);
  });

  test('Lines oriented at 180 degrees have coordinates calculated correctly', async () => {
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.left) - (doc.getPage(1).lines[2].words[0].bbox.left))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.right) - (doc.getPage(1).lines[2].words[0].bbox.right))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.top) - (doc.getPage(1).lines[2].words[0].bbox.top))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.bottom) - (doc.getPage(1).lines[2].words[0].bbox.bottom))).toBeLessThanOrEqual(1);
  });

  test('Lines oriented at 90/180/270 degrees have line rotation detected correctly', async () => {
    expect(Math.abs((doc.getPage(4).lines[0].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(6).lines[0].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(8).lines[0].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(10).lines[0].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(5).lines[0].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(7).lines[0].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(9).lines[0].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(11).lines[0].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);

    expect(Math.abs((doc.pageMetrics[4].angle) - (5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[6].angle) - (5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[8].angle) - (5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[10].angle) - (5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[5].angle) - (-5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[7].angle) - (-5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[9].angle) - (-5))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.pageMetrics[11].angle) - (-5))).toBeLessThanOrEqual(1);
  });

  test('Two readings of a turned page compare by where their words lie, whatever frame each stores them in', async () => {
    await doc.importFilesSupp([`${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.alto.xml`], 'Ground Truth');
    const res = await doc.compareOCR('active', 'Ground Truth');
    const quarter = res.metrics[2];
    expect(quarter.total, 'the quarter-turned page counts every word of the upright reading').toBe(240);
    expect(quarter.correct, 'the quarter-turned page matches its words across the two frames').toBe(177);
    expect(quarter.incorrect, 'the quarter-turned page reads the same words wrong across the two frames').toBe(13);
    expect(quarter.missed, 'the quarter-turned page misses only the words the readings place apart').toBe(50);
    expect(quarter.extra, 'the quarter-turned page counts the ABBYY words the ALTO reading lacks as extra').toBe(15);
    expect(quarter.extraOutsideText, 'an extra word outside the other reading\'s text lines counts as outside the text').toBe(15);
    const upsideDown = res.metrics[3];
    expect(upsideDown.total, 'the upside-down page counts every word of the upright reading').toBe(195);
    expect(upsideDown.correct, 'the upside-down page matches its words across the two frames').toBe(184);
    expect(upsideDown.incorrect, 'the upside-down page reads the same words wrong across the two frames').toBe(11);
    expect(upsideDown.missed, 'the upside-down page misses no word across the two frames').toBe(0);
    expect(upsideDown.extra, 'the upside-down page counts the ABBYY words the ALTO reading lacks as extra').toBe(15);
    expect(upsideDown.extraOutsideText, 'an extra word outside the other reading\'s text lines counts as outside the text').toBe(15);
  });

  test('A reading of another pixel shape compares with the page\'s reading word for word, on upright and turned pages alike', async () => {
    const abbyyFile = `${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.abbyy.xml`;
    const abbyyText = typeof process !== 'undefined' && process.versions?.node
      ? await (await import('node:fs/promises')).readFile(abbyyFile, 'utf-8') : await (await fetch(abbyyFile)).text();
    const wide = abbyyText.replace(/\b(l|r|width)="(\d+)"/g, (_, key, v) => `${key}="${Number(v) * 2}"`);
    /** @type {Array<string>} */
    const warnings = [];
    const warningHandlerPrev = doc.warningHandler;
    doc.warningHandler = ({ message }) => { warnings.push(message); };
    await doc.importFilesSupp([new File([wide], 'wide.abbyy.xml')], 'Wide');
    doc.warningHandler = warningHandlerPrev;
    expect(warnings.length, 'a reading whose page has other proportions than the page was not reported once for each of the 12 pages').toBe(12);
    expect(warnings.find((message) => message.startsWith('Page 3:')), 'the warning for a reading of other proportions does not name the page and both sizes')
      .toBe('Page 3: the imported text was made for a page of 5100 by 3300 pixels and this page is 2550 by 3300, so its words were fitted to the page and may not lie on the print.');
    const res = await doc.compareOCR('active', 'Wide');
    expect([0, 2, 3].map((n) => [res.metrics[n].total, res.metrics[n].correct, res.metrics[n].extra]),
      'a reading of another pixel shape does not match the page\'s own reading word for word on the upright, the quarter-turned and the upside-down page')
      .toEqual([[211, 211, 0], [196, 196, 0], [206, 206, 0]]);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that empty pages are handled correctly in Abbyy imports.', () => {
  test('Check that empty pages are handled correctly in Abbyy imports.', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/yearbook_of_foreign_trade_statistics_of_poland_2024.abbyy.xml`]);
    expect(doc.getPage(0).lines.length).toBe(7);
    expect(doc.getPage(1).lines.length).toBe(0);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that font style is detected for Abbyy xml imports.', () => {
  test('Bold style is detected', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/complaint_1.abbyy.xml`]);
    expect(doc.getPage(1).lines[3].words[0].style.bold).toBe(true);
    expect(doc.getPage(1).lines[3].words[0].style.italic).toBe(false);
    expect(doc.getPage(1).lines[3].words[0].style.underline).toBe(false);
  });

  test('Bold + italic style is detected', async () => {
    expect(doc.getPage(0).lines[1].words[0].style.italic).toBe(true);
    expect(doc.getPage(0).lines[1].words[0].style.bold).toBe(true);
    expect(doc.getPage(0).lines[1].words[0].style.underline).toBe(false);
  });

  test('Italic style is detected', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/E.D.Mich._2_12-cv-13821-AC-DRG_1_0.xml`]);
    expect(doc.getPage(0).lines[30].words[0].style.italic).toBe(true);
    expect(doc.getPage(0).lines[30].words[0].style.bold).toBe(false);
    expect(doc.getPage(0).lines[30].words[0].style.underline).toBe(false);
  });

  test('Bold + underlined style is detected', async () => {
    expect(doc.getPage(0).lines[22].words[0].style.italic).toBe(false);
    expect(doc.getPage(0).lines[22].words[0].style.bold).toBe(true);
    expect(doc.getPage(0).lines[22].words[0].style.underline).toBe(true);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check Abbyy XML table import.', () => {
  test('Should import Abbyy XML with PDF document', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/border_patrol_tables.abbyy.xml`]);

    expect(doc.getPage(0).lines.length > 0).toBe(true);
  });

  test('Should correctly import table structures from Abbyy XML', async () => {
    expect(doc.layoutDataTables.pages[0].tables.length === 1).toBe(true);
    expect(doc.layoutDataTables.pages[0].tables[0].boxes.length === 10).toBe(true);
    expect(doc.layoutDataTables.pages[0].tables[0].detectionMethod, 'vendor table provenance is recorded in detectionMethod').toBe('abbyy');
    expect([doc.layoutDataTables.pages[0].tables[0].id, doc.layoutDataTables.pages[0].tables[0].boxes[9].id], 'a table or column of an Abbyy import does not carry the id its page gives it')
      .toEqual(['table_o7ztElD6_1', 'col_o7ztElD6_1_10']);
  });

  test('Should correctly import table structures from Abbyy XML', async () => {
    expect(doc.layoutDataTables.pages[0].tables.length === 1).toBe(true);

    expect(doc.layoutDataTables.pages[0].tables[0].boxes.length === 10).toBe(true);
  });

  test('Should populate rowBounds from Abbyy cell data', async () => {
    const table = doc.layoutDataTables.pages[0].tables[0];
    expect(table.rowBounds && table.rowBounds.length).toBe(25);
    expect(table.rowBounds && table.rowBounds[0]).toBe(544);
    expect(table.rowBounds && table.rowBounds[1]).toBe(622);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});
