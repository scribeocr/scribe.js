import { OEM, PSM } from './constants.js';
import { base64ToBytes } from '../js/utils/imageUtils.js';
import { Worker } from '../js/utils/crossOriginWorker.js';
import { loadLangData } from './worker-script/utils/langData.js';

const loadImage = async (image) => {
  if (typeof image === 'string') return base64ToBytes(image);
  if (image instanceof Uint8Array) return image;
  return new Uint8Array(image instanceof Blob ? await new Response(image).arrayBuffer() : image);
};

/** @typedef {TessImageLike} ImageLike */
/** @typedef {TessRecognizeOptions} RecognizeOptions */
/** @typedef {TessOutputFormats} OutputFormats */
/** @typedef {TessRecognizeResult} RecognizeResult */
/** @typedef {TessPage} Page */

export class TessWorker {
  static #workerCounter = 0;

  static #jobCounter = 0;

  static PSM = PSM;

  static OEM = OEM;

  #id;

  #worker = null;

  #promises = {};

  #currentLangs;

  #currentOem;

  #currentConfig;

  #options;

  #logger;

  #errorHandler;

  #workerRes;

  constructor(langs = 'eng', oem = OEM.LSTM_ONLY, _options = {}, config = {}) {
    const {
      logger,
      errorHandler,
      ...options
    } = {
      logger: () => {},
      ..._options,
    };

    this.#id = `Worker-${TessWorker.#workerCounter}-${Math.random().toString(16).slice(3, 8)}`;
    this.#logger = logger;
    this.#errorHandler = errorHandler;
    this.#options = options;
    this.#currentLangs = typeof langs === 'string' ? langs.split('+') : langs;
    this.#currentOem = oem;
    this.#currentConfig = config;

    TessWorker.#workerCounter += 1;

    this.#workerRes = this.#initWorker(langs, oem, config);
  }

  get id() {
    return this.#id;
  }

  get worker() {
    return this.#worker;
  }

  get ready() {
    return this.#workerRes;
  }

  static async create(langs = 'eng', oem = OEM.LSTM_ONLY, options = {}, config = {}) {
    const instance = new TessWorker(langs, oem, options, config);
    try {
      await instance.ready;
    } catch (err) {
      // No caller holds the instance of a failed start, so nothing else could stop its worker thread.
      await instance.terminate();
      throw err;
    }
    return instance;
  }

  /**
   * Load the data of `langs` into the cache without creating an engine.
   * Reads and writes the cache entries an engine created with the same `oem` and `options` would.
   * @param {string | string[]} langs
   * @param {number} oem
   * @param {Object} options - As for `create`.
   * @throws {Error} Named `LanguageLoadError` when a language's data cannot be loaded.
   */
  static async loadLanguageData(langs, oem, options) {
    const loadOptions = TessWorker.#languageOptions(oem, options);
    await Promise.all((typeof langs === 'string' ? langs.split('+') : langs).map((lang) => loadLangData(lang, loadOptions)));
  }

  /**
   * The language-load options of an engine in mode `oem`.
   * @param {number} oem
   * @param {Object} options - As for `create`.
   */
  static #languageOptions(oem, options) {
    return {
      langPath: options.langPath,
      dataPath: options.dataPath,
      cachePath: options.cachePath,
      cacheMethod: options.cacheMethod,
      gzip: options.gzip,
      lstmOnly: [OEM.LSTM_ONLY, OEM.TESSERACT_LSTM_COMBINED].includes(oem) && !options.legacyLang,
    };
  }

  async #initWorker(langs, oem, config) {
    let workerResReject;
    let workerResResolve;
    const workerRes = new Promise((resolve, reject) => {
      workerResResolve = resolve;
      workerResReject = reject;
    });

    const readyPromise = new Promise((resolve, reject) => {
      this.#promises['ready-ready'] = { resolve, reject, func: 'ready' };
    });

    const workerError = (event) => { workerResReject(event.message); };

    if (typeof process === 'undefined') {
      this.#worker = new Worker(new URL('./worker-script/index.js', import.meta.url), { type: 'module' });
      this.#worker.onerror = workerError;
      this.#worker.onmessage = (event) => this.#messageHandler(event.data, workerResReject);
    } else {
      const { Worker: WorkerNode } = await import('node:worker_threads');
      this.#worker = new WorkerNode(new URL('./worker-script/index.js', import.meta.url));
      this.#worker.on('error', workerError);
      this.#worker.on('message', (data) => this.#messageHandler(data, workerResReject));
    }

    await readyPromise;

    try {
      await this.#loadInternal();
      await this.#loadLanguageInternal(langs);
      await this.#initializeInternal(langs, oem, config);
      workerResResolve(this);
    } catch (err) {
      workerResReject(err);
    }

    return workerRes;
  }

  #messageHandler(data, workerResReject) {
    const {
      jobId, status, action, data: responseData,
    } = data;
    const promiseId = `${action}-${jobId}`;

    if (status === 'resolve') {
      this.#promises[promiseId].resolve({ jobId, data: responseData });
      delete this.#promises[promiseId];
    } else if (status === 'reject') {
      const pending = this.#promises[promiseId];
      delete this.#promises[promiseId];
      // A failed language load arrives as name and message, since an error's name does not survive the copy between threads.
      const reason = responseData?.name === 'LanguageLoadError' ? Object.assign(new Error(responseData.message), { name: responseData.name, langs: responseData.langs }) : responseData;
      if (pending) pending.reject(reason);
      if (action === 'load') workerResReject(reason);
      if (this.#errorHandler) {
        this.#errorHandler(reason);
      } else if (!pending) {
        // In Node a throw here is an uncaught exception that kills the thread hosting this worker, so a rejection already delivered above is not thrown as well.
        // An error nobody awaits is still thrown, so it is not lost.
        throw reason instanceof Error ? reason : Error(reason);
      }
    } else if (status === 'progress') {
      this.#logger({ ...responseData, userJobId: jobId });
    }
  }

  #send(packet) {
    this.#worker.postMessage(packet);
  }

  #startJob(action, payload, jobId) {
    const id = jobId ?? `Job-${TessWorker.#jobCounter++}-${Math.random().toString(16).slice(3, 8)}`;
    return new Promise((resolve, reject) => {
      const promiseId = `${action}-${id}`;
      this.#promises[promiseId] = { resolve, reject };
      this.#send({
        workerId: this.#id,
        jobId: id,
        action,
        payload,
      });
    });
  }

  #loadInternal(jobId) {
    return this.#startJob('load', {
      options: {
        vanillaEngine: this.#options.vanillaEngine,
        logging: this.#options.logging,
      },
    }, jobId);
  }

  #loadLanguageInternal(langs, jobId) {
    return this.#startJob('loadLanguage', { langs, options: TessWorker.#languageOptions(this.#currentOem, this.#options) }, jobId);
  }

  #initializeInternal(langs, oem, config, jobId) {
    return this.#startJob('initialize', { langs, oem, config }, jobId);
  }

  reinitialize(langs = 'eng', oem, config, jobId) {
    const _oem = oem || this.#currentOem;
    this.#currentOem = _oem;

    const _config = config || this.#currentConfig;
    this.#currentConfig = _config;

    const langsArr = typeof langs === 'string' ? langs.split('+') : langs;
    const _langs = langsArr.filter((x) => !this.#currentLangs.includes(x));

    if (_langs.length > 0) {
      // A language counts as loaded only once its data is in, so a load that failed is retried next time rather than skipped.
      return this.#loadLanguageInternal(_langs, jobId)
        .then(() => {
          this.#currentLangs.push(..._langs);
          return this.#initializeInternal(langs, _oem, _config, jobId);
        });
    }

    return this.#initializeInternal(langs, _oem, _config, jobId);
  }

  setParameters(params = {}, jobId) {
    return this.#startJob('setParameters', { params }, jobId);
  }

  /**
   * Reset what the engine accumulated from the pages it recognized.
   * Parameters, language and the loaded image are untouched.
   */
  resetState(jobId) {
    return this.#startJob('resetState', {}, jobId);
  }

  /**
   * @param {ImageLike} image
   * @param {Partial<RecognizeOptions>} opts
   * @param {Partial<OutputFormats>} output
   * @param {string} [jobId]
   * @returns {Promise<RecognizeResult>}
   */
  async recognize(image, opts = {}, output = {
    blocks: true, text: true,
  }, jobId) {
    return this.#startJob('recognize', { image: await loadImage(image), options: opts, output }, jobId);
  }

  async terminate() {
    if (this.#worker !== null) {
      await this.#worker.terminate();
      this.#worker = null;
    }
  }
}
