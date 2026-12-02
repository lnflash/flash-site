/* Flashcard checkout: country picker, card counter, live quote, Lightning invoice. Talks to /api/cards/. */
(function () {
  'use strict';
  var API = '/api/cards';
  var $ = function (id) { return document.getElementById(id); };
  var form = $('fc-form');
  if (!form) return;

  var cfg = null;
  var rules = {};         // code -> address rules
  var names = null;       // Intl.DisplayNames
  var country = '';       // chosen ISO code
  var quote = null;       // last quote answer
  var quoteKey = '';      // what that quote was for
  var quoteSeq = 0;
  var quoteTimer = null;
  var quoting = null;     // promise of the quote in flight
  var rateId = '';
  var order = null;
  var pollTimer = null;
  var tickTimer = null;
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  /* ---------- helpers ---------- */
  function money(cents) {
    if (cents == null) return '–';
    var whole = cents % 100 === 0;
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 }).format(cents / 100);
  }
  function sats(n) { return n == null ? '' : new Intl.NumberFormat('en-US').format(n) + ' sats'; }
  function flag(code) {
    if (!/^[A-Z]{2}$/.test(code)) return '';
    return String.fromCodePoint(0x1F1E6 + code.charCodeAt(0) - 65, 0x1F1E6 + code.charCodeAt(1) - 65);
  }
  function nameOf(code) {
    try { names = names || new Intl.DisplayNames(['en'], { type: 'region' }); return names.of(code) || code; } catch (e) { return code; }
  }
  function fold(s) { return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }
  function val(id) { return ($(id).value || '').trim(); }
  function api(method, path, body) {
    return fetch(API + path, {
      method: method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin'
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; return j; });
    });
  }
  function setErr(id, msg) {
    var errEl = $(id + '-err');
    if (errEl) errEl.textContent = msg || '';
    var input = $(id);
    if (input && input.tagName === 'INPUT') {
      if (msg) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
    }
  }
  // Plain text only: messages can come from the server, so they never reach innerHTML.
  // The one address we show becomes a mail link.
  var MAIL = 'card@getflash.io';
  function alertMsg(msg) {
    var wrap = $('fc-alert-wrap'), el = $('fc-alert');
    if (!msg) { wrap.hidden = true; return; }
    el.textContent = '';
    String(msg).split(MAIL).forEach(function (part, i) {
      if (i) { var a = document.createElement('a'); a.href = 'mailto:' + MAIL; a.textContent = MAIL; el.appendChild(a); }
      el.appendChild(document.createTextNode(part));
    });
    wrap.hidden = false;
  }

  /* ---------- card counter ---------- */
  var cardsInput = $('fc-cards');
  function cardsValue() {
    var v = cardsInput.value.trim();
    return /^\d+$/.test(v) ? Number(v) : NaN;
  }
  function syncCounter() {
    var n = cardsValue();
    var max = cfg ? cfg.maxCards : 200, min = cfg ? cfg.minCards : 1;
    $('fc-minus').disabled = !(n > min);
    $('fc-plus').disabled = !(n < max) && !isNaN(n);
    Array.prototype.forEach.call(document.querySelectorAll('.fc-pick'), function (b) {
      b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-n')) === n));
    });
    $('fc-l-cards').textContent = (isNaN(n) ? 0 : n) + (n === 1 ? ' Flashcard' : ' Flashcards');
  }
  function checkCards() {
    var n = cardsValue();
    var max = cfg ? cfg.maxCards : 200, min = cfg ? cfg.minCards : 1;
    if (isNaN(n) || n < min) return 'Enter a whole number of cards, ' + min + ' or more.';
    if (n > max) return 'For more than ' + max + ' cards, email card@getflash.io and we quote by hand.';
    return '';
  }
  function setCards(n) {
    cardsInput.value = String(n);
    onCardsChange();
  }
  function onCardsChange() {
    syncCounter();
    var e = checkCards();
    setErr('fc-cards', e);
    if (!e) scheduleQuote(250);
    else renderSummary();
  }
  $('fc-minus').addEventListener('click', function () { var n = cardsValue(); setCards(isNaN(n) ? 1 : Math.max(cfg ? cfg.minCards : 1, Math.min(n - 1, cfg ? cfg.maxCards : 200))); });
  $('fc-plus').addEventListener('click', function () { var n = cardsValue(); setCards(isNaN(n) ? 1 : Math.min(cfg ? cfg.maxCards : 200, n + 1)); });
  cardsInput.addEventListener('input', onCardsChange);
  Array.prototype.forEach.call(document.querySelectorAll('.fc-pick'), function (b) {
    b.addEventListener('click', function () { setCards(Number(b.getAttribute('data-n'))); });
  });

  /* ---------- country picker (combobox with a listbox) ---------- */
  var cInput = $('fc-country'), list = $('fc-country-list');
  var allCodes = [], popular = [], visible = [], active = -1;

  function buildOptions(q) {
    var items = [];
    if (!q) {
      items.push({ group: 'Popular' });
      popular.forEach(function (c) { items.push({ code: c }); });
      items.push({ group: 'All countries' });
      allCodes.forEach(function (c) { if (popular.indexOf(c) === -1) items.push({ code: c }); });
      return items;
    }
    var f = fold(q);
    var starts = [], has = [];
    allCodes.forEach(function (c) {
      var n = fold(nameOf(c));
      if (n.indexOf(f) === 0 || c.toLowerCase() === f) starts.push({ code: c });
      else if (n.indexOf(f) !== -1) has.push({ code: c });
    });
    return starts.concat(has);
  }
  function renderList(q) {
    var items = buildOptions(q);
    list.innerHTML = '';
    visible = [];
    items.forEach(function (it) {
      var li = document.createElement('li');
      if (it.group) {
        li.className = 'fc-group'; li.setAttribute('role', 'presentation'); li.textContent = it.group;
      } else {
        li.id = 'fc-opt-' + it.code; li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', String(it.code === country));
        li.setAttribute('data-code', it.code);
        var fl = document.createElement('span'); fl.className = 'fc-oflag'; fl.setAttribute('aria-hidden', 'true'); fl.textContent = flag(it.code);
        li.appendChild(fl); li.appendChild(document.createTextNode(nameOf(it.code)));
        visible.push(it.code);
      }
      list.appendChild(li);
    });
    if (!visible.length) {
      var none = document.createElement('li'); none.className = 'fc-none'; none.setAttribute('role', 'presentation');
      none.textContent = 'No match. We may not ship there yet. Email card@getflash.io.';
      list.appendChild(none);
    }
    setActive(q ? 0 : Math.max(0, visible.indexOf(country)));
  }
  function setActive(i) {
    var old = list.querySelector('.fc-active');
    if (old) old.classList.remove('fc-active');
    active = visible.length ? Math.max(0, Math.min(i, visible.length - 1)) : -1;
    if (active < 0) { cInput.removeAttribute('aria-activedescendant'); return; }
    var el = $('fc-opt-' + visible[active]);
    el.classList.add('fc-active');
    cInput.setAttribute('aria-activedescendant', el.id);
    var top = el.offsetTop, bottom = top + el.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top - 6;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 6;
  }
  function openList(q) {
    renderList(q || '');
    list.hidden = false;
    cInput.setAttribute('aria-expanded', 'true');
  }
  function closeList() {
    list.hidden = true;
    cInput.setAttribute('aria-expanded', 'false');
    cInput.removeAttribute('aria-activedescendant');
  }
  function chooseCountry(code) {
    var changed = code !== country;
    country = code;
    $('fc-country-code').value = code;
    cInput.value = code ? nameOf(code) : '';
    $('fc-flag').textContent = flag(code);
    closeList();
    setErr('fc-country', '');
    applyRules();
    if (changed) { rateId = ''; scheduleQuote(0); }
  }
  cInput.addEventListener('focus', function () { cInput.select(); openList(''); });
  cInput.addEventListener('click', function () { if (list.hidden) openList(''); });
  cInput.addEventListener('input', function () { $('fc-flag').textContent = ''; openList(cInput.value.trim()); });
  cInput.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) openList(''); else setActive(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) openList(''); else setActive(active - 1); }
    else if (e.key === 'Home' && !list.hidden) { e.preventDefault(); setActive(0); }
    else if (e.key === 'End' && !list.hidden) { e.preventDefault(); setActive(visible.length - 1); }
    else if (e.key === 'Enter') { if (!list.hidden && active >= 0) { e.preventDefault(); chooseCountry(visible[active]); } }
    else if (e.key === 'Escape') { if (!list.hidden) { e.preventDefault(); closeList(); cInput.value = country ? nameOf(country) : ''; $('fc-flag').textContent = flag(country); } }
    else if (e.key === 'Tab') { if (!list.hidden && active >= 0 && cInput.value.trim() && cInput.value !== nameOf(country)) chooseCountry(visible[active]); }
  });
  list.addEventListener('mousedown', function (e) { e.preventDefault(); });
  list.addEventListener('click', function (e) {
    var li = e.target.closest('[role="option"]');
    if (li) { chooseCountry(li.getAttribute('data-code')); cInput.focus(); closeList(); }
  });
  cInput.addEventListener('blur', function () {
    setTimeout(function () {
      if (document.activeElement === cInput) return;
      var typed = fold(cInput.value.trim());
      var exact = typed && allCodes.filter(function (c) { return fold(nameOf(c)) === typed; })[0];
      if (exact && exact !== country) chooseCountry(exact);
      else { cInput.value = country ? nameOf(country) : ''; $('fc-flag').textContent = flag(country); closeList(); }
    }, 0);
  });

  /* ---------- address fields that fit the country ---------- */
  function applyRules() {
    var r = rules[country] || { postcode: 'optional', postcodeLabel: 'Postal code', regionLabel: 'Region', regionRequired: false };
    $('fc-zip-wrap').hidden = r.postcode === 'hidden';
    if (r.postcode === 'hidden') { $('fc-zip').value = ''; setErr('fc-zip', ''); }
    $('fc-zip-label').textContent = r.postcodeLabel;
    $('fc-zip-opt').hidden = r.postcode === 'required';
    $('fc-zip').setAttribute('inputmode', country === 'US' ? 'numeric' : 'text');
    $('fc-state-label').textContent = r.regionLabel;
    $('fc-state-opt').hidden = r.regionRequired;
    $('fc-duty').hidden = !country || country === 'US';
  }
  function checkAddress(all) {
    var r = rules[country] || {};
    var errs = {};
    if (!country) errs['fc-country'] = 'Choose a country from the list.';
    if (!val('fc-name')) errs['fc-name'] = 'Enter the name of the person who receives the parcel.';
    if (!val('fc-street1')) errs['fc-street1'] = 'Enter the street address.';
    if (!val('fc-city')) errs['fc-city'] = 'Enter the town or city.';
    if (r.regionRequired && !val('fc-state')) errs['fc-state'] = 'Enter the ' + String(r.regionLabel).toLowerCase() + '.';
    if (r.postcode === 'required' && !val('fc-zip')) errs['fc-zip'] = 'Enter the ' + String(r.postcodeLabel).toLowerCase() + '.';
    else if (r.postcodePattern && val('fc-zip') && !new RegExp(r.postcodePattern).test(val('fc-zip'))) errs['fc-zip'] = 'Check the ' + String(r.postcodeLabel).toLowerCase() + '.';
    return all ? errs : errs;
  }
  ['fc-name', 'fc-street1', 'fc-street2', 'fc-city', 'fc-state', 'fc-zip'].forEach(function (id) {
    $(id).addEventListener('input', function () {
      if ($(id).getAttribute('aria-invalid') === 'true') setErr(id, checkAddress()[id] || '');
      scheduleQuote(700);
    });
  });
  ['fc-org', 'fc-email'].forEach(function (id) {
    $(id).addEventListener('input', function () { if ($(id).getAttribute('aria-invalid') === 'true') setErr(id, checkYou()[id] || ''); });
  });
  function checkYou() {
    var errs = {};
    if (!val('fc-org')) errs['fc-org'] = 'Enter your community or organisation name.';
    if (!EMAIL_RE.test(val('fc-email'))) errs['fc-email'] = 'Enter an email like name@example.com.';
    return errs;
  }

  /* ---------- live quote ---------- */
  function quoteBody() {
    return {
      cards: cardsValue(),
      address: { country: country, name: val('fc-name'), street1: val('fc-street1'), street2: val('fc-street2'), city: val('fc-city'), state: val('fc-state'), zip: $('fc-zip-wrap').hidden ? '' : val('fc-zip') }
    };
  }
  function scheduleQuote(delay) {
    clearTimeout(quoteTimer);
    if (!cfg || !country || checkCards()) { renderSummary(); return; }
    $('fc-sum').classList.add('fc-updating');
    quoteTimer = setTimeout(runQuote, delay);
  }
  function runQuote() {
    var body = quoteBody();
    var key = JSON.stringify(body);
    var seq = ++quoteSeq;
    quoting = api('POST', '/quote', body).then(function (q) {
      if (seq !== quoteSeq) return quoting;
      quoting = null;
      $('fc-sum').classList.remove('fc-updating');
      if (q._status !== 200) {
        quote = null; quoteKey = '';
        if (q.fields && q.fields.cards) setErr('fc-cards', q.fields.cards);
        renderRates(q.error || 'We could not get a price. Try again in a minute.');
        renderSummary();
        return null;
      }
      quote = q; quoteKey = key;
      var ids = q.rates.map(function (r) { return r.id; });
      if (ids.indexOf(rateId) === -1) {
        var chk = document.querySelector('input[name="fc-rate"]:checked');
        var prevService = chk ? chk.getAttribute('data-service') : '';
        var same = q.rates.filter(function (r) { return r.service === prevService; })[0];
        rateId = same ? same.id : (ids[0] || '');
      }
      renderRates();
      renderSummary();
      return q;
    }, function () {
      if (seq !== quoteSeq) return;
      quoting = null;
      $('fc-sum').classList.remove('fc-updating');
      quote = null; quoteKey = '';
      renderRates('We could not reach the checkout. Check your connection and try again.');
      renderSummary();
      return null;
    });
    return quoting;
  }
  function freshQuote() {
    var key = JSON.stringify(quoteBody());
    if (quote && quote.complete && quoteKey === key && !quoting) return Promise.resolve(quote);
    clearTimeout(quoteTimer);
    return runQuote();
  }
  function selectedRate() {
    if (!quote) return null;
    return quote.rates.filter(function (r) { return r.id === rateId; })[0] || null;
  }
  function renderRates(error) {
    var wait = $('fc-rates-wait'), box = $('fc-rates'), notice = $('fc-notice');
    box.querySelectorAll('label').forEach(function (l) { l.remove(); });
    notice.hidden = true;
    if (error) { wait.textContent = error; wait.hidden = false; box.hidden = true; return; }
    if (!country) { wait.textContent = 'Choose a country to see delivery options.'; wait.hidden = false; box.hidden = true; return; }
    if (!quote) { wait.hidden = false; box.hidden = true; return; }
    if (!quote.complete) {
      var est = quote.rates[0];
      wait.textContent = est ? 'Add your address to see delivery options. Standard shipping to ' + nameOf(country) + ' is ' + money(est.shippingCents) + '.' : 'Add your address to see delivery options.';
      wait.hidden = false; box.hidden = true; return;
    }
    if (!quote.rates.length) { wait.textContent = quote.notice || 'We cannot price shipping there right now.'; wait.hidden = false; box.hidden = true; return; }
    wait.hidden = true; box.hidden = false;
    quote.rates.forEach(function (r, i) {
      var label = document.createElement('label'); label.className = 'fc-rate';
      var input = document.createElement('input'); input.type = 'radio'; input.name = 'fc-rate'; input.value = r.id; input.checked = r.id === rateId;
      input.setAttribute('data-service', r.service);
      input.addEventListener('change', function () { rateId = r.id; setErr('fc-rate', ''); renderSummary(); });
      var name = document.createElement('span'); name.className = 'fc-r-name'; name.textContent = r.service;
      var days = document.createElement('span'); days.className = 'fc-r-days'; days.textContent = (r.days ? r.days : 'No estimate') + (quote.rates.length > 1 ? (i === 0 ? ' · Cheapest' : ' · Fastest') : '');
      var price = document.createElement('span'); price.className = 'fc-r-price'; price.textContent = money(r.shippingCents);
      label.appendChild(input); label.appendChild(name); label.appendChild(price); label.appendChild(days);
      box.appendChild(label);
    });
    if (quote.notice) { notice.textContent = quote.notice; notice.hidden = false; }
  }
  function renderSummary() {
    var n = cardsValue();
    var ok = !checkCards() && cfg;
    $('fc-v-cards').textContent = ok ? money(n * cfg.cardPriceCents) : '–';
    var r = selectedRate();
    var estimate = quote && !quote.complete ? quote.rates[0] : null;
    var shipLabel = 'Choose a country';
    var shipCents = null, total = null, totalSats = null, approx = false;
    if (r && quote.complete) {
      shipLabel = r.service + (r.days ? ' · ' + r.days : '');
      shipCents = r.shippingCents; total = r.totalCents; totalSats = r.totalSats;
    } else if (estimate) {
      shipLabel = 'Standard, before your address'; shipCents = estimate.shippingCents; total = estimate.totalCents; totalSats = estimate.totalSats; approx = true;
    } else if (country) {
      shipLabel = 'Add your address';
    }
    if (!ok) { total = null; totalSats = null; }
    $('fc-l-ship').textContent = shipLabel;
    $('fc-v-ship').textContent = shipCents == null ? '–' : money(shipCents);
    $('fc-v-total').textContent = total == null ? '–' : (approx ? 'about ' : '') + money(total);
    $('fc-v-sats').textContent = totalSats ? '≈ ' + sats(totalSats) : '';
    $('fc-bar-total').textContent = total == null ? '–' : money(total);
  }

  /* ---------- pay ---------- */
  var payBtn = $('fc-pay');
  function busy(on) {
    document.querySelectorAll('.fc-pay').forEach(function (b) { b.setAttribute('aria-busy', String(on)); b.querySelector('span').textContent = on ? 'Making your invoice' : 'Pay with Lightning'; });
  }
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (payBtn.getAttribute('aria-busy') === 'true') return;
    alertMsg('');
    var errs = {};
    var ce = checkCards(); if (ce) errs['fc-cards'] = ce;
    var ae = checkAddress(); Object.keys(ae).forEach(function (k) { errs[k] = ae[k]; });
    var ye = checkYou(); Object.keys(ye).forEach(function (k) { errs[k] = ye[k]; });
    ['fc-cards', 'fc-country', 'fc-name', 'fc-street1', 'fc-city', 'fc-state', 'fc-zip', 'fc-org', 'fc-email'].forEach(function (id) { setErr(id, errs[id] || ''); });
    var keys = Object.keys(errs);
    if (keys.length) {
      alertMsg(keys.length === 1 ? 'One field needs a fix.' : keys.length + ' fields need a fix.');
      $(keys[0]).focus();
      return;
    }
    busy(true);
    freshQuote().then(function (q) {
      if (!q || !q.complete || !q.rates.length) {
        busy(false);
        alertMsg(q && q.notice ? q.notice : 'We could not price shipping. Try again in a minute, or email card@getflash.io.');
        $('fc-alert').focus();
        return;
      }
      if (!selectedRate()) { busy(false); setErr('fc-rate', 'Choose a delivery option.'); return; }
      var body = quoteBody();
      body.organisation = val('fc-org'); body.email = val('fc-email'); body.website = val('fc-website');
      body.quoteId = q.quoteId; body.rateId = rateId;
      return api('POST', '/orders', body).then(function (o) {
        busy(false);
        if (o._status === 201) { showInvoice(o); return; }
        if (o._status === 409) {
          alertMsg('Your shipping price changed. Check the new total, then press Pay again.');
          quote = null; runQuote(); $('fc-alert').focus(); return;
        }
        var map = { organisation: 'fc-org', email: 'fc-email', cards: 'fc-cards', country: 'fc-country', name: 'fc-name', street1: 'fc-street1', city: 'fc-city', state: 'fc-state', zip: 'fc-zip', rate: 'fc-rate' };
        var first = null;
        Object.keys(o.fields || {}).forEach(function (k) { if (map[k]) { setErr(map[k], o.fields[k]); first = first || map[k]; } });
        alertMsg(o.error || 'Something went wrong. Try again, or email card@getflash.io.');
        ($(first) || $('fc-alert')).focus();
      });
    }).catch(function () {
      busy(false);
      alertMsg('We could not reach the checkout. Check your connection and try again.');
      $('fc-alert').focus();
    });
  });

  function show(which) {
    $('fc-checkout').hidden = which !== 'form';
    ['invoice', 'paid', 'expired'].forEach(function (k) { $('fc-' + k).hidden = k !== which; });
    updateBar();
    if (which !== 'form') { var el = $('fc-' + which); window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 96, behavior: 'instant' }); el.focus({ preventScroll: true }); }
  }
  function showInvoice(o) {
    order = o;
    var pr = o.payment.paymentRequest;
    $('fc-inv-usd').textContent = money(o.totals.totalCents);
    $('fc-inv-sats').textContent = o.payment.satoshis ? sats(o.payment.satoshis) : '';
    $('fc-open-wallet').href = 'lightning:' + pr;
    try {
      var qr = window.qrcode(0, 'M'); qr.addData(pr.toUpperCase(), 'Alphanumeric'); qr.make();
      $('fc-qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    } catch (e) { $('fc-qr').textContent = 'Copy the invoice below.'; }
    $('fc-inv-status').textContent = 'Waiting for payment';
    show('invoice');
    clearInterval(pollTimer); clearInterval(tickTimer);
    pollTimer = setInterval(poll, 2500);
    tickTimer = setInterval(tick, 1000); tick();
  }
  function tick() {
    if (!order) return;
    var left = Math.max(0, Math.round((Date.parse(order.payment.expiresAt) - Date.now()) / 1000));
    $('fc-inv-expiry').textContent = left ? 'Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : 'Checking the invoice one last time.';
  }
  function stopPolling() { clearInterval(pollTimer); clearInterval(tickTimer); pollTimer = tickTimer = null; }
  function poll() {
    if (!order) return;
    api('GET', '/orders/' + encodeURIComponent(order.id)).then(function (o) {
      if (o._status !== 200 || !order || o.id !== order.id) return;
      if (o.payment.status === 'paid') { stopPolling(); showPaid(o); }
      else if (o.payment.status === 'expired') { stopPolling(); show('expired'); }
    }, function () {});
  }
  function showPaid(o) {
    var link = '/cards/order/?id=' + encodeURIComponent(o.id);
    $('fc-follow').href = link;
    var meta = $('fc-paid-meta'); meta.innerHTML = '';
    [['Order', o.id.toUpperCase()], ['Cards', String(o.cards)], ['Paid', money(o.totals.totalCents)], ['Ship to', o.destination.city + ', ' + o.destination.countryName]].forEach(function (p) {
      var d = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = p[0]; dd.textContent = p[1]; d.appendChild(dt); d.appendChild(dd); meta.appendChild(d);
    });
    show('paid');
  }
  $('fc-copy').addEventListener('click', function () {
    if (!order) return;
    var b = $('fc-copy');
    var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy invoice'; }, 1800); };
    if (navigator.clipboard) navigator.clipboard.writeText(order.payment.paymentRequest).then(done, function () {});
  });
  $('fc-back').addEventListener('click', function () { stopPolling(); order = null; show('form'); });
  $('fc-again').addEventListener('click', function () { order = null; quote = null; show('form'); runQuote(); window.scrollTo({ top: $('fc-sum').getBoundingClientRect().top + window.scrollY - 96, behavior: 'instant' }); });

  /* ---------- phone bar ---------- */
  var sumVisible = true;
  function updateBar() {
    var bar = $('fc-bar');
    var on = !$('fc-checkout').hidden && !sumVisible;
    bar.classList.toggle('fc-show', on);
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (es) { sumVisible = es[0].isIntersecting; updateBar(); }).observe($('fc-sum'));
  }

  /* ---------- start ---------- */
  syncCounter();
  api('GET', '/config').then(function (c) {
    if (c._status !== 200) throw new Error('config');
    cfg = c;
    c.countries.forEach(function (r) { rules[r.code] = r; });
    allCodes = c.countries.map(function (r) { return r.code; }).sort(function (a, b) { return nameOf(a).localeCompare(nameOf(b)); });
    popular = c.popular.filter(function (p) { return rules[p]; });
    cardsInput.max = String(c.maxCards); cardsInput.min = String(c.minCards);
    $('fc-each').innerHTML = '';
    $('fc-each').appendChild(document.createTextNode(money(c.cardPriceCents) + ' per card. Up to ' + c.maxCards + ' cards per order.'));
    if (c.priceIsPlaceholder) { var t = document.createElement('span'); t.className = 'fc-tag'; t.textContent = 'Placeholder price'; $('fc-each').appendChild(t); }
    $('fc-testbar').hidden = c.mode !== 'test';
    syncCounter();
    renderSummary();
  }).catch(function () {
    alertMsg('Checkout is offline right now. Email card@getflash.io to order.');
    payBtn.disabled = true;
  });
})();
