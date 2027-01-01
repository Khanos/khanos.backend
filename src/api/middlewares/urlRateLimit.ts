import { isIP } from 'node:net';
import type { Request, RequestHandler, Response } from 'express';
import type { AppConfig } from '../../../config.ts';
import { safeStoreCode, type RateLimitCounter } from '../../../rateLimitStore.ts';
import { createOwnerVerifier } from './ownerAuth.ts';
import ApiError from '../utils/ApiError.ts';
import { normalizeIpKey } from '../utils/index.ts';

type RateLimitBucket = 'anonymous' | 'relay' | 'owner' | 'github' | 'api' | 'blogOwner';

function isBlogManagement(path: string, method: string) {
  return (
    path === '/api/blog/admin' ||
    path.startsWith('/api/blog/admin/') ||
    ((path === '/api/blog' || path.startsWith('/api/blog/')) && ['POST', 'PATCH', 'DELETE'].includes(method))
  );
}

function classify(
  req: Request,
  res: Response,
  path: string,
  verify: ReturnType<typeof createOwnerVerifier>,
): RateLimitBucket {
  if (/^\/api\/github(?:\/|$)/.test(path)) return 'github';
  const blog = isBlogManagement(path, req.method);
  if (!blog && !/^\/api\/url(?:\/|$)/.test(path)) return 'api';
  res.setHeader('Cache-Control', 'no-store');
  res.vary('Authorization');
  if (!verify(req.get('Authorization'))) return blog ? 'api' : 'anonymous';
  if (blog) return 'blogOwner';
  const lookup = ['GET', 'HEAD'].includes(req.method) && /^\/api\/url\/[^/]+$/.test(path);
  return lookup ? 'relay' : 'owner';
}

function identityFor(req: Request, bucket: RateLimitBucket, config: AppConfig) {
  const clientIp = req.ip as string;
  if (!isIP(clientIp) || (config.rateLimitProxyMode !== 'cidr' && !req.get('X-Forwarded-For'))) {
    throw new Error('Client identity unavailable');
  }
  return ['owner', 'relay', 'blogOwner'].includes(bucket) ? 'owner-principal' : normalizeIpKey(clientIp);
}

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
  const policies: Record<RateLimitBucket, [number, number]> = {
    api: [config.rateLimitMax, config.rateLimitWindowMs],
    github: [config.githubRateLimitMax, config.githubRateLimitWindowMs],
    blogOwner: [config.blogOwnerMax, config.urlRateLimitWindowMs],
    owner: [config.urlRateLimitMax.owner, config.urlRateLimitWindowMs],
    relay: [config.urlRateLimitMax.relay, config.urlRateLimitWindowMs],
    anonymous: [config.urlRateLimitMax.anonymous, config.urlRateLimitWindowMs],
  };
  return async (req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const bucket = classify(req, res, path, verify);
    const [maximum, windowMs] = policies[bucket];
    const reject = (operation: string, resetMs: number) => {
      req.app.locals.log({ event: 'rate_limit', operation, outcome: 'limited' });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', String(Math.min(3600, Math.max(1, Math.ceil(resetMs / 1000)))));
      return next(new ApiError(429, 'RATE_LIMITED', 'Too many requests'));
    };
    try {
      const identity = identityFor(req, bucket, config);
      // Documented emergency ceiling is deliberately shared by all non-health traffic.
      const safety = await counter.consume('safety:aggregate', config.urlRateLimitWindowMs);
      // Globally blocked new identities must not allocate another counter key.
      if (safety.count > config.rateLimitSafetyMax) return reject('safety', safety.resetMs);
      // Authenticated admission uses its own buckets, never the unrelated API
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
