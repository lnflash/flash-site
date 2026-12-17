// deploy/backup-orders.sh against temporary folders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../deploy/backup-orders.sh');
const run = (env) => spawnSync('sh', [SCRIPT], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
const ARCHIVE = /^orders-\d{8}-\d{4}\.tgz$/;

test('backup: one root-only archive of the data folder, old archives pruned, no order content printed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-backup-'));
  try {
    const data = path.join(root, 'data');
    const dest = path.join(root, 'backups', 'daily');
    fs.mkdirSync(path.join(data, 'orders'), { recursive: true });
    fs.writeFileSync(path.join(data, 'orders', 'FC1234.json'), JSON.stringify({ id: 'FC1234', address: { name: 'Ana Buyer' } }));
    fs.mkdirSync(dest, { recursive: true });
    const old = Date.now() / 1000 - 40 * 86400;
    const oldArchive = path.join(dest, 'orders-20200101-0317.tgz');
    const otherFile = path.join(dest, 'notes.txt');
    const outside = path.join(root, 'backups', 'orders-20200101-0317.tgz');
    for (const f of [oldArchive, otherFile, outside]) { fs.writeFileSync(f, 'x'); fs.utimesSync(f, old, old); }

    const r = run({ CARDS_ORDER_DATA: data, CARDS_ORDER_BACKUPS: dest });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(r.stdout + r.stderr).includes('Ana Buyer'));
    assert.equal(r.stdout.trim().split('\n').length, 1);
    const made = fs.readdirSync(dest).filter((f) => ARCHIVE.test(f));
    assert.equal(made.length, 1);
    assert.notEqual(made[0], 'orders-20200101-0317.tgz');
    assert.equal(fs.statSync(path.join(dest, made[0])).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(otherFile) && fs.existsSync(outside), 'only its own archives in its own folder are pruned');
    assert.deepEqual(fs.readdirSync(dest).filter((f) => f.startsWith('.')), [], 'no temp file left');
    const list = spawnSync('tar', ['-tzf', path.join(dest, made[0])], { encoding: 'utf8' }).stdout;
    assert.match(list, /data\/orders\/FC1234\.json/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('backup: a missing or empty data folder fails with one line and writes nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-order-backup-'));
  try {
    const dest = path.join(root, 'daily');
    const missing = run({ CARDS_ORDER_DATA: path.join(root, 'nope'), CARDS_ORDER_BACKUPS: dest });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /data folder .* is missing/);
    assert.equal(missing.stderr.trim().split('\n').length, 1);

    fs.mkdirSync(path.join(root, 'data'));
    const empty = run({ CARDS_ORDER_DATA: path.join(root, 'data'), CARDS_ORDER_BACKUPS: dest });
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /archive is empty/);
    assert.deepEqual(fs.existsSync(dest) ? fs.readdirSync(dest) : [], []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
