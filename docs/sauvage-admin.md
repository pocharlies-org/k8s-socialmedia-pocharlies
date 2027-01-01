# Web de Sauvage para los admins (INFRA-2497)

Aplicación `apps/sauvage-admin` (Node 22 ESM + `pg`, sin framework). Sirve en
`https://sauvage-admin.e-dani.com` la entrada con Telegram y, en la historia 1,
las pantallas **Hoy** y **Personas** (el repaso de verificados y las personas
sin foto / sin presentación). Las historias siguientes añaden Baneados
(INFRA-2500), detección de problemas (INFRA-2501), decisiones (INFRA-2502),
Preguntar (INFRA-2503) y privacidad/acabado (INFRA-2504).

## Dos procesos, una imagen

| Deployment | Puerto | Qué hace | Secretos |
|---|---|---|---|
| `sauvage-admin` (web) | 3090 | Lo único expuesto a internet (`sauvage-admin.e-dani.com`). Sirve HTML; habla con Postgres y con el worker. | `DB_PASSWORD`, `SAUVAGE_INTERNAL_TOKEN` |
| `sauvage-admin-worker` (interno) | 3092 | Sin entrada desde internet. Verifica la firma de Telegram (Mini App y Login Widget), consulta `getChatAdministrators` en vivo, refresca los miembros del verificado y baja fotos por los conectores. | `DB_PASSWORD`, `SAUVAGE_INTERNAL_TOKEN`, `TELEGRAM_BOT_TOKEN` (bot @SauvagePunisherBot), `CONNECTOR_SHARED_SECRET` |

Red (NetworkPolicy, `k8s/base/sauvage-admin.yaml` + exclusión en
`whatsapp-mcp-allow-same-namespace`):

- Web: entra solo desde `traefik-edge` (y kubelet para las probes). Su salida
  es solo DNS, Postgres y el worker: **no llega a los conectores ni a internet**.
- Worker: entra solo la web (y kubelet). Su salida es DNS, Postgres, los dos
  conectores de Telegram (3002) y HTTPS a internet (solo `api.telegram.org`).

La web no lleva `CONNECTOR_SHARED_SECRET` ni `TELEGRAM_BOT_TOKEN`.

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

El rol `sauvage_admin` **no lo crea la migración** (el rol de migraciones no
tiene CREATEROLE). Lo crea el operador/security-local una vez, con una
contraseña aleatoria alfanumérica (sin caracteres que haya que escapar en la
URL) que va en el item 1Password `sauvage-admin` como `DB_PASSWORD`.

```sql
-- Como postgres en la base whatsappmcp:
CREATE ROLE sauvage_admin LOGIN PASSWORD '<DB_PASSWORD>';
GRANT CONNECT ON DATABASE whatsappmcp TO sauvage_admin;
GRANT USAGE ON SCHEMA public TO sauvage_admin;
GRANT SELECT ON
  sauvage_messages, sauvage_verdicts, sauvage_latest_verdicts,
  sauvage_actions, sauvage_pasadas, sauvage_moderation_audit
TO sauvage_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  sauvage_admin_sessions, sauvage_admin_access_log, sauvage_admin_audit,
  sauvage_admin_settings, sauvage_members_cache, sauvage_admin_exemptions
TO sauvage_admin;
GRANT USAGE, SELECT ON SEQUENCE
  sauvage_admin_access_log_id_seq, sauvage_admin_audit_id_seq
TO sauvage_admin;
```

Si la migración 062 se aplicó antes de existir el rol, repite los `GRANT`
(son idempotentes). El rol no recibe permisos sobre `messages`,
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

- **Móvil:** Mini App del bot @SauvagePunisherBot. La app abre el enlace
  `https://t.me/SauvagePunisherBot/admin`; al cargar `/entrada`, manda
  el `initData` a `POST /auth/miniapp` y el worker valida la firma oficial
  (`HMAC-SHA256("WebAppData", token)` sobre las líneas ordenadas) y la fecha.
- **Ordenador:** Login Widget de Telegram (`telegram-widget.js`) en `/entrada`,
  que redirige a `GET /auth/widget`; el worker valida la firma oficial del
  widget (`HMAC-SHA256(SHA256(token), líneas ordenadas)`).
- **Quién entra:** administradores del grupo verificado en vivo
  (`getChatAdministrators` del bot, caché ≤ 45 s en el worker) **más Luca**
  (`670221471`), y además la lista `SAUVAGE_ADMIN_ALLOWED_IDS`. Hasta que el
  operador lo pida, en producción esa lista es solo Dani (`33285833`): abrirlo
  a los demás admins es cambiar ese valor en
  `k8s/overlays/prod/patch-sauvage-admin.yaml`. Sin lista (vacía) entran todos
  los admins del verificado más Luca.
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

### Cambios en BotFather (una vez, cuando la web esté desplegada)

Con la skill `telegram-botfather-ajustes` y **sin pisar lo que ya haya**:

1. `/setdomain` de @SauvagePunisherBot → `sauvage-admin.e-dani.com` (Login
   Widget). Mirar antes si ya tiene un dominio y reportar el cambio exacto.
2. `/newapp` → Mini App con nombre corto `admin` y URL
   `https://sauvage-admin.e-dani.com/`. El botón/menú de la Mini App debe verlo
   solo quien sea admin (no se publica a todos).

## Rutas HTTP

Públicas (sin sesión): `GET /health`, `GET /robots.txt`,
`GET /estatico/*`, `GET /entrada`, `POST /auth/miniapp`,
`GET|POST /auth/widget`.

Con sesión: `GET /hoy`, `GET /personas?filtro=todos|foto|presentacion|queda`,
`GET /personas/baseline` (solo última palabra: Luca o Dani),
`POST /personas/baseline` (confirmación «Se quedan todos los de ahora»; exime en
`sauvage_admin_exemptions` a los miembros actuales sin presentación y apunta
quién lo decidió en `sauvage_admin_audit` y `sauvage_admin_settings`),
`POST /logout`, `GET /foto/:userId` (proxy al worker, solo para miembros de la lista del
grupo verificado, con lista blanca jpeg/png/webp detectada por bytes y CSP
`sandbox`; la foto no sale del cluster).

Límite en memoria por IP solo para lo anónimo: 60/min en `/entrada`, 30/min
en cada ruta de login y 120/min en el resto sin cookie (antes de tocar la BD);
con sesión válida no hay límite (una lista larga de fotos lo agotaría). La IP
del registro sale de `X-Real-IP` (la fija Traefik en el edge), no de
`X-Forwarded-For`.

Worker (`Authorization: Bearer $SAUVAGE_INTERNAL_TOKEN`): `POST
/internal/verify-login`, `POST /internal/check-admin`, `POST
/internal/members/refresh`, `GET /internal/photo/:userId`. `GET /health` libre.

## Qué enseña la historia 1

- **Hoy**: hora de la última pasada (`savage_pasadas`, cuenta `professional`);
  aviso ámbar si no es de hoy en Europe/Madrid («El repaso de hoy no se ha
  hecho»); tarjetas de las personas con último veredicto `sin_cara` que siguen
  en verificados y sin decisión de «se queda»/expulsión; una línea «N personas
  sin presentación» que lleva a Personas filtrado; si ya hay línea base,
  tarjetas solo para los nuevos sin presentación; resumen de ayer con el número
  de mensajes de cada grupo.
- **Personas**: miembros del verificado con foto (último veredicto), «Con
  presentación» / «no consta presentación» (tema 906 del verificado o tema 3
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
   `SAUVAGE_INTERNAL_TOKEN`) y el rol `sauvage_admin` + GRANTs en la base
   `whatsappmcp`.
2. Se fusiona la PR de la historia y se despacha `Release Production` con un
   `image_tag` nuevo (norma del tronco): construye
   `harbor.e-dani.com/homelab/whatsappmcp-sauvage-admin:<tag>` y la migración
   062 la aplica el Job PreSync `whatsapp-mcp-migrate` (va con la imagen de
   mcp-server del mismo release).
3. El job `manifests` fija el pin `tag@digest` en el overlay prod. Comprobar en
   ArgoCD que `sauvage-admin` y `sauvage-admin-worker` quedan Ready y
   `ExternalSecret sauvage-admin-secrets` está `SecretSynced`.
4. Ruta edge en `k8s-infra-pocharlies`:
   `networking/traefik-edge/sauvage-admin-public.yaml` (Service ExternalName a
   `sauvage-admin.whatsapp-mcp.svc.cluster.local:3090` e IngressRoute
   `sauvage-admin.e-dani.com`, external-dns proxied; sin middleware de auth,
   la autenticación es la de Telegram en la app).
5. BotFather (ver arriba) y prueba en vivo con la cuenta de Dani.

Rollback: revertir el fichero de la ruta edge y, si hace falta, llevar los dos
Deployments a `replicas: 0` por PR. Las vistas y tablas de la 062 son aditivas
y no tocan nada existente.

## Pendiente en historias siguientes

- S2 (`INFRA-2500`): pantalla Baneados con instantánea diaria.
- S3 (`INFRA-2501`): detección diaria de problemas con modelo local.
- S4 (`INFRA-2502`): botones de decisión, acciones ejecutadas por el worker
  (solo con decisiones guardadas de admin con permiso) y auditoría.
- S5 (`INFRA-2503`): preguntar a la IA (bot «Sauvage web»).
- S6 (`INFRA-2504`): retención y borrado de lo antiguo (accesos, etc.),
  revisión de permisos de punta a punta, usabilidad en móvil real y aviso diario
  apagado.
