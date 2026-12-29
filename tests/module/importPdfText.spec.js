import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { extractPDFTextDirect } from '../../js/pdf/parsePdfDoc.js';
import { writeHtmlFragment } from '../../js/export/writeHtml.js';
import { ASSETS_PATH, LANG_PATH } from './_paths.js';
import { NO_PARAGRAPH_FAULTS, paragraphFaults, strayFields } from './_ocrFields.js';
import { detectHeadingBookmarks } from '../../js/objects/outlineObjects.js';
import { hasBrokenFontRun, selectOcrPages } from '../../js/pdf/ocrPageSelection.js';
import { docPages } from './_pages.js';
import { hocrAtScale } from './_scaledOcr.js';

const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

/** @param {string} pdfPath */
async function readPdfBytes(pdfPath) {
  if (isNode) {
    const { readFile } = await import('node:fs/promises');
    return new Uint8Array(await readFile(pdfPath));
  }
  const response = await fetch(pdfPath);
  return new Uint8Array(await response.arrayBuffer());
}

/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
let doc;

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// Using arrow functions breaks references to `this`.

// This file contains many seemingly duplicative tests.
// In all cases, there are slight differences in the PDFs being imported, such that one test may fail while another passes.

describe('Check stylistic ligatures are normalized in PDF text extraction.', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`]);
  });

  test('Word with the fi ligature is extracted with separate f and i', async () => {
    expect(doc.getPage(0).lines[46].words[8].text).toBe('firm');
    expect(doc.getPage(0).lines[13].words[3].text).toBe('firms;');
    expect(doc.getPage(0).lines[17].words[3].text).toBe('firm’s');
  });

  test('Lines, paragraphs and footnote links carry the ids every import of the file gives them', async () => {
    const page = doc.getPage(0);
    expect([page.lines[0].id, page.lines[46].id], 'a line of a PDF import does not carry the id its page gives it').toEqual(['line_tyuR2ceg_1', 'line_tyuR2ceg_47']);
    expect([page.pars[0].id, page.pars[5].id], 'a paragraph of a PDF import does not carry the id its page gives it').toEqual(['par_tyuR2ceg_1', 'par_tyuR2ceg_6']);
    const refs = page.lines.flatMap((line) => line.words).filter((word) => word.footnoteParId);
    expect(refs.map((word) => word.footnoteParId), 'a footnote reference does not name its note by the id the note carries').toEqual(['par_tyuR2ceg_4', 'par_tyuR2ceg_5', 'par_tyuR2ceg_6']);
    expect(refs.map((word) => page.pars.find((par) => par.id === word.footnoteParId)?.type), 'a footnote reference names a paragraph that is not a note').toEqual(['footnote', 'footnote', 'footnote']);
  });

  test('A quote typed with a straight apostrophe highlights the word printed with a curly one', () => {
    const quoted = doc.addHighlights([{ page: 0, text: "firm's" }]);
    expect(quoted.groups.map((group) => group.bbox), 'a quote typed "firm\'s" does not highlight the word printed "firm’s"')
      .toEqual([{
        left: 759, top: 1119.11, right: 862, bottom: 1153.98,
      }]);
    const narrowed = doc.addHighlights([{
      page: 0, startLine: 17, endLine: 17, text: "firm's auditor, bankers,",
    }]);
    expect(narrowed.groups[0].bbox, 'a quote typed with a straight apostrophe does not narrow line 17 to the words it quotes')
      .toEqual({
        left: 759, top: 1119.11, right: 1185, bottom: 1153.98,
      });
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Trailing punctuation across italic/roman style boundaries (070823vanliere.pdf).', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/070823vanliere.pdf`]);
  });

  test('Italic title "Reference Guide" with trailing roman comma stays as one word', () => {
    const line = doc.getPage(14).lines[24];
    expect(line.words.map((w) => w.text)).toEqual(
      ['a', 'dog?', 'Does', 'she', 'live', 'within', '10', 'miles?)”.', 'Reference', 'Guide,', 'p.', '241.'],
    );
  });

  test('Roman style of the trailing comma is captured as a style run on the italic word', () => {
    const words = doc.getPage(14).lines[24].words;
    expect(words[9].style.italic, 'italic body style lost on the mixed-style word').toBe(true);
    expect(words[9].styleRuns, 'roman trailing comma not captured as a style run on native-PDF import').toEqual([{ i: 5, style: { italic: false } }]);
    expect(words[8].styleRuns, 'uniform-style word should carry no style runs').toBeUndefined();

    // This PDF has bookmarks, so its heading anchors are what once landed on the pages in a previous, bugged version.
    expect(strayFields(doc).page, 'parse-time data was written onto OcrPage, so it serializes into every .scribe export').toEqual([]);
    expect(paragraphFaults(doc), 'the import links a line and its paragraph on one side only').toEqual(NO_PARAGRAPH_FAULTS);
  });

  test('A one-page export of the sparse cover re-imports with its text active', async () => {
    // The cover alone has too little text to pass the verdict's volume thresholds, so the re-import is labeled image-based.
    // Nothing in its parsed text is invisible, garbled or drawn by a broken font, so the text must still become the active layer.
    const one = await doc.exportData('pdf', { minPage: 0, maxPage: 0 });
    const re = await scribe.openDocument({ pdfFiles: [one] });
    expect(docPages(re).length, 'the one-page export of a sparse cover must open with an active text layer').toBe(1);
    expect(re.getPage(0).lines.map((l) => l.words.map((w) => w.text).join(' ')), 'the cover\'s two lines must re-import as the source draws them')
      .toEqual(['Exhibit 4–Public Version of the', 'Expert Report of Kent Van Liere, Ph.D.']);
    await re.close();
  });

  test('A quote typed with a curly apostrophe highlights the word printed with a straight one', () => {
    const { groups } = doc.addHighlights([{ page: 32, text: 'Lloyd’s' }]);
    expect(groups.map((group) => group.bbox), 'a quote typed "Lloyd’s" does not highlight the word printed "Lloyd\'s"')
      .toEqual([{
        left: 1765, top: 2654, right: 1912, bottom: 2696,
      }]);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check PDF text import language support.', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/chi_eng_mixed_sample.pdf`]);
  });

  test('Should import Chinese characters', async () => {
    const text1 = doc.getPage(0).lines[2].words.map((x) => x.text).join(' ');

    expect(text1).toBe('嚴 重 特 殊 傳 染 性 肺 炎 指 定 處 所 隔 離 通 知 書 及 提 審 權 利 告 知');
  });

  test('Should load chi_sim font so getWordFont works on Chinese words', async () => {
    const { FontCont } = await import('../../js/containers/fontContainer.js');
    const chiWord = doc.getPage(0).lines.flatMap((l) => l.words).find((w) => w.lang === 'chi_sim');
    expect(chiWord).toBeDefined();
    expect(FontCont.getWordFont(chiWord).family).toBe('NotoSansSC');
  });

  test('A native-text PDF has no invisible OCR layer to estimate', async () => {
    const quality = await doc.estimateOcrLayerQuality();
    expect(quality.status, 'a page of visible text with no invisible characters is out of scope').toBe('out-of-scope');
    expect(quality.pages, 'no page carries invisible text over a graphic').toBe(0);
    expect(quality.estimatedAccuracy, 'no estimate is given out of scope').toBe(null);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check small caps are detected in PDF imports.', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/small_caps_examples.pdf`]);
  });

  test('A symbol footnote whose asterisk closes a title word links to it, and the exports make a footnote of it', async () => {
    const page = doc.getPage(1);
    const note = page.pars.find((par) => par.type === 'footnote' && par.lines[0].words[0].text === '*');
    const ref = page.lines.flatMap((line) => line.words).find((word) => word.footnoteParId === note?.id);
    expect(ref?.text, 'the title word that ends with the asterisk is the note\'s reference').toBe('EVIDENCE*');
    const html = /** @type {string} */ (await doc.exportData('html', { reflow: true, includeImages: false, pageArr: [1] }));
    expect(html, 'the article keeps the title word and links its asterisk to the note')
      .toMatch(/EVIDENCE<sup class="scribe-fnref"><a href="#scribe-fn-par_ScQRF5NZ_7" id="scribe-fnref-par_ScQRF5NZ_7">\*<\/a><\/sup><\/h1>/);
    expect(html, 'the note is gathered under its asterisk, without the page\'s own asterisk word')
      .toMatch(/<li id="scribe-fn-par_ScQRF5NZ_7"><span class="scribe-fnlabel">\*<\/span>Correspondence: alexancr@usdoj\.gov\. The author thanks David Reiffen/);
    // The Export preview renders this fragment.
    const previewHtml = writeHtmlFragment({
      ocrPages: docPages(doc),
      layoutPageArr: doc.layoutDataTables.pages,
      annotations: doc.annotations.pages,
      pageArr: [1],
      docFonts: doc.fonts,
      pageMetrics: doc.pageMetrics,
      reflowText: true,
      displayMode: 'ebook',
      runFonts: true,
      gatherNotes: true,
      notesPerPage: true,
      noteNumbers: 'sequential',
    }).body;
    expect(previewHtml, 'the preview\'s footnote reference carries its word\'s font, so it does not fall to the Word default font beside text in the page font')
      .toMatch(/EVIDENCE<\/span><span data-font="AGaramond"><sup class="scribe-fnref"><a href="#scribe-fn-par_ScQRF5NZ_7" id="scribe-fnref-par_ScQRF5NZ_7">\*<\/a><\/sup><\/span><\/h1>/);
    expect(previewHtml, 'the preview\'s note label carries the note\'s font')
      .toMatch(/<li id="scribe-fn-par_ScQRF5NZ_7"><span class="scribe-fnlabel" data-font="Times">\*<\/span><span data-font="Times">Correspondence: alexancr@usdoj\.gov\./);
    const docxData = /** @type {ArrayBuffer} */ (await doc.exportData('docx', { pageArr: [1] }));
    const zipModule = await import('../../lib/zip.js/index.js');
    const zipReader = new zipModule.ZipReader(new zipModule.BlobReader(new Blob([docxData])));
    const entries = await zipReader.getEntries();
    const documentXml = await entries.find((e) => e.filename === 'word/document.xml').getData(new zipModule.TextWriter());
    expect(documentXml, 'the Word body keeps the title word and follows it with a custom-marked footnote reference')
      .toMatch(/<w:t xml:space="preserve"> EVIDENCE<\/w:t><\/w:r><w:r><w:rPr><w:rStyle w:val="FootnoteReference"\/>[^<]*(?:<[^>]+>)*<w:footnoteReference w:customMarkFollows="1" w:id="\d+"\/><w:t>\*<\/w:t><\/w:r>/);
    const footnotesXml = await entries.find((e) => e.filename === 'word/footnotes.xml').getData(new zipModule.TextWriter());
    expect(footnotesXml, 'the Word footnote carries the asterisk as its mark and the note text without the page\'s own asterisk')
      .toMatch(/<w:t>\*<\/w:t><\/w:r><w:r>(?:(?!<\/w:r>).)*<w:t xml:space="preserve"> Correspondence:<\/w:t>/);

    const reDoc = await scribe.openDocument([new File([docxData], 'small_caps_examples.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })]);
    const reWords = docPages(reDoc).flatMap((rePage) => rePage.lines.flatMap((line) => line.words));
    const rePars = docPages(reDoc).flatMap((rePage) => rePage.pars);
    const reRefs = reWords.filter((word) => word.footnoteParId);
    expect(reRefs.map((word) => word.text), 'the Word export opens again with its asterisk reference and its numbered reference, the number counted without the asterisk')
      .toEqual(['*', '1']);
    expect(reWords[reWords.indexOf(reRefs[0]) - 1].text, 'the asterisk reference follows its title word when the Word export is opened again').toBe('EVIDENCE');
    expect(reRefs[0].style.sup, 'the asterisk reference is superscript when the Word export is opened again').toBe(true);
    expect(reRefs[0].style.font, 'the asterisk reference keeps the font of its title word when the Word export is opened again').toBe('AGaramond');
    const reStarNote = rePars.find((par) => par.id === reRefs[0].footnoteParId);
    expect(reStarNote?.marker, 'the asterisk note carries the asterisk as its label when the Word export is opened again').toBe('*');
    expect(reStarNote && scribe.utils.ocr.getParText(reStarNote).slice(0, 35), 'the asterisk note opens with its text, not its mark, when the Word export is opened again')
      .toBe('Correspondence: alexancr@usdoj.gov.');
    const reNumberedNote = rePars.find((par) => par.id === reRefs[1].footnoteParId);
    expect(reNumberedNote?.marker, 'the numbered note is numbered 1 when the Word export is opened again').toBe('1');
    expect(reNumberedNote && scribe.utils.ocr.getParText(reNumberedNote).slice(0, 36), 'the numbered reference links to its note when the Word export is opened again')
      .toBe('Gary S. Becker, Crime and Punishment');
    await reDoc.close();

    doc.insertPages(doc.copyPages([1]), 2);
    const copyHtml = /** @type {string} */ (await doc.exportData('html', { reflow: true, includeImages: false, pageArr: [2] }));
    doc.deletePage(2);
    expect(copyHtml, 'a copy of the page keeps the asterisk of its title word linked to the note')
      .toMatch(/EVIDENCE<sup class="scribe-fnref"><a href="#scribe-fn-(\w{8})" id="scribe-fnref-\1">\*<\/a><\/sup><\/h1>/);
  });

  test('Should correctly import small caps printed using font size adjustments', async () => {
    const text1 = doc.getPage(0).lines[3].words.map((x) => x.text).join(' ');

    const text2 = doc.getPage(0).lines[22].words.map((x) => x.text).join(' ');

    expect(text1).toBe('Shubhdeep Deb');

    expect(text2).toBe('Wage inequality in the United States has risen sharply since the 1980s. The skill');
  });

  test('Should correctly import small caps printed using small caps font.', async () => {
    expect(doc.getPage(1).lines[4].words[0].style.smallCaps).toBe(true);

    expect(doc.getPage(1).lines[4].words.map((x) => x.text).join(' ')).toBe('Abstract');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check superscripts are detected in PDF imports.', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples.pdf`]);
  });

  // First document
  test('Should correctly import trailing superscripts printed using font size adjustments (1st doc)', async () => {
    expect(doc.getPage(0).lines[25].words[8].style.sup).toBe(true);
    expect(doc.getPage(0).lines[25].words[8].text).toBe('1');
  });

  test('Should correctly import leading superscripts printed using font size adjustments (1st doc)', async () => {
    expect(doc.getPage(0).lines[43].words[0].style.sup).toBe(true);
    expect(doc.getPage(0).lines[43].words[0].text).toBe('1');
  });

  test('Should correctly calculate line angle for lines that start or end with superscripts (1st doc)', async () => {
    // Line that ends with superscript.
    expect(doc.getPage(0).lines[28].baseline[0]).toBe(0);
    // Line that starts with superscript.
    expect(doc.getPage(0).lines[43].baseline[0]).toBe(0);
  });

  // Second document
  test('Should correctly import trailing superscripts printed using font size adjustments (2nd doc)', async () => {
    expect(doc.getPage(1).lines[1].words[2].style.sup).toBe(true);
    expect(doc.getPage(1).lines[1].words[2].text).toBe('1');
  });

  test('Should correctly import leading superscripts printed using font size adjustments (2nd doc)', async () => {
    expect(doc.getPage(1).lines[36].words[0].style.sup).toBe(true);
    expect(doc.getPage(1).lines[36].words[0].text).toBe('1');
  });

  test('Should correctly calculate line angle for lines that start with superscripts (2nd doc)', async () => {
    // Line that starts with superscript.
    expect(doc.getPage(1).lines[36].baseline[0]).toBe(0);
  });

  // Third document
  test('Should correctly import leading superscripts printed using font size adjustments (3rd doc)', async () => {
    expect(doc.getPage(2).lines[22].words[4].style.sup).toBe(true);
    expect(doc.getPage(2).lines[22].words[4].text).toBe('2');
  });

  test('Should correctly parse font size for lines with superscripts (3rd doc)', async () => {
    // The body line "lic and private enforcers' incentives and information sets,"
    // sits one line below a line with a trailing superscript "2" — verify the
    // superscript on the previous line did not poison size detection here.
    expect(doc.getPage(2).lines[24].words.map((w) => w.text).join(' ')).toBe('lic and private enforcers’ incentives and information sets,');
    const words = doc.getPage(2).lines[24].words;
    expect(words.map((word) => word.style.size && Math.round(word.style.size) === 33).reduce((acc, val) => acc && val)).toBe(true);
  });

  // Forth document
  test('Should correctly import trailing superscripts printed using font size adjustments (4th doc)', async () => {
    // Line "corporate round 20" — the trailing "20" is a footnote superscript.
    expect(doc.getPage(3).lines[109].words.map((w) => w.text).join(' ')).toBe('corporate round 20');
    expect(doc.getPage(3).lines[109].words[2].style.sup).toBe(true);
    expect(doc.getPage(3).lines[109].words[2].text).toBe('20');
  });

  test('Should correctly parse font size for lines with superscripts (4th doc)', async () => {
    // Footnote line that mixes body text and inline superscript markers
    // ("Accel. 20 Including American Express. 21 Purchased 55%…"). The "20"
    // here marks the start of a new footnote and must be detected as a
    // superscript even though it sits mid-line, not at line end.
    expect(doc.getPage(3).lines[231].words.map((w) => w.text).join(' ')).toBe('Accel. 20 Including American Express. 21 Purchased 55% interest from Fiserv. 22 Including');
    expect(doc.getPage(3).lines[231].words[1].style.sup).toBe(true);
    expect(doc.getPage(3).lines[231].words[1].text).toBe('20');
  });

  // Fifth document
  test('Should correctly import trailing superscripts printed using font size adjustments (5th doc)', async () => {
    expect(doc.getPage(4).lines[11].words[16].style.sup).toBe(true);
    expect(doc.getPage(4).lines[11].words[16].text).toBe('2');
    expect(doc.getPage(4).lines[11].words[16].style.size).toBe(33.5);
  });

  test('Should correctly parse font size for lines with superscripts (5th doc)', async () => {
    expect(doc.getPage(4).lines[21].words[0].style.sup).toBe(true);
    expect(doc.getPage(4).lines[21].words[0].text).toBe('2');
    expect(doc.getPage(4).lines[21].words[0].style.size).toBe(27);
  });

  // Sixth document
  test('Should correctly import trailing superscripts printed using font size adjustments (6th doc)', async () => {
    // Table cell "Other a" — the trailing "a" is a footnote-marker superscript.
    expect(doc.getPage(5).lines[61].words.map((w) => w.text).join(' ')).toBe('Other a');
    expect(doc.getPage(5).lines[61].words[1].style.sup).toBe(true);
    expect(doc.getPage(5).lines[61].words[1].text).toBe('a');
  });

  test('Should correctly parse font size for lines with superscripts (6th doc)', async () => {
    // Footnote text starts with the leading-superscript marker "a"
    // ("a Includes burglary, larceny, motor vehicle theft, …"). The "a" must
    // be detected as a superscript even though it leads the line.
    expect(doc.getPage(5).lines[158].words.map((w) => w.text).join(' ').slice(0, 70)).toBe('a Includes burglary, larceny, motor vehicle theft, arson, transportati');
    expect(doc.getPage(5).lines[158].words[0].style.sup).toBe(true);
    expect(doc.getPage(5).lines[158].words[0].text).toBe('a');
  });

  test('Footnote line at lines[43] starts with leading superscript "1" followed by "See" (1st doc)', async () => {
    // Existing test above verifies lines[43].words[0] is a leading superscript.
    // This test goes further: the same line is the start of a "See ..."
    // footnote, so words[1] should be "See" and not be marked as a superscript.
    const line = doc.getPage(0).lines[43];
    expect(line.words[0].text).toBe('1');
    expect(line.words[0].style.sup).toBe(true);
    expect(line.words[1].text).toBe('See');
    expect(line.words[1].style.sup).toBe(false);
  });

  test('Trailing superscript "1" at lines[25].words[8] has smaller font size than surrounding non-sup words (1st doc)', async () => {
    const line = doc.getPage(0).lines[25];
    // words[7] = "years.", words[8] = "1" (sup), words[9] = "Furthermore,"
    expect(line.words[8].text).toBe('1');
    expect(line.words[8].style.sup).toBe(true);
    expect(line.words[8].style.size).toBeCloseTo(26.982, 3);
    expect(line.words[7].style.sup).toBe(false);
    expect(line.words[7].style.size).toBeCloseTo(43.587, 3);
    const supSize = /** @type {number} */ (line.words[8].style.size);
    const normalSize = /** @type {number} */ (line.words[7].style.size);
    expect(supSize).toBeLessThan(normalSize);
  });

  test('Trailing superscript "1" at lines[25].words[8] sits above the non-sup baseline (1st doc)', async () => {
    const line = doc.getPage(0).lines[25];
    expect(line.words[8].bbox.bottom).toBe(1685);
    expect(line.words[7].bbox.bottom).toBe(1705);
    expect(line.words[8].bbox.bottom).toBeLessThan(line.words[7].bbox.bottom);
  });

  test('Trailing superscript at lines[25].words[8] is positioned within 25px of the surrounding non-sup baseline (1st doc)', async () => {
    // Without bbox correction, the superscript is shifted up by the full
    // baseline offset (gap >50px). With correction, the gap should be ≤25px.
    // Catches the opposite failure mode of the strict "sits above" test above.
    const line = doc.getPage(0).lines[25];
    expect(line.words[8].text).toBe('1');
    expect(line.words[8].style.sup).toBe(true);
    expect(line.words[0].style.sup).toBeFalsy();
    expect(Math.abs(line.words[8].bbox.bottom - line.words[0].bbox.bottom)).toBeLessThanOrEqual(25);
  });

  test('Copyright line at lines[46] (1st doc) is split into 18 individual words', async () => {
    // The "© 2024 The Authors. Econometrica published by..." copyright line
    // should be split into individual words, not concatenated into a single run.
    const line = doc.getPage(0).lines[46];
    expect(line.words.length).toBe(18);
    expect(line.words[0].text).toBe('©');
    expect(line.words[1].text).toBe('2024');
  });

  test('Parenthesized citation "(Bayless, 2000;" at page 3 lines[62] is split as two words, not by characters', async () => {
    // Without correct handling, "(Bayless, 2000;" might split into "(",
    // "Bayless,", "20", "0", "0", ";".
    const line = doc.getPage(2).lines[62];
    expect(line.words[8].text).toBe('(Bayless,');
    expect(line.words[9].text).toBe('2000;');
  });

  test('Number "71,542" at page 6 lines[35].words[0] is kept as a single word, not split at the comma', async () => {
    expect(doc.getPage(5).lines[35].words[0].text).toBe('71,542');
  });

  test('Word "Latin" at page 4 lines[4].words[2] is not falsely underlined when the nearest vector path is too far below', async () => {
    const line = doc.getPage(3).lines[4];
    expect(line.words[2].text).toBe('Latin');
    expect(line.words[2].style.underline).toBe(false);
  });

  // This document breaks when used with `mutool convert` so is not combined with the others.
  // Any more tests included in the main stacked document should be inserted above this point.
  // On page 6 the detector's first column box stops short of the row stub "Most serious offense at adjudication", so the table takes every word of the line but "Most".
  test('A table-edge word that no cell holds survives the reflow exports', async () => {
    const text = /** @type {string} */ (await doc.exportData('text'));
    expect(text, 'the text export writes the word the table left out after the table')
      .toContain('\t314 days\t309 days\t302 days\t776 days\t415 days\t413 days\t314 days\nMost\nNote: Details may not sum to totals');
    const md = /** @type {string} */ (await doc.exportData('md'));
    expect(md, 'the Markdown export writes the word the table left out as its own paragraph').toContain('\n\nMost\n\n');
    const html = /** @type {string} */ (await doc.exportData('html', { reflow: true, includeImages: false }));
    expect(html, 'the HTML article writes the word the table left out, in its own style').toContain('</div>\n<p><b>Most</b></p>\n<p>Note: Details may not sum');
    expect(html, 'the article links a footnote reference to its note, attached to the word before it')
      .toMatch(/in recent years\.<sup class="scribe-fnref"><a href="#scribe-fn-par_URcEjEOd_16" id="scribe-fnref-par_URcEjEOd_16">1<\/a><\/sup> Furthermore,/);
    expect(html, 'the article gathers the note at the end under its label, without the page\'s own marker word')
      .toMatch(/<section class="scribe-notes">\n<ol>\n<li id="scribe-fn-par_URcEjEOd_16"><span class="scribe-fnlabel">1<\/span>See Acemoglu and Autor \(2011\)\. <a class="scribe-fnback" href="#scribe-fnref-par_URcEjEOd_16">↩<\/a><\/li>/);
    expect(html, 'a gathered note leaves the body').not.toContain('<p><sup>1</sup> See Acemoglu');
    expect(md, 'the Markdown export writes the reference as a footnote reference attached to its word').toContain('in recent years.[^1] Furthermore,');
    expect(md, 'the Markdown export writes the note as a footnote definition').toContain('\n\n[^1]: See Acemoglu and Autor (2011).');
    expect(md, 'a label a later page reuses gets a suffix, so its definition stays its own').toContain('the cracks.[^1-2] Further, regulators');
    expect(md, 'the suffixed definition carries that page\'s note').toContain('\n\n[^1-2]: A whistleblower in the Bernie Madoff Ponzi scheme');
    const docxData = /** @type {ArrayBuffer} */ (await doc.exportData('docx'));
    const zipModule = await import('../../lib/zip.js/index.js');
    const zipReader = new zipModule.ZipReader(new zipModule.BlobReader(new Blob([docxData])));
    const entries = await zipReader.getEntries();
    const documentXml = await entries.find((e) => e.filename === 'word/document.xml').getData(new zipModule.TextWriter());
    expect(documentXml, 'the Word export writes the word the table left out as a paragraph after the table')
      .toContain('</w:tbl><w:p><w:r><w:rPr><w:b/><w:rFonts w:ascii="MyriadPro" w:hAnsi="MyriadPro"/></w:rPr><w:t xml:space="preserve">Most</w:t></w:r></w:p><w:p>');
    // Word substitutes by the font table's alternate name and family when the named font is not installed.
    const fontTableXml = await entries.find((e) => e.filename === 'word/fontTable.xml').getData(new zipModule.TextWriter());
    expect(fontTableXml, 'a run font no name pattern classifies takes the class of the document\'s text, so Word substitutes a serif face for it')
      .toContain('<w:font w:name="Gulliver"><w:altName w:val="Times New Roman"/><w:family w:val="roman"/><w:pitch w:val="variable"/></w:font>');
    expect(fontTableXml, 'a run font named as a sans family gets a sans substitute')
      .toContain('<w:font w:name="MyriadPro"><w:altName w:val="Arial"/><w:family w:val="swiss"/><w:pitch w:val="variable"/></w:font>');
    expect(fontTableXml, 'a standard family\'s PostScript name gets that family as its substitute')
      .toContain('<w:font w:name="TimesNewRomanPSMT"><w:altName w:val="Times New Roman"/><w:family w:val="roman"/><w:pitch w:val="variable"/></w:font>');

    const docxText = documentXml.replace(/<[^>]+>/g, '');
    for (const [format, exported] of [['text', text], ['Markdown', md], ['HTML', html], ['Word', docxText]]) {
      expect(exported, `the ${format} export did not repair a word broken at a line end that the document prints whole elsewhere`).toContain('lowers the average wage of high-skilled workers');
      expect(exported, `the ${format} export did not write as printed a word broken at a line end that the document prints nowhere else`).toContain('by 12.2%, con- tributes 8.1% to');
    }
    expect(text, 'the text export joined or deleted the hyphen of a compound the document prints nowhere else').toContain('multiple attempts over a nine- year period to alert the SEC');
  });

  test('Should correctly parse font size for lines with superscripts (addtl doc)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_example_report1.pdf`]);

    // Footnote (1): "(1) Effective July 1, 2023, prior period segment information…"
    expect(doc.getPage(0).lines[86].words.map((w) => w.text).join(' ').slice(0, 80)).toBe('(1) Effective July 1, 2023, prior period segment information for the Corporate F');
    expect(doc.getPage(0).lines[86].words[0].style.sup).toBe(true);
    expect(doc.getPage(0).lines[86].words[0].text).toBe('(1)');

    // Footnote (3): "(3) See "FTI Consulting, Inc. Non-GAAP Financial Measures"…"
    expect(doc.getPage(0).lines[93].words.map((w) => w.text).join(' ').slice(0, 80)).toBe('(3) See “FTI Consulting, Inc. Non-GAAP Financial Measures” for the definition of');
    expect(doc.getPage(0).lines[93].words[0].style.sup).toBe(true);
    expect(doc.getPage(0).lines[93].words[0].text).toBe('(3)');
  });

  test('Should correctly parse font size for lines with superscripts (addtl doc 2)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_example_report2.pdf`]);

    expect(doc.getPage(0).lines[32].words[4].style.sup).toBe(true);
    expect(doc.getPage(0).lines[32].words[4].text).toBe('(1)');

    expect(doc.getPage(0).lines[35].words[4].style.sup).toBe(true);
    expect(doc.getPage(0).lines[35].words[4].text).toBe('(1)');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check font size is correctly parsed in PDF imports.', () => {
  test('Should correctly parse font sizes (1st doc)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/border_patrol_tables.pdf`]);
    // This word was problematic at one point due to the change in font size between the first and second word.
    // Anchor on the line text so a future re-merge that shifts this footnote line still trips the test loudly.
    expect(doc.getPage(0).lines[218].words.map((w) => w.text).join(' ')).toBe('* Agent staffing statistics depict FY19 on-board personnel data as of 09/30/2019');
    expect(doc.getPage(0).lines[218].words[1].style.size).toBe(32.5);
    expect(doc.getPage(0).lines[218].words[1].text).toBe('Agent');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check Type0 fonts that name no glyph extract as U+FFFD and route to OCR (coca-cola-business-and-sustainability-report-2022.pdf).', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/coca-cola-business-and-sustainability-report-2022.pdf`]);
  });

  test('Imports all 15 pages of the report', async () => {
    expect(docPages(doc).length).toBe(15);
  });

  test('Page 1 extracts the glyphs of the fonts that name nothing as U+FFFD, and no glyph of the report as a control character', async () => {
    const words = doc.getPage(0).lines.flatMap((l) => l.words.map((w) => w.text));
    expect(words.join('').split('�').length - 1, 'every glyph of the four fonts without a cmap or ToUnicode is U+FFFD').toBe(1842);
    expect(words.filter((w) => w.includes('�')).length, 'the words set in those fonts').toBe(332);
    const everyWord = docPages(doc).flatMap((page) => page.lines.flatMap((l) => l.words.map((w) => w.text))).join('');
    // eslint-disable-next-line no-control-regex
    expect(everyWord.replace(/[^\x00-\x1F]/g, '').length, 'no glyph index falls through as a control character').toBe(0);
  });

  test('Page 1 keeps the text set in the fonts with a ToUnicode', async () => {
    const lineTexts = doc.getPage(0).lines.map((l) => l.words.map((w) => w.text).join(' '));
    expect(lineTexts.find((line) => line.includes('SUSTAINABILITY REPORT')), 'the heading: "THE COCA-COLA COMPANY" in the font that names nothing, the rest in a ToUnicode font')
      .toBe(`${'�'.repeat(3)} ${'�'.repeat(9)} ${'�'.repeat(7)} 2022 BUSINESS & SUSTAINABILITY REPORT`);
    expect(lineTexts.find((line) => line.includes('PORTFOLIO')), 'a line set wholly in a ToUnicode font').toBe('FINANCIAL AND PORTFOLIO DATA');
  });

  test('Page 1 carries a broken run and is selected for OCR under autoDeep, not under autoShallow', async () => {
    const stats = /** @type {import('../../js/pdf/ocrPageSelection.js').PageStats[]} */ (doc.inputData.pageStats);
    const { pdfType } = doc.inputData;
    expect(pdfType, 'the report stays text-native').toBe('text');
    expect([stats[0].longestBrokenRun, stats[0].visibleReadableChars], 'page 1: the longest run of glyphs that name nothing, and the readable characters of the ToUnicode fonts').toEqual([229, 532]);
    expect(hasBrokenFontRun(stats[0]), 'a run of three or more flags the page').toBe(true);
    expect(selectOcrPages(stats, pdfType, 'autoDeep')[0], 'autoDeep selects the page').toBe(true);
    expect(selectOcrPages(stats, pdfType, 'autoShallow')[0], 'autoShallow leaves a page with readable body text alone').toBe(false);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check direct text extraction from Iris (plant) - Wikipedia_123.pdf.', () => {
  beforeAll(async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`]);
  });

  test('Extracts all 3 pages', async () => {
    expect(docPages(doc).length).toBe(3);
  });

  test('Page 1 has dimensions 2550x3300 (300 DPI rendering of US Letter)', async () => {
    expect(doc.getPage(0).dims.width).toBe(2550);
    expect(doc.getPage(0).dims.height).toBe(3300);
  });

  test('Visual top line of page 1 is "Iris (plant)"', async () => {
    const sortedLines = [...doc.getPage(0).lines].sort(
      (a, b) => (a.bbox.top - b.bbox.top) || (a.bbox.left - b.bbox.left),
    );
    expect(sortedLines[0].words.map((w) => w.text).join(' ')).toBe('Iris (plant)');
  });

  // Chrome writes a font's /Descent positive, though the PDF spec requires it negative.
  test('The title line box on page 1 reaches below the baseline to the descenders', async () => {
    const title = doc.getPage(0).lines.find((l) => l.words.map((w) => w.text).join(' ') === 'Iris (plant)');
    expect(title.bbox, 'the title line box spans the ascenders and the descenders of "Iris (plant)"').toEqual({
      left: 150, top: 304, right: 744, bottom: 423,
    });
    expect(title.baseline[1], 'the title baseline lies inside its line box, above the bottom edge').toBe(-23);
  });

  test('Page 1 contains expected article body text', async () => {
    const allText = doc.getPage(0).lines
      .map((l) => l.words.map((w) => w.text).join(' '))
      .join('\n');
    expect(allText).toContain('Iris is a');
    expect(allText).toContain('flowering plant genus');
    expect(allText).toContain('showy flowers');
  });

  test('Lines recognized again beside the infobox enter the body text, not the infobox', async () => {
    // Regression: the scan for the closest line stopped at the first line at the same height.
    const page = scribe.utils.ocr.clonePage(doc.getPage(0));
    const extra = new scribe.utils.ocr.OcrPage(0, { ...page.dims });
    for (const line of [page.lines.splice(38, 1)[0], page.lines.splice(21, 1)[0]].reverse()) {
      const lineNew = scribe.utils.ocr.cloneLine(line);
      lineNew.page = extra;
      extra.lines.push(lineNew);
    }
    scribe.combineOCRPage(extra, page, doc.pageMetrics[0]);
    expect(page.lines.length, 'both lines rejoin the page as lines of their own').toBe(44);
    expect(scribe.utils.ocr.getLineText(page.lines[0]), 'the infobox title keeps its own text, with no body line at its height merged in').toBe('Iris');
    expect(scribe.utils.ocr.getLineText(page.lines[21]), 'a body line at the height of the infobox title enters the body text as its own line')
      .toBe('showy flowers. As well as being the scientific name, iris is also');
    expect(scribe.utils.ocr.getLineText(page.lines[38]), 'a body line at the height of an infobox row enters the body text, not the infobox')
      .toBe('simple or branched, solid or hollow, and flattened or have a');

    const source = doc.getPage(0).lines[0];
    for (let i = 0; i < 2; i++) {
      const turned = new scribe.utils.ocr.OcrPage(0, { ...page.dims });
      const lineNew = scribe.utils.ocr.cloneLine(source);
      lineNew.page = turned;
      lineNew.orientation = 1;
      lineNew.bbox = {
        left: 300, top: 100, right: 360, bottom: 250,
      };
      turned.lines.push(lineNew);
      scribe.combineOCRPage(turned, page, doc.pageMetrics[0]);
    }
    const added = page.lines.filter((line) => line.orientation === 1);
    expect(added.length, 'a turned line merged in twice did not enter the page twice').toBe(2);
    expect(new Set([source.id, added[0].id, added[1].id]).size, 'two lines merged into a page share an id, or keep the id of the line they were read from').toBe(3);
  });

  test('Page 1 surfaces the literal fill color and opacity 1 for visible text', async () => {
    // Text-native PDF, default `Tr=0`. Page 0 mixes default-black body text
    // (236 words) with grey link/caption words (#666666, 4 words).
    const opacities = new Set();
    const colors = new Map();
    for (const line of doc.getPage(0).lines) {
      for (const w of line.words) {
        opacities.add(w.style.opacity);
        colors.set(w.style.color, (colors.get(w.style.color) || 0) + 1);
      }
    }
    expect([...opacities]).toEqual([1]);
    expect(colors.get('#000000')).toBe(236);
    expect(colors.get('#666666')).toBe(4);
    expect(colors.size).toBe(2);
  });

  test('Page 1 lines[0].words[0] is "Iris" with 4 chars at expected per-char widths and a uniform height of 56', async () => {
    const word = doc.getPage(0, { detail: true }).lines[0].words[0];
    expect(word.text).toBe('Iris');
    expect(word.chars).toBeDefined();
    const chars = /** @type {NonNullable<typeof word.chars>} */ (word.chars);
    expect(chars.length).toBe(4);
    expect(chars.map((c) => c.text)).toEqual(['I', 'r', 'i', 's']);
    expect(chars[0].bbox.right - chars[0].bbox.left).toBe(14);
    expect(chars[1].bbox.right - chars[1].bbox.left).toBe(20);
    expect(chars[2].bbox.right - chars[2].bbox.left).toBe(14);
    expect(chars[3].bbox.right - chars[3].bbox.left).toBe(27);
    for (const ch of chars) expect(ch.bbox.bottom - ch.bbox.top, 'char box height spans the declared ascent and descent at this size').toBe(56);
  });

  test('"Iris sibirica" caption at lines[1] has font size 44', async () => {
    expect(doc.getPage(0).lines[1].words.map((w) => w.text).join(' ')).toBe('Iris sibirica');
    expect(doc.getPage(0).lines[1].words[0].style.size).toBe(44);
  });

  test('"Kingdom: Plantae" taxonomy line at lines[3] has font size 50', async () => {
    expect(doc.getPage(0).lines[3].words.map((w) => w.text).join(' ')).toBe('Kingdom: Plantae');
    expect(doc.getPage(0).lines[3].words[0].style.size).toBe(50);
  });

  test('Page 2 line "...The three styles [7] divide..." is not split at the inline superscript', async () => {
    const page = doc.getPage(1);
    const matches = page.lines.filter((l) => l.words.map((w) => w.text).join(' ').startsWith('parts). The three styles'));
    expect(matches.length).toBe(1);
    expect(matches[0].words.map((w) => w.text).join(' ')).toBe('parts). The three styles [7] divide towards the apex into petaloid branches; this is significant in');
  });

  test('Page 2 line "...with the three [7] stigmatic" is not split at the inline superscript', async () => {
    const page = doc.getPage(1);
    const matches = page.lines.filter((l) => l.words.map((w) => w.text).join(' ').startsWith('contact with the perianth'));
    expect(matches.length).toBe(1);
    expect(matches[0].words.map((w) => w.text).join(' ')).toBe('contact with the perianth, then with the three [7] stigmatic');
  });

  test('Page 2 "Synonyms [1][2][3]" splits into three superscript refs', async () => {
    const page = doc.getPage(1);
    const matches = page.lines.filter((l) => l.words.map((w) => w.text).join(' ').startsWith('Synonyms'));
    expect(matches.length).toBe(1);
    const line = matches[0];
    expect(line.words.map((w) => w.text)).toEqual(['Synonyms', '[1]', '[2]', '[3]']);
    expect(line.words[0].style.sup).toBe(false);
    expect(line.words[1].style.sup).toBe(true);
    expect(line.words[2].style.sup).toBe(true);
    expect(line.words[3].style.sup).toBe(true);
  });

  test('Link annotations: external URI regions captured, dangling internal dests produce no entries', () => {
    expect(doc.annotations.pages.length, 'annotation container spans every page').toBe(3);
    const all = doc.annotations.pages.flat().filter((a) => a.type === 'link');
    expect(all.filter((l) => l.uri).length, 'every external /URI link region from the source PDF is lifted into a link annotation').toBe(97);
    // This 3-page Wikipedia excerpt kept its cite_note-* /Link annotations but dropped the References anchors they point to, so every internal link in the file dangles.
    expect(all.filter((l) => l.dest).length, 'internal links whose named destinations are absent from the file must not fabricate entries').toBe(0);
    expect(all[0].uri, 'the first URI link region carries its exact target URL').toBe('https://en.wikipedia.org/wiki/Template:Taxonomy/Iris');
  });

  test('HTML exports write the page links as links, leaving the link cue to the anchor', async () => {
    const exact = /** @type {string} */ (await doc.exportData('html', { displayMode: 'ebook' }));
    expect(exact, 'the exact layout wraps a link\'s words, and the underlined space between them, in one anchor')
      .toMatch(/<a href="https:\/\/en\.wikipedia\.org\/wiki\/Iris_sibirica"><span class="scribe-word" id="word_1_2_1" [^>]*>Iris<\/span><span class="scribe-space" style=[^>]*text-decoration:underline[^>]*> <\/span><span class="scribe-word" id="word_1_2_2" [^>]*>sibirica<\/span><\/a>/);
    expect(exact, 'the space after a link\'s last underlined word is underlined')
      .toMatch(/>Tourn\.<\/span><\/a><span class="scribe-space" style=(?:(?!text-decoration)[^>])*> <\/span><span class="scribe-word" id="word_1_14_2"/);
    const article = /** @type {string} */ (await doc.exportData('html', { reflow: true }));
    expect(article, 'an italic link loses its italic or its anchor in the article')
      .toContain('<p><a href="https://en.wikipedia.org/wiki/Iris_sibirica"><i>Iris sibirica</i></a></p>');
    expect(article, 'a link whose bold is its cue keeps a bold wrapper in the article')
      .toContain('<p><a href="https://en.wikipedia.org/wiki/Synonym_(taxonomy)">Synonyms</a> <sup>[1] [2] [3]</sup></p>');
    expect(article, 'a linked heading loses its anchor or gains a bold wrapper')
      .toContain('<h1><a href="https://en.wikipedia.org/wiki/Taxonomy_(biology)">Scientific classification</a></h1>');
    expect((exact.match(/<a href=/g) || []).length, 'the exact layout does not write one anchor per link rect that holds words').toBe(86);
    // The "I. dichotoma" link wraps onto a second line, so the exact layout writes an anchor on each line.
    // The article joins the lines, so the link is one anchor there.
    expect((article.match(/<a href="https:\/\//g) || []).length, 'the article does not write one anchor per link that holds words').toBe(85);

    const plainWord = doc.getPage(0).lines.flatMap((line) => line.words).find((w) => w.id === 'word_1_14_2');
    // eslint-disable-next-line no-script-url
    const scriptScheme = 'javascript:';
    doc.addLinks([{ page: 0, bbox: { ...plainWord.bbox }, uri: `${scriptScheme}alert(1)` }]);
    const guarded = /** @type {string} */ (await doc.exportData('html'));
    doc.undo();
    expect(guarded, 'a javascript: link target reaches an href').not.toContain(scriptScheme);
    expect(guarded, 'the word under a disallowed link is wrapped in an anchor').toMatch(/<\/span><span class="scribe-word" id="word_1_14_2"/);
    expect(doc.annotations.pages.flat().filter((a) => a.type === 'link').length, 'undo does not remove the link added for the check').toBe(97);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check handling of PDFs with broken encoding dictionaries.', () => {
  test('PDF with invalid encoding dictionary is detected and text is not imported', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/Iris (plant) - Wikipedia_AdobePDF123.pdf`]);

    expect(doc.inputData.pdfType).toBe('image');
    expect(docPages(doc).length).toBe(0);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

// econometrica_example.pdf is the only committed asset whose internal /Link destinations resolve, so these checks cannot ride along on an existing round-trip.
describe('PDF internal link capture (econometrica_example.pdf).', () => {
  const LINKS_FIXTURE = `${ASSETS_PATH}/econometrica_example.pdf`;

  /** @param {import('../../js/containers/scribeDoc.js').ScribeDoc} d */
  const linkPages = (d) => structuredClone(d.annotations.pages.map((p) => (p || []).filter((a) => a.type === 'link')));

  /** @type {Array<Array<AnnotationLink>>} */ let parsed;
  /** @type {Array<Array<AnnotationLink>>} */ let afterDup;
  /** @type {Array<Array<AnnotationLink>>} */ let afterDelete;
  /** @type {Array<Array<AnnotationLink>>} */ let afterUndo;
  /** @type {Object<string, Array<number>>} */ let cross;
  /** @type {Object<string, {faults: object, heading: string}>} */ let deletedLine;
  /** @type {Object<string, {paragraphs: number, heading: string, faults: object}>} */ let replacedLines;
  /** @type {Object<string, unknown>} */ let sessionEdit;
  /** @type {Array<Array<AnnotationLink>>} */ let restoredClean;
  /** @type {Array<Array<AnnotationLink>>} */ let restoredAfterDelete;
  /** @type {Array<Array<AnnotationLink>>} */ let pdfRoundTrip;
  /** @type {Array<Array<AnnotationLink>>} */ let withOcrFile;
  /** @type {?('text'|'ocr'|'image')} */ let withOcrFilePdfType;
  /** @type {number} */ let withOcrFileNativeWords;
  /** @type {number} */ let withOcrFileActiveWords;
  /**
   * Page dimensions, layer dimensions, links, and word boxes when opening the PDF with a scaled copy of its own hOCR, keyed by scale name.
   * @type {Object<string, {page: string, layer: string, links: Array<Array<AnnotationLink>>, ownWord: Array<number>, ocrWord: Array<number>}>}
   */
  const besideOwnText = {};

  beforeAll(async () => {
    doc = await scribe.openDocument([LINKS_FIXTURE]);
    parsed = linkPages(doc);
    const ownHocr = /** @type {string} */ (await doc.exportData('hocr'));
    const scribeClean = /** @type {ArrayBuffer} */ (await doc.exportData('scribe', { scribeSession: true }));
    const pdfExported = /** @type {ArrayBuffer} */ (await doc.exportData('pdf'));

    doc.duplicatePages([0], 0);
    afterDup = linkPages(doc);
    doc.deletePages([1]);
    afterDelete = linkPages(doc);
    const scribeAfterDelete = /** @type {ArrayBuffer} */ (await doc.exportData('scribe'));
    doc.undo();
    doc.undo();
    afterUndo = linkPages(doc);

    const snap = () => [doc.pageMetrics.length, doc.annotations.pages[0].length, doc.getPage(0).lines.length];
    const firstHeading = () => detectHeadingBookmarks(doc).find((h) => h.pageIndex === 0)?.title ?? '';
    cross = { start: snap() };
    doc.duplicatePages([0], 0);
    doc.addHighlights([{ page: 0, startLine: 0 }]);
    await doc.deleteTextLines([doc.getPage(0).lines[2]]);
    cross.afterEdits = snap();
    deletedLine = { afterDelete: { faults: paragraphFaults(doc), heading: firstHeading() } };
    doc.undo();
    cross.afterUndo1 = snap();
    deletedLine.afterUndo = { faults: paragraphFaults(doc), heading: firstHeading() };
    doc.undo();
    cross.afterUndo2 = snap();
    doc.undo();
    cross.afterUndo3 = snap();
    doc.redo();
    doc.redo();
    doc.redo();
    cross.afterRedos = snap();
    doc.undo();
    doc.undo();
    doc.undo();
    cross.final = snap();

    doc.docHistory.group('Added highlights', () => {
      doc.addHighlights([{ page: 0, startLine: 0 }]);
      doc.addHighlights([{ page: 0, startLine: 4 }]);
    });
    cross.groupAfter = snap();
    doc.undo();
    cross.groupUndone = snap();
    doc.redo();
    cross.groupRedone = snap();
    doc.undo();

    const lineText = (/** @type {OcrLine} */ line) => line.words.map((w) => w.text).join(' ');
    const paragraphState = async () => ({
      paragraphs: /** @type {string} */ (await doc.exportData('md', { minPage: 0, maxPage: 0 })).split(/\n\s*\n/).filter((p) => p.trim()).length,
      heading: detectHeadingBookmarks(doc).filter((h) => h.pageIndex === 0).at(-1)?.title ?? '',
      faults: paragraphFaults(doc),
    });
    replacedLines = { start: await paragraphState() };
    await doc.replaceTextLine(/** @type {OcrLine} */ (doc.getPage(0).lines.find((line) => lineText(line) === '1. INTRODUCTION')), 'EDITED HEADING');
    await doc.replaceTextLine(/** @type {OcrLine} */ (doc.getPage(0).lines.find((line) => lineText(line).startsWith('goods and labor market power'))), 'EDITED body line');
    replacedLines.afterEdits = await paragraphState();
    doc.undo();
    doc.undo();
    replacedLines.afterUndo = await paragraphState();
    doc.redo();
    doc.redo();
    replacedLines.afterRedo = await paragraphState();
    doc.undo();
    doc.undo();
    replacedLines.restored = await paragraphState();

    let reopened = await scribe.openDocument({ scribeFiles: [scribeClean], pdfFiles: [LINKS_FIXTURE] });
    restoredClean = linkPages(reopened);
    // The reopened session puts the PDF text on 'User Upload', where native-text lookup does not load character boxes.
    const charCounts = () => {
      const words = reopened.getPage(0, { detail: true }).lines.flatMap((line) => line.words);
      return [words.filter((word) => word.chars && word.chars.length > 0).length, words.length];
    };
    sessionEdit = { layer: reopened.activeLayer };
    await reopened.replaceTextLine(/** @type {OcrLine} */ (reopened.getPage(0).lines.find((line) => lineText(line).startsWith('goods and labor market power'))), 'EDITED one two');
    sessionEdit.afterEdit = charCounts();
    reopened.undo();
    sessionEdit.afterUndo = charCounts();
    reopened.redo();
    sessionEdit.afterRedo = charCounts();
    reopened.undo();
    sessionEdit.afterSecondUndo = charCounts();
    sessionEdit.faults = paragraphFaults(reopened);
    reopened = await scribe.openDocument({ scribeFiles: [scribeAfterDelete], pdfFiles: [LINKS_FIXTURE] });
    restoredAfterDelete = linkPages(reopened);
    reopened = await scribe.openDocument({ pdfFiles: [pdfExported] });
    pdfRoundTrip = linkPages(reopened);

    for (const [name, factor] of /** @type {Array<[string, number]>} */ ([['double', 2], ['half', 0.5]])) {
      const withOcr = await scribe.openDocument({ pdfFiles: [LINKS_FIXTURE], ocrFiles: [new TextEncoder().encode(hocrAtScale(ownHocr, factor)).buffer] }, { skipFontOpt: true });
      const headingBox = (/** @type {string} */ layer) => {
        const word = /** @type {OcrWord} */ (withOcr.getPage(0, { layer }).lines.flatMap((line) => line.words).find((w) => w.text === 'INTRODUCTION'));
        return [word.bbox.left, word.bbox.top, word.bbox.right, word.bbox.bottom];
      };
      besideOwnText[name] = {
        page: `${withOcr.pageMetrics[0].dims.width}x${withOcr.pageMetrics[0].dims.height}`,
        layer: `${withOcr.getPage(0).dims.width}x${withOcr.getPage(0).dims.height}`,
        links: linkPages(withOcr),
        ownWord: headingBox('pdf'),
        ocrWord: headingBox('User Upload'),
      };
      if (factor === 2) {
        withOcrFile = linkPages(withOcr);
        withOcrFilePdfType = withOcr.inputData.pdfType;
        withOcrFileNativeWords = (withOcr.getPage(0, { layer: 'pdf' })?.lines || []).reduce((n, l) => n + l.words.length, 0);
        withOcrFileActiveWords = withOcr.getPage(0).lines.reduce((n, l) => n + l.words.length, 0);
      }
      await withOcr.close();
    }
  });

  test('HTML exports write an internal link as a page anchor in the exact layout only', async () => {
    const exact = /** @type {string} */ (await doc.exportData('html', { pageArr: [0] }));
    expect(exact, 'the exact layout does not wrap the word under an internal link in an anchor to its page')
      .toMatch(/<a href="#page0"><span class="scribe-word" id="word_1_26_9" /);
    const article = /** @type {string} */ (await doc.exportData('html', { reflow: true, pageArr: [0] }));
    expect(article, 'the article does not write the footnote reference under an internal link with its note anchor alone')
      .toMatch(/recent years\.<sup class="scribe-fnref"><a href="#scribe-fn-par_URcEjEOd_15" id="scribe-fnref-par_URcEjEOd_15">1<\/a><\/sup> Furthermore/);
  });

  test('Internal links parse to resolved same-page dests with a vertical position', () => {
    expect(parsed.length, 'links container spans the single page').toBe(1);
    expect(parsed[0].length, 'the 3 resolvable footnote dests become entries; the 9 dests pointing at cut pages do not').toBe(3);
    expect(parsed[0].every((l) => l.dest && l.dest.pageIndex === 0), 'every dest resolves to the page the named destinations point at').toBe(true);
    expect(parsed[0].every((l) => !l.uri), 'this fixture has no external URI links').toBe(true);
    expect(parsed[0][0], 'first link keeps its annotation rect in page pixel space, its verbatim /FitH view, and its vertical position').toEqual({
      type: 'link',
      bbox: {
        left: 967.4583333333334, top: 1653.0291666666667, right: 989.2833333333334, bottom: 1685.9208333333333,
      },
      dest: { pageIndex: 0, view: ['FitH', 193], yFrac: 0.7250712250712251 },
    });
  });

  test('Link entries survive a clean .scribe round-trip exactly', () => {
    expect(restoredClean, 'links restored from .scribe match the parsed originals').toEqual(parsed);
  });

  test('Duplicating the target page remaps every dest to the surviving original', () => {
    expect(afterDup.length, 'both pages carry a links array after duplication').toBe(2);
    expect(afterDup[0].length, 'the duplicate keeps its 3 link entries').toBe(3);
    expect(afterDup[1].length, 'the original keeps its 3 link entries').toBe(3);
    expect(afterDup[0].every((l) => l.dest && l.dest.pageIndex === 1), 'the duplicate page\'s dests follow the shifted target').toBe(true);
    expect(afterDup[1].every((l) => l.dest && l.dest.pageIndex === 1), 'the original page\'s dests follow the shifted target').toBe(true);
  });

  test('Deleting the target page drops its dead link entries', () => {
    expect(afterDelete.length, 'one page remains after the delete').toBe(1);
    expect(afterDelete[0].length, 'links pointing at the deleted page are dropped rather than left dangling').toBe(0);
  });

  test('.scribe restore wins over the fresh parse of the source PDF', () => {
    expect(restoredAfterDelete[0].length, 'the saved post-edit link state is not clobbered by reparsing the original PDF').toBe(0);
  });

  test('Undo restores the original link targets exactly', () => {
    expect(afterUndo, 'links after undoing the delete and the duplicate match the parsed originals').toEqual(parsed);
  });

  test('Undo and redo walk page, annotation, and content edits as one ordered history', () => {
    expect(cross.start, 'fixture drifted: expected 1 page, 3 link rows, 51 lines before the cross-surface edits').toEqual([1, 3, 51]);
    expect(cross.afterEdits, 'the duplicate + highlights + line deletion did not land as expected').toEqual([2, 4, 50]);
    expect(cross.afterUndo1, 'first undo must revert only the newest edit (the text deletion)').toEqual([2, 4, 51]);
    expect(cross.afterUndo2, 'second undo must remove the highlight rows while keeping the duplicated page').toEqual([2, 3, 51]);
    expect(cross.afterUndo3, 'third undo must remove the duplicated page, restoring the imported state').toEqual([1, 3, 51]);
    expect(cross.afterRedos, 'redo x3 must re-apply all three edits in order').toEqual([2, 4, 50]);
    expect(cross.final, 'a second full unwind must restore the imported state exactly').toEqual([1, 3, 51]);
  });

  test('A grouped edit is undone and redone as one step', () => {
    expect(cross.groupAfter, 'the grouped highlight additions did not land as expected').toEqual([1, 5, 51]);
    expect(cross.groupUndone, 'one undo must remove everything the grouped edit added').toEqual([1, 3, 51]);
    expect(cross.groupRedone, 'one redo must restore everything the grouped edit added').toEqual([1, 5, 51]);
  });

  test('A deleted line leaves its paragraph, and an undone deletion rejoins it', () => {
    expect(deletedLine.afterDelete, 'deleting a heading line left its paragraph listing a line the page no longer has, or the bookmark still reads it')
      .toEqual({ faults: NO_PARAGRAPH_FAULTS, heading: 'WALRAS–BOWLEY LECTURE: Shubhdeep Deb' });
    expect(deletedLine.afterUndo, 'the undone deletion restored the line outside its paragraph, so the heading bookmark lacks it')
      .toEqual({ faults: NO_PARAGRAPH_FAULTS, heading: 'WALRAS–BOWLEY LECTURE: MARKET POWER AND WAGE INEQUALITY Shubhdeep Deb' });
  });

  test('A text edit on a reopened session keeps the page\'s character boxes through its undo and redo', () => {
    expect(sessionEdit, 'editing a line of the User Upload layer dropped the other words\' character boxes, or the undo or redo lost them or split a paragraph')
      .toEqual({
        layer: 'User Upload',
        afterEdit: [505, 505],
        afterUndo: [516, 516],
        afterRedo: [505, 505],
        afterSecondUndo: [516, 516],
        faults: NO_PARAGRAPH_FAULTS,
      });
  });

  test('Undoing and redoing text replacements keeps each line in its paragraph', () => {
    const original = { paragraphs: 17, heading: '1. INTRODUCTION', faults: NO_PARAGRAPH_FAULTS };
    const edited = { paragraphs: 17, heading: 'EDITED HEADING', faults: NO_PARAGRAPH_FAULTS };
    expect(replacedLines.start, 'fixture drifted: expected 17 Markdown paragraphs and the "1. INTRODUCTION" heading on page 0').toEqual(original);
    expect(replacedLines.afterEdits, 'replacing a heading line and a body line changed the paragraph structure or the heading bookmark').toEqual(edited);
    expect(replacedLines.afterUndo, 'an undone replacement restored the line outside its paragraph, splitting the paragraph in reflowed exports and leaving the edited heading in the bookmarks')
      .toEqual(original);
    expect(replacedLines.afterRedo, 'a redone replacement restored the edited line outside its paragraph').toEqual(edited);
    expect(replacedLines.restored, 'a second undo left the paragraphs split').toEqual(original);
  });

  test('Lifted internal links survive a PDF export -> re-import round-trip', () => {
    expect(pdfRoundTrip.length, 'the single page carries a link-annotation array after the round-trip').toBe(1);
    expect(pdfRoundTrip[0].length, 'all 3 footnote links survive as link annotations, un-duplicated (source copies dropped on export)').toBe(3);
    expect(pdfRoundTrip[0].every((l) => l.dest && l.dest.pageIndex === 0), 'every re-imported dest still resolves to page 0').toBe(true);
    expect(
      pdfRoundTrip[0].map((l) => l.dest.yFrac),
      'each /FitH vertical position survives the verbatim view re-emit',
    ).toEqual([0.7250712250712251, 0.7393162393162394, 0.7535612535612536]);
  });

  // Regression: a PDF imported with an OCR file had its own annotations discarded, so an export wrote none of them.
  test('A PDF supplied with an OCR file keeps its own annotations and native text, and the OCR file stays active', () => {
    expect(withOcrFile[0].length, 'the PDF\'s own link annotations are dropped when an OCR file accompanies it').toBe(3);
    expect(withOcrFile, 'an accompanying OCR file must not change which links the PDF parse produces').toEqual(parsed);
    expect(withOcrFilePdfType, 'the text/image verdict is not computed when an OCR file accompanies the PDF').toBe('text');
    expect(withOcrFileNativeWords, 'the PDF\'s own text layer is not retained alongside the OCR file').toBe(516);
    expect(withOcrFileActiveWords, 'the supplied OCR file must stay the active layer rather than be replaced by the PDF\'s native text').toBe(516);
  });

  test('A PDF opened beside OCR text of another pixel size keeps its page size, and the text is brought to the page\'s scale', () => {
    const kept = {
      page: '2025x2925', layer: '2025x2925', links: parsed, ownWord: [927, 1452, 1221, 1485],
    };
    const moved = 'the page took the file\'s size, the PDF\'s links or own text moved, or the file\'s words stayed at the file\'s scale';
    expect(besideOwnText.double, `beside an OCR file of twice the page's pixel size ${moved}`).toEqual({ ...kept, ocrWord: [927, 1452, 1221, 1485] });
    expect(besideOwnText.half, `beside an OCR file of half the page's pixel size ${moved}`).toEqual({ ...kept, ocrWord: [928, 1452, 1221, 1485] });
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that PDF imports split lines correctly.', () => {
  test('Should correctly parse PDF lines (1st doc)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/border_patrol_tables.pdf`]);

    // A previous version of the build 5 words across 3 distinct lines (including this one) are combined into a single line.
    expect(doc.getPage(0).lines[3].words.length).toBe(1);
    expect(doc.getPage(0).lines[3].words[0].text).toBe('Apprehensions');
  });

  test('Should correctly parse PDF lines (2nd doc)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples.pdf`]);

    // A previous version of the build split this line into 9 separate lines.
    expect(doc.getPage(2).lines[58].words.map((x) => x.text).join(' ')).toBe('ment’s (DOE’s) issuance of Accounting and Auditing Enforcement Releases');

    // The source PDF has a mid-word space in "Anyfin" but it should still be parsed
    // as a single word; HEAD's parser split it into 2 words and the test tolerated that.
    expect(doc.getPage(3).lines[105].words.length).toBe(1);
    expect(doc.getPage(3).lines[105].words[0].text).toBe('Anyfin');

    // This PDF is tagged, so its /Artifact flags and marked-content ids are what once landed on the words in a previous, bugged version.
    expect(strayFields(doc).word, 'parse-time data was written onto OcrWord, so it serializes into every .scribe export').toEqual([]);
    expect(strayFields(doc).char, 'parse-time data was written onto OcrChar, so it serializes into every .scribe export').toEqual([]);
  });

  test('Should correctly parse PDF lines (3rd doc)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_example_report1.pdf`]);

    // A previous version of the build split this line into 2 separate lines, by putting the leading superscript on a separate line.
    expect(doc.getPage(0).lines[89].words.map((x) => x.text).join(' ')).toBe('(2) Beginning with the year ended December 31, 2023, the Company changed the presentation of interest income on forgivable loans on our Consolidated Statement of');
    expect(doc.getPage(0).lines[89].words[0].style.sup).toBe(true);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that PDF imports split words correctly.', () => {
  test('Should correctly split words not separated by space or any character defined in may_add_space', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/fti_filing_p25.pdf`]);

    expect(doc.getPage(0).lines[4].words[0].text).toBe('☒');
    expect(doc.getPage(0).lines[4].words[1].text).toBe('ANNUAL');
  });

  test('Sign and Fill offers the 13 empty checkboxes of the cover page and none of its 8 checked ones', () => {
    const targets = doc.detectFillTargets(0);
    expect(targets.map((t) => [t.kind, t.source, t.bbox.left, t.bbox.top, t.bbox.right, t.bbox.bottom]),
      'each empty box glyph must be offered once, at the square the glyph draws').toEqual([
      ['checkbox', 'glyph', 88, 664, 116, 691],
      ['checkbox', 'glyph', 1917, 1847, 1939, 1869],
      ['checkbox', 'glyph', 1832, 1897, 1854, 1920],
      ['checkbox', 'glyph', 356, 2026, 378, 2048],
      ['checkbox', 'glyph', 2079, 2116, 2101, 2138],
      ['checkbox', 'glyph', 2307, 2281, 2329, 2303],
      ['checkbox', 'glyph', 776, 2332, 798, 2354],
      ['checkbox', 'glyph', 2307, 2332, 2329, 2354],
      ['checkbox', 'glyph', 2307, 2384, 2329, 2406],
      ['checkbox', 'glyph', 1216, 2490, 1238, 2512],
      ['checkbox', 'glyph', 901, 2670, 923, 2692],
      ['checkbox', 'glyph', 1295, 2760, 1317, 2782],
      ['checkbox', 'glyph', 1618, 2811, 1640, 2833],
    ]);
    const checked = doc.getPage(0).lines[4].words[0].bbox;
    expect(targets.some((t) => t.bbox.left < checked.right && t.bbox.right > checked.left && t.bbox.top < checked.bottom && t.bbox.bottom > checked.top),
      'the checked box before "ANNUAL REPORT" must not be offered').toBe(false);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that line baselines are imported correctly.', () => {
  test('Should correctly parse line baselines for pages with rotation', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples_rotated.pdf`]);
    expect(Math.round(doc.getPage(0).lines[25].baseline[1])).toBe(-10);
    expect(Math.round(doc.getPage(1).lines[25].baseline[1])).toBe(-162);
  });

  test('Type1 fonts using hex strings do not produce false CJK characters (rotated.pdf page 0)', async () => {
    // Earlier versions of the Type1 hex-string decoder mis-mapped some byte
    // values to CJK code points. Asserts (a) page 0 word-by-word has no chars
    // in the U+3400–U+9FFF range, and (b) the page actually parsed (lines[0]
    // text matches the expected first word of the Econometrica article).
    const page0 = doc.getPage(0);
    for (const line of page0.lines) {
      for (const word of line.words) {
        expect(/[㐀-鿿]/.test(word.text), `word "${word.text}"`).toBe(false);
      }
    }
    expect(page0.lines[0].words[0].text).toBe('Econometrica,');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that page angle is calculated correctly.', () => {
  test('Angled native text does not set a page angle', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples_rotated.pdf`]);
    expect(doc.pageMetrics[0].angle, 'native text printed at -5° must leave the page level').toBe(0);
    expect(doc.pageMetrics[1].angle, 'native text printed at +5° must leave the page level').toBe(0);
  });

  test('A tilted invisible OCR layer keeps its page angle when trusted as main text', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/testocr_all_orientations.pdf`, `${ASSETS_PATH}/testocr_all_orientations.abbyy.xml`]);
    const tilted = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { pageArr: [1, 2] }));
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
    try {
      doc = await scribe.openDocument({ pdfFiles: [tilted] });
    } finally {
      scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
    }
    expect(doc.inputData.pdfType, 'the exported pages must read back as scans with an OCR layer').toBe('ocr');
    expect(doc.pageMetrics[0].angle, 'the invisible layer over the -5° scan must keep the scan\'s angle').toBe(-4.943020256853746);
    expect(doc.pageMetrics[1].angle, 'the invisible layer over the +5° scan must keep the scan\'s angle').toBe(4.888273309726925);
  });

  test('Different orientations should not impact page angle.', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.pdf`]);
    expect(doc.pageMetrics[0].angle).toBe(0);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that text orientation is handled correctly.', () => {
  test('Lines printed at exactly 90/180/270 degrees have orientation detected correctly', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.pdf`]);
    expect(doc.getPage(0).lines[2].words[0].line.orientation).toBe(3);
    expect(doc.getPage(3).lines[2].words[0].line.orientation).toBe(2);
    expect(doc.getPage(2).lines[2].words[0].line.orientation).toBe(1);

    const html =/** @type {string} */ (await doc.exportData('html', { pageArr: [1, 2], displayMode: 'ebook' }));
    expect(html, 'the lines of a page that are upright are placed as they are, with no wrapper')
      .toContain('<div class="scribe-page" id="page1" style="position:absolute;top:0px;">\n    <div class="scribe-line" style=');
    expect(html, 'the lines turned a quarter turn are wrapped in a group turned by the same quarter turn about the page center')
      .toContain('<div class="scribe-group" style="position:absolute;left:-375px;top:375px;width:3300px;height:2550px;transform-origin:1650px 1275px;transform:rotate(90deg);">');
    expect(html, 'the lines turned a half turn are wrapped in a group turned by a half turn')
      .toContain('<div class="scribe-group" style="position:absolute;left:0px;top:0px;width:2550px;height:3300px;transform-origin:1275px 1650px;transform:rotate(180deg);">');
    const withImages = /** @type {string} */ (await doc.exportData('html', { pageArr: [1, 2], includeImages: true }));
    expect((withImages.match(/<img class="scribe-image"/g) || []).length, 'each page of a subset carries its own page image').toBe(2);
    expect(withImages, 'the second page of a subset carries the image under its own page')
      .toContain('id="page2" style="position:absolute;top:2560px;">\n  <img class="scribe-image" src="data:image/png;base64,');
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
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.right) - (doc.getPage(1).lines[2].words[0].bbox.right))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.top) - (doc.getPage(1).lines[2].words[0].bbox.top))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(2).lines[2].words[0].bbox.bottom) - (doc.getPage(1).lines[2].words[0].bbox.bottom))).toBeLessThanOrEqual(1);
  });

  test('Lines oriented at 180 degrees have coordinates calculated correctly', async () => {
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.left) - (doc.getPage(1).lines[2].words[0].bbox.left))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.right) - (doc.getPage(1).lines[2].words[0].bbox.right))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.top) - (doc.getPage(1).lines[2].words[0].bbox.top))).toBeLessThanOrEqual(1);
    expect(Math.abs((doc.getPage(3).lines[2].words[0].bbox.bottom) - (doc.getPage(1).lines[2].words[0].bbox.bottom))).toBeLessThanOrEqual(1);
  });

  test('pageMetrics dims match post-rotation ocr dims for all four /Rotate values', () => {
    // Page 0: /Rotate 0   (portrait)  612x792pt -> 2550x3300 @ 300dpi
    // Page 1: /Rotate 90  (landscape) post-rotation 792x612pt -> 3300x2550
    // Page 2: /Rotate 180 (portrait)  612x792pt -> 2550x3300
    // Page 3: /Rotate 270 (landscape) post-rotation 792x612pt -> 3300x2550
    for (const i of [0, 1, 2, 3]) {
      expect(doc.pageMetrics[i].dims.width).toBe(doc.getPage(i).dims.width);
      expect(doc.pageMetrics[i].dims.height).toBe(doc.getPage(i).dims.height);
    }
    expect(doc.pageMetrics[0].dims).toEqual({ width: 2550, height: 3300 });
    expect(doc.pageMetrics[1].dims).toEqual({ width: 3300, height: 2550 });
    expect(doc.pageMetrics[2].dims).toEqual({ width: 2550, height: 3300 });
    expect(doc.pageMetrics[3].dims).toEqual({ width: 3300, height: 2550 });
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

    expect(Math.abs((doc.getPage(4).lines[2].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(6).lines[2].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(8).lines[2].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(10).lines[2].baseline[0]) - (Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(5).lines[2].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(7).lines[2].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(9).lines[2].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
    expect(Math.abs((doc.getPage(11).lines[2].baseline[0]) - (-Math.tan(5 * (Math.PI / 180))))).toBeLessThanOrEqual(0.01);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that PDF text types are detected and imported correctly.', () => {
  test('Native text is detected and set as main data `usePDFText.native.main` is true', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples_rotated.pdf`]);
    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    expect(doc.inputData.pdfType).toBe('text');
    expect(doc.getPage(0)?.lines?.length > 0).toBe(true);
  });

  test('Native text is detected and not set as main data `usePDFText.native.main` is false', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples_rotated.pdf`]);
    expect(doc.inputData.pdfType).toBe('text');
    expect(!!doc.getPage(0)).toBe(false);
  });

  test('OCR text is detected and set as main data `usePDFText.ocr.main` is true', async () => {
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.pdf`]);
    scribe.ScribeDoc.defaults.usePDFText.native.main = false;
    expect(doc.inputData.pdfType).toBe('ocr');
    expect(doc.getPage(0)?.lines?.length > 0).toBe(true);
    expect(doc.getPage(0).pars.length, 'the OCR layer of page 1 is grouped by the layout pass').toBe(11);
    expect(doc.getPage(1).pars.length, 'the OCR layer of page 2 is grouped by the layout pass').toBe(7);
    const stanza = doc.getPage(0).lines;
    expect(stanza[4].par, 'a wrapped line of the first stanza stays in its stanza').toBe(stanza[3].par);
    expect(docPages(doc).flatMap((page) => page.pars).every((par) => par.type === 'body'), 'OCR text gets no heading or quote role').toBe(true);
    const reflowed = /** @type {string} */ (await doc.exportData('txt', { reflowText: true }));
    expect((reflowed.match(/\n/g) || []).length, 'reflowed text of a scanned PDF breaks at the layout pass paragraphs').toBe(17);
  });

  // This is a distinct test case because the mechanism for hiding OCR text is different.
  // The OCR layer uses `3 Tr` and has no explicit /ca.
  test('Words rendered with `3 Tr` (invisible) parse to opacity 0 and default-black color', async () => {
    const opacities = new Set();
    const colors = new Set();
    for (const line of doc.getPage(0).lines) {
      for (const w of line.words) {
        opacities.add(w.style.opacity);
        colors.add(w.style.color);
      }
    }
    expect([...opacities]).toEqual([0]);
    expect([...colors]).toEqual(['#000000']);
  });

  // The OCR layer here uses ExtGState fill alpha 0 (`ca 0`) at render mode 0, not `3 Tr`.
  test('Zero-alpha OCR layer routes the document to "ocr" and imports at opacity 0', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/hvd-hl5119-7-1787239510.pdf`]);
    expect(
      doc.inputData.pdfType,
      'a scanned page whose OCR layer hides via zero fill alpha must classify as an OCR-layer document, not native text',
    ).toBe('ocr');
    const words = doc.getPage(0, { layer: 'pdf' }).lines.flatMap((l) => l.words);
    expect(words.length, 'the scan page imports its full word set').toBe(279);
    expect([...new Set(words.map((w) => w.style.opacity))],
      'every word of the alpha-hidden layer imports invisible (opacity 0)').toEqual([0]);
    expect([...new Set(words.map((w) => w.style.color))], 'the layer keeps its literal white fill color').toEqual(['#ffffff']);
    const hidden = words.find((w) => w.text === 'Honorable');
    expect(hidden?.style.opacity, 'the alpha-hidden word "Honorable" imports at opacity 0').toBe(0);
  });

  test('The alpha-hidden OCR layer gets one calibrated accuracy estimate from the layer alone', async () => {
    const quality = await doc.estimateOcrLayerQuality();
    expect(quality.status, 'a scanned page with an invisible OCR layer over its image is scored').toBe('scored');
    expect(quality.pages, 'the estimate covers the one page with invisible text over a graphic').toBe(1);
    expect(quality.words, 'every word of the alpha-hidden layer is kept, since none overlaps a visible word').toBe(279);
    expect(quality.estimatedAccuracy, 'the expected word accuracy of the layer').toBe(0.9787825722171791);
    expect(quality.belowMinAccuracy, 'an estimate over the default bar of 0.93 is not reported as below it').toBe(false);
    expect(quality.tableShare, 'no table is detected on the scan, so no kept word lies in one').toBe(0);
  });

  test('OCR text is detected and extracted but not set to main data when `usePDFText.ocr.main` is false', async () => {
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
    doc = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.pdf`]);
    // Reset to defaults
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;
    expect(doc.inputData.pdfType).toBe('ocr');
    expect(doc.getPage(0, { layer: 'pdf' })?.lines?.length > 0).toBe(true);
    expect(doc.getPage(0)).toBeUndefined();
  });

  test('The invisible OCR layer of a two-page scan is estimated whether or not it is the active layer', async () => {
    const quality = await doc.estimateOcrLayerQuality();
    expect(quality.status, 'the PDF layer is read by name, so a layer that is not active is still scored').toBe('scored');
    expect(quality.pages, 'both pages carry invisible text over a graphic').toBe(2);
    expect(quality.words, 'the kept invisible words of the two pages').toBe(407);
    expect(quality.estimatedAccuracy, 'the expected word accuracy of the layer').toBe(0.9512724132456202);
    expect(quality.adjustedScore, 'the pooled page score less the table slope times the table share').toBe(-2.1495492621090397);
    expect(quality.belowMinAccuracy, 'the default bar of 0.93 lies under the estimate').toBe(false);
    const strict = await doc.estimateOcrLayerQuality({ minAccuracy: 0.96 });
    expect(strict.belowMinAccuracy, 'a bar over the estimate reports the layer as below it').toBe(true);
    expect(strict.estimatedAccuracy, 'the bar changes the verdict and never the estimate').toBe(0.9512724132456202);
    await expect(doc.estimateOcrLayerQuality({ minAccuracy: 93 }), 'a bar of 93 is not a share from 0 to 1 and must be refused').rejects.toThrow(/from 0 to 1/);
  });

  // If angle is set it would not be replaced by the accurate angle
  // when higher quality OCR text is imported or created.
  test('Page angle is not set from invisible OCR text when usePDFText.ocr.main is false', async () => {
    expect(doc.pageMetrics[0].angle).toBe(null);
  });

  test('usePDFText.ocr.main keeps the imported OCR layer as active and runs no OCR', async () => {
    expect(doc.inputData.pdfType, 'scribe_test_pdf1 must be detected as an image+OCR-layer document ("ocr")').toBe('ocr');
    await doc.recognize({ ocrPages: 'autoShallow', usePDFText: { native: { main: true, supp: true }, ocr: { main: true, supp: true } } });
    expect(
      doc.activeLayer,
      'trusting the existing OCR layer (usePDFText.ocr.main) must keep it active and run no engine; a failure means recognize re-OCRed a page whose layer it was told to trust',
    ).toBe('pdf');
  });

  test('The estimate stands after a recognition that trusted the layer, and is rebuilt after terminate', async () => {
    const quality = await doc.estimateOcrLayerQuality();
    expect(quality.status, 'no engine ran, so the PDF layer is still the only text layer and is scored').toBe('scored');
    expect(quality.estimatedAccuracy, 'the estimate reads the PDF layer as imported').toBe(0.9512724132456202);
    await scribe.terminate();
    doc = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.pdf`]);
    const again = await doc.estimateOcrLayerQuality();
    expect(again.status, 'the tables released by terminate are built again on the next estimate').toBe('scored');
    expect(again.estimatedAccuracy, 'the rebuilt tables give the same estimate').toBe(0.9512724132456202);
    expect(again.words, 'the rebuilt estimate keeps the same words').toBe(407);
  });

  test('A bar outside 0 to 1 on recognize is refused before any work', async () => {
    await expect(doc.recognize({ minOcrLayerAccuracy: 93 }), 'a bar of 93 is not a share from 0 to 1 and must be refused').rejects.toThrow(/from 0 to 1/);
    expect(doc.layers, 'a refused call adds no text layer').toEqual(['pdf']);
    expect(doc.activeLayer, 'a refused call leaves the document as imported, with no active layer').toBe(null);
  });

  test('A bar under the layer\'s estimate keeps the imported layer as the text and sends no page to the engine', async () => {
    await doc.recognize({ minOcrLayerAccuracy: 0.9 });
    expect(doc.activeLayer, 'the trusted layer becomes the active text').toBe('pdf');
    expect(doc.layers, 'no engine layer is added when every page is trusted').toEqual(['pdf']);
    expect(doc.inputData.ocrApplied, 'no page is backed by engine output').toEqual([false, false]);
    const words = /** @type {string} */ (await doc.exportData('txt')).split(/\s+/).filter(Boolean);
    expect(words.length, 'the exported text is the layer\'s 407 words').toBe(407);
    expect((await doc.estimateOcrLayerQuality()).status, 'the layer is still the only text layer, so it is still estimated').toBe('scored');
  });

  test('A process default for minOcrLayerAccuracy applies to a bare recognize', async () => {
    scribe.ScribeDoc.defaults.minOcrLayerAccuracy = 0.9;
    try {
      await doc.recognize();
    } finally {
      scribe.ScribeDoc.defaults.minOcrLayerAccuracy = null;
    }
    expect(doc.layers, 'under the process default a bare recognize trusts the layer instead of recognizing every page').toEqual(['pdf']);
    expect(doc.activeLayer, 'the trusted layer is the active text').toBe('pdf');
  });

  afterAll(async () => {
    scribe.ScribeDoc.defaults.minOcrLayerAccuracy = null;
    await scribe.terminate();
  });
});

describe('Check that font style is detected for PDF imports.', () => {
  test('Bold style is detected', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    doc = await scribe.openDocument([`${ASSETS_PATH}/superscript_examples.pdf`]);
    // lines[26] is the "TABLE 6" header — bold, non-italic, non-underlined.
    expect(doc.getPage(5).lines[26].words.map((w) => w.text).join(' ')).toBe('TABLE 6');
    expect(doc.getPage(5).lines[26].words[0].style.bold).toBe(true);
    expect(doc.getPage(5).lines[26].words[0].style.italic).toBe(false);
    expect(doc.getPage(5).lines[26].words[0].style.underline).toBe(false);
  });

  test('Italic style is detected', async () => {
    expect(doc.getPage(5).lines[22].words[4].style.italic).toBe(true);
    expect(doc.getPage(5).lines[22].words[4].style.bold).toBe(false);
    expect(doc.getPage(5).lines[22].words[4].style.underline).toBe(false);
  });

  test('Italic style is detected when leading punctuation is non-italic', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/high-risk_protection_order_application_for_and_declaration_in_support_of_mandatory_use.pdf`]);
    // Line: "Applicant ( Print your name above),"
    // The non-italic "(" is split into its own word as a leading wrapper. Trailing
    // punctuation ")," merges into the preceding word ("above),").
    expect(doc.getPage(0).lines[15].words.map((w) => w.text).join(' ')).toBe('Applicant ( Print your name above),');
    expect(doc.getPage(0).lines[15].words[2].text).toBe('Print');
    expect(doc.getPage(0).lines[15].words[2].style.italic).toBe(true);
    expect(doc.getPage(0).lines[15].words[1].style.italic).toBe(false);
  });

  test('Bold + italic style is detected', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/complaint_1.pdf`]);
    expect(doc.getPage(0).lines[1].words[0].text).toBe('impressive');
    expect(doc.getPage(0).lines[1].words[0].style.italic).toBe(true);
    expect(doc.getPage(0).lines[1].words[0].style.bold).toBe(true);
    expect(doc.getPage(0).lines[1].words[0].style.underline).toBe(false);
  });

  test('Bold + underlined style is detected', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/E.D.Mich._2_12-cv-13821-AC-DRG_1_0.pdf`]);
    expect(doc.getPage(0).lines[22].words[0].text).toBe('COMPLAINT');
    expect(doc.getPage(0).lines[22].words[0].style.italic).toBe(false);
    expect(doc.getPage(0).lines[22].words[0].style.bold).toBe(true);
    expect(doc.getPage(0).lines[22].words[0].style.underline).toBe(true);
  });

  test('Bold + underlined section heading is detected (NATURE OF THE ACTION)', async () => {
    doc = await scribe.openDocument([`${ASSETS_PATH}/E.D.Mich._2_12-cv-13821-AC-DRG_1_0.pdf`]);
    const line = doc.getPage(0).lines[26];
    expect(line.words.map((w) => w.text).join(' ')).toBe('NATURE OF THE ACTION');
    for (const w of line.words) {
      expect(w.style.bold).toBe(true);
      expect(w.style.underline).toBe(true);
    }

    const exact =/** @type {string} */ (await doc.exportData('html'));
    expect(exact, 'HTML without reflow keeps the exact layout, whatever the document default for reflow').toContain('class="scribe-line"');
    expect(exact, 'HTML without reflow writes no article').not.toContain('<article');
    const article = /** @type {string} */ (await doc.exportData('html', { reflow: true }));
    expect(article, 'the article writes the first title paragraph as the first heading, with no bold wrapper inside it')
      .toContain('<h1>UNITED STATES DISTRICT COURT FOR THE EASTERN DISTRICT OF MICHIGAN</h1>');
    expect(article, 'the page is titled by its first heading and sized to the viewport')
      .toContain('<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>UNITED STATES DISTRICT COURT FOR THE EASTERN DISTRICT OF MICHIGAN</title>');
    expect(article, 'the article sits in a main element and carries no paragraph ids').toContain('<main>\n<article class="scribe-article">');
    expect(article, 'the exported article carries paragraph ids, which only the preview fragment carries').not.toContain('data-par=');
    expect(article, 'a numbered paragraph whose number is its own first word stays a paragraph in the article')
      .toContain('<p>1. This is an action for breach of contract');
    expect(article, 'the article keeps the running header by default, as a page-header paragraph')
      .toContain('<p class="scribe-page-header">Case 2:12-cv-13821-AC-DRG ECF No. 1, PageID.1 Filed 08/29/12 Page 1 of 6</p>');
    expect(article, 'the article keeps a page number by default, as a page-number paragraph').toContain('<p class="scribe-page-number">-2-</p>');
    expect(article, 'the article links the complaint\'s footnote reference to its note')
      .toMatch(/in this District\.<sup class="scribe-fnref"><a href="#scribe-fn-par_vBZrYtmi_13" id="scribe-fnref-par_vBZrYtmi_13">1<\/a><\/sup> Novo/);
    expect(article, 'the note is gathered at the end of the article in full, without its marker word')
      .toMatch(/<li id="scribe-fn-par_vBZrYtmi_13"><span class="scribe-fnlabel">1<\/span>The Agreement is not attached to this Complaint because certain terms are confidential\. A copy of the Agreement is in possession of the Defendants, and Plaintiffs are willing to submit a redacted version or a version under seal\. <a class="scribe-fnback"/);
    const dropped = /** @type {string} */ (await doc.exportData('html', { reflow: true, dropPageHeadersFooters: true }));
    expect(dropped, 'dropPageHeadersFooters leaves the running header out of the article').not.toContain('Case 2:12-cv-13821-AC-DRG');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that symbols are detected for PDF imports.', () => {
  test('Symbols are not combined with words', async () => {
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    // An earlier version combined the checkbox with the first word.
    doc = await scribe.openDocument([`${ASSETS_PATH}/high-risk_protection_order_application_for_and_declaration_in_support_of_mandatory_use.pdf`]);
    expect(doc.getPage(0).lines[9].words.length).toBe(4);
    expect(doc.getPage(0).lines[9].words[1].text).toBe('Attorney,');
  });

  test('Sign and Fill offers the blank form\'s checkboxes and write-in blanks on each of its 6 pages', () => {
    const pages = [0, 1, 2, 3, 4, 5].map((n) => doc.detectFillTargets(n));
    expect(pages.map((targets) => [targets.filter((t) => t.kind === 'checkbox').length, targets.filter((t) => t.kind === 'blank').length]),
      'the count of checkboxes and of blanks offered on each page').toEqual([[7, 19], [14, 2], [9, 4], [4, 1], [4, 2], [2, 11]]);
    const first = pages[0][0];
    expect([first.kind, first.source, first.bbox.left, first.bbox.top, first.bbox.right, first.bbox.bottom],
      'the first target of page 1 is the "Court Code" blank, at its underscores').toEqual(['blank', 'underscore', 563, 329, 963, 396]);
    const last = pages[1][15];
    expect([last.kind, last.source, last.bbox.left, last.bbox.top, last.bbox.right, last.bbox.bottom],
      'the last target of page 2 is a checkbox, at the square its glyph draws').toEqual(['checkbox', 'glyph', 468, 2840, 516, 2888]);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check that `keepPDFTextAlways` option works.', () => {
  test('Text-native headers are imported for image-based PDF document.', async () => {
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    // This PDF is an image-based court document but has a text-native header added by the court system.
    doc = await scribe.openDocument([`${ASSETS_PATH}/gov.uscourts.cand.249697.1.0_2.pdf`]);
    expect(doc.inputData.pdfType).toBe('image');
    // The header is the only native text and none of it is invisible, garbled or drawn by a broken font, so it becomes active text even though the document is image-based.
    expect(doc.getPage(0).lines.length, 'the court header of an image-based document must be its active text').toBe(1);
    expect(doc.getPage(0, { layer: 'pdf' }).lines.length).toBe(1);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('intel-history-1996-annual-report.pdf direct-parser regression', () => {
  /** @type {Record<number, any>} */
  const page = {};
  /** @type {ReturnType<typeof extractPDFTextDirect>[number]} */
  let parsed13;

  beforeAll(async () => {
    const pdfBytes = await readPdfBytes(`${ASSETS_PATH}/intel-history-1996-annual-report.pdf`);
    const pages = /** @type {any[]} */ (extractPDFTextDirect(pdfBytes));
    for (const i of [7, 8, 10, 18]) page[i] = pages[i].pageObj;
    parsed13 = pages[13];
  });

  describe('page 10 — dot leaders split from preceding text', () => {
    // Page 10 is a financial statement with dot leaders separating labels from
    // values. The dots are rendered at a smaller text-matrix size (Tm scale 5)
    // than the labels (scale 9.5), but use the same font and sit on the same
    // baseline with zero gap. Without a word split at the font-size boundary,
    // the dots merge into the preceding word ("equivalents.......").
    test('"equivalents" should not contain trailing dot leaders', () => {
      const word = page[10].lines.flatMap((/** @type {any} */ ln) => ln.words).find((/** @type {any} */ w) => w.text.startsWith('equivalents'));
      expect(word).toBeTruthy();
      expect(word.text).toBe('equivalents');
    });

    test('"expenses" should not contain trailing dot leaders', () => {
      const words = page[10].lines.flatMap((/** @type {any} */ ln) => ln.words).filter((/** @type {any} */ w) => w.text.startsWith('expenses'));
      expect(words.length).toBeGreaterThan(0);
      for (const word of words) {
        expect(word.text).toBe('expenses');
      }
    });
  });

  describe('page 18 — drop caps merge with continuation text', () => {
    // Page 18 has drop cap letters: a large "I" starting "Intel posted record..."
    // and a large "T" starting "The Company's financial condition...". The drop
    // cap is rendered at Tm scale 26.79 while the continuation uses scale 9.5
    // (same font F17). The drop cap baseline sits lower (it spans multiple
    // lines), but the continuation should still merge into the same line.
    test('Line 42: drop cap "I" + "ntel" continuation', () => {
      expect(page[18].lines[42].words[0].text).toBe('I');
      expect(page[18].lines[42].words[0].style.dropcap).toBe(true);
      expect(page[18].lines[42].words[0].bbox.bottom).toBe(353);
      expect(page[18].lines[42].words[1].text).toBe('ntel');
      expect(page[18].lines[42].words[1].style.sup).not.toBe(true);
    });

    test('Line 137: drop cap "T" + "he" continuation', () => {
      expect(page[18].lines[137].words[0].text).toBe('T');
      expect(page[18].lines[137].words[0].style.dropcap).toBe(true);
      expect(page[18].lines[137].words[0].bbox.bottom).toBe(1006);
      expect(page[18].lines[137].words[1].text).toBe('he');
      expect(page[18].lines[137].words[1].style.sup).not.toBe(true);
    });

    // The header has "Management's discussion and analysis" at size 29.5 and
    // "of financial condition" at size 17.7 on a different baseline. These must
    // be separate lines, with "of" not flagged as superscript.
    test('Line 234 large heading "Management’s discussion and analysis"', () => {
      expect(page[18].lines[234].words[0].text).toBe('Management’s');
      expect(page[18].lines[234].words[3].text).toBe('analysis');
    });

    test('Line 235 sub-heading "of financial condition" (not superscript)', () => {
      expect(page[18].lines[235].words[0].text).toBe('of');
      expect(page[18].lines[235].words[0].style.sup).not.toBe(true);
      expect(page[18].lines[235].words[2].text).toBe('condition');
    });
  });

  describe('page 7 — curly-quote merging and drop caps', () => {
    // Page 7 references the Intel jingle as "bong" with curly quotes. The
    // opening U+201C is emitted later in the content stream than "bong",
    // landing on a separate line; it must be merged into the same word.
    test('Line 59 word 0: "“bong”" (curly-quoted, split from "sound")', () => {
      expect(page[7].lines[59].words[0].text).toBe('“bong”');
    });

    // Page 7 has 4 drop caps each isolated on their own line instead of being
    // on the same line as the continuation text:
    //   "T" + "he Intel Inside..." / "I" + "n 1996, we launched..." /
    //   "W" + "e have worked..."   / "I" + "n1996, more than..."
    test('Line 7: drop cap "T" + "he"', () => {
      expect(page[7].lines[7].words[0].text).toBe('T');
      expect(page[7].lines[7].words[0].style.dropcap).toBe(true);
      expect(page[7].lines[7].words[1].text).toBe('he');
    });

    test('Line 22: drop cap "I" + "n"', () => {
      expect(page[7].lines[22].words[0].text).toBe('I');
      expect(page[7].lines[22].words[0].style.dropcap).toBe(true);
      expect(page[7].lines[22].words[1].text).toBe('n');
    });

    test('Line 39: drop cap "W" + "e"', () => {
      expect(page[7].lines[39].words[0].text).toBe('W');
      expect(page[7].lines[39].words[0].style.dropcap).toBe(true);
      expect(page[7].lines[39].words[1].text).toBe('e');
    });

    test('Line 49: drop cap "I" + "n1996,"', () => {
      expect(page[7].lines[49].words[0].text).toBe('I');
      expect(page[7].lines[49].words[0].style.dropcap).toBe(true);
      expect(page[7].lines[49].words[1].text).toBe('n1996,');
    });
  });

  describe('page 13 — a table found by the alignment of its text alone', () => {
    test('Each printed line of the table is a row of its own', () => {
      const { rows } = scribe.extractTextFromTables(parsed13.pageObj, parsed13.dataTablePage)[0];
      expect(rows, 'two entries of the table share a row, so their dollar values share a cell').toEqual([
        ['(In millions)', '1996', '1995'],
        ['Swaps hedging investments in debt securities', '$ 900', '$ 824'],
        ['Swaps hedging investments in equity securities', '$ 918', '$ 567'],
        ['Swaps hedging debt', '$ 456', '$ 156'],
        ['Currency forward contracts', '$ 1,499', '$ 1,310'],
        ['Currency options', '$ 94', '$ 28'],
        ['Options hedging investments', '', ''],
        ['in marketable equity securities', '$ 82', '$ —'],
        ['Options hedging investments in', '', ''],
        ['non-marketable instruments', '$ —', '$ 82'],
      ]);
    });
  });

  describe('page 8 — body text near decorative lines is not falsely underlined', () => {
    // Page 8 has several words flagged as underlined due to nearby thin
    // horizontal vector paths that are decorative borders, not real underlines.
    test('Line 3 word 0 "worldwide"', () => {
      expect(page[8].lines[3].words[0].text).toBe('worldwide');
      expect(page[8].lines[3].words[0].style.underline).not.toBe(true);
    });

    test('Line 34 words 0-2 "Brazil is hot"', () => {
      expect(page[8].lines[34].words[0].text).toBe('Brazil');
      expect(page[8].lines[34].words[0].style.underline).not.toBe(true);
      expect(page[8].lines[34].words[1].text).toBe('is');
      expect(page[8].lines[34].words[1].style.underline).not.toBe(true);
      expect(page[8].lines[34].words[2].text).toBe('hot');
      expect(page[8].lines[34].words[2].style.underline).not.toBe(true);
    });

    test('Line 49 words 0-1 "of China"', () => {
      expect(page[8].lines[49].words[0].text).toBe('of');
      expect(page[8].lines[49].words[0].style.underline).not.toBe(true);
      expect(page[8].lines[49].words[1].text).toBe('China');
      expect(page[8].lines[49].words[1].style.underline).not.toBe(true);
    });

    test('Line 61 words 0-1 "The India"', () => {
      expect(page[8].lines[61].words[0].text).toBe('The');
      expect(page[8].lines[61].words[0].style.underline).not.toBe(true);
      expect(page[8].lines[61].words[1].text).toBe('India');
      expect(page[8].lines[61].words[1].style.underline).not.toBe(true);
    });
  });
});

describe('Check that password-protected PDFs are refused.', () => {
  test('A PDF that needs a password is refused by name', async () => {
    const refusal = await scribe.openDocument([`${ASSETS_PATH}/password_protected.pdf`]).then(() => null, (err) => err);
    expect(refusal, 'a PDF that needs a password opens as blank pages instead of being refused').toBeInstanceOf(Error);
    expect(refusal.name, 'an app cannot tell a PDF that needs a password from one that is broken').toBe('PdfPasswordError');
    expect(refusal.message, 'the refusal does not say what the PDF needs').toBe('The PDF needs a password.');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});
