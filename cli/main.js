// Code for adding visualization to OCR output
// Use: `node addOverlay.js [PDF file] [OCR data file] [output directory]`

import fs from 'node:fs';
import path from 'node:path';

import scribe from '../scribe.js';

const debugMode = false;

scribe.ScribeDoc.defaults.saveDebugImages = debugMode;

/**
 * @param {string} func
 * @param {Object} params
 * @param {string[]} [params.files]
 * @param {string} [params.outputDir]
 * @param {Array<string>} [params.list]
 * @param {boolean} [params.robustConfMode]
 * @param {boolean} [params.printConf]
 * @param {boolean} [params.hocr]
 * @param {"eval" | "ebook" | "proof" | "invis"} [params.overlayMode]
 * @param {number} [params.workerN]
 * @param {*} [params.model]
 * @param {Object} [params.modelOptions] - Options forwarded to the model.
 * @param {('all'|'auto'|'autoShallow'|'autoDeep'|'none')} [params.ocrPages] - Which pages to OCR (`recognize` only).
 * @param {?number} [params.minOcrLayerAccuracy] - Keep an existing OCR layer whose estimated accuracy reaches this bar (`recognize` only).
 * @param {string[]} [params.langs] - Languages for the built-in engine, defaulting to English.
 */
async function main(func, params) {
  scribe.opt.workerN = params.workerN || null;
  scribe.ScribeDoc.defaults.skipFontOpt = func === 'conf';

  if (!params.files || params.files.length === 0) {
    throw new Error('No input files provided.');
  }

  const usingCloudModel = func === 'recognize' && !!params.model;
  const needsOcr = (func === 'check' || func === 'eval' || func === 'recognize' || params.robustConfMode) && !usingCloudModel;
  const needsPdf = func === 'overlay' || func === 'recognize' || func === 'check' || func === 'eval' || func === 'debug';
  const needsFont = needsPdf || needsOcr;
  try {
    await scribe.init({
      ocr: needsOcr,
      font: needsFont,
      ocrParams: { langs: params.langs },
    });

    const robustConfMode = func === 'check' || params.robustConfMode || false;

    scribe.ScribeDoc.defaults.displayMode = params.overlayMode || 'invis';
    // Use `'none'` for `eval` so `doc.recognize` does not merge the uploaded ground-truth layer into the OCR output being scored.
    const combineMode = robustConfMode ? 'conf' : func === 'eval' ? 'none' : 'data';

    const output = {};

    const doc = await scribe.openDocument(params.files);

    const outputStem = doc.inputData.defaultDownloadFileName.replace(/\.\w{1,6}$/i, '') || 'output';

    const outputDir = params.outputDir || '.';

    if (func === 'eval' && !doc.layers.includes('User Upload')) {
      throw new Error('No ground-truth OCR file provided: `eval` needs a .hocr or Abbyy .xml file to score the recognition against.');
    }

    if (outputDir) fs.mkdirSync(outputDir, { recursive: true });

    // Is this comment still relevant?
    // TODO: (1) Find out why font data is not being imported correctly from .hocr files.
    // (2) Use Tesseract Legacy font data when (1) recognition is being run anyway and (2) no font metrics data exists already.
    if (robustConfMode || func === 'eval' || func === 'recognize') {
      // Only the `recognize` command exposes the per-page OCR policy. `eval`/`check`/`overlay --robust`
      // measure or compare OCR over the whole document, so they OCR every page.
      const ocrPages = func === 'recognize' ? params.ocrPages : 'all';
      const minOcrLayerAccuracy = func === 'recognize' ? params.minOcrLayerAccuracy : undefined;
      if (usingCloudModel) {
        await doc.recognize({
          model: params.model, modelOptions: params.modelOptions || {}, ocrPages, minOcrLayerAccuracy,
        });
      } else {
        await doc.recognize({
          langs: params.langs,
          modeAdv: 'combined',
          combineMode,
          ocrPages,
          minOcrLayerAccuracy,
        });
      }
      if (func === 'eval') output.evalMetrics = scribe.utils.calcEvalStatsDoc((await doc.compareOCR('Combined', 'User Upload')).metrics);
      if (func === 'recognize') {
        const pageTexts = [];
        for (let n = 0; n < doc.pageCount; n++) {
          const page = doc.pageStore.readOnlyPage(n);
          pageTexts.push(page ? scribe.utils.ocr.getPageText(page) : '');
        }
        output.text = pageTexts.join('\n');
      }
    }

    if (func === 'check' || func === 'conf' || params.printConf) {
      let highConf = 0;
      let total = 0;
      for (let n = 0; n < doc.pageCount; n++) {
        const page = doc.pageStore.readOnlyPage(n);
        if (!page) continue;
        const conf = scribe.utils.calcConf([page]);
        highConf += conf.highConf;
        total += conf.total;
      }
      console.log(`Confidence: ${highConf / total} (${highConf} of ${total})`);
      if (func === 'conf') return output;
    }

    if (['overlay', 'recognize'].includes(func) && (doc.inputData.pdfMode || doc.inputData.imageMode)) {
      let outputSuffix = '';
      if (scribe.ScribeDoc.defaults.displayMode === 'proof') {
        outputSuffix = '_vis';
      } else if (scribe.ScribeDoc.defaults.displayMode === 'invis') {
        // Check if output file would overwrite any input file, and if so, add a suffix to avoid overwriting.
        // This software is still in development--nobody should be ovewriting input files.
        const resolvedOutputFileTmp = path.resolve(`${outputDir}/${outputStem}.pdf`);
        for (let i = 0; i < params.files.length; i++) {
          const resolvedInputFile = path.resolve(params.files[i]);
          if (resolvedInputFile === resolvedOutputFileTmp) {
            outputSuffix = '_ocr';
            console.log(`Saving output with ${outputSuffix} suffix to avoid overwriting input: ${resolvedInputFile}`);
            break;
          }
        }
      }

      const outputPath = path.resolve(`${outputDir}/${outputStem}${outputSuffix}.pdf`);
      await doc.download('pdf', outputPath);

      if (params.hocr) {
        const outputPathHocr = path.resolve(`${outputDir}/${outputStem}.hocr`);
        await doc.download('hocr', outputPathHocr);
      }
    }

    if (debugMode) {
      const debugDir = `${outputDir}/${outputStem}_debug`;
      fs.mkdirSync(debugDir, { recursive: true });
      const outputPathCsv = `${debugDir}/_debug.csv`;
      scribe.utils.writeDebugCsv({ pages: doc.pageStore.pageList('active', true), fileName: outputPathCsv });

      scribe.utils.dumpDebugImages(doc, debugDir);
      scribe.utils.dumpHOCR(doc, debugDir);

      for (let i = 0; i < doc.pageCount; i++) {
        const outputPathPngI = `${debugDir}/page_vis_${i}.png`;
        fs.writeFileSync(outputPathPngI, await doc.renderPageStatic(doc.pageStore.readOnlyPage(i)));
      }
    }

    return output;
  } finally {
    await scribe.terminate();
  }
}

/**
 * Print confidence of Abbyy .xml file.
 *
 * @param {string[]} files - Paths to input files.
 */
export const conf = async (files) => (main('conf', { files, workerN: 1 }));

/**
 *
 * @param {string[]} files - Paths to input files.
 * @param {Object} options
 * @param {number} [options.workers]
 * @param {string[]} [options.lang]
 */
export const check = async (files, options) => (main('check', { files, workerN: options?.workers, langs: options?.lang }));

/**
 * Evaluate internal OCR engine.
 *
 * @param {string[]} files - Paths to input files.
 * @param {Object} options
 * @param {number} [options.workers]
 * @param {string[]} [options.lang]
 */
export const evalInternal = async (files, options) => (main('eval', { files, workerN: options?.workers, langs: options?.lang }));

/**
 *
 * @param {string[]} files - Paths to input files.
 * @param {*} outputDir
 * @param {Object} options
 * @param {boolean} [options.robust]
 * @param {boolean} [options.conf]
 * @param {"eval" | "ebook" | "proof" | "invis"} [options.overlayMode]
 * @param {number} [options.workers]
 * @param {string[]} [options.lang]
 */
export const overlay = async (files, outputDir, options) => (main('overlay', {
  files, outputDir, robustConfMode: options?.robust || false, printConf: options?.conf || false, overlayMode: options?.overlayMode || 'invis', workerN: options?.workers, langs: options?.lang,
}));

/**
 *
 * @param {string[]} files - Paths to input files.
 * @param {Object} options
 * @param {string} [options.output]
 * @param {"eval" | "ebook" | "proof" | "invis"} [options.overlayMode]
 * @param {boolean} [options.hocr]
 * @param {number} [options.workers]
 * @param {*} [options.model]
 * @param {Object} [options.modelOption] - Options collected from --model-option flags.
 * @param {('all'|'auto'|'autoShallow'|'autoDeep'|'none')} [options.ocrPages] - Which pages to OCR.
 * @param {?number} [options.minOcrAccuracy] - Keep an existing OCR layer whose estimated accuracy reaches this bar.
 * @param {string[]} [options.lang] - Languages for the built-in engine.
 */
export const recognize = async (files, options) => (main('recognize', {
  files,
  overlayMode: options?.overlayMode || 'invis',
  workerN: options?.workers,
  hocr: options?.hocr,
  outputDir: options?.output || '.',
  model: options?.model,
  modelOptions: options?.modelOption,
  ocrPages: options?.ocrPages,
  minOcrLayerAccuracy: options?.minOcrAccuracy,
  langs: options?.lang,
}));

/**
 *
 * @param {string[]} files - Paths to input files.
 * @param {*} outputDir
 * @param {*} options
 */
export const debug = async (files, outputDir, options) => (main('debug', {
  files, outputDir, list: options?.list,
}));
