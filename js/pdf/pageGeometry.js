/**
 * Geometry of the page-pixel frame against content user space.
 */

/** Maximum page width in the page-pixel frame, in pixels. */
export const PAGE_FRAME_MAX_WIDTH = 3500;

/**
 * Reduce a `/Rotate` value to 0, 90, 180 or 270.
 * A value that is not a multiple of 90 counts as 0.
 * @param {number} rotate
 */
export function pageRotation(rotate) {
  const turn = ((rotate % 360) + 360) % 360;
  return turn % 90 === 0 ? turn : 0;
}

/**
 * Return whether `box` is a usable PDF page box.
 * Requires four finite numbers with non-zero width and height.
 * @param {?number[]|undefined} box
 */
export function usablePageBox(box) {
  return !!box && box.length === 4 && box.every(Number.isFinite) && box[0] !== box[2] && box[1] !== box[3];
}

/**
 * Compute the effective box, rotation, initial CTM, and pixel dimensions for a PDF page.
 * Defaults to the 300 DPI page-pixel frame, capped so page width does not exceed `PAGE_FRAME_MAX_WIDTH`.
 * @param {{ mediaBox: number[], cropBox?: ?number[], rotate: number }} page
 * @param {number} [dpi] - Target resolution in DPI, also capped at `PAGE_FRAME_MAX_WIDTH` pixels wide.
 */
export function pageGeometry(page, dpi) {
  const effectiveBox = page.cropBox || page.mediaBox;
  const rotate = pageRotation(page.rotate);
  const contentWidthPts = Math.abs(effectiveBox[2] - effectiveBox[0]);
  const contentHeightPts = Math.abs(effectiveBox[3] - effectiveBox[1]);

  const boxOriginX = Math.min(effectiveBox[0], effectiveBox[2]);
  const boxOriginY = Math.min(effectiveBox[1], effectiveBox[3]);
  let initialCtm = [1, 0, 0, 1, -boxOriginX, -boxOriginY];
  let visualWidthPts = contentWidthPts;
  let visualHeightPts = contentHeightPts;
  if (rotate === 90) {
    initialCtm = [0, -1, 1, 0, -boxOriginY, contentWidthPts + boxOriginX];
    visualWidthPts = contentHeightPts;
    visualHeightPts = contentWidthPts;
  } else if (rotate === 180) {
    initialCtm = [-1, 0, 0, -1, contentWidthPts + boxOriginX, contentHeightPts + boxOriginY];
  } else if (rotate === 270) {
    initialCtm = [0, 1, -1, 0, contentHeightPts + boxOriginY, -boxOriginX];
    visualWidthPts = contentHeightPts;
    visualHeightPts = contentWidthPts;
  }

  const width300 = Math.round(visualWidthPts * 300 / 72);
  const dpiAsked = dpi ?? 300 * Math.min(width300, PAGE_FRAME_MAX_WIDTH) / width300;
  const scaleAsked = dpiAsked / 72;
  const limited = Math.round(visualWidthPts * scaleAsked) > PAGE_FRAME_MAX_WIDTH;
  const scale = limited ? PAGE_FRAME_MAX_WIDTH / visualWidthPts : scaleAsked;

  return {
    box: [boxOriginX, boxOriginY, Math.max(effectiveBox[0], effectiveBox[2]), Math.max(effectiveBox[1], effectiveBox[3])],
    rotate,
    initialCtm,
    visualWidthPts,
    visualHeightPts,
    dpi: limited ? scale * 72 : dpiAsked,
    scale,
    pageWidth: Math.round(visualWidthPts * scale),
    pageHeight: Math.round(visualHeightPts * scale),
    boxOriginX,
    boxOriginY,
  };
}

/**
 * Return a page's unrounded size in its page-pixel frame.
 * @param {{ visualWidthPts: number, visualHeightPts: number, dpi: number }} geometry
 * @returns {{width: number, height: number}}
 */
export function unroundedPageDims(geometry) {
  // Multiply by dpi before dividing by 72 rather than using geometry.scale so exact integer pixel dimensions avoid float drift.
  return { width: geometry.visualWidthPts * geometry.dpi / 72, height: geometry.visualHeightPts * geometry.dpi / 72 };
}

/**
 * Map a rect from the page-pixel frame (top-left origin, the frame OCR words and edit records live in) to content-stream user space.
 * Inverts the box-origin + /Rotate transform the importer bakes into its initial CTM.
 * @param {bbox} bboxPx
 * @param {{width: number, height: number}} dims - Page dimensions in the page-pixel frame.
 * @param {number[]} box - Effective page box (CropBox when present, else MediaBox).
 * @param {number} rotate - Source PDF /Rotate (0/90/180/270).
 * @returns {?[number, number, number, number]} `[x0, y0, x1, y1]`, or null for a degenerate rect.
 */
export function pageRectToContentRect(bboxPx, dims, box, rotate) {
  const corners = [
    [bboxPx.left, bboxPx.top], [bboxPx.right, bboxPx.top],
    [bboxPx.left, bboxPx.bottom], [bboxPx.right, bboxPx.bottom],
  ];
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const [px, py] of corners) {
    const [x, y] = pagePointToContentPoint(px, py, dims, box, rotate);
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  if (!(x1 > x0 && y1 > y0)) return null;
  return [x0, y0, x1, y1];
}

/**
 * Map a point from the page-pixel frame to content-stream user space.
 * @param {number} px
 * @param {number} py
 * @param {{width: number, height: number}} dims - Page dimensions in the page-pixel frame.
 * @param {number[]} box - Effective page box (CropBox when present, else MediaBox).
 * @param {number} rotate - Source PDF /Rotate (0/90/180/270).
 * @returns {[number, number]}
 */
export function pagePointToContentPoint(px, py, dims, box, rotate) {
  const contentW = Math.abs(box[2] - box[0]);
  const contentH = Math.abs(box[3] - box[1]);
  const ox = Math.min(box[0], box[2]);
  const oy = Math.min(box[1], box[3]);
  const rot = pageRotation(rotate);
  const visW = rot % 180 === 0 ? contentW : contentH;
  const visH = rot % 180 === 0 ? contentH : contentW;
  const vx = px * (visW / dims.width);
  const vy = visH - py * (visH / dims.height);
  if (rot === 90) return [contentW + ox - vy, vx + oy];
  if (rot === 180) return [contentW + ox - vx, contentH + oy - vy];
  if (rot === 270) return [vy + ox, contentH + oy - vx];
  return [vx + ox, vy + oy];
}

/**
 * Map a deleteImage record into content user space for the strike test.
 * @param {ImageEditDelete} rec
 * @param {{width: number, height: number}} dims
 * @param {number[]} box
 * @param {number} rotate
 * @returns {?{rect: [number, number, number, number], sites: Array<{objNum: ?number, rect: [number, number, number, number]}>, tol: number}}
 */
export function mapImageDelete(rec, dims, box, rotate) {
  const rect = pageRectToContentRect(rec.rect, dims, box, rotate);
  if (!rect) return null;
  const sites = [];
  for (const s of rec.sites || []) {
    const r = pageRectToContentRect(s, dims, box, rotate);
    if (r) sites.push({ objNum: Number.isFinite(s.objNum) ? /** @type {number} */ (s.objNum) : null, rect: r });
  }
  if (sites.length === 0) return null;
  const [ax, ay] = pagePointToContentPoint(0, 0, dims, box, rotate);
  const [bx, by] = pagePointToContentPoint(1, 0, dims, box, rotate);
  const tol = 2 * Math.hypot(bx - ax, by - ay);
  return { rect, sites, tol };
}

/**
 * Whether an image draw is one of a deleteImage record's placements.
 * A draw matching no site survives, so a bystander image inside the rect is never removed.
 * @param {number[]} ctm - The draw's full CTM.
 * @param {{rect: [number, number, number, number], sites: Array<{objNum: ?number, rect: [number, number, number, number]}>, tol: number}} gate
 * @param {?number} objNum - The drawn image's object number, or null when unresolved.
 */
export function imageDrawMatchesDelete(ctm, gate, objNum) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const x = u * ctm[0] + v * ctm[2] + ctm[4];
    const y = u * ctm[1] + v * ctm[3] + ctm[5];
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  const t = gate.tol;
  if (x0 < gate.rect[0] - t || y0 < gate.rect[1] - t || x1 > gate.rect[2] + t || y1 > gate.rect[3] + t) return false;
  for (const s of gate.sites) {
    if (Math.abs(x0 - s.rect[0]) > t || Math.abs(y0 - s.rect[1]) > t
      || Math.abs(x1 - s.rect[2]) > t || Math.abs(y1 - s.rect[3]) > t) continue;
    if (s.objNum !== null && objNum !== null && objNum !== undefined && s.objNum !== objNum) continue;
    return true;
  }
  return false;
}

/**
 * Map a deletePath record into content user space for the strike test.
 * @param {PathEditDelete} rec
 * @param {{width: number, height: number}} dims
 * @param {number[]} box
 * @param {number} rotate
 * @returns {?{rect: [number, number, number, number], sites: Array<{rect: [number, number, number, number], paint: string, commands: number}>, tol: number}}
 */
export function mapPathDelete(rec, dims, box, rotate) {
  // Corner mapping rather than `pageRectToContentRect`, which drops the zero-height extent a stroked hairline legitimately has.
  const mapRect = (r) => {
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (const [px, py] of [[r.left, r.top], [r.right, r.top], [r.left, r.bottom], [r.right, r.bottom]]) {
      const [x, y] = pagePointToContentPoint(px, py, dims, box, rotate);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return /** @type {[number, number, number, number]} */ ([x0, y0, x1, y1]);
  };
  const sites = [];
  for (const s of rec.sites || []) {
    // A malformed site (hand-edited session) is dropped, so the strike fails toward keeping content.
    if (typeof s.commands !== 'number' || (s.paint !== 'f' && s.paint !== 's' && s.paint !== 'fs')) continue;
    sites.push({ rect: mapRect(s), paint: s.paint, commands: s.commands });
  }
  if (sites.length === 0) return null;
  const [ax, ay] = pagePointToContentPoint(0, 0, dims, box, rotate);
  const [bx, by] = pagePointToContentPoint(1, 0, dims, box, rotate);
  const tol = 2 * Math.hypot(bx - ax, by - ay);
  return { rect: mapRect(rec.rect), sites, tol };
}

/**
 * Whether a painted path draw is one of a deletePath record's sites.
 * A draw matching no site survives, so a bystander path inside the rect is never removed.
 * @param {[number, number, number, number]} hull - The draw's hull AABB in content user space, curve control points included.
 * @param {{rect: [number, number, number, number], sites: Array<{rect: [number, number, number, number], paint: string, commands: number}>, tol: number}} gate
 * @param {'f'|'s'|'fs'} paint
 * @param {number} commands
 */
export function pathDrawMatchesDelete(hull, gate, paint, commands) {
  const t = gate.tol;
  if (hull[0] < gate.rect[0] - t || hull[1] < gate.rect[1] - t || hull[2] > gate.rect[2] + t || hull[3] > gate.rect[3] + t) return false;
  for (const s of gate.sites) {
    if (Math.abs(hull[0] - s.rect[0]) > t || Math.abs(hull[1] - s.rect[1]) > t
      || Math.abs(hull[2] - s.rect[2]) > t || Math.abs(hull[3] - s.rect[3]) > t) continue;
    if (s.paint !== paint || s.commands !== commands) continue;
    return true;
  }
  return false;
}

/**
 * Return the sign (1 or -1) that aligns the x axis of `Tm * CTM` with the text's reading direction.
 * Negative `fontSize * tz` draws glyphs against that axis (ISO 32000-2, 9.4.4), so unmirrored text returns -1.
 * When `fontSize * tz` is negative, mirrored text still returns 1 so its glyph boxes stay on the ascent side of the baseline.
 * @param {number} fontSize
 * @param {number} tz - Horizontal scaling percentage.
 * @param {number[]} tm
 * @param {number[]} ctm
 */
export function textDirectionSign(fontSize, tz, tm, ctm) {
  if (!(fontSize * tz < 0)) return 1;
  const flipped = (tm[0] * tm[3] - tm[1] * tm[2]) * (ctm[0] * ctm[3] - ctm[1] * ctm[2]) < 0;
  return (tz < 0) === flipped ? -1 : 1;
}

/**
 * The size of a page pixel along each content axis, and the page's longer side, in content user space.
 * @typedef {{ pixel: [number, number], extent: number }} RedactFrame
 */

/**
 * Map a page's redaction marks from the page-pixel frame to content user space, keeping a mark with no area.
 * @param {Array<bbox>} marks
 * @param {{width: number, height: number}} dims - Page dimensions in the page-pixel frame.
 * @param {number[]} box - Effective page box (CropBox when present, else MediaBox).
 * @param {number} rotate - Source PDF /Rotate (0/90/180/270).
 * @returns {{ rects: Array<[number, number, number, number]>, frame: RedactFrame }} One `[x0, y0, x1, y1]` per mark, in the marks' order.
 */
export function redactMarksToContent(marks, dims, box, rotate) {
  /** @type {Array<[number, number, number, number]>} */
  const rects = marks.map((m) => {
    const [ax, ay] = pagePointToContentPoint(m.left, m.top, dims, box, rotate);
    const [bx, by] = pagePointToContentPoint(m.right, m.bottom, dims, box, rotate);
    return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
  });
  const [ox, oy] = pagePointToContentPoint(0, 0, dims, box, rotate);
  const [xx, xy] = pagePointToContentPoint(1, 0, dims, box, rotate);
  const [yx, yy] = pagePointToContentPoint(0, 1, dims, box, rotate);
  // A quarter turn of the page puts a pixel of visual x along content y, so each axis takes the larger of the two.
  /** @type {[number, number]} */
  const pixel = [Math.max(Math.abs(xx - ox), Math.abs(yx - ox)), Math.max(Math.abs(xy - oy), Math.abs(yy - oy))];
  return { rects, frame: { pixel, extent: Math.max(Math.abs(box[2] - box[0]), Math.abs(box[3] - box[1])) } };
}

/**
 * Whether a box in a glyph's em frame overlaps a rect.
 * @param {number[]} trm - Full render matrix (size/Tz/rise prefix * Tm * CTM), 6 elements.
 * @param {[number, number, number, number]} box - `[x0, y0, x1, y1]` in em from the glyph's origin.
 * @param {[number, number, number, number]} rect - `[x0, y0, x1, y1]` in user space.
 */
function glyphEmBoxOverlaps(trm, [u0, v0, u1, v1], rect) {
  let gx0 = Infinity; let gy0 = Infinity; let gx1 = -Infinity; let gy1 = -Infinity;
  for (const [u, v] of [[u0, v0], [u1, v0], [u0, v1], [u1, v1]]) {
    const gx = u * trm[0] + v * trm[2] + trm[4];
    const gy = u * trm[1] + v * trm[3] + trm[5];
    gx0 = Math.min(gx0, gx); gy0 = Math.min(gy0, gy); gx1 = Math.max(gx1, gx); gy1 = Math.max(gy1, gy);
  }
  return gx0 < rect[2] && gx1 > rect[0] && gy0 < rect[3] && gy1 > rect[1];
}

/**
 * Whether a segment meets a rect.
 * @param {[number, number, number, number]} seg - `[x0, y0, x1, y1]`, the box of the segment.
 * @param {[number, number, number, number]} rect
 * @param {boolean} along - Whether the line runs along content x.
 */
const segmentCrosses = (seg, rect, along) => (along
  ? seg[0] < rect[2] && seg[2] > rect[0] && seg[1] <= rect[3] && seg[3] >= rect[1]
  : seg[1] < rect[3] && seg[3] > rect[1] && seg[0] <= rect[2] && seg[2] >= rect[0]);

/**
 * Return the indices of redaction marks that hit a glyph.
 * @param {number[]} trm - Full render matrix (size/Tz/rise prefix * Tm * CTM), 6 elements, at the glyph's horizontal origin.
 * @param {number} advEm - Glyph advance in em units (PDF /Widths value / 1000).
 * @param {?{ w1: number, cellTop: number }} vertical - Vertical glyph metrics in em, or null in horizontal writing.
 * @param {Array<[number, number, number, number]>} rects - Redaction marks as `[x0, y0, x1, y1]` in user space.
 * @param {RedactFrame} frame
 * @param {{ textSign: number, ascent: number, descent: number, whitespace: boolean, inkBox: () => (?[number, number, number, number] | 'empty') }} glyph
 *   `textSign` is -1 for a glyph drawn against its line's reading direction, which is mirrored text, and 1 otherwise.
 *   `ascent` and `descent` are the font metrics in 1/1000 em units.
 *   `whitespace` is whether the importer reads the glyph as a space.
 *   `inkBox` returns the glyph's ink box in text space, `'empty'` for a blank glyph, or null when ink bounds are unavailable.
 *   `inkBox` is called only for whitespace or when the box test misses.
 * @returns {number[]} Indices into `rects`.
 */
export function glyphMarksHit(trm, advEm, vertical, rects, frame, glyph) {
  /** @type {number[]} */
  const hit = [];
  const xl = Math.hypot(trm[0], trm[1]);
  const size = xl > 0 ? Math.abs(trm[0] * trm[3] - trm[1] * trm[2]) / xl : Math.hypot(trm[2], trm[3]);
  const axisAligned = xl > 1e-3 && Math.min(Math.abs(trm[0]), Math.abs(trm[1])) < 0.1 * xl;
  /** @type {[number, number, number, number] | 'empty' | null | undefined} */
  let inkBounds;
  const inkBoundsOf = () => {
    if (inkBounds === undefined) {
      const ink = glyph.inkBox();
      if (ink && ink !== 'empty') {
        let ix0 = Infinity; let iy0 = Infinity; let ix1 = -Infinity; let iy1 = -Infinity;
        for (const [u, v] of [[ink[0], ink[1]], [ink[2], ink[1]], [ink[0], ink[3]], [ink[2], ink[3]]]) {
          const x = u * trm[0] + v * trm[2] + trm[4];
          const y = u * trm[1] + v * trm[3] + trm[5];
          ix0 = Math.min(ix0, x); iy0 = Math.min(iy0, y); ix1 = Math.max(ix1, x); iy1 = Math.max(iy1, y);
        }
        inkBounds = [ix0, iy0, ix1, iy1];
      } else {
        inkBounds = ink;
      }
    }
    return inkBounds;
  };
  if (vertical) {
    const len = Math.min(Math.max(Math.abs(vertical.w1), 0.5), 1);
    /** @type {[number, number, number, number]} */
    const cell = [0.12 * advEm, vertical.cellTop - 0.88 * len, 0.88 * advEm, vertical.cellTop - 0.12 * len];
    for (let i = 0; i < rects.length; i++) {
      const [x0, y0, x1, y1] = rects[i];
      const [gx, gy] = x1 > x0 && y1 > y0 ? [0, 0] : frame.pixel;
      /** @type {[number, number, number, number]} */
      const grown = [x0 - gx, y0 - gy, x1 + gx, y1 + gy];
      if (glyphEmBoxOverlaps(trm, cell, grown)) {
        hit.push(i);
        continue;
      }
      const ib = inkBoundsOf();
      if (!ib || ib === 'empty') continue;
      const inX = 0.12 * (ib[2] - ib[0]);
      const inY = 0.12 * (ib[3] - ib[1]);
      if (ib[0] + inX < grown[2] && ib[2] - inX > grown[0] && ib[1] + inY < grown[3] && ib[3] - inY > grown[1]) hit.push(i);
    }
    return hit;
  }
  /** @type {[number, number, number, number]} */
  const emBox = [-0.1, -0.3, advEm + 0.05, 0.95];
  if (!axisAligned || !(size <= frame.extent)) {
    for (let i = 0; i < rects.length; i++) {
      const b = rects[i];
      if (!(b[2] > b[0] && b[3] > b[1])) continue;
      if (glyphEmBoxOverlaps(trm, emBox, b)) {
        hit.push(i);
        continue;
      }
      // When advEm is 0, the em box collapses to the pen and can miss rotated glyphs whose ink sits past the pen.
      if (axisAligned) continue;
      const ib = inkBoundsOf();
      if (ib && ib !== 'empty' && ib[0] < b[2] && ib[2] > b[0] && ib[1] < b[3] && ib[3] > b[1]) hit.push(i);
    }
    return hit;
  }
  // The importer snaps the reading direction to a page axis and takes "up" a quarter turn counterclockwise from it.
  const ndx = (glyph.textSign * trm[0]) / xl;
  const ndyDown = (-glyph.textSign * trm[1]) / xl;
  let bx = 1;
  let by = 0;
  if (Math.abs(ndx) < 0.5 && ndyDown >= 0.5) {
    bx = 0;
    by = -1;
  } else if (ndx <= -0.5 && Math.abs(ndyDown) < 0.5) {
    bx = -1;
    by = 0;
  } else if (Math.abs(ndx) < 0.5 && ndyDown <= -0.5) {
    bx = 0;
    by = 1;
  }
  const along = by === 0;
  const up = ((glyph.ascent + glyph.descent) / 2000) * size;
  const ox = trm[4] - up * by;
  const oy = trm[5] + up * bx;
  const ux = trm[0] / xl;
  const uy = trm[1] / xl;
  const px1 = along ? frame.pixel[0] : frame.pixel[1];
  // A glyph set under 4 px, as a Type 3 font at a size near 1 is, keeps a reach of one page pixel along the line.
  const tiny = xl < 4 * px1;
  // Pad blank spaces past their advance so a mark on a word also removes adjacent spaces.
  // Leaving a trailing space at the end of a line would require a TJ offset as wide as the removed word to hold its position.
  const space = glyph.whitespace && !Array.isArray(inkBoundsOf());
  // Test other glyphs at the midpoint of their advance so a mark does not hit a touching neighbor.
  // Because word boxes round to integer pixels, pad glyphs narrower than 1 px by the remainder of 1 px on each side.
  const toMiddle = Math.max(0, px1 - Math.abs(advEm) * xl) - 0.5 * advEm * xl;
  const s0 = tiny ? Math.max(0.1 * xl, px1) : (space ? 0.1 * xl : toMiddle);
  const s1 = tiny ? Math.max(0.05 * xl, px1) : (space ? 0.05 * xl : toMiddle);
  const f0x = ox - s0 * ux;
  const f0y = oy - s0 * uy;
  const f1x = ox + advEm * trm[0] + s1 * ux;
  const f1y = oy + advEm * trm[1] + s1 * uy;
  /** @type {[number, number, number, number]} */
  const boxSeg = [Math.min(f0x, f1x), Math.min(f0y, f1y), Math.max(f0x, f1x), Math.max(f0y, f1y)];
  /** @type {[number, number, number, number] | 'empty' | null | undefined} */
  let inkSeg;
  for (let i = 0; i < rects.length; i++) {
    const b = rects[i];
    // Importer word boxes round to integer pixels, so a mark made from one needs 1 px of slack.
    const gx = along ? (b[2] > b[0] ? 0 : frame.pixel[0]) : frame.pixel[0];
    const gy = along ? frame.pixel[1] : (b[3] > b[1] ? 0 : frame.pixel[1]);
    /** @type {[number, number, number, number]} */
    const grown = [b[0] - gx, b[1] - gy, b[2] + gx, b[3] + gy];
    if (segmentCrosses(boxSeg, grown, along)) {
      hit.push(i);
      continue;
    }
    if (inkSeg === undefined) {
      const ib = inkBoundsOf();
      if (ib && ib !== 'empty') {
        // Rounding an adjacent word box to integer pixels can overshoot into this glyph's ink by up to 0.5 px.
        const inset = tiny ? 0 : Math.min(px1, along ? ib[2] - ib[0] : ib[3] - ib[1]) / 2;
        inkSeg = along ? [ib[0] + inset, (ib[1] + ib[3]) / 2, ib[2] - inset, (ib[1] + ib[3]) / 2] : [(ib[0] + ib[2]) / 2, ib[1] + inset, (ib[0] + ib[2]) / 2, ib[3] - inset];
      } else {
        inkSeg = ib;
      }
    }
    if (inkSeg === 'empty') continue;
    if (inkSeg === null) {
      if (b[2] > b[0] && b[3] > b[1] && glyphEmBoxOverlaps(trm, emBox, b)) hit.push(i);
      continue;
    }
    if (segmentCrosses(inkSeg, grown, along)) hit.push(i);
  }
  return hit;
}
