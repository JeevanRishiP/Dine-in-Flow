/**
 * Pure Z-Report & Shift Drawer Variance Calculation Engine (Phase 5)
 * Zero side effects; all monetary arithmetic strictly in integer minor units (paise).
 */

export interface ExpectedCashInput {
  openingFloatPaise: number;
  cashSalesPaise: number;
  floatTopUpPaise: number;
  safeDropPaise: number;
  pettyCashOutPaise: number;
}

export interface ZReportOrderMetricsInput {
  orderCount: number;
  paidOrderCount: number;
  postpaidOpenOrderCount: number;
  cancelledOrderCount: number;
  grossSalesPaise: number;
  discountsPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalTaxPaise: number;
  grandTotalCollectedPaise: number;
}

export interface ZReportVoidMetricsInput {
  voidCount: number;
  voidValuePaise: number;
  postFireVoidCount: number;
  postFireVoidValuePaise: number;
}

export interface ZReportTenderBreakdown {
  cashPaise: number;
  counterUpiPaise: number;
  cardPaise: number;
  onlineGatewayPaise: number;
  totalCollectedPaise: number;
}

export interface ZReportDrawerSummary {
  openingFloatPaise: number;
  cashSalesPaise: number;
  floatTopUpPaise: number;
  safeDropPaise: number;
  pettyCashOutPaise: number;
  expectedCashPaise: number;
  countedCashPaise: number | null;
  variancePaise: number | null;
}

export interface ZReportSnapshot {
  windowStartIso: string;
  windowEndIso: string;
  orderCount: number;
  paidOrderCount: number;
  postpaidOpenOrderCount: number;
  cancelledOrderCount: number;
  grossSalesPaise: number;
  discountsPaise: number;
  netSalesPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalTaxPaise: number;
  grandTotalCollectedPaise: number;
  voidCount: number;
  voidValuePaise: number;
  postFireVoidCount: number;
  postFireVoidValuePaise: number;
  tenderBreakdown: ZReportTenderBreakdown;
  drawerSummary: ZReportDrawerSummary;
  taxBreakdownByRegime: {
    gstRegime: string;
    gstMode: string;
    gstin: string | null;
  };
}

function toIntPaise(v: number | null | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.round(v);
}

/**
 * Expected Cash in Drawer = Opening Float + Cash Sales + Float Top-Ups - Safe Drops - Petty Cash Out.
 */
export function computeExpectedCashPaise(input: ExpectedCashInput): number {
  return (
    toIntPaise(input.openingFloatPaise) +
    toIntPaise(input.cashSalesPaise) +
    toIntPaise(input.floatTopUpPaise) -
    toIntPaise(input.safeDropPaise) -
    toIntPaise(input.pettyCashOutPaise)
  );
}

/**
 * Signed integer variance: counted - expected (negative = shortage, positive = overage).
 */
export function computeShiftVariancePaise(
  countedCashPaise: number,
  expectedCashPaise: number,
): number {
  return toIntPaise(countedCashPaise) - toIntPaise(expectedCashPaise);
}

export function buildZReportSummary(params: {
  windowStartIso: string;
  windowEndIso: string;
  orders: ZReportOrderMetricsInput;
  voids: ZReportVoidMetricsInput;
  tenders: Omit<ZReportTenderBreakdown, 'totalCollectedPaise'>;
  drawer: {
    openingFloatPaise: number;
    floatTopUpPaise: number;
    safeDropPaise: number;
    pettyCashOutPaise: number;
    countedCashPaise?: number | null;
  };
  taxRegime: {
    gstRegime: string;
    gstMode: string;
    gstin: string | null;
  };
}): ZReportSnapshot {
  const grossSalesPaise = Math.max(0, toIntPaise(params.orders.grossSalesPaise));
  const discountsPaise = Math.max(0, toIntPaise(params.orders.discountsPaise));
  const netSalesPaise = Math.max(0, grossSalesPaise - discountsPaise);
  const taxablePaise = Math.max(0, toIntPaise(params.orders.taxablePaise));
  const totalTaxPaise = Math.max(0, toIntPaise(params.orders.totalTaxPaise));
  let cgstPaise = Math.max(0, toIntPaise(params.orders.cgstPaise));
  let sgstPaise = Math.max(0, toIntPaise(params.orders.sgstPaise));
  if (cgstPaise + sgstPaise !== totalTaxPaise) {
    cgstPaise = Math.floor(totalTaxPaise / 2);
    sgstPaise = totalTaxPaise - cgstPaise;
  }

  const cashPaise = Math.max(0, toIntPaise(params.tenders.cashPaise));
  const counterUpiPaise = Math.max(0, toIntPaise(params.tenders.counterUpiPaise));
  const cardPaise = Math.max(0, toIntPaise(params.tenders.cardPaise));
  const onlineGatewayPaise = Math.max(0, toIntPaise(params.tenders.onlineGatewayPaise));
  const totalCollectedPaise = cashPaise + counterUpiPaise + cardPaise + onlineGatewayPaise;

  const expectedCashPaise = computeExpectedCashPaise({
    openingFloatPaise: params.drawer.openingFloatPaise,
    cashSalesPaise: cashPaise,
    floatTopUpPaise: params.drawer.floatTopUpPaise,
    safeDropPaise: params.drawer.safeDropPaise,
    pettyCashOutPaise: params.drawer.pettyCashOutPaise,
  });

  const countedCashPaise =
    params.drawer.countedCashPaise !== undefined && params.drawer.countedCashPaise !== null
      ? Math.max(0, toIntPaise(params.drawer.countedCashPaise))
      : null;
  const variancePaise =
    countedCashPaise !== null ? computeShiftVariancePaise(countedCashPaise, expectedCashPaise) : null;

  return {
    windowStartIso: params.windowStartIso,
    windowEndIso: params.windowEndIso,
    orderCount: Math.max(0, Math.trunc(params.orders.orderCount)),
    paidOrderCount: Math.max(0, Math.trunc(params.orders.paidOrderCount)),
    postpaidOpenOrderCount: Math.max(0, Math.trunc(params.orders.postpaidOpenOrderCount)),
    cancelledOrderCount: Math.max(0, Math.trunc(params.orders.cancelledOrderCount)),
    grossSalesPaise,
    discountsPaise,
    netSalesPaise,
    taxablePaise,
    cgstPaise,
    sgstPaise,
    totalTaxPaise,
    grandTotalCollectedPaise: totalCollectedPaise,
    voidCount: Math.max(0, Math.trunc(params.voids.voidCount)),
    voidValuePaise: Math.max(0, toIntPaise(params.voids.voidValuePaise)),
    postFireVoidCount: Math.max(0, Math.trunc(params.voids.postFireVoidCount)),
    postFireVoidValuePaise: Math.max(0, toIntPaise(params.voids.postFireVoidValuePaise)),
    tenderBreakdown: {
      cashPaise,
      counterUpiPaise,
      cardPaise,
      onlineGatewayPaise,
      totalCollectedPaise,
    },
    drawerSummary: {
      openingFloatPaise: Math.max(0, toIntPaise(params.drawer.openingFloatPaise)),
      cashSalesPaise: cashPaise,
      floatTopUpPaise: Math.max(0, toIntPaise(params.drawer.floatTopUpPaise)),
      safeDropPaise: Math.max(0, toIntPaise(params.drawer.safeDropPaise)),
      pettyCashOutPaise: Math.max(0, toIntPaise(params.drawer.pettyCashOutPaise)),
      expectedCashPaise,
      countedCashPaise,
      variancePaise,
    },
    taxBreakdownByRegime: {
      gstRegime: params.taxRegime.gstRegime || 'REGULAR',
      gstMode: params.taxRegime.gstMode || 'EXCLUSIVE',
      gstin: params.taxRegime.gstin ?? null,
    },
  };
}
