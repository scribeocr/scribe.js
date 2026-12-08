// Kept separate from `ocrLayerQuality.js` so `scribe.terminate()` can clear it without pulling the estimator into builds that never call it.

/** Lazy-loaded lookup tables for the OCR layer quality estimator. */
export const ocrLayerQualityCache = {
  /** @type {?Promise<import('../ocrLayerQuality.js').OcrLayerTables>} */
  tables: null,
};
