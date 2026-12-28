import {
  describe, test, expect, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { writeHtmlFragment } from '../../js/export/writeHtml.js';
import { ASSETS_PATH, LANG_PATH, readAssetBytes } from './_paths.js';
import { docPages } from './_pages.js';

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

// Using arrow functions breaks references to `this`.

describe('Check export for .html files.', () => {
  test('HTML export references the CDN by default and embeds fonts only with embedFonts', async () => {
    const doc = await scribe.openDocument([`${ASSETS_PATH}/testocr.png`, `${ASSETS_PATH}/testocr.abbyy.xml`]);

    // Default: reference the jsDelivr CDN, with no inline font bytes.
    const cdnHtml = /** @type {string} */ (await doc.exportData('html', { displayMode: 'proof' }));
    const cdnFaceCount = (cdnHtml.match(/@font-face/g) || []).length;
    expect(cdnFaceCount).toBe(1);
    const { version, linkedFonts } = JSON.parse(new TextDecoder().decode(await readAssetBytes(`${ASSETS_PATH}/../../package.json`)));
    const cdnFonts = `https://cdn.jsdelivr.net/npm/scribe.js-ocr@${linkedFonts.release}/fonts/all`;
    expect(cdnHtml, 'an exported file links the fonts of another release than package.json records').toContain(`src: url('${cdnFonts}/NimbusSans-Regular.woff')`);
    expect(cdnHtml).not.toContain('data:font/');
    if (isNode) {
      const { linkedFontsDigest } = await import('../../dev/pinFontRelease.js');
      const stale = linkedFontsDigest() !== linkedFonts.sha256 && version !== linkedFonts.checkedAt;
      expect(stale, 'the version was raised without `npm version` after a font changed, so exported files link the old fonts').toBe(false);
    }

    // Opt-in: a self-contained file that opens offline / from `file://` with no remote URL.
    const embeddedHtml = /** @type {string} */ (await doc.exportData('html', {
      displayMode: 'proof', embedFonts: true, ligatures: true, kerning: false,
    }));
    expect(embeddedHtml).not.toContain('cdn.jsdelivr.net');
    expect(embeddedHtml).not.toContain("src: url('http");
    const embeddedFaceCount = (embeddedHtml.match(/@font-face/g) || []).length;
    expect(embeddedFaceCount).toBe(1);
    const dataFontCount = (embeddedHtml.match(/src: url\('data:font\//g) || []).length;
    expect(dataFontCount).toBe(1);
    // This document's single face is the built-in NimbusSans woff.
    expect(embeddedHtml).toContain("src: url('data:font/woff;base64,");
    expect(embeddedHtml, 'the `ligatures` option passed to the export drew no joined letter').toContain('>ﬁle</span>');
    expect(embeddedHtml, 'the `kerning` option passed to the export did not reach the page style').toContain('font-kerning:none');

    const plainHtml = /** @type {string} */ (await doc.exportData('html', { displayMode: 'proof', reflow: false, htmlFitWindow: false }));
    expect(plainHtml, 'the default HTML export differs from the export with reflow and htmlFitWindow at their defaults').toBe(cdnHtml);
    expect(cdnHtml, 'the exported file carries paragraph ids, which only the viewer fragment carries').not.toContain('data-par=');

    const fitHtml = /** @type {string} */ (await doc.exportData('html', { displayMode: 'proof', htmlFitWindow: true }));
    const fitRule = '  body {\n    zoom:min(1, tan(atan2(calc(100vw - 20px), 640px)));\n  }\n';
    expect(fitHtml, 'htmlFitWindow adds no scale rule sized to the widest page').toContain(fitRule);
    expect(fitHtml.replace(fitRule, ''), 'htmlFitWindow changes the file beyond the scale rule').toBe(cdnHtml);

    // The viewer's Export preview renders this fragment, so the fragment's markup and style rules must be the exported file's own.
    const fragmentParams = {
      ocrPages: docPages(doc), docFonts: doc.fonts, pageMetrics: doc.pageMetrics, displayMode: /** @type {const} */ ('proof'),
    };
    const fragment = writeHtmlFragment(fragmentParams);
    expect(cdnHtml, "the fragment's body is not the file's body").toContain(`<body>\n${fragment.body}</body>`);
    expect(cdnHtml, "the fragment's style rules are not the file's").toContain(`<style>\n${fragment.style}  @font-face`);
    const idFragment = writeHtmlFragment({ ...fragmentParams, parIds: true });
    expect([...idFragment.body.matchAll(/ data-par="([^"]*)"/g)].map((m) => m[1]), 'the fragment with paragraph ids does not carry each line\'s paragraph id')
      .toEqual(['par_oHg9iJ4y_1', 'par_oHg9iJ4y_1', 'par_oHg9iJ4y_1', 'par_oHg9iJ4y_2', 'par_oHg9iJ4y_2', 'par_oHg9iJ4y_2', 'par_oHg9iJ4y_2', 'par_oHg9iJ4y_2']);
    expect(idFragment.body.replace(/ data-par="[^"]*"/g, ''), 'the paragraph ids change the fragment beyond the attribute').toBe(fragment.body);

    const line = doc.getPage(0).lines[3];
    const [plain, smallCaps, mixed] = line.words;
    plain.text = 'A<B>C';
    plain.id = 'word"1';
    smallCaps.text = 'D<E>F';
    smallCaps.style.smallCaps = true;
    mixed.text = 'G<H>I';
    mixed.styleRuns = [{ i: 1, style: { bold: true } }];
    /** @type {OcrPar} */ (line.par).id = 'par"2';
    const bracketHtml = /** @type {string} */ (await doc.exportData('html', { displayMode: 'proof' }));
    expect(bracketHtml, 'angle brackets in a word are written as a tag').toContain('>A&lt;B&gt;C</span>');
    expect(bracketHtml, 'angle brackets in a small-caps word are written as a tag').toContain('>D&lt;E&gt;F</span>');
    expect(bracketHtml, 'angle brackets in a word with mixed styles are written as a tag').toContain('>&lt;H&gt;I</span>');
    expect(bracketHtml, 'a quote in a word id ends its attribute').toContain(' id="word&quot;1"');
    expect(bracketHtml, 'a file does not declare the bold font that only part of a word is drawn in').toContain(`src: url('${cdnFonts}/NimbusSans-Bold.woff')`);
    const bracketParams = { ...fragmentParams, ocrPages: docPages(doc), parIds: true };
    expect(writeHtmlFragment(bracketParams).body, 'a quote in a paragraph id ends its attribute in the page view').toContain(' data-par="par&quot;2"');
    expect(writeHtmlFragment({ ...bracketParams, reflowText: true }).body, 'a quote in a paragraph id ends its attribute in the reflowed view').toContain(' data-par="par&quot;2"');

    const { lines } = line.page;
    for (const word of lines[0].words) word.style.font = 'Gothic';
    const addedSrc = /** @type {ArrayBuffer} */ ((await readAssetBytes(`${ASSETS_PATH}/../../fonts/fallback/NotoSansHebrew-Regular.ttf`)).buffer);
    const { family } = await doc.addFont(addedSrc);
    for (const word of lines[7].words) word.style.font = family;
    lines[7].words[2].styleRuns = [{ i: 1, style: { italic: true } }];
    const fontsHtml = /** @type {string} */ (await doc.exportData('html', { displayMode: 'proof' }));
    const fontsFragment = writeHtmlFragment({ ...fragmentParams, ocrPages: /** @type {Array<OcrPage>} */ (docPages(doc)) });
    expect(fontsHtml, 'the preview of a document with an added font is not what its exported file shows').toContain(`<body>\n${fontsFragment.body}</body>`);
    expect(fontsHtml, 'Gothic is linked under a file name that does not exist').toContain(`src: url('${cdnFonts}/URWGothicBook-Regular.woff')`);
    expect(fontsHtml, 'part of a word is not drawn in the font that stands in for a style its own font lacks')
      .toContain('<span style="font-family:NimbusSans;font-style:italic;font-weight:normal;">umped</span>');
    expect(fontsHtml, 'a file does not declare the font that stands in for a missing style').toContain(`src: url('${cdnFonts}/NimbusSans-Italic.woff')`);

    const [, addedUrl, addedBase64] = /'Noto_20_Sans_20_Hebrew d\d+';[^}]+(url\('data:font\/ttf;base64,([^']+)'\))/.exec(fontsHtml) || [];
    expect(typeof addedUrl, 'a file with linked fonts does not hold the font the document added').toBe('string');
    const added = new DataView(Uint8Array.from(atob(addedBase64), (c) => c.charCodeAt(0)).buffer);
    /** @type {Object<string, number>} */
    const tableOffsets = {};
    for (let i = 12; i < 12 + 16 * added.getUint16(4); i += 16) {
      tableOffsets[String.fromCharCode(...new Uint8Array(added.buffer, i, 4))] = added.getUint32(i + 8);
    }
    expect(added.getUint16(tableOffsets.maxp + 4), 'a file holds other letters of the added font than the ones it uses').toBe(21);
    expect([added.getUint16(tableOffsets['OS/2'] + 74), added.getUint16(tableOffsets['OS/2'] + 76)], 'the added font lost the line metrics that placed its lines').toEqual([1068, 292]);
    expect('GPOS' in tableOffsets, 'the added font lost the kerning that spaced its words').toBe(true);
    if (!isNode) {
      const face = await new FontFace('added', addedUrl).load().catch(() => null);
      expect(face?.status, 'the browser refuses the part of the added font a file holds').toBe('loaded');
    }

    await doc.clear();
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});
