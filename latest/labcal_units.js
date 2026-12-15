(window.LabCalBuild = window.LabCalBuild || {})['labcal_units.js'] = 'v1.649';  // file version — see labcal_build.js
/* ---------------------------------------------------------------------
   LabCal — per-unit worksheet snapshots
   ---------------------------------------------------------------------
   The worksheets have always autosaved, but into a single slot per
   worksheet: start the next unit and the previous one's readings are gone.
   This keeps a snapshot per UNIT (worksheet + job reference + serial), so a
   unit can be reopened later with everything still in it and amended.

   Storage: localStorage, one key per unit —
            labcal.unit.<sheet>.<jobRef>.<serial>
   Pruned automatically after KEEP_DAYS.

   Same caveat as everywhere else: browser storage is a working buffer, not
   an archive. The certificate PDF is the record.
   --------------------------------------------------------------------- */
(function (global) {
  'use strict';

  var PREFIX = 'labcal.unit.';
  var KEEP_DAYS = 30;
  var CHANGE_EVENT = 'labcal-units-changed';

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function clean(v) {
    return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  }

  // A unit is identified by worksheet + job + serial. Serial alone is not
  // enough: the same fridge can be calibrated on two different visits, and
  // those must not overwrite each other.
  function keyFor(sheet, jobRef, serial) {
    var s = clean(serial);
    if (!s) return '';
    return PREFIX + clean(sheet) + '.' + (clean(jobRef) || 'NOJOB') + '.' + s;
  }

  function store() {
    try { return global.localStorage; } catch (e) { return null; }
  }

  // v1.564: never let an emptier form silently replace a unit's saved readings.
  // A worksheet that reloaded blank (or was opened afresh) and then had the
  // same job + serial typed in used to save that blank form straight over the
  // readings. The first time THIS page saves a unit that already has a saved
  // worksheet it did not load itself, and the save would blank values that
  // are there, the engineer is asked — OK loads the saved readings instead.
  var known = {};                     // units this page has loaded or saved
  var frozen = {};                    // v1.631: forms this page moved away from (Change worksheet)
  function confirmOverwrite(key, s, sheet, jobRef, serial, state) {
    var prev = null;
    try { prev = JSON.parse(s.getItem(key) || 'null'); } catch (e) {}
    if (!prev || !prev.state) return true;
    var erased = Object.keys(prev.state).filter(function (id) {
      var was = String(prev.state[id] == null ? '' : prev.state[id]).trim();
      var now = String(state && state[id] != null ? state[id] : '').trim();
      return was !== '' && now === '';
    });
    if (!erased.length) return true;  // nothing saved would be lost
    known[key] = true;                // ask once per unit per page
    var canRestore = typeof global.restoreUnitSnapshot === 'function';
    var when = '';
    try { when = new Date(prev.savedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) {}
    var yes = global.confirm('A saved worksheet for serial ' + (serial || '') + (jobRef ? ' (job ' + jobRef + ')' : '') +
      ' was found' + (when ? ', last saved ' + when : '') + '.\n\n' +
      'This form does not have all of its readings.\n\n' +
      (canRestore ? 'OK = load the saved readings into this worksheet (recommended).\n' : 'OK = keep the saved readings (this form is not saved).\n') +
      'Cancel = keep this form and REPLACE the saved readings.');
    if (!yes) return true;            // engineer chose this form
    if (canRestore) {
      try {
        var rec = global.restoreUnitSnapshot(jobRef, serial);
        if (rec && typeof global.showRestoredBanner === 'function') global.showRestoredBanner(rec);
      } catch (e) { try { console.warn('Could not load the saved readings', e); } catch (e2) {} }
    }
    return false;                     // saved readings stay as they were
  }

  function save(sheet, jobRef, serial, state, meta) {
    var key = keyFor(sheet, jobRef, serial);
    var s = store();
    if (!key || !s) return false;
    // v1.559: only the tab that owns this unit may save its readings — a
    // second tab with the same unit open must not write over them.
    try {
      if (global.LabCalTabLock && !global.LabCalTabLock.canWrite(jobRef, serial)) return false;
    } catch (e) {}
    if (frozen[key]) return true;      // v1.631: moved to another form — this page is leaving
    if (!known[key] && !confirmOverwrite(key, s, sheet, jobRef, serial, state)) return true;
    var rec = {
      sheet: sheet, jobRef: jobRef || '', serial: serial || '',
      day: todayIso(),
      savedAt: new Date().toISOString(),
      meta: meta || {},
      state: state
    };
    known[key] = true;
    try { s.setItem(key, JSON.stringify(rec)); }
    catch (e) {
      // Usually "storage full". The certificate is unaffected, but the
      // engineer must know this unit's readings are NOT being kept —
      // silently returning false hid it completely (v1.541).
      warnStorage(e);
      return false;
    }
    announce();
    return true;
  }

  // ---- v1.605: the worksheet's OWN unit across a serial / job correction --
  // Radek (16 Oct 2026, ENQ145551): a serial corrected on the worksheet left
  // a saved copy under every half-typed serial (…V18490001, …V184900,
  // …V1849000) — the autosave runs after 0.8 s without typing — and the
  // thermometer check then blocked the unit against those copies of itself.
  // Two parts:
  //  1. editingIdentity(): the worksheet does not autosave while the cursor
  //     is in Serial No / Job Reference; it saves when the field is left
  //     (onIdentityLeft) — so half-typed serials are never stored.
  //  2. saveForm()/loadForm(): when the form's job + serial change, the
  //     readings MOVE to the new key: the old key is removed if this page
  //     made it, or loaded it (= this form IS that unit). A key this page
  //     neither made nor loaded is left alone (as before). If the old unit is
  //     ticked done on its job list (certificate issued) the engineer is asked.
  //  Only the worksheets use saveForm/loadForm. save()/load() are unchanged —
  //  the job list moves snapshots with them and must not trigger a move.
  var IDENTITY_IDS = ['serial', 'jobRef'];
  var formKey = '';                   // the unit this page's form is now
  var owned = {};                     // key -> 'made' | 'loaded' (by this page)

  function editingIdentity(doc) {
    try {
      var a = (doc || global.document).activeElement;
      return !!(a && IDENTITY_IDS.indexOf(a.id) !== -1);
    } catch (e) { return false; }
  }
  // fn() when the engineer leaves Serial No / Job Reference (the save that
  // was held back while typing happens then).
  function onIdentityLeft(doc, fn) {
    var d = doc || global.document;
    if (!d || d.__labcalIdentityWired) return;
    d.__labcalIdentityWired = true;
    d.addEventListener('focusout', function (e) {
      var t = e && e.target;
      if (t && IDENTITY_IDS.indexOf(t.id) !== -1) { try { fn(); } catch (err) {} }
    }, true);
  }

  function keyPart(v) { return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  // Where a saved unit stands on this iPad's job lists (read only).
  //   { jobFound, onList, done }  — jobFound false = no such job on this iPad.
  function standingOf(rec) {
    var out = { jobFound: false, onList: false, done: false };
    var J = global.LabCalJobsheet;
    if (!J || !rec || !rec.jobRef) return out;
    try {
      var job = (J.jobSnapshot ? J.jobSnapshot(rec.jobRef) : null) || (J.jobByRef ? J.jobByRef(rec.jobRef) : null);
      if (!job) return out;
      out.jobFound = true;
      var d = (job.devices || []).filter(function (x) { return !x.duplicateMerged && keyPart(x.serial) === keyPart(rec.serial); })[0];
      if (!d) return out;
      out.onList = true;
      out.done = !!d.done;
    } catch (e) {}
    return out;
  }

  function leaveOldKey(oldKey, s, newSerial) {
    var how = owned[oldKey];
    delete owned[oldKey];
    if (!how) return;                 // not this page's unit — leave it
    var prev = null;
    try { prev = JSON.parse(s.getItem(oldKey) || 'null'); } catch (e) {}
    if (!prev) return;
    if (standingOf(prev).done) {
      var ok = global.confirm('Serial / job changed from ' + (prev.serial || '?') + (prev.jobRef ? ' (job ' + prev.jobRef + ')' : '') +
        ' to ' + (newSerial || '?') + '.\n\nA worksheet PDF was already issued under the old serial.\n\n' +
        'OK = this is the same unit: move its saved readings to the new serial (the worksheet PDF itself is kept).\n' +
        'Cancel = keep the old saved readings as well.');
      if (!ok) return;
    }
    try { s.removeItem(oldKey); } catch (e) {}
  }

  // ---- v1.617 (Radek, 6 Nov 2026): a certified unit changed = revised certificate
  // A fingerprint of the whole form. When the certificate is made the job list
  // keeps the fingerprint of the readings it was made from (markDone). Any later
  // save of that unit's worksheet that differs — serial, model, location, a
  // reading, anything — marks the unit "re-issue needed" until Generate PDF
  // makes the revised certificate (rev 2, …). Units certified before v1.617
  // have no fingerprint: the form as it was reopened is the reference.
  function fingerprint(state) {
    if (!state) return '';
    var keys = Object.keys(state).sort();
    var txt = keys.map(function (k) { return k + '=' + String(state[k] == null ? '' : state[k]); }).join('\u0001');
    var h = 0x811c9dc5;
    for (var i = 0; i < txt.length; i++) { h ^= txt.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return 'f' + ('0000000' + h.toString(16)).slice(-8) + '.' + txt.length;
  }
  var loadedPrint = '';               // the form as this page reopened it
  function noteCertified(sheet, jobRef, serial, state) {
    var J = global.LabCalJobsheet;
    if (!J || typeof J.noteWorksheetState !== 'function') return;
    try {
      var r = J.noteWorksheetState({ sheet: sheet, jobRef: jobRef, serial: serial, print: fingerprint(state), base: loadedPrint });
      if (r) reissueBar(r.changed ? r : null);
    } catch (e) { try { console.warn('Re-issue check skipped', e); } catch (e2) {} }
  }
  // A red bar on the worksheet while the certificate on file no longer
  // matches the worksheet. Plain DOM: every worksheet loads this file.
  function reissueBar(r) {
    var d = global.document;
    if (!d || !d.body) return;
    var bar = d.getElementById('lcReissueBar');
    if (!r) { if (bar) bar.parentNode.removeChild(bar); return; }
    if (!bar) {
      bar = d.createElement('div');
      bar.id = 'lcReissueBar';
      bar.setAttribute('role', 'alert');
      bar.style.cssText = 'position:sticky;top:0;z-index:9999;background:#fdecea;color:#8a1c1c;border:2px solid #c0392b;' +
        'border-radius:10px;margin:8px;padding:12px 14px;font:600 15px/1.35 -apple-system,system-ui,sans-serif';
      d.body.insertBefore(bar, d.body.firstChild);
    }
    bar.textContent = 'Changed after worksheet PDF ' + (r.certRef || '') + ' was made. Tap Generate PDF to issue the revised worksheet PDF' +
      (r.rev ? ' (rev ' + r.rev + ')' : '') + '. Until then this unit shows RE-ISSUE on the job list and the job pack cannot be saved.';
  }
  function showReissueIfDue(jobRef, serial) {
    var J = global.LabCalJobsheet;
    if (!J || typeof J.reissueFor !== 'function') return;
    var go = function () { try { var r = J.reissueFor(jobRef, serial); reissueBar(r); } catch (e) {} };
    if (global.document && global.document.body) go();
    else if (global.document) global.document.addEventListener('DOMContentLoaded', go);
  }

  function saveForm(sheet, jobRef, serial, state, meta) {
    // v1.638: a locked (certified) worksheet writes nothing — the saved
    // readings stay exactly as the certificate was made from them
    try { if (global.LabCalCertLock && global.LabCalCertLock.isPageLocked()) return true; } catch (e) {}
    var key = keyFor(sheet, jobRef, serial);
    var s = store();
    if (!key || !s) return false;
    var existed = false;
    try { existed = s.getItem(key) != null; } catch (e) {}
    var res = save(sheet, jobRef, serial, state, meta);
    if (res !== true) return res;
    if (!existed && !owned[key]) owned[key] = 'made';
    if (formKey && formKey !== key) {
      // Only a pure rename moves: the new serial had nothing saved. Typed onto
      // a serial that already has its own worksheet = two units, keep both.
      if (!existed) leaveOldKey(formKey, s, serial);
      else delete owned[formKey];
      announce();
    }
    formKey = key;
    noteCertified(sheet, jobRef, serial, state);
    return res;
  }

  function loadForm(sheet, jobRef, serial) {
    var rec = load(sheet, jobRef, serial);
    var key = keyFor(sheet, jobRef, serial);
    if (rec && key) { owned[key] = 'loaded'; formKey = key; }
    if (rec && rec.state) loadedPrint = fingerprint(rec.state);
    showReissueIfDue(jobRef, serial);
    // v1.638: a certified unit's worksheet opens locked (after the fields are filled in)
    try { if (global.LabCalCertLock && global.setTimeout) global.setTimeout(function () { try { global.LabCalCertLock.check(jobRef, serial); } catch (e) {} }, 0); } catch (e) {}
    return rec;
  }

  // Saved worksheets that belong to no unit on this iPad's job lists —
  // e.g. left behind by a serial corrected before v1.605. For Tools.
  //
  // v1.631 (Radek, 17 Nov 2026): also the OTHER-FORM saves of a unit that is on
  // a list — e.g. a 19/24 worksheet started for a unit that was then done on
  // SNMD. Of several saved forms for one unit (job + serial) only the newest
  // counts (the same rule the thermometer check and Live probes use since
  // v1.630); the older ones are listed here with the form that is kept.
  var SHEET_NAMES = { smd: 'SMD', nsmd: 'NSMD', ibb: 'IBB', snmd: 'SNMD', ws19_24: '19/24', barkey: 'Barkey', cloud_temp: 'Cloud Temp', monitoring: 'Monitoring' };
  function strays() {
    var all = list();                                  // newest first
    var out = [];
    var newestOf = {};                                 // unit -> newest rec on a list
    all.forEach(function (rec) {
      if (!rec.jobRef) { rec.reason = 'no job reference'; out.push(rec); return; }
      var st = standingOf(rec);
      if (!st.onList) {
        rec.reason = st.jobFound ? 'not on job ' + rec.jobRef + '\'s list' : 'job ' + rec.jobRef + ' is not on this iPad';
        out.push(rec);
        return;
      }
      var u = clean(rec.jobRef) + '|' + keyPart(rec.serial);
      var kept = newestOf[u];
      if (!kept) { newestOf[u] = rec; return; }
      if (kept.sheet === rec.sheet) return;            // same form (cannot happen: one key per form)
      var when = '';
      try { when = new Date(kept.savedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) {}
      rec.reason = 'older ' + (SHEET_NAMES[rec.sheet] || rec.sheet) + ' worksheet — this unit carried on in ' +
        (SHEET_NAMES[kept.sheet] || kept.sheet) + (when ? ' (saved ' + when + ')' : '') + ', which is kept';
      rec.otherForm = kept.sheet;
      out.push(rec);
    });
    return out;
  }
  // v1.631: "Change worksheet" — the unit's form state, already filtered by
  // labcal_switchsheet.js, written as the saved worksheet of the NEW form, so
  // that form opens it exactly like any reopened unit. Only the tab that owns
  // the unit may do it. An existing save of that form is replaced only when
  // the caller has asked the engineer (overwrite = true).
  function carry(toSheet, jobRef, serial, state, meta, overwrite) {
    var key = keyFor(toSheet, jobRef, serial);
    var s = store();
    if (!key || !s) return false;
    try {
      if (global.LabCalTabLock && !global.LabCalTabLock.canWrite(jobRef, serial)) return false;
    } catch (e) {}
    try { if (!overwrite && s.getItem(key) != null) return false; } catch (e) {}
    var rec = {
      sheet: toSheet, jobRef: jobRef || '', serial: serial || '',
      day: todayIso(),
      savedAt: new Date().toISOString(),
      meta: meta || {},
      state: state
    };
    try { s.setItem(key, JSON.stringify(rec)); }
    catch (e) { warnStorage(e); return false; }
    // the old form must not save itself again on the way out (pagehide) —
    // that would make it the newest save of this unit again
    if (meta && meta.carriedFrom) { var fk = keyFor(meta.carriedFrom, jobRef, serial); if (fk) frozen[fk] = true; }
    announce();
    return true;
  }

  function removeKey(key) {
    var s = store();
    if (!s || !key || key.indexOf(PREFIX) !== 0) return;
    try { s.removeItem(key); } catch (e) {}
    announce();
  }

  function load(sheet, jobRef, serial) {
    var key = keyFor(sheet, jobRef, serial);
    var s = store();
    if (!key || !s) return null;
    try {
      var txt = s.getItem(key);
      if (txt) known[key] = true;
      return txt ? JSON.parse(txt) : null;
    } catch (e) { return null; }
  }

  // v1.589: look without "loading". load() marks the unit as known to this
  // page (the worksheet really did take those readings), and a known unit is
  // never asked about again. has() and peek() only look, so a list that asks
  // "is this unit started?" can no longer switch off the "a saved worksheet
  // was found" question for a form that never loaded the readings.
  function peek(sheet, jobRef, serial) {
    var key = keyFor(sheet, jobRef, serial);
    var s = store();
    if (!key || !s) return null;
    try {
      var txt = s.getItem(key);
      return txt ? JSON.parse(txt) : null;
    } catch (e) { return null; }
  }

  function has(sheet, jobRef, serial) { return !!peek(sheet, jobRef, serial); }

  function remove(sheet, jobRef, serial) {
    var key = keyFor(sheet, jobRef, serial);
    var s = store();
    if (!key || !s) return;
    try { s.removeItem(key); } catch (e) {}
    announce();
  }

  function list() {
    var s = store();
    if (!s) return [];
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var k = s.key(i);
      if (!k || k.indexOf(PREFIX) !== 0) continue;
      try {
        var rec = JSON.parse(s.getItem(k));
        if (rec) { rec.key = k; out.push(rec); }
      } catch (e) { /* skip anything unreadable */ }
    }
    return out.sort(function (a, b) { return a.savedAt < b.savedAt ? 1 : -1; });
  }

  function prune(keepDays) {
    var keep = keepDays || KEEP_DAYS;
    var cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - keep);
    var cutIso = cutoff.getFullYear() + '-' + String(cutoff.getMonth() + 1).padStart(2, '0') + '-' + String(cutoff.getDate()).padStart(2, '0');
    var s = store();
    if (!s) return 0;
    var removed = 0;
    list().forEach(function (rec) {
      if ((rec.day || '') < cutIso) {
        try { s.removeItem(rec.key); removed++; } catch (e) {}
      }
    });
    return removed;
  }

  // ---- generic form capture -------------------------------------------
  // Every input/select/textarea carrying an id, which is how the worksheets
  // already define their own state.
  function captureForm(doc) {
    var out = {};
    var els = (doc || global.document).querySelectorAll('input,select,textarea');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.id) continue;
      if (el.type === 'file') continue;         // never restorable
      if (el.type === 'checkbox' || el.type === 'radio') { out[el.id] = el.checked ? '1' : ''; continue; }
      out[el.id] = el.value;
    }
    return out;
  }

  function applyForm(fields, doc) {
    if (!fields) return 0;
    var d = doc || global.document;
    var applied = 0;
    Object.keys(fields).forEach(function (id) {
      var el = d.getElementById(id);
      if (!el) return;
      if (el.type === 'file') return;
      if (el.type === 'checkbox' || el.type === 'radio') { el.checked = !!fields[id]; applied++; return; }
      el.value = fields[id];
      applied++;
    });
    syncOtherFields(d);
    return applied;
  }

  // v1.614: a restored "Other..." manufacturer kept its typed name in
  // #manufacturerOther, but that box stayed hidden (only shown by the
  // change event, which a restore does not fire) — so the worksheet showed
  // just "Other..." although the name was still there. Show it again.
  function syncOtherFields(doc) {
    var d = doc || global.document;
    var sel = d && d.getElementById('manufacturer');
    var other = d && d.getElementById('manufacturerOther');
    if (!sel || !other) return;
    other.style.display = sel.value === 'Other' ? '' : 'none';
  }

  // ---- visible storage warning ----------------------------------------
  // Shared by every worksheet: shown whenever a write to browser storage
  // fails. Throttled so a full store does not flash on every keystroke.
  var WARN_ID = 'labcal-storage-warn';
  var lastWarnAt = 0;
  function warnStorage(err) {
    try { console.warn('LabCal storage write failed:', err); } catch (e) {}
    var doc = global.document;
    if (!doc || !doc.body) return;
    var now = Date.now();
    if (doc.getElementById(WARN_ID) || now - lastWarnAt < 30000) return;
    lastWarnAt = now;
    var full = err && (err.name === 'QuotaExceededError' || err.code === 22 || /quota/i.test(String(err.message || '')));
    var box = doc.createElement('div');
    box.id = WARN_ID;
    box.setAttribute('role', 'alert');
    box.style.cssText = 'position:fixed;left:12px;right:12px;top:calc(12px + env(safe-area-inset-top));z-index:100000;' +
      'background:#c0392b;color:#fff;padding:12px 14px;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.3);' +
      'font:600 13.5px/1.4 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif;display:flex;gap:12px;align-items:flex-start';
    var txt = doc.createElement('div');
    txt.style.flex = '1';
    txt.textContent = (full
      ? 'Storage on this iPad is full \u2014 this worksheet\'s readings are NOT being saved. '
      : 'Could not save this worksheet\'s readings to the iPad. ') +
      'Generate the worksheet PDF before leaving this page, then make a backup and clear old jobs.';
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = '\u2715';
    btn.setAttribute('aria-label', 'Dismiss');
    btn.style.cssText = 'background:transparent;border:none;color:#fff;font-size:16px;padding:0 4px;cursor:pointer';
    btn.addEventListener('click', function () { if (box.parentNode) box.parentNode.removeChild(box); });
    if (!doc.getElementById(WARN_ID + '-style')) {
      var st = doc.createElement('style');
      st.id = WARN_ID + '-style';
      // never let the warning end up in a printed page or a captured PDF
      st.textContent = '@media print{#' + WARN_ID + '{display:none !important}}' +
        'body.printMode #' + WARN_ID + ',body.pdfBusy #' + WARN_ID + '{display:none !important}';
      (doc.head || doc.body).appendChild(st);
    }
    box.appendChild(txt); box.appendChild(btn);
    doc.body.appendChild(box);
  }

  function announce() {
    try { global.dispatchEvent(new CustomEvent(CHANGE_EVENT)); } catch (e) {}
  }

  global.LabCalUnits = {
    KEEP_DAYS: KEEP_DAYS,
    CHANGE_EVENT: CHANGE_EVENT,
    keyFor: keyFor,
    save: save,
    load: load,
    peek: peek,
    has: has,
    remove: remove,
    list: list,
    prune: prune,
    saveForm: saveForm,
    loadForm: loadForm,
    editingIdentity: editingIdentity,
    onIdentityLeft: onIdentityLeft,
    standingOf: standingOf,
    strays: strays,
    removeKey: removeKey,
    carry: carry,                     // v1.631: Change worksheet
    captureForm: captureForm,
    applyForm: applyForm,
    fingerprint: fingerprint,
    syncOtherFields: syncOtherFields,
    warnStorage: warnStorage
  };
})(typeof window !== 'undefined' ? window : this);
