import { ErrorCode } from '@dineflow/contracts';
import type { FastifyRequest } from 'fastify';
import { domainError } from '../errors/domain-error.js';
import { getConfig, resolveAllowedCorsOrigins } from '../../config/config.js';

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Enforces Origin / Referer verification against the unified CORS origin allowlist
 * on cookie-authenticated or session-creating mutating endpoints in production.
 */
export function assertAllowedOrigin(
  req?: Pick<FastifyRequest, 'headers'>,
  allowedOriginsOverride?: string[],
): void {
  const isProd = process.env['NODE_ENV'] === 'production';
  if (!isProd && !allowedOriginsOverride) {
    return;
  }
  if (!req) {
    return;
  }

  const headers = req.headers || {};
  const rawOrigin = typeof headers.origin === 'string' ? headers.origin : undefined;
  const rawReferer = typeof headers.referer === 'string' ? headers.referer : undefined;
  const candidate = rawOrigin
    ? normalizeOrigin(rawOrigin)
    : rawReferer
    ? normalizeOrigin(rawReferer)
    : null;

  const allowed =
    allowedOriginsOverride ?? resolveAllowedCorsOrigins(getConfig());

  if (!candidate || allowed.length === 0 || !allowed.includes(candidate)) {
    throw domainError(
      ErrorCode.FORBIDDEN,
      'Cross-origin mutating request rejected.',
      403,
    );
  }
}
