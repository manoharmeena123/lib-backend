/**
 * Structured, dependency-free logger.
 *
 * Levels map to severity so a future swap to pino/winston is a one-file change.
 * Requests are logged with a correlation id assigned in app.ts.
 */

import { env } from '../config/env.js';

type Level = 'debug' | 'info' | 'warn' | 'error';

const threshold: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const minLevel: Level = env.isProduction ? 'info' : 'debug';

function emit(level: Level, message: string, meta?: Record<string, unknown>) {
  if (threshold[level] < threshold[minLevel]) return;

  const entry = {
    time: new Date().toISOString(), // always UTC (SPEC.md §17.13)
    level,
    message,
    ...meta,
  };

  const line = `[${entry.time}] ${level.toUpperCase()} ${message}`;

  if (level === 'error') console.error(line, meta ?? '');
  else if (level === 'warn') console.warn(line, meta ?? '');
  else console.log(line, meta ?? '');
}

export const logger = {
  debug: (message: string, meta?: Record<string, unknown>) => emit('debug', message, meta),
  info: (message: string, meta?: Record<string, unknown>) => emit('info', message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => emit('warn', message, meta),
  error: (message: string, meta?: Record<string, unknown>) => emit('error', message, meta),
};
