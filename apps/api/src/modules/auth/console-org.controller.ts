import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { BillingMode, GstMode, GstRegime, Permission, PrebookFireMode, TableSharingMode } from '@dineflow/contracts';
import {
  Require,
  CurrentUser,
  type StaffJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { StaffManagementService } from './staff-management.service.js';

// ─── DTOs ────────────────────────────────────────────────────────────────────

const GstinOptional = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim().toUpperCase()) : v),
  z
    .string()
    .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Invalid 15-character Indian GSTIN')
    .nullable(),
).optional();

const FssaiOptional = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v),
  z
    .string()
    .regex(/^[0-9]{14}$/, 'Invalid 14-digit FSSAI number')
    .nullable(),
).optional();

const UpiVpaOptional = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v),
  z
    .string()
    .regex(/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,64}$/, 'Invalid UPI VPA format')
    .nullable(),
).optional();

const UpiMerchantNameOptional = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v),
  z.string().min(1).max(80).nullable(),
).optional();

export const CreateOutletSchema = z.object({
  name: z.string().trim().min(1).max(100),
  address: z.string().trim().max(300).optional(),
  timezone: z.string().trim().max(50).default('Asia/Kolkata'),
  settings: z.record(z.string(), z.unknown()).default({}),
  billing_mode: z.nativeEnum(BillingMode).optional(),
  billingMode: z.nativeEnum(BillingMode).optional(),
  prebook_fire_mode: z.nativeEnum(PrebookFireMode).optional(),
  prebookFireMode: z.nativeEnum(PrebookFireMode).optional(),
  table_sharing_mode: z.nativeEnum(TableSharingMode).optional(),
  tableSharingMode: z.nativeEnum(TableSharingMode).optional(),
  kitchen_can_mark_served: z.boolean().optional(),
  kitchenCanMarkServed: z.boolean().optional(),
  attention_threshold_minutes: z.number().int().min(5).max(360).optional(),
  attentionThresholdMinutes: z.number().int().min(5).max(360).optional(),
  bill_attention_threshold_minutes: z.number().int().min(1).max(180).optional(),
  billAttentionThresholdMinutes: z.number().int().min(1).max(180).optional(),
  gst_regime: z.nativeEnum(GstRegime).optional(),
  gstRegime: z.nativeEnum(GstRegime).optional(),
  gst_mode: z.nativeEnum(GstMode).optional(),
  gstMode: z.nativeEnum(GstMode).optional(),
  default_gst_rate_bps: z.number().int().min(0).max(2800).optional(),
  defaultGstRateBps: z.number().int().min(0).max(2800).optional(),
  gstin: GstinOptional,
  fssai_number: FssaiOptional,
  fssaiNumber: FssaiOptional,
  upi_vpa: UpiVpaOptional,
  upiVpa: UpiVpaOptional,
  upi_merchant_name: UpiMerchantNameOptional,
  upiMerchantName: UpiMerchantNameOptional,
}).strict();

export const UpdateOutletSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  address: z.string().trim().max(300).optional(),
  timezone: z.string().trim().max(50).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  billing_mode: z.nativeEnum(BillingMode).optional(),
  billingMode: z.nativeEnum(BillingMode).optional(),
  prebook_fire_mode: z.nativeEnum(PrebookFireMode).optional(),
  prebookFireMode: z.nativeEnum(PrebookFireMode).optional(),
  table_sharing_mode: z.nativeEnum(TableSharingMode).optional(),
  tableSharingMode: z.nativeEnum(TableSharingMode).optional(),
  kitchen_can_mark_served: z.boolean().optional(),
  kitchenCanMarkServed: z.boolean().optional(),
  attention_threshold_minutes: z.number().int().min(5).max(360).optional(),
  attentionThresholdMinutes: z.number().int().min(5).max(360).optional(),
  bill_attention_threshold_minutes: z.number().int().min(1).max(180).optional(),
  billAttentionThresholdMinutes: z.number().int().min(1).max(180).optional(),
  gst_regime: z.nativeEnum(GstRegime).optional(),
  gstRegime: z.nativeEnum(GstRegime).optional(),
  gst_mode: z.nativeEnum(GstMode).optional(),
  gstMode: z.nativeEnum(GstMode).optional(),
  default_gst_rate_bps: z.number().int().min(0).max(2800).optional(),
  defaultGstRateBps: z.number().int().min(0).max(2800).optional(),
  gstin: GstinOptional,
  fssai_number: FssaiOptional,
  fssaiNumber: FssaiOptional,
  upi_vpa: UpiVpaOptional,
  upiVpa: UpiVpaOptional,
  upi_merchant_name: UpiMerchantNameOptional,
  upiMerchantName: UpiMerchantNameOptional,
  isActive: z.boolean().optional(),
}).strict();

export const UpdateOrgSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
}).strict();

export class CreateOutletDto extends createZodDto(CreateOutletSchema) {}
export class UpdateOutletDto extends createZodDto(UpdateOutletSchema) {}
export class UpdateOrgDto extends createZodDto(UpdateOrgSchema) {}

/**
 * Console Controller for Outlets and Organization Settings.
 * Reference: ARCH §6, §7, §12
 */
@Controller('console')
export class ConsoleOrgController {
  constructor(private readonly staffManagementService: StaffManagementService) {}

  @Get('outlets')
  @Require(Permission.OUTLET_READ)
  listOutlets(@CurrentUser() user: StaffJwtPayload) {
    return this.staffManagementService.listOutlets(user.org, user.outletId ?? undefined);
  }

  @Post('outlets')
  @Require(Permission.OUTLET_CREATE)
  @HttpCode(HttpStatus.CREATED)
  createOutlet(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreateOutletDto,
  ) {
    return this.staffManagementService.createOutlet(user.org, user.sub, dto);
  }

  @Get('outlets/:id')
  @Require(Permission.OUTLET_READ)
  getOutlet(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.staffManagementService.getOutlet(user.org, id, user.outletId ?? undefined);
  }

  @Patch('outlets/:id')
  @Require(Permission.OUTLET_UPDATE)
  updateOutlet(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateOutletDto,
  ) {
    return this.staffManagementService.updateOutlet(
      user.org,
      user.sub,
      id,
      dto,
      user.role,
      user.outletId ?? undefined,
    );
  }

  @Get('organization')
  @Require(Permission.ORG_READ)
  getOrganization(@CurrentUser() user: StaffJwtPayload) {
    return this.staffManagementService.getOrganization(user.org);
  }

  @Patch('organization')
  @Require(Permission.ORG_UPDATE)
  updateOrganization(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: UpdateOrgDto,
  ) {
    return this.staffManagementService.updateOrganization(user.org, user.sub, dto);
  }
}
