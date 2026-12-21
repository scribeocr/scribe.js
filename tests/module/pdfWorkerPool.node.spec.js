import {
  describe, test, expect, afterAll, afterEach, vi,
} from 'vitest';
import scribe from '../../scribe.js';
import {
  acquireWorkers, releaseWorkers, destroyAllPdfWorkers, poolCap, poolRoom, poolStats,
} from '../../js/pdfWorkerPool.js';
import { writeSavedDoc } from '../../js/export/writeSavedDoc.js';
import { ASSETS_PATH, readAssetBytes } from './_paths.js';

// The lease size is pinned so the crash-containment counts below are exact on any machine.
scribe.opt.workerN = 3;

describe('Shared PDF worker pool crash containment', () => {
  /**
   * The .scribe text and saved records the import under three workers wrote.
   * @type {{scribe: string, records: Buffer}}
   */
  let underThreeWorkers;

  afterAll(async () => {
    await scribe.terminate();
  });

  test('a killed worker fails only its in-flight render, and the next open works on a healed pool', async () => {
    const doc = await scribe.openDocument([`${ASSETS_PATH}/TSLA-Q4-2020-Update.pdf`]);
    const sched = await doc.images.getPdfScheduler();
    const renders = Array.from({ length: 9 }, (_, i) => sched.renderPdfPage({
      pageIndex: i + 1, targetWidth: 400, outputFormat: 'jpeg', quality: 0.6,
    }, false).then(() => 'ok', () => 'rejected'));
    sched.workers[0].terminate();
    const settled = await Promise.all(renders);
    expect(settled.filter((s) => s === 'rejected').length, 'only the killed worker\'s in-flight render is lost').toBe(1);
    expect(settled.filter((s) => s === 'ok').length, 'renders staged behind a killed worker complete on the surviving workers').toBe(8);
    await doc.close();

    // If release had returned the killed worker to the pool instead of destroying it, this open would lease it back and fail to load.
    const doc2 = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`]);
    const txt = await doc2.exportData('text');
    expect(txt.length, 'a document opened after a worker crash extracts full text on the healed pool').toBe(3375);
    await doc2.close();
  }, 30000);

  // A viewer opens with deferred text so its first screen paints first; `textStart` is how it keeps the parse pump off the pool until that screen has asked.
  test('deferred extraction waits for textStart and then delivers the full text', async () => {
    let startText = () => {};
    const textStart = new Promise((resolve) => { startText = resolve; });
    const doc = await scribe.openDocument([`${ASSETS_PATH}/TSLA-Q4-2020-Update.pdf`], { deferText: true, textStart });
    const sched = await doc.images.getPdfScheduler();
    expect(sched.busy, 'no parse job reaches the pool while textStart is pending').toBe(false);
    expect(doc.inputData.pdfType, 'the document type is undecided until extraction runs').toBe(null);
    startText();
    await doc.textReady;
    const txt = await doc.exportData('text');
    expect(txt.length, 'the deferred text lands in full once textStart resolves').toBe(33389);
    expect([doc.getPage(0).lines[0].id, doc.getPage(32).pars[0].id], 'a page parsed on a pool of three workers does not carry the ids every import gives it')
      .toEqual(['line_nskoq3Yd_1', 'par_ERW0SS85_1']);
    underThreeWorkers = {
      scribe: /** @type {string} */ (await doc.exportData('scribe', { compressScribe: false })),
      records: Buffer.concat((await writeSavedDoc(doc)).parts),
    };
    await doc.close();
  }, 30000);

  // A tab closed while its text is still extracting tears the pool down under the parse pump; the extraction must stop quietly, not compute on the skipped results.
  test('closing a document during its deferred extraction settles textReady without an error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const doc = await scribe.openDocument([`${ASSETS_PATH}/TSLA-Q4-2020-Update.pdf`], { deferText: true, pdfWorkerN: 1 });
      // The first screen's render puts the parse pump mid-flight on the one worker, where a tab close finds it.
      await doc.images.renderViewerRaster(0, 900, 'display');
      await doc.close();
      await expect(doc.textReady, 'textReady settles for a document closed mid-extraction').resolves.toBe(null);
      // The pump's last jobs settle after the close; give them a turn.
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      const logged = errors.mock.calls.filter((c) => String(c[0]).includes('Deferred PDF text extraction failed'));
      expect(logged, 'a close during extraction logs no extraction error').toEqual([]);
    } finally {
      errors.mockRestore();
    }
  }, 30000);

  // The viewer grows the document on screen to several workers and shrinks it back when the reader leaves; the pool must hand the leaving workers to the next document.
  test('a lease grows and shrinks in place, and a growing document reuses the workers a shrinking one gives up', async () => {
    const a = await scribe.openDocument([`${ASSETS_PATH}/TSLA-Q4-2020-Update.pdf`], { pdfWorkerN: 1 });
    expect(/** @type {string} */ (await a.exportData('scribe', { compressScribe: false })) === underThreeWorkers.scribe,
      'one PDF imported under one worker and under three does not write the same .scribe file').toBe(true);
    expect(Buffer.concat((await writeSavedDoc(a)).parts).equals(underThreeWorkers.records),
      'one PDF imported under one worker and under three does not save the same records file').toBe(true);
    const b = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`], { pdfWorkerN: 1 });
    const before = poolStats();
    await a.images.setWorkerTarget(3);
    const schedA = await a.images.getPdfScheduler();
    expect(schedA.workers.length, 'growing a lease adds workers to the live scheduler without a reload').toBe(3);
    const grown = poolStats();
    expect(grown.leased - before.leased, 'growing by two leases two more workers').toBe(2);
    // Three renders in flight on A's three workers, then A shrinks while they run and B grows at once.
    const renders = [1, 2, 3].map((i) => schedA.renderPdfPage({
      pageIndex: i, targetWidth: 1500, outputFormat: 'png',
    }, 'background'));
    const shrink = a.images.setWorkerTarget(1);
    await b.images.setWorkerTarget(3);
    const schedB = await b.images.getPdfScheduler();
    expect(schedB.workers.length, 'the growing document gets its three workers').toBe(3);
    await Promise.all(renders);
    await shrink;
    expect(schedA.workers.length, 'the shrinking document keeps one worker once its renders settle').toBe(1);
    const after = poolStats();
    expect(after.leased + after.spare + after.retiring, 'the growing document took over the retiring workers instead of spawning beside them').toBe(grown.leased + grown.spare);
    const txt = await b.exportData('text');
    expect(txt.length, 'the grown document still reads its text through the pool').toBe(3375);
    await b.close();
    await b.images.setWorkerTarget(1);
    expect(poolStats().leased, 'a worker-count request on a closed document leases no worker').toBe(1);
    const running = schedA.renderPdfPage({
      pageIndex: 1, targetWidth: 1500, outputFormat: 'png',
    }, 'background').catch(() => null);
    const growing = a.images.setWorkerTarget(3);
    await a.close();
    await growing;
    await running;
    expect(poolStats().leased, 'a document closed while its lease grows returns every worker').toBe(0);
  }, 60000);
});

describe('Shared PDF worker pool capacity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Broken at scribe.js@0ca92cea: the pool kept six spares at most, so on a machine with a cap of eight two of eight returned workers were destroyed and respawned by the next lease.
  test('the pool keeps as many spare workers as its cap', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 16 });
    expect([poolCap(), poolStats().leased], 'precondition: a cap of eight and nothing leased').toEqual([8, 0]);
    const workers = await acquireWorkers(8);
    expect(poolStats().leased, 'eight workers leased at once on a cap of eight').toBe(8);
    await releaseWorkers(workers);
    expect(poolStats(), 'every one of the eight returned workers is kept as a spare').toEqual({ spare: 8, leased: 0, retiring: 0 });
  }, 60000);

  // Broken at scribe.js@0ca92cea: leases that asked for room at the same time each counted the same idle document's workers as freed, and the ones left short spawned past the cap with a warning.
  test('leases asking for room at once take an idle document\'s workers in turn and never spawn past the cap', async () => {
    await destroyAllPdfWorkers();
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    const warnings = vi.spyOn(scribe.opt, 'warningHandler').mockImplementation(() => {});
    const idle = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`], { pdfWorkerN: 3 });
    const pinned = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`], { pdfWorkerN: 1 });
    pinned.images.setPinned(true);
    try {
      expect([poolCap(), poolStats().leased, poolRoom()], 'precondition: the two documents hold the cap of four, and the idle one\'s three workers are the room a lease can find').toEqual([4, 4, 3]);
      const leases = await Promise.all([1, 1, 1].map((n) => acquireWorkers(n)));
      expect([leases.flat().length, poolStats().leased, idle.images.pdfScheduler, pinned.images.pdfScheduler?.workers.length, poolRoom(), warnings.mock.calls.length],
        'the three leases got the idle document\'s three workers, the pinned document kept its one, and the pool is at its cap with no room left and no warning')
        .toEqual([3, 4, null, 1, 0, 0]);
      await releaseWorkers(leases.flat());
    } finally {
      warnings.mockRestore();
      await idle.close();
      await pinned.close();
    }
    expect(poolStats().leased, 'every worker is back once the leases and documents are released').toBe(0);
  }, 60000);
});

describe('Shared PDF worker pool byte sharing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await scribe.terminate();
  });

  /** Count every `SharedArrayBuffer` allocation of `size` bytes made after this call. */
  const countAllocations = (size) => {
    const Real = SharedArrayBuffer;
    const sizes = [];
    class Spy extends Real {
      constructor(n, o) {
        super(n, o);
        sizes.push(n);
      }
    }
    vi.stubGlobal('SharedArrayBuffer', Spy);
    return () => sizes.filter((n) => n === size).length;
  };

  /** Width and height a PNG's header declares. */
  const pngSize = (bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return [view.getUint32(16), view.getUint32(20)];
  };

  test('a document opened from a File holds one shared copy of its bytes through lease growth, shrink, suspend and wake, and exports plain memory', async () => {
    const bytes = await readAssetBytes(`${ASSETS_PATH}/academic_article_1.pdf`);
    const fullCopies = countAllocations(bytes.byteLength);
    const doc = await scribe.openDocument([new File([bytes], 'academic_article_1.pdf', { type: 'application/pdf' })], { pdfWorkerN: 1, usePdfSharedBuffer: true });
    const view = doc.images.pdfData;
    expect([view instanceof Uint8Array, view.buffer instanceof SharedArrayBuffer, view.byteLength, fullCopies()],
      'the open keeps the document\'s bytes as one shared view and copies the file once').toEqual([true, true, 14663, 1]);
    await doc.images.setWorkerTarget(3);
    expect([(await doc.images.getPdfScheduler()).workers.length, fullCopies(), doc.images.pdfData === view],
      'a promotion copies nothing and the new workers read the same shared buffer').toEqual([3, 1, true]);
    await doc.images.setWorkerTarget(1);
    await doc.images.setWorkerTarget(3);
    expect(fullCopies(), 'a second promotion copies nothing').toBe(1);
    const src = doc.images.sources.get(doc.images.primarySourceId);
    await src.suspend();
    expect(src.scheduler, 'precondition: the suspended source has no pool').toBe(null);
    const woken = await doc.images.getPdfScheduler();
    const render = await woken.renderPdfPage({ pageIndex: 0, targetWidth: 300, outputFormat: 'png' }, 'background');
    expect([fullCopies(), doc.images.pdfData === view, render.ok, pngSize(render.bytes)],
      'a woken document reloads its shared view without a copy and its worker renders the page').toEqual([1, true, true, [300, 445]]);
    const pdf = await doc.exportData('pdf', { displayMode: 'invis', addOverlay: true });
    expect([pdf instanceof ArrayBuffer, pdf.byteLength], 'an export of an unchanged document is plain memory of the file\'s size, not the shared view').toEqual([true, 14663]);
    const back = await scribe.openDocument([new File([pdf], 'back.pdf', { type: 'application/pdf' })], { pdfWorkerN: 1 });
    expect((await back.exportData('text')).length, 'the exported PDF reads back whole').toBe(3375);
    await back.close();
    await doc.close();
  }, 60000);

  test('a source restored from saved work reads its bytes once into one shared view and reuses it at its next wake', async () => {
    const bytes = await readAssetBytes(`${ASSETS_PATH}/academic_article_1.pdf`);
    const fullCopies = countAllocations(bytes.byteLength);
    const doc = await scribe.openDocument([`${ASSETS_PATH}/academic_article_1.pdf`], { pdfWorkerN: 1 });
    const base = fullCopies();
    let reads = 0;
    const src = doc.images.addSavedSource(1, async () => {
      reads += 1;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    });
    const first = await src.getScheduler();
    const r1 = await first.renderPdfPage({ pageIndex: 0, targetWidth: 300, outputFormat: 'png' }, 'background');
    expect([src.pdfData instanceof Uint8Array, src.pdfData.buffer instanceof SharedArrayBuffer, src.loadBytes, fullCopies() - base, reads, r1.ok, pngSize(r1.bytes)],
      'the first wake reads the stored PDF once into one shared view, drops the reader, and renders').toEqual([true, true, null, 1, 1, true, [300, 445]]);
    const view = src.pdfData;
    await src.suspend();
    const second = await src.getScheduler();
    const r2 = await second.renderPdfPage({ pageIndex: 0, targetWidth: 300, outputFormat: 'png' }, 'background');
    expect([fullCopies() - base, reads, src.pdfData === view, r2.ok, pngSize(r2.bytes)],
      'the second wake reloads the shared view with no read and no copy, and renders').toEqual([1, 1, true, true, [300, 445]]);
    await doc.close();
  }, 60000);

  test('a document opened with usePdfSharedBuffer false stays unshared through lease growth and wake', async () => {
    const bytes = await readAssetBytes(`${ASSETS_PATH}/academic_article_1.pdf`);
    const fullCopies = countAllocations(bytes.byteLength);
    const doc = await scribe.openDocument([new File([bytes], 'academic_article_1.pdf', { type: 'application/pdf' })], { pdfWorkerN: 1, usePdfSharedBuffer: false });
    expect([doc.images.pdfData instanceof ArrayBuffer, fullCopies()], 'the open keeps a plain buffer and allocates no shared memory').toEqual([true, 0]);
    await doc.images.setWorkerTarget(3);
    expect([(await doc.images.getPdfScheduler()).workers.length, fullCopies()], 'a promotion clones the plain buffer to the new workers and allocates no shared memory').toEqual([3, 0]);
    const src = doc.images.sources.get(doc.images.primarySourceId);
    await src.suspend();
    const woken = await doc.images.getPdfScheduler();
    const render = await woken.renderPdfPage({ pageIndex: 0, targetWidth: 300, outputFormat: 'png' }, 'background');
    expect([fullCopies(), doc.images.pdfData instanceof ArrayBuffer, render.ok, pngSize(render.bytes)],
      'a wake reloads the plain buffer, allocates no shared memory, and renders').toEqual([0, true, true, [300, 445]]);
    await doc.close();
  }, 60000);
});
