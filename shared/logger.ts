import { config, type LogLevel } from './config.js';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
};

function shouldLog(level: LogLevel): boolean {
  return LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[config.logLevel];
}

function timestamp(): string {
  return new Date().toISOString().slice(11, 23);
}

/** Lightweight structured logger for demos and verification output. */
export const logger = {
  debug(scope: string, message: string, meta?: unknown): void {
    if (!shouldLog('debug')) return;
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    console.log(`${ANSI.dim}[${timestamp()}] DEBUG [${scope}] ${message}${suffix}${ANSI.reset}`);
  },

  info(scope: string, message: string, meta?: unknown): void {
    if (!shouldLog('info')) return;
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    console.log(`${ANSI.cyan}[${timestamp()}]${ANSI.reset} ${ANSI.bold}[${scope}]${ANSI.reset} ${message}${suffix}`);
  },

  success(scope: string, message: string): void {
    if (!shouldLog('info')) return;
    console.log(`${ANSI.green}[${timestamp()}] PASS  [${scope}] ${message}${ANSI.reset}`);
  },

  warn(scope: string, message: string, meta?: unknown): void {
    if (!shouldLog('warn')) return;
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    console.warn(`${ANSI.yellow}[${timestamp()}] WARN  [${scope}] ${message}${suffix}${ANSI.reset}`);
  },

  error(scope: string, message: string, err?: unknown): void {
    if (!shouldLog('error')) return;
    const detail = err instanceof Error ? err.message : err !== undefined ? String(err) : '';
    console.error(`${ANSI.red}[${timestamp()}] ERROR [${scope}] ${message}${detail ? `: ${detail}` : ''}${ANSI.reset}`);
  },

  section(title: string): void {
    console.log(`\n${ANSI.magenta}${ANSI.bold}=== ${title} ===${ANSI.reset}`);
  },
};

/** Executes an async operation and returns both its result and elapsed milliseconds. */
export async function measureMs<T>(fn: () => Promise<T>): Promise<{ result: T; elapsedMs: number }> {
  const start = performance.now();
  const result = await fn();
  const elapsedMs = Number((performance.now() - start).toFixed(2));
  return { result, elapsedMs };
}

/** Promise-based delay helper for TTL, backoff, and sliding window demos. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
