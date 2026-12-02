// One interface, three transports.
//   outbox   (test, the default): writes each email as a .eml file under DATA_DIR/outbox. Sends nothing.
//   sendgrid (live, the documented choice): SendGrid's v3 HTTP API (/v3/mail/send), as Flash sends its own email.
//   mailgun  (live, kept as the alternative): Mailgun's HTTP API.
// Every message gets Reply-To ORDER_EMAIL_REPLY_TO unless it names its own.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseMailbox } from './config.js';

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

// The v3 mail/send body for one message. text/plain must come before text/html. No click, open or
// subscription tracking, whatever the account's defaults say: links stay as written and no pixel is added.
export function sendgridBody(from, { to, subject, text, html, replyTo }) {
  const sender = parseMailbox(from);
  if (!sender) throw new Error('MAIL_FROM is not an address');
  const body = {
    personalizations: [{ to: [parseMailbox(to) || { email: to }] }],
    from: sender,
    subject,
    content: [{ type: 'text/plain', value: text }, ...(html ? [{ type: 'text/html', value: html }] : [])],
    tracking_settings: {
      click_tracking: { enable: false, enable_text: false },
      open_tracking: { enable: false },
      subscription_tracking: { enable: false },
    },
  };
  const rt = replyTo && parseMailbox(replyTo);
  if (rt) body.reply_to = rt;
  return body;
}

export function createMailer(cfg) {
  const m = cfg.mail;
  const withReplyTo = (msg) => ({ ...msg, replyTo: msg.replyTo || m.replyTo || '' });
  if (m.transport === 'outbox') {
    const dir = path.join(cfg.dataDir, 'outbox');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return {
      name: 'outbox',
      async send(msg) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = path.join(dir, `${stamp}-${crypto.randomBytes(3).toString('hex')}-${msg.subject.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.eml`);
        fs.writeFileSync(file, toEml(m.from, withReplyTo(msg)), { mode: 0o600 });
        return { id: path.basename(file) };
      },
    };
  }
  if (m.transport === 'sendgrid') {
    return {
      name: 'sendgrid',
      async send(msg) {
        if (!m.sendgridApiKey) throw new Error('SendGrid is not configured');
        const res = await fetch(`${m.sendgridApiUrl}/v3/mail/send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${m.sendgridApiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(sendgridBody(m.from, withReplyTo(msg))),
          signal: AbortSignal.timeout(10_000),
        });
        // 202 Accepted with an empty body; the message id comes back in a header.
        if (res.status !== 202 && !res.ok) throw new Error(`SendGrid answered HTTP ${res.status}`);
        return { id: res.headers.get('x-message-id') || null };
      },
    };
  }
  if (m.transport === 'mailgun') {
    return {
      name: 'mailgun',
      async send(msg) {
        const { to, subject, text, html, replyTo } = withReplyTo(msg);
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
