// eCash Card admin: orders, packing, labels, drop-off and tracking. Not linked from the site.
// The admin token is typed once and kept in this tab's sessionStorage. Every value from the server is
// set with textContent, never as HTML.
(() => {
  'use strict';
  // Never work inside a frame: another site could stack this page under its own and steer the taps.
  if (window.top !== window.self) { document.body.textContent = 'Open this page on its own.'; return; }
  const API = '/api/cards';
  const KEY = 'fcAdminToken';
  const $ = (id) => document.getElementById(id);

  const STATUS = {
    awaiting_payment: 'Awaiting payment', expired: 'Expired', paid: 'Paid', label: 'Label bought',
    dropped_off: 'Dropped off', in_transit: 'In transit', out_for_delivery: 'Out for delivery', delivered: 'Delivered', problem: 'Problem',
  };
  const MOVING = ['dropped_off', 'in_transit', 'out_for_delivery'];
  const FILTERS = [
    ['all', 'All', () => true],
    ['pack', 'To pack', (o) => o.status === 'paid'],
    ['label', 'Label bought', (o) => o.status === 'label'],
    ['moving', 'On the way', (o) => MOVING.includes(o.status)],
    ['delivered', 'Delivered', (o) => o.status === 'delivered'],
    ['problem', 'Problem', (o) => o.status === 'problem' || o.labelUnclear],
    ['unpaid', 'Unpaid', (o) => o.status === 'awaiting_payment' || o.status === 'expired'],
  ];
  const CARRIERS = [['usps', 'USPS'], ['ups', 'UPS'], ['fedex', 'FedEx'], ['dhl_express', 'DHL Express']];
  const EMAILS = [['paid', 'Paid'], ['shipped', 'On the way'], ['delivered', 'Delivered']];

  const st = { token: '', mode: null, orders: [], filter: 'all', query: '', order: null, offered: null, confirm: false };
  try { st.token = sessionStorage.getItem(KEY) || ''; } catch { /* private window: sign in each time */ }
  try { st.filter = sessionStorage.getItem('fcAdminFilter') || 'all'; } catch { /* fine */ }

  // ---------- helpers ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const usd = (c) => (c === null || c === undefined ? '' : '$' + (c / 100).toFixed(2).replace(/\.00$/, ''));
  const when = (iso) => {
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  };
  function ago(iso) {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (!Number.isFinite(s)) return '';
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
    return when(iso);
  }
  const chip = (status) => h('span', { class: `ad-status ad-s-${status}`, text: STATUS[status] || status });
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : null);
  const carrierLabel = (c) => (CARRIERS.find(([k]) => k === String(c).toLowerCase()) || [null, c])[1];

  let flashTimer;
  function say(msg, bad = false) {
    const el = $('ad-flash');
    el.textContent = msg;
    el.classList.toggle('ad-bad', bad);
    el.hidden = !msg;
    clearTimeout(flashTimer);
    if (msg) flashTimer = setTimeout(() => { el.hidden = true; }, bad ? 9000 : 4000);
  }

  class ApiError extends Error {
    constructor(msg, status, fields) { super(msg); this.status = status; this.fields = fields || {}; }
  }
  async function api(method, path, body) {
    const r = await fetch(API + path, {
      method, cache: 'no-store',
      headers: { Authorization: `Bearer ${st.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await r.json(); } catch { /* empty */ }
    if (r.status === 401) { signOut('The token was not accepted. Sign in again.'); throw new ApiError('Signed out.', 401); }
    if (!r.ok) throw new ApiError((data && data.error) || `The service answered ${r.status}.`, r.status, data && data.fields);
    return data;
  }

  function show(view) {
    for (const v of ['signin', 'list', 'detail']) $(`ad-${v}`).hidden = v !== view;
    $('ad-reload').hidden = view === 'signin';
    $('ad-signout').hidden = view === 'signin';
  }

  // ---------- sign in ----------
  function signOut(msg) {
    st.token = '';
    try { sessionStorage.removeItem(KEY); } catch { /* fine */ }
    show('signin');
    $('ad-signin-err').textContent = msg || '';
    $('ad-token').value = '';
  }
  $('ad-signin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    st.token = $('ad-token').value.trim();
    if (!st.token) return;
    try {
      st.orders = await api('GET', '/admin/orders');
      try { sessionStorage.setItem(KEY, st.token); } catch { /* fine */ }
      $('ad-token').value = '';
      $('ad-signin-err').textContent = '';
      route();
    } catch (err) {
      if (err.status !== 401) $('ad-signin-err').textContent = err.message;
    }
  });
  $('ad-signout').addEventListener('click', () => { signOut(''); history.replaceState(null, '', '#/'); });

  // ---------- list ----------
  async function loadList() {
    st.orders = await api('GET', '/admin/orders');
    renderList();
  }
  function renderList() {
    const counts = Object.fromEntries(FILTERS.map(([k, , f]) => [k, st.orders.filter(f).length]));
    $('ad-filters').replaceChildren(...FILTERS.map(([k, label]) => h('button', {
      class: 'ad-chip', type: 'button', role: 'tab', 'aria-selected': String(st.filter === k), 'data-f': k,
      onclick: () => { st.filter = k; try { sessionStorage.setItem('fcAdminFilter', k); } catch { /* fine */ } renderList(); },
    }, label, h('span', { class: 'ad-count', text: String(counts[k]) }))));
    const f = (FILTERS.find(([k]) => k === st.filter) || FILTERS[0])[2];
    const q = st.query.trim().toLowerCase();
    const rows = st.orders.filter(f).filter((o) => !q || [o.organisation, o.name, o.id, o.countryName, o.city, o.tracking].join(' ').toLowerCase().includes(q));
    $('ad-rows').replaceChildren(...rows.map((o) => h('li', { class: 'ad-row' },
      h('a', { href: `#/o/${o.id}`, 'data-id': o.id },
        h('span', { class: 'ad-row-line' },
          h('span', { class: 'ad-row-org' }, o.organisation || o.name, o.mode === 'test' ? h('span', { class: 'ad-tag', text: 'TEST' }) : null),
          chip(o.labelUnclear && !o.tracking ? 'problem' : o.status)),
        h('span', { class: 'ad-row-line' },
          h('span', { class: 'ad-row-what', text: `${o.cards} cards${o.design ? ' · ' + o.design : ''} · ${o.countryName} · ${usd(o.totalCents)}` }),
          h('span', { class: 'ad-row-when', text: ago(o.paidAt || o.createdAt) }))))));
    $('ad-empty').hidden = rows.length > 0;
    $('ad-empty').textContent = st.orders.length ? 'No orders here.' : 'No orders yet.';
  }
  $('ad-search').addEventListener('input', (e) => { st.query = e.target.value; renderList(); });

  // ---------- one order ----------
  async function loadOrder(id) {
    if (!st.order || st.order.id !== id) { st.offered = null; st.confirm = false; $('ad-order').replaceChildren(h('p', { class: 'ad-muted', text: 'Loading' })); }
    try {
      st.order = await api('GET', `/admin/orders/${id}`);
      renderOrder();
    } catch (e) {
      if (e.status === 404) $('ad-order').replaceChildren(h('p', { class: 'ad-card', text: 'No order with this number.' }));
      else if (e.status !== 401) say(e.message, true);
    }
  }

  async function act(btn, action, body, okMsg) {
    const o = st.order;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Working';
    try {
      st.order = await api('POST', `/admin/orders/${o.id}/${action}`, body);
      st.offered = null;
      st.confirm = false;
      renderOrder();
      say(okMsg);
      return true;
    } catch (e) {
      if (e.status === 401) return false;
      if (e.fields && e.fields.offered) st.offered = e.fields.offered;
      st.confirm = false;
      say(e.fields && e.fields.offered ? `Shippo no longer offers ${o.rate.service}. Pick another service below.` : e.message, true);
      // The order may have changed (a failed label attempt is saved), so read it again.
      try { st.order = await api('GET', `/admin/orders/${o.id}`); } catch { /* keep what we have */ }
      renderOrder();
      return false;
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = label; }
    }
  }
  const btn = (text, cls, onclick, extra = {}) => {
    const b = h('button', { type: 'button', class: `ad-btn ${cls || ''}`, ...extra }, text);
    b.addEventListener('click', () => onclick(b));
    return b;
  };
  const sec = (title, ...kids) => h('section', { class: 'ad-card ad-sec' }, h('h2', { text: title }), ...kids);
  const kv = (pairs) => h('dl', { class: 'ad-kv' }, pairs.filter(Boolean).flatMap(([k, v, cls]) => [h('dt', { text: k }), h('dd', { class: cls || null, text: v })]));

  function addressLines(o) {
    const a = o.address;
    const town = [a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return [a.name, a.street1, a.street2, town, o.countryName || a.country].filter(Boolean);
  }

  function renderOrder() {
    const o = st.order;
    const test = st.mode === 'test';
    const paid = Boolean(o.paidAt);
    const s = o.shipment;
    const parts = [];

    parts.push(h('div', { class: 'ad-head' },
      h('h1', { text: who(o) }),
      chip(o.status),
      o.mode === 'test' ? h('span', { class: 'ad-tag', text: 'TEST' }) : null,
      h('span', { class: 'ad-id', text: o.id })));

    if (o.problem) parts.push(h('p', { class: 'ad-note ad-bad', text: `The carrier reports a problem: ${o.problem.text || o.problem.status}` }));

    // Pack
    parts.push(sec('Pack',
      h('div', { class: 'ad-pack' }, h('span', { class: 'ad-pack-n', id: 'ad-cards', text: String(o.cards) }),
        h('p', { class: 'ad-pack-t' }, 'eCash Cards', h('span', { text: `for ${who(o)}` }))),
      paid ? h('div', { class: 'ad-btns' }, btn('Print packing slip', 'ad-btn-block', () => printSlip(o), { id: 'ad-slip-btn' })) : null));

    // Ship to
    const lines = addressLines(o);
    parts.push(sec('Ship to',
      h('address', { class: 'ad-addr', id: 'ad-addr', text: lines.join('\n') }),
      h('div', { class: 'ad-btns' }, btn('Copy address', 'ad-btn-block', async () => {
        try { await navigator.clipboard.writeText(lines.join('\n')); say('Address copied.'); } catch { say('Copy is blocked here. Press and hold the address to select it.', true); }
      }))));

    // Payment
    const t = o.totals;
    const payBtns = [];
    if (!paid) {
      payBtns.push(btn('Check payment', '', (b) => act(b, 'refresh-payment', null, 'Checked with Flash.')));
      if (test && o.mode === 'test' && o.status === 'awaiting_payment') payBtns.push(btn('Test: mark paid', 'ad-btn-test', (b) => act(b, 'simulate-paid', null, 'Marked paid (test).'), { id: 'ad-sim-paid' }));
    }
    parts.push(sec('Payment',
      kv([
        ['Delivery paid for', o.rate.service + (o.rate.days ? `, ${o.rate.days}` : '')],
        ['Shipping paid', usd(t.shippingCents)],
        o.rate.carrierCents ? ['Carrier quote', usd(o.rate.carrierCents)] : null,
        ...(o.design && o.design.name ? [['Design', o.design.name]] : []),
        ['Cards', `${o.cards} x ${usd(t.cardPriceCents)} = ${usd(t.cardsCents)}`],
        ['Total', usd(t.totalCents), 'ad-total'],
        o.invoice && o.invoice.satoshis ? ['Sats', Number(o.invoice.satoshis).toLocaleString()] : null,
        paid ? ['Paid', when(o.paidAt)] : ['Status', o.status === 'expired' ? 'Invoice expired' : 'Waiting for payment'],
      ]),
      o.rate.source !== 'live' ? h('p', { class: 'ad-note', text: 'Shipping was priced from the fixed table. Check the label cost before you buy.' }) : null,
      payBtns.length ? h('div', { class: 'ad-btns' }, payBtns) : null));

    // Label
    if (paid) parts.push(labelSection(o, test));

    // Tracking
    if (s) {
      const events = [...((o.tracking && o.tracking.events) || [])].reverse().slice(0, 8);
      const tbtns = [btn('Refresh tracking', '', (b) => act(b, 'refresh-tracking', null, 'Tracking refreshed.'), { id: 'ad-refresh-track' })];
      if (test && o.mode === 'test') {
        tbtns.push(btn('Test: in transit', 'ad-btn-test', (b) => act(b, 'test-track', { number: 'SHIPPO_TRANSIT' }, 'Test tracking: in transit.'), { id: 'ad-t-transit' }));
        tbtns.push(btn('Test: delivered', 'ad-btn-test', (b) => act(b, 'test-track', { number: 'SHIPPO_DELIVERED' }, 'Test tracking: delivered.'), { id: 'ad-t-delivered' }));
        tbtns.push(btn('Test: problem', 'ad-btn-test', (b) => act(b, 'test-track', { number: 'SHIPPO_FAILURE' }, 'Test tracking: problem.'), { id: 'ad-t-problem' }));
      }
      parts.push(sec('Tracking',
        h('ol', { class: 'ad-steps', id: 'ad-steps' }, (o.steps || []).map((x) => h('li', { class: `${x.done ? 'ad-done' : ''} ${x.current ? 'ad-now' : ''}`.trim() || null },
          h('span', { text: x.label }), x.date ? h('time', { datetime: x.date, text: when(x.date) }) : h('span')))),
        events.length ? h('ul', { class: 'ad-events' }, events.map((e) => h('li', {}, e.text || e.status, h('span', { text: [when(e.date), e.where].filter(Boolean).join(' · ') })))) : null,
        h('div', { class: 'ad-btns' }, tbtns)));
    }

    // Buyer emails
    const be = o.buyerEmails || {};
    parts.push(sec('Emails to the buyer',
      h('p', { class: 'ad-muted ad-mail-to', text: o.buyer.email }),
      h('ul', { class: 'ad-mails', id: 'ad-mails' }, EMAILS.map(([k, label]) => {
        const e = be[k] || {};
        const can = k === 'paid' ? paid : Boolean(s);
        const state = e.sentAt ? `Sent ${when(e.sentAt)}` : e.failedAt ? `Failed: ${e.error || 'unknown error'}` : 'Not yet';
        return h('li', { 'data-kind': k }, h('div', {}, h('b', { text: label }), h('span', { text: state })),
          can && (e.sentAt || e.failedAt) ? btn(e.failedAt && !e.sentAt ? 'Retry' : 'Send again', '', (b) => act(b, 'email', { kind: k }, `${label} email sent again.`)) : null);
      }))));

    // Links and notes
    const orderUrl = safeUrl(o.orderUrl);
    parts.push(sec('More',
      kv([['Ordered', when(o.createdAt)], ['Order number', o.id]]),
      h('div', { class: 'ad-btns' }, orderUrl ? h('a', { class: 'ad-btn ad-btn-block', href: orderUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open the buyer’s order page') : null),
      (o.notes || []).length ? h('details', { class: 'ad-more' }, h('summary', { text: `Notes (${o.notes.length})` }), h('ul', { class: 'ad-notes' }, o.notes.map((n) => h('li', { text: n })))) : null));

    $('ad-order').replaceChildren(h('div', { class: 'ad-stack' }, parts));
  }

  function labelSection(o, test) {
    const s = o.shipment;
    if (s) {
      const url = safeUrl(s.labelUrl);
      const moving = s.droppedOffAt || MOVING.includes(o.status) || o.status === 'delivered';
      const b = [];
      if (url) b.push(h('a', { class: 'ad-btn ad-btn-block', id: 'ad-label-pdf', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Open label PDF'));
      if (!moving) b.push(btn('Mark dropped off', 'ad-btn-main ad-btn-block', (x) => act(x, 'dropped-off', null, 'Marked dropped off. The buyer gets the tracking email.'), { id: 'ad-drop' }));
      return sec('Label',
        kv([
          ['Carrier', carrierLabel(s.carrier)],
          ['Service', s.service],
          s.carrierCents ? ['Label cost', usd(s.carrierCents)] : null,
          ['Bought', `${when(s.labelAt)}${s.mode === 'manual' ? ', by hand' : ''}`],
          ['Dropped off', s.droppedOffAt ? when(s.droppedOffAt) : moving ? 'Scanned by the carrier' : 'Not yet'],
        ]),
        h('p', { class: 'ad-label', text: 'Tracking number' }),
        h('p', { class: 'ad-track-n', id: 'ad-track-n', text: s.trackingNumber }),
        b.length ? h('div', { class: 'ad-btns' }, b) : null);
    }

    const kids = [];
    const unclear = o.labelAttempt && o.labelAttempt.ambiguous;
    if (unclear) {
      kids.push(h('p', { class: 'ad-note ad-bad', text: `The label purchase at ${when(o.labelAttempt.at)} ended without a clear answer (${o.labelAttempt.error}). Open the Shippo dashboard and look for a label for order ${o.id} first.` }));
    }
    const buy = (b, extra) => act(b, 'label', { mode: 'api', ...(unclear ? { force: true } : {}), ...extra }, 'Label bought.');
    if (st.offered) {
      kids.push(h('p', { class: 'ad-note', text: `Shippo no longer offers ${o.rate.service} to this address. Pick a service:` }),
        h('div', { class: 'ad-offer' }, st.offered.map((r) => btn(
          [h('span', { text: `${r.service}${r.days ? `, ${r.days}` : ''}` }), h('b', { text: usd(r.carrierCents) })],
          '', (b) => buy(b, { serviceToken: r.serviceToken }), { 'data-token': r.serviceToken }))));
    } else if (st.confirm) {
      kids.push(h('div', { class: 'ad-confirm' },
        h('p', { text: `Buy a ${o.rate.service} label${o.rate.carrierCents ? ` for about ${usd(o.rate.carrierCents)}` : ''}?${test ? ' Shippo test mode, no charge.' : ''}` }),
        h('div', { class: 'ad-btns ad-btns-tight' },
          btn('Buy label', 'ad-btn-main', (b) => buy(b, {}), { id: 'ad-buy-yes' }),
          btn('Cancel', '', () => { st.confirm = false; renderOrder(); }))));
    } else {
      kids.push(h('div', { class: 'ad-btns' }, btn(unclear ? 'No label in Shippo: buy again' : 'Buy label in Shippo', `ad-btn-block ${unclear ? 'ad-btn-warn' : 'ad-btn-main'}`, () => { st.confirm = true; renderOrder(); }, { id: 'ad-buy' })));
    }

    // A label bought elsewhere (at the post office, or in the Shippo app).
    const carrier = h('select', { class: 'ad-input', id: 'ad-m-carrier', 'aria-label': 'Carrier' }, CARRIERS.map(([v, l]) => h('option', { value: v, text: l })));
    if (/^usps|^ups|^fedex|^dhl/i.test(o.rate.service)) carrier.value = (CARRIERS.find(([, l]) => o.rate.service.toUpperCase().startsWith(l.toUpperCase())) || ['usps'])[0];
    const number = h('input', { class: 'ad-input', id: 'ad-m-number', inputmode: 'text', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', placeholder: 'Tracking number', 'aria-label': 'Tracking number' });
    kids.push(h('details', { class: 'ad-more' }, h('summary', { text: 'Bought the label elsewhere?' }),
      h('div', { class: 'ad-manual' }, carrier, number,
        btn('Save tracking number', '', (b) => {
          const n = number.value.replace(/\s/g, '');
          if (!n) { say('Enter the tracking number.', true); number.focus(); return; }
          act(b, 'label', { mode: 'manual', carrier: carrier.value, trackingNumber: n }, 'Tracking number saved.');
        }, { id: 'ad-m-save' }))));
    return sec('Label', ...kids);
  }

  // The organisation is optional; without one, the recipient's name stands in.
  function who(o) { return o.buyer.organisation || o.address.name; }

  // ---------- packing slip ----------
  function printSlip(o) {
    const slip = $('ad-slip');
    slip.replaceChildren(
      h('h1', { text: 'Flash' }),
      h('h2', { text: 'Packing slip' }),
      h('div', { class: 'sl-grid' },
        h('div', {}, h('h3', { text: 'Ship to' }), h('address', { text: addressLines(o).join('\n') })),
        h('div', {}, h('h3', { text: 'Order' }), h('p', { text: o.id }), h('h3', { text: 'Paid' }), h('p', { text: when(o.paidAt) }),
          h('h3', { text: 'From' }), h('p', { text: 'Flash · card@getflash.io' }))),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', { text: 'Item' }), h('th', { text: 'Quantity' }))),
        h('tbody', {}, h('tr', {}, h('td', { text: 'eCash Card' }), h('td', { id: 'sl-qty', text: String(o.cards) })))),
      h('p', { class: 'sl-foot', text: `Thank you, ${who(o)}. Questions? Write to card@getflash.io with order ${o.id}.` }));
    window.print();
  }

  // ---------- routing ----------
  async function route() {
    if (!st.token) { show('signin'); return; }
    const m = location.hash.match(/^#\/o\/([a-z0-9]{16})$/);
    try {
      if (m) { show('detail'); await loadOrder(m[1]); window.scrollTo(0, 0); } else { show('list'); await loadList(); }
    } catch (e) {
      if (e.status !== 401) say(e.message, true);
    }
  }
  async function reload() {
    const b = $('ad-reload');
    b.classList.add('ad-spin');
    try {
      const m = location.hash.match(/^#\/o\/([a-z0-9]{16})$/);
      if (m) await loadOrder(m[1]); else await loadList();
    } catch (e) {
      if (e.status !== 401) say(e.message, true);
    } finally { b.classList.remove('ad-spin'); }
  }
  $('ad-reload').addEventListener('click', reload);
  window.addEventListener('hashchange', () => { st.offered = null; st.confirm = false; route(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && st.token) reload(); });

  fetch(`${API}/config`, { cache: 'no-store' }).then((r) => r.json()).then((c) => {
    st.mode = c.mode;
    $('ad-test').hidden = c.mode !== 'test';
    if (st.order && !$('ad-detail').hidden) renderOrder();
  }).catch(() => { /* the badge stays hidden */ });
  route();
})();
