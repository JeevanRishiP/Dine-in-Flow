'use client';

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { PREFERENCE_TAXONOMY, PreferenceKey } from '@dineflow/contracts';
import { useOrderStore, computeCouponDiscountPaise } from '../store/useOrderStore';
import type {
  AvailableCoupon,
  ModifierOption,
  ModifierGroup,
  MenuItem,
  DinerPreferences,
  DinerProfile,
  ComboOffer,
  CartLineItem,
  TableOrderRecord,
  FlattenedPlateItem,
} from '../types';
import { SquareItemCard, FALLBACK_DISH_IMG } from '../components/menu/SquareItemCard';
import { resolveDishImageUrl } from '../components/menu/menu-image.utils';
import { DineInCheckoutModal, DineInBillBreakdown } from '../components/checkout/DineInCheckoutModal';
import { CartDrawer } from '../components/cart/CartDrawer';
import { ItemCustomizerModal } from '../components/modals/ItemCustomizerModal';
import { buildPlaceOrderRequestBody, formatApiErrorMessage } from '../components/modals/customizer-utils';
import { MenuGrid } from '../components/menu/MenuGrid';
import { DEFAULT_CATEGORIES } from '../components/menu/menu-constants';
import { OrdersHistoryView } from '../components/orders/OrdersHistoryView';
import {
  buildCanonicalServiceCallRequestBody,
  buildWaiterCallRequestBody,
  isCanonicalReasonList,
  isServiceCallActiveStatus,
  normalizeCustomerServiceCallList,
  normalizeWaiterCallInput,
  type CustomerServiceCallRecord,
  type WaiterCallInput,
} from '../components/orders/service-call-utils';
import { TableServiceSheet } from '../components/modals/TableServiceSheet';
import {
  buildChefAiChatPayload,
  formatChefAiServiceCallLabel,
  getProposedServiceCallIcon,
  getProposedServiceCallLabel,
  mapProposedServiceCallToRequest,
  normalizeProposedServiceCall,
  type ProposedServiceCall,
} from '../components/ai/chef-ai-utils';
import { CustomerServeLaterModal } from '../components/orders/CustomerServeLaterModal';
import { ServeLaterPromptModal } from '../components/modals/ServeLaterPromptModal';
import {
  flattenPlates,
  filterPlatesByTab,
  deduplicateOrders,
  isDessertOrPostMealItem,
  partitionSessionAndPastOrders,
} from '../components/orders/orders-utils';
import { BookingFlowModal } from '../components/booking/BookingFlowModal';
import { CustomerAuthModal } from '../components/modals/CustomerAuthModal';
import { TableModal, getLiveTableValidation as validateLiveTable } from '../components/modals/TableModal';
import { TopNavBar } from '../components/layout/TopNavBar';
import { OrderTrackerBanner } from '../components/layout/OrderTrackerBanner';
import {
  isCustomerFeatureEnabled,
  computeCustomerGstBreakdown,
  type PublicOutletConfig,
} from './lib/outlet-config';
import {
  DEFAULT_DEV_OUTLET_ID,
  DEFAULT_DEV_ORG_ID,
  buildSignedQrTokenFromSearch,
  extractUrlTableAndOutlet,
  fetchOutletTableDirectory,
  fetchCurrentGuestSessionRemote,
  resumeCustomerSessionRemote,
  openSignedTableSession,
  openManualTableSession,
  type GuestSessionState,
  loadGuestSession,
  loadGuestDisplayName,
  clearGuestSession,
  loadCustomerAuth,
  saveCustomerAuth,
  clearCustomerAuth,
  refreshCustomerSessionRemote,
  logoutCustomerRemote,
  resolveTenantIds,
  customerApiFetch,
  sanitizeTableDigits,
  matchHotelTable,
  type OutletTableInfo,
} from './lib/guest-session';

interface HeroSlideItem {
  tag: string;
  title: string;
  subtitle: string;
  img: string;
  categoryTarget?: string;
  dishTarget?: string;
  couponCode?: string;
  btnText: string;
}

// ============================================================================
// Main Component
// ============================================================================

export default function CustomerDineInPage() {
  // Navigation View: 'home' (Discovery & Browse Feed) | 'menu' (Full Menu Page)
  const [currentView, setCurrentView] = useState<'home' | 'menu'>('home');

  // Table and Dining Session State (sourced strictly from Zustand store)
  const selectedTable = useOrderStore((s) => s.selectedTable);
  const setSelectedTable = useOrderStore((s) => s.setSelectedTable);
  const isTableVerified = useOrderStore((s) => s.isTableVerified);
  const setIsTableVerified = useOrderStore((s) => s.setIsTableVerified);
  const isTableModalOpen = useOrderStore((s) => s.isTableModalOpen);
  const setIsTableModalOpen = useOrderStore((s) => s.setIsTableModalOpen);
  const activeSessionId = useOrderStore((s) => s.activeSessionId);
  const activeTableId = useOrderStore((s) => s.activeTableId);
  const activeTables = useOrderStore((s) => s.activeTables);
  const activeOrgId = useOrderStore((s) => s.activeOrgId || resolveTenantIds().orgId);
  const activeOutletId = useOrderStore((s) => s.activeOutletId || resolveTenantIds().outletId);
  const tablePax = useOrderStore((s) => s.tablePax);
  const setSessionDetails = useOrderStore((s) => s.setSessionDetails);

  const dineInTableLabel = useMemo(() => {
    if (activeTables.length > 1) {
      return activeTables.map((t) => t.tableNumber).filter(Boolean).join(' + ');
    }
    if (activeTables.length === 1 && activeTables[0]?.tableNumber) {
      return `Table ${activeTables[0].tableNumber}`;
    }
    if (selectedTable && selectedTable !== '--') {
      return `Table ${selectedTable}`;
    }
    return 'Select Table';
  }, [activeTables, selectedTable]);

  const setActiveSessionId = useCallback((id: string) => setSessionDetails({ sessionId: id }), [setSessionDetails]);
  const setActiveTableId = useCallback((id: string) => setSessionDetails({ tableId: id }), [setSessionDetails]);
  const setActiveOrgId = useCallback((id: string) => setSessionDetails({ orgId: id }), [setSessionDetails]);
  const setActiveOutletId = useCallback((id: string) => setSessionDetails({ outletId: id }), [setSessionDetails]);
  const setTablePax = useCallback((pax: number) => useOrderStore.setState({ tablePax: pax }), []);
  const [manualQrInput, setManualQrInput] = useState('');
  const [isTopTableClosing, setIsTopTableClosing] = useState(false);
  const [outletTables, setOutletTables] = useState<OutletTableInfo[]>([]);
  const [outletTablesLoaded, setOutletTablesLoaded] = useState(false);
  const [tableNumberInput, setTableNumberInput] = useState('');
  const [tableSubmitLoading, setTableSubmitLoading] = useState(false);
  const [cartCheckoutTableDigits, setCartCheckoutTableDigits] = useState('');
  const [cartPlateEditingId, setCartPlateEditingId] = useState<string | null>(null);
  const [cartPlateDigits, setCartPlateDigits] = useState('');
  const [editingOrderPlateKey, setEditingOrderPlateKey] = useState<string | null>(null);
  const [editingOrderPlateDigits, setEditingOrderPlateDigits] = useState('');
  const [editingOrderPlateLoading, setEditingOrderPlateLoading] = useState(false);

  // Hero Carousel State
  const [heroIndex, setHeroIndex] = useState(0);

  // Home Section Inline Expansion (Only one expanded at a time)
  const [expandedSection, setExpandedSection] = useState<
    'offers' | 'top_sellers' | 'recommended' | 'favourites' | 'wishlist' | null
  >(null);

  // Wishlist Set
  const [wishlist, setWishlist] = useState<Set<string>>(new Set());

  // Menu Navigation & Search
  const [activeCategory, setActiveCategory] = useState<string>('Combos');
  const [searchQuery, setSearchQuery] = useState('');
  const [dietaryFilter, setDietaryFilter] = useState<'ALL' | 'VEG' | 'NON_VEG'>('ALL');
  const [sortOption, setSortOption] = useState<'POPULAR' | 'PRICE_ASC' | 'PRICE_DESC' | 'RATING' | 'PREP_TIME'>('POPULAR');

  // Filter Funnel Sheet State
  const [isFilterSheetOpen, setIsFilterSheetOpen] = useState(false);
  const [filterNorthIndian, setFilterNorthIndian] = useState(false);
  const [filterSouthIndian, setFilterSouthIndian] = useState(false);
  const [filterHealthy, setFilterHealthy] = useState(false);
  const [filterAvailableOnly, setFilterAvailableOnly] = useState(false);

  // Menu items list
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [availableCoupons, setAvailableCoupons] = useState<AvailableCoupon[]>([]);

  // Dynamically derived hero slides from live DB coupons and menu items
  const heroSlides = useMemo<HeroSlideItem[]>(() => {
    const slides: HeroSlideItem[] = [];
    if (availableCoupons.length > 0) {
      const topCoupon = availableCoupons[0]!;
      slides.push({
        tag: 'SPECIAL OFFER',
        title: topCoupon.title || `${topCoupon.code} Special`,
        subtitle: topCoupon.description || `Use code ${topCoupon.code}`,
        img: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?auto=format&fit=crop&w=1200&q=80',
        couponCode: topCoupon.code,
        btnText: `Apply ${topCoupon.code} →`,
      });
    }
    const featured = menuItems.filter((m) => m.isAvailable && m.imageUrl).slice(0, 3);
    for (const dish of featured) {
      slides.push({
        tag: dish.category.toUpperCase(),
        title: dish.name,
        subtitle: dish.description || `${dish.name} - freshly prepared`,
        img: dish.imageUrl,
        categoryTarget: dish.category,
        dishTarget: dish.name.toLowerCase(),
        btnText: `Explore ${dish.category} →`,
      });
    }
    return slides;
  }, [availableCoupons, menuItems]);

  // Dynamically derived combo offers from database menu items
  const combos: ComboOffer[] = useMemo(() => {
    return menuItems
      .filter((m) => m.isCombo || (m.comboComponents && m.comboComponents.length > 0) || m.category === 'Combos')
      .map((m) => {
        const bps = m.comboDiscountBps ?? 1000;
        const constituentSumPaise = (m.comboComponents || []).reduce(
          (acc, comp) => acc + comp.menuItem.pricePaise * comp.defaultQuantity,
          0,
        );
        const origPaise =
          constituentSumPaise > m.pricePaise
            ? constituentSumPaise
            : Math.round((m.pricePaise * 10_000) / Math.max(1, 10_000 - bps));
        const savings = Math.max(0, origPaise - m.pricePaise);
        const pct = Math.round(bps / 100);
        return {
          id: m.id,
          name: m.name,
          tag: m.dietaryTag === 'VEG' ? '🌿 PURE VEG COMBO' : '🍱 CHEF COMBO',
          badge: pct > 0 ? `SAVE ${pct}%` : 'COMBO BUNDLE',
          comboPricePaise: m.pricePaise,
          originalPricePaise: origPaise,
          savingsPaise: savings,
          discountPercent: pct,
          vegType: m.dietaryTag === 'VEG' ? 'VEG' : 'NON_VEG',
          prepTimeMinutes: m.prepTimeMinutes || 15,
          rating: m.rating || 4.8,
          imageUrl: m.imageUrl,
          description: m.description,
          components: [],
        };
      });
  }, [menuItems]);

  // Dynamically derived promotional offers from database coupons
  const offersData = useMemo(() => {
    return availableCoupons.map((c) => ({
      id: c.code,
      code: c.code,
      title: c.tag || c.code,
      discountDesc: `On orders above ₹${Math.ceil(c.minOrderPaise / 100)}`,
      validity: 'Valid today on dine-in',
      discountPaise: c.fixedPaise || (c.percent ? c.percent : 0),
    }));
  }, [availableCoupons]);

  const categoriesToDisplay = useMemo(() => {
    const raw = categories.length > 0 ? categories : (DEFAULT_CATEGORIES as unknown as string[]);
    const hasCombos = raw.some((c) => c.toLowerCase() === 'combos');
    if (!hasCombos) return raw;
    const withoutCombos = raw.filter((c) => c.toLowerCase() !== 'combos');
    const combosName = raw.find((c) => c.toLowerCase() === 'combos') || 'Combos';
    return [combosName, ...withoutCombos];
  }, [categories]);

  const fetchLiveCoupons = useCallback(async (outletId?: string, orgId?: string) => {
    try {
      const qs = new URLSearchParams();
      if (outletId) qs.set('outlet_id', outletId);
      if (orgId) qs.set('org_id', orgId);
      const url = qs.toString() ? `/api/v1/public/coupons?${qs.toString()}` : '/api/v1/public/coupons';
      const res = await fetch(url);
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data)) {
        const mapped: AvailableCoupon[] = data.map((c: any) => {
          const type = (c.type || 'FLAT').toUpperCase() as 'PERCENT' | 'PERCENTAGE' | 'FIXED' | 'FLAT';
          const isPercent = type === 'PERCENT' || type === 'PERCENTAGE';
          const valNum = Number(c.discountValue ?? c.discount_value ?? c.value ?? 0);
          const minPaise = Number(c.minOrderPaise ?? c.min_order_paise ?? 0);
          const maxPaise = c.maxDiscountPaise ?? c.max_discount_paise ? Number(c.maxDiscountPaise ?? c.max_discount_paise) : undefined;
          return {
            id: c.id,
            code: c.code,
            type,
            value: valNum,
            discountValue: valNum,
            percent: isPercent ? (valNum > 100 ? Math.round(valNum / 100) : valNum) : undefined,
            fixedPaise: !isPercent ? valNum : undefined,
            discountPaise: !isPercent ? valNum : 0,
            maxDiscountPaise: maxPaise,
            minOrderPaise: minPaise,
            tag: c.tag || (isPercent ? `${Math.round(valNum / 100)}% OFF` : `₹${Math.round(valNum / 100)} OFF`),
            title: c.title || (isPercent ? `Flat ${Math.round(valNum / 100)}% Off Your Feast` : `₹${Math.round(valNum / 100)} Instant Savings`),
            description: c.description || (minPaise > 0 ? `Valid on orders above ₹${Math.ceil(minPaise / 100)}` : 'No minimum order required'),
            validity: c.validity || 'Valid today on dine-in',
            isActive: c.isActive ?? c.is_active ?? true,
          };
        });
        setAvailableCoupons(mapped);
        useOrderStore.getState().setCoupons(mapped);
      }
    } catch {
      // Keep previous coupons
    }
  }, []);

  // Cart & Line Items (with robust localStorage persistence and SSR hydration safety via Zustand)
  const [isMounted, setIsMounted] = useState(false);
  const cartLines = useOrderStore((state) => state.cartLines);
  const setCartLines = useOrderStore((state) => state.setCartLines);
  const [isAvailableCouponsOpen, setIsAvailableCouponsOpen] = useState(false);

  // Load cart from localStorage once on client mount to avoid SSR hydration mismatches
  useEffect(() => {
    setIsMounted(true);
    useOrderStore.getState().hydrateFromStorage();
  }, []);
  const isCartOpen = useOrderStore((s) => s.isCartOpen);
  const setIsCartOpen = useOrderStore((s) => s.setIsCartOpen);
  const [isPlacingOrder, setIsPlacingOrder] = useState(false);
  const pendingCheckoutOrderRef = useRef<{
    sessionId: string;
    cartKey: string;
    order: any;
  } | null>(null);
  const appliedCoupon = useOrderStore((s) => s.appliedCoupon);
  const setAppliedCoupon = useOrderStore((s) => s.setAppliedCoupon);
  const [couponInput, setCouponInput] = useState('');
  const [couponError, setCouponError] = useState<string | null>(null);

  // Accordion-style in-place customisation state (Only one item expanded at a time)
  const [expandedAccordionItemId, setExpandedAccordionItemId] = useState<string | null>(null);

  // ── Diner Profiles & Taste Preferences State ──
  // Saved diner profiles belong strictly to authenticated customers.
  // When logged out (!customerToken), dinerProfiles is empty and never displayed.
  const [dinerProfiles, setDinerProfiles] = useState<DinerProfile[]>([]);

  // Plate Naming & Profile Modal State
  const [plateNamingTarget, setPlateNamingTarget] = useState<{
    type: 'COMBO' | 'ITEM';
    compId?: string;
    plateId?: string;
    plateIndex?: number;
    currentName: string;
  } | null>(null);
  const [plateNameInput, setPlateNameInput] = useState('');

  // ── Item & Combo Customization State ──
  const activeCustomizingItem = useOrderStore((s) => s.customizingItem);
  const setActiveCustomizingItem = useOrderStore((s) => s.setCustomizingItem);
  const [editingCartContext, setEditingCartContext] = useState<{
    cartLineId: string;
    focusedComponentId?: string | null;
  } | null>(null);
  const activeProfileId = useOrderStore((s) => s.activeProfileId);
  const selectActiveProfile = useOrderStore((s) => s.selectActiveProfile);
  const clearActiveProfile = useOrderStore((s) => s.clearActiveProfile);

  // Fly-to-Cart Animation State
  const cartIconRef = useRef<HTMLButtonElement>(null);
  const [flyingGhost, setFlyingGhost] = useState<{
    startX: number;
    startY: number;
    targetX: number;
    targetY: number;
    imgUrl: string;
  } | null>(null);
  const [cartPulse, setCartPulse] = useState(false);

  // Toast message
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Orders History State: Only paid orders are visible (unpaid/pending items remain in cart)
  // Four sections for order status: PREPARING, ON_HOLD (Serve Later), SERVED, CANCELLED
  const [sessionOrders, setSessionOrders] = useState<TableOrderRecord[]>([]);
  const isOrdersHistoryOpen = useOrderStore((s) => s.isOrdersHistoryOpen);
  const setIsOrdersHistoryOpen = useOrderStore((s) => s.setIsOrdersHistoryOpen);
  const [ordersViewMode, setOrdersViewMode] = useState<'CURRENT' | 'PAST_HISTORY'>('CURRENT');
  const [releasedHoldPlateKeys, setReleasedHoldPlateKeys] = useState<Record<string, boolean>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const raw = localStorage.getItem('dineflow_released_holds');
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });
  const [expandedPlateKeys, setExpandedPlateKeys] = useState<Record<string, boolean>>({});

  // Clean released holds cache when session changes
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem('dineflow_released_holds');
      } catch {}
    }
    setReleasedHoldPlateKeys({});
  }, [activeSessionId]);

  const handleReleaseHold = async (plateKeys: string[], itemName?: string) => {
    // 1. Persist to PostgreSQL database via backend API for each plate's item
    const pairs = new Set<string>();
    plateKeys.forEach((k) => {
      // Plate key format: `${ord.id}-${it.id}-${pIdx}`
      const parts = k.split('-');
      if (parts.length >= 10) {
        const orderId = parts.slice(0, 5).join('-');
        const itemId = parts.slice(5, 10).join('-');
        pairs.add(`${orderId}::${itemId}`);
      }
    });

    let anySuccess = false;
    const primaryPref: 'customer' | 'guest' = loadCustomerAuth()?.accessToken ? 'customer' : 'guest';
    const fallbackPref: 'customer' | 'guest' = primaryPref === 'customer' ? 'guest' : 'customer';
    const hasGuestToken = Boolean(loadGuestSession()?.guestSessionToken);
    const hasCustomerToken = Boolean(loadCustomerAuth()?.accessToken);

    for (const pair of pairs) {
      const [orderId, itemId] = pair.split('::');
      if (orderId && itemId) {
        try {
          const url = `/api/v1/customer/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/release-hold`;
          const init: RequestInit = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          };
          let res = await customerApiFetch(url, init, { preferToken: primaryPref });
          if (
            (res.status === 401 || res.status === 403) &&
            ((fallbackPref === 'guest' && hasGuestToken) || (fallbackPref === 'customer' && hasCustomerToken))
          ) {
            res = await customerApiFetch(url, init, { preferToken: fallbackPref });
          }
          if (res.ok) {
            anySuccess = true;
          } else {
            const errData = await res.json().catch(() => ({}));
            setToastMessage(errData.detail || errData.message || 'Could not fire dish to kitchen');
            setTimeout(() => setToastMessage(null), 4000);
          }
        } catch (err) {
          console.warn('Failed to notify backend of hold release:', err);
          setToastMessage('Network error while firing dish to kitchen. Please retry.');
          setTimeout(() => setToastMessage(null), 4000);
        }
      }
    }

    if (anySuccess) {
      setReleasedHoldPlateKeys((prev) => {
        const next = { ...prev };
        plateKeys.forEach((k) => {
          next[k] = true;
        });
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem('dineflow_released_holds', JSON.stringify(next));
          } catch {}
        }
        return next;
      });

      setToastMessage(`🍳 Sent to kitchen! Chef will start preparing ${itemName || 'your item'} now.`);
      setTimeout(() => setToastMessage(null), 4000);

      // Re-sync live session orders from backend
      if (activeSessionId) {
        await fetchSessionOrders(activeSessionId);
      }
    }
  };

  // ── Smart Kitchen Serve-Later Auto-Prompt State & Actions ──
  const serveLaterDismissedUntil = useOrderStore((s) => s.serveLaterDismissedUntil);
  const setServeLaterDismissedUntil = useOrderStore((s) => s.setServeLaterDismissedUntil);
  const serveLaterPrompt = useOrderStore((s) => s.serveLaterPrompt);
  const setServeLaterPrompt = useOrderStore((s) => s.setServeLaterPrompt);
  const isBookingModalOpen = useOrderStore((s) => s.isBookingModalOpen);
  const setIsBookingModalOpen = useOrderStore((s) => s.setIsBookingModalOpen);
  const openBookingModal = useOrderStore((s) => s.openBookingModal);
  const storeOrderType = useOrderStore((s) => s.orderType);
  const setOrderType = useOrderStore((s) => s.setOrderType);
  const [serveLaterModalDismissed, setServeLaterModalDismissed] = useState(false);

  const activeServeLaterOrder = useMemo(() => {
    if (serveLaterModalDismissed) return null;
    if (serveLaterDismissedUntil && Date.now() < serveLaterDismissedUntil) {
      return null;
    }

    return sessionOrders.find((ord) => {
      const isReleasedEligible =
        ord.payment_status === 'PAID' ||
        ord.payment_method === 'CASH_APPROVED' ||
        (ord.payment_status === 'POSTPAID_OPEN' && ord.order_type === 'DINE_IN');
      if (!isReleasedEligible) return false;
      const hasHeldItems = ord.items.some((it) => {
        const plateKey = `${ord.id}-${it.id}-1`;
        const isReleased =
          Boolean(releasedHoldPlateKeys[plateKey]) ||
          Boolean(it.notes?.includes('[RELEASED_TO_KITCHEN]')) ||
          it.hold_status === 'RELEASED';
        return (
          !isReleased &&
          (it.hold_status === 'SERVE_LATER_HOLD' ||
            (!it.hold_status &&
              isDessertOrPostMealItem(it.name_snapshot, it.notes) &&
              it.status !== 'SERVED' &&
              it.status !== 'CANCELLED'))
        );
      });
      if (!hasHeldItems) return false;

      // Trigger if backend marked prompt sent or main courses served >= 15m
      if (ord.serve_later_prompt_sent_at) return true;
      if (ord.main_course_served_at) {
        const elapsedMs = Date.now() - new Date(ord.main_course_served_at).getTime();
        if (elapsedMs >= 15 * 60 * 1000) return true;
      }
      return false;
    }) ?? null;
  }, [sessionOrders, serveLaterDismissedUntil, serveLaterModalDismissed, releasedHoldPlateKeys]);

  const handleSnoozeServeLater = async (orderId: string, minutes: number = 10) => {
    setServeLaterDismissedUntil(Date.now() + minutes * 60 * 1000);
    try {
      await customerApiFetch(
        `/api/v1/customer/orders/${encodeURIComponent(orderId)}/serve-later/snooze`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ minutes }),
        },
        { preferToken: loadCustomerAuth() ? 'customer' : 'guest' },
      );
      showToast(`⏰ Reminding you in ${minutes} minutes. Enjoy your meal!`);
    } catch {
      showToast(`⏰ Snoozed for ${minutes} minutes.`);
    }
  };

  useEffect(() => {
    if (!activeServeLaterOrder) return;
    const itemNames = activeServeLaterOrder.items
      .filter(
        (it) =>
          it.hold_status === 'SERVE_LATER_HOLD' ||
          (!it.hold_status && isDessertOrPostMealItem(it.name_snapshot, it.notes) && it.status !== 'SERVED' && it.status !== 'CANCELLED')
      )
      .map((it) => it.name_snapshot);
    setServeLaterPrompt({
      orderId: activeServeLaterOrder.id,
      itemNames: itemNames.length > 0 ? itemNames : ['Desserts & Beverages'],
      promptedAt: activeServeLaterOrder.serve_later_prompt_sent_at || new Date().toISOString(),
    });
  }, [activeServeLaterOrder, setServeLaterPrompt]);

  // Customer Authentication & Profile State (isAuthModalOpen sourced from Zustand store)
  const isAuthModalOpen = useOrderStore((s) => s.isAuthModalOpen);
  const setIsAuthModalOpen = useOrderStore((s) => s.setIsAuthModalOpen);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [customerToken, setCustomerToken] = useState<string | null>(null);
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [customerProfile, setCustomerProfile] = useState<{
    phone: string;
    email?: string | null;
    displayName: string;
    loyaltyPoints: number;
    loyaltyTier: string;
  } | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');

  // Comprehensive Diner Profile Editor State (Driven strictly by PREFERENCE_TAXONOMY)
  const [editingDinerProfile, setEditingDinerProfile] = useState<DinerProfile | null>(null);
  const [isNewDinerProfile, setIsNewDinerProfile] = useState(false);
  const [editorName, setEditorName] = useState('');
  const [editorPreferences, setEditorPreferences] = useState<Record<string, string | string[]>>({});
  const [editorNotes, setEditorNotes] = useState('');

  // Payment Settlement State (sourced from Zustand store — prepaid UPI only)
  const isPaymentModalOpen = useOrderStore((s) => s.isPaymentModalOpen);
  const setIsPaymentModalOpen = useOrderStore((s) => s.setIsPaymentModalOpen);
  const paymentLoading = useOrderStore((s) => s.paymentLoading);
  const setPaymentLoading = useOrderStore((s) => s.setPaymentLoading);
  const paymentQrData = useOrderStore((s) => s.paymentQrData);
  const setPaymentQrData = useOrderStore((s) => s.setPaymentQrData);
  const paymentSuccessData = useOrderStore((s) => s.paymentSuccessData);
  const setPaymentSuccessData = useOrderStore((s) => s.setPaymentSuccessData);

  // Food Item Reviews State
  const [reviewingOrder, setReviewingOrder] = useState<TableOrderRecord | null>(null);
  const [dishRatings, setDishRatings] = useState<Record<string, { rating: number; review: string }>>({});
  const [overallOrderRating, setOverallOrderRating] = useState<number>(0);
  const [overallOrderComment, setOverallOrderComment] = useState<string>('');
  const [selectedReviewTags, setSelectedReviewTags] = useState<string[]>([]);
  const [submittingReview, setSubmittingReview] = useState<boolean>(false);
  const [reviewedOrderIds, setReviewedOrderIds] = useState<Set<string>>(new Set());

  // Outlet config & billing mode (strictly loaded from PostgreSQL /api/v1/public/outlet-config)
  const [outletConfig, setOutletConfig] = useState<PublicOutletConfig | null>(null);
  const [isPayingOpenBill, setIsPayingOpenBill] = useState(false);
  const [isRequestingBill, setIsRequestingBill] = useState(false);

  // Table Concierge Service Calls State
  const [serviceCalls, setServiceCalls] = useState<CustomerServiceCallRecord[]>([]);
  const [serviceCallsLoading, setServiceCallsLoading] = useState(false);
  const [isTableServiceOpen, setIsTableServiceOpen] = useState(false);
  const [cancellingCallId, setCancellingCallId] = useState<string | null>(null);
  const [recallingCallId, setRecallingCallId] = useState<string | null>(null);
  const activeServiceCallCount = useMemo(
    () => serviceCalls.filter((c) => isServiceCallActiveStatus(c.status)).length,
    [serviceCalls],
  );

  // Chef AI Chat State
  const [isAiOpen, setIsAiOpen] = useState(false);
  const [aiInput, setAiInput] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiSessionId, setAiSessionId] = useState<string | null>(null);
  const aiMessagesEndRef = useRef<HTMLDivElement>(null);
  const [aiMessages, setAiMessages] = useState<
    Array<{
      role: 'assistant' | 'user';
      text: string;
      proposedCartItems?: Array<{
        itemId: string;
        name: string;
        quantity: number;
        pricePaise: number;
        notes?: string;
      }>;
      proposedServiceCall?: ProposedServiceCall;
      serviceCallState?: 'IDLE' | 'SENDING' | 'SENT' | 'DISMISSED';
      sentCallId?: string;
      editedServiceNote?: string;
    }>
  >([
    {
      role: 'assistant',
      text: "Namaste! I'm Chef AI. 👨‍🍳 Looking for dish recommendations, spice customisations, or pairing ideas for your table?",
    },
  ]);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  // Auto-scroll Chef AI conversation to bottom
  useEffect(() => {
    if (isAiOpen) {
      aiMessagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [aiMessages, aiLoading, isAiOpen]);

  // ── 1. Hero Carousel Auto-Rotation ─────────────────────────────────────────
  useEffect(() => {
    if (heroSlides.length <= 1) return;
    const timer = setInterval(() => {
      setHeroIndex((prev) => (prev + 1) % heroSlides.length);
    }, 4500);
    return () => clearInterval(timer);
  }, [heroSlides.length]);

  // ── 2. Table Directory, Manual / NFC / Signed QR Session & Drawers ──────────
  const [activeSlug, setActiveSlug] = useState<string | undefined>(undefined);

  const loadOutletTablesForTenant = useCallback(async (outletIdToLoad?: string, slugToLoad?: string) => {
    const dir = await fetchOutletTableDirectory(outletIdToLoad, slugToLoad);
    if (dir) {
      setOutletTables(dir.tables);
      setOutletTablesLoaded(true);
      if (dir.outletId) setActiveOutletId(dir.outletId);
      if (dir.orgId) setActiveOrgId(dir.orgId);
      return dir;
    }
    setOutletTablesLoaded(true);
    return null;
  }, []);

  const openTopTableDrawer = useCallback(() => {
    setIsTopTableClosing(false);
    setTableNumberInput((prev) => prev || (selectedTable !== '--' ? sanitizeTableDigits(selectedTable) : ''));
    setIsTableModalOpen(true);
    const tenant = resolveTenantIds(loadGuestSession());
    const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
    const devFallbackOutlet = isDev ? DEFAULT_DEV_OUTLET_ID : undefined;
    const targetOutlet = activeOutletId || tenant.outletId || devFallbackOutlet || undefined;
    if (!outletTablesLoaded || outletTables.length === 0) {
      void loadOutletTablesForTenant(targetOutlet, activeSlug);
    }
  }, [activeOutletId, activeSlug, loadOutletTablesForTenant, outletTables.length, outletTablesLoaded, selectedTable]);

  const closeTopTableDrawer = useCallback(() => {
    if (!isTableModalOpen || isTopTableClosing) return;
    setIsTopTableClosing(true);
    setTimeout(() => {
      setIsTableModalOpen(false);
      setIsTopTableClosing(false);
    }, 300);
  }, [isTableModalOpen, isTopTableClosing]);

  // Synchronize top table drawer inputs & tables whenever isTableModalOpen opens (e.g. via TopNavBar)
  useEffect(() => {
    if (isTableModalOpen) {
      setIsTopTableClosing(false);
      setTableNumberInput((prev) => prev || (selectedTable !== '--' ? sanitizeTableDigits(selectedTable) : ''));
      const tenant = resolveTenantIds(loadGuestSession());
      const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
      const devFallbackOutlet = isDev ? DEFAULT_DEV_OUTLET_ID : undefined;
      const targetOutlet = activeOutletId || tenant.outletId || devFallbackOutlet || undefined;
      if (!outletTablesLoaded || outletTables.length === 0) {
        void loadOutletTablesForTenant(targetOutlet, activeSlug);
      }
    }
  }, [isTableModalOpen, activeOutletId, activeSlug, loadOutletTablesForTenant, outletTables.length, outletTablesLoaded, selectedTable]);

  const openBottomAuthSheet = useCallback(
    (_mode: 'SIGNIN' | 'SIGNUP' = 'SIGNIN') => {
      setIsAuthModalOpen(true);
    },
    [setIsAuthModalOpen],
  );

  const closeBottomAuthSheet = useCallback(() => {
    setIsAuthModalOpen(false);
  }, [setIsAuthModalOpen]);

  const getLiveTableValidation = useCallback(
    (digits: string): { matched: OutletTableInfo | null; error: string } => {
      return validateLiveTable(
        digits,
        outletTables,
        outletTablesLoaded,
        activeOutletId,
        (devOutletId) => {
          void loadOutletTablesForTenant(devOutletId, activeSlug);
        },
      );
    },
    [activeOutletId, activeSlug, loadOutletTablesForTenant, outletTables, outletTablesLoaded],
  );

  const topTableValidation = useMemo(
    () => getLiveTableValidation(tableNumberInput),
    [getLiveTableValidation, tableNumberInput],
  );

  const cartCheckoutTableValidation = useMemo(
    () => getLiveTableValidation(cartCheckoutTableDigits),
    [cartCheckoutTableDigits, getLiveTableValidation],
  );

  const cartPlateValidation = useMemo(
    () => getLiveTableValidation(cartPlateDigits),
    [cartPlateDigits, getLiveTableValidation],
  );

  const orderPlateValidation = useMemo(
    () => getLiveTableValidation(editingOrderPlateDigits),
    [editingOrderPlateDigits, getLiveTableValidation],
  );

  const establishSignedTableSession = async (qrToken: string, pax: number = 2) => {
    const res = await openSignedTableSession(qrToken, pax);
    if (!res.ok) {
      useOrderStore.getState().setIsTableVerified(false);
      showToast(res.error);
      return null;
    }
    useOrderStore.getState().setSessionDetails({
      sessionId: res.session.sessionId,
      tableId: res.session.tableId,
      orgId: res.session.orgId,
      outletId: res.session.outletId,
      activeTables: res.session.activeTables ?? [
        {
          tableId: res.session.tableId,
          tableNumber: res.session.tableNumber || '',
          sessionId: res.session.sessionId,
          floorState: 'OCCUPIED',
        },
      ],
      ...(res.session.dinerLabel !== undefined ? { dinerLabel: res.session.dinerLabel } : {}),
      joinCode: res.session.joinCode ?? null,
    });
    if (res.session.tableNumber) {
      useOrderStore.getState().setSelectedTable(res.session.tableNumber);
    }
    useOrderStore.getState().setIsTableVerified(true);
    void loadOutletTablesForTenant(res.session.outletId);
    fetchSessionOrders(res.session.sessionId);
    return res.session;
  };

  const establishManualTableSession = async (
    outletIdToUse: string | undefined,
    tableNumber: string,
    pax: number = 2,
    slugToUse?: string,
    joinCode?: string,
  ) => {
    const res = await openManualTableSession(outletIdToUse, tableNumber, pax, slugToUse ?? activeSlug, joinCode);
    if (!res.ok) {
      showToast(res.error);
      return null;
    }
    useOrderStore.getState().setSessionDetails({
      sessionId: res.session.sessionId,
      tableId: res.session.tableId,
      orgId: res.session.orgId,
      outletId: res.session.outletId,
      activeTables: res.session.activeTables ?? [
        {
          tableId: res.session.tableId,
          tableNumber: res.session.tableNumber || tableNumber,
          sessionId: res.session.sessionId,
          floorState: 'OCCUPIED',
        },
      ],
      ...(res.session.dinerLabel !== undefined ? { dinerLabel: res.session.dinerLabel } : {}),
      joinCode: res.session.joinCode ?? null,
    });
    useOrderStore.getState().setSelectedTable(res.session.tableNumber || tableNumber);
    useOrderStore.getState().setIsTableVerified(true);
    void loadOutletTablesForTenant(res.session.outletId, slugToUse ?? activeSlug);
    fetchSessionOrders(res.session.sessionId);
    return res.session;
  };

  const applyActiveGuestSession = useCallback(
    (sess: GuestSessionState, slugHint?: string) => {
      useOrderStore.getState().setSessionDetails({
        sessionId: sess.sessionId,
        tableId: sess.tableId,
        orgId: sess.orgId,
        outletId: sess.outletId,
        activeTables: sess.activeTables ?? [
          {
            tableId: sess.tableId,
            tableNumber: sess.tableNumber || '',
            sessionId: sess.sessionId,
            floorState: 'OCCUPIED',
          },
        ],
        ...(sess.dinerLabel !== undefined ? { dinerLabel: sess.dinerLabel } : {}),
        ...(sess.joinCode !== undefined ? { joinCode: sess.joinCode } : {}),
      });
      if (sess.tableNumber) {
        useOrderStore.getState().setSelectedTable(sess.tableNumber);
      }
      useOrderStore.getState().setIsTableVerified(true);
      void loadOutletTablesForTenant(sess.outletId, slugHint);
    },
    [loadOutletTablesForTenant],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;

    async function initializeSession() {
      const urlParams = new URLSearchParams(window.location.search);
      const { signedQrToken, tableNumberParam, outletIdParam, slugParam } = extractUrlTableAndOutlet(urlParams);
      const tenant = resolveTenantIds(loadGuestSession(outletIdParam));
      const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
      const devFallbackOutlet = isDev ? DEFAULT_DEV_OUTLET_ID : undefined;
      const targetOutletId = outletIdParam || tenant.outletId || devFallbackOutlet || undefined;
      if (slugParam) setActiveSlug(slugParam);

      // Re-hydrate outlet-scoped localStorage state first so cart & booking survive tab closures
      useOrderStore.getState().hydrateFromStorage(targetOutletId);

      // 1. Sync Table Selection immediately when URL params are parsed
      if (tableNumberParam) {
        useOrderStore.getState().setSelectedTable(tableNumberParam);
      }

      if (targetOutletId) {
        useOrderStore.getState().setSessionDetails({
          outletId: targetOutletId,
          orgId: tenant.orgId || (isDev ? DEFAULT_DEV_ORG_ID : ''),
        });
        setActiveOutletId(targetOutletId);
      }
      void loadOutletTablesForTenant(targetOutletId, slugParam || undefined);

      // 2. Pre-hydrate from local/session storage if existing guest session is present
      const existing = loadGuestSession(targetOutletId);
      if (existing?.sessionId) {
        useOrderStore.getState().setSessionDetails({
          sessionId: existing.sessionId,
          tableId: existing.tableId,
          orgId: existing.orgId,
          outletId: existing.outletId,
          activeTables: Array.isArray(existing.activeTables) ? existing.activeTables : [],
          ...(existing.dinerLabel !== undefined ? { dinerLabel: existing.dinerLabel } : {}),
          ...(existing.joinCode !== undefined ? { joinCode: existing.joinCode } : {}),
        });
        if (existing.tableNumber) {
          useOrderStore.getState().setSelectedTable(existing.tableNumber);
        }
        useOrderStore.getState().setIsTableVerified(true);
      }

      // 3. If signed QR token is present, establish signed dine-in session as default (no mode prompt)
      if (signedQrToken) {
        useOrderStore.getState().setOrderType('DINE_IN');
        await establishSignedTableSession(signedQrToken, tablePax);
        return;
      }

      // 4. If table number param without QR token, establish manual dine-in session as default
      if (tableNumberParam) {
        useOrderStore.getState().setOrderType('DINE_IN');
        await establishManualTableSession(targetOutletId, tableNumberParam, tablePax, slugParam || undefined);
        return;
      }

      // 5. Silently restore customer refresh cookie first so logged-in diners returning in a new tab
      // also restore their active tables & orders before any table selection prompt is shown.
      const orgHint = tenant.orgId || existing?.orgId || (isDev ? DEFAULT_DEV_ORG_ID : '');
      if (!loadCustomerAuth()?.accessToken) {
        const refreshed = await refreshCustomerSessionRemote(orgHint || undefined);
        if (active && refreshed) {
          setCustomerToken(refreshed.accessToken);
          setCustomerId(refreshed.customerId);
        }
      }

      const resumed = await resumeCustomerSessionRemote(orgHint || undefined);
      if (!active) return;

      if (resumed?.active && resumed.primaryTable) {
        const resolvedOrg = resumed.orgId || orgHint;
        const resolvedOutlet = resumed.outletId || targetOutletId || '';
        if (resolvedOrg === 'a0000000-0000-0000-0000-000000000001') {
          clearGuestSession(resolvedOutlet);
        } else {
          useOrderStore.getState().setSessionDetails({
            sessionId: resumed.primaryTable.sessionId,
            tableId: resumed.primaryTable.tableId,
            orgId: resolvedOrg,
            outletId: resolvedOutlet,
            activeTables: resumed.activeTables,
            dinerLabel: resumed.dinerLabel ?? null,
            ...(resumed.joinCode !== undefined ? { joinCode: resumed.joinCode } : {}),
          });
          if (resumed.primaryTable.tableNumber) {
            useOrderStore.getState().setSelectedTable(
              resumed.primaryTable.tableNumber,
              tablePax,
              resumed.primaryTable.tableId,
              resumed.primaryTable.sessionId,
            );
          }
          useOrderStore.getState().setIsTableVerified(true);
          useOrderStore.getState().setOrderType('DINE_IN');
          if (resolvedOutlet) {
            void loadOutletTablesForTenant(resolvedOutlet, slugParam || undefined);
          }
          if (resumed.orders.length > 0) {
            setSessionOrders(deduplicateOrders(resumed.orders as unknown as TableOrderRecord[]));
          }
          void fetchSessionOrders(resumed.primaryTable.sessionId);
          return;
        }
      }

      if (resumed && !resumed.active && (resumed.reason === 'ALL_TABLES_CLEANED' || resumed.dissolved)) {
        clearGuestSession(targetOutletId || existing?.outletId);
        const isDevEnv = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
        useOrderStore.getState().setSessionDetails({
          sessionId: '',
          tableId: '',
          orgId: isDevEnv ? DEFAULT_DEV_ORG_ID : '',
          outletId: isDevEnv ? DEFAULT_DEV_OUTLET_ID : '',
          activeTables: [],
          dinerLabel: null,
          joinCode: null,
        });
        useOrderStore.getState().setSelectedTable('--');
        useOrderStore.getState().setIsTableVerified(false);
        setSessionOrders([]);
        setServiceCalls([]);
        setIsTableServiceOpen(false);
        if (existing?.sessionId) {
          showToast('Your table session has ended — thank you for dining with us!');
        }
        if (!urlParams.get('payment_success')) {
          useOrderStore.getState().openBookingModal('DINE_IN');
        }
        return;
      }

      if (existing && resumed === null) {
        applyActiveGuestSession(existing, slugParam || undefined);
        void fetchSessionOrders(existing.sessionId);
        return;
      }

      // No table detected from QR, NFC link, or active cookie -> open unified Dine-In / Pre-Book / Takeaway selector.
      if (!urlParams.get('payment_success')) {
        useOrderStore.getState().openBookingModal('DINE_IN');
      }
    }

    void initializeSession();
    return () => {
      active = false;
    };
  }, [applyActiveGuestSession, loadOutletTablesForTenant, tablePax]);

  // ── 3. Fetch Live Menu from API ───────────────────────────────────────────
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.get('payment_success')) {
        setCartLines([]);
        try {
          localStorage.removeItem('dineflow_customer_cart_v2');
        } catch {}
        setOrdersViewMode('CURRENT');
        setIsOrdersHistoryOpen(true);
        showToast('Payment confirmed via PhonePe! Kitchen is preparing your dishes 🍳');
        window.history.replaceState({}, '', window.location.pathname);
        void fetchSessionOrders(loadGuestSession()?.sessionId);
      } else if (urlParams.get('payment_cancelled') || urlParams.get('payment_failed')) {
        setIsCartOpen(true);
        showToast('⚠️ Payment was not completed. Your dishes are saved in your cart — tap below to retry!');
        window.history.replaceState({}, '', window.location.pathname);
      }
    }
  }, []);

  useEffect(() => {
    async function fetchLiveMenu() {
      const tenant = resolveTenantIds(loadGuestSession());
      let orgToFetch = activeOrgId || tenant.orgId;
      let outletToFetch = activeOutletId || tenant.outletId;
      if (orgToFetch === 'a0000000-0000-0000-0000-000000000001') {
        orgToFetch = DEFAULT_DEV_ORG_ID;
        outletToFetch = DEFAULT_DEV_OUTLET_ID;
      }
      if (!orgToFetch) return;

      if (outletToFetch) {
        try {
          const cfgRes = await fetch(
            `/api/v1/public/outlet-config?outlet_id=${encodeURIComponent(outletToFetch)}`,
          );
          if (cfgRes.ok) {
            const cfg = (await cfgRes.json()) as PublicOutletConfig;
            setOutletConfig(cfg);
            useOrderStore.getState().setOutletTaxConfig({
              gstRegime: cfg.gstRegime,
              gstMode: cfg.gstMode,
              defaultGstRateBps: cfg.defaultGstRateBps,
              gstin: cfg.gstin,
              fssaiNumber: cfg.fssaiNumber,
            });
            if (cfg.features?.COUPONS_LOYALTY) {
              void fetchLiveCoupons(outletToFetch, orgToFetch);
            } else {
              setAvailableCoupons([]);
              useOrderStore.getState().setCoupons([]);
            }
            const curType = useOrderStore.getState().orderType;
            if (curType === 'PRE_BOOK_DINE_IN' && !cfg.features?.PRE_BOOK_RESERVATIONS) {
              useOrderStore.getState().setOrderType('DINE_IN');
            } else if (curType === 'TAKEAWAY' && !cfg.features?.TAKEAWAY_ORDERING) {
              useOrderStore.getState().setOrderType('DINE_IN');
            }
          }
        } catch {
          // Leave outletConfig null on transient failure (default-deny UI)
        }
      }

      try {
        const query = outletToFetch ? `?outlet_id=${encodeURIComponent(outletToFetch)}` : '';
        const res = await fetch(`/api/v1/public/menu/${encodeURIComponent(orgToFetch)}${query}`);
        if (res.ok) {
          const data = await res.json();
          if (data && data.items && Array.isArray(data.items)) {
            const catMap: Record<string, string> = {};
            if (Array.isArray(data.categories) && data.categories.length > 0) {
              const catNames = data.categories.map((c: any) => c.name as string);
              setCategories(catNames);
              data.categories.forEach((c: any) => {
                catMap[c.id] = c.name;
              });
            }

            const mapped: MenuItem[] = data.items.map((it: any) => {
              let cat = (it.category_name || catMap[it.category_id] || 'Main Course') as any;
              if (cat === 'Biryani' || cat === 'Rice & Biryani' || cat === 'Rice') {
                cat = 'Biryani & Rice';
              }
              const isNonSpicyCat = cat === 'Desserts' || cat === 'Beverages' || cat === 'Breads';
              let derivedSpice: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE' = 'NONE';
              if (!isNonSpicyCat) {
                if (it.spice_level !== undefined && it.spice_level !== null) {
                  derivedSpice = it.spice_level === 0 ? 'NONE' : it.spice_level > 1 ? 'HOT' : 'MEDIUM';
                } else {
                  derivedSpice = 'MILD';
                }
              }

              const mapModifierGroupsFromApi = (rawGroups: any[]): ModifierGroup[] => {
                if (!Array.isArray(rawGroups) || rawGroups.length === 0) return [];
                return rawGroups.map((mg: any) => {
                  const grpName =
                    typeof mg.name === 'object'
                      ? mg.name?.en || Object.values(mg.name)[0] || ''
                      : mg.name || '';
                  const selType =
                    mg.selection_type === 'SINGLE' ||
                    mg.selectionType === 'SINGLE' ||
                    mg.max === 1 ||
                    mg.max_select === 1 ||
                    mg.maxSelect === 1
                      ? 'SINGLE'
                      : 'MULTIPLE';
                  const rawMods = Array.isArray(mg.modifiers)
                    ? mg.modifiers
                    : Array.isArray(mg.options)
                    ? mg.options
                    : [];
                  return {
                    id: mg.group_id || mg.groupId || mg.id,
                    name: grpName,
                    selectionType: selType as 'SINGLE' | 'MULTIPLE',
                    minSelections: mg.min ?? mg.min_select ?? mg.minSelect ?? 0,
                    maxSelections: mg.max ?? mg.max_select ?? mg.maxSelect ?? (selType === 'SINGLE' ? 1 : 10),
                    isRequired: Boolean(mg.required ?? mg.is_required ?? mg.isRequired),
                    preferenceKey: mg.preference_key ?? mg.preferenceKey ?? null,
                    modifiers: rawMods.map((m: any) => ({
                      id: m.id,
                      name:
                        typeof m.name === 'object'
                          ? m.name?.en || Object.values(m.name)[0] || ''
                          : m.name || '',
                      pricePaise: m.price_paise ?? m.pricePaise ?? 0,
                      groupId: mg.group_id || mg.groupId || mg.id,
                      groupName: grpName,
                      isDefault: Boolean(m.is_default ?? m.isDefault),
                      isAvailable: m.is_available !== false && m.isAvailable !== false,
                      preferenceValue: m.preference_value ?? m.preferenceValue ?? null,
                    })),
                  };
                });
              };

              const liveModifierGroups: ModifierGroup[] = mapModifierGroupsFromApi(it.modifier_groups || []);

              const liveModifiers: ModifierOption[] =
                liveModifierGroups.length > 0
                  ? liveModifierGroups.flatMap((g) => g.modifiers)
                  : [];

              const rawComboComponents = Array.isArray(it.comboComponents)
                ? it.comboComponents
                : [];
              const liveComboComponents = rawComboComponents.map((cc: any) => ({
                id: cc.id,
                comboItemId: cc.comboItemId || it.id,
                componentItemId: cc.componentItemId,
                defaultQuantity: Number(cc.defaultQuantity ?? 1),
                isRemovable: Boolean(cc.isRemovable),
                allowExtraQuantity: Boolean(cc.allowExtraQuantity),
                allowSizeChange: Boolean(cc.allowSizeChange),
                sortOrder: Number(cc.sortOrder ?? 0),
                menuItem: {
                  id: cc.menuItem?.id || cc.componentItemId,
                  name: cc.menuItem?.name || '',
                  pricePaise: Number(cc.menuItem?.pricePaise ?? 0),
                  allowHalfPortion: Boolean(cc.menuItem?.allowHalfPortion),
                  halfPricePaise:
                    cc.menuItem?.halfPricePaise != null ? Number(cc.menuItem.halfPricePaise) : null,
                  dietaryType: cc.menuItem?.dietaryType || cc.menuItem?.vegType || 'VEG',
                  imageUrl: cc.menuItem?.imageUrl ?? null,
                  isAvailable: cc.menuItem?.isAvailable !== false,
                  modifierGroups: mapModifierGroupsFromApi(cc.menuItem?.modifierGroups || []),
                },
              }));

              const rawDbImageUrl =
                typeof it.image_url === 'string' && it.image_url.trim().length > 0
                  ? it.image_url.trim()
                  : null;
              const resolvedImage = rawDbImageUrl ? resolveDishImageUrl(rawDbImageUrl) : '';

              const desc =
                it.description ||
                (it.description_i18n
                  ? it.description_i18n.en || Object.values(it.description_i18n)[0]
                  : '') ||
                '';

              return {
                id: it.id,
                name: it.name,
                description: typeof desc === 'string' ? desc : '',
                category: cat,
                pricePaise: Number(it.price_paise),
                allowHalfPortion: Boolean(it.allow_half_portion),
                halfPricePaise:
                  it.half_price_paise != null ? Number(it.half_price_paise) : undefined,
                dietaryTag: it.veg_type === 'VEG' ? 'VEG' : 'NON_VEG',
                spiceLevel: derivedSpice,
                cuisine: it.cuisine || 'NORTH_INDIAN',
                isHealthy: Boolean(it.is_healthy),
                isAvailable: it.is_available !== false,
                rating:
                  it.rating !== undefined && it.rating !== null
                    ? parseFloat(it.rating)
                    : 4.8,
                ordersCount:
                  it.orders_count !== undefined && it.orders_count !== null
                    ? Number(it.orders_count)
                    : 0,
                prepTimeMinutes:
                  it.prep_time_min !== undefined && it.prep_time_min !== null
                    ? Number(it.prep_time_min)
                    : 15,
                defaultServeTiming:
                  it.defaultServeTiming === 'SERVE_LATER' || it.default_serve_timing === 'SERVE_LATER'
                    ? 'SERVE_LATER'
                    : 'IMMEDIATE',
                imageUrl: resolvedImage,
                isCombo: Boolean(it.isCombo ?? it.is_combo) || liveComboComponents.length > 0,
                comboDiscountBps: Number(it.comboDiscountBps ?? it.combo_discount_bps ?? 1000),
                comboComponents: liveComboComponents,
                modifiers: liveModifiers,
                modifierGroups: liveModifierGroups,
              };
            });

            setMenuItems(mapped);
          }
        }
      } catch {
        // Keep current live menu on network error
      }
    }
    fetchLiveMenu();
    const onFocus = () => { void fetchLiveMenu(); };
    window.addEventListener('focus', onFocus);
    const interval = setInterval(() => { void fetchLiveMenu(); }, 12000);
    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(interval);
    };
  }, [activeOrgId, activeOutletId]);

  // ── 4. Fetch Orders & Real-Time SSE Auto-Refresh ──────────────────────────
  const activeSessionIdsForPartition = useMemo(() => {
    const ids = new Set<string>();
    if (activeSessionId) ids.add(activeSessionId);
    activeTables.forEach((t) => {
      if (t.sessionId) ids.add(t.sessionId);
    });
    return Array.from(ids);
  }, [activeSessionId, activeTables]);

  const { currentSessionOrders, pastSessionOrders } = useMemo(
    () => partitionSessionAndPastOrders(sessionOrders, activeSessionIdsForPartition),
    [sessionOrders, activeSessionIdsForPartition],
  );

  const syncResumeTablesHealth = useCallback(async () => {
    const storeState = useOrderStore.getState();
    if (!storeState.activeSessionId && storeState.activeTables.length === 0) return;
    const resumed = await resumeCustomerSessionRemote(storeState.activeOrgId || undefined);
    if (!resumed) return;
    if (resumed.active && resumed.primaryTable) {
      storeState.setSessionDetails({
        sessionId: resumed.primaryTable.sessionId,
        tableId: resumed.primaryTable.tableId,
        ...(resumed.orgId ? { orgId: resumed.orgId } : {}),
        ...(resumed.outletId ? { outletId: resumed.outletId } : {}),
        activeTables: resumed.activeTables,
        dinerLabel: resumed.dinerLabel ?? null,
        ...(resumed.joinCode !== undefined ? { joinCode: resumed.joinCode } : {}),
      });
      if (resumed.primaryTable.tableNumber) {
        storeState.setSelectedTable(resumed.primaryTable.tableNumber);
      }
      storeState.setIsTableVerified(true);
      if (resumed.orders.length > 0) {
        setSessionOrders((prev) =>
          deduplicateOrders([...prev, ...(resumed.orders as unknown as TableOrderRecord[])]),
        );
      }
      return;
    }
    if (resumed.reason === 'ALL_TABLES_CLEANED' || resumed.dissolved) {
      clearGuestSession(storeState.activeOutletId || undefined);
      storeState.setSessionDetails({
        sessionId: '',
        tableId: '',
        activeTables: [],
        dinerLabel: null,
        joinCode: null,
      });
      storeState.setSelectedTable('--');
      storeState.setIsTableVerified(false);
      setSessionOrders([]);
      setServiceCalls([]);
      setIsTableServiceOpen(false);
      showToast('Your table session has ended — thank you for dining with us!');
    }
  }, []);

  const fetchSessionOrders = useCallback(
    async (sessionIdArg?: string, customerTokenOverride?: string) => {
      const custAuth = loadCustomerAuth();
      const guestSess = loadGuestSession();
      const hasCustomer = Boolean(customerTokenOverride || custAuth?.accessToken);
      const hasGuest = Boolean(guestSess?.guestSessionToken);
      if (!hasCustomer && !hasGuest) return;

      const storeState = useOrderStore.getState();
      const effectiveSessionId = sessionIdArg || storeState.activeSessionId || guestSess?.sessionId || '';
      if (guestSess?.sessionId && !storeState.activeSessionId) {
        storeState.setSessionDetails({
          sessionId: guestSess.sessionId,
          tableId: guestSess.tableId,
          orgId: guestSess.orgId,
          outletId: guestSess.outletId,
        });
      }

      try {
        const merged: TableOrderRecord[] = [];
        let gotSuccess = false;

        const primaryPref: 'customer' | 'guest' = hasCustomer ? 'customer' : 'guest';
        let myRes = await customerApiFetch('/api/v1/customer/orders/my', undefined, {
          preferToken: primaryPref,
          ...(customerTokenOverride ? { tokenOverride: customerTokenOverride } : {}),
        });
        if ((myRes.status === 401 || myRes.status === 403) && primaryPref === 'customer' && hasGuest && !customerTokenOverride) {
          myRes = await customerApiFetch('/api/v1/customer/orders/my', undefined, {
            preferToken: 'guest',
          });
        }
        if (myRes.ok) {
          const data = await myRes.json();
          if (Array.isArray(data)) {
            gotSuccess = true;
            merged.push(...(data as TableOrderRecord[]));
          }
        }

        // Only reconcile full session orders when sharing mode is not strict communal separation
        if (
          effectiveSessionId &&
          hasGuest &&
          !customerTokenOverride &&
          outletConfig?.tableSharingMode !== 'SHARED_COMMUNAL'
        ) {
          const sessRes = await customerApiFetch(
            `/api/v1/customer/orders/session/${encodeURIComponent(effectiveSessionId)}`,
            undefined,
            { preferToken: 'guest' },
          ).catch(() => null);
          if (sessRes && sessRes.ok) {
            const sessData = await sessRes.json();
            if (Array.isArray(sessData)) {
              gotSuccess = true;
              merged.push(...(sessData as TableOrderRecord[]));
            }
          }
        }

        if (gotSuccess) {
          setSessionOrders(deduplicateOrders(merged));
        }
      } catch {}
    },
    [outletConfig?.tableSharingMode],
  );

  const fetchCustomerServiceCalls = useCallback(async () => {
    const guestSess = loadGuestSession();
    const custAuth = loadCustomerAuth();
    const hasGuest = Boolean(guestSess?.guestSessionToken);
    const hasCustomer = Boolean(custAuth?.accessToken);
    if (!hasGuest && !hasCustomer) {
      setServiceCalls([]);
      return;
    }

    const storeState = useOrderStore.getState();
    const effectiveSessionId = storeState.activeSessionId || guestSess?.sessionId || '';
    if (!effectiveSessionId) {
      setServiceCalls([]);
      return;
    }

    setServiceCallsLoading(true);
    try {
      const primaryPref: 'guest' | 'customer' = hasGuest ? 'guest' : 'customer';
      const qs = new URLSearchParams({ sessionId: effectiveSessionId }).toString();
      const url = `/api/v1/customer/tables/service-calls?${qs}`;

      let res = await customerApiFetch(url, undefined, { preferToken: primaryPref });
      if ((res.status === 401 || res.status === 403) && hasCustomer && primaryPref !== 'customer') {
        res = await customerApiFetch(url, undefined, { preferToken: 'customer' });
      }
      if (res.ok) {
        const raw = await res.json().catch(() => []);
        setServiceCalls(normalizeCustomerServiceCallList(raw));
      } else if (res.status === 401 || res.status === 403) {
        setServiceCalls([]);
      }
    } catch {
      // Preserve last known service calls on transient network blip
    } finally {
      setServiceCallsLoading(false);
    }
  }, []);

  const handleCreateServiceCall = useCallback(
    async (input: WaiterCallInput | string) => {
      const normalized = normalizeWaiterCallInput(input);
      const guest = loadGuestSession();
      let sessionId = useOrderStore.getState().activeSessionId || guest?.sessionId || null;
      let tableId = useOrderStore.getState().activeTableId || guest?.tableId || null;

      if (!sessionId || !guest?.guestSessionToken) {
        const resumed = await resumeCustomerSessionRemote(activeOrgId || undefined);
        if (resumed?.active && resumed.primaryTable) {
          sessionId = resumed.primaryTable.sessionId;
          tableId = resumed.primaryTable.tableId || tableId;
        }
      }

      const payload =
        isCanonicalReasonList(normalized.reasons) || Boolean(normalized.note)
          ? buildCanonicalServiceCallRequestBody({
              sessionId,
              tableId,
              reasons: normalized.reasons,
              note: normalized.note ?? normalized.message,
            })
          : buildWaiterCallRequestBody({
              sessionId,
              tableId,
              selectedReasons: normalized.reasons,
              customMessage: normalized.message ?? '',
            });

      const primaryTokenPref: 'guest' | 'customer' = loadGuestSession()?.guestSessionToken
        ? 'guest'
        : 'customer';
      const bodyStr = JSON.stringify(payload);

      let res = await customerApiFetch(
        '/api/v1/customer/session/service-call',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
        },
        { preferToken: primaryTokenPref },
      );

      if (
        (res.status === 401 || res.status === 403) &&
        loadCustomerAuth()?.accessToken &&
        primaryTokenPref !== 'customer'
      ) {
        res = await customerApiFetch(
          '/api/v1/customer/session/service-call',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bodyStr,
          },
          { preferToken: 'customer' },
        );
      }

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const msg = formatApiErrorMessage(errJson, `Unable to notify staff (HTTP ${res.status}).`);
        showToast(msg);
        throw new Error(msg);
      }

      const createdRaw = await res.json().catch(() => null);
      const createdList = normalizeCustomerServiceCallList(createdRaw ? [createdRaw] : []);
      const createdCall = createdList[0];
      if (createdCall) {
        setServiceCalls((prev) => [createdCall, ...prev.filter((c) => c.id !== createdCall.id)]);
      }
      void fetchCustomerServiceCalls();
      const tblDisplay = useOrderStore.getState().selectedTable;
      showToast(
        tblDisplay && tblDisplay !== '--'
          ? `🔔 Staff notified for Table ${tblDisplay} (${normalized.summary})`
          : `🔔 Staff notified (${normalized.summary})`,
      );
      return createdCall;
    },
    [activeOrgId, fetchCustomerServiceCalls],
  );

  const handleCancelServiceCall = useCallback(
    async (callId: string) => {
      if (!callId || cancellingCallId === callId) return;
      setCancellingCallId(callId);
      try {
        const primaryTokenPref: 'guest' | 'customer' = loadGuestSession()?.guestSessionToken
          ? 'guest'
          : 'customer';
        const url = `/api/v1/customer/tables/service-calls/${encodeURIComponent(callId)}/cancel`;

        let res = await customerApiFetch(
          url,
          { method: 'POST' },
          { preferToken: primaryTokenPref },
        );
        if (
          (res.status === 401 || res.status === 403) &&
          loadCustomerAuth()?.accessToken &&
          primaryTokenPref !== 'customer'
        ) {
          res = await customerApiFetch(
            url,
            { method: 'POST' },
            { preferToken: 'customer' },
          );
        }

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          const msg = formatApiErrorMessage(
            errJson,
            `Unable to cancel request (HTTP ${res.status}).`,
          );
          showToast(msg);
          throw new Error(msg);
        }

        const updatedRaw = await res.json().catch(() => null);
        const updated = normalizeCustomerServiceCallList(updatedRaw ? [updatedRaw] : [])[0];
        if (updated) {
          setServiceCalls((prev) => prev.map((c) => (c.id === callId ? updated : c)));
        } else {
          setServiceCalls((prev) =>
            prev.map((c) => (c.id === callId ? { ...c, status: 'CANCELLED' } : c)),
          );
        }
        void fetchCustomerServiceCalls();
        showToast('Service request cancelled.');
      } finally {
        setCancellingCallId(null);
      }
    },
    [cancellingCallId, fetchCustomerServiceCalls],
  );

  const handleRecallServiceCall = useCallback(
    async (callId: string) => {
      if (!callId || recallingCallId === callId) return;
      setRecallingCallId(callId);
      try {
        const primaryTokenPref: 'guest' | 'customer' = loadGuestSession()?.guestSessionToken
          ? 'guest'
          : 'customer';
        const url = `/api/v1/customer/tables/service-calls/${encodeURIComponent(callId)}/recall`;

        let res = await customerApiFetch(
          url,
          { method: 'POST' },
          { preferToken: primaryTokenPref },
        );
        if (
          (res.status === 401 || res.status === 403) &&
          loadCustomerAuth()?.accessToken &&
          primaryTokenPref !== 'customer'
        ) {
          res = await customerApiFetch(
            url,
            { method: 'POST' },
            { preferToken: 'customer' },
          );
        }

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          const msg = formatApiErrorMessage(
            errJson,
            `Unable to recall staff (HTTP ${res.status}).`,
          );
          showToast(msg);
          throw new Error(msg);
        }

        const updatedRaw = await res.json().catch(() => null);
        const updated = normalizeCustomerServiceCallList(updatedRaw ? [updatedRaw] : [])[0];
        if (updated) {
          setServiceCalls((prev) => prev.map((c) => (c.id === callId ? updated : c)));
        }
        void fetchCustomerServiceCalls();
        showToast('⚡ Staff re-notified!');
      } finally {
        setRecallingCallId(null);
      }
    },
    [recallingCallId, fetchCustomerServiceCalls],
  );

  // Sync table concierge service calls when active session or login state changes
  useEffect(() => {
    if (!activeSessionId) {
      setServiceCalls([]);
      setIsTableServiceOpen(false);
      return;
    }
    void fetchCustomerServiceCalls();
  }, [activeSessionId, customerToken, fetchCustomerServiceCalls]);

  // Fast live status polling while sheet is open or active requests are pending/acknowledged
  useEffect(() => {
    if (!activeSessionId || (!isTableServiceOpen && activeServiceCallCount === 0)) return;
    const fastTimer = setInterval(() => {
      void fetchCustomerServiceCalls();
    }, 4000);
    return () => clearInterval(fastTimer);
  }, [activeSessionId, activeServiceCallCount, isTableServiceOpen, fetchCustomerServiceCalls]);

  // Real-time Server-Sent Events (SSE) subscription for active orders in current session
  const activeRealtimeOrderIdsKey = useMemo(
    () =>
      currentSessionOrders
        .filter((o) => o.status !== 'BILLED' && o.status !== 'CANCELLED')
        .map((o) => o.id)
        .sort()
        .join(','),
    [currentSessionOrders],
  );

  useEffect(() => {
    if (!activeSessionId && !customerToken) return;
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void fetchSessionOrders(activeSessionId);
        void syncResumeTablesHealth();
        if (activeSessionId) {
          void fetchCustomerServiceCalls();
        }
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    // Lightweight background reconciliation heartbeat (SSE below pushes live changes immediately)
    const timer = setInterval(() => {
      void fetchSessionOrders(activeSessionId);
      void syncResumeTablesHealth();
      if (activeSessionId) {
        void fetchCustomerServiceCalls();
      }
    }, 8000);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      clearInterval(timer);
    };
  }, [activeSessionId, customerToken, fetchSessionOrders, fetchCustomerServiceCalls, syncResumeTablesHealth]);

  useEffect(() => {
    if (!activeRealtimeOrderIdsKey) return;
    const tenant = resolveTenantIds(loadGuestSession());
    const orgToSubscribe = activeOrgId || tenant.orgId;
    if (!orgToSubscribe) return;

    const orderIds = activeRealtimeOrderIdsKey.split(',').filter(Boolean).slice(0, 3);
    const controllers: AbortController[] = [];

    for (const orderId of orderIds) {
      const controller = new AbortController();
      controllers.push(controller);

      void (async () => {
        try {
          const res = await customerApiFetch(
            `/api/v1/customer/orders/${encodeURIComponent(orgToSubscribe)}/${encodeURIComponent(orderId)}/events`,
            { signal: controller.signal },
            { preferToken: loadCustomerAuth() ? 'customer' : 'guest' },
          );
          if (!res.ok || !res.body) return;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done || controller.signal.aborted) break;
            buffer += decoder.decode(value, { stream: true });
            if (buffer.includes('\n\n')) {
              const frames = buffer.split('\n\n');
              buffer = frames.pop() ?? '';
              const hasOrderEvent = frames.some((f) => f.includes('data:'));
              if (hasOrderEvent) {
                void fetchSessionOrders(activeSessionId);
                void syncResumeTablesHealth();
              }
            }
          }
        } catch {
          // Stream closed or aborted cleanly
        }
      })();
    }

    return () => {
      controllers.forEach((c) => c.abort());
    };
  }, [activeRealtimeOrderIdsKey, activeOrgId, activeSessionId, fetchSessionOrders, syncResumeTablesHealth]);

  // Real-time SSE stream for active table session service-call updates
  useEffect(() => {
    if (!activeSessionId) return;
    const tenant = resolveTenantIds(loadGuestSession());
    const orgToSubscribe = activeOrgId || tenant.orgId;
    if (!orgToSubscribe) return;
    const hasToken = Boolean(loadGuestSession()?.guestSessionToken || loadCustomerAuth()?.accessToken);
    if (!hasToken) return;

    const controller = new AbortController();
    void (async () => {
      try {
        const res = await customerApiFetch(
          `/api/v1/customer/session/${encodeURIComponent(orgToSubscribe)}/${encodeURIComponent(activeSessionId)}/events`,
          { signal: controller.signal },
          { preferToken: loadGuestSession()?.guestSessionToken ? 'guest' : 'customer' },
        );
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done || controller.signal.aborted) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.includes('\n\n')) {
            const frames = buffer.split('\n\n');
            buffer = frames.pop() ?? '';
            if (frames.some((f) => f.includes('data:'))) {
              void fetchCustomerServiceCalls();
            }
          }
        }
      } catch {
        // Stream closed or aborted cleanly
      }
    })();

    return () => {
      controller.abort();
    };
  }, [activeOrgId, activeSessionId, customerToken, fetchCustomerServiceCalls]);

  // ── 5. Fetch Diner Profiles Strictly from Real Database ─────────────────
  const fetchCustomerDinerProfiles = useCallback(async (custTargetId?: string | null, tokenOverride?: string | null) => {
    const targetId = custTargetId || customerId;
    const authToken = tokenOverride || customerToken;
    if (!targetId || !authToken || (outletConfig && !outletConfig.features.SAVED_TASTE_PROFILES)) {
      setDinerProfiles([]);
      return;
    }
    try {
      const res = await customerApiFetch(
        '/api/v1/auth/customer/diner-profiles',
        undefined,
        { preferToken: 'customer', tokenOverride: authToken, orgIdOverride: activeOrgId },
      );
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          setDinerProfiles(
            data.map((p: any) => ({
              id: p.id,
              name: p.name,
              spicePreference: p.spice_preference || p.spicePreference || 'MEDIUM',
              dietaryPreference: p.dietary_preference || p.dietaryPreference || 'ANY',
              kitchenInstructions: p.kitchen_instructions || p.kitchenInstructions || [],
              notes: p.notes || '',
              preferences: p.preferences || {},
            }))
          );
          return;
        }
      }
      setDinerProfiles([]);
    } catch {
      setDinerProfiles([]);
    }
  }, [customerId, customerToken, activeOrgId, outletConfig]);

  // Restore Customer Profile & Diner Profiles on mount (via sessionStorage OR HttpOnly refresh cookie)
  useEffect(() => {
    let active = true;
    async function restoreCustomerSession() {
      try {
        const auth = loadCustomerAuth();
        if (auth?.accessToken && auth?.customerId) {
          setCustomerToken(auth.accessToken);
          setCustomerId(auth.customerId);
          const profRes = await customerApiFetch(
            '/api/v1/auth/customer/profile',
            undefined,
            { preferToken: 'customer', tokenOverride: auth.accessToken, orgIdOverride: activeOrgId },
          ).catch(() => null);
          if (profRes && profRes.ok) {
            const prof = await profRes.json();
            if (!active) return;
            setCustomerProfile(prof);
            setEditDisplayName(prof.displayName || '');
            fetchCustomerDinerProfiles(auth.customerId, auth.accessToken);
            void fetchSessionOrders(undefined, auth.accessToken);
            return;
          }
        }

        // Silent mobile session restore using persistent HttpOnly refresh cookie (`df_cust_rt`)
        const refreshed = await refreshCustomerSessionRemote(activeOrgId || undefined);
        if (!active || !refreshed) return;
        setCustomerToken(refreshed.accessToken);
        setCustomerId(refreshed.customerId);
        const profRes = await customerApiFetch(
          '/api/v1/auth/customer/profile',
          undefined,
          { preferToken: 'customer', tokenOverride: refreshed.accessToken, orgIdOverride: activeOrgId },
        ).catch(() => null);
        if (profRes && profRes.ok) {
          const prof = await profRes.json();
          if (!active) return;
          setCustomerProfile(prof);
          setEditDisplayName(prof.displayName || '');
        } else if (active) {
          setCustomerProfile({
            phone: refreshed.phone || '',
            email: refreshed.email ?? null,
            displayName: refreshed.displayName || '',
            loyaltyPoints: refreshed.loyaltyPoints ?? 0,
            loyaltyTier: 'Silver Club',
          });
          setEditDisplayName(refreshed.displayName || '');
        }
        fetchCustomerDinerProfiles(refreshed.customerId, refreshed.accessToken);
        void fetchSessionOrders(undefined, refreshed.accessToken);
      } catch {}
    }
    void restoreCustomerSession();
    return () => {
      active = false;
    };
  }, [fetchCustomerDinerProfiles, activeOrgId]);

  // Sync Diner Profiles: Only active when customer is authenticated and feature is enabled
  useEffect(() => {
    if (!customerToken || !customerId || !isCustomerFeatureEnabled(outletConfig, 'SAVED_TASTE_PROFILES')) {
      setDinerProfiles([]);
      return;
    }
    fetchCustomerDinerProfiles(customerId);
  }, [customerToken, customerId, outletConfig, fetchCustomerDinerProfiles]);

  // ── 6. Filtered Menu Items ─────────────────────────────────────────────────
  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (filterNorthIndian) count++;
    if (filterSouthIndian) count++;
    if (filterHealthy) count++;
    if (filterAvailableOnly) count++;
    return count;
  }, [filterNorthIndian, filterSouthIndian, filterHealthy, filterAvailableOnly]);

  // ── 7. Category Navigation ────────────────────────────────────────────────
  const isManualScrollRef = useRef(false);
  const manualScrollTimerRef = useRef<NodeJS.Timeout | null>(null);

  const scrollToCategory = (cat: string) => {
    setActiveCategory(cat);
    const pillEl = document.getElementById(`pill-${cat}`);
    if (pillEl) {
      pillEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
    const el = document.getElementById(`cat-section-${cat}`);
    if (el) {
      isManualScrollRef.current = true;
      if (manualScrollTimerRef.current) clearTimeout(manualScrollTimerRef.current);
      manualScrollTimerRef.current = setTimeout(() => {
        isManualScrollRef.current = false;
      }, 700);
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  // ── 8. Home Discovery Rows Data ───────────────────────────────────────────
  // Top Sellers: sorted by orders count
  const topSellers = useMemo(() => {
    return [...menuItems].sort((a, b) => b.ordersCount - a.ordersCount).slice(0, 6);
  }, [menuItems]);

  // Recommended for you (Signed-in only): tailored items
  const recommendedItems = useMemo(() => {
    return menuItems.filter((i) => i.rating >= 4.8).slice(0, 5);
  }, [menuItems]);

  // Your Favourite Orders (Signed-in only): ordered items from past history
  const favouriteItems = useMemo(() => {
    const orderedNames = new Set(
      sessionOrders.flatMap((o) => o.items.map((it) => it.name_snapshot.toLowerCase()))
    );
    const matched = menuItems.filter((m) => orderedNames.has(m.name.toLowerCase()));
    return matched.length > 0 ? matched : [menuItems[1]!, menuItems[5]!, menuItems[8]!].filter(Boolean);
  }, [sessionOrders, menuItems]);

  // Wishlisted Items
  const wishlistedItems = useMemo(() => {
    return menuItems.filter((m) => wishlist.has(m.id));
  }, [menuItems, wishlist]);

  const toggleWishlist = (itemId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (!customerToken) {
      openBottomAuthSheet('SIGNIN');
      showToast('Please sign in to save dishes to your favorites ❤️');
      return;
    }
    useOrderStore.getState().toggleWishlist(itemId);
    setWishlist((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
        showToast('Removed from favorites');
      } else {
        next.add(itemId);
        showToast('Added to favorites ❤️');
      }
      return next;
    });
  };

  // ── 9. Cart Calculation & Operations ───────────────────────────────────────
  const cartItemCount = useMemo(() => cartLines.reduce((acc, c) => acc + c.quantity, 0), [cartLines]);

  const cartSubtotalPaise = useMemo(() => {
    return cartLines.reduce((acc, c) => {
      if (c.comboSelections && typeof c.computedTotalPricePaise === 'number') {
        return acc + c.computedTotalPricePaise;
      }
      if (c.comboSelections && typeof c.computedUnitPricePaise === 'number') {
        return acc + c.computedUnitPricePaise * c.quantity;
      }
      const modsTotal = c.selectedModifiers.reduce((mAcc, m) => mAcc + m.pricePaise, 0);
      return acc + (c.item.pricePaise + modsTotal) * c.quantity;
    }, 0);
  }, [cartLines]);

  const discountPaise = useMemo(() => {
    if (!appliedCoupon) return 0;
    const found = availableCoupons.find((c) => c.code.toUpperCase() === appliedCoupon.toUpperCase());
    if (found) {
      return computeCouponDiscountPaise(found, cartSubtotalPaise);
    }
    return 0;
  }, [appliedCoupon, availableCoupons, cartSubtotalPaise]);

  const netSubtotalPaise = Math.max(0, cartSubtotalPaise - discountPaise);
  const outletGstBreakdown = computeCustomerGstBreakdown(netSubtotalPaise, outletConfig ?? undefined);
  const gstPaise = outletGstBreakdown.taxPaise;
  const cartGrandTotalPaise = outletGstBreakdown.totalPaise;

  // ── Flatten Session Orders into Individual Plates with Customisations & Note to Kitchen ──
  // Rule: Only PAID orders are visible in this section. If an order is not paid, it remains in the cart only.
  const flattenedPlates: FlattenedPlateItem[] = useMemo(() => {
    return flattenPlates(currentSessionOrders, selectedTable, releasedHoldPlateKeys);
  }, [currentSessionOrders, selectedTable, releasedHoldPlateKeys]);

  // Keep Zustand store activeOrderCount in sync with flattened active plates
  useEffect(() => {
    useOrderStore.getState().setActiveOrderCount(flattenedPlates.length);
  }, [flattenedPlates.length]);

  // Four distinct order sections: PREPARING (Cooking), ON_HOLD (Serve Later), SERVED, CANCELLED
  const onHoldPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'ON_HOLD'),
    [flattenedPlates],
  );

  const preparingPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'PREPARING'),
    [flattenedPlates],
  );

  const servedPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'SERVED'),
    [flattenedPlates],
  );

  const cancelledPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'CANCELLED'),
    [flattenedPlates],
  );

  const togglePlateExpanded = (plateKey: string) => {
    setExpandedPlateKeys((prev) => ({
      ...prev,
      [plateKey]: !prev[plateKey],
    }));
  };

  const handleToggleExpandAllPlates = (platesToToggle: FlattenedPlateItem[]) => {
    const allExpanded = platesToToggle.length > 0 && platesToToggle.every((p) => expandedPlateKeys[p.plateKey]);
    const nextState: Record<string, boolean> = { ...expandedPlateKeys };
    platesToToggle.forEach((p) => {
      nextState[p.plateKey] = !allExpanded;
    });
    setExpandedPlateKeys(nextState);
  };

  // Fly-to-Cart Trigger
  const triggerFlyToCart = (e: React.MouseEvent, imgUrl: string) => {
    if (!cartIconRef.current) return;
    const targetRect = cartIconRef.current.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const deltaX = targetRect.left + targetRect.width / 2 - startX;
    const deltaY = targetRect.top + targetRect.height / 2 - startY;

    setFlyingGhost({
      startX,
      startY,
      targetX: deltaX,
      targetY: deltaY,
      imgUrl,
    });

    setTimeout(() => {
      setFlyingGhost(null);
      setCartPulse(true);
      setTimeout(() => setCartPulse(false), 400);
    }, 380);
  };

  // Add Item to Cart (Direct or with Customization)
  const handleQuickAdd = (item: MenuItem, e: React.MouseEvent) => {
    e.stopPropagation();
    const isComposedCombo =
      Boolean(item.isCombo) || Boolean(item.comboComponents && item.comboComponents.length > 0);
    if (isComposedCombo || (item.modifiers && item.modifiers.length > 0)) {
      handleOpenAccordion(item);
      return;
    }

    triggerFlyToCart(e, item.imageUrl);

    setCartLines((prev) => {
      const existingIdx = prev.findIndex((c) => c.item.id === item.id && !c.plateLabel && !c.notes);
      if (existingIdx >= 0) {
        const copy = [...prev];
        copy[existingIdx] = {
          ...copy[existingIdx]!,
          quantity: copy[existingIdx]!.quantity + 1,
        };
        return copy;
      }
      return [
        ...prev,
        {
          cartLineId: `${item.id}-${Date.now()}`,
          item,
          quantity: 1,
          spiceLevel: item.spiceLevel,
          selectedModifiers: [],
        },
      ];
    });
  };

  const handleQuickDecrement = (itemId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    useOrderStore.getState().quickDecrement(itemId);
  };

  // Customizer Open / Configure (handles both standalone dishes and database-composed Combos)
  const handleOpenAccordion = (item: MenuItem) => {
    setExpandedAccordionItemId(item.id);
    setActiveCustomizingItem(item);
  };

  // ── Homepage Navigation Handlers (Navigates to Menu, Scrolls to Product at Top & Opens Customizer) ──
  const navigateToMenuItem = (item: MenuItem) => {
    setSearchQuery('');
    if (dietaryFilter !== 'ALL' && item.dietaryTag !== dietaryFilter) {
      setDietaryFilter('ALL');
    }
    setCurrentView('menu');
    setActiveCategory(item.category);
    const pillEl = document.getElementById(`pill-${item.category}`);
    if (pillEl) {
      pillEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
    handleOpenAccordion(item);
    setTimeout(() => {
      const el = document.getElementById(`menu-item-${item.id}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('item-highlight-pulse');
        setTimeout(() => el.classList.remove('item-highlight-pulse'), 2500);
      } else {
        const catEl = document.getElementById(`cat-section-${item.category}`);
        if (catEl) {
          catEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    }, 120);
  };

  const navigateToCombo = (combo: ComboOffer) => {
    setSearchQuery('');
    setDietaryFilter('ALL');
    setCurrentView('menu');
    setActiveCategory('Combos');
    const pillEl = document.getElementById('pill-Combos');
    if (pillEl) {
      pillEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
    const liveComboItem = menuItems.find(
      (m) => m.id === combo.id || m.name.toLowerCase() === combo.name.toLowerCase(),
    );
    if (liveComboItem) {
      handleOpenAccordion(liveComboItem);
    }
    setTimeout(() => {
      const el = document.getElementById(`menu-item-${combo.id}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('item-highlight-pulse');
        setTimeout(() => el.classList.remove('item-highlight-pulse'), 2500);
      } else {
        const catEl = document.getElementById('cat-section-Combos');
        if (catEl) {
          catEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    }, 120);
  };

  // ── Profile Preferences Editor Handlers (Open/Edit/Create/Save/Delete) ──
  const handleStartEditProfile = (profile: DinerProfile) => {
    setEditingDinerProfile(profile);
    setIsNewDinerProfile(false);
    setEditorName(profile.name);
    const prefs: Record<string, string | string[]> = {};
    if (profile.preferences && typeof profile.preferences === 'object') {
      for (const [k, v] of Object.entries(profile.preferences)) {
        if (typeof v === 'string' && v.trim()) {
          prefs[k] = v;
        } else if (Array.isArray(v) && v.length > 0) {
          prefs[k] = v.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
        }
      }
    }
    if (!prefs[PreferenceKey.SPICE_LEVEL] && profile.spicePreference && profile.spicePreference !== 'NONE') {
      prefs[PreferenceKey.SPICE_LEVEL] = profile.spicePreference;
    }
    setEditorPreferences(prefs);
    setEditorNotes(profile.notes || '');
  };

  const handleStartCreateProfile = (initialName = '') => {
    const newTemplate: DinerProfile = {
      id: `dp-${Date.now()}`,
      name: initialName || 'New Diner',
      spicePreference: 'MEDIUM',
      kitchenInstructions: [],
      preferences: {},
    };
    setEditingDinerProfile(newTemplate);
    setIsNewDinerProfile(true);
    setEditorName(initialName);
    setEditorPreferences({});
    setEditorNotes('');
  };

  const handleSaveProfileForm = () => {
    if (!editingDinerProfile) return;
    const trimmedName = editorName.trim() || 'Diner';

    const instructions: string[] = [];
    for (const meta of PREFERENCE_TAXONOMY) {
      const val = editorPreferences[meta.key];
      if (Array.isArray(val) && val.length > 0) {
        for (const v of val) {
          const opt = meta.values.find((o) => o.value === v);
          instructions.push(opt?.label || v);
        }
      } else if (typeof val === 'string' && val) {
        const opt = meta.values.find((o) => o.value === val);
        instructions.push(opt?.label || val);
      }
    }

    const spiceVal = typeof editorPreferences[PreferenceKey.SPICE_LEVEL] === 'string'
      ? editorPreferences[PreferenceKey.SPICE_LEVEL]
      : 'MEDIUM';
    const normalizedSpice: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE' =
      spiceVal === 'MILD'
        ? 'MILD'
        : spiceVal === 'HOT' || spiceVal === 'EXTRA_HOT'
        ? 'HOT'
        : 'MEDIUM';
    const isJain = editorPreferences[PreferenceKey.NO_ONION_GARLIC] === 'YES';

    const updatedProfile: DinerProfile = {
      id: editingDinerProfile.id,
      name: trimmedName,
      spicePreference: normalizedSpice,
      dietaryPreference: isJain ? 'JAIN' : 'ANY',
      kitchenInstructions: instructions,
      notes: editorNotes.trim(),
      preferences: { ...editorPreferences },
    };

    if (!customerToken || !customerId) {
      showToast('Please sign in to save taste profiles');
      return;
    }

    // Save strictly to real PostgreSQL database (authenticated opt-in only)
    if (isNewDinerProfile) {
      customerApiFetch(
        '/api/v1/auth/customer/diner-profiles',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: trimmedName,
            relationshipTag: 'FRIEND',
            spicePreference: updatedProfile.spicePreference,
            dietaryPreference: updatedProfile.dietaryPreference,
            kitchenInstructions: updatedProfile.kitchenInstructions,
            notes: updatedProfile.notes,
            preferences: updatedProfile.preferences,
          }),
        },
        { preferToken: 'customer', tokenOverride: customerToken, orgIdOverride: activeOrgId },
      )
        .then((r) => (r.ok ? r.json() : null))
        .then((saved) => {
          if (saved) {
            const realProfile: DinerProfile = {
              id: saved.id,
              name: saved.name,
              spicePreference: saved.spice_preference || saved.spicePreference || 'MEDIUM',
              dietaryPreference: saved.dietary_preference || saved.dietaryPreference || 'ANY',
              kitchenInstructions: saved.kitchen_instructions || saved.kitchenInstructions || [],
              notes: saved.notes || '',
              preferences: saved.preferences || {},
            };
            setDinerProfiles((prev) => [...prev.filter((p) => p.id !== updatedProfile.id), realProfile]);
            void selectActiveProfile(realProfile.id, realProfile.name);
          }
        })
        .catch(() => {});
    } else {
      customerApiFetch(
        `/api/v1/auth/customer/diner-profiles/${encodeURIComponent(editingDinerProfile.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: trimmedName,
            relationshipTag: 'FRIEND',
            spicePreference: updatedProfile.spicePreference,
            dietaryPreference: updatedProfile.dietaryPreference,
            kitchenInstructions: updatedProfile.kitchenInstructions,
            notes: updatedProfile.notes,
            preferences: updatedProfile.preferences,
          }),
        },
        { preferToken: 'customer', tokenOverride: customerToken, orgIdOverride: activeOrgId },
      )
        .then((r) => (r.ok ? r.json() : null))
        .then((saved) => {
          if (saved) {
            setDinerProfiles((prev) =>
              prev.map((p) =>
                p.id === saved.id
                  ? {
                      id: saved.id,
                      name: saved.name,
                      spicePreference: saved.spice_preference || saved.spicePreference || 'MEDIUM',
                      dietaryPreference: saved.dietary_preference || saved.dietaryPreference || 'ANY',
                      kitchenInstructions: saved.kitchen_instructions || saved.kitchenInstructions || [],
                      notes: saved.notes || '',
                      preferences: saved.preferences || {},
                    }
                  : p,
              ),
            );
            if (activeProfileId === saved.id) {
              void selectActiveProfile(saved.id, saved.name);
            }
          }
        })
        .catch(() => {});
    }

    showToast(`Saved ${trimmedName}'s taste profile!`);
    setEditingDinerProfile(null);
  };

  const handleDeleteDinerProfile = (id: string) => {
    if (customerToken) {
      customerApiFetch(
        '/api/v1/auth/customer/diner-profiles/delete',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        },
        { preferToken: 'customer', tokenOverride: customerToken, orgIdOverride: activeOrgId },
      ).catch(() => {});
    }
    if (activeProfileId === id) {
      clearActiveProfile();
    }
    setDinerProfiles((prev) => prev.filter((p) => p.id !== id));
    showToast('Profile removed from database');
  };

  const handleSaveCustomPlateName = () => {
    setPlateNamingTarget(null);
  };

  // Remove Line from Cart Drawer
  const handleRemoveCartLine = (cartLineId: string) => {
    setCartLines((prev) => prev.filter((c) => c.cartLineId !== cartLineId));
  };

  const copyTextSafely = useCallback((text: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      void navigator.clipboard.writeText(text).catch(() => {});
    } catch {
      // Clipboard API may be unavailable or denied in headless/restricted browsers
    }
  }, []);

  // Apply Coupon (database-validated with customer auth requirement)
  const handleApplyCoupon = async (code: string, overrideToken?: string, overrideCustomerId?: string) => {
    const trimmed = (code || '').trim().toUpperCase();
    if (!trimmed) {
      setCouponError('Please enter a coupon code.');
      return;
    }
    const tenant = resolveTenantIds(loadGuestSession());
    const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
    const targetOutlet = activeOutletId || tenant.outletId || (isDev ? DEFAULT_DEV_OUTLET_ID : '');
    const targetOrg = activeOrgId || tenant.orgId || (isDev ? DEFAULT_DEV_ORG_ID : '');

    const token = overrideToken || customerToken || loadCustomerAuth()?.accessToken;
    const cid = overrideCustomerId || customerId || loadCustomerAuth()?.customerId;

    // Requirement 2: Must be authenticated to apply coupons (avoid unauthenticated 401 calls)
    if (!token) {
      useOrderStore.getState().setPendingCouponCode(trimmed);
      useOrderStore.getState().setIsAuthModalOpen(true);
      setCouponError(`Log in or sign up to apply coupon ${trimmed}`);
      showToast(`Copied ${trimmed}! Sign in or sign up to apply it at checkout.`);
      return;
    }

    try {
      const res = await fetch('/api/v1/customer/coupons/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(targetOrg ? { 'x-org-id': targetOrg } : {}),
        },
        body: JSON.stringify({
          code: trimmed,
          subtotalPaise: cartSubtotalPaise,
          outletId: targetOutlet,
          customerId: cid,
        }),
      });

      if (res.status === 401) {
        useOrderStore.getState().setPendingCouponCode(trimmed);
        useOrderStore.getState().setIsAuthModalOpen(true);
        setCouponError(`Please log in or sign up to apply coupon ${trimmed}`);
        showToast('Please log in or sign up to apply coupons');
        return;
      }

      const data = await res.json();
      if (!res.ok || !data.valid) {
        setCouponError(data.reason || data.detail || `Coupon code "${trimmed}" is not valid.`);
        setAppliedCoupon(null);
        useOrderStore.getState().setAppliedCouponDiscountPaise(null);
        return;
      }

      setCouponError(null);
      setAppliedCoupon(trimmed);
      setCouponInput(trimmed);
      useOrderStore.getState().setAppliedCouponDiscountPaise(data.discountPaise);
      showToast(`Coupon ${trimmed} applied! Saved ₹${Math.round(data.discountPaise / 100)} 🎉`);
    } catch (err: any) {
      setCouponError(err?.message || `Failed to apply coupon ${trimmed}`);
    }
  };

  // ── 10. Real Order Placement with Cook Notes & Modifiers ────────────────────
  // PAYMENT FLOW CONFIGURATION:
  // If true, PhonePe / Razorpay payment is compulsory before placing order.
  // Currently set to false temporarily for direct kitchen dine-in testing.
  // Full payment logic (PhonePe UPI QR, Simulator, Webhooks) is preserved below.
  const REQUIRE_UPFRONT_PAYMENT = false;

  const handleAssignCartLineTable = (cartLineId: string, targetTable: OutletTableInfo) => {
    setCartLines((prev) => {
      const next: CartLineItem[] = [];
      for (const line of prev) {
        if (line.cartLineId !== cartLineId) {
          next.push(line);
          continue;
        }
        if (line.quantity > 1) {
          // Split 1 plate onto the newly chosen table while keeping remaining plates on current table
          next.push({ ...line, quantity: line.quantity - 1 });
          next.push({
            ...line,
            cartLineId: `${line.cartLineId}-tbl-${Date.now()}`,
            plateLabel: line.plateLabel ? `${line.plateLabel} (Split)` : `Table ${targetTable.table_number} Plate`,
            quantity: 1,
            targetTableId: targetTable.id,
            targetTableNumber: targetTable.table_number,
          });
        } else {
          next.push({
            ...line,
            targetTableId: targetTable.id,
            targetTableNumber: targetTable.table_number,
          });
        }
      }
      return next;
    });
    setCartPlateEditingId(null);
    setCartPlateDigits('');
    showToast(`Assigned plate to Table ${targetTable.table_number} ✓`);
  };

  const handleMoveOrderPlateTable = async (plate: FlattenedPlateItem, targetTable: OutletTableInfo) => {
    if (editingOrderPlateLoading) return;
    setEditingOrderPlateLoading(true);
    try {
      const url = `/api/v1/customer/orders/${encodeURIComponent(plate.orderId)}/items/${encodeURIComponent(plate.itemId)}/table`;
      const init: RequestInit = {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_table_id: targetTable.id,
          plate_index: plate.plateIndex,
        }),
      };
      const primaryPref: 'customer' | 'guest' = loadCustomerAuth()?.accessToken ? 'customer' : 'guest';
      const fallbackPref: 'customer' | 'guest' = primaryPref === 'customer' ? 'guest' : 'customer';
      const hasGuestToken = Boolean(loadGuestSession()?.guestSessionToken);
      const hasCustomerToken = Boolean(loadCustomerAuth()?.accessToken);
      let res = await customerApiFetch(url, init, { preferToken: primaryPref });
      if (
        (res.status === 401 || res.status === 403) &&
        ((fallbackPref === 'guest' && hasGuestToken) || (fallbackPref === 'customer' && hasCustomerToken))
      ) {
        res = await customerApiFetch(url, init, { preferToken: fallbackPref });
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || err.message || 'Unable to change plate table right now.');
        return;
      }
      setEditingOrderPlateKey(null);
      setEditingOrderPlateDigits('');
      if (activeSessionId) {
        await fetchSessionOrders(activeSessionId);
      }
      showToast(`Moved ${plate.itemName} (${plate.plateName}) to Table ${targetTable.table_number} ✓`);
    } catch {
      showToast('Network error updating plate table.');
    } finally {
      setEditingOrderPlateLoading(false);
    }
  };

  const refreshLiveCheckoutQuote = useCallback(
    async (
      targetSessionId: string,
      opts?: { fromSubmit?: boolean; forceQuiet?: boolean },
    ): Promise<{
      drifted: boolean;
      priceFingerprint: string | null;
      totalPaise: number | null;
    }> => {
      const store = useOrderStore.getState();
      if (!targetSessionId || store.cartLines.length === 0) {
        return { drifted: false, priceFingerprint: null, totalPaise: null };
      }

      const bodyPreview = buildPlaceOrderRequestBody({
        sessionId: targetSessionId,
        idempotencyKey: '00000000-0000-4000-8000-000000000000',
        cartLines: store.cartLines,
        menuItems,
        isCustomerAuthenticated: Boolean(loadCustomerAuth()?.accessToken),
        orderType: store.orderType || 'DINE_IN',
      });
      if (bodyPreview.items.length === 0) {
        return { drifted: false, priceFingerprint: null, totalPaise: null };
      }

      try {
        const primaryPref: 'customer' | 'guest' = loadCustomerAuth()?.accessToken
          ? 'customer'
          : 'guest';
        const quotePayload = JSON.stringify({
          session_id: targetSessionId,
          items: bodyPreview.items,
          tip_paise: 0,
        });
        let qRes = await customerApiFetch(
          '/api/v1/customer/orders/quote',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: quotePayload,
          },
          { preferToken: primaryPref },
        );
        if (
          (qRes.status === 401 || qRes.status === 403) &&
          primaryPref === 'customer' &&
          loadGuestSession()?.guestSessionToken
        ) {
          qRes = await customerApiFetch(
            '/api/v1/customer/orders/quote',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: quotePayload,
            },
            { preferToken: 'guest' },
          );
        }

        if (!qRes.ok) {
          return { drifted: false, priceFingerprint: null, totalPaise: null };
        }

        const qData = (await qRes.json()) as {
          subtotal_paise?: number;
          tax_paise?: number;
          total_paise?: number;
          price_fingerprint?: string;
        };
        if (typeof qData.total_paise !== 'number' || !qData.price_fingerprint) {
          return { drifted: false, priceFingerprint: null, totalPaise: null };
        }

        const prevSnapshot = useOrderStore.getState().liveServerQuote;
        const discountPaise = useOrderStore.getState().getDiscountPaise();
        const clientSubtotal = useOrderStore.getState().getCartSubtotalPaise();
        const clientGrandTotal = useOrderStore.getState().getCartGrandTotalPaise();

        const serverSubtotal = qData.subtotal_paise ?? clientSubtotal;
        const serverTax = qData.tax_paise ?? 0;
        const serverTotal = qData.total_paise;

        const hasBaselineSnapshot = Boolean(
          prevSnapshot && prevSnapshot.sessionId === targetSessionId,
        );
        const driftedAgainstDisplay = hasBaselineSnapshot
          ? serverTotal !== prevSnapshot!.totalPaise || serverSubtotal !== prevSnapshot!.subtotalPaise
          : discountPaise === 0
            ? serverTotal !== clientGrandTotal
            : serverSubtotal !== clientSubtotal;

        const refreshedMessage = `Menu prices were updated — total refreshed to ₹${(serverTotal / 100).toFixed(2)}`;
        const isDriftActive =
          driftedAgainstDisplay || Boolean(prevSnapshot?.priceDriftDetected && !opts?.fromSubmit);

        useOrderStore.getState().setLiveServerQuote({
          sessionId: targetSessionId,
          subtotalPaise: serverSubtotal,
          taxPaise: serverTax,
          totalPaise: serverTotal,
          priceFingerprint: qData.price_fingerprint,
          priceDriftDetected: isDriftActive,
          refreshedMessage: isDriftActive ? refreshedMessage : null,
        });

        if (driftedAgainstDisplay && !opts?.forceQuiet) {
          showToast(refreshedMessage);
        }

        return {
          drifted: driftedAgainstDisplay,
          priceFingerprint: qData.price_fingerprint,
          totalPaise: serverTotal,
        };
      } catch {
        return { drifted: false, priceFingerprint: null, totalPaise: null };
      }
    },
    [menuItems],
  );

  useEffect(() => {
    const sid = activeSessionId || loadGuestSession()?.sessionId || '';
    if ((!isCartOpen && (!isPaymentModalOpen || paymentQrData)) || cartLines.length === 0 || !sid) {
      return;
    }
    void refreshLiveCheckoutQuote(sid);
  }, [isCartOpen, isPaymentModalOpen, paymentQrData, activeSessionId, cartLines, refreshLiveCheckoutQuote]);

  const handlePlaceOrder = async (checkoutTableOverride?: string) => {
    if (cartLines.length === 0 || isPlacingOrder) return;
    let guestSession = loadGuestSession();
    let currentSessionId = activeSessionId || guestSession?.sessionId || '';

    // If user closed the top table prompt earlier without choosing a table, require & save at checkout.
    if (!currentSessionId || !guestSession?.guestSessionToken) {
      const currentOrderType = useOrderStore.getState().orderType;
      const isTakeaway = currentOrderType === 'TAKEAWAY';
      const isPreBook = currentOrderType === 'PRE_BOOK_DINE_IN';
      const allocatedTables = useOrderStore.getState().allocatedTableNumbers;
      const storeSelectedTable = useOrderStore.getState().selectedTable;

      const tenant = resolveTenantIds(guestSession);
      const targetOutlet = activeOutletId || tenant.outletId || undefined;

      if (isTakeaway || (isPreBook && allocatedTables.length > 0)) {
        const tableNum = (isPreBook && allocatedTables[0]) ? allocatedTables[0] : (outletTables[0]?.table_number || 'T01');
        const created = await establishManualTableSession(
          targetOutlet,
          tableNum,
          useOrderStore.getState().guestCount || tablePax,
        );
        if (!created) return;
        guestSession = created;
        currentSessionId = created.sessionId;
      } else {
        const matchedTableNum =
          checkoutTableOverride ||
          cartCheckoutTableValidation.matched?.table_number ||
          (storeSelectedTable && storeSelectedTable !== '--' ? storeSelectedTable : '');
        if (!matchedTableNum) {
          showToast('Please enter a valid hotel table number in the checkout box below before paying.');
          return;
        }
        const created = await establishManualTableSession(
          targetOutlet,
          matchedTableNum,
          tablePax,
        );
        if (!created) return;
        guestSession = created;
        currentSessionId = created.sessionId;
        setCartCheckoutTableDigits('');
      }
    }

    setIsPlacingOrder(true);
    useOrderStore.getState().resetCheckoutState();

    try {
      const storeOrderType = useOrderStore.getState().orderType;
      const storeScheduledFor = useOrderStore.getState().scheduledFor;
      const storeGuestCount = useOrderStore.getState().guestCount;
      const storeReservationId = useOrderStore.getState().reservationId;
      const isCustomerAuthenticated = Boolean(loadCustomerAuth()?.accessToken);
      const guestNameForOrder =
        !isCustomerAuthenticated && (storeOrderType || 'DINE_IN') !== 'TAKEAWAY'
          ? loadGuestDisplayName(currentSessionId)
          : '';
      const cartKey = JSON.stringify({
        lines: cartLines.map((l) => ({
          id: l.item.id,
          q: l.quantity,
          p: l.portion,
          n: l.notes,
          m: l.selectedModifiers.map((mod) => mod.id),
          c: l.comboSelections,
        })),
        orderType: storeOrderType || 'DINE_IN',
        coupon: appliedCoupon || '',
        table: selectedTable,
        guestName: guestNameForOrder,
      });

      const liveQuoteCheck = await refreshLiveCheckoutQuote(currentSessionId, { fromSubmit: true });
      if (liveQuoteCheck.drifted) {
        pendingCheckoutOrderRef.current = null;
        return;
      }

      let orderData: any = null;
      if (
        pendingCheckoutOrderRef.current &&
        pendingCheckoutOrderRef.current.sessionId === currentSessionId &&
        pendingCheckoutOrderRef.current.cartKey === cartKey &&
        pendingCheckoutOrderRef.current.order?.id
      ) {
        orderData = pendingCheckoutOrderRef.current.order;
      } else {
        const orderBody = buildPlaceOrderRequestBody({
          sessionId: currentSessionId,
          idempotencyKey: crypto.randomUUID(),
          cartLines,
          menuItems,
          isCustomerAuthenticated,
          guestName: guestNameForOrder || null,
          orderType: storeOrderType || 'DINE_IN',
          scheduledFor: storeScheduledFor || null,
          guestCount: storeGuestCount || tablePax || null,
          reservationId: storeReservationId || null,
          priceFingerprint: liveQuoteCheck.priceFingerprint,
        });

        if (orderBody.items.length === 0) {
          showToast('Menu items are still syncing from restaurant catalog. Please try again.');
          setIsPlacingOrder(false);
          return;
        }

        const primaryOrderTokenPref: 'customer' | 'guest' = loadCustomerAuth()?.accessToken
          ? 'customer'
          : 'guest';
        let res = await customerApiFetch(
          '/api/v1/customer/orders',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(orderBody),
          },
          { preferToken: primaryOrderTokenPref },
        );
        if (
          (res.status === 401 || res.status === 403) &&
          primaryOrderTokenPref === 'customer' &&
          loadGuestSession()?.guestSessionToken
        ) {
          res = await customerApiFetch(
            '/api/v1/customer/orders',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(orderBody),
            },
            { preferToken: 'guest' },
          );
        }

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          const freshQuote = errJson?.details?.quote || errJson?.quote;
          if (res.status === 409 && freshQuote && typeof freshQuote.total_paise === 'number') {
            const refreshedMsg = `Menu prices were updated — total refreshed to ₹${(freshQuote.total_paise / 100).toFixed(2)}`;
            useOrderStore.getState().setLiveServerQuote({
              sessionId: currentSessionId,
              subtotalPaise: freshQuote.subtotal_paise ?? freshQuote.total_paise,
              taxPaise: freshQuote.tax_paise ?? 0,
              totalPaise: freshQuote.total_paise,
              priceFingerprint: freshQuote.price_fingerprint || '',
              priceDriftDetected: true,
              refreshedMessage: refreshedMsg,
            });
            pendingCheckoutOrderRef.current = null;
            showToast(refreshedMsg);
            return;
          }
          const friendlyError = formatApiErrorMessage(errJson, 'Unable to place order. Please review your cart.');
          console.warn('Order placement rejected:', res.status, friendlyError);
          showToast(friendlyError);
          return;
        }

        orderData = await res.json();
        if (orderData && orderData.id) {
          pendingCheckoutOrderRef.current = { sessionId: currentSessionId, cartKey, order: orderData };
          setSessionOrders((prev) => deduplicateOrders([orderData, ...prev]));
        }
      }

      if (orderData?.id && orderData?.payment_status === 'POSTPAID_OPEN') {
        pendingCheckoutOrderRef.current = null;
        try {
          localStorage.removeItem('dineflow_customer_cart_v2');
        } catch {}
        setCartLines([]);
        setIsCartOpen(false);
        setIsBookingModalOpen(false);
        await fetchSessionOrders(currentSessionId);
        setOrdersViewMode('CURRENT');
        setIsOrdersHistoryOpen(true);
        showToast('🔥 Order sent directly to kitchen! Pay your open table bill anytime.');
        return;
      }

      if (orderData?.id) {
        try {
          const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
            ? 'guest'
            : 'customer';
          const returnUrl =
            typeof window !== 'undefined'
              ? `${window.location.origin}/payment/phonepe/return`
              : undefined;
          const payPayload = JSON.stringify({
            order_id: orderData.id,
            idempotency_key: crypto.randomUUID(),
            method: 'UPI',
            ...(returnUrl ? { return_url: returnUrl } : {}),
          });
          let payRes = await customerApiFetch(
            '/api/v1/customer/payments',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: payPayload,
            },
            { preferToken: primaryTokenPref },
          );

          if ((payRes.status === 401 || payRes.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
            payRes = await customerApiFetch(
              '/api/v1/customer/payments',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payPayload,
              },
              { preferToken: 'customer' },
            );
          }

          if (payRes.ok) {
            pendingCheckoutOrderRef.current = null;
            const payData = await payRes.json();
            const checkout = payData.checkoutPayload || {};
            if (!checkout.redirectUrl && !checkout.qrCodeUrl && !checkout.upiString) {
              showToast('Payment gateway session created, awaiting checkout details.');
            }
            setPaymentQrData({
              paymentId: payData.id,
              orderId: orderData.id,
              sessionId: currentSessionId,
              redirectUrl: checkout.redirectUrl,
              qrCodeUrl: checkout.qrCodeUrl || '',
              upiString: checkout.upiString || '',
              merchantOrderId: checkout.merchantOrderId,
              amountPaise: typeof checkout.amountPaise === 'number' ? checkout.amountPaise : undefined,
              expiresAt: checkout.expiresAt,
              sandboxMode: Boolean(checkout.sandboxMode),
            });
            setIsPaymentModalOpen(true);
          } else {
            const payErr = await payRes.json().catch(() => ({}));
            showToast(payErr.detail || payErr.message || 'Unable to initialize payment. Please retry UPI payment.');
            setPaymentQrData(null);
            setIsPaymentModalOpen(true);
          }
        } catch {
          showToast('Unable to initialize payment gateway. Please retry UPI payment below.');
          setPaymentQrData(null);
          setIsPaymentModalOpen(true);
        }
      }
    } catch (e) {
      console.warn('Order error:', e);
      showToast('Network error while placing order.');
    } finally {
      setIsPlacingOrder(false);
    }
  };

  const handlePayOpenTableBill = async () => {
    const sid = useOrderStore.getState().activeSessionId || loadGuestSession()?.sessionId || '';
    if (!sid || isPayingOpenBill) return;
    setIsPayingOpenBill(true);
    useOrderStore.getState().resetCheckoutState();
    try {
      const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
        ? 'guest'
        : 'customer';
      const returnUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}/payment/phonepe/return`
          : undefined;
      const body = JSON.stringify({
        session_id: sid,
        idempotency_key: crypto.randomUUID(),
        method: 'UPI',
        ...(returnUrl ? { return_url: returnUrl } : {}),
      });
      let payRes = await customerApiFetch(
        '/api/v1/customer/payments',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
        { preferToken: primaryTokenPref },
      );
      if ((payRes.status === 401 || payRes.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
        payRes = await customerApiFetch(
          '/api/v1/customer/payments',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
          { preferToken: 'customer' },
        );
      }
      if (!payRes.ok) {
        const err = await payRes.json().catch(() => ({}));
        showToast(err.detail || err.message || 'Unable to start consolidated bill payment.');
        return;
      }
      const payData = await payRes.json();
      const checkout = payData.checkoutPayload || {};
      const leadOrderId = Array.isArray(payData.orderIds) && payData.orderIds[0] ? payData.orderIds[0] : '';
      setPaymentQrData({
        paymentId: payData.id,
        orderId: leadOrderId,
        sessionId: sid,
        redirectUrl: checkout.redirectUrl,
        qrCodeUrl: checkout.qrCodeUrl || '',
        upiString: checkout.upiString || '',
        merchantOrderId: checkout.merchantOrderId,
        amountPaise: typeof checkout.amountPaise === 'number' ? checkout.amountPaise : undefined,
        expiresAt: checkout.expiresAt,
        sandboxMode: Boolean(checkout.sandboxMode),
      });
      setIsPaymentModalOpen(true);
    } catch {
      showToast('Network error starting open table bill settlement.');
    } finally {
      setIsPayingOpenBill(false);
    }
  };

  const handleRequestTableBill = async () => {
    const sid = useOrderStore.getState().activeSessionId || loadGuestSession()?.sessionId || '';
    if (!sid || isRequestingBill) return;
    setIsRequestingBill(true);
    try {
      const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
        ? 'guest'
        : 'customer';
      let res = await customerApiFetch(
        `/api/v1/customer/sessions/${encodeURIComponent(sid)}/request-bill`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        { preferToken: primaryTokenPref },
      );
      if ((res.status === 401 || res.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
        res = await customerApiFetch(
          `/api/v1/customer/sessions/${encodeURIComponent(sid)}/request-bill`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          },
          { preferToken: 'customer' },
        );
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || err.message || 'Could not send bill request.');
        return;
      }
      showToast('🧾 Bill requested! Your Captain / Cashier has been notified.');
    } catch {
      showToast('Network error sending bill request.');
    } finally {
      setIsRequestingBill(false);
    }
  };

  // ── 11. Customer Authentication (WhatsApp OTP + Google + Persistent Session) ─
  const applyAuthenticatedCustomer = async (
    data: {
      accessToken: string;
      customerId: string;
      phone?: string;
      email?: string | null;
      displayName?: string | null;
      loyaltyPoints?: number;
    },
    fallbackPhone: string,
    targetOrgId?: string,
  ) => {
    const effectiveOrgId = targetOrgId || activeOrgId || resolveTenantIds(loadGuestSession()).orgId;
    saveCustomerAuth({ accessToken: data.accessToken, customerId: data.customerId });
    setCustomerToken(data.accessToken);
    setCustomerId(data.customerId);

    const profRes = await customerApiFetch(
      '/api/v1/auth/customer/profile',
      undefined,
      { preferToken: 'customer', tokenOverride: data.accessToken, orgIdOverride: effectiveOrgId },
    ).catch(() => null);

    if (profRes && profRes.ok) {
      const prof = await profRes.json();
      setCustomerProfile(prof);
      setEditDisplayName(prof.displayName || '');
    } else {
      setCustomerProfile({
        phone: data.phone || fallbackPhone,
        email: data.email ?? null,
        displayName: data.displayName || '',
        loyaltyPoints: data.loyaltyPoints ?? 0,
        loyaltyTier: 'Silver Club',
      });
      setEditDisplayName(data.displayName || '');
    }

    await fetchCustomerDinerProfiles(data.customerId, data.accessToken);
    void fetchSessionOrders(undefined, data.accessToken);
    setIsAuthModalOpen(false);

    // Auto-apply pending coupon upon successful login/signup
    const pendingCode = useOrderStore.getState().pendingCouponCode;
    if (pendingCode) {
      useOrderStore.getState().setPendingCouponCode(null);
      void handleApplyCoupon(pendingCode, data.accessToken, data.customerId);
    }

    showToast(
      data.displayName
        ? `Signed in as ${data.displayName}!`
        : 'Signed in successfully! Your mobile session is saved.'
    );
  };

  // Profile Name Update in Database
  const handleUpdateProfileName = async () => {
    if (!customerToken || !editDisplayName.trim()) return;
    try {
      const res = await customerApiFetch(
        '/api/v1/auth/customer/profile',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ displayName: editDisplayName.trim() }),
        },
        { preferToken: 'customer', tokenOverride: customerToken, orgIdOverride: activeOrgId },
      );
      if (res.ok) {
        const updated = await res.json();
        setCustomerProfile(updated);
        showToast(`Saved name "${updated.displayName}" in database! ✓`);
      }
    } catch {}
  };

  // ── 12. Payment Settlement Flow ───────────────────────────────────────────
  const handleInitiatePayment = async () => {
    useOrderStore.getState().resetCheckoutState();
    if (cartLines.length > 0) {
      await handlePlaceOrder();
      return;
    }
    const targetOrder = sessionOrders.find((o) => o.status !== 'CANCELLED' && o.status !== 'BILLED') || sessionOrders[0];
    if (!targetOrder) {
      showToast('No active unpaid order found for this table.');
      return;
    }

    setPaymentLoading(true);
    try {
      const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
        ? 'guest'
        : 'customer';
      const returnUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}/payment/phonepe/return`
          : undefined;
      const payBody = JSON.stringify({
        order_id: targetOrder.id,
        idempotency_key: crypto.randomUUID(),
        method: 'UPI',
        ...(returnUrl ? { return_url: returnUrl } : {}),
      });
      let res = await customerApiFetch(
        '/api/v1/customer/payments',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payBody,
        },
        { preferToken: primaryTokenPref },
      );
      if ((res.status === 401 || res.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
        res = await customerApiFetch(
          '/api/v1/customer/payments',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payBody,
          },
          { preferToken: 'customer' },
        );
      }

      if (res.ok) {
        const payData = await res.json();
        const checkout = payData.checkoutPayload || {};
        setPaymentQrData({
          paymentId: payData.id,
          orderId: targetOrder.id,
          sessionId: activeSessionId,
          redirectUrl: checkout.redirectUrl,
          qrCodeUrl: checkout.qrCodeUrl || '',
          upiString: checkout.upiString || '',
          merchantOrderId: checkout.merchantOrderId,
          amountPaise: typeof checkout.amountPaise === 'number' ? checkout.amountPaise : undefined,
          expiresAt: checkout.expiresAt,
          sandboxMode: Boolean(checkout.sandboxMode),
        });
        setIsPaymentModalOpen(true);
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || err.message || 'Unable to start payment.');
      }
    } catch (err) {
      console.warn('Payment initiation error:', err);
      showToast('Payment initiation failed.');
    } finally {
      setPaymentLoading(false);
    }
  };

  const handleConfirmUpiPayment = async () => {
    if (!paymentQrData) return;
    setPaymentLoading(true);
    try {
      const targetOrderId = paymentQrData.orderId;
      const targetOrder = sessionOrders.find((o) => (targetOrderId ? o.id === targetOrderId : o.status !== 'CANCELLED')) || sessionOrders[0];

      setPaymentSuccessData({
        paymentId: paymentQrData.paymentId,
        totalPaise: targetOrder ? targetOrder.total_paise : cartGrandTotalPaise,
      });
      setCartLines([]);
      try {
        localStorage.removeItem('dineflow_customer_cart_v2');
      } catch {}
      setIsCartOpen(false);
      setPaymentQrData(null);
      setIsPaymentModalOpen(false);
      const targetSessionId = paymentQrData.sessionId || activeSessionId;
      if (targetSessionId) {
        await fetchSessionOrders(targetSessionId);
      }
      setOrdersViewMode('CURRENT');
      setIsOrdersHistoryOpen(true);
      showToast('Payment confirmed! Kitchen is preparing your dishes 🍳');
    } catch (err) {
      console.warn('Payment confirmation error:', err);
    } finally {
      setPaymentLoading(false);
    }
  };

  // ── 13. Chef AI Send ──────────────────────────────────────────────────────
  const handleSendAiMessage = async (customPrompt?: string) => {
    const promptToSend = customPrompt || aiInput;
    if (!promptToSend.trim() || aiLoading) return;

    let guestSession = loadGuestSession();
    const customerAuth = loadCustomerAuth();
    if (!guestSession?.guestSessionToken && !customerAuth?.accessToken) {
      const resumed = await resumeCustomerSessionRemote(activeOrgId || undefined);
      if (resumed?.active) {
        guestSession = loadGuestSession();
      }
    }

    const tenant = resolveTenantIds(guestSession);
    const targetOrgId = activeOrgId || tenant.orgId;
    const targetOutletId = activeOutletId || tenant.outletId;
    const hasAuthToken = Boolean(guestSession?.guestSessionToken || customerAuth?.accessToken);

    if (!hasAuthToken || !targetOrgId || !targetOutletId) {
      showToast('Select your table or sign in to chat with Chef AI.');
      return;
    }

    const userMsg = promptToSend.trim();
    setAiMessages((prev) => [...prev, { role: 'user', text: userMsg }]);
    if (!customPrompt) setAiInput('');
    setAiLoading(true);

    try {
      const wishlistNames = Array.from(wishlist)
        .map((id) => menuItems.find((m) => m.id === id)?.name)
        .filter(Boolean) as string[];

      const sendRequest = async (sessionIdToUse: string | null) => {
        const payload = buildChefAiChatPayload({
          outletId: targetOutletId,
          tableSessionId: activeSessionId || guestSession?.sessionId || null,
          sessionId: sessionIdToUse,
          message: userMsg,
          wishlistDishNames: wishlistNames,
        });
        const preferToken: 'guest' | 'customer' = guestSession?.guestSessionToken
          ? 'guest'
          : 'customer';
        const bodyStr = JSON.stringify(payload);
        let res = await customerApiFetch(
          '/api/v1/public/ai/chat',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bodyStr,
          },
          { preferToken },
        );
        if ((res.status === 401 || res.status === 403) && customerAuth?.accessToken && preferToken !== 'customer') {
          res = await customerApiFetch(
            '/api/v1/public/ai/chat',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: bodyStr,
            },
            { preferToken: 'customer' },
          );
        }
        return res;
      };

      let res = await sendRequest(aiSessionId);
      if (res.status === 404 && aiSessionId) {
        setAiSessionId(null);
        res = await sendRequest(null);
      }

      if (res.ok) {
        const data = await res.json();
        if (data.sessionId) {
          setAiSessionId(data.sessionId);
        }
        const replyText =
          data.answer ||
          data.reply ||
          data.message ||
          'How can I help you explore our menu today?';
        const proposedServiceCall = normalizeProposedServiceCall(data.proposedServiceCall);
        setAiMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: replyText,
            proposedCartItems: Array.isArray(data.proposedCartItems) && data.proposedCartItems.length > 0
              ? data.proposedCartItems
              : undefined,
            ...(proposedServiceCall
              ? {
                  proposedServiceCall,
                  serviceCallState: 'IDLE' as const,
                  editedServiceNote: proposedServiceCall.note ?? '',
                }
              : {}),
          },
        ]);
      } else {
        const errBody = (await res.json().catch(() => null)) as { detail?: string; message?: string } | null;
        setAiMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text:
              errBody?.detail ||
              errBody?.message ||
              'Chef AI had trouble reaching the kitchen assistant right now. Please try again in a moment.',
          },
        ]);
      }
    } catch {
      setAiMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: 'Network error while reaching Chef AI. Please try sending your question again.',
        },
      ]);
    } finally {
      setAiLoading(false);
    }
  };

  const handleConfirmAiServiceCall = async (
    msgIndex: number,
    proposal: ProposedServiceCall,
    editedNote?: string,
  ) => {
    setAiMessages((prev) =>
      prev.map((m, idx) => (idx === msgIndex ? { ...m, serviceCallState: 'SENDING' } : m)),
    );
    try {
      const req = mapProposedServiceCallToRequest(proposal, editedNote);
      const created = await handleCreateServiceCall(req);
      setAiMessages((prev) =>
        prev.map((m, idx) =>
          idx === msgIndex
            ? {
                ...m,
                serviceCallState: 'SENT',
                ...(created?.id ? { sentCallId: created.id } : {}),
              }
            : m,
        ),
      );
    } catch {
      setAiMessages((prev) =>
        prev.map((m, idx) => (idx === msgIndex ? { ...m, serviceCallState: 'IDLE' } : m)),
      );
    }
  };

  const handleAddProposedItemToCart = (proposed: {
    itemId: string;
    name: string;
    quantity: number;
    pricePaise: number;
    notes?: string;
  }) => {
    const matched = menuItems.find(
      (m) => m.id === proposed.itemId || m.name.toLowerCase() === proposed.name.toLowerCase(),
    );
    if (matched) {
      setCartLines((prev) => {
        const existingIdx = prev.findIndex(
          (c) => c.item.id === matched.id && !c.plateLabel && c.notes === (proposed.notes || undefined),
        );
        if (existingIdx >= 0) {
          const copy = [...prev];
          copy[existingIdx] = {
            ...copy[existingIdx]!,
            quantity: copy[existingIdx]!.quantity + (proposed.quantity || 1),
          };
          return copy;
        }
        return [
          ...prev,
          {
            cartLineId: `${matched.id}-${Date.now()}`,
            item: matched,
            quantity: proposed.quantity || 1,
            spiceLevel: matched.spiceLevel,
            notes: proposed.notes || undefined,
            selectedModifiers: [],
          },
        ];
      });
      showToast(`Added ${matched.name}${proposed.notes ? ` (${proposed.notes})` : ''} to cart! 🛒`);
    } else {
      showToast(`Dish "${proposed.name}" added to order!`);
    }
  };

  const openReviewModal = (order: TableOrderRecord) => {
    // Collect ONLY the items from this order that have been served!
    const servedPlateItemIds = new Set(
      servedPlates.filter((p) => p.orderId === order.id).map((p) => p.itemId),
    );
    const servedItems = order.items.filter((item, idx) => {
      const key = (item as any).menu_item_id || (item as any).itemId || `item-${idx}`;
      return (
        order.status === 'SERVED' ||
        order.status === 'BILLED' ||
        item.status === 'SERVED' ||
        item.status === 'BILLED' ||
        servedPlateItemIds.has(item.id) ||
        servedPlateItemIds.has(key)
      );
    });

    if (servedItems.length === 0) {
      showToast('Dishes are still cooking in the kitchen! Rating unlocks once served to your table 🍽️');
      return;
    }

    const initialDishRatings: Record<string, { rating: number; review: string }> = {};
    servedItems.forEach((item, idx) => {
      const key = (item as any).menu_item_id || (item as any).itemId || `item-${idx}`;
      initialDishRatings[key] = { rating: 0, review: '' };
    });
    setDishRatings(initialDishRatings);
    setOverallOrderRating(0);
    setOverallOrderComment('');
    setSelectedReviewTags([]);
    setReviewingOrder({
      ...order,
      items: servedItems,
    });
  };

  const handleSubmitDishReviews = async () => {
    if (!reviewingOrder) return;
    const hasAnyDishRating = Object.values(dishRatings).some((r) => r.rating > 0);
    if (overallOrderRating === 0 && !hasAnyDishRating) {
      showToast('Please tap a star rating before submitting ⭐');
      return;
    }
    setSubmittingReview(true);
    try {
      const reviews = reviewingOrder.items
        .map((item, idx) => {
          const menuItemId = (item as any).menu_item_id || (item as any).itemId || `item-${idx}`;
          const matchedMenu = menuItems.find((m) => m.name.toLowerCase() === item.name_snapshot.toLowerCase());
          const realId = matchedMenu?.id || (menuItemId.length === 36 ? menuItemId : '00000000-0000-0000-0000-000000000001');
          const record = dishRatings[menuItemId] || { rating: 0, review: '' };
          const ratingToSubmit = record.rating > 0 ? record.rating : overallOrderRating > 0 ? overallOrderRating : 5;
          return {
            menuItemId: realId,
            dishName: item.name_snapshot,
            rating: ratingToSubmit,
            review: record.review.trim() || undefined,
            userRated: record.rating > 0,
          };
        })
        .filter((r) => r.userRated || overallOrderRating > 0)
        .map(({ userRated: _, ...r }) => r);

      const payload = {
        orderId: reviewingOrder.id,
        overallRating: overallOrderRating > 0 ? overallOrderRating : 5,
        overallComment: overallOrderComment.trim() || undefined,
        tags: selectedReviewTags,
        reviews,
      };

      const endpoint = customerToken ? '/api/v1/me/dish-reviews' : '/api/v1/public/dish-reviews';
      const tokenMode = customerToken ? 'customer' : 'guest';

      const res = await customerApiFetch(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        { preferToken: tokenMode, ...(customerToken ? { tokenOverride: customerToken } : {}) },
      );

      if (res.ok) {
        setReviewedOrderIds((prev) => new Set([...prev, reviewingOrder.id]));
        showToast('Thank you for reviewing! Your feedback has been saved ❤️ +₹10 store reward earned!');
        setReviewingOrder(null);
      } else {
        const err = (await res.json().catch(() => null)) as { detail?: string; message?: string } | null;
        showToast(err?.detail || err?.message || 'Failed to submit review. Please try again.');
      }
    } catch {
      showToast('Network error while saving review. Please try again.');
    } finally {
      setSubmittingReview(false);
    }
  };

  // Helper: check quantity of an item currently in cart
  const getItemCartQty = (itemId: string) => {
    return cartLines.filter((c) => c.item.id === itemId).reduce((acc, c) => acc + c.quantity, 0);
  };

  // Section Expansion Toggle (Only one expanded at a time)
  const toggleSectionExpand = (section: 'offers' | 'top_sellers' | 'recommended' | 'favourites' | 'wishlist') => {
    setExpandedSection((prev) => (prev === section ? null : section));
  };

  // Deep link action from Hero Carousel
  const handleHeroAction = (slide: HeroSlideItem) => {
    if (slide.couponCode) {
      copyTextSafely(slide.couponCode);
      void handleApplyCoupon(slide.couponCode);
      return;
    }
    if (slide.categoryTarget) {
      setCurrentView('menu');
      setActiveCategory(slide.categoryTarget);
      setTimeout(() => {
        const targetEl = document.getElementById(`cat-section-${slide.categoryTarget}`);
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth' });
        }
      }, 150);
    }
  };

  // ==========================================================================
  // Render
  // ==========================================================================

  return (
    <div style={{ minHeight: '100vh', paddingBottom: (isMounted && cartItemCount > 0) ? '110px' : '80px', position: 'relative' }}>
      {/* ─── Flying Ghost Animation Element ──────────────────────────────── */}
      {flyingGhost && (
        <img
          src={flyingGhost.imgUrl}
          alt="Adding to cart"
          className="fly-ghost-element"
          style={
            {
              left: `${flyingGhost.startX - 22}px`,
              top: `${flyingGhost.startY - 22}px`,
              '--target-x': `${flyingGhost.targetX}px`,
              '--target-y': `${flyingGhost.targetY}px`,
            } as React.CSSProperties
          }
        />
      )}

      {/* ─── Toast Notification ─────────────────────────────────────────── */}
      {toastMessage && (
        <div
          style={{
            position: 'fixed',
            top: '70px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(17, 24, 39, 0.95)',
            color: '#fbbf24',
            padding: '8px 18px',
            borderRadius: '999px',
            fontSize: '0.84rem',
            fontWeight: 700,
            border: '1px solid rgba(245, 158, 11, 0.4)',
            boxShadow: '0 8px 24px rgba(0,0,0,0.6)',
            zIndex: 1000,
            animation: 'fadeIn 0.2s ease',
          }}
        >
          {toastMessage}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          VIEW 1: HOME PAGE (Discovery & Browse Feed - Claude Spec)
         ══════════════════════════════════════════════════════════════════════ */}
      {currentView === 'home' && (
        <div style={{ maxWidth: '600px', margin: '0 auto', padding: '0 16px' }}>
          {/* 1. Top Nav Bar */}
          <TopNavBar
            view="home"
            restaurantName={outletConfig?.outletName || 'DineFlow'}
            onOpenProfile={() => setIsProfileOpen(true)}
            onOpenTableModal={() => openBookingModal('DINE_IN')}
            onOpenBookingModal={() => openBookingModal(storeOrderType)}
            onOpenTableService={() => {
              void fetchCustomerServiceCalls();
              setIsTableServiceOpen(true);
            }}
            activeServiceCallCount={activeServiceCallCount}
            customerToken={customerToken}
            customerDisplayName={customerProfile?.displayName}
            cartPulse={cartPulse}
            cartIconRef={cartIconRef}
            showToast={showToast}
          />

          {/* Omnichannel Ordering Mode Bar */}
          {(() => {
            const allowPreBook = isCustomerFeatureEnabled(outletConfig, 'PRE_BOOK_RESERVATIONS');
            const allowTakeaway = isCustomerFeatureEnabled(outletConfig, 'TAKEAWAY_ORDERING');
            const modeCount = 1 + (allowPreBook ? 1 : 0) + (allowTakeaway ? 1 : 0);
            return (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${modeCount}, 1fr)`,
              gap: '6px',
              margin: '10px 0 14px',
              padding: '4px',
              background: 'rgba(255, 255, 255, 0.03)',
              borderRadius: '12px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <button
              type="button"
              onClick={() => openBookingModal('DINE_IN')}
              style={{
                padding: '8px 4px',
                borderRadius: '8px',
                border: storeOrderType === 'DINE_IN' ? '1px solid rgba(16, 185, 129, 0.5)' : 'none',
                background: storeOrderType === 'DINE_IN' ? 'rgba(16, 185, 129, 0.15)' : 'transparent',
                color: storeOrderType === 'DINE_IN' ? '#34d399' : '#94a3b8',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={dineInTableLabel}
            >
              <span>🪑</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {`Dine-In · ${dineInTableLabel} ▾`}
              </span>
            </button>
            {allowPreBook && (
            <button
              type="button"
              onClick={() => openBookingModal('PRE_BOOK_DINE_IN')}
              style={{
                padding: '8px 4px',
                borderRadius: '8px',
                border: storeOrderType === 'PRE_BOOK_DINE_IN' ? '1px solid rgba(251, 191, 36, 0.5)' : 'none',
                background: storeOrderType === 'PRE_BOOK_DINE_IN' ? 'rgba(251, 191, 36, 0.15)' : 'transparent',
                color: storeOrderType === 'PRE_BOOK_DINE_IN' ? '#fbbf24' : '#94a3b8',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
              }}
            >
              <span>📅</span>
              <span>Pre-Book</span>
            </button>
            )}
            {allowTakeaway && (
            <button
              type="button"
              onClick={() => openBookingModal('TAKEAWAY')}
              style={{
                padding: '8px 4px',
                borderRadius: '8px',
                border: storeOrderType === 'TAKEAWAY' ? '1px solid rgba(56, 189, 248, 0.5)' : 'none',
                background: storeOrderType === 'TAKEAWAY' ? 'rgba(56, 189, 248, 0.15)' : 'transparent',
                color: storeOrderType === 'TAKEAWAY' ? '#38bdf8' : '#94a3b8',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
              }}
            >
              <span>🛍️</span>
              <span>Takeaway</span>
            </button>
            )}
          </div>
            );
          })()}

          {/* Active Order Tracker Banner */}
          <OrderTrackerBanner />

          {/* 2. Hero Section (Auto-rotating Banner Carousel) */}
          {heroSlides.length > 0 && (
            <>
              <div className="hero-carousel-container">
                <div className="hero-slide-wrapper">
                  {(() => {
                    const currentSlide = heroSlides[heroIndex % heroSlides.length]!;
                    let resolvedSlideImg = currentSlide.img;
                    if (currentSlide.dishTarget) {
                      const match = menuItems.find((it) =>
                        it.name.toLowerCase().includes(currentSlide.dishTarget!.toLowerCase()),
                      );
                      if (match?.imageUrl && match.imageUrl.trim().length > 0) {
                        resolvedSlideImg = match.imageUrl;
                      }
                    }
                    return (
                      <img
                        src={resolvedSlideImg}
                        alt={currentSlide.title}
                        className="hero-slide-img"
                      />
                    );
                  })()}
                  <div className="hero-slide-gradient">
                    <span className="hero-slide-tag">{heroSlides[heroIndex % heroSlides.length]!.tag}</span>
                    <h1 className="hero-slide-title">{heroSlides[heroIndex % heroSlides.length]!.title}</h1>
                    <p className="hero-slide-subtitle">{heroSlides[heroIndex % heroSlides.length]!.subtitle}</p>
                    <button
                      className="hero-action-btn"
                      onClick={() => handleHeroAction(heroSlides[heroIndex % heroSlides.length]!)}
                    >
                      {heroSlides[heroIndex % heroSlides.length]!.btnText}
                    </button>
                  </div>
                </div>
              </div>

              {/* Dots Indicator */}
              <div className="hero-dots-container">
                {heroSlides.map((_, idx) => (
                  <div
                    key={idx}
                    className={`hero-dot ${idx === (heroIndex % heroSlides.length) ? 'active' : ''}`}
                    onClick={() => setHeroIndex(idx)}
                  />
                ))}
              </div>
            </>
          )}

          {/* 3. Offers and Coupons */}
          {isCustomerFeatureEnabled(outletConfig, 'COUPONS_LOYALTY') && (
          <section className="home-section">
            <div className="home-section-header">
              <div className="section-title-wrap">
                <span style={{ fontSize: '1.1rem' }}>🏷️</span>
                <h2 className="section-heading">Offers & Coupons</h2>
              </div>
              {offersData.length > 0 && (
                <button
                  className="section-see-all-btn"
                  onClick={() => toggleSectionExpand('offers')}
                >
                  <span>{expandedSection === 'offers' ? 'Show less ▲' : 'See all →'}</span>
                </button>
              )}
            </div>

            {offersData.length === 0 ? (
              <div
                style={{
                  padding: '24px 16px',
                  textAlign: 'center',
                  color: '#94a3b8',
                  fontSize: '0.9rem',
                  fontStyle: 'italic',
                }}
              >
                No active offers right now
              </div>
            ) : expandedSection === 'offers' ? (
              <div
                className="home-expanded-grid"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                  gap: '14px',
                  width: '100%',
                }}
              >
                {offersData.map((off) => (
                  <div
                    key={off.id}
                    className="offer-coupon-card"
                    style={{
                      maxWidth: '100%',
                      minWidth: 0,
                      width: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div>
                      <div className="offer-card-badge">{off.validity}</div>
                      <div className="offer-card-title">{off.title}</div>
                      <div className="offer-card-desc">{off.discountDesc}</div>
                    </div>
                    <div
                      className="offer-card-footer"
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '10px',
                        flexWrap: 'wrap',
                        marginTop: '12px',
                      }}
                    >
                      <span className="offer-code-chip">{off.code}</span>
                      <button
                        className="offer-apply-btn"
                        onClick={() => {
                          copyTextSafely(off.code);
                          void handleApplyCoupon(off.code);
                        }}
                      >
                        {appliedCoupon === off.code ? 'Applied ✓' : 'Copy & Apply'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="home-horizontal-scroll">
                {offersData.map((off) => (
                  <div key={off.id} className="offer-coupon-card">
                    <div>
                      <div className="offer-card-badge">{off.validity}</div>
                      <div className="offer-card-title">{off.title}</div>
                      <div className="offer-card-desc">{off.discountDesc}</div>
                    </div>
                    <div
                      className="offer-card-footer"
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                        marginTop: '12px',
                      }}
                    >
                      <span className="offer-code-chip">{off.code}</span>
                      <button
                        className="offer-apply-btn"
                        onClick={() => {
                          copyTextSafely(off.code);
                          void handleApplyCoupon(off.code);
                        }}
                      >
                        {appliedCoupon === off.code ? 'Applied ✓' : 'Copy & Apply'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
          )}

          {/* 🔥 Top Combos & Feasts Horizontal Rail */}
          {isCustomerFeatureEnabled(outletConfig, 'COMPOSED_COMBOS') && (
          <section className="home-section">
            <div className="home-section-header">
              <div className="section-title-wrap">
                <span style={{ fontSize: '1.2rem' }}>🔥</span>
                <h2 className="section-heading">Top Combos & Feasts</h2>
                <span
                  className="section-badge-count"
                  style={{
                    background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                    color: '#000',
                    fontWeight: 800,
                  }}
                >
                  10% OFF
                </span>
              </div>
              <button
                className="section-see-all-btn"
                onClick={() => {
                  setCurrentView('menu');
                  setActiveCategory('Combos');
                  setTimeout(() => {
                    const el = document.getElementById('cat-section-Combos');
                    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }, 80);
                }}
              >
                <span>View All Combos →</span>
              </button>
            </div>

            <div className="home-horizontal-scroll">
              {combos.map((combo) => {
                const liveComboItem = menuItems.find(
                  (m) => m.id === combo.id || m.name.toLowerCase() === combo.name.toLowerCase(),
                );
                const comboImg =
                  liveComboItem?.imageUrl && liveComboItem.imageUrl.trim().length > 0
                    ? liveComboItem.imageUrl
                    : combo.imageUrl;
                return (
                  <div
                    key={combo.id}
                    className="combo-offer-card"
                    onClick={() => navigateToCombo(combo)}
                  >
                    <div className="combo-card-banner">
                      <img
                        src={comboImg}
                        alt={combo.name}
                        className="combo-card-img"
                        loading="lazy"
                      />
                    <span className="combo-card-badge">{combo.badge}</span>
                    <span className="combo-card-pax-tag">{combo.tag}</span>
                    <button
                      className={`combo-wishlist-btn ${wishlist.has(combo.id) ? 'hearted' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleWishlist(combo.id, e);
                      }}
                      title={wishlist.has(combo.id) ? 'In favorites' : 'Add to favorites'}
                    >
                      {wishlist.has(combo.id) ? '❤️' : '🤍'}
                    </button>
                  </div>
                  <div className="combo-card-content">
                    <div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          marginBottom: '4px',
                        }}
                      >
                        <span style={{ fontSize: '0.72rem' }}>
                          {combo.vegType === 'VEG' ? '🟢' : '🔴'}
                        </span>
                        <span style={{ fontSize: '0.72rem', color: '#fbbf24', fontWeight: 700 }}>
                          ★ {combo.rating}
                        </span>
                        <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                          ⏱️ {combo.prepTimeMinutes} mins
                        </span>
                      </div>
                      <div className="combo-card-title">{combo.name}</div>
                      <div className="combo-card-desc">{combo.description}</div>
                    </div>
                    <div className="combo-card-footer">
                      <div className="combo-price-wrap">
                        <span className="combo-current-price">
                          ₹{(combo.comboPricePaise / 100).toFixed(0)}
                        </span>
                        <span className="combo-original-price">
                          ₹{(combo.originalPricePaise / 100).toFixed(0)}
                        </span>
                      </div>
                      <button
                        className="combo-add-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigateToCombo(combo);
                        }}
                      >
                        Customize & Add +
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
            </div>
          </section>
          )}

          {/* 4. Top Sellers */}
          <section className="home-section">
            <div className="home-section-header">
              <div className="section-title-wrap">
                <span style={{ fontSize: '1.1rem' }}>🔥</span>
                <h2 className="section-heading">Top Sellers</h2>
                <span className="section-badge-count">{topSellers.length} dishes</span>
              </div>
              <button
                className="section-see-all-btn"
                onClick={() => toggleSectionExpand('top_sellers')}
              >
                <span>{expandedSection === 'top_sellers' ? 'Show less ▲' : 'See all →'}</span>
              </button>
            </div>

            {expandedSection === 'top_sellers' ? (
              <div className="home-expanded-grid">
                {topSellers.map((item) => (
                  <SquareItemCard
                    key={item.id}
                    item={item}
                    onOpenAccordion={() => navigateToMenuItem(item)}
                  />
                ))}
              </div>
            ) : (
              <div className="home-horizontal-scroll">
                {topSellers.map((item) => (
                  <SquareItemCard
                    key={item.id}
                    item={item}
                    onOpenAccordion={() => navigateToMenuItem(item)}
                  />
                ))}
              </div>
            )}
          </section>

          {/* 5. Recommended For You (Signed-in only, hidden for guests) */}
          {customerToken && (
            <section className="home-section">
              <div className="home-section-header">
                <div className="section-title-wrap">
                  <span style={{ fontSize: '1.1rem' }}>✨</span>
                  <h2 className="section-heading">Recommended for You</h2>
                </div>
                <button
                  className="section-see-all-btn"
                  onClick={() => toggleSectionExpand('recommended')}
                >
                  <span>{expandedSection === 'recommended' ? 'Show less ▲' : 'See all →'}</span>
                </button>
              </div>

              {expandedSection === 'recommended' ? (
                <div className="home-expanded-grid">
                  {recommendedItems.map((item) => (
                    <SquareItemCard
                      key={item.id}
                      item={item}
                      onOpenAccordion={() => navigateToMenuItem(item)}
                    />
                  ))}
                </div>
              ) : (
                <div className="home-horizontal-scroll">
                  {recommendedItems.map((item) => (
                    <SquareItemCard
                      key={item.id}
                      item={item}
                      onOpenAccordion={() => navigateToMenuItem(item)}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* 6. Your Favourite Orders (Signed-in only) */}
          {customerToken && favouriteItems.length > 0 && (
            <section className="home-section">
              <div className="home-section-header">
                <div className="section-title-wrap">
                  <span style={{ fontSize: '1.1rem' }}>❤️</span>
                  <h2 className="section-heading">Your Favourite Orders</h2>
                </div>
                <button
                  className="section-see-all-btn"
                  onClick={() => toggleSectionExpand('favourites')}
                >
                  <span>{expandedSection === 'favourites' ? 'Show less ▲' : 'See all →'}</span>
                </button>
              </div>

              {expandedSection === 'favourites' ? (
                <div className="home-expanded-grid">
                  {favouriteItems.map((item) => (
                    <SquareItemCard
                      key={item.id}
                      item={item}
                      onOpenAccordion={() => navigateToMenuItem(item)}
                    />
                  ))}
                </div>
              ) : (
                <div className="home-horizontal-scroll">
                  {favouriteItems.map((item) => (
                    <SquareItemCard
                      key={item.id}
                      item={item}
                      onOpenAccordion={() => navigateToMenuItem(item)}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* 7. Wishlisted (Signed-in only) */}
          {customerToken && wishlistedItems.length > 0 && (
            <section className="home-section">
              <div className="home-section-header">
                <div className="section-title-wrap">
                  <span style={{ fontSize: '1.1rem' }}>🔖</span>
                  <h2 className="section-heading">Wishlisted</h2>
                </div>
                <button
                  className="section-see-all-btn"
                  onClick={() => toggleSectionExpand('wishlist')}
                >
                  <span>{expandedSection === 'wishlist' ? 'Show less ▲' : 'See all →'}</span>
                </button>
              </div>

              {expandedSection === 'wishlist' ? (
                <div className="home-expanded-grid">
                  {wishlistedItems.map((item) => (
                    <SquareItemCard
                      key={item.id}
                      item={item}
                      onOpenAccordion={() => navigateToMenuItem(item)}
                    />
                  ))}
                </div>
              ) : (
                <div className="home-horizontal-scroll">
                  {wishlistedItems.map((item) => (
                    <SquareItemCard
                      key={item.id}
                      item={item}
                      onOpenAccordion={() => navigateToMenuItem(item)}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Quick Browse Categories Shortcut */}
          <section className="home-section">
            <div className="home-section-header">
              <h2 className="section-heading">Explore by Category</h2>
              <button className="section-see-all-btn" onClick={() => setCurrentView('menu')}>
                View Full Menu →
              </button>
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: '10px',
              }}
            >
              {categoriesToDisplay.map((cat) => (
                <button
                  key={cat}
                  onClick={() => {
                    setCurrentView('menu');
                    setActiveCategory(cat);
                    setTimeout(() => {
                      scrollToCategory(cat);
                    }, 60);
                  }}
                  style={{
                    padding: '14px 10px',
                    borderRadius: '12px',
                    background: 'rgba(255, 255, 255, 0.04)',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: '6px',
                    cursor: 'pointer',
                    transition: 'all 0.2s',
                  }}
                >
                  <span style={{ fontSize: '1.5rem' }}>
                    {cat === 'Starters'
                      ? '🍢'
                      : cat === 'Main Course'
                      ? '🥘'
                      : cat === 'Biryani & Rice'
                      ? '🍚'
                      : cat === 'Breads'
                      ? '🫓'
                      : cat === 'Desserts'
                      ? '🍧'
                      : '🍹'}
                  </span>
                  <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#fff' }}>{cat}</span>
                </button>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          VIEW 2: FULL MENU PAGE (Claude Spec)
         ══════════════════════════════════════════════════════════════════════ */}
      {currentView === 'menu' && (
        <div style={{ maxWidth: '600px', margin: '0 auto' }}>
          {/* 1. Top Nav Bar */}
          <TopNavBar
            view="menu"
            restaurantName={outletConfig?.outletName || 'DineFlow'}
            onNavigateView={setCurrentView}
            onOpenFilterSheet={() => setIsFilterSheetOpen(true)}
            onOpenTableModal={() => openBookingModal('DINE_IN')}
            onOpenBookingModal={() => openBookingModal(storeOrderType)}
            onOpenTableService={() => {
              void fetchCustomerServiceCalls();
              setIsTableServiceOpen(true);
            }}
            activeFilterCount={activeFilterCount}
            activeServiceCallCount={activeServiceCallCount}
            onOpenProfile={() => setIsProfileOpen(true)}
            customerToken={customerToken}
            customerDisplayName={customerProfile?.displayName}
            cartPulse={cartPulse}
            cartIconRef={cartIconRef}
            showToast={showToast}
          />

          {/* Omnichannel Ordering Mode Bar */}
          {(() => {
            const allowPreBook = isCustomerFeatureEnabled(outletConfig, 'PRE_BOOK_RESERVATIONS');
            const allowTakeaway = isCustomerFeatureEnabled(outletConfig, 'TAKEAWAY_ORDERING');
            const modeCount = 1 + (allowPreBook ? 1 : 0) + (allowTakeaway ? 1 : 0);
            return (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${modeCount}, 1fr)`,
              gap: '6px',
              margin: '8px 16px 12px 16px',
              padding: '4px',
              background: 'rgba(255, 255, 255, 0.03)',
              borderRadius: '12px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <button
              type="button"
              onClick={() => openBookingModal('DINE_IN')}
              style={{
                padding: '8px 4px',
                borderRadius: '8px',
                border: storeOrderType === 'DINE_IN' ? '1px solid rgba(16, 185, 129, 0.5)' : 'none',
                background: storeOrderType === 'DINE_IN' ? 'rgba(16, 185, 129, 0.15)' : 'transparent',
                color: storeOrderType === 'DINE_IN' ? '#34d399' : '#94a3b8',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={dineInTableLabel}
            >
              <span>🪑</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {`Dine-In · ${dineInTableLabel} ▾`}
              </span>
            </button>
            {allowPreBook && (
            <button
              type="button"
              onClick={() => openBookingModal('PRE_BOOK_DINE_IN')}
              style={{
                padding: '8px 4px',
                borderRadius: '8px',
                border: storeOrderType === 'PRE_BOOK_DINE_IN' ? '1px solid rgba(251, 191, 36, 0.5)' : 'none',
                background: storeOrderType === 'PRE_BOOK_DINE_IN' ? 'rgba(251, 191, 36, 0.15)' : 'transparent',
                color: storeOrderType === 'PRE_BOOK_DINE_IN' ? '#fbbf24' : '#94a3b8',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
              }}
            >
              <span>📅</span>
              <span>Pre-Book</span>
            </button>
            )}
            {allowTakeaway && (
            <button
              type="button"
              onClick={() => openBookingModal('TAKEAWAY')}
              style={{
                padding: '8px 4px',
                borderRadius: '8px',
                border: storeOrderType === 'TAKEAWAY' ? '1px solid rgba(56, 189, 248, 0.5)' : 'none',
                background: storeOrderType === 'TAKEAWAY' ? 'rgba(56, 189, 248, 0.15)' : 'transparent',
                color: storeOrderType === 'TAKEAWAY' ? '#38bdf8' : '#94a3b8',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '4px',
              }}
            >
              <span>🛍️</span>
              <span>Takeaway</span>
            </button>
            )}
          </div>
            );
          })()}

          {/* Active Order Tracker Banner */}
          <OrderTrackerBanner
            style={{ margin: '8px 16px 12px 16px' }}
          />

          {/* Phase 5 Extracted: Main Menu Browsing UI with Category Filters, Search, Dietary Chips, and Category Item Sections */}
          <MenuGrid
            menuItems={menuItems}
            combos={combos}
            onSelectItem={handleOpenAccordion}
            onQuickAdd={handleQuickAdd}
            onQuickDecrement={handleQuickDecrement}
            activeCategory={activeCategory}
            onCategoryChange={setActiveCategory}
            wishlist={wishlist}
            onToggleWishlist={toggleWishlist}
            filterOptions={{
              filterNorthIndian,
              filterSouthIndian,
              filterHealthy,
              filterAvailableOnly,
            }}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            dietaryFilter={dietaryFilter}
            onDietaryFilterChange={setDietaryFilter}
            sortOption={sortOption}
            onSortOptionChange={setSortOption}
          />
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          PERSISTENT ELEMENTS: Sticky Floating Circular Buttons & Cart Bar
         ══════════════════════════════════════════════════════════════════════ */}

      {/* Bottom Floating Circular Buttons:
          - Bottom-right: Sticky Menu button (persists across home and jumps to menu)
          - Bottom-left: Sticky Chatbot button (opens Chef AI bottom sheet)
          - Adjusted vertically: bottom: 24px when cart is empty, bottom: 84px when cart bar is present!
      */}
      <div
        className="floating-bottom-actions"
        style={{
          bottom: (isMounted && cartItemCount > 0) ? '84px' : '24px',
        }}
      >
        {/* Sticky Chatbot Button (Bottom-left) */}
        {isCustomerFeatureEnabled(outletConfig, 'CHEF_AI_ASSISTANT') && (
        <button
          className="floating-circular-btn floating-chat-btn"
          onClick={() => setIsAiOpen(true)}
          title="Ask Chef AI"
        >
          <span style={{ fontSize: '1.2rem' }}>👨‍🍳</span>
          <span>Chef AI</span>
        </button>
        )}


        {/* Sticky Menu Button (Bottom-right - jumps to Menu view) */}
        {currentView === 'home' ? (
          <button
            className="floating-circular-btn floating-menu-btn"
            onClick={() => setCurrentView('menu')}
            title="Browse Complete Menu"
          >
            <span style={{ fontSize: '1.2rem' }}>🍽️</span>
            <span>Menu</span>
          </button>
        ) : (
          <button
            className="floating-circular-btn floating-menu-btn"
            onClick={() => setCurrentView('home')}
            title="Back to Discovery Feed"
          >
            <span style={{ fontSize: '1.2rem' }}>🏠</span>
            <span>Home</span>
          </button>
        )}
      </div>

      {/* Persistent Bottom Floating Cart Bar:
          - ONLY appears when cart has at least 1 item
          - Sits on the very bottom edge
      */}
      {isMounted && cartItemCount > 0 && (
        <div className="floating-cart-bottom-bar">
          <div className="cart-bar-left-info">
            <div className="cart-bar-count-price">
              <span>{cartItemCount} {cartItemCount === 1 ? 'item' : 'items'}</span>
              <span>·</span>
              <span style={{ color: '#fbbf24' }}>₹{(cartGrandTotalPaise / 100).toFixed(0)}</span>
            </div>
            <span className="cart-bar-tax-label">Incl. taxes & dining charges</span>
          </div>

          <button className="cart-bar-action-btn" onClick={() => setIsCartOpen(true)}>
            <span>View Cart</span>
            <span>→</span>
          </button>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODALS & DRAWERS
         ══════════════════════════════════════════════════════════════════════ */}

      {/* Filter Funnel Modal Sheet */}
      {isFilterSheetOpen && (
        <div className="filter-sheet-overlay" onClick={() => setIsFilterSheetOpen(false)}>
          <div className="filter-sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="filter-sheet-header">
              <h3 style={{ fontSize: '1.1rem', fontWeight: 800, color: '#fff' }}>Filter Menu</h3>
              <button
                onClick={() => setIsFilterSheetOpen(false)}
                style={{ color: '#94a3b8', fontSize: '1.1rem' }}
              >
                ✕
              </button>
            </div>

            <div className="filter-options-list">
              <label
                className={`filter-checkbox-item ${filterNorthIndian ? 'checked' : ''}`}
                onClick={() => setFilterNorthIndian(!filterNorthIndian)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>🍛</span>
                  <span style={{ fontSize: '0.9rem', color: '#fff', fontWeight: 600 }}>North Indian</span>
                </div>
                <input
                  type="checkbox"
                  checked={filterNorthIndian}
                  onChange={() => setFilterNorthIndian(!filterNorthIndian)}
                  style={{ accentColor: '#f59e0b', width: '18px', height: '18px' }}
                />
              </label>

              <label
                className={`filter-checkbox-item ${filterSouthIndian ? 'checked' : ''}`}
                onClick={() => setFilterSouthIndian(!filterSouthIndian)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>🥥</span>
                  <span style={{ fontSize: '0.9rem', color: '#fff', fontWeight: 600 }}>South Indian</span>
                </div>
                <input
                  type="checkbox"
                  checked={filterSouthIndian}
                  onChange={() => setFilterSouthIndian(!filterSouthIndian)}
                  style={{ accentColor: '#f59e0b', width: '18px', height: '18px' }}
                />
              </label>

              <label
                className={`filter-checkbox-item ${filterHealthy ? 'checked' : ''}`}
                onClick={() => setFilterHealthy(!filterHealthy)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>🥗</span>
                  <span style={{ fontSize: '0.9rem', color: '#fff', fontWeight: 600 }}>Healthy & Low Oil</span>
                </div>
                <input
                  type="checkbox"
                  checked={filterHealthy}
                  onChange={() => setFilterHealthy(!filterHealthy)}
                  style={{ accentColor: '#f59e0b', width: '18px', height: '18px' }}
                />
              </label>

              <label
                className={`filter-checkbox-item ${filterAvailableOnly ? 'checked' : ''}`}
                onClick={() => setFilterAvailableOnly(!filterAvailableOnly)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>⚡</span>
                  <span style={{ fontSize: '0.9rem', color: '#fff', fontWeight: 600 }}>Available Only</span>
                </div>
                <input
                  type="checkbox"
                  checked={filterAvailableOnly}
                  onChange={() => setFilterAvailableOnly(!filterAvailableOnly)}
                  style={{ accentColor: '#f59e0b', width: '18px', height: '18px' }}
                />
              </label>
            </div>

            <div className="filter-sheet-actions">
              <button
                className="filter-clear-btn"
                onClick={() => {
                  setFilterNorthIndian(false);
                  setFilterSouthIndian(false);
                  setFilterHealthy(false);
                  setFilterAvailableOnly(false);
                }}
              >
                Clear All
              </button>
              <button className="filter-apply-btn" onClick={() => setIsFilterSheetOpen(false)}>
                Apply Filters {activeFilterCount > 0 ? `(${activeFilterCount})` : ''}
              </button>
            </div>
          </div>
        </div>
      )}


      {/* Legacy standalone combo modal removed: Composed Combos render inside ItemCustomizerModal -> ComboCustomizerBox */}


      {/* Available Coupons Modal Sheet (Drawer over Cart / Checkout) */}
      {isAvailableCouponsOpen && (
        <div
          className="side-drawer-wrap"
          style={{ zIndex: 120 }}
          onClick={() => setIsAvailableCouponsOpen(false)}
        >
          <div
            className="side-drawer-panel"
            style={{ maxWidth: '440px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="drawer-header" style={{ padding: '16px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
              <div>
                <div className="drawer-title" style={{ fontSize: '1.05rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>🏷️</span>
                  <span>Available Coupons</span>
                </div>
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '2px' }}>
                  Cart Total: <strong style={{ color: '#fbbf24' }}>₹{(cartSubtotalPaise / 100).toFixed(0)}</strong> · Select any eligible coupon
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsAvailableCouponsOpen(false)}
                style={{
                  background: 'rgba(255, 255, 255, 0.05)',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  borderRadius: '8px',
                  color: '#94a3b8',
                  fontSize: '1rem',
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                ✕
              </button>
            </div>

            <div style={{ flex: 1, overflowY: 'auto', padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {availableCoupons.length === 0 ? (
                <div style={{ padding: '32px 16px', textAlign: 'center', color: '#94a3b8', fontStyle: 'italic', fontSize: '0.9rem' }}>
                  No active offers right now
                </div>
              ) : (
                availableCoupons.map((coupon) => {
                  const isApplied = appliedCoupon === coupon.code;
                  const isEligible = cartSubtotalPaise >= coupon.minOrderPaise;
                  const estSavingsPaise = computeCouponDiscountPaise(coupon, cartSubtotalPaise);
                  const deficitPaise = coupon.minOrderPaise > cartSubtotalPaise ? coupon.minOrderPaise - cartSubtotalPaise : 0;

                  return (
                    <div
                      key={coupon.code}
                      style={{
                        borderRadius: '12px',
                        padding: '14px',
                        border: isApplied
                          ? '1.5px solid #10b981'
                          : isEligible
                          ? '1.5px solid rgba(245, 158, 11, 0.45)'
                          : '1px solid rgba(255, 255, 255, 0.08)',
                        background: isApplied
                          ? 'rgba(16, 185, 129, 0.08)'
                          : isEligible
                          ? 'rgba(245, 158, 11, 0.04)'
                          : 'rgba(255, 255, 255, 0.02)',
                        opacity: isEligible || isApplied ? 1 : 0.72,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                        transition: 'all 0.2s ease',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span
                            style={{
                              fontFamily: 'monospace',
                              fontWeight: 900,
                              fontSize: '0.92rem',
                              padding: '4px 8px',
                              borderRadius: '6px',
                              background: isApplied ? 'rgba(16, 185, 129, 0.25)' : 'rgba(245, 158, 11, 0.18)',
                              color: isApplied ? '#34d399' : '#fbbf24',
                              border: `1px solid ${isApplied ? '#10b981' : 'rgba(245, 158, 11, 0.4)'}`,
                              letterSpacing: '0.5px',
                            }}
                          >
                            {coupon.code}
                          </span>
                          <span
                            style={{
                              fontSize: '0.72rem',
                              fontWeight: 800,
                              padding: '3px 7px',
                              borderRadius: '4px',
                              background: 'rgba(255, 255, 255, 0.08)',
                              color: '#cbd5e1',
                            }}
                          >
                            {coupon.tag}
                          </span>
                        </div>

                        {isApplied ? (
                          <span style={{ color: '#10b981', fontSize: '0.78rem', fontWeight: 800 }}>
                            ✓ Applied
                          </span>
                        ) : isEligible ? (
                          <span style={{ color: '#34d399', fontSize: '0.76rem', fontWeight: 700 }}>
                            ● Eligible
                          </span>
                        ) : (
                          <span style={{ color: '#f59e0b', fontSize: '0.74rem', fontWeight: 700 }}>
                            🔒 Min ₹{(coupon.minOrderPaise / 100).toFixed(0)}
                          </span>
                        )}
                      </div>

                      <div>
                        <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#fff' }}>
                          {coupon.title}
                        </div>
                        <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: '2px', lineHeight: 1.4 }}>
                          {coupon.description}
                        </div>
                      </div>

                      {/* Condition / Savings Note */}
                      <div
                        style={{
                          fontSize: '0.74rem',
                          padding: '6px 10px',
                          borderRadius: '6px',
                          background: isApplied
                            ? 'rgba(16, 185, 129, 0.12)'
                            : isEligible
                            ? 'rgba(245, 158, 11, 0.1)'
                            : 'rgba(239, 68, 68, 0.1)',
                          color: isApplied
                            ? '#34d399'
                            : isEligible
                            ? '#fcd34d'
                            : '#fca5a5',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <span>
                          {isApplied
                            ? `Saves ₹${(discountPaise / 100).toFixed(0)} on this order!`
                            : isEligible
                            ? `Eligible! Saves ₹${(estSavingsPaise / 100).toFixed(0)}`
                            : `Add items worth ₹${(deficitPaise / 100).toFixed(0)} more to unlock`}
                        </span>
                        <span style={{ opacity: 0.75, fontSize: '0.7rem' }}>
                          Min ₹{(coupon.minOrderPaise / 100).toFixed(0)}
                        </span>
                      </div>

                      {/* Action Button */}
                      <div>
                        {isApplied ? (
                          <button
                            type="button"
                            onClick={() => {
                              setAppliedCoupon(null);
                              setCouponInput('');
                              setCouponError(null);
                              useOrderStore.getState().setAppliedCouponDiscountPaise(null);
                              showToast(`Removed coupon ${coupon.code}`);
                            }}
                            style={{
                              width: '100%',
                              padding: '8px 12px',
                              borderRadius: '8px',
                              background: 'rgba(239, 68, 68, 0.15)',
                              border: '1px solid rgba(239, 68, 68, 0.35)',
                              color: '#f87171',
                              fontWeight: 800,
                              fontSize: '0.78rem',
                              cursor: 'pointer',
                            }}
                          >
                            ✕ Remove Coupon
                          </button>
                        ) : isEligible ? (
                          <button
                            type="button"
                            onClick={() => {
                              setIsAvailableCouponsOpen(false);
                              void handleApplyCoupon(coupon.code);
                            }}
                            style={{
                              width: '100%',
                              padding: '8px 12px',
                              borderRadius: '8px',
                              background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                              border: 'none',
                              color: '#000',
                              fontWeight: 900,
                              fontSize: '0.8rem',
                              cursor: 'pointer',
                              boxShadow: '0 2px 8px rgba(245, 158, 11, 0.3)',
                            }}
                          >
                            Apply Coupon (Save ₹{(estSavingsPaise / 100).toFixed(0)})
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled
                            style={{
                              width: '100%',
                              padding: '8px 12px',
                              borderRadius: '8px',
                              background: 'rgba(255, 255, 255, 0.05)',
                              border: '1px solid rgba(255, 255, 255, 0.08)',
                              color: '#64748b',
                              fontWeight: 700,
                              fontSize: '0.76rem',
                              cursor: 'not-allowed',
                            }}
                          >
                            🔒 Add ₹{(deficitPaise / 100).toFixed(0)} more to unlock
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}




      {/* ── Rate & Review Food Items Modal Sheet ── */}
      {reviewingOrder && (
        <div className="filter-sheet-overlay" onClick={() => setReviewingOrder(null)} style={{ zIndex: 130 }}>
          <div
            className="filter-sheet-panel"
            onClick={(e) => e.stopPropagation()}
            style={{
              maxHeight: '85vh',
              overflowY: 'auto',
              background: '#0f172a',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              borderRadius: '16px 16px 0 0',
              padding: '20px',
            }}
          >
            {/* Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#fff', margin: 0 }}>
                  ⭐ Rate & Review Your Food
                </h3>
                <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '2px' }}>
                  Order #{((reviewingOrder as any).order_number || reviewingOrder.id.slice(0, 8)).toUpperCase()} · Table {selectedTable}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReviewingOrder(null)}
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: 'none',
                  color: '#94a3b8',
                  borderRadius: '50%',
                  width: '32px',
                  height: '32px',
                  fontSize: '1rem',
                  cursor: 'pointer',
                }}
              >
                ✕
              </button>
            </div>

            {/* Overall Experience Stars */}
            <div
              style={{
                background: 'rgba(255, 255, 255, 0.03)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                borderRadius: '12px',
                padding: '14px',
                marginBottom: '16px',
                textAlign: 'center',
              }}
            >
              <div style={{ fontSize: '0.82rem', color: '#cbd5e1', fontWeight: 700, marginBottom: '8px' }}>
                How was your dining experience?
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', fontSize: '1.8rem', cursor: 'pointer' }}>
                {[1, 2, 3, 4, 5].map((star) => (
                  <span
                    key={star}
                    onClick={() => setOverallOrderRating(star)}
                    style={{
                      color: star <= overallOrderRating && overallOrderRating > 0 ? '#fbbf24' : '#475569',
                      transition: 'transform 0.15s ease',
                      transform: star <= overallOrderRating && overallOrderRating > 0 ? 'scale(1.1)' : 'scale(1)',
                    }}
                  >
                    ★
                  </span>
                ))}
              </div>
              <div style={{ fontSize: '0.74rem', color: overallOrderRating > 0 ? '#fbbf24' : '#94a3b8', marginTop: '4px', fontWeight: 700 }}>
                {overallOrderRating === 5
                  ? 'Exceptional! 🌟'
                  : overallOrderRating === 4
                  ? 'Very Good! 😊'
                  : overallOrderRating === 3
                  ? 'Good 👍'
                  : overallOrderRating === 2
                  ? 'Fair 😐'
                  : overallOrderRating === 1
                  ? 'Needs Improvement 😞'
                  : 'Tap stars to rate your overall dining experience'}
              </div>
            </div>

            {/* Per-Dish Ratings */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '16px' }}>
              <div style={{ fontSize: '0.85rem', fontWeight: 800, color: '#f8fafc' }}>
                Served dishes in this order ({reviewingOrder.items.length}):
              </div>
              {reviewingOrder.items.map((item, idx) => {
                const menuItemId = (item as any).menu_item_id || (item as any).itemId || `item-${idx}`;
                const currentRating = dishRatings[menuItemId]?.rating ?? 0;
                const currentReview = dishRatings[menuItemId]?.review || '';
                const matchedMenu = menuItems.find((m) => m.name.toLowerCase() === item.name_snapshot.toLowerCase());

                return (
                  <div
                    key={idx}
                    style={{
                      background: 'rgba(255, 255, 255, 0.04)',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: '12px',
                      padding: '12px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        {matchedMenu?.imageUrl && (
                          <img
                            src={matchedMenu.imageUrl}
                            alt={item.name_snapshot}
                            style={{ width: '36px', height: '36px', borderRadius: '6px', objectFit: 'cover' }}
                          />
                        )}
                        <div>
                          <div style={{ fontWeight: 700, fontSize: '0.88rem', color: '#fff' }}>
                            {item.name_snapshot}
                          </div>
                          <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                            {item.quantity}x · ₹{(((item.unit_price_paise || item.line_total_paise || 0)) / 100).toFixed(0)}
                          </div>
                        </div>
                      </div>
                      {/* Star Rating for Dish */}
                      <div style={{ display: 'flex', gap: '4px', fontSize: '1.3rem', cursor: 'pointer' }}>
                        {[1, 2, 3, 4, 5].map((s) => (
                          <span
                            key={s}
                            onClick={() => {
                              setDishRatings((prev) => ({
                                ...prev,
                                [menuItemId]: {
                                  rating: s,
                                  review: prev[menuItemId]?.review || '',
                                },
                              }));
                            }}
                            style={{ color: s <= currentRating && currentRating > 0 ? '#fbbf24' : '#475569' }}
                          >
                            ★
                          </span>
                        ))}
                      </div>
                    </div>
                    {/* Review text for Dish */}
                    <input
                      type="text"
                      placeholder={`What did you like about ${item.name_snapshot}? (optional)`}
                      value={currentReview}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDishRatings((prev) => ({
                          ...prev,
                          [menuItemId]: {
                            rating: prev[menuItemId]?.rating ?? 0,
                            review: val,
                          },
                        }));
                      }}
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        borderRadius: '8px',
                        background: 'rgba(0, 0, 0, 0.4)',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                        color: '#fff',
                        fontSize: '0.78rem',
                        marginTop: '4px',
                      }}
                    />
                  </div>
                );
              })}
            </div>

            {/* Quick Review Tags */}
            <div style={{ marginBottom: '16px' }}>
              <div style={{ fontSize: '0.78rem', color: '#94a3b8', fontWeight: 600, marginBottom: '6px' }}>
                Highlights:
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {['Delicious Food', 'Authentic Flavors', 'Perfect Spice', 'Hot & Fresh', 'Quick Service', 'Great Ambience'].map((tag) => {
                  const isSelected = selectedReviewTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => {
                        setSelectedReviewTags((prev) =>
                          isSelected ? prev.filter((t) => t !== tag) : [...prev, tag]
                        );
                      }}
                      style={{
                        background: isSelected ? 'rgba(245, 158, 11, 0.25)' : 'rgba(255, 255, 255, 0.05)',
                        border: isSelected ? '1px solid #f59e0b' : '1px solid rgba(255, 255, 255, 0.1)',
                        color: isSelected ? '#fbbf24' : '#94a3b8',
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontSize: '0.72rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Overall Comments */}
            <div style={{ marginBottom: '18px' }}>
              <textarea
                placeholder="Additional comments or chef feedback (optional)..."
                value={overallOrderComment}
                onChange={(e) => setOverallOrderComment(e.target.value)}
                rows={2}
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  background: 'rgba(0, 0, 0, 0.4)',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  color: '#fff',
                  fontSize: '0.78rem',
                  resize: 'none',
                }}
              />
            </div>

            {/* Submit Button */}
            <button
              type="button"
              disabled={submittingReview}
              onClick={handleSubmitDishReviews}
              style={{
                width: '100%',
                padding: '12px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                color: '#000',
                fontWeight: 800,
                fontSize: '0.92rem',
                border: 'none',
                cursor: submittingReview ? 'not-allowed' : 'pointer',
                boxShadow: '0 4px 14px rgba(245, 158, 11, 0.35)',
              }}
            >
              {submittingReview ? 'Submitting Review...' : 'Submit Food Review & Earn Rewards ⭐'}
            </button>
          </div>
        </div>
      )}


      {/* Top-Quarter Table Number Slide-Down Drawer */}
      <TableModal
        isOpen={isTableModalOpen}
        onClose={closeTopTableDrawer}
        outletTables={outletTables}
        outletTablesLoaded={outletTablesLoaded}
        activeOutletId={activeOutletId}
        onLoadTables={loadOutletTablesForTenant}
        showToast={showToast}
        activeSlug={activeSlug}
        onTableConfirmed={(session) => {
          void fetchSessionOrders(session.sessionId);
        }}
      />


      {/* Customer Profile Drawer */}
      {isProfileOpen && (
        <div className="side-drawer-wrap" onClick={() => setIsProfileOpen(false)}>
          <div className="side-drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <span className="drawer-title">My Dining Account</span>
              <button onClick={() => setIsProfileOpen(false)} style={{ color: '#94a3b8', fontSize: '1.2rem' }}>
                ✕
              </button>
            </div>

            <div className="drawer-body" style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
              {customerToken ? (
                <>
                  {/* Authenticated Customer Card */}
                  <div
                    style={{
                      background: 'linear-gradient(135deg, rgba(245,158,11,0.15), rgba(217,119,6,0.25))',
                      border: '1px solid rgba(245,158,11,0.4)',
                      borderRadius: '16px',
                      padding: '18px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '14px',
                    }}
                  >
                    <div
                      style={{
                        width: '50px',
                        height: '50px',
                        borderRadius: '50%',
                        background: 'var(--accent-gold)',
                        color: '#000',
                        fontSize: '1.2rem',
                        fontWeight: 800,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      {customerProfile?.displayName ? customerProfile.displayName.slice(0, 2).toUpperCase() : '👤'}
                    </div>
                    <div>
                      <div style={{ fontWeight: 800, color: '#fff', fontSize: '1.1rem' }}>
                        {customerProfile?.displayName || 'Name Not Set'}
                      </div>
                      <div style={{ fontSize: '0.78rem', color: customerProfile?.displayName ? '#fbbf24' : '#94a3b8', fontWeight: 600 }}>
                        {customerProfile?.displayName ? `⭐ ${customerProfile.loyaltyTier || 'Member'}` : '👉 Please type your name below'}
                      </div>
                      {customerProfile?.phone && (
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
                          📱 {customerProfile.phone}
                        </div>
                      )}
                      {customerProfile?.email && (
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
                          ✉️ {customerProfile.email}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Loyalty Balance */}
                  <div
                    style={{
                      background: 'rgba(255,255,255,0.03)',
                      border: '1px solid rgba(255,255,255,0.08)',
                      borderRadius: '12px',
                      padding: '14px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>DineFlow Loyalty Balance</div>
                      <div style={{ fontSize: '1.3rem', fontWeight: 800, color: '#fbbf24' }}>
                        {customerProfile?.loyaltyPoints ?? 0} Points
                      </div>
                    </div>
                    <span style={{ fontSize: '1.8rem' }}>🎁</span>
                  </div>

                  {/* Edit Display Name */}
                  <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', padding: '14px' }}>
                    <label style={{ fontSize: '0.8rem', color: '#fbbf24', fontWeight: 700, display: 'block', marginBottom: '6px' }}>
                      Your Full Name
                    </label>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <input
                        type="text"
                        placeholder="Enter your name to save in database"
                        value={editDisplayName}
                        onChange={(e) => setEditDisplayName(e.target.value)}
                        style={{
                          flex: 1,
                          padding: '8px 12px',
                          background: 'rgba(255,255,255,0.05)',
                          border: '1px solid rgba(255,255,255,0.1)',
                          borderRadius: '8px',
                          color: '#fff',
                          fontSize: '0.88rem',
                        }}
                      />
                      <button
                        onClick={handleUpdateProfileName}
                        style={{
                          padding: '0 16px',
                          background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                          color: '#000',
                          border: 'none',
                          borderRadius: '8px',
                          fontWeight: 800,
                          fontSize: '0.8rem',
                          cursor: 'pointer',
                        }}
                      >
                        Save
                      </button>
                    </div>
                    {!customerProfile?.displayName && (
                      <div style={{ fontSize: '0.70rem', color: '#94a3b8', marginTop: '6px' }}>
                        Your name is currently blank in the database. Enter your name and click Save to store it.
                      </div>
                    )}
                  </div>
                </>
              ) : (
                /* Guest Diner Card (Logged Out State) */
                <div
                  style={{
                    background: 'linear-gradient(135deg, rgba(255,255,255,0.05), rgba(255,255,255,0.02))',
                    border: '1px solid rgba(255,255,255,0.1)',
                    borderRadius: '16px',
                    padding: '22px 18px',
                    textAlign: 'center',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                    alignItems: 'center',
                  }}
                >
                  <div
                    style={{
                      width: '54px',
                      height: '54px',
                      borderRadius: '50%',
                      background: 'rgba(245,158,11,0.15)',
                      border: '1px solid rgba(245,158,11,0.3)',
                      color: '#fbbf24',
                      fontSize: '1.6rem',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    👤
                  </div>
                  <div>
                    <div style={{ fontWeight: 800, color: '#fff', fontSize: '1.1rem', marginBottom: '4px' }}>
                      Guest Diner
                    </div>
                    <p style={{ fontSize: '0.8rem', color: '#94a3b8', lineHeight: 1.4, margin: 0 }}>
                      You are currently signed out. Sign in with your mobile number to unlock loyalty perks, track orders, and redeem rewards.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIsProfileOpen(false);
                      openBottomAuthSheet('SIGNIN');
                    }}
                    style={{
                      width: '100%',
                      padding: '12px 16px',
                      background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                      color: '#000',
                      fontWeight: 800,
                      fontSize: '0.88rem',
                      borderRadius: '10px',
                      border: 'none',
                      cursor: 'pointer',
                      boxShadow: '0 4px 14px rgba(245,158,11,0.3)',
                      marginTop: '4px',
                    }}
                  >
                    Sign In with Mobile / WhatsApp 📲
                  </button>
                </div>
              )}

              {/* Table Orders Quick Access Card */}
              <OrderTrackerBanner
                variant="card"
                onViewOrders={() => {
                  setIsProfileOpen(false);
                  setOrdersViewMode('CURRENT');
                  setIsOrdersHistoryOpen(true);
                }}
                alwaysShow
              />

              {/* Previous Sessions Order History under Profile */}
              <div
                style={{
                  background: 'rgba(255,255,255,0.03)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '12px',
                  padding: '12px 14px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '10px',
                }}
              >
                <div>
                  <div style={{ fontSize: '0.86rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span>🕒</span>
                    <span>Order History (Previous Sessions)</span>
                  </div>
                  <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
                    {customerToken
                      ? `${pastSessionOrders.length} previous order${pastSessionOrders.length === 1 ? '' : 's'} saved to your account`
                      : 'Sign in to view past dining sessions & receipts'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setIsProfileOpen(false);
                    if (!customerToken) {
                      openBottomAuthSheet('SIGNIN');
                      showToast('Please sign in to view your previous order history.');
                      return;
                    }
                    setOrdersViewMode('PAST_HISTORY');
                    setIsOrdersHistoryOpen(true);
                  }}
                  style={{
                    background: 'rgba(245, 158, 11, 0.16)',
                    border: '1px solid rgba(245, 158, 11, 0.45)',
                    borderRadius: '8px',
                    color: '#fbbf24',
                    fontSize: '0.74rem',
                    fontWeight: 800,
                    padding: '6px 12px',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {customerToken ? 'View History →' : 'Sign In'}
                </button>
              </div>

              {/* Saved Table Diners & Dining Preferences (ONLY VISIBLE WHEN ENTITLED & SIGNED IN) */}
              {!isCustomerFeatureEnabled(outletConfig, 'SAVED_TASTE_PROFILES') ? null : customerToken ? (
                <div className="profile-diners-section">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ fontSize: '0.90rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>👥</span>
                        <span>Saved Table Diners</span>
                      </div>
                      <div style={{ fontSize: '0.70rem', color: '#94a3b8' }}>
                        Dining preferences applied per plate
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleStartCreateProfile()}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        background: 'rgba(245, 158, 11, 0.15)',
                        border: '1px solid rgba(245, 158, 11, 0.4)',
                        borderRadius: '8px',
                        color: '#fbbf24',
                        fontSize: '0.74rem',
                        fontWeight: 700,
                        padding: '5px 10px',
                        cursor: 'pointer',
                      }}
                    >
                      <span>＋</span>
                      <span>Add Diner</span>
                    </button>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {dinerProfiles.length === 0 ? (
                      <div
                        style={{
                          textAlign: 'center',
                          padding: '24px 12px',
                          background: 'rgba(255, 255, 255, 0.02)',
                          borderRadius: '10px',
                          border: '1px dashed rgba(255, 255, 255, 0.1)',
                        }}
                      >
                        <div style={{ fontSize: '1.4rem', marginBottom: '6px' }}>🍽️</div>
                        <div style={{ fontSize: '0.82rem', color: '#fff', fontWeight: 700, marginBottom: '4px' }}>
                          No table diners added yet
                        </div>
                        <p style={{ fontSize: '0.72rem', color: '#94a3b8', margin: 0 }}>
                          Click &ldquo;+ Add Diner&rdquo; above to save spice and dietary preferences for your table.
                        </p>
                      </div>
                    ) : (
                      dinerProfiles.map((p) => {
                        const prefs = p.preferences || {};
                        const isActiveProfile = activeProfileId === p.id;
                        const activeLabels = PREFERENCE_TAXONOMY.flatMap((meta) => {
                          const raw = prefs[meta.key];
                          if (!raw) return [];
                          if (Array.isArray(raw)) {
                            return raw.map((v) => meta.values.find((opt) => opt.value === v)?.label || v);
                          }
                          const lbl = meta.values.find((opt) => opt.value === raw)?.label || raw;
                          return [lbl];
                        });
                        return (
                          <div key={p.id} className="profile-diner-card">
                            <div className="profile-diner-card-header">
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span style={{ fontSize: '0.88rem', fontWeight: 800, color: '#fff' }}>
                                  {p.name}
                                </span>
                                {isActiveProfile && (
                                  <span style={{ fontSize: '0.66rem', color: '#38bdf8', fontWeight: 800 }}>
                                    ● ACTIVE AUTO-FILL
                                  </span>
                                )}
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isActiveProfile) {
                                      clearActiveProfile();
                                      showToast('Cleared active taste profile');
                                    } else {
                                      void selectActiveProfile(p.id, p.name);
                                      showToast(`Active taste profile set to ${p.name}`);
                                    }
                                  }}
                                  style={{
                                    background: isActiveProfile ? 'rgba(56, 189, 248, 0.2)' : 'rgba(255,255,255,0.06)',
                                    border: isActiveProfile ? '1px solid rgba(56, 189, 248, 0.5)' : '1px solid rgba(255,255,255,0.12)',
                                    borderRadius: '6px',
                                    color: isActiveProfile ? '#38bdf8' : '#cbd5e1',
                                    fontSize: '0.68rem',
                                    padding: '3px 8px',
                                    cursor: 'pointer',
                                    fontWeight: 700,
                                  }}
                                >
                                  {isActiveProfile ? '✓ Active' : 'Use Auto-Fill'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleStartEditProfile(p)}
                                  style={{
                                    background: 'rgba(255,255,255,0.06)',
                                    border: '1px solid rgba(255,255,255,0.12)',
                                    borderRadius: '6px',
                                    color: '#e2e8f0',
                                    fontSize: '0.68rem',
                                    padding: '3px 8px',
                                    cursor: 'pointer',
                                    fontWeight: 600,
                                  }}
                                >
                                  ✏️ Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteDinerProfile(p.id)}
                                  style={{
                                    background: 'rgba(239,68,68,0.1)',
                                    border: '1px solid rgba(239,68,68,0.2)',
                                    borderRadius: '6px',
                                    color: '#f87171',
                                    fontSize: '0.68rem',
                                    padding: '3px 8px',
                                    cursor: 'pointer',
                                  }}
                                >
                                  🗑️
                                </button>
                              </div>
                            </div>

                            {/* Canonical Taxonomy Preferences Summary Chips */}
                            <div className="profile-diner-tags">
                              {activeLabels.length > 0 ? (
                                activeLabels.slice(0, 6).map((lbl, idx) => (
                                  <span key={idx} className="profile-pref-chip gold">
                                    {lbl}
                                  </span>
                                ))
                              ) : (
                                <span className="profile-pref-chip cyan">
                                  No preferences pinned yet — tap Edit to customize
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : (
                /* When Logged Out: Locked Table Diners Notice */
                <div
                  style={{
                    background: 'rgba(255, 255, 255, 0.02)',
                    border: '1px dashed rgba(255, 255, 255, 0.12)',
                    borderRadius: '12px',
                    padding: '24px 16px',
                    textAlign: 'center',
                    marginTop: '8px',
                  }}
                >
                  <div style={{ fontSize: '2rem', marginBottom: '8px' }}>🔒</div>
                  <div style={{ fontSize: '0.94rem', fontWeight: 800, color: '#fff', marginBottom: '4px' }}>
                    Personal Diners Locked
                  </div>
                  <p style={{ fontSize: '0.78rem', color: '#94a3b8', lineHeight: 1.5, margin: '0 auto 16px', maxWidth: '280px' }}>
                    Sign in to save and manage your family and friends&apos; spice preferences, dietary requirements, and plate-level taste notes.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setIsProfileOpen(false);
                      openBottomAuthSheet('SIGNIN');
                    }}
                    style={{
                      background: 'rgba(245, 158, 11, 0.15)',
                      border: '1px solid rgba(245, 158, 11, 0.4)',
                      color: '#fbbf24',
                      padding: '8px 18px',
                      borderRadius: '8px',
                      fontSize: '0.80rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    Sign In to Unlock Diners 🔐
                  </button>
                </div>
              )}

              {/* Sign out (Only visible when signed in) */}
              {customerToken && (
                <button
                  type="button"
                  onClick={() => {
                    const currentCustId = customerId;
                    setCustomerToken(null);
                    setCustomerId(null);
                    setCustomerProfile(null);
                    setEditDisplayName('');
                    setDinerProfiles([]);
                    clearActiveProfile();
                    setSessionOrders([]);
                    void logoutCustomerRemote(activeOrgId || undefined);
                    localStorage.removeItem('dineflow_diner_profiles');
                    if (currentCustId) {
                      localStorage.removeItem(`dineflow_diner_profiles_${currentCustId}`);
                    }
                    showToast('Signed out successfully');
                  }}
                  style={{
                    color: '#ef4444',
                    fontSize: '0.85rem',
                    fontWeight: 700,
                    marginTop: 'auto',
                    padding: '12px',
                    background: 'rgba(239,68,68,0.1)',
                    border: '1px solid rgba(239,68,68,0.25)',
                    borderRadius: '8px',
                    cursor: 'pointer',
                  }}
                >
                  🚪 Sign Out
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Chef AI Chat Modal / Sheet (Always accessible from bottom-left circular button) */}
      {isAiOpen && isCustomerFeatureEnabled(outletConfig, 'CHEF_AI_ASSISTANT') && (
        <div className="filter-sheet-overlay" onClick={() => setIsAiOpen(false)}>
          <div
            className="filter-sheet-panel"
            onClick={(e) => e.stopPropagation()}
            style={{ maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}
          >
            <div className="filter-sheet-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '1.4rem' }}>👨‍🍳</span>
                <div>
                  <h3 style={{ fontSize: '1.05rem', fontWeight: 800, color: '#fff' }}>Chef AI Assistant</h3>
                  <span style={{ fontSize: '0.72rem', color: '#10b981' }}>
                    {selectedTable && selectedTable !== '--'
                      ? `● Online · Table ${selectedTable}`
                      : '● Online · Menu Assistant'}
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setAiSessionId(null);
                    setAiMessages([
                      {
                        role: 'assistant',
                        text: outletConfig?.outletName
                          ? `Namaste! I'm Chef AI at ${outletConfig.outletName}. 👨‍🍳 Looking for dish recommendations, spice customisations, or pairing ideas for your table?`
                          : "Namaste! I'm Chef AI. 👨‍🍳 Looking for dish recommendations, spice customisations, or pairing ideas for your table?",
                      },
                    ]);
                  }}
                  style={{
                    background: 'rgba(255,255,255,0.08)',
                    border: '1px solid rgba(255,255,255,0.14)',
                    color: '#cbd5e1',
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    padding: '4px 9px',
                    borderRadius: '999px',
                    cursor: 'pointer',
                  }}
                >
                  New Chat
                </button>
                <button onClick={() => setIsAiOpen(false)} style={{ color: '#94a3b8', fontSize: '1.1rem' }}>
                  ✕
                </button>
              </div>
            </div>

            {/* Quick Suggestion Chips */}
            <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', paddingBottom: '6px' }}>
              <button
                className="dietary-chip-btn"
                onClick={() => handleSendAiMessage('What are your top vegetarian specialties?')}
              >
                🌱 Top Veg Dishes
              </button>
              <button
                className="dietary-chip-btn"
                onClick={() => handleSendAiMessage('What pairs well with Butter Chicken?')}
              >
                🥘 Bread Pairings
              </button>
              <button
                className="dietary-chip-btn"
                onClick={() => handleSendAiMessage('What is mild and suitable for kids?')}
              >
                👶 Mild Dishes
              </button>
            </div>

            {/* Messages Body */}
            <div
              style={{
                flex: 1,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                padding: '10px 0',
                minHeight: '200px',
              }}
            >
              {aiMessages.map((msg, i) => (
                <div
                  key={i}
                  style={{
                    alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                    maxWidth: '85%',
                    padding: '10px 14px',
                    borderRadius: '12px',
                    fontSize: '0.85rem',
                    lineHeight: 1.4,
                    background:
                      msg.role === 'user'
                        ? 'linear-gradient(135deg, var(--accent-gold), var(--accent-gold-dark))'
                        : 'rgba(255,255,255,0.06)',
                    color: msg.role === 'user' ? '#000' : '#fff',
                    fontWeight: msg.role === 'user' ? 700 : 400,
                    whiteSpace: 'pre-line',
                  }}
                >
                  <div>{msg.text}</div>
                  {msg.proposedServiceCall && msg.serviceCallState !== 'DISMISSED' && (() => {
                    const isSeatedDineIn =
                      storeOrderType === 'DINE_IN' &&
                      isTableVerified &&
                      Boolean(activeSessionId) &&
                      Boolean(selectedTable) &&
                      selectedTable !== '--';
                    const proposal = msg.proposedServiceCall;
                    const cardLabel = formatChefAiServiceCallLabel(
                      proposal,
                      isSeatedDineIn ? dineInTableLabel : null,
                    );
                    return (
                      <div
                        data-testid="ai-service-call-card"
                        style={{
                          marginTop: '10px',
                          padding: '10px 12px',
                          borderRadius: '10px',
                          background: 'rgba(15, 23, 42, 0.78)',
                          border: '1px solid rgba(245, 158, 11, 0.35)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '8px',
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          <span style={{ fontSize: '0.72rem', color: '#fbbf24', fontWeight: 800 }}>
                            Table Service Request
                          </span>
                          <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#f8fafc' }}>
                            {cardLabel}
                          </span>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                            {proposal.reasons.map((r) => (
                              <span
                                key={r}
                                style={{
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  background: 'rgba(245, 158, 11, 0.16)',
                                  border: '1px solid rgba(245, 158, 11, 0.4)',
                                  color: '#fde68a',
                                }}
                              >
                                {getProposedServiceCallIcon(r)} {getProposedServiceCallLabel(r)}
                              </span>
                            ))}
                          </div>
                          {isSeatedDineIn && msg.serviceCallState !== 'SENT' ? (
                            <input
                              type="text"
                              data-testid="ai-service-call-note-input"
                              maxLength={160}
                              placeholder="Optional note for staff..."
                              value={msg.editedServiceNote ?? proposal.note ?? ''}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                setAiMessages((prev) =>
                                  prev.map((m, idx) =>
                                    idx === i ? { ...m, editedServiceNote: nextVal } : m,
                                  ),
                                );
                              }}
                              style={{
                                width: '100%',
                                padding: '6px 9px',
                                borderRadius: '8px',
                                background: 'rgba(0, 0, 0, 0.35)',
                                border: '1px solid rgba(255, 255, 255, 0.14)',
                                color: '#f8fafc',
                                fontSize: '0.74rem',
                                boxSizing: 'border-box',
                              }}
                            />
                          ) : (
                            (msg.editedServiceNote || proposal.note) && (
                              <span style={{ fontSize: '0.72rem', color: '#cbd5e1' }}>
                                “{msg.editedServiceNote || proposal.note}”
                              </span>
                            )
                          )}
                        </div>
                        {isSeatedDineIn ? (
                          msg.serviceCallState === 'SENT' ? (
                            <button
                              type="button"
                              data-testid="ai-service-call-manage-btn"
                              onClick={() => {
                                setIsAiOpen(false);
                                void fetchCustomerServiceCalls();
                                setIsTableServiceOpen(true);
                              }}
                              style={{
                                width: '100%',
                                padding: '7px 10px',
                                borderRadius: '8px',
                                background: 'rgba(16, 185, 129, 0.16)',
                                border: '1px solid rgba(16, 185, 129, 0.4)',
                                color: '#34d399',
                                fontSize: '0.76rem',
                                fontWeight: 800,
                                cursor: 'pointer',
                              }}
                            >
                              ✓ Request Sent · Tap to Manage
                            </button>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <button
                                type="button"
                                data-testid="ai-service-call-send-btn"
                                disabled={msg.serviceCallState === 'SENDING'}
                                onClick={() =>
                                  void handleConfirmAiServiceCall(
                                    i,
                                    proposal,
                                    msg.editedServiceNote ?? proposal.note,
                                  )
                                }
                                style={{
                                  flex: 1,
                                  padding: '7px 12px',
                                  borderRadius: '8px',
                                  border: 'none',
                                  background: 'linear-gradient(135deg, #f59e0b, #ea580c)',
                                  color: '#000',
                                  fontSize: '0.78rem',
                                  fontWeight: 800,
                                  cursor: msg.serviceCallState === 'SENDING' ? 'wait' : 'pointer',
                                }}
                              >
                                {msg.serviceCallState === 'SENDING' ? 'Sending...' : 'Send Request'}
                              </button>
                              <button
                                type="button"
                                data-testid="ai-service-call-dismiss-btn"
                                onClick={() =>
                                  setAiMessages((prev) =>
                                    prev.map((m, idx) =>
                                      idx === i ? { ...m, serviceCallState: 'DISMISSED' } : m,
                                    ),
                                  )
                                }
                                style={{
                                  padding: '7px 10px',
                                  borderRadius: '8px',
                                  background: 'transparent',
                                  border: 'none',
                                  color: '#94a3b8',
                                  fontSize: '0.74rem',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                }}
                              >
                                Dismiss
                              </button>
                            </div>
                          )
                        ) : (
                          <button
                            type="button"
                            data-testid="ai-service-call-select-table-btn"
                            onClick={() => {
                              setIsAiOpen(false);
                              openTopTableDrawer();
                            }}
                            style={{
                              width: '100%',
                              padding: '7px 12px',
                              borderRadius: '8px',
                              background: 'rgba(245, 158, 11, 0.16)',
                              border: '1px solid rgba(245, 158, 11, 0.45)',
                              color: '#fbbf24',
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              cursor: 'pointer',
                            }}
                          >
                            Select Table First
                          </button>
                        )}
                      </div>
                    );
                  })()}
                  {msg.proposedCartItems && msg.proposedCartItems.length > 0 && (
                    <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <span style={{ fontSize: '0.72rem', color: 'var(--accent-gold)', fontWeight: 700 }}>
                        Chef suggestions for your cart:
                      </span>
                      {msg.proposedCartItems.map((prop, idx) => {
                        const matched = menuItems.find(
                          (m) => m.id === prop.itemId || m.name.toLowerCase() === prop.name.toLowerCase(),
                        );
                        const cartQty = getItemCartQty(matched?.id || prop.itemId);

                        return (
                          <div
                            key={idx}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              background: 'rgba(0,0,0,0.3)',
                              padding: '8px 10px',
                              borderRadius: '8px',
                              border: '1px solid rgba(255,255,255,0.1)',
                              gap: '8px',
                            }}
                          >
                            <div style={{ flex: 1 }}>
                              <div style={{ fontWeight: 700, fontSize: '0.82rem' }}>{prop.name}</div>
                              <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                                ₹{(prop.pricePaise / 100).toFixed(0)} {prop.quantity > 1 ? `· Qty: ${prop.quantity}` : ''}
                              </div>
                              {prop.notes && (
                                <div
                                  style={{
                                    display: 'inline-block',
                                    marginTop: '3px',
                                    fontSize: '0.70rem',
                                    color: '#fbbf24',
                                    background: 'rgba(245, 158, 11, 0.15)',
                                    border: '1px solid rgba(245, 158, 11, 0.3)',
                                    borderRadius: '4px',
                                    padding: '1px 6px',
                                    fontWeight: 600,
                                  }}
                                >
                                  📝 {prop.notes}
                                </div>
                              )}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              {cartQty > 0 ? (
                                <div className="menu-stepper-wrap" style={{ transform: 'scale(0.85)', margin: 0 }}>
                                  <button onClick={(e) => handleQuickDecrement(matched?.id || prop.itemId, e)}>
                                    −
                                  </button>
                                  <span>{cartQty}</span>
                                  <button
                                    onClick={(e) => {
                                      if (matched) handleQuickAdd(matched, e);
                                      else handleAddProposedItemToCart(prop);
                                    }}
                                  >
                                    +
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleAddProposedItemToCart(prop)}
                                  style={{
                                    background: 'var(--accent-gold)',
                                    color: '#000',
                                    border: 'none',
                                    padding: '5px 12px',
                                    borderRadius: '6px',
                                    fontSize: '0.75rem',
                                    fontWeight: 800,
                                    cursor: 'pointer',
                                    boxShadow: '0 2px 8px rgba(245, 158, 11, 0.3)',
                                  }}
                                >
                                  + Add
                                </button>
                              )}
                              {matched && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenAccordion(matched)}
                                  style={{
                                    background: 'rgba(255, 255, 255, 0.08)',
                                    color: '#cbd5e1',
                                    border: '1px solid rgba(255, 255, 255, 0.16)',
                                    padding: '5px 8px',
                                    borderRadius: '6px',
                                    fontSize: '0.72rem',
                                    fontWeight: 700,
                                    cursor: 'pointer',
                                    whiteSpace: 'nowrap',
                                  }}
                                  title="Customize spice, portion & modifiers"
                                >
                                  ⚙️ Customize
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
              {aiLoading && (
                <div style={{ alignSelf: 'flex-start', color: '#94a3b8', fontSize: '0.8rem' }}>
                  👨‍🍳 Chef AI is thinking...
                </div>
              )}
              <div ref={aiMessagesEndRef} />
            </div>

            {/* Input Row */}
            <div style={{ display: 'flex', gap: '8px', paddingTop: '8px' }}>
              <input
                type="text"
                placeholder="Ask Chef AI anything..."
                value={aiInput}
                onChange={(e) => setAiInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSendAiMessage()}
                style={{
                  flex: 1,
                  padding: '10px 14px',
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid rgba(255,255,255,0.12)',
                  borderRadius: '999px',
                  color: '#fff',
                  fontSize: '0.86rem',
                }}
              />
              <button
                onClick={() => handleSendAiMessage()}
                style={{
                  background: 'var(--accent-gold)',
                  color: '#000',
                  padding: '0 16px',
                  borderRadius: '999px',
                  fontWeight: 800,
                  fontSize: '0.9rem',
                }}
              >
                Send
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Subtle Plate Naming & Saved Profiles Popover / Modal ── */}
      {plateNamingTarget && (
        <div
          className="plate-naming-modal-backdrop"
          onClick={() => setPlateNamingTarget(null)}
        >
          <div
            className="plate-naming-modal-panel"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <div>
                <h3 style={{ fontSize: '1.05rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>✏️</span>
                  <span>Assign Diner or Rename Plate</span>
                </h3>
                <p style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '2px' }}>
                  Choose a saved profile or type a custom name for this plate
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPlateNamingTarget(null)}
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: 'none',
                  color: '#94a3b8',
                  width: '28px',
                  height: '28px',
                  borderRadius: '50%',
                  fontSize: '0.85rem',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                ✕
              </button>
            </div>

            {/* Editable Text Input (Opens mobile keyboard immediately) */}
            <div style={{ marginBottom: '16px' }}>
              <label style={{ display: 'block', fontSize: '0.72rem', color: '#cbd5e1', fontWeight: 600, marginBottom: '6px' }}>
                Plate Name / Diner Name:
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  autoFocus
                  className="plate-naming-input"
                  placeholder="e.g. Rahul, Mom's Plate, Priya, Baby Plate..."
                  value={plateNameInput}
                  onChange={(e) => setPlateNameInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSaveCustomPlateName()}
                />
                <button
                  type="button"
                  onClick={handleSaveCustomPlateName}
                  style={{
                    flexShrink: 0,
                    padding: '8px 14px',
                    borderRadius: '8px',
                    background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                    color: '#000',
                    fontSize: '0.80rem',
                    fontWeight: 800,
                    border: 'none',
                    cursor: 'pointer',
                  }}
                >
                  Set Name
                </button>
              </div>
            </div>

            {/* Guest Mode Notice vs Saved Profiles */}
            {!customerToken ? (
              <div
                style={{
                  padding: '12px 14px',
                  background: 'rgba(255, 255, 255, 0.03)',
                  border: '1px dashed rgba(255, 255, 255, 0.12)',
                  borderRadius: '8px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  marginBottom: '14px',
                }}
              >
                <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                  <span style={{ color: '#fff', fontWeight: 600 }}>Guest Mode:</span> Sign in to auto-apply saved diners &amp; taste preferences per plate.
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPlateNamingTarget(null);
                    openBottomAuthSheet('SIGNIN');
                  }}
                  style={{
                    flexShrink: 0,
                    background: 'rgba(245, 158, 11, 0.15)',
                    border: '1px solid rgba(245, 158, 11, 0.35)',
                    color: '#fbbf24',
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    padding: '5px 10px',
                    borderRadius: '6px',
                    cursor: 'pointer',
                  }}
                >
                  Sign In 📲
                </button>
              </div>
            ) : dinerProfiles.length > 0 ? (
              <div style={{ marginBottom: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '0.74rem', color: '#fbbf24', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Saved Diner Profiles:
                  </span>
                  <span style={{ fontSize: '0.68rem', color: '#64748b' }}>
                    Tap profile to auto-apply
                  </span>
                </div>

                <div className="saved-profiles-grid">
                  {dinerProfiles.map((prof) => {
                    const prefs = prof.preferences || {};
                    const summaryParts = PREFERENCE_TAXONOMY.slice(0, 4).flatMap((meta) => {
                      const val = prefs[meta.key];
                      if (!val || Array.isArray(val)) return [];
                      const lbl = meta.values.find((opt) => opt.value === val)?.label || val;
                      return [lbl];
                    });

                    return (
                      <div
                        key={prof.id}
                        className="saved-profile-card"
                        onClick={() => {
                          void selectActiveProfile(prof.id, prof.name);
                          setPlateNamingTarget(null);
                          showToast(`Activated taste profile: ${prof.name}`);
                        }}
                      >
                        <div className="saved-profile-meta">
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontSize: '0.84rem', fontWeight: 800, color: '#fff' }}>
                              {prof.name}
                            </span>
                          </div>
                          <button
                            type="button"
                            title="Edit full preferences"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleStartEditProfile(prof);
                            }}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: '#fbbf24',
                              fontSize: '0.72rem',
                              cursor: 'pointer',
                              padding: '2px 4px',
                            }}
                          >
                            ✏️
                          </button>
                        </div>

                        <div className="saved-profile-taste-summary" style={{ color: '#fbbf24' }}>
                          {summaryParts.length > 0 ? summaryParts.join(' · ') : 'Tap to activate'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Add or Edit Full Preferences Button (Only visible for authenticated user) */}
            {customerToken && (
              <div style={{ marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => handleStartCreateProfile(plateNameInput || '')}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: '8px',
                    background: 'rgba(245, 158, 11, 0.1)',
                    border: '1px dashed rgba(245, 158, 11, 0.4)',
                    color: '#fbbf24',
                    fontSize: '0.76rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                  }}
                >
                  <span>＋</span>
                  <span>Add New Diner Profile with Full Restaurant Preferences</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Comprehensive Diner Preference Editor Modal (Accessible anytime) ── */}
      {editingDinerProfile && (
        <div className="pref-editor-backdrop" onClick={() => setEditingDinerProfile(null)}>
          <div className="pref-editor-panel" onClick={(e) => e.stopPropagation()}>
            {/* Header */}
            <div className="pref-editor-header">
              <div>
                <h3 style={{ fontSize: '1.05rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>{isNewDinerProfile ? '👥' : '✏️'}</span>
                  <span>{isNewDinerProfile ? 'Add Saved Diner Profile' : 'Edit Dining Preferences'}</span>
                </h3>
                <p style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
                  Configures food, drinks & dessert preferences for {editorName || 'this diner'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingDinerProfile(null)}
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: 'none',
                  color: '#94a3b8',
                  width: '30px',
                  height: '30px',
                  borderRadius: '50%',
                  fontSize: '0.9rem',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                ✕
              </button>
            </div>

            {/* Body */}
            <div className="pref-editor-body">
              {/* Diner Name */}
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', color: '#cbd5e1', fontWeight: 700, marginBottom: '6px' }}>
                  Diner Name / Nickname:
                </label>
                <input
                  type="text"
                  className="plate-naming-input"
                  placeholder="e.g. Rahul, Priya, Mom, Dad..."
                  value={editorName}
                  onChange={(e) => setEditorName(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>

              {/* All 16 Canonical PREFERENCE_TAXONOMY Controls from @dineflow/contracts */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {PREFERENCE_TAXONOMY.map((meta) => {
                  const isMulti = meta.key === PreferenceKey.ALLERGEN_AVOID;
                  const curVal = editorPreferences[meta.key];
                  return (
                    <div
                      key={meta.key}
                      style={{
                        background: 'rgba(255,255,255,0.02)',
                        padding: '10px 12px',
                        borderRadius: '10px',
                        border: '1px solid rgba(255,255,255,0.06)',
                      }}
                    >
                      <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '6px' }}>
                        {meta.label}
                        {isMulti ? ' (Select all to avoid)' : ''}
                      </label>
                      <div className="pref-pill-group">
                        {meta.values.map((opt) => {
                          const isSelected = isMulti
                            ? Array.isArray(curVal) && curVal.includes(opt.value)
                            : curVal === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              className={`pref-pill-btn ${isSelected ? 'active' : ''}`}
                              onClick={() => {
                                setEditorPreferences((prev) => {
                                  const next = { ...prev };
                                  if (isMulti) {
                                    const arr = Array.isArray(next[meta.key]) ? [...(next[meta.key] as string[])] : [];
                                    if (arr.includes(opt.value)) {
                                      const filtered = arr.filter((v) => v !== opt.value);
                                      if (filtered.length === 0) delete next[meta.key];
                                      else next[meta.key] = filtered;
                                    } else {
                                      next[meta.key] = [...arr, opt.value];
                                    }
                                  } else {
                                    if (next[meta.key] === opt.value) {
                                      delete next[meta.key];
                                    } else {
                                      next[meta.key] = opt.value;
                                    }
                                  }
                                  return next;
                                });
                              }}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Special Instructions Note */}
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', color: '#cbd5e1', fontWeight: 700, marginBottom: '6px' }}>
                  Custom Kitchen Notes (Optional):
                </label>
                <input
                  type="text"
                  placeholder="e.g. Less salt, sensitive to gluten, well-cooked chicken..."
                  value={editorNotes}
                  onChange={(e) => setEditorNotes(e.target.value)}
                  className="plate-naming-input"
                  style={{ width: '100%' }}
                />
              </div>
            </div>

            {/* Footer */}
            <div
              style={{
                padding: '14px 20px',
                borderTop: '1px solid rgba(255,255,255,0.08)',
                background: 'rgba(255,255,255,0.02)',
                display: 'flex',
                justifyContent: 'flex-end',
                gap: '10px',
              }}
            >
              <button
                type="button"
                onClick={() => setEditingDinerProfile(null)}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid rgba(255,255,255,0.12)',
                  color: '#cbd5e1',
                  fontSize: '0.80rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveProfileForm}
                style={{
                  padding: '8px 20px',
                  borderRadius: '8px',
                  background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                  color: '#000',
                  fontSize: '0.82rem',
                  fontWeight: 800,
                  border: 'none',
                  cursor: 'pointer',
                  boxShadow: '0 4px 12px rgba(245, 158, 11, 0.3)',
                }}
              >
                💾 Save Preferences
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          EXTRACTED GLOBAL MODALS & DRAWERS (ZUSTAND STORE-DRIVEN)
          ══════════════════════════════════════════════════════════════════════ */}
      {/* 1. Slide-Out Cart Drawer */}
      <CartDrawer
        onPlaceOrder={(tbl) => void handlePlaceOrder(tbl)}
        isPlacingOrder={isPlacingOrder}
        onViewOrders={() => setIsOrdersHistoryOpen(true)}
        flattenedPlatesCount={flattenedPlates.length}
        onBrowseMenu={() => setCurrentView('menu')}
        onOpenAvailableCoupons={() => setIsAvailableCouponsOpen(true)}
        outletTables={outletTables}
        outletTablesLoaded={outletTablesLoaded}
        outletConfig={outletConfig}
        showToast={showToast}
        onApplyCoupon={handleApplyCoupon}
        onEditCartLine={(line, focusedComponentId) => {
          setEditingCartContext({
            cartLineId: line.cartLineId,
            focusedComponentId: focusedComponentId ?? null,
          });
          setActiveCustomizingItem(line.item);
          setIsCartOpen(false);
        }}
      />

      {/* 2. Interactive MenuItem Customizer Modal */}
      <ItemCustomizerModal
        item={activeCustomizingItem}
        isOpen={Boolean(activeCustomizingItem)}
        editingCartLineId={editingCartContext?.cartLineId ?? null}
        initialFocusedComponentId={editingCartContext?.focusedComponentId ?? null}
        onClose={() => {
          setActiveCustomizingItem(null);
          setEditingCartContext(null);
          setExpandedAccordionItemId(null);
        }}
        showToast={showToast}
        onFlyToCart={triggerFlyToCart}
        isWishlisted={activeCustomizingItem ? wishlist.has(activeCustomizingItem.id) : false}
        onToggleWishlist={(e) => {
          if (activeCustomizingItem) toggleWishlist(activeCustomizingItem.id, e);
        }}
        dinerProfiles={
          isCustomerFeatureEnabled(outletConfig, 'SAVED_TASTE_PROFILES') ? dinerProfiles : []
        }
      />

      {/* 3. Dine-In Payment Settlement Modal */}
      <DineInCheckoutModal
        onPaymentSuccess={async (_paymentId, _totalPaise, meta) => {
          pendingCheckoutOrderRef.current = null;
          try {
            localStorage.removeItem('dineflow_customer_cart_v2');
          } catch {}
          const targetSessionId =
            meta?.sessionId ||
            useOrderStore.getState().activeSessionId ||
            loadGuestSession()?.sessionId ||
            '';
          if (meta?.orderId) {
            setSessionOrders((prev) =>
              prev.map((o) =>
                o.id === meta.orderId
                  ? {
                      ...o,
                      status: o.status === 'PENDING' ? 'CONFIRMED' : o.status,
                      payment_status: 'PAID',
                      payment_method: 'UPI',
                    }
                  : o,
              ),
            );
          }
          await fetchSessionOrders(targetSessionId);
          if (meta?.orderId) {
            setSessionOrders((prev) =>
              prev.map((o) =>
                o.id === meta.orderId && o.payment_status !== 'PAID'
                  ? {
                      ...o,
                      status: o.status === 'PENDING' ? 'CONFIRMED' : o.status,
                      payment_status: 'PAID',
                      payment_method: 'UPI',
                    }
                  : o,
              ),
            );
          }
          setOrdersViewMode('CURRENT');
          setIsOrdersHistoryOpen(true);
          showToast('Payment confirmed! Kitchen is preparing your dishes 🍳');
        }}
        onPaymentInitiate={handleInitiatePayment}
        onSwitchToCash={async () => {
          showToast('Pay Cash at Counter / Pay Later is coming soon — please complete UPI online payment.');
        }}
        onPostponePayment={() => {
          setSessionOrders((prev) =>
            prev.filter(
              (o) =>
                o.payment_status === 'PAID' ||
                o.payment_method === 'CASH_APPROVED' ||
                (o.payment_status === 'POSTPAID_OPEN' && (!o.order_type || o.order_type === 'DINE_IN')),
            ),
          );
          showToast(
            outletConfig?.billingMode === 'PAY_AT_END'
              ? 'Payment postponed — your open table bill remains active.'
              : 'Payment not completed — your order was NOT sent to the kitchen. Items remain saved in your cart.',
          );
        }}
        showToast={showToast}
      />

      {/* 4. Active Table Orders History Drawer & Settlement */}
      <OrdersHistoryView
        isOpen={isOrdersHistoryOpen}
        onClose={() => {
          setIsOrdersHistoryOpen(false);
          setOrdersViewMode('CURRENT');
        }}
        sessionOrders={currentSessionOrders}
        pastOrders={pastSessionOrders}
        flattenedPlates={flattenedPlates}
        menuItems={menuItems}
        selectedTable={activeTables.length > 1 ? activeTables.map((t) => t.tableNumber).filter(Boolean).join(' + ') : selectedTable}
        billingMode={outletConfig?.billingMode ?? 'PAY_UPFRONT'}
        isCustomerAuthenticated={Boolean(customerToken)}
        initialViewMode={ordersViewMode}
        onPayOpenTableBill={handlePayOpenTableBill}
        onRequestTableBill={handleRequestTableBill}
        isPayingOpenBill={isPayingOpenBill}
        isRequestingBill={isRequestingBill}
        onRequireLogin={() => {
          setIsOrdersHistoryOpen(false);
          openBottomAuthSheet('SIGNIN');
          showToast('Please sign in to view previous sessions order history.');
        }}
        onRefreshOrders={async () => {
          if (activeSessionId) {
            await fetchSessionOrders(activeSessionId);
          }
        }}
        onOpenTableService={() => {
          setIsOrdersHistoryOpen(false);
          void fetchCustomerServiceCalls();
          setIsTableServiceOpen(true);
        }}
        activeServiceCallCount={activeServiceCallCount}
        onCallWaiter={async (input: WaiterCallInput | string) => {
          await handleCreateServiceCall(input);
        }}
        onReviewOrder={(order) => openReviewModal(order)}
        onOrderMore={() => setIsOrdersHistoryOpen(false)}
        outletTables={outletTables}
        releasedHoldPlateKeys={releasedHoldPlateKeys}
        onReleaseHold={handleReleaseHold}
        onMoveOrderPlateTable={handleMoveOrderPlateTable}
      />

      {/* 4b. Unified Table Concierge Service Sheet */}
      <TableServiceSheet
        isOpen={isTableServiceOpen}
        onClose={() => setIsTableServiceOpen(false)}
        tableLabel={dineInTableLabel}
        serviceCalls={serviceCalls}
        isLoading={serviceCallsLoading}
        cancellingCallId={cancellingCallId}
        recallingCallId={recallingCallId}
        onSendRequest={async (input) => {
          await handleCreateServiceCall(input);
        }}
        onCancelCall={handleCancelServiceCall}
        onRecallCall={handleRecallServiceCall}
      />

      {/* 5. Smart Kitchen Serve-Later Auto-Prompt Dialog */}
      <ServeLaterPromptModal
        isOpen={activeServeLaterOrder !== null || serveLaterPrompt !== null}
        order={activeServeLaterOrder}
        onClose={() => {
          setServeLaterModalDismissed(true);
          setServeLaterPrompt(null);
        }}
        showToast={showToast}
        onRefreshOrders={async () => {
          if (activeSessionId) {
            await fetchSessionOrders(activeSessionId);
          }
        }}
      />

      {/* 6. Customer Authentication & Profile Modal */}
      <CustomerAuthModal
        onAuthSuccess={applyAuthenticatedCustomer}
      />

      {/* 7. Omnichannel Booking Flow Modal (Pre-Book / Takeaway / Dine-In) */}
      <BookingFlowModal
        isOpen={isBookingModalOpen}
        onClose={() => setIsBookingModalOpen(false)}
        outletId={activeOutletId}
        outletConfig={outletConfig}
        showToast={showToast}
        onNavigateMenu={() => setCurrentView('menu')}
        outletTables={outletTables}
        outletTablesLoaded={outletTablesLoaded}
        onLoadTables={loadOutletTablesForTenant}
        activeSlug={activeSlug}
        onTableConfirmed={(session) => {
          void fetchSessionOrders(session.sessionId);
        }}
      />
    </div>
  );
}
