// Prueba del rol propio `sauvage_admin` (INFRA-2497, criterio 3).
// Solo corre con MIGRATION_TEST_ADMIN_DSN apuntando a una base de pruebas
// desechable (en CI, el servicio postgres del job). Nunca contra producción.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const adminDsn = process.env.MIGRATION_TEST_ADMIN_DSN;
const migration = readFileSync(join(here, '..', '..', '..', 'mcp-server', 'src', 'infrastructure', 'database', 'migrations', '062_sauvage_admin.sql'), 'utf8');
const migration063 = readFileSync(join(here, '..', '..', '..', 'mcp-server', 'src', 'infrastructure', 'database', 'migrations', '063_sauvage_baneados.sql'), 'utf8');
const migration065 = readFileSync(join(here, '..', '..', '..', 'mcp-server', 'src', 'infrastructure', 'database', 'migrations', '065_sauvage_decisiones.sql'), 'utf8');
const migration066 = readFileSync(join(here, '..', '..', '..', 'mcp-server', 'src', 'infrastructure', 'database', 'migrations', '066_sauvage_problemas.sql'), 'utf8');
const migration067 = readFileSync(join(here, '..', '..', '..', 'mcp-server', 'src', 'infrastructure', 'database', 'migrations', '067_sauvage_messages_once.sql'), 'utf8');

test('rol sauvage_admin: lee solo los dos grupos y no toca messages', { skip: !adminDsn && 'sin MIGRATION_TEST_ADMIN_DSN' }, async () => {
  const admin = new pg.Client({ connectionString: adminDsn });
  const dbName = decodeURIComponent(new URL(adminDsn).pathname.replace(/^\//, '')) || 'postgres';
  await admin.connect();
  const rolePass = 'prueba-solo-local';
  try {
    // Esquema mínimo de las tablas que leen las vistas (nombres sintéticos).
    await admin.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id bigserial PRIMARY KEY, conversation_id text, account text, wa_message_id text, external_id text,
        sender_wa_id text, wa_timestamp timestamptz, content text, message_type text, is_deleted boolean,
        is_forwarded boolean, metadata jsonb, status text
      );
      CREATE TABLE IF NOT EXISTS savage_verdicts (account text, user_id text, verdict text, raw_text text, audited_at timestamptz, PRIMARY KEY (account, user_id, audited_at));
      CREATE TABLE IF NOT EXISTS savage_actions (user_id text, action text, at timestamptz, confirmed boolean, motivo text, PRIMARY KEY (user_id, at));
      CREATE TABLE IF NOT EXISTS savage_pasadas (id bigserial PRIMARY KEY, account text, sesion_id text, pasada_at timestamptz);
      CREATE TABLE IF NOT EXISTS moderation_audit (id bigserial PRIMARY KEY, ts timestamptz, actor text, account_id text, platform text DEFAULT 'telegram', chat_id text, target_user_id text, action text, reason text, outcome text, telegram_error text);
      CREATE TABLE IF NOT EXISTS user_channel_credentials (session_key text, channel text);
      CREATE TABLE IF NOT EXISTS whatsapp_message_payloads (conversation_id text, wa_message_id text);
      CREATE TABLE IF NOT EXISTS whatsapp_message_keys (wa_message_id text);
    `);
    await admin.query(`INSERT INTO moderation_audit (ts, actor, account_id, chat_id, target_user_id, action, reason, outcome) VALUES
      (now(), 'x', 'professional', '-1003365295248', '1', 'ban', 'sintetico', 'ok'),
      (now(), 'x', 'professional', '-1003672565710', '2', 'ban', 'sintetico', 'ok'),
      (now(), 'x', 'professional', '-1009999999999', '3', 'ban', 'sintetico otro', 'ok')`);
    await admin.query(
      `INSERT INTO messages (conversation_id, sender_wa_id, wa_timestamp, content, is_deleted, is_forwarded, metadata)
       VALUES
        ('tg_-1003365295248', 'tg_1', now(), 'sintetico verificado', false, false, '{"topic_id":"906"}'),
        ('professional:tg_-1003672565710', 'professional:tg_2', now(), 'sintetico abierto', false, false, '{"topic_id":"3"}'),
        ('tg_-1003672565710', 'tg_2', now(), 'sintetico abierto copia', false, false, '{"topic_id":"3","telegram_message_id":"77"}'),
        ('professional:tg_-1003672565710', 'professional:tg_2', now(), 'sintetico abierto', false, false, '{"topic_id":"3","telegram_message_id":"77"}'),
        ('personal:tg_999', 'tg_3', now(), 'sintetico otro chat', false, false, '{}'),
        ('34600000000@s.whatsapp.net', 'x', now(), 'sintetico privado', false, false, '{}')`
    );
    await admin.query(`INSERT INTO savage_actions (user_id, action, at, confirmed, motivo) VALUES ('1', 'candidato', now(), false, 'sin_cara') ON CONFLICT DO NOTHING`);
    await admin.query(`INSERT INTO savage_pasadas (account, sesion_id, pasada_at) VALUES ('professional', 'ses_x', now())`);
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sauvage_admin') THEN
        CREATE ROLE sauvage_admin LOGIN PASSWORD '${rolePass}';
      ELSE
        ALTER ROLE sauvage_admin LOGIN PASSWORD '${rolePass}';
      END IF;
      GRANT CONNECT ON DATABASE "${dbName}" TO sauvage_admin;
    END $$;`);
    await admin.query('DROP VIEW IF EXISTS sauvage_messages_once, sauvage_messages, sauvage_verdicts, sauvage_latest_verdicts, sauvage_actions, sauvage_pasadas, sauvage_moderation_audit');
    await admin.query(migration);
    await admin.query(migration063);
    await admin.query(migration065);
    await admin.query(migration066);
    await admin.query(migration067);
    await admin.query('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM sauvage_admin');
    await admin.query('GRANT USAGE ON SCHEMA public TO sauvage_admin');
    await admin.query('GRANT SELECT ON sauvage_messages, sauvage_messages_once, sauvage_verdicts, sauvage_latest_verdicts, sauvage_actions, sauvage_pasadas, sauvage_moderation_audit TO sauvage_admin');
    await admin.query('GRANT SELECT, INSERT, UPDATE, DELETE ON sauvage_admin_sessions, sauvage_admin_access_log, sauvage_admin_audit, sauvage_admin_settings, sauvage_members_cache, sauvage_admin_exemptions TO sauvage_admin');
    await admin.query('GRANT SELECT, INSERT, DELETE ON sauvage_banned_snapshot TO sauvage_admin');
    await admin.query('GRANT SELECT, INSERT, UPDATE ON sauvage_admin_decisions TO sauvage_admin');
    await admin.query('GRANT SELECT, INSERT, UPDATE, DELETE ON sauvage_problem_runs, sauvage_problem_findings TO sauvage_admin');
    await admin.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sauvage_admin');
    await admin.query('GRANT EXECUTE ON FUNCTION sauvage_admin_add_savage_action(text, text, boolean, text), sauvage_admin_moderation_open(text, text, text, text, text), sauvage_admin_moderation_close(bigint, text, text) TO sauvage_admin');

    const u = new URL(adminDsn);
    u.username = 'sauvage_admin';
    u.password = rolePass;
    const app = new pg.Client({ connectionString: u.toString() });
    await app.connect();
    try {
      const v = await app.query('SELECT conversation_id, content FROM sauvage_messages ORDER BY id');
      assert.equal(v.rows.length, 4);
      assert.ok(v.rows.every(r => r.content.startsWith('sintetico ') && !r.content.includes('otro chat') && !r.content.includes('privado')));
      // 067: una fila por mensaje de Telegram y grupo (prefiere la cuenta professional).
      const once = await app.query('SELECT conversation_id, content FROM sauvage_messages_once ORDER BY conversation_id, content');
      assert.equal(once.rows.length, 3);
      assert.deepEqual(once.rows.filter(r => r.content.includes('sintetico abierto')).map(r => r.conversation_id).filter((v, i, a) => a.indexOf(v) === i), ['professional:tg_-1003672565710']);
      // Leer otro chat o tablas crudas da error de permisos.
      for (const t of ['messages', 'savage_verdicts', 'savage_actions', 'moderation_audit', 'user_channel_credentials', 'whatsapp_message_payloads', 'whatsapp_message_keys']) {
        await assert.rejects(() => app.query(`SELECT count(*) FROM ${t}`), /permission denied/, `SELECT sobre ${t} debe estar denegado`);
      }
      const mod = await app.query('SELECT chat_id FROM sauvage_moderation_audit ORDER BY id');
      assert.deepEqual(mod.rows.map(r => r.chat_id), ['-1003365295248', '-1003672565710']);
      // Las vistas filtradas y sus tablas propias sí.
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_actions')).rows[0].n >= 1, true);
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_pasadas')).rows[0].n >= 1, true);
      await app.query(`INSERT INTO sauvage_admin_sessions (id, telegram_user_id, login_method, expires_at) VALUES ('h1', 1, 'test', now() + interval '1 hour')`);
      await app.query(`INSERT INTO sauvage_admin_access_log (method, path, status) VALUES ('GET', '/hoy', 200)`);
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_admin_sessions')).rows[0].n, 1);
      // updated_by es bigint nullable: el worker guarda su estado con NULL (no 'worker').
      await app.query(`INSERT INTO sauvage_admin_settings (key, value, updated_by) VALUES ('webapp_menu_chats', $1::jsonb, NULL)`, [JSON.stringify({ ids: [33285833] })]);
      const st = await app.query(`SELECT value, updated_by FROM sauvage_admin_settings WHERE key = 'webapp_menu_chats'`);
      assert.deepEqual(st.rows[0].value, { ids: [33285833] });
      assert.equal(st.rows[0].updated_by, null);
      // 063: instantánea de baneados propia del rol (SELECT, INSERT, DELETE).
      await app.query(
        `INSERT INTO sauvage_banned_snapshot (snapshot_at, chat_id, user_id, username, display_name, kicked_by_id, kicked_by_name, kicked_at)
         VALUES (now(), '-1003365295248', '501', 'sintetico', 'Persona Sintetica', '900', 'Admin Sintetico', now())`
      );
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_banned_snapshot')).rows[0].n, 1);
      await app.query('DELETE FROM sauvage_banned_snapshot');
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_banned_snapshot')).rows[0].n, 0);
      // 065: decisiones propias, savage_actions y moderation_audit por funciones acotadas.
      const dec = await app.query(
        `INSERT INTO sauvage_admin_decisions (actor_id, actor_name, target_user_id, action, kinds, reason, outcome)
         VALUES (900, 'Admin Sintetico', 501, 'se_queda', ARRAY['foto'], 'sin cara', 'ok') RETURNING id`
      );
      assert.ok(Number(dec.rows[0].id) > 0);
      await app.query(`UPDATE sauvage_admin_decisions SET outcome = 'ok', detail = $1::jsonb WHERE id = $2`, [JSON.stringify({ ok: true }), dec.rows[0].id]);
      await app.query(`SELECT sauvage_admin_add_savage_action('501', 'decision', false, 'se_queda:Admin Sintetico')`);
      assert.equal((await app.query(`SELECT count(*)::int AS n FROM sauvage_actions WHERE user_id = '501' AND action = 'decision'`)).rows[0].n, 1);
      const mid = await app.query(`SELECT sauvage_admin_moderation_open('900', '-1003365295248', '501', 'ban', 'sintetico') AS id`);
      await app.query(`SELECT sauvage_admin_moderation_close($1, 'ok', NULL)`, [mid.rows[0].id]);
      assert.equal((await app.query(`SELECT outcome FROM sauvage_moderation_audit WHERE id = $1`, [mid.rows[0].id])).rows[0].outcome, 'ok');
      await assert.rejects(() => app.query(`SELECT sauvage_admin_moderation_open('900', '-1009999999999', '501', 'ban', 'x')`), /fuera de Sauvage/);
      // 066: repaso de problemas y hallazgos, propios del rol.
      await app.query(
        `INSERT INTO sauvage_problem_runs (day, status, prompt_version, total_messages, classified_messages, findings)
         VALUES ('2027-01-01', 'ok', 'v1', 1, 1, 1)`
      );
      await app.query(
        `INSERT INTO sauvage_problem_findings
           (day, conversation_id, message_id, sender_name, message_text, message_at, kind, verdict, reason, prompt_version)
         VALUES ('2027-01-01', 'professional:tg_-1003365295248', 8, 'Sintetica', 'texto sintetico', now(), 'spam', 'dudoso', 'motivo sintetico', 'v1')`
      );
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_problem_findings')).rows[0].n, 1);
      await app.query(`DELETE FROM sauvage_problem_findings WHERE day = '2027-01-01'`);
      await app.query(`UPDATE sauvage_problem_runs SET notified_at = now() WHERE day = '2027-01-01'`);
      assert.equal((await app.query('SELECT count(*)::int AS n FROM sauvage_problem_findings')).rows[0].n, 0);

      // S6: el rol propio no puede BORRAR (ni escribir) en las tablas ajenas.
      const priv = await app.query(
        `SELECT t, has_table_privilege('sauvage_admin', t, 'DELETE') AS d,
                has_table_privilege('sauvage_admin', t, 'UPDATE') AS u,
                has_table_privilege('sauvage_admin', t, 'INSERT') AS i
           FROM unnest(ARRAY['messages', 'savage_verdicts', 'savage_actions', 'moderation_audit']) AS t`
      );
      for (const r of priv.rows) {
        assert.equal(r.d, false, `DELETE sobre ${r.t}`);
        assert.equal(r.u, false, `UPDATE sobre ${r.t}`);
        assert.equal(r.i, false, `INSERT sobre ${r.t}`);
      }

      // S6: retención y borrado solo en tablas propias, con su rol.
      const { Store } = await import('../lib/store.mjs');
      const { retentionCuts } = await import('../lib/retention.mjs');
      const pool = new pg.Pool({ connectionString: u.toString() });
      const store = new Store(pool);
      const V = '-1003365295248';
      const O = '-1003672565710';
      try {
        await app.query(`DELETE FROM sauvage_admin_access_log`);
        await app.query(`INSERT INTO sauvage_admin_access_log (at, method, path, status) VALUES
          (now() - interval '91 days', 'GET', '/viejo', 200), (now() - interval '1 day', 'GET', '/nuevo', 200)`);
        const cuts = retentionCuts({ cfg: { verifiedChatId: V, openChatId: O }, now: Date.now() });
        assert.equal(await store.purgeAccessLog({ before: cuts.accessBefore }), 1);
        assert.deepEqual((await app.query(`SELECT path FROM sauvage_admin_access_log ORDER BY path`)).rows.map(r => r.path), ['/nuevo']);
        // decisiones (no se borran nunca solas): la purga no las toca.
        const decBefore = (await app.query(`SELECT count(*)::int AS n FROM sauvage_admin_decisions`)).rows[0].n;
        assert.ok(decBefore >= 1);
        // hallazgos y runs de problemas: por día.
        await app.query(`DELETE FROM sauvage_problem_findings`);
        await app.query(`DELETE FROM sauvage_problem_runs`);
        await app.query(`INSERT INTO sauvage_problem_runs (day, status, prompt_version) VALUES ('2025-12-31', 'ok', 'v1'), ('2026-01-03', 'ok', 'v1')`);
        await app.query(`INSERT INTO sauvage_problem_findings (day, conversation_id, message_id, sender_name, message_text, message_at, kind, verdict, reason, prompt_version) VALUES
          ('2025-12-31', 'professional:tg_-1003365295248', 1, 'S', 'sintetico', now(), 'spam', 'dudoso', 'm', 'v1'),
          ('2026-01-03', 'professional:tg_-1003365295248', 2, 'S', 'sintetico', now(), 'spam', 'dudoso', 'm', 'v1')`);
        const pr = await store.purgeProblemHistory({ beforeDay: '2026-01-02' });
        assert.deepEqual(pr, { findings: 1, runs: 1 });
        assert.deepEqual((await app.query(`SELECT day::text AS d FROM sauvage_problem_runs ORDER BY day`)).rows.map(r => r.d), ['2026-01-03']);
        assert.deepEqual((await app.query(`SELECT day::text AS d FROM sauvage_problem_findings ORDER BY day`)).rows.map(r => r.d), ['2026-01-03']);
        // baneados: se conserva la última de cada grupo y las filas de quien sigue baneado.
        await app.query(`DELETE FROM sauvage_banned_snapshot`);
        const old1 = new Date(Date.now() - 120 * 86400000).toISOString();
        const old2 = new Date(Date.now() - 100 * 86400000).toISOString();
        const today = new Date().toISOString();
        const ins = (at, chat, user) => app.query(
          `INSERT INTO sauvage_banned_snapshot (snapshot_at, chat_id, user_id, display_name, kicked_by_id, kicked_at) VALUES ($1, $2, $3, $4, '900', $1)`,
          [at, chat, user, `Persona ${user}`]
        );
        // V: hoy siguen baneados 501 y 502; antes también estaba 509.
        await ins(old1, V, '501');
        await ins(old1, V, '502');
        await ins(old1, V, '509');
        await ins(old2, V, '501');
        await ins(old2, V, '502');
        await ins(today, V, '501');
        await ins(today, V, '502');
        // O: hoy siguen baneados 503, 505 y 507; antes estaban 503, 504 y 506.
        await ins(old2, O, '503');
        await ins(old2, O, '504');
        await ins(old2, O, '506');
        await ins(today, O, '503');
        await ins(today, O, '505');
        await ins(today, O, '507');
        assert.equal(await store.bannedSnapshotsFresh({ since: cuts.todayStart, chats: [V, O] }), true);
        const purged = await store.purgeBannedSnapshots({ before: cuts.bannedBefore, chats: [V, O] });
        assert.equal(purged, 3); // 509@old1 (V), 504@old2 y 506@old2 (O): ya no baneados y fuera de la última
        const left = await app.query(`SELECT chat_id, user_id, snapshot_at FROM sauvage_banned_snapshot ORDER BY chat_id, user_id, snapshot_at`);
        const keys = left.rows.map(r => `${r.chat_id}|${r.user_id}|${new Date(r.snapshot_at).toISOString()}`);
        assert.deepEqual(keys, [
          `${V}|501|${old1}`, `${V}|501|${old2}`, `${V}|501|${today}`,
          `${V}|502|${old1}`, `${V}|502|${old2}`, `${V}|502|${today}`,
          `${O}|503|${old2}`, `${O}|503|${today}`,
          `${O}|505|${today}`, `${O}|507|${today}`,
        ]);
        assert.equal(keys.filter(k => k.includes('|509|')).length, 0);
        assert.equal(keys.filter(k => k.includes('|504|') || k.includes('|506|')).length, 0);
        // Instantánea incompleta: si la última trae bastante menos gente que la anterior (menos del 80 %), no está fresca.
        const late = new Date(Date.now() + 1000).toISOString();
        await ins(late, V, '501'); // 1 de 2: 50 %
        assert.equal(await store.bannedSnapshotsFresh({ since: cuts.todayStart, chats: [V, O] }), false);
        await app.query(`DELETE FROM sauvage_banned_snapshot WHERE chat_id = $1 AND snapshot_at = $2`, [V, late]);
        assert.equal(await store.bannedSnapshotsFresh({ since: cuts.todayStart, chats: [V, O] }), true);
        // si la última de un grupo no es de hoy, no está fresca (no se borraría nada).
        await app.query(`DELETE FROM sauvage_banned_snapshot WHERE chat_id = $1 AND snapshot_at >= $2`, [V, cuts.todayStart]);
        assert.equal(await store.bannedSnapshotsFresh({ since: cuts.todayStart, chats: [V, O] }), false);
        // si una instantánea llega vacía (sin filas del grupo), tampoco.
        await app.query(`DELETE FROM sauvage_banned_snapshot WHERE chat_id = $1`, [V]);
        assert.equal(await store.bannedSnapshotsFresh({ since: cuts.todayStart, chats: [V, O] }), false);
      } finally {
        await pool.end();
      }
    } finally {
      await app.end();
    }
  } finally {
    await admin.end();
  }
});
