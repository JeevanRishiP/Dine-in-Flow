import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const SERVICE_CALL_REASONS = [
  'WATER',
  'CUTLERY',
  'NAPKINS',
  'CLEAN_TABLE',
  'ASSISTANCE',
] as const;

export const ServiceCallReasonEnum = z.enum(SERVICE_CALL_REASONS);
export type ServiceCallReason = z.infer<typeof ServiceCallReasonEnum>;

// Legacy display labels retained strictly for backward compatibility with older clients
export const LegacyServiceCallReasonEnum = z.enum([
  'Water',
  'Cutlery / Plates',
  'Extra Cutlery',
  'Napkins',
  'Clean Table',
  'Call Captain',
  'Waiter Assistance',
  'Water Refill',
  'Bill / Payment',
  'Clear Plates',
]);

const AcceptedServiceCallReasonSchema = z.union([
  ServiceCallReasonEnum,
  LegacyServiceCallReasonEnum,
]);

export const CreateServiceCallSchema = z
  .object({
    session_id: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    table_id: pgUuid().optional(),
    tableId: pgUuid().optional(),
    reasons: z.array(AcceptedServiceCallReasonSchema).min(1).max(6).optional(),
    reason: z.string().trim().min(1).max(160).optional(),
    note: z.string().trim().max(160).optional(),
    message: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.session_id && !val.sessionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['session_id'],
        message: 'session_id is required to request table service.',
      });
    }
    const hasReasons = Array.isArray(val.reasons) && val.reasons.some((r) => r.trim().length > 0);
    const hasReason = Boolean(val.reason && val.reason.trim().length > 0);
    const hasNote = Boolean(val.note && val.note.trim().length > 0);
    const hasMessage = Boolean(val.message && val.message.trim().length > 0);
    if (!hasReasons && !hasReason && !hasNote && !hasMessage) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'Select at least one service option or enter a custom note.',
      });
    }
  });

export class CreateServiceCallDto extends createZodDto(CreateServiceCallSchema) {}

export const ServiceCallsQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    status: z.enum(['PENDING', 'ACKNOWLEDGED', 'ACTIVE', 'RESOLVED', 'CANCELLED', 'ALL']).optional(),
  })
  .strict();

export class ServiceCallsQueryDto extends createZodDto(ServiceCallsQuerySchema) {}

export const CustomerServiceCallsQuerySchema = z
  .object({
    session_id: pgUuid().optional(),
    sessionId: pgUuid().optional(),
  })
  .strict();

export class CustomerServiceCallsQueryDto extends createZodDto(CustomerServiceCallsQuerySchema) {}
