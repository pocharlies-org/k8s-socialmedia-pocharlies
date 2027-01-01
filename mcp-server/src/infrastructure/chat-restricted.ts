/**
 * MSG-65: Restringir chat oculta un chat en UN dispositivo, pero el aviso push se
 * difunde a todos los iPhone de Messages+ sin decir a qué dispositivo va: si el chat
 * está restringido en alguno, el aviso sale sin nombre ni texto para todos (fail-closed).
 *
 * Sin la migración 064 (tabla ausente) o si la consulta falla se comporta como antes
 * (false, aviso normal) y se loggea: es comodidad, no seguridad.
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
    logger?.warn(`restringido ${chatId}: ${String(e)}; se manda el aviso normal`);
    return false;
  }
}
