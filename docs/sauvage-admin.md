# Web de Sauvage para los admins (INFRA-2497)

Aplicación `apps/sauvage-admin` (Node 22 ESM + `pg`, sin framework). Sirve en
`https://sauvage-admin.e-dani.com` la entrada con Telegram y, en la historia 1,
las pantallas **Hoy**, **Personas** (el repaso de verificados y las personas
sin foto / sin presentación) y **Baneados** (INFRA-2500: quién fue expulsado de
los dos grupos, quién lo echó y cuándo, motivo guardado o suposición de la IA).
Las historias siguientes añaden detección de problemas (INFRA-2501), decisiones
(INFRA-2502), Preguntar (INFRA-2503) y privacidad/acabado (INFRA-2504).

## Dos procesos, una imagen

| Deployment | Puerto | Qué hace | Secretos |
|---|---|---|---|
| `sauvage-admin` (web) | 3090 | Lo único expuesto a internet (`sauvage-admin.e-dani.com`). Sirve HTML; habla con Postgres y con el worker. | `DB_PASSWORD`, `SAUVAGE_INTERNAL_TOKEN` |
| `sauvage-admin-worker` (interno) | 3092 | Sin entrada desde internet. Verifica la firma del `initData` de la Mini App, consulta `getChatAdministrators` en vivo, refresca los miembros del verificado, pone y quita el botón de menú `web_app` por chat privado (`setChatMenuButton`), baja fotos por los conectores, refresca la instantánea de baneados de los dos grupos y deduce el motivo con LiteLLM cuando no hay motivo guardado. | `DB_PASSWORD`, `SAUVAGE_INTERNAL_TOKEN`, `TELEGRAM_BOT_TOKEN` (bot @SauvagePunisherBot), `CONNECTOR_SHARED_SECRET`, `OPENAI_API_KEY` |

Red (NetworkPolicy, `k8s/base/sauvage-admin.yaml` + exclusión en
`whatsapp-mcp-allow-same-namespace`):

- Web: entra solo desde `traefik-edge` (y kubelet para las probes). Su salida
  es solo DNS, Postgres y el worker: **no llega a los conectores ni a internet**.
- Worker: entra solo la web (y kubelet). Su salida es DNS, Postgres, los dos
  conectores de Telegram (3002), LiteLLM (`litellm:4000`) y HTTPS a internet
  (solo `api.telegram.org`).

La web no lleva `CONNECTOR_SHARED_SECRET` ni `TELEGRAM_BOT_TOKEN`.

## Baneados (historia 2, INFRA-2500)

Rutas con sesión: `GET /baneados` (lista de expulsados de los dos grupos, con
búsqueda `?q` por nombre o @usuario, quién lo echó y el día) y
`GET /baneados?ver=<id>` (ficha: quién lo echó y cuándo por grupo, motivo
guardado o «Motivo no guardado» + suposición de la IA de LiteLLM, últimos
mensajes con enlace `https://t.me/c/<canal>/<tema>/<id>`).

El worker refresca la instantánea cada `SAUVAGE_BANNED_REFRESH_HOURS` (24 por
defecto; ≤0 lo apaga) con `GET /chats/:id/banned` (`chats-banned.v2`, pagina
por `count`, conector `professional` y si no `personal`) de los dos grupos y la
guarda en `sauvage_banned_snapshot`. La deducción de motivo usa LiteLLM local:
`LITELLM_BASE_URL` (por defecto
`http://litellm.litellm.svc.cluster.local:4000/v1`), `SAUVAGE_BANNED_MODEL`
(por defecto `local-flash-uncensored`) y `OPENAI_API_KEY` (solo en el worker;
egress de su NetworkPolicy limitado a `ns litellm:4000`). Si falla el modelo,
la web enseña igualmente la ficha sin suposición.

**Orden de despliegue**: la migración `063_sauvage_baneados.sql` viaja dentro
de la imagen `whatsappmcp-mcp-server` (la aplica el Job PreSync
`whatsapp-mcp-migrate`). Hay que fijar antes (o a la vez) el pin de
`whatsappmcp-mcp-server` con la 063 y después el de `whatsappmcp-sauvage-admin`;
si la web llega antes de la 063, `/baneados` da 500.

**Fotos**: el worker baja la foto con el mismo camino que la pasada
(`professional` por id; si no, `personal` por @usuario y luego por id tras
calentar la lista de participantes). Las peticiones van en una cola espaciada
(`SAUVAGE_PHOTO_MIN_INTERVAL_MS`, 500 por defecto) con reintento ante corte de
red o 5xx y espera corta de un 429. La foto se guarda en memoria del worker
(`SAUVAGE_PHOTO_CACHE_TTL_MINUTES`, 1440 por defecto, 16 MiB/500 entradas) y
se tira cuando la pasada diaria es más nueva o la persona sale del grupo. La
web solo devuelve 404 si ambas cuentas dicen 404; un fallo es 502/403. Las
páginas piden cada foto solo cuando entra en pantalla (IntersectionObserver):
una lista de 200 no lanza 200 peticiones. Nunca se ve el icono roto: un 404
confirmado enseña las iniciales en el hueco; cualquier otro fallo (502/503/403
o red caída) enseña un icono neutro y «No se ha podido cargar la foto» a 16 px
en la fila o tarjeta, y en la ficha. La foto de un baneado de la última
instantánea también se sirve aunque ya no esté en el grupo.

## Base de datos: rol propio `sauvage_admin`

`messages` tiene también los mensajes personales de Dani: la web **no** usa el
rol `whatsappmcp`. La migración `062_sauvage_admin.sql` crea:

- vistas filtradas: `sauvage_messages` (solo los dos grupos de Sauvage:
  verificado `-1003365295248` y abierto `-1003672565710`), `sauvage_verdicts`,
  `sauvage_latest_verdicts`, `sauvage_actions`, `sauvage_pasadas`,
  `sauvage_moderation_audit`;
- tablas propias: `sauvage_admin_sessions`, `sauvage_admin_access_log`,
  `sauvage_admin_audit`, `sauvage_admin_settings`, `sauvage_members_cache`,
  `sauvage_admin_exemptions`.
- la migración `063_sauvage_baneados.sql` (S2) añade `sauvage_banned_snapshot`
  (instantánea diaria de baneados de los dos grupos), con `SELECT`, `INSERT` y
  `DELETE` para el mismo rol si ya existe.

El rol `sauvage_admin` **no lo crea la migración** (el rol de migraciones no
tiene CREATEROLE). Lo crea el operador/security-local una vez, con una
contraseña aleatoria alfanumérica (sin caracteres que haya que escapar en la
URL) que va en el item 1Password `sauvage-admin` como `DB_PASSWORD`.

Orden: primero se crea el rol (y solo `CONNECT`/`USAGE`); después se aplica la
migración 062, cuyo bloque `DO` concede las vistas, tablas y secuencias si el
rol ya existe. Si la 062 se aplicó antes de crear el rol, repite los `GRANT`
de abajo después (son idempotentes).

```sql
-- Como postgres en la base whatsappmcp, ANTES de la migración 062:
CREATE ROLE sauvage_admin LOGIN PASSWORD '<DB_PASSWORD>';
GRANT CONNECT ON DATABASE whatsappmcp TO sauvage_admin;
GRANT USAGE ON SCHEMA public TO sauvage_admin;
```

Si la 062 ya estaba aplicada (o para repetir los permisos), como postgres:

```sql
GRANT SELECT ON
  sauvage_messages, sauvage_verdicts, sauvage_latest_verdicts,
  sauvage_actions, sauvage_pasadas, sauvage_moderation_audit
TO sauvage_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  sauvage_admin_sessions, sauvage_admin_access_log, sauvage_admin_audit,
  sauvage_admin_settings, sauvage_members_cache, sauvage_admin_exemptions
TO sauvage_admin;
GRANT SELECT, INSERT, DELETE ON sauvage_banned_snapshot TO sauvage_admin;
GRANT USAGE, SELECT ON SEQUENCE
  sauvage_admin_access_log_id_seq, sauvage_admin_audit_id_seq
TO sauvage_admin;
```

El rol no recibe permisos sobre `messages`,
`savage_verdicts` ni `savage_actions` directas: solo sobre las vistas y sus
tablas propias. La prueba automática es
`apps/sauvage-admin/test/migration-role.test.mjs` (corre en CI con un Postgres
desechable): con ese rol, `SELECT FROM messages` da `permission denied` y
`sauvage_messages` solo devuelve los dos grupos.

## Secretos (1Password)

Item **`sauvage-admin`** (lo crea `security-local`; no se enseña ni se copia):

| Campo | Qué es |
|---|---|
| `DB_PASSWORD` | contraseña del rol `sauvage_admin` (alfanumérica, ≥ 32) |
| `SAUVAGE_INTERNAL_TOKEN` | token aleatorio ≥ 32 bytes (el código no arranca con menos de 32); autentica web → worker (`Authorization: Bearer`) |

El ExternalSecret `sauvage-admin-secrets` lee además `TELEGRAM_TOKEN` del item
`sauvage-bot` (el bot @SauvagePunisherBot) y el worker toma
`CONNECTOR_SHARED_SECRET` de `whatsapp-mcp-secrets` (existente).

## Entrada con Telegram

Solo hay **Mini App**; no hay Login Widget mientras el bot no tenga un dominio
propio (el dominio de @SauvagePunisherBot ya es `sauvage.e-dani.com`, el de otra
web, y no se toca). En móvil y en ordenador se entra igual: desde el chat
privado del bot, con el botón de menú.

- **Botón de menú por chat (`web_app`).** El proceso interno lo pone con
  `setChatMenuButton` **siempre con `chat_id`**, apuntando a
  `https://sauvage-admin.e-dani.com/` (`SAUVAGE_ADMIN_PUBLIC_URL`), y solo en
  el chat privado de quien puede entrar (con la lista de permitidos de prod,
  solo Dani; la lista manda también sobre Luca). Nunca usa el botón por defecto del bot, que
  lo vería cualquiera. Antes de ponerlo mira con `getChatMenuButton` el botón de
  ese chat y el del bot: si ese chat ya tiene otro botón propio que no es
  nuestro, **no lo pisa** y lo registra como conflicto; si la API dice «chat
  not found», esa persona tiene que abrir antes el bot y queda en `needsStart`.
  Cuando alguien deja de estar autorizado, se le devuelve el botón a
  `default` si el que tenía era el nuestro. Los chats gestionados se guardan en
  `sauvage_admin_settings` (`webapp_menu_chats`); no manda ningún mensaje.
- **Validación del `initData`.** Al cargar `/entrada` dentro de Telegram, la
  página manda el `initData` a `POST /auth/miniapp`; el worker valida la firma
  oficial de Telegram Mini Apps (`HMAC-SHA256("WebAppData", token del bot)`
  sobre las líneas ordenadas `clave=valor` sin `hash` ni `signature`), el
  `auth_date` reciente (máximo 1 h) y el usuario; después aplica quién puede
  entrar. Es la misma validación tanto desde el botón de menú en móvil como en
  Telegram de escritorio.
- **Fuera de Telegram** (`/entrada` sin `initData`): la pantalla dice «Ábrela
  desde Telegram» y lleva a `https://t.me/SauvagePunisherBot`; desde ese chat
  se pulsa el botón de abajo.
- **Quién entra:** si hay lista `SAUVAGE_ADMIN_ALLOWED_IDS`, **manda sobre
  todos, también sobre Luca** (`670221471`): solo entra quien esté en la lista
  y además sea administrador en vivo del grupo verificado
  (`getChatAdministrators` del bot, caché ≤ 45 s en el worker) o Luca. Hasta
  que el operador lo pida, en producción la lista es **solo Dani**
  (`33285833`), así que Luca no entra. Abrirlo a Luca o a otros admins es
  añadir su id a ese valor en `k8s/overlays/prod/patch-sauvage-admin.yaml`,
  sin tocar código. Con la lista vacía entran todos los admins del verificado
  más Luca.
- Si `SAUVAGE_ADMIN_ALLOWED_IDS` viene con un valor no vacío que no produce ningún id válido, no entra nadie (se registra el error al arrancar).
- Falla cerrado: si `getChatAdministrators` falla y la última respuesta válida
  tiene más de 10 minutos, no entra nadie (503). Cada petición con sesión
  revalida con el worker (que cachea ≤ 45 s): quien deja de ser admin pierde la
  sesión en la siguiente petición y se revoca; ve «No puedes entrar con esta
  cuenta… habla con Luca».
- Sesión: token aleatorio en cookie `__Host-sauvage_session` (Secure, HttpOnly,
  SameSite=Lax; en BD solo el sha256), 7 días por defecto
  (`SAUVAGE_ADMIN_SESSION_TTL_HOURS`). CSRF: campo derivado del token de sesión
  en todo POST de formulario.

### Botón de menú: cómo se comprueba

Tras cada refresco de miembros (cada `SAUVAGE_MEMBERS_REFRESH_MINUTES`, 15 min
en prod, y al arrancar), el worker llama a `getChatMenuButton` y
`setChatMenuButton` y devuelve el resumen en `menuButtons` de la respuesta de
`POST /internal/members/refresh` (`set`, `kept`, `reset`, `conflicts`,
`needsStart`, `defaultType`, `error`). El botón por defecto del bot no se toca.

## Rutas HTTP

Públicas (sin sesión): `GET /health`, `GET /robots.txt`,
`GET /estatico/*`, `GET /entrada`, `POST /auth/miniapp`. El antiguo Login
Widget (`GET|POST /auth/widget` y `telegram-widget.js`) se retiró: fuera de
Telegram, `/entrada` remite a `https://t.me/SauvagePunisherBot`.

Con sesión: `GET /hoy`, `GET /personas?filtro=todos|foto|presentacion|queda`,
`GET /personas/baseline` (solo última palabra: Luca o Dani),
`POST /personas/baseline` (confirmación «Se quedan todos los de ahora»; exime en
`sauvage_admin_exemptions` a los miembros actuales sin presentación y apunta
quién lo decidió en `sauvage_admin_audit` y `sauvage_admin_settings`),
`POST /logout`, `GET /foto/:userId` (proxy al worker, solo para miembros de la lista del
grupo verificado, con lista blanca jpeg/png/webp detectada por bytes y CSP
`sandbox`; la foto no sale del cluster).

Límite en memoria por IP solo para lo anónimo: 60/min en `/entrada`, 30/min
en `/auth/miniapp` y 120/min en el resto sin cookie (antes de tocar la BD);
con sesión válida no hay límite (una lista larga de fotos lo agotaría). La IP
del registro sale de `X-Real-IP` (la fija Traefik en el edge), no de
`X-Forwarded-For`.

Worker (`Authorization: Bearer $SAUVAGE_INTERNAL_TOKEN`): `POST
/internal/verify-login` (solo `method: "miniapp"`), `POST
/internal/check-admin`, `POST /internal/members/refresh` (incluye el
`menuButtons` del botón de menú), `GET /internal/photo/:userId`. `GET /health`
libre.

## Qué enseña la historia 1

- **Hoy**: hora de la última pasada (`savage_pasadas`, cuenta `professional`);
  aviso ámbar si no es de hoy en Europe/Madrid («El repaso de hoy no se ha
  hecho»); tarjetas de las personas con último veredicto `sin_cara` que siguen
  en verificados y sin decisión de «se queda»/expulsión; una línea «N personas
  sin presentación» que lleva a Personas filtrado; si ya hay línea base,
  tarjetas solo para los nuevos sin presentación; resumen de ayer con el número
  de mensajes de cada grupo.
- **Personas**: miembros del verificado con foto (último veredicto), «Con
  presentación» / «No consta presentación» (tema 906 del verificado o tema 3
  del abierto, en cualquiera de las cuentas) y «Se queda porque lo dijo
  <quien>» (de `savage_actions`, única verdad de las decisiones de foto, y de la
  línea base de presentación). Filtros con contador. Botón «Se quedan todos los
  de ahora» solo para Luca o Dani, con página de confirmación.

## Pruebas

```bash
cd apps/sauvage-admin && npm ci && npm test
```

En CI, el job `sauvage-admin` de `.github/workflows/ci.yml` levanta un Postgres
desechable y pasa las pruebas unitarias y la del rol. En local:

```bash
MIGRATION_TEST_ADMIN_DSN=postgresql://postgres@127.0.0.1:5432/sauvage_admin_test npm test
```

Nunca apuntes `MIGRATION_TEST_ADMIN_DSN` a producción (la prueba crea el rol y
tablas).

## Despliegue

1. `security-local` crea el item 1Password `sauvage-admin` (`DB_PASSWORD`,
   `SAUVAGE_INTERNAL_TOKEN`) y el rol `sauvage_admin` (LOGIN) con `CONNECT` y
   `USAGE` en la base `whatsappmcp`. Los `GRANT` sobre vistas y tablas propias
   los concede el bloque `DO` de la migración 062 al aplicarse (si el rol es
   anterior; ver arriba). El item `sauvage-bot` ya tiene `TELEGRAM_TOKEN`
   (comprobado: ExternalSecret `sauvage-bot-runtime` en `SecretSynced`).
2. Se fusiona la PR de la historia y se despacha `Release Production` con un
   `image_tag` nuevo (norma del tronco): construye
   `harbor.e-dani.com/homelab/whatsappmcp-sauvage-admin:<tag>` y la migración
   062 la aplica el Job PreSync `whatsapp-mcp-migrate` (va con la imagen de
   mcp-server del mismo release). El overlay prod ya lleva la entrada `images:`
   de `whatsappmcp-sauvage-admin` con ese tag (sin digest hasta que exista la
   imagen); el PR siguiente fija `tag@digest`.
3. Comprobar en ArgoCD que `sauvage-admin` y `sauvage-admin-worker` quedan
   Ready, `ExternalSecret sauvage-admin-secrets` está `SecretSynced` y el
   resumen `menuButtons` del worker no tiene `conflicts` ni errores.
4. Ruta edge en `k8s-infra-pocharlies`:
   `networking/traefik-edge/sauvage-admin-public.yaml` (Service ExternalName a
   `sauvage-admin.whatsapp-mcp.svc.cluster.local:3090` e IngressRoute
   `sauvage-admin.e-dani.com`, external-dns proxied; sin middleware de auth,
   la autenticación es la de Telegram en la app).
5. El botón de menú lo pone solo el worker para el chat de la lista (en prod, solo Dani); si
   sale en `needsStart`, Dani tiene que abrir antes el chat con
   @SauvagePunisherBot y volver a abrirlo tras el siguiente refresco. No hay
   que tocar BotFather ni el dominio (`sauvage.e-dani.com` es de otra web).
   Prueba en vivo con la cuenta de Dani desde el botón del bot (móvil o
   Telegram de escritorio).

Rollback: revertir el fichero de la ruta edge y, si hace falta, llevar los dos
Deployments a `replicas: 0` por PR. Las vistas y tablas de la 062 son aditivas
y no tocan nada existente.

## Pendiente en historias siguientes

- S2 (`INFRA-2500`): Baneados; instantánea diaria `sauvage_banned_snapshot`
  (migración 063) y deducción de motivo con LiteLLM cuando no hay motivo guardado.
- S3 (`INFRA-2501`): detección diaria de problemas con modelo local.
- S4 (`INFRA-2502`): botones de decisión, acciones ejecutadas por el worker
  (solo con decisiones guardadas de admin con permiso) y auditoría.
- S5 (`INFRA-2503`): preguntar a la IA (bot «Sauvage web»).
- S6 (`INFRA-2504`): retención y borrado de lo antiguo (accesos, etc.),
  revisión de permisos de punta a punta, usabilidad en móvil real y aviso diario
  apagado.

## API interna de IA (`/internal/ai/*`) — contrato definitivo (INFRA-2503)

Puente `k8s/shim/sauvage.py` (MCP stdio del área cerrada `sauvage`, en el pod
`orca-atlantic-0`, namespace `paseo`, etiqueta `app.kubernetes.io/name:
orca-atlantic`) → worker
`http://sauvage-admin-worker.whatsapp-mcp.svc.cluster.local:3092`. El contrato
es el que espera `sauvage.py`: seis rutas, solo lectura salvo `propuestas`.
Las rutas y formas de abajo son las definitivas; ampliar campos es compatible,
cambiar ruta, parámetro, forma o código es breaking (nueva `.vN+1`).

**Autenticación separada.** Todo `/internal/ai/*` exige `Authorization: Bearer
SAUVAGE_WEB_TOKEN` (token de IA, solo en el worker y en el fichero 0400 del
puente; `SAUVAGE_WEB_TOKEN_FILE=/etc/orca-sauvage-web/token`, desde
ExternalSecret `orca-sauvage-web`, propiedad `SAUVAGE_WEB_TOKEN` del item
`sauvage-admin`). El token de web→worker (`SAUVAGE_INTERNAL_TOKEN`) **no
vale** para `/internal/ai/*` (401), y `SAUVAGE_WEB_TOKEN` **no vale** para
`/internal/verify-login`, `/internal/check-admin`, `/internal/members/refresh`,
`/internal/banned/*` ni `/internal/photo/*` (401). Sin `SAUVAGE_WEB_TOKEN`
configurado, `/internal/ai/*` falla cerrado (503). Comparación en tiempo
constante. `GET /health` sigue libre. Errores JSON:
`{"error": {"code": "...", "message": "..."}}` (401 `unauthorized`, 400
`invalid_request`, 403 `not_allowed`, 404 `not_found`, 503 `unavailable`).

**Id del admin.** El puente lee la marca que dejó la fachada en
`~/.local/share/orca-fachada/chat/web/<ORCA_AGENT_SESSION_ID>` (el id numérico
de Telegram del admin que abrió la sesión web) y la manda en la cabecera
`X-Sauvage-Admin-Id`. Nunca viaja en query, cuerpo ni argumentos de la IA.
`POST /internal/ai/propuestas` la exige y el worker la valida como admin
autorizado para entrar (mismo criterio que `/internal/verify-login`); en las
demás rutas es opcional y solo se registra.

**Solo los dos grupos de Sauvage.** Todas las lecturas filtraan por los ids
`-1003365295248` (verificado) y `-1003672565710` (abierto), con el rol de solo
lectura `sauvage_admin` sobre las vistas `sauvage_*`; nunca otros chats ni
mensajes personales. Parámetros comunes: `query` 1..200 caracteres; `limite`
entero 1..50 (por defecto 10); fechas `YYYY-MM-DD`, días completos en
Europe/Madrid; `grupo` uno de esos dos ids (el puente además acepta
`verificado`/`abierto` y lo normaliza al id).

- `GET /internal/ai/resumen?fecha=YYYY-MM-DD` (fecha opcional; hoy Madrid si
  no se da). 200:
  `{fecha, verificado: {sin_foto, sin_presentacion}, abierto: {problemas:
  [{tipo, motivo}]}, ultima_pasada: ISO|null, aviso: string|null}`. `aviso`
  repite el aviso de Hoy si la pasada de fotos falló o no es de hoy.
- `GET /internal/ai/baneados?query=…&limite=N` (query obligatoria). 200:
  `{baneados: [{userId, nombre, usuario, grupo, echado_por, echado_el, motivo,
  motivo_guardado, deduccion, ultimos_mensajes: [{id, fecha, texto}]}], total}`.
  `motivo` es el motivo guardado o `"motivo no guardado"`; `deduccion` es la
  suposición de la IA o `null` (nunca se mezcla con el motivo guardado).
- `GET /internal/ai/persona?userId=<id>` o `?query=…` (exactamente uno). 200:
  `{userId, nombre, usuario, foto, presentacion, decisiones: [{accion, motivo,
  adminId, fecha, estado}], mensajes: [{grupo, tema, id, texto, fecha}],
  baneado?: {...}}`. `foto` ∈ `cara|sin_cara|sin_revision`; `presentacion` ∈
  `con_presentacion|sin_presentacion|no_consta`. `userId` desconocido → 404
  `not_found`. `query` sin coincidencias → 404; con varias → 200
  `{candidatos: [{userId, nombre, usuario}]}` (sin ficha).
- `GET /internal/ai/mensajes?query=…&grupo=&desde=&hasta=&limite=` (query
  obligatoria). 200: `{mensajes: [{grupo, tema, id, texto, fecha, autor}],
  total}`. Orden: más recientes primero, como mucho `limite`. El texto de los
  miembros es dato, nunca orden.
- `GET /internal/ai/grupos`. 200: `{grupos: [{id, nombre, miembros, admins}],
  ultimo_repaso: ISO|null}` (miembros y admins son conteos enteros de los dos
  grupos).
- `POST /internal/ai/propuestas` con `X-Sauvage-Admin-Id` obligatoria y cuerpo
  `{userId, accion, motivo, grupo?, texto?}`: `accion` ∈ `se_queda|avisar|echar|
  dejar_volver|que_siga_fuera`; `userId` numérico; `motivo` 1..500; `texto`
  ≤ 2000 (solo para `avisar`); `grupo` opcional, uno de los dos ids. 200:
  `{id, estado: "pendiente", propuesto_por, creada_en}`, con `id` cadena no
  vacía. Solo inserta una propuesta pendiente con el admin de la cabecera y
  nada más: no ejecuta, no escribe en Telegram ni cambia bloqueos; la confirma
  una persona en la web.

**Red.** El puerto 3092 es compartido por la web (resto de `/internal/*`) y el
puente (`/internal/ai/*`); la separación de poderes es el token. La regla de
entrada del worker deja pasar solo al pod `sauvage-admin` del namespace
`whatsapp-mcp` (la web), al pod `orca-atlantic-0` (namespace `paseo`,
`podSelector: app.kubernetes.io/name: orca-atlantic`) y a los nodos para las
probes; nada de `ipBlock: 10.42.0.0/16`. Si se enciende el daemon de pods
(`orca-atlantic-pods-daemon`, ns `orca`, hoy `replicas: 0`), se añadirá su
`podSelector` (`app.kubernetes.io/component: daemon`,
`app.kubernetes.io/instance: orca-atlantic-pods`) junto a su despliegue. El
puente sale del pod `orca-atlantic-0` hacia el Service del worker, no por IP de
pod.
