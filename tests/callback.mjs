// Checks the real Safaricom callback shape (success, underpayment, duplicate, late success after expiry).
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cb-'));
Object.assign(process.env, {
  DB_PATH: path.join(tmp, 't.db'), ADMIN_PASSWORD: 'test-admin-password', SESSION_SECRET: 'test-session-secret-123456',
  GATEWAY_KEY: 'test-gateway-key-1234567', CALLBACK_SECRET: 'test-callback-secret-12345',
  MPESA_MODE: 'mock', MOCK_DELAY_MS: '600000', // mock auto-complete effectively off; we send callbacks ourselves
});
const { buildServer } = await import('../src/server.js');
const { server, db } = buildServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, data: await r.json() }));
const get = (u) => fetch(base + u).then((r) => r.json());
const cbUrl = `/api/mpesa/callback/${process.env.CALLBACK_SECRET}`;
const stk = (id, code, extra = {}) => ({ Body: { stkCallback: { MerchantRequestID: 'm1', CheckoutRequestID: id, ResultCode: code, ResultDesc: code === 0 ? 'The service request is processed successfully.' : 'Request cancelled by user',
  ...(code === 0 ? { CallbackMetadata: { Item: [{ Name: 'Amount', Value: extra.amount ?? 10 }, { Name: 'MpesaReceiptNumber', Value: extra.receipt ?? 'QGH7XYZ123' }, { Name: 'TransactionDate', Value: 20261009214500 }, { Name: 'PhoneNumber', Value: 254712345678 }] } } : {}) } } });
const pkgs = (await get('/api/portal/packages')).packages;
const hour = pkgs.find((p) => p.minutes === 60);
const mac = (n) => `aa:bb:cc:00:00:0${n}`;
const order = async (n) => { const r = await post('/api/portal/pay', { mac: mac(n), phone: '0712345678', packageId: hour.id }); return { id: r.data.orderId, checkout: db.prepare('SELECT checkout_request_id c FROM orders WHERE id=?').get(r.data.orderId).c }; };

// success
let o = await order(1);
let r = await post(cbUrl, stk(o.checkout, 0));
assert.equal(r.status, 200); assert.equal(r.data.ResultCode, 0);
assert.equal((await get(`/api/portal/order/${o.id}`)).status, 'paid');
assert.equal(db.prepare('SELECT receipt FROM orders WHERE id=?').get(o.id).receipt, 'QGH7XYZ123');
console.log('  ok  real-format success callback marks paid and stores the receipt');

// duplicate delivery (Safaricom may retry) must not double-grant
await post(cbUrl, stk(o.checkout, 0));
assert.equal(db.prepare('SELECT COUNT(*) n FROM grants WHERE mac=?').get(mac(1)).n, 1);
console.log('  ok  duplicate callback does not create a second session');

// cancelled
o = await order(2);
await post(cbUrl, stk(o.checkout, 1032));
assert.equal((await get(`/api/portal/order/${o.id}`)).status, 'failed');
console.log('  ok  cancelled callback marks failed');

// underpaid
o = await order(3);
await post(cbUrl, stk(o.checkout, 0, { amount: 5, receipt: 'QGH7UNDER1' }));
assert.equal((await get(`/api/portal/order/${o.id}`)).status, 'underpaid');
assert.equal(db.prepare('SELECT COUNT(*) n FROM grants WHERE mac=?').get(mac(3)).n, 0);
console.log('  ok  underpayment gives no access');

// late success after we gave up
o = await order(4);
db.prepare(`UPDATE orders SET created_at = created_at - 400 WHERE id = ?`).run(o.id);
assert.equal((await get(`/api/portal/order/${o.id}`)).status, 'expired');
await post(cbUrl, stk(o.checkout, 0, { receipt: 'QGH7LATE001' }));
assert.equal((await get(`/api/portal/order/${o.id}`)).status, 'paid');
console.log('  ok  a late success after expiry still grants access');

server.close();
process.exit(0);
