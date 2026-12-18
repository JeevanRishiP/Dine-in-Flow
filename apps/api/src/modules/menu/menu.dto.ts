import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { PREFERENCE_KEYS } from '@dineflow/contracts';
import { pgUuid } from '../../common/utils/zod.utils.js';

// ─── Shared ───────────────────────────────────────────────────────────────────

const I18nField = z.record(z.string(), z.string()).default({});

const VegType = z.enum(['VEG', 'NON_VEG', 'EGG', 'VEGAN']);

// ─── Category DTOs ────────────────────────────────────────────────────────────

export const CreateCategorySchema = z.object({
  name: z.string().min(1).max(100),
  name_i18n: I18nField.optional(),
  outlet_id: pgUuid().optional(),
  sort_order: z.number().int().min(0).default(0),
  is_active: z.boolean().optional(),
  gst_rate_bps: z.number().int().min(0).max(2800).nullable().optional(),
  gstRateBps: z.number().int().min(0).max(2800).nullable().optional(),
}).strict();

export const UpdateCategorySchema = CreateCategorySchema.partial().strict();

export class CreateCategoryDto extends createZodDto(CreateCategorySchema) {}
export class UpdateCategoryDto extends createZodDto(UpdateCategorySchema) {}

// ─── Item DTOs ────────────────────────────────────────────────────────────────

const SafeImageUrl = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (val) =>
      val.startsWith('/api/v1/public/menu/photos/') ||
      val.startsWith('https://') ||
      val.startsWith('http://localhost:') ||
      val.startsWith('http://127.0.0.1:'),
    { message: 'Photo URL must be an https:// URL or an uploaded menu photo path.' },
  );

export const ComboComponentInputSchema = z.object({
  component_item_id: pgUuid(),
  default_quantity: z.number().int().min(1).max(20).default(1),
  is_removable: z.boolean().default(true),
  allow_extra_quantity: z.boolean().default(true),
  allow_size_change: z.boolean().default(true),
  sort_order: z.number().int().min(0).default(0),
}).strict();

export const SetComboComponentsSchema = z.object({
  outlet_id: pgUuid().optional(),
  components: z.array(ComboComponentInputSchema).max(30),
}).strict();

export const CreateMenuItemSchema = z.object({
  name: z.string().min(1).max(200),
  name_i18n: I18nField.optional(),
  description_i18n: I18nField.optional(),
  category_id: pgUuid(),
  outlet_id: pgUuid().optional(),
  price_paise: z.number().int().positive(),      // MUST be positive integer paise — AGENTS §2 rule 1
  veg_type: VegType.default('VEG'),
  allergens: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
  is_available: z.boolean().default(true),
  is_active: z.boolean().optional(),
  sort_order: z.number().int().min(0).default(0),
  prep_time_min: z.number().int().min(0).nullable().optional(),
  calories: z.number().int().min(0).nullable().optional(),
  spice_level: z.number().int().min(0).max(5).default(0),
  rating: z.number().min(1).max(5).default(4.8),
  orders_count: z.number().int().min(0).default(0),
  allow_half_portion: z.boolean().default(false),
  half_price_paise: z.number().int().positive().nullable().optional(),
  image_url: SafeImageUrl.nullable().optional(),
  is_combo: z.boolean().default(false),
  combo_discount_bps: z.number().int().min(0).max(10000).default(1000),
  combo_components: z.array(ComboComponentInputSchema).max(30).optional(),
  station_id: pgUuid().nullable().optional(),
  stationId: pgUuid().nullable().optional(),
  gst_rate_bps: z.number().int().min(0).max(2800).nullable().optional(),
  gstRateBps: z.number().int().min(0).max(2800).nullable().optional(),
  default_serve_timing: z.enum(['IMMEDIATE', 'SERVE_LATER']).optional(),
  defaultServeTiming: z.enum(['IMMEDIATE', 'SERVE_LATER']).optional(),
}).strict();

export const UpdateMenuItemSchema = CreateMenuItemSchema.partial().strict();

export const UploadMenuPhotoSchema = z.object({
  data_url: z.string().trim().min(20).max(10_000_000),
}).strict();

export const ALLOWED_UPLOAD_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
] as const;

export const CreateMediaUploadUrlSchema = z.object({
  media_type: z.enum(['IMAGE', 'VIDEO']),
  content_type: z.enum(ALLOWED_UPLOAD_CONTENT_TYPES),
}).strict().refine(
  (d) =>
    (d.media_type === 'IMAGE' && d.content_type.startsWith('image/')) ||
    (d.media_type === 'VIDEO' && d.content_type.startsWith('video/')),
  { message: 'content_type must match media_type and never use SVG/active content', path: ['content_type'] },
);

export const StockUpdateSchema = z.object({
  is_available: z.boolean(),
}).strict();

export class CreateMenuItemDto extends createZodDto(CreateMenuItemSchema) {}
export class UpdateMenuItemDto extends createZodDto(UpdateMenuItemSchema) {}
export class SetComboComponentsDto extends createZodDto(SetComboComponentsSchema) {}
export class UploadMenuPhotoDto extends createZodDto(UploadMenuPhotoSchema) {}
export class CreateMediaUploadUrlDto extends createZodDto(CreateMediaUploadUrlSchema) {}
export class StockUpdateDto extends createZodDto(StockUpdateSchema) {}

// ─── Modifier Group DTOs ──────────────────────────────────────────────────────

export const PreferenceKeyEnum = z.enum(PREFERENCE_KEYS);

export const CreateModifierGroupSchema = z.object({
  outlet_id: pgUuid().optional(),
  name: z.string().min(1).max(100),
  name_i18n: I18nField.optional(),
  selection_type: z.enum(['SINGLE', 'MULTIPLE', 'MULTI']).default('SINGLE'),
  min_selections: z.number().int().min(0).optional(),
  max_selections: z.number().int().min(1).optional(),
  min_select: z.number().int().min(0).optional(),
  max_select: z.number().int().min(1).optional(),
  is_required: z.boolean().default(false),
  sort_order: z.number().int().min(0).default(0),
  is_active: z.boolean().default(true),
  preference_key: PreferenceKeyEnum.nullable().optional(),
}).strict().refine(
  (d) => {
    const min = d.min_select ?? d.min_selections ?? 0;
    const max = d.max_select ?? d.max_selections ?? 1;
    return max >= min;
  },
  { message: 'max_selections must be >= min_selections', path: ['max_selections'] },
);

export const UpdateModifierGroupSchema = z.object({
  outlet_id: pgUuid().nullable().optional(),
  name: z.string().min(1).max(100).optional(),
  name_i18n: I18nField.optional(),
  selection_type: z.enum(['SINGLE', 'MULTIPLE', 'MULTI']).optional(),
  min_selections: z.number().int().min(0).optional(),
  max_selections: z.number().int().min(1).optional(),
  min_select: z.number().int().min(0).optional(),
  max_select: z.number().int().min(1).optional(),
  is_required: z.boolean().optional(),
  sort_order: z.number().int().min(0).optional(),
  is_active: z.boolean().optional(),
  preference_key: PreferenceKeyEnum.nullable().optional(),
}).strict();

export const CreateModifierSchema = z.object({
  group_id: pgUuid(),
  name: z.string().min(1).max(100),
  name_i18n: I18nField.optional(),
  price_paise: z.number().int().min(0).default(0),
  is_default: z.boolean().default(false),
  is_available: z.boolean().default(true),
  sort_order: z.number().int().min(0).default(0),
  preference_value: z.string().trim().min(1).max(100).nullable().optional(),
}).strict();

export const UpdateModifierSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  name_i18n: I18nField.optional(),
  price_paise: z.number().int().min(0).optional(),
  is_default: z.boolean().optional(),
  is_available: z.boolean().optional(),
  sort_order: z.number().int().min(0).optional(),
  preference_value: z.string().trim().min(1).max(100).nullable().optional(),
}).strict();

export const ModifierGroupQuerySchema = z.object({
  outlet_id: pgUuid().optional(),
}).strict();

export class CreateModifierGroupDto extends createZodDto(CreateModifierGroupSchema) {}
export class UpdateModifierGroupDto extends createZodDto(UpdateModifierGroupSchema) {}
export class CreateModifierDto extends createZodDto(CreateModifierSchema) {}
export class UpdateModifierDto extends createZodDto(UpdateModifierSchema) {}
export class ModifierGroupQueryDto extends createZodDto(ModifierGroupQuerySchema) {}

// ─── Query DTOs ───────────────────────────────────────────────────────────────

export const MenuQuerySchema = z.object({
  outlet_id: pgUuid().optional(),
  veg_only: z.coerce.boolean().optional(),
  q: z.string().max(100).optional(),
  category_id: pgUuid().optional(),
}).strict();

export class MenuQueryDto extends createZodDto(MenuQuerySchema) {}

// ─── Kitchen Station DTOs ─────────────────────────────────────────────────────

const HexColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'color_hex must be a 6-digit hex color (e.g. #38bdf8)');

export const CreateKitchenStationSchema = z.object({
  outlet_id: pgUuid().optional(),
  outletId: pgUuid().optional(),
  name: z.string().trim().min(1).max(80),
  code: z.string().trim().min(1).max(32),
  color_hex: HexColorSchema.optional(),
  colorHex: HexColorSchema.optional(),
  sort_order: z.number().int().min(0).max(999).optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  is_active: z.boolean().optional(),
  isActive: z.boolean().optional(),
}).strict();

export const UpdateKitchenStationSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  code: z.string().trim().min(1).max(32).optional(),
  color_hex: HexColorSchema.optional(),
  colorHex: HexColorSchema.optional(),
  sort_order: z.number().int().min(0).max(999).optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  is_active: z.boolean().optional(),
  isActive: z.boolean().optional(),
}).strict();

export const KitchenStationsQuerySchema = z.object({
  outlet_id: pgUuid().optional(),
  include_inactive: z.coerce.boolean().optional(),
}).strict();

export class CreateKitchenStationDto extends createZodDto(CreateKitchenStationSchema) {}
export class UpdateKitchenStationDto extends createZodDto(UpdateKitchenStationSchema) {}
export class KitchenStationsQueryDto extends createZodDto(KitchenStationsQuerySchema) {}

// ─── Parse helpers (used by tests and services) ─────────────────────────────

export const parseCreateCategoryDto = (input: unknown) =>
  CreateCategorySchema.parse(input);

export const parseCreateMenuItemDto = (input: unknown) =>
  CreateMenuItemSchema.parse(input);

export const parseCreateModifierGroupDto = (input: unknown) =>
  CreateModifierGroupSchema.parse(input);

