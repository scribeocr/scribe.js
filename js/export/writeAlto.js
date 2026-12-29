import ocr from '../objects/ocrObjects.js';
import { langToBcp47 } from '../utils/miscUtils.js';

/**
 * Export OCR data to ALTO XML (v2.0).
 * @param {Parameters<typeof writeAltoChunks>[0]} params
 * @returns {string}
 */
export function writeAlto(params) {
  return [...writeAltoChunks(params)].join('');
}

/**
 * Yield OCR data as ALTO XML (v2.0) string chunks.
 * @param {Object} params
 * @param {Array<OcrPage>} params.ocrData
 * @param {?Array<number>} [params.pageArr=null] - 0-based page indices to export, overriding `minValue` and `maxValue`.
 * @param {number} [params.minValue] - First 0-based page index to export (inclusive).
 * @param {number} [params.maxValue] - Last 0-based page index to export (inclusive).
 * @param {?Array<PageMetrics>} [params.pageMetrics=null] - Supplies dimensions for pages missing from `ocrData`.
 * @param {?Array<?[number, number]>} [params.fileDims=null] - Per page, the `[width, height]` to write the page at, for text converted from a file of another pixel size.
 * @param {?import('../containers/scribeDoc.js').ScribeDoc} [params.doc=null] - Owning document for progress reporting.
 * @returns {Generator<string>}
 */
export function* writeAltoChunks({
  ocrData, pageArr = null, minValue, maxValue, pageMetrics = null, fileDims = null, doc = null,
}) {
  if (!pageArr) {
    if (minValue === null || minValue === undefined) minValue = 0;
    if (maxValue === null || maxValue === undefined || maxValue < 0) maxValue = ocrData.length - 1;
    pageArr = [];
    for (let i = minValue; i <= maxValue; i++) pageArr.push(i);
  }

  const stylesMap = new Map();
  let styleIdCounter = 0;

  /**
   * Get or create a style ID for a given font family and size
   * @param {string} fontFamily
   * @param {number} fontSize
   * @returns {string}
   */
  function getStyleId(fontFamily, fontSize) {
    const key = `${fontFamily || 'Default'}_${fontSize || 10}`;
    if (!stylesMap.has(key)) {
      const styleId = `font${styleIdCounter++}`;
      stylesMap.set(key, { id: styleId, fontFamily: fontFamily || 'Default', fontSize: fontSize || 10 });
    }
    return stylesMap.get(key).id;
  }

  /**
   * Compute along-line and cross-line scale factors for writing `line` at the output pixel dimensions for page `i`.
   * @param {number} i
   * @param {OcrLine} line
   */
  const lineFactors = (i, line) => {
    const dims = fileDims?.[i];
    const fx = dims ? dims[0] / line.page.dims.width : 1;
    const fy = dims ? dims[1] / line.page.dims.height : 1;
    return line.orientation % 2 === 1 ? { along: fy, across: fx } : { along: fx, across: fy };
  };

  for (const i of pageArr) {
    const pageObj = ocrData[i];
    if (!pageObj) continue;

    for (const lineObj of pageObj.lines) {
      const { across } = lineFactors(i, lineObj);
      for (const wordObj of lineObj.words) {
        if (wordObj.style.font || wordObj.style.size) {
          getStyleId(wordObj.style.font, (wordObj.style.size || 0) * across);
        }
      }
    }
  }

  let altoOut = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  altoOut += '<alto xmlns="http://www.loc.gov/standards/alto/ns-v2#" ';
  altoOut += 'xmlns:xlink="http://www.w3.org/1999/xlink" ';
  altoOut += 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ';
  altoOut += 'xsi:schemaLocation="http://www.loc.gov/standards/alto/ns-v2# http://www.loc.gov/standards/alto/alto-v2.0.xsd">\n';

  altoOut += '<Description>\n';
  altoOut += '<MeasurementUnit>pixel</MeasurementUnit>\n';
  altoOut += '<OCRProcessing ID="IdOcr"><ocrProcessingStep>';
  const today = new Date().toISOString().split('T')[0];
  altoOut += `<processingDateTime>${today}</processingDateTime>`;
  altoOut += '<processingSoftware>';
  altoOut += '<softwareCreator>scribeocr</softwareCreator>';
  altoOut += '<softwareName>scribe.js</softwareName>';
  altoOut += '</processingSoftware>';
  altoOut += '</ocrProcessingStep></OCRProcessing>\n';
  altoOut += '</Description>\n';

  if (stylesMap.size > 0) {
    altoOut += '<Styles>';
    for (const [, style] of stylesMap) {
      altoOut += `<TextStyle ID="${style.id}" FONTFAMILY="${ocr.escapeXml(style.fontFamily)}" FONTSIZE="${Number(style.fontSize)}"/>`;
    }
    altoOut += '\n</Styles>\n';
  }

  altoOut += '<Layout>\n';
  yield altoOut;

  for (const pageIndex of pageArr) {
    altoOut = '';
    const pageObj = ocrData[pageIndex];

    let pageHeight = 0;
    let pageWidth = 0;
    if (pageObj && fileDims?.[pageIndex]) {
      [pageWidth, pageHeight] = fileDims[pageIndex];
    } else if (pageObj) {
      pageHeight = pageObj.dims.height;
      pageWidth = pageObj.dims.width;
    } else if (pageMetrics[pageIndex]) {
      pageHeight = pageMetrics[pageIndex].dims.height;
      pageWidth = pageMetrics[pageIndex].dims.width;
    }

    altoOut += `<Page ID="Page${pageIndex + 1}" PHYSICAL_IMG_NR="${pageIndex + 1}" HEIGHT="${Number(pageHeight)}" WIDTH="${Number(pageWidth)}">\n`;

    if (!pageObj || pageObj.lines.length === 0) {
      altoOut += '</Page>\n';
      yield altoOut;
      continue;
    }

    altoOut += `<PrintSpace HEIGHT="${Number(pageHeight)}" WIDTH="${Number(pageWidth)}" VPOS="0" HPOS="0">\n`;

    let parCurrent = null;
    let blockIndex = 0;
    let blockStyleRef = null;
    let blockLang = null;

    for (let lineIndex = 0; lineIndex < pageObj.lines.length; lineIndex++) {
      const lineObj = pageObj.lines[lineIndex];

      if (lineObj.words.length === 0) continue;

      if (blockIndex === 0 || lineObj.par !== parCurrent) {
        if (blockIndex > 0) {
          altoOut += '</TextBlock>\n';
        }

        parCurrent = lineObj.par;

        const lineScale = lineFactors(pageIndex, lineObj);
        let blockLeft = Math.round(lineObj.bbox.left * lineScale.along);
        let blockTop = Math.round(lineObj.bbox.top * lineScale.across);
        let blockRight = Math.round(lineObj.bbox.right * lineScale.along);
        let blockBottom = Math.round(lineObj.bbox.bottom * lineScale.across);

        const blockStyleCounts = new Map();
        const blockLangCounts = new Map();
        for (let j = lineIndex; j < pageObj.lines.length; j++) {
          const nextLine = pageObj.lines[j];
          if (nextLine.words.length === 0) continue;
          if (j > lineIndex && nextLine.par !== parCurrent) break;

          const nextScale = lineFactors(pageIndex, nextLine);
          if (j > lineIndex) {
            blockLeft = Math.min(blockLeft, Math.round(nextLine.bbox.left * nextScale.along));
            blockTop = Math.min(blockTop, Math.round(nextLine.bbox.top * nextScale.across));
            blockRight = Math.max(blockRight, Math.round(nextLine.bbox.right * nextScale.along));
            blockBottom = Math.max(blockBottom, Math.round(nextLine.bbox.bottom * nextScale.across));
          }

          for (const word of nextLine.words) {
            if (word.style.font || word.style.size) {
              const styleId = getStyleId(word.style.font || '', (word.style.size || 0) * nextScale.across);
              blockStyleCounts.set(styleId, (blockStyleCounts.get(styleId) || 0) + 1);
            }
            if (word.lang) {
              blockLangCounts.set(word.lang, (blockLangCounts.get(word.lang) || 0) + 1);
            }
          }
        }

        blockStyleRef = null;
        let maxCount = 0;
        for (const [styleId, count] of blockStyleCounts) {
          if (count > maxCount) {
            maxCount = count;
            blockStyleRef = styleId;
          }
        }

        blockLang = null;
        let maxLangCount = 0;
        for (const [lang, count] of blockLangCounts) {
          if (count > maxLangCount) {
            maxLangCount = count;
            blockLang = lang;
          }
        }

        const blockWidth = blockRight - blockLeft;
        const blockHeight = blockBottom - blockTop;

        altoOut += `<TextBlock ID="Page${pageIndex + 1}_Block${blockIndex + 1}" `;
        altoOut += `HEIGHT="${blockHeight}" WIDTH="${blockWidth}" `;
        altoOut += `VPOS="${blockTop}" HPOS="${blockLeft}"`;
        if (blockLang) {
          altoOut += ` language="${ocr.escapeXml(langToBcp47(blockLang) || blockLang)}"`;
        }
        if (blockStyleRef) {
          altoOut += ` STYLEREFS="${blockStyleRef}"`;
        }
        altoOut += '>\n';

        blockIndex++;
      }

      const { along, across } = lineFactors(pageIndex, lineObj);
      const lineLeft = Math.round(lineObj.bbox.left * along);
      const lineTop = Math.round(lineObj.bbox.top * across);
      const lineRight = Math.round(lineObj.bbox.right * along);
      const lineBottom = Math.round(lineObj.bbox.bottom * across);
      const lineWidth = lineRight - lineLeft;
      const lineHeight = lineBottom - lineTop;

      altoOut += `<TextLine HEIGHT="${lineHeight}" WIDTH="${lineWidth}" `;
      altoOut += `VPOS="${lineTop}" HPOS="${lineLeft}">`;

      for (let wordIndex = 0; wordIndex < lineObj.words.length; wordIndex++) {
        const wordObj = lineObj.words[wordIndex];

        const wordLeft = Math.round(wordObj.bbox.left * along);
        const wordTop = Math.round(wordObj.bbox.top * across);
        const wordRight = Math.round(wordObj.bbox.right * along);
        const wordBottom = Math.round(wordObj.bbox.bottom * across);
        const wordWidth = wordRight - wordLeft;
        const wordHeight = wordBottom - wordTop;

        let styleAttr = '';
        const styleAttrs = [];
        if (wordObj.style.bold) styleAttrs.push('bold');
        if (wordObj.style.italic) styleAttrs.push('italic');
        if (wordObj.style.underline) styleAttrs.push('underline');
        if (wordObj.style.sup) styleAttrs.push('superscript');
        if (wordObj.style.smallCaps) styleAttrs.push('smallCaps');

        if (styleAttrs.length > 0) {
          styleAttr = ` STYLE="${styleAttrs.join(' ')}"`;
        }

        let styleRefsAttr = '';
        if (wordObj.style.font || wordObj.style.size) {
          const styleId = getStyleId(wordObj.style.font || '', (wordObj.style.size || 0) * across);
          // Only add STYLEREFS if it differs from the block-level style
          if (styleId !== blockStyleRef) {
            styleRefsAttr = ` STYLEREFS="${styleId}"`;
          }
        }

        let langAttr = '';
        if (wordObj.lang) {
          // Only add language if it differs from the block-level language
          if (wordObj.lang !== blockLang) {
            langAttr = ` language="${ocr.escapeXml(langToBcp47(wordObj.lang) || wordObj.lang)}"`;
          }
        }

        let wcAttr = '';
        if (wordObj.conf !== undefined && wordObj.conf !== null) {
          const confNormalized = wordObj.conf / 100;
          wcAttr = ` WC="${confNormalized.toFixed(2)}"`;
        }

        altoOut += `<String${styleAttr}${langAttr}${wcAttr}${styleRefsAttr} `;
        altoOut += `CONTENT="${ocr.escapeXml(wordObj.text)}" `;
        altoOut += `HEIGHT="${wordHeight}" WIDTH="${wordWidth}" `;
        altoOut += `VPOS="${wordTop}" HPOS="${wordLeft}"/>`;

        // The ALTO XML format uses explicit SP elements to denote spaces between words.
        // While this seems redundant if we understand each <string> element to represent a word,
        // it is encouraged by Library of Congress standards.
        // "The use of SP and HYP are encouraged"
        // https://www.loc.gov/ndnp/guidelines/NDNP_202628TechNotes.pdf
        if (wordIndex < lineObj.words.length - 1) {
          const nextWord = lineObj.words[wordIndex + 1];
          const spaceWidth = Math.round(nextWord.bbox.left * along) - wordRight - 2;
          if (spaceWidth > 0) {
            altoOut += `<SP WIDTH="${spaceWidth}" VPOS="${wordTop}" HPOS="${wordRight + 1}"/>`;
          }
        }
      }

      altoOut += '</TextLine>\n';
    }

    altoOut += '</TextBlock>\n';

    altoOut += '</PrintSpace>\n';
    altoOut += '</Page>\n';

    doc?.progressHandler({ n: pageIndex, type: 'export', info: {} });
    yield altoOut;
  }

  yield '</Layout>\n</alto>\n';
}
