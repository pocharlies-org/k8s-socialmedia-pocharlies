import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as MinIO from 'minio';

/**
 * INFRA-1827: el informe diario se entrega como artifact HTML autocontenido
 * (pagina privada en artifacts.e-dani.com) y solo se manda su enlace al DM de
 * Dani. El artifact lleva por persona su nombre visible y @username (nunca el
 * id numerico como identificador), la foto de perfil en cuestion, si se le ha
 * enviado notificacion (cual y cuando), si nos ha hablado y el motivo del
 * veredicto o de la ambiguedad.
 *
 * Publicacion: mismo objeto que escribe la tool `publish_html` de ofimatica
 * (`dgx-infra/k8s/apps/ofimatica/artifacts.py`, `_publish_private`):
 *   u/<slug>/.acl.json  (ACL primero, mismo ttl)  -> owner google:<correo>
 *   u/<slug>/index.html
 * con etiqueta `ttl=<days>` y la regla de lifecycle `ttl-<days>d` asegurada.
 * Usa la misma credencial S3 del namespace (`socialmedia-s3-ovh`, item
 * `ovh-object-storage-s3`, la que usa ofimatica): el CronJob no necesita JWT
 * ni pasar por el AgentGateway.
 */

export interface NotificacionPersona {
  /** dm (guia por DM) | link (enlace de invitacion por DM). */
  accion: string;
  at: string;
}

export interface ConversacionPersona {
  total: number;
  ultimo?: string;
  /** Ultimos mensajes suyos (como mucho 3). */
  textos: string[];
}

export interface PersonaArtefacto {
  id: string;
  /** Nombre visible (vacio si no consta). */
  nombre: string;
  /** `@usuario` (vacio si no tiene). */
  username: string;
  /** Motivo del ultimo veredicto guardado (texto bruto del modelo). */
  motivo: string;
  /** Fotos de perfil (base64 jpeg); solo se muestra la decisiva. */
  fotos: string[];
  /** Indice 1-based de la foto que motivo el veredicto; null = la primera. */
  decisiva: number | null;
  notificaciones: NotificacionPersona[];
  hablado: ConversacionPersona;
}

export interface EntradaArtefacto {
  persona: PersonaArtefacto;
  /** Motivo concreto por el que sale en esta seccion. */
  motivo: string;
  /** Aclaracion (p. ej. decision del candidato). */
  nota?: string;
}

export interface ModeloArtefacto {
  titulo: string;
  generadoAt: string;
  total: number;
  auditados: number;
  incompleta?: string;
  incumplidores: EntradaArtefacto[];
  reingresos: EntradaArtefacto[];
  pendientes: EntradaArtefacto[];
  ambiguedades: EntradaArtefacto[];
  moderacion?: {
    candidatos: number;
    avisados: number;
    expulsados: number;
    sinAccion: EntradaArtefacto[];
    candidatosDetalle: EntradaArtefacto[];
  };
}

const NOMBRES_ACCION: Record<string, string> = {
  dm: 'Guia por DM',
  link: 'Enlace de invitacion por DM',
};

export function escaparHtml(texto: string): string {
  return texto
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fechaCorta(iso: string | undefined): string {
  if (!iso) return 'sin fecha';
  const limpio = iso
    .replace('T', ' ')
    .replace(/\.\d+Z?$/, '')
    .replace(/Z$/, '');
  return `${limpio.slice(0, 16)} UTC`;
}

/** Identificador visible de la persona: nombre y @username, nunca el id numerico. */
export function nombreVisible(p: PersonaArtefacto): string {
  const partes = [p.nombre.trim(), p.username.trim()].filter(Boolean);
  return partes.length ? partes.join(' ') : 'Sin nombre';
}

function fotoDe(p: PersonaArtefacto): { base64: string; indice: number; total: number } | null {
  if (!p.fotos.length) return null;
  const indice = Math.min(Math.max(p.decisiva ?? 1, 1), p.fotos.length);
  return { base64: p.fotos[indice - 1], indice, total: p.fotos.length };
}

function bloqueNotificacion(p: PersonaArtefacto): string {
  if (!p.notificaciones.length)
    return '<p class="dato"><span class="etiqueta">Notificacion</span> Sin notificacion</p>';
  const items = p.notificaciones
    .map(
      n =>
        `<li>${escaparHtml(NOMBRES_ACCION[n.accion] ?? n.accion)} — ${escaparHtml(fechaCorta(n.at))}</li>`
    )
    .join('');
  return `<div class="dato"><span class="etiqueta">Notificacion</span><ul class="lista-dato">${items}</ul></div>`;
}

function bloqueHablado(p: PersonaArtefacto): string {
  if (!p.hablado.total)
    return '<p class="dato"><span class="etiqueta">Nos ha hablado</span> No consta</p>';
  const textos = p.hablado.textos.length
    ? `<ul class="lista-dato">${p.hablado.textos
        .map(t => `<li>«${escaparHtml(t.length > 240 ? `${t.slice(0, 237)}...` : t)}»</li>`)
        .join('')}</ul>`
    : '';
  return `<div class="dato"><span class="etiqueta">Nos ha hablado</span> Si — ${p.hablado.total} mensaje${p.hablado.total === 1 ? '' : 's'} (ultimo ${escaparHtml(fechaCorta(p.hablado.ultimo))})${textos}</div>`;
}

function tarjeta(e: EntradaArtefacto, clase: string): string {
  const p = e.persona;
  const foto = fotoDe(p);
  const img = foto
    ? `<figure class="foto"><img loading="lazy" alt="Foto de perfil de ${escaparHtml(nombreVisible(p))}" src="data:image/jpeg;base64,${foto.base64}"><figcaption>Foto ${foto.indice}/${foto.total} (la que motiva el veredicto)</figcaption></figure>`
    : '<figure class="foto sin-foto"><div class="marco">Sin foto</div><figcaption>No hay foto disponible</figcaption></figure>';
  const veredicto =
    p.motivo && p.motivo !== e.motivo
      ? `<p class="dato"><span class="etiqueta">Veredicto</span> ${escaparHtml(p.motivo)}</p>`
      : '';
  const nota = e.nota ? `<p class="nota">${escaparHtml(e.nota)}</p>` : '';
  return `<article class="persona ${clase}">
  ${img}
  <div class="cuerpo">
    <h3>${escaparHtml(nombreVisible(p))}</h3>
    <p class="dato"><span class="etiqueta">Motivo</span> ${escaparHtml(e.motivo || 'sin motivo registrado')}</p>
    ${veredicto}
    ${bloqueNotificacion(p)}
    ${bloqueHablado(p)}
    ${nota}
  </div>
</article>`;
}

function seccion(id: string, titulo: string, entradas: EntradaArtefacto[], vacio: string): string {
  const contenido = entradas.length
    ? entradas.map(e => tarjeta(e, '')).join('\n')
    : `<p class="vacio">${escaparHtml(vacio)}</p>`;
  return `<section id="${id}" class="seccion">
  <div class="cabecera-seccion"><h2>${escaparHtml(titulo)}</h2><span class="cuenta">${entradas.length}</span></div>
  ${contenido}
</section>`;
}

export function construirArtefacto(m: ModeloArtefacto): string {
  const secciones = [
    seccion('incumplidores', 'Incumplidores', m.incumplidores, 'Ninguno hoy.'),
    seccion('reingresos', 'Reingresos', m.reingresos, 'Ninguno hoy.'),
    seccion('pendientes', 'Pendientes', m.pendientes, 'Ninguno hoy.'),
    seccion('ambiguedades', 'Ambiguedades', m.ambiguedades, 'Ninguna hoy.'),
  ];
  if (m.moderacion) {
    const mo = m.moderacion;
    secciones.push(
      `<section id="moderacion" class="seccion">
  <div class="cabecera-seccion"><h2>Moderacion</h2></div>
  <p class="resumen">candidatos=${mo.candidatos} avisados=${mo.avisados} expulsados=${mo.expulsados}</p>
  ${seccion('sin-accion', `Candidatos sin accion (${mo.sinAccion.length})`, mo.sinAccion, 'Ninguno.')}
  ${seccion('candidatos', `Candidatos (${mo.candidatosDetalle.length})`, mo.candidatosDetalle, 'Ninguno.')}
</section>`
    );
  }
  const cabecera = `Informe Sauvage · verificacion de cara visible · total=${m.total} auditados=${m.auditados}${
    m.incompleta ? ` · LECTURA INCOMPLETA (${m.incompleta})` : ''
  }`;
  const nav = ['incumplidores', 'reingresos', 'pendientes', 'ambiguedades']
    .concat(m.moderacion ? ['moderacion', 'candidatos'] : [])
    .map(id => `<a href="#${id}">${id}</a>`)
    .join('');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaparHtml(m.titulo)}</title>
<style>
:root { --fondo:#f6f4ef; --tinta:#1e1c19; --tenue:#6b655c; --papel:#fffdf9; --borde:#dcd6cb; --acento:#8a3324; }
@media (prefers-color-scheme: dark) {
  :root { --fondo:#141311; --tinta:#f0ede6; --tenue:#a39c90; --papel:#1d1b18; --borde:#34302a; --acento:#d98b72; }
}
* { box-sizing: border-box; }
body { margin:0; background:var(--fondo); color:var(--tinta); font-family: "Iowan Old Style", "Palatino Linotype", Georgia, serif; line-height:1.55; }
header.portada { padding: 3rem 1.5rem 1.5rem; max-width: 1080px; margin: 0 auto; }
h1 { font-size: clamp(1.8rem, 4vw, 2.8rem); margin: 0 0 .5rem; letter-spacing: -.01em; }
.resumen, .meta { color: var(--tenue); font-family: ui-sans-serif, system-ui, sans-serif; font-size: .95rem; margin: .25rem 0; }
.incompleta { color: var(--acento); font-weight: 600; }
nav { display:flex; flex-wrap:wrap; gap:.5rem; padding: 0 1.5rem 1.5rem; max-width: 1080px; margin: 0 auto; font-family: ui-sans-serif, system-ui, sans-serif; }
nav a { color: var(--tinta); text-decoration: none; border: 1px solid var(--borde); border-radius: 999px; padding: .3rem .8rem; background: var(--papel); }
main { max-width: 1080px; margin: 0 auto; padding: 0 1.5rem 4rem; }
.seccion { margin: 2.5rem 0; scroll-margin-top: 1rem; }
.cabecera-seccion { display:flex; align-items:baseline; gap:.75rem; border-bottom: 1px solid var(--borde); padding-bottom:.4rem; margin-bottom: 1rem; }
h2 { font-size: 1.5rem; margin:0; }
h3 { font-size: 1.15rem; margin: 0 0 .4rem; }
.cuenta { font-family: ui-sans-serif, system-ui, sans-serif; color: var(--tenue); }
.persona { display:grid; grid-template-columns: 132px 1fr; gap: 1.2rem; background: var(--papel); border: 1px solid var(--borde); border-radius: 14px; padding: 1rem; margin: .8rem 0; }
.foto { margin:0; }
.foto img { width: 132px; height: 132px; object-fit: cover; border-radius: 10px; display:block; border: 1px solid var(--borde); }
.foto figcaption { font-family: ui-sans-serif, system-ui, sans-serif; font-size: .72rem; color: var(--tenue); margin-top:.35rem; }
.sin-foto .marco { width:132px; height:132px; border-radius:10px; border:1px dashed var(--borde); display:flex; align-items:center; justify-content:center; color:var(--tenue); font-family: ui-sans-serif, system-ui, sans-serif; font-size:.8rem; }
.dato { margin: .3rem 0; font-size: .95rem; }
.etiqueta { font-family: ui-sans-serif, system-ui, sans-serif; font-size: .72rem; letter-spacing: .04em; text-transform: uppercase; color: var(--tenue); margin-right: .4rem; }
.lista-dato { margin: .2rem 0 .2rem 1.1rem; padding:0; font-size: .92rem; }
.nota { font-family: ui-sans-serif, system-ui, sans-serif; font-size: .85rem; color: var(--acento); margin:.4rem 0 0; }
.vacio { color: var(--tenue); font-style: italic; }
@media (max-width: 640px) { .persona { grid-template-columns: 1fr; } .foto img, .sin-foto .marco { width: 100%; height: 220px; } }
</style>
</head>
<body>
<header class="portada">
<h1>${escaparHtml(m.titulo)}</h1>
<p class="resumen${m.incompleta ? ' incompleta' : ''}">${escaparHtml(cabecera)}</p>
<p class="meta">Generado ${escaparHtml(fechaCorta(m.generadoAt))}</p>
</header>
<nav>${nav}</nav>
<main>
${secciones.join('\n')}
</main>
</body>
</html>
`;
}

export interface ConfigPublicacion {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  ownerEmail: string;
  baseUrl: string;
  days: number;
}

export function configPublicacionDesdeEntorno(env: NodeJS.ProcessEnv): ConfigPublicacion {
  const days = Number(env.SAUVAGE_ARTIFACT_DAYS?.trim() || '7');
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    throw new Error(`SAUVAGE_ARTIFACT_DAYS invalido: ${env.SAUVAGE_ARTIFACT_DAYS}`);
  }
  const cfg: ConfigPublicacion = {
    endpoint: env.S3_ENDPOINT?.trim() || 'https://s3.sbg.io.cloud.ovh.net',
    region: env.S3_REGION?.trim() || 'sbg',
    bucket: env.SAUVAGE_ARTIFACT_BUCKET?.trim() || 'artifacts',
    accessKey: env.AWS_ACCESS_KEY_ID?.trim() || '',
    secretKey: env.AWS_SECRET_ACCESS_KEY?.trim() || '',
    ownerEmail: env.SAUVAGE_ARTIFACT_OWNER_EMAIL?.trim() || 'me@e-dani.com',
    baseUrl: (env.SAUVAGE_ARTIFACT_BASE_URL?.trim() || 'https://artifacts.e-dani.com').replace(
      /\/+$/,
      ''
    ),
    days,
  };
  if (!cfg.accessKey || !cfg.secretKey) {
    throw new Error('credenciales S3 vacias (AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)');
  }
  return cfg;
}

/** Nombres que el portero reserva para sus rutas (`artifacts.object-layout.v1`). */
const NOMBRES_RESERVADOS = new Set(['admin', 'dex', 'artifacts', 'oauth2-artifacts']);

export function nombreArtifact(titulo: string, sufijo = randomBytes(4).toString('hex')): string {
  const stem =
    titulo
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'artifact';
  if (NOMBRES_RESERVADOS.has(stem)) {
    throw new Error(`nombre reservado por el portero: ${stem}; elige otro`);
  }
  return `${stem}-${sufijo}`;
}

export interface AlmacenArtefactos {
  putObject(
    bucket: string,
    key: string,
    data: Buffer,
    contentType: string,
    tags?: Record<string, string>
  ): Promise<void>;
  ensureTtlRule(bucket: string, days: number): Promise<void>;
}

function almacenMinio(cfg: ConfigPublicacion): AlmacenArtefactos {
  const url = new URL(cfg.endpoint);
  const client = new MinIO.Client({
    endPoint: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    useSSL: url.protocol === 'https:',
    accessKey: cfg.accessKey,
    secretKey: cfg.secretKey,
    region: cfg.region,
  });
  return {
    async putObject(bucket, key, data, contentType, tags) {
      await client.putObject(bucket, key, data, data.length, { 'Content-Type': contentType });
      if (tags) await client.setObjectTagging(bucket, key, tags, {} as never);
    },
    async ensureTtlRule(bucket, days) {
      const id = `ttl-${days}d`;
      let lc: { Rule?: unknown } | null = null;
      try {
        lc = (await client.getBucketLifecycle(bucket)) as { Rule?: unknown } | null;
      } catch (e) {
        if (!/NoSuchLifecycle/i.test(String(e))) throw e;
      }
      const raw = lc?.Rule;
      const rules: Array<Record<string, unknown>> = Array.isArray(raw)
        ? (raw as Array<Record<string, unknown>>)
        : raw
          ? [raw as Record<string, unknown>]
          : [];
      if (rules.some(r => r.ID === id)) return;
      rules.push({
        ID: id,
        Filter: { Tag: { Key: 'ttl', Value: String(days) } },
        Status: 'Enabled',
        Expiration: { Days: days },
      });
      await client.setBucketLifecycle(bucket, { Rule: rules } as never);
    },
  };
}

export interface ResultadoPublicacion {
  url: string;
  expiresOn: string | null;
  slug: string;
}

export async function publicarArtefacto(
  html: string,
  title: string,
  cfg: ConfigPublicacion,
  store?: AlmacenArtefactos
): Promise<ResultadoPublicacion> {
  const data = Buffer.from(html, 'utf8');
  if (!data.length) throw new Error('artifact vacio');
  const slug = nombreArtifact(title);
  const expiresOn =
    cfg.days > 0 ? new Date(Date.now() + cfg.days * 86_400_000).toISOString().slice(0, 10) : null;
  const acl = JSON.stringify({
    owner: `google:${cfg.ownerEmail.toLowerCase()}`,
    users: [],
    groups: [],
    expires: expiresOn,
  });
  const tags = cfg.days > 0 ? { ttl: String(cfg.days) } : undefined;
  const s = store ?? almacenMinio(cfg);
  if (cfg.days > 0) {
    try {
      await s.ensureTtlRule(cfg.bucket, cfg.days);
    } catch (e) {
      console.error(`artifact: no se pudo asegurar la regla ttl-${cfg.days}d (${String(e)})`);
    }
  }
  // ACL primero: un objeto sin ACL es un 403 para todos (misma regla que ofimatica).
  await s.putObject(
    cfg.bucket,
    `u/${slug}/.acl.json`,
    Buffer.from(acl, 'utf8'),
    'application/json',
    tags
  );
  await s.putObject(cfg.bucket, `u/${slug}/index.html`, data, 'text/html; charset=utf-8', tags);
  return { url: `${cfg.baseUrl}/${slug}`, expiresOn, slug };
}

export function tituloInforme(fecha: Date): string {
  return `Informe Sauvage ${fecha.toISOString().slice(0, 10)}`;
}

/** Indice 1-based de la foto que decidio el veredicto (`foto i/n:` en raw_text). */
export function fotoDecisiva(rawText: string | undefined): number | null {
  if (!rawText) return null;
  const m = rawText.match(/foto\s+(\d+)\s*\/\s*(\d+)/i);
  if (!m) return null;
  const i = Number(m[1]);
  return Number.isInteger(i) && i > 0 ? i : null;
}

export interface OpcionesFotos {
  /** Directorio de fotos de la pasada (para no volver a pedirlas a Telegram). */
  fotosDir: string;
  buscarFotos: (
    userId: string,
    username?: string | null
  ) => Promise<{ ok: true; fotos: string[] } | { ok: false; causa: string }>;
}

/** Personas unicas del modelo, en orden de aparicion. */
export function personasDelModelo(m: ModeloArtefacto): PersonaArtefacto[] {
  const vistas = new Set<string>();
  const out: PersonaArtefacto[] = [];
  const add = (e: EntradaArtefacto) => {
    if (vistas.has(e.persona.id)) return;
    vistas.add(e.persona.id);
    out.push(e.persona);
  };
  for (const lista of [
    m.incumplidores,
    m.reingresos,
    m.pendientes,
    m.ambiguedades,
    m.moderacion?.sinAccion ?? [],
    m.moderacion?.candidatosDetalle ?? [],
  ]) {
    lista.forEach(add);
  }
  return out;
}

/**
 * Adjunta a cada persona la foto que motiva su veredicto: primero la que
 * guardo la pasada en /tmp/sauvage-fotos (sin volver a pedirla a Telegram) y,
 * si no esta en disco (candidatos de dias anteriores), por el conector con el
 * mismo buscador de la pasada. Un fallo de foto no tumba el informe.
 */
export async function asignarFotos(m: ModeloArtefacto, opts: OpcionesFotos): Promise<void> {
  for (const p of personasDelModelo(m)) {
    const decisiva = p.decisiva ?? 1;
    for (const n of [decisiva, 1]) {
      const ruta = join(opts.fotosDir, `${p.id}-${n}.jpg`);
      if (existsSync(ruta)) {
        p.fotos = [readFileSync(ruta).toString('base64')];
        p.decisiva = 1;
        break;
      }
    }
    if (p.fotos.length) continue;
    try {
      const r = await opts.buscarFotos(p.id, p.username ? p.username.replace(/^@/, '') : null);
      if (r.ok) {
        p.fotos = r.fotos;
        p.decisiva = Math.min(Math.max(decisiva, 1), r.fotos.length);
      } else {
        console.log(`informe: foto no disponible ID=${p.id} (${r.causa})`);
      }
    } catch (e) {
      console.log(`informe: foto no disponible ID=${p.id} (${String(e)})`);
    }
  }
}
