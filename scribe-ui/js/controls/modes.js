import { whenTextArrived } from './tools.js';

/** Modes unavailable in the phone UI. */
const PHONE_LACKS = new Set(['extractTables', 'export', 'compare', 'proofread']);

/**
 * Configuration and tool controller for a registered viewer mode.
 * @typedef {Object} ModeEntry
 * @property {{toolbarElem: HTMLElement, setOn: (on: boolean) => void, isOn: () => boolean,
 *   docChanged?: (viewer?: import('../../viewer.js').ScribeViewer) => void, ended?: () => void, restart?: () => void}} tool
 * @property {'edit'|'stay'} kind - A content-editing mode changes what the document prints.
 *   A staying mode reads it.
 * @property {boolean} [waits] - Whether the mode waits for the document's text to arrive.
 * @property {() => Array<?Object>} [waitDocs] - Documents whose text to wait for when not just the active document.
 * @property {boolean} [saves] - Whether the mode bar offers Save and Discard, measured from the session's starting history depth.
 * @property {boolean} [emptyOk] - Whether the mode can run on a document with no pages.
 */

/**
 * @typedef {Object} ModeSession
 * @property {number} baseline - The history depth the session began at.
 * @property {boolean} dirtyAtStart - Whether the tab had unsaved edits when the session began.
 * @property {boolean} editedAtStart - Whether the document counted as edited when the session began.
 * @property {boolean} recognizedAtStart - Whether a recognition run was waiting to be checkpointed when the session began.
 */

/**
 * Mode state for an open document tab, or the stand-in record when the viewer runs without tabs.
 * @typedef {Object} ModeTabRecord
 * @property {import('../../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @property {string} name
 * @property {?string} [mode]
 * @property {?ModeSession} [session]
 * @property {?import('../../../js/containers/scribeDoc.js').ScribeDoc} [modePair]
 * @property {boolean} [preview]
 * @property {boolean} [unsaved]
 * @property {number} [libraryOwner]
 * @property {string} [libraryHash]
 * @property {boolean} [libraryDirty]
 * @property {boolean} [libraryRecognized]
 * @property {number} [draftOwner] - Set on a new PDF not yet saved, which exists only inside its Edit Pages session.
 */

/**
 * Create the tool-mode controller for `app`.
 * @param {import('../../basic-viewer/pdf-viewer.js').ScribePDFViewer} app
 */
export function createModeController(app) {
  /** @type {Map<string, ModeEntry>} */
  const entries = new Map();
  /** Generation counter incremented on each mode change to cancel stale async activations. */
  let picks = 0;
  /** Whether `pick` is transitioning directly from one mode to another. */
  let switching = false;
  /**
   * Replacement preview tab inheriting an active staying mode across a preview swap.
   * @type {?Object}
   */
  let carried = null;

  /**
   * Fallback tab record for a document loaded without tabs.
   * @type {?Object}
   */
  let loose = null;
  const activeTab = () => {
    if (app._activeTab >= 0 && app._tabs[app._activeTab]) return app._tabs[app._activeTab];
    const { doc } = app;
    if (!doc) return null;
    if (!loose || loose.doc !== doc) {
      if (loose?.mode) entries.get(loose.mode)?.tool.ended?.();
      loose = {
        doc, name: 'This document', mode: null, session: null, modePair: null,
      };
    }
    return loose;
  };
  /**
   * The record of the lane tab showing `doc`, or the stand-in record when the document has no tab.
   * @param {?Object} doc
   */
  const recordOf = (doc) => (doc ? app._tabs.find((t) => (t.group || 0) === 0 && t.doc === doc) ?? (loose?.doc === doc ? loose : null) : null);
  const current = () => {
    for (const [key, e] of entries) if (e.tool.isOn()) return key;
    return null;
  };
  /** @param {Object} tab */
  const depth = (tab) => tab.doc.docHistory.undoStack.length;
  /**
   * The line editor, when its open line or its commit in flight belongs to `tab`'s document.
   * @param {?Object} tab
   */
  const editorOn = (tab) => {
    const ed = app.scribe._editTextLineEditor;
    if (!ed || !tab) return null;
    return ed.openDoc() === tab.doc || ed.inFlight()?.doc === tab.doc ? ed : null;
  };
  /**
   * Whether `tab`'s mode is suspended by a full-pane view or the phone UI.
   * @param {?Object} tab
   */
  const suspendedBy = (tab) => app._modesCovered || (app._phoneUi && tab?.mode === 'editPages');
  /** @param {?Object} tab */
  const dirty = (tab) => {
    if (!tab?.session) return false;
    if (depth(tab) !== tab.session.baseline) return true;
    const ed = editorOn(tab);
    return !!ed && (ed.inFlight()?.doc === tab.doc || (ed.openDoc() === tab.doc && ed.pending()));
  };
  /**
   * Whether undoing `entry` changes rendered page pixels.
   * @param {Object} entry
   * @returns {boolean}
   */
  const rasterStep = (entry) => {
    if (entry.surface === 'content' || entry.surface === 'glyphs') return true;
    if (entry.surface === 'group') return (entry.children || []).some(rasterStep);
    const states = entry.surface === 'annot' ? entry.annotStates : null;
    return !!states && [...states.before, ...states.after].some((page) => Array.isArray(page) && page.some((a) => a && a.type === 'stamp'));
  };
  const sync = () => {
    app._syncModeBanner();
    app._renderTabs();
    // Defer so _closeEndedDrafts() does not nest inside an in-progress _closeTab and make the outer splice remove another tab.
    setTimeout(() => app._closeEndedDrafts(), 0);
  };
  /** @param {?Object} tab */
  const setFence = (tab) => { app.scribe.undoFloor = tab?.session ? tab.session.baseline : 0; };

  /** Turn the live tool off, leaving every tab's record as it is. */
  const turnOff = () => {
    const key = current();
    if (key) /** @type {ModeEntry} */ (entries.get(key)).tool.setOn(false);
    app.scribe.undoFloor = 0;
    return key;
  };

  /**
   * End the mode a tab holds, live or suspended, with its edits as they stand.
   * @param {Object} tab
   */
  const end = (tab) => {
    picks += 1;
    if (tab.mode && current() === tab.mode && app.doc === tab.doc) turnOff();
    if (tab.mode) entries.get(tab.mode)?.tool.ended?.();
    const hadSession = !!tab.session;
    tab.mode = null;
    tab.session = null;
    tab.modePair = null;
    // Queued text recognition waits for active edit sessions to end, so notify each document library instance after clearing the session.
    if (hadSession) for (const inst of app._libraryInstances) inst.sessionEnded?.();
  };

  /**
   * Commit the open line, write the session's edits and end it.
   * @param {Object} tab
   * @returns {Promise<boolean>} Whether the line committed and the session ended.
   */
  const saveSession = async (tab) => {
    const ed = editorOn(tab);
    if (ed) {
      await ed.commit().catch(() => {});
      if (ed.openDoc() === tab.doc && ed.pending()) return false;
    }
    if (!(await app._flushSession(tab))) return false;
    end(tab);
    sync();
    return true;
  };

  /**
   * Unwind a session to the depth it began at and end it.
   * @param {Object} tab
   */
  const discardSession = async (tab) => {
    const s = tab.session;
    const { doc } = tab;
    if (s && doc) {
      // Wait for any in-flight line commit so the undo loop unwinds it too.
      const ed = editorOn(tab);
      const flight = ed?.inFlight();
      if (flight && flight.doc === doc) await flight.promise.catch(() => {});
      if (ed && ed.openDoc() === doc) ed.revert();
      const live = tab === activeTab() ? app.scribe : null;
      const stack = doc.docHistory.undoStack;
      // A page op's viewer-level undo rebuilds every page, so a session of page ops alone rebuilds once, on the last undo.
      // A text or graphics edit refreshes just its own pages, so a session holding one unwinds every step at the viewer level.
      const pagesOnly = stack.slice(s.baseline).every((e) => e.surface === 'page');
      let guard = 200;
      while (stack.length > s.baseline && guard > 0) {
        guard -= 1;
        const viewerStep = live && (!pagesOnly || stack.length === s.baseline + 1);
        if (viewerStep) {
          if (!live.undo()) break;
          continue;
        }
        const entry = stack[stack.length - 1];
        const res = doc.docHistory.undo();
        if (!res) break;
        // Direct history undo skips viewer raster refresh, so invalidate affected page caches directly.
        if (res.pages && rasterStep(entry)) for (const n of res.pages) doc.images.invalidatePageRender(n);
      }
      // A recognition that finished during the session still needs its checkpoint, so its marks stay set.
      if (!(tab.libraryRecognized && !s.recognizedAtStart)) {
        tab.libraryDirty = s.dirtyAtStart;
        doc._libraryEdited = s.editedAtStart;
      }
    }
    end(tab);
    sync();
  };

  /**
   * Ask the question for a dirty session and act on the answer.
   * @param {Object} tab
   * @param {'leave'|'close'} kind
   * @returns {Promise<boolean>} Whether the session was saved or discarded, so the caller may go on.
   */
  const settle = async (tab, kind) => {
    const answer = await app._askSession([tab], kind);
    if (answer === 'cancel') return false;
    if (answer === 'save') return saveSession(tab);
    await discardSession(tab);
    return true;
  };

  /**
   * Turn a mode on in the lane, ending the one the active tab holds.
   * @param {string} key
   * @returns {Promise<boolean>} Whether the mode is on when the pick settles.
   */
  const pick = async (key) => {
    const e = entries.get(key);
    if (!e) return false;
    if (current() === key) return true;
    const held = activeTab();
    if (held && dirty(held) && !(await settle(held, 'leave'))) return false;
    if (app._activeGroup === 1) app._setActiveGroup(0);
    const token = ++picks;
    const { doc } = app;
    if (!doc || (doc.pageMetrics.length === 0 && !e.emptyOk)) return false;
    if (e.waits) {
      const docs = (e.waitDocs ? e.waitDocs() : [doc]).filter(Boolean);
      const oks = await Promise.all(docs.map((d) => whenTextArrived(d)));
      if (oks.some((ok) => !ok) || token !== picks || app.doc !== doc) return false;
      if (e.waitDocs && e.waitDocs().some((d) => !d || /** @type {import('../../basic-viewer/pdf-viewer.js').ProvisionalDocHooks} */ (d)._textArriving)) return false;
    }
    const tab = activeTab();
    if (!tab || tab.doc !== doc) return false;
    switching = true;
    try {
      turnOff();
      if (tab.mode) entries.get(tab.mode)?.tool.ended?.();
      tab.mode = key;
      tab.session = e.saves ? {
        baseline: depth(tab), dirtyAtStart: !!tab.libraryDirty, editedAtStart: !!doc._libraryEdited, recognizedAtStart: !!tab.libraryRecognized,
      } : null;
      tab.modePair = key === 'compare' ? (app._rightGroup?.active?.doc ?? null) : null;
      // A content-editing mode keeps the tab, as an edit does, so the next preview does not replace the document it started on.
      if (e.kind === 'edit' && tab.preview) tab.preview = false;
      e.tool.setOn(true);
      setFence(tab);
    } finally {
      switching = false;
    }
    if (!e.tool.isOn()) {
      tab.mode = null;
      tab.session = null;
      tab.modePair = null;
    }
    sync();
    return e.tool.isOn();
  };

  /**
   * Turn a suspended tab's mode on again, once the tab's document is on screen.
   * @param {?Object} tab
   */
  const resume = (tab) => {
    if (!tab?.mode) return;
    const e = entries.get(tab.mode);
    if (!e) { tab.mode = null; return; }
    if (tab.mode === 'compare' && (app._rightGroup?.active?.doc ?? null) !== tab.modePair) {
      tab.mode = null;
      tab.modePair = null;
      return;
    }
    if (activeTab() !== tab || current() || suspendedBy(tab)) return;
    e.tool.setOn(true);
    setFence(tab);
    if (!e.tool.isOn()) {
      tab.mode = null;
      tab.session = null;
    }
    sync();
  };

  return {
    /**
     * @param {string} key
     * @param {ModeEntry} entry
     */
    register(key, entry) {
      entries.set(key, entry);
      const btn = entry.tool.toolbarElem;
      btn.addEventListener('click', () => {
        // Close the dropdown before `leave` or `pick` can pause on an unsaved-changes prompt.
        app._setModeTrackOpen?.(false);
        // Leaving comes before the disabled check, so a running mode can always be left from its row.
        if (current() === key) { this.leave().catch(() => {}); return; }
        if (btn.classList.contains('disabled')) return;
        pick(key).catch((err) => console.error(`The ${key} mode could not start.`, err));
      });
    },
    current,
    pick,
    /**
     * Leave the active mode, prompting first if its session has unsaved edits.
     * @returns {Promise<boolean>} Whether the mode was left.
     */
    async leave() {
      const key = current();
      if (!key) return true;
      const tab = activeTab();
      if (tab && dirty(tab)) return settle(tab, 'leave');
      if (tab) end(tab); else turnOff();
      sync();
      return true;
    },
    /**
     * Commit any open line, write the tab's saved work, and end the active session.
     * @returns {Promise<boolean>} Whether the session ended.
     */
    async save() {
      const tab = activeTab();
      if (!tab?.session || current() !== tab.mode) return false;
      return saveSession(tab);
    },
    /** Unwind the active session's edits and end the mode. */
    async discard() {
      const tab = activeTab();
      if (tab?.session && current() === tab.mode) await discardSession(tab);
    },
    /**
     * Save or discard a tab's session without the question, as a bulk answer applies it.
     * @param {Object} tab
     * @param {'save'|'discard'} answer
     * @returns {Promise<boolean>} Whether the session ended.
     */
    async settleTab(tab, answer) {
      if (!tab.session) return true;
      if (answer === 'save') return saveSession(tab);
      await discardSession(tab);
      return true;
    },
    /**
     * End the mode the active tab holds without a question, for a mode that keeps no session.
     * @param {string} key
     */
    endActive(key) {
      const tab = activeTab();
      if (current() !== key || !tab) return;
      end(tab);
      sync();
    },
    /**
     * End the mode a tab holds, live or suspended, when its session is clean or already answered.
     * @param {Object} tab
     */
    endTab(tab) {
      end(tab);
      sync();
    },
    /** Whether a pick is between ending one mode and starting the next. */
    switching: () => switching,
    /** @param {string} key */
    button: (key) => entries.get(key)?.tool.toolbarElem ?? null,
    /** The live mode's row, or null. */
    activeBtn: () => {
      const key = current();
      return key ? /** @type {ModeEntry} */ (entries.get(key)).tool.toolbarElem : null;
    },
    /** Every mode's row, in the order the modes were registered. */
    buttons: () => [...entries.values()].map((e) => e.tool.toolbarElem),
    /** @param {string} key */
    labelOf: (key) => entries.get(key)?.tool.toolbarElem.ariaLabel ?? key,
    /** Whether `key` names a content-editing mode. */
    edits: (key) => entries.get(key)?.kind === 'edit',
    /** Whether the live mode keeps a saving session, with Save and Discard as its exits. */
    sessionSaves: () => {
      const key = current();
      return !!key && !!entries.get(key)?.saves;
    },
    /**
     * The line editor's commit in flight on `tab`'s document, for a save to wait on, or null.
     * @param {Object} tab
     * @returns {?Promise<void>}
     */
    commitInFlight: (tab) => {
      const flight = app.scribe._editTextLineEditor?.inFlight();
      return flight && flight.doc === tab.doc ? flight.promise.catch(() => {}) : null;
    },
    /** The live saving session, or null. */
    session: () => {
      const tab = activeTab();
      return tab?.session && current() === tab.mode ? tab.session : null;
    },
    dirty,
    /** The active lane tab's record, or the stand-in record of a document shown with no tab. */
    activeRecord: activeTab,
    /** The lane tabs whose sessions hold unsaved edits, with the stand-in record of a tabless document among them. */
    dirtyTabs: () => {
      const tabs = app._tabs.filter((t) => (t.group || 0) === 0 && dirty(t));
      if (loose && loose.doc === app.doc && dirty(loose)) tabs.push(loose);
      return tabs;
    },
    /**
     * Reset `tab`'s session baseline to its current history depth.
     * @param {Object} tab
     */
    rebase(tab) {
      if (tab.session) tab.session.baseline = depth(tab);
    },
    /** @param {Object} tab */
    editsOf: (tab) => {
      if (!tab.session) return 0;
      const ed = editorOn(tab);
      const typed = ed && ed.openDoc() === tab.doc && ed.pending() ? 1 : 0;
      return Math.max(0, depth(tab) - tab.session.baseline) + typed;
    },
    /**
     * Transfer a staying mode from an outgoing preview tab to its replacement.
     * @param {Object} from
     * @param {Object} to
     */
    carry(from, to) {
      const e = from.mode ? entries.get(from.mode) : null;
      if (!e || e.kind !== 'stay' || from.mode === 'compare') return;
      to.mode = from.mode;
      from.mode = null;
      carried = current() === to.mode ? to : null;
    },
    /** Suspend the active mode before the lane switches documents. */
    laneDocChanging() {
      picks += 1;
      if (carried) return;
      // Clear any mode record whose tool turned itself off directly so returning to the tab does not revive it.
      const leaving = recordOf(app.doc);
      if (leaving?.mode && current() !== leaving.mode && !suspendedBy(leaving)) end(leaving);
      if (leaving?.mode === 'compare' && app._addressOpening) end(leaving);
      if (turnOff()) app._syncModeBanner();
    },
    /** Resume the incoming lane tab's mode, or re-derive a carried staying mode. */
    laneDocChanged() {
      const to = carried;
      carried = null;
      if (to) {
        if (activeTab() === to && current() === to.mode) {
          /** @type {ModeEntry} */ (entries.get(to.mode)).tool.docChanged?.();
          app._syncModeBanner();
        } else {
          turnOff();
          sync();
        }
        return;
      }
      resume(activeTab());
      app._syncModeBanner();
    },
    /**
     * Re-derive the active staying mode once `doc`'s text settles.
     * @param {Object} doc
     */
    laneTextSettled(doc) {
      if (app.doc !== doc) return;
      const key = current();
      if (!key || /** @type {ModeEntry} */ (entries.get(key)).kind === 'edit') return;
      /** @type {ModeEntry} */ (entries.get(key)).tool.docChanged?.();
      app._syncModeBanner();
    },
    /**
     * Suspend the active mode while a full-pane view covers the document, and resume it when uncovered.
     * @param {boolean} on
     */
    covered(on) {
      if (on) {
        if (turnOff()) sync();
      } else {
        resume(activeTab());
        app._syncModeBanner();
      }
    },
    /** Re-run Compare Versions after a reader swap on the right, or end it on a citation open. */
    async pairChanged() {
      const tab = activeTab();
      if (!tab || current() !== 'compare') return;
      const docB = app._rightGroup?.active?.doc ?? null;
      if (docB === tab.modePair) return;
      if (!docB || app._addressOpening) { end(tab); sync(); return; }
      tab.modePair = docB;
      const token = ++picks;
      const e = /** @type {ModeEntry} */ (entries.get('compare'));
      const oks = await Promise.all((e.waitDocs ? e.waitDocs() : []).filter(Boolean).map((d) => whenTextArrived(d)));
      if (token !== picks || current() !== 'compare' || activeTab() !== tab) return;
      if (oks.some((ok) => !ok) || (app._rightGroup?.active?.doc ?? null) !== docB) { end(tab); sync(); return; }
      e.tool.restart?.();
      app._syncModeBanner();
    },
    /**
     * End desktop-only modes and suspend or resume Edit Pages across a phone UI switch.
     * @param {boolean} phone
     */
    phoneUiChanged(phone) {
      if (!phone) {
        resume(activeTab());
        app._syncModeBanner();
        return;
      }
      for (const tab of [...app._tabs.filter((t) => (t.group || 0) === 0), ...(loose ? [loose] : [])]) {
        if (tab.mode && PHONE_LACKS.has(tab.mode)) end(tab);
      }
      if (current() === 'editPages') turnOff();
      sync();
    },
    /** End Compare Versions when the right split pane closes. */
    rightGroupClosed() { this.endActive('compare'); },
    /** Turn off the active mode when the last document closes. */
    laneEmptied() {
      picks += 1;
      turnOff();
      sync();
    },
  };
}
