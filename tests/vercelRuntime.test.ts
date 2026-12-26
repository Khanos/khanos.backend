import { jest } from '@jest/globals';
import request from 'supertest';
import { createVercelApp } from '../vercelRuntime.ts';
import { createApp } from '../createApp.ts';
import { config } from './helpers/app.ts';

const runtime = { ...config, test: false, rateLimitProxyMode: 'vercel' };

it('keeps /health/live immediate, lazily initializes MongoDB once across concurrent requests, and recovers after startup failure', async () => {
  let ready = false;
  const database = {
    connect: jest.fn(async () => {
      ready = true;
    }),
    disconnect: jest.fn().mockResolvedValue(),
    isReady: jest.fn(() => ready),
  };
  const log = jest.fn();
  const { app, shutdown } = createVercelApp({
    config: runtime,
    database,
    log,
    appFactory: (options) =>
      createApp({
        ...options,
        urlService: { getUrl: async () => ({ short_url: 42 }) },
      }),
  });

  // Liveness responds immediately without triggering database connect.
  expect((await request(app).get('/health/live')).body).toEqual({ status: 'ok' });
  expect(database.connect).not.toHaveBeenCalled();

  // Concurrent cold-start requests share one connect call.
  const [first, second] = await Promise.all([
    request(app).get('/api/url/42').set('X-Forwarded-For', '192.0.2.10'),
    request(app).get('/health/ready'),
  ]);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(second.body).toEqual({ status: 'ready' });
  expect(database.connect).toHaveBeenCalledTimes(1);

  await shutdown();
  expect(database.disconnect).toHaveBeenCalledTimes(1);
});

it('returns 503 safely on DB/index failure and retries on the next request without wedging', async () => {
  let ready = false;
  const database = {
    connect: jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('private-db-error'), { code: 'BLOG_INDEXES_MISSING' }))
      .mockImplementationOnce(async () => {
        ready = true;
      }),
    disconnect: jest.fn().mockResolvedValue(),
    isReady: jest.fn(() => ready),
  };
  const log = jest.fn();
  const { app } = createVercelApp({ config: runtime, database, log });

  const failedApi = await request(app).get('/api/').set('X-Forwarded-For', '192.0.2.10');
  expect(failedApi.status).toBe(503);
  expect(failedApi.body).toEqual({ error: 'Service temporarily unavailable', code: 'SERVICE_UNAVAILABLE' });
  expect(log).toHaveBeenCalledWith({ event: 'startup', outcome: 'failed', code: 'BLOG_INDEXES_MISSING' });
  expect(JSON.stringify(log.mock.calls)).not.toContain('private-db-error');

  // Next request retries cleanly and succeeds.
  const recovered = await request(app).get('/api/').set('X-Forwarded-For', '192.0.2.10');
  expect(recovered.status).toBe(200);
  expect(database.connect).toHaveBeenCalledTimes(2);
});

it('lazily connects Redis when RATE_LIMIT_STORE=redis and closes it on shutdown', async () => {
  let ready = false;
  const database = {
    connect: jest.fn(async () => {
      ready = true;
    }),
    disconnect: jest.fn().mockResolvedValue(),
    isReady: jest.fn(() => ready),
  };
  const client = {
    isReady: true,
    withCommandOptions: () => ({ eval: async () => [1, 1000] }),
  };
  const redis = {
    client,
    isReady: jest.fn(() => client.isReady),
    restart: jest.fn(),
    destroy: jest.fn(),
    close: jest.fn().mockResolvedValue(),
  };
  const redisFactory = jest.fn().mockResolvedValue(redis);
  const { app, shutdown } = createVercelApp({
    config: { ...runtime, rateLimitStore: 'redis' },
    database,
    log: jest.fn(),
    redisFactory,
  });

  const res = await request(app).get('/api/').set('X-Forwarded-For', '192.0.2.10');
  expect(res.status).toBe(200);
  expect(redisFactory).toHaveBeenCalledTimes(1);

  await shutdown();
  expect(redis.close).toHaveBeenCalledTimes(1);
});
