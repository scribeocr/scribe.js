<!-- Hand-maintained API reference. Update it alongside changes to the public API in
     scribe.js and js/containers/scribeDoc.js. -->

# API Reference

This is a reference for the Scribe.js public API. For task-oriented documentation and examples,
start with the [Guide](./guide.md).

The package's default export (`import scribe from 'scribe.js-ocr'`) exposes the top-level
functions below, the [`ScribeDoc`](#scribedoc) class, the [`opt`](#scribeopt) configuration
object, and a [`utils`](#scribeutils) namespace.

## Contents

- [Top-level functions](#top-level-functions)
  - [`scribe.init`](#scribeinitparams)
  - [`scribe.openDocument`](#scribeopendocumentfiles)
  - [`scribe.extractText`](#scribeextracttextfiles-langs-outputformat-options)
  - [`scribe.extractTextDir`](#scribeextracttextdirinputdir-outputdir-options)
  - [`scribe.extractTextDirIter`](#scribeextracttextdiriterinputdir-options)
  - [`scribe.terminate`](#scribeterminate)
- [`scribe.opt`](#scribeopt)
- [`scribe.ScribeDoc.defaults`](#scribescribedocdefaults)
- [`scribe.utils`](#scribeutils)
- [Other top-level exports](#other-top-level-exports)
- [ScribeDoc](#scribedoc)
  - [Properties](#properties)
  - [Text](#text-methods)
  - [Import](#import-methods)
  - [Recognition](#recognition-methods)
  - [Export](#export-methods)
  - [Layout and tables](#layout-and-table-methods)
  - [Annotations](#annotation-methods)
  - [Rendering](#rendering-methods)
  - [Fonts](#font-methods)
  - [Lifecycle](#lifecycle-methods)
- [Data model](#data-model)

---

## Top-level functions

### `scribe.init(params?)`

Pre-load shared resources. Optional — the OCR engine and built-in fonts load automatically on
first use; pre-loading only reduces first-use latency. Each document's PDF renderer is created
lazily when that document opens a PDF.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `params.ocr` | `boolean` | `false` | Load the OCR engine. |
| `params.font` | `boolean` | `false` | Load the built-in fonts. |
| `params.ocrParams` | `Object` | `{}` | Parameters forwarded to OCR initialization. |

Returns `Promise<void>`.

### `scribe.openDocument(files)`

Open a new document from the provided files and return a handle to it. Equivalent to constructing
a [`ScribeDoc`](#scribedoc) and calling [`importFiles`](#docimportfilesfiles). Multiple documents
can be open at once; each operates on its own state.

| Parameter | Type | Description |
| --- | --- | --- |
| `files` | `Array<File>` \| `FileList` \| `Array<string>` \| [`SortedInputFiles`](#sortedinputfiles) | Files to import. A single array is sorted by extension; `ArrayBuffer` inputs require a `SortedInputFiles` object. |

Returns `Promise<ScribeDoc>`. Rejects with `No supported files found.` when no file is of a supported
type (see [Supported input types](./guide.md#supported-input-types)).

### `scribe.extractText(files, langs?, outputFormat?, options?)`

Convenience entry point that runs import, recognition, and export in one call. By default,
existing text is extracted from text-native PDFs; otherwise text is produced with OCR. Intended
for quick scripts and exploration: this call hides progress events, warning and error
handlers, recognition options, per-word OCR data, and the ability to produce more than one
output. Application code should use [`openDocument`](#scribeopendocumentfiles) and the
document's own methods.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `files` | same as `openDocument` | — | Files to process. |
| `langs` | `Array<string>` | `['eng']` | OCR languages. |
| `outputFormat` | export format string | `'txt'` | Any format accepted by [`exportData`](#docexportdataformat-options). |
| `options.skipRecPDFTextNative` | `boolean` | `true` | Skip OCR for text-native PDFs. |
| `options.skipRecPDFTextOCR` | `boolean` | `false` | Skip OCR for image PDFs that already have an invisible text layer. |

Returns `Promise<string \| ArrayBuffer>`.

### `scribe.extractTextDir(inputDir, outputDir, options?)`

Extract existing text without OCR from every supported PDF or image in `inputDir` and write one
output file per input and format under `outputDir`. Use
[`scribe.extractTextDirIter`](#scribeextracttextdiriterinputdir-options) to receive exports in
memory without writing files.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `inputDir` | `string` | — | Directory to read supported PDF and image files from. |
| `outputDir` | `string` | — | Directory to write output files into, mirroring the input tree. |
| `options.format` | `string \| Array<string>` | `'txt'` | Format or list of formats (`'pdf'`, `'hocr'`, `'docx'`, `'xlsx'`, `'txt'`, `'html'`, `'md'`, `'scribe'`, `'json'`; aliases `'text'`, `'scribe.json'`), as a single name, comma-separated string, or array. |
| `options.recursive` | `boolean` | `false` | Recurse into subdirectories (symbolic links to directories are skipped). |
| `options.workers` | `number` | `4` | Number of documents extracted in parallel. |
| `options.reflow` | `boolean` | `true` | Combine lines into paragraphs (`'txt'`, `'md'`, `'docx'`). |
| `options.lineNumbers` | `boolean` | `false` | Prefix each line with `page:line` (`'txt'` only). |
| `options.charBoxes` | `boolean` | `false` | Include per-character bounding boxes in `'scribe'` and `'json'` exports. |
| `options.overwrite` | `boolean` | `false` | Overwrite existing outputs; when `false`, skips inputs whose requested outputs all exist and writes only missing formats. |
| `options.skipImageBased` | `boolean` | `false` | Skip PDFs that have no embedded text or OCR layer (`pdfType === 'image'`). |
| `options.onProgress` | `(p: { inputPath: string, ok: boolean, extracted: number, skipped: number }) => void` | — | Called after each file with running counts (`skipped` sums all non-extracted counts). |

Returns `Promise<{ extracted: number, skipped: number, skippedExisting: number, skippedImageBased: number, sameAsInput: number, notAttempted: number, failures: Array<{ inputPath: string, error: { name?: string, message: string, code?: string } }> }>`. Parse failures increment `skipped`, output collisions increment `sameAsInput`, and inputs left unrun after mid-batch worker failure increment `notAttempted`. All three are recorded in `failures` without rejecting. Throws in browsers, on an unknown or empty `options.format`, when `inputDir` cannot be opened, or when an initial worker fails to start. (Async)

### `scribe.extractTextDirIter(inputDir, options?)`

Stream existing text without OCR from every supported PDF or image in `inputDir`, yielding one
result per file in completion order without writing files. Single-format string calls yield `text`
and `outputPath`, while array or multi-format comma-separated calls yield `texts` and `outputPaths`
keyed by format.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `inputDir` | `string` | — | Directory to read supported PDF and image files from. |
| `options.outputDir` | `string` | — | Directory used to compute `outputPath`/`outputPaths` and skip colliding or already-exported files. |
| Other `options` keys | as in [`extractTextDir`](#scribeextracttextdirinputdir-outputdir-options) | matching default | Accepts `format`, `recursive`, `workers`, `reflow`, `lineNumbers`, `charBoxes`, `overwrite`, and `skipImageBased`. |

Returns `AsyncGenerator<{ inputPath: string, text?: string \| ArrayBuffer \| Uint8Array, texts?: Object<string, string \| ArrayBuffer \| Uint8Array>, error?: { name?: string, message: string, code?: string }, skipReason?: 'exists' \| 'sameAsInput' \| 'imageBased', outputPath?: string, outputPaths?: Object<string, string> }>`. Throws under the same conditions as [`extractTextDir`](#scribeextracttextdirinputdir-outputdir-options).

### `scribe.terminate()`

Release every resource Scribe.js holds: each open document (via [`doc.close()`](#docclose)), then
the shared general/OCR worker pool and built-in fonts. Call this before a Node process exits —
worker threads keep the event loop alive, so a process that skips it never exits.

A later [`openDocument`](#scribeopendocumentfiles) re-initializes the shared resources.
To release one document while the rest of the program keeps running, use
[`doc.close()`](#docclose) instead. Returns `Promise<void>`.

---

## `scribe.opt`

Process-wide configuration: worker count, asset paths, and handler callbacks shared across every
document. Set properties before the relevant operation; `workerN` must be set before workers
initialize. See [`js/containers/app.js`](../js/containers/app.js) for the complete, authoritative
list.

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `workerN` | `?number` | `null` | Worker count. `null` means up to 6 (browser) / 8 (Node). |
| `pageBudget` | `number` | `300000` | Maximum words of decoded page text kept in memory across open documents. Least-recently-read pages above the budget are stored as compact records until read again. |
| `langPath` | `?string` | `null` | Directory containing `<lang>.traineddata.gz`. `null` means fetch from the jsdelivr CDN. |
| `usePdfSharedBuffer` | `boolean` | `true` | Share loaded PDF bytes across PDF workers via `SharedArrayBuffer` instead of copying per worker. In browsers it takes effect only on a cross-origin-isolated page (`COOP`/`COEP`). |
| `progressHandler` | `(msg) => void` | no-op | Called with progress messages during recognition and export. |
| `warningHandler` | `(msg) => void` | `console.warn` | Called when Scribe.js emits a warning. |
| `errorHandler` | `(msg) => void` | `console.error` | Called when Scribe.js emits an error. |

## `scribe.ScribeDoc.defaults`

Per-document settings — import, recognition, and export behavior. Every export, recognition,
and import function resolves a setting as `options.X ?? ScribeDoc.defaults.X`, so mutating
`ScribeDoc.defaults` changes the default for every subsequent call, and passing `options.X` to
`exportData`, `download`, `importFiles`, or `recognize` overrides it for that one call. See
[`js/containers/scribeDocDefaults.js`](../js/containers/scribeDocDefaults.js) for the complete,
authoritative list.

Frequently used: `displayMode`, `colorMode`, `autoRotate`, `reflow`, `lineNumbers`,
`removeMargins`, `includeImages`, `usePDFText`, `keepPDFTextAlways`, `confThreshHigh`,
`confThreshMed`, `overlayOpacity`, `addOverlay`, `compressScribe`, `includeExtraTextScribe`,
`keepRawData`, `skipFontOpt`, `saveDebugImages`, `docxLineSplitMode`.

## `scribe.utils`

A namespace of helper functions, grouped by area. These are advanced building blocks; most
workflows do not need them.

- **OCR:** `assignParagraphs`, `calcConf`, `calcEvalStatsDoc`, `mergeOcrWords`,
  `checkOcrWordsAdjacent`, `splitOcrWord`, `ocr` (OCR object constructors and helpers).
- **Layout / tables:** `calcColumnBounds`, `calcTableBbox`, `extractSingleTableContent`,
  `detectTablesInPage`, `makeTableFromBbox`.
- **Fonts:** `calcWordMetrics`.
- **Export:** `writePdf`, `writeHocr`, `writeText`, `writeXlsx`, `writeXlsxFromRows`,
  `replaceType3FontsWithCorrected`, `extractType3DistinctGlyphs`.
- **Misc:** `calcBoxOverlap`, `convertToCSV`, `replaceSmartQuotes`, `getRandomAlphanum`,
  `countSubstringOccurrences`, `coords`, `imageStrToBlob`, `saveAs`.
- **Debug (Node.js):** `writeDebugCsv`, `drawDebugImages`, `dumpDebugImages`, `dumpHOCR`.

## Other top-level exports

- `scribe.ScribeDoc` — the [`ScribeDoc`](#scribedoc) class.
- `scribe.combineOCRPage` — merge one OCR page into another.
- `scribe.createTablesFromText` / `scribe.extractTextFromTables` — table extraction helpers.
- `scribe.layout` — layout object definitions.

---

## ScribeDoc

A single document being processed, holding its imported pages, OCR text, layout, and fonts.
Create one with [`scribe.openDocument`](#scribeopendocumentfiles) (recommended) or `new
scribe.ScribeDoc()` followed by [`doc.importFiles`](#docimportfilesfiles).

### Properties

| Property | Type | Description |
| --- | --- | --- |
| `id` | `number` | Process-unique id, used to namespace this document's fonts. |
| `inputData` | `InputData` | Input modes and file metadata (see [Data model](#inputdata)). |
| `pageCount` | `number` | Number of pages in the document. |
| `layers` | `Array<string>` | Names of the document's text layers, in the order they were added. |
| `activeLayer` | `?string` | Name of the layer that `getPage` and exports read by default, `null` when no layer is active. Assigning a name not in `layers` throws. |
| `ocrRaw` | `Object<string, Array<string>>` | Raw OCR source data (kept when `ScribeDoc.defaults.keepRawData`). |
| `pageMetrics` | `Array<PageMetrics>` | Per-page dimensions and rotation. |
| `layoutRegions` | `{ pages: Array<LayoutPage> }` | User-drawn layout regions, one `boxes` dict per page. A region's `type` is `'order'` (reading-order priority), `'exclude'` (drop the text under it), or `'image'` (render the rectangle as an image cropped from the page raster). |
| `layoutDataTables` | `{ pages: Array<LayoutDataTablePage> }` | Detected data tables. |
| `annotations` | `{ pages: Array<Array<AnnotationHighlight>> }` | Highlight annotations. |
| `fonts` | `DocFonts` | Document-scoped font container. |
| `images` | `ImageStore` | Document-scoped image cache. |
| `debug` | `{ debugImg: {...} }` | Debug visualization images. |

### Text methods

#### `doc.getPage(n, options?)`

Read one page of this document's text.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `n` | `number` | — | 0-based page index. |
| `options.layer` | `string` | active layer | Name of the text layer to read, one of `doc.layers`. |
| `options.detail` | `boolean` | `false` | Populate character boxes (`word.chars`) on each word. |

Returns `OcrPage | null | undefined`, or `null` / `undefined` when the layer has no page at `n`.

#### `doc.insertParsedPage(n, page, options)`

Install a parsed `OcrPage` at index `n` of a text layer.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `n` | `number` | — | 0-based page index. |
| `page` | `OcrPage` | — | Parsed page to store. |
| `options.layer` | `string` | — | Target text layer name (created if absent). `engineName` is accepted as an alias. |
| `options.dataTables` | `LayoutDataTablePage` | — | Detected data tables for page `n`. |
| `options.warn` | `Object<string, string>` | `{}` | Conversion warnings for page `n`. |
| `options.mainData` | `boolean` | `true` | Update `doc.pageMetrics[n]` with `page`'s dimensions, creating it when the slot has none. |
| `options.setActive` | `boolean` | `true` | Make `layer` the active layer. |
| `options.hocrSource` | `?HocrSourcePage` | — | Preserved hOCR source markup for round-trip hOCR export. |

Returns `void`.

### Import methods

#### `doc.importFiles(files)`

Import files into this document, replacing any current contents. A single array is sorted by
extension; `ArrayBuffer` inputs require a [`SortedInputFiles`](#sortedinputfiles) object. See
[Supported input types](./guide.md#supported-input-types) for the extensions accepted.

| Parameter | Type |
| --- | --- |
| `files` | `Array<File>` \| `FileList` \| `Array<string>` \| `SortedInputFiles` |

Returns `Promise<void>`. (Async)

#### `doc.importFilesSupp(files, ocrName)`

Import supplemental OCR files (e.g. an alternate OCR version or ground truth) under `ocrName`,
without changing the active layer.

| Parameter | Type | Description |
| --- | --- | --- |
| `files` | `Array<File>` \| `FileList` \| `Array<string>` \| `SortedInputFiles` | OCR files. |
| `ocrName` | `string` | Name of the text layer to store the version under. |

Returns `Promise<void>`. (Async)

### Recognition methods

#### `doc.recognize(options?)`

Recognize all of this document's pages with the OCR engine. The recognized text becomes the
active layer.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `'speed' \| 'quality'` | `'quality'` | Convenience mode (`speed` -> LSTM, `quality` -> Legacy). |
| `langs` | `Array<string>` | `['eng']` | Languages in the document. |
| `modeAdv` | `'lstm' \| 'legacy' \| 'combined'` | `'combined'` | Engine selection. Overrides `mode`. |
| `ocrPages` | `'all' \| 'auto' \| 'autoShallow' \| 'autoDeep' \| 'none' \| Array<boolean>` | `ScribeDoc.defaults.ocrPages` (`'all'`) | Which pages to send to OCR: `'autoShallow'` runs OCR only on scanned pages and pages with broken font encodings; `'autoDeep'` (alias `'auto'`) also checks pages whose inline images or vector paths may contain text; `'none'` skips OCR; `'all'` runs OCR on every page; or pass a boolean array indexed by 0-based page number. In automatic modes on text-native PDFs (or PDFs with a kept OCR layer), OCR replaces a page's text only when it finds text missing from the PDF layer. |
| `minOcrLayerAccuracy` | `number \| null` | `ScribeDoc.defaults.minOcrLayerAccuracy` (`null`) | Minimum estimated word accuracy (`0`–`1`) required to keep an existing OCR text layer. Layers scoring below this threshold (or containing under 50 words) are re-recognized, while detected non-English or non-Latin layers are kept as-is (see [`OcrLayerQuality`](#ocrlayerquality)). Applies only when `langs` is `['eng']` and `ocrPages` is automatic (or omitted, which defaults `ocrPages` to `'autoShallow'`). |
| `combineMode` | `'conf' \| 'data' \| 'none'` | `'data'` | How to combine with existing OCR data. |
| `vanillaMode` | `boolean` | `false` | Use the unmodified Tesseract.js model. |
| `config` | `Object<string, string>` | `{}` | Raw Tesseract config parameters. |
| `model` | `RecognitionModel` | — | Custom recognition model (cloud adapters). |
| `modelOptions` | `Object` | `{}` | Options forwarded to the custom model. |
| `signal` | `AbortSignal` | — | Cancel a custom-model run; completed pages are preserved. |

Returns `Promise<void>`. (Async)

#### `doc.estimateOcrLayerQuality(options?)`

Estimate the word accuracy of an English PDF's existing OCR text layer without running recognition. Detected text in common non-English Latin-script languages returns `status: 'not-english'` without a score; undetected or other Latin-script text is scored against English.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `options.minAccuracy` | `number` | `0.93` | Accuracy threshold (`0`–`1`) used to compute `belowMinAccuracy`. |

Returns `Promise<OcrLayerQuality>` (see [`OcrLayerQuality`](#ocrlayerquality)). (Async)

#### `doc.compareOCR(layerA, layerB, options?, progressCallback?)`

Compare two of this document's text layers page by page.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `layerA` | `string` | — | Name of a text layer, or `'active'`. |
| `layerB` | `string` | — | Name of a text layer, or `'active'`. |
| `options` | `Object` | — | Comparison options. `ignorePunct`, `ignoreCap`, `confThreshHigh` and `confThreshMed` default to their `ScribeDoc.defaults` values. |
| `progressCallback` | `function` | `null` | Called once per page, compared or skipped. |

Returns `Promise<{ ocr, metrics, debug, errors }>`, each an array by 0-based page index. A page
missing from either layer is skipped. (Async)

#### `doc.recognizePageImp(n, legacy, lstm, areaMode, tessOptions?, debugVis?, langs?, vanillaMode?, signal?)`

Recognize one page, or one box on it, with the engines named.
Most callers should use [`recognize`](#docrecognizeoptions) instead. The result is returned and the document's text is left as it is.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `n` | `number` | — | 0-based page index. |
| `legacy` | `boolean` | — | Run the Legacy engine. |
| `lstm` | `boolean` | — | Run the LSTM engine. |
| `areaMode` | `boolean` | — | Recognize only `tessOptions.rectangle` from a deskewed crop of the page, without running skew detection or modifying the page's angle. |
| `tessOptions` | `Object` | `{}` | Engine options: `rectangle`, a `{ left, top, width, height }` box in 1x pixels on the deskewed page (rotated by the page's angle when over 0.05 degrees) and clipped to page bounds; `upscale`; and any Tesseract parameter by name. |
| `debugVis` | `boolean` | `false` | Also return the engine's layout visualization as `recognize.debugVis`. |
| `langs` | `?Array<string>` | `null` | Languages for this call; `null` keeps the loaded engine's, or loads `['eng']` when none is loaded. |
| `vanillaMode` | `boolean` | `false` | Use the unmodified upstream Tesseract.js engine. |
| `signal` | `?AbortSignal` | `null` | Cancels the call; a page still waiting for a worker is not sent. |

Returns `Promise<{ recognize, convert, recognitionTime }>`: `recognize` is the engine's output, `convert.page.pageObj` the recognized `OcrPage`, and `recognitionTime` the job's time in ms. Throws when neither engine is named, when the page has no image, when the box lies outside the page in `areaMode`, and when `signal` aborts (`AbortError`). (Async)

#### `doc.evalOCRPage(params)`

Evaluate the OCR accuracy of a single page or line against ground truth.

| `params` field | Type | Description |
| --- | --- | --- |
| `page` | `OcrPage \| OcrLine` | The page or line to evaluate. |
| `func` | `function` | Optional scoring function. |
| `view` | `boolean` | Whether to produce a visualization. |

Returns `Promise<Object>` with evaluation metrics. (Async)

### Export methods

#### `doc.exportData(format?, options?)`

Export this document's active OCR data to the specified format.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `format` | `'pdf' \| 'hocr' \| 'alto' \| 'docx' \| 'html' \| 'xlsx' \| 'txt' \| 'text' \| 'md' \| 'scribe'` | `'txt'` | Output format. |
| `options.minPage` | `number` | `0` | First page to export. |
| `options.maxPage` | `number` | `-1` | Last page (inclusive); `-1` means the last page. |
| `options.pageArr` | `Array<number>` | `null` | Explicit 0-based page indices. Overrides `minPage`/`maxPage`. |
| `options.layer` | `string` | active layer | Name of the text layer to export. `ocrName` is accepted as an alias. |
| `options.sanitize` | `boolean \| Object` | `false` | For `'pdf'` overlays on an input PDF, strip identifying metadata (`/Info`, XMP, `/PieceInfo`, embedded files, image EXIF, actions, prior revisions, and signatures) while keeping visible pages unchanged. Pass `true` for the defaults, or an object with booleans `stripStructTree`, `stripPageLabels`, `stripViewerPrefs`, and `dropOCProperties` to also remove structures kept by default. |

Returns `Promise<string \| ArrayBuffer>`. Text formats and uncompressed `.scribe` exports return a
`string`. PDF, Word, Excel, and compressed `.scribe` exports return an `ArrayBuffer`. (Async)

#### `doc.download(format, fileName, options?)`

Run [`exportData`](#docexportdataformat-options) and save the result as a browser download or a
local file in Node, unless `scribe.opt.saveAs` overrides saving. Normalizes the extension of
`fileName` to match `format`, using `.xml` for ALTO and `.json` for uncompressed session output.
Accepts the same `options` as `exportData`. Returns `Promise<void>`. (Async)

### Layout and table methods

#### `doc.deleteLayoutRegion(region, n)`

Remove a layout region (matched by `region.id`) from page `n`.

#### `doc.deleteLayoutDataTable(table, n)`

Remove a data table (matched by `table.id`) from page `n`.

#### `doc.serializeLayoutDataTables()`

Serialize the document's data tables to a JSON string, stripping circular references. Returns
`string`.

### Annotation methods

#### `doc.addHighlights(highlights)`

Add highlight annotations using `page:line` references or page-level quote matching. Returns an
object summarizing applied highlights (`{ highlightsApplied, totalLinesHighlighted, groups }`).

#### `doc.clearHighlights()`

Remove all highlights previously added by `addHighlights`.

### Rendering methods

#### `doc.renderPageStatic(page, options?)`

Render a page's image with its text drawn over it.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `page` | `OcrPage` | — | The page to draw. |
| `options.autoRotate` | `boolean` | `ScribeDoc.defaults.autoRotate` (`true`) | Deskew the page image and draw text horizontally when `true`, or keep the original page skew and rotate text by the page's angle when `false`. |

Returns `Promise<Uint8Array>`: the drawing as PNG bytes. (Async)

#### `doc.renderPageImage(n, options?)`

Render a PDF page to an image.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `n` | `number` | — | 0-based page index. |
| `options.dpi` | `number` | `300` | Render resolution in dots per inch (`72` matches PDF point size). |
| `options.format` | `'png' \| 'jpeg' \| 'webp' \| 'bitmap'` | `'png'` | Output encoding. |
| `options.quality` | `number` | `0.6` | JPEG or WebP quality, `0-1`. |

Returns `Promise<{ bytes?: Uint8Array, bitmap?: ImageBitmap, ok: boolean, dpi: number, failReason?: string, failDetail?: string }>`. The image is in `bytes` for `'png'`, `'jpeg'` and `'webp'`, and in `bitmap` for `'bitmap'` (falling back to PNG `bytes` in Node.js). `dpi` reports the actual rendered resolution (lower than `options.dpi` when capped at 3500 pixels wide). On render failure, `ok` is `false` and `bytes` holds a blank PNG. Throws if page `n` is not backed by a PDF. (Async)

### Font methods

#### `doc.addFont(src)`

Register a custom `.ttf`, `.otf`, or `.woff` font file on this document under its OpenType `family` and detected `style`. Set `word.style.font` to `family` to render pages and export PDFs in that font for words matching an added `style`. Words in unadded styles fall back to a built-in font, and later files with the same `family` and `style` are ignored.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `src` | `ArrayBuffer` | — | Raw font file bytes (`.ttf`, `.otf`, or `.woff`). |

Returns `Promise<{ family: string, style: 'normal' | 'italic' | 'bold' | 'boldItalic' }>`. (Async)

#### `doc.runOptimization(layer?, pages?)`

Build the document's optimized fonts and choose its default fonts by scoring the candidates against its page images.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `layer` | `string` | `'active'` | Name of a text layer, or `'active'`. |
| `pages` | `Array<number>` | the first five pages | 0-based indices of the pages to score; a page with no text in `layer` is skipped. |

Returns `Promise<boolean>`: whether optimized fonts are enabled. (Async)

#### `doc.enableFontOpt(enable, force?)`

Enable or disable use of optimized fonts for this document, syncing the change to worker threads.
Optimized fonts must already exist (via `runOptimization`). Returns `Promise<void>`. (Async)

### Lifecycle methods

#### `doc.preloadPdfWorkers()`

Spawn this document's PDF worker pool ahead of any [`importFiles`](#docimportfilesfiles) call so
the workers are already running by the time a PDF arrives. The pool is created lazily on first
PDF access otherwise; pre-loading only reduces first-use latency. No-op if the pool already
exists. Workers survive [`clear`](#docclear), so the same document can pre-load once and then
import multiple PDFs in sequence. Returns `Promise<void>`. (Async)

#### `doc.clear()`

Reset all of this document's OCR text, layout, image caches, and optimized fonts. Keeps the
PDF worker pool alive so the document can be re-used for another file via
[`importFiles`](#docimportfilesfiles). Use [`close`](#docclose) instead to also release the
workers.

#### `doc.close()`

Release this document's resources: terminate its PDF worker pool, clear its image cache, and drop
its optimized and added fonts. Does not touch the shared OCR pool, the built-in fonts, or any other document
(use [`scribe.terminate`](#scribeterminate) for those). The document itself stays usable — a later
[`importFiles`](#docimportfilesfiles) spawns a fresh pool. Returns `Promise<void>`. (Async)

#### `doc.terminate()`

**Deprecated — use [`close`](#docclose).** An alias for `close`, kept for compatibility; it warns
once per process. Renamed because callers read `doc.terminate()` as a synonym for
[`scribe.terminate`](#scribeterminate) and expected either one alone to release everything.
Returns `Promise<void>`. (Async)

---

## Data model

### OcrPage / OcrLine / OcrWord

OCR results are a tree of pages, lines, and words.

```
OcrPage  { dims, angle, lines: OcrLine[] }
OcrLine  { bbox, baseline, words: OcrWord[] }
OcrWord  { text, conf, bbox, style, chars, ... }
```

`OcrWord` fields most callers read:

| Field | Type | Description |
| --- | --- | --- |
| `text` | `string` | The recognized text. |
| `conf` | `number` | Confidence, 0-100. |
| `bbox` | `{ left, top, right, bottom }` | Word bounds in page pixels. |
| `style` | `Object` | `{ font, size, bold, italic, underline, smallCaps, sup, dropcap, color, opacity }`. |
| `chars` | `Array<OcrChar> \| null` | Character boxes, populated when the page is read with `getPage(n, { detail: true })`. |
| `lang` | `string` | Word language. |

### PageMetrics

Per-page geometry in `doc.pageMetrics[n]`: page `dims` (`{ width, height }`) and rotation
`angle`.
For a page made from an image file, `dims` is the picture's displayed size, with any EXIF orientation applied.

### InputData

`doc.inputData` describes the imported input.

| Field | Type | Description |
| --- | --- | --- |
| `pdfMode` | `boolean` | Input is a PDF. |
| `imageMode` | `boolean` | Input is image files. |
| `pdfType` | `'text' \| 'ocr' \| 'image' \| null` | PDF classification. |
| `xmlMode` | `Array<boolean>` | Whether OCR data exists per page. |
| `pageCount` | `number` | Total pages. |
| `inputFileNames` | `Array<string>` | Source file names. |

### OcrLayerQuality

The result of [`doc.estimateOcrLayerQuality`](#docestimateocrlayerqualityoptions). The nullable fields are `null` unless `status` is `'scored'`.

| Field | Type | Description |
| --- | --- | --- |
| `status` | `'scored' \| 'out-of-scope' \| 'no-layer' \| 'already-recognized' \| 'too-little-text' \| 'unsupported-script' \| 'not-english'` | `'scored'` when an estimate was produced; otherwise why none was (`'out-of-scope'` when the input is not a PDF with invisible text over a graphic, `'no-layer'` when the PDF text layer was not retained on import, `'already-recognized'` when another text layer already exists, `'too-little-text'` under 50 kept words, `'unsupported-script'` for non-Latin scripts, or `'not-english'` for detected non-English text). |
| `estimatedAccuracy` | `number \| null` | Estimated word accuracy from `0` to `1`. |
| `belowMinAccuracy` | `boolean \| null` | Whether `estimatedAccuracy` is below `minAccuracy`. |
| `pages` | `number` | Pages with invisible text over a graphic. |
| `words` | `number` | Invisible words kept on those pages. |
| `tableShare` | `number \| null` | Share of kept words inside detected tables (`0`–`1`). |
| `adjustedScore` | `number \| null` | Model log-odds score adjusted for table content. |

### SortedInputFiles

An object form of input that names each file type explicitly. Required for `ArrayBuffer` inputs.

| Property | Type |
| --- | --- |
| `pdfFiles` | `Array<File>` \| `Array<string>` \| `Array<ArrayBuffer>` |
| `imageFiles` | `Array<File>` \| `Array<string>` \| `Array<ArrayBuffer>` |
| `ocrFiles` | `Array<File>` \| `Array<string>` \| `Array<ArrayBuffer>` |
| `scribeFiles` | `Array<File>` \| `Array<string>` \| `Array<ArrayBuffer>` |
