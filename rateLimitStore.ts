import { createHash } from 'node:crypto';
import type { AppConfig } from './config.ts';

interface RateLimitResult {
  count: number;
  resetMs: number;
}

export interface RateLimitCounter {
  consume(key: string, windowMs: number): Promise<RateLimitResult>;
}

export interface RedisCommandClient {
  readonly isReady: boolean;
  withCommandOptions(options: { abortSignal: AbortSignal; timeout: number }): {
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  };
}

// One atomic Redis operation: fixed window starts with its first request and expires.
export const COUNTER_SCRIPT =
  'local n=redis.call("INCR",KEYS[1]); if n==1 then redis.call("PEXPIRE",KEYS[1],ARGV[1]) end; return {n,redis.call("PTTL",KEYS[1])}';

const SAFE_STORE_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'NOSCRIPT',
  'READONLY',
  'ERR_INVALID_STATE',
  'RATE_LIMIT_STORE_TIMEOUT',
]);

export function safeStoreCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && SAFE_STORE_CODES.has(code) ? code : undefined;
}

interface CodedError extends Error {
  code?: string;
}

const unavailable = (code?: string): CodedError => {
  const error: CodedError = new Error('Rate limit store unavailable');
  if (code) error.code = code;
  return error;
};

/** Explicit single-process store only; entries and expiry scanning are bounded. */
export function createMemoryCounter({
  now = Date.now,
  maxEntries = 50000,
}: { now?: () => number; maxEntries?: number } = {}): RateLimitCounter {
  const counters = new Map<string, { count: number; reset: number }>();
  let lastCleanup = 0;
  return {
    async consume(key: string, windowMs: number): Promise<RateLimitResult> {
      const time = now();
      if (time - lastCleanup >= 1000) {
        for (const [name, entry] of counters) if (entry.reset <= time) counters.delete(name);
        lastCleanup = time;
      }
      let entry = counters.get(key);
      if (!entry || entry.reset <= time) {
        if (!entry && counters.size >= maxEntries) throw unavailable();
        entry = { count: 0, reset: time + windowMs };
        counters.set(key, entry);
      }
      entry.count += 1;
      return { count: entry.count, resetMs: entry.reset - time };
    },
  };
}

/** Native Redis adapter; connection ownership belongs to application startup. */
export function createRedisCounter({
  client,
  prefix,
  timeoutMs,
  onTimeout,
}: {
  client?: RedisCommandClient;
  prefix: string;
  timeoutMs: number;
  onTimeout?: () => void;
}): RateLimitCounter {
  if (!client) throw unavailable();
  return {
    async consume(key: string, windowMs: number): Promise<RateLimitResult> {
      const controller = new AbortController();
      try {
        if (!client.isReady) throw unavailable();
        const hashed = createHash('sha256').update(key).digest('hex');
        const result = await withDeadline(
          () =>
            client
              .withCommandOptions({
                abortSignal: controller.signal,
                timeout: timeoutMs,
              })
              .eval(COUNTER_SCRIPT, { keys: [`${prefix}:${hashed}`], arguments: [String(windowMs)] }),
          timeoutMs,
          onTimeout,
        );
        // PTTL may legitimately be zero immediately before expiry.
        if (
          !Array.isArray(result) ||
          result.length !== 2 ||
          typeof result[0] !== 'number' ||
          !Number.isSafeInteger(result[0]) ||
          result[0] < 1 ||
          typeof result[1] !== 'number' ||
          !Number.isSafeInteger(result[1]) ||
          result[1] < 0 ||
          result[1] > windowMs
        ) {
          throw unavailable();
        }
        return { count: result[0], resetMs: result[1] };
      } catch (error) {
        throw unavailable(safeStoreCode(error));
      } finally {
        controller.abort();
      }
    },
  };
}

// An application deadline also bounds replies already sent to Redis; abort alone only
// cancels queued node-redis commands. Never retry an uncertain increment.
export async function withDeadline<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(unavailable('RATE_LIMIT_STORE_TIMEOUT'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createCounter(
  config: Pick<AppConfig, 'rateLimitStore' | 'rateLimitPrefix' | 'rateLimitStoreTimeoutMs'>,
  client?: RedisCommandClient,
  onTimeout?: () => void,
): RateLimitCounter {
  if (config.rateLimitStore === 'redis') {
    return createRedisCounter({
      client,
      onTimeout,
      prefix: config.rateLimitPrefix,
      timeoutMs: config.rateLimitStoreTimeoutMs,
    });
  }
  if (config.rateLimitStore !== 'memory') throw unavailable();
  return createMemoryCounter();
}
