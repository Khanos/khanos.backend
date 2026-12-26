import { isIP } from 'node:net';
import ApiError from './ApiError.ts';

// Retained only to characterize legacy collisions. New allocation never uses this hash.
export const hashCode = (url: string): number => {
  let hash = 0;
  for (let i = 0; i < url.length; i++) hash = ((hash << 5) - hash + url.charCodeAt(i)) | 0;
  return Math.abs(hash % 10000);
};

export const validateUrl = (value: unknown): string | null => {
  // Reject whitespace/control bytes rather than silently normalizing identity.
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.hostname
      ? url.hostname
      : null;
  } catch {
    return null;
  }
};

export function shortCode(value: unknown): number {
  // All nonnegative, safe integer legacy codes remain addressable, including 0.
  // The original frontend issued four-character zero-padded links. Accept that
  // bounded legacy representation as well as canonical codes; never rewrite data.
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,15}|0\d{3})$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ApiError(400, 'INVALID_CODE', 'Invalid short code');
  }
  return Number(value);
}

export function positiveInteger(
  value: unknown,
  fallback: number,
  max: number,
  onInvalid: () => ApiError = () => new ApiError(400, 'INVALID_PAGINATION', 'Invalid pagination'),
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) {
    throw onInvalid();
  }
  return Number(value);
}

/** Normalize IPv4, IPv4-mapped IPv6, and IPv6 (/56 subnet) addresses for rate-limit keys. */
export function normalizeIpKey(ip: string): string {
  if (isIP(ip) === 4) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const parsePart = (part: string): number[] =>
    part
      ? part.split(':').flatMap((seg) => {
          if (!seg.includes('.')) return [parseInt(seg, 16)];
          const [a, b, c, d] = seg.split('.').map(Number);
          return [(a << 8) | b, (c << 8) | d];
        })
      : [];
  const left = parsePart(head);
  const right = tail === undefined ? [] : parsePart(tail);
  const groups = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }
  return `${groups[0].toString(16)}:${groups[1].toString(16)}:${groups[2].toString(16)}:${(groups[3] & 0xff00).toString(16)}::/56`;
}
