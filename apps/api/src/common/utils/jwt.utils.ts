/**
 * Standalone JWT verification utility (no NestJS DI required).
 * Used by the KDS WebSocket gateway which runs outside the request cycle.
 *
 * Uses the same underlying library as TokenService (jsonwebtoken via @nestjs/jwt).
 * Reference: ARCH §12
 */

import jwt from 'jsonwebtoken';
import type { JwtPayload } from '../../modules/auth/token.service.js';

export type JwtAudience = 'staff' | 'customer' | 'guest';

const AUDIENCE_TYPE_MAP: Record<JwtAudience, JwtPayload['type']> = {
  staff: 'staff_access',
  customer: 'customer_access',
  guest: 'guest_session',
};

export function verifyJwt(
  token: string,
  secret: string,
  audience: JwtAudience = 'staff',
): JwtPayload | null {
  try {
    const decoded = jwt.verify(token, `${secret}:${audience}`, {
      algorithms: ['HS256'],
      issuer: 'dineflow-api',
      audience,
    }) as JwtPayload;
    if (!decoded || typeof decoded !== 'object' || decoded.type !== AUDIENCE_TYPE_MAP[audience]) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}
