import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
loadEnvFile(path.join(root, '.env'));

const env = process.env;
const port = Number(env.PORT || 3000);

export const config = {
  root,
  port,
  baseUrl: (env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  dbPath: env.DB_PATH || path.join(root, 'data', 'billing.db'),
  businessName: env.BUSINESS_NAME || 'WiFi Hotspot',
  supportPhone: env.SUPPORT_PHONE || '',
  adminPassword: env.ADMIN_PASSWORD || '',
  sessionSecret: env.SESSION_SECRET || '',
  gatewayKey: env.GATEWAY_KEY || '',
  callbackSecret: env.CALLBACK_SECRET || '',
  trustProxy: env.TRUST_PROXY === '1',
  mockDelayMs: Number(env.MOCK_DELAY_MS || 4000),
  mpesa: {
    mode: env.MPESA_MODE || 'mock',
    consumerKey: env.MPESA_CONSUMER_KEY || '',
    consumerSecret: env.MPESA_CONSUMER_SECRET || '',
    shortcode: env.MPESA_SHORTCODE || '',
    passkey: env.MPESA_PASSKEY || '',
    transactionType: env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline',
    partyB: env.MPESA_PARTY_B || env.MPESA_SHORTCODE || '',
  },
};

/** Returns a list of human-readable problems. Empty list = good to start. */
export function validateConfig(c = config) {
  const problems = [];
  const weak = (v, min) => !v || v === 'change-me' || v.length < min;
  if (weak(c.adminPassword, 8)) problems.push('ADMIN_PASSWORD must be set (8+ characters, not "change-me").');
  if (weak(c.sessionSecret, 16)) problems.push('SESSION_SECRET must be set (16+ characters).');
  if (weak(c.gatewayKey, 16)) problems.push('GATEWAY_KEY must be set (16+ characters).');
  if (weak(c.callbackSecret, 16)) problems.push('CALLBACK_SECRET must be set (16+ characters).');
  if (!['mock', 'sandbox', 'live'].includes(c.mpesa.mode)) problems.push('MPESA_MODE must be mock, sandbox or live.');
  if (c.mpesa.mode !== 'mock') {
    const need = { consumerKey: 'MPESA_CONSUMER_KEY', consumerSecret: 'MPESA_CONSUMER_SECRET', shortcode: 'MPESA_SHORTCODE', passkey: 'MPESA_PASSKEY' };
    for (const [k, name] of Object.entries(need)) {
      if (!c.mpesa[k]) problems.push(`${name} is required when MPESA_MODE is ${c.mpesa.mode}.`);
    }
    if (!c.baseUrl.startsWith('https://')) problems.push('BASE_URL must be a public https:// address so Safaricom can send payment callbacks.');
  }
  return problems;
}
