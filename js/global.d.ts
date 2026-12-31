declare global {

    type Style = {
        font: ?string;
        size: ?number;
        bold: boolean;
        italic: boolean;
        underline: boolean;
        smallCaps: boolean;
        sup: boolean;
        dropcap: boolean;
        color: string;
        opacity: number;
        /** Target URL of the hyperlink this word belongs to, absent when the word is not part of one. */
        link?: string;
    };

    /**
     * A mid-word style change, e.g. an italic title's roman trailing comma.
     * A new style begins at text index `i` and runs to the next entry or the end of the word.
     * Fields omitted from `style` inherit the word's own style.
     */
    type StyleRun = {
        i: number;
        style: Partial<Style>;
    };

    // The kind of file or data a page's text layer was imported from.
    // `stext` is the legacy spelling of `pdf`, remapped when older files are restored.
    type TextSource = null | 'scribe.js' | 'pdf' | 'tesseract' | 'textract' | 'google_vision' | 'google_doc_ai' | 'abbyy' | 'alto' | 'stext' | 'hocr' | 'text' | 'azure_doc_intel' | 'docx' | 'md';

    /**
     * Parse-time signals for one word.
     * Produced while parsing and consumed by the layout pass of that same import.
     */
    type PdfWordSignal = {
        artifact: boolean;
        mcid: number | null;
        /** Object number of the structure element owning this word, once inline tags have rolled up to their block ancestor. */
        structElemId: number | null;
        structElemTag: string | null;
        /** A character of this word is drawn from a font whose ToUnicode is majority-broken. */
        brokenFont: boolean;
    };

    type FontState = {
        enableOpt: boolean;
        forceOpt: boolean;
        defaultFontName: string;
        serifDefaultName: string;
        sansDefaultName: string;
        glyphSet: null | 'latin' | 'all';
        charMetrics: { [key: string]: CharMetricsFamily };
    }

    type ScribeSaveData = {
        ocr: OcrPage[];
        fontState: FontState;
        layoutRegions: LayoutPage[];
        layoutDataTables: LayoutDataTablePage[];
        annotations: Annotation[][];
        pageRotations?: number[];
        /**
         * Per-page `[width, height]` in pixels, or `null` for a page with no size.
         * Every coordinate in the file is in pixels at these page dimensions.
         * Absent from files saved by v0.20.0 and earlier.
         */
        pageDims?: Array<[number, number] | null>;
        /**
         * Source PDF properties and import state recorded when opening the file.
         * Absent from files saved by v0.12.6 and earlier.
         */
        inputData?: {
            pdfType: 'text' | 'ocr' | 'image' | null;
            pageStats: Array<import('./pdf/ocrPageSelection.js').PageStats | null> | null;
            requiresOCR: boolean;
            ocrApplied: boolean[] | null;
            /**
             * Per page, whether an edit changed a word that a PDF export writes.
             * Absent when no page is marked.
             */
            wordsEdited?: boolean[];
            /**
             * Annotation types lifted from the source PDF into `annotations`.
             * Types not listed are read from the source PDF, so an empty array means no types were lifted.
             * Absent from older files, where import infers the lifted types from what earlier releases wrote.
             */
            liftedAnnotationTypes?: string[];
        };
        session?: ScribeSessionData;
    }

    type StyleLookup = ('normal' | 'bold' | 'italic' | 'boldItalic');

    // OCR objects
    type OcrPage = import("./objects/ocrObjects.js").OcrPage;
    type OcrLine = import("./objects/ocrObjects.js").OcrLine;
    type OcrPar = import("./objects/ocrObjects.js").OcrPar;
    type OcrWord = import("./objects/ocrObjects.js").OcrWord;
    type OcrChar = import("./objects/ocrObjects.js").OcrChar;

    // Font objects
    type CharMetricsFont = import("./objects/charMetricsObjects.js").CharMetricsFont;
    type CharMetricsRawFamily = import("./objects/charMetricsObjects.js").CharMetricsRawFamily;
    type CharMetricsFamily = import("./objects/charMetricsObjects.js").CharMetricsFamily;
    type CharMetricsRawFont = import("./objects/charMetricsObjects.js").CharMetricsRawFont;
    type FontContainerFont = import("./containers/fontContainer.js").FontContainerFont;

    type FontContainerFamilyBuiltIn = {
        normal: FontContainerFont;
        italic: FontContainerFont;
        bold: FontContainerFont;
        boldItalic: FontContainerFont;
    };

    type FontContainerFamily = {
        normal: FontContainerFont | null;
        italic: FontContainerFont | null;
        bold: FontContainerFont | null;
        boldItalic: FontContainerFont | null;
    };

    type FontContainer = {
        Carlito: FontContainerFamilyBuiltIn;
        Century: FontContainerFamilyBuiltIn;
        Garamond: FontContainerFamilyBuiltIn;
        Palatino: FontContainerFamilyBuiltIn;
        NimbusRoman: FontContainerFamilyBuiltIn;
        NimbusSans: FontContainerFamilyBuiltIn;
        NimbusMono: FontContainerFamilyBuiltIn;
        [key: string]: FontContainerFamily;
    };

    type fontSrcBuiltIn = {
        normal: ArrayBuffer;
        italic?: ArrayBuffer;
        bold?: ArrayBuffer;
        boldItalic?: ArrayBuffer;
    };

    type opentypeFont = import("./font-parser/src/index.js").Font;
    type opentypeGlyph = import("./font-parser/src/index.js").Glyph;
    type GeneralScheduler = import("./generalWorkerMain.js").GeneralScheduler;

    // Image objects
    type ImageWrapper = import("./objects/imageObjects.js").ImageWrapper;

    /**
     * Information from the IHDR chunk of a PNG file.
     */
    type PngIHDRInfo = {
        /** Image width in pixels. */
        width: number;
        /** Image height in pixels. */
        height: number;
        /** Bits per sample or per palette index. */
        bitDepth: number;
        /** Color type (e.g., grayscale, RGB, palette). */
        colorType: number;
        /** Compression method (always 0 for PNG). */
        compressionMethod: number;
        /** Filter method (always 0 for PNG). */
        filterMethod: number;
        /** Interlace method (0 for none, 1 for Adam7). */
        interlaceMethod: number;
    };

    type dims = {
        height: number;
        width: number;
    };

    type bbox = {
        left: number;
        right: number;
        top: number;
        bottom: number;
    };

    type PageMetrics = import("./objects/pageMetricsObjects.js").PageMetrics;

    type EvalMetrics = {
        total: number;
        correct: number;
        incorrect: number;
        missed: number;
        extra: number;
        /** The number of extra words that overlap a text line of the ground truth. */
        extraInText?: number;
        /** The number of extra words that overlap no text line of the ground truth. */
        extraOutsideText?: number;
        correctLowConf: number;
        incorrectHighConf: number;
    };
    /**
     * Represents a comparison debug object with image data and error metrics.
     * Raw errors are calculated purely based on visual overlap. Words where most pixels overlap with the underlying image will have low raw error.
     * Adjusted errors are calculated by applying ad-hoc adjustments to raw errors. The intent of these adjustments is to penalize patterns of letters
     * that are visually similar to other letters but unlikely to occur in correct recognition results.
     */
    type CompDebug = {
        imageRaw?: Uint8Array; // The raw image, as PNG bytes.
        imageA?: Uint8Array; // The first image for comparison, as PNG bytes.
        imageB?: Uint8Array; // The second image for comparison, as PNG bytes.
        dims: dims; // Dimensions object specifying size or other dimensional data.
        errorRawA: number; // Raw error of "A" words, calculated purely based on visual overlap.
        errorRawB: number; // Raw error of "B" words, similar to errorRawA.
        errorAdjA: number | null; // Adjusted error of "A" words. Null until calculated.
        errorAdjB: number | null; // Adjusted error of "B" words. Null until calculated.
    };

    type ProgressMessage = ProgressMessageConvert | ProgressMessageGeneral | ProgressMessageRecognize;

    type ProgressMessageGeneral = {
        type: 'export' | 'importImage' | 'importPDF' | 'render';
        n: number;
        info: {};
    }

    type ProgressMessageConvert = {
        type: 'convert';
        n: number;
        info: {
            engineName: string;
        };
    }

    type ProgressMessageRecognize = {
        type: 'recognize';
        n?: number;
        info?: {
            status?: string;
            engineName?: string;
            elapsedMs?: number;
            responsesReceived?: number;
            timestamp?: number;
            /** Engine-defined stage name, on `status: 'progress'` messages from document-mode models. */
            stage?: string;
            /** Document-scoped completion percentage (0-100), on `status: 'progress'` messages. */
            pct?: number;
        };
    }

    type FileNode = import("./import/nodeAdapter.js").FileNode;

    /** One reply in a comment thread. Round-trips as a PDF /Text annotation with /IRT. */
    type AnnotationReply = {
        text: string;
        /** Reply author (PDF /T); omitted when unauthored. */
        author?: string;
        /** Reply creation time, UTC ISO-8601. */
        createdAt?: string;
    };

    /**
     * A text-markup annotation (PDF /Highlight, /Underline, or /StrikeOut) anchored to a text range.
     * A missing `type` is a legacy highlight; `'underline'`/`'strikeout'` are always explicit.
     */
    type AnnotationHighlight = {
        type?: 'highlight' | 'underline' | 'strikeout';
        bbox: bbox;
        color: string;
        opacity: number;
        groupId: string;
        comment?: string;
        author?: string;
        createdAt?: string;
        /** Reply thread under the comment, oldest first. */
        replies?: AnnotationReply[];
        /**
         * The markup's quads on the page.
         * Each is eight numbers: the x and y of the text's top left, top right, bottom left and bottom right.
         * A row without them covers its `bbox` as one quad.
         */
        quadCorners?: number[][];
    };

    type AnnotationFreeText = {
        type: 'freetext';
        /** Annotation rectangle in page coordinates (top-left origin, same frame as OCR words). */
        bbox: bbox;
        contents: string;
        /** Text size in the same coordinate frame as bbox (converted to PDF points at write time). */
        fontSize: number;
        /** Text color, '#rrggbb'. */
        textColor: string;
        /** Background color, '#rrggbb'; omitted = transparent. */
        fillColor?: string;
        opacity: number;
        /** Reply thread on the annotation, oldest first. */
        replies?: AnnotationReply[];
    };

    type AnnotationShapeStyle = {
        /** Stroke/border color, '#rrggbb'. Default '#ff0000'. */
        borderColor?: string;
        /** Interior fill, '#rrggbb'; omitted = outline only. */
        fillColor?: string;
        /** Opacity 0..1 applied to stroke and fill. Default 1. */
        opacity?: number;
        /** Border width in page units. Default 1. */
        borderWidth?: number;
        comment?: string;
        /** Comment author (PDF /T); omitted when unauthored. */
        author?: string;
        /** Comment creation time*/
        createdAt?: string;
        /** Reply thread under the comment, oldest first. */
        replies?: AnnotationReply[];
    };

    /** Geometry below is in page coordinates (top-left origin, same frame as OCR words). */
    type AnnotationSquare = AnnotationShapeStyle & { type: 'square'; bbox: bbox; };
    type AnnotationCircle = AnnotationShapeStyle & { type: 'circle'; bbox: bbox; };
    type AnnotationLine = AnnotationShapeStyle & { type: 'line'; points: [number, number, number, number]; };
    type AnnotationPolygon = AnnotationShapeStyle & { type: 'polygon' | 'polyline'; vertices: number[]; };
    type AnnotationShape = AnnotationSquare | AnnotationCircle | AnnotationLine | AnnotationPolygon;

    /** A PDF /Text annotation: a freestanding comment marker, not anchored to a text range. */
    type AnnotationText = {
        type: 'text';
        /** Small icon rect at the drop point, pixel space (top-left origin, same frame as OCR words). */
        bbox: bbox;
        comment: string;
        /** Icon color, '#rrggbb' (PDF /C); omitted = viewer default. */
        color?: string;
        /** Comment author (PDF /T). */
        author?: string;
        /** Comment creation time. */
        createdAt?: string;
        /** Reply thread under the comment, oldest first. */
        replies?: AnnotationReply[];
        /** Whether the note popup opens by default. */
        open?: boolean;
    };

    /**
     * A redaction mark: an area slated for destructive removal at export.
     * `.scribe` saves keep the mark unapplied; every other export removes the marked content.
     */
    type AnnotationRedact = {
        /** Required because writers read a missing `type` as a legacy highlight. */
        type: 'redact';
        /** Region to erase, page coordinates (top-left origin, same frame as OCR words). */
        bbox: bbox;
        /** Ties together the rects of one mark; a multi-line selection makes several, a box mark one. */
        groupId: string;
    };

    /**
     * A clickable link region.
     * Exactly one of `dest` / `uri` is set.
     */
    type AnnotationLink = {
        type: 'link';
        /** Clickable region, page coordinates (top-left origin, same frame as OCR words). */
        bbox: bbox;
        /** Internal page target. */
        dest?: OutlineDest;
        /** External URL. */
        uri?: string;
    };

    /**
     * An AcroForm field, lifted from a source-PDF Widget annotation.
     * The filled value of a text/choice field also appears in the page's OCR text as ordinary words.
     */
    type AnnotationField = {
        type: 'field';
        fieldType: 'text' | 'checkbox' | 'radio' | 'choice' | 'signature' | 'button';
        /**
         * Fully-qualified field name.
         * Each level's /T, root-to-leaf, joined with '.'.
         */
        name: string;
        /** Widget rect, page coordinates (top-left origin, same frame as OCR words). */
        bbox: bbox;
        /**
         * Current field value.
         * A multi-select choice field's selected options are joined into one '; '-separated string.
         */
        value: string | null;
        /** Source widget object number in the originating PDF. */
        srcRef?: number;
        readOnly?: boolean;
        /** Field flag bit 2. */
        required?: boolean;
        /** Text field flag bit 13. */
        multiline?: boolean;
        /** Text field flag bit 25. */
        comb?: boolean;
        /** Cell count for comb fields. */
        maxLen?: number;
        signed?: boolean;
        /**
         * Widget carries the hidden or no-view annotation flag.
         * Its value is not lifted into the page's OCR text.
         */
        hidden?: boolean;
        /**
         * Text alignment from /Q.
         * 1 is centered, 2 is right-aligned, absent is left.
         */
        quadding?: number;
        /** /DA default-appearance string. */
        da?: string;
        /** Checkbox/radio on-state name. */
        onState?: string;
        /**
         * Choice-field option list from /Opt.
         * Export/display pairs contribute only the display string, so `value` may be an export value missing from this list.
         */
        options?: string[];
    };

    /**
     * A drawn fill & sign item.
     * PDF export flattens it into page content.
     */
    type AnnotationInk = {
        type: 'ink';
        /** Stroke polylines in page coordinates (top-left origin). */
        strokes: Array<Array<[number, number]>>;
        width: number;
        /** Stroke color, '#RRGGBB'. */
        color?: string;
        /** Extent of the strokes padded by half the stroke width. */
        bbox: bbox;
    };

    /**
     * A placed image fill & sign item, such as an uploaded or typed signature.
     * PDF export flattens it into page content.
     */
    type AnnotationScribeFillSignImage = {
        type: 'scribeFillSignImage';
        bbox: bbox;
        /** PNG or JPEG data URL. */
        imageData: string;
    };

    /**
     * A PDF stamp annotation (`/Subtype /Stamp`) read from the document's PDF, such as an exhibit sticker.
     * PDF export edits the source annotation in place: a moved or resized row writes a new `/Rect`, and a deleted row drops the object.
     * The row carries no appearance data of its own and requires the source PDF to render or export.
     */
    type AnnotationStamp = {
        type: 'stamp';
        /** Annotation rect, page coordinates (top-left origin, same frame as OCR words). */
        bbox: bbox;
        /** Object number of the annotation in the source PDF. */
        srcRef: number;
        /** `/Name`: a standard icon name such as `Approved`, or the producer's own identifier. */
        name?: string;
        /** `/Subj`, the producer's short description. */
        subject?: string;
        /** `/Contents`. */
        comment?: string;
        /** Author (PDF `/T`). */
        author?: string;
        /** Creation time, UTC ISO-8601. */
        createdAt?: string;
        /** Reply thread under the comment, oldest first. */
        replies?: AnnotationReply[];
    };

    type Annotation = AnnotationHighlight | AnnotationFreeText | AnnotationShape | AnnotationText | AnnotationRedact | AnnotationLink | AnnotationField | AnnotationInk | AnnotationScribeFillSignImage | AnnotationStamp;

    /** One image placement a `deleteImage` record removes. */
    type ImageDeleteSite = {
        left: number;
        top: number;
        right: number;
        bottom: number;
        /** Source image XObject number, absent for an inline image. */
        objNum?: number;
    };

    /**
     * An image deletion applied to the raster and to PDF exports.
     * The `rect` only locates the deletion, and a drawn image is removed only when it also matches a site's identity, so visually-overlapping other images survive.
     */
    type ImageEditDelete = {
        type: 'deleteImage';
        id: string;
        /** Merged placement extent, page coordinates (top-left origin, same frame as OCR words). */
        rect: bbox;
        sites: ImageDeleteSite[];
        groupId?: string;
    };

    /** One painted-path draw a `deletePath` record removes. */
    type PathDeleteSite = {
        left: number;
        top: number;
        right: number;
        bottom: number;
        /** Paint kind: fill, stroke, or both. */
        paint: 'f' | 's' | 'fs';
        /** Command count of the draw's construction run after rectangle and shorthand-curve expansion. */
        commands: number;
    };

    /**
     * A painted-path deletion applied to the raster and to PDF exports.
     * The `rect` only locates the deletion, and a drawn path is removed only when it also agrees with a site's extent, paint kind, and command count, so a bystander path inside the rect survives.
     */
    type PathEditDelete = {
        type: 'deletePath';
        id: string;
        /** Placement extent, page coordinates (top-left origin, same frame as OCR words). */
        rect: bbox;
        sites: PathDeleteSite[];
        groupId?: string;
    };

    /**
     * The decoded content stream a text patch applies to.
     * A form stream is named by its resource name path from the page, slash-joined when nested (`Fm1/Fm3`).
     */
    type TextPatchStream = { kind: 'page' } | { kind: 'form', path: string };

    /**
     * A native text edit as byte-range patches to one decoded content stream.
     * Edit offsets index the stream as the source PDF has it, before any record is applied.
     * Each edit's `text` is content-stream operator text.
     */
    type TextPatch = {
        type: 'patchText';
        id: string;
        stream: TextPatchStream;
        /** Non-overlapping, in ascending order of `start`. */
        edits: Array<{ start: number, end: number, text: string }>;
        /** Ties together the records of one user action. */
        groupId?: string;
        /**
         * The substitute faces this record's edits draw with.
         * The edits' `Tf` operators select each face by the resource name its fields derive.
         */
        fonts?: Array<{ family: string, styleKey: string, ascent?: number, descent?: number }>;
    };

    /**
     * A live word identified by its glyph pens.
     * The pens find the word again in a fresh parse, which can give it a different id.
     */
    type TextEditWordSpec = {
        id: string;
        text?: string;
        penX: number[];
        baselineY?: number;
    };

    type ContentEdit = ImageEditDelete | PathEditDelete | TextPatch;

    /**
     * The edits a page render applies.
     * `dims` is the page's size in the records' page-pixel frame.
     */
    type RenderEdits = {
        records: Array<ContentEdit>;
        dims: { width: number, height: number };
        /** Stamp annotation overrides by source object number: a replacement `bbox`, or `null` to omit from the raster. */
        stamps?: Array<{ srcRef: number, bbox: ?bbox }>;
        /**
         * Text-markup annotations painted in place of the source page's lifted highlights, underlines, and strikeouts.
         * An entry with `srcRef` paints that source annotation when the page lists it, and otherwise paints `row` from its quads.
         * Omitting `textMarkup` paints the source page's annotations, while `[]` paints none.
         */
        textMarkup?: Array<{ row: AnnotationHighlight, srcRef?: number }>;
    };

    /**
     * Parse-derived metadata for one visibly-drawn native word.
     * Array fields are index-aligned with the word's `chars`.
     */
    type NativeTextWord = {
        fontObjNum?: number;
        /** Unrounded baseline y in page pixels. */
        baselineY: number;
        /** Per-glyph pen-origin x, unrounded. */
        penX?: number[];
        /**
         * Per-glyph text-matrix shear, 0 for upright glyphs.
         * Present only on a word with a sheared glyph.
         */
        skew?: number[];
        /** Per-glyph horizontal stretch of the drawn glyph against the emitted size, 0 for unstretched glyphs. */
        stretch?: number[];
        /** Text render mode of faux-bold text: 1 = stroke only, 2 = fill + stroke. Absent for plain filled text. */
        renderMode?: number;
        /** Stroke pen width in page pixels, present with `renderMode`. */
        strokeWidthPx?: number;
        /** Stroke color, `#rrggbb`; black when absent. */
        strokeColor?: string;
        /**
         * Per-glyph character code of each glyph that extracted as a placeholder (a Type 3 glyph with no Unicode mapping), -1 for every other glyph.
         * Present only on a word drawn by a Type 3 font that has such a glyph.
         */
        codes?: number[];
        /**
         * Marks a word whose line is not editable.
         * Set for Type 3 fonts, vertical writing, and Form XObjects drawn more than once under one resource name.
         */
        uneditable?: true;
    };

    /**
     * One glyph of a native line as the page's content stream draws it, in page pixels.
     */
    type LineGlyph = {
        /**
         * The text the parser gave the glyph.
         * A ligature glyph's text can be more than one character.
         */
        text: string;
        penX: number;
        penY: number;
        /** The declared width under horizontal scaling, where the glyph's box ends. */
        widthPx: number;
        sizePx: number;
        fontObjNum: ?number;
        /** The built-in face the glyph is drawn with, when its font is a substitute face synthesized for an edit. */
        face?: { family: string, styleKey: string };
        /** Fill color, `#rrggbb`. */
        fillColor: string;
        /** Text render mode of faux-bold text: 1 = stroke only, 2 = fill + stroke. Absent for plain filled text. */
        renderMode?: number;
        /** Stroke pen width in page pixels, present with `renderMode`. */
        strokeWidthPx?: number;
        /** Stroke color, `#rrggbb`. */
        strokeColor?: string;
        /** Shear ratio of faux-oblique text, 0 when upright. */
        skew: number;
        /** Horizontal stretch ratio, 0 when unstretched. */
        stretch: number;
        /**
         * Marks a glyph whose font's declared widths are unreliable.
         * The raster draws such a glyph in a substitute face at its natural width instead of fitting it to the declared width.
         */
        widthsUnreliable?: boolean;
    };

    /**
     * The glyphs of a page's words as its content stream draws them.
     * `words` is aligned with the requested words, with null for a word not found on the page.
     */
    type LineState = {
        words: Array<?{ id: string, glyphs: Array<LineGlyph> }>;
        /**
         * The page's records with the requested words' operators deleted, for the raster to apply while the editor draws the line.
         * Null when a requested word was not found.
         */
        hide: ?Array<ContentEdit>;
    };

    /**
     * The glyphs of a line as a replacement of it would draw them.
     * `words` holds one entry per word of the replaced line, in reading order.
     * `oldId` is the id of the request word a word continues, or null for a word the replacement inserted.
     * A refused preview carries only `refused`.
     */
    type TextEditPreview = {
        refused?: string;
        words?: Array<{ text: string, oldId: ?string, glyphs: Array<LineGlyph> }>;
    };

    /**
     * The worker's answer to a text edit.
     * The new `records` replace the existing records named in `foldedIds`.
     * A refused edit carries only `refused`.
     * An edit that changes nothing the page draws carries only `unchanged`.
     */
    type TextEditResult = {
        refused?: string;
        unchanged?: true;
        records?: Array<TextPatch>;
        foldedIds?: string[];
        /**
         * Words drawn again under the deleted text, by their pens.
         * The caller finds them on the live page by those pens and removes them too.
         */
        twins?: Array<{ penX: number[], baselineY: number }>;
        /**
         * A replacement's line as the patched page parses it, in reading order.
         * `oldId` is the id of the request word a word continues, or null for an inserted word.
         */
        lineWords?: Array<{
            oldId: ?string;
            text: string;
            bbox: bbox;
            chars: Array<{ text: string, bbox: bbox }>;
            style: Style;
            lang: string;
            entry: NativeTextWord;
        }>;
    };

    /**
     * The outline hash of every Type 3 glyph in one source document, keyed by font object number and character code, with the reverse index.
     * `blank` marks a procedure that draws nothing.
     * `hash` is null when the procedure could not be read.
     */
    type Type3GlyphHashes = {
        fonts: Map<number, { byCode: Map<number, { hash: ?string, blank: boolean }> }>;
        /** Every `[fontObjNum, code]` bound to an outline. */
        byHash: Map<string, Array<[number, number]>>;
    };

    /**
     * Data inside a `.scribe` file that only this application consumes.
     * Written only when the export opts in with `scribeSession`, so standard-format consumers never see it.
     */
    type ScribeSessionData = {
        v: number;
        /**
         * Per-page index of the source page each slot shows, null before any page edit.
         * For a page from another file, this is the page index within the corresponding PDF in `origins`.
         */
        pageSourceIndices?: Array<number | null>;
        /**
         * PDFs holding the pages taken from other files.
         * `key` is the first 16 hex characters of the SHA-256 hash of the PDF bytes.
         * `dims300` gives `[width, height]` at 300 DPI for each page in the PDF.
         * `pdf` is the base64-encoded PDF in session files.
         * In the document library, `pdf` is omitted because the PDF is stored beside the saved file.
         */
        origins?: Array<{ key: string; dims300: Array<[number, number]>; pdf?: string }>;
        /**
         * Per-page `[originIndex, pageWidth, pageHeight]` tuple for pages from other files, or null for the document's own pages.
         * `originIndex` indexes into `origins`.
         * Omitted when the document has no pages from other files.
         */
        pageOrigins?: Array<[number, number, number] | null>;
        contentEdits?: ContentEdit[][];
        editedAt?: number | null;
        recognizedAt?: number | null;
        nativeText?: Array<Record<string, NativeTextWord>>;
        /** `[page, index]` positions in `doc.annotations.pages` of the `freetext` rows that are fill & sign typed text. */
        fillText?: Array<[number, number]>;
        fillShapes?: Array<EncodedFillShapes | null>;
        /** Per-page conflict-arbiter payloads, written by sessions saved before 2026-09-03 and ignored on import. */
        arbiterDecisions?: Array<object | null>;
        assistantChats?: AssistantChatRecord[];
        redactions?: { terms: RedactionTermRecord[]; matchCase?: boolean; scannedAt?: string | null };
        /** Characters recorded against Type 3 glyph outlines, as `[pathHash, text]` pairs. */
        type3GlyphMappings?: Array<[string, string]>;
        /** Per page, the stamp annotations the PDF parse lifted, as `[srcRef, left, top, right, bottom]` with the box as read. */
        stampSources?: Array<Array<[number, number, number, number, number]> | null>;
        /** Per page, the text markup the PDF parse lifted, as `[srcRef, row]` with the row as read. */
        markupSources?: Array<Array<[number, AnnotationHighlight]> | null>;
        tableExport?: { excluded?: Record<string, true>; names?: Record<string, string> };
        truth?: Array<TruthPageRecord | null>;
        hocrSource?: { head: ?Array<string>; pages: Array<?HocrSourcePage> };
        /** The segmented save's form of `hocrSource.head`. */
        hocrSourceHead?: ?Array<string>;
        /** Per-page `[width, height]` in pixels of the file the saved text layer came from, or `null` when the layer was not converted to the page-pixel frame. */
        ocrFileDims?: Array<[number, number] | null>;
    };

    /** One page's record of how the ground-truth process settled the page and its words. */
    type TruthPageRecord = {
        page: {
            /** `excluded` when the page was taken out of the ground truth, otherwise `built`. */
            status: 'built' | 'excluded';
            /** Page-level verdicts and marks, such as `sideways` or `wholesale-disagreement`. */
            attributes: Array<string>;
            /** Why an excluded page was taken out. */
            reason?: string;
            /** How far the ground-truth process has taken the page: 1 combined its sources, 2 applied a combining strategy, 3 applied the judges' verdicts. */
            process: number;
            /** The run that last wrote the record. */
            run: string;
            /** The source whose words and boxes the combined layer keeps. */
            base?: string;
            /** Words each source read on the page. */
            sources?: Record<string, number>;
            /** Per pair of sources, `a|b`: the words both read, and how many they read the same way. */
            agreement?: Record<string, { both: number; same: number }>;
            /** The consensus function's counts for the page. */
            stats?: Record<string, number>;
            /** The page render the sources read: its image, pixel size and dpi. */
            render?: { image: string; width: number; height: number; dpi: number } | null;
            /** The combining strategy that last resolved the page. */
            strategy?: string;
        };
        /**
         * Keyed by word id: what settled the word, the kind of disagreement, the flags, and the verdict ids.
         * `settledBy` is the strategy's decision class, `review` when a judge's verdict settled the word, or `none` while it is unsettled.
         */
        words: Record<string, { settledBy: string; reason?: string; class?: string; kind?: string; convention?: string; flags?: Array<string>; verdicts?: Array<string>; removed?: boolean }>;
        /** Keyed by word id: the words no strategy and no judge could settle, with the reason. */
        unresolved: Record<string, { reason: string; verdicts?: Array<string> }>;
    };

    /**
     * One page's hOCR source markup.
     * `template` is the page's inner markup with each line replaced by `\u0000L<id>\u0000`.
     * A paragraph's open and close tags become `\u0000P<id>\u0000` and `\u0000/P<id>\u0000`.
     * A carea's open and close tags become `\u0000C<index>\u0000` and `\u0000/C<index>\u0000`.
     * `<id>` is the id the line or paragraph carries in memory.
     * The id the file gave it stays in its stored tag.
     */
    type HocrSourcePage = {
        open: string;
        close: string;
        template: string;
        careas: Array<{ open: string; close: string; lineIds: Array<string> }>;
        pars: Record<string, { open: string; close: string; lineIds: Array<string> }>;
        /**
         * Each line's raw markup, keyed by the id the line carries in memory.
         * A dropped line never entered the page.
         * It is re-emitted as uploaded.
         * The other lines carry `fp`, their fingerprint as they left the importer, for telling an edited line from an untouched one.
         */
        lines: Record<string, { raw: string; dropped: boolean; fp?: string }>;
    };

    /**
     * One page's parse-derived shapes, in the page-pixel frame.
     * Images and paths are the placements Edit Graphics selects and deletes, while squares, marks, and glyph boxes feed fill-target detection.
     */
    type PageFillShapes = {
        squares?: Array<{ left: number; top: number; right: number; bottom: number; stroke: boolean }>;
        marks?: Array<{ left: number; top: number; right: number; bottom: number }>;
        marksOverflow?: boolean;
        images?: Array<{ left: number; top: number; right: number; bottom: number; sites: Array<{ left: number; top: number; right: number; bottom: number; objNum?: number }> }>;
        paths?: Array<{ left: number; top: number; right: number; bottom: number; sites: Array<{ left: number; top: number; right: number; bottom: number; paint: "f" | "s" | "fs"; commands: number }> }>;
        pathsIneligible?: boolean;
        glyphBoxes?: Array<{ id: string; bbox: { left: number; top: number; right: number; bottom: number } }>;
    };

    /**
     * `PageFillShapes` as serialized in the `.scribe` session block.
     * Rounded flat arrays keyed `i` (images), `p` (paths), `q` (squares), `m` (marks), `g` (glyph boxes), with the `pi` and `mo` flags.
     */
    type EncodedFillShapes = {
        i?: Array<[number, number, number, number, Array<[number, number, number, number, number]>]>;
        p?: Array<[number, number, number, number, Array<[number, number, number, number, string, number]>]>;
        q?: Array<[number, number, number, number, number]>;
        m?: Array<[number, number, number, number]>;
        g?: Array<[string, number, number, number, number]>;
        pi?: 1;
        mo?: 1;
    };

    /**
     * One term in the Redactions workspace.
     * Its last scan staged one `redact` annotation group per occurrence, listed in `groupIds`.
     */
    type RedactionTermRecord = {
        term: string;
        /**
         * How the term matches.
         * `variants` also accepts possessive and plural forms of the final word.
         */
        mode: "variants" | "exact" | "contains";
        groupIds: string[];
        /** True while the term's marks are removed but the row is kept for restoring. */
        removed?: boolean;
    };

    /**
     * One entry of an assistant chat's display log, which is the replayable record of what the panel rendered.
     * The `kind` decides which fields apply.
     * `user`, `mark`, and `flag` carry `text`, while `prose` carries the reply segment's markdown in `md`.
     * `receipt` and `batch` carry the rail rows, with a batch's folded per-passage rows in `items`.
     * `run` records a tool run filed into the chat.
     */
    type AssistantChatLogEntry = {
        kind: "user" | "prose" | "mark" | "flag" | "receipt" | "batch" | "run";
        text?: string;
        md?: string;
        label?: string;
        page?: number;
        bbox?: bbox;
        wordIds?: string[];
        quote?: string;
        /** Verb trust tier for the receipt's icon (0 read, 1+ act). */
        tier?: number;
        removed?: boolean;
        items?: Array<{ page?: number; label: string; bbox?: bbox; wordIds?: string[]; removed?: boolean }>;
        toolId?: string;
        title?: string;
        params?: string;
        /** ISO timestamp of when the run finished. */
        time?: string;
        state?: "done" | "failed" | "undone";
        rows?: Array<{ kind: string; text: string }>;
        /** True once the run has been described to the model in a recap. */
        relayed?: boolean;
    };

    /**
     * One assistant conversation.
     * It holds the verbatim provider thread, which continues the chat, and the display log, which replays it.
     * `messages` stays untyped here because the assistant UI layer owns that format.
     */
    type AssistantChatRecord = {
        id: string;
        title: string;
        createdAt: string;
        updatedAt: string;
        messages: Array<Object>;
        log: AssistantChatLogEntry[];
    };

    type OutlineDest = import("./objects/outlineObjects.js").OutlineDest;

    // Layout objects
    type LayoutPage = import("./objects/layoutObjects.js").LayoutPage;
    type LayoutDataTablePage = import("./objects/layoutObjects.js").LayoutDataTablePage;
    type LayoutDataTable = import("./objects/layoutObjects.js").LayoutDataTable;
    type LayoutDataColumn = import("./objects/layoutObjects.js").LayoutDataColumn;
    type LayoutRegion = import("./objects/layoutObjects.js").LayoutRegion;
    type LayoutImageRegion = import("./objects/layoutObjects.js").LayoutImageRegion;

    interface Point {
        x: number;
        y: number;
    }

    interface Polygon {
        br: Point;
        bl: Point;
        tr: Point;
        tl: Point;
    }

    interface TextractBoundingBox {
        Width: number;
        Height: number;
        Left: number;
        Top: number;
    }

    interface TextractPoint {
        X: number;
        Y: number;
    }

    type PdfFontInfo = {
        type: number;
        index: number;
        name: string;
        objN: number;
        opentype: opentypeFont;
        /**
         * Width-scaled variants of this font for words that would otherwise split when a viewer extracts text.
         * These differ only in declared advance widths, sharing the base `opentype` object by reference and carrying a `widthScale` (see below).
         */
        widthVariants?: Array<{ scale: number; info: PdfFontInfo }>;
        /**
         * Advance-width multiplier for a width-scaled variant. Absent (treated as 1) on base fonts.
         * Applied when generating the variant's `/W` array and at the export-font advance reads in `writePdfText`.
         */
        widthScale?: number;
        /**
         * For a width-scaled variant, the object numbers of the base font's shared FontDescriptor and ToUnicode CMap.
         * The variant references these instead of re-embedding the font program.
         * Their presence marks "variant mode" in `createEmbeddedFontType0`.
         */
        baseDescriptorObjN?: number;
        baseToUnicodeObjN?: number;
        /**
         * Per-GID unicode override for the embedded font's ToUnicode CMap.
         * For example, ligature or Type3-replacement glyphs whose code does not map to a single source character.
         */
        toUnicodeOverride?: Map<number, string>;
    };

    type PdfFontFamily = {
        normal?: PdfFontInfo;
        italic?: PdfFontInfo;
        bold?: PdfFontInfo;
        boldItalic?: PdfFontInfo;
        [style: string]: PdfFontInfo | undefined;
    };

    interface TextractGeometry {
        BoundingBox: TextractBoundingBox;
        Polygon: TextractPoint[];
        RotationAngle: number;
    }

    interface Relationship {
        Type: string;
        Ids: string[];
    }

    interface TextractBlock {
        BlockType: "WORD" | "LINE" | "PAGE" | "KEY_VALUE_SET" | "CELL" | "MERGED_CELL" | "SELECTION_ELEMENT" | "TABLE";
        Confidence: number;
        Text: string;
        TextType: "PRINTED" | "HANDWRITING";
        Geometry: TextractGeometry;
        Id: string;
        Page?: number;
        Relationships?: Relationship[];
    }

    // Google Vision types
    interface GoogleVisionVertex {
        x: number;
        y: number;
    }

    interface GoogleVisionBoundingPoly {
        vertices: GoogleVisionVertex[];
        normalizedVertices: GoogleVisionVertex[];
    }

    interface GoogleVisionDetectedLanguage {
        languageCode: string;
        confidence: number;
    }

    interface GoogleVisionDetectedBreak {
        type: 'UNKNOWN' | 'SPACE' | 'SURE_SPACE' | 'EOL_SURE_SPACE' | 'HYPHEN' | 'LINE_BREAK';
        isPrefix: boolean;
    }

    interface GoogleVisionTextProperty {
        detectedLanguages: GoogleVisionDetectedLanguage[];
        detectedBreak?: GoogleVisionDetectedBreak;
    }

    interface GoogleVisionSymbol {
        property?: GoogleVisionTextProperty;
        boundingBox: GoogleVisionBoundingPoly;
        text: string;
        confidence: number;
    }

    interface GoogleVisionWord {
        property?: GoogleVisionTextProperty;
        boundingBox: GoogleVisionBoundingPoly;
        symbols: GoogleVisionSymbol[];
        confidence: number;
    }

    interface GoogleVisionParagraph {
        property?: GoogleVisionTextProperty;
        boundingBox: GoogleVisionBoundingPoly;
        words: GoogleVisionWord[];
        confidence: number;
    }

    interface GoogleVisionBlock {
        property?: GoogleVisionTextProperty;
        boundingBox: GoogleVisionBoundingPoly;
        paragraphs: GoogleVisionParagraph[];
        blockType: 'UNKNOWN' | 'TEXT' | 'TABLE' | 'PICTURE' | 'RULER' | 'BARCODE';
        confidence: number;
    }

    interface GoogleVisionPage {
        property?: GoogleVisionTextProperty;
        width: number;
        height: number;
        blocks: GoogleVisionBlock[];
        confidence: number;
    }

    interface GoogleVisionFullTextAnnotation {
        pages: GoogleVisionPage[];
        text: string;
    }

    // Recognition model types (for custom/external recognition models)
    type RecognitionOutputFormat = 'textract' | 'google_vision' | 'google_doc_ai' | 'azure_doc_intel' | 'hocr' | 'abbyy' | 'alto' | 'text';

    type RecognitionResult = {
        success: boolean;
        rawData?: string;
        format: RecognitionOutputFormat | string;
        error?: Error;
    };

    interface RecognitionModelConfig {
        name: string;
        outputFormat: RecognitionOutputFormat | null;
        rateLimit?: { tps: number } | { rpm: number };
        /** Recognize the whole document in one `recognizeDocument` call instead of per-image dispatch. */
        documentMode?: boolean;
        /** The model honors the `pages` input and recognizes only those pages. */
        documentModePageSelection?: boolean;
    }

    /**
     * One entry in a document-mode result stream.
     * Progress entries omit `pageNum` for document-level stages.
     */
    type RecognitionDocumentEntry = {
        pageNum: number;
        rawData?: string;
        error?: Error;
    } | {
        pageNum?: number;
        progress: { stage?: string; pct?: number };
    };

    interface RecognitionModel {
        config: RecognitionModelConfig;
        recognizeImage(imageData: Uint8Array | ArrayBuffer, options?: any): Promise<RecognitionResult>;
        /**
         * Called instead of `recognizeImage` when `config.documentMode` is set.
         * `pdfBytes` is null for image-mode documents.
         * `pages` is set only for `documentModePageSelection` models on a partial selection.
         */
        recognizeDocument?(
            input: { pdfBytes: Uint8Array | null; pageCount: number; pageDims: dims[]; pages?: number[] },
            options?: any,
        ): AsyncIterable<RecognitionDocumentEntry> | Promise<AsyncIterable<RecognitionDocumentEntry>>;
        /**
         * Converts one page of the model's raw output, in place of the converter for `config.outputFormat`.
         * The ids of the returned page's lines, paragraphs, tables and table columns are replaced.
         */
        convertPage?(rawData: string, n: number): Promise<{
            pageObj: OcrPage;
            dataTables: LayoutDataTablePage;
            warn: object;
            langSet: Set<string>;
            fontSet: Set<string>;
        }>;
        isThrottlingError?(error: Error): boolean;
    }

    // Azure Document Intelligence types
    interface AzureDocIntelSpan {
        offset: number;
        length: number;
    }

    interface AzureDocIntelWord {
        content: string;
        polygon: number[];
        span: AzureDocIntelSpan;
        confidence: number;
    }

    interface AzureDocIntelLine {
        content: string;
        polygon: number[];
        spans: AzureDocIntelSpan[];
    }

    interface AzureDocIntelStyle {
        isHandwritten?: boolean;
        spans: AzureDocIntelSpan[];
        confidence: number;
    }

    interface AzureDocIntelBoundingRegion {
        pageNumber: number;
        polygon: number[];
    }

    interface AzureDocIntelParagraph {
        content: string;
        spans: AzureDocIntelSpan[];
        boundingRegions?: AzureDocIntelBoundingRegion[];
        role?: 'title' | 'sectionHeading' | 'footnote' | 'pageHeader' | 'pageFooter' | 'pageNumber' | 'formulaBlock';
    }

    interface AzureDocIntelTableCell {
        kind?: 'content' | 'rowHeader' | 'columnHeader' | 'stereotype' | 'description';
        rowIndex: number;
        columnIndex: number;
        rowSpan?: number;
        columnSpan?: number;
        content: string;
        boundingRegions?: AzureDocIntelBoundingRegion[];
        spans: AzureDocIntelSpan[];
    }

    interface AzureDocIntelTable {
        rowCount: number;
        columnCount: number;
        cells: AzureDocIntelTableCell[];
        boundingRegions?: AzureDocIntelBoundingRegion[];
        spans: AzureDocIntelSpan[];
    }

    interface AzureDocIntelPage {
        pageNumber: number;
        angle: number;
        width: number;
        height: number;
        unit: 'pixel' | 'inch';
        words: AzureDocIntelWord[];
        lines: AzureDocIntelLine[];
        spans: AzureDocIntelSpan[];
    }

    interface AzureDocIntelAnalyzeResult {
        apiVersion: string;
        modelId: string;
        content: string;
        pages: AzureDocIntelPage[];
        paragraphs?: AzureDocIntelParagraph[];
        tables?: AzureDocIntelTable[];
        styles: AzureDocIntelStyle[];
    }

    interface AzureDocIntelResponse {
        status: 'succeeded' | 'failed' | 'running';
        createdDateTime: string;
        lastUpdatedDateTime: string;
        analyzeResult: AzureDocIntelAnalyzeResult;
    }

    // Tesseract types
    type TessOutputFormats = {
        text: boolean;
        blocks: boolean;
        hocr: boolean;
        tsv: boolean;
        box: boolean;
        unlv: boolean;
        osd: boolean;
        imageColor: boolean;
        imageGrey: boolean;
        imageBinary: boolean;
        debug: boolean;
        debugVis: boolean;
    };

    type TessRecognizeOptions = {
        rectangle: TessRectangle;
        rotateAuto: boolean;
        rotateRadians: number;
        legacy: boolean;
        lstm: boolean;
        upscale: boolean;
        gpu: 'auto' | 'force' | 'off';
    };

    type TessRecognizeResult = {
        jobId: string;
        data: TessPage;
    };

    type TessRectangle = {
        left: number;
        top: number;
        width: number;
        height: number;
    };

    type TessImageLike = string | Blob | Uint8Array;

    type TessBaseline = {
        x0: number;
        y0: number;
        x1: number;
        y1: number;
    };

    type TessRowAttributes = {
        ascenders: number;
        descenders: number;
        rowHeight: number;
    };

    type TessBbox = {
        x0: number;
        y0: number;
        x1: number;
        y1: number;
    };

    type TessChoice = {
        text: string;
        confidence: number;
    };

    type TessSymbol = {
        text: string;
        confidence: number;
        bbox: TessBbox;
    };

    type TessWord = {
        symbols: TessSymbol[] | null;
        text: string;
        confidence: number;
        bbox: TessBbox;
        language: string | null;
        font_name: string;
        italic: number;
        smallcaps: number;
        superscript: number;
        /** Other readings of the word. */
        alt: Array<{ text: string; conf: number; span: number; msg: string }> | null;
        comp: number;
        match: number;
        charsKept: number;
    };

    type TessLine = {
        words: TessWord[];
        baseline: TessBaseline;
        xheight: number | null;
        ascheight: number | null;
        bbox: TessBbox;
    };

    type TessParagraph = {
        lines: TessLine[];
        bbox: TessBbox;
        is_ltr: number;
    };

    type TessBlock = {
        paragraphs: TessParagraph[];
        bbox: TessBbox;
        blocktype: number;
    };

    // The block JSON the vanilla core serializes.
    type TessSymbolVanilla = {
        text: string;
        confidence: number;
        bbox: TessBbox;
        is_superscript: number;
        is_subscript: number;
        is_dropcap: number;
    };

    type TessWordVanilla = {
        symbols: TessSymbolVanilla[];
        choices: TessChoice[];
        text: string;
        confidence: number;
        bbox: TessBbox;
        language: string | null;
        font_name: string;
    };

    type TessLineVanilla = {
        words: TessWordVanilla[];
        text: string;
        confidence: number;
        baseline: TessBaseline;
        rowAttributes: TessRowAttributes;
        bbox: TessBbox;
    };

    type TessParagraphVanilla = {
        lines: TessLineVanilla[];
        text: string;
        confidence: number;
        bbox: TessBbox;
        is_ltr: number;
    };

    type TessBlockVanilla = {
        paragraphs: TessParagraphVanilla[];
        text: string;
        confidence: number;
        bbox: TessBbox;
        blocktype: number;
    };

    type TessPage = {
        blocks: TessBlock[] | TessBlockVanilla[] | null;
        confidence: number;
        oem: string;
        osd: string;
        psm: string;
        text: string;
        version: string;
        hocr: string | null;
        tsv: string | null;
        box: string | null;
        unlv: string | null;
        imageColor: Uint8Array | null;
        imageGrey: Uint8Array | null;
        imageBinary: Uint8Array | null;
        rotateRadians: number | null;
        upscale: boolean;
        debug: string | null;
        debugVis: string | null;
        timing: { 1: number; 2: number | null; 3: number | null; 4: number };
        core: string | null;
        kernel: string;
    };

    /**
     * One recognition run's cost for a page. Dev only, not stable.
     */
    type OcrPageTiming = {
        0: number;
        1?: number;
        2?: number | null;
        3?: number | null;
        4?: number;
        dev?: Record<string, unknown>;
    };

}

export { };

