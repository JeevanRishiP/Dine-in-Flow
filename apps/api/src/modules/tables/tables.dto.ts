import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { pgUuid } from '../../common/utils/zod.utils.js';

// ─── Table DTOs ───────────────────────────────────────────────────────────────

export const CreateTableSchema = z.object({
  outlet_id: pgUuid(),
  table_number: z.string().min(1).max(20),
  capacity: z.number().int().min(1).default(4),
  section: z.string().max(100).optional(),
}).strict();

export const UpdateTableSchema = CreateTableSchema.partial().omit({ outlet_id: true }).strict();

export class CreateTableDto extends createZodDto(CreateTableSchema) {}
export class UpdateTableDto extends createZodDto(UpdateTableSchema) {}

// ─── Dining Section DTOs ──────────────────────────────────────────────────────

export const CreateDiningSectionSchema = z.object({
  outlet_id: pgUuid(),
  name: z.string().trim().min(1, 'Section name is required.').max(100),
  sort_order: z.number().int().min(0).default(0),
}).strict();

export const UpdateDiningSectionSchema = z.object({
  name: z.string().trim().min(1, 'Section name is required.').max(100).optional(),
  sort_order: z.number().int().min(0).optional(),
}).strict();

export class CreateDiningSectionDto extends createZodDto(CreateDiningSectionSchema) {}
export class UpdateDiningSectionDto extends createZodDto(UpdateDiningSectionSchema) {}

// ─── QR Token response (returned on GET table/:id/qr) ────────────────────────

export const QrTokenSchema = z.object({
  table_id: pgUuid(),
  token: z.string(),
  scan_url: z.string().url(),
  version: z.number().int(),
});

// ─── Session DTOs ─────────────────────────────────────────────────────────────

/**
 * Sent by customer app after scanning QR.
 * NEEDS_HUMAN_REVIEW: QR token validation flow — ensure replay cannot occur
 * across version bumps.
 */
export const OpenSessionSchema = z.object({
  qr_token: z.string().min(1),
  pax: z.number().int().min(1).max(20).default(1),
}).strict();

export class OpenSessionDto extends createZodDto(OpenSessionSchema) {}

export const PublicTablesQuerySchema = z.object({
  outlet_id: pgUuid().optional(),
  slug: z.string().trim().min(1).max(100).optional(),
}).strict();

export class PublicTablesQueryDto extends createZodDto(PublicTablesQuerySchema) {}

export const OpenManualSessionSchema = z.object({
  outlet_id: pgUuid().optional(),
  slug: z.string().trim().min(1).max(100).optional(),
  table_number: z.string().trim().min(1).max(20).regex(/^(?:T)?0*[0-9]{1,4}$/i, {
    message: 'Enter a numeric table number (digits only).',
  }),
  pax: z.number().int().min(1).max(20).default(1),
  join_code: z.string().trim().regex(/^[0-9]{4}$/, 'Enter the 4-digit table join code.').optional(),
  joinCode: z.string().trim().regex(/^[0-9]{4}$/, 'Enter the 4-digit table join code.').optional(),
}).strict();

export class OpenManualSessionDto extends createZodDto(OpenManualSessionSchema) {}

export const UpdateFloorStateSchema = z.object({
  floor_state: z.enum(['OCCUPIED', 'BILL_REQUESTED', 'DIRTY', 'AVAILABLE']),
  reason: z.string().trim().max(300).optional(),
}).strict();

export class UpdateFloorStateDto extends createZodDto(UpdateFloorStateSchema) {}

export const TransferTableSchema = z.object({
  targetTableId: pgUuid(),
  reason: z.string().trim().max(300).optional(),
}).strict();

export class TransferTableDto extends createZodDto(TransferTableSchema) {}

export const MergeTablesSchema = z.object({
  secondaryTableIds: z.array(pgUuid()).min(1).max(10),
  reason: z.string().trim().max(300).optional(),
}).strict();

export class MergeTablesDto extends createZodDto(MergeTablesSchema) {}

export const UnmergeTablesSchema = z.object({
  secondaryTableIds: z.array(pgUuid()).min(1).max(10).optional(),
  reason: z.string().trim().max(300).optional(),
}).strict();

export class UnmergeTablesDto extends createZodDto(UnmergeTablesSchema) {}

export const CleanTableSchema = z
  .object({
    forceWriteOff: z.boolean().optional(),
    force_write_off: z.boolean().optional(),
    writeOffReason: z.string().trim().max(300).optional(),
    write_off_reason: z.string().trim().max(300).optional(),
  })
  .strict()
  .optional()
  .default({});

export class CleanTableDto extends createZodDto(CleanTableSchema) {}

// ─── Parse helpers ────────────────────────────────────────────────────────────

export const parseCreateTableDto = (input: unknown) =>
  CreateTableSchema.parse(input);
