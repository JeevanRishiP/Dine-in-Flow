import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { CashDrawerMovementType } from '@dineflow/contracts';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const ActiveShiftQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
  })
  .strict();

export const OpenShiftSchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    opening_float_paise: z.number().int().min(0).optional(),
    openingFloatPaise: z.number().int().min(0).optional(),
    notes: z.string().trim().max(400).nullable().optional(),
  })
  .strict()
  .refine(
    (d) => typeof (d.openingFloatPaise ?? d.opening_float_paise) === 'number',
    { message: 'openingFloatPaise is required and must be a non-negative integer.' },
  );

export const RecordDrawerMovementSchema = z
  .object({
    movement_type: z.nativeEnum(CashDrawerMovementType).optional(),
    movementType: z.nativeEnum(CashDrawerMovementType).optional(),
    amount_paise: z.number().int().positive().optional(),
    amountPaise: z.number().int().positive().optional(),
    reason: z.string().trim().min(3, 'Reason must be at least 3 characters.').max(240),
  })
  .strict()
  .refine((d) => Boolean(d.movementType ?? d.movement_type), {
    message: 'movementType is required.',
  })
  .refine((d) => typeof (d.amountPaise ?? d.amount_paise) === 'number', {
    message: 'amountPaise is required and must be positive.',
  });

export const CloseShiftSchema = z
  .object({
    counted_cash_paise: z.number().int().min(0).optional(),
    countedCashPaise: z.number().int().min(0).optional(),
    denomination_breakdown: z.record(z.string(), z.number().int().min(0)).nullable().optional(),
    denominationBreakdown: z.record(z.string(), z.number().int().min(0)).nullable().optional(),
    notes: z.string().trim().max(400).nullable().optional(),
  })
  .strict()
  .refine((d) => typeof (d.countedCashPaise ?? d.counted_cash_paise) === 'number', {
    message: 'countedCashPaise is required and must be >= 0.',
  });

export const ListShiftsQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    from: z.string().trim().max(40).optional(),
    to: z.string().trim().max(40).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const DailyZReportQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
      .optional(),
  })
  .strict();

export class ActiveShiftQueryDto extends createZodDto(ActiveShiftQuerySchema) {}
export class OpenShiftDto extends createZodDto(OpenShiftSchema) {}
export class RecordDrawerMovementDto extends createZodDto(RecordDrawerMovementSchema) {}
export class CloseShiftDto extends createZodDto(CloseShiftSchema) {}
export class ListShiftsQueryDto extends createZodDto(ListShiftsQuerySchema) {}
export class DailyZReportQueryDto extends createZodDto(DailyZReportQuerySchema) {}
