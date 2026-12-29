import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { ASSETS_PATH, LANG_PATH } from './_paths.js';
import { docPages } from './_pages.js';
import { docxPart } from './_docx.js';
import { hocrAtScale, altoAtScale } from './_scaledOcr.js';

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

// Using arrow functions breaks references to `this`.

/**
 * @param {Array<OcrPage>} ocrArr
 */
const hocrView = (ocrArr) => ocrArr.map((page) => ({
  dims: page.dims,
  pars: page.pars.map((par) => par.lines.map((line) => page.lines.indexOf(line))),
  lines: page.lines.map((line) => ({
    par: line.par ? page.pars.indexOf(line.par) : null,
    bbox: [line.bbox.left, line.bbox.top, line.bbox.right, line.bbox.bottom].map(Math.round),
    baseline: [Number(line.baseline[0].toFixed(6)), Math.round(line.baseline[1])],
    ascHeight: line.ascHeight === null ? null : Number(line.ascHeight.toFixed(3)),
    xHeight: line.xHeight === null ? null : Number(line.xHeight.toFixed(3)),
    words: line.words.map((word) => ({
      id: word.id,
      text: word.text,
      lang: word.lang,
      conf: Math.round(word.conf),
      bbox: [word.bbox.left, word.bbox.top, word.bbox.right, word.bbox.bottom].map(Math.round),
      font: word.style.font,
      bold: word.style.bold,
      italic: word.style.italic,
      underline: word.style.underline,
      smallCaps: word.style.smallCaps,
      sup: word.style.sup,
      dropcap: word.style.dropcap,
    })),
  })),
}));

async function readFileContent(filePath) {
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    const fs = await import('node:fs/promises');
    return fs.readFile(filePath, 'utf-8');
  }
  const response = await fetch(filePath);
  return response.text();
}

/** @param {string} hocr */
const lineMarkup = (hocr) => hocr.match(/<span class='(?:ocr_line|ocr_caption)'[\s\S]+?(?:<\/span>\s*){2}/g) || [];
/** @param {string} hocr */
const lineOrder = (hocr) => [...hocr.matchAll(/class='ocr_(?:line|caption)' id='([^']+)'/g)].map((m) => m[1]);
/** @param {string} hocr */
const ocrSystem = (hocr) => hocr.match(/<meta name='ocr-system' content='([^']*)'/)?.[1];

describe('Check .hocr export of a document from another format.', () => {
  test('Exporting to .hocr and reimporting should restore OCR data without modification', async () => {
    const doc = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.abbyy.xml`]);
    const freshExport = /** @type {string} */ (await doc.exportData('hocr'));
    const docAgain = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.abbyy.xml`]);
    expect(await docAgain.exportData('hocr'), 'two imports of one file export different hOCR').toBe(freshExport);
    await docAgain.close();
    // A drop cap's nested span once ended its line early on re-import.
    doc.getPage(0).lines[0].words[0].style.dropcap = true;

    const undone = () => doc.getPage(0).lines[0].words[1];
    const redone = () => doc.getPage(0).lines[12].words[0];
    expect([undone().text, undone().conf, redone().text, redone().conf], 'the two doubtful words these edits correct').toEqual(['grave.', 0, 't', 0]);
    doc.editWords([0], 'Edited word', () => {
      const word = undone();
      word.text = 'tomb.';
      word.conf = 100;
    });
    expect(doc.docHistory.undoStack.at(-1)?.label, 'a word edit records one undo step under its label').toBe('Edited word');
    expect(doc.undo(), 'a word edit is undoable').toBe(true);
    expect([undone().text, undone().conf], 'undo restores the word\'s text and confidence').toEqual(['grave.', 0]);
    doc.editWords([doc.getPage(0)], 'Edited word', () => {
      const word = redone();
      word.text = 'to';
      word.conf = 100;
    });
    doc.undo();
    expect([redone().text, redone().conf], 'undoing the second edit restores its word').toEqual(['t', 0]);
    expect(doc.redo(), 'an undone word edit is redoable').toBe(true);
    expect([redone().text, redone().conf], 'redo re-applies the correction and its confidence').toEqual(['to', 100]);

    const rolePar = () => doc.getPage(0).lines[0].par;
    expect([rolePar().type, rolePar().headingLevel], 'the first paragraph starts as body text').toEqual(['body', null]);
    doc.editWords([0], 'Paragraph role', () => {
      const par = rolePar();
      par.type = 'title';
      par.headingLevel = 2;
    });
    expect(await doc.exportData('md', { pageArr: [0] }), 'a paragraph made a level-2 heading opens the Markdown export as one').toMatch(/^## /);
    expect(doc.undo(), 'a paragraph role edit is undoable').toBe(true);
    expect([rolePar().type, rolePar().headingLevel], 'undo restores the paragraph role').toEqual(['body', null]);
    expect(await doc.exportData('md', { pageArr: [0] }), 'the undone heading leaves the Markdown export').not.toMatch(/^## /);

    const view1 = hocrView(docPages(doc));

    const hocrOutStr = /** @type {string} */ (await doc.exportData('hocr'));
    const lineIds = lineOrder(hocrOutStr);
    const parIds = [...hocrOutStr.matchAll(/class='ocr_par' id='([^']+)'/g)].map((m) => m[1]);
    expect([lineIds.length, lineIds[0], lineIds[27], lineIds[28], lineIds[58]], 'the lines of a layer not from hOCR are not numbered by page position')
      .toEqual([59, 'line_1_1', 'line_1_28', 'line_2_1', 'line_2_31']);
    expect([parIds.length, parIds[0], parIds[19], parIds[20], parIds[27]], 'the paragraphs of a layer not from hOCR are not numbered by page position')
      .toEqual([28, 'par_1_1', 'par_1_20', 'par_2_1', 'par_2_8']);
    const doc2 = await scribe.openDocument({ ocrFiles: [new TextEncoder().encode(hocrOutStr).buffer] });

    expect(hocrView(docPages(doc2)), 'words, lines, metrics or paragraphs changed across an hOCR export and re-import').toEqual(view1);
    expect(ocrSystem(hocrOutStr), 'a document not from hOCR names another producer').toBe('scribe.js');
    expect([doc2.getPage(0).lines[0].words[1].text, doc2.getPage(0).lines[0].words[1].conf], 'an undone word edit must not reach the hOCR export').toEqual(['grave.', 0]);
    expect([doc2.getPage(0).lines[12].words[0].text, doc2.getPage(0).lines[12].words[0].conf], 'a redone word edit reaches the hOCR export with its confidence').toEqual(['to', 100]);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check .hocr export of a document imported from hOCR.', () => {
  /** @type {string} */
  let input;
  /** @type {string} */
  let unedited;
  /** @type {string} */
  let edited;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let reimported;
  /** @type {Array<Array<number>>} The lines of each paragraph, by their place among the page's lines. */
  let parsBefore;
  /** @type {{lines: Array<string>, pars: Array<string>}} */
  let memoryIds;
  /** @type {?object} */
  let secondSourceAfterAbbyy;
  /** @type {string} */
  let lastLineDeleted;
  /** @type {Array<string>} */
  let addedOrder;
  /** @type {string} */
  let lineAdded;
  /** @type {string} */
  let regrouped;
  /** @type {string} */
  let langEdited;
  /** @type {string} */
  let secondInput;
  /** @type {Array<string>} */
  let secondOrder;
  /** @type {string} */
  let otherLayer;
  /** @type {string} */
  let uploadAfterModel;
  /** @type {string} */
  let modelExport;
  /** @type {string} */
  let restoredUpload;
  /** @type {string} */
  let restoredModel;
  /** @type {string} */
  let secondParDeleted;
  /** @type {string} */
  let droppedInput;
  /** @type {string} */
  let droppedUnedited;
  /** @type {string} */
  let droppedRedacted;
  /** @type {string} */
  let lineOnlyInput;
  /** @type {string} */
  let lineOnlyAfterReflow;
  /** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */
  let lineOnlyLangEdited;
  /** @type {string} */
  let lineOnlyAllGerman;
  /** @type {ArrayBuffer} */
  let lineOnlyAllGermanDocx;
  /** @type {string} */
  let lineOnlyRedacted;
  /**
   * The uploaded hOCR scaled to twice its pixel dimensions.
   * @type {string}
   */
  let doubledInput;
  /**
   * Page size, word box, and hOCR exports for the layer imported from `doubledInput`.
   * @type {Record<string, string|Array<number>>}
   */
  const doubled = {};
  /**
   * Warnings, page size, word box, and ALTO export for the layer imported from the ALTO fixture at 2x width and 3x height.
   * @type {Record<string, unknown>}
   */
  const stretched = {};
  /**
   * Page size and hOCR export after reopening the edited session with a different-sized image.
   * @type {Record<string, string>}
   */
  const besideOtherImage = {};

  beforeAll(async () => {
    input = await readFileContent(`${ASSETS_PATH}/bill.hocr`);
    const doc = await scribe.openDocument([`${ASSETS_PATH}/bill.png`, `${ASSETS_PATH}/bill.hocr`]);
    // Every export below reads pages, and a page object held across one may no longer be the document's, so each edit reads the page again.
    const page = () => doc.getPage(0);
    const pageBefore = page();
    parsBefore = pageBefore.pars.map((par) => par.lines.map((line) => pageBefore.lines.indexOf(line)));
    memoryIds = { lines: pageBefore.lines.slice(0, 3).map((line) => line.id), pars: pageBefore.pars.map((par) => par.id) };
    unedited = /** @type {string} */ (await doc.exportData('hocr'));
    page().lines[1].words[0].text = 'Lien';
    page().lines[1].words[1].style.font = 'Q&A Sans';
    page().lines[1].words[2].style.font = "O'Brien; Serif";
    page().lines[1].words[3].text = "l'été";
    page().lines[1].words[4].text = 'd‘une';
    page().lines[1].words[5].text = '"été"';
    edited = /** @type {string} */ (await doc.exportData('hocr'));
    reimported = await scribe.openDocument({ ocrFiles: [new TextEncoder().encode(edited).buffer] });

    // The editor's word deletion removes an emptied line from the page but not from its paragraph.
    scribe.utils.ocr.deletePageWords(page(), page().lines[page().lines.length - 1].words.map((word) => word.id));
    lastLineDeleted = /** @type {string} */ (await doc.exportData('hocr'));

    const addedBox = {
      left: 40, top: 96, right: 120, bottom: 108,
    };
    const addedLine = new scribe.utils.ocr.OcrLine(page(), { ...addedBox }, [0, 0], 10, null);
    const addedWord = new scribe.utils.ocr.OcrWord(addedLine, 'added_word', 'ADDED', { ...addedBox });
    addedWord.conf = 100;
    addedLine.words = [addedWord];
    page().lines.splice(3, 0, addedLine);
    addedOrder = lineOrder(lastLineDeleted);
    addedOrder.splice(3, 0, 'line_1_15');
    lineAdded = /** @type {string} */ (await doc.exportData('hocr'));

    scribe.utils.assignParagraphs(page(), 0);
    regrouped = /** @type {string} */ (await doc.exportData('hocr'));

    const sixthLineWord = input.match(/id='line_1_6'[\s\S]*?id='(word_1_\d+)'/)[1];
    page().lines.find((line) => line.words[0].id === sixthLineWord).words[0].lang = 'deu';
    langEdited = /** @type {string} */ (await doc.exportData('hocr'));

    // The tesseract.js reading of the same scan reuses the upload's line ids.
    secondInput = await readFileContent(`${ASSETS_PATH}/bill.tesseractjs.hocr`);
    await doc.importFilesSupp([`${ASSETS_PATH}/bill.tesseractjs.hocr`], 'Second');
    secondOrder = lineOrder(secondInput);
    otherLayer = /** @type {string} */ (await doc.exportData('hocr', { ocrName: 'Second' }));

    class MockHocrModel {
      static config = { name: 'Mock hOCR', outputFormat: 'hocr' };

      static async recognizeImage() {
        return { success: true, rawData: secondInput, format: 'hocr' };
      }
    }
    await doc.recognize({ model: MockHocrModel });
    uploadAfterModel = /** @type {string} */ (await doc.exportData('hocr', { ocrName: 'User Upload' }));
    modelExport = /** @type {string} */ (await doc.exportData('hocr', { ocrName: 'Mock hOCR' }));

    const saveAndRestore = async (/** @type {string} */ ocrName, image = 'bill.png') => {
      const session = /** @type {string} */ (await doc.exportData('scribe', { scribeSession: true, compressScribe: false, ocrName }));
      const restored = await scribe.openDocument({ scribeFiles: [new TextEncoder().encode(session).buffer], imageFiles: [`${ASSETS_PATH}/${image}`] });
      const size = `${restored.getPage(0).dims.width}x${restored.getPage(0).dims.height}`;
      return { hocr: /** @type {string} */ (await restored.exportData('hocr')), size };
    };
    restoredUpload = (await saveAndRestore('User Upload')).hocr;
    restoredModel = (await saveAndRestore('Mock hOCR')).hocr;
    const resized = await saveAndRestore('User Upload', 'testocr.png');
    besideOtherImage.size = resized.size;
    besideOtherImage.hocr = resized.hocr;

    doubledInput = hocrAtScale(input, 2);
    await doc.importFilesSupp([new File([doubledInput], 'bill.double.hocr')], 'Double');
    const doubledPage = () => doc.getPage(0, { layer: 'Double' });
    const wordBox = (/** @type {OcrWord} */ word) => [word.bbox.left, word.bbox.top, word.bbox.right, word.bbox.bottom];
    doubled.size = `${doubledPage().dims.width}x${doubledPage().dims.height}`;
    doubled.word = wordBox(doubledPage().lines[1].words[0]);
    doubled.unedited = /** @type {string} */ (await doc.exportData('hocr', { ocrName: 'Double' }));
    doubledPage().lines[1].words[0].text = 'Lien';
    doubled.edited = /** @type {string} */ (await doc.exportData('hocr', { ocrName: 'Double' }));
    doubled.restored = (await saveAndRestore('Double')).hocr;

    /** @type {Array<string>} */
    const stretchWarnings = [];
    const warningHandlerPrev = doc.warningHandler;
    doc.warningHandler = ({ message }) => { stretchWarnings.push(message); };
    await doc.importFilesSupp([new File([altoAtScale(await readFileContent(`${ASSETS_PATH}/bill.alto.xml`), 2, 3)], 'bill.stretched.alto.xml')], 'Stretched');
    doc.warningHandler = warningHandlerPrev;
    const stretchedPage = doc.getPage(0, { layer: 'Stretched' });
    stretched.warnings = stretchWarnings;
    stretched.size = `${stretchedPage.dims.width}x${stretchedPage.dims.height}`;
    stretched.word = wordBox(stretchedPage.lines[0].words[0]);
    stretchedPage.lines[0].words[0].style.size = 12;
    stretched.alto = /** @type {string} */ (await doc.exportData('alto', { ocrName: 'Stretched' }));

    const second = doc.getPage(0, { layer: 'Second' });
    scribe.utils.ocr.deletePageWords(second, second.lines[0].words.map((word) => word.id));
    secondParDeleted = /** @type {string} */ (await doc.exportData('hocr', { ocrName: 'Second' }));

    await doc.importFilesSupp([`${ASSETS_PATH}/bill.abbyy.xml`], 'Second');
    const secondSession = JSON.parse(/** @type {string} */ (await doc.exportData('scribe', { scribeSession: true, compressScribe: false, ocrName: 'Second' }))).session;
    secondSourceAfterAbbyy = secondSession.hocrSource ? secondSession.hocrSource.pages[0] ?? null : null;

    const line13 = input.match(/<span class='ocr_line' id='line_1_13'[\s\S]+?<\/span>\s*<\/span>/)[0];
    droppedInput = input.replace(line13, line13.replace(/title='bbox [^;']*; /g, "title='"));
    const droppedDoc = await scribe.openDocument({ ocrFiles: [new TextEncoder().encode(droppedInput).buffer] });
    droppedUnedited = /** @type {string} */ (await droppedDoc.exportData('hocr'));
    droppedDoc.addRedactions([{
      page: 0,
      bbox: {
        left: 0, top: 0, right: 957, bottom: 307,
      },
    }]);
    droppedRedacted = /** @type {string} */ (await droppedDoc.exportData('hocr'));

    // A reflowed text export assigns paragraphs in place to a page that has none.
    const fix = 'gov.uscourts.cand.431002.77.1_p76-83+86-89+148-151.p8.tesseract.hocr';
    lineOnlyInput = await readFileContent(`${ASSETS_PATH}/${fix}`);
    const lineOnlyDoc = await scribe.openDocument([`${ASSETS_PATH}/${fix}`]);
    await lineOnlyDoc.exportData('txt', { reflow: true });
    lineOnlyAfterReflow = /** @type {string} */ (await lineOnlyDoc.exportData('hocr'));
    const lineOnlyFirst = lineOnlyDoc.getPage(0).lines[0];
    for (const word of lineOnlyFirst.words) word.lang = 'deu';
    lineOnlyFirst.words[0].text = 'EDITED';
    const lineOnlyEdited = /** @type {string} */ (await lineOnlyDoc.exportData('hocr'));
    lineOnlyLangEdited = await scribe.openDocument({ ocrFiles: [new TextEncoder().encode(lineOnlyEdited).buffer] });
    for (const line of lineOnlyDoc.getPage(0).lines) {
      for (const word of line.words) {
        word.lang = 'deu';
      }
    }
    lineOnlyAllGerman = /** @type {string} */ (await lineOnlyDoc.exportData('hocr'));
    lineOnlyAllGermanDocx = /** @type {ArrayBuffer} */ (await lineOnlyDoc.exportData('docx', { reflow: false }));
    lineOnlyDoc.addRedactions([{
      page: 0,
      bbox: {
        left: 1118, top: 2913, right: 1461, bottom: 2977,
      },
    }]);
    lineOnlyRedacted = /** @type {string} */ (await lineOnlyDoc.exportData('txt', { reflow: false }));
  });

  test('An unedited export returns the uploaded markup', async () => {
    expect(lineMarkup(unedited), 'an unedited export changed a line of the uploaded hOCR').toEqual(lineMarkup(input));
    expect(ocrSystem(unedited), 'the producing engine was replaced in ocr-system').toBe('tesseract 5.1.0-471-gbc490');
    expect((unedited.match(/<meta name=/g) || []).length, 'the head carries metas that are not hOCR metadata').toBe(3);
    expect((unedited.match(/class='ocr_par'/g) || []).length, 'paragraphs were dropped from the export').toBe(4);
    expect(unedited, 'a non-text element of the page was dropped from the export').toContain("<div class='ocr_photo' id='block_1_3' title=\"bbox 27 94 939 104\"></div>");
  });

  test('An edit changes only the line it touched', async () => {
    const before = lineMarkup(input);
    const after = lineMarkup(edited);
    expect(after.length, 'an edit to one word added or dropped a line').toBe(before.length);
    expect(before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null), 'an edit to one word rewrote other lines').toEqual([1]);
    expect(after[1], 'the edited line does not carry the new text').toContain('>Lien</span>');
    expect(after[1], 'the edited word lost its id').toContain("id='word_1_3'");
    expect(after[1], 'the edited word lost its confidence').toContain('x_wconf 96');
    expect(after[1], 'the edited line lost its id').toContain("id='line_1_2'");
    expect(edited, 'a non-text element of the page was dropped after an edit').toContain("id='block_1_3'");
  });

  test('Deleting a paragraph\'s only line removes the paragraph and its carea', async () => {
    expect(lineMarkup(lastLineDeleted).length, 'the deleted line is still exported, or another line was lost').toBe(13);
    expect(lastLineDeleted, 'the deleted line was written back as an empty line').not.toContain("id='line_1_14'");
    expect(lastLineDeleted, 'the emptied paragraph is still exported').not.toContain("id='par_1_4'");
    expect(lastLineDeleted, 'the emptied carea is still exported').not.toContain("id='block_1_5'");
    expect(lastLineDeleted, 'a container was written with an empty bounding box').not.toContain('bbox 0 0 0 0');
  });

  test('A line added in memory is written in reading order, and every id stays unique', async () => {
    expect(lineOrder(lineAdded), 'the added line was not written where it sits among the page\'s lines').toEqual(addedOrder);
    expect(lineAdded, 'the added word is missing from the export').toContain('>ADDED</span>');
    const ids = [...lineAdded.matchAll(/\sid='([^']+)'/g)].map((m) => m[1]);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i), 'two elements of the export share an id').toEqual([]);
  });

  test('Regrouping the page\'s paragraphs in memory changes nothing in the export', async () => {
    expect(regrouped, 'paragraphs the uploaded file does not know moved or rewrote its lines').toBe(lineAdded);
  });

  test('Changing a word\'s language rewrites that line alone', async () => {
    const before = lineMarkup(regrouped);
    const after = lineMarkup(langEdited);
    const changed = before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null);
    expect(changed.map((i) => lineOrder(langEdited)[i]), 'a language edit was written back as the old markup, or rewrote other lines').toEqual(['line_1_6']);
    expect(after[changed[0]], 'the rebuilt line does not carry the new language').toContain("lang='deu'");
  });

  test('Exporting another hOCR layer returns that layer\'s own markup', async () => {
    expect(lineMarkup(otherLayer), 'the second layer\'s lines were not returned as its file has them').toEqual(lineMarkup(secondInput));
    expect(lineOrder(otherLayer), 'the second layer\'s lines were written in the uploaded file\'s order').toEqual(secondOrder);
    expect(ocrSystem(otherLayer), 'the uploaded file\'s engine was named as the producer of a file that has none').toBe('scribe.js');
    expect(otherLayer, 'the uploaded file\'s photo was carried into another layer\'s export').not.toContain("class='ocr_photo'");
  });

  test('A recognition model\'s hOCR does not replace the uploaded file\'s markup', async () => {
    expect(uploadAfterModel, 'the upload exports differently after a model run').toBe(langEdited);
    expect(lineMarkup(modelExport), 'the model\'s own lines were not returned as the model wrote them').toEqual(lineMarkup(secondInput));
  });

  test('Deleting one paragraph of a carea that holds others rebuilds the carea\'s box', async () => {
    expect(secondParDeleted, 'the emptied paragraph is still exported').not.toContain("id='par_1_1'");
    expect(secondParDeleted, 'the carea kept the box of the deleted paragraph').toContain("<div class='ocr_carea' id='block_1_1' title=\"bbox 32 35 932 307\">");
  });

  test('Every layer\'s remembered markup survives a session save and restore', async () => {
    expect(restoredUpload, 'the upload exports differently after a session restore').toBe(langEdited);
    expect(restoredModel, 'the model\'s layer exports differently after a session restore').toBe(modelExport);
  });

  test('An hOCR file of another pixel size is read at the page\'s scale and written back in the file\'s own pixels', async () => {
    expect([doubled.size, doubled.word], 'a layer made from an hOCR file of twice the page\'s pixel size is not held at the page\'s scale').toEqual(['957x307', [32, 35, 66, 47]]);
    expect(lineMarkup(/** @type {string} */ (doubled.unedited)), 'an unedited export changed a line of an hOCR file whose pages have another pixel size than the page')
      .toEqual(lineMarkup(doubledInput));
    expect(doubled.unedited, 'an unedited export does not return the page tag of an hOCR file whose pages have another pixel size than the page')
      .toContain("<div class='ocr_page' id='page_1' title='image \"_img/bill.png\"; bbox 0 0 1914 614; ppageno 0; scan_res 96 96'>");
    const before = lineMarkup(doubledInput);
    const after = lineMarkup(/** @type {string} */ (doubled.edited));
    expect(before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null), 'an edit to one word rewrote other lines of a file of another pixel size').toEqual([1]);
    expect(after[1], 'the edited line of a file of another pixel size does not carry the new text').toContain('>Lien</span>');
    expect([...after[1].matchAll(/title=(["'])(.*?)\1/g)].map((m) => m[2]), 'the edited line of a file of another pixel size, or one of its words, is not written in the file\'s own pixels').toEqual([
      'bbox 64 70 648 100; baseline 0 -6; x_size 30; x_descenders 6; x_ascenders 8',
      'bbox 64 70 132 94; x_wconf 96',
      'bbox 142 70 174 94; x_wconf 96',
      'bbox 182 70 278 94; x_wconf 96',
      'bbox 290 70 454 100; x_wconf 96',
      'bbox 466 70 536 94; x_wconf 97',
      'bbox 546 70 648 94; x_wconf 96',
    ]);
    expect(doubled.restored, 'a layer made from a file of another pixel size exports differently after a session restore').toBe(doubled.edited);
  });

  test('An ALTO file stretched against the page is read at the page\'s scale, with a warning, and written back in the file\'s own pixels', async () => {
    expect(stretched.warnings, 'a file whose page has other proportions than the page was fitted without a warning that names the page and both sizes')
      .toEqual(['Page 1: the imported text was made for a page of 1914 by 921 pixels and this page is 957 by 307, so its words were fitted to the page and may not lie on the print.']);
    expect([stretched.size, stretched.word], 'a layer made from an ALTO file of another pixel size is not held at the page\'s scale').toEqual(['957x307', [32, 17, 78, 30]]);
    const alto = /** @type {string} */ (stretched.alto);
    expect(alto.match(/<Page [^>]*>/)?.[0], 'the ALTO export does not give the page the size the file gave it').toBe('<Page ID="Page1" PHYSICAL_IMG_NR="1" HEIGHT="921" WIDTH="1914">');
    expect(alto.match(/<String [^>]*CONTENT="FIRST"[^>]*>/)?.[0], 'a word of the ALTO export is not in the file\'s own pixels, or does not refer to its text style')
      .toBe('<String WC="1.00" STYLEREFS="font0" CONTENT="FIRST" HEIGHT="39" WIDTH="92" VPOS="51" HPOS="64"/>');
    expect(alto.match(/<TextStyle ID="font0"[^>]*>/)?.[0], 'a font size of the ALTO export is not in the file\'s own pixels').toBe('<TextStyle ID="font0" FONTFAMILY="Arial" FONTSIZE="36"/>');
  });

  test('An edited session reopened beside an image of another size keeps its edits and returns the untouched lines as uploaded', async () => {
    expect(besideOtherImage.size, 'a session that states its page size was not brought to the size of the image it was reopened beside').toBe('640x480');
    const before = lineMarkup(langEdited);
    const after = lineMarkup(besideOtherImage.hocr);
    expect(after.length, 'a line was added or lost when the session was reopened beside an image of another size').toBe(14);
    expect(before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null),
      'a line the user did not touch is not returned as uploaded once the session was reopened beside an image of another size').toEqual([1, 6]);
    expect(after[1], 'a line edited before the save was written back as its uploaded markup').toContain('>Lien</span>');
    expect(after[1].match(/title="([^"]*)"/)?.[1], 'a line edited before the save is not written within a pixel of where the file has it')
      .toBe('bbox 31 35 324 50; baseline 0 -3; x_size 15.197917; x_descenders 3.197917; x_ascenders 4');
    expect(besideOtherImage.hocr, 'the page tag is not returned as uploaded once the session was reopened beside an image of another size')
      .toContain("<div class='ocr_page' id='page_1' title='image \"_img/bill.png\"; bbox 0 0 957 307; ppageno 0; scan_res 96 96'>");
  });

  test('A paragraph holding a line the importer dropped is returned as uploaded', async () => {
    const parTag = (/** @type {string} */ hocr) => hocr.match(/<p class='ocr_par' id='par_1_3'[^>]*>/)?.[0];
    expect(parTag(droppedUnedited), 'the paragraph was rebuilt although none of its lines was edited').toBe(parTag(droppedInput));
    expect(droppedUnedited, 'the dropped line was not returned as uploaded').toContain("id='line_1_13'");
  });

  test('A redacted export carries nothing the importer dropped', async () => {
    expect(droppedRedacted, 'text of a line the importer dropped leaked past a redaction').not.toContain('02Aug2018');
    expect((droppedRedacted.match(/class='ocrx_word'/g) || []).length, 'a word survived a redaction of the whole page').toBe(0);
  });

  test('A reflowed text export does not restructure a later hOCR export', async () => {
    const lines = (/** @type {string} */ hocr) => hocr.match(/<span class='ocr_line'[\s\S]+?(?:<\/span>\s*){2}/g) || [];
    expect(lines(lineOnlyAfterReflow), 'the paragraphs a reflowed export grouped in memory moved or rewrote the uploaded lines').toEqual(lines(lineOnlyInput));
    expect((lineOnlyAfterReflow.match(/class='ocr_par'/g) || []).length, 'in-memory paragraphs were written into the hOCR of a file that has none').toBe(0);
  });

  test('A rebuilt line outside any paragraph keeps its language', async () => {
    const first = lineOnlyLangEdited.getPage(0).lines[0];
    expect(first.words[0].text, 'the edit did not survive re-import').toBe('EDITED');
    expect([...new Set(first.words.map((word) => word.lang))], 'the words of a rebuilt paragraph-less line lost their language').toEqual(['deu']);
  });

  test('The root tag of an export declares the dominant language of its words', async () => {
    expect(unedited, 'an English export does not declare English on its root tag').toContain('<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">');
    expect(lineOnlyAllGerman, 'a German document does not declare German on its root tag').toContain('<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="de" lang="de">');
    expect((lineOnlyAllGerman.match(/class='ocr_par'/g) || []).length, 'a page whose file holds no paragraphs gained one').toBe(0);
  });

  test('A single-language German document exports a .docx with German defaults and no run-level language', async () => {
    expect(await docxPart(lineOnlyAllGermanDocx, 'word/styles.xml'), 'the document default of a German document is not de-DE').toContain('<w:lang w:val="de-DE" w:eastAsia="en-US" w:bidi="ar-SA"/>');
    expect(await docxPart(lineOnlyAllGermanDocx, 'word/settings.xml'), 'the theme font language of a German document is not de-DE').toContain('<w:themeFontLang w:val="de-DE"/>');
    expect(await docxPart(lineOnlyAllGermanDocx, 'word/document.xml'), 'a single-language document carries run-level language tags').not.toContain('<w:lang');
  });

  test('A redaction mark removes the word it covers and keeps a word of the line above that its box only touches', () => {
    expect(lineOnlyRedacted.split('\n').slice(24, 26), 'a mark made from the box of "Company’s" must remove that word alone: "Hh" in the line above shares an edge with the mark and no area')
      .toEqual(['2 i Hh ak', 'Proposed Address of the Registered Office in Hong Kong']);
  });

  test('Lines and paragraphs of an upload carry their own ids in memory, apart from the ids the file gives them', async () => {
    expect(memoryIds.lines, 'a line of an hOCR upload does not carry the id its page gives it').toEqual(['line_u8KJ54kN_1', 'line_u8KJ54kN_2', 'line_u8KJ54kN_3']);
    expect(memoryIds.pars, 'a paragraph of an hOCR upload does not carry the id its page gives it').toEqual(['par_u8KJ54kN_1', 'par_u8KJ54kN_2', 'par_u8KJ54kN_3', 'par_u8KJ54kN_4']);
    expect(lineOrder(unedited).slice(0, 3), 'the export does not write the ids the uploaded file gave its lines').toEqual(['line_1_1', 'line_1_2', 'line_1_3']);
  });

  test('A layer keeps no uploaded markup for a page a reading in another format has replaced', async () => {
    expect(secondSourceAfterAbbyy, 'the session still carries the hOCR file\'s markup for a page an Abbyy reading replaced').toBe(null);
  });

  test('The edited export re-imports with the edit and the same paragraphs', async () => {
    expect(reimported.getPage(0).lines[1].words[0].text, 'the edit did not survive re-import').toBe('Lien');
    expect(reimported.getPage(0).lines[1].words[0].conf, 'the edited word lost its confidence on re-import').toBe(96);
    expect(reimported.getPage(0).lines[1].words[1].style.font, 'a font name holding an ampersand changed across an hOCR round trip').toBe('Q&A Sans');
    expect(reimported.getPage(0).lines[1].words[2].style.font, 'a font name holding an apostrophe and a semicolon changed across an hOCR round trip').toBe("O'Brien; Serif");
    expect(reimported.getPage(0).lines[1].words[3].text, 'a straight apostrophe before an accented letter was not curled on hOCR import').toBe('l’été');
    expect(reimported.getPage(0).lines[1].words[4].text, 'an opening single quote between two letters was not read as an apostrophe on hOCR import').toBe('d’une');
    expect(reimported.getPage(0).lines[1].words[5].text, 'straight double quotes around a word of accented letters were not curled on hOCR import').toBe('“été”');
    const pageAfter = reimported.getPage(0);
    expect(pageAfter.pars.map((par) => par.lines.map((line) => pageAfter.lines.indexOf(line))), 'paragraphs changed across an hOCR export and re-import').toEqual(parsBefore);
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});

describe('Check non-contiguous pageArr subsetting for .hocr export.', () => {
  test('Exporting pages [0, 2] should include pages 0 and 2 but not page 1', async () => {
    const doc = await scribe.openDocument([`${ASSETS_PATH}/trident_v_connecticut_general.abbyy.xml`]);

    const exportedHocr = await doc.exportData('hocr', { pageArr: [0, 2] });

    // "Comstock" only appears on page 0 — should be present
    expect(exportedHocr).toContain('Comstock');
    // "Security" only appears on page 2 — should be present
    expect(exportedHocr).toContain('Security');
    // "Munger" only appears on page 1 — should not be present
    expect(exportedHocr).not.toContain('Munger');
  });

  afterAll(async () => {
    await scribe.terminate();
  });
});
