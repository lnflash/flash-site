// Turn an order and its Shippo tracking history into the six steps the buyer sees.
// Shippo statuses: PRE_TRANSIT, TRANSIT, DELIVERED, RETURNED, FAILURE, UNKNOWN.
// Substatus codes used here: package_accepted, out_for_delivery (docs: tracking event definitions).

export const STEPS = [
  { key: 'paid', label: 'Order placed' },
  { key: 'label', label: 'Label created' },
  { key: 'dropped_off', label: 'Shipped' },
  { key: 'in_transit', label: 'In transit' },
  { key: 'out_for_delivery', label: 'Out for delivery' },
  { key: 'delivered', label: 'Delivered' },
];

const PROBLEM = new Set(['RETURNED', 'FAILURE']);

function eventDate(e) {
  return e.status_date || e.object_created || null;
}
function sub(e) {
  return e.substatus?.code || '';
}

// Only the fields the page needs, so the full carrier record never reaches the buyer.
export function slimEvent(e) {
  const loc = e.location || {};
  const where = [loc.city, loc.state, loc.country].filter(Boolean).join(', ');
  return { status: e.status, substatus: sub(e), date: eventDate(e), where, text: (e.status_details || '').slice(0, 160) };
}

export function buildSteps(order) {
  const dates = {};
  if (order.paidAt) dates.paid = order.paidAt;
  if (order.shipment?.labelAt) dates.label = order.shipment.labelAt;

  const events = [...(order.tracking?.events || [])]
    .filter((e) => e.date)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  let dropEvent = null;
  for (const e of events) {
    if (e.status === 'PRE_TRANSIT' && !dates.label) dates.label = e.date;
    if (e.status === 'TRANSIT') {
      if (!dropEvent) {
        dropEvent = e;
        dates.dropped_off = e.date;
        if (e.substatus && !['package_accepted', 'information_received', 'out_for_delivery'].includes(e.substatus)) {
          dates.in_transit = e.date;
        }
      } else if (e.substatus !== 'out_for_delivery' && !dates.in_transit) {
        dates.in_transit = e.date;
      }
      if (e.substatus === 'out_for_delivery' && !dates.out_for_delivery) dates.out_for_delivery = e.date;
    }
    if (e.status === 'DELIVERED' && !dates.delivered) dates.delivered = e.date;
  }

  // Marked by hand on the admin page when the parcel was handed over, before (or without) a carrier scan.
  const handed = order.shipment?.droppedOffAt;
  if (handed && (!dates.dropped_off || handed < dates.dropped_off)) dates.dropped_off = handed;

  // A later step means every earlier one happened, even when the carrier sent no event for it.
  let lastDone = -1;
  STEPS.forEach((s, i) => { if (dates[s.key]) lastDone = i; });
  const latest = events.at(-1);
  // Shippo's current status decides whether there is a problem; history order by date is not reliable
  // (Shippo's own test record for SHIPPO_DELIVERED has a FAILURE event dated after the delivery).
  const now = order.tracking?.current || latest;
  const problem = now && PROBLEM.has(now.status) && !dates.delivered ? { status: now.status, text: now.text, date: now.date } : null;

  return {
    steps: STEPS.map((s, i) => ({
      key: s.key,
      label: s.label,
      done: i <= lastDone,
      current: i === lastDone,
      date: dates[s.key] || null,
    })),
    lastUpdate: latest ? { date: latest.date, where: latest.where, text: latest.text } : null,
    problem,
  };
}
