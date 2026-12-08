export type RateLimitAlgorithm = 'fixed-window' | 'sliding-window-log' | 'token-bucket';

export interface RateLimitHeaders {
  'X-RateLimit-Limit': string;
  'X-RateLimit-Remaining': string;
  'X-RateLimit-Reset': string;
  'Retry-After'?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  algorithm: RateLimitAlgorithm;
  limit: number;
  remaining: number;
  resetInMs: number;
  retryAfterMs: number;
  headers: RateLimitHeaders;
}

export function buildRateLimitHeaders(
  limit: number,
  remaining: number,
  resetInMs: number,
  retryAfterMs: number,
  allowed: boolean,
): RateLimitHeaders {
  const headers: RateLimitHeaders = {
    'X-RateLimit-Limit': String(limit),
    'X-RateLimit-Remaining': String(Math.max(0, remaining)),
    'X-RateLimit-Reset': String(Math.ceil(Date.now() / 1000 + resetInMs / 1000)),
  };
  if (!allowed && retryAfterMs > 0) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
  }
  return headers;
}
