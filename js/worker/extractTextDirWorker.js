// Node-only worker for `extractTextDir`/`extractTextDirIter`.
// Each worker extracts one document's text single-threaded in-process (`opt.inProcess`), so the pool's unit of parallelism is the whole document.
import scribe from '../../scribe.js';

// Guarded dynamic import of node:worker_threads keeps the browser bundle clean.
const wt = typeof process === 'undefined' ? null : await import('node:worker_threads');
const parentPort = wt ? wt.parentPort : globalThis;
const config = (wt && wt.workerData) || {};

// Each worker has its own isolated scribe instance, so these globals never leak to the library caller.
scribe.opt.inProcess = true;
scribe.ScribeDoc.defaults.reflow = config.reflow ?? true;
scribe.ScribeDoc.defaults.usePDFText.ocr.main = true; // Trust existing text because this path never runs OCR.
scribe.ScribeDoc.defaults.displayMode = 'ebook';
if (config.lineNumbers) scribe.ScribeDoc.defaults.lineNumbers = true;

// Load built-in fonts once so every document this worker handles reuses them.
await scribe.init({ font: true });
parentPort.postMessage({ type: 'ready' });

parentPort.on('message', async ({ inputPath, pairs }) => {
  try {
    const doc = await scribe.openDocument([inputPath]);
    // Image-based PDFs (no extractable text, no OCR layer) would export an empty result; skip the export when requested.
    if (config.skipImageBased && doc.inputData.pdfType === 'image') {
      await doc.close();
      parentPort.postMessage({ ok: true, skipReason: 'imageBased' });
      return;
    }
    // A parse that yields no text still resolves here as a successful empty extraction.
    // A parse failure instead throws and is reported by the catch below.
    const texts = {};
    for (const { format, outPath } of pairs) {
      const session = format === 'scribe' || format === 'json';
      const exportFormat = session ? 'scribe' : format;
      const exportOptions = session ? { compressScribe: format === 'scribe', includeCharBoxesScribe: !!config.charBoxes } : undefined;
      if (outPath) await doc.download(exportFormat, outPath, exportOptions);
      else texts[format] = await doc.exportData(exportFormat, exportOptions);
    }
    await doc.close();
    parentPort.postMessage(pairs.some((pair) => !pair.outPath) ? { ok: true, texts } : { ok: true });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: { name: err?.name, message: String(err?.message ?? err), code: err?.code },
    });
  }
});
