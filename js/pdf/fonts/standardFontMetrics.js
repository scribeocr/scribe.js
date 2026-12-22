import { dingbatsEncoding, symbolEncoding } from './standardEncodings.js';

// Helvetica  (charCode → width, WinAnsiEncoding, codes 32-255)
// Adobe WinAnsi (PDF spec Annex D.3) maps every otherwise-undefined slot in
// the 0x7F-0x9F range to the bullet glyph, so those slots get the bullet width
// (350 here) rather than 0.
const helvetica = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  // 127-143: bullet, Euro, bullet, quotesinglbase..OE, bullet, Zcaron, bullet
  350, 556, 350, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 350, 611, 350,
  // 144-159: bullet, quoteleft..oe, bullet, zcaron, Ydieresis
  350, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 350, 500, 667,
  // 160-175: nbsp, exclamdown..macron
  278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333,
  // 176-191: degree..questiondown
  400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  // 192-207: Agrave..Idieresis
  667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
  // 208-223: Eth..germandbls
  722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  // 224-239: agrave..idieresis
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278,
  // 240-255: eth..ydieresis
  556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

const helveticaBold = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  // 127-143
  350, 556, 350, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 350, 611, 350,
  // 144-159
  350, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 350, 500, 667,
  // 160-175
  278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333,
  // 176-191
  400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  // 192-207
  722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
  // 208-223
  722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  // 224-239
  556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278,
  // 240-255
  611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

const timesRoman = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
  // 127-143
  350, 500, 350, 333, 500, 444, 1000, 500, 500, 333, 1000, 556, 333, 889, 350, 611, 350,
  // 144-159
  350, 333, 333, 444, 444, 350, 500, 1000, 333, 980, 389, 333, 722, 350, 444, 722,
  // 160-175
  250, 333, 500, 500, 500, 500, 200, 500, 333, 760, 276, 500, 564, 333, 760, 333,
  // 176-191
  400, 564, 300, 300, 333, 500, 453, 250, 333, 300, 310, 500, 750, 750, 750, 444,
  // 192-207
  722, 722, 722, 722, 722, 722, 889, 667, 611, 611, 611, 611, 333, 333, 333, 333,
  // 208-223
  722, 722, 722, 722, 722, 722, 722, 564, 722, 722, 722, 722, 722, 722, 556, 500,
  // 224-239
  444, 444, 444, 444, 444, 444, 667, 444, 444, 444, 444, 444, 278, 278, 278, 278,
  // 240-255
  500, 500, 500, 500, 500, 500, 500, 564, 500, 500, 500, 500, 500, 500, 500, 500,
];

const timesBold = [
  250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
  611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
  333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
  556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
  // 127-143
  350, 500, 350, 333, 500, 500, 1000, 500, 500, 333, 1000, 556, 333, 1000, 350, 667, 350,
  // 144-159
  350, 333, 333, 500, 500, 350, 500, 1000, 333, 1000, 389, 333, 722, 350, 444, 722,
  // 160-175
  250, 333, 500, 500, 500, 500, 220, 500, 333, 747, 300, 500, 570, 333, 747, 333,
  // 176-191
  400, 570, 300, 300, 333, 556, 540, 250, 333, 300, 330, 500, 750, 750, 750, 500,
  // 192-207
  722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 389, 389, 389, 389,
  // 208-223
  722, 722, 778, 778, 778, 778, 778, 570, 778, 722, 722, 722, 722, 722, 611, 556,
  // 224-239
  500, 500, 500, 500, 500, 500, 722, 444, 444, 444, 444, 444, 278, 278, 278, 278,
  // 240-255
  500, 556, 500, 500, 500, 500, 500, 570, 500, 556, 556, 556, 556, 500, 556, 500,
];

const timesItalic = [
  250, 333, 420, 500, 500, 833, 778, 214, 333, 333, 500, 675, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 675, 675, 675, 500,
  920, 611, 611, 667, 722, 611, 611, 722, 722, 333, 444, 667, 556, 833, 667, 722,
  611, 722, 611, 500, 556, 722, 611, 833, 611, 556, 556, 389, 278, 389, 422, 500,
  333, 500, 500, 444, 500, 444, 278, 500, 500, 278, 278, 444, 278, 722, 500, 500,
  500, 500, 389, 389, 278, 500, 444, 667, 444, 444, 389, 400, 275, 400, 541,
  // 127-143
  350, 500, 350, 333, 500, 556, 889, 500, 500, 333, 1000, 500, 333, 944, 350, 556, 350,
  // 144-159
  350, 333, 333, 556, 556, 350, 500, 889, 333, 980, 389, 333, 667, 350, 389, 556,
  // 160-175
  250, 389, 500, 500, 500, 500, 275, 500, 333, 760, 276, 500, 675, 333, 760, 333,
  // 176-191
  400, 675, 300, 300, 333, 500, 523, 250, 333, 300, 310, 500, 750, 750, 750, 500,
  // 192-207
  611, 611, 611, 611, 611, 611, 889, 667, 611, 611, 611, 611, 333, 333, 333, 333,
  // 208-223
  722, 667, 722, 722, 722, 722, 722, 675, 722, 722, 722, 722, 722, 556, 611, 500,
  // 224-239
  500, 500, 500, 500, 500, 500, 667, 444, 444, 444, 444, 444, 278, 278, 278, 278,
  // 240-255
  500, 500, 500, 500, 500, 500, 500, 675, 500, 500, 500, 500, 500, 444, 500, 444,
];

const timesBoldItalic = [
  250, 389, 555, 500, 500, 833, 778, 278, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  832, 667, 667, 667, 722, 667, 667, 722, 778, 389, 500, 667, 611, 889, 722, 722,
  611, 722, 667, 556, 611, 722, 667, 889, 667, 611, 611, 333, 278, 333, 570, 500,
  333, 500, 500, 444, 500, 444, 333, 500, 556, 278, 278, 500, 278, 778, 556, 500,
  500, 500, 389, 389, 278, 556, 444, 667, 500, 444, 389, 348, 220, 348, 570,
  // 127-143
  350, 500, 350, 333, 500, 500, 1000, 500, 500, 333, 1000, 556, 333, 944, 350, 611, 350,
  // 144-159
  350, 333, 333, 500, 500, 350, 500, 1000, 333, 1000, 389, 333, 667, 350, 389, 611,
  // 160-175
  250, 389, 500, 500, 500, 500, 220, 500, 333, 747, 266, 500, 606, 333, 747, 333,
  // 176-191
  400, 570, 300, 300, 333, 576, 500, 250, 333, 300, 300, 500, 750, 750, 750, 500,
  // 192-207
  667, 667, 667, 667, 667, 667, 944, 667, 667, 667, 667, 667, 389, 389, 389, 389,
  // 208-223
  722, 722, 722, 722, 722, 722, 722, 570, 722, 722, 722, 722, 722, 611, 611, 500,
  // 224-239
  500, 500, 500, 500, 500, 500, 722, 444, 444, 444, 444, 444, 278, 278, 278, 278,
  // 240-255
  500, 556, 500, 500, 500, 500, 500, 570, 500, 556, 556, 556, 556, 444, 500, 444,
];

/**
 * Map from standard PDF font name to its charCode-indexed glyph width array.
 * Entries start at charCode 32, using WinAnsiEncoding (32-255) for the twelve text faces and built-in encodings (32-254) for Symbol and ZapfDingbats.
 */
const standardFontWidths = new Map();

// Helvetica family
standardFontWidths.set('Helvetica', helvetica);
standardFontWidths.set('Helvetica-Bold', helveticaBold);
standardFontWidths.set('Helvetica-Oblique', helvetica);
standardFontWidths.set('Helvetica-BoldOblique', helveticaBold);

// Times family
standardFontWidths.set('Times-Roman', timesRoman);
standardFontWidths.set('Times-Bold', timesBold);
standardFontWidths.set('Times-Italic', timesItalic);
standardFontWidths.set('Times-BoldItalic', timesBoldItalic);

// Courier family — every glyph is 600 units wide.
// Adobe WinAnsi maps every otherwise-undefined slot in
// the 0x7F-0x9F range to the bullet glyph, which in Courier is also 600.
const courier = new Array(224).fill(600);
standardFontWidths.set('Courier', courier);
standardFontWidths.set('Courier-Bold', courier);
standardFontWidths.set('Courier-Oblique', courier);
standardFontWidths.set('Courier-BoldOblique', courier);

/**
 * ZapfDingbats glyph advance widths keyed by glyph name, from the Adobe AFM file.
 * @type {Record<string, number>}
 */
const dingbatsGlyphWidths = {
  space: 278,
  a1: 974,
  a2: 961,
  a3: 980,
  a4: 719,
  a5: 789,
  a6: 494,
  a7: 552,
  a8: 537,
  a9: 577,
  a10: 692,
  a11: 960,
  a12: 939,
  a13: 549,
  a14: 855,
  a15: 911,
  a16: 933,
  a17: 945,
  a18: 974,
  a19: 755,
  a20: 846,
  a21: 762,
  a22: 761,
  a23: 571,
  a24: 677,
  a25: 763,
  a26: 760,
  a27: 759,
  a28: 754,
  a29: 786,
  a30: 788,
  a31: 788,
  a32: 790,
  a33: 793,
  a34: 794,
  a35: 816,
  a36: 823,
  a37: 789,
  a38: 841,
  a39: 823,
  a40: 833,
  a41: 816,
  a42: 831,
  a43: 923,
  a44: 744,
  a45: 723,
  a46: 749,
  a47: 790,
  a48: 792,
  a49: 695,
  a50: 776,
  a51: 768,
  a52: 792,
  a53: 759,
  a54: 707,
  a55: 708,
  a56: 682,
  a57: 701,
  a58: 826,
  a59: 815,
  a60: 789,
  a61: 789,
  a62: 707,
  a63: 687,
  a64: 696,
  a65: 689,
  a66: 786,
  a67: 787,
  a68: 713,
  a69: 791,
  a70: 785,
  a71: 791,
  a72: 873,
  a73: 761,
  a74: 762,
  a75: 759,
  a76: 892,
  a77: 892,
  a78: 788,
  a79: 784,
  a81: 438,
  a82: 138,
  a83: 277,
  a84: 415,
  a85: 509,
  a86: 410,
  a87: 234,
  a88: 234,
  a89: 390,
  a90: 390,
  a91: 276,
  a92: 276,
  a93: 317,
  a94: 317,
  a95: 334,
  a96: 334,
  a97: 392,
  a98: 392,
  a99: 668,
  a100: 668,
  a101: 732,
  a102: 544,
  a103: 544,
  a104: 910,
  a105: 911,
  a106: 667,
  a107: 760,
  a108: 760,
  a109: 626,
  a110: 694,
  a111: 595,
  a112: 776,
  a117: 690,
  a118: 791,
  a119: 790,
  a120: 788,
  a121: 788,
  a122: 788,
  a123: 788,
  a124: 788,
  a125: 788,
  a126: 788,
  a127: 788,
  a128: 788,
  a129: 788,
  a130: 788,
  a131: 788,
  a132: 788,
  a133: 788,
  a134: 788,
  a135: 788,
  a136: 788,
  a137: 788,
  a138: 788,
  a139: 788,
  a140: 788,
  a141: 788,
  a142: 788,
  a143: 788,
  a144: 788,
  a145: 788,
  a146: 788,
  a147: 788,
  a148: 788,
  a149: 788,
  a150: 788,
  a151: 788,
  a152: 788,
  a153: 788,
  a154: 788,
  a155: 788,
  a156: 788,
  a157: 788,
  a158: 788,
  a159: 788,
  a160: 894,
  a161: 838,
  a162: 924,
  a163: 1016,
  a164: 458,
  a165: 924,
  a166: 918,
  a167: 927,
  a168: 928,
  a169: 928,
  a170: 834,
  a171: 873,
  a172: 828,
  a173: 924,
  a174: 917,
  a175: 930,
  a176: 931,
  a177: 463,
  a178: 883,
  a179: 836,
  a180: 867,
  a181: 696,
  a182: 874,
  a183: 760,
  a184: 946,
  a185: 865,
  a186: 967,
  a187: 831,
  a188: 873,
  a189: 927,
  a190: 970,
  a191: 918,
  a192: 748,
  a193: 836,
  a194: 771,
  a195: 888,
  a196: 748,
  a197: 771,
  a198: 888,
  a199: 867,
  a200: 696,
  a201: 874,
  a202: 974,
  a203: 762,
  a204: 759,
  a205: 509,
  a206: 410,
};

/**
 * Symbol glyph advance widths keyed by glyph name, from the Adobe Symbol AFM file.
 * @type {Record<string, number>}
 */
const symbolGlyphWidths = {
  space: 250,
  exclam: 333,
  universal: 713,
  numbersign: 500,
  existential: 549,
  percent: 833,
  ampersand: 778,
  suchthat: 439,
  parenleft: 333,
  parenright: 333,
  asteriskmath: 500,
  plus: 549,
  comma: 250,
  minus: 549,
  period: 250,
  slash: 278,
  zero: 500,
  one: 500,
  two: 500,
  three: 500,
  four: 500,
  five: 500,
  six: 500,
  seven: 500,
  eight: 500,
  nine: 500,
  colon: 278,
  semicolon: 278,
  less: 549,
  equal: 549,
  greater: 549,
  question: 444,
  congruent: 549,
  Alpha: 722,
  Beta: 667,
  Chi: 722,
  Delta: 612,
  Epsilon: 611,
  Phi: 763,
  Gamma: 603,
  Eta: 722,
  Iota: 333,
  theta1: 631,
  Kappa: 722,
  Lambda: 686,
  Mu: 889,
  Nu: 722,
  Omicron: 722,
  Pi: 768,
  Theta: 741,
  Rho: 556,
  Sigma: 592,
  Tau: 611,
  Upsilon: 690,
  sigma1: 439,
  Omega: 768,
  Xi: 645,
  Psi: 795,
  Zeta: 611,
  bracketleft: 333,
  therefore: 863,
  bracketright: 333,
  perpendicular: 658,
  underscore: 500,
  radicalex: 500,
  alpha: 631,
  beta: 549,
  chi: 549,
  delta: 494,
  epsilon: 439,
  phi: 521,
  gamma: 411,
  eta: 603,
  iota: 329,
  phi1: 603,
  kappa: 549,
  lambda: 549,
  mu: 576,
  nu: 521,
  omicron: 549,
  pi: 549,
  theta: 521,
  rho: 549,
  sigma: 603,
  tau: 439,
  upsilon: 576,
  omega1: 713,
  omega: 686,
  xi: 493,
  psi: 686,
  zeta: 494,
  braceleft: 480,
  bar: 200,
  braceright: 480,
  similar: 549,
  Euro: 750,
  Upsilon1: 620,
  minute: 247,
  lessequal: 549,
  fraction: 167,
  infinity: 713,
  florin: 500,
  club: 753,
  diamond: 753,
  heart: 753,
  spade: 753,
  arrowboth: 1042,
  arrowleft: 987,
  arrowup: 603,
  arrowright: 987,
  arrowdown: 603,
  degree: 400,
  plusminus: 549,
  second: 411,
  greaterequal: 549,
  multiply: 549,
  proportional: 713,
  partialdiff: 494,
  bullet: 460,
  divide: 549,
  notequal: 549,
  equivalence: 549,
  approxequal: 549,
  ellipsis: 1000,
  arrowvertex: 603,
  arrowhorizex: 1000,
  carriagereturn: 658,
  aleph: 823,
  Ifraktur: 686,
  Rfraktur: 795,
  weierstrass: 987,
  circlemultiply: 768,
  circleplus: 768,
  emptyset: 823,
  intersection: 768,
  union: 768,
  propersuperset: 713,
  reflexsuperset: 713,
  notsubset: 713,
  propersubset: 713,
  reflexsubset: 713,
  element: 713,
  notelement: 713,
  angle: 768,
  gradient: 713,
  registerserif: 790,
  copyrightserif: 790,
  trademarkserif: 890,
  product: 823,
  radical: 549,
  dotmath: 250,
  logicalnot: 713,
  logicaland: 603,
  logicalor: 603,
  arrowdblboth: 1042,
  arrowdblleft: 987,
  arrowdblup: 603,
  arrowdblright: 987,
  arrowdbldown: 603,
  lozenge: 494,
  angleleft: 329,
  registersans: 790,
  copyrightsans: 790,
  trademarksans: 786,
  summation: 713,
  parenlefttp: 384,
  parenleftex: 384,
  parenleftbt: 384,
  bracketlefttp: 384,
  bracketleftex: 384,
  bracketleftbt: 384,
  bracelefttp: 494,
  braceleftmid: 494,
  braceleftbt: 494,
  braceex: 494,
  angleright: 329,
  integral: 274,
  integraltp: 686,
  integralex: 686,
  integralbt: 686,
  parenrighttp: 384,
  parenrightex: 384,
  parenrightbt: 384,
  bracketrighttp: 384,
  bracketrightex: 384,
  bracketrightbt: 384,
  bracerighttp: 494,
  bracerightmid: 494,
  bracerightbt: 494,
  apple: 790,
};

/**
 * Map from alternate AGL glyph names to the glyph names used in the Symbol AFM.
 * @type {Record<string, string>}
 */
const symbolGlyphAliases = {
  euro: 'Euro',
  Ohm: 'Omega',
  Omegagreek: 'Omega',
  Deltagreek: 'Delta',
  increment: 'Delta',
  mugreek: 'mu',
  micro: 'mu',
  registered: 'registerserif',
  copyright: 'copyrightserif',
  trademark: 'trademarkserif',
};

// Unencoded character codes stay 0, which applyStandardFontWidths skips.
const symbol = new Array(223).fill(0);
for (const [code, name] of Object.entries(symbolEncoding)) symbol[Number(code) - 32] = symbolGlyphWidths[name];
standardFontWidths.set('Symbol', symbol);
const dingbats = new Array(223).fill(0);
for (const [code, name] of Object.entries(dingbatsEncoding)) dingbats[Number(code) - 32] = dingbatsGlyphWidths[name];
standardFontWidths.set('ZapfDingbats', dingbats);

// WinAnsiEncoding omits the fi and fl ligatures that StandardEncoding includes, so their 1000-em widths are looked up by glyph name.
/** @type {Map<string, Record<string, number>>} */
const standardLigatureWidths = new Map([
  ['Times-Roman', { fi: 556, fl: 556 }],
  ['Times-Bold', { fi: 556, fl: 556 }],
  ['Times-Italic', { fi: 500, fl: 500 }],
  ['Times-BoldItalic', { fi: 556, fl: 556 }],
  ['Helvetica', { fi: 500, fl: 500 }],
  ['Helvetica-Bold', { fi: 556, fl: 556 }],
  ['Helvetica-Oblique', { fi: 500, fl: 500 }],
  ['Helvetica-BoldOblique', { fi: 556, fl: 556 }],
  ['Courier', { fi: 600, fl: 600 }],
  ['Courier-Bold', { fi: 600, fl: 600 }],
  ['Courier-Oblique', { fi: 600, fl: 600 }],
  ['Courier-BoldOblique', { fi: 600, fl: 600 }],
]);

/**
 * Get the AFM advance width of a Base14 font glyph by glyph name.
 * Covers all glyphs of Symbol (including alternate AGL names) and ZapfDingbats, plus the fi and fl ligatures of the twelve text faces.
 * Maps nbspace to the space width on Symbol and ZapfDingbats per ISO 32000-2 Annex D.2 note 6.
 *
 * @param {string} baseName
 * @param {string} glyphName
 * @returns {number | undefined} width in 1000-em units, or undefined when the font or glyph is not covered
 */
export function getStandardGlyphWidth(baseName, glyphName) {
  const stdName = normalizeBase14Name(baseName);
  if (!stdName) return undefined;
  const name = glyphName === 'nbspace' ? 'space' : glyphName;
  let width;
  if (stdName === 'Symbol') width = symbolGlyphWidths[name] ?? (symbolGlyphAliases[name] ? symbolGlyphWidths[symbolGlyphAliases[name]] : undefined);
  else if (stdName === 'ZapfDingbats') width = dingbatsGlyphWidths[name];
  else width = standardLigatureWidths.get(stdName)?.[glyphName];
  // Guard against glyph names that match inherited Object.prototype properties.
  return typeof width === 'number' ? width : undefined;
}

/**
 * The 14 canonical Base14 PDF font names.
 */
export const BASE14_NAMES = new Set([
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Symbol', 'ZapfDingbats',
]);

/**
 * Normalize a PDF BaseFont name to one of the 14 canonical Base14 names.
 *
 * @param {string} baseName
 * @returns {string | null} canonical Base14 name, or null if not a Base14 family
 */
export function normalizeBase14Name(baseName) {
  if (!baseName) return null;
  if (BASE14_NAMES.has(baseName)) return baseName;
  const lower = baseName.toLowerCase();
  if (/^symbol(?:[-,]\w+|[A-Za-z\d]*)$/i.test(baseName)) return 'Symbol';
  if (/zapfdingbats/i.test(baseName)) return 'ZapfDingbats';
  const bold = /bold|black/i.test(baseName);
  const italic = /italic|oblique/i.test(baseName);
  if (lower.includes('courier')) {
    return bold && italic ? 'Courier-BoldOblique' : bold ? 'Courier-Bold' : italic ? 'Courier-Oblique' : 'Courier';
  }
  if (lower.includes('arial') || lower.includes('helvetica')) {
    return bold && italic ? 'Helvetica-BoldOblique' : bold ? 'Helvetica-Bold' : italic ? 'Helvetica-Oblique' : 'Helvetica';
  }
  if (lower.includes('times')) {
    return bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman';
  }
  return null;
}

/**
 * Look up standard font widths for the given baseName.
 * Populates the widths Map and returns the average width as defaultWidth.
 *
 * @param {string} baseName - PDF font base name (e.g., 'Helvetica', 'Times-Roman')
 * @param {Map<number, number>} widths - Map to populate with charCode → width
 */
export function applyStandardFontWidths(baseName, widths) {
  let table = standardFontWidths.get(baseName);
  if (!table) {
    const stdName = normalizeBase14Name(baseName);
    if (stdName) table = standardFontWidths.get(stdName);
  }
  if (!table) return null;
  let sum = 0;
  for (let i = 0; i < table.length; i++) {
    // Skip 0-width entries (undefined WinAnsiEncoding positions like 129, 141, etc.)
    if (table[i] > 0) widths.set(32 + i, table[i]);
    // Average only the base ASCII range (32-126) for defaultWidth
    if (i < 95) sum += table[i];
  }
  return sum / 95;
}

/**
 * Map a standard PDF font baseName to a CSS font-family string.
 *
 * @param {string} baseName
 */
export function standardFontToCSS(baseName) {
  if (baseName.startsWith('Helvetica')) return 'Helvetica, Arial, "Liberation Sans", sans-serif';
  if (baseName.startsWith('Arial')) return 'Arial, Helvetica, "Liberation Sans", sans-serif';
  if (baseName.startsWith('Times')) return '"Times New Roman", Times, "Liberation Serif", serif';
  if (baseName.startsWith('Courier')) return '"Courier New", Courier, "Liberation Mono", monospace';
  // Handle CID font names like "*Times New Roman-Italic-4807-Identity-H"
  const lower = baseName.toLowerCase();
  if (lower.includes('times new roman') || lower.includes('times-roman')) return '"Times New Roman", Times, "Liberation Serif", serif';
  if (lower.includes('arial') || lower.includes('helvetica')) return 'Arial, Helvetica, "Liberation Sans", sans-serif';
  if (lower.includes('courier')) return '"Courier New", Courier, "Liberation Mono", monospace';
  if (lower.includes('sans serif') || lower.includes('sans-serif')) return 'Arial, Helvetica, sans-serif';
  // Script/cursive fonts
  if (lower.includes('brush') || lower.includes('script') || lower.includes('cursive')) return 'cursive';
  // Broad serif/sans-serif classification by common font family patterns
  // URW/Ghostscript/TeX font names for standard 14 equivalents
  if (lower.includes('nimbusromno9l') || lower.includes('nimbusroman')) return '"Times New Roman", Times, "Liberation Serif", serif';
  if (lower.includes('nimbusmonl') || lower.includes('nimbusmono')) return '"Courier New", Courier, "Liberation Mono", monospace';
  if (lower.includes('nimbussanl') || lower.includes('nimbussans')) return 'Arial, Helvetica, "Liberation Sans", sans-serif';
  // Liberation family: metric-compatible clones of Times/Arial/Courier.
  if (lower.includes('liberationserif') || lower.includes('liberation serif')) return '"Times New Roman", Times, "Liberation Serif", serif';
  if (lower.includes('liberationmono') || lower.includes('liberation mono')) return '"Courier New", Courier, "Liberation Mono", monospace';
  if (lower.includes('liberationsans') || lower.includes('liberation sans')) return 'Arial, Helvetica, "Liberation Sans", sans-serif';
  if (lower.includes('garamond') || lower.includes('palatino') || lower.includes('georgia')
    || lower.includes('bookman') || lower.includes('cambria') || lower.includes('book antiqua') || lower.includes('bookantiqua')
    || lower.includes('schoolbook') || lower.includes('newcenturyschlbk')) return 'serif';
  if (lower.includes('verdana') || lower.includes('tahoma') || lower.includes('calibri')
    || lower.includes('trebuchet') || lower.includes('segoe') || lower.includes('roboto')
    || lower.includes('frutiger') || lower.includes('myriad') || lower.includes('futura')
    || lower.includes('avenir') || lower.includes('gill sans') || lower.includes('optima')
    || lower.includes('centurygothic') || lower.includes('century gothic')) return 'sans-serif';
  return null;
}
