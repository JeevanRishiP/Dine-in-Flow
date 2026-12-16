import crypto from 'node:crypto';
import type { Redis } from 'ioredis';

export interface RateLimitRule {
  bucket: string;
  limit: number;
  windowSec: number;
  perSession?: boolean;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  count: number;
  source: 'redis' | 'memory-fallback';
}

const DEFAULT_WINDOW_SEC = 60;
const AUTH_RPM_LIMIT = 40;
const ORDER_PLACE_RPM_LIMIT = 20;
const PAYMENT_CREATE_RPM_LIMIT = 15;
const PRINT_JOB_RPM_LIMIT = 30;
const GENERAL_RPM_LIMIT = 300;
const MAX_FALLBACK_KEYS = 10_000;

/**
 * Bounded sliding-window in-memory fallback store used when Redis throws
 * or is temporarily unreachable, ensuring fail-closed rate limiting without
 * unbounded memory growth.
 */
export class BoundedSlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly maxKeys: number = MAX_FALLBACK_KEYS) {}

  consume(key: string, limit: number, windowSec: number, nowMs: number = Date.now()): {
    allowed: boolean;
    count: number;
    remaining: number;
  } {
    const windowMs = Math.max(1, windowSec) * 1000;
    const cutoff = nowMs - windowMs;

    const existing = this.hits.get(key);
    const active = existing ? existing.filter((ts) => ts > cutoff) : [];

    // Enforce bounded map size before inserting new key
    if (!existing && this.hits.size >= this.maxKeys) {
      const oldestKey = this.hits.keys().next().value;
      if (oldestKey !== undefined) {
        this.hits.delete(oldestKey);
      }
    }

    active.push(nowMs);
    // Refresh insertion order for FIFO/LRU eviction fairness
    if (existing) {
      this.hits.delete(key);
    }
    this.hits.set(key, active);

    const count = active.length;
    return {
      allowed: count <= limit,
      count,
      remaining: Math.max(0, limit - count),
    };
  }

  size(): number {
    return this.hits.size;
  }

  clear(): void {
    this.hits.clear();
  }
}

export const defaultFallbackLimiter = new BoundedSlidingWindowLimiter();

export function resolveRateLimitRule(rawUrl: string, method: string): RateLimitRule | null {
  const path = rawUrl.split('?')[0] || '';
  if (
    path === '/healthz' ||
    path === '/readyz' ||
    path === '/v1/health' ||
    path === '/api/v1/health'
  ) {
    return null;
  }

  const upperMethod = method.toUpperCase();
  if (path.startsWith('/v1/auth/') || path.startsWith('/v1/public/sessions/open')) {
    return { bucket: 'auth', limit: AUTH_RPM_LIMIT, windowSec: DEFAULT_WINDOW_SEC };
  }

  if (
    upperMethod === 'POST' &&
    (path === '/v1/customer/orders' || path === '/v1/console/orders')
  ) {
    return {
      bucket: 'order_place',
      limit: ORDER_PLACE_RPM_LIMIT,
      windowSec: DEFAULT_WINDOW_SEC,
      perSession: true,
    };
  }

  if (
    upperMethod === 'POST' &&
    (path === '/v1/customer/payments' || path === '/v1/console/payments')
  ) {
    return {
      bucket: 'payment_create',
      limit: PAYMENT_CREATE_RPM_LIMIT,
      windowSec: DEFAULT_WINDOW_SEC,
      perSession: true,
    };
  }

  if (upperMethod === 'POST' && path.startsWith('/v1/console/print-jobs/')) {
    return {
      bucket: 'print_jobs',
      limit: PRINT_JOB_RPM_LIMIT,
      windowSec: DEFAULT_WINDOW_SEC,
      perSession: true,
    };
  }

  return { bucket: 'api', limit: GENERAL_RPM_LIMIT, windowSec: DEFAULT_WINDOW_SEC };
}

export function buildRateLimitKey(
  rule: RateLimitRule,
  ip: string,
  authHeader?: string,
  cookieHeader?: string,
): string {
  const safeIp = ip || 'unknown';
  if (!rule.perSession) {
    return `rl:${rule.bucket}:${safeIp}`;
  }
  const sessionMaterial = (authHeader || cookieHeader || '').trim();
  if (!sessionMaterial) {
    return `rl:${rule.bucket}:${safeIp}`;
  }
  const hash = crypto.createHash('sha256').update(sessionMaterial).digest('hex').slice(0, 12);
  return `rl:${rule.bucket}:${safeIp}:s_${hash}`;
}

export async function evaluateRateLimit(params: {
  rule: RateLimitRule;
  key: string;
  getRedisFn: () => Pick<Redis, 'incr' | 'expire'>;
  fallbackLimiter?: BoundedSlidingWindowLimiter;
  nowMs?: number;
}): Promise<RateLimitDecision> {
  const { rule, key, getRedisFn, fallbackLimiter = defaultFallbackLimiter, nowMs } = params;

  try {
    const redis = getRedisFn();
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, rule.windowSec);
    }
    return {
      allowed: count <= rule.limit,
      limit: rule.limit,
      remaining: Math.max(0, rule.limit - count),
      count,
      source: 'redis',
    };
  } catch {
    const fallback = fallbackLimiter.consume(key, rule.limit, rule.windowSec, nowMs);
    return {
      allowed: fallback.allowed,
      limit: rule.limit,
      remaining: fallback.remaining,
      count: fallback.count,
      source: 'memory-fallback',
    };
  }
}
