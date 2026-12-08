import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const now = () => Math.floor(Date.now() / 1000);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS packages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  price INTEGER NOT NULL CHECK(price > 0),
  minutes INTEGER NOT NULL CHECK(minutes > 0),
  down_kbps INTEGER NOT NULL DEFAULT 0,
  up_kbps INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY,
  mac TEXT NOT NULL,
  phone TEXT NOT NULL,
  package_id INTEGER NOT NULL REFERENCES packages(id),
  package_name TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT,
  checkout_request_id TEXT UNIQUE,
  merchant_request_id TEXT,
  receipt TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  last_query_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_receipt ON orders(receipt) WHERE receipt IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_mac ON orders(mac, created_at);
CREATE INDEX IF NOT EXISTS orders_paid ON orders(status, paid_at);
CREATE TABLE IF NOT EXISTS vouchers(
  code TEXT PRIMARY KEY,
  package_id INTEGER NOT NULL REFERENCES packages(id),
  label TEXT,
  status TEXT NOT NULL DEFAULT 'unused',
  used_by_mac TEXT,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mac TEXT NOT NULL,
  package_name TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  down_kbps INTEGER NOT NULL,
  up_kbps INTEGER NOT NULL,
  source TEXT NOT NULL,
  ref TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  replace_existing INTEGER NOT NULL DEFAULT 0,
  auth_state TEXT NOT NULL DEFAULT 'queued',
  deauth_state TEXT NOT NULL DEFAULT 'none'
);
CREATE INDEX IF NOT EXISTS grants_mac ON grants(mac, expires_at);
CREATE INDEX IF NOT EXISTS grants_ref ON grants(ref);
`;

// Starter packages. Edit them in the admin dashboard.
const SEED = [
  ['30 minutes', 5, 30, 5000, 5000],
  ['1 hour', 10, 60, 5000, 5000],
  ['3 hours', 20, 180, 5000, 5000],
  ['24 hours', 50, 1440, 5000, 5000],
  ['7 days', 300, 10080, 5000, 5000],
];

const ADDITIONAL_SEED = [
  ['15 minutes', 3, 15, 5000, 5000, 0],
  ['2 hours', 15, 120, 5000, 5000, 2],
  ['6 hours', 35, 360, 5000, 5000, 3],
  ['3 days', 150, 4320, 5000, 5000, 4],
  ['30 days', 1000, 43200, 5000, 5000, 5],
];

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM packages').get();
  if (n === 0) {
    const ins = db.prepare('INSERT INTO packages(name, price, minutes, down_kbps, up_kbps, sort, created_at) VALUES (?,?,?,?,?,?,?)');
    SEED.forEach((p, i) => ins.run(...p, i, now()));
  }
  const addIfMissing = db.prepare('INSERT INTO packages(name, price, minutes, down_kbps, up_kbps, sort, created_at) SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM packages WHERE name = ?)');
  ADDITIONAL_SEED.forEach((p) => addIfMissing.run(...p.slice(0, 5), p[5], now(), p[0]));
  return db;
}

/** Run fn inside a transaction. Rolls back if fn throws. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * Give a device access. If the device still has time left, the new package's time
 * is added on top of the remaining time, and the old grant is closed out.
 * Must be called inside tx() by callers that need atomicity with other writes.
 */
export function createGrant(db, { mac, pkg, source, ref }) {
  const t = now();
  const live = db
    .prepare(`SELECT MAX(expires_at) AS e FROM grants WHERE mac = ? AND expires_at > ? AND deauth_state = 'none'`)
    .get(mac, t);
  const remainingMin = live && live.e ? Math.ceil((live.e - t) / 60) : 0;
  const minutes = pkg.minutes + remainingMin;
  const expires = t + minutes * 60;
  if (remainingMin > 0) {
    db.prepare(`UPDATE grants SET expires_at = ? WHERE mac = ? AND expires_at > ? AND deauth_state = 'none'`).run(t, mac, t);
  }
  const r = db
    .prepare(
      `INSERT INTO grants(mac, package_name, minutes, down_kbps, up_kbps, source, ref, created_at, expires_at, replace_existing)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(mac, pkg.name, minutes, pkg.down_kbps, pkg.up_kbps, source, ref || null, t, expires, remainingMin > 0 ? 1 : 0);
  return { id: Number(r.lastInsertRowid), minutes, expiresAt: expires };
}
