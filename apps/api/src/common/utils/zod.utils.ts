import { z } from 'zod';

/**
 * Matches all valid 8-4-4-4-12 PostgreSQL UUIDs (including RFC 4122/9562 UUIDs
 * and deterministic seeded/test UUIDs without enforcing v4-only version/variant nibbles).
 */
const PG_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function pgUuid(message = 'Invalid UUID') {
  return z.string().regex(PG_UUID_REGEX, { message });
}
