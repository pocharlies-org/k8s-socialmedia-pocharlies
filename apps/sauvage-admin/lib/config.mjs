// Configuración por entorno (INFRA-2497). La web y el worker comparten este
// fichero pero cada proceso solo lee lo suyo: la web NO tiene token del bot ni
// CONNECTOR_SHARED_SECRET; el worker no tiene sesiones de navegador.
export function parseEnv(env = process.env) {
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    port: num(env.PORT, 3090),
    databaseUrl: env.DATABASE_URL || '',
    publicUrl: (env.SAUVAGE_ADMIN_PUBLIC_URL || 'https://sauvage-admin.e-dani.com').replace(/\/+$/, ''),
    workerUrl: (env.WORKER_URL || 'http://sauvage-admin-worker.whatsapp-mcp.svc.cluster.local:3092').replace(/\/+$/, ''),
    allowedIds: env.SAUVAGE_ADMIN_ALLOWED_IDS ?? '',
    sessionTtlHours: num(env.SAUVAGE_ADMIN_SESSION_TTL_HOURS, 168),
    cookieName: env.SAUVAGE_ADMIN_COOKIE_NAME || '__Host-sauvage_session',
    cookieSecure: env.SAUVAGE_ADMIN_COOKIE_SECURE !== 'false',
    botUsername: (env.TELEGRAM_BOT_USERNAME || 'SauvagePunisherBot').replace(/^@/, ''),
    timezone: 'Europe/Madrid',
    // Solo worker:
    internalToken: env.SAUVAGE_INTERNAL_TOKEN || '',
    telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
    connectorSecret: env.CONNECTOR_SHARED_SECRET || '',
    connectorProUrl: (env.TELEGRAM_CONNECTOR_PROFESSIONAL_URL || 'http://telegram-connector-professional.whatsapp-mcp.svc.cluster.local:3002').replace(/\/+$/, ''),
    connectorPersonalUrl: (env.TELEGRAM_CONNECTOR_URL || 'http://telegram-connector.whatsapp-mcp.svc.cluster.local:3002').replace(/\/+$/, ''),
    verifiedChatId: env.SAUVAGE_VERIFIED_CHAT_ID || '-1003365295248',
    openChatId: env.SAUVAGE_OPEN_CHAT_ID || '-1003672565710',
    membersRefreshMinutes: num(env.SAUVAGE_MEMBERS_REFRESH_MINUTES, 15),
    bannedRefreshHours: num(env.SAUVAGE_BANNED_REFRESH_HOURS, 24),
    llmBaseUrl: (env.LITELLM_BASE_URL || 'http://litellm.litellm.svc.cluster.local:4000/v1').replace(/\/+$/, ''),
    llmApiKey: env.OPENAI_API_KEY || '',
    llmModel: env.SAUVAGE_BANNED_MODEL || 'local-flash-uncensored',
    // S3 (INFRA-2501): repaso diario de problemas de los temas generales.
    problemsEnabled: !/^(0|false|off|no)$/i.test(String(env.SAUVAGE_PROBLEMS_ENABLED ?? 'true').trim()),
    problemsModel: env.SAUVAGE_PROBLEMS_MODEL || 'local-flash-uncensored',
    problemsMaxMessages: num(env.SAUVAGE_PROBLEMS_MAX_MESSAGES, 600),
    problemsBatchSize: num(env.SAUVAGE_PROBLEMS_BATCH_SIZE, 10),
    problemsRunHour: num(env.SAUVAGE_PROBLEMS_RUN_HOUR, 0),
    problemsNotifyLuca: /^(1|true|on|yes)$/i.test(String(env.SAUVAGE_PROBLEMS_NOTIFY_LUCA || '').trim()),
    problemsLucaChatId: env.SAUVAGE_PROBLEMS_LUCA_CHAT_ID || '670221471',
    // S6 (INFRA-2504): retención de lo antiguo (días; 0 = no se purga esa tabla).
    retentionEnabled: !/^(0|false|off|no)$/i.test(String(env.SAUVAGE_RETENTION_ENABLED ?? 'true').trim()),
    retentionAccessDays: num(env.SAUVAGE_RETENTION_ACCESS_DAYS, 90),
    retentionSessionsDays: num(env.SAUVAGE_RETENTION_SESSIONS_DAYS, 7),
    retentionProblemsDays: num(env.SAUVAGE_RETENTION_PROBLEMS_DAYS, 365),
    retentionBannedDays: num(env.SAUVAGE_RETENTION_BANNED_DAYS, 90),
    adminCacheSeconds: num(env.SAUVAGE_ADMIN_CACHE_SECONDS, 45),
    allowedIdsRaw: env.SAUVAGE_ADMIN_ALLOWED_IDS ?? '',
    photoMinIntervalMs: num(env.SAUVAGE_PHOTO_MIN_INTERVAL_MS, 500),
    photoCacheTtlMinutes: num(env.SAUVAGE_PHOTO_CACHE_TTL_MINUTES, 1440),
  };
}
