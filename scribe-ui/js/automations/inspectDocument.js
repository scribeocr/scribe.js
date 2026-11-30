import { nativeTextForPage, wordDrawBox } from '../../../js/textEdits.js';
import { ensureType3GlyphCodes } from '../../../js/type3GlyphMappings.js';

const lineIcon = (inner) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true">${inner}</svg>`;
const CHEVRON_SVG = lineIcon('<path d="M9 6l6 6-6 6"/>');
const PICK_SVG = lineIcon('<circle cx="12" cy="12" r="5.2"/><path d="M12 3.5V7M12 17v3.5M3.5 12H7M17 12h3.5"/>');
const PEN_SVG = lineIcon('<path d="M4 20h4l10.5-10.5a1.5 1.5 0 0 0 0-2.1l-1.9-1.9a1.5 1.5 0 0 0-2.1 0L4 16z"/><path d="M13 7l4 4"/>');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PAPER_NAMES = {
  '612x792': 'Letter', '595x842': 'A4', '612x1008': 'Legal', '842x1191': 'A3', '420x595': 'A5', '792x1224': 'Tabloid',
};
const FILTER_LABELS = {
  DCTDecode: 'JPEG', JPXDecode: 'JPEG 2000', CCITTFaxDecode: 'CCITT fax', JBIG2Decode: 'JBIG2', FlateDecode: 'Flate', LZWDecode: 'LZW', RunLengthDecode: 'Run-length',
};
const STANDARD_INFO_KEYS = new Set(['Title', 'Author', 'Subject', 'Keywords', 'CreationDate', 'ModDate', 'Creator', 'Producer', 'Trapped']);
const IMAGE_ROW_LIMIT = 8;
const FONT_ROW_LIMIT = 10;
/** Rows one "Show more" adds. */
const ROW_STEP = 20;
const GLYPH_CELL_LIMIT = 210;
const GLYPH_STEP = 140;
const SVGNS = 'http://www.w3.org/2000/svg';
/** @param {number} cp */
const hexCp = (cp) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Decimal units, so the figures agree with the file size operating systems report. */
const fmtBytes = (n) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);
const fmtInt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * A PDF date ("D:20210128140332-05'00'") as "Jan 28, 2021, 14:03 (UTC-05)"; anything else is returned as written.
 * @param {string} s
 */
function fmtPdfDate(s) {
  const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?([+\-Z])?(\d{2})?'?(\d{2})?/.exec(s || '');
  if (!m) return s || '';
  const [, y, mo, d, hh = '00', mm = '00', , sign, oh, om] = m;
  let out = `${MONTHS[+mo - 1] || mo} ${+d}, ${y}, ${hh}:${mm}`;
  if (sign && sign !== 'Z') out += ` (UTC${sign}${oh}${om && om !== '00' ? `:${om}` : ''})`;
  else if (sign === 'Z') out += ' (UTC)';
  return out;
}

/**
 * @param {number} w - Points.
 * @param {number} h - Points.
 */
function fmtPageSize(w, h) {
  const inches = (v) => (v / 72).toFixed(1).replace(/\.0$/, '');
  const name = PAPER_NAMES[`${w}x${h}`] || PAPER_NAMES[`${h}x${w}`] || null;
  return `${inches(w)} × ${inches(h)} in${name ? ` · ${name}` : ''}`;
}

/**
 * The Page sizes row's value.
 * @param {string[]} sizes - Most common first.
 */
const sizesValue = (sizes) => (sizes.length ? `${sizes.slice(0, 3).join(', ')}${sizes.length > 3 ? ` · ${fmtInt(sizes.length - 3)} more` : ''}` : null);

/**
 * @param {import('../../../js/pdf/resourceInventory.js').InventoryImage} im
 */
function imageFormat(im) {
  const codec = FILTER_LABELS[im.filter || ''] || im.filter || 'Uncompressed';
  const cs = im.colorSpace || '';
  const depth = im.imageMask ? 'stencil' : im.bitsPerComponent === 1 ? '1-bit' : /RGB/.test(cs) ? 'RGB' : /Gray/.test(cs) ? 'gray' : /CMYK/.test(cs) ? 'CMYK' : /Indexed/.test(cs) ? 'indexed' : cs;
  return `${codec} · ${depth}`;
}

/**
 * The font's type.
 * @param {import('../../../js/pdf/resourceInventory.js').InventoryFont} f
 * @param {boolean} [withSubset] - Append "(subset)" for a subset program.
 */
function fontTypeLabel(f, withSubset = true) {
  const labels = {
    Type1: 'Type 1', TrueType: 'TrueType', Type0: f.cidSubtype === 'CIDFontType0' ? 'Type 1 (CID)' : 'TrueType (CID)', Type3: 'Type 3', MMType1: 'Type 1 (MM)',
  };
  const base = labels[f.subtype] || f.subtype || '?';
  return `${base}${withSubset && f.subset ? ' (subset)' : ''}`;
}

/**
 * 1-based page numbers as ranges: "1–3, 7".
 * @param {number[]} pages - 0-based, ascending.
 * @param {number} pageCount
 */
function pagesLabel(pages, pageCount) {
  if (pages.length === pageCount && pageCount > 1) return 'all';
  if (pages.length > 4) return `${pages.length} pages`;
  const out = [];
  let start = pages[0]; let prev = pages[0];
  for (let i = 1; i <= pages.length; i++) {
    if (pages[i] === prev + 1) { prev = pages[i]; continue; }
    out.push(start === prev ? `${start + 1}` : `${start + 1}–${prev + 1}`);
    start = pages[i]; prev = pages[i];
  }
  return out.join(', ');
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 */
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** @param {string} text */
const catHeader = (text) => el('div', 'scribe-am-cat', text);

/**
 * Two-column label/value rows. A null value reads "Not set"; `hideEmpty` drops such rows instead.
 * @param {Array<[string, ?string]>} rows
 * @param {boolean} [hideEmpty]
 */
function kvRows(rows, hideEmpty = false) {
  const grid = el('div', 'scribe-am-ins-rows');
  for (const [label, value] of rows) {
    const empty = value == null || value === '';
    if (empty && hideEmpty) continue;
    const row = el('div', 'scribe-am-ins-kv');
    row.append(el('div', 'scribe-am-ins-k', label));
    const v = el('div', 'scribe-am-ins-v');
    if (empty) v.append(el('span', 'scribe-am-ins-notset', 'Not set'));
    else v.textContent = value;
    row.append(v);
    grid.append(row);
  }
  return grid;
}

const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const XMPMETA_NS = 'adobe:ns:meta/';

/**
 * @typedef {Object} XmpProp
 * @property {string} prefix - The namespace prefix as the packet wrote it.
 * @property {string} local
 * @property {string} uri - The schema's namespace URI.
 * @property {'text'|'seq'|'bag'|'alt'|'struct'} kind
 * @property {string} [value]
 * @property {Array<{kind: 'text'|'struct', lang: ?string, value?: string, fields?: XmpProp[]}>} [items]
 * @property {XmpProp[]} [fields]
 */

/**
 * The properties of an XMP packet, in packet order, with the toolkit that wrote it and its root element.
 * @param {string} text
 * @returns {?{props: XmpProp[], blocks: number, tk: ?string, root: Element}} null when the packet is not well-formed XML.
 */
function readXmp(text) {
  const dom = new DOMParser().parseFromString(text, 'application/xml');
  if (dom.getElementsByTagName('parsererror').length) return null;
  const props = [];
  let blocks = 0;
  for (const rdf of dom.getElementsByTagNameNS(RDF_NS, 'RDF')) {
    for (const d of rdf.children) {
      if (d.namespaceURI !== RDF_NS || d.localName !== 'Description') continue;
      blocks += 1;
      props.push(...xmpFields(d));
    }
  }
  const root = dom.getElementsByTagNameNS(XMPMETA_NS, 'xmpmeta')[0] || dom.documentElement;
  const tk = root.getAttributeNS(XMPMETA_NS, 'xmptk');
  return {
    props, blocks, tk: tk ? tk.trim() : null, root,
  };
}

/**
 * The packet as indented XML, under the writer's own element names.
 * @param {Element} root
 * @returns {HTMLElement}
 */
function xmpXml(root) {
  const out = el('div', 'scribe-am-ins-xml');
  const walk = (elem, depth) => {
    const pad = '  '.repeat(depth);
    const kids = [...elem.children];
    const text = kids.length ? '' : (elem.textContent || '').trim();
    const open = el('span', 't');
    open.append(document.createTextNode('<'), el('span', 'n', elem.tagName));
    for (const a of elem.attributes) open.append(document.createTextNode(` ${a.name}="`), el('span', 'a', a.value), document.createTextNode('"'));
    open.append(document.createTextNode(kids.length || text ? '>' : '/>'));
    out.append(document.createTextNode(pad), open);
    if (!kids.length) {
      if (text) out.append(el('span', 'v', text), el('span', 't', `</${elem.tagName}>`));
      out.append(document.createTextNode('\n'));
      return;
    }
    out.append(document.createTextNode('\n'));
    for (const c of kids) walk(c, depth + 1);
    out.append(document.createTextNode(pad), el('span', 't', `</${elem.tagName}>`), document.createTextNode('\n'));
  };
  walk(root, 0);
  return out;
}

/**
 * A description's or structure's properties.
 * XMP lets a property be written as an attribute of its parent instead of a child element, so both forms are read.
 * @param {Element} elem
 * @returns {XmpProp[]}
 */
function xmpFields(elem) {
  const out = [];
  for (const a of elem.attributes) {
    if (a.namespaceURI === RDF_NS || a.namespaceURI === XML_NS || a.namespaceURI === XMLNS_NS) continue;
    out.push({
      prefix: a.prefix || '', local: a.localName, uri: a.namespaceURI || '', kind: 'text', value: a.value,
    });
  }
  for (const c of elem.children) if (c.namespaceURI !== RDF_NS) out.push(xmpProp(c));
  return out;
}

/**
 * @param {Element} elem - A property element.
 * @returns {XmpProp}
 */
function xmpProp(elem) {
  const base = { prefix: elem.prefix || '', local: elem.localName, uri: elem.namespaceURI || '' };
  if (elem.getAttributeNS(RDF_NS, 'parseType') === 'Resource') return { ...base, kind: 'struct', fields: xmpFields(elem) };
  const rdfChild = (name) => [...elem.children].find((c) => c.namespaceURI === RDF_NS && c.localName === name);
  const arr = rdfChild('Seq') || rdfChild('Bag') || rdfChild('Alt');
  if (arr) {
    const items = [...arr.children].filter((li) => li.namespaceURI === RDF_NS && li.localName === 'li').map(xmpItem);
    return { ...base, kind: /** @type {'seq'|'bag'|'alt'} */ (arr.localName.toLowerCase()), items };
  }
  const desc = rdfChild('Description');
  if (desc) return { ...base, kind: 'struct', fields: xmpFields(desc) };
  if (elem.children.length) return { ...base, kind: 'struct', fields: xmpFields(elem) };
  return { ...base, kind: 'text', value: (elem.textContent || '').trim() };
}

/**
 * @param {Element} li - An array entry.
 * @returns {{kind: 'text'|'struct', lang: ?string, value?: string, fields?: XmpProp[]}}
 */
function xmpItem(li) {
  const lang = li.getAttributeNS(XML_NS, 'lang') || null;
  const desc = [...li.children].find((c) => c.namespaceURI === RDF_NS && c.localName === 'Description');
  const attrProps = [...li.attributes].some((a) => a.namespaceURI !== RDF_NS && a.namespaceURI !== XML_NS && a.namespaceURI !== XMLNS_NS);
  if (li.getAttributeNS(RDF_NS, 'parseType') === 'Resource' || li.children.length || attrProps) return { kind: 'struct', lang, fields: xmpFields(desc || li) };
  return { kind: 'text', lang, value: (li.textContent || '').trim() };
}

/**
 * A packet's properties as rows under a header per schema, each named as the packet names it, each value as stored.
 * A structure, or a list of them, opens under its own row.
 * @param {XmpProp[]} props
 * @returns {DocumentFragment}
 */
function xmpRows(props) {
  const out = document.createDocumentFragment();
  const groups = new Map();
  for (const p of props) {
    const key = p.uri || p.prefix;
    if (!groups.has(key)) groups.set(key, { prefix: p.prefix, uri: p.uri, props: [] });
    groups.get(key).props.push(p);
  }
  for (const g of groups.values()) {
    const hd = el('div', 'scribe-am-ins-schema', g.prefix || 'no prefix');
    if (g.uri) hd.append(el('span', '', ` · ${g.uri}`));
    out.append(hd, xmpGrid(g.props));
  }
  return out;
}

/**
 * @param {XmpProp[]} props
 * @returns {HTMLElement}
 */
function xmpGrid(props) {
  const grid = el('div', 'scribe-am-ins-rows');
  for (const p of props) {
    const row = el('div', 'scribe-am-ins-kv scribe-am-ins-tech');
    const k = el('div', 'scribe-am-ins-k');
    k.append(document.createTextNode(`${p.prefix}:`), document.createElement('wbr'), document.createTextNode(p.local));
    const v = el('div', 'scribe-am-ins-v');
    const items = p.kind === 'struct' ? [{ kind: 'struct', lang: null, fields: p.fields }] : (p.items || []);
    if (p.kind === 'struct' || items.some((it) => it.kind === 'struct')) {
      row.classList.add('scribe-am-ins-xrow');
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.setAttribute('aria-expanded', 'false');
      const tw = el('span', 'scribe-am-ins-tw');
      tw.innerHTML = CHEVRON_SVG;
      v.append(tw, document.createTextNode(p.kind === 'struct' ? `${items[0].fields.length} field${items[0].fields.length === 1 ? '' : 's'}` : `${items.length} entr${items.length === 1 ? 'y' : 'ies'}`));
      const nest = el('div', 'scribe-am-ins-nest');
      nest.hidden = true;
      items.forEach((it, i) => {
        if (items.length > 1) nest.append(el('div', 'scribe-am-ins-nest-hd', `${p.local} ${i + 1}`));
        nest.append(it.kind === 'text' ? kvRows([['', it.value || null]]) : xmpGrid(it.fields || []));
      });
      const toggle = () => {
        const open = nest.hidden;
        nest.hidden = !open;
        row.classList.toggle('open', open);
        row.setAttribute('aria-expanded', String(open));
      };
      row.addEventListener('click', toggle);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      row.append(k, v);
      grid.append(row, nest);
      continue;
    }
    let text = '';
    let lang = null;
    if (p.kind === 'text') text = p.value || '';
    else if (p.kind === 'alt') {
      const it = items.find((x) => x.lang === 'x-default') || items[0];
      if (it) { text = it.value || ''; lang = it.lang; }
    } else text = items.filter((x) => x.kind === 'text' && x.value).map((x) => x.value).join(', ');
    if (text) {
      v.append(document.createTextNode(text));
      if (lang) v.append(el('span', 'scribe-am-ins-lang', ` · ${lang}`));
      if (p.kind === 'alt' && items.length > 1) v.append(el('span', 'scribe-am-ins-lang', ` · +${items.length - 1} more`));
    } else v.append(el('span', 'scribe-am-ins-notset', 'Not set'));
    row.append(k, v);
    grid.append(row);
  }
  return grid;
}

/**
 * @typedef {Object} DrillGlyph - One glyph of the font open in the glyph view.
 * @property {number} i - Index in the program.
 * @property {import('../../../js/font-parser/src/glyph.js').Glyph} glyph
 * @property {?string} name
 * @property {?string} text - What the document's text carries for the glyph, or null when no character reaches it.
 * @property {string[]} keys - The strings that mean this glyph in extracted text.
 * @property {?number} cp - The lowest code point the glyph answers to.
 * @property {boolean} placeholder - The text is a private-use code point rather than a real character.
 * @property {?string} hash - The outline's hash, which a recorded character is keyed by.
 * @property {number[]} codes - The character codes that reach the glyph.
 * @property {number} uses - Occurrences in the document's text.
 * @property {Set<number>} pages - 0-based pages with a use.
 * @property {?{n: number, wordId: string}} first - The first use in reading order.
 */

/**
 * Build the workspace into `container`.
 * @param {import('./registry.js').AutomationHost} host
 * @param {HTMLElement} container
 * @param {?{setSubview: (title: ?string) => void}} [nav] - The host's header.
 *   A title puts the workspace in a sub-view whose back control calls `back()`.
 *   Null restores the workspace's own title.
 * @returns {{refresh: () => void, teardown: () => void, pageChanged: () => void, selectWord: (n: number, wordId: string) => boolean,
 *   clearPin: () => boolean, hasPin: () => boolean, armedChanged: (on: boolean) => void, back: () => boolean, inSubview: () => boolean, clearGlyph: () => boolean}}
 */
export function buildInspectWorkspace(host, container, nav = null) {
  const { viewer } = host;
  container.textContent = '';
  const body = el('div', 'scribe-am-ins');
  container.appendChild(body);

  /** @type {?import('../../../js/pdf/resourceInventory.js').ResourceInventory} */
  let inv = null;
  let invTimer = 0;
  let scope = 'page';
  let curPage = viewer.state.cp.n;
  let shownImages = IMAGE_ROW_LIMIT;
  let shownFonts = FONT_ROW_LIMIT;
  /** @type {?HTMLButtonElement} The Fonts group's "Identify font" control, rebuilt with the group. */
  let pickBtn = null;
  /** Fonts whose detail rows are open, by identity (program object number or name). */
  const openFonts = new Set();
  let xmpOpen = false;
  let xmlOpen = false;
  /** @type {?string} The packet text `xmpParsed` was read from. */
  let xmpSource = null;
  /** @type {?ReturnType<typeof readXmp>} */
  let xmpParsed = null;
  /** @type {?import('../../../js/pdf/resourceInventory.js').InventoryFont} */
  let pinnedFont = null;
  /** @type {?import('../../../js/pdf/resourceInventory.js').InventoryFont} */
  let hoverFont = null;
  /** @type {Map<number, HTMLElement>} */
  const masks = new Map();
  const maskId = Math.random().toString(36).slice(2, 8);
  /**
   * State for the open glyph view, or null when closed.
   * @type {?{font: import('../../../js/pdf/resourceInventory.js').InventoryFont, program: import('../../../js/pdf/glyphResolve.js').EditFontProgram, faceName: ?string,
   *   glyphs: DrillGlyph[], byCode: Map<number, DrillGlyph>, part: ?HTMLElement, scrollTop: number, paintSel: () => void, setFoot: (g: ?DrillGlyph) => void,
   *   refreshCaps: () => void, counting: boolean}}
   */
  let drill = null;
  /** @type {?DrillGlyph} */
  let selGlyph = null;
  let shownGlyphs = GLYPH_CELL_LIMIT;
  /** Whether Edit Characters is on. */
  let editMode = false;
  /** @type {?Type3GlyphHashes} The document's outline hashes, requested when a glyph view opens. */
  let hashes = null;
  /** @type {?() => void} Closes the word field open on the page. */
  let closeField = null;
  /**
   * Edit Characters' queue of words and single glyphs to type, or null while the mode is off.
   * @type {?Array<{kind: 'word'|'glyph', n: number, word: any, entry: any, g?: DrillGlyph}>}
   */
  let queue = null;
  let queueAt = 0;
  /** @type {Array<any>} Items skipped in this pass, asked again after the rest. */
  let queueSkipped = [];
  /** @type {?string} The word the page was last brought to for the queue, so a repaint does not scroll again. */
  let queueShown = null;
  /** @type {?() => void} Removes the ring around the queue's word on the page. */
  let closeRing = null;
  const radioName = `scribe-am-ins-scope-${Math.random().toString(36).slice(2, 8)}`;
  const fontKey = (f) => (f.programObjNum != null ? `p${f.programObjNum}` : `n-${f.name}-${f.fontObjNums[0]}`);

  /**
   * Dim every rendered page except the words drawn with `font`.
   * @param {?import('../../../js/pdf/resourceInventory.js').InventoryFont} font - Null removes the mask.
   * @param {?DrillGlyph} [glyph] - Narrows the exception to the words that draw this glyph.
   */
  const applyMask = (font, glyph = null) => {
    for (const layer of masks.values()) layer.remove();
    masks.clear();
    const doc = viewer.doc;
    if (!font || !doc) return;
    const zoom = viewer.zoomLevel || 1;
    const pad = 3 / zoom;
    const radius = 3 / zoom;
    const svgEl = (tag, attrs) => {
      const e = document.createElementNS(SVGNS, tag);
      for (const k in attrs) e.setAttribute(k, String(attrs[k]));
      return e;
    };
    for (const n of viewer.windowPages(viewer.state.cp.n)) {
      const pageEl = viewer.pageContainerArr[n];
      if (!pageEl) continue;
      const page = doc.pageStore.readOnlyPage(n);
      const nt = nativeTextForPage(doc, page);
      const runs = [];
      for (const line of page?.lines || []) {
        // Rotated lines are not supported yet.
        if (line.orientation) continue;
        let run = null;
        for (const word of line.words) {
          const entry = nt[word.id];
          let hit = !!entry && entry.fontObjNum != null && font.fontObjNums.includes(entry.fontObjNum);
          // Recorded codes still find the glyph once a word's text reads as characters.
          if (hit && glyph) hit = entry.codes ? glyph.codes.some((c) => entry.codes.includes(c)) : glyph.keys.some((k) => word.text.includes(k));
          if (!hit) {
            run = null;
            continue;
          }
          const box = wordDrawBox(doc, word);
          if (run) {
            run.right = Math.max(run.right, box.right);
            run.top = Math.min(run.top, box.top);
            run.bottom = Math.max(run.bottom, box.bottom);
          } else {
            run = box;
            runs.push(run);
          }
        }
      }
      const layer = viewer.createGroup(n, 0);
      layer.classList.add('scribe-layer-inspect-mask');
      layer.style.pointerEvents = 'none';
      const w = parseFloat(layer.style.width);
      const h = parseFloat(layer.style.height);
      const id = `scribe-mask-${maskId}-${n}`;
      const svg = svgEl('svg', { width: w, height: h, viewBox: `0 0 ${w} ${h}` });
      svg.style.cssText = 'position:absolute;left:0;top:0;display:block';
      const mask = svgEl('mask', {
        id, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: w, height: h,
      });
      mask.appendChild(svgEl('rect', { width: w, height: h, fill: '#fff' }));
      for (const r of runs) {
        mask.appendChild(svgEl('rect', {
          x: r.left - pad, y: r.top - pad, width: r.right - r.left + 2 * pad, height: r.bottom - r.top + 2 * pad, rx: radius, fill: '#000',
        }));
      }
      svg.appendChild(mask);
      svg.appendChild(svgEl('rect', {
        width: w, height: h, fill: 'rgba(255,255,255,.6)', mask: `url(#${id})`,
      }));
      layer.appendChild(svg);
      // Before the select layer, so a text selection still tints over the mask.
      pageEl.insertBefore(layer, viewer.getSelectGroup(n, 0));
      masks.set(n, layer);
    }
  };
  /** The character the document records for a placeholder glyph, or null. */
  const charOf = (g) => (g.placeholder && g.hash ? (viewer.doc?.type3GlyphMappings.get(g.hash) ?? null) : null);
  /**
   * A word as the font draws it, in the placeholder code points the font's own face maps to its glyphs.
   * It follows the recorded glyph codes, so it stays the same after the word's text is repaired.
   */
  const glyphRun = (word, entry) => (entry?.codes ? entry.codes.map((c, i) => (c >= 0 ? String.fromCodePoint(0xE000 + c) : (word.chars?.[i]?.text ?? ''))).join('') : word.text);
  /** A word's current reading: the recorded characters, with a dot per glyph that has none. */
  const readingOfWord = (word, entry) => {
    if (!entry?.codes || !drill) return word.text;
    return entry.codes.map((c, i) => {
      if (c < 0) return word.chars?.[i]?.text ?? '';
      const g = drill.byCode.get(c);
      return g ? (charOf(g) ?? '·') : '·';
    }).join('');
  };
  const maskNow = () => {
    if (drill && selGlyph) applyMask(drill.font, selGlyph);
    else if (drill && editMode) applyMask(drill.font);
    else applyMask(pinnedFont || hoverFont);
  };
  /**
   * A fresh layer above the page's other layers, in the coordinate space of `orientation`, for the ring and the word field.
   * The caller removes it with what it holds.
   * @param {number} n
   * @param {number} orientation
   * @returns {?HTMLDivElement}
   */
  const floatingLayer = (n, orientation) => {
    const pageEl = viewer.getTextGroup(n, orientation)?.parentElement;
    if (!pageEl) return null;
    const layer = viewer.createGroup(n, orientation);
    layer.classList.add('scribe-layer-inspect');
    layer.style.zIndex = '4';
    layer.style.pointerEvents = 'none';
    pageEl.appendChild(layer);
    return layer;
  };

  /**
   * The grow controls under a truncated list.
   * @param {number} total
   * @param {number} shown
   * @param {number} step - Rows one "Show more" adds.
   * @param {(n: number) => void} setShown
   * @param {() => void} repaint - Rebuilds the list with the new count.
   */
  const showMoreLine = (total, shown, step, setShown, repaint) => {
    const out = document.createDocumentFragment();
    if (shown >= total) return out;
    const linkTo = (text, n) => {
      const a = el('a', 'scribe-am-ins-more-link', text);
      a.href = '#';
      a.addEventListener('click', (e) => { e.preventDefault(); setShown(n); repaint(); });
      return a;
    };
    const more = el('div', 'scribe-am-ins-more', `${fmtInt(total - shown)} more · `);
    more.append(linkTo(`Show ${Math.min(step, total - shown)} more`, shown + step), document.createTextNode(' · '), linkTo(`Show all ${fmtInt(total)}`, total));
    out.append(more);
    return out;
  };

  /**
   * A line of the words this font drew, in the document's own face once the renderer has rebuilt it; null when no text used it.
   * @param {import('../../../js/pdf/resourceInventory.js').InventoryFont} f
   * @param {(program: ?import('../../../js/pdf/glyphResolve.js').EditFontProgram, faceName: ?string) => void} onProgram - Called once the program has settled, with the face it is registered under.
   */
  const sampleFor = (f, onProgram) => {
    const doc = viewer.doc;
    if (!doc) return null;
    const words = [];
    let firstPage = -1;
    for (const p of f.pages.slice(0, 3)) {
      const page = doc.pageStore.readOnlyPage(p);
      if (!page || page.textSource !== 'pdf') continue;
      const nt = nativeTextForPage(doc, page);
      for (const line of page.lines) {
        for (const w of line.words) {
          if (nt[w.id]?.fontObjNum == null || !f.fontObjNums.includes(nt[w.id].fontObjNum)) continue;
          words.push(glyphRun(w, nt[w.id]));
          if (firstPage < 0) firstPage = p;
          if (words.join(' ').length > 48) break;
        }
        if (words.join(' ').length > 48) break;
      }
      if (words.length) break;
    }
    if (!words.length) return null;
    const line = el('div', 'scribe-am-ins-sample', words.join(' '));
    const fontObjNum = f.fontObjNums[0];
    Promise.resolve(doc.images.getEditFont(firstPage, fontObjNum)).then((ef) => {
      if (ef?.faceName && line.isConnected) line.style.fontFamily = `'${ef.faceName}'`;
      // A Type 3 font whose glyphs are bitmaps yields no program, and its text is placeholders that no face can draw.
      else if (f.subtype === 'Type3' && line.isConnected && /^[\s\uE000-\uF8FF]*$/.test(line.textContent || '')) line.replaceWith(el('div', 'scribe-am-ins-note', 'Glyphs are drawn by procedures in the file; no sample.'));
      onProgram(ef?.program || null, ef?.faceName || null);
    }).catch(() => onProgram(null, null));
    return line;
  };

  const documentGroup = () => {
    const doc = viewer.doc;
    const isPdf = !!doc?.images?.pdfData;
    const meta = isPdf ? doc.getMetadata() : null;
    const info = meta?.info || {};
    const name = doc?.inputData?.inputFileNames?.[0] || null;
    const pageCount = doc ? doc.pageMetrics.length : 0;
    /** @type {Array<[string, ?string]>} */
    const rows = [['Name', name]];
    if (isPdf) {
      rows.push(['Kind', `PDF${inv?.version ? ` ${inv.version}` : ''}`]);
      rows.push(['Size', `${fmtBytes(doc.images.pdfData.byteLength)} (${fmtInt(doc.images.pdfData.byteLength)} bytes)`]);
      rows.push(['Pages', String(pageCount)]);
      const stats = doc.inputData.pageStats || [];
      const counts = new Map();
      for (const ps of stats) { if (!ps?.pageSize) continue; const k = `${ps.pageSize[0]}x${ps.pageSize[1]}`; counts.set(k, (counts.get(k) || 0) + 1); }
      const sizes = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, c]) => {
        const [w, h] = k.split('x').map(Number);
        return counts.size > 1 ? `${PAPER_NAMES[`${w}x${h}`] || fmtPageSize(w, h)} ×${c}` : fmtPageSize(w, h);
      });
      rows.push(['Page sizes', sizesValue(sizes)]);
      rows.push(['Title', info.Title || null], ['Author', info.Author || null], ['Subject', info.Subject || null], ['Keywords', info.Keywords || null]);
      rows.push(['Created', info.CreationDate ? fmtPdfDate(info.CreationDate) : null], ['Modified', info.ModDate ? fmtPdfDate(info.ModDate) : null]);
      rows.push(['Application', info.Creator || null], ['PDF producer', info.Producer || null]);
      for (const [k, v] of Object.entries(info)) if (!STANDARD_INFO_KEYS.has(k) && typeof v === 'string') rows.push([k, v]);
    } else if (doc) {
      const src = doc.images.nativeSrc?.[0];
      const format = src?.format ? src.format.toUpperCase() : null;
      rows.push(['Kind', format ? `${format} image` : 'Image']);
      // No original file bytes survive an image import; the stored data URL is the same encoding when the file was PNG or JPEG.
      const dataUrl = src?.src;
      const approxBytes = dataUrl ? Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4) : null;
      rows.push(['Size', approxBytes != null ? `${fmtBytes(approxBytes)} (${fmtInt(approxBytes)} bytes)` : null]);
      rows.push(['Pages', String(pageCount)]);
      const counts = new Map();
      for (const pm of doc.pageMetrics) { if (!pm?.dims) continue; const k = `${Math.round(pm.dims.width)}x${Math.round(pm.dims.height)}`; counts.set(k, (counts.get(k) || 0) + 1); }
      const sizes = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${k.replace('x', ' × ')} px${counts.size > 1 ? ` ×${c}` : ''}`);
      rows.push(['Page sizes', sizesValue(sizes)]);
    }
    const frag = document.createDocumentFragment();
    frag.append(catHeader('Document'), kvRows(rows));
    if (isPdf) {
      const encrypted = !!meta?.encrypted;
      const perms = inv?.permissions;
      const allowed = perms ? [perms.print && 'printing', perms.copy && 'copying', perms.modify && 'editing', perms.annotate && 'annotating'].filter(Boolean) : null;
      const permText = !encrypted ? 'All allowed' : allowed ? (allowed.length ? allowed.map((s, i) => (i === 0 ? s[0].toUpperCase() + s.slice(1) : s)).join(', ') : 'None') : null;
      frag.append(catHeader('Security'), kvRows([
        ['Encryption', encrypted ? 'Encrypted' : 'None'],
        ['Permissions', permText],
        ['Signatures', meta?.signatures?.length ? String(meta.signatures.length) : null],
      ]));
    }
    /** @type {Array<[string, ?string]>} */
    const contents = [];
    if (isPdf) {
      const stats = doc.inputData.pageStats;
      const type = doc.inputData.pdfType;
      if (stats) {
        const bodyPages = stats.filter((p) => p && p.bodyReadableChars >= 100).length;
        const scanPages = stats.filter((p) => p && p.largestImageFrac >= 0.95).length;
        const sparseNative = !bodyPages && doc.activeLayer === 'pdf'
          && stats.some((p) => p && p.bodyReadableChars > 0 && p.largestImageFrac < 0.95);
        const textKind = type === 'ocr' ? `OCR layer on ${pageCount} pages`
          : bodyPages ? `Native text on ${bodyPages} of ${pageCount} pages`
            : sparseNative ? 'Sparse native text' : 'No usable text';
        contents.push(['Text', textKind]);
        contents.push(['Scanned pages', scanPages ? `${scanPages} of ${pageCount}` : null]);
      }
      const countNodes = (nodes) => nodes.reduce((a, n) => a + 1 + (n.children ? countNodes(n.children) : 0), 0);
      const bookmarks = countNodes(doc.outline || []);
      const fields = (doc.annotations?.pages || []).flat().filter((a) => a.type === 'field').length;
      contents.push(['Bookmarks', bookmarks ? String(bookmarks) : null], ['Form fields', fields ? String(fields) : null]);
      // The name tree lists every attachment with its size.
      // The object sweep only counts file specifications, so it stands in when the tree is empty.
      const attached = doc.attachments?.files || [];
      contents.push(['Attachments', attached.length
        ? `${attached.length}: ${attached.map((f) => (f.size == null ? f.name : `${f.name} (${fmtBytes(f.size)})`)).join(', ')}`
        : (meta?.embeddedFiles?.length ? String(meta.embeddedFiles.length) : null)]);
      // The PDF specification calls a file tagged only when its catalog also sets `/MarkInfo` `/Marked`, so a structure tree alone reads as No.
      contents.push(['Tagged PDF', !meta?.structTree ? 'No' : meta.marked ? 'Yes' : 'No (structure tree present)']);
      contents.push(['Document ID', meta?.docId ? String(meta.docId).replace(/[<>()]/g, '') : null]);
      contents.push(['Prior saves', meta?.priorRevisions ? `${meta.priorRevisions} retained in file` : null]);
    } else if (doc) {
      contents.push(['Text', doc.inputData.ocrApplied ? 'Recognized' : 'None yet — run Recognize Text']);
    }
    const packet = isPdf && meta?.xmp?.catalog && meta.xmp.catalog !== '(unreadable)' ? meta.xmp.catalog : null;
    if (packet && packet !== xmpSource) { xmpSource = packet; xmpParsed = readXmp(packet); }
    const xmp = packet ? xmpParsed : null;
    if (packet && !xmp) contents.splice(contents.findIndex(([l]) => l === 'Document ID'), 0, ['XMP metadata', `${fmtInt(meta.xmp.catalogBytes)} bytes`]);
    const grid = kvRows(contents, true);
    if (xmp) {
      const n = xmp.props.length;
      const row = el('div', 'scribe-am-ins-kv scribe-am-ins-xrow');
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.setAttribute('aria-expanded', String(xmpOpen));
      row.classList.toggle('open', xmpOpen);
      const v = el('div', 'scribe-am-ins-v');
      const tw = el('span', 'scribe-am-ins-tw');
      tw.innerHTML = CHEVRON_SVG;
      v.append(tw, document.createTextNode(`${fmtInt(n)} field${n === 1 ? '' : 's'} · ${fmtBytes(meta.xmp.catalogBytes)}`));
      row.append(el('div', 'scribe-am-ins-k', 'XMP metadata'), v);
      const block = el('div', 'scribe-am-ins-xmp');
      block.hidden = !xmpOpen;
      const fill = () => {
        const line = el('div', 'scribe-am-ins-xmlline');
        const tk = xmp.tk ? (/^(Adobe XMP Core \d+(?:\.\d+)?)/.exec(xmp.tk)?.[1] || xmp.tk.split(',')[0].trim()) : null;
        line.append(el('span', '', `${fmtBytes(meta.xmp.catalogBytes)} · ${xmp.blocks} block${xmp.blocks === 1 ? '' : 's'}${tk ? ` · ${tk}` : ''}`));
        const link = el('a', 'scribe-am-ins-more-link', xmlOpen ? 'Hide XML' : 'Show XML');
        link.href = '#';
        let xmlElem = xmlOpen ? xmpXml(xmp.root) : null;
        link.addEventListener('click', (e) => {
          e.preventDefault();
          xmlOpen = !xmlOpen;
          link.textContent = xmlOpen ? 'Hide XML' : 'Show XML';
          if (!xmlOpen) { xmlElem?.remove(); return; }
          if (!xmlElem) xmlElem = xmpXml(xmp.root);
          line.after(xmlElem);
        });
        line.append(link);
        block.append(xmpRows(xmp.props), line);
        if (xmlElem) line.after(xmlElem);
      };
      if (xmpOpen) fill();
      const toggle = () => {
        xmpOpen = !xmpOpen;
        block.hidden = !xmpOpen;
        row.classList.toggle('open', xmpOpen);
        row.setAttribute('aria-expanded', String(xmpOpen));
        if (xmpOpen && !block.firstChild) fill();
      };
      row.addEventListener('click', toggle);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      const anchor = [...grid.children].find((r) => /^(Document ID|Prior saves)$/.test(r.firstChild?.textContent || '')) || null;
      grid.insertBefore(row, anchor);
      grid.insertBefore(block, anchor);
    }
    frag.append(catHeader('Contents'), grid);
    return frag;
  };

  /** The scope row, Size group, Images and Fonts, for the current scope. */
  const inventoryGroups = () => {
    const doc = viewer.doc;
    const frag = document.createDocumentFragment();
    if (!doc?.images?.pdfData) {
      frag.append(catHeader('Fonts'), el('div', 'scribe-am-empty scribe-am-ins-empty', 'Images have no fonts.'));
      return frag;
    }
    const opts = el('div', 'scribe-am-opts scribe-am-ins-scope');
    // A page number in the first label varies in width, so it would move the second option as the current page changes.
    [['page', 'This page'], ['doc', 'Whole document']].forEach(([value, label]) => {
      const lab = el('label', 'scribe-am-check');
      const input = document.createElement('input');
      input.type = 'radio'; input.name = radioName; input.value = value; input.checked = scope === value;
      input.addEventListener('change', () => { scope = value; paintInventory(); });
      lab.append(input, document.createTextNode(label));
      opts.append(lab);
    });
    frag.append(opts);
    if (!inv) {
      frag.append(catHeader('Size'), el('div', 'scribe-am-empty scribe-am-ins-empty', 'Measuring…'));
      return frag;
    }
    const pageCount = inv.pageCount;
    const perPage = inv.perPage[curPage] || { images: [], fonts: [], contentBytes: 0 };
    const pageImages = perPage.images.map((i) => inv.images[i]);
    const pageFonts = perPage.fonts.map((i) => inv.fonts[i]);
    const docScope = scope === 'doc';
    /** @param {Array<{label: string, bytes: number, count: ?number, pct: string, bar: number, sum?: boolean, part?: boolean}>} rows - `bar` is the fill in percent. */
    const sizeRows = (rows) => {
      const wrap = el('div', 'scribe-am-ins-size');
      for (const row of rows) {
        const line = el('div', `scribe-am-ins-cat${row.sum ? ' sum' : ''}`);
        const l = el('span', 'scribe-am-ins-cat-l', row.label);
        if (row.count != null) l.append(el('span', 'scribe-am-ins-cat-n', ` · ${row.count}`));
        line.append(l, el('span', 'scribe-am-ins-cat-b', fmtBytes(row.bytes)), el('span', 'scribe-am-ins-cat-p', row.pct));
        const bar = el('div', `scribe-am-bar scribe-am-ins-bar${row.part ? ' part' : ''}`);
        const fill = document.createElement('i');
        fill.style.width = `${row.bytes > 0 ? Math.max(1, row.bar).toFixed(1) : 0}%`;
        bar.append(fill);
        wrap.append(line, bar);
      }
      return wrap;
    };
    frag.append(catHeader(`Size · ${fmtBytes(inv.fileBytes)}`));
    if (docScope) {
      const k = inv.bytesByKind; const c = inv.countByKind;
      const row = (label, bytes, count) => ({
        label, bytes, count, pct: `${inv.fileBytes ? Math.round((bytes / inv.fileBytes) * 100) : 0}%`, bar: inv.fileBytes ? (bytes / inv.fileBytes) * 100 : 0,
      });
      frag.append(sizeRows([
        row('Images', k.images, c.images), row('Embedded fonts', k.fonts, c.fonts), row('Vector drawings', k.drawings, c.drawings),
        row('Page content', k.content, c.content), row('Structure & other', k.other, null),
      ]));
    } else {
      const imageBytes = pageImages.reduce((a, im) => a + im.bytes, 0);
      const fontBytes = pageFonts.reduce((a, f) => a + f.bytes, 0);
      const pageBytes = imageBytes + fontBytes + perPage.contentBytes;
      const fileShare = inv.fileBytes ? (pageBytes / inv.fileBytes) * 100 : 0;
      const part = (label, bytes, count) => {
        const s = pageBytes ? (bytes / pageBytes) * 100 : 0;
        return {
          label, bytes, count, pct: bytes > 0 && s < 0.5 ? '<1%' : `${Math.round(s)}%`, bar: s, part: true,
        };
      };
      frag.append(sizeRows([
        // A page is a sliver of a large file, so its share of the file shows one decimal below 10%.
        {
          label: 'This page', bytes: pageBytes, count: null, pct: fileShare < 10 ? `${fileShare.toFixed(1)}%` : `${Math.round(fileShare)}%`, bar: fileShare, sum: true,
        },
        part('Images on this page', imageBytes, pageImages.length),
        part('Embedded fonts here', fontBytes, pageFonts.filter((f) => f.embedded).length),
        part('Page content', perPage.contentBytes, null),
      ]), el('div', 'scribe-am-ins-note', "The page's bar is its share of the whole file; the parts are shares of this page. A font counts in full on every page that uses it."));
    }
    const images = docScope ? inv.images : pageImages;
    const imagesHdr = catHeader(`Images${images.length ? ` · ${fmtInt(images.length)}` : ''}`);
    frag.append(imagesHdr);
    if (!images.length) frag.append(el('div', 'scribe-am-empty scribe-am-ins-empty', docScope ? 'No images in this document.' : 'No images on this page.'));
    else {
      const table = el('table', 'scribe-am-ins-tbl');
      const widths = docScope ? [30, 34, 19, 17] : [32, 44, 24];
      const cols = el('colgroup');
      for (const w of widths) { const col = el('col'); col.style.width = `${w}%`; cols.append(col); }
      const head = el('thead'); const hr = el('tr');
      hr.append(el('th', '', 'Pixels'), el('th', '', 'Format'), el('th', 'num', 'Size'));
      if (docScope) hr.append(el('th', 'num', 'Page'));
      head.append(hr);
      const tbody = el('tbody');
      const shown = images.slice(0, shownImages);
      for (const im of shown) {
        const tr = el('tr');
        tr.append(el('td', '', `${im.width} × ${im.height}`), el('td', '', imageFormat(im)), el('td', 'num', fmtBytes(im.bytes)));
        if (docScope) tr.append(el('td', 'num', pagesLabel(im.pages, pageCount)));
        tbody.append(tr);
      }
      table.append(cols, head, tbody);
      frag.append(table, showMoreLine(images.length, shownImages, ROW_STEP, (n) => { shownImages = n; }, paintInventory));
    }
    const fonts = docScope ? inv.fonts : pageFonts;
    const fontsHdr = catHeader(`Fonts${fonts.length ? ` · ${fmtInt(fonts.length)}` : ''}`);
    const fontsHead = el('div', 'scribe-am-ins-cathd');
    fontsHead.append(fontsHdr);
    const tool = host.app?._inspectTool;
    if (tool?.setArmed && fonts.length) {
      pickBtn = el('button', 'scribe-am-ins-pick');
      pickBtn.type = 'button';
      pickBtn.title = 'Identify a font by clicking a word on the page';
      pickBtn.innerHTML = `<span class="scribe-am-ins-pick-ic">${PICK_SVG}</span><span>Identify font</span>`;
      const on = !!tool.isArmed?.();
      pickBtn.classList.toggle('on', on);
      pickBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      pickBtn.addEventListener('click', () => tool.setArmed(!tool.isArmed()));
      fontsHead.append(pickBtn);
    } else pickBtn = null;
    frag.append(fontsHead);
    if (!fonts.length) frag.append(el('div', 'scribe-am-empty scribe-am-ins-empty', docScope ? 'No fonts in this document.' : 'No fonts on this page.'));
    else {
      const table = el('table', `scribe-am-ins-tbl scribe-am-ins-fonts ${docScope ? 'doc' : 'page'}`);
      const head = el('thead'); const hr = el('tr');
      hr.append(el('th', '', 'Name'), el('th', 'scribe-am-ins-h-fact', 'Type'), el('th', 'scribe-am-ins-h-fact', 'Emb.'), el('th', 'num', 'Size'));
      if (docScope) hr.append(el('th', 'num scribe-am-ins-h-fact', 'Pages'));
      head.append(hr);
      const tbody = el('tbody');
      const shown = fonts.slice(0, shownFonts);
      shown.forEach((f) => {
        const key = fontKey(f);
        const tr = el('tr', 'x');
        tr.dataset.font = key;
        if (openFonts.has(key)) tr.classList.add('open');
        if (pinnedFont === f) tr.classList.add('sel');
        const nameCell = el('td', 'scribe-am-ins-name');
        const tw = el('span', 'scribe-am-ins-tw'); tw.innerHTML = CHEVRON_SVG;
        nameCell.append(tw, document.createTextNode(f.baseName));
        nameCell.title = f.baseName;
        // Type, embedding and pages share one cell, which the stylesheet spreads into columns in a wide panel and turns into the line under the name in a narrow one.
        const meta = el('td', 'scribe-am-ins-meta');
        const type = el('span', 'scribe-am-ins-type');
        type.append(el('span', 'scribe-am-ins-clip', fontTypeLabel(f, false)));
        const emb = el('span', `scribe-am-ins-emb ${f.embedded ? 'yes' : 'no'}`);
        emb.append(el('span', 'scribe-am-ins-wide', f.embedded ? (f.subset ? 'Subset' : 'Yes') : 'No'), el('span', 'scribe-am-ins-narrow', f.embedded ? (f.subset ? 'Embedded subset' : 'Embedded') : 'Not embedded'));
        meta.append(type, emb);
        if (docScope) {
          const label = pagesLabel(f.pages, pageCount);
          const pages = el('span', 'num scribe-am-ins-pages');
          pages.append(el('span', 'scribe-am-ins-wide', label), el('span', 'scribe-am-ins-narrow', label === 'all' ? 'all pages' : /pages$/.test(label) ? label : `${f.pages.length === 1 ? 'page' : 'pages'} ${label}`));
          meta.append(pages);
        }
        tr.append(nameCell, el('td', 'num scribe-am-ins-bytes', f.embedded ? fmtBytes(f.bytes) : '—'), meta);
        const det = el('tr', 'scribe-am-ins-det');
        det.hidden = !openFonts.has(key);
        const cell = el('td'); cell.colSpan = docScope ? 5 : 4;
        det.append(cell);
        // The detail fetches the font's program for its sample, so it is built the first time the row opens.
        const buildDetail = () => {
          /** @type {Array<[string, ?string]>} */
          const rows = [
            ['PostScript name', f.baseName],
            ['Type', fontTypeLabel(f)],
            ['Embedded', f.embedded ? `Yes · ${fmtBytes(f.bytes)}` : 'No · shown with a substitute'],
            ['Encoding', f.encoding],
            ['ToUnicode CMap', f.toUnicode ? 'Yes' : 'No'],
          ];
          if (f.flags != null) {
            const flags = [
              f.flags & 1 && 'Fixed pitch', f.flags & 2 && 'Serif', f.flags & 4 && 'Symbolic',
              f.flags & 64 && `Italic${f.italicAngle ? ` (${f.italicAngle}°)` : ''}`, f.flags & 262144 && 'Bold',
            ].filter(Boolean).join(', ');
            rows.push(['Style flags', flags || 'None']);
          }
          rows.push(['Used on pages', pagesLabel(f.pages, pageCount)]);
          const grid = kvRows(rows);
          // The glyph count comes from the program the sample line is drawn with, so no font is read for a row nobody opened.
          // A rebuilt program holds only the glyphs the document's encoding reaches, which is what its label says.
          const sample = sampleFor(f, (program, faceName) => {
            const n = program?.font?.numGlyphs;
            if (typeof n !== 'number' || !grid.isConnected) return;
            const row = el('div', 'scribe-am-ins-kv');
            row.append(el('div', 'scribe-am-ins-k', program.kind === 'rebuilt' ? 'Glyphs in use' : 'Glyphs'));
            const v = el('div', 'scribe-am-ins-v');
            const link = el('a', 'scribe-am-ins-gllink', `${fmtInt(n)} `);
            link.href = '#';
            link.title = 'Show the glyphs';
            const chev = el('span', 'scribe-am-ins-tw');
            chev.innerHTML = CHEVRON_SVG;
            link.append(chev);
            link.addEventListener('click', (e) => { e.preventDefault(); openDrill(f, program, faceName); });
            v.append(link);
            row.append(v);
            grid.insertBefore(row, grid.lastElementChild);
          });
          if (sample) cell.append(sample);
          cell.append(grid);
        };
        if (openFonts.has(key)) buildDetail();
        tr.addEventListener('click', () => {
          if (openFonts.has(key)) openFonts.delete(key); else openFonts.add(key);
          tr.classList.toggle('open', openFonts.has(key));
          det.hidden = !openFonts.has(key);
          if (openFonts.has(key) && !cell.firstChild) buildDetail();
        });
        tr.addEventListener('mouseenter', () => { hoverFont = f; if (!pinnedFont) applyMask(f); });
        tr.addEventListener('mouseleave', () => { if (hoverFont === f) hoverFont = null; if (!pinnedFont) applyMask(null); });
        tbody.append(tr, det);
      });
      table.append(head, tbody);
      frag.append(table, showMoreLine(fonts.length, shownFonts, ROW_STEP, (n) => { shownFonts = n; }, paintInventory));
    }
    return frag;
  };

  let docPart = null;
  let invPart = null;
  const paintInventory = () => {
    const next = el('div', 'scribe-am-ins-part');
    next.hidden = !!drill;
    // An empty viewer still holds a document object, with no pages.
    const d = viewer.doc;
    if (d && d.pageMetrics.length > 0 && !d._textArriving && !d._loadFailed) next.append(inventoryGroups());
    if (invPart) invPart.replaceWith(next); else if (drill?.part) body.insertBefore(next, drill.part); else body.append(next);
    invPart = next;
  };
  const paintDocument = () => {
    const next = el('div', 'scribe-am-ins-part');
    next.hidden = !!drill;
    if (viewer.doc && (viewer.doc._textArriving || viewer.doc._loadFailed)) {
      next.append(el('div', 'scribe-am-note', viewer.doc._loadFailed ? 'Couldn’t load the document.' : 'Loading the document…'));
    } else if (!viewer.doc || viewer.doc.pageMetrics.length === 0) {
      next.append(el('div', 'scribe-am-note', 'No document open.'));
    } else {
      next.append(documentGroup());
    }
    if (docPart) docPart.replaceWith(next); else body.prepend(next);
    docPart = next;
  };

  /** The glyph view for the font in `drill`. */
  const paintDrill = () => {
    if (!drill) return;
    const {
      font: f, program, faceName, glyphs,
    } = drill;
    const doc = viewer.doc;
    const pf = /** @type {import('../../../js/font-parser/src/index.js').Font} */ (program.font);
    const pageCount = inv ? inv.pageCount : (doc ? doc.pageMetrics.length : 0);
    const part = el('div', 'scribe-am-ins-part scribe-am-ins-gl');
    const nameLine = el('div', 'scribe-am-ins-glfont');
    nameLine.append(el('span', 'nm', f.baseName), el('span', 'ty', fontTypeLabel(f)));
    part.append(nameLine);
    const sample = sampleFor(f, () => {});
    if (sample) part.append(sample);
    const placeholders = glyphs.filter((g) => g.placeholder);
    const editable = placeholders.some((g) => g.hash) && !!doc?.images?.pdfData;
    const remaining = () => placeholders.filter((g) => charOf(g) == null).length;
    const hdr = catHeader(`${program.kind === 'rebuilt' ? 'Glyphs in use' : 'Glyphs'} · ${fmtInt(glyphs.length)}`);
    const warn = el('span', 'scribe-am-ins-glwarn');
    if (placeholders.length) hdr.append(warn);
    const paintWarn = () => {
      const n = remaining();
      warn.textContent = n ? ` · ${fmtInt(n)} without a character` : ' · every glyph has a character';
      warn.className = n ? 'scribe-am-ins-glwarn' : 'scribe-am-ins-glok';
    };
    paintWarn();
    const cathd = el('div', 'scribe-am-ins-cathd');
    cathd.append(hdr);
    if (editable) {
      const editBtn = el('button', 'scribe-am-ins-pick');
      editBtn.type = 'button';
      editBtn.title = 'Type the character each glyph stands for';
      editBtn.innerHTML = `<span class="scribe-am-ins-pick-ic">${PEN_SVG}</span><span>Edit Characters</span>`;
      editBtn.classList.toggle('on', editMode);
      editBtn.setAttribute('aria-pressed', editMode ? 'true' : 'false');
      editBtn.addEventListener('click', () => setEditMode(!editMode));
      cathd.append(editBtn);
    }
    part.append(cathd);
    const qbox = el('div', 'scribe-am-ins-glq');
    qbox.hidden = !(editMode && queue);
    part.append(qbox);
    // The cells scale to the program's ascender-to-descender band, not to each glyph, so the glyphs keep their relative sizes.
    const upm = pf.unitsPerEm || 1000;
    const asc = pf.ascender > 0 ? pf.ascender : Math.round(upm * 0.8);
    const desc = pf.descender < 0 ? pf.descender : Math.round(-upm * 0.2);
    const pad = (asc - desc) * 0.04;
    const r1 = (v) => Math.round(v * 10) / 10;
    const glyphClass = (g) => {
      const t = charOf(g);
      if (t == null && g.cp == null) return 'other';
      if (t == null && g.placeholder) return 'pua';
      const ch = t ?? String.fromCodePoint(/** @type {number} */ (g.cp));
      if (/^\s/.test(ch)) return 'other';
      if (/\p{Lu}/u.test(ch)) return 'upper';
      if (/\p{Ll}/u.test(ch)) return 'lower';
      if (/\p{L}/u.test(ch)) return 'letter';
      if (/\p{Nd}/u.test(ch)) return 'digit';
      return 'punct';
    };
    const summary = () => {
      const byClass = {};
      for (const g of glyphs) byClass[glyphClass(g)] = (byClass[glyphClass(g)] || 0) + 1;
      return [
        [byClass.upper, 'uppercase'], [byClass.lower, 'lowercase'], [byClass.letter, 'other letters'], [byClass.digit, 'figures'],
        [byClass.punct, 'punctuation'], [byClass.pua, 'without a character'], [byClass.other, 'other'],
      ].filter(([n]) => n).map(([n, label]) => `${fmtInt(n)} ${label}`).join(' · ');
    };
    const usesText = (g) => {
      if (!g.keys.length && !g.codes.length) return 'reached by code, not by a character';
      if (g.text != null && /^\s+$/.test(g.text)) return 'word spacing, not counted';
      if (drill?.counting) return 'counting uses';
      if (!g.uses) return 'not used in the text';
      const pages = [...g.pages].sort((a, b) => a - b);
      const where = pagesLabel(pages, pageCount);
      const on = where === 'all' ? 'on every page' : /pages$/.test(where) ? `on ${where}` : `on page${pages.length > 1 ? 's' : ''} ${where}`;
      return `${fmtInt(g.uses)} use${g.uses === 1 ? '' : 's'} ${on}`;
    };
    const glyphTitle = (g) => {
      const t = charOf(g);
      if (t != null) return /^\s+$/.test(t) ? 'space' : t;
      if (g.placeholder) return hexCp(/** @type {number} */ (g.cp));
      if (g.text != null) return /^\s+$/.test(g.text) ? 'space' : g.text;
      return g.name || `glyph ${g.i}`;
    };
    const capText = (g) => {
      const t = charOf(g);
      if (t != null) return /^\s+$/.test(t) ? 'sp' : t;
      if (g.placeholder) return hexCp(/** @type {number} */ (g.cp)).slice(2);
      return g.text == null ? '—' : /^\s+$/.test(g.text) ? 'sp' : g.text;
    };
    const fontNameOf = (objNum) => inv?.fonts.find((x) => x.fontObjNums.includes(objNum))?.baseName ?? `font ${objNum}`;
    /** The document's other fonts that draw the same outline, by name. */
    const twinFonts = (g) => {
      if (!hashes || !g.hash) return [];
      const names = new Set();
      for (const [objNum] of hashes.byHash.get(g.hash) || []) if (!f.fontObjNums.includes(objNum)) names.add(fontNameOf(objNum));
      return [...names];
    };
    const foot = el('div', 'scribe-am-ins-glfoot');
    /** @type {?DrillGlyph} */
    let hovered = null;
    /** @type {Map<DrillGlyph, HTMLElement>} */
    const cells = new Map();
    /** The glyph after `g` in the grid that still has no character, wrapping round, or null. */
    const nextUnset = (g) => {
      const list = glyphs.filter((x) => x.placeholder && x.hash && charOf(x) == null && x !== g);
      if (!list.length) return null;
      const i = glyphs.indexOf(g);
      return list.find((x) => glyphs.indexOf(x) > i) || list[0];
    };
    const setFoot = (g) => {
      foot.textContent = '';
      if (!g) {
        const sum = el('div', 'dim', summary());
        sum.title = sum.textContent;
        foot.append(sum);
        return;
      }
      const t = charOf(g);
      const ch = el('span', 'ch', t != null ? (/^\s+$/.test(t) ? 'space' : t) : glyphTitle(g));
      if (t == null && g.placeholder) ch.classList.add('ph');
      else if (t == null && g.text != null && faceName && !/^\s+$/.test(g.text)) ch.style.fontFamily = `'${faceName}'`;
      const bits = [];
      if (t != null) bits.push('recorded');
      else if (g.placeholder) bits.push('no character');
      else if (g.cp != null) bits.push(hexCp(g.cp));
      if (g.name && g.name !== ch.textContent) bits.push(`/${g.name}`);
      const uses = [usesText(g)];
      if (g === selGlyph && t != null) {
        const twins = twinFonts(g);
        if (twins.length) uses.push(`also the same glyph in ${twins.join(', ')}`);
      }
      const idRow = el('div', 'row');
      const idText = el('span', 'tx', bits.join(' · '));
      idText.title = idText.textContent;
      idRow.append(ch, idText);
      const useRow = el('div', 'row');
      const useText = el('span', 'tx', uses.join(' · '));
      useText.title = useText.textContent;
      useRow.append(useText);
      foot.append(idRow, useRow);
      if (g === selGlyph && g.first) {
        const first = g.first;
        const link = el('a', 'scribe-am-ins-more-link', 'Go to first use');
        link.href = '#';
        link.addEventListener('click', async (e) => {
          e.preventDefault();
          await viewer.displayPage(first.n, false, false);
          const kw = viewer.getUiWords().find((w) => w.word.line.page.n === first.n && w.word.id === first.wordId);
          if (kw) viewer.scrollToWord(kw);
          maskNow();
        });
        // An item of its own, so the text's ellipsis never cuts the link.
        const go = el('span', 'go', '\u00a0·\u00a0');
        go.append(link);
        useRow.append(go);
      }
    };
    const paintSel = () => { for (const [g, c] of cells) c.classList.toggle('sel', g === selGlyph); };
    const select = (g) => {
      selGlyph = selGlyph === g ? null : g;
      paintSel();
      setFoot(selGlyph || hovered);
      maskNow();
    };
    /** The field that stands in for a placeholder cell's caption in Edit Characters. */
    const fieldFor = (g) => {
      const input = document.createElement('input');
      input.className = 'scribe-am-ins-glfield';
      input.maxLength = 3;
      input.setAttribute('aria-label', `Character for glyph ${g.name || g.i}`);
      let timer = 0;
      const commitField = () => {
        if (timer) { clearTimeout(timer); timer = 0; }
        // Whitespace is refused, since a glyph mapped to a space would split words and re-key every record keyed by word id.
        const value = input.value.replace(/\s+/g, '');
        if (value !== input.value) input.value = value;
        const hash = /** @type {string} */ (g.hash);
        if (value !== (charOf(g) ?? '')) commit([[hash, value || null]], 'Edit characters');
      };
      input.addEventListener('focus', () => { selGlyph = g; paintSel(); setFoot(g); maskNow(); });
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('input', () => { if (timer) clearTimeout(timer); timer = setTimeout(commitField, 250); });
      input.addEventListener('blur', () => { if (timer) commitField(); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) {
          e.preventDefault();
          commitField();
          const next = nextUnset(g);
          const ni = next ? cells.get(next)?.querySelector('input') : null;
          if (ni) ni.focus(); else input.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          commitField();
          setEditMode(false);
        }
      });
      return input;
    };
    /** Draw a cell's caption, or its field in Edit Characters, from the glyph's current character. */
    const paintCap = (g, c) => {
      const t = charOf(g);
      c.classList.toggle('ph', g.placeholder && t == null);
      c.classList.toggle('conf', g.placeholder && t != null);
      let cap = c.querySelector('.scribe-am-ins-glcap, .scribe-am-ins-glfield');
      if (editMode && g.placeholder && g.hash) {
        if (!cap || cap.tagName !== 'INPUT') { cap?.remove(); cap = fieldFor(g); c.append(cap); }
        const input = /** @type {HTMLInputElement} */ (cap);
        if (document.activeElement !== input) input.value = t ?? '';
        input.placeholder = hexCp(/** @type {number} */ (g.cp)).slice(2);
      } else {
        if (!cap || cap.tagName === 'INPUT') { cap?.remove(); cap = el('span', 'scribe-am-ins-glcap'); c.append(cap); }
        cap.textContent = capText(g);
        cap.className = `scribe-am-ins-glcap${g.placeholder && t == null ? ' ph' : ''}`;
      }
      c.title = `${glyphTitle(g)}${g.cp != null && !g.placeholder ? ` · ${hexCp(g.cp)}` : ''}`;
    };
    const grid = el('div', 'scribe-am-ins-glgrid');
    glyphs.slice(0, shownGlyphs).forEach((g) => {
      const c = el('div', 'scribe-am-ins-glcell');
      c.setAttribute('role', 'button');
      c.tabIndex = 0;
      let d = '';
      let bb = null;
      try {
        const { path } = g.glyph;
        if (path.commands.some((k) => k.type === 'L' || k.type === 'C' || k.type === 'Q')) { d = path.toPathData(1); bb = path.getBoundingBox(); }
      } catch { /* An unreadable glyph is an empty cell. */ }
      if (!drill?.counting && !g.uses && !(g.text != null && /^\s+$/.test(g.text))) c.classList.add('unused');
      const yMax = bb ? Math.max(asc, bb.y2 + pad) : asc;
      const yMin = bb ? Math.min(desc, bb.y1 - pad) : desc;
      let w = yMax - yMin;
      let x0 = ((g.glyph.advanceWidth || 0) - w) / 2;
      if (bb) { x0 = Math.min(x0, bb.x1 - pad); w = Math.max(w, bb.x2 + pad - x0); }
      const svg = document.createElementNS(SVGNS, 'svg');
      svg.setAttribute('viewBox', `${r1(x0)} ${r1(-yMax)} ${r1(w)} ${r1(yMax - yMin)}`);
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      if (d) {
        const p = document.createElementNS(SVGNS, 'path');
        p.setAttribute('d', d);
        p.setAttribute('transform', 'scale(1,-1)');
        svg.append(p);
      }
      c.append(svg);
      cells.set(g, c);
      paintCap(g, c);
      c.addEventListener('mouseenter', () => { hovered = g; if (!selGlyph) setFoot(g); });
      c.addEventListener('click', () => select(g));
      c.addEventListener('keydown', (e) => {
        if (e.target !== c) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          select(g);
        }
      });
      grid.append(c);
    });
    // Leaving the grid, not a cell, restores the summary, so the footer does not flicker as the pointer crosses the gaps between cells.
    grid.addEventListener('mouseleave', () => { hovered = null; if (!selGlyph) setFoot(null); });
    paintSel();
    part.append(grid, showMoreLine(glyphs.length, shownGlyphs, GLYPH_STEP, (n) => { shownGlyphs = n; }, paintDrill), foot);
    setFoot(selGlyph);
    part.append(catHeader('Details'), kvRows([
      ['Embedded', f.embedded ? `Yes · ${fmtBytes(f.bytes)}` : 'No · shown with a substitute'],
      ['Encoding', f.encoding],
      ['ToUnicode CMap', f.toUnicode ? 'Yes' : 'No'],
      ['Used on pages', pagesLabel(f.pages, pageCount)],
    ]));
    if (drill.part) drill.part.replaceWith(part); else body.append(part);
    drill.part = part;
    drill.paintSel = paintSel;
    drill.setFoot = setFoot;
    /**
     * Paint the queue block for the current item and ring its word on the page.
     * Typing in progress survives a repaint of the same item.
     */
    const paintQueue = () => {
      qbox.hidden = !(editMode && queue);
      if (qbox.hidden) return;
      const prev = qbox.querySelector('input');
      const keep = prev ? {
        value: prev.value, focused: document.activeElement === prev, at: prev.selectionStart, item: qbox.dataset.item,
      } : null;
      qbox.textContent = '';
      // A word or glyph recorded elsewhere leaves items with nothing to teach.
      const teaches = (it) => {
        if (it.kind === 'glyph') return charOf(it.g) == null ? 1 : 0;
        const fresh = it.codes.map((c) => {
          const g = c >= 0 ? drill.byCode.get(c) : null;
          return g?.placeholder && g.hash && charOf(g) == null ? g.hash : null;
        });
        return new Set(fresh.filter(Boolean)).size;
      };
      while (queue[queueAt] && !teaches(queue[queueAt])) queueAt += 1;
      if (!queue[queueAt] && queueSkipped.length) { queue.push(...queueSkipped.splice(0)); while (queue[queueAt] && !teaches(queue[queueAt])) queueAt += 1; }
      if (!queue[queueAt] && remaining()) {
        // An undo or a cleared cell can leave glyphs without a character after a pass, so the queue is built again over them.
        buildQueue();
      }
      const it = queue[queueAt] || null;
      const key = it ? `${it.n}:${it.wordId}:${it.kind === 'glyph' ? it.g.i : ''}` : '';
      qbox.dataset.item = key;
      const wordsTotal = queue.filter((q) => q.kind === 'word').length;
      const recorded = placeholders.length - remaining();
      const head = el('div', 'scribe-am-ins-glqh');
      if (!it) head.append(el('span', 'tt', remaining() ? `${fmtInt(remaining())} unused glyph${remaining() === 1 ? ' has' : 's have'} no character` : 'Every glyph has a character'), el('span', 'n', `${fmtInt(recorded)} recorded`));
      else if (it.kind === 'word') head.append(el('span', 'tt', 'Type the words the page needs'), el('span', 'n', `${fmtInt(Math.min(queueAt, wordsTotal) + 1)} of ${fmtInt(wordsTotal)}`));
      else head.append(el('span', 'tt', 'Type the blue glyph only'), el('span', 'n', `${fmtInt(queueAt - wordsTotal + 1)} of ${fmtInt(queue.length - wordsTotal)}`));
      qbox.append(head);
      if (it) {
        const gs = it.codes.map((c, i) => ({ code: c, g: c >= 0 ? drill.byCode.get(c) || null : null, ch: c >= 0 ? String.fromCodePoint(0xE000 + c) : it.charTexts[i] }));
        const tgt = it.kind === 'glyph' ? gs.findIndex((x) => x.g === it.g) : -1;
        const known = gs.map((x) => (x.g ? (x.g.placeholder ? charOf(x.g) : (x.g.text ?? null)) : x.ch));
        const row = el('div', 'scribe-am-ins-glqrow');
        const cols = gs.map((x, i) => {
          const c = el('div', `scribe-am-ins-glqc${i === tgt ? ' tgt' : ''}`);
          const g = el('span', 'scribe-am-ins-glqg', x.ch);
          if (faceName) g.style.fontFamily = `'${faceName}'`;
          c.append(g, el('span', 'scribe-am-ins-glql'));
          row.append(c);
          return /** @type {HTMLElement} */ (c.lastChild);
        });
        const input = document.createElement('input');
        input.className = 'scribe-am-ins-glqin';
        input.setAttribute('aria-label', it.kind === 'glyph' ? 'The character for the highlighted glyph' : 'The word as it should read');
        if (it.kind === 'glyph') { input.maxLength = 3; input.placeholder = '·'; } else input.placeholder = known.map((k) => k ?? '·').join('');
        const msg = el('div', 'scribe-am-ins-glqmsg');
        const newCount = teaches(it);
        const baseMsg = it.kind === 'glyph' ? 'This glyph has no character · type it, Enter records it' : `${fmtInt(newCount)} new glyph${newCount === 1 ? '' : 's'} in this word · Enter records ${newCount === 1 ? 'it' : 'them'}`;
        msg.textContent = baseMsg;
        /** @type {?{i: number, text: string, replace: ?DrillGlyph}} The first typed letter that disagrees with what its glyph stands for. */
        let bad = null;
        const paintTyped = () => {
          const chars = [...input.value];
          bad = null;
          if (it.kind === 'glyph') {
            cols[tgt].className = `scribe-am-ins-glql${chars.length ? ' typed' : ''}`;
            cols[tgt].textContent = chars.join('');
          } else {
            /** @type {Map<string, number>} The position that first typed each outline, so one glyph typed two ways is caught. */
            const seen = new Map();
            gs.forEach((x, i) => {
              const ch = chars[i];
              const col = cols[i];
              col.className = 'scribe-am-ins-glql';
              if (ch == null) { col.textContent = known[i] ?? ''; return; }
              col.textContent = ch;
              col.classList.add('typed');
              if (known[i] != null && known[i] !== ch) {
                col.classList.add('bad');
                if (!bad) bad = { i, text: `The ${nth(i + 1)} glyph is recorded as "${known[i]}", you typed "${ch}"${x.g?.placeholder ? ' · ' : ''}`, replace: x.g?.placeholder ? x.g : null };
              } else if (x.g?.placeholder && x.g.hash) {
                const first = seen.get(x.g.hash);
                if (first != null && chars[first] !== ch) {
                  col.classList.add('bad');
                  if (!bad) bad = { i, text: `The ${nth(i + 1)} glyph is the ${nth(first + 1)} again, typed as "${chars[first]}" and "${ch}"`, replace: null };
                } else if (first == null) seen.set(x.g.hash, i);
              }
            });
          }
          input.classList.toggle('err', !!bad);
          msg.className = `scribe-am-ins-glqmsg${bad ? ' err' : ''}`;
          msg.textContent = bad ? bad.text : baseMsg;
          if (bad?.replace) {
            const a = el('a', 'scribe-am-ins-more-link', `Replace it with "${chars[bad.i]}"`);
            a.href = '#';
            const hash = /** @type {string} */ (bad.replace.hash);
            const ch = chars[bad.i];
            a.addEventListener('click', (e) => { e.preventDefault(); commit([[hash, ch]], 'Edit characters'); });
            msg.append(a);
          }
        };
        input.addEventListener('input', paintTyped);
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditMode(false); return; }
          if (e.key !== 'Enter') return;
          e.preventDefault();
          e.stopPropagation();
          const chars = [...input.value];
          const fail = (text) => { input.classList.add('err'); msg.className = 'scribe-am-ins-glqmsg err'; msg.textContent = text; };
          if (it.kind === 'glyph') {
            const text = input.value.replace(/\s+/g, '');
            if (!text) { fail('Type the character for the highlighted glyph'); return; }
            queueAt += 1;
            const hash = /** @type {string} */ (it.g.hash);
            commit([[hash, text]], 'Type a glyph');
            return;
          }
          if (chars.length !== gs.length) { fail(`${fmtInt(gs.length)} glyphs, ${fmtInt(chars.length)} characters typed`); return; }
          if (chars.some((ch) => /\s/.test(ch))) { fail('A glyph cannot stand for a space'); return; }
          if (bad) return;
          /** @type {Array<[string, ?string]>} */
          const entries = [];
          const done = new Set();
          gs.forEach((x, i) => { if (x.g?.placeholder && x.g.hash && known[i] == null && !done.has(x.g.hash)) { done.add(x.g.hash); entries.push([x.g.hash, chars[i]]); } });
          queueAt += 1;
          if (entries.length) commit(entries, 'Type a word'); else paintQueue();
        });
        const links = el('div', 'scribe-am-ins-glqlinks');
        const skip = el('a', 'scribe-am-ins-more-link', 'Skip');
        skip.href = '#';
        skip.addEventListener('click', (e) => { e.preventDefault(); queueSkipped.push(queue.splice(queueAt, 1)[0]); paintQueue(); });
        links.append(skip, document.createTextNode(it.kind === 'glyph' ? ` · in "${known.map((k) => k ?? '·').join('')}" on the page` : ' · the page shows the word'));
        qbox.append(row, input, msg, links);
        if (keep && keep.item === key) { input.value = keep.value; paintTyped(); }
        if (keep?.focused) { input.focus(); if (keep.item === key && keep.at != null) input.setSelectionRange(keep.at, keep.at); }
      }
      qbox.append(el('div', 'scribe-am-ins-glqprog', `${fmtInt(remaining())} glyph${remaining() === 1 ? '' : 's'} still without a character`));
      const bar = el('div', 'scribe-am-ins-glqbar');
      const fill = document.createElement('i');
      fill.style.width = `${placeholders.length ? Math.round((recorded / placeholders.length) * 100) : 100}%`;
      bar.append(fill);
      qbox.append(bar);
      closeRing?.();
      if (!it) { queueShown = null; return; }
      const ring = () => {
        const layer = floatingLayer(it.n, it.orientation);
        if (!layer) return;
        const z = 'var(--scribe-zoom, 1)';
        const box = el('div', 'scribe-inspect-wordring');
        Object.assign(box.style, {
          position: 'absolute',
          left: `${it.bbox.left}px`,
          top: `${it.bbox.top}px`,
          width: `${it.bbox.right - it.bbox.left}px`,
          height: `${it.bbox.bottom - it.bbox.top}px`,
          boxShadow: `0 0 0 calc(2px / ${z}) var(--scribe-accent)`,
          borderRadius: `calc(2px / ${z})`,
          pointerEvents: 'none',
        });
        layer.appendChild(box);
        closeRing = () => { layer.remove(); closeRing = null; };
      };
      if (queueShown === key) { ring(); return; }
      queueShown = key;
      (async () => {
        await viewer.displayPage(it.n, false, false);
        const kw = viewer.getUiWords().find((x) => x.word.line.page.n === it.n && x.word.id === it.wordId);
        if (kw) viewer.scrollToWord(kw);
        if (queueShown === key && editMode) { closeRing?.(); ring(); }
        maskNow();
      })();
    };
    paintQueue();
    drill.refreshCaps = () => {
      paintWarn();
      for (const [g, c] of cells) paintCap(g, c);
      paintQueue();
    };
  };
  /** A count as an ordinal, as in 1st, 2nd, 3rd and 4th. */
  const nth = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;

  /** Refresh what shows the words a mapping change rewrote. */
  const refreshPages = (pages) => {
    for (const n of pages) {
      if (viewer.textGroupsRenderIndices.includes(n)) viewer.renderWords(n);
      viewer.textSel?.invalidatePage(n);
    }
    maskNow();
    drill?.refreshCaps();
    drill?.setFoot(selGlyph);
    viewer.onEditCallback?.();
  };
  /**
   * Record characters against outlines through the document, one undoable step, and refresh what shows them.
   * @param {Array<[string, ?string]>} entries
   * @param {string} label
   */
  const commit = async (entries, label) => {
    const doc = viewer.doc;
    if (!doc || !entries.length) return;
    let pages;
    try {
      pages = await doc.setType3GlyphMappings(entries, { label });
    } catch (err) {
      console.warn(err);
      return;
    }
    if (viewer.doc === doc) refreshPages(pages);
  };
  /**
   * Build Edit Characters' queue over the glyphs that have no character yet.
   * It asks for the words of a greedy set cover first, then for each glyph no chosen word teaches, shown in the shortest word that draws it.
   */
  const buildQueue = () => {
    queueAt = 0;
    queueSkipped = [];
    const doc = viewer.doc;
    const { font: f, byCode, glyphs } = drill;
    /** The outline a glyph code stands for while it still has no character, else null. */
    const outlineOf = (c) => { const g = c >= 0 ? byCode.get(c) : null; return g?.placeholder && g.hash && charOf(g) == null ? g.hash : null; };
    // Extract lightweight word metadata up front so OcrPage objects can be evicted as the loop scans font pages.
    const words = [];
    for (const p of f.pages) {
      const page = doc?.pageStore.readOnlyPage(p, 'active', true) ?? doc?.pageStore.readOnlyPage(p, 'pdf', true);
      if (!page || page.textSource !== 'pdf') continue;
      const nt = nativeTextForPage(doc, page);
      for (const line of page.lines) {
        for (const w of line.words) {
          const entry = nt[w.id];
          if (!entry?.codes || !f.fontObjNums.includes(entry.fontObjNum)) continue;
          const outlines = [...new Set(entry.codes.map(outlineOf).filter(Boolean))];
          if (outlines.length) {
            words.push({
              n: p,
              wordId: w.id,
              codes: entry.codes.slice(),
              charTexts: entry.codes.map((c, i) => (c >= 0 ? '' : (w.chars?.[i]?.text ?? ''))),
              orientation: line.orientation || 0,
              bbox: { ...w.bbox },
              outlines,
              len: entry.codes.filter((c) => c >= 0).length,
            });
          }
        }
      }
    }
    const left = new Set(words.flatMap((x) => x.outlines));
    const covered = new Set();
    queue = [];
    while (left.size) {
      let best = null;
      let bestGain = 0;
      for (const x of words) {
        const gain = x.outlines.filter((h) => left.has(h)).length;
        if (gain > bestGain || (gain === bestGain && gain && x.len < best.len)) { best = x; bestGain = gain; }
      }
      // A word that teaches a single glyph costs more typing than that glyph alone.
      if (!best || bestGain < 2) break;
      queue.push({ kind: 'word', ...best });
      for (const h of best.outlines) { left.delete(h); covered.add(h); }
    }
    for (const g of glyphs) {
      if (!g.placeholder || !g.hash || charOf(g) != null || covered.has(g.hash)) continue;
      const holder = words.filter((x) => x.outlines.includes(g.hash)).sort((a, b) => a.len - b.len)[0];
      if (holder) {
        queue.push({ kind: 'glyph', g, ...holder });
      }
    }
  };
  /** Turn Edit Characters on or off. */
  const setEditMode = (on) => {
    if (!drill || editMode === on) return;
    editMode = on;
    closeField?.();
    closeRing?.();
    queue = null;
    queueAt = 0;
    queueSkipped = [];
    queueShown = null;
    if (on) buildQueue();
    paintDrill();
    maskNow();
    if (on) {
      const input = drill.part?.querySelector('.scribe-am-ins-glqin');
      if (input) { input.focus(); if (host.app?._phoneUi) input.scrollIntoView({ block: 'nearest' }); }
    }
  };
  /**
   * Open the word field beneath a word on the page.
   * @param {any} kw - A UI word of the open font.
   * @returns {boolean} Whether the field opened.
   */
  const openWordField = (kw) => {
    closeField?.();
    const doc = viewer.doc;
    const d = drill;
    const { word } = kw;
    const n = word.line.page.n;
    const entry = doc ? nativeTextForPage(doc, word.line.page)[word.id] : null;
    if (!doc || !d || !entry?.codes) return false;
    const layer = floatingLayer(n, word.line.orientation || 0);
    if (!layer) return false;
    const z = 'var(--scribe-zoom, 1)';
    const box = el('div', 'scribe-inspect-wordfield');
    Object.assign(box.style, {
      position: 'absolute',
      left: `${word.bbox.left}px`,
      top: `calc(${word.bbox.bottom}px + 4px / ${z})`,
      width: `calc(250px / ${z})`,
      boxSizing: 'border-box',
      background: 'var(--scribe-surface, #fff)',
      border: `calc(1px / ${z}) solid var(--scribe-line, #e4e8ef)`,
      borderRadius: `calc(8px / ${z})`,
      boxShadow: 'var(--scribe-menu-shadow, 0 1px 2px rgba(20,30,60,.10), 0 5px 14px rgba(20,30,60,.12))',
      padding: `calc(8px / ${z}) calc(10px / ${z})`,
      display: 'grid',
      gap: `calc(6px / ${z})`,
      pointerEvents: 'auto',
      color: 'var(--scribe-ink, #1f2530)',
      fontFamily: '-apple-system, system-ui, "Segoe UI", sans-serif',
    });
    const run = el('span', '', glyphRun(word, entry));
    Object.assign(run.style, {
      fontSize: `calc(18px / ${z})`, lineHeight: '1.2', letterSpacing: `calc(2px / ${z})`, whiteSpace: 'pre',
    });
    if (d.faceName) run.style.fontFamily = `'${d.faceName}'`;
    const input = document.createElement('input');
    const reading = readingOfWord(word, entry);
    input.value = reading.includes('·') ? '' : reading;
    input.placeholder = reading;
    input.setAttribute('aria-label', 'The word as it should read');
    Object.assign(input.style, {
      font: `calc(14px / ${z}) ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`,
      letterSpacing: `calc(3px / ${z})`,
      height: `calc(26px / ${z})`,
      boxSizing: 'border-box',
      border: `calc(1px / ${z}) solid var(--scribe-line-strong, #d7dce4)`,
      borderRadius: `calc(5px / ${z})`,
      background: 'var(--scribe-surface, #fff)',
      color: 'inherit',
      padding: `0 calc(7px / ${z})`,
      outline: 'none',
      width: '100%',
    });
    const glyphCount = entry.codes.length;
    const msg = el('span', '', `${fmtInt(glyphCount)} glyph${glyphCount === 1 ? '' : 's'} · type the word, Enter to apply`);
    Object.assign(msg.style, { fontSize: `calc(11px / ${z})`, color: 'var(--scribe-ink-3, #98a1b0)' });
    box.append(run, input, msg);
    input.addEventListener('input', () => { input.style.borderColor = ''; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        const chars = [...input.value];
        if (chars.length !== glyphCount) {
          input.style.borderColor = 'var(--scribe-danger, #d1493d)';
          msg.textContent = `${fmtInt(glyphCount)} glyphs, ${fmtInt(chars.length)} characters typed`;
          return;
        }
        /** @type {Array<[string, ?string]>} */
        const entries = [];
        entry.codes.forEach((code, i) => {
          // A space or a dot leaves that glyph as it is.
          if (code < 0 || /\s/.test(chars[i]) || chars[i] === '·') return;
          const g = d.byCode.get(code);
          if (g?.hash) entries.push([g.hash, chars[i]]);
        });
        closeField?.();
        commit(entries, 'Type a word');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeField?.();
      }
    });
    const onPointerDown = (e) => { if (!box.contains(/** @type {Node} */ (e.target))) closeField?.(); };
    box.addEventListener('pointerdown', (e) => e.stopPropagation());
    layer.appendChild(box);
    document.addEventListener('pointerdown', onPointerDown, true);
    closeField = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      layer.remove();
      closeField = null;
    };
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    return true;
  };

  /**
   * Open the glyph view for `f`.
   * @param {import('../../../js/pdf/resourceInventory.js').InventoryFont} f
   * @param {import('../../../js/pdf/glyphResolve.js').EditFontProgram} program
   * @param {?string} faceName
   */
  const openDrill = (f, program, faceName) => {
    const pf = program.font;
    const doc = viewer.doc;
    if (!pf || !doc) return;
    const table = program.glyphs ? new Map(program.glyphs.map((g) => [g.name, g])) : null;
    /** @type {DrillGlyph[]} */
    const glyphs = [];
    for (let i = 0; i < pf.numGlyphs; i++) {
      const glyph = pf.glyphs.get(i);
      const t3 = table ? table.get(glyph.name) : null;
      let text = null;
      let keys = [];
      let cp = null;
      if (t3) {
        text = t3.text;
        if (text) { keys = [text]; cp = [...text].length === 1 ? text.codePointAt(0) : null; }
      } else {
        const cps = (glyph.unicodes || []).filter((u) => u > 0 && u <= 0x10FFFF).sort((a, b) => a - b);
        keys = cps.map((u) => String.fromCodePoint(u));
        if (cps.length) { cp = cps[0]; text = String.fromCodePoint(cp); }
      }
      glyphs.push({
        i,
        glyph,
        name: glyph.name || null,
        text,
        keys,
        cp,
        placeholder: cp != null && cp >= 0xE000 && cp <= 0xF8FF,
        hash: t3?.pathHash ?? null,
        codes: t3?.codes ?? [],
        uses: 0,
        pages: new Set(),
        first: null,
      });
    }
    glyphs.sort((a, b) => (a.cp ?? Infinity) - (b.cp ?? Infinity) || a.i - b.i);
    /** @type {Map<number, DrillGlyph[]>} */
    const byCp = new Map();
    /** @type {Array<[string, DrillGlyph]>} */
    const multi = [];
    /** @type {Map<number, DrillGlyph>} */
    const byCode = new Map();
    for (const g of glyphs) {
      for (const k of g.keys) {
        if ([...k].length === 1) { const c = k.codePointAt(0); if (!byCp.has(c)) byCp.set(c, []); byCp.get(c).push(g); } else multi.push([k, g]);
      }
      for (const c of g.codes) byCode.set(c, g);
    }
    const hit = (g, p, w) => {
      g.uses += 1;
      g.pages.add(p);
      if (!g.first) g.first = { n: p, wordId: w.id };
    };
    closeField?.();
    editMode = false;
    drill = {
      font: f,
      program,
      faceName,
      glyphs,
      byCode,
      part: null,
      scrollTop: body.scrollTop,
      counting: false,
      paintSel: () => {},
      setFoot: () => {},
      refreshCaps: () => {},
    };
    selGlyph = null;
    shownGlyphs = GLYPH_CELL_LIMIT;
    // Only the footer's list of other fonts reads these, so a document restored without its PDF goes without.
    if (!hashes && f.pages.length) doc.images.getType3GlyphHashes(f.pages[0]).then((t) => { hashes = t; if (drill?.font === f) drill.setFoot(selGlyph); }).catch(() => {});
    if (f.subtype === 'Type3' && f.pages.length) ensureType3GlyphCodes(doc, f.pages).catch(() => {});
    hoverFont = null;
    applyMask(pinnedFont);
    docPart.hidden = true;
    invPart.hidden = true;
    nav?.setSubview(f.baseName);
    const opened = /** @type {NonNullable<typeof drill>} */ (drill);
    (async () => {
      let sliceEnd = performance.now() + 40;
      for (const p of f.pages) {
        const page = doc.pageStore.readOnlyPage(p) ?? doc.pageStore.readOnlyPage(p, 'pdf');
        if (page && page.textSource === 'pdf') {
          const nt = nativeTextForPage(doc, page);
          for (const line of page.lines) {
            for (const w of line.words) {
              const entry = nt[w.id];
              if (entry?.fontObjNum == null || !f.fontObjNums.includes(entry.fontObjNum)) continue;
              if (entry.codes) {
                for (const c of entry.codes) {
                  const g = c >= 0 ? byCode.get(c) : null;
                  if (g) hit(g, p, w);
                }
                continue;
              }
              for (const ch of w.text) {
                const gs = byCp.get(ch.codePointAt(0));
                if (gs) {
                  for (const g of gs) hit(g, p, w);
                }
              }
              for (const [k, g] of multi) {
                let at = w.text.indexOf(k);
                while (at >= 0) {
                  hit(g, p, w);
                  at = w.text.indexOf(k, at + k.length);
                }
              }
            }
          }
        }
        if (performance.now() > sliceEnd) {
          opened.counting = true;
          await new Promise((r) => { setTimeout(r, 0); });
          if (drill !== opened) return;
          sliceEnd = performance.now() + 40;
        }
      }
      if (!opened.counting) return;
      opened.counting = false;
      paintDrill();
    })();
    paintDrill();
    body.scrollTop = 0;
  };
  /** Leave the glyph view for the list, at the scroll position it was opened from. */
  const closeDrill = () => {
    if (!drill) return false;
    const { scrollTop } = drill;
    closeField?.();
    closeRing?.();
    queue = null;
    editMode = false;
    drill.part?.remove();
    drill = null;
    selGlyph = null;
    docPart.hidden = false;
    invPart.hidden = false;
    nav?.setSubview(null);
    maskNow();
    body.scrollTop = scrollTop;
    return true;
  };
  const paint = () => {
    curPage = viewer.state.cp.n;
    paintDocument();
    paintInventory();
    // Building the inventory reads the whole file.
    // The document facts paint first so the panel never opens blank.
    if (!inv && viewer.doc?.images?.pdfData && !viewer.doc._textArriving && !viewer.doc._loadFailed && !invTimer) {
      invTimer = setTimeout(() => {
        invTimer = 0;
        if (!viewer.doc) return;
        inv = viewer.doc.getResourceInventory();
        paintDocument();
        paintInventory();
      }, 0);
    }
  };
  paint();

  return {
    /** Rebuild against the (possibly new) active document. */
    refresh: () => {
      closeDrill();
      hashes = null;
      inv = null; pinnedFont = null; hoverFont = null; openFonts.clear(); xmpOpen = false; xmlOpen = false; shownImages = IMAGE_ROW_LIMIT; shownFonts = FONT_ROW_LIMIT;
      applyMask(null);
      if (invTimer) { clearTimeout(invTimer); invTimer = 0; }
      paint();
    },
    teardown: () => {
      if (invTimer) { clearTimeout(invTimer); invTimer = 0; }
      closeField?.();
      closeRing?.();
      queue = null;
      editMode = false;
      if (drill) { drill = null; selGlyph = null; nav?.setSubview(null); }
      pinnedFont = null; hoverFont = null;
      applyMask(null);
    },
    /**
     * Refresh the page-scoped groups and the mask.
     * Called when the navigation cursor moves or the window re-renders.
     */
    pageChanged: () => {
      const n = viewer.state.cp.n;
      if (n !== curPage) {
        curPage = n;
        if (invPart) paintInventory();
      }
      closeField?.();
      if (drill || pinnedFont || hoverFont) maskNow();
      drill?.refreshCaps();
    },
    /**
     * Pin the font that drew a word the mode picked, open its row and mask the rendered pages around its words.
     * @param {number} n - 0-based page.
     * @param {string} wordId
     * @returns {boolean} Whether the word maps to a font in the inventory.
     */
    selectWord: (n, wordId) => {
      const doc = viewer.doc;
      if (!doc || !inv) return false;
      const page = doc.pageStore.readOnlyPage(n);
      const entry = page && page.textSource === 'pdf' ? nativeTextForPage(doc, page)[wordId] : null;
      if (!entry || entry.fontObjNum == null) return false;
      const font = inv.fonts.find((f) => f.fontObjNums.includes(entry.fontObjNum));
      if (!font) return false;
      // The pick names a font in the list, so the list is where the panel shows it.
      closeDrill();
      if (scope === 'page' && !font.pages.includes(curPage)) scope = 'doc';
      const idx = (scope === 'doc' ? inv.fonts : inv.perPage[curPage].fonts.map((i) => inv.fonts[i])).indexOf(font);
      if (idx >= shownFonts) shownFonts = idx + 1;
      pinnedFont = font;
      openFonts.add(fontKey(font));
      paintInventory();
      const row = body.querySelector(`tr[data-font="${fontKey(font)}"]`);
      if (row) row.scrollIntoView({ block: 'nearest' });
      applyMask(font);
      return true;
    },
    /**
     * Drop the pinned font and its mask.
     * Returns whether a font was pinned.
     */
    clearPin: () => {
      if (!pinnedFont) return false;
      pinnedFont = null;
      body.querySelectorAll('tr.sel').forEach((tr) => tr.classList.remove('sel'));
      applyMask(hoverFont);
      return true;
    },
    hasPin: () => !!pinnedFont,
    /** The mode armed or disarmed its pick: the Fonts group's control shows the same state. */
    armedChanged: (on) => {
      if (!pickBtn) return;
      pickBtn.classList.toggle('on', on);
      pickBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    },
    /**
     * Leave the glyph view for the fonts list.
     * Returns whether it was open.
     */
    back: () => closeDrill(),
    inSubview: () => !!drill,
    /**
     * Drop the selected glyph and its mask.
     * Returns whether a glyph was selected.
     */
    clearGlyph: () => {
      if (!selGlyph || !drill) return false;
      selGlyph = null;
      drill.paintSel();
      drill.setFoot(null);
      maskNow();
      return true;
    },
    /**
     * Open the word field when a click lands on a word of the open font while Edit Characters is on.
     * Returns whether the click was taken.
     */
    wordClicked: (kw) => {
      // The phone's sheet covers the page, so the phone keeps the cell fields alone.
      if (!editMode || !drill || host.app?._phoneUi) return false;
      const page = kw?.word?.line?.page;
      const entry = page && page.textSource === 'pdf' && viewer.doc ? nativeTextForPage(viewer.doc, page)[kw.word.id] : null;
      if (!entry?.codes || !drill.font.fontObjNums.includes(entry.fontObjNum)) return false;
      return openWordField(kw);
    },
    /** Close the word field on the page; returns whether one was open. */
    closeWordField: () => {
      if (!closeField) return false;
      closeField();
      return true;
    },
    /** Repaint the view after the document changed outside it, as by an undo or redo. */
    docEdited: () => {
      if (!drill) return;
      maskNow();
      drill.refreshCaps();
      drill.setFoot(selGlyph);
    },
    /** Leave Edit Characters; returns whether it was on. */
    leaveEditMode: () => {
      if (!editMode) return false;
      setEditMode(false);
      return true;
    },
  };
}
