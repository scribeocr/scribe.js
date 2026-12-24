/**
 * @typedef {Object} TokenizerRules
 * @property {boolean} oneCharTokens - One-character tokens kept, and § ¶ % $ € £ kept as tokens of their own.
 * @property {boolean} hyphenJoin - A line-end hyphenation yields the joined word as well as its two halves.
 * @property {boolean} compat - Compatibility normalization (NFKD), diacritics stripped, ligatures expanded.
 *   ß, œ and æ become "ss", "oe" and "ae".
 * @property {boolean|'both'} markersUnpositioned - How a transcript line number or a superscript footnote marker is indexed.
 *   When true, it takes no position.
 *   When 'both', it keeps its position and is also listed in the page's `markers`, positions a phrase may step over.
 *   Under 'both', a run of line numbers that labels table cells or counts from 0 is not taken for line numbers.
 *   When false, it is an ordinary token.
 * @property {boolean} apostrophes - Apostrophes (straight and curly) deleted inside a token.
 * @property {boolean} [elision] - When `apostrophes` is true, also emit the word after an elided French or Italian particle ("écran" in "l'écran") at the joined word's position.
 */

/** @type {TokenizerRules} */
export const TOKENIZER_DEFAULTS = Object.freeze({
  oneCharTokens: true, hyphenJoin: true, compat: true, markersUnpositioned: 'both', apostrophes: true, elision: true,
});

/** The dictionary term whose postings hold each page's `markers`. */
export const MARKER_TERM = '\u0000marker';

/**
 * Single-page text and geometry passed to the search index.
 * @typedef {Object} PageInput
 * @property {{width: number, height: number}} dims
 * @property {Array<InputLine>} lines - Lines in reading order.
 */
/**
 * @typedef {Object} InputLine
 * @property {?string} role - The paragraph's type ('linenum', 'body', ...).
 * @property {Array<InputWord>} words
 */
/**
 * @typedef {Object} InputWord
 * @property {string} t
 * @property {boolean} [sup]
 * @property {Box} bbox
 */
/** @typedef {bbox} Box */

/**
 * A page's token stream.
 * Tokens are in emission order: reading order, a joined hyphenation before its two halves, and the word after an elided particle after its joined word.
 * @typedef {Object} TokenStream
 * @property {string} text - The page's words joined by one space, its lines by one newline.
 * @property {string[]} terms
 * @property {number[]} pos - Each token's position, which a joined word shares with its first half, and the word after an elided particle with its joined word.
 * @property {number[]} span - 1 when the token covers two positions (a joined hyphenation), else 0.
 * @property {number[]} charStart
 * @property {number[]} charEnd
 * @property {number[]} wordIndex - The page-wide index of the word each token came from (the first half for a joined word).
 * @property {number} positions
 * @property {number} unpositioned
 * @property {number[]} markers - When `markersUnpositioned` is 'both', the positions of marker tokens, ascending.
 */

const SYMBOL_TOKENS = new Set(['§', '¶', '%', '$', '€', '£']);
const TWO_LETTERS = new Map([['ß', 'ss'], ['œ', 'oe'], ['æ', 'ae']]);
const APOSTROPHES = new Set(["'", '’', '‘', 'ʼ', '′']);
/** French and Italian words that elide before a vowel or silent h, written without the apostrophe. */
const ELIDED = new Set([
  'c', 'd', 'j', 'l', 'm', 'n', 's', 't', 'qu', 'jusqu', 'lorsqu', 'puisqu', 'quoiqu',
  'v', 'un', 'all', 'dall', 'dell', 'nell', 'sull', 'quell', 'quest',
]);
/** Starting letters that allow a preceding French or Italian word to elide. */
const ELISION_NEXT = new Set(['a', 'e', 'i', 'o', 'u', 'y', 'h']);
const MARK_RE = /\p{M}+/gu;
const WORD_CHAR_RE = /^[\p{L}\p{N}\p{M}]$/u;
const HYPHEN_END_RE = /[\p{L}][-‐‑­]$/u;
const LOWER_START_RE = /^\p{Ll}/u;
const LINE_NUMBER_RE = /^\d{1,2}$/;
const DIGITS_RE = /^\d+$/;
const LETTER_RE = /\p{L}/u;
const SUP_MARKER_RE = /^(?:.{1,3}|[\d*†‡§¶,.()\-−–]+)$/u;

/**
 * @param {string} raw
 * @param {boolean} compat
 * @returns {{norm: string, rawAt: ?number[], rawEnd: ?number[]}} Per normalized character, the start and the end of its raw character.
 *   Both are null when the mapping is the identity.
 *   One raw character can yield several ("½" gives "1⁄2").
 */
const normalizeWord = (raw, compat) => {
  let ascii = true;
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) > 0x7e) {
      ascii = false;
      break;
    }
  }
  if (ascii) return { norm: raw.toLowerCase(), rawAt: null, rawEnd: null };
  if (!compat) {
    const lower = raw.toLowerCase();
    // Only "İ" lowercases to more than one character ("i" and a combining dot).
    if (lower.length === raw.length) return { norm: lower, rawAt: null, rawEnd: null };
  }
  let norm = '';
  const rawAt = [];
  const rawEnd = [];
  for (let i = 0; i < raw.length; i++) {
    const code = /** @type {number} */ (raw.codePointAt(i));
    const ch = String.fromCodePoint(code);
    let n = ch;
    if (!compat || code < 0x80) n = ch.toLowerCase();
    else if (WORD_CHAR_RE.test(ch)) {
      n = ch.normalize('NFKD').replace(MARK_RE, '').toLowerCase();
      n = TWO_LETTERS.get(n) ?? n;
    }
    const end = i + (code > 0xffff ? 2 : 1);
    for (let j = 0; j < n.length; j++) {
      rawAt.push(i);
      rawEnd.push(end);
    }
    norm += n;
    if (code > 0xffff) i++;
  }
  return { norm, rawAt, rawEnd };
};

/**
 * @param {string} norm
 * @param {TokenizerRules} rules
 * @returns {Array<{term: string, start: number, end: number}>}
 */
const splitWord = (norm, rules) => {
  const out = [];
  // Slice runs from `norm` because appending each character costs a tenth of tokenization time on English pages.
  let term = '';
  let start = -1;
  let from = -1;
  const flush = (end) => {
    if (start >= 0) term += norm.slice(from, end);
    if (term && (rules.oneCharTokens || term.length >= 2)) out.push({ term, start, end });
    term = '';
    start = -1;
  };
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    const code = norm.charCodeAt(i);
    // The apostrophe set is left out of the letter class, since U+02BC is a letter to Unicode and an apostrophe on a page.
    const alnum = (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code > 0x7e && WORD_CHAR_RE.test(ch) && !APOSTROPHES.has(ch));
    if (alnum) {
      if (start < 0) {
        start = i;
        from = i;
      }
    } else if (APOSTROPHES.has(ch) && rules.apostrophes) {
      if (start < 0) start = i;
      else term += norm.slice(from, i);
      from = i + 1;
    } else {
      flush(i);
      if (SYMBOL_TOKENS.has(ch) && rules.oneCharTokens) out.push({ term: ch, start: i, end: i + 1 });
    }
  }
  flush(norm.length);
  return out;
};

/**
 * Find the word after an elided particle at the start of a token.
 * @param {string} norm - The normalized word the token was split from.
 * @param {{term: string, start: number, end: number}} token
 * @param {TokenizerRules} rules
 * @returns {?{term: string, start: number}} The word and its start offset in `norm`, or null when the token starts with no elided particle.
 */
const bareWordOf = (norm, token, rules) => {
  if (!rules.elision) return null;
  let letters = 0;
  for (let i = token.start; i < token.end; i++) {
    if (!APOSTROPHES.has(norm[i])) letters++;
    else if (letters && ELIDED.has(token.term.slice(0, letters)) && ELISION_NEXT.has(norm[i + 1])) {
      return rules.oneCharTokens || token.term.length - letters >= 2 ? { term: token.term.slice(letters), start: i + 1 } : null;
    }
  }
  return null;
};

/**
 * @param {?PageInput} page
 * @param {TokenizerRules} [rules]
 * @returns {TokenStream}
 */
export const tokenizePage = (page, rules = TOKENIZER_DEFAULTS) => {
  /** @type {TokenStream} */
  const out = {
    text: '', terms: [], pos: [], span: [], charStart: [], charEnd: [], wordIndex: [], positions: 0, unpositioned: 0, markers: [],
  };
  if (!page || !page.lines.length) return out;
  const lines = page.lines;
  const both = rules.markersUnpositioned === 'both';
  const lineNumberLines = new Set();
  const tableLines = new Set();
  if (rules.markersUnpositioned) {
    const numbered = [];
    for (let li = 0; li < lines.length; li++) {
      const w = lines[li].words[0];
      if (w && LINE_NUMBER_RE.test(w.t)) numbered.push({ li, n: Number(w.t) });
    }
    for (let a = 0; a < numbered.length;) {
      let b = a + 1;
      while (b < numbered.length && numbered[b].n === numbered[b - 1].n + 1) b++;
      if (b - a >= 2) {
        let table = false;
        if (both) {
          const labeled = new Map();
          for (let k = a; k < b; k++) {
            const { li } = numbered[k];
            let at = lines[li].words.length > 1 ? li : -1;
            for (let j = li + 1; at < 0 && j < lines.length; j++) {
              const l = lines[j];
              if (l.role !== 'linenum' && !(l.words.length && l.words.every((w) => DIGITS_RE.test(w.t)))) at = j;
            }
            if (at < 0 || labeled.has(at)) continue;
            const cell = lines[at].words.slice(at === li ? 1 : 0).map((w) => w.t).join('');
            labeled.set(at, !LETTER_RE.test(cell) && cell.replace(/\D/g, '').length >= 2);
          }
          let cells = 0;
          for (const isCell of labeled.values()) if (isCell) cells++;
          // Line numbers start at 1, so a run from a bare 0 is taken for an axis or a timeline.
          // A 0 that follows a bare 1 or 9 is instead the text layer's split of a two-digit line number ("1" then "0" for 10).
          const start = numbered[a];
          const zero = start.n === 0 && lines[start.li].words.length === 1
            && !lines.slice(Math.max(0, start.li - 2), start.li).some((l) => l.words.length === 1 && (l.words[0].t === '1' || l.words[0].t === '9'));
          table = zero || (cells >= 2 && cells * 2 > labeled.size);
        }
        for (let k = a; k < b; k++) (table ? tableLines : lineNumberLines).add(numbered[k].li);
      }
      a = b;
    }
  }
  let text = '';
  let wordCounter = 0;
  let pendingJoin = null;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (li > 0) text += '\n';
    const lineIsNumber = rules.markersUnpositioned && line.role === 'linenum' && !tableLines.has(li);
    let firstInLine = true;
    for (let wi = 0; wi < line.words.length; wi++) {
      const word = line.words[wi];
      const raw = word.t;
      if (wi > 0) text += ' ';
      const rawStart = text.length;
      text += raw;
      const index = wordCounter++;
      const marker = lineIsNumber
        || (rules.markersUnpositioned && wi === 0 && lineNumberLines.has(li))
        || (rules.markersUnpositioned && !!word.sup && SUP_MARKER_RE.test(raw));
      const { norm, rawAt, rawEnd } = normalizeWord(raw, rules.compat);
      const tokens = splitWord(norm, rules);
      if (!tokens.length) continue;
      // Under 'both' a marker keeps its position, except right after a line-end hyphenation, where it takes none so the halves can still join.
      if (marker && (!both || (pendingJoin && firstInLine))) {
        out.unpositioned += tokens.length;
        continue;
      }
      const startOf = (i) => rawStart + (rawAt ? rawAt[i] : i);
      const endOf = (i) => rawStart + (rawEnd ? rawEnd[i - 1] : i);
      let first = 0;
      if (pendingJoin && firstInLine && LOWER_START_RE.test(raw) && /^[\p{L}]/u.test(tokens[0].term)) {
        const j = pendingJoin;
        out.terms.push(j.term + tokens[0].term);
        out.pos.push(j.pos);
        out.span.push(1);
        out.charStart.push(j.charStart);
        out.charEnd.push(endOf(tokens[0].end));
        out.wordIndex.push(j.wordIndex);
        out.terms.push(j.term);
        out.pos.push(j.pos);
        out.span.push(0);
        out.charStart.push(j.charStart);
        out.charEnd.push(j.charEnd);
        out.wordIndex.push(j.wordIndex);
        out.positions = j.pos + 1;
        out.terms.push(tokens[0].term);
        out.pos.push(out.positions++);
        out.span.push(0);
        out.charStart.push(startOf(tokens[0].start));
        out.charEnd.push(endOf(tokens[0].end));
        out.wordIndex.push(index);
        first = 1;
      } else if (pendingJoin) {
        const j = pendingJoin;
        out.terms.push(j.term);
        out.pos.push(j.pos);
        out.span.push(0);
        out.charStart.push(j.charStart);
        out.charEnd.push(j.charEnd);
        out.wordIndex.push(j.wordIndex);
        out.positions = j.pos + 1;
      }
      pendingJoin = null;
      firstInLine = false;
      const last = tokens.length - 1;
      const holdsJoin = !marker && rules.hyphenJoin && wi === line.words.length - 1 && HYPHEN_END_RE.test(raw) && /^[\p{L}]/u.test(tokens[last].term) && last >= first;
      for (let k = first; k <= last; k++) {
        const t = tokens[k];
        if (holdsJoin && k === last) {
          pendingJoin = {
            term: t.term, pos: out.positions, charStart: startOf(t.start), charEnd: endOf(t.end), wordIndex: index,
          };
          break;
        }
        if (marker) out.markers.push(out.positions);
        out.terms.push(t.term);
        out.pos.push(out.positions++);
        out.span.push(0);
        out.charStart.push(startOf(t.start));
        out.charEnd.push(endOf(t.end));
        out.wordIndex.push(index);
        const bare = t.end - t.start > t.term.length ? bareWordOf(norm, t, rules) : null;
        if (bare) {
          out.terms.push(bare.term);
          out.pos.push(out.positions - 1);
          out.span.push(0);
          out.charStart.push(startOf(bare.start));
          out.charEnd.push(endOf(t.end));
          out.wordIndex.push(index);
        }
      }
    }
  }
  if (pendingJoin) {
    const j = pendingJoin;
    out.terms.push(j.term);
    out.pos.push(j.pos);
    out.span.push(0);
    out.charStart.push(j.charStart);
    out.charEnd.push(j.charEnd);
    out.wordIndex.push(j.wordIndex);
    out.positions = j.pos + 1;
  }
  out.text = text;
  return out;
};

const QUOTE_MARK_RE = /["“”„‟＂«»]/;

/**
 * One unit of a query, either a quoted phrase or a single unquoted term.
 * @typedef {Object} QueryUnit
 * @property {number} from
 * @property {number} to - One past the index of its last term.
 * @property {boolean} quoted
 */

/**
 * @param {string} query
 * @param {TokenizerRules} [rules] - The rules the index was built under.
 * @returns {{terms: string[], units: QueryUnit[], quoted: boolean}}
 */
export const tokenizeQuery = (query, rules = TOKENIZER_DEFAULTS) => {
  /** @type {string[]} */
  const terms = [];
  /** @type {QueryUnit[]} */
  const units = [];
  let quoted = false;
  const parts = query.split(QUOTE_MARK_RE);
  const balanced = parts.length % 2 === 1;
  parts.forEach((part, i) => {
    const inside = i % 2 === 1 && (balanced || i < parts.length - 1);
    const from = terms.length;
    for (const raw of part.split(/\s+/)) {
      if (!raw) continue;
      for (const t of splitWord(normalizeWord(raw, rules.compat).norm, rules)) {
        terms.push(t.term);
        if (!inside) units.push({ from: terms.length - 1, to: terms.length, quoted: false });
      }
    }
    if (inside && terms.length > from) {
      units.push({ from, to: terms.length, quoted: true });
      quoted = true;
    }
  });
  return { terms, units, quoted };
};

/**
 * @param {import('./searchPageRecords.js').PageRecord} rec
 * @param {number} k - The token's index in the record.
 * @param {TokenizerRules} rules - The rules the page was tokenized under.
 * @returns {string}
 */
export const recordTokenTerm = (rec, k, rules) => {
  if (rec.span[k]) return recordTokenTerm(rec, k + 1, rules) + recordTokenTerm(rec, k + 2, rules);
  const { text } = rec;
  const start = rec.charStart[k];
  const end = rec.charEnd[k];
  // The word around the token, since a token can share a raw character with its neighbor ("2½" gives "21" and "2").
  let from = start;
  while (from > 0 && text[from - 1] !== ' ' && text[from - 1] !== '\n') from--;
  let to = end;
  while (to < text.length && text[to] !== ' ' && text[to] !== '\n') to++;
  const { norm, rawAt, rawEnd } = normalizeWord(text.slice(from, to), rules.compat);
  // Tokens share a range only when one raw character yields them all ("½" alone gives "1" and "2").
  // The record holds such tokens in the order the word yields them.
  let nth = 0;
  for (let j = k - 1; j >= 0 && rec.charStart[j] === start; j--) if (!rec.span[j] && rec.charEnd[j] === end) nth++;
  for (const t of splitWord(norm, rules)) {
    if (from + (rawEnd ? rawEnd[t.end - 1] : t.end) !== end) continue;
    const bare = t.end - t.start > t.term.length ? bareWordOf(norm, t, rules) : null;
    if (bare && from + (rawAt ? rawAt[bare.start] : bare.start) === start) return bare.term;
    if (from + (rawAt ? rawAt[t.start] : t.start) !== start) continue;
    if (nth === 0) return t.term;
    nth--;
  }
  return '';
};

/**
 * @param {?import('../../../js/objects/ocrObjects.js').OcrPage} page
 * @returns {?PageInput}
 */
export const pageInputOf = (page) => {
  if (!page || !page.lines.length) return null;
  return {
    dims: page.dims,
    lines: page.lines.map((line) => ({
      role: line.par ? line.par.type : null,
      words: line.words.map((w) => ({ t: w.text, ...(w.style && w.style.sup ? { sup: true } : {}), bbox: w.bbox })),
    })),
  };
};
