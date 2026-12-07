/**
 * SKIRM-832: reclamation rule for streamable-HTTP sessions (used by the
 * idle-sweep in sse-server.ts, tested here because sse-server.ts is a script).
 *
 * A session is reclaimable when it has no open notification stream and either
 * (a) the classic idle window elapsed with no POST/GET, or (b) its last stream
 * closed more than orphanMs ago with no further activity — the client
 * re-initialized and abandoned the old session. (b) is the fix for re-init
 * churn parking dead sessions (each owning an isolated MCP Server) until the
 * 10-min idle window: measured 07-12, 25 "active" sessions on 6 TCP
 * connections because every stream death (gateway bodyTimeout ~300s, hermes
 * ~6-min reconnect) left its session behind for a full idle window.
 */
export interface StreamableSweepInput {
  /** Last POST/GET for the session (also bumped when a stream closes). */
  lastActivity: number;
  /** Open server->client GET notification streams; >0 means the client is here. */
  openStreams: number;
  /** Set when openStreams drops to 0; cleared by any new activity. */
  orphanedAt?: number;
}

export interface StreamableSweepConfig {
  idleMs: number;
  orphanMs: number;
}

export function isReclaimable(
  s: StreamableSweepInput,
  now: number,
  cfg: StreamableSweepConfig
): boolean {
  if (s.openStreams > 0) return false;
  if (now - s.lastActivity > cfg.idleMs) return true;
  return s.orphanedAt !== undefined && now - s.orphanedAt > cfg.orphanMs;
}
