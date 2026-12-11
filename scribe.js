import { opt } from './js/containers/app.js';
import coords from './js/coordinates.js';
import { drawDebugImages } from './js/debug.js';
import { convertToCsv, writeDebugCsv } from './js/export/exportDebugCsv.js';
import { writePdf } from './js/export/pdf/writePdf.js';
import { replaceType3FontsWithCorrected } from './js/export/pdf/replaceType3Fonts.js';
import { extractType3DistinctGlyphs } from './js/pdf/fonts/parsePdfFonts.js';
import { writeHocr } from './js/export/writeHocr.js';
import { writeText } from './js/export/writeText.js';
import {
  createTablesFromText, extractSingleTableContent, extractTextFromTables, tableChains, extractDocTableChains, tableChainName, tableRowTextGaps,
} from './js/extractTables.js';
import { loadBuiltInFontsRaw } from './js/fontContainerMain.js';
import { GlobalFonts } from './js/containers/fontContainer.js';
import { ocrLayerQualityCache } from './js/containers/ocrLayerQualityCache.js';
import { gs } from './js/generalWorkerMain.js';
import { destroyAllPdfWorkers } from './js/pdfWorkerPool.js';
import { combineOCRPage, buildConsensusLayer } from './js/modifyOCR.js';
import {
  calcBoxOverlap, countSubstringOccurrences, getRandomAlphanum, replaceSmartQuotes,
  saveAs,
} from './js/utils/miscUtils.js';
import { docAddressLabel, formatDocAddress, parseDocAddress } from './js/docAddress.js';
import layout, { calcTableBbox } from './js/objects/layoutObjects.js';
import ocr from './js/objects/ocrObjects.js';
import { calcEvalStatsDoc } from './js/recognizeConvert.js';
import { calcWordMetrics } from './js/utils/fontUtils.js';
import { base64ToBytes, imageStrToBlob } from './js/utils/imageUtils.js';
import {
  calcConf, checkOcrWordsAdjacent, mergeOcrWords, splitOcrWord,
} from './js/utils/ocrUtils.js';
import { assignParagraphs } from './js/utils/reflowPars.js';
import { writeXlsx, writeXlsxFromRows, writeXlsxFromSheets } from './js/export/writeTabular.js';
import { calcColumnBounds, detectTablesInPage, makeTableFromBbox } from './js/utils/detectTables.js';
import { ScribeDoc, liveDocs } from './js/containers/scribeDoc.js';

/**
 * Initialize the program and optionally pre-load shared resources.
 * @public
 * @param {Object} [params]
 * @param {boolean} [params.ocr=false] - Load OCR engine.
 * @param {boolean} [params.font=false] - Load built-in fonts.
 * The OCR engine and built-in fonts are loaded automatically when needed; pre-loading only reduces
 * first-use latency. Each document's PDF renderer is created lazily when that document opens a PDF.
 * @param {Parameters<typeof import('./js/generalWorkerMain.js').gs.initTesseract>[0]} [params.ocrParams] - Parameters for initializing OCR.
 */
const init = async (params) => {
  const initOcr = params && params.ocr ? params.ocr : false;
  const initFont = params && params.font ? params.font : false;

  const promiseArr = [];

  // With `opt.inProcess`, the general worker pool is not pre-warmed.
  // It is still created on first use by features that require it (e.g. OCR).
  if (!opt.inProcess) promiseArr.push(gs.getGeneralScheduler());

  if (initOcr) {
    const ocrParams = params && params.ocrParams ? params.ocrParams : {};
    promiseArr.push(gs.initTesseract(ocrParams));
  }

  if (initFont) {
    promiseArr.push(loadBuiltInFontsRaw());
  }

  await Promise.all(promiseArr);
};

/**
 * Open a new document from the provided files and return a handle to it.
 * @public
 * @param {Parameters<ScribeDoc['importFiles']>[0]} files
 * @param {Parameters<ScribeDoc['importFiles']>[1]} [options]
 * @returns {Promise<ScribeDoc>}
 */
const openDocument = async (files, options) => {
  if (options && (options.deferText || options.saved)) {
    // Not awaited: the render critical path needs neither the general worker pool nor the built-in fonts,
    // and the background extraction awaits the fonts it needs itself, so gating init here would only delay first paint.
    // It still starts now to be warm for later verbs.
    init({ font: true }).catch((err) => {
      if (err?.name !== 'WorkerTerminatedError') console.error(err);
    });
  } else {
    await init({ font: true });
  }
  const doc = new ScribeDoc();
  try {
    await doc.importFiles(files, options);
  } catch (err) {
    // The caller never receives a document whose import failed, so nobody else could close the PDF it may hold in the worker pool.
    await doc.close().catch(() => {});
    throw err;
  }
  return doc;
};

/**
 * Extract text from image and PDF files in a single call.
 * Extracts existing text from text-native PDFs by default and runs OCR otherwise.
 * For more control, use `openDocument` and the document's own `recognize`/`exportData` methods.
 * @public
 * @param {Parameters<ScribeDoc['importFiles']>[0]} files
 * @param {Array<string>} [langs=['eng']]
 * @param {Parameters<ScribeDoc['exportData']>[0]} [outputFormat='txt']
 * @param {Object} [options]
 * @param {('all'|'auto'|'autoShallow'|'autoDeep'|'none'|boolean[])} [options.ocrPages='autoShallow'] - Which pages to recognize.
 *    `'autoShallow'` leaves text-native documents alone, recognizing only scanned sections, broken-encoding pages, and existing-OCR pages.
 *    `'autoDeep'` (alias `'auto'`) also recognizes lone image pages and image-borne text on native pages.
 *    `'all'` and `'none'` recognize every page or no pages.
 *    A boolean array selects pages explicitly.
 * @param {(typeof import('./js/containers/scribeDocDefaults.js').scribeDocDefaults)['usePDFText']} [options.usePDFText] - How to use a PDF's extracted text.
 *    Defaults to `ScribeDoc.defaults.usePDFText`.
 *    On a PDF with an existing OCR layer, `ocr.main: true` keeps that layer and skips OCR.
 *    `ocr.supp: true` merges the existing layer into a fresh OCR run, and setting both to `false` discards it and re-runs OCR.
 * @param {?number} [options.minOcrLayerAccuracy] - Minimum estimated word accuracy, from 0 to 1, required to keep a PDF's existing OCR layer, overriding `usePDFText.ocr.main`.
 *    Defaults to `ScribeDoc.defaults.minOcrLayerAccuracy`, and `null` disables the check.
 *    Applies only when `langs` is `['eng']` and `ocrPages` is an automatic mode.
 * @param {boolean} [options.skipRecPDFTextNative] - Deprecated in favor of `ocrPages`.
 *    When explicitly set, skips recognition for the entire document on text-native PDFs.
 * @param {boolean} [options.skipRecPDFTextOCR] - Deprecated in favor of `ocrPages`.
 *    When explicitly set, skips recognition for the entire document on image-based PDFs with an invisible text layer.
 */
const extractText = async (files, langs = ['eng'], outputFormat = 'txt', options = {}) => {
  const ocrPages = options?.ocrPages ?? 'autoShallow';
  const usePDFText = options?.usePDFText;
  // Whether either deprecated skip flag was explicitly passed.
  // Only then do the flags force a whole-document skip (below); otherwise `ocrPages` governs recognition.
  const depSkipSet = options?.skipRecPDFTextNative !== undefined || options?.skipRecPDFTextOCR !== undefined;
  const skipRecPDFTextNative = options?.skipRecPDFTextNative ?? true;
  const skipRecPDFTextOCR = options?.skipRecPDFTextOCR ?? false;
  const doc = await openDocument(files);
  try {
    if (!doc.inputData.xmlMode[0] && !doc.inputData.imageMode && !doc.inputData.pdfMode) throw new Error('No relevant files to process.');
    const skipRecPDF = depSkipSet && doc.inputData.pdfMode
    && (doc.inputData.pdfType === 'text' && skipRecPDFTextNative || doc.inputData.pdfType === 'ocr' && skipRecPDFTextOCR);
    const skipRecOCR = doc.inputData.xmlMode[0] && !doc.inputData.imageMode && !doc.inputData.pdfMode;
    if (!skipRecPDF && !skipRecOCR) {
      await doc.recognize({
        langs, ocrPages, usePDFText, minOcrLayerAccuracy: options?.minOcrLayerAccuracy,
      });
    }
    return await doc.exportData(outputFormat);
  } finally {
    await doc.close();
  }
};

/** @type {ScribeDoc | null} */
let legacyDoc = null;
/** @type {Set<string>} */
const legacyWarned = new Set();

/** @param {string} name */
const warnLegacy = (name) => {
  if (legacyWarned.has(name)) return;
  legacyWarned.add(name);
  opt.warningHandler(
    `scribe.${name}() is deprecated and will be removed in a future release. `
    + 'Use `scribe.openDocument(files)` and the returned `ScribeDoc` methods instead. '
    + 'See https://github.com/scribeocr/scribe.js/blob/master/docs/guide.md',
  );
};

/**
 * @deprecated Use `scribe.openDocument(files)` and operate on the returned `ScribeDoc`.
 * Compatibility wrapper that imports `files` into a single implicit document held at module
 * scope. Any previously imported implicit document is terminated first. Only one such document
 * exists at a time. New code should use `openDocument` to support multiple documents.
 * @param {Parameters<ScribeDoc['importFiles']>[0]} files
 * @param {Parameters<ScribeDoc['importFiles']>[1]} [options]
 */
const importFiles = async (files, options) => {
  warnLegacy('importFiles');
  if (legacyDoc) await legacyDoc.close();
  await init({ font: true });
  legacyDoc = new ScribeDoc();
  return legacyDoc.importFiles(files, options);
};

/**
 * @deprecated Use `doc.importFilesSupp(files, ocrName)` on a `ScribeDoc` from `scribe.openDocument(...)`.
 * @param {Parameters<ScribeDoc['importFilesSupp']>[0]} files
 * @param {Parameters<ScribeDoc['importFilesSupp']>[1]} ocrName
 */
const importFilesSupp = async (files, ocrName) => {
  warnLegacy('importFilesSupp');
  if (!legacyDoc) {
    await init({ font: true });
    legacyDoc = new ScribeDoc();
  }
  return legacyDoc.importFilesSupp(files, ocrName);
};

/**
 * @deprecated Use `doc.recognize(options)` on a `ScribeDoc` from `scribe.openDocument(...)`.
 * @param {Parameters<ScribeDoc['recognize']>[0]} [options]
 */
const recognize = async (options) => {
  warnLegacy('recognize');
  if (!legacyDoc) throw new Error('scribe.recognize() requires scribe.importFiles() first.');
  return legacyDoc.recognize(options);
};

/**
 * @deprecated Use `doc.download(format, fileName, options)` on a `ScribeDoc` from `scribe.openDocument(...)`.
 * @param {Parameters<ScribeDoc['download']>[0]} format
 * @param {Parameters<ScribeDoc['download']>[1]} fileName
 * @param {Parameters<ScribeDoc['download']>[2]} [options]
 */
const download = async (format, fileName, options) => {
  warnLegacy('download');
  if (!legacyDoc) throw new Error('scribe.download() requires scribe.importFiles() first.');
  return legacyDoc.download(format, fileName, options);
};

/**
 * @deprecated Use `doc.exportData(format, options)` on a `ScribeDoc` from `scribe.openDocument(...)`.
 * @param {Parameters<ScribeDoc['exportData']>[0]} [format]
 * @param {Parameters<ScribeDoc['exportData']>[1]} [options]
 */
const exportData = async (format, options) => {
  warnLegacy('exportData');
  if (!legacyDoc) throw new Error('scribe.exportData() requires scribe.importFiles() first.');
  return legacyDoc.exportData(format ?? 'txt', options);
};

/**
 * @deprecated Call `doc.close()` on a `ScribeDoc` from `scribe.openDocument(...)` instead.
 * Terminates the implicit document held by the legacy `scribe.importFiles` flow, if any.
 */
const clear = async () => {
  warnLegacy('clear');
  if (legacyDoc) {
    await legacyDoc.close();
    legacyDoc = null;
  }
};

/**
 *
 * @param {Array<Array<CompDebugNode>>} compDebugArrArr
 * @param {string} filePath
 * @public
 */
async function writeDebugImages(compDebugArrArr, filePath) {
  if (typeof process === 'undefined') {
    throw new Error('This function is only available in Node.js.');
  } else {
    const canvas = await drawDebugImages({ compDebugArrArr, context: 'node' });

    const imgURL = canvas.toDataURL();
    const imgData = base64ToBytes(imgURL);
    const fs = await import('node:fs');
    fs.writeFileSync(filePath, imgData);
  }
}

/**
 * Dump all of a document's debug images to directory `dir`.
 * Only available in Node.js.
 * @param {ScribeDoc} doc
 * @param {string} dir
 * @returns
 */
async function dumpDebugImages(doc, dir) {
  if (typeof process === 'undefined') {
    throw new Error('This function is only available in Node.js.');
  } else {
    if (!doc.debug.debugImg.Combined || doc.debug.debugImg.Combined.length === 0) {
      console.log('No debug images to dump.');
      return;
    }

    for (const [name, imgArr] of Object.entries(doc.debug.debugImg)) {
      if (!imgArr || imgArr.length === 0) continue;
      for (let i = 0; i < imgArr.length; i++) {
        const filePath = `${dir}/${name}_${i}.png`;
        await writeDebugImages([imgArr[i]], filePath);
      }
    }
  }
}

/**
 * Dump each of a document's OCR versions to a `.hocr` file in directory `dir`.
 * Only available in Node.js.
 * @param {ScribeDoc} doc
 * @param {string} dir
 */
async function dumpHOCR(doc, dir) {
  if (typeof process === 'undefined') {
    throw new Error('This function is only available in Node.js.');
  } else {
    const fs = await import('node:fs');
    for (const name of ['active', ...doc.layers]) {
      const hocrStr = await doc.exportData('hocr', { layer: name });
      fs.writeFileSync(`${dir}/${name}.hocr`, hocrStr);
    }
  }
}

/**
 * Extract each document's existing text (no OCR) from a directory of PDFs/images, writing one output file per input and format.
 * Node.js only.
 * A file that fails to parse is skipped and reported in the returned summary, never aborting the batch.
 * The call throws before reading any input if an initial worker fails to start.
 * If all workers die mid-batch and cannot be replaced, remaining inputs are counted in `notAttempted`.
 * `options.format` accepts a single format or a list (`pdf`, `hocr`, `docx`, `xlsx`, `txt`, `html`, `md`, `scribe`, or `json`).
 * @public
 * @param {string} inputDir - Directory to read input files from.
 * @param {string} outputDir - Directory to write output files into (mirrors the input tree).
 * @param {Parameters<typeof import('./js/extractTextDir.js').extractTextDir>[2]} [options]
 * @returns {ReturnType<typeof import('./js/extractTextDir.js').extractTextDir>}
 */
async function extractTextDir(inputDir, outputDir, options = {}) {
  if (typeof process === 'undefined') throw new Error('This function is only available in Node.js.');
  const { extractTextDir: impl } = await import('./js/extractTextDir.js');
  return impl(inputDir, outputDir, options);
}

/**
 * Per-file generator behind `extractTextDir` that yields `{ inputPath, text | error }` without writing output.
 * When `options.format` is an array, or a string naming more than one format, each result uses `texts` (keyed by format) instead of `text`.
 * Node.js only.
 * Results arrive in completion order, not directory order.
 * @public
 * @param {string} inputDir - Directory to read input files from.
 * @param {Parameters<typeof import('./js/extractTextDir.js').extractTextDirIter>[1]} [options]
 */
async function* extractTextDirIter(inputDir, options = {}) {
  if (typeof process === 'undefined') throw new Error('This function is only available in Node.js.');
  const { extractTextDirIter: impl } = await import('./js/extractTextDir.js');
  yield* impl(inputDir, options);
}

class utils {
  // OCR utils
  static assignParagraphs = assignParagraphs;

  static calcConf = calcConf;

  static calcEvalStatsDoc = calcEvalStatsDoc;

  static mergeOcrWords = mergeOcrWords;

  static checkOcrWordsAdjacent = checkOcrWordsAdjacent;

  static splitOcrWord = splitOcrWord;

  static ocr = ocr;

  // Document addresses
  static parseDocAddress = parseDocAddress;

  static formatDocAddress = formatDocAddress;

  static docAddressLabel = docAddressLabel;

  // Layout utils
  static calcColumnBounds = calcColumnBounds;

  static calcTableBbox = calcTableBbox;

  static extractSingleTableContent = extractSingleTableContent;

  static tableRowTextGaps = tableRowTextGaps;

  static detectTablesInPage = detectTablesInPage;

  static makeTableFromBbox = makeTableFromBbox;

  // Font utils
  static calcWordMetrics = calcWordMetrics;

  // Export functions
  static writePdf = writePdf;

  static replaceType3FontsWithCorrected = replaceType3FontsWithCorrected;

  static extractType3DistinctGlyphs = extractType3DistinctGlyphs;

  static writeHocr = writeHocr;

  static writeText = writeText;

  static writeXlsx = writeXlsx;

  static writeXlsxFromRows = writeXlsxFromRows;

  static writeXlsxFromSheets = writeXlsxFromSheets;

  // Misc utils
  static calcBoxOverlap = calcBoxOverlap;

  static convertToCSV = convertToCsv;

  static replaceSmartQuotes = replaceSmartQuotes;

  static getRandomAlphanum = getRandomAlphanum;

  static countSubstringOccurrences = countSubstringOccurrences;

  static coords = coords;

  static imageStrToBlob = imageStrToBlob;

  static writeDebugCsv = writeDebugCsv;

  static drawDebugImages = drawDebugImages;

  static dumpDebugImages = dumpDebugImages;

  static dumpHOCR = dumpHOCR;

  static saveAs = saveAs;
}

/**
 * Release every resource Scribe.js holds.
 * Closes each open document, then the shared general/OCR worker pool and the built-in fonts.
 * Call this before a Node process exits.
 * Nothing is permanently torn down, so a later `openDocument` re-initializes what it needs.
 * To release a single document while the rest of the program keeps running, use `doc.close()`.
 * @public
 */
const terminate = async () => {
  // In Node, PDF worker threads keep the event loop alive on their own.
  // Skipping them here would leave the process running after a caller asked to shut down.
  /** @type {Array<ScribeDoc>} */
  const docs = [];
  for (const ref of liveDocs) {
    const doc = ref.deref();
    if (doc) {
      docs.push(doc);
    } else {
      liveDocs.delete(ref);
    }
  }
  await Promise.all(docs.map((doc) => doc.close()));

  // Closing the documents only returns their workers to the pool, still spawned, so the pool itself is destroyed here.
  await destroyAllPdfWorkers();

  await gs.terminate();
  GlobalFonts.raw = null;
  ocrLayerQualityCache.tables = null;
};

export default {
  combineOCRPage,
  buildConsensusLayer,
  createTablesFromText,
  init,
  layout,
  opt,
  openDocument,
  ScribeDoc,
  extractText,
  extractTextDir,
  extractTextDirIter,
  extractTextFromTables,
  tableChains,
  extractDocTableChains,
  tableChainName,
  terminate,
  utils,
  importFiles,
  importFilesSupp,
  recognize,
  download,
  exportData,
  clear,
};
