import http from 'node:http';
import type { EventEmitter } from 'node:events';
import type { Express } from 'express';
import type { AppConfig } from './config.ts';
import { createApp, type CreateAppOptions } from './createApp.ts';
import mongoDB, { type DatabaseLifecycle } from './db.ts';
import { createLogger, type Logger } from './logger.ts';
import { connectRedis, type RedisResource } from './redisConnection.ts';
import { createCounter } from './rateLimitStore.ts';

interface SignalSource extends Pick<EventEmitter, 'once' | 'removeListener'> {
  exitCode?: number | string | null;
  exit(code?: number): never | void;
}

export interface StartOptions {
  config: AppConfig;
  database?: DatabaseLifecycle;
  log?: Logger;
  appFactory?: (options: CreateAppOptions) => Express | http.RequestListener;
  serverFactory?: (listener: Express | http.RequestListener) => http.Server;
  signals?: SignalSource;
  redisFactory?: (config: AppConfig, log: Logger) => Promise<RedisResource>;
}

export interface RunningApplication {
  app: Express | http.RequestListener;
  server: http.Server;
  shutdown(): Promise<void>;
}

/** Await persistence/index readiness before opening a socket. */
export async function start({
  config,
  database = mongoDB,
  log = createLogger(),
  appFactory = createApp,
  serverFactory = http.createServer,
  signals = process,
  redisFactory = connectRedis,
}: StartOptions): Promise<RunningApplication> {
  let accepting = false;
  let server: http.Server | undefined;
  let redis: RedisResource | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let startupPhase: 'database' | 'redis' | 'listener' = 'database';

  async function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    accepting = false;
    shutdownPromise = (async () => {
      signals.removeListener('SIGINT', onSignal);
      signals.removeListener('SIGTERM', onSignal);
      const drain = server
        ? new Promise<void>((resolve, reject) => {
            server!.close((error) => (error ? reject(error) : resolve()));
            server!.closeIdleConnections();
          })
        : Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (server) server.closeAllConnections();
          redis?.destroy();
          reject(new Error('Shutdown deadline exceeded'));
        }, config.shutdownTimeoutMs);
      });
      try {
        // Disconnect is part of the same shutdown budget, including failure paths.
        await Promise.race([
          drain.finally(async () => {
            const results = await Promise.allSettled([database.disconnect(), redis?.close()]);
            const failed = results.find((result) => result.status === 'rejected');
            if (failed && failed.status === 'rejected') throw failed.reason;
          }),
          deadline,
        ]);
        log({ event: 'shutdown', outcome: 'ok' });
      } catch (error) {
        log({ event: 'shutdown', outcome: 'failed' });
        throw error;
      } finally {
        clearTimeout(timer);
      }
    })();
    return shutdownPromise;
  }

  function onSignal() {
    shutdown().then(
      () => {
        signals.exitCode = 0;
      },
      () => {
        signals.exit(1);
      },
    );
  }

  try {
    // TEST does not open a listener: tests construct the app explicitly instead.
    if (config.test) throw new Error('TEST mode cannot start a server');
    await database.connect(config);
    startupPhase = 'redis';
    if (config.rateLimitStore === 'redis') redis = await redisFactory(config, log);
    const rateLimitCounter = createCounter(config, redis?.client, redis?.restart);
    startupPhase = 'listener';
    const app = appFactory({
      config,
      log,
      rateLimitCounter,
      isReady: () => accepting && database.isReady() && (!redis || redis.isReady()),
    });
    server = serverFactory(app);
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(config.port, config.bindHost, () => {
        server!.removeListener('error', reject);
        resolve();
      });
    });
    server.on('error', () => {
      log({ event: 'listener', outcome: 'failed' });
      shutdown().then(
        () => {
          signals.exitCode = 1;
        },
        () => {
          signals.exit(1);
        },
      );
    });
    accepting = true;
    signals.once('SIGINT', onSignal);
    signals.once('SIGTERM', onSignal);
    log({ event: 'startup', outcome: 'ready' });
    return { app, server, shutdown };
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    log({
      event: 'startup',
      outcome: 'failed',
      code:
        startupPhase === 'database'
          ? code === 'URL_INDEXES_MISSING' || code === 'BLOG_INDEXES_MISSING'
            ? code
            : 'DATABASE_STARTUP_FAILED'
          : startupPhase === 'redis'
            ? 'REDIS_STARTUP_FAILED'
            : 'LISTENER_STARTUP_FAILED',
    });
    await shutdown();
    throw error;
  }
}
