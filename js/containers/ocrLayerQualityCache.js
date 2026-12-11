// Kept separate from `ocrLayerQuality.js` so `scribe.terminate()` can clear it without importing the estimator.

/** Lazy-loaded lookup tables for the OCR layer quality estimator. */
export const ocrLayerQualityCache = {
  /** @type {?Promise<import('../ocrLayerQuality.js').OcrLayerTables>} */
  tables: null,
};
