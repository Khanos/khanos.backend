import { jest } from '@jest/globals';
import http from 'node:http';
import request from 'supertest';
import { createGithubService } from '../../src/api/services/GithubService.ts';
import { appFor } from '../helpers/app.ts';

const paging = { page: 1, perPage: 30 };
const search = { items: [], total_count: 0, incomplete_results: false };
const ok = (value) => ({ ok: true, json: async () => value });
let fetchImpl;
let log;
let service;
beforeEach(() => {
  fetchImpl = jest.fn().mockResolvedValue(ok(search));
  log = jest.fn();
  service = createGithubService({ baseUrl: 'https://api.github.com/', timeoutMs: 1000, fetchImpl, log });
});
it('encodes public phrase search and does not permit query parameter injection', async () => {
  expect(await service.getCommitsByWord('fix & page=3 #1', paging)).toEqual(search);
  const [url, options] = fetchImpl.mock.calls[0];
  expect(new URL(url).searchParams.get('q')).toBe('"fix & page=3 #1"');
  expect(new URL(url).searchParams.get('page')).toBe('1');
  expect(options.redirect).toBe('error');
  expect(options.signal).toBeInstanceOf(AbortSignal);
  expect(options.headers.Accept).toBe('application/vnd.github+json');
  expect(options.headers['User-Agent']).toBe('khanos-backend');
  expect(options.headers.Authorization).toBeUndefined();
});
it('sends bearer auth when a GitHub token is configured and caches responses within TTL', async () => {
  const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const cachedService = createGithubService({
      baseUrl: 'https://api.github.com/',
      timeoutMs: 1000,
      token: 'ghp_synthetic_test_token_123456',
      cacheTtlMs: 5000,
      maxCacheEntries: 1,
      fetchImpl,
      log,
    });
    expect(await cachedService.getCommitsByWord('refactor', paging)).toEqual(search);
    expect(await cachedService.getCommitsByWord('refactor', paging)).toEqual(search);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer ghp_synthetic_test_token_123456');

    // Expire cache entry and verify re-fetch.
    nowSpy.mockReturnValue(7000);
    expect(await cachedService.getCommitsByWord('refactor', paging)).toEqual(search);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // Exceed maxCacheEntries to verify oldest-entry eviction.
    expect(await cachedService.getCommitsByWord('cheese', paging)).toEqual(search);
    expect(await cachedService.getCommitsByWord('refactor', paging)).toEqual(search);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  } finally {
    nowSpy.mockRestore();
  }
});
it('validates owner and repository and explicitly paginates', async () => {
  fetchImpl.mockResolvedValue(ok([]));
  expect(await service.getCommitsByRepoAndOwner('khanos.backend', 'Khanos', { page: 2, perPage: 100 })).toEqual([]);
  expect(fetchImpl.mock.calls[0][0]).toBe(
    'https://api.github.com/repos/Khanos/khanos.backend/commits?page=2&per_page=100',
  );
});
it.each([undefined, {}, '', '  ', 'a'.repeat(201), 'line\nbreak', '"quoted"', 'back\\slash'])(
  'rejects invalid search text %#',
  async (word) => {
    await expect(service.getCommitsByWord(word, paging)).rejects.toMatchObject({ status: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  },
);
it.each([
  [{}, 'owner'],
  ['repo', {}],
  ['repo', '-owner'],
  ['repo', 'owner/other'],
  ['.', 'owner'],
  ['..', 'owner'],
  ['../repo', 'owner'],
  ['x'.repeat(101), 'owner'],
])('rejects invalid repo/owner %#', async (repo, owner) => {
  await expect(service.getCommitsByRepoAndOwner(repo, owner, paging)).rejects.toMatchObject({ status: 400 });
});
it.each([
  [404, 404, 'GITHUB_NOT_FOUND'],
  [403, 503, 'GITHUB_LIMITED'],
  [429, 503, 'GITHUB_LIMITED'],
  [400, 502, 'GITHUB_UPSTREAM_ERROR'],
  [401, 502, 'GITHUB_UPSTREAM_ERROR'],
  [500, 502, 'GITHUB_UPSTREAM_ERROR'],
  [503, 502, 'GITHUB_UPSTREAM_ERROR'],
])('classifies upstream %i without exposing error bodies', async (upstream, status, code) => {
  const cancel = jest.fn();
  const json = jest.fn();
  fetchImpl.mockResolvedValue({ ok: false, status: upstream, body: { cancel }, json });
  await expect(service.getCommitsByWord('test', paging)).rejects.toMatchObject({ status, code });
  expect(json).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalled();
  expect(fetchImpl).toHaveBeenCalledTimes(upstream === 503 ? 2 : 1);
});
it('supports upstream errors with no body', async () => {
  fetchImpl.mockResolvedValue({ ok: false, status: 404, body: null });
  await expect(service.getCommitsByWord('test', paging)).rejects.toMatchObject({ status: 404 });
});
it('retries only transient reads within the same deadline', async () => {
  fetchImpl.mockResolvedValueOnce({ ok: false, status: 502 }).mockResolvedValueOnce(ok(search));
  expect(await service.getCommitsByWord('test', paging)).toEqual(search);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  fetchImpl.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(ok(search));
  expect(await service.getCommitsByWord('test', paging)).toEqual(search);
});
it('bounds network retries', async () => {
  fetchImpl.mockRejectedValue(new Error('synthetic-private-detail'));
  await expect(service.getCommitsByWord('test', paging)).rejects.toMatchObject({
    status: 502,
    code: 'GITHUB_UNAVAILABLE',
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-private-detail');
});
it.each([
  null,
  {},
  { items: {}, total_count: 0, incomplete_results: false },
  { items: [], total_count: '0', incomplete_results: false },
  { items: [], total_count: 0 },
])('rejects malformed search response %#', async (value) => {
  fetchImpl.mockResolvedValue(ok(value));
  await expect(service.getCommitsByWord('test', paging)).rejects.toMatchObject({ code: 'GITHUB_INVALID_RESPONSE' });
});
it('rejects non-array commit lists and invalid JSON', async () => {
  fetchImpl.mockResolvedValue(ok({}));
  await expect(service.getCommitsByRepoAndOwner('repo', 'owner', paging)).rejects.toMatchObject({ status: 502 });
  fetchImpl.mockResolvedValue({
    ok: true,
    json: async () => {
      throw new SyntaxError('private body');
    },
  });
  await expect(service.getCommitsByWord('test', paging)).rejects.toMatchObject({ code: 'GITHUB_INVALID_RESPONSE' });
});
it('aborts the whole application deadline, without retrying timeout', async () => {
  const hangingFetch = jest.fn(
    (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      }),
  );
  const boundedService = createGithubService({
    baseUrl: 'https://api.github.com/',
    timeoutMs: 10,
    fetchImpl: hangingFetch,
  });
  await expect(boundedService.getCommitsByWord('test', paging)).rejects.toMatchObject({ status: 504 });
  expect(hangingFetch).toHaveBeenCalledTimes(1);
});
it('honors both prior and subsequent caller cancellation', async () => {
  const cancellableFetch = jest.fn(
    (url, { signal }) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error('aborted'));
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      }),
  );
  const cancellableService = createGithubService({
    baseUrl: 'https://api.github.com/',
    timeoutMs: 1000,
    fetchImpl: cancellableFetch,
  });
  const before = new AbortController();
  before.abort();
  await expect(cancellableService.getCommitsByWord('test', paging, before.signal)).rejects.toMatchObject({
    status: 504,
  });
  const during = new AbortController();
  const operation = cancellableService.getCommitsByWord('test', paging, during.signal);
  during.abort();
  await expect(operation).rejects.toMatchObject({ status: 504 });
});
it('cancels during JSON body consumption', async () => {
  const controller = new AbortController();
  fetchImpl.mockImplementation(async () => ({
    ok: true,
    json: async () => {
      controller.abort();
      throw new Error('cancelled');
    },
  }));
  await expect(service.getCommitsByWord('test', paging, controller.signal)).rejects.toMatchObject({ status: 504 });
});
it('uses the native fetch transport and real router against an isolated HTTP upstream', async () => {
  const paths = [];
  const upstream = http.createServer((req, res) => {
    paths.push(req.url);
    if (req.url.includes('missing')) {
      res.writeHead(404);
      res.end('synthetic-private-body');
    } else if (req.url.includes('body-delay')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{');
    } else if (req.url.includes('slow')) {
      /* Leave open to test native cancellation. */
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(search));
    }
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${upstream.address().port}/`;
    // Successful cold native fetches use the production default deadline, not a
    // scheduler-speed assertion. Deliberately stalled responses test a separate bound.
    const liveService = createGithubService({ baseUrl, timeoutMs: 5000 });
    const app = appFor({ githubService: liveService });
    expect((await request(app).get('/api/github/getCommits/fix%20%26%20tidy')).body).toEqual(search);
    expect(new URL(paths[0], 'http://localhost').searchParams.get('q')).toBe('"fix & tidy"');
    const failure = await request(app).get('/api/github/getCommits/missing');
    expect(failure.status).toBe(404);
    expect(failure.text).not.toContain('synthetic-private-body');
    const boundedApp = appFor({ githubService: createGithubService({ baseUrl, timeoutMs: 500 }) });
    expect((await request(boundedApp).get('/api/github/getCommits/slow')).status).toBe(504);
    expect(paths.at(-1)).toContain('slow');
    expect((await request(boundedApp).get('/api/github/getCommits/body-delay')).status).toBe(504);
    expect(paths.at(-1)).toContain('body-delay');
  } finally {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

const options = { baseUrl: 'https://api.github.com/', timeoutMs: 1000 };
it('charges one upstream attempt for concurrent callers and preserves independent cancellation', async () => {
  const deferred = Promise.withResolvers();
  fetchImpl.mockReturnValueOnce(deferred.promise);
  const consume = jest.fn().mockResolvedValue({ count: 1, resetMs: 60000 });
  const shared = createGithubService({
    ...options,
    fetchImpl,
    counter: { consume },
    maxConcurrent: 1,
    cacheTtlMs: 1000,
  });
  const caller = new AbortController();
  const first = shared.getCommitsByWord('test', paging, caller.signal);
  const second = shared.getCommitsByWord(' test ', paging);
  caller.abort();
  await expect(first).rejects.toMatchObject({ status: 504 });
  await expect(shared.getCommitsByWord('test', { ...paging, page: 2 })).rejects.toMatchObject({ status: 429 });
  expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(false);
  deferred.resolve(ok(search));
  await expect(second).resolves.toEqual(search);
  await expect(shared.getCommitsByWord('test', paging)).resolves.toEqual(search);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(consume).toHaveBeenCalledTimes(1);
  expect(consume).toHaveBeenCalledWith('github-upstream:search', 60000);
});
it('does not send credentials to repository reads and verifies public scope on searches', async () => {
  const scoped = createGithubService({ ...options, fetchImpl, token: 'synthetic-only' });
  fetchImpl.mockResolvedValueOnce(ok([]));
  await scoped.getCommitsByRepoAndOwner('repo', 'owner', paging);
  expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBeUndefined();
  for (const repository of [{ private: true }, undefined]) {
    fetchImpl.mockResolvedValueOnce(ok({ ...search, items: [{ repository }] }));
    await expect(scoped.getCommitsByWord('test', paging)).rejects.toMatchObject({ status: 502 });
  }
  expect(new URL(fetchImpl.mock.calls[1][0]).searchParams.get('q')).toBe('"test" is:public');
  const visible = { ...search, items: [{ repository: { private: false } }] };
  fetchImpl.mockResolvedValueOnce(ok(visible));
  await expect(scoped.getCommitsByWord('test', paging)).resolves.toEqual(visible);
});
it('counts retries, rejects excess before the provider, and fails closed on store errors', async () => {
  const consume = jest
    .fn()
    .mockResolvedValueOnce({ count: 1, resetMs: 60000 })
    .mockResolvedValueOnce({ count: 2, resetMs: 12001 })
    .mockRejectedValueOnce(new Error('offline'));
  fetchImpl.mockResolvedValueOnce({ ok: false, status: 502 });
  const app = appFor({
    githubService: createGithubService({ ...options, fetchImpl, counter: { consume }, searchMaxPerMinute: 1 }),
  });
  const limited = await request(app).get('/api/github/getCommits/test');
  expect(limited.status).toBe(429);
  expect(limited.headers['retry-after']).toBe('13');
  expect(limited.headers['cache-control']).toBe('no-store');
  const unavailable = await request(app).get('/api/github/getCommitsByRepoAndOwner/owner/repo');
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers['cache-control']).toBe('no-store');
  expect(consume).toHaveBeenLastCalledWith('github-upstream:commits', 3600000);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
it('rejects excessive pagination and disabled categories without upstream or counter work', async () => {
  const consume = jest.fn();
  const paused = createGithubService({
    ...options,
    fetchImpl,
    counter: { consume },
    searchMaxPerMinute: 0,
    repoMaxPerHour: 0,
  });
  await expect(paused.getCommitsByWord('test', { page: 85, perPage: 12 })).rejects.toMatchObject({ status: 400 });
  await expect(paused.getCommitsByWord('test', { page: 84, perPage: 12 })).rejects.toMatchObject({ status: 503 });
  await expect(paused.getCommitsByRepoAndOwner('repo', 'owner', paging)).rejects.toMatchObject({ status: 503 });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});
it('refuses oversized decoded bodies before caching even for valid JSON', async () => {
  fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ ...search, data: 'a'.repeat(2 * 1024 * 1024) })));
  const cached = createGithubService({ ...options, fetchImpl, cacheTtlMs: 5000 });
  await expect(cached.getCommitsByWord('test', paging)).rejects.toMatchObject({ status: 502 });
  await expect(cached.getCommitsByWord('test', paging)).resolves.toEqual(search);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
it('suspends only the affected quota, honors reset and retry hints, then recovers', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(100000);
  try {
    fetchImpl.mockResolvedValueOnce(
      new Response('', {
        status: 403,
        headers: { 'retry-after': '90', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '200' },
      }),
    );
    await expect(service.getCommitsByWord('test', paging)).rejects.toMatchObject({
      status: 503,
      retryAfterSeconds: 100,
    });
    now.mockReturnValue(195000);
    await expect(service.getCommitsByWord('other', paging)).rejects.toMatchObject({
      status: 503,
      retryAfterSeconds: 5,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockResolvedValueOnce(ok([]));
    await expect(service.getCommitsByRepoAndOwner('repo', 'owner', paging)).resolves.toEqual([]);
    now.mockReturnValue(200000);
    await expect(service.getCommitsByWord('test', paging)).resolves.toEqual(search);
  } finally {
    now.mockRestore();
  }
});
it('keeps slow quota checks inside the provider deadline', async () => {
  const consume = jest.fn().mockReturnValue(new Promise(() => {}));
  const slow = createGithubService({ ...options, timeoutMs: 10, counter: { consume }, fetchImpl });
  await expect(slow.getCommitsByWord('test', paging)).rejects.toMatchObject({ status: 504 });
  expect(fetchImpl).not.toHaveBeenCalled();
});
