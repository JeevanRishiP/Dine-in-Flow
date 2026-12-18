import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { BillSplitStrategy, PaymentTenderMethod } from '@dineflow/contracts';
import { pgUuid } from '../../common/utils/zod.utils.js';

const PAYMENT_METHODS = [
  'UPI', 'UPI_INTENT', 'CARD', 'NETBANKING', 'WALLET',
  'CASH', 'DIRECT_UPI_STAFF', 'PAY_AT_COUNTER',
] as const;

// ─── Create Payment ────────────────────────────────────────────────────────────

/**
 * CreatePaymentSchema
 *
 * SECURITY (AGENTS §2 rule 2):
 *   - amount_paise is intentionally NOT in this schema. The server re-derives
 *     the amount from the order's grand_total. Any client-sent amount is ignored.
 *   - order_id must belong to the authenticated org (enforced via RLS + query).
 *   - idempotency_key prevents duplicate payments on retry.
 */
export const CreatePaymentSchema = z.object({
  order_id:         pgUuid().optional(),
  session_id:       pgUuid().optional(),
  idempotency_key:  pgUuid(),
  method:           z.enum(PAYMENT_METHODS),
  notes:            z.string().max(500).optional(),
  return_url:       z.string().url().optional(),
  customer_phone:   z.string().optional(),
  customer_name:    z.string().max(100).optional(),
}).strict().refine((data) => Boolean(data.order_id || data.session_id), {
  message: 'Either order_id or session_id is required',
});

// Use the class as DTO (NestJS needs the class for DI and Swagger)
export class CreatePaymentDto extends createZodDto(CreatePaymentSchema) {}

// ─── Refund ───────────────────────────────────────────────────────────────────

export const CreateRefundSchema = z.object({
  amount_paise:     z.number().int().positive(),   // integer paise (AGENTS §2 rule 1)
  reason:           z.string().min(1).max(500),
  idempotency_key:  pgUuid(),
}).strict();

export class CreateRefundDto extends createZodDto(CreateRefundSchema) {}

export const ReconcileReturnQuerySchema = z.object({
  orderId:               pgUuid(),
  merchantTransactionId: z.string().trim().min(8).max(128),
}).strict();

export class ReconcileReturnQueryDto extends createZodDto(ReconcileReturnQuerySchema) {}

// ─── Split / Merge & Multi-Tender Counter POS DTOs ───────────────────────────

export const CreateBillSplitsItemGroupSchema = z
  .object({
    label: z.string().trim().min(1).max(60).optional(),
    item_ids: z.array(pgUuid()).min(1).max(200).optional(),
    itemIds: z.array(pgUuid()).min(1).max(200).optional(),
  })
  .strict();

export const CreateBillSplitsSchema = z
  .object({
    strategy: z.nativeEnum(BillSplitStrategy),
    parts_count: z.number().int().min(2).max(20).optional(),
    partsCount: z.number().int().min(2).max(20).optional(),
    custom_amounts_paise: z.array(z.number().int().positive()).min(2).max(20).optional(),
    customAmountsPaise: z.array(z.number().int().positive()).min(2).max(20).optional(),
    item_groups: z.array(CreateBillSplitsItemGroupSchema).min(2).max(20).optional(),
    itemGroups: z.array(CreateBillSplitsItemGroupSchema).min(2).max(20).optional(),
    labels: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  })
  .strict();

export const MergeBillsSchema = z
  .object({
    source_session_ids: z.array(pgUuid()).min(1).max(10).optional(),
    sourceSessionIds: z.array(pgUuid()).min(1).max(10).optional(),
    source_session_id: pgUuid().optional(),
    sourceSessionId: pgUuid().optional(),
  })
  .strict()
  .refine(
    (d) => {
      const list = [
        ...(d.source_session_ids ?? []),
        ...(d.sourceSessionIds ?? []),
        ...(d.source_session_id ? [d.source_session_id] : []),
        ...(d.sourceSessionId ? [d.sourceSessionId] : []),
      ];
      return list.length >= 1;
    },
    { message: 'At least one source session ID is required to merge bills.' },
  );

export const TenderEntrySchema = z
  .object({
    method: z.nativeEnum(PaymentTenderMethod),
    amount_paise: z.number().int().positive().optional(),
    amountPaise: z.number().int().positive().optional(),
    reference_code: z.string().trim().max(120).nullable().optional(),
    referenceCode: z.string().trim().max(120).nullable().optional(),
  })
  .strict()
  .refine((t) => typeof (t.amount_paise ?? t.amountPaise) === 'number', {
    message: 'amount_paise (or amountPaise) is required on every tender.',
  });

export const SettleMultiTenderSchema = z
  .object({
    session_id: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    order_id: pgUuid().optional(),
    orderId: pgUuid().optional(),
    bill_split_id: pgUuid().optional(),
    billSplitId: pgUuid().optional(),
    participant_id: pgUuid().optional(),
    participantId: pgUuid().optional(),
    participant_diner_key: z.string().trim().max(120).optional(),
    participantDinerKey: z.string().trim().max(120).optional(),
    tenders: z.array(TenderEntrySchema).min(1).max(10),
    notes: z.string().trim().max(300).nullable().optional(),
  })
  .strict()
  .refine(
    (d) => Boolean(d.session_id ?? d.sessionId ?? d.order_id ?? d.orderId ?? d.bill_split_id ?? d.billSplitId),
    { message: 'One of sessionId, orderId, or billSplitId is required.' },
  );

export const UpiQrQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    session_id: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    bill_split_id: pgUuid().optional(),
    billSplitId: pgUuid().optional(),
    amount_paise: z.coerce.number().int().positive().optional(),
    amountPaise: z.coerce.number().int().positive().optional(),
    note: z.string().trim().max(80).optional(),
  })
  .strict()
  .refine(
    (q) => Boolean(q.outlet_id ?? q.outletId ?? q.session_id ?? q.sessionId),
    { message: 'outletId or sessionId is required.' },
  );

export class CreateBillSplitsDto extends createZodDto(CreateBillSplitsSchema) {}
export class MergeBillsDto extends createZodDto(MergeBillsSchema) {}
export class SettleMultiTenderDto extends createZodDto(SettleMultiTenderSchema) {}
export class UpiQrQueryDto extends createZodDto(UpiQrQuerySchema) {}
