// CONTRACT: http.sauvage-admin.web.v1
// HTML de la web de Sauvage para admins (INFRA-2497 S1: Entrada, Hoy, Personas).
// Todo lo que viene de Telegram o de los grupos se escapa siempre.
import { escapeHtml as esc } from './security.mjs';
import { icon } from './icons.mjs';
import { formatDateTimeMadrid, formatDateTimeYearMadrid, formatTimeMadrid, formatDayMonthMadrid, exemptionActorLabel, isDeletedMember, ECHAR_MOTIVES, VERIFIED_CHAT_ID, OPEN_CHAT_ID } from './decisions.mjs';
import { kindLabel } from './problems.mjs';

const TABS = [
  { key: 'hoy', label: 'Hoy', icon: 'sun' },
  { key: 'personas', label: 'Personas', icon: 'users' },
  { key: 'baneados', label: 'Baneados', icon: 'prohibit' },
];

export function displayNameOf(member, userId) {
  if (member?.display_name) return member.display_name;
  if (member?.username) return '@' + member.username;
  return `Persona ${userId || ''}`.trim();
}

function initials(name) {
  return String(name || '?')
    .replace(/^@/, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(w => w[0].toUpperCase())
    .join('') || '?';
}

function photoDiv(userId, member, size = '') {
  const name = displayNameOf(member, userId);
  const src = `/foto/${encodeURIComponent(userId)}`;
  return `<div class="foto ${size}" role="img" aria-label="Foto de ${esc(name)}" data-iniciales="${esc(initials(name))}"><img data-src="${src}" alt="" loading="lazy"><span class="foto-pendiente" hidden>${icon('user-circle')}</span><span class="foto-iniciales" hidden>${esc(initials(name))}</span></div>`;
}

export function layout({ title, body, user, current, csrf, extraHead = '', nav: conMenu = true }) {
  const nav =
    (user &&
    `<nav class="menu tres" aria-label="Pantallas">${TABS.map(
      t => `<a class="menu-btn" href="/${t.key}" ${current === t.key ? 'aria-current="page"' : ''}>${icon(t.icon)}${t.label}</a>`
    ).join('')}</nav>`) || '';
  const cab = user
    ? `<div class="cab"><div class="marca"><img src="/estatico/logo-sauvage.png" alt="Sauvage"></div><div class="cuenta"><span class="apoyo">${esc(displayNameOf(user.member, user.id))}</span><form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="logout" type="submit" aria-label="Salir">${icon('sign-out')}Salir</button></form></div></div>`
    : '';
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} · Sauvage</title>
<link rel="icon" type="image/png" href="/estatico/favicon.png">
<link rel="apple-touch-icon" href="/estatico/favicon.png">
<link rel="stylesheet" href="/estatico/tokens.css">
<link rel="stylesheet" href="/estatico/componentes.css">
<link rel="stylesheet" href="/estatico/app.css">
<script src="https://telegram.org/js/telegram-web-app.js" defer></script>
<script src="/estatico/app.js" defer></script>
${extraHead}
</head>
<body>
<div id="raiz"><div class="lienzo" id="lienzo"><div class="app${conMenu ? '' : ' sin-menu'}">${cab}<main class="cuerpo">${body}</main>${conMenu ? nav : ''}</div></div></div>
</body>
</html>`;
}

export function entradaPage({ denied = false, botUsername }) {
  const botUrl = `https://t.me/${encodeURIComponent(botUsername)}`;
  const aviso = denied
    ? `<div role="alert" class="nota roja">${icon('lock-simple')}<div><b>No puedes entrar con esta cuenta.</b><p>Ahora mismo no eres admin del grupo de verificados. Si crees que es un error, habla con Luca.</p></div></div>`
    : '';
  const head = `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<title>Entrar · Sauvage</title>
<link rel="icon" type="image/png" href="/estatico/favicon.png">
<link rel="apple-touch-icon" href="/estatico/favicon.png">
<link rel="stylesheet" href="/estatico/tokens.css">
<link rel="stylesheet" href="/estatico/componentes.css">
<link rel="stylesheet" href="/estatico/app.css">
<script src="https://telegram.org/js/telegram-web-app.js" defer></script>
<script src="/estatico/app.js" defer></script>`;
  return `<!doctype html>
<html lang="es">
<head>
${head}
</head>
<body>
<main class="entrada">
  <img class="grande logo" src="/estatico/logo-sauvage.png" alt="Sauvage">
  <div class="pila gr">
    <div id="entrada-error">${aviso}</div>
    <h1 tabindex="-1">Ábrela desde Telegram</h1>
    <div class="pila" id="entrada-fuera">
      <p>Mira quién está en verificados. Abre el chat con <b>@${esc(botUsername)}</b> y toca el botón de abajo; también vale Telegram de escritorio.</p>
      <a class="btn" id="entrar-telegram" href="${botUrl}">${icon('telegram-logo')}Abrir Telegram</a>
    </div>
    <p class="entrada-nota">Solo entran los admins del grupo de verificados. No hace falta contraseña y nadie más ve lo que hay dentro.</p>
  </div>
</main>
</body>
</html>`;
}

export function deniedPage(cfg) {
  return layout({
    title: 'No puedes entrar',
    body: `<div class="ancho pila gr"><div role="alert" class="nota roja">${icon('lock-simple')}<div><b>No puedes entrar con esta cuenta.</b><p>Ahora mismo no eres admin del grupo de verificados. Si crees que es un error, habla con Luca.</p></div></div><a class="btn" href="/entrada">Volver</a></div>`,
    user: null,
  });
}

function cardPhotoAndName(userId, member) {
  const name = displayNameOf(member, userId);
  return `<div class="quien">${photoDiv(userId, member)}<div><h2 class="nombre">${esc(name)}</h2><p class="apoyo">Verificados</p></div></div>`;
}

function problemsHtml(problems) {
  if (!problems) return '';
  const { day, dayLabel = 'Ayer', run = null, findings = [], unavailable = false } = problems;
  const etiquetaDia = dayLabel ? dayLabel[0].toUpperCase() + dayLabel.slice(1) : 'Ayer';
  const hecho = run && run.status !== 'error' && run.status !== 'running' && run.finishedAt;
  const titulo = `<div><h2>Problemas de ayer</h2><p class="apoyo">${esc(etiquetaDia)}${hecho ? ` · La IA lo revisó el ${esc(formatDayMonthMadrid(run.finishedAt))} a las ${esc(formatTimeMadrid(run.finishedAt))}` : ''}</p><p class="apoyo">Lo revisa una IA y se le puede escapar alguno.</p></div>`;
  if (unavailable) {
    return `<section class="pila" id="problemas-ayer">${titulo}<div class="nota ambar">${icon('warning')}<div>No se han podido cargar los problemas de ayer.</div></div></section>`;
  }
  if (!run || run.status === 'running') {
    return `<section class="pila" id="problemas-ayer">${titulo}<div class="nota ambar">${icon('clock')}<div>El repaso de problemas de ayer todavía no se ha hecho.</div></div></section>`;
  }
  if (run.status === 'error') {
    return `<section class="pila" id="problemas-ayer">${titulo}<div class="nota ambar">${icon('warning')}<div>El repaso de problemas de ayer falló. No hay resultados.</div></div></section>`;
  }
  const claros = findings.filter(f => f.verdict !== 'dudoso');
  const dudosos = findings.filter(f => f.verdict === 'dudoso');
  const parcial = run.status === 'partial' ? '<p class="apoyo">El repaso no terminó entero; puede faltar algún mensaje.</p>' : '';
  if (!claros.length && !dudosos.length) {
    return `<section class="pila" id="problemas-ayer">${titulo}${parcial}<div class="nota">${icon('check-circle')}<div>Ayer no se detectaron problemas en ninguno de los dos grupos.</div></div></section>`;
  }
  const grupos = [
    { id: OPEN_CHAT_ID, nombre: 'Sauvage Club' },
    { id: VERIFIED_CHAT_ID, nombre: 'Verificados' },
  ];
  const tarjeta = f => {
    const dudoso = f.verdict === 'dudoso';
    const autor = f.senderName || 'alguien';
    const texto = String(f.messageText || '').replace(/\s+/g, ' ').trim();
    const recorte = texto.length > 280 ? `${texto.slice(0, 277)}…` : texto;
    const link = tgLink(f.conversationId, f.telegramMessageId, f.topicId);
    const cuando = f.messageAt ? formatDateTimeYearMadrid(f.messageAt) : null;
    const tipo = kindLabel(f.kind);
    const etiquetaDudoso = tipo.toLowerCase() === 'otro' ? 'otro problema' : tipo.toLowerCase();
    const cabecera = dudoso
      ? `<b>Para revisar</b> <span class="apoyo">· Puede ser ${esc(etiquetaDudoso)}</span>`
      : `<b>${esc(tipo)}</b>`;
    return `<article class="tarjeta problema"><div class="pila">
  <p>${cabecera}</p>
  <p class="apoyo problema-autor">${esc(autor)}${cuando ? ` · ${esc(cuando)}` : ''}</p>
  <blockquote class="problema-cita">«${esc(recorte)}»</blockquote>
  <p class="problema-motivo">${esc(f.reason || '')}</p>
  ${link ? `<a class="enlace" href="${esc(link)}" target="_blank" rel="noopener">Ver el mensaje</a>` : '<p class="apoyo">Este mensaje no tiene enlace.</p>'}
</div></article>`;
  };
  const porGrupo = lista => grupos
    .map(g => {
      const l = lista.filter(f => String(f.conversationId || '').includes(g.id));
      if (!l.length) return '';
      return `<div class="pila"><h3>${esc(g.nombre)}</h3>${l.map(tarjeta).join('')}</div>`;
    })
    .join('');
  const bloqueClaros = porGrupo(claros);
  const sinClaros = claros.length
    ? ''
    : `<div class="nota">${icon('check-circle')}<div>Ayer no hubo problemas claros.</div></div>`;
  const nDudosos = dudosos.length;
  const plegados = nDudosos
    ? `<details class="problema-dudosos"><summary><span>${nDudosos === 1 ? '1 mensaje dudoso.' : `${nDudosos} mensajes dudosos.`}</span> <span class="enlace problema-ver"><span class="ver-cerrado">Ver</span><span class="ver-abierto">Ocultar</span></span></summary><div class="pila">${porGrupo(dudosos)}</div></details>`
    : '';
  return `<section class="pila" id="problemas-ayer">${titulo}${parcial}${sinClaros}${bloqueClaros}${plegados}</section>`;
}

/** Línea de arriba de Hoy cuando ayer hubo problemas claros: «Ayer hubo 1 problema en Sauvage Club. Ver». */
export function avisoProblemasAyer(problems) {
  if (!problems || problems.unavailable) return '';
  const run = problems.run;
  if (!run || run.status === 'error' || run.status === 'running' || !run.finishedAt) return '';
  const find = Array.isArray(problems.findings) ? problems.findings : [];
  const claros = find.filter(f => f.verdict !== 'dudoso');
  if (!claros.length) return '';
  const grupos = [
    { id: String(OPEN_CHAT_ID), nombre: 'Sauvage Club' },
    { id: String(VERIFIED_CHAT_ID), nombre: 'Verificados' },
  ];
  const cuenta = g => claros.filter(f => String(f.conversationId || '').includes(g.id)).length;
  const con = grupos.map(g => ({ nombre: g.nombre, n: cuenta(g) })).filter(g => g.n > 0);
  // Los que no traen chat reconocible cuentan en el total aunque no se sepa el grupo.
  const total = claros.length;
  let texto;
  if (total === 1) texto = `Ayer hubo 1 problema en ${con[0]?.nombre || 'los grupos'}.`;
  else {
    const partes = con.map(g => `${g.n} en ${g.nombre}`);
    const resto = total - con.reduce((a, g) => a + g.n, 0);
    if (resto > 0) partes.push(`${resto} más`);
    texto = `Ayer hubo ${total} problemas: ${partes.join(' y ')}.`;
  }
  return `<a class="nota nota-enlace" href="#problemas-ayer">${icon('warning')}<div><b>${esc(texto)}</b> <span class="enlace">Ver</span></div></a>`;
}

export function hoyPage(d) {
  const { user, csrf, lastPasada, lastPasadaToday, stays, missingCount, baseline, yesterday, yesterdayDay, flash = null, problems = null } = d;
  let cards = d.cards;
  if (!Array.isArray(cards)) {
    const byId = new Map();
    for (const c of d.cases || []) byId.set(c.userId, { userId: c.userId, member: c.member, noFace: true, noPres: false, kinds: ['foto'], warned: null, lockedBy: null });
    if (baseline) {
      for (const m of d.newMissing || []) {
        const prev = byId.get(m.userId) || { userId: m.userId, member: m.member, noFace: false, noPres: false, kinds: [], warned: null, lockedBy: null };
        prev.noPres = true;
        byId.set(m.userId, prev);
      }
    }
    cards = [...byId.values()];
  }
  const sub = lastPasada
    ? lastPasadaToday
      ? `Repaso hecho hoy, a las ${esc(formatTimeMadrid(lastPasada))}`
      : `Último repaso: ${esc(formatDateTimeMadrid(lastPasada))}`
    : 'Aún no se ha hecho ningún repaso';

  let tit;
  let cuerpo = '';
  const nProblemas = Array.isArray(problems?.findings) ? problems.findings.filter(f => f.verdict !== 'dudoso').length : 0;
  const conProblemas = nProblemas > 0 && !problems?.unavailable;
  const repasoFalta = Boolean(problems) && (problems.unavailable || !problems.run || problems.run.status === 'error' || problems.run.status === 'running');
  if (!lastPasada && !conProblemas) {
    tit = 'Todavía no hay nada';
    cuerpo = `<div class="nota">${icon('clock')}<div>El primer repaso se hace por la mañana. Aquí saldrá quién necesita una revisión.</div></div>`;
  } else if (!lastPasada) {
    tit = 'Hay problemas de ayer que revisar';
  } else {
    const personas = cards;
    const n = personas.length;
    tit = n === 0
      ? conProblemas ? 'Hay problemas de ayer que revisar' : repasoFalta ? 'Falta el repaso de problemas de ayer' : 'Hoy no hay nada que revisar'
      : n === 1
        ? conProblemas ? 'Hay una persona y problemas que revisar' : 'Hay una persona que revisar'
        : conProblemas ? `Hay ${n} personas y problemas que revisar` : `Hay ${n} personas que revisar`;
    const viejo = lastPasadaToday
      ? ''
      : `<div class="nota ambar">${icon('clock')}<div><b>La revisión de fotos de hoy ha fallado o no se ha hecho.</b><p>Ves los datos del ${esc(formatDayMonthMadrid(lastPasada))}.</p></div></div>`;
    const tarjetas = personas
      .map(p => {
        const name = displayNameOf(p.member, p.userId);
        const motivos = [
          p.noFace ? '<p class="pasa">No se le ve la cara en la foto.</p>' : '',
          p.noPres ? '<p class="pasa">No consta presentación.</p>' : '',
          p.partialEchar
            ? `<p class="pasa">Ya no está en ${esc(p.partialEchar.ok.map(chatName).join(' y '))}. Sigue en ${esc(p.partialEchar.left.map(chatName).join(' y '))}.</p>`
            : '',
        ].join('');
        const avisoPrevio = p.warned
          ? `<p class="apoyo aviso-previa">Se le avisó hace ${p.warned.days === 1 ? '1 día' : `${p.warned.days} días`} y sigue igual.</p>`
          : '';
        const candado = p.lockedBy
          ? `<div class="nota candado">${icon('lock-simple')}<div><b>Lo decidió ${esc(p.lockedBy)}.</b> Solo Luca o Dani pueden cambiarlo.</div></div>`
          : isDeletedMember(p.member)
            ? `<div class="botones"><form method="post" action="/decision/se-queda"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(p.userId)}"><button class="btn si" type="submit">Se queda</button></form><a class="btn no" href="/decision/echar?userId=${encodeURIComponent(p.userId)}">Echar</a></div>`
            : `<div class="botones"><form method="post" action="/decision/se-queda"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(p.userId)}"><button class="btn si" type="submit">Se queda</button></form><a class="btn" href="/decision/avisar?userId=${encodeURIComponent(p.userId)}">Avisar</a><a class="btn no" href="/decision/echar?userId=${encodeURIComponent(p.userId)}">Echar</a></div>`;
        return `<article class="tarjeta" id="c-${esc(p.userId)}"><div class="quien">${photoDiv(p.userId, p.member)}<div><h2 class="nombre">${esc(name)}</h2><p class="apoyo">Verificados</p></div></div>${motivos}${avisoPrevio}${candado}<a class="enlace" href="/personas?filtro=todos#p-${esc(p.userId)}">Ver en la lista</a></article>`;
      })
      .join('');
    const linea =
      missingCount > 0
        ? `<a class="nota nota-enlace" href="/personas?filtro=presentacion">${icon('users')}<div><b>${missingCount === 1 ? 'Hay una persona sin presentación' : `Hay ${missingCount} personas sin presentación`}</b><p>Ver quiénes son.</p></div></a>`
        : `<div class="nota">${icon('check-circle')}<div>Nadie nuevo sin presentación.</div></div>`;
    cuerpo = `${viejo}${tarjetas ? `<div class="pila">${tarjetas}</div>` : ''}${linea}`;
    if (stays.size) {
      cuerpo += `<p class="apoyo">${stays.size === 1 ? 'Una persona se queda' : `${stays.size} personas se quedan`} porque lo dijeron Luca o Dani.</p>`;
    }
  }

  const msgCount = (n, kind) =>
    n === 0 ? `Ayer no se escribió ningún mensaje.` : n === 1 ? `Ayer se escribió 1 mensaje.` : `Ayer se escribieron ${n} mensajes.`;
  const resumen = lastPasada
    ? `<section class="pila"><div><h2>Resumen de ayer</h2><p class="apoyo">${esc(yesterdayDay ? yesterdayDay[0].toUpperCase() + yesterdayDay.slice(1) : 'Ayer')}</p></div>
  <div class="tarjeta"><div class="pila"><h3>Verificados</h3><p>${msgCount(yesterday.verified)}</p></div></div>
  <div class="tarjeta"><div class="pila"><h3>Sauvage Club</h3><p>${msgCount(yesterday.open)}</p></div></div></section>`
    : '';
  const privado = `<p class="apoyo privacidad">${icon('eye-slash')}<span>Aquí hay cosas privadas de la gente. No las enseñes ni las reenvíes.</span></p>`;
  const cambio = flash?.change
    ? `<form method="post" action="/decision/cambiar-se-queda" class="cambiar-fila"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(flash.change.userId)}"><input type="hidden" name="kinds" value="${esc((flash.change.kinds || []).join(','))}"><button class="btn corto" type="submit">Deshacer</button></form>`
    : '';
  const flashHtml = flash ? `<div class="nota ${flash.kind === 'error' ? 'roja' : ''}" role="${flash.kind === 'error' ? 'alert' : 'status'}">${icon(flash.kind === 'error' ? 'warning' : 'check-circle')}<div>${esc(flash.text)}${cambio}</div></div>` : '';
  const avisoAyer = avisoProblemasAyer(problems);

  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">${esc(tit)}</h1><p class="apoyo">${sub}</p></header>${flashHtml}${avisoAyer}<div class="pila">${cuerpo}</div>${problemsHtml(problems)}${resumen}${privado}</div>`;
  return layout({ title: tit, body, user, current: 'hoy', csrf });
}
function verdictTag(verdict) {
  if (verdict === 'cara') return '<span>Con foto</span>';
  if (verdict === 'sin_cara') return '<span class="falta">Foto sin cara</span>';
  if (verdict === 'dudoso') return '<span>Foto dudosa</span>';
  return '<span>Foto sin revisar</span>';
}

export function personasPage(d) {
  const { user, csrf, members, latestVerdicts, presenters, exemptions, stays, baseline, filtro } = d;
  const exMap = new Map(exemptions.map(e => [String(e.user_id), e]));
  const baselineBy = baseline?.by_name || 'Dani';
  const people = [];
  for (const [userId, m] of members) {
    if (!m || m.is_bot) continue;
    const memberName = displayNameOf(m, userId);
    const v = latestVerdicts.get(userId)?.verdict || null;
    const hasPres = presenters.has(userId);
    const exemption = exMap.get(userId) || null;
    const exempt = Boolean(exemption);
    const stay = stays.get(userId) || null;
    people.push({ userId, m, name: memberName, verdict: v, hasPres, exempt, exemption, stay });
  }
  people.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const filters = [
    { key: 'todos', label: 'Todos', fn: () => true },
    { key: 'foto', label: 'Foto sin cara', fn: p => p.verdict === 'sin_cara' },
    { key: 'presentacion', label: 'Sin presentación', fn: p => !p.hasPres },
    { key: 'queda', label: 'Se quedan', fn: p => p.stay || p.exempt },
  ];
  const counts = Object.fromEntries(filters.map(f => [f.key, people.filter(f.fn).length]));
  const active = filters.find(f => f.key === filtro) ? filtro : 'todos';
  const list = people.filter(filters.find(f => f.key === active).fn);

  const rows = list
    .map(p => {
      const tags = [
        verdictTag(p.verdict),
        p.hasPres ? '<span>Con presentación</span>' : '<span class="falta">No consta presentación</span>',
      ].join('');
      let stayTag = '';
      if (p.stay) stayTag = `<span class="dijo">Se queda porque lo dijo ${esc(p.stay.actor || 'un admin')}</span>`;
      else if (p.exempt && !p.hasPres) stayTag = `<span class="dijo">Se queda sin presentarse porque lo dijo ${esc(exemptionActorLabel(p.exemption, baselineBy))}</span>`;
      const lock = d.lockedByByUser instanceof Map ? d.lockedByByUser.get(String(p.userId)) : null;
      const lockTag = lock
        ? `<span class="dijo candado-fila">${icon('lock-simple')} Lo decidió ${esc(lock)}. Solo Luca o Dani pueden cambiarlo.</span>`
        : '';
      const seQueda = d.seQuedaByUser instanceof Map ? d.seQuedaByUser.get(String(p.userId)) : null;
      const cambiar = seQueda && !lock
        ? `<form method="post" action="/decision/cambiar-se-queda" class="cambiar-fila"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(p.userId)}"><input type="hidden" name="kinds" value="${esc((seQueda.kinds || []).join(','))}"><button class="btn corto" type="submit">Deshacer</button></form>`
        : '';
      return `<div class="fila" id="p-${esc(p.userId)}">${photoDiv(p.userId, p.m, 'm')}<div><b>${esc(p.name)}</b><span class="sino">${tags}</span>${stayTag}${lockTag}${cambiar}</div></div>`;
    })
    .join('');

  const chips = filters
    .map(f => `<a class="chip" href="/personas?filtro=${f.key}" aria-current="${active === f.key ? 'true' : 'false'}">${f.label} (${counts[f.key]})</a>`)
    .join('');

  const puedeBaseline = d.canBaseline && active === 'presentacion' && counts.presentacion > 0 && !baseline;
  const nPres = counts.presentacion;
  const textoBaseline =
    nPres === 1
      ? 'Se queda la persona que no consta presentada: ya no te avisaremos de ella. Después solo saldrán las personas nuevas que no se presenten.'
      : `Se quedan las ${nPres} personas que no constan presentadas: ya no te avisaremos de ellas. Después solo saldrán las personas nuevas que no se presenten.`;
  const baselineBox = puedeBaseline
    ? `<form method="get" action="/personas/baseline" class="pila"><button class="btn si" type="submit">Se quedan todos los de ahora</button><p class="apoyo">${textoBaseline}</p></form>`
    : '';
  const flash = Number.isFinite(d.flash) && d.flash > 0
    ? `<div class="nota">${icon('check-circle')}<div><b>Hecho. ${d.flash === 1 ? 'Una persona se queda' : `${d.flash} personas se quedan`} sin presentarse.</b></div></div>`
    : '';
  let listaHtml;
  if (!people.length) {
    listaHtml = `<div class="nota">${icon('users')}<div>Todavía no tenemos la lista del grupo. Se llena con el primer repaso.</div></div>`;
  } else if (!list.length) {
    listaHtml = `<div class="nota">${icon('users')}<div><b>No hay nadie en este filtro.</b><a class="btn" href="/personas?filtro=todos">Ver a todos</a></div></div>`;
  } else {
    listaHtml = `<div class="lista">${rows}</div>`;
  }

  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">Personas</h1><p class="apoyo">Quién está en verificados${d.fetchedAt ? `. Datos del ${esc(formatDateTimeMadrid(d.fetchedAt))}` : ''}</p></header>
${flash}
<div class="chips">${chips}</div>
${baselineBox}
${listaHtml}
${privado()}</div>`;
  return layout({ title: 'Personas', body, user, current: 'personas', csrf });
}


const CHAT_NAMES = {
  '-1003365295248': 'Verificados',
  '-1003672565710': 'Sauvage Club',
};

function chatName(chatId) {
  return CHAT_NAMES[String(chatId)] || 'el grupo';
}

function tgLink(conversationId, telegramMessageId, topicId) {
  const m = String(conversationId || '').match(/-100(\d+)/);
  const msg = Number(telegramMessageId);
  if (!m || !Number.isFinite(msg) || msg <= 0) return null;
  const topic = Number(topicId);
  if (Number.isInteger(topic) && topic > 0) return `https://t.me/c/${m[1]}/${topic}/${msg}`;
  return `https://t.me/c/${m[1]}/${msg}`;
}

function kickedEntryLine(e) {
  const quien = e.kickedByName || (e.kickedByUsername ? '@' + e.kickedByUsername : e.kickedById ? `Persona ${e.kickedById}` : null);
  if (!quien) return 'No consta quién lo echó';
  const cuando = e.kickedAt ? formatDayMonthMadrid(e.kickedAt) : null;
  return `Lo echó ${quien}${cuando ? ` · ${cuando}` : ''}`;
}

function kickedLine(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return 'No consta quién lo echó';
  if (list.length === 1) return kickedEntryLine(list[0]);
  const parts = list.map(e => `${chatName(e.chatId)}: ${kickedEntryLine(e)}`);
  const uniq = [...new Set(parts)];
  return uniq.length === 1 ? kickedEntryLine(list[0]) : uniq.join('; ');
}

function normalizeSearch(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^@/, '')
    .trim();
}

export function baneadosPage({ user, csrf, q, people, fetchedAt }) {
  const query = normalizeSearch(q);
  const list = query
    ? people.filter(p => {
        const name = normalizeSearch(p.displayName || '');
        const uname = normalizeSearch(p.username || '');
        return name.includes(query) || uname.includes(query) || String(p.userId).includes(query);
      })
    : people;

  const rows = list
    .slice(0, 200)
    .map(p => {
      const nombre = p.displayName || (p.username ? '@' + p.username : `Persona ${p.userId}`);
      const uname = p.username ? `<span class="apoyo">@${esc(p.username)}</span>` : '';
      const grupos = p.chats.map(c => chatName(c)).join(' y ');
      const kicked = kickedLine(p.entries);
      return `<a class="fila fila-enlace" href="/baneados?ver=${encodeURIComponent(p.userId)}${q ? `&q=${encodeURIComponent(q)}` : ''}">${photoDiv(p.userId, { display_name: nombre }, 'm')}<div><b>${esc(nombre)}</b>${uname ? ' ' + uname : ''}<span class="sino"><span>${esc(grupos)}</span><span>${esc(kicked)}</span></span></div></a>`;
    })
    .join('');

  let listaHtml;
  if (!people.length) {
    listaHtml = `<div class="nota">${icon('prohibit')}<div><b>Todavía no hay baneados guardados.</b><p>Se llena con el próximo repaso automático de los dos grupos.</p></div></div>`;
  } else if (!list.length) {
    listaHtml = `<div class="nota">${icon('magnifying-glass')}<div><b>No hay nadie que coincida.</b><a class="btn" href="/baneados">Ver todos</a></div></div>`;
  } else {
    listaHtml = `<div class="lista">${rows}</div>`;
  }

  const total = people.length;
  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">Baneados</h1><p class="apoyo">Quién ha sido expulsado de ${esc('Verificados')} o ${esc('Sauvage Club')}${fetchedAt ? `. Datos del ${esc(formatDateTimeMadrid(fetchedAt))}` : ''}</p></header>
<form method="get" action="/baneados" class="busca" role="search"><label class="sr" for="q">Buscar por nombre o @usuario</label><input id="q" name="q" type="search" value="${esc(q || '')}" placeholder="Nombre o @usuario" autocomplete="off"><button class="btn" type="submit" aria-label="Buscar">${icon('magnifying-glass')}Buscar</button></form>
${q && people.length ? `<p class="apoyo">${list.length === 1 ? 'Una persona' : `${list.length} personas`} de ${total}${list.length > 200 ? '. Se ven las primeras 200: afina la búsqueda' : ''}.</p>` : ''}
${listaHtml}
${privado()}</div>`;
  return layout({ title: 'Baneados', body, user, current: 'baneados', csrf });
}

export function baneadoDetailPage({ user, csrf, person, motivo, chats, messages, deduction, backQ, latestDecision = null, lockedBy = null, flash = null }) {
  const nombre = person.displayName || (person.username ? '@' + person.username : `Persona ${person.userId}`);
  const volver = `/baneados${backQ ? `?q=${encodeURIComponent(backQ)}` : ''}`;
  const filasGrupo = person.entries.length
    ? person.entries
        .map(e => {
          const quien = e.kickedByName || (e.kickedByUsername ? '@' + e.kickedByUsername : e.kickedById ? `Persona ${e.kickedById}` : null);
          const cuando = e.kickedAt ? formatDateTimeYearMadrid(e.kickedAt) : null;
          return `<li><b>${esc(chatName(e.chatId))}</b>: ${quien ? `lo echó ${esc(quien)}` : 'no consta quién lo echó'}${cuando ? `, el ${esc(cuando)}` : ''}.</li>`;
        })
        .join('')
    : '<li>Ya no está en la última lista de expulsados.</li>';
  const motivoHtml = motivo
    ? `<p><b>Motivo:</b> ${esc(motivo)}</p>`
    : `<p><b>Motivo no guardado.</b> Nadie apuntó por qué se le echó.</p>`;
  const dedupeHtml =
    !motivo && deduction?.deduction
      ? `<div class="nota ambar">${icon('warning')}<div><b>Suposición de la IA, no es un hecho.</b><p>${esc(deduction.deduction)}</p></div></div>`
      : '';
  const msgs = (messages || [])
    .map(m => {
      const href = tgLink(m.conversation_id, m.telegram_message_id, m.topic_id);
      const cuando = m.wa_timestamp ? formatDateTimeYearMadrid(m.wa_timestamp) : '';
      const texto = String(m.content || '').trim();
      const cuerpo = `<span class="apoyo">${esc(cuando)}</span><p>${esc(texto.length > 600 ? texto.slice(0, 600) + '…' : texto)}</p>`;
      return href
        ? `<li><a class="msg" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${cuerpo}<span class="apoyo">Abrir en Telegram ${icon('arrow-square-out')}</span></a></li>`
        : `<li><div class="msg">${cuerpo}</div></li>`;
    })
    .join('');
  const mensajesHtml = msgs
    ? `<ul class="mensajes">${msgs}</ul>`
    : `<div class="nota">${icon('chat-circle-dots')}<div>No tenemos mensajes suyos guardados en los grupos.</div></div>`;

  const esDejarVolver = latestDecision?.action === 'dejar_volver' && (latestDecision.outcome === 'ok' || latestDecision.outcome === 'partial');
  const esDejarVolverOk = esDejarVolver && latestDecision.outcome === 'ok';
  const esDejarVolverParcial = esDejarVolver && latestDecision.outcome === 'partial';
  const esQueSiga = latestDecision?.action === 'que_siga_fuera' && latestDecision.outcome === 'ok';
  let estado = '';
  if (esDejarVolver) {
    const links = Array.isArray(latestDecision.detail?.links) ? latestDecision.detail.links : [];
    const linkHtml = links.length
      ? links.map(l => {
          const grupo = chatName(l.chatId);
          return `<div class="pila"><p><b>Enlace de un solo uso para ${esc(grupo)}</b>${l.expiresAt ? ` <span class="apoyo">(caduca el ${esc(formatDateTimeYearMadrid(l.expiresAt))})</span>` : ''}</p><p class="carta enlace-copiar" id="enlace-${esc(l.chatId)}">${esc(l.link)}</p><button type="button" class="btn corto" data-copiar="${esc(l.link)}">Copiar enlace</button><p class="apoyo">La web no lo envía: mándaselo tú. Solo vale para una persona.</p></div>`;
        }).join('')
      : `<p class="apoyo">No se ha podido conseguir el enlace. Crea uno desde Telegram.</p>`;
    if (esDejarVolverOk) {
      estado = `<div class="nota">${icon('check-circle')}<div><b>Ya puede volver.</b><p>${esc(latestDecision.actor_name || 'Un admin')} le quitó el bloqueo ${latestDecision.at ? `el ${esc(formatDateTimeYearMadrid(latestDecision.at))}` : ''}. No se le envió ningún aviso.</p></div></div>
<section class="pila"><h2>Si hace falta el enlace</h2>${linkHtml}</section>`;
    } else {
      const results = Array.isArray(latestDecision.detail?.chats) ? latestDecision.detail.chats : [];
      const okIds = results.filter(r => r?.ok).map(r => String(r.chatId));
      const leftIds = results.filter(r => r && !r.ok).map(r => String(r.chatId));
      const okNames = okIds.map(chatName).join(' y ');
      const leftNames = leftIds.map(chatName).join(' y ');
      const enlaces = links.length ? `<section class="pila"><h2>Si hace falta el enlace</h2>${linkHtml}</section>` : '';
      estado = `<div class="nota ambar">${icon('warning')}<div><b>Sigue expulsado de ${esc(leftNames || 'algún grupo')}.</b><p>${okNames ? `Ya puede volver a ${esc(okNames)}. ` : ''}Pulsa «Dejar volver» para terminar. No se le ha enviado ningún aviso.</p></div></div>${enlaces}`;
    }
  } else if (esQueSiga) {
    estado = `<div class="nota">${icon('prohibit')}<div><b>Decidieron que siga fuera.</b><p>${esc(latestDecision.actor_name || 'Un admin')}${latestDecision.at ? ` · ${esc(formatDateTimeYearMadrid(latestDecision.at))}` : ''}. No se le ha quitado el bloqueo.</p></div></div>`;
  }
  let acciones = '';
  if (!esDejarVolverOk) {
    if (lockedBy) {
      acciones = `<div class="nota candado">${icon('lock-simple')}<div><b>Lo decidió ${esc(lockedBy)}.</b> Solo Luca o Dani pueden cambiarlo.</div></div>`;
    } else {
      acciones = `<div class="pila"><a class="btn si" href="/decision/dejar-volver?ver=${encodeURIComponent(person.userId)}">Dejar volver</a><form method="post" action="/decision/que-siga-fuera"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(person.userId)}"><button class="btn" type="submit">Que siga fuera</button></form></div>`;
    }
  }
  const flashHtml = flash ? `<div class="nota ${flash.kind === 'error' ? 'roja' : ''}" role="${flash.kind === 'error' ? 'alert' : 'status'}">${icon(flash.kind === 'error' ? 'warning' : 'check-circle')}<div>${esc(flash.text)}</div></div>` : '';

  const body = `<div class="ancho pila gr"><header><a class="volver" href="${volver}">${icon('arrow-left')}Volver a Baneados</a><div class="quien">${photoDiv(person.userId, { display_name: nombre })}<div><h1 tabindex="-1">${esc(nombre)}</h1>${person.username ? `<p class="apoyo">@${esc(person.username)}</p>` : ''}</div></div><p class="apoyo aviso-foto" hidden>No se ha podido cargar la foto</p></header>
${flashHtml}${estado}
<section class="ficha pila"><h2>Quién lo echó y cuándo</h2><ul class="lista-simple">${filasGrupo}</ul>${motivoHtml}${dedupeHtml}</section>
<section class="decisiones pila">${acciones}</section>
<section class="pila"><h2>Sus últimos mensajes</h2>${mensajesHtml}</section>
${privado()}</div>`;
  return layout({ title: nombre, body, user, current: 'baneados', csrf });
}

export function decisionAvisoPage({ user, csrf, targetId, name, kinds, text, back = '/hoy' }) {
  const body = `<div class="ancho pila gr"><header><a class="volver" href="${esc(back)}">${icon('arrow-left')}Volver</a><h1 tabindex="-1">¿Avisar a ${esc(name)}?</h1></header>
<section class="pila"><h2>Este es el mensaje, tal cual le llega</h2>
<form method="post" action="/decision/avisar" class="pila"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(targetId)}">
<label class="sr" for="texto-aviso">Texto del aviso</label><textarea id="texto-aviso" name="text" maxlength="2000" rows="8" required>${esc(text)}</textarea>
<p class="apoyo">Lo manda Sauvage por privado desde @sauvageadminbot. Nadie más del grupo lo ve. Puedes cambiar el texto antes de enviarlo.</p>
<div class="pila"><button class="btn si" type="submit">Avisar a ${esc(name)}</button><a class="btn" href="${esc(back)}">No avisar</a></div></form></section>
${privado()}</div>`;
  return layout({ title: `Avisar a ${name}`, body, user, current: 'hoy', csrf, nav: false });
}

export function decisionEcharPage({ user, csrf, targetId, name, kinds, selected = '', bothGroups = false, chatId, groupName, back = '/hoy' }) {
  const motivos = ECHAR_MOTIVES.map(m => `<label class="chip motivo-opcion"><input type="radio" name="reason" value="${esc(m)}" ${selected === m ? 'checked' : ''} required>${esc(m)}</label>`).join('');
  const body = `<div class="ancho pila gr"><header><a class="volver" href="${esc(back)}">${icon('arrow-left')}Volver</a><h1 tabindex="-1">¿Echar a ${esc(name)}?</h1></header>
<section class="pila"><h2>Esto es lo que va a pasar</h2><ul class="pasara"><li>${esc(name)} sale de ${esc(groupName)} ahora mismo.</li><li>No podrá volver hasta que un admin toque «Dejar volver».</li><li>No se le envía ningún mensaje.</li><li>Queda apuntado quién lo decidió, cuándo y el motivo.</li></ul></section>
<form method="post" action="/decision/echar" class="pila"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="userId" value="${esc(targetId)}"><input type="hidden" name="chatId" value="${esc(chatId)}">
<fieldset class="pila motivos"><legend><b>Motivo (elige uno)</b></legend><div class="chips">${motivos}</div></fieldset>
<label class="check"><input type="checkbox" name="bothGroups" value="1" ${bothGroups ? 'checked' : ''}> Echar de los dos grupos</label>
<div class="pila"><button class="btn no lleno" type="submit">Sí, echar a ${esc(name)}</button><a class="btn" href="${esc(back)}">No, volver</a></div></form>
${privado()}</div>`;
  return layout({ title: `Echar a ${name}`, body, user, current: 'hoy', csrf, nav: false });
}

export function decisionDejarVolverPage({ user, csrf, person, back = '/baneados' }) {
  const nombre = person.displayName || (person.username ? '@' + person.username : `Persona ${person.userId}`);
  const grupos = person.chats.map(c => chatName(c)).join(' y ');
  const body = `<div class="ancho pila gr"><header><a class="volver" href="${esc(back)}">${icon('arrow-left')}Volver</a><h1 tabindex="-1">¿Dejar volver a ${esc(nombre)}?</h1></header>
<section class="pila"><h2>Esto es lo que va a pasar</h2><ul class="pasara"><li>Se le quita el bloqueo en ${esc(grupos)}.</li><li><b>No se le mete en el grupo:</b> tendrá que entrar por su cuenta.</li><li><b>No se le manda ningún aviso.</b></li><li>Queda apuntado quién lo decidió y cuándo.</li></ul></section>
<section class="pila"><h2>Si hace falta el enlace</h2><p class="apoyo">Al confirmar se creará un enlace de un solo uso para cada grupo, que caduca a las 24 h. Lo verás en la ficha para copiarlo. La web no lo envía.</p></section>
<form method="post" action="/decision/dejar-volver" class="pila"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="ver" value="${esc(person.userId)}"><div class="pila"><button class="btn si" type="submit">Sí, dejar volver</button><a class="btn" href="${esc(back)}">No, volver</a></div></form>
${privado()}</div>`;
  return layout({ title: `Dejar volver a ${nombre}`, body, user, current: 'baneados', csrf, nav: false });
}
function privado() {
  return `<p class="apoyo privacidad">${icon('eye-slash')}<span>Aquí hay cosas privadas de la gente. No las enseñes ni las reenvíes.</span></p>`;
}

export function baselineConfirmPage({ user, csrf, count }) {
  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">¿Se quedan todos los de ahora?</h1><p class="apoyo">Personas sin presentación en verificados</p></header>
<div class="nota ambar">${icon('warning')}<div><b>${count === 1 ? 'Hay una persona que no consta presentada.' : `Hay ${count} personas que no constan presentadas.`}</b><p>Si confirmas, ${count === 1 ? 'se queda sin presentarse: ya no te avisaremos de ella' : `se quedan las ${count} sin presentarse: ya no te avisaremos de ellas`}. Después solo saldrán las personas nuevas que no se presenten. Queda apuntado quién lo decidió.</p></div></div>
<form method="post" action="/personas/baseline" class="pila"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="btn si" type="submit">Sí, se quedan todos los de ahora</button><a class="btn" href="/personas?filtro=presentacion">No, volver</a></form></div>`;
  return layout({ title: 'Se quedan todos los de ahora', body, user, current: 'personas', csrf, nav: false });
}

export function baselineDonePage({ user, csrf, baseline }) {
  const who = baseline?.by_name || 'un admin';
  const when = baseline?.at ? formatDateTimeMadrid(baseline.at) : '';
  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">Ya está hecho</h1></header>
<div class="nota">${icon('check-circle')}<div><b>${esc(who)} ya decidió que se quedaran los ${Number(baseline?.count || 0)} que no constaban presentados${when ? ` (${esc(when)})` : ''}.</b><p>Después solo salen las personas nuevas que no se presenten.</p></div></div>
<a class="btn" href="/personas?filtro=presentacion">Volver a Personas</a></div>`;
  return layout({ title: 'Ya está hecho', body, user, current: 'personas', csrf });
}

export function errorPage({ message = 'Algo ha fallado. Prueba otra vez.', hint = 'El fallo es nuestro. Prueba otra vez en un momento.', back = true }) {
  return layout({
    title: 'Error',
    body: `<div class="ancho pila gr"><div role="alert" class="nota roja">${icon('warning')}<div><b>${esc(message)}</b>${hint ? `<p>${esc(hint)}</p>` : ''}</div></div><a class="btn" href="${back ? '/hoy' : '/entrada'}">${back ? 'Probar otra vez' : 'Volver'}</a></div>`,
    user: null,
  });
}
