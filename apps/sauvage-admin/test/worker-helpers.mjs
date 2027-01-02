export const BOT_TOKEN = '123456:TEST';
export const SECRET = 'secreto-conector-prueba';
export const INTERNAL = 'interno-prueba';
export const DANI = 33285833;
export const LUCA = 670221471;

export function makeWorkerCfg(extra = {}) {
  return {
    internalToken: INTERNAL,
    telegramBotToken: BOT_TOKEN,
    connectorSecret: SECRET,
    connectorProUrl: 'http://pro.test',
    connectorPersonalUrl: 'http://per.test',
    verifiedChatId: '-1003365295248',
    openChatId: '-1003672565710',
    allowedIdsRaw: String(DANI),
    adminCacheSeconds: 45,
    publicUrl: 'https://sauvage-admin.e-dani.com',
    photoMinIntervalMs: 0,
    ...extra,
  };
}
