import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import {
  PrinterDeliveryMode,
  PrinterPaperWidth,
  PrinterRole,
  PrintDocumentType,
  PrintJobStatus,
} from '@dineflow/contracts';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const ListPrintersQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    include_inactive: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional(),
  })
  .strict();

export const CreatePrinterProfileSchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    station_id: pgUuid().nullable().optional(),
    stationId: pgUuid().nullable().optional(),
    name: z.string().trim().min(2).max(80),
    role: z.nativeEnum(PrinterRole),
    paper_width: z.nativeEnum(PrinterPaperWidth).optional(),
    paperWidth: z.nativeEnum(PrinterPaperWidth).optional(),
    delivery_mode: z.nativeEnum(PrinterDeliveryMode).optional(),
    deliveryMode: z.nativeEnum(PrinterDeliveryMode).optional(),
    agent_identifier: z.string().trim().max(120).nullable().optional(),
    agentIdentifier: z.string().trim().max(120).nullable().optional(),
    copies: z.number().int().min(1).max(5).optional(),
    open_cash_drawer_on_cash: z.boolean().optional(),
    openCashDrawerOnCash: z.boolean().optional(),
    cut_paper: z.boolean().optional(),
    cutPaper: z.boolean().optional(),
    header_lines: z.array(z.string().trim().max(64)).max(6).optional(),
    headerLines: z.array(z.string().trim().max(64)).max(6).optional(),
    footer_lines: z.array(z.string().trim().max(64)).max(6).optional(),
    footerLines: z.array(z.string().trim().max(64)).max(6).optional(),
    is_default: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    is_active: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const UpdatePrinterProfileSchema = z
  .object({
    station_id: pgUuid().nullable().optional(),
    stationId: pgUuid().nullable().optional(),
    name: z.string().trim().min(2).max(80).optional(),
    role: z.nativeEnum(PrinterRole).optional(),
    paper_width: z.nativeEnum(PrinterPaperWidth).optional(),
    paperWidth: z.nativeEnum(PrinterPaperWidth).optional(),
    delivery_mode: z.nativeEnum(PrinterDeliveryMode).optional(),
    deliveryMode: z.nativeEnum(PrinterDeliveryMode).optional(),
    agent_identifier: z.string().trim().max(120).nullable().optional(),
    agentIdentifier: z.string().trim().max(120).nullable().optional(),
    copies: z.number().int().min(1).max(5).optional(),
    open_cash_drawer_on_cash: z.boolean().optional(),
    openCashDrawerOnCash: z.boolean().optional(),
    cut_paper: z.boolean().optional(),
    cutPaper: z.boolean().optional(),
    header_lines: z.array(z.string().trim().max(64)).max(6).optional(),
    headerLines: z.array(z.string().trim().max(64)).max(6).optional(),
    footer_lines: z.array(z.string().trim().max(64)).max(6).optional(),
    footerLines: z.array(z.string().trim().max(64)).max(6).optional(),
    is_default: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    is_active: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const GenerateReceiptPrintJobSchema = z
  .object({
    order_id: pgUuid().optional(),
    orderId: pgUuid().optional(),
    session_id: pgUuid().optional(),
    sessionId: pgUuid().optional(),
    printer_profile_id: pgUuid().nullable().optional(),
    printerProfileId: pgUuid().nullable().optional(),
    paper_width: z.nativeEnum(PrinterPaperWidth).optional(),
    paperWidth: z.nativeEnum(PrinterPaperWidth).optional(),
    queue_for_bridge: z.boolean().optional(),
    queueForBridge: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) => Boolean(d.orderId ?? d.order_id ?? d.sessionId ?? d.session_id),
    { message: 'Either orderId or sessionId is required.' },
  );

export const GenerateKotPrintJobSchema = z
  .object({
    order_id: pgUuid().optional(),
    orderId: pgUuid().optional(),
    item_id: pgUuid().optional(),
    itemId: pgUuid().optional(),
    station_id: pgUuid().nullable().optional(),
    stationId: pgUuid().nullable().optional(),
    printer_profile_id: pgUuid().nullable().optional(),
    printerProfileId: pgUuid().nullable().optional(),
    paper_width: z.nativeEnum(PrinterPaperWidth).optional(),
    paperWidth: z.nativeEnum(PrinterPaperWidth).optional(),
    queue_for_bridge: z.boolean().optional(),
    queueForBridge: z.boolean().optional(),
  })
  .strict()
  .refine((d) => Boolean(d.orderId ?? d.order_id), {
    message: 'orderId is required.',
  });

export const GenerateZReportPrintJobSchema = z
  .object({
    shift_id: pgUuid().optional(),
    shiftId: pgUuid().optional(),
    printer_profile_id: pgUuid().nullable().optional(),
    printerProfileId: pgUuid().nullable().optional(),
    paper_width: z.nativeEnum(PrinterPaperWidth).optional(),
    paperWidth: z.nativeEnum(PrinterPaperWidth).optional(),
    queue_for_bridge: z.boolean().optional(),
    queueForBridge: z.boolean().optional(),
  })
  .strict()
  .refine((d) => Boolean(d.shiftId ?? d.shift_id), {
    message: 'shiftId is required.',
  });

export const PendingPrintJobsQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    agent_id: z.string().trim().min(1).max(120).optional(),
    agentId: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(25).optional(),
  })
  .strict();

export const ListPrintJobsQuerySchema = z
  .object({
    outlet_id: pgUuid().optional(),
    outletId: pgUuid().optional(),
    document_type: z.nativeEnum(PrintDocumentType).optional(),
    documentType: z.nativeEnum(PrintDocumentType).optional(),
    status: z.nativeEnum(PrintJobStatus).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const AckPrintJobSchema = z
  .object({
    status: z.enum([PrintJobStatus.PRINTED, PrintJobStatus.FAILED]),
    agent_id: z.string().trim().max(120).nullable().optional(),
    agentId: z.string().trim().max(120).nullable().optional(),
    failed_reason: z.string().trim().max(400).nullable().optional(),
    failedReason: z.string().trim().max(400).nullable().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.status !== PrintJobStatus.FAILED ||
      Boolean((d.failedReason ?? d.failed_reason ?? '').trim().length > 0),
    { message: 'failedReason is required when reporting FAILED status.' },
  );

export class ListPrintersQueryDto extends createZodDto(ListPrintersQuerySchema) {}
export class CreatePrinterProfileDto extends createZodDto(CreatePrinterProfileSchema) {}
export class UpdatePrinterProfileDto extends createZodDto(UpdatePrinterProfileSchema) {}
export class GenerateReceiptPrintJobDto extends createZodDto(GenerateReceiptPrintJobSchema) {}
export class GenerateKotPrintJobDto extends createZodDto(GenerateKotPrintJobSchema) {}
export class GenerateZReportPrintJobDto extends createZodDto(GenerateZReportPrintJobSchema) {}
export class PendingPrintJobsQueryDto extends createZodDto(PendingPrintJobsQuerySchema) {}
export class ListPrintJobsQueryDto extends createZodDto(ListPrintJobsQuerySchema) {}
export class AckPrintJobDto extends createZodDto(AckPrintJobSchema) {}
