import { slotIcon } from '../js/controls/icons.js';
import {
  fieldValueProblem, formatName, isBlankValue, parseName, sameValue, valueFromText,
} from '../../js/docDetails.js';
import { titleOf } from './libraryStore.js';

/**
 * @typedef {import('../../js/docDetails.js').DetailField} DetailField
 * @typedef {import('../../js/docDetails.js').DetailName} DetailName
 * @typedef {import('../../js/docDetails.js').DocDetails} DocDetails
 * @typedef {{relPath: string, entry: import('./libraryStore.js').LibraryDocEntry}} DetailDoc
 */

/**
 * A field's editor while it is open in its row.
 * @typedef {Object} OpenEditor
 * @property {DetailField} field
 * @property {DocDetails} details - The session it was opened on.
 * @property {string[]} docs - The paths of the documents it was opened for.
 * @property {unknown} initial - The value those documents shared when it opened, or undefined when they differed or had none.
 * @property {() => ({value: unknown} | {problem: string})} draft - What it holds now, or why the field cannot take that.
 */

/**
 * The suggestion list while an editor has it open.
 * @typedef {Object} OpenList
 * @property {HTMLTextAreaElement} input
 * @property {HTMLElement} row
 * @property {HTMLElement[]} items
 * @property {number} active - The index of the row the arrow keys reached, or -1.
 */

// Opening a native context menu can swallow pointerup.
const PRESS_END_EVENTS = ['pointerup', 'pointercancel', 'contextmenu'];
/** Duration in ms of the section body's CSS fold transition. */
const FOLD_MS = 180;

/**
 * Build the Details section of a document library view.
 * @param {Object} deps
 * @param {HTMLElement} deps.menuHost - The element the suggestion list mounts in, which must span the window.
 * @param {string} deps.checkSvg
 * @param {boolean} deps.readOnly
 * @param {boolean} deps.open - Whether the section starts unfolded.
 * @param {(open: boolean) => void} deps.onToggle - Called when the user folds or unfolds the section.
 * @param {() => boolean} deps.shown
 * @param {() => boolean} deps.landing - Whether the view fills the window.
 * @param {() => ?DocDetails} deps.getDetails
 * @param {() => DetailDoc[]} deps.getDocs
 * @param {(relPath: string) => boolean} deps.inManifest
 * @param {() => Promise<boolean>} deps.ensureWritable - Resolves false when the details file may not be written.
 * @param {() => string} deps.rootName
 * @param {(n: number) => string} deps.fmtBytes
 * @param {(message: string) => void} deps.showToast
 * @returns {{elem: HTMLElement, sync: () => void, dataChanged: () => void, destroy: () => void}}
 *   `sync` redraws the section from the view's state.
 *   `dataChanged` tells it the details themselves changed.
 */
export function createDetailsSection({
  menuHost, checkSvg, readOnly, open: startOpen, onToggle, shown, landing, getDetails, getDocs, inManifest, ensureWritable, rootName, fmtBytes, showToast,
}) {
  let open = startOpen;
  let committing = false;
  /** @type {?string} The field whose value takes the keyboard focus at the next redraw. */
  let focusKey = null;
  /** @type {DetailDoc[]} */
  let shownDocs = [];
  /** @type {Map<string, {sig: string, elem: HTMLElement, editor: ?OpenEditor}>} */
  const rows = new Map();
  /** Whether a pointer is down that was pressed on the section. */
  let pressing = false;
  /** @type {Array<() => void>} The changes to the rows that wait for the press to end. */
  const heldUpdates = [];
  /** @type {?OpenList} */
  let suggest = null;
  /** @type {number} Timer ID for the active fold transition. */
  let foldTimer = 0;

  const elem = document.createElement('div');
  elem.className = 'scribe-library-details';
  elem.hidden = true;
  const head = document.createElement('div');
  head.className = 'scribe-library-details-head';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'scribe-library-details-toggle';
  toggle.innerHTML = `${slotIcon('chevron12')}<span>Details</span>`;
  head.appendChild(toggle);
  const body = document.createElement('div');
  body.className = 'scribe-library-details-body';
  const none = document.createElement('div');
  none.className = 'none';
  none.textContent = 'No document selected';
  const who = document.createElement('div');
  who.className = 'who';
  const whoName = document.createElement('div');
  whoName.className = 'n';
  const whoMeta = document.createElement('div');
  whoMeta.className = 'm';
  who.append(whoName, whoMeta);
  const form = document.createElement('div');
  form.className = 'form';
  body.append(none, who, form);
  elem.append(head, body);

  const list = document.createElement('div');
  list.className = 'scribe-library-details-list';
  list.setAttribute('role', 'listbox');
  list.style.display = 'none';
  list.addEventListener('mousedown', (e) => e.preventDefault());
  menuHost.appendChild(list);

  /**
   * Make a blur's change to the rows once the click that caused the blur has been delivered.
   * @param {() => void} update
   */
  const afterClick = (update) => {
    // Rows that move while the press is held make its click land on another element.
    if (pressing) heldUpdates.push(update);
    // A tap blurs after its pointerup, with its click still to come in the same task.
    else setTimeout(update, 0);
  };
  const endPress = () => {
    if (!pressing) return;
    pressing = false;
    // The click of a press is dispatched after its pointerup, in the same task.
    setTimeout(() => {
      for (const update of heldUpdates.splice(0)) update();
    }, 0);
  };
  elem.addEventListener('pointerdown', () => { pressing = true; }, true);
  for (const type of PRESS_END_EVENTS) document.addEventListener(type, endPress, true);

  /**
   * The value the shown documents share for a field, and whether they differ on it.
   * @param {DocDetails} details
   * @param {string} key
   * @returns {{first: unknown, mixed: boolean}}
   */
  const sharedValue = (details, key) => {
    const values = shownDocs.map((d) => {
      const v = details.record(d.relPath)?.[key];
      return isBlankValue(v) ? undefined : v;
    });
    const firstJson = JSON.stringify(values[0]);
    const mixed = values.some((v) => v !== values[0] && JSON.stringify(v) !== firstJson);
    return { first: mixed ? undefined : values[0], mixed };
  };

  /**
   * The values a choice or choices field offers.
   * Its own choices come first, then every value a document in the folder holds.
   * @param {DocDetails} details
   * @param {DetailField} field
   * @returns {string[]}
   */
  const offered = (details, field) => {
    const values = new Set(field.choices ?? []);
    for (const rec of Object.values(details.docs)) {
      const v = rec[field.key];
      for (const s of Array.isArray(v) ? v : [v]) if (typeof s === 'string' && s) values.add(s);
    }
    return [...values];
  };

  /**
   * Set one field on documents and save.
   * @param {DetailField} field
   * @param {unknown} value - A blank value clears the field.
   * @param {?string[]} relPaths - The documents' paths, or null for the documents shown.
   * @param {boolean} redraw - False when the caller is itself redrawing.
   */
  const commit = async (field, value, relPaths, redraw) => {
    const details = getDetails();
    if (!details) {
      if (redraw) render();
      return;
    }
    let failure = '';
    committing = true;
    try {
      // A path the manifest dropped while its editor was open would get a record for a document that is gone.
      for (const relPath of relPaths ?? shownDocs.map((d) => d.relPath)) if (inManifest(relPath)) details.set(relPath, field.key, value);
    } catch (err) {
      failure = err instanceof Error ? err.message.replace(/\.$/, '') : 'the value could not be set';
    }
    committing = false;
    if (redraw) render();
    if (!failure) {
      // Asked before any other wait, while the key press or click that committed still counts as a user gesture.
      if (await ensureWritable()) {
        try {
          await details.save();
        } catch (err) {
          failure = err instanceof Error ? err.message.replace(/\.$/, '') : 'the details file could not be written';
        }
      } else {
        failure = `editing ${rootName()} wasn't allowed`;
      }
    }
    if (failure) {
      await details.load().catch(() => {});
      showToast(`Couldn't save the details — ${failure}.`);
    }
  };

  /** Position the open suggestion list against its editor. */
  const placeList = () => {
    if (!suggest) return;
    const host = menuHost.getBoundingClientRect();
    const at = suggest.input.getBoundingClientRect();
    list.style.width = `${Math.min(at.width, 260)}px`;
    const h = list.offsetHeight;
    let left;
    let top;
    if (landing()) {
      const under = at.bottom + 2 + h <= host.bottom - 4;
      top = under ? at.bottom + 2 : Math.max(host.top + 4, suggest.row.getBoundingClientRect().top - 2 - h);
      left = at.left;
    } else {
      left = /** @type {HTMLElement} */ (elem.parentElement).getBoundingClientRect().right + 6;
      top = at.top - 4;
      if (top + h > host.bottom - 4) top = Math.max(host.top + 4, host.bottom - 4 - h);
    }
    list.style.top = `${top - host.top}px`;
    list.style.left = `${Math.max(4, Math.min(left - host.left, host.width - list.offsetWidth - 4))}px`;
  };
  const hideList = () => {
    list.style.display = 'none';
    list.replaceChildren();
    suggest = null;
  };

  /**
   * Put a field's editor in place of its value.
   * @param {DetailField} field
   * @param {HTMLElement} valueElem
   * @param {unknown} initial - The value every shown document shares, or undefined when they differ or have none.
   */
  const startEdit = (field, valueElem, initial) => {
    const details = getDetails();
    const row = rows.get(field.key);
    if (!details || !row) return;
    const box = document.createElement('div');
    box.className = 'editor';
    const error = document.createElement('div');
    error.className = 'error';
    error.hidden = true;
    // A content-sized <textarea> wraps multi-line values in place instead of collapsing them to one line like <input>.
    const input = document.createElement('textarea');
    input.rows = 1;
    input.className = 'input';
    input.setAttribute('aria-label', field.label);
    const listed = field.kind === 'choice' || field.kind === 'choices';
    const values = listed ? offered(details, field) : [];
    /**
     * A typed value in the offered spelling, or as typed.
     * @param {string} text
     */
    const spelled = (text) => values.find((c) => c.toLowerCase() === text.toLowerCase()) ?? text;
    /** @type {() => unknown} The editor's value, which throws where its text cannot be read as one. */
    let read;
    if (field.kind === 'names') {
      input.placeholder = 'Family, Given';
      const names = /** @type {DetailName[]} */ (Array.isArray(initial) && fieldValueProblem(field, initial) === null ? initial : []);
      input.value = names.map((n) => formatName(n)).join('\n');
      read = () => input.value.split('\n').map((s) => s.trim()).filter(Boolean).map(parseName);
    } else {
      if (field.kind === 'date') input.placeholder = 'YYYY, YYYY-MM or YYYY-MM-DD';
      else if (field.kind === 'choices') input.placeholder = 'Separate with commas';
      if (Array.isArray(initial)) input.value = initial.join(', ');
      else if (initial !== undefined) input.value = String(initial);
      read = () => {
        const text = input.value.replace(/\s*\n\s*/g, ' ');
        if (field.kind === 'choices') return text.split(/[,;]/).map((s) => spelled(s.trim())).filter(Boolean);
        return field.kind === 'choice' ? spelled(text.trim()) || undefined : valueFromText(field, text);
      };
    }
    /** @type {OpenEditor} */
    const editor = {
      field,
      details,
      docs: shownDocs.map((d) => d.relPath),
      initial,
      draft: () => {
        let value;
        try {
          value = read();
        } catch (err) {
          return { problem: err instanceof Error ? err.message : `${field.label} cannot hold that.` };
        }
        const problem = fieldValueProblem(field, value);
        return problem ? { problem: `${field.label} ${problem}.` } : { value: isBlankValue(value) ? undefined : value };
      },
    };
    row.editor = editor;
    /** @param {boolean} refocus */
    const close = (refocus) => {
      if (rows.get(field.key)?.editor !== editor) return;
      rows.delete(field.key);
      if (refocus) focusKey = field.key;
      render();
    };
    /**
     * Save what the editor holds and close it, or say why the field cannot take that and leave it open.
     * @param {boolean} refocus - Whether the field's value takes the keyboard focus back.
     */
    const attempt = (refocus) => {
      if (rows.get(field.key)?.editor !== editor) return;
      const draft = editor.draft();
      if ('problem' in draft) {
        error.textContent = draft.problem;
        error.hidden = false;
        // The message moves the rows under it, and with them the editor an open list hangs from.
        placeList();
        return;
      }
      // An untouched editor must write nothing, since one opened empty on documents that differ would otherwise clear them all.
      if (sameValue(draft.value, initial)) {
        close(refocus);
        return;
      }
      rows.delete(field.key);
      if (refocus) focusKey = field.key;
      commit(field, draft.value, editor.docs, true);
    };

    /** Where the item being typed starts in a choices field. */
    const itemStart = () => Math.max(input.value.lastIndexOf(','), input.value.lastIndexOf(';')) + 1;
    /** Whether the user has typed since the editor opened. */
    let typedSince = false;
    /** The text the list matches. */
    const typed = () => (!typedSince ? '' : field.kind === 'choices' ? input.value.slice(itemStart()) : input.value).trim();
    /**
     * Take an offered value as the value, or as the item being typed, and save.
     * @param {string} text
     */
    const take = (text) => {
      if (field.kind === 'choices') {
        const head = input.value.slice(0, itemStart());
        input.value = head ? `${head} ${text}` : text;
      } else input.value = text;
      attempt(true);
    };
    /** Show the offered values that match the typed text, the current value checked. */
    const showList = () => {
      const q = typed().toLowerCase();
      const ranked = values.map((c) => ({ c, rank: c.toLowerCase().startsWith(q) ? 0 : c.toLowerCase().includes(q) ? 1 : -1 })).filter((x) => x.rank >= 0).sort((a, b) => a.rank - b.rank);
      list.replaceChildren();
      /** @type {HTMLElement[]} */
      const items = [];
      for (const { c } of ranked) {
        const item = document.createElement('div');
        item.className = field.kind === 'choice' && c === initial ? 'row on' : 'row';
        item.setAttribute('role', 'option');
        item.dataset.value = c;
        const text = document.createElement('span');
        text.className = 't';
        const at = q ? c.toLowerCase().indexOf(q) : -1;
        if (at < 0) text.textContent = c;
        else {
          const hit = document.createElement('b');
          hit.textContent = c.slice(at, at + q.length);
          text.append(c.slice(0, at), hit, c.slice(at + q.length));
        }
        item.appendChild(text);
        item.insertAdjacentHTML('beforeend', checkSvg);
        item.addEventListener('click', () => take(c));
        list.appendChild(item);
        items.push(item);
      }
      if (!items.length) {
        const noneRow = document.createElement('div');
        noneRow.className = 'none';
        noneRow.textContent = q ? `Press Enter to use "${typed()}"` : 'No suggestions';
        list.appendChild(noneRow);
      }
      list.style.display = '';
      suggest = { input, row: row.elem, items, active: -1 };
      placeList();
    };

    input.addEventListener('input', () => {
      typedSince = true;
      if (listed) showList();
    });
    // Normalize pasted whitespace to match read() so closing the editor does not rewrap the text.
    input.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text/plain') ?? '';
      const before = input.value.slice(0, input.selectionStart);
      const after = input.value.slice(input.selectionEnd);
      let fixed = text.replace(/\s*[\r\n]+\s*/g, field.kind === 'names' ? '\n' : ' ');
      if (!before.trim() || /\n\s*$/.test(before)) fixed = fixed.trimStart();
      if (!after.trim() || /^\s*\n/.test(after)) fixed = fixed.trimEnd();
      if (fixed === text) return;
      e.preventDefault();
      // Unlike setting the value, insertText keeps the paste on the editor's undo stack.
      document.execCommand('insertText', false, fixed);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (suggest?.input !== input || !suggest.items.length) return;
        e.preventDefault();
        const n = suggest.items.length;
        suggest.active = (suggest.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        suggest.items.forEach((item, i) => {
          item.classList.toggle('hi', i === suggest?.active);
          item.setAttribute('aria-selected', String(i === suggest?.active));
        });
        suggest.items[suggest.active].scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        if (field.kind === 'names' && !e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        if (suggest?.input === input && suggest.active >= 0) take(suggest.items[suggest.active].dataset.value ?? '');
        else attempt(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    });
    input.addEventListener('blur', () => afterClick(() => attempt(false)));
    box.append(input, error);
    valueElem.replaceWith(box);
    input.focus({ preventScroll: true });
    if (field.kind === 'names') input.setSelectionRange(input.value.length, input.value.length);
    else input.select();
    if (field.kind === 'choice') showList();
  };

  function render() {
    const visible = shown();
    elem.hidden = !visible;
    elem.classList.toggle('open', visible && open);
    elem.classList.toggle('landing', landing());
    toggle.setAttribute('aria-expanded', String(open));
    const details = visible && open ? getDetails() : null;
    const docs = details ? getDocs() : [];
    const docsKey = docs.map((d) => d.relPath).join('\n');
    for (const [key, entry] of rows) {
      const { editor } = entry;
      if (!editor || (editor.details === details && editor.docs.join('\n') === docsKey)) continue;
      // An editor whose documents are no longer shown gets no blur, so what it holds is saved here.
      rows.delete(key);
      const draft = editor.draft();
      // Nothing is saved once another root folder is open, whose documents may share these paths.
      if ('value' in draft && !sameValue(draft.value, editor.initial) && editor.details === getDetails()) commit(editor.field, draft.value, editor.docs, false);
    }
    shownDocs = docs;
    if (!details) {
      hideList();
      rows.clear();
      focusKey = null;
      if (!(visible && !open && elem.classList.contains('folding'))) form.replaceChildren();
      return;
    }
    none.hidden = docs.length > 0;
    who.hidden = !none.hidden;
    form.hidden = !none.hidden;
    if (!docs.length) {
      hideList();
      rows.clear();
      form.replaceChildren();
      focusKey = null;
      return;
    }
    let pages = 0;
    let bytes = 0;
    for (const d of docs) {
      pages += d.entry.pageCount || 0;
      bytes += d.entry.size || 0;
    }
    whoName.textContent = docs.length === 1 ? titleOf(docs[0].relPath) : `${docs.length} documents selected`;
    whoName.title = docs.length === 1 ? docs[0].relPath : '';
    whoMeta.textContent = pages ? `${pages} page${pages === 1 ? '' : 's'} · ${fmtBytes(bytes)}` : fmtBytes(bytes);

    /** @type {HTMLElement[]} */
    const wanted = [];
    for (const field of details.fields) {
      const { first, mixed } = sharedValue(details, field.key);
      if (readOnly && !mixed && first === undefined) continue;
      const sig = `${field.kind}|${field.label}|${mixed}|${JSON.stringify(first)}`;
      const kept = rows.get(field.key);
      if (kept && (kept.editor || kept.sig === sig)) {
        wanted.push(kept.elem);
        continue;
      }
      const row = document.createElement('div');
      row.className = `field ${field.kind}`;
      row.dataset.field = field.key;
      rows.set(field.key, { sig, elem: row, editor: null });
      wanted.push(row);
      if (field.kind === 'bool') {
        const label = document.createElement('label');
        label.className = 'check';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = first === true;
        box.indeterminate = mixed;
        box.disabled = readOnly;
        box.addEventListener('change', () => commit(field, box.checked, null, true));
        const text = document.createElement('span');
        text.textContent = field.label;
        label.append(box, text);
        row.appendChild(label);
        continue;
      }
      const label = document.createElement('div');
      label.className = 'label';
      label.textContent = field.label;
      const line = document.createElement('div');
      line.className = 'line';
      const value = document.createElement('div');
      value.className = 'value';
      // Another program may have written a value that does not fit the field's kind.
      const fits = fieldValueProblem(field, first) === null;
      let said = 'not set';
      if (mixed) {
        said = 'mixed';
        const span = document.createElement('span');
        span.className = 'mixed';
        span.textContent = 'Mixed';
        value.appendChild(span);
      } else if (first === undefined) {
        value.classList.add('empty');
        value.textContent = `Add ${field.label === field.label.toUpperCase() ? field.label : field.label.toLowerCase()}`;
      } else if (fits && field.kind === 'names') {
        const names = /** @type {DetailName[]} */ (first).map((n) => formatName(n));
        said = names.join('; ');
        for (const n of names) {
          const span = document.createElement('span');
          span.textContent = n;
          value.appendChild(span);
        }
      } else if (fits && field.kind === 'choices') {
        said = /** @type {string[]} */ (first).join(', ');
        for (const choice of /** @type {string[]} */ (first)) {
          const span = document.createElement('span');
          span.className = 'token';
          span.textContent = choice;
          value.appendChild(span);
        }
      } else {
        said = typeof first === 'string' ? first : JSON.stringify(first);
        value.textContent = said;
      }
      line.appendChild(value);
      // Only a web address gets the open action, so a stored value can never run as a script.
      if (field.kind === 'link' && typeof first === 'string' && /^https?:\/\//i.test(first)) {
        const openLink = document.createElement('a');
        openLink.className = 'open';
        openLink.href = first;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        openLink.title = 'Open link';
        openLink.setAttribute('aria-label', 'Open link');
        openLink.innerHTML = slotIcon('external16');
        line.appendChild(openLink);
      }
      row.append(label, line);
      if (readOnly) continue;
      value.tabIndex = 0;
      value.setAttribute('role', 'button');
      value.setAttribute('aria-label', `${field.label}: ${said}`);
      value.addEventListener('click', () => {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && value.contains(selection.anchorNode)) return;
        startEdit(field, value, first);
      });
      value.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        startEdit(field, value, first);
      });
    }
    for (const key of [...rows.keys()]) if (!wanted.includes(/** @type {{elem: HTMLElement}} */ (rows.get(key)).elem)) rows.delete(key);
    // A row that did not change keeps its node and its place, so a click under way on it still lands and an editor in it keeps the focus.
    // The replaced rows leave first, since a new row put in ahead of a stale one would make every later row move.
    for (const child of [...form.children]) if (!wanted.includes(/** @type {HTMLElement} */ (child))) child.remove();
    wanted.forEach((row, i) => {
      if (form.children[i] !== row) form.insertBefore(row, form.children[i] ?? null);
    });
    if (focusKey) {
      /** @type {?HTMLElement} */ (rows.get(focusKey)?.elem.querySelector('.value'))?.focus();
      focusKey = null;
    }
    if (suggest && !suggest.input.isConnected) hideList();
    else placeList();
  }

  /** How far the body was scrolled when it folded. */
  let foldedScroll = 0;
  toggle.addEventListener('click', () => {
    open = !open;
    onToggle(open);
    if (!open) foldedScroll = body.scrollTop;
    elem.classList.add('folding');
    clearTimeout(foldTimer);
    foldTimer = window.setTimeout(() => {
      elem.classList.remove('folding');
      if (!open) form.replaceChildren();
    }, FOLD_MS + 20);
    render();
    // form is empty until render() rebuilds the rows, so scrollTop must be restored after render().
    if (open) body.scrollTop = foldedScroll;
  });

  return {
    elem,
    sync: render,
    dataChanged: () => {
      // A redraw between a commit's records would give the focus to a row that the next redraw replaces.
      if (!committing) render();
    },
    destroy: () => {
      clearTimeout(foldTimer);
      for (const type of PRESS_END_EVENTS) document.removeEventListener(type, endPress, true);
      list.remove();
      elem.remove();
    },
  };
}
