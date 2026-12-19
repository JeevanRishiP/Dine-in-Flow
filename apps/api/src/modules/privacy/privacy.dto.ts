import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const CustomerAnonymizeSchema = z
  .object({
    reason: z.string().max(250).optional(),
  })
  .strict();

export class CustomerAnonymizeDto extends createZodDto(CustomerAnonymizeSchema) {}

export const StaffAnonymizeSchema = z
  .object({
    customerId: pgUuid(),
    reason: z.string().min(5).max(250),
  })
  .strict();

export class StaffAnonymizeDto extends createZodDto(StaffAnonymizeSchema) {}

export const StaffExportSchema = z
  .object({
    customerId: pgUuid(),
  })
  .strict();

export class StaffExportDto extends createZodDto(StaffExportSchema) {}
