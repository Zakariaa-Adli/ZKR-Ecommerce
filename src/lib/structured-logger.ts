import type { CheckoutLogger } from './checkout-types';

const SENSITIVE_KEY_PATTERN =
  /(email|mail|phone|address|name|token|secret|password|passwd|authorization|cookie|card|iban|ssn|credential|apikey|api_key|client_secret|signature|payment_method)/i;

const SENSITIVE_VALUE_PATTERN =
  /(sk_(live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|rk_(live|test)_[A-Za-z0-9]+|Bearer\s+\S+|postgres(ql)?:\/\/\S+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;

const SENSITIVE_EXACT_KEY_PATTERN = /^(to|cc|bcc|from|replyTo|recipient|recipientEmail)$/i;

export function redactString(value: string): string {
  const truncated = value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (SENSITIVE_VALUE_PATTERN.test(truncated)) return '[REDACTED]';
  return truncated;
}

/**
 * Produces log-safe fields: recursive, bounded, and free of common PII or
 * credential keys/values. Callers should still pass IDs and status codes only.
 */
export function sanitizeLogFields(
  fields: Record<string, unknown>,
  depth = 0
): Record<string, unknown> {
  if (depth > 3) return { truncated: true };
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_EXACT_KEY_PATTERN.test(key)) {
      safe[key] = '[REDACTED]';
      continue;
    }
    if (depth >= 2 && (typeof value === 'object' && value !== null)) {
      safe[key] = '[TRUNCATED]';
      continue;
    }
    if (typeof value === 'string') {
      safe[key] = redactString(value);
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      safe[key] = value;
    } else if (Array.isArray(value)) {
      safe[key] = value.slice(0, 20).map((entry) => {
        if (typeof entry === 'string') return redactString(entry);
        if (entry && typeof entry === 'object') {
          return sanitizeLogFields(entry as Record<string, unknown>, depth + 1);
        }
        return entry;
      });
    } else if (typeof value === 'object') {
      safe[key] = sanitizeLogFields(value as Record<string, unknown>, depth + 1);
    } else {
      safe[key] = '[UNSUPPORTED]';
    }
  }
  return safe;
}

export function createStructuredLogger(options: {
  sink?: (line: string, level: string, event: string) => void;
  base?: Record<string, unknown>;
  now?: () => Date;
} = {}): CheckoutLogger {
  const now = options.now ?? (() => new Date());
  const base = options.base ?? {};
  const sink =
    options.sink ??
    ((line: string, level: string) => {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.info(line);
    });

  const write = (level: string, event: string, fields: Record<string, unknown>) => {
    const payload = {
      level,
      timestamp: now().toISOString(),
      event,
      ...sanitizeLogFields({ ...base, ...fields }),
    };
    sink(JSON.stringify(payload), level, event);
  };

  return {
    info(event, fields = {}) {
      write('info', event, fields);
    },
    warn(event, fields = {}) {
      write('warn', event, fields);
    },
    error(event, fields = {}) {
      write('error', event, fields);
    },
  };
}
