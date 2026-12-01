/**
 * Per-folder document details stored in `details.json` outside the source PDFs.
 * Records are keyed by `/`-separated Unicode NFC paths from the document library root, with an optional 16-hex SHA-256 `hash` of the file's bytes.
 */

export const DETAILS_FILE = 'details.json';
export const DETAILS_VERSION = 1;
/** Non-field keys on a document record (`from` is reserved for value provenance). */
export const RESERVED_RECORD_KEYS = new Set(['hash', 'from']);
export const FIELD_KINDS = ['text', 'number', 'date', 'choice', 'choices', 'names', 'link', 'bool'];
const FIELD_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const HASH = /^[0-9a-f]{16}$/;
const DATE = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/;

/**
 * @typedef {Object} DetailField
 * @property {string} key - Lowercase `a-z0-9-` identifier starting with a letter (`x-*` for custom fields).
 * @property {string} label
 * @property {'text'|'number'|'date'|'choice'|'choices'|'names'|'link'|'bool'} kind
 * @property {string[]} [choices] - Allowed values for a `choice` or `choices` field.
 */

/**
 * One name of a `names` field.
 * A person is a `family` with an optional `given`, and an organization is a `literal`.
 * @typedef {{family: string, given?: string}|{literal: string}} DetailName
 */

/**
 * One document's record, holding its values by field key and its `hash` when that is known.
 * @typedef {Object<string, unknown>} DetailRecord
 */

/**
 * @typedef {Object} DocDetailsData
 * @property {number} scribeDetails - The format's version.
 * @property {DetailField[]} fields
 * @property {Object<string, DetailRecord>} docs - Records by path key.
 */

/** @returns {DetailField[]} */
export const starterFields = () => [
  { key: 'title', label: 'Title', kind: 'text' },
  { key: 'authors', label: 'Authors', kind: 'names' },
  { key: 'date', label: 'Date', kind: 'date' },
  {
    key: 'type', label: 'Type', kind: 'choice', choices: ['Book', 'Book section', 'Journal article', 'Working paper', 'Government report', 'Industry report', 'Online article', 'Court opinion', 'Expert report'],
  },
  { key: 'publication', label: 'Publication', kind: 'text' },
  { key: 'tags', label: 'Tags', kind: 'choices' },
];

/** @returns {DocDetailsData} */
export const emptyDetails = () => ({ scribeDetails: DETAILS_VERSION, fields: starterFields(), docs: {} });

/**
 * The key a path is recorded under.
 * It has `/` between its parts, no leading `./` or `/`, and is in Unicode NFC.
 * @param {string} relPath
 */
export const canonicalKey = (relPath) => relPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/{2,}/g, '/').normalize('NFC');

/** @param {unknown} v */
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether a field value counts as not set. @param {unknown} v */
export const isBlankValue = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/**
 * Parse `details.json` text into a normalized details object.
 * Validates top-level structure and field definitions without rejecting out-of-type record values.
 * @param {string} text
 * @returns {DocDetailsData}
 */
export const parseDetails = (text) => {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`details.json is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(data)) throw new Error('details.json must hold an object.');
  if (data.scribeDetails !== DETAILS_VERSION) throw new Error(`details.json has version ${JSON.stringify(data.scribeDetails)}; this program reads version ${DETAILS_VERSION}.`);
  if (!Array.isArray(data.fields)) throw new Error('details.json must hold a "fields" list.');
  if (!isPlainObject(data.docs)) throw new Error('details.json must hold a "docs" object.');
  /** @type {DocDetailsData} */
  const out = { scribeDetails: DETAILS_VERSION, fields: [], docs: {} };
  for (const f of data.fields) {
    if (!isPlainObject(f) || typeof f.key !== 'string' || !FIELD_KEY.test(f.key) || typeof f.kind !== 'string' || !FIELD_KINDS.includes(f.kind)) {
      throw new Error(`details.json has a field definition that is not one: ${JSON.stringify(f)}.`);
    }
    if (out.fields.some((g) => g.key === f.key)) throw new Error(`details.json defines the field "${f.key}" twice.`);
    /** @type {DetailField} */
    const def = { key: f.key, label: typeof f.label === 'string' && f.label ? f.label : f.key, kind: /** @type {DetailField['kind']} */ (f.kind) };
    if (Array.isArray(f.choices)) def.choices = f.choices.filter((c) => typeof c === 'string');
    else if (f.kind === 'choice' || f.kind === 'choices') def.choices = [];
    out.fields.push(def);
  }
  for (const [key, rec] of Object.entries(data.docs)) {
    if (!isPlainObject(rec)) throw new Error(`details.json has a record that is not an object, at "${key}".`);
    out.docs[canonicalKey(key)] = { ...rec };
  }
  return out;
};

/**
 * Why a value does not fit its field, or null when it does.
 * @param {DetailField} field
 * @param {unknown} value
 * @returns {?string}
 */
export const fieldValueProblem = (field, value) => {
  if (isBlankValue(value)) return null;
  switch (field.kind) {
    case 'text': case 'link': case 'choice':
      return typeof value === 'string' ? null : 'must be text';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'must be a number';
    case 'bool':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'date':
      return typeof value === 'string' && DATE.test(value) ? null : 'must be a date as YYYY, YYYY-MM or YYYY-MM-DD';
    case 'choices':
      return Array.isArray(value) && value.every((v) => typeof v === 'string' && v) ? null : 'must be a list of text values';
    case 'names':
      return Array.isArray(value) && value.every((n) => isPlainObject(n) && ((typeof n.literal === 'string' && n.literal) || (typeof n.family === 'string' && n.family && (n.given === undefined || typeof n.given === 'string'))))
        ? null : 'must be a list of names, each a family and given pair or an organization';
    default:
      return null;
  }
};

/**
 * Every value that does not fit its field, and every record key that is neither a field nor reserved.
 * @param {DocDetailsData} data
 * @returns {Array<{key: string, field: string, problem: string}>}
 */
export const detailProblems = (data) => {
  const byKey = new Map(data.fields.map((f) => [f.key, f]));
  const out = [];
  for (const [key, rec] of Object.entries(data.docs)) {
    for (const [field, value] of Object.entries(rec)) {
      if (field === 'hash') {
        if (!(typeof value === 'string' && HASH.test(value))) out.push({ key, field, problem: 'must be 16 hex characters' });
        continue;
      }
      if (RESERVED_RECORD_KEYS.has(field)) continue;
      const def = byKey.get(field);
      if (!def) { out.push({ key, field, problem: 'is not a field of this file' }); continue; }
      const problem = fieldValueProblem(def, value);
      if (problem) out.push({ key, field, problem });
    }
  }
  return out;
};

/**
 * Serialize `data` to `details.json` text with one field definition and one sorted document record per line.
 * @param {DocDetailsData} data
 */
export const serializeDetails = (data) => {
  const order = data.fields.map((f) => f.key);
  const fieldLines = data.fields.map((f) => {
    /** @type {Object<string, unknown>} */
    const def = { key: f.key, label: f.label, kind: f.kind };
    if (f.choices) def.choices = f.choices;
    for (const [k, v] of Object.entries(f)) if (!(k in def)) def[k] = v;
    return `  ${JSON.stringify(def)}`;
  });
  const keys = Object.keys(data.docs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const docLines = keys.map((key) => {
    const rec = data.docs[key];
    /** @type {Object<string, unknown>} */
    const ordered = {};
    if (rec.hash !== undefined) ordered.hash = rec.hash;
    for (const k of order) if (rec[k] !== undefined) ordered[k] = rec[k];
    for (const k of Object.keys(rec).sort()) if (!(k in ordered) && rec[k] !== undefined) ordered[k] = rec[k];
    return `  ${JSON.stringify(key)}: ${JSON.stringify(ordered)}`;
  });
  return `{"scribeDetails": ${DETAILS_VERSION},\n "fields": [\n${fieldLines.join(',\n')}\n ],\n "docs": {\n${docLines.join(',\n')}\n }\n}\n`;
};

/** @param {unknown} a @param {unknown} b */
export const sameValue = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * Field-level three-way merge of document details.
 * Changes in `mine` relative to `base` win on conflict, modified records survive deletion by the other side, and field `choices` merge by union.
 * @param {DocDetailsData} base
 * @param {DocDetailsData} mine
 * @param {DocDetailsData} theirs
 * @returns {DocDetailsData}
 */
export const mergeDetails = (base, mine, theirs) => {
  /** @type {DocDetailsData} */
  const out = { scribeDetails: DETAILS_VERSION, fields: [], docs: {} };
  const baseFields = new Map(base.fields.map((f) => [f.key, f]));
  const theirFields = new Map(theirs.fields.map((f) => [f.key, f]));
  const seen = new Set();
  for (const m of mine.fields) {
    const b = baseFields.get(m.key);
    const t = theirFields.get(m.key);
    const def = !t || !sameValue(m, b) ? { ...m } : { ...t };
    if (m.choices || t?.choices) def.choices = [...new Set([...(m.choices ?? []), ...(t?.choices ?? [])])];
    out.fields.push(def);
    seen.add(m.key);
  }
  for (const t of theirs.fields) {
    if (!seen.has(t.key) && !baseFields.has(t.key)) out.fields.push({ ...t });
  }
  const keys = new Set([...Object.keys(mine.docs), ...Object.keys(theirs.docs)]);
  for (const key of keys) {
    const m = mine.docs[key];
    const t = theirs.docs[key];
    const b = base.docs[key];
    if (!m) {
      if (!b || !sameValue(t, b)) out.docs[key] = { ...t };
      continue;
    }
    if (!t) {
      if (!b || !sameValue(m, b)) out.docs[key] = { ...m };
      continue;
    }
    /** @type {DetailRecord} */
    const rec = {};
    for (const field of new Set([...Object.keys(m), ...Object.keys(t), ...Object.keys(b ?? {})])) {
      const mv = m[field];
      const bv = b ? b[field] : undefined;
      const v = sameValue(mv, bv) ? t[field] : mv;
      if (v !== undefined) rec[field] = v;
    }
    out.docs[key] = rec;
  }
  return out;
};

/**
 * Parse a single name string into a person or organization entry.
 * `org:` marks an organization, a comma separates family from given, and a bare name is a family.
 * @param {string} text
 * @returns {DetailName}
 */
export const parseName = (text) => {
  const t = text.trim();
  if (/^org:/i.test(t)) return { literal: t.slice(4).trim() };
  const comma = t.indexOf(',');
  if (comma < 0) return { family: t };
  const given = t.slice(comma + 1).trim();
  return given ? { family: t.slice(0, comma).trim(), given } : { family: t.slice(0, comma).trim() };
};

/** @param {DetailName} name */
export const formatName = (name) => ('literal' in name ? name.literal : name.given ? `${name.family}, ${name.given}` : name.family);

/**
 * A value as the command line or a text field gives it, in the field's shape.
 * Several names or choices are separated by `;`.
 * @param {DetailField} field
 * @param {string} text
 * @returns {unknown}
 */
export const valueFromText = (field, text) => {
  const t = text.trim();
  if (!t) return undefined;
  switch (field.kind) {
    case 'number': {
      const n = Number(t);
      if (!Number.isFinite(n)) throw new Error(`${field.label} must be a number, not "${t}".`);
      return n;
    }
    case 'bool':
      if (/^(true|yes|y|1)$/i.test(t)) return true;
      if (/^(false|no|n|0)$/i.test(t)) return false;
      throw new Error(`${field.label} must be yes or no, not "${t}".`);
    case 'date':
      if (!DATE.test(t)) throw new Error(`${field.label} must be a date as YYYY, YYYY-MM or YYYY-MM-DD, not "${t}".`);
      return t;
    case 'choices':
      return t.split(';').map((s) => s.trim()).filter(Boolean);
    case 'names':
      return t.split(';').map((s) => s.trim()).filter(Boolean).map(parseName);
    default:
      return t;
  }
};

/**
 * A value as text, for a table or a command line.
 * @param {DetailField|undefined} field
 * @param {unknown} value
 */
export const valueToText = (field, value) => {
  if (isBlankValue(value)) return '';
  if (field?.kind === 'names' && Array.isArray(value)) return value.map((n) => formatName(n)).join('; ');
  if (Array.isArray(value)) return value.map(String).join('; ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};

/**
 * Set a field on a document's record, creating the record if needed.
 * A blank value removes the field.
 * A `choice` or `choices` value outside `field.choices` is accepted.
 * @param {DocDetailsData} data
 * @param {string} key
 * @param {string} fieldKey
 * @param {unknown} value
 */
export const setDetail = (data, key, fieldKey, value) => {
  const field = data.fields.find((f) => f.key === fieldKey);
  if (!field) throw new Error(`"${fieldKey}" is not a field of this file. Its fields: ${data.fields.map((f) => f.key).join(', ')}.`);
  const problem = fieldValueProblem(field, value);
  if (problem) throw new Error(`${field.label} ${problem}.`);
  const k = canonicalKey(key);
  const rec = data.docs[k] ?? (data.docs[k] = {});
  if (isBlankValue(value)) delete rec[fieldKey];
  else rec[fieldKey] = value;
};

const WHERE = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(!=|>=|<=|~=|=|>|<)(.*)$/s;

/**
 * Parse a filter clause such as `type=Working paper`, `date>=2015`, `authors~=giddings`, or `tags!=draft`.
 * `=` with nothing after it matches an unset field.
 * @param {string} clause
 * @returns {{key: string, op: string, value: string}}
 */
export const parseWhere = (clause) => {
  const m = WHERE.exec(clause.trim());
  if (!m) throw new Error(`Cannot read the condition "${clause}". Write it as field=value, field!=value, field>=value, field<=value, field>value, field<value or field~=text.`);
  return { key: m[1], op: m[2], value: m[3].trim() };
};

/** Compare two dates at the precision of the shorter. @param {string} a @param {string} b */
export const compareDates = (a, b) => {
  const n = Math.min(a.length, b.length);
  const x = a.slice(0, n);
  const y = b.slice(0, n);
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * Whether a record satisfies every clause.
 * @param {DetailRecord} rec
 * @param {Map<string, DetailField>} fieldsByKey
 * @param {Array<{key: string, op: string, value: string}>} clauses
 */
export const matchesWhere = (rec, fieldsByKey, clauses) => clauses.every(({ key, op, value }) => {
  const field = fieldsByKey.get(key);
  const raw = rec[key];
  if (value === '' && (op === '=' || op === '!=')) return (op === '=') === isBlankValue(raw);
  if (isBlankValue(raw)) return op === '!=';
  const kind = field?.kind ?? (key === 'hash' ? 'text' : typeof raw === 'number' ? 'number' : 'text');
  const items = kind === 'names' ? /** @type {DetailName[]} */ (raw).flatMap((n) => ('literal' in n ? [n.literal] : [n.family, formatName(n)]))
    : Array.isArray(raw) ? raw : [raw];
  const lower = value.toLowerCase();
  switch (op) {
    case '=': return items.some((v) => (kind === 'date' ? compareDates(String(v), value) === 0 : kind === 'number' ? Number(v) === Number(value) : String(v).toLowerCase() === lower));
    case '!=': return !items.some((v) => (kind === 'date' ? compareDates(String(v), value) === 0 : kind === 'number' ? Number(v) === Number(value) : String(v).toLowerCase() === lower));
    case '~=': return items.some((v) => String(v).toLowerCase().includes(lower));
    default: {
      const cmp = (/** @type {unknown} */ v) => (kind === 'date' ? compareDates(String(v), value) : kind === 'number' ? Math.sign(Number(v) - Number(value)) : String(v).toLowerCase() < lower ? -1 : String(v).toLowerCase() > lower ? 1 : 0);
      return items.some((v) => {
        const c = cmp(v);
        return op === '>=' ? c >= 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c < 0;
      });
    }
  }
});

/**
 * The keys whose record names no present document.
 * @param {DocDetailsData} data
 * @param {Set<string>} present - Canonical keys of the documents that exist.
 */
export const orphanKeys = (data, present) => Object.keys(data.docs).filter((k) => !present.has(k));

/**
 * Import records from `source` into `target` for documents present in `here`, matching by path and then by hash.
 * Fills empty fields without overwriting set values, and copies missing field definitions.
 * @param {DocDetailsData} target
 * @param {DocDetailsData} source
 * @param {{paths: Set<string>, hashToPath: Map<string, string>}} here
 * @returns {{taken: number, matched: string[], fieldsAdded: number}} Counts of updated documents (`taken`), added field definitions (`fieldsAdded`), and matched source keys (`matched`).
 */
export const importRecords = (target, source, here) => {
  let fieldsAdded = 0;
  for (const f of source.fields) {
    if (!target.fields.some((g) => g.key === f.key)) {
      target.fields.push({ ...f, choices: f.choices ? [...f.choices] : undefined });
      if (!target.fields[target.fields.length - 1].choices) delete target.fields[target.fields.length - 1].choices;
      fieldsAdded++;
    }
  }
  let taken = 0;
  const matched = [];
  for (const [key, rec] of Object.entries(source.docs)) {
    const dest = here.paths.has(key) ? key : (typeof rec.hash === 'string' ? here.hashToPath.get(rec.hash) : undefined);
    if (!dest) continue;
    matched.push(key);
    const t = target.docs[dest] ?? (target.docs[dest] = {});
    let changed = false;
    for (const [field, value] of Object.entries(rec)) {
      if (field === 'from' || isBlankValue(value) || !isBlankValue(t[field])) continue;
      if (field === 'hash' && !here.hashToPath.has(/** @type {string} */ (value))) continue;
      t[field] = structuredClone(value);
      changed = true;
    }
    if (changed) taken++;
  }
  return { taken, matched, fieldsAdded };
};

/**
 * In-memory `details.json` session for one root folder, merging concurrent external edits field by field on save.
 */
export class DocDetails {
  /** @type {Promise<unknown>} The read or write started last, which the next one waits for. */
  #turn = Promise.resolve();

  /**
   * @param {{read: () => Promise<?string>, write: (text: string) => Promise<void>}} io
   */
  constructor(io) {
    this.io = io;
    /** Last-read file snapshot used as the three-way merge base. @type {DocDetailsData} */
    this.base = emptyDetails();
    /** Working copy mutated by local edits. @type {DocDetailsData} */
    this.data = emptyDetails();
    /** Raw text last read from or written to storage. @type {?string} */
    this.text = null;
    this.loaded = false;
    /** Called after the working copy changes, by an edit here or by a read that found the file changed. @type {?(() => void)} */
    this.onChange = null;
  }

  /** Whether the session holds edits not yet written. */
  get dirty() { return !sameValue(this.data, this.base); }

  get docs() { return this.data.docs; }

  get fields() { return this.data.fields; }

  /** Field definitions by key. */
  get fieldsByKey() { return new Map(this.data.fields.map((f) => [f.key, f])); }

  /** The record of a document, or null. @param {string} key */
  record(key) { return this.data.docs[canonicalKey(key)] ?? null; }

  /**
   * Run a step that reads, writes or removes the file after every earlier step has finished.
   * @template T
   * @param {() => Promise<T>} step
   * @returns {Promise<T>}
   */
  inTurn(step) {
    const run = this.#turn.then(step);
    this.#turn = run.catch(() => {});
    return run;
  }

  /** Read the file from storage, discarding any unsaved edits. */
  load() {
    return this.inTurn(() => this.#load());
  }

  async #load() {
    const text = await this.io.read();
    try {
      this.base = text === null ? emptyDetails() : parseDetails(text);
      // Kept only once it parses, since a save takes this text for the copy it last merged with and would write over a file it could not read.
      this.text = text;
      this.loaded = true;
    } finally {
      this.data = structuredClone(this.base);
      this.onChange?.();
    }
  }

  /**
   * Remove the file and start again from empty details, discarding any unsaved edits.
   * @param {() => Promise<void>} remove
   */
  clear(remove) {
    return this.inTurn(async () => {
      await remove();
      await this.#load();
    });
  }

  /**
   * Re-read the file and merge any external changes while preserving unsaved local edits.
   * @returns {Promise<boolean>} Whether the file had changed since it was last read.
   */
  refresh() {
    return this.inTurn(() => this.#refresh());
  }

  async #refresh() {
    const text = await this.io.read();
    if (this.loaded && text === this.text) return false;
    const theirs = text === null ? emptyDetails() : parseDetails(text);
    this.data = this.dirty ? mergeDetails(this.base, this.data, theirs) : structuredClone(theirs);
    this.base = theirs;
    this.text = text;
    this.loaded = true;
    this.onChange?.();
    return true;
  }

  /** @param {string} key @param {string} field @param {unknown} value */
  set(key, field, value) {
    setDetail(this.data, key, field, value);
    this.onChange?.();
  }

  /**
   * Re-read storage, merge any concurrent external edits, and write pending changes if dirty.
   * @returns {Promise<boolean>} Whether a write happened.
   */
  save() {
    return this.inTurn(() => this.#save());
  }

  async #save() {
    if (!this.dirty) return false;
    const sent = structuredClone(this.data);
    const text = await this.io.read();
    const theirs = text === null ? emptyDetails() : (text === this.text ? this.base : parseDetails(text));
    const merged = mergeDetails(this.base, sent, theirs);
    const out = serializeDetails(merged);
    await this.io.write(out);
    // An edit made while the file was being written stays on top of what was written.
    this.data = mergeDetails(sent, this.data, merged);
    this.text = out;
    this.base = merged;
    this.loaded = true;
    this.onChange?.();
    return true;
  }

  /**
   * Update a record's path or hash from a folder scan and save immediately if changed.
   * @param {string} key
   * @param {{hash?: string, movedFrom?: string}} change
   */
  noteScan(key, { hash, movedFrom }) {
    return this.inTurn(async () => {
      if (!this.loaded) await this.#refresh();
      const k = canonicalKey(key);
      let changed = false;
      if (movedFrom) {
        const from = canonicalKey(movedFrom);
        if (this.data.docs[from] && !this.data.docs[k]) {
          this.data.docs[k] = this.data.docs[from];
          delete this.data.docs[from];
          changed = true;
        }
      }
      if (hash && this.data.docs[k] && this.data.docs[k].hash !== hash) {
        this.data.docs[k].hash = hash;
        changed = true;
      }
      if (changed) await this.#save();
    });
  }

  /**
   * Re-key records after in-app moves while preserving concurrent external edits.
   * Moved fields win over any stale record already at a destination key.
   * @param {Array<[string, string]>} pairs - Old key to new key.
   * @returns {Promise<number>} How many records moved.
   */
  moveRecords(pairs) {
    return this.inTurn(async () => {
      await this.#refresh();
      // Lift every record before placing any so chained or swapped pairs cannot overwrite one another.
      /** @type {Array<[string, DetailRecord]>} */
      const lifted = [];
      for (const [from, to] of pairs) {
        const f = canonicalKey(from);
        const t = canonicalKey(to);
        const rec = this.data.docs[f];
        if (!rec || f === t) continue;
        lifted.push([t, rec]);
        delete this.data.docs[f];
      }
      for (const [to, rec] of lifted) this.data.docs[to] = { ...this.data.docs[to], ...rec };
      if (lifted.length) await this.#save();
      return lifted.length;
    });
  }

  /**
   * Backfill missing record hashes from `hashes` and save once if any changed.
   * @param {Map<string, string>} hashes - Hash by path key for present, unchanged indexed documents.
   * @returns {Promise<boolean>} Whether any record gained a hash.
   */
  fillHashes(hashes) {
    return this.inTurn(async () => {
      if (!this.loaded) await this.#refresh();
      let changed = false;
      for (const [key, hash] of hashes) {
        const rec = this.data.docs[canonicalKey(key)];
        if (!rec || rec.hash) continue;
        rec.hash = hash;
        changed = true;
      }
      if (changed) await this.#save();
      return changed;
    });
  }
}
