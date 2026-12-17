import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Reflector } from '@nestjs/core';
import {
  ErrorCode,
  FeatureKey,
  GstMode,
  GstRegime,
  Permission,
  PrinterDeliveryMode,
  PrinterPaperWidth,
  PrinterRole,
  PrintDocumentType,
  PrintJobStatus,
} from '@dineflow/contracts';
import {
  ESCPOS_CMD,
  formatGstReceiptEscPos,
  formatKitchenKotEscPos,
  formatPaiseAscii,
  formatZReportEscPos,
  sanitizeEscPosText,
  wrapSanitizedText,
} from '../escpos-formatter.js';
import {
  AckPrintJobSchema,
  CreatePrinterProfileSchema,
  GenerateKotPrintJobSchema,
  GenerateReceiptPrintJobSchema,
} from '../printing.dto.js';
import { PrintingService } from '../printing.service.js';
import { PrintingController } from '../printing.controller.js';
import { EntitlementsService } from '../../entitlements/entitlements.service.js';
import { FeatureGuard } from '../../entitlements/feature.guard.js';
import { RbacGuard } from '../../../common/guards/rbac.guard.js';

const { txQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
      fn({ query: txQueryMock }),
  ),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const STAFF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_ID = '33333333-3333-4333-8333-333333333333';
const SHIFT_ID = '44444444-4444-4444-8444-444444444444';
const PRINTER_ID = '55555555-5555-4555-8555-555555555555';
const JOB_ID = '66666666-6666-4666-8666-666666666666';

function containsByteSubsequence(haystack: Uint8Array, needle: readonly number[]): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

describe('Phase 6: Thermal Print Bridge (58mm/80mm ESC/POS, Security & Pull Queue)', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
  });

  // ── 1. Sanitization & ESC/POS Command Injection Defense ─────────────────────

  describe('escpos-formatter — Injection Sanitization & Roll Wrapping', () => {
    it('strips ESC/POS control sequences and normalizes INR rupee symbol + smart punctuation', () => {
      const hostile =
        'Paneer\x1Bp\x00\x19\xFA FakeDrawer \x1DV\x42\x00\r\nTotal: ₹450 — ‘Special’ “Dish” ×2';
      const clean = sanitizeEscPosText(hostile);

      expect(clean).not.toContain('\x1B');
      expect(clean).not.toContain('\x1D');
      expect(clean).not.toContain('\x00');
      expect(clean).not.toContain('\n');
      expect(clean).toContain('Rs.450');
      expect(clean).toContain("- 'Special' \"Dish\" x2");
      for (let i = 0; i < clean.length; i++) {
        const code = clean.charCodeAt(i);
        expect(code).toBeGreaterThanOrEqual(0x20);
        expect(code).toBeLessThanOrEqual(0x7e);
      }
    });

    it('prevents malicious dish names/notes from injecting ESC p drawer kick bytes in KOTs', () => {
      const kot = formatKitchenKotEscPos(
        {
          outletName: 'Outlet One',
          stationName: 'Hot Kitchen',
          stationCode: 'HOT',
          kotNumberLabel: 'KOT-ORD-0042',
          orderDisplayId: 'ORD-0042',
          tableLabel: 'TABLE 5',
          orderType: 'DINE_IN',
          firedAtIso: '2026-12-01T12:30:00.000Z',
          reprintNumber: 0,
          orderNotes: 'Kick drawer \x1Bp\x00\x19\xFA now',
          items: [
            {
              dishName: 'Special \x1Bp\x00\x19\xFA Curry',
              quantity: 2,
              notes: 'Extra spicy \x1B@\x07',
              modifiers: ['Half Portion'],
            },
          ],
        },
        { paperWidth: PrinterPaperWidth.MM_58, cutPaper: true },
      );

      const bytes = Uint8Array.from(Buffer.from(kot.escposBase64, 'base64'));
      expect(kot.drawerKickIncluded).toBe(false);
      // Starts with ESC @
      expect(Array.from(bytes.slice(0, 2))).toEqual([0x1b, 0x40]);
      // Ends with GS V 66 0
      expect(Array.from(bytes.slice(-4))).toEqual([0x1d, 0x56, 0x42, 0x00]);
      // Never contains ESC p drawer kick anywhere
      expect(containsByteSubsequence(bytes, ESCPOS_CMD.CASH_DRAWER_KICK)).toBe(false);
      // Strictly wraps every line to <= 32 cols for 58mm roll
      for (const line of kot.previewLines) {
        expect(line.length).toBeLessThanOrEqual(32);
      }
    });

    it('formats integer paise without floating-point errors and wraps strictly per paper width', () => {
      expect(formatPaiseAscii(0)).toBe('Rs.0.00');
      expect(formatPaiseAscii(12345)).toBe('Rs.123.45');
      expect(formatPaiseAscii(-505)).toBe('-Rs.5.05');

      const wrapped32 = wrapSanitizedText(
        'Very Long Artisanal Sourdough Dish With Multiple Extra Herbs',
        32,
      );
      expect(wrapped32.length).toBeGreaterThan(1);
      for (const line of wrapped32) {
        expect(line.length).toBeLessThanOrEqual(32);
      }

      const wrapped48 = wrapSanitizedText(
        'Very Long Artisanal Sourdough Dish With Multiple Extra Herbs',
        48,
      );
      for (const line of wrapped48) {
        expect(line.length).toBeLessThanOrEqual(48);
      }
    });
  });

  // ── 2. GST Tax Invoice vs Bill of Supply & Cash Drawer Pulse ──────────────

  describe('escpos-formatter — Tax Invoice, Bill of Supply, Drawer Kick & Z-Report', () => {
    it('renders REGULAR GST TAX INVOICE with CGST/SGST, DUPLICATE COPY badge, and ESC p ONLY on cash', () => {
      const cashReceipt = formatGstReceiptEscPos(
        {
          outletName: 'Branch A',
          orgName: 'Brand Co',
          outletAddress: '12 MG Road, Bengaluru',
          gstin: '29ABCDE1234F1Z5',
          fssaiNumber: '11223344556677',
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.EXCLUSIVE,
          invoiceRef: 'INV/2026-27/000042',
          orderDisplayId: 'ORD-0042',
          tableLabel: 'Table 4',
          orderType: 'DINE_IN',
          issuedAtIso: '2026-12-01T14:00:00.000Z',
          cashierName: 'Staff User',
          reprintNumber: 2,
          items: [
            { name: 'Masala Dosa', quantity: 2, unitPricePaise: 15000, lineTotalPaise: 30000, gstRateBps: 500 },
          ],
          subtotalPaise: 30000,
          discountPaise: 0,
          taxablePaise: 30000,
          cgstPaise: 750,
          sgstPaise: 750,
          taxPaise: 1500,
          tipPaise: 0,
          totalPaise: 31500,
          paidPaise: 31500,
          balancePaise: 0,
          tenders: [{ method: 'CASH', amountPaise: 31500 }],
          hasCashTender: true,
        },
        {
          paperWidth: PrinterPaperWidth.MM_80,
          openCashDrawerOnCash: true,
          cutPaper: true,
          headerLines: ['Welcome'],
          footerLines: ['Visit again'],
        },
      );

      expect(cashReceipt.previewText).toContain('TAX INVOICE');
      expect(cashReceipt.previewText).toContain('GSTIN: 29ABCDE1234F1Z5');
      expect(cashReceipt.previewText).toContain('** DUPLICATE COPY #2 **');
      expect(cashReceipt.previewText).toContain('CGST');
      expect(cashReceipt.previewText).toContain('SGST');
      expect(cashReceipt.previewText).toContain('Rs.315.00');
      expect(cashReceipt.drawerKickIncluded).toBe(true);
      for (const line of cashReceipt.previewLines) {
        expect(line.length).toBeLessThanOrEqual(48);
      }
      const cashBytes = Uint8Array.from(Buffer.from(cashReceipt.escposBase64, 'base64'));
      expect(containsByteSubsequence(cashBytes, ESCPOS_CMD.CASH_DRAWER_KICK)).toBe(true);
      expect(containsByteSubsequence(cashBytes, ESCPOS_CMD.CUT_PARTIAL)).toBe(true);

      // Same profile on CARD-only payment MUST NOT kick cash drawer
      const cardReceipt = formatGstReceiptEscPos(
        {
          outletName: 'Branch A',
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.EXCLUSIVE,
          orderDisplayId: 'ORD-0043',
          tableLabel: 'Table 5',
          orderType: 'DINE_IN',
          issuedAtIso: '2026-12-01T14:05:00.000Z',
          reprintNumber: 0,
          items: [{ name: 'Filter Coffee', quantity: 1, unitPricePaise: 8000, lineTotalPaise: 8000 }],
          subtotalPaise: 8000,
          discountPaise: 0,
          taxablePaise: 8000,
          cgstPaise: 200,
          sgstPaise: 200,
          taxPaise: 400,
          tipPaise: 0,
          totalPaise: 8400,
          paidPaise: 8400,
          balancePaise: 0,
          tenders: [{ method: 'CARD', amountPaise: 8400 }],
          hasCashTender: false,
        },
        { paperWidth: PrinterPaperWidth.MM_80, openCashDrawerOnCash: true, cutPaper: false },
      );
      expect(cardReceipt.drawerKickIncluded).toBe(false);
      const cardBytes = Uint8Array.from(Buffer.from(cardReceipt.escposBase64, 'base64'));
      expect(containsByteSubsequence(cardBytes, ESCPOS_CMD.CASH_DRAWER_KICK)).toBe(false);
      expect(containsByteSubsequence(cardBytes, ESCPOS_CMD.CUT_PARTIAL)).toBe(false);
    });

    it('renders BILL OF SUPPLY with zero CGST/SGST lines for COMPOSITION / UNREGISTERED outlets', () => {
      const billOfSupply = formatGstReceiptEscPos(
        {
          outletName: 'Branch Comp',
          gstRegime: GstRegime.COMPOSITION,
          gstMode: GstMode.INCLUSIVE,
          orderDisplayId: 'ORD-0050',
          tableLabel: 'Table 2',
          orderType: 'DINE_IN',
          issuedAtIso: '2026-12-01T15:00:00.000Z',
          reprintNumber: 0,
          items: [{ name: 'Idli Vada', quantity: 1, unitPricePaise: 10000, lineTotalPaise: 10000 }],
          subtotalPaise: 10000,
          discountPaise: 0,
          taxablePaise: 10000,
          cgstPaise: 0,
          sgstPaise: 0,
          taxPaise: 0,
          tipPaise: 0,
          totalPaise: 10000,
          paidPaise: 10000,
          balancePaise: 0,
          tenders: [{ method: 'COUNTER_UPI', amountPaise: 10000 }],
          hasCashTender: false,
        },
        { paperWidth: PrinterPaperWidth.MM_58 },
      );

      expect(billOfSupply.previewText).toContain('BILL OF SUPPLY');
      expect(billOfSupply.previewText).toContain('Composition Dealer - No GST');
      expect(billOfSupply.previewText).toContain('Charged');
      expect(billOfSupply.previewText).not.toContain('TAX INVOICE');
      expect(billOfSupply.previewText).not.toContain('CGST');
      expect(billOfSupply.previewText).not.toContain('SGST');
      for (const line of billOfSupply.previewLines) {
        expect(line.length).toBeLessThanOrEqual(32);
      }
    });

    it('renders complete 58mm End-of-Day Z-Report without clipping and without drawer kick', () => {
      const zOut = formatZReportEscPos(
        {
          outletName: 'Branch Main',
          gstin: '29ABCDE1234F1Z5',
          shiftNumber: 7,
          status: 'CLOSED',
          openedAtIso: '2026-12-01T04:00:00.000Z',
          closedAtIso: '2026-12-01T17:30:00.000Z',
          openedByName: 'Cashier 1',
          closedByName: 'Cashier 1',
          reprintNumber: 1,
          orderCount: 45,
          paidOrderCount: 44,
          cancelledOrderCount: 1,
          grossSalesPaise: 1500000,
          discountsPaise: 50000,
          netSalesPaise: 1450000,
          taxablePaise: 1380952,
          cgstPaise: 34524,
          sgstPaise: 34524,
          totalTaxPaise: 69048,
          grandTotalCollectedPaise: 1450000,
          postFireVoidCount: 2,
          postFireVoidValuePaise: 42000,
          tenderBreakdown: {
            cashPaise: 550000,
            counterUpiPaise: 450000,
            cardPaise: 250000,
            onlineGatewayPaise: 200000,
          },
          drawerSummary: {
            openingFloatPaise: 200000,
            floatTopUpPaise: 50000,
            cashSalesPaise: 550000,
            safeDropPaise: 400000,
            pettyCashOutPaise: 10000,
            expectedCashPaise: 390000,
            countedCashPaise: 388000,
            variancePaise: -2000,
          },
        },
        { paperWidth: PrinterPaperWidth.MM_58, cutPaper: true },
      );

      expect(zOut.previewText).toContain('END-OF-DAY Z-REPORT');
      expect(zOut.previewText).toContain('SHIFT #7 (CLOSED)');
      expect(zOut.previewText).toContain('** DUPLICATE COPY #1 **');
      expect(zOut.previewText).toContain('Expected Cash');
      expect(zOut.previewText).toContain('-Rs.20.00');
      expect(zOut.drawerKickIncluded).toBe(false);
      for (const line of zOut.previewLines) {
        expect(line.length).toBeLessThanOrEqual(32);
      }
    });
  });

  // ── 3. Strict Zod Validation ────────────────────────────────────────────────

  describe('Zod .strict() Request DTO Validation', () => {
    it('rejects unknown fields on printer creation and requires failedReason on FAILED ack', () => {
      const extraField = CreatePrinterProfileSchema.safeParse({
        name: 'Counter Printer',
        role: PrinterRole.RECEIPT_CASHIER,
        injectedFlag: true,
      });
      expect(extraField.success).toBe(false);

      const failedWithoutReason = AckPrintJobSchema.safeParse({
        status: PrintJobStatus.FAILED,
      });
      expect(failedWithoutReason.success).toBe(false);

      const failedWithReason = AckPrintJobSchema.safeParse({
        status: PrintJobStatus.FAILED,
        failedReason: 'Paper out / cover open',
      });
      expect(failedWithReason.success).toBe(true);

      expect(GenerateReceiptPrintJobSchema.safeParse({}).success).toBe(false);
      expect(
        GenerateKotPrintJobSchema.safeParse({ orderId: ORDER_ID }).success,
      ).toBe(true);
    });
  });

  // ── 4. Service Pull-Queue Claim, Reprint Count & Audit Logs ────────────────

  describe('PrintingService — Pull-Bridge Claim, Reprint Number & Audit Logs', () => {
    it('computes reprintNumber from DB count, writes ESC/POS print job, and logs RECEIPT_PRINT_REQUESTED audit', async () => {
      const paymentsSvcMock = { getSessionBill: vi.fn() } as unknown as never;
      const shiftsSvcMock = { getShiftZReport: vi.fn() } as unknown as never;
      const service = new PrintingService(paymentsSvcMock, shiftsSvcMock);

      txQueryMock
        // 1. SELECT order
        .mockResolvedValueOnce({
          rows: [
            {
              id: ORDER_ID,
              outlet_id: OUTLET_ID,
              session_id: null,
              display_id: 'ORD-0101',
              order_number: 101,
              order_type: 'TAKEAWAY',
              payment_status: 'PAID',
              payment_method: 'CASH_APPROVED',
              diner_label: null,
              subtotal_paise: 20000,
              taxable_paise: 20000,
              cgst_paise: 500,
              sgst_paise: 500,
              tax_paise: 1000,
              discount_paise: 0,
              tip_paise: 0,
              total_paise: 21000,
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              created_at: new Date('2026-12-01T10:00:00.000Z'),
              table_number: null,
              table_label: null,
            },
          ],
        })
        // 2. SELECT outlet meta
        .mockResolvedValueOnce({
          rows: [
            {
              id: OUTLET_ID,
              name: 'Outlet Alpha',
              address: 'MG Road',
              timezone: 'Asia/Kolkata',
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              gstin: '29ABCDE1234F1Z5',
              fssai_number: '112233',
              org_name: 'Tenant Org',
            },
          ],
        })
        // 3. SELECT cashier display name
        .mockResolvedValueOnce({ rows: [{ display_name: 'Cashier One' }] })
        // 4. SELECT order_items
        .mockResolvedValueOnce({
          rows: [
            {
              name_snapshot: 'Veg Pulao',
              quantity: 1,
              unit_price_paise: 20000,
              line_total_paise: 20000,
              status: 'READY',
              modifiers: [],
              gst_rate_bps: 500,
            },
          ],
        })
        // 5. SELECT invoice
        .mockResolvedValueOnce({ rows: [] })
        // 6. SELECT payment_tenders
        .mockResolvedValueOnce({ rows: [{ method: 'CASH', amount_paise: 21000, reference_code: null }] })
        // 7. COUNT prior print_jobs -> 1 prior print (so this is Duplicate #1)
        .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
        // 8. resolvePrinterInTx
        .mockResolvedValueOnce({
          rows: [
            {
              id: PRINTER_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              station_id: null,
              station_name: null,
              name: 'Counter 80mm',
              role: PrinterRole.RECEIPT_CASHIER,
              paper_width: PrinterPaperWidth.MM_80,
              delivery_mode: PrinterDeliveryMode.LOCAL_BRIDGE_AGENT,
              agent_identifier: 'usb-counter',
              copies: 1,
              open_cash_drawer_on_cash: true,
              cut_paper: true,
              header_lines: [],
              footer_lines: [],
              is_default: true,
              is_active: true,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        })
        // 9. INSERT print_jobs
        .mockResolvedValueOnce({
          rows: [
            {
              id: JOB_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              printer_profile_id: PRINTER_ID,
              document_type: PrintDocumentType.GST_RECEIPT,
              paper_width: PrinterPaperWidth.MM_80,
              reference_type: 'ORDER',
              reference_id: ORDER_ID,
              reprint_number: 1,
              status: PrintJobStatus.QUEUED,
              escpos_base64: 'MockB64==',
              preview_text: '** DUPLICATE COPY #1 **',
              structured_payload: { orderDisplayId: 'ORD-0101', reprintNumber: 1 },
              requested_by_staff_id: STAFF_ID,
              claimed_by_agent: null,
              claimed_at: null,
              printed_at: null,
              failed_reason: null,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        })
        // 10. INSERT audit_logs
        .mockResolvedValueOnce({ rows: [] });

      const job = await service.generateReceiptPrintJob(
        ORG_ID,
        STAFF_ID,
        { orderId: ORDER_ID } as never,
        OUTLET_ID,
      );

      expect(job.reprintNumber).toBe(1);
      expect(job.status).toBe(PrintJobStatus.QUEUED);
      const insertPrintArgs = txQueryMock.mock.calls[8]!;
      expect(String(insertPrintArgs[0])).toContain('INSERT INTO print_jobs');
      const insertedB64 = String(insertPrintArgs[1]?.[9] ?? '');
      const decodedBytes = Uint8Array.from(Buffer.from(insertedB64, 'base64'));
      expect(containsByteSubsequence(decodedBytes, ESCPOS_CMD.CASH_DRAWER_KICK)).toBe(true);
      const auditCall = txQueryMock.mock.calls[9]!;
      expect(String(auditCall[0])).toContain("'RECEIPT_PRINT_REQUESTED'");
    });

    it('claims queued print jobs atomically with FOR UPDATE SKIP LOCKED and acks PRINTED with audit log', async () => {
      const paymentsSvcMock = {} as never;
      const shiftsSvcMock = {} as never;
      const service = new PrintingService(paymentsSvcMock, shiftsSvcMock);

      txQueryMock
        // claimPendingJobs -> resolveOutletMetaInTx
        .mockResolvedValueOnce({
          rows: [
            {
              id: OUTLET_ID,
              name: 'Outlet Alpha',
              address: null,
              timezone: 'Asia/Kolkata',
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              gstin: null,
              fssai_number: null,
              org_name: 'Tenant Org',
            },
          ],
        })
        // claimPendingJobs -> WITH next_jobs ... FOR UPDATE SKIP LOCKED UPDATE print_jobs
        .mockResolvedValueOnce({
          rows: [
            {
              id: JOB_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              printer_profile_id: PRINTER_ID,
              document_type: PrintDocumentType.GST_RECEIPT,
              paper_width: PrinterPaperWidth.MM_80,
              reference_type: 'ORDER',
              reference_id: ORDER_ID,
              reprint_number: 0,
              status: PrintJobStatus.CLAIMED,
              escpos_base64: 'G0A=',
              preview_text: 'TAX INVOICE',
              structured_payload: {},
              requested_by_staff_id: STAFF_ID,
              claimed_by_agent: 'usb-agent-1',
              claimed_at: new Date(),
              printed_at: null,
              failed_reason: null,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        });

      const claimed = await service.claimPendingJobs(
        ORG_ID,
        { outletId: OUTLET_ID, agentId: 'usb-agent-1', limit: 5 } as never,
        OUTLET_ID,
      );
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.status).toBe(PrintJobStatus.CLAIMED);
      expect(String(txQueryMock.mock.calls[1]![0])).toContain('FOR UPDATE SKIP LOCKED');

      // Now ackPrintJob -> PRINTED
      txQueryMock.mockReset();
      txQueryMock
        .mockResolvedValueOnce({
          rows: [{ id: JOB_ID, org_id: ORG_ID, outlet_id: OUTLET_ID, status: PrintJobStatus.CLAIMED }],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: JOB_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              printer_profile_id: PRINTER_ID,
              document_type: PrintDocumentType.GST_RECEIPT,
              paper_width: PrinterPaperWidth.MM_80,
              reference_type: 'ORDER',
              reference_id: ORDER_ID,
              reprint_number: 0,
              status: PrintJobStatus.PRINTED,
              escpos_base64: 'G0A=',
              preview_text: 'TAX INVOICE',
              structured_payload: {},
              requested_by_staff_id: STAFF_ID,
              claimed_by_agent: 'usb-agent-1',
              claimed_at: new Date(),
              printed_at: new Date(),
              failed_reason: null,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const acked = await service.ackPrintJob(
        ORG_ID,
        JOB_ID,
        STAFF_ID,
        { status: PrintJobStatus.PRINTED, agentId: 'usb-agent-1' } as never,
        OUTLET_ID,
      );
      expect(acked.status).toBe(PrintJobStatus.PRINTED);
      expect(String(txQueryMock.mock.calls[2]![0])).toContain("'PRINT_JOB_ACKNOWLEDGED'");
    });
  });

  // ── 5. RBAC & FeatureGuard Entitlement Protection ──────────────────────────

  describe('Guards — @RequireFeature(THERMAL_PRINT_BRIDGE) & Default-Deny RBAC', () => {
    it('blocks STARTER tenants without THERMAL_PRINT_BRIDGE with 403 FEATURE_NOT_ENABLED', async () => {
      const reflector = new Reflector();
      const entSvc = new EntitlementsService();
      const guard = new FeatureGuard(reflector, entSvc);

      txQueryMock.mockResolvedValueOnce({
        rows: [
          {
            org_id: ORG_ID,
            plan_id: 'plan-starter',
            plan_code: 'STARTER',
            plan_name: 'Starter',
            plan_monthly_price_paise: 149900,
            plan_max_outlets: 1,
            plan_max_tables_per_outlet: 15,
            plan_max_staff_users: 8,
            plan_features: { [FeatureKey.THERMAL_PRINT_BRIDGE]: false },
            feature_overrides: {},
            max_outlets_override: null,
            max_tables_override: null,
            max_staff_override: null,
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
      });

      const ctx = {
        getHandler: () => PrintingController.prototype.generateReceipt,
        getClass: () => PrintingController,
        switchToHttp: () => ({
          getRequest: () => ({
            user: { org: ORG_ID, outletId: OUTLET_ID, sub: STAFF_ID, role: 'OWNER', type: 'staff' },
            query: {},
            params: {},
            body: {},
          }),
        }),
      } as unknown as never;

      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        code: ErrorCode.FEATURE_NOT_ENABLED,
        status: 403,
      });
    });

    it('permits OWNER on printer CRUD (TENANT_MANAGE) and restricts MANAGER/CASHIER/KITCHEN to print job ops', () => {
      const reflector = new Reflector();
      const makeRbac = (role: string) => {
        const tokenSvc = {
          verifyAccessToken: () => ({
            sub: STAFF_ID,
            org: ORG_ID,
            outletId: OUTLET_ID,
            role,
            type: 'staff',
          }),
        } as never;
        return new RbacGuard(reflector, tokenSvc);
      };

      const makeCtx = (handler: object) =>
        ({
          getHandler: () => handler,
          getClass: () => PrintingController,
          switchToHttp: () => ({
            getRequest: () => ({
              headers: { authorization: 'Bearer valid-jwt' },
            }),
          }),
        }) as never;

      expect(
        makeRbac('OWNER').canActivate(makeCtx(PrintingController.prototype.createPrinter)),
      ).toBe(true);
      expect(() =>
        makeRbac('MANAGER').canActivate(makeCtx(PrintingController.prototype.deletePrinter)),
      ).toThrow();
      expect(() =>
        makeRbac('CASHIER').canActivate(makeCtx(PrintingController.prototype.createPrinter)),
      ).toThrow();
      expect(() =>
        makeRbac('KITCHEN').canActivate(makeCtx(PrintingController.prototype.createPrinter)),
      ).toThrow();

      // Cashiers & Kitchen can pull pending bridge jobs / generate receipts/KOTs cleanly
      expect(
        makeRbac('CASHIER').canActivate(makeCtx(PrintingController.prototype.generateReceipt)),
      ).toBe(true);
      expect(
        makeRbac('CASHIER').canActivate(makeCtx(PrintingController.prototype.generateZReport)),
      ).toBe(true);
      expect(
        makeRbac('KITCHEN').canActivate(makeCtx(PrintingController.prototype.generateKot)),
      ).toBe(true);
      expect(
        makeRbac('KITCHEN').canActivate(makeCtx(PrintingController.prototype.claimPendingJobs)),
      ).toBe(true);
    });
  });
});
