import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildZReportCsv,
  computeDenominationTotalPaise,
  formatShiftVariance,
  sanitizeCsvCell,
  type ZReportSnapshotUi,
} from './shift-utils.ts';

describe('shift-utils — Denomination Math, Variance Formatting & Z-Report CSV Security', () => {
  it('computes Indian denomination totals strictly in integer paise without float drift', () => {
    const total = computeDenominationTotalPaise({
      '500': 4, // 200000
      '200': 3, //  60000
      '100': 5, //  50000
      '50': 2,  //  10000
      '20': 5,  //  10000
      '10': 6,  //   6000
      '5': 4,   //   2000
      '2': 3,   //    600
      '1': 4,   //    400
      '999': 10, // unknown note ignored cleanly
    });
    assert.equal(total, 339000);
  });

  it('classifies balanced, overage (+), shortage (-), and pending cash variances cleanly', () => {
    const balanced = formatShiftVariance(0);
    assert.equal(balanced.kind, 'BALANCED');
    assert.equal(balanced.color, '#10b981');

    const over = formatShiftVariance(15000);
    assert.equal(over.kind, 'OVER');
    assert.equal(over.color, '#38bdf8');
    assert.ok(over.label.includes('+₹150'));

    const short = formatShiftVariance(-2550);
    assert.equal(short.kind, 'SHORT');
    assert.equal(short.color, '#f87171');
    assert.ok(short.label.includes('-₹25.5'));

    const pending = formatShiftVariance(null);
    assert.equal(pending.kind, 'PENDING');
  });

  it('neutralizes CSV formula injection prefixes and formats RFC-4180 quotes accurately', () => {
    assert.equal(sanitizeCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
    assert.equal(sanitizeCsvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");
    assert.equal(sanitizeCsvCell('-100'), "'-100");
    assert.equal(sanitizeCsvCell('@evil'), "'@evil");
    assert.equal(sanitizeCsvCell('Cafe, Indiranagar'), '"Cafe, Indiranagar"');

    const snapshot: ZReportSnapshotUi = {
      windowStartIso: '2026-12-02T04:00:00.000Z',
      windowEndIso: '2026-12-02T14:00:00.000Z',
      orderCount: 12,
      paidOrderCount: 10,
      postpaidOpenOrderCount: 1,
      cancelledOrderCount: 1,
      grossSalesPaise: 500000,
      discountsPaise: 20000,
      netSalesPaise: 480000,
      taxablePaise: 480000,
      cgstPaise: 12000,
      sgstPaise: 12000,
      totalTaxPaise: 24000,
      grandTotalCollectedPaise: 504000,
      voidCount: 1,
      voidValuePaise: 15000,
      postFireVoidCount: 1,
      postFireVoidValuePaise: 15000,
      tenderBreakdown: {
        cashPaise: 204000,
        counterUpiPaise: 150000,
        cardPaise: 100000,
        onlineGatewayPaise: 50000,
        totalCollectedPaise: 504000,
      },
      drawerSummary: {
        openingFloatPaise: 100000,
        cashSalesPaise: 204000,
        floatTopUpPaise: 20000,
        safeDropPaise: 50000,
        pettyCashOutPaise: 10000,
        expectedCashPaise: 264000,
        countedCashPaise: 264000,
        variancePaise: 0,
      },
      taxBreakdownByRegime: {
        gstRegime: 'REGULAR',
        gstMode: 'EXCLUSIVE',
        gstin: '27AAAAA0000A1Z5',
      },
    };

    const csv = buildZReportCsv({
      title: '=SUM(A1) Daily Close',
      zReport: snapshot,
      outletName: 'Main Outlet, Ground Floor',
      shiftNumber: 3,
    });
    assert.ok(csv.includes("Report,'=SUM(A1) Daily Close"));
    assert.ok(csv.includes('"Main Outlet, Ground Floor"'));
    assert.ok(csv.includes('Drawer Expected Cash (paise),264000'));
  });
});
