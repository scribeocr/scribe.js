// Each cache module is imported where it is used, since a browser cannot load the Node one.
const cache = {
  readCache: async (...args) => {
    let readCacheImp;
    if (typeof process === 'undefined') {
      readCacheImp = (await import('./cache-browser.js')).readCache;
    } else {
      readCacheImp = (await import('./cache-node.js')).readCache;
    }
    return readCacheImp(...args);
  },
  writeCache: async (...args) => {
    let writeCacheImp;
    if (typeof process === 'undefined') {
      writeCacheImp = (await import('./cache-browser.js')).writeCache;
    } else {
      writeCacheImp = (await import('./cache-node.js')).writeCache;
    }
    return writeCacheImp(...args);
  },
  deleteCache: async (...args) => {
    let deleteCacheImp;
    if (typeof process === 'undefined') {
      deleteCacheImp = (await import('./cache-browser.js')).deleteCache;
    } else {
      deleteCacheImp = (await import('./cache-node.js')).deleteCache;
    }
    return deleteCacheImp(...args);
  },
};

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

/**
 * Whether `data` is built as a `.traineddata` file, by the checks Tesseract's own loader makes before it reads any component.
 * The file opens with a count of entries and a table of that many offsets, and each component must lie inside the file.
 * @param {Uint8Array} data
 */
const isTraineddata = (data) => {
  if (data.byteLength < 4) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // Tesseract takes a count over 1000 to mean the file was written in the other byte order.
  let littleEndian = true;
  let entries = view.getUint32(0, true);
  if (entries > 1000) {
    littleEndian = false;
    entries = view.getUint32(0, false);
  }
  if (entries > 1000 || 4 + 8 * entries > data.byteLength) return false;
  const offsets = Array.from({ length: entries }, (_, i) => Number(view.getBigInt64(4 + 8 * i, littleEndian)));
  // A component runs to the next offset the table lists, or to the end of the file.
  const fits = offsets.every((offset, i) => {
    if (offset < 0) return true;
    const end = offsets.slice(i + 1).find((next) => next !== -1) ?? data.byteLength;
    return offset <= end && end <= data.byteLength;
  });
  // Tesseract accepts a table that lists no component, which no engine can start from.
  return fits && offsets.some((offset) => offset >= 0);
};

/**
 * Cache key of one language's data.
 * A request that needs no Legacy components has a key of its own, so data fetched for it is never handed to an engine that needs them.
 * @param {string} lang
 * @param {string} [cachePath]
 * @param {boolean} [lstmOnly]
 */
const cacheKey = (lang, cachePath, lstmOnly) => `${cachePath || '.'}/${lang}${lstmOnly ? '.lstm' : ''}.traineddata`;

/**
 * Load one language's uncompressed `.traineddata`, from the cache when it holds it and from its source otherwise, caching what was fetched.
 * @param {string | { code: string, data: Uint8Array }} langEntry - A language code, or a code with the data to use for it.
 * @param {Object} options
 * @param {string} [options.langPath] - Directory or URL holding `<lang>.traineddata.gz`. The jsdelivr CDN when not set.
 * @param {string} [options.cachePath]
 * @param {'write'|'readOnly'|'refresh'|'none'} [options.cacheMethod]
 * @param {boolean} [options.gzip=true] - Whether the source file is named `.traineddata.gz`.
 * @param {boolean} [options.lstmOnly] - Whether the request needs no Legacy components.
 * @returns {Promise<{ data: Uint8Array, fromCache: boolean }>}
 * @throws {Error} Named `LanguageLoadError`, with the language in its `langs` array, when the data cannot be loaded or is not language data.
 */
export async function loadLangData(langEntry, {
  langPath, cachePath, cacheMethod, gzip = true, lstmOnly,
}) {
  const lang = typeof langEntry === 'string' ? langEntry : langEntry.code;
  const key = cacheKey(lang, cachePath, lstmOnly);

  let data;
  let fromCache = false;
  if (!['refresh', 'none'].includes(cacheMethod)) {
    try {
      const cachedData = await cache.readCache(key);
      if (typeof cachedData !== 'undefined') {
        data = cachedData;
        fromCache = true;
      }
    } catch {
      // Not in the cache.
    }
  }

  // If `langPath` if not explicitly set by the user, the jsdelivr CDN is used.
  // Data supporting the Legacy model is only included if `lstmOnly` is not true.
  // This saves a significant amount of data for the majority of users that use LSTM only.
  const sourceDir = langPath || (lstmOnly ? `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int` : `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`);
  // For Node.js, langPath may be a URL or local file path
  // For the browser version, langPath is assumed to be a URL
  const sourceIsUrl = typeof process === 'undefined' || isURL(sourceDir) || sourceDir.startsWith('moz-extension://') || sourceDir.startsWith('chrome-extension://') || sourceDir.startsWith('file://');
  const source = typeof langEntry === 'string' ? `${sourceIsUrl ? sourceDir.replace(/\/$/, '') : sourceDir}/${lang}.traineddata${gzip ? '.gz' : ''}` : 'the data provided';

  try {
    if (!fromCache) {
      if (typeof langEntry !== 'string') {
        data = langEntry.data;
      } else if (sourceIsUrl) {
        const resp = await fetch(source);
        if (!resp.ok) throw Error(`the server answered ${resp.status}`);
        // A host that answers a missing path with its app page returns 200 and HTML.
        if (/^text\/html\b/i.test(resp.headers.get('content-type') || '')) throw Error('the server answered with an HTML page, not language data');
        data = new Uint8Array(await resp.arrayBuffer());
      } else {
        // (cache.readCache is a generic file read function in Node.js version)
        data = await cache.readCache(source);
      }
    }

    // Check for gzip magic numbers (1F and 8B in hex)
    if ((data[0] === 31 && data[1] === 139) || (data[1] === 31 && data[0] === 139)) {
      const decompressedStream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
      try {
        data = new Uint8Array(await (await new Response(decompressedStream).blob()).arrayBuffer());
      } catch {
        // The stream's own error has an empty message in Node, which would leave the cause blank.
        throw Error('the compressed content is cut short or damaged');
      }
    }
    // An empty or cut-short response, or an error body served with a 200, must not be cached or taken for a language that loaded.
    if (!fromCache && !isTraineddata(data)) throw Error('the content is not language data');
  } catch (err) {
    throw Object.assign(new Error(`Could not load the language data for "${lang}" from ${source}: ${err instanceof Error ? err.message : err}`), { name: 'LanguageLoadError', langs: [lang] });
  }

  // A cache entry that is not language data is left for a load from the source, which replaces it unless the cache is read-only.
  // Rejecting here instead would fail every later load, since the entry is deleted only once an engine fails to start on it.
  if (fromCache && !isTraineddata(data)) {
    return loadLangData(langEntry, {
      langPath, cachePath, cacheMethod: cacheMethod === 'readOnly' ? 'none' : 'refresh', gzip, lstmOnly,
    });
  }

  if (!fromCache && ['write', 'refresh', undefined].includes(cacheMethod)) {
    try {
      await cache.writeCache(key, data);
    } catch {
      // The data is loaded either way.
    }
  }

  return { data, fromCache };
}

/**
 * Delete one language's entry from the cache.
 * @param {string} lang
 * @param {Object} options
 * @param {string} [options.cachePath]
 * @param {boolean} [options.lstmOnly]
 */
export const deleteLangCache = (lang, { cachePath, lstmOnly }) => cache.deleteCache(cacheKey(lang, cachePath, lstmOnly));
