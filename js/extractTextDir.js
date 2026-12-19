
import { IMAGE_EXTENSIONS } from './import/import.js';

const supportedExtensions = new Set(['.pdf', ...IMAGE_EXTENSIONS.map((ext) => `.${ext}`)]);

// Each output file's extension is its format's name.
const FORMATS = ['pdf', 'hocr', 'docx', 'xlsx', 'txt', 'html', 'md', 'scribe', 'json'];
const FORMAT_ALIASES = { text: 'txt', 'scribe.json': 'json' };

/**
 * Normalize a `format` option (single name, comma-separated list, or array) into deduplicated format names.
 * Maps `text` to `txt` and `scribe.json` to `json`, and throws on unknown formats.
 * @param {string|Array<string>} [format='txt']
 * @returns {Array<string>}
 */
export function normalizeFormats(format = 'txt') {
  const names = (Array.isArray(format) ? format : String(format).split(',')).map((name) => name.trim()).filter(Boolean);
  const formats = [];
  for (const name of names) {
    const resolved = FORMAT_ALIASES[name] || name;
    if (!FORMATS.includes(resolved)) throw new Error(`Unknown format '${name}'. Formats: ${FORMATS.join(', ')}; ${Object.keys(FORMAT_ALIASES).join(' and ')} are also accepted.`);
    if (!formats.includes(resolved)) formats.push(resolved);
  }
  if (formats.length === 0) throw new Error(`No format given. Formats: ${FORMATS.join(', ')}.`);
  return formats;
}

/**
 * Stream supported file paths under `inputDir`, optionally recursing into subdirectories.
 * Uses a manual directory queue (one non-recursive `opendir` per directory) so it is stable on the Node 20 floor and never materializes the whole listing.
 * The input directory failing to open is a real error. An unreadable subdirectory is skipped.
 * @param {typeof import('node:fs')} fs
 * @param {typeof import('node:path')} path
 * @param {string} inputDir
 * @param {boolean} recursive
 */
async function* walkFiles(fs, path, inputDir, recursive) {
  const dirQueue = [inputDir];
  let isRoot = true;
  while (dirQueue.length > 0) {
    const dir = dirQueue.shift();
    let handle;
    try {
      handle = await fs.promises.opendir(dir);
    } catch (err) {
      if (isRoot) throw err;
      isRoot = false;
      continue;
    }
    isRoot = false;
    for await (const entry of handle) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) dirQueue.push(full);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && supportedExtensions.has(path.extname(entry.name).toLowerCase())) {
        yield full;
      }
    }
  }
}

/**
 * Extract existing text without OCR from each supported file in a directory, yielding one result per file.
 * Node.js only.
 * Results arrive in completion order.
 * A failing file sets `error` without aborting the batch.
 * The call throws before reading any input if an initial worker fails to start.
 * If all workers die mid-batch and cannot be replaced, remaining inputs yield an error with `name` set to `NotAttempted`.
 * @param {string} inputDir
 * @param {Object} [options]
 * @param {string|Array<string>} [options.format='txt'] - Format name, comma-separated list, or array of format names.
 *    Accepted formats are `pdf`, `hocr`, `docx`, `xlsx`, `txt`, `html`, `md`, `scribe` (gzipped), and `json` (uncompressed), plus aliases `text` and `scribe.json`.
 *    When passed as an array, or as a string naming more than one format, each yielded result uses `texts` and `outputPaths` (keyed by format) instead of `text` and `outputPath`.
 * @param {boolean} [options.recursive=false]
 * @param {number} [options.workers=4]
 * @param {boolean} [options.reflow=true] - Combine lines into paragraphs.
 * @param {boolean} [options.lineNumbers=false] - Prefix each line with `page:line` (txt only).
 * @param {boolean} [options.charBoxes=false] - Include per-character bounding boxes in `scribe` and `json` output.
 * @param {string} [options.outputDir] - Output directory used to populate the output paths and skip inputs whose output matches `inputPath` or already exists when `!overwrite`.
 *    With several formats an input is skipped as `exists` only when every format's output exists, and only the missing formats are exported.
 * @param {boolean} [options.overwrite=false]
 * @param {boolean} [options.skipImageBased=false] - Skip PDFs with no usable text or OCR layer (`pdfType === 'image'`).
 * @param {boolean} [writeOutput=false] - Write each export directly to its output path and omit `text`/`texts` from yielded results.
 *    Requires `options.outputDir`.
 * @yields {{ inputPath: string, text?: (string|ArrayBuffer|Uint8Array), texts?: Object<string, string|ArrayBuffer|Uint8Array>, error?: { name?: string, message: string, code?: string },
 *    skipReason?: ('exists'|'sameAsInput'|'imageBased'), outputPath?: string, outputPaths?: Object<string, string> }}
 */
export async function* extractTextDirIter(inputDir, options = {}, writeOutput = false) {
  const fs = (await import('node:fs')).default;
  const path = (await import('node:path')).default;
  // Not `Worker`: a bundler treats any `new Worker(new URL(...))` as a browser worker to bundle, and this one is Node-only.
  const { Worker: WorkerNode } = await import('node:worker_threads');

  const formats = normalizeFormats(options.format);
  const listForm = Array.isArray(options.format) || formats.length > 1;
  const workerCount = Math.max(1, Number(options.workers) || 4);
  const workerData = {
    formats,
    reflow: options.reflow,
    lineNumbers: options.lineNumbers,
    charBoxes: options.charBoxes,
    skipImageBased: options.skipImageBased,
  };

  const { outputDir } = options;
  const overwrite = !!options.overwrite;

  const spawnWorker = () => {
    const worker = new WorkerNode(new URL('./worker/extractTextDirWorker.js', import.meta.url), { workerData });
    const state = { worker, dead: false, inflight: null, jobs: 0 };
    const settle = (msg) => {
      const cb = state.inflight;
      state.inflight = null;
      if (cb) cb(msg);
    };
    let ready = false;
    state.ready = new Promise((resolve, reject) => {
      worker.on('message', (msg) => {
        if (msg && msg.type === 'ready') { ready = true; resolve(state); return; }
        settle(msg);
      });
      worker.on('error', (err) => {
        state.dead = true;
        if (!ready) reject(err);
        settle({ ok: false, error: { name: err?.name || 'WorkerError', message: String(err?.message ?? err), code: err?.code } });
      });
      worker.on('exit', (code) => {
        state.dead = true;
        if (!ready) reject(new Error(`Text extraction worker exited with code ${code} before it was ready`));
        settle({ ok: false, error: { name: 'WorkerExit', message: 'Worker exited unexpectedly' } });
      });
    });
    // A worker terminated before it is ready rejects `ready` whether or not anything awaits it, as when a sibling's constructor throws first.
    state.ready.catch(() => {});
    state.run = (inputPath, pairs) => new Promise((res) => {
      if (state.dead) { res({ ok: false, error: { name: 'WorkerDead', message: 'Worker no longer available' } }); return; }
      state.jobs += 1;
      state.inflight = res;
      worker.postMessage({ inputPath, pairs });
    });
    state.terminate = () => worker.terminate();
    return state;
  };

  const workers = [];
  let closing = false;
  try {
    // Built inside the `try`, so a constructor that throws, as the OS does at its thread limit, leaves no started worker behind.
    for (let i = 0; i < workerCount; i++) workers.push(spawnWorker());
    await Promise.all(workers.map((s) => s.ready));

    // Serialize access to the shared file generator: concurrent `.next()` on one async generator is unsafe, so each runner's pull is chained after the previous one.
    const fileGen = walkFiles(fs, path, inputDir, !!options.recursive);
    const handBack = [];
    let genChain = Promise.resolve();
    const nextPath = () => {
      const pull = genChain.then(() => (handBack.length ? { done: false, value: handBack.shift() } : fileGen.next()));
      genChain = pull.then(() => undefined, () => undefined);
      return pull;
    };

    // Results channel drained by the loop below.
    const buffer = [];
    let notify = null;
    const wake = () => { if (notify) { const n = notify; notify = null; n(); } };
    const push = (item) => { buffer.push(item); wake(); };
    const waitForItem = () => new Promise((resolve) => { notify = resolve; });

    let done = false;
    let walkError = null;
    let cause = null;
    const createdDirs = new Set();
    const runner = async (first) => {
      let state = first;
      while (!closing) {
        if (state && state.dead) {
          // A worker that handled no document is not replaced, so the number of replacements never exceeds the number of inputs.
          if (state.jobs === 0) { cause ??= 'a worker exited before taking its first document'; return; }
          try {
            const fresh = spawnWorker();
            workers[workers.indexOf(state)] = fresh;
            state = fresh;
            await fresh.ready;
          } catch (err) {
            if (!closing) cause ??= err?.message ?? String(err);
            return;
          }
        }
        const next = await nextPath();
        if (next.done) return;
        const inputPath = next.value;
        // Checked before the directory is created, so an input nobody attempts leaves no empty directory behind.
        if (state && state.dead) { handBack.push(inputPath); continue; }
        let outputPaths;
        let pairs = formats.map((format) => ({ format }));
        if (outputDir) {
          const stem = path.relative(inputDir, inputPath).replace(/\.\w{1,6}$/i, '');
          outputPaths = Object.fromEntries(formats.map((format) => [format, path.join(outputDir, `${stem}.${format}`)]));
          // An output equal to its input would overwrite the source.
          if (Object.values(outputPaths).some((outPath) => path.resolve(outPath) === path.resolve(inputPath))) {
            push({ inputPath, outputPaths, skipReason: 'sameAsInput' });
            continue;
          }
          pairs = formats.filter((format) => overwrite || !fs.existsSync(outputPaths[format])).map((format) => ({ format, outPath: writeOutput ? outputPaths[format] : undefined }));
          if (pairs.length === 0) {
            push({ inputPath, outputPaths, skipReason: 'exists' });
            continue;
          }
        }
        if (!state) {
          push({ inputPath, outputPaths, error: { name: 'NotAttempted', message: `no extraction worker could be started (${cause})` } });
          continue;
        }
        if (writeOutput) {
          const outParent = path.dirname(pairs[0].outPath);
          if (!createdDirs.has(outParent)) {
            fs.mkdirSync(outParent, { recursive: true });
            createdDirs.add(outParent);
          }
        }
        const res = await state.run(inputPath, pairs);
        if (res.error?.name === 'WorkerDead') { handBack.push(inputPath); continue; }
        // download() writes to `<path>.partial` and renames on completion, which a worker killed mid-write never reaches.
        if (state.dead && writeOutput) for (const pair of pairs) fs.rmSync(`${pair.outPath}.partial`, { force: true });
        push({ inputPath, outputPaths, ...res });
      }
    };
    Promise.all(workers.map(runner)).then(async () => { if (!closing) await runner(null); }).then(
      () => { done = true; wake(); },
      (err) => { done = true; walkError = err; wake(); },
    );

    while (!done || buffer.length > 0) {
      if (buffer.length === 0) {
        await waitForItem();
        continue;
      }
      const item = buffer.shift();
      const paths = listForm ? { outputPaths: item.outputPaths } : { outputPath: item.outputPaths?.[formats[0]] };
      if (item.error) {
        yield { inputPath: item.inputPath, error: item.error, ...paths };
      } else if (item.skipReason) {
        yield { inputPath: item.inputPath, skipReason: item.skipReason, ...paths };
      } else if (listForm) {
        yield { inputPath: item.inputPath, texts: item.texts, ...paths };
      } else {
        yield { inputPath: item.inputPath, text: item.texts?.[formats[0]], ...paths };
      }
    }
    if (walkError) throw walkError;
  } finally {
    closing = true;
    await Promise.all(workers.map((s) => s.terminate()));
  }
}

/**
 * Extract each document's existing text (no OCR) from a directory and write one output file per input and format, mirroring the input tree under `outputDir`.
 * Node.js only.
 * Files that fail to parse are skipped (never fatal).
 * The call throws before reading any input if an initial worker fails to start.
 * If all workers die mid-batch and cannot be replaced, remaining inputs are counted in `notAttempted` and listed in `failures` with `error.name` set to `NotAttempted`.
 * A document that parses to no text still produces a (possibly empty) output file.
 *
 * A file is skipped when every requested format's output already exists (unless `overwrite`), or when writing would overwrite the input (`sameAsInput`).
 * It is also skipped when it is an image-based PDF and `skipImageBased` is set.
 * A document with some outputs missing is parsed once, and only the missing formats are written.
 *
 * @param {string} inputDir - Directory to read input files from.
 * @param {string} outputDir - Directory to write output files into (mirrors the input tree).
 * @param {Parameters<typeof extractTextDirIter>[1] & { onProgress?: (p: { inputPath: string, ok: boolean, extracted: number, skipped: number }) => void }} [options]
 *    `onProgress`, if given, is called after each file with the running counts (its `skipped` is the total of every skip reason, never-attempted inputs included).
 * @returns {Promise<{ extracted: number, skipped: number, skippedExisting: number, skippedImageBased: number, sameAsInput: number, notAttempted: number,
 * failures: Array<{ inputPath: string, error: { name?: string, message: string, code?: string } }> }>}
 *    `skipped` counts only parse failures, separate from the other skip counters.
 */
export async function extractTextDir(inputDir, outputDir, options = {}) {
  const onProgress = options.onProgress;

  const summary = {
    extracted: 0, skipped: 0, skippedExisting: 0, skippedImageBased: 0, sameAsInput: 0, notAttempted: 0, failures: [],
  };

  // The iterator resolves each output path and skips existing/colliding inputs before any worker parses them, so `outputDir` must be passed through.
  for await (const result of extractTextDirIter(inputDir, { ...options, outputDir }, true)) {
    if (result.error?.name === 'NotAttempted') {
      summary.notAttempted += 1;
      summary.failures.push({ inputPath: result.inputPath, error: result.error });
    } else if (result.error) {
      summary.skipped += 1;
      summary.failures.push({ inputPath: result.inputPath, error: result.error });
    } else if (result.skipReason === 'sameAsInput') {
      summary.sameAsInput += 1;
      summary.failures.push({ inputPath: result.inputPath, error: { name: 'OutputCollision', message: 'output path is the same as the input; refusing to overwrite the source' } });
    } else if (result.skipReason === 'exists') {
      summary.skippedExisting += 1;
    } else if (result.skipReason === 'imageBased') {
      summary.skippedImageBased += 1;
    } else {
      summary.extracted += 1;
    }
    if (onProgress) {
      onProgress({
        inputPath: result.inputPath,
        ok: !result.error && !result.skipReason,
        extracted: summary.extracted,
        skipped: summary.skipped + summary.skippedExisting + summary.skippedImageBased + summary.sameAsInput + summary.notAttempted,
      });
    }
  }

  return summary;
}
