import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

type Environment = 'development' | 'production' | 'test';
type RateLimitStoreMode = 'memory' | 'redis';
type RateLimitProxyMode = 'cidr' | 'heroku' | 'vercel';

export interface AppConfig {
  readonly environment: Environment;
  readonly test: boolean;
  readonly databaseName: string | undefined;
  readonly connectionUrl: string | undefined;
  readonly ownerToken: string;
  readonly blogOwnerMax: number;
  readonly uploadMax: number;
  readonly mongoPoolSize: number;
  readonly admissionToken: string | undefined;
  readonly bindHost: string;
  readonly port: number;
  readonly rateLimitWindowMs: number;
  readonly rateLimitMax: number;
  readonly rateLimitStore: RateLimitStoreMode;
  readonly redisUrl: string | undefined;
  readonly redisTlsRejectUnauthorized: boolean;
  readonly rateLimitPrefix: string;
  readonly rateLimitStoreTimeoutMs: number;
  readonly rateLimitSafetyMax: number;
  readonly urlRateLimitWindowMs: number;
  readonly urlRateLimitMax: Readonly<{
    anonymous: number;
    relay: number;
    owner: number;
  }>;
  readonly trustedProxyCidrs: readonly string[] | false;
  readonly rateLimitProxyMode: RateLimitProxyMode;
  readonly githubBase: string;
  readonly githubTimeoutMs: number;
  readonly githubToken: string | undefined;
  readonly githubSearchMaxPerMinute: number;
  readonly githubRepoMaxPerHour: number;
  readonly githubMaxConcurrent: number;
  readonly githubCacheTtlMs: number;
  readonly githubRateLimitWindowMs: number;
  readonly githubRateLimitMax: number;
  readonly githubAllowedOrigins: readonly string[];
  readonly shutdownTimeoutMs: number;
}

const envEnum = z.enum(['development', 'production', 'test']);
const boolStringEnum = z.enum(['true', 'false']);
const storeEnum = z.enum(['memory', 'redis']);
const proxyModeEnum = z.enum(['cidr', 'heroku', 'vercel']);
const tokenSchema = z.string().regex(/^[\x21-\x7e]{32,256}$/);

function integer(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = env[name] || String(fallback);
  const schema = z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .refine((n) => n >= min && n <= max);
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid ${name}`);
  return parsed.data;
}

function trustedProxies(value = ''): readonly string[] | false {
  if (!value) return false;
  const addresses = value.split(',').map((address) => address.trim());
  if (
    addresses.length > 32 ||
    addresses.some((address) => {
      const [ip, mask, extra] = address.split('/');
      const family = net.isIP(ip);
      return (
        !family ||
        extra !== undefined ||
        (mask !== undefined && (!/^\d+$/.test(mask) || Number(mask) < 1 || Number(mask) > (family === 4 ? 32 : 128)))
      );
    })
  ) {
    throw new Error('Invalid TRUSTED_PROXY_CIDRS');
  }
  return Object.freeze(addresses);
}

// Pure parsing: tests never read a local .env or inherit database credentials.
const DEFAULT_PROD_GITHUB_ORIGINS = ['https://www.epilef.app', 'https://epilef.app'] as const;
const DEFAULT_DEV_GITHUB_ORIGINS = [
  ...DEFAULT_PROD_GITHUB_ORIGINS,
  'http://localhost:4321',
  'http://127.0.0.1:4321',
] as const;

function allowedOrigins(value: string | undefined, environment: Environment): readonly string[] {
  if (!value?.trim()) {
    return Object.freeze(
      environment === 'production' ? [...DEFAULT_PROD_GITHUB_ORIGINS] : [...DEFAULT_DEV_GITHUB_ORIGINS],
    );
  }
  const origins = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of origins) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error('Invalid GITHUB_ALLOWED_ORIGINS');
    }
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.origin !== entry ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error('Invalid GITHUB_ALLOWED_ORIGINS');
    }
  }
  return Object.freeze(origins);
}

export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const rawEnvironment = env.NODE_ENV || env.ENV || 'development';
  const envParsed = envEnum.safeParse(rawEnvironment);
  if (!envParsed.success || (env.ENV && env.NODE_ENV && env.ENV !== env.NODE_ENV)) {
    throw new Error('ENV and NODE_ENV must agree');
  }
  const environment = envParsed.data;
  if (env.TEST && !boolStringEnum.safeParse(env.TEST).success) throw new Error('Invalid TEST');
  const test = env.TEST === 'true' || environment === 'test';
  if (test && environment === 'production') throw new Error('Production test mode is forbidden');

  const storeParsed = storeEnum.safeParse(env.RATE_LIMIT_STORE || (test ? 'memory' : undefined));
  if (!storeParsed.success) throw new Error('RATE_LIMIT_STORE must be explicitly configured');
  const rateLimitStore = storeParsed.data;
  if (rateLimitStore === 'memory' && !test && env.RATE_LIMIT_SINGLE_PROCESS !== 'true') {
    throw new Error('Memory rate limits require RATE_LIMIT_SINGLE_PROCESS=true');
  }

  let redisUrl: string | undefined;
  if (rateLimitStore === 'redis') {
    // URL parse errors can contain their input; always replace them with a safe error.
    try {
      if (typeof env.REDIS_URL !== 'string' || /\s/.test(env.REDIS_URL)) throw new Error();
      const url = new URL(env.REDIS_URL);
      if (
        !['redis:', 'rediss:'].includes(url.protocol) ||
        !url.hostname ||
        url.search ||
        url.hash ||
        (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) ||
        !/^\/(?:\d+)?$/.test(url.pathname || '/') ||
        (url.pathname.length > 1 && !Number.isSafeInteger(Number(url.pathname.slice(1))))
      ) {
        throw new Error();
      }
      // Validate percent escapes before the native client decodes credentials.
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      redisUrl = env.REDIS_URL;
    } catch {
      throw new Error('Invalid REDIS_URL');
    }
  }

  if (
    env.REDIS_TLS_REJECT_UNAUTHORIZED !== undefined &&
    !boolStringEnum.safeParse(env.REDIS_TLS_REJECT_UNAUTHORIZED).success
  ) {
    throw new Error('Invalid REDIS_TLS_REJECT_UNAUTHORIZED');
  }
  const proxyModeParsed = proxyModeEnum.safeParse(env.RATE_LIMIT_PROXY_MODE || 'cidr');
  if (!proxyModeParsed.success) throw new Error('Invalid RATE_LIMIT_PROXY_MODE');
  const rateLimitProxyMode = proxyModeParsed.data;
  if (rateLimitProxyMode !== 'cidr' && env.TRUSTED_PROXY_CIDRS) {
    const label = `${rateLimitProxyMode[0].toUpperCase()}${rateLimitProxyMode.slice(1)}`;
    throw new Error(`${label} proxy mode cannot use TRUSTED_PROXY_CIDRS`);
  }

  const rateLimitPrefix = env.RATE_LIMIT_PREFIX || 'khanos:backend:limits:v1';
  if (!/^[a-z\d:_-]{1,64}$/i.test(rateLimitPrefix)) throw new Error('Invalid RATE_LIMIT_PREFIX');

  const databaseName = environment === 'production' ? env.DB_NAME : env.TEST_DB_NAME;
  const ownerTokenParsed = tokenSchema.safeParse(env.OWNER_API_TOKEN);
  if (!ownerTokenParsed.success) {
    throw new Error('OWNER_API_TOKEN must contain 32-256 non-whitespace ASCII characters');
  }
  if (
    env.RATE_LIMIT_SECRET !== undefined &&
    (!tokenSchema.safeParse(env.RATE_LIMIT_SECRET).success || env.RATE_LIMIT_SECRET === env.OWNER_API_TOKEN)
  ) {
    throw new Error('Invalid RATE_LIMIT_SECRET');
  }

  if (!test && (!databaseName || !/^mongodb(?:\+srv)?:\/\//.test(env.CONNECTION_URL || ''))) {
    throw new Error('Database configuration is required');
  }
  if (!test && (typeof databaseName !== 'string' || !/^[a-z\d_-]{1,63}$/i.test(databaseName))) {
    throw new Error('Invalid database name');
  }

  const bindHost = env.BIND_HOST || '0.0.0.0';
  if (
    !net.isIP(bindHost) &&
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*$/i.test(bindHost)
  ) {
    throw new Error('Invalid BIND_HOST');
  }

  const githubBase = new URL(env.GITHUB_API_URL || 'https://api.github.com/');
  if (
    githubBase.protocol !== 'https:' ||
    githubBase.username ||
    githubBase.password ||
    githubBase.search ||
    githubBase.hash ||
    !githubBase.pathname.endsWith('/')
  ) {
    throw new Error('Invalid GitHub base URL');
  }

  const githubToken = env.GITHUB_TOKEN?.trim() || undefined;
  if (githubToken && (githubToken === env.OWNER_API_TOKEN || githubToken === env.RATE_LIMIT_SECRET)) {
    throw new Error('Invalid GITHUB_TOKEN');
  }
  if (githubToken !== undefined && !/^[\x21-\x7e]{10,512}$/.test(githubToken)) {
    throw new Error('Invalid GITHUB_TOKEN');
  }

  return Object.freeze({
    environment,
    test,
    databaseName,
    connectionUrl: env.CONNECTION_URL,
    ownerToken: ownerTokenParsed.data,
    admissionToken: env.RATE_LIMIT_SECRET,
    blogOwnerMax: integer(env, 'BLOG_OWNER_MAX', 60, 1, 10000),
    uploadMax: integer(env, 'UPLOAD_MAX_PER_HOUR', 30, 0, 1000),
    mongoPoolSize: integer(env, 'MONGO_POOL_SIZE', 10, 1, 100),
    // Preserve the former wildcard bind unless an explicit bind address is supplied.
    bindHost,
    port: integer(env, 'PORT', test ? 0 : 3000, test ? 0 : 1, 65535),
    rateLimitWindowMs: integer(env, 'RATE_LIMIT_WINDOW_MS', 300000, 1, 3600000),
    rateLimitMax: integer(env, 'RATE_LIMIT_MAX', 50, 1, 100000),
    rateLimitStore,
    redisUrl,
    redisTlsRejectUnauthorized: env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false',
    rateLimitPrefix: env.VERCEL_ENV === 'preview' ? rateLimitPrefix + ':preview' : rateLimitPrefix,
    rateLimitStoreTimeoutMs: integer(env, 'RATE_LIMIT_STORE_TIMEOUT_MS', 1000, 1, 5000),
    rateLimitSafetyMax: integer(env, 'RATE_LIMIT_SAFETY_MAX', 5000, 1, 100000),
    urlRateLimitWindowMs: integer(env, 'URL_RATE_LIMIT_WINDOW_MS', 60000, 1, 3600000),
    urlRateLimitMax: Object.freeze({
      anonymous: integer(env, 'URL_RATE_LIMIT_ANONYMOUS_MAX', 60, 1, 100000),
      relay: integer(env, 'URL_RATE_LIMIT_RELAY_MAX', 300, 1, 100000),
      owner: integer(env, 'URL_RATE_LIMIT_OWNER_MAX', 60, 1, 100000),
    }),
    trustedProxyCidrs: trustedProxies(env.TRUSTED_PROXY_CIDRS),
    rateLimitProxyMode,
    githubBase: githubBase.href,
    githubTimeoutMs: integer(env, 'GITHUB_TIMEOUT_MS', 5000, 1, 30000),
    githubToken,
    githubSearchMaxPerMinute: integer(
      env,
      'GITHUB_SEARCH_MAX_PER_MINUTE',
      githubToken ? 24 : 8,
      0,
      githubToken ? 30 : 10,
    ),
    githubRepoMaxPerHour: integer(env, 'GITHUB_REPO_MAX_PER_HOUR', 45, 0, 60),
    githubMaxConcurrent: integer(env, 'GITHUB_MAX_CONCURRENT', 4, 1, 32),
    githubCacheTtlMs: integer(env, 'GITHUB_CACHE_TTL_MS', 120000, 0, 3600000),
    githubRateLimitWindowMs: integer(env, 'GITHUB_RATE_LIMIT_WINDOW_MS', 60000, 1, 3600000),
    githubRateLimitMax: integer(env, 'GITHUB_RATE_LIMIT_MAX', 10, 1, 1000),
    githubAllowedOrigins: allowedOrigins(env.GITHUB_ALLOWED_ORIGINS, environment),
    shutdownTimeoutMs: integer(env, 'SHUTDOWN_TIMEOUT_MS', 10000, 1, 30000),
  });
}

export function loadConfig(): AppConfig {
  dotenv.config({ path: path.join(ROOT, '.env') });
  const config = parseConfig(process.env);
  process.env.NODE_ENV = config.environment;
  return config;
}
