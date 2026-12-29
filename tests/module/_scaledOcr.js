/**
 * Scale coordinates and line metrics in an hOCR string.
 * @param {string} hocr
 * @param {number} sx
 * @param {number} [sy]
 */
export function hocrAtScale(hocr, sx, sy = sx) {
  const scaled = (/** @type {string} */ v, /** @type {number} */ factor) => String(Math.round(Number(v) * factor));
  return hocr
    .replace(/\bbbox (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)/g, (_, l, t, r, b) => `bbox ${scaled(l, sx)} ${scaled(t, sy)} ${scaled(r, sx)} ${scaled(b, sy)}`)
    .replace(/\bbaseline (-?[\d.e-]+) (-?[\d.]+)/g, (_, slope, offset) => `baseline ${Number(slope) * (sy / sx)} ${scaled(offset, sy)}`)
    .replace(/\b(x_size|x_ascenders|x_descenders) (-?[\d.]+)/g, (_, key, v) => `${key} ${Number(v) * sy}`);
}

/**
 * Scale positions and sizes in an ALTO string.
 * @param {string} alto
 * @param {number} sx
 * @param {number} [sy]
 */
export function altoAtScale(alto, sx, sy = sx) {
  return alto.replace(/\b(HPOS|VPOS|WIDTH|HEIGHT)="(\d+)"/g, (_, key, v) => `${key}="${Math.round(Number(v) * (key === 'HPOS' || key === 'WIDTH' ? sx : sy))}"`);
}
