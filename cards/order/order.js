/* eCash Card order status: the steps from paid to delivered, from /api/cards/orders/<id>. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  // Shown in capitals on the pages, stored in lowercase: a retyped number still opens its order.
  // ASCII first, as the service does: toLowerCase also folds look-alikes such as the Kelvin sign into ASCII.
  var id = (new URLSearchParams(location.search).get('id') || '').trim();
  id = /^[A-Za-z0-9]{16}$/.test(id) ? id.toLowerCase() : '';
  var CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  var timer = null;

  if (window.fcEmbed && fcEmbed.on) {
    fcEmbed.post({ type: 'nav', canGoBack: false });
    fcEmbed.onBack = function () { fcEmbed.post({ type: 'close' }); };
  }

  function money(c) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: c % 100 ? 2 : 0 }).format(c / 100);
  }
  function day(iso, withTime) {
    if (!iso) return '';
    var d = new Date(iso);
    var o = { month: 'short', day: 'numeric' };
    if (withTime) { o.hour = 'numeric'; o.minute = '2-digit'; }
    return d.toLocaleString('en-US', o);
  }
  function text(el, s) { el.textContent = s; return el; }
  function fail(msg) {
    text($('fc-s-kicker'), 'Order');
    text($('fc-s-title'), 'We could not find this order');
    $('fc-s-sub').innerHTML = msg;
  }

  var HEAD = {
    pending: ['Waiting for payment', 'Pay the Lightning invoice to start. Nothing is made until it is paid.'],
    expired: ['Invoice expired', 'Nothing was paid. Start a new order when you are ready.'],
    paid: ['Order placed', 'We are making and packing your eCash Cards. Made to order. Ships within 2 business days.'],
    label: ['Label created', 'Your parcel is packed and waiting for the carrier.'],
    dropped_off: ['Shipped', 'Your order has shipped.'],
    in_transit: ['In transit', 'Your parcel is moving.'],
    out_for_delivery: ['Out for delivery', 'Your parcel arrives today.'],
    delivered: ['Delivered', 'Your eCash Cards have arrived.']
  };

  function render(o) {
    $('fc-testbar').hidden = o.mode !== 'test';
    var badge = $('fc-badge');
    if (badge) { badge.textContent = '\u00d7' + o.cards; badge.hidden = false; document.body.setAttribute('data-many', o.cards < 2 ? '0' : o.cards < 3 ? '1' : '2'); }
    var cur = o.payment.status === 'paid' ? (o.steps.filter(function (s) { return s.current; })[0] || {}).key : o.payment.status === 'pending' ? 'pending' : 'expired';
    // An invoice that ran out but can be renewed still waits for payment.
    // Only inside the order's pay window, by the service's clock.
    var inWindow = !o.payment.payUntil || !o.payment.now || Date.parse(o.payment.payUntil) > Date.parse(o.payment.now);
    var payable = inWindow && (o.payment.status === 'pending' || (o.payment.status === 'expired' && o.payment.renewable === true));
    if (payable) cur = 'pending';
    else if (o.payment.status !== 'paid') cur = 'expired';
    var pay = $('fc-s-pay');
    if (pay) { pay.hidden = !payable; pay.href = '/cards/?order=' + encodeURIComponent(o.id); }
    var h = (HEAD[cur] || HEAD.paid).slice();
    if (o.cards === 1) h[1] = h[1].replace('your eCash Cards', 'your eCash Card').replace('eCash Cards have arrived', 'eCash Card has arrived');
    text($('fc-s-kicker'), 'Order ' + o.id.toUpperCase());
    text($('fc-s-title'), h[0]);
    text($('fc-s-sub'), h[1] + (o.eta && cur !== 'delivered' ? ' Expected ' + day(o.eta) + '.' : ''));
    document.title = h[0] + ' | Your eCash Card order | Flash';

    var pb = $('fc-s-problem');
    pb.hidden = !o.problem;
    if (o.problem) text(pb, (o.problem.status === 'RETURNED' ? 'The carrier is returning this parcel.' : 'The carrier reports a problem with this parcel.') + ' We are on it and will email you.');

    var ol = $('fc-s-steps');
    ol.innerHTML = '';
    if (o.payment.status !== 'paid') { ol.hidden = true; } else {
      ol.hidden = false;
      o.steps.forEach(function (s) {
        var li = document.createElement('li');
        li.className = 'fc-step' + (s.done ? ' fc-done' : '') + (s.current ? ' fc-current' : '');
        if (s.current) li.setAttribute('aria-current', 'step');
        var dot = document.createElement('span'); dot.className = 'fc-dot'; dot.setAttribute('aria-hidden', 'true'); if (s.done) dot.innerHTML = CHECK;
        var label = text(document.createElement('span'), s.label); label.className = 'fc-step-label';
        if (s.current && o.lastUpdate && o.lastUpdate.where && s.key !== 'paid' && s.key !== 'label') {
          var sub = text(document.createElement('span'), o.lastUpdate.where); sub.className = 'fc-step-sub'; label.appendChild(sub);
        }
        var sr = document.createElement('span'); sr.className = 'fc-hp'; sr.textContent = s.done ? ' (done)' : ' (to come)'; label.appendChild(sr);
        var date = text(document.createElement('span'), s.date ? day(s.date, true) : ''); date.className = 'fc-step-date';
        li.appendChild(dot); li.appendChild(label); li.appendChild(date);
        ol.appendChild(li);
      });
    }

    var meta = $('fc-s-meta'); meta.innerHTML = '';
    var rows = (o.organisation ? [['For', o.organisation]] : []).concat([['Cards', String(o.cards) + (o.design && typeof o.design.name === 'string' && o.design.name ? ' · ' + o.design.name.slice(0, 60) : '')], ['Ship to', o.destination.city + ', ' + o.destination.countryName], ['Shipping method', String(o.delivery.service || '').replace(/\b(\w+(?: \w+)*) \1\b/g, '$1')], ['Total', money(o.totals.totalCents)]]);
    if (o.shipment) rows.push(['Tracking number', o.shipment.trackingNumber]);
    rows.forEach(function (r) {
      var d = document.createElement('div');
      d.appendChild(text(document.createElement('dt'), r[0]));
      d.appendChild(text(document.createElement('dd'), r[1]));
      meta.appendChild(d);
    });
    $('fc-s-foot').hidden = false;
    text($('fc-s-updated'), o.lastUpdate ? 'Last carrier update ' + day(o.lastUpdate.date, true) + '.' : '');
  }

  function load() {
    fetch('/api/cards/orders/' + encodeURIComponent(id)).then(function (r) {
      if (r.status === 404) { fail('Check the link, or email <a class="fc-link" href="mailto:card@getflash.io">card@getflash.io</a>.'); return null; }
      if (!r.ok) throw new Error('http');
      return r.json();
    }).then(function (o) {
      if (!o) return;
      render(o);
      clearTimeout(timer);
      var live = o.payment.status === 'pending' || o.payment.renewable === true || (o.payment.status === 'paid' && !o.steps[5].done);
      var wait = o.payment.status === 'pending' || o.payment.renewable === true ? 4000 : 60000;
      if (live) timer = setTimeout(load, wait);
    }).catch(function () {
      fail('We could not load your order. Try again in a minute.');
      timer = setTimeout(load, 15000);
    });
  }

  if (!/^[a-z0-9]{16}$/.test(id)) fail('Check the link, or email <a class="fc-link" href="mailto:card@getflash.io">card@getflash.io</a>.');
  else load();
  document.addEventListener('visibilitychange', function () { if (!document.hidden && /^[a-z0-9]{16}$/.test(id)) load(); });
})();
