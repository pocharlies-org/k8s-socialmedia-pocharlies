import { createServer, IncomingMessage, ServerResponse } from 'http';
import { JSONCodec, Codec } from 'nats';
import pino from 'pino';
import {
  MessageReceivedEvent,
  DedupCache,
  MeCache,
  NatsSubscriber,
  stopOnSignals,
} from '@mcp-socialmedia/shared';
import { loadConfig, BridgeConfig, ConfigError } from './config';
import { shouldForward } from './filter';
import { GatewayClient } from './gateway-client';
import { Waker } from './wake';

const logger = pino({ transport: { target: 'pino-pretty', options: { colorize: true } } });

const jsonCodec: Codec<MessageReceivedEvent> = JSONCodec();

/**
 * In-process counters for /status + observability. PII-free.
 */
const metrics = {
  received: 0,
  forwarded: 0,
  /** Subset of `forwarded` that were own-outbound team touches (F0.5). */
  forwardedFromMe: 0,
  droppedByReason: new Map<string, number>(),
  gatewayDelivered: 0,
  gatewayDroppedAuth: 0,
  gatewayDroppedBadRequest: 0,
  gatewayExhausted: 0,
};

function countDrop(reason: string): void {
  metrics.droppedByReason.set(reason, (metrics.droppedByReason.get(reason) ?? 0) + 1);
}

class Bridge {
  private readonly nats: NatsSubscriber;

  constructor(
    private readonly config: BridgeConfig,
    private readonly meCache: MeCache,
    private readonly dedup: DedupCache,
    private readonly gateway: GatewayClient,
    private readonly waker: Waker | null
  ) {
    this.nats = new NatsSubscriber({
      natsUrl: config.natsUrl,
      natsCaCert: config.natsCaCert,
      queue: config.natsQueueGroup,
      subjects: ['whatsapp.MessageReceived'],
      logger,
      onMessage: (_subject, data) => this.receive(data),
    });
  }

  isConnected(): boolean {
    return this.nats.isConnected();
  }

  start(): Promise<void> {
    return this.nats.start();
  }

  async stop(): Promise<void> {
    await this.nats.stop();
    await this.waker?.flush();
  }

  private async receive(data: Uint8Array): Promise<void> {
    let event: MessageReceivedEvent;
    try {
      event = jsonCodec.decode(data);
    } catch (error) {
      // Undecodable payload => fail-closed drop.
      countDrop('decode-error');
      logger.error({ err: String(error) }, 'FAIL-CLOSED: undecodable NATS payload, dropping');
      return;
    }
    await this.handle(event);
  }

  private async handle(event: MessageReceivedEvent): Promise<void> {
    metrics.received++;
    // PII-safe context only.
    const waMessageId = (event?.waMessageId || '').trim();
    const account = event?.account;

    let ownJid = '';
    try {
      ownJid = await this.meCache.getOwnJid();
    } catch (error) {
      // getOwnJid never throws, but be defensive: unknown own JID => fail closed.
      logger.error({ err: String(error) }, 'FAIL-CLOSED: getOwnJid threw, dropping');
    }

    const decision = shouldForward(event, ownJid, this.dedup);
    if (!decision.forward) {
      countDrop(decision.reason);
      logger.info({ waMessageId, account, reason: decision.reason }, 'dropped');
      return;
    }

    // F0.5: our own outbound (operator replying from the phone) is forwarded
    // FLAGGED so downstream treats it as a team touch. Stamp the flag
    // explicitly — the own-JID-derived case may lack it on the wire.
    const outbound: MessageReceivedEvent =
      decision.fromMe === true ? { ...event, fromMe: true } : event;

    // Before the forward, which may retry for minutes: the desk is who acts.
    if (decision.fromMe !== true) this.waker?.wake(event);
    // Recovered after a disconnect: only the desk, nothing downstream answers it late.
    if (event.offline) return;

    const result = await this.gateway.forward(outbound, { waMessageId, account });
    if (result.ok) {
      metrics.forwarded++;
      if (decision.fromMe === true) metrics.forwardedFromMe++;
      metrics.gatewayDelivered++;
    } else if (result.outcome === 'dropped-auth') {
      metrics.gatewayDroppedAuth++;
    } else if (result.outcome === 'dropped-bad-request') {
      metrics.gatewayDroppedBadRequest++;
    } else {
      metrics.gatewayExhausted++;
    }
  }
}

function statusPayload(
  bridge: Bridge,
  meCache: MeCache,
  dedup: DedupCache,
  waker: Waker | null
): Record<string, unknown> {
  return {
    status: bridge.isConnected() && meCache.isReady() ? 'ok' : 'degraded',
    service: 'whatsapp-synapse-bridge',
    natsConnected: bridge.isConnected(),
    ownJidKnown: meCache.isReady(),
    dedupSize: dedup.size(),
    metrics: {
      received: metrics.received,
      forwarded: metrics.forwarded,
      forwardedFromMe: metrics.forwardedFromMe,
      gatewayDelivered: metrics.gatewayDelivered,
      gatewayDroppedAuth: metrics.gatewayDroppedAuth,
      gatewayDroppedBadRequest: metrics.gatewayDroppedBadRequest,
      gatewayExhausted: metrics.gatewayExhausted,
      ...(waker ? { wakes: waker.counters } : {}),
      droppedByReason: Object.fromEntries(metrics.droppedByReason),
    },
  };
}

function startHealthServer(
  port: number,
  bridge: Bridge,
  meCache: MeCache,
  dedup: DedupCache,
  waker: Waker | null
): ReturnType<typeof createServer> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url || '/';
    if (url === '/health' || url === '/healthz') {
      // Liveness/readiness: process is up + NATS reachable. Own-JID readiness is
      // surfaced separately so a missing /me does not crashloop the pod, but the
      // filter still fails closed until /me succeeds.
      const ready = bridge.isConnected();
      res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: ready ? 'ok' : 'degraded', natsConnected: ready }));
      return;
    }
    if (url === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(statusPayload(bridge, meCache, dedup, waker)));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  server.listen(port, () => logger.info({ port }, 'health server listening'));
  return server;
}

async function main(): Promise<void> {
  let config: BridgeConfig;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.fatal({ err: error.message }, 'invalid configuration; refusing to start');
    } else {
      logger.fatal({ err: String(error) }, 'failed to load configuration');
    }
    process.exit(1);
    return;
  }

  const meCache = new MeCache({
    connectorUrl: config.connectorUrl,
    connectorSharedSecret: config.connectorSharedSecret,
    ttlMs: config.meCacheTtlMs,
    logger,
  });
  const dedup = new DedupCache(config.dedupTtlMs, config.dedupMax);
  const gateway = new GatewayClient({
    url: config.gatewayWebhookUrl,
    secret: config.whatsappWebhookSecret,
    logger,
  });
  const waker = config.eventosUrl
    ? new Waker(
        new GatewayClient({ url: config.eventosUrl, secret: config.eventosSecret, logger }),
        config.eventosSecret,
        logger
      )
    : null;
  if (waker && !config.eventosSecret) {
    logger.error('SYNAPSE_EVENTOS_SECRET is unset: the desk will NOT be woken');
  }
  const bridge = new Bridge(config, meCache, dedup, gateway, waker);

  const server = startHealthServer(config.port, bridge, meCache, dedup, waker);

  // Warm the own-JID cache eagerly (best effort; filter stays fail-closed until ok).
  void meCache.getOwnJid();

  await bridge.start();

  stopOnSignals(server, () => bridge.stop(), logger);
}

void main();
