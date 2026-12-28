/**
 * MCP tool handlers for scribe.js document tools.
 * This module contains all tool logic but no JSON-RPC / stdio server code.
 */

import { fileURLToPath, pathToFileURL } from 'url';
import {
  dirname, resolve, join, extname, relative, isAbsolute, sep,
} from 'path';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const scribeModule = await import(pathToFileURL(resolve(__dirname, '..', 'scribe.js')).href);
const scribe = scribeModule.default;

const { writeText } = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'export', 'writeText.js')).href);

const { buildStructuredPageText } = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'utils', 'structuredText.js')).href);

const { subsetPdf } = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'export', 'pdf', 'subsetPdf.js')).href);
const { mergePdfs } = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'export', 'pdf', 'mergePdfs.js')).href);

const {
  canonicalKey, matchesWhere, parseWhere, valueFromText,
} = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'docDetails.js')).href);
const { findRoot, initDetails, openDetails } = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'docDetailsNode.js')).href);
const { IMAGE_EXTENSIONS } = await import(pathToFileURL(resolve(__dirname, '..', 'js', 'import', 'import.js')).href);

const SUPPORTED_EXTENSIONS = ['.pdf', ...IMAGE_EXTENSIONS.map((/** @type {string} */ ext) => `.${ext}`)];
const DATA_EXTENSIONS = ['.scribe.json', '.json', '.json.gz', '.hocr', '.xml', '.stext', '.txt', '.docx', '.md'];

// The MCP session operates on one current document at a time. Operations are serialized so that one
// tool call cannot swap the current document out from under another.
let operationQueue = Promise.resolve();
function enqueue(fn) {
  operationQueue = operationQueue.then(fn, fn);
  return operationQueue;
}

let initialized = false;
async function ensureInit() {
  if (!initialized) {
    await scribe.init({ font: true });
    initialized = true;
  }
}

// Track the loaded document (and its source files) to avoid redundant re-imports. Switching to a
// different document terminates the previous one so only one document's resources are held at a time.
/** @type {?import('../js/containers/scribeDoc.js').ScribeDoc} */
let currentDoc = null;
let currentFile = null;
let currentDataFile = null;
/** @type {WeakSet<import('../js/containers/scribeDoc.js').ScribeDoc>} */
const recognizedDocs = new WeakSet();
async function ensureFileLoaded(filePath, dataFilePath) {
  // If no data file was explicitly provided and the same file is already loaded,
  // reuse the current data file to avoid re-importing without companion OCR data.
  if (dataFilePath === undefined && currentFile === filePath) {
    dataFilePath = currentDataFile;
  }
  if (!currentDoc || currentFile !== filePath || currentDataFile !== (dataFilePath || null)) {
    if (currentDoc) await currentDoc.close();
    const filesToImport = [filePath];
    if (dataFilePath) filesToImport.push(dataFilePath);
    currentDoc = await scribe.openDocument(filesToImport);
    currentFile = filePath;
    currentDataFile = dataFilePath || null;
  }
  return currentDoc;
}

// --- Tool implementations ---

async function loadDocument({ file, dataFile }) {
  const filePath = resolve(file);
  if (!fs.existsSync(filePath)) {
    return { error: `File not found: ${filePath}` };
  }
  let dataFilePath;
  if (dataFile) {
    dataFilePath = resolve(dataFile);
    if (!fs.existsSync(dataFilePath)) {
      return { error: `Data file not found: ${dataFilePath}` };
    }
  }
  const doc = await ensureFileLoaded(filePath, dataFilePath);
  const pageCount = doc.inputData.pageCount;
  let hasOcrData = false;
  for (let n = 0; n < pageCount && !hasOcrData; n++) hasOcrData = doc.pageStore.readOnlyPage(n)?.lines?.length > 0;
  return {
    file: filePath, dataFile: dataFilePath || null, pageCount, loaded: true, hasOcrData,
  };
}

/**
 * Check if a filename ends with one of the known data extensions.
 * Handles compound extensions like `.scribe.json` and `.json.gz`.
 */
function hasDataExtension(fileName) {
  const lower = fileName.toLowerCase();
  return DATA_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Canonical `details.json` key for `filePath` under `root`, or null if outside `root`.
 * @param {string} root - Real path of the document library root.
 * @param {string} filePath - Real path of the file.
 * @returns {?string}
 */
function keyUnder(root, filePath) {
  const rel = relative(root, filePath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return canonicalKey(rel.split(sep).join('/'));
}

/**
 * Load the document details for the root containing `startPath`, or null if none exist.
 * @param {string} startPath
 */
async function detailsAt(startPath) {
  const location = await findRoot(startPath);
  if (!location) return null;
  const details = openDetails(location);
  await details.load();
  return { location, details };
}

async function listDocuments({
  directory, dataDir, recursive, where,
}) {
  const dir = resolve(directory);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { error: `Cannot read directory: ${dir}` };
  }
  let kept;
  try {
    kept = await detailsAt(dir);
  } catch (e) {
    return { error: e.message };
  }
  let clauses = [];
  if (where && where.length) {
    if (!kept) return { error: `No document details are kept for ${dir}, so there is nothing to match "where" against. Run \`scribe details init <root>\` on its document library root, or set_details with a root, first.` };
    try {
      clauses = where.map(parseWhere);
    } catch (e) {
      return { error: e.message };
    }
  }
  const fieldsByKey = kept ? kept.details.fieldsByKey : new Map();
  const realDir = fs.realpathSync.native(dir);

  const docs = [];
  /**
   * @param {string} d - A directory as the caller named it.
   * @param {string} realD - The same directory's real path.
   * @param {fs.Dirent[]} dirEntries
   */
  const walk = (d, realD, dirEntries) => {
    // Collect all filenames in the directory for companion lookup.
    const fileNames = [];
    for (const entry of dirEntries) {
      if (entry.isFile()) fileNames.push(entry.name);
    }

    // Also collect filenames from the optional dataDir subdirectory.
    let dataDirFiles = [];
    if (dataDir) {
      const dataDirPath = join(d, dataDir);
      try {
        const dataDirEntries = fs.readdirSync(dataDirPath, { withFileTypes: true });
        dataDirFiles = dataDirEntries.filter((e) => e.isFile()).map((e) => e.name);
      } catch (e) { /* empty */ }
    }

    for (const entry of dirEntries) {
      if (entry.isDirectory()) {
        if (!recursive || entry.name.startsWith('.') || entry.name === dataDir) continue;
        try {
          walk(join(d, entry.name), join(realD, entry.name), fs.readdirSync(join(d, entry.name), { withFileTypes: true }));
        } catch (e) { /* empty */ }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!SUPPORTED_EXTENSIONS.includes(ext)) continue;
      const fullPath = join(d, entry.name);
      const key = kept ? keyUnder(kept.location.root, join(realD, entry.name)) : null;
      const record = key ? kept.details.record(key) : null;
      if (clauses.length && !matchesWhere(record ?? {}, fieldsByKey, clauses)) continue;
      const stats = fs.statSync(fullPath);
      const stem = entry.name.replace(/\.[^.]+$/, '').toLowerCase();

      // Find companion data files: files that start with the same stem and have a data extension.
      const companions = [];
      for (const fn of fileNames) {
        if (fn === entry.name) continue;
        if (fn.toLowerCase().startsWith(stem) && hasDataExtension(fn)) {
          companions.push({ path: join(d, fn), name: fn });
        }
      }
      if (dataDir) {
        for (const fn of dataDirFiles) {
          if (fn.toLowerCase().startsWith(stem) && hasDataExtension(fn)) {
            companions.push({ path: join(d, dataDir, fn), name: `${dataDir}/${fn}` });
          }
        }
      }

      const docEntry = {
        path: fullPath,
        name: entry.name,
        sizeKb: Math.round(stats.size / 1024),
        extension: ext,
      };
      if (companions.length > 0) docEntry.companionDataFiles = companions;
      if (record) docEntry.details = record;
      docs.push(docEntry);
    }
  };
  walk(dir, realDir, entries);
  const out = { documents: docs, count: docs.length };
  if (kept) out.detailsRoot = kept.location.root;
  return out;
}

async function getDetails({ file, root }) {
  const filePath = resolve(file);
  let kept;
  try {
    kept = await detailsAt(root ? resolve(root) : filePath);
  } catch (e) {
    return { error: e.message };
  }
  if (!kept) return { root: null, key: null, details: {}, note: `No document details are kept for ${dirname(filePath)}. set_details with the document library root creates them.` };
  let real = filePath;
  try {
    real = fs.realpathSync.native(filePath);
  } catch (e) { /* A file that is gone may still have a record, under the path as given. */ }
  const key = keyUnder(kept.location.root, real);
  if (!key) return { error: `${filePath} is not inside ${kept.location.root}.` };
  return { root: kept.location.root, key, details: kept.details.record(key) ?? {} };
}

async function setDetails({ file, root, values }) {
  const filePath = resolve(file);
  if (!fs.existsSync(filePath)) return { error: `File not found: ${filePath}` };
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { error: '"values" must be an object of field keys to values.' };
  let kept;
  try {
    kept = await detailsAt(root ? resolve(root) : filePath);
    if (!kept && root) {
      const location = await initDetails(resolve(root));
      const details = openDetails(location);
      await details.load();
      kept = { location, details };
    }
  } catch (e) {
    return { error: e.message };
  }
  if (!kept) return { error: `${dirname(filePath)} is inside no document library that keeps details. Pass the document library root as "root" to create one there, or run \`scribe details init <root>\`.` };
  const key = keyUnder(kept.location.root, fs.realpathSync.native(filePath));
  if (!key) return { error: `${filePath} is not inside ${kept.location.root}.` };
  const { details } = kept;
  try {
    for (const [fieldKey, raw] of Object.entries(values)) {
      const field = details.fieldsByKey.get(fieldKey);
      if (!field) throw new Error(`"${fieldKey}" is not a field of this document library. Its fields: ${details.fields.map((f) => f.key).join(', ')}.`);
      details.set(key, fieldKey, typeof raw === 'string' ? valueFromText(field, raw) : raw);
    }
    await details.save();
  } catch (e) {
    return { error: e.message };
  }
  return { root: kept.location.root, key, details: details.record(key) ?? {} };
}

async function listDetailFields({ directory }) {
  const dir = resolve(directory);
  let kept;
  try {
    kept = await detailsAt(dir);
  } catch (e) {
    return { error: e.message };
  }
  if (!kept) return { root: null, fields: [], note: `No document details are kept for ${dir}.` };
  return { root: kept.location.root, fields: kept.details.fields };
}

async function extractDocumentText({
  file, startPage, maxChars, preserveSpacing, dataFile,
  parAnnots, footnoteAnnots, outputPath,
}) {
  let filePath;
  let dataFilePath;
  if (file) {
    filePath = resolve(file);
    if (!fs.existsSync(filePath)) {
      return { error: `File not found: ${filePath}` };
    }
    if (dataFile) {
      dataFilePath = resolve(dataFile);
      if (!fs.existsSync(dataFilePath)) {
        return { error: `Data file not found: ${dataFilePath}` };
      }
    }
  } else if (currentFile) {
    filePath = currentFile;
    dataFilePath = currentDataFile;
  } else {
    return { error: 'No file specified and no document is currently loaded. Use load_document first or provide a file path.' };
  }

  const doc = await ensureFileLoaded(filePath, dataFilePath);
  const pageCount = doc.inputData.pageCount;
  if (outputPath) {
    const outPath = resolve(outputPath);
    let text = '';
    if (parAnnots || footnoteAnnots) {
      for (let p = 0; p < pageCount; p++) {
        text += buildStructuredPageText(doc, p, { parAnnots, footnoteAnnots });
      }
    } else {
      text = writeText({
        ocrCurrent: doc.pageStore.pageList(),
        pageArr: null,
        lineNumbers: true,
        preserveSpacing: preserveSpacing || false,
        pageMetrics: doc.pageMetrics,
      });
    }
    fs.writeFileSync(outPath, text);
    return {
      outputPath: outPath, pageCount, charCount: text.length, file: filePath,
    };
  }

  const start = startPage ?? 0;
  const limit = maxChars ?? 20000;

  let text = '';
  let endPage = start;

  if (parAnnots || footnoteAnnots) {
    for (let p = start; p < pageCount; p++) {
      const pageText = buildStructuredPageText(doc, p, { parAnnots, footnoteAnnots });
      if (text.length > 0 && text.length + pageText.length > limit) break;
      text += pageText;
      endPage = p;
    }
  } else {
    for (let p = start; p < pageCount; p++) {
      const ocrCurrent = [];
      ocrCurrent[p] = doc.pageStore.readOnlyPage(p);
      const pageText = writeText({
        ocrCurrent,
        pageArr: [p],
        lineNumbers: true,
        preserveSpacing: preserveSpacing || false,
        pageMetrics: doc.pageMetrics,
      });
      if (text.length > 0 && text.length + pageText.length > limit) break;
      text += pageText;
      endPage = p;
    }
  }

  return {
    pageCount,
    startPage: start,
    endPage,
    hasMore: endPage < pageCount - 1,
    text,
  };
}

async function batchExtractText({
  directory, outputDir, dataDir, files, preserveSpacing, parAnnots, footnoteAnnots,
}) {
  const dir = resolve(directory);
  const outDir = resolve(outputDir);

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return { error: `Cannot read directory: ${dir}` };
  }

  fs.mkdirSync(outDir, { recursive: true });

  const fileNames = [];
  for (const entry of entries) {
    if (entry.isFile()) fileNames.push(entry.name);
  }

  let dataDirFiles = [];
  if (dataDir) {
    try {
      const dataDirEntries = fs.readdirSync(join(dir, dataDir), { withFileTypes: true });
      dataDirFiles = dataDirEntries.filter((e) => e.isFile()).map((e) => e.name);
    } catch (e) { /* empty */ }
  }

  let docEntries = entries.filter((e) => e.isFile() && SUPPORTED_EXTENSIONS.includes(extname(e.name).toLowerCase()));
  if (files) {
    const fileSet = new Set(files);
    docEntries = docEntries.filter((e) => fileSet.has(e.name));
  }

  const results = [];
  let successCount = 0;
  let errorCount = 0;

  for (const entry of docEntries) {
    const docPath = join(dir, entry.name);
    const stem = entry.name.replace(/\.[^.]+$/, '');
    const stemLower = stem.toLowerCase();

    const allCompanions = [];
    for (const fn of fileNames) {
      if (fn === entry.name) continue;
      if (fn.toLowerCase().startsWith(stemLower) && hasDataExtension(fn)) {
        allCompanions.push(join(dir, fn));
      }
    }
    if (dataDir) {
      for (const fn of dataDirFiles) {
        if (fn.toLowerCase().startsWith(stemLower) && hasDataExtension(fn)) {
          allCompanions.push(join(dir, dataDir, fn));
        }
      }
    }
    const companionPath = allCompanions.find((p) => p.endsWith('.scribe.json')) || allCompanions[0] || null;

    try {
      const doc = await ensureFileLoaded(docPath, companionPath);
      const pageCount = doc.inputData.pageCount;

      let text = '';
      if (parAnnots || footnoteAnnots) {
        for (let p = 0; p < pageCount; p++) {
          text += buildStructuredPageText(doc, p, { parAnnots, footnoteAnnots });
        }
      } else {
        text = writeText({
          ocrCurrent: doc.pageStore.pageList(),
          pageArr: null,
          lineNumbers: true,
          preserveSpacing: preserveSpacing || false,
          pageMetrics: doc.pageMetrics,
        });
      }

      const outPath = join(outDir, `${stem}.mtxt`);
      fs.writeFileSync(outPath, text);
      results.push({
        file: docPath, outputPath: outPath, pageCount, charCount: text.length,
      });
      successCount++;
    } catch (e) {
      results.push({ file: docPath, error: e.message });
      errorCount++;
    }
  }

  return {
    outputDir: outDir, results, totalDocuments: results.length, successCount, errorCount,
  };
}

async function recognizeDocument({ file, langs, dataFile }) {
  let filePath;
  let dataFilePath;
  if (file) {
    filePath = resolve(file);
    if (!fs.existsSync(filePath)) {
      return { error: `File not found: ${filePath}` };
    }
    if (dataFile) {
      dataFilePath = resolve(dataFile);
      if (!fs.existsSync(dataFilePath)) {
        return { error: `Data file not found: ${dataFilePath}` };
      }
    }
  } else if (currentFile) {
    filePath = currentFile;
    dataFilePath = currentDataFile;
  } else {
    return { error: 'No file specified and no document is currently loaded. Use load_document first or provide a file path.' };
  }

  const doc = await ensureFileLoaded(filePath, dataFilePath);
  await doc.recognize({ langs: langs || ['eng'], ocrPages: 'autoShallow' });
  recognizedDocs.add(doc);
  return { file: filePath, pageCount: doc.inputData.pageCount, recognized: true };
}

async function createHighlightedPdf({
  file, outputPath, highlights, pages, dataFile,
}) {
  const filePath = resolve(file);
  if (!fs.existsSync(filePath)) {
    return { error: `File not found: ${filePath}` };
  }
  let dataFilePath;
  if (dataFile) {
    dataFilePath = resolve(dataFile);
    if (!fs.existsSync(dataFilePath)) {
      return { error: `Data file not found: ${dataFilePath}` };
    }
  }

  const outPath = resolve(outputPath);
  const doc = await ensureFileLoaded(filePath, dataFilePath);

  try {
    const result = doc.addHighlights(highlights);
    await doc.download('pdf', outPath, { pageArr: pages || null, annotationsOnly: !recognizedDocs.has(doc) });
    return { outputPath: outPath, ...result };
  } finally {
    doc.clearHighlights();
  }
}

async function renderPage({
  file, page, dpi, dataFile,
}) {
  const filePath = resolve(file);
  if (!fs.existsSync(filePath)) {
    return { error: `File not found: ${filePath}` };
  }
  let dataFilePath;
  if (dataFile) {
    dataFilePath = resolve(dataFile);
    if (!fs.existsSync(dataFilePath)) {
      return { error: `Data file not found: ${dataFilePath}` };
    }
  }

  const doc = await ensureFileLoaded(filePath, dataFilePath);

  const pageCount = doc.inputData.pageCount;
  const pageNum = page ?? 0;
  if (pageNum < 0 || pageNum >= pageCount) {
    return { error: `Page ${pageNum} out of range (0-${pageCount - 1})` };
  }

  const images = doc.images;
  if (!images.pdfDims300 || !images.pdfDims300[pageNum]) {
    return { error: 'Document does not have PDF image data available for rendering.' };
  }

  const pdfScheduler = await images.getPdfScheduler();
  const requestedDpi = dpi || 150;
  const { bytes } = await pdfScheduler.renderPdfPage({
    pageIndex: pageNum,
    dpi: requestedDpi,
  }, true);

  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

  return {
    base64, page: pageNum, pageCount, dpi: requestedDpi,
  };
}

async function subsetPdfHandler({ file, outputPath, pages }) {
  const filePath = resolve(file);
  if (!fs.existsSync(filePath)) {
    return { error: `File not found: ${filePath}` };
  }
  const ext = extname(filePath).toLowerCase();
  if (ext !== '.pdf') {
    return { error: `File is not a PDF: ${filePath}` };
  }

  const outPath = resolve(outputPath);
  await ensureInit();

  const pdfBytes = new Uint8Array(fs.readFileSync(filePath));

  let outputData;
  try {
    outputData = await subsetPdf(pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength), pages);
  } catch (err) {
    if (err instanceof RangeError) return { error: err.message };
    throw err;
  }

  fs.writeFileSync(outPath, Buffer.from(outputData));

  return {
    outputPath: outPath,
    outputPages: pages.length,
    pagesIncluded: pages,
  };
}

async function mergePdfsHandler({ files, outputPath }) {
  if (!files || files.length === 0) {
    return { error: 'At least one file is required.' };
  }

  for (const entry of files) {
    const p = resolve(entry.file);
    if (!fs.existsSync(p)) return { error: `File not found: ${p}` };
    if (extname(p).toLowerCase() !== '.pdf') return { error: `Not a PDF: ${p}` };
  }

  const outPath = resolve(outputPath);
  await ensureInit();

  /** @type {Array<Uint8Array>} */
  const inputs = [];
  for (const entry of files) {
    const p = resolve(entry.file);
    let bytes = new Uint8Array(fs.readFileSync(p));
    if (entry.pages && entry.pages.length > 0) {
      let subsetBuf;
      try {
        subsetBuf = await subsetPdf(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), entry.pages);
      } catch (err) {
        if (err instanceof RangeError) return { error: `${err.message} in ${entry.file}` };
        throw err;
      }
      bytes = new Uint8Array(subsetBuf);
    }
    inputs.push(bytes);
  }

  const outputData = await mergePdfs(inputs);
  fs.writeFileSync(outPath, new Uint8Array(outputData));

  return {
    outputPath: outPath,
    filesMerged: files.length,
  };
}

async function defineTablesHandler({
  file, page, tables, dataFile,
}) {
  if (file) {
    const filePath = resolve(file);
    if (!fs.existsSync(filePath)) return { error: `File not found: ${filePath}` };
    let dataFilePath;
    if (dataFile) {
      dataFilePath = resolve(dataFile);
      if (!fs.existsSync(dataFilePath)) return { error: `Data file not found: ${dataFilePath}` };
    }
    await ensureFileLoaded(filePath, dataFilePath);
  } else if (!currentDoc) {
    return { error: 'No file specified and no document is currently loaded.' };
  }

  const doc = currentDoc;
  const tablesPage = scribe.createTablesFromText(page, tables, doc.pageStore.readOnlyPage(page));
  doc.layoutDataTables.pages[page] = tablesPage;
  return { page, tablesCreated: tables.length, totalRows: tables.reduce((sum, t) => sum + (t.rows?.length || 0), 0) };
}

async function extractTablesHandler({
  file, page, outputPath, dataFile,
}) {
  if (file) {
    const filePath = resolve(file);
    if (!fs.existsSync(filePath)) return { error: `File not found: ${filePath}` };
    let dataFilePath;
    if (dataFile) {
      dataFilePath = resolve(dataFile);
      if (!fs.existsSync(dataFilePath)) return { error: `Data file not found: ${dataFilePath}` };
    }
    await ensureFileLoaded(filePath, dataFilePath);
  } else if (!currentDoc) {
    return { error: 'No file specified and no document is currently loaded.' };
  }

  const doc = currentDoc;
  const pageCount = doc.inputData.pageCount;
  const result = {};

  if (page != null) {
    result.tables = scribe.extractTextFromTables(doc.pageStore.readOnlyPage(page), doc.layoutDataTables.pages[page]);
    result.page = page;
  } else {
    // Return tables for all pages
    result.pages = {};
    for (let p = 0; p < pageCount; p++) {
      const tables = scribe.extractTextFromTables(doc.pageStore.readOnlyPage(p), doc.layoutDataTables.pages[p]);
      if (tables.length > 0) result.pages[p] = tables;
    }
  }

  if (outputPath) {
    const outPath = resolve(outputPath);
    await doc.download('xlsx', outPath);
    result.outputPath = outPath;
  }

  return result;
}

async function convertDocxToJson({ file, outputPath, lineSplitMode }) {
  const filePath = resolve(file);
  if (!fs.existsSync(filePath)) {
    return { error: `File not found: ${filePath}` };
  }
  if (extname(filePath).toLowerCase() !== '.docx') {
    return { error: `File is not a .docx file: ${filePath}` };
  }

  const outPath = outputPath
    ? resolve(outputPath)
    : filePath.replace(/\.docx$/i, '.json');

  // Open a fresh doc so the lineSplitMode override applies during import.
  if (currentDoc) await currentDoc.close();
  currentDoc = await scribe.openDocument([filePath], lineSplitMode ? { docxLineSplitMode: lineSplitMode } : undefined);
  currentFile = filePath;
  currentDataFile = null;
  const doc = currentDoc;

  const scribeJson = await doc.exportData('scribe', { compressScribe: false });
  fs.writeFileSync(outPath, scribeJson);

  return {
    outputPath: outPath,
    pageCount: doc.inputData.pageCount,
    lineSplitMode: lineSplitMode || scribe.ScribeDoc.defaults.docxLineSplitMode,
  };
}

// async function createXlsxHandler({ outputPath, rows }) {
//   const outPath = resolve(outputPath);
//
//   const { writeXlsxFromStrings } = await import(resolve(__dirname, '..', 'js', 'export', 'writeTabular.js'));
//   const xlsxData = await writeXlsxFromStrings(rows);
//
//   fs.writeFileSync(outPath, xlsxData);
//
//   return {
//     outputPath: outPath,
//     rows: rows.length,
//     columns: Math.max(...rows.map((r) => r.length)),
//   };
// }

// --- MCP Protocol (JSON-RPC over stdio) ---

const TOOLS = [
  {
    name: 'list_documents',
    description: 'List PDF and image documents in a directory. Discovers companion data files (OCR exports, .scribe.json) that can be loaded alongside documents. '
      + 'Where the document library keeps details (title, authors, date, type, publication, tags), each document carries its "details" and the result names the "detailsRoot".',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'Directory path to search for documents.',
        },
        dataDir: {
          type: 'string',
          description: 'Optional subdirectory name to also search for companion data files (e.g., "_data"). By default, only the same directory as the documents is searched.',
        },
        recursive: {
          type: 'boolean',
          description: 'Also list the documents of every subfolder, skipping hidden folders. Default: false.',
        },
        where: {
          type: 'array',
          items: { type: 'string' },
          description: 'Conditions on the details, every one of which a listed document must meet: "type=Working paper", "date>=2015", "authors~=marolf", "tags!=draft", or "title=" for an unset field. '
            + 'Operators: = != >= <= > < and ~= (contains). A date compares at the precision given, so "date>=2015" holds for "2015-03".',
        },
      },
      required: ['directory'],
    },
  },
  {
    name: 'get_details',
    description: 'Read the details recorded for one document: title, authors, date, type, publication, tags, and any field its document library added. '
      + 'The document library root is found by walking up from the file; a file in no such root reads as an empty record.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file.',
        },
        root: {
          type: 'string',
          description: 'The document library root. Optional; found by walking up from the file when omitted.',
        },
      },
      required: ['file'],
    },
  },
  {
    name: 'set_details',
    description: 'Record details for one document in its document library\'s details file, never in the PDF. '
      + '"values" maps field keys to values: text for title and publication; a date as YYYY, YYYY-MM or YYYY-MM-DD; a type from the field\'s choices or a new one; a list of strings for tags; '
      + 'for authors a list of {family, given} or {literal} objects, or one string with "; " between names, where "Family, Given" is a person and "org:Name" an organization. null clears a field. '
      + 'Without "root" the document library root is found by walking up from the file, and a file in no such root is refused; pass "root" to create the details there.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file.',
        },
        root: {
          type: 'string',
          description: 'The document library root. A folder that keeps no details yet starts keeping them where the desktop app would.',
        },
        values: {
          type: 'object',
          additionalProperties: true,
          description: 'Field keys to values. list_detail_fields gives the keys.',
        },
      },
      required: ['file', 'values'],
    },
  },
  {
    name: 'list_detail_fields',
    description: 'List the fields a document library records for its documents, each with its key, label, kind (text, number, date, choice, choices, names, link or bool) and choices.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'The document library root, or any folder or file inside it.',
        },
      },
      required: ['directory'],
    },
  },
  {
    name: 'load_document',
    description: 'Load a document into memory for subsequent operations. Returns page count, file info, and whether OCR data is available. '
      + 'Optionally provide a companion data file to use existing OCR data instead of re-running recognition.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data to use instead of extracting from the PDF.',
        },
      },
      required: ['file'],
    },
  },
  {
    name: 'extract_document_text',
    description: 'Extract text from a PDF or image document. Returns text with page:line number prefixes (e.g. "0:5  some text") so lines can be referenced for highlighting. '
      + 'Handles text-native and image-based PDFs (via OCR). '
      + 'For large documents, provide "outputPath" to write ALL text to a file and get metadata back — then read the file directly. '
      + 'Without outputPath, returns text in optimally-sized chunks — leave startPage and maxChars at defaults unless you need a specific page range. '
      + 'Check "hasMore" in the response; if true, set startPage to endPage + 1 to continue. '
      + 'A companion data file can be provided to use existing OCR data instead of re-running recognition. '
      + 'Use parAnnots and/or footnoteAnnots to add document structure annotations to the output.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file. Optional if a document is already loaded via load_document.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data to use instead of extracting from the PDF.',
        },
        outputPath: {
          type: 'string',
          description: 'Path to write the full extracted text to a file. When provided, ALL pages are extracted (startPage/maxChars are ignored) '
            + 'and the result contains only metadata (path, page count, character count). Read the output file directly for content.',
        },
        startPage: {
          type: 'integer',
          description: '0-indexed page to start from. Use to jump to a specific page or to continue paginating (set to endPage + 1 from the previous response). '
            + 'Default: 0. Ignored when outputPath is provided.',
        },
        maxChars: {
          type: 'integer',
          description: 'The default (20000) is optimized for typical use — do NOT override unless you have a specific reason. '
            + 'Maximum characters to return per chunk. The server includes as many complete pages as fit within this limit.',
        },
        preserveSpacing: {
          type: 'boolean',
          description: 'Preserve horizontal spacing from the document layout by padding words with spaces based on their position. '
            + 'Makes table columns visually aligned in the output. Default: false.',
        },
        parAnnots: {
          type: 'boolean',
          description: 'Annotate each group of lines with its paragraph ID and type '
            + '(body, title, or footnote), e.g. "--- par:abc123 [body] ---". '
            + 'Use this to identify which lines belong to the same paragraph. Default: false.',
        },
        footnoteAnnots: {
          type: 'boolean',
          description: 'Include footnote cross-reference annotations. Words that reference a footnote are annotated with '
            + '[footnote "word" → par:ID], and footnote paragraphs show which line/word they are linked from. '
            + 'Best used together with parAnnots. Default: false.',
        },
      },
      required: [],
    },
  },
  {
    name: 'recognize',
    description: 'Run OCR on a loaded document to recognize text from images. Required for image-based PDFs and scanned documents before extracting text. '
      + 'Not needed for text-native PDFs or when a companion data file was loaded.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file. Optional if a document is already loaded via load_document.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data to use instead of running recognition.',
        },
        langs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Language codes to recognize. Default: ["eng"].',
        },
      },
      required: [],
    },
  },
  {
    name: 'create_highlighted_pdf',
    description: 'Create a PDF with specified passages highlighted, underlined, or struck through. '
      + 'Line mode: provide startLine/endLine, optionally with text to narrow to specific words. '
      + 'Quote mode: provide just page and text to search and highlight matching words. '
      + 'If "recognize" was run on the document, the PDF also gets the recognized text, so it is searchable. Otherwise nothing but the markup is added.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the source document.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data. Used to find the passages. Supplying it does not add its text to the PDF.',
        },
        outputPath: {
          type: 'string',
          description: 'Path for the output highlighted PDF.',
        },
        highlights: {
          type: 'array',
          description: 'Array of highlight specifications.',
          items: {
            type: 'object',
            properties: {
              page: {
                type: 'integer',
                description: 'Page number (0-indexed).',
              },
              startLine: {
                type: 'integer',
                description: 'First line to highlight (0-indexed, from the page:line prefix). If omitted, uses quote-only mode with "text".',
              },
              endLine: {
                type: 'integer',
                description: 'Last line to highlight (0-indexed). Defaults to startLine if omitted.',
              },
              text: {
                type: 'string',
                description: 'Quote text to highlight. In line mode, narrows the first/last line to matching words. In quote-only mode (no startLine/endLine), searches the entire page for this text.',
              },
              markup: {
                type: 'string',
                enum: ['highlight', 'underline', 'strikeout'],
                description: 'Markup kind: a translucent highlight fill (default), an underline, or a strikethrough line.',
              },
              color: {
                type: 'string',
                description: 'Hex color for the highlight (e.g. "#ffff00" for yellow). Default: yellow.',
              },
              comment: {
                type: 'string',
                description: 'Comment explaining why this passage is highlighted. Becomes a PDF annotation.',
              },
            },
            required: ['page'],
          },
        },
        pages: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Optional array of page indices to include in the output PDF (0-indexed). Can be non-continuous and in any order. If omitted, all pages are included.',
        },
      },
      required: ['file', 'outputPath', 'highlights'],
    },
  },
  {
    name: 'render_page',
    description: 'Render a page of a PDF document as a PNG image. Returns the image as base64-encoded data. Useful for visually reviewing a document page.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data.',
        },
        page: {
          type: 'integer',
          description: 'Page number to render (0-indexed). Default: 0.',
        },
        dpi: {
          type: 'integer',
          description: 'Resolution in DPI. Higher values produce larger, sharper images. Default: 150.',
        },
      },
      required: ['file'],
    },
  },
  {
    name: 'subset_pdf',
    description: 'Create a new PDF containing only the specified pages from the input PDF. Pages are 0-indexed and can be non-continuous or reordered.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the source PDF file.',
        },
        outputPath: {
          type: 'string',
          description: 'Path for the output PDF file.',
        },
        pages: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Array of page indices to include (0-indexed). Can be non-continuous and in any order. Example: [0, 2, 5] extracts pages 1, 3, and 6.',
        },
      },
      required: ['file', 'outputPath', 'pages'],
    },
  },
  {
    name: 'merge_pdfs',
    description: 'Merge multiple PDF files into a single PDF. Optionally select specific pages from each input file.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: 'Array of PDF files to merge, in order.',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string', description: 'Path to a PDF file.' },
              pages: {
                type: 'array',
                items: { type: 'integer' },
                description: 'Optional array of page indices to include (0-indexed). If omitted, all pages are included.',
              },
            },
            required: ['file'],
          },
        },
        outputPath: {
          type: 'string',
          description: 'Path for the output merged PDF.',
        },
      },
      required: ['files', 'outputPath'],
    },
  },
  {
    name: 'define_tables',
    description: 'Define tables on a page with pre-structured cell content. '
      + 'Provide cell content as rows of strings. Overwrites any existing tables for the page.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file. Optional if already loaded.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data.',
        },
        page: {
          type: 'integer',
          description: 'Page number (0-indexed).',
        },
        tables: {
          type: 'array',
          description: 'Array of table definitions.',
          items: {
            type: 'object',
            properties: {
              rows: {
                type: 'array',
                description: 'Table content as a 2D array: rows of cells. Each cell is a string.',
                items: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
            },
            required: ['rows'],
          },
        },
      },
      required: ['page', 'tables'],
    },
  },
  {
    name: 'extract_tables',
    description: 'Get structured table data for a page (or all pages). Returns tables previously defined via define_tables or imported from Textract/Abbyy. Optionally exports to xlsx.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the document file. Optional if already loaded.',
        },
        dataFile: {
          type: 'string',
          description: 'Path to a companion data file (.scribe.json, Textract JSON, .hocr, .stext, etc.) with OCR/text data.',
        },
        page: {
          type: 'integer',
          description: 'Page number (0-indexed). If omitted, returns tables from all pages.',
        },
        outputPath: {
          type: 'string',
          description: 'Optional path for xlsx export. If provided, also saves tables as an xlsx file.',
        },
      },
      required: [],
    },
  },
  {
    name: 'convert_docx_to_json',
    description: 'Convert a .docx file to a .json session file. '
      + 'Parses the docx document structure and exports it as an uncompressed Scribe session containing page/line/word data with styling and font information.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Path to the .docx file to convert.',
        },
        outputPath: {
          type: 'string',
          description: 'Path for the output .json session file. Default: same directory and basename as input with .json extension.',
        },
        lineSplitMode: {
          type: 'string',
          enum: ['width', 'sentence'],
          description: 'How to split text into lines. "width" wraps at page width (default). "sentence" splits at sentence boundaries.',
        },
      },
      required: ['file'],
    },
  },
  // {
  //   name: 'create_xlsx',
  //   description: 'Create an Excel workbook with a single sheet from structured data. Does not require a loaded document. '
  //     + 'Provide a 2D array of cell value strings. The first row is typically used as a header.',
  //   inputSchema: {
  //     type: 'object',
  //     properties: {
  //       outputPath: {
  //         type: 'string',
  //         description: 'Path for the output .xlsx file.',
  //       },
  //       rows: {
  //         type: 'array',
  //         description: 'Rows of the sheet. Each row is an array of cell value strings.',
  //         items: {
  //           type: 'array',
  //           items: { type: 'string' },
  //         },
  //       },
  //     },
  //     required: ['outputPath', 'rows'],
  //   },
  // },
  {
    name: 'batch_extract_text',
    description: 'Extract text from multiple documents in a directory, writing each to a .mtxt file. '
      + 'Returns metadata (paths, page counts, character counts) for all documents. '
      + 'Automatically discovers companion data files. Read the output .mtxt files directly for content.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'Directory containing the documents to process.',
        },
        outputDir: {
          type: 'string',
          description: 'Directory to write extracted .mtxt text files into. Created if it does not exist.',
        },
        dataDir: {
          type: 'string',
          description: 'Optional subdirectory name to search for companion data files (e.g., "_data").',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of specific filenames to process. If omitted, processes all supported documents in the directory.',
        },
        preserveSpacing: {
          type: 'boolean',
          description: 'Preserve horizontal spacing from document layout. Default: false.',
        },
        parAnnots: {
          type: 'boolean',
          description: 'Annotate paragraph boundaries and types. Default: false.',
        },
        footnoteAnnots: {
          type: 'boolean',
          description: 'Include footnote cross-reference annotations. Default: false.',
        },
      },
      required: ['directory', 'outputDir'],
    },
  },
];

const toolHandlers = {
  list_documents: (args) => enqueue(() => listDocuments(args)),
  load_document: (args) => enqueue(() => loadDocument(args)),
  extract_document_text: (args) => enqueue(() => extractDocumentText(args)),
  recognize: (args) => enqueue(() => recognizeDocument(args)),
  create_highlighted_pdf: (args) => enqueue(() => createHighlightedPdf(args)),
  render_page: (args) => enqueue(() => renderPage(args)),
  subset_pdf: (args) => enqueue(() => subsetPdfHandler(args)),
  merge_pdfs: (args) => enqueue(() => mergePdfsHandler(args)),
  define_tables: (args) => enqueue(() => defineTablesHandler(args)),
  extract_tables: (args) => enqueue(() => extractTablesHandler(args)),
  convert_docx_to_json: (args) => enqueue(() => convertDocxToJson(args)),
  // create_xlsx: (args) => enqueue(() => createXlsxHandler(args)),
  batch_extract_text: (args) => enqueue(() => batchExtractText(args)),
  get_details: (args) => enqueue(() => getDetails(args)),
  set_details: (args) => enqueue(() => setDetails(args)),
  list_detail_fields: (args) => enqueue(() => listDetailFields(args)),
};

export { TOOLS, toolHandlers, ensureFileLoaded };

export async function resetState() {
  if (currentDoc) await currentDoc.close();
  currentDoc = null;
  currentFile = null;
  currentDataFile = null;
}
