// One interface, two transports.
//   outbox  (test, the default): writes each email as a .eml file under DATA_DIR/outbox. Sends nothing.
//   mailgun (live): Mailgun's HTTP API. Not used in test.
import fs from 'node:fs';
import path from 'node:path';

export function createMailer(cfg) {
  const m = cfg.mail;
  if (m.transport === 'outbox') {
    const dir = path.join(cfg.dataDir, 'outbox');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return {
      name: 'outbox',
      async send({ to, subject, text }) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = path.join(dir, `${stamp}-${subject.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.eml`);
        const eml = [`From: ${m.from}`, `To: ${to}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`,
          'Content-Type: text/plain; charset=utf-8', '', text, ''].join('\r\n');
        fs.writeFileSync(file, eml, { mode: 0o600 });
        return { id: path.basename(file) };
      },
    };
  }
  if (m.transport === 'mailgun') {
    return {
      name: 'mailgun',
      async send({ to, subject, text }) {
        if (!m.mailgunDomain || !m.mailgunApiKey) throw new Error('Mailgun is not configured');
        const body = new URLSearchParams({ from: m.from, to, subject, text });
        const res = await fetch(`${m.mailgunApiUrl}/v3/${m.mailgunDomain}/messages`, {
          method: 'POST',
          headers: { Authorization: 'Basic ' + Buffer.from(`api:${m.mailgunApiKey}`).toString('base64') },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`Mailgun answered HTTP ${res.status}`);
        return res.json();
      },
    };
  }
  throw new Error(`unknown MAIL_TRANSPORT ${m.transport}`);
}
