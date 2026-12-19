// Orders as one JSON file each under DATA_DIR/orders. Writes go to a temp file and are renamed,
// so a crash never leaves half an order. Fine for tens of orders a day on one server.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

// 16 characters from a 31-letter alphabet: about 79 bits, so an order link cannot be guessed.
export function newOrderId() {
  // Rejection sampling: only bytes below a multiple of the alphabet size, so every letter is equally likely.
  const limit = 256 - (256 % ID_ALPHABET.length);
  let id = '';
  while (id.length < 16) {
    for (const b of crypto.randomBytes(32)) {
      if (b < limit) id += ID_ALPHABET[b % ID_ALPHABET.length];
      if (id.length === 16) break;
    }
  }
  return id;
}

export function isOrderId(id) {
  return typeof id === 'string' && /^[a-hj-km-np-z2-9]{16}$/.test(id);
}

// The pages show an order number in capitals, and people retype it into a link that way. Ids are stored in
// lowercase, so fold what a public link carries; '' when it is not an order id at all.
export function orderIdFrom(s) {
  const raw = String(s ?? '').trim();
  if (!/^[A-Za-z0-9]{16}$/.test(raw)) return ''; // ASCII only: toLowerCase also folds look-alikes such as the Kelvin sign
  const id = raw.toLowerCase();
  return isOrderId(id) ? id : '';
}

export function createStore(dataDir) {
  const dir = path.join(dataDir, 'orders');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (id) => path.join(dir, `${id}.json`);
  const locks = new Map();

  return {
    get(id) {
      if (!isOrderId(id)) return null;
      try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch { return null; }
    },
    put(order) {
      order.updatedAt = new Date().toISOString();
      const tmp = `${file(order.id)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(order, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file(order.id));
      return order;
    },
    list() {
      return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; }
      }).filter(Boolean).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },
    findByTracking(trackingNumber) {
      return this.list().find((o) => o.shipment?.trackingNumber === trackingNumber) || null;
    },
    // Run fn(order) for one order at a time, so a poll and a webhook never overwrite each other.
    async update(id, fn) {
      const prev = locks.get(id) || Promise.resolve();
      let release;
      const mine = new Promise((r) => (release = r));
      const chain = prev.then(() => mine);
      locks.set(id, chain);
      await prev;
      try {
        const order = this.get(id);
        if (!order) return null;
        const out = await fn(order);
        if (out !== false) this.put(order);
        return order;
      } finally {
        release();
        if (locks.get(id) === chain) locks.delete(id);
      }
    },
  };
}
