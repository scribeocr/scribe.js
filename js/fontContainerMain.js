import {
  checkMultiFontMode,
  FontContainerFont,
  GlobalFonts,
  loadFont,
  loadFontsFromSource,
  loadOpentype,
  unregisterFontFacesMatching,
} from './containers/fontContainer.js';
import { opt } from './containers/app.js';
import { ca } from './canvasAdapter.js';
import { gs } from './generalWorkerMain.js';

/** @typedef {import('./containers/fontContainer.js').DocFonts} DocFonts */
/** @typedef {import('./containers/scribeDoc.js').ScribeDoc} ScribeDoc */

/**
 * The built-in font load in flight, if any.
 * @type {?{glyphSet: 'latin'|'all', promise: Promise<void>}}
 */
let loadBuiltInFontsRawInFlight = null;

// Which built-in glyph set ('latin'|'all') is currently loaded into the process-wide `GlobalFonts.raw`.
// This is global state (the built-in fonts are shared across documents), not per-document.
/** @type {?('latin'|'all')} */
let loadedGlyphSet = null;

// Both glyph sets register their faces under the same names, so each load registers after the one before it.
let registering = Promise.resolve();

/**
 * Cached promise for the `all`-set face with the most characters.
 * @type {?ReturnType<typeof loadOpentype>}
 */
let largestFace = null;

/**
 * Load all raw (unoptimized) fonts.  This function is where font file names are hard-coded.
 * @param {('latin'|'all')} [glyphSet='latin'] - The set of glyphs to load.  'latin' includes only Latin characters, while 'all' includes Latin, Greek, and Cyrillic characters.
 *    This parameter does not matter for Node.js, which loads a `.ttf` version of the `all` set, regardless of this option.
 */
export async function loadBuiltInFontsRaw(glyphSet = 'latin') {
  // Check in-flight loads before the early-return check below, because loadBuiltInFontsRawInner updates GlobalFonts.raw and loadedGlyphSet before worker sync finishes.
  if (loadBuiltInFontsRawInFlight
    && (loadBuiltInFontsRawInFlight.glyphSet === glyphSet
      || loadBuiltInFontsRawInFlight.glyphSet === 'all' && glyphSet === 'latin'
        && !(GlobalFonts.raw && loadedGlyphSet === 'latin' && gs.loadedBuiltInFontsRawWorker))) {
    return loadBuiltInFontsRawInFlight.promise;
  }

  // Return early if the font set is already loaded, or a superset of the requested set is loaded.
  if (GlobalFonts.raw && (loadedGlyphSet === glyphSet
    || loadedGlyphSet === 'all' && glyphSet === 'latin')) {
    // A worker pool started after this font load, or restarted after a terminate, never received these fonts.
    // The test is on `schedulerReady` because Node's init assigns `schedulerInner` only after an awaited import.
    if (gs.schedulerReady && !gs.loadedBuiltInFontsRawWorker) await syncBuiltInFontsToWorkers();
    return;
  }

  const inFlight = { glyphSet, promise: /** @type {Promise<void>} */ (Promise.resolve()) };
  inFlight.promise = loadBuiltInFontsRawInner(glyphSet).finally(() => {
    if (loadBuiltInFontsRawInFlight === inFlight) loadBuiltInFontsRawInFlight = null;
  });
  loadBuiltInFontsRawInFlight = inFlight;
  return inFlight.promise;
}

/**
 * Ensure the built-in glyph set covers characters in `text` that the `all` set supports.
 * Rebuilds `doc.fonts.opt` when it was built from an older raw font set.
 * Download failures leave the current glyph set in place so later calls can retry.
 * @param {Iterable<string>} text
 * @param {ScribeDoc} doc
 * @returns {Promise<boolean>} Whether the raw or optimized fonts changed during the call.
 */
export async function ensureGlyphSetForText(text, doc) {
  const { fonts } = doc;
  const rawBefore = GlobalFonts.raw;
  const optBefore = fonts.opt;
  await loadBuiltInFontsRaw();
  if (loadedGlyphSet === 'latin') {
    // Every face in the `latin` set has the same cmap, so checking NimbusRoman covers the whole set.
    const latinFace = GlobalFonts.raw?.NimbusRoman?.normal?.opentype;
    const missing = [...new Set(text)].filter((ch) => ch.charCodeAt(0) > 32 && latinFace?.charToGlyphIndex(ch) === 0);
    if (missing.length > 0) {
      try {
        if (!largestFace) largestFace = loadOpentype(new URL('../fonts/all/URWGothicBook-Regular.woff', import.meta.url).href);
        const face = await largestFace;
        if (missing.some((ch) => face.charToGlyphIndex(ch) > 0)) await loadBuiltInFontsRaw('all');
      } catch (err) {
        largestFace = null;
        if (err?.name === 'WorkerTerminatedError') throw err;
        console.error('The larger glyph set could not be loaded:', err);
      }
    }
  }
  if (fonts.opt && fonts.optSource !== GlobalFonts.raw) {
    if (!fonts.refitting) {
      const raw = /** @type {FontContainer} */ (GlobalFonts.raw);
      const stale = fonts.opt;
      fonts.refitting = (async () => {
        const remade = await optimizeFontContainerAll(raw, fonts.state.charMetrics, fonts.id);
        if (fonts.opt !== stale) return;
        fonts.opt = remade;
        fonts.optSource = raw;
        await syncToWorkers(fonts);
      })().finally(() => { fonts.refitting = null; });
    }
    await fonts.refitting;
  }
  return GlobalFonts.raw !== rawBefore || fonts.opt !== optBefore;
}

/**
 * @param {'latin'|'all'} glyphSet
 */
async function loadBuiltInFontsRawInner(glyphSet) {
  // Note: this function is intentionally verbose, and should not be refactored to generate the paths dynamically.
  // Build systems will not be able to resolve the paths if they are generated dynamically.
  let /** @type {Promise<ArrayBuffer>} */carlitoNormal;
  let /** @type {Promise<ArrayBuffer>} */carlitoItalic;
  let /** @type {Promise<ArrayBuffer>} */carlitoBold;
  let /** @type {Promise<ArrayBuffer>} */carlitoBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */centuryNormal;
  let /** @type {Promise<ArrayBuffer>} */centuryItalic;
  let /** @type {Promise<ArrayBuffer>} */centuryBold;
  let /** @type {Promise<ArrayBuffer>} */centuryBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */garamondNormal;
  let /** @type {Promise<ArrayBuffer>} */garamondItalic;
  let /** @type {Promise<ArrayBuffer>} */garamondBold;
  let /** @type {Promise<ArrayBuffer>} */garamondBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */palatinoNormal;
  let /** @type {Promise<ArrayBuffer>} */palatinoItalic;
  let /** @type {Promise<ArrayBuffer>} */palatinoBold;
  let /** @type {Promise<ArrayBuffer>} */palatinoBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */nimbusRomanNormal;
  let /** @type {Promise<ArrayBuffer>} */nimbusRomanItalic;
  let /** @type {Promise<ArrayBuffer>} */nimbusRomanBold;
  let /** @type {Promise<ArrayBuffer>} */nimbusRomanBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */nimbusSansNormal;
  let /** @type {Promise<ArrayBuffer>} */nimbusSansItalic;
  let /** @type {Promise<ArrayBuffer>} */nimbusSansBold;
  let /** @type {Promise<ArrayBuffer>} */nimbusSansBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */nimbusMonoNormal;
  let /** @type {Promise<ArrayBuffer>} */nimbusMonoItalic;
  let /** @type {Promise<ArrayBuffer>} */nimbusMonoBold;
  let /** @type {Promise<ArrayBuffer>} */nimbusMonoBoldItalic;
  let /** @type {Promise<ArrayBuffer>} */gothicNormal;
  let /** @type {Promise<ArrayBuffer>} */gothicItalic;
  let /** @type {Promise<ArrayBuffer>} */gothicBold;
  let /** @type {Promise<ArrayBuffer>} */gothicBoldItalic;
  if (typeof process === 'undefined') {
    if (glyphSet === 'latin') {
      carlitoNormal = fetch(new URL('../fonts/latin/Carlito-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      carlitoItalic = fetch(new URL('../fonts/latin/Carlito-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      carlitoBold = fetch(new URL('../fonts/latin/Carlito-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      carlitoBoldItalic = fetch(new URL('../fonts/latin/Carlito-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryNormal = fetch(new URL('../fonts/latin/Century-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryItalic = fetch(new URL('../fonts/latin/Century-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryBold = fetch(new URL('../fonts/latin/Century-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryBoldItalic = fetch(new URL('../fonts/latin/Century-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondNormal = fetch(new URL('../fonts/latin/Garamond-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondItalic = fetch(new URL('../fonts/latin/Garamond-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondBold = fetch(new URL('../fonts/latin/Garamond-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondBoldItalic = fetch(new URL('../fonts/latin/Garamond-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoNormal = fetch(new URL('../fonts/latin/Palatino-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoItalic = fetch(new URL('../fonts/latin/Palatino-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoBold = fetch(new URL('../fonts/latin/Palatino-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoBoldItalic = fetch(new URL('../fonts/latin/Palatino-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanNormal = fetch(new URL('../fonts/latin/NimbusRoman-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanItalic = fetch(new URL('../fonts/latin/NimbusRoman-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanBold = fetch(new URL('../fonts/latin/NimbusRoman-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanBoldItalic = fetch(new URL('../fonts/latin/NimbusRoman-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansNormal = fetch(new URL('../fonts/latin/NimbusSans-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansItalic = fetch(new URL('../fonts/latin/NimbusSans-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansBold = fetch(new URL('../fonts/latin/NimbusSans-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansBoldItalic = fetch(new URL('../fonts/latin/NimbusSans-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoNormal = fetch(new URL('../fonts/latin/NimbusMono-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoItalic = fetch(new URL('../fonts/latin/NimbusMono-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoBold = fetch(new URL('../fonts/latin/NimbusMono-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoBoldItalic = fetch(new URL('../fonts/latin/NimbusMono-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicNormal = fetch(new URL('../fonts/latin/URWGothicBook-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicItalic = fetch(new URL('../fonts/latin/URWGothicBook-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicBold = fetch(new URL('../fonts/latin/URWGothicBook-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicBoldItalic = fetch(new URL('../fonts/latin/URWGothicBook-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
    } else {
      carlitoNormal = fetch(new URL('../fonts/all/Carlito-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      carlitoItalic = fetch(new URL('../fonts/all/Carlito-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      carlitoBold = fetch(new URL('../fonts/all/Carlito-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      carlitoBoldItalic = fetch(new URL('../fonts/all/Carlito-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryNormal = fetch(new URL('../fonts/all/Century-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryItalic = fetch(new URL('../fonts/all/Century-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryBold = fetch(new URL('../fonts/all/Century-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      centuryBoldItalic = fetch(new URL('../fonts/all/Century-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondNormal = fetch(new URL('../fonts/all/Garamond-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondItalic = fetch(new URL('../fonts/all/Garamond-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondBold = fetch(new URL('../fonts/all/Garamond-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      garamondBoldItalic = fetch(new URL('../fonts/all/Garamond-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoNormal = fetch(new URL('../fonts/all/Palatino-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoItalic = fetch(new URL('../fonts/all/Palatino-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoBold = fetch(new URL('../fonts/all/Palatino-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      palatinoBoldItalic = fetch(new URL('../fonts/all/Palatino-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanNormal = fetch(new URL('../fonts/all/NimbusRoman-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanItalic = fetch(new URL('../fonts/all/NimbusRoman-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanBold = fetch(new URL('../fonts/all/NimbusRoman-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusRomanBoldItalic = fetch(new URL('../fonts/all/NimbusRoman-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansNormal = fetch(new URL('../fonts/all/NimbusSans-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansItalic = fetch(new URL('../fonts/all/NimbusSans-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansBold = fetch(new URL('../fonts/all/NimbusSans-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusSansBoldItalic = fetch(new URL('../fonts/all/NimbusSans-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoNormal = fetch(new URL('../fonts/all/NimbusMono-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoItalic = fetch(new URL('../fonts/all/NimbusMono-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoBold = fetch(new URL('../fonts/all/NimbusMono-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      nimbusMonoBoldItalic = fetch(new URL('../fonts/all/NimbusMono-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicNormal = fetch(new URL('../fonts/all/URWGothicBook-Regular.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicItalic = fetch(new URL('../fonts/all/URWGothicBook-Italic.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicBold = fetch(new URL('../fonts/all/URWGothicBook-Bold.woff', import.meta.url)).then((res) => res.arrayBuffer());
      gothicBoldItalic = fetch(new URL('../fonts/all/URWGothicBook-BoldItalic.woff', import.meta.url)).then((res) => res.arrayBuffer());
    }
  } else {
    const { readFile } = await import('node:fs/promises');
    carlitoNormal = readFile(new URL('../fonts/all/Carlito-Regular.woff', import.meta.url)).then((res) => res.buffer);
    carlitoItalic = readFile(new URL('../fonts/all/Carlito-Italic.woff', import.meta.url)).then((res) => res.buffer);
    carlitoBold = readFile(new URL('../fonts/all/Carlito-Bold.woff', import.meta.url)).then((res) => res.buffer);
    carlitoBoldItalic = readFile(new URL('../fonts/all/Carlito-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    centuryNormal = readFile(new URL('../fonts/all/Century-Regular.woff', import.meta.url)).then((res) => res.buffer);
    centuryItalic = readFile(new URL('../fonts/all/Century-Italic.woff', import.meta.url)).then((res) => res.buffer);
    centuryBold = readFile(new URL('../fonts/all/Century-Bold.woff', import.meta.url)).then((res) => res.buffer);
    centuryBoldItalic = readFile(new URL('../fonts/all/Century-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    garamondNormal = readFile(new URL('../fonts/all/Garamond-Regular.woff', import.meta.url)).then((res) => res.buffer);
    garamondItalic = readFile(new URL('../fonts/all/Garamond-Italic.woff', import.meta.url)).then((res) => res.buffer);
    garamondBold = readFile(new URL('../fonts/all/Garamond-Bold.woff', import.meta.url)).then((res) => res.buffer);
    garamondBoldItalic = readFile(new URL('../fonts/all/Garamond-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    palatinoNormal = readFile(new URL('../fonts/all/Palatino-Regular.woff', import.meta.url)).then((res) => res.buffer);
    palatinoItalic = readFile(new URL('../fonts/all/Palatino-Italic.woff', import.meta.url)).then((res) => res.buffer);
    palatinoBold = readFile(new URL('../fonts/all/Palatino-Bold.woff', import.meta.url)).then((res) => res.buffer);
    palatinoBoldItalic = readFile(new URL('../fonts/all/Palatino-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    nimbusRomanNormal = readFile(new URL('../fonts/all/NimbusRoman-Regular.woff', import.meta.url)).then((res) => res.buffer);
    nimbusRomanItalic = readFile(new URL('../fonts/all/NimbusRoman-Italic.woff', import.meta.url)).then((res) => res.buffer);
    nimbusRomanBold = readFile(new URL('../fonts/all/NimbusRoman-Bold.woff', import.meta.url)).then((res) => res.buffer);
    nimbusRomanBoldItalic = readFile(new URL('../fonts/all/NimbusRoman-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    nimbusSansNormal = readFile(new URL('../fonts/all/NimbusSans-Regular.woff', import.meta.url)).then((res) => res.buffer);
    nimbusSansItalic = readFile(new URL('../fonts/all/NimbusSans-Italic.woff', import.meta.url)).then((res) => res.buffer);
    nimbusSansBold = readFile(new URL('../fonts/all/NimbusSans-Bold.woff', import.meta.url)).then((res) => res.buffer);
    nimbusSansBoldItalic = readFile(new URL('../fonts/all/NimbusSans-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    nimbusMonoNormal = readFile(new URL('../fonts/all/NimbusMono-Regular.woff', import.meta.url)).then((res) => res.buffer);
    nimbusMonoItalic = readFile(new URL('../fonts/all/NimbusMono-Italic.woff', import.meta.url)).then((res) => res.buffer);
    nimbusMonoBold = readFile(new URL('../fonts/all/NimbusMono-Bold.woff', import.meta.url)).then((res) => res.buffer);
    nimbusMonoBoldItalic = readFile(new URL('../fonts/all/NimbusMono-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
    gothicNormal = readFile(new URL('../fonts/all/URWGothicBook-Regular.woff', import.meta.url)).then((res) => res.buffer);
    gothicItalic = readFile(new URL('../fonts/all/URWGothicBook-Italic.woff', import.meta.url)).then((res) => res.buffer);
    gothicBold = readFile(new URL('../fonts/all/URWGothicBook-Bold.woff', import.meta.url)).then((res) => res.buffer);
    gothicBoldItalic = readFile(new URL('../fonts/all/URWGothicBook-BoldItalic.woff', import.meta.url)).then((res) => res.buffer);
  }

  const srcObj = {
    Carlito: {
      normal: await carlitoNormal, italic: await carlitoItalic, bold: await carlitoBold, boldItalic: await carlitoBoldItalic,
    },
    Century: {
      normal: await centuryNormal, italic: await centuryItalic, bold: await centuryBold, boldItalic: await centuryBoldItalic,
    },
    Garamond: {
      normal: await garamondNormal, italic: await garamondItalic, bold: await garamondBold, boldItalic: await garamondBoldItalic,
    },
    Gothic: {
      normal: await gothicNormal, italic: await gothicItalic, bold: await gothicBold, boldItalic: await gothicBoldItalic,
    },
    Palatino: {
      normal: await palatinoNormal, italic: await palatinoItalic, bold: await palatinoBold, boldItalic: await palatinoBoldItalic,
    },
    NimbusRoman: {
      normal: await nimbusRomanNormal, italic: await nimbusRomanItalic, bold: await nimbusRomanBold, boldItalic: await nimbusRomanBoldItalic,
    },
    NimbusSans: {
      normal: await nimbusSansNormal, italic: await nimbusSansItalic, bold: await nimbusSansBold, boldItalic: await nimbusSansBoldItalic,
    },
    NimbusMono: {
      normal: await nimbusMonoNormal, italic: await nimbusMonoItalic, bold: await nimbusMonoBold, boldItalic: await nimbusMonoBoldItalic,
    },
  };

  const registered = registering.then(async () => {
    if (GlobalFonts.raw && glyphSet === 'latin' && loadedGlyphSet === 'all') return;
    GlobalFonts.raw = await /** @type {FontContainer} */(/** @type {any} */(loadFontsFromSource(srcObj)));

    loadedGlyphSet = typeof process === 'undefined' ? glyphSet : 'all';
  });
  registering = registered.catch(() => {});
  await registered;

  // This assumes that the scheduler `init` method has at least started.
  if (gs.schedulerReady === null && !opt.inProcess) console.warn('Failed to load fonts to workers as workers have not been initialized yet.');
  await gs.schedulerReady;
  // A new glyphset was loaded, so push the (process-wide) raw fonts to every worker.
  await syncBuiltInFontsToWorkers();

  return;
}

/**
 * The push of the built-in fonts to the workers in flight, if any.
 * @type {?{fonts: FontContainer, promise: Promise<void>}}
 */
let syncInFlight = null;

const syncedFonts = new WeakSet();

/**
 * Push the process-wide built-in raw fonts (`GlobalFonts.raw`) to every worker.
 * These are shared across all documents, so they are stored globally in each worker (no `docId`).
 * @returns {Promise<void>}
 */
export function syncBuiltInFontsToWorkers() {
  const fonts = GlobalFonts.raw;
  if (!fonts) return Promise.resolve();
  // A newer set, such as `all` loaded over `latin`, needs a push of its own.
  if (syncInFlight && syncInFlight.fonts === fonts) return syncInFlight.promise;
  // Restarting the worker pool clears `gs.loadedBuiltInFontsRawWorker` but not `syncedFonts`, so both checks are needed.
  if (gs.loadedBuiltInFontsRawWorker && syncedFonts.has(fonts)) return Promise.resolve();

  const sync = { fonts, promise: /** @type {Promise<void>} */ (Promise.resolve()) };
  sync.promise = (async () => {
    // A push during the pool's spawn would otherwise reach only the workers spawned so far and still mark the pool served.
    await gs.schedulerReady;
    if (!gs.schedulerInner) return;

    if (!gs.loadedBuiltInFontsRawWorker) await Promise.all([...addedFontDocs].map((docFonts) => sendAddedToWorkers(docFonts, docFonts.added)));

    const input = { opt: false, src: {} };
    for (const [key, value] of Object.entries(fonts)) {
      if (!value || !value.normal) continue;
      input.src[key] = { normal: value.normal.src };
      if (value.italic) input.src[key].italic = value.italic.src;
      if (value.bold) input.src[key].bold = value.bold.src;
      if (value.boldItalic) input.src[key].boldItalic = value.boldItalic.src;
    }

    await Promise.all(gs.schedulerInner.workers.map((worker) => worker.loadFontsWorker(input)));
    gs.loadedBuiltInFontsRawWorker = true;
    syncedFonts.add(fonts);
  })().finally(() => {
    if (syncInFlight === sync) syncInFlight = null;
  });
  syncInFlight = sync;
  return sync.promise;
}

let chiReadyRes;
let chiReady;

/**
 * Loads chi_sim font. Returns early if already loaded.
 */
export async function loadChiSimFont() {
  if (chiReady) return chiReady;

  chiReady = new Promise((resolve, reject) => {
    chiReadyRes = resolve;
  });

  let /** @type {Promise<ArrayBuffer>} */chiSimSrc;
  if (typeof process === 'undefined') {
    chiSimSrc = fetch(new URL('../fonts/NotoSansSC-Regular.ttf', import.meta.url)).then((res) => res.arrayBuffer());
  } else {
    const { readFile } = await import('node:fs/promises');
    chiSimSrc = readFile(new URL('../fonts/NotoSansSC-Regular.ttf', import.meta.url)).then((res) => res.buffer);
  }

  GlobalFonts.supp.chi_sim = await loadFont('NotoSansSC', 'normal', 'sans', await chiSimSrc, false);

  chiReadyRes();

  return chiReady;
}

let dingbatsReadyRes;
let dingbatsReady;

/**
 * Loads dingbats font. Returns early if already loaded.
 */
export async function loadDingbatsFont() {
  console.log('Loading Dingbats font');
  if (dingbatsReady) return dingbatsReady;

  dingbatsReady = new Promise((resolve, reject) => {
    dingbatsReadyRes = resolve;
  });

  let /** @type {Promise<ArrayBuffer>} */ dingbatsSrc;
  if (typeof process === 'undefined') {
    dingbatsSrc = fetch(new URL('../fonts/Dingbats.woff', import.meta.url)).then((res) => res.arrayBuffer());
  } else {
    const { readFile } = await import('node:fs/promises');
    dingbatsSrc = readFile(new URL('../fonts/Dingbats.woff', import.meta.url)).then((res) => res.buffer);
  }

  GlobalFonts.supp.dingbats = await loadFont('Dingbats', 'normal', 'symbol', await dingbatsSrc, false);

  dingbatsReadyRes();

  return dingbatsReady;
}

let symbolReadyRes;
let symbolReady;

/**
 * Loads the StandardSymbolsPS font (substitute for the non-embedded Base14 Symbol font).
 * Returns early if already loaded. Mirrors `loadDingbatsFont`.
 */
export async function loadSymbolFont() {
  if (symbolReady) return symbolReady;

  symbolReady = new Promise((resolve) => {
    symbolReadyRes = resolve;
  });

  let /** @type {Promise<ArrayBuffer>} */ symbolSrc;
  if (typeof process === 'undefined') {
    symbolSrc = fetch(new URL('../fonts/StandardSymbolsPS.woff', import.meta.url)).then((res) => res.arrayBuffer());
  } else {
    const { readFile } = await import('node:fs/promises');
    symbolSrc = readFile(new URL('../fonts/StandardSymbolsPS.woff', import.meta.url)).then((res) => res.buffer);
  }

  GlobalFonts.supp.symbol = await loadFont('StandardSymbolsPS', 'normal', 'symbol', await symbolSrc, false);

  symbolReadyRes();

  return symbolReady;
}

/**
 * Enable or disable font optimization settings for this document.
 * These settings exist on the font container in both the main thread and the worker threads,
 * so a worker sync is required (this is why they are not plain `opt` fields).
 * @param {DocFonts} docFonts
 * @param {boolean} enableOpt
 * @param {boolean} [forceOpt]
 */
export async function enableOpt(docFonts, enableOptArg, forceOptArg) {
  if (enableOptArg === true || enableOptArg === false) docFonts.state.enableOpt = enableOptArg;
  if (forceOptArg === true || forceOptArg === false) docFonts.state.forceOpt = forceOptArg;
  await syncToWorkers(docFonts);
}

/**
 * Push this document's optimized fonts, metrics, and font settings to every worker.
 * @param {DocFonts} docFonts
 */
export async function syncToWorkers(docFonts) {
  if (!gs.schedulerInner) return;
  const { workers } = gs.schedulerInner;
  // `doc.clear()` reissues the id across the awaits below, so the push stays under the id it started with.
  const { id } = docFonts;
  docFonts.inWorkers = true;

  if (docFonts.opt) {
    const input = { opt: true, docId: id, src: {} };
    for (const [key, value] of Object.entries(docFonts.opt)) {
      if (!value || !value.normal) continue;
      input.src[key] = { normal: value.normal.src };
      if (value.italic) input.src[key].italic = value.italic.src;
      if (value.bold) input.src[key].bold = value.bold.src;
      if (value.boldItalic) input.src[key].boldItalic = value.boldItalic.src;
    }
    if (Object.keys(input.src).length > 0) {
      await Promise.all(workers.map((worker) => worker.loadFontsWorker(input)));
    }
  }

  if (docFonts.id !== id) {
    // The loads above may have landed after the clear ran its own drop.
    await Promise.all(workers.map((worker) => worker.dropFontsWorker({ docId: id })));
    return;
  }

  await Promise.all(workers.map((worker) => worker.updateFontContWorker({
    docId: id,
    rawMetrics: docFonts.rawMetrics,
    optMetrics: docFonts.optMetrics,
    sansDefaultName: docFonts.state.sansDefaultName,
    serifDefaultName: docFonts.state.serifDefaultName,
    defaultFontName: docFonts.state.defaultFontName,
    enableOpt: docFonts.state.enableOpt,
    forceOpt: docFonts.state.forceOpt,
  })));
}

/**
 * Remove this document's fonts from every worker.
 * @param {DocFonts} docFonts
 */
export async function dropFromWorkers(docFonts) {
  if (!gs.schedulerInner || !docFonts.inWorkers) return;
  docFonts.inWorkers = false;
  await Promise.all(gs.schedulerInner.workers.map((worker) => worker.dropFontsWorker({ docId: docFonts.id })));
}

/**
 * The documents that hold fonts added with `addFont`.
 * @type {Set<DocFonts>}
 */
const addedFontDocs = new Set();

/**
 * Add a font to a document from the bytes of a `.ttf`, `.otf`, or `.woff` file.
 * Files with the same family name are grouped as styles under that family.
 * @param {DocFonts} docFonts
 * @param {ArrayBuffer} src
 * @returns {Promise<{family: string, style: StyleLookup}>} The family name to assign to `word.style.font` and the detected style.
 */
export async function addFont(docFonts, src) {
  // Start the worker pool first so `loadBuiltInFontsRaw` can sync built-in fonts right away without warning that workers are uninitialized.
  if (!opt.inProcess) gs.getGeneralScheduler();
  await loadBuiltInFontsRaw();
  const fontObj = await loadOpentype(src);
  const names = /** @type {Object<string, Object<string, string>>} */ (fontObj.names);
  /** @param {Object<string, string>} [entry] */
  const anyLanguage = (entry) => entry?.en || entry?.und || Object.values(entry || {})[0];
  const family = anyLanguage(names.fontFamily);
  if (!family) throw new Error('The font has no family name.');
  if (GlobalFonts.raw?.[family]) throw new Error(`A built-in font is already named ${family}.`);

  const os2 = fontObj.tables.os2;
  const bold = os2 ? (os2.fsSelection & 32) !== 0 : (fontObj.tables.head.macStyle & 1) !== 0;
  const italic = os2 ? (os2.fsSelection & 1) !== 0 : (fontObj.tables.head.macStyle & 2) !== 0;
  /** @type {StyleLookup} */
  let style = 'normal';
  if (bold && italic) style = 'boldItalic';
  else if (bold) style = 'bold';
  else if (italic) style = 'italic';

  // Both `fontObj.toArrayBuffer()` and the PDF writer read the family, style, and PostScript names from `en`.
  const styleName = anyLanguage(names.fontSubfamily) || {
    normal: 'Regular', italic: 'Italic', bold: 'Bold', boldItalic: 'Bold Italic',
  }[style];
  names.fontFamily = { ...names.fontFamily, en: family };
  names.fontSubfamily = { ...names.fontSubfamily, en: styleName };
  names.postScriptName = { ...names.postScriptName, en: (anyLanguage(names.postScriptName) || `${family}-${styleName}`).replace(/[^A-Za-z0-9+_.-]/g, '') || 'Font' };

  if (!docFonts.added) docFonts.added = {};
  if (!docFonts.added[family]) {
    docFonts.added[family] = {
      normal: null, italic: null, bold: null, boldItalic: null,
    };
  }
  if (!docFonts.added[family][style]) {
    // The page draws from the same rewritten font the PDF writer embeds, so the two cannot differ.
    const font = new FontContainerFont(family, style, fontObj.toArrayBuffer(), false, fontObj, docFonts.id);
    await font.registered;
    docFonts.added[family][style] = font;
    addedFontDocs.add(docFonts);
    await syncAddedToWorkers(docFonts, { [family]: { [style]: font } });
  }
  return { family, style };
}

/**
 * Send every worker fonts that a document added, under the document's id.
 * @param {DocFonts} docFonts
 * @param {?Object<string, Partial<FontContainerFamily>>} families - The fonts to send, keyed by family name.
 */
async function sendAddedToWorkers(docFonts, families) {
  const { workers } = gs.schedulerInner;
  const { id } = docFonts;
  docFonts.inWorkers = true;
  /** @type {Object<string, Object<string, ArrayBuffer>>} */
  const src = {};
  for (const [family, styles] of Object.entries(families || {})) {
    src[family] = {};
    for (const [style, font] of Object.entries(styles)) {
      if (font) src[family][style] = font.src;
    }
  }
  await Promise.all(workers.map((worker) => worker.loadFontsWorker({
    opt: false, added: true, docId: id, src,
  })));
  // If the document was cleared or closed during the await, the worker drop may have run before these fonts landed.
  if (docFonts.id !== id || !docFonts.added) await Promise.all(workers.map((worker) => worker.dropFontsWorker({ docId: id })));
}

/**
 * Send a document's added fonts to the workers.
 * Does nothing if workers have not loaded the built-in fonts yet, because that load sends all added fonts.
 * @param {DocFonts} docFonts
 * @param {?Object<string, Partial<FontContainerFamily>>} [families] - Fonts to send, keyed by family name, defaulting to all added fonts.
 */
export async function syncAddedToWorkers(docFonts, families = docFonts.added) {
  // Wait for an in-flight built-in font sync to workers so fonts added or assigned a new doc id after it started are sent afterward.
  await syncInFlight?.promise;
  if (gs.loadedBuiltInFontsRawWorker) await sendAddedToWorkers(docFonts, families);
}

/**
 * Release a document's added fonts on the main thread.
 * Does not remove them from workers.
 * @param {DocFonts} docFonts
 */
export function dropAdded(docFonts) {
  if (!docFonts.added) return;
  // Match by full fontFaceName rather than the current docFonts.id, since fonts kept across doc.clear() were registered under an earlier id.
  const faces = new Set(Object.values(docFonts.added).flatMap((styles) => Object.values(styles)).map((font) => font?.fontFaceName));
  ca.unregisterFontsMatching((name) => faces.has(name));
  unregisterFontFacesMatching((name) => faces.has(name));
  docFonts.added = null;
  addedFontDocs.delete(docFonts);
}

/**
 * Set this document's default font to whatever font is most common in the provided font metrics.
 * @param {DocFonts} docFonts
 * @param {Object.<string, CharMetricsFamily>} charMetricsObj
 */
export function setDefaultAuto(docFonts, charMetricsObj) {
  const multiFontMode = checkMultiFontMode(charMetricsObj);

  // Return early if the OCR data does not contain font info.
  if (!multiFontMode) return;

  // Change default font to whatever named font appears more
  if ((charMetricsObj.SerifDefault?.obs || 0) > (charMetricsObj.SansDefault?.obs || 0)) {
    docFonts.state.defaultFontName = 'SerifDefault';
  } else {
    docFonts.state.defaultFontName = 'SansDefault';
  }

  if (gs.schedulerInner) {
    docFonts.inWorkers = true;
    for (const worker of gs.schedulerInner.workers) {
      worker.updateFontContWorker({ docId: docFonts.id, defaultFontName: docFonts.state.defaultFontName });
    }
  }
}

/**
 *
 * @param {FontContainerFamilyBuiltIn} fontFamily
 * @param {Object.<string, CharMetricsFamily>} charMetricsObj
 * @param {number} docId - Owning document id, used to scope the optimized-font names.
 */
export async function optimizeFontContainerFamily(fontFamily, charMetricsObj, docId) {
  // When we have metrics for individual fonts families, those are used to optimize the appropriate fonts.
  // Otherwise, the "default" metric is applied to whatever font the user has selected as the default font.
  const multiFontMode = checkMultiFontMode(charMetricsObj);
  let charMetricsType = 'Default';
  if (multiFontMode) {
    if (fontFamily.normal.type === 'sans') {
      charMetricsType = 'SansDefault';
    } else if (fontFamily.normal.type === 'symbol') {
      return null;
    } else {
      charMetricsType = 'SerifDefault';
    }
  }

  // If there are no statistics to use for optimization, create "optimized" font by simply copying the raw font without modification.
  // This should only occur when `multiFontMode` is true, but a document contains no sans words or no serif words.
  if (!charMetricsObj[charMetricsType] || !charMetricsObj[charMetricsType][fontFamily.normal.style] || charMetricsObj[charMetricsType][fontFamily.normal.style].obs < 200) {
    return null;
  }

  const metricsNormal = charMetricsObj[charMetricsType][fontFamily.normal.style];
  const normalOptFont = gs.optimizeFont({ fontData: fontFamily.normal.src, charMetricsObj: metricsNormal, style: fontFamily.normal.style })
    .then(async (x) => {
      const font = await loadOpentype(x.fontData, x.kerningPairs);
      const fontContainer = new FontContainerFont(fontFamily.normal.family, fontFamily.normal.style, x.fontData, true, font, docId);
      await fontContainer.registered;
      return fontContainer;
    });

  const metricsItalic = charMetricsObj[charMetricsType][fontFamily.italic.style];
  /** @type {?FontContainerFont|Promise<FontContainerFont>} */
  let italicOptFont = null;
  if (metricsItalic && metricsItalic.obs >= 200) {
    italicOptFont = gs.optimizeFont({ fontData: fontFamily.italic.src, charMetricsObj: metricsItalic, style: fontFamily.italic.style })
      .then(async (x) => {
        const font = await loadOpentype(x.fontData, x.kerningPairs);
        const fontContainer = new FontContainerFont(fontFamily.italic.family, fontFamily.italic.style, x.fontData, true, font, docId);
        await fontContainer.registered;
        return fontContainer;
      });
  }

  // Bold fonts are not optimized, as we currently have no accurate way to determine if characters are bold within OCR, so do not have bold metrics.
  return {
    normal: await normalOptFont, italic: await italicOptFont, bold: null,
  };
}

/**
 * Optimize all fonts.
 * If a font cannot be optimized, then the raw font is returned.
 * @param {Object<string, FontContainerFamilyBuiltIn>} fontPrivate
 * @param {Object.<string, CharMetricsFamily>} charMetricsObj
 * @param {number} docId - Owning document id, used to scope the optimized-font names.
 */
export async function optimizeFontContainerAll(fontPrivate, charMetricsObj, docId) {
  const carlitoPromise = optimizeFontContainerFamily(fontPrivate.Carlito, charMetricsObj, docId);
  const centuryPromise = optimizeFontContainerFamily(fontPrivate.Century, charMetricsObj, docId);
  const garamondPromise = optimizeFontContainerFamily(fontPrivate.Garamond, charMetricsObj, docId);
  const gothicPromise = optimizeFontContainerFamily(fontPrivate.Gothic, charMetricsObj, docId);
  const palatinoPromise = optimizeFontContainerFamily(fontPrivate.Palatino, charMetricsObj, docId);
  const nimbusRomanPromise = optimizeFontContainerFamily(fontPrivate.NimbusRoman, charMetricsObj, docId);
  const nimbusSansPromise = optimizeFontContainerFamily(fontPrivate.NimbusSans, charMetricsObj, docId);
  const nimbusMonoPromise = optimizeFontContainerFamily(fontPrivate.NimbusMono, charMetricsObj, docId);

  const results = await Promise.all([carlitoPromise, centuryPromise, garamondPromise, gothicPromise,
    palatinoPromise, nimbusRomanPromise, nimbusSansPromise, nimbusMonoPromise]);

  if (results.every((x) => x === null)) return null;

  return {
    Carlito: results[0],
    Century: results[1],
    Garamond: results[2],
    Gothic: results[3],
    Palatino: results[4],
    NimbusRoman: results[5],
    NimbusSans: results[6],
    NimbusMono: results[7],
  };
}
