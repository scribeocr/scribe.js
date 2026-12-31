/**
 * Process-wide settings.
 * Per-document settings live on `ScribeDoc.defaults` and instance fields, not here.
 * Anything that controls how a specific document or workflow runs belongs there.
 */
export class opt {
  /**
   * Number of workers to use. Must be set prior to initialization.
   * If set to `null` (default), the number of workers will be set up to 6 (browser) or 8 (node),
   * if the system has enough resources.
   * @type {?number}
   */
  static workerN = null;

  /**
   * Run document work (PDF parsing and rendering) on the calling thread instead of in a worker pool, and skip eagerly pre-warming that pool.
   * When running inexpensive operations (no OCR) in the CLI (1 document, no re-used workers),
   * loading workers often slows things down in absolute terms.
   * In all cases, users are better off running the CLI in parallel at the document level (e.g. using GNU Parallel).
   * Worker-only features (OCR recognition, OCR file conversion, font optimization) currently still spawn workers on first use.
   * Must be set prior to initialization.
   */
  static inProcess = false;

  /**
   * Start each worker from a blob of its script's text, which the page fetches.
   * For a host that serves files to pages but not to workers, such as a VS Code webview.
   * The worker scripts must then import nothing and fetch nothing by address.
   * Must be set prior to initialization.
   */
  static fetchWorkerScripts = false;

  /**
   * Custom URL or path to load Tesseract `.traineddata` files from.
   * If `null` (default), files are fetched from the jsdelivr CDN.
   * Set this to a directory containing `<lang>.traineddata.gz` to use a local
   * mirror, useful in sandboxed/offline environments. The path is used as-is
   * with the language code appended, e.g. `${langPath}/eng.traineddata.gz`.
   * @type {?string}
   */
  static langPath = null;

  /**
   * Share the loaded PDF across PDF workers via `SharedArrayBuffer` instead of giving each worker its own clone.
   * In browsers it takes effect only on a cross-origin-isolated page.
   */
  static usePdfSharedBuffer = true;

  /**
   * Host-provided save, called instead of starting a browser download.
   * @type {?((content: Blob | ArrayBuffer | Uint8Array | string, fileName: string) => (void | Promise<void>))}
   */
  static saveAs = null;

  /**
   * Host-provided opener for a document's external links, called instead of `window.open`.
   * @type {?((url: string) => void)}
   */
  static openExternal = null;

  /** Word budget for decoded `OcrPage` objects kept in memory across all open documents. */
  static pageBudget = 300000;

  /**
   * Developer settings.
   * When set, `layoutChunkPages` overrides `opt.pageBudget` with a maximum page count per layout pass.
   * @type {{ disableGPU: boolean, forceGPU: boolean, layoutChunkPages: ?number }}
   */
  static dev = { disableGPU: false, forceGPU: false, layoutChunkPages: null };

  static warningHandler = (x) => console.warn(x);

  static errorHandler = (x) => console.error(x);

  /** @param {ProgressMessage} x */
  // eslint-disable-next-line no-unused-vars
  static progressHandler = (x) => {};
}

/**
 * Per-document input metadata: which input modes are active and basic file info.
 * Each `ScribeDoc` owns one.
 */
export class InputData {
  /** `true` if OCR data exists (whether from upload or built-in engine) */
  xmlMode = [];

  /** `true` if user uploaded pdf */
  pdfMode = false;

  /** @type {?('text'|'ocr'|'image')} */
  pdfType = null;

  /**
   * Per-page raw content measurements (PDF inputs only), one per page.
   * @type {?Array<import('../pdf/ocrPageSelection.js').PageStats|null>}
   */
  pageStats = null;

  /**
   * Per-page boolean: whether OCR was applied to that page in the last recognition run,
   * so its active text layer is OCR rather than native. `null` before any run.
   * @type {?boolean[]}
   */
  ocrApplied = null;

  /**
   * Per-page boolean: whether an edit changed a word that a PDF export writes.
   * `null` until an edit marks a page.
   * @type {?boolean[]}
   */
  wordsEdited = null;

  /**
   * `true` when any page has content that needs OCR: a sizeable image, path-drawn text, image-borne text,
   * a broken-font run, or a full-page scan. It is a recommendation only.
   */
  requiresOCR = false;

  /** `true` if user uploaded image files (.png, .jpeg) */
  imageMode = false;

  /** `true` if ground truth data is uploaded */
  evalMode = false;

  inputFileNames = [];

  defaultDownloadFileName = '';

  pageCount = 0;

  /**
   * How an OCR file whose page count differed from the PDF's was matched onto its pages by page text.
   * `null` when the counts agreed or no OCR file was imported.
   * `droppedWithText` lists the unused OCR pages that carried text, and `pagesWithoutOcr` the pages that received no OCR page, both as 0-based indexes.
   * @type {?{ocrPages: number, matched: number, droppedWithText: number[], pagesWithoutOcr: number[]}}
   */
  ocrPageMatch = null;

  clear() {
    this.xmlMode.length = 0;
    this.pdfMode = false;
    this.pageStats = null;
    this.ocrApplied = null;
    this.wordsEdited = null;
    this.ocrPageMatch = null;
    this.requiresOCR = false;
    this.imageMode = false;
    this.evalMode = false;
    this.inputFileNames = [];
    this.defaultDownloadFileName = '';
    this.pageCount = 0;
  }
}
