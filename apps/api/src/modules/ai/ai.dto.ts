import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const AiChatSchema = z
  .object({
    orgId: pgUuid(),
    outletId: pgUuid(),
    tableSessionId: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    message: z
      .string()
      .min(1, 'Message cannot be empty')
      .max(500, 'Message cannot exceed 500 characters')
      .transform((val) => val.trim()),
    wishlistDishNames: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
  })
  .strict();

export type AiChatDto = z.infer<typeof AiChatSchema>;

export const AiChatPublicSchema = z
  .object({
    outletId: pgUuid().optional(),
    outlet_id: pgUuid().optional(),
    tableSessionId: pgUuid().optional(),
    table_session_id: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    session_id: pgUuid().optional(),
    message: z
      .string()
      .min(1, 'Message cannot be empty')
      .max(500, 'Message cannot exceed 500 characters')
      .transform((val) => val.trim()),
    wishlistDishNames: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
  })
  .strict();

export class AiChatPublicDto extends createZodDto(AiChatPublicSchema) {}

export const AiChatAuthSchema = z
  .object({
    orgId: pgUuid().optional(),
    outletId: pgUuid(),
    tableSessionId: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    message: z
      .string()
      .min(1, 'Message cannot be empty')
      .max(500, 'Message cannot exceed 500 characters')
      .transform((val) => val.trim()),
    wishlistDishNames: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
  })
  .strict();

export class AiChatAuthDto extends createZodDto(AiChatAuthSchema) {}

export const AiReindexSchema = z
  .object({
    outletId: pgUuid(),
  })
  .strict();

export class AiReindexDto extends createZodDto(AiReindexSchema) {}
