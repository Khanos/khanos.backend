import { jest } from '@jest/globals';
import request from 'supertest';
import { appFor, config } from '../helpers/app.ts';

let service;
let app;
beforeEach(() => {
  service = {
    getCommitsByWord: jest.fn().mockResolvedValue({ items: [], total_count: 0, incomplete_results: false }),
    getCommitsByRepoAndOwner: jest.fn().mockResolvedValue([]),
  };
  app = appFor({ githubService: service });
});
it('uses the actual search route and preserves the search object', async () => {
  const result = await request(app).get('/api/github/getCommits/hello%20world?page=2&per_page=10');
  expect(result.status).toBe(200);
  expect(result.headers['cache-control']).toBe('public, max-age=60, s-maxage=120, stale-while-revalidate=300');
  expect(result.body).toEqual({ items: [], total_count: 0, incomplete_results: false });
  expect(service.getCommitsByWord).toHaveBeenCalledWith(
    'hello world',
    { page: 2, perPage: 10 },
    expect.any(AbortSignal),
  );
});
it('uses the actual repository route with bounded defaults', async () => {
  const result = await request(app).get('/api/github/getCommitsByRepoAndOwner/khanos/backend');
  expect(result.body).toEqual([]);
  expect(service.getCommitsByRepoAndOwner).toHaveBeenCalledWith(
    'backend',
    'khanos',
    { page: 1, perPage: 30 },
    expect.any(AbortSignal),
  );
});
it.each(['page=0', 'page=1001', 'per_page=101', 'per_page=1&per_page=2'])('rejects pagination %s', async (query) => {
  expect((await request(app).get(`/api/github/getCommits/test?${query}`)).status).toBe(400);
  expect(service.getCommitsByWord).not.toHaveBeenCalled();
});
it('masks unexpected provider exceptions', async () => {
  service.getCommitsByWord.mockRejectedValue(new Error('synthetic-private-error'));
  const response = await request(app).get('/api/github/getCommits/test');
  expect(response.status).toBe(500);
  expect(response.body.error).toBe('Internal server error');
  expect(response.text).not.toContain('synthetic-private-error');
});
it('restricts CORS on GitHub routes to configured allowed origins', async () => {
  const allowed = await request(app).get('/api/github/getCommits/cheese').set('Origin', 'https://www.epilef.app');
  expect(allowed.status).toBe(200);
  expect(allowed.headers['access-control-allow-origin']).toBe('https://www.epilef.app');
  const blocked = await request(app).get('/api/github/getCommits/cheese').set('Origin', 'https://evil.example');
  expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
});

it('exposes early admission failures and retry timing only to permitted browser origins', async () => {
  const limitedApp = appFor({ config: { ...config, test: false, githubRateLimitMax: 1 }, githubService: service });
  const path = '/api/github/getCommits/test';
  await request(limitedApp).get(path).expect(200);
  const allowed = await request(limitedApp).get(path).set('Origin', 'https://www.epilef.app').expect(429);
  expect(allowed.headers['access-control-allow-origin']).toBe('https://www.epilef.app');
  expect(allowed.headers['access-control-expose-headers']).toBe('Retry-After');
  expect(allowed.headers['retry-after']).toBe('60');
  const denied = await request(limitedApp).get(path).set('Origin', 'https://evil.example').expect(429);
  expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  expect(service.getCommitsByWord).toHaveBeenCalledTimes(1);
});
