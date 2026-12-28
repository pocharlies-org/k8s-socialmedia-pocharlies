import { connect, ConnectionOptions, NatsConnection } from 'nats';

/** `connect` de nats.js con la credencial del cliente (NATS_USER / NATS_PASSWORD), si está. */
export function connectNats(options: ConnectionOptions): Promise<NatsConnection> {
  return connect({ user: process.env.NATS_USER, pass: process.env.NATS_PASSWORD, ...options });
}
