import type { RateLimitCounter } from '../../../rateLimitStore.ts';
import type { Logger } from '../../../logger.ts';
import ApiError from '../utils/ApiError.ts';

export interface GithubPagination {
  page: number;
  perPage: number;
}

export interface GithubService {
  getCommitsByWord(word: unknown, pagination: GithubPagination, signal?: AbortSignal): Promise<unknown>;
  getCommitsByRepoAndOwner(
    repo: unknown,
    owner: unknown,
    pagination: GithubPagination,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

type Operation = 'search' | 'commits';
interface Pending {
  controller: AbortController;
  result: Promise<unknown>;
  listeners: number;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) return response.json();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  // Native fetch decodes compressed streams. Exiting for-await cancels the reader.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) throw new ApiError(502, 'GITHUB_INVALID_RESPONSE', 'Invalid GitHub response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

function cancelled() {
  return new ApiError(504, 'GITHUB_TIMEOUT', 'GitHub request timed out or cancelled');
}

function invalid(): never {
  throw new ApiError(400, 'INVALID_GITHUB_INPUT', 'Invalid GitHub parameter');
}

const MAX_CACHE_ENTRIES = 20;

export function createGithubService({
  baseUrl,
  timeoutMs,
  token,
  cacheTtlMs = 0,
  maxCacheEntries = MAX_CACHE_ENTRIES,
  counter,
  maxConcurrent = 4,
  searchMaxPerMinute = token ? 24 : 8,
  repoMaxPerHour = 45,
  fetchImpl = fetch,
  log = () => {},
}: {
  baseUrl: string;
  timeoutMs: number;
  token?: string;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  counter?: RateLimitCounter;
  maxConcurrent?: number;
  searchMaxPerMinute?: number;
  repoMaxPerHour?: number;
  fetchImpl?: typeof fetch;
  log?: Logger;
}): GithubService {
  const cache = new Map<string, { value: unknown; expiresAt: number }>();

  const pending = new Map<string, Pending>();
  const suspendedUntil = { search: 0, commits: 0 };

  async function chargeAttempt(operation: Operation) {
    const search = operation === 'search';
    const maximum = search ? searchMaxPerMinute : repoMaxPerHour;
    if (!maximum) throw new ApiError(503, 'GITHUB_UNAVAILABLE', 'GitHub unavailable');
    const wait = suspendedUntil[operation] - Date.now();
    if (wait > 0) throw new ApiError(503, 'GITHUB_LIMITED', 'GitHub temporarily unavailable', wait / 1000);
    if (!counter) return;
    const quota = await counter.consume(`github-upstream:${operation}`, search ? 60000 : 3600000).catch(() => {
      throw new ApiError(503, 'RATE_LIMIT_UNAVAILABLE', 'Service temporarily unavailable');
    });
    if (quota.count > maximum) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests', quota.resetMs / 1000);
  }

  async function read(
    path: string,
    query: Record<string, string | number>,
    operation: Operation,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw cancelled();
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const cacheKey = url.href;
    if (cacheTtlMs > 0) {
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
      if (cached) cache.delete(cacheKey);
    }
    const release = (controller: AbortController) => {
      // A replacement may already be running when a cancelled fetch settles.
      if (pending.get(cacheKey)?.controller === controller) pending.delete(cacheKey);
    };
    let entry = pending.get(cacheKey);
    if (!entry) {
      if (pending.size >= maxConcurrent) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests', 1);
      const controller = new AbortController();
      const result = load(cacheKey, operation, controller).finally(() => release(controller));
      entry = { controller, result, listeners: 0 };
      pending.set(cacheKey, entry);
    }
    return subscribe(entry, release, signal);
  }

  function subscribe(shared: Pending, release: (controller: AbortController) => void, signal?: AbortSignal) {
    shared.listeners++;
    if (!signal) return shared.result;
    // Disconnecting one HTTP client must not cancel work still serving another.
    const listener = Promise.withResolvers<unknown>();
    const cancel = () => {
      listener.reject(cancelled());
      if (--shared.listeners === 0) {
        release(shared.controller);
        shared.controller.abort();
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    void shared.result.then(listener.resolve, listener.reject);
    return listener.promise.finally(() => signal.removeEventListener('abort', cancel));
  }

  function rejectLimited(response: Response, operation: Operation): never {
    const retry = Number(response.headers?.get('retry-after'));
    const exhausted = response.headers?.get('x-ratelimit-remaining') === '0';
    // A plain permission denial on one resource must not pause all repository reads.
    if (response.status === 429 || retry > 0 || exhausted) {
      const now = Date.now();
      const reset = exhausted ? Number(response.headers.get('x-ratelimit-reset')) * 1000 - now : 0;
      const delayMs = Math.min(3600000, Math.max(retry * 1000 || 0, reset || 0, 60000));
      suspendedUntil[operation] = Math.max(suspendedUntil[operation], now + delayMs);
      throw new ApiError(503, 'GITHUB_LIMITED', 'GitHub temporarily unavailable', delayMs / 1000);
    }
    throw new ApiError(503, 'GITHUB_LIMITED', 'GitHub temporarily unavailable');
  }

  function rejectResponse(response: Response, operation: Operation): never {
    if (response.status === 404) throw new ApiError(404, 'GITHUB_NOT_FOUND', 'GitHub resource not found');
    if ([403, 429].includes(response.status)) {
      rejectLimited(response, operation);
    }
    throw new ApiError(502, 'GITHUB_UPSTREAM_ERROR', 'GitHub request failed');
  }

  async function request(cacheKey: string, operation: Operation, signal: AbortSignal, deadline: Promise<never>) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      await Promise.race([chargeAttempt(operation), deadline]);
      signal.throwIfAborted();
      let response;
      try {
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'khanos-backend',
        };
        if (token && operation === 'search') headers.Authorization = `Bearer ${token}`;
        response = await fetchImpl(cacheKey, {
          signal,
          redirect: 'error',
          headers,
        });
      } catch {
        signal.throwIfAborted();
        if (attempt === 0) continue;
        throw new ApiError(502, 'GITHUB_UNAVAILABLE', 'GitHub unavailable');
      }
      if (!response.ok) {
        // Do not consume or log provider error bodies, URLs or rate-limit metadata.
        if (response.body) await response.body.cancel();
        if ([502, 503, 504].includes(response.status) && attempt === 0) continue;
        rejectResponse(response, operation);
      }
      return response;
    }
  }

  function validateResult(result: unknown, operation: Operation) {
    const searchObj = result as { items?: unknown; total_count?: unknown; incomplete_results?: unknown } | null;
    if (
      operation === 'search'
        ? !searchObj ||
          !Array.isArray(searchObj.items) ||
          (token && searchObj.items.some((item) => item?.repository?.private !== false)) ||
          !Number.isInteger(searchObj.total_count) ||
          typeof searchObj.incomplete_results !== 'boolean'
        : !Array.isArray(result)
    ) {
      throw new ApiError(502, 'GITHUB_INVALID_RESPONSE', 'Invalid GitHub response');
    }
  }

  async function load(cacheKey: string, operation: Operation, controller: AbortController): Promise<unknown> {
    // One total deadline includes retries and response-body decoding.
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      controller.abort();
      deadline.reject(cancelled());
    }, timeoutMs);
    const started = performance.now();
    try {
      const response = await request(cacheKey, operation, controller.signal, deadline.promise);
      const result = await boundedJson(response);
      controller.signal.throwIfAborted();
      validateResult(result, operation);
      log({
        event: 'dependency',
        dependency: 'github',
        operation,
        outcome: 'ok',
        durationMs: Math.round(performance.now() - started),
      });
      if (cacheTtlMs > 0) {
        if (cache.size >= maxCacheEntries) {
          cache.delete(cache.keys().next().value as string);
        }
        cache.set(cacheKey, { value: result, expiresAt: Date.now() + cacheTtlMs });
      }
      return result;
    } catch (error) {
      const failure = controller.signal.aborted
        ? cancelled()
        : error instanceof ApiError
          ? error
          : new ApiError(502, 'GITHUB_INVALID_RESPONSE', 'Invalid GitHub response');
      log({
        event: 'dependency',
        dependency: 'github',
        operation,
        outcome: 'failed',
        code: failure.code,
        durationMs: Math.round(performance.now() - started),
      });
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async getCommitsByWord(word, { page, perPage }, signal) {
      // Control characters and query quoting syntax cannot be search text.
      // eslint-disable-next-line no-control-regex
      if (typeof word !== 'string' || !word.trim() || word.length > 200 || /[\u0000-\u001f\u007f"\\]/.test(word))
        invalid();
      if ((page - 1) * perPage >= 1000) invalid();
      const q = `"${word.trim()}"${token ? ' is:public' : ''}`;
      return read('search/commits', { q, page, per_page: perPage }, 'search', signal);
    },
    async getCommitsByRepoAndOwner(repo, owner, { page, perPage }, signal) {
      if (
        typeof owner !== 'string' ||
        !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner) ||
        typeof repo !== 'string' ||
        !/^[a-z\d_.-]{1,100}$/i.test(repo) ||
        ['.', '..'].includes(repo)
      ) {
        invalid();
      }
      return read(
        `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`,
        { page, per_page: perPage },
        'commits',
        signal,
      );
    },
  };
}
