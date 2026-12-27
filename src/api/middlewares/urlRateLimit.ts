import { isIP } from 'node:net';
import type { RequestHandler } from 'express';
import type { AppConfig } from '../../../config.ts';
import { safeStoreCode, type RateLimitCounter } from '../../../rateLimitStore.ts';
import { createOwnerVerifier } from './ownerAuth.ts';
import ApiError from '../utils/ApiError.ts';
import { normalizeIpKey } from '../utils/index.ts';

type RateLimitBucket = 'anonymous' | 'relay' | 'owner' | 'github' | 'api';

/** Quota classification never trusts a credential's presence or caller-supplied IP headers. */
export default function createUrlRateLimit({
  config,
  counter,
}: {
  config: AppConfig;
  counter: RateLimitCounter;
}): RequestHandler {
  const verify = createOwnerVerifier(config.ownerToken);
  const verifyAdmission = config.admissionToken ? createOwnerVerifier(config.admissionToken) : undefined;
  return async (req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const isUrl = path === '/api/url' || path.startsWith('/api/url/');
    const isGithub = path === '/api/github' || path.startsWith('/api/github/');
    if (isUrl) {
      res.setHeader('Cache-Control', 'no-store');
      res.vary('Authorization');
    }
    const authenticated = isUrl && verify(req.get('Authorization'));
    const lookup = (req.method === 'GET' || req.method === 'HEAD') && /^\/api\/url\/[^/]+$/.test(path);
    const bucket: RateLimitBucket = authenticated
      ? lookup
        ? 'relay'
        : 'owner'
      : isUrl
        ? 'anonymous'
        : isGithub
          ? 'github'
          : 'api';
    const maximum =
      bucket === 'api'
        ? config.rateLimitMax
        : bucket === 'github'
          ? config.githubRateLimitMax
          : config.urlRateLimitMax[bucket];
    const windowMs =
      bucket === 'api'
        ? config.rateLimitWindowMs
        : bucket === 'github'
          ? config.githubRateLimitWindowMs
          : config.urlRateLimitWindowMs;
    const reject = (operation: string, resetMs: number) => {
      req.app.locals.log({ event: 'rate_limit', operation, outcome: 'limited' });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', String(Math.min(3600, Math.max(1, Math.ceil(resetMs / 1000)))));
      return next(new ApiError(429, 'RATE_LIMITED', 'Too many requests'));
    };
    try {
      const clientIp = req.ip as string;
      if (!isIP(clientIp) || (config.rateLimitProxyMode !== 'cidr' && !req.get('X-Forwarded-For'))) {
        throw new Error('Client identity unavailable');
      }
      const identity = authenticated ? 'owner-principal' : normalizeIpKey(clientIp);
      // Documented emergency ceiling is deliberately shared by all non-health traffic.
      const safety = await counter.consume('safety:aggregate', config.urlRateLimitWindowMs);
      // Globally blocked new identities must not allocate another counter key.
      if (safety.count > config.rateLimitSafetyMax) return reject('safety', safety.resetMs);
      // Authenticated admission uses its own four buckets, never the unrelated API
      // per-egress-IP budget. It still pays the shared backend emergency ceiling.
      if (req.method === 'POST' && path === '/api/admission' && verifyAdmission?.(req.get('Authorization')))
        return next();
      const operation = await counter.consume(`${bucket}:${identity}`, windowMs);
      if (operation.count > maximum) return reject(bucket, operation.resetMs);
      next();
    } catch (error) {
      const code = safeStoreCode(error);
      req.app.locals.log({ event: 'rate_limit', operation: bucket, outcome: 'unavailable', ...(code ? { code } : {}) });
      res.setHeader('Cache-Control', 'no-store');
      next(new ApiError(503, 'RATE_LIMIT_UNAVAILABLE', 'Service temporarily unavailable'));
    }
  };
}
