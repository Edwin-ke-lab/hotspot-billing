import crypto from 'node:crypto';
import { config } from './config.js';

const HOSTS = { sandbox: 'https://sandbox.safaricom.co.ke', live: 'https://api.safaricom.co.ke' };
let tokenCache = { token: null, expiresAt: 0 };

/** Accepts 07xx, 01xx, 7xx, 254xx, +254xx. Returns 2547XXXXXXXX / 2541XXXXXXXX or null. */
export function normalizePhone(input) {
  let p = String(input || '').replace(/[\s\-()]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (/^0[17]\d{8}$/.test(p)) p = '254' + p.slice(1);
  else if (/^[17]\d{8}$/.test(p)) p = '254' + p;
  return /^254[17]\d{8}$/.test(p) ? p : null;
}

// Daraja wants YYYYMMDDHHmmss. Kenya is UTC+3 all year.
function timestamp() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace(/\D/g, '').slice(0, 14);
}

function host() {
  return HOSTS[config.mpesa.mode];
}

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) return tokenCache.token;
  const auth = Buffer.from(`${config.mpesa.consumerKey}:${config.mpesa.consumerSecret}`).toString('base64');
  const res = await fetch(`${host()}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`M-Pesa auth failed (HTTP ${res.status}). Check your consumer key and secret.`);
  const data = await res.json();
  tokenCache = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3599) * 1000 };
  return tokenCache.token;
}

function passwordFor(ts) {
  return Buffer.from(`${config.mpesa.shortcode}${config.mpesa.passkey}${ts}`).toString('base64');
}

/** Sends the payment prompt to the customer's phone. */
export async function stkPush({ phone, amount, reference, description }) {
  if (config.mpesa.mode === 'mock') {
    const id = crypto.randomBytes(5).toString('hex');
    return { merchantRequestId: `MOCK-M-${id}`, checkoutRequestId: `ws_CO_MOCK_${id}` };
  }
  const ts = timestamp();
  const body = {
    BusinessShortCode: config.mpesa.shortcode,
    Password: passwordFor(ts),
    Timestamp: ts,
    TransactionType: config.mpesa.transactionType,
    Amount: amount,
    PartyA: phone,
    PartyB: config.mpesa.partyB,
    PhoneNumber: phone,
    CallBackURL: `${config.baseUrl}/api/mpesa/callback/${config.callbackSecret}`,
    AccountReference: String(reference).slice(0, 12),
    TransactionDesc: String(description).slice(0, 13),
  };
  const res = await fetch(`${host()}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (data.ResponseCode !== '0') {
    const msg = data.CustomerMessage || data.errorMessage || data.ResponseDescription || `HTTP ${res.status}`;
    throw new Error(`M-Pesa rejected the request: ${msg}`);
  }
  return { merchantRequestId: data.MerchantRequestID, checkoutRequestId: data.CheckoutRequestID };
}

/**
 * Asks Safaricom what happened to a payment prompt. Used as a backup when the callback is late.
 * Returns { state: 'paid' | 'failed' | 'pending', desc }.
 */
export async function stkQuery(checkoutRequestId) {
  if (config.mpesa.mode === 'mock') return { state: 'pending', desc: 'mock' };
  const ts = timestamp();
  const res = await fetch(`${host()}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: config.mpesa.shortcode,
      Password: passwordFor(ts),
      Timestamp: ts,
      CheckoutRequestID: checkoutRequestId,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  // While the customer is still deciding, Daraja answers with an error body and no ResultCode.
  if (data.ResultCode === undefined) return { state: 'pending', desc: data.errorMessage || 'processing' };
  if (String(data.ResultCode) === '0') return { state: 'paid', desc: data.ResultDesc };
  return { state: 'failed', desc: data.ResultDesc, code: Number(data.ResultCode) };
}
