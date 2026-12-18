import {
  PSM, imageType, defaultParams, defaultOutput,
} from '../constants.js';
import { parseJpegHeader } from '../../js/utils/imageUtils.js';

/**
 * Loosely validate a URL `string`.
 * Logic copied from `is-url` package.
 * https://github.com/segmentio/is-url/blob/master/index.js
 *
 * @param {String} string
 */
const isURL = (string) => {
  const protocolAndDomainRE = /^(?:\w+:)?\/\/(\S+)$/;
  const localhostDomainRE = /^localhost[:?\d]*(?:[^:?\d]\S*)?$/;
  const nonLocalhostDomainRE = /^[^\s.]+\.\S{2,}$/;

  if (typeof string !== 'string') {
    return false;
  }

  const match = string.match(protocolAndDomainRE);
  if (!match) {
    return false;
  }

  const everythingAfterProtocol = match[1];
  if (!everythingAfterProtocol) {
    return false;
  }

  if (localhostDomainRE.test(everythingAfterProtocol)
      || nonLocalhostDomainRE.test(everythingAfterProtocol)) {
    return true;
  }

  return false;
};

// Function logic copied from `wasm-feature-detect` package (v1.8.0).
// https://github.com/GoogleChromeLabs/wasm-feature-detect
// Apache License 2.0

// eslint-disable-next-line max-len
export const relaxedSimd = async () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11]));

export const simd = async () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));

const cache = {
  readCache: async (...args) => {
    let readCacheImp;
    if (typeof process === 'undefined') {
      readCacheImp = (await import('./utils/cache-browser.js')).readCache;
    } else {
      readCacheImp = (await import('./utils/cache-node.js')).readCache;
    }
    return readCacheImp(...args);
  },
  writeCache: async (...args) => {
    let writeCacheImp;
    if (typeof process === 'undefined') {
      writeCacheImp = (await import('./utils/cache-browser.js')).writeCache;
    } else {
      writeCacheImp = (await import('./utils/cache-node.js')).writeCache;
    }
    return writeCacheImp(...args);
  },
  deleteCache: async (...args) => {
    let deleteCacheImp;
    if (typeof process === 'undefined') {
      deleteCacheImp = (await import('./utils/cache-browser.js')).deleteCache;
    } else {
      deleteCacheImp = (await import('./utils/cache-node.js')).deleteCache;
    }
    return deleteCacheImp(...args);
  },
};

/**
 * setImage
 *
 * @name setImage
 * @function set image in tesseract for recognition
 * @access public
 */
const setImage = (TessModule, api, image, angle = 0, upscale = false) => {
  // The core decodes a JPEG's stored pixels and turns them by its EXIF orientation itself.
  const exif = image[0] === 0xFF && image[1] === 0xD8 ? (parseJpegHeader(image)?.orientation ?? 1) : 1;

  TessModule.FS.writeFile('/input', image);

  const res = api.SetImageFile(exif, angle, upscale);
  if (res === 1) throw Error('Error attempting to read image.');
};

/**
 * Decompresses gzip data using native browser DecompressionStream API
 * @param {Uint8Array} data - The gzipped data to decompress
 * @returns {Promise<Uint8Array>} The decompressed data
 */
async function gunzip(data) {
  const ds = new DecompressionStream('gzip');
  const blob = new Blob([data]);
  const decompressedStream = blob.stream().pipeThrough(ds);
  const decompressedBlob = await new Response(decompressedStream).blob();
  const arrayBuffer = await decompressedBlob.arrayBuffer();
  return new Uint8Array(arrayBuffer);
}

const parentPort = typeof process === 'undefined' ? globalThis : (await import('node:worker_threads')).parentPort;
if (!parentPort) throw new Error('This file must be run in a worker');

let TesseractCore = null;
let coreVariant = null;

const getCore = async (vanillaEngine, res) => {
  if (TesseractCore === null) {
    const statusText = 'loading tesseract core';

    const simdSupport = await simd();
    const relaxedSimdSupport = await relaxedSimd();
    res.progress({ status: statusText, progress: 0 });

    if (vanillaEngine) {
      if (relaxedSimdSupport) {
        TesseractCore = (await import('../core-vanilla/tesseract-core-relaxedsimd.js')).default;
        coreVariant = 'vanilla-relaxedsimd';
      } else if (simdSupport) {
        TesseractCore = (await import('../core-vanilla/tesseract-core-simd.js')).default;
        coreVariant = 'vanilla-simd';
      } else {
        throw Error('This runtime is not supported (WASM SIMD required).');
      }
    } else if (relaxedSimdSupport) {
      TesseractCore = (await import('../core/tesseract-core-relaxedsimd.js')).default;
      coreVariant = 'relaxedsimd';
    } else if (simdSupport) {
      TesseractCore = (await import('../core/tesseract-core-simd.js')).default;
      coreVariant = 'simd';
    } else {
      throw Error('This runtime is not supported (WASM SIMD required).');
    }

    res.progress({ status: statusText, progress: 1 });
  }
  return TesseractCore;
};

/**
 * deindent
 *
 * The generated HOCR is excessively indented, so
 * we get rid of that indentation
 *
 * @name deindent
 * @function deindent string
 * @access public
 */
const deindent = (html) => {
  const lines = html.split('\n');
  if (lines[0].substring(0, 2) === '  ') {
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].substring(0, 2) === '  ') {
        lines[i] = lines[i].slice(2);
      }
    }
  }
  return lines.join('\n');
};

/**
 * dump
 *
 * @name dump
 * @function dump recognition result to a JSON object
 * @access public
 */
const dump = (TessModule, api, output, options) => {
  const enumToString = (value, prefix) => (
    Object.keys(TessModule)
      .filter((e) => (e.startsWith(`${prefix}_`) && TessModule[e] === value))
      .map((e) => e.slice(prefix.length + 1))[0]
  );

  // The file read allocates a fresh `Uint8Array`, so the result's buffer is the worker's own to transfer.
  const getImage = (type) => {
    api.WriteImage(type, '/image.png');
    const pngBytes = TessModule.FS.readFile('/image.png');
    TessModule.FS.unlink('/image.png');
    return pngBytes;
  };

  return {
    text: output.text ? api.GetUTF8Text() : null,
    hocr: output.hocr ? deindent(api.GetHOCRText()) : null,
    tsv: output.tsv ? api.GetTSVText() : null,
    box: output.box ? api.GetBoxText() : null,
    unlv: output.unlv ? api.GetUNLVText() : null,
    osd: output.osd ? api.GetOsdText() : null,
    imageColor: output.imageColor ? getImage(imageType.COLOR) : null,
    imageGrey: output.imageGrey ? getImage(imageType.GREY) : null,
    imageBinary: output.imageBinary ? getImage(imageType.BINARY) : null,
    confidence: !options.skipRecognition ? api.MeanTextConf() : null,
    blocks: output.blocks && !options.skipRecognition ? JSON.parse(api.GetJSONText(0)).blocks : null,
    psm: enumToString(api.GetPageSegMode(), 'PSM'),
    oem: enumToString(api.oem(), 'OEM'),
    version: api.Version(),
    debug: output.debug ? TessModule.FS.readFile('/debugInternal.txt', { encoding: 'utf8', flags: 'a+' }) : null,
    debugVis: output.debugVis ? TessModule.FS.readFile('/debugVisInternal.txt', { encoding: 'utf8', flags: 'a+' }) : null,
  };
};

/*
 * Tesseract Module returned by TesseractCore.
 */
let TessModule;
/*
 * TessearctBaseAPI instance
 */
let api = null;
let latestJob;
let params = defaultParams;
/**
 * Entries passed to `loadLanguage`, keyed by language code.
 * `initialize` unlinks each file once `Init` has read it, so a later `Init` reloads through these entries.
 * @type {Map<string, string | { code: string, data: Uint8Array }>}
 */
const langEntries = new Map();
/**
 * Buffers the file store owns, keyed by language code, so `initialize` can free them after `Init`.
 * Unlinking alone leaves relies on garbage collection which is less reliable.
 * @type {Map<string, ArrayBuffer>}
 */
const langFileBuffers = new Map();
let loadLanguageOptionsWorker;
let dataFromCache = false;

const load = async ({ workerId, jobId, payload: { options: { vanillaEngine } } }, res) => {
  const statusText = 'initializing tesseract';

  if (!TessModule) {
    const Core = await getCore(vanillaEngine, res);

    res.progress({ workerId, status: statusText, progress: 0 });

    Core({
      TesseractProgress(percent) {
        latestJob.progress({
          workerId,
          jobId,
          status: 'recognizing text',
          progress: Math.max(0, (percent - 30) / 70),
        });
      },
    }).then((tessModule) => {
      TessModule = tessModule;
      res.progress({ workerId, status: statusText, progress: 1 });
      res.resolve({ loaded: true });
    });
  } else {
    res.resolve({ loaded: true });
  }
};

const loadLanguage = async (
  {
    workerId,
    payload: {
      langs,
      options: {
        langPath,
        dataPath,
        cachePath,
        cacheMethod,
        gzip = true,
        lstmOnly,
      },
    },
  },
  res,
) => {
  // Kept for `initialize`, which reloads a language through them and deletes the cache when `Init` fails.
  loadLanguageOptionsWorker = {
    langPath,
    dataPath,
    cachePath,
    cacheMethod,
    gzip,
    lstmOnly,
  };

  const statusText = 'loading language traineddata';

  const langsArr = typeof langs === 'string' ? langs.split('+') : langs;
  let progress = 0;

  const loadAndGunzipFile = async (_lang) => {
    const lang = typeof _lang === 'string' ? _lang : _lang.code;
    langEntries.set(lang, _lang);
    const readCache = ['refresh', 'none'].includes(cacheMethod)
      ? () => Promise.resolve()
      : cache.readCache;
    let data = null;
    let newData = false;

    // Check for existing .traineddata file in cache
    // This automatically fails if cacheMethod is set to 'refresh' or 'none'
    try {
      const _data = await readCache(`${cachePath || '.'}/${lang}.traineddata`);
      if (typeof _data !== 'undefined') {
        data = _data;
        dataFromCache = true;
      } else {
        throw Error('Not found in cache');
      }
    // Attempt to fetch new .traineddata file
    } catch (e) {
      newData = true;
      if (typeof _lang === 'string') {
        let path = null;

        // If `langPath` if not explicitly set by the user, the jsdelivr CDN is used.
        // Data supporting the Legacy model is only included if `lstmOnly` is not true.
        // This saves a significant amount of data for the majority of users that use LSTM only.
        const langPathDownload = langPath || (lstmOnly ? `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int` : `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`);

        // For Node.js, langPath may be a URL or local file path
        // For the browser version, langPath is assumed to be a URL
        if (typeof process === 'undefined' || isURL(langPathDownload) || langPathDownload.startsWith('moz-extension://') || langPathDownload.startsWith('chrome-extension://') || langPathDownload.startsWith('file://')) { /** When langPathDownload is an URL */
          path = langPathDownload.replace(/\/$/, '');
        }

        // langPathDownload is a URL, fetch from server
        if (path !== null) {
          const fetchUrl = `${path}/${lang}.traineddata${gzip ? '.gz' : ''}`;
          const resp = await fetch(fetchUrl);
          if (!resp.ok) {
            throw Error(`Network error while fetching ${fetchUrl}. Response code: ${resp.status}`);
          }
          // A host that answers a missing path with its app page returns 200 and HTML.
          if (/^text\/html\b/i.test(resp.headers.get('content-type') || '')) {
            throw Error(`${fetchUrl} returned an HTML page, not language data`);
          }
          data = new Uint8Array(await resp.arrayBuffer());

        // langPathDownload is a local file, read .traineddata from local filesystem
        // (cache.readCache is a generic file read function in Node.js version)
        } else {
          data = await cache.readCache(`${langPathDownload}/${lang}.traineddata${gzip ? '.gz' : ''}`);
        }
      } else {
        data = _lang.data;
      }
    }

    progress += 0.5 / langsArr.length;
    if (res) res.progress({ workerId, status: statusText, progress });

    // Check for gzip magic numbers (1F and 8B in hex)
    const isGzip = (data[0] === 31 && data[1] === 139) || (data[1] === 31 && data[0] === 139);

    if (isGzip) {
      data = await gunzip(data);
    }

    if (TessModule) {
      if (dataPath) {
        try {
          TessModule.FS.mkdir(dataPath);
        } catch (err) {
          if (res) res.reject(err.toString());
        }
      }
      // The file store keeps `data` itself rather than a copy, so `initialize` can release it after `Init`.
      // A caller's own buffer (`{ code, data }`) and a view into a larger buffer are copied instead, since something else may still use them.
      const own = (typeof _lang === 'string' || data !== _lang.data) && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
      TessModule.FS.writeFile(`${dataPath || '.'}/${lang}.traineddata`, data, { canOwn: own });
      if (own) langFileBuffers.set(lang, data.buffer);
    }

    if (newData && ['write', 'refresh', undefined].includes(cacheMethod)) {
      try {
        await cache.writeCache(`${cachePath || '.'}/${lang}.traineddata`, data);
      // eslint-disable-next-line no-empty
      } catch (err) {
      }
    }

    progress += 0.5 / langsArr.length;
    // Make sure last progress message is 1 (not 0.9999)
    if (Math.round(progress * 100) === 100) progress = 1;
    if (res) res.progress({ workerId, status: statusText, progress });
  };

  if (res) res.progress({ workerId, status: statusText, progress: 0 });
  try {
    await Promise.all(langsArr.map(loadAndGunzipFile));
    if (res) res.resolve(langs);
  } catch (err) {
    // A reload from `initialize` has no job of its own to reject, so its caller must see the failure.
    if (!res) throw err;
    res.reject(err.toString());
  }
};

const setParameters = async ({ payload: { params: _params } }, res) => {
  // A small number of parameters can only be set at initialization.
  // These can only be set using (1) the `oem` argument of `initialize` (for setting the oem)
  // or (2) the `config` argument of `initialize` (for all other settings).
  // Attempting to set these using this function will have no impact so a warning is printed.
  // This list is generated by searching the Tesseract codebase for parameters
  // defined with `[type]_INIT_MEMBER` rather than `[type]_MEMBER`.
  const initParamNames = ['ambigs_debug_level', 'user_words_suffix', 'user_patterns_suffix', 'user_patterns_suffix',
    'load_system_dawg', 'load_freq_dawg', 'load_unambig_dawg', 'load_punc_dawg', 'load_number_dawg', 'load_bigram_dawg',
    'tessedit_ocr_engine_mode', 'tessedit_init_config_only', 'language_model_ngram_on', 'language_model_use_sigmoidal_certainty'];

  const initParamStr = Object.keys(_params)
    .filter((k) => initParamNames.includes(k))
    .join(', ');

  if (initParamStr.length > 0) console.log(`Attempted to set parameters that can only be set during initialization: ${initParamStr}`);

  Object.keys(_params)
    .filter((k) => !k.startsWith('tessjs_'))
    .forEach((key) => {
      api.SetVariable(key, _params[key]);
    });
  params = { ...params, ..._params };

  if (typeof res !== 'undefined') {
    res.resolve(params);
  }
};

const initialize = async ({
  workerId,
  payload: { langs: _langs, oem, config },
}, res) => {
  const langs = (typeof _langs === 'string')
    ? _langs
    : _langs.map((l) => ((typeof l === 'string') ? l : l.data)).join('+');

  const statusText = 'initializing api';

  try {
    res.progress({
      workerId, status: statusText, progress: 0,
    });
    if (api !== null) {
      TessModule.dropGpu();
      api.End();
    }
    let configFile;
    let configStr;
    // config argument may either be config file text, or object with key/value pairs
    // In the latter case we convert to config file text here
    if (config && typeof config === 'object' && Object.keys(config).length > 0) {
      configStr = JSON.stringify(config).replace(/,/g, '\n').replace(/:/g, ' ').replace(/["'{}]/g, '');
    } else if (config && typeof config === 'string') {
      configStr = config;
    }
    if (typeof configStr === 'string') {
      configFile = '/config';
      TessModule.FS.writeFile(configFile, configStr);
    }

    // Each language file is unlinked once `Init` has read it, so a later `Init` (a new engine mode or config) first reloads what it needs.
    const dataPath = loadLanguageOptionsWorker?.dataPath;
    const langsArr = langs.split('+');
    if (loadLanguageOptionsWorker) {
      const missing = langsArr.filter((lang) => {
        try {
          TessModule.FS.stat(`${dataPath || '.'}/${lang}.traineddata`);
          return false;
        } catch {
          return true;
        }
      });
      if (missing.length > 0) {
        await loadLanguage({ workerId, payload: { langs: missing.map((lang) => langEntries.get(lang) ?? lang), options: loadLanguageOptionsWorker } });
      }
    }

    api = new TessModule.TessBaseAPI();
    let status = api.Init(null, langs, oem, configFile);
    if (status === -1) {
      // Cache is deleted if initialization fails to avoid keeping bad data in cache
      // This assumes that initialization failing only occurs due to bad .traineddata,
      // this should be refined if other reasons for init failing are encountered.
      // The "if" condition skips this section if either (1) cache is disabled [so the issue
      // is definitely unrelated to cached data] or (2) cache is set to read-only
      // [so we do not have permission to make any changes].
      if (['write', 'refresh', undefined].includes(loadLanguageOptionsWorker.cacheMethod)) {
        const delCachePromise = langsArr.map((lang) => cache.deleteCache(`${loadLanguageOptionsWorker.cachePath || '.'}/${lang}.traineddata`));
        await Promise.all(delCachePromise);

        // Check for the case when (1) data was loaded from the cache and
        // (2) the data does not support the requested OEM.
        // In this case, loadLanguage is re-run and initialization is attempted a second time.
        // This is because `loadLanguage` has no mechanism for checking whether the cached data
        // supports the requested model, so this only becomes apparent when initialization fails.

        // Check for this error message:

        // "Tesseract (legacy) engine requested, but components are not present in ./eng.traineddata!!""
        // The .wasm build of Tesseract saves this message in a separate file
        // (in addition to the normal debug file location).
        const debugStr = TessModule.FS.readFile('/debugDev.txt', { encoding: 'utf8', flags: 'a+' });
        if (dataFromCache && /components are not present/.test(debugStr)) {
          // In this case, language data is re-loaded
          await loadLanguage({ workerId, payload: { langs: langsArr.map((lang) => langEntries.get(lang) ?? lang), options: loadLanguageOptionsWorker } });
          status = api.Init(null, langs, oem, configFile);
          if (status === -1) {
            const delCachePromise2 = langsArr.map((lang) => cache.deleteCache(`${loadLanguageOptionsWorker.cachePath || '.'}/${lang}.traineddata`));
            await Promise.all(delCachePromise2);
          }
        }
      }
    }

    if (status !== -1) {
      // The engine now holds every component, so the file only costs memory until the next `Init`, which reloads it.
      for (const lang of langEntries.keys()) {
        try {
          TessModule.FS.unlink(`${dataPath || '.'}/${lang}.traineddata`);
        } catch {
          // Already unlinked by an earlier `Init`.
        }
        const buffer = langFileBuffers.get(lang);
        if (!buffer) continue;
        langFileBuffers.delete(lang);
        // `transfer` frees the bytes now, and where it is missing a transferring `structuredClone` detaches the same way.
        try {
          if (typeof buffer.transfer === 'function') {
            buffer.transfer(0);
          } else {
            structuredClone(buffer, { transfer: [buffer] });
          }
        } catch {
          // A buffer that cannot be detached is left to the garbage collector.
        }
      }
    }

    if (status === -1) {
      res.reject('initialization failed');
      return;
    }

    res.progress({
      workerId, status: statusText, progress: 1,
    });
    res.resolve();
  } catch (err) {
    res.reject(err.toString());
  }
};

// Combines default output with user-specified options and
// counts (1) total output formats requested and (2) outputs that require OCR
const processOutput = (output) => {
  const workingOutput = JSON.parse(JSON.stringify(defaultOutput));
  // Output formats were set using `setParameters` in previous versions
  // These settings are copied over for compatability
  if (params.tessjs_create_box === '1') workingOutput.box = true;
  if (params.tessjs_create_hocr === '1') workingOutput.hocr = true;
  if (params.tessjs_create_osd === '1') workingOutput.osd = true;
  if (params.tessjs_create_tsv === '1') workingOutput.tsv = true;
  if (params.tessjs_create_unlv === '1') workingOutput.unlv = true;

  // Every other truthy key asks the engine to run.
  const nonRecOutputs = ['imageColor', 'imageGrey', 'imageBinary', 'debug', 'debugVis'];
  let recOutputCount = 0;
  for (const prop of Object.keys(output)) {
    workingOutput[prop] = output[prop];
  }
  for (const prop of Object.keys(workingOutput)) {
    if (workingOutput[prop]) {
      if (!nonRecOutputs.includes(prop)) {
        recOutputCount += 1;
      }
    }
  }
  const skipRecognition = recOutputCount === 0;
  return { workingOutput, skipRecognition };
};

// List of options for Tesseract.js (rather than passed through to Tesseract),
// not including those with prefix "tessjs_"
const tessjsOptions = ['rectangle', 'rotateAuto', 'rotateRadians', 'lstm', 'legacy', 'upscale', 'gpu'];

const recognize = async ({
  payload: {
    image, options, output,
  },
}, res) => {
  try {
    const lstm = options.lstm || false;
    const legacy = options.legacy || false;
    const upscale = options.upscale || false;

    const optionsTess = {};
    if (typeof options === 'object' && Object.keys(options).length > 0) {
      // The options provided by users contain a mix of options for Tesseract.js
      // and parameters passed through to Tesseract.
      for (const param of Object.keys(options)) {
        if (!param.startsWith('tessjs_') && !tessjsOptions.includes(param)) {
          optionsTess[param] = options[param];
        }
      }
    }
    if (output.imageGrey) optionsTess.scribe_mem_release_grey = '0';
    if (output.debug) {
      optionsTess.debug_file = '/debugInternal.txt';
      TessModule.FS.writeFile('/debugInternal.txt', '');
    }
    if (output.debugVis) {
      optionsTess.vis_file = '/debugVisInternal.txt';

      // Enable debugging options
      optionsTess.textord_tabfind_show_blocks = '1';
      optionsTess.textord_tabfind_show_strokewidths = '1';
      optionsTess.textord_tabfind_show_initialtabs = '1';
      optionsTess.textord_tabfind_show_images = '1';
      optionsTess.textord_tabfind_show_reject_blobs = '1';
      optionsTess.textord_tabfind_show_finaltabs = '1';
      optionsTess.textord_tabfind_show_columns = '1';
      optionsTess.textord_tabfind_show_initial_partitions = '1';
      optionsTess.textord_show_tables = '1';
      optionsTess.textord_tabfind_show_partitions = '1';
      optionsTess.textord_tabfind_show_vlines_scrollview = '1';
      optionsTess.tessedit_dump_pageseg_images = '1';
      optionsTess.textord_debug_nontext = '1';
      optionsTess.textord_show_word_blobs = '1';

      TessModule.FS.writeFile('/debugVisInternal.txt', '');
    }
    // If any parameters are changed here they are changed back at the end
    if (Object.keys(optionsTess).length > 0) {
      api.SaveParameters();
      for (const prop of Object.keys(optionsTess)) {
        api.SetVariable(prop, optionsTess[prop]);
      }
    }

    const { workingOutput, skipRecognition } = processOutput(output);

    // With `rotateAuto`, the page is set at `rotateRadians` (the caller's angle, or 0), the layout pass measures the skew left over,
    // and the page is set again at the sum when that remainder is 0.005 radians or more. Otherwise the page is set once at `rotateRadians`.
    let rotateRadiansFinal;
    let findLinesMs = 0;

    // TODO: Auto upscaling only works when auto rotation is enabled.
    // This is fine for Scribe.js but we may want to change this in the future.
    let upscaleFinal = upscale;
    let detector = null;
    if (options.rotateAuto) {
      // The angle is only detected if auto page segmentation is used
      // Therefore, if this is not the mode specified by the user, it is enabled temporarily here
      const psmInit = api.GetPageSegMode();
      let psmEdit = false;
      if (![PSM.AUTO, PSM.AUTO_ONLY, PSM.OSD].includes(String(psmInit))) {
        psmEdit = true;
        api.SetVariable('tessedit_pageseg_mode', String(PSM.AUTO));
      }

      const rotateRadiansStart = options.rotateRadians || 0;
      setImage(TessModule, api, image, rotateRadiansStart, upscale);
      const findLinesStart = performance.now();
      if (typeof TessModule.findLines === 'function') detector = await TessModule.findLines(api, options.gpu);
      else api.FindLines();
      findLinesMs = performance.now() - findLinesStart;

      const rotateRadiansCalc = api.GetGradient();

      const estimatedResolution = api.GetEstimatedResolution();

      // The core reports 0 when the layout found no text line to measure, so such a page is left at its size.
      upscaleFinal = estimatedResolution > 0 && estimatedResolution < 200 ? true : upscale;
      const upscaleEdit = upscaleFinal !== upscale;

      // Restore user-provided PSM setting
      if (psmEdit) {
        api.SetVariable('tessedit_pageseg_mode', String(psmInit));
      }

      // A remainder under 0.005 radians (about 0.3 degrees) is ignored, which also saves a layout pass.
      if (Math.abs(rotateRadiansCalc) >= 0.005) {
        rotateRadiansFinal = rotateRadiansStart + rotateRadiansCalc;
        // Clear debug visualization file to avoid duplicative visualizations
        if (output.debugVis) TessModule.FS.writeFile('/debugVisInternal.txt', '');
        setImage(TessModule, api, image, rotateRadiansFinal, upscaleFinal);
      } else {
        // Image needs to be reset if run with different PSM setting earlier
        if (psmEdit || upscaleEdit) {
          // Clear debug visualization file to avoid duplicative visualizations
          if (output.debugVis) TessModule.FS.writeFile('/debugVisInternal.txt', '');
          setImage(TessModule, api, image, rotateRadiansStart, upscaleFinal);
        }
        rotateRadiansFinal = rotateRadiansStart;
      }
    } else {
      rotateRadiansFinal = options.rotateRadians || 0;
      setImage(TessModule, api, image, rotateRadiansFinal, upscale);
    }

    const rec = options.rectangle;
    if (typeof rec === 'object') {
      api.SetRectangle(rec.left, rec.top, rec.width, rec.height);
    }

    // The core's own phase times by timing code: 1 layout, 2 Legacy, 3 LSTM, 4 snapshot, 5 thresholding.
    let coreTiming = null;
    let gpu = false;
    let gpuReason = null;
    if (!skipRecognition) {
      const page = await TessModule.recognizePage(api, legacy, lstm, options.gpu);
      gpu = page.gpu;
      gpuReason = page.reason;
      if (page.detector) detector = page.detector;
      if (typeof api.GetRecognitionTimings === 'function') coreTiming = JSON.parse(api.GetRecognitionTimings() || 'null');
    }
    const dumpStart = performance.now();
    const result = dump(TessModule, api, workingOutput, { skipRecognition });
    const dumpMs = performance.now() - dumpStart;
    result.rotateRadians = rotateRadiansFinal;
    result.upscale = upscaleFinal;
    // Code 1 adds this worker's own FindLines call.
    // Code 4 is the snapshot plus the dump, which is where the merge runs.
    result.timing = {
      1: findLinesMs + (coreTiming ? coreTiming[1] : 0),
      2: coreTiming ? coreTiming[2] : null,
      3: coreTiming ? coreTiming[3] : null,
      4: (coreTiming ? coreTiming[4] : 0) + dumpMs,
      5: coreTiming && coreTiming[5] !== undefined ? coreTiming[5] : null,
    };
    result.dev = {
      core: coreVariant, kernel: api.GetStringVariable('dotproduct'), gpu, gpuReason, detector,
    };

    if (output.debug) TessModule.FS.unlink('/debugInternal.txt');
    if (output.debugVis) TessModule.FS.unlink('/debugVisInternal.txt');

    if (Object.keys(optionsTess).length > 0) {
      api.RestoreParameters();
    }

    res.resolve(result, [result.imageColor, result.imageGrey, result.imageBinary].filter(Boolean).map((png) => png.buffer));
  } catch (err) {
    res.reject(err.toString());
  }
};

const terminate = async (_, res) => {
  try {
    if (api !== null) {
      TessModule.dropGpu();
      api.End();
    }
    res.resolve({ terminated: true });
  } catch (err) {
    res.reject(err.toString());
  }
};

const resetState = async (_, res) => {
  try {
    if (api !== null) {
      api.ClearAdaptiveClassifier();
    }
    res.resolve();
  } catch (err) {
    res.reject(err.toString());
  }
};

/**
 * dispatchHandlers
 *
 * @name dispatchHandlers
 * @function worker data handler
 * @access public
 * @param {object} data
 * @param {string} data.jobId - unique job id
 * @param {string} data.action - action of the job, only recognize and detect for now
 * @param {object} data.payload - data for the job
 * @param {function} send - trigger job to work
 */
export const dispatchHandlers = (packet, send) => {
  const res = (status, data, transfer = []) => {
    // Return only the necessary info to avoid sending unnecessarily large messages
    const packetRes = {
      jobId: packet.jobId,
      workerId: packet.workerId,
      action: packet.action,
    };
    send({
      ...packetRes,
      status,
      data,
    }, transfer);
  };
  res.resolve = res.bind(this, 'resolve');
  res.reject = res.bind(this, 'reject');
  res.progress = res.bind(this, 'progress');

  latestJob = res;

  ({
    load,
    loadLanguage,
    initialize,
    setParameters,
    resetState,
    recognize,
    terminate,
  })[packet.action](packet, res)
    .catch((err) => res.reject(err.toString()));
};

if (typeof process === 'undefined') {
  globalThis.addEventListener('message', ({ data }) => {
    dispatchHandlers(data, (obj, transfer) => postMessage(obj, transfer));
  });
} else {
  parentPort.on('message', (packet) => {
    dispatchHandlers(packet, (obj, transfer) => parentPort.postMessage(obj, transfer));
  });
}

parentPort.postMessage({
  data: 'ready', jobId: 'ready', status: 'resolve', action: 'ready',
});
