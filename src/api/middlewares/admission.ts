import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import express, { type RequestHandler } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../../config.ts';
import { safeStoreCode, type RateLimitCounter } from '../../../rateLimitStore.ts';
import { createOwnerVerifier } from './ownerAuth.ts';
import ApiError from '../utils/ApiError.ts';
import { normalizeIpKey } from '../utils/index.ts';

type AdmissionKind = 'aggregate' | 'owner' | 'failure' | 'resolver' | 'upload';

// Fixed server-owned policy: clients cannot choose a threshold, window or Redis key.
const policies = new Map<AdmissionKind, { max: number; windowMs: number }>([
  ['aggregate', { max: 5000, windowMs: 60000 }],
  ['owner', { max: 120, windowMs: 60000 }],
  ['failure', { max: 20, windowMs: 600000 }],
  ['resolver', { max: 60, windowMs: 60000 }],
]);

const admissionBodySchema = z
  .object({
    environment: z.enum(['production', 'preview']),
    kind: z.enum(['aggregate', 'owner', 'failure', 'resolver', 'upload']),
    clientIp: z.string().refine((value) => isIP(value) !== 0),
  })
  .strict();

/** Only the trusted frontend may assert its Vercel ingress identity over HTTPS. */
export default function createAdmission({
  config,
  counter,
}: {
  config: AppConfig;
  counter: RateLimitCounter;
}): RequestHandler[] {
  const verify = config.admissionToken ? createOwnerVerifier(config.admissionToken) : undefined;
  const authenticate: RequestHandler = (req, res, next) => {
    req.logRoute = '/api/admission';
    res.setHeader('Cache-Control', 'no-store');
    res.vary('Authorization');
    if (!verify) return next(new ApiError(503, 'RATE_LIMIT_UNAVAILABLE', 'Service temporarily unavailable'));
    if (!verify(req.get('Authorization')))
      return next(new ApiError(401, 'UNAUTHORIZED', 'Admission authorization required'));
    if (!req.is('application/json')) return next(new ApiError(415, 'UNSUPPORTED_ENCODING', 'JSON required'));
    next();
  };
  const consume: RequestHandler = async (req, res, next) => {
    const parsed = admissionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return next(new ApiError(400, 'INVALID_REQUEST', 'Invalid admission request'));
    }
    const body = parsed.data;
    const { max, windowMs } =
      body.kind === 'upload' ? { max: config.uploadMax, windowMs: 3600000 } : policies.get(body.kind)!;
    const identity =
      body.kind === 'aggregate'
        ? 'owner-emergency'
        : body.kind === 'upload'
          ? 'owner-upload'
          : normalizeIpKey(body.clientIp);
    // Hash before passing identities even to injected/memory stores. Redis also
    // hashes the complete namespaced key using the existing atomic adapter.
    const key = `frontend:${body.environment}:${body.kind}:${createHash('sha256').update(identity).digest('hex')}`;
    try {
      const result = await counter.consume(key, windowMs);
      if (result.count > max) {
        req.app.locals.log({ event: 'rate_limit', operation: `frontend_${body.kind}`, outcome: 'limited' });
        res.setHeader('Retry-After', String(Math.min(3600, Math.max(1, Math.ceil(result.resetMs / 1000)))));
        return next(new ApiError(429, 'RATE_LIMITED', 'Too many requests'));
      }
      res.status(204).end();
    } catch (error) {
      const code = safeStoreCode(error);
      req.app.locals.log({
        event: 'rate_limit',
        operation: `frontend_${body.kind}`,
        outcome: 'unavailable',
        ...(code ? { code } : {}),
      });
      next(new ApiError(503, 'RATE_LIMIT_UNAVAILABLE', 'Service temporarily unavailable'));
    }
  };
  return [authenticate, express.json({ limit: '1kb', strict: true }), consume];
}
