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

type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  body?: { cancel(): Promise<unknown> } | null;
  json(): Promise<unknown>;
}>;

function invalid(): never {
  throw new ApiError(400, 'INVALID_GITHUB_INPUT', 'Invalid GitHub parameter');
}

const MAX_CACHE_ENTRIES = 100;

export function createGithubService({
  baseUrl,
  timeoutMs,
  token,
  cacheTtlMs = 0,
  maxCacheEntries = MAX_CACHE_ENTRIES,
  fetchImpl = fetch as unknown as FetchLike,
  log = () => {},
}: {
  baseUrl: string;
  timeoutMs: number;
  token?: string;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  fetchImpl?: FetchLike;
  log?: Logger;
}): GithubService {
  const cache = new Map<string, { value: unknown; expiresAt: number }>();

  async function read(
    path: string,
    query: Record<string, string | number>,
    operation: 'search' | 'commits',
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const cacheKey = url.href;
    if (cacheTtlMs > 0) {
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
      if (cached) cache.delete(cacheKey);
    }
    // One total deadline includes retries and response-body decoding.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const cancel = () => controller.abort();
    if (signal) {
      if (signal.aborted) cancel();
      signal.addEventListener('abort', cancel, { once: true });
    }
    const started = performance.now();
    try {
      for (let attempt = 0; ; attempt++) {
        let response;
        try {
          const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'khanos-backend',
          };
          if (token) headers.Authorization = `Bearer ${token}`;
          response = await fetchImpl(url.href, {
            signal: controller.signal,
            redirect: 'error',
            headers,
          });
        } catch {
          if (controller.signal.aborted)
            throw new ApiError(504, 'GITHUB_TIMEOUT', 'GitHub request timed out or cancelled');
          if (attempt === 0) continue;
          throw new ApiError(502, 'GITHUB_UNAVAILABLE', 'GitHub unavailable');
        }
        if (!response.ok) {
          // Do not consume or log provider error bodies, URLs or rate-limit metadata.
          if (response.body) await response.body.cancel();
          if ([502, 503, 504].includes(response.status) && attempt === 0) continue;
          if (response.status === 404) throw new ApiError(404, 'GITHUB_NOT_FOUND', 'GitHub resource not found');
          if ([403, 429].includes(response.status))
            throw new ApiError(503, 'GITHUB_LIMITED', 'GitHub temporarily unavailable');
          throw new ApiError(502, 'GITHUB_UPSTREAM_ERROR', 'GitHub request failed');
        }
        const result = await response.json();
        const searchObj = result as { items?: unknown; total_count?: unknown; incomplete_results?: unknown } | null;
        if (
          operation === 'search'
            ? !searchObj ||
              !Array.isArray(searchObj.items) ||
              !Number.isInteger(searchObj.total_count) ||
              typeof searchObj.incomplete_results !== 'boolean'
            : !Array.isArray(result)
        ) {
          throw new ApiError(502, 'GITHUB_INVALID_RESPONSE', 'Invalid GitHub response');
        }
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
      }
    } catch (error) {
      const failure = controller.signal.aborted
        ? new ApiError(504, 'GITHUB_TIMEOUT', 'GitHub request timed out or cancelled')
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
      if (signal) signal.removeEventListener('abort', cancel);
    }
  }

  return {
    async getCommitsByWord(word, { page, perPage }, signal) {
      // Control characters and query quoting syntax cannot be search text.
      // eslint-disable-next-line no-control-regex
      if (typeof word !== 'string' || !word.trim() || word.length > 200 || /[\u0000-\u001f\u007f"\\]/.test(word))
        invalid();
      return read('search/commits', { q: `"${word.trim()}"`, page, per_page: perPage }, 'search', signal);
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
