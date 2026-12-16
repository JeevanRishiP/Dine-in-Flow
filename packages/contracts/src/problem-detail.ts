import { z } from 'zod';
import { ErrorCode } from './error-codes.js';

/**
 * RFC 7807 Problem Detail schema.
 * Used in all error responses from the API.
 * Reference: ARCH §13
 */
export const ProblemDetailSchema = z.object({
  type: z.string().url().optional(),
  title: z.string(),
  status: z.number().int().min(100).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  code: z.nativeEnum(ErrorCode),
  feature: z.string().optional(),
  resource: z.string().optional(),
  limit: z.number().int().optional(),
  unpaidOrderCount: z.number().int().nonnegative().optional(),
  unpaidTotalPaise: z.number().int().nonnegative().optional(),
  message: z.string().optional(),
  requestId: z.string().optional(),
  errors: z
    .array(
      z.object({
        path: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
});

export type ProblemDetail = z.infer<typeof ProblemDetailSchema>;
