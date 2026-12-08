import dotenv from 'dotenv';

dotenv.config();

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  redis: {
    host: string;
    port: number;
    password?: string;
    db: number;
  };
  logLevel: LogLevel;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid REDIS_PORT: "${raw}"`);
  }
  return parsed;
}

function parseDb(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 15) {
    throw new Error(`Invalid REDIS_DB: "${raw}"`);
  }
  return parsed;
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const normalized = (raw ?? 'info').toLowerCase();
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error'
  ) {
    return normalized;
  }
  return 'info';
}

/** Validated runtime configuration loaded from environment variables. */
export const config: AppConfig = {
  redis: {
    host: process.env['REDIS_HOST'] || '127.0.0.1',
    port: parsePort(process.env['REDIS_PORT'], 6379),
    password: process.env['REDIS_PASSWORD'] || undefined,
    db: parseDb(process.env['REDIS_DB'], 0),
  },
  logLevel: parseLogLevel(process.env['LOG_LEVEL']),
};
