import ocr from '../objects/ocrObjects.js';

import { pass2, pass3 } from './convertPageShared.js';

import { LayoutDataTablePage } from '../objects/layoutObjects.js';
import {
  ascCharArr, getTextScript, mean50, xCharArr,
} from '../utils/miscUtils.js';

const baselineCharArr = [...xCharArr, ...ascCharArr];

/**
 * Move every line, word and character box of `pageObj` by `origin`, from crop pixels onto the deskewed page.
 * @param {OcrPage} pageObj
 * @param {{x: number, y: number}} origin
 */
function shiftBoxes(pageObj, origin) {
  const boxes = pageObj.lines.flatMap((lineObj) => [lineObj.bbox, ...lineObj.words.flatMap((wordObj) => [wordObj.bbox, ...(wordObj.chars || []).map((charObj) => charObj.bbox)])]);
  for (const box of boxes) {
    box.left += origin.x;
    box.right += origin.x;
    box.top += origin.y;
    box.bottom += origin.y;
  }
}

/**
 * Recompute each paragraph's bounding box from its lines.
 * @param {OcrPage} pageObj
 */
function fitParBoxes(pageObj) {
  for (const parObj of pageObj.pars) {
    parObj.bbox = {
      left: Math.min(...parObj.lines.map((lineObj) => lineObj.bbox.left)),
      top: Math.min(...parObj.lines.map((lineObj) => lineObj.bbox.top)),
      right: Math.max(...parObj.lines.map((lineObj) => lineObj.bbox.right)),
      bottom: Math.max(...parObj.lines.map((lineObj) => lineObj.bbox.bottom)),
    };
  }
}

/**
 * Build page objects from built-in recognition engine results.
 * @param {Object} params
 * @param {Array<TessBlock>} params.ocrBlocks
 * @param {number} params.n
 * @param {dims} params.pageDims
 * @param {number} params.rotateAngle - The angle that the input image is rotated prior to recognition.
 *    This is used to transform OCR coordinates back to the original coordinate space after recognizing a rotated intermediate image.
 * @param {boolean} [params.upscale=false]
 * @param {?number} [params.sourcePageN] - The page's index in its source file, set once the page order has been edited.
 * @param {?{x: number, y: number}} [params.cropOrigin] - For an area read from a crop, the crop's top left corner on the page deskewed by `rotateAngle`.
 */
export async function convertPageBlocks({
  ocrBlocks, n, pageDims, rotateAngle, upscale = false, sourcePageN = null, cropOrigin = null,
}) {
  rotateAngle = rotateAngle || 0;

  if (upscale) {
    pageDims.height *= 2;
    pageDims.width *= 2;
  }

  const currentLang = 'eng';

  const pageObj = new ocr.OcrPage(n, pageDims);
  pageObj.textSource = 'scribe.js';

  let wordCount = 0;
  /**
   * The words whose characters the OCR engine dropped.
   * @type {OcrWord[]}
   */
  const dropChars = [];

  for (let i = 0; i < ocrBlocks.length; i++) {
    const block = ocrBlocks[i];
    for (let j = 0; j < block.paragraphs.length; j++) {
      const paragraph = block.paragraphs[j];

      const parbox = {
        left: paragraph.bbox.x0, top: paragraph.bbox.y0, right: paragraph.bbox.x1, bottom: paragraph.bbox.y1,
      };

      const parObj = new ocr.OcrPar(pageObj, parbox);

      for (let k = 0; k < paragraph.lines.length; k++) {
        const line = paragraph.lines[k];

        const linebox = {
          left: line.bbox.x0, top: line.bbox.y0, right: line.bbox.x1, bottom: line.bbox.y1,
        };

        const x0 = line.baseline.x0 - linebox.left;
        const x1 = line.baseline.x1 - linebox.left;
        const y0 = line.baseline.y0 - linebox.bottom;
        const y1 = line.baseline.y1 - linebox.bottom;

        const baselineSlope = (y1 - y0) / (x1 - x0);
        const baselinePoint = y0 - baselineSlope * x0;

        const baseline = [baselineSlope, baselinePoint];

        // This case presumably happens for vertical text, which we currently do not support.
        if (!Number.isFinite(baselineSlope) || !Number.isFinite(baselinePoint)) {
          baseline[0] = 0;
          baseline[1] = 0;
        }

        const lineObj = new ocr.OcrLine(pageObj, linebox, baseline, line.ascheight, line.xheight);
        lineObj.par = parObj;

        for (let l = 0; l < line.words.length; l++) {
          const word = line.words[l];

          const wordbox = {
            left: word.bbox.x0, top: word.bbox.y0, right: word.bbox.x1, bottom: word.bbox.y1,
          };

          const id = `word_${n + 1}_${wordCount}`;
          wordCount++;

          // Words containing only space characters are skipped.
          if (word.text.trim() === '') continue;

          let wordLang = word.language || currentLang;
          if (['chi_sim', 'chi_tra'].includes(wordLang)) {
            const { han: hanChars, latin: latinChars } = getTextScript(word.text);

            if (hanChars === 0) {
              // Do not let languages be switched for a word that contains 0 Han characters.
              if (!['chi_sim', 'chi_tra'].includes(currentLang)) {
                wordLang = currentLang;
              // Do not let language be Chinese for any word that contains no Han characters and >0 non-Chinese characters.
              // TODO: Assign the appropriate Latin language (not necessarily English).
              } else if (latinChars > 0) {
                wordLang = 'eng';
              }
            }
          }

          // For Chinese, individual characters are treated as words.
          // A word the core emitted without characters falls through to the whole-word path below.
          if (['chi_sim', 'chi_tra'].includes(wordLang) && word.symbols) {
            for (let m = 0; m < word.symbols.length; m++) {
              const symbol = word.symbols[m];

              const symbolbox = {
                left: symbol.bbox.x0, top: symbol.bbox.y0, right: symbol.bbox.x1, bottom: symbol.bbox.y1,
              };

              const wordObj = new ocr.OcrWord(lineObj, `${id}_${m}`, symbol.text, symbolbox);
              wordObj.conf = symbol.confidence;
              wordObj.lang = wordLang;

              lineObj.words.push(wordObj);
            }
            continue;
          }

          const wordObj = new ocr.OcrWord(lineObj, id, word.text.trim(), wordbox);
          wordObj.lang = wordLang;
          wordObj.conf = word.confidence;
          wordObj.style.font = word.font_name;
          wordObj.style.italic = !!word.italic;
          wordObj.style.smallCaps = !!word.smallcaps;
          wordObj.style.sup = !!word.superscript;
          wordObj.compTruth = !!word.comp;
          wordObj.matchTruth = !!word.match;
          if (word.alt) {
            wordObj.readings = [{
              source: 'scribe', text: wordObj.text, conf: word.confidence,
            }, ...word.alt.map((a, altI) => ({
              source: 'scribe', text: a.text, conf: a.conf, rank: altI + 2, ...(a.span > 1 ? { span: a.span } : {}), ...(a.msg ? { msg: a.msg } : {}),
            }))];
          }
          wordObj.chars = word.symbols === null ? null : word.symbols.map((symbol) => new ocr.OcrChar(symbol.text, {
            left: symbol.bbox.x0, top: symbol.bbox.y0, right: symbol.bbox.x1, bottom: symbol.bbox.y1,
          }));
          if (!word.charsKept) dropChars.push(wordObj);
          lineObj.words.push(wordObj);
        }

        if (lineObj.words.length > 0) {
          pageObj.lines.push(lineObj);
          parObj.lines.push(lineObj);
        }
      }
      if (parObj.lines.length > 0) {
        pageObj.pars.push(parObj);
      }
    }
  }

  pageObj.angle = rotateAngle;

  if (upscale) ocr.scalePage(pageObj, 0.5);

  if (cropOrigin) shiftBoxes(pageObj, cropOrigin);

  if (Math.abs(rotateAngle) > 0.05) {
    for (const lineObj of pageObj.lines) ocr.rotateLine(lineObj, rotateAngle, null, true);
  }
  fitParBoxes(pageObj);
  for (const wordObj of dropChars) wordObj.chars = null;
  if (!pageObj.angle && !cropOrigin) {
    const angleRisePage = pageObj.lines.filter((lineObj) => (lineObj.bbox.right - lineObj.bbox.left) >= 200).map((lineObj) => lineObj.baseline[0]);
    pageObj.angle = Math.asin(mean50(angleRisePage) || 0) * (180 / Math.PI);
  }
  const langSet = new Set();
  for (const lineObj of pageObj.lines) for (const wordObj of lineObj.words) langSet.add(wordObj.lang);

  ocr.assignPageIds([{ pageObj, sourcePageN }]);

  return {
    pageObj, dataTables: new LayoutDataTablePage(n), warn: { char: '' }, langSet,
  };
}

/**
 * Build page objects from recognition engine results from unmodified Tesseract build.
 * @param {Object} params
 * @param {Array<TessBlockVanilla>} params.ocrBlocks
 * @param {number} params.n
 * @param {dims} params.pageDims
 * @param {number} params.rotateAngle - Angle that input image is rotated prior to recognition.
 *    Used to transform OCR coordinates back to the original coordinate space after recognizing a rotated intermediate image.
 * @param {boolean} params.legacy - The page came from the Legacy engine.
 *    Its character boxes re-derive a single-word line's baseline.
 * @param {boolean} [params.upscale=false]
 * @param {?number} [params.sourcePageN] - The page's index in its source file, set once the page order has been edited.
 * @param {?{x: number, y: number}} [params.cropOrigin] - For an area read from a crop, the crop's top left corner on the page deskewed by `rotateAngle`.
 */
export async function convertPageBlocksVanilla({
  ocrBlocks, n, pageDims, rotateAngle, legacy, upscale = false, sourcePageN = null, cropOrigin = null,
}) {
  rotateAngle = rotateAngle || 0;

  if (upscale) {
    pageDims.height *= 2;
    pageDims.width *= 2;
  }

  const currentLang = 'eng';

  const pageObj = new ocr.OcrPage(n, pageDims);
  pageObj.textSource = 'tesseract';

  let wordCount = 0;

  for (let i = 0; i < ocrBlocks.length; i++) {
    const block = ocrBlocks[i];
    for (let j = 0; j < block.paragraphs.length; j++) {
      const paragraph = block.paragraphs[j];

      const parbox = {
        left: paragraph.bbox.x0, top: paragraph.bbox.y0, right: paragraph.bbox.x1, bottom: paragraph.bbox.y1,
      };

      const parObj = new ocr.OcrPar(pageObj, parbox);

      for (let k = 0; k < paragraph.lines.length; k++) {
        const line = paragraph.lines[k];

        const linebox = {
          left: line.bbox.x0, top: line.bbox.y0, right: line.bbox.x1, bottom: line.bbox.y1,
        };

        const x0 = line.baseline.x0 - linebox.left;
        const x1 = line.baseline.x1 - linebox.left;
        const y0 = line.baseline.y0 - linebox.bottom;
        const y1 = line.baseline.y1 - linebox.bottom;

        const baselineSlope = (y1 - y0) / (x1 - x0);
        const baselinePoint = y0 - baselineSlope * x0;

        const baseline = [baselineSlope, baselinePoint];

        // This case presumably happens for vertical text, which we currently do not support.
        if (!Number.isFinite(baselineSlope) || !Number.isFinite(baselinePoint)) {
          baseline[0] = 0;
          baseline[1] = 0;
        }

        const ascHeight = line.rowAttributes.rowHeight - line.rowAttributes.descenders;
        const xHeight = line.rowAttributes.rowHeight - line.rowAttributes.descenders - line.rowAttributes.ascenders;

        const lineObj = new ocr.OcrLine(pageObj, linebox, baseline, ascHeight, xHeight);
        lineObj.par = parObj;

        for (let l = 0; l < line.words.length; l++) {
          const word = line.words[l];

          const wordbox = {
            left: word.bbox.x0, top: word.bbox.y0, right: word.bbox.x1, bottom: word.bbox.y1,
          };

          const id = `word_${n + 1}_${wordCount}`;
          wordCount++;

          // Words containing only space characters are skipped.
          if (word.text.trim() === '') continue;

          let wordLang = word.language || currentLang;
          if (['chi_sim', 'chi_tra'].includes(wordLang)) {
            const { han: hanChars, latin: latinChars } = getTextScript(word.text);

            if (hanChars === 0) {
              // Do not let languages be switched for a word that contains 0 Han characters.
              if (!['chi_sim', 'chi_tra'].includes(currentLang)) {
                wordLang = currentLang;
              // Do not let language be Chinese for any word that contains no Han characters and >0 non-Chinese characters.
              // TODO: Assign the appropriate Latin language (not necessarily English).
              } else if (latinChars > 0) {
                wordLang = 'eng';
              }
            }
          }

          // For Chinese, individual characters are treated as words.
          if (['chi_sim', 'chi_tra'].includes(wordLang)) {
            for (let m = 0; m < word.symbols.length; m++) {
              const symbol = word.symbols[m];

              const symbolbox = {
                left: symbol.bbox.x0, top: symbol.bbox.y0, right: symbol.bbox.x1, bottom: symbol.bbox.y1,
              };

              const wordObj = new ocr.OcrWord(lineObj, `${id}_${m}`, symbol.text, symbolbox);
              wordObj.conf = symbol.confidence;
              wordObj.lang = wordLang;

              lineObj.words.push(wordObj);
            }
            continue;
          }

          const wordObj = new ocr.OcrWord(lineObj, id, word.text.trim(), wordbox);
          wordObj.lang = wordLang;
          wordObj.conf = word.confidence;

          // Keep alternative choices if they have higher confidence than the primary choice.
          // This happens when the original "best choice" is rejected due to an ad-hoc penalty, most frequently because it is a non-dictionary word.
          if (word.choices.length > 0) {
            word.choices.sort((a, b) => b.confidence - a.confidence);
            if (word.choices[0].text !== word.text) {
              wordObj.readings = [{
                source: 'scribe', text: wordObj.text, conf: word.confidence,
              }, {
                source: 'scribe', text: word.choices[0].text, conf: word.choices[0].confidence, rank: 2, msg: 'c1',
              }];
            }
          }

          wordObj.chars = [];
          for (let m = 0; m < word.symbols.length; m++) {
            const symbol = word.symbols[m];

            // The LSTM model sometimes produces space characters.
            if (!symbol.text?.trim()) continue;

            const symbolbox = {
              left: symbol.bbox.x0, top: symbol.bbox.y0, right: symbol.bbox.x1, bottom: symbol.bbox.y1,
            };

            const charObj = new ocr.OcrChar(symbol.text, symbolbox);

            wordObj.chars.push(charObj);
          }

          lineObj.words.push(wordObj);
        }

        if (lineObj.words.length > 0) {
          // If the line contains only one word and this is Tesseract Legacy (so bounding boxes are accurate), re-calculate the baseline.
          // Tesseract calculates the baseline early in the recognition process under the assumption that most text is on the baseline,
          // so baselines are frequently inaccurate for single-word lines.
          if (lineObj.words.length === 1 && legacy && lineObj.words[0].chars) {
            const baselineBottomArr = lineObj.words[0].chars.filter((char) => baselineCharArr.includes(char.text)).map((char) => char.bbox.bottom);
            if (baselineBottomArr.length * 2 > lineObj.words[0].chars.length) {
              const baselineBottom = mean50(baselineBottomArr);
              lineObj.baseline[1] = baselineBottom - lineObj.bbox.bottom;
            }
          }
          pageObj.lines.push(lineObj);
          parObj.lines.push(lineObj);
        }
      }
      if (parObj.lines.length > 0) {
        pageObj.pars.push(parObj);
      }
    }
  }

  pageObj.angle = rotateAngle;

  if (upscale) ocr.scalePage(pageObj, 0.5);

  if (cropOrigin) shiftBoxes(pageObj, cropOrigin);

  pass2(pageObj, rotateAngle);
  fitParBoxes(pageObj);
  const langSet = pass3(pageObj, !cropOrigin);

  ocr.assignPageIds([{ pageObj, sourcePageN }]);

  return {
    pageObj, dataTables: new LayoutDataTablePage(n), warn: { char: '' }, langSet,
  };
}
