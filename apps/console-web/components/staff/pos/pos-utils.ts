import type { Payment, Order } from '../../../app/lib/restaurant-db';

/**
 * Calculates total billed sales in paise from a list of payments.
 * Strictly integer minor units (paise), preventing floating-point inaccuracies.
 */
export function calculateTotalBilledPaise(payments: readonly Payment[]): number {
  return payments.reduce(
    (acc, p) => acc + (p.status === 'PAID' || !p.status ? p.amountPaise : 0),
    0
  );
}

/**
 * Filters settled payments by a specific payment method or list of methods.
 */
export function filterPaymentsByMethod(
  payments: readonly Payment[],
  methods: Payment['method'] | readonly Payment['method'][]
): Payment[] {
  const methodList = Array.isArray(methods) ? methods : [methods];
  return payments.filter((p) => methodList.includes(p.method));
}

/**
 * Calculates total billed amount in paise for specific payment methods
 * (e.g., UPI / DIRECT_UPI_STAFF, or CASH).
 */
export function calculateMethodTotalPaise(
  payments: readonly Payment[],
  methods: Payment['method'] | readonly Payment['method'][]
): number {
  return calculateTotalBilledPaise(filterPaymentsByMethod(payments, methods));
}

export interface GstBreakdown {
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalGstPaise: number;
  totalPaise: number;
}

/**
 * Calculates itemized GST breakdown (CGST 2.5% + SGST 2.5% for standard 5% restaurant dine-in).
 * Uses integer paise without floating-point drift.
 */
export function calculateGstBreakdown(totalPaise: number, gstRatePercent = 5): GstBreakdown {
  if (totalPaise <= 0) {
    return {
      subtotalPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      totalGstPaise: 0,
      totalPaise: 0,
    };
  }

  // Inclusive GST calculation: subtotal = round((total * 100) / (100 + rate))
  const subtotalPaise = Math.round((totalPaise * 100) / (100 + gstRatePercent));
  const totalGstPaise = totalPaise - subtotalPaise;
  const cgstPaise = Math.floor(totalGstPaise / 2);
  const sgstPaise = totalGstPaise - cgstPaise;

  return {
    subtotalPaise,
    cgstPaise,
    sgstPaise,
    totalGstPaise,
    totalPaise,
  };
}

/**
 * Calculates cash change due in paise.
 * Returns 0 if cash tendered is less than or equal to bill total.
 */
export function calculateCashChangePaise(
  billTotalPaise: number,
  cashTenderedPaise: number
): number {
  return Math.max(0, cashTenderedPaise - billTotalPaise);
}

/**
 * Generates a settled payment record for an order.
 */
export function createSettledPaymentRecord(
  order: Pick<Order, 'id' | 'displayId' | 'tableNumber' | 'totalPaise' | 'customerName'>,
  method: Payment['method'],
  idGenerator: () => string = () =>
    `pay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
): Payment {
  return {
    id: idGenerator(),
    orderId: order.id,
    displayId: order.displayId,
    tableNumber: order.tableNumber,
    method,
    status: 'PAID',
    amountPaise: order.totalPaise,
    gatewayFeePaise: 0,
    netDepositedPaise: order.totalPaise,
    timestamp: new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
    customerName: order.customerName || `Guest Table ${order.tableNumber}`,
  };
}

export interface OutletGstSummary {
  isBillOfSupply: boolean;
  gstRegime: string;
  gstMode: string;
  rateBps: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  taxPaise: number;
  grossPaise: number;
}

export function calculateOutletGstSummary(
  amountPaise: number,
  config: { gstRegime?: string; gstMode?: string; defaultGstRateBps?: number },
): OutletGstSummary {
  const gstRegime = (config.gstRegime || 'REGULAR').toUpperCase();
  const gstMode = (config.gstMode || 'EXCLUSIVE').toUpperCase();
  const rateBps = Math.max(0, Math.min(2800, Math.round(config.defaultGstRateBps ?? 500)));
  const isBillOfSupply = gstRegime === 'COMPOSITION' || gstRegime === 'UNREGISTERED';
  const base = Math.max(0, Math.round(amountPaise));

  if (base === 0 || isBillOfSupply || rateBps === 0) {
    return {
      isBillOfSupply,
      gstRegime,
      gstMode,
      rateBps: isBillOfSupply ? 0 : rateBps,
      taxablePaise: base,
      cgstPaise: 0,
      sgstPaise: 0,
      taxPaise: 0,
      grossPaise: base,
    };
  }

  let taxablePaise = base;
  let taxPaise = 0;
  let grossPaise = base;

  if (gstMode === 'INCLUSIVE') {
    taxablePaise = Math.round((base * 10000) / (10000 + rateBps));
    taxPaise = base - taxablePaise;
    grossPaise = base;
  } else {
    taxablePaise = base;
    taxPaise = Math.round((base * rateBps) / 10000);
    grossPaise = base + taxPaise;
  }

  const cgstPaise = Math.floor(taxPaise / 2);
  const sgstPaise = taxPaise - cgstPaise;

  return {
    isBillOfSupply: false,
    gstRegime,
    gstMode,
    rateBps,
    taxablePaise,
    cgstPaise,
    sgstPaise,
    taxPaise,
    grossPaise,
  };
}

export function computeEqualSplitAmountsPaise(totalPaise: number, partsCount: number): number[] {
  const safeTotal = Math.max(0, Math.round(totalPaise));
  const safeParts = Math.max(1, Math.round(partsCount));
  const base = Math.floor(safeTotal / safeParts);
  const rem = safeTotal % safeParts;
  return Array.from({ length: safeParts }, (_, idx) => base + (idx < rem ? 1 : 0));
}

export function parseRupeesToPaise(input: string): number {
  const trimmed = input.trim();
  if (!trimmed) return 0;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

export function computeMultiTenderRemainingPaise(
  targetPayablePaise: number,
  tenders: ReadonlyArray<{ amountPaise: number }>,
): number {
  const allocated = tenders.reduce((sum, t) => sum + Math.max(0, Math.round(t.amountPaise || 0)), 0);
  return Math.round(targetPayablePaise) - allocated;
}

export interface CommunalParticipantBillSummary {
  participantId: string | null;
  dinerKey: string;
  dinerLabel: string;
  guestNumber: number;
  status: string;
  orderIds: string[];
  subtotalPaise: number;
  taxPaise: number;
  totalPaise: number;
  paidPaise: number;
  remainingBalancePaise: number;
}

/**
 * Groups and sorts per-mobile / per-guest bills for SHARED_COMMUNAL tables,
 * keeping unpaid guest bills prioritized first while maintaining guest number order.
 */
export function groupCommunalParticipantBills<T extends CommunalParticipantBillSummary>(
  tableSharingMode: string | null | undefined,
  participantBills: readonly T[] | null | undefined,
): {
  isCommunal: boolean;
  unpaidBills: T[];
  settledBills: T[];
  orderedBills: T[];
} {
  const isCommunal = tableSharingMode === 'SHARED_COMMUNAL';
  const sorted = Array.isArray(participantBills)
    ? [...participantBills].sort((a, b) => a.guestNumber - b.guestNumber)
    : [];
  const unpaidBills = sorted.filter((pb) => pb.remainingBalancePaise > 0);
  const settledBills = sorted.filter((pb) => pb.remainingBalancePaise <= 0);
  return {
    isCommunal,
    unpaidBills,
    settledBills,
    orderedBills: [...unpaidBills, ...settledBills],
  };
}
