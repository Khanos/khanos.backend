import { parseConfig } from '../config.ts';
import { token } from './helpers/app.ts';

const base = {
  OWNER_API_TOKEN: token,
  CONNECTION_URL: 'mongodb://127.0.0.1:27017',
  TEST_DB_NAME: 'isolated_development',
  DB_NAME: 'deployment',
  RATE_LIMIT_STORE: 'memory',
  RATE_LIMIT_SINGLE_PROCESS: 'true',
};
it('explicitly chooses environment, database and bind address', () => {
  const dev = parseConfig(base);
  expect(dev.environment).toBe('development');
  expect(dev.databaseName).toBe('isolated_development');
  expect(dev.bindHost).toBe('0.0.0.0');
  expect(dev.port).toBe(3000);
  expect(parseConfig({ ...base, ENV: 'production', BIND_HOST: '127.0.0.1' }).databaseName).toBe('deployment');
  expect(parseConfig({ ...base, ENV: 'development', NODE_ENV: 'development' }).databaseName).toBe(
    'isolated_development',
  );
  expect(Object.isFrozen(dev)).toBe(true);
  expect(dev.trustedProxyCidrs).toBe(false);
  expect(parseConfig({ ...base, RATE_LIMIT_PROXY_MODE: 'vercel' }).rateLimitProxyMode).toBe('vercel');
  expect(() => parseConfig({ ...base, RATE_LIMIT_PROXY_MODE: 'vercel', TRUSTED_PROXY_CIDRS: '127.0.0.1' })).toThrow();
  expect(dev.urlRateLimitMax).toEqual({ anonymous: 60, relay: 300, owner: 60 });
});
it.each([
  { RATE_LIMIT_STORE: '' },
  { RATE_LIMIT_STORE: 'unbounded' },
  { RATE_LIMIT_SINGLE_PROCESS: '' },
  { RATE_LIMIT_PREFIX: 'unsafe key' },
  { RATE_LIMIT_STORE_TIMEOUT_MS: '5001' },
  { RATE_LIMIT_SAFETY_MAX: '0' },
  { URL_RATE_LIMIT_WINDOW_MS: '0' },
  { URL_RATE_LIMIT_RELAY_MAX: '-1' },
  { URL_RATE_LIMIT_OWNER_MAX: 'NaN' },
  { URL_RATE_LIMIT_ANONYMOUS_MAX: '100001' },
  { TRUSTED_PROXY_CIDRS: 'true' },
  { TRUSTED_PROXY_CIDRS: '1' },
  { TRUSTED_PROXY_CIDRS: '0.0.0.0/0' },
  { TRUSTED_PROXY_CIDRS: '::/0' },
  { TRUSTED_PROXY_CIDRS: '192.0.2.0/33' },
  { TRUSTED_PROXY_CIDRS: '::/129' },
  { TRUSTED_PROXY_CIDRS: '127.0.0.1/8/extra' },
  { TRUSTED_PROXY_CIDRS: '127.0.0.1/NaN' },
  { TRUSTED_PROXY_CIDRS: Array(33).fill('127.0.0.1').join(',') },
])('rejects unsafe limiter and proxy settings %#', (patch) => {
  expect(() => parseConfig({ ...base, ...patch })).toThrow();
});
it('accepts native Redis URLs and keeps configuration errors credential-free', () => {
  const redis = {
    ...base,
    RATE_LIMIT_STORE: 'redis',
    REDIS_URL: 'rediss://:synthetic-secret@counter.example:12345',
    TRUSTED_PROXY_CIDRS: '127.0.0.1, ::1/128,192.0.2.0/24',
  };
  expect(parseConfig(redis)).toMatchObject({
    rateLimitStore: 'redis',
    redisUrl: redis.REDIS_URL,
    redisTlsRejectUnauthorized: true,
    trustedProxyCidrs: ['127.0.0.1', '::1/128', '192.0.2.0/24'],
  });
  for (const url of [
    'redis://localhost',
    'redis://localhost/0',
    'rediss://user:p%40ss@counter.example:12345/1',
    'rediss://[::1]:12345',
  ]) {
    expect(parseConfig({ ...redis, REDIS_URL: url }).redisUrl).toBe(url);
  }
  for (const url of [
    '',
    undefined,
    'https://counter.example/',
    'rediss://:synthetic-secret@',
    'redis://host:0',
    'redis://host/?q=x',
    'redis://host/#x',
    'redis://host/path',
    'redis://host/1.5',
    'redis://host/99999999999999999',
    'redis://u:%xx@host',
    'redis://host with space',
    'invalid',
  ]) {
    expect(() => parseConfig({ ...redis, REDIS_URL: url })).toThrow('Invalid REDIS_URL');
  }
  expect(parseConfig({ ...redis, REDIS_TLS_REJECT_UNAUTHORIZED: 'false' }).redisTlsRejectUnauthorized).toBe(false);
  expect(() => parseConfig({ ...redis, REDIS_TLS_REJECT_UNAUTHORIZED: 'invalid' })).toThrow(
    'Invalid REDIS_TLS_REJECT_UNAUTHORIZED',
  );
});
it('requires explicit Heroku ingress assumptions without conflicting CIDR configuration', () => {
  expect(parseConfig({ ...base, RATE_LIMIT_PROXY_MODE: 'heroku' }).rateLimitProxyMode).toBe('heroku');
  expect(() => parseConfig({ ...base, RATE_LIMIT_PROXY_MODE: 'true' })).toThrow('Invalid RATE_LIMIT_PROXY_MODE');
  expect(() => parseConfig({ ...base, RATE_LIMIT_PROXY_MODE: 'heroku', TRUSTED_PROXY_CIDRS: '127.0.0.1' })).toThrow(
    'Heroku proxy mode',
  );
});
it.each([
  { TEST: 'true', NODE_ENV: 'production' },
  { ENV: 'production', NODE_ENV: 'development' },
  { NODE_ENV: 'invalid' },
  { TEST: 'yes' },
  { OWNER_API_TOKEN: '' },
  { OWNER_API_TOKEN: 'x'.repeat(257) },
  { DB_NAME: '', NODE_ENV: 'production' },
  { TEST_DB_NAME: '' },
  { CONNECTION_URL: 'invalid' },
  { BIND_HOST: 'https://localhost' },
  { TEST_DB_NAME: '../invalid' },
  { PORT: '3.5' },
  { PORT: '70000' },
  { RATE_LIMIT_WINDOW_MS: '0' },
  { RATE_LIMIT_MAX: 'NaN' },
  { GITHUB_MAX_CONCURRENT: '0' },
  { GITHUB_REPO_MAX_PER_HOUR: '61' },
  { GITHUB_SEARCH_MAX_PER_MINUTE: '11' },
  { GITHUB_TIMEOUT_MS: '30001' },
  { SHUTDOWN_TIMEOUT_MS: '-1' },
  { GITHUB_API_URL: 'http://example.com/' },
  { GITHUB_API_URL: 'https://example.com/no-trailing-slash' },
  { GITHUB_API_URL: 'https://example.com/?query=x' },
  { GITHUB_API_URL: 'https://example.com/#fragment' },
  { GITHUB_API_URL: 'https://synthetic:placeholder@example.com/' },
])('rejects unsafe configuration %#', (patch) => {
  expect(() => parseConfig({ ...base, ...patch })).toThrow();
});
it('makes test mode explicit without connecting to any DB', () => {
  expect(parseConfig({ OWNER_API_TOKEN: token, TEST: 'true' }).test).toBe(true);
  expect(parseConfig({ OWNER_API_TOKEN: token, NODE_ENV: 'test' }).port).toBe(0);
});
it('optionally enables admission with an independent, valid secret without disclosing it', () => {
  const secret = 'test-admission-credential-0000000000000000000';
  expect(parseConfig({ ...base, RATE_LIMIT_SECRET: secret }).admissionToken).toBe(secret);
  expect(parseConfig(base).admissionToken).toBeUndefined();
  for (const value of ['', 'short', 'x'.repeat(257), token, null, ['x'.repeat(32)], 'x'.repeat(32) + '\n']) {
    expect(() => parseConfig({ ...base, RATE_LIMIT_SECRET: value })).toThrow('Invalid RATE_LIMIT_SECRET');
  }
});
it('optionally configures GITHUB_TOKEN, GITHUB_CACHE_TTL_MS, rate limits and allowed origins', () => {
  expect(parseConfig(base).githubSearchMaxPerMinute).toBe(8);
  expect(parseConfig(base).githubToken).toBeUndefined();
  expect(parseConfig(base).githubCacheTtlMs).toBe(120000);
  expect(parseConfig(base).githubRateLimitWindowMs).toBe(60000);
  expect(parseConfig(base).githubRateLimitMax).toBe(10);
  expect(parseConfig(base).githubAllowedOrigins).toContain('http://localhost:4321');
  expect(parseConfig({ ...base, NODE_ENV: 'production' }).githubAllowedOrigins).toEqual([
    'https://www.epilef.app',
    'https://epilef.app',
  ]);
  expect(
    parseConfig({
      ...base,
      GITHUB_TOKEN: 'ghp_synthetic_token_123456',
      GITHUB_CACHE_TTL_MS: '0',
      GITHUB_RATE_LIMIT_MAX: '5',
      GITHUB_RATE_LIMIT_WINDOW_MS: '30000',
      GITHUB_ALLOWED_ORIGINS: 'https://www.epilef.app, https://preview.epilef.app',
    }),
  ).toMatchObject({
    githubToken: 'ghp_synthetic_token_123456',
    githubSearchMaxPerMinute: 24,
    githubMaxConcurrent: 4,
    githubRepoMaxPerHour: 45,
    githubCacheTtlMs: 0,
    githubRateLimitMax: 5,
    githubRateLimitWindowMs: 30000,
    githubAllowedOrigins: ['https://www.epilef.app', 'https://preview.epilef.app'],
  });
  expect(() => parseConfig({ ...base, GITHUB_TOKEN: 'short' })).toThrow('Invalid GITHUB_TOKEN');
  expect(() => parseConfig({ ...base, GITHUB_TOKEN: 'has space token 1234' })).toThrow('Invalid GITHUB_TOKEN');
  expect(() => parseConfig({ ...base, GITHUB_CACHE_TTL_MS: '3600001' })).toThrow('Invalid GITHUB_CACHE_TTL_MS');
  for (const origins of [
    'not-a-url',
    'ftp://example.com',
    'https://www.epilef.app/',
    'https://user:pass@www.epilef.app',
  ]) {
    expect(() => parseConfig({ ...base, GITHUB_ALLOWED_ORIGINS: origins })).toThrow('Invalid GITHUB_ALLOWED_ORIGINS');
  }
});

it('isolates Vercel preview counters and bounds resource settings', () => {
  const preview = parseConfig({ ...base, VERCEL_ENV: 'preview' });
  expect(preview.rateLimitPrefix).toBe(parseConfig(base).rateLimitPrefix + ':preview');
  expect(preview.uploadMax).toBe(30);
  expect(preview.mongoPoolSize).toBe(10);
  expect(() => parseConfig({ ...base, UPLOAD_MAX_PER_HOUR: '-1' })).toThrow();
  expect(() => parseConfig({ ...base, MONGO_POOL_SIZE: '0' })).toThrow();
  expect(() => parseConfig({ ...base, GITHUB_TOKEN: token })).toThrow();
});
