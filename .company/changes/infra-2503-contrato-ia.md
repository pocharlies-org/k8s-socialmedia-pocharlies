# INFRA-2503 · contrato de la API interna de IA (`/internal/ai/*`)

Decisión: contrato definitivo acordado con el puente `sauvage.py`
(`k8s-orca-pocharlies#625`) y escrito en `CONTRACTS.yaml` (seis entradas
`http.sauvage-admin.internal-ai-*.v1`) y `docs/sauvage-admin.md`. Lo implementa
`apps/sauvage-admin/lib/worker-app.mjs` en la historia 5.

- Token propio `SAUVAGE_WEB_TOKEN`, solo válido en `/internal/ai/*` (401 con
  `SAUVAGE_INTERNAL_TOKEN` y viceversa). Clave creada por `security-local` en
  el item `sauvage-admin`.
- `POST /internal/ai/propuestas` exige `X-Sauvage-Admin-Id`, leído por el
  puente de la marca `owner` que deja la fachada en la sesión web; nunca de la
  IA. Solo inserta una propuesta pendiente.
- Red: worker :3092 solo desde la web (`whatsapp-mcp/sauvage-admin`), el pod
  `paseo/orca-atlantic-0` (`app.kubernetes.io/name: orca-atlantic`) y los nodos
  para probes; sin `10.42.0.0/16`.

Quién se mueve: la web y el worker al implementar la historia 5; este cambio
solo documenta y registra el contrato. No toca código ni despliega.
