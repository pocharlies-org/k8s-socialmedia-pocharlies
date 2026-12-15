Rol: messages · Fecha: 2026-12-08 · Sesión: orca-messages · Estado: LISTO

# 50-entrega — DGX-2124: retirar whatsapp-connector-leila (apaga la cuenta y retira sus cargas)

## Que se hizo (ronda actual: dos acciones)

La retirada del conector ya estaba hecha en la rama `pocharlies/retirar-whatsapp-leila` (head previo `75972b9`, PR #637 contra `deploy/prod`). En esta ronda se hicieron las dos cosas que faltaban:

1. **Titulo de la PR con la clave.** Renombrado a `DGX-2124: retirar whatsapp-connector-leila (apaga la cuenta y retira sus cargas)` via `gh api -X PATCH .../pulls/637` (el token no tiene scope `read:org`, por eso no paso por `gh pr edit`; la via REST solo necesita `repo`).
2. **Fuera el conflicto con `deploy/prod`.** En la rama existente: `git fetch origin` y `git merge origin/deploy/prod` (nunca rebase, nunca force). El tronco habia avanzado (INFRA-1702 de PVCs `whatsapp-session-local-*` + `local-path-retain`, y DGX-2119 de canales de comunidades). Dos ficheros en conflicto, resueltos manteniendo la retirada de leila y sin tocar lo que trajeron esos merges:
   - `CLAUDE.md` — tabla de conectores: se quedan los nombres de PVC nuevos de INFRA-1702 (personal/professional) y la fila de leila sigue como retirada (`⛔ retirada 07-12 (item 348)`, cuenta `enabled: false`).
   - `k8s/base/generated/connectors.yaml` — fichero GENERADO. Regenerado con `python3 scripts/render-connectors.py` sobre el `k8s/base/social-accounts.json` ya fusionado (la cuenta leila apagada no emite cargas). `--check` sale en verde, asi el fichero queda consistente con la fuente y con la guarda de CI.
   - Merge commiteado como `2db17d5` y empujado a la rama (`75972b9..2db17d5`). `git merge-base --is-ancestor origin/deploy/prod HEAD` → SI: `deploy/prod` es ancestro de HEAD.

## PR

https://github.com/pocharlies-org/k8s-socialmedia-pocharlies/pull/637 — rama `pocharlies/retirar-whatsapp-leila`, base `deploy/prod`, head `2db17d5`. NO fusionada: la fusion la entrega la mesa messages a la mesa it (ahi fusionar es desplegar).

## Evidencia por criterio

### C1 — `whatsapp:leila` apagada en el registro, sin borrar la cuenta
- `k8s/base/social-accounts.json`: la entrada `channel: whatsapp, accountId: leila` queda con `"enabled": false` y la cuenta sigue declarada (con su `connectorUrl` y su bloque `deploy`).
- Mecanismo en `mcp-server/src/domain/account-registry.ts`: `accountNamespaces()` llama `getAccounts(undefined, true)` (incluye las apagadas) → `leila` sigue en los namespaces de BD y `stripAccount` decodifica el prefijo `leila:` historico. `activeNamespaces()` llama `getAccounts()` (solo activas) → `leila` queda fuera y `normalizeAccount` (account.ts:50) lanza para trafico nuevo.
- Test que lo afirma: `mcp-server/src/domain/account.spec.ts` → `retires leila: prefix still decoded, new writes rejected (SC-1144 fase 2)`: `accountKey('leila', ...)` lanza `/Unknown or disabled account/` y `stripAccount('leila:tg_123')` devuelve `{ account: 'leila', id: 'tg_123' }`.
- Salida literal (ejecutado en esta ronda, tras `pnpm --filter @mcp-socialmedia/shared build`): `npx jest src/domain/account.spec.ts src/domain/account-registry.spec.ts` → `Test Suites: 2 passed, 2 total` / `Tests: 35 passed, 35 total`.

### C2 — Sus cargas dejan de desplegarse
- `k8s/base/generated/connectors.yaml` regenerado: `grep -c 'leila' k8s/base/generated/connectors.yaml` → `0`. No queda Deployment, Service, PVC ni IngressRoute de `whatsapp-connector-leila` (el host `whatsapp-leila.lan.e-dani.com` tampoco: `grep -rn 'whatsapp-leila' k8s/` no da nada).
- `python3 scripts/render-connectors.py --check` → exit 0 (el fichero generado cuadra con la fuente; es lo que aplica ArgoCD).
- Riesgo residual: la ausencia del pod/Job en el cluster se comprueba tras el sync de ArgoCD contra `deploy/prod`, que no ocurre desde esta mesa (no se fusiona aqui). Lo estatico (la carga ya no se genera) si esta medido y es lo que garantiza que el sync no la cree.

### C3 — Ninguna fila historica `leila:` se toca ni se borra
- El diff `origin/deploy/prod..HEAD` no trae ficheros de migracion ni SQL: `git diff origin/deploy/prod..HEAD --name-only | grep -iE 'migrat|\.sql'` no da nada.
- Ningun `DELETE`/`UPDATE` sobre filas leila en el diff. La cuenta se mantiene declarada (`enabled: false`), asi el mapeo del namespace `leila:` sobrevive y las ~filas historicas conservan su prefijo decodificable (afirmado por el test de C1).

### C4 — PR contra `deploy/prod`, con `DGX-2124` en el titulo, sin conflictos, checks y evidencia
- Base: `deploy/prod`. Titulo: `DGX-2124: retirar whatsapp-connector-leila (apaga la cuenta y retira sus cargas)`.
- Sin conflictos: `gh pr view 637 ... mergeable` → `MERGEABLE` (antes del merge era `CONFLICTING`/`DIRTY`).
- Checks en el head `2db17d5`: `connectors-generated` pass, `duplicados` pass, `review / Aviso en Telegram` pass, `review / Review del PR (juez)` pass, `telegram-sync-tests` pass, `whatsapp-app` pass; `s3-tests` en curso al momento de reportar. Riesgo residual: `s3-tests` (bateria de MinIO/S3, ajena a esta retirada) quedaba `pending` al reportar; hay que releerla en verde antes de dar por checks verdes.
- Evidencia de cada criterio: este fichero.

### C5 — No se fusiona desde esta mesa
- La PR #637 queda `OPEN`, sin fusionar. La fusion la lleva la mesa messages a la mesa it.

## Salida literal de company-aprobar estado (al reportar)

```
pocharlies-org/k8s-socialmedia-pocharlies#637: NO se puede fusionar
  modo: juez (consultivo; riesgo alto: argocd)
  juez EN_ESPERA (riesgo normal; motivos: sin_criterios; codigo -; job SUCCESS): informativo, no bloquea (company-aprobar hallazgos pocharlies-org/k8s-socialmedia-pocharlies#637)
  - checks sin terminar: CI / s3-tests
```

Lectura: el unico motivo de "NO se puede fusionar" es `s3-tests` sin terminar (no un fallo). El juez esta `EN_ESPERA` y es consultivo (no bloquea); su motivo `sin_criterios` es informativo.

## Riesgo residual (lo no medido en esta mesa)

- `s3-tests` quedaba `pending` al reportar: releerla en verde antes de considerar los checks completos.
- Ausencia del pod/Job `whatsapp-connector-leila` en el cluster: se comprueba tras el sync de ArgoCD contra `deploy/prod` (post-merge, fuera de esta mesa). La carga ya no se genera (C2 estatico), que es lo que impide que el sync la cree.
