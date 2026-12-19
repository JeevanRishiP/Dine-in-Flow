import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { pgUuid } from '../../common/utils/zod.utils.js';

// ─── Order Item (line in a cart/order) ───────────────────────────────────────

const OrderModifierSchema = z.object({
  modifier_id: pgUuid(),
  // NOTE: name + price are intentionally NOT accepted from the client.
  // The server derives them from the DB. This prevents price tampering (AGENTS §2 rule 2).
}).strict();

const ComboSelectionPlateSchema = z.object({
  portion: z.enum(['FULL', 'HALF']).optional().default('FULL'),
  modifier_ids: z.array(pgUuid()).max(30).default([]),
  notes: z.string().max(300).optional(),
  diner_profile_id: pgUuid().optional().nullable(),
  diner_label: z.string().max(100).optional(),
  target_table_id: pgUuid().optional().nullable(),
}).strict();

const ComboComponentSelectionSchema = z.object({
  component_item_id: pgUuid(),
  quantity: z.number().int().min(0).max(50),
  portion: z.enum(['FULL', 'HALF']).optional().default('FULL'),
  modifier_ids: z.array(pgUuid()).max(30).default([]),
  target_table_id: pgUuid().optional().nullable(),
  plates: z.array(ComboSelectionPlateSchema).max(50).optional(),
}).strict();

const OrderLineSchema = z.object({
  menu_item_id: pgUuid(),
  quantity: z.number().int().min(1).max(100),
  modifiers: z.array(OrderModifierSchema).max(30).default([]),
  portion: z.enum(['FULL', 'HALF']).optional().default('FULL'),
  notes: z.string().max(2000).optional(),
  target_table_id: pgUuid().optional(),
  diner_id: z.string().optional(),
  diner_label: z.string().max(100).optional(),
  diner_profile_id: pgUuid().optional().nullable(),
  serve_timing: z.enum(['IMMEDIATE', 'SERVE_LATER']).optional(),
  serveTiming: z.enum(['IMMEDIATE', 'SERVE_LATER']).optional(),
  combo_selections: z.array(ComboComponentSelectionSchema).max(30).optional(),
  comboSelections: z.array(ComboComponentSelectionSchema).max(30).optional(),
}).strict();

// ─── Quote Order ──────────────────────────────────────────────────────────────

/**
 * QuoteOrderSchema — client requests a server-computed price quote.
 * The server returns an OrderQuote including a `price_fingerprint`.
 * The client must include this fingerprint in the subsequent POST /orders.
 * If prices have changed between quote and order, server returns 409 PRICE_CHANGED
 * with a fresh quote so the customer can confirm before proceeding.
 */
export const QuoteOrderSchema = z.object({
  session_id: pgUuid(),
  items: z.array(OrderLineSchema).min(1).max(50),
  tip_paise: z.number().int().min(0).optional().default(0),
}).strict();

export class QuoteOrderDto extends createZodDto(QuoteOrderSchema) {}

// ─── Place Order ──────────────────────────────────────────────────────────────

/**
 * PlaceOrderSchema — customer or waiter submits an order.
 *
 * SECURITY (AGENTS §2 rule 2):
 *   - Prices are NEVER trusted from the client — all pricing is derived
 *     server-side from the database at the time of placement.
 *   - session_id must belong to an OPEN session in the caller's org.
 *   - idempotency_key enforces exactly-once semantics (AGENTS §2 rule 8).
 *   - price_fingerprint: if the server-computed fingerprint differs from the
 *     client-sent one, the server returns HTTP 409 PRICE_CHANGED with a fresh
 *     quote so the customer can confirm before proceeding.
 */
export const PlaceOrderSchema = z.object({
  session_id: pgUuid(),
  idempotency_key: pgUuid(),    // client generates a v4 UUID
  items: z.array(OrderLineSchema).min(1).max(50),
  /** Fingerprint from the last /quote response — detects stale prices */
  price_fingerprint: z.string().optional(),
  tip_paise: z.number().int().min(0).optional().default(0),
  notes: z.string().max(1000).optional(),
  order_type: z.enum(['DINE_IN', 'PRE_BOOK_DINE_IN', 'TAKEAWAY']).optional().default('DINE_IN'),
  scheduled_for: z.string().datetime().optional().nullable(),
  guest_count: z.number().int().min(1).max(100).optional().nullable(),
  reservation_id: pgUuid().optional().nullable(),
  diner_id: z.string().optional(),
  diner_label: z.string().max(100).optional(),
  guest_name: z.string().trim().min(1).max(40).optional(),
  guestName: z.string().trim().min(1).max(40).optional(),
  diner_profile_id: pgUuid().optional().nullable(),
  save_preferences_to_profile: z.boolean().optional(),
  savePreferencesToProfile: z.boolean().optional(),
}).strict();

export class PlaceOrderDto extends createZodDto(PlaceOrderSchema) {}

// ─── Update Order Status (staff) ─────────────────────────────────────────────

export const UpdateOrderStatusSchema = z.object({
  status: z.enum(['CONFIRMED', 'PREPARING', 'READY', 'SERVED', 'BILLED', 'COMPLETED', 'CANCELLED']),
  reason: z.string().max(500).optional(),  // required for CANCELLED
}).strict().refine(
  (d) => d.status !== 'CANCELLED' || d.reason !== undefined,
  { message: 'reason is required when cancelling an order', path: ['reason'] },
);

export class UpdateOrderStatusDto extends createZodDto(UpdateOrderStatusSchema) {}

// ─── Update Item Status (KDS) ─────────────────────────────────────────────────

export const UpdateItemStatusSchema = z.object({
  status: z.enum(['CONFIRMED', 'PREPARING', 'READY', 'SERVED', 'CANCELLED']),
}).strict();

export class UpdateItemStatusDto extends createZodDto(UpdateItemStatusSchema) {}

// ─── Reassign Per-Plate Table (Customer) ──────────────────────────────────────

export const ReassignItemTableSchema = z
  .object({
    target_table_id: pgUuid().optional(),
    target_table_number: z.string().trim().min(1).max(20).regex(/^(?:T)?0*[0-9]{1,4}$/i, {
      message: 'Enter a numeric table number (digits only).',
    }).optional(),
    plate_index: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .refine((d) => Boolean(d.target_table_id || d.target_table_number), {
    message: 'target_table_id or target_table_number is required',
  });

export class ReassignItemTableDto extends createZodDto(ReassignItemTableSchema) {}

// ─── Release Item Hold (Customer Serve Later -> Kitchen Now) ─────────────────

export const ReleaseHoldSchema = z
  .object({
    plate_keys: z.array(z.string().min(1).max(120)).max(100).optional(),
    item_id: pgUuid().optional(),
    itemId: pgUuid().optional(),
  })
  .strict();

export class ReleaseHoldDto extends createZodDto(ReleaseHoldSchema) {}

// ─── Query ────────────────────────────────────────────────────────────────────

export const OrderQuerySchema = z.object({
  outlet_id: pgUuid().optional(),
  status: z.enum([
    'AWAITING_PAYMENT',
    'PENDING',
    'CONFIRMED',
    'PREPARING',
    'READY',
    'SERVED',
    'BILLED',
    'COMPLETED',
    'CANCELLED',
    'PAYMENT_FAILED',
    'PAYMENT_CANCELLED',
    'PAYMENT_EXPIRED',
  ]).optional(),
  session_id: pgUuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

export class OrderQueryDto extends createZodDto(OrderQuerySchema) {}

// ─── Check Availability (Reservations) ────────────────────────────────────────

export const CheckAvailabilitySchema = z.object({
  outlet_id: pgUuid().optional(),
  outletId: pgUuid().optional(),
  guest_count: z.coerce.number().int().min(1).max(100).optional(),
  guestCount: z.coerce.number().int().min(1).max(100).optional(),
  reserved_for: z.string().optional(),
  reservedFor: z.string().optional(),
  duration_minutes: z.coerce.number().int().min(15).max(360).optional(),
  durationMinutes: z.coerce.number().int().min(15).max(360).optional(),
}).strict().transform((d) => {
  const outlet_id = d.outlet_id ?? d.outletId;
  const guest_count = d.guest_count ?? d.guestCount;
  const reserved_for = d.reserved_for ?? d.reservedFor;
  const duration_minutes = d.duration_minutes ?? d.durationMinutes ?? 90;

  if (!outlet_id) throw new Error('outlet_id is required');
  if (!guest_count) throw new Error('guest_count is required');
  if (!reserved_for) throw new Error('reserved_for is required');

  return { outlet_id, guest_count, reserved_for, duration_minutes };
});

export class CheckAvailabilityDto extends createZodDto(CheckAvailabilitySchema) {}

// ─── Create Table Reservation ────────────────────────────────────────────────

export const CreateReservationSchema = z.object({
  outlet_id: pgUuid().optional(),
  outletId: pgUuid().optional(),
  guest_count: z.coerce.number().int().min(1).max(100).optional(),
  guestCount: z.coerce.number().int().min(1).max(100).optional(),
  reserved_for: z.string().optional(),
  reservedFor: z.string().optional(),
  duration_minutes: z.coerce.number().int().min(15).max(360).optional(),
  durationMinutes: z.coerce.number().int().min(15).max(360).optional(),
  table_ids: z.array(pgUuid()).max(50).optional(),
  customer_name: z.string().max(100).optional(),
  customer_phone: z.string().max(20).optional(),
}).strict().transform((d) => {
  const outlet_id = d.outlet_id ?? d.outletId;
  const guest_count = d.guest_count ?? d.guestCount;
  const reserved_for = d.reserved_for ?? d.reservedFor;
  const duration_minutes = d.duration_minutes ?? d.durationMinutes ?? 90;

  if (!outlet_id) throw new Error('outlet_id is required');
  if (!guest_count) throw new Error('guest_count is required');
  if (!reserved_for) throw new Error('reserved_for is required');

  return {
    outlet_id,
    guest_count,
    reserved_for,
    duration_minutes,
    table_ids: d.table_ids,
    customer_name: d.customer_name,
    customer_phone: d.customer_phone,
  };
});

export class CreateReservationDto extends createZodDto(CreateReservationSchema) {}

// ─── Snooze Serve-Later Prompt ───────────────────────────────────────────────

export const SnoozeServeLaterSchema = z.object({
  minutes: z.coerce.number().int().min(1).max(60).optional().default(10),
}).strict();

export class SnoozeServeLaterDto extends createZodDto(SnoozeServeLaterSchema) {}

export const RequestBillSchema = z.object({
  notes: z.string().trim().max(300).optional(),
}).strict();

export class RequestBillDto extends createZodDto(RequestBillSchema) {}

// ─── KDS Recall & Post-Fire Void ─────────────────────────────────────────────

export const RecallItemSchema = z.object({
  reason: z.string().trim().max(300).optional(),
}).strict();

export class RecallItemDto extends createZodDto(RecallItemSchema) {}

export const VoidItemSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'Void reason must be at least 5 characters.')
    .max(300),
}).strict();

export class VoidItemDto extends createZodDto(VoidItemSchema) {}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export const parsePlaceOrderDto = (input: unknown) => PlaceOrderSchema.parse(input);
