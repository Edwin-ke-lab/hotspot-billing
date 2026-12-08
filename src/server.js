import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { openDb, now, tx, createGrant } from './db.js';
import * as mpesa from './mpesa.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const PUBLIC_DIR = path.join(config.root, 'public');
const readPublic = (f) => fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8');

// ---------- small helpers ----------

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function normalizeMac(v) {
  const m = String(v || '').trim().toLowerCase().replace(/-/g, ':');
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(m) ? m : null;
}

const VOUCHER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
function makeVoucherCode() {
  let s = '';
  for (let i = 0; i < 8; i++) s += VOUCHER_ALPHABET[crypto.randomInt(VOUCHER_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
function cleanVoucherInput(v) {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}

const intIn = (v, min, max, label) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number between ${min} and ${max}.`);
  return n;
};

// Kenya is UTC+3, no daylight saving.
const startOfDayEAT = (t) => Math.floor((t + 10800) / 86400) * 86400 - 10800;

// Simple in-memory rate limiter.
const buckets = new Map();
function limit(ip, key, max, windowSec) {
  const k = `${key}:${ip}`;
  const t = now();
  let b = buckets.get(k);
  if (!b || b.reset <= t) b = { count: 0, reset: t + windowSec };
  b.count++;
  buckets.set(k, b);
  if (b.count > max) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
}
setInterval(() => {
  const t = now();
  for (const [k, b] of buckets) if (b.reset <= t) buckets.delete(k);
}, 60_000).unref();

// ---------- admin session cookie ----------

const sign = (v) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('hex');
function makeAdminToken() {
  const exp = String(now() + 12 * 3600);
  return `${exp}.${sign(exp)}`;
}
function adminTokenValid(token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  return Boolean(exp && sig) && safeEqual(sig, sign(exp)) && Number(exp) > now();
}
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ---------- app ----------

export function buildServer() {
  const db = openDb(config.dbPath);
  let gatewaySeen = 0;

  // ----- payment result handling (shared by the M-Pesa callback, status polling and mock mode) -----
  function applyStkResult({ checkoutRequestId, resultCode, resultDesc, receipt, amount }) {
    const order = db.prepare('SELECT * FROM orders WHERE checkout_request_id = ?').get(checkoutRequestId);
    if (!order) return;
    // A late success still counts after we gave up waiting ('expired'), so the customer is never charged for nothing.
    if (order.status !== 'pending' && !(order.status === 'expired' && Number(resultCode) === 0)) return;

    if (Number(resultCode) !== 0) {
      db.prepare(`UPDATE orders SET status = 'failed', note = ? WHERE id = ?`).run(String(resultDesc || 'Payment was not completed').slice(0, 200), order.id);
      log('order failed', order.id, resultCode, resultDesc);
      return;
    }
    if (amount !== undefined && Number(amount) < order.amount) {
      db.prepare(`UPDATE orders SET status = 'underpaid', note = ?, receipt = ? WHERE id = ?`).run(`Paid ${amount}, expected ${order.amount}`, receipt || null, order.id);
      log('order underpaid', order.id, amount, order.amount);
      return;
    }
    try {
      tx(db, () => {
        db.prepare(`UPDATE orders SET status = 'paid', receipt = ?, paid_at = ?, note = NULL WHERE id = ?`).run(receipt || null, now(), order.id);
        const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(order.package_id);
        createGrant(db, { mac: order.mac, pkg: { ...pkg, name: order.package_name }, source: 'mpesa', ref: order.id });
      });
      log('order paid', order.id, receipt || '(no receipt)', order.amount);
    } catch (e) {
      log('could not record payment', order.id, e.message); // e.g. duplicate receipt
    }
  }

  // ----- routes -----
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const re = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, '(?<$1>[^/]+)') + '$');
    routes.push({ method, re, handler, ...opts });
  };

  const json = (res, status, obj, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(obj));
  };
  const text = (res, status, body, type = 'text/plain; charset=utf-8', headers = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  };

  // --- public pages ---
  route('GET', '/', ({ res }) => {
    res.writeHead(302, { Location: '/admin' });
    res.end();
  });
  route('GET', '/health', ({ res }) => json(res, 200, { ok: true }));
  route('GET', '/admin', ({ res }) => text(res, 200, readPublic('admin.html'), 'text/html; charset=utf-8'));

  route('GET', '/portal', ({ res, url }) => {
    // openNDS sends the visitor here. With fas_secure_enabled=1 the details arrive base64-encoded in ?fas=
    const p = {};
    const fas = url.searchParams.get('fas');
    if (fas) {
      try {
        const decoded = Buffer.from(fas.replace(/ /g, '+'), 'base64').toString('utf8');
        for (const part of decoded.split(', ')) {
          const i = part.indexOf('=');
          if (i > 0) p[part.slice(0, i).trim()] = part.slice(i + 1).trim();
        }
      } catch {
        /* fall through to plain params */
      }
    }
    for (const [k, v] of url.searchParams) if (k !== 'fas' && !(k in p)) p[k] = v;
    const mac = normalizeMac(p.clientmac || (config.mpesa.mode === 'mock' ? p.mac : ''));
    const ctx = { mac, originUrl: /^https?:\/\//.test(p.originurl || '') ? p.originurl : '', business: config.businessName, support: config.supportPhone, mock: config.mpesa.mode === 'mock' };
    const html = readPublic('portal.html').replace('/*__CTX__*/null', JSON.stringify(ctx).replace(/</g, '\\u003c'));
    text(res, 200, html, 'text/html; charset=utf-8');
  });

  // --- portal API ---
  route('GET', '/api/portal/packages', ({ res }) => {
    const rows = db.prepare('SELECT id, name, price, minutes, down_kbps, up_kbps FROM packages WHERE active = 1 ORDER BY sort, price').all();
    json(res, 200, { packages: rows });
  });

  route('GET', '/api/portal/status', ({ res, url }) => {
    const mac = normalizeMac(url.searchParams.get('mac'));
    if (!mac) return json(res, 200, { active: false });
    const g = db.prepare(`SELECT * FROM grants WHERE mac = ? AND expires_at > ? AND deauth_state = 'none' ORDER BY expires_at DESC LIMIT 1`).get(mac, now());
    json(res, 200, g ? { active: true, expiresAt: g.expires_at, online: g.auth_state === 'applied' } : { active: false });
  });

  route('POST', '/api/portal/pay', async ({ res, body, ip }) => {
    limit(ip, 'pay', 10, 60);
    const mac = normalizeMac(body.mac);
    const phone = mpesa.normalizePhone(body.phone);
    const pkg = db.prepare('SELECT * FROM packages WHERE id = ? AND active = 1').get(Number(body.packageId));
    if (!mac) throw new HttpError(400, 'We could not detect your device. Disconnect from the wifi, reconnect, and try again.');
    if (!phone) throw new HttpError(400, 'Enter your M-Pesa number, for example 0712 345 678.');
    if (!pkg) throw new HttpError(404, 'That package is no longer available. Pick another one.');

    const dup = db.prepare(`SELECT id FROM orders WHERE mac = ? AND phone = ? AND package_id = ? AND status = 'pending' AND created_at > ? LIMIT 1`).get(mac, phone, pkg.id, now() - 60);
    if (dup) return json(res, 200, { orderId: dup.id });

    const id = crypto.randomBytes(9).toString('hex');
    db.prepare(`INSERT INTO orders(id, mac, phone, package_id, package_name, amount, created_at) VALUES (?,?,?,?,?,?,?)`).run(id, mac, phone, pkg.id, pkg.name, pkg.price, now());
    try {
      const r = await mpesa.stkPush({ phone, amount: pkg.price, reference: 'WIFI', description: 'WiFi access' });
      db.prepare('UPDATE orders SET checkout_request_id = ?, merchant_request_id = ? WHERE id = ?').run(r.checkoutRequestId, r.merchantRequestId, id);
      if (config.mpesa.mode === 'mock') {
        // Pretend the customer enters their PIN. Numbers ending in 0000 simulate a cancelled prompt.
        const ok = !phone.endsWith('0000');
        setTimeout(() => applyStkResult(ok
          ? { checkoutRequestId: r.checkoutRequestId, resultCode: 0, receipt: 'MOCK' + crypto.randomBytes(4).toString('hex').toUpperCase(), amount: pkg.price }
          : { checkoutRequestId: r.checkoutRequestId, resultCode: 1032, resultDesc: 'Request cancelled by user' }), config.mockDelayMs).unref();
      }
    } catch (e) {
      db.prepare(`UPDATE orders SET status = 'failed', note = ? WHERE id = ?`).run(e.message.slice(0, 200), id);
      log('stk push failed', id, e.message);
      throw new HttpError(502, 'We could not send the M-Pesa prompt. Check the number and try again in a moment.');
    }
    json(res, 200, { orderId: id });
  });

  route('GET', '/api/portal/order/:id', async ({ res, params }) => {
    let o = db.prepare('SELECT * FROM orders WHERE id = ?').get(params.id);
    if (!o) throw new HttpError(404, 'Order not found.');
    const t = now();

    // Backup for a missing callback: ask Safaricom directly.
    if (o.status === 'pending' && o.checkout_request_id && config.mpesa.mode !== 'mock' && t - o.created_at >= 15 && t - o.last_query_at >= 10) {
      db.prepare('UPDATE orders SET last_query_at = ? WHERE id = ?').run(t, o.id);
      try {
        const q = await mpesa.stkQuery(o.checkout_request_id);
        if (q.state !== 'pending') applyStkResult({ checkoutRequestId: o.checkout_request_id, resultCode: q.state === 'paid' ? 0 : q.code || 1, resultDesc: q.desc });
      } catch (e) {
        log('stk query failed', o.id, e.message);
      }
      o = db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id);
    }
    if (o.status === 'pending' && t - o.created_at > 180) {
      db.prepare(`UPDATE orders SET status = 'expired', note = 'No response to the M-Pesa prompt' WHERE id = ?`).run(o.id);
      o.status = 'expired';
    }

    const out = { status: o.status, message: o.status === 'paid' ? null : o.note };
    if (o.status === 'paid') {
      const g = db.prepare(`SELECT * FROM grants WHERE source = 'mpesa' AND ref = ?`).get(o.id);
      out.online = Boolean(g) && g.auth_state === 'applied';
      out.expiresAt = g ? g.expires_at : null;
      out.gatewayOnline = t - gatewaySeen < 30;
    }
    json(res, 200, out);
  });

  route('POST', '/api/portal/voucher', ({ res, body, ip }) => {
    limit(ip, 'voucher', 8, 60);
    const mac = normalizeMac(body.mac);
    if (!mac) throw new HttpError(400, 'We could not detect your device. Disconnect from the wifi, reconnect, and try again.');
    const code = cleanVoucherInput(body.code);
    const result = tx(db, () => {
      const v = code && db.prepare('SELECT * FROM vouchers WHERE code = ?').get(code);
      if (!v || v.status !== 'unused') return null;
      const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(v.package_id);
      db.prepare(`UPDATE vouchers SET status = 'used', used_by_mac = ?, used_at = ? WHERE code = ?`).run(mac, now(), code);
      return createGrant(db, { mac, pkg, source: 'voucher', ref: code });
    });
    if (!result) throw new HttpError(400, 'That code is not valid or has already been used.');
    log('voucher redeemed', code, mac);
    json(res, 200, { ok: true, expiresAt: result.expiresAt });
  });

  // --- Safaricom callback ---
  route('POST', '/api/mpesa/callback/:secret', ({ res, params, body }) => {
    if (!safeEqual(params.secret, config.callbackSecret)) throw new HttpError(404, 'Not found');
    const cb = body && body.Body && body.Body.stkCallback;
    if (cb && cb.CheckoutRequestID) {
      const items = {};
      for (const i of (cb.CallbackMetadata && cb.CallbackMetadata.Item) || []) items[i.Name] = i.Value;
      applyStkResult({ checkoutRequestId: cb.CheckoutRequestID, resultCode: cb.ResultCode, resultDesc: cb.ResultDesc, receipt: items.MpesaReceiptNumber, amount: items.Amount });
    }
    json(res, 200, { ResultCode: 0, ResultDesc: 'Accepted' });
  });

  // --- gateway (router agent) ---
  const gatewayAuth = (req) => {
    if (!safeEqual(req.headers['x-gateway-key'] || '', config.gatewayKey)) throw new HttpError(401, 'Bad gateway key');
    gatewaySeen = now();
  };

  // Plain-text lines so a tiny shell script on the router can read them:
  //   AUTH <grantId> <mac> <minutes> <upKbps> <downKbps> <replace 0|1>
  //   DEAUTH <grantId> <mac>
  route('GET', '/api/gateway/sync', ({ req, res }) => {
    gatewayAuth(req);
    const t = now();
    const lines = [];
    for (const g of db.prepare(`SELECT * FROM grants WHERE auth_state = 'queued' AND deauth_state = 'none' AND expires_at > ? ORDER BY id LIMIT 50`).all(t)) {
      lines.push(`AUTH ${g.id} ${g.mac} ${Math.max(1, Math.ceil((g.expires_at - t) / 60))} ${g.up_kbps} ${g.down_kbps} ${g.replace_existing}`);
    }
    for (const g of db.prepare(`SELECT * FROM grants WHERE deauth_state = 'queued' ORDER BY id LIMIT 50`).all()) {
      lines.push(`DEAUTH ${g.id} ${g.mac}`);
    }
    text(res, 200, lines.length ? lines.join('\n') + '\n' : '');
  });

  route('POST', '/api/gateway/ack', ({ req, res, url }) => {
    gatewayAuth(req);
    const ids = (k) => (url.searchParams.get(k) || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const applied = db.prepare(`UPDATE grants SET auth_state = 'applied' WHERE id = ?`);
    const deauthed = db.prepare(`UPDATE grants SET deauth_state = 'done' WHERE id = ?`);
    for (const id of ids('applied')) applied.run(id);
    for (const id of ids('deauthed')) deauthed.run(id);
    json(res, 200, { ok: true });
  });

  // --- admin API ---
  const admin = { admin: true };

  route('POST', '/api/admin/login', ({ res, body, ip }) => {
    limit(ip, 'login', 6, 900);
    if (!safeEqual(String(body.password || ''), config.adminPassword)) throw new HttpError(401, 'Wrong password.');
    const secure = config.baseUrl.startsWith('https://') ? '; Secure' : '';
    json(res, 200, { ok: true }, { 'Set-Cookie': `wb_admin=${makeAdminToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
  });
  route('POST', '/api/admin/logout', ({ res }) => json(res, 200, { ok: true }, { 'Set-Cookie': 'wb_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }));
  route('GET', '/api/admin/me', ({ res }) => json(res, 200, { ok: true }), admin);

  route('GET', '/api/admin/summary', ({ res }) => {
    const t = now();
    const today = startOfDayEAT(t);
    const rev = (from, to) => db.prepare(`SELECT COALESCE(SUM(amount),0) AS s, COUNT(*) AS n FROM orders WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?`).get(from, to);
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const from = today - i * 86400;
      const r = rev(from, from + 86400);
      days.push({ from, revenue: r.s, orders: r.n });
    }
    const voucherToday = db.prepare(`SELECT COALESCE(SUM(p.price),0) AS s, COUNT(*) AS n FROM vouchers v JOIN packages p ON p.id = v.package_id WHERE v.status = 'used' AND v.used_at >= ?`).get(today);
    const active = db.prepare(`SELECT COUNT(*) AS n FROM grants WHERE expires_at > ? AND deauth_state = 'none'`).get(t).n;
    const pending = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE status = 'pending'`).get().n;
    json(res, 200, {
      mode: config.mpesa.mode,
      today: days[6],
      week: days.reduce((s, d) => s + d.revenue, 0),
      days,
      voucherToday: { value: voucherToday.s, count: voucherToday.n },
      activeSessions: active,
      pendingOrders: pending,
      gatewaySeenAgo: gatewaySeen ? t - gatewaySeen : null,
    });
  }, admin);

  const readPackage = (b) => ({
    name: String(b.name || '').trim().slice(0, 40) || (() => { throw new HttpError(400, 'Give the package a name.'); })(),
    price: intIn(b.price, 1, 150000, 'Price'),
    minutes: intIn(b.minutes, 1, 525600, 'Duration in minutes'),
    down_kbps: intIn(b.down_kbps ?? 0, 0, 1000000, 'Download speed'),
    up_kbps: intIn(b.up_kbps ?? 0, 0, 1000000, 'Upload speed'),
    sort: intIn(b.sort ?? 0, 0, 1000, 'Order'),
  });

  route('GET', '/api/admin/packages', ({ res }) => json(res, 200, { packages: db.prepare('SELECT * FROM packages ORDER BY active DESC, sort, price').all() }), admin);
  route('POST', '/api/admin/packages', ({ res, body }) => {
    const p = readPackage(body);
    const r = db.prepare('INSERT INTO packages(name, price, minutes, down_kbps, up_kbps, sort, created_at) VALUES (?,?,?,?,?,?,?)').run(p.name, p.price, p.minutes, p.down_kbps, p.up_kbps, p.sort, now());
    json(res, 200, { id: Number(r.lastInsertRowid) });
  }, admin);
  route('PUT', '/api/admin/packages/:id', ({ res, params, body }) => {
    const p = readPackage(body);
    const r = db.prepare('UPDATE packages SET name=?, price=?, minutes=?, down_kbps=?, up_kbps=?, sort=?, active=? WHERE id=?').run(p.name, p.price, p.minutes, p.down_kbps, p.up_kbps, p.sort, body.active ? 1 : 0, Number(params.id));
    if (!r.changes) throw new HttpError(404, 'Package not found.');
    json(res, 200, { ok: true });
  }, admin);

  route('GET', '/api/admin/orders', ({ res, url }) => {
    const status = url.searchParams.get('status');
    const rows = status
      ? db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(status)
      : db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200').all();
    json(res, 200, { orders: rows });
  }, admin);

  route('GET', '/api/admin/grants', ({ res }) => {
    const t = now();
    const rows = db.prepare(`SELECT * FROM grants ORDER BY (expires_at > ? AND deauth_state = 'none') DESC, id DESC LIMIT 200`).all(t);
    json(res, 200, { now: t, grants: rows });
  }, admin);
  route('POST', '/api/admin/grants/:id/revoke', ({ res, params }) => {
    const g = db.prepare('SELECT * FROM grants WHERE id = ?').get(Number(params.id));
    if (!g) throw new HttpError(404, 'Session not found.');
    if (g.deauth_state === 'none') {
      // If the router never applied it, there is nothing to undo there.
      db.prepare('UPDATE grants SET deauth_state = ?, expires_at = ? WHERE id = ?').run(g.auth_state === 'queued' ? 'done' : 'queued', Math.min(g.expires_at, now()), g.id);
    }
    json(res, 200, { ok: true });
  }, admin);

  route('POST', '/api/admin/vouchers', ({ res, body }) => {
    const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(Number(body.packageId));
    if (!pkg) throw new HttpError(400, 'Pick a package.');
    const count = intIn(body.count, 1, 500, 'Number of vouchers');
    const label = String(body.label || '').trim().slice(0, 40);
    const codes = [];
    tx(db, () => {
      const ins = db.prepare('INSERT OR IGNORE INTO vouchers(code, package_id, label, created_at) VALUES (?,?,?,?)');
      while (codes.length < count) {
        const c = makeVoucherCode();
        if (ins.run(c, pkg.id, label || null, now()).changes) codes.push(c);
      }
    });
    json(res, 200, { codes, package: pkg.name, price: pkg.price });
  }, admin);
  route('GET', '/api/admin/vouchers', ({ res, url }) => {
    const status = url.searchParams.get('status') === 'used' ? 'used' : 'unused';
    const rows = db.prepare(`SELECT v.*, p.name AS package_name, p.price FROM vouchers v JOIN packages p ON p.id = v.package_id WHERE v.status = ? ORDER BY COALESCE(v.used_at, v.created_at) DESC LIMIT 300`).all(status);
    json(res, 200, { vouchers: rows });
  }, admin);
  route('GET', '/api/admin/vouchers.csv', ({ res }) => {
    const rows = db.prepare(`SELECT v.code, p.name, p.price, v.label FROM vouchers v JOIN packages p ON p.id = v.package_id WHERE v.status = 'unused' ORDER BY v.created_at DESC, v.code`).all();
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const csv = ['code,package,price_kes,label', ...rows.map((r) => [r.code, q(r.name), r.price, q(r.label)].join(','))].join('\n') + '\n';
    text(res, 200, csv, 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="unused-vouchers.csv"' });
  }, admin);

  // ----- request pipeline -----
  const clientIp = (req) => {
    if (config.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
    return req.socket.remoteAddress || 'unknown';
  };

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 20_000) throw new HttpError(413, 'Request too large.');
      chunks.push(c);
    }
    if (!size) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'Invalid JSON.');
    }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) throw new HttpError(404, 'Not found');
      const params = url.pathname.match(r.re).groups || {};

      if (r.admin && !adminTokenValid(parseCookies(req.headers.cookie).wb_admin)) throw new HttpError(401, 'Please sign in.');
      let body = {};
      if (req.method !== 'GET') {
        const ct = String(req.headers['content-type'] || '');
        // Requiring JSON blocks cross-site form posts (CSRF) on top of SameSite=Strict.
        if (r.admin && !ct.includes('application/json')) throw new HttpError(415, 'JSON required.');
        body = await readBody(req);
      }
      await r.handler({ req, res, url, params, body, ip: clientIp(req) });
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      log('error', req.method, req.url, e.stack || e);
      json(res, 500, { error: 'Something went wrong on our side. Try again.' });
    }
  });

  return { server, db };
}
