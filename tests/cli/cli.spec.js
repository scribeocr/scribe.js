import {
  describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi,
} from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import scribe from '../../scribe.js';
import {
  checkCLI, confCLI, detectPDFTypeCLI, evalInternalCLI, extractCLI, overlayCLI, recognizeCLI, renderCLI, subsetCLI,
} from '../../cli/cli.js';
import {
  detailsFieldsCLI, detailsGetCLI, detailsInitCLI, detailsListCLI, detailsPruneCLI, detailsSetCLI, detailsVerifyCLI,
} from '../../cli/details.js';
import { locateDetails, openDetails } from '../../js/docDetailsNode.js';
import { getRandomAlphanum } from '../../js/utils/miscUtils.js';
import { getPngIHDRInfo } from '../../js/utils/imageUtils.js';
import { ASSETS_PATH, LANG_PATH } from '../module/_paths.js';
import { docPages } from '../module/_pages.js';

scribe.opt.workerN = 1;
scribe.opt.langPath = LANG_PATH;

/**
 * Build a 1-page PDF whose page content stream only invokes a Form XObject (`/Fm0 Do`),
 * so 100% of the visible text (~490 letters, well above any native-text threshold) lives inside it.
 * @returns {Uint8Array}
 */
function makeFormXObjectTextPdf() {
  const sentence = 'The entire visible text layer of this page is drawn inside a Form XObject.';
  let form = 'BT /F1 12 Tf 72 720 Td 14 TL\n';
  for (let i = 0; i < 8; i++) form += `(${sentence}) Tj T*\n`;
  form += 'ET';
  const pageContent = 'q 1 0 0 1 0 0 cm /Fm0 Do Q';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Fm0 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(pageContent)} >>\nstream\n${pageContent}\nendstream`,
    `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Length ${Buffer.byteLength(form)} >>\nstream\n${form}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new Uint8Array(Buffer.from(pdf, 'latin1'));
}

// Warm the worker/OCR/font engine once before any test runs.
// This is necessary for tests to pass consistently on GitHub.
beforeAll(async () => {
  await scribe.init({ font: true, ocr: true });
  await scribe.terminate();
}, 120000);

describe('Check Node.js commands.', () => {
  let originalConsoleLog;
  let consoleOutput;

  // The temp directory used for testing must be different than the temp directory used in the application code,
  // as the latter is deleted at the end of the function.
  let tmpUniqueDir;
  const tmpUnique = {
    get: () => {
      if (!tmpUniqueDir) {
        tmpUniqueDir = `${tmpdir()}/${getRandomAlphanum(8)}`;
        fs.mkdirSync(tmpUniqueDir);
      }
      return tmpUniqueDir;
    },
    delete: () => {
      if (tmpUniqueDir) fs.rmSync(tmpUniqueDir, { recursive: true, force: true });
    },
  };

  beforeEach(() => {
    originalConsoleLog = console.log;
    consoleOutput = '';
    console.log = (...args) => {
      consoleOutput += args.join(' ');
    };
  });

  afterEach(() => {
    console.log = originalConsoleLog;
  });

  it('Should print confidence of Abbyy .xml file.', async () => {
    await confCLI([`${ASSETS_PATH}/henreys_grave.abbyy.xml`]);
    expect(consoleOutput).toContain('178 of 185');
  }, 10000);

  it('Should check contents of Abbyy .xml file.', async () => {
    // CLI equivalent: node cli/scribe.js check tests/test-assets/henreys_grave.pdf tests/test-assets/henreys_grave.abbyy.xml
    // Workers is set to 1 to avoid results changing based on the number of CPU cores due to the OCR engine learning.
    await checkCLI([`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`], { workers: 1, lang: ['eng'] });
    expect(consoleOutput, '`check --lang eng` reports the confidence the default language gives').toMatch(/181 of 185/);
  }, 30000);

  // Regression: this PDF draws its entire text layer inside a Form XObject, with the page content stream doing only `/Fm0 Do`.
  // The no-output `type` branch's lean detectPdfType did not descend into it, so it counted zero characters and misreported the file as "Image native".
  it('Should classify a PDF whose text is entirely inside a Form XObject as Text native (`type`, no output path).', async () => {
    const pdfPath = `${tmpUnique.get()}/formxobj_text.pdf`;
    fs.writeFileSync(pdfPath, makeFormXObjectTextPdf());
    await detectPDFTypeCLI(pdfPath);
    expect(consoleOutput, '`type` (no output) must count Form-XObject-borne text and report Text native, not Image native').toContain('Text native');
  }, 30000);

  it('Should classify as Text native and write the surviving Form-XObject text (`type`, with output path).', async () => {
    const pdfPath = `${tmpUnique.get()}/formxobj_text_out.pdf`;
    fs.writeFileSync(pdfPath, makeFormXObjectTextPdf());
    const outputPath = `${tmpUnique.get()}/formxobj_type.txt`;
    await detectPDFTypeCLI(pdfPath, outputPath);
    expect(consoleOutput, '`type` (with output) must report Form-XObject-borne text as Text native').toContain('Text native');
    const extractedText = fs.readFileSync(outputPath, 'utf8');
    expect(extractedText, 'Form-XObject text must survive extraction via `type --output`').toContain('drawn inside a Form XObject');
  }, 60000);

  it('Should print the estimated accuracy of an existing OCR layer (`type --ocr-accuracy`).', async () => {
    await detectPDFTypeCLI(`${ASSETS_PATH}/scribe_test_pdf1.pdf`, undefined, { ocrAccuracy: true });
    expect(consoleOutput, '`type --ocr-accuracy` must still report the document type').toContain('Image + OCR text');
    expect(consoleOutput, '`type --ocr-accuracy` must print the layer\'s estimate with the words and pages it rests on').toContain('Estimated OCR layer accuracy: 0.951 (407 words on 2 pages)');
  }, 30000);

  it('Should keep an OCR layer over the bar and write the searchable PDF from it (`recognize --min-ocr-accuracy`).', async () => {
    const outDir = `${tmpUnique.get()}/min-ocr-accuracy`;
    await recognizeCLI([`${ASSETS_PATH}/scribe_test_pdf1.pdf`], {
      output: outDir, ocrPages: 'autoShallow', minOcrAccuracy: 0.9, workers: 1,
    });
    const reopened = await scribe.openDocument([`${outDir}/scribe_test_pdf1.pdf`], { usePDFText: { native: { main: true, supp: true }, ocr: { main: true, supp: true } } });
    try {
      const words = /** @type {string} */ (await reopened.exportData('txt')).split(/\s+/).filter(Boolean);
      expect(words.length, 'the written PDF carries the trusted layer\'s 407 words, not a fresh recognition').toBe(407);
      expect(words.slice(0, 3), 'the written layer opens with the running head and page number of page 1').toEqual(['henry’s', 'grave.', '115']);
    } finally {
      await reopened.close();
    }
  }, 120000);

  it('Should refuse a `--min-ocr-accuracy` outside 0 to 1 before recognizing anything.', async () => {
    await expect(recognizeCLI([`${ASSETS_PATH}/scribe_test_pdf1.pdf`], {
      output: tmpUnique.get(), ocrPages: 'autoShallow', minOcrAccuracy: 93, workers: 1,
    }), 'a bar of 93 is not a share from 0 to 1 and must be refused').rejects.toThrow(/from 0 to 1/);
  }, 60000);

  it('Should print the word error rate of the engine\'s own reading against a ground-truth file (`eval`).', async () => {
    const noTruth = await evalInternalCLI([`${ASSETS_PATH}/henreys_grave.pdf`], { workers: 1 }).then(() => null, (e) => e);
    expect(noTruth?.message, '`eval` with no ground-truth file is refused, not scored as NaN')
      .toBe('No ground-truth OCR file provided: `eval` needs a .hocr or Abbyy .xml file to score the recognition against.');
    await evalInternalCLI([`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`], { workers: 1 });
    expect(consoleOutput, '`eval` prints the error rate of the engine\'s own reading, 4 of the 185 ground-truth words').toContain('Word Error Rate: 0.02');
  }, 30000);

  it('Should fail a run whose `--lang` has no language data with an error naming the language (`recognize --lang`).', async () => {
    const outDir = `${tmpUnique.get()}/lang-missing`;
    const err = await recognizeCLI([`${ASSETS_PATH}/scribe_test_pdf1.pdf`], {
      output: outDir, ocrPages: 'all', lang: ['zzz'], workers: 1,
    }).then(() => null, (e) => e);
    expect([err instanceof Error, err?.name], 'a language whose data cannot be loaded rejects the run with an Error named LanguageLoadError').toEqual([true, 'LanguageLoadError']);
    const opening = `Could not load the language data for "zzz" from ${LANG_PATH}/zzz.traineddata.gz: `;
    expect(err.message.slice(0, opening.length), 'the error names the language passed as `--lang` and the file it looked for').toBe(opening);
    expect(fs.existsSync(`${outDir}/scribe_test_pdf1.pdf`), 'a run whose language never loaded writes no PDF').toBe(false);
  }, 30000);

  it('Should refuse a `--lang` that cannot take effect before opening anything.', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitCodeBefore = process.exitCode;
    const outDir = `${tmpUnique.get()}/lang-refused`;
    const pdf = `${ASSETS_PATH}/scribe_test_pdf1.pdf`;
    try {
      process.exitCode = 0;
      await recognizeCLI([pdf], { output: outDir, lang: ['deu'], minOcrAccuracy: 0.9 });
      expect([process.exitCode, errorSpy.mock.calls.at(-1)?.[0]], '`--min-ocr-accuracy` with a language other than English is refused, since the estimate reads English alone')
        .toEqual([1, '--min-ocr-accuracy estimates English text alone, so it cannot be combined with --lang deu.']);
      process.exitCode = 0;
      await recognizeCLI([pdf], { output: outDir, lang: ['eng', 'fra'], minOcrAccuracy: 0.9 });
      expect([process.exitCode, errorSpy.mock.calls.at(-1)?.[0]], '`--min-ocr-accuracy` with English plus another language is refused too')
        .toEqual([1, '--min-ocr-accuracy estimates English text alone, so it cannot be combined with --lang eng+fra.']);
      process.exitCode = 0;
      await overlayCLI([`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`], { output: outDir, lang: ['deu'] });
      expect([process.exitCode, errorSpy.mock.calls.at(-1)?.[0]], '`overlay --lang` without `--robust` is refused, since that command then recognizes nothing')
        .toEqual([1, '--lang applies to overlay only with --robust, which is what runs recognition.']);
      process.exitCode = 0;
      await recognizeCLI([pdf], { output: outDir, lang: ['deu'], model: 'textract' });
      expect([process.exitCode, errorSpy.mock.calls.at(-1)?.[0]], '`recognize --lang` with a cloud model is refused, since the flag sets the built-in engine\'s language')
        .toEqual([1, '--lang sets the language of the built-in engine, so it cannot be combined with --model. Pass a cloud model its own language options with -O.']);
      expect(errorSpy.mock.calls.length, 'each refusal prints exactly one line').toBe(4);
      expect(fs.existsSync(outDir), 'a refused command creates no output directory').toBe(false);
    } finally {
      errorSpy.mockRestore();
      process.exitCode = exitCodeBefore;
    }
  });

  describe('overlayCLI on henreys_grave (vis mode) — output PDF contract', () => {
    /** @type {string} */
    let outputPath;
    /** @type {boolean} */
    let outputExists;
    /** @type {string} */
    let extractedText;
    /** @type {Map<string, number>} */
    let colorCounts;
    /** @type {Set<number>} */
    let opacities;

    beforeAll(async () => {
      const tmpDir = tmpUnique.get();
      await overlayCLI(
        [`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`],
        { output: tmpDir, vis: true },
      );
      outputPath = `${tmpDir}/henreys_grave_vis.pdf`;
      outputExists = fs.existsSync(outputPath);
      if (!outputExists) {
        extractedText = '';
        colorCounts = new Map();
        opacities = new Set();
        return;
      }
      const outputBytes = fs.readFileSync(outputPath);
      const outputArrayBuffer = outputBytes.buffer.slice(outputBytes.byteOffset, outputBytes.byteOffset + outputBytes.byteLength);
      scribe.ScribeDoc.defaults.usePDFText.native.main = true;
      scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
      scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
      const doc = await scribe.openDocument({ pdfFiles: [outputArrayBuffer] });
      doc.activeLayer = 'pdf';
      extractedText = /** @type {string} */ (await doc.exportData('text'));
      colorCounts = new Map();
      opacities = new Set();
      for (const page of docPages(doc)) {
        for (const line of page.lines) {
          for (const w of line.words) {
            colorCounts.set(w.style.color, (colorCounts.get(w.style.color) || 0) + 1);
            opacities.add(w.style.opacity);
          }
        }
      }
      await doc.close();
    }, 20000);

    it('writes the expected output PDF to the requested directory', () => {
      expect(outputExists).toBe(true);
    });

    it('round-tripped PDF text contains the source word "HENRY"', () => {
      expect(extractedText).toContain('HENRY');
    });

    it('round-tripped PDF text contains the source word "GRAVE"', () => {
      expect(extractedText).toContain('GRAVE');
    });

    it('overlays 178 high-confidence words coloured green (#00ff80) per the Abbyy confidence scores', () => {
      expect(colorCounts.get('#00ff80')).toBe(178);
    });

    it('overlays 7 low-confidence words coloured red (#ff0000) per the Abbyy confidence scores', () => {
      expect(colorCounts.get('#ff0000')).toBe(7);
    });

    it('strips the input PDF\'s pre-existing invisible OCR layer (no third color leaks through)', () => {
      // If the strip regressed, the 195 default-black words from the input's
      // `3 Tr` layer would surface as a third color (#000000) here.
      expect(colorCounts.size).toBe(2);
    });

    it('every overlaid word renders at the proof-mode opacity of 0.8 (no opacity-0 leakage from input layer)', () => {
      expect([...opacities]).toEqual([0.8]);
    });
  });

  it('Overlay .pdf and Abbyy .xml file and print confidence.', async () => {
    const tmpDir = tmpUnique.get();
    await overlayCLI([`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`], { output: tmpDir, conf: true, vis: true });
    expect(consoleOutput).toContain('178 of 185');
    expect(fs.existsSync(`${tmpDir}/henreys_grave_vis.pdf`)).toBe(true);
  }, 20000);

  // TODO: The files should be deleted between tests;
  it('Overlay .pdf and Abbyy .xml file, validating OCR results.', async () => {
    const tmpDir = tmpUnique.get();
    await overlayCLI([`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`], { output: tmpDir, robust: true, vis: true });
    expect(fs.existsSync(`${tmpDir}/henreys_grave_vis.pdf`)).toBe(true);
  }, 30000);

  it('Overlay .pdf and Abbyy .xml file, validating OCR results and printing confidence.', async () => {
    const tmpDir = tmpUnique.get();
    await overlayCLI([`${ASSETS_PATH}/henreys_grave.pdf`, `${ASSETS_PATH}/henreys_grave.abbyy.xml`], {
      output: tmpDir, robust: true, conf: true, vis: true, workers: 1,
    });
    expect(consoleOutput).toMatch(/181 of 185/);
    expect(fs.existsSync(`${tmpDir}/henreys_grave_vis.pdf`)).toBe(true);
  }, 30000);

  afterAll(() => {
    tmpUnique.delete();
  });
});

describe('Extract CLI command.', () => {
  let tmpUniqueDir;
  const tmpUnique = {
    get: () => {
      if (!tmpUniqueDir) {
        tmpUniqueDir = `${tmpdir()}/${getRandomAlphanum(8)}`;
        fs.mkdirSync(tmpUniqueDir);
      }
      return tmpUniqueDir;
    },
    delete: () => {
      if (tmpUniqueDir) fs.rmSync(tmpUniqueDir, { recursive: true, force: true });
    },
  };

  it('Should extract text from a single PDF file.', async () => {
    const tmpDir = tmpUnique.get();
    const outputPath = `${tmpDir}/academic_article_1.txt`;

    // Keep `scribe.json` here so the legacy alias stays covered alongside `json` in the directory test below.
    await extractCLI(`${ASSETS_PATH}/academic_article_1.pdf`, outputPath, { format: ['txt', 'scribe.json'] });

    expect(fs.existsSync(outputPath), 'the text output is written under the name it was given').toBe(true);
    expect(fs.readFileSync(outputPath, 'utf8'), 'the text output holds the document\'s words').toContain('WHISTLEBLOWERS');

    const jsonPath = `${tmpDir}/academic_article_1.json`;
    expect(fs.readdirSync(tmpDir).filter((name) => name.includes('json')), 'the session written from the same parse is saved as .json under the output stem, and under no other name')
      .toStrictEqual(['academic_article_1.json']);
    expect(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).ocr[0].lines[0].words[0].text, 'the saved session holds the document\'s words').toBe('WHISTLEBLOWERS');
  }, 15000);

  // Regression gate: the converter that lays out a text document runs in a general worker, and the in-process CLI never pre-warms that pool.
  // The pool must still receive the built-in fonts, or the converter throws inside the worker and the command silently produces no file.
  it('Should extract text from a markdown file.', async () => {
    const outputPath = `${tmpUnique.get()}/markdown-field-guide.txt`;

    await extractCLI(`${ASSETS_PATH}/markdown-field-guide.md`, outputPath, { format: 'txt' });

    expect(fs.existsSync(outputPath), 'extracting a markdown file must write its output file').toBe(true);
    const lines = fs.readFileSync(outputPath, 'utf8').split('\n');
    expect(lines[0], 'the markdown heading must extract as plain text without its marker').toBe('Coastal Survey Field Guide');
    expect(lines[5], 'a bullet item must extract with its rendered bullet rather than its raw `-` syntax').toBe('• A charged phone with the survey app installed');
    expect(lines[lines.length - 1], 'the final footnote must extract with its note number before its text').toBe('1 Photos larger than 10 MB upload only on wifi.');
  }, 30000);

  // Regression gate: cli/extract.js must enable `usePDFText.ocr.main` so OCR-layer PDFs
  // (image pages with an invisible text layer) actually surface their text.
  // The output's line breaks follow paragraph detection, which this gate does not guard, so the assertions count words.
  it('Should extract text from a PDF whose pages are images with an invisible OCR layer.', async () => {
    // Reset to defaults so the CLI is forced to enable extraction itself rather than
    // inheriting `usePDFText.ocr.main = true` from a prior test.
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = false;

    const tmpDir = tmpUnique.get();
    const outputPath = `${tmpDir}/scribe_test_pdf1.txt`;

    await extractCLI(`${ASSETS_PATH}/scribe_test_pdf1.pdf`, outputPath, { format: 'txt' });

    expect(fs.existsSync(outputPath), 'extracting an OCR-layer PDF must write its output file').toBe(true);
    const words = fs.readFileSync(outputPath, 'utf8').split(/\s+/).filter(Boolean);
    expect(words.length, 'the extract command must surface all 407 words of the invisible OCR layer; an empty file means cli/extract.js no longer enables usePDFText.ocr.main').toBe(407);
    expect(words.slice(0, 3), 'the text opens with the running head and page number of page 1').toEqual(['henry’s', 'grave.', '115']);
  }, 15000);

  // Spawn the CLI in a child process because calling extractCLI in-process cannot catch leaked workers that prevent Node from exiting.
  it('Should exit with an error when the input cannot be opened or the output cannot be written.', async () => {
    const tmpDir = tmpUnique.get();
    const unreadable = `${tmpDir}/unreadable.docx`;
    fs.writeFileSync(unreadable, 'not a Word file');
    const locked = `${ASSETS_PATH}/password_protected.pdf`;
    const run = (/** @type {string} */ command, /** @type {string} */ input, /** @type {string} */ output) => new Promise((resolve) => {
      execFile(process.execPath, [fileURLToPath(new URL('../../cli/scribe.js', import.meta.url)), command, input, output], { timeout: 20000 }, (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stderr });
      });
    });

    const [unopened, unwritten, lockedExtract, lockedRender] = await Promise.all([
      run('extract', unreadable, `${tmpDir}/unreadable.txt`),
      run('extract', `${ASSETS_PATH}/ascenders_descenders_test.abbyy.xml`, `${unreadable}/text.txt`),
      run('extract', locked, `${tmpDir}/locked.txt`),
      run('render', locked, tmpDir),
    ]);

    expect(unopened, 'extracting a damaged Word file must report it and exit with code 1, not keep running')
      .toEqual({ code: 1, stderr: expect.stringContaining('File format is not recognized') });
    expect(unwritten, 'an OCR file whose output folder cannot be created must report it and exit with code 1, not keep running')
      .toEqual({ code: 1, stderr: expect.stringContaining('EEXIST') });
    expect({ lockedExtract, lockedRender }, 'a PDF that needs a password must be reported in one line and end the command with code 1')
      .toEqual({ lockedExtract: { code: 1, stderr: 'The PDF needs a password.\n' }, lockedRender: { code: 1, stderr: 'The PDF needs a password.\n' } });
  }, 30000);

  it('Should extract a directory recursively, mirroring the tree and skipping unreadable files.', async () => {
    const baseDir = tmpUnique.get();
    const inputDir = `${baseDir}/dir-in`;
    const outputDir = `${baseDir}/dir-out`;
    fs.mkdirSync(`${inputDir}/nested`, { recursive: true });
    fs.copyFileSync(`${ASSETS_PATH}/academic_article_1.pdf`, `${inputDir}/one.pdf`);
    fs.copyFileSync(`${ASSETS_PATH}/academic_article_1.pdf`, `${inputDir}/nested/two.pdf`);
    fs.copyFileSync(`${ASSETS_PATH}/scribe_test_pdf1.pdf`, `${inputDir}/ocr-layer.pdf`);
    fs.writeFileSync(`${inputDir}/broken.pdf`, ''); // 0-byte: must be skipped, never fatal
    const links = process.platform !== 'win32';
    if (links) {
      fs.symlinkSync('one.pdf', `${inputDir}/linked.pdf`);
      fs.symlinkSync(`${baseDir}/missing.pdf`, `${inputDir}/dangling.pdf`);
      fs.mkdirSync(`${baseDir}/aside`);
      fs.copyFileSync(`${ASSETS_PATH}/academic_article_1.pdf`, `${baseDir}/aside/three.pdf`);
      fs.symlinkSync(`${baseDir}/aside`, `${inputDir}/linked-dir`);
    }

    const summary = await scribe.extractTextDir(inputDir, outputDir, { recursive: true, workers: 2, format: ['txt', 'json'] });

    expect(summary.extracted, 'every readable PDF (two native, one OCR-layer, and on POSIX the linked one) must extract').toBe(links ? 4 : 3);
    expect(summary.skipped, 'the 0-byte file (and on POSIX the dangling link) must be skipped, not abort the batch').toBe(links ? 2 : 1);
    const failures = [...summary.failures].sort((a, b) => a.inputPath.localeCompare(b.inputPath));
    expect(failures.map((f) => f.inputPath), 'exactly the unreadable inputs are recorded as failures').toEqual(links ? [path.join(inputDir, 'broken.pdf'), path.join(inputDir, 'dangling.pdf')] : [path.join(inputDir, 'broken.pdf')]);
    expect(failures[0].error.message, 'skip reason is the parse failure surfaced verbatim').toBe('Could not find startxref');
    if (links) {
      expect(failures[1].error.code, 'a dangling link is reported as a missing file, never passed over in silence').toBe('ENOENT');
      expect(failures[1].error.message, 'the dangling link\'s failure names the link path').toBe(`ENOENT: no such file or directory, open '${path.join(inputDir, 'dangling.pdf')}'`);
    }

    // Output mirrors the input tree (nested/two.pdf -> nested/two.txt), never a flat dump.
    expect(fs.existsSync(`${outputDir}/one.txt`), 'top-level output written').toBe(true);
    expect(fs.existsSync(`${outputDir}/nested/two.txt`), 'nested output mirrors the input tree').toBe(true);
    expect(fs.existsSync(`${outputDir}/broken.txt`), 'a skipped input produces no output file').toBe(false);
    expect(fs.readFileSync(`${outputDir}/nested/two.txt`, 'utf8'), 'nested file text extracted correctly').toContain('WHISTLEBLOWERS');
    const ocrLayerWords = fs.readFileSync(`${outputDir}/ocr-layer.txt`, 'utf8').split(/\s+/).filter(Boolean);
    expect(ocrLayerWords.length, 'the batch path must surface all 407 words of an invisible OCR layer; an empty file means extractTextDirWorker no longer enables usePDFText.ocr.main').toBe(407);
    if (links) {
      const linkedWords = fs.readFileSync(`${outputDir}/linked.txt`, 'utf8').split(/\s+/).filter(Boolean);
      expect(linkedWords.length, 'a link to a PDF extracts all 489 words of the PDF it points at').toBe(489);
      expect(linkedWords.slice(0, 3), 'the linked PDF\'s text opens with its running head').toEqual(['WHISTLEBLOWERS', 'AND', 'ENFORCEMENT']);
      expect(fs.existsSync(`${outputDir}/dangling.txt`), 'a dangling link produces no output file').toBe(false);
      expect(fs.existsSync(`${outputDir}/linked-dir/three.txt`), 'a linked directory is not entered, even with recursive').toBe(false);
    }

    expect(fs.existsSync(`${outputDir}/one.json`), 'the second format of the list is written beside the first').toBe(true);
    expect(JSON.parse(fs.readFileSync(`${outputDir}/nested/two.json`, 'utf8')).ocr[0].lines[0].words[0].text, 'the nested session holds the document\'s words').toBe('WHISTLEBLOWERS');
    const reopened = await scribe.openDocument([`${outputDir}/nested/two.json`]);
    try {
      const reopenedWords = (await reopened.exportData('txt')).split(/\s+/).filter(Boolean);
      expect(reopenedWords.length, 'a .json session written by the batch reopens through openDocument with all 489 words').toBe(489);
      expect(reopenedWords.slice(0, 3), 'the reopened session\'s text opens with the running head').toEqual(['WHISTLEBLOWERS', 'AND', 'ENFORCEMENT']);
    } finally {
      await reopened.close();
    }

    fs.rmSync(`${outputDir}/nested/two.json`);
    fs.writeFileSync(`${outputDir}/nested/two.txt`, 'kept');
    const resumed = await scribe.extractTextDir(inputDir, outputDir, { recursive: true, workers: 2, format: ['txt', 'json'] });
    expect(resumed.extracted, 'the resumed run extracts only the document whose session was missing').toBe(1);
    expect(resumed.skippedExisting, 'every document with both outputs present is skipped').toBe(links ? 3 : 2);
    expect(resumed.skipped, 'the unreadable inputs fail again, having no output to skip on').toBe(links ? 2 : 1);
    expect(fs.readFileSync(`${outputDir}/nested/two.txt`, 'utf8'), 'an output already present is not rewritten when another format is missing').toBe('kept');
    expect(JSON.parse(fs.readFileSync(`${outputDir}/nested/two.json`, 'utf8')).ocr[0].lines[0].words[0].text, 'the missing session is written by the resumed run').toBe('WHISTLEBLOWERS');
  }, 20000);

  it('Should default the --dir output to a new <input>-text directory instead of the cwd, whatever the formats.', async () => {
    const baseDir = tmpUnique.get();
    const inputDir = `${baseDir}/mydocs`;
    fs.mkdirSync(inputDir, { recursive: true });
    fs.copyFileSync(`${ASSETS_PATH}/academic_article_1.pdf`, `${inputDir}/one.pdf`);

    const prevCwd = process.cwd();
    process.chdir(baseDir);
    try {
      await extractCLI('mydocs', undefined, { dir: true, format: ['txt', 'json'] });
    } finally {
      process.chdir(prevCwd);
    }

    expect(fs.existsSync(`${baseDir}/mydocs-text/one.txt`), 'output goes into the derived <input>-text directory').toBe(true);
    expect(fs.existsSync(`${baseDir}/mydocs-text/one.json`), 'every listed format lands in the same derived directory').toBe(true);
    expect(fs.existsSync(`${baseDir}/mydocs-txt`), 'the derived directory is not named after the formats, so a later run with another format adds to it').toBe(false);
    expect(fs.existsSync(`${baseDir}/one.txt`), 'must NOT dump loose output files into the cwd').toBe(false);

    const results = [];
    for await (const result of scribe.extractTextDirIter(inputDir, { format: 'txt,json', workers: 1 })) results.push(result);
    expect(results.length, 'the iterator yields one result for the one input').toBe(1);
    expect(results[0].text, 'a comma-separated list yields keyed texts, as an array does, not a single text').toBeUndefined();
    expect(results[0].texts.txt, 'the first format of a comma-separated list is exported').toContain('WHISTLEBLOWERS');
    expect(JSON.parse(results[0].texts.json).ocr[0].lines[0].words[0].text, 'the second format of a comma-separated list is exported from the same parse').toBe('WHISTLEBLOWERS');
  }, 20000);

  afterAll(() => {
    tmpUnique.delete();
  });
});

describe('Render CLI command.', () => {
  let tmpUniqueDir;
  const tmpUnique = {
    get: () => {
      if (!tmpUniqueDir) {
        tmpUniqueDir = `${tmpdir()}/${getRandomAlphanum(8)}`;
        fs.mkdirSync(tmpUniqueDir);
      }
      return tmpUniqueDir;
    },
    delete: () => {
      if (tmpUniqueDir) fs.rmSync(tmpUniqueDir, { recursive: true, force: true });
    },
  };

  it('Should render a single PDF page to a PNG at the requested DPI.', async () => {
    const tmpDir = tmpUnique.get();

    await renderCLI(`${ASSETS_PATH}/academic_article_1.pdf`, tmpDir, { dpi: '150', pages: '0' });

    const outputPath = `${tmpDir}/academic_article_1-0.png`;
    expect(fs.existsSync(outputPath)).toBe(true);

    const bytes = fs.readFileSync(outputPath);
    expect(bytes[0]).toBe(0x89);
    expect(bytes[1]).toBe(0x50);
    expect(bytes[2]).toBe(0x4E);
    expect(bytes[3]).toBe(0x47);

    const { width, height } = getPngIHDRInfo(bytes);
    expect(width).toBe(1013);
    expect(height).toBe(1500);
  }, 20000);

  afterAll(() => {
    tmpUnique.delete();
  });
});

describe('Subset CLI command.', () => {
  let tmpUniqueDir;
  const tmpUnique = {
    get: () => {
      if (!tmpUniqueDir) {
        tmpUniqueDir = `${tmpdir()}/${getRandomAlphanum(8)}`;
        fs.mkdirSync(tmpUniqueDir);
      }
      return tmpUniqueDir;
    },
    delete: () => {
      if (tmpUniqueDir) fs.rmSync(tmpUniqueDir, { recursive: true, force: true });
    },
  };

  /** @type {boolean} */
  let outputExists;
  /** @type {boolean} */
  let validPdfHeader;
  /** @type {number} */
  let pageCount;
  /** @type {string} */
  let page0Text;
  /** @type {string} */
  let page1Text;

  beforeAll(async () => {
    const tmpDir = tmpUnique.get();
    const outputPath = `${tmpDir}/iris-subset.pdf`;
    await subsetCLI(`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`, outputPath, { pages: '0,2' });

    outputExists = fs.existsSync(outputPath);
    const outputBytes = fs.readFileSync(outputPath);
    validPdfHeader = outputBytes.subarray(0, 5).toString('latin1') === '%PDF-';

    const ab = outputBytes.buffer.slice(outputBytes.byteOffset, outputBytes.byteOffset + outputBytes.byteLength);
    scribe.ScribeDoc.defaults.usePDFText.native.main = true;
    scribe.ScribeDoc.defaults.usePDFText.ocr.main = true;
    scribe.ScribeDoc.defaults.keepPDFTextAlways = true;
    const doc = await scribe.openDocument({ pdfFiles: [ab] });
    doc.activeLayer = 'pdf';
    pageCount = doc.inputData.pageCount;
    page0Text = /** @type {string} */ (await doc.exportData('text', { minPage: 0, maxPage: 0 }));
    page1Text = /** @type {string} */ (await doc.exportData('text', { minPage: 1, maxPage: 1 }));
    await doc.close();
  }, 20000);

  it('writes the subset PDF to the requested path', () => {
    expect(outputExists).toBe(true);
  });

  it('writes a valid PDF (header starts with %PDF-)', () => {
    expect(validPdfHeader).toBe(true);
  });

  it('keeps exactly the 2 requested pages out of the 3-page input', () => {
    expect(pageCount).toBe(2);
  });

  it('keeps input page 0 as subset page 0 (retains the "Iris (plant)" title)', () => {
    expect(page0Text).toContain('Iris (plant)');
  });

  it('keeps input page 2 as subset page 1, dropping page 1', () => {
    // This phrase is unique to input page 2. It is absent from the dropped page 1.
    expect(page1Text).toContain('non-receptive lower face of the stigma');
  });

  it('derives a page-range filename when the output is a directory', async () => {
    const tmpDir = tmpUnique.get();
    await subsetCLI(`${ASSETS_PATH}/Iris (plant) - Wikipedia_123.pdf`, tmpDir, { pages: '0,2' });
    expect(fs.existsSync(`${tmpDir}/Iris (plant) - Wikipedia_123-p0_2.pdf`)).toBe(true);
  });

  afterAll(() => {
    tmpUnique.delete();
  });
});

describe('Details CLI commands.', () => {
  const tmpDir = `${tmpdir()}/${getRandomAlphanum(8)}`;
  const rootDir = `${tmpDir}/details-root`;
  const appDataDir = `${tmpDir}/details-app-data`;
  const realRoot = () => fs.realpathSync.native(rootDir);
  const readDetails = () => JSON.parse(fs.readFileSync(`${rootDir}/.scribe/docs/details.json`, 'utf8'));
  const COMPLAINT_HASH = 'a0acf9747379c95a';
  const ARTICLE_HASH = '9b01388d38fd7142';
  const STARTER_KEYS = ['title', 'authors', 'date', 'type', 'publication', 'tags'];
  const complaint = {
    title: 'Complaint', authors: [{ family: 'Doe', given: 'Jane' }, { literal: 'Acme Corp' }], date: '2024-07', type: 'Court filing', tags: ['civil'],
  };
  const dataDirBefore = process.env.VIEWER_21_DATA_DIR;
  const exitCodeBefore = process.exitCode;
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  let output = '';
  let errors = '';

  beforeAll(() => {
    fs.mkdirSync(`${rootDir}/a`, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.copyFileSync(`${ASSETS_PATH}/complaint_1.pdf`, `${rootDir}/a/complaint_1.pdf`);
    fs.copyFileSync(`${ASSETS_PATH}/academic_article_1.pdf`, `${rootDir}/academic_article_1.pdf`);
    process.env.VIEWER_21_DATA_DIR = appDataDir;
  });

  afterAll(() => {
    if (dataDirBefore === undefined) delete process.env.VIEWER_21_DATA_DIR;
    else process.env.VIEWER_21_DATA_DIR = dataDirBefore;
    process.exitCode = exitCodeBefore;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    output = '';
    errors = '';
    console.log = (...args) => { output += `${args.join(' ')}\n`; };
    console.error = (...args) => { errors += `${args.join(' ')}\n`; };
    process.exitCode = 0;
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
  });

  it('reads nothing, and names init, for a folder that keeps no details', async () => {
    await detailsGetCLI(rootDir, 'academic_article_1.pdf');
    expect(errors, 'the read says where details would have to be set up').toBe(`${rootDir} is not inside a document library that keeps details. Run \`scribe details init <root>\` on its root folder first.\n`);
    expect(process.exitCode, 'and fails').toBe(1);
    expect(fs.existsSync(`${rootDir}/.scribe`), 'without writing into the folder').toBe(false);
  });

  it('init --beside writes an empty details file beside the documents, and a subfolder cannot become a second root', async () => {
    await detailsInitCLI(rootDir, { beside: true });
    expect(errors, 'init succeeds').toBe('');
    expect(output, 'init reports the root and the file').toBe(`Initialized: ${realRoot()}\nDetails beside the documents: ${path.join(realRoot(), '.scribe', 'docs', 'details.json')}\n`);
    expect([readDetails().fields.map((f) => f.key), readDetails().docs], 'the file holds the starter fields and no record').toEqual([STARTER_KEYS, {}]);
    await detailsInitCLI(`${rootDir}/a`, {});
    expect(errors, 'a subfolder of a root is refused as a root of its own').toBe(`${path.join(realRoot(), 'a')} is inside ${realRoot()}, which already keeps the details of every document under it.\n`);
    expect(process.exitCode).toBe(1);
  });

  it('set records fields that get reads back, parsing names and leaving the type\'s choices unchanged, and refuses a value a field cannot hold', async () => {
    await detailsSetCLI(rootDir, `${rootDir}/a/complaint_1.pdf`, ['title=Complaint', 'authors=Doe, Jane; org:Acme Corp', 'date=2024-07', 'type=Court filing', 'tags+=civil']);
    expect(errors, 'set succeeds').toBe('');
    expect(output, 'set reports the document by its key and the file written').toBe(`Set 5 fields on a/complaint_1.pdf (${path.join(realRoot(), '.scribe', 'docs', 'details.json')}).\n`);
    output = '';
    await detailsGetCLI(rootDir, 'a/complaint_1.pdf');
    expect(JSON.parse(output), 'get reads the record back, a comma splitting a person\'s name and org: marking an organization').toEqual({ root: realRoot(), key: 'a/complaint_1.pdf', details: complaint });
    output = '';
    await detailsFieldsCLI(rootDir, { format: 'json' });
    expect(JSON.parse(output).fields.find((f) => f.key === 'type').choices, 'a type outside the list is recorded without joining the field\'s choices')
      .toEqual(['Book', 'Book section', 'Journal article', 'Working paper', 'Government report', 'Industry report', 'Online article', 'Court opinion', 'Expert report']);
    await detailsSetCLI(rootDir, 'a/complaint_1.pdf', ['tags-=civil', 'tags+=state; appeal']);
    expect(readDetails().docs['a/complaint_1.pdf'].tags, '-= removes from a list and += adds to it, several values at once').toEqual(['state', 'appeal']);
    await detailsSetCLI(rootDir, 'a/complaint_1.pdf', ['date=July 2024']);
    expect(errors, 'a date in another form is refused').toBe('Date must be a date as YYYY, YYYY-MM or YYYY-MM-DD, not "July 2024".\n');
    expect(readDetails().docs['a/complaint_1.pdf'].date, 'and the record is unchanged').toBe('2024-07');
    errors = '';
    await detailsSetCLI(rootDir, 'a/complaint_1.pdf', ['pages=12']);
    expect(errors, 'a key that is not a field is refused, naming the fields').toBe('"pages" is not a field of this document library. Its fields: title, authors, date, type, publication, tags.\n');
  });

  it('list filters by where and prints a table, JSON or CSV, for the root or a subfolder', async () => {
    await detailsSetCLI(rootDir, 'academic_article_1.pdf', ['title=Article', 'date=2007', 'type=Journal article']);
    output = '';
    await detailsListCLI(rootDir, { where: ['date>=2010'], format: 'json' });
    expect(JSON.parse(output), 'a date clause compares at the precision given and JSON carries the records').toEqual({
      root: realRoot(), docs: { 'a/complaint_1.pdf': { ...complaint, tags: ['state', 'appeal'] } },
    });
    output = '';
    await detailsListCLI(rootDir, { where: ['type=Journal article'], format: 'csv', columns: 'title,date' });
    expect(output, 'CSV takes the columns asked for').toBe('path,title,date\n"academic_article_1.pdf","Article","2007"\n');
    output = '';
    await detailsListCLI(rootDir, { where: [], format: 'table', columns: 'title' });
    expect(output, 'the table lists every document, keys in order').toBe('path                    title\na/complaint_1.pdf       Complaint\nacademic_article_1.pdf  Article\n');
    output = '';
    await detailsListCLI(`${rootDir}/a`, { where: [], format: 'json' });
    expect(Object.keys(JSON.parse(output).docs), 'a subfolder lists its own documents alone').toEqual(['a/complaint_1.pdf']);
    output = '';
    await detailsListCLI(rootDir, { where: ['authors~=acme', 'tags=appeal'], format: 'json' });
    expect(Object.keys(JSON.parse(output).docs), '~= matches part of a name and = matches one of several tags').toEqual(['a/complaint_1.pdf']);
    await detailsListCLI(rootDir, { where: ['date 2010'], format: 'table' });
    expect(errors, 'a clause without an operator is refused').toBe('Cannot read the condition "date 2010". Write it as field=value, field!=value, field>=value, field<=value, field>value, field<value or field~=text.\n');
  });

  it('verify fills in the hashes, follows a moved file by its bytes and reports a file that is gone, which prune drops', async () => {
    await detailsVerifyCLI(rootDir);
    expect(output, 'verify reports the hashes it filled in').toBe('2 records · 2 hashes filled in · 0 moved · 0 without a document\n');
    expect([readDetails().docs['a/complaint_1.pdf'].hash, readDetails().docs['academic_article_1.pdf'].hash], 'each record carries the first 16 hex characters of its file\'s SHA-256').toEqual([COMPLAINT_HASH, ARTICLE_HASH]);
    fs.mkdirSync(`${rootDir}/b`);
    fs.renameSync(`${rootDir}/a/complaint_1.pdf`, `${rootDir}/b/complaint_1.pdf`);
    output = '';
    await detailsListCLI(rootDir, { where: [], format: 'json', orphans: true });
    expect(Object.keys(JSON.parse(output).docs), 'before verify, the moved file\'s record is listed as without its document').toEqual(['a/complaint_1.pdf']);
    output = '';
    await detailsVerifyCLI(rootDir);
    expect(output, 'verify moves the record to the path that holds the same bytes').toBe('2 records · 0 hashes filled in · 1 moved · 0 without a document\nmoved: a/complaint_1.pdf → b/complaint_1.pdf\n');
    expect(readDetails().docs['b/complaint_1.pdf'], 'the record keeps its values at the new key').toEqual({
      ...complaint, hash: COMPLAINT_HASH, tags: ['state', 'appeal'],
    });
    fs.rmSync(`${rootDir}/academic_article_1.pdf`);
    output = '';
    await detailsVerifyCLI(rootDir);
    expect(output, 'a record whose file is gone is reported and kept').toBe('2 records · 0 hashes filled in · 0 moved · 1 without a document (scribe details prune drops them)\ngone: academic_article_1.pdf\n');
    output = '';
    await detailsPruneCLI(rootDir);
    expect(output, 'prune reports what it dropped').toBe('Dropped 1 record without a document.\ndropped: academic_article_1.pdf\n');
    expect(Object.keys(readDetails().docs), 'and the file keeps the rest').toEqual(['b/complaint_1.pdf']);
  });

  it('two writers sharing the file keep each other\'s changes', async () => {
    const location = await locateDetails(rootDir);
    const first = openDetails(/** @type {NonNullable<typeof location>} */ (location));
    const second = openDetails(/** @type {NonNullable<typeof location>} */ (location));
    await first.load();
    await second.load();
    first.set('b/complaint_1.pdf', 'publication', 'Reporter');
    second.set('b/complaint_1.pdf', 'tags', ['merged']);
    await second.save();
    await first.save();
    expect(readDetails().docs['b/complaint_1.pdf'], 'the later save keeps the field the earlier one set').toEqual({
      ...complaint, hash: COMPLAINT_HASH, publication: 'Reporter', tags: ['merged'],
    });
  });

  it('a folder the app never opened keeps its details in the app\'s saved-work directory, found through its record and then through the shell\'s mirror', async () => {
    const appRoot = `${tmpDir}/details-app-root`;
    fs.mkdirSync(appRoot);
    fs.copyFileSync(`${ASSETS_PATH}/academic_article_1.pdf`, `${appRoot}/academic_article_1.pdf`);
    const realAppRoot = fs.realpathSync.native(appRoot);
    await detailsSetCLI(appRoot, `${appRoot}/academic_article_1.pdf`, ['title=In the app']);
    expect(errors, 'a set that names a root the app never opened creates its store').toBe('');
    const savedWork = `${appDataDir}/saved-work`;
    const ids = fs.readdirSync(savedWork);
    expect([ids.length, /^[0-9a-f]{16}$/.test(ids[0])], 'under a fresh 16-hex id').toEqual([1, true]);
    expect(fs.readdirSync(`${savedWork}/${ids[0]}`).sort(), 'the directory holds the details and the folder\'s record').toEqual(['details.json', 'folder.json']);
    expect(JSON.parse(fs.readFileSync(`${savedWork}/${ids[0]}/folder.json`, 'utf8')), 'the record names the folder by its real path, never opened').toEqual({ name: 'details-app-root', path: realAppRoot, lastOpened: 0 });
    expect(fs.existsSync(`${appRoot}/.scribe`), 'nothing is written into the folder').toBe(false);
    output = '';
    await detailsGetCLI(`${appRoot}/academic_article_1.pdf`, 'academic_article_1.pdf');
    expect(JSON.parse(output), 'a read from a file inside the folder finds the record through folder.json').toEqual({ root: realAppRoot, key: 'academic_article_1.pdf', details: { title: 'In the app' } });
    fs.writeFileSync(`${appDataDir}/folders.json`, JSON.stringify({ 2222222222222222: realAppRoot }));
    output = '';
    await detailsGetCLI(appRoot, 'academic_article_1.pdf');
    expect(JSON.parse(output).details, 'the mirror\'s id has no details yet').toEqual({});
    await detailsSetCLI(appRoot, 'academic_article_1.pdf', ['title=Bound']);
    expect(JSON.parse(fs.readFileSync(`${savedWork}/2222222222222222/details.json`, 'utf8')).docs, 'a write lands under the id the mirror gives').toEqual({ 'academic_article_1.pdf': { title: 'Bound' } });
    await detailsInitCLI(appRoot, { beside: true });
    expect(errors, 'init --beside is refused where the app keeps the folder\'s details in the app').toBe(`${realAppRoot} already keeps its details in the app. Choose "Beside the documents" under Library Storage in the app to move them.\n`);
    expect(JSON.parse(fs.readFileSync(`${savedWork}/2222222222222222/folder.json`, 'utf8')), 'a directory the mirror led to gets the folder\'s record when the first write makes it').toEqual({ name: 'details-app-root', path: realAppRoot, lastOpened: 0 });
  });

  it('a record on a file that is not a PDF is kept by list, verify and prune, and goes only when the file does', async () => {
    fs.copyFileSync(`${ASSETS_PATH}/simple.png`, `${rootDir}/exhibit-1.png`);
    await detailsSetCLI(rootDir, 'exhibit-1.png', ['title=Exhibit one']);
    expect(errors, 'set accepts a file of another kind').toBe('');
    output = '';
    await detailsListCLI(rootDir, { where: [], format: 'json', orphans: true });
    expect(JSON.parse(output).docs, 'a present file of another kind is not listed as without its document').toEqual({});
    output = '';
    await detailsVerifyCLI(rootDir);
    expect(output, 'verify hashes it and reports nothing gone').toBe('2 records · 1 hash filled in · 0 moved · 0 without a document\n');
    expect(readDetails().docs['exhibit-1.png'], 'the record carries the file\'s hash').toEqual({ hash: 'c41b917ecafe5db6', title: 'Exhibit one' });
    output = '';
    await detailsPruneCLI(rootDir);
    expect(output, 'prune drops nothing while the file exists').toBe('Dropped 0 records without a document.\n');
    fs.rmSync(`${rootDir}/exhibit-1.png`);
    output = '';
    await detailsVerifyCLI(rootDir);
    expect(output, 'once the file is gone, verify reports its record').toBe('2 records · 0 hashes filled in · 0 moved · 1 without a document (scribe details prune drops them)\ngone: exhibit-1.png\n');
    output = '';
    await detailsPruneCLI(rootDir);
    expect(output, 'and prune drops it').toBe('Dropped 1 record without a document.\ndropped: exhibit-1.png\n');
    expect(Object.keys(readDetails().docs), 'the PDF\'s record stays').toEqual(['b/complaint_1.pdf']);
  });

  it('verify follows two records whose files share their bytes to distinct files in path order, so prune drops neither', async () => {
    fs.mkdirSync(`${rootDir}/dup`);
    fs.copyFileSync(`${ASSETS_PATH}/complaint_1.pdf`, `${rootDir}/dup/one.pdf`);
    fs.copyFileSync(`${ASSETS_PATH}/complaint_1.pdf`, `${rootDir}/dup/two.pdf`);
    await detailsSetCLI(rootDir, 'dup/one.pdf', ['title=One']);
    await detailsSetCLI(rootDir, 'dup/two.pdf', ['title=Two']);
    output = '';
    await detailsVerifyCLI(rootDir);
    expect(output, 'verify hashes both copies').toBe('3 records · 2 hashes filled in · 0 moved · 0 without a document\n');
    fs.renameSync(`${rootDir}/dup`, `${rootDir}/moved`);
    output = '';
    await detailsVerifyCLI(rootDir);
    expect(output, 'each record moves to the first unrecorded file in path order that holds its bytes, the next taking the next')
      .toBe('3 records · 0 hashes filled in · 2 moved · 0 without a document\nmoved: dup/one.pdf → moved/one.pdf\nmoved: dup/two.pdf → moved/two.pdf\n');
    expect([readDetails().docs['moved/one.pdf'], readDetails().docs['moved/two.pdf']], 'both records stand at their new keys').toEqual([{ hash: COMPLAINT_HASH, title: 'One' }, { hash: COMPLAINT_HASH, title: 'Two' }]);
    output = '';
    await detailsPruneCLI(rootDir);
    expect(output, 'prune drops no record whose bytes are still in the folder').toBe('Dropped 0 records without a document.\n');
  });
});
