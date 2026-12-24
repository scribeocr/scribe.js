import fs from 'node:fs';
import path from 'node:path';
import { normalizeFormats } from '../js/extractTextDir.js';
import scribe from '../scribe.js';

// TODO: Consider whether this should exist and whether it should be combined into a larger CLI utility.
// This was originally created to provide a simple interface to extract existing text from a PDF file,
// however it now does other things, and this should likely be part of a larger `convert` utility.

/**
 * Extract a single document's existing text to one output file per format (no OCR).
 * Single-file path only. The CLI `--dir` batch is handled by `extractTextDir`, never here.
 *
 * @param {string} inputFile - Path to input file.
 * @param {?string} [output='.'] - Output file path, or `'.'` for the current directory.
 *    An output file path sets the stem and replaces its extension per format.
 *    When `'.'` (the default), outputs use the input file's stem in the current directory.
 * @param {Object} [options]
 * @param {string|Array<string>} [options.format='txt'] - Format name, comma-separated list, or array of format names.
 * @param {boolean} [options.reflow]
 * @param {boolean} [options.lineNumbers]
 * @param {boolean} [options.charBoxes]
 */
export const extract = async (inputFile, output, options) => {
  const formats = normalizeFormats(options?.format);

  output = output || '.';
  const outputDir = path.dirname(output);
  const stem = path.basename(outputDir === output ? inputFile : output).replace(/\.\w{1,6}$/i, '');
  // Resolve each format's final extension here because download() rewrites mismatched extensions after this check.
  const outputPaths = formats.map((format) => `${outputDir}/${stem}.${format}`);

  // Single-file extraction always overwrites an existing output; skip-existing is scoped to --dir.
  const collision = outputPaths.find((outputPath) => path.resolve(inputFile) === path.resolve(outputPath));
  if (collision) {
    throw new Error(`Output path '${collision}' is the same as the input; refusing to overwrite the source. Choose a different output path or format.`);
  }

  scribe.ScribeDoc.defaults.reflow = true;
  scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
  scribe.ScribeDoc.defaults.displayMode = 'ebook';

  // Run everything on the main thread.
  // When running inexpensive operations (no OCR) in the CLI (1 document, no re-used workers),
  // loading workers often slows things down in absolute terms.
  // In all cases, users are better off running the CLI in parallel at the document level (e.g. using GNU Parallel).
  scribe.opt.inProcess = true;

  try {
    // TODO: Fonts do not need to be loaded for .txt output, but are needed for .pdf output.
    // so a more robust implementation would consider the arguments and only load fonts if necessary.
    const doc = await scribe.openDocument([inputFile]);

    if (outputDir) fs.mkdirSync(outputDir, { recursive: true });

    if (options?.lineNumbers) scribe.ScribeDoc.defaults.lineNumbers = true;

    const includeCharBoxesScribe = !!options?.charBoxes;

    for (let i = 0; i < formats.length; i++) {
      // download() streams to disk, so a large export never meets JavaScript's string limit.
      const session = formats[i] === 'scribe' || formats[i] === 'json';
      await doc.download(session ? 'scribe' : formats[i], outputPaths[i], { includeCharBoxesScribe, ...(session ? { compressScribe: formats[i] === 'scribe' } : {}) });
    }
  } finally {
    // Opening a text or OCR file starts workers, and a failed command never exits while they run.
    await scribe.terminate();
  }
};
