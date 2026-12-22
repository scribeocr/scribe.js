import {
  findRootObjNum, findInfoObjNum, findXrefOffset, parseXref, getPageObjects,
} from './parsePdfUtils.js';
import {
  extractDict, findTopLevelKeyIndex, parseDictEntries, dictValueEnd, decodePdfName, resolveIntValue, resolveStringValue, resolveDictValue,
  readLiteralToken, parsePdfLiteralString, parsePdfHexString, decodePdfString, toUtf16BeHex,
} from './pdfPrimitives.js';
import { ObjectCache } from './objectCache.js';
import { toRoman } from '../utils/miscUtils.js';

const BLOCK = new Set([
  'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Title', 'Caption', 'BlockQuote',
  'Note', 'Footnote', 'Quote', 'Code', 'TOCI', 'Index', 'LI', 'Figure', 'Formula',
]);

/** Inline tags roll up to the nearest block ancestor, so styled runs and list labels/bodies (Lbl, LBody) stay in their paragraph. */
const INLINE = new Set([
  'Span', 'Link', 'Em', 'Strong', 'Reference', 'Annot', 'Sub', 'Sup', 'Ruby', 'Warichu',
  'Lbl', 'LBody', 'BibEntry', 'Artifact',
]);

/** Producers whose tags are synthetic OCR output rather than authored structure: they tag scanned pages line by line, so their trees carry no paragraph boundaries and are excluded. */
export const OCR_PRODUCER_RE = /paper\s*capture|luradocument|abbyy|finereader|kofax|readiris|omnipage|tesseract|scansoft|\bcapture\b/i;

/**
 * One token of a PDF array or dict value.
 * @typedef {{type: 'ref'|'num'|'real'|'dict'|'arr'|'str'|'name'|'null'|'bool'|'other', text: string, num?: number, gen?: number, val?: number, name?: string}} PdfToken
 */

/** @typedef {{name: string, key: string, raw: string, tok: PdfToken}} DictEntry */

/**
 * Extract the balanced-delimiter run starting at `start`, including the outer delimiters.
 * Returns the remainder of `s` from `start` if the run is unterminated.
 * @param {string} s
 * @param {number} start - Index of the first character of `open`.
 * @param {string} open
 * @param {string} close
 */
function extractBalanced(s, start, open, close) {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    if (s.startsWith(open, i)) {
      depth++;
      i += open.length;
      continue;
    }
    if (s.startsWith(close, i)) {
      depth--;
      i += close.length;
      if (depth === 0) return s.slice(start, i);
      continue;
    }
    if (s[i] === '(') {
      i += readLiteralToken(s, i).length;
      continue;
    }
    if (s[i] === '<') {
      if (s[i + 1] === '<') {
        i += 2;
        continue;
      }
      const end = s.indexOf('>', i + 1);
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    if (s[i] === '>' && s[i + 1] === '>') {
      i += 2;
      continue;
    }
    i++;
  }
  return s.slice(start);
}

const WHITE_SPACE = new Set(['\u0000', '\t', '\n', '\f', '\r', ' ']);
/** PDF white-space and delimiter characters that end a name token. */
const NAME_END = new Set(['\u0000', '\t', '\n', '\f', '\r', ' ', '/', '[', ']', '<', '>', '(', ')', '{', '}', '%']);
const REFERENCE_AT = /(\d+)\s+(\d+)\s+R(?![0-9A-Za-z])/y;
const NUMBER_AT = /[+-]?(?:\d+\.?\d*|\.\d+)/y;

/**
 * Tokenize a PDF array body or dict value into ordered tokens.
 * @param {string} s
 * @returns {PdfToken[]}
 */
function parseTokens(s) {
  /** @type {PdfToken[]} */
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (WHITE_SPACE.has(c)) {
      i++;
      continue;
    }
    if (c === '%') {
      const end = s.indexOf('\n', i);
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    if (c === '<' && s[i + 1] === '<') {
      const text = extractBalanced(s, i, '<<', '>>');
      out.push({ type: 'dict', text });
      i += text.length;
      continue;
    }
    if (c === '[') {
      const text = extractBalanced(s, i, '[', ']');
      out.push({ type: 'arr', text });
      i += text.length;
      continue;
    }
    if (c === '(') {
      const text = readLiteralToken(s, i);
      out.push({ type: 'str', text });
      i += text.length;
      continue;
    }
    if (c === '<') {
      const close = s.indexOf('>', i);
      const end = close === -1 ? s.length : close + 1;
      out.push({ type: 'str', text: s.slice(i, end) });
      i = end;
      continue;
    }
    if (c === '/') {
      let j = i + 1;
      while (j < s.length && !NAME_END.has(s[j])) j++;
      out.push({ type: 'name', name: decodePdfName(s.slice(i + 1, j)), text: s.slice(i, j) });
      i = j;
      continue;
    }
    REFERENCE_AT.lastIndex = i;
    const ref = REFERENCE_AT.exec(s);
    if (ref) {
      out.push({ type: 'ref', num: Number(ref[1]), gen: Number(ref[2]), text: ref[0] });
      i += ref[0].length;
      continue;
    }
    NUMBER_AT.lastIndex = i;
    const num = NUMBER_AT.exec(s);
    if (num) {
      out.push({ type: num[0].includes('.') ? 'real' : 'num', val: Number(num[0]), text: num[0] });
      i += num[0].length;
      continue;
    }
    if (s.startsWith('null', i)) {
      out.push({ type: 'null', text: 'null' });
      i += 4;
      continue;
    }
    if (s.startsWith('true', i) || s.startsWith('false', i)) {
      const text = s.startsWith('true', i) ? 'true' : 'false';
      out.push({ type: 'bool', text });
      i += text.length;
      continue;
    }
    out.push({ type: 'other', text: c });
    i++;
  }
  return out;
}

/**
 * Walk a PDF number tree (`/Nums` leaves, `/Kids` internal nodes) into a Map from number to value token.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {number} rootRef
 */
function buildNumberTree(objCache, rootRef) {
  const out = new Map();
  const seen = new Set();
  function rec(objNum, depth) {
    if (depth > 50 || seen.has(objNum)) return; seen.add(objNum);
    const t = objCache.getObjectText(objNum); if (!t) return;
    const numsM = /\/Nums\s*\[/.exec(t);
    if (numsM) {
      const body = extractBalanced(t, numsM.index + numsM[0].length - 1, '[', ']').slice(1, -1);
      const toks = parseTokens(body);
      for (let k = 0; k + 1 < toks.length; k += 2) if (toks[k].type === 'num') out.set(toks[k].val, toks[k + 1]);
    }
    const kidsM = /\/Kids\s*\[/.exec(t);
    if (kidsM) {
      const body = extractBalanced(t, kidsM.index + kidsM[0].length - 1, '[', ']');
      const re = /(\d+)\s+\d+\s+R/g; let m;
      while ((m = re.exec(body))) rec(Number(m[1]), depth + 1);
    }
  }
  rec(rootRef, 0);
  return out;
}

/**
 * Read a document-information dictionary field as a best-effort latin1 string.
 * Handles both literal `(...)` and hex `<...>` (UTF-16BE) forms.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {Uint8Array} pdfBytes
 * @param {string} field - info-dict key without the leading slash (e.g. 'Producer', 'Creator').
 */
function readInfoField(objCache, pdfBytes, field) {
  try {
    const infoNum = findInfoObjNum(pdfBytes);
    if (!infoNum) return '';
    const info = objCache.getObjectText(infoNum) || '';
    return resolveStringValue(info, field, objCache) ?? '';
  } catch { /* best-effort */ }
  return '';
}

/**
 * Read the document `/Producer` string (best-effort, latin1).
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {Uint8Array} pdfBytes
 */
export function readDocProducer(objCache, pdfBytes) {
  return readInfoField(objCache, pdfBytes, 'Producer');
}

/**
 * Microsoft Word, both its native PDF export and the Acrobat PDFMaker-for-Word plugin, tags exactly one struct element per Word paragraph, so the element boundary is the paragraph boundary.
 * Matched against /Creator and /Producer (e.g. "Microsoft® Word 2016", "Acrobat PDFMaker 10.1 for Word").
 */
const WORD_AUTHORED_RE = /microsoft\W{0,3}word|pdfmaker\b[^()]*?\bfor\s+word/i;

/**
 * Best-effort: was this PDF authored by Microsoft Word (native export or the PDFMaker-for-Word plugin)?
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {Uint8Array} pdfBytes
 */
export function docAuthoredByWord(objCache, pdfBytes) {
  return WORD_AUTHORED_RE.test(readInfoField(objCache, pdfBytes, 'Creator'))
    || WORD_AUTHORED_RE.test(readInfoField(objCache, pdfBytes, 'Producer'));
}

/**
 * Build the per-page (pageIndex, MCID) to owning-block-element map for a tagged PDF.
 *
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {Uint8Array} pdfBytes
 * @param {Array<{objNum: number, objText: string}>} pageObjs - page objects (index = page index).
 * @returns {Map<string, {elemNum: number, tag: string}> | null} keyed by `${pageIndex}:${mcid}`, or null when the doc has no usable structure (no StructTreeRoot/ParentTree, or an OCR producer).
 */
export function buildStructElemMap(objCache, pdfBytes, pageObjs) {
  const root = findRootObjNum(pdfBytes);
  if (!root) return null;
  const catText = objCache.getObjectText(root);
  const strRef = /\/StructTreeRoot\s+(\d+)\s+\d+\s+R/.exec(catText || '');
  if (!strRef) return null;
  if (OCR_PRODUCER_RE.test(readDocProducer(objCache, pdfBytes))) return null;
  const rootDict = objCache.getObjectText(Number(strRef[1]));
  if (!rootDict) return null;

  // RoleMap: custom tag to standard tag.
  const roleMap = {};
  const rmText = resolveDictValue(rootDict, 'RoleMap', objCache) || '';
  if (rmText) { const re = /\/([A-Za-z0-9._]+)\s*\/([A-Za-z0-9._]+)/g; let m; while ((m = re.exec(rmText))) roleMap[m[1]] = m[2]; }
  const mapTag = (s) => { if (!s) return '?'; let cur = s; const seen = new Set(); while (roleMap[cur] && !seen.has(cur)) { seen.add(cur); cur = roleMap[cur]; } return cur; };

  const ptRef = /\/ParentTree\s+(\d+)\s+\d+\s+R/.exec(rootDict);
  if (!ptRef) return null;
  const parentTree = buildNumberTree(objCache, Number(ptRef[1]));
  if (!parentTree.size) return null;

  const tagOf = (objNum) => mapTag((/\/S\s*\/([A-Za-z0-9._]+)/.exec(objCache.getObjectText(objNum) || '') || [])[1] || '?');
  const parentOf = (objNum) => { const m = /\/P\s+(\d+)\s+\d+\s+R/.exec(objCache.getObjectText(objNum) || ''); return m ? Number(m[1]) : null; };

  const ownerCache = new Map();
  /**
   * Resolve an owning element up to its nearest BLOCK ancestor (through INLINE tags only).
   * @param {number} objNum
   */
  function blockOwner(objNum) {
    if (ownerCache.has(objNum)) return ownerCache.get(objNum);
    /** @type {?number} */ let cur = objNum;
    const seen = new Set(); let res = null;
    while (cur != null && !seen.has(cur)) {
      seen.add(cur);
      const tag = tagOf(cur);
      if (BLOCK.has(tag)) { res = { elemNum: cur, tag }; break; }
      if (!INLINE.has(tag)) { res = { elemNum: objNum, tag: tagOf(objNum) }; break; } // grouping container: keep immediate owner
      cur = parentOf(cur);
    }
    if (!res) res = { elemNum: objNum, tag: tagOf(objNum) };
    ownerCache.set(objNum, res);
    return res;
  }

  const map = new Map();
  pageObjs.forEach((pg, pageIdx) => {
    const sp = resolveIntValue(pg.objText || '', 'StructParents', objCache, -1);
    if (sp === -1) return;
    const valTok = parentTree.get(sp);
    if (!valTok) return;
    let arrText;
    if (valTok.type === 'ref') arrText = objCache.getObjectText(valTok.num) || '';
    else if (valTok.type === 'arr') arrText = valTok.text;
    else return;
    const inner = arrText.startsWith('[') ? arrText.slice(1, -1) : (/\[([\s\S]*)\]/.exec(arrText) || [, ''])[1];
    parseTokens(inner).forEach((tk, mcid) => {
      if (tk.type === 'ref' && tk.num != null) map.set(`${pageIdx}:${mcid}`, blockOwner(tk.num));
    });
  });
  return map.size ? map : null;
}

/**
 * Fill `structElemId` and `structElemTag` on each page's word signals from `elemMap`.
 * @param {Array<{pageObj: OcrPage, wordSignals?: Map<OcrWord, PdfWordSignal>}|null>} results
 * @param {Map<string, {elemNum: number, tag: string}>} elemMap
 */
export function resolveStructElems(results, elemMap) {
  for (const r of results) {
    if (!r || !r.wordSignals) continue;
    for (const sig of r.wordSignals.values()) {
      if (sig.mcid == null) continue;
      const o = elemMap.get(`${r.pageObj.n}:${sig.mcid}`);
      if (o) { sig.structElemId = o.elemNum; sig.structElemTag = o.tag; }
    }
  }
}

/**
 * Return the body of the first dict in `text` with its outer delimiters removed.
 * Returns `''` when `text` contains no `<<` or the extracted run is shorter than four characters.
 * @param {string} text
 */
function dictBody(text) {
  const start = text ? text.indexOf('<<') : -1;
  if (start === -1) return '';
  const dict = extractDict(text, start);
  return dict.length >= 4 ? dict.slice(2, -2) : '';
}

/**
 * Parse a dict body into top-level entries with classified value tokens.
 * Each entry sets `name` to the decoded key name for matching and `key` to the raw `/Name` token for serialization.
 * @param {string} body
 * @returns {DictEntry[]}
 */
function dictEntries(body) {
  return parseDictEntries(body).map((e) => {
    const raw = e.valueText;
    /** @type {PdfToken} */
    let tok;
    if (raw.startsWith('<<')) {
      tok = { type: 'dict', text: raw };
    } else if (raw.startsWith('[')) {
      tok = { type: 'arr', text: raw };
    } else if (raw.startsWith('(') || raw.startsWith('<')) {
      tok = { type: 'str', text: raw };
    } else if (raw.startsWith('/')) {
      tok = { type: 'name', name: decodePdfName(raw.slice(1)), text: raw };
    } else if (raw === 'null' || raw === 'true' || raw === 'false') {
      tok = { type: raw === 'null' ? 'null' : 'bool', text: raw };
    } else {
      const ref = /^(\d+)\s+(\d+)\s+R$/.exec(raw);
      if (ref) {
        tok = { type: 'ref', num: Number(ref[1]), gen: Number(ref[2]), text: raw };
      } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) {
        tok = { type: raw.includes('.') ? 'real' : 'num', val: Number(raw), text: raw };
      } else {
        tok = { type: 'other', text: raw };
      }
    }
    return { name: decodePdfName(e.name), key: `/${e.name}`, raw, tok };
  });
}

/**
 * Selected keys parsed from a structure element or content item dictionary.
 * `parent`, `page`, `obj`, and `stmOwn` hold a reference's object number, or null for any other value.
 * `type` holds the decoded `/Type` name.
 * `count` is the total number of dictionary entries in `body`.
 * @typedef {{count: number, kids: ?PdfToken, type: ?string, parent: ?number, page: ?number, id: ?PdfToken, ref: ?PdfToken,
 *   obj: ?number, stmOwn: ?number, actualText: boolean, body: string}} DictView
 */

/**
 * Extract the reconciliation keys from a PDF dictionary body.
 * @param {string} body
 * @returns {DictView}
 */
function dictView(body) {
  /** @type {DictView} */
  const view = {
    count: 0, kids: null, type: null, parent: null, page: null, id: null, ref: null, obj: null, stmOwn: null, actualText: false, body,
  };
  // Keep the first entry of any repeated key so decisions match `find` over `dictEntries` when an element is rewritten.
  let seen = 0;
  const len = body.length;
  let i = 0;
  while (i < len) {
    let c = body.charCodeAt(i);
    while (i < len && (c === 0x20 || (c >= 0x09 && c <= 0x0D) || (c > 0x7F && /\s/.test(body[i])))) c = body.charCodeAt(++i);
    if (i >= len) break;
    if (c !== 0x2F) {
      i++;
      continue;
    }
    const nameStart = ++i;
    let hash = false;
    for (; i < len; i++) {
      c = body.charCodeAt(i);
      if (c === 0x20 || (c >= 0x09 && c <= 0x0D) || c === 0x2F || c === 0x3C || c === 0x3E || c === 0x5B || c === 0x5D
        || c === 0x28 || c === 0x29 || c === 0x7B || c === 0x7D || c === 0x25 || (c > 0x7F && /\s/.test(body[i]))) break;
      if (c === 0x23) hash = true;
    }
    const nameEnd = i;
    c = body.charCodeAt(i);
    while (i < len && (c === 0x20 || (c >= 0x09 && c <= 0x0D) || (c > 0x7F && /\s/.test(body[i])))) c = body.charCodeAt(++i);
    if (i >= len) break;
    const start = i;
    i = dictValueEnd(body, start);
    view.count++;
    const name = hash ? decodePdfName(body.slice(nameStart, nameEnd)) : body.slice(nameStart, nameEnd);
    const bit = name === 'K' ? 1 : name === 'Type' ? 2 : name === 'P' ? 4 : name === 'Pg' ? 8 : name === 'ID' ? 16 : name === 'Ref' ? 32
      : name === 'Obj' ? 64 : name === 'StmOwn' ? 128 : name === 'ActualText' ? 256 : 0;
    if (bit === 0 || (seen & bit) !== 0) continue;
    seen |= bit;
    if (bit === 256) {
      view.actualText = true;
      continue;
    }
    if (bit === 2) {
      if (c === 0x2F) {
        const typeName = body.slice(start + 1, i);
        view.type = typeName.includes('#') ? decodePdfName(typeName) : typeName;
      }
      continue;
    }
    // `dictValueEnd` stops plain tokens at whitespace, so leading digits followed by whitespace before `i` guarantee an indirect reference.
    let num = 0;
    let j = start;
    for (; j < i && body.charCodeAt(j) >= 0x30 && body.charCodeAt(j) <= 0x39; j++) num = num * 10 + body.charCodeAt(j) - 0x30;
    if (j - start > 15) num = Number(body.slice(start, j));
    const cj = body.charCodeAt(j);
    const isRef = j > start && j < i && (cj === 0x20 || (cj >= 0x09 && cj <= 0x0D) || (cj > 0x7F && /\s/.test(body[j])));
    if (bit === 4) {
      view.parent = isRef ? num : null;
    } else if (bit === 8) {
      view.page = isRef ? num : null;
    } else if (bit === 64) {
      view.obj = isRef ? num : null;
    } else if (bit === 128) {
      view.stmOwn = isRef ? num : null;
    } else {
      const text = body.slice(start, i);
      /** @type {PdfToken} */
      let tok;
      if (isRef) {
        while (!(body.charCodeAt(j) >= 0x30 && body.charCodeAt(j) <= 0x39)) j++;
        const genStart = j;
        let gen = 0;
        for (; body.charCodeAt(j) >= 0x30 && body.charCodeAt(j) <= 0x39; j++) gen = gen * 10 + body.charCodeAt(j) - 0x30;
        if (j - genStart > 15) gen = Number(body.slice(genStart, j));
        tok = {
          type: 'ref', num, gen, text,
        };
      } else if (c === 0x3C) {
        tok = body.charCodeAt(start + 1) === 0x3C ? { type: 'dict', text } : { type: 'str', text };
      } else if (c === 0x5B) {
        tok = { type: 'arr', text };
      } else if (c === 0x28) {
        tok = { type: 'str', text };
      } else if (c === 0x2F) {
        tok = { type: 'name', name: text.includes('#') ? decodePdfName(text.slice(1)) : text.slice(1), text };
      } else if (text === 'null') {
        tok = { type: 'null', text };
      } else if (text === 'true' || text === 'false') {
        tok = { type: 'bool', text };
      } else {
        let k = c === 0x2B || c === 0x2D ? start + 1 : start;
        const intStart = k;
        while (k < i && body.charCodeAt(k) >= 0x30 && body.charCodeAt(k) <= 0x39) k++;
        let digits = k - intStart;
        let dot = false;
        if (k < i && body.charCodeAt(k) === 0x2E) {
          dot = true;
          const fracStart = ++k;
          while (k < i && body.charCodeAt(k) >= 0x30 && body.charCodeAt(k) <= 0x39) k++;
          digits += k - fracStart;
        }
        tok = k === i && digits > 0 ? { type: dot ? 'real' : 'num', val: Number(text), text } : { type: 'other', text };
      }
      if (bit === 1) view.kids = tok;
      else if (bit === 16) view.id = tok;
      else view.ref = tok;
    }
  }
  return view;
}

/**
 * Resolve a reference, dict, or array token to its raw PDF text.
 * Returns `''` when `tok` is missing, unresolved, or another token type.
 * @param {PdfToken|undefined} tok
 * @param {import('./objectCache.js').ObjectCache} objCache
 */
function tokenText(tok, objCache) {
  if (!tok) return '';
  if (tok.type === 'ref') return objCache.getObjectText(tok.num ?? -1) || '';
  if (tok.type === 'dict' || tok.type === 'arr') return tok.text;
  return '';
}

/**
 * Serialize a token back to PDF source text.
 * Indirect references are formatted from `num` and `gen`, while other tokens return their original `text`.
 * @param {PdfToken} tok
 */
function tokenSource(tok) {
  return tok.type === 'ref' ? `${tok.num} ${tok.gen ?? 0} R` : tok.text;
}

/**
 * Return the raw `[...]` text of an inline or indirect PDF array token.
 * Returns `null` when `tok` does not resolve to an array.
 * @param {PdfToken|undefined} tok
 * @param {import('./objectCache.js').ObjectCache} objCache
 */
function arrayTextOfValue(tok, objCache) {
  if (!tok) return null;
  if (tok.type === 'arr') return tok.text;
  if (tok.type === 'ref') {
    const text = (objCache.getObjectText(tok.num ?? -1) || '').trim();
    if (text.startsWith('[')) return extractBalanced(text, 0, '[', ']');
  }
  return null;
}

/**
 * The bytes of a string token's text, literal or hex.
 * @param {string} text
 */
function stringBytes(text) {
  const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0) & 255);
  return text[0] === '(' ? parsePdfLiteralString(bytes, 0).value : parsePdfHexString(bytes, 0).value;
}

/**
 * @param {Uint8Array} bytes
 */
function bytesToHex(bytes) {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * Walk a PDF number or name tree and return its entries in tree order.
 * The returned `nodeObjNums` set includes indirect leaf and Kids array objects.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {PdfToken} rootTok
 * @param {string} leafKey - Leaf array key (`Nums` or `Names`).
 * @returns {{pairs: Array<{keyTok: PdfToken, valueTok: PdfToken}>, nodeObjNums: Set<number>}}
 */
function readTree(objCache, rootTok, leafKey) {
  /** @type {Array<{keyTok: PdfToken, valueTok: PdfToken}>} */
  const pairs = [];
  /** @type {Set<number>} */
  const nodeObjNums = new Set();
  /**
   * @param {PdfToken} tok
   * @param {number} depth
   */
  const walk = (tok, depth) => {
    if (depth > 60) return;
    if (tok.type === 'ref') {
      const num = tok.num ?? -1;
      if (nodeObjNums.has(num)) return;
      nodeObjNums.add(num);
    }
    const entries = dictEntries(dictBody(tokenText(tok, objCache)));
    if (entries.length === 0) return;
    const leafTok = entries.find((e) => e.name === leafKey)?.tok;
    if (leafTok && leafTok.type === 'ref') nodeObjNums.add(leafTok.num ?? -1);
    const leafText = arrayTextOfValue(leafTok, objCache);
    if (leafText != null) {
      const items = parseTokens(leafText.slice(1, -1));
      for (let k = 0; k + 1 < items.length; k += 2) {
        let keyTok = items[k];
        if (keyTok.type === 'ref') keyTok = parseTokens((objCache.getObjectText(keyTok.num ?? -1) || '').trim())[0] || { type: 'other', text: '' };
        pairs.push({ keyTok, valueTok: items[k + 1] });
      }
    }
    const kidsTok = entries.find((e) => e.name === 'Kids')?.tok;
    if (kidsTok && kidsTok.type === 'ref') nodeObjNums.add(kidsTok.num ?? -1);
    const kidsText = arrayTextOfValue(kidsTok, objCache);
    if (kidsText != null) {
      for (const kid of parseTokens(kidsText.slice(1, -1))) {
        if (kid.type === 'ref' || kid.type === 'dict') walk(kid, depth + 1);
      }
    }
  };
  walk(rootTok, 0);
  return { pairs, nodeObjNums };
}

/**
 * One `/PageLabels` numbering range covering pages from `index` up to the next range.
 * `style` is the `/S` numbering style (`D`, `R`, `r`, `A`, or `a`), or null for labels with no numeric portion.
 * @typedef {{index: number, style: ?string, prefix: string, start: number}} PageLabelRange
 */

/**
 * One page's label before formatting.
 * @typedef {{style: ?string, prefix: string, number: number}} PageLabel
 */

/**
 * Read a catalog's `/PageLabels` tree into its ranges, sorted by first page index.
 * Returns null when the catalog has no tree or the tree yields no range.
 * @param {ObjectCache} objCache
 * @param {string} catalogBody - The catalog dict's text without its outer `<<` and `>>`.
 * @returns {?PageLabelRange[]}
 */
export function readPageLabelRanges(objCache, catalogBody) {
  const entry = dictEntries(catalogBody).find((e) => e.name === 'PageLabels');
  if (!entry || (entry.tok.type !== 'ref' && entry.tok.type !== 'dict')) return null;
  /** @param {PdfToken} tok */
  const resolve = (tok) => (tok.type === 'ref' ? parseTokens((objCache.getObjectText(tok.num ?? -1) || '').trim())[0] : tok);
  /** @type {Map<number, PageLabelRange>} */
  const byIndex = new Map();
  for (const { keyTok, valueTok } of readTree(objCache, entry.tok, 'Nums').pairs) {
    if (keyTok.type !== 'num' || keyTok.val === undefined || keyTok.val < 0) continue;
    const dictTok = resolve(valueTok);
    if (!dictTok || dictTok.type !== 'dict') continue;
    /** @type {PageLabelRange} */
    const range = {
      index: keyTok.val, style: null, prefix: '', start: 1,
    };
    for (const e of dictEntries(dictTok.text.slice(2, -2))) {
      const tok = resolve(e.tok);
      if (!tok) continue;
      if (e.name === 'S' && tok.type === 'name') range.style = tok.text.slice(1);
      else if (e.name === 'P' && tok.type === 'str') range.prefix = decodePdfString(tok.text);
      else if (e.name === 'St' && tok.type === 'num' && tok.val !== undefined && tok.val >= 1) range.start = tok.val;
    }
    byIndex.set(range.index, range);
  }
  const ranges = [...byIndex.values()].sort((a, b) => a.index - b.index);
  return ranges.length > 0 ? ranges : null;
}

/**
 * Resolve the page label for a 0-based page index from sorted label ranges.
 * Falls back to 1-based decimal numbering when `pageIndex` precedes the first range.
 * @param {PageLabelRange[]} ranges - Sorted by `index`.
 * @param {number} pageIndex
 * @returns {PageLabel}
 */
export function pageLabelAt(ranges, pageIndex) {
  let lo = 0;
  let hi = ranges.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ranges[mid].index <= pageIndex) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found === -1) return { style: 'D', prefix: '', number: pageIndex + 1 };
  const range = ranges[found];
  return { style: range.style, prefix: range.prefix, number: range.start + (pageIndex - range.index) };
}

/**
 * Serialize per-page labels as a minimal inline `/PageLabels` number tree dictionary.
 * @param {PageLabel[]} labels - One per output page, in page order.
 * @returns {string}
 */
export function pageLabelsTree(labels) {
  /** @type {string[]} */
  const entries = [];
  /** @type {?PageLabel} */
  let open = null;
  for (let k = 0; k < labels.length; k++) {
    const label = labels[k];
    if (open && open.style === label.style && open.prefix === label.prefix && (label.style === null || label.number === labels[k - 1].number + 1)) continue;
    open = label;
    const parts = [];
    if (label.style !== null) parts.push(`/S /${label.style}`);
    if (label.prefix) parts.push(`/P <${toUtf16BeHex(label.prefix)}>`);
    if (label.style !== null && label.number !== 1) parts.push(`/St ${label.number}`);
    entries.push(`${k} <<${parts.join(' ')}>>`);
  }
  return `<</Nums [${entries.join(' ')}]>>`;
}

/**
 * Read and format the page label for each page of a PDF in page order.
 * Returns null when the catalog has no usable `/PageLabels` tree.
 * @param {Uint8Array|ArrayBuffer} pdfBytes
 * @returns {?string[]}
 */
export function readPageLabels(pdfBytes) {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  const objCache = new ObjectCache(bytes, parseXref(bytes, findXrefOffset(bytes)));
  const rootNum = findRootObjNum(bytes);
  const catText = rootNum != null ? objCache.getObjectText(rootNum) : null;
  const catStart = catText ? catText.indexOf('<<') : -1;
  if (!catText || catStart === -1) return null;
  const ranges = readPageLabelRanges(objCache, extractDict(catText, catStart).slice(2, -2));
  if (!ranges) return null;
  const labels = [];
  const pageCount = getPageObjects(objCache).length;
  for (let i = 0; i < pageCount; i++) {
    const { style, prefix, number } = pageLabelAt(ranges, i);
    let numeric = '';
    if (style === 'D') numeric = String(number);
    else if (style === 'R' || style === 'r') numeric = style === 'R' ? toRoman(number) : toRoman(number).toLowerCase();
    else if (style === 'A' || style === 'a') {
      const letter = String.fromCharCode(65 + ((number - 1) % 26)).repeat(Math.floor((number - 1) / 26) + 1);
      numeric = style === 'A' ? letter : letter.toLowerCase();
    }
    labels.push(prefix + numeric);
  }
  return labels;
}

/**
 * Reconciliation result and working state for one structure element.
 * `text` holds the rewritten dict, or null when the source object is copied unchanged.
 * `rider` marks a contentless element that stays only under a kept parent.
 * `trimmed` flags that direct or descendant content was dropped, so `/ActualText` is omitted.
 * @typedef {{keep: boolean, rider: boolean, text: ?string, idHex: ?string, view: ?DictView, kids: ?KidResult[],
 *   singleKid: boolean, dropPage: boolean, trimmed: boolean, listingParent: ?number, kidsChanged: boolean}} ElementRecord
 */

/**
 * Reconciliation result for one child entry in a structure element's `/K` list.
 * `nothing` marks a non-content entry such as null or a missing object.
 * `parts` holds items unpacked from a nested or indirect array to splice directly into the parent.
 * @typedef {{keep: boolean, text: string, rider?: boolean, nothing?: boolean, parts?: KidResult[], inline?: boolean, isElem?: boolean, num?: number, rec?: ElementRecord}} KidResult
 */

/**
 * Action for a rebuilt PDF export to take on the source structure tree.
 * For `drop`, omit both `/StructTreeRoot` and `/MarkInfo`.
 * For `rewrite`, write `objects` and skip copying objects in `excludeObjNums`.
 * @typedef {{action: 'none'} | {action: 'unchanged'} | {action: 'drop', reason: string} |
 *   {action: 'rewrite', rootObjNum: number, objects: Array<{objNum: number, content: string}>, excludeObjNums: Set<number>}} StructTreeReconciliation
 */

/**
 * Prune a PDF's structure tree, parent tree, and ID tree to match the pages and annotations kept in a rebuilt export.
 * @param {import('./objectCache.js').ObjectCache} objCache
 * @param {string} catalogBody - Source catalog dict body without outer delimiters.
 * @param {{keptPageObjNums: Set<number>, allPageObjNums: Set<number>, outputAnnotsByPage: Map<number, Set<number>>,
 *   resourcesByPage: Map<number, string>, allocObjNum: () => number, sanitizeDictText: ?((dictText: string) => string)}} output
 *   Kept and total source page sets, per-page annotations and `/Resources` text, an object-number allocator, and an optional dict sanitizer.
 * @returns {StructTreeReconciliation}
 */
export function reconcileStructTree(objCache, catalogBody, output) {
  const {
    keptPageObjNums, allPageObjNums, outputAnnotsByPage, resourcesByPage, allocObjNum, sanitizeDictText,
  } = output;
  const rootTok = dictEntries(catalogBody).find((e) => e.name === 'StructTreeRoot')?.tok;
  if (!rootTok) return { action: 'none' };
  if (rootTok.type === 'ref' && !objCache.getObjectText(rootTok.num ?? -1)) return { action: 'drop', reason: 'rootMissing' };
  if (rootTok.type !== 'ref' && rootTok.type !== 'dict') return { action: 'drop', reason: 'rootNotDict' };
  const rootEntries = dictEntries(dictBody(tokenText(rootTok, objCache)));
  if (rootEntries.length === 0) return { action: 'drop', reason: 'rootNotDict' };
  const rootObjNum = rootTok.type === 'ref' ? rootTok.num ?? null : null;

  const parentTreeTok = rootEntries.find((e) => e.name === 'ParentTree')?.tok;
  /** @type {Map<number, PdfToken>} */
  const parentTree = new Map();
  /** @type {Set<number>} */
  const parentTreeNodes = new Set();
  if (parentTreeTok && (parentTreeTok.type === 'ref' || parentTreeTok.type === 'dict')) {
    const tree = readTree(objCache, parentTreeTok, 'Nums');
    for (const { keyTok, valueTok } of tree.pairs) {
      if (keyTok.type === 'num' && keyTok.val != null) parentTree.set(keyTok.val, valueTok);
    }
    for (const n of tree.nodeObjNums) parentTreeNodes.add(n);
  }
  const idTreeTok = rootEntries.find((e) => e.name === 'IDTree')?.tok;
  /** @type {Array<{key: Uint8Array, tok: PdfToken}>} */
  const idTree = [];
  /** @type {Set<number>} */
  const idTreeNodes = new Set();
  if (idTreeTok && (idTreeTok.type === 'ref' || idTreeTok.type === 'dict')) {
    const tree = readTree(objCache, idTreeTok, 'Names');
    for (const { keyTok, valueTok } of tree.pairs) {
      if (keyTok.type === 'str') idTree.push({ key: stringBytes(keyTok.text), tok: valueTok });
    }
    for (const n of tree.nodeObjNums) idTreeNodes.add(n);
  }

  /** @type {Set<number>} */
  const keptAnnots = new Set();
  for (const annots of outputAnnotsByPage.values()) {
    for (const n of annots) keptAnnots.add(n);
  }
  /** @type {Set<number>} */
  const xobjectArrayKeys = new Set();
  /** @type {Set<number>} */
  const xobjectSingleKeys = new Set();
  /** @type {Set<number>} */
  const seenStreams = new Set();
  /** @param {string} valueText */
  const refNum = (valueText) => {
    const m = /^(\d+)\s+\d+\s+R(?![0-9A-Za-z])/.exec(valueText.trim());
    return m ? Number(m[1]) : null;
  };
  /**
   * The text of a dict body's top-level value, followed through a reference.
   * @param {string} body
   * @param {string} key
   */
  const valueText = (body, key) => {
    const i = findTopLevelKeyIndex(body, key);
    if (i === -1) return '';
    const v = body.slice(i + key.length).trimStart();
    const n = refNum(v);
    return n != null ? objCache.getObjectText(n) || '' : v;
  };
  /**
   * @param {?number} num
   * @param {number} depth
   */
  const visitStream = (num, depth) => {
    if (num == null || seenStreams.has(num) || depth > 16) return;
    seenStreams.add(num);
    const body = dictBody(objCache.getObjectText(num) || '');
    if (!body) return;
    const arrayKey = resolveIntValue(body, 'StructParents', objCache, -1);
    if (arrayKey >= 0) xobjectArrayKeys.add(arrayKey);
    const singleKey = resolveIntValue(body, 'StructParent', objCache, -1);
    if (singleKey >= 0) xobjectSingleKeys.add(singleKey);
    visitResources(valueText(body, '/Resources'), depth);
  };
  /**
   * @param {string} resourcesText
   * @param {number} depth
   */
  const visitResources = (resourcesText, depth) => {
    const xobjects = dictBody(valueText(dictBody(resourcesText), '/XObject'));
    if (!xobjects) return;
    for (const e of parseDictEntries(xobjects)) visitStream(refNum(e.valueText), depth + 1);
  };
  for (const resourcesText of resourcesByPage.values()) visitResources(resourcesText, 0);
  for (const annotObjNum of keptAnnots) {
    const appearances = dictBody(valueText(dictBody(objCache.getObjectText(annotObjNum) || ''), '/AP'));
    if (!appearances) continue;
    for (const e of parseDictEntries(appearances)) {
      const n = refNum(e.valueText);
      if (n != null) {
        visitStream(n, 1);
        continue;
      }
      const states = dictBody(e.valueText);
      if (states) {
        for (const s of parseDictEntries(states)) visitStream(refNum(s.valueText), 1);
      }
    }
  }
  /** @type {Set<number>} */
  const keptPageKeys = new Set();
  /** @type {Set<number>} */
  const keptAnnotKeys = new Set();
  /** @type {Set<number>} */
  const anchors = new Set();
  let slotScratch = new Int32Array(0);
  /**
   * Parse a parent-tree value array into slots.
   * Arrays of `null` entries and generation-0 references may return an `Int32Array` packed as `[slotCount, index, objNum, ...]`.
   * Otherwise returns `PdfToken[]` for an array, or null when `tok` is not an array.
   * @param {PdfToken|undefined} tok
   * @returns {?(Int32Array|PdfToken[])}
   */
  const arraySlots = (tok) => {
    let text;
    if (tok && tok.type === 'arr') {
      text = tok.text;
    } else if (tok && tok.type === 'ref') {
      text = (objCache.getObjectText(tok.num ?? -1) || '').trim();
      if (!text.startsWith('[')) return null;
    } else {
      return null;
    }
    if (slotScratch.length < (text.length >> 1) + 2) slotScratch = new Int32Array((text.length >> 1) + 2);
    let n = 0;
    let r = 1;
    let i = 1;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0) {
        i++;
        continue;
      }
      if (c === 93) {
        if (i === text.length - 1) {
          slotScratch[0] = n;
          return slotScratch.slice(0, r);
        }
        break;
      }
      if (c === 110 && text.startsWith('null', i)) {
        n++;
        i += 4;
        continue;
      }
      // A reference as REFERENCE_AT matches it: at most nine digits, white space both it and PDF accept, zeros, white space, R, then no letter or digit.
      let num = 0;
      let j = i;
      while (j < text.length && j - i < 10) {
        const d = text.charCodeAt(j);
        if (d < 48 || d > 57) break;
        num = num * 10 + d - 48;
        j++;
      }
      let k = j;
      while (k < text.length) {
        const d = text.charCodeAt(k);
        if (d !== 32 && d !== 10 && d !== 13 && d !== 9 && d !== 12) break;
        k++;
      }
      let g = k;
      while (text.charCodeAt(g) === 48) g++;
      let m = g;
      while (m < text.length) {
        const d = text.charCodeAt(m);
        if (d !== 32 && d !== 10 && d !== 13 && d !== 9 && d !== 12) break;
        m++;
      }
      const after = text.charCodeAt(m + 1);
      if (j === i || j - i > 9 || k === j || g === k || m === g || text.charCodeAt(m) !== 82
        || (after >= 48 && after <= 57) || (after >= 65 && after <= 90) || (after >= 97 && after <= 122)) break;
      slotScratch[r++] = n++;
      slotScratch[r++] = num;
      i = m + 1;
    }
    return parseTokens((tok.type === 'arr' ? text : extractBalanced(text, 0, '[', ']')).slice(1, -1));
  };
  /** @param {PdfToken|undefined} tok */
  const anchorArray = (tok) => {
    const slots = arraySlots(tok);
    if (slots == null) return false;
    if (slots instanceof Int32Array) {
      for (let i = 2; i < slots.length; i += 2) anchors.add(slots[i]);
    } else {
      for (const item of slots) {
        if (item.type === 'ref' && item.num != null) anchors.add(item.num);
      }
    }
    return true;
  };
  for (const pageObjNum of keptPageObjNums) {
    const key = resolveIntValue(dictBody(objCache.getObjectText(pageObjNum) || ''), 'StructParents', objCache, -1);
    // A page's /ParentTree entry must be an array, so skip non-array entries such as an annotation ref at that key.
    if (key >= 0 && anchorArray(parentTree.get(key))) keptPageKeys.add(key);
  }
  for (const annotObjNum of keptAnnots) {
    const key = resolveIntValue(dictBody(objCache.getObjectText(annotObjNum) || ''), 'StructParent', objCache, -1);
    const entry = key >= 0 ? parentTree.get(key) : undefined;
    if (!entry) continue;
    keptAnnotKeys.add(key);
    if (entry.type === 'ref' && entry.num != null) anchors.add(entry.num);
  }
  for (const key of xobjectArrayKeys) anchorArray(parentTree.get(key));
  for (const key of xobjectSingleKeys) {
    const entry = parentTree.get(key);
    if (entry && entry.type === 'ref' && entry.num != null) anchors.add(entry.num);
  }

  /** @type {Set<number>} */
  const visited = new Set();
  let largest = rootObjNum ?? 0;
  for (const n of anchors) {
    if (n > largest) largest = n;
  }
  let visitedMarks = new Uint8Array(Math.min(largest + 1, 0x400000));
  let visitedMarked = 0;
  /** @type {Map<number, ElementRecord>} */
  const kept = new Map();
  /** @type {Set<number>} */
  const excludeObjNums = new Set();
  /** @type {ElementRecord[]} */
  const deferred = [];
  let contentKidDropped = false;
  let pageDropped = false;
  /**
   * Flatten nested kid-result arrays.
   * @param {KidResult[]} kids
   * @returns {KidResult[]}
   */
  const flatKids = (kids) => {
    let nested = false;
    for (const k of kids) {
      if (k.parts) nested = true;
    }
    return nested ? kids.flatMap((k) => (k.parts ? flatKids(k.parts) : [k])) : kids;
  };
  /**
   * Serialize a kept structure element dictionary.
   * @param {ElementRecord} rec
   * @param {DictEntry[]} entries
   * @param {KidResult[]} kids
   * @param {?string} parentText - The listing parent's reference, written as /P.
   * @param {?string[]} refTexts - The /Ref items that stay, when the element has a /Ref entry.
   */
  const renderElement = (rec, entries, kids, parentText, refTexts) => {
    /** @type {string[]} */
    const parts = [];
    let parentWritten = false;
    for (const e of entries) {
      if (e.name === 'P' && parentText != null) {
        parts.push(`/P ${parentText}`);
        parentWritten = true;
        continue;
      }
      if (e.name === 'K') {
        /** @type {string[]} */
        const texts = [];
        let flattened = false;
        /** @param {KidResult[]} ks */
        const collect = (ks) => {
          for (const k of ks) {
            if (k.parts) {
              flattened = true;
              collect(k.parts);
              continue;
            }
            if (!k.keep) continue;
            texts.push(k.inline && k.rec && k.rec.text != null ? k.rec.text : k.text);
          }
        };
        collect(kids);
        if (texts.length > 0) parts.push(rec.singleKid && texts.length === 1 && !flattened ? `/K ${texts[0]}` : `/K [${texts.join(' ')}]`);
        continue;
      }
      if (e.name === 'Pg' && rec.dropPage) continue;
      if (e.name === 'ActualText' && rec.trimmed) continue;
      if (e.name === 'Ref' && refTexts) {
        if (refTexts.length > 0) parts.push(`/Ref [${refTexts.join(' ')}]`);
        continue;
      }
      parts.push(e.raw ? `${e.key} ${e.raw}` : e.key);
    }
    if (parentText != null && !parentWritten) parts.push(`/P ${parentText}`);
    return `<<${parts.join(' ')}>>`;
  };
  /**
   * Decide whether a marked-content or object reference stays.
   * @param {DictView} view
   * @param {?number} inheritedPage
   * @param {boolean} parentAnchored
   * @param {string} kind - 'MCR' or 'OBJR'.
   * @param {string} text - The kid's source text, which the result carries.
   * @returns {KidResult}
   */
  const leafKeep = (view, inheritedPage, parentAnchored, kind, text) => {
    const page = view.page != null ? view.page : inheritedPage;
    const owner = kind === 'OBJR' ? view.obj : view.stmOwn;
    if (kind === 'OBJR' && owner == null) return { keep: false, nothing: true, text };
    if (owner != null) {
      const ownerText = objCache.getObjectText(owner);
      if (!ownerText) return { keep: false, nothing: true, text };
      const body = dictBody(ownerText);
      const isAnnot = /\/Type\s*\/Annot\b/.test(body)
        || (/\/Subtype\s*\/[A-Za-z0-9]+/.test(body) && /\/Rect\b/.test(body) && !/\/Subtype\s*\/(Form|Image)\b/.test(body));
      if (isAnnot) return { keep: keptAnnots.has(owner), text };
    }
    return { keep: page != null ? keptPageObjNums.has(page) : parentAnchored, text };
  };
  /**
   * Decide one kid of an element.
   * @param {PdfToken} tok
   * @param {?number} inheritedPage
   * @param {boolean} parentAnchored
   * @param {number} depth
   * @param {?number} listingParent - The indirect element whose kid list this is.
   * @returns {KidResult}
   */
  const processKid = (tok, inheritedPage, parentAnchored, depth, listingParent) => {
    const text = tokenSource(tok);
    if (tok.type === 'num') {
      const keep = inheritedPage != null ? keptPageObjNums.has(inheritedPage) : parentAnchored;
      if (!keep) contentKidDropped = true;
      return { keep, text };
    }
    if (tok.type === 'arr') {
      const parts = parseTokens(tok.text.slice(1, -1)).map((item) => processKid(item, inheritedPage, parentAnchored, depth, listingParent));
      return { keep: parts.some((r) => r.keep), text: '', parts };
    }
    if (tok.type === 'dict') {
      const view = dictView(tok.text.slice(2, -2));
      if (view.type === 'MCR' || view.type === 'OBJR') {
        const r = leafKeep(view, inheritedPage, parentAnchored, view.type, text);
        if (!r.keep && !r.nothing) contentKidDropped = true;
        return r;
      }
      if (view.type && view.type !== 'StructElem') return { keep: false, nothing: true, text };
      const rec = processElementEntries(null, view, inheritedPage, depth + 1, listingParent);
      return { keep: rec.keep, rider: rec.rider, rec, text, inline: true };
    }
    if (tok.type === 'ref' && tok.num != null) {
      const objText = objCache.getObjectText(tok.num);
      if (!objText) {
        excludeObjNums.add(tok.num);
        return { keep: false, nothing: true, text };
      }
      const trimmed = objText.trim();
      if (trimmed.startsWith('[')) {
        if (excludeObjNums.has(tok.num) || depth > 400) return { keep: false, nothing: true, text };
        excludeObjNums.add(tok.num);
        const parts = parseTokens(extractBalanced(trimmed, 0, '[', ']').slice(1, -1)).map((item) => processKid(item, inheritedPage, parentAnchored, depth + 1, listingParent));
        return { keep: parts.some((r) => r.keep), text: '', parts };
      }
      const view = dictView(dictBody(objText));
      if (view.count === 0) {
        excludeObjNums.add(tok.num);
        return { keep: false, nothing: true, text };
      }
      if (view.type === 'MCR' || view.type === 'OBJR') {
        const r = leafKeep(view, inheritedPage, parentAnchored, view.type, text);
        if (!r.keep) {
          excludeObjNums.add(tok.num);
          if (!r.nothing) contentKidDropped = true;
        }
        return r;
      }
      if (view.type && view.type !== 'StructElem') {
        excludeObjNums.add(tok.num);
        return { keep: false, nothing: true, text };
      }
      return processElement(tok.num, view, inheritedPage, depth + 1, listingParent, text);
    }
    return { keep: false, nothing: true, text };
  };
  /**
   * Evaluate an indirect or inline structure element from its dictionary entries and return its pruning record.
   * @param {?number} objNum - Object number for an indirect element, or null for an inline element.
   * @param {DictView} view
   * @param {?number} inheritedPage
   * @param {number} depth
   * @param {?number} listingParent
   * @returns {ElementRecord}
   */
  const processElementEntries = (objNum, view, inheritedPage, depth, listingParent) => {
    const effectivePage = view.page != null ? view.page : inheritedPage;
    const anchored = objNum != null && anchors.has(objNum);
    /** @type {KidResult[]} */
    let kids = [];
    let singleKid = false;
    if (view.kids && depth < 400) {
      const items = view.kids.type === 'arr' ? parseTokens(view.kids.text.slice(1, -1)) : [view.kids];
      singleKid = view.kids.type !== 'arr';
      kids = items.map((item) => processKid(item, effectivePage, anchored, depth, objNum != null ? objNum : listingParent));
    }
    const leaves = flatKids(kids);
    let survivors = 0;
    let dropped = 0;
    for (const k of leaves) {
      if (k.keep) survivors++;
      else if (!k.nothing && !k.rider) dropped++;
    }
    const dropPage = view.page != null && allPageObjNums.has(view.page) && !keptPageObjNums.has(view.page);
    const trimmed = dropped > 0 || leaves.some((k) => k.keep && k.rec != null && k.rec.trimmed);
    /** @type {ElementRecord} */
    const rec = {
      keep: false, rider: false, text: null, idHex: null, view: null, kids: null, singleKid, dropPage, trimmed, listingParent, kidsChanged: false,
    };
    if (survivors === 0) {
      if (dropped === 0 && !dropPage) {
        rec.rider = true;
        rec.view = view;
        rec.kids = kids;
      }
      return rec;
    }
    rec.keep = true;
    for (const k of leaves) {
      if (k.rider) promoteRider(k);
    }
    settle(rec, view, kids);
    return rec;
  };
  /**
   * Finalize a kept structure element by rendering its updated dictionary or deferring rendering when it contains /Ref.
   * @param {ElementRecord} rec
   * @param {DictView} view
   * @param {KidResult[]} kids
   */
  const settle = (rec, view, kids) => {
    const leaves = flatKids(kids);
    rec.kidsChanged = leaves !== kids || leaves.some((k) => !k.keep || (k.inline && k.rec != null && k.rec.text != null));
    let idTok = view.id;
    if (idTok && idTok.type === 'ref') idTok = parseTokens((objCache.getObjectText(idTok.num ?? -1) || '').trim())[0];
    rec.idHex = idTok && idTok.type === 'str' ? bytesToHex(stringBytes(idTok.text)) : null;
    if (rec.dropPage) pageDropped = true;
    if (view.ref) {
      rec.view = view;
      rec.kids = kids;
      deferred.push(rec);
      return;
    }
    // Rewrite a stray /P to the listing parent to avoid dangling refs to dropped elements and stop the object copier from pulling unvisited structure into the output.
    const parentText = rec.listingParent != null ? `${rec.listingParent} 0 R` : null;
    const parentFix = parentText != null && view.parent !== rec.listingParent;
    const textCut = rec.trimmed && view.actualText;
    if (rec.kidsChanged || rec.dropPage || parentFix || textCut) rec.text = renderElement(rec, dictEntries(view.body), kids, parentText, null);
    rec.view = null;
    rec.kids = null;
  };
  /**
   * Promote a rider kid and its descendant riders to kept elements and settle them.
   * @param {KidResult} kid
   */
  const promoteRider = (kid) => {
    if (kid.keep) return;
    kid.keep = true;
    kid.rider = false;
    const rec = kid.rec;
    if (!rec || !rec.view || !rec.kids) return;
    rec.keep = true;
    rec.rider = false;
    for (const k of flatKids(rec.kids)) {
      if (k.rider) promoteRider(k);
    }
    if (kid.isElem && kid.num != null && !kept.has(kid.num)) {
      kept.set(kid.num, rec);
      excludeObjNums.delete(kid.num);
    }
    settle(rec, rec.view, rec.kids);
  };
  /**
   * Evaluate an indirect structure element once and return the kid result of a reference to it.
   * @param {number} objNum
   * @param {DictView} view
   * @param {?number} inheritedPage
   * @param {number} depth
   * @param {?number} listingParent
   * @param {string} text - The kid's source text.
   * @returns {KidResult}
   */
  const processElement = (objNum, view, inheritedPage, depth, listingParent, text) => {
    if (objNum < 0x400000 ? visitedMarks[objNum] === 1 : visited.has(objNum)) {
      const seen = kept.get(objNum);
      return seen ? {
        keep: true, rec: seen, text, isElem: true, num: objNum,
      } : {
        keep: false, text, isElem: true, num: objNum,
      };
    }
    if (objNum < 0x400000) {
      if (objNum >= visitedMarks.length) {
        const grown = new Uint8Array(Math.min(0x400000, Math.max(objNum + 1, visitedMarks.length * 2)));
        grown.set(visitedMarks);
        visitedMarks = grown;
      }
      visitedMarks[objNum] = 1;
      visitedMarked++;
    } else {
      visited.add(objNum);
    }
    const rec = processElementEntries(objNum, view, inheritedPage, depth, listingParent);
    if (rec.keep) {
      kept.set(objNum, rec);
      return {
        keep: true, rec, text, isElem: true, num: objNum,
      };
    }
    excludeObjNums.add(objNum);
    return rec.rider ? {
      keep: false, rider: true, rec, text, isElem: true, num: objNum,
    } : {
      keep: false, text, isElem: true, num: objNum,
    };
  };

  const rootKidsEntry = rootEntries.find((e) => e.name === 'K');
  /** @type {KidResult[]} */
  let rootKids = [];
  let rootKidsNested = false;
  if (rootKidsEntry) {
    const items = rootKidsEntry.tok.type === 'arr' ? parseTokens(rootKidsEntry.tok.text.slice(1, -1)) : [rootKidsEntry.tok];
    const results = items.filter((item) => item.type === 'ref' || item.type === 'dict').map((item) => processKid(item, null, false, 1, rootObjNum));
    rootKids = flatKids(results);
    rootKidsNested = rootKids !== results;
    if (rootKids.some((k) => k.keep)) {
      for (const k of rootKids) {
        if (k.rider) promoteRider(k);
      }
    }
  }
  if (!rootKids.some((k) => k.keep)) return { action: 'drop', reason: 'nothingKept' };

  let refFiltered = false;
  for (const rec of deferred) {
    if (!rec.view || !rec.kids) continue;
    const refItems = rec.view.ref ? (rec.view.ref.type === 'arr' ? parseTokens(rec.view.ref.text.slice(1, -1)) : [rec.view.ref]).filter((item) => item.type === 'ref') : [];
    const refTexts = refItems.filter((item) => item.num != null && kept.has(item.num)).map(tokenSource);
    if (refTexts.length < refItems.length) refFiltered = true;
    const parentText = rec.listingParent != null ? `${rec.listingParent} 0 R` : null;
    const parentFix = parentText != null && rec.view.parent !== rec.listingParent;
    const textCut = rec.trimmed && rec.view.actualText;
    if (rec.kidsChanged || rec.dropPage || parentFix || textCut || refTexts.length < refItems.length) rec.text = renderElement(rec, dictEntries(rec.view.body), rec.kids, parentText, refTexts);
    rec.view = null;
    rec.kids = null;
  }

  /** @type {string[]} */
  const parentTreePairs = [];
  /** @type {Set<number>} */
  const replacedArrayObjNums = new Set();
  let parentTreeChanged = false;
  for (const [key, entry] of [...parentTree.entries()].sort((a, b) => a[0] - b[0])) {
    if (keptPageKeys.has(key) || xobjectArrayKeys.has(key)) {
      const slots = arraySlots(entry);
      if (slots == null) {
        parentTreeChanged = true;
        continue;
      }
      // Replace dropped refs with null in place to keep MCID indices aligned.
      // Do not add their targets to excludeObjNums, since a malformed slot can point to a non-structure object used elsewhere.
      /** @type {?string[]} */
      let rewritten = null;
      if (slots instanceof Int32Array) {
        let i = 2;
        while (i < slots.length && kept.has(slots[i])) i += 2;
        if (i < slots.length) {
          rewritten = new Array(slots[0]).fill('null');
          for (let k = 1; k < slots.length; k += 2) {
            if (kept.has(slots[k + 1])) rewritten[slots[k]] = `${slots[k + 1]} 0 R`;
          }
        }
      } else {
        let changed = false;
        const texts = slots.map((item) => {
          if (item.type === 'ref' && item.num != null) {
            if (kept.has(item.num)) return tokenSource(item);
            changed = true;
            return 'null';
          }
          return item.type === 'other' ? 'null' : tokenSource(item);
        });
        if (changed) rewritten = texts;
      }
      if (rewritten) {
        parentTreeChanged = true;
        if (entry.type === 'ref' && entry.num != null) replacedArrayObjNums.add(entry.num);
        parentTreePairs.push(`${key} [${rewritten.join(' ')}]`);
      } else {
        parentTreePairs.push(`${key} ${tokenSource(entry)}`);
      }
      continue;
    }
    if ((keptAnnotKeys.has(key) || xobjectSingleKeys.has(key)) && entry.type === 'ref' && entry.num != null && kept.has(entry.num)) {
      parentTreePairs.push(`${key} ${tokenSource(entry)}`);
      continue;
    }
    parentTreeChanged = true;
  }
  /** @type {Array<{key: Uint8Array, ref: string}>} */
  const idEntries = [];
  let idTreeChanged = false;
  if (idTreeTok) {
    // Some PDFs reuse an /ID across multiple structure elements, so repoint a dropped IDTree entry to a kept element with the same /ID.
    /** @type {Map<string, number>} */
    const idOwners = new Map();
    for (const [objNum, rec] of kept) {
      if (rec.idHex != null && !idOwners.has(rec.idHex)) idOwners.set(rec.idHex, objNum);
    }
    /** @type {Set<string>} */
    const seenKeys = new Set();
    for (const entry of idTree) {
      const hex = bytesToHex(entry.key);
      if (seenKeys.has(hex)) {
        idTreeChanged = true;
        continue;
      }
      if (entry.tok.type === 'ref' && entry.tok.num != null && kept.has(entry.tok.num)) {
        idEntries.push({ key: entry.key, ref: tokenSource(entry.tok) });
        seenKeys.add(hex);
      } else if (idOwners.has(hex)) {
        idEntries.push({ key: entry.key, ref: `${idOwners.get(hex)} 0 R` });
        seenKeys.add(hex);
        idTreeChanged = true;
      } else {
        idTreeChanged = true;
      }
    }
    idEntries.sort((a, b) => {
      const n = Math.min(a.key.length, b.key.length);
      for (let i = 0; i < n; i++) {
        if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
      }
      return a.key.length - b.key.length;
    });
  }
  if (visited.size + visitedMarked === kept.size && !contentKidDropped && !pageDropped && !refFiltered && !parentTreeChanged && !idTreeChanged) return { action: 'unchanged' };

  /** @type {Array<{objNum: number, content: string}>} */
  const objects = [];
  for (const [objNum, rec] of kept) {
    if (rec.text == null) continue;
    excludeObjNums.add(objNum);
    objects.push({ objNum, content: `${objNum} 0 obj\n${sanitizeDictText ? sanitizeDictText(rec.text) : rec.text}\nendobj\n\n` });
  }
  let parentTreeRef = '';
  if (parentTreeTok) {
    for (const n of parentTreeNodes) excludeObjNums.add(n);
    for (const n of replacedArrayObjNums) excludeObjNums.add(n);
    if (parentTreePairs.length > 0) {
      const objNum = parentTreeTok.type === 'ref' && parentTreeTok.num != null ? parentTreeTok.num : allocObjNum();
      objects.push({ objNum, content: `${objNum} 0 obj\n<</Nums [${parentTreePairs.join(' ')}]>>\nendobj\n\n` });
      parentTreeRef = `${objNum} 0 R`;
    }
  }
  let idTreeRef = '';
  if (idTreeTok) {
    for (const n of idTreeNodes) excludeObjNums.add(n);
    if (idEntries.length > 0) {
      const objNum = idTreeTok.type === 'ref' && idTreeTok.num != null ? idTreeTok.num : allocObjNum();
      const names = idEntries.map((e) => `<${bytesToHex(e.key)}> ${e.ref}`).join(' ');
      objects.push({ objNum, content: `${objNum} 0 obj\n<</Names [${names}]>>\nendobj\n\n` });
      idTreeRef = `${objNum} 0 R`;
    }
  }
  const newRootObjNum = rootObjNum ?? allocObjNum();
  excludeObjNums.add(newRootObjNum);
  const rootKidTexts = rootKids.filter((k) => k.keep).map((k) => (k.inline && k.rec && k.rec.text != null ? k.rec.text : k.text));
  /** @type {string[]} */
  const rootParts = [];
  for (const e of rootEntries) {
    if (e.name === 'K') {
      rootParts.push(rootKidTexts.length === 1 && rootKidsEntry && rootKidsEntry.tok.type !== 'arr' && !rootKidsNested ? `/K ${rootKidTexts[0]}` : `/K [${rootKidTexts.join(' ')}]`);
      continue;
    }
    if (e.name === 'ParentTree') {
      if (parentTreeRef) rootParts.push(`/ParentTree ${parentTreeRef}`);
      continue;
    }
    if (e.name === 'IDTree') {
      if (idTreeRef) rootParts.push(`/IDTree ${idTreeRef}`);
      continue;
    }
    rootParts.push(e.raw ? `${e.key} ${e.raw}` : e.key);
  }
  const rootText = `<<${rootParts.join(' ')}>>`;
  objects.push({ objNum: newRootObjNum, content: `${newRootObjNum} 0 obj\n${sanitizeDictText ? sanitizeDictText(rootText) : rootText}\nendobj\n\n` });
  return { action: 'rewrite', rootObjNum: newRootObjNum, objects, excludeObjNums };
}
