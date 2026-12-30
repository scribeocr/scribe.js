// Smoke test of the packaged desktop app, driven over the DevTools protocol.
// The other smoke tests load their build in a browser, so only this one runs the `app://` handler and the content security policy it sends.
// Usage: `npm run smoke:electron`, after `bash scribe-ui/basic-viewer/electron/build.sh --linux`.
//   `--app <executable>` names another build.
//   `--root <dir>` runs an app tree, such as `electron/staging`, in the stock Electron executable that `--app` names, as if it were packaged.
// Needs Node 22 or later for its WebSocket client.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const argValue = (flag, fallback) => (args.indexOf(flag) === -1 ? fallback : args[args.indexOf(flag) + 1]);
const APP = path.resolve(ROOT, argValue('--app', 'scribe-ui/basic-viewer/electron/dist/linux-unpacked/viewer-21'));
const APP_ROOT = argValue('--root', null);
const PAGE_URL = 'app://bundle/scribe-ui/basic-viewer/electron/electron.html';
const PDF = path.join(ROOT, 'tests/test-assets/M.D.Fla._8_25-cv-03557-MSS-AEP_1_4_p6.pdf');
const NATIVE_LINES = 119;
const DOCX = path.join(ROOT, 'tests/test-assets/iris.docx');
const DOCX_TITLE = 'Iris (plant)';
const DOCX_FOOTNOTES = 13;
const IMAGE = path.join(ROOT, 'tests/test-assets/simple.png');
const IMAGE_TEXT = 'Tesseract.js';
const SAVED_WORK_ID = '0011223344556677';
const SAVED_WORK_SCRIPT = '__smokeInjected();';

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-smoke-'));
const env = { ...process.env, VIEWER_21_DATA_DIR: path.join(workDir, 'data') };
// Shells started by a VS Code extension inherit this, and it makes an Electron executable run as plain Node.
delete env.ELECTRON_RUN_AS_NODE;
if (APP_ROOT) env.ELECTRON_FORCE_IS_PACKAGED = 'true';
const app = spawn(APP, [
  ...(APP_ROOT ? [path.resolve(APP_ROOT)] : []),
  PDF,
  '--remote-debugging-port=0',
  `--user-data-dir=${path.join(workDir, 'profile')}`,
  ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : []),
], { env, stdio: ['ignore', 'ignore', 'pipe'] });
let appOutput = '';
/** @type {Promise<string>} */
const devtoolsUrl = new Promise((resolve, reject) => {
  app.stderr.on('data', (chunk) => {
    appOutput += chunk;
    const listening = /DevTools listening on (ws:\S+)/.exec(appOutput);
    if (listening) resolve(listening[1]);
  });
  app.on('error', reject);
  app.on('exit', (code) => reject(new Error(`the app exited with code ${code} before it opened a DevTools port`)));
  setTimeout(() => reject(new Error('the app opened no DevTools port within 60 s')), 60000).unref();
});

/** @type {WebSocket} */
let socket;
const pending = new Map();
let lastId = 0;
/** @type {string} */
let pageSession;
/** Every blocked load, uncaught exception and logged error in the page, its workers and its frames. */
const problems = [];

/**
 * @param {string} method
 * @param {object} [params]
 * @param {string} [sessionId] - The attached target to send to, or the browser itself when omitted.
 */
const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
  lastId += 1;
  pending.set(lastId, { method, resolve, reject });
  socket.send(JSON.stringify({
    id: lastId, method, params, sessionId,
  }));
});

/**
 * Run an async function inside the page and wait for its result.
 * @param {string} label
 * @param pageFn - Must not close over anything; it runs in the page.
 * @param {number} timeoutMs
 */
const runInPage = async (label, pageFn, arg, timeoutMs) => {
  const started = Date.now();
  const evaluated = send('Runtime.evaluate', { expression: `(${pageFn.toString()})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true }, pageSession);
  const outcome = await Promise.race([evaluated, new Promise((resolve) => { setTimeout(() => resolve(null), timeoutMs).unref(); })]);
  if (!outcome) throw new Error(`${label}: no result after ${timeoutMs} ms; the app reported ${JSON.stringify(problems)}`);
  if (outcome.exceptionDetails) throw new Error(`${label}: ${outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text}`);
  console.log(`${label}: ${Date.now() - started} ms`);
  return outcome.result.value;
};

/**
 * @param {string} label
 */
const expectEqual = (label, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

let failed = false;
try {
  const started = Date.now();
  socket = new WebSocket(await devtoolsUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', () => reject(new Error('could not connect to the DevTools port')));
  });
  socket.addEventListener('message', ({ data }) => {
    const {
      id, result, error, method, params,
    } = JSON.parse(data);
    if (id) {
      const call = pending.get(id);
      pending.delete(id);
      if (error) call?.reject(new Error(`${call.method}: ${error.message}`));
      else call?.resolve(result);
    } else if (method === 'Target.attachedToTarget') {
      // Pause new workers and frames with waitForDebuggerOnStart until Runtime, Log, and auto-attach are enabled.
      // Log.enable replays entries buffered before attach, so early load errors are not missed.
      for (const [command, options] of [
        ['Runtime.enable', {}],
        ['Log.enable', {}],
        ['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }],
        ['Runtime.runIfWaitingForDebugger', {}],
      ]) {
        // The target can close first, and not every kind takes every command.
        send(/** @type {string} */ (command), /** @type {object} */ (options), params.sessionId).catch(() => {});
      }
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      problems.push([params.entry.text, params.entry.url].filter(Boolean).join(' '));
    } else if (method === 'Runtime.exceptionThrown') {
      problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      problems.push(params.args.map((arg) => arg.description ?? arg.value).join(' '));
    }
  });
  let target;
  while (!target) {
    if (Date.now() - started > 60000) throw new Error(`boot: no window showed ${PAGE_URL} within 60 s`);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    target = (await send('Target.getTargets')).targetInfos.find((info) => info.url === PAGE_URL);
  }
  pageSession = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
  console.log(`boot: ${Date.now() - started} ms`);

  const opened = await runInPage('open PDF', async () => {
    while (!globalThis.df?.pdfViewer?.pageCount) await new Promise((resolve) => { setTimeout(resolve, 50); });
    const { doc } = globalThis.df.pdfViewer.scribe;
    await doc.textReady;
    return {
      packaged: window.electronAPI.isPackaged,
      isolated: window.crossOriginIsolated,
      shared: typeof SharedArrayBuffer !== 'undefined' && doc.images.pdfData.buffer instanceof SharedArrayBuffer,
      pages: doc.pageCount,
      lines: doc.getPage(0).lines.length,
    };
  }, null, 60000);
  expectEqual('open PDF', opened, {
    packaged: true, isolated: true, shared: true, pages: 1, lines: NATIVE_LINES,
  });

  const word = await runInPage('open Word file', async (base64) => {
    const { scribe } = globalThis.df;
    const doc = await scribe.openDocument([new File([Uint8Array.fromBase64(base64)], 'iris.docx')]);
    const pars = Array.from({ length: doc.pageCount }, (_, n) => doc.getPage(n).pars).flat();
    const found = { title: scribe.utils.ocr.getParText(pars[0]), footnotes: pars.filter((par) => par.type === 'footnote').length };
    await doc.close();
    return found;
  }, fs.readFileSync(DOCX, 'base64'), 30000);
  expectEqual('open Word file', word, { title: DOCX_TITLE, footnotes: DOCX_FOOTNOTES });

  const recognized = await runInPage('recognize', async (base64) => {
    const { scribe } = globalThis.df;
    const doc = await scribe.openDocument([new File([Uint8Array.fromBase64(base64)], 'simple.png')]);
    await doc.recognize({ langs: ['eng'] });
    const found = { langPath: scribe.opt.langPath, text: await doc.exportData('txt') };
    await doc.close();
    return found;
  }, fs.readFileSync(IMAGE, 'base64'), 60000);
  expectEqual('recognize', recognized, { langPath: 'app://bundle/lang', text: IMAGE_TEXT });

  const printed = await runInPage('print', () => new Promise((resolve) => {
    new MutationObserver((records, observer) => {
      const frame = records.flatMap((record) => [...record.addedNodes]).find((node) => node instanceof HTMLIFrameElement);
      if (!frame) return;
      observer.disconnect();
      // Use capture phase to run before the app's load listener and stub print() before a print dialog opens.
      frame.addEventListener('load', () => {
        const url = frame.contentDocument?.URL;
        if (url) frame.contentWindow.print = () => resolve(url.slice(0, url.lastIndexOf('/') + 1));
        else resolve('no readable document');
      }, { capture: true });
    }).observe(document.body, { childList: true });
    globalThis.df.pdfViewer.runMenuCommand('print');
  }), null, 60000);
  expectEqual('print: address of the printed frame', printed, 'blob:app://bundle/');

  expectEqual('blocked loads and errors in the page, its workers and its frames', problems, []);
  console.log('no load was blocked and no error was logged');

  // Tests below trigger blocked loads on purpose, so problems is not checked after this point.
  const handler = await runInPage('inject an event handler', () => new Promise((resolve) => {
    globalThis.__smokeInjected = () => resolve('ran');
    document.addEventListener('securitypolicyviolation', (event) => resolve(`${event.effectiveDirective} blocked ${event.blockedURI}`), { once: true });
    const box = document.createElement('div');
    box.innerHTML = '<img src="data:," onerror="__smokeInjected()">';
    document.body.append(box);
  }), null, 30000);
  expectEqual('an event handler in injected markup', handler, 'script-src-attr blocked inline');

  const script = await runInPage('inject a script', () => new Promise((resolve) => {
    let ran = false;
    globalThis.__smokeInjected = () => { ran = true; };
    const box = document.createElement('div');
    // Setting innerHTML never runs a script element directly, but a frame it creates runs its own.
    box.innerHTML = '<iframe srcdoc="<script>parent.__smokeInjected()</script>"></iframe>';
    const frame = box.querySelector('iframe');
    frame.addEventListener('load', () => resolve({ parsed: frame.contentDocument.scripts.length, ran }));
    document.body.append(box);
  }), null, 30000);
  expectEqual('an inline script in injected markup', script, { parsed: 1, ran: false });

  const saved = await runInPage('load saved work as a script', async ({ id, source }) => {
    const address = `/_saved-work/${id}/${id}.work`;
    await window.electronAPI.savedWork.write(id, `${id}.work`, new TextEncoder().encode(source).buffer);
    const response = await fetch(address);
    let ran = false;
    globalThis.__smokeInjected = () => { ran = true; };
    await new Promise((resolve) => {
      const element = document.createElement('script');
      element.addEventListener('load', resolve);
      element.addEventListener('error', resolve);
      element.src = address;
      document.head.append(element);
    });
    return {
      status: response.status, type: response.headers.get('content-type'), served: await response.text(), ran,
    };
  }, { id: SAVED_WORK_ID, source: SAVED_WORK_SCRIPT }, 30000);
  expectEqual('saved work loaded as a script', saved, {
    status: 200, type: 'application/octet-stream', served: SAVED_WORK_SCRIPT, ran: false,
  });

  const missing = await runInPage('missing files', async (id) => {
    const policy = (await fetch(window.location.href)).headers.get('content-security-policy');
    return Promise.all([`/_saved-work/${id}/ffffffffffffffff.work`, '/..%2F..%2Fsmoke'].map(async (address) => {
      const response = await fetch(address);
      const { status, headers } = response;
      return { status, samePolicy: headers.get('content-security-policy') === policy, contentTypeOptions: headers.get('x-content-type-options') };
    }));
  }, SAVED_WORK_ID, 30000);
  const refusal = { status: 404, samePolicy: true, contentTypeOptions: 'nosniff' };
  expectEqual('missing files', missing, [refusal, refusal]);
  console.log('electron smoke test passed');
} catch (err) {
  failed = true;
  console.error(`electron smoke test FAILED: ${err instanceof Error ? err.message : err}`);
  console.error(`the app's own output ended with:\n${appOutput.slice(-2000)}`);
} finally {
  socket?.close();
  if (app.pid && app.exitCode === null && app.signalCode === null) {
    const exited = new Promise((resolve) => { app.on('exit', resolve); });
    app.kill('SIGKILL');
    await exited;
  }
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failed ? 1 : 0);
