// Retención y borrado de lo antiguo de la web (INFRA-2504, S6).
//
// Plazos (días; 0 = no se purga esa tabla), configurables por entorno:
//   - accesos (sauvage_admin_access_log): 90 días.
//   - sesiones caducadas (sauvage_admin_sessions, por expires_at): 7 días.
//   - hallazgos de problemas (sauvage_problem_runs y sauvage_problem_findings, por day): 365 días.
//   - instantáneas de baneados (sauvage_banned_snapshot): 90 días.
//
// No se borran nunca solos: las decisiones (sauvage_admin_decisions: «se queda»,
// «echar», «dejar volver», motivos y quién), la auditoría (sauvage_admin_audit)
// ni, en las instantáneas de baneados, la última de cada grupo ni las filas de
// nadie que siga baneado (quién le echó y cuándo).
//
// Solo toca tablas propias de la web: nunca `messages`, `savage_verdicts`,
// `savage_actions` ni `sauvage_moderation_audit` (el rol sauvage_admin no tiene
// DELETE en ellas; lo prueba migration-role.test.mjs).
//
// Si la instantánea de baneados no está fresca ese día (falló o llegó vacía),
// no se borra ninguna instantánea.
import { dayWindow, localDateStr } from './problems.mjs';

export const RETENTION_DEFAULTS = {
  accessDays: 90,
  sessionsDays: 7,
  problemsDays: 365,
  bannedDays: 90,
};
export const PURGE_BATCH = 5000;
export const PURGE_MAX_BATCHES = 200;

const DAY_MS = 86400000;

function daysOf(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

/** Cortes de la purga para el instante `now` (ms o Date). Puro: sin BD. */
export function retentionCuts({ cfg = {}, now, tz = 'Europe/Madrid' }) {
  const ms = now instanceof Date ? now.getTime() : Number(now);
  const days = {
    access: daysOf(cfg.retentionAccessDays, RETENTION_DEFAULTS.accessDays),
    sessions: daysOf(cfg.retentionSessionsDays, RETENTION_DEFAULTS.sessionsDays),
    problems: daysOf(cfg.retentionProblemsDays, RETENTION_DEFAULTS.problemsDays),
    banned: daysOf(cfg.retentionBannedDays, RETENTION_DEFAULTS.bannedDays),
  };
  const today = localDateStr(new Date(ms), tz);
  const todayStart = dayWindow(today, tz).start.toISOString();
  return {
    days,
    today,
    todayStart,
    accessBefore: new Date(ms - days.access * DAY_MS).toISOString(),
    sessionsBefore: new Date(ms - days.sessions * DAY_MS).toISOString(),
    problemsBeforeDay: localDateStr(new Date(ms - days.problems * DAY_MS), tz),
    bannedBefore: new Date(ms - days.banned * DAY_MS).toISOString(),
  };
}

/**
 * Pura la basura vieja de las tablas propias de la web. Cada tabla va por
 * separado: un fallo en una no impide las demás y queda en `errors`.
 */
export async function purgeOld({ store, cfg = {}, now, tz = 'Europe/Madrid', log = console }) {
  const cuts = retentionCuts({ cfg, now, tz });
  const out = {
    day: cuts.today,
    days: cuts.days,
    deleted: {},
    skipped: {},
    errors: {},
  };
  const batch = { batch: PURGE_BATCH, maxBatches: PURGE_MAX_BATCHES };
  const step = async (name, fn) => {
    try {
      out.deleted[name] = await fn();
    } catch (e) {
      out.errors[name] = String(e?.message || e);
      log.error(`retención: ${name} falló: ${e?.message || e}`);
    }
  };
  if (cuts.days.access > 0) await step('access', () => store.purgeAccessLog({ before: cuts.accessBefore, ...batch }));
  else out.skipped.access = 'off';
  if (cuts.days.sessions > 0) await step('sessions', () => store.purgeExpiredSessions({ before: cuts.sessionsBefore, ...batch }));
  else out.skipped.sessions = 'off';
  if (cuts.days.problems > 0) await step('problems', () => store.purgeProblemHistory({ beforeDay: cuts.problemsBeforeDay, ...batch }));
  else out.skipped.problems = 'off';
  if (cuts.days.banned > 0) {
    let fresh = false;
    try {
      fresh = await store.bannedSnapshotsFresh({ since: cuts.todayStart, chats: [cfg.verifiedChatId, cfg.openChatId] });
    } catch (e) {
      out.errors.banned = String(e?.message || e);
      log.error(`retención: comprobar instantánea de baneados falló: ${e?.message || e}`);
    }
    if (!fresh) {
      if (!out.errors.banned) out.skipped.banned = 'snapshot_missing';
    } else {
      await step('banned', () => store.purgeBannedSnapshots({ before: cuts.bannedBefore, chats: [cfg.verifiedChatId, cfg.openChatId], ...batch }));
    }
  } else out.skipped.banned = 'off';
  return out;
}
