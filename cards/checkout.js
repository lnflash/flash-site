/* eCash Card checkout: country picker, card counter, live quote, Lightning invoice. Talks to /api/cards/. */
(function () {
  'use strict';
  var API = '/api/cards';
  var $ = function (id) { return document.getElementById(id); };
  var form = $('fc-form');
  if (!form) return;

  var cfg = null;
  var allowed = {};       // country codes on offer
  var names = null;       // Intl.DisplayNames
  var country = '';       // chosen ISO code
  var quote = null;       // last quote answer
  var quoteKey = '';      // what that quote was for
  var quoteSeq = 0;
  var quoteTimer = null;
  var quoting = null;     // promise of the quote in flight
  var rateId = '';
  var lastSeenTotal = null; // the total on screen when a Pay press stopped for an address suggestion
  var order = null;
  var pollTimer = null;
  var tickTimer = null;
  var view = 'form';
  var embedPayTimer = null, embedLeft = false;
  var renewing = false, renewedAt = 0, payQueued = 0, zeroPolled = false; // payQueued: when Pay was pressed, 0 when not waiting
  var doneAdded = false;
  var design = '';        // the chosen card design id, when /config lists designs
  var autoPay = false;    // in the app: hand the new order's invoice to the app as soon as it exists
  var pendingPay = false; // the address check is answering a Pay press, not the address sheet
  var leaveSeq = 0;       // goes up whenever the buyer backs out or the page leaves the front (embed hand-off)
  var prevOrder = null;      // the order left open by Back from its invoice: {id, key}; Pay returns to it if nothing changed
  var placedKey = '';        // what the last order was placed for (orderKey)
  var closeAfterPay = false; // in the app: Back came while Pay was in flight; close once the order is known
  var guessCountry = '';  // from the app (phone region); on the public site, the browser's language
  var countryGuessed = false; // the country on screen is a guess the buyer has not changed
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;

  /* ---------- helpers ---------- */
  var appSavesOrders = false; // the app keeps each order on the phone (My card orders)
  function cardsWord(n) { return n === 1 ? 'eCash Card' : 'eCash Cards'; }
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
  function fold(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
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
  /* ---------- card designs: served by /config, so a new design needs no app release ---------- */
  var DESIGN_ID = /^[a-z0-9-]{1,40}$/;
  var ASSET = /^\/assets\/[A-Za-z0-9_./-]{1,200}\.(?:jpe?g|png|webp)$/;
  function okDesign(d) {
    return d && typeof d === 'object' && typeof d.id === 'string' && DESIGN_ID.test(d.id) && typeof d.name === 'string' && d.name.length <= 60 &&
      typeof d.image === 'string' && ASSET.test(d.image) && d.image.indexOf('..') === -1 &&
      (d.imageWebp == null || (typeof d.imageWebp === 'string' && ASSET.test(d.imageWebp) && d.imageWebp.indexOf('..') === -1)) &&
      typeof d.priceCents === 'number' && d.priceCents > 0 && d.available !== false;
  }
  function designs() { return cfg && Array.isArray(cfg.designs) ? cfg.designs.filter(okDesign) : []; }
  function curDesign() { var ds = designs(); return ds.filter(function (d) { return d.id === design; })[0] || null; }
  // The quote's price wins over /config's (read once at load) when the quote is for the design on screen.
  function quoteFits() { return Boolean(quote && typeof quote.cardPriceCents === 'number' && (!quote.design || !curDesign() || quote.design.id === design)); }
  function unitCents() { if (quoteFits()) return quote.cardPriceCents; var d = curDesign(); return d ? d.priceCents : cfg ? cfg.cardPriceCents : 0; }
  function chooseDesign(id) {
    var ds = designs();
    var d = ds.filter(function (x) { return x.id === id; })[0] || ds.filter(function (x) { return x.id === cfg.defaultDesign; })[0] || ds[0];
    if (!d) return;
    var changed = d.id !== design;
    design = d.id;
    syncEach();
    if (window.fcSheet) window.fcSheet.showDesign(d);
    if (changed) scheduleQuote(0);
  }
  // Read the catalog again (a design went off sale, or prices changed) and keep the design on screen if it is
  // still on sale, else the default. A quote runs again if the design changed.
  var designsReading = null, lastDesignErr = '';
  function refreshDesigns() {
    if (designsReading) return designsReading;
    designsReading = api('GET', '/config').then(function (c) {
      designsReading = null;
      if (c._status !== 200 || !cfg) return;
      cfg.designs = c.designs; cfg.defaultDesign = c.defaultDesign; cfg.cardPriceCents = c.cardPriceCents;
      var before = design;
      chooseDesign(design);
      if (design === before) { quote = null; quoteKey = ''; scheduleQuote(0); }
      renderSummary();
    }, function () { designsReading = null; });
    return designsReading;
  }
  function syncEach() {
    if (!cfg) return;
    var el = $('fc-each');
    el.textContent = money(unitCents()) + ' each';
    if (cfg.priceIsPlaceholder && cfg.mode === 'test') { var t = document.createElement('span'); t.className = 'fc-tag'; t.textContent = 'Placeholder price'; el.appendChild(t); }
  }

  function syncCounter() {
    var n = cardsValue();
    var max = cfg ? cfg.maxCards : 200, min = cfg ? cfg.minCards : 1;
    $('fc-minus').disabled = !(n > min);
    $('fc-plus').disabled = !(n < max) && !isNaN(n);
    Array.prototype.forEach.call(document.querySelectorAll('.fc-pick'), function (b) {
      b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-n')) === n));
    });
    $('fc-l-cards').textContent = (isNaN(n) ? 0 : n) + ' ' + cardsWord(n);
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

  /* ---------- searchable pick lists: the country, and the region where the country has a list ---------- */
  var allCodes = [], popular = [];
  var addressData = null;   // countries -> rules, from /cards/address-data.json (Google's address metadata)

  // input: the text box; list: its listbox; o: { items(q), id(value), label(value), selected(), choose(value), on() }
  function Combo(input, list, o) {
    var visible = [], active = -1;
    function render(q) {
      var items = o.items(q);
      list.innerHTML = '';
      visible = [];
      items.forEach(function (it) {
        var li = document.createElement('li');
        if (it.group) {
          li.className = 'fc-group'; li.setAttribute('role', 'presentation'); li.textContent = it.group;
        } else {
          li.id = o.id(it.value); li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', String(it.value === o.selected()));
          li.setAttribute('data-value', it.value);
          if (it.flag) { var fl = document.createElement('span'); fl.className = 'fc-oflag'; fl.setAttribute('aria-hidden', 'true'); fl.textContent = it.flag; li.appendChild(fl); }
          li.appendChild(document.createTextNode(it.label));
          visible.push(it.value);
        }
        list.appendChild(li);
      });
      if (!visible.length) {
        var none = document.createElement('li'); none.className = 'fc-none'; none.setAttribute('role', 'presentation');
        none.textContent = o.none;
        list.appendChild(none);
      }
      setActive(q ? 0 : Math.max(0, visible.indexOf(o.selected())));
    }
    function setActive(i) {
      var old = list.querySelector('.fc-active');
      if (old) old.classList.remove('fc-active');
      active = visible.length ? Math.max(0, Math.min(i, visible.length - 1)) : -1;
      if (active < 0) { input.removeAttribute('aria-activedescendant'); return; }
      var el = $(o.id(visible[active]));
      el.classList.add('fc-active');
      input.setAttribute('aria-activedescendant', el.id);
      var top = el.offsetTop, bottom = top + el.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = top - 6;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 6;
    }
    function open(q) { render(q || ''); list.hidden = false; input.setAttribute('aria-expanded', 'true'); }
    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
    function reset() { input.value = o.selected() ? o.label(o.selected()) : ''; if (o.reset) o.reset(); }
    function pick(v) { close(); o.choose(v); }
    input.addEventListener('focus', function () { if (!o.on()) return; input.select(); open(''); });
    input.addEventListener('click', function () { if (o.on() && list.hidden) open(''); });
    input.addEventListener('input', function () { if (!o.on()) return; if (o.typing) o.typing(); open(input.value.trim()); });
    input.addEventListener('keydown', function (e) {
      if (!o.on()) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) open(''); else setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) open(''); else setActive(active - 1); }
      else if (e.key === 'Home' && !list.hidden) { e.preventDefault(); setActive(0); }
      else if (e.key === 'End' && !list.hidden) { e.preventDefault(); setActive(visible.length - 1); }
      else if (e.key === 'Enter') { if (!list.hidden && active >= 0) { e.preventDefault(); pick(visible[active]); } }
      else if (e.key === 'Escape') { if (!list.hidden) { e.preventDefault(); close(); reset(); } }
      else if (e.key === 'Tab') { if (!list.hidden && active >= 0 && input.value.trim() && input.value !== o.label(o.selected())) pick(visible[active]); }
    });
    list.addEventListener('mousedown', function (e) { e.preventDefault(); });
    list.addEventListener('click', function (e) {
      var li = e.target.closest('[role="option"]');
      if (li) { pick(li.getAttribute('data-value')); input.focus(); close(); }
    });
    input.addEventListener('blur', function () {
      if (!o.on()) return;
      setTimeout(function () {
        if (document.activeElement === input) return;
        var typed = fold(input.value);
        var exact = typed && o.items(input.value.trim()).filter(function (it) { return !it.group && (fold(it.label) === typed || fold(it.value) === typed); })[0];
        if (exact && exact.value !== o.selected()) pick(exact.value);
        else if (!typed && !o.keepEmpty) { close(); reset(); }
        else if (!typed) { close(); o.choose(''); }
        else { close(); reset(); }
      }, 0);
    });
    return { close: close, open: open };
  }

  function search(list, q) {
    if (!q) return list;
    var f = fold(q), starts = [], has = [];
    list.forEach(function (it) {
      var n = fold(it.label);
      if (n.indexOf(f) === 0 || fold(it.value) === f) starts.push(it);
      else if (n.indexOf(f) !== -1) has.push(it);
    });
    return starts.concat(has);
  }

  var cInput = $('fc-country');
  var countryCombo = Combo(cInput, $('fc-country-list'), {
    none: 'No match. We may not ship there yet. Email card@getflash.io.',
    on: function () { return true; },
    id: function (v) { return 'fc-opt-' + v; },
    label: function (v) { return v ? nameOf(v) : ''; },
    selected: function () { return country; },
    typing: function () { $('fc-flag').textContent = ''; },
    reset: function () { $('fc-flag').textContent = flag(country); },
    items: function (q) {
      var mk = function (c) { return { value: c, label: nameOf(c), flag: flag(c) }; };
      if (!q) {
        return [{ group: 'Popular' }].concat(popular.map(mk), [{ group: 'All countries' }],
          allCodes.filter(function (c) { return popular.indexOf(c) === -1; }).map(mk));
      }
      return search(allCodes.map(mk), q);
    },
    choose: function (code) { countryGuessed = false; chooseCountry(code); }
  });
  function chooseCountry(code) {
    var changed = code !== country;
    country = code;
    $('fc-country-code').value = code;
    cInput.value = code ? nameOf(code) : '';
    $('fc-flag').textContent = flag(code);
    setErr('fc-country', '');
    applyRules(changed);
    if (changed) { rateId = ''; pickedService = ''; addressOk = ''; scheduleQuote(0); }
  }

  var sInput = $('fc-state');
  var region = '';          // the list value for the chosen region, when the country has a list
  var regionCombo = Combo(sInput, $('fc-state-list'), {
    none: 'No match. Check the spelling.',
    keepEmpty: true,
    on: function () { return Boolean(rulesFor(country).regions); },
    id: function (v) { return 'fc-sopt-' + (rulesFor(country).regions || []).map(function (r) { return r.value; }).indexOf(v); },
    label: function (v) { var r = (rulesFor(country).regions || []).filter(function (x) { return x.value === v; })[0]; return r ? r.label : ''; },
    selected: function () { return region; },
    items: function (q) { return search(rulesFor(country).regions || [], q); },
    choose: function (v) {
      region = v;
      sInput.value = v ? this.label(v) : '';
      setErr('fc-state', '');
      addressOk = '';
      scheduleQuote(300);
    }
  });

  /* ---------- address fields that fit the country ---------- */
  // Mirrors services/cards-order/src/countries.js addressRules(), from the same data file.
  function rulesFor(code) {
    var d = (addressData && addressData[code]) || { f: ['city'], r: ['city'], l: { city: 'Town or city' } };
    var st = function (f) { return d.f.indexOf(f) === -1 ? 'hidden' : d.r.indexOf(f) !== -1 ? 'required' : 'optional'; };
    return {
      order: d.f,
      city: st('city'), cityLabel: d.l.city || 'Town or city',
      region: st('state'), regionLabel: d.l.state || 'Region',
      regions: d.s ? d.s.map(function (x) { return { value: x[0], label: x[1] || x[0] }; }) : null,
      postcode: st('zip'), postcodeLabel: d.l.zip || 'Postal code',
      postcodePattern: d.z ? '^(?:' + d.z + ')$' : null, postcodeExample: d.ze || ''
    };
  }
  function applyRules(changed) {
    var r = rulesFor(country);
    var wraps = { city: $('fc-city-wrap'), state: $('fc-state-wrap'), zip: $('fc-zip-wrap') };
    Object.keys(wraps).forEach(function (k) {
      var shown = r.order.indexOf(k) !== -1;
      wraps[k].hidden = !shown;
      wraps[k].style.order = shown ? String(r.order.indexOf(k)) : '9';
    });
    if (r.postcode === 'hidden') { $('fc-zip').value = ''; setErr('fc-zip', ''); }
    if (r.city === 'hidden') { $('fc-city').value = ''; setErr('fc-city', ''); }
    if (r.region === 'hidden') { sInput.value = ''; region = ''; setErr('fc-state', ''); }
    $('fc-city-label').textContent = r.cityLabel;
    $('fc-city-opt').hidden = r.city !== 'optional';
    $('fc-zip-label').textContent = r.postcodeLabel;
    $('fc-zip-opt').hidden = r.postcode !== 'optional';
    $('fc-zip').placeholder = r.postcodeExample ? 'e.g. ' + r.postcodeExample : '';
    $('fc-zip').setAttribute('inputmode', /^\^\(\?:\\d/.test(r.postcodePattern || '') ? 'numeric' : 'text');
    $('fc-state-label').textContent = r.regionLabel;
    $('fc-state-opt').hidden = r.region !== 'optional';
    // With a list the region box becomes a searchable pick list; without one it is plain text.
    var list = Boolean(r.regions);
    $('fc-state-combo').classList.toggle('fc-is-combo', list);
    if (list) {
      sInput.setAttribute('role', 'combobox'); sInput.setAttribute('aria-autocomplete', 'list'); sInput.setAttribute('aria-expanded', 'false');
      sInput.setAttribute('aria-controls', 'fc-state-list'); sInput.setAttribute('autocomplete', 'off');
      sInput.placeholder = 'Search or pick';
    } else {
      ['role', 'aria-autocomplete', 'aria-expanded', 'aria-controls', 'aria-activedescendant'].forEach(function (a) { sInput.removeAttribute(a); });
      sInput.setAttribute('autocomplete', 'shipping address-level1');
      sInput.placeholder = '';
      regionCombo.close();
    }
    if (changed) {
      region = '';
      if (list && sInput.value) {
        var hit = r.regions.filter(function (x) { return fold(x.label) === fold(sInput.value) || fold(x.value) === fold(sInput.value); })[0];
        if (hit) { region = hit.value; sInput.value = hit.label; } else sInput.value = '';
      }
    }
    $('fc-duty').hidden = !country || country === 'US';
  }
  function stateValue() {
    var r = rulesFor(country);
    if (r.region === 'hidden') return '';
    return r.regions ? region : val('fc-state');
  }
  function checkAddress() {
    var r = rulesFor(country);
    var errs = {};
    if (!country) errs['fc-country'] = 'Choose a country from the list.';
    if (!val('fc-name')) errs['fc-name'] = 'Enter the name of the person who receives the parcel.';
    if (!val('fc-street1')) errs['fc-street1'] = 'Enter the street address.';
    if (r.city === 'required' && !val('fc-city')) errs['fc-city'] = 'Enter the ' + r.cityLabel.toLowerCase() + '.';
    if (r.regions && val('fc-state') && !region) errs['fc-state'] = 'Choose a ' + r.regionLabel.toLowerCase() + ' from the list.';
    else if (r.region === 'required' && !stateValue()) errs['fc-state'] = (r.regions ? 'Choose the ' : 'Enter the ') + r.regionLabel.toLowerCase() + '.';
    if (r.postcode === 'required' && !val('fc-zip')) errs['fc-zip'] = 'Enter the ' + r.postcodeLabel.toLowerCase() + '.';
    else if (r.postcodePattern && val('fc-zip') && !new RegExp(r.postcodePattern, 'i').test(val('fc-zip'))) errs['fc-zip'] = 'Check the ' + r.postcodeLabel.toLowerCase() + (r.postcodeExample ? ', like ' + r.postcodeExample : '') + '.';
    return errs;
  }
  ['fc-name', 'fc-street1', 'fc-street2', 'fc-city', 'fc-state', 'fc-zip'].forEach(function (id) {
    $(id).addEventListener('input', function () {
      addressOk = '';
      hideSuggest(); // the check spoke about the address as it was
      if (id === 'fc-state' && rulesFor(country).regions) return; // the pick list handles it
      if ($(id).getAttribute('aria-invalid') === 'true') setErr(id, checkAddress()[id] || '');
      scheduleQuote(700);
    });
  });
  ['fc-org', 'fc-email'].forEach(function (id) {
    $(id).addEventListener('input', function () { if ($(id).getAttribute('aria-invalid') === 'true') setErr(id, checkYou()[id] || ''); });
  });
  function checkYou() {
    var errs = {};
    if (!EMAIL_RE.test(val('fc-email'))) errs['fc-email'] = 'Enter an email like name@example.com.';
    return errs;
  }

  /* ---------- address suggestions while typing the street ---------- */
  // Our own service asks OpenStreetMap's search (Photon) and answers with the page's fields for the country.
  // Nothing is forced: the buyer can ignore the list and type on. Enter with the list closed is still Next.
  var stInput = $('fc-street1'), sugBox = $('fc-asug'), sugList = $('fc-street1-list');
  var sugItems = [], sugActive = -1, sugTimer = 0, sugSeq = 0;
  function sugClose() {
    sugBox.hidden = true; sugItems = []; sugActive = -1;
    stInput.setAttribute('aria-expanded', 'false'); stInput.removeAttribute('aria-activedescendant');
    document.body.classList.remove('fc-sugopen');
  }
  function sugSetActive(i) {
    var n = sugItems.length;
    if (!n) return;
    sugActive = (i + n) % n;
    [].forEach.call(sugList.children, function (li, k) {
      li.classList.toggle('fc-active', k === sugActive);
      li.setAttribute('aria-selected', String(k === sugActive));
    });
    stInput.setAttribute('aria-activedescendant', 'fc-sug-' + sugActive);
  }
  function sugRender(list) {
    sugList.textContent = '';
    sugItems = list.slice(0, 4);
    if (!sugItems.length || document.activeElement !== stInput) { sugClose(); return; }
    sugItems.forEach(function (s, i) {
      var li = document.createElement('li');
      li.id = 'fc-sug-' + i; li.setAttribute('role', 'option'); li.setAttribute('aria-selected', 'false');
      li.setAttribute('data-i', String(i));
      li.textContent = String(s.label || '');
      sugList.appendChild(li);
    });
    sugActive = -1;
    sugBox.hidden = false; stInput.setAttribute('aria-expanded', 'true');
    document.body.classList.add('fc-sugopen');
  }
  function sugFetch() {
    var q = stInput.value.trim(), seq = ++sugSeq;
    if (!country || q.length < 3 || q.length > 120) { sugClose(); return; }
    api('GET', '/address-suggest?country=' + encodeURIComponent(country) + '&q=' + encodeURIComponent(q)).then(function (j) {
      if (seq === sugSeq) sugRender(j._status === 200 && Array.isArray(j.suggestions) ? j.suggestions : []);
    }, function () { if (seq === sugSeq) sugClose(); });
  }
  function sugPick(i) {
    var s = sugItems[i];
    if (!s) return;
    sugSeq++; clearTimeout(sugTimer); sugClose();
    var r = rulesFor(country);
    if (s.street1) stInput.value = String(s.street1);
    if (r.city !== 'hidden' && s.city) $('fc-city').value = String(s.city);
    if (r.region !== 'hidden' && s.state) {
      if (r.regions) {
        var hit = r.regions.filter(function (x) { return x.value === s.state; })[0];
        if (hit) { region = hit.value; sInput.value = hit.label; }
      } else sInput.value = String(s.state);
    }
    if (r.postcode !== 'hidden' && s.zip) $('fc-zip').value = String(s.zip);
    ['fc-street1', 'fc-city', 'fc-state', 'fc-zip'].forEach(function (id) { if ($(id).getAttribute('aria-invalid') === 'true') setErr(id, ''); });
    addressOk = ''; scheduleQuote(0);
    // On to the town step, so the buyer sees what was filled in and can correct it.
    if (window.fcSheet) window.fcSheet.afterPick(); else $('fc-city').focus();
  }
  stInput.addEventListener('input', function () { clearTimeout(sugTimer); sugTimer = setTimeout(sugFetch, 300); });
  stInput.addEventListener('keydown', function (e) {
    if (sugBox.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); sugSetActive(sugActive + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sugSetActive(sugActive < 0 ? -1 : sugActive - 1); }
    else if (e.key === 'Enter') { if (sugActive >= 0) { e.preventDefault(); sugPick(sugActive); } else sugClose(); }
    else if (e.key === 'Escape') { e.preventDefault(); sugSeq++; sugClose(); }
  });
  sugList.addEventListener('mousedown', function (e) { e.preventDefault(); });
  sugList.addEventListener('click', function (e) {
    var li = e.target.closest('[role="option"]');
    if (li) sugPick(Number(li.getAttribute('data-i')));
  });
  stInput.addEventListener('blur', function () { setTimeout(function () { if (document.activeElement !== stInput) { sugSeq++; sugClose(); } }, 0); });

  /* ---------- address check with Shippo, when the buyer presses Pay ---------- */
  var addressOk = '';       // the address the buyer confirmed or Shippo accepted (JSON), so we ask once
  function addressKey() { return JSON.stringify(quoteBody().address); }
  function fillAddress(a) {
    $('fc-street1').value = a.street1 || '';
    $('fc-street2').value = a.street2 || '';
    $('fc-city').value = a.city || '';
    var r = rulesFor(country);
    if (r.regions) { region = a.state || ''; sInput.value = region ? regionCombo && (r.regions.filter(function (x) { return x.value === region; })[0] || {}).label || region : ''; }
    else sInput.value = a.state || '';
    $('fc-zip').value = a.zip || '';
  }
  function oneLine(a) {
    var r = rulesFor(country);
    var st = r.regions ? ((r.regions.filter(function (x) { return x.value === a.state; })[0] || {}).label || a.state) : a.state;
    return [a.street1, a.street2, a.city, [st, a.zip].filter(Boolean).join(' '), nameOf(a.country)].filter(Boolean).join(', ');
  }
  // Resolves true to go on to payment, false to stop (the buyer has a choice to make).
  // The server checks only an address that has a live quote, so this runs after the quote, with its id.
  function checkWithShippo(quoteId) {
    if (!cfg || !cfg.addressValidation || addressOk === addressKey() || !quoteId) return Promise.resolve(true);
    var box = $('fc-suggest');
    return api('POST', '/address-check', { address: quoteBody().address, quoteId: quoteId }).then(function (r) {
      // A quote the server no longer holds (it expired) is not an answer about the address: go on, but ask again next time.
      if (r._status === 200 && r.status === 'skipped' && r.reason === 'quote') return true;
      if (r._status !== 200 || r.status === 'skipped' || r.status === 'valid') { addressOk = addressKey(); return true; }
      box.hidden = false;
      $('fc-sg-mine').textContent = oneLine(quoteBody().address);
      if (r.status === 'suggest') {
        $('fc-sg-title').textContent = 'Did you mean this address?';
        $('fc-sg-text').textContent = 'The carrier knows this address in a slightly different form.';
        $('fc-sg-theirs-wrap').hidden = false;
        $('fc-sg-theirs').textContent = oneLine(r.suggestion);
        $('fc-sg-use').hidden = false; $('fc-sg-edit').hidden = true;
        $('fc-sg-keep').textContent = 'Keep mine';
        box._suggestion = r.suggestion;
      } else {
        $('fc-sg-title').textContent = 'We could not confirm this address';
        $('fc-sg-text').textContent = (r.reasons && r.reasons[0]) || 'The carrier did not find it.';
        $('fc-sg-theirs-wrap').hidden = true;
        $('fc-sg-use').hidden = true; $('fc-sg-edit').hidden = false;
        $('fc-sg-keep').textContent = 'Use it anyway';
      }
      // Open the address sheet and bring the box, buttons and all, into view.
      reveal(box);
      setTimeout(function () { if (!box.hidden) box.scrollIntoView({ block: 'end' }); }, 60);
      $('fc-sg-live').textContent = $('fc-sg-title').textContent + ' ' + $('fc-sg-text').textContent;
      $('fc-addr-done').hidden = true; // the question has its own "Use this address"; one button, not two
      box.focus({ preventScroll: true });
      return false;
    }, function () { addressOk = addressKey(); return true; });
  }
  function hideSuggest() { $('fc-suggest').hidden = true; $('fc-sg-live').textContent = ''; $('fc-addr-done').hidden = false; }
  // The address check answers on the address step. The flag tells steps.js this submit is Pay, not Next.
  var resubmitting = false;
  function resubmit() {
    resubmitting = true;
    try { if (form.requestSubmit) form.requestSubmit($('fc-pay')); else form.dispatchEvent(new Event('submit', { cancelable: true })); }
    finally { resubmitting = false; }
  }
  // A field on a step that is not on screen is inert: its step comes forward before it takes focus.
  function reveal(el) { if (el && window.fcSheet) window.fcSheet.reveal(el); }
  function focusOn(el) { reveal(el); if (el) el.focus(); }
  $('fc-sg-use').addEventListener('click', function () {
    fillAddress($('fc-suggest')._suggestion);
    hideSuggest();
    addressOk = addressKey();
    quote = null; quoteKey = '';
    afterCheck();
  });
  $('fc-sg-keep').addEventListener('click', function () {
    hideSuggest();
    addressOk = addressKey();
    afterCheck();
  });
  // The buyer answered the address check: go on with Pay if Pay asked, else close the address sheet.
  function afterCheck() {
    if (pendingPay) { pendingPay = false; if (window.fcSheet) window.fcSheet.close(); resubmit(); return; }
    if (window.fcSheet) { scheduleQuote(0); window.fcSheet.close(); }
  }
  // The address sheet's "Use this address": check the fields, price it, ask the carrier once.
  // Resolves true when the sheet can close.
  function confirmAddress() {
    var ae = checkAddress();
    ['fc-country', 'fc-name', 'fc-street1', 'fc-city', 'fc-state', 'fc-zip'].forEach(function (id) { setErr(id, ae[id] || ''); });
    var keys = Object.keys(ae);
    if (keys.length) { var el = $(keys[0]); if (el) el.focus(); return Promise.resolve(false); }
    pendingPay = false;
    return freshQuote().then(function (q) {
      if (!q || !q.complete) return true;
      return checkWithShippo(q.quoteId);
    }, function () { return true; });
  }
  $('fc-sg-edit').addEventListener('click', function () { hideSuggest(); focusOn($('fc-street1')); });

  /* ---------- live quote ---------- */
  function quoteBody() {
    return {
      cards: cardsValue(),
      design: curDesign() ? design : undefined,
      address: { country: country, name: val('fc-name'), street1: val('fc-street1'), street2: val('fc-street2'), city: $('fc-city-wrap').hidden ? '' : val('fc-city'), state: stateValue(), zip: $('fc-zip-wrap').hidden ? '' : val('fc-zip') }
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
        if (q.fields && q.fields.design && q.fields.design !== lastDesignErr) { lastDesignErr = q.fields.design; refreshDesigns(); }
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
        if (!same) pickedService = ''; // the page chose this one, not the buyer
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
  var pickedService = ''; // the delivery service the buyer picked by hand; '' while the page's own choice stands
  function selectedRate() {
    if (!quote) return null;
    return quote.rates.filter(function (x) { return x.id === rateId; })[0] || null;
  }
  // The carrier's own count, "4 days" or "2 to 5 days". It does not say business days, so neither do we.
  function deliveryWords(d) {
    var m = /^(\d+)( to (\d+))? days?$/.exec(d);
    if (!m) return d;
    return m[2] ? m[1] + ' to ' + m[3] + ' days' : m[1] + (m[1] === '1' ? ' day' : ' days');
  }
  // "DHL Express" + "Express Worldwide" reads "DHL Express Worldwide": words said twice in a row are said once.
  function oneName(s) { return String(s || '').replace(/\b(\w+(?: \w+)*) \1\b/g, '$1'); }
  function renderRates(error) {
    var wait = $('fc-rates-wait'), box = $('fc-rates'), notice = $('fc-notice');
    box.querySelectorAll('label').forEach(function (l) { l.remove(); });
    notice.hidden = true;
    if (error) { wait.textContent = error; wait.hidden = false; box.hidden = true; return; }
    if (!country) { wait.textContent = 'After your address'; wait.hidden = false; box.hidden = true; return; }
    if (!quote) { wait.hidden = false; box.hidden = true; return; }
    if (!quote.complete) {
      var est = quote.rates[0];
      wait.textContent = est ? 'From ' + money(est.shippingCents) + ', after your address' : 'After your address';
      wait.hidden = false; box.hidden = true; return;
    }
    if (!quote.rates.length) { wait.textContent = quote.notice || 'We cannot price shipping there right now.'; wait.hidden = false; box.hidden = true; return; }
    wait.hidden = true; box.hidden = false;
    quote.rates.forEach(function (r, i) {
      var label = document.createElement('label'); label.className = 'fc-rate';
      var input = document.createElement('input'); input.type = 'radio'; input.name = 'fc-rate'; input.value = r.id; input.checked = r.id === rateId;
      input.setAttribute('data-service', r.service);
      input.addEventListener('change', function () { rateId = r.id; pickedService = r.service; setErr('fc-rate', ''); renderSummary(); });
      var name = document.createElement('span'); name.className = 'fc-r-name'; name.textContent = oneName(r.service);
      var days = document.createElement('span'); days.className = 'fc-r-days'; days.textContent = r.days ? deliveryWords(r.days) : 'No estimate';
      if (quote.rates.length > 1) { var tag = document.createElement('em'); tag.className = 'fc-r-tag'; tag.textContent = i === 0 ? 'Cheapest' : 'Fastest'; name.appendChild(tag); }
      var price = document.createElement('span'); price.className = 'fc-r-price'; price.textContent = money(r.shippingCents);
      label.appendChild(input); label.appendChild(name); label.appendChild(price); label.appendChild(days);
      box.appendChild(label);
    });
    if (quote.notice) { notice.textContent = quote.notice; notice.hidden = false; }
  }
  function renderSummary() {
    var n = cardsValue();
    var ok = !checkCards() && cfg;
    var cardsCents = !ok ? null : quoteFits() && quote.cards === n && typeof quote.cardsCents === 'number' ? quote.cardsCents : n * unitCents();
    syncEach();
    $('fc-v-cards').textContent = cardsCents == null ? '–' : money(cardsCents);
    var r = selectedRate();
    var estimate = quote && !quote.complete ? quote.rates[0] : null;
    var complete = Boolean(ok && r && quote && quote.complete);
    var shipLabel = 'After your address';
    var shipCents = null;
    if (complete) { shipLabel = oneName(r.service) + (r.days ? ' · ' + deliveryWords(r.days) : ''); shipCents = r.shippingCents; }
    else if (estimate) shipLabel = 'From ' + money(estimate.shippingCents) + ', after your address';
    $('fc-l-ship').textContent = shipLabel;
    $('fc-v-ship').textContent = shipCents == null ? '–' : money(shipCents);
    // The dock shows a total only once it is the real one; before that, the cards alone.
    $('fc-dock-lbl').textContent = complete ? 'Total' : 'Cards';
    $('fc-v-total').textContent = complete ? money(r.totalCents) : cardsCents == null ? '–' : money(cardsCents);
    $('fc-v-sats').textContent = complete && r.totalSats ? '≈ ' + sats(r.totalSats) : '';
    $('fc-lines').hidden = !complete; // the breakdown shows once it is the real price
    syncPay();
    if (window.fcSheet) window.fcSheet.sync();
  }
  function addressReady() { return Boolean(country) && !Object.keys(checkAddress()).length; }
  function payLabel() {
    if (!addressReady()) return window.fcSheet ? 'Add address' : 'Pay';
    var r = selectedRate();
    return quote && quote.complete && r ? 'Pay ' + money(r.totalCents) : 'Pay';
  }
  function syncPay() {
    var b = $('fc-pay');
    if (b && b.getAttribute('aria-busy') !== 'true') $('fc-pay-t').textContent = payLabel();
  }

  /* ---------- pay ---------- */
  var payBtn = $('fc-pay');
  function busy(on) {
    document.querySelectorAll('.fc-pay').forEach(function (b) { b.setAttribute('aria-busy', String(on)); $('fc-pay-t').textContent = on ? 'One moment' : payLabel(); });
    // In the app, Back asks the page while Pay is in flight (see onBack): an order may be on its way.
    postNav();
  }
  // Only the Pay button places an order. Enter in a field does not submit the form (the address sheet
  // answers Enter itself with "Use this address"), and a submit from anything else is ignored.
  form.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.defaultPrevented) return;
    var t = e.target;
    if (t && t.matches && t.matches('input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio])')) e.preventDefault();
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (e.submitter !== undefined && e.submitter !== payBtn && !resubmitting) return;
    if (payBtn.getAttribute('aria-busy') === 'true') return;
    alertMsg('');
    var errs = {};
    var ce = checkCards(); if (ce) errs['fc-cards'] = ce;
    var ae = checkAddress(); Object.keys(ae).forEach(function (k) { errs[k] = ae[k]; });
    var ye = checkYou(); Object.keys(ye).forEach(function (k) { errs[k] = ye[k]; });
    ['fc-cards', 'fc-country', 'fc-name', 'fc-street1', 'fc-city', 'fc-state', 'fc-zip', 'fc-org', 'fc-email'].forEach(function (id) { setErr(id, errs[id] || ''); });
    var keys = Object.keys(errs);
    // No address yet: the button says "Add address", so it opens the address sheet, no error message.
    if (window.fcSheet && Object.keys(ae).length && !val('fc-street1')) {
      ['fc-country', 'fc-name', 'fc-street1', 'fc-city', 'fc-state', 'fc-zip'].forEach(function (id) { setErr(id, ''); });
      window.fcSheet.openAddress();
      return;
    }
    if (keys.length) {
      alertMsg(keys.length === 1 ? 'One field needs a fix.' : keys.length + ' fields need a fix.');
      focusOn($(keys[0]));
      return;
    }
    // Back from an open order's invoice and nothing changed: Pay goes back to that order, not to a second one.
    if (prevOrder && prevOrder.key === orderKey()) {
      var prev = prevOrder;
      prevOrder = null;
      busy(true);
      // Back during this check: that order is already in the app (posted when it was first shown), so just close.
      var leftDuring = function () { if (!closeAfterPay) return false; closeAfterPay = false; prevOrder = prev; if (embedOn()) fcEmbed.post({ type: 'close' }); return true; };
      api('GET', '/orders/' + encodeURIComponent(prev.id)).then(function (o) {
        busy(false);
        if (leftDuring()) return;
        if (o._status === 200 && o.id === prev.id) {
          if (o.payment.status === 'pending' && o.payment.paymentRequest) { placedKey = prev.key; showInvoice(o); return; }
          if (o.payment.status === 'paid') { showPaid(o); return; }
          if (o.payment.renewable) { placedKey = prev.key; order = o; sync(o); renew(); return; }
        }
        resubmit(); // that order is over: place a new one
      }, function () {
        // No answer: keep the open order for the next Pay rather than risk a second one.
        busy(false);
        if (leftDuring()) return;
        prevOrder = prev;
        alertMsg('We could not reach the checkout. Check your connection and try again.');
        $('fc-alert').focus();
      });
      return;
    }
    prevOrder = null;
    busy(true);
    hideSuggest();
    var pressSeq = leaveSeq, keyAtPress = orderKey();
    // The total the buyer saw. If a corrected address or a late quote changes it, stop and show the new one
    // before making the invoice, so nobody is asked to pay an amount they did not see on the form.
    var seen = quote && quote.complete && selectedRate() ? selectedRate().totalCents : (lastSeenTotal || null);
    freshQuote().then(function (q) {
      if (!q || !q.complete || !q.rates.length) return { q: q };
      pendingPay = true;
      return checkWithShippo(q.quoteId).then(function (go) {
        if (!go) { lastSeenTotal = seen; busy(false); return null; }
        pendingPay = false;
        return { q: q };
      });
    }).then(function (w) {
      if (!w) return;
      var q = w.q;
      lastSeenTotal = null;
      if (!q || !q.complete || !q.rates.length) {
        busy(false);
        alertMsg(q && q.notice ? q.notice : 'We could not price shipping. Try again in a minute, or email card@getflash.io.');
        $('fc-alert').focus();
        return;
      }
      if (!selectedRate()) { busy(false); setErr('fc-rate', 'Choose a shipping method.'); reveal($('fc-rate-err')); return; }
      if (seen !== null && selectedRate().totalCents !== seen) {
        busy(false);
        alertMsg('Your total changed to ' + money(selectedRate().totalCents) + '. Check it, then press Pay again.');
        $('fc-alert').focus();
        return;
      }
      var body = quoteBody();
      body.organisation = val('fc-org'); body.email = val('fc-email'); body.website = val('fc-website');
      body.quoteId = q.quoteId; body.rateId = rateId;
      return api('POST', '/orders', body).then(function (o) {
        busy(false);
        // In the app the new invoice goes to the app by itself, but only while the buyer is still here:
        // not after Back, close or the page leaving the front since the Pay press.
        if (o._status === 201) {
          placedKey = keyAtPress;
          if (closeAfterPay) { closeAfterPay = false; autoPay = false; showInvoice(o); fcEmbed.post({ type: 'close' }); return; }
          autoPay = embedOn() && !document.hidden && pressSeq === leaveSeq; showInvoice(o); return;
        }
        if (o._status === 409) {
          // Until the new price is on screen, the next Pay compares against the total the buyer last saw.
          var sr = selectedRate();
          lastSeenTotal = sr ? sr.totalCents : seen;
          alertMsg('Your price changed. Check the new total, then press Pay again.');
          quote = null; quoteKey = ''; runQuote(); $('fc-alert').focus(); return;
        }
        if (o.fields && o.fields.design) {
          // The design went off sale while the page was open: read the catalog again and fall back to one on sale.
          alertMsg(o.fields.design);
          refreshDesigns();
          $('fc-alert').focus();
          return;
        }
        var map = { organisation: 'fc-org', email: 'fc-email', cards: 'fc-cards', country: 'fc-country', name: 'fc-name', street1: 'fc-street1', city: 'fc-city', state: 'fc-state', zip: 'fc-zip', rate: 'fc-rate' };
        var first = null;
        Object.keys(o.fields || {}).forEach(function (k) { if (map[k]) { setErr(map[k], o.fields[k]); first = first || map[k]; } });
        alertMsg(o.error || 'Something went wrong. Try again, or email card@getflash.io.');
        focusOn($(first) || $('fc-alert'));
      });
    }).then(function () {
      if (closeAfterPay && view === 'form') { closeAfterPay = false; if (embedOn()) fcEmbed.post({ type: 'close' }); }
    }).catch(function () {
      busy(false);
      if (closeAfterPay) { closeAfterPay = false; if (embedOn()) fcEmbed.post({ type: 'close' }); return; }
      alertMsg('We could not reach the checkout. Check your connection and try again.');
      $('fc-alert').focus();
    });
  });

  function embedOn() { return Boolean(window.fcEmbed && window.fcEmbed.on); }
  function currentStep() { return window.fcSheet && window.fcSheet.isOpen() ? 1 : 0; }
  function postNav() {
    if (!embedOn()) return;
    var paying = view === 'form' && payBtn.getAttribute('aria-busy') === 'true';
    fcEmbed.post({ type: 'nav', canGoBack: paying || view === 'invoice' || view === 'expired' || (view === 'form' && currentStep() > 0) });
  }
  function postOrder(type, id) {
    if (!embedOn() || typeof id !== 'string' || !ORDER_ID.test(id)) return;
    fcEmbed.post({ type: type, orderId: id });
  }
  function show(which) {
    view = which;
    $('fc-checkout').hidden = which !== 'form';
    document.body.setAttribute('data-view', which);
    var tl = $('fc-tilt');
    if (which === 'paid' && tl && !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) { tl.classList.remove('fc-celebrate'); void tl.offsetWidth; tl.classList.add('fc-celebrate'); }
    ['invoice', 'paid', 'expired'].forEach(function (k) { $('fc-' + k).hidden = k !== which; });
    if (which !== 'form') $('fc-' + which).focus({ preventScroll: true });
    if (embedOn()) postNav();
  }
  // Open wallet: try the Flash app first. It registers flash:// and opens flash://<invoice> on its send screen
  // with the invoice filled in. If this page is still on screen about 1.5 seconds later, the app did not open,
  // so hand the invoice to whichever wallet answers lightning:. One press at a time while waiting.
  // window.fcNav, when set, receives the address instead of the browser (the e2e script uses it).
  // The links are built from walletInvoice, the invoice the service sent, kept only after it passes
  // LN_INVOICE (letters and digits, starting with ln). Nothing is read back from the page to navigate.
  var walletTimer = null, walletLeft = false, walletInvoice = '';
  var LN_INVOICE = /^ln[a-z0-9]{20,2000}$/i;
  function checkedInvoice(pr) { return typeof pr === 'string' && LN_INVOICE.test(pr) ? pr : ''; }
  function walletGo(u) { if (typeof window.fcNav === 'function') window.fcNav(u); else window.location.href = u; }
  function walletAway() { walletLeft = true; }
  document.addEventListener('visibilitychange', function () { if (document.hidden) walletAway(); });
  window.addEventListener('pagehide', walletAway);
  // In the app, Pay hands the invoice to the app. If this page is still in front about 3 seconds later, the app
  // did not take it (an older app, a lost message), so the QR and Copy invoice come back for this invoice with
  // one line above them. Built with textContent only.
  function embedAway() { embedLeft = true; }
  document.addEventListener('visibilitychange', function () { if (document.hidden) embedAway(); });
  window.addEventListener('pagehide', embedAway);
  window.addEventListener('blur', embedAway);
  function embedFallback() {
    var inv = $('fc-invoice'), qr = $('fc-qr');
    if (inv.classList.contains('fc-fallback')) return;
    var p = document.createElement('p');
    p.id = 'fc-embed-help';
    p.className = 'fc-embed-help';
    p.textContent = 'If Flash did not open the payment, scan or copy this invoice.';
    qr.parentNode.insertBefore(p, qr);
    inv.classList.add('fc-fallback');
  }
  function embedFallbackReset() {
    clearTimeout(embedPayTimer); embedPayTimer = null;
    $('fc-invoice').classList.remove('fc-fallback');
    var p = $('fc-embed-help');
    if (p) p.parentNode.removeChild(p);
  }
  $('fc-open-wallet').addEventListener('click', function (e) {
    var a = this;
    e.preventDefault();
    if (embedOn()) {
      if (embedPayTimer || !order || typeof order.id !== 'string' || !ORDER_ID.test(order.id)) return;
      // An invoice lives about a minute. With only seconds left the app could not pay it in time, so wait
      // for the fresh one (renew) and hand that over instead.
      if (!checkedInvoice(walletInvoice) || invoiceLeft() < 10) {
        if (canRenewLater()) { payQueued = Date.now(); stale(true); if (!invoiceLeft()) poll(); }
        return;
      }
      var payId = order.id;
      embedLeft = false;
      fcEmbed.post({ type: 'pay', orderId: payId, invoice: walletInvoice });
      embedPayTimer = setTimeout(function () {
        embedPayTimer = null;
        if (!embedLeft && !document.hidden && view === 'invoice' && order && order.id === payId) embedFallback();
      }, 3000);
      return;
    }
    // Between two invoices there is nothing to open: the old one has run out.
    if (!walletInvoice || walletTimer || $('fc-invoice').classList.contains('fc-stale')) return;
    var flash = 'flash://' + walletInvoice, fallback = 'lightning:' + walletInvoice;
    walletLeft = false;
    a.setAttribute('aria-disabled', 'true');
    walletGo(flash);
    walletTimer = setTimeout(function () {
      walletTimer = null;
      var gone = $('fc-invoice').classList.contains('fc-stale') || walletInvoice !== fallback.slice(10);
      if (!gone) a.removeAttribute('aria-disabled');
      if (!gone && !walletLeft && !document.hidden) walletGo(fallback);
    }, 1500);
  });
  // Seconds the invoice on screen can still be paid, and whether the order outlives it (the service then
  // issues a fresh invoice for the same order: POST /orders/<id>/invoice).
  // Times are the service's. A phone clock a minute off would otherwise show a live invoice as run out, or
  // hand the app a dead one, so every answer carries the service's "now" and the page counts from that.
  var skew = 0;
  function sync(o) {
    var t = o && o.payment ? Date.parse(o.payment.now) : NaN;
    if (isFinite(t)) skew = t - Date.now();
  }
  function nowMs() { return Date.now() + skew; }
  function invoiceLeft() {
    if (!order || !order.payment || !order.payment.paymentRequest) return 0;
    return Math.max(0, Math.round((Date.parse(order.payment.expiresAt) - nowMs()) / 1000));
  }
  function orderLeft() {
    if (!order || !order.payment) return 0;
    return Math.max(0, Math.round((Date.parse(order.payment.payUntil || order.payment.expiresAt) - nowMs()) / 1000));
  }
  function canRenewLater() { return orderLeft() - invoiceLeft() > 5; }
  function clock(sec) { return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }
  // Between two invoices: the old QR is dimmed and nothing can be paid or copied until the fresh one is in.
  function stale(on) {
    $('fc-invoice').classList.toggle('fc-stale', on);
    $('fc-copy').disabled = on;
    if (on) { $('fc-open-wallet').setAttribute('aria-disabled', 'true'); $('fc-open-wallet').href = '#'; $('fc-inv-status').textContent = 'Getting a fresh invoice'; }
    else $('fc-open-wallet').removeAttribute('aria-disabled');
  }
  function renew() {
    // One try every 5 seconds at most: a poll comes every 2.5 and Flash may need a moment.
    if (renewing || !order || document.hidden || Date.now() - renewedAt < 5000) return;
    var id = order.id;
    renewing = true;
    renewedAt = Date.now();
    stale(true);
    api('POST', '/orders/' + encodeURIComponent(id) + '/invoice').then(function (o) {
      renewing = false;
      if (!order || order.id !== id || o._status !== 200 || o.id !== id) return;
      sync(o);
      if (o.payment.status === 'paid') { stopPolling(); showPaid(o); }
      else if (o.payment.status === 'pending' && o.payment.paymentRequest) showInvoice(o);
      else if (!o.payment.renewable) { stopPolling(); payQueued = false; show('expired'); }
    }, function () { renewing = false; });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden && view === 'invoice') poll(); });
  function showInvoice(o) {
    var handOff = autoPay && !document.hidden; autoPay = false; // only the first invoice of a new order goes to the app by itself
    if (!order || order.id !== o.id) { embedFallbackReset(); payQueued = false; }
    order = o;
    sync(o);
    zeroPolled = false;
    stale(false);
    var pr = o.payment.paymentRequest;
    $('fc-inv-usd').textContent = money(o.totals.totalCents);
    $('fc-inv-sats').textContent = o.payment.satoshis ? sats(o.payment.satoshis) : '';
    $('fc-inv-order').textContent = 'Order ' + o.id.toUpperCase();
    var ow = $('fc-open-wallet');
    walletInvoice = checkedInvoice(pr);
    // Plain href for accessibility and long-press copy only; the click handler never reads it.
    ow.href = walletInvoice ? 'flash://' + walletInvoice : '#';
    if (embedOn()) {
      postOrder('order', o.id);
      ow.textContent = 'Pay';
      $('fc-inv-lede').textContent = 'Confirm the payment in Flash, or scan with any other Lightning wallet.';
    }
    try {
      var qr = window.qrcode(0, 'M'); qr.addData(pr.toUpperCase(), 'Alphanumeric'); qr.make();
      $('fc-qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    } catch (e) { $('fc-qr').textContent = 'Copy the invoice below.'; }
    $('fc-inv-status').textContent = 'Waiting for payment';
    show('invoice');
    clearInterval(pollTimer); clearInterval(tickTimer);
    pollTimer = setInterval(poll, 2500);
    tickTimer = setInterval(tick, 1000); tick();
    // Pay was pressed while the last invoice was running out: hand this one to the app now.
    // Only soon after the press: a payment sheet that opens long after it would come as a surprise.
    if (payQueued && embedOn() && walletInvoice) {
      var fresh = Date.now() - payQueued < 20000;
      payQueued = 0;
      if (fresh) ow.click();
    } else if (handOff && embedOn() && walletInvoice) {
      // A new order in the app: straight to the app's own confirm screen, no stop on the invoice.
      ow.click();
    }
  }
  // The countdown follows the invoice itself. While the order outlives it, the line says so: the invoice
  // is swapped for a fresh one and the time to pay the order is shown beside it.
  function tick() {
    if (!order) return;
    var left = invoiceLeft(), total = orderLeft(), el = $('fc-inv-expiry');
    if (!left) {
      el.textContent = total > 5 ? 'Order open for ' + clock(total) + '.' : 'Checking the invoice one last time.';
      if (!zeroPolled) { zeroPolled = true; stale(total > 5); poll(); }
    } else if (total - left > 5) {
      el.textContent = 'This invoice refreshes in ' + clock(left) + '. Order open for ' + clock(total) + '.';
    } else {
      el.textContent = 'Expires in ' + clock(left);
    }
  }
  function stopPolling() { clearInterval(pollTimer); clearInterval(tickTimer); pollTimer = tickTimer = null; }
  function poll() {
    if (!order) return;
    api('GET', '/orders/' + encodeURIComponent(order.id)).then(function (o) {
      if (o._status !== 200 || !order || o.id !== order.id) return;
      sync(o);
      if (o.payment.status === 'paid') { stopPolling(); showPaid(o); }
      else if (o.payment.status === 'expired') {
        // The invoice ran out. While the order can still be paid, swap in a fresh invoice (only with the page
        // in front: a page left open in the background asks for nothing). Otherwise it is over.
        if (o.payment.renewable) { order.payment = o.payment; stale(true); renew(); }
        else { stopPolling(); payQueued = false; show('expired'); }
      }
    }, function () {});
  }
  function showPaid(o) {
    var link = '/cards/order/?id=' + encodeURIComponent(o.id);
    $('fc-follow').href = link;
    var one = o.cards === 1;
    $('fc-paid-lede').textContent = 'We make your ' + cardsWord(o.cards) + ', pack ' + (one ? 'it' : 'them') + ' and buy the label. Follow each step on your order page.';
    // In the app the buyer cannot keep a link: an app that saves its orders on the phone says so (prefill),
    // and the hint points there. Anywhere else, the paid email carries the same link.
    $('fc-follow-hint').textContent = embedOn() && appSavesOrders ? 'Saved in Flash. Open it any time from My card orders on Get a card.' : 'We emailed you this link too.';
    if (embedOn()) {
      if (!doneAdded) {
        var done = document.createElement('button');
        done.type = 'button';
        done.className = 'fc-btn';
        done.textContent = 'Done';
        done.addEventListener('click', function () { fcEmbed.post({ type: 'close' }); });
        // Track your order leads; the hint says where the order is kept; Done is the quieter way out.
        $('fc-paid').insertBefore(done, $('fc-follow-hint').nextSibling);
        doneAdded = true;
      }
    }
    var meta = $('fc-paid-meta'); meta.innerHTML = '';
    [['Order', o.id.toUpperCase()], ['Cards', String(o.cards) + (o.design && typeof o.design.name === 'string' && o.design.name ? ' · ' + o.design.name.slice(0, 60) : '')], ['Paid', money(o.totals.totalCents)], ['Ship to', o.destination.city + ', ' + o.destination.countryName]].forEach(function (p) {
      var d = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = p[0]; dd.textContent = p[1]; d.appendChild(dt); d.appendChild(dd); meta.appendChild(d);
    });
    show('paid');
  }
  $('fc-copy').addEventListener('click', function () {
    if (!order) return;
    var b = $('fc-copy');
    var text = checkedInvoice(order.payment.paymentRequest);
    if (!text) return;
    var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy invoice'; }, 1800); };
    // Some in-app browsers refuse the clipboard API: fall back to copying from a hidden field.
    var viaField = function () {
      var t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(t); t.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(t);
      if (ok) done();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, viaField);
    else viaField();
  });
  // What an order is for: cards, design, address, delivery service, email and organisation.
  // Only what the buyer chose: a re-quote, a failed rates call or the fallback table can change which service
  // the page picks by itself, and that must not turn a return to the open order into a second order.
  function orderKey() { return JSON.stringify([quoteBody(), pickedService, val('fc-email'), val('fc-org')]); }
  function backToForm() {
    // Opened from its status page (Pay now): Back goes back there, not to an empty form.
    if (resumedFrom) { stopPolling(); location.assign('/cards/order/?id=' + encodeURIComponent(resumedFrom)); return; }
    if (order) prevOrder = { id: order.id, key: placedKey };
    stopPolling(); order = null; payQueued = false; autoPay = false; leaveSeq++;
    // A quote is used once: the order took it. Price the form again so Pay does not meet a spent quote.
    quote = null; quoteKey = ''; scheduleQuote(0);
    show('form');
  }
  $('fc-back').addEventListener('click', backToForm);
  $('fc-again').addEventListener('click', function () { order = null; quote = null; show('form'); runQuote(); });

  /* ---------- if sheet.js does not run: the address fields show in the page, every field and Pay in view ---------- */
  function longForm() {
    if (document.body.classList.contains('fc-sheeted')) return;
    document.body.classList.add('fc-nosheet');
    $('fc-addr').hidden = false;
  }
  window.fcLongForm = longForm;
  window.addEventListener('load', longForm);

  /* ---------- prefill from the app: the account's email and the phone's region, only into empty fields ---------- */
  function regionGuess() {
    var langs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || '']);
    for (var i = 0; i < langs.length; i++) { var m = /[-_]([A-Za-z]{2})$/.exec(String(langs[i] || '')); if (m) return m[1].toUpperCase(); }
    return '';
  }
  // In the app only the app's own region counts (the phone's language says little about where it is);
  // on the public site the browser's language is the guess. A guess gives way to the app's region, never to a choice.
  function pickGuess() {
    if (!cfg || (country && !countryGuessed)) return;
    var code = guessCountry || (embedOn() ? '' : regionGuess());
    if (!allowed[code] || code === country) return;
    chooseCountry(code);
    countryGuessed = true;
  }
  function applyPrefill(d) {
    if (!d || typeof d !== 'object') return;
    if (typeof d.email === 'string' && d.email.length <= 160 && EMAIL_RE.test(d.email) && !val('fc-email')) $('fc-email').value = d.email;
    if (typeof d.country === 'string' && /^[A-Z]{2}$/.test(d.country)) { guessCountry = d.country; pickGuess(); }
    if (d.savesOrders === true) appSavesOrders = true;
    syncPay();
  }

  /* ---------- for steps.js: per-step checks on Next, the count on the card ---------- */
  // The sheet closed (X, Escape, Back) without an answer to the address check: Pay asked nothing yet.
  function sheetClosed() { pendingPay = false; hideSuggest(); }
  window.fcCheckout = { sheetClosed: sheetClosed, confirmAddress: confirmAddress, chooseDesign: chooseDesign, designs: designs, curDesign: curDesign, rulesFor: function () { return rulesFor(country); }, countryName: function () { return country ? nameOf(country) : ''; }, stateLabel: function () { return sInput.value.trim(); }, renderSummary: renderSummary, checkCards: checkCards, checkAddress: checkAddress, checkYou: checkYou, setErr: setErr, selectedRate: selectedRate, cardsValue: cardsValue, resubmitting: function () { return resubmitting; } };

  /* ---------- an unpaid order opened again (status page, My card orders): /cards/?order=<id> ---------- */
  var resumedFrom = '';
  function resumeOrder() {
    // ASCII first, as the service does: toLowerCase also folds look-alikes such as the Kelvin sign into ASCII.
    var id = (new URLSearchParams(location.search).get('order') || '').trim();
    if (!/^[A-Za-z0-9]{16}$/.test(id)) return;
    id = id.toLowerCase();
    resumedFrom = id;
    api('GET', '/orders/' + encodeURIComponent(id)).then(function (o) {
      if (o._status !== 200 || o.id !== id || view !== 'form' || order) return;
      if (o.payment.status === 'paid') { showPaid(o); return; }
      if (o.payment.status === 'pending' && o.payment.paymentRequest) { showInvoice(o); return; }
      if (o.payment.renewable) { order = o; sync(o); renew(); return; }
      order = o; show('expired');
    }, function () {});
  }

  /* ---------- a page left open across a deploy ---------- */
  // The app keeps this page alive in the background, so a buyer can come back to an old copy after a deploy.
  // When the page comes back to the front after a while, and nobody is in the middle of an order, it asks for
  // the current page and reloads if its scripts or styles changed (each carries a ?v= that a deploy bumps).
  function assetsOf(doc) {
    return [].map.call(doc.querySelectorAll('script[src^="/cards/"], link[rel=stylesheet][href^="/cards/"]'), function (el) { return el.getAttribute('src') || el.getAttribute('href'); }).sort().join('|');
  }
  // Read once the whole page is parsed: sheet.js comes after this script.
  var hiddenAt = 0, mine = null, checkingDeploy = false;
  function readMine() { if (mine === null) mine = assetsOf(document); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', readMine); else readMine();
  // Not while Pay or a quote is in flight: an order could be made and then lost from the screen.
  function settled() { return view === 'form' && !order && payBtn.getAttribute('aria-busy') !== 'true' && !quoting && !(window.fcSheet && window.fcSheet.isOpen()); }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { hiddenAt = Date.now(); leaveSeq++; return; }
    var away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    if (away < 60000 || checkingDeploy || !settled() || !window.fetch || !window.DOMParser) return;
    readMine();
    checkingDeploy = true;
    fetch(location.pathname + location.search, { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (html) {
      checkingDeploy = false;
      if (!html || !settled()) return;
      var theirs = assetsOf(new DOMParser().parseFromString(html, 'text/html'));
      if (theirs && theirs !== mine) location.reload();
    }, function () { checkingDeploy = false; });
  });

  /* ---------- start ---------- */
  syncCounter();
  // The app's Back and poll. Set whatever the mode: only the app calls them, and posting is embed-only.
  if (window.fcEmbed) {
    fcEmbed.onBack = function () {
      leaveSeq++;
      // Pay is in flight: the order may already exist. Answer at once (so the app does not leave on its own),
      // let the order finish, hand its id to the app so it lands in My card orders, then close.
      if (view === 'form' && payBtn.getAttribute('aria-busy') === 'true') { closeAfterPay = true; postNav(); return; }
      if (view === 'invoice') { backToForm(); return; }
      if (view === 'expired') { show('form'); return; }
      if (view === 'paid') { fcEmbed.post({ type: 'close' }); return; }
      if (currentStep() > 0) { window.fcSheet.close(); return; }
      fcEmbed.post({ type: 'close' });
    };
    fcEmbed.onPoll = poll;
  }
  if (embedOn()) {
    window.fcOnStep = postNav;
    postNav();
  }
  // fcEmbed.prefill itself answers only inside the app (embed.js).
  if (window.fcEmbed) {
    fcEmbed.onPrefill = applyPrefill;
    if (fcEmbed.prefillData) applyPrefill(fcEmbed.prefillData);
  }
  var dataLoad = fetch('/cards/address-data.json?v=a2').then(function (r) { return r.json(); }).then(function (d) { addressData = d.countries; if (country) applyRules(false); }, function () {});
  api('GET', '/config').then(function (c) {
    if (c._status !== 200) throw new Error('config');
    cfg = c;
    c.countries.forEach(function (r) { allowed[r.code] = true; });
    allCodes = c.countries.map(function (r) { return r.code; }).sort(function (a, b) { return nameOf(a).localeCompare(nameOf(b)); });
    popular = c.popular.filter(function (p) { return allowed[p]; });
    cardsInput.max = String(c.maxCards); cardsInput.min = String(c.minCards);
    chooseDesign(c.defaultDesign);
    syncEach();
    pickGuess();
    $('fc-testbar').hidden = c.mode !== 'test';
    $('fc-testbar-price').hidden = !c.priceIsPlaceholder;
    syncCounter();
    renderSummary();
    resumeOrder();
  }).catch(function () {
    alertMsg('Checkout is offline right now. Email card@getflash.io to order.');
    payBtn.disabled = true;
  });
})();
