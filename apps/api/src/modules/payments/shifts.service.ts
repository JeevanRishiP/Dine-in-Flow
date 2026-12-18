import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  CashDrawerMovementType,
  CashierShiftStatus,
  ErrorCode,
} from '@dineflow/contracts';
import { withTenantContextRaw } from '../../db/client.js';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import {
  buildZReportSummary,
  type ZReportSnapshot,
} from './z-report.engine.js';
import type {
  CloseShiftDto,
  OpenShiftDto,
  RecordDrawerMovementDto,
} from './shifts.dto.js';

interface ShiftRow {
  id: string;
  org_id: string;
  outlet_id: string;
  outlet_name?: string | null;
  shift_number: number;
  status: string;
  opened_by_staff_id: string;
  opened_by_name?: string | null;
  opened_at: Date;
  opening_float_paise: string | number;
  opening_notes: string | null;
  closed_by_staff_id: string | null;
  closed_by_name?: string | null;
  closed_at: Date | null;
  expected_cash_paise: string | number | null;
  counted_cash_paise: string | number | null;
  variance_paise: string | number | null;
  closing_notes: string | null;
  denomination_breakdown: Record<string, number> | null;
  z_report_snapshot: ZReportSnapshot | null;
}

interface MovementRow {
  id: string;
  shift_id: string;
  movement_type: string;
  amount_paise: string | number;
  reason: string;
  actor_staff_id: string;
  actor_name?: string | null;
  created_at: Date;
}

export interface FormattedMovement {
  id: string;
  shiftId: string;
  movementType: CashDrawerMovementType;
  amountPaise: number;
  reason: string;
  actorStaffId: string;
  actorName: string | null;
  createdAt: string;
}

export interface FormattedShift {
  id: string;
  orgId: string;
  outletId: string;
  outletName: string | null;
  shiftNumber: number;
  status: CashierShiftStatus;
  openedByStaffId: string;
  openedByName: string | null;
  openedAt: string;
  openingFloatPaise: number;
  openingNotes: string | null;
  closedByStaffId: string | null;
  closedByName: string | null;
  closedAt: string | null;
  expectedCashPaise: number | null;
  countedCashPaise: number | null;
  variancePaise: number | null;
  closingNotes: string | null;
  denominationBreakdown: Record<string, number> | null;
  zReportSnapshot: ZReportSnapshot | null;
}

@Injectable()
export class ShiftsService {
  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  private toValidUuidOrThrow(value: string | undefined | null, label: string): string {
    if (!value || !ShiftsService.UUID_RE.test(value)) {
      throw domainError(ErrorCode.UNAUTHORIZED, `Valid ${label} UUID is required.`, 401);
    }
    return value;
  }

  private formatShift(row: ShiftRow): FormattedShift {
    return {
      id: row.id,
      orgId: row.org_id,
      outletId: row.outlet_id,
      outletName: row.outlet_name ?? null,
      shiftNumber: Number(row.shift_number),
      status:
        row.status === CashierShiftStatus.CLOSED
          ? CashierShiftStatus.CLOSED
          : CashierShiftStatus.OPEN,
      openedByStaffId: row.opened_by_staff_id,
      openedByName: row.opened_by_name ?? null,
      openedAt: row.opened_at ? new Date(row.opened_at).toISOString() : new Date().toISOString(),
      openingFloatPaise: Number(row.opening_float_paise ?? 0),
      openingNotes: row.opening_notes ?? null,
      closedByStaffId: row.closed_by_staff_id ?? null,
      closedByName: row.closed_by_name ?? null,
      closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
      expectedCashPaise:
        row.expected_cash_paise !== null && row.expected_cash_paise !== undefined
          ? Number(row.expected_cash_paise)
          : null,
      countedCashPaise:
        row.counted_cash_paise !== null && row.counted_cash_paise !== undefined
          ? Number(row.counted_cash_paise)
          : null,
      variancePaise:
        row.variance_paise !== null && row.variance_paise !== undefined
          ? Number(row.variance_paise)
          : null,
      closingNotes: row.closing_notes ?? null,
      denominationBreakdown: row.denomination_breakdown ?? null,
      zReportSnapshot: row.z_report_snapshot ?? null,
    };
  }

  private formatMovement(row: MovementRow): FormattedMovement {
    return {
      id: row.id,
      shiftId: row.shift_id,
      movementType: row.movement_type as CashDrawerMovementType,
      amountPaise: Number(row.amount_paise ?? 0),
      reason: row.reason,
      actorStaffId: row.actor_staff_id,
      actorName: row.actor_name ?? null,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    };
  }

  private async resolveOutletMetaInTx(
    db: PoolClient,
    orgId: string,
    requestedOutletId?: string | null,
    staffOutletId?: string | null,
    forUpdate = false,
  ) {
    assertStaffOutletAccess(staffOutletId ?? undefined, requestedOutletId ?? undefined);
    const targetOutletId = requestedOutletId || staffOutletId || null;

    if (targetOutletId) {
      const { rows } = await db.query<{
        id: string;
        name: string;
        gst_regime: string | null;
        gst_mode: string | null;
        gstin: string | null;
      }>(
        `SELECT id, name, gst_regime, gst_mode, gstin
         FROM outlets
         WHERE id = $1 AND org_id = $2
         ${forUpdate ? 'FOR UPDATE' : ''}`,
        [targetOutletId, orgId],
      );
      if (!rows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      }
      return rows[0];
    }

    const { rows } = await db.query<{
      id: string;
      name: string;
      gst_regime: string | null;
      gst_mode: string | null;
      gstin: string | null;
    }>(
      `SELECT id, name, gst_regime, gst_mode, gstin
       FROM outlets
       WHERE org_id = $1
       ORDER BY is_active DESC, created_at ASC
       LIMIT 1
       ${forUpdate ? 'FOR UPDATE' : ''}`,
      [orgId],
    );
    if (!rows[0]) {
      throw domainError(ErrorCode.NOT_FOUND, 'No active outlet found for organization.', 404);
    }
    return rows[0];
  }

  private async fetchMovementsInTx(
    db: PoolClient,
    orgId: string,
    shiftId: string,
  ): Promise<FormattedMovement[]> {
    const { rows } = await db.query<MovementRow>(
      `SELECT m.id, m.shift_id, m.movement_type, m.amount_paise, m.reason,
              m.actor_staff_id, su.display_name AS actor_name, m.created_at
       FROM cash_drawer_movements m
       LEFT JOIN staff_users su ON su.id = m.actor_staff_id AND su.org_id = m.org_id
       WHERE m.org_id = $1 AND m.shift_id = $2
       ORDER BY m.created_at ASC`,
      [orgId, shiftId],
    );
    return (rows ?? []).map((r) => this.formatMovement(r));
  }

  private async computeWindowZReportInTx(
    db: PoolClient,
    params: {
      orgId: string;
      outletId: string;
      windowStartIso: string;
      windowEndIso: string;
      openingFloatPaise: number;
      movements: FormattedMovement[];
      countedCashPaise?: number | null;
      gstRegime?: string | null;
      gstMode?: string | null;
      gstin?: string | null;
    },
  ): Promise<ZReportSnapshot> {
    const { rows: orderRows } = await db.query<{
      order_count: number;
      paid_order_count: number;
      postpaid_open_order_count: number;
      cancelled_order_count: number;
      gross_sales_paise: string;
      discounts_paise: string;
      taxable_paise: string;
      cgst_paise: string;
      sgst_paise: string;
      total_tax_paise: string;
      grand_total_collected_paise: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE o.payment_status NOT IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED'))::int AS order_count,
         COUNT(*) FILTER (WHERE (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED')::int AS paid_order_count,
         COUNT(*) FILTER (WHERE o.payment_status = 'POSTPAID_OPEN' AND o.status != 'CANCELLED')::int AS postpaid_open_order_count,
         COUNT(*) FILTER (WHERE o.status = 'CANCELLED')::int AS cancelled_order_count,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN o.subtotal_paise ELSE 0 END), 0)::text AS gross_sales_paise,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN o.discount_paise ELSE 0 END), 0)::text AS discounts_paise,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN COALESCE(o.taxable_paise, o.subtotal_paise) ELSE 0 END), 0)::text AS taxable_paise,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN COALESCE(o.cgst_paise, FLOOR(o.tax_paise / 2)) ELSE 0 END), 0)::text AS cgst_paise,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN COALESCE(o.sgst_paise, o.tax_paise - FLOOR(o.tax_paise / 2)) ELSE 0 END), 0)::text AS sgst_paise,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN o.tax_paise ELSE 0 END), 0)::text AS total_tax_paise,
         COALESCE(SUM(CASE WHEN (o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') AND o.status != 'CANCELLED' THEN o.total_paise ELSE 0 END), 0)::text AS grand_total_collected_paise
       FROM orders o
       WHERE o.org_id = $1
         AND o.outlet_id = $2
         AND COALESCE(o.paid_at, o.created_at) >= $3::timestamptz
         AND COALESCE(o.paid_at, o.created_at) <= $4::timestamptz`,
      [params.orgId, params.outletId, params.windowStartIso, params.windowEndIso],
    );

    const { rows: voidRows } = await db.query<{
      void_count: number;
      void_value_paise: string;
      post_fire_void_count: number;
      post_fire_void_value_paise: string;
    }>(
      `SELECT
         COUNT(*)::int AS void_count,
         COALESCE(SUM(oi.line_total_paise), 0)::text AS void_value_paise,
         COUNT(*) FILTER (WHERE oi.is_post_fire_void = true)::int AS post_fire_void_count,
         COALESCE(SUM(CASE WHEN oi.is_post_fire_void = true THEN oi.line_total_paise ELSE 0 END), 0)::text AS post_fire_void_value_paise
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
       WHERE oi.org_id = $1
         AND o.outlet_id = $2
         AND oi.status = 'CANCELLED'
         AND oi.voided_at >= $3::timestamptz
         AND oi.voided_at <= $4::timestamptz`,
      [params.orgId, params.outletId, params.windowStartIso, params.windowEndIso],
    );

    // 1) Multi-tender rows (authoritative split counter payments from payment_tenders)
    const { rows: ptRows } = await db.query<{
      pt_cash_paise: string;
      pt_counter_upi_paise: string;
      pt_card_paise: string;
      pt_online_gateway_paise: string;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN method = 'CASH' THEN amount_paise ELSE 0 END), 0)::text AS pt_cash_paise,
         COALESCE(SUM(CASE WHEN method = 'COUNTER_UPI' THEN amount_paise ELSE 0 END), 0)::text AS pt_counter_upi_paise,
         COALESCE(SUM(CASE WHEN method = 'CARD' THEN amount_paise ELSE 0 END), 0)::text AS pt_card_paise,
         COALESCE(SUM(CASE WHEN method = 'ONLINE_GATEWAY' THEN amount_paise ELSE 0 END), 0)::text AS pt_online_gateway_paise
       FROM payment_tenders
       WHERE org_id = $1
         AND outlet_id = $2
         AND created_at >= $3::timestamptz
         AND created_at <= $4::timestamptz`,
      [params.orgId, params.outletId, params.windowStartIso, params.windowEndIso],
    );

    // 2) Legacy CASH_PAYMENT_APPROVED audit logs (strictly CASH — excludes DIRECT_UPI_STAFF / non-cash methods)
    const { rows: legacyCashRows } = await db.query<{ legacy_cash_paise: string }>(
      `SELECT COALESCE(SUM((al.metadata->>'amount_paise')::bigint), 0)::text AS legacy_cash_paise
       FROM audit_logs al
       WHERE al.org_id = $1
         AND al.action = 'CASH_PAYMENT_APPROVED'
         AND al.metadata->>'outlet_id' = $2
         AND COALESCE(al.metadata->>'method', 'CASH') = 'CASH'
         AND NOT EXISTS (
           SELECT 1 FROM payments legacy_pay
           WHERE legacy_pay.id = NULLIF(al.metadata->>'payment_id', '')::uuid
             AND legacy_pay.org_id = al.org_id
             AND legacy_pay.method::text <> 'CASH'
         )
         AND al.created_at >= $3::timestamptz
         AND al.created_at <= $4::timestamptz`,
      [params.orgId, params.outletId, params.windowStartIso, params.windowEndIso],
    );

    // 3) Legacy non-cash payments + customer gateway webhooks (excludes provider='counter_pos' and staff CASH)
    const { rows: legacyPayRows } = await db.query<{
      legacy_counter_upi_paise: string;
      legacy_card_paise: string;
      legacy_online_paise: string;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN p.provider = 'staff' AND p.method::text IN ('UPI', 'DIRECT_UPI', 'DIRECT_UPI_STAFF') THEN p.amount_paise ELSE 0 END), 0)::text AS legacy_counter_upi_paise,
         COALESCE(SUM(CASE WHEN p.provider != 'counter_pos' AND (p.method = 'CARD' OR (p.provider = 'staff' AND p.method::text = 'PAY_AT_COUNTER')) THEN p.amount_paise ELSE 0 END), 0)::text AS legacy_card_paise,
         COALESCE(SUM(CASE WHEN p.provider NOT IN ('counter_pos', 'staff') AND p.method != 'CARD' THEN p.amount_paise ELSE 0 END), 0)::text AS legacy_online_paise
       FROM payments p
       JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
       WHERE p.org_id = $1
         AND o.outlet_id = $2
         AND p.status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
         AND COALESCE(p.settled_at, p.created_at) >= $3::timestamptz
         AND COALESCE(p.settled_at, p.created_at) <= $4::timestamptz`,
      [params.orgId, params.outletId, params.windowStartIso, params.windowEndIso],
    );

    // 4) Subtract SUCCEEDED refunds per settlement channel within the shift window
    const { rows: refundRows } = await db.query<{
      refund_cash_paise: string;
      refund_counter_upi_paise: string;
      refund_card_paise: string;
      refund_online_paise: string;
    }>(
      `SELECT
         COALESCE(SUM(CASE WHEN p.method::text = 'CASH' THEN r.amount_paise ELSE 0 END), 0)::text AS refund_cash_paise,
         COALESCE(SUM(CASE WHEN p.provider = 'staff' AND p.method::text IN ('UPI', 'DIRECT_UPI', 'DIRECT_UPI_STAFF') THEN r.amount_paise ELSE 0 END), 0)::text AS refund_counter_upi_paise,
         COALESCE(SUM(CASE WHEN p.method::text = 'CARD' OR (p.provider = 'staff' AND p.method::text = 'PAY_AT_COUNTER') THEN r.amount_paise ELSE 0 END), 0)::text AS refund_card_paise,
         COALESCE(SUM(CASE WHEN p.provider NOT IN ('staff', 'counter_pos') AND p.method::text != 'CARD' THEN r.amount_paise ELSE 0 END), 0)::text AS refund_online_paise
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id AND p.org_id = r.org_id
       JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
       WHERE r.org_id = $1
         AND o.outlet_id = $2
         AND r.status = 'SUCCEEDED'
         AND r.created_at >= $3::timestamptz
         AND r.created_at <= $4::timestamptz`,
      [params.orgId, params.outletId, params.windowStartIso, params.windowEndIso],
    );

    let floatTopUpPaise = 0;
    let safeDropPaise = 0;
    let pettyCashOutPaise = 0;
    for (const m of params.movements) {
      if (m.movementType === CashDrawerMovementType.FLOAT_TOP_UP) {
        floatTopUpPaise += m.amountPaise;
      } else if (m.movementType === CashDrawerMovementType.SAFE_DROP) {
        safeDropPaise += m.amountPaise;
      } else if (m.movementType === CashDrawerMovementType.PETTY_CASH_OUT) {
        pettyCashOutPaise += m.amountPaise;
      }
    }

    const ord = orderRows[0];
    const vd = voidRows[0];
    const pt = ptRows[0];
    const lc = legacyCashRows[0];
    const lp = legacyPayRows[0];
    const rf = refundRows[0];

    const cashPaise = Math.max(
      0,
      Number(pt?.pt_cash_paise ?? 0) +
        Number(lc?.legacy_cash_paise ?? 0) -
        Number(rf?.refund_cash_paise ?? 0),
    );
    const counterUpiPaise = Math.max(
      0,
      Number(pt?.pt_counter_upi_paise ?? 0) +
        Number(lp?.legacy_counter_upi_paise ?? 0) -
        Number(rf?.refund_counter_upi_paise ?? 0),
    );
    const cardPaise = Math.max(
      0,
      Number(pt?.pt_card_paise ?? 0) +
        Number(lp?.legacy_card_paise ?? 0) -
        Number(rf?.refund_card_paise ?? 0),
    );
    const onlineGatewayPaise = Math.max(
      0,
      Number(pt?.pt_online_gateway_paise ?? 0) +
        Number(lp?.legacy_online_paise ?? 0) -
        Number(rf?.refund_online_paise ?? 0),
    );

    return buildZReportSummary({
      windowStartIso: params.windowStartIso,
      windowEndIso: params.windowEndIso,
      orders: {
        orderCount: Number(ord?.order_count ?? 0),
        paidOrderCount: Number(ord?.paid_order_count ?? 0),
        postpaidOpenOrderCount: Number(ord?.postpaid_open_order_count ?? 0),
        cancelledOrderCount: Number(ord?.cancelled_order_count ?? 0),
        grossSalesPaise: Number(ord?.gross_sales_paise ?? 0),
        discountsPaise: Number(ord?.discounts_paise ?? 0),
        taxablePaise: Number(ord?.taxable_paise ?? 0),
        cgstPaise: Number(ord?.cgst_paise ?? 0),
        sgstPaise: Number(ord?.sgst_paise ?? 0),
        totalTaxPaise: Number(ord?.total_tax_paise ?? 0),
        grandTotalCollectedPaise: Number(ord?.grand_total_collected_paise ?? 0),
      },
      voids: {
        voidCount: Number(vd?.void_count ?? 0),
        voidValuePaise: Number(vd?.void_value_paise ?? 0),
        postFireVoidCount: Number(vd?.post_fire_void_count ?? 0),
        postFireVoidValuePaise: Number(vd?.post_fire_void_value_paise ?? 0),
      },
      tenders: {
        cashPaise,
        counterUpiPaise,
        cardPaise,
        onlineGatewayPaise,
      },
      drawer: {
        openingFloatPaise: params.openingFloatPaise,
        floatTopUpPaise,
        safeDropPaise,
        pettyCashOutPaise,
        countedCashPaise: params.countedCashPaise,
      },
      taxRegime: {
        gstRegime: params.gstRegime ?? 'REGULAR',
        gstMode: params.gstMode ?? 'EXCLUSIVE',
        gstin: params.gstin ?? null,
      },
    });
  }

  async getActiveShift(
    orgId: string,
    requestedOutletId?: string | null,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const outlet = await this.resolveOutletMetaInTx(
        db,
        orgId,
        requestedOutletId,
        staffOutletId,
        false,
      );

      const { rows } = await db.query<ShiftRow>(
        `SELECT cs.*, ou.name AS outlet_name,
                open_su.display_name AS opened_by_name,
                close_su.display_name AS closed_by_name
         FROM cashier_shifts cs
         JOIN outlets ou ON ou.id = cs.outlet_id AND ou.org_id = cs.org_id
         LEFT JOIN staff_users open_su ON open_su.id = cs.opened_by_staff_id AND open_su.org_id = cs.org_id
         LEFT JOIN staff_users close_su ON close_su.id = cs.closed_by_staff_id AND close_su.org_id = cs.org_id
         WHERE cs.org_id = $1 AND cs.outlet_id = $2 AND cs.status = 'OPEN'
         LIMIT 1`,
        [orgId, outlet.id],
      );
      const activeRow = rows[0];
      if (!activeRow) {
        return {
          outletId: outlet.id,
          outletName: outlet.name,
          shift: null,
          movements: [],
          zReport: null,
        };
      }

      const formattedShift = this.formatShift(activeRow);
      const movements = await this.fetchMovementsInTx(db, orgId, formattedShift.id);
      const zReport = await this.computeWindowZReportInTx(db, {
        orgId,
        outletId: outlet.id,
        windowStartIso: formattedShift.openedAt,
        windowEndIso: new Date().toISOString(),
        openingFloatPaise: formattedShift.openingFloatPaise,
        movements,
        countedCashPaise: null,
        gstRegime: outlet.gst_regime,
        gstMode: outlet.gst_mode,
        gstin: outlet.gstin,
      });

      return {
        outletId: outlet.id,
        outletName: outlet.name,
        shift: {
          ...formattedShift,
          expectedCashPaise: zReport.drawerSummary.expectedCashPaise,
        },
        movements,
        zReport,
      };
    });
  }

  async openShift(
    orgId: string,
    actorId: string,
    dto: OpenShiftDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const validActorId = this.toValidUuidOrThrow(actorId, 'staff');
    const requestedOutletId = dto.outletId ?? dto.outlet_id ?? null;
    const openingFloatPaise = Number(dto.openingFloatPaise ?? dto.opening_float_paise ?? 0);

    return withTenantContextRaw(orgId, async (db) => {
      const outlet = await this.resolveOutletMetaInTx(
        db,
        orgId,
        requestedOutletId,
        staffOutletId,
        true,
      );

      const { rows: existingOpen } = await db.query<{ id: string }>(
        `SELECT id FROM cashier_shifts
         WHERE org_id = $1 AND outlet_id = $2 AND status = 'OPEN'
         LIMIT 1`,
        [orgId, outlet.id],
      );
      if (existingOpen[0]) {
        throw domainError(
          ErrorCode.CONFLICT,
          'An open cashier shift already exists for this outlet.',
          409,
        );
      }

      const { rows: seqRows } = await db.query<{ next_num: number }>(
        `SELECT (COALESCE(MAX(shift_number), 0) + 1)::int AS next_num
         FROM cashier_shifts
         WHERE org_id = $1 AND outlet_id = $2`,
        [orgId, outlet.id],
      );
      const nextShiftNumber = Number(seqRows[0]?.next_num ?? 1);

      let insertedRow: ShiftRow | undefined;
      try {
        const res = await db.query<ShiftRow>(
          `INSERT INTO cashier_shifts (
             org_id, outlet_id, shift_number, status, opened_by_staff_id,
             opening_float_paise, opening_notes
           )
           VALUES ($1, $2, $3, 'OPEN', $4, $5, $6)
           RETURNING *`,
          [
            orgId,
            outlet.id,
            nextShiftNumber,
            validActorId,
            openingFloatPaise,
            dto.notes?.trim() || null,
          ],
        );
        insertedRow = res.rows[0];
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === '23505') {
          throw domainError(
            ErrorCode.CONFLICT,
            'An open cashier shift already exists for this outlet.',
            409,
          );
        }
        throw err;
      }

      if (!insertedRow) {
        throw domainError(ErrorCode.INTERNAL_ERROR, 'Failed to create cashier shift.', 500);
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'CASHIER_SHIFT_OPENED', 'cashier_shift', $3, $4::jsonb)`,
        [
          orgId,
          validActorId,
          insertedRow.id,
          JSON.stringify({
            outlet_id: outlet.id,
            shift_number: nextShiftNumber,
            opening_float_paise: openingFloatPaise,
            notes: dto.notes?.trim() || null,
          }),
        ],
      );

      const formatted = this.formatShift({ ...insertedRow, outlet_name: outlet.name });
      return {
        outletId: outlet.id,
        outletName: outlet.name,
        shift: {
          ...formatted,
          expectedCashPaise: openingFloatPaise,
        },
        movements: [],
        zReport: buildZReportSummary({
          windowStartIso: formatted.openedAt,
          windowEndIso: formatted.openedAt,
          orders: {
            orderCount: 0,
            paidOrderCount: 0,
            postpaidOpenOrderCount: 0,
            cancelledOrderCount: 0,
            grossSalesPaise: 0,
            discountsPaise: 0,
            taxablePaise: 0,
            cgstPaise: 0,
            sgstPaise: 0,
            totalTaxPaise: 0,
            grandTotalCollectedPaise: 0,
          },
          voids: {
            voidCount: 0,
            voidValuePaise: 0,
            postFireVoidCount: 0,
            postFireVoidValuePaise: 0,
          },
          tenders: { cashPaise: 0, counterUpiPaise: 0, cardPaise: 0, onlineGatewayPaise: 0 },
          drawer: {
            openingFloatPaise,
            floatTopUpPaise: 0,
            safeDropPaise: 0,
            pettyCashOutPaise: 0,
          },
          taxRegime: {
            gstRegime: outlet.gst_regime ?? 'REGULAR',
            gstMode: outlet.gst_mode ?? 'EXCLUSIVE',
            gstin: outlet.gstin ?? null,
          },
        }),
      };
    });
  }

  async recordDrawerMovement(
    orgId: string,
    shiftId: string,
    actorId: string,
    dto: RecordDrawerMovementDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const validActorId = this.toValidUuidOrThrow(actorId, 'staff');
    const movementType = (dto.movementType ?? dto.movement_type)!;
    const amountPaise = Number(dto.amountPaise ?? dto.amount_paise);
    const reason = dto.reason.trim();
    if (reason.length < 3) {
      throw domainError(
        ErrorCode.VALIDATION_ERROR,
        'Drawer movement reason must be at least 3 non-whitespace characters.',
        400,
      );
    }

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: shiftRows } = await db.query<ShiftRow>(
        `SELECT * FROM cashier_shifts
         WHERE id = $1 AND org_id = $2
         FOR UPDATE`,
        [shiftId, orgId],
      );
      const shift = shiftRows[0];
      if (!shift) {
        throw domainError(ErrorCode.NOT_FOUND, 'Cashier shift not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, shift.outlet_id);
      if (shift.status !== CashierShiftStatus.OPEN) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot record cash drawer movements on a closed shift.',
          409,
        );
      }

      const { rows: movRows } = await db.query<MovementRow>(
        `INSERT INTO cash_drawer_movements (
           org_id, outlet_id, shift_id, movement_type, amount_paise, reason, actor_staff_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [orgId, shift.outlet_id, shift.id, movementType, amountPaise, reason, validActorId],
      );
      const movement = movRows[0]!;

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'CASH_DRAWER_MOVEMENT', 'cashier_shift', $3, $4::jsonb)`,
        [
          orgId,
          validActorId,
          shift.id,
          JSON.stringify({
            outlet_id: shift.outlet_id,
            movement_id: movement.id,
            movement_type: movementType,
            amount_paise: amountPaise,
            reason,
          }),
        ],
      );

      return this.formatMovement(movement);
    });
  }

  async closeShift(
    orgId: string,
    shiftId: string,
    actorId: string,
    dto: CloseShiftDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const validActorId = this.toValidUuidOrThrow(actorId, 'staff');
    const countedCashPaise = Number(dto.countedCashPaise ?? dto.counted_cash_paise ?? 0);
    const denominationBreakdown =
      dto.denominationBreakdown ?? dto.denomination_breakdown ?? null;
    const closingNotes = dto.notes?.trim() || null;

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: shiftRows } = await db.query<ShiftRow>(
        `SELECT cs.*, ou.name AS outlet_name, ou.gst_regime, ou.gst_mode, ou.gstin
         FROM cashier_shifts cs
         JOIN outlets ou ON ou.id = cs.outlet_id AND ou.org_id = cs.org_id
         WHERE cs.id = $1 AND cs.org_id = $2
         FOR UPDATE OF cs`,
        [shiftId, orgId],
      );
      const shiftRow = shiftRows[0] as (ShiftRow & {
        gst_regime?: string | null;
        gst_mode?: string | null;
        gstin?: string | null;
      }) | undefined;
      if (!shiftRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Cashier shift not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, shiftRow.outlet_id);
      if (shiftRow.status !== CashierShiftStatus.OPEN) {
        throw domainError(ErrorCode.CONFLICT, 'Cashier shift is already closed.', 409);
      }

      const closedAtIso = new Date().toISOString();
      const movements = await this.fetchMovementsInTx(db, orgId, shiftRow.id);
      const zReport = await this.computeWindowZReportInTx(db, {
        orgId,
        outletId: shiftRow.outlet_id,
        windowStartIso: new Date(shiftRow.opened_at).toISOString(),
        windowEndIso: closedAtIso,
        openingFloatPaise: Number(shiftRow.opening_float_paise ?? 0),
        movements,
        countedCashPaise,
        gstRegime: shiftRow.gst_regime,
        gstMode: shiftRow.gst_mode,
        gstin: shiftRow.gstin,
      });

      const expectedCashPaise = zReport.drawerSummary.expectedCashPaise;
      const variancePaise = zReport.drawerSummary.variancePaise ?? 0;

      const { rows: updatedRows } = await db.query<ShiftRow>(
        `UPDATE cashier_shifts
         SET status = 'CLOSED',
             closed_by_staff_id = $1,
             closed_at = $2::timestamptz,
             expected_cash_paise = $3,
             counted_cash_paise = $4,
             variance_paise = $5,
             closing_notes = $6,
             denomination_breakdown = $7::jsonb,
             z_report_snapshot = $8::jsonb,
             updated_at = now()
         WHERE id = $9 AND org_id = $10
         RETURNING *`,
        [
          validActorId,
          closedAtIso,
          expectedCashPaise,
          countedCashPaise,
          variancePaise,
          closingNotes,
          denominationBreakdown ? JSON.stringify(denominationBreakdown) : null,
          JSON.stringify(zReport),
          shiftRow.id,
          orgId,
        ],
      );

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'CASHIER_SHIFT_CLOSED', 'cashier_shift', $3, $4::jsonb)`,
        [
          orgId,
          validActorId,
          shiftRow.id,
          JSON.stringify({
            outlet_id: shiftRow.outlet_id,
            shift_number: Number(shiftRow.shift_number),
            expected_cash_paise: expectedCashPaise,
            counted_cash_paise: countedCashPaise,
            variance_paise: variancePaise,
            closing_notes: closingNotes,
          }),
        ],
      );

      const updated = updatedRows[0] ?? shiftRow;
      return {
        shift: this.formatShift({ ...updated, outlet_name: shiftRow.outlet_name }),
        movements,
        zReport,
      };
    });
  }

  async listShifts(
    orgId: string,
    query: { outletId?: string; from?: string; to?: string; limit?: number },
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const outlet = await this.resolveOutletMetaInTx(
        db,
        orgId,
        query.outletId,
        staffOutletId,
        false,
      );

      const conditions = ['cs.org_id = $1', 'cs.outlet_id = $2'];
      const params: unknown[] = [orgId, outlet.id];
      if (query.from) {
        params.push(query.from);
        conditions.push(`cs.opened_at >= $${params.length}::timestamptz`);
      }
      if (query.to) {
        params.push(query.to);
        conditions.push(`cs.opened_at <= $${params.length}::timestamptz`);
      }
      const limit = Math.min(100, Math.max(1, query.limit ?? 30));
      params.push(limit);

      const { rows } = await db.query<ShiftRow>(
        `SELECT cs.*, ou.name AS outlet_name,
                open_su.display_name AS opened_by_name,
                close_su.display_name AS closed_by_name
         FROM cashier_shifts cs
         JOIN outlets ou ON ou.id = cs.outlet_id AND ou.org_id = cs.org_id
         LEFT JOIN staff_users open_su ON open_su.id = cs.opened_by_staff_id AND open_su.org_id = cs.org_id
         LEFT JOIN staff_users close_su ON close_su.id = cs.closed_by_staff_id AND close_su.org_id = cs.org_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY cs.opened_at DESC
         LIMIT $${params.length}`,
        params,
      );

      return {
        outletId: outlet.id,
        outletName: outlet.name,
        shifts: (rows ?? []).map((r) => this.formatShift(r)),
      };
    });
  }

  async getShiftZReport(orgId: string, shiftId: string, staffOutletId?: string | null) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<
        ShiftRow & { gst_regime?: string | null; gst_mode?: string | null; gstin?: string | null }
      >(
        `SELECT cs.*, ou.name AS outlet_name, ou.gst_regime, ou.gst_mode, ou.gstin,
                open_su.display_name AS opened_by_name,
                close_su.display_name AS closed_by_name
         FROM cashier_shifts cs
         JOIN outlets ou ON ou.id = cs.outlet_id AND ou.org_id = cs.org_id
         LEFT JOIN staff_users open_su ON open_su.id = cs.opened_by_staff_id AND open_su.org_id = cs.org_id
         LEFT JOIN staff_users close_su ON close_su.id = cs.closed_by_staff_id AND close_su.org_id = cs.org_id
         WHERE cs.id = $1 AND cs.org_id = $2`,
        [shiftId, orgId],
      );
      const row = rows[0];
      if (!row) {
        throw domainError(ErrorCode.NOT_FOUND, 'Cashier shift not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, row.outlet_id);

      const formatted = this.formatShift(row);
      const movements = await this.fetchMovementsInTx(db, orgId, formatted.id);
      if (formatted.status === CashierShiftStatus.CLOSED && formatted.zReportSnapshot) {
        return {
          shift: formatted,
          movements,
          zReport: formatted.zReportSnapshot,
        };
      }

      const liveReport = await this.computeWindowZReportInTx(db, {
        orgId,
        outletId: formatted.outletId,
        windowStartIso: formatted.openedAt,
        windowEndIso: new Date().toISOString(),
        openingFloatPaise: formatted.openingFloatPaise,
        movements,
        countedCashPaise: formatted.countedCashPaise,
        gstRegime: row.gst_regime,
        gstMode: row.gst_mode,
        gstin: row.gstin,
      });

      return {
        shift: {
          ...formatted,
          expectedCashPaise: liveReport.drawerSummary.expectedCashPaise,
        },
        movements,
        zReport: liveReport,
      };
    });
  }

  async getDailyZReport(
    orgId: string,
    requestedOutletId?: string | null,
    dateStr?: string | null,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const istDate =
      dateStr ||
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const windowStartIso = new Date(`${istDate}T00:00:00.000+05:30`).toISOString();
    const windowEndIso = new Date(`${istDate}T23:59:59.999+05:30`).toISOString();

    return withTenantContextRaw(orgId, async (db) => {
      const outlet = await this.resolveOutletMetaInTx(
        db,
        orgId,
        requestedOutletId,
        staffOutletId,
        false,
      );

      const { rows: shiftRows } = await db.query<ShiftRow>(
        `SELECT cs.*, ou.name AS outlet_name,
                open_su.display_name AS opened_by_name,
                close_su.display_name AS closed_by_name
         FROM cashier_shifts cs
         JOIN outlets ou ON ou.id = cs.outlet_id AND ou.org_id = cs.org_id
         LEFT JOIN staff_users open_su ON open_su.id = cs.opened_by_staff_id AND open_su.org_id = cs.org_id
         LEFT JOIN staff_users close_su ON close_su.id = cs.closed_by_staff_id AND close_su.org_id = cs.org_id
         WHERE cs.org_id = $1
           AND cs.outlet_id = $2
           AND cs.opened_at >= $3::timestamptz
           AND cs.opened_at <= $4::timestamptz
         ORDER BY cs.opened_at ASC`,
        [orgId, outlet.id, windowStartIso, windowEndIso],
      );

      const shifts = (shiftRows ?? []).map((r) => this.formatShift(r));
      const { rows: dayMovements } = await db.query<MovementRow>(
        `SELECT m.id, m.shift_id, m.movement_type, m.amount_paise, m.reason,
                m.actor_staff_id, su.display_name AS actor_name, m.created_at
         FROM cash_drawer_movements m
         LEFT JOIN staff_users su ON su.id = m.actor_staff_id AND su.org_id = m.org_id
         WHERE m.org_id = $1
           AND m.outlet_id = $2
           AND m.created_at >= $3::timestamptz
           AND m.created_at <= $4::timestamptz
         ORDER BY m.created_at ASC`,
        [orgId, outlet.id, windowStartIso, windowEndIso],
      );
      const formattedMovements = (dayMovements ?? []).map((m) => this.formatMovement(m));
      const totalOpeningFloatPaise = shifts.reduce((s, sh) => s + sh.openingFloatPaise, 0);
      const totalCountedCashPaise = shifts.some((sh) => sh.countedCashPaise !== null)
        ? shifts.reduce((sum, sh) => sum + (sh.countedCashPaise ?? 0), 0)
        : null;

      const zReport = await this.computeWindowZReportInTx(db, {
        orgId,
        outletId: outlet.id,
        windowStartIso,
        windowEndIso,
        openingFloatPaise: totalOpeningFloatPaise,
        movements: formattedMovements,
        countedCashPaise: totalCountedCashPaise,
        gstRegime: outlet.gst_regime,
        gstMode: outlet.gst_mode,
        gstin: outlet.gstin,
      });

      return {
        date: istDate,
        timezone: 'Asia/Kolkata',
        outletId: outlet.id,
        outletName: outlet.name,
        windowStartIso,
        windowEndIso,
        shiftsCount: shifts.length,
        closedShiftsCount: shifts.filter((s) => s.status === CashierShiftStatus.CLOSED).length,
        openShiftsCount: shifts.filter((s) => s.status === CashierShiftStatus.OPEN).length,
        shifts,
        movements: formattedMovements,
        zReport,
      };
    });
  }
}
