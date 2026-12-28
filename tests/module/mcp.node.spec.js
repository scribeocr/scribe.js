import {
  describe, test, expect, afterEach,
} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import scribe from '../../scribe.js';
import { toolHandlers, resetState } from '../../mcp/tools.js';
import {
  findXrefOffset, parseXref, getPageObjects,
} from '../../js/pdf/parsePdfUtils.js';
import { ObjectCache } from '../../js/pdf/objectCache.js';

scribe.opt.workerN = 1;

// MCP tools touch the filesystem (paths, output files), so the suite is
// inherently Node-only. Skip the whole file under browser projects.
const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;
const describeNode = isNode ? describe : describe.skip;

/** @param {Uint8Array} pdfBytes */
function countPdfPages(pdfBytes) {
  const xrefOffset = findXrefOffset(pdfBytes);
  const xrefEntries = parseXref(pdfBytes, xrefOffset);
  const objCache = new ObjectCache(pdfBytes, xrefEntries);
  return getPageObjects(objCache).length;
}

const __dirname = isNode ? path.dirname(fileURLToPath(import.meta.url)) : '';
const ASSETS = isNode ? path.resolve(__dirname, '..', 'test-assets') : '';
const TMP = isNode ? path.resolve(__dirname, '..', '..', 'tmp') : '';

describeNode('MCP tool: load_document', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should load complaint_1.pdf with companion data', async () => {
    const result = await toolHandlers.load_document({
      file: path.join(ASSETS, 'complaint_1.pdf'),
      dataFile: path.join(ASSETS, 'complaint_1.abbyy.xml'),
    });
    expect(result.pageCount).toBe(2);
    expect(result.hasOcrData).toBe(true);
  });
});

describeNode('MCP tool: extract_document_text', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should extract text with page:line prefixes', async () => {
    const result = await toolHandlers.extract_document_text({
      file: path.join(ASSETS, 'complaint_1.pdf'),
      dataFile: path.join(ASSETS, 'complaint_1.abbyy.xml'),
    });
    expect(typeof result.text).toBe('string');
    expect(result.text).toMatch(/^0:0\s/m);
    expect(result.startPage).toBe(0);
    expect(result.endPage).toBe(1);
    expect(result.pageCount).toBe(2);
    expect(result.hasMore).toBe(false);
  });

  test('Should write full text to outputPath', async () => {
    fs.mkdirSync(TMP, { recursive: true });
    const outputPath = path.join(TMP, 'mcp_extract_test.txt');
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

    const result = await toolHandlers.extract_document_text({
      file: path.join(ASSETS, 'complaint_1.pdf'),
      dataFile: path.join(ASSETS, 'complaint_1.abbyy.xml'),
      outputPath,
    });
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(result.charCount).toBe(4635);
    expect(result.pageCount).toBe(2);
    fs.unlinkSync(outputPath);
  });

  test('Should paginate with startPage and maxChars', async () => {
    const result = await toolHandlers.extract_document_text({
      file: path.join(ASSETS, 'complaint_1.pdf'),
      dataFile: path.join(ASSETS, 'complaint_1.abbyy.xml'),
      startPage: 0,
      maxChars: 500,
    });
    expect(result.startPage).toBe(0);
    expect(result.endPage).toBe(0);
    expect(result.hasMore).toBe(true);
  });
});

describeNode('MCP tool: create_highlighted_pdf', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should create a highlighted PDF with 3 lines highlighted', async () => {
    fs.mkdirSync(TMP, { recursive: true });
    const outputPath = path.join(TMP, 'mcp_highlight_test.pdf');
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

    const source = { file: path.join(ASSETS, 'complaint_1.pdf'), dataFile: path.join(ASSETS, 'complaint_1.abbyy.xml'), outputPath };
    await expect(toolHandlers.create_highlighted_pdf({ ...source, highlights: [{ page: 1, startLine: 0 }], pages: [] }), 'a call that selects no pages must fail')
      .rejects.toThrow('There are no pages to export');
    const result = await toolHandlers.create_highlighted_pdf({ ...source, highlights: [{ page: 0, startLine: 0, endLine: 2 }] });
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(result.highlightsApplied).toBe(1);
    expect(result.totalLinesHighlighted).toBe(3);
    expect(result.groups).toEqual([
      {
        page: 0,
        groupId: 'hl-0',
        bbox: {
          left: 299, top: 59.44, right: 2251, bottom: 467.88,
        },
      },
    ]);

    const saved = await scribe.openDocument([outputPath]);
    expect(saved.annotations.pages.map((rows) => rows.length), 'the PDF carries a highlight from the call that failed').toEqual([1, 0]);
    expect([0, 1].map((n) => saved.getPage(n, { layer: 'pdf' }).lines.reduce((sum, line) => sum + line.words.length, 0)),
      'the data file\'s text was added to a page that has its own').toEqual([397, 257]);
    await saved.close();
    fs.unlinkSync(outputPath);
  });
});

describeNode('MCP tool: subset_pdf', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should extract pages 0 and 2 from a 12-page PDF', async () => {
    fs.mkdirSync(TMP, { recursive: true });
    const outputPath = path.join(TMP, 'mcp_subset_test.pdf');
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

    const result = await toolHandlers.subset_pdf({
      file: path.join(ASSETS, 'CSF_Proposed_Budget_Book_June_2024_r8_30_all_orientations.pdf'),
      outputPath,
      pages: [0, 2],
    });
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(result.outputPages).toBe(2);
    expect(result.pagesIncluded).toEqual([0, 2]);
    expect(countPdfPages(new Uint8Array(fs.readFileSync(outputPath)))).toBe(2);
    fs.unlinkSync(outputPath);
  });
});

describeNode('MCP tool: merge_pdfs', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should merge complaint_1 (2 pages) and academic_article_1 (1 page) into 3 pages', async () => {
    fs.mkdirSync(TMP, { recursive: true });
    const outputPath = path.join(TMP, 'mcp_merge_test.pdf');
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

    await toolHandlers.merge_pdfs({
      files: [
        { file: path.join(ASSETS, 'complaint_1.pdf') },
        { file: path.join(ASSETS, 'academic_article_1.pdf') },
      ],
      outputPath,
    });
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(countPdfPages(new Uint8Array(fs.readFileSync(outputPath)))).toBe(3);
    fs.unlinkSync(outputPath);
  });
});

describeNode('MCP tool: define_tables + extract_tables', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should define 1 table with 2 rows and report creation metadata', async () => {
    await toolHandlers.load_document({
      file: path.join(ASSETS, 'border_patrol_tables.pdf'),
      dataFile: path.join(ASSETS, 'border_patrol_tables.abbyy.xml'),
    });

    const result = await toolHandlers.define_tables({
      page: 0,
      tables: [{
        rows: [
          ['Name', 'Value'],
          ['Alice', '100'],
        ],
      }],
    });
    expect(result.tablesCreated).toBe(1);
    expect(result.totalRows).toBe(2);
    expect(result.page).toBe(0);
  });
});

describeNode('MCP tool: convert_docx_to_json', () => {
  afterEach(async () => {
    await resetState();
    await scribe.terminate();
  });

  test('Should convert iris.docx to valid scribe.json', async () => {
    fs.mkdirSync(TMP, { recursive: true });
    const outputPath = path.join(TMP, 'mcp_docx_test.scribe.json');
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

    await toolHandlers.convert_docx_to_json({
      file: path.join(ASSETS, 'iris.docx'),
      outputPath,
    });
    expect(fs.existsSync(outputPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    expect(typeof parsed).toBe('object');
    expect(parsed).not.toBeNull();
    fs.unlinkSync(outputPath);
  });
});

describeNode('MCP tools: document details', () => {
  const root = path.join(TMP, 'mcp_details_root');
  const dataDir = path.join(TMP, 'mcp_details_app');
  const top = path.join(root, 'complaint_1.pdf');
  const sub = path.join(root, 'papers', 'academic_article_1.pdf');
  const dataDirBefore = process.env.VIEWER_21_DATA_DIR;
  const values = {
    title: 'Quantum de Sitter', authors: 'Giddings, Steven B.; org:U.S. Federal Trade Commission', date: '2007', type: 'Working paper', tags: ['physics'],
  };
  const record = {
    title: 'Quantum de Sitter',
    authors: [{ family: 'Giddings', given: 'Steven B.' }, { literal: 'U.S. Federal Trade Commission' }],
    date: '2007',
    type: 'Working paper',
    tags: ['physics'],
  };

  test('details are written under a named root, read back by file, listed with the documents, and refused where no root exists', async () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(sub), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.copyFileSync(path.join(ASSETS, 'complaint_1.pdf'), top);
    fs.copyFileSync(path.join(ASSETS, 'academic_article_1.pdf'), sub);
    process.env.VIEWER_21_DATA_DIR = dataDir;
    try {
      const refused = await toolHandlers.set_details({ file: sub, values });
      expect(refused.error, 'a write that names no root, in a tree the app never opened, is refused and points at init').toContain('init');
      expect(fs.readdirSync(root).sort(), 'the refused write creates nothing in the tree').toEqual(['complaint_1.pdf', 'papers']);

      const set = await toolHandlers.set_details({ file: sub, root, values });
      expect([set.root, set.key, set.details], 'a write with the root creates the store and keys the record by the path from the root')
        .toEqual([fs.realpathSync.native(root), 'papers/academic_article_1.pdf', record]);
      expect(fs.existsSync(path.join(root, '.scribe')), 'a root the app never set to Beside the documents gets nothing written into it').toBe(false);
      const ids = fs.readdirSync(path.join(dataDir, 'saved-work'));
      expect(ids.length, 'the store is the folder\'s saved-work directory under the app\'s data directory').toBe(1);
      expect(fs.readdirSync(path.join(dataDir, 'saved-work', ids[0])).sort(), 'with the folder\'s record beside the details').toEqual(['details.json', 'folder.json']);

      const got = await toolHandlers.get_details({ file: sub });
      expect([got.key, got.details], 'a read by file alone finds the root above it').toEqual(['papers/academic_article_1.pdf', record]);
      const none = await toolHandlers.get_details({ file: top });
      expect(none.details, 'a document without a record reads as an empty record').toEqual({});

      const fields = await toolHandlers.list_detail_fields({ directory: path.dirname(sub) });
      expect(fields.fields.map((f) => f.key), 'the starter fields are listed from a subfolder').toEqual(['title', 'authors', 'date', 'type', 'publication', 'tags']);

      const flat = await toolHandlers.list_documents({ directory: root });
      expect(flat.documents.map((d) => d.name), 'a flat listing keeps its one-directory reach').toEqual(['complaint_1.pdf']);
      expect(flat.detailsRoot, 'and names the root whose details apply').toBe(fs.realpathSync.native(root));
      const deep = await toolHandlers.list_documents({ directory: root, recursive: true });
      expect(deep.documents.map((d) => [d.name, d.details ?? null]), 'a recursive listing reaches the subfolder and carries each record')
        .toEqual([['complaint_1.pdf', null], ['academic_article_1.pdf', record]]);
      const papers = await toolHandlers.list_documents({ directory: root, recursive: true, where: ['type=Working paper', 'date>=2007'] });
      expect(papers.documents.map((d) => d.name), 'a where clause keeps the documents whose record matches').toEqual(['academic_article_1.pdf']);
      const later = await toolHandlers.list_documents({ directory: root, recursive: true, where: ['date>=2008'] });
      expect(later.count, 'a date compares at the precision given').toBe(0);

      const cleared = await toolHandlers.set_details({ file: sub, values: { tags: null, publication: 'arXiv' } });
      expect(cleared.details, 'a null clears a field and the rest of the record stands').toEqual({
        title: record.title, authors: record.authors, date: record.date, type: record.type, publication: 'arXiv',
      });
      const bad = await toolHandlers.set_details({ file: sub, values: { pages: 12 } });
      expect(bad.error, 'a key that is not a field is refused, naming the fields').toBe('"pages" is not a field of this document library. Its fields: title, authors, date, type, publication, tags.');
    } finally {
      if (dataDirBefore === undefined) delete process.env.VIEWER_21_DATA_DIR;
      else process.env.VIEWER_21_DATA_DIR = dataDirBefore;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
