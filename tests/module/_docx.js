import { BlobReader, TextWriter, ZipReader } from '../../lib/zip.js/index.js';

/**
 * Read one part of an exported `.docx` or `.xlsx` as text.
 * @param {ArrayBuffer} docxData
 * @param {string} path - The part's path in the package, such as `word/styles.xml`.
 * @returns {Promise<?string>} Null when the package has no such part.
 */
export async function docxPart(docxData, path) {
  const reader = new ZipReader(new BlobReader(new Blob([docxData])));
  const entry = (await reader.getEntries()).find((e) => e.filename === path);
  const text = entry?.getData ? await entry.getData(new TextWriter()) : null;
  await reader.close();
  return text;
}
