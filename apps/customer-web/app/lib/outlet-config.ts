export interface PublicOutletConfig {
  outletId: string;
  outletName: string;
  billingMode: 'PAY_UPFRONT' | 'PAY_AT_END';
  prebookFireMode?: 'AUTO_ON_TIME' | 'ON_GUEST_CHECKIN';
  tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
  gstRegime?: 'REGULAR' | 'COMPOSITION' | 'UNREGISTERED';
  gstMode?: 'EXCLUSIVE' | 'INCLUSIVE';
  defaultGstRateBps?: number;
  gstin?: string | null;
  fssaiNumber?: string | null;
  features: {
    QR_DINE_IN_ORDERING: boolean;
    PRE_BOOK_RESERVATIONS: boolean;
    TAKEAWAY_ORDERING: boolean;
    SAVED_TASTE_PROFILES: boolean;
    COMPOSED_COMBOS: boolean;
    COUPONS_LOYALTY: boolean;
    CHEF_AI_ASSISTANT: boolean;
  };
}

export interface CustomerGstBreakdown {
  isBillOfSupply: boolean;
  gstRegime: 'REGULAR' | 'COMPOSITION' | 'UNREGISTERED';
  gstMode: 'EXCLUSIVE' | 'INCLUSIVE';
  rateBps: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  taxPaise: number;
  addedTaxPaise: number;
  totalPaise: number;
  gstin: string | null;
  fssaiNumber: string | null;
}

export function computeCustomerGstBreakdown(
  netPaise: number,
  config?: Partial<
    Pick<
      PublicOutletConfig,
      'gstRegime' | 'gstMode' | 'defaultGstRateBps' | 'gstin' | 'fssaiNumber'
    >
  >,
): CustomerGstBreakdown {
  const safeNet = Math.max(0, Math.round(netPaise));
  const gstRegime = config?.gstRegime || 'REGULAR';
  const gstMode = config?.gstMode || 'EXCLUSIVE';
  const rateBps = Math.max(0, Math.min(2800, Math.round(config?.defaultGstRateBps ?? 500)));
  const isBillOfSupply = gstRegime === 'COMPOSITION' || gstRegime === 'UNREGISTERED';

  if (safeNet === 0 || isBillOfSupply || rateBps === 0) {
    return {
      isBillOfSupply,
      gstRegime,
      gstMode,
      rateBps: isBillOfSupply ? 0 : rateBps,
      taxablePaise: safeNet,
      cgstPaise: 0,
      sgstPaise: 0,
      taxPaise: 0,
      addedTaxPaise: 0,
      totalPaise: safeNet,
      gstin: config?.gstin ?? null,
      fssaiNumber: config?.fssaiNumber ?? null,
    };
  }

  let taxablePaise = safeNet;
  let taxPaise = 0;
  let addedTaxPaise = 0;
  let totalPaise = safeNet;

  if (gstMode === 'INCLUSIVE') {
    taxablePaise = Math.round((safeNet * 10000) / (10000 + rateBps));
    taxPaise = safeNet - taxablePaise;
    addedTaxPaise = 0;
    totalPaise = safeNet;
  } else {
    taxablePaise = safeNet;
    taxPaise = Math.round((safeNet * rateBps) / 10000);
    addedTaxPaise = taxPaise;
    totalPaise = safeNet + taxPaise;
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
    addedTaxPaise,
    totalPaise,
    gstin: config?.gstin ?? null,
    fssaiNumber: config?.fssaiNumber ?? null,
  };
}

export type CustomerFeatureFlagKey = keyof PublicOutletConfig['features'];

export function isCustomerFeatureEnabled(
  config: PublicOutletConfig | null | undefined,
  featureKey: CustomerFeatureFlagKey,
): boolean {
  if (!config?.features) return false;
  return Boolean(config.features[featureKey]);
}

export function isPayAtEndDineIn(
  config: PublicOutletConfig | null | undefined,
  orderType?: string | null,
): boolean {
  if (!config || config.billingMode !== 'PAY_AT_END') return false;
  const normalizedType = orderType || 'DINE_IN';
  return normalizedType === 'DINE_IN';
}

export function getVisibleOrderingModes(
  config: PublicOutletConfig | null | undefined,
): Array<'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY'> {
  const modes: Array<'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY'> = [];
  if (isCustomerFeatureEnabled(config, 'QR_DINE_IN_ORDERING')) {
    modes.push('DINE_IN');
  }
  if (isCustomerFeatureEnabled(config, 'PRE_BOOK_RESERVATIONS')) {
    modes.push('PRE_BOOK_DINE_IN');
  }
  if (isCustomerFeatureEnabled(config, 'TAKEAWAY_ORDERING')) {
    modes.push('TAKEAWAY');
  }
  return modes;
}

export function computeOpenPostpaidBill(
  orders: Array<{
    id: string;
    payment_status?: string | null;
    order_type?: string | null;
    status?: string | null;
    total_paise?: number | string | null;
  }>,
): { orderIds: string[]; totalPaise: number; count: number } {
  const openOrders = (orders || []).filter(
    (ord) =>
      ord &&
      ord.id &&
      ord.payment_status === 'POSTPAID_OPEN' &&
      (!ord.order_type || ord.order_type === 'DINE_IN') &&
      ord.status !== 'CANCELLED' &&
      ord.status !== 'BILLED' &&
      ord.status !== 'AWAITING_PAYMENT' &&
      ord.status !== 'PAYMENT_FAILED' &&
      ord.status !== 'PAYMENT_CANCELLED' &&
      ord.status !== 'PAYMENT_EXPIRED',
  );

  const totalPaise = openOrders.reduce(
    (sum, ord) => sum + Math.max(0, Math.round(Number(ord.total_paise || 0))),
    0,
  );

  return {
    orderIds: openOrders.map((o) => o.id),
    totalPaise,
    count: openOrders.length,
  };
}
