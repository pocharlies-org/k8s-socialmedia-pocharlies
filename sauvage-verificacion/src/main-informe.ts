import { Pool } from 'pg';
import { ConnectorClient, barrerParticipantes } from './connector-client';
import { chatInforme, construirInforme, enviarADestinos, nombresDe, reunirInforme } from './informe';

/**
 * Entrada que lanza la sesion de opencode al cerrar la pasada (despues de
 * revisar los casos dudosos): reune los apartados desde el estado de hoy y
 * manda el informe primero a Dani (DM con el bot `professional`,
 * SAUVAGE_REPORT_DANI_CHAT_ID) y despues al chat de la cuenta personal
 * (SAUVAGE_REPORT_CHAT_ID: el grupo de admins en prod) — INFRA-1777.
 *   node --import tsx src/main-informe.ts
 */
async function main(): Promise<void> {
  const secret = process.env.CONNECTOR_SHARED_SECRET ?? '';
  if (!secret) throw new Error('CONNECTOR_SHARED_SECRET vacio');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL vacio');
  const personal = new ConnectorClient({
    baseUrl:
      process.env.SAUVAGE_CONNECTOR_PERSONAL_URL ??
      'http://telegram-connector.whatsapp-mcp.svc.cluster.local:3002/api/v1',
    sharedSecret: secret,
  });
  const pro = new ConnectorClient({
    baseUrl:
      process.env.SAUVAGE_CONNECTOR_PRO_URL ??
      'http://telegram-connector-professional.whatsapp-mcp.svc.cluster.local:3002/api/v1',
    sharedSecret: secret,
  });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const account = process.env.SAUVAGE_ACCOUNT ?? 'professional';
    // Recuento de moderacion (INFRA-1561 C3): quien sigue dentro del grupo. Se
    // pide al conector `professional` (el del grupo); si falla, el informe sale
    // sin el apartado (fallo blando: no tumba el envio a Dani).
    // La misma lista da los nombres visibles y @username del informe (INFRA-1777).
    let enGrupo: Set<string> | undefined;
    let nombres = new Map<string, string>();
    let totalDeclarado: number | undefined;
    try {
      const barrido = await barrerParticipantes(pro, process.env.SAUVAGE_GROUP_ID ?? '-1003365295248');
      enGrupo = new Set(barrido.participantes.map(p => p.id));
      nombres = nombresDe(barrido.participantes);
      totalDeclarado = barrido.total;
    } catch (e) {
      console.log(`informe: recuento de moderacion omitido (${String(e)})`);
    }
    const datos = await reunirInforme(pool, account, nombres, enGrupo, totalDeclarado);
    const dani = process.env.SAUVAGE_REPORT_DANI_CHAT_ID?.trim();
    await enviarADestinos(
      [
        ...(dani ? [{ cliente: pro, chat: async () => dani }] : []),
        { cliente: personal, chat: () => chatInforme(personal, process.env.SAUVAGE_REPORT_CHAT_ID) },
      ],
      construirInforme(datos)
    );
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error(`informe fallo: ${String(e)}`);
  process.exit(1);
});
