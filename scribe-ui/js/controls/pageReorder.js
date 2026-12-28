// Drag-to-reorder subsystem for the page-thumbnails rail (see panels.js).
// Lifts the pressed page(s) into a floating ghost, shows the insertion line, auto-scrolls at the rail edges,
// and commits single- or multi-page moves in place by permuting the already-decoded thumbnails rather than re-rendering.
// All shared state and the core rail callbacks are reached through the `ctx` object built by `createThumbnailPanel`.

/** @typedef {import('./panels.js').ThumbRow} ThumbRow */

// Duration in ms of the row slide played when pages are reordered in place, so a move reads as a move rather than a snap.
// Also drives the page-delete neighbour slide in panels.js.
export const REORDER_SLIDE_MS = 160;
// Pointer travel in px from the press before a gesture becomes a drag; below it the press stays a plain click/selection.
const DRAG_THRESHOLD = 5;
// Pointer distance from the scroll area's top/bottom edge that auto-scrolls the rail during a drag, and its speed.
const AUTOSCROLL_EDGE = 36;
const AUTOSCROLL_EDGE_BOTTOM = 90;
const AUTOSCROLL_SPEED = 14;

// Touch-reorder gesture thresholds, for any touch outside the phone room's modes: hold to lift; a sideways slide first gathers a contiguous run.
const LIFT_HOLD_MS = 250; // still-press before a page lifts for reorder
const LIFT_MOVE_SLOP = 9; // finger travel that cancels the lift (read as a scroll) before it fires
const SWEEP_DX = 12; // horizontal travel before the lift that starts a run-gathering sweep
const SWEEP_SETTLE_MS = 240; // pause during a sweep that collapses the gathered run into the hand
const MENU_SLOP = 8; // a lift released within this (never dragged) opens the page menu instead of moving

// Phone Pages-room gestures (see ReorderContext.roomMode).
const PEEK_HOLD_MS = 300; // still-press before the page preview shows
const PEEK_WARM_MS = 100; // still-press before the preview's crisp render starts warming, so it can open sharp
const DBL_TAP_MS = 300; // second browse-mode tap on the same page within this closes the room onto that page
// Pointer + scroll travel in px since the last committed insertion gap before a different gap may commit.
// Without it, a finger resting on a razor-thin derivation boundary (or a mid-reflow cell sliding under a still finger) re-derives alternating gaps, shuffling the preview back and forth.
const GAP_HYSTERESIS = 12;
// How long a touch drag must target the same insertion gap before the cells reflow to open it, since reflowing at every crossed gap reads as a disorienting swirl on a long move.
// The settle gates only the preview; a release always commits immediately.
const REFLOW_SETTLE_MS = 250;

/** One in-flight mouse drag on the thumbnail rail/grid: the ghost + insertion-line front-end. */
export class ThumbDrag {
  /** @param {number} from @param {number} startX @param {number} startY */
  constructor(from, startX, startY) {
    /** Page index pressed to start the drag. */
    this.from = from;
    /** Whether the whole multi-selection is moving, not just `from`. */
    this.group = false;
    /** Indices of every page being dragged; kept mounted so their thumbnails survive a long drag. */
    this.pages = new Set([from]);
    /** Pointer position at press, for the click/drag threshold. */
    this.startX = startX;
    this.startY = startY;
    /** Whether the press has crossed the threshold into a drag. */
    this.started = false;
    /** @type {?HTMLElement} Floating copy of the page tracking the cursor. */
    this.ghost = null;
    /** @type {?HTMLElement} Insertion-position accent line. */
    this.line = null;
    /** Current insertion gap (0..pageCount). */
    this.gap = -1;
    /** Edge auto-scroll direction (-1, 0, 1). */
    this.autoDir = 0;
    /** Auto-scroll animation-frame handle. */
    this.rafId = 0;
    /** Last pointer position, so edge auto-scroll can re-derive the gap and insertion line under a still pointer. */
    this.lastX = startX;
    this.lastY = startY;
    /** Offset of the grab point within the thumbnail. */
    this.grabDX = 0;
    this.grabDY = 0;
    /** Whether the drag scrolls the rail instead of reordering, which is what an unarmed rail does. */
    this.scrollMode = false;
    /** Rail scrollTop anchor for a scroll-mode drag. */
    this.scroll0 = 0;
  }
}

/** One in-flight touch gesture on the thumbnail rail/grid: a hold-to-lift reorder, a sideways run sweep, a hold peek, a browse tap, or a checkbox range paint. */
class ThumbTouch {
  /** @param {PointerEvent} e @param {number} n - Pressed page index. @param {?('browse'|'edit')} mode - `ctx.roomMode` at press. @param {number} scrollTop - The rail's scroll position at press. */
  constructor(e, n, mode, scrollTop) {
    /** Page under the finger; a peek slides it to the hovered page. */
    this.primaryN = n;
    this.mode = mode;
    /** Whether the gesture is a checkbox range paint. */
    this.painting = false;
    /** Selection state a paint spreads to crossed pages. */
    this.paintWant = false;
    /** Pointer position at press, for the slop/sweep thresholds. */
    this.startX = e.clientX;
    this.startY = e.clientY;
    /** Last pointer position, so edge auto-scroll keeps working under a still finger. */
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    /** Pointer owning the gesture. */
    this.pointerId = e.pointerId;
    /** Pressed page index, the fixed end of a sweep run. */
    this.startIdx = n;
    /** Whether several pages are carried. */
    this.group = false;
    /** Indices of every carried page. */
    this.pages = new Set([n]);
    /** The press caught a gliding grid, so native scrolling owns the gesture. */
    this.scrollOnly = false;
    /** The page(s) are up and riding the ghost. */
    this.lifted = false;
    /** A sideways slide is gathering a contiguous run. */
    this.sweeping = false;
    /** The hold-to-peek preview is showing. */
    this.peeking = false;
    /** The pointer travelled past the menu slop while lifted, so release commits instead of opening the menu. */
    this.moved = false;
    /** Committed insertion gap (0..pageCount). */
    this.gap = n;
    /** Gap the cells last reflowed open for, or -1. */
    this.reflowedGap = -1;
    /** Pointer and scroll position when `gap` last committed (the hysteresis anchor). */
    this.gapX = e.clientX;
    this.gapY = e.clientY;
    this.gapScroll = scrollTop;
    /** @type {number|ReturnType<typeof setTimeout>} Hold-to-lift/peek timer; 0 when idle. */
    this.holdT = 0;
    /** @type {number|ReturnType<typeof setTimeout>} Peek crisp-render warm-up timer; 0 when idle. */
    this.warmT = 0;
    /** @type {?(number|ReturnType<typeof setTimeout>)} Sweep-pause collapse timer. */
    this.settleT = 0;
    /** @type {number|ReturnType<typeof setTimeout>} Gap-reflow settle timer; 0 when idle. */
    this.reflowT = 0;
    /** Edge auto-scroll animation-frame handle; 0 when idle. */
    this.rafId = 0;
    /** @type {?HTMLDivElement} Floating copy of the carried page(s) tracking the finger. */
    this.ghost = null;
    /** @type {?HTMLDivElement} Insertion-position accent line. */
    this.line = null;
    /** Offset of the grab point within the ghost. */
    this.grabDX = 0;
    this.grabDY = 0;
    /** Inclusive page bounds of the highlighted sweep run. */
    this.runLo = n;
    this.runHi = n;
    /** @type {?Array<HTMLDivElement>} Dashed drop-seat outlines, one per carried page, created lazily by the reflow preview. */
    this.slots = null;
  }
}

/**
 * The slice of `createThumbnailPanel`'s state and callbacks the reorder subsystem reads and drives.
 * Geometry arrays and reassignable scalars are exposed as live getters/setters so a write on either side is seen by the other.
 * @typedef {object} ReorderContext
 * @property {import('../../viewer.js').ScribeViewer} scribe
 * @property {HTMLDivElement} scrollElem - The scrollable rail content area.
 * @property {HTMLDivElement} panelElem - The panel root (focused when a drag starts).
 * @property {HTMLDivElement} batchBar - The floating batch-action pill, hidden during a drag.
 * @property {Set<number>} selected - The batch selection (mutated in place by the core).
 * @property {Map<number, ThumbRow>} mounted - The currently mounted rows (mutated in place).
 * @property {number} PAD - Panel top padding in px.
 * @property {number[]} offsets - Cumulative row tops (live).
 * @property {number[]} heights - Full row heights (live).
 * @property {number[]} lefts - Per-cell left offsets in px (live), equal to `PAD` in single-column mode.
 * @property {number} pageCount - Page count of the current document (live).
 * @property {number} THUMB_W - Thumbnail image (cell) width in px.
 * @property {number} gridCols - Column count in the panel (live), 1 in rail mode or more in grid mode.
 * @property {number[]} rowStrides - Per-row vertical stride in px (live), indexed by grid row and empty in rail mode.
 * @property {(y: number) => number} rowAt - Largest page index whose row top is at or above content-y `y` (live geometry).
 * @property {number} GRID_GAP - Gap in px between grid cells.
 * @property {number} activePage - The single page shown in the main viewer, re-keyed on a move.
 * @property {?ThumbDrag} drag - The in-flight drag, or null.
 * @property {boolean} suppressClick - Set so the click ending a drag does not also select.
 * @property {() => void} computeGeometry
 * @property {(entry: ThumbRow, n: number) => void} restyleRow
 * @property {(immediate?: boolean) => void} updateWindow
 * @property {() => void} updateBatchToolbar
 * @property {(fn: (n: number) => number) => void} remapSelection
 * @property {() => void} closeContextMenu
 * @property {(clientX: number, clientY: number, n: number) => void} openContextMenu - Open the per-page menu (touch release-in-place).
 * @property {() => void} cancelCut
 * @property {?('browse'|'edit')} roomMode - Phone Pages-room interaction mode, or null outside the room.
 *   'browse' is read-only and 'edit' enables page edits.
 * @property {boolean} pageEditMode - Whether the desktop Edit Pages mode is on.
 * @property {() => boolean} pageEditArmed - Whether dragging reorders pages.
 *   When false, dragging scrolls the rail and touch lift is disabled.
 * @property {() => boolean} gridInMotion - Whether the grid scrolled within the last settle window.
 * @property {(n: number) => void} peekShow - Show (or slide to) the hold-to-peek page preview.
 * @property {() => void} peekHide
 * @property {(n: number) => void} peekWarm - Start the preview's crisp render during a still press, ahead of the preview popping.
 * @property {() => void} peekWarmEnd - Drop a warm render the press never consumed.
 * @property {(n: number) => void} openPage - Make page `n` current and close the Pages view.
 * @property {(n: number) => void} goToPage - Make page `n` current, leaving the Pages view open.
 * @property {(n: number) => void} togglePageSelect - Toggle page `n` in the checkbox selection.
 * @property {(n: number, want: boolean) => void} setPageSelect - Set page `n`'s selection to `want` (checkbox range paint).
 * @property {() => void} clearSelection - Empty the page selection and resync the UI.
 */

/**
 * New index of the page currently at old index `oi` after the page at `from` is moved to `to`.
 * @param {number} oi @param {number} from @param {number} to @returns {number}
 */
function newIndexFor(oi, from, to) {
  if (oi === from) return to;
  if (from < to) return oi > from && oi <= to ? oi - 1 : oi;
  return oi >= to && oi < from ? oi + 1 : oi;
}

/**
 * New index of the page at old index `oi` after the pages in `sortedSel` are pulled out and re-inserted as a block starting at `to` (a post-removal index).
 * Mirrors `ScribeDoc.movePages`.
 * @param {number} oi
 * @param {Array<number>} sortedSel
 * @param {number} to
 * @returns {number}
 */
function multiMoveIndex(oi, sortedSel, to) {
  const rank = sortedSel.indexOf(oi);
  if (rank >= 0) return to + rank;
  const reduced = oi - sortedSel.filter((s) => s < oi).length;
  return reduced < to ? reduced : reduced + sortedSel.length;
}

/**
 * Slide the displaced rows for a reorder by transitioning each non-dragged row's `top` so it visibly slides to its new slot.
 * The transition is cleared once the slide ends so later `top` changes (scroll, remounts) stay instant.
 * Call before the rows are restyled to their new positions.
 * @param {Array<[number, ThumbRow]>} snapshot - The [oldIndex, row] pairs being repositioned.
 * @param {Set<number>} movedOld - Old indices of the dragged page(s), which fly in rather than slide.
 * @param {?Set<number>} noSlide - Old indices to leave un-slid, whose screen position the caller holds fixed itself.
 */
function slideRows(snapshot, movedOld, noSlide) {
  /** @type {Array<ThumbRow>} */
  const sliding = [];
  for (const [oi, entry] of snapshot) {
    if (movedOld.has(oi) || (noSlide && noSlide.has(oi))) continue;
    // Cells move in both axes when the grid reflows around a drop, so slide top and left (left is a no-op in the rail).
    entry.thumbElem.style.transition = `top ${REORDER_SLIDE_MS}ms ease, left ${REORDER_SLIDE_MS}ms ease`;
    sliding.push(entry);
  }
  setTimeout(() => {
    for (const e of sliding) e.thumbElem.style.transition = '';
  }, REORDER_SLIDE_MS + 20);
}

/**
 * One page copy's trip across the screen, in viewport coordinates.
 * @typedef {Object} PageFlight
 * @property {HTMLImageElement} img - The page image to copy.
 * @property {{left: number, top: number, width: number, height: number}} from - Where the copy starts.
 * @property {{left: number, top: number, width: number, height: number}} to - Where the copy lands.
 * @property {number} [rot] - Tilt in degrees at the start.
 * @property {number} [opacity] - Opacity at the start.
 * @property {boolean} [fade] - Fade out on the way.
 * @property {'contain'|'cover'} [fit] - How the image fills the copy.
 * @property {{boxShadow: string, borderRadius: string, backgroundColor: string}} [land] - The look the copy arrives in, transitioned from the lifted look over the flight.
 */

/**
 * Fly page copies across the screen and remove them once they land.
 * @param {Array<PageFlight>} flights
 * @param {number} ms - Flight duration.
 * @param {HTMLElement} [parent] - Where the copies are drawn, document.body unless given.
 * @returns {Promise<void>} Resolves once the copies are gone.
 */
export function flyCopies(flights, ms, parent = document.body) {
  /** @type {Array<HTMLElement>} */
  const clones = [];
  flights.forEach((f, i) => {
    const clone = document.createElement('div');
    clone.style.cssText = 'position:fixed;margin:0;overflow:hidden;background:#fff;border-radius:2px;'
      + `box-shadow:0 8px 22px rgba(0,0,0,.45);pointer-events:none;z-index:${9999 - i};transform-origin:50% 50%;`
      + `left:${f.from.left}px;top:${f.from.top}px;width:${f.from.width}px;height:${f.from.height}px;`
      + `transform:rotate(${f.rot || 0}deg);opacity:${f.opacity ?? 1}`;
    const imgClone = pictureCopy(f.img);
    // A rotated page carries inline sizing already.
    // An upright one relies on a scoped rule that does not reach document.body.
    if (!imgClone.style.width) { imgClone.style.width = '100%'; imgClone.style.height = '100%'; }
    // The source may be blanked while its copy flies.
    // The copy must not inherit that.
    imgClone.style.opacity = '';
    imgClone.style.filter = '';
    imgClone.style.objectFit = f.fit || 'contain';
    // A covering copy shows the page's top, like the folder papers it lands in.
    // A contained one centers the page, like the thumbnail it lands on, so the page holds still when the real image takes over.
    imgClone.style.objectPosition = f.fit === 'cover' ? 'top' : 'center';
    imgClone.style.display = 'block';
    clone.appendChild(imgClone);
    parent.appendChild(clone);
    clones.push(clone);
  });
  // A layout read commits the start boxes before the transitions arm.
  if (clones.length) clones[0].getBoundingClientRect();
  clones.forEach((clone, i) => {
    const f = flights[i];
    const eased = ['left', 'top', 'width', 'height', 'transform', 'opacity', ...(f.land ? ['box-shadow', 'border-radius', 'background-color'] : [])];
    clone.style.transition = eased.map((p) => `${p} ${ms}ms ease`).join(', ');
    clone.style.left = `${f.to.left}px`;
    clone.style.top = `${f.to.top}px`;
    clone.style.width = `${f.to.width}px`;
    clone.style.height = `${f.to.height}px`;
    clone.style.transform = 'rotate(0deg)';
    clone.style.opacity = f.fade ? '0' : '1';
    if (f.land) {
      clone.style.boxShadow = f.land.boxShadow;
      clone.style.borderRadius = f.land.borderRadius;
      clone.style.backgroundColor = f.land.backgroundColor;
    }
  });
  return new Promise((resolve) => {
    setTimeout(() => {
      for (const clone of clones) clone.remove();
      resolve();
    }, ms + 20);
  });
}

/**
 * Fly each just-dropped page from where it was released to its destination slot, then reveal the real rows.
 * The caller keeps the real rows hidden (opacity 0) until their copy arrives, so no duplicate shows mid-flight.
 * @param {?HTMLElement} ghost - The drag ghost (on `document.body`); removed here, its position is the flight start.
 * @param {Array<ThumbRow>} targetEntries - The dropped rows, revealed as their copies land.
 */
function dealRows(ghost, targetEntries) {
  const startRect = ghost ? ghost.getBoundingClientRect() : null;
  if (ghost) ghost.remove();
  const reveal = () => {
    for (const entry of targetEntries) { entry.thumbElem.style.opacity = ''; entry.thumbElem.style.transition = ''; }
  };
  if (!startRect || targetEntries.length === 0) {
    reveal();
    return;
  }
  // Cap the flown copies so a very large multi-page drop does not spawn a swarm; any pages beyond the cap just appear.
  const FLY_CAP = 24;
  const flying = targetEntries.slice(0, FLY_CAP);
  for (const entry of targetEntries.slice(FLY_CAP)) entry.thumbElem.style.opacity = '';
  /** @type {Parameters<typeof flyCopies>[0]} */
  const flights = [];
  flying.forEach((entry, i) => {
    const box = entry.imgElem.parentElement;
    const destRect = box ? box.getBoundingClientRect() : null;
    if (!destRect || destRect.width === 0) return;
    // Start each copy stacked at the cursor in the drag ghost's fan order (front copy on top) for a seamless hand-off.
    const off = Math.min(i, 2) * 7;
    flights.push({
      img: entry.imgElem,
      from: {
        left: startRect.left + off, top: startRect.top + off, width: destRect.width, height: destRect.height,
      },
      to: destRect,
    });
  });
  flyCopies(flights, REORDER_SLIDE_MS).then(reveal);
}

/**
 * The items a drag ghost fans, front first.
 * They are the grabbed item and its nearest carried neighbors, alternating before and after it, at most three in all.
 * An entry's `dir` is -1 for an item before the grabbed one, 1 for one after, and 0 for the grabbed item.
 * @template T
 * @param {T} primary
 * @param {Array<T>} items - The carried items in display order, `primary` among them.
 * @param {(item: T) => boolean} [usable] - Whether an item can be drawn; the rest are skipped.
 * @returns {Array<{item: T, dir: number}>}
 */
export function fanOrder(primary, items, usable = () => true) {
  /** @type {Array<{item: T, dir: number}>} */
  const out = [];
  if (usable(primary)) out.push({ item: primary, dir: 0 });
  const k = items.indexOf(primary);
  for (let step = 1; out.length < 3 && (k - step >= 0 || k + step < items.length); step += 1) {
    if (k - step >= 0 && usable(items[k - step])) out.push({ item: items[k - step], dir: -1 });
    if (out.length < 3 && k + step < items.length && usable(items[k + step])) out.push({ item: items[k + step], dir: 1 });
  }
  return out;
}

/**
 * A free-standing copy of a row's picture, carrying the row image's inline styles.
 * @param {HTMLImageElement} img
 * @returns {HTMLImageElement | HTMLCanvasElement}
 */
function pictureCopy(img) {
  // A copied element would fetch its URL again, which fails once the document that owned the picture has revoked it.
  if (img.complete && img.naturalWidth > 0) {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx2d = canvas.getContext('2d');
    if (ctx2d) {
      try {
        ctx2d.drawImage(img, 0, 0);
        canvas.style.cssText = img.style.cssText;
        return canvas;
      } catch { /* An undrawable picture falls back to the element copy below. */ }
    }
  }
  return /** @type {HTMLImageElement} */ (img.cloneNode(true));
}

/**
 * Build a floating drag ghost showing up to three fanned page images with an optional count badge.
 * @param {Array<{img: HTMLImageElement, dir: number}>} cards - Cards front first (already capped by the caller).
 *   dir is -1 for a page before the grabbed one (fans left), 1 for after (fans right), 0 for the front card.
 * @param {{width: number, height: number}} rect - Size of the front card.
 * @param {number} badgeCount - Total pages moving; a badge shows when >1.
 * @param {HTMLElement} [parent] - Where the ghost is drawn, document.body unless given.
 * @returns {HTMLDivElement}
 */
export function buildGhost(cards, rect, badgeCount, parent = document.body) {
  const ghost = document.createElement('div');
  ghost.style.cssText = 'position:fixed;margin:0;pointer-events:none;z-index:9999;'
    + `width:${rect.width}px;height:${rect.height}px`;
  const cardCount = cards.length;
  // Depth of each fanned card within its own side, so companions on opposite sides sit at the same depth while a one-sided fan steps outward card by card.
  const depth = [];
  const perSide = { '-1': 0, 1: 0 };
  for (let i = 0; i < cardCount; i += 1) depth.push(i === 0 ? 0 : (perSide[cards[i].dir] += 1));
  // Build back-to-front so the grabbed page sits on top at the cursor, the rest fanning down behind it toward the side of the document their page comes from.
  // Only the fanned cards are tilted, keeping the front card flat so a tiny accidental drag does not flash a rotation.
  for (let i = cardCount - 1; i >= 0; i -= 1) {
    const card = document.createElement('div');
    const off = depth[i] * 7;
    const dir = cards[i].dir || 1;
    const rot = i === 0 ? 0 : dir * (2 + depth[i] * 3);
    card.className = 'scribe-ghost-card';
    card.dataset.rot = String(rot);
    card.style.cssText = 'position:absolute;left:0;top:0;margin:0;overflow:hidden;background:#fff;border-radius:2px;'
      + `box-shadow:0 8px 22px rgba(0,0,0,.45);width:${rect.width}px;height:${rect.height}px;opacity:.95;`
      + `transform:translate(${dir * off}px,${off}px) rotate(${rot}deg);z-index:${cardCount - i}`;
    const srcImg = cards[i].img;
    if (srcImg) {
      const img = pictureCopy(srcImg);
      // A rotated page carries inline sizing already.
      // The upright case relies on the scoped rule, which does not reach `document.body`, so give it the same fit explicitly.
      if (!img.style.width) { img.style.width = '100%'; img.style.height = '100%'; }
      img.style.objectFit = 'contain';
      img.style.display = 'block';
      card.appendChild(img);
    }
    ghost.appendChild(card);
  }
  if (badgeCount > 1) {
    const badge = document.createElement('div');
    badge.textContent = String(badgeCount);
    badge.style.cssText = 'position:absolute;top:5px;right:5px;min-width:18px;height:18px;padding:0 6px;z-index:10;'
      + 'display:flex;align-items:center;justify-content:center;border-radius:4px;background:rgba(24,27,30,.92);'
      + 'border:1px solid rgba(255,255,255,.25);color:#fff;font:600 11px sans-serif;box-sizing:border-box';
    ghost.appendChild(badge);
  }
  parent.appendChild(ghost);
  return ghost;
}

/**
 * Wire drag-to-reorder onto the thumbnail rail.
 * Returns the per-row pointerdown handler (attached in each mounted row) and a teardown that aborts an in-flight drag.
 * @param {ReorderContext} ctx
 * @returns {{
 *   onThumbPointerDown: (e: PointerEvent, n: number) => void,
 *   onThumbTouchEnd: (e: TouchEvent) => void,
 *   onChkPointerDown: (e: PointerEvent, n: number) => void,
 *   cancelDrag: () => void,
 *   insertionGapAt: (clientX: number, clientY: number) => number,
 *   placeInsertLineAt: (line: HTMLElement, g: number) => void,
 * }}
 */
export function installPageReorder(ctx) {
  /**
   * Insertion gap (0..pageCount) under the cursor.
   * @param {number} clientX @param {number} clientY @returns {number}
   */
  function insertionGapAt(clientX, clientY) {
    const rect = ctx.scrollElem.getBoundingClientRect();
    const contentY = clientY - rect.top + ctx.scrollElem.scrollTop - ctx.PAD;
    if (ctx.gridCols <= 1) {
      let g = 0;
      while (g < ctx.pageCount && contentY > ctx.offsets[g] + ctx.heights[g] / 2) g += 1;
      return g;
    }
    const cols = ctx.gridCols;
    // Below the last row the void means the end of the document.
    // The row clamp below would otherwise resolve it to an x-dependent slot inside the last row.
    if (contentY > ctx.offsets[ctx.pageCount - 1] + ctx.heights[ctx.pageCount - 1]) return ctx.pageCount;
    const rows = Math.ceil(ctx.pageCount / cols);
    const row = Math.max(0, Math.min(rows - 1, Math.floor(ctx.rowAt(contentY) / cols)));
    const contentX = clientX - rect.left;
    let col = 0;
    while (col < cols && contentX > ctx.PAD + col * (ctx.THUMB_W + ctx.GRID_GAP) + ctx.THUMB_W / 2) col += 1;
    return Math.max(0, Math.min(ctx.pageCount, row * cols + col));
  }

  /**
   * Cards for the drag ghost, front first: the grabbed page, then its nearest carried neighbours, capped at two so a large selection still shows a tidy fan.
   * Each card is tagged with the side of the document its page comes from, so the fan mirrors the pages' real relative positions.
   * @param {number} primaryN
   * @param {Array<number>} pages
   * @returns {Array<{img: HTMLImageElement, dir: number}>}
   */
  function ghostCards(primaryN, pages) {
    const sorted = [...pages].sort((a, b) => a - b);
    return fanOrder(primaryN, sorted, (m) => !!ctx.mounted.get(m)?.imgElem)
      .map(({ item, dir }) => ({ img: /** @type {HTMLImageElement} */ (/** @type {ThumbRow} */ (ctx.mounted.get(item)).imgElem), dir }));
  }

  /**
   * Content top of the insertion line for gap `g`.
   * @param {number} g @returns {number}
   */
  function insertLineTop(g) {
    if (ctx.pageCount === 0) return 0;
    const last = ctx.pageCount - 1;
    if (g < ctx.pageCount) return ctx.offsets[g];
    return ctx.gridCols <= 1 ? ctx.offsets[last] + ctx.heights[last] : ctx.offsets[last];
  }

  /**
   * Position an insertion-indicator line for gap `g`.
   * Takes the `line` element because the reorder drag and the file-drop preview each own a separate `.scribe-thumb-insert`.
   * @param {HTMLElement} line
   * @param {number} g
   */
  function placeInsertLineAt(line, g) {
    if (ctx.gridCols <= 1) {
      // Rail: a horizontal line over the single column, aligned to the thumbnail (which the panel can now be wider than).
      line.classList.remove('vertical');
      line.style.left = `${ctx.PAD}px`;
      line.style.right = 'auto';
      line.style.width = `${ctx.THUMB_W}px`;
      line.style.height = '';
      line.style.top = `${ctx.PAD + insertLineTop(g)}px`;
      return;
    }
    const cols = ctx.gridCols;
    const atEnd = g >= ctx.pageCount;
    const idx = atEnd ? ctx.pageCount - 1 : g;
    const cellLeft = ctx.PAD + (idx % cols) * (ctx.THUMB_W + ctx.GRID_GAP);
    line.classList.add('vertical');
    line.style.left = `${atEnd ? cellLeft + ctx.THUMB_W + ctx.GRID_GAP / 2 : cellLeft - ctx.GRID_GAP / 2}px`;
    line.style.top = `${ctx.PAD + insertLineTop(g)}px`;
    line.style.height = `${ctx.rowStrides[Math.floor(idx / cols)] - ctx.GRID_GAP}px`;
    line.style.width = '';
  }

  /**
   * Camera anchor for a drop whose source rows all sit above the scroll viewport.
   * Such a drop removes content from above the view, so restoring the absolute scroll would leave the camera over different pages.
   * Returns null for any other drop, which keeps the plain absolute restore.
   * @param {Set<number>} movedOld - Old indices of the pages being moved.
   * @param {Array<[number, ThumbRow]>} snapshot - The mounted [oldIndex, row] pairs at drop time.
   * @param {number} gap - The drop gap (0..pageCount).
   * @returns {?{lineTop: number, tops: Map<number, number>, lefts: Map<number, number>}}
   *   The insertion line's content top, plus each mounted row's old top/left for the slide-suppression check.
   */
  function farMoveAnchor(movedOld, snapshot, gap) {
    const vTop = ctx.scrollElem.scrollTop - ctx.PAD;
    for (const m of movedOld) {
      if (ctx.offsets[m] + ctx.heights[m] > vTop) return null;
    }
    const tops = new Map();
    const lefts = new Map();
    for (const [oi] of snapshot) {
      tops.set(oi, ctx.offsets[oi]);
      lefts.set(oi, ctx.lefts[oi]);
    }
    return { lineTop: insertLineTop(gap), tops, lefts };
  }

  /**
   * Scroll target and slide-suppression set for a far drop, from the pre-move `farMoveAnchor` capture.
   * Rows the compensation already holds in place on screen must not also slide, while rows near the seam still do.
   * @param {{lineTop: number, tops: Map<number, number>, lefts: Map<number, number>}} far
   * @param {number} keepScroll - The scroll position at drop time.
   * @param {Array<[number, ThumbRow]>} snapshot
   * @param {Set<number>} movedOld
   * @param {(oi: number) => number} remap - Old index to new index for this move.
   * @param {number} to - New index of the first dropped page.
   * @returns {{scrollTarget: number, noSlide: Set<number>}}
   */
  function farMoveScroll(far, keepScroll, snapshot, movedOld, remap, to) {
    // Floored at scroll 0, so the slide-suppression check below sees the scroll that actually lands.
    const delta = Math.max(-keepScroll, ctx.offsets[to] - far.lineTop);
    const noSlide = new Set();
    for (const [oi] of snapshot) {
      if (movedOld.has(oi)) continue;
      const ni = remap(oi);
      if (Math.abs(ctx.offsets[ni] - far.tops.get(oi) - delta) < 0.5 && ctx.lefts[ni] === far.lefts.get(oi)) noSlide.add(oi);
    }
    return { scrollTarget: keepScroll + delta, noSlide };
  }

  /**
   * Move a page and update the rail in place, reusing the already-decoded thumbnails.
   * A full `rebuild` would revoke and re-render every image, flashing the rail white, so instead it permutes the existing images,
   * relocating and relabelling rows rather than tearing them down.
   * `updateWindow` then settles the visible set, reusing each kept row's image and rendering only genuinely-new positions.
   * @param {number} from
   * @param {number} to
   * @param {number} gap - The drop gap the move was derived from, where the insertion line stood.
   * @returns {Array<ThumbRow>} The dragged row, now placed (hidden) at its destination slot, for the ghost to settle onto.
   */
  function reorderPages(from, to, gap) {
    ctx.cancelCut();
    const keepScroll = ctx.scrollElem.scrollTop;
    const snapshot = [...ctx.mounted];
    const movedOld = new Set([from]);
    // Captured before the move rewrites the geometry arrays.
    const far = farMoveAnchor(movedOld, snapshot, gap);
    ctx.mounted.clear();

    ctx.scribe.movePage(from, to);
    ctx.computeGeometry();
    // The active page and any selection follow their content to the new indices.
    if (ctx.activePage >= 0) ctx.activePage = newIndexFor(ctx.activePage, from, to);
    ctx.remapSelection((s) => newIndexFor(s, from, to));

    const landing = far ? farMoveScroll(far, keepScroll, snapshot, movedOld, (oi) => newIndexFor(oi, from, to), to) : null;
    // The pages the drop displaces slide around it (the dragged page itself is flown in by the ghost on release).
    slideRows(snapshot, movedOld, landing && landing.noSlide);
    /** @type {Array<ThumbRow>} */
    const movedEntries = [];
    for (const [oi, entry] of snapshot) {
      const ni = newIndexFor(oi, from, to);
      // Instant placement: dealRows measures the landing row this same frame, and a lingering slide transition would hand it a mid-flight rect.
      if (movedOld.has(oi)) entry.thumbElem.style.transition = 'none';
      ctx.restyleRow(entry, ni);
      ctx.mounted.set(ni, entry);
      if (movedOld.has(oi)) movedEntries.push(entry);
    }

    ctx.scrollElem.scrollTop = landing ? landing.scrollTarget : keepScroll;
    ctx.updateWindow();
    ctx.updateBatchToolbar();
    return movedEntries;
  }

  /**
   * Move every selected page to a contiguous block at drop gap `gap`, in place (the group-drag counterpart of `reorderPages`).
   * The pages keep their relative order and become the new selection at their landing indices.
   * @param {number} gap - Insertion gap in 0..pageCount.
   * @returns {Array<ThumbRow>|undefined} The dragged rows placed (hidden) at their slots for the ghost to settle onto, or undefined if nothing moved.
   */
  function moveSelection(gap) {
    if (ctx.selected.size === 0) return undefined;
    ctx.cancelCut();
    const sortedSel = [...ctx.selected].sort((a, b) => a - b);
    const to = gap - sortedSel.filter((s) => s < gap).length;
    // No move if the selection already forms a contiguous block starting at `to`.
    if (sortedSel.every((s, i) => s === to + i)) return undefined;
    const keepScroll = ctx.scrollElem.scrollTop;
    const snapshot = [...ctx.mounted];
    const movedOld = new Set(sortedSel);
    // Captured before the move rewrites the geometry arrays.
    const far = farMoveAnchor(movedOld, snapshot, gap);
    ctx.mounted.clear();

    ctx.scribe.movePages(sortedSel, to);
    ctx.computeGeometry();
    if (ctx.activePage >= 0) ctx.activePage = multiMoveIndex(ctx.activePage, sortedSel, to);
    ctx.remapSelection((s) => multiMoveIndex(s, sortedSel, to));

    const landing = far ? farMoveScroll(far, keepScroll, snapshot, movedOld, (oi) => multiMoveIndex(oi, sortedSel, to), to) : null;
    // The pages the drop displaces slide around them (the dragged pages are flown in by the ghost on release).
    slideRows(snapshot, movedOld, landing && landing.noSlide);
    /** @type {Array<ThumbRow>} */
    const movedEntries = [];
    for (const [oi, entry] of snapshot) {
      const ni = multiMoveIndex(oi, sortedSel, to);
      // Instant placement: dealRows measures the landing rows this same frame, and a lingering slide transition would hand it a mid-flight rect.
      // dealRows clears the 'none' when the copies land.
      if (movedOld.has(oi)) entry.thumbElem.style.transition = 'none';
      ctx.restyleRow(entry, ni);
      ctx.mounted.set(ni, entry);
      if (movedOld.has(oi)) movedEntries.push(entry);
    }

    ctx.scrollElem.scrollTop = landing ? landing.scrollTarget : keepScroll;
    ctx.updateWindow();
    ctx.updateBatchToolbar();
    return movedEntries;
  }

  /**
   * Lift the pressed page into a floating ghost and show the insertion line.
   * @param {number} clientX @param {number} clientY
   */
  function startDrag(clientX, clientY) {
    const d = ctx.drag;
    if (!d) return;
    d.started = true;
    ctx.suppressClick = true;
    ctx.closeContextMenu();
    // The floating pill is anchored to the selection's resting position, which the drag is about to disturb, so hide it for the duration.
    // `endDragVisuals` restores it.
    ctx.batchBar.style.display = 'none';
    // Dragging a page that is part of a 2+ selection moves the whole group; otherwise it is a single-page move.
    d.group = ctx.selected.has(d.from) && ctx.selected.size >= 2;
    // Track every page in the drag so `updateWindow` keeps their rows mounted even when they scroll far off-screen (e.g. dragging from page 1 to page 20).
    // Otherwise they would be unmounted, their thumbnails revoked, and they would flash white while re-rendering after the drop.
    d.pages = d.group ? new Set(ctx.selected) : new Set([d.from]);
    const entry = ctx.mounted.get(d.from);
    const srcBox = entry && entry.thumbElem.querySelector('.scribe-thumb-box');
    const rect = srcBox ? srcBox.getBoundingClientRect() : {
      left: clientX - ctx.THUMB_W / 2, top: clientY, width: ctx.THUMB_W, height: ctx.THUMB_W,
    };
    const dimSet = d.group ? ctx.selected : new Set([d.from]);
    for (const [n, ent] of ctx.mounted) if (dimSet.has(n)) ent.thumbElem.classList.add('dragging');

    d.ghost = buildGhost(ghostCards(d.from, d.group ? [...ctx.selected] : [d.from]), rect, d.group ? ctx.selected.size : 1);
    d.grabDX = clientX - rect.left;
    d.grabDY = clientY - rect.top;

    const line = document.createElement('div');
    line.className = 'scribe-thumb-insert';
    ctx.scrollElem.appendChild(line);
    d.line = line;

    document.body.style.cursor = 'grabbing';
    d.rafId = requestAnimationFrame(autoScrollTick);
    moveDrag(clientX, clientY);
  }

  /**
   * Track the cursor with the ghost and the insertion line, and arm edge auto-scroll.
   * @param {number} clientX @param {number} clientY
   */
  function moveDrag(clientX, clientY) {
    const d = ctx.drag;
    if (!d || !d.ghost || !d.line) return;
    d.lastX = clientX;
    d.lastY = clientY;
    d.ghost.style.left = `${clientX - d.grabDX}px`;
    d.ghost.style.top = `${clientY - d.grabDY}px`;
    d.gap = insertionGapAt(clientX, clientY);
    placeInsertLineAt(d.line, d.gap);
    const rect = ctx.scrollElem.getBoundingClientRect();
    const max = ctx.scrollElem.scrollHeight - ctx.scrollElem.clientHeight;
    if (clientY < rect.top + AUTOSCROLL_EDGE && ctx.scrollElem.scrollTop > 0) d.autoDir = -1;
    else if (clientY > rect.bottom - AUTOSCROLL_EDGE && ctx.scrollElem.scrollTop < max) d.autoDir = 1;
    else d.autoDir = 0;
  }

  /** While the pointer is held near an edge, scroll the rail and keep the insertion line under it. */
  function autoScrollTick() {
    const d = ctx.drag;
    if (!d || !d.started) return;
    if (d.autoDir !== 0) {
      const max = ctx.scrollElem.scrollHeight - ctx.scrollElem.clientHeight;
      const next = Math.max(0, Math.min(max, ctx.scrollElem.scrollTop + d.autoDir * AUTOSCROLL_SPEED));
      if (next !== ctx.scrollElem.scrollTop) {
        ctx.scrollElem.scrollTop = next;
        ctx.updateWindow();
        d.gap = insertionGapAt(d.lastX, d.lastY);
        if (d.line) placeInsertLineAt(d.line, d.gap);
      }
    }
    d.rafId = requestAnimationFrame(autoScrollTick);
  }

  /**
   * Remove the insertion line, edge-scroll loop, and drag styling, applying no move.
   * The ghost is removed too unless `keepGhost` is set, in which case the caller owns it (e.g. to fly it into the drop slot on release).
   * @param {ThumbDrag} d
   * @param {boolean} [keepGhost=false]
   */
  function endDragVisuals(d, keepGhost = false) {
    if (d.rafId) cancelAnimationFrame(d.rafId);
    if (d.ghost && !keepGhost) d.ghost.remove();
    if (d.line) d.line.remove();
    document.body.style.cursor = '';
    for (const [, entry] of ctx.mounted) entry.thumbElem.classList.remove('dragging');
    ctx.updateBatchToolbar();
  }

  /** @param {PointerEvent} e @param {number} n */
  function onThumbPointerDown(e, n) {
    ctx.suppressClick = false;
    // Pressing a thumbnail makes the rail the active pane, so the arrow keys navigate pages from here on.
    ctx.panelElem.focus({ preventScroll: true });
    // Touch uses the hold-to-lift / sweep-to-gather gesture (below); the mouse keeps the ghost + insertion-line drag.
    if (e.pointerType === 'touch') { onThumbTouchStart(e, n); return; }
    if (e.button !== 0) return;
    ctx.drag = new ThumbDrag(n, e.clientX, e.clientY);
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragUp);
  }

  /** @param {PointerEvent} e */
  function onDragMove(e) {
    const d = ctx.drag;
    if (!d) return;
    if (d.scrollMode) { ctx.scrollElem.scrollTop = d.scroll0 - (e.clientY - d.startY); return; }
    if (d.started) { moveDrag(e.clientX, e.clientY); return; }
    if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
    if (!ctx.pageEditArmed()) {
      // The press became a scroll, so its release must not also navigate.
      d.scrollMode = true;
      d.started = true;
      d.scroll0 = ctx.scrollElem.scrollTop + (e.clientY - d.startY);
      ctx.suppressClick = true;
      return;
    }
    if (ctx.pageCount < 2) { cancelDrag(); return; }
    startDrag(e.clientX, e.clientY);
  }

  /** @param {PointerEvent} e */
  async function onDragUp(e) {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragUp);
    const d = ctx.drag;
    if (!d || !d.started || d.scrollMode) { ctx.drag = null; return; }
    // Keep the ghost (it lives on document.body, so the panel does not clip it) and fly it into the drop slot, with the placed row hidden until it lands.
    // Animating the ghost rather than the in-rail row keeps the part of the page dragged out over the viewer from being clipped at the panel edge mid-animation.
    endDragVisuals(d, true);
    const gap = insertionGapAt(e.clientX, e.clientY);
    if (!ctx.scribe._pageEditable()) {
      // The drag stays registered through the wait, so `updateWindow` keeps the dragged rows mounted for the landing.
      const ok = await ctx.scribe._awaitPageEditable();
      if (!ok || ctx.drag !== d) {
        if (d.ghost) d.ghost.remove();
        if (ctx.drag === d) ctx.drag = null;
        return;
      }
    }
    ctx.drag = null;
    let moved;
    if (gap === d.from || gap === d.from + 1) {
      // Released over the grabbed page's own slot, so the drag is a no-op.
      // Without this guard a group drop would still compact a non-contiguous selection into a block, reordering pages the user never dragged.
      moved = undefined;
    } else if (d.group) {
      // The selected pages move together to the drop gap; `moveSelection` returns undefined if already a block there.
      moved = moveSelection(gap);
    } else {
      // `movePage`'s target is the index after the page is removed, so a gap below the source shifts down by one.
      const to = gap <= d.from ? gap : gap - 1;
      moved = (to < 0 || to >= ctx.pageCount) ? undefined : reorderPages(d.from, to, gap);
    }
    if (!moved) {
      // Nothing reordered: settle the ghost back onto the dragged page's existing slot.
      ctx.updateWindow();
      const home = ctx.mounted.get(d.from);
      moved = home ? [home] : [];
    }
    for (const entry of moved) entry.thumbElem.style.opacity = '0';
    dealRows(d.ghost, moved);
  }

  // A separate front-end from the mouse ghost/insertion-line drag above; both commit through reorderPages/moveSelection and settle with dealRows.
  /** @type {?ThumbTouch} */
  let touch = null;
  let lastTouchT = 0;
  // Page and release time of the last clean browse-mode tap, for the double-tap-to-open.
  /** @type {?{n: number, t: number}} */
  let lastTap = null;
  // Whether the browse-mode tap being released opened its page, for `onThumbTouchEnd`.
  let tapOpenedPage = false;

  /**
   * The non-lifted page cell under a point, hit-tested against the live (reflowed) layout.
   * Returns null over the open gap or empty space.
   * @param {number} clientX @param {number} clientY @returns {?{p: number, rect: DOMRect}}
   */
  function cellUnderPoint(clientX, clientY) {
    if (!touch) return null;
    const el = document.elementFromPoint(clientX, clientY);
    const t = el && 'closest' in el ? el.closest('.scribe-thumb') : null;
    if (!t || !ctx.scrollElem.contains(t)) return null;
    const p = Number(t.dataset.page);
    if (!Number.isFinite(p) || touch.pages.has(p)) return null; // ignore the pages being carried
    return { p, rect: t.getBoundingClientRect() };
  }

  /**
   * Update the insertion gap from the cell under the thumb: before it (gap = p) or after it (gap = p + 1), in the original 0..pageCount index space the commit expects.
   * Unchanged over the open gap, so the drop point holds steady.
   * @param {number} clientX @param {number} clientY
   */
  function updateGap(clientX, clientY) {
    if (!touch) return;
    // Hit-testing the live (reflowed) layout, not static slot geometry, keeps the previewed gap and the committed move in agreement.
    let hit = cellUnderPoint(clientX, clientY);
    let after;
    let firstN = 0;
    while (firstN < ctx.pageCount && touch.pages.has(firstN)) firstN += 1;
    const firstEntry = firstN < ctx.pageCount ? ctx.mounted.get(firstN) : null;
    const firstBox = firstEntry && firstEntry.thumbElem.querySelector('.scribe-thumb-box');
    const firstRect = firstBox ? firstBox.getBoundingClientRect() : null;
    let lastN = ctx.pageCount - 1;
    while (lastN >= 0 && touch.pages.has(lastN)) lastN -= 1;
    const lastEntry = lastN >= 0 ? ctx.mounted.get(lastN) : null;
    const lastBox = lastEntry && lastEntry.thumbElem.querySelector('.scribe-thumb-box');
    const lastRect = lastBox ? lastBox.getBoundingClientRect() : null;
    if (firstRect && (clientY < Math.min(firstRect.top + firstRect.height / 2, firstRect.top + AUTOSCROLL_EDGE_BOTTOM)
      || (clientY <= firstRect.bottom && clientX < firstRect.left))) {
      hit = { p: firstN, rect: firstRect };
      after = false;
    } else if (lastRect && (clientY > Math.max(lastRect.top + lastRect.height / 2, lastRect.bottom - AUTOSCROLL_EDGE_BOTTOM)
      || (clientY >= lastRect.top && clientX > lastRect.right))) {
      hit = { p: lastN, rect: lastRect };
      after = true;
    } else if (hit) {
      after = ctx.gridCols > 1
        ? clientX > hit.rect.left + hit.rect.width / 2
        : clientY > hit.rect.top + hit.rect.height / 2;
    } else {
      return;
    }
    const gap = after ? hit.p + 1 : hit.p;
    if (gap === touch.gap) return;
    // Scroll distance counts as travel so edge auto-scroll keeps updating under a still finger.
    const travel = Math.hypot(clientX - touch.gapX, clientY - touch.gapY)
      + Math.abs(ctx.scrollElem.scrollTop - touch.gapScroll);
    if (travel < GAP_HYSTERESIS) return;
    touch.gap = gap;
    touch.gapX = clientX;
    touch.gapY = clientY;
    touch.gapScroll = ctx.scrollElem.scrollTop;
    placeTouchLine(hit, after);
    if (touch.reflowT) clearTimeout(touch.reflowT);
    touch.reflowT = setTimeout(() => {
      if (!touch || !touch.lifted) return;
      touch.reflowT = 0;
      if (touch.gap !== gap || touch.reflowedGap === gap) return;
      touch.reflowedGap = gap;
      previewReflow(gap);
      if (touch.line) touch.line.style.display = 'none'; // the opened gap takes over as the marker
    }, REFLOW_SETTLE_MS);
  }

  /**
   * Place (and show) the touch drag's insertion line at the committed gap.
   * @param {{p: number, rect: DOMRect}} hit - The live rect anchors the line; after a reflow, static slot geometry would mark the wrong boundary by one slot.
   * @param {boolean} after
   */
  function placeTouchLine(hit, after) {
    if (!touch) return;
    if (!touch.line) {
      touch.line = document.createElement('div');
      touch.line.className = 'scribe-thumb-insert';
      ctx.scrollElem.appendChild(touch.line);
    }
    const line = touch.line;
    line.style.display = '';
    const sRect = ctx.scrollElem.getBoundingClientRect();
    const cx = (x) => x - sRect.left;
    const cy = (y) => y - sRect.top + ctx.scrollElem.scrollTop;
    if (ctx.gridCols > 1) {
      line.classList.add('vertical');
      line.style.left = `${cx(after ? hit.rect.right + ctx.GRID_GAP / 2 : hit.rect.left - ctx.GRID_GAP / 2)}px`;
      line.style.top = `${cy(hit.rect.top)}px`;
      line.style.height = `${hit.rect.height}px`;
      line.style.width = '';
    } else {
      line.classList.remove('vertical');
      line.style.left = `${cx(hit.rect.left)}px`;
      line.style.right = 'auto';
      line.style.width = `${hit.rect.width}px`;
      line.style.height = '';
      line.style.top = `${cy(after ? hit.rect.bottom : hit.rect.top)}px`;
    }
  }

  /**
   * Slide every non-lifted mounted cell to the slot it will occupy once the lifted page(s) drop at `gap`, so an empty gap opens under the thumb.
   * The target slot is exactly the committed final index, so the drop is jump-free.
   * @param {number} gap
   */
  function previewReflow(gap) {
    if (!touch) return;
    const sorted = [...touch.pages].sort((a, b) => a - b);
    const single = !touch.group;
    const to = single ? (gap <= touch.primaryN ? gap : gap - 1) : gap - sorted.filter((s) => s < gap).length;
    for (const [i, entry] of ctx.mounted) {
      if (touch.pages.has(i)) continue; // lifted pages ride the ghost; their vacated slots are the opening gap
      const slot = single
        ? newIndexFor(i, touch.primaryN, Math.max(0, Math.min(ctx.pageCount - 1, to)))
        : multiMoveIndex(i, sorted, to);
      entry.thumbElem.style.transition = `top ${REORDER_SLIDE_MS}ms ease, left ${REORDER_SLIDE_MS}ms ease`;
      entry.thumbElem.style.top = `${ctx.PAD + ctx.offsets[slot]}px`;
      entry.thumbElem.style.left = `${ctx.lefts[slot]}px`;
    }
    // Dashed drop-seat outlines, one per carried page, at the exact indices the drop will fill.
    const first = Math.max(0, Math.min(ctx.pageCount - sorted.length, to));
    if (!touch.slots) {
      touch.slots = sorted.map(() => {
        const el = document.createElement('div');
        el.className = 'scribe-thumb-slot';
        ctx.scrollElem.insertBefore(el, ctx.scrollElem.firstChild);
        return el;
      });
    }
    touch.slots.forEach((el, k) => {
      const en = ctx.mounted.get(sorted[k]);
      const box = en && en.imgElem ? en.imgElem.parentElement : null;
      if (!box) { el.style.display = 'none'; return; }
      const slot = first + k;
      el.style.transition = el.style.top ? `top ${REORDER_SLIDE_MS}ms ease, left ${REORDER_SLIDE_MS}ms ease` : 'none';
      el.style.display = '';
      el.style.width = `${box.offsetWidth}px`;
      el.style.height = `${box.offsetHeight}px`;
      el.style.left = `${ctx.lefts[slot]}px`;
      el.style.top = `${ctx.PAD + ctx.offsets[slot]}px`;
    });
  }

  /** Return every mounted cell to its true-index slot (a cancelled or no-op drop). */
  function restoreReflow() {
    const rows = [...ctx.mounted.values()];
    for (const [i, entry] of ctx.mounted) {
      entry.thumbElem.style.transition = `top ${REORDER_SLIDE_MS}ms ease, left ${REORDER_SLIDE_MS}ms ease`;
      entry.thumbElem.style.top = `${ctx.PAD + ctx.offsets[i]}px`;
      entry.thumbElem.style.left = `${ctx.lefts[i]}px`;
    }
    // Clear the inline transitions once the slide lands: left in place, a later drop's landing rows would still animate and dealRows would measure their mid-flight rects.
    setTimeout(() => {
      for (const entry of rows) entry.thumbElem.style.transition = '';
    }, REORDER_SLIDE_MS + 20);
  }

  function positionGhost() {
    if (touch && touch.ghost) {
      touch.ghost.style.left = `${touch.lastX - touch.grabDX}px`;
      touch.ghost.style.top = `${touch.lastY - touch.grabDY}px`;
    }
  }

  function touchAutoTick() {
    if (!touch || (!touch.lifted && !touch.sweeping)) { if (touch) touch.rafId = 0; return; }
    const rect = ctx.scrollElem.getBoundingClientRect();
    const max = ctx.scrollElem.scrollHeight - ctx.scrollElem.clientHeight;
    let dir = 0;
    if (touch.lastY < rect.top + AUTOSCROLL_EDGE && ctx.scrollElem.scrollTop > 0) dir = -1;
    else if (touch.lastY > rect.bottom - AUTOSCROLL_EDGE_BOTTOM && ctx.scrollElem.scrollTop < max) dir = 1;
    if (dir) {
      ctx.scrollElem.scrollTop = Math.max(0, Math.min(max, ctx.scrollElem.scrollTop + dir * AUTOSCROLL_SPEED));
      ctx.updateWindow();
      if (touch.lifted) updateGap(touch.lastX, touch.lastY);
      else runTo(touch.lastX, touch.lastY);
    }
    touch.rafId = requestAnimationFrame(touchAutoTick);
  }
  function startTouchAuto() { if (touch && !touch.rafId) touch.rafId = requestAnimationFrame(touchAutoTick); }
  function stopTouchAuto() { if (touch && touch.rafId) { cancelAnimationFrame(touch.rafId); touch.rafId = 0; } }

  /**
   * Lift `pages` (sorted ascending) into the carried ghost and arm the drag.
   * @param {Array<number>} pages @param {number} primaryN - The front page, held under the thumb.
   */
  function liftTouch(pages, primaryN) {
    if (!touch) return;
    touch.lifted = true;
    touch.primaryN = primaryN;
    touch.group = pages.length > 1;
    touch.pages = new Set(pages);
    touch.gap = primaryN; // no-op default until a target cell is hovered
    touch.reflowedGap = -1; // no reflow yet
    // Gap-hysteresis anchor: travel is measured from here until the first gap commits.
    touch.gapX = touch.lastX;
    touch.gapY = touch.lastY;
    touch.gapScroll = ctx.scrollElem.scrollTop;
    ctx.suppressClick = true;
    ctx.closeContextMenu();
    // Keep the lifted rows mounted through an autoscroll: updateWindow reads drag.pages.
    const drag = new ThumbDrag(primaryN, touch.startX, touch.startY);
    drag.group = touch.group;
    drag.pages = new Set(pages);
    drag.started = true;
    ctx.drag = drag;
    for (const p of pages) {
      const en = ctx.mounted.get(p);
      if (en) { en.thumbElem.classList.remove('prelift', 'inrun'); en.thumbElem.classList.add('lifting'); }
    }
    const primEntry = ctx.mounted.get(primaryN);
    const box = primEntry && primEntry.thumbElem.querySelector('.scribe-thumb-box');
    const rect = box ? box.getBoundingClientRect()
      : {
        left: touch.lastX - ctx.THUMB_W / 2, top: touch.lastY - ctx.THUMB_W / 2, width: ctx.THUMB_W, height: ctx.THUMB_W,
      };
    touch.ghost = buildGhost(ghostCards(primaryN, pages), rect, pages.length);
    // Grab the ghost where the thumb sits within the page, clamped so a run collapsed under an off-page finger still hangs sensibly.
    touch.grabDX = Math.max(8, Math.min(rect.width - 8, touch.lastX - rect.left));
    touch.grabDY = Math.max(8, Math.min(rect.height - 8, touch.lastY - rect.top));
    positionGhost();
    startTouchAuto();
    // Outline the origin from the moment of lift, so a drop that returns the page(s) home still shows a landing outline.
    // Gate on a contiguous lift: previewReflow moves no cells at the origin there, and a scattered selection has no single home to mark.
    if (pages[pages.length - 1] - pages[0] === pages.length - 1) {
      previewReflow(touch.gap);
      touch.reflowedGap = touch.gap;
    }
  }

  /**
   * Highlight the contiguous run from the sweep's start page to the page under the pointer, arming the collapse-on-pause.
   * @param {number} clientX @param {number} clientY
   */
  function runTo(clientX, clientY) {
    if (!touch) return;
    const u = document.elementFromPoint(clientX, clientY);
    const tile = u && 'closest' in u ? u.closest('.scribe-thumb') : null;
    if (!tile || !ctx.scrollElem.contains(tile)) return;
    const ui = Number(tile.dataset.page);
    if (!Number.isFinite(ui)) return;
    touch.runLo = Math.min(touch.startIdx, ui);
    touch.runHi = Math.max(touch.startIdx, ui);
    for (const [n, entry] of ctx.mounted) entry.thumbElem.classList.toggle('inrun', n >= touch.runLo && n <= touch.runHi);
    if (touch.settleT) clearTimeout(touch.settleT);
    touch.settleT = setTimeout(() => { if (touch && touch.sweeping) collapseRun(); }, SWEEP_SETTLE_MS);
  }

  /** Collapse the highlighted run into the carried clump and hand off to the lift/drag phase. */
  function collapseRun() {
    if (!touch) return;
    if (touch.settleT) { clearTimeout(touch.settleT); touch.settleT = null; }
    const { runLo, runHi } = touch;
    if (runHi <= runLo) return; // a single page is not a run; keep sweeping
    touch.sweeping = false;
    /** @type {Array<number>} */
    const run = [];
    for (let p = runLo; p <= runHi; p += 1) run.push(p);
    // The gathered run becomes the batch selection so the drop moves it as a block via moveSelection.
    ctx.selected.clear();
    for (const p of run) ctx.selected.add(p);
    for (const [, entry] of ctx.mounted) entry.thumbElem.classList.remove('inrun');
    liftTouch(run, runLo);
  }

  /** @param {number} clientX @param {number} clientY */
  function startSweep(clientX, clientY) {
    if (!touch) return;
    touch.sweeping = true;
    ctx.suppressClick = true;
    ctx.closeContextMenu();
    startTouchAuto();
    runTo(clientX, clientY);
  }

  /** Detach a gesture's listeners and timers; leaves the DOM as the caller left it. */
  function endTouch() {
    if (touch) {
      if (touch.holdT) clearTimeout(touch.holdT);
      if (touch.warmT) clearTimeout(touch.warmT);
      if (touch.settleT) clearTimeout(touch.settleT);
      if (touch.reflowT) clearTimeout(touch.reflowT);
      ctx.peekWarmEnd();
      stopTouchAuto();
      // A teardown reached without a terminal pointer event (e.g. the room closing mid-press) must not leave scrollElem still holding the capture.
      try { ctx.scrollElem.releasePointerCapture(touch.pointerId); } catch (_) { /*  */ }
    }
    window.removeEventListener('pointermove', onTouchMove);
    window.removeEventListener('pointerup', onTouchUp);
    window.removeEventListener('pointercancel', onTouchCancel);
    lastTouchT = Date.now();
    touch = null;
  }

  /** Tear down a gesture that never committed (a scroll, or a lift/sweep abandoned), restoring the layout. */
  function abortTouch() {
    if (!touch) return;
    if (touch.ghost) touch.ghost.remove();
    if (touch.line) touch.line.remove();
    // Deferred so the restore slide covers the seats before they go.
    if (touch.slots) {
      const seats = touch.slots;
      touch.slots = null;
      setTimeout(() => { for (const s of seats) s.remove(); }, REORDER_SLIDE_MS + 20);
    }
    const restore = touch.lifted || touch.sweeping;
    for (const [, entry] of ctx.mounted) entry.thumbElem.classList.remove('prelift', 'inrun', 'lifting');
    if (restore) restoreReflow();
    ctx.drag = null;
    endTouch();
  }

  /**
   * Retire a gesture whose pointer died without a terminal event.
   * A gesture left standing refuses every later press in the grid.
   * @param {PointerEvent} e - The press asking to start a gesture.
   */
  function retireStaleTouch(e) {
    if (!touch || e.pointerId === touch.pointerId) return;
    // A captured pointer is one the browser still tracks, so that gesture is live.
    // If it dies, its lost capture cancels it instead.
    if (ctx.scrollElem.hasPointerCapture(touch.pointerId)) return;
    abortTouch();
  }

  /**
   * Press on a page's selection checkbox, in the room's Edit mode or the desktop Edit Pages mode: toggle that page now; sliding on across further checkboxes paints them to the same state.
   * Starting on the checkbox is what disambiguates painting a range from dragging a page.
   * @param {PointerEvent} e @param {number} n
   */
  function onChkPointerDown(e, n) {
    retireStaleTouch(e);
    if (touch || !(ctx.roomMode === 'edit' || ctx.pageEditMode)) return;
    // A room press on a still-gliding grid catches the scroll, and the badge's click handler swallows the tail.
    // Desktop wheel scrolls share the motion window, so their presses must still land.
    if (ctx.roomMode === 'edit' && ctx.gridInMotion()) return;
    e.preventDefault();
    e.stopPropagation();
    // preventDefault() suppresses default focus transfer, so focus the rail explicitly for keyboard shortcuts.
    ctx.panelElem.focus({ preventScroll: true });
    ctx.togglePageSelect(n);
    touch = new ThumbTouch(e, n, 'edit', ctx.scrollElem.scrollTop);
    touch.painting = true;
    touch.paintWant = ctx.selected.has(n);
    lastTouchT = Date.now();
    try { ctx.scrollElem.setPointerCapture(e.pointerId); } catch (_) { /* capture is best-effort */ }
    window.addEventListener('pointermove', onTouchMove);
    window.addEventListener('pointerup', onTouchUp);
    window.addEventListener('pointercancel', onTouchCancel);
  }

  /** @param {PointerEvent} e @param {number} n */
  function onThumbTouchStart(e, n) {
    retireStaleTouch(e);
    if (touch) return; // one gesture at a time
    const mode = ctx.roomMode;
    if (mode === 'browse') {
      // Browse gestures are read-only, so they run even where the reorder guard below would bail (editing disabled, single page).
      touch = new ThumbTouch(e, n, mode, ctx.scrollElem.scrollTop);
      tapOpenedPage = false; // a pen press can end with no touchend to consume the flag
      // A browse tap opens the page from onTouchUp, so the click that follows must not navigate a second time.
      ctx.suppressClick = true;
      lastTouchT = Date.now();
      // A press while the grid still glides is a catch-the-scroll gesture: it stops the motion, and opens or peeks nothing.
      if (ctx.gridInMotion()) {
        touch.scrollOnly = true;
      } else {
        touch.holdT = setTimeout(() => {
          if (!touch || touch.peeking) return;
          touch.holdT = 0;
          try { ctx.scrollElem.setPointerCapture(touch.pointerId); } catch (_) { /* capture is best-effort */ }
          touch.peeking = true;
          ctx.peekShow(touch.primaryN);
        }, PEEK_HOLD_MS);
        touch.warmT = setTimeout(() => {
          if (!touch) return;
          touch.warmT = 0;
          ctx.peekWarm(touch.primaryN);
        }, PEEK_WARM_MS);
      }
      window.addEventListener('pointermove', onTouchMove);
      window.addEventListener('pointerup', onTouchUp);
      window.addEventListener('pointercancel', onTouchCancel);
      return;
    }
    // Reordering is an editor action needing at least two pages; otherwise a press stays a plain tap (select/navigate).
    if (!ctx.pageEditArmed() || ctx.pageCount < 2) return;
    const entry = ctx.mounted.get(n);
    touch = new ThumbTouch(e, n, mode, ctx.scrollElem.scrollTop);
    lastTouchT = Date.now();
    if (mode === 'edit') {
      // A press on a selected page grabs it outright: the lift starts at the press itself.
      // A press on an unselected page stays read-only: a clean tap at most clears the selection, and a still hold peeks and slides like browse.
      ctx.suppressClick = true;
      // A press while the grid still glides is a catch-the-scroll gesture and must not lift or peek.
      if (ctx.gridInMotion()) {
        touch.scrollOnly = true;
      } else if (ctx.selected.has(n)) {
        try { ctx.scrollElem.setPointerCapture(e.pointerId); } catch (_) { /* best-effort */ }
        const pages = ctx.selected.size > 1 ? [...ctx.selected].sort((a, b) => a - b) : [n];
        liftTouch(pages, n);
      } else {
        touch.holdT = setTimeout(() => {
          if (!touch || touch.peeking || touch.lifted) return;
          touch.holdT = 0;
          try { ctx.scrollElem.setPointerCapture(touch.pointerId); } catch (_) { /* best-effort */ }
          touch.peeking = true;
          ctx.peekShow(touch.primaryN);
        }, PEEK_HOLD_MS);
        touch.warmT = setTimeout(() => {
          if (!touch) return;
          touch.warmT = 0;
          ctx.peekWarm(touch.primaryN);
        }, PEEK_WARM_MS);
      }
    } else {
      if (entry) entry.thumbElem.classList.add('prelift');
      touch.holdT = setTimeout(() => {
        if (!touch || touch.lifted || touch.sweeping) return;
        touch.holdT = 0;
        try { ctx.scrollElem.setPointerCapture(touch.pointerId); } catch (_) { /* capture is best-effort */ }
        liftTouch([n], n);
      }, LIFT_HOLD_MS);
    }
    window.addEventListener('pointermove', onTouchMove);
    window.addEventListener('pointerup', onTouchUp);
    window.addEventListener('pointercancel', onTouchCancel);
  }

  /** @param {PointerEvent} e */
  function onTouchMove(e) {
    if (!touch || e.pointerId !== touch.pointerId) return;
    touch.lastX = e.clientX;
    touch.lastY = e.clientY;
    lastTouchT = Date.now();
    if (touch.lifted) {
      e.preventDefault();
      positionGhost();
      updateGap(e.clientX, e.clientY);
      if (Math.hypot(e.clientX - touch.startX, e.clientY - touch.startY) > MENU_SLOP) touch.moved = true;
      return;
    }
    if (touch.sweeping) { e.preventDefault(); runTo(e.clientX, e.clientY); return; }
    if (touch.painting) {
      // Painted immediately per crossing, with no commit step; a cancel keeps the range.
      e.preventDefault();
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const chk = el && 'closest' in el ? el.closest('.scribe-thumb-chk') : null;
      const t = chk ? chk.closest('.scribe-thumb') : null;
      if (t && ctx.scrollElem.contains(t)) {
        const p = Number(t.dataset.page);
        if (Number.isFinite(p)) ctx.setPageSelect(p, touch.paintWant);
      }
      return;
    }
    if (touch.peeking) {
      e.preventDefault();
      // The peek overlay is pointer-events: none while the finger is down, so this hit-test reaches the cells beneath it.
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const t = el && 'closest' in el ? el.closest('.scribe-thumb') : null;
      if (t && ctx.scrollElem.contains(t)) {
        const p = Number(t.dataset.page);
        if (Number.isFinite(p) && p !== touch.primaryN) { touch.primaryN = p; ctx.peekShow(p); }
      }
      return;
    }
    if (touch.mode === 'browse') {
      // A real move before the hold fires is a scroll; it also voids any pending double-tap.
      if (Math.hypot(e.clientX - touch.startX, e.clientY - touch.startY) > LIFT_MOVE_SLOP) { lastTap = null; abortTouch(); }
      return;
    }
    if (touch.mode === 'edit') {
      if (touch.scrollOnly) return; // the press caught a moving grid; native scrolling owns the gesture
      // Only an unselected-page press reaches here unlifted, since a selected press lifts at the press itself.
      // Its drag is a plain scroll, so the gesture is abandoned to native scrolling.
      if (Math.hypot(e.clientX - touch.startX, e.clientY - touch.startY) > LIFT_MOVE_SLOP) abortTouch();
      return;
    }
    const dx = e.clientX - touch.startX;
    const dy = e.clientY - touch.startY;
    // A sideways slide before the lift gathers a run; a larger move in any direction is a scroll and abandons the gesture.
    if (Math.abs(dx) > SWEEP_DX && Math.abs(dx) > Math.abs(dy)) {
      if (touch.holdT) { clearTimeout(touch.holdT); touch.holdT = 0; }
      const en = ctx.mounted.get(touch.primaryN);
      if (en) en.thumbElem.classList.remove('prelift');
      try { ctx.scrollElem.setPointerCapture(touch.pointerId); } catch (_) { /* best-effort */ }
      startSweep(e.clientX, e.clientY);
      return;
    }
    if (Math.hypot(dx, dy) > LIFT_MOVE_SLOP) abortTouch();
  }

  /** @param {PointerEvent} e */
  function onTouchUp(e) {
    if (!touch || e.pointerId !== touch.pointerId) return;
    if (touch.holdT) { clearTimeout(touch.holdT); touch.holdT = 0; }
    if (touch.peeking) { ctx.peekHide(); lastTap = null; endTouch(); return; } // the preview lives only under the finger
    if (touch.mode === 'browse') {
      // endTouch comes first because openPage may close the Pages view.
      const n = touch.primaryN;
      const caughtScroll = touch.scrollOnly;
      const now = Date.now();
      endTouch();
      if (caughtScroll) { lastTap = null; return; }
      if (lastTap && lastTap.n === n && now - lastTap.t <= DBL_TAP_MS) {
        lastTap = null;
        tapOpenedPage = true;
        ctx.openPage(n);
      } else {
        lastTap = { n, t: now };
        ctx.goToPage(n);
      }
      return;
    }
    if (touch.lifted) { dropTouch(true); return; }
    if (touch.sweeping) { abortTouch(); return; } // released mid-sweep before the pause: gather nothing
    if (touch.painting) { endTouch(); return; } // the paint's selection is already applied; nothing to commit
    if (touch.mode === 'edit') {
      const n = touch.primaryN;
      const caughtScroll = touch.scrollOnly;
      if (!ctx.selected.has(n)) ctx.clearSelection();
      endTouch();
      // Edit has no double-tap close to match browse, since the session exits only through Save or Discard.
      if (!caughtScroll) ctx.goToPage(n);
      return;
    }
    // Neither lifted nor swept: a plain tap, left to the click handler.
    for (const [, entry] of ctx.mounted) entry.thumbElem.classList.remove('prelift');
    endTouch();
  }

  /**
   * Cancel `touchend` after a tap opens a page.
   * This suppresses follow-up mouse events that can hit elements underneath once the Pages view closes.
   * Attach this listener to each thumbnail because closing can unmount the thumbnail before `touchend` fires, preventing the event from bubbling to `scrollElem`.
   * @param {TouchEvent} e
   */
  function onThumbTouchEnd(e) {
    if (!tapOpenedPage) return;
    tapOpenedPage = false;
    if (e.cancelable) e.preventDefault();
  }

  /** @param {PointerEvent} e */
  function onTouchCancel(e) {
    if (!touch || e.pointerId !== touch.pointerId) return;
    if (touch.peeking) { ctx.peekHide(); lastTap = null; abortTouch(); return; }
    if (touch.lifted) dropTouch(false, false); else abortTouch();
  }

  /**
   * Commit (or open the menu, or settle home) the lifted page(s) at the release point.
   * @param {boolean} allowMenu - Whether a lift that never dragged opens the page menu (a real release, not an interruption).
   * @param {boolean} [commit=true] - Whether a dragged lift applies its move.
   *   False on interruption (pointercancel), which puts the page(s) back instead of committing the hovered gap.
   */
  async function dropTouch(allowMenu, commit = true) {
    if (!touch) return;
    stopTouchAuto();
    if (touch.reflowT) { clearTimeout(touch.reflowT); touch.reflowT = 0; }
    if (touch.line) { touch.line.remove(); touch.line = null; }
    // The seats stay through the settle: the landing copies (commit) or the returning crowd (put-back) must cover them before removal, else they pop out in the release frame.
    if (touch.slots) {
      const seats = touch.slots;
      touch.slots = null;
      setTimeout(() => { for (const s of seats) s.remove(); }, REORDER_SLIDE_MS + 20);
    }
    const {
      ghost, primaryN, group, pages,
    } = touch;
    // A lift released without ever dragging opens the page menu, the touch home for delete/rotate/duplicate/extract.
    // Not in the room's modes: Edit has its own mutation surface, and browse never lifts.
    if (allowMenu && !group && !touch.moved && !ctx.roomMode) {
      if (ghost) ghost.remove();
      for (const [, entry] of ctx.mounted) entry.thumbElem.classList.remove('lifting');
      restoreReflow();
      ctx.drag = null;
      const { startX, startY } = touch;
      endTouch();
      ctx.openContextMenu(startX, startY, primaryN);
      return;
    }
    const gap = touch.gap;
    let apply = commit;
    if (apply && !ctx.scribe._pageEditable()) {
      const held = touch;
      const ok = await ctx.scribe._awaitPageEditable();
      if (touch !== held) return;
      apply = ok;
    }
    let moved;
    if (!apply) {
      moved = undefined; // interrupted: the no-move path below slides everything home
    } else if (group) {
      moved = moveSelection(gap);
    } else if (gap === primaryN || gap === primaryN + 1) {
      moved = undefined;
    } else {
      const to = gap <= primaryN ? gap : gap - 1;
      moved = (to < 0 || to >= ctx.pageCount) ? undefined : reorderPages(primaryN, to, gap);
    }
    if (!moved) {
      restoreReflow();
      ctx.updateWindow();
      moved = [];
      for (const p of pages) { const home = ctx.mounted.get(p); if (home) moved.push(home); }
    }
    for (const en of moved) { en.thumbElem.classList.remove('lifting'); en.thumbElem.style.opacity = '0'; }
    ctx.drag = null;
    dealRows(ghost, moved);
    endTouch();
  }

  // Non-passive because preventDefault on the pointer events alone does not stop native scrolling once a lift/sweep/peek/paint owns the pointer.
  // The cancelable guard skips touches that start on a touch-action:none element (checkbox, selected room page).
  // Those arrive non-cancelable by spec, and preventDefault there only logs a console intervention warning.
  ctx.scrollElem.addEventListener('touchmove', (e) => {
    if (touch && (touch.lifted || touch.sweeping || touch.peeking || touch.painting) && e.cancelable) e.preventDefault();
  }, { passive: false });

  // On a real touch device a captured pointer can die without ever delivering pointerup or pointercancel.
  // That would strand `touch` non-null and deadlock every later thumbnail gesture.
  // lostpointercapture still fires, so treat it as a cancel.
  // The pressed cell's lostpointercapture also bubbles up here when its implicit capture transfers to scrollElem at gesture start, so only scrollElem's own loss counts.
  ctx.scrollElem.addEventListener('lostpointercapture', (e) => {
    if (e.target === ctx.scrollElem) onTouchCancel(e);
  });

  /** Whether a touch reorder is in progress or just ended, so panels.js can swallow a racing native long-press menu. */
  function touchActive() { return touch !== null || (Date.now() - lastTouchT < 500); }

  /** Abort any in-flight drag (used on teardown). */
  function cancelDrag() {
    if (touch) abortTouch();
    const d = ctx.drag;
    if (!d) return;
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragUp);
    if (d.started) endDragVisuals(d);
    ctx.drag = null;
  }

  return {
    onThumbPointerDown, onThumbTouchEnd, onChkPointerDown, cancelDrag, insertionGapAt, placeInsertLineAt, touchActive,
  };
}
