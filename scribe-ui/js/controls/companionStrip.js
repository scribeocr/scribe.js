// Persistent phone thumbnail bar: a thin row of page thumbnails pinned above the dock that stays visible while reading, the phone counterpart to the desktop thumbnail rail.
// Thumbnails render lazily as cells scroll into view, so a 500-page document stays cheap.

const CELL_H = 84;
const CELL_W = Math.round(CELL_H * (8.5 / 11));
const STRIP_H = CELL_H + 12;
// The tuck stops 4px short of the strip's height, the thickness of its top border plus the wind bar under it.
// That leaves the bar standing on the dock's top edge instead of buried behind it.
const TUCK_TRAVEL = STRIP_H - 4;
let stylesInjected = false;

/** Inject the strip's scoped stylesheet once. Tokens (--scribe-*) inherit from the viewer root. */
function ensureStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement('style');
  style.id = 'scribe-strip-styles';
  style.textContent = `
    .scribe-strip{position:absolute;left:0;right:0;z-index:14;display:none;flex-direction:column;
      bottom:calc(56px + env(safe-area-inset-bottom,0px));height:${STRIP_H}px;box-sizing:border-box;
      background:var(--scribe-surface);border-top:1px solid var(--scribe-line);color:var(--scribe-ink);
      transition:transform .22s ease-out;}
    .scribe-strip.dragging{transition:none;}
    /* Tucked, the strip's body sits behind the dock with only its top edge showing, so this invisible band above that edge is the pull-up surface.
       touch-action:none keeps the browser from claiming a vertical pull that starts on it. */
    .scribe-strip.tucked{touch-action:none;}
    .scribe-strip.tucked::before{content:"";position:absolute;top:-20px;left:0;right:0;height:20px;}
    .scribe-phone .scribe-strip.on{display:flex;}
    /* The plain 8px lead-in on both sides is deliberate: it keeps a fully-fitting document immobile and clamps rests at the ends, so the bar moves only when new pages come into view.
       (A half-viewport lead-in centered the end pages over dead space and let a fully-visible document shuffle a few px on every page change.) */
    .scribe-strip-row{flex:1;display:flex;align-items:center;gap:8px;padding:6px 8px;
      overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch;touch-action:pan-x;}
    .scribe-strip-row::-webkit-scrollbar{display:none;}
    /* touch-callout and user-select off so a long press on a page image cannot raise iOS Safari's save-image sheet. */
    .scribe-strip-cell{flex:0 0 auto;width:${CELL_W}px;height:${CELL_H}px;padding:0;border:0;cursor:pointer;
      background:#fff;border-radius:2px;box-shadow:var(--scribe-page-shadow);outline:1px solid rgba(0,0,0,.12);
      outline-offset:0;overflow:hidden;position:relative;-webkit-tap-highlight-color:transparent;
      -webkit-touch-callout:none;-webkit-user-select:none;user-select:none;}
    .scribe-strip-cell img{width:100%;height:100%;object-fit:contain;display:block;background:#fff;}
    .scribe-strip-cell.active{outline:2.5px solid var(--scribe-accent);}
    /* The wind bar: a track along the strip's top edge whose accent fill is, at rest, a short marker at the reading position's fraction of the document.
       Flipping the strip winds the fill out into a segment spanning the reading position to the flipped-to page; returning unwinds it back to the marker. */
    .scribe-strip-prog{position:absolute;left:0;right:0;top:0;height:3px;pointer-events:none;
      background:var(--scribe-line-strong);opacity:0;transition:opacity .16s;z-index:15;}
    .scribe-strip-prog.on{opacity:1;}
    .scribe-strip-prog-fill{position:absolute;top:0;bottom:0;left:0;width:0;background:var(--scribe-accent);
      border-radius:2px;transition:left .12s ease-out,width .12s ease-out;}
    /* While text recognition runs, this underlay fills the track with the run's finished-page fraction. */
    .scribe-strip-recog{position:absolute;top:0;bottom:0;left:0;width:0;background:var(--scribe-accent-ring);
      border-radius:2px;transition:width .25s ease-out;}
    /* The pull tab unfolds the strip into the full-height Pages room; it pokes up into the canvas so it costs no strip height and never covers a thumbnail.
       During the strip-to-room morph, pagesMorph.js hides it and rides a pixel-identical stand-in along the room's top edge, so a restyle here must be mirrored there.
       The invisible ::after halo is the real touch target, kept off the row below so it cannot eat cell taps. */
    .scribe-strip-tab{position:absolute;top:-17px;right:14px;width:54px;height:17px;margin:0;padding:0;
      background:var(--scribe-surface);border:1px solid var(--scribe-line);border-bottom:0;
      border-radius:8px 8px 0 0;display:flex;align-items:center;justify-content:center;
      color:var(--scribe-ink-2);box-shadow:0 -1px 2px rgba(20,30,60,.05);cursor:pointer;
      touch-action:none;-webkit-tap-highlight-color:transparent;}
    .scribe-strip-tab svg{width:12px;height:12px;}
    .scribe-strip-tab::after{content:"";position:absolute;inset:-14px -18px -4px -18px;}
    .scribe-strip-tab:active{background:var(--scribe-hover);}
    @media (prefers-reduced-motion:reduce){.scribe-strip,.scribe-strip-prog,.scribe-strip-prog-fill,.scribe-strip-recog{transition:none;}}
  `;
  document.head.appendChild(style);
}

// Drawn in the toolbar's icon grammar.
const CHEV_UP_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 14l7-7 7 7"/></svg>';

/**
 * Build the phone companion strip.
 * @param {import('../../viewer.js').ScribeViewer} scribe
 * @param {{
 *   onExpand?: (phase: 'tap'|'start'|'move'|'end', dy: number) => void,
 *   onTuckLayout?: () => void,
 *   onTuckChange?: (tucked: boolean) => void,
 * }} [handlers]
 *   `onExpand` fires as the strip is pulled up toward the full-height Pages room: `tap` for the pull tab, or `start`/`move`/`end` with the upward travel in px for a live drag.
 *   Travel is re-based to the gesture's engagement point, so `start` always reports 0.
 *   Omitting `onExpand` leaves the bar a plain thumbnail bar (no tab, no vertical gesture).
 *   `onTuckLayout` fires when a tuck or reveal drag engages, and for that gesture's lifetime the host must lay the document out as if the bar were absent.
 *   `onTuckChange` fires with the settled state at the end of every user-driven tuck or reveal, including one that reverts to the state it started from.
 *   `tuckPullSurface` (the phone dock) extends the tucked reveal's start zone: a press there arms a pull that begins riding once the finger crosses the surface's top edge.
 *   Plain taps on that surface's own controls are untouched.
 * @returns {{
 *   stripElem: HTMLDivElement,
 *   tabElem: ?HTMLButtonElement,
 *   setActive: (n: number) => void,
 *   park: () => void,
 *   settle: () => void,
 *   rebuild: (page?: number) => void,
 *   setVisible: (v: boolean) => void,
 *   setTucked: (t: boolean, animate?: boolean) => void,
 *   isTucked: () => boolean,
 *   setRecognition: (frac: ?number) => void,
 *   finishRecognition: () => void,
 *   destroy: () => void,
 * }}
 */
export function createCompanionStrip(scribe, {
  onExpand, onTuckLayout, onTuckChange, tuckPullSurface,
} = {}) {
  ensureStyles();

  const stripElem = document.createElement('div');
  stripElem.className = 'scribe-strip';

  const row = document.createElement('div');
  row.className = 'scribe-strip-row';

  const prog = document.createElement('div');
  prog.className = 'scribe-strip-prog';
  const recog = document.createElement('div');
  recog.className = 'scribe-strip-recog';
  const progFill = document.createElement('div');
  progFill.className = 'scribe-strip-prog-fill';
  prog.append(recog, progFill); // the underlay paints beneath the reading marker

  stripElem.append(row, prog);

  // Tucked = the strip rests behind the dock, with only its tab and its wind bar parked on the dock's top edge.
  // Every strip-initiated workstream is dormant while tucked: no scroll mirror, no thumbnail renders, no rest machinery, and rebuilds deferred to the reveal.
  // The wind bar is the exception, since it stays on screen and must keep tracking the reading position.
  let tucked = false;
  let dirty = false;
  let visibleOn = false;
  let swallowTabClick = false;
  /** @type {?HTMLButtonElement} */
  let tab = null;

  if (onExpand) {
    tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'scribe-strip-tab';
    tab.title = 'All pages';
    tab.setAttribute('aria-label', 'All pages');
    tab.innerHTML = CHEV_UP_SVG;
    tab.addEventListener('click', () => {
      // An engaged drag still lands a click at release, and that gesture already chose its outcome.
      if (swallowTabClick) { swallowTabClick = false; return; }
      if (tucked) {
        applyTucked(false, true);
        if (onTuckChange) onTuckChange(false);
        return;
      }
      onExpand('tap', 0);
    });
    stripElem.appendChild(tab);

    /** Settle a released or aborted tuck or reveal drag. */
    function settleTuckDrag(mode, t) {
      const commit = t > TUCK_TRAVEL * 0.35;
      const toTucked = mode === 'tuck' ? commit : !commit;
      // Flush the dragged position so the settle animates from the finger rather than the last painted frame.
      stripElem.getBoundingClientRect();
      stripElem.classList.remove('dragging');
      applyTucked(toTucked, true);
      if (onTuckChange) onTuckChange(toTucked);
    }

    /**
     * @type {?{id: number, y0: number, x0: number, sl0: number, base: number, active: boolean, dy: number,
     *   mode: 'room'|'tuck'|'reveal', t: number, fromTab: boolean, fromDock: boolean, belowEdge: boolean, edgeY: number}}
     */
    let pull = null;
    let swallowDockClick = false;
    stripElem.addEventListener('pointerdown', (e) => {
      // Ignore additional pointers while a pull is live; a stale un-engaged record is replaced.
      if (pull && pull.active && e.pointerId !== pull.id) return;
      swallowTabClick = false; // a stale flag from a clickless drag must not eat this press's tap
      pull = {
        id: e.pointerId,
        y0: e.clientY,
        x0: e.clientX,
        sl0: row.scrollLeft,
        base: 0,
        active: false,
        dy: 0,
        mode: 'room',
        t: 0,
        fromTab: e.target === tab || tab.contains(/** @type {?Node} */ (e.target)),
        fromDock: false,
        belowEdge: false,
        edgeY: 0,
      };
      // Tucked presses capture immediately because a fast pull's first move can already be past the band, and an uncaptured move retargets to the document.
      // A shown press must not capture here or it would steal the row's native horizontal pan.
      if (tucked) {
        try { stripElem.setPointerCapture(e.pointerId); } catch { /* untrusted event: moves still bubble here */ }
      }
    });
    // A press anywhere on the dock arms a pull as well, with no capture and no preventDefault, so its buttons keep their taps.
    // The pull only becomes real once the finger crosses up out of the dock.
    if (tuckPullSurface) {
      tuckPullSurface.addEventListener('pointerdown', (e) => {
        if (!tucked) return;
        if (pull && pull.active && e.pointerId !== pull.id) return;
        swallowDockClick = false;
        pull = {
          id: e.pointerId,
          y0: e.clientY,
          x0: e.clientX,
          sl0: row.scrollLeft,
          base: 0,
          active: false,
          dy: 0,
          mode: 'room',
          t: 0,
          fromTab: false,
          fromDock: true,
          belowEdge: true,
          // The tucked strip's top edge sits exactly on the dock's top edge, which is where band pulls begin.
          edgeY: stripElem.getBoundingClientRect().top,
        };
      });
    }
    const onPullMove = (e) => {
      if (!pull || e.pointerId !== pull.id) return;
      // A dock-armed pull does nothing while the finger is still below the dock's top edge.
      // Crossing it re-bases the gesture to that edge, so the pull proceeds exactly as if it had started on the band.
      if (!pull.active && pull.belowEdge) {
        if (e.clientY > pull.edgeY) return;
        pull.belowEdge = false;
        pull.y0 = pull.edgeY;
        pull.x0 = e.clientX;
        pull.sl0 = row.scrollLeft;
      }
      const dy = pull.y0 - e.clientY;
      const dx = Math.abs(e.clientX - pull.x0);
      if (!pull.active) {
        // The row already moving means the browser's pan owns this gesture; never steal a scroll in progress.
        if (Math.abs(row.scrollLeft - pull.sl0) > 1) {
          pull = null;
          return;
        }
        // A fast horizontal flick often leads with a short upward arc, so engagement demands 2:1 steepness or the pull would steal the whole flick at that arc.
        // The 12px floor holds the slope test past the platforms' own pan slop, so steepness is judged on intent rather than first-frame tremor.
        const steepUp = dy > 12 && dy > 2 * dx;
        const steepDown = -dy > 12 && -dy > 2 * dx;
        if ((!tucked && (steepUp || steepDown)) || (tucked && steepUp)) {
          pull.active = true;
          pull.mode = tucked ? 'reveal' : (steepUp ? 'room' : 'tuck');
          pull.base = dy;
          pull.dy = 0;
          if (pull.fromTab) swallowTabClick = true;
          if (pull.fromDock) {
            // The engaged drag must not fire the button it started on, nor leave the pill's input focused.
            swallowDockClick = true;
            const ae = document.activeElement;
            if (tuckPullSurface && ae instanceof HTMLElement && tuckPullSurface.contains(ae)) ae.blur();
          }
          try { stripElem.setPointerCapture(e.pointerId); } catch { /* untrusted event: move/up still bubble here */ }
          if (pull.mode === 'room') {
            onExpand('start', 0);
          } else {
            // The bar rides the finger over live pages, so the document lays out full-height for the gesture.
            if (pull.mode === 'tuck' && onTuckLayout) onTuckLayout();
            stripElem.classList.add('dragging');
          }
        } else if (dx > 14 && dx > Math.abs(dy)) {
          pull = null; // horizontal flip; the row's own scroll owns this gesture
        }
        return;
      }
      pull.dy = dy - pull.base;
      if (pull.mode === 'room') {
        onExpand('move', pull.dy);
        return;
      }
      pull.t = Math.max(0, Math.min(TUCK_TRAVEL, pull.mode === 'tuck' ? -pull.dy : pull.dy));
      stripElem.style.transform = `translateY(${pull.mode === 'tuck' ? pull.t : TUCK_TRAVEL - pull.t}px)`;
    };
    stripElem.addEventListener('pointermove', onPullMove);
    // touch-action is latched at touchstart, so this non-passive preventDefault is the only mid-gesture way to keep the row's pan-x from reclaiming an engaged pull.
    // A takeover fires pointercancel and snaps the half-risen room back.
    const onTouchMove = (e) => {
      if (pull && pull.active && e.cancelable) e.preventDefault();
    };
    stripElem.addEventListener('touchmove', onTouchMove, { passive: false });
    const endPull = (e) => {
      if (!pull || e.pointerId !== pull.id) return;
      const {
        active, mode, dy: lastDy, t: lastT, y0, x0, fromDock,
      } = pull;
      // On a cancel Chrome reports coordinates as (0, 0), which would read as an enormous upward travel and pop the room open; end at the last travel a real move reported instead.
      const dy = e.type === 'pointercancel' ? lastDy : pull.y0 - e.clientY - pull.base;
      pull = null;
      if (!active) {
        // While tucked, an un-engaged short press on the edge band or tab is a tap: bring the bar back.
        // Handled here rather than by click because the tucked press's explicit capture retargets the click away from the tab.
        // Dock-armed presses are excluded: a short press there is a button tap, which must proceed untouched.
        if (tucked && !fromDock && e.type !== 'pointercancel' && Math.abs(e.clientY - y0) < 8 && Math.abs(e.clientX - x0) < 8) {
          swallowTabClick = true;
          applyTucked(false, true);
          if (onTuckChange) onTuckChange(false);
        }
        return;
      }
      if (mode === 'room') {
        onExpand('end', dy);
        return;
      }
      const t = e.type === 'pointercancel' ? lastT : Math.max(0, Math.min(TUCK_TRAVEL, mode === 'tuck' ? -dy : dy));
      settleTuckDrag(mode, t);
    };
    stripElem.addEventListener('pointerup', endPull);
    stripElem.addEventListener('pointercancel', endPull);
    if (tuckPullSurface) {
      // Before a dock-armed pull engages there is no capture, so its moves and releases arrive here, not at the strip.
      tuckPullSurface.addEventListener('pointermove', onPullMove);
      tuckPullSurface.addEventListener('pointerup', endPull);
      tuckPullSurface.addEventListener('pointercancel', endPull);
      tuckPullSurface.addEventListener('touchmove', onTouchMove, { passive: false });
      tuckPullSurface.addEventListener('click', (e) => {
        if (!swallowDockClick) return;
        swallowDockClick = false;
        e.preventDefault();
        e.stopPropagation();
      }, true);
    }
    // Safety net: a capture that dies without an up/cancel ever reaching us would leave the room parked over the strip.
    // Act only when the STRIP loses its own capture.
    // Engaging a touch pull transfers the pointerdown target's implicit capture, so this event fires at the child (bubbling here) the instant every touch pull starts.
    stripElem.addEventListener('lostpointercapture', (e) => {
      if (e.target !== stripElem) return;
      if (!pull || e.pointerId !== pull.id || !pull.active) return;
      const { mode } = pull;
      pull = null;
      if (mode === 'room') {
        onExpand('end', 0);
        return;
      }
      settleTuckDrag(mode, 0); // a dead capture reverts the drag to the state it started from
    });
  }

  /** @type {HTMLButtonElement[]} */
  let cells = [];
  let pageCount = 0;
  let activePage = 0;
  let destroyed = false;
  let followRAF = 0;
  let followTarget = 0;
  let followPos = 0; // float model of the eased scroll (scrollLeft itself rounds to device px)
  let scrollHost = /** @type {HTMLElement|null} */ (null); // scribe.scrollContainer, attached once it exists
  let syncRAF = 0; // coalesces viewer scroll events to one strip sync per frame
  // While a finger is on the strip, or the fling it launched is still coasting, the mirror must not write scrollLeft.
  // A programmatic write cancels a native fling the instant it starts, and drags against a held finger.
  const GLIDE_MS = 150;
  /** @type {Set<number>} */
  const holdIds = new Set();
  let userGlideT = -Infinity;
  const userOwns = () => holdIds.size > 0 || performance.now() - userGlideT < GLIDE_MS;
  const reduceMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // Cells whose thumbnail render is in flight, so `renderVisible` does not spawn a second render for the same cell.
  // Keyed by the cell element, so a rebuild's fresh cells are never confused with the old ones.
  /** @type {WeakSet<HTMLButtonElement>} */
  const rendering = new WeakSet();

  /** @type {WeakSet<HTMLButtonElement>} */
  const replacedInFlight = new WeakSet();

  /**
   * Render cell `n`'s thumbnail if it is not already rendered or in flight.
   * @param {number} n
   * @param {boolean} [again=false] - Ask again for a thumbnail the document has replaced.
   */
  function renderCell(n, again = false) {
    const cell = cells[n];
    if (!cell) return;
    if (rendering.has(cell)) {
      if (again) replacedInFlight.add(cell);
      return;
    }
    const img = cell.querySelector('img');
    if (!img || (img.src && !again)) return;
    const doc = scribe.doc;
    if (!doc || !doc.images) return;
    rendering.add(cell);
    // Failures are swallowed because `renderVisible` retries any cell still without a picture.
    // The URL can be a stand-in that lasts until the page's own render lands, and the callback asks again once that render replaces it.
    doc.images.thumbnailUrl(n, 'preview', () => { if (!destroyed && cells[n] === cell) renderCell(n, true); }).then((url) => {
      if (destroyed || !url || cells[n] !== cell) return;
      img.src = url;
    }).catch(() => {}).finally(() => {
      rendering.delete(cell);
      if (replacedInFlight.delete(cell) && !destroyed && cells[n] === cell) renderCell(n, true);
    });
  }

  /** Render every cell currently in (or near) the strip's viewport. */
  function renderVisible() {
    if (tucked || !visibleOn || !cells.length) return;
    geom();
    const margin = 200; // prefetch a screen-ish of cells to either side
    const first = Math.max(0, Math.floor((row.scrollLeft - margin - gPad) / gStride));
    const last = Math.min(pageCount - 1, Math.floor((row.scrollLeft + gRowW + margin - gPad) / gStride));
    // Tell the scheduler where the strip is looking, so a flick's backlog of staged thumbnails dispatches nearest-to-view first.
    // Only while showing: a hidden strip must not override the rail's live focus.
    if (stripElem.classList.contains('on')) {
      const centre = Math.max(0, Math.min(pageCount - 1, Math.round((row.scrollLeft + gRowW / 2 - gPad) / gStride)));
      scribe.doc?.images?.setThumbFocus?.(centre);
    }
    for (let n = first; n <= last; n += 1) renderCell(n);
  }

  function stopFollow() { if (followRAF) { cancelAnimationFrame(followRAF); followRAF = 0; } }

  /** One animation frame of the follow: ease a fraction of the remaining distance toward `followTarget`, which callers may keep moving. */
  function followStep() {
    followRAF = 0;
    if (destroyed) return;
    // Ease off the float model, never the scrollLeft read-back: easing off the rounded read-back stalls for good a few px short of the target.
    const diff = followTarget - followPos;
    if (Math.abs(diff) < 0.5) { row.scrollLeft = followTarget; mirrorSl = row.scrollLeft; return; }
    followPos += diff * 0.2;
    row.scrollLeft = followPos;
    mirrorSl = row.scrollLeft;
    followRAF = requestAnimationFrame(followStep);
  }
  // (Re)start the follow loop toward the current `followTarget`.
  // A start while the loop is live keeps the float model, which cannot go stale because every external scrollLeft writer calls stopFollow() first.
  function startFollow() {
    if (!followRAF) {
      followPos = row.scrollLeft;
      followRAF = requestAnimationFrame(followStep);
    }
  }

  // Measured once and reused: a parked bar still takes the scroll-event storm of a pinch,
  // so the per-event path must stay pure arithmetic with no layout reads.
  let geomValid = false;
  let gPad = 8;
  let gStride = CELL_W + 8;
  let gRowW = 0;
  let gMaxScroll = 0;
  let gTrackW = 0;
  function measureGeom() {
    // The wind bar spans the strip, so its track width is readable even while the row is empty (a rebuild deferred by the tuck).
    gTrackW = stripElem.clientWidth;
    if (!cells.length || row.clientWidth === 0) return; // a hidden row would cache zeros, so keep the fallbacks and retry on the next use
    gPad = cells[0].offsetLeft;
    gStride = cells.length > 1 ? cells[1].offsetLeft - cells[0].offsetLeft : CELL_W + 8;
    gRowW = row.clientWidth;
    gMaxScroll = Math.max(0, row.scrollWidth - row.clientWidth);
    geomValid = true;
  }
  function geom() { if (!geomValid) measureGeom(); }

  /** Strip scroll offset that centers a (possibly fractional) page in the row. */
  function targetForPage(pageFloat) {
    geom();
    return Math.max(0, Math.min(gMaxScroll, gPad + pageFloat * gStride + CELL_W / 2 - gRowW / 2));
  }

  // Rest and mirror share ONE target, the continuous fractional reading position, so settling can never fight the mirror.
  // (Resting on the INTEGER active cell instead walked the bar out and straight back on every same-page viewer scroll.)
  // `mirrorOffset` is the hop guard: a scroll resuming from rest carries whatever offset accrued while parked, decaying as the scroll continues.
  const REST_MS = 180;
  // Zooms anchor at the finger, not the centre, so they shift the reading fraction by under half a page and a same-page pinch or double-tap cannot jiggle the bar.
  const FREEZE_PAGES = 0.75;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let restTimer = null;
  let resting = false; // the bar is parked (or gliding) onto the rest position
  let mirrorOffset = 0;
  let frozenFrac = 0; // the reading position the bar last parked on
  let mirrorSl = 0; // the last scrollLeft the mirror itself wrote

  /**
   * Rest the strip on the current reading position, instantly or (when `smooth`) via the ease loop.
   * @param {boolean} [smooth=true]
   */
  function positionForActive(smooth = true) {
    if (tucked || !cells[activePage]) return;
    resting = true;
    // A rest ends the offset's life (the resume re-seeds it); left stale it would skew the wind marker's zero point while parked.
    mirrorOffset = 0;
    // Rest on the fraction the mirror tracks, falling back to the integer active page around structural rebuilds, where the viewer's scroll geometry may not describe the new document yet.
    const f = scribe.scrollPageFraction();
    const rest = Number.isFinite(f) && Math.abs(f - activePage) <= 1
      ? Math.max(0, Math.min(pageCount - 1, f)) : activePage;
    frozenFrac = rest;
    followTarget = targetForPage(rest);
    renderVisible();
    if (!smooth || reduceMotion()) { stopFollow(); row.scrollLeft = followTarget; mirrorSl = row.scrollLeft; onFlip(); return; }
    startFollow();
  }

  /** The viewer scroll has been idle: glide the bar onto the reading position's rest. */
  function restSettle() {
    restTimer = null;
    if (destroyed || tucked || userOwns() || !cells[activePage]) return;
    if (resting) return;
    positionForActive();
  }

  /** Instantly rest the strip on the viewer's current page, cancelling any in-flight glide, so a surface covering the strip (the Pages room) can close onto it exactly as it will be revealed. */
  function park() {
    if (tucked) return;
    const cp = scribe.state && scribe.state.cp;
    if (cp && cp.n !== activePage) setActive(cp.n);
    positionForActive(false);
  }

  /**
   * Glide the strip home onto the reading position's rest.
   * A parked bar no longer unwinds on its own, so a caller that displaced the row itself must call this.
   */
  function settle() { if (!tucked) positionForActive(); }

  /**
   * Tuck the strip behind the dock and go dormant, or reveal it and resume.
   * @param {boolean} t
   * @param {boolean} animate
   */
  function applyTucked(t, animate) {
    const changed = tucked !== t;
    tucked = t;
    stripElem.classList.toggle('tucked', t);
    if (t && row.contains(document.activeElement)) {
      const home = tab || scribe.scrollContainer;
      if (home) home.focus({ preventScroll: true });
      if (row.contains(document.activeElement)) /** @type {HTMLElement} */ (document.activeElement).blur();
    }
    row.inert = t;
    if (!animate || reduceMotion()) {
      // Suppress the transform transition for an instant jump, flushing so it cannot animate from the old position later.
      stripElem.classList.add('dragging');
      stripElem.style.transform = t ? `translateY(${TUCK_TRAVEL}px)` : '';
      stripElem.getBoundingClientRect();
      stripElem.classList.remove('dragging');
    } else {
      stripElem.style.transform = t ? `translateY(${TUCK_TRAVEL}px)` : '';
    }
    // While tucked the dock doubles as the pull surface, so the browser must not claim vertical drags on it.
    if (tuckPullSurface) tuckPullSurface.style.touchAction = t ? 'none' : '';
    if (t) {
      stopFollow();
      if (restTimer) { clearTimeout(restTimer); restTimer = null; }
      resting = false;
      scribe.doc?.images?.setThumbFocus?.(null);
    } else if (changed) {
      if (dirty) {
        dirty = false;
        rebuild(scribe.state && scribe.state.cp ? scribe.state.cp.n : activePage);
      } else {
        positionForActive(false);
      }
    }
    onFlip();
  }

  /**
   * Tuck or reveal the bar on the host's behalf.
   * This never fires `onTuckChange`, which reports only the user's own gestures and taps.
   * @param {boolean} t
   * @param {boolean} [animate=true]
   */
  function setTucked(t, animate = true) { if (t !== tucked) applyTucked(t, animate); }

  // Mirror the viewer's continuous scroll: move the strip to the reader's fractional-page position.
  // A move within JUMP_GAP snaps 1:1 so the strip's velocity matches the scroll; a larger gap eases via the follow loop.
  const JUMP_GAP = (CELL_W + 8) * 3;
  function syncToViewer() {
    syncRAF = 0;
    if (destroyed) return;
    if (tucked) { onFlip(); return; }
    if (!cells.length) return;
    if (userOwns()) return;
    const f = scribe.scrollPageFraction();
    const frac = Number.isFinite(f) ? Math.max(0, Math.min(pageCount - 1, f)) : activePage;
    if (resting && Math.abs(frac - frozenFrac) <= FREEZE_PAGES) { onFlip(); return; }
    const target = targetForPage(frac);
    if (resting) {
      // Resume from the rest without a hop: carry the parked offset and let it decay below.
      resting = false;
      stopFollow();
      mirrorOffset = row.scrollLeft - target;
    }
    mirrorOffset *= 0.94;
    if (Math.abs(mirrorOffset) < 0.5) mirrorOffset = 0;
    if (Math.abs(target - row.scrollLeft) > JUMP_GAP && !reduceMotion()) {
      mirrorOffset = 0;
      followTarget = target;
      startFollow();
    } else {
      stopFollow();
      row.scrollLeft = target + mirrorOffset;
      mirrorSl = row.scrollLeft;
    }
    // At the document ends the write above clamps to an unchanged scrollLeft and fires no row scroll event, so drive the wind marker explicitly.
    onFlip();
  }
  function onViewerScroll() {
    if (!tucked) {
      if (restTimer) clearTimeout(restTimer);
      restTimer = setTimeout(restSettle, REST_MS);
    }
    if (!syncRAF) syncRAF = requestAnimationFrame(syncToViewer);
  }
  function ensureScrollSync() {
    if (scrollHost || !scribe.scrollContainer) return;
    scrollHost = scribe.scrollContainer;
    scrollHost.addEventListener('scroll', onViewerScroll, { passive: true });
  }

  /**
   * Mark page `n` active. Moves the highlight only; position stays owned by `syncToViewer`.
   * @param {number} n
   */
  function setActive(n) {
    ensureScrollSync();
    // A rebuild deferred by the tuck leaves `pageCount` describing the previous document.
    const pages = scribe.doc ? scribe.doc.inputData.pageCount : pageCount;
    if (n === activePage && cells[activePage]?.classList.contains('active')) return;
    // Left behind while tucked, the highlight would still be on the old page at the reveal, and the next page change would mark a second cell.
    cells[activePage]?.classList.remove('active');
    activePage = Math.max(0, Math.min(pages - 1, n));
    cells[activePage]?.classList.add('active');
    // Navigating to a page the strip already shows moves no scroll and fires no scroll event; recompute the fill now or it keeps the pre-navigation flip segment.
    onFlip();
    if (tucked) return;
    onViewerScroll();
  }

  /** @param {Event} e */
  function onCellClick(e) {
    // A tap is explicit navigation: release the glide hold so the mirror may recenter on the tapped page.
    userGlideT = -Infinity;
    scribe.displayPage(Number(/** @type {HTMLElement} */ (e.currentTarget).dataset.n), true, false);
  }

  /** @param {number} [page] */
  function rebuild(page = activePage) {
    ensureScrollSync();
    // Rebuilding a tucked strip would raster thumbnails nobody can see, so the reveal runs it instead.
    if (tucked) {
      dirty = true;
      onFlip();
      return;
    }
    row.textContent = '';
    cells = [];
    pageCount = scribe.doc ? scribe.doc.inputData.pageCount : 0;
    activePage = Math.max(0, Math.min(pageCount - 1, page || 0));
    for (let n = 0; n < pageCount; n += 1) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `scribe-strip-cell${n === activePage ? ' active' : ''}`;
      cell.dataset.n = String(n);
      cell.setAttribute('aria-label', `Page ${n + 1}`);
      const img = document.createElement('img');
      // A native image drag would steal an upward pull mid-gesture (pointercancel) and snap the room back.
      img.draggable = false;
      // The cached thumbnail raster is at the page's original orientation, so rotation is applied as a CSS transform.
      const rot = (scribe.doc && scribe.doc.pageMetrics[n] && scribe.doc.pageMetrics[n].rotation) || 0;
      if (rot % 180 === 90) {
        img.style.position = 'absolute';
        img.style.top = '50%';
        img.style.left = '50%';
        img.style.width = `${CELL_H}px`;
        img.style.height = `${CELL_W}px`;
        img.style.transform = `translate(-50%, -50%) rotate(${rot}deg)`;
      } else if (rot === 180) {
        img.style.transform = 'rotate(180deg)';
      }
      cell.appendChild(img);
      cell.addEventListener('click', onCellClick);
      row.appendChild(cell);
      cells.push(cell);
    }
    geomValid = false;
    // Wait a frame so offsetLeft is real before the first center.
    // The first center jumps instantly so a restored mid-document page does not flash an unwind on load.
    requestAnimationFrame(() => { if (!destroyed) { positionForActive(false); renderVisible(); } });
  }

  // ---- the wind bar ----
  // Wide enough to read as a position against the track, short enough not to be mistaken for a flip segment.
  const MARKER_PX = 10;

  function onFlip() {
    // A rebuild deferred by the tuck leaves the cells describing the previous document, so the marker divides by the live page count rather than the strip's own.
    const pages = scribe.doc ? scribe.doc.inputData.pageCount : 0;
    if (pages < 2) { prog.classList.remove('on'); return; }
    geom();
    const f = scribe.scrollPageFraction();
    const anchorFrac = Number.isFinite(f) ? Math.max(0, Math.min(1, f / (pages - 1))) : 0;
    let flipFrac = anchorFrac;
    // The parked row keeps whatever offset the last flip left, so a tucked bar would wind out a stale segment instead of showing the marker.
    if (!tucked && cells.length) {
      const sl = Math.max(0, Math.min(gMaxScroll, row.scrollLeft));
      const zero = Math.max(0, Math.min(gMaxScroll, mirrorSl));
      const DEAD = 4;
      const d = sl - zero;
      if (d > DEAD && zero < gMaxScroll) {
        flipFrac = anchorFrac + (1 - anchorFrac) * ((d - DEAD) / Math.max(1, gMaxScroll - zero - DEAD));
      } else if (d < -DEAD && zero > 0) {
        flipFrac = anchorFrac - anchorFrac * ((-d - DEAD) / Math.max(1, zero - DEAD));
      }
      flipFrac = Math.max(0, Math.min(1, flipFrac));
    }
    const trackW = gTrackW;
    let left = Math.min(anchorFrac, flipFrac) * trackW;
    let width = Math.abs(flipFrac - anchorFrac) * trackW;
    if (width < MARKER_PX) {
      left = Math.max(0, Math.min(trackW - MARKER_PX, left + width / 2 - MARKER_PX / 2));
      width = MARKER_PX;
    }
    progFill.style.left = `${left}px`;
    progFill.style.width = `${width}px`;
    prog.classList.add('on');
  }

  // ---- the recognition underlay ----
  /** @type {?ReturnType<typeof setTimeout>} */
  let recogTimer = null;

  /**
   * Draw the recognition underlay at `frac` of the track, the run's finished-page fraction, or clear it with `null`.
   * @param {?number} frac
   */
  function setRecognition(frac) {
    if (recogTimer) { clearTimeout(recogTimer); recogTimer = null; }
    if (frac === null) {
      recog.style.transition = 'none';
      recog.style.left = '0';
      recog.style.width = '0';
      recog.getBoundingClientRect();
      recog.style.transition = '';
      recog.style.background = '';
      return;
    }
    recog.style.background = '';
    recog.style.left = '0';
    recog.style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  }

  /**
   * Play the run's completion animation, which ends with the underlay cleared.
   * The clear is invisible because the band has converged onto the reading marker by then, so it needs no fade.
   */
  function finishRecognition() {
    if (recogTimer) clearTimeout(recogTimer);
    if (reduceMotion()) { setRecognition(null); return; }
    recog.style.transition = '';
    recog.style.background = 'var(--scribe-accent)';
    recog.style.left = '0';
    recog.style.width = '100%';
    recogTimer = setTimeout(() => {
      // Re-anchor the beat's percentage width in px, because a width transition from % to px does not interpolate.
      recog.style.width = `${stripElem.clientWidth}px`;
      recog.getBoundingClientRect();
      recog.style.transition = 'left .55s ease, width .55s ease';
      recog.style.left = progFill.style.left || '0px';
      recog.style.width = progFill.style.width || `${MARKER_PX}px`;
      recogTimer = setTimeout(() => setRecognition(null), 620);
    }, 600);
  }
  // A scroll frame while the user owns the strip is their own motion (the mirror is muted then), so it extends the glide window until the fling has actually died out.
  row.addEventListener('scroll', () => {
    if (userOwns()) userGlideT = performance.now();
    onFlip();
    renderVisible();
  });
  // A resize changes the centering math and the wind track width, so a parked bar's cached geometry and marker both go stale.
  const geomObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => { geomValid = false; onFlip(); }) : null;
  if (geomObserver) geomObserver.observe(row);

  // A touch is the user taking over to flip: stop the follow so it does not fight them, and hold the mirror off until the touch and any fling it launches settle.
  // Tracked on the strip, not the row: ups and cancels still arrive here after a pull transfers pointer capture to the strip, so a hold can never leak.
  stripElem.addEventListener('pointerdown', (e) => { holdIds.add(e.pointerId); stopFollow(); }, { passive: true });
  const endHold = (e) => {
    if (holdIds.delete(e.pointerId) && holdIds.size === 0) userGlideT = performance.now();
  };
  stripElem.addEventListener('pointerup', endHold, { passive: true });
  stripElem.addEventListener('pointercancel', endHold, { passive: true });

  function setVisible(v) {
    visibleOn = v;
    stripElem.classList.toggle('on', v);
    // Wait one frame so the just-shown strip has real widths: a fill computed at the hidden strip's zero track width parks at 0.
    if (v) {
      geomValid = false;
      requestAnimationFrame(() => { if (!destroyed) { renderVisible(); onFlip(); } });
    } else {
      // A hidden strip is idle: drop its focus hint so it stops skewing the background render order.
      scribe.doc?.images?.setThumbFocus?.(null);
    }
  }

  function destroy() {
    destroyed = true;
    stopFollow();
    if (restTimer) clearTimeout(restTimer);
    if (recogTimer) clearTimeout(recogTimer);
    if (syncRAF) cancelAnimationFrame(syncRAF);
    if (scrollHost) scrollHost.removeEventListener('scroll', onViewerScroll);
    if (geomObserver) geomObserver.disconnect();
    stripElem.remove();
  }

  return {
    stripElem, tabElem: tab, setActive, park, settle, rebuild, setVisible, setTucked, isTucked: () => tucked, setRecognition, finishRecognition, destroy,
  };
}
