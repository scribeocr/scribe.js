import {
  canonicalKey, detailProblems, matchesWhere, orphanKeys, parseWhere, serializeDetails, valueFromText, valueToText,
} from '../js/docDetails.js';
import {
  docExists, findRoot, hashFile, initDetails, listDocKeys, openDetails,
} from '../js/docDetailsNode.js';
import { convertToCsv } from '../js/export/exportDebugCsv.js';

/** @param {unknown} err */
const fail = (err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
};

/**
 * The document library root of a path, with its details loaded.
 * @param {string} where - The root, or a folder or file inside it.
 * @param {{create?: boolean, beside?: boolean}} [options] - With `create`, a path inside no root becomes one, as `set` and `init` allow.
 */
const sessionAt = async (where, { create = false, beside = false } = {}) => {
  let location = await findRoot(where);
  if (!location && create) location = await initDetails(where, { beside });
  if (!location) throw new Error(`${where} is not inside a document library that keeps details. Run \`scribe details init <root>\` on its root folder first.`);
  const details = openDetails(location);
  await details.load();
  return { location, details };
};

/**
 * A document's key under the root, from the argument as a path on disk or as a key.
 * @param {string} root
 * @param {string} doc
 */
const keyOf = async (root, doc) => {
  const path = (await import('node:path')).default;
  const fs = (await import('node:fs')).default;
  const asPath = path.resolve(doc);
  if (fs.existsSync(asPath)) {
    const real = fs.realpathSync.native(asPath);
    const rel = path.relative(root, real);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return canonicalKey(rel.split(path.sep).join('/'));
  }
  return canonicalKey(doc);
};

/**
 * Canonical keys of all PDFs under `root`, plus any recorded non-PDF files that exist on disk.
 * @param {string} root
 * @param {import('../js/docDetails.js').DocDetails} details
 */
const presentKeys = async (root, details) => {
  const present = new Set(await listDocKeys(root));
  for (const key of Object.keys(details.docs)) if (!present.has(key) && await docExists(root, key)) present.add(key);
  return present;
};

/**
 * Print rows as columns, each as wide as its longest value.
 * @param {string[]} head
 * @param {string[][]} rows
 */
const printTable = (head, rows) => {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (/** @type {string[]} */ cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  console.log(line(head));
  for (const r of rows) console.log(line(r));
};

/**
 * @param {string} where
 * @param {{where: string[], format: 'table'|'json'|'csv', columns?: string, orphans?: boolean}} options
 */
export const detailsListCLI = async (where, options) => {
  try {
    const { location, details } = await sessionAt(where);
    const path = (await import('node:path')).default;
    const fs = (await import('node:fs')).default;
    let at = fs.realpathSync.native(path.resolve(where));
    if (fs.statSync(at).isFile()) at = path.dirname(at);
    const rel = path.relative(location.root, at);
    const prefix = rel && !rel.startsWith('..') ? `${canonicalKey(rel.split(path.sep).join('/'))}/` : '';
    const clauses = options.where.map(parseWhere);
    const fieldsByKey = details.fieldsByKey;
    const present = await presentKeys(location.root, details);
    const keys = (options.orphans ? orphanKeys(details.data, present) : [...new Set([...present, ...Object.keys(details.docs)])].sort()).filter((key) => key.startsWith(prefix));
    const listed = keys.filter((key) => matchesWhere(details.docs[key] ?? {}, fieldsByKey, clauses));
    const columns = options.columns ? options.columns.split(',').map((c) => c.trim()).filter(Boolean) : details.fields.map((f) => f.key);
    for (const c of columns) if (!fieldsByKey.has(c) && c !== 'hash') throw new Error(`"${c}" is not a field of this document library. Its fields: ${details.fields.map((f) => f.key).join(', ')}.`);
    if (options.format === 'json') {
      console.log(JSON.stringify({ root: location.root, docs: Object.fromEntries(listed.map((key) => [key, details.docs[key] ?? {}])) }, null, 1));
      return;
    }
    const rows = listed.map((key) => [key, ...columns.map((c) => valueToText(fieldsByKey.get(c), details.docs[key]?.[c]))]);
    if (options.format === 'csv') {
      console.log(convertToCsv(rows.map((r) => Object.fromEntries(['path', ...columns].map((c, i) => [c, r[i]])))));
      return;
    }
    printTable(['path', ...columns], rows);
    if (!listed.length) console.error(options.orphans ? 'No record is without its document.' : 'No document matches.');
  } catch (err) {
    fail(err);
  }
};

/**
 * @param {string} root
 * @param {string} doc
 */
export const detailsGetCLI = async (root, doc) => {
  try {
    const { location, details } = await sessionAt(root);
    const key = await keyOf(location.root, doc);
    const record = details.record(key);
    console.log(JSON.stringify({ root: location.root, key, details: record ?? {} }, null, 1));
  } catch (err) {
    fail(err);
  }
};

// A key's hyphens sit between letters, so `tags-=civil` reads as `tags` and `-=`.
const ASSIGNMENT = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(\+=|-=|=)(.*)$/s;

/**
 * @param {string} root
 * @param {string} doc
 * @param {string[]} assignments
 */
export const detailsSetCLI = async (root, doc, assignments) => {
  try {
    const { location, details } = await sessionAt(root, { create: true });
    const key = await keyOf(location.root, doc);
    if (!(await docExists(location.root, key))) throw new Error(`${key} is not a file under ${location.root}.`);
    let set = 0;
    for (const a of assignments) {
      const m = ASSIGNMENT.exec(a);
      if (!m) throw new Error(`Cannot read "${a}". Write field=value, field+=value, field-=value or field= to clear.`);
      const [, fieldKey, op, text] = m;
      const field = details.fieldsByKey.get(fieldKey);
      if (!field) throw new Error(`"${fieldKey}" is not a field of this document library. Its fields: ${details.fields.map((f) => f.key).join(', ')}.`);
      const value = valueFromText(field, text);
      if (op === '=') details.set(key, fieldKey, value);
      else {
        if (field.kind !== 'names' && field.kind !== 'choices') throw new Error(`${field.label} holds one value; use ${fieldKey}=value.`);
        const current = details.record(key)?.[fieldKey];
        const have = Array.isArray(current) ? current : [];
        const given = Array.isArray(value) ? value : [];
        const same = (/** @type {unknown} */ x, /** @type {unknown} */ y) => JSON.stringify(x) === JSON.stringify(y);
        const next = op === '+=' ? [...have, ...given.filter((g) => !have.some((c) => same(c, g)))] : have.filter((c) => !given.some((g) => same(c, g)));
        details.set(key, fieldKey, next);
      }
      set++;
    }
    await details.save();
    console.log(`Set ${set} field${set === 1 ? '' : 's'} on ${key} (${location.mode === 'beside' ? location.file : `in the app's saved work for ${location.root}`}).`);
  } catch (err) {
    fail(err);
  }
};

/**
 * @param {string} where
 * @param {{format: 'table'|'json'}} options
 */
export const detailsFieldsCLI = async (where, options) => {
  try {
    const { location, details } = await sessionAt(where);
    if (options.format === 'json') {
      console.log(JSON.stringify({ root: location.root, fields: details.fields }, null, 1));
      return;
    }
    printTable(['key', 'label', 'kind', 'choices'], details.fields.map((f) => [f.key, f.label, f.kind, (f.choices ?? []).join('; ')]));
  } catch (err) {
    fail(err);
  }
};

/** @param {string} where */
export const detailsVerifyCLI = async (where) => {
  try {
    const { location, details } = await sessionAt(where);
    const path = (await import('node:path')).default;
    const present = await presentKeys(location.root, details);
    let hashed = 0;
    for (const [key, rec] of Object.entries(details.docs)) {
      if (!present.has(key) || rec.hash) continue;
      rec.hash = await hashFile(path.join(location.root, ...key.split('/')));
      hashed++;
    }
    // Match LibraryIngest._ingest on duplicate-byte ties by consuming the first unrecorded file in path order.
    const orphans = orphanKeys(details.data, present).sort();
    const moved = [];
    const extensions = new Set(orphans.filter((k) => typeof details.docs[k].hash === 'string').map((k) => path.extname(k).toLowerCase()));
    if (extensions.size) {
      /** @type {Map<string, string[]>} */
      const byHash = new Map();
      for (const key of await listDocKeys(location.root, extensions)) {
        if (details.docs[key]) continue;
        const hash = await hashFile(path.join(location.root, ...key.split('/')));
        byHash.set(hash, [...(byHash.get(hash) ?? []), key]);
      }
      for (const key of orphans) {
        const { hash } = details.docs[key];
        const to = typeof hash === 'string' ? byHash.get(hash)?.shift() : undefined;
        if (!to) continue;
        details.docs[to] = details.docs[key];
        delete details.docs[key];
        moved.push([key, to]);
      }
    }
    await details.save();
    const left = orphanKeys(details.data, present);
    const problems = detailProblems(details.data);
    console.log(`${Object.keys(details.docs).length} records · ${hashed} hash${hashed === 1 ? '' : 'es'} filled in · ${moved.length} moved · ${left.length} without a document${left.length ? ' (scribe details prune drops them)' : ''}`);
    for (const [from, to] of moved) console.log(`moved: ${from} → ${to}`);
    for (const key of left) console.log(`gone: ${key}`);
    for (const p of problems) console.log(`problem: ${p.key} · ${p.field} ${p.problem}`);
  } catch (err) {
    fail(err);
  }
};

/** @param {string} where */
export const detailsPruneCLI = async (where) => {
  try {
    const { location, details } = await sessionAt(where);
    const present = await presentKeys(location.root, details);
    const gone = orphanKeys(details.data, present);
    for (const key of gone) delete details.docs[key];
    await details.save();
    console.log(`Dropped ${gone.length} record${gone.length === 1 ? '' : 's'} without a document.`);
    for (const key of gone) console.log(`dropped: ${key}`);
  } catch (err) {
    fail(err);
  }
};

/**
 * @param {string} root
 * @param {{beside?: boolean}} options
 */
export const detailsInitCLI = async (root, options) => {
  try {
    const fs = (await import('node:fs')).default;
    const path = (await import('node:path')).default;
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`${root} is not a directory.`);
    const real = fs.realpathSync.native(path.resolve(root));
    const above = await findRoot(real);
    if (above && above.root !== real) throw new Error(`${real} is inside ${above.root}, which already keeps the details of every document under it.`);
    if (above && options.beside && above.mode !== 'beside') throw new Error(`${above.root} already keeps its details in the app. Choose "Beside the documents" under Library Storage in the app to move them.`);
    const location = above ?? await initDetails(real, { beside: !!options.beside });
    const details = openDetails(location);
    await details.load();
    if (details.text === null) await details.io.write(serializeDetails(details.data));
    console.log(`${above ? 'Already a document library root' : 'Initialized'}: ${location.root}\n${location.mode === 'beside' ? 'Details beside the documents' : `Details in the desktop app's saved work (id ${location.id})`}: ${location.file}`);
  } catch (err) {
    fail(err);
  }
};
