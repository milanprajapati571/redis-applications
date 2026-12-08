/**
 * Centralized Redis key builder enforcing `<usecase>:<entity>:<id>` conventions
 * so each use case operates within an isolated namespace.
 */
export const USE_CASE_PREFIXES = {
  caching: '01-cache',
  session: '02-session',
  rateLimit: '03-ratelimit',
  leaderboard: '04-leaderboard',
  messaging: '05-messaging',
  locking: '06-lock',
  analytics: '07-analytics',
} as const;

export type UseCasePrefix = (typeof USE_CASE_PREFIXES)[keyof typeof USE_CASE_PREFIXES];

/** Joins non-empty key segments using Redis's standard colon delimiter. */
export function buildKey(prefix: UseCasePrefix, ...segments: Array<string | number>): string {
  const sanitized = segments.map((s) => String(s).trim()).filter(Boolean);
  if (sanitized.length === 0) {
    throw new Error(`Key for prefix "${prefix}" requires at least one segment.`);
  }
  return `${prefix}:${sanitized.join(':')}`;
}
