/* eCash Card order page as one sheet: every choice is a row, the address opens in its own sheet.
   checkout.js owns the data (designs, quote, address check, invoice); this file only shows and hides.
   Every field stays in the form, so nothing typed is lost when the address sheet closes. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var form = $('fc-form'), dlg = $('fc-addr');
  if (!form || !dlg) return;
  var C = window.fcCheckout || {};
  var body = document.body;
  var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  body.classList.add('fc-sheeted');
  dlg.hidden = true;

  /* ---------- the address sheet ---------- */
  var opener = null;
  var locMode = 'pending';   // pending: town and postcode not asked yet; auto: filled by a suggestion; manual: typed
  function isOpen() { return !dlg.hidden; }
  function nav() { if (typeof window.fcOnStep === 'function') window.fcOnStep(); }
  function firstEmpty() {
    var ids = ['fc-country', 'fc-name', 'fc-street1'];
    for (var i = 0; i < ids.length; i++) { var el = $(ids[i]); if (el && !el.value.trim()) return el; }
    return null;
  }
  function openAddress(focusEl) {
    if (!isOpen()) {
      opener = document.activeElement;
      dlg.hidden = false;
      body.classList.add('fc-addr-open');
      $('fc-checkout').setAttribute('data-addr', 'open');
      [$('fc-scroll'), $('fc-sum')].forEach(function (el) { if (el) el.inert = true; });
      fit();
      nav();
    }
    syncLoc();
    var f = focusEl || firstEmpty() || $('fc-addr-h');
    setTimeout(function () { f.focus({ preventScroll: true }); if (f.scrollIntoView && f !== $('fc-addr-h')) f.scrollIntoView({ block: 'nearest' }); }, reduce ? 0 : 30);
  }
  function close() {
    if (!isOpen()) return;
    dlg.hidden = true;
    if (C.sheetClosed) C.sheetClosed();
    body.classList.remove('fc-addr-open', 'fc-kb');
    $('fc-checkout').removeAttribute('data-addr');
    [$('fc-scroll'), $('fc-sum')].forEach(function (el) { if (el) el.inert = false; });
    sync();
    nav();
    var back = opener && document.contains(opener) && !dlg.contains(opener) ? opener : $('fc-ship-row');
    opener = null;
    back.focus({ preventScroll: true });
  }
  $('fc-ship-row').addEventListener('click', function () { openAddress(); });
  $('fc-addr-x').addEventListener('click', close);
  dlg.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      // An open pick list closes first (checkout.js handles that and marks the event).
      if (dlg.querySelector('[aria-expanded="true"]')) return;
      e.preventDefault(); close();
    } else if (e.key === 'Tab') {
      var f = [].filter.call(dlg.querySelectorAll('button, input:not([type=hidden]), [href], [tabindex]:not([tabindex="-1"])'), function (el) { return !el.disabled && el.offsetParent !== null; });
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  // Enter in a field of the address sheet is "Use this address", not Pay.
  dlg.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.defaultPrevented) return;
    var t = e.target;
    if (!t.matches || !t.matches('input') || t.getAttribute('aria-expanded') === 'true') return;
    e.preventDefault();
    done();
  });

  var doneBusy = false;
  function done() {
    if (doneBusy) return;
    var errs = C.checkAddress ? C.checkAddress() : {};
    if (errs['fc-city'] || errs['fc-state'] || errs['fc-zip']) setLoc('manual');
    var b = $('fc-addr-done');
    doneBusy = true; b.setAttribute('aria-busy', 'true'); b.textContent = 'Checking';
    var end = function () { doneBusy = false; b.removeAttribute('aria-busy'); b.textContent = 'Use this address'; };
    Promise.resolve(C.confirmAddress ? C.confirmAddress() : true).then(function (ok) { end(); if (ok) close(); }, end);
  }
  $('fc-addr-done').addEventListener('click', done);

  // A suggestion filled street, town, region and postcode: show them as one line, and close when complete.
  function afterPick() {
    setLoc('auto');
    var errs = C.checkAddress ? C.checkAddress() : {};
    var keys = Object.keys(errs);
    // Complete: the apartment is the last thing a suggestion cannot know, so the buyer lands there, with
    // "Use this address" (or Enter) one tap away.
    if (!keys.length) { var apt = $('fc-street2'); apt.focus(); if (apt.scrollIntoView) apt.scrollIntoView({ block: 'nearest' }); return; }
    if (errs['fc-city'] || errs['fc-state'] || errs['fc-zip']) setLoc('manual');
    var el = $(keys[0]);
    if (el) el.focus();
  }

  /* ---------- town, region, postcode: one line once a suggestion filled them ---------- */
  function locText() {
    return [$('fc-city-wrap').hidden ? '' : $('fc-city').value.trim(),
      [$('fc-state-wrap').hidden ? '' : $('fc-state').value.trim(), $('fc-zip-wrap').hidden ? '' : $('fc-zip').value.trim()].filter(Boolean).join(' ')]
      .filter(Boolean).join(', ');
  }
  function anyLoc() { return ['fc-city-wrap', 'fc-state-wrap', 'fc-zip-wrap'].some(function (id) { return !$(id).hidden; }); }
  function setLoc(m) { locMode = m; syncLoc(); }
  function syncLoc() {
    var has = anyLoc(), t = locText();
    var bad = ['fc-city', 'fc-state', 'fc-zip'].some(function (id) { return $(id).getAttribute('aria-invalid') === 'true'; });
    if (bad) locMode = 'manual';
    var showFields = has && locMode === 'manual';
    $('fc-loc').hidden = !showFields;
    $('fc-locsum').hidden = !has || showFields || (locMode === 'pending' && !$('fc-street1').value.trim());
    $('fc-locsum-t').textContent = locMode === 'auto' && t ? t : '';
    $('fc-locsum-edit').textContent = locMode === 'auto' && t ? 'Edit' : 'Enter the rest by hand';
  }
  $('fc-street1').addEventListener('input', function () { if (locMode === 'pending') syncLoc(); });
  $('fc-locsum-edit').addEventListener('click', function () {
    setLoc('manual');
    var f = [].filter.call($('fc-loc').querySelectorAll('input'), function (el) { return el.offsetParent !== null; })[0];
    if (f) f.focus();
  });
  // The carrier's suggestion or a Pay error points at a field: open the sheet there.
  function reveal(el) {
    if (!el || !dlg.contains(el)) return;
    if ($('fc-loc').contains(el)) setLoc('manual');
    if (!isOpen()) openAddress(el.matches && el.matches('input') ? el : null);
  }

  // Suggestions open under the street field: bring the field to the top of the sheet so they show above the keyboard.
  var asug = $('fc-asug');
  if (asug && 'MutationObserver' in window) {
    new MutationObserver(function () {
      // An open suggestion list gets the whole sheet: "Use this address" steps aside until it closes.
      $('fc-addr').classList.toggle('fc-sug-open', !asug.hidden);
      if (asug.hidden || !isOpen()) return;
      var bodyEl = $('fc-addr-body'), field = $('fc-street1').closest('.fc-field');
      bodyEl.scrollTop += field.getBoundingClientRect().top - bodyEl.getBoundingClientRect().top - 4;
    }).observe(asug, { attributes: true, attributeFilter: ['hidden'] });
  }

  /* ---------- the rows: what is chosen so far ---------- */
  function sync() {
    var v = $('fc-ship-val');
    v.textContent = '';
    var name = $('fc-name').value.trim(), street = $('fc-street1').value.trim();
    var errs = C.checkAddress ? C.checkAddress() : {};
    if (name && street && !Object.keys(errs).length) {
      var b = document.createElement('span'); b.className = 'fc-rv1'; b.textContent = name;
      var s = document.createElement('small'); s.textContent = [street, $('fc-city').value.trim() || (C.countryName ? C.countryName() : '')].filter(Boolean).join(', ');
      v.appendChild(b); v.appendChild(s);
    } else {
      var a = document.createElement('span'); a.className = 'fc-add'; a.textContent = street || name ? 'Finish your address' : 'Add address';
      v.appendChild(a);
    }
    var n = C.cardsValue ? C.cardsValue() : 1;
    var badge = $('fc-badge');
    badge.textContent = '×' + (isNaN(n) ? '–' : n);
    badge.hidden = isNaN(n) || n < 2;
    body.setAttribute('data-many', isNaN(n) || n < 2 ? '0' : n < 3 ? '1' : '2');
    if (isOpen()) syncLoc();
  }
  ['fc-cards'].forEach(function (id) { $(id).addEventListener('input', sync); });
  $('fc-row-cards').addEventListener('click', function () { setTimeout(sync, 0); });
  var flagEl = $('fc-flag');
  if (flagEl && 'MutationObserver' in window) {
    new MutationObserver(function () { $('fc-flagchip').textContent = flagEl.textContent; syncLoc(); }).observe(flagEl, { childList: true, characterData: true, subtree: true });
  }

  /* ---------- card designs: a tile each when there is more than one ---------- */
  var tilesFor = '';
  function renderDesigns() {
    var ds = C.designs ? C.designs() : [];
    var key = ds.map(function (d) { return d.id; }).join(',');
    if (key === tilesFor) return;
    tilesFor = key;
    var box = $('fc-dtiles');
    box.textContent = '';
    $('fc-designs').hidden = ds.length < 2;
    if (ds.length < 2) return;
    ds.forEach(function (d) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'fc-dtile'; b.setAttribute('role', 'radio'); b.setAttribute('data-id', d.id);
      var img = document.createElement('img'); img.src = d.image; img.alt = ''; img.width = 120; img.height = 76; img.decoding = 'async'; img.loading = 'lazy';
      var nm = document.createElement('span'); nm.textContent = d.name;
      b.appendChild(img); b.appendChild(nm);
      b.addEventListener('click', function () { if (C.chooseDesign) C.chooseDesign(d.id); });
      box.appendChild(b);
    });
    box.setAttribute('role', 'radiogroup');
    box.setAttribute('aria-label', 'Card design');
  }
  function showDesign(d) {
    renderDesigns();
    [].forEach.call($('fc-dtiles').children, function (b) { b.setAttribute('aria-checked', String(b.getAttribute('data-id') === d.id)); });
    var pic = document.querySelector('#fc-stage .fc-card picture');
    if (!pic) return;
    var src = pic.querySelector('source'), img = pic.querySelector('img');
    if (src) { if (d.imageWebp) { src.srcset = d.imageWebp; src.disabled = false; } else src.removeAttribute('srcset'); }
    if (img) { img.src = d.image; img.alt = 'The eCash Card: ' + d.name + '.'; }
  }

  /* ---------- the keyboard: the address sheet is as tall as the room above it ---------- */
  var vv = window.visualViewport;
  var tallest = 0;
  function fit() {
    var h = Math.round(vv ? vv.height : window.innerHeight);
    tallest = Math.max(tallest, h);
    document.documentElement.style.setProperty('--fc-vh', h + 'px');
    var a = document.activeElement;
    var typing = Boolean(a && a.matches && a.matches('input:not([type="hidden"])'));
    body.classList.toggle('fc-kb', typing && h < tallest * 0.8);
    dlg.style.transform = vv && isOpen() && vv.offsetTop > 0 ? 'translateY(' + Math.round(vv.offsetTop) + 'px)' : '';
  }
  if (vv) { vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); }
  window.addEventListener('resize', fit);
  document.addEventListener('focusin', fit);
  document.addEventListener('focusout', function () { setTimeout(fit, 0); });
  fit();

  window.fcSheet = { openAddress: openAddress, close: close, isOpen: isOpen, reveal: reveal, afterPick: afterPick, sync: sync, showDesign: showDesign };
  sync();
})();
