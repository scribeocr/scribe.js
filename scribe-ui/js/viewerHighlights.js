/* eslint-disable import/no-cycle */
import { UiOcrWord } from './viewerWordObjects.js';
import {
  bboxToPageSpace, quadsOuterBox, textMarkupContainsPoint, textMarkupQuads,
} from '../../js/addHighlights.js';

/**
 * Whether a word belongs to a text markup of the requested kind.
 * @param {AnnotationHighlight} annot
 * @param {OcrWord} word
 * @param {('highlight'|'underline'|'strikeout'|'line')} [kind='highlight'] - Which markup kind counts as a match; 'line' matches underline or strikeout.
 * @returns {boolean}
 */
export function annotMatchesWord(annot, word, kind = 'highlight') {
  // Gate on kind, not geometry alone: a redaction mark or other typed annot covering the word must not match as a highlight.
  // Viewer-created highlights omit `type`.
  if (kind === 'highlight') {
    if (annot.type != null && annot.type !== 'highlight') return false;
  } else if (kind === 'line') {
    if (annot.type !== 'underline' && annot.type !== 'strikeout') return false;
  } else if (annot.type !== kind) return false;
  const b = bboxToPageSpace(word.bbox, word.line.orientation, word.line.page.dims);
  return textMarkupContainsPoint(annot, (b.left + b.right) / 2, (b.top + b.bottom) / 2);
}

/**
 * SVG path data for a text markup in page pixels.
 * @param {AnnotationHighlight} annot
 * @param {number} minBar - Minimum bar thickness in page pixels.
 * @returns {string}
 */
export function textMarkupPathData(annot, minBar) {
  const quads = annot.quadCorners
    || [[annot.bbox.left, annot.bbox.top, annot.bbox.right, annot.bbox.top, annot.bbox.left, annot.bbox.bottom, annot.bbox.right, annot.bbox.bottom]];
  let d = '';
  for (const q of quads) {
    if (annot.type == null || annot.type === 'highlight') {
      d += `M${q[0]} ${q[1]}L${q[2]} ${q[3]}L${q[6]} ${q[7]}L${q[4]} ${q[5]}Z`;
      continue;
    }
    const at = annot.type === 'strikeout' ? 0.5 : 1;
    const hx = q[4] - q[0];
    const hy = q[5] - q[1];
    const height = Math.hypot(hx, hy) || 1;
    const half = Math.max(height * 0.07, minBar) / 2;
    const ux = (hx / height) * half;
    const uy = (hy / height) * half;
    const lx = q[0] + hx * at;
    const ly = q[1] + hy * at;
    const rx = q[2] + (q[6] - q[2]) * at;
    const ry = q[3] + (q[7] - q[3]) * at;
    d += `M${lx - ux} ${ly - uy}L${rx - ux} ${ry - uy}L${rx + ux} ${ry + uy}L${lx + ux} ${ly + uy}Z`;
  }
  return d;
}

/**
 * Draws outline rectangles around all words in the same highlight group as the selected word.
 * Clears any previous outlines first.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function updateHighlightGroupOutline(viewer) {
  for (const rect of viewer._highlightOutlineRects) rect.remove();
  viewer._highlightOutlineRects.length = 0;

  const selectedWords = viewer.CanvasSelection.getUiWords();
  if (!selectedWords || selectedWords.length === 0) return;

  const firstWord = selectedWords[0];
  const groupId = firstWord.highlightGroupId || firstWord.markupGroupId;
  if (!groupId) return;

  const allWords = viewer.getUiWords();
  const groupWords = allWords.filter((kw) => kw.highlightGroupId === groupId || kw.markupGroupId === groupId);
  if (groupWords.length === 0) return;

  const pageMap = new Map();
  for (const kw of groupWords) {
    const pageN = kw.word.line.page.n;
    if (!pageMap.has(pageN)) pageMap.set(pageN, []);
    pageMap.get(pageN).push(kw);
  }

  for (const [pageN, pageWords] of pageMap) {
    const lineMap = new Map();
    for (const kw of pageWords) {
      const lineId = kw.word.line.id;
      if (!lineMap.has(lineId)) lineMap.set(lineId, []);
      lineMap.get(lineId).push(kw);
    }

    const group = viewer.getTextGroup(pageN);
    const pad = pageWords[0].height() * 0.2;

    for (const lineWords of lineMap.values()) {
      lineWords.sort((a, b) => a.x() - b.x());
      const first = lineWords[0];
      const last = lineWords[lineWords.length - 1];
      const left = first.x() - first.highlightGapLeft;
      const right = last.x() + last.width() + last.highlightGapRight;
      const top = first.y() - pad;
      const height = first.height() + pad * 2;

      const rect = document.createElement('div');
      Object.assign(rect.style, {
        position: 'absolute',
        left: `${left}px`,
        top: `${top}px`,
        width: `${right - left}px`,
        height: `${height}px`,
        border: 'calc(2px / var(--scribe-zoom, 1)) dashed rgba(40,123,181,0.8)',
        boxSizing: 'border-box',
        pointerEvents: 'none',
        zIndex: '2',
      });
      group.appendChild(rect);
      viewer._highlightOutlineRects.push(rect);
    }
  }
}

/**
 * Remove `selectedWords` from the highlights or line markups that cover them.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Array<InstanceType<typeof UiOcrWord>>} selectedWords
 * @param {('highlight'|'line')} [kind='highlight'] - Which markup slot to remove.
 */
export function removeHighlight(viewer, selectedWords, kind = 'highlight') {
  if (!selectedWords || selectedWords.length === 0) return;
  const label = kind === 'highlight' ? 'Removed highlight' : 'Removed markup';
  const pageNs = [...new Set(selectedWords.map((kw) => kw.word.line.page.n))];

  viewer.doc.docHistory.group(label, () => {
    for (const n of pageNs) {
      const gone = new Set(selectedWords.filter((kw) => kw.word.line.page.n === n).map((kw) => kw.word));
      const page = /** @type {OcrWord} */ (gone.values().next().value).line.page;
      /** @type {Map<AnnotationHighlight, Array<Array<number>>>} */
      const cuts = new Map();
      for (const annot of /** @type {Array<AnnotationHighlight>} */ (viewer.doc.annotations.pages[n])) {
        if (![...gone].some((word) => annotMatchesWord(annot, word, kind))) continue;
        const quads = annot.quadCorners
          || [[annot.bbox.left, annot.bbox.top, annot.bbox.right, annot.bbox.top, annot.bbox.left, annot.bbox.bottom, annot.bbox.right, annot.bbox.bottom]];
        /** @type {Array<Array<number>>} */
        const kept = [];
        for (const q of quads) {
          const dx = q[2] - q[0];
          const dy = q[3] - q[1];
          const ex = q[4] - q[0];
          const ey = q[5] - q[1];
          const length2 = dx * dx + dy * dy;
          const height2 = ex * ex + ey * ey;
          /** @param {OcrWord} word */
          const spanOf = (word) => {
            const b = bboxToPageSpace(word.bbox, word.line.orientation, page.dims);
            const along = [[b.left, b.top], [b.right, b.top], [b.left, b.bottom], [b.right, b.bottom]]
              .map(([x, y]) => ((x - q[0]) * dx + (y - q[1]) * dy) / length2);
            return {
              start: Math.min(...along), end: Math.max(...along), down: (((b.left + b.right) / 2 - q[0]) * ex + ((b.top + b.bottom) / 2 - q[1]) * ey) / height2,
            };
          };
          // Third-party producers can split a word across multiple quads, so cut every quad in the word's band rather than only the quad holding its center.
          /** @type {Array<[number, number]>} */
          const cut = [];
          for (const word of length2 > 0 && height2 > 0 ? gone : []) {
            const span = spanOf(word);
            if (span.down < 0 || span.down > 1) continue;
            const i = word.line.words.indexOf(word);
            const prev = word.line.words[i - 1];
            const next = word.line.words[i + 1];
            const from = prev ? (spanOf(prev).end + span.start) / 2 : span.start;
            const to = next ? (span.end + spanOf(next).start) / 2 : span.end;
            if (to > 0 && from < 1) cut.push([Math.max(0, from), Math.min(1, to)]);
          }
          if (cut.length === 0) {
            kept.push(q);
            continue;
          }
          const staying = [];
          for (const line of page.lines) {
            for (const word of line.words) {
              if (!word.text || gone.has(word)) continue;
              const span = spanOf(word);
              if (span.down >= 0 && span.down <= 1) staying.push((span.start + span.end) / 2);
            }
          }
          cut.sort((c1, c2) => c1[0] - c2[0]);
          /** @type {Array<[number, number]>} */
          const pieces = [];
          let at = 0;
          for (const [from, to] of cut) {
            if (from > at) pieces.push([at, from]);
            at = Math.max(at, to);
          }
          if (at < 1) pieces.push([at, 1]);
          for (const [start, end] of pieces) {
            // Drop any piece containing no surviving word center so quad overhang past a removed end word does not stay behind.
            if (!staying.some((mid) => mid >= start && mid <= end)) continue;
            kept.push([
              q[0] + dx * start, q[1] + dy * start, q[0] + dx * end, q[1] + dy * end,
              q[4] + (q[6] - q[4]) * start, q[5] + (q[7] - q[5]) * start, q[4] + (q[6] - q[4]) * end, q[5] + (q[7] - q[5]) * end,
            ].map((v) => Math.round(v * 100) / 100));
          }
        }
        cuts.set(annot, kept);
      }

      const stay = [...cuts.keys()].filter((annot) => /** @type {Array<Array<number>>} */ (cuts.get(annot)).length > 0);
      viewer.doc.docHistory.recordAnnotFields(stay, ['quadCorners', 'bbox'], [n], label, () => {
        for (const annot of stay) {
          annot.quadCorners = /** @type {Array<Array<number>>} */ (cuts.get(annot));
          annot.bbox = quadsOuterBox(annot.quadCorners);
        }
      });
      if (stay.length < cuts.size) {
        const undoSnap = viewer.doc.docHistory.snapshotAnnots(viewer.doc.annotations, [n]);
        viewer.doc.annotations.pages[n] = viewer.doc.annotations.pages[n]
          .filter((annot) => !cuts.has(/** @type {AnnotationHighlight} */ (annot)) || stay.includes(/** @type {AnnotationHighlight} */ (annot)));
        viewer.doc.docHistory.recordAnnots(undoSnap, label);
      }
    }
  });

  for (const n of pageNs) {
    viewer.renderHighlights(n);
    viewer.annotationsEdited(n);
  }
  updateHighlightGroupOutline(viewer);
  UiOcrWord.updateUI();
  if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
}

/**
 * Add a highlight, underline, or strikeout over `selectedWords`.
 * Words that already carry a markup of `kind` are skipped.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Array<InstanceType<typeof UiOcrWord>>} selectedWords
 * @param {string} color
 * @param {number} opacity
 * @param {('highlight'|'underline'|'strikeout')} [kind='highlight']
 */
export function applyHighlight(viewer, selectedWords, color, opacity, kind = 'highlight') {
  if (!selectedWords || selectedWords.length === 0) return;

  /** @type {Map<number, Array<OcrWord>>} */
  const freshByPage = new Map();
  for (const kw of selectedWords) {
    const n = kw.word.line.page.n;
    if (viewer.doc.annotations.pages[n].some((annot) => annotMatchesWord(/** @type {AnnotationHighlight} */ (annot), kw.word, kind))) continue;
    const words = freshByPage.get(n);
    if (words) words.push(kw.word);
    else freshByPage.set(n, [kw.word]);
  }
  if (freshByPage.size === 0) return;

  const label = `Added ${kind}`;
  viewer.doc.docHistory.group(label, () => {
    for (const [n, words] of freshByPage) {
      const quadCorners = textMarkupQuads(words, viewer.doc.fonts);
      if (quadCorners.length === 0) continue;
      const undoSnap = viewer.doc.docHistory.snapshotAnnots(viewer.doc.annotations, [n]);
      /** @type {AnnotationHighlight} */
      const annot = {
        bbox: quadsOuterBox(quadCorners),
        color,
        opacity,
        groupId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        comment: '',
        quadCorners,
      };
      if (kind !== 'highlight') annot.type = kind;
      viewer.doc.annotations.pages[n].push(annot);
      viewer.doc.docHistory.recordAnnots(undoSnap, label);
    }
  });

  for (const n of freshByPage.keys()) {
    viewer.renderHighlights(n);
    viewer.annotationsEdited(n);
  }
  updateHighlightGroupOutline(viewer);
  UiOcrWord.updateUI();
  // Surface the new highlight in an open comments panel (it lists highlights with or without a comment).
  if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
}

/**
 * The page index, group id, and annotations of the highlight (or line markup) containing `uiWord`.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {InstanceType<typeof UiOcrWord>} uiWord
 * @param {('highlight'|'line')} [kind='highlight'] - Which markup slot's group to resolve.
 */
function groupAnnotations(viewer, uiWord, kind = 'highlight') {
  const n = uiWord.word.line.page.n;
  const groupId = (kind === 'highlight' ? uiWord.highlightGroupId : uiWord.markupGroupId) || null;
  const pageAnnotations = /** @type {Array<AnnotationHighlight>} */ (viewer.doc.annotations.pages[n] || []);
  // Filter by kind here too: a highlight and an underline can share a groupId (`addHighlights` numbers groups per call), so a group edit must not cross kinds.
  const annots = groupId
    ? pageAnnotations.filter((annot) => annot.groupId === groupId
      && (kind === 'highlight' ? annot.type == null || annot.type === 'highlight' : annot.type === 'underline' || annot.type === 'strikeout'))
    : pageAnnotations.filter((annot) => annotMatchesWord(annot, uiWord.word, kind));
  return { n, annots };
}

/**
 * Draw darkened ink-edge outlines around `bands` to mark an open control's target highlight.
 * @param {Array<SVGGraphicsElement>} bands
 * @returns {Array<SVGGElement>}
 */
export function createInkEdges(bands) {
  const edges = [];
  for (const band of bands) {
    const [r, g, b] = (band.getAttribute('fill') || band.getAttribute('stroke') || '').match(/[0-9a-f]{2}/gi)?.map((h) => parseInt(h, 16)) || [];
    const box = band.getBBox();
    const ctm = band.getScreenCTM();
    if (r === undefined || !band.parentNode || !ctm) continue;
    // 60% highlight color + 40% page ink (#1f2530): a darkened "ink" shade of the band's own color.
    const ink = `rgb(${Math.round(r * 0.6 + 31 * 0.4)}, ${Math.round(g * 0.6 + 37 * 0.4)}, ${Math.round(b * 0.6 + 48 * 0.4)})`;
    // The shape sits in the zoomed (possibly rotated) page layer, so the measured scale is divided out to hold the edge at a constant 1.5px on screen.
    const width = 1.5 / Math.hypot(ctm.a, ctm.b);
    const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    edge.setAttribute('class', 'scribe-hl-ink-edge');
    const filterId = `scribe-hl-ink-${Math.random().toString(36).slice(2, 9)}`;
    // Eroding the union alpha outlines only the outer perimeter, whereas stroking the path would also draw inner seams between overlapping quads.
    // `userSpaceOnUse` pads in page pixels so thin underline and strikeout bars do not clip the filter under `objectBoundingBox` percentages.
    edge.innerHTML = `<filter id="${filterId}" filterUnits="userSpaceOnUse" x="${box.x - 8}" y="${box.y - 8}" width="${box.width + 16}" height="${box.height + 16}"`
      + ` color-interpolation-filters="sRGB"><feMorphology in="SourceAlpha" operator="erode" radius="${width.toFixed(3)}" result="inner"/>`
      + '<feComposite in="SourceGraphic" in2="inner" operator="out"/></filter>';
    const shape = /** @type {SVGGraphicsElement} */ (band.cloneNode(true));
    shape.setAttribute('class', '');
    shape.removeAttribute('style');
    if (shape.getAttribute('fill') && shape.getAttribute('fill') !== 'none') shape.setAttribute('fill', ink);
    if (shape.getAttribute('stroke')) shape.setAttribute('stroke', ink);
    shape.setAttribute('filter', `url(#${filterId})`);
    edge.appendChild(shape);
    band.parentNode.appendChild(edge);
    edges.push(edge);
  }
  return edges;
}

/**
 * Remove the whole highlight (or line markup) containing `uiWord`.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {InstanceType<typeof UiOcrWord>} uiWord
 * @param {('highlight'|'line')} [kind='highlight'] - Which markup slot's group to remove.
 */
export function removeHighlightGroup(viewer, uiWord, kind = 'highlight') {
  if (!uiWord) return;
  if (kind === 'highlight' ? !uiWord.highlightColor : !uiWord.markupType) return;
  const { n, annots } = groupAnnotations(viewer, uiWord, kind);
  const undoSnap = viewer.doc.docHistory.snapshotAnnots(viewer.doc.annotations, [n]);
  viewer.doc.annotations.pages[n] = (viewer.doc.annotations.pages[n] || []).filter((annot) => !annots.includes(/** @type {AnnotationHighlight} */ (annot)));
  viewer.doc.docHistory.recordAnnots(undoSnap, kind === 'highlight' ? 'Removed highlight' : 'Removed markup');

  viewer.renderHighlights(n);
  updateHighlightGroupOutline(viewer);
  viewer.annotationsEdited(n);
  UiOcrWord.updateUI();
  // Drop the deleted highlight's row from an open comments panel.
  if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
}

/**
 * Recolor the whole highlight (or line markup) containing `uiWord`. Group ids and comments are untouched.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {InstanceType<typeof UiOcrWord>} uiWord
 * @param {string} color
 * @param {('highlight'|'line')} [kind='highlight'] - Which markup slot's group to recolor.
 */
export function recolorHighlightGroup(viewer, uiWord, color, kind = 'highlight') {
  if (!uiWord) return;
  if (kind === 'highlight' ? !uiWord.highlightColor : !uiWord.markupType) return;
  const { n, annots } = groupAnnotations(viewer, uiWord, kind);
  viewer.doc.docHistory.recordAnnotFields(annots, ['color'], [n], kind === 'highlight' ? 'Recolored highlight' : 'Recolored markup', () => {
    for (const annot of annots) annot.color = color;
  });

  viewer.renderHighlights(n);
  viewer.annotationsEdited(n);
  UiOcrWord.updateUI();
  // Refresh the row's color swatch in an open comments panel.
  if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
}

/**
 * Set the comment on the highlight (or line-markup) group containing the first selected word.
 * Author and creation time are set on the first non-empty comment, kept through later edits, and removed when it is cleared.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Array<InstanceType<typeof UiOcrWord>>} selectedWords
 * @param {string} comment
 * @param {('highlight'|'line')} [kind='highlight'] - Which markup slot's group to comment.
 */
export function modifyHighlightComment(viewer, selectedWords, comment, kind = 'highlight') {
  if (!selectedWords || selectedWords.length === 0) return;
  const pageIndex = selectedWords[0].word.line.page.n;
  const pageAnnotations = /** @type {Array<AnnotationHighlight>} */ (viewer.doc.annotations.pages[pageIndex]);
  const matchingAnnot = pageAnnotations.find((annot) => annotMatchesWord(annot, selectedWords[0].word, kind));
  if (!matchingAnnot || !matchingAnnot.groupId) return;
  const author = viewer.opt.commentAuthor || '';
  const now = new Date().toISOString();
  // A same-groupId annot of a different kind is a separate markup (`hl-0` recurs across `addHighlights` calls), so the edit must not leak onto it.
  const rows = pageAnnotations.filter(
    (annot) => annot.groupId === matchingAnnot.groupId && (annot.type ?? 'highlight') === (matchingAnnot.type ?? 'highlight'),
  );
  viewer.doc.docHistory.recordAnnotFields(rows, ['comment', 'author', 'createdAt', 'replies'], [pageIndex], 'Edited comment', () => {
    for (const annot of rows) {
      annot.comment = comment;
      if (comment) {
        if (author && !annot.author) annot.author = author;
        if (!annot.createdAt) annot.createdAt = now;
      } else {
        // An emptied comment that still has replies is reverted by the caller,
        // so reaching here means an intentional delete of the whole conversation.
        delete annot.author;
        delete annot.createdAt;
        delete annot.replies;
      }
    }
  });
  viewer._syncWordMarkups(pageIndex);
}

/**
 * Replace the comment reply thread on the highlight (or line-markup) group containing `uiWord`.
 * An empty list removes the thread.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {import('./viewerWordObjects.js').UiOcrWord} uiWord - Any word of the target group.
 * @param {AnnotationReply[]} replies
 * @param {('highlight'|'line')} [kind='highlight'] - Which markup slot's group to set replies on.
 */
export function setHighlightReplies(viewer, uiWord, replies, kind = 'highlight') {
  const pageIndex = uiWord.word.line.page.n;
  const pageAnnotations = /** @type {Array<AnnotationHighlight>} */ (viewer.doc.annotations.pages[pageIndex] || []);
  const matchingAnnot = pageAnnotations.find((annot) => annotMatchesWord(annot, uiWord.word, kind));
  if (!matchingAnnot || !matchingAnnot.groupId) return;
  // A same-groupId annot of another kind is a different markup, never part of this thread.
  const rows = pageAnnotations.filter(
    (annot) => annot.groupId === matchingAnnot.groupId && (annot.type ?? 'highlight') === (matchingAnnot.type ?? 'highlight'),
  );
  viewer.doc.docHistory.recordAnnotFields(rows, ['replies'], [pageIndex], 'Edited comment', () => {
    for (const annot of rows) {
      if (replies.length > 0) annot.replies = replies;
      else delete annot.replies;
    }
  });
}
