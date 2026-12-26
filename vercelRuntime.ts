import express, { type Express } from 'express';
import type { AppConfig } from './config.ts';
import { createApp, type CreateAppOptions } from './createApp.ts';
import mongoDB, { type DatabaseLifecycle } from './db.ts';
import { createLogger, type Logger } from './logger.ts';
import { connectRedis, type RedisResource } from './redisConnection.ts';
import { createCounter, type RateLimitCounter } from './rateLimitStore.ts';

export interface VercelRuntimeOptions {
  config: AppConfig;
  database?: DatabaseLifecycle;
  log?: Logger;
  appFactory?: (options: CreateAppOptions) => Express;
  redisFactory?: (config: AppConfig, log: Logger) => Promise<RedisResource>;
}

/** Lazy, idempotent runtime wrapper for Vercel Functions (Fluid Compute). */
export function createVercelApp({
  config,
  database = mongoDB,
  log = createLogger(),
  appFactory = createApp,
  redisFactory = connectRedis,
}: VercelRuntimeOptions): { app: Express; ensureReady: () => Promise<void>; shutdown: () => Promise<void> } {
  let redis: RedisResource | undefined;
  let activeCounter: RateLimitCounter | undefined;
  let readyPromise: Promise<void> | undefined;

  async function ensureReady(): Promise<void> {
    if (database.isReady() && activeCounter && (!redis || redis.isReady())) return;
    if (!readyPromise) {
      readyPromise = (async () => {
        let phase: 'database' | 'redis' = 'database';
        try {
          if (!database.isReady()) await database.connect(config);
          phase = 'redis';
          if (config.rateLimitStore === 'redis' && !redis) {
            redis = await redisFactory(config, log);
          }
          if (!activeCounter) {
            activeCounter = createCounter(config, redis?.client, redis?.restart);
          }
        } catch (error) {
          readyPromise = undefined;
          const code = (error as { code?: unknown } | null | undefined)?.code;
          log({
            event: 'startup',
            outcome: 'failed',
            code:
              phase === 'database'
                ? code === 'URL_INDEXES_MISSING' || code === 'BLOG_INDEXES_MISSING'
                  ? code
                  : 'DATABASE_STARTUP_FAILED'
                : 'REDIS_STARTUP_FAILED',
          });
          throw error;
        }
      })();
    }
    return readyPromise;
  }

  const lazyCounter: RateLimitCounter = {
    async consume(key, windowMs) {
      await ensureReady();
      return activeCounter!.consume(key, windowMs);
    },
  };

  const innerApp = appFactory({
    config,
    log,
    rateLimitCounter: lazyCounter,
    isReady: () => database.isReady() && (!redis || redis.isReady()),
  });

  const app = express();
  app.disable('x-powered-by');
  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.use(async (req, res, next) => {
    try {
      await ensureReady();
      next();
    } catch {
      if (req.path === '/health/ready') {
        res.status(503).json({ status: 'not_ready' });
        return;
      }
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        res.status(503).json({ error: 'Service temporarily unavailable', code: 'SERVICE_UNAVAILABLE' });
        return;
      }
      res.status(503).send('Service temporarily unavailable');
    }
  });
  app.use(innerApp);

  async function shutdown(): Promise<void> {
    readyPromise = undefined;
    activeCounter = undefined;
    const currentRedis = redis;
    redis = undefined;
    await Promise.allSettled([database.disconnect(), currentRedis?.close()]);
  }

  return { app, ensureReady, shutdown };
}
