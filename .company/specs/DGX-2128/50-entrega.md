Rol: messages · Fecha: 2026-12-08 · Sesión: orca-messages · Estado: LISTO

# 50-entrega — DGX-2128: el whatsapp-connector personal arranca con un fichero de auth de Baileys truncado

## Qué se hizo

Tres piezas, todas en código (ninguna toca la sesión viva del pod):

1. **`applyBaileysAuthDir` atómica** (`shared/src/session-store/adapters/baileys-auth.ts`): el restaurado del credential store escribía con `writeFile` directo sobre el destino; ahora escribe un temporal en el MISMO directorio y hace `rename`. Un fallo a mitad del restaurado ya no deja un JSON truncado.
2. **`serializeBaileysAuthDir` ignora los compañeros `.tmp`/`.bak`** (mismo fichero): no se filtran al payload duradero ni los artefactos de una escritura en vuelo de Baileys ni los temporales del propio `apply`.
3. **Nuevo `sanitizeBaileysAuthDir(authDir, log)`** (mismo fichero) + llamada en `connect()` (`connectors/whatsapp-web/src/baileys-client.ts`), justo después del `mkdir` y antes de `useMultiFileAuthState`: descarta los `.json` no-`creds.json` ilegibles **sin backup válido**, con un aviso accionable. Así la sesión carga limpia y Baileys reconstruye esos registros de señal en el siguiente uso, en vez de lanzar `AuthFileCorruptError` en cada acceso a esa identidad. `creds.json` se deja intacto a propósito: perderlo desempareja el dispositivo, así que un creds corrupto debe seguir siendo un fallo ruidoso, no un "fresh install" silencioso.

## Diagnóstico medido (antes del primer commit, escrito en la ticket como comentario 66862)

- **Recurrencia:** 4 ocurrencias en 24 h en el log del pod `whatsapp-connector-76f466ff48-nb55d` (ns `whatsapp-mcp`), todas sobre el MISMO fichero `/app/persistent-session/baileys-auth/session-174869610295503_1.31.json` (`Unexpected end of JSON input`). Van en pareja (`transactWith failed, rolling back` + `Failed to create own LID session`) y se disparan en transacciones/reenganche de esa identidad, no en cada mensaje (los dos pares, a ~85 min). Es LECTURA de un fichero ya truncado, no una escritura.
- **Causa raíz:** la imagen desplegada ya corre **Baileys 7.1.0**, cuyo `writeData` ES atómico (`.tmp` + rotate `.bak` + `rename`) y cuyo `readData` cae al `.bak` si el primario está corrupto. Este fichero es **reliquia del Baileys 7.0.0-rc13 anterior** (el PVC tiene 199 días), que escribía directo y sin `.bak`. Con primario corrupto y sin backup, `readData` lanza en cada acceso a la identidad LID `174869610295503:31@lid`.
- **Qué falla:** la creación de la sesión de señal propia de ESE LID (`transactWith` → rollback). Envíos e historial generales siguen funcionando (sesión conectada, ningún conector pide QR, como midió it). Hoy es ruido a nivel error + una identidad degradada persistente en cada arranque, no un corte total.
- **Ruta no-atómica propia:** `applyBaileysAuthDir` (restaurado desde el store) — corregida en este PR. La cuenta personal no usa el store, por eso su corrupción es solo la reliquia del rc13; la corrige el `sanitize` de `connect()`, que corre para todas las cuentas.

## PR

https://github.com/pocharlies-org/k8s-socialmedia-pocharlies/pull/647 — rama `pocharlies/DGX-2128-auth-atomic`, base `deploy/prod`, head `b3c4079`. `mergeable: MERGEABLE`. NO fusionada desde esta mesa.

## Evidencia por criterio

### C1 — Medido y escrito en la ticket antes de tocar código
- Comentario 66862 en DGX-2128 (creado 08-12 07:27, antes del primer commit): recurrencia (4/24h, mismo fichero), fichero exacto (`session-174869610295503_1.31.json`), qué llamadas fallan (`transactWith` del LID propio; envíos/historial intactos) y la causa (reliquia rc13 + ruta `applyBaileysAuthDir` no-atómica).

### C2 — Escritura del fichero de auth atómica; no queda otra ruta de escritura del mismo estado que no lo sea
- Rutas de escritura del auth dir: (a) `writeData` de Baileys — ya atómica en 7.1.0 (`.tmp` + `rename` + `.bak`), desplegado; (b) `applyBaileysAuthDir` (restaurado del store) — **ahora temporal en el mismo directorio + `rename`**. No hay una tercera ruta que escriba ese estado.
- `serializeBaileysAuthDir` salta `.tmp`/`.bak`, así que ni un temporal nuestro ni un `.tmp` en vuelo de Baileys entran al payload duradero (no se re-materializan como fichero truncado en un restaurado posterior).
- Test (jest, `mcp-server/src/infrastructure/session-store/adapters.spec.ts`):
  - `apply writes atomically: complete content, no leftover .tmp` → tras `apply` el destino tiene el contenido nuevo COMPLETO y `readdir(dst).filter(f => f.endsWith('.tmp'))` → `[]`.
  - `serialize skips baileys .tmp/.bak atomic-write companions` → las claves del payload son solo `['creds.json','session-1.json']`.

### C3 — Un fichero truncado no tumba la sesión; se valida, se descarta con aviso accionable; lo demuestra un test sobre un JSON cortado a medias
- `sanitizeBaileysAuthDir` clasifica cada `.json` no-`creds.json`: si está truncado (`JSON.parse` falla) y su `.bak` no es válido, lo elimina (junto a sus `.tmp`/`.bak` muertos) y emite `auth-state: discarded corrupt session file <name> (unparseable JSON, no valid backup) — Baileys will rebuild it on next use`. Si el `.bak` sí es válido, no lo toca (Baileys recupera solo). `creds.json` nunca se descarta.
- Llamado en `connect()` antes de `useMultiFileAuthState`, para TODAS las cuentas (incluida la personal, que no usa el store).
- Tests (jest):
  - `sanitize discards a truncated session file and keeps the rest` → con `session-bad.json = '{"preKeyPublic":{"ty":'` (cortado a medias), `discarded === ['session-bad.json']`, quedan `['creds.json','session-good.json']`, y el log nombra el fichero.
  - `sanitize never discards creds.json (a corrupt pairing stays loud)`.
  - `sanitize leaves a corrupt file that has a valid .bak for baileys to recover`.
- Prueba end-to-end contra el **Baileys 7.1.0 real** (el mismo del pod: `@whiskeysockets+baileys@7.1.0_patch_hash=edbf5b8d…`): se crea una sesión, se trunca su fichero a mitad, y
  - **ANTES** de sanitize: `useMultiFileAuthState(...).keys.get('session', ['174869610295503:31'])` → `THREW AuthFileCorruptError` (reproduce el error del pod).
  - **DESPUÉS** de `sanitizeBaileysAuthDir`: `discarded = ['session-174869610295503-31.json']`, el log accionable se emite, y `keys.get` → `OK` (registro reconstruible), sin lanzar.

### C4 — No se toca a mano la sesión viva de la cuenta personal
- El diff no contiene `kubectl exec`/borrado/escritura sobre el PVC, ni scripts de reparación en el pod: `git diff origin/deploy/prod..HEAD --name-only` → solo `shared/src/session-store/adapters/baileys-auth.ts`, `connectors/whatsapp-web/src/baileys-client.ts`, `mcp-server/src/infrastructure/session-store/adapters.spec.ts`. La reparación del fichero corrupto real ocurre por código: en el próximo arranque tras el despliegue, `sanitize` lo descarta y Baileys lo reconstruye.

### C5 — PR contra deploy/prod, checks y evidencia; no se fusiona desde esta mesa
- Base `deploy/prod`, título con `DGX-2128`, evidencia por criterio en este fichero. La PR #647 queda OPEN; la fusión (que aquí es desplegar) no se hace desde esta mesa.
- Checks al abrir (head `b3c4079`): `mergeable: MERGEABLE`; `connectors-generated`, `duplicados`, `telegram-sync-tests`, `whatsapp-app`, `s3-tests` en `IN_PROGRESS`; los de `PR review` (juez/PR-Agent) `SKIPPED`/advisory. Sin fallos.

## Salida literal de company-aprobar estado

```
pocharlies-org/k8s-socialmedia-pocharlies#647: NO se puede fusionar
  modo: pendiente (el juez aún no ha dicho nada de este head; no se le espera)
  - checks sin terminar: CI / connectors-generated, duplicados / duplicados / duplicados, CI / telegram-sync-tests, CI / whatsapp-app, CI / s3-tests
```

Lectura: el único motivo de "NO se puede fusionar" es que los checks de CI aún están en curso (ninguno fallado). El juez está `pendiente` y es consultivo (no se le espera).

## Riesgo residual (lo no medido en esta mesa)

- La reparación del pod personal en ejecución llega con el despliegue (nueva imagen + restart del `whatsapp-connector`), no desde esta mesa: aquí se entrega el código y la PR. La ausencia del `AuthFileCorruptError` en el log del pod se comprueba tras el sync de ArgoCD contra `deploy/prod`.
- `sanitize` actúa sobre ficheros `.json` no-`creds.json`; un `creds.json` truncado sigue siendo un fallo ruidoso por diseño (no se desempareja en silencio). Si algún día se quisiera recuperar creds desde el `.bak` de forma forzada, es otra historia.
