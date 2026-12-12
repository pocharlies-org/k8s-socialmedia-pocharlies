/**
 * SSE HTTP entry point for the MCP Server.
 * Allows remote clients (e.g. mcporter on Mac) to connect via HTTP.
 *
 * Runs on MCP_SSE_PORT (default 3010).
 */

import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { Client, Pool } from 'pg';
import { ensureSearchIndexes } from '../application/search.service';
import { syncSocialAccountsBestEffort } from '../infrastructure/database/social-accounts';
import Redis from 'ioredis';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { writeNoSessionResponse } from './session-errors';
import { randomUUID } from 'node:crypto';
import { createMcpServer } from './runtime-server';
import { publicPage } from './public-page';
import {
  activateCurrentChatTurn,
  revokeCurrentChatTurn,
  listCurrentChatProposals,
  consumeCurrentChatProposal,
} from './current-chat-proposals';
import { actorFromHeaders, runWithRequestActor } from '@mcp-socialmedia/shared';
import { loadMcpRuntimeConfig, redisOptionsFor } from './runtime-config';
import { isReclaimable } from './streamable-sweep';

const config = loadMcpRuntimeConfig('sse');
const SSE_PORT = parseInt(process.env.MCP_SSE_PORT || '3010', 10);
const AUTH_TOKEN = process.env.MCP_SSE_AUTH_TOKEN || '';
const LANDING_PAGE = publicPage();

const HEARTBEAT_INTERVAL_MS = parseInt(process.env.SSE_HEARTBEAT_MS || '30000', 10);
const SESSION_MAX_AGE_MS = parseInt(process.env.SSE_MAX_AGE_MS || `${6 * 3600 * 1000}`, 10);
const TCP_KEEPALIVE_MS = parseInt(process.env.SSE_TCP_KEEPALIVE_MS || '60000', 10);

// Streamable-HTTP sessions are torn down only by an explicit DELETE (which MCP
// clients' close() does NOT send — terminateSession() is separate/optional) or
// by max-age. Dropping the GET notification stream does not fire the SDK
// transport's onclose either. Without reclamation, every client connect/
// disconnect cycle (agent turns, reconnects, multiple agents) leaks a session
// plus its isolated per-session MCP Server until the 6h max-age fires, growing
// the heap until the pod hits its memory limit and the server starts refusing
// new connections ("not connected"). The idle-sweep below reclaims sessions that
// have no open notification stream and have seen no POST/GET for STREAMABLE_IDLE_MS.
const STREAMABLE_IDLE_MS = parseInt(process.env.SSE_STREAMABLE_IDLE_MS || `${10 * 60 * 1000}`, 10);
const STREAMABLE_SWEEP_MS = parseInt(process.env.SSE_STREAMABLE_SWEEP_MS || '60000', 10);
const STREAMABLE_MAX_SESSIONS = parseInt(process.env.SSE_STREAMABLE_MAX_SESSIONS || '100', 10);
// SKIRM-832: grace for a session whose last notification stream died before it
// is reclaimed. A client that re-GETs within the grace keeps its session id;
// one that re-initializes (the reconnect loop) leaves the old one to be swept
// in ~2 sweep cycles instead of parking it for the full idle window.
const STREAMABLE_ORPHAN_MS = parseInt(process.env.SSE_STREAMABLE_ORPHAN_MS || '120000', 10);

interface SessionRecord {
  transport: SSEServerTransport;
  ip: string;
  ua: string;
  createdAt: number;
  heartbeat: () => void;
  maxAgeTimer: NodeJS.Timeout;
  cleanup: (reason: string) => void;
}

/** Buffer and JSON-parse a request body (server uses raw node:http, not express). */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      // Generated media may carry up to 8 MiB encoded as a base64 data URL.
      if (size > 12 * 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Best-effort TCP keepalive on a long-lived stream's socket so a dead peer (NAT
 * drop, proxy crash) is noticed within ~a minute instead of lingering as a
 * zombie. `setTimeout(0)` disables Node's own per-socket idle timeout.
 */
function applyTcpKeepAlive(req: IncomingMessage): void {
  try {
    req.socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
    req.socket.setTimeout(0);
  } catch {
    /* ignore */
  }
}

/**
 * SSE heartbeat: periodic comment lines (`: ping`) keep proxies / NAT / load
 * balancers from idling a long-lived stream out, and surface a dead client when
 * the write throws. Comment lines are valid SSE and are ignored by every MCP
 * client, so this is safe to interleave with the SDK's own event frames.
 * Returns stop() (also wired to fire on socket close/error). `onFail` runs at
 * most once, when a heartbeat write fails (peer gone).
 */
function startSseHeartbeat(res: ServerResponse, onFail: () => void): () => void {
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (!res.headersSent || res.writableEnded) return;
    try {
      res.write(': ping\n\n');
    } catch {
      stop();
      onFail();
    }
  }, HEARTBEAT_INTERVAL_MS);
  res.on('close', stop);
  res.on('error', stop);
  return stop;
}

async function main() {
  const dbPool = new Pool({
    connectionString: config.databaseUrl,
    max: 30,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'mcp-sse',
  } as any);
  // Touch the pool once so we surface bad credentials at boot.
  await dbPool.query('SELECT 1');
  await syncSocialAccountsBestEffort(dbPool);
  console.log('[SSE] Connected to database (pool max=30, statement_timeout=10s)');
  // Full-text index for unscoped social_search_messages (QA 02-10): built once,
  // CONCURRENTLY, in the background on its own connection; never blocks boot.
  void ensureSearchIndexes(
    async () => {
      const client = new Client({
        connectionString: config.databaseUrl,
        application_name: 'mcp-sse-index',
      });
      await client.connect();
      return client;
    },
    message => console.log(`[SSE] ${message}`)
  );

  const redisClient = new Redis(config.redisUrl, redisOptionsFor(config));
  console.log('[SSE] Connected to Redis');

  const mcpServer = createMcpServer(dbPool, redisClient, config);

  const sessions = new Map<string, SessionRecord>();

  // Streamable-HTTP sessions. Each owns an isolated MCP Server (correct response
  // routing per client), unlike the shared-server SSE path above.
  interface StreamableSession {
    transport: StreamableHTTPServerTransport;
    createdAt: number;
    // Bumped on every POST/GET for the session and while a notification stream
    // is open; drives the idle-sweep so abandoned sessions are reclaimed.
    lastActivity: number;
    // Count of currently-open server->client GET notification streams. A session
    // with an open stream (>0) is never idle-swept: the client is still here.
    openStreams: number;
    // SKIRM-832: who owns this session — the gateway-stamped sub (or '-' for
    // direct/LAN bearer calls), client ip and UA. Logged on the session lines
    // so a reconnect loop can be attributed to a client, not just a sid.
    sub: string;
    ip: string;
    ua: string;
    // Set when openStreams drops to 0; cleared by any new activity (see
    // streamable-sweep.ts).
    orphanedAt?: number;
    maxAgeTimer: NodeJS.Timeout;
  }
  const streamableSessions = new Map<string, StreamableSession>();

  const closeStreamable = (sid: string, reason: string) => {
    const session = streamableSessions.get(sid);
    if (!session) return;
    streamableSessions.delete(sid);
    clearTimeout(session.maxAgeTimer);
    const ageSec = Math.round((Date.now() - session.createdAt) / 1000);
    console.log(
      `[MCP] Streamable session ${sid} ${reason} sub=${session.sub} age=${ageSec}s (${streamableSessions.size} active)`
    );
    void session.transport.close().catch(() => {});
  };

  // Reclaim abandoned streamable sessions. A client that merely close()s its
  // transport sends no DELETE, and dropping the GET notification stream does not
  // fire the SDK transport's onclose, so without this the only cleanup is the 6h
  // max-age — an unbounded heap leak (one MCP Server per orphan). Sessions with a
  // live notification stream are protected (openStreams>0); idle, streamless ones
  // are evicted after STREAMABLE_IDLE_MS. A hard cap is the backstop for reconnect
  // storms faster than the idle window.
  const sweepStreamable = () => {
    const now = Date.now();
    for (const [sid, s] of streamableSessions) {
      if (isReclaimable(s, now, { idleMs: STREAMABLE_IDLE_MS, orphanMs: STREAMABLE_ORPHAN_MS })) {
        closeStreamable(sid, s.orphanedAt !== undefined ? 'orphan-sweep' : 'idle-sweep');
      }
    }
    if (streamableSessions.size > STREAMABLE_MAX_SESSIONS) {
      const evictable = Array.from(streamableSessions.entries())
        .filter(([, s]) => s.openStreams <= 0)
        .sort((a, b) => a[1].lastActivity - b[1].lastActivity);
      let over = streamableSessions.size - STREAMABLE_MAX_SESSIONS;
      for (const [sid] of evictable) {
        if (over-- <= 0) break;
        closeStreamable(sid, 'over-capacity');
      }
    }
  };
  const sweepTimer = setInterval(sweepStreamable, STREAMABLE_SWEEP_MS);
  sweepTimer.unref();

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', `http://localhost:${SSE_PORT}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health check (no auth required)
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          transport: 'sse+streamable-http',
          sessions: sessions.size,
          streamableSessions: streamableSessions.size,
        })
      );
      return;
    }

    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : LANDING_PAGE);
      return;
    }

    if (url.pathname.startsWith('/internal/hermes/')) {
      const secret = process.env.HERMES_CHAT_TOOL_SECRET;
      if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      try {
        if (req.method === 'POST' && url.pathname === '/internal/hermes/turns/activate') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          await activateCurrentChatTurn(
            redisClient,
            body?.account as string,
            body?.chat as string,
            body?.turn as string,
            body?.ttl as number
          );
          reply(200, { ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/internal/hermes/turns/revoke') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          await revokeCurrentChatTurn(
            redisClient,
            body?.account as string,
            body?.chat as string,
            body?.turn as string
          );
          reply(200, { ok: true });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/internal/hermes/proposals') {
          const proposals = await listCurrentChatProposals(
            redisClient,
            url.searchParams.get('account') || '',
            url.searchParams.get('chat') || ''
          );
          reply(200, { proposals });
          return;
        }
        const match = /^\/internal\/hermes\/proposals\/([0-9a-f-]{36})\/consume$/.exec(
          url.pathname
        );
        const rejected = /^\/internal\/hermes\/proposals\/([0-9a-f-]{36})$/.exec(url.pathname);
        if ((req.method === 'POST' && match) || (req.method === 'DELETE' && rejected)) {
          if (match && process.env.EMERGENCY_DISABLE_SENDING === 'true') {
            reply(503, { error: 'Sending is emergency disabled' });
            return;
          }
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const proposal = await consumeCurrentChatProposal(
            redisClient,
            (match || rejected)![1],
            body?.account as string,
            body?.chat as string,
            body?.turn as string
          );
          reply(proposal ? 200 : 404, proposal ? { proposal } : { error: 'Not found' });
          return;
        }
        reply(404, { error: 'Not found' });
      } catch {
        reply(400, { error: 'Invalid current-chat request' });
      }
      return;
    }

    // Bearer token auth (when MCP_SSE_AUTH_TOKEN is set)
    if (AUTH_TOKEN) {
      const authHeader = req.headers.authorization || '';
      if (authHeader !== `Bearer ${AUTH_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    // Streamable-HTTP endpoint (modern MCP transport, spec 2025-03-26).
    // POST = client->server (initialize opens a session), GET = server->client
    // notification stream, DELETE = explicit teardown. Session id travels in the
    // `mcp-session-id` header.
    if (url.pathname === '/mcp') {
      const sid = req.headers['mcp-session-id'] as string | undefined;

      if (req.method === 'POST') {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error' },
              id: null,
            })
          );
          return;
        }

        const existing = sid ? streamableSessions.get(sid) : undefined;
        if (existing) {
          existing.lastActivity = Date.now();
          existing.orphanedAt = undefined; // any POST proves the client is back
          // SC-552: per-request actor (x-user-sub / x-user-name injected by
          // the AgentGateway on /social). The AsyncLocalStorage wraps the SDK
          // call, so the tool-call handler it awaits sees the actor; no header
          // → empty actor → consumers take the exact legacy path.
          await runWithRequestActor(actorFromHeaders(req.headers), () =>
            existing.transport.handleRequest(req, res, body)
          );
          return;
        }

        // No (valid) session: only an `initialize` request may open one. A dead
        // session id gets 404 (not 400) so spec-compliant clients re-initialize
        // instead of retrying the zombie id forever — see session-errors.ts.
        if (!isInitializeRequest(body)) {
          writeNoSessionResponse(res, sid);
          return;
        }

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSid: string) => {
            const maxAgeTimer = setTimeout(
              () => closeStreamable(newSid, 'max-age'),
              SESSION_MAX_AGE_MS
            );
            const actor = actorFromHeaders(req.headers);
            const who = {
              sub: actor.sub || '-',
              ip: req.socket.remoteAddress || 'unknown',
              ua: String(req.headers['user-agent'] || '').slice(0, 80),
            };
            streamableSessions.set(newSid, {
              transport,
              createdAt: Date.now(),
              lastActivity: Date.now(),
              openStreams: 0,
              maxAgeTimer,
              ...who,
            });
            console.log(
              `[MCP] New streamable session ${newSid} sub=${who.sub} ip=${who.ip} ua="${who.ua}" (${streamableSessions.size} active)`
            );
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) closeStreamable(transport.sessionId, 'closed');
        };

        const sessionServer = mcpServer.createSessionServer();
        await sessionServer.connect(transport);
        await runWithRequestActor(actorFromHeaders(req.headers), () =>
          transport.handleRequest(req, res, body)
        );
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        const session = sid ? streamableSessions.get(sid) : undefined;
        if (!session) {
          writeNoSessionResponse(res, sid);
          return;
        }
        if (req.method === 'DELETE') {
          // Explicit client teardown. Logged so eviction-pattern diagnosis can
          // tell deliberate closes apart from idle-stream deaths.
          console.log(`[MCP] DELETE streamable session ${sid}`);
          await session.transport.handleRequest(req, res);
          return;
        }

        // GET opens the long-lived server->client notification stream. The MCP
        // client (StreamableHTTPClientTransport) keeps it open to receive
        // notifications and only retries it maxRetries=2 times before giving up
        // with onerror. Nothing was keeping it alive: an idle stream is dropped
        // by a proxy/NAT/conntrack hop after a few minutes, the client exhausts
        // its 2 retries, and the host (e.g. Claude Code) then treats the server
        // as "not connected" (and/or DELETEs the session) without re-initing —
        // until the whole agent session restarts. The heartbeat (`: ping` every
        // 30s, exactly like the /sse path below) keeps the stream live so the
        // client never gives up. We deliberately do NOT evict the session on a
        // heartbeat-write failure: the SDK owns the streamable session lifecycle
        // (DELETE / transport.close / max-age) and a GET stream may legitimately
        // drop and be re-opened with the same id.
        applyTcpKeepAlive(req);
        const stopBeat = startSseHeartbeat(res, () => {});
        const openedAt = Date.now();
        session.openStreams += 1;
        session.lastActivity = openedAt;
        session.orphanedAt = undefined; // the client re-GETed: it is here
        console.log(
          `[MCP] GET stream open ${sid} sub=${session.sub} (keepalive on, ${session.openStreams} stream(s))`
        );
        res.on('close', () => {
          stopBeat();
          session.openStreams = Math.max(0, session.openStreams - 1);
          session.lastActivity = Date.now();
          if (session.openStreams === 0) session.orphanedAt = Date.now();
          const ageSec = Math.round((Date.now() - openedAt) / 1000);
          console.log(`[MCP] GET stream closed ${sid} sub=${session.sub} age=${ageSec}s`);
        });
        await session.transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    // Admin: list active sessions
    if (url.pathname === '/admin/sessions' && req.method === 'GET') {
      const now = Date.now();
      const list = Array.from(sessions.entries()).map(([id, s]) => ({
        sessionId: id,
        ip: s.ip,
        ua: s.ua,
        ageMs: now - s.createdAt,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: list.length, sessions: list }, null, 2));
      return;
    }

    // Admin: force close a session
    const killMatch = url.pathname.match(/^\/admin\/sessions\/([^/]+)$/);
    if (killMatch && req.method === 'DELETE') {
      const id = killMatch[1];
      const s = sessions.get(id);
      if (!s) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      s.cleanup('admin-delete');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId: id }));
      return;
    }

    // SSE endpoint — client connects here to establish stream
    if ((url.pathname === '/sse' || url.pathname === '/') && req.method === 'GET') {
      const transport = new SSEServerTransport('/message', res);

      const ip = req.socket.remoteAddress || 'unknown';
      const ua = String(req.headers['user-agent'] || '').slice(0, 200);
      const createdAt = Date.now();

      // Keep the stream alive through proxies/NAT and notice dead clients. Here
      // the SSE stream *is* the session, so a failed heartbeat write (peer gone)
      // tears the session down.
      applyTcpKeepAlive(req);
      const heartbeat = startSseHeartbeat(res, () => doCleanup('heartbeat-write-failed'));

      const maxAgeTimer = setTimeout(() => doCleanup('max-age'), SESSION_MAX_AGE_MS);

      const doCleanup = (reason: string) => {
        if (sessions.delete(transport.sessionId)) {
          heartbeat();
          clearTimeout(maxAgeTimer);
          const ageSec = Math.round((Date.now() - createdAt) / 1000);
          console.log(
            `[SSE] Session ${transport.sessionId} ${reason} ip=${ip} age=${ageSec}s (${sessions.size} active)`
          );
          void transport.close().catch(() => {});
        }
      };

      sessions.set(transport.sessionId, {
        transport,
        ip,
        ua,
        createdAt,
        heartbeat,
        maxAgeTimer,
        cleanup: doCleanup,
      });

      transport.onclose = () => doCleanup('closed');
      req.on('close', () => doCleanup('req-closed'));
      res.on('close', () => doCleanup('res-closed'));
      req.on('error', () => doCleanup('req-error'));
      res.on('error', () => doCleanup('res-error'));

      console.log(
        `[SSE] New session ${transport.sessionId} ip=${ip} ua="${ua}" (${sessions.size} active)`
      );
      // SDK 1.x throws if a Server is connected to a 2nd transport, so each SSE
      // session gets its own isolated Server (also fixes response routing).
      await mcpServer.createSessionServer().connect(transport);
      return;
    }

    // Message endpoint — client POSTs JSON-RPC messages here
    if (url.pathname === '/message' && req.method === 'POST') {
      const sessionId = url.searchParams.get('sessionId');
      const s = sessionId ? sessions.get(sessionId) : undefined;
      if (!sessionId || !s) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid or missing sessionId' }));
        return;
      }

      await runWithRequestActor(actorFromHeaders(req.headers), () =>
        s.transport.handlePostMessage(req, res)
      );
      return;
    }

    // 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  httpServer.listen(SSE_PORT, '0.0.0.0', () => {
    console.log(`[SSE] MCP SSE Server listening on port ${SSE_PORT}`);
    console.log(`[SSE] Connect: http://localhost:${SSE_PORT}/sse`);
    console.log(
      `[SSE] heartbeat=${HEARTBEAT_INTERVAL_MS}ms tcp-keepalive=${TCP_KEEPALIVE_MS}ms max-age=${SESSION_MAX_AGE_MS}ms`
    );
    console.log(
      `[MCP] streamable idle-sweep=${STREAMABLE_IDLE_MS}ms orphan-sweep=${STREAMABLE_ORPHAN_MS}ms interval=${STREAMABLE_SWEEP_MS}ms cap=${STREAMABLE_MAX_SESSIONS}`
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[SSE] ${signal} received, shutting down...`);
    clearInterval(sweepTimer);
    for (const s of sessions.values()) s.cleanup(`shutdown-${signal}`);
    for (const sid of Array.from(streamableSessions.keys()))
      closeStreamable(sid, `shutdown-${signal}`);
    httpServer.close();
    await dbPool.end();
    await redisClient.quit();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(error => {
  console.error('[SSE] Fatal error:', error);
  process.exit(1);
});
