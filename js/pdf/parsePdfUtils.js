import { decodePNGPredictor } from './codecs/decodePNG.js';
import { decodeLZW } from './codecs/decodeLZW.js';
import { decodeCCITTFax } from './codecs/decodeCCITT.js';
import { decodeJBIG2 } from './codecs/decodeJBIG2.js';
import { inflate as pakoInflate, inflatePartial as pakoInflatePartial } from '../../lib/pako-inflate.js';
import { aesDecrypt, computeObjectKey, rc4 } from './pdfCrypto.js';
import {
  byteIndexOf, byteLastIndexOf, bytesEqualAt, bytesToLatin1, extractDict, extractDictFromBytes,
  findTopLevelKeyIndex, isAsciiDigit, isPdfWhitespace, matchesBareXrefEntry, matchesObjHeader, matchesStreamEnd,
  objTextEnd, readInt, resolveBoolValue, resolveIntValue, resolveArrayValue, resolveNumArray,
  resolveNameValue, resolveDictValue, parseDictEntries, scopeDictKeys,
} from './pdfPrimitives.js';

/** @typedef {import('./objectCache.js').ObjectCache} ObjectCache */

/**
 * Find the xref offset from the end of the PDF (uses the last startxref for linearized PDFs).
 * @param {Uint8Array} pdfBytes
 */
export function findXrefOffset(pdfBytes) {
  const len = pdfBytes.length;
  const lastIdx = byteLastIndexOf(pdfBytes, 'startxref');
  if (lastIdx !== -1) {
    // Parse the digits after "startxref" + whitespace.
    let p = lastIdx + 9;
    while (p < len && isPdfWhitespace(pdfBytes[p])) p++;
    let num = 0;
    let hasDigit = false;
    while (p < len && isAsciiDigit(pdfBytes[p])) {
      num = num * 10 + (pdfBytes[p] - 0x30);
      p++;
      hasDigit = true;
    }
    if (hasDigit) {
      // startxref value is relative to %PDF header; adjust for junk prefix
      const pdfHeaderOffset = byteIndexOf(pdfBytes, '%PDF');
      const headerAdjust = pdfHeaderOffset > 0 ? pdfHeaderOffset : 0;
      const offset = num + headerAdjust;
      if (offset < len) {
        let checkPos = offset;
        while (checkPos < len && isPdfWhitespace(pdfBytes[checkPos])) checkPos++;
        if (bytesEqualAt(pdfBytes, checkPos, 'xref') || matchesObjHeader(pdfBytes, checkPos) || matchesBareXrefEntry(pdfBytes, checkPos)) {
          return offset;
        }
        // Some producers write startxref values that are off by a few bytes, so snap to a nearby `xref` keyword before falling back to a whole-file scan.
        // On a linearized PDF that scan would land on the secondary xref at end-of-file, whose trailer is incomplete.
        // Accept any PDF whitespace before the keyword, not just a newline, since the preceding byte is sometimes a space.
        const windowStart = Math.max(0, offset - 16);
        const windowEnd = Math.min(len, offset + 16);
        /** @param {number} p */
        const looksLikeXrefStart = (p) => bytesEqualAt(pdfBytes, p, 'xref') && (p === 0 || isPdfWhitespace(pdfBytes[p - 1]));
        /** @param {number} p */
        const looksLikeStreamStart = (p) => matchesObjHeader(pdfBytes, p) && (p === 0 || isPdfWhitespace(pdfBytes[p - 1]));
        for (let p = offset; p >= windowStart; p--) {
          if (looksLikeXrefStart(p)) return p;
        }
        for (let p = offset + 1; p < windowEnd; p++) {
          if (looksLikeXrefStart(p)) return p;
        }
        for (let p = offset; p >= windowStart; p--) {
          if (looksLikeStreamStart(p)) return p;
        }
      }
    }
  }
  // Fallback: scan for the last standalone xref table (not inside "startxref")
  let searchFrom = len - 1;
  while (searchFrom >= 0) {
    const idx = byteLastIndexOf(pdfBytes, 'xref', searchFrom);
    if (idx === -1) break;
    // Ensure this is a standalone "xref" (preceded by newline/start, not "start")
    if (idx === 0 || pdfBytes[idx - 1] === 0x0A || pdfBytes[idx - 1] === 0x0D) return idx;
    searchFrom = idx - 1;
  }
  throw new Error('Could not find startxref');
}

/**
 * Returns true if the final `startxref` value points exactly at an `xref` keyword or
 * an xref-stream object header. False if it's off-by-N, points into junk, or absent.
 * @param {Uint8Array} pdfBytes
 */
export function sourceXrefIsWellFormed(pdfBytes) {
  const sx = byteLastIndexOf(pdfBytes, 'startxref');
  if (sx === -1) return false;
  let p = sx + 9;
  while (p < pdfBytes.length && isPdfWhitespace(pdfBytes[p])) p++;
  let num = 0;
  let hasDigit = false;
  while (p < pdfBytes.length && isAsciiDigit(pdfBytes[p])) {
    num = num * 10 + (pdfBytes[p] - 0x30);
    p++;
    hasDigit = true;
  }
  if (!hasDigit) return false;
  const headerOff = byteIndexOf(pdfBytes, '%PDF');
  const declared = num + (headerOff > 0 ? headerOff : 0);
  let chk = declared;
  while (chk < pdfBytes.length && isPdfWhitespace(pdfBytes[chk])) chk++;
  if (chk >= pdfBytes.length) return false;
  if (bytesEqualAt(pdfBytes, chk, 'xref')) return true;
  // Xref stream: starts with "<digits> <digits> obj"
  let q = chk;
  while (q < pdfBytes.length && isAsciiDigit(pdfBytes[q])) q++;
  if (q > chk && pdfBytes[q] === 0x20) {
    let r = q + 1;
    while (r < pdfBytes.length && isAsciiDigit(pdfBytes[r])) r++;
    if (r > q + 1 && pdfBytes[r] === 0x20 && bytesEqualAt(pdfBytes, r + 1, 'obj')) return true;
  }
  return false;
}

/**
 * True when the cross-reference section at `xrefOffset` is a cross-reference stream rather than a classic `xref` table.
 * A hybrid-reference file reports false, since its final section is a classic table.
 * Extending it to catch those is a known dead end, because Acrobat refuses the resulting files.
 * @param {Uint8Array} pdfBytes
 * @param {number} xrefOffset - Resolved offset of the final cross-reference section, not the raw `startxref` value.
 */
export function xrefSectionIsStream(pdfBytes, xrefOffset) {
  let p = xrefOffset;
  while (p < pdfBytes.length && isPdfWhitespace(pdfBytes[p])) p++;
  return matchesObjHeader(pdfBytes, p);
}

/**
 * Parse xref table/stream to get object positions.
 * @param {Uint8Array} pdfBytes
 * @param {number} xrefOffset
 * @returns {{ [objNum: number]: { type: number, offset?: number, gen?: number, objStmNum?: number, indexInStm?: number } }}
 */
export function parseXref(pdfBytes, xrefOffset) {
  /** @type {{ [objNum: number]: { type: number, offset?: number, gen?: number, objStmNum?: number, indexInStm?: number } }} */
  const entries = {};
  const visited = new Set();
  const len = pdfBytes.length;
  // A file's tables do not overlap, so their reads walk less than the file's length in total unless the file is built to make each read walk the same bytes again.
  let walkLeft = 2 * len + 1024 * 1024;

  // Detect junk before %PDF header — xref offsets are relative to %PDF position
  const pdfHeaderOffset = byteIndexOf(pdfBytes, '%PDF');
  const headerAdjust = pdfHeaderOffset > 0 ? pdfHeaderOffset : 0;

  /** @type {number|null} */
  let currentOffset = xrefOffset;
  while (currentOffset !== null && !visited.has(currentOffset) && walkLeft > 0) {
    visited.add(currentOffset);
    // Skip leading whitespace (linearized PDFs may pad xref stream offsets)
    let effectiveOffset = currentOffset;
    while (effectiveOffset < len && isPdfWhitespace(pdfBytes[effectiveOffset])) {
      effectiveOffset++;
    }
    let prevOffset = null;

    if (matchesObjHeader(pdfBytes, effectiveOffset)) {
      prevOffset = parseXrefStream(pdfBytes, effectiveOffset, entries);
      if (prevOffset !== null) prevOffset += headerAdjust;
    } else if (bytesEqualAt(pdfBytes, effectiveOffset, 'xref')) {
      const [tableEnd, walkEnd] = parseXrefTable(pdfBytes, effectiveOffset + 4, entries, false);
      walkLeft -= walkEnd - effectiveOffset;
      // Check trailer for /Prev
      const trailerStart = byteIndexOf(pdfBytes, 'trailer', tableEnd);
      if (trailerStart !== -1) {
        const trailerDict = bytesToLatin1(pdfBytes, trailerStart, Math.min(trailerStart + 1000, len));
        const prevMatch = /\/Prev\s+(\d+)/.exec(trailerDict);
        if (prevMatch) prevOffset = Number(prevMatch[1]) + headerAdjust;
        // Also check for /XRefStm
        const xrefStmMatch = /\/XRefStm\s+(\d+)/.exec(trailerDict);
        if (xrefStmMatch) {
          parseXrefStream(pdfBytes, Number(xrefStmMatch[1]) + headerAdjust, entries);
        }
      }
    } else if (matchesBareXrefEntry(pdfBytes, effectiveOffset)) {
      // Bare xref table: entries without "xref" keyword or subsection header
      const [tableEnd, walkEnd] = parseXrefTable(pdfBytes, effectiveOffset, entries, true);
      walkLeft -= walkEnd - effectiveOffset;
      const trailerStart = byteIndexOf(pdfBytes, 'trailer', tableEnd);
      if (trailerStart !== -1) {
        const trailerDict = bytesToLatin1(pdfBytes, trailerStart, Math.min(trailerStart + 1000, len));
        const prevMatch = /\/Prev\s+(\d+)/.exec(trailerDict);
        if (prevMatch) prevOffset = Number(prevMatch[1]) + headerAdjust;
      }
    }

    currentOffset = prevOffset;
  }

  // Adjust type-1 entry offsets for junk before %PDF header
  if (headerAdjust > 0) {
    for (const entry of Object.values(entries)) {
      if (entry.type === 1 && entry.offset !== undefined) entry.offset += headerAdjust;
    }
  }

  return entries;
}

/**
 * Read a classic xref table into `entries`.
 * @param {Uint8Array} bytes
 * @param {number} pos - First byte after the `xref` keyword, or the first entry of a bare table.
 * @param {{ [objNum: number]: any }} entries
 * @param {boolean} bare - The table has no `xref` keyword and no subsection headers, and its entries number from 0.
 * @returns {[number, number]} Where the search for the `trailer` keyword starts, and where the read stopped.
 */
function parseXrefTable(bytes, pos, entries, bare) {
  const len = bytes.length;
  let startObj = 0;
  let count = bare ? Infinity : 0;
  let slot = 0;
  let tableEnd = pos;
  if (!bare) {
    while (pos < len && bytes[pos] !== 0x0A && bytes[pos] !== 0x0D && pos - tableEnd <= 256 * 1024) pos++;
    if (bytes[pos] === 0x0D) pos++;
    if (bytes[pos] === 0x0A) pos++;
  }
  // The walk ends 256 KiB past the last header or entry, so bytes that are no table cannot carry it through the rest of the file.
  while (pos < len && pos - tableEnd <= 256 * 1024) {
    const stop = Math.min(len, tableEnd + 256 * 1024 + 1);
    const lineStart = pos;
    let c = bytes[pos];
    while (pos < stop && (c === 0x20 || c === 0x09 || c === 0x0B || c === 0x0C || c === 0xA0)) c = bytes[++pos];
    if (c === 0x74 && bytesEqualAt(bytes, pos, 'trailer')) return [pos, pos];
    const aStart = pos;
    let a = 0;
    while (pos < stop && c >= 0x30 && c <= 0x39) { a = a * 10 + (c - 0x30); c = bytes[++pos]; }
    const aEnd = pos;
    while (pos < stop && (c === 0x20 || c === 0x09 || c === 0x0B || c === 0x0C || c === 0xA0)) c = bytes[++pos];
    const bStart = pos;
    let b = 0;
    while (pos < stop && c >= 0x30 && c <= 0x39) { b = b * 10 + (c - 0x30); c = bytes[++pos]; }
    const bEnd = pos;
    while (pos < stop && (c === 0x20 || c === 0x09 || c === 0x0B || c === 0x0C || c === 0xA0)) c = bytes[++pos];
    const flagAt = pos;
    const flag = pos < stop ? c : 0;
    if (flag === 0x6E || flag === 0x66) {
      c = bytes[++pos];
      while (pos < stop && (c === 0x20 || c === 0x09 || c === 0x0B || c === 0x0C || c === 0xA0)) c = bytes[++pos];
    }
    const lineEnds = pos >= len || c === 0x0A || c === 0x0D;
    const twoInts = lineEnds && aEnd > aStart && bEnd > bStart && bStart > aEnd;
    // A bare table has no header to say that entries follow, so a line counts as an entry only in the fixed widths.
    const isEntry = twoInts && pos > flagAt && flagAt > bEnd && (!bare || (aEnd - aStart === 10 && bEnd - bStart === 5));
    const isHeader = twoInts && pos === flagAt && !bare && slot >= count;
    // An entry in the 20-byte form may end in two carriage returns, which are then one line end, not a line end and an empty line.
    const crPair = isEntry && pos - lineStart === 18 && aEnd - aStart === 10 && bEnd - bStart === 5;
    if (isEntry) {
      if (slot < count) {
        const objNum = startObj + slot;
        // Newer xref sections are processed first, so keeping the first entry seen gives them precedence.
        // Free entries take precedence too, since an incremental update that deletes an obj must shadow the obj's earlier in-use entry.
        if (!entries[objNum]) entries[objNum] = flag === 0x6E ? { type: 1, offset: a, gen: b } : { type: 0, gen: b };
      }
      slot++;
    } else if (isHeader) {
      startObj = a;
      count = b;
      slot = 0;
    } else if (lineEnds && pos === aStart && (bare || slot >= count)) {
      return [tableEnd, pos];
    } else if (!bare && slot < count) {
      // Where an entry is due, any other line, an empty one included, is a damaged entry that keeps its number, so the entries after it stay aligned.
      slot++;
    }
    while (pos < stop && bytes[pos] !== 0x0A && bytes[pos] !== 0x0D) pos++;
    if (bytes[pos] === 0x0D) {
      pos++;
      if (bytes[pos] === 0x0A || (crPair && bytes[pos] === 0x0D)) pos++;
    } else if (bytes[pos] === 0x0A) {
      pos++;
    }
    if (isEntry || isHeader) tableEnd = pos;
  }
  // The search for `trailer` starts back at the last header or entry, so it still finds a keyword that does not begin its line, which the walk passes over.
  return [tableEnd, pos];
}

/**
 * Parse a cross-reference stream. Returns the /Prev offset if present, or null.
 * @param {Uint8Array} pdfBytes
 * @param {number} offset
 * @param {{ [objNum: number]: any }} entries
 * @returns {number|null}
 */
function parseXrefStream(pdfBytes, offset, entries) {
  const headerEnd = Math.min(offset + 200, pdfBytes.length);
  let dictStart = -1;
  for (let i = offset; i < headerEnd - 1; i++) {
    if (pdfBytes[i] === 0x3C && pdfBytes[i + 1] === 0x3C) { dictStart = i; break; }
  }
  if (dictStart === -1) return null;
  const dictText = extractDictFromBytes(pdfBytes, dictStart);

  const sizeMatch = /\/Size\s+(\d+)/.exec(dictText);
  const wMatch = /\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(dictText);
  if (!sizeMatch || !wMatch) {
    // Dict parsing failed, but still follow /Prev chain
    const prevMatch = /\/Prev\s+(\d+)/.exec(dictText);
    return prevMatch ? Number(prevMatch[1]) : null;
  }

  const w = [Number(wMatch[1]), Number(wMatch[2]), Number(wMatch[3])];
  const entrySize = w[0] + w[1] + w[2];

  // Parse /Index array (or default to [0 Size])
  let indexArr;
  const indexMatch = /\/Index\s*\[([\d\s]+)\]/.exec(dictText);
  if (indexMatch) {
    indexArr = indexMatch[1].trim().split(/\s+/).map(Number);
  } else {
    indexArr = [0, Number(sizeMatch[1])];
  }

  // Find and decompress the stream (extractStream handles PNG predictor via DecodeParms)
  const streamData = extractStream(pdfBytes, offset);
  if (!streamData) {
    // Stream decompression failed, but still follow /Prev chain
    const prevMatch = /\/Prev\s+(\d+)/.exec(dictText);
    return prevMatch ? Number(prevMatch[1]) : null;
  }

  let pos = 0;
  for (let idx = 0; idx < indexArr.length; idx += 2) {
    const startObj = indexArr[idx];
    const count = indexArr[idx + 1];
    for (let j = 0; j < count; j++) {
      if (pos + entrySize > streamData.length) break;
      const type = w[0] > 0 ? readInt(streamData, pos, w[0]) : 1;
      const field2 = readInt(streamData, pos + w[0], w[1]);
      const field3 = w[2] > 0 ? readInt(streamData, pos + w[0] + w[1], w[2]) : 0;
      pos += entrySize;

      const objNum = startObj + j;
      // Only store if not already set — newer xref sections (processed first) take precedence.
      if (!entries[objNum]) {
        if (type === 1) {
          // Cross-reference stream: field3 is the generation number for type-1 entries.
          entries[objNum] = { type: 1, offset: field2, gen: field3 };
        } else if (type === 2) {
          // Objects in an ObjStm always have generation 0 by spec.
          entries[objNum] = {
            type: 2, objStmNum: field2, indexInStm: field3, gen: 0,
          };
        } else if (type === 0) {
          // A free entry is stored, not skipped, so a deletion in a newer section shadows the object's older in-use entry.
          entries[objNum] = { type: 0, gen: field3 };
        }
      }
    }
  }

  const prevMatch = /\/Prev\s+(\d+)/.exec(dictText);
  return prevMatch ? Number(prevMatch[1]) : null;
}

/**
 * Decompress zlib-wrapped deflate data.
 * Throws on any error.
 * @param {Uint8Array} data
 * @param {{recovered?: boolean}} [meta] - set `recovered=true` if output was salvaged from a stream that errored mid-way
 */
export function inflate(data, meta) {
  const result = pakoInflate(data, meta);
  if (!(result instanceof Uint8Array)) throw new Error('inflate: no output');
  return result;
}

/**
 * Extract raw stream bytes from a PDF object.
 * @param {Uint8Array} pdfBytes
 * @param {number} objOffset
 * @param {Uint8Array|null} encryptionKey
 * @param {number} encryptObjNum
 * @param {string} cipherMode
 * @param {number} objNum
 * @param {import('./objectCache.js').ObjectCache|null} [objCache]
 * @returns {{ data: Uint8Array, dictText: string } | null}
 */
export function extractRawStreamBytes(pdfBytes, objOffset, encryptionKey, encryptObjNum, cipherMode, objNum, objCache = null) {
  const len = pdfBytes.length;
  let objEnd = byteIndexOf(pdfBytes, 'endobj', objOffset);
  if (objEnd === -1) objEnd = Math.min(objOffset + 100000, len);
  const objText = bytesToLatin1(pdfBytes, objOffset, objTextEnd(pdfBytes, objOffset, objEnd));

  const dictEnd = objText.indexOf('>>');
  const streamKeyword = objText.indexOf('stream', dictEnd !== -1 ? dictEnd : 0);
  if (streamKeyword === -1) return null;

  // Stream content can contain dictionary keys of its own, such as the /Filter and /DecodeParms of an inline image.
  // Search only the text before the stream keyword so those are not read as the object's own properties.
  const dictText = objText.substring(0, streamKeyword);

  let streamLength = resolveIntValue(dictText, 'Length', objCache, -1);
  const indirectLengthMatch = streamLength < 0 ? /\/Length\s+(\d+)\s+\d+\s+R/.exec(dictText) : null;
  if (indirectLengthMatch) {
    const refObjNum = Number(indirectLengthMatch[1]);
    const marker = `${refObjNum} `;
    let scanIdx = 0;
    while ((scanIdx = byteIndexOf(pdfBytes, marker, scanIdx)) !== -1) {
      let p = scanIdx + marker.length;
      while (p < len && isAsciiDigit(pdfBytes[p])) p++;
      // A digit before the marker means it sits inside a longer object number, as "12 " does in "312 0 obj".
      if ((scanIdx === 0 || !isAsciiDigit(pdfBytes[scanIdx - 1])) && p < len && pdfBytes[p] === 0x20) {
        p++;
        if (bytesEqualAt(pdfBytes, p, 'obj')) {
          p += 3;
          while (p < len && isPdfWhitespace(pdfBytes[p])) p++;
          if (p < len && isAsciiDigit(pdfBytes[p])) {
            let v = 0;
            while (p < len && isAsciiDigit(pdfBytes[p])) { v = v * 10 + (pdfBytes[p] - 0x30); p++; }
            streamLength = v;
            break;
          }
        }
      }
      scanIdx += marker.length;
    }
  }

  let streamStart = objOffset + streamKeyword + 6;
  if (pdfBytes[streamStart] === 0x0D && pdfBytes[streamStart + 1] === 0x0A) {
    streamStart += 2;
  } else if (pdfBytes[streamStart] === 0x0A || pdfBytes[streamStart] === 0x0D) {
    streamStart += 1;
  }

  // An unresolved /Length runs the stream to EOF, which the endstream check below trims back whenever an endstream follows.
  // A truncated file has none, so the decoder still gets whatever bytes remain.
  if (streamLength < 0) streamLength = len - streamStart;
  let data = pdfBytes.slice(streamStart, streamStart + streamLength);

  if (!matchesStreamEnd(pdfBytes, streamStart + streamLength)) {
    const endstreamIdx = byteIndexOf(pdfBytes, 'endstream', objOffset + streamKeyword);
    if (endstreamIdx !== -1) {
      let actualEnd = endstreamIdx;
      if (actualEnd >= 2 && pdfBytes[actualEnd - 2] === 0x0D && pdfBytes[actualEnd - 1] === 0x0A) {
        actualEnd -= 2;
      } else if (actualEnd >= 1 && (pdfBytes[actualEnd - 1] === 0x0A || pdfBytes[actualEnd - 1] === 0x0D)) {
        actualEnd -= 1;
      }
      data = pdfBytes.slice(streamStart, actualEnd);
    }
  }

  // The object key depends on the generation number, and linearised or incrementally-updated PDFs do use gen != 0.
  if (encryptionKey && objNum >= 0 && objNum !== encryptObjNum && cipherMode !== 'Identity') {
    const headerMatch = /^\s*\d+\s+(\d+)\s+obj/.exec(objText);
    const genNum = headerMatch ? Number(headerMatch[1]) : 0;
    if (cipherMode === 'AESV3') {
      data = aesDecrypt(encryptionKey, data);
    } else if (cipherMode === 'AESV2') {
      const objKey = computeObjectKey(encryptionKey, objNum, genNum, true);
      data = aesDecrypt(objKey, data);
    } else {
      const objKey = computeObjectKey(encryptionKey, objNum, genNum, false);
      data = rc4(objKey, data);
    }
  }

  return { data, dictText };
}

/**
 * Reverse a PDF /Predictor on already-decompressed filter output.
 * @param {Uint8Array} data
 * @param {string} dpText - The DecodeParms dict text (content between `<<` and `>>`).
 * @param {ObjectCache|null} objCache
 */
export function applyPredictor(data, dpText, objCache) {
  const pred = resolveIntValue(dpText, 'Predictor', objCache);
  if (!pred || pred === 1) return data;
  const colors = resolveIntValue(dpText, 'Colors', objCache, 1);
  const columns = resolveIntValue(dpText, 'Columns', objCache, 1);
  const bpc = resolveIntValue(dpText, 'BitsPerComponent', objCache, 8);
  const bytesPerRow = Math.ceil(columns * colors * bpc / 8);

  if (pred === 2) {
    const numRows = Math.floor(data.length / bytesPerRow);
    const result = new Uint8Array(data);
    if (bpc === 16) {
      // A 16-bit sample must be added as one 16-bit value so the carry crosses the byte boundary.
      const bytesPerSample = 2;
      const strideBytes = colors * bytesPerSample;
      for (let row = 0; row < numRows; row++) {
        const rowOff = row * bytesPerRow;
        for (let j = strideBytes; j < bytesPerRow; j += bytesPerSample) {
          const cur = (result[rowOff + j] << 8) | result[rowOff + j + 1];
          const prev = (result[rowOff + j - strideBytes] << 8) | result[rowOff + j - strideBytes + 1];
          const sum = (cur + prev) & 0xFFFF;
          result[rowOff + j] = sum >> 8;
          result[rowOff + j + 1] = sum & 0xFF;
        }
      }
    } else if (bpc >= 8) {
      const stride = colors * (bpc / 8);
      for (let row = 0; row < numRows; row++) {
        const rowOff = row * bytesPerRow;
        for (let j = stride; j < bytesPerRow; j++) {
          result[rowOff + j] = (result[rowOff + j] + result[rowOff + j - stride]) & 0xFF;
        }
      }
    } else {
      const mask = (1 << bpc) - 1;
      for (let row = 0; row < numRows; row++) {
        const rowOff = row * bytesPerRow;
        const prevSamples = new Uint8Array(colors);
        let sampleIdx = 0;
        for (let byteIdx = 0; byteIdx < bytesPerRow; byteIdx++) {
          const inByte = data[rowOff + byteIdx];
          let outByte = 0;
          for (let bitPos = 8 - bpc; bitPos >= 0; bitPos -= bpc) {
            const compIdx = sampleIdx % colors;
            const encoded = (inByte >> bitPos) & mask;
            const decoded = (encoded + prevSamples[compIdx]) & mask;
            outByte |= (decoded << bitPos);
            prevSamples[compIdx] = decoded;
            sampleIdx++;
          }
          result[rowOff + byteIdx] = outByte;
        }
      }
    }
    return result;
  }

  if (pred >= 10) {
    const bpp = Math.ceil(colors * bpc / 8);
    return new Uint8Array(decodePNGPredictor(data, bytesPerRow, bpp));
  }

  return data;
}

/**
 * Extract and decompress a stream from an object at the given offset.
 * @param {Uint8Array} pdfBytes
 * @param {number} objOffset
 * @param {ObjectCache|null} [objCache]
 * @param {number} [objNum]
 */
export function extractStream(pdfBytes, objOffset, objCache = null, objNum = -1) {
  const raw = extractRawStreamBytes(
    pdfBytes, objOffset,
    objCache?.encryptionKey ?? null, objCache?.encryptObjNum ?? 0, objCache?.cipherMode ?? 'RC4',
    objNum, objCache,
  );
  if (!raw) return null;
  let { data } = raw;
  const { dictText } = raw;

  // Use dictText (before stream keyword) to avoid matching inline image dicts inside stream content.
  let filterArrayMatch = /\/Filter\s*\[([\s\S]*?)\]/.exec(dictText);
  let filterSingleMatch = /\/Filter\s*\/([^\s/<>[\]]+)/.exec(dictText);
  if (!filterArrayMatch && !filterSingleMatch && objCache) {
    const filterIndirectMatch = /\/Filter\s+(\d+)\s+\d+\s+R/.exec(dictText);
    if (filterIndirectMatch) {
      const filterObjText = objCache.getObjectText(Number(filterIndirectMatch[1]));
      if (filterObjText) {
        const resolved = filterObjText.replace(/^\d+\s+\d+\s+obj\s*/, '').replace(/\s*endobj.*$/, '').trim();
        filterArrayMatch = /^\[([\s\S]*)\]$/.exec(resolved);
        if (!filterArrayMatch) filterSingleMatch = /^\/([^\s/<>[\]]+)/.exec(resolved);
      }
    }
  }
  let filters;
  if (filterArrayMatch) {
    filters = [];
    for (const tm of filterArrayMatch[1].matchAll(/\/([^\s/<>[\]]+)|(\d+)\s+\d+\s+R/g)) {
      if (tm[1]) {
        filters.push(tm[1]);
      } else if (objCache) {
        const refObjText = objCache.getObjectText(Number(tm[2]));
        if (refObjText) {
          const refResolved = refObjText.replace(/^\d+\s+\d+\s+obj\s*/, '').replace(/\s*endobj.*$/, '').trim();
          const refNameMatch = /^\/([^\s/<>[\]]+)/.exec(refResolved);
          if (refNameMatch) filters.push(refNameMatch[1]);
        }
      }
    }
  } else {
    filters = filterSingleMatch ? [filterSingleMatch[1]] : [];
  }

  // Parse DecodeParms for filters that need parameters (e.g. CCITTFaxDecode).
  // Can be a single dict or an array of dicts/nulls matching the filter array.
  /** @type {string[]} */
  const decodeParmsList = [];
  const dpArrayMatch = /\/DecodeParms\s*\[([\s\S]*?)\]/.exec(dictText);
  if (dpArrayMatch) {
    // Array form — walk through and extract each <<...>> dict or null entry
    const dpContent = dpArrayMatch[1];
    let di = 0;
    while (di < dpContent.length) {
      const ch = dpContent[di];
      if (ch === '<' && dpContent[di + 1] === '<') {
        let depth = 0;
        let end = di;
        for (let k = di; k < dpContent.length; k++) {
          if (dpContent[k] === '<' && dpContent[k + 1] === '<') { depth++; k++; } else if (dpContent[k] === '>' && dpContent[k + 1] === '>') {
            depth--;
            k++;
            if (depth === 0) { end = k + 1; break; }
          }
        }
        decodeParmsList.push(dpContent.substring(di, end));
        di = end;
      } else if (ch === 'n' && dpContent.substring(di, di + 4) === 'null') {
        decodeParmsList.push('');
        di += 4;
      } else if (ch >= '0' && ch <= '9' && objCache) {
        const refMatch = /^(\d+)\s+\d+\s+R/.exec(dpContent.substring(di));
        if (refMatch) {
          const dpObjText = objCache.getObjectText(Number(refMatch[1]));
          decodeParmsList.push(dpObjText || '');
          di += refMatch[0].length;
        } else {
          di++;
        }
      } else {
        di++;
      }
    }
  } else {
    const dpStart = dictText.indexOf('/DecodeParms');
    if (dpStart !== -1) {
      const afterDP = dictText.substring(dpStart + 12).trim();
      if (afterDP.startsWith('<<')) {
        let depth = 0;
        let end = 0;
        for (let k = 0; k < afterDP.length; k++) {
          if (afterDP[k] === '<' && afterDP[k + 1] === '<') { depth++; k++; } else if (afterDP[k] === '>' && afterDP[k + 1] === '>') {
            depth--;
            k++;
            if (depth === 0) { end = k + 1; break; }
          }
        }
        if (end > 0) decodeParmsList.push(afterDP.substring(0, end));
      } else if (objCache) {
        const dpRefMatch = /^(\d+)\s+\d+\s+R/.exec(afterDP);
        if (dpRefMatch) {
          const dpObjText = objCache.getObjectText(Number(dpRefMatch[1]));
          if (dpObjText) decodeParmsList.push(dpObjText);
        }
      }
    }
  }

  for (let fi = 0; fi < filters.length; fi++) {
    let filter = filters[fi];
    const dpText = decodeParmsList[fi] || '';
    // PDF spec Annex H defines short filter names for inline images.
    // Many PDFs also use them in regular streams.
    const filterAlias = {
      AHx: 'ASCIIHexDecode',
      A85: 'ASCII85Decode',
      LZW: 'LZWDecode',
      Fl: 'FlateDecode',
      RL: 'RunLengthDecode',
      CCF: 'CCITTFaxDecode',
      DCT: 'DCTDecode',
    };
    if (filterAlias[filter]) filter = filterAlias[filter];
    if (objCache) objCache.filtersUsed.add(filter);

    if (filter === 'FlateDecode') {
      /** @type {{recovered?: boolean}} */
      const inflateMeta = {};
      try {
        data = inflate(data, inflateMeta);
      } catch (e1) {
        try {
          data = inflate(data.slice(0, -1), inflateMeta);
        } catch (e2) {
          // Both attempts failed — try partial recovery for corrupted streams
          data = pakoInflatePartial(data, inflateMeta);
          if (data.length === 0) return null;
        }
      }
      if (inflateMeta.recovered && objCache && objNum >= 0) objCache.recoveredStreamObjs.add(objNum);
      data = applyPredictor(data, dpText, objCache);
    } else if (filter === 'ASCIIHexDecode') {
      const hexStr = new TextDecoder('latin1').decode(data).replace(/\s/g, '');
      const end = hexStr.indexOf('>');
      const cleanHex = end >= 0 ? hexStr.substring(0, end) : hexStr;
      const bytes = new Uint8Array(Math.ceil(cleanHex.length / 2));
      for (let j = 0; j < bytes.length; j++) {
        bytes[j] = parseInt(cleanHex.substring(j * 2, j * 2 + 2) || '0', 16);
      }
      data = bytes;
    } else if (filter === 'CCITTFaxDecode') {
      /** @type {Record<string, any>} */
      const params = {};
      const kVal = resolveIntValue(dpText, 'K', objCache);
      const colVal = resolveIntValue(dpText, 'Columns', objCache);
      const rowVal = resolveIntValue(dpText, 'Rows', objCache);
      if (kVal || /\/K\s/.test(dpText)) params.K = kVal;
      if (colVal) params.Columns = colVal;
      if (rowVal) params.Rows = rowVal;
      if (/\/BlackIs1/.test(dpText)) params.BlackIs1 = resolveBoolValue(dpText, 'BlackIs1', objCache);
      if (/\/EncodedByteAlign/.test(dpText)) params.EncodedByteAlign = resolveBoolValue(dpText, 'EncodedByteAlign', objCache);
      if (/\/EndOfLine/.test(dpText)) params.EndOfLine = resolveBoolValue(dpText, 'EndOfLine', objCache);
      const decoded = decodeCCITTFax(data, params);
      data = new Uint8Array(decoded.buffer);
    } else if (filter === 'ASCII85Decode' || filter === 'A85') {
      const ascii = new TextDecoder('latin1').decode(data);
      const clean = ascii.replace(/\s/g, '');
      const endMarker = clean.indexOf('~>');
      const encoded = endMarker >= 0 ? clean.substring(0, endMarker) : clean;

      // Decode straight into a typed array. Sized for the common case (4 bytes per 5-char group).
      // A 'z' shorthand expands 1 char to 4 bytes, so grow on the rare overflow.
      let output = new Uint8Array(Math.ceil(encoded.length / 5) * 4);
      let outLen = 0;
      let ai = 0;
      while (ai < encoded.length) {
        if (outLen + 4 > output.length) {
          const grown = new Uint8Array(output.length * 2);
          grown.set(output.subarray(0, outLen));
          output = grown;
        }
        if (encoded[ai] === 'z') {
          output[outLen++] = 0;
          output[outLen++] = 0;
          output[outLen++] = 0;
          output[outLen++] = 0;
          ai++;
        } else {
          const groupLen = Math.min(5, encoded.length - ai);
          let val = 0;
          for (let j = 0; j < 5; j++) {
            val = val * 85 + (j < groupLen ? encoded.charCodeAt(ai + j) - 33 : 84);
          }
          // Extract bytes big-endian. Use division instead of bitwise
          // to handle partial groups where val may exceed 2^32.
          const numBytes = groupLen === 5 ? 4 : groupLen - 1;
          if (numBytes > 0) output[outLen++] = Math.floor(val / 16777216) % 256;
          if (numBytes > 1) output[outLen++] = Math.floor(val / 65536) % 256;
          if (numBytes > 2) output[outLen++] = Math.floor(val / 256) % 256;
          if (numBytes > 3) output[outLen++] = val % 256;
          ai += groupLen;
        }
      }
      data = outLen === output.length ? output : output.slice(0, outLen);
    } else if (filter === 'LZWDecode' || filter === 'LZW') {
      data = decodeLZW(data, resolveIntValue(dpText, 'EarlyChange', objCache, 1));
      data = applyPredictor(data, dpText, objCache);
    } else if (filter === 'RunLengthDecode' || filter === 'RL') {
      // Decode into a growable typed array (output size is unknown a priori).
      // Each packet emits at most 128 bytes. Literal runs are bulk-copied and repeats bulk-filled.
      let output = new Uint8Array(Math.max(128, data.length * 2));
      let outLen = 0;
      let pos = 0;
      while (pos < data.length) {
        const len = data[pos++];
        if (len === 128) break; // EOD
        let count;
        let runVal = -1;
        if (len < 128) {
          count = Math.min(len + 1, data.length - pos); // copy len+1 literal bytes
        } else {
          runVal = pos < data.length ? data[pos++] : 0; // repeat the next byte 257-len times
          count = 257 - len;
        }
        if (outLen + count > output.length) {
          let cap = output.length;
          while (cap < outLen + count) cap *= 2;
          const grown = new Uint8Array(cap);
          grown.set(output.subarray(0, outLen));
          output = grown;
        }
        if (runVal < 0) {
          output.set(data.subarray(pos, pos + count), outLen);
          pos += count;
        } else {
          output.fill(runVal, outLen, outLen + count);
        }
        outLen += count;
      }
      data = outLen === output.length ? output : output.slice(0, outLen);
    } else if (filter === 'JBIG2Decode') {
      let globals = null;
      if (objCache) {
        const globalsMatch = /\/JBIG2Globals\s+(\d+)\s+\d+\s+R/.exec(dpText);
        if (globalsMatch) {
          globals = objCache.getStreamBytes(Number(globalsMatch[1]));
          if (!globals) {
            console.warn(`extractStream: JBIG2Globals stream ${globalsMatch[1]} could not be decoded synchronously`);
          }
        }
      }
      try {
        data = decodeJBIG2(data, globals);
      } catch (e) {
        console.warn(`extractStream: JBIG2 decode failed: ${e && e.message}`);
        data = null;
      }
    } else if (filter !== 'DCTDecode' && filter !== 'JPXDecode') {
      // Unrecognized filter — pass through raw data but track it
      if (objCache) objCache.unsupportedFilters.add(filter);
    }
    // DCTDecode and JPXDecode pass through raw data (decoded downstream)
  }

  return data;
}

/**
 * Read a number array from the top level of a Form XObject dict.
 * A value nested deeper, such as a shading pattern's /Matrix in its /Resources, is ignored.
 * @param {string} objText - the form or appearance dict text
 * @param {string} key - `Matrix` or `BBox`
 * @param {number} length - the number of entries the key takes
 * @param {ObjectCache|null} objCache - resolves an indirect value
 * @returns {?number[]}
 */
function formTopLevelNumbers(objText, key, length, objCache) {
  for (let i = 0, depth = 0; i < objText.length - 1; i++) {
    const c2 = objText[i] + objText[i + 1];
    if (c2 === '<<') {
      depth += 1;
      i += 1;
    } else if (c2 === '>>') {
      depth -= 1;
      i += 1;
    } else if (depth === 1 && objText.startsWith(`/${key}`, i)) {
      const parsed = resolveNumArray(objText.slice(i), key, objCache, null);
      return parsed && parsed.length === length && parsed.every((n) => Number.isFinite(n)) ? parsed : null;
    }
  }
  return null;
}

/**
 * Read a Form XObject's own /Matrix.
 * @param {string} objText - the form or appearance dict text
 * @param {ObjectCache|null} [objCache] - resolves an indirect /Matrix value
 * @returns {number[]} the parsed matrix, or `[1, 0, 0, 1, 0, 0]` when absent
 */
export function parseFormMatrix(objText, objCache = null) {
  return formTopLevelNumbers(objText, 'Matrix', 6, objCache) || [1, 0, 0, 1, 0, 0];
}

/**
 * Read a Form XObject's own /BBox.
 * @param {string} objText - the form dict text
 * @param {ObjectCache|null} [objCache] - resolves an indirect /BBox value
 * @returns {?[number, number, number, number]} `[x0, y0, x1, y1]` with `x0 <= x1` and `y0 <= y1`, or null when absent or unreadable
 */
export function parseFormBBox(objText, objCache = null) {
  const v = formTopLevelNumbers(objText, 'BBox', 4, objCache);
  return v ? [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])] : null;
}

/**
 * Find Form XObjects in a container's Resources dictionary.
 * Shared by parsePdfDoc and parsePdfPaths.
 * @param {string} containerObjText
 * @param {ObjectCache} objCache
 * @param {Map<string, number>} [imagesOut] - When given, also filled with the container's image XObjects as name -> object number.
 */
export function findFormXObjects(containerObjText, objCache, imagesOut) {
  const forms = new Map();

  let resourcesText = containerObjText;
  const resRefMatch = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(containerObjText);
  if (resRefMatch) {
    const resObj = objCache.getObjectText(Number(resRefMatch[1]));
    if (resObj) resourcesText = resObj;
  } else {
    const resInlineIdx = containerObjText.indexOf('/Resources');
    if (resInlineIdx !== -1) {
      const afterRes = containerObjText.substring(resInlineIdx + 10).trim();
      if (afterRes.startsWith('<<')) {
        const resDictText = extractDict(
          containerObjText,
          resInlineIdx + 10 + containerObjText.substring(resInlineIdx + 10).indexOf('<<'),
        );
        if (resDictText) resourcesText = resDictText;
      }
    }
  }

  const xobjStart = resourcesText.indexOf('/XObject');
  if (xobjStart === -1) return forms;

  let xobjDictText;
  const afterXObj = resourcesText.substring(xobjStart + 8).trim();
  if (afterXObj.startsWith('<<')) {
    xobjDictText = extractDict(
      resourcesText,
      xobjStart + 8 + resourcesText.substring(xobjStart + 8).indexOf('<<'),
    );
  } else {
    const xobjRefMatch = /^(\d+)\s+\d+\s+R/.exec(afterXObj);
    if (xobjRefMatch) {
      const xObj = objCache.getObjectText(Number(xobjRefMatch[1]));
      if (xObj) xobjDictText = xObj;
    }
  }
  if (!xobjDictText) return forms;

  const entryRegex = /\/([^\s/]+)\s+(\d+)\s+\d+\s+R/g;
  for (const entry of xobjDictText.matchAll(entryRegex)) {
    const tag = entry[1];
    const objNum = Number(entry[2]);
    const entryObjText = objCache.getObjectText(objNum);
    if (!entryObjText) continue;
    if (/\/Subtype\s*\/Form/.test(entryObjText)) {
      forms.set(tag, { objNum });
    } else if (imagesOut && /\/Subtype\s*\/Image/.test(entryObjText)) {
      imagesOut.set(tag, objNum);
    }
  }

  return forms;
}

// These caches go stale if a PDF's bytes are modified in place.
/** @type {WeakMap<Uint8Array, ?number>} */
const rootObjNumCache = new WeakMap();
/** @type {WeakMap<Uint8Array, ?number>} */
const infoObjNumCache = new WeakMap();

/**
 * Find the /Root (Catalog) object number from the PDF trailer.
 * @param {Uint8Array} pdfBytes
 */
export function findRootObjNum(pdfBytes) {
  const hit = rootObjNumCache.get(pdfBytes);
  if (hit !== undefined || rootObjNumCache.has(pdfBytes)) return hit ?? null;
  const found = findRootObjNumUncached(pdfBytes);
  rootObjNumCache.set(pdfBytes, found);
  return found;
}

/**
 * @param {Uint8Array} pdfBytes
 */
function findRootObjNumUncached(pdfBytes) {
  const len = pdfBytes.length;
  const startxrefIdx = byteLastIndexOf(pdfBytes, 'startxref');
  if (startxrefIdx === -1) return null;

  const trailerIdx = byteLastIndexOf(pdfBytes, 'trailer', startxrefIdx);
  if (trailerIdx !== -1) {
    const trailerText = bytesToLatin1(pdfBytes, trailerIdx, startxrefIdx);
    const rootMatch = /\/Root\s+(\d+)\s+\d+\s+R/.exec(trailerText);
    if (rootMatch) return Number(rootMatch[1]);
  }

  // Parse digits after "startxref" to locate the xref dict (xref-stream form).
  let p = startxrefIdx + 9;
  while (p < len && isPdfWhitespace(pdfBytes[p])) p++;
  if (p < len && isAsciiDigit(pdfBytes[p])) {
    let xrefOffset = 0;
    while (p < len && isAsciiDigit(pdfBytes[p])) {
      xrefOffset = xrefOffset * 10 + (pdfBytes[p] - 0x30);
      p++;
    }
    if (xrefOffset < len) {
      const headerOff = byteIndexOf(pdfBytes, '%PDF');
      const adjusted = xrefOffset + (headerOff > 0 ? headerOff : 0);
      const headerEnd = Math.min(adjusted + 200, len);
      let dictStart = -1;
      for (let i = adjusted; i < headerEnd - 1; i++) {
        if (pdfBytes[i] === 0x3C && pdfBytes[i + 1] === 0x3C) { dictStart = i; break; }
      }
      if (dictStart !== -1) {
        const dictText = extractDictFromBytes(pdfBytes, dictStart);
        const rootMatch = /\/Root\s+(\d+)\s+\d+\s+R/.exec(dictText);
        if (rootMatch) return Number(rootMatch[1]);
      }
    }
  }

  let searchIdx = 0;
  while (true) {
    const tIdx = byteIndexOf(pdfBytes, 'trailer', searchIdx);
    if (tIdx === -1) break;
    const trailerText = bytesToLatin1(pdfBytes, tIdx, Math.min(tIdx + 500, len));
    const rootMatch = /\/Root\s+(\d+)\s+\d+\s+R/.exec(trailerText);
    if (rootMatch) return Number(rootMatch[1]);
    searchIdx = tIdx + 7;
  }

  return null;
}

/**
 * Find the /Encrypt entry in a PDF's trailers, newest first.
 * @param {Uint8Array} pdfBytes
 * @returns {?{ objNum: number, pos: number, dictPos: number }} Object number (0 if inline), /Encrypt byte offset, and inline dictionary offset (-1 if indirect), or null if unencrypted.
 */
export function findEncryptEntry(pdfBytes) {
  const len = pdfBytes.length;
  const entryAt = (/** @type {number} */ pos) => {
    const m = /^\/Encrypt(?:[\s\0]*(<<)|[\s\0]+(\d+)[\s\0]+\d+[\s\0]+R)/.exec(bytesToLatin1(pdfBytes, pos, Math.min(pos + 64, len)));
    if (!m) return null;
    return m[1] ? { objNum: 0, pos, dictPos: pos + m[0].length - 2 } : { objNum: Number(m[2]), pos, dictPos: -1 };
  };

  const headerAdjust = Math.max(0, byteIndexOf(pdfBytes, '%PDF'));
  const visited = new Set();
  let offset = -1;
  try { offset = findXrefOffset(pdfBytes); } catch { /* No trailer to follow. */ }
  while (offset >= 0 && offset < len && !visited.has(offset)) {
    visited.add(offset);
    let start = offset;
    while (start < len && isPdfWhitespace(pdfBytes[start])) start++;
    const dictFrom = matchesObjHeader(pdfBytes, start) ? start : byteIndexOf(pdfBytes, 'trailer', start);
    const dictPos = dictFrom === -1 ? -1 : byteIndexOf(pdfBytes, '<<', dictFrom);
    if (dictPos === -1) break;
    const dict = extractDictFromBytes(pdfBytes, dictPos);
    const keyIdx = findTopLevelKeyIndex(dict.slice(2, -2), '/Encrypt');
    const entry = keyIdx === -1 ? null : entryAt(dictPos + 2 + keyIdx);
    if (entry) return entry;
    const prev = Number(/\/Prev\s+(\d+)/.exec(dict)?.[1] ?? 0);
    // Skip the fallback scan below once the trailer chain ends cleanly, since an uncompressed attached PDF can contain /Encrypt.
    if (prev === 0) return null;
    offset = prev + headerAdjust;
  }

  for (let pos = byteLastIndexOf(pdfBytes, '/Encrypt'); pos !== -1; pos = pos > 0 ? byteLastIndexOf(pdfBytes, '/Encrypt', pos - 1) : -1) {
    const entry = entryAt(pos);
    if (entry) return entry;
  }
  return null;
}

/**
 * Find the /Info (document information dictionary) object number from the PDF trailer.
 * @param {Uint8Array} pdfBytes
 * @returns {number|null}
 */
export function findInfoObjNum(pdfBytes) {
  const hit = infoObjNumCache.get(pdfBytes);
  if (hit !== undefined || infoObjNumCache.has(pdfBytes)) return hit ?? null;
  const found = findInfoObjNumUncached(pdfBytes);
  infoObjNumCache.set(pdfBytes, found);
  return found;
}

/**
 * @param {Uint8Array} pdfBytes
 * @returns {number|null}
 */
function findInfoObjNumUncached(pdfBytes) {
  const len = pdfBytes.length;
  const startxrefIdx = byteLastIndexOf(pdfBytes, 'startxref');
  if (startxrefIdx === -1) return null;

  const trailerIdx = byteLastIndexOf(pdfBytes, 'trailer', startxrefIdx);
  if (trailerIdx !== -1) {
    const trailerText = bytesToLatin1(pdfBytes, trailerIdx, startxrefIdx);
    const m = /\/Info\s+(\d+)\s+\d+\s+R/.exec(trailerText);
    if (m) return Number(m[1]);
  }

  // xref-stream form: the /Info ref lives in the xref-stream dictionary at the `startxref` offset.
  let p = startxrefIdx + 9;
  while (p < len && isPdfWhitespace(pdfBytes[p])) p++;
  if (p < len && isAsciiDigit(pdfBytes[p])) {
    let xrefOffset = 0;
    while (p < len && isAsciiDigit(pdfBytes[p])) { xrefOffset = xrefOffset * 10 + (pdfBytes[p] - 0x30); p++; }
    if (xrefOffset < len) {
      const headerOff = byteIndexOf(pdfBytes, '%PDF');
      const adjusted = xrefOffset + (headerOff > 0 ? headerOff : 0);
      const headerEnd = Math.min(adjusted + 200, len);
      let dictStart = -1;
      for (let i = adjusted; i < headerEnd - 1; i++) {
        if (pdfBytes[i] === 0x3C && pdfBytes[i + 1] === 0x3C) { dictStart = i; break; }
      }
      if (dictStart !== -1) {
        const dictText = extractDictFromBytes(pdfBytes, dictStart);
        const m = /\/Info\s+(\d+)\s+\d+\s+R/.exec(dictText);
        if (m) return Number(m[1]);
      }
    }
  }

  let searchIdx = 0;
  while (true) {
    const tIdx = byteIndexOf(pdfBytes, 'trailer', searchIdx);
    if (tIdx === -1) break;
    const trailerText = bytesToLatin1(pdfBytes, tIdx, Math.min(tIdx + 500, len));
    const m = /\/Info\s+(\d+)\s+\d+\s+R/.exec(trailerText);
    if (m) return Number(m[1]);
    searchIdx = tIdx + 7;
  }

  return null;
}

/**
 * Resolve the catalog's top-level `/Pages` page-tree-root reference.
 * @param {string} catalogText
 * @returns {RegExpExecArray|null}
 */
function matchPagesRootRef(catalogText) {
  const dictStart = catalogText.indexOf('<<');
  if (dictStart < 0) return null;
  // A Catalog's /Names dict can hold its own /Pages name tree distinct from the page-tree root,
  // so resolve /Pages at the catalog's top level only.
  const body = extractDict(catalogText, dictStart).slice(2, -2);
  const idx = findTopLevelKeyIndex(body, '/Pages');
  if (idx < 0) return null;
  return /^\/Pages\s+(\d+)\s+\d+\s+R/.exec(body.slice(idx));
}

/**
 * Find the Catalog object and extract the /Pages reference.
 * @param {ObjectCache} objCache
 */
function findCatalogAndPages(objCache) {
  const catalogObjNum = findRootObjNum(objCache.pdfBytes);
  if (!catalogObjNum) throw new Error('Could not find PDF Catalog');

  const catalogText = objCache.getObjectText(catalogObjNum);
  if (!catalogText) throw new Error('Could not read Catalog object');

  const pagesRefMatch = matchPagesRootRef(catalogText);
  if (pagesRefMatch) return { catalogObjNum, pagesRefMatch };

  // The named Catalog had no /Pages reference.
  // Force any deferred xref repair so the search for an alternate Catalog below iterates the complete object set.
  objCache.ensureXrefRepaired();
  for (const objNumStr of Object.keys(objCache.xrefEntries)) {
    const objNum = Number(objNumStr);
    if (objNum === catalogObjNum) continue;
    const t = objCache.getObjectText(objNum);
    if (t && /\/Type\s*\/Catalog/.test(t)) {
      const m = matchPagesRootRef(t);
      if (m) return { catalogObjNum: objNum, pagesRefMatch: m };
    }
  }

  throw new Error('Could not find /Pages reference in Catalog');
}

/**
 * Extract the contents of the /Kids array from a /Pages tree node.
 *
 * @param {string} objText
 * @param {ObjectCache} objCache
 */
function getKidsArrayContent(objText, objCache) {
  const kidsKeyIdx = objText.indexOf('/Kids');
  if (kidsKeyIdx < 0) return null;
  const after = objText.substring(kidsKeyIdx + 5);
  const wsMatch = /^\s*/.exec(after);
  const leadWs = wsMatch ? wsMatch[0].length : 0;
  const firstChar = after.charAt(leadWs);
  let arrText = null;
  let bracketStart = -1;
  if (firstChar === '[') {
    arrText = objText;
    bracketStart = kidsKeyIdx + 5 + leadWs;
  } else {
    const refMatch = /^(\d+)\s+\d+\s+R/.exec(after.substring(leadWs));
    if (!refMatch) return null;
    const kidsObjText = objCache.getObjectText(Number(refMatch[1]));
    if (!kidsObjText) return null;
    arrText = kidsObjText;
    bracketStart = kidsObjText.indexOf('[');
    if (bracketStart < 0) return null;
  }
  let depth = 1;
  let ki = bracketStart + 1;
  while (ki < arrText.length && depth > 0) {
    if (arrText[ki] === '[') depth++;
    else if (arrText[ki] === ']') depth--;
    if (depth > 0) ki++;
  }
  return arrText.substring(bracketStart + 1, ki);
}

/**
 * Recursively collect leaf Page objects from the page tree.
 * @param {number} objNum
 * @param {ObjectCache} objCache
 * @param {number[]} inheritedMediaBox
 * @param {number[]|null} inheritedCropBox
 * @param {number} inheritedRotate
 * @param {string} inheritedResources
 * @param {Array<{ objNum: number, objText: string, mediaBox: number[], cropBox: number[]|null, rotate: number }>} pages
 * @param {Set<number>} [ancestors]
 */
function collectPages(objNum, objCache, inheritedMediaBox, inheritedCropBox, inheritedRotate, inheritedResources, pages, ancestors = new Set()) {
  if (ancestors.has(objNum)) {
    console.warn(`collectPages: skipping page-tree ref ${objNum} — it refers back to a node above it`);
    return;
  }
  const objText = objCache.getObjectText(objNum);
  if (!objText) {
    console.warn(`collectPages: skipping page-tree ref ${objNum} — object not found, document may be truncated`);
    return;
  }

  // resolveNumArray covers the inline, whole-value-ref, and ref-element forms alike.
  const mbArr = resolveNumArray(objText, 'MediaBox', objCache, null);
  const mediaBox = mbArr && mbArr.length === 4 ? mbArr : inheritedMediaBox;

  const cbArr = resolveNumArray(objText, 'CropBox', objCache, null);
  const cropBoxResolved = cbArr && cbArr.length === 4 ? cbArr : inheritedCropBox;

  const hasRotate = /\/Rotate\s/.test(objText);
  const rotate = hasRotate ? ((resolveIntValue(objText, 'Rotate', objCache) % 360) + 360) % 360 : inheritedRotate;

  // A page's /Resources can hold a copy of the /Pages dict, /Kids and /Resources included, so the node's kind, kids and resources come from its own top-level keys.
  const nodeKeys = scopeDictKeys(objText);

  let resources = inheritedResources;
  const ownResources = nodeKeys.keyText('Resources');
  const resInlineMatch = /\/Resources\s*<</.exec(ownResources);
  const resRefMatch = /\/Resources\s+\d+\s+\d+\s+R/.exec(ownResources);
  // The form that comes first is the node's own value, since a reference further in sits inside an inline dict.
  if (resRefMatch && (!resInlineMatch || resRefMatch.index < resInlineMatch.index)) {
    resources = resRefMatch[0];
  } else if (resInlineMatch) {
    resources = `/Resources${extractDict(ownResources, resInlineMatch.index + resInlineMatch[0].length - 2)}`;
  }

  const nodeType = resolveNameValue(nodeKeys.keyText('Type'), 'Type', objCache);
  if (nodeType === 'Pages' || (nodeType !== 'Page' && nodeKeys.has('Kids'))) {
    const kidsContent = getKidsArrayContent(nodeKeys.keyText('Kids'), objCache);
    if (kidsContent === null) return;
    ancestors.add(objNum);

    if (/<</.test(kidsContent)) {
      let pos = 0;
      while (pos < kidsContent.length) {
        const dictIdx = kidsContent.indexOf('<<', pos);
        const refMatch = /(\d+)\s+\d+\s+R/.exec(kidsContent.substring(pos, dictIdx >= 0 ? dictIdx : undefined));
        if (refMatch && (dictIdx < 0 || pos + refMatch.index < dictIdx)) {
          collectPages(Number(refMatch[1]), objCache, mediaBox, cropBoxResolved, rotate, resources, pages, ancestors);
          pos += refMatch.index + refMatch[0].length;
        } else if (dictIdx >= 0) {
          const inlineDict = extractDict(kidsContent, dictIdx);
          let finalObjText = inlineDict;
          if (!/\/Resources/.test(finalObjText) && resources) {
            const lastClose = finalObjText.lastIndexOf('>>');
            if (lastClose >= 0) {
              finalObjText = finalObjText.substring(0, lastClose) + resources + finalObjText.substring(lastClose);
            }
          }
          const inlineMbArr = resolveNumArray(finalObjText, 'MediaBox', objCache, null);
          const inlineMediaBox = inlineMbArr && inlineMbArr.length === 4 ? inlineMbArr : mediaBox;
          const inlineCbArr = resolveNumArray(finalObjText, 'CropBox', objCache, null);
          let inlineCropBox = inlineCbArr && inlineCbArr.length === 4 ? inlineCbArr : cropBoxResolved;
          if (inlineCropBox && (inlineCropBox[0] < inlineMediaBox[0] || inlineCropBox[1] < inlineMediaBox[1]
            || inlineCropBox[2] > inlineMediaBox[2] || inlineCropBox[3] > inlineMediaBox[3])) {
            inlineCropBox = [
              Math.max(inlineCropBox[0], inlineMediaBox[0]),
              Math.max(inlineCropBox[1], inlineMediaBox[1]),
              Math.min(inlineCropBox[2], inlineMediaBox[2]),
              Math.min(inlineCropBox[3], inlineMediaBox[3]),
            ];
          }
          const inlineHasRot = /\/Rotate\s/.test(finalObjText);
          const inlineRotate = inlineHasRot ? ((resolveIntValue(finalObjText, 'Rotate', objCache) % 360) + 360) % 360 : rotate;
          pages.push({
            objNum: -1, objText: finalObjText, mediaBox: inlineMediaBox, cropBox: inlineCropBox, rotate: inlineRotate,
          });
          pos = dictIdx + inlineDict.length;
        } else {
          break;
        }
      }
    } else {
      const kidRefs = [...kidsContent.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => Number(m[1]));
      for (const kidNum of kidRefs) {
        collectPages(kidNum, objCache, mediaBox, cropBoxResolved, rotate, resources, pages, ancestors);
      }
    }
    ancestors.delete(objNum);
  } else {
    let finalObjText = objText;
    if (!resInlineMatch && !resRefMatch && resources) {
      const lastClose = finalObjText.lastIndexOf('>>');
      if (lastClose >= 0) {
        finalObjText = finalObjText.substring(0, lastClose) + resources + finalObjText.substring(lastClose);
      }
    }

    let cropBox = cropBoxResolved;
    if (cropBox && (cropBox[0] < mediaBox[0] || cropBox[1] < mediaBox[1]
      || cropBox[2] > mediaBox[2] || cropBox[3] > mediaBox[3])) {
      cropBox = [
        Math.max(cropBox[0], mediaBox[0]),
        Math.max(cropBox[1], mediaBox[1]),
        Math.min(cropBox[2], mediaBox[2]),
        Math.min(cropBox[3], mediaBox[3]),
      ];
    }
    pages.push({
      objNum, objText: finalObjText, mediaBox, cropBox, rotate,
    });
  }
}

/**
 * Traverse PDF page tree and return ordered page objects with inherited MediaBox.
 * @param {ObjectCache} objCache
 */
export function getPageObjects(objCache) {
  const { pagesRefMatch } = findCatalogAndPages(objCache);
  /** @type {Array<{objNum: number, objText: string, mediaBox: number[], cropBox: number[]|null, rotate: number}>} */
  const pages = [];
  const pagesRootObjNum = Number(pagesRefMatch[1]);
  collectPages(pagesRootObjNum, objCache, [0, 0, 612, 792], null, 0, '', pages);
  // Recover orphan /Type/Page objects parented directly at the pages root, since producers occasionally append a page without updating /Kids.
  // Orphans parented at intermediate /Pages nodes are excluded because those are usually deliberately unlinked old pages.
  // Recovery is gated on the /Kids walk under-delivering the declared /Count because even a self-consistent tree can carry stale root-parented orphans that must not be re-included.
  const pagesRootText = objCache.getObjectText(pagesRootObjNum) || '';
  const declared = resolveIntValue(pagesRootText, 'Count', objCache, -1);
  const declaredCount = declared >= 0 ? declared : null;
  if (declaredCount !== null && pages.length >= declaredCount) return pages;
  // The /Kids walk under-delivered. Force any deferred xref repair so the orphan scan below sees the complete object set.
  // A missing page can be an object absent from the xref as parsed.
  objCache.ensureXrefRepaired();
  const collectedObjNums = new Set(pages.map((p) => p.objNum).filter((n) => n > 0));
  for (const objNumStr of Object.keys(objCache.xrefEntries)) {
    const objNum = Number(objNumStr);
    if (collectedObjNums.has(objNum)) continue;
    const text = objCache.getObjectText(objNum);
    if (!text || !/\/Type\s*\/Page\b(?!s)/.test(text)) continue;
    const parentMatch = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(text);
    if (!parentMatch || Number(parentMatch[1]) !== pagesRootObjNum) continue;
    collectPages(objNum, objCache, [0, 0, 612, 792], null, 0, '', pages);
  }
  if (declaredCount !== null && pages.length < declaredCount) {
    console.warn(`getPageObjects: page tree declares /Count ${declaredCount} but only ${pages.length} page object(s) resolved (${declaredCount - pages.length} missing). Truncated or corrupt PDF.`);
  }
  return pages;
}

/**
 * Recursively collect all object numbers in the page tree.
 * @param {number} objNum
 * @param {ObjectCache} objCache
 * @param {Set<number>} nodeSet
 */
function collectPageTreeNodes(objNum, objCache, nodeSet) {
  const objText = objCache.getObjectText(objNum);
  if (!objText) return;
  const nodeKeys = scopeDictKeys(objText);
  const nodeType = resolveNameValue(nodeKeys.keyText('Type'), 'Type', objCache);
  if (nodeType === 'Pages' || (nodeType !== 'Page' && nodeKeys.has('Kids'))) {
    let kidsContent = getKidsArrayContent(nodeKeys.keyText('Kids'), objCache);
    if (kidsContent === null) return;
    // A page dict written inline in /Kids holds refs (/Contents, /Parent) that are not page-tree nodes.
    for (let at = kidsContent.indexOf('<<'); at !== -1; at = kidsContent.indexOf('<<', at)) {
      kidsContent = kidsContent.slice(0, at) + kidsContent.slice(at + extractDict(kidsContent, at).length);
    }
    const kidRefs = [...kidsContent.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => Number(m[1]));
    for (const kidNum of kidRefs) {
      if (nodeSet.has(kidNum)) continue;
      nodeSet.add(kidNum);
      collectPageTreeNodes(kidNum, objCache, nodeSet);
    }
  }
}

/**
 * Traverse the page tree and collect all object numbers that are part of it.
 * @param {ObjectCache} objCache
 */
export function collectPageTreeObjNums(objCache) {
  const { catalogObjNum, pagesRefMatch } = findCatalogAndPages(objCache);
  const pagesRootObjNum = Number(pagesRefMatch[1]);
  /** @type {Set<number>} */
  const pageTreeObjNums = new Set([catalogObjNum, pagesRootObjNum]);
  collectPageTreeNodes(pagesRootObjNum, objCache, pageTreeObjNums);
  return { catalogObjNum, pagesRootObjNum, pageTreeObjNums };
}

/**
 * Get the content stream text for a page (handles single or array of content streams).
 * @param {string} pageObjText
 * @param {ObjectCache} objCache
 */
export function getPageContentStream(pageObjText, objCache) {
  const parts = getPageContentStreams(pageObjText, objCache);
  return parts && parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Get the content streams for a page as an array (one entry per stream in /Contents).
 * Also records per-stream partial-recovery flags in `objCache.lastContentStreamsRecovered`,
 * index-aligned with the returned array.
 * @param {string} pageObjText
 * @param {ObjectCache} objCache
 */
export function getPageContentStreams(pageObjText, objCache) {
  const contentsArrayMatch = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageObjText);
  const contentsSingleMatch = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageObjText);
  objCache.lastContentStreamsRecovered = [];

  if (contentsArrayMatch) {
    const refs = [...contentsArrayMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => Number(m[1]));
    const parts = [];
    for (const ref of refs) {
      let bytes;
      try {
        bytes = objCache.getStreamBytes(ref);
      } catch (e) {
        console.warn(`getPageContentStreams: skipping corrupt content stream obj ${ref}: ${e.message}`);
        continue;
      }
      if (bytes) {
        parts.push(bytesToLatin1(bytes));
        objCache.lastContentStreamsRecovered.push(objCache.recoveredStreamObjs.has(ref));
      } else console.warn(`getPageContentStreams: content stream obj ${ref} decoded to no bytes; page content may be incomplete`);
    }
    return parts.length > 0 ? parts : null;
  } if (contentsSingleMatch) {
    const objNum = Number(contentsSingleMatch[1]);
    const objText = objCache.getObjectText(objNum);
    if (objText) {
      const arrayContentMatch = /^\s*\[([\s\S]*)\]\s*$/.exec(objText);
      if (arrayContentMatch) {
        const refs = [...arrayContentMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => Number(m[1]));
        const parts = [];
        for (const ref of refs) {
          const bytes = objCache.getStreamBytes(ref);
          if (bytes) {
            parts.push(bytesToLatin1(bytes));
            objCache.lastContentStreamsRecovered.push(objCache.recoveredStreamObjs.has(ref));
          }
        }
        return parts.length > 0 ? parts : null;
      }
    }
    const bytes = objCache.getStreamBytes(objNum);
    if (!bytes) return null;
    objCache.lastContentStreamsRecovered = [objCache.recoveredStreamObjs.has(objNum)];
    return [bytesToLatin1(bytes)];
  }

  return null;
}

/**
 * @typedef {(
 *   { type: 'number', value: number } |
 *   { type: 'name', value: string } |
 *   { type: 'string', value: string } |
 *   { type: 'hexstring', value: string } |
 *   { type: 'array', value: Array<{ type: string, value: any }> } |
 *   { type: 'dict', value: string } |
 *   { type: 'operator', value: string } |
 *   { type: 'inlineImage', value: { dictText: string, imageData: string } }
 * )} PDFToken
 */

/**
 * Whether an /OCG or /OCMD object is hidden, given the set of OFF OCG object numbers.
 * Resolves /OCMD membership policy (AnyOn/AllOn/AnyOff/AllOff).
 *
 * @param {number} ocObjNum - Object number of an /OCG or /OCMD dict
 * @param {Set<number>} offOCGs - Set of OCG object numbers that are OFF
 * @param {ObjectCache} objCache - PDF object cache
 * @returns {boolean}
 */
export function isOCObjHidden(ocObjNum, offOCGs, objCache) {
  if (offOCGs.size === 0) return false;
  const ocText = objCache.getObjectText(ocObjNum);
  if (!ocText) return false;
  if (/\/Type\s*\/OCG/.test(ocText)) return offOCGs.has(ocObjNum);
  if (/\/Type\s*\/OCMD/.test(ocText)) return ocmdTextHidden(ocText, offOCGs, objCache);
  return false;
}

/**
 * Evaluate an OCMD dict's /OCGs membership against the OFF set under its /P policy.
 * @param {string} ocText - The OCMD dict text.
 * @param {Set<number>} offOCGs
 * @param {ObjectCache} objCache
 * @returns {boolean}
 */
function ocmdTextHidden(ocText, offOCGs, objCache) {
  const arrayContent = resolveArrayValue(ocText, 'OCGs', objCache);
  if (arrayContent == null) {
    const singleRef = /\/OCGs\s+(\d+)\s+\d+\s+R/.exec(ocText);
    return singleRef ? offOCGs.has(Number(singleRef[1])) : false;
  }
  const refs = [...arrayContent.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => Number(m[1]));
  const policy = resolveNameValue(ocText, 'P', objCache) || 'AnyOn';
  if (policy === 'AnyOn') return refs.every((r) => offOCGs.has(r));
  if (policy === 'AllOn') return refs.some((r) => offOCGs.has(r));
  if (policy === 'AnyOff') return !refs.some((r) => offOCGs.has(r));
  if (policy === 'AllOff') return !refs.every((r) => offOCGs.has(r));
  return false;
}

/**
 * Whether a Form XObject is hidden by an /OC entry directly on its dict.
 *
 * @param {string} formObjText - The form XObject dictionary text
 * @param {Set<number>} offOCGs - Set of OCG object numbers that are OFF
 * @param {ObjectCache} objCache - PDF object cache
 * @returns {boolean}
 */
export function isFormOCHidden(formObjText, offOCGs, objCache) {
  if (offOCGs.size === 0) return false;
  const ocMatch = /\/OC\s+(\d+)\s+\d+\s+R/.exec(formObjText);
  if (ocMatch) return isOCObjHidden(Number(ocMatch[1]), offOCGs, objCache);
  // An OCG must be indirect to appear in the OFF set, so only an inline OCMD is meaningful here.
  const inline = resolveDictValue(formObjText, 'OC', objCache);
  if (inline && /\/Type\s*\/OCMD/.test(inline)) return ocmdTextHidden(inline, offOCGs, objCache);
  return false;
}

/**
 * Build the set of /Resources/Properties names whose OCG/OCMD is currently OFF.
 * Content wrapped in `/OC /<name> BDC ... EMC` for such a name must not be painted.
 *
 * @param {string} resourceOwnerText - Page or Form XObject dict text
 * @param {ObjectCache} objCache - PDF object cache
 * @param {Set<number>} offOCGs - Set of OCG object numbers that are OFF
 * @returns {Set<string>}
 */
export function parseHiddenOCMCNames(resourceOwnerText, objCache, offOCGs) {
  /** @type {Set<string>} */
  const hidden = new Set();
  if (offOCGs.size === 0) return hidden;

  let resourcesText = resourceOwnerText;
  const resRefMatch = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(resourceOwnerText);
  if (resRefMatch) {
    const resObj = objCache.getObjectText(Number(resRefMatch[1]));
    if (resObj) resourcesText = resObj;
  }
  const propStart = resourcesText.indexOf('/Properties');
  if (propStart === -1) return hidden;
  let propDictText;
  const afterProp = resourcesText.substring(propStart + 11).trim();
  if (afterProp.startsWith('<<')) {
    propDictText = extractDict(resourcesText, propStart + 11 + resourcesText.substring(propStart + 11).indexOf('<<'));
  } else {
    const refMatch = /^(\d+)\s+\d+\s+R/.exec(afterProp);
    if (refMatch) propDictText = objCache.getObjectText(Number(refMatch[1]));
  }
  if (!propDictText) return hidden;
  const propBody = propDictText.trim().startsWith('<<') ? propDictText.trim().slice(2, -2) : propDictText;
  for (const e of parseDictEntries(propBody)) {
    const v = e.valueText.trim();
    const refM = /^(\d+)\s+\d+\s+R$/.exec(v);
    if (refM) {
      if (isOCObjHidden(Number(refM[1]), offOCGs, objCache)) hidden.add(e.name);
    } else if (v.startsWith('<<') && /\/Type\s*\/OCMD/.test(v) && ocmdTextHidden(v, offOCGs, objCache)) {
      hidden.add(e.name);
    }
  }
  return hidden;
}
