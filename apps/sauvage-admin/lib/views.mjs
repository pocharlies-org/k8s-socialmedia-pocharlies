// CONTRACT: http.sauvage-admin.web.v1
// HTML de la web de Sauvage para admins (INFRA-2497 S1: Entrada, Hoy, Personas).
// Todo lo que viene de Telegram o de los grupos se escapa siempre.
import { escapeHtml as esc } from './security.mjs';
import { icon } from './icons.mjs';
import { formatDateTimeMadrid, formatDateTimeYearMadrid, formatTimeMadrid, formatDayMonthMadrid } from './decisions.mjs';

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

export function layout({ title, body, user, current, csrf, extraHead = '' }) {
  const nav =
    (user &&
    `<nav class="menu tres" aria-label="Pantallas">${TABS.map(
      t => `<a class="menu-btn" href="/${t.key}" ${current === t.key ? 'aria-current="page"' : ''}>${icon(t.icon)}${t.label}</a>`
    ).join('')}</nav>`) || '';
  const cab = user
    ? `<div class="cab"><div class="marca">Sauvage</div><div class="cuenta"><span class="apoyo">${esc(displayNameOf(user.member, user.id))}</span><form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="logout" type="submit" aria-label="Salir">${icon('sign-out')}Salir</button></form></div></div>`
    : '';
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} · Sauvage</title>
<link rel="stylesheet" href="/estatico/tokens.css">
<link rel="stylesheet" href="/estatico/componentes.css">
<link rel="stylesheet" href="/estatico/app.css">
<script src="/estatico/app.js" defer></script>
${extraHead}
</head>
<body>
<div id="raiz"><div class="lienzo" id="lienzo"><div class="app">${cab}<main class="cuerpo">${body}</main>${nav}</div></div></div>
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
<link rel="stylesheet" href="/estatico/tokens.css">
<link rel="stylesheet" href="/estatico/componentes.css">
<link rel="stylesheet" href="/estatico/app.css">
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<script src="/estatico/app.js" defer></script>`;
  return `<!doctype html>
<html lang="es">
<head>
${head}
</head>
<body>
<main class="entrada">
  <div class="grande" aria-label="Sauvage">Sauvage</div>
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

export function hoyPage(d) {
  const { user, csrf, lastPasada, lastPasadaToday, cases, stays, missingCount, baseline, newMissing, yesterday, yesterdayDay } = d;
  const sub = lastPasada
    ? lastPasadaToday
      ? `Repaso hecho hoy, a las ${esc(formatTimeMadrid(lastPasada))}`
      : `Último repaso: ${esc(formatDateTimeMadrid(lastPasada))}`
    : 'Aún no se ha hecho ningún repaso';

  let tit;
  let cuerpo = '';
  if (!lastPasada) {
    tit = 'Todavía no hay nada';
    cuerpo = `<div class="nota">${icon('clock')}<div>El primer repaso se hace por la mañana. Aquí saldrá quién necesita una revisión.</div></div>`;
  } else {
    // Una sola tarjeta por persona, con sus motivos (cara y/o presentación).
    const byId = new Map();
    for (const c of cases) byId.set(c.userId, { userId: c.userId, member: c.member, noFace: true, noPres: false });
    if (baseline) {
      for (const m of newMissing) {
        const prev = byId.get(m.userId) || { userId: m.userId, member: m.member, noFace: false, noPres: false };
        prev.noPres = true;
        byId.set(m.userId, prev);
      }
    }
    const personas = [...byId.values()];
    const n = personas.length;
    tit = n === 0 ? 'Hoy no hay nada que revisar' : n === 1 ? 'Hay una persona que revisar' : `Hay ${n} personas que revisar`;
    const viejo = lastPasadaToday
      ? ''
      : `<div class="nota ambar">${icon('clock')}<div><b>La revisión de fotos de hoy ha fallado o no se ha hecho.</b><p>Ves los datos del ${esc(formatDayMonthMadrid(lastPasada))}.</p></div></div>`;
    const tarjetas = personas
      .map(p => {
        const name = displayNameOf(p.member, p.userId);
        const motivos = [
          p.noFace ? '<p class="pasa">No se le ve la cara en la foto.</p>' : '',
          p.noPres ? '<p class="pasa">No consta presentación.</p>' : '',
        ].join('');
        return `<article class="tarjeta" id="c-${esc(p.userId)}"><div class="quien">${photoDiv(p.userId, p.member)}<div><h2 class="nombre">${esc(name)}</h2><p class="apoyo">Verificados</p></div></div>${motivos}<a class="enlace" href="/personas?filtro=todos#p-${esc(p.userId)}">Ver en la lista</a></article>`;
      })
      .join('');
    const avisoSinBoton = n > 0 ? `<p class="apoyo">Aquí todavía no se puede decidir.</p>` : '';
    const linea =
      missingCount > 0
        ? `<a class="nota nota-enlace" href="/personas?filtro=presentacion">${icon('users')}<div><b>${missingCount === 1 ? 'Hay una persona sin presentación' : `Hay ${missingCount} personas sin presentación`}</b><p>Ver quiénes son.</p></div></a>`
        : `<div class="nota">${icon('check-circle')}<div>Nadie nuevo sin presentación.</div></div>`;
    cuerpo = `${viejo}${avisoSinBoton}<div class="pila">${tarjetas}</div>${linea}`;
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

  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">${esc(tit)}</h1><p class="apoyo">${sub}</p></header><div class="pila">${cuerpo}</div>${resumen}${privado}</div>`;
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
    const exempt = exMap.has(userId);
    const stay = stays.get(userId) || null;
    people.push({ userId, m, name: memberName, verdict: v, hasPres, exempt, stay });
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
      else if (p.exempt && !p.hasPres) stayTag = `<span class="dijo">Se queda sin presentarse porque lo dijo ${esc(baselineBy)}</span>`;
      return `<div class="fila" id="p-${esc(p.userId)}">${photoDiv(p.userId, p.m, 'm')}<div><b>${esc(p.name)}</b><span class="sino">${tags}</span>${stayTag}</div></div>`;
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

export function baneadoDetailPage({ user, csrf, person, motivo, kickedBy, kickedAt, chats, messages, deduction, backQ }) {
  const nombre = person.displayName || (person.username ? '@' + person.username : `Persona ${person.userId}`);
  const volver = `/baneados${backQ ? `?q=${encodeURIComponent(backQ)}` : ''}`;
  const filasGrupo = person.entries
    .map(e => {
      const quien = e.kickedByName || (e.kickedByUsername ? '@' + e.kickedByUsername : e.kickedById ? `Persona ${e.kickedById}` : null);
      const cuando = e.kickedAt ? formatDateTimeYearMadrid(e.kickedAt) : null;
      return `<li><b>${esc(chatName(e.chatId))}</b>: ${quien ? `lo echó ${esc(quien)}` : 'no consta quién lo echó'}${cuando ? `, el ${esc(cuando)}` : ''}.</li>`;
    })
    .join('');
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

  const body = `<div class="ancho pila gr"><header><a class="volver" href="${volver}">${icon('arrow-left')}Volver a Baneados</a><div class="quien">${photoDiv(person.userId, { display_name: nombre })}<div><h1 tabindex="-1">${esc(nombre)}</h1>${person.username ? `<p class="apoyo">@${esc(person.username)}</p>` : ''}</div></div><p class="apoyo aviso-foto" hidden>No se ha podido cargar la foto</p></header>
<section class="ficha pila"><h2>Quién lo echó y cuándo</h2><ul class="lista-simple">${filasGrupo}</ul>${motivoHtml}${dedupeHtml}</section>
<section class="pila"><h2>Sus últimos mensajes</h2>${mensajesHtml}</section>
${privado()}</div>`;
  return layout({ title: nombre, body, user, current: 'baneados', csrf });
}

function privado() {
  return `<p class="apoyo privacidad">${icon('eye-slash')}<span>Aquí hay cosas privadas de la gente. No las enseñes ni las reenvíes.</span></p>`;
}

export function baselineConfirmPage({ user, csrf, count }) {
  const body = `<div class="ancho pila gr"><header><h1 tabindex="-1">¿Se quedan todos los de ahora?</h1><p class="apoyo">Personas sin presentación en verificados</p></header>
<div class="nota ambar">${icon('warning')}<div><b>${count === 1 ? 'Hay una persona que no consta presentada.' : `Hay ${count} personas que no constan presentadas.`}</b><p>Si confirmas, ${count === 1 ? 'se queda sin presentarse: ya no te avisaremos de ella' : `se quedan las ${count} sin presentarse: ya no te avisaremos de ellas`}. Después solo saldrán las personas nuevas que no se presenten. Queda apuntado quién lo decidió.</p></div></div>
<form method="post" action="/personas/baseline" class="pila"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="btn si" type="submit">Sí, se quedan todos los de ahora</button><a class="btn" href="/personas?filtro=presentacion">No, volver</a></form></div>`;
  return layout({ title: 'Se quedan todos los de ahora', body, user, current: 'personas', csrf });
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
