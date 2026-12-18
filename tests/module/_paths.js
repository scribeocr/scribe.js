// Resolves the test-asset and Tesseract trained-data paths for whichever
// environment the test is running in. In the browser, scribe.importFiles
// fetches URLs relative to the dev-server origin; in Node, scribe's
// wrapFilesNode takes absolute filesystem paths.
const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

/** @type {string} */
let ASSETS_PATH;
/** @type {string} */
let LANG_PATH;

if (isNode) {
  // Use fileURLToPath so the result is a clean OS-native filesystem path
  // (avoids the leading-slash quirk of `new URL(...).pathname` on Windows).
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const dirname = path.dirname(fileURLToPath(import.meta.url));
  ASSETS_PATH = path.resolve(dirname, '../test-assets');
  LANG_PATH = path.resolve(dirname, '../test-lang-data');
} else {
  ASSETS_PATH = '/tests/test-assets';
  LANG_PATH = '/tests/test-lang-data';
}

export { ASSETS_PATH, LANG_PATH };

/**
 * Read the raw bytes of a test asset in Node or the browser.
 * @param {string} assetPath
 * @returns {Promise<Uint8Array>}
 */
export async function readAssetBytes(assetPath) {
  if (isNode) {
    const { readFile } = await import('node:fs/promises');
    return new Uint8Array(await readFile(assetPath));
  }
  return new Uint8Array(await (await fetch(assetPath)).arrayBuffer());
}
