import { Pool } from 'pg';
import { ConnectorClient, barrerParticipantes, buscadorFotos } from './connector-client';
import { configComun } from './config';
import { identidadesDe, reunirArtefacto, entregarInforme } from './informe';
import {
  asignarFotos,
  configPublicacionDesdeEntorno,
  construirArtefacto,
  publicarArtefacto,
  tituloInforme,
} from './artefacto';

/**
 * Entrada que lanza la sesion de opencode al cerrar la pasada (despues de
 * revisar los casos dudosos): reune los apartados desde el estado de hoy,
 * construye el artifact HTML autocontenido y manda SOLO al DM de Dani
 * (SAUVAGE_REPORT_DANI_CHAT_ID, conector `professional`) el enlace. El grupo
 * de admins ya no recibe el informe (INFRA-1827).
 *   node --import tsx src/main-informe.ts
 */
async function main(): Promise<void> {
  const cfg = configComun(process.env);
  if (!cfg.connectorSecret) throw new Error('CONNECTOR_SHARED_SECRET vacio');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL vacio');
  const chatDani = process.env.SAUVAGE_REPORT_DANI_CHAT_ID?.trim();
  if (!chatDani) throw new Error('SAUVAGE_REPORT_DANI_CHAT_ID vacio');
  const pro = new ConnectorClient({
    baseUrl: cfg.connectorProUrl,
    sharedSecret: cfg.connectorSecret,
  });
  const personal = new ConnectorClient({
    baseUrl: cfg.connectorPersonalUrl,
    sharedSecret: cfg.connectorSecret,
  });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    // Recuento de moderacion (INFRA-1561 C3): quien sigue dentro del grupo. Se
    // pide al conector `professional` (el del grupo); si falla, el informe sale
    // sin el apartado (fallo blando: no tumba el envio a Dani).
    // La misma lista da los nombres visibles y @username (INFRA-1777).
    let enGrupo: Set<string> | undefined;
    let identidades = new Map<string, { nombre: string; username: string }>();
    let totalDeclarado: number | undefined;
    try {
      const barrido = await barrerParticipantes(pro, cfg.group);
      enGrupo = new Set(barrido.participantes.map(p => p.id));
      identidades = identidadesDe(barrido.participantes);
      totalDeclarado = barrido.total;
    } catch (e) {
      console.log(`informe: recuento de moderacion omitido (${String(e)})`);
    }
    const modelo = await reunirArtefacto(pool, cfg.account, identidades, enGrupo, totalDeclarado);
    const titulo = tituloInforme(new Date());
    modelo.titulo = titulo;
    await asignarFotos(modelo, {
      fotosDir: process.env.SAUVAGE_FOTOS_DIR ?? '/tmp/sauvage-fotos',
      buscarFotos: buscadorFotos(pro, personal, cfg.group),
    });
    const html = construirArtefacto(modelo);
    const pub = configPublicacionDesdeEntorno(process.env);
    await entregarInforme({
      pro,
      chatDani,
      html,
      titulo,
      publicar: (h, t) => publicarArtefacto(h, t, pub),
    });
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error(`informe fallo: ${String(e)}`);
  process.exit(1);
});
