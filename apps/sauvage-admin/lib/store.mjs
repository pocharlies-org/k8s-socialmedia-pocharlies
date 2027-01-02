// CONTRACT: db.sauvage-admin.v1
// Acceso a Postgres con el rol propio `sauvage_admin` (INFRA-2497).
// Solo usa las vistas filtradas por los dos grupos de Sauvage
// (`sauvage_messages`, `sauvage_latest_verdicts`, `sauvage_actions`,
// `sauvage_pasadas`) y sus tablas propias. Nunca toca `messages` ni otras.
import pg from 'pg';
import { telegramIdFromSender, chatKindFromConversation, VERIFIED_CHAT_ID, OPEN_CHAT_ID } from './decisions.mjs';

const { Pool } = pg;

// Instantánea de baneados: si la última trae menos del 80 % de personas que la anterior,
// se toma por incompleta y no se borra ninguna ese día.
export const BANNED_SNAPSHOT_MIN_RATIO = 0.8;

export function makePool(databaseUrl) {
  if (!databaseUrl) throw new Error('DATABASE_URL vacío');
  return new Pool({ connectionString: databaseUrl, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
}

export class Store {
  constructor(pool) {
    this.pool = pool;
  }

  async q(sql, params = []) {
    return this.pool.query(sql, params);
  }

  /** Serializa decisiones de la misma persona y acción entre peticiones y réplicas. */
  async withAdvisoryLock(key, fn) {
    const client = await this.pool.connect();
    const k = String(key);
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [k]);
      locked = true;
      return await fn();
    } finally {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [k]).catch(() => {});
      client.release();
    }
  }

  // ---- Sesiones ----
  async createSession({ idHash, userId, username, displayName, method, ip, userAgent, ttlHours }) {
    await this.q(
      `INSERT INTO sauvage_admin_sessions (id, telegram_user_id, username, display_name, login_method, expires_at, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, now() + ($6 || ' hours')::interval, $7, $8)`,
      [idHash, userId, username, displayName, method, String(ttlHours), ip, userAgent]
    );
  }

  async getSession(idHash) {
    const { rows } = await this.q(
      `SELECT id, telegram_user_id, username, display_name, login_method, created_at, last_seen_at, expires_at
         FROM sauvage_admin_sessions
        WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [idHash]
    );
    return rows[0] || null;
  }

  async touchSession(idHash) {
    await this.q(`UPDATE sauvage_admin_sessions SET last_seen_at = now() WHERE id = $1`, [idHash]);
  }

  async revokeSession(idHash) {
    await this.q(`UPDATE sauvage_admin_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [idHash]);
  }

  // ---- Registro ----
  async logAccess({ userId = null, method, path, status, ip = null, userAgent = null, detail = null }) {
    try {
      await this.q(
        `INSERT INTO sauvage_admin_access_log (telegram_user_id, method, path, status, ip, user_agent, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId, method, path, status, ip, userAgent, detail]
      );
    } catch (e) {
      console.error(`access log falló: ${e.message}`);
    }
  }

  async logAudit({ actorId, actorUsername, actorName, action, targetUserId = null, detail = {} }) {
    await this.q(
      `INSERT INTO sauvage_admin_audit (actor_telegram_id, actor_username, actor_name, action, target_user_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [actorId, actorUsername, actorName, action, targetUserId, JSON.stringify(detail)]
    );
  }

  // ---- Ajustes ----
  async getSetting(key) {
    const { rows } = await this.q(`SELECT value, updated_at, updated_by FROM sauvage_admin_settings WHERE key = $1`, [key]);
    return rows[0] || null;
  }

  async setSetting(key, value, updatedBy) {
    await this.q(
      `INSERT INTO sauvage_admin_settings (key, value, updated_at, updated_by)
       VALUES ($1, $2::jsonb, now(), $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(value), updatedBy]
    );
  }

  // ---- Lecturas de Sauvage (vistas) ----
  async getLastPasada() {
    const { rows } = await this.q(`SELECT max(pasada_at) AS at FROM sauvage_pasadas WHERE account = 'professional'`);
    return rows[0]?.at || null;
  }

  async getMembers() {
    const { rows } = await this.q(
      `SELECT user_id, username, display_name, is_bot, is_admin, is_deleted, fetched_at
         FROM sauvage_members_cache ORDER BY display_name NULLS LAST, user_id`
    );
    const map = new Map();
    for (const r of rows) map.set(String(r.user_id), { ...r, user_id: String(r.user_id) });
    return map;
  }

  async getLatestVerdicts() {
    const { rows } = await this.q(`SELECT user_id, verdict, audited_at FROM sauvage_latest_verdicts`);
    const map = new Map();
    for (const r of rows) map.set(String(r.user_id), { verdict: r.verdict, audited_at: r.audited_at });
    return map;
  }

  async getActionsFor(userIds) {
    const map = new Map();
    if (!userIds.length) return map;
    const { rows } = await this.q(
      `SELECT user_id, action, at, confirmed, motivo FROM sauvage_actions WHERE user_id = ANY($1::text[]) ORDER BY user_id, at`,
      [userIds.map(String)]
    );
    for (const r of rows) {
      const id = String(r.user_id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push({ action: r.action, at: new Date(r.at).toISOString(), confirmed: Boolean(r.confirmed), motivo: r.motivo });
    }
    return map;
  }

  /**
   * Ids que se han presentado: tema 906 del verificado o tema 3 del abierto.
   * Un tema de presentación en el grupo que no toca no cuenta.
   */
  async getPresenters() {
    const { rows } = await this.q(
      `SELECT DISTINCT sender_wa_id
         FROM sauvage_messages_once
        WHERE ((conversation_id LIKE '%' || $1 AND topic_id = '906')
            OR (conversation_id LIKE '%' || $2 AND topic_id = '3'))
          AND is_deleted = false
          AND sender_wa_id IS NOT NULL
          AND coalesce(trim(content), '') <> ''`,
      [VERIFIED_CHAT_ID, OPEN_CHAT_ID]
    );
    const out = new Set();
    for (const r of rows) {
      const id = telegramIdFromSender(r.sender_wa_id);
      if (id) out.add(id);
    }
    return out;
  }

  async getExemptions(kind = 'presentacion') {
    const { rows } = await this.q(
      `SELECT user_id, kind, reason, created_at, created_by FROM sauvage_admin_exemptions WHERE kind = $1`,
      [kind]
    );
    return rows.map(r => ({ ...r, user_id: String(r.user_id) }));
  }

  /** Cuenta de mensajes de ayer (Europe/Madrid) por grupo. */
  async getYesterdayCounts() {
    const { rows } = await this.q(
      `WITH bounds AS (
         SELECT date_trunc('day', now() AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'Europe/Madrid' AS hoy_inicio
       )
       SELECT conversation_id, count(*)::int AS n
         FROM sauvage_messages_once, bounds
        WHERE wa_timestamp >= bounds.hoy_inicio - interval '1 day'
          AND wa_timestamp < bounds.hoy_inicio
          AND is_deleted = false
        GROUP BY conversation_id`
    );
    const out = { verified: 0, open: 0, total: 0 };
    for (const r of rows) {
      const kind = chatKindFromConversation(r.conversation_id);
      if (kind === 'verified') out.verified += Number(r.n);
      else if (kind === 'open') out.open += Number(r.n);
      out.total += Number(r.n);
    }
    return out;
  }

  /** Da de alta la línea base de presentación: exime a los miembros actuales. */
  async setPresentationBaseline({ memberIds, actorId, actorUsername, actorName }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let inserted = 0;
      for (const id of memberIds) {
        const r = await client.query(
          `INSERT INTO sauvage_admin_exemptions (user_id, kind, reason, created_by)
           VALUES ($1, 'presentacion', 'se quedan los de ahora', $2)
           ON CONFLICT (user_id, kind) DO NOTHING`,
          [id, actorId]
        );
        inserted += r.rowCount || 0;
      }
      await client.query(
        `INSERT INTO sauvage_admin_settings (key, value, updated_at, updated_by)
         VALUES ('presentacion_baseline', $1::jsonb, now(), $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [JSON.stringify({ at: new Date().toISOString(), by: actorId, by_name: actorName, count: memberIds.length }), actorId]
      );
      await client.query(
        `INSERT INTO sauvage_admin_audit (actor_telegram_id, actor_username, actor_name, action, detail)
         VALUES ($1, $2, $3, 'presentacion_baseline', $4::jsonb)`,
        [actorId, actorUsername, actorName, JSON.stringify({ count: memberIds.length, inserted })]
      );
      await client.query('COMMIT');
      return { count: memberIds.length, inserted };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** Guarda la instantánea de miembros (worker). */
  async replaceMembers(members) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM sauvage_members_cache');
      for (const m of members) {
        await client.query(
          `INSERT INTO sauvage_members_cache (user_id, username, display_name, is_bot, is_admin, is_deleted, fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, now())`,
          [m.id, m.username || null, m.displayName || null, Boolean(m.isBot), Boolean(m.isAdmin), Boolean(m.isDeleted)]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  // ---- Baneados (S2, migración 063) ----
  async saveBannedSnapshot(snapshotAt, rows) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const r of rows) {
        await client.query(
          `INSERT INTO sauvage_banned_snapshot
             (snapshot_at, chat_id, user_id, username, display_name, kicked_by_id, kicked_by_name, kicked_by_username, kicked_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (snapshot_at, chat_id, user_id) DO NOTHING`,
          [snapshotAt, r.chatId, r.userId, r.username || null, r.displayName || null, r.kickedById || null, r.kickedByName || null, r.kickedByUsername || null, r.kickedAt || null]
        );
      }
      await client.query('COMMIT');
      return rows.length;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  /** Última instantánea de cada persona echada, con sus grupos. */
  async getBannedLatest() {
    const { rows } = await this.q(
      `WITH latest_snap AS (
         SELECT chat_id, max(snapshot_at) AS snapshot_at FROM sauvage_banned_snapshot GROUP BY chat_id
       ), latest AS (
         SELECT DISTINCT ON (b.chat_id, b.user_id) b.chat_id, b.user_id, b.username, b.display_name,
                b.kicked_by_id, b.kicked_by_name, b.kicked_by_username, b.kicked_at, b.snapshot_at
           FROM sauvage_banned_snapshot b
           JOIN latest_snap l ON l.chat_id = b.chat_id AND l.snapshot_at = b.snapshot_at
          ORDER BY b.chat_id, b.user_id
       )
       SELECT * FROM latest ORDER BY display_name NULLS LAST, user_id`
    );
    const byUser = new Map();
    for (const r of rows) {
      const uid = String(r.user_id);
      if (!byUser.has(uid)) byUser.set(uid, { userId: uid, username: r.username, displayName: r.display_name, chats: [], entries: [] });
      const p = byUser.get(uid);
      if (r.username && !p.username) p.username = r.username;
      if (r.display_name && !p.displayName) p.displayName = r.display_name;
      p.chats.push(String(r.chat_id));
      p.entries.push({
        chatId: String(r.chat_id),
        kickedById: r.kicked_by_id,
        kickedByName: r.kicked_by_name,
        kickedByUsername: r.kicked_by_username,
        kickedAt: r.kicked_at ? new Date(r.kicked_at).toISOString() : null,
      });
    }
    return [...byUser.values()];
  }

  async getBannedSnapshotAt() {
    const { rows } = await this.q(`SELECT max(snapshot_at) AS at FROM sauvage_banned_snapshot`);
    return rows[0]?.at || null;
  }

  async isBannedUser(userId) {
    const { rows } = await this.q(
      `SELECT 1 FROM sauvage_banned_snapshot b
        WHERE b.user_id = $1
          AND b.snapshot_at = (SELECT max(snapshot_at) FROM sauvage_banned_snapshot WHERE chat_id = b.chat_id)
        LIMIT 1`,
      [String(userId)]
    );
    return rows.length > 0;
  }

  async getModerationFor(userIds) {
    if (!userIds.length) return [];
    const { rows } = await this.q(
      `SELECT target_user_id, chat_id, action, reason, ts FROM sauvage_moderation_audit
        WHERE target_user_id = ANY($1::text[]) ORDER BY ts`,
      [userIds.map(String)]
    );
    return rows.map(r => ({ userId: String(r.target_user_id), chatId: String(r.chat_id), action: r.action, reason: r.reason, ts: new Date(r.ts).toISOString() }));
  }

  async getLastMessagesForUser(userId, limit = 10) {
    const { rows } = await this.q(
      `SELECT conversation_id, sender_wa_id, sender_name, content, wa_timestamp, topic_id, telegram_message_id
         FROM sauvage_messages_once
        WHERE (sender_wa_id = 'tg_' || $1 OR sender_wa_id = 'professional:tg_' || $1 OR sender_wa_id LIKE '%:tg_' || $1)
          AND is_deleted = false
          AND coalesce(trim(content), '') <> ''
        ORDER BY wa_timestamp DESC
        LIMIT $2`,
      [String(userId), Number(limit)]
    );
    return rows;
  }

  async getMembersFetchedAt() {
    const { rows } = await this.q(`SELECT max(fetched_at) AS at FROM sauvage_members_cache`);
    return rows[0]?.at || null;
  }

  // ---- Decisiones de admin (S4, migración 065) ----
  async getDecisionsFor(userIds) {
    const map = new Map();
    const ids = (userIds || []).map(String).filter(id => /^\d{1,20}$/.test(id));
    if (!ids.length) return map;
    const { rows } = await this.q(
      `SELECT id, at, actor_id, actor_name, actor_username, target_user_id, action, kinds, reason, text,
              chat_ids, outcome, error, detail
         FROM sauvage_admin_decisions
        WHERE target_user_id = ANY($1::bigint[])
        ORDER BY at, id`,
      [ids]
    );
    for (const r of rows) {
      const id = String(r.target_user_id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push({
        id: Number(r.id),
        at: new Date(r.at).toISOString(),
        actor_id: Number(r.actor_id),
        actor_name: r.actor_name,
        actor_username: r.actor_username,
        target_user_id: id,
        action: r.action,
        kinds: Array.isArray(r.kinds) ? r.kinds : [],
        reason: r.reason,
        text: r.text,
        chat_ids: Array.isArray(r.chat_ids) ? r.chat_ids : [],
        outcome: r.outcome,
        error: r.error,
        detail: r.detail || {},
      });
    }
    return map;
  }

  async getDecisionsByAction(actions = []) {
    if (!actions.length) return [];
    const { rows } = await this.q(
      `SELECT id, at, actor_id, actor_name, actor_username, target_user_id, action, kinds, reason, text,
              chat_ids, outcome, error, detail
         FROM sauvage_admin_decisions
        WHERE action = ANY($1::text[])
        ORDER BY at, id`,
      [actions]
    );
    return rows.map(r => ({
      id: Number(r.id),
      at: new Date(r.at).toISOString(),
      actor_id: Number(r.actor_id),
      actor_name: r.actor_name,
      actor_username: r.actor_username,
      target_user_id: String(r.target_user_id),
      action: r.action,
      kinds: Array.isArray(r.kinds) ? r.kinds : [],
      reason: r.reason,
      text: r.text,
      chat_ids: Array.isArray(r.chat_ids) ? r.chat_ids : [],
      outcome: r.outcome,
      error: r.error,
      detail: r.detail || {},
    }));
  }

  async createDecision({ actorId, actorName = null, actorUsername = null, targetUserId, action, kinds = [], reason = null, text = null, chatIds = [] }) {
    const { rows } = await this.q(
      `INSERT INTO sauvage_admin_decisions
         (actor_id, actor_name, actor_username, target_user_id, action, kinds, reason, text, chat_ids, outcome)
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9::text[], 'pending')
       RETURNING id, at`,
      [actorId, actorName, actorUsername, targetUserId, action, kinds, reason, text, chatIds]
    );
    return { id: Number(rows[0].id), at: new Date(rows[0].at).toISOString() };
  }

  async updateDecision(id, { outcome, error = null, detail = {}, chatIds = null }) {
    await this.q(
      `UPDATE sauvage_admin_decisions
          SET outcome = $2, error = $3, detail = $4::jsonb, chat_ids = coalesce($5::text[], chat_ids), updated_at = now()
        WHERE id = $1`,
      [id, outcome, error, JSON.stringify(detail || {}), chatIds]
    );
  }

  /** Fila en savage_actions mediante la función acotada de la 065. */
  async addSavageAction({ userId, action, confirmed = false, motivo = null }) {
    await this.q(`SELECT sauvage_admin_add_savage_action($1, $2, $3, $4)`, [String(userId), action, Boolean(confirmed), motivo]);
  }

  /** Quita la exención individual de presentación (cambiar un «se queda»). */
  async deletePresentationExemption(userId) {
    await this.q(`DELETE FROM sauvage_admin_exemptions WHERE user_id = $1 AND kind = 'presentacion'`, [String(userId)]);
  }

  /** Exención individual de presentación («se queda»). */
  async addPresentationExemption({ userId, reason, actorId }) {
    await this.q(
      `INSERT INTO sauvage_admin_exemptions (user_id, kind, reason, created_by)
       VALUES ($1, 'presentacion', $2, $3)
       ON CONFLICT (user_id, kind) DO UPDATE
         SET reason = EXCLUDED.reason, created_by = EXCLUDED.created_by, created_at = now()`,
      [String(userId), reason, actorId]
    );
  }

  async moderationOpen({ actor, chatId, targetUserId, action, reason = null }) {
    const { rows } = await this.q(`SELECT sauvage_admin_moderation_open($1, $2, $3, $4, $5) AS id`, [actor, String(chatId), String(targetUserId), action, reason]);
    return Number(rows[0].id);
  }

  async moderationClose({ id, outcome, telegramError = null }) {
    await this.q(`SELECT sauvage_admin_moderation_close($1, $2, $3)`, [id, outcome, telegramError]);
  }

  // ---- Problemas de los dos grupos (S3, migración 066) ----
  async getProblemMessages({ start, end }) {
    const { rows } = await this.q(
      `SELECT id, conversation_id, wa_message_id, telegram_message_id, topic_id, sender_wa_id, sender_name,
              content, wa_timestamp, message_type, is_deleted
         FROM sauvage_messages_once
        WHERE wa_timestamp >= $1 AND wa_timestamp < $2
          AND message_type = 'TEXT'
          AND is_deleted = false
          AND (topic_id IS NULL OR topic_id = '')
          AND coalesce(trim(content), '') <> ''
        ORDER BY conversation_id, wa_timestamp, id`,
      [start, end]
    );
    return rows;
  }

  async getProblemRun(day) {
    const { rows } = await this.q(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, status, started_at, finished_at, model, prompt_version,
              total_messages, classified_messages, findings, error, notified_at
         FROM sauvage_problem_runs WHERE day = $1::date`,
      [String(day)]
    );
    const r = rows[0];
    if (!r) return null;
    return {
      day: r.day,
      status: r.status,
      startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
      finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
      model: r.model,
      promptVersion: r.prompt_version,
      totalMessages: Number(r.total_messages || 0),
      classifiedMessages: Number(r.classified_messages || 0),
      findings: Number(r.findings || 0),
      error: r.error,
      notifiedAt: r.notified_at ? new Date(r.notified_at).toISOString() : null,
    };
  }

  async beginProblemRun({ day, model, promptVersion, totalMessages = 0 }) {
    await this.q(
      `INSERT INTO sauvage_problem_runs (day, status, started_at, finished_at, model, prompt_version, total_messages, classified_messages, findings, error, notified_at)
       VALUES ($1::date, 'running', now(), NULL, $2, $3, $4, 0, 0, NULL, NULL)
       ON CONFLICT (day) DO UPDATE
         SET status = 'running', started_at = now(), finished_at = NULL, model = EXCLUDED.model,
             prompt_version = EXCLUDED.prompt_version, total_messages = EXCLUDED.total_messages,
             classified_messages = 0, findings = 0, error = NULL`,
      [String(day), model, promptVersion, Number(totalMessages) || 0]
    );
  }

  async finishProblemRun({ day, status, classifiedMessages = 0, findings = 0, error = null }) {
    await this.q(
      `UPDATE sauvage_problem_runs
          SET status = $2, finished_at = now(), classified_messages = $3, findings = $4, error = $5
        WHERE day = $1::date`,
      [String(day), status, Number(classifiedMessages) || 0, Number(findings) || 0, error ? String(error).slice(0, 500) : null]
    );
  }

  async _tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await fn(client);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async replaceProblemFindings({ day, findings = [] }) {
    await this._tx(async (client) => {
      await client.query(`DELETE FROM sauvage_problem_findings WHERE day = $1::date`, [String(day)]);
      for (const f of findings) {
        await client.query(
          `INSERT INTO sauvage_problem_findings
             (day, conversation_id, message_id, wa_message_id, telegram_message_id, topic_id, sender_wa_id, sender_name,
              message_text, message_at, kind, verdict, reason, model, prompt_version)
           VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (day, conversation_id, message_id, kind) DO UPDATE
             SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, model = EXCLUDED.model,
                 prompt_version = EXCLUDED.prompt_version, message_text = EXCLUDED.message_text, created_at = now()`,
          [
            String(day), f.conversationId, String(f.messageId), f.waMessageId, f.telegramMessageId, f.topicId,
            f.senderWaId, f.senderName, f.messageText, f.messageAt, f.kind, f.verdict, f.reason, f.model, f.promptVersion,
          ]
        );
      }
    });
  }

  async getProblemDay(day) {
    const run = await this.getProblemRun(day);
    if (!run) return { run: null, findings: [] };
    const { rows } = await this.q(
      `SELECT id, to_char(day, 'YYYY-MM-DD') AS day, conversation_id, message_id, wa_message_id, telegram_message_id,
              topic_id, sender_wa_id, sender_name, message_text, message_at, kind, verdict, reason, model, prompt_version
         FROM sauvage_problem_findings
        WHERE day = $1::date
        ORDER BY conversation_id, message_at, id`,
      [String(day)]
    );
    return {
      run,
      findings: rows.map(r => ({
        id: Number(r.id),
        day: r.day,
        conversationId: r.conversation_id,
        messageId: String(r.message_id),
        waMessageId: r.wa_message_id,
        telegramMessageId: r.telegram_message_id,
        topicId: r.topic_id,
        senderWaId: r.sender_wa_id,
        senderName: r.sender_name,
        messageText: r.message_text,
        messageAt: r.message_at ? new Date(r.message_at).toISOString() : null,
        kind: r.kind,
        verdict: r.verdict,
        reason: r.reason,
        model: r.model,
        promptVersion: r.prompt_version,
      })),
    };
  }

  async markProblemRunNotified(day) {
    await this.q(`UPDATE sauvage_problem_runs SET notified_at = now() WHERE day = $1::date`, [String(day)]);
  }

  // ---- Retención y borrado de lo antiguo (S6, INFRA-2504) ----
  // Borra por lotes con ctid: no bloquea la tabla y se puede parar sin dejar
  // nada a medias. Solo tablas propias de la web.
  async _purgeBatches(sql, params, { batch = 5000, maxBatches = 200 } = {}) {
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
      const { rowCount } = await this.q(sql, [...params, batch]);
      const n = rowCount || 0;
      total += n;
      if (n < batch) break;
    }
    return total;
  }

  async purgeAccessLog({ before, ...opts } = {}) {
    return this._purgeBatches(
      `DELETE FROM sauvage_admin_access_log WHERE ctid IN (SELECT ctid FROM sauvage_admin_access_log WHERE at < $1 LIMIT $2)`,
      [before],
      opts
    );
  }

  async purgeExpiredSessions({ before, ...opts } = {}) {
    return this._purgeBatches(
      `DELETE FROM sauvage_admin_sessions WHERE ctid IN (SELECT ctid FROM sauvage_admin_sessions WHERE expires_at < $1 LIMIT $2)`,
      [before],
      opts
    );
  }

  async purgeProblemHistory({ beforeDay, ...opts } = {}) {
    const findings = await this._purgeBatches(
      `DELETE FROM sauvage_problem_findings WHERE ctid IN (SELECT ctid FROM sauvage_problem_findings WHERE day < $1::date LIMIT $2)`,
      [beforeDay],
      opts
    );
    const runs = await this._purgeBatches(
      `DELETE FROM sauvage_problem_runs WHERE ctid IN (SELECT ctid FROM sauvage_problem_runs WHERE day < $1::date LIMIT $2)`,
      [beforeDay],
      opts
    );
    return { findings, runs };
  }

  /**
   * ¿Hay hoy una instantánea con filas para cada grupo? (si falló o vino vacía, no se borra nada).
   * Además, si la última trae bastante menos gente que la anterior (menos del 80 %), se toma por
   * incompleta: con una lista a medias, el borrado daría por readmitida a quien falta.
   */
  async bannedSnapshotsFresh({ since, chats = [] } = {}) {
    for (const chatId of chats) {
      const id = String(chatId);
      const { rows: [last] } = await this.q(`SELECT max(snapshot_at) AS at FROM sauvage_banned_snapshot WHERE chat_id = $1`, [id]);
      if (!last || !last.at) return false;
      if (new Date(last.at).getTime() < new Date(since).getTime()) return false;
      const { rows: [cur] } = await this.q(
        `SELECT count(*)::int AS n FROM sauvage_banned_snapshot WHERE chat_id = $1 AND snapshot_at = $2`,
        [id, last.at]
      );
      if (!cur || !cur.n) return false;
      const { rows: [prevRow] } = await this.q(
        `SELECT max(snapshot_at) AS at FROM sauvage_banned_snapshot WHERE chat_id = $1 AND snapshot_at < $2`,
        [id, last.at]
      );
      if (prevRow && prevRow.at) {
        const { rows: [prev] } = await this.q(
          `SELECT count(*)::int AS n FROM sauvage_banned_snapshot WHERE chat_id = $1 AND snapshot_at = $2`,
          [id, prevRow.at]
        );
        if (prev && prev.n > 0 && cur.n < prev.n * BANNED_SNAPSHOT_MIN_RATIO) return false;
      }
    }
    return chats.length > 0;
  }

  /**
   * Borra instantáneas de baneados anteriores al corte conservando:
   *  - la última instantánea (completa) de cada grupo, y
   *  - todas las filas de quien siga baneado hoy (quién le echó y cuándo).
   */
  async purgeBannedSnapshots({ before, chats = [], ...opts } = {}) {
    return this._purgeBatches(
      `DELETE FROM sauvage_banned_snapshot b
        WHERE b.ctid IN (
          SELECT b2.ctid FROM sauvage_banned_snapshot b2
           WHERE b2.snapshot_at < $1
             AND b2.chat_id = ANY($2::text[])
             AND b2.snapshot_at <> (SELECT max(m.snapshot_at) FROM sauvage_banned_snapshot m WHERE m.chat_id = b2.chat_id)
             AND NOT EXISTS (
               SELECT 1 FROM sauvage_banned_snapshot c
                WHERE c.chat_id = b2.chat_id
                  AND c.user_id = b2.user_id
                  AND c.snapshot_at = (SELECT max(m2.snapshot_at) FROM sauvage_banned_snapshot m2 WHERE m2.chat_id = c.chat_id)
             )
           LIMIT $3)`,
      [before, chats.map(String)],
      opts
    );
  }
}
