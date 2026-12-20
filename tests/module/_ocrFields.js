/**
 * Own property names on pages, lines, words, or chars beyond those OcrPage, OcrLine, OcrWord, and OcrChar declare.
 * Undeclared properties on those objects serialize into every `.scribe` export.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} d
 */
export const strayFields = (d) => {
  const pageFields = ['angle', 'dims', 'lines', 'n', 'pars', 'graphicLines', 'tableBoxes', 'textSource'];
  const lineFields = ['ascHeight', 'baseline', 'bbox', 'debug', 'id', 'lineNum', 'orientation', 'page', 'pageNum', 'par', 'words', 'xHeight'];
  const wordFields = ['bbox', 'chars', 'compTruth', 'conf', 'debug', 'footnoteParId', 'id', 'lang', 'line',
    'matchTruth', 'readings', 'style', 'styleRuns', 'text', 'visualCoords'];
  const charFields = ['bbox', 'text'];
  const page = new Set();
  const lineSet = new Set();
  const word = new Set();
  const char = new Set();
  for (let n = 0; n < d.pageCount; n++) {
    const p = d.getPage(n, { detail: true });
    Object.keys(p).filter((k) => !pageFields.includes(k)).forEach((k) => page.add(k));
    for (const line of p.lines) {
      Object.keys(line).filter((k) => !lineFields.includes(k)).forEach((k) => lineSet.add(k));
      for (const w of line.words) {
        Object.keys(w).filter((k) => !wordFields.includes(k)).forEach((k) => word.add(k));
        for (const c of w.chars || []) Object.keys(c).filter((k) => !charFields.includes(k)).forEach((k) => char.add(k));
      }
    }
  }
  return {
    page: [...page], line: [...lineSet], word: [...word], char: [...char],
  };
};

/** All-zero `paragraphFaults` result for a document with consistent paragraph and line links. */
export const NO_PARAGRAPH_FAULTS = Object.freeze({
  unlisted: 0, foreign: 0, ghost: 0, shared: 0, strayPage: 0, empty: 0,
});

/**
 * Count inconsistencies between `page.pars` and `page.lines` across all pages of `d`.
 * Lines with no paragraph are not counted, since lifted fill text and OCR pages without paragraphs have them.
 * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} d
 */
export const paragraphFaults = (d) => {
  const out = { ...NO_PARAGRAPH_FAULTS };
  for (let n = 0; n < d.pageCount; n++) {
    const page = d.pageStore.readOnlyPage(n);
    if (!page) continue;
    const onPage = new Set(page.lines);
    const listed = new Set();
    for (const par of page.pars) {
      if (par.page !== page) out.strayPage++;
      if (par.lines.length === 0) out.empty++;
      for (const line of par.lines) {
        if (!onPage.has(line)) out.ghost++;
        if (listed.has(line)) out.shared++;
        else listed.add(line);
      }
    }
    for (const line of page.lines) {
      if (!line.par) continue;
      if (!page.pars.includes(line.par)) out.foreign++;
      else if (!line.par.lines.includes(line)) out.unlisted++;
    }
  }
  return out;
};
