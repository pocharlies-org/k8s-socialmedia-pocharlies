import { createHmac } from 'node:crypto';
import { parseEnv } from '../lib/config.mjs';
import { DANI_TELEGRAM_ID } from '../lib/verify-telegram.mjs';

export const BOT_TOKEN = '123456:TEST';
export const DANI = String(DANI_TELEGRAM_ID);

export function signInitData(user) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user) });
  const lines = [...params.entries()].filter(([, v]) => v !== '').sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', createHmac('sha256', secret).update(lines).digest('hex'));
  return params.toString();
}

export function makeWebCfg(extra = {}) {
  return {
    ...parseEnv({
      DATABASE_URL: 'postgres://x',
      SAUVAGE_INTERNAL_TOKEN: 'interno',
      SAUVAGE_ADMIN_COOKIE_NAME: 'sauvage_session',
      SAUVAGE_ADMIN_COOKIE_SECURE: 'false',
      SAUVAGE_ADMIN_ALLOWED_IDS: DANI,
    }),
    ...extra,
  };
}
