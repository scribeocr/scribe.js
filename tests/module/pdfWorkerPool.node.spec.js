import {
  describe, test, expect, afterAll, afterEach, vi,
} from 'vitest';
import scribe from '../../scribe.js';
import {
  acquireWorkers, releaseWorkers, destroyAllPdfWorkers, poolCap, poolRoom, poolStats,
} from '../../js/pdfWorkerPool.js';
import { writeSavedDoc } from '../../js/export/writeSavedDoc.js';
import { ASSETS_PATH } from './_paths.js';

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
      pageIndex: i + 1, colorMode: 'color', targetWidth: 400, outputFormat: 'jpeg', quality: 0.6,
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
      pageIndex: i, colorMode: 'color', targetWidth: 1500, outputFormat: 'png',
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
      pageIndex: 1, colorMode: 'color', targetWidth: 1500, outputFormat: 'png',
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
