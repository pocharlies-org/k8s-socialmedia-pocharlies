# mcp-socialmedia

## Local NAS deployment

The active source checkout is `/home/staticduo/git/socialmedia`. Start with
[deploy/README.md](deploy/README.md) for the Docker Compose workflow and
[.env.example](.env.example) for the full configuration template. On this NAS,
`.env` links to the private `/volume2/docker/social-media/.env`; editing it changes
the deployment configuration source. Never commit that file.

Public domains, connector URLs, storage, database, queue, cache and model endpoints
are configurable. Regenerate the account registry/gateway with `--env-file` after
changing domains, then apply Compose using that same file. Accounts remain defined
in `deploy/accounts.json`. No Kubernetes deployment is needed. The sections below
describe upstream components, including optional connectors not deployed here.

Personal-use MCP (Model Context Protocol) server that bridges WhatsApp, Telegram and Instagram to Claude / LLMs. Stores messages in PostgreSQL + pgvector, caches in Redis, files in MinIO, events in NATS. LLM access via LiteLLM proxy.

Repo: `git@github.com:pocharlies/whatsappmcp.git` (the directory is `mcp-socialmedia`; the GitHub name is legacy).

## Connectors

| Service | Port | Purpose |
|---|---|---|
| `whatsapp-connector` (whatsapp-web.js / Baileys) | 3001 | Personal WhatsApp Web account, persistent session |
| `telegram-connector` (gramjs) | 3002 | Telegram API, send + realtime |
| `telegram-sync` (telethon, Python) | 3080 | Telegram message ingestion to Postgres |
| `instagram-connector` (Graph API) | 3003 | Multi-account Instagram (DMs, comments, publish) |
| `whatsapp-cloud-connector` (Cloud API) | 3004 | WhatsApp Business Platform transport, webhook + send API |
| `mcp-server` | 3000 | Internal MCP server (HTTP) |
| `mcp-sse` | 3010 | Public MCP over SSE for Claude / clients |

Tool inventory (49 tools across the 3 platforms): see [MCP.md](./MCP.md).

### Reconnect backfill (WhatsApp) and NATS retention/reconnect — INFRA-112

On WhatsApp reconnect the Baileys connector catches up chat by chat: it anchors at the
right edge of the dropped window (freshest chats first) and pages backwards until it
reaches the outage start (or the newest stored message when there is no downtime
start), so no fixed lookback window leaves a hole. A connected
socket that receives no live message for the stale window is probed with a one-message
history request to its most active chat (INFRA-1740): an answer means the stream still
delivers and nothing happens; no answer forces a reconnect with its catch-up.
`WA_RECONNECT_BACKFILL_MAX_MESSAGES` (prod: 2000), `WA_RECONNECT_BACKFILL_MAX_MINUTES`
(prod: 15) and `WA_RECONNECT_STALE_MESSAGES_MINUTES` (prod: 120) bound it; ingested
rows carry the existing `source=baileys_history_sync` marker. The envs are declared in
`k8s/base/social-accounts.json` (`deploy.env`, all three WhatsApp accounts) and reach
the pods through the generated `k8s/base/generated/connectors.yaml` (re-run
`scripts/render-connectors.py` after editing the registry; CI checks freshness). The
global `WA_HISTORY_SYNC_ON_LOGIN` stays off.

NATS publishers of whatsapp-web and instagram keep a bounded retry buffer (entries +
age) instead of dropping events during an outage and republish on reconnect without
duplicating by event id; the telegram publisher reconnects with backoff instead of
crashing `main.ts`. Backoff knobs: `NATS_RECONNECT_BASE_MS` / `NATS_RECONNECT_MAX_MS`
(defaults 2000 / 30000). NATS subjects and event shapes are unchanged.

## Layout

```
mcp-socialmedia/
├── connectors/
│   ├── whatsapp-web/        # whatsapp-web.js / Baileys connector (3001)
│   ├── whatsapp-cloud/      # WhatsApp Cloud API connector (3004)
│   ├── telegram/            # gramjs connector — send + realtime (3002)
│   ├── telegram-sync/       # telethon ingestion to Postgres (3080)
│   └── instagram/           # Graph API connector (3003)
├── mcp-server/              # MCP server + SSE entrypoint (3000 / 3010)
├── shared/                  # Shared TS utilities
├── config/                  # nats / redis / minio configs
├── certs/                   # mTLS certs for inter-service comms
├── deploy/                  # Per-service compose fragments
└── docker-compose.yml       # Main compose; docker-compose.override.yml for prod
```

## CI/CD + GitOps

This repo follows the cluster standard:

- Every branch push and pull request runs CI on the Kubernetes-hosted ARC runner.
- Git tags build and push immutable images to Harbor using the tag name.
- ArgoCD deploys production from `k8s/overlays/prod` when the desired image tag
  or digest is updated there. Staging still uses the `stg` branch workflow to
  publish `stg-<sha>` images and stamp `k8s/overlays/stg`.

Operational details are in [docs/runbook.md](docs/runbook.md).

## LLM

Code uses LiteLLM (commit `07fa1db`) — Ollama removed.

```
LLM_BASE_URL=http://litellm-router:4000/v1   # local LiteLLM proxy
LLM_CHAT_MODEL=...                           # whatever LiteLLM is routing
```

Falls back to OpenAI `gpt-4o-mini` if `LLM_BASE_URL` is unset.

Embeddings: pgvector + bge-m3 via infinity-emb. The OpenAI SDK must use `encoding_format: 'float'` — see [MEMORY](./.claude/projects/-home-dibanez-mcp-socialmedia/memory/openai_sdk_v4_base64_dim_bug.md).

## Quick start

```bash
# 1. Configure
cp .env.example .env
# Edit .env — Telegram API id/hash + session, Instagram tokens, encryption keys

# 2. Generate mTLS certs (postgres / redis / nats / minio / clients)
./scripts/generate-certs.sh

# 3. Build and run
docker compose up -d --build

# 4. Verify
for p in 3001 3002 3003 3004 3010 3080 3090; do
  echo -n "port $p: "
  curl -s --max-time 3 "http://localhost:$p/health" || \
  curl -s --max-time 3 "http://localhost:$p/status"
  echo
done

# 5. WhatsApp — pair phone (first time)
curl http://localhost:3001/api/v1/auth/qr   # scan with WhatsApp mobile
# In k8s: QR page at https://whatsapp.e-dani.com/qr/page (Keycloak SSO login first).
# LAN: https://whatsapp-pro.lan.e-dani.com/qr/page (leila retirada 07-12, item 348)

# 6. Telegram — generate session string (first time)
docker compose exec telegram-connector npx tsx src/generate-session.ts
# Copy the printed session into .env as TELEGRAM_SESSION_STRING and restart

# 7. Print MCP config for Claude / MCPorter
pnpm mcp:print-config
```

## Key environment

```bash
# Postgres / Redis / NATS / MinIO — strong passwords in prod
POSTGRES_PASSWORD=
MINIO_ROOT_USER=
MINIO_ROOT_PASSWORD=

# Inter-service auth
CONNECTOR_SHARED_SECRET=
ENCRYPTION_KEY=
SESSION_ENCRYPTION_KEY=

# Telegram (https://my.telegram.org/apps)
TELEGRAM_API_ID=
TELEGRAM_API_HASH=
TELEGRAM_SESSION_STRING=        # gramjs (telegram-connector)
TELETHON_SESSION_STRING=        # telethon (telegram-sync)

# Instagram (multiple accounts)
INSTAGRAM_ACCOUNTS=skirmshop,barbelpapis
INSTAGRAM_SKIRMSHOP_ACCESS_TOKEN=
INSTAGRAM_SKIRMSHOP_BUSINESS_ACCOUNT_ID=
INSTAGRAM_BARBELPAPIS_ACCESS_TOKEN=
INSTAGRAM_BARBELPAPIS_BUSINESS_ACCOUNT_ID=
FACEBOOK_APP_ID=
FACEBOOK_APP_SECRET=
INSTAGRAM_WEBHOOK_VERIFY_TOKEN=
# Per-user Instagram pairing (SC-1194) — inert while CREDENTIAL_STORE_ENABLED is off (base manifest: false; prod overlay: true on instagram-connector only)
INSTAGRAM_LOGIN_APP_ID=          # Instagram Login app id (falls back to FACEBOOK_APP_ID)
INSTAGRAM_LOGIN_APP_SECRET=      # its secret (falls back to FACEBOOK_APP_SECRET)
INSTAGRAM_OAUTH_REDIRECT_URI=    # must match a Valid OAuth Redirect URI on the Meta app

# WhatsApp Cloud (official Business Platform transport)
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_BUSINESS_ACCOUNT_ID=
WHATSAPP_WEBHOOK_VERIFY_TOKEN=

# LLM
LLM_BASE_URL=http://litellm-router:4000/v1
LLM_CHAT_MODEL=

# Embeddings
EMBEDDING_BASE_URL=http://bge-m3-embedding:8000/v1
EMBEDDING_MODEL=bge-m3
EMBEDDING_DIMENSION=1024

# Sending
ENABLE_SENDING=true
EMERGENCY_DISABLE_SENDING=false

# MCP SSE auth (clients use Bearer)
MCP_SSE_AUTH_TOKEN=
```

## Instagram pairing per user (SC-1194 P1)

Each chat.e-dani.com user can pair **their own** Instagram account, stored in the
SC-705 credential store (`user_channel_credentials`, envelope-encrypted, keyed by the
gateway-verified `x-user-sub`). Everything below is inert while
`CREDENTIAL_STORE_ENABLED` is off. Live state (k8s/overlays/prod): ON on the
instagram-connector only, since b03f60f (SC-1214 C8, `patch-credential-store.yaml`; the
base manifest stays `false`); the WhatsApp connector keeps an explicit `false`, the
telegram connectors and mcp-server/mcp-sse do not set it (absent = OFF), and the
social-api / pairing pods run it ON (`patch-social-pairing-on.yaml`). Requests without
`x-user-sub` — webhook, jobs, the house accounts — keep the env accounts
(`INSTAGRAM_<NAME>_*`) serving their routes untouched. With the flag ON, `GET /health` with a
verified `x-user-sub` answers per actor (SC-1256, `http.instagram-connector.health.v1`):
a sub with no row gets `no_credential`, never the house accounts. The registry name
(`skirmshop`, `barbelpapis`) is not the Instagram name: a sub with a row shows up under
every registry account name, by design.

Flow (Instagram API with Instagram Login — Meta's standard OAuth, per the CTO ruling):

1. The user asks their agent: `social_manage_session` with `channel=instagram`,
   `action=startPairing`. The connector answers with the
   `https://www.instagram.com/oauth/authorize` link (scopes
   `instagram_business_basic` + `instagram_business_content_publish`, short-lived
   HMAC-signed `state` carrying the sub). The link is plain tool output — no new screen.
2. The user approves in the browser; Instagram redirects to
   `GET /oauth/instagram/callback` on the connector (exact-path rule on
   `whatsapp.e-dani.com` at the edge, mirrored for LAN/tailnet by
   `lan-instagram-callback` in k8s-infra, 5bcfb28 — SC-1254; the netpol
   `whatsapp-mcp-allow-traefik-instagram` admits the traefik-edge hostNetwork sources as a per-node /32
   allowlist, 8bfa7d1). Code → short-lived token → ~60-day long-lived exchange
   (`graph.instagram.com/v21.0/access_token?grant_type=ig_exchange_token`) runs
   server-side; tokens under 604.800 s (7 days) of `expires_in` are refused — a
   tripwire against storing a short-lived token as long-lived, not a promise about
   Meta's TTL (nominal ~60 days, measured drifting; INFRA-611).
3. The credential lands via `store.put` under `session_key = <sub>` (or
   `<sub>:<account>` for a second account). A caller with no row gets an explicit
   `no instagram credential for this user` — house tokens are never adopted, another
   user's rows are structurally unreachable.
4. Refresh-on-use: paired tokens are renewed via
   `graph.instagram.com/v21.0/refresh_access_token?grant_type=ig_refresh_token` when
   ≤14 days remain (Meta requires the token to be ≥24 h old); failures log loudly and
   keep serving the current token.

Facebook Login (EAA) remains only for the four endpoints without an Instagram-Login
equivalent (hashtag search/media, `/me/accounts`, business discovery).

## Security

- **Sending is gated** by `ENABLE_SENDING` (kill switch: `EMERGENCY_DISABLE_SENDING=true`).
- **mTLS everywhere** between services (postgres / redis / nats / minio / clients).
- **WhatsApp session encrypted at rest** (`SESSION_ENCRYPTION_KEY`).
- **MCP SSE** requires `Authorization: Bearer <MCP_SSE_AUTH_TOKEN>`.

## Importing existing chats

```bash
# WhatsApp chat export (Settings > Chats > Export Chat)
tsx scripts/import-data.ts whatsapp-txt "Chat - John.txt" "John" "Your Name"

# Telegram Desktop export (Settings > Advanced > Export Telegram data, JSON)
tsx scripts/import-data.ts telegram result.json your-telegram-id
```

## Common operations

```bash
# Status of all connectors
for p in 3001 3002 3003 3010 3080 3090; do curl -s http://localhost:$p/health; echo; done

# Message counts per platform
docker exec whatsappmcp-postgres-1 psql -U whatsappmcp -d whatsappmcp \
  -c "select platform, count(*) from messages group by platform;"

# Live logs
docker logs -f whatsappmcp-whatsapp-connector-1
docker logs -f telegram-sync
```

## Troubleshooting

- **WhatsApp lost session** — `rm -rf connectors/whatsapp-web/session-data/* && docker compose restart whatsapp-connector`, then re-scan QR.
- **Telegram realtime dead but `/health` OK** — gramjs `useWSS:true` bug. Confirm `useWSS: false` in [connectors/telegram/src/telegram-client.ts](./connectors/telegram/src/telegram-client.ts). See [memory note](./.claude/projects/-home-dibanez-mcp-socialmedia/memory/telegram_connector_useWSS_false.md).
- **Telegram messages stop landing in Postgres** — debug `telegram-sync`, not `telegram-connector` (the latter has no DB consumer). See [memory note](./.claude/projects/-home-dibanez-mcp-socialmedia/memory/telegram_ingestion_path.md).
- **Embedding dim mismatch (`expected 1024, got 256`)** — force `encoding_format: 'float'` on the OpenAI SDK call.

## License

Personal use only. Not affiliated with WhatsApp, Telegram, Meta, or any platform.
