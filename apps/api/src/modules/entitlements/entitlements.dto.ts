import { FeatureKey } from '@dineflow/contracts';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { pgUuid } from '../../common/utils/zod.utils.js';

const featureKeyEntries = (Object.values(FeatureKey) as FeatureKey[]).map((key) => [
  key,
  z.boolean(),
]);

const nullableFeatureKeyEntries = (Object.values(FeatureKey) as FeatureKey[]).map((key) => [
  key,
  z.boolean().nullable(),
]);

export const PlanFeaturesSchema = z
  .object(Object.fromEntries(featureKeyEntries) as Record<FeatureKey, z.ZodBoolean>)
  .partial()
  .strict();

export const FeatureOverridesPatchSchema = z
  .object(
    Object.fromEntries(nullableFeatureKeyEntries) as Record<
      FeatureKey,
      z.ZodNullable<z.ZodBoolean>
    >,
  )
  .partial()
  .strict();

export const CreatePlanSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(50)
      .regex(/^[A-Z0-9_]+$/, 'Plan code must be uppercase alphanumeric/underscore'),
    name: z.string().trim().min(1).max(100),
    monthlyPricePaise: z.number().int().min(0),
    maxOutlets: z.number().int().positive(),
    maxTablesPerOutlet: z.number().int().positive(),
    maxStaffUsers: z.number().int().positive(),
    features: PlanFeaturesSchema.default({}),
    isActive: z.boolean().optional(),
  })
  .strict();

export const UpdatePlanSchema = CreatePlanSchema.omit({ code: true }).partial().strict();

export const UpdateOrgEntitlementsSchema = z
  .object({
    planId: pgUuid().nullable().optional(),
    featureOverrides: FeatureOverridesPatchSchema.optional(),
    maxOutletsOverride: z.number().int().positive().nullable().optional(),
    maxTablesOverride: z.number().int().positive().nullable().optional(),
    maxStaffOverride: z.number().int().positive().nullable().optional(),
  })
  .strict();

export const PublicOutletConfigQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
  })
  .strict()
  .refine((data) => Boolean(data.outlet_id ?? data.outletId), {
    message: 'outlet_id is required',
  });

export class CreatePlanDto extends createZodDto(CreatePlanSchema) {}
export class UpdatePlanDto extends createZodDto(UpdatePlanSchema) {}
export class UpdateOrgEntitlementsDto extends createZodDto(UpdateOrgEntitlementsSchema) {}
export class PublicOutletConfigQueryDto extends createZodDto(PublicOutletConfigQuerySchema) {}
