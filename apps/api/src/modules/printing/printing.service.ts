import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  ErrorCode,
  PrinterDeliveryMode,
  PrinterPaperWidth,
  PrinterRole,
  PrintDocumentType,
  PrintJobStatus,
} from '@dineflow/contracts';
import { withTenantContextRaw } from '../../db/client.js';
import { domainError } from '../../common/errors/domain-error.js';
import {
  assertStaffOutletAccess,
  resolveScopedOutletId,
} from '../../common/utils/outlet-scope.utils.js';
import { PaymentsService } from '../payments/payments.service.js';
import { ShiftsService } from '../payments/shifts.service.js';
import {
  formatGstReceiptEscPos,
  formatKitchenKotEscPos,
  formatZReportEscPos,
  type GstReceiptPrintData,
  type KitchenKotPrintData,
  type ZReportPrintData,
} from './escpos-formatter.js';
import type {
  AckPrintJobDto,
  CreatePrinterProfileDto,
  GenerateKotPrintJobDto,
  GenerateReceiptPrintJobDto,
  GenerateZReportPrintJobDto,
  ListPrintersQueryDto,
  ListPrintJobsQueryDto,
  PendingPrintJobsQueryDto,
  UpdatePrinterProfileDto,
} from './printing.dto.js';

interface PrinterProfileRow {
  id: string;
  org_id: string;
  outlet_id: string;
  station_id: string | null;
  station_name?: string | null;
  name: string;
  role: PrinterRole;
  paper_width: PrinterPaperWidth;
  delivery_mode: PrinterDeliveryMode;
  agent_identifier: string | null;
  copies: number;
  open_cash_drawer_on_cash: boolean;
  cut_paper: boolean;
  header_lines: string[] | null;
  footer_lines: string[] | null;
  is_default: boolean;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

interface PrintJobRow {
  id: string;
  org_id: string;
  outlet_id: string;
  printer_profile_id: string | null;
  printer_name?: string | null;
  document_type: PrintDocumentType;
  paper_width: PrinterPaperWidth;
  reference_type: string;
  reference_id: string;
  reprint_number: number;
  status: PrintJobStatus;
  escpos_base64: string;
  preview_text: string;
  structured_payload: Record<string, unknown>;
  requested_by_staff_id: string | null;
  claimed_by_agent: string | null;
  claimed_at: Date | null;
  printed_at: Date | null;
  failed_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface FormattedPrinterProfile {
  id: string;
  orgId: string;
  outletId: string;
  stationId: string | null;
  stationName: string | null;
  name: string;
  role: PrinterRole;
  paperWidth: PrinterPaperWidth;
  deliveryMode: PrinterDeliveryMode;
  agentIdentifier: string | null;
  copies: number;
  openCashDrawerOnCash: boolean;
  cutPaper: boolean;
  headerLines: string[];
  footerLines: string[];
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FormattedPrintJob {
  id: string;
  orgId: string;
  outletId: string;
  printerProfileId: string | null;
  printerName: string | null;
  documentType: PrintDocumentType;
  paperWidth: PrinterPaperWidth;
  referenceType: string;
  referenceId: string;
  reprintNumber: number;
  status: PrintJobStatus;
  escposBase64: string;
  previewText: string;
  structuredPayload: Record<string, unknown>;
  requestedByStaffId: string | null;
  claimedByAgent: string | null;
  claimedAt: string | null;
  printedAt: string | null;
  failedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

@Injectable()
export class PrintingService {
  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly shiftsService: ShiftsService,
  ) {}

  private toValidUuidOrNull(value: string | null | undefined): string | null {
    if (!value) return null;
    return PrintingService.UUID_RE.test(value) ? value : null;
  }

  private formatPrinter(row: PrinterProfileRow): FormattedPrinterProfile {
    return {
      id: row.id,
      orgId: row.org_id,
      outletId: row.outlet_id,
      stationId: row.station_id,
      stationName: row.station_name ?? null,
      name: row.name,
      role: row.role,
      paperWidth: row.paper_width,
      deliveryMode: row.delivery_mode,
      agentIdentifier: row.agent_identifier,
      copies: Number(row.copies ?? 1),
      openCashDrawerOnCash: Boolean(row.open_cash_drawer_on_cash),
      cutPaper: row.cut_paper !== false,
      headerLines: Array.isArray(row.header_lines) ? row.header_lines : [],
      footerLines: Array.isArray(row.footer_lines) ? row.footer_lines : [],
      isDefault: Boolean(row.is_default),
      isActive: Boolean(row.is_active),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private formatPrintJob(row: PrintJobRow): FormattedPrintJob {
    return {
      id: row.id,
      orgId: row.org_id,
      outletId: row.outlet_id,
      printerProfileId: row.printer_profile_id,
      printerName: row.printer_name ?? null,
      documentType: row.document_type,
      paperWidth: row.paper_width,
      referenceType: row.reference_type,
      referenceId: row.reference_id,
      reprintNumber: Number(row.reprint_number ?? 0),
      status: row.status,
      escposBase64: row.escpos_base64,
      previewText: row.preview_text,
      structuredPayload:
        row.structured_payload && typeof row.structured_payload === 'object'
          ? row.structured_payload
          : {},
      requestedByStaffId: row.requested_by_staff_id,
      claimedByAgent: row.claimed_by_agent,
      claimedAt: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
      printedAt: row.printed_at ? new Date(row.printed_at).toISOString() : null,
      failedReason: row.failed_reason,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private async resolveOutletMetaInTx(
    db: PoolClient,
    orgId: string,
    requestedOutletId?: string | null,
    staffOutletId?: string | null,
  ) {
    const scopedOutletId = resolveScopedOutletId(staffOutletId ?? undefined, requestedOutletId);
    const { rows } = await db.query<{
      id: string;
      name: string;
      address: string | null;
      timezone: string;
      gst_regime: string;
      gst_mode: string;
      gstin: string | null;
      fssai_number: string | null;
      org_name: string;
    }>(
      scopedOutletId
        ? `SELECT ou.id, ou.name, ou.address, ou.timezone, ou.gst_regime, ou.gst_mode,
                  ou.gstin, ou.fssai_number, o.name AS org_name
           FROM outlets ou
           JOIN organizations o ON o.id = ou.org_id
           WHERE ou.org_id = $1 AND ou.id = $2
           LIMIT 1`
        : `SELECT ou.id, ou.name, ou.address, ou.timezone, ou.gst_regime, ou.gst_mode,
                  ou.gstin, ou.fssai_number, o.name AS org_name
           FROM outlets ou
           JOIN organizations o ON o.id = ou.org_id
           WHERE ou.org_id = $1 AND ou.is_active = true
           ORDER BY ou.created_at ASC
           LIMIT 1`,
      scopedOutletId ? [orgId, scopedOutletId] : [orgId],
    );

    const row = rows[0];
    if (!row) {
      throw domainError(ErrorCode.OUTLET_NOT_FOUND, 'Outlet not found for organization.', 404);
    }
    return row;
  }

  private async resolvePrinterInTx(
    db: PoolClient,
    orgId: string,
    outletId: string,
    role: PrinterRole,
    explicitPrinterId?: string | null,
    stationId?: string | null,
  ): Promise<FormattedPrinterProfile | null> {
    if (explicitPrinterId) {
      const { rows } = await db.query<PrinterProfileRow>(
        `SELECT pp.*, ks.name AS station_name
         FROM printer_profiles pp
         LEFT JOIN kitchen_stations ks ON ks.id = pp.station_id AND ks.org_id = pp.org_id
         WHERE pp.id = $1 AND pp.org_id = $2`,
        [explicitPrinterId, orgId],
      );
      const found = rows[0];
      if (!found || found.outlet_id !== outletId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Configured printer profile not found for this outlet.', 404);
      }
      return this.formatPrinter(found);
    }

    if (role === PrinterRole.KITCHEN_STATION && stationId) {
      const { rows } = await db.query<PrinterProfileRow>(
        `SELECT pp.*, ks.name AS station_name
         FROM printer_profiles pp
         LEFT JOIN kitchen_stations ks ON ks.id = pp.station_id AND ks.org_id = pp.org_id
         WHERE pp.org_id = $1
           AND pp.outlet_id = $2
           AND pp.is_active = true
           AND (pp.station_id = $3 OR pp.role = 'EXPO_ALL')
         ORDER BY CASE WHEN pp.station_id = $3 THEN 0 ELSE 1 END, pp.is_default DESC, pp.created_at ASC
         LIMIT 1`,
        [orgId, outletId, stationId],
      );
      if (rows[0]) return this.formatPrinter(rows[0]);
    }

    const { rows } = await db.query<PrinterProfileRow>(
      `SELECT pp.*, ks.name AS station_name
       FROM printer_profiles pp
       LEFT JOIN kitchen_stations ks ON ks.id = pp.station_id AND ks.org_id = pp.org_id
       WHERE pp.org_id = $1
         AND pp.outlet_id = $2
         AND pp.is_active = true
         AND (
           pp.role = $3
           OR ($3 = 'KITCHEN_STATION' AND pp.role = 'EXPO_ALL')
         )
       ORDER BY CASE WHEN pp.role = $3 THEN 0 ELSE 1 END, pp.is_default DESC, pp.created_at ASC
       LIMIT 1`,
      [orgId, outletId, role],
    );
    return rows[0] ? this.formatPrinter(rows[0]) : null;
  }

  private async lookupStaffDisplayNameInTx(
    db: PoolClient,
    orgId: string,
    staffId: string | null,
  ): Promise<string | null> {
    if (!staffId) return null;
    const { rows } = await db.query<{ display_name: string }>(
      `SELECT display_name FROM staff_users WHERE id = $1 AND org_id = $2 LIMIT 1`,
      [staffId, orgId],
    );
    return rows[0]?.display_name ?? null;
  }

  // ─── Printer Profiles CRUD ──────────────────────────────────────────────────

  async listPrinters(
    orgId: string,
    query: ListPrintersQueryDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrinterProfile[]> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const requestedOutletId = query.outletId ?? query.outlet_id;
    const includeInactive =
      query.include_inactive === true || query.include_inactive === 'true';

    return withTenantContextRaw(orgId, async (db) => {
      const scopedOutletId = resolveScopedOutletId(
        staffOutletId ?? undefined,
        requestedOutletId,
      );
      const conditions = ['pp.org_id = $1'];
      const params: unknown[] = [orgId];

      if (scopedOutletId) {
        params.push(scopedOutletId);
        conditions.push(`pp.outlet_id = $${params.length}`);
      }
      if (!includeInactive) {
        conditions.push('pp.is_active = true');
      }

      const { rows } = await db.query<PrinterProfileRow>(
        `SELECT pp.*, ks.name AS station_name
         FROM printer_profiles pp
         LEFT JOIN kitchen_stations ks ON ks.id = pp.station_id AND ks.org_id = pp.org_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY pp.is_default DESC, pp.role ASC, pp.name ASC`,
        params,
      );
      return (rows ?? []).map((r) => this.formatPrinter(r));
    });
  }

  async createPrinter(
    orgId: string,
    actorId: string,
    dto: CreatePrinterProfileDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrinterProfile> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);
    const requestedOutlet = dto.outletId ?? dto.outlet_id;

    return withTenantContextRaw(orgId, async (db) => {
      const outlet = await this.resolveOutletMetaInTx(
        db,
        orgId,
        requestedOutlet,
        staffOutletId,
      );

      const stationId = dto.stationId ?? dto.station_id ?? null;
      if (stationId) {
        const { rows: stRows } = await db.query<{ id: string; outlet_id: string }>(
          `SELECT id, outlet_id FROM kitchen_stations WHERE id = $1 AND org_id = $2`,
          [stationId, orgId],
        );
        if (!stRows[0] || stRows[0].outlet_id !== outlet.id) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'Selected kitchen station does not belong to this outlet.',
            400,
          );
        }
      }

      const isDefault = Boolean(dto.isDefault ?? dto.is_default ?? false);
      if (isDefault) {
        await db.query(
          `UPDATE printer_profiles
           SET is_default = FALSE, updated_at = NOW()
           WHERE org_id = $1 AND outlet_id = $2 AND role = $3 AND is_default = TRUE`,
          [orgId, outlet.id, dto.role],
        );
      }

      const { rows } = await db.query<PrinterProfileRow>(
        `INSERT INTO printer_profiles (
           org_id, outlet_id, station_id, name, role, paper_width, delivery_mode,
           agent_identifier, copies, open_cash_drawer_on_cash, cut_paper,
           header_lines, footer_lines, is_default, is_active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15)
         RETURNING *`,
        [
          orgId,
          outlet.id,
          stationId,
          dto.name.trim(),
          dto.role,
          dto.paperWidth ?? dto.paper_width ?? PrinterPaperWidth.MM_80,
          dto.deliveryMode ?? dto.delivery_mode ?? PrinterDeliveryMode.BROWSER_FALLBACK,
          (dto.agentIdentifier ?? dto.agent_identifier ?? null) || null,
          dto.copies ?? 1,
          Boolean(dto.openCashDrawerOnCash ?? dto.open_cash_drawer_on_cash ?? false),
          dto.cutPaper ?? dto.cut_paper ?? true,
          JSON.stringify(dto.headerLines ?? dto.header_lines ?? []),
          JSON.stringify(dto.footerLines ?? dto.footer_lines ?? []),
          isDefault,
          dto.isActive ?? dto.is_active ?? true,
        ],
      );

      const created = rows[0]!;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'PRINTER_PROFILE_CREATED', 'printer_profile', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          created.id,
          JSON.stringify({
            outletId: outlet.id,
            name: created.name,
            role: created.role,
            paperWidth: created.paper_width,
            deliveryMode: created.delivery_mode,
          }),
        ],
      );

      return this.formatPrinter(created);
    });
  }

  async updatePrinter(
    orgId: string,
    printerId: string,
    actorId: string,
    dto: UpdatePrinterProfileDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrinterProfile> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: existingRows } = await db.query<PrinterProfileRow>(
        `SELECT * FROM printer_profiles WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [printerId, orgId],
      );
      const existing = existingRows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Printer profile not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, existing.outlet_id);

      const nextRole = dto.role ?? existing.role;
      const nextStationId =
        dto.stationId !== undefined
          ? dto.stationId
          : dto.station_id !== undefined
            ? dto.station_id
            : existing.station_id;

      if (nextStationId) {
        const { rows: stRows } = await db.query<{ id: string; outlet_id: string }>(
          `SELECT id, outlet_id FROM kitchen_stations WHERE id = $1 AND org_id = $2`,
          [nextStationId, orgId],
        );
        if (!stRows[0] || stRows[0].outlet_id !== existing.outlet_id) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'Selected kitchen station does not belong to this outlet.',
            400,
          );
        }
      }

      const nextIsDefault = dto.isDefault ?? dto.is_default ?? existing.is_default;
      if (nextIsDefault) {
        await db.query(
          `UPDATE printer_profiles
           SET is_default = FALSE, updated_at = NOW()
           WHERE org_id = $1 AND outlet_id = $2 AND role = $3 AND id != $4 AND is_default = TRUE`,
          [orgId, existing.outlet_id, nextRole, printerId],
        );
      }

      const { rows } = await db.query<PrinterProfileRow>(
        `UPDATE printer_profiles
         SET station_id = $3,
             name = $4,
             role = $5,
             paper_width = $6,
             delivery_mode = $7,
             agent_identifier = $8,
             copies = $9,
             open_cash_drawer_on_cash = $10,
             cut_paper = $11,
             header_lines = $12::jsonb,
             footer_lines = $13::jsonb,
             is_default = $14,
             is_active = $15,
             updated_at = NOW()
         WHERE id = $1 AND org_id = $2
         RETURNING *`,
        [
          printerId,
          orgId,
          nextStationId,
          (dto.name ?? existing.name).trim(),
          nextRole,
          dto.paperWidth ?? dto.paper_width ?? existing.paper_width,
          dto.deliveryMode ?? dto.delivery_mode ?? existing.delivery_mode,
          dto.agentIdentifier !== undefined
            ? dto.agentIdentifier || null
            : dto.agent_identifier !== undefined
              ? dto.agent_identifier || null
              : existing.agent_identifier,
          dto.copies ?? existing.copies,
          dto.openCashDrawerOnCash ??
            dto.open_cash_drawer_on_cash ??
            existing.open_cash_drawer_on_cash,
          dto.cutPaper ?? dto.cut_paper ?? existing.cut_paper,
          JSON.stringify(dto.headerLines ?? dto.header_lines ?? existing.header_lines ?? []),
          JSON.stringify(dto.footerLines ?? dto.footer_lines ?? existing.footer_lines ?? []),
          nextIsDefault,
          dto.isActive ?? dto.is_active ?? existing.is_active,
        ],
      );

      const updated = rows[0]!;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'PRINTER_PROFILE_UPDATED', 'printer_profile', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          updated.id,
          JSON.stringify({
            outletId: updated.outlet_id,
            name: updated.name,
            role: updated.role,
            paperWidth: updated.paper_width,
            deliveryMode: updated.delivery_mode,
            isActive: updated.is_active,
          }),
        ],
      );

      return this.formatPrinter(updated);
    });
  }

  async deletePrinter(
    orgId: string,
    printerId: string,
    actorId: string,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: existingRows } = await db.query<PrinterProfileRow>(
        `SELECT * FROM printer_profiles WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [printerId, orgId],
      );
      const existing = existingRows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Printer profile not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, existing.outlet_id);

      await db.query(
        `DELETE FROM printer_profiles WHERE id = $1 AND org_id = $2`,
        [printerId, orgId],
      );

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'PRINTER_PROFILE_DELETED', 'printer_profile', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          printerId,
          JSON.stringify({ outletId: existing.outlet_id, name: existing.name }),
        ],
      );

      return { deleted: true, id: printerId };
    });
  }

  // ─── Document ESC/POS Print Job Generation ──────────────────────────────────

  async generateReceiptPrintJob(
    orgId: string,
    actorId: string,
    dto: GenerateReceiptPrintJobDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);
    const sessionId = dto.sessionId ?? dto.session_id;
    const orderId = dto.orderId ?? dto.order_id;
    const explicitPrinterId = dto.printerProfileId ?? dto.printer_profile_id ?? null;

    let receiptData: GstReceiptPrintData;
    let outletId: string;
    let referenceType: string;
    let referenceId: string;

    if (sessionId) {
      const bill = await this.paymentsService.getSessionBill(
        orgId,
        sessionId,
        staffOutletId,
      );
      outletId = bill.session.outletId;
      referenceType = 'TABLE_SESSION';
      referenceId = bill.session.id;

      const orderIds = bill.orders.map((o) => o.id);
      const items = bill.orders.flatMap((o) =>
        o.items
          .filter((it) => it.status !== 'CANCELLED')
          .map((it) => ({
            name: it.nameSnapshot,
            quantity: Number(it.quantity),
            unitPricePaise: Number(it.unitPricePaise),
            lineTotalPaise: Number(it.lineTotalPaise),
            gstRateBps: it.gstRateBps,
          })),
      );

      if (items.length === 0) {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'No billable items found in session.', 400);
      }

      const meta = await withTenantContextRaw(orgId, async (db) => {
        const outletMeta = await this.resolveOutletMetaInTx(db, orgId, outletId, staffOutletId);
        const cashierName = await this.lookupStaffDisplayNameInTx(db, orgId, actorUuid);
        const invRows =
          orderIds.length > 0
            ? (
                await db.query<{ invoice_ref: string; issued_at: Date; seller_gstin: string | null }>(
                  `SELECT invoice_ref, issued_at, seller_gstin
                   FROM invoices
                   WHERE org_id = $1 AND order_id = ANY($2::uuid[])
                   ORDER BY issued_at DESC
                   LIMIT 1`,
                  [orgId, orderIds],
                )
              ).rows
            : [];
        const { rows: reprintRows } = await db.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM print_jobs
           WHERE org_id = $1 AND reference_type = $2 AND reference_id = $3 AND document_type = $4`,
          [orgId, referenceType, referenceId, PrintDocumentType.GST_RECEIPT],
        );
        return {
          outletMeta,
          cashierName,
          invoice: invRows[0] ?? null,
          reprintNumber: reprintRows[0]?.cnt ?? 0,
        };
      });

      const hasCashTender =
        bill.tenders.some((t) => t.method === 'CASH') ||
        bill.orders.some(
          (o) =>
            o.paymentMethod === 'CASH_APPROVED' ||
            (o.paymentStatus === 'PAID' && o.paymentMethod === 'CASH'),
        );

      const displayIds = bill.orders.map((o) => o.displayId).filter(Boolean);
      receiptData = {
        outletName: meta.outletMeta.name,
        orgName: meta.outletMeta.org_name,
        outletAddress: meta.outletMeta.address,
        gstin: meta.invoice?.seller_gstin ?? bill.outletTaxConfig.gstin ?? meta.outletMeta.gstin,
        fssaiNumber: bill.outletTaxConfig.fssaiNumber ?? meta.outletMeta.fssai_number,
        gstRegime: bill.outletTaxConfig.gstRegime,
        gstMode: bill.outletTaxConfig.gstMode,
        invoiceRef: meta.invoice?.invoice_ref ?? null,
        orderDisplayId: displayIds.length > 0 ? displayIds.join(', ') : `SESSION-${bill.session.id.slice(0, 6).toUpperCase()}`,
        tableLabel: bill.session.tableLabel
          ? `Table ${bill.session.tableNumber} (${bill.session.tableLabel})`
          : `Table ${bill.session.tableNumber}`,
        orderType: 'DINE_IN',
        issuedAtIso: meta.invoice?.issued_at
          ? new Date(meta.invoice.issued_at).toISOString()
          : new Date().toISOString(),
        timezone: meta.outletMeta.timezone,
        cashierName: meta.cashierName,
        reprintNumber: meta.reprintNumber,
        items,
        subtotalPaise: bill.totals.subtotalPaise,
        discountPaise: bill.totals.discountPaise,
        taxablePaise: bill.totals.taxablePaise,
        cgstPaise: bill.totals.cgstPaise,
        sgstPaise: bill.totals.sgstPaise,
        taxPaise: bill.totals.taxPaise,
        tipPaise: bill.totals.tipPaise,
        totalPaise: bill.totals.totalPaise,
        paidPaise: bill.totals.paidPaise,
        balancePaise: bill.totals.remainingBalancePaise,
        tenders: bill.tenders.map((t) => ({
          method: t.method,
          amountPaise: t.amountPaise,
          referenceCode: t.referenceCode,
        })),
        hasCashTender,
      };
    } else if (orderId) {
      referenceType = 'ORDER';
      referenceId = orderId;

      const loaded = await withTenantContextRaw(orgId, async (db) => {
        const { rows: ordRows } = await db.query<{
          id: string;
          outlet_id: string;
          session_id: string | null;
          display_id: string | null;
          order_number: number | null;
          order_type: string;
          payment_status: string;
          payment_method: string | null;
          diner_label: string | null;
          subtotal_paise: number;
          taxable_paise: number | null;
          cgst_paise: number | null;
          sgst_paise: number | null;
          tax_paise: number;
          discount_paise: number;
          tip_paise: number | null;
          total_paise: number;
          gst_regime: string | null;
          gst_mode: string | null;
          created_at: Date;
          table_number: string | null;
          table_label: string | null;
        }>(
          `SELECT o.*, t.table_number, t.section AS table_label
           FROM orders o
           LEFT JOIN tables t ON t.id = o.table_id AND t.org_id = o.org_id
           WHERE o.id = $1 AND o.org_id = $2`,
          [orderId, orgId],
        );
        const ord = ordRows[0];
        if (!ord) {
          throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
        }
        assertStaffOutletAccess(staffOutletId ?? undefined, ord.outlet_id);

        const outletMeta = await this.resolveOutletMetaInTx(db, orgId, ord.outlet_id, staffOutletId);
        const cashierName = await this.lookupStaffDisplayNameInTx(db, orgId, actorUuid);

        const { rows: itemRows } = await db.query<{
          name_snapshot: string;
          quantity: number;
          unit_price_paise: number;
          line_total_paise: number;
          status: string;
          modifiers: Array<{ name?: string }> | null;
          gst_rate_bps: number | null;
        }>(
          `SELECT oi.name_snapshot, oi.quantity, oi.unit_price_paise, oi.line_total_paise,
                  oi.status, oi.modifiers, COALESCE(mi.gst_rate_bps, mc.gst_rate_bps, ou.default_gst_rate_bps) AS gst_rate_bps
           FROM order_items oi
           LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id AND mi.org_id = oi.org_id
           LEFT JOIN menu_categories mc ON mc.id = mi.category_id AND mc.org_id = oi.org_id
           JOIN outlets ou ON ou.id = $3 AND ou.org_id = oi.org_id
           WHERE oi.order_id = $1 AND oi.org_id = $2 AND oi.status != 'CANCELLED'
           ORDER BY oi.created_at ASC`,
          [orderId, orgId, ord.outlet_id],
        );

        const { rows: invRows } = await db.query<{
          invoice_ref: string;
          issued_at: Date;
          seller_gstin: string | null;
          buyer_name: string | null;
        }>(
          `SELECT invoice_ref, issued_at, seller_gstin, buyer_name
           FROM invoices
           WHERE org_id = $1 AND order_id = $2
           LIMIT 1`,
          [orgId, orderId],
        );

        const { rows: tenderRows } = await db.query<{
          method: string;
          amount_paise: number;
          reference_code: string | null;
        }>(
          `SELECT method, amount_paise, reference_code
           FROM payment_tenders
           WHERE org_id = $1 AND (order_id = $2 OR ($3::uuid IS NOT NULL AND table_session_id = $3 AND order_id IS NULL))
           ORDER BY created_at ASC`,
          [orgId, orderId, ord.session_id],
        );

        const { rows: reprintRows } = await db.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM print_jobs
           WHERE org_id = $1 AND reference_type = 'ORDER' AND reference_id = $2 AND document_type = $3`,
          [orgId, orderId, PrintDocumentType.GST_RECEIPT],
        );

        return {
          ord,
          outletMeta,
          cashierName,
          itemRows,
          invoice: invRows[0] ?? null,
          tenderRows,
          reprintNumber: reprintRows[0]?.cnt ?? 0,
        };
      });

      outletId = loaded.ord.outlet_id;
      const taxPaise = Number(loaded.ord.tax_paise || 0);
      const cgstPaise = Number(loaded.ord.cgst_paise ?? Math.floor(taxPaise / 2));
      const sgstPaise = taxPaise - cgstPaise;
      const tenderSum = (loaded.tenderRows ?? []).reduce(
        (s, t) => s + Number(t.amount_paise || 0),
        0,
      );
      const totalPaise = Number(loaded.ord.total_paise || 0);
      const isLegacyPaid =
        loaded.ord.payment_status === 'PAID' || loaded.ord.payment_method === 'CASH_APPROVED';
      const paidPaise = tenderSum > 0 ? tenderSum : isLegacyPaid ? totalPaise : 0;
      const hasCashTender =
        (loaded.tenderRows ?? []).some((t) => t.method === 'CASH') ||
        loaded.ord.payment_method === 'CASH_APPROVED' ||
        (loaded.ord.payment_status === 'PAID' && loaded.ord.payment_method === 'CASH');

      const canonicalDisplayId =
        loaded.ord.display_id ||
        (loaded.ord.order_number
          ? `ORD-${String(loaded.ord.order_number).padStart(4, '0')}`
          : `ORD-${loaded.ord.id.slice(-4).toUpperCase()}`);

      receiptData = {
        outletName: loaded.outletMeta.name,
        orgName: loaded.outletMeta.org_name,
        outletAddress: loaded.outletMeta.address,
        gstin: loaded.invoice?.seller_gstin ?? loaded.outletMeta.gstin,
        fssaiNumber: loaded.outletMeta.fssai_number,
        gstRegime: loaded.ord.gst_regime || loaded.outletMeta.gst_regime,
        gstMode: loaded.ord.gst_mode || loaded.outletMeta.gst_mode,
        invoiceRef: loaded.invoice?.invoice_ref ?? null,
        orderDisplayId: canonicalDisplayId,
        tableLabel: loaded.ord.table_number
          ? loaded.ord.table_label
            ? `Table ${loaded.ord.table_number} (${loaded.ord.table_label})`
            : `Table ${loaded.ord.table_number}`
          : loaded.ord.order_type === 'TAKEAWAY'
            ? 'Takeaway Counter'
            : loaded.ord.order_type,
        orderType: loaded.ord.order_type,
        issuedAtIso: loaded.invoice?.issued_at
          ? new Date(loaded.invoice.issued_at).toISOString()
          : new Date(loaded.ord.created_at).toISOString(),
        timezone: loaded.outletMeta.timezone,
        cashierName: loaded.cashierName,
        customerName: loaded.invoice?.buyer_name ?? loaded.ord.diner_label,
        reprintNumber: loaded.reprintNumber,
        items: (loaded.itemRows ?? []).map((it) => ({
          name: it.name_snapshot,
          quantity: Number(it.quantity),
          unitPricePaise: Number(it.unit_price_paise),
          lineTotalPaise: Number(it.line_total_paise),
          gstRateBps: it.gst_rate_bps,
          modifiers: Array.isArray(it.modifiers)
            ? it.modifiers.map((m) => m.name).filter((n): n is string => Boolean(n))
            : [],
        })),
        subtotalPaise: Number(loaded.ord.subtotal_paise || 0),
        discountPaise: Number(loaded.ord.discount_paise || 0),
        taxablePaise: Number(loaded.ord.taxable_paise ?? loaded.ord.subtotal_paise ?? 0),
        cgstPaise,
        sgstPaise,
        taxPaise,
        tipPaise: Number(loaded.ord.tip_paise || 0),
        totalPaise,
        paidPaise,
        balancePaise: Math.max(0, totalPaise - paidPaise),
        tenders: (loaded.tenderRows ?? []).map((t) => ({
          method: t.method,
          amountPaise: Number(t.amount_paise),
          referenceCode: t.reference_code,
        })),
        hasCashTender,
      };
    } else {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'orderId or sessionId is required.', 400);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const profile = await this.resolvePrinterInTx(
        db,
        orgId,
        outletId,
        PrinterRole.RECEIPT_CASHIER,
        explicitPrinterId,
      );

      const paperWidth =
        dto.paperWidth ?? dto.paper_width ?? profile?.paperWidth ?? PrinterPaperWidth.MM_80;
      const formatted = formatGstReceiptEscPos(receiptData, {
        paperWidth,
        headerLines: profile?.headerLines ?? [],
        footerLines: profile?.footerLines ?? [],
        cutPaper: profile?.cutPaper ?? true,
        openCashDrawerOnCash: profile?.openCashDrawerOnCash ?? false,
      });

      const queueForBridge =
        dto.queueForBridge ??
        dto.queue_for_bridge ??
        profile?.deliveryMode === PrinterDeliveryMode.LOCAL_BRIDGE_AGENT;
      const status = queueForBridge ? PrintJobStatus.QUEUED : PrintJobStatus.PRINTED;

      const structuredPayload = {
        documentType: PrintDocumentType.GST_RECEIPT,
        paperWidth,
        headerLines: profile?.headerLines ?? [],
        footerLines: profile?.footerLines ?? [],
        printerDeliveryMode: profile?.deliveryMode ?? PrinterDeliveryMode.BROWSER_FALLBACK,
        drawerKickIncluded: formatted.drawerKickIncluded,
        ...receiptData,
      };

      const { rows: insertedRows } = await db.query<PrintJobRow>(
        `INSERT INTO print_jobs (
           org_id, outlet_id, printer_profile_id, document_type, paper_width,
           reference_type, reference_id, reprint_number, status, escpos_base64,
           preview_text, structured_payload, requested_by_staff_id, printed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, CASE WHEN $9 = 'PRINTED' THEN NOW() ELSE NULL END)
         RETURNING *`,
        [
          orgId,
          outletId,
          profile?.id ?? null,
          PrintDocumentType.GST_RECEIPT,
          paperWidth,
          referenceType,
          referenceId,
          receiptData.reprintNumber,
          status,
          formatted.escposBase64,
          formatted.previewText,
          JSON.stringify(structuredPayload),
          actorUuid,
        ],
      );

      const created = insertedRows[0]!;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'RECEIPT_PRINT_REQUESTED', 'print_job', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          created.id,
          JSON.stringify({
            outletId,
            documentType: PrintDocumentType.GST_RECEIPT,
            referenceType,
            referenceId,
            reprintNumber: receiptData.reprintNumber,
            paperWidth,
            status,
            invoiceRef: receiptData.invoiceRef,
          }),
        ],
      );

      return this.formatPrintJob({
        ...created,
        printer_name: profile?.name ?? null,
      });
    });
  }

  async generateKotPrintJob(
    orgId: string,
    actorId: string,
    dto: GenerateKotPrintJobDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);
    const orderId = dto.orderId ?? dto.order_id!;
    const itemId = dto.itemId ?? dto.item_id ?? null;
    const stationId = dto.stationId ?? dto.station_id ?? null;
    const explicitPrinterId = dto.printerProfileId ?? dto.printer_profile_id ?? null;

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        display_id: string | null;
        order_number: number | null;
        order_type: string;
        diner_label: string | null;
        notes: string | null;
        created_at: Date;
        table_number: string | null;
        table_label: string | null;
      }>(
        `SELECT o.id, o.outlet_id, o.display_id, o.order_number, o.order_type,
                o.diner_label, o.notes, o.created_at, t.table_number, t.section AS table_label
         FROM orders o
         LEFT JOIN tables t ON t.id = o.table_id AND t.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [orderId, orgId],
      );
      const ord = ordRows[0];
      if (!ord) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, ord.outlet_id);

      const outletMeta = await this.resolveOutletMetaInTx(db, orgId, ord.outlet_id, staffOutletId);
      const staffName = await this.lookupStaffDisplayNameInTx(db, orgId, actorUuid);

      const itemConds = [`oi.order_id = $1`, `oi.org_id = $2`, `oi.status != 'CANCELLED'`];
      const itemParams: unknown[] = [orderId, orgId];
      if (itemId) {
        itemParams.push(itemId);
        itemConds.push(`oi.id = $${itemParams.length}`);
      }
      if (stationId) {
        itemParams.push(stationId);
        itemConds.push(`oi.station_id = $${itemParams.length}`);
      }

      const { rows: itemRows } = await db.query<{
        id: string;
        name_snapshot: string;
        quantity: number;
        modifiers: Array<{ name?: string }> | null;
        notes: string | null;
        course_sequence: number | null;
        diner_label: string | null;
        station_id: string | null;
        station_name: string | null;
        station_code: string | null;
      }>(
        `SELECT oi.id, oi.name_snapshot, oi.quantity, oi.modifiers, oi.notes,
                oi.course_sequence, oi.diner_label, oi.station_id,
                ks.name AS station_name, ks.code AS station_code
         FROM order_items oi
         LEFT JOIN kitchen_stations ks ON ks.id = oi.station_id AND ks.org_id = oi.org_id
         WHERE ${itemConds.join(' AND ')}
         ORDER BY COALESCE(oi.course_sequence, 1) ASC, oi.created_at ASC`,
        itemParams,
      );

      if (itemRows.length === 0) {
        throw domainError(ErrorCode.NOT_FOUND, 'No active kitchen items found to print KOT.', 404);
      }

      const uniqueStations = new Map<string, { name: string; code: string | null }>();
      for (const r of itemRows) {
        if (r.station_id && r.station_name) {
          uniqueStations.set(r.station_id, { name: r.station_name, code: r.station_code });
        }
      }

      let resolvedStationId = stationId;
      let resolvedStationName = 'All Stations / Expo';
      let resolvedStationCode: string | null = null;
      if (uniqueStations.size === 1) {
        const [onlyId, onlyMeta] = Array.from(uniqueStations.entries())[0]!;
        resolvedStationId = onlyId;
        resolvedStationName = onlyMeta.name;
        resolvedStationCode = onlyMeta.code;
      }

      const referenceType = itemId
        ? 'ORDER_ITEM'
        : stationId
          ? 'KDS_STATION'
          : 'ORDER';
      const referenceId = itemId ?? stationId ?? orderId;

      const { rows: reprintRows } = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM print_jobs
         WHERE org_id = $1 AND reference_type = $2 AND reference_id = $3 AND document_type = $4`,
        [orgId, referenceType, referenceId, PrintDocumentType.KITCHEN_KOT],
      );
      const reprintNumber = reprintRows[0]?.cnt ?? 0;

      const canonicalDisplayId =
        ord.display_id ||
        (ord.order_number
          ? `ORD-${String(ord.order_number).padStart(4, '0')}`
          : `ORD-${ord.id.slice(-4).toUpperCase()}`);

      const courseLabelFor = (seq: number | null) => {
        if (seq === 1) return 'COURSE 1';
        if (seq === 2) return 'COURSE 2';
        if (seq === 3) return 'COURSE 3';
        return seq ? `COURSE ${seq}` : null;
      };

      const kotData: KitchenKotPrintData = {
        outletName: outletMeta.name,
        stationName: resolvedStationName,
        stationCode: resolvedStationCode,
        kotNumberLabel: `KOT-${canonicalDisplayId}`,
        orderDisplayId: canonicalDisplayId,
        tableLabel: ord.table_number
          ? ord.table_label
            ? `TABLE ${ord.table_number} (${ord.table_label})`
            : `TABLE ${ord.table_number}`
          : ord.order_type === 'TAKEAWAY'
            ? 'TAKEAWAY'
            : ord.order_type,
        orderType: ord.order_type,
        firedAtIso: new Date().toISOString(),
        timezone: outletMeta.timezone,
        serverName: staffName,
        dinerLabel: ord.diner_label,
        orderNotes: ord.notes,
        reprintNumber,
        items: itemRows.map((it) => ({
          dishName: it.name_snapshot,
          quantity: Number(it.quantity),
          courseLabel: courseLabelFor(it.course_sequence),
          modifiers: Array.isArray(it.modifiers)
            ? it.modifiers.map((m) => m.name).filter((n): n is string => Boolean(n))
            : [],
          notes: it.notes,
          dinerLabel: it.diner_label,
        })),
      };

      const profile = await this.resolvePrinterInTx(
        db,
        orgId,
        ord.outlet_id,
        resolvedStationId ? PrinterRole.KITCHEN_STATION : PrinterRole.EXPO_ALL,
        explicitPrinterId,
        resolvedStationId,
      );

      const paperWidth =
        dto.paperWidth ?? dto.paper_width ?? profile?.paperWidth ?? PrinterPaperWidth.MM_80;
      const formatted = formatKitchenKotEscPos(kotData, {
        paperWidth,
        cutPaper: profile?.cutPaper ?? true,
        openCashDrawerOnCash: false,
      });

      const queueForBridge =
        dto.queueForBridge ??
        dto.queue_for_bridge ??
        profile?.deliveryMode === PrinterDeliveryMode.LOCAL_BRIDGE_AGENT;
      const status = queueForBridge ? PrintJobStatus.QUEUED : PrintJobStatus.PRINTED;

      const structuredPayload = {
        documentType: PrintDocumentType.KITCHEN_KOT,
        paperWidth,
        printerDeliveryMode: profile?.deliveryMode ?? PrinterDeliveryMode.BROWSER_FALLBACK,
        ...kotData,
      };

      const { rows: insertedRows } = await db.query<PrintJobRow>(
        `INSERT INTO print_jobs (
           org_id, outlet_id, printer_profile_id, document_type, paper_width,
           reference_type, reference_id, reprint_number, status, escpos_base64,
           preview_text, structured_payload, requested_by_staff_id, printed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, CASE WHEN $9 = 'PRINTED' THEN NOW() ELSE NULL END)
         RETURNING *`,
        [
          orgId,
          ord.outlet_id,
          profile?.id ?? null,
          PrintDocumentType.KITCHEN_KOT,
          paperWidth,
          referenceType,
          referenceId,
          reprintNumber,
          status,
          formatted.escposBase64,
          formatted.previewText,
          JSON.stringify(structuredPayload),
          actorUuid,
        ],
      );

      const created = insertedRows[0]!;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'KOT_PRINT_REQUESTED', 'print_job', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          created.id,
          JSON.stringify({
            outletId: ord.outlet_id,
            orderId: ord.id,
            stationId: resolvedStationId,
            reprintNumber,
            paperWidth,
            status,
          }),
        ],
      );

      return this.formatPrintJob({
        ...created,
        printer_name: profile?.name ?? null,
      });
    });
  }

  async generateZReportPrintJob(
    orgId: string,
    actorId: string,
    dto: GenerateZReportPrintJobDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);
    const shiftId = dto.shiftId ?? dto.shift_id!;
    const explicitPrinterId = dto.printerProfileId ?? dto.printer_profile_id ?? null;

    const report = await this.shiftsService.getShiftZReport(
      orgId,
      shiftId,
      staffOutletId,
    );

    return withTenantContextRaw(orgId, async (db) => {
      const outletMeta = await this.resolveOutletMetaInTx(
        db,
        orgId,
        report.shift.outletId,
        staffOutletId,
      );

      const { rows: reprintRows } = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM print_jobs
         WHERE org_id = $1 AND reference_type = 'CASHIER_SHIFT' AND reference_id = $2 AND document_type = $3`,
        [orgId, shiftId, PrintDocumentType.Z_REPORT],
      );
      const reprintNumber = reprintRows[0]?.cnt ?? 0;

      const zData: ZReportPrintData = {
        outletName: outletMeta.name,
        orgName: outletMeta.org_name,
        outletAddress: outletMeta.address,
        gstin: outletMeta.gstin,
        fssaiNumber: outletMeta.fssai_number,
        shiftNumber: report.shift.shiftNumber,
        status: report.shift.status,
        openedAtIso: report.shift.openedAt,
        closedAtIso: report.shift.closedAt,
        openedByName: report.shift.openedByName,
        closedByName: report.shift.closedByName,
        timezone: outletMeta.timezone,
        reprintNumber,
        orderCount: report.zReport.orderCount,
        paidOrderCount: report.zReport.paidOrderCount,
        cancelledOrderCount: report.zReport.cancelledOrderCount,
        grossSalesPaise: report.zReport.grossSalesPaise,
        discountsPaise: report.zReport.discountsPaise,
        netSalesPaise: report.zReport.netSalesPaise,
        taxablePaise: report.zReport.taxablePaise,
        cgstPaise: report.zReport.cgstPaise,
        sgstPaise: report.zReport.sgstPaise,
        totalTaxPaise: report.zReport.totalTaxPaise,
        grandTotalCollectedPaise: report.zReport.grandTotalCollectedPaise,
        postFireVoidCount: report.zReport.postFireVoidCount,
        postFireVoidValuePaise: report.zReport.postFireVoidValuePaise,
        tenderBreakdown: {
          cashPaise: report.zReport.tenderBreakdown.cashPaise,
          counterUpiPaise: report.zReport.tenderBreakdown.counterUpiPaise,
          cardPaise: report.zReport.tenderBreakdown.cardPaise,
          onlineGatewayPaise: report.zReport.tenderBreakdown.onlineGatewayPaise,
        },
        drawerSummary: {
          openingFloatPaise: report.zReport.drawerSummary.openingFloatPaise,
          floatTopUpPaise: report.zReport.drawerSummary.floatTopUpPaise,
          cashSalesPaise: report.zReport.drawerSummary.cashSalesPaise,
          safeDropPaise: report.zReport.drawerSummary.safeDropPaise,
          pettyCashOutPaise: report.zReport.drawerSummary.pettyCashOutPaise,
          expectedCashPaise: report.zReport.drawerSummary.expectedCashPaise,
          countedCashPaise: report.zReport.drawerSummary.countedCashPaise,
          variancePaise: report.zReport.drawerSummary.variancePaise,
        },
      };

      const profile = await this.resolvePrinterInTx(
        db,
        orgId,
        report.shift.outletId,
        PrinterRole.RECEIPT_CASHIER,
        explicitPrinterId,
      );

      const paperWidth =
        dto.paperWidth ?? dto.paper_width ?? profile?.paperWidth ?? PrinterPaperWidth.MM_80;
      const formatted = formatZReportEscPos(zData, {
        paperWidth,
        cutPaper: profile?.cutPaper ?? true,
        openCashDrawerOnCash: false,
      });

      const queueForBridge =
        dto.queueForBridge ??
        dto.queue_for_bridge ??
        profile?.deliveryMode === PrinterDeliveryMode.LOCAL_BRIDGE_AGENT;
      const status = queueForBridge ? PrintJobStatus.QUEUED : PrintJobStatus.PRINTED;

      const structuredPayload = {
        documentType: PrintDocumentType.Z_REPORT,
        paperWidth,
        printerDeliveryMode: profile?.deliveryMode ?? PrinterDeliveryMode.BROWSER_FALLBACK,
        ...zData,
      };

      const { rows: insertedRows } = await db.query<PrintJobRow>(
        `INSERT INTO print_jobs (
           org_id, outlet_id, printer_profile_id, document_type, paper_width,
           reference_type, reference_id, reprint_number, status, escpos_base64,
           preview_text, structured_payload, requested_by_staff_id, printed_at
         )
         VALUES ($1, $2, $3, $4, $5, 'CASHIER_SHIFT', $6, $7, $8, $9, $10, $11::jsonb, $12, CASE WHEN $8 = 'PRINTED' THEN NOW() ELSE NULL END)
         RETURNING *`,
        [
          orgId,
          report.shift.outletId,
          profile?.id ?? null,
          PrintDocumentType.Z_REPORT,
          paperWidth,
          shiftId,
          reprintNumber,
          status,
          formatted.escposBase64,
          formatted.previewText,
          JSON.stringify(structuredPayload),
          actorUuid,
        ],
      );

      const created = insertedRows[0]!;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'Z_REPORT_PRINT_REQUESTED', 'print_job', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          created.id,
          JSON.stringify({
            outletId: report.shift.outletId,
            shiftId,
            shiftNumber: report.shift.shiftNumber,
            reprintNumber,
            paperWidth,
            status,
          }),
        ],
      );

      return this.formatPrintJob({
        ...created,
        printer_name: profile?.name ?? null,
      });
    });
  }

  // ─── Local Print Bridge Pull Queue ──────────────────────────────────────────

  async claimPendingJobs(
    orgId: string,
    query: PendingPrintJobsQueryDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob[]> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const requestedOutlet = query.outletId ?? query.outlet_id;
    const agentId = (query.agentId ?? query.agent_id ?? 'bridge-agent').trim();
    const limit = Math.min(25, Math.max(1, query.limit ?? 10));

    return withTenantContextRaw(orgId, async (db) => {
      const outlet = await this.resolveOutletMetaInTx(
        db,
        orgId,
        requestedOutlet,
        staffOutletId,
      );

      const { rows } = await db.query<PrintJobRow>(
        `WITH next_jobs AS (
           SELECT id
           FROM print_jobs
           WHERE org_id = $1
             AND outlet_id = $2
             AND status = 'QUEUED'
           ORDER BY created_at ASC
           LIMIT $3
           FOR UPDATE SKIP LOCKED
         )
         UPDATE print_jobs pj
         SET status = 'CLAIMED',
             claimed_by_agent = $4,
             claimed_at = NOW(),
             updated_at = NOW()
         FROM next_jobs
         WHERE pj.id = next_jobs.id
         RETURNING pj.*`,
        [orgId, outlet.id, limit, agentId],
      );

      return (rows ?? []).map((r) => this.formatPrintJob(r));
    });
  }

  async ackPrintJob(
    orgId: string,
    jobId: string,
    actorId: string,
    dto: AckPrintJobDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);
    const agentId = dto.agentId ?? dto.agent_id ?? null;
    const failedReason = dto.failedReason ?? dto.failed_reason ?? null;

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: existingRows } = await db.query<PrintJobRow>(
        `SELECT * FROM print_jobs WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [jobId, orgId],
      );
      const existing = existingRows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Print job not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, existing.outlet_id);

      const { rows } = await db.query<PrintJobRow>(
        `UPDATE print_jobs
         SET status = $3,
             claimed_by_agent = COALESCE($4, claimed_by_agent),
             printed_at = CASE WHEN $3 = 'PRINTED' THEN NOW() ELSE printed_at END,
             failed_reason = CASE WHEN $3 = 'FAILED' THEN $5 ELSE NULL END,
             updated_at = NOW()
         WHERE id = $1 AND org_id = $2
         RETURNING *`,
        [jobId, orgId, dto.status, agentId, failedReason],
      );
      const updated = rows[0]!;

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'PRINT_JOB_ACKNOWLEDGED', 'print_job', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          updated.id,
          JSON.stringify({
            outletId: updated.outlet_id,
            status: updated.status,
            agentId: updated.claimed_by_agent,
            failedReason: updated.failed_reason,
          }),
        ],
      );

      return this.formatPrintJob(updated);
    });
  }

  async queueJobForBridge(
    orgId: string,
    jobId: string,
    actorId: string,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const actorUuid = this.toValidUuidOrNull(actorId);

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: existingRows } = await db.query<PrintJobRow>(
        `SELECT * FROM print_jobs WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [jobId, orgId],
      );
      const existing = existingRows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Print job not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, existing.outlet_id);

      const { rows } = await db.query<PrintJobRow>(
        `UPDATE print_jobs
         SET status = 'QUEUED',
             claimed_by_agent = NULL,
             claimed_at = NULL,
             failed_reason = NULL,
             updated_at = NOW()
         WHERE id = $1 AND org_id = $2
         RETURNING *`,
        [jobId, orgId],
      );
      const updated = rows[0]!;

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'STAFF', 'PRINT_JOB_QUEUED_FOR_BRIDGE', 'print_job', $3, $4::jsonb)`,
        [
          orgId,
          actorUuid,
          updated.id,
          JSON.stringify({ outletId: updated.outlet_id, documentType: updated.document_type }),
        ],
      );

      return this.formatPrintJob(updated);
    });
  }

  async listPrintJobs(
    orgId: string,
    query: ListPrintJobsQueryDto,
    staffOutletId?: string | null,
  ): Promise<FormattedPrintJob[]> {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const requestedOutlet = query.outletId ?? query.outlet_id;
    const documentType = query.documentType ?? query.document_type;
    const limit = Math.min(100, Math.max(1, query.limit ?? 30));

    return withTenantContextRaw(orgId, async (db) => {
      const scopedOutletId = resolveScopedOutletId(
        staffOutletId ?? undefined,
        requestedOutlet,
      );
      const conds = ['pj.org_id = $1'];
      const params: unknown[] = [orgId];

      if (scopedOutletId) {
        params.push(scopedOutletId);
        conds.push(`pj.outlet_id = $${params.length}`);
      }
      if (documentType) {
        params.push(documentType);
        conds.push(`pj.document_type = $${params.length}`);
      }
      if (query.status) {
        params.push(query.status);
        conds.push(`pj.status = $${params.length}`);
      }

      params.push(limit);
      const { rows } = await db.query<PrintJobRow>(
        `SELECT pj.*, pp.name AS printer_name
         FROM print_jobs pj
         LEFT JOIN printer_profiles pp ON pp.id = pj.printer_profile_id AND pp.org_id = pj.org_id
         WHERE ${conds.join(' AND ')}
         ORDER BY pj.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return (rows ?? []).map((r) => this.formatPrintJob(r));
    });
  }
}
