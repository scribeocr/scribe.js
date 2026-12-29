import { extractPdfAnnotations } from '../../pdf/parsePdfAnnots.js';
import { layoutFieldValue } from '../../pdf/formFieldLayout.js';
import { encodeWinAnsiLiteral, unicodeToWinAnsi } from '../../pdf/fonts/standardEncodings.js';
import { applyStandardFontWidths } from '../../pdf/fonts/standardFontMetrics.js';
import {
  findTopLevelKeyIndex, resolveDictValue, resolveNumArray, resolveStringValue,
  resolveArrayValue, resolveNameValue, resolveIntValue, scopeDictKeys, parseDictEntries, extractDict,
} from '../../pdf/pdfPrimitives.js';

const helvWidths = new Map();
const helvDefaultWidth = applyStandardFontWidths('Helvetica', helvWidths) ?? 500;
const zapfWidths = new Map();
const zapfDefaultWidth = applyStandardFontWidths('ZapfDingbats', zapfWidths) ?? 750;

/**
 * Build a serialized form XObject stream for a widget appearance.
 * @param {number} objNum
 * @param {number} rectW
 * @param {number} rectH
 * @param {string} content
 * @param {string} fonts - A `/Font<<...>>` resource entry, or '' for a stream that shows no text.
 * @returns {{objNum: number, content: string}}
 */
function appearanceStreamObject(objNum, rectW, rectH, content, fonts) {
  return {
    objNum,
    content: `${objNum} 0 obj\n<</Type/XObject/Subtype/Form/FormType 1/BBox[0 0 ${rectW} ${rectH}]`
      + `/Resources<<${fonts}/ProcSet[/PDF${fonts ? '/Text' : ''}]>>/Length ${content.length}>>\nstream\n${content}\nendstream\nendobj\n\n`,
  };
}

/**
 * Skips one PDF value starting at `j` and returns the index just past it.
 * `j` must be at the value's first character, not leading whitespace.
 * @param {string} s
 * @param {number} j
 * @returns {number}
 */
function skipPdfValue(s, j) {
  const c = s[j];
  if (c === '(') {
    let depth = 0;
    for (let i = j; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) return i + 1; }
    }
    return s.length;
  }
  if (c === '<' && s[j + 1] === '<') {
    let depth = 0;
    for (let i = j; i < s.length; i++) {
      const ch = s[i];
      if (ch === '(') { i = skipPdfValue(s, i) - 1; continue; }
      if (ch === '<' && s[i + 1] === '<') { depth++; i++; continue; }
      if (ch === '>' && s[i + 1] === '>') { depth--; i++; if (depth === 0) return i + 1; }
    }
    return s.length;
  }
  if (c === '<') {
    const end = s.indexOf('>', j);
    return end === -1 ? s.length : end + 1;
  }
  if (c === '[') {
    let depth = 0;
    for (let i = j; i < s.length; i++) {
      const ch = s[i];
      if (ch === '(') { i = skipPdfValue(s, i) - 1; continue; }
      if (ch === '<' && s[i + 1] === '<') { i = skipPdfValue(s, i) - 1; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth === 0) return i + 1; }
    }
    return s.length;
  }
  if (c === '/') {
    let i = j + 1;
    while (i < s.length && !/[\s()<>[\]{}/%]/.test(s[i])) i++;
    return i;
  }
  const refM = /^(\d+)\s+(\d+)\s+R(?![A-Za-z0-9])/.exec(s.slice(j));
  if (refM) return j + refM[0].length;
  let i = j;
  while (i < s.length && !/[\s()<>[\]{}/%]/.test(s[i])) i++;
  return i;
}

/**
 * Removes a top-level key (and its value) from a dictionary's text.
 * @param {string} dict - Object text whose outermost `<< ... >>` is the dictionary.
 * @param {string} key
 * @returns {string}
 */
export function stripTopLevelKey(dict, key) {
  let depth = 0;
  for (let i = 0; i < dict.length; i++) {
    const c = dict[i];
    if (c === '(') { i = skipPdfValue(dict, i) - 1; continue; }
    if (c === '<' && dict[i + 1] === '<') { depth++; i++; continue; }
    if (c === '>' && dict[i + 1] === '>') { depth--; i++; continue; }
    if (c === '<') { i = skipPdfValue(dict, i) - 1; continue; }
    if (c === '/' && depth === 1 && dict.startsWith(key, i + 1) && !/[A-Za-z0-9]/.test(dict[i + 1 + key.length] || ' ')) {
      let j = i + 1 + key.length;
      while (j < dict.length && /\s/.test(dict[j])) j++;
      j = skipPdfValue(dict, j);
      return dict.slice(0, i) + dict.slice(j);
    }
  }
  return dict;
}

/**
 * Encodes a field value for /V, a PDF text string.
 * A literal carries only the characters PDFDocEncoding shares with Unicode: printable ASCII and U+00A1-U+00FF less the soft hyphen (Annex D.3).
 * Anything else goes as UTF-16BE, line breaks included, because readers normalize any end-of-line inside a literal string to a single newline.
 * @param {string} value
 * @returns {string}
 */
function encodePdfTextString(value) {
  if (!/[^\x20-\x7e\xa1-\xac\xae-\xff]/.test(value)) {
    return `(${value.replace(/[\\()]/g, (ch) => `\\${ch}`)})`;
  }
  let hex = 'FEFF';
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `<${hex}>`;
}

/**
 * Builds the replacement and new PDF objects that write changed form-field values back into the source PDF.
 *
 * @param {Object} args
 * @param {import('../../pdf/objectCache.js').ObjectCache} args.objCache
 * @param {Array<{objNum: number, objText: string}>} args.pages
 * @param {number[]} args.pageIndices
 * @param {Array<?Annotation[]>} args.annotationsPages
 * @param {number} args.startingNextObjNum
 * @param {?number} args.catalogObjNum
 * @param {?function(string): void} [args.warningHandler]
 * @returns {{
 *   replacements: Map<number, string>,
 *   newObjects: Array<{objNum: number, content: string}>,
 *   catalogInsertRef: string,
 *   nextObjNum: number,
 * }}
 */
export function buildFormFieldUpdates({
  objCache, pages, pageIndices, annotationsPages, startingNextObjNum, catalogObjNum, warningHandler,
}) {
  /** @type {Map<number, string>} */
  const replacements = new Map();
  /** @type {Array<{objNum: number, content: string}>} */
  const newObjects = [];
  let nextObjNum = startingNextObjNum;
  let catalogInsertRef = '';

  /** @type {Array<AnnotationField & {srcRef: number}>} */
  const fieldRows = [];
  for (const i of pageIndices) {
    for (const a of annotationsPages[i] || []) {
      if (a.type === 'field' && a.srcRef != null) fieldRows.push(/** @type {AnnotationField & {srcRef: number}} */ (a));
    }
  }
  if (fieldRows.length === 0) {
    return {
      replacements, newObjects, catalogInsertRef, nextObjNum,
    };
  }

  /** @type {Map<number, import('../../pdf/parsePdfAnnots.js').PdfWidgetRaw>} */
  const rawByObjNum = new Map();
  /** @type {Map<number, Set<?string>>} */
  const shownStates = new Map();
  for (const i of pageIndices) {
    const { widgets } = extractPdfAnnotations(objCache, pages[i].objText);
    for (const w of widgets) {
      if (rawByObjNum.has(w.objNum)) continue;
      rawByObjNum.set(w.objNum, w);
      if (w.ft !== 'Btn') continue;
      let shown = shownStates.get(w.valueRef);
      if (!shown) { shown = new Set(); shownStates.set(w.valueRef, shown); }
      shown.add(w.onState);
    }
  }

  let needAppearances = false;
  for (const row of fieldRows) {
    const raw = rawByObjNum.get(row.srcRef);
    if (!raw) continue;
    const isButton = raw.ft === 'Btn';
    const rowRaw = row.value == null || row.value === '' ? null : row.value;
    // A `.scribe` restore can put 'Off' in a row.
    // The parser normalizes it to null.
    let rowValue = isButton && rowRaw === 'Off' ? null : rowRaw;
    const rawValue = raw.value == null || raw.value === '' ? null : raw.value;
    // Every widget row of a button field carries the shared value, so a kept page's row can hold a new value whose widget is on an omitted page.
    // A widget with a null onState can display any value, so keep rowValue when one is present.
    if (isButton && rowValue != null && rowValue !== rawValue) {
      const shown = /** @type {Set<?string>} */ (shownStates.get(raw.valueRef));
      if (!shown.has(rowValue) && !shown.has(null)) rowValue = null;
    }
    if (rowValue === rawValue) continue;

    let srcText = objCache.getObjectText(row.srcRef);
    if (!srcText) continue;
    srcText = stripTopLevelKey(srcText, 'V');
    if (isButton) {
      srcText = stripTopLevelKey(srcText, 'AS');
    } else {
      srcText = stripTopLevelKey(srcText, 'AP');
    }

    const escName = (s) => s.replace(/[^\x21-\x7e]|[()<>[\]{}/%#]/g, (ch) => `#${(ch.charCodeAt(0) & 0xff).toString(16).padStart(2, '0').toUpperCase()}`);

    let vInsert = '';
    let insert = '';
    if (isButton) {
      // A radio kid's /AS must name one of its own /AP /N states, so a deselected one takes /Off rather than the group value in /V.
      const as = raw.onState != null ? (rowValue === raw.onState ? rowValue : 'Off') : (rowValue || 'Off');
      vInsert = ` /V /${escName(rowValue || 'Off')}`;
      insert = ` /AS /${escName(as)}`;
      const onName = raw.onState ?? rowValue;
      if (onName != null && (raw.apStates?.[onName] == null || raw.apStates?.Off == null)) {
        let onRef = raw.apStates?.[onName] ?? null;
        let offRef = raw.apStates?.Off ?? null;
        if (!raw.apStates && raw.apRef != null) {
          if (rawValue != null) onRef = raw.apRef;
          else offRef = raw.apRef;
        }
        const rectW = Math.abs(raw.rect[2] - raw.rect[0]);
        const rectH = Math.abs(raw.rect[3] - raw.rect[1]);
        const mk = resolveDictValue(srcText, 'MK', objCache);
        const colorOp = (/** @type {?number[]} */ c, /** @type {boolean} */ fill) => {
          const op = c ? { 1: 'g', 3: 'rg', 4: 'k' }[c.length] : undefined;
          return op ? `${c.join(' ')} ${fill ? op : op.toUpperCase()} ` : '';
        };
        const bgOp = colorOp(mk ? resolveNumArray(mk, 'BG', objCache, null) : null, true);
        const bcOp = colorOp(mk ? resolveNumArray(mk, 'BC', objCache, null) : null, false);
        const box = (bgOp ? `${bgOp}0 0 ${rectW} ${rectH} re f ` : '') + (bcOp ? `${bcOp}1 w 0.5 0.5 ${rectW - 1} ${rectH - 1} re S ` : '');
        if (offRef == null) {
          offRef = nextObjNum++;
          newObjects.push(appearanceStreamObject(offRef, rectW, rectH, box.trim(), ''));
        }
        if (onRef == null) {
          // /MK /CA specifies a ZapfDingbats glyph code, defaulting to 'l' (dot) for radio buttons (/Ff 0x8000) and '4' (check mark) for checkboxes.
          const ca = mk ? resolveStringValue(mk, 'CA', objCache) : null;
          const glyph = ca ? ca[0] : (raw.ff & 0x8000 ? 'l' : '4');
          const size = Math.min(rectW, rectH) * 0.8;
          const glyphW = size * ((zapfWidths.get(glyph.charCodeAt(0)) ?? zapfDefaultWidth) / 1000);
          const da = raw.da ?? '';
          const tfEnd = da.lastIndexOf('Tf');
          const colorOps = tfEnd >= 0 ? da.slice(tfEnd + 2).trim() : '0 g';
          const mark = `q ${box}BT /ZaDb ${size.toFixed(2)} Tf ${colorOps} ${((rectW - glyphW) / 2).toFixed(2)} ${((rectH - size * 0.7) / 2).toFixed(2)} Td `
            + `(${glyph.replace(/[\\()]/g, (ch) => `\\${ch}`)}) Tj ET Q`;
          onRef = nextObjNum++;
          newObjects.push(appearanceStreamObject(onRef, rectW, rectH, mark, '/Font<</ZaDb<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats>>>>'));
        }
        let dText = '';
        const apBody = resolveDictValue(srcText, 'AP', objCache)?.slice(2, -2) ?? '';
        const dIdx = findTopLevelKeyIndex(apBody, '/D');
        if (dIdx !== -1) {
          let j = dIdx + '/D'.length;
          while (j < apBody.length && /\s/.test(apBody[j])) j++;
          dText = ` /D ${apBody.slice(j, skipPdfValue(apBody, j))}`;
        }
        srcText = stripTopLevelKey(srcText, 'AP');
        insert += ` /AP <</N <</${escName(onName)} ${onRef} 0 R /Off ${offRef} 0 R>>${dText}>>`;
      }
    } else if (rowValue == null) {
      const rectW = Math.abs(raw.rect[2] - raw.rect[0]);
      const rectH = Math.abs(raw.rect[3] - raw.rect[1]);
      const apObjNum = nextObjNum++;
      newObjects.push(appearanceStreamObject(apObjNum, rectW, rectH, '', ''));
      // Write an explicit empty /V so the widget does not inherit a value from an ancestor field dictionary.
      vInsert = ' /V ()';
      insert = ` /AP <</N ${apObjNum} 0 R>>`;
    } else if (encodeWinAnsiLiteral(rowValue) === null) {
      // The Helvetica/WinAnsi appearance synthesis cannot encode this value.
      vInsert = ` /V ${encodePdfTextString(rowValue)}`;
      needAppearances = true;
    } else {
      const rectW = Math.abs(raw.rect[2] - raw.rect[0]);
      const rectH = Math.abs(raw.rect[3] - raw.rect[1]);
      const layout = layoutFieldValue(rowValue, rectW, rectH, {
        multiline: !!row.multiline, comb: !!row.comb, maxLen: row.maxLen ?? raw.maxLen, quadding: raw.quadding, da: raw.da,
      });
      const tfEnd = raw.da ? raw.da.lastIndexOf('Tf') : -1;
      const colorOps = tfEnd >= 0 ? raw.da.slice(tfEnd + 2).trim() : '0 g';
      let textCommands = '';
      const combN = row.comb ? (row.maxLen ?? raw.maxLen) : null;
      for (const ll of layout.lines) {
        if (combN > 0) {
          // One glyph per cell, advance-centered like the viewer cover's text-align: center.
          const cellW = rectW / combN;
          for (const wd of ll.words) {
            const start = Math.round(wd.x0 / cellW);
            for (let i = 0; i < wd.text.length; i++) {
              const chW = layout.fontSize * ((helvWidths.get(unicodeToWinAnsi.get(wd.text.charCodeAt(i))) ?? helvDefaultWidth) / 1000);
              const x = (start + i) * cellW + (cellW - chW) / 2;
              textCommands += `1 0 0 1 ${x.toFixed(2)} ${ll.y.toFixed(2)} Tm (${encodeWinAnsiLiteral(wd.text[i])}) Tj `;
            }
          }
        } else {
          textCommands += `1 0 0 1 ${ll.x.toFixed(2)} ${ll.y.toFixed(2)} Tm (${encodeWinAnsiLiteral(ll.text)}) Tj `;
        }
      }
      const stream = `/Tx BMC q 0 0 ${rectW} ${rectH} re W n BT /HsF ${layout.fontSize} Tf ${colorOps} ${textCommands.trim()} ET Q EMC`;
      const apObjNum = nextObjNum++;
      newObjects.push(appearanceStreamObject(apObjNum, rectW, rectH, stream, '/Font<</HsF<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>>>'));
      vInsert = ` /V ${encodePdfTextString(rowValue)}`;
      insert = ` /AP <</N ${apObjNum} 0 R>>`;
    }

    let vTarget = raw.valueRef ?? row.srcRef;
    if (vTarget !== row.srcRef) {
      const declSrc = objCache.getObjectText(vTarget);
      const declStripped = declSrc ? stripTopLevelKey(declSrc, 'V') : null;
      const declClose = declStripped ? declStripped.lastIndexOf('>>') : -1;
      if (declClose === -1) {
        vTarget = row.srcRef;
      } else {
        replacements.set(vTarget, `${vTarget} 0 obj\n${declStripped.slice(0, declClose)}${vInsert}${declStripped.slice(declClose)}\nendobj\n\n`);
      }
    }
    if (vTarget === row.srcRef) insert = vInsert + insert;

    const closeIdx = srcText.lastIndexOf('>>');
    if (closeIdx === -1) continue;
    const newBody = `${srcText.slice(0, closeIdx)}${insert}${srcText.slice(closeIdx)}`;
    replacements.set(row.srcRef, `${row.srcRef} 0 obj\n${newBody}\nendobj\n\n`);
  }

  if (replacements.size === 0 && newObjects.length === 0) {
    return {
      replacements, newObjects, catalogInsertRef, nextObjNum,
    };
  }

  // Some source PDFs have widget annotations but no /AcroForm, and conforming readers enumerate fields from /AcroForm/Fields.
  const catalogText = catalogObjNum != null ? objCache.getObjectText(catalogObjNum) : null;
  const acroRefM = catalogText ? /\/AcroForm\s+(\d+)\s+\d+\s+R/.exec(catalogText) : null;
  const acroInline = catalogText ? /\/AcroForm\s*<</.test(catalogText) : false;
  if (acroRefM) {
    if (needAppearances) {
      const acroNum = Number(acroRefM[1]);
      let acroText = objCache.getObjectText(acroNum);
      if (acroText) {
        acroText = stripTopLevelKey(acroText, 'NeedAppearances');
        const closeIdx = acroText.lastIndexOf('>>');
        if (closeIdx !== -1) {
          replacements.set(acroNum, `${acroNum} 0 obj\n${acroText.slice(0, closeIdx)} /NeedAppearances true${acroText.slice(closeIdx)}\nendobj\n\n`);
        }
      }
    }
  } else if (acroInline) {
    if (needAppearances && typeof warningHandler === 'function') {
      warningHandler('A filled value needs viewer-drawn appearances, but the catalog embeds /AcroForm inline; some viewers may show the previous appearance.');
    }
  } else if (catalogText) {
    const rootRefs = [...new Set([...rawByObjNum.values()].map((w) => w.rootRef))];
    const acroObjNum = nextObjNum++;
    newObjects.push({
      objNum: acroObjNum,
      content: `${acroObjNum} 0 obj\n<</Fields [${rootRefs.map((r) => `${r} 0 R`).join(' ')}]${needAppearances ? ' /NeedAppearances true' : ''}>>\nendobj\n\n`,
    });
    catalogInsertRef = ` /AcroForm ${acroObjNum} 0 R`;
  }

  return {
    replacements, newObjects, catalogInsertRef, nextObjNum,
  };
}

/**
 * Rewrite a dictionary's reference array without the given object numbers.
 * Indirect arrays are resolved and inlined.
 * @param {string} objText - The object's text, with or without its `N 0 obj` wrapper.
 * @param {'Kids'|'Fields'|'CO'} key
 * @param {Set<number>} dropObjNums
 * @param {import('../../pdf/objectCache.js').ObjectCache} objCache
 * @returns {string}
 */
export function removeArrayRefs(objText, key, dropObjNums, objCache) {
  const m = new RegExp(`/${key}\\s*(\\[[^\\]]*\\]|\\d+\\s+\\d+\\s+R)`).exec(objText);
  if (!m) return objText;
  const arrText = m[1].startsWith('[') ? m[1] : (objCache.getObjectText(parseInt(m[1], 10)) || '');
  const kept = (arrText.match(/\d+\s+\d+\s+R/g) || []).filter((ref) => !dropObjNums.has(parseInt(ref, 10)));
  return `${objText.slice(0, m.index)}/${key} [${kept.join(' ')}]${objText.slice(m.index + m[0].length)}`;
}

/**
 * Read digital signature dictionaries, signed fields, and related form metadata from a PDF.
 * Matches signature dictionaries by /ByteRange or /Contents because /Type is optional (ISO 32000-2 Table 255).
 * Deduplicates signature dictionaries referenced from multiple places.
 * @param {import('../../pdf/objectCache.js').ObjectCache} objCache
 * @param {string} catText - The catalog object's text.
 * @param {Array<{objNum: number, objText: string}>} pages
 * @returns {{
 *   dicts: Array<{ key: string, objNum: ?number }>,
 *   signedFields: Array<{ fieldObjNum: number, parents: number[], widgetObjNums: number[] }>,
 *   sigFieldObjNums: Set<number>,
 *   acroForm: ?{ objNum: ?number, text: string, sigFlags: number },
 *   perms: ?{ objNum: ?number },
 * }}
 */
export function readDigitalSignatures(objCache, catText, pages) {
  /** @type {Map<string, { key: string, objNum: ?number }>} */
  const dicts = new Map();
  /** @type {Map<number, { fieldObjNum: number, parents: number[], widgetObjNums: number[] }>} */
  const signedFields = new Map();
  /** @type {Set<number>} */
  const sigFieldObjNums = new Set();
  /** @param {?string} arrText */
  const refsIn = (arrText) => (arrText ? arrText.match(/\d+\s+\d+\s+R/g) || [] : []).map((ref) => parseInt(ref, 10));
  /** @param {string} text */
  const isWidgetDict = (text) => /\/Widget\b/.test(scopeDictKeys(text).keyText('Subtype'));
  /**
   * Add the value of `key` to `dicts` if it resolves to a signature dictionary.
   * @param {string} pairText - Dictionary slice containing the `key` entry.
   * @param {string} key
   * @param {string} inlineKey - Fallback key when the signature dictionary is inline.
   */
  const registerSig = (pairText, key, inlineKey) => {
    const text = resolveDictValue(pairText, key, objCache);
    if (!text) return false;
    const sigKeys = scopeDictKeys(text);
    if (!sigKeys.has('ByteRange') && !sigKeys.has('Contents')) return false;
    const refM = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(pairText);
    const objNum = refM ? Number(refM[1]) : null;
    const registryKey = objNum != null ? `obj:${objNum}` : inlineKey;
    if (!dicts.has(registryKey)) dicts.set(registryKey, { key: registryKey, objNum });
    return true;
  };
  /** @type {Set<number>} */
  const visited = new Set();
  /**
   * Walk a field and its kids, registering each signed terminal signature field.
   * @param {number} objNum
   * @param {number[]} parents - Nearest first.
   * @param {{ ft: ?string, vPair: ?string }} inherited
   */
  const visitField = (objNum, parents, inherited) => {
    if (visited.has(objNum)) return;
    visited.add(objNum);
    const text = objCache.getObjectText(objNum);
    if (!text) return;
    const keys = scopeDictKeys(text);
    const ft = keys.has('FT') ? resolveNameValue(keys.keyText('FT'), 'FT', objCache) : inherited.ft;
    const vPair = keys.has('V') ? keys.keyText('V') : inherited.vPair;
    const kids = refsIn(resolveArrayValue(keys.keyText('Kids'), 'Kids', objCache));
    const terminal = kids.length === 0 || kids.every((k) => { const t = objCache.getObjectText(k) || ''; return isWidgetDict(t) && !scopeDictKeys(t).has('T'); });
    if (!terminal) {
      for (const k of kids) visitField(k, [objNum, ...parents], { ft, vPair });
      return;
    }
    if (ft !== 'Sig') return;
    sigFieldObjNums.add(objNum);
    if (!vPair || !registerSig(vPair, 'V', `field:${objNum}`)) return;
    signedFields.set(objNum, { fieldObjNum: objNum, parents, widgetObjNums: isWidgetDict(text) ? [objNum] : kids });
  };

  const catKeys = scopeDictKeys(catText);
  /** @type {?{ objNum: ?number, text: string, sigFlags: number }} */
  let acroForm = null;
  if (catKeys.has('AcroForm')) {
    const pair = catKeys.keyText('AcroForm');
    const text = resolveDictValue(pair, 'AcroForm', objCache);
    if (text) {
      const refM = /\/AcroForm\s+(\d+)\s+\d+\s+R/.exec(pair);
      acroForm = { objNum: refM ? Number(refM[1]) : null, text, sigFlags: resolveIntValue(text, 'SigFlags', objCache, 0) };
      for (const root of refsIn(resolveArrayValue(text, 'Fields', objCache))) visitField(root, [], { ft: null, vPair: null });
    }
  }
  /** @type {?{ objNum: ?number }} */
  let perms = null;
  if (catKeys.has('Perms')) {
    const pair = catKeys.keyText('Perms');
    const text = resolveDictValue(pair, 'Perms', objCache);
    if (text) {
      const refM = /\/Perms\s+(\d+)\s+\d+\s+R/.exec(pair);
      perms = { objNum: refM ? Number(refM[1]) : null };
      for (const e of parseDictEntries(extractDict(text, text.indexOf('<<')).slice(2, -2))) registerSig(`<</${e.name} ${e.valueText}>>`, e.name, `perms:${e.name}`);
    }
  }
  // Scan page widgets directly because merged PDFs can contain signature fields omitted from /AcroForm/Fields.
  for (const page of pages) {
    for (const annotNum of refsIn(resolveArrayValue(page.objText, 'Annots', objCache))) {
      const text = objCache.getObjectText(annotNum);
      if (!text || !isWidgetDict(text)) continue;
      let keys = scopeDictKeys(text);
      let ft = keys.has('FT') ? resolveNameValue(keys.keyText('FT'), 'FT', objCache) : null;
      let vPair = keys.has('V') ? keys.keyText('V') : null;
      let holder = keys.has('V') ? annotNum : null;
      /** @type {number[]} */
      const chain = [];
      const seen = new Set([annotNum]);
      for (let depth = 0; depth < 16; depth++) {
        const pm = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(keys.keyText('Parent'));
        if (!pm || seen.has(Number(pm[1]))) break;
        const parentNum = Number(pm[1]);
        seen.add(parentNum);
        const parentText = objCache.getObjectText(parentNum);
        if (!parentText) break;
        keys = scopeDictKeys(parentText);
        chain.push(parentNum);
        if (ft == null && keys.has('FT')) ft = resolveNameValue(keys.keyText('FT'), 'FT', objCache);
        if (vPair == null && keys.has('V')) { vPair = keys.keyText('V'); holder = parentNum; }
      }
      if (ft !== 'Sig' || vPair == null || holder == null) continue;
      const known = signedFields.get(holder);
      if (known) {
        if (!known.widgetObjNums.includes(annotNum)) known.widgetObjNums.push(annotNum);
        continue;
      }
      if (!registerSig(vPair, 'V', `field:${holder}`)) continue;
      sigFieldObjNums.add(holder);
      signedFields.set(holder, { fieldObjNum: holder, parents: chain.slice(chain.indexOf(holder) + 1), widgetObjNums: [annotNum] });
    }
  }
  return {
    dicts: [...dicts.values()], signedFields: [...signedFields.values()], sigFieldObjNums, acroForm, perms,
  };
}
