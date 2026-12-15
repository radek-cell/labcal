(window.LabCalBuild = window.LabCalBuild || {})['labcal_icebath.js'] = 'v1.649';  // file version — see labcal_build.js
/* ---------------------------------------------------------------------
   LabCal — weekly ice bath check of the Dostmann PT100 probes (v1.646)
   ---------------------------------------------------------------------
   LAB17 Ice Bath Verification Procedure, Issue 1 Nov 2026, and the lab's
   "Ice Bath Results Sheet" (Issue 1 Nov 2026). Done on Monday morning,
   before any calibration. Dostmann probes only (not Fluke / Comark).

   The calculation is the Excel sheet's, unchanged:
     Corrected temperature = Measured temperature + Probe correction
     Result  = PASS        when |Corrected| <= 0.05 °C
               INVESTIGATE otherwise
     Action  = "N/A" (PASS) / "Inform Lab Manager" (INVESTIGATE)
   Probe correction = the probe's "0" point in the Dostmann offsets file
   already loaded in LabCal (the 0 °C value worksheets never use, v1.602).

   One difference from Excel, on purpose: readings are typed with at most
   3 decimals and everything is worked in whole thousandths (integers), so
   0.030 + 0.020 is exactly 0.050 → PASS. Excel adds floating-point numbers
   and can land on 0.0500000001 → INVESTIGATE on the very edge.

   Storage (localStorage, this iPad):
     labcal.icebath.checks  — finished checks, newest last. Never changed
                              after Finish; a mistake = a new check.
     labcal.icebath.draft   — the check being filled in (autosaved).
     labcal.icebath.bathId  — last Ice Bath / Jig ID, offered next time.
   Each finished check keeps its own copy of the corrections, serials and
   file name, so loading a new offsets file never changes an old record.
   --------------------------------------------------------------------- */
(function (global) {
  'use strict';

  var TOL_MILLI = 50;                       // ±0.05 °C (LAB17 §3)
  var TOL_TEXT = '±0.05';
  var KEY_CHECKS = 'labcal.icebath.checks';
  var KEY_DRAFT = 'labcal.icebath.draft';
  var KEY_BATH = 'labcal.icebath.bathId';
  var CHANGE_EVENT = 'labcal-icebath-changed';
  var DOC_REF = 'LAB17 Issue 1 Nov 2026';
  var SHEET_REF = 'Ice Bath Results Sheet - Issue 1 Nov 2026';
  var CONDITIONS = ['Good', 'Damage identified', 'Unsatisfactory'];
  var PREP = [
    'Container filled correctly with crushed ice/water',
    'Probes secured in jig and fully immersed',
    'Bath/probes allowed to stabilise for at least 5 minutes',
    'DRT left to stabilise for 1 minute after turning on before recording results'
  ];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // ---- numbers (whole thousandths, never floating point) -----------------
  // "0.012", "-0,071", "−0.062", "+.5" → 12, -71, -62, 500. More than 3
  // decimals, letters or an empty box → null (the page says why).
  function parseMilli(text) {
    var s = String(text == null ? '' : text).trim().replace(/[−‒–—]/g, '-').replace(',', '.');
    var m = s.match(/^([+-]?)(\d*)(?:\.(\d{0,3}))?$/);
    if (!m || (!m[2] && !m[3])) return null;
    var v = Number(m[2] || '0') * 1000 + Number(((m[3] || '') + '000').slice(0, 3));
    return m[1] === '-' ? -v : v;
  }
  // A correction from the offsets file (a JSON number with 3 decimals).
  function milliOfNumber(n) {
    if (typeof n === 'string') return parseMilli(n);
    if (typeof n !== 'number' || !isFinite(n)) return null;
    var r = Math.round(n * 1000);
    return Math.abs(n * 1000 - r) < 1e-6 ? r : null;
  }
  function fmtMilli(v) {
    if (v == null || !isFinite(v)) return '';
    var a = Math.abs(v);
    return (v < 0 ? '-' : '') + Math.floor(a / 1000) + '.' + String(a % 1000).padStart(3, '0');
  }
  function tooManyDecimals(text) {
    return /[.,]\d{4,}/.test(String(text || ''));
  }
  // v1.647: a reading is accepted only with exactly 3 decimals, as the DRT
  // shows it ("0.030", "-0.004"). "0.03", "-0.1" or "0" → true (refused).
  function notThreeDecimals(text) {
    var s = String(text == null ? '' : text).trim().replace(/[−‒–—]/g, '-');
    if (!s) return false;
    return !/^[+-]?\d*[.,]\d{3}$/.test(s);
  }

  // ---- the Excel sheet's three formulas ------------------------------------
  function evaluate(measuredText, corrMilli) {
    var m = parseMilli(measuredText);
    if (m == null || corrMilli == null) return { measured: m, corrected: null, result: '', action: '' };
    var c = m + corrMilli;
    var pass = Math.abs(c) <= TOL_MILLI;
    return { measured: m, corrected: c, result: pass ? 'PASS' : 'INVESTIGATE', action: pass ? 'N/A' : 'Inform Lab Manager' };
  }

  // ---- probes from the Dostmann offsets file -------------------------------
  function keyNum(k) { var m = String(k).match(/\d+/); return m ? Number(m[0]) : 9999; }
  function sideOf(p) {
    if (p.port === 'T1') return 'A';
    if (p.port === 'T2') return 'B';
    return /B/i.test(p.key) ? 'B' : 'A';
  }
  function probesFromOffsets(raw) {
    var src = raw && raw.probes;
    if (!src || typeof src !== 'object' || Array.isArray(src)) return [];
    return Object.keys(src).map(function (k) {
      var p = src[k] || {};
      var c = p.c || {};
      var has0 = Object.prototype.hasOwnProperty.call(c, '0');
      return { key: k, sn: String(p.sn || k), port: String(p.port || ''), corr0: has0 ? milliOfNumber(c['0']) : null, has0: has0 };
    }).sort(function (a, b) { return keyNum(a.key) - keyNum(b.key) || String(a.key).localeCompare(String(b.key)); });
  }
  // DRT pairs as the procedure does it: one A probe (T1) with one B probe (T2).
  function pairs(probes) {
    var A = probes.filter(function (p) { return sideOf(p) === 'A'; });
    var B = probes.filter(function (p) { return sideOf(p) === 'B'; });
    var out = [];
    for (var i = 0; i < Math.max(A.length, B.length); i++) out.push([A[i], B[i]].filter(Boolean));
    return out;
  }

  // ---- dates ---------------------------------------------------------------
  function pad(n) { return String(n).padStart(2, '0'); }
  function isoOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function dateOf(iso) { var m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; }
  function mondayOf(d) { var x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }
  function labelDate(iso) { var d = dateOf(iso); return d ? pad(d.getDate()) + '/' + MONTHS[d.getMonth()] + '/' + d.getFullYear() : ''; }
  function labelDay(iso) { var d = dateOf(iso); return d ? DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear() : ''; }
  function shortDay(iso) { var d = dateOf(iso); return d ? DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] : ''; }
  function monthLabel(ym) { var m = String(ym || '').match(/^(\d{4})-(\d{2})$/); return m ? MONTHS[+m[2] - 1] + ' ' + m[1] : ''; }

  // ---- storage -------------------------------------------------------------
  function store() { try { var s = global.localStorage; return s; } catch (e) { return null; } }
  function readJson(key, fb) { var s = store(); if (!s) return fb; try { var t = s.getItem(key); return t ? JSON.parse(t) : fb; } catch (e) { return fb; } }
  function writeJson(key, v) { var s = store(); if (!s) return false; try { s.setItem(key, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function announce() { try { global.dispatchEvent(new CustomEvent(CHANGE_EVENT)); } catch (e) {} }

  function checks() { var a = readJson(KEY_CHECKS, []); return Array.isArray(a) ? a.filter(function (c) { return c && c.id && c.date; }) : []; }
  function sortedChecks() {
    return checks().slice().sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date)) || String(b.finishedAt || '').localeCompare(String(a.finishedAt || ''));
    });
  }
  function getCheck(id) { return checks().filter(function (c) { return c.id === id; })[0] || null; }
  function addCheck(rec) {
    var all = checks();
    if (all.some(function (c) { return c.id === rec.id; })) return false;
    all.push(rec);
    var ok = writeJson(KEY_CHECKS, all);
    announce();
    return ok;
  }
  // Restore from a backup: add the ones this iPad does not have (by id).
  function mergeChecks(list) {
    var all = checks(), have = {}, n = 0;
    all.forEach(function (c) { have[c.id] = 1; });
    (Array.isArray(list) ? list : []).forEach(function (c) {
      if (c && c.id && c.date && c.status === 'final' && !have[c.id]) { all.push(c); have[c.id] = 1; n++; }
    });
    if (n) { writeJson(KEY_CHECKS, all); announce(); }
    return n;
  }
  function loadDraft() { var d = readJson(KEY_DRAFT, null); return d && typeof d === 'object' ? d : null; }
  function saveDraft(d) { var ok = writeJson(KEY_DRAFT, d); return ok; }
  function clearDraft() { var s = store(); if (s) try { s.removeItem(KEY_DRAFT); } catch (e) {} announce(); }
  function lastBathId() { var s = store(); try { return s ? (s.getItem(KEY_BATH) || '') : ''; } catch (e) { return ''; } }
  function setBathId(v) { var s = store(); try { if (s) s.setItem(KEY_BATH, String(v || '')); } catch (e) {} }

  // ---- results of a whole check -------------------------------------------
  function tested(rec) { return (rec.probes || []).filter(function (p) { return parseMilli(p.measured) != null; }); }
  function summary(rec) {
    var t = tested(rec).map(function (p) { var e = evaluate(p.measured, p.corr0); return { key: p.key, result: e.result }; });
    var inv = t.filter(function (x) { return x.result === 'INVESTIGATE'; }).map(function (x) { return x.key; });
    var notTested = (rec.probes || []).filter(function (p) { return parseMilli(p.measured) == null; }).map(function (p) { return p.key; });
    return { tested: t.length, pass: t.length - inv.length, investigate: inv, notTested: notTested };
  }

  // ---- this week's status (Today page chip, Tools tile) --------------------
  // Week = Monday..Sunday. Monday with nothing done → amber "due today";
  // Tuesday onwards with nothing done → red "not done this week".
  // Done, all PASS → green. Done with an INVESTIGATE → amber, with the probes.
  function weekStatus(now) {
    now = now || new Date();
    var mon = isoOf(mondayOf(now)), today = isoOf(now);
    var sun = new Date(mondayOf(now)); sun.setDate(sun.getDate() + 6);
    var sunIso = isoOf(sun);
    var done = sortedChecks().filter(function (c) { return c.status === 'final' && c.date >= mon && c.date <= sunIso; })[0];
    if (done) {
      var s = summary(done);
      if (s.investigate.length) return { level: 'warn', value: 'INVESTIGATE ' + s.investigate.join(', '), check: done, monday: mon };
      return { level: 'ok', value: 'done ' + shortDay(done.date), check: done, monday: mon };
    }
    if (today === mon) return { level: 'warn', value: 'due today', check: null, monday: mon };
    return { level: 'bad', value: 'not done this week', check: null, monday: mon };
  }

  // ---- checks before Finish ------------------------------------------------
  // Returns a list of plain sentences; empty = ready.
  function problems(rec, now) {
    var out = [];
    now = now || new Date();
    if (!rec.engineer) out.push('No engineer — load the Dostmann offsets file (Settings → Reference offsets).');
    if (!rec.drtSerial) out.push('No Dostmann (DRT) serial number — load the Dostmann offsets file.');
    if (!dateOf(rec.date)) out.push('Choose the date of the check.');
    else {
      if (rec.date > isoOf(now)) out.push('The date of the check is in the future.');
      if (rec.drtValidUntil && rec.date.slice(0, 7) > rec.drtValidUntil) out.push('The Dostmann certificate (valid to ' + monthLabel(rec.drtValidUntil) + ') had run out on the date of the check.');
    }
    if (!String(rec.bathId || '').trim()) out.push('Enter the Ice Bath / Jig ID.');
    if (!String(rec.eti || '').trim()) out.push('Choose the ETI (room thermometer) serial number.');
    var rt = String(rec.roomTemp || '').trim();
    if (!rt) out.push('Enter the room temperature.');
    else if (!/^[+-]?\d{1,2}([.,]\d{1,2})?$/.test(rt.replace('−', '-'))) out.push('Room temperature "' + rt + '" is not a number (e.g. 21.4).');
    var prep = rec.prep || [];
    PREP.forEach(function (q, i) { if (prep[i] !== 'Yes' && prep[i] !== 'No') out.push('Answer Yes or No: "' + q + '".'); });
    var probes = rec.probes || [];
    var any = false, inv = false, needNote = prep.some(function (a) { return a === 'No'; });
    probes.forEach(function (p) {
      var txt = String(p.measured || '').trim();
      if (!txt) return;
      if (tooManyDecimals(txt)) { out.push('Probe ' + p.key + ': "' + txt + '" has more than 3 decimals — type it as the DRT shows it.'); return; }
      if (parseMilli(txt) != null && notThreeDecimals(txt)) { out.push('Probe ' + p.key + ': "' + txt + '" must have exactly 3 decimals (e.g. ' + fmtMilli(parseMilli(txt)) + ') — type it as the DRT shows it.'); return; }
      var m = parseMilli(txt);
      if (m == null) { out.push('Probe ' + p.key + ': "' + txt + '" is not a number.'); return; }
      if (Math.abs(m) > 5000) out.push('Probe ' + p.key + ': ' + txt + ' °C is outside -5 … 5 °C — check the reading.');
      if (p.corr0 == null) { out.push('Probe ' + p.key + ': no 0 °C correction in the offsets file.'); return; }
      if (CONDITIONS.indexOf(p.condition) === -1) out.push('Probe ' + p.key + ': choose the probe condition.');
      else if (p.condition !== 'Good') needNote = true;
      any = true;
      if (evaluate(txt, p.corr0).result === 'INVESTIGATE') inv = true;
    });
    if (!any) out.push('Type the measured temperature of at least one probe.');
    if (inv) {
      if (rec.invRequired !== 'Yes' && rec.invRequired !== 'No') out.push('Answer "Probe investigation required?".');
      if (rec.lmInformed !== 'Yes' && rec.lmInformed !== 'No') out.push('Answer "Laboratory Manager informed?".');
    }
    if (needNote && !String(rec.notes || '').trim()) out.push('Write what you saw in Observations / notes (a probe not "Good" or a preparation answer "No").');
    return out;
  }

  // ---- a new check from the offsets file ----------------------------------
  function newId(now) { var d = now || new Date(); return 'IB-' + isoOf(d).replace(/-/g, '') + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + Math.random().toString(36).slice(2, 6); }
  function fromOffsets(raw, fileName, now) {
    now = now || new Date();
    var rec = {
      id: newId(now), status: 'draft', createdAt: now.toISOString(),
      date: isoOf(now), engineer: '', bathId: lastBathId(),
      drtSerial: '', drtValidUntil: '', eti: '', etiValidUntil: '', etiChoices: [], roomTemp: '',
      prep: ['', '', '', ''], probes: [], notes: '', invRequired: '', lmInformed: '',
      offsetsFile: fileName || '', offsetsUpdated: ''
    };
    if (raw) {
      rec.engineer = String(raw.engineerName || '');
      rec.drtSerial = String(raw.refThermSerial || '');
      rec.drtValidUntil = String(raw.validUntil || '');
      rec.offsetsUpdated = String(raw.updated || '');
      rec.etiChoices = (Array.isArray(raw.roomTherms) ? raw.roomTherms : []).map(function (t) { return { id: String(t.id || ''), validUntil: String(t.validUntil || '') }; }).filter(function (t) { return t.id; });
      if (rec.etiChoices.length === 1) { rec.eti = rec.etiChoices[0].id; rec.etiValidUntil = rec.etiChoices[0].validUntil; }
      rec.probes = probesFromOffsets(raw).map(function (p) { return { key: p.key, sn: p.sn, port: p.port, corr0: p.corr0, has0: p.has0, condition: 'Good', measured: '' }; });
    }
    return rec;
  }
  // Finish: freeze the record, with the results worked out as printed.
  function finalise(rec, appVersion, now) {
    now = now || new Date();
    var out = JSON.parse(JSON.stringify(rec));
    out.status = 'final';
    out.finishedAt = now.toISOString();
    out.appVersion = appVersion || '';
    out.tolerance = TOL_TEXT;
    out.probes.forEach(function (p) {
      var e = evaluate(p.measured, p.corr0);
      p.measured = String(p.measured || '').trim();
      p.correctedText = e.corrected == null ? '' : fmtMilli(e.corrected);
      p.result = e.result || '';
      p.action = e.action || '';
    });
    delete out.etiChoices;
    return out;
  }

  // =====================================================================
  // PDF — drawn with jsPDF, same look as the LabCal worksheets
  // =====================================================================
  var INK = [17, 17, 17], RULE = [185, 194, 203], RULE_D = [139, 150, 161], HDR_BG = [236, 239, 242];
  var AMBER_BG = [253, 243, 220], GREEN_BG = [233, 245, 234], GREEN_TX = [32, 96, 58], RED_BG = [253, 232, 232], RED_TX = [170, 28, 28];
  var SIGCOL = [26, 58, 107], NOTE = [85, 85, 85];
  var PW = 210, PH = 297, MX = 12, MT = 11, IN = PW - MX * 2;

  function ascii(s) {
    return String(s == null ? '' : s).replace(/−/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
      .replace(/[^\x20-\xFF–—]/g, '').replace(/\s+/g, ' ').trim();
  }
  function fileName(rec) {
    var who = ascii(rec.engineer || 'Engineer').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return 'IceBath_' + (who || 'Engineer') + '_' + rec.date + '.pdf';
  }

  function buildPdf(rec) {
    var J = (global.jspdf && global.jspdf.jsPDF) || global.jsPDF;
    if (!J) throw new Error('The PDF library did not load.');
    var doc = new J({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
    var script = false;
    try { if (global.LabCalDancingFont) { doc.addFileToVFS('DancingScript.ttf', global.LabCalDancingFont); doc.addFont('DancingScript.ttf', 'DancingScript', 'normal'); script = true; } } catch (e) { script = false; }
    doc.setProperties({ title: 'Ice Bath Check ' + rec.date + ' ' + ascii(rec.engineer), subject: DOC_REF, keywords: 'labcal-icebath ' + rec.id, creator: 'LabCal ' + (rec.appVersion || '') });

    function T(s, x, y, size, style, rgb, align) {
      doc.setFont('helvetica', style || 'normal'); doc.setFontSize(size || 8);
      var c = rgb || INK; doc.setTextColor(c[0], c[1], c[2]);
      doc.text(ascii(s), x, y, align ? { align: align } : undefined);
    }
    function W(s, size, style) { doc.setFont('helvetica', style || 'normal'); doc.setFontSize(size); return doc.getTextWidth(ascii(s)); }
    function box(x, y, w, h, fill, line) {
      if (fill) { doc.setFillColor(fill[0], fill[1], fill[2]); }
      var l = line || RULE; doc.setDrawColor(l[0], l[1], l[2]); doc.setLineWidth(0.25);
      doc.rect(x, y, w, h, fill ? 'FD' : 'S');
    }
    function fit(s, avail, size, style) {
      var t = ascii(s), sz = size;
      while (sz > 5.6 && W(t, sz, style) > avail) sz -= 0.2;
      while (t.length > 1 && W(t, sz, style) > avail) t = t.slice(0, -2) + '.';
      return { t: t, sz: sz };
    }
    function cell(s, x, y, w, h, opt) {
      opt = opt || {};
      box(x, y, w, h, opt.fill, opt.line);
      var f = fit(s, w - 2.4, opt.size || 7.6, opt.style);
      var tx = opt.align === 'left' ? x + 1.6 : x + w / 2;
      T(f.t, tx, y + h / 2 + f.sz * 0.13, f.sz, opt.style, opt.rgb, opt.align === 'left' ? null : 'center');
    }
    function section(title, y, fill, rgb) { cell(title, MX, y, IN, 6, { fill: fill || HDR_BG, style: 'bold', align: 'left', size: 8, rgb: rgb }); return y + 6; }

    // ---- header (as drawHeader in labcal_vector_pdf.js) ----
    var y = MT;
    T('Ice Bath Check Sheet — Temperature Probes', MX, y + 5, 14, 'bold');
    T('LAB17 · Verification of PT100 probes in a stabilised ice bath · Tolerance ' + TOL_TEXT + ' °C', MX, y + 9.6, 7.5, 'bold', [40, 70, 120]);
    T('LABCOLD', PW - MX, y + 6.5, 19, 'bold', INK, 'right');
    var markW = W('LABCOLD', 19, 'bold');
    (function (cx, cy, r) {
      doc.setDrawColor(91, 155, 213); doc.setLineWidth(0.45);
      for (var i = 0; i < 3; i++) { var a = (Math.PI / 3) * i; doc.line(cx - Math.cos(a) * r, cy - Math.sin(a) * r, cx + Math.cos(a) * r, cy + Math.sin(a) * r); }
    })(PW - MX - markW - 5, y + 4.5, 2.6);
    y += 16;

    // ---- check details ----
    var etiTxt = rec.eti ? rec.eti + (rec.etiValidUntil ? ' (valid to ' + monthLabel(rec.etiValidUntil) + ')' : '') : '';
    var drtTxt = rec.drtSerial + (rec.drtValidUntil ? ' (valid to ' + monthLabel(rec.drtValidUntil) + ')' : '');
    var META = [
      ['Engineer', rec.engineer, 'Date of check', labelDate(rec.date)],
      ['Ice Bath / Jig ID', rec.bathId, 'Dostmann (DRT) SN', drtTxt],
      ['ETI SN', etiTxt, 'Room temp (°C)', rec.roomTemp]
    ];
    META.forEach(function (r) {
      [[r[0], r[1], MX], [r[2], r[3], MX + IN / 2 + 2]].forEach(function (c) {
        T(c[0] + ':', c[2], y + 3.6, 7.6);
        var f = fit(c[1], IN / 2 - 36, 8.4, 'bold');
        T(f.t, c[2] + 30, y + 3.6, f.sz, 'bold');
        doc.setLineDashPattern([0.4, 0.6], 0); doc.setDrawColor(RULE_D[0], RULE_D[1], RULE_D[2]); doc.setLineWidth(0.2);
        doc.line(c[2] + 29, y + 4.8, c[2] + IN / 2 - 4, y + 4.8); doc.setLineDashPattern([], 0);
      });
      y += 6.2;
    });
    y += 2;

    // ---- preparation ----
    y = section('Bath preparation & measurement checks', y);
    PREP.forEach(function (q, i) {
      cell(q, MX, y, IN - 24, 5.6, { align: 'left' });
      var a = (rec.prep || [])[i] || '';
      cell(a, MX + IN - 24, y, 24, 5.6, { style: 'bold', fill: a === 'No' ? RED_BG : null, rgb: a === 'No' ? RED_TX : INK });
      y += 5.6;
    });
    y += 3;

    // ---- probe results: one column per probe, 10 per table (as the Excel sheet) ----
    var list = tested(rec);
    var notTested = (rec.probes || []).filter(function (p) { return parseMilli(p.measured) == null; });
    y = section('Probe results — one column per probe', y);
    var LBL = 50, PER = 10;
    for (var start = 0; start < Math.max(list.length, 1); start += PER) {
      var chunk = list.slice(start, start + PER);
      var cw = (IN - LBL) / Math.max(chunk.length, 1);
      var rows = [
        ['Probe ID / serial number', function (p) { return p.sn + (p.port ? ' (' + p.port + ')' : ''); }, { style: 'bold', fill: HDR_BG }],
        ['Probe condition', function (p) { return p.condition; }],
        ['Measured temperature (°C)', function (p) { return fmtMilli(parseMilli(p.measured)); }],
        ['Probe correction (°C)', function (p) { return fmtMilli(p.corr0); }, { fill: AMBER_BG }],
        ['Corrected temperature (°C)', function (p) { return fmtMilli(evaluate(p.measured, p.corr0).corrected); }, { style: 'bold' }],
        ['Result', function (p) { return evaluate(p.measured, p.corr0).result; }, 'result'],
        ['Action required', function (p) { return evaluate(p.measured, p.corr0).action; }, 'action']
      ];
      rows.forEach(function (r) {
        var h = 6;
        cell(r[0], MX, y, LBL, h, { style: 'bold', align: 'left', size: 7.4, fill: r[2] && r[2].fill });
        chunk.forEach(function (p, i) {
          var v = r[1](p), o = r[2] && typeof r[2] === 'object' ? { style: r[2].style, fill: r[2].fill } : {};
          var bad = evaluate(p.measured, p.corr0).result === 'INVESTIGATE';
          if (r[2] === 'result') o = { style: 'bold', fill: bad ? RED_BG : GREEN_BG, rgb: bad ? RED_TX : GREEN_TX };
          if (r[2] === 'action') o = bad ? { style: 'bold', rgb: RED_TX, size: 6.6 } : {};
          cell(v, MX + LBL + i * cw, y, cw, h, o);
        });
        y += h;
      });
      y += 2;
    }
    if (notTested.length) { T('Not tested this time: ' + notTested.map(function (p) { return p.key; }).join(', '), MX, y + 2.5, 7.4, 'italic', NOTE); y += 5; }
    y += 1;

    // ---- observations ----
    y = section('Observations / notes — record any damage identified or other relevant observations', y);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
    var lines = doc.splitTextToSize(ascii(rec.notes || 'N/A'), IN - 4).slice(0, 8);
    var nh = Math.max(12, lines.length * 3.6 + 4);
    box(MX, y, IN, nh);
    lines.forEach(function (l, i) { T(l, MX + 2, y + 4.2 + i * 3.6, 8); });
    y += nh + 3;

    // ---- probe investigations (the Excel sheet's TEXTJOIN line) ----
    var inv = list.filter(function (p) { return evaluate(p.measured, p.corr0).result === 'INVESTIGATE'; }).map(function (p) { return p.sn; });
    if (inv.length) y = section('PROBE INVESTIGATION ACTIONS REQUIRED — PROBE(S): ' + inv.join(', '), y, RED_BG, RED_TX);
    else y = section('PROBE INVESTIGATIONS — only complete where required', y);
    [['Probe investigation required?', rec.invRequired || (inv.length ? '' : 'N/A')], ['Laboratory Manager informed?', rec.lmInformed || (inv.length ? '' : 'N/A')]].forEach(function (r) {
      cell(r[0], MX, y, IN - 24, 5.6, { align: 'left' }); cell(r[1], MX + IN - 24, y, 24, 5.6, { style: 'bold' }); y += 5.6;
    });
    y += 3;

    // ---- signature ----
    var SH = 10, a = MX + IN * 0.36, b = MX + IN * 0.68;
    box(MX, y, IN, SH, null, RULE_D);
    doc.setDrawColor(RULE_D[0], RULE_D[1], RULE_D[2]); doc.line(a, y, a, y + SH); doc.line(b, y, b, y + SH);
    T("Engineer's Name:", MX + 2, y + 3.4, 7.3); T(rec.engineer, MX + 5, y + 7.6, 8.5, 'bold');
    T('Signature:', a + 2, y + 3.4, 7.3);
    if (script) { doc.setFont('DancingScript', 'normal'); doc.setFontSize(13); doc.setTextColor(SIGCOL[0], SIGCOL[1], SIGCOL[2]); doc.text(ascii(rec.engineer), a + 5, y + 8); }
    else T(rec.engineer, a + 5, y + 8, 11, 'italic', SIGCOL);
    T('Date:', b + 2, y + 3.4, 7.3); T(labelDate(rec.date), b + 6, y + 7.6, 8.5, 'bold');
    y += SH + 4;

    // ---- laboratory sign-off (left blank for the lab) ----
    y = section('LABORATORY SIGN-OFF', y);
    cell('Deviation / nonconformance logged where required', MX, y, IN - 24, 6, { align: 'left' }); cell('', MX + IN - 24, y, 24, 6); y += 6;
    cell('Reviewer name:', MX, y, IN / 2, 7, { align: 'left' }); cell('Review date:', MX + IN / 2, y, IN / 2, 7, { align: 'left' }); y += 7;

    // ---- footer ----
    T(SHEET_REF + ' · ' + DOC_REF + ' · LabCal ' + (rec.appVersion || ''), MX, PH - 6, 6.6, 'normal', NOTE);
    T('Offsets file: ' + (rec.offsetsFile || '-'), PW - MX, PH - 6, 6.6, 'normal', NOTE, 'right');
    return doc;
  }
  function pdfBlob(rec) { return buildPdf(rec).output('blob'); }

  global.LabCalIceBath = {
    TOL_MILLI: TOL_MILLI, TOL_TEXT: TOL_TEXT, CONDITIONS: CONDITIONS, PREP: PREP, CHANGE_EVENT: CHANGE_EVENT,
    DOC_REF: DOC_REF, KEY_CHECKS: KEY_CHECKS, KEY_DRAFT: KEY_DRAFT,
    parseMilli: parseMilli, milliOfNumber: milliOfNumber, fmtMilli: fmtMilli, tooManyDecimals: tooManyDecimals, notThreeDecimals: notThreeDecimals,
    evaluate: evaluate, probesFromOffsets: probesFromOffsets, pairs: pairs, sideOf: sideOf,
    isoOf: isoOf, mondayOf: mondayOf, labelDate: labelDate, labelDay: labelDay, shortDay: shortDay, monthLabel: monthLabel,
    checks: checks, sortedChecks: sortedChecks, getCheck: getCheck, addCheck: addCheck, mergeChecks: mergeChecks,
    loadDraft: loadDraft, saveDraft: saveDraft, clearDraft: clearDraft, lastBathId: lastBathId, setBathId: setBathId,
    summary: summary, weekStatus: weekStatus, problems: problems, fromOffsets: fromOffsets, finalise: finalise,
    fileName: fileName, buildPdf: buildPdf, pdfBlob: pdfBlob
  };
})(typeof window !== 'undefined' ? window : this);
