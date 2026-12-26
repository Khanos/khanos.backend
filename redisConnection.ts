import { createClient } from 'redis';
import type { AppConfig } from './config.ts';
import type { Logger } from './logger.ts';
import { safeStoreCode, withDeadline, type RedisCommandClient } from './rateLimitStore.ts';

interface ManagedRedisClient extends RedisCommandClient {
  readonly isOpen: boolean;
  connect(): Promise<unknown>;
  close(): Promise<unknown>;
  destroy(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RedisResource {
  client: ManagedRedisClient;
  isReady: () => boolean;
  destroy: () => void;
  restart: () => void;
  close: () => Promise<void>;
}

export type RedisClientFactory = (options: Record<string, unknown>) => ManagedRedisClient;

/** One client per start/process, never opened by an app factory or request. */
export async function connectRedis(
  config: Pick<AppConfig, 'redisUrl' | 'rateLimitStoreTimeoutMs' | 'redisTlsRejectUnauthorized'>,
  log: Logger,
  clientFactory: RedisClientFactory = createClient as unknown as RedisClientFactory,
): Promise<RedisResource> {
  let client: ManagedRedisClient | undefined;
  try {
    const redisUrl = config.redisUrl ?? '';
    client = clientFactory({
      url: redisUrl,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 1000,
      socket: {
        connectTimeout: config.rateLimitStoreTimeoutMs,
        // Explicit opt-in for Heroku KVS self-signed certificates; TLS stays enabled.
        ...(redisUrl.startsWith('rediss:') ? { rejectUnauthorized: config.redisTlsRejectUnauthorized } : {}),
        // This lifecycle owns one bounded recovery loop, including handshakes.
        reconnectStrategy: false,
      },
    });
    const activeClient = client;
    // Never forward exception text (which can contain credentials).
    activeClient.on('error', (error: unknown) => {
      const code = safeStoreCode(error);
      log({ event: 'redis', outcome: 'unavailable', ...(code ? { code } : {}) });
    });
    await withDeadline(() => activeClient.connect(), config.rateLimitStoreTimeoutMs);
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let recoveryAttempts = 0;
    let recovering = false;
    const destroy = () => {
      closed = true;
      clearTimeout(reconnectTimer);
      // close() sets isOpen=false before pending replies drain. destroy() must
      // still run on timeout to release that socket; node-redis is idempotent.
      activeClient.destroy();
    };
    const scheduleRecovery = () => {
      if (closed || reconnectTimer) return;
      const delay = Math.min(250 * 2 ** Math.min(recoveryAttempts, 4), 3000) + Math.floor(Math.random() * 250);
      recoveryAttempts += 1;
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = undefined;
        if (closed) return;
        recovering = true;
        try {
          await withDeadline(() => activeClient.connect(), config.rateLimitStoreTimeoutMs);
          recoveryAttempts = 0;
        } catch (error) {
          if (closed) return;
          activeClient.destroy();
          const code = safeStoreCode(error);
          log({ event: 'redis', outcome: 'unavailable', ...(code ? { code } : {}) });
          scheduleRecovery();
        } finally {
          recovering = false;
        }
      }, delay);
      reconnectTimer.unref();
    };
    // With native retries disabled, terminal socket failures request exactly
    // one recovery. Failed recovery attempts are handled by the loop itself.
    activeClient.on('terminated', () => {
      if (!closed && !recovering && !reconnectTimer) scheduleRecovery();
    });
    return {
      client: activeClient,
      isReady: () => activeClient.isReady,
      destroy,
      // A reply deadline must also release the native pending-command queue.
      // Restart the SAME client in the background, once, with jitter. Requests
      // never create connections or retry their uncertain increment.
      restart: () => {
        if (closed || !activeClient.isOpen || recovering) return;
        activeClient.destroy();
        scheduleRecovery();
      },
      close: async () => {
        closed = true;
        clearTimeout(reconnectTimer);
        try {
          if (activeClient.isOpen) await withDeadline(() => activeClient.close(), config.rateLimitStoreTimeoutMs);
        } catch {
          throw new Error('Redis shutdown failed');
        } finally {
          destroy();
        }
      },
    };
  } catch {
    client?.destroy();
    throw new Error('Redis startup failed');
  }
}
