const QUERY_TIMEOUT_MS = 20000;
const INGEST_TIMEOUT_MS = 600000;

/**
 * @param {Object} [settings] - Engine settings, as `ENGINE_DEFAULTS` in searchEngine.js.
 */
export const createSearchClient = (settings = {}) => {
  /** @type {?Worker} */
  let worker = null;
  let nextId = 1;
  /** @type {Map<number, {resolve: (v: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout>}>} */
  const pending = new Map();
  /** @type {Map<number, (tiers: ?SearchResponse, cancelled: boolean) => void>} */
  const tierHandlers = new Map();
  /** @type {?{libraryId: ?string}} */
  let openArgs = null;
  let reopen = false;
  let terminated = false;
  /**
   * Documents with `addDoc` calls posted since the last completed `flush`, `reset`, `close`, or worker replacement, keyed by hash.
   * @type {Map<string, {seq: number, resolved: boolean}>}
   */
  const unwritten = new Map();
  let postSeq = 0;
  /** @param {Error} err */
  const failAll = (err) => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
    const waiting = [...tierHandlers.values()];
    tierHandlers.clear();
    for (const handler of waiting) handler(null, false);
  };
  const spawn = () => {
    worker = new Worker(new URL('./searchWorker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const {
        id, ok, result, error, phase, cancelled,
      } = e.data;
      if (phase === 'tiers') {
        const handler = tierHandlers.get(id);
        tierHandlers.delete(id);
        if (!ok) console.warn(`search worker: the fallback tiers failed: ${error}`);
        if (handler) handler(ok ? result : null, !!cancelled);
        return;
      }
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      if (ok) p.resolve(result);
      else {
        tierHandlers.delete(id);
        p.reject(new Error(error));
      }
    };
    worker.onerror = (e) => {
      failAll(new Error(`search worker: ${e.message || 'crashed'}`));
    };
  };
  spawn();
  /**
   * @param {string} op
   * @param {Object} [args]
   * @param {(tiers: ?SearchResponse, canceled: boolean) => void} [onTiers]
   * @returns {Promise<any>}
   */
  const call = (op, args = {}, onTiers = undefined) => new Promise((resolve, reject) => {
    if (terminated || !worker) {
      reject(new Error('The search worker is terminated.'));
      return;
    }
    const id = nextId++;
    const limit = op === 'addDoc' || op === 'addRecords' || op === 'removeDoc' || op === 'open' || op === 'reset' || op === 'flush' ? INGEST_TIMEOUT_MS : QUERY_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      failAll(new Error(`search worker: ${op} did not answer in ${Math.round(limit / 1000)} s; the worker was replaced`));
      // The worker handles one message at a time, so a call that never settles would stall every later call until the worker is replaced.
      worker?.terminate();
      spawn();
      reopen = openArgs !== null;
      const lost = [...unwritten.keys()];
      unwritten.clear();
      if (lost.length) client.onLost?.(lost);
      reject(new Error(`search worker: ${op} did not answer in ${Math.round(limit / 1000)} s`));
    }, limit);
    pending.set(id, { resolve, reject, timer });
    if (onTiers) tierHandlers.set(id, onTiers);
    worker.postMessage({ id, op, args });
  });
  let chain = Promise.resolve();
  let queriesInFlight = 0;
  /** @type {Array<() => void>} */
  const queryWaiters = [];
  /**
   * @param {string} op
   * @param {Object} [args]
   * @param {(tiers: ?SearchResponse, canceled: boolean) => void} [onTiers]
   */
  const serial = (op, args, onTiers = undefined) => {
    // Each call waits here for the one before it to settle, so its timeout never counts time spent queued behind a slow call in the worker.
    const run = chain.then(async () => {
      if (op === 'open') reopen = false;
      else if (reopen) {
        reopen = false;
        try {
          await call('open', { ...openArgs, settings });
        } catch (err) {
          reopen = true;
          throw new Error(`search worker: the replaced worker could not reopen the library: ${err instanceof Error ? err.message : err}`);
        }
      }
      return call(op, args, onTiers);
    });
    chain = run.catch(() => {});
    return run;
  };
  const client = {
    settings,
    /** @type {?(hashes: string[]) => void} Called with buffered document hashes that may have been lost when a timed-out worker was replaced. */
    onLost: null,
    /** @param {?string} libraryId - Null keeps the index in memory, for a surface with no storage of its own. */
    open: (libraryId) => {
      openArgs = { libraryId };
      return serial('open', { libraryId, settings });
    },
    /**
     * Index a document from its saved files.
     * The index holds the document in a batch, and writes the batch at `flush`, when it is full, and before any search.
     * @param {string} hash
     * @param {Blob} records
     * @param {?Blob} work
     */
    addDoc: (hash, records, work) => {
      const seq = ++postSeq;
      unwritten.set(hash, { seq, resolved: false });
      return serial('addDoc', { hash, records, work }).then((added) => {
        const held = unwritten.get(hash);
        if (held && held.seq === seq) held.resolved = true;
        return added;
      });
    },
    /**
     * Flush any buffered documents in the search index to storage.
     * @returns {Promise<void>}
     */
    flush: () => {
      if (!unwritten.size) return Promise.resolve();
      const taken = new Map([...unwritten].map(([hash, held]) => [hash, held.seq]));
      return serial('flush').then(() => {
        for (const [hash, seq] of taken) {
          const held = unwritten.get(hash);
          if (held && held.seq === seq && held.resolved) unwritten.delete(hash);
        }
      });
    },
    /**
     * Return document hashes with `addDoc` calls posted since the last completed `flush`, `reset`, `close`, or worker replacement.
     * Includes calls that are still pending, failed, or awaiting a flush.
     */
    unflushed: () => new Set(unwritten.keys()),
    /**
     * Store a run of page records in the worker for `findRuns`.
     * Replaces any existing run under `hash`.
     * Does not require an open index.
     * @param {string} hash - Worker key for the run.
     * @param {Array<?{bytes: Uint8Array, deflated: boolean}>} records - Encoded page record for each page in the run, or null to skip that page.
     */
    addRecords: (hash, records) => serial('addRecords', { hash, records }),
    /** @param {string} hash - Worker key for the run. */
    removeRecords: (hash) => serial('removeRecords', { hash }),
    /** @param {string} hash */
    removeDoc: (hash) => serial('removeDoc', { hash }),
    /** @param {string} hash @returns {Promise<boolean>} */
    hasDoc: (hash) => serial('hasDoc', { hash }),
    /**
     * @param {string} query
     * @param {{bound?: number, hashes?: string[]}} [opts] - `hashes` restricts results to those documents.
     * @param {(tiers: ?SearchResponse, canceled: boolean) => void} [onTiers] - Called at most once after the query resolves with fallback-tier results, or null when skipped or failed.
     *   Passes null with `canceled` set to true when a later message cancels the fallback tiers.
     * @returns {Promise<SearchResponse>}
     */
    query: (query, opts, onTiers) => {
      queriesInFlight++;
      const run = serial('query', { query, opts }, onTiers);
      const settled = () => {
        queriesInFlight--;
        if (!queriesInFlight) for (const resolve of queryWaiters.splice(0)) resolve();
      };
      run.then(settled, settled);
      return run;
    },
    querying: () => queriesInFlight > 0,
    /** @returns {Promise<void>} */
    queriesSettled: () => new Promise((resolve) => {
      if (queriesInFlight) queryWaiters.push(resolve);
      else resolve();
    }),
    /**
     * @param {string} hash
     * @param {Array<{page: number, marks: Array<[number, number]>}>} pages
     * @returns {Promise<Array<{page: number, snippet: ?Snippet, rects: ?Array<Array<Box>>, dims: ?{width: number, height: number}}>>}
     */
    snippets: (hash, pages) => serial('snippets', { hash, pages }),
    /**
     * Find a document's indexed matches for `query` in page order.
     * Each entry in `matches` lists 0-based word indices on the page as indexed.
     * @param {string} hash
     * @param {string} query
     * @param {Array<{page: number, tier: number, count: number, marks: Array<[number, number]>}>} [near] - Fallback-tier page hits to include in the result.
     * @returns {Promise<{pages: Array<{page: number, count: number, matches: Array<Array<number>>}>}>}
     */
    find: (hash, query, near = []) => serial('find', { hash, query, near }),
    /**
     * Find matches for `query` across stored page runs in reading order.
     * Each `wordIds` array lists 0-based word indices on the page.
     * Rejects if any run is missing, such as after the worker is replaced.
     * @param {Array<{hash: string, first: number}>} runs - Worker key and starting 0-based document page index for each run.
     * @param {string} query
     * @returns {Promise<Array<{pageN: number, wordIds: Array<number>}>>}
     */
    findRuns: (runs, query) => serial('findRuns', { runs, query }),
    stats: () => serial('stats'),
    reset: () => {
      const upTo = postSeq;
      return serial('reset').then(() => {
        for (const [hash, held] of unwritten) if (held.seq <= upTo) unwritten.delete(hash);
      });
    },
    close: () => {
      openArgs = null;
      return serial('close').then(() => unwritten.clear());
    },
    terminate: () => {
      terminated = true;
      failAll(new Error('The search worker is terminated.'));
      worker?.terminate();
      worker = null;
    },
  };
  return client;
};

/**
 * @typedef {Object} Snippet
 * @property {string} text - The page's text around the first match, with runs of leader dots and form blanks left out.
 * @property {Array<[number, number]>} marks - Highlight offsets into `text`.
 * @property {boolean} before - Whether `text` starts inside a word.
 * @property {boolean} after - Whether `text` stops short of the end of a sentence and of the page.
 */

/**
 * @typedef {Object} ResponsePage
 * @property {number} page
 * @property {number} tier - The closest kind of match the page holds.
 *   1 the query's units adjacent in order and 2 the same with a longer word in place of the last.
 *   3 the units in order within a short window, 4 any order within it and 5 anywhere on the page.
 *   The answer lists tiers 1 and 2, and the ranked pass lists 3 to 5 after them.
 * @property {number} count - Occurrences on the page, except in tier 5, where it is the number of the query's units.
 * @property {number} score - BM25 in tier 5, 0 elsewhere.
 * @property {Array<[number, number]>} marks - (position << 1 | span) values of each occurrence's first and last token.
 * @property {?Snippet} snippet
 * @property {?Array<Array<Box>>} rects - Null for a page off the first screen.
 * @property {?{width: number, height: number}} dims
 */
/** @typedef {bbox} Box */

/**
 * @typedef {Object} SearchResponse
 * @property {string} query
 * @property {string[]} terms
 * @property {import('./searchTokenizer.js').QueryUnit[]} units
 * @property {boolean} quoted
 * @property {boolean} [tiersPending]
 * @property {number} matches
 * @property {boolean} bounded
 * @property {boolean} partial - Whether an index file was left out because its list of words beginning with the last word was cut short.
 * @property {number} bound
 * @property {Array<{hash: string, total: number, pages: Array<ResponsePage>}>} docs - Best first, each document's pages best first.
 * @property {{sweep: number, snippets: number, total: number}} ms
 * @property {boolean} [fallbackTiers]
 * @property {number} [found]
 * @property {number} [exactPages]
 */
