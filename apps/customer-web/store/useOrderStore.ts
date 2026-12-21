import { create } from 'zustand';
import { computeCustomerGstBreakdown, type PublicOutletConfig } from '../app/lib/outlet-config.ts';
import type {
  CartLineItem,
  ComboCartComponentSelection,
  MenuItem,
  ModifierOption,
  AvailableCoupon,
  ActiveModalType,
  ProfileCustomizationDefaults,
} from '../types';
import {
  customerApiFetch,
  loadCustomerAuth,
  loadGuestSession,
  resolveTenantIds,
} from '../app/lib/guest-session.ts';
import {
  computeComboBoxTotalPricePaise,
  scaleComboSelectionsForQuantity,
} from '../components/modals/customizer-utils.ts';

// ============================================================================
// Constants & Minor-Unit (Paise) Helper Functions
// ============================================================================

export const DEFAULT_COUPONS: AvailableCoupon[] = [];

function scaleCartLineQuantity(line: CartLineItem, nextQty: number): CartLineItem {
  if (line.comboSelections && line.item.comboComponents) {
    const scaledSelections = scaleComboSelectionsForQuantity({
      components: line.item.comboComponents,
      prevSelections: line.comboSelections,
      prevComboQuantity: line.quantity,
      nextComboQuantity: nextQty,
    });
    const comboMods = (line.selectedModifiers || []).reduce((s, m) => s + m.pricePaise, 0);
    const breakdown = computeComboBoxTotalPricePaise({
      baseComboPricePaise: line.item.pricePaise,
      comboDiscountBps: line.item.comboDiscountBps ?? 1000,
      components: line.item.comboComponents,
      selections: scaledSelections,
      comboQuantity: nextQty,
      comboModifiersPaise: comboMods,
    });
    return {
      ...line,
      quantity: nextQty,
      comboSelections: scaledSelections,
      computedUnitPricePaise: breakdown.unitPricePaise,
      computedTotalPricePaise: breakdown.totalPricePaise,
    };
  }
  return { ...line, quantity: nextQty };
}

/**
 * Calculates discount in integer minor units (paise).
 * Rule 2.1: No floating-point money.
 */
export function computeCouponDiscountPaise(coupon: AvailableCoupon, subtotalPaise: number): number {
  if (subtotalPaise < (coupon.minOrderPaise || 0)) return 0;
  const typeUpper = (coupon.type || '').toUpperCase();
  const isPercent = typeUpper === 'PERCENT' || typeUpper === 'PERCENTAGE';
  const isFixed = typeUpper === 'FIXED' || typeUpper === 'FLAT';

  let discount = 0;
  if (isPercent) {
    const rate = coupon.percent ?? coupon.discountValue ?? coupon.value ?? 0;
    discount = Math.round((subtotalPaise * rate) / 100);
  } else if (isFixed) {
    const fixed =
      coupon.fixedPaise ??
      coupon.discountValue ??
      (coupon.value ? (coupon.value > 1000 ? coupon.value : coupon.value * 100) : 0);
    discount = Math.min(fixed, subtotalPaise);
  }

  if (coupon.maxDiscountPaise && discount > coupon.maxDiscountPaise) {
    discount = coupon.maxDiscountPaise;
  }
  return Math.max(0, discount);
}

const STORAGE_CART_KEY = 'dineflow_customer_cart_v2';
const STORAGE_BOOKING_KEY = 'dineflow_customer_booking_v1';
let currentScopedOutletId = '';

function scopedStorageKey(baseKey: string, outletId?: string | null): string | null {
  const clean = (outletId ?? currentScopedOutletId)?.trim();
  return clean && clean !== 'b0000000-0000-0000-0000-000000000001' ? `${baseKey}:${clean}` : null;
}

function persistBookingToStorage(
  booking: {
    orderType: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
    scheduledFor: string | null;
    guestCount: number;
    reservationId: string | null;
    allocatedTableNumbers: string[];
  },
  outletId?: string | null,
) {
  if (typeof window === 'undefined') return;
  const serialized = JSON.stringify(booking);
  const scopedKey = scopedStorageKey(STORAGE_BOOKING_KEY, outletId);
  try {
    localStorage.setItem(STORAGE_BOOKING_KEY, serialized);
    if (scopedKey) localStorage.setItem(scopedKey, serialized);
    sessionStorage.setItem(STORAGE_BOOKING_KEY, serialized);
  } catch {
    // Ignore storage quota or access errors
  }
}

function persistCartToStorage(cartLines: CartLineItem[], outletId?: string | null) {
  if (typeof window === 'undefined') return;
  const scopedKey = scopedStorageKey(STORAGE_CART_KEY, outletId);
  try {
    if (cartLines.length > 0) {
      const serialized = JSON.stringify(cartLines);
      localStorage.setItem(STORAGE_CART_KEY, serialized);
      if (scopedKey) localStorage.setItem(scopedKey, serialized);
    } else {
      localStorage.removeItem(STORAGE_CART_KEY);
      if (scopedKey) localStorage.removeItem(scopedKey);
    }
  } catch {
    // Ignore storage quota or access errors in restricted browser contexts
  }
}

// ============================================================================
// State Interface
// ============================================================================

export interface LiveServerQuoteSnapshot {
  sessionId: string;
  subtotalPaise: number;
  taxPaise: number;
  totalPaise: number;
  priceFingerprint: string;
  priceDriftDetected: boolean;
  refreshedMessage: string | null;
}

export interface OrderState {
  // ── Cart & Items State ──
  cartLines: CartLineItem[];
  appliedCoupon: string | null;
  appliedCouponDiscountPaise: number | null;
  pendingCouponCode: string | null;
  coupons: AvailableCoupon[];
  setCoupons: (coupons: AvailableCoupon[]) => void;
  setPendingCouponCode: (code: string | null) => void;
  setAppliedCouponDiscountPaise: (paise: number | null) => void;

  // ── Table & Session State ──
  selectedTable: string;
  tablePax: number;
  activeTableId: string;
  activeSessionId: string;
  activeTables: Array<{ tableId: string; tableNumber: string; sessionId: string; floorState?: string }>;
  setActiveTables: (
    tables: Array<{ tableId: string; tableNumber: string; sessionId: string; floorState?: string }>,
  ) => void;
  dinerLabel: string | null;
  setDinerLabel: (label: string | null) => void;
  tableJoinCode: string | null;
  activeOrgId: string;
  activeOutletId: string;
  isTableVerified: boolean;
  activeOrderCount: number;
  setActiveOrderCount: (count: number) => void;

  // ── Smart Scheduling & Reservation State ──
  orderType: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  setOrderType: (type: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY') => void;
  setOrderMode: (mode: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY') => void;
  scheduledFor: string | null;
  setScheduledFor: (iso: string | null) => void;
  guestCount: number;
  setGuestCount: (count: number) => void;
  reservationId: string | null;
  setReservationId: (id: string | null) => void;
  allocatedTableNumbers: string[];
  setAllocatedTableNumbers: (tables: string[]) => void;
  serveLaterPrompt: { orderId: string; itemNames: string[]; promptedAt: string } | null;
  setServeLaterPrompt: (prompt: { orderId: string; itemNames: string[]; promptedAt: string } | null) => void;
  setBookingDetails: (details: {
    orderType?: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
    scheduledFor?: string | null;
    guestCount?: number;
    reservationId?: string | null;
    allocatedTableNumbers?: string[];
  }) => void;
  clearBookingDetails: () => void;
  serveLaterDismissedUntil: number | null;
  setServeLaterDismissedUntil: (ts: number | null) => void;

  // ── Modals & Overlays ──
  activeModal: ActiveModalType;
  customizingItem: MenuItem | null;
  setCustomizingItem: (item: MenuItem | null) => void;

  // ── Saved Customer Taste Profile State (Opt-in only when logged in) ──
  activeProfileId: string | null;
  activeProfileName: string | null;
  activeProfileDefaults: ProfileCustomizationDefaults | null;
  profileDefaultsLoading: boolean;
  setActiveProfileState: (payload: {
    profileId: string | null;
    profileName: string | null;
    defaults: ProfileCustomizationDefaults | null;
  }) => void;
  selectActiveProfile: (
    profileId: string | null,
    profileName?: string | null,
  ) => Promise<ProfileCustomizationDefaults | null>;
  clearActiveProfile: () => void;

  // ── Wishlist State ──
  wishlist: string[];

  // ── Computed Getters (Integer Paise Only) ──
  getCartItemCount: () => number;
  getCartSubtotalPaise: () => number;
  getDiscountPaise: () => number;
  getNetSubtotalPaise: () => number;
  getGstPaise: () => number;
  getCartGrandTotalPaise: () => number;
  outletTaxConfig: Partial<
    Pick<PublicOutletConfig, 'gstRegime' | 'gstMode' | 'defaultGstRateBps' | 'gstin' | 'fssaiNumber'>
  >;
  setOutletTaxConfig: (
    cfg: Partial<
      Pick<PublicOutletConfig, 'gstRegime' | 'gstMode' | 'defaultGstRateBps' | 'gstin' | 'fssaiNumber'>
    >,
  ) => void;
  getItemCartQty: (itemId: string) => number;
  isInWishlist: (itemId: string) => boolean;

  // ── Actions ──
  setCartLines: (updater: CartLineItem[] | ((prev: CartLineItem[]) => CartLineItem[])) => void;
  quickAdd: (item: MenuItem, onCustomizationNeeded?: (item: MenuItem) => void) => void;
  quickDecrement: (itemId: string) => void;
  incrementCartLine: (cartLineId: string) => void;
  decrementCartLine: (cartLineId: string) => void;
  assignCartLineTable: (cartLineId: string, tableNumber: string, tableId?: string) => void;
  assignComboComponentTable: (
    cartLineId: string,
    componentItemId: string,
    tableNumber: string,
    tableId?: string,
  ) => void;
  updateComboSelectionsInCart: (
    cartLineId: string,
    nextSelections: ComboCartComponentSelection[],
  ) => void;
  addCartLine: (line: CartLineItem) => void;
  updateCartLine: (cartLineId: string, updatedLine: CartLineItem) => void;
  removeCartLine: (cartLineId: string) => void;
  clearCart: () => void;
  setAppliedCoupon: (couponCode: string | null) => void;

  setSelectedTable: (table: string, pax?: number, tableId?: string, sessionId?: string) => void;
  setIsTableVerified: (verified: boolean) => void;
  setSessionDetails: (details: {
    sessionId?: string;
    tableId?: string;
    orgId?: string;
    outletId?: string;
    activeTables?: Array<{ tableId: string; tableNumber: string; sessionId: string; floorState?: string }>;
    dinerLabel?: string | null;
    joinCode?: string | null;
  }) => void;

  openModal: (modal: ActiveModalType) => void;
  closeModal: () => void;

  // Backward-compatible individual modal helpers
  isCartOpen: boolean;
  setIsCartOpen: (open: boolean) => void;
  isTableModalOpen: boolean;
  setIsTableModalOpen: (open: boolean) => void;
  isAuthModalOpen: boolean;
  setIsAuthModalOpen: (open: boolean) => void;
  isOrdersHistoryOpen: boolean;
  setIsOrdersHistoryOpen: (open: boolean) => void;
  isPaymentModalOpen: boolean;
  setIsPaymentModalOpen: (open: boolean) => void;
  isBookingModalOpen: boolean;
  setIsBookingModalOpen: (open: boolean) => void;
  bookingModalTab: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  openBookingModal: (tab?: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY') => void;

  // ── Payment & Settlement State ──
  selectedPaymentMethod: 'UPI' | 'CASH';
  setSelectedPaymentMethod: (method: 'UPI' | 'CASH') => void;
  paymentLoading: boolean;
  setPaymentLoading: (loading: boolean) => void;
  paymentQrData: {
    paymentId: string;
    orderId?: string;
    sessionId?: string;
    qrCodeUrl: string;
    upiString: string;
    redirectUrl?: string;
    merchantOrderId?: string;
    amountPaise?: number;
    expiresAt?: string;
    sandboxMode?: boolean;
  } | null;
  setPaymentQrData: (data: {
    paymentId: string;
    orderId?: string;
    sessionId?: string;
    qrCodeUrl: string;
    upiString: string;
    redirectUrl?: string;
    merchantOrderId?: string;
    amountPaise?: number;
    expiresAt?: string;
    sandboxMode?: boolean;
  } | null) => void;
  paymentSuccessData: {
    paymentId: string;
    totalPaise: number;
  } | null;
  setPaymentSuccessData: (data: {
    paymentId: string;
    totalPaise: number;
  } | null) => void;
  liveServerQuote: LiveServerQuoteSnapshot | null;
  setLiveServerQuote: (quote: LiveServerQuoteSnapshot | null) => void;
  resetCheckoutState: () => void;

  toggleWishlist: (itemId: string) => void;
  hydrateFromStorage: (outletIdOverride?: string) => void;
}

// ============================================================================
// Store Implementation
// ============================================================================

export const useOrderStore = create<OrderState>((set, get) => ({
  // Initial state
  cartLines: [],
  appliedCoupon: null,
  appliedCouponDiscountPaise: null,
  pendingCouponCode: null,
  coupons: DEFAULT_COUPONS,

  selectedTable: '--',
  tablePax: 2,
  activeTableId: '',
  activeSessionId: '',
  activeTables: [],
  setActiveTables: (tables) => set({ activeTables: tables }),
  dinerLabel: null,
  setDinerLabel: (label) => set({ dinerLabel: label }),
  tableJoinCode: null,
  activeOrgId: '',
  activeOutletId: '',
  isTableVerified: false,
  activeOrderCount: 0,

  // Smart Scheduling & Reservation initial values
  orderType: 'DINE_IN',
  scheduledFor: null,
  guestCount: 2,
  reservationId: null,
  allocatedTableNumbers: [],
  serveLaterPrompt: null,
  serveLaterDismissedUntil: null,

  activeModal: null,
  customizingItem: null,
  isCartOpen: false,
  isTableModalOpen: false,
  isAuthModalOpen: false,
  isOrdersHistoryOpen: false,
  isPaymentModalOpen: false,
  isBookingModalOpen: false,
  bookingModalTab: 'DINE_IN',
  selectedPaymentMethod: 'UPI',
  paymentLoading: false,
  paymentQrData: null,
  paymentSuccessData: null,
  liveServerQuote: null,

  activeProfileId: null,
  activeProfileName: null,
  activeProfileDefaults: null,
  profileDefaultsLoading: false,

  setActiveProfileState: ({ profileId, profileName, defaults }) =>
    set({
      activeProfileId: profileId,
      activeProfileName: profileName,
      activeProfileDefaults: defaults,
      profileDefaultsLoading: false,
    }),

  clearActiveProfile: () =>
    set({
      activeProfileId: null,
      activeProfileName: null,
      activeProfileDefaults: null,
      profileDefaultsLoading: false,
    }),

  selectActiveProfile: async (profileId, profileName = null) => {
    const auth = loadCustomerAuth();
    if (!profileId || !auth?.accessToken) {
      get().clearActiveProfile();
      return null;
    }
    set({
      activeProfileId: profileId,
      activeProfileName: profileName,
      profileDefaultsLoading: true,
    });
    try {
      const orgId = get().activeOrgId || resolveTenantIds(loadGuestSession()).orgId;
      const res = await customerApiFetch(
        `/api/v1/customer/profiles/${encodeURIComponent(profileId)}/customization-defaults`,
        undefined,
        {
          preferToken: 'customer',
          tokenOverride: auth.accessToken,
          ...(orgId ? { orgIdOverride: orgId } : {}),
        },
      );
      if (res.ok) {
        const defaults = (await res.json()) as ProfileCustomizationDefaults;
        // Ignore stale response if user switched/cleared profile while request was in-flight
        if (get().activeProfileId === profileId) {
          set({
            activeProfileDefaults: defaults,
            profileDefaultsLoading: false,
          });
        }
        return defaults;
      }
      if (get().activeProfileId === profileId) {
        set({ activeProfileDefaults: null, profileDefaultsLoading: false });
      }
      return null;
    } catch {
      if (get().activeProfileId === profileId) {
        set({ activeProfileDefaults: null, profileDefaultsLoading: false });
      }
      return null;
    }
  },

  wishlist: [],

  // ── Computed Getters ──
  getCartItemCount: () => {
    return get().cartLines.reduce((acc, c) => acc + c.quantity, 0);
  },

  getCartSubtotalPaise: () => {
    return get().cartLines.reduce((acc, c) => {
      if (c.comboSelections && typeof c.computedTotalPricePaise === 'number') {
        return acc + c.computedTotalPricePaise;
      }
      if (c.comboSelections && typeof c.computedUnitPricePaise === 'number') {
        return acc + c.computedUnitPricePaise * c.quantity;
      }
      const modsTotal = (c.selectedModifiers || []).reduce(
        (mAcc: number, m: ModifierOption) => mAcc + m.pricePaise,
        0,
      );
      return acc + (c.item.pricePaise + modsTotal) * c.quantity;
    }, 0);
  },

  getDiscountPaise: () => {
    const { appliedCoupon, appliedCouponDiscountPaise, coupons, getCartSubtotalPaise } = get();
    if (!appliedCoupon) return 0;
    if (appliedCouponDiscountPaise !== null && appliedCouponDiscountPaise > 0) {
      return appliedCouponDiscountPaise;
    }
    const found = coupons.find((c) => c.code === appliedCoupon);
    if (!found) return 0;
    return computeCouponDiscountPaise(found, getCartSubtotalPaise());
  },

  getNetSubtotalPaise: () => {
    const subtotal = get().getCartSubtotalPaise();
    const discount = get().getDiscountPaise();
    return Math.max(0, subtotal - discount);
  },

  getGstPaise: () => {
    const net = get().getNetSubtotalPaise();
    return computeCustomerGstBreakdown(net, get().outletTaxConfig).taxPaise;
  },

  getCartGrandTotalPaise: () => {
    const net = get().getNetSubtotalPaise();
    return computeCustomerGstBreakdown(net, get().outletTaxConfig).totalPaise;
  },

  outletTaxConfig: {
    gstRegime: 'REGULAR',
    gstMode: 'EXCLUSIVE',
    defaultGstRateBps: 500,
    gstin: null,
    fssaiNumber: null,
  },

  setOutletTaxConfig: (cfg) =>
    set({
      outletTaxConfig: {
        gstRegime: cfg.gstRegime || 'REGULAR',
        gstMode: cfg.gstMode || 'EXCLUSIVE',
        defaultGstRateBps: cfg.defaultGstRateBps ?? 500,
        gstin: cfg.gstin ?? null,
        fssaiNumber: cfg.fssaiNumber ?? null,
      },
    }),

  getItemCartQty: (itemId: string) => {
    return get()
      .cartLines.filter((c) => c.item.id === itemId)
      .reduce((acc, c) => acc + c.quantity, 0);
  },

  isInWishlist: (itemId: string) => {
    return get().wishlist.includes(itemId);
  },

  // ── Actions ──
  setCartLines: (updater) => {
    set((state) => {
      const nextLines = typeof updater === 'function' ? updater(state.cartLines) : updater;
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  quickAdd: (item, onCustomizationNeeded) => {
    // If the item is a composed combo or has modifiers/customizations, open customizer
    const hasModifierGroups =
      (item.modifierGroups && item.modifierGroups.length > 0) ||
      (item.modifiers && item.modifiers.length > 0);
    const isComposedCombo =
      Boolean(item.isCombo) ||
      (item.comboComponents && item.comboComponents.length > 0);
    if (isComposedCombo || hasModifierGroups) {
      if (onCustomizationNeeded) {
        onCustomizationNeeded(item);
        return;
      }
    }

    set((state) => {
      const prev = state.cartLines;
      const existingIdx = prev.findIndex(
        (c) => c.item.id === item.id && !c.plateLabel && !c.notes,
      );
      let nextLines: CartLineItem[];
      if (existingIdx >= 0) {
        const copy = [...prev];
        const existing = copy[existingIdx]!;
        copy[existingIdx] = {
          ...existing,
          quantity: existing.quantity + 1,
        };
        nextLines = copy;
      } else {
        nextLines = [
          ...prev,
          {
            cartLineId: `${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            item,
            quantity: 1,
            spiceLevel: item.spiceLevel,
            selectedModifiers: [],
          },
        ];
      }
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  quickDecrement: (itemId: string) => {
    set((state) => {
      const prev = state.cartLines;
      const idx = prev.findIndex((c) => c.item.id === itemId);
      if (idx < 0) return {};
      const target = prev[idx]!;
      let nextLines: CartLineItem[];
      if (target.quantity <= 1) {
        nextLines = prev.filter((_, i) => i !== idx);
      } else {
        const copy = [...prev];
        copy[idx] = scaleCartLineQuantity(target, target.quantity - 1);
        nextLines = copy;
      }
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  incrementCartLine: (cartLineId) => {
    set((state) => {
      const nextLines = state.cartLines.map((c) =>
        c.cartLineId === cartLineId ? scaleCartLineQuantity(c, c.quantity + 1) : c,
      );
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  decrementCartLine: (cartLineId) => {
    set((state) => {
      const target = state.cartLines.find((c) => c.cartLineId === cartLineId);
      if (!target) return {};
      let nextLines: CartLineItem[];
      if (target.quantity <= 1) {
        nextLines = state.cartLines.filter((c) => c.cartLineId !== cartLineId);
      } else {
        nextLines = state.cartLines.map((c) =>
          c.cartLineId === cartLineId ? scaleCartLineQuantity(c, c.quantity - 1) : c,
        );
      }
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  assignCartLineTable: (cartLineId, tableNumber, tableId) => {
    set((state) => {
      const next: CartLineItem[] = [];
      for (const line of state.cartLines) {
        if (line.cartLineId !== cartLineId) {
          next.push(line);
          continue;
        }
        if (line.quantity > 1) {
          next.push({ ...line, quantity: line.quantity - 1 });
          next.push({
            ...line,
            cartLineId: `${line.item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            quantity: 1,
            targetTableNumber: tableNumber,
            targetTableId: tableId,
          });
        } else {
          next.push({
            ...line,
            targetTableNumber: tableNumber,
            targetTableId: tableId,
          });
        }
      }
      persistCartToStorage(next);
      return { cartLines: next };
    });
  },

  assignComboComponentTable: (cartLineId, componentItemId, tableNumber, tableId) => {
    set((state) => {
      const next = state.cartLines.map((line) => {
        if (line.cartLineId !== cartLineId || !line.comboSelections) return line;
        return {
          ...line,
          comboSelections: line.comboSelections.map((sel) => {
            if (sel.componentItemId !== componentItemId) return sel;
            return {
              ...sel,
              targetTableId: tableId ?? null,
              targetTableNumber: tableNumber,
              plates: sel.plates.map((p) => ({
                ...p,
                targetTableId: tableId ?? null,
                targetTableNumber: tableNumber,
              })),
            };
          }),
        };
      });
      persistCartToStorage(next);
      return { cartLines: next };
    });
  },

  updateComboSelectionsInCart: (cartLineId, nextSelections) => {
    set((state) => {
      const next = state.cartLines.map((line) => {
        if (line.cartLineId !== cartLineId) return line;
        const components = line.item.comboComponents || [];
        if (components.length > 0) {
          try {
            const comboMods = (line.selectedModifiers || []).reduce((s, m) => s + m.pricePaise, 0);
            const breakdown = computeComboBoxTotalPricePaise({
              baseComboPricePaise: line.item.pricePaise,
              comboDiscountBps: line.item.comboDiscountBps ?? 1000,
              components,
              selections: nextSelections,
              comboQuantity: line.quantity,
              comboModifiersPaise: comboMods,
            });
            return {
              ...line,
              comboSelections: nextSelections,
              computedUnitPricePaise: breakdown.unitPricePaise,
              computedTotalPricePaise: breakdown.totalPricePaise,
            };
          } catch {
            return line;
          }
        }
        return { ...line, comboSelections: nextSelections };
      });
      persistCartToStorage(next);
      return { cartLines: next };
    });
  },

  addCartLine: (line) => {
    set((state) => {
      const nextLines = [...state.cartLines, line];
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  updateCartLine: (cartLineId, updatedLine) => {
    set((state) => {
      const nextLines = state.cartLines.map((c) =>
        c.cartLineId === cartLineId ? { ...updatedLine, cartLineId } : c,
      );
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  removeCartLine: (cartLineId) => {
    set((state) => {
      const nextLines = state.cartLines.filter((c) => c.cartLineId !== cartLineId);
      persistCartToStorage(nextLines);
      return { cartLines: nextLines, liveServerQuote: null };
    });
  },

  clearCart: () => {
    persistCartToStorage([], get().activeOutletId);
    set({ cartLines: [], appliedCoupon: null, liveServerQuote: null });
  },

  setAppliedCoupon: (code) => {
    set((state) => ({
      appliedCoupon: code,
      appliedCouponDiscountPaise: code === state.appliedCoupon ? state.appliedCouponDiscountPaise : null,
    }));
  },

  setAppliedCouponDiscountPaise: (paise) => {
    set({ appliedCouponDiscountPaise: paise });
  },

  setPendingCouponCode: (code) => {
    set({ pendingCouponCode: code });
  },

  setCoupons: (coupons) => {
    set({ coupons });
  },

  setSelectedTable: (table, pax = 2, tableId = '', sessionId = '') => {
    set({
      selectedTable: table,
      tablePax: pax,
      ...(tableId ? { activeTableId: tableId } : {}),
      ...(sessionId ? { activeSessionId: sessionId } : {}),
    });
  },

  setIsTableVerified: (verified) => {
    set({ isTableVerified: verified });
  },

  setActiveOrderCount: (count) => {
    set({ activeOrderCount: Math.max(0, count) });
  },

  setSessionDetails: (details) => {
    set((state) => {
      const nextOutlet = details.outletId ?? state.activeOutletId;
      if (nextOutlet) currentScopedOutletId = nextOutlet;
      return {
        activeSessionId: details.sessionId ?? state.activeSessionId,
        activeTableId: details.tableId ?? state.activeTableId,
        activeOrgId: details.orgId ?? state.activeOrgId,
        activeOutletId: nextOutlet,
        ...(details.activeTables !== undefined ? { activeTables: details.activeTables } : {}),
        ...(details.dinerLabel !== undefined ? { dinerLabel: details.dinerLabel } : {}),
        ...(details.joinCode !== undefined ? { tableJoinCode: details.joinCode } : {}),
      };
    });
  },

  openModal: (modal) => {
    set({
      activeModal: modal,
      isCartOpen: modal === 'cart',
      isTableModalOpen: modal === 'table',
      isAuthModalOpen: modal === 'auth',
      isOrdersHistoryOpen: modal === 'orders',
      isPaymentModalOpen: modal === 'payment',
      isBookingModalOpen: modal === 'booking',
    });
  },

  closeModal: () => {
    set({
      activeModal: null,
      customizingItem: null,
      isCartOpen: false,
      isTableModalOpen: false,
      isAuthModalOpen: false,
      isOrdersHistoryOpen: false,
      isPaymentModalOpen: false,
      isBookingModalOpen: false,
    });
  },

  setIsCartOpen: (open) => {
    set({
      isCartOpen: open,
      activeModal: open ? 'cart' : null,
    });
  },

  setIsTableModalOpen: (open) => {
    set({
      isTableModalOpen: open,
      activeModal: open ? 'table' : null,
    });
  },

  setIsAuthModalOpen: (open) => {
    set({
      isAuthModalOpen: open,
      activeModal: open ? 'auth' : null,
    });
  },

  setIsOrdersHistoryOpen: (open) => {
    set({
      isOrdersHistoryOpen: open,
      activeModal: open ? 'orders' : null,
    });
  },

  setIsPaymentModalOpen: (open) => {
    set({
      isPaymentModalOpen: open,
      activeModal: open ? 'payment' : null,
    });
  },

  setIsBookingModalOpen: (open) => {
    set((state) => ({
      isBookingModalOpen: open,
      activeModal: open ? 'booking' : null,
      bookingModalTab: open ? state.orderType ?? 'DINE_IN' : state.bookingModalTab,
    }));
  },

  openBookingModal: (tab) => {
    set((state) => ({
      isBookingModalOpen: true,
      isTableModalOpen: false,
      activeModal: 'booking',
      bookingModalTab: tab ?? state.orderType ?? 'DINE_IN',
    }));
  },

  setCustomizingItem: (item) => {
    set({
      customizingItem: item,
      activeModal: item ? 'customizer' : null,
    });
  },

  setSelectedPaymentMethod: (method) => set({ selectedPaymentMethod: method }),
  setPaymentLoading: (loading) => set({ paymentLoading: loading }),
  setPaymentQrData: (data) => set({ paymentQrData: data }),
  setPaymentSuccessData: (data) => set({ paymentSuccessData: data }),
  setLiveServerQuote: (quote) => set({ liveServerQuote: quote }),
  resetCheckoutState: () =>
    set({
      paymentLoading: false,
      paymentQrData: null,
      paymentSuccessData: null,
    }),

  // Smart Scheduling & Reservation Setters
  setOrderType: (type) => {
    set((state) => {
      const nextBooking = {
        orderType: type,
        scheduledFor: state.scheduledFor,
        guestCount: state.guestCount,
        reservationId: state.reservationId,
        allocatedTableNumbers: state.allocatedTableNumbers,
      };
      persistBookingToStorage(nextBooking);
      return { orderType: type };
    });
  },
  setOrderMode: (mode) => {
    get().setOrderType(mode);
  },
  setScheduledFor: (iso) => {
    set((state) => {
      const nextBooking = {
        orderType: state.orderType,
        scheduledFor: iso,
        guestCount: state.guestCount,
        reservationId: state.reservationId,
        allocatedTableNumbers: state.allocatedTableNumbers,
      };
      persistBookingToStorage(nextBooking);
      return { scheduledFor: iso };
    });
  },
  setGuestCount: (count) => {
    const validCount = Math.max(1, count);
    set((state) => {
      const nextBooking = {
        orderType: state.orderType,
        scheduledFor: state.scheduledFor,
        guestCount: validCount,
        reservationId: state.reservationId,
        allocatedTableNumbers: state.allocatedTableNumbers,
      };
      persistBookingToStorage(nextBooking);
      return { guestCount: validCount };
    });
  },
  setReservationId: (id) => {
    set((state) => {
      const nextBooking = {
        orderType: state.orderType,
        scheduledFor: state.scheduledFor,
        guestCount: state.guestCount,
        reservationId: id,
        allocatedTableNumbers: state.allocatedTableNumbers,
      };
      persistBookingToStorage(nextBooking);
      return { reservationId: id };
    });
  },
  setAllocatedTableNumbers: (tables) => {
    set((state) => {
      const nextBooking = {
        orderType: state.orderType,
        scheduledFor: state.scheduledFor,
        guestCount: state.guestCount,
        reservationId: state.reservationId,
        allocatedTableNumbers: tables,
      };
      persistBookingToStorage(nextBooking);
      return { allocatedTableNumbers: tables };
    });
  },
  setBookingDetails: (details) => {
    set((state) => {
      const nextBooking = {
        orderType: details.orderType ?? state.orderType,
        scheduledFor: details.scheduledFor !== undefined ? details.scheduledFor : state.scheduledFor,
        guestCount: details.guestCount !== undefined ? Math.max(1, details.guestCount) : state.guestCount,
        reservationId: details.reservationId !== undefined ? details.reservationId : state.reservationId,
        allocatedTableNumbers: details.allocatedTableNumbers ?? state.allocatedTableNumbers,
      };
      persistBookingToStorage(nextBooking);
      return nextBooking;
    });
  },
  clearBookingDetails: () => {
    const resetBooking = {
      orderType: 'DINE_IN' as const,
      scheduledFor: null,
      guestCount: 2,
      reservationId: null,
      allocatedTableNumbers: [],
    };
    persistBookingToStorage(resetBooking);
    set(resetBooking);
  },
  setServeLaterPrompt: (prompt) => set({ serveLaterPrompt: prompt }),
  setServeLaterDismissedUntil: (ts) => set({ serveLaterDismissedUntil: ts }),

  toggleWishlist: (itemId) => {
    set((state) => {
      const exists = state.wishlist.includes(itemId);
      return {
        wishlist: exists
          ? state.wishlist.filter((id) => id !== itemId)
          : [...state.wishlist, itemId],
      };
    });
  },

  hydrateFromStorage: (outletIdOverride) => {
    if (typeof window === 'undefined') return;
    let resolvedOutlet = outletIdOverride?.trim() || currentScopedOutletId || '';
    try {
      const scopedSessKey = resolvedOutlet ? `${'dineflow_guest_session_v2'}:${resolvedOutlet}` : null;
      const rawSession =
        (scopedSessKey ? localStorage.getItem(scopedSessKey) : null) ??
        localStorage.getItem('dineflow_guest_session_v2') ??
        (typeof sessionStorage !== 'undefined'
          ? sessionStorage.getItem('dineflow_guest_session_v2') ??
            sessionStorage.getItem('dineflow_guest_session_v1')
          : null);
      if (rawSession) {
        const sess = JSON.parse(rawSession);
        if (sess?.sessionId && (!resolvedOutlet || !sess.outletId || sess.outletId === resolvedOutlet)) {
          if (sess.outletId) {
            resolvedOutlet = sess.outletId;
            currentScopedOutletId = sess.outletId;
          }
          set({
            activeSessionId: sess.sessionId,
            activeTableId: sess.tableId || '',
            activeOrgId: sess.orgId || '',
            activeOutletId: sess.outletId || '',
            selectedTable: sess.tableNumber || get().selectedTable,
            activeTables: Array.isArray(sess.activeTables) ? sess.activeTables : [],
            dinerLabel: sess.dinerLabel ?? null,
            tableJoinCode: sess.joinCode ?? null,
            isTableVerified: true,
          });
        }
      }
    } catch {
      // Ignore session read failure
    }
    if (resolvedOutlet) {
      currentScopedOutletId = resolvedOutlet;
    }
    try {
      const scopedCartKey = scopedStorageKey(STORAGE_CART_KEY, resolvedOutlet);
      const saved = (scopedCartKey ? localStorage.getItem(scopedCartKey) : null) ?? localStorage.getItem(STORAGE_CART_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          set({ cartLines: parsed });
        }
      }
    } catch {
      // Ignore parse failure
    }
    try {
      const scopedBookingKey = scopedStorageKey(STORAGE_BOOKING_KEY, resolvedOutlet);
      const rawBooking =
        (scopedBookingKey ? localStorage.getItem(scopedBookingKey) : null) ??
        localStorage.getItem(STORAGE_BOOKING_KEY) ??
        (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(STORAGE_BOOKING_KEY) : null);
      if (rawBooking) {
        const b = JSON.parse(rawBooking);
        if (b && typeof b === 'object') {
          set({
            orderType: b.orderType || 'DINE_IN',
            scheduledFor: b.scheduledFor || null,
            guestCount: typeof b.guestCount === 'number' ? b.guestCount : 2,
            reservationId: b.reservationId || null,
            allocatedTableNumbers: Array.isArray(b.allocatedTableNumbers) ? b.allocatedTableNumbers : [],
          });
        }
      }
    } catch {
      // Ignore booking read failure
    }
  },
}));
