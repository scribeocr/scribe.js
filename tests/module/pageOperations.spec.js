import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { ASSETS_PATH } from './_paths.js';

scribe.opt.workerN = 1;

describe('Pages pasted into a document that started with no text and was emptied.', () => {
  /** @type {Record<string, string|number|boolean|null>} */
  const seen = {};
  /** @type {Record<string, Array<[?number, ?number]>>} Pairs of `pageMetrics` angle and active-page angle for each page after each operation. */
  const angles = {};
  const anglePairs = (/** @type {import('../../js/containers/scribeDoc.js').ScribeDoc} */ doc) => doc.pageMetrics.map((pm, n) => [pm.angle, doc.getPage(n)?.angle ?? null]);

  beforeAll(async () => {
    const image = await scribe.openDocument({ imageFiles: [`${ASSETS_PATH}/simple.png`] });
    const imagePdf = /** @type {ArrayBuffer} */ (await image.exportData('pdf'));
    await image.close();
    const host = await scribe.openDocument({ pdfFiles: [imagePdf] });

    const article = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`]);
    const copied = article.copyPages([0]);
    await article.close();
    host.insertPages(copied, 1);
    angles.afterPaste = anglePairs(host);
    seen.pastedWord = host.getPage(1)?.lines[0]?.words[0]?.text ?? null;
    seen.pastedDrawn = await host.renderPageImage(1, { dpi: 72 }).then((drawn) => drawn.ok, (err) => err.message);
    host.undo();
    host.redo();
    angles.afterUndoRedo = anglePairs(host);
    seen.redoneDrawn = await host.renderPageImage(1, { dpi: 72 }).then((drawn) => drawn.ok, (err) => err.message);

    host.deletePages([0, 1]);
    angles.afterDeleteAll = anglePairs(host);
    seen.emptied = host.pageCount;
    seen.emptyExport = await host.exportData('pdf').then(() => 'exported', (err) => err.message);
    host.undo();
    angles.afterUndoDelete = anglePairs(host);
    seen.undone = host.pageCount;
    host.redo();
    seen.redone = host.pageCount;

    const paper = await scribe.openDocument([`${ASSETS_PATH}/econometrica_example.pdf`]);
    host.insertPages(paper.copyPages([0]), 0);
    await paper.close();
    angles.afterRefill = anglePairs(host);
    seen.refilledWord = host.getPage(0)?.lines[0]?.words[0]?.text ?? null;
    const exportedPdf = /** @type {ArrayBuffer} */ (await host.exportData('pdf'));
    const exported = await scribe.openDocument({ pdfFiles: [exportedPdf] });
    seen.exportedPages = exported.pageCount;
    seen.exportedWord = exported.getPage(0)?.lines[0]?.words[0]?.text ?? null;
    await exported.close();

    const skewed = await scribe.openDocument([`${ASSETS_PATH}/scribe_test_pdf1.pdf`, `${ASSETS_PATH}/scribe_test_pdf1.abbyy.xml`]);
    host.insertPages(skewed.copyPages([0, 1]), 0);
    await skewed.close();
    angles.afterSkewedPaste = anglePairs(host);
    host.deletePages([0]);
    host.undo();
    angles.afterUndoFirstDelete = anglePairs(host);
    host.movePages([0], 2);
    angles.afterMove = anglePairs(host);
    host.undo();
    angles.afterUndoMove = anglePairs(host);
    await host.close();
  });

  afterAll(async () => {
    await scribe.terminate();
  });

  test('A page pasted into a document with no text layer keeps its text', () => {
    expect(seen.pastedWord, 'the pasted page has no text in a document that had no text layer of its own').toBe('WHISTLEBLOWERS');
  });

  test('A page copied from a document that is closed before the paste is still drawn', () => {
    expect(seen.pastedDrawn, 'the pasted page cannot be drawn once the document it was copied from is closed').toBe(true);
    expect(seen.redoneDrawn, 'the pasted page cannot be drawn after its paste is undone and redone').toBe(true);
  });

  test('Every page can be deleted, and undo and redo move between the pages and none', () => {
    expect([seen.emptied, seen.undone, seen.redone], 'page counts after deleting every page, undoing, and redoing').toEqual([0, 2, 0]);
  });

  test('A PDF export of a document with no pages is refused in plain words', () => {
    expect(seen.emptyExport, 'the export of an empty document failed with an internal error or wrote a file').toBe('There are no pages to export, so no PDF was written.');
  });

  test('An emptied document takes pasted pages and exports them', () => {
    expect(seen.refilledWord, 'the page pasted into the emptied document has no text').toBe('Econometrica,');
    expect([seen.exportedPages, seen.exportedWord], 'the PDF exported from the refilled document does not hold the one pasted page').toEqual([1, 'Econometrica,']);
  });

  test('Every page\'s angle is its active page\'s after a paste, a deletion of every page, and their undo', () => {
    expect(angles.afterPaste, 'after the paste a page\'s angle differs from its active page\'s').toEqual([[0, 0], [0, 0]]);
    expect(angles.afterUndoRedo, 'after undoing and redoing the paste a page\'s angle differs from its active page\'s').toEqual([[0, 0], [0, 0]]);
    expect(angles.afterDeleteAll, 'deleting every page left a page behind').toEqual([]);
    expect(angles.afterUndoDelete, 'after undoing the deletion a page\'s angle differs from its active page\'s').toEqual([[0, 0], [0, 0]]);
    expect(angles.afterRefill, 'after the paste into the emptied document a page\'s angle differs from its active page\'s').toEqual([[0, 0]]);
  });

  test('Pages keep their own angles through a paste, the undo of a deletion at the first index, a move and its undo', () => {
    const first = 0.006551833006054945;
    const second = -0.09186075575690829;
    expect(angles.afterSkewedPaste, 'pasted pages did not bring their own angles').toEqual([[first, first], [second, second], [0, 0]]);
    expect(angles.afterUndoFirstDelete, 'undoing the deletion of the first page did not bring back its own angle').toEqual([[first, first], [second, second], [0, 0]]);
    expect(angles.afterMove, 'a moved page did not keep its angle').toEqual([[second, second], [0, 0], [first, first]]);
    expect(angles.afterUndoMove, 'undoing a move did not put each angle back with its page').toEqual([[first, first], [second, second], [0, 0]]);
  });
});
