import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { ASSETS_PATH, LANG_PATH } from './_paths.js';
import { docxPart } from './_docx.js';

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let doc;

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// Using arrow functions breaks references to `this`.

describe('Check cleanup functions allow for resetting module.', () => {
  test('Check that cleanup functions work properly', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/chi_eng_mixed_sample.pdf`]);
    await scribe.terminate();
    await scribe.init();
    doc = await scribe.openDocument([`${ASSETS_PATH}/chi_eng_mixed_sample.pdf`]);
  });

  test('A Chinese and English PDF exports a .docx declaring both languages in its document default', async () => {
    const docxData = /** @type {ArrayBuffer} */ (await doc.exportData('docx'));
    expect(await docxPart(docxData, 'word/styles.xml'), 'the document default does not name English for Latin text and Chinese for East Asian text').toContain('<w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>');
    expect(await docxPart(docxData, 'word/settings.xml'), 'the theme font language does not name Chinese for East Asian text').toContain('<w:themeFontLang w:val="en-US" w:eastAsia="zh-CN"/>');
    expect(await docxPart(docxData, 'word/document.xml'), 'words that fill different script slots carry run-level language tags').not.toContain('<w:lang');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('extractText function can be used with .xml imports.', () => {
  test('Should recognize basic .jpg image using single function', async () => {
    const txt = await scribe.extractText([`${ASSETS_PATH}/econometrica_example.abbyy.xml`]);
    expect(txt.slice(0, 17)).toBe('Check for updates');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Files of unsupported types are refused.', () => {
  test('Opening only GIF, BMP and TIFF files rejects instead of resolving an empty document', async () => {
    /** @type {string[]} */
    const warnings = [];
    const warningHandler0 = scribe.opt.warningHandler;
    scribe.opt.warningHandler = (message) => warnings.push(message);
    try {
      await expect(scribe.openDocument([`${ASSETS_PATH}/testocr.gif`, `${ASSETS_PATH}/testocr_crop.bmp`, `${ASSETS_PATH}/testocr.tif`]),
        'an open with no readable file rejects rather than yielding a zero-page document').rejects.toThrow('No supported files found.');
    } finally {
      scribe.opt.warningHandler = warningHandler0;
    }
    expect(warnings, 'the refused extensions are named in one warning').toEqual(['Import includes unsupported file types: gif, bmp, tif']);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});
