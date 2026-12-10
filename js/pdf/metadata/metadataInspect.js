/**
 * Read every category of identifying metadata in a PDF, for the metadata viewer and to validate removal.
 * Values are surfaced raw, so the user sees exactly what is embedded.
 *
 * Companion remover: `scrubMetadata.js`.
 */
import {
  findXrefOffset, parseXref, findRootObjNum,
} from '../parsePdfUtils.js';
import { ObjectCache } from '../objectCache.js';
import {
  extractDict, extractDictFromBytes, parseDictEntries, findTopLevelKeyIndex, bytesToLatin1, byteLastIndexOf, byteIndexOf, bytesEqualAt, isPdfWhitespace,
  derefStringToken, resolveArrayValue, resolveBoolValue, resolveDictValue, resolveNameValue, decodeTextStringBytes,
} from '../pdfPrimitives.js';
import { extractImages } from '../parsePdfImages.js';
import { inspectJpegMetadata, inspectJpxMetadata } from './imageMetadata.js';

/** The inner body (between `<<` and `>>`) of the first dict in an object's text, or '' if none. */
function dictBodyOf(text) {
  if (!text) return '';
  const start = text.indexOf('<<');
  if (start === -1) return '';
  const dict = extractDict(text, start);
  return dict.length >= 4 ? dict.slice(2, -2) : '';
}

/** Value text of a top-level key in a dict body, or null. `key` includes the leading slash. */
function topValue(dictBody, key) {
  const idx = findTopLevelKeyIndex(dictBody, key);
  if (idx === -1) return null;
  for (const e of parseDictEntries(dictBody)) if (`/${e.name}` === key) return e.valueText.trim();
  return null;
}

/**
 * The text of a string-valued key in a dict-carrying object.
 * @param {ObjectCache} objCache
 * @param {number} objNum - The object the dict was read from.
 * @param {string} key - Without the leading slash.
 * @param {string} valueText - The key's value token, for the unencrypted case and for values that are not strings.
 * @returns {string}
 */
function readString(objCache, objNum, key, valueText) {
  // An encrypted file's object text still holds every string as ciphertext: the cache decrypts streams on the way out, not strings.
  if (objCache.encryptionKey && objCache.xrefEntries[objNum]?.type === 1) {
    const raw = objCache.decryptDictString(objNum, key);
    if (raw != null) return decodeTextStringBytes(raw);
  }
  return derefStringToken(valueText, objCache);
}

/**
 * Count the earlier saves a PDF still holds.
 * @param {Uint8Array} pdfBytes
 * @returns {number} 0 for a file saved once.
 */
export function countPriorRevisions(pdfBytes) {
  let off = findXrefOffset(pdfBytes);
  const seen = new Set();
  let saves = 0;
  const headerOff = Math.max(0, byteIndexOf(pdfBytes, '%PDF'));
  while (off != null && off >= 0 && !seen.has(off) && seen.size < 64) {
    seen.add(off);
    let start = off;
    while (start < pdfBytes.length && isPdfWhitespace(pdfBytes[start])) start++;
    const isTable = bytesEqualAt(pdfBytes, start, 'xref');
    const dictFrom = isTable ? byteIndexOf(pdfBytes, 'trailer', start) : start;
    let ds = -1;
    if (dictFrom !== -1) {
      for (let i = dictFrom; i < Math.min(dictFrom + 400, pdfBytes.length - 1); i++) if (pdfBytes[i] === 0x3C && pdfBytes[i + 1] === 0x3C) { ds = i; break; }
    }
    const m = ds !== -1 ? /\/Prev\s+(\d+)/.exec(extractDictFromBytes(pdfBytes, ds)) : null;
    const prev = m ? Number(m[1]) + headerOff : null;
    // A linearized save writes two sections, and the one for its first page sits near the start of the file with a `/Prev` that points forward to the other.
    const linearizedFirstPage = prev != null && prev > off;
    // A Microsoft Office save writes two as well, the last a table that lists no objects.
    const emptyTable = isTable && /^xref\s+(?:\d+\s+0\s+)*trailer/.test(bytesToLatin1(pdfBytes, start, Math.min(start + 64, pdfBytes.length)));
    if (!linearizedFirstPage && !emptyTable) saves += 1;
    off = prev;
  }
  return Math.max(0, saves - 1);
}

/** Latest trailer / xref-stream dict text (for /Info, /ID, /Encrypt). */
function trailerDictText(pdfBytes) {
  const len = pdfBytes.length;
  const startxrefIdx = byteLastIndexOf(pdfBytes, 'startxref');
  const trailerIdx = startxrefIdx !== -1 ? byteLastIndexOf(pdfBytes, 'trailer', startxrefIdx) : byteLastIndexOf(pdfBytes, 'trailer');
  if (trailerIdx !== -1) return bytesToLatin1(pdfBytes, trailerIdx, Math.min(trailerIdx + 800, len));
  // xref-stream form: read the dict at the startxref offset.
  const off = findXrefOffset(pdfBytes);
  if (off != null && off >= 0) {
    for (let i = off; i < Math.min(off + 400, len - 1); i++) if (pdfBytes[i] === 0x3C && pdfBytes[i + 1] === 0x3C) return extractDictFromBytes(pdfBytes, i);
  }
  return '';
}

/**
 * Enumerate all identifying metadata in a PDF.
 * @param {Uint8Array} pdfBytes
 * @returns {object} grouped raw-value metadata report
 */
export function getMetadata(pdfBytes) {
  const xrefEntries = parseXref(pdfBytes, findXrefOffset(pdfBytes));
  const objCache = new ObjectCache(pdfBytes, xrefEntries);
  const report = {
    info: null,
    docId: null,
    xmp: { catalog: null, catalogBytes: 0, perObject: [] },
    pieceInfo: [],
    ocgs: [],
    embeddedFiles: [],
    actions: { openAction: false, aa: false, javascript: false },
    images: [],
    structTree: false,
    marked: false,
    lang: null,
    pageLabels: false,
    viewerPreferences: false,
    signatures: [],
    customInfo: [],
    annotationAuthors: [],
    priorRevisions: 0,
    encrypted: false,
  };

  // Trailer: /Info, /ID, /Encrypt
  const trailer = trailerDictText(pdfBytes);
  report.encrypted = /\/Encrypt\s+\d+\s+\d+\s+R/.test(trailer);
  const idM = /\/ID\s*\[\s*(<[0-9A-Fa-f\s]*>|\([^)]*\))/.exec(trailer);
  if (idM) report.docId = idM[1];
  else {
    const idArr = resolveArrayValue(trailer, 'ID', objCache);
    const first = idArr && /<[0-9A-Fa-f\s]*>|\([^)]*\)/.exec(idArr);
    if (first) report.docId = first[0];
  }
  const infoM = /\/Info\s+(\d+)\s+\d+\s+R/.exec(trailer);
  const infoObjNum = infoM ? Number(infoM[1]) : -1;
  if (infoM) {
    const body = dictBodyOf(objCache.getObjectText(Number(infoM[1])));
    if (body) {
      const info = {};
      for (const e of parseDictEntries(body)) info[e.name] = readString(objCache, infoObjNum, e.name, e.valueText);
      if (Object.keys(info).length) report.info = info;
    }
  }

  // Catalog-level keys
  const rootNum = findRootObjNum(pdfBytes);
  const catBody = rootNum != null ? dictBodyOf(objCache.getObjectText(rootNum)) : '';
  if (catBody) {
    const catMeta = /\/Metadata\s+(\d+)\s+\d+\s+R/.exec(catBody);
    if (catMeta) {
      try {
        const bytes = objCache.getStreamBytes(Number(catMeta[1]));
        report.xmp.catalogBytes = bytes.length;
        // XMP is UTF-8 unless a byte-order mark says UTF-16.
        const encoding = bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le' : 'utf-8';
        report.xmp.catalog = new TextDecoder(encoding).decode(bytes);
      } catch { report.xmp.catalog = '(unreadable)'; }
    }
    report.actions.openAction = findTopLevelKeyIndex(catBody, '/OpenAction') !== -1;
    report.actions.aa = findTopLevelKeyIndex(catBody, '/AA') !== -1;
    report.structTree = findTopLevelKeyIndex(catBody, '/StructTreeRoot') !== -1;
    const markInfoAt = findTopLevelKeyIndex(catBody, '/MarkInfo');
    const markInfo = markInfoAt !== -1 ? resolveDictValue(catBody.slice(markInfoAt), 'MarkInfo', objCache) : null;
    report.marked = !!markInfo && resolveBoolValue(markInfo, 'Marked', objCache);
    report.pageLabels = findTopLevelKeyIndex(catBody, '/PageLabels') !== -1;
    report.viewerPreferences = findTopLevelKeyIndex(catBody, '/ViewerPreferences') !== -1;
    const langV = topValue(catBody, '/Lang');
    if (langV) report.lang = readString(objCache, rootNum, 'Lang', langV);
    const namesAt = findTopLevelKeyIndex(catBody, '/Names');
    const names = namesAt !== -1 ? resolveDictValue(catBody.slice(namesAt), 'Names', objCache) : null;
    const scripts = names ? resolveDictValue(names, 'JavaScript', objCache) : null;
    // Some files carry an empty `/JavaScript` name tree, which holds no script.
    report.actions.javascript = !!scripts && (!!resolveArrayValue(scripts, 'Names', objCache) || !!resolveArrayValue(scripts, 'Kids', objCache));
  }

  // Per-object sweep: XMP, PieceInfo, OCG names, Filespec (embedded files), Sig
  // The repair runs first because it adds objects the parsed cross-reference data does not list, and the sweep visits only the keys taken here.
  objCache.ensureXrefRepaired();
  for (const objNumStr of Object.keys(xrefEntries)) {
    const objNum = Number(objNumStr);
    if (xrefEntries[objNum].type === 0) continue;
    const text = objCache.getObjectText(objNum);
    if (!text) continue;
    // per-object XMP (image/page/form) — excludes the catalog one (handled above)
    if (/\/Type\s*\/Metadata\b/.test(text) && objNum !== (catBody && /\/Metadata\s+(\d+)/.exec(catBody) ? Number(/\/Metadata\s+(\d+)/.exec(catBody)[1]) : -1)) {
      if (report.xmp.perObject.length < 200) {
        let bytes = 0; try { bytes = objCache.getStreamBytes(objNum).length; } catch { /* skip */ }
        report.xmp.perObject.push({ objNum, bytes });
      }
    }
    const body = dictBodyOf(text);
    if (body) {
      if (findTopLevelKeyIndex(body, '/PieceInfo') !== -1) report.pieceInfo.push({ objNum });
      if (/\/Type\s*\/OCG\b/.test(text)) {
        const nameV = topValue(body, '/Name');
        if (nameV) report.ocgs.push({ objNum, name: readString(objCache, objNum, 'Name', nameV) });
      }
      if (/\/Type\s*\/Filespec\b/.test(text)) {
        const ufV = topValue(body, '/UF');
        const fn = ufV || topValue(body, '/F');
        report.embeddedFiles.push({ objNum, name: fn ? readString(objCache, objNum, ufV ? 'UF' : 'F', fn) : '(unnamed)' });
      }
      if (/\/Type\s*\/Sig\b/.test(text) || (findTopLevelKeyIndex(body, '/ByteRange') !== -1 && findTopLevelKeyIndex(body, '/Contents') !== -1 && /\/(Sig|DocTimeStamp)\b/.test(text))) {
        let subFilter = topValue(body, '/SubFilter');
        if (subFilter && /^\d+\s+\d+\s+R$/.test(subFilter)) {
          const name = resolveNameValue(body, 'SubFilter', objCache);
          if (name) subFilter = `/${name}`;
        }
        report.signatures.push({ objNum, subFilter });
      }
      // Info-identifying keys never appear on a functional object, so a non-trailer dict carrying one is a hidden custom info dict a strip must remove.
      if (objNum !== infoObjNum && !/\/Type\s*\/(Metadata|Catalog)\b/.test(text)
        && /\/(Author|Producer|Creator|Company|Manager)\s*(?:[(<]|\d+\s+\d+\s+R)/.test(body)) {
        const infoKeys = parseDictEntries(body).map((e) => e.name)
          .filter((k) => ['Author', 'Producer', 'Creator', 'Company', 'Manager', 'Title', 'Subject', 'Keywords', 'Signer(s)'].includes(k));
        if (infoKeys.some((k) => ['Author', 'Producer', 'Creator', 'Company', 'Manager'].includes(k))) {
          report.customInfo.push({ objNum, keys: infoKeys });
        }
      }
      // /T holds the reviewer's name on a markup annotation but the field name on a Widget.
      if (/\/Type\s*\/Annot\b/.test(text) && !/\/Subtype\s*\/Widget\b/.test(text)) {
        const authorV = topValue(body, '/T');
        if (authorV) report.annotationAuthors.push({ objNum, author: readString(objCache, objNum, 'T', authorV) });
      }
    }
  }

  // Image-internal metadata in JPEG/JPX streams
  let images = {};
  try { images = extractImages(pdfBytes) || {}; } catch { images = {}; }
  for (const [objNum, meta] of Object.entries(images)) {
    if (!meta.filter) continue;
    let bytes; try { bytes = objCache.getStreamBytes(Number(objNum)); } catch { continue; }
    if (!bytes) continue;
    if (/DCTDecode/.test(meta.filter)) {
      const j = inspectJpegMetadata(bytes);
      if (j.hasExif || j.hasXmp || j.hasIptc) report.images.push({ objNum: Number(objNum), filter: 'DCTDecode', ...j });
    } else if (/JPXDecode/.test(meta.filter)) {
      const x = inspectJpxMetadata(bytes);
      if (x.hasXml || x.hasUuid) report.images.push({ objNum: Number(objNum), filter: 'JPXDecode', ...x });
    }
  }

  report.priorRevisions = countPriorRevisions(pdfBytes);
  return report;
}

/**
 * Doc-level metadata report.
 * Reads the primary source plus any foreign sources from cross-document page copy (attached as `additionalSources`).
 * A foreign source whose bytes have not been read yet is listed there with a null `report`.
 * Returns null for a document with no PDF source.
 * @param {import('../../containers/scribeDoc.js').ScribeDoc} doc
 * @returns {?object}
 */
export function getMetadataImpl(doc) {
  const images = doc?.images;
  const primaryBytes = images?.pdfData;
  if (!primaryBytes) return null;
  const toU8 = (b) => (b instanceof Uint8Array ? b : new Uint8Array(b));
  const report = getMetadata(toU8(primaryBytes));
  if (images.sources && images.sources.size > 1) {
    const extra = [];
    for (const [id, src] of images.sources) {
      if (id === images.primarySourceId || !src) continue;
      if (src.pdfData) extra.push({ sourceId: id, report: getMetadata(toU8(src.pdfData)) });
      else if (src.loadBytes) extra.push({ sourceId: id, report: null });
    }
    if (extra.length) report.additionalSources = extra;
  }
  return report;
}
