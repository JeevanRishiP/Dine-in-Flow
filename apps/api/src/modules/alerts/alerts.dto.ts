import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { OperationalAlertSeverity, OperationalAlertType } from '@dineflow/contracts';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const AlertWindowSchema = z.enum(['TODAY', 'SHIFT', 'WEEK']);

export const RedFlagsQuerySchema = z
  .object({
    outlet_id: pgUuid(),
    window: AlertWindowSchema.optional().default('SHIFT'),
    include_resolved: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional()
      .transform((v) => v === true || v === 'true'),
  })
  .strict();

export class RedFlagsQueryDto extends createZodDto(RedFlagsQuerySchema) {}

export const ThresholdsQuerySchema = z
  .object({
    outlet_id: pgUuid(),
  })
  .strict();

export class ThresholdsQueryDto extends createZodDto(ThresholdsQuerySchema) {}

export const AcknowledgeAlertSchema = z
  .object({
    outletId: pgUuid(),
    alertKey: z.string().trim().min(3).max(200),
    alertType: z.enum([
      OperationalAlertType.UNSTARTED_KOT,
      OperationalAlertType.PREP_SLA_BREACH,
      OperationalAlertType.POST_FIRE_VOID,
      OperationalAlertType.VOID_SPIKE,
      OperationalAlertType.PROLONGED_OCCUPANCY,
      OperationalAlertType.UNCLOSED_BILL,
    ]),
    severity: z.enum([
      OperationalAlertSeverity.WARNING,
      OperationalAlertSeverity.CRITICAL,
    ]),
    status: z.enum(['ACKNOWLEDGED', 'RESOLVED']),
    notes: z.string().trim().max(500).optional(),
    snapshot: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export class AcknowledgeAlertDto extends createZodDto(AcknowledgeAlertSchema) {}

export const UpdateThresholdsSchema = z
  .object({
    outletId: pgUuid(),
    unstartedKotMinutes: z.number().int().min(1).max(120).optional(),
    prepSlaBreachMultiplierBps: z.number().int().min(5000).max(30000).optional(),
    postFireVoidSpikeCount: z.number().int().min(1).max(100).optional(),
    postFireVoidValueSpikePaise: z.number().int().min(0).max(100_000_000).optional(),
    prolongedOccupancyMinutes: z.number().int().min(5).max(360).optional(),
    unclosedBillMinutes: z.number().int().min(1).max(180).optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.unstartedKotMinutes !== undefined ||
      v.prepSlaBreachMultiplierBps !== undefined ||
      v.postFireVoidSpikeCount !== undefined ||
      v.postFireVoidValueSpikePaise !== undefined ||
      v.prolongedOccupancyMinutes !== undefined ||
      v.unclosedBillMinutes !== undefined,
    { message: 'At least one threshold field must be provided.' },
  );

export class UpdateThresholdsDto extends createZodDto(UpdateThresholdsSchema) {}
