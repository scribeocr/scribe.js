import {
  describe, test, expect, beforeAll, afterAll,
} from 'vitest';
import scribe from '../../scribe.js';
import { ASSETS_PATH } from './_paths.js';

scribe.opt.workerN = 1;

describe('Pages pasted into a document that started with no text and was emptied.', () => {
  /** @type {Record<string, string|number|boolean|null>} */
  const seen = {};

  beforeAll(async () => {
    const image = await scribe.openDocument({ imageFiles: [`${ASSETS_PATH}/simple.png`] });
    const imagePdf = /** @type {ArrayBuffer} */ (await image.exportData('pdf'));
    await image.close();
    const host = await scribe.openDocument({ pdfFiles: [imagePdf] });

    const article = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`]);
    const copied = article.copyPages([0]);
    await article.close();
    host.insertPages(copied, 1);
    seen.pastedWord = host.getPage(1)?.lines[0]?.words[0]?.text ?? null;
    seen.pastedDrawn = await host.renderPageImage(1, { dpi: 72 }).then((drawn) => drawn.ok, (err) => err.message);
    host.undo();
    host.redo();
    seen.redoneDrawn = await host.renderPageImage(1, { dpi: 72 }).then((drawn) => drawn.ok, (err) => err.message);

    host.deletePages([0, 1]);
    seen.emptied = host.pageCount;
    seen.emptyExport = await host.exportData('pdf').then(() => 'exported', (err) => err.message);
    host.undo();
    seen.undone = host.pageCount;
    host.redo();
    seen.redone = host.pageCount;

    const paper = await scribe.openDocument([`${ASSETS_PATH}/econometrica_example.pdf`]);
    host.insertPages(paper.copyPages([0]), 0);
    await paper.close();
    seen.refilledWord = host.getPage(0)?.lines[0]?.words[0]?.text ?? null;
    const exportedPdf = /** @type {ArrayBuffer} */ (await host.exportData('pdf'));
    const exported = await scribe.openDocument({ pdfFiles: [exportedPdf] });
    seen.exportedPages = exported.pageCount;
    seen.exportedWord = exported.getPage(0)?.lines[0]?.words[0]?.text ?? null;
    await exported.close();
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
});
