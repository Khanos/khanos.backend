import { jest } from '@jest/globals';
import request from 'supertest';
import { appFor, authorization, config } from '../helpers/app.ts';
import { createMemoryCounter } from '../../rateLimitStore.ts';

const runtime = { ...config, test: false, rateLimitMax: 1, urlRateLimitMax: { anonymous: 1, relay: 2, owner: 1 } };
const urlService = {
  getUrl: async () => ({ short_url: 42 }),
  getUrlList: async () => [],
  create: async () => ({ short_url: 42 }),
  deleteShortUrl: async () => ({ short_url: 42 }),
};
const options = { config: runtime, urlService };

it('isolates anonymous lookup, finite verified relay, owner operations and unrelated API budgets', async () => {
  const app = appFor(options);
  expect((await request(app).get('/api/url/0042')).status).toBe(200);
  const limited = await request(app).get('/api/url/42');
  expect(limited.status).toBe(429);
  expect(limited.headers).toMatchObject({
    'cache-control': 'no-store',
    'retry-after': '60',
    vary: expect.stringContaining('Authorization'),
  });
  expect(limited.body).toEqual({ error: 'Too many requests', code: 'RATE_LIMITED', requestId: expect.any(String) });
  expect((await request(app).get('/api/url/42').set('Authorization', authorization)).status).toBe(200);
  expect((await request(app).head('/API/URL/0042/').set('Authorization', authorization)).status).toBe(200);
  expect((await request(app).get('/api/url/42').set('Authorization', authorization)).status).toBe(429);
  expect((await request(app).get('/api/url').set('Authorization', authorization)).status).toBe(200);
  expect(
    (
      await request(app)
        .post('/api/url/create')
        .set('Authorization', authorization)
        .send({ original_url: 'https://example.com/' })
    ).status,
  ).toBe(429);
  expect((await request(app).get('/api/')).status).toBe(200);
  expect((await request(app).get('/api/')).status).toBe(429);
});

it.each([undefined, 'Bearer invalid', 'Bearer wrong-owner-credential-000000000000000000', 'Basic synthetic'])(
  'does not award a relay quota to invalid optional credentials %#',
  async (header) => {
    const app = appFor(options);
    await request(app).get('/api/url/42');
    const get = request(app).get('/api/url/42');
    if (header) get.set('Authorization', header);
    expect((await get).status).toBe(429);
    expect((await request(app).get('/api/url/42').set('Authorization', authorization)).status).toBe(200);
  },
);

it('leaves invalid optional bearer public and denies unauthorized owner operations', async () => {
  const app = appFor({
    ...options,
    config: { ...runtime, urlRateLimitMax: { ...runtime.urlRateLimitMax, anonymous: 10 } },
  });
  expect((await request(app).get('/api/url/42').set('Authorization', 'Bearer invalid')).status).toBe(200);
  for (const [method, path] of [
    ['get', '/api/url'],
    ['post', '/api/url/create'],
    ['delete', '/api/url/delete/42'],
  ]) {
    expect((await request(app)[method](path).set('Authorization', 'Bearer invalid')).status).toBe(401);
  }
});

it('ignores spoofed client headers with proxy trust disabled', async () => {
  const app = appFor(options);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '192.0.2.10')).status).toBe(200);
  expect(
    (await request(app).get('/api/url/42').set('X-Forwarded-For', '192.0.2.11').set('Forwarded', 'for=192.0.2.11'))
      .status,
  ).toBe(429);
});

it('isolates two clients under explicitly trusted loopback proxy without trusting earlier forged hops', async () => {
  const app = appFor({ ...options, config: { ...runtime, trustedProxyCidrs: ['127.0.0.1', '::1'] } });
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '198.51.100.1, 192.0.2.10')).status).toBe(200);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '198.51.100.2, 192.0.2.10')).status).toBe(429);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '192.0.2.11')).status).toBe(200);
  expect((await request(app).get('/api/url').set('Authorization', authorization)).status).toBe(200);
});

it('retains aggregate emergency protection and health reachability through store outages', async () => {
  const app = appFor({ ...options, config: { ...runtime, rateLimitSafetyMax: 1 } });
  expect((await request(app).get('/api/')).status).toBe(200);
  expect((await request(app).get('/api/url/42').set('Authorization', authorization)).status).toBe(429);
  expect((await request(app).get('/health/live')).status).toBe(200);
  const log = jest.fn();
  const counter = { consume: jest.fn().mockRejectedValue(new Error('synthetic-private-store-token')) };
  const failed = appFor({ ...options, log, rateLimitCounter: counter });
  const result = await request(failed).get('/api/url/42');
  expect(result.status).toBe(503);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.headers['retry-after']).toBeUndefined();
  expect(result.body.code).toBe('RATE_LIMIT_UNAVAILABLE');
  expect(log).toHaveBeenCalledWith({ event: 'rate_limit', operation: 'anonymous', outcome: 'unavailable' });
  expect(JSON.stringify(log.mock.calls) + result.text).not.toContain('synthetic-private-store-token');
  counter.consume.mockRejectedValueOnce(
    Object.assign(new Error('synthetic-private-store-token'), { code: 'ECONNREFUSED' }),
  );
  expect((await request(failed).get('/api/url/42')).status).toBe(503);
  expect(log).toHaveBeenCalledWith({
    event: 'rate_limit',
    operation: 'anonymous',
    outcome: 'unavailable',
    code: 'ECONNREFUSED',
  });
  expect((await request(failed).get('/health/live')).status).toBe(200);
  expect((await request(failed).get('/health/ready')).status).toBe(503);
  counter.consume.mockResolvedValue({ count: 1, resetMs: 1000 });
  expect((await request(failed).get('/api/url/42')).status).toBe(200);
});

it('reports only safe quota classification for anonymous, relay, and emergency denials', async () => {
  const log = jest.fn();
  const app = appFor({ ...options, log });
  await request(app).get('/api/url/42');
  await request(app).get('/api/url/42').set('X-Forwarded-For', 'synthetic-private-ip');
  await request(app).get('/api/url/42').set('Authorization', authorization);
  await request(app).get('/api/url/42').set('Authorization', authorization);
  await request(app).get('/api/url/42').set('Authorization', authorization);
  expect(log).toHaveBeenCalledWith({ event: 'rate_limit', operation: 'anonymous', outcome: 'limited' });
  expect(log).toHaveBeenCalledWith({ event: 'rate_limit', operation: 'relay', outcome: 'limited' });
  const emergency = appFor({ ...options, log, config: { ...runtime, rateLimitSafetyMax: 1 } });
  await request(emergency).get('/api/');
  await request(emergency).get('/api/url/42');
  expect(log).toHaveBeenCalledWith({ event: 'rate_limit', operation: 'safety', outcome: 'limited' });
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/synthetic-private-ip|test-owner-credential/);
});

it('bounds retry timing at one second even near expiry', async () => {
  let time = 1000;
  const app = appFor({ ...options, rateLimitCounter: createMemoryCounter({ now: () => time }) });
  await request(app).get('/api/url/42');
  time += 59999;
  expect((await request(app).get('/api/url/42')).headers['retry-after']).toBe('1');
  time += 1;
  expect((await request(app).get('/api/url/42')).status).toBe(200);
});

it('rejects aggregate exhaustion without minting or incrementing an operation counter', async () => {
  const counter = { consume: jest.fn().mockResolvedValue({ count: runtime.rateLimitSafetyMax + 1, resetMs: 12000 }) };
  const app = appFor({ ...options, rateLimitCounter: counter });
  const response = await request(app).get('/api/url/42').set('Authorization', authorization);
  expect(response.status).toBe(429);
  expect(response.headers['retry-after']).toBe('12');
  expect(counter.consume).toHaveBeenCalledTimes(1);
  expect(counter.consume).toHaveBeenCalledWith('safety:aggregate', runtime.urlRateLimitWindowMs);
});

it.each(['heroku', 'vercel'])('uses only the router-appended rightmost client in explicit %s mode', async (mode) => {
  const app = appFor({ ...options, config: { ...runtime, rateLimitProxyMode: mode } });
  expect(app.get('trust proxy')).toBe(1);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '198.51.100.1, 192.0.2.10')).status).toBe(200);
  expect(
    (
      await request(app)
        .get('/api/url/42')
        .set('X-Forwarded-For', '198.51.100.2, 192.0.2.10')
        .set('Forwarded', 'for=192.0.2.11')
        .set('X-Real-IP', '192.0.2.11')
    ).status,
  ).toBe(429);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '198.51.100.1, 192.0.2.11')).status).toBe(200);
});
it('groups IPv6 addresses by /56 with Heroku ingress identity', async () => {
  const app = appFor({ ...options, config: { ...runtime, rateLimitProxyMode: 'heroku' } });
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '2001:db8:1234:5600::1')).status).toBe(200);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '2001:db8:1234:56ff::2')).status).toBe(429);
  expect((await request(app).get('/api/url/42').set('X-Forwarded-For', '2001:db8:1234:5700::1')).status).toBe(200);
});
it.each([undefined, '198.51.100.1, invalid-peer'])(
  'fails closed for missing or malformed Heroku ingress identity %#',
  async (header) => {
    const counter = { consume: jest.fn() };
    const app = appFor({ ...options, rateLimitCounter: counter, config: { ...runtime, rateLimitProxyMode: 'heroku' } });
    const get = request(app).get('/api/url/42');
    if (header) get.set('X-Forwarded-For', header);
    expect((await get).body.code).toBe('RATE_LIMIT_UNAVAILABLE');
    expect(counter.consume).not.toHaveBeenCalled();
    expect((await request(app).get('/health/live')).status).toBe(200);
  },
);
it('enforces a dedicated tighter per-IP budget on /api/github/* independently of other API routes', async () => {
  const githubService = {
    getCommitsByWord: jest.fn().mockResolvedValue({ items: [], total_count: 0, incomplete_results: false }),
    getCommitsByRepoAndOwner: jest.fn().mockResolvedValue([]),
  };
  const app = appFor({
    ...options,
    githubService,
    config: { ...runtime, rateLimitMax: 5, githubRateLimitMax: 1, githubRateLimitWindowMs: 60000 },
  });
  expect((await request(app).get('/api/github/getCommits/cheese')).status).toBe(200);
  const limited = await request(app).get('/api/github/getCommits/refactor');
  expect(limited.status).toBe(429);
  expect(limited.headers['cache-control']).toBe('no-store');
  expect(limited.headers['retry-after']).toBe('60');
  expect((await request(app).get('/api/')).status).toBe(200);
});

it('separates verified blog management from public traffic and rejects before database work', async () => {
  const listAdmin = jest.fn().mockResolvedValue({ data: [] });
  const app = appFor({ ...options, config: { ...runtime, blogOwnerMax: 1 }, blogService: { listAdmin } });
  expect((await request(app).get('/api/blog/admin')).status).toBe(401);
  const read = () => request(app).get('/api/blog/admin').set('Authorization', authorization);
  expect((await read()).status).toBe(200);
  expect((await read()).status).toBe(429);
  expect(listAdmin).toHaveBeenCalledTimes(1);
  expect((await request(app).get('/api/url').set('Authorization', authorization)).status).toBe(200);
});

it('charges authenticated blog writes before parsing and mutation', async () => {
  const create = jest.fn();
  const app = appFor({ ...options, config: { ...runtime, blogOwnerMax: 1 }, blogService: { create } });
  const write = () => request(app).post('/api/blog').set('Authorization', authorization).type('json').send('{');
  expect((await write()).status).toBe(400);
  expect((await write()).status).toBe(429);
  expect(create).not.toHaveBeenCalled();
});
