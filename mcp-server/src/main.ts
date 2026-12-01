// This file is for the background ingestion service
// The MCP server entry point is in src/mcp/index.ts

import { createServer } from 'node:http';
import { Pool } from 'pg';
import { EventConsumers } from './infrastructure/events/consumers';
import { MessageIngestionService } from './application/message-ingestion.service';
import { InstagramIngestionService } from './application/instagram-ingestion.service';
import { EmbeddingJob } from './infrastructure/jobs/embedding-job';
import { MinIOClient } from './infrastructure/storage/minio-client';
import { NotificationDispatcher } from './infrastructure/events/notification-dispatch';

// SC-1239 C2: no hardcoded fallback — fail at startup naming the variable.
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error(
    'DATABASE_URL is unset: refusing to start the ingestion service without an explicit database connection'
  );
}
const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const NATS_CA_CERT = process.env.NATS_CA_CERT;
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'dev-encryption-key-change-in-production';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const PORT = parseInt(process.env.PORT || '3000', 10);

async function main() {
  const dbPool = new Pool({
    connectionString: DATABASE_URL,
    max: 30,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    application_name: 'mcp-server',
  } as any);
  await dbPool.query('SELECT 1');
  console.log('Connected to database (pool max=30, statement_timeout=10s)');

  // Create ingestion services
  const ingestionService = new MessageIngestionService(dbPool, ENCRYPTION_KEY);
  // DGX-2032: object storage so IG profile pictures can be copied (inbox avatars);
  // without it the ingestion still works, it just never writes avatar_url.
  const s3Endpoint = process.env.S3_ENDPOINT || process.env.MINIO_ENDPOINT || '';
  const storage = s3Endpoint
    ? new MinIOClient(
        s3Endpoint,
        process.env.AWS_ACCESS_KEY_ID || process.env.MINIO_ACCESS_KEY || '',
        process.env.AWS_SECRET_ACCESS_KEY || process.env.MINIO_SECRET_KEY || '',
        process.env.S3_BUCKET || process.env.MINIO_BUCKET || 'whatsapp-attachments'
      )
    : undefined;
  const instagramService = new InstagramIngestionService(dbPool, storage);

  // Create event consumers with TLS support
  const consumers = new EventConsumers(NATS_URL, ingestionService, NATS_CA_CERT, instagramService);
  await consumers.connect();

  // DGX-1999: notificaciones iOS por chat (banner normal). Apagado sin ALERTAS_HMAC_NOTIFICACIONES.
  const notificationDispatcher = new NotificationDispatcher(dbPool, NATS_URL, NATS_CA_CERT);
  await notificationDispatcher.start().catch(e => console.error('notification dispatch:', e));

  const healthServer = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'mcp-server-ingestion' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  healthServer.listen(PORT, () => {
    console.log(`Ingestion health endpoint listening on port ${PORT}`);
  });

  // Start embedding job only if OPENAI_API_KEY is configured
  let embeddingJob: EmbeddingJob | null = null;
  if (OPENAI_API_KEY) {
    embeddingJob = new EmbeddingJob(NATS_URL, dbPool, OPENAI_API_KEY, ENCRYPTION_KEY, NATS_CA_CERT);
    await embeddingJob.start();
    console.log('Embedding pipeline started (OpenAI)');
  } else {
    console.log('OPENAI_API_KEY not set - embedding pipeline disabled');
  }

  console.log('MCP Server message ingestion pipeline started');

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down...`);
    if (embeddingJob) await embeddingJob.stop();
    await notificationDispatcher.stop();
    await consumers.disconnect();
    await dbPool.end();
    healthServer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
