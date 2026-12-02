// One interface, two transports.
//   outbox  (test, the default): writes each email as a .eml file under DATA_DIR/outbox. Sends nothing.
//   mailgun (live): Mailgun's HTTP API. Not used in test.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// A plain RFC 5322 message: text only, or multipart/alternative when there is an HTML part.
export function toEml(from, { to, subject, text, html, replyTo }) {
  const head = [`From: ${from}`, `To: ${to}`, ...(replyTo ? [`Reply-To: ${replyTo}`] : []), `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0'];
  if (!html) return [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', text, ''].join('\r\n');
  const b = 'fc-' + crypto.randomBytes(8).toString('hex');
  return [...head, `Content-Type: multipart/alternative; boundary="${b}"`, '',
    `--${b}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', text, '',
    `--${b}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', html, '',
    `--${b}--`, ''].join('\r\n');
}

export function createMailer(cfg) {
  const m = cfg.mail;
  if (m.transport === 'outbox') {
    const dir = path.join(cfg.dataDir, 'outbox');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return {
      name: 'outbox',
      async send(msg) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = path.join(dir, `${stamp}-${crypto.randomBytes(3).toString('hex')}-${msg.subject.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.eml`);
        fs.writeFileSync(file, toEml(m.from, msg), { mode: 0o600 });
        return { id: path.basename(file) };
      },
    };
  }
  if (m.transport === 'mailgun') {
    return {
      name: 'mailgun',
      async send({ to, subject, text, html, replyTo }) {
        if (!m.mailgunDomain || !m.mailgunApiKey) throw new Error('Mailgun is not configured');
        const body = new URLSearchParams({ from: m.from, to, subject, text });
        if (html) body.set('html', html);
        if (replyTo) body.set('h:Reply-To', replyTo);
        // No open or click tracking, whatever the Mailgun domain's defaults say.
        body.set('o:tracking', 'no');
        body.set('o:tracking-opens', 'no');
        body.set('o:tracking-clicks', 'no');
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
