// pino logger. Human-readable by default via pino-pretty — multi-line messages
// (the tabbed generation traces) render with real indentation. Set LOG_PRETTY=0
// for raw JSON lines instead.
import pino from 'pino';

export function createLogger(level = process.env.LOG_LEVEL || 'info') {
  if (process.env.LOG_PRETTY === '0') {
    return pino({ level, base: undefined });
  }
  return pino({
    level,
    base: undefined,
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: false,
        translateTime: 'SYS:HH:MM:ss',
        ignore: 'pid,hostname',
      },
    },
  });
}
