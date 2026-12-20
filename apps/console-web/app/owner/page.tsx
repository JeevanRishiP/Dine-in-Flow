'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { FeatureKey } from '@dineflow/contracts';
import { useEntitlements } from '../lib/entitlements';
import {
  getBranchData,
  formatPaise,
  formatOrderDateTime,
  type Outlet,
  type Order,
  type Table,
  type MenuItem,
  type MenuCategory,
  type Invoice,
  type Payment,
  type Coupon,
  type FeedbackReview,
  type StaffMember,
  type KitchenStation,
  getStoredOutlets,
  getStoredStaff,
  getLoggedInUser,
} from '../lib/restaurant-db';
import {
  getConsoleAuthState,
  loginStaffRemote,
  verifyStaffMfaRemote,
  logoutStaffRemote,
  consoleAuthFetch,
  ensureValidConsoleSession,
  startConsoleSessionKeepAlive,
  fetchConsoleStaffDirectory,
  createConsoleStaffMember,
  updateConsoleStaffMember,
  deactivateConsoleStaffMember,
} from '../lib/auth-client';
import MenuCatalogManager from '../components/MenuCatalogManager';
import { RedFlagAlertsPanel } from '../../components/owner/RedFlagAlertsPanel';
import { PrinterBridgeSettingsCard } from '../../components/owner/PrinterBridgeSettingsCard';
import { ShiftCloseoutPanel } from '../../components/staff/pos/ShiftCloseoutPanel';
import { OrderContextModal } from '../../components/staff/kds/OrderContextModal';
import { scheduleUndoableAction } from '../lib/undo-queue';
import {
  buildCreateCouponPayload,
  mapApiCouponToUi,
  mapApiDiningSection,
  type DiningSection,
} from '../lib/owner-helpers';

export type OwnerScreen =
  | 'DASHBOARD'
  | 'ORDERS'
  | 'MENU'
  | 'TABLES'
  | 'PAYMENTS'
  | 'LOYALTY'
  | 'FEEDBACK'
  | 'STAFF'
  | 'SETTINGS';

export default function OwnerWebApp() {
  // Prevent SSR/CSR hydration mismatches caused by sessionStorage/localStorage reads
  const [hasMounted, setHasMounted] = useState(false);

  // Server-backed JWT & Pre-MFA TOTP State
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [orgSlug, setOrgSlug] = useState(
    () => process.env['NEXT_PUBLIC_DEFAULT_ORG_SLUG'] || '',
  );
  const [showOrgSlug, setShowOrgSlug] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showOwnerPass, setShowOwnerPass] = useState(false);
  const [preMfaToken, setPreMfaToken] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [loginStep, setLoginStep] = useState<'CREDENTIALS' | 'TOTP'>('CREDENTIALS');
  const [loginError, setLoginError] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  // Toast Notification
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const {
    entitlements: ownerEntitlements,
    loaded: entitlementsLoaded,
    hasFeature,
    refresh: refreshEntitlements,
  } = useEntitlements(isAuthenticated);
  const [savingBillingMode, setSavingBillingMode] = useState(false);
  const [savingPrebookFireMode, setSavingPrebookFireMode] = useState(false);
  const [savingTableSharingMode, setSavingTableSharingMode] = useState(false);
  const [savingKitchenServePermission, setSavingKitchenServePermission] = useState(false);
  const [attentionThresholdInput, setAttentionThresholdInput] = useState<string>('');
  const [billThresholdInput, setBillThresholdInput] = useState<string>('');
  const [savingThresholds, setSavingThresholds] = useState(false);

  // Indian GST Regime & Counter POS UPI Settings (Phase 4)
  const [outletGstRegime, setOutletGstRegime] = useState<'REGULAR' | 'COMPOSITION' | 'UNREGISTERED'>('REGULAR');
  const [outletGstMode, setOutletGstMode] = useState<'EXCLUSIVE' | 'INCLUSIVE'>('EXCLUSIVE');
  const [outletGstRateBps, setOutletGstRateBps] = useState<string>('500');
  const [outletGstinInput, setOutletGstinInput] = useState<string>('');
  const [outletFssaiInput, setOutletFssaiInput] = useState<string>('');
  const [outletUpiVpaInput, setOutletUpiVpaInput] = useState<string>('');
  const [outletUpiMerchantInput, setOutletUpiMerchantInput] = useState<string>('');
  const [savingOutletTax, setSavingOutletTax] = useState(false);

  // Operational Red-Flag Summary & Custom Outlet Thresholds (Phase 3)
  const [redFlagSummary, setRedFlagSummary] = useState<{
    openCriticalCount: number;
    openWarningCount: number;
  }>({ openCriticalCount: 0, openWarningCount: 0 });
  const handleRedFlagSummaryChange = React.useCallback(
    (next: { openCriticalCount: number; openWarningCount: number }) => {
      setRedFlagSummary((prev) =>
        prev.openCriticalCount === next.openCriticalCount &&
        prev.openWarningCount === next.openWarningCount
          ? prev
          : next,
      );
    },
    [],
  );
  const [alertThresholdsRefreshCounter, setAlertThresholdsRefreshCounter] = useState(0);
  const [unstartedKotInput, setUnstartedKotInput] = useState<string>('');
  const [prepSlaPctInput, setPrepSlaPctInput] = useState<string>('');
  const [voidSpikeCountInput, setVoidSpikeCountInput] = useState<string>('');
  const [voidSpikeValueRupeesInput, setVoidSpikeValueRupeesInput] = useState<string>('');
  const [alertProlongedOccupancyInput, setAlertProlongedOccupancyInput] = useState<string>('');
  const [alertUnclosedBillInput, setAlertUnclosedBillInput] = useState<string>('');
  const [savingAlertThresholds, setSavingAlertThresholds] = useState(false);
  const [loadingAlertThresholds, setLoadingAlertThresholds] = useState(false);

  // Persistent Top Bar Shell State: Dynamic Stored Outlets (hydrated after mount)
  const [outletsList, setOutletsList] = useState<Outlet[]>([]);
  const [selectedOutletId, setSelectedOutletId] = useState<string>('');

  // Sync auth & stored outlets after client mount; keep open tab authenticated via rotating refresh tokens
  useEffect(() => {
    const state = getConsoleAuthState();
    const isOwner = Boolean(state && state.user.role === 'OWNER');
    setIsAuthenticated(isOwner);
    const storedOutlets = getStoredOutlets();
    setOutletsList(storedOutlets);
    setSelectedOutletId((prev) => prev || (storedOutlets[0]?.id ?? ''));
    setHasMounted(true);

    if (!isOwner) return;

    const stopKeepAlive = startConsoleSessionKeepAlive(() => {
      setIsAuthenticated(false);
    });

    void ensureValidConsoleSession().then((valid) => {
      if (!valid || valid.user.role !== 'OWNER') {
        setIsAuthenticated(false);
      }
    });

    return () => {
      stopKeepAlive();
    };
  }, []);
  const fallbackOutlet: Outlet = {
    id: selectedOutletId || '',
    orgId: '',
    name: 'Main Flagship',
    shortName: 'Flagship',
    address: 'Bengaluru, India',
    timezone: 'Asia/Kolkata',
    isActive: true,
  };
  const currentOutlet = outletsList.find((o) => o.id === selectedOutletId) ?? outletsList[0] ?? fallbackOutlet;

  useEffect(() => {
    setAttentionThresholdInput(
      currentOutlet.attentionThresholdMinutes !== undefined
        ? String(currentOutlet.attentionThresholdMinutes)
        : '',
    );
    setBillThresholdInput(
      currentOutlet.billAttentionThresholdMinutes !== undefined
        ? String(currentOutlet.billAttentionThresholdMinutes)
        : '',
    );
    setOutletGstRegime(currentOutlet.gstRegime || 'REGULAR');
    setOutletGstMode(currentOutlet.gstMode || 'EXCLUSIVE');
    setOutletGstRateBps(String(currentOutlet.defaultGstRateBps ?? 500));
    setOutletGstinInput(currentOutlet.gstin ?? '');
    setOutletFssaiInput(currentOutlet.fssaiNumber ?? '');
    setOutletUpiVpaInput(currentOutlet.upiVpa ?? '');
    setOutletUpiMerchantInput(currentOutlet.upiMerchantName ?? '');
  }, [
    currentOutlet.id,
    currentOutlet.attentionThresholdMinutes,
    currentOutlet.billAttentionThresholdMinutes,
    currentOutlet.gstRegime,
    currentOutlet.gstMode,
    currentOutlet.defaultGstRateBps,
    currentOutlet.gstin,
    currentOutlet.fssaiNumber,
    currentOutlet.upiVpa,
    currentOutlet.upiMerchantName,
  ]);
  const [dateRange, setDateRange] = useState<'TODAY' | 'YESTERDAY' | 'WEEK' | 'MONTH'>('TODAY');
  const [activeScreen, setActiveScreen] = useState<OwnerScreen>('DASHBOARD');

  // Hotel Creation Modal State
  const [showAddHotelModal, setShowAddHotelModal] = useState(false);
  const [hotelName, setHotelName] = useState('');
  const [hotelShortName, setHotelShortName] = useState('');
  const [hotelAddress, setHotelAddress] = useState('');
  const [hotelPhone, setHotelPhone] = useState('');

  // Chart view toggles (Dashboard)
  const [chartMetric, setChartMetric] = useState<'REVENUE' | 'ORDERS' | 'AOV'>('REVENUE');
  const [chartViewMode, setChartViewMode] = useState<'HOURLY' | 'DAILY'>('HOURLY');

  // Orders Filter State (Screen 2)
  const [orderSearch, setOrderSearch] = useState('');
  const [orderStatusFilter, setOrderStatusFilter] = useState<'ALL' | 'BILLED' | 'ACTIVE' | 'CANCELLED'>('ALL');
  const [selectedOrderDrawer, setSelectedOrderDrawer] = useState<Order | null>(null);

  // Menu State (Screen 3 fallback data for overview analytics)
  const currentBranchData = getBranchData(selectedOutletId);
  const [categories, setCategories] = useState<MenuCategory[]>(currentBranchData.categories);
  const [menuItems, setMenuItems] = useState<MenuItem[]>(currentBranchData.menuItems);
  const [selectedCategoryName, setSelectedCategoryName] = useState<string>('Main Course');

  // Tables, Dining Sections & QR State (Screen 4 — backed by PostgreSQL)
  const [tablesList, setTablesList] = useState<Table[]>([]);
  const [tablesLoading, setTablesLoading] = useState(false);
  const [diningSections, setDiningSections] = useState<DiningSection[]>([]);
  const [sectionsLoading, setSectionsLoading] = useState(false);
  const [kitchenStations, setKitchenStations] = useState<KitchenStation[]>([]);
  const [stationsLoading, setStationsLoading] = useState(false);
  const [newStationName, setNewStationName] = useState('');
  const [newStationCode, setNewStationCode] = useState('');
  const [newStationColor, setNewStationColor] = useState('#38bdf8');
  const [newStationSortOrder, setNewStationSortOrder] = useState('0');
  const [editingStationId, setEditingStationId] = useState<string | null>(null);
  const [editingStationDraft, setEditingStationDraft] = useState<{
    name: string;
    code: string;
    colorHex: string;
    sortOrder: string;
    isActive: boolean;
  }>({ name: '', code: '', colorHex: '#38bdf8', sortOrder: '0', isActive: true });
  const [savingStation, setSavingStation] = useState(false);
  const [newSectionName, setNewSectionName] = useState('');
  const [editingSectionId, setEditingSectionId] = useState<string | null>(null);
  const [editingSectionName, setEditingSectionName] = useState('');
  const [showAddTableModal, setShowAddTableModal] = useState(false);
  const [newTableNumber, setNewTableNumber] = useState('');
  const [newTableCapacity, setNewTableCapacity] = useState('4');
  const [newTableSection, setNewTableSection] = useState('');
  const [customTableSection, setCustomTableSection] = useState('');
  const [showQrSheetModal, setShowQrSheetModal] = useState(false);
  const [qrModalTable, setQrModalTable] = useState<Table | null>(null);
  const [qrModalData, setQrModalData] = useState<{
    table: Table;
    scanUrl: string;
    token: string;
  } | null>(null);

  // Payments & Invoices Tab (Screen 5 — backed by PostgreSQL)
  const [paymentsList, setPaymentsList] = useState<Payment[]>([]);
  const [invoicesList, setInvoicesList] = useState<Invoice[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [paymentsSubTab, setPaymentsSubTab] = useState<'PAYMENTS' | 'INVOICES' | 'REFUND_FLAGS' | 'Z_REPORTS'>('PAYMENTS');
  const [selectedInvoiceModal, setSelectedInvoiceModal] = useState<Invoice | null>(null);
  const [reconciliationFlags, setReconciliationFlags] = useState<Array<{
    id: string;
    org_id: string;
    outlet_id: string;
    order_id: string;
    payment_id: string;
    reason: string;
    amount_paise: number;
    status: 'NEEDS_REFUND' | 'RESOLVED';
    created_at: string;
    resolved_at?: string | null;
    resolved_by_staff_id?: string | null;
  }>>([]);
  const [loadingFlags, setLoadingFlags] = useState(false);
  const [resolvingFlagId, setResolvingFlagId] = useState<string | null>(null);

  // Loyalty & Coupons (Screen 6 — backed by PostgreSQL)
  const [couponsList, setCouponsList] = useState<Coupon[]>([]);
  const [couponsLoading, setCouponsLoading] = useState(false);
  const [showCreateCouponModal, setShowCreateCouponModal] = useState(false);
  const [couponCode, setCouponCode] = useState('');
  const [couponType, setCouponType] = useState<'FLAT' | 'PERCENTAGE'>('PERCENTAGE');
  const [couponValueInput, setCouponValueInput] = useState('15');
  const [couponMinSpendRupees, setCouponMinSpendRupees] = useState('500');
  const [couponMaxCapRupees, setCouponMaxCapRupees] = useState('200');
  const [couponValidityDays, setCouponValidityDays] = useState('90');

  // Feedback & Reviews (Screen 7 — backed by PostgreSQL)
  const [feedbackList, setFeedbackList] = useState<FeedbackReview[]>([]);

  // Organization Settings (Screen 9 — backed by PostgreSQL)
  const [orgDetails, setOrgDetails] = useState<{
    name: string;
    gstin: string;
    fssai: string;
    currency: string;
    timezone: string;
  }>({
    name: '',
    gstin: '',
    fssai: '',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
  });
  const [selectedFeedbackDrawer, setSelectedFeedbackDrawer] = useState<FeedbackReview | null>(null);
  const [replyInput, setReplyInput] = useState('');

  // Staff Management State (Screen 8 — backed by PostgreSQL via /api/v1/console/staff)
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const [staffLoading, setStaffLoading] = useState(false);
  const [showStaffModal, setShowStaffModal] = useState(false);
  const [editingStaff, setEditingStaff] = useState<StaffMember | null>(null);
  const [staffName, setStaffName] = useState('');
  const [staffOutletId, setStaffOutletId] = useState<string>('ALL');
  const [staffRole, setStaffRole] = useState<StaffMember['role']>('CAPTAIN');
  const [staffUsername, setStaffUsername] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [showStaffModalPass, setShowStaffModalPass] = useState(false);
  const [staffIsActive, setStaffIsActive] = useState(true);
  const [staffModalError, setStaffModalError] = useState('');
  const [staffSaving, setStaffSaving] = useState(false);
  const [staffPhone, setStaffPhone] = useState('');
  const [staffAvatar, setStaffAvatar] = useState('👨‍💼');
  const [staffFilterOutlet, setStaffFilterOutlet] = useState<string>('ALL');

  const loadServerStaffDirectory = async () => {
    const auth = getConsoleAuthState();
    if (!auth || auth.user.role !== 'OWNER') return;
    setStaffLoading(true);
    const res = await fetchConsoleStaffDirectory();
    setStaffLoading(false);
    if (!res.ok || !res.data) {
      return;
    }
    const roleAvatar: Record<string, string> = {
      OWNER: '👔',
      MANAGER: '📋',
      CAPTAIN: '👨‍💼',
      KITCHEN: '👨‍🍳',
      CASHIER: '👩‍💼',
      WAITER: '🤵',
    };
    const mappedStaff: StaffMember[] = res.data.staff.map((s) => ({
      id: s.id,
      orgId: s.orgId,
      name: s.displayName,
      email: s.email,
      username: s.username,
      phone: s.phone || '',
      role: s.role,
      avatar: roleAvatar[s.role] || '👤',
      outletId: s.outletId,
      isActive: s.isActive,
    }));
    setStaffList(mappedStaff);

    if (res.data.outlets.length > 0) {
      const mappedOutlets: Outlet[] = res.data.outlets.map((o) => ({
        id: o.id,
        orgId: res.data!.orgId,
        name: o.name,
        shortName: o.name,
        address: o.address || '',
        timezone: 'Asia/Kolkata',
        billingMode: o.billingMode || 'PAY_UPFRONT',
        prebookFireMode: o.prebookFireMode || 'AUTO_ON_TIME',
        tableSharingMode: o.tableSharingMode || 'PRIVATE_PARTY',
        kitchenCanMarkServed: Boolean(
          o.kitchenCanMarkServed ??
            (o as { kitchen_can_mark_served?: boolean }).kitchen_can_mark_served,
        ),
        attentionThresholdMinutes: o.attentionThresholdMinutes,
        billAttentionThresholdMinutes: o.billAttentionThresholdMinutes,
        gstRegime: o.gstRegime || 'REGULAR',
        gstMode: o.gstMode || 'EXCLUSIVE',
        defaultGstRateBps: o.defaultGstRateBps ?? 500,
        gstin: o.gstin ?? null,
        fssaiNumber: o.fssaiNumber ?? null,
        upiVpa: o.upiVpa ?? null,
        upiMerchantName: o.upiMerchantName ?? null,
        isActive: o.isActive,
      }));
      setOutletsList(mappedOutlets);
      if (!mappedOutlets.some((o) => o.id === selectedOutletId)) {
        setSelectedOutletId(mappedOutlets[0]!.id);
      }
    }
  };

  const fetchReconciliationFlags = async () => {
    const auth = getConsoleAuthState();
    if (!auth || (auth.user.role !== 'OWNER' && auth.user.role !== 'MANAGER')) return;
    setLoadingFlags(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/payments/reconciliation-flags?outlet_id=${encodeURIComponent(selectedOutletId)}`
      );
      if (res.ok) {
        const data = await res.json();
        setReconciliationFlags(Array.isArray(data) ? data : []);
      }
    } catch (err) {
      console.error('Failed to load reconciliation flags:', err);
    } finally {
      setLoadingFlags(false);
    }
  };

  const handleResolveFlag = (flagId: string) => {
    scheduleUndoableAction({
      id: `owner-resolve-flag-${flagId}`,
      label: 'Mark Refund Flag Resolved',
      onExecute: async () => {
        setResolvingFlagId(flagId);
        try {
          const res = await consoleAuthFetch(
            `/api/v1/console/payments/reconciliation-flags/${flagId}/resolve`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            },
          );
          if (res.ok) {
            showToast('✓ Payment marked as refunded');
            await fetchReconciliationFlags();
          } else {
            showToast(`⚠️ Failed to mark as refunded: HTTP ${res.status}`);
          }
        } catch {
          showToast('⚠️ Network error marking refund');
        } finally {
          setResolvingFlagId(null);
        }
      },
    });
  };

  const fetchAlertThresholds = async () => {
    if (!selectedOutletId || !entitlementsLoaded || !hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)) {
      return;
    }
    setLoadingAlertThresholds(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/alerts/thresholds?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (res.ok) {
        const data = await res.json();
        setUnstartedKotInput(String(data.unstartedKotMinutes ?? 7));
        setPrepSlaPctInput(
          String(Math.round(Number(data.prepSlaBreachMultiplierBps ?? 10000) / 100)),
        );
        setVoidSpikeCountInput(String(data.postFireVoidSpikeCount ?? 3));
        setVoidSpikeValueRupeesInput(
          String(Math.round(Number(data.postFireVoidValueSpikePaise ?? 100000) / 100)),
        );
        setAlertProlongedOccupancyInput(String(data.prolongedOccupancyMinutes ?? 45));
        setAlertUnclosedBillInput(String(data.unclosedBillMinutes ?? 15));
      }
    } catch (e) {
      console.warn('Alert thresholds fetch error:', e);
    } finally {
      setLoadingAlertThresholds(false);
    }
  };

  useEffect(() => {
    if (isAuthenticated) {
      void refreshEntitlements();
      void loadServerStaffDirectory();
      if (entitlementsLoaded && hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)) {
        void fetchReconciliationFlags();
        void fetchAlertThresholds();
      }
      void fetchOwnerTables();
      void fetchDiningSections();
      if (!entitlementsLoaded || hasFeature(FeatureKey.MULTI_STATION_KDS)) {
        void fetchKitchenStations();
      }
      if (!entitlementsLoaded || hasFeature(FeatureKey.COUPONS_LOYALTY)) {
        void fetchOwnerCoupons();
      }
      void fetchPaymentsAndInvoices();
      void fetchOwnerFeedback();
      void fetchOrgDetails();
    }
  }, [isAuthenticated, selectedOutletId, entitlementsLoaded]);

  // Listen for dynamic storage updates
  useEffect(() => {
    const handleSync = () => {
      void loadServerStaffDirectory();
    };
    window.addEventListener('dineflow-data-updated', handleSync);
    return () => {
      window.removeEventListener('dineflow-data-updated', handleSync);
    };
  }, []);

  // Live sync whenever outlet changes
  const handleOutletChange = (newOutletId: string) => {
    setSelectedOutletId(newOutletId);
  };

  const handleCloneMenu = () => {};

  const fetchOwnerTables = async () => {
    if (!getConsoleAuthState() || !selectedOutletId) return;
    setTablesLoading(true);
    try {
      const res = await consoleAuthFetch(`/api/v1/console/tables?outlet_id=${encodeURIComponent(selectedOutletId)}`);
      if (res.ok) {
        const data = await res.json();
        const mapped: Table[] = (Array.isArray(data) ? data : []).map((t: any) => ({
          id: t.id,
          number: t.table_number || t.number,
          capacity: t.capacity || 4,
          section: t.section || 'Unassigned',
          qrTokenVersion: t.qr_token_version ?? t.qrTokenVersion ?? 1,
          isActive: t.is_active !== false,
        }));
        setTablesList(mapped);
      }
    } catch (e) {
      console.warn('Tables fetch error:', e);
    } finally {
      setTablesLoading(false);
    }
  };

  const fetchDiningSections = async () => {
    if (!getConsoleAuthState() || !selectedOutletId) return;
    setSectionsLoading(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/sections?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (res.ok) {
        const data = await res.json();
        const mapped = (Array.isArray(data) ? data : []).map((row: any) => mapApiDiningSection(row));
        setDiningSections(mapped);
        setNewTableSection((prev) => {
          if (prev && prev !== '__NEW__' && mapped.some((s) => s.name === prev)) return prev;
          return mapped[0]?.name ?? '__NEW__';
        });
      }
    } catch (e) {
      console.warn('Dining sections fetch error:', e);
    } finally {
      setSectionsLoading(false);
    }
  };

  const handleAddSection = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newSectionName.trim();
    if (!trimmed) {
      showToast('⚠️ Enter a dining section name');
      return;
    }
    if (!selectedOutletId) {
      showToast('⚠️ Select an outlet first');
      return;
    }
    const outletSnapshot = selectedOutletId;
    setNewSectionName('');

    scheduleUndoableAction({
      id: `owner-add-section-${outletSnapshot}-${trimmed.toLowerCase()}`,
      label: `Add Section "${trimmed}"`,
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch('/api/v1/console/tables/sections', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              outlet_id: outletSnapshot,
              name: trimmed,
              sort_order: diningSections.length,
            }),
          });
          if (res.ok) {
            showToast(`🛋️ Added dining section: ${trimmed}`);
            await fetchDiningSections();
          } else {
            const err = await res.json().catch(() => null);
            showToast(`⚠️ ${err?.detail || err?.message || 'Failed to add dining section'}`);
          }
        } catch {
          showToast('⚠️ Network error while adding section');
        }
      },
    });
  };

  const handleSaveRenameSection = (sec: DiningSection) => {
    const nextName = editingSectionName.trim();
    if (!nextName || nextName === sec.name) {
      setEditingSectionId(null);
      setEditingSectionName('');
      return;
    }
    const prevSections = diningSections;
    const prevTables = tablesList;
    setDiningSections((prev) =>
      prev.map((s) => (s.id === sec.id ? { ...s, name: nextName } : s)),
    );
    setTablesList((prev) =>
      prev.map((t) =>
        t.section.trim().toLowerCase() === sec.name.trim().toLowerCase()
          ? { ...t, section: nextName }
          : t,
      ),
    );
    setEditingSectionId(null);
    setEditingSectionName('');

    scheduleUndoableAction({
      id: `owner-rename-section-${sec.id}`,
      label: `Rename Section "${sec.name}" → "${nextName}"`,
      onUndo: () => {
        setDiningSections(prevSections);
        setTablesList(prevTables);
      },
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch(
            `/api/v1/console/tables/sections/${encodeURIComponent(sec.id)}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: nextName }),
            },
          );
          if (res.ok) {
            showToast(`✏️ Renamed section to "${nextName}"`);
            await Promise.all([fetchDiningSections(), fetchOwnerTables()]);
          } else {
            setDiningSections(prevSections);
            setTablesList(prevTables);
            const err = await res.json().catch(() => null);
            showToast(`⚠️ ${err?.detail || err?.message || 'Failed to rename section'}`);
          }
        } catch {
          setDiningSections(prevSections);
          setTablesList(prevTables);
          showToast('⚠️ Network error while renaming section');
        }
      },
    });
  };

  const handleDeleteSection = (sec: DiningSection) => {
    const prevSections = diningSections;
    setDiningSections((prev) => prev.filter((s) => s.id !== sec.id));
    scheduleUndoableAction({
      id: `owner-delete-section-${sec.id}`,
      label: `Remove Section "${sec.name}"`,
      onUndo: () => setDiningSections(prevSections),
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch(
            `/api/v1/console/tables/sections/${encodeURIComponent(sec.id)}`,
            { method: 'DELETE' },
          );
          if (res.ok) {
            showToast(`🗑️ Removed section "${sec.name}"`);
            await fetchDiningSections();
          } else {
            setDiningSections(prevSections);
            const err = await res.json().catch(() => null);
            showToast(`⚠️ ${err?.detail || err?.message || 'Failed to delete section'}`);
          }
        } catch {
          setDiningSections(prevSections);
          showToast('⚠️ Network error while deleting section');
        }
      },
    });
  };

  const fetchKitchenStations = async () => {
    if (!selectedOutletId) {
      setKitchenStations([]);
      return;
    }
    if (entitlementsLoaded && !hasFeature(FeatureKey.MULTI_STATION_KDS)) {
      setKitchenStations([]);
      return;
    }
    setStationsLoading(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/kitchen-stations?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (res.ok) {
        const data = await res.json();
        const mapped: KitchenStation[] = (Array.isArray(data) ? data : []).map((s: any) => ({
          id: String(s.id),
          orgId: s.org_id || s.orgId,
          outletId: s.outlet_id || s.outletId,
          name: String(s.name || ''),
          code: String(s.code || ''),
          colorHex: String(s.colorHex || s.color_hex || '#38bdf8'),
          sortOrder: Number(s.sortOrder ?? s.sort_order ?? 0),
          isActive: s.isActive !== false && s.is_active !== false,
          assignedItemsCount: Number(s.assigned_items_count ?? s.assignedItemsCount ?? 0),
        }));
        setKitchenStations(mapped);
      } else {
        setKitchenStations([]);
      }
    } catch (e) {
      console.warn('Kitchen stations fetch error:', e);
    } finally {
      setStationsLoading(false);
    }
  };

  const handleCreateStation = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newStationName.trim();
    const code = newStationCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!name || !code) {
      showToast('⚠️ Station Name and Code (A-Z, 0-9, -, _) are required.');
      return;
    }
    if (!selectedOutletId) {
      showToast('⚠️ Select an outlet first.');
      return;
    }
    setSavingStation(true);
    try {
      const sortOrder = Math.max(0, Number.parseInt(newStationSortOrder || '0', 10) || 0);
      const res = await consoleAuthFetch('/api/v1/console/kitchen-stations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outlet_id: selectedOutletId,
          name,
          code,
          color_hex: newStationColor || '#38bdf8',
          sort_order: sortOrder,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showToast(`⚠️ ${err?.detail || err?.message || 'Failed to create kitchen station'}`);
        return;
      }
      setNewStationName('');
      setNewStationCode('');
      setNewStationSortOrder(String(kitchenStations.length + 1));
      showToast(`🍳 Created station "${name}" (${code})`);
      await fetchKitchenStations();
      window.dispatchEvent(new Event('dineflow-stations-updated'));
    } catch {
      showToast('⚠️ Network error creating kitchen station.');
    } finally {
      setSavingStation(false);
    }
  };

  const handleStartEditStation = (st: KitchenStation) => {
    setEditingStationId(st.id);
    setEditingStationDraft({
      name: st.name,
      code: st.code,
      colorHex: st.colorHex || '#38bdf8',
      sortOrder: String(st.sortOrder ?? 0),
      isActive: st.isActive,
    });
  };

  const handleSaveEditStation = async (stationId: string) => {
    const name = editingStationDraft.name.trim();
    const code = editingStationDraft.code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!name || !code) {
      showToast('⚠️ Station Name and Code are required.');
      return;
    }
    setSavingStation(true);
    try {
      const sortOrder = Math.max(0, Number.parseInt(editingStationDraft.sortOrder || '0', 10) || 0);
      const res = await consoleAuthFetch(
        `/api/v1/console/kitchen-stations/${encodeURIComponent(stationId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            code,
            color_hex: editingStationDraft.colorHex || '#38bdf8',
            sort_order: sortOrder,
            is_active: editingStationDraft.isActive,
          }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showToast(`⚠️ ${err?.detail || err?.message || 'Failed to update kitchen station'}`);
        return;
      }
      setEditingStationId(null);
      showToast(`✓ Updated kitchen station "${name}"`);
      await fetchKitchenStations();
      window.dispatchEvent(new Event('dineflow-stations-updated'));
    } catch {
      showToast('⚠️ Network error updating kitchen station.');
    } finally {
      setSavingStation(false);
    }
  };

  const handleDeleteStation = async (st: KitchenStation) => {
    setSavingStation(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/kitchen-stations/${encodeURIComponent(st.id)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showToast(`⚠️ ${err?.detail || err?.message || 'Failed to delete kitchen station'}`);
        return;
      }
      showToast(`🗑️ Deleted station "${st.name}"`);
      await fetchKitchenStations();
      window.dispatchEvent(new Event('dineflow-stations-updated'));
    } catch {
      showToast('⚠️ Network error deleting kitchen station.');
    } finally {
      setSavingStation(false);
    }
  };

  const handleAddTable = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTableNumber.trim()) {
      showToast('⚠️ Please enter a table number');
      return;
    }
    const chosenSection =
      newTableSection === '__NEW__' || diningSections.length === 0
        ? customTableSection.trim()
        : newTableSection.trim();
    if (!chosenSection) {
      showToast('⚠️ Please choose or enter a dining section');
      return;
    }
    const tableNum = newTableNumber.trim().toUpperCase();
    const cap = Number.parseInt(newTableCapacity, 10) || 4;
    const outletSnapshot = selectedOutletId;
    setShowAddTableModal(false);
    setNewTableNumber('');
    setNewTableCapacity('4');
    setCustomTableSection('');

    scheduleUndoableAction({
      id: `owner-add-table-${tableNum}`,
      label: `Add Table ${tableNum}`,
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch('/api/v1/console/tables', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              outlet_id: outletSnapshot,
              table_number: tableNum,
              capacity: cap,
              section: chosenSection,
            }),
          });
          if (res.ok) {
            showToast(`🪑 Added Table ${tableNum}`);
            await Promise.all([fetchOwnerTables(), fetchDiningSections()]);
          } else {
            const err = await res.json().catch(() => null);
            showToast(`⚠️ ${err?.detail || err?.message || 'Failed to add table'}`);
          }
        } catch {
          showToast('⚠️ Network error while adding table');
        }
      },
    });
  };

  const handleRotateTableQr = (table: Table) => {
    scheduleUndoableAction({
      id: `owner-rotate-qr-${table.id}`,
      label: `Rotate QR Code · Table ${table.number}`,
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch(
            `/api/v1/console/tables/${encodeURIComponent(table.id)}/qr/rotate`,
            { method: 'POST' },
          );
          if (res.ok) {
            const data = await res.json();
            showToast(`🔄 QR regenerated for Table ${table.number} (v${data.version}). Old QR codes invalidated.`);
            await fetchOwnerTables();
          } else {
            showToast('⚠️ Failed to rotate QR code');
          }
        } catch {
          showToast('⚠️ Network error');
        }
      },
    });
  };

  const handlePreviewTableStand = async (table: Table) => {
    try {
      const res = await consoleAuthFetch(`/api/v1/console/tables/${encodeURIComponent(table.id)}/qr`);
      if (res.ok) {
        const data = await res.json();
        setQrModalData({
          table,
          scanUrl: data.scan_url,
          token: data.token,
        });
      } else {
        showToast('⚠️ Could not load QR details');
      }
    } catch {
      showToast('⚠️ Network error');
    }
  };

  const handleDeleteTable = (tableId: string) => {
    const prevTables = tablesList;
    const targetTable = tablesList.find((t) => t.id === tableId);
    setTablesList((prev) => prev.filter((t) => t.id !== tableId));
    scheduleUndoableAction({
      id: `owner-delete-table-${tableId}`,
      label: `Remove Table ${targetTable?.number || ''}`,
      onUndo: () => setTablesList(prevTables),
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch(`/api/v1/console/tables/${encodeURIComponent(tableId)}`, {
            method: 'DELETE',
          });
          if (res.ok) {
            showToast('🗑️ Table removed');
            await fetchOwnerTables();
          } else {
            setTablesList(prevTables);
            showToast('⚠️ Failed to delete table');
          }
        } catch {
          setTablesList(prevTables);
          showToast('⚠️ Network error');
        }
      },
    });
  };

  const fetchOwnerCoupons = async () => {
    if (!getConsoleAuthState() || !selectedOutletId) return;
    setCouponsLoading(true);
    try {
      const res = await consoleAuthFetch(`/api/v1/console/coupons?outlet_id=${encodeURIComponent(selectedOutletId)}`);
      if (res.ok) {
        const data = await res.json();
        const mapped: Coupon[] = (Array.isArray(data) ? data : []).map((c: any) => mapApiCouponToUi(c));
        setCouponsList(mapped);
      }
    } catch (e) {
      console.warn('Coupons fetch error:', e);
    } finally {
      setCouponsLoading(false);
    }
  };

  const handleCreateCoupon = (e: React.FormEvent) => {
    e.preventDefault();
    const validityDays = Number.parseInt(couponValidityDays, 10) || 90;
    const built = buildCreateCouponPayload({
      code: couponCode,
      discountType: couponType,
      valueInput: couponValueInput,
      minSpendRupees: couponMinSpendRupees,
      maxCapRupees: couponMaxCapRupees,
      outletId: selectedOutletId,
      validityDays,
    });
    if (!built.ok) {
      showToast(`⚠️ ${built.error}`);
      return;
    }

    const { payload } = built;
    setShowCreateCouponModal(false);
    setCouponCode('');
    setCouponValueInput('15');

    scheduleUndoableAction({
      id: `owner-create-coupon-${payload.code}`,
      label: `Create Coupon ${payload.code}`,
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch('/api/v1/console/coupons', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (res.ok) {
            showToast(`🎟️ Created coupon: ${payload.code}`);
            await fetchOwnerCoupons();
          } else {
            const err = await res.json().catch(() => null);
            const errMsg =
              err?.detail ||
              err?.message ||
              (Array.isArray(err?.errors) ? err.errors[0]?.message : null) ||
              'Failed to create coupon';
            showToast(`⚠️ ${errMsg}`);
          }
        } catch {
          showToast('⚠️ Network error while creating coupon');
        }
      },
    });
  };

  const handleToggleCouponActive = (c: Coupon) => {
    const nextActive = !c.isActive;
    const prevCoupons = couponsList;
    setCouponsList((prev) => prev.map((x) => (x.id === c.id ? { ...x, isActive: nextActive } : x)));
    scheduleUndoableAction({
      id: `owner-toggle-coupon-${c.id}`,
      label: `${nextActive ? 'Activate' : 'Pause'} Coupon ${c.code}`,
      onUndo: () => setCouponsList(prevCoupons),
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch(`/api/v1/console/coupons/${encodeURIComponent(c.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isActive: nextActive }),
          });
          if (res.ok) {
            showToast(`Coupon ${c.code} is now ${nextActive ? 'ACTIVE' : 'INACTIVE'}`);
            await fetchOwnerCoupons();
          } else {
            setCouponsList(prevCoupons);
            const err = await res.json().catch(() => null);
            showToast(`⚠️ ${err?.detail || err?.message || 'Could not update coupon'}`);
          }
        } catch {
          setCouponsList(prevCoupons);
          showToast('⚠️ Network error');
        }
      },
    });
  };

  const handleDeleteCoupon = (c: Coupon) => {
    const prevCoupons = couponsList;
    setCouponsList((prev) => prev.filter((x) => x.id !== c.id));
    scheduleUndoableAction({
      id: `owner-delete-coupon-${c.id}`,
      label: `Delete Coupon ${c.code}`,
      onUndo: () => setCouponsList(prevCoupons),
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch(`/api/v1/console/coupons/${encodeURIComponent(c.id)}`, {
            method: 'DELETE',
          });
          if (res.ok) {
            showToast(`🗑️ Deleted coupon ${c.code}`);
            await fetchOwnerCoupons();
          } else {
            setCouponsList(prevCoupons);
            showToast('⚠️ Could not delete coupon');
          }
        } catch {
          setCouponsList(prevCoupons);
          showToast('⚠️ Network error');
        }
      },
    });
  };

  const fetchPaymentsAndInvoices = async () => {
    if (!getConsoleAuthState() || !selectedOutletId) return;
    setPaymentsLoading(true);
    try {
      const [payRes, invRes] = await Promise.all([
        consoleAuthFetch(`/api/v1/console/payments?outlet_id=${encodeURIComponent(selectedOutletId)}`),
        consoleAuthFetch(`/api/v1/console/payments/invoices?outlet_id=${encodeURIComponent(selectedOutletId)}`),
      ]);
      if (payRes.ok) {
        const pData = await payRes.json();
        const mappedPayments: Payment[] = (Array.isArray(pData) ? pData : []).map((p: any) => ({
          id: p.id,
          orderId: p.order_id,
          displayId: 'PAY-#' + p.id.slice(-4).toUpperCase(),
          tableNumber: p.table_number || '--',
          method: p.method || 'UPI',
          status: p.status || 'PAID',
          amountPaise: p.amount_paise || 0,
          gatewayFeePaise: p.gateway_fee_paise || 0,
          netDepositedPaise: p.net_deposited_paise || p.amount_paise || 0,
          timestamp: formatOrderDateTime(p.created_at),
          customerName: p.customer_name || 'Walk-in Diner',
        }));
        setPaymentsList(mappedPayments);
      }
      if (invRes.ok) {
        const iData = await invRes.json();
        const mappedInvoices: Invoice[] = (Array.isArray(iData) ? iData : []).map((inv: any) => ({
          id: inv.id,
          orderId: inv.order_id,
          invoiceNumber: inv.invoice_number,
          sellerGstin: inv.seller_gstin || 'URP',
          buyerName: inv.buyer_name || 'Guest Diner',
          subtotalPaise: inv.subtotal_paise || 0,
          cgstPaise: inv.cgst_paise || 0,
          sgstPaise: inv.sgst_paise || 0,
          totalPaise: inv.total_paise || 0,
          issuedAt: formatOrderDateTime(inv.issued_at),
          tableNumber: inv.table_number || '--',
          paymentMethod: inv.payment_method || 'UPI',
        }));
        setInvoicesList(mappedInvoices);
      }
    } catch (e) {
      console.warn('Payments/Invoices fetch error:', e);
    } finally {
      setPaymentsLoading(false);
    }
  };

  const fetchOwnerFeedback = async () => {
    if (!getConsoleAuthState() || !selectedOutletId) return;
    try {
      const res = await consoleAuthFetch(`/api/v1/console/feedback?outletId=${encodeURIComponent(selectedOutletId)}`);
      if (res.ok) {
        const data = await res.json();
        const list = data?.items || data?.feedback || (Array.isArray(data) ? data : []);
        const mapped: FeedbackReview[] = list.map((f: any) => ({
          id: f.id,
          tableNumber: f.table_number || f.tableNumber || '--',
          rating: f.rating || 5,
          tags: Array.isArray(f.tags) ? f.tags : [],
          comments: f.comment || f.comments || '',
          resolutionNotes: f.resolution_notes || f.resolutionNotes || null,
          customerName: f.customer_name || f.customerName || 'Diner',
          createdAt: formatOrderDateTime(f.created_at || f.createdAt),
          isResolved: Boolean(f.resolution_notes || f.is_resolved),
        }));
        setFeedbackList(mapped);
      }
    } catch (e) {
      console.warn('Feedback fetch error:', e);
    }
  };

  const fetchOrgDetails = async () => {
    if (!getConsoleAuthState()) return;
    try {
      const res = await consoleAuthFetch('/api/v1/console/organization');
      if (res.ok) {
        const data = await res.json();
        setOrgDetails({
          name: data.name || '',
          gstin: data.gstin || '',
          fssai: data.fssai || '',
          currency: data.currency || 'INR',
          timezone: data.timezone || 'Asia/Kolkata',
        });
      }
    } catch (e) {
      console.warn('Org details fetch error:', e);
    }
  };

  const handleSaveOrgDetails = (e: React.FormEvent) => {
    e.preventDefault();
    const orgPayload = {
      name: orgDetails.name,
      gstin: orgDetails.gstin,
      fssai: orgDetails.fssai,
    };
    scheduleUndoableAction({
      id: 'owner-save-org-details',
      label: `Update Organization Settings (${orgPayload.name})`,
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch('/api/v1/console/organization', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(orgPayload),
          });
          if (res.ok) {
            showToast('✅ Statutory organization details updated in PostgreSQL');
            await fetchOrgDetails();
          } else {
            showToast('⚠️ Could not update organization details');
          }
        } catch {
          showToast('⚠️ Network error while saving settings');
        }
      },
    });
  };

  // Hotel creation handler with 3s Undo grace period
  const handleCreateHotel = (e: React.FormEvent) => {
    e.preventDefault();
    if (!hotelName.trim()) {
      showToast('⚠️ Please enter a hotel name');
      return;
    }
    const hName = hotelName.trim();
    const hAddr = hotelAddress.trim() || 'Bangalore, India';
    setShowAddHotelModal(false);
    setHotelName('');
    setHotelShortName('');
    setHotelAddress('');
    setHotelPhone('');

    scheduleUndoableAction({
      id: `owner-create-hotel-${hName}`,
      label: `Add New Hotel / Outlet: ${hName}`,
      onExecute: async () => {
        try {
          const res = await consoleAuthFetch('/api/v1/console/outlets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: hName,
              address: hAddr,
              timezone: 'Asia/Kolkata',
            }),
          });
          if (res.ok) {
            const created = await res.json();
            showToast(`🏨 Added new hotel: ${created.name}`);
            await loadServerStaffDirectory();
            setSelectedOutletId(created.id);
          } else {
            const err = await res.json().catch(() => null);
            showToast(`⚠️ ${err?.message || 'Failed to create hotel'}`);
          }
        } catch {
          showToast('⚠️ Network error while creating hotel');
        }
      },
    });
  };

  // Staff creation / edit handlers (Owner-only via PostgreSQL API)
  const openAddStaffModal = () => {
    setEditingStaff(null);
    setStaffName('');
    setStaffOutletId(selectedOutletId || 'ALL');
    setStaffRole('CAPTAIN');
    setStaffUsername('');
    setStaffPassword('');
    setShowStaffModalPass(false);
    setStaffIsActive(true);
    setStaffModalError('');
    setStaffPhone('');
    setStaffAvatar('👨‍💼');
    setShowStaffModal(true);
  };

  const openEditStaffModal = (staff: StaffMember) => {
    setEditingStaff(staff);
    setStaffName(staff.name);
    setStaffOutletId(staff.outletId || 'ALL');
    setStaffRole(staff.role);
    setStaffUsername(staff.username || staff.email.split('@')[0] || '');
    setStaffPassword('');
    setShowStaffModalPass(false);
    setStaffIsActive(staff.isActive !== false);
    setStaffModalError('');
    setStaffPhone(staff.phone || '');
    setStaffAvatar(staff.avatar || '👤');
    setShowStaffModal(true);
  };

  const handleSaveStaff = (e: React.FormEvent) => {
    e.preventDefault();
    setStaffModalError('');
    const cleanName = staffName.trim();
    const cleanUsername = staffUsername.trim().toLowerCase();
    if (!cleanName || !cleanUsername) {
      setStaffModalError('Staff name and username are required.');
      return;
    }
    if (!editingStaff && staffPassword.length < 4) {
      setStaffModalError('Password must be at least 4 characters.');
      return;
    }
    if (editingStaff && staffPassword.length > 0 && staffPassword.length < 4) {
      setStaffModalError('New password must be at least 4 characters.');
      return;
    }

    const editingSnapshot = editingStaff;
    const passwordSnap = staffPassword;
    const roleSnap = staffRole;
    const outletPayload = staffOutletId === 'ALL' ? null : staffOutletId;
    const phoneSnap = staffPhone.trim() || null;
    const isActiveSnap = staffIsActive;

    setShowStaffModal(false);
    setEditingStaff(null);
    setStaffPassword('');

    scheduleUndoableAction({
      id: `owner-save-staff-${editingSnapshot?.id || cleanUsername}`,
      label: `${editingSnapshot ? 'Update' : 'Create'} Staff @${cleanUsername} (${roleSnap})`,
      onExecute: async () => {
        setStaffSaving(true);
        const result = editingSnapshot
          ? await updateConsoleStaffMember(editingSnapshot.id, {
              name: cleanName,
              username: cleanUsername,
              ...(passwordSnap.length > 0 ? { password: passwordSnap } : {}),
              role: roleSnap,
              outletId: outletPayload,
              phone: phoneSnap,
              isActive: isActiveSnap,
            })
          : await createConsoleStaffMember({
              name: cleanName,
              username: cleanUsername,
              password: passwordSnap,
              role: roleSnap,
              outletId: outletPayload,
              phone: phoneSnap,
            });
        setStaffSaving(false);
        if (!result.ok || !result.staff) {
          showToast(`⚠️ ${result.error || 'Could not save staff credentials.'}`);
          return;
        }
        await loadServerStaffDirectory();
        showToast(
          `✅ ${editingSnapshot ? 'Updated' : 'Created'} ${result.staff.displayName} (@${result.staff.username} · ${result.staff.role})`,
        );
      },
    });
  };

  const handleDeleteStaff = (staffId: string, name: string) => {
    const prevStaff = staffList;
    setStaffList((prev) => prev.map((s) => (s.id === staffId ? { ...s, isActive: false } : s)));
    scheduleUndoableAction({
      id: `owner-delete-staff-${staffId}`,
      label: `Deactivate Staff ${name}`,
      onUndo: () => setStaffList(prevStaff),
      onExecute: async () => {
        const res = await deactivateConsoleStaffMember(staffId);
        if (!res.ok) {
          setStaffList(prevStaff);
          showToast(`⚠️ ${res.error || 'Could not deactivate staff member.'}`);
          return;
        }
        await loadServerStaffDirectory();
        showToast(`🗑️ Deactivated staff login for ${name}`);
      },
    });
  };

  // Active Outlet Info

  // Live Orders from PostgreSQL
  const [liveDbOrders, setLiveDbOrders] = useState<Order[]>([]);

  const fetchOwnerLiveOrders = async () => {
    if (!getConsoleAuthState()) return;
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/orders?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (res.status === 401) {
        setIsAuthenticated(false);
        return;
      }
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          const mapped: Order[] = data.map((d: any) => ({
            id: d.id,
            displayId: 'ORD-#' + d.id.slice(-4).toUpperCase(),
            outletId: d.outlet_id || selectedOutletId,
            tableNumber: d.table_number || 'T01',
            sessionId: d.session_id,
            status: d.status as Order['status'],
            subtotalPaise: d.subtotal_paise || 0,
            taxPaise: d.tax_paise || 0,
            discountPaise: d.discount_paise || 0,
            totalPaise: d.total_paise || 0,
            createdAt: formatOrderDateTime(d.created_at),
            items: (d.items || []).map((it: any) => ({
              id: it.id,
              orderId: d.id,
              itemId: it.menu_item_id,
              name: it.name_snapshot,
              pricePaise: it.unit_price_paise,
              quantity: it.quantity,
              status: it.status,
              notes: it.notes,
              targetTableId: it.target_table_id ?? it.targetTableId ?? null,
              targetTableNumber: it.target_table_number ?? null,
              isComboItem: Boolean(it.is_combo_item),
              comboName: it.combo_name ?? null,
              portion: it.portion === 'HALF' ? 'HALF' : 'FULL',
              comboGroupId: it.combo_group_id ?? it.comboGroupId ?? null,
              parentComboItemId: it.parent_combo_item_id ?? it.parentComboItemId ?? null,
              comboComponentItemId: it.combo_component_item_id ?? it.comboComponentItemId ?? null,
              createdAt: formatOrderDateTime(it.created_at || d.created_at),
            })),
            events: [
              {
                id: 'evt-own-' + d.id,
                orderId: d.id,
                previousStatus: 'CREATED',
                newStatus: d.status,
                actorName: 'Guest / Kitchen',
                createdAt: formatOrderDateTime(d.created_at),
              },
            ],
            specialInstructions: d.notes || d.items?.find((i: any) => i.notes)?.notes,
            paymentMethod: 'UPI',
          }));
          setLiveDbOrders(mapped);
        }
      }
    } catch (e) {
      console.warn('Owner live poll error:', e);
    }
  };

  useEffect(() => {
    fetchOwnerLiveOrders();
    const interval = setInterval(fetchOwnerLiveOrders, 4000);
    return () => clearInterval(interval);
  }, [selectedOutletId]);

  // Computed Metrics (100% database-driven)
  const allOrders: Order[] = liveDbOrders;
  const activeOrders = allOrders.filter(
    (o) => o.status === 'PENDING_APPROVAL' || o.status === 'CONFIRMED' || o.status === 'PREPARING' || o.status === 'READY',
  );
  const seatedTablesCount = new Set(activeOrders.map((o) => o.tableNumber)).size;

  const liveRevenuePaise = allOrders.reduce((acc, o) => acc + (o.status !== 'CANCELLED' ? o.totalPaise : 0), 0);
  const totalRevenuePaise = liveRevenuePaise;
  const totalBilledOrders = allOrders.filter((o) => o.status === 'BILLED' || o.status === 'SERVED').length;
  const aovPaise = totalBilledOrders > 0 ? Math.round(totalRevenuePaise / totalBilledOrders) : 0;

  // Server-backed login handler with real JWT + pre-MFA TOTP verification
  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    setLoginLoading(true);

    if (loginStep === 'CREDENTIALS') {
      const res = await loginStaffRemote({
        orgSlug: showOrgSlug ? orgSlug : undefined,
        username: email,
        password,
      });
      setLoginLoading(false);
      if (!res.ok) {
        if (res.error?.toLowerCase().includes('workspace slug')) {
          setShowOrgSlug(true);
        }
        setLoginError(res.error || 'Invalid username or password.');
        return;
      }
      if (res.requiresMfa && res.preMfaToken) {
        setPreMfaToken(res.preMfaToken);
        setTotpCode('');
        setLoginStep('TOTP');
        return;
      }
      if (!res.session || res.session.user.role !== 'OWNER') {
        await logoutStaffRemote();
        setLoginError('Access restricted to verified OWNER accounts.');
        return;
      }
      const freshOutlets = getStoredOutlets();
      setOutletsList(freshOutlets);
      setSelectedOutletId((prev) => prev || (freshOutlets[0]?.id ?? ''));
      setIsAuthenticated(true);
      setPassword('');
      return;
    }

    const mfaRes = await verifyStaffMfaRemote({
      preMfaToken,
      code: totpCode,
      orgSlug,
      email,
    });
    setLoginLoading(false);
    if (!mfaRes.ok || !mfaRes.session) {
      setLoginError(mfaRes.error || 'Invalid authenticator or recovery code.');
      return;
    }
    if (mfaRes.session.user.role !== 'OWNER') {
      await logoutStaffRemote();
      setLoginError('Access restricted to verified OWNER accounts.');
      return;
    }
    const freshOutlets = getStoredOutlets();
    setOutletsList(freshOutlets);
    setSelectedOutletId((prev) => prev || (freshOutlets[0]?.id ?? ''));
    setIsAuthenticated(true);
    setPassword('');
    setPreMfaToken('');
    setTotpCode('');
  };

  if (!hasMounted) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          background: 'radial-gradient(circle at 50% 20%, #151e33 0%, #090d16 80%)',
          color: '#94a3b8',
          fontSize: '0.92rem',
          fontWeight: 600,
        }}
      >
        Loading Owner Cockpit…
      </div>
    );
  }

  // If not authenticated, render Owner 2FA Login Screen
  if (!isAuthenticated) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          background: 'radial-gradient(circle at 50% 20%, #151e33 0%, #090d16 80%)',
        }}
      >
        <div
          style={{
            maxWidth: '420px',
            width: '100%',
            background: 'rgba(15, 23, 42, 0.85)',
            backdropFilter: 'blur(20px)',
            border: '1.5px solid var(--border-card)',
            borderRadius: 'var(--radius-lg)',
            padding: '36px',
            boxShadow: '0 20px 50px rgba(0,0,0,0.6)',
          }}
        >
          <div style={{ textAlign: 'center', marginBottom: '28px' }}>
            <div
              style={{
                width: '56px',
                height: '56px',
                background: 'linear-gradient(135deg, #06b6d4, #3b82f6)',
                borderRadius: '14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: '26px',
                margin: '0 auto 16px',
                boxShadow: 'var(--shadow-cyan)',
              }}
            >
              👑
            </div>
            <h1 style={{ fontSize: '1.6rem', fontWeight: 900, letterSpacing: '-0.02em' }}>
              Owner Executive Cockpit
            </h1>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '6px' }}>
              Royal Spice Bistro Group · Multi-tenant Operations
            </p>
          </div>

          {loginError && (
            <div
              style={{
                background: 'rgba(244, 63, 94, 0.15)',
                border: '1px solid var(--accent-rose)',
                color: '#fff',
                padding: '10px 14px',
                borderRadius: '8px',
                fontSize: '0.85rem',
                marginBottom: '20px',
              }}
            >
              ⚠️ {loginError}
            </div>
          )}

          <form onSubmit={handleLoginSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {loginStep === 'CREDENTIALS' ? (
              <>
                <div>
                  <label className="form-label">Owner Username</label>
                  <input
                    type="text"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="e.g. owner"
                    required
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Password</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showOwnerPass ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      minLength={4}
                      required
                      className="form-input"
                      style={{ paddingRight: '40px' }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowOwnerPass(!showOwnerPass)}
                      style={{
                        position: 'absolute',
                        right: '10px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        fontSize: '15px',
                      }}
                    >
                      {showOwnerPass ? '🙈' : '👁️'}
                    </button>
                  </div>
                </div>
                <div>
                  <button
                    type="button"
                    onClick={() => setShowOrgSlug(!showOrgSlug)}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#64748b',
                      fontSize: '0.78rem',
                      cursor: 'pointer',
                      padding: 0,
                    }}
                  >
                    {showOrgSlug ? '▾ Hide Workspace Slug' : '▸ Optional: Restaurant Workspace Slug'}
                  </button>
                  {showOrgSlug && (
                    <input
                      type="text"
                      value={orgSlug}
                      onChange={(e) => setOrgSlug(e.target.value)}
                      placeholder="e.g. royal-spice-bistro"
                      className="form-input"
                      style={{ marginTop: '8px' }}
                    />
                  )}
                </div>
                <button
                  type="submit"
                  disabled={loginLoading}
                  className="btn-primary"
                  style={{ width: '100%', marginTop: '8px', opacity: loginLoading ? 0.7 : 1 }}
                >
                  {loginLoading ? 'Verifying...' : 'Sign In →'}
                </button>
              </>
            ) : (
              <>
                <div style={{ textAlign: 'center', marginBottom: '8px' }}>
                  <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>
                    Enter 6-digit TOTP code from your authenticator app or a recovery code
                  </div>
                </div>
                <div>
                  <input
                    type="text"
                    minLength={6}
                    maxLength={32}
                    placeholder="••••••"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    autoFocus
                    required
                    style={{
                      width: '100%',
                      background: 'var(--bg-main)',
                      border: '2px solid var(--accent-cyan)',
                      borderRadius: '12px',
                      padding: '12px',
                      fontSize: '1.5rem',
                      fontWeight: 900,
                      letterSpacing: '4px',
                      textAlign: 'center',
                      color: 'var(--accent-cyan)',
                    }}
                  />
                </div>
                <button
                  type="submit"
                  disabled={loginLoading}
                  className="btn-primary"
                  style={{ width: '100%', marginTop: '8px', opacity: loginLoading ? 0.7 : 1 }}
                >
                  {loginLoading ? 'Verifying...' : 'Authenticate & Launch Cockpit'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLoginStep('CREDENTIALS');
                    setPreMfaToken('');
                    setTotpCode('');
                    setLoginError('');
                  }}
                  style={{ color: 'var(--text-muted)', fontSize: '0.8rem', cursor: 'pointer' }}
                >
                  ← Back to credentials
                </button>
              </>
            )}
          </form>

          <div style={{ textAlign: 'center', marginTop: '18px', paddingTop: '16px', borderTop: '1px solid var(--border-light)' }}>
            <Link
              href="/"
              style={{
                color: 'var(--accent-cyan)',
                fontSize: '0.82rem',
                textDecoration: 'none',
                fontWeight: 700,
              }}
            >
              ← Back to Unified Operations & Staff Login
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="owner-layout">
      {/* ========================================================
          PERSISTENT EXECUTIVE SIDEBAR NAVIGATION
          ======================================================== */}
      <aside className="owner-sidebar">
        {/* Brand Header */}
        <div style={{ padding: '22px 20px', borderBottom: '1px solid var(--border-light)' }}>
          <Link
            href="/"
            style={{ display: 'flex', alignItems: 'center', gap: '10px', textDecoration: 'none', color: 'inherit' }}
          >
            <div
              style={{
                width: '38px',
                height: '38px',
                background: 'linear-gradient(135deg, #06b6d4, #3b82f6)',
                borderRadius: '10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: '20px',
                boxShadow: 'var(--shadow-cyan)',
              }}
            >
              👑
            </div>
            <div>
              <div style={{ fontWeight: 800, fontSize: '1rem', letterSpacing: '-0.02em' }}>Royal Spice</div>
              <div style={{ fontSize: '0.72rem', color: 'var(--accent-cyan)', fontWeight: 700, letterSpacing: '0.04em' }}>
                EXECUTIVE OWNER
              </div>
            </div>
          </Link>
        </div>

        {/* Quick Floor Switcher Link for Owner */}
        <div style={{ padding: '12px 14px 4px' }}>
          <Link
            href="/staff"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '9px 12px',
              borderRadius: '8px',
              background: 'rgba(6, 182, 212, 0.1)',
              border: '1px solid rgba(6, 182, 212, 0.3)',
              color: 'var(--accent-cyan)',
              textDecoration: 'none',
              fontWeight: 700,
              fontSize: '0.82rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '16px' }}>📱</span>
              <span>Floor Workstations</span>
            </div>
            <span style={{ fontSize: '12px' }}>→</span>
          </Link>
        </div>

        {/* Navigation List (9 screens) */}
        <nav className="owner-nav-list">
          {[
            { id: 'DASHBOARD', label: 'Executive Dashboard', icon: '📊' },
            { id: 'ORDERS', label: 'Orders Ledger', icon: '🧾' },
            { id: 'MENU', label: 'Menu Catalog', icon: '🍽️' },
            { id: 'TABLES', label: 'Tables & QR Codes', icon: '🪑' },
            { id: 'PAYMENTS', label: 'Invoices & Settle', icon: '💳' },
            {
              id: 'LOYALTY',
              label: 'Coupons & Loyalty',
              icon: '🎁',
              featureKey: FeatureKey.COUPONS_LOYALTY,
            },
            { id: 'FEEDBACK', label: 'Customer Reviews', icon: '⭐' },
            { id: 'STAFF', label: 'Staff & Roles', icon: '👥' },
            { id: 'SETTINGS', label: 'Settings & Taxes', icon: '⚙️' },
          ].map((item) => {
            const locked = Boolean(
              item.featureKey && entitlementsLoaded && !hasFeature(item.featureKey),
            );
            const activeRedFlags =
              item.id === 'DASHBOARD' && hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)
                ? redFlagSummary.openCriticalCount + redFlagSummary.openWarningCount
                : 0;
            return (
              <button
                key={item.id}
                onClick={() => setActiveScreen(item.id as OwnerScreen)}
                className={`owner-nav-btn ${activeScreen === item.id ? 'active' : ''}`}
                style={locked ? { opacity: 0.72 } : undefined}
              >
                <span style={{ fontSize: '18px' }}>{item.icon}</span>
                <span style={{ flex: 1, textAlign: 'left' }}>{item.label}</span>
                {activeRedFlags > 0 && (
                  <span
                    style={{
                      fontSize: '0.68rem',
                      fontWeight: 900,
                      padding: '2px 7px',
                      borderRadius: '999px',
                      background:
                        redFlagSummary.openCriticalCount > 0
                          ? 'rgba(239, 68, 68, 0.22)'
                          : 'rgba(245, 158, 11, 0.22)',
                      color: redFlagSummary.openCriticalCount > 0 ? '#f87171' : '#fbbf24',
                      border:
                        redFlagSummary.openCriticalCount > 0
                          ? '1px solid rgba(239, 68, 68, 0.45)'
                          : '1px solid rgba(245, 158, 11, 0.45)',
                    }}
                  >
                    🚨 {activeRedFlags}
                  </span>
                )}
                {locked && (
                  <span
                    style={{
                      fontSize: '0.66rem',
                      fontWeight: 800,
                      padding: '2px 6px',
                      borderRadius: '999px',
                      background: 'rgba(245, 158, 11, 0.16)',
                      color: '#fbbf24',
                      border: '1px solid rgba(245, 158, 11, 0.35)',
                    }}
                  >
                    🔒 Plan
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Footer Identity */}
        <div style={{ padding: '16px 20px', borderTop: '1px solid var(--border-light)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '22px' }}>👔</span>
              <div>
                <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>
                  {getConsoleAuthState()?.user?.name || getConsoleAuthState()?.user?.email || 'Owner'}
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Restaurant Owner</div>
              </div>
            </div>
            <button
              onClick={async () => {
                await logoutStaffRemote();
                setIsAuthenticated(false);
                setLoginStep('CREDENTIALS');
                setPreMfaToken('');
                setTotpCode('');
                setPassword('');
                window.location.href = '/';
              }}
              title="Sign Out to Common Login"
              style={{
                color: '#f87171',
                fontSize: '16px',
                background: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.2)',
                borderRadius: '6px',
                padding: '4px 8px',
                cursor: 'pointer',
              }}
            >
              🚪
            </button>
          </div>
        </div>
      </aside>

      {/* ========================================================
          MAIN WORKSPACE AREA
          ======================================================== */}
      <div className="owner-main">
        {/* TOP BAR: OUTLET SWITCHER & RANGE SELECTOR */}
        <header className="owner-topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700, fontSize: '0.9rem', color: 'var(--text-secondary)' }}>Hotel / Branch:</span>
            <select
              value={selectedOutletId}
              onChange={(e) => handleOutletChange(e.target.value)}
              style={{
                background: 'rgba(15, 23, 42, 0.9)',
                color: '#f8fafc',
                border: '1.5px solid var(--accent-cyan)',
                borderRadius: 'var(--radius-sm)',
                padding: '8px 14px',
                fontSize: '0.9rem',
                fontWeight: 700,
                cursor: 'pointer',
                outline: 'none',
              }}
            >
              {outletsList.map((outlet) => (
                <option key={outlet.id} value={outlet.id} style={{ background: '#0f172a', color: '#f8fafc' }}>
                  📍 {outlet.name} {outlet.id === '71ad00a6-d79b-4035-b563-bf9543fcfa86' || outlet.id === 'b0000000-0000-0000-0000-000000000001' ? '(Populated & Live DB)' : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setShowAddHotelModal(true)}
              style={{
                background: 'linear-gradient(135deg, #06b6d4, #2563eb)',
                color: '#fff',
                border: 'none',
                borderRadius: 'var(--radius-sm)',
                padding: '8px 14px',
                fontSize: '0.84rem',
                fontWeight: 800,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                boxShadow: '0 2px 10px rgba(6, 182, 212, 0.3)',
              }}
            >
              🏨 + Add Hotel / Branch
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div
              style={{
                background: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid var(--border-light)',
                borderRadius: 'var(--radius-sm)',
                padding: '4px',
                display: 'flex',
                gap: '4px',
              }}
            >
              {(['TODAY', 'YESTERDAY', 'WEEK', 'MONTH'] as const).map((r) => (
                <button
                  key={r}
                  onClick={() => setDateRange(r)}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '4px',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    background: dateRange === r ? 'var(--accent-cyan)' : 'transparent',
                    color: dateRange === r ? '#000' : 'var(--text-secondary)',
                  }}
                >
                  {r}
                </button>
              ))}
            </div>

            <Link
              href="/staff"
              target="_blank"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                background: 'rgba(6, 182, 212, 0.15)',
                color: 'var(--accent-cyan)',
                border: '1px solid rgba(6, 182, 212, 0.3)',
                padding: '8px 14px',
                borderRadius: 'var(--radius-sm)',
                fontSize: '0.82rem',
                fontWeight: 800,
                textDecoration: 'none',
              }}
            >
              📱 Launch Staff App ↗
            </Link>

            {entitlementsLoaded && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: 'rgba(16, 185, 129, 0.12)',
                  color: '#6ee7b7',
                  border: '1px solid rgba(16, 185, 129, 0.35)',
                  padding: '6px 12px',
                  borderRadius: '999px',
                  fontSize: '0.76rem',
                  fontWeight: 800,
                }}
              >
                Plan: {ownerEntitlements?.plan?.name || 'Custom'}
              </span>
            )}

            <button
              type="button"
              onClick={() => {
                setIsAuthenticated(false);
                setLoginStep('CREDENTIALS');
                setPassword('');
                setTotpCode('');
              }}
              title="Lock Cockpit (Require Master Password)"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                background: 'rgba(255, 255, 255, 0.05)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-light)',
                padding: '8px 12px',
                borderRadius: 'var(--radius-sm)',
                fontSize: '0.82rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              🔒 Lock
            </button>
          </div>
        </header>

        {/* CONTENT PANELS */}
        <main className="owner-content">
          {/* SCREEN 1: EXECUTIVE DASHBOARD */}
          {activeScreen === 'DASHBOARD' && (
            <div>
              <div style={{ marginBottom: '24px' }}>
                <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Executive Overview</h2>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                  Real-time sales telemetry, hourly performance curves, and operational metrics
                </p>
              </div>

              <RedFlagAlertsPanel
                outletId={selectedOutletId}
                outletName={currentOutlet.name}
                onToast={showToast}
                onSummaryChange={handleRedFlagSummaryChange}
                refreshTrigger={alertThresholdsRefreshCounter}
              />

              {/* 4 Primary Metric Cards */}
              <div className="owner-metric-grid">
                <div className="owner-metric-card">
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 700 }}>
                    GROSS SALES TODAY
                  </span>
                  <div style={{ fontSize: '2rem', fontWeight: 900, color: 'var(--accent-cyan)', marginTop: '4px' }}>
                    {formatPaise(totalRevenuePaise)}
                  </div>
                  <div style={{ marginTop: '8px' }} className="metric-trend-up">
                    ▲ +14.2% vs yesterday
                  </div>
                </div>

                <div className="owner-metric-card">
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 700 }}>
                    COMPLETED ORDERS
                  </span>
                  <div style={{ fontSize: '2rem', fontWeight: 900, color: '#f8fafc', marginTop: '4px' }}>
                    {totalBilledOrders}
                  </div>
                  <div style={{ marginTop: '8px' }} className="metric-trend-up">
                    ▲ {activeOrders.length} active now
                  </div>
                </div>

                <div className="owner-metric-card">
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 700 }}>
                    AVERAGE ORDER VALUE (AOV)
                  </span>
                  <div style={{ fontSize: '2rem', fontWeight: 900, color: '#10b981', marginTop: '4px' }}>
                    {formatPaise(aovPaise)}
                  </div>
                  <div style={{ marginTop: '8px' }} className="metric-trend-up">
                    ▲ Across {totalBilledOrders} completed orders
                  </div>
                </div>

                <div className="owner-metric-card">
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 700 }}>
                    TABLE UTILIZATION
                  </span>
                  <div style={{ fontSize: '2rem', fontWeight: 900, color: 'var(--accent-amber)', marginTop: '4px' }}>
                    {tablesList.length > 0 ? `${Math.round((seatedTablesCount / tablesList.length) * 100)}%` : '0%'}
                  </div>
                  <div style={{ marginTop: '8px', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    {seatedTablesCount} of {tablesList.length} tables seated
                  </div>
                </div>
              </div>

              {/* Hourly Sales Performance Curve (From SQL Hourly Rollups) */}
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border-card)',
                  borderRadius: 'var(--radius-md)',
                  padding: '24px',
                  marginBottom: '24px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
                  <div>
                    <h3 style={{ fontSize: '1.1rem', fontWeight: 800 }}>Hourly Sales Velocity (Today)</h3>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
                      Peak lunch (13:00-14:00) & peak dinner rush (19:00-21:00)
                    </p>
                  </div>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <span className="status-chip chip-green">Peak ₹33.5k at 20:00</span>
                  </div>
                </div>

                {currentBranchData.hourlyRollups.length === 0 ? (
                  <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No hourly telemetry for this outlet yet.
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', height: '180px', paddingTop: '20px' }}>
                    {currentBranchData.hourlyRollups.map((h) => {
                      const maxSales = 3350000;
                      const heightPercent = Math.max(12, Math.round((h.grossSalesPaise / maxSales) * 100));
                      const isPeak = h.hour === 20;

                      return (
                        <div key={h.hour} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', height: '100%' }}>
                          <div
                            style={{
                              flex: 1,
                              width: '100%',
                              display: 'flex',
                              alignItems: 'flex-end',
                              justifyContent: 'center',
                            }}
                          >
                            <div
                              title={`${h.hourLabel}: ${formatPaise(h.grossSalesPaise)} (${h.orderCount} orders)`}
                              style={{
                                width: '100%',
                                maxWidth: '36px',
                                height: `${heightPercent}%`,
                                background: isPeak
                                  ? 'linear-gradient(180deg, #06b6d4, #3b82f6)'
                                  : 'rgba(255, 255, 255, 0.12)',
                                borderRadius: '4px 4px 0 0',
                                transition: 'all 0.2s ease',
                                cursor: 'pointer',
                              }}
                            />
                          </div>
                          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '8px' }}>
                            {h.hour}h
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Past 7 Days Daily Performance (From SQL Daily Rollups) */}
              <div className="data-table-container">
                <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-light)', fontWeight: 800 }}>
                  Past 7 Days Outlet Audit Rollup
                </div>
                {currentBranchData.dailyRollups.length === 0 ? (
                  <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No daily rollups recorded yet for this outlet.
                  </div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Order Count</th>
                        <th>Gross Sales</th>
                        <th>Taxes (5% GST)</th>
                        <th>Discounts</th>
                        <th>Net Deposited</th>
                        <th>Tips</th>
                      </tr>
                    </thead>
                    <tbody>
                      {currentBranchData.dailyRollups.map((d) => (
                        <tr key={d.id}>
                          <td style={{ fontWeight: 700 }}>{d.date}</td>
                          <td>{d.orderCount}</td>
                          <td style={{ fontWeight: 800, color: 'var(--accent-cyan)' }}>{formatPaise(d.grossSalesPaise)}</td>
                          <td style={{ color: 'var(--text-muted)' }}>{formatPaise(d.taxPaise)}</td>
                          <td style={{ color: 'var(--accent-amber)' }}>{formatPaise(d.discountPaise)}</td>
                          <td style={{ fontWeight: 800, color: '#10b981' }}>{formatPaise(d.netSalesPaise)}</td>
                          <td style={{ color: 'var(--text-muted)' }}>{formatPaise(d.tipPaise)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* SCREEN 2: ORDERS LEDGER */}
          {activeScreen === 'ORDERS' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
                <div>
                  <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Orders Master Ledger</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                    Complete audit trail of all customer orders in {currentOutlet.shortName}
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '10px' }}>
                  <input
                    type="text"
                    placeholder="Search by Order ID, Table, Customer..."
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                    style={{
                      background: 'var(--bg-surface)',
                      color: '#fff',
                      border: '1px solid var(--border-light)',
                      borderRadius: 'var(--radius-sm)',
                      padding: '8px 14px',
                      width: '280px',
                      fontSize: '0.85rem',
                    }}
                  />
                  <select
                    value={orderStatusFilter}
                    onChange={(e) => setOrderStatusFilter(e.target.value as any)}
                    style={{
                      background: 'var(--bg-surface)',
                      color: '#fff',
                      border: '1px solid var(--border-light)',
                      borderRadius: 'var(--radius-sm)',
                      padding: '8px 14px',
                      fontSize: '0.85rem',
                    }}
                  >
                    <option value="ALL">All Statuses</option>
                    <option value="BILLED">Billed & Paid</option>
                    <option value="ACTIVE">Active (Kitchen)</option>
                    <option value="CANCELLED">Cancelled</option>
                  </select>
                </div>
              </div>

              <div className="data-table-container">
                {allOrders.length === 0 ? (
                  <div style={{ padding: '60px 20px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No orders recorded yet for {currentOutlet.name}.
                  </div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Order ID</th>
                        <th>Table</th>
                        <th>Customer</th>
                        <th>Items Count</th>
                        <th>Subtotal</th>
                        <th>Tax</th>
                        <th>Total</th>
                        <th>Status</th>
                        <th>Placed At</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {allOrders
                        .filter((o) => {
                          const matchesSearch =
                            orderSearch === '' ||
                            o.displayId.toLowerCase().includes(orderSearch.toLowerCase()) ||
                            o.tableNumber.toLowerCase().includes(orderSearch.toLowerCase()) ||
                            (o.customerName && o.customerName.toLowerCase().includes(orderSearch.toLowerCase()));
                          if (orderStatusFilter === 'ALL') return matchesSearch;
                          if (orderStatusFilter === 'BILLED') return matchesSearch && o.status === 'BILLED';
                          if (orderStatusFilter === 'ACTIVE') return matchesSearch && (o.status === 'CONFIRMED' || o.status === 'PREPARING' || o.status === 'READY');
                          if (orderStatusFilter === 'CANCELLED') return matchesSearch && o.status === 'CANCELLED';
                          return matchesSearch;
                        })
                        .map((order) => (
                          <tr key={order.id}>
                            <td style={{ fontWeight: 800 }}>{order.displayId}</td>
                            <td>
                              <span style={{ fontWeight: 900, color: 'var(--accent-cyan)' }}>{order.tableNumber}</span>
                            </td>
                            <td>{order.customerName || 'Walk-in Guest'}</td>
                            <td>{order.items.reduce((acc, i) => acc + i.quantity, 0)} items</td>
                            <td style={{ color: 'var(--text-muted)' }}>{formatPaise(order.subtotalPaise)}</td>
                            <td style={{ color: 'var(--text-muted)' }}>{formatPaise(order.taxPaise)}</td>
                            <td style={{ fontWeight: 800, color: '#10b981' }}>{formatPaise(order.totalPaise)}</td>
                            <td>
                              <span
                                className={`status-chip ${
                                  order.status === 'BILLED'
                                    ? 'chip-green'
                                    : order.status === 'PREPARING' || order.status === 'CONFIRMED'
                                    ? 'chip-amber'
                                    : order.status === 'READY'
                                    ? 'chip-blue'
                                    : 'chip-red'
                                }`}
                              >
                                {order.status}
                              </span>
                            </td>
                            <td style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>{order.createdAt}</td>
                            <td>
                              <button
                                onClick={() => setSelectedOrderDrawer(order)}
                                style={{
                                  background: 'rgba(6, 182, 212, 0.15)',
                                  color: 'var(--accent-cyan)',
                                  border: '1px solid rgba(6, 182, 212, 0.3)',
                                  padding: '4px 10px',
                                  borderRadius: '4px',
                                  fontSize: '0.78rem',
                                  fontWeight: 700,
                                }}
                              >
                                Audit Detail →
                              </button>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* SCREEN 3: MENU CATALOG (PostgreSQL + Food Photo Editor) */}
          {activeScreen === 'MENU' && (
            <MenuCatalogManager
              outletId={selectedOutletId}
              outletName={currentOutlet.shortName || currentOutlet.name}
              onToast={showToast}
              canMultiStationKDS={!entitlementsLoaded || hasFeature(FeatureKey.MULTI_STATION_KDS)}
            />
          )}

          {/* SCREEN 4: TABLES & QR CODES */}
          {activeScreen === 'TABLES' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
                <div>
                  <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Tables & Cryptographic QR Codes</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                    100% database-driven tables, live cryptographic HMAC QR tokens, and print-ready table stands
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    onClick={() => setShowAddTableModal(true)}
                    className="btn-primary"
                  >
                    + Add Table
                  </button>
                  <button
                    onClick={() => setShowQrSheetModal(true)}
                    className="btn-secondary"
                  >
                    🖨 Print QR Table Stands Sheet
                  </button>
                </div>
              </div>

              {/* Dining Sections Manager — multi-tenant, outlet-scoped DB configuration */}
              <div
                style={{
                  background: 'rgba(15, 23, 42, 0.65)',
                  border: '1px solid var(--border-card)',
                  borderRadius: '14px',
                  padding: '16px 18px',
                  marginBottom: '18px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '12px',
                    marginBottom: '12px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '0.95rem', fontWeight: 800 }}>
                      🛋️ Dining Sections — {currentOutlet.name}
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                      Configure floor sections for this outlet (used when adding or grouping tables).
                    </div>
                  </div>
                  <form
                    onSubmit={handleAddSection}
                    style={{ display: 'flex', gap: '8px', alignItems: 'center' }}
                  >
                    <input
                      type="text"
                      placeholder="New section e.g. Courtyard"
                      value={newSectionName}
                      onChange={(e) => setNewSectionName(e.target.value)}
                      className="form-input"
                      style={{ width: '210px', padding: '7px 10px', fontSize: '0.82rem' }}
                    />
                    <button
                      type="submit"
                      className="btn-secondary"
                      style={{ padding: '7px 12px', fontSize: '0.82rem', whiteSpace: 'nowrap' }}
                    >
                      + Add Section
                    </button>
                  </form>
                </div>

                {sectionsLoading ? (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    Loading dining sections…
                  </div>
                ) : diningSections.length === 0 ? (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                    No dining sections saved for {currentOutlet.name} yet. Add your first section above or directly when creating a table.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                    {diningSections.map((sec) => (
                      <div
                        key={sec.id}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '8px',
                          background: 'rgba(255, 255, 255, 0.04)',
                          border: '1px solid var(--border-light)',
                          borderRadius: '10px',
                          padding: '6px 10px',
                        }}
                      >
                        {editingSectionId === sec.id ? (
                          <>
                            <input
                              type="text"
                              value={editingSectionName}
                              onChange={(e) => setEditingSectionName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleSaveRenameSection(sec);
                                } else if (e.key === 'Escape') {
                                  setEditingSectionId(null);
                                  setEditingSectionName('');
                                }
                              }}
                              className="form-input"
                              style={{ width: '140px', padding: '4px 8px', fontSize: '0.8rem' }}
                              autoFocus
                            />
                            <button
                              type="button"
                              onClick={() => handleSaveRenameSection(sec)}
                              style={{
                                background: 'rgba(16, 185, 129, 0.2)',
                                color: '#34d399',
                                border: '1px solid rgba(16, 185, 129, 0.4)',
                                borderRadius: '6px',
                                padding: '3px 8px',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingSectionId(null);
                                setEditingSectionName('');
                              }}
                              style={{
                                background: 'transparent',
                                color: 'var(--text-secondary)',
                                border: 'none',
                                fontSize: '0.75rem',
                                cursor: 'pointer',
                              }}
                            >
                              ✕
                            </button>
                          </>
                        ) : (
                          <>
                            <span style={{ fontWeight: 700, fontSize: '0.84rem' }}>{sec.name}</span>
                            <span
                              style={{
                                fontSize: '0.72rem',
                                color: 'var(--text-secondary)',
                                background: 'rgba(255,255,255,0.06)',
                                padding: '1px 6px',
                                borderRadius: '999px',
                              }}
                            >
                              {sec.tableCount} {sec.tableCount === 1 ? 'table' : 'tables'}
                            </span>
                            <button
                              type="button"
                              title="Rename section"
                              onClick={() => {
                                setEditingSectionId(sec.id);
                                setEditingSectionName(sec.name);
                              }}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                color: 'var(--accent-cyan)',
                                fontSize: '0.78rem',
                                cursor: 'pointer',
                                padding: '0 2px',
                              }}
                            >
                              ✏️
                            </button>
                            <button
                              type="button"
                              title="Remove section"
                              onClick={() => handleDeleteSection(sec)}
                              style={{
                                background: 'transparent',
                                border: 'none',
                                color: '#f87171',
                                fontSize: '0.78rem',
                                cursor: 'pointer',
                                padding: '0 2px',
                              }}
                            >
                              🗑️
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="data-table-container">
                {tablesLoading ? (
                  <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                    Loading dining tables from database...
                  </div>
                ) : tablesList.length === 0 ? (
                  <div style={{ padding: '60px 20px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No tables configured for {currentOutlet.name || 'this outlet'} yet. Click <strong>+ Add Table</strong> to add dining tables.
                  </div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Table Number</th>
                        <th>Section</th>
                        <th>Capacity</th>
                        <th>QR Token Version</th>
                        <th>Status</th>
                        <th style={{ textAlign: 'right' }}>Security Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tablesList.map((t) => (
                        <tr key={t.id}>
                          <td style={{ fontWeight: 900, color: 'var(--accent-cyan)', fontSize: '1.1rem' }}>
                            {t.number}
                          </td>
                          <td>{t.section}</td>
                          <td>{t.capacity} Guests</td>
                          <td>
                            <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>v{t.qrTokenVersion}</span>
                          </td>
                          <td>
                            <span className="status-chip chip-purple">Ready</span>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '8px' }}>
                              <button
                                onClick={() => handlePreviewTableStand(t)}
                                style={{
                                  background: 'rgba(6, 182, 212, 0.15)',
                                  color: 'var(--accent-cyan)',
                                  border: '1px solid rgba(6, 182, 212, 0.3)',
                                  padding: '4px 10px',
                                  borderRadius: '4px',
                                  fontSize: '0.78rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                🔍 Preview Stand
                              </button>
                              <button
                                onClick={() => handleRotateTableQr(t)}
                                style={{
                                  background: 'rgba(244, 63, 94, 0.15)',
                                  color: 'var(--accent-rose)',
                                  border: '1px solid rgba(244, 63, 94, 0.3)',
                                  padding: '4px 10px',
                                  borderRadius: '4px',
                                  fontSize: '0.78rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                🔄 Invalidate & Regen Token
                              </button>
                              <button
                                onClick={() => handleDeleteTable(t.id)}
                                style={{
                                  background: 'rgba(239, 68, 68, 0.12)',
                                  color: '#f87171',
                                  border: '1px solid rgba(239, 68, 68, 0.25)',
                                  borderRadius: '4px',
                                  padding: '4px 8px',
                                  fontSize: '0.78rem',
                                  cursor: 'pointer',
                                }}
                              >
                                🗑️
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* SCREEN 5: PAYMENTS & GST INVOICES */}
          {activeScreen === 'PAYMENTS' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
                <div>
                  <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Invoices &amp; Financial Settlement</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                    Gapless sequential GST tax invoices{currentOutlet.gstin || orgDetails.gstin ? ` under GSTIN ${currentOutlet.gstin || orgDetails.gstin}` : ' (no GSTIN configured)'}
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => setPaymentsSubTab('PAYMENTS')}
                    style={{
                      padding: '8px 16px',
                      borderRadius: 'var(--radius-sm)',
                      fontWeight: 700,
                      fontSize: '0.85rem',
                      background: paymentsSubTab === 'PAYMENTS' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                      color: paymentsSubTab === 'PAYMENTS' ? '#000' : 'var(--text-secondary)',
                      border: '1px solid var(--border-light)',
                    }}
                  >
                    Payments List ({paymentsList.length})
                  </button>
                  <button
                    onClick={() => setPaymentsSubTab('INVOICES')}
                    style={{
                      padding: '8px 16px',
                      borderRadius: 'var(--radius-sm)',
                      fontWeight: 700,
                      fontSize: '0.85rem',
                      background: paymentsSubTab === 'INVOICES' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                      color: paymentsSubTab === 'INVOICES' ? '#000' : 'var(--text-secondary)',
                      border: '1px solid var(--border-light)',
                    }}
                  >
                    Tax Invoices ({invoicesList.length})
                  </button>
                  <button
                    onClick={() => {
                      if (entitlementsLoaded && !hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)) {
                        showToast('🔒 Red-Flag Alerts require an upgraded plan.');
                        return;
                      }
                      setPaymentsSubTab('REFUND_FLAGS');
                    }}
                    style={{
                      padding: '8px 16px',
                      borderRadius: 'var(--radius-sm)',
                      fontWeight: 700,
                      fontSize: '0.85rem',
                      background: paymentsSubTab === 'REFUND_FLAGS' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                      color: paymentsSubTab === 'REFUND_FLAGS' ? '#000' : 'var(--text-secondary)',
                      border: '1px solid var(--border-light)',
                      opacity: entitlementsLoaded && !hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS) ? 0.6 : 1,
                    }}
                  >
                    {entitlementsLoaded && !hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS)
                      ? '🔒 Manual Refund Flags (Plan)'
                      : `Manual Refund Flags (${reconciliationFlags.filter((f) => f.status === 'NEEDS_REFUND').length})`}
                  </button>
                  <button
                    onClick={() => {
                      if (entitlementsLoaded && !hasFeature(FeatureKey.SHIFT_Z_REPORTS)) {
                        showToast('🔒 Shift Closeouts & Z-Reports require SHIFT_Z_REPORTS entitlement.');
                        return;
                      }
                      setPaymentsSubTab('Z_REPORTS');
                    }}
                    style={{
                      padding: '8px 16px',
                      borderRadius: 'var(--radius-sm)',
                      fontWeight: 700,
                      fontSize: '0.85rem',
                      background: paymentsSubTab === 'Z_REPORTS' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                      color: paymentsSubTab === 'Z_REPORTS' ? '#000' : 'var(--text-secondary)',
                      border: '1px solid var(--border-light)',
                      opacity: entitlementsLoaded && !hasFeature(FeatureKey.SHIFT_Z_REPORTS) ? 0.6 : 1,
                      cursor: 'pointer',
                    }}
                  >
                    {entitlementsLoaded && !hasFeature(FeatureKey.SHIFT_Z_REPORTS)
                      ? '🔒 Shift Z-Reports (Plan)'
                      : '📊 Shift Closeouts & Z-Reports'}
                  </button>
                </div>
              </div>

              {paymentsSubTab === 'PAYMENTS' ? (
                <div className="data-table-container">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Payment ID</th>
                        <th>Order</th>
                        <th>Table</th>
                        <th>Customer</th>
                        <th>Method</th>
                        <th>Amount</th>
                        <th>Gateway MDR</th>
                        <th>Net Deposited</th>
                        <th>Time</th>
                      </tr>
                    </thead>
                    <tbody>
                      {paymentsList.map((p) => (
                        <tr key={p.id}>
                          <td style={{ fontFamily: 'monospace' }}>{p.id.slice(0, 10)}...</td>
                          <td style={{ fontWeight: 700 }}>{p.displayId}</td>
                          <td>
                            <span style={{ fontWeight: 800, color: 'var(--accent-cyan)' }}>{p.tableNumber}</span>
                          </td>
                          <td>{p.customerName}</td>
                          <td>
                            <span className="status-chip chip-blue">{p.method}</span>
                          </td>
                          <td style={{ fontWeight: 800, color: '#10b981' }}>{formatPaise(p.amountPaise)}</td>
                          <td style={{ color: 'var(--accent-rose)' }}>{formatPaise(p.gatewayFeePaise)}</td>
                          <td style={{ fontWeight: 800 }}>{formatPaise(p.netDepositedPaise)}</td>
                          <td style={{ color: 'var(--text-muted)' }}>{p.timestamp}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : paymentsSubTab === 'INVOICES' ? (
                <div className="data-table-container">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Invoice Number</th>
                        <th>Buyer Name</th>
                        <th>Subtotal</th>
                        <th>CGST (2.5%)</th>
                        <th>SGST (2.5%)</th>
                        <th>Total Paid</th>
                        <th>Issued At</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {invoicesList.map((inv) => (
                        <tr key={inv.id}>
                          <td style={{ fontWeight: 800, color: 'var(--accent-cyan)' }}>{inv.invoiceNumber}</td>
                          <td>{inv.buyerName}</td>
                          <td>{formatPaise(inv.subtotalPaise)}</td>
                          <td style={{ color: 'var(--text-muted)' }}>{formatPaise(inv.cgstPaise)}</td>
                          <td style={{ color: 'var(--text-muted)' }}>{formatPaise(inv.sgstPaise)}</td>
                          <td style={{ fontWeight: 800, color: '#10b981' }}>{formatPaise(inv.totalPaise)}</td>
                          <td style={{ color: 'var(--text-muted)' }}>{inv.issuedAt}</td>
                          <td>
                            <button
                              onClick={() => setSelectedInvoiceModal(inv)}
                              style={{
                                background: 'rgba(255, 255, 255, 0.06)',
                                border: '1px solid var(--border-light)',
                                padding: '4px 10px',
                                borderRadius: '4px',
                                fontSize: '0.78rem',
                                color: '#fff',
                              }}
                            >
                              🖨 Print Invoice
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : paymentsSubTab === 'Z_REPORTS' ? (
                <ShiftCloseoutPanel
                  outletId={selectedOutletId}
                  outletName={currentOutlet.name}
                  mode="OWNER"
                  canOperateDrawer={true}
                  onToast={showToast}
                />
              ) : (
                <div className="data-table-container">
                  {loadingFlags ? (
                    <div style={{ padding: '30px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                      Loading reconciliation flags...
                    </div>
                  ) : reconciliationFlags.length === 0 ? (
                    <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                      <p style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '6px' }}>Zero Refund Flags</p>
                      <p style={{ fontSize: '0.88rem' }}>All late webhooks and payments are reconciled cleanly.</p>
                    </div>
                  ) : (
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Flag ID</th>
                          <th>Order ID</th>
                          <th>Reason</th>
                          <th>Amount</th>
                          <th>Status</th>
                          <th>Flagged At</th>
                          <th>Resolved At</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {reconciliationFlags.map((flag) => (
                          <tr key={flag.id}>
                            <td style={{ fontFamily: 'monospace' }}>{flag.id.slice(0, 8)}...</td>
                            <td style={{ fontWeight: 700, fontFamily: 'monospace' }}>{flag.order_id.slice(0, 8)}...</td>
                            <td>
                              <span className="status-chip chip-amber">{flag.reason}</span>
                            </td>
                            <td style={{ fontWeight: 800, color: 'var(--accent-rose)' }}>{formatPaise(flag.amount_paise)}</td>
                            <td>
                              <span className={`status-chip ${flag.status === 'RESOLVED' ? 'chip-green' : 'chip-rose'}`}>
                                {flag.status === 'RESOLVED' ? '✓ RESOLVED' : '⚠️ NEEDS REFUND'}
                              </span>
                            </td>
                            <td style={{ color: 'var(--text-muted)' }}>
                              {flag.created_at ? new Date(flag.created_at).toLocaleString() : '--'}
                            </td>
                            <td style={{ color: 'var(--text-muted)' }}>
                              {flag.resolved_at ? new Date(flag.resolved_at).toLocaleString() : '--'}
                            </td>
                            <td>
                              {flag.status === 'NEEDS_REFUND' ? (
                                <button
                                  disabled={resolvingFlagId === flag.id}
                                  onClick={() => handleResolveFlag(flag.id)}
                                  style={{
                                    padding: '6px 12px',
                                    borderRadius: 'var(--radius-sm)',
                                    fontSize: '0.78rem',
                                    fontWeight: 700,
                                    background: '#10b981',
                                    color: '#fff',
                                    border: 'none',
                                    cursor: resolvingFlagId === flag.id ? 'not-allowed' : 'pointer',
                                    opacity: resolvingFlagId === flag.id ? 0.6 : 1,
                                  }}
                                >
                                  {resolvingFlagId === flag.id ? 'Marking...' : 'Mark Refunded'}
                                </button>
                              ) : (
                                <span style={{ fontSize: '0.78rem', color: '#10b981', fontWeight: 700 }}>Resolved</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </div>
          )}

          {/* SCREEN 6: COUPONS & LOYALTY */}
          {activeScreen === 'LOYALTY' && (
            entitlementsLoaded && !hasFeature(FeatureKey.COUPONS_LOYALTY) ? (
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  borderRadius: 'var(--radius-md)',
                  padding: '40px 28px',
                  textAlign: 'center',
                  maxWidth: '580px',
                }}
              >
                <div style={{ fontSize: '42px', marginBottom: '12px' }}>🔒</div>
                <h2 style={{ fontSize: '1.35rem', fontWeight: 900, marginBottom: '8px' }}>
                  Coupons & Loyalty Not Enabled on {ownerEntitlements?.plan?.name || 'Current Plan'}
                </h2>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                  The <code>COUPONS_LOYALTY</code> capability is currently disabled for your organization. Contact your platform administrator to upgrade your plan or enable this feature.
                </p>
              </div>
            ) : (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
                <div>
                  <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Loyalty, Coupons & Referral Ledger</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                    Strict validation rules, maximum discount caps, and zero review-gating compliance
                  </p>
                </div>

                <button onClick={() => setShowCreateCouponModal(true)} className="btn-primary">
                  + Create Promotional Coupon
                </button>
              </div>

              <div className="data-table-container">
                {couponsLoading ? (
                  <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                    Loading coupons from database...
                  </div>
                ) : couponsList.length === 0 ? (
                  <div style={{ padding: '60px 20px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No promotional coupons configured for {currentOutlet.name || 'this outlet'} yet. Click <strong>+ Create Promotional Coupon</strong> to add one.
                  </div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Coupon Code</th>
                        <th>Discount Type</th>
                        <th>Value</th>
                        <th>Max Cap</th>
                        <th>Min Spend</th>
                        <th>Redemptions</th>
                        <th>Status</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {couponsList.map((c) => (
                        <tr key={c.id}>
                          <td style={{ fontWeight: 900, color: 'var(--accent-cyan)', letterSpacing: '1px' }}>
                            {c.code}
                          </td>
                          <td>{c.discountType}</td>
                          <td style={{ fontWeight: 800 }}>
                            {c.discountType === 'FLAT' ? formatPaise(c.discountValue) : `${c.discountValue}% OFF`}
                          </td>
                          <td style={{ color: 'var(--text-muted)' }}>
                            {c.maxDiscountPaise > 0 ? formatPaise(c.maxDiscountPaise) : 'No cap'}
                          </td>
                          <td>{formatPaise(c.minOrderPaise)}</td>
                          <td>{c.usedCount} used</td>
                          <td>
                            <button
                              type="button"
                              onClick={() => handleToggleCouponActive(c)}
                              style={{
                                padding: '3px 8px',
                                borderRadius: '4px',
                                fontSize: '0.74rem',
                                fontWeight: 800,
                                cursor: 'pointer',
                                background: c.isActive ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                                color: c.isActive ? '#10b981' : '#f87171',
                                border: `1px solid ${c.isActive ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                              }}
                            >
                              {c.isActive ? 'ACTIVE' : 'INACTIVE'}
                            </button>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              onClick={() => handleDeleteCoupon(c)}
                              style={{
                                background: 'rgba(239, 68, 68, 0.12)',
                                color: '#f87171',
                                border: '1px solid rgba(239, 68, 68, 0.25)',
                                borderRadius: '6px',
                                padding: '4px 8px',
                                fontSize: '0.78rem',
                                cursor: 'pointer',
                              }}
                            >
                              🗑️
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
            )
          )}

          {/* SCREEN 7: CUSTOMER FEEDBACK & ZERO REVIEW INCENTIVE POLICY */}
          {activeScreen === 'FEEDBACK' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
                <div>
                  <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Guest Feedback & Quality Audit</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                    Private post-dining sentiment and resolution tracking
                  </p>
                </div>
              </div>

              {/* Compliance Notice */}
              <div
                style={{
                  background: 'rgba(6, 182, 212, 0.1)',
                  border: '1px solid rgba(6, 182, 212, 0.3)',
                  borderRadius: 'var(--radius-md)',
                  padding: '14px 18px',
                  marginBottom: '20px',
                  fontSize: '0.82rem',
                  color: 'var(--accent-cyan)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                }}
              >
                <span>🛡️</span>
                <span>
                  <strong>Compliance Enforced (ARCH §19 & AGENTS §2 Rule 10):</strong> No discounts, points or rewards are conditioned on public Google reviews. In-house feedback is kept private for hospitality recovery.
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {feedbackList.length === 0 ? (
                  <div style={{ padding: '60px 20px', textAlign: 'center', color: 'var(--text-muted)', background: 'var(--bg-card)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-card)' }}>
                    No customer feedback or reviews submitted yet for this outlet.
                  </div>
                ) : (
                  feedbackList.map((f) => (
                  <div
                    key={f.id}
                    style={{
                      background: 'var(--bg-card)',
                      border: '1px solid var(--border-card)',
                      borderRadius: 'var(--radius-md)',
                      padding: '18px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <span style={{ fontSize: '1.1rem', color: '#f59e0b' }}>
                          {'★'.repeat(f.rating) + '☆'.repeat(5 - f.rating)}
                        </span>
                        <strong>{f.customerName}</strong>
                        <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                          Table {f.tableNumber} · {f.createdAt}
                        </span>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {f.tags.map((tag) => (
                          <span key={tag} className="status-chip chip-purple">
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>

                    <p style={{ fontSize: '0.92rem', color: '#f8fafc', marginBottom: '12px' }}>
                      &quot;{f.comments}&quot;
                    </p>

                    {f.resolutionNotes ? (
                      <div
                        style={{
                          background: 'rgba(16, 185, 129, 0.1)',
                          borderLeft: '3px solid #10b981',
                          padding: '8px 12px',
                          borderRadius: '0 6px 6px 0',
                          fontSize: '0.8rem',
                          color: '#d1fae5',
                        }}
                      >
                        <strong>Manager Resolution Note:</strong> {f.resolutionNotes}
                      </div>
                    ) : (
                      <button
                        onClick={() => setSelectedFeedbackDrawer(f)}
                        style={{
                          background: 'rgba(255, 255, 255, 0.05)',
                          color: 'var(--accent-cyan)',
                          border: '1px solid var(--border-light)',
                          padding: '6px 12px',
                          borderRadius: '4px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                        }}
                      >
                        + Add Manager Resolution
                      </button>
                    )}
                  </div>
                )))}
              </div>
            </div>
          )}

          {/* SCREEN 8: STAFF & ROLES (OWNER ASSIGNED CREDENTIALS) */}
          {activeScreen === 'STAFF' && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
                <div>
                  <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Staff & Role-Based Access</h2>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                    Assign hotels, login credentials, passwords, and terminal PINs set by the Owner
                  </p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <select
                    value={staffFilterOutlet}
                    onChange={(e) => setStaffFilterOutlet(e.target.value)}
                    style={{
                      background: 'rgba(15, 23, 42, 0.85)',
                      color: '#f8fafc',
                      border: '1px solid var(--border-light)',
                      borderRadius: 'var(--radius-sm)',
                      padding: '8px 12px',
                      fontSize: '0.84rem',
                      fontWeight: 700,
                    }}
                  >
                    <option value="ALL">🏢 All Hotels & Outlets ({staffList.length} staff)</option>
                    {outletsList.map((o) => (
                      <option key={o.id} value={o.id}>
                        📍 {o.shortName || o.name} ({staffList.filter((s) => s.outletId === o.id).length})
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={openAddStaffModal}
                    className="btn-primary"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '9px 16px',
                      fontSize: '0.88rem',
                      fontWeight: 800,
                    }}
                  >
                    ➕ Add Staff Member
                  </button>
                </div>
              </div>

              <div className="data-table-container">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Staff Member</th>
                      <th>Role</th>
                      <th>Hotel / Branch</th>
                      <th>Email / Directory</th>
                      <th>Auth Security</th>
                      <th>Phone</th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {staffList
                      .filter((s) => {
                        if (staffFilterOutlet === 'ALL') return true;
                        return s.outletId === staffFilterOutlet || s.outletId === null;
                      })
                      .map((s) => {
                        const assignedOutlet = outletsList.find((o) => o.id === s.outletId);
                        return (
                          <tr key={s.id}>
                            <td style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                              <span style={{ fontSize: '26px' }}>{s.avatar || '👤'}</span>
                              <div>
                                <div style={{ fontWeight: 800 }}>{s.name}</div>
                                <div style={{ fontSize: '0.75rem', color: 'var(--accent-cyan)' }}>
                                  @{s.username || s.email.split('@')[0]}
                                </div>
                              </div>
                            </td>
                            <td>
                              <span
                                className={`status-chip ${
                                  s.role === 'KITCHEN'
                                    ? 'chip-yellow'
                                    : s.role === 'CAPTAIN'
                                    ? 'chip-blue'
                                    : s.role === 'CASHIER'
                                    ? 'chip-green'
                                    : 'chip-purple'
                                }`}
                              >
                                {s.role}
                              </span>
                            </td>
                            <td>
                              <span style={{ fontWeight: 700, fontSize: '0.85rem' }}>
                                {assignedOutlet ? `📍 ${assignedOutlet.shortName || assignedOutlet.name}` : '🌐 All Outlets'}
                              </span>
                            </td>
                            <td>
                              <div style={{ fontSize: '0.82rem', color: '#e2e8f0', fontFamily: 'monospace' }}>
                                {s.email}
                              </div>
                            </td>
                            <td>
                              <span
                                style={{
                                  background: 'rgba(6, 182, 212, 0.14)',
                                  color: 'var(--accent-cyan)',
                                  fontWeight: 800,
                                  padding: '3px 8px',
                                  borderRadius: '6px',
                                  fontSize: '0.78rem',
                                }}
                              >
                                🔑 Username + Password
                              </span>
                            </td>
                            <td style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>{s.phone || '—'}</td>
                            <td>
                              <span className={`status-chip ${s.isActive ? 'chip-green' : 'chip-yellow'}`}>
                                {s.isActive ? 'ACTIVE' : 'DISABLED'}
                              </span>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div style={{ display: 'inline-flex', gap: '6px' }}>
                                <button
                                  onClick={() => openEditStaffModal(s)}
                                  className="btn-secondary"
                                  style={{ padding: '4px 10px', fontSize: '0.78rem' }}
                                >
                                  ✏️ Edit
                                </button>
                                {s.role !== 'OWNER' && (
                                  <button
                                    onClick={() => handleDeleteStaff(s.id, s.name)}
                                    style={{
                                      background: 'rgba(239, 68, 68, 0.12)',
                                      color: '#f87171',
                                      border: '1px solid rgba(239, 68, 68, 0.25)',
                                      borderRadius: '6px',
                                      padding: '4px 8px',
                                      fontSize: '0.78rem',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    🗑️
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* SCREEN 9: SETTINGS & OWNER AUTHORIZATION */}
          {activeScreen === 'SETTINGS' && (
            <div style={{ maxWidth: '840px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
              <div>
                <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Restaurant Entity & Security</h2>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
                  Owner master authorization password, statutory GSTIN, legal registrations, and branch configuration
                </p>
              </div>

              {/* CARD 1: OWNER AUTHORIZATION & MASTER PASSWORD */}
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1.5px solid rgba(6, 182, 212, 0.4)',
                  borderRadius: 'var(--radius-md)',
                  padding: '24px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '16px',
                  boxShadow: '0 8px 24px rgba(6, 182, 212, 0.1)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      👑 Owner Master Authorization
                    </h3>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', marginTop: '2px' }}>
                      Only the owner holds this password. Protects the Executive Cockpit from unauthorized access.
                    </p>
                  </div>
                  <span
                    style={{
                      background: 'rgba(16, 185, 129, 0.15)',
                      color: '#10b981',
                      padding: '4px 10px',
                      borderRadius: '999px',
                      fontSize: '0.75rem',
                      fontWeight: 800,
                    }}
                  >
                    PROTECTED
                  </span>
                </div>

                <div
                  style={{
                    padding: '14px 16px',
                    background: 'rgba(16, 185, 129, 0.08)',
                    borderRadius: '10px',
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    fontSize: '0.85rem',
                    color: '#d1fae5',
                  }}
                >
                  🔐 Owner & Manager authentication uses server-verified Argon2id passwords + AES-256-GCM encrypted TOTP MFA. Credentials are never stored in browser storage.
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '12px 16px',
                    background: 'rgba(255, 255, 255, 0.03)',
                    borderRadius: '8px',
                    border: '1px solid var(--border-light)',
                    fontSize: '0.82rem',
                  }}
                >
                  <span style={{ color: 'var(--text-secondary)' }}>
                    Test authorization locking now:
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setIsAuthenticated(false);
                      setLoginStep('CREDENTIALS');
                      setPassword('');
                      setTotpCode('');
                    }}
                    style={{
                      background: 'rgba(239, 68, 68, 0.15)',
                      color: '#f87171',
                      border: '1px solid rgba(239, 68, 68, 0.3)',
                      padding: '5px 12px',
                      borderRadius: '6px',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    🔒 Lock Cockpit
                  </button>
                </div>
              </div>

              {/* CARD 2: RESTAURANT & GSTIN DETAILS */}
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border-card)',
                  borderRadius: 'var(--radius-md)',
                  padding: '24px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '18px',
                }}
              >
                <div>
                  <h3 style={{ fontSize: '1.1rem', fontWeight: 800, marginBottom: '4px' }}>
                    Statutory & Organization Details
                  </h3>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                    Government tax registrations and legal entity details (persisted directly to PostgreSQL)
                  </p>
                </div>

                <form onSubmit={handleSaveOrgDetails} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  <div>
                    <label className="form-label">Legal Organization Name *</label>
                    <input
                      type="text"
                      required
                      value={orgDetails.name}
                      onChange={(e) => setOrgDetails({ ...orgDetails, name: e.target.value })}
                      placeholder="e.g. Royal Spice Bistro Group"
                      className="form-input"
                    />
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                    <div>
                      <label className="form-label">Seller GSTIN</label>
                      <input
                        type="text"
                        value={orgDetails.gstin}
                        onChange={(e) => setOrgDetails({ ...orgDetails, gstin: e.target.value })}
                        placeholder="e.g. 29AAAAA0000A1Z5"
                        className="form-input"
                      />
                    </div>
                    <div>
                      <label className="form-label">FSSAI Food Safety License</label>
                      <input
                        type="text"
                        value={orgDetails.fssai}
                        onChange={(e) => setOrgDetails({ ...orgDetails, fssai: e.target.value })}
                        placeholder="e.g. 11223344556677"
                        className="form-input"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="form-label">Active Hotel / Outlet Address</label>
                    <input type="text" readOnly value={currentOutlet.address} className="form-input" />
                  </div>

                  <div>
                    <button type="submit" className="btn-primary" style={{ padding: '8px 16px', fontSize: '0.84rem' }}>
                      💾 Save Statutory Details
                    </button>
                  </div>
                </form>
              </div>

              {/* CARD 3: PER-OUTLET BILLING MODE (PAY_UPFRONT VS PAY_AT_END) */}
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border-card)',
                  borderRadius: 'var(--radius-md)',
                  padding: '24px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '16px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                  <div>
                    <h3 style={{ fontSize: '1.1rem', fontWeight: 800, marginBottom: '4px' }}>
                      Outlet Billing Mode — {currentOutlet.name || 'Active Outlet'}
                    </h3>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                      Configure whether seated dine-in diners pay upfront before cooking or pay consolidated table bill at meal end. Takeaway & Pre-Book remain strictly Pay Upfront.
                    </p>
                  </div>
                  {ownerEntitlements && (
                    <span
                      style={{
                        fontSize: '0.74rem',
                        fontWeight: 800,
                        padding: '4px 10px',
                        borderRadius: '999px',
                        background: 'rgba(6, 182, 212, 0.12)',
                        color: '#22d3ee',
                        border: '1px solid rgba(6, 182, 212, 0.35)',
                      }}
                    >
                      {ownerEntitlements.plan?.name || 'Plan'} · {ownerEntitlements.quotas.maxOutlets} Outlets ·{' '}
                      {ownerEntitlements.quotas.maxTablesPerOutlet} Tables/Outlet ·{' '}
                      {ownerEntitlements.quotas.maxStaffUsers} Staff
                    </span>
                  )}
                </div>

                {(() => {
                  const activeMode = currentOutlet.billingMode || 'PAY_UPFRONT';
                  const payAtEndAllowed = !entitlementsLoaded || hasFeature(FeatureKey.PAY_AT_END_POSTPAID);
                  const updateMode = async (nextMode: 'PAY_UPFRONT' | 'PAY_AT_END') => {
                    if (!currentOutlet.id || savingBillingMode) return;
                    if (nextMode === 'PAY_AT_END' && !payAtEndAllowed) {
                      showToast('🔒 Pay at End requires PAY_AT_END_POSTPAID entitlement.');
                      return;
                    }
                    setSavingBillingMode(true);
                    try {
                      const res = await consoleAuthFetch(
                        `/api/v1/console/outlets/${encodeURIComponent(currentOutlet.id)}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ billingMode: nextMode }),
                        },
                      );
                      if (!res.ok) {
                        const err = await res.json().catch(() => null);
                        showToast(`⚠️ ${err?.detail || err?.message || 'Failed to update billing mode'}`);
                        return;
                      }
                      setOutletsList((prev) =>
                        prev.map((o) =>
                          o.id === currentOutlet.id ? { ...o, billingMode: nextMode } : o,
                        ),
                      );
                      showToast(
                        nextMode === 'PAY_AT_END'
                          ? `✓ ${currentOutlet.name} switched to Pay at End — Fine Dining`
                          : `✓ ${currentOutlet.name} switched to Pay Upfront — Cafe/QSR`,
                      );
                    } catch {
                      showToast('⚠️ Network error updating billing mode.');
                    } finally {
                      setSavingBillingMode(false);
                    }
                  };

                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
                      <button
                        type="button"
                        disabled={savingBillingMode}
                        onClick={() => void updateMode('PAY_UPFRONT')}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border:
                            activeMode === 'PAY_UPFRONT'
                              ? '2px solid var(--accent-cyan)'
                              : '1px solid var(--border-light)',
                          background:
                            activeMode === 'PAY_UPFRONT'
                              ? 'rgba(6, 182, 212, 0.12)'
                              : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          💳 Pay Upfront — Cafe / QSR
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Every order stays in <code>AWAITING_PAYMENT</code> until paid before KDS firing.
                        </div>
                      </button>

                      <button
                        type="button"
                        disabled={savingBillingMode || !payAtEndAllowed}
                        onClick={() => void updateMode('PAY_AT_END')}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border:
                            activeMode === 'PAY_AT_END'
                              ? '2px solid #10b981'
                              : '1px solid var(--border-light)',
                          background:
                            activeMode === 'PAY_AT_END'
                              ? 'rgba(16, 185, 129, 0.12)'
                              : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          opacity: payAtEndAllowed ? 1 : 0.6,
                          cursor: payAtEndAllowed ? 'pointer' : 'not-allowed',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                          <span style={{ fontWeight: 800, fontSize: '0.95rem' }}>
                            🧾 Pay at End — Fine Dining
                          </span>
                          {!payAtEndAllowed && (
                            <span
                              style={{
                                fontSize: '0.68rem',
                                fontWeight: 800,
                                padding: '2px 7px',
                                borderRadius: '999px',
                                background: 'rgba(245, 158, 11, 0.18)',
                                color: '#fbbf24',
                              }}
                            >
                              🔒 Plan
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Seated QR dine-in orders go to kitchen immediately (<code>POSTPAID_OPEN</code>) for end-of-meal settlement.
                        </div>
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* CARD 3.2: PRE-BOOK ARRIVAL KITCHEN FIRE MODE */}
              <div className="glass-card" style={{ padding: '20px', gridColumn: '1 / -1' }}>
                <div style={{ marginBottom: '14px' }}>
                  <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                    🚗 Pre-Book Dine-In Kitchen Fire Mode — {currentOutlet.name}
                  </h3>
                  <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                    Control whether paid pre-book reservations auto-fire on schedule or hold until Host/Captain marks the party as arrived.
                  </p>
                </div>

                {(() => {
                  const activeFireMode = currentOutlet.prebookFireMode || 'AUTO_ON_TIME';

                  const updateFireMode = async (
                    nextMode: 'AUTO_ON_TIME' | 'ON_GUEST_CHECKIN',
                  ) => {
                    if (!currentOutlet.id || savingPrebookFireMode) return;
                    setSavingPrebookFireMode(true);
                    try {
                      const res = await consoleAuthFetch(
                        `/api/v1/console/outlets/${encodeURIComponent(currentOutlet.id)}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ prebookFireMode: nextMode }),
                        },
                      );
                      if (!res.ok) {
                        const err = (await res.json().catch(() => null)) as
                          | { message?: string; detail?: string }
                          | null;
                        showToast(`⚠️ ${err?.message || err?.detail || 'Unable to update pre-book fire mode.'}`);
                        return;
                      }
                      setOutletsList((prev) =>
                        prev.map((o) =>
                          o.id === currentOutlet.id ? { ...o, prebookFireMode: nextMode } : o,
                        ),
                      );
                      showToast(
                        nextMode === 'ON_GUEST_CHECKIN'
                          ? `🚗 ${currentOutlet.name} switched to Guest Check-In Fire!`
                          : `⏰ ${currentOutlet.name} switched to Auto-Fire on Time!`,
                      );
                    } finally {
                      setSavingPrebookFireMode(false);
                    }
                  };

                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                      <button
                        type="button"
                        disabled={savingPrebookFireMode}
                        onClick={() => void updateFireMode('AUTO_ON_TIME')}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border:
                            activeFireMode === 'AUTO_ON_TIME'
                              ? '2px solid #06b6d4'
                              : '1px solid var(--border-light)',
                          background:
                            activeFireMode === 'AUTO_ON_TIME'
                              ? 'rgba(6, 182, 212, 0.12)'
                              : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          ⏰ Auto-Fire on Time
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Kitchen fires items automatically before the reserved slot time so food lands at arrival.
                        </div>
                      </button>

                      <button
                        type="button"
                        disabled={savingPrebookFireMode}
                        onClick={() => void updateFireMode('ON_GUEST_CHECKIN')}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border:
                            activeFireMode === 'ON_GUEST_CHECKIN'
                              ? '2px solid #f59e0b'
                              : '1px solid var(--border-light)',
                          background:
                            activeFireMode === 'ON_GUEST_CHECKIN'
                              ? 'rgba(245, 158, 11, 0.12)'
                              : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          🚗 Fire Only on Guest Check-In
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Holds paid pre-book dishes in <code>SCHEDULED_WAIT</code> until staff taps Guest Arrived.
                        </div>
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* CARD 3.3: TABLE SHARING & COMMUNAL SEATING MODE */}
              <div className="glass-card" style={{ padding: '20px', gridColumn: '1 / -1' }}>
                <div style={{ marginBottom: '14px' }}>
                  <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                    Table Sharing &amp; Seating Mode — {currentOutlet.name}
                  </h3>
                  <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                    Controls whether multiple phones scanning the same table belong to one group or independent diners with separated bills.
                  </p>
                </div>

                {(() => {
                  const activeSharingMode = currentOutlet.tableSharingMode || 'PRIVATE_PARTY';

                  const updateSharingMode = async (
                    nextMode: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL',
                  ) => {
                    if (!currentOutlet.id || savingTableSharingMode) return;
                    setSavingTableSharingMode(true);
                    try {
                      const res = await consoleAuthFetch(
                        `/api/v1/console/outlets/${encodeURIComponent(currentOutlet.id)}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ tableSharingMode: nextMode }),
                        },
                      );
                      if (!res.ok) {
                        const err = (await res.json().catch(() => null)) as
                          | { message?: string; detail?: string }
                          | null;
                        showToast(`⚠️ ${err?.message || err?.detail || 'Unable to update table sharing mode.'}`);
                        return;
                      }
                      setOutletsList((prev) =>
                        prev.map((o) =>
                          o.id === currentOutlet.id ? { ...o, tableSharingMode: nextMode } : o,
                        ),
                      );
                      showToast(
                        nextMode === 'SHARED_COMMUNAL'
                          ? `🪑 ${currentOutlet.name} switched to Communal Shared Table mode!`
                          : `👨‍👩‍👧‍👦 ${currentOutlet.name} switched to Private Party mode!`,
                      );
                    } finally {
                      setSavingTableSharingMode(false);
                    }
                  };

                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                      <button
                        type="button"
                        disabled={savingTableSharingMode}
                        onClick={() => void updateSharingMode('PRIVATE_PARTY')}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border:
                            activeSharingMode === 'PRIVATE_PARTY'
                              ? '2px solid #06b6d4'
                              : '1px solid var(--border-light)',
                          background:
                            activeSharingMode === 'PRIVATE_PARTY'
                              ? 'rgba(6, 182, 212, 0.12)'
                              : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          👨‍👩‍👧‍👦 Private Party Table
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Friends &amp; family at one table share one combined table bill while tracking who ordered each plate.
                        </div>
                      </button>

                      <button
                        type="button"
                        disabled={savingTableSharingMode}
                        onClick={() => void updateSharingMode('SHARED_COMMUNAL')}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border:
                            activeSharingMode === 'SHARED_COMMUNAL'
                              ? '2px solid #38bdf8'
                              : '1px solid var(--border-light)',
                          background:
                            activeSharingMode === 'SHARED_COMMUNAL'
                              ? 'rgba(56, 189, 248, 0.14)'
                              : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          📱 Communal Shared Table
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Strangers sharing a long table keep private orders, separate mobile bills, and independent guest clearing.
                        </div>
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* CARD 3.4: KITCHEN SERVICE HANDOFF (ALLOW KITCHEN TO MARK SERVED) */}
              <div className="glass-card" style={{ padding: '20px', gridColumn: '1 / -1' }}>
                <div style={{ marginBottom: '14px' }}>
                  <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                    Kitchen Service Handoff — Allow Kitchen Staff to Mark Dishes Served ({currentOutlet.name})
                  </h3>
                  <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                    OFF (Full Service): Kitchen marks dishes &apos;Ready on Pass&apos; and Captains/Waiters confirm table delivery from Food Pass. ON (Kitchen-Serves / No Captain): Kitchen staff can mark dishes &apos;Served&apos; directly from KDS.
                  </p>
                </div>

                {(() => {
                  const allowKitchenServe = Boolean(currentOutlet.kitchenCanMarkServed);

                  const updateKitchenServePermission = async (nextAllowed: boolean) => {
                    if (!currentOutlet.id || savingKitchenServePermission) return;
                    setSavingKitchenServePermission(true);
                    try {
                      const res = await consoleAuthFetch(
                        `/api/v1/console/outlets/${encodeURIComponent(currentOutlet.id)}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ kitchenCanMarkServed: nextAllowed }),
                        },
                      );
                      if (!res.ok) {
                        const err = (await res.json().catch(() => null)) as
                          | { message?: string; detail?: string }
                          | null;
                        showToast(
                          `⚠️ ${err?.message || err?.detail || 'Unable to update kitchen service handoff setting.'}`,
                        );
                        return;
                      }
                      setOutletsList((prev) =>
                        prev.map((o) =>
                          o.id === currentOutlet.id
                            ? { ...o, kitchenCanMarkServed: nextAllowed }
                            : o,
                        ),
                      );
                      showToast(
                        nextAllowed
                          ? `🍳 ${currentOutlet.name}: Kitchen can now mark dishes Served directly on KDS.`
                          : `🍽️ ${currentOutlet.name}: Captains/Waiters confirm delivery from Food Pass.`,
                      );
                    } finally {
                      setSavingKitchenServePermission(false);
                    }
                  };

                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                      <button
                        type="button"
                        disabled={savingKitchenServePermission}
                        onClick={() => void updateKitchenServePermission(false)}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border: !allowKitchenServe
                            ? '2px solid #10b981'
                            : '1px solid var(--border-light)',
                          background: !allowKitchenServe
                            ? 'rgba(16, 185, 129, 0.12)'
                            : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: savingKitchenServePermission ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          🍽️ OFF — Food Pass Handoff (Full Service)
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Kitchen marks dishes Ready on Pass. Captains &amp; Waiters confirm table delivery (enforced on server).
                        </div>
                      </button>

                      <button
                        type="button"
                        disabled={savingKitchenServePermission}
                        onClick={() => void updateKitchenServePermission(true)}
                        style={{
                          textAlign: 'left',
                          padding: '16px',
                          borderRadius: '10px',
                          border: allowKitchenServe
                            ? '2px solid #f59e0b'
                            : '1px solid var(--border-light)',
                          background: allowKitchenServe
                            ? 'rgba(245, 158, 11, 0.14)'
                            : 'rgba(255, 255, 255, 0.02)',
                          color: '#f8fafc',
                          cursor: savingKitchenServePermission ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: '4px' }}>
                          🍳 ON — Kitchen-Serves / No Captain
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Chefs &amp; kitchen staff can mark Ready dishes as Served directly from KDS cards &amp; tickets.
                        </div>
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* CARD 3.5: INDIAN GST & COUNTER POS UPI CONFIGURATION */}
              <div className="glass-card" style={{ padding: '20px', gridColumn: '1 / -1' }}>
                <div style={{ marginBottom: '14px' }}>
                  <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                    Outlet Indian GST &amp; Counter POS UPI — {currentOutlet.name}
                  </h3>
                  <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', margin: 0 }}>
                    Stored per outlet in PostgreSQL. Controls server CGST/SGST or 0% Bill of Supply calculation, statutory GSTIN/FSSAI display, and Cashier Counter exact-amount UPI QR generation.
                  </p>
                </div>

                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!currentOutlet.id || savingOutletTax) return;
                    const gstinClean = outletGstinInput.trim().toUpperCase();
                    if (
                      gstinClean &&
                      !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstinClean)
                    ) {
                      showToast('⚠️ GSTIN must be a valid 15-character Indian GSTIN (or blank).');
                      return;
                    }
                    const fssaiClean = outletFssaiInput.trim();
                    if (fssaiClean && !/^[0-9]{14}$/.test(fssaiClean)) {
                      showToast('⚠️ FSSAI license must be 14 digits (or blank).');
                      return;
                    }
                    const upiVpaClean = outletUpiVpaInput.trim();
                    if (upiVpaClean && !/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,64}$/.test(upiVpaClean)) {
                      showToast('⚠️ UPI VPA must look like merchant@bank (or blank).');
                      return;
                    }
                    const parsedRateBps = Number.parseInt(outletGstRateBps, 10);
                    setSavingOutletTax(true);
                    try {
                      const payload = {
                        gstRegime: outletGstRegime,
                        gstMode: outletGstMode,
                        defaultGstRateBps: Number.isInteger(parsedRateBps) ? parsedRateBps : 500,
                        gstin: gstinClean || null,
                        fssaiNumber: fssaiClean || null,
                        upiVpa: upiVpaClean || null,
                        upiMerchantName: outletUpiMerchantInput.trim() || null,
                      };
                      const res = await consoleAuthFetch(
                        `/api/v1/console/outlets/${encodeURIComponent(currentOutlet.id)}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify(payload),
                        },
                      );
                      if (!res.ok) {
                        const err = await res.json().catch(() => null);
                        showToast(`⚠️ ${err?.detail || err?.message || 'Failed to save outlet GST settings'}`);
                        return;
                      }
                      setOutletsList((prev) =>
                        prev.map((o) =>
                          o.id === currentOutlet.id ? { ...o, ...payload } : o,
                        ),
                      );
                      showToast(`✅ Saved GST & UPI settings for ${currentOutlet.name}`);
                    } catch {
                      showToast('⚠️ Network error while saving outlet GST settings.');
                    } finally {
                      setSavingOutletTax(false);
                    }
                  }}
                  style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}
                >
                  <div>
                    <label className="form-label">GST Regime</label>
                    <select
                      className="form-input"
                      value={outletGstRegime}
                      onChange={(e) =>
                        setOutletGstRegime(
                          e.target.value as 'REGULAR' | 'COMPOSITION' | 'UNREGISTERED',
                        )
                      }
                    >
                      <option value="REGULAR">Regular (CGST + SGST Invoice)</option>
                      <option value="COMPOSITION">Composition Scheme (0% GST — Bill of Supply)</option>
                      <option value="UNREGISTERED">Unregistered (0% GST — Bill of Supply)</option>
                    </select>
                  </div>

                  <div>
                    <label className="form-label">Menu Price Tax Mode</label>
                    <select
                      className="form-input"
                      value={outletGstMode}
                      disabled={outletGstRegime !== 'REGULAR'}
                      onChange={(e) =>
                        setOutletGstMode(e.target.value as 'EXCLUSIVE' | 'INCLUSIVE')
                      }
                    >
                      <option value="EXCLUSIVE">Exclusive (+GST Added at Checkout)</option>
                      <option value="INCLUSIVE">Inclusive (GST Embedded in Menu Price)</option>
                    </select>
                  </div>

                  <div>
                    <label className="form-label">Default Outlet GST Slab</label>
                    <select
                      className="form-input"
                      value={outletGstRateBps}
                      disabled={outletGstRegime !== 'REGULAR'}
                      onChange={(e) => setOutletGstRateBps(e.target.value)}
                    >
                      <option value="0">0% (Exempt / Nil)</option>
                      <option value="500">5% (2.5% CGST + 2.5% SGST)</option>
                      <option value="1200">12% (6% CGST + 6% SGST)</option>
                      <option value="1800">18% (9% CGST + 9% SGST)</option>
                      <option value="2800">28% (14% CGST + 14% SGST)</option>
                    </select>
                  </div>

                  <div>
                    <label className="form-label">Outlet GSTIN (15 chars)</label>
                    <input
                      type="text"
                      className="form-input"
                      maxLength={15}
                      value={outletGstinInput}
                      onChange={(e) => setOutletGstinInput(e.target.value.toUpperCase())}
                      placeholder="15-char GSTIN (optional)"
                      style={{ fontFamily: 'monospace' }}
                    />
                  </div>

                  <div>
                    <label className="form-label">FSSAI License No. (14 digits)</label>
                    <input
                      type="text"
                      className="form-input"
                      maxLength={14}
                      value={outletFssaiInput}
                      onChange={(e) => setOutletFssaiInput(e.target.value)}
                      placeholder="14-digit FSSAI (optional)"
                      style={{ fontFamily: 'monospace' }}
                    />
                  </div>

                  <div>
                    <label className="form-label">Counter POS UPI VPA</label>
                    <input
                      type="text"
                      className="form-input"
                      value={outletUpiVpaInput}
                      onChange={(e) => setOutletUpiVpaInput(e.target.value)}
                      placeholder="merchant@bank (optional)"
                    />
                  </div>

                  <div>
                    <label className="form-label">Counter UPI Payee Name</label>
                    <input
                      type="text"
                      className="form-input"
                      maxLength={80}
                      value={outletUpiMerchantInput}
                      onChange={(e) => setOutletUpiMerchantInput(e.target.value)}
                      placeholder="Displayed on UPI apps"
                    />
                  </div>

                  <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                    <button
                      type="submit"
                      className="btn-primary"
                      disabled={savingOutletTax}
                      style={{ width: '100%' }}
                    >
                      {savingOutletTax ? 'Saving...' : '💾 Save GST & Counter UPI'}
                    </button>
                  </div>
                </form>
              </div>

              {/* CARD 4: FLOOR ATTENTION & BILL WAIT THRESHOLDS */}
              <div className="glass-card" style={{ padding: '20px', gridColumn: '1 / -1' }}>
                <div style={{ marginBottom: '12px' }}>
                  <h3 style={{ fontSize: '1.05rem', fontWeight: 700, marginBottom: '4px' }}>
                    Floor Attention &amp; Bill Wait SLA Thresholds — {currentOutlet.name}
                  </h3>
                  <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', margin: 0 }}>
                    Configured per outlet in PostgreSQL. Triggers pulsing overdue alerts on the Staff Floor Plan when tables exceed seated or bill-wait durations.
                  </p>
                </div>

                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!currentOutlet.id || savingThresholds) return;
                    const parsedAttention = Number.parseInt(attentionThresholdInput, 10);
                    const parsedBill = Number.parseInt(billThresholdInput, 10);
                    if (!Number.isInteger(parsedAttention) || parsedAttention < 5 || parsedAttention > 360) {
                      showToast('⚠️ Dining Attention Threshold must be between 5 and 360 minutes.');
                      return;
                    }
                    if (!Number.isInteger(parsedBill) || parsedBill < 1 || parsedBill > 180) {
                      showToast('⚠️ Bill Wait Alert Threshold must be between 1 and 180 minutes.');
                      return;
                    }
                    setSavingThresholds(true);
                    try {
                      const res = await consoleAuthFetch(
                        `/api/v1/console/outlets/${encodeURIComponent(currentOutlet.id)}`,
                        {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({
                            attentionThresholdMinutes: parsedAttention,
                            billAttentionThresholdMinutes: parsedBill,
                          }),
                        },
                      );
                      if (!res.ok) {
                        const err = await res.json().catch(() => null);
                        showToast(`⚠️ ${err?.detail || err?.message || 'Failed to save SLA thresholds'}`);
                        return;
                      }
                      const updated = await res.json().catch(() => null);
                      const nextAttention = Number(
                        updated?.attention_threshold_minutes ?? parsedAttention,
                      );
                      const nextBill = Number(
                        updated?.bill_attention_threshold_minutes ?? parsedBill,
                      );
                      setOutletsList((prev) =>
                        prev.map((o) =>
                          o.id === currentOutlet.id
                            ? {
                                ...o,
                                attentionThresholdMinutes: nextAttention,
                                billAttentionThresholdMinutes: nextBill,
                              }
                            : o,
                        ),
                      );
                      showToast(
                        `✓ Saved SLA thresholds for ${currentOutlet.name} (${nextAttention}m dining · ${nextBill}m bill wait)`,
                      );
                    } catch {
                      showToast('⚠️ Network error saving outlet SLA thresholds.');
                    } finally {
                      setSavingThresholds(false);
                    }
                  }}
                  style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', alignItems: 'end' }}
                >
                  <div>
                    <label className="form-label" htmlFor="owner-attention-threshold">
                      Dining Attention Threshold (mins)
                    </label>
                    <input
                      id="owner-attention-threshold"
                      type="number"
                      min={5}
                      max={360}
                      required
                      placeholder="e.g. 45"
                      value={attentionThresholdInput}
                      onChange={(e) => setAttentionThresholdInput(e.target.value)}
                      className="form-input"
                    />
                  </div>
                  <div>
                    <label className="form-label" htmlFor="owner-bill-threshold">
                      Bill Wait Alert Threshold (mins)
                    </label>
                    <input
                      id="owner-bill-threshold"
                      type="number"
                      min={1}
                      max={180}
                      required
                      placeholder="e.g. 15"
                      value={billThresholdInput}
                      onChange={(e) => setBillThresholdInput(e.target.value)}
                      className="form-input"
                    />
                  </div>
                  <div>
                    <button
                      type="submit"
                      disabled={savingThresholds || !currentOutlet.id}
                      className="btn-primary"
                      style={{ padding: '10px 18px', fontSize: '0.85rem', width: '100%' }}
                    >
                      {savingThresholds ? 'Saving Thresholds...' : '⏱️ Save Floor Thresholds'}
                    </button>
                  </div>
                </form>
              </div>

              {/* Card 5: Multi-Station KDS Configuration (PostgreSQL-backed) */}
              {entitlementsLoaded && !hasFeature(FeatureKey.MULTI_STATION_KDS) ? (
                <div className="dashboard-card" style={{ marginTop: '20px', opacity: 0.85 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <div>
                      <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                        🍳 Kitchen Stations (Multi-Station KDS)
                      </h3>
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
                        Route dishes to dedicated prep screens and filter KDS views by station. Upgrade your plan to unlock <code>MULTI_STATION_KDS</code>.
                      </p>
                    </div>
                    <span className="pill-badge" style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}>
                      🔒 Plan Feature Required
                    </span>
                  </div>
                </div>
              ) : (
                <div className="dashboard-card" style={{ marginTop: '20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '14px', flexWrap: 'wrap', gap: '12px' }}>
                    <div>
                      <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                        🍳 Kitchen Stations — {currentOutlet.name}
                      </h3>
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
                        Define kitchen stations stored in PostgreSQL for this outlet and assign dishes in Menu Catalog for automated Multi-Station KDS routing.
                      </p>
                    </div>
                    <span className="pill-badge" style={{ background: 'rgba(14, 165, 233, 0.14)', color: '#38bdf8' }}>
                      {kitchenStations.length} Station{kitchenStations.length === 1 ? '' : 's'} Configured
                    </span>
                  </div>

                  {/* Create Station Form */}
                  <form
                    onSubmit={handleCreateStation}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(160px, 1.5fr) minmax(110px, 1fr) 90px 90px auto',
                      gap: '10px',
                      alignItems: 'end',
                      marginBottom: '18px',
                    }}
                  >
                    <div>
                      <label className="form-label" htmlFor="new-station-name">Station Name</label>
                      <input
                        id="new-station-name"
                        type="text"
                        placeholder="Station name"
                        value={newStationName}
                        onChange={(e) => setNewStationName(e.target.value)}
                        className="form-input"
                        required
                      />
                    </div>
                    <div>
                      <label className="form-label" htmlFor="new-station-code">Station Code</label>
                      <input
                        id="new-station-code"
                        type="text"
                        placeholder="CODE"
                        value={newStationCode}
                        onChange={(e) => setNewStationCode(e.target.value.toUpperCase())}
                        className="form-input"
                        required
                      />
                    </div>
                    <div>
                      <label className="form-label" htmlFor="new-station-color">Badge Color</label>
                      <input
                        id="new-station-color"
                        type="color"
                        value={newStationColor}
                        onChange={(e) => setNewStationColor(e.target.value)}
                        className="form-input"
                        style={{ padding: '4px', height: '38px', cursor: 'pointer' }}
                      />
                    </div>
                    <div>
                      <label className="form-label" htmlFor="new-station-order">Order</label>
                      <input
                        id="new-station-order"
                        type="number"
                        min={0}
                        value={newStationSortOrder}
                        onChange={(e) => setNewStationSortOrder(e.target.value)}
                        className="form-input"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={savingStation || !selectedOutletId}
                      className="btn-primary"
                      style={{ height: '38px', padding: '0 16px', whiteSpace: 'nowrap' }}
                    >
                      {savingStation ? 'Saving...' : '+ Add Station'}
                    </button>
                  </form>

                  {/* Configured Stations List */}
                  {stationsLoading ? (
                    <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', padding: '12px 0' }}>
                      Loading kitchen stations...
                    </div>
                  ) : kitchenStations.length === 0 ? (
                    <div
                      style={{
                        padding: '16px',
                        borderRadius: '10px',
                        border: '1px dashed rgba(255,255,255,0.12)',
                        color: 'var(--text-muted)',
                        fontSize: '0.84rem',
                      }}
                    >
                      No kitchen stations configured for this outlet yet. Add your first station above to route dishes on the KDS.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {kitchenStations.map((st) => {
                        const isEditing = editingStationId === st.id;
                        return (
                          <div
                            key={st.id}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '12px',
                              padding: '10px 14px',
                              borderRadius: '10px',
                              background: 'rgba(15, 23, 42, 0.55)',
                              border: '1px solid rgba(255, 255, 255, 0.08)',
                              flexWrap: 'wrap',
                            }}
                          >
                            {isEditing ? (
                              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', flex: 1 }}>
                                <input
                                  type="text"
                                  value={editingStationDraft.name}
                                  onChange={(e) => setEditingStationDraft((d) => ({ ...d, name: e.target.value }))}
                                  className="form-input"
                                  style={{ maxWidth: '170px' }}
                                  aria-label="Edit station name"
                                />
                                <input
                                  type="text"
                                  value={editingStationDraft.code}
                                  onChange={(e) => setEditingStationDraft((d) => ({ ...d, code: e.target.value.toUpperCase() }))}
                                  className="form-input"
                                  style={{ maxWidth: '110px' }}
                                  aria-label="Edit station code"
                                />
                                <input
                                  type="color"
                                  value={editingStationDraft.colorHex}
                                  onChange={(e) => setEditingStationDraft((d) => ({ ...d, colorHex: e.target.value }))}
                                  className="form-input"
                                  style={{ width: '54px', padding: '2px', height: '34px' }}
                                  aria-label="Edit station color"
                                />
                                <input
                                  type="number"
                                  min={0}
                                  value={editingStationDraft.sortOrder}
                                  onChange={(e) => setEditingStationDraft((d) => ({ ...d, sortOrder: e.target.value }))}
                                  className="form-input"
                                  style={{ width: '74px' }}
                                  aria-label="Edit station sort order"
                                />
                                <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.8rem', color: '#cbd5e1' }}>
                                  <input
                                    type="checkbox"
                                    checked={editingStationDraft.isActive}
                                    onChange={(e) => setEditingStationDraft((d) => ({ ...d, isActive: e.target.checked }))}
                                  />
                                  Active
                                </label>
                                <button
                                  type="button"
                                  disabled={savingStation}
                                  onClick={() => handleSaveEditStation(st.id)}
                                  className="btn-primary"
                                  style={{ padding: '6px 12px', fontSize: '0.78rem' }}
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingStationId(null)}
                                  className="btn-secondary"
                                  style={{ padding: '6px 12px', fontSize: '0.78rem' }}
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                                  <span
                                    style={{
                                      width: '12px',
                                      height: '12px',
                                      borderRadius: '999px',
                                      background: st.colorHex,
                                      display: 'inline-block',
                                    }}
                                  />
                                  <strong style={{ color: '#f8fafc', fontSize: '0.92rem' }}>{st.name}</strong>
                                  <span
                                    style={{
                                      padding: '2px 7px',
                                      borderRadius: '5px',
                                      fontSize: '0.72rem',
                                      fontWeight: 800,
                                      background: `${st.colorHex}22`,
                                      color: st.colorHex,
                                      border: `1px solid ${st.colorHex}55`,
                                    }}
                                  >
                                    {st.code}
                                  </span>
                                  <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                                    Sort #{st.sortOrder}
                                    {typeof st.assignedItemsCount === 'number'
                                      ? ` · ${st.assignedItemsCount} dish${st.assignedItemsCount === 1 ? '' : 'es'}`
                                      : ''}
                                  </span>
                                  {!st.isActive && (
                                    <span style={{ fontSize: '0.7rem', color: '#f87171', fontWeight: 700 }}>
                                      (Inactive)
                                    </span>
                                  )}
                                </div>
                                <div style={{ display: 'flex', gap: '6px' }}>
                                  <button
                                    type="button"
                                    onClick={() => handleStartEditStation(st)}
                                    className="btn-secondary"
                                    style={{ padding: '5px 10px', fontSize: '0.76rem' }}
                                  >
                                    ✏️ Edit
                                  </button>
                                  <button
                                    type="button"
                                    disabled={savingStation}
                                    onClick={() => handleDeleteStation(st)}
                                    style={{
                                      padding: '5px 10px',
                                      borderRadius: '6px',
                                      background: 'rgba(239, 68, 68, 0.14)',
                                      border: '1px solid rgba(239, 68, 68, 0.35)',
                                      color: '#f87171',
                                      fontSize: '0.76rem',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    🗑️ Delete
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Card 6: Red-Flag Alert Thresholds (Phase 3 — PostgreSQL-backed) */}
              {entitlementsLoaded && !hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS) ? (
                <div className="dashboard-card" style={{ marginTop: '20px', opacity: 0.85 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <div>
                      <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                        🚨 Operational Red-Flag Alert Thresholds
                      </h3>
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
                        Configure per-outlet KOT delay, prep SLA multiplier, void spike, and table occupancy thresholds. Upgrade plan to unlock <code>OWNER_RED_FLAG_ALERTS</code>.
                      </p>
                    </div>
                    <span className="pill-badge" style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}>
                      🔒 Plan Feature Required
                    </span>
                  </div>
                </div>
              ) : (
                <div className="dashboard-card" style={{ marginTop: '20px' }}>
                  <div style={{ marginBottom: '14px' }}>
                    <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
                      🚨 Operational Red-Flag Alert Thresholds — {currentOutlet.name}
                    </h3>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
                      Stored per outlet in PostgreSQL (`outlet_alert_thresholds`). Triggers Executive Dashboard red-flag alerts with full audit logging.
                    </p>
                  </div>

                  {loadingAlertThresholds ? (
                    <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', padding: '10px 0' }}>
                      Loading outlet alert thresholds...
                    </div>
                  ) : (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!currentOutlet.id || savingAlertThresholds) return;
                        const unstartedKotMinutes = Number.parseInt(unstartedKotInput, 10);
                        const prepSlaPct = Number.parseInt(prepSlaPctInput, 10);
                        const postFireVoidSpikeCount = Number.parseInt(voidSpikeCountInput, 10);
                        const voidSpikeRupees = Number.parseInt(voidSpikeValueRupeesInput, 10);
                        const prolongedOccupancyMinutes = Number.parseInt(alertProlongedOccupancyInput, 10);
                        const unclosedBillMinutes = Number.parseInt(alertUnclosedBillInput, 10);

                        if (!Number.isInteger(unstartedKotMinutes) || unstartedKotMinutes < 1 || unstartedKotMinutes > 120) {
                          showToast('⚠️ Unstarted KOT delay must be between 1 and 120 minutes.');
                          return;
                        }
                        if (!Number.isInteger(prepSlaPct) || prepSlaPct < 50 || prepSlaPct > 300) {
                          showToast('⚠️ Prep SLA trigger must be between 50% and 300%.');
                          return;
                        }
                        if (!Number.isInteger(postFireVoidSpikeCount) || postFireVoidSpikeCount < 1 || postFireVoidSpikeCount > 100) {
                          showToast('⚠️ Void spike count must be between 1 and 100.');
                          return;
                        }
                        if (!Number.isInteger(voidSpikeRupees) || voidSpikeRupees < 0) {
                          showToast('⚠️ Void spike value (₹) must be 0 or greater.');
                          return;
                        }
                        if (!Number.isInteger(prolongedOccupancyMinutes) || prolongedOccupancyMinutes < 5 || prolongedOccupancyMinutes > 360) {
                          showToast('⚠️ Prolonged occupancy threshold must be between 5 and 360 minutes.');
                          return;
                        }
                        if (!Number.isInteger(unclosedBillMinutes) || unclosedBillMinutes < 1 || unclosedBillMinutes > 180) {
                          showToast('⚠️ Unclosed bill threshold must be between 1 and 180 minutes.');
                          return;
                        }

                        setSavingAlertThresholds(true);
                        try {
                          const res = await consoleAuthFetch('/api/v1/console/alerts/thresholds', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              outletId: currentOutlet.id,
                              unstartedKotMinutes,
                              prepSlaBreachMultiplierBps: prepSlaPct * 100,
                              postFireVoidSpikeCount,
                              postFireVoidValueSpikePaise: voidSpikeRupees * 100,
                              prolongedOccupancyMinutes,
                              unclosedBillMinutes,
                            }),
                          });
                          if (!res.ok) {
                            const err = await res.json().catch(() => null);
                            showToast(`⚠️ ${err?.detail || err?.message || 'Failed to save red-flag thresholds'}`);
                            return;
                          }
                          const saved = await res.json();
                          setUnstartedKotInput(String(saved.unstartedKotMinutes));
                          setPrepSlaPctInput(String(Math.round(Number(saved.prepSlaBreachMultiplierBps) / 100)));
                          setVoidSpikeCountInput(String(saved.postFireVoidSpikeCount));
                          setVoidSpikeValueRupeesInput(String(Math.round(Number(saved.postFireVoidValueSpikePaise) / 100)));
                          setAlertProlongedOccupancyInput(String(saved.prolongedOccupancyMinutes));
                          setAlertUnclosedBillInput(String(saved.unclosedBillMinutes));
                          setOutletsList((prev) =>
                            prev.map((o) =>
                              o.id === currentOutlet.id
                                ? {
                                    ...o,
                                    attentionThresholdMinutes: saved.prolongedOccupancyMinutes,
                                    billAttentionThresholdMinutes: saved.unclosedBillMinutes,
                                  }
                                : o,
                            ),
                          );
                          setAlertThresholdsRefreshCounter((c) => c + 1);
                          showToast(`✓ Saved red-flag alert thresholds for ${currentOutlet.name}`);
                        } catch {
                          showToast('⚠️ Network error saving red-flag thresholds.');
                        } finally {
                          setSavingAlertThresholds(false);
                        }
                      }}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                        gap: '14px',
                        alignItems: 'end',
                      }}
                    >
                      <div>
                        <label className="form-label" htmlFor="alert-thresh-unstarted-kot">
                          Unstarted KOT Delay (mins)
                        </label>
                        <input
                          id="alert-thresh-unstarted-kot"
                          type="number"
                          min={1}
                          max={120}
                          required
                          value={unstartedKotInput}
                          onChange={(e) => setUnstartedKotInput(e.target.value)}
                          className="form-input"
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="alert-thresh-prep-pct">
                          Prep SLA Trigger (% of Prep Time)
                        </label>
                        <input
                          id="alert-thresh-prep-pct"
                          type="number"
                          min={50}
                          max={300}
                          step={5}
                          required
                          value={prepSlaPctInput}
                          onChange={(e) => setPrepSlaPctInput(e.target.value)}
                          className="form-input"
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="alert-thresh-void-count">
                          Post-Fire Void Spike Count
                        </label>
                        <input
                          id="alert-thresh-void-count"
                          type="number"
                          min={1}
                          max={100}
                          required
                          value={voidSpikeCountInput}
                          onChange={(e) => setVoidSpikeCountInput(e.target.value)}
                          className="form-input"
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="alert-thresh-void-rupees">
                          Void Value Spike Threshold (₹)
                        </label>
                        <input
                          id="alert-thresh-void-rupees"
                          type="number"
                          min={0}
                          required
                          value={voidSpikeValueRupeesInput}
                          onChange={(e) => setVoidSpikeValueRupeesInput(e.target.value)}
                          className="form-input"
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="alert-thresh-prolonged-occ">
                          Prolonged Occupancy (mins)
                        </label>
                        <input
                          id="alert-thresh-prolonged-occ"
                          type="number"
                          min={5}
                          max={360}
                          required
                          value={alertProlongedOccupancyInput}
                          onChange={(e) => setAlertProlongedOccupancyInput(e.target.value)}
                          className="form-input"
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="alert-thresh-unclosed-bill">
                          Unclosed Bill Alert (mins)
                        </label>
                        <input
                          id="alert-thresh-unclosed-bill"
                          type="number"
                          min={1}
                          max={180}
                          required
                          value={alertUnclosedBillInput}
                          onChange={(e) => setAlertUnclosedBillInput(e.target.value)}
                          className="form-input"
                        />
                      </div>
                      <div>
                        <button
                          type="submit"
                          disabled={savingAlertThresholds || !currentOutlet.id}
                          className="btn-primary"
                          style={{ padding: '10px 18px', fontSize: '0.85rem', width: '100%' }}
                        >
                          {savingAlertThresholds ? 'Saving...' : '🚨 Save Red-Flag Thresholds'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {/* Card 7: Thermal Printers & Print Bridge (Phase 6 — PostgreSQL-backed) */}
              <PrinterBridgeSettingsCard
                outletId={currentOutlet.id}
                outletName={currentOutlet.name}
                kitchenStations={kitchenStations}
                entitlementsLoaded={entitlementsLoaded}
                hasFeature={hasFeature}
                onToast={showToast}
              />
            </div>
          )}
        </main>
      </div>

      {/* PRINTABLE GST TAX INVOICE MODAL */}
      {selectedInvoiceModal && (
        <div className="modal-overlay" onClick={() => setSelectedInvoiceModal(null)}>
          <div
            className="modal-content"
            style={{ maxWidth: '600px', background: '#fff', color: '#000', padding: '30px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ textAlign: 'center', borderBottom: '2px solid #000', paddingBottom: '16px', marginBottom: '16px' }}>
              <h2 style={{ fontSize: '1.4rem', fontWeight: 900, color: '#000' }}>{orgDetails.name || currentOutlet.name || 'DineFlow Restaurant'}</h2>
              <div style={{ fontSize: '0.8rem' }}>{currentOutlet.address}</div>
              <div style={{ fontSize: '0.8rem', fontWeight: 700 }}>GSTIN: {selectedInvoiceModal.sellerGstin}</div>
              <div style={{ fontSize: '0.75rem', marginTop: '4px', textTransform: 'uppercase', letterSpacing: '1px', fontWeight: 800 }}>
                TAX INVOICE (B2C)
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '14px' }}>
              <div>
                <div><strong>Invoice No:</strong> {selectedInvoiceModal.invoiceNumber}</div>
                <div><strong>Date & Time:</strong> {selectedInvoiceModal.issuedAt}</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div><strong>Customer:</strong> {selectedInvoiceModal.buyerName}</div>
                <div><strong>Table:</strong> {selectedInvoiceModal.tableNumber}</div>
                <div><strong>Payment:</strong> {selectedInvoiceModal.paymentMethod}</div>
              </div>
            </div>

            <div style={{ borderTop: '1px solid #ccc', borderBottom: '1px solid #ccc', padding: '12px 0', marginBottom: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '6px' }}>
                <span>Subtotal (Net of Taxes):</span>
                <span>{formatPaise(selectedInvoiceModal.subtotalPaise)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '6px' }}>
                <span>Central GST (CGST @ 2.5%):</span>
                <span>{formatPaise(selectedInvoiceModal.cgstPaise)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem' }}>
                <span>State GST (SGST @ 2.5%):</span>
                <span>{formatPaise(selectedInvoiceModal.sgstPaise)}</span>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '1.2rem', fontWeight: 900, marginBottom: '24px' }}>
              <span>Total Paid:</span>
              <span>{formatPaise(selectedInvoiceModal.totalPaise)}</span>
            </div>

            <div style={{ textAlign: 'center', fontSize: '0.75rem', color: '#666', borderTop: '1px solid #eee', paddingTop: '12px' }}>
              Thank you for dining with Royal Spice Bistro! We look forward to serving you again.
            </div>

            <div style={{ display: 'flex', gap: '8px', marginTop: '20px' }}>
              <button
                onClick={() => window.print()}
                style={{
                  flex: 1,
                  background: '#000',
                  color: '#fff',
                  padding: '10px',
                  borderRadius: '6px',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                🖨 Print Official Invoice
              </button>
              <button
                onClick={() => setSelectedInvoiceModal(null)}
                style={{
                  background: '#eee',
                  color: '#000',
                  padding: '10px 16px',
                  borderRadius: '6px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================
          ADD NEW TABLE MODAL
          ======================================================== */}
      {showAddTableModal && (
        <div className="modal-overlay" onClick={() => setShowAddTableModal(false)}>
          <div className="modal-content" style={{ maxWidth: '440px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>🪑 Add Dining Table</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                  Create a new physical dining table for {currentOutlet.name || 'this outlet'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddTableModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '20px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleAddTable} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label className="form-label">Table Number / Label *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. T01, T12, Patio-1"
                  value={newTableNumber}
                  onChange={(e) => setNewTableNumber(e.target.value)}
                  className="form-input"
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Capacity (Guests) *</label>
                  <input
                    type="number"
                    min="1"
                    max="50"
                    required
                    value={newTableCapacity}
                    onChange={(e) => setNewTableCapacity(e.target.value)}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Dining Section *</label>
                  <select
                    value={diningSections.length === 0 ? '__NEW__' : newTableSection}
                    onChange={(e) => setNewTableSection(e.target.value)}
                    className="form-input"
                  >
                    {diningSections.map((sec) => (
                      <option key={sec.id} value={sec.name}>
                        {sec.name}
                      </option>
                    ))}
                    <option value="__NEW__">+ Create New Section…</option>
                  </select>
                </div>
              </div>

              {(diningSections.length === 0 || newTableSection === '__NEW__') && (
                <div>
                  <label className="form-label">New Dining Section Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Main Dining Hall, Courtyard, Rooftop"
                    value={customTableSection}
                    onChange={(e) => setCustomTableSection(e.target.value)}
                    className="form-input"
                  />
                </div>
              )}

              <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                <button type="submit" className="btn-primary" style={{ flex: 1, padding: '12px' }}>
                  🪑 Save & Generate QR Token
                </button>
                <button
                  type="button"
                  onClick={() => setShowAddTableModal(false)}
                  className="btn-secondary"
                  style={{ padding: '12px 18px' }}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================
          CREATE PROMOTIONAL COUPON MODAL
          ======================================================== */}
      {showCreateCouponModal && (
        <div className="modal-overlay" onClick={() => setShowCreateCouponModal(false)}>
          <div className="modal-content" style={{ maxWidth: '480px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>🎟️ Create Promotional Coupon</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                  Create discount voucher for {currentOutlet.name || 'this outlet'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateCouponModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '20px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateCoupon} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label className="form-label">Coupon Code *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. WELCOME50, FESTIVE20"
                  value={couponCode}
                  onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                  className="form-input"
                  style={{ textTransform: 'uppercase', letterSpacing: '1px', fontWeight: 800 }}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Discount Type *</label>
                  <select
                    value={couponType}
                    onChange={(e) => setCouponType(e.target.value as 'FLAT' | 'PERCENTAGE')}
                    className="form-input"
                  >
                    <option value="PERCENTAGE">Percentage (%)</option>
                    <option value="FLAT">Flat Amount (₹)</option>
                  </select>
                </div>
                <div>
                  <label className="form-label">
                    {couponType === 'FLAT' ? 'Discount Amount (₹) *' : 'Discount Percentage (%) *'}
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    required
                    value={couponValueInput}
                    onChange={(e) => setCouponValueInput(e.target.value)}
                    className="form-input"
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Min Spend (₹)</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={couponMinSpendRupees}
                    onChange={(e) => setCouponMinSpendRupees(e.target.value)}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Max Discount Cap (₹, 0 = no cap)</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={couponMaxCapRupees}
                    onChange={(e) => setCouponMaxCapRupees(e.target.value)}
                    className="form-input"
                  />
                </div>
              </div>

              <div>
                <label className="form-label">Validity Window (Days)</label>
                <input
                  type="number"
                  min="1"
                  max="1825"
                  step="1"
                  value={couponValidityDays}
                  onChange={(e) => setCouponValidityDays(e.target.value)}
                  className="form-input"
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                <button type="submit" className="btn-primary" style={{ flex: 1, padding: '12px' }}>
                  🎟️ Save Coupon in PostgreSQL
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreateCouponModal(false)}
                  className="btn-secondary"
                  style={{ padding: '12px 18px' }}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* QR STAND PREVIEW MODAL */}
      {(qrModalData || qrModalTable) && (
        <div className="modal-overlay" onClick={() => { setQrModalData(null); setQrModalTable(null); }}>
          <div
            className="modal-content"
            style={{ maxWidth: '440px', textAlign: 'center', background: '#0f172a', border: '1px solid var(--accent-cyan)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ fontSize: '1.3rem', fontWeight: 900, marginBottom: '4px' }}>
              Table Stand: {qrModalData?.table.number || qrModalTable?.number}
            </h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', marginBottom: '18px' }}>
              {(qrModalData?.table.section || qrModalTable?.section)} · Token v{qrModalData?.table.qrTokenVersion || qrModalTable?.qrTokenVersion}
            </p>

            {/* Stand Graphic */}
            <div
              style={{
                background: '#fff',
                padding: '24px',
                borderRadius: '16px',
                display: 'inline-block',
                boxShadow: '0 10px 30px rgba(0,0,0,0.5)',
                color: '#000',
                marginBottom: '20px',
                maxWidth: '280px',
              }}
            >
              <div style={{ fontWeight: 900, fontSize: '1rem', marginBottom: '4px' }}>
                {orgDetails.name || currentOutlet.name || 'DINEFLOW BISTRO'}
              </div>
              <div style={{ fontSize: '0.75rem', color: '#666', marginBottom: '12px' }}>Scan to View Menu &amp; Order</div>
              <div
                style={{
                  width: '180px',
                  height: '180px',
                  background: '#000',
                  margin: '0 auto',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#fff',
                  fontSize: '11px',
                  fontWeight: 800,
                  borderRadius: '8px',
                  flexDirection: 'column',
                  padding: '8px',
                  wordBreak: 'break-all',
                }}
              >
                <span>[ QR CODE: TABLE {qrModalData?.table.number || qrModalTable?.number} ]</span>
                <span style={{ fontSize: '9px', color: '#aaa', marginTop: '6px' }}>HMAC Verified</span>
              </div>
              <div style={{ fontWeight: 900, fontSize: '1.4rem', marginTop: '12px' }}>
                TABLE {qrModalData?.table.number || qrModalTable?.number}
              </div>
              {qrModalData?.scanUrl && (
                <div style={{ fontSize: '0.68rem', color: '#666', marginTop: '6px', wordBreak: 'break-all' }}>
                  {qrModalData.scanUrl}
                </div>
              )}
            </div>

            <button onClick={() => { setQrModalData(null); setQrModalTable(null); }} className="btn-secondary" style={{ width: '100%' }}>
              Close Preview
            </button>
          </div>
        </div>
      )}

      {/* ========================================================
          ADD NEW HOTEL / RESTAURANT MODAL
          ======================================================== */}
      {showAddHotelModal && (
        <div className="modal-overlay" onClick={() => setShowAddHotelModal(false)}>
          <div className="modal-content" style={{ maxWidth: '480px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>🏨 Add New Hotel / Restaurant</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                  Add a new restaurant outlet to your DineFlow organization
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddHotelModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '20px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateHotel} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label className="form-label">Hotel / Restaurant Full Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Royal Spice Heritage Palace"
                  value={hotelName}
                  onChange={(e) => setHotelName(e.target.value)}
                  className="form-input"
                />
              </div>

              <div>
                <label className="form-label">Display Short Name</label>
                <input
                  type="text"
                  placeholder="e.g. Heritage Palace"
                  value={hotelShortName}
                  onChange={(e) => setHotelShortName(e.target.value)}
                  className="form-input"
                />
              </div>

              <div>
                <label className="form-label">Address & Location</label>
                <input
                  type="text"
                  placeholder="e.g. 80ft Road, 4th Block, Koramangala, Bengaluru"
                  value={hotelAddress}
                  onChange={(e) => setHotelAddress(e.target.value)}
                  className="form-input"
                />
              </div>

              <div>
                <label className="form-label">Contact Phone</label>
                <input
                  type="text"
                  placeholder="e.g. +91 80 4123 5678"
                  value={hotelPhone}
                  onChange={(e) => setHotelPhone(e.target.value)}
                  className="form-input"
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', marginTop: '12px' }}>
                <button type="submit" className="btn-primary" style={{ flex: 1, padding: '12px' }}>
                  🏨 Create Hotel & Initialize Tables
                </button>
                <button
                  type="button"
                  onClick={() => setShowAddHotelModal(false)}
                  className="btn-secondary"
                  style={{ padding: '12px 18px' }}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================
          ADD / EDIT STAFF CREDENTIALS MODAL (OWNER SET)
          ======================================================== */}
      {showStaffModal && (
        <div className="modal-overlay" onClick={() => setShowStaffModal(false)}>
          <div className="modal-content" style={{ maxWidth: '520px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>
                  {editingStaff ? '✏️ Edit Staff Credentials' : '➕ Add Staff Member'}
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                  Only the Owner assigns or changes staff role, username, and password
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowStaffModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '20px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            {staffModalError && (
              <div
                style={{
                  background: 'rgba(244, 63, 94, 0.15)',
                  border: '1px solid var(--accent-rose)',
                  color: '#fff',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  fontSize: '0.82rem',
                  marginBottom: '12px',
                }}
              >
                ⚠️ {staffModalError}
              </div>
            )}

            <form onSubmit={handleSaveStaff} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '12px', alignItems: 'center' }}>
                <div>
                  <label className="form-label">Avatar</label>
                  <select
                    value={staffAvatar}
                    onChange={(e) => setStaffAvatar(e.target.value)}
                    style={{
                      background: 'rgba(15, 23, 42, 0.9)',
                      color: '#fff',
                      fontSize: '22px',
                      padding: '8px',
                      borderRadius: '8px',
                      border: '1px solid var(--border-light)',
                    }}
                  >
                    {['👨‍💼', '👨‍🍳', '👩‍💼', '🧑‍🍳', '🤵', '👤', '👩‍🍳', '👮'].map((em) => (
                      <option key={em} value={em}>
                        {em}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="form-label">Staff Full Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Rajesh Kumar"
                    value={staffName}
                    onChange={(e) => setStaffName(e.target.value)}
                    className="form-input"
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Hotel / Restaurant Assignment</label>
                  <select
                    value={staffOutletId}
                    onChange={(e) => setStaffOutletId(e.target.value)}
                    className="form-input"
                  >
                    <option value="ALL">🌐 All Outlets (Org-Wide)</option>
                    {outletsList.map((o) => (
                      <option key={o.id} value={o.id}>
                        📍 {o.shortName || o.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="form-label">Assigned Role *</label>
                  <select
                    value={staffRole}
                    onChange={(e) => setStaffRole(e.target.value as StaffMember['role'])}
                    className="form-input"
                  >
                    <option value="CAPTAIN">👨‍💼 Captain</option>
                    <option value="KITCHEN">👨‍🍳 Kitchen Chef / Cook</option>
                    <option value="CASHIER">👩‍💼 Cashier / POS</option>
                    <option value="WAITER">🤵 Waiter / Server</option>
                    <option value="MANAGER">👔 Branch Manager</option>
                    <option value="OWNER">👑 Owner</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Login Username *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. rajesh1"
                    value={staffUsername}
                    onChange={(e) => setStaffUsername(e.target.value)}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">
                    {editingStaff ? 'New Password (optional)' : 'Password *'}
                  </label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showStaffModalPass ? 'text' : 'password'}
                      required={!editingStaff}
                      minLength={4}
                      placeholder={editingStaff ? 'Blank = keep existing' : 'Min 4 characters'}
                      value={staffPassword}
                      onChange={(e) => setStaffPassword(e.target.value)}
                      className="form-input"
                      style={{ paddingRight: '38px' }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowStaffModalPass(!showStaffModalPass)}
                      style={{
                        position: 'absolute',
                        right: '10px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        fontSize: '14px',
                      }}
                    >
                      {showStaffModalPass ? '🙈' : '👁️'}
                    </button>
                  </div>
                </div>
              </div>

              {editingStaff && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem', color: '#cbd5e1', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={staffIsActive}
                    onChange={(e) => setStaffIsActive(e.target.checked)}
                  />
                  Account Active (uncheck to disable staff login)
                </label>
              )}

              <div>
                <label className="form-label">Phone Number (optional)</label>
                <input
                  type="text"
                  placeholder="e.g. +91 98860 12345"
                  value={staffPhone}
                  onChange={(e) => setStaffPhone(e.target.value)}
                  className="form-input"
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', marginTop: '12px' }}>
                <button
                  type="submit"
                  disabled={staffSaving}
                  className="btn-primary"
                  style={{ flex: 1, padding: '12px', opacity: staffSaving ? 0.7 : 1 }}
                >
                  {staffSaving ? 'Saving...' : '💾 Save Staff Credentials'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowStaffModal(false)}
                  className="btn-secondary"
                  style={{ padding: '12px 18px' }}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <OrderContextModal
        isOpen={selectedOrderDrawer !== null}
        orderId={selectedOrderDrawer?.id ?? null}
        focusItemId={null}
        order={selectedOrderDrawer}
        onClose={() => setSelectedOrderDrawer(null)}
      />

      {/* ========================================================
          TOAST POPUP NOTIFICATION
          ======================================================== */}
      {toastMessage && (
        <div
          style={{
            position: 'fixed',
            bottom: '24px',
            right: '24px',
            background: 'rgba(15, 23, 42, 0.95)',
            border: '1.5px solid var(--accent-cyan)',
            color: '#fff',
            padding: '12px 20px',
            borderRadius: '10px',
            boxShadow: '0 8px 30px rgba(0, 0, 0, 0.5)',
            fontSize: '0.9rem',
            fontWeight: 700,
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
