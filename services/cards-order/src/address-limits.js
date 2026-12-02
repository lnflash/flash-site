// Caps on Shippo address checks, which are paid calls in live. Two counts, both of real Shippo calls only
// (answers from the cache cost nothing and are not counted):
//   per IP per hour  ADDRESS_CHECK_PER_IP_HOUR, in memory (a restart forgets it, which only ever allows more)
//   per UTC day      ADDRESS_CHECK_DAILY_CAP, for the whole service, kept in DATA_DIR/address-checks.json
// take(ip) says whether one more call may go out and counts it if so. At a cap the caller skips the check
// and lets the order go on. Logs carry counts only, never an IP or an address.
import fs from 'node:fs';
import path from 'node:path';

const HOUR_MS = 3600_000;

export function createAddressLimits({ dataDir, perIpHour, dailyCap, log = () => {}, now = () => Date.now() }) {
  const file = path.join(dataDir, 'address-checks.json');
  const perIp = new Map();
  const today = () => new Date(now()).toISOString().slice(0, 10);

  let day = { day: today(), count: 0, capLogged: false };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.day === day.day && Number.isInteger(saved.count) && saved.count >= 0) day.count = saved.count;
  } catch { /* no file yet, or unreadable: start the day at zero */ }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ day: day.day, count: day.count }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      log('address check count not saved', { error: e.code || 'write failed' });
    }
  }

  function take(ip) {
    const d = today();
    if (day.day !== d) day = { day: d, count: 0, capLogged: false };
    if (day.count >= dailyCap) {
      if (!day.capLogged) { day.capLogged = true; log('address check daily cap reached', { count: day.count, cap: dailyCap }); }
      return { ok: false, reason: 'daily' };
    }
    const t = now();
    let h = perIp.get(ip);
    if (!h || t - h.start >= HOUR_MS) { h = { n: 0, start: t, capLogged: false }; perIp.set(ip, h); }
    if (h.n >= perIpHour) {
      if (!h.capLogged) { h.capLogged = true; log('address check hourly cap reached for one IP', { count: h.n, cap: perIpHour }); }
      return { ok: false, reason: 'ip' };
    }
    h.n += 1;
    day.count += 1;
    if (perIp.size > 10_000) for (const [k, v] of perIp) if (t - v.start >= HOUR_MS) perIp.delete(k);
    if (perIp.size > 20_000) perIp.clear(); // the daily cap still holds
    save();
    return { ok: true, today: day.count };
  }

  return { take, count: () => (day.day === today() ? day.count : 0) };
}
