import { ocrLayerQualityCache } from './containers/ocrLayerQualityCache.js';

/** @typedef {import('./containers/scribeDoc.js').ScribeDoc} ScribeDoc */

/**
 * Quality estimate for a PDF's invisible OCR text layer.
 * Nullable fields are populated only when `status` is `'scored'`.
 * @typedef {Object} OcrLayerQuality
 * @property {'scored'|'out-of-scope'|'no-layer'|'already-recognized'|'too-little-text'|'unsupported-script'|'not-english'} status
 * @property {?number} estimatedAccuracy - Expected share of accurate words in the layer, from 0 to 1.
 * @property {?boolean} belowMinAccuracy - Whether `estimatedAccuracy` is below `minAccuracy`.
 * @property {number} pages - Pages with invisible text over a graphic.
 * @property {number} words - Kept invisible words on those pages.
 * @property {?number} tableShare - Share of kept words inside detected tables, from 0 to 1.
 * @property {?number} adjustedScore - Pooled page log-odds score minus `0.833 * tableShare`.
 */

/**
 * One page's kept invisible words, in reading order and grouped by line.
 * The words of a line are contiguous and `line` never decreases.
 * A word of a turned line has its box in that line's own frame.
 * @typedef {Object} OcrLayerPageInput
 * @property {number} w - Page width in page pixels.
 * @property {number} h - Page height in page pixels.
 * @property {?number} widthPt - Page width in points.
 * @property {string[]} text - Kept words on the page.
 * @property {ArrayLike<number>} box - Packed `[left, top, right, bottom]` coordinates per word.
 * @property {ArrayLike<number>} line - Each word's line index.
 * @property {ArrayLike<number>} lineBox - Packed `[left, top, right, bottom]` coordinates per line.
 * @property {ArrayLike<number>} lineOrient - Line orientation code (0 upright, 1 to 3 rotated).
 * @property {?OcrLayerStructure} k2 - Layout and table counts for the page.
 */

/**
 * Layout and table counts for one page.
 * @typedef {Object} OcrLayerStructure
 * @property {Array<{nKeptIn: number}>} tables - Detected tables on the page, each with its count of kept words.
 * @property {ArrayLike<number>} parBody - Per-paragraph flag (1 for body text or block quote, 0 otherwise).
 * @property {ArrayLike<number>} linePar - Paragraph index of each kept line, or a negative value when unassigned.
 */

/**
 * Lookup tables for character classes, numeric tokens, and the English word list.
 * @typedef {Object} OcrLayerTables
 * @property {{classOf: Uint8Array, scanBits: Uint8Array, letterIndex: Uint8Array, units: Map<number, number>, prefixes: Uint8Array, elements1: Uint8Array, elements2: Uint8Array}} chars
 * @property {{classOf: Uint8Array, caseOf: Uint8Array, noise: Uint8Array, trim: Uint8Array, zeroLike: Uint8Array, zeroLikeLetters: Uint8Array, zeroLikeTail: Uint8Array, roman: Uint8Array}} numbers
 * @property {{classOf: Uint8Array, lower: Uint16Array, fold: Map<number, string>, keyBytes: Uint8Array, keySlots: Int32Array}} words
 */

const MIN_KEPT_WORDS = 50;
const MAX_NON_LATIN_SHARE = 0.3;
const MIN_ALPHABETIC_TOKENS = 40;
const MIN_FOREIGN_SHARE = 0.12;
const FOREIGN_OVER_ENGLISH = 1.5;
const MIN_DISTINCT_FOREIGN = 5;
const DEFAULT_MIN_ACCURACY = 0.93;
const WORD_LIST_KEYS = 56681;
const TABLE_SLOPE = 0.8332671402936138;

const ENGLISH_WORDS = `a an the this that these those each every either neither some any no all both few many much more most other another such
what which whose
i me my myself we us our you your he him his himself she her herself it its itself they them their themselves who whom one
of in to for with on at by from about into over after before under between through during without within against
among upon above below across along around behind beyond near toward towards since until per off out up down
and or but nor so yet if because although though while whether unless than as when where whereas
be is am are was were been being have has had having do does did will would shall should can could may might must ought
not there here then thus also only very too now how why never even
it's don't can't i'm that's`;

/** Closed-class function words of French, Spanish, German, Italian, Portuguese, Dutch, Latin, Danish, Norwegian, and Swedish. */
const FOREIGN_WORDS = `le la les des du au aux et est une dans pour qui que sur avec sont mais ou pas cette ces leur ont été nous vous ils elle il ne se ses très sans à l' d' qu' n'
el los las del que en es por una se su sus lo como más pero sino también este esta estos estas ese esa muy sobre entre cuando donde porque fue le les él está ser desde hasta
der das und ist nicht mit sich auf für von zu dem des ein eine einen einem einer auch es als wie nach bei aus oder aber wenn noch nur sind wird werden ich wir sie dass daß über durch
den zum zur vom bis hat haben kann sein seine ihr ihre diese dieser diesem keine mehr schon sehr unter zwischen gegen ohne vor wurde wurden worden waren hatte können muss soll sowie
il di che è della delle dei degli del nel nella non una sono anche più questo questa gli alla dal dalla essere stato tra hanno lo si suo sua loro molto perché quando cui da le la l' dell'
os uma da dos das em que não com por se mais mas como ao aos pelo pela seu sua ele ela isso este esta esse foi são está também muito já quando onde entre ou é nas lhe porque
de het een en dat niet zijn voor ook aan maar om dan nog wel bij uit worden wordt werd deze dit naar als kan zo geen heeft hebben ze wij hij zich waar wat haar hun te ik
et est non sed quod qui quae quam ut enim autem sunt sicut etiam ab atque aut nec neque vel igitur tamen nam hic haec eius eorum esse erat fuit cuius quibus suis sua ita nunc ubi si nisi de
og af det som på med ikke har vil eller fra sig skal blev efter også hvis jeg deres denne dette disse når hvor hvad ved alle meget være kunne skulle til der er en de om havde paa naar
og av det som på med ikke har vil eller fra seg skal ble etter også hvis jeg deres denne dette disse når hvor hva ved alle mye være kunne skulle til der er en de om hadde enn paa
och är som på med inte har vill eller från sig ska blev efter också bara om jag deras denna detta dessa när där hur vad utan alla några mycket vara blir kunde skulle ett en av de hade även`;

const ENGLISH = new Set(ENGLISH_WORDS.split(/\s+/));
const FOREIGN = new Set(FOREIGN_WORDS.split(/\s+/));
const TOKEN_EDGE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const ALPHABETIC = /^[\p{L}'-]+$/u;
const LETTER_CHAR = /\p{L}/u;

const INTERCEPT = -4.829900434914175;

/** Piecewise-linear log-odds ramps for the twelve page features. */
const RAMPS = [
  {
    column: 'C1.strictRate',
    lo: 0,
    hi: 0.2698744769874477,
    missing: 0.006134969325153374,
    edges: [0, 0.012195121951219513, 0.08097165991902834, 0.2698744769874477],
    beta: [0.6995396070249029, 1.72982326830248, 0.04135967870342648],
  },
  {
    column: 'G1.oneLetterShare',
    lo: 0,
    hi: 0.5300084530853761,
    missing: 0.01773049645390071,
    edges: [0, 0.01984732824427481, 0.05740181268882175, 0.5300084530853761],
    beta: [0.16746020471690917, 0.5048628563017568, 2.3276769389813348],
  },
  {
    column: 'G1.tinyTextRate',
    lo: 0,
    hi: 0.08571428571428572,
    missing: 0,
    edges: [0, 0.007889546351084813, 0.0713463751438435, 0.08571428571428572],
    beta: [0.3303650242725435, 0.6311069099989579, 1.5854635417321488],
  },
  {
    column: 'G4.negGapRate',
    lo: 0,
    hi: 0.05161290322580645,
    missing: 0,
    edges: [0, 0.006578947368421052, 0.05161290322580645],
    beta: [0.23701982186457776, 2.0049177273707643],
  },
  {
    column: 'G4.wordsPerLineLen',
    lo: 0.1810344827586207,
    hi: 1.450338672863436,
    missing: 0.35578858764112403,
    edges: [0.1810344827586207, 1.450338672863436],
    beta: [3],
  },
  {
    column: 'G1.overshootRate',
    lo: 0,
    hi: 0.5227272727272727,
    missing: 0,
    edges: [0, 0.03125, 0.3, 0.5227272727272727],
    beta: [1.6463618172383143, 1.3536381827616855, 0],
  },
  {
    column: 'K2.oneLinePar',
    lo: 0,
    hi: 0.6,
    missing: 0.08088235294117647,
    edges: [0, 0.6],
    beta: [1.4067608751623035],
  },
  {
    column: 'K2.bodyLines',
    lo: 0.5609756097560976,
    hi: 1,
    missing: 0.9736842105263158,
    edges: [0.5609756097560976, 1],
    beta: [0.5469818057639927],
  },
  {
    column: 'G5b.leadSepRate',
    lo: 0,
    hi: 0.05,
    missing: 0,
    edges: [0, 0.018656716417910446, 0.05],
    beta: [0.44814940916057433, 0],
  },
  {
    column: 'G5b.healthyMixShare',
    lo: 0,
    hi: 0.9333333333333333,
    missing: 0.14285714285714285,
    edges: [0, 0.21052631578947367, 0.625, 0.9333333333333333],
    beta: [0, -1.0759779052971705, 0],
  },
  {
    column: 'D10.badNumPerWord',
    lo: 0,
    hi: 0.11263736263736268,
    missing: 0,
    edges: [0, 0.006024096385542174, 0.04347826086956519, 0.11263736263736268],
    beta: [0.2737637875114515, 1.1233398494234512, 1.6028963630650974],
  },
  {
    column: 'E12.oodLowerRateTf',
    lo: 0,
    hi: 0.49226804123711343,
    missing: 0.03636363636363636,
    edges: [0, 0.0389908256880734, 0.18518518518518517, 0.49226804123711343],
    beta: [1.1779628468933923, 1.8220371531066073, 0],
  },
];

/** Decreasing calibration steps as `[stepStartScore, estimatedAccuracy]` pairs. */
const ACCURACY_STEPS = [
  [-5.050933, 0.991414], [-4.372149, 0.987035], [-3.410478, 0.978835], [-3.118042, 0.975179], [-2.82899, 0.972543],
  [-2.828509, 0.970496], [-2.740121, 0.96123], [-2.491885, 0.954275], [-2.418437, 0.953846], [-2.160017, 0.949147],
  [-1.908374, 0.94343], [-1.906998, 0.938319], [-1.898795, 0.932401], [-1.818888, 0.929062], [-1.652271, 0.918338],
  [-1.093643, 0.915209], [-1.09136, 0.914559], [-1.024554, 0.91055], [-0.913449, 0.897174], [-0.898117, 0.877124],
  [-0.893571, 0.872155], [-0.687462, 0.863923], [-0.640966, 0.862811], [0.011057, 0.824988], [0.038454, 0.820709],
  [0.107184, 0.813852], [0.413141, 0.807496], [0.754545, 0.757769], [1.429605, 0.712455], [1.524379, 0.702644],
  [1.54053, 0.672667], [1.673512, 0.655088], [1.942146, 0.597738], [1.986455, 0.586971], [2.702185, 0.544966],
  [2.916078, 0.543158], [3.063813, 0.521818], [3.58763, 0.520086], [4.346497, 0.496549], [4.554931, 0.442289],
  [5.595673, 0.41942], [7.720994, 0.110629], [9.279301, 0],
];
const ACCURACY_MIDPOINTS = ACCURACY_STEPS.map(([x0], i) => (i + 1 < ACCURACY_STEPS.length ? (x0 + ACCURACY_STEPS[i + 1][0]) / 2 : x0));

// Out-of-range writes to a Uint8Array silently no-op, so raise SPARSE_LIMIT before adding any code point >= 0x2300 below.
const SPARSE_LIMIT = 0x2300;

const SYM = 0;
const LOW = 1;
const UP = 2;
const C_DIG = 3;
const C_APOS = 4;
const HYPH = 5;
const GREEK = 6;
const OTHER = 7;
const MARK = 8;
const CTL = 9;
const FFFD = 10;
const PERIOD = 11;
const ODD = 12;
const LETTER = (1 << LOW) | (1 << UP) | (1 << GREEK) | (1 << OTHER);
const XD = 1;
const XJ = 2;
const XDOT = 4;
const XSEP = 8;
const XLEAD = 16;
const XTRAIL = 32;
const ELEMENTS = 'H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr '
  + 'Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl '
  + 'Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og';
const UNITS_PREFIXABLE = 'm g s A K mol cd rad sr Hz N Pa J W C V F Ω Ω S Wb T H lm lx Bq Gy Sv kat L l Da eV Np B';
const UNITS_FIXED = 'min h d t ha au';
const PREFIXES = 'f p n µ μ u m c d h k M G T P';

const N_DIG = 1;
const KL = 2;
const N_LET = 3;
const COM = 4;
const PER = 5;
const SL = 6;
const COL = 7;
const DASH = 8;
const CUR = 9;
const PCT = 10;
const HASH = 11;
const OPEN = 12;
const CLOSE = 13;
const QUO = 14;
const NZ = 15;
const PUN = 16;
const EDGE = 17;
const ISO_DIGITS = [0, 1, 2, 3, 5, 6, 8, 9, 10];
const N_TIGHT = 0.45;
const MICRO = 0.2;
const CELLGAP = 0.8;
const OVERLAP = -0.3;
const MIN_NUM = 5;
const MIN_TOK = 10;
const B_NUM = 1;
const B_DIGONLY = 2;
const B_ENDDIG = 4;
const B_ENDSEP = 8;
const B_ENDCOM = 16;
const B_STARTSEP = 32;
const B_PER = 64;
const B_FLAG = 128;
const B_OPENS = 4096;
const B_CLOSES = 8192;
const B_CENTS = 32768;

const W_LETTER = 1;
const W_DIGIT = 2;
const W_APOS = 3;
const W_SEP = 4;
const J_NONE = 0;
const J_PLAUS = 1;
const J_IMPL = 2;
const J_NUMBER = 4;
const J_MIXED = 5;
const J_ASIDE = 6;
const J_UNK = 7;
/** The capacity of a folded token, in code units. */
const CAP = 256;
const WBUF = new Uint16Array(CAP);
const WBUF2 = new Uint16Array(CAP);
const JBUF = new Uint16Array(2 * CAP);
/** The lowercased code units of the range being looked up. */
const KB = new Uint16Array(2 * CAP);

// Frozen to the 42 mappings `RAMPS` was fitted against so future additions to `asciiPunctuation` or `replaceLigatures` do not shift scores.
/** Ligature and typographic-punctuation folds applied before dictionary lookup. */
const FOLD = new Map([
  [0x0060, '\''], [0x00ad, '-'], [0x00b4, '\''], [0x0132, 'IJ'], [0x0133, 'ij'], [0x0149, 'ʼn'], [0x01c4, 'DŽ'], [0x01c5, 'Dž'],
  [0x01c6, 'dž'], [0x01c7, 'LJ'], [0x01c8, 'Lj'], [0x01c9, 'lj'], [0x01ca, 'NJ'], [0x01cb, 'Nj'], [0x01cc, 'nj'], [0x01f1, 'DZ'],
  [0x01f2, 'Dz'], [0x01f3, 'dz'], [0x2010, '-'], [0x2011, '-'], [0x2012, '-'], [0x2013, '-'], [0x2014, '-'], [0x2018, '\''],
  [0x2019, '\''], [0x201a, '\''], [0x201b, '\''], [0x201c, '"'], [0x201d, '"'], [0x201e, '"'], [0x201f, '"'], [0x2026, '...'],
  [0x2032, '\''], [0x2033, '"'], [0x2212, '-'], [0xfb00, 'ff'], [0xfb01, 'fi'], [0xfb02, 'fl'], [0xfb03, 'ffi'], [0xfb04, 'ffl'],
  [0xfb05, 'ſt'], [0xfb06, 'st'],
]);

const TINY_PT = 4;
const OVERSHOOT = 0.01;
const LEFT_OFFSET = 4096;

const T_HALF = 0.5;
const T_DOC_W = 0.5;

const WORD_SLOTS = 1 << 17;
const WORD_SLOT_MASK = WORD_SLOTS - 1;

/**
 * Loads the word list and builds every table.
 * @returns {Promise<OcrLayerTables>}
 */
async function loadTables() {
  /** @type {Uint8Array} */
  let file;
  if (typeof process === 'undefined') {
    const res = await fetch(new URL('./ocrLayerQualityWords.bin', import.meta.url));
    if (!res.ok) throw new Error(`The OCR layer word list could not be loaded (${res.status}).`);
    file = new Uint8Array(await res.arrayBuffer());
  } else {
    const { readFile } = await import('node:fs/promises');
    const buf = await readFile(new URL('./ocrLayerQualityWords.bin', import.meta.url));
    file = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  const charClass = new Uint8Array(65536);
  const isLetter = /\p{L}/u;
  const isMark = /\p{M}/u;
  const isUpper = /[\p{Lu}\p{Lt}]/u;
  const isGreek = /\p{Script=Greek}/u;
  const isLatinish = /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;
  for (let c = 0; c < 65536; c++) {
    let k = SYM;
    if (c < 0x20 || (c >= 0xe000 && c <= 0xf8ff)) k = CTL;
    else if (c === 0xfffd) k = FFFD;
    else if (c >= 0xd800 && c <= 0xdfff) k = SYM;
    else if (c >= 0x30 && c <= 0x39) k = C_DIG;
    else if (c === 0x27 || c === 0x2018 || c === 0x2019 || c === 0x2bc) k = C_APOS;
    else if (c === 0x2d || c === 0xad || (c >= 0x2010 && c <= 0x2015)) k = HYPH;
    else if (c === 0x2e) k = PERIOD;
    else if (c === 0x5c || c === 0x7c || c === 0x7e) k = ODD;
    else {
      const s = String.fromCharCode(c);
      if (isMark.test(s)) k = MARK;
      else if (isLetter.test(s)) k = isGreek.test(s) ? GREEK : isLatinish.test(s) ? (isUpper.test(s) ? UP : LOW) : OTHER;
    }
    charClass[c] = k;
  }
  const scanBits = new Uint8Array(SPARSE_LIMIT);
  for (let c = 0x30; c <= 0x39; c++) scanBits[c] |= XD;
  for (const c of [0xb9, 0xb2, 0xb3, 0x2070, 0x2074, 0x2075, 0x2076, 0x2077, 0x2078, 0x2079]) scanBits[c] |= XD;
  const hyphens = [0x2d, 0xad, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015];
  for (const c of [...hyphens, 0x2212, 0x207b, 0x2f, 0x5e, 0x25, 0xb0, 0xb7]) scanBits[c] |= XJ;
  for (const c of [0xb7, 0x2022, 0x2027]) scanBits[c] |= XDOT;
  for (const c of [...hyphens, 0x27, 0x2018, 0x2019, 0x2bc]) scanBits[c] |= XSEP;
  for (const ch of '([{"\'‘“«<') scanBits[ch.charCodeAt(0)] |= XLEAD;
  for (const ch of ')]}"\'’”»>,.;:!?*') scanBits[ch.charCodeAt(0)] |= XTRAIL;
  for (const c of hyphens) scanBits[c] |= XLEAD | XTRAIL;
  const letterIndex = new Uint8Array(SPARSE_LIMIT);
  for (let i = 0; i < 26; i++) {
    letterIndex[0x41 + i] = 1 + i;
    letterIndex[0x61 + i] = 27 + i;
  }
  letterIndex[0xb5] = 53;
  letterIndex[0x3bc] = 54;
  letterIndex[0x3a9] = 55;
  letterIndex[0x2126] = 56;
  const code = (/** @type {string} */ s) => {
    let v = 0;
    for (const ch of s) v = (v << 6) | letterIndex[ch.charCodeAt(0)];
    return v;
  };
  /** @type {Map<number, number>} */
  const units = new Map();
  for (const u of UNITS_FIXED.split(' ')) units.set(code(u), 1);
  for (const u of UNITS_PREFIXABLE.split(' ')) units.set(code(u), 2);
  const prefixes = new Uint8Array(64);
  for (const p of PREFIXES.split(' ')) prefixes[letterIndex[p.charCodeAt(0)]] = 1;
  const elements1 = new Uint8Array(64);
  const elements2 = new Uint8Array(4096);
  for (const e of ELEMENTS.split(' ')) {
    if (e.length === 1) elements1[letterIndex[e.charCodeAt(0)]] = 1;
    else elements2[code(e)] = 1;
  }

  const numClass = new Uint8Array(65536);
  const caseOf = new Uint8Array(65536);
  const isLower = /\p{Ll}/u;
  for (let c = 0; c < 65536; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const s = String.fromCharCode(c);
    if (isLetter.test(s)) {
      numClass[c] = N_LET;
      caseOf[c] = isUpper.test(s) ? 1 : isLower.test(s) ? 2 : 0;
    }
  }
  for (let c = 48; c <= 57; c++) numClass[c] = N_DIG;
  for (const ch of 'OolISsBZGgqDQ') numClass[ch.charCodeAt(0)] = KL;
  numClass[44] = COM;
  numClass[46] = PER;
  numClass[47] = SL;
  numClass[58] = COL;
  for (const c of [0x2d, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212]) numClass[c] = DASH;
  for (const ch of '$€£¥¢') numClass[ch.charCodeAt(0)] = CUR;
  numClass[37] = PCT;
  numClass[35] = HASH;
  for (const ch of '([{') numClass[ch.charCodeAt(0)] = OPEN;
  for (const ch of ')]}') numClass[ch.charCodeAt(0)] = CLOSE;
  for (const ch of '\'"‘’“”′″') numClass[ch.charCodeAt(0)] = QUO;
  for (const ch of '~|\\^`¯¬»«¨´¸¡¿¦·•') numClass[ch.charCodeAt(0)] = NZ;
  for (const ch of '!?;&+@<>*=_') numClass[ch.charCodeAt(0)] = PUN;
  const noise = new Uint8Array(SPARSE_LIMIT);
  for (const ch of '~|\\^`¯¬»«¨´¸¡¿¦·•!?_') noise[ch.charCodeAt(0)] = 1;
  const trim = new Uint8Array(SPARSE_LIMIT);
  for (const ch of '([{\'"‘’“”') trim[ch.charCodeAt(0)] |= 1;
  for (const ch of ')]}\'"‘’“”,.;:!?') trim[ch.charCodeAt(0)] |= 2;
  const zeroLike = new Uint8Array(128);
  for (const ch of 'OoDQ') zeroLike[ch.charCodeAt(0)] = 1;
  const zeroLikeLetters = new Uint8Array(SPARSE_LIMIT);
  for (const ch of 'OolI') zeroLikeLetters[ch.charCodeAt(0)] = 1;
  const zeroLikeTail = new Uint8Array(SPARSE_LIMIT);
  for (const ch of 'tloi') zeroLikeTail[ch.charCodeAt(0)] = 1;
  const roman = new Uint8Array(SPARSE_LIMIT);
  for (const ch of 'IVXLCDM') roman[ch.charCodeAt(0)] = 1;

  const wordClass = new Uint8Array(65536);
  const lower = new Uint16Array(65536);
  const isWordLetter = /[\p{L}\p{M}]/u;
  const isDigit = /\p{Nd}/u;
  for (let c = 0; c < 65536; c++) {
    const ch = String.fromCharCode(c);
    if (isWordLetter.test(ch)) wordClass[c] = W_LETTER;
    else if (isDigit.test(ch)) wordClass[c] = W_DIGIT;
    const lo = ch.toLowerCase();
    lower[c] = lo.length === 1 ? lo.charCodeAt(0) : c;
  }
  wordClass[39] = W_APOS;
  wordClass[45] = W_SEP;
  wordClass[47] = W_SEP;

  // `ocrLayerQualityWords.bin` (`FCS1`) stores endings, u16 masks, u32 stem and word counts, nStems packed prefix/tail-length bytes, nStems mask indices, and concatenated tail bytes.
  if (file[0] !== 70 || file[1] !== 67 || file[2] !== 83 || file[3] !== 49) throw new Error('The OCR layer word list is not an FCS1 file.');
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let o = 4;
  const nEndings = file[o++];
  /** @type {Uint8Array[]} */
  const endings = [];
  for (let j = 0; j < nEndings; j++) {
    const l = file[o++];
    endings.push(file.subarray(o, o + l));
    o += l;
  }
  const nMasks = dv.getUint16(o, true);
  o += 2;
  const masks = new Uint16Array(nMasks);
  for (let j = 0; j < nMasks; j++) {
    masks[j] = dv.getUint16(o, true);
    o += 2;
  }
  const nStems = dv.getUint32(o, true);
  o += 8;
  let lenAt = o;
  let maskAt = o + nStems;
  let tailAt = o + 2 * nStems;
  const stem = new Uint16Array(64);
  const words = {
    classOf: wordClass, lower, fold: FOLD, keyBytes: new Uint8Array(1 << 19), keySlots: new Int32Array(WORD_SLOTS).fill(-1),
  };
  let used = 0;
  let keys = 0;
  const add = (/** @type {Uint16Array} */ buf, /** @type {number} */ n) => {
    if (hasKey(words, buf, 0, n)) return;
    if (used + n + 1 > words.keyBytes.length) {
      const grown = new Uint8Array(2 * words.keyBytes.length);
      grown.set(words.keyBytes);
      words.keyBytes = grown;
    }
    let h = 0x811c9dc5 | 0;
    for (let k = 0; k < n; k++) h = Math.imul(h ^ buf[k], 16777619);
    let i = h & WORD_SLOT_MASK;
    while (words.keySlots[i] >= 0) i = (i + 1) & WORD_SLOT_MASK;
    words.keySlots[i] = used;
    words.keyBytes[used++] = n;
    for (let k = 0; k < n; k++) words.keyBytes[used++] = buf[k];
    keys++;
  };
  for (let s = 0; s < nStems; s++) {
    const lb = file[lenAt++];
    const prefix = lb >>> 4;
    const tail = (lb & 15) + 1;
    for (let q = 0; q < tail; q++) stem[prefix + q] = file[tailAt++];
    const n = prefix + tail;
    const mask = masks[file[maskAt++]];
    if (mask & 1) add(stem, n);
    for (let j = 0; j < nEndings; j++) {
      if (!(mask & (2 << j))) continue;
      const e = endings[j];
      for (let q = 0; q < e.length; q++) stem[n + q] = e[q];
      add(stem, n + e.length);
    }
  }
  if (keys !== WORD_LIST_KEYS) throw new Error(`The OCR layer word list holds ${keys} keys, not ${WORD_LIST_KEYS}.`);
  words.keyBytes = words.keyBytes.slice(0, used);

  return {
    chars: {
      classOf: charClass, scanBits, letterIndex, units, prefixes, elements1, elements2,
    },
    numbers: {
      classOf: numClass, caseOf, noise, trim, zeroLike, zeroLikeLetters, zeroLikeTail, roman,
    },
    words,
  };
}

/**
 * Whether the code units `units[s..e)` are a key of the word list.
 * @param {OcrLayerTables['words']} words
 * @param {Uint16Array} units
 * @param {number} s
 * @param {number} e
 */
function hasKey(words, units, s, e) {
  const n = e - s;
  let h = 0x811c9dc5 | 0;
  for (let k = s; k < e; k++) h = Math.imul(h ^ units[k], 16777619);
  const bytes = words.keyBytes;
  const slots = words.keySlots;
  for (let i = h & WORD_SLOT_MASK, p = slots[i]; p >= 0; i = (i + 1) & WORD_SLOT_MASK, p = slots[i]) {
    if (bytes[p] !== n) continue;
    let q = 0;
    while (q < n && bytes[p + 1 + q] === units[s + q]) q++;
    if (q === n) return true;
  }
  return false;
}

/**
 * Computes `C1.strictRate`, the share of letter-bearing tokens with stray symbols, mid-word digits, anomalous case transitions, control or private-use characters, or U+FFFD.
 * URLs, file paths, syllabified words, physical units, and chemical formulas are excluded.
 * @param {OcrLayerPageInput} page
 * @param {OcrLayerTables['chars']} chars
 * @param {Object<string, ?number>} out
 */
function strictRate(page, chars, out) {
  const CLS = chars.classOf;
  const X = chars.scanBits;
  const AL = chars.letterIndex;
  const UNITS = chars.units;
  const PRE = chars.prefixes;
  const EL1 = chars.elements1;
  const EL2 = chars.elements2;
  const text = page.text;
  const nw = text.length;
  let n = 0;
  let nStrict = 0;
  for (let i = 0; i < nw; i++) {
    const t = text[i];
    const len = t.length;
    let cs = 0;
    let ce = len;
    while (cs < len) {
      const c = t.charCodeAt(cs);
      if (c >= SPARSE_LIMIT || (X[c] & XLEAD) === 0) break;
      cs++;
    }
    while (ce > cs) {
      const c = t.charCodeAt(ce - 1);
      if (c >= SPARSE_LIMIT || (X[c] & XTRAIL) === 0) break;
      ce--;
    }
    let bad = 0;
    let hasLetter = 0;
    let p1 = -1;
    let p2 = -1;
    let wRun = 0;
    let url = 0;
    let slash = 0;
    let atPend = 0;
    let sylOk = 1;
    let piece = 0;
    let dots = 0;
    let dOk = 1;
    let runS = -1;
    let nRuns = 0;
    let unitsAll = 1;
    let elemsAll = 1;
    let hasDig = 0;
    let hasJoin = 0;
    let prevType = 0;
    let digBetween = 0;
    let runUp = 0;
    let runLow = 0;
    let mix1 = 0;
    for (let j = cs; j <= ce; j++) {
      const c = j < ce ? t.charCodeAt(j) : -1;
      const k = c < 0 ? -1 : CLS[c];
      if (k === MARK) continue;
      if (k === CTL || k === FFFD) {
        bad = 1;
        break;
      }
      const a = c < 0 || c >= SPARSE_LIMIT ? 0 : AL[c];
      if (a === 0 && runS >= 0) {
        if (dOk) {
          const L = j - runS;
          let uOk = 0;
          if (L <= 3) {
            let v = 0;
            for (let q = runS; q < j; q++) {
              const cq = t.charCodeAt(q);
              v = (v << 6) | (cq < SPARSE_LIMIT ? AL[cq] : 0);
            }
            if (UNITS.has(v)) uOk = 1;
          }
          if (!uOk && L >= 2 && L <= 4 && PRE[AL[t.charCodeAt(runS)]] !== 0) {
            let v = 0;
            for (let q = runS + 1; q < j; q++) {
              const cq = t.charCodeAt(q);
              v = (v << 6) | (cq < SPARSE_LIMIT ? AL[cq] : 0);
            }
            if (UNITS.get(v) === 2) uOk = 1;
          }
          if (!uOk && L >= 3 && L <= 5 && t.charCodeAt(runS) === 0x64 && t.charCodeAt(runS + 1) === 0x61) {
            let v = 0;
            for (let q = runS + 2; q < j; q++) {
              const cq = t.charCodeAt(q);
              v = (v << 6) | (cq < SPARSE_LIMIT ? AL[cq] : 0);
            }
            if (UNITS.get(v) === 2) uOk = 1;
          }
          let eOk = 1;
          let q = runS;
          while (q < j && eOk) {
            const cq = t.charCodeAt(q);
            const a0 = cq < SPARSE_LIMIT ? AL[cq] : 0;
            const cn = q + 1 < j ? t.charCodeAt(q + 1) : 0;
            const a1 = cn < SPARSE_LIMIT ? AL[cn] : 0;
            if (a0 > 26) eOk = 0;
            else if (q + 1 < j && a1 >= 27 && a1 <= 52) {
              if (EL2[(a0 << 6) | a1] === 0) eOk = 0;
              q += 2;
            } else {
              if (EL1[a0] === 0) eOk = 0;
              q++;
            }
          }
          if (!uOk) unitsAll = 0;
          if (!eOk) elemsAll = 0;
          if (nRuns === 0) mix1 = runUp & runLow;
        }
        nRuns++;
        runS = -1;
        runUp = 0;
        runLow = 0;
      }
      if (k < 0) break;
      const isLet = ((1 << k) & LETTER) !== 0;
      const xb = c < SPARSE_LIMIT ? X[c] : 0;
      if (isLet) hasLetter = 1;
      if (c === 0x2f) {
        slash = 1;
        if (p1 === 0x2f && p2 === 0x3a) url = 1;
      }
      if (c === 0x77 || c === 0x57) wRun++;
      else {
        if (c === 0x2e && wRun >= 3) url = 1;
        wRun = 0;
      }
      if (atPend && isLet) url = 1;
      atPend = c === 0x40 && p1 >= 0 && ((1 << CLS[p1]) & LETTER) !== 0 ? 1 : 0;
      if (k === LOW) {
        piece++;
        if (piece > 5) sylOk = 0;
      } else if ((xb & XDOT) !== 0) {
        if (piece === 0) sylOk = 0;
        dots++;
        piece = 0;
      } else if ((xb & XSEP) !== 0) {
        if (piece === 0) sylOk = 0;
        piece = 0;
      } else sylOk = 0;
      if (a !== 0) {
        if (runS < 0) runS = j;
        if (a <= 26 || a >= 55) runUp = 1;
        else runLow = 1;
        if (prevType === 2) digBetween = 1;
        prevType = 1;
      } else if ((xb & XD) !== 0) {
        hasDig = 1;
        prevType = prevType === 1 || prevType === 2 ? 2 : 3;
      } else if ((xb & XJ) !== 0) {
        hasJoin = 1;
        prevType = 4;
      } else dOk = 0;
      p2 = p1;
      p1 = c;
    }
    if (!bad && hasLetter) {
      if (!url && slash && ce - cs >= 4) {
        const c0 = t.charCodeAt(cs) | 0x20;
        const c1 = t.charCodeAt(cs + 1);
        const c2 = t.charCodeAt(cs + 2);
        if (c0 === 0x64 && (c1 | 0x20) === 0x6f && (c2 | 0x20) === 0x69 && ((1 << CLS[t.charCodeAt(cs + 3)]) & LETTER) === 0) url = 1;
        else if (t.charCodeAt(cs) === 0x31 && c1 === 0x30 && c2 === 0x2e) url = 1;
      }
      const pathLike = ce - cs >= 3 && (t.charCodeAt(cs) === 0x5c || t.charCodeAt(cs) === 0x2f) && t.charCodeAt(ce - 1) === t.charCodeAt(cs);
      const measure = dOk && nRuns > 0 && ((unitsAll && !digBetween && (hasDig || hasJoin || (nRuns === 1 && mix1))) || (elemsAll && (hasDig || hasJoin)));
      if (url || (sylOk && dots >= 2 && piece > 0) || pathLike || measure) continue;
    }

    let nLet = 0;
    let prev = -1;
    let gap = 0;
    let gapSym = 0;
    let gapPer = 0;
    let perBetween = 0;
    let pieceB = 0;
    let longPiece = 0;
    let odd = 0;
    let symIn = 0;
    let digRun = 0;
    let digIn = 0;
    let ctl = 0;
    let fffd = 0;
    let runLen = 0;
    let prevCase = 0;
    let upRun = 0;
    let pendFwd = 0;
    let fwd = 0;
    let rev = 0;
    let camelOk = 1;
    let segIdx = 0;
    let segStartUp = 0;
    let segLow = 0;
    let revPend = 0;
    let revLen = 0;
    let revS = 0;
    let caseIn = 0;
    for (let j = 0; j <= len; j++) {
      const c = j < len ? t.charCodeAt(j) : -1;
      const k = c < 0 ? -1 : CLS[c];
      if (k === MARK) continue;
      if (k === LOW) {
        if (prevCase === 2) {
          if (pendFwd) {
            fwd = 1;
            pendFwd = 0;
          }
          if (upRun >= 2 && !revPend) {
            revPend = 1;
            revLen = 1;
            revS = c === 0x73 ? 1 : 0;
          }
        } else if (prevCase === 1) {
          if (revPend) revLen++;
        } else {
          segIdx = 0;
          segStartUp = 0;
          segLow = 0;
        }
        segLow++;
        upRun = 0;
        prevCase = 1;
        runLen++;
      } else if (k === UP) {
        if (prevCase === 1) {
          pendFwd = 1;
          if (revPend) {
            rev = 1;
            revPend = 0;
          }
          if (segIdx === 0 ? !(segStartUp ? segLow >= 1 : segLow === 1) : segLow < 2) camelOk = 0;
          segIdx++;
          segLow = 0;
          upRun = 1;
        } else if (prevCase === 2) {
          pendFwd = 0;
          camelOk = 0;
          upRun++;
        } else {
          segIdx = 0;
          segStartUp = 1;
          segLow = 0;
          upRun = 1;
        }
        prevCase = 2;
        runLen++;
      } else if (runLen > 0) {
        if (pendFwd) fwd = 1;
        if (revPend && !(revLen === 1 && revS)) rev = 1;
        if (segIdx > 0 && segLow < 2) camelOk = 0;
        if ((fwd && !camelOk) || rev) caseIn = 1;
        runLen = 0;
        prevCase = 0;
        upRun = 0;
        pendFwd = 0;
        fwd = 0;
        rev = 0;
        camelOk = 1;
        segIdx = 0;
        segLow = 0;
        revPend = 0;
        revLen = 0;
      }
      if (k < 0) break;
      const prevLetter = prev >= 0 && ((1 << prev) & LETTER) !== 0;
      if (((1 << k) & LETTER) !== 0) {
        if (gap) {
          if (gapSym) symIn = 1;
          else if (gapPer) perBetween = 1;
        }
        gap = 0;
        gapSym = 0;
        gapPer = 0;
        if (digRun) digIn = 1;
        digRun = 0;
        nLet++;
        pieceB++;
      } else {
        if (pieceB > 3) longPiece = 1;
        pieceB = 0;
        if (k === C_DIG) {
          if (prevLetter) digRun = 1;
          else if (prev !== C_DIG) digRun = 0;
          gap = 0;
          gapSym = 0;
          gapPer = 0;
        } else {
          digRun = 0;
          if (prevLetter) gap = 1;
          if (k === SYM || k === PERIOD || k === ODD) {
            if (gap) {
              if (k === PERIOD) gapPer = 1;
              else gapSym = 1;
            }
            if (k === ODD) odd = 1;
          } else if (k === CTL) ctl = 1;
          else if (k === FFFD) fffd = 1;
        }
      }
      prev = k;
    }
    if (pieceB > 3) longPiece = 1;
    if (nLet === 0) continue;
    if ((perBetween && longPiece) || odd) symIn = 1;
    n++;
    nStrict += symIn | digIn | caseIn | ctl | fffd;
  }
  out['C1.strictRate'] = n < 10 ? null : nStrict / n;
}

/** Upper case to lower case in the Basic Latin, Latin-1, Greek and Cyrillic blocks. */
function foldCase(c) {
  if (c >= 0x41 && c <= 0x5a) return c + 32;
  if (c >= 0xc0 && c <= 0xde && c !== 0xd7) return c + 32;
  if ((c >= 0x391 && c <= 0x3a9) || (c >= 0x410 && c <= 0x42f)) return c + 32;
  if (c >= 0x400 && c <= 0x40f) return c + 80;
  return c;
}

/**
 * Whether two strings match under `foldCase`.
 * @param {string} s
 * @param {string} t
 */
function sameFolded(s, t) {
  const n = s.length;
  if (t.length !== n) return false;
  for (let k = 0; k < n; k++) if (foldCase(s.charCodeAt(k)) !== foldCase(t.charCodeAt(k))) return false;
  return true;
}

/**
 * Computes `G1.oneLetterShare`, `G1.tinyTextRate`, and `G1.overshootRate` after deduplicating overlapping words with matching case-folded text.
 * @param {OcrLayerPageInput} page
 * @param {object} scratch
 * @param {Object<string, ?number>} out
 */
function boxColumns(page, scratch, out) {
  const text = page.text;
  const box = page.box;
  const line = page.line;
  const orient = page.lineOrient;
  const nAll = text.length;
  const PW = page.w;
  const PH = page.h;
  const keep = scratch.keep;
  const hash = scratch.hash;
  const next = scratch.next;
  const head = scratch.head;
  let tsize = 1;
  while (tsize < 2 * nAll) tsize <<= 1;
  head.fill(-1, 0, tsize);
  const tmask = tsize - 1;
  let budget = 32 * nAll + 256;
  let dropped = 0;
  for (let j = 0; j < nAll && budget >= 0; j++) {
    const t = text[j];
    const L = t.length;
    let h = 0x811c9dc5;
    for (let k = 0; k < L; k++) h = Math.imul(h ^ foldCase(t.charCodeAt(k)), 16777619);
    h = (h ^ (h >>> 20)) & 0xfffff;
    hash[j] = h;
    keep[j] = 1;
    const slot = h & tmask;
    const first = head[slot];
    const Lj = box[4 * j]; const Tj = box[4 * j + 1]; const Rj = box[4 * j + 2]; const Bj = box[4 * j + 3];
    const aj = (Rj - Lj) * (Bj - Tj);
    for (let i = first; i >= 0; i = next[i]) {
      if (--budget < 0) break;
      if (hash[i] !== h) continue;
      const Li = box[4 * i]; const Ti = box[4 * i + 1]; const Ri = box[4 * i + 2]; const Bi = box[4 * i + 3];
      const ox = (Ri < Rj ? Ri : Rj) - (Li > Lj ? Li : Lj);
      const oy = (Bi < Bj ? Bi : Bj) - (Ti > Tj ? Ti : Tj);
      if (!(ox > 0 && oy > 0)) continue;
      const ai = (Ri - Li) * (Bi - Ti);
      if (ox * oy > 0.5 * (ai < aj ? ai : aj) && sameFolded(text[i], t)) {
        keep[j] = 0;
        dropped++;
        break;
      }
    }
    next[j] = first;
    head[slot] = j;
  }
  // Repeated leader tokens can exhaust the hash-chain probe budget, so fall back to an equivalent sweep sorted by hash and left edge.
  if (budget < 0) {
    // Pack the 20-bit hash, 14-bit clamped left edge, and 19-bit word index into 53 bits so Float64 sorting stays exact.
    const order = scratch.order;
    const ordH = scratch.ordH;
    const ordI = scratch.ordI;
    for (let i = 0; i < nAll; i++) {
      const t = text[i];
      const L = t.length;
      let h = 0x811c9dc5;
      for (let k = 0; k < L; k++) h = Math.imul(h ^ foldCase(t.charCodeAt(k)), 16777619);
      h = (h ^ (h >>> 20)) & 0xfffff;
      hash[i] = h;
      let lk = Math.floor(box[4 * i] + LEFT_OFFSET);
      if (lk < 0) lk = 0;
      else if (lk > 16383) lk = 16383;
      order[i] = h * 8589934592 + lk * 524288 + i;
      keep[i] = 1;
    }
    const ord = order.subarray(0, nAll).sort();
    for (let x = 0; x < nAll; x++) {
      const v = ord[x];
      ordH[x] = Math.floor(v / 8589934592);
      ordI[x] = v % 524288;
    }
    dropped = 0;
    for (let a = 0; a < nAll;) {
      const h = ordH[a];
      let b = a + 1;
      while (b < nAll && ordH[b] === h) b++;
      for (let x = a; x < b - 1; x++) {
        const i = ordI[x];
        const Li = box[4 * i]; const Ti = box[4 * i + 1]; const Ri = box[4 * i + 2]; const Bi = box[4 * i + 3];
        const ai = (Ri - Li) * (Bi - Ti);
        for (let y = x + 1; y < b; y++) {
          const j = ordI[y];
          const Lj = box[4 * j];
          if (Lj >= Ri && Lj + LEFT_OFFSET <= 16383) break;
          const Tj = box[4 * j + 1]; const Rj = box[4 * j + 2]; const Bj = box[4 * j + 3];
          const ox = (Ri < Rj ? Ri : Rj) - (Li > Lj ? Li : Lj);
          const oy = (Bi < Bj ? Bi : Bj) - (Ti > Tj ? Ti : Tj);
          if (!(ox > 0 && oy > 0)) continue;
          const aj = (Rj - Lj) * (Bj - Tj);
          if (ox * oy > 0.5 * (ai < aj ? ai : aj) && sameFolded(text[i], text[j])) {
            const later = i > j ? i : j;
            if (keep[later]) {
              keep[later] = 0;
              dropped++;
            }
          }
        }
      }
      a = b;
    }
  }
  const n = nAll - dropped;
  const ptPerPx = page.widthPt > 0 ? page.widthPt / PW : 72 / 300;
  const lineIdx = scratch.lineIdx;
  let oneLetter = 0;
  let tiny = 0;
  let lines = 0;
  let over = 0;
  for (let a = 0; a < nAll;) {
    const l = line[a];
    let b = a + 1;
    while (b < nAll && line[b] === l) b++;
    let m = 0;
    for (let i = a; i < b; i++) if (keep[i]) lineIdx[m++] = i;
    a = b;
    if (m === 0) continue;
    lines++;
    const o = orient[l] || 0;
    const fw = (o & 1) ? PH : PW;
    const fh = (o & 1) ? PW : PH;
    let eL = Infinity; let eT = Infinity; let eR = -Infinity; let eB = -Infinity;
    for (let q = 0; q < m; q++) {
      const i = lineIdx[q];
      const L = box[4 * i]; const T = box[4 * i + 1]; const R = box[4 * i + 2]; const B = box[4 * i + 3];
      const s = text[i];
      if (s.length === 1) {
        const c = s.charCodeAt(0);
        if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0xc0 && c <= 0x24f && c !== 0xd7 && c !== 0xf7) || (c >= 0x370 && c <= 0x4ff)) oneLetter++;
      }
      if ((B - T) * ptPerPx < TINY_PT) tiny++;
      if (L < eL) eL = L;
      if (T < eT) eT = T;
      if (R > eR) eR = R;
      if (B > eB) eB = B;
    }
    if (eR > fw + OVERSHOOT * fw || eL < 0 - OVERSHOOT * fw || eT < 0 - OVERSHOOT * fh || eB > fh + OVERSHOOT * fh) over++;
  }
  out['G1.oneLetterShare'] = oneLetter / n;
  out['G1.tinyTextRate'] = tiny / n;
  out['G1.overshootRate'] = over / lines;
}

/**
 * Computes `G4.negGapRate` and `G4.wordsPerLineLen` over non-duplicate lines.
 * @param {OcrLayerPageInput} page
 * @param {object} scratch
 * @param {Object<string, ?number>} out
 */
function lineColumns(page, scratch, out) {
  const text = page.text;
  const box = page.box;
  const line = page.line;
  const lineBox = page.lineBox;
  const orient = page.lineOrient;
  const nw = text.length;
  const nl = lineBox.length >> 2;
  const lineStart = scratch.lineStart;
  const lineCount = scratch.lineCount;
  const sorted = scratch.sorted;
  const sortKey = scratch.sortKey;
  const droppedLine = scratch.droppedLine;
  const codeStart = scratch.codeStart;
  const codeLen = scratch.codeLen;
  const codes = scratch.codes;
  const bigA = scratch.bigA;
  const bigB = scratch.bigB;
  for (let l = 0; l < nl; l++) lineCount[l] = 0;
  for (let i = 0; i < nw; i++) lineCount[line[i]]++;
  lineStart[0] = 0;
  let nSorted = 0;
  for (let l = 0; l < nl; l++) {
    lineStart[l + 1] = lineStart[l] + lineCount[l];
    droppedLine[l] = 0;
    codeStart[l] = -1;
    if (lineCount[l] === 0) continue;
    sortKey[l] = (orient[l] || 0) * 1e7 + lineBox[4 * l + 1];
    sorted[nSorted++] = l;
  }
  sorted.subarray(0, nSorted).sort((x, y) => sortKey[x] - sortKey[y]);
  let codeEnd = 0;
  for (let a = 0; a < nSorted; a++) {
    const i = sorted[a];
    const oi = orient[i] || 0;
    const il = lineBox[4 * i]; const it = lineBox[4 * i + 1]; const ir = lineBox[4 * i + 2]; const ib = lineBox[4 * i + 3];
    const wi = ir - il;
    const hi = ib - it;
    if (!(wi > 0 && hi > 0)) continue;
    for (let b = a + 1; b < nSorted; b++) {
      const j = sorted[b];
      if ((orient[j] || 0) !== oi || lineBox[4 * j + 1] >= ib) break;
      const jl = lineBox[4 * j]; const jt = lineBox[4 * j + 1]; const jr = lineBox[4 * j + 2]; const jb = lineBox[4 * j + 3];
      const wj = jr - jl;
      const hj = jb - jt;
      if (!(wj > 0 && hj > 0)) continue;
      const iy = Math.min(ib, jb) - Math.max(it, jt);
      const ix = Math.min(ir, jr) - Math.max(il, jl);
      if (!(iy > 0.5 * Math.min(hi, hj) && ix > 0.5 * Math.min(wi, wj))) continue;
      for (let side = 0; side < 2; side++) {
        const l = side === 0 ? i : j;
        if (codeStart[l] >= 0) continue;
        codeStart[l] = codeEnd;
        for (let w = lineStart[l]; w < lineStart[l + 1]; w++) {
          const s = text[w];
          for (let k = 0; k < s.length; k++) {
            const v = s.charCodeAt(k);
            if (v !== 32) codes[codeEnd++] = (v >= 65 && v <= 90) || (v >= 0xC0 && v <= 0xDE && v !== 0xD7) || (v >= 0x410 && v <= 0x42F) ? v + 32 : v;
          }
        }
        codeLen[l] = codeEnd - codeStart[l];
      }
      let a0 = codeStart[i];
      let la = codeLen[i];
      let b0 = codeStart[j];
      let lbn = codeLen[j];
      if (la > lbn) {
        const t0 = a0;
        a0 = b0;
        b0 = t0;
        const t1 = la;
        la = lbn;
        lbn = t1;
      }
      let same = false;
      if (la > 0) {
        if (la === lbn) {
          let k = 0;
          while (k < la && codes[a0 + k] === codes[b0 + k]) k++;
          same = k === la;
        }
        for (let s = 0; !same && la >= 4 && la < lbn && s + la <= lbn; s++) {
          let k = 0;
          while (k < la && codes[b0 + s + k] === codes[a0 + k]) k++;
          same = k === la;
        }
        if (!same && la >= 2) {
          const na = la - 1;
          const nb = lbn - 1;
          for (let k = 0; k < na; k++) bigA[k] = (codes[a0 + k] << 16) | codes[a0 + k + 1];
          for (let k = 0; k < nb; k++) bigB[k] = (codes[b0 + k] << 16) | codes[b0 + k + 1];
          bigA.subarray(0, na).sort();
          bigB.subarray(0, nb).sort();
          let p = 0;
          let q = 0;
          let common = 0;
          while (p < na && q < nb) {
            if (bigA[p] === bigB[q]) {
              common++;
              p++;
              q++;
            } else if (bigA[p] < bigB[q]) p++;
            else q++;
          }
          same = 2 * common >= 0.8 * (na + nb);
        }
      }
      if (same) droppedLine[i > j ? i : j] = 1;
    }
  }
  const wplBuf = scratch.wplBuf;
  let pairs = 0;
  let negPairs = 0;
  let nWpl = 0;
  for (let l = 0; l < nl; l++) {
    const s = lineStart[l];
    const m = lineCount[l];
    if (m === 0 || droppedLine[l] || m === 1) continue;
    const lh = Math.max(1, lineBox[4 * l + 3] - lineBox[4 * l + 1]);
    for (let i = s; i < s + m - 1; i++) {
      const gap = box[4 * (i + 1)] - box[4 * i + 2];
      pairs++;
      if (gap < -0.2 * lh) negPairs++;
    }
    if (m >= 4) {
      const widthInHeights = (lineBox[4 * l + 2] - lineBox[4 * l]) / lh;
      if (widthInHeights > 0) wplBuf[nWpl++] = m / widthInHeights;
    }
  }
  out['G4.negGapRate'] = pairs ? negPairs / pairs : 0;
  if (nWpl) {
    const sortedWpl = wplBuf.subarray(0, nWpl).sort();
    out['G4.wordsPerLineLen'] = nWpl % 2 ? sortedWpl[(nWpl - 1) >> 1] : (sortedWpl[nWpl / 2 - 1] + sortedWpl[nWpl / 2]) / 2;
  } else out['G4.wordsPerLineLen'] = null;
}

/**
 * Computes `G5b.leadSepRate`, `G5b.healthyMixShare`, and `D10.badNumPerWord`.
 * @param {OcrLayerPageInput} page
 * @param {OcrLayerTables['numbers']} nt
 * @param {object} scratch
 * @param {Object<string, ?number>} out
 */
function numberColumns(page, nt, scratch, out) {
  const text = page.text;
  const box = page.box;
  const line = page.line;
  const N = text.length;
  const CLS = nt.classOf;
  const UPC = nt.caseOf;
  const NZD = nt.noise;
  const NTRIM = nt.trim;
  const ZL = nt.zeroLike;
  const ZOL = nt.zeroLikeLetters;
  const ZOLT = nt.zeroLikeTail;
  const ROMAN = nt.roman;
  const BITS = scratch.bits;
  const NDIG = scratch.nDig;
  const DIFF = scratch.diff;
  const GAPL = scratch.gapL;
  let nNum = 0;
  let nDec2 = 0;
  let nLead = 0;
  let nCode = 0;
  let nMixed = 0;

  for (let i = 0; i < N; i++) {
    const t = text[i];
    const L = t.length;
    let cs = 0;
    let ce = L;
    while (cs < L) {
      const c = t.charCodeAt(cs);
      if (c >= SPARSE_LIMIT || (NTRIM[c] & 1) === 0) break;
      cs++;
    }
    while (ce > cs) {
      const c = t.charCodeAt(ce - 1);
      if (c >= SPARSE_LIMIT || (NTRIM[c] & 2) === 0) break;
      ce--;
    }
    let nD = 0;
    let nK = 0;
    let nL = 0;
    let nUp = 0;
    let nLow = 0;
    let nUpK = 0;
    let nCom = 0;
    let nPer = 0;
    let nSl = 0;
    let nCol = 0;
    let nDash = 0;
    let nCur = 0;
    let nPc = 0;
    let nHash = 0;
    let nOpen = 0;
    let nClose = 0;
    let nNoise = 0;
    let nPun = 0;
    let nOth = 0;
    let p1 = EDGE;
    let p2 = EDGE;
    let p3 = EDGE;
    let c1 = 0;
    let c2 = 0;
    let letIn = 0;
    let nzPend = 0;
    let nzAdj = 0;
    let dashRun = 0;
    let curDash = 0;
    let leadDash = 1;
    let brIn = 0;
    let gSep = 0;
    let gRun = 0;
    let gPrevRun = 0;
    let gPend = 0;
    let gPendDbl = 0;
    let badGrp = 0;
    let per3 = 0;
    let dbl = 0;
    let nComSep = 0;
    let nPerSep = 0;
    let maxRun = 0;
    let decRun = 0;
    let inDec = 0;
    let perBetween = 0;
    let lastDig = -1;
    let firstLet = -1;
    let letRuns = 0;
    let runS = -1;
    let runRoman = 1;
    let runZol = 0;
    let runsBracketed = 0;
    let runsOutline = 0;
    let suffixOk = 0;
    let dSep = 0;
    let dMixed = 0;
    let np = 0;
    let pa = 0;
    let pb = 0;
    let pc = 0;
    let pl = 0;
    let dOther = 0;
    for (let j = 0; j <= L; j++) {
      const c = j < L ? t.charCodeAt(j) : 0;
      const k = j < L ? CLS[c] : EDGE;
      const isLet = k === KL || k === N_LET;
      if (runS >= 0 && !isLet) {
        const lk = runS - 1 < cs ? EDGE : CLS[t.charCodeAt(runS - 1)];
        const rk = j >= ce ? EDGE : k;
        const len = j - runS;
        if (lk === OPEN && rk === CLOSE) runsBracketed++;
        if ((lk === EDGE || lk === PER) && (rk === EDGE || rk === PER) && (len === 1 || (runRoman && len <= 4))) runsOutline++;
        if (rk === EDGE && len <= 2 && !runZol && (lk === N_DIG || (lk === QUO && runS - 2 >= cs && CLS[t.charCodeAt(runS - 2)] === N_DIG))) suffixOk = 1;
        runS = -1;
      }
      if (j === L) break;
      if (k === N_DIG) {
        nD++;
        lastDig = j;
        pl++;
        if (inDec) decRun++;
        if (curDash >= 3 || (curDash >= 2 && leadDash)) dashRun = 1;
        curDash = 0;
        leadDash = 0;
        if (p1 === PER && p2 === N_DIG) perBetween = 1;
        if ((p1 === KL || p1 === N_LET) && (c1 | 32) !== 0x78 && (p1 === KL || UPC[c1] !== 1) && (p2 === N_DIG || ((p2 === COM || p2 === PER) && p3 === N_DIG))) letIn = 1;
        if ((p1 === COM || p1 === PER) && (p2 === KL || p2 === N_LET) && p3 === N_DIG && (c2 | 32) !== 0x78 && (p2 === KL || UPC[c2] !== 1)) letIn = 1;
        if (nzPend) nzAdj = 1;
        if ((p1 === OPEN || p1 === CLOSE) && (p2 === N_DIG || (p1 === CLOSE && p2 === EDGE))) brIn = 1;
        if (gPend !== 0) {
          if (gSep === COM && gPrevRun !== 3) badGrp = 1;
          else if (gSep === PER && gPrevRun === 3) per3 = 1;
          else if (gSep === 0 && gPend === COM && gPrevRun > 3) badGrp = 1;
          if (gPrevRun > maxRun) maxRun = gPrevRun;
          if (gPend === COM) nComSep++;
          else nPerSep++;
          if (gPendDbl) dbl = 1;
          gSep = gPend;
          gPend = 0;
          gPendDbl = 0;
          gRun = 0;
        } else if (p1 !== N_DIG) {
          gSep = 0;
          gRun = 0;
        }
        gRun++;
      } else {
        if (p1 === N_DIG && k !== COM && k !== PER) {
          if (gSep === COM && gRun !== 3) badGrp = 1;
          if (gRun > maxRun) maxRun = gRun;
          gSep = 0;
          gRun = 0;
        }
        if (k === COM || k === PER) {
          if (p1 === N_DIG) {
            gPrevRun = gRun;
            gPend = k;
          } else if (gPend !== 0 && (p1 === COM || p1 === PER)) gPendDbl = 1;
          else gPend = 0;
        } else if (gPend !== 0) {
          if (gSep === COM && gPrevRun !== 3) badGrp = 1;
          gPend = 0;
          gPendDbl = 0;
          gSep = 0;
        }
        if (isLet) {
          if (runS < 0) {
            runS = j;
            runRoman = 1;
            runZol = 0;
            letRuns++;
          }
          if (c >= SPARSE_LIMIT || ROMAN[c] !== 1) runRoman = 0;
          if (c < SPARSE_LIMIT && ZOL[c] === 1) runZol = 1;
          if (k === KL) nK++;
          else nL++;
          if (firstLet < 0) firstLet = j;
          const u = UPC[c];
          if (u === 1) {
            nUp++;
            if (k === KL) nUpK++;
          } else if (u === 2) nLow++;
          dOther = 1;
          inDec = 0;
        } else if (k === COM || k === PER) {
          if (k === COM) {
            nCom++;
            inDec = 0;
          } else {
            nPer++;
            decRun = 0;
            inDec = 1;
          }
          dOther = 1;
        } else {
          inDec = 0;
          if (k === SL || k === DASH) {
            if (k === SL) nSl++;
            else nDash++;
            if (dSep === 0) dSep = c;
            else if (dSep !== c) dMixed = 1;
            if (np === 0) pa = pl;
            else if (np === 1) pb = pl;
            else if (np === 2) pc = pl;
            np++;
            pl = 0;
          } else if (k === COL) {
            nCol++;
            dOther = 1;
          } else if (k === CUR) {
            nCur++;
            dOther = 1;
          } else if (k === PCT) {
            nPc++;
            dOther = 1;
          } else if (k === HASH) {
            nHash++;
            dOther = 1;
          } else if (k === OPEN) nOpen++;
          else if (k === CLOSE) nClose++;
          else if (k === NZ) {
            nNoise++;
            dOther = 1;
          } else if (k === PUN) {
            nPun++;
            dOther = 1;
          } else if (k !== QUO) {
            nOth++;
            dOther = 1;
          }
        }
        if (k === DASH || c === 0x5f) curDash++;
        else {
          curDash = 0;
          leadDash = 0;
        }
      }
      if (c < SPARSE_LIMIT && NZD[c] === 1) nzPend = p1 === N_DIG || ((p1 === COM || p1 === PER) && p2 === N_DIG) ? 1 : 0;
      else if (k !== N_DIG && !(k === COM || k === PER)) nzPend = 0;
      if (k === N_DIG && c1 < SPARSE_LIMIT && NZD[c1] === 1 && (p2 === N_DIG || p2 === COM || p2 === PER)) nzAdj = 1;
      p3 = p2;
      p2 = p1;
      p1 = k;
      c2 = c1;
      c1 = c;
    }
    if (p1 === N_DIG) {
      if (gSep === COM && gRun !== 3) badGrp = 1;
      if (gRun > maxRun) maxRun = gRun;
    }
    const letters = nK + nL;

    if (letters > 0 && (nD > 0 || nCur + nPc + nHash + nNoise + nPun + nOth + nCol + nSl > 0)) {
      nMixed++;
      let healthy = 0;
      if (nNoise === 0 && nOth === 0) {
        const e1 = t.charCodeAt(ce - 1);
        const tailZeroLike = e1 < SPARSE_LIMIT && ZOLT[e1] === 1;
        if (nLow === 0 && nUp - nUpK >= 1 && (nD > 0 || nSl + nDash + nHash + nPun > 0)) healthy = 1;
        else if (nD > 0 && letRuns === 1 && firstLet > lastDig && ce > cs && (CLS[e1] === N_LET || CLS[e1] === KL)
          && letters <= 3 && nLow === letters && (letters > 1 || !tailZeroLike)) healthy = 1;
        else if (nD > 0 && letRuns === 1 && letters === 3 && lastDig > firstLet && UPC[t.charCodeAt(firstLet)] === 1 && nLow === 2 && (nDash === 2 || nSl === 2)) healthy = 1;
        else if (nD === 0 && letRuns === 1 && ce > cs && ((nPc === 1 && CLS[t.charCodeAt(ce - 1)] === PCT)
          || ((nHash === 1 || nCur === 1) && (CLS[t.charCodeAt(cs)] === HASH || CLS[t.charCodeAt(cs)] === CUR)))) healthy = 1;
      }
      if (healthy) nCode++;
    }

    let centsK = 0;
    if (nD === 0 && nL === 0 && nK >= 2 && nNoise === 0 && nSl + nCol + nPun + nOth === 0) {
      let e = L;
      while (e > 0 && (CLS[t.charCodeAt(e - 1)] === CLOSE || CLS[t.charCodeAt(e - 1)] === QUO)) e--;
      if (e >= 3) {
        const s = CLS[t.charCodeAt(e - 3)];
        const x = t.charCodeAt(e - 2);
        const y = t.charCodeAt(e - 1);
        if ((s === COM || s === PER) && x < 128 && y < 128 && ZL[x] === 1 && ZL[y] === 1) centsK = 1;
      }
    }
    if (nD === 0 && nL === 0 && nK >= 2 && ce - cs === nK && nNoise === 0) {
      let z = 1;
      for (let j = cs; j < ce; j++) {
        const x = t.charCodeAt(j);
        if (x !== 0x4f && x !== 0x6f && x !== 0x51) {
          z = 0;
          break;
        }
      }
      if (z) centsK = 1;
    }
    const numeric = centsK === 1 || (nD >= 1 && letters <= 3 && (nD >= letters || nL === 0));
    BITS[i] = 0;
    DIFF[i] = 0;
    NDIG[i] = 0;
    if (!numeric) continue;
    nNum++;
    let bits = B_NUM;
    const digOnly = nD === L;
    if (digOnly) bits |= B_DIGONLY;
    const last = t.charCodeAt(L - 1);
    const kl = CLS[last];
    if (kl === N_DIG) bits |= B_ENDDIG;
    if (kl === PER || kl === SL || kl === COL) bits |= B_ENDSEP;
    if (kl === COM) bits |= B_ENDCOM;
    const k0 = CLS[t.charCodeAt(0)];
    if (k0 === COM || k0 === PER || k0 === SL || k0 === COL) bits |= B_STARTSEP;
    if (nPer > 0) bits |= B_PER;
    if (k0 === OPEN || t.charCodeAt(0) === 0xb1 || t.charCodeAt(0) === 0x2b) bits |= B_OPENS;
    if (kl === CLOSE || kl === PCT || kl === COL) bits |= B_CLOSES;
    NDIG[i] = nD > 255 ? 255 : nD;
    let d = nOpen - nClose;
    if (d === -1 && nOpen === 0 && kl === CLOSE && L >= 2 && L <= 4 && nD === L - 1) d = 0;
    if (kl === OPEN && L >= 2 && CLS[t.charCodeAt(L - 2)] === N_DIG) brIn = 1;
    DIFF[i] = brIn && nOpen !== nClose ? 127 : d > 126 ? 126 : d < -127 ? -127 : d;

    let look = 0;
    if (centsK) look = 1;
    else if (nK >= 1 && nL === 0) {
      let exempt = 0;
      const coreLen = ce - cs;
      const kj = coreLen > letters ? CLS[t.charCodeAt(cs + letters)] : EDGE;
      const joinedLen = letters + 1 + nD + nSl + nDash + nCom + nPer - (kj === DASH ? 1 : 0) - (kj === PER ? 1 : 0);
      if (letRuns === 1 && firstLet === cs && nLow === 0 && letters <= 3 && coreLen === letters + nD) exempt = 1;
      else if (letRuns === 1 && firstLet === cs && nLow === 0 && (letters === 1 || nD >= 3) && (kj === DASH || kj === PER)
        && coreLen === joinedLen && nCur + nPc + nHash + nCol + nNoise + nPun + nOth === 0) exempt = 1;
      else if (letRuns === 1 && nLow === 0 && letters <= 2 && firstLet === ce - letters && ce - letters - 2 >= cs
        && CLS[t.charCodeAt(ce - letters - 1)] === DASH && CLS[t.charCodeAt(ce - letters - 2)] === N_DIG) exempt = 1;
      else if (letRuns === 1 && suffixOk && firstLet > lastDig) exempt = 1;
      else if (runsBracketed === letRuns) exempt = 1;
      else if (runsOutline === letRuns && nD > 0) exempt = 1;
      if (!exempt) look = 1;
    }
    const letInNum = letIn && letters > 0 && nD >= 2 * letters ? 1 : 0;
    const almost = look | letInNum;

    if (badGrp && ((nComSep >= 2 && maxRun <= 2 && nPerSep === 0) || t.charCodeAt(0) === 0x5b)) badGrp = 0;
    if (per3 && nPerSep === 3 && nComSep === 0 && maxRun <= 3 && letters === 0) per3 = 0;
    const grp = badGrp | per3 | dbl;
    let date = 0;
    if (!dMixed && np > 0 && letters === 0) {
      const clean = !dOther || (nCom + nPer <= 1 && (kl === COM || kl === PER) && nCol + nCur + nPc + nHash + nNoise + nPun + nOth === 0);
      if (clean) {
        if (np === 1) pb = pl;
        else if (np === 2) pc = pl;
        const parts = np + 1;
        if (dSep === 0x2f) {
          if (parts === 2) date = pa >= 5 || pb >= 5 || (pa === 3 && pb === 4) ? 1 : 0;
          else if (parts === 3) date = pa === 0 || pb === 0 || pa > 2 || pb > 2 || !(pc === 2 || pc === 4) ? 1 : 0;
          else date = 1;
        } else if (parts === 3 && pa === 4 && pb === 2 && pc > 2) date = 1;
      }
    }
    if (nSl >= 2 && perBetween && letters === 0) date = 1;
    // Flag malformed yyyy-mm-ddd dates with three or more digits in the day field.
    if (ce - cs >= 11 && CLS[t.charCodeAt(cs + 4)] === DASH && CLS[t.charCodeAt(cs + 7)] === DASH) {
      let ok = 1;
      for (let q = 0; q < ISO_DIGITS.length; q++) {
        if (CLS[t.charCodeAt(cs + ISO_DIGITS[q])] !== N_DIG) {
          ok = 0;
          break;
        }
      }
      if (ok) date = 1;
    }
    let pct = 0;
    let e = L - 1;
    while (e > 0 && (CLS[t.charCodeAt(e)] === COM || CLS[t.charCodeAt(e)] === PER || CLS[t.charCodeAt(e)] === CLOSE)) e--;
    const x = t.charCodeAt(e);
    if (x === 0x74 && e >= 1 && CLS[t.charCodeAt(e - 1)] === N_DIG && letters === 1) pct = 1;
    else if (x === 0x6f && e >= 2 && t.charCodeAt(e - 1) === 0x2f) {
      const b = t.charCodeAt(e - 2);
      if (CLS[b] === N_DIG || CLS[b] === QUO || b === 0xb0 || b === 0x6f) pct = 1;
    }
    const lead = (k0 === COM || k0 === SL || k0 === COL) && L > 1 && CLS[t.charCodeAt(1)] === N_DIG ? 1 : 0;
    nLead += lead;
    const mal = grp | nzAdj | dashRun | date | pct | lead;
    if (almost | mal) bits |= B_FLAG;
    BITS[i] = bits;
    if (decRun === 2 && kl === N_DIG && letters === 0 && !(almost | mal)) nDec2++;
  }

  for (let i = 0; i < N; i++) {
    if (i === 0 || line[i - 1] !== line[i]) {
      GAPL[i] = Infinity;
      continue;
    }
    const h = Math.max(box[4 * i + 3] - box[4 * i + 1], box[4 * i - 1] - box[4 * i - 3]);
    GAPL[i] = h > 0 ? (box[4 * i] - box[4 * i - 2]) / h : Infinity;
  }
  let nCents = 0;
  for (let i = 0; i < N; i++) {
    const b = BITS[i];
    if ((b & B_NUM) === 0) continue;
    const gl = GAPL[i];
    const gr = i + 1 < N ? GAPL[i + 1] : Infinity;
    if (DIFF[i] === 127 || (DIFF[i] !== 0 && gl >= CELLGAP && gr >= CELLGAP)) BITS[i] = b | B_FLAG;
    if (i + 1 >= N || line[i + 1] !== line[i]) continue;
    const b2 = BITS[i + 1];
    if ((b2 & B_NUM) === 0) continue;
    if (!(gr >= OVERLAP) || gr >= N_TIGHT || (b2 & B_OPENS) !== 0 || (b & B_CLOSES) !== 0) continue;
    const micro = gr < MICRO;
    const len1 = text[i].length;
    const len2 = text[i + 1].length;
    const short1 = (b & B_DIGONLY) !== 0 && len1 <= 2;
    const short2 = (b2 & B_DIGONLY) !== 0 && len2 <= 2;
    const t2 = text[i + 1];
    const sepSplit = (micro && (((b & B_ENDSEP) !== 0 && CLS[t2.charCodeAt(0)] === N_DIG) || (b2 & B_STARTSEP) !== 0 || ((b & B_ENDCOM) !== 0 && (b2 & B_DIGONLY) !== 0 && len2 === 3)))
      || (len2 === 3 && t2.charCodeAt(0) === 0x2e && CLS[t2.charCodeAt(1)] === N_DIG && CLS[t2.charCodeAt(2)] === N_DIG && (b & B_ENDDIG) !== 0 && (b & B_PER) === 0);
    const fragBeside = (b & B_ENDCOM) === 0 && ((short1 && !short2 && NDIG[i + 1] >= 3) || (short2 && !short1 && NDIG[i] >= 3) || (micro && (short1 || short2)));
    if ((b2 & B_DIGONLY) !== 0 && len2 === 2 && (b & B_ENDDIG) !== 0 && (b & B_PER) === 0) {
      nCents++;
      BITS[i] |= B_CENTS;
    } else if (sepSplit || fragBeside) {
      BITS[i] |= B_FLAG;
      BITS[i + 1] |= B_FLAG;
    }
  }
  // Adjacent integer and two-digit tokens are normal in two-column ledgers, so flag them as dropped-decimal errors only when explicit .dd amounts are at least as common.
  if (nDec2 >= nCents && nCents > 0) {
    for (let i = 0; i + 1 < N; i++) {
      if ((BITS[i] & B_CENTS) !== 0) {
        BITS[i] |= B_FLAG;
        BITS[i + 1] |= B_FLAG;
      }
    }
  }

  let nFlagged = 0;
  for (let i = 0; i < N; i++) if ((BITS[i] & (B_NUM | B_FLAG)) === (B_NUM | B_FLAG)) nFlagged++;
  out['G5b.leadSepRate'] = nNum < MIN_NUM ? null : nLead / nNum;
  out['G5b.healthyMixShare'] = nMixed < 5 ? null : nCode / nMixed;
  out['D10.badNumPerWord'] = N < MIN_TOK ? null : nNum / N - (nNum - nFlagged) / N;
}

/**
 * Computes `K2.oneLinePar` and `K2.bodyLines` and records the page's table-word counts for document pooling.
 * @param {OcrLayerPageInput} page
 * @param {object} scratch
 * @param {Array<?{words: number, inTables: number, tableShare: number}>} records
 * @param {Object<string, ?number>} out
 */
function structureColumns(page, scratch, records, out) {
  const r = page.k2;
  if (!r) {
    out['K2.oneLinePar'] = null;
    out['K2.bodyLines'] = null;
    out['K2.tableLike'] = null;
    records.push(null);
    return;
  }
  const nWords = page.text.length;
  let inTables = 0;
  for (const t of r.tables) inTables += t.nKeptIn;
  const linePar = r.linePar;
  const parBody = r.parBody;
  const nL = linePar.length;
  const nP = parBody.length;
  const kept = scratch.parKept;
  for (let i = 0; i < nP; i++) kept[i] = 0;
  for (let l = 0; l < nL; l++) {
    const pi = linePar[l];
    if (pi >= 0) kept[pi]++;
  }
  let oneLine = 0;
  let body = 0;
  for (let l = 0; l < nL; l++) {
    const pi = linePar[l];
    if (pi < 0) continue;
    if (kept[pi] === 1) oneLine++;
    if (parBody[pi]) body++;
  }
  out['K2.oneLinePar'] = nL ? oneLine / nL : null;
  out['K2.bodyLines'] = nL ? body / nL : null;
  records.push({ words: nWords, inTables, tableShare: nWords ? Math.min(1, inTables / nWords) : 0 });
}

/**
 * Folds `str[from..to)` into `out`.
 * @param {OcrLayerTables['words']} words
 * @param {string} str
 * @param {number} from
 * @param {number} to
 * @param {Uint16Array} out
 * @returns {number} Folded length, or `-1` if it exceeds `CAP`.
 */
function foldInto(words, str, from, to, out) {
  const fold = words.fold;
  let n = 0;
  for (let k = from; k < to; k++) {
    const c = str.charCodeAt(k);
    const f = fold.get(c);
    if (f === undefined) {
      if (n >= CAP) return -1;
      out[n++] = c;
      continue;
    }
    if (n + f.length > CAP) return -1;
    for (let q = 0; q < f.length; q++) out[n++] = f.charCodeAt(q);
  }
  return n;
}

/**
 * Whether the code units b[s..e), lowercased, are a key of the word list.
 * @param {OcrLayerTables['words']} words
 * @param {Uint16Array} b
 * @param {number} s
 * @param {number} e
 */
function isListed(words, b, s, e) {
  const lower = words.lower;
  for (let k = s; k < e; k++) KB[k] = lower[b[k]];
  return hasKey(words, KB, s, e);
}

/**
 * Classifies a punctuation-trimmed token core `b[s..e)` for out-of-dictionary scoring.
 * @param {OcrLayerTables['words']} words
 * @param {Uint16Array} b
 * @param {number} s
 * @param {number} e
 * @param {boolean} dotAfter - Whether a period immediately follows the core.
 * @returns {number}
 */
function judge(words, b, s, e, dotAfter) {
  const CL = words.classOf;
  const LO = words.lower;
  let letters = 0;
  let digits = 0;
  let apos = 0;
  let seps = 0;
  let other = 0;
  let dots = 0;
  let firstLetter = -1;
  for (let k = s; k < e; k++) {
    const t = CL[b[k]];
    if (t === W_LETTER) {
      if (firstLetter < 0) firstLetter = k;
      letters++;
    } else if (t === W_DIGIT) digits++;
    else if (t === W_APOS) apos++;
    else if (t === W_SEP) seps++;
    else {
      other++;
      if (b[k] === 46) dots++;
    }
  }
  if (letters === 0) return digits > 0 ? J_NUMBER : J_NONE;
  if (digits > 0 && firstLetter > s) {
    let p = firstLetter - 1;
    const ap = CL[b[p]] === W_APOS;
    if (ap) p--;
    if (p >= s && CL[b[p]] === W_DIGIT) {
      const n = e - firstLetter;
      const c0 = LO[b[firstLetter]];
      const c1 = n > 1 ? LO[b[firstLetter + 1]] : 0;
      const plural = n === 1 && c0 === 115;
      const ordinal = n === 2 && ((c0 === 115 && c1 === 116) || (c0 === 110 && c1 === 100) || (c0 === 114 && c1 === 100) || (c0 === 116 && c1 === 104));
      if (ap ? plural : (n === 1 && (c0 === 100 || c0 === 115)) || ordinal) return J_NUMBER;
    }
  }
  if (seps > 0) {
    let ps = s;
    let unk = false;
    for (let k = s; k <= e; k++) {
      if (k < e && CL[b[k]] !== W_SEP) continue;
      let a = ps;
      let z = k;
      ps = k + 1;
      while (a < z && CL[b[a]] !== W_LETTER && CL[b[a]] !== W_DIGIT) a++;
      while (z > a && CL[b[z - 1]] !== W_LETTER && CL[b[z - 1]] !== W_DIGIT) z--;
      if (z === a || (z - a === 1 && CL[b[a]] === W_LETTER)) continue;
      const r = judge(words, b, a, z, z < k && b[z] === 46);
      if (r === J_IMPL || r === J_MIXED) return r;
      if (r === J_UNK) unk = true;
    }
    return unk ? J_UNK : J_PLAUS;
  }
  if (dots > 0 && other === dots && digits === 0 && apos === 0) {
    let rl = 0;
    for (let k = s; k < e; k++) {
      if (b[k] !== 46) {
        rl++;
        continue;
      }
      if (rl === 0 || rl > 3) {
        rl = 0;
        break;
      }
      rl = 0;
    }
    if (rl >= 1 && rl <= 3) return J_ASIDE;
  }
  if (digits > 0 || other > 0) return J_MIXED;
  if (letters === 1) {
    const c = b[s];
    if (c === 97 || c === 65 || c === 73) return J_PLAUS;
    return dotAfter ? J_ASIDE : J_IMPL;
  }
  if (isListed(words, b, s, e)) return J_PLAUS;
  let ce = e;
  if (e - s > 2 && LO[b[e - 1]] === 115 && b[e - 2] === 39) {
    if (isListed(words, b, s, e - 2)) return J_PLAUS;
    ce = e - 2;
  }
  if (ce - s >= 2 && ce - s <= 6) {
    let k = s;
    while (k < ce && CL[b[k]] === W_LETTER && LO[b[k]] !== b[k]) k++;
    if (k === ce) return J_ASIDE;
  }
  if (dotAfter && apos === 0 && letters <= 3) return J_ASIDE;
  if (ce - s >= 4) {
    let k = s;
    while (k < ce && LO[b[k]] >= 97 && LO[b[k]] <= 122) k++;
    if (k === ce) return J_UNK;
  }
  return J_IMPL;
}

/**
 * Computes `E12.oodLowerRateTf`, the share of judged tokens missing from the word list that do not have capitalized-name shape.
 * @param {OcrLayerPageInput} page
 * @param {OcrLayerTables['words']} words
 * @param {Object<string, ?number>} out
 */
function wordColumns(page, words, out) {
  const text = page.text;
  const line = page.line;
  const nw = text.length;
  const WC = words.classOf;
  const LO = words.lower;
  let nTok = 0;
  let nOut = 0;
  let nCap = 0;
  for (let i = 0; i < nw; i++) {
    const t = text[i];
    const L = t.length;
    const len = foldInto(words, t, 0, L, WBUF);
    let r;
    let cb = null;
    let cs = 0;
    let ce = 0;
    let rescued = false;
    if (len < 0) {
      r = J_NONE;
      for (let k = 0; k < L; k++) {
        const c = WC[t.charCodeAt(k)];
        if (c === W_LETTER) {
          r = J_IMPL;
          break;
        }
        if (c === W_DIGIT) r = J_NUMBER;
      }
    } else {
      let a = 0;
      while (a < len && WC[WBUF[a]] !== W_LETTER && WC[WBUF[a]] !== W_DIGIT) a++;
      if (a === len) continue;
      let z = len;
      while (WC[WBUF[z - 1]] !== W_LETTER && WC[WBUF[z - 1]] !== W_DIGIT) z--;
      if (z < len && WBUF[z] === 45 && WC[WBUF[z - 1]] === W_LETTER && (i + 1 >= nw || line[i + 1] !== line[i])) {
        let a2 = 0;
        let z2 = 0;
        const len2 = i + 1 < nw ? foldInto(words, text[i + 1], 0, text[i + 1].length, WBUF2) : -1;
        if (len2 > 0) {
          while (a2 < len2 && WC[WBUF2[a2]] !== W_LETTER && WC[WBUF2[a2]] !== W_DIGIT) a2++;
          if (a2 < len2 && WC[WBUF2[a2]] === W_LETTER) {
            z2 = len2;
            while (WC[WBUF2[z2 - 1]] !== W_LETTER && WC[WBUF2[z2 - 1]] !== W_DIGIT) z2--;
          }
        }
        if (z2 > 0) {
          let jl = 0;
          for (let k = a; k < z; k++) JBUF[jl++] = WBUF[k];
          for (let k = a2; k < z2; k++) JBUF[jl++] = WBUF2[k];
          const dot2 = z2 < len2 && WBUF2[z2] === 46;
          r = judge(words, JBUF, 0, jl, dot2);
          cb = JBUF;
          cs = 0;
          ce = jl;
          if (r !== J_PLAUS) {
            const r1 = judge(words, WBUF, a, z, false);
            const r2 = judge(words, WBUF2, a2, z2, dot2);
            const ok1 = r1 === J_PLAUS || r1 === J_NUMBER || r1 === J_ASIDE;
            const ok2 = r2 === J_PLAUS || r2 === J_NUMBER || r2 === J_ASIDE;
            if (ok1 && ok2) {
              rescued = true;
              r = J_PLAUS;
            }
          }
          i++;
        } else {
          r = judge(words, WBUF, a, z, false);
          if (r === J_IMPL || r === J_MIXED) continue;
          cb = WBUF;
          cs = a;
          ce = z;
        }
      } else {
        r = judge(words, WBUF, a, z, z < len && WBUF[z] === 46);
        cb = WBUF;
        cs = a;
        ce = z;
      }
    }
    if (r !== J_PLAUS && r !== J_IMPL && r !== J_MIXED && r !== J_UNK) continue;
    nTok++;
    const loneListedLetter = r === J_IMPL && cb !== null && ce - cs === 1 && WC[cb[cs]] === W_LETTER && isListed(words, cb, cs, ce);
    if (!(rescued || r === J_UNK || r === J_MIXED || (r === J_IMPL && !loneListedLetter))) continue;
    nOut++;
    if (cb === null) continue;
    let stemEnd = ce;
    if (ce - cs > 2 && LO[cb[ce - 1]] === 115 && cb[ce - 2] === 39) stemEnd = ce - 2;
    if (stemEnd - cs < 4) continue;
    let lower = false;
    let k = cs;
    for (; k < stemEnd; k++) {
      const c = LO[cb[k]] - 96;
      if (c < 1 || c > 26) break;
      if (k > cs && cb[k] === LO[cb[k]]) lower = true;
    }
    if (k === stemEnd && lower && LO[cb[cs]] !== cb[cs]) nCap++;
  }
  out['E12.oodLowerRateTf'] = nTok >= 10 ? (nOut - nCap) / nTok : null;
}

/**
 * Computes per-page feature columns, document table share, and pooled adjusted log-odds score from extracted page inputs.
 * @param {OcrLayerPageInput[]} pages
 * @returns {Promise<{columns: Array<Object<string, ?number>>, score: number, tableShare: number, adjustedScore: number}>}
 */
export async function scoreOcrLayerPages(pages) {
  if (!ocrLayerQualityCache.tables) {
    const loading = loadTables();
    ocrLayerQualityCache.tables = loading;
    loading.catch(() => {
      if (ocrLayerQualityCache.tables === loading) ocrLayerQualityCache.tables = null;
    });
  }
  const tables = await ocrLayerQualityCache.tables;

  let maxWords = 1;
  let maxLines = 1;
  let maxChars = 1;
  let maxPars = 1;
  for (const page of pages) {
    maxWords = Math.max(maxWords, page.text.length);
    maxLines = Math.max(maxLines, page.lineBox.length >> 2);
    let chars = 0;
    for (const t of page.text) chars += t.length;
    maxChars = Math.max(maxChars, chars);
    if (page.k2) maxPars = Math.max(maxPars, page.k2.parBody.length);
  }
  let headSize = 1;
  while (headSize < 2 * maxWords) headSize <<= 1;
  const scratch = {
    keep: new Uint8Array(maxWords),
    hash: new Int32Array(maxWords),
    next: new Int32Array(maxWords),
    head: new Int32Array(headSize),
    lineIdx: new Int32Array(maxWords),
    order: new Float64Array(maxWords),
    ordH: new Int32Array(maxWords),
    ordI: new Int32Array(maxWords),
    lineStart: new Int32Array(maxLines + 1),
    lineCount: new Int32Array(maxLines),
    sorted: new Int32Array(maxLines),
    sortKey: new Float64Array(maxLines),
    droppedLine: new Uint8Array(maxLines),
    codeStart: new Int32Array(maxLines),
    codeLen: new Int32Array(maxLines),
    wplBuf: new Float64Array(maxLines),
    codes: new Uint16Array(maxChars),
    bigA: new Int32Array(maxChars),
    bigB: new Int32Array(maxChars),
    bits: new Uint16Array(maxWords),
    nDig: new Uint8Array(maxWords),
    diff: new Int8Array(maxWords),
    gapL: new Float32Array(maxWords),
    parKept: new Int32Array(maxPars),
  };

  /** @type {Array<Object<string, ?number>>} */
  const columns = [];
  /** @type {Array<?{words: number, inTables: number, tableShare: number}>} */
  const records = [];
  for (const page of pages) {
    /** @type {Object<string, ?number>} */
    const out = {};
    strictRate(page, tables.chars, out);
    boxColumns(page, scratch, out);
    lineColumns(page, scratch, out);
    numberColumns(page, tables.numbers, scratch, out);
    structureColumns(page, scratch, records, out);
    wordColumns(page, tables.words, out);
    columns.push(out);
  }
  let docWords = 0;
  let docWordsIn = 0;
  for (const rec of records) {
    if (!rec) continue;
    docWords += rec.words;
    docWordsIn += Math.min(rec.inTables, rec.words);
  }
  const docTableShare = docWords ? docWordsIn / docWords : null;
  const tableDoc = docTableShare === null ? 0 : Math.min(1, docTableShare / T_HALF);
  for (let p = 0; p < pages.length; p++) {
    const rec = records[p];
    if (rec) columns[p]['K2.tableLike'] = (1 - T_DOC_W) * Math.min(1, rec.tableShare / T_HALF) + T_DOC_W * tableDoc;
  }

  let scoreSum = 0;
  let wordSum = 0;
  let shareSum = 0;
  let shareWords = 0;
  for (let p = 0; p < pages.length; p++) {
    const out = columns[p];
    let s = INTERCEPT;
    for (const ramp of RAMPS) {
      const v = out[ramp.column];
      const x = typeof v === 'number' && Number.isFinite(v) ? Math.min(ramp.hi, Math.max(ramp.lo, v)) : ramp.missing;
      const edges = ramp.edges;
      for (let q = 0; q < ramp.beta.length; q++) {
        s += ramp.beta[q] * ((Math.min(Math.max(x, edges[q]), edges[q + 1]) - edges[q]) / (edges[q + 1] - edges[q]));
      }
    }
    const w = pages[p].text.length;
    scoreSum += s * w;
    wordSum += w;
    const r = out['K2.tableLike'];
    if (w > 0 && typeof r === 'number' && Number.isFinite(r)) {
      shareSum += w * r;
      shareWords += w;
    }
  }
  const score = wordSum ? scoreSum / wordSum : NaN;
  const tableShare = shareWords ? shareSum / shareWords : 0;
  return {
    columns, score, tableShare, adjustedScore: score - TABLE_SLOPE * tableShare,
  };
}

/**
 * Estimates the word accuracy of an imported PDF's invisible OCR text layer without running recognition.
 * Returns `'already-recognized'` once any other text layer has been added to the document.
 * @param {ScribeDoc} doc
 * @param {Object} [options]
 * @param {number} [options.minAccuracy=0.93] - Threshold below which `belowMinAccuracy` is true.
 * @returns {Promise<OcrLayerQuality>}
 */
export async function estimateOcrLayerQuality(doc, options = {}) {
  const minAccuracy = options.minAccuracy ?? DEFAULT_MIN_ACCURACY;
  await doc.textReady;
  if (doc._textMissing) throw new Error('The document could not be loaded, so its OCR layer was not estimated.');
  /** @type {OcrLayerQuality} */
  const result = {
    status: 'out-of-scope', estimatedAccuracy: null, belowMinAccuracy: null, pages: 0, words: 0, tableShare: null, adjustedScore: null,
  };
  if (!doc.inputData.pdfMode) return result;
  const pageCount = doc.inputData.pageCount;
  const stats = doc.inputData.pageStats;
  if (!stats || stats.length !== pageCount) {
    result.status = 'no-layer';
    return result;
  }
  // Do not replace with `mayHaveBakedText` from `ocrPageSelection.js`, which uses stricter thresholds than `RAMPS` and `ACCURACY_STEPS` were calibrated on.
  const inScope = [];
  for (let p = 0; p < pageCount; p++) {
    const ps = stats[p];
    if (!ps || !(ps.invisibleTextChars > 0)) continue;
    if (!((ps.largestImageFrac || 0) >= 0.02 || (ps.imageTextCandidates || 0) > 0 || (ps.pathTextCandidates || 0) >= 8)) continue;
    inScope.push(p);
  }
  result.pages = inScope.length;
  if (inScope.length === 0) return result;

  // Restoring a `.scribe` session beside its PDF skips PDF text extraction and loads the PDF's own layer under `'User Upload'` with `textSource === 'pdf'`.
  const store = doc.pageStore;
  const restoredNative = !store.has('pdf') && store.has('User Upload')
    && store.pageList('User Upload').every((page) => !page || page.lines.length === 0 || page.textSource === 'pdf');
  const layer = store.has('pdf') ? 'pdf' : (restoredNative ? 'User Upload' : null);
  if (layer === null) {
    result.status = 'no-layer';
    return result;
  }
  if (store.names.some((name) => name !== layer)) {
    result.status = 'already-recognized';
    return result;
  }

  /** @type {OcrLayerPageInput[]} */
  const inputs = [];
  let words = 0;
  for (const p of inScope) {
    const page = store.readOnlyPage(p, layer, false);
    if (!page) continue;
    let nAll = 0;
    let nVis = 0;
    for (const ln of page.lines) {
      for (const w of ln.words) {
        nAll++;
        if (w.style?.opacity !== 0) nVis++;
      }
    }
    const vis = new Float64Array(4 * nVis);
    let v = 0;
    for (const ln of page.lines) {
      for (const w of ln.words) {
        if (w.style?.opacity === 0) continue;
        vis[v++] = w.bbox.left;
        vis[v++] = w.bbox.top;
        vis[v++] = w.bbox.right;
        vis[v++] = w.bbox.bottom;
      }
    }
    /** @type {string[]} */
    const text = [];
    const box = new Float64Array(4 * nAll);
    const line = new Int32Array(nAll);
    const nLines = page.lines.length;
    const lineBox = new Float64Array(4 * nLines);
    const lineOrient = new Uint8Array(nLines);
    const linePar = new Int32Array(nLines);
    const pars = page.pars || [];
    const parIndex = new Map();
    for (let i = 0; i < pars.length; i++) parIndex.set(pars[i], i);
    let nl = 0;
    for (const ln of page.lines) {
      const before = text.length;
      for (const w of ln.words) {
        if (w.style?.opacity !== 0) continue;
        const b = w.bbox;
        let overVis = false;
        for (let k = 0; k < v && !overVis; k += 4) {
          const ox = Math.min(b.right, vis[k + 2]) - Math.max(b.left, vis[k]);
          const oy = Math.min(b.bottom, vis[k + 3]) - Math.max(b.top, vis[k + 1]);
          if (ox <= 0 || oy <= 0) continue;
          overVis = oy >= 0.3 * Math.min(b.bottom - b.top, vis[k + 3] - vis[k + 1]) && ox >= 0.2 * Math.min(b.right - b.left, vis[k + 2] - vis[k]);
        }
        if (overVis) continue;
        const i = text.length;
        text.push(w.text);
        box[4 * i] = b.left;
        box[4 * i + 1] = b.top;
        box[4 * i + 2] = b.right;
        box[4 * i + 3] = b.bottom;
        line[i] = nl;
      }
      if (text.length === before) continue;
      lineBox[4 * nl] = ln.bbox.left;
      lineBox[4 * nl + 1] = ln.bbox.top;
      lineBox[4 * nl + 2] = ln.bbox.right;
      lineBox[4 * nl + 3] = ln.bbox.bottom;
      lineOrient[nl] = ln.orientation || 0;
      linePar[nl] = ln.par ? (parIndex.has(ln.par) ? parIndex.get(ln.par) : -2) : -1;
      nl++;
    }
    const n = text.length;
    if (n === 0) continue;
    words += n;
    const tables = [];
    for (const t of doc.layoutDataTables.pages[p]?.tables || []) {
      if (!t.boxes || !t.boxes.length) continue;
      let l = Infinity;
      let tp = Infinity;
      let r = -Infinity;
      let bt = -Infinity;
      for (const col of t.boxes) {
        const c = col.coords;
        if (c.left < l) l = c.left;
        if (c.top < tp) tp = c.top;
        if (c.right > r) r = c.right;
        if (c.bottom > bt) bt = c.bottom;
      }
      let nKeptIn = 0;
      for (let i = 0; i < n; i++) {
        const cx = (box[4 * i] + box[4 * i + 2]) / 2;
        const cy = (box[4 * i + 1] + box[4 * i + 3]) / 2;
        if (cx >= l && cx <= r && cy >= tp && cy <= bt) nKeptIn++;
      }
      tables.push({ nKeptIn });
    }
    const parBody = new Uint8Array(pars.length);
    for (let i = 0; i < pars.length; i++) parBody[i] = pars[i].type === 'body' || pars[i].type === 'blockquote' ? 1 : 0;
    const ps = stats[p];
    inputs.push({
      w: page.dims.width,
      h: page.dims.height,
      widthPt: ps && ps.pageSize ? ps.pageSize[0] : null,
      text,
      box: box.subarray(0, 4 * n),
      line: line.subarray(0, n),
      lineBox: lineBox.subarray(0, 4 * nl),
      lineOrient: lineOrient.subarray(0, nl),
      k2: { tables, parBody, linePar: linePar.subarray(0, nl) },
    });
  }
  result.words = words;
  if (words < MIN_KEPT_WORDS) {
    result.status = 'too-little-text';
    return result;
  }

  // The script and language tests run before the tables are loaded, so a document that abstains never loads the word list.
  let letters = 0;
  let latin = 0;
  let alphabetic = 0;
  let english = 0;
  let foreign = 0;
  const distinct = new Set();
  for (const input of inputs) {
    for (const t of input.text) {
      for (const ch of t) {
        if (!LETTER_CHAR.test(ch)) continue;
        letters++;
        const c = ch.codePointAt(0) || 0;
        if (c < 0x2b0 || (c >= 0x1e00 && c <= 0x1eff) || (c >= 0xfb00 && c <= 0xfb06) || (c >= 0xff21 && c <= 0xff5a)) latin++;
      }
      const k = t.replace(TOKEN_EDGE, '').toLowerCase().replace(/[’‘ʼ]/g, '\'').replace(/[‐‑]/g, '-');
      if (!ALPHABETIC.test(k)) continue;
      alphabetic++;
      let w = k;
      if (!ENGLISH.has(w) && !FOREIGN.has(w) && w.includes('\'')) w = w.slice(0, w.indexOf('\'') + 1);
      if (ENGLISH.has(w)) {
        english++;
        continue;
      }
      if (w.replace(/'/g, '').length < 2 || !FOREIGN.has(w)) continue;
      foreign++;
      distinct.add(w);
    }
  }
  if (letters > 0 && (letters - latin) / letters >= MAX_NON_LATIN_SHARE) {
    result.status = 'unsupported-script';
    return result;
  }
  if (alphabetic >= MIN_ALPHABETIC_TOKENS && foreign / alphabetic >= MIN_FOREIGN_SHARE && foreign > FOREIGN_OVER_ENGLISH * english && distinct.size >= MIN_DISTINCT_FOREIGN) {
    result.status = 'not-english';
    return result;
  }

  const scored = await scoreOcrLayerPages(inputs);
  const x = scored.adjustedScore;
  let estimate = ACCURACY_STEPS[ACCURACY_STEPS.length - 1][1];
  if (x <= ACCURACY_MIDPOINTS[0]) estimate = ACCURACY_STEPS[0][1];
  else {
    for (let i = 1; i < ACCURACY_MIDPOINTS.length; i++) {
      if (x > ACCURACY_MIDPOINTS[i]) continue;
      const m0 = ACCURACY_MIDPOINTS[i - 1];
      const y0 = ACCURACY_STEPS[i - 1][1];
      estimate = y0 + (x - m0) / (ACCURACY_MIDPOINTS[i] - m0) * (ACCURACY_STEPS[i][1] - y0);
      break;
    }
  }
  result.status = 'scored';
  result.estimatedAccuracy = estimate;
  result.belowMinAccuracy = estimate < minAccuracy;
  result.tableShare = scored.tableShare;
  result.adjustedScore = x;
  return result;
}
