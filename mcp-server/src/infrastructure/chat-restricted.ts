/**
 * MSG-65: Restringir chat oculta un chat en UN dispositivo, pero el aviso push se
 * difunde a todos los iPhone de Messages+ sin decir a qué dispositivo va: si el chat
 * está restringido en alguno, el aviso sale sin nombre ni texto para todos (fail-closed).
 *
 * Sin la migración 064 (tabla ausente) se comporta como antes (false, aviso normal).
 * Ante cualquier otro error de BD falla cerrado (true): el aviso sale sin nombre ni texto.
 */
import { Pool } from 'pg';

export async function chatRestringidoParaAvisos(
  chatId: string,
  pool: Pool,
  logger?: { warn: (msg: string) => void }
): Promise<boolean> {
  try {
    const { rows } = await pool.query(
      `SELECT EXISTS (
         SELECT 1
           FROM dispositivos_restringidos dr
           JOIN conversations c ON c.id = dr.conversation_id
          WHERE c.external_id = $1
       ) AS restringido`,
      [chatId]
    );
    return rows[0]?.restringido === true;
  } catch (e) {
    if ((e as { code?: string })?.code === '42P01') return false; // sin la tabla (migración 064)
    logger?.warn(`restringido ${chatId}: ${String(e)}; el aviso sale sin nombre ni texto`);
    return true;
  }
}
