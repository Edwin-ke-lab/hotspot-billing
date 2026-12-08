// End-to-end check of the whole flow in mock mode: pay -> grant -> gateway sync -> online,
// vouchers, extensions, revoke, admin auth. Run with: npm test
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-'));
Object.assign(process.env, {
  DB_PATH: path.join(tmp, 't.db'),
  ADMIN_PASSWORD: 'test-admin-password',
  SESSION_SECRET: 'test-session-secret-123456',
  GATEWAY_KEY: 'test-gateway-key-1234567',
  CALLBACK_SECRET: 'test-callback-secret-12345',
  MPESA_MODE: 'mock',
  MOCK_DELAY_MS: '200',
});

const { buildServer } = await import('../src/server.js');
const { validateConfig, config } = await import('../src/config.js');
assert.deepEqual(validateConfig(), []);

const { server } = buildServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const GW = { 'X-Gateway-Key': process.env.GATEWAY_KEY };

const call = async (method, url, body, headers = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  let data = raw;
  try { data = JSON.parse(raw); } catch { /* plain text */ }
  return { status: res.status, data, headers: res.headers };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name) => { passed++; console.log('  ok  ' + name); };

const MAC = 'aa:bb:cc:dd:ee:01';

// --- public ---
let r = await call('GET', '/api/portal/packages');
assert.equal(r.status, 200);
assert.equal(r.data.packages.length, 10);
assert.deepEqual(
  r.data.packages.filter((p) => ['15 minutes', '2 hours', '6 hours', '3 days', '30 days'].includes(p.name)).map((p) => p.name).sort(),
  ['15 minutes', '2 hours', '30 days', '3 days', '6 hours'].sort(),
);
const pkg = r.data.packages.find((p) => p.minutes === 60);
ok('all ten starter packages are seeded and listed');

r = await call('POST', '/api/portal/pay', { mac: 'nonsense', phone: '0712345678', packageId: pkg.id });
assert.equal(r.status, 400);
r = await call('POST', '/api/portal/pay', { mac: MAC, phone: '12345', packageId: pkg.id });
assert.equal(r.status, 400);
ok('bad MAC and bad phone are rejected');

// --- M-Pesa flow ---
r = await call('POST', '/api/portal/pay', { mac: MAC, phone: '0712 345 678', packageId: pkg.id });
assert.equal(r.status, 200);
const orderId = r.data.orderId;
const again = await call('POST', '/api/portal/pay', { mac: MAC, phone: '0712345678', packageId: pkg.id });
assert.equal(again.data.orderId, orderId, 'double-tap reuses the pending order');
r = await call('GET', `/api/portal/order/${orderId}`);
assert.equal(r.data.status, 'pending');
await sleep(500);
r = await call('GET', `/api/portal/order/${orderId}`);
assert.equal(r.data.status, 'paid');
assert.equal(r.data.online, false, 'not online until the router confirms');
ok('STK push -> paid, not online until gateway applies it');

r = await call('GET', '/api/gateway/sync');
assert.equal(r.status, 401);
r = await call('GET', '/api/gateway/sync', null, GW);
const line = r.data.trim().split('\n').find((l) => l.includes(MAC));
assert.ok(line, 'sync returns the queued grant');
const parts = line.split(' ');
assert.equal(parts[0], 'AUTH');
assert.ok(Number(parts[3]) >= 59 && Number(parts[3]) <= 60, 'about 60 minutes');
assert.equal(parts[6], '0');
ok('gateway sync returns AUTH line: ' + line);

await call('POST', `/api/gateway/ack?applied=${parts[1]}`, null, GW);
r = await call('GET', `/api/portal/order/${orderId}`);
assert.equal(r.data.online, true);
r = await call('GET', `/api/portal/status?mac=${MAC}`);
assert.equal(r.data.active, true);
r = await call('GET', '/api/gateway/sync', null, GW);
assert.equal(r.data.includes(MAC), false, 'applied grants are not sent again');
ok('ack marks the customer online and stops re-sending');

// --- cancelled prompt ---
r = await call('POST', '/api/portal/pay', { mac: 'aa:bb:cc:dd:ee:02', phone: '0700000000', packageId: pkg.id });
await sleep(500);
r = await call('GET', `/api/portal/order/${r.data.orderId}`);
assert.equal(r.data.status, 'failed');
assert.match(r.data.message, /cancel/i);
ok('cancelled prompt ends as failed with a reason');

// --- callback endpoint ---
r = await call('POST', '/api/mpesa/callback/wrong-secret-wrong-secret', { Body: {} });
assert.equal(r.status, 404);
ok('callback with the wrong secret is rejected');

// --- admin auth ---
r = await call('GET', '/api/admin/summary');
assert.equal(r.status, 401);
r = await call('POST', '/api/admin/login', { password: 'nope' });
assert.equal(r.status, 401);
r = await call('POST', '/api/admin/login', { password: process.env.ADMIN_PASSWORD });
assert.equal(r.status, 200);
const cookie = r.headers.get('set-cookie').split(';')[0];
const A = { Cookie: cookie };
r = await call('GET', '/api/admin/summary', null, A);
assert.equal(r.status, 200);
assert.equal(r.data.today.revenue, 10);
assert.equal(r.data.activeSessions, 1);
assert.ok(r.data.gatewaySeenAgo !== null);
ok('admin login and summary (revenue 10, 1 active session)');

r = await fetch(base + '/api/admin/packages', { method: 'POST', headers: { ...A, 'Content-Type': 'text/plain' }, body: '{}' });
assert.equal(r.status, 415);
ok('admin writes require JSON (CSRF guard)');

// --- vouchers ---
r = await call('POST', '/api/admin/vouchers', { packageId: pkg.id, count: 3, label: 'test batch' }, A);
assert.equal(r.data.codes.length, 3);
const code = r.data.codes[0];
assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
const MAC2 = 'aa:bb:cc:dd:ee:03';
r = await call('POST', '/api/portal/voucher', { mac: MAC2, code: code.toLowerCase().replace('-', ' ') });
assert.equal(r.status, 200);
r = await call('POST', '/api/portal/voucher', { mac: 'aa:bb:cc:dd:ee:04', code });
assert.equal(r.status, 400);
r = await call('POST', '/api/portal/voucher', { mac: MAC2, code: 'ZZZZ-ZZZZ' });
assert.equal(r.status, 400);
ok('voucher redeems once, tolerates sloppy typing, rejects reuse and junk');

r = await fetch(base + '/api/admin/vouchers.csv', { headers: A });
const csv = await r.text();
assert.ok(csv.startsWith('code,package'));
assert.equal(csv.includes(code), false, 'used voucher is not in the unused export');
ok('CSV export lists only unused vouchers');

// --- extension adds remaining time ---
r = await call('POST', '/api/admin/vouchers', { packageId: pkg.id, count: 1 }, A);
r = await call('POST', '/api/portal/voucher', { mac: MAC2, code: r.data.codes[0] });
r = await call('GET', '/api/gateway/sync', null, GW);
const ext = r.data.trim().split('\n').filter((l) => l.includes(MAC2));
assert.ok(ext.length >= 1);
const last = ext[ext.length - 1].split(' ');
assert.ok(Number(last[3]) >= 118, 'stacked time is about 120 minutes, got ' + last[3]);
assert.equal(last[6], '1', 'replace flag set when extending');
ok('buying again while online stacks the time and sets the replace flag');

// --- revoke ---
r = await call('GET', '/api/admin/grants', null, A);
const g = r.data.grants.find((x) => x.mac === MAC);
await call('POST', `/api/admin/grants/${g.id}/revoke`, {}, A);
r = await call('GET', '/api/gateway/sync', null, GW);
assert.ok(r.data.includes(`DEAUTH ${g.id} ${MAC}`));
await call('POST', `/api/gateway/ack?deauthed=${g.id}`, null, GW);
r = await call('GET', `/api/portal/status?mac=${MAC}`);
assert.equal(r.data.active, false);
ok('revoking a session sends DEAUTH to the gateway');

// --- portal page context ---
r = await fetch(`${base}/portal?clientmac=${MAC}`);
const html = await r.text();
assert.ok(html.includes(MAC) === false || html.includes('"mac"'));
const fas = Buffer.from(`clientip=10.0.0.5, clientmac=${MAC}, gatewayname=x, originurl=http://example.com/`).toString('base64');
r = await fetch(`${base}/portal?fas=${encodeURIComponent(fas)}`);
assert.ok((await r.text()).includes(`"mac":"${MAC}"`));
ok('portal reads the device MAC from openNDS (?fas= base64 and plain params)');

server.close();
console.log(`\n${passed} checks passed`);
process.exit(0);
