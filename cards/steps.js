/* eCash Card order page: one screen per step, the card hero and its motion.
   checkout.js owns the data (quote, address check, invoice); this file only moves between steps.
   Every field stays in the page on every step, so nothing typed is lost going back or forward. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var form = $('fc-form'), track = $('fc-track');
  if (!form || !track) return;
  var C = window.fcCheckout || {};
  var body = document.body;
  var panes = [].slice.call(track.querySelectorAll('.fc-pane'));
  var last = panes.length - 1;
  var cur = 0;
  var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  var tilt = $('fc-tilt');
  var head = $('fc-step-title');
  var desk = window.matchMedia ? matchMedia('(min-width: 900px)') : { matches: false };
  body.classList.add('fc-stepped');

  /* ---------- step dots ---------- */
  var dots = $('fc-dots');
  panes.forEach(function (p, i) {
    var li = document.createElement('li');
    li.setAttribute('aria-label', 'Step ' + (i + 1) + ' of ' + panes.length);
    dots.appendChild(li);
  });

  function render() {
    body.setAttribute('data-step', String(cur));
    // Only the step on screen can take focus or be read; typed values stay in the inert ones.
    panes.forEach(function (p, i) { p.classList.toggle('fc-cur', i === cur); p.inert = i !== cur; });
    [].forEach.call(dots.children, function (li, i) {
      li.className = i < cur ? 'fc-done' : i === cur ? 'fc-cur' : '';
      if (i === cur) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    $('fc-step-title').textContent = panes[cur].getAttribute('data-title');
    $('fc-prev').style.visibility = cur ? 'visible' : 'hidden';
    $('fc-next').hidden = cur === last;
    $('fc-pay').hidden = cur !== last;
    facts(cur === 0);
    size();
  }
  function place(smooth) {
    track.scrollTo({ left: panes[cur].offsetLeft - panes[0].offsetLeft, behavior: smooth && !reduce ? 'smooth' : 'auto' });
  }
  function swing(dir) {
    if (reduce || !tilt) return;
    tilt.classList.remove('fc-swing-f', 'fc-swing-b');
    void tilt.offsetWidth;
    tilt.classList.add(dir > 0 ? 'fc-swing-f' : 'fc-swing-b');
  }
  function firstField(p) {
    return [].filter.call(p.querySelectorAll('input:not([type=hidden]):not([tabindex="-1"])'), function (el) { return !el.closest('[hidden]') && !el.value; })[0];
  }
  function go(n, o) {
    o = o || {};
    n = Math.max(0, Math.min(last, n));
    if (n === cur) { place(false); return; }
    var dir = n > cur ? 1 : -1;
    cur = n;
    render();
    place(true);
    swing(dir);
    if (window.fcOnStep) window.fcOnStep();
    try { history[o.push ? 'pushState' : 'replaceState']({ fcStep: n }, ''); } catch (e) {}
    if (o.focus) focusStep(n, o.focus);
  }
  // Focus follows the step: its first empty field, or the step title (on a phone, where a field would pop the keyboard).
  function focusStep(n, how) {
    var f = how === 'field' ? firstField(panes[n]) : null;
    (f || head).focus({ preventScroll: true });
  }
  function coarse() { return Boolean(window.matchMedia && matchMedia('(pointer: coarse)').matches); }

  /* ---------- checks per step (the full check still runs on Pay) ---------- */
  function errorsFor(i) {
    var errs = {};
    var add = function (o) { Object.keys(o || {}).forEach(function (k) { if (o[k]) errs[k] = o[k]; }); };
    if (i === 0 && C.checkCards) { var e = C.checkCards(); if (e) errs['fc-cards'] = e; }
    if (i >= 1 && i <= 3 && C.checkAddress) add(C.checkAddress());
    if (i === 4 && C.selectedRate && !C.selectedRate()) errs['fc-rate'] = $('fc-rates').hidden ? 'Add your address to see shipping options.' : 'Choose a shipping method.';
    var ids = Object.keys(errs).filter(function (id) { var el = $(id) || $(id + '-err'); return el && panes[i].contains(el); });
    [].forEach.call(panes[i].querySelectorAll('.fc-input, #fc-cards'), function (el) {
      if (el.id && C.setErr) C.setErr(el.id, errs[el.id] && ids.indexOf(el.id) !== -1 ? errs[el.id] : '');
    });
    if (i === 4) $('fc-rate-err').textContent = errs['fc-rate'] || '';
    return ids;
  }
  function next() {
    var bad = errorsFor(cur);
    if (bad.length) {
      var el = $(bad[0]);
      if (el && el.focus) el.focus(); else ($(bad[0] + '-err') || {}).scrollIntoView && $(bad[0] + '-err').scrollIntoView({ block: 'nearest' });
      if (!reduce) { form.classList.remove('fc-shake'); void form.offsetWidth; form.classList.add('fc-shake'); }
      return;
    }
    go(cur + 1, { push: true, focus: !coarse() || cur + 1 <= 3 ? 'field' : 'head' });
  }
  $('fc-next').addEventListener('click', next);
  $('fc-prev').addEventListener('click', function () {
    if (history.state && history.state.fcStep > 0) history.back(); else go(cur - 1, { focus: 'head' });
  });
  window.addEventListener('popstate', function (e) {
    if (e.state && typeof e.state.fcStep === 'number' && !$('fc-checkout').hidden) go(e.state.fcStep, { focus: 'head' });
  });
  // Enter in a field is Next on every step but the last; there it is Pay. The address check's own answer
  // ("Use this address", "Keep mine") is the one Pay that may start from another step.
  document.addEventListener('submit', function (e) {
    if (e.target !== form || cur === last) return;
    if (C.resubmitting && C.resubmitting()) return;
    e.preventDefault(); e.stopImmediatePropagation();
    next();
  }, true);
  // A field that gets focus (a Pay error, the address check, the Tab key) brings its step with it.
  track.addEventListener('focusin', function (e) {
    var i = panes.indexOf(e.target.closest('.fc-pane'));
    if (i !== -1 && i !== cur) go(i);
    else place(false);
  });
  track.addEventListener('scroll', function () {
    // Browsers scroll a focused field into view; keep the track on a whole step.
    clearTimeout(track._t); track._t = setTimeout(function () { if (Math.abs(track.scrollLeft - (panes[cur].offsetLeft - panes[0].offsetLeft)) > 2) place(false); }, 120);
  });
  window.addEventListener('resize', function () { place(false); size(); });
  // For checkout.js: a field it must focus (a Pay error, the address check) brings its step forward first.
  window.fcSteps = {
    go: function (n) { go(n); },
    reveal: function (el) { var i = panes.indexOf(el && el.closest ? el.closest('.fc-pane') : null); if (i !== -1 && i !== cur) go(i); return i; },
    step: function () { return cur; }
  };

  /* ---------- desktop: the sheet is as tall as the step on screen ---------- */
  function size() {
    if (!desk.matches) { track.style.height = ''; return; }
    track.style.height = panes[cur].scrollHeight + 'px';
  }
  // Watch each pane's children too: a pane is capped at the track's height, so text filled in later
  // (the price line arrives with the config) grows the content without resizing the pane itself.
  if ('ResizeObserver' in window) { var ro = new ResizeObserver(function () { size(); }); panes.forEach(function (p) { ro.observe(p); Array.prototype.forEach.call(p.children, function (c) { ro.observe(c); }); }); }

  /* ---------- the card: count, flag, tilt ---------- */
  function syncBadge() {
    var n = C.cardsValue ? C.cardsValue() : 10;
    $('fc-badge').textContent = '×' + (isNaN(n) ? '–' : n);
    body.setAttribute('data-many', isNaN(n) || n < 2 ? '0' : n < 3 ? '1' : '2');
    if (!reduce && tilt) { tilt.classList.remove('fc-deal'); void tilt.offsetWidth; tilt.classList.add('fc-deal'); }
  }
  panes[0].addEventListener('click', function () { setTimeout(syncBadge, 0); });
  $('fc-cards').addEventListener('input', syncBadge);
  syncBadge();
  var flagEl = $('fc-flag');
  if (flagEl && 'MutationObserver' in window) {
    new MutationObserver(function () { $('fc-flagchip').textContent = flagEl.textContent; }).observe(flagEl, { childList: true, characterData: true, subtree: true });
  }
  var stage = $('fc-card3d');
  if (stage && !reduce && window.matchMedia('(pointer: fine)').matches) {
    stage.addEventListener('pointermove', function (e) {
      var r = stage.getBoundingClientRect();
      var x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
      tilt.style.setProperty('--ry', (-14 + x * 22).toFixed(1) + 'deg');
      tilt.style.setProperty('--rx', (8 - y * 16).toFixed(1) + 'deg');
      tilt.style.setProperty('--gx', (50 + x * 60).toFixed(0) + '%');
    });
    stage.addEventListener('pointerleave', function () { tilt.style.removeProperty('--ry'); tilt.style.removeProperty('--rx'); tilt.style.removeProperty('--gx'); });
  }

  /* ---------- the dock: the total once shipping is priced, the cards subtotal before that ---------- */
  function syncDock() {
    var t = $('fc-v-total').textContent, sub = $('fc-v-cards').textContent;
    var early = t === '\u2013' && sub !== '\u2013';
    $('fc-dock-lbl').textContent = early ? 'Subtotal' : 'Total';
    $('fc-dock-sub').textContent = sub;
    $('fc-dock-sub').hidden = !early;
    $('fc-v-total').hidden = early;
    $('fc-v-total2').textContent = t;
  }
  if ('MutationObserver' in window) {
    var mo = new MutationObserver(syncDock);
    ['fc-v-total', 'fc-v-cards'].forEach(function (id) { mo.observe($(id), { childList: true, characterData: true, subtree: true }); });
  }
  syncDock();

  /* ---------- the five facts: swipe, tap a dot, or let them turn ---------- */
  var items = [].slice.call(document.querySelectorAll('#fc-facts li'));
  var fdots = $('fc-fdots');
  var fi = 0, ftimer = null, fpaused = false;
  items.forEach(function (li, i) {
    var b = document.createElement('button');
    b.type = 'button'; b.setAttribute('aria-label', 'Fact ' + (i + 1) + ' of ' + items.length);
    b.addEventListener('click', function () { showFact(i); fpaused = true; });
    fdots.appendChild(b);
  });
  function showFact(i) {
    fi = (i + items.length) % items.length;
    items.forEach(function (li, k) { li.classList.toggle('fc-on', k === fi); li.setAttribute('aria-hidden', String(k !== fi)); });
    [].forEach.call(fdots.children, function (b, k) { b.setAttribute('aria-pressed', String(k === fi)); });
  }
  function facts(on) {
    clearInterval(ftimer); ftimer = null;
    if (on && !reduce) ftimer = setInterval(function () { if (!fpaused && !document.hidden) showFact(fi + 1); }, 4800);
  }
  var fl = $('fc-facts'), sx = null;
  fl.addEventListener('pointerdown', function (e) { sx = e.clientX; });
  fl.addEventListener('pointerup', function (e) {
    if (sx === null) return;
    var dx = e.clientX - sx; sx = null; fpaused = true;
    showFact(Math.abs(dx) > 30 ? fi + (dx < 0 ? 1 : -1) : fi + 1);
  });
  showFact(0);

  /* ---------- keyboard up on a phone: the card steps aside, a list gets the room ----------
     The keyboard is read from the visual viewport against the tallest one seen at this width, not against
     innerHeight: a WebView that resizes with the keyboard (Android, and the Flash app on iPhone going by a
     screenshot where the card stayed) shrinks innerHeight too, so the old test never fired. Shorter screens
     without a keyboard are handled in CSS by the height on screen. */
  var vv = window.visualViewport;
  var tallest = {};   // the tallest visual viewport seen per width, so a rotation with the keyboard up keeps working
  var touch = window.matchMedia ? matchMedia('(pointer: coarse)') : { matches: false };
  function typing() {
    var a = document.activeElement;
    return Boolean(a && a.matches && a.matches('input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), textarea'));
  }
  function fit() {
    var h = Math.round(vv ? vv.height : window.innerHeight);
    var w = window.innerWidth;
    tallest[w] = Math.max(tallest[w] || 0, h);
    document.documentElement.style.setProperty('--fc-vh', h + 'px');
    // Only on a touch screen, with a field focused and the view much shorter than it was: a desktop window
    // made shorter, or a pinch-zoom with nothing focused, is not a keyboard.
    var kb = !desk.matches && touch.matches && typing() && h < tallest[w] * 0.8 && !$('fc-checkout').hidden;
    body.classList.toggle('fc-kb', kb);
    // iOS can shift the visual viewport inside the layout viewport while typing; the shell follows it then, and only then.
    var vt = kb && vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
    $('fc-order').style.transform = vt ? 'translateY(' + vt + 'px)' : '';
    fitList();
  }
  // With the keyboard up or on a very short screen (under 480 px, as in the CSS), an open list (country, region)
  // sits under its field, label and all, at the top of the step and ends above the dock. Elsewhere (a tablet,
  // a desktop window) the list keeps its own 220 px height.
  function fitList() {
    var open = track.querySelector('.fc-pane.fc-cur [role="combobox"][aria-expanded="true"]');
    var h = vv ? vv.height : window.innerHeight;
    var inp = open && !desk.matches && (body.classList.contains('fc-kb') || h < 480) ? open : null;
    body.classList.toggle('fc-picking', Boolean(inp));
    [].forEach.call(track.querySelectorAll('.fc-combo .fc-list'), function (l) { if (!inp || l.id !== inp.getAttribute('aria-controls')) l.style.maxHeight = ''; });
    if (!inp) { keepInView(); return; }
    var pane = panes[cur], list = $(inp.getAttribute('aria-controls'));
    var field = inp.closest('.fc-field') || inp;
    pane.scrollTop += field.getBoundingClientRect().top - pane.getBoundingClientRect().top - 2;
    var pr = pane.getBoundingClientRect(), ir = inp.getBoundingClientRect();
    if (list && list.closest('.fc-combo')) list.style.maxHeight = Math.max(132, Math.floor(pr.bottom - ir.bottom - 8)) + 'px';
  }
  // A focused field stays inside its step when the room shrinks (the keyboard opening after the focus).
  function keepInView() {
    var a = document.activeElement, pane = panes[cur];
    if (desk.matches || !typing() || !pane.contains(a)) return;
    var pr = pane.getBoundingClientRect(), r = a.getBoundingClientRect();
    if (r.bottom > pr.bottom - 6) pane.scrollTop += Math.min(r.bottom - pr.bottom + 6, r.top - pr.top - 4);
    else if (r.top < pr.top + 4) pane.scrollTop -= pr.top + 4 - r.top;
  }
  if (vv) { vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); }
  window.addEventListener('resize', fit);
  document.addEventListener('focusin', fit);
  document.addEventListener('focusout', function () { setTimeout(fit, 0); });
  if ('MutationObserver' in window) {
    new MutationObserver(function () { fitList(); }).observe(track, { attributes: true, subtree: true, attributeFilter: ['aria-expanded'] });
  }
  fit();

  try { history.replaceState({ fcStep: 0 }, ''); } catch (e) {}
  render();
  place(false);
})();
