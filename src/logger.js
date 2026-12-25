// pino logger. JSON lines to stdout; tune with LOG_LEVEL=debug|info|warn|error.
import pino from 'pino';

export function createLogger(level = process.env.LOG_LEVEL || 'info') {
  return pino({ level, base: undefined });
}
