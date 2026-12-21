// Smoke test of the built app in `dist/`, run against the build output rather than the sources.
// The test suites never see the bundle, so this is what catches a build that succeeds but does not run.
// Usage: `npm run build && node tests/smoke/distSmoke.mjs --browser chrome|firefox`
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'dist');
const browserArg = process.argv.indexOf('--browser');
const browserName = browserArg === -1 ? 'chrome' : process.argv[browserArg + 1];
const PDF = '/tests/test-assets/M.D.Fla._8_25-cv-03557-MSS-AEP_1_4_p6.pdf';
const NATIVE_LINES = 119;
const OCR_LINES = 119;
// Page rasters differ slightly between browsers, so recognition can land a line or two apart.
// A band rather than an exact count keeps the Firefox run from going flaky.
const OCR_LINES_TOLERANCE = 10;
const SCAN_PDF = '/tests/test-assets/scribe_test_pdf1.pdf';
const SCAN_ESTIMATE = 0.9512724132456202;

// A fallback to the source tree would hide a file missing from dist/.
const app = express();
// Combine duplicate headers across matching dist/_headers rules as the host does, so repeating COOP or COEP across rules breaks cross-origin isolation here too.
/** @type {Array<{pattern: RegExp, headers: Array<[string, string]>}>} */
const headerRules = [];
for (const line of fs.readFileSync(path.join(DIST, '_headers'), 'utf8').split('\n')) {
  if (!line.trim()) continue;
  if (!/^\s/.test(line)) {
    headerRules.push({ pattern: new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`), headers: [] });
  } else {
    const colon = line.indexOf(':');
    headerRules[headerRules.length - 1].headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
}
app.use((req, res, next) => {
  for (const rule of headerRules) {
    if (!rule.pattern.test(req.path)) continue;
    for (const [name, value] of rule.headers) {
      const prior = res.getHeader(name);
      res.setHeader(name, prior ? `${prior}, ${value}` : value);
    }
  }
  next();
});
app.use(express.static(DIST));
app.use('/tests/test-assets', express.static(path.join(ROOT, 'tests/test-assets')));
app.use('/tests/test-lang-data', express.static(path.join(ROOT, 'tests/test-lang-data')));
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => { server.once('listening', resolve); });
const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

/** @type {Record<string, any>} */
const chromeOptions = { args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage'] };
if (process.env.CHROMIUM_BINARY) chromeOptions.binary = process.env.CHROMIUM_BINARY;
/** @type {Record<string, any>} */
const firefoxOptions = { args: ['-headless'] };
if (process.env.FIREFOX_BINARY) firefoxOptions.binary = process.env.FIREFOX_BINARY;
/** @type {Record<string, any>} */
const capabilities = browserName === 'firefox'
  ? { browserName: 'firefox', 'moz:firefoxOptions': firefoxOptions }
  : { browserName: 'chrome', 'goog:chromeOptions': chromeOptions };
if (browserName !== 'firefox' && process.env.CHROMEDRIVER_BINARY) capabilities['wdio:chromedriverOptions'] = { binary: process.env.CHROMEDRIVER_BINARY };

const browser = await remote({ capabilities, logLevel: 'error' });

/**
 * Run an async function inside the page and wait for its result.
 * @param {string} label
 * @param {(arg: any) => Promise<any>} pageFn - Must not close over anything; it runs in the page.
 * @param {any} arg
 * @param {number} timeoutMs
 */
const runInPage = async (label, pageFn, arg, timeoutMs) => {
  const started = Date.now();
  await browser.execute(`window.__smokeStep = { done: false }; (${pageFn.toString()})(arguments[0]).then((value) => { window.__smokeStep = { done: true, ok: true, value }; }, (e) => { window.__smokeStep = { done: true, ok: false, error: String((e && e.stack) || e) }; });`, arg);
  await browser.waitUntil(async () => browser.execute(() => !!(window.__smokeStep && window.__smokeStep.done)), { timeout: timeoutMs, interval: 250, timeoutMsg: `${label}: no result after ${timeoutMs} ms` });
  const result = await browser.execute(() => window.__smokeStep);
  if (!result.ok) throw new Error(`${label}: ${result.error}`);
  console.log(`${label}: ${Date.now() - started} ms`);
  return result.value;
};

let failed = false;
try {
  const started = Date.now();
  await browser.url(`${base}/index.html`);
  await browser.waitUntil(async () => browser.execute(() => !!(globalThis.df && globalThis.df.pdfViewer)), { timeout: 30000, interval: 100, timeoutMsg: 'viewer did not boot within 30 s' });
  console.log(`boot: ${Date.now() - started} ms`);

  const opened = await runInPage('open PDF', async (pdfPath) => {
    const buf = await (await fetch(pdfPath)).arrayBuffer();
    const viewer = globalThis.df.pdfViewer;
    await viewer.importFile(new File([buf], 'smoke.pdf', { type: 'application/pdf' }), 0);
    const { doc } = viewer.scribe;
    if (doc.textReady) await doc.textReady;
    return {
      pages: doc.activeLayer ? doc.pageCount : 0,
      lines: doc.getPage(0) ? doc.getPage(0).lines.length : -1,
      isolated: window.crossOriginIsolated === true,
      shared: typeof SharedArrayBuffer !== 'undefined' && doc.images.pdfData.buffer instanceof SharedArrayBuffer,
    };
  }, PDF, 60000);
  if (opened.pages !== 1) throw new Error(`open PDF: expected 1 page, got ${opened.pages}`);
  if (opened.lines !== NATIVE_LINES) throw new Error(`open PDF: expected ${NATIVE_LINES} extracted lines, got ${opened.lines}`);
  if (!opened.isolated) throw new Error('open PDF: the page is not cross-origin isolated, so dist/_headers does not carry the Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy headers');
  if (!opened.shared) throw new Error('open PDF: the open PDF is not held in a SharedArrayBuffer, so each PDF worker clones it');

  await runInPage('OCR init', async (langPath) => {
    globalThis.df.scribe.opt.langPath = langPath;
    await globalThis.df.scribe.init({ ocr: true });
    return true;
  }, '/tests/test-lang-data', 180000);

  const ocrLines = await runInPage('recognize', async () => {
    const { doc } = globalThis.df.pdfViewer.scribe;
    await doc.recognize({ langs: ['eng'] });
    return doc.getPage(0).lines.length;
  }, null, 300000);
  if (Math.abs(ocrLines - OCR_LINES) > OCR_LINES_TOLERANCE) throw new Error(`recognize: expected about ${OCR_LINES} lines, got ${ocrLines}`);

  const exported = await runInPage('export PDF', async () => {
    const { doc } = globalThis.df.pdfViewer.scribe;
    const out = await doc.exportData('pdf');
    const bytes = out instanceof Uint8Array ? out : new Uint8Array(out);
    const text = new TextDecoder('latin1').decode(bytes);
    const pagesDict = text.match(/<<[^>]*\/Type\s*\/Pages[^>]*>>/);
    const count = pagesDict && pagesDict[0].match(/\/Count\s+(\d+)/);
    return { head: text.slice(0, 5), pageCount: count ? Number(count[1]) : null, size: bytes.length };
  }, null, 60000);
  if (exported.head !== '%PDF-') throw new Error(`export PDF: output does not start with %PDF- (got ${JSON.stringify(exported.head)})`);
  if (exported.pageCount !== 1) throw new Error(`export PDF: expected a 1-page PDF, got page count ${exported.pageCount}`);
  console.log(`export PDF: ${exported.size} bytes, ${exported.pageCount} page`);

  const quality = await runInPage('estimate OCR layer', async (pdfPath) => {
    const buf = await (await fetch(pdfPath)).arrayBuffer();
    const doc = await globalThis.df.scribe.openDocument([new File([buf], 'scan.pdf', { type: 'application/pdf' })]);
    const res = await doc.estimateOcrLayerQuality();
    await doc.close();
    return res;
  }, SCAN_PDF, 60000);
  if (quality.status !== 'scored' || quality.estimatedAccuracy !== SCAN_ESTIMATE) throw new Error(`estimate OCR layer: expected scored at ${SCAN_ESTIMATE}, got ${JSON.stringify(quality)}`);
  console.log(`smoke test passed (${browserName})`);
} catch (err) {
  failed = true;
  console.error(`smoke test FAILED (${browserName}): ${err instanceof Error ? err.message : err}`);
} finally {
  await browser.deleteSession().catch(() => {});
  server.close();
}
process.exit(failed ? 1 : 0);
