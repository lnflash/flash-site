// A thin Shippo REST client: shipments (rates), transactions (labels), tracks.
// Docs: https://docs.goshippo.com/shippoapi/public-api/
import { countryName } from './countries.js';
import { amountToCents, parcelFor } from './pricing.js';

export class ShippoError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Countries Shippo's v2 address check accepts (from its own 422 answer, 2026-12-02).
export const V2_COUNTRIES = new Set(('AE AR AT AU AX AZ BA BD BE BG BH BM BN BR BS BW BY CA CH CL CO CN CY CZ DE DK EC EE EG ES FI FO FR GB ' +
  'GE GF GG GI GP GR GU HK HR HU ID IE IL IM IN IS IT JE JO JP KR KY KW KZ LB LI LT LU LV MA MC MD ME MK MO MP MQ MT MX MY NA ' +
  'NL NO NZ OM PE PH PL PM PR PT PY QA RE RO RU SA SC SE SG SI SK SM SR TH TN TR TW UA US UY VN WE YT ZA').split(' '));

export function createShippo(cfg) {
  const { apiUrl, apiKey, timeoutMs } = cfg.shippo;

  async function call(method, path, body, waitMs = timeoutMs) {
    if (!apiKey) throw new ShippoError('Shippo is not configured', 0);
    let res;
    try {
      res = await fetch(apiUrl + path, {
        method,
        headers: { Authorization: `ShippoToken ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(waitMs),
      });
    } catch (e) {
      throw new ShippoError(`Shippo unreachable: ${e.name}`, 0);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    // The path only, never its query: the address check carries the buyer's address there, and this
    // message reaches the logs and the order notes.
    if (!res.ok || !json) throw new ShippoError(`Shippo ${method} ${path.split('?')[0]} failed with HTTP ${res.status}`, res.status);
    return json;
  }

  // USPS and UPS refuse an empty address_to.zip, also for countries without postcodes (Jamaica, Uganda,
  // Malawi). Real Shippo test mode accepts "00000" there and returns rates; the usual stand-in on labels.
  function toAddress(a) {
    return {
      name: a.name, company: a.company || '', street1: a.street1, street2: a.street2 || '',
      city: a.city || countryName(a.country), state: a.state || '', zip: a.zip || (a.country === 'US' ? '' : '00000'), country: a.country,
      phone: a.phone || '', email: a.email || '',
    };
  }

  function customsFor(cards, to) {
    if (to.country === 'US') return undefined;
    const parcel = parcelFor(cards);
    const c = cfg.customs;
    return {
      contents_type: 'MERCHANDISE',
      // US export filing exemption; Shippo refuses a label without it. NOEEI_30_37_a covers goods under $2,500 a line.
      eel_pfc: c.eelPfc,
      non_delivery_option: 'RETURN',
      certify: true,
      certify_signer: c.signer,
      incoterm: 'DDU',
      items: [{
        description: c.description,
        quantity: cards,
        net_weight: String(Math.max(1, Math.round(Number(parcel.weight) * 0.8))),
        mass_unit: 'g',
        value_amount: ((cards * c.valuePerCardCents) / 100).toFixed(2),
        value_currency: 'USD',
        origin_country: 'US',
        tariff_number: c.hsCode,
      }],
    };
  }

  // Normalise a Shippo rate into what the page shows.
  function toRate(r) {
    if (!r || r.currency !== 'USD') return null;
    let carrierCents;
    try { carrierCents = amountToCents(r.amount); } catch { return null; }
    const days = Number.isFinite(r.estimated_days) ? r.estimated_days : null;
    return {
      id: r.object_id,
      source: 'live',
      carrier: r.provider,
      service: `${r.provider} ${r.servicelevel?.name || ''}`.replace(/[\u00ae\u2122]/g, '').replace(/\s+/g, ' ').trim(),
      serviceToken: r.servicelevel?.token || '',
      estimatedDays: days,
      days: days ? (days === 1 ? '1 day' : `${days} days`) : (r.duration_terms ? String(r.duration_terms).slice(0, 60) : ''),
      carrierCents,
      attributes: r.attributes || [],
    };
  }

  return {
    configured: Boolean(apiKey),

    // Rates for one parcel to one address. Returns normalised USD rates, cheapest first.
    async rates({ to, cards }) {
      const shipment = await call('POST', '/shipments/', {
        address_from: toAddress(cfg.shipFrom),
        address_to: toAddress(to),
        parcels: [parcelFor(cards)],
        customs_declaration: customsFor(cards, to),
        async: false,
      });
      const rates = (shipment.rates || []).map(toRate).filter(Boolean).sort((a, b) => a.carrierCents - b.carrierCents);
      return { shipmentId: shipment.object_id, rates, messages: (shipment.messages || []).map((m) => m.text).slice(0, 5) };
    },

    // Buy a label for a rate. Shippo answers SUCCESS with a tracking number, or ERROR with messages.
    // A label purchase can take a while at the carrier, so it gets a longer wait than a rate call:
    // giving up early can leave a bought label we do not know about.
    async buyLabel(rateId, metadata) {
      const t = await call('POST', '/transactions/', { rate: rateId, label_file_type: cfg.shippo.labelFileType, async: false, metadata: metadata || '' }, Math.max(timeoutMs, 30_000));
      if (t.status !== 'SUCCESS') {
        const why = (t.messages || []).map((m) => m.text).join('; ') || t.status;
        throw new ShippoError(`label not bought: ${why}`, 422);
      }
      return { transactionId: t.object_id, trackingNumber: t.tracking_number, labelUrl: t.label_url, trackingUrl: t.tracking_url_provider };
    },

    // Address check (v2). Countries outside V2_COUNTRIES are not sent; the API refuses them with 422.
    async validateAddress(a) {
      const q = new URLSearchParams({ address_line_1: a.street1, country_code: a.country });
      if (a.street2) q.set('address_line_2', a.street2);
      if (a.city) q.set('city_locality', a.city);
      if (a.state) q.set('state_province', a.state);
      if (a.zip) q.set('postal_code', a.zip);
      return call('GET', `/v2/addresses/validate?${q}`);
    },

    // Ask Shippo to watch a tracking number so it sends track_updated webhooks (labels bought elsewhere).
    async registerTrack(carrier, trackingNumber, metadata) {
      return call('POST', '/tracks/', { carrier, tracking_number: trackingNumber, metadata: metadata || '' });
    },

    // The authoritative tracking record. Webhook bodies are only a hint to fetch this.
    async getTrack(carrier, trackingNumber) {
      return call('GET', `/tracks/${encodeURIComponent(carrier)}/${encodeURIComponent(trackingNumber)}`);
    },
  };
}
