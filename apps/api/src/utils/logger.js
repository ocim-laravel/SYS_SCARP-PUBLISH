import { events } from '../services/events.js';

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const CONSOLE_METHOD = { debug: 'log', info: 'log', warn: 'warn', error: 'error' };

function stringifyMeta(meta) {
  const rest = { ...meta };
  delete rest.eventType;
  const keys = Object.keys(rest).filter((key) => rest[key] !== undefined && rest[key] !== null && rest[key] !== '');
  if (!keys.length) return '';
  return ` ${JSON.stringify(Object.fromEntries(keys.map((key) => [key, rest[key]])))}`;
}

/**
 * Logger terpadu: menulis ke console DAN mempublikasikan event SSE real-time.
 *
 * logger.info(scope, message, { eventType: 'scrape.log', ...metadata })
 * - eventType default: 'log'
 * - Event yang dipublikasikan: { type: eventType, at, scope, level, message, log, ...metadata }
 */
export function log(level, scope, message, meta = {}) {
  const safeLevel = LEVELS[level] ? level : 'info';
  const safeScope = String(scope || 'app');
  const text = String(message ?? '');
  const at = new Date().toISOString();
  const eventType = meta?.eventType ? String(meta.eventType) : 'log';
  const { eventType: _ignored, ...rest } = meta || {};

  const line = `[${at}] [${safeLevel.toUpperCase()}] [${safeScope}] ${text}${safeLevel === 'debug' && !meta?.verbose ? '' : stringifyMeta(rest)}`;
  const consoleFn = console[CONSOLE_METHOD[safeLevel]] || console.log;
  try {
    consoleFn(line);
  } catch {
    // console tidak boleh membuat alur scrape gagal
  }

  try {
    events.publish(eventType, {
      ...rest,
      scope: safeScope,
      level: safeLevel,
      message: text,
      log: `[${safeScope}] ${text}`
    });
  } catch {
    // emitter tidak boleh membuat alur scrape gagal
  }
}

export const logger = Object.freeze({
  debug: (scope, message, meta) => log('debug', scope, message, meta),
  info: (scope, message, meta) => log('info', scope, message, meta),
  warn: (scope, message, meta) => log('warn', scope, message, meta),
  error: (scope, message, meta) => log('error', scope, message, meta),
  log,
  LEVELS
});

/**
 * Membuat logger turunan dengan scope & metadata dasar (mis. url/jobId).
 */
export function createScopedLogger(scope, baseMeta = {}) {
  const emit = (level, message, meta = {}) => log(level, scope, message, { ...baseMeta, ...meta });
  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta)
  };
}

export default logger;
