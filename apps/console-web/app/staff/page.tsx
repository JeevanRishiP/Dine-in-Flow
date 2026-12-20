'use client';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { io, type Socket } from 'socket.io-client';
import {
  getStoredOutlets,
  getStoredStaff,
  getBranchData,
  formatPaise,
  formatOrderDateTime,
  deriveOrderStatusFromItems,
  getLoggedInUser,
  type Outlet,
  type StaffMember,
  type Order,
  type OrderItem,
  type Table,
  type TableFloorStateValue,
  type TableSession,
  type MenuItem,
  type ServiceCall,
  type KitchenStation,
} from '../lib/restaurant-db';
import {
  getConsoleAuthState,
  loginStaffRemote,
  verifyStaffMfaRemote,
  logoutStaffRemote,
  consoleAuthFetch,
  ensureValidConsoleSession,
  startConsoleSessionKeepAlive,
} from '../lib/auth-client';
import { FeatureKey, PrinterPaperWidth } from '@dineflow/contracts';
import { scheduleUndoableAction } from '../lib/undo-queue';
import { useEntitlements } from '../lib/entitlements';
import { ThermalPrintModal } from '../../components/staff/pos/ThermalPrintModal';
import type { PrintJobUi } from '../../components/staff/pos/print-utils';
import MenuCatalogManager from '../components/MenuCatalogManager';
import {
  useStaffStore,
  ROLE_CONFIGS,
  canRoleReadFloorTables,
  applyServiceCallSocketEvent,
  normalizeServiceCallPayload,
  formatServiceCallCancelledToast,
  formatBellRelativeTime,
  formatServiceCallReasonLabel,
  partitionStaffServiceCalls,
  countActiveBellsBadge,
  type StaffTab,
  type StaffDashboardView,
  type RoleWorkstationConfig,
} from '../../store/useStaffStore';
import { StaffSidebar } from '../../components/staff/shared/StaffSidebar';
import { KdsKanbanBoard } from '../../components/staff/kds/KdsKanbanBoard';
import { ServeLaterPromptBanner } from '../../components/staff/kds/ServeLaterPromptBanner';
import { FloorMapView } from '../../components/staff/floor/FloorMapView';
import { CashierPosView } from '../../components/staff/pos/CashierPosView';
import {
  playNewOrderChime,
  playAddOnChime,
  playDishReadyPassChime,
  playServiceBellChime,
  getKdsAudioPrefs,
  setKdsAudioPrefs,
} from '../../components/staff/kds/kds-audio';
import {
  extractFoodPassReadyItems,
  groupFoodPassReadyItems,
  classifyKdsItemCustomizations,
} from '../../components/staff/kds/kds-utils';

export default function StaffWebApp() {
  const router = useRouter();
  const [hasMounted, setHasMounted] = useState(false);

  // Outlet Selection State (hydrated after mount to prevent SSR/CSR mismatch)
  const [outletsList, setOutletsList] = useState<Outlet[]>([]);
  // Outlet Selection State (Zustand: useStaffStore)
  const selectedOutletId = useStaffStore((s) => s.selectedOutletId);
  const setSelectedOutletId = useStaffStore((s) => s.setSelectedOutletId);
  const fallbackOutlet: Outlet = {
    id: selectedOutletId || '',
    orgId: '',
    name: 'Selected Outlet',
    shortName: 'Outlet',
    address: '',
    timezone: 'Asia/Kolkata',
    isActive: true,
  };
  const currentOutlet = outletsList.find((o) => o.id === selectedOutletId) ?? outletsList[0] ?? fallbackOutlet;

  // Staff User State (hydrated after mount)
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const branchData = getBranchData(selectedOutletId);

  const [currentUser, setCurrentUser] = useState<StaffMember | null>(null);
  const [isOwnerMode, setIsOwnerMode] = useState<boolean>(false);
  const {
    entitlements: staffEntitlements,
    hasFeature: staffHasFeature,
  } = useEntitlements(Boolean(currentUser));
  const [diningSections, setDiningSections] = useState<
    Array<{ id: string; name: string; sortOrder: number }>
  >([]);
  const [kitchenStations, setKitchenStations] = useState<KitchenStation[]>([]);
  const [recentBumpedCount, setRecentBumpedCount] = useState<number>(0);

  // KDS KOT Thermal Print Bridge modal state (Phase 6)
  const [kotPrintOpen, setKotPrintOpen] = useState(false);
  const [kotPrintLoading, setKotPrintLoading] = useState(false);
  const [kotPrintError, setKotPrintError] = useState<string | null>(null);
  const [kotPrintJob, setKotPrintJob] = useState<PrintJobUi | null>(null);
  const [kotPrintTarget, setKotPrintTarget] = useState<{
    orderId: string;
    itemId?: string;
    stationId?: string | null;
  } | null>(null);

  const [ownerViewRole, setOwnerViewRole] = useState<StaffMember['role'] | null>(null);

  // Authentication Guard: Keep open tab authenticated indefinitely via rotating refresh tokens;
  // sessionStorage automatically clears when the browser tab/window closes.
  useEffect(() => {
    setOutletsList(getStoredOutlets());
    setStaffList(getStoredStaff());
    const state = getConsoleAuthState();
    const user = getLoggedInUser();
    if (!state || !user) {
      setHasMounted(true);
      router.push('/');
      return;
    }
    setCurrentUser(user);
    useStaffStore.getState().setCurrentUser(user);
    setIsOwnerMode(state.user.role === 'OWNER');
    if (user.outletId) {
      setSelectedOutletId(user.outletId);
    }

    const stopKeepAlive = startConsoleSessionKeepAlive(() => {
      router.push('/');
    });

    void (async () => {
      try {
        const validSession = await ensureValidConsoleSession();
        if (!validSession) {
          router.push('/');
          return;
        }
        const res = await consoleAuthFetch('/api/v1/console/outlets');
        if (!res.ok) return;
        const rows = (await res.json()) as Array<{
          id: string;
          org_id: string;
          name: string;
          address?: string | null;
          timezone?: string | null;
          billing_mode?: 'PAY_UPFRONT' | 'PAY_AT_END' | null;
          prebook_fire_mode?: 'AUTO_ON_TIME' | 'ON_GUEST_CHECKIN' | null;
          prebookFireMode?: 'AUTO_ON_TIME' | 'ON_GUEST_CHECKIN' | null;
          table_sharing_mode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL' | null;
          tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL' | null;
          kitchen_can_mark_served?: boolean | null;
          kitchenCanMarkServed?: boolean | null;
          attention_threshold_minutes?: number | null;
          bill_attention_threshold_minutes?: number | null;
          gst_regime?: 'REGULAR' | 'COMPOSITION' | 'UNREGISTERED' | null;
          gst_mode?: 'EXCLUSIVE' | 'INCLUSIVE' | null;
          default_gst_rate_bps?: number | null;
          gstin?: string | null;
          fssai_number?: string | null;
          upi_vpa?: string | null;
          upi_merchant_name?: string | null;
          is_active?: boolean;
        }>;
        if (!Array.isArray(rows) || rows.length === 0) return;
        const hydrated: Outlet[] = rows.map((o) => ({
          id: o.id,
          orgId: o.org_id,
          name: o.name,
          shortName: o.name,
          address: o.address || '',
          timezone: o.timezone || 'Asia/Kolkata',
          billingMode: o.billing_mode === 'PAY_AT_END' ? 'PAY_AT_END' : 'PAY_UPFRONT',
          prebookFireMode:
            (o as { prebook_fire_mode?: string; prebookFireMode?: string }).prebook_fire_mode === 'ON_GUEST_CHECKIN' ||
            (o as { prebookFireMode?: string }).prebookFireMode === 'ON_GUEST_CHECKIN'
              ? 'ON_GUEST_CHECKIN'
              : 'AUTO_ON_TIME',
          tableSharingMode:
            o.tableSharingMode === 'SHARED_COMMUNAL' ||
            o.table_sharing_mode === 'SHARED_COMMUNAL'
              ? 'SHARED_COMMUNAL'
              : 'PRIVATE_PARTY',
          kitchenCanMarkServed: Boolean(
            o.kitchenCanMarkServed ?? o.kitchen_can_mark_served,
          ),
          attentionThresholdMinutes:
            typeof o.attention_threshold_minutes === 'number'
              ? o.attention_threshold_minutes
              : undefined,
          billAttentionThresholdMinutes:
            typeof o.bill_attention_threshold_minutes === 'number'
              ? o.bill_attention_threshold_minutes
              : undefined,
          gstRegime: o.gst_regime || 'REGULAR',
          gstMode: o.gst_mode || 'EXCLUSIVE',
          defaultGstRateBps:
            typeof o.default_gst_rate_bps === 'number' ? o.default_gst_rate_bps : 500,
          gstin: o.gstin ?? null,
          fssaiNumber: o.fssai_number ?? null,
          upiVpa: o.upi_vpa ?? null,
          upiMerchantName: o.upi_merchant_name ?? null,
          isActive: o.is_active !== false,
        }));
        setOutletsList(hydrated);
        const currentSel = useStaffStore.getState().selectedOutletId;
        if (hydrated[0] && (!currentSel || !hydrated.some((o) => o.id === currentSel))) {
          setSelectedOutletId(hydrated[0].id);
        }
      } catch {
        // Ignore transient network errors during initial outlet hydration
      }
    })();
    setHasMounted(true);
    return () => {
      stopKeepAlive();
    };
  }, [router, setSelectedOutletId]);

  const [isLocked, setIsLocked] = useState(false);
  const [lockMfaToken, setLockMfaToken] = useState('');
  const [lockMfaCode, setLockMfaCode] = useState('');
  const [pinError, setPinError] = useState('');
  const [staffLoginUser, setStaffLoginUser] = useState('');
  const [staffLoginPass, setStaffLoginPass] = useState('');
  const [showStaffPass, setShowStaffPass] = useState(false);
  const [showSwitchUserModal, setShowSwitchUserModal] = useState(false);

  // Active Role Configuration (Owners may preview station views within their own OWNER JWT)
  const currentRole =
    isOwnerMode && ownerViewRole ? ownerViewRole : currentUser?.role || 'CAPTAIN';
  const roleConfig = ROLE_CONFIGS[currentRole] || ROLE_CONFIGS.CAPTAIN;
  const currentRoleRef = useRef(currentRole);
  currentRoleRef.current = currentRole;
  const announcedReadyAtMapRef = useRef<Map<string, number>>(new Map());

  // Sync stored outlets and staff when updated by Owner
  useEffect(() => {
    const handleDataSync = () => {
      setOutletsList(getStoredOutlets());
      setStaffList(getStoredStaff());
    };
    window.addEventListener('dineflow-data-updated', handleDataSync);
    window.addEventListener('storage', handleDataSync);
    return () => {
      window.removeEventListener('dineflow-data-updated', handleDataSync);
      window.removeEventListener('storage', handleDataSync);
    };
  }, []);

  // Global Staff Store State (Zustand: useStaffStore)
  const activeTab = useStaffStore((s) => s.activeTab);
  const activeView = useStaffStore((s) => s.activeView);
  const setActiveTab = useStaffStore((s) => s.setActiveTab);
  const setActiveView = useStaffStore((s) => s.setActiveView);

  const connectionStatus = useStaffStore((s) => s.connectionStatus);
  const setConnectionStatus = useStaffStore((s) => s.setConnectionStatus);
  const pushWebSocketEvent = useStaffStore((s) => s.pushWebSocketEvent);

  const orders = useStaffStore((s) => s.orders);
  const setOrders = useStaffStore((s) => s.setOrders);
  const kdsItems = useStaffStore((s) => s.kdsItems);
  const setKdsItems = useStaffStore((s) => s.setKdsItems);
  const setLastKdsSyncedAt = useStaffStore((s) => s.setLastKdsSyncedAt);
  const tables = useStaffStore((s) => s.tables);
  const setTables = useStaffStore((s) => s.setTables);
  const sessions = useStaffStore((s) => s.sessions);
  const setSessions = useStaffStore((s) => s.setSessions);
  const reservations = useStaffStore((s) => s.reservations);
  const setReservations = useStaffStore((s) => s.setReservations);
  const serveLaterPrompts = useStaffStore((s) => s.serveLaterPrompts);
  const dismissServeLaterPrompt = useStaffStore((s) => s.dismissServeLaterPrompt);
  const markTableCleaned = useStaffStore((s) => s.markTableCleaned);
  const stock = useStaffStore((s) => s.stock);
  const setStock = useStaffStore((s) => s.setStock);
  const calls = useStaffStore((s) => s.calls);
  const setCalls = useStaffStore((s) => s.setCalls);
  const setPayments = useStaffStore((s) => s.setPayments);

  const needsCleaningTableIdsRaw = useStaffStore((s) => s.needsCleaningTableIds);
  const setNeedsCleaningTableIds = useStaffStore((s) => s.setNeedsCleaningTableIds);
  const needsCleaningTableIds = React.useMemo(
    () => new Set(needsCleaningTableIdsRaw),
    [needsCleaningTableIdsRaw],
  );

  const isSoundMuted = useStaffStore((s) => s.isSoundMuted);
  const setIsSoundMuted = useStaffStore((s) => s.setIsSoundMuted);
  const staffToast = useStaffStore((s) => s.staffToast);
  const showStaffToast = useStaffStore((s) => s.showStaffToast);

  // Guard active tab to ensure the staff member only views allowed stations for their role
  useEffect(() => {
    if (!currentUser) return;
    const config = ROLE_CONFIGS[currentRole] || ROLE_CONFIGS.CAPTAIN;
    if (!config.allowedTabs.includes(activeTab)) {
      setActiveTab(config.defaultTab);
    }
  }, [currentRole, currentUser?.id, activeTab, setActiveTab]);

  const [cleaningTableLoading, setCleaningTableLoading] = useState(false);
  const [latestBellAlert, setLatestBellAlert] = useState<ServiceCall | null>(null);
  const [showOthersCalls, setShowOthersCalls] = useState(true);

  const fetchLiveServiceCalls = async () => {
    const authRole = getConsoleAuthState()?.user?.role || currentRole;
    if (!canRoleReadFloorTables(authRole)) {
      return;
    }
    try {
      const targetOutletId = selectedOutletId || currentOutlet?.id || '';
      const querySuffix = targetOutletId
        ? `?outlet_id=${encodeURIComponent(targetOutletId)}`
        : '';
      const res = await consoleAuthFetch(`/api/v1/console/service-calls${querySuffix}`);
      if (!res.ok) return;
      const raw = await res.json().catch(() => []);
      const list = Array.isArray(raw) ? raw : [];
      const normalized = list
        .map(normalizeServiceCallPayload)
        .filter((c): c is ServiceCall => c !== null && c.status !== 'RESOLVED' && c.status !== 'CANCELLED');
      setCalls(normalized);
    } catch {
      // Ignore transient poll errors; WebSocket reconnect will resync.
    }
  };

  const fetchLiveFloor = async () => {
    const authRole = getConsoleAuthState()?.user?.role || currentRole;
    if (!canRoleReadFloorTables(authRole)) {
      return;
    }
    try {
      const targetOutletId = selectedOutletId || currentOutlet?.id || '';
      const querySuffix = targetOutletId
        ? `?outlet_id=${encodeURIComponent(targetOutletId)}`
        : '';
      const [floorRes, sectionsRes] = await Promise.all([
        consoleAuthFetch(`/api/v1/console/tables/floor${querySuffix}`),
        consoleAuthFetch(`/api/v1/console/tables/sections${querySuffix}`),
      ]);

      if (sectionsRes.ok) {
        const secData = await sectionsRes.json();
        if (Array.isArray(secData)) {
          setDiningSections(
            secData.map((s: any) => ({
              id: s.id,
              name: s.name,
              sortOrder: Number(s.sort_order ?? 0),
            })),
          );
        }
      }

      if (!floorRes.ok) {
        if (floorRes.status === 401 || floorRes.status === 403) {
          return;
        }
        console.warn(`Failed to load /console/tables/floor: HTTP ${floorRes.status}`);
        const basicRes = await consoleAuthFetch(`/api/v1/console/tables${querySuffix}`);
        if (!basicRes.ok) return;
        const basicRows = await basicRes.json();
        if (!Array.isArray(basicRows)) return;
        const fallbackTables: Table[] = basicRows
          .filter((t: any) => t.is_active !== false)
          .map((t: any, idx: number) => ({
            id: t.id,
            outletId: t.outlet_id || targetOutletId,
            number: t.table_number,
            section: t.section || '',
            capacity: Number(t.capacity || 4),
            combinedCapacity: Number(t.capacity || 4),
            qrTokenVersion: Number(t.qr_token_version || 1),
            floorState: t.floor_state || 'AVAILABLE',
            effectiveFloorState: t.floor_state || 'AVAILABLE',
            stateChangedAt: t.state_changed_at ?? null,
            activeSessionId: t.active_session_id ?? null,
            mergedIntoTableId: t.merged_into_table_id ?? null,
            mergedIntoTableNumber: null,
            mergedChildTableIds: [],
            mergedChildTableNumbers: [],
            upcomingReservation: null,
            isActive: true,
            x: idx % 4,
            y: Math.floor(idx / 4),
          }));
        setTables(fallbackTables);
        return;
      }
      const data = await floorRes.json();
      if (!Array.isArray(data)) return;
      if (data.length === 0) {
        setTables([]);
        setSessions([]);
        setNeedsCleaningTableIds([]);
        return;
      }

      const liveTables: Table[] = data.map((t: any, idx: number) => ({
        id: t.id,
        outletId: t.outlet_id || selectedOutletId,
        number: t.table_number,
        section: t.section || '',
        capacity: Number(t.capacity || 4),
        combinedCapacity: Number(t.combined_capacity || t.capacity || 4),
        qrTokenVersion: Number(t.qr_token_version || 1),
        floorState: t.floor_state || 'AVAILABLE',
        effectiveFloorState: t.effective_floor_state || t.floor_state || 'AVAILABLE',
        stateChangedAt: t.state_changed_at ?? null,
        activeSessionId: t.active_session_id ?? null,
        joinCode: t.joinCode ?? t.join_code ?? null,
        mergedIntoTableId: t.merged_into_table_id ?? null,
        mergedIntoTableNumber: t.merged_into_table_number ?? null,
        mergedChildTableIds: Array.isArray(t.merged_child_table_ids)
          ? t.merged_child_table_ids
          : [],
        mergedChildTableNumbers: Array.isArray(t.merged_child_table_numbers)
          ? t.merged_child_table_numbers
          : [],
        attentionThresholdMinutes:
          typeof t.attention_threshold_minutes === 'number'
            ? t.attention_threshold_minutes
            : undefined,
        billAttentionThresholdMinutes:
          typeof t.bill_attention_threshold_minutes === 'number'
            ? t.bill_attention_threshold_minutes
            : undefined,
        upcomingReservation: t.upcoming_reservation ?? null,
        tableSharingMode: t.table_sharing_mode === 'SHARED_COMMUNAL' ? 'SHARED_COMMUNAL' : 'PRIVATE_PARTY',
        activeDeviceCount:
          typeof t.active_device_count === 'number'
            ? t.active_device_count
            : Array.isArray(t.active_participants)
              ? t.active_participants.length
              : 0,
        activeParticipants: Array.isArray(t.active_participants) ? t.active_participants : [],
        isActive: true,
        x: idx % 4,
        y: Math.floor(idx / 4),
      }));
      const cleaningSet = new Set<string>();
      const liveSessions: TableSession[] = data
        .filter((t: any) => {
          if (t.floor_state === 'DIRTY' || t.needs_cleaning) {
            cleaningSet.add(t.id);
          }
          return Number(t.open_sessions_count || 0) > 0;
        })
        .map((t: any) => ({
          id: t.active_session_id || `live-sess-${t.id}`,
          tableId: t.id,
          tableNumber: t.table_number,
          status: 'OPEN' as const,
          guestCount: Math.max(1, Number(t.active_guest_pax || 2)),
          openedAt: t.first_opened_at ? formatOrderDateTime(t.first_opened_at) : 'Active',
          closedAt: null,
          tableCode: String(t.qr_token_version || 1),
        }));

      setTables(liveTables);
      setSessions(liveSessions);
      setNeedsCleaningTableIds(cleaningSet);
      setSelectedTable((prev) => (prev ? liveTables.find((t) => t.id === prev.id) ?? null : null));
    } catch {
      // Keep previous floor state on transient network errors
    }
  };

  const handleUpdateTableFloorState = async (
    table: Table,
    nextState: 'OCCUPIED' | 'BILL_REQUESTED' | 'DIRTY' | 'AVAILABLE',
    reason?: string,
  ) => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/${encodeURIComponent(table.id)}/floor-state`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ floor_state: nextState, ...(reason ? { reason } : {}) }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || 'Failed to update table state.'}`);
        return;
      }
      showStaffToast(`✓ Table ${table.number} marked ${nextState}.`);
      await Promise.all([fetchLiveFloor(), fetchLiveOrders()]);
    } catch {
      showStaffToast('Network error updating table state.');
    }
  };

  const handleTransferTable = async (
    sourceTableId: string,
    targetTableId: string,
    reason?: string,
  ) => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/${encodeURIComponent(sourceTableId)}/transfer`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetTableId, ...(reason ? { reason } : {}) }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || 'Failed to transfer table.'}`);
        return false;
      }
      const data = await res.json();
      showStaffToast(
        `⇄ Transferred ${data.fromTableNumber} → ${data.toTableNumber} (${data.movedOrderCount ?? 0} order(s) moved).`,
      );
      setSelectedTable(null);
      await Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
      return true;
    } catch {
      showStaffToast('Network error transferring table.');
      return false;
    }
  };

  const handleMergeTables = async (
    primaryTableId: string,
    secondaryTableIds: string[],
    reason?: string,
  ) => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/${encodeURIComponent(primaryTableId)}/merge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secondaryTableIds, ...(reason ? { reason } : {}) }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || 'Failed to merge tables.'}`);
        return false;
      }
      const data = await res.json();
      showStaffToast(
        `🔗 Merged ${data.secondaryTableNumbers?.join(', ')} into ${data.primaryTableNumber} (${data.combinedCapacity} seats).`,
      );
      await Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
      return true;
    } catch {
      showStaffToast('Network error merging tables.');
      return false;
    }
  };

  const handleUnmergeTables = async (primaryTableId: string, secondaryTableIds?: string[]) => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/${encodeURIComponent(primaryTableId)}/unmerge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(secondaryTableIds ? { secondaryTableIds } : {}),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || 'Failed to unmerge tables.'}`);
        return false;
      }
      const data = await res.json();
      showStaffToast(`Unmerged ${data.unmergedTableNumbers?.join(', ') || 'tables'} cleanly.`);
      await Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
      return true;
    } catch {
      showStaffToast('Network error unmerging tables.');
      return false;
    }
  };

  const executeCleanTableRequest = async (
    table: Table,
    forceOptions?: { forceWriteOff: true; writeOffReason: string },
  ): Promise<boolean> => {
    setCleaningTableLoading(true);
    try {
      const res = await consoleAuthFetch(`/api/v1/console/tables/${encodeURIComponent(table.id)}/clean`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(forceOptions ? forceOptions : {}),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null) as {
          code?: string;
          message?: string;
          detail?: string;
          unpaidOrderCount?: number;
          unpaidTotalPaise?: number;
        } | null;

        if (res.status === 409 && errData?.code === 'UNPAID_POSTPAID_BALANCE') {
          setUnpaidCleanAlert({
            table,
            unpaidOrderCount: Number(errData.unpaidOrderCount ?? 1),
            unpaidTotalPaise: Number(errData.unpaidTotalPaise ?? 0),
            message:
              errData.message ||
              errData.detail ||
              'Cannot clean table with unpaid Pay-at-End balance. Settle bill first or require Manager write-off.',
          });
          setWriteOffReasonInput('');
          setWriteOffError(null);
          return false;
        }

        const errMsg =
          errData?.message ||
          errData?.detail ||
          'Unable to mark table cleaned. Verify captain/waiter permission.';
        if (forceOptions) {
          setWriteOffError(errMsg);
        } else {
          showStaffToast(`⚠️ ${errMsg}`);
        }
        return false;
      }

      const data = (await res.json()) as {
        tableNumber?: string;
        dissolvedTempCustomerIds?: string[];
        stillActiveOtherTablesCount?: number;
      };
      const dissolvedCount = data.dissolvedTempCustomerIds?.length ?? 0;
      const stillOther = data.stillActiveOtherTablesCount ?? 0;
      const note =
        dissolvedCount > 0
          ? `Guest temp ID dissolved (${dissolvedCount}).`
          : stillOther > 0
          ? `Guest remains active on ${stillOther} other table(s).`
          : 'Ready for next diner.';
      showStaffToast(
        forceOptions
          ? `⚠️ Table ${data.tableNumber || table.number} written off & cleaned.`
          : `🧹 Table ${data.tableNumber || table.number} cleaned & ready! ${note}`,
      );
      setUnpaidCleanAlert(null);
      setSelectedTable(null);
      await Promise.all([fetchLiveFloor(), fetchLiveOrders()]);
      return true;
    } catch {
      if (forceOptions) {
        setWriteOffError('Network error writing off unpaid balance.');
      } else {
        showStaffToast('Network error marking table cleaned.');
      }
      return false;
    } finally {
      setCleaningTableLoading(false);
    }
  };

  const handleMarkTableCleaned = (table: Table) => {
    if (cleaningTableLoading) return;
    scheduleUndoableAction({
      id: `staff-clean-${table.id}`,
      label: `Mark Table ${table.number} Cleaned`,
      onExecute: async () => {
        await executeCleanTableRequest(table);
      },
    });
  };

  const handleClearParticipant = async (
    table: Table,
    participantId: string,
    label?: string,
    forceWriteOff?: boolean,
  ) => {
    if (cleaningTableLoading) return;
    setCleaningTableLoading(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/${encodeURIComponent(table.id)}/participants/${encodeURIComponent(participantId)}/clear`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            forceWriteOff
              ? { forceWriteOff: true, reason: 'Manager cleared communal guest' }
              : {},
          ),
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as {
          code?: string;
          message?: string;
          detail?: string;
        } | null;
        showStaffToast(`⚠️ ${err?.message || err?.detail || 'Unable to clear guest.'}`);
        return;
      }
      const result = (await res.json()) as {
        activeDeviceCount?: number;
        floorState?: string;
      };
      showStaffToast(
        `🧹 Cleared ${label || 'guest'} from Table ${table.number} (${result.activeDeviceCount ?? 0} remaining).`,
      );
      await Promise.all([fetchLiveFloor(), fetchLiveOrders()]);
    } catch {
      showStaffToast('Network error clearing guest from table.');
    } finally {
      setCleaningTableLoading(false);
    }
  };

  const handleCheckinFireOrder = async (orderId: string): Promise<boolean> => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/orders/${encodeURIComponent(orderId)}/checkin-fire`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as
          | { message?: string; detail?: string }
          | null;
        showStaffToast(`⚠️ ${err?.message || err?.detail || 'Failed to check in guest order.'}`);
        return false;
      }
      const data = (await res.json().catch(() => ({}))) as {
        itemsFiredCount?: number;
        alreadyCheckedIn?: boolean;
      };
      showStaffToast(
        data.alreadyCheckedIn
          ? '✓ Party already checked in.'
          : `🚗 Guest arrived — ${data.itemsFiredCount ?? 0} dish(es) fired to kitchen!`,
      );
      await Promise.all([fetchLiveOrders(), fetchKdsSnapshot(), fetchLiveFloor()]);
      return true;
    } catch {
      showStaffToast('⚠️ Network error firing pre-book order.');
      return false;
    }
  };

  const [releasingHeldOrderId, setReleasingHeldOrderId] = useState<string | null>(null);

  const handleStaffFireHeldItems = (orderId: string, itemId?: string) => {
    if (releasingHeldOrderId === orderId) return;
    scheduleUndoableAction({
      id: `staff-fire-${orderId}-${itemId || 'all'}`,
      label: itemId ? 'Fire Held Dish to Kitchen' : 'Fire All Held Dishes to Kitchen',
      onExecute: async () => {
        setReleasingHeldOrderId(orderId);
        try {
          const url = `/api/v1/console/orders/${encodeURIComponent(orderId)}/serve-later/release`;
          const res = await consoleAuthFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(itemId ? { itemId } : {}),
          });
          if (res.ok) {
            dismissServeLaterPrompt(orderId);
            showStaffToast(itemId ? '🔥 Dish fired to kitchen!' : '🔥 Held dishes fired to kitchen!');
            await Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
          } else {
            const errData = await res.json().catch(() => ({}));
            showStaffToast(errData.detail || errData.message || 'Failed to fire held items.');
          }
        } catch {
          showStaffToast('Network error firing held items.');
        } finally {
          setReleasingHeldOrderId(null);
        }
      },
    });
  };

  const handleStaffSnoozePrompt = (orderId: string) => {
    if (releasingHeldOrderId === orderId) return;
    scheduleUndoableAction({
      id: `staff-snooze-${orderId}`,
      label: 'Snooze Serve-Later Check-in (10m)',
      onExecute: async () => {
        setReleasingHeldOrderId(orderId);
        try {
          const res = await consoleAuthFetch(`/api/v1/console/orders/${orderId}/serve-later/snooze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ minutes: 10 }),
          });
          if (res.ok) {
            dismissServeLaterPrompt(orderId);
            showStaffToast('⏳ Snoozed dessert check-in for 10 minutes.');
          } else {
            showStaffToast('Failed to snooze check-in.');
          }
        } catch {
          showStaffToast('Network error snoozing check-in.');
        } finally {
          setReleasingHeldOrderId(null);
        }
      },
    });
  };

  // Live Database Orders Sync
  const fetchKdsSnapshot = async () => {
    try {
      const kdsRes = await consoleAuthFetch(
        `/api/v1/console/orders/kds/items?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (kdsRes.ok) {
        const kdsData = await kdsRes.json();
        const tickets = (Array.isArray(kdsData) ? kdsData : (kdsData?.items ?? [])) as Array<{
          itemId: string;
          orderId: string;
          itemStatus: string;
        }>;
        const overriddenTickets = tickets.map((t) => {
          const ov = localItemStatusOverrides.current[t.orderId]?.[t.itemId];
          return ov ? { ...t, itemStatus: ov } : t;
        });
        setKdsItems(overriddenTickets as any);
        if (kdsData?.serverTimestamp) {
          setLastKdsSyncedAt(kdsData.serverTimestamp);
        }
      }
    } catch (err) {
      console.warn('Failed to sync KDS items:', err);
    }
  };

  const fetchKitchenStations = async () => {
    if (!selectedOutletId) {
      setKitchenStations([]);
      return;
    }
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/kitchen-stations?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (res.ok) {
        const data = await res.json();
        setKitchenStations(
          (Array.isArray(data) ? data : []).map((s: any) => ({
            id: String(s.id),
            orgId: s.org_id || s.orgId,
            outletId: s.outlet_id || s.outletId,
            name: String(s.name || ''),
            code: String(s.code || ''),
            colorHex: String(s.colorHex || s.color_hex || '#38bdf8'),
            sortOrder: Number(s.sortOrder ?? s.sort_order ?? 0),
            isActive: s.isActive !== false && s.is_active !== false,
            assignedItemsCount: Number(s.assigned_items_count ?? s.assignedItemsCount ?? 0),
          })),
        );
      } else {
        setKitchenStations([]);
      }
    } catch {
      setKitchenStations([]);
    }
  };

  const fetchRecentBumpedItems = async () => {
    try {
      const qs = selectedOutletId ? `?outlet_id=${encodeURIComponent(selectedOutletId)}` : '';
      const res = await consoleAuthFetch(`/api/v1/console/orders/kds/recent-bumped${qs}`);
      if (!res.ok) return [];
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data?.items ?? []);
      setRecentBumpedCount(list.length);
      return list;
    } catch {
      return [];
    }
  };

  const handleRecallKdsItem = async (orderId: string, itemId: string): Promise<boolean> => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/recall`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || `Recall failed (HTTP ${res.status})`}`);
        return false;
      }
      showStaffToast('↩ Recalled dish back to COOKING queue!');
      await Promise.all([fetchLiveOrders(), fetchKdsSnapshot(), fetchRecentBumpedItems()]);
      return true;
    } catch {
      showStaffToast('⚠️ Network error recalling item.');
      return false;
    }
  };

  const handlePrintKot = async (
    orderId: string,
    itemId?: string,
    stationId?: string | null,
    paperWidth?: PrinterPaperWidth,
  ) => {
    setKotPrintTarget({ orderId, itemId, stationId: stationId ?? null });
    setKotPrintOpen(true);
    setKotPrintLoading(true);
    setKotPrintError(null);
    try {
      const res = await consoleAuthFetch('/api/v1/console/print-jobs/kot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId,
          ...(itemId ? { itemId } : {}),
          ...(stationId ? { stationId } : {}),
          ...(paperWidth ? { paperWidth } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        setKotPrintError(err?.detail || err?.message || `Failed to generate KOT (HTTP ${res.status})`);
        return;
      }
      setKotPrintJob((await res.json()) as PrintJobUi);
    } catch {
      setKotPrintError('Network error generating thermal KOT.');
    } finally {
      setKotPrintLoading(false);
    }
  };

  const handleQueueKotForBridge = async (jobId: string) => {
    const res = await consoleAuthFetch(
      `/api/v1/console/print-jobs/${encodeURIComponent(jobId)}/queue`,
      { method: 'POST' },
    );
    if (res.ok) {
      setKotPrintJob((await res.json()) as PrintJobUi);
      showStaffToast('📡 KOT queued for Local Thermal Print Bridge');
    } else {
      showStaffToast('⚠️ Failed to queue KOT for bridge.');
    }
  };

  const handleVoidKdsItem = async (
    orderId: string,
    itemId: string,
    reason: string,
  ): Promise<boolean> => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/void`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || `Void failed (HTTP ${res.status})`}`);
        return false;
      }
      const data = await res.json().catch(() => null);
      showStaffToast(
        data?.isPostFireVoid
          ? '🗑️ Post-fire void logged & forwarded to manager audit.'
          : '🗑️ Dish voided cleanly.',
      );
      await Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      return true;
    } catch {
      showStaffToast('⚠️ Network error voiding item.');
      return false;
    }
  };

  const fetchLiveOrders = async () => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/orders?outlet_id=${encodeURIComponent(selectedOutletId)}`,
      );
      if (res.status === 401) {
        setConnectionStatus('offline');
        if (!getConsoleAuthState()) {
          setIsLocked(true);
        }
        return;
      }
      if (res.ok) {
        const data = await res.json();
        const liveOrders: Order[] = (Array.isArray(data) ? data : [])
          .filter((d: any) => {
            const isPaidOrPostpaid =
              d.payment_status === 'PAID' ||
              d.payment_method === 'CASH_APPROVED' ||
              (d.payment_status === 'POSTPAID_OPEN' && d.order_type === 'DINE_IN');
            return (
              d.status !== 'AWAITING_PAYMENT' &&
              d.status !== 'PAYMENT_FAILED' &&
              d.status !== 'PAYMENT_CANCELLED' &&
              d.status !== 'PAYMENT_EXPIRED' &&
              isPaidOrPostpaid
            );
          })
          .map((d: any) => {
          const frontendStatus: Order['status'] =
            d.status === 'PENDING' ? 'PENDING_APPROVAL' : (d.status as Order['status']);
          const isKnownMock =
            d.id === '10000000-0000-0000-0000-000000000001'
              ? 'RS-1001'
              : d.id === '10000000-0000-0000-0000-000000000002'
              ? 'RS-1002'
              : d.id === '10000000-0000-0000-0000-000000000003'
              ? 'RS-1003'
              : null;
          const canonicalDisplayId =
            d.display_id ||
            d.displayId ||
            (d.order_number ? ('ORD-' + String(d.order_number).padStart(4, '0')) : (isKnownMock || ('ORD-#' + d.id.slice(-4).toUpperCase())));

          return {
            id: d.id,
            displayId: canonicalDisplayId,
            outletId: d.outlet_id || selectedOutletId,
            tableId: d.table_id ?? d.tableId ?? null,
            tableNumber: d.table_number || 'T04',
            dinerId: d.diner_id ?? d.dinerId ?? null,
            dinerLabel: d.diner_label ?? d.dinerLabel ?? null,
            sessionId: d.session_id,
            status: frontendStatus,
            subtotalPaise: d.subtotal_paise,
            taxPaise: d.tax_paise,
            discountPaise: d.discount_paise || 0,
            totalPaise: d.total_paise,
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
              dinerId: it.diner_id ?? it.dinerId ?? null,
              dinerLabel: it.diner_label ?? it.dinerLabel ?? null,
              createdAt: formatOrderDateTime(it.created_at || d.created_at),
              courseSequence: it.course_sequence ?? 2,
              prepTimeMinutes: it.prep_time_minutes ?? 15,
              targetFireAt: it.target_fire_at ?? null,
              holdStatus: it.hold_status ?? 'ACTIVE',
              readyAt: it.ready_at ? new Date(it.ready_at).toISOString() : null,
              isComboItem: Boolean(it.is_combo_item),
              comboName: it.combo_name ?? null,
              portion: it.portion === 'HALF' ? 'HALF' : 'FULL',
              comboGroupId: it.combo_group_id ?? it.comboGroupId ?? null,
              parentComboItemId: it.parent_combo_item_id ?? it.parentComboItemId ?? null,
              comboComponentItemId: it.combo_component_item_id ?? it.comboComponentItemId ?? null,
              comboSelections: Array.isArray(it.combo_selections ?? it.comboSelections)
                ? (it.combo_selections ?? it.comboSelections)
                : null,
              modifiers: Array.isArray(it.modifiers) ? it.modifiers : [],
            })),
            events: [
              {
                id: 'evt-init-' + d.id,
                orderId: d.id,
                previousStatus: 'CREATED',
                newStatus: d.status,
                actorName: 'Guest / Kitchen',
                createdAt: formatOrderDateTime(d.created_at),
              },
            ],
            needsAck: d.status === 'PENDING',
            specialInstructions: d.notes || d.items?.find((i: any) => i.notes)?.notes,
            paymentMethod: d.payment_method || 'UPI',
            paymentStatus: d.payment_status || 'PAID',
            orderType: d.order_type || 'DINE_IN',
            scheduledFor: d.scheduled_for ?? null,
            paidAt: d.paid_at ?? null,
            awaitingGuestCheckin: Boolean(d.awaiting_guest_checkin ?? d.awaitingGuestCheckin),
            guestCheckedInAt: d.guest_checked_in_at ?? d.guestCheckedInAt ?? null,
            mainCourseServedAt: d.main_course_served_at ?? null,
            serveLaterPromptSentAt: d.serve_later_prompt_sent_at ?? null,
          };
        });

        // Use live orders directly without falling back to phantom mock orders
        const combined = Array.isArray(data) ? liveOrders : [];

        const ordersWithOverrides = combined.map((o) => {
          const itemOverrides = localItemStatusOverrides.current[o.id];
          const updatedItems = o.items.map((it) => {
            const ov = itemOverrides?.[it.id];
            return {
              ...it,
              status: ov ?? it.status,
              createdAt: it.createdAt || o.createdAt,
            };
          });
          const statusOverride = localStatusOverrides.current[o.id];
          const derived = itemOverrides
            ? deriveOrderStatusFromItems(updatedItems, statusOverride ?? o.status)
            : statusOverride ?? o.status;
          return { ...o, status: derived, items: updatedItems };
        });

        setOrders(ordersWithOverrides);
        setConnectionStatus('live');

        // Also fetch flattened KDS priority items
        await fetchKdsSnapshot();
      }
    } catch {
      setConnectionStatus('degraded');
    }
  };

  const isInitialMount = useRef(true);
  const localStatusOverrides = useRef<Record<string, Order['status']>>({});
  const localItemStatusOverrides = useRef<Record<string, Record<string, OrderItem['status']>>>({});

  // Audio synthesize chime for orders, add-ons, and service bells
  const playAlertChime = (mode: 'new' | 'addon' | 'bell' = 'new') => {
    if (isSoundMuted || getKdsAudioPrefs().muted) return;
    if (mode === 'bell') {
      playServiceBellChime();
    } else if (mode === 'addon') {
      playAddOnChime();
    } else {
      playNewOrderChime();
    }
  };

  // Realtime WebSocket Connection & State Sync via Socket.IO /kds Gateway
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    const data = getBranchData(selectedOutletId);
    setTables(data.tables);
    setSessions([]);
    setStock(data.menuItems);
    setCalls([]);
    setLatestBellAlert(null);
    setPayments(data.payments);
    if ((data as any).reservations) {
      setReservations((data as any).reservations);
    }

    // Initial baseline fetch on mount or outlet switch
    void fetchLiveOrders();
    void fetchKdsSnapshot();
    void fetchLiveFloor();
    void fetchLiveServiceCalls();
    void fetchKitchenStations();
    void fetchRecentBumpedItems();

    const applyRealtimeItemStatus = (rawPayload: unknown) => {
      const p =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : null;
      if (!p) return;
      const rawItemId = p['itemId'] ?? p['item_id'];
      const rawOrderId = p['orderId'] ?? p['order_id'];
      const itemId = typeof rawItemId === 'string' ? rawItemId : '';
      const orderId = typeof rawOrderId === 'string' ? rawOrderId : '';
      const nextStatusRaw = String(p['status'] ?? p['to'] ?? '').toUpperCase();
      if (
        !itemId ||
        (nextStatusRaw !== 'PREPARING' && nextStatusRaw !== 'READY' && nextStatusRaw !== 'SERVED')
      ) {
        return;
      }
      const nextStatus = nextStatusRaw as 'PREPARING' | 'READY' | 'SERVED';
      const nowIso = new Date().toISOString();

      useStaffStore.getState().setOrders((prev) =>
        prev.map((o) => {
          if ((orderId && o.id !== orderId) || !o.items.some((it) => it.id === itemId)) {
            return o;
          }
          const updatedItems = o.items.map((it) =>
            it.id === itemId
              ? {
                  ...it,
                  status: nextStatus,
                  ...(nextStatus === 'READY' ? { readyAt: it.readyAt ?? nowIso } : {}),
                }
              : it,
          );
          return {
            ...o,
            status: deriveOrderStatusFromItems(updatedItems, o.status),
            items: updatedItems,
          };
        }),
      );

      useStaffStore.getState().setKdsItems((prev) =>
        prev.map((ticket) =>
          ticket.itemId === itemId
            ? {
                ...ticket,
                itemStatus: nextStatus as any,
                ...(nextStatus === 'READY' ? { readyAt: ticket.readyAt ?? nowIso } : {}),
                holdStatus: 'RELEASED',
              }
            : ticket,
        ),
      );

      if (nextStatus === 'READY') {
        const nowMs = Date.now();
        const prevAnnouncedAt = announcedReadyAtMapRef.current.get(itemId) ?? 0;
        if (nowMs - prevAnnouncedAt > 3000) {
          announcedReadyAtMapRef.current.set(itemId, nowMs);
          if (currentRoleRef.current === 'CAPTAIN' || currentRoleRef.current === 'WAITER') {
            if (!getKdsAudioPrefs().muted) {
              playDishReadyPassChime();
            }
            const rawDishName = p['dishName'];
            const rawQty = p['quantity'];
            const rawTableNum = p['tableNumber'];
            const dishName =
              typeof rawDishName === 'string' && rawDishName.trim() ? rawDishName.trim() : 'Dish';
            const qty = typeof rawQty === 'number' ? Math.max(1, rawQty) : 1;
            const tbl =
              typeof rawTableNum === 'string' && rawTableNum.trim()
                ? `Table ${rawTableNum.trim()}`
                : '';
            showStaffToast(
              tbl ? `🍽️ Ready on Pass: ${qty}× ${dishName} (${tbl})` : `🍽️ Ready on Pass: ${qty}× ${dishName}`,
            );
          }
        }
      }
    };

    const authState = getConsoleAuthState();
    const token = authState?.accessToken;

    if (!token) {
      setConnectionStatus('offline');
      return;
    }

    // Connect directly to NestJS KdsGateway (/kds namespace, transports: ['websocket'])
    const getKdsSocketUrl = (): string => {
      if (typeof window === 'undefined') return 'http://localhost:3000';
      if (process.env['NEXT_PUBLIC_WS_URL']) return process.env['NEXT_PUBLIC_WS_URL'];
      if (process.env['NEXT_PUBLIC_API_URL']) return process.env['NEXT_PUBLIC_API_URL'];
      const port = window.location.port === '3004' ? '3000' : window.location.port;
      return `${window.location.protocol}//${window.location.hostname}:${port || '3000'}`;
    };

    const wsBase = getKdsSocketUrl();
    const socket: Socket = io(`${wsBase}/kds`, {
      transports: ['websocket'],
      auth: (cb) => {
        cb({ token: getConsoleAuthState()?.accessToken || token });
      },
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    socketRef.current = socket;

    const handleTokenRefreshed = () => {
      const latest = getConsoleAuthState()?.accessToken;
      if (latest) {
        socket.auth = { token: latest };
      }
    };
    window.addEventListener('dineflow-console-auth-changed', handleTokenRefreshed);

    socket.on('connect', () => {
      setConnectionStatus('live');
      void fetchLiveOrders();
      void fetchLiveFloor();
      void fetchLiveServiceCalls();
    });

    socket.on('reconnect', () => {
      setConnectionStatus('live');
      void fetchLiveOrders();
      void fetchLiveFloor();
      void fetchLiveServiceCalls();
    });

    socket.on('connected', () => {
      setConnectionStatus('live');
      void fetchLiveOrders();
      void fetchLiveFloor();
      void fetchLiveServiceCalls();
    });

    socket.on('order:event', (msg: { id: string; org_id: string; outlet_id?: string; aggregate: string; eventType: string; payload: unknown }) => {
      // Acknowledge receipt to gateway
      if (msg?.id) {
        socket.emit('order:ack', { eventId: msg.id });
      }

      // Filter by outlet if specified on event and matching active outlet
      const payloadObj =
        msg?.payload && typeof msg.payload === 'object'
          ? (msg.payload as Record<string, unknown>)
          : undefined;
      const eventOutletId =
        msg?.outlet_id ||
        (typeof payloadObj?.['outlet_id'] === 'string' ? payloadObj['outlet_id'] : undefined) ||
        (typeof payloadObj?.['outletId'] === 'string' ? payloadObj['outletId'] : undefined);
      if (eventOutletId && selectedOutletId && eventOutletId !== selectedOutletId) {
        return;
      }

      // Record incoming socket event in global staff store queue
      pushWebSocketEvent(msg);

      if (
        msg?.eventType === 'kds.item_ready' ||
        msg?.eventType === 'kds.item_status_changed' ||
        msg?.eventType === 'ITEM_STATUS_CHANGED' ||
        msg?.eventType === 'item.updated' ||
        msg?.eventType === 'order.updated' ||
        msg?.eventType === 'STATUS_CHANGED'
      ) {
        applyRealtimeItemStatus(msg.payload);
        void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      } else {
        // Live push update from database outbox without polling
        void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      }
      void fetchLiveFloor();

      if (
        msg?.eventType === 'table.cleaned' ||
        msg?.eventType === 'kds.sync_required'
      ) {
        const tableId = (msg?.payload as any)?.tableId || (msg?.payload as any)?.table_id;
        if (tableId) {
          markTableCleaned(tableId);
        }
        void Promise.all([fetchLiveOrders(), fetchLiveFloor(), fetchKdsSnapshot()]);
      }

      // Auditory and visual alert for newly arrived orders, add-ons, item fired, payment, and serve-later prompts
      if (
        msg?.eventType === 'kds.item_fired' ||
        msg?.eventType === 'PAYMENT_CAPTURED' ||
        msg?.eventType === 'ORDER_PLACED'
      ) {
        const payloadObj = msg?.payload as { isAddOnOrder?: boolean; is_add_on_order?: boolean } | undefined;
        const isAddOn = Boolean(payloadObj?.isAddOnOrder || payloadObj?.is_add_on_order);
        playAlertChime(isAddOn ? 'addon' : 'new');
        if (isAddOn) {
          showStaffToast('✨ Add-on dishes added to active table!');
        } else if (msg?.eventType === 'kds.item_fired') {
          showStaffToast('🍳 Kitchen item fired!');
        } else if (msg?.eventType === 'PAYMENT_CAPTURED') {
          showStaffToast('💰 Payment confirmed! Order sent to kitchen.');
        } else {
          showStaffToast('🔔 New customer order received in kitchen!');
        }
        void fetchKdsSnapshot();
      } else if (msg?.eventType === 'kds.item_recalled') {
        playAlertChime('addon');
        const p = msg?.payload as { dishName?: string; dish_name?: string } | undefined;
        showStaffToast(`↩ Recalled back to kitchen: ${p?.dishName || p?.dish_name || 'Dish'}`);
        void Promise.all([fetchLiveOrders(), fetchKdsSnapshot(), fetchRecentBumpedItems()]);
      } else if (msg?.eventType === 'kds.item_voided') {
        const p = msg?.payload as { dishName?: string; dish_name?: string } | undefined;
        showStaffToast(`🗑️ Dish voided: ${p?.dishName || p?.dish_name || 'Item'}`);
        void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      } else if (msg?.eventType === 'course.prompt_serve_later') {
        playAlertChime('new');
        showStaffToast('🍨 Dessert/beverage check-in ready for table!');
      } else if (msg?.eventType === 'table.bill_requested') {
        playAlertChime('new');
        const tbl = (msg?.payload as { table_number?: string } | undefined)?.table_number;
        showStaffToast(
          tbl
            ? `🧾 Table ${tbl} requested their open bill!`
            : '🧾 A table requested their open bill!',
        );
        void Promise.all([fetchLiveOrders(), fetchLiveFloor()]);
      } else if (msg?.eventType === 'table.state_changed') {
        const p = msg?.payload as {
          tableId?: string;
          table_id?: string;
          floorState?: TableFloorStateValue;
          floor_state?: TableFloorStateValue;
          activeSessionId?: string | null;
          session_id?: string | null;
          activeDeviceCount?: number;
          active_device_count?: number;
        } | undefined;
        const tid = p?.tableId || p?.table_id;
        if (tid) {
          const nextFloor = p?.floorState || p?.floor_state;
          const nextDeviceCount = p?.activeDeviceCount ?? p?.active_device_count;
          const nextSessionId = p?.activeSessionId !== undefined ? p.activeSessionId : p?.session_id;
          const isClearedToAvailable = nextFloor === 'AVAILABLE' || nextSessionId === null;
          const patchTable = (t: Table): Table =>
            t.id === tid
              ? {
                  ...t,
                  ...(nextFloor ? { floorState: nextFloor, effectiveFloorState: nextFloor } : {}),
                  ...(nextSessionId !== undefined ? { activeSessionId: nextSessionId } : {}),
                  ...(typeof nextDeviceCount === 'number'
                    ? { activeDeviceCount: nextDeviceCount }
                    : isClearedToAvailable
                      ? { activeDeviceCount: 0 }
                      : {}),
                  ...(isClearedToAvailable || nextDeviceCount === 0
                    ? {
                        activeParticipants: [],
                        ...(nextFloor === 'AVAILABLE' ? { activeSessionId: null } : {}),
                      }
                    : {}),
                }
              : t;
          setTables((prev) => prev.map(patchTable));
          setSelectedTable((prev) => (prev && prev.id === tid ? patchTable(prev) : prev));
          if (isClearedToAvailable) {
            setSessions((prev) => prev.filter((s) => s.tableId !== tid));
          }
        }
        void Promise.all([fetchLiveFloor(), fetchLiveOrders()]);
      } else if (msg?.eventType === 'table.transferred') {
        const p = msg?.payload as { from_table_number?: string; to_table_number?: string } | undefined;
        showStaffToast(
          p?.from_table_number && p?.to_table_number
            ? `⇄ Table ${p.from_table_number} transferred to ${p.to_table_number}`
            : '⇄ Table session transferred.',
        );
        void Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
      } else if (msg?.eventType === 'table.merged') {
        const p = msg?.payload as { primary_table_number?: string } | undefined;
        showStaffToast(
          p?.primary_table_number
            ? `🔗 Tables merged into ${p.primary_table_number}`
            : '🔗 Tables merged.',
        );
        void Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
      } else if (
        msg?.eventType === 'service_call.created' ||
        msg?.eventType === 'table.waiter_called' ||
        msg?.eventType === 'service_call.acknowledged' ||
        msg?.eventType === 'table.waiter_call_acknowledged' ||
        msg?.eventType === 'service_call.unclaimed' ||
        msg?.eventType === 'table.waiter_call_unclaimed' ||
        msg?.eventType === 'table.waiter_call_recalled' ||
        msg?.eventType === 'service_call.recalled' ||
        msg?.eventType === 'service_call.resolved' ||
        msg?.eventType === 'service_call.cancelled' ||
        msg?.eventType === 'table.waiter_call_cancelled' ||
        msg?.eventType === 'service_call.updated'
      ) {
        const result = applyServiceCallSocketEvent(useStaffStore.getState().calls, msg);
        if (result.handled) {
          useStaffStore.getState().setCalls(result.calls);
        }
        const recalledBell = result.recalledCall;
        const newBell = result.newCall;
        if (
          (msg.eventType === 'table.waiter_call_recalled' ||
            msg.eventType === 'service_call.recalled') &&
          recalledBell
        ) {
          setLatestBellAlert(recalledBell);
          playAlertChime('bell');
          showStaffToast(`⚠️ Table ${recalledBell.table} recalled — waiting 10m+`);
        } else if (
          (msg.eventType === 'service_call.created' || msg.eventType === 'table.waiter_called') &&
          newBell
        ) {
          setLatestBellAlert(newBell);
          playAlertChime('bell');
          const reasonText =
            newBell.reasons && newBell.reasons.length > 0
              ? newBell.reasons.map(formatServiceCallReasonLabel).join(' & ')
              : formatServiceCallReasonLabel(newBell.reason);
          const detail = newBell.message ? `${reasonText} — "${newBell.message}"` : reasonText;
          showStaffToast(`🔔 Table ${newBell.table} — ${detail}`);
        } else if (
          msg.eventType === 'service_call.acknowledged' ||
          msg.eventType === 'table.waiter_call_acknowledged' ||
          msg.eventType === 'service_call.resolved' ||
          msg.eventType === 'service_call.cancelled' ||
          msg.eventType === 'table.waiter_call_cancelled' ||
          msg.eventType === 'service_call.updated'
        ) {
          const targetId =
            result.cancelledCall?.id ||
            (payloadObj && typeof payloadObj['id'] === 'string' ? payloadObj['id'] : '');
          if (targetId) {
            setLatestBellAlert((prev) => (prev && prev.id === targetId ? null : prev));
          }
          const cancelledToast = formatServiceCallCancelledToast(result.cancelledCall);
          if (cancelledToast) {
            showStaffToast(cancelledToast);
          }
        }
      }
    });

    socket.on('service_call.created', (payload: any) => {
      const pOutletId = payload?.outlet_id || payload?.outletId;
      if (pOutletId && selectedOutletId && pOutletId !== selectedOutletId) return;
      const newBell = useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'service_call.created', payload });
      if (newBell) {
        setLatestBellAlert(newBell);
        playAlertChime('bell');
        const reasonText =
          newBell.reasons && newBell.reasons.length > 0
            ? newBell.reasons.map(formatServiceCallReasonLabel).join(' & ')
            : formatServiceCallReasonLabel(newBell.reason);
        const detail = newBell.message ? `${reasonText} — "${newBell.message}"` : reasonText;
        showStaffToast(`🔔 Table ${newBell.table} — ${detail}`);
      }
    });

    socket.on('table.waiter_called', (payload: any) => {
      const pOutletId = payload?.outlet_id || payload?.outletId;
      if (pOutletId && selectedOutletId && pOutletId !== selectedOutletId) return;
      const newBell = useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'table.waiter_called', payload });
      if (newBell) {
        setLatestBellAlert(newBell);
        playAlertChime('bell');
        const reasonText =
          newBell.reasons && newBell.reasons.length > 0
            ? newBell.reasons.map(formatServiceCallReasonLabel).join(' & ')
            : formatServiceCallReasonLabel(newBell.reason);
        const detail = newBell.message ? `${reasonText} — "${newBell.message}"` : reasonText;
        showStaffToast(`🔔 Table ${newBell.table} — ${detail}`);
      }
    });

    const handleDirectRecallSocket = (eventType: string, payload: any) => {
      const pOutletId = payload?.outlet_id || payload?.outletId;
      if (pOutletId && selectedOutletId && pOutletId !== selectedOutletId) return;
      const recalledBell = useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType, payload });
      if (recalledBell) {
        setLatestBellAlert(recalledBell);
        playAlertChime('bell');
        showStaffToast(`⚠️ Table ${recalledBell.table} recalled — waiting 10m+`);
      }
    };

    socket.on('table.waiter_call_recalled', (payload: any) => {
      handleDirectRecallSocket('table.waiter_call_recalled', payload);
    });

    socket.on('service_call.recalled', (payload: any) => {
      handleDirectRecallSocket('service_call.recalled', payload);
    });

    socket.on('service_call.acknowledged', (payload: any) => {
      useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'service_call.acknowledged', payload });
      if (payload?.id) {
        setLatestBellAlert((prev) => (prev && prev.id === payload.id ? null : prev));
      }
    });

    socket.on('table.waiter_call_acknowledged', (payload: any) => {
      useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'table.waiter_call_acknowledged', payload });
      if (payload?.id) {
        setLatestBellAlert((prev) => (prev && prev.id === payload.id ? null : prev));
      }
    });

    socket.on('service_call.unclaimed', (payload: any) => {
      useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'service_call.unclaimed', payload });
    });

    socket.on('table.waiter_call_unclaimed', (payload: any) => {
      useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'table.waiter_call_unclaimed', payload });
    });

    socket.on('service_call.resolved', (payload: any) => {
      useStaffStore
        .getState()
        .applyServiceCallEvent({ eventType: 'service_call.resolved', payload });
      if (payload?.id) {
        setLatestBellAlert((prev) => (prev && prev.id === payload.id ? null : prev));
      }
    });

    const handleDirectCancelSocket = (eventType: string, payload: any) => {
      const pOutletId = payload?.outlet_id || payload?.outletId;
      if (pOutletId && selectedOutletId && pOutletId !== selectedOutletId) return;
      const result = applyServiceCallSocketEvent(useStaffStore.getState().calls, {
        eventType,
        payload,
      });
      if (result.handled) {
        useStaffStore.getState().setCalls(result.calls);
      }
      const targetId = result.cancelledCall?.id || payload?.id || payload?.callId;
      if (targetId) {
        setLatestBellAlert((prev) => (prev && prev.id === targetId ? null : prev));
      }
      const cancelledToast = formatServiceCallCancelledToast(result.cancelledCall);
      if (cancelledToast) {
        showStaffToast(cancelledToast);
      }
    };

    socket.on('service_call.cancelled', (payload: any) => {
      handleDirectCancelSocket('service_call.cancelled', payload);
    });

    socket.on('table.waiter_call_cancelled', (payload: any) => {
      handleDirectCancelSocket('table.waiter_call_cancelled', payload);
    });

    socket.on('service_call.updated', (payload: any) => {
      handleDirectCancelSocket('service_call.updated', payload);
    });

    socket.on('kds.item_fired', (payload: any) => {
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      const isAddOn = Boolean(payload?.isAddOnOrder || payload?.is_add_on_order);
      playAlertChime(isAddOn ? 'addon' : 'new');
      showStaffToast(isAddOn ? '✨ Add-on item fired to kitchen!' : '🍳 Kitchen item fired!');
    });

    socket.on('kds.item_recalled', () => {
      playAlertChime('addon');
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot(), fetchRecentBumpedItems()]);
    });

    socket.on('kds.item_voided', () => {
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('table.cleaned', (data: any) => {
      const tid = data?.tableId || data?.table_id;
      if (tid) markTableCleaned(tid);
      void Promise.all([fetchLiveOrders(), fetchLiveFloor(), fetchKdsSnapshot()]);
    });

    socket.on('table.state_changed', () => {
      void Promise.all([fetchLiveFloor(), fetchLiveOrders()]);
    });

    socket.on('table.transferred', () => {
      void Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('table.merged', () => {
      void Promise.all([fetchLiveFloor(), fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('kds.sync_required', () => {
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('order.updated', () => {
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('item.updated', (payload: any) => {
      applyRealtimeItemStatus(payload);
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('kds.item_ready', (payload: any) => {
      applyRealtimeItemStatus({ ...(payload || {}), status: 'READY' });
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('kds.item_status_changed', (payload: any) => {
      applyRealtimeItemStatus(payload);
      void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
    });

    socket.on('disconnect', (reason) => {
      if (reason !== 'io client disconnect') {
        setConnectionStatus('degraded');
      }
    });

    socket.on('connect_error', () => {
      setConnectionStatus('degraded');
      void ensureValidConsoleSession().then((fresh) => {
        if (fresh?.accessToken) {
          socket.auth = { token: fresh.accessToken };
        }
      });
    });

    // Fallback sync ONLY when socket is disconnected/degraded (30s safety net, NEVER 3s hammering)
    const fallbackInterval = setInterval(() => {
      if (socket.disconnected) {
        void fetchLiveOrders();
        void fetchLiveFloor();
        void fetchLiveServiceCalls();
      }
    }, 30000);

    // 60s safety-net full resync interval for missed ticket recovery
    const safetyNetInterval = setInterval(() => {
      void fetchLiveOrders();
      void fetchLiveFloor();
      void fetchLiveServiceCalls();
    }, 60000);

    return () => {
      window.removeEventListener('dineflow-console-auth-changed', handleTokenRefreshed);
      clearInterval(fallbackInterval);
      clearInterval(safetyNetInterval);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [selectedOutletId]);

  // Filters & Views
  const [selectedSection, setSelectedSection] = useState<string>('ALL');
  const [stockSearch, setStockSearch] = useState('');

  // Modals & Drawers
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [selectedTable, setSelectedTable] = useState<Table | null>(null);
  const [unpaidCleanAlert, setUnpaidCleanAlert] = useState<{
    table: Table;
    unpaidOrderCount: number;
    unpaidTotalPaise: number;
    message: string;
  } | null>(null);
  const [writeOffReasonInput, setWriteOffReasonInput] = useState('');
  const [writeOffError, setWriteOffError] = useState<string | null>(null);
  const [collectPaymentOrder, setCollectPaymentOrder] = useState<Order | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<'UPI' | 'DIRECT_UPI' | 'CASH' | 'CARD'>('DIRECT_UPI');
  const [cashGiven, setCashGiven] = useState('');
  const [directUpiRef, setDirectUpiRef] = useState('');

  // Sound repeat alert loop for unacknowledged orders or bells (NEVER fires on login/mount)
  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }
    if (isSoundMuted) return;

    const unackedOrders = orders.filter((o) => o.needsAck).length;
    const unackedBells = calls.filter((c) => c.status === 'PENDING').length;
    if (unackedOrders + unackedBells > 0) {
      const mode: 'new' | 'bell' = unackedBells > 0 && unackedOrders === 0 ? 'bell' : 'new';
      playAlertChime(mode);
      const interval = setInterval(() => {
        playAlertChime(mode);
      }, 15000);
      return () => clearInterval(interval);
    }
  }, [orders, calls, isSoundMuted]);

  // Keep open tab logged in indefinitely without idle auto-locking;
  // staff may still lock manually via the header Lock button, and closing the
  // tab or browser automatically clears sessionStorage.

  // Sign out handler: Clears server session + local state and redirects to common login
  const handleSignOut = async () => {
    await logoutStaffRemote();
    router.push('/');
  };

  // Owner station view preview (keeps real OWNER JWT; never spoofs another user's token)
  const handleOwnerSwitchUser = (targetStaff: StaffMember) => {
    if (!isOwnerMode) return;
    setOwnerViewRole(targetStaff.role);
    if (targetStaff.outletId) {
      setSelectedOutletId(targetStaff.outletId);
    }
    const uConfig = ROLE_CONFIGS[targetStaff.role] || ROLE_CONFIGS.CAPTAIN;
    setActiveTab(uConfig.defaultTab);
    setShowSwitchUserModal(false);
    setPinError('');
  };

  // Handle server-verified Staff Username + Password unlock on Lock Screen
  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const state = getConsoleAuthState();
    const orgSlug = state?.user.orgSlug || '';
    const identifierToVerify = (
      staffLoginUser ||
      state?.user.username ||
      state?.user.email ||
      ''
    )
      .trim()
      .toLowerCase();

    if (lockMfaToken) {
      const mfaResult = await verifyStaffMfaRemote({
        preMfaToken: lockMfaToken,
        code: lockMfaCode,
        orgSlug,
        username: state?.user.username,
        email: state?.user.email || identifierToVerify,
      });
      if (!mfaResult.ok || !mfaResult.session) {
        setPinError(mfaResult.error || 'Invalid authenticator code.');
        return;
      }
      setIsLocked(false);
      setLockMfaToken('');
      setLockMfaCode('');
      setStaffLoginPass('');
      setPinError('');
      return;
    }

    if (!identifierToVerify || !staffLoginPass) {
      setPinError('Please enter your username and password.');
      return;
    }

    // Prevent switching accounts from a locked non-owner terminal without explicit Sign Out
    const currentUsername = state?.user.username?.toLowerCase();
    const currentEmail = state?.user.email?.toLowerCase();
    if (
      !isOwnerMode &&
      (currentUsername || currentEmail) &&
      identifierToVerify !== currentUsername &&
      identifierToVerify !== currentEmail
    ) {
      setPinError(
        `Please unlock as ${currentUsername || currentEmail} or Sign Out to switch staff.`,
      );
      return;
    }

    const authResult = await loginStaffRemote({
      orgSlug: orgSlug || undefined,
      username: identifierToVerify,
      password: staffLoginPass,
    });
    if (!authResult.ok) {
      setPinError(authResult.error || 'Invalid username or password.');
      return;
    }
    if (authResult.requiresMfa && authResult.preMfaToken) {
      setLockMfaToken(authResult.preMfaToken);
      setLockMfaCode('');
      setPinError('');
      return;
    }

    const updated = getLoggedInUser();
    if (updated) {
      setCurrentUser(updated);
      setIsOwnerMode(authResult.session?.user.role === 'OWNER');
      if (updated.outletId) {
        setSelectedOutletId(updated.outletId);
      }
    }
    setIsLocked(false);
    setPinError('');
    setStaffLoginPass('');
  };

  // Order state transitions with 3s Undo grace window & PostgreSQL DB Persistence
  const transitionOrder = (orderId: string, nextStatus: Order['status'], customReason?: string) => {
    const prevOrders = orders;
    const prevSelected = selectedOrder;
    const prevOverride = localStatusOverrides.current[orderId];
    const targetOrder = orders.find((o) => o.id === orderId);

    // Record in local overrides to ensure immediate persistent state during live polling
    localStatusOverrides.current[orderId] = nextStatus;

    // 1. Optimistic UI update
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id === orderId) {
          const updatedItems =
            nextStatus === 'PREPARING' || nextStatus === 'READY' || nextStatus === 'SERVED'
              ? o.items.map((it) => (it.status === 'CANCELLED' ? it : { ...it, status: nextStatus }))
              : o.items;
          return {
            ...o,
            status: nextStatus,
            items: updatedItems,
            needsAck: false,
            events: [
              ...o.events,
              {
                id: 'evt-' + Date.now(),
                orderId: o.id,
                previousStatus: o.status,
                newStatus: nextStatus,
                actorName: currentUser ? `${currentUser.name} (${currentUser.role})` : 'Staff',
                createdAt: 'Just now',
              },
            ],
          };
        }
        return o;
      })
    );
    if (selectedOrder?.id === orderId) {
      setSelectedOrder((prev) => (prev ? { ...prev, status: nextStatus, needsAck: false } : null));
    }

    scheduleUndoableAction({
      id: `order-transition-${orderId}`,
      label: `${targetOrder?.displayId || 'Order'} → ${nextStatus}`,
      onUndo: () => {
        if (prevOverride) {
          localStatusOverrides.current[orderId] = prevOverride;
        } else {
          delete localStatusOverrides.current[orderId];
        }
        setOrders(prevOrders);
        setSelectedOrder(prevSelected);
      },
      onExecute: async () => {
        try {
          const apiStatus = nextStatus === 'PENDING_APPROVAL' ? 'PENDING' : nextStatus;
          const res = await consoleAuthFetch(`/api/v1/console/orders/${orderId}/status`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              status: apiStatus,
              reason: customReason || (nextStatus === 'CANCELLED' ? 'Order cancelled' : undefined),
            }),
          });
          if (res.ok || (res.status === 400 && nextStatus === 'SERVED')) {
            delete localStatusOverrides.current[orderId];
            delete localItemStatusOverrides.current[orderId];
            fetchLiveOrders();
          } else if (res.status === 401) {
            if (!getConsoleAuthState()) {
              setIsLocked(true);
            }
          } else if (res.status !== 404) {
            delete localStatusOverrides.current[orderId];
            fetchLiveOrders();
          }
        } catch (err) {
          console.warn('Failed to persist status transition in database:', err);
        }
      },
    });
  };

  // Immediate item-wise KDS / Food Pass transition with optimistic store update & rollback on rejection.
  const transitionItem = async (
    orderId: string,
    itemId: string,
    nextStatus: 'PREPARING' | 'READY' | 'SERVED',
  ) => {
    const storeSnapshot = useStaffStore.getState();
    const prevOrders = storeSnapshot.orders;
    const prevKdsItems = storeSnapshot.kdsItems;
    const existingOrder = prevOrders.find((o) => o.id === orderId);
    const prevOrderOverride = localStatusOverrides.current[orderId];
    const prevItemOverrides = { ...(localItemStatusOverrides.current[orderId] ?? {}) };
    const nowIso = new Date().toISOString();

    const updatedOrderItems = existingOrder
      ? existingOrder.items.map((it) =>
          it.id === itemId
            ? {
                ...it,
                status: nextStatus,
                ...(nextStatus === 'READY' ? { readyAt: it.readyAt ?? nowIso } : {}),
              }
            : it,
        )
      : [];
    const nextDerivedStatus = existingOrder
      ? deriveOrderStatusFromItems(updatedOrderItems, existingOrder.status)
      : undefined;

    localItemStatusOverrides.current[orderId] = {
      ...(localItemStatusOverrides.current[orderId] ?? {}),
      [itemId]: nextStatus,
    };
    if (nextDerivedStatus) {
      localStatusOverrides.current[orderId] = nextDerivedStatus;
    }

    // Optimistic UI: update BOTH orders AND flattened kdsItems immediately
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        const updatedItems = o.items.map((it) =>
          it.id === itemId
            ? {
                ...it,
                status: nextStatus,
                ...(nextStatus === 'READY' ? { readyAt: it.readyAt ?? nowIso } : {}),
              }
            : it,
        );
        const derivedStatus = deriveOrderStatusFromItems(updatedItems, o.status);
        return { ...o, status: derivedStatus, items: updatedItems };
      }),
    );
    setKdsItems((prev) =>
      prev.map((ticket) =>
        ticket.itemId === itemId
          ? {
              ...ticket,
              itemStatus: nextStatus as any,
              ...(nextStatus === 'READY' ? { readyAt: ticket.readyAt ?? nowIso } : {}),
              holdStatus: 'RELEASED',
            }
          : ticket,
      ),
    );

    const rollbackOptimistic = () => {
      if (Object.keys(prevItemOverrides).length > 0) {
        localItemStatusOverrides.current[orderId] = prevItemOverrides;
      } else {
        delete localItemStatusOverrides.current[orderId];
      }
      if (prevOrderOverride) {
        localStatusOverrides.current[orderId] = prevOrderOverride;
      } else {
        delete localStatusOverrides.current[orderId];
      }
      setOrders(prevOrders);
      setKdsItems(prevKdsItems);
    };

    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
      );
      if (res.ok || (res.status === 400 && nextStatus === 'SERVED')) {
        if (localItemStatusOverrides.current[orderId]) {
          delete localItemStatusOverrides.current[orderId]![itemId];
          if (Object.keys(localItemStatusOverrides.current[orderId]!).length === 0) {
            delete localItemStatusOverrides.current[orderId];
            delete localStatusOverrides.current[orderId];
          }
        }
        void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      } else if (res.status === 403 || res.status === 409) {
        rollbackOptimistic();
        let msg =
          res.status === 403
            ? 'Kitchen staff cannot mark dishes as served for this outlet.'
            : 'Item already claimed by another chef';
        try {
          const body = await res.json();
          if (body?.message || body?.detail) msg = body.message || body.detail;
        } catch {}
        showStaffToast(`⚠️ ${msg}`);
        void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
      } else if (res.status === 401) {
        rollbackOptimistic();
        if (!getConsoleAuthState()) {
          setIsLocked(true);
        }
      } else {
        rollbackOptimistic();
        if (res.status !== 404) {
          console.warn('Item transition failed with status:', res.status);
          void Promise.all([fetchLiveOrders(), fetchKdsSnapshot()]);
        }
      }
    } catch (err) {
      rollbackOptimistic();
      console.warn('Failed to persist item status transition:', err);
    }
  };

  function isDessertOrPostMealDish(name?: string, notes?: string | null): boolean {
    const str = `${name || ''} ${notes || ''}`.toLowerCase();
    return (
      str.includes('ice cream') ||
      str.includes('kulfi') ||
      str.includes('gulab jamun') ||
      str.includes('halwa') ||
      str.includes('dessert') ||
      str.includes('sweet') ||
      str.includes('rasgulla') ||
      str.includes('filter coffee') ||
      str.includes('masala chai') ||
      str.includes('coffee') ||
      str.includes('tea') ||
      str.includes('warm gulab jamun') ||
      str.includes('serve later') ||
      str.includes('[serve_later]')
    );
  }

  // Shared per-item row renderer: puts the proceed button directly next to each item name
  const renderKdsOrderItems = (order: Order, qtyColor = 'var(--accent-cyan)') => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' }}>
      {order.items.map((item) => {
        const isPendingOrConfirmed = !item.status || item.status === 'PENDING' || item.status === 'CONFIRMED';
        const isPreparing = item.status === 'PREPARING';
        const isReady = item.status === 'READY';
        const isServed = item.status === 'SERVED';
        const isPostMeal = isDessertOrPostMealDish(item.name, item.notes);
        const isReleased = Boolean(item.notes && item.notes.includes('[RELEASED_TO_KITCHEN]'));
        const isOnHold = isPostMeal && !isReleased && (isPendingOrConfirmed || isPreparing);

        return (
          <div
            key={item.id}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '8px',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid rgba(255, 255, 255, 0.07)',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap', fontSize: '0.88rem' }}>
                <span style={{ fontWeight: 800, color: qtyColor }}>
                  {item.quantity}×
                </span>
                <span style={{ fontWeight: 700 }}>
                  {item.name.replace(/\s*\(Half\)$/i, '').trim()}
                </span>
                <span
                  style={{
                    background:
                      item.portion === 'HALF' || /\(Half\)/i.test(item.name)
                        ? 'rgba(59, 130, 246, 0.18)'
                        : 'rgba(148, 163, 184, 0.14)',
                    color:
                      item.portion === 'HALF' || /\(Half\)/i.test(item.name)
                        ? '#93c5fd'
                        : '#cbd5e1',
                    padding: '1px 5px',
                    borderRadius: '4px',
                    fontSize: '0.66rem',
                    fontWeight: 800,
                  }}
                >
                  {item.portion === 'HALF' || /\(Half\)/i.test(item.name) ? 'HALF' : 'FULL'}
                </span>
                {item.isComboItem && (
                  <span
                    style={{
                      background: 'rgba(249, 115, 22, 0.18)',
                      color: '#fb923c',
                      border: '1px solid rgba(249, 115, 22, 0.4)',
                      padding: '1px 5px',
                      borderRadius: '4px',
                      fontSize: '0.66rem',
                      fontWeight: 800,
                    }}
                  >
                    🔥 {item.comboName || 'Combo'}
                  </span>
                )}
                {item.targetTableNumber && item.targetTableNumber !== order.tableNumber && (
                  <span
                    style={{
                      background: 'rgba(245, 158, 11, 0.2)',
                      color: '#fbbf24',
                      border: '1px solid rgba(245, 158, 11, 0.45)',
                      padding: '1px 6px',
                      borderRadius: '4px',
                      fontSize: '0.7rem',
                      fontWeight: 800,
                    }}
                  >
                    → Table {item.targetTableNumber}
                  </span>
                )}
                {currentUser?.role !== 'KITCHEN' && (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.78rem' }}>
                    ({formatPaise(item.pricePaise * item.quantity)})
                  </span>
                )}
                {(item.dinerLabel || order.dinerLabel) && (
                  <span
                    style={{
                      background: 'rgba(56, 189, 248, 0.16)',
                      color: '#38bdf8',
                      border: '1px solid rgba(56, 189, 248, 0.35)',
                      padding: '1px 6px',
                      borderRadius: '999px',
                      fontSize: '0.68rem',
                      fontWeight: 700,
                    }}
                  >
                    👤 {item.dinerLabel || order.dinerLabel}
                  </span>
                )}
              </div>
              {item.notes && (
                <div style={{ fontSize: '0.74rem', color: 'var(--accent-amber)', marginTop: '2px' }}>
                  ↳ Note: {item.notes}
                </div>
              )}
              {isOnHold && (
                <div style={{ marginTop: '4px' }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 8px',
                      borderRadius: '4px',
                      background: 'rgba(168, 85, 247, 0.2)',
                      border: '1px solid rgba(168, 85, 247, 0.45)',
                      color: '#c084fc',
                      fontSize: '0.72rem',
                      fontWeight: 800,
                    }}
                  >
                    <span>⏳</span>
                    <span>ON HOLD · Serve Later (Guest will signal)</span>
                  </span>
                </div>
              )}
              {isReleased && (
                <div style={{ marginTop: '4px' }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 8px',
                      borderRadius: '4px',
                      background: 'rgba(245, 158, 11, 0.25)',
                      border: '1px solid rgba(245, 158, 11, 0.5)',
                      color: '#fbbf24',
                      fontSize: '0.72rem',
                      fontWeight: 800,
                    }}
                    className="pulse-glow"
                  >
                    <span>🔥</span>
                    <span>GUEST SIGNALLED · PREPARE NOW!</span>
                  </span>
                </div>
              )}
              <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '3px' }}>
                🕒 {item.createdAt || order.createdAt}
              </div>
            </div>

            <div style={{ flexShrink: 0 }}>
              {isPendingOrConfirmed && (
                <button
                  type="button"
                  onClick={() => transitionItem(order.id, item.id, 'PREPARING')}
                  className="btn-primary"
                  style={{
                    padding: '6px 10px',
                    fontSize: '0.76rem',
                    fontWeight: 800,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    background: 'linear-gradient(135deg, #0ea5e9, #0284c7)',
                  }}
                >
                  <span>🍳 Start Cooking</span>
                  <span>→</span>
                </button>
              )}

              {isPreparing && (
                <button
                  type="button"
                  onClick={() => transitionItem(order.id, item.id, 'READY')}
                  style={{
                    background: 'linear-gradient(135deg, #10b981, #059669)',
                    color: '#fff',
                    padding: '6px 10px',
                    borderRadius: 'var(--radius-sm)',
                    fontWeight: 800,
                    fontSize: '0.76rem',
                    border: 'none',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <span>🍽️ Plated &amp; Ready</span>
                  <span>→</span>
                </button>
              )}

              {isReady && (
                currentUser?.role === 'KITCHEN' ? (
                  <span
                    style={{
                      display: 'inline-block',
                      padding: '5px 8px',
                      borderRadius: '6px',
                      background: 'rgba(16, 185, 129, 0.14)',
                      border: '1px solid rgba(16, 185, 129, 0.3)',
                      color: '#10b981',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    ✓ On Pass
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => transitionItem(order.id, item.id, 'SERVED')}
                    className="btn-success"
                    style={{
                      padding: '6px 10px',
                      fontSize: '0.76rem',
                      fontWeight: 800,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <span>🏃 Served</span>
                    <span>✓</span>
                  </button>
                )
              )}

              {isServed && (
                <span
                  style={{
                    display: 'inline-block',
                    padding: '5px 8px',
                    borderRadius: '6px',
                    background: 'rgba(16, 185, 129, 0.15)',
                    color: '#10b981',
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    whiteSpace: 'nowrap',
                  }}
                >
                  ✓ Served
                </span>
              )}

              {item.status === 'CANCELLED' && (
                <span
                  style={{
                    display: 'inline-block',
                    padding: '5px 8px',
                    borderRadius: '6px',
                    background: 'rgba(239, 68, 68, 0.15)',
                    color: '#f87171',
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    whiteSpace: 'nowrap',
                  }}
                >
                  ✕ Cancelled
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );

  // Stock availability toggle
  const toggleStockItem = (itemId: string) => {
    setStock((prev) =>
      prev.map((item) => (item.id === itemId ? { ...item, isAvailable: !item.isAvailable } : item))
    );
  };

  // Waiter Call actions (persisted in PostgreSQL & fanned out via WebSocket)
  const acknowledgeCall = async (callId: string) => {
    setCalls((prev) =>
      prev.map((c) =>
        c.id === callId
          ? {
              ...c,
              status: 'ACKNOWLEDGED',
              acknowledgedByStaffId: currentUser?.id ?? null,
              acknowledgedByName: currentUser?.name ?? null,
              acknowledgedAt: new Date().toISOString(),
            }
          : c,
      ),
    );
    setLatestBellAlert((prev) => (prev && prev.id === callId ? null : prev));
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/service-calls/${encodeURIComponent(callId)}/acknowledge`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const msg =
          err?.code === 'ALREADY_ACKNOWLEDGED' && err?.acknowledgedByName
            ? `Already acknowledged by ${err.acknowledgedByName}`
            : err.detail || err.message || 'Unable to acknowledge service call.';
        showStaffToast(msg);
        void fetchLiveServiceCalls();
        return;
      }
      const updated = normalizeServiceCallPayload(await res.json().catch(() => null));
      if (updated) {
        useStaffStore.getState().upsertServiceCall(updated);
      }
      showStaffToast('✋ Service call claimed.');
    } catch {
      showStaffToast('Network error acknowledging service call.');
      void fetchLiveServiceCalls();
    }
  };

  const unclaimCall = async (callId: string) => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/tables/service-calls/${encodeURIComponent(callId)}/unclaim`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showStaffToast(err.detail || err.message || 'Unable to release service call.');
        void fetchLiveServiceCalls();
        return;
      }
      const updated = normalizeServiceCallPayload(await res.json().catch(() => null));
      if (updated) {
        useStaffStore.getState().upsertServiceCall(updated);
      }
      showStaffToast('↩️ Request released to Needs Action.');
    } catch {
      showStaffToast('Network error releasing service call.');
      void fetchLiveServiceCalls();
    }
  };

  const resolveCall = async (callId: string) => {
    setCalls((prev) => prev.filter((c) => c.id !== callId));
    setLatestBellAlert((prev) => (prev && prev.id === callId ? null : prev));
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/service-calls/${encodeURIComponent(callId)}/resolve`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showStaffToast(err.detail || err.message || 'Unable to resolve service call.');
        void fetchLiveServiceCalls();
        return;
      }
      showStaffToast('✓ Table bell resolved.');
    } catch {
      showStaffToast('Network error resolving service call.');
      void fetchLiveServiceCalls();
    }
  };

  // Unread badge counts: item-level READY dishes on the Food Pass waiting for pickup/delivery
  const pendingOrdersCount = orders.filter((o) => o.status === 'CONFIRMED' || o.status === 'PENDING_APPROVAL').length;
  const readyPassItems = React.useMemo(
    () => extractFoodPassReadyItems(kdsItems, orders),
    [kdsItems, orders],
  );
  const passTableGroups = React.useMemo(
    () => groupFoodPassReadyItems(readyPassItems, orders),
    [readyPassItems, orders],
  );
  const readyItemsCount = readyPassItems.length;
  const passOrdersCount = passTableGroups.length;
  const readyOrdersCount = readyItemsCount;
  const bellGroups = React.useMemo(
    () => partitionStaffServiceCalls(calls, currentUser?.id ?? null),
    [calls, currentUser?.id],
  );
  const pendingCallsCount = countActiveBellsBadge(calls, currentUser?.id ?? null);

  if (!hasMounted) {
    return (
      <div
        className="staff-shell"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: '#94a3b8',
          fontSize: '0.92rem',
          fontWeight: 600,
        }}
      >
        Loading station…
      </div>
    );
  }

  return (
    <div className="staff-shell">
      {/* ========================================================
          PERSISTENT TOP APP BAR
          ======================================================== */}
      <header className="staff-topbar">
        {/* Left: Brand & Branch Switcher */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          <Link
            href="/"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              textDecoration: 'none',
              color: 'inherit',
            }}
          >
            <div
              style={{
                width: '36px',
                height: '36px',
                background: 'linear-gradient(135deg, #06b6d4, #3b82f6)',
                borderRadius: '10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: '18px',
                boxShadow: 'var(--shadow-cyan)',
              }}
            >
              ⚡
            </div>
            <div>
              <div style={{ fontWeight: 800, fontSize: '1rem', letterSpacing: '-0.02em', display: 'flex', alignItems: 'center', gap: '6px' }}>
                DineFlow <span style={{ color: 'var(--accent-cyan)', fontSize: '0.75rem', fontWeight: 700, background: 'rgba(6,182,212,0.15)', padding: '2px 6px', borderRadius: '4px' }}>FLOOR</span>
              </div>
            </div>
          </Link>

          {/* OUTLET / BRANCH SWITCHER DROPDOWN */}
          <div style={{ position: 'relative' }}>
            <select
              value={selectedOutletId}
              onChange={(e) => setSelectedOutletId(e.target.value)}
              style={{
                background: 'rgba(15, 23, 42, 0.85)',
                color: '#f8fafc',
                border: '1px solid rgba(6, 182, 212, 0.4)',
                borderRadius: 'var(--radius-sm)',
                padding: '6px 12px',
                fontSize: '0.85rem',
                fontWeight: 700,
                cursor: 'pointer',
                outline: 'none',
              }}
            >
              {outletsList.map((outlet) => (
                <option key={outlet.id} value={outlet.id} style={{ background: '#0f172a', color: '#f8fafc' }}>
                  📍 {outlet.shortName || outlet.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Center: Live Station Indicators & Workstation Badges */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
          {/* Active Workstation Badge */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              background: 'rgba(6, 182, 212, 0.1)',
              border: '1px solid rgba(6, 182, 212, 0.35)',
              padding: '4px 12px',
              borderRadius: '999px',
            }}
          >
            <span style={{ fontSize: '0.76rem', fontWeight: 800, color: 'var(--accent-cyan)', letterSpacing: '0.02em' }}>
              {roleConfig.stationBadge}
            </span>
          </div>

          {/* Manager / Owner Station Switcher Pill */}
          {(currentUser?.role === 'MANAGER' || currentUser?.role === 'OWNER') && (
            <div
              style={{
                display: 'flex',
                gap: '2px',
                background: 'rgba(255, 255, 255, 0.05)',
                padding: '3px',
                borderRadius: '8px',
                border: '1px solid var(--border-light)',
              }}
            >
              {[
                { id: 'ORDERS', label: '🍳 Kitchen' },
                { id: 'TABLES', label: '🪑 Floor' },
                { id: 'PASS', label: `🍽️ Pass${readyOrdersCount > 0 ? ` (${readyOrdersCount})` : ''}` },
                { id: 'STOCK', label: '📋 Stock' },
                { id: 'CALLS', label: `🔔 Bells${pendingCallsCount > 0 ? ` (${pendingCallsCount})` : ''}` },
                { id: 'POS', label: '💳 POS' },
              ].map((st) => (
                <button
                  key={st.id}
                  onClick={() => setActiveTab(st.id as StaffTab)}
                  style={{
                    padding: '3px 8px',
                    borderRadius: '5px',
                    border: 'none',
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: activeTab === st.id ? 'var(--accent-cyan)' : 'transparent',
                    color: activeTab === st.id ? '#000' : 'var(--text-secondary)',
                  }}
                >
                  {st.label}
                </button>
              ))}
            </div>
          )}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '7px',
              background: 'rgba(255, 255, 255, 0.04)',
              padding: '5px 12px',
              borderRadius: '999px',
              border: '1px solid var(--border-light)',
            }}
          >
            <div className={`connection-dot ${connectionStatus}`} />
            <span style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
              {connectionStatus === 'live' ? 'WebSocket Live' : 'Polling Sync'}
            </span>
          </div>

          {/* Sound Mute/Unmute Toggle Button */}
          <button
            onClick={() =>
              setIsSoundMuted((prev) => {
                const next = !prev;
                setKdsAudioPrefs({ muted: next });
                return next;
              })
            }
            title={isSoundMuted ? 'Sound is Muted. Click to enable sound alerts' : 'Sound is Active. Click to mute'}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              background: isSoundMuted ? 'rgba(255, 255, 255, 0.05)' : 'rgba(16, 185, 129, 0.15)',
              border: `1px solid ${isSoundMuted ? 'var(--border-light)' : 'rgba(16, 185, 129, 0.3)'}`,
              borderRadius: '999px',
              padding: '4px 10px',
              color: isSoundMuted ? 'var(--text-secondary)' : '#10b981',
              fontSize: '0.76rem',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            <span>{isSoundMuted ? '🔕 Muted' : '🔔 Sound'}</span>
          </button>

          {/* Food Pass alert pill for Captain / Waiter */}
          {readyOrdersCount > 0 && roleConfig.allowedTabs.includes('PASS') && (
            <button
              onClick={() => setActiveTab('PASS')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                background: 'rgba(16, 185, 129, 0.2)',
                border: '1px solid #10b981',
                color: '#fff',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
              className="pulse-glow"
            >
              🍽️ {readyOrdersCount} on Pass
            </button>
          )}

          {calls.length > 0 && roleConfig.allowedTabs.includes('CALLS') && (
            <button
              onClick={() => setActiveTab('CALLS')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                background: 'rgba(244, 63, 94, 0.2)',
                border: '1px solid var(--accent-rose)',
                color: '#fff',
                padding: '4px 12px',
                borderRadius: '999px',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
              className="pulse-glow"
            >
              🔔 {calls.length} Table Bell{calls.length > 1 ? 's' : ''}
            </button>
          )}
        </div>

        {/* Right: Staff Identity & PIN Quick-Lock */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          {isOwnerMode ? (
            <button
              onClick={() => setShowSwitchUserModal(true)}
              title="Executive Owner: Click to switch staff accounts without logging out"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1.5px solid #f59e0b',
                borderRadius: 'var(--radius-sm)',
                padding: '6px 12px',
                color: '#f8fafc',
                cursor: 'pointer',
              }}
            >
              <span style={{ fontSize: '18px' }}>{currentUser?.avatar || '👤'}</span>
              <div style={{ textAlign: 'left', lineHeight: 1.2 }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 800 }}>{currentUser?.name || 'Staff User'}</div>
                <div style={{ fontSize: '0.7rem', color: '#f59e0b', fontWeight: 700 }}>
                  👑 OWNER · {currentUser?.role || 'CAPTAIN'}
                </div>
              </div>
              <span style={{ fontSize: '10px', color: '#f59e0b' }}>▼</span>
            </button>
          ) : (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid var(--border-light)',
                borderRadius: 'var(--radius-sm)',
                padding: '6px 12px',
                color: '#f8fafc',
              }}
            >
              <span style={{ fontSize: '18px' }}>{currentUser?.avatar || '👤'}</span>
              <div style={{ textAlign: 'left', lineHeight: 1.2 }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>{currentUser?.name || 'Staff User'}</div>
                <div style={{ fontSize: '0.7rem', color: 'var(--accent-cyan)', fontWeight: 600 }}>
                  {currentUser?.role || 'CAPTAIN'}
                </div>
              </div>
            </div>
          )}

          {isOwnerMode && (
            <Link
              href="/owner"
              title="Return to Owner Executive Cockpit"
              style={{
                background: 'rgba(6, 182, 212, 0.12)',
                border: '1px solid rgba(6, 182, 212, 0.3)',
                borderRadius: 'var(--radius-sm)',
                padding: '7px 11px',
                color: 'var(--accent-cyan)',
                fontSize: '12px',
                fontWeight: 700,
                textDecoration: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              👑 Owner Portal
            </Link>
          )}

          <button
            onClick={() => setIsLocked(true)}
            title="Lock Console (Require PIN)"
            style={{
              background: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid var(--border-light)',
              borderRadius: 'var(--radius-sm)',
              padding: '7px 11px',
              color: 'var(--text-secondary)',
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            🔒 Lock
          </button>

          <button
            onClick={handleSignOut}
            title="Sign Out of Station"
            style={{
              background: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              borderRadius: 'var(--radius-sm)',
              padding: '7px 11px',
              color: '#f87171',
              fontSize: '13px',
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              cursor: 'pointer',
            }}
          >
            🚪 Sign Out
          </button>
        </div>
      </header>

      {/* ========================================================
          MAIN APP CONTENT CONTAINER
          ======================================================== */}
      <main style={{ paddingBottom: '80px', minHeight: 'calc(100vh - 64px)' }}>
        {/* Captain & Floor Serve Later Auto-Prompter Banner */}
        <ServeLaterPromptBanner />

        {/* Real-Time Captain & Waiter Service Bell Alert Banner */}
        {latestBellAlert && (
          <div
            data-testid="live-bell-alert-banner"
            role="alert"
            style={{
              margin: '12px 20px 0',
              padding: '12px 16px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, rgba(244, 63, 94, 0.22), rgba(245, 158, 11, 0.18))',
              border: '1.5px solid rgba(244, 63, 94, 0.6)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap',
              boxShadow: '0 8px 24px rgba(244, 63, 94, 0.22)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <span style={{ fontSize: '1.35rem' }}>
                {(latestBellAlert.recallCount ?? 0) > 0 ? '⚠️' : '🔔'}
              </span>
              <div>
                <div style={{ fontWeight: 900, fontSize: '0.95rem', color: '#fff' }}>
                  {(latestBellAlert.recallCount ?? 0) > 0
                    ? `Table ${latestBellAlert.table} recalled — waiting 10m+`
                    : `Table ${latestBellAlert.table} — ${
                        latestBellAlert.reasons && latestBellAlert.reasons.length > 0
                          ? latestBellAlert.reasons.map(formatServiceCallReasonLabel).join(' & ')
                          : formatServiceCallReasonLabel(latestBellAlert.reason)
                      }`}
                </div>
                {(latestBellAlert.recallCount ?? 0) > 0 && (
                  <div style={{ fontSize: '0.78rem', color: '#fecdd3', fontWeight: 700 }}>
                    {latestBellAlert.reasons && latestBellAlert.reasons.length > 0
                      ? latestBellAlert.reasons.map(formatServiceCallReasonLabel).join(' & ')
                      : formatServiceCallReasonLabel(latestBellAlert.reason)}
                  </div>
                )}
                {latestBellAlert.message && (
                  <div style={{ fontSize: '0.8rem', color: '#fde68a', fontWeight: 600 }}>
                    “{latestBellAlert.message}”
                  </div>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                type="button"
                onClick={() => void acknowledgeCall(latestBellAlert.id)}
                style={{
                  background: 'var(--accent-amber)',
                  color: '#000',
                  padding: '6px 12px',
                  borderRadius: '8px',
                  fontWeight: 800,
                  fontSize: '0.78rem',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                ✋ Acknowledge
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('CALLS');
                  setLatestBellAlert(null);
                }}
                style={{
                  background: 'rgba(255, 255, 255, 0.12)',
                  color: '#fff',
                  padding: '6px 12px',
                  borderRadius: '8px',
                  fontWeight: 700,
                  fontSize: '0.78rem',
                  border: '1px solid rgba(255, 255, 255, 0.22)',
                  cursor: 'pointer',
                }}
              >
                Open Bells
              </button>
              <button
                type="button"
                aria-label="Dismiss alert"
                onClick={() => setLatestBellAlert(null)}
                style={{
                  background: 'transparent',
                  color: '#cbd5e1',
                  padding: '4px 8px',
                  border: 'none',
                  fontSize: '0.9rem',
                  cursor: 'pointer',
                }}
              >
                ✕
              </button>
            </div>
          </div>
        )}

        {/* TAB 1: KITCHEN DISPLAY SYSTEM (KDS) */}
        {(activeTab === 'ORDERS' || activeView === 'KDS') && (
          <KdsKanbanBoard
            currentOutlet={currentOutlet}
            currentUser={currentUser}
            currentUserRole={currentRole}
            kitchenCanMarkServed={Boolean(currentOutlet.kitchenCanMarkServed)}
            kitchenStations={kitchenStations}
            canMultiStationKds={staffHasFeature(FeatureKey.MULTI_STATION_KDS)}
            canVoidItem={true}
            canPrintKot={staffHasFeature(FeatureKey.THERMAL_PRINT_BRIDGE)}
            recentBumpedCount={recentBumpedCount}
            onTransitionItem={transitionItem}
            onTransitionOrder={transitionOrder}
            onVoidItem={handleVoidKdsItem}
            onPrintKot={(orderId, itemId, stationId) =>
              handlePrintKot(orderId, itemId, stationId)
            }
            onRecallItem={handleRecallKdsItem}
            onFetchRecentBumped={fetchRecentBumpedItems}
            onAudioMutedChange={(muted) => setIsSoundMuted(muted)}
            onSettleOrder={(order) => setCollectPaymentOrder(order)}
            onCheckinFireOrder={handleCheckinFireOrder}
            onSelectOutlet={(outletId) => setSelectedOutletId(outletId)}
          />
        )}

        {/* TAB: FOOD PASS & EXPEDITER (CAPTAIN & WAITER SERVICE) */}
        {activeTab === 'PASS' && (
          <div style={{ padding: '20px 24px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '20px',
                flexWrap: 'wrap',
                gap: '12px',
              }}
            >
              <div>
                <h2 style={{ fontSize: '1.4rem', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '8px' }}>
                  🍽️ Food Pass &amp; Expediter Station
                </h2>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                  Dishes plated &amp; hot from kitchen · Pick up and deliver to guests at tables
                </p>
              </div>

              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <span
                  style={{
                    background: readyItemsCount > 0 ? 'rgba(16, 185, 129, 0.2)' : 'rgba(255, 255, 255, 0.05)',
                    color: readyItemsCount > 0 ? '#10b981' : 'var(--text-muted)',
                    border: `1px solid ${readyItemsCount > 0 ? 'rgba(16, 185, 129, 0.4)' : 'var(--border-light)'}`,
                    padding: '6px 14px',
                    borderRadius: '999px',
                    fontSize: '0.82rem',
                    fontWeight: 800,
                  }}
                  className={readyItemsCount > 0 ? 'pulse-glow' : ''}
                >
                  ⚡ {readyItemsCount} Dish{readyItemsCount === 1 ? '' : 'es'} Waiting on Pass ({passOrdersCount} Table{passOrdersCount === 1 ? '' : 's'})
                </span>
                {readyItemsCount > 0 && (
                  <button
                    type="button"
                    onClick={async () => {
                      for (const item of readyPassItems) {
                        void transitionItem(item.orderId, item.itemId, 'SERVED');
                      }
                      showStaffToast(
                        `✓ Delivered ${readyPassItems.length} ready dish${readyPassItems.length === 1 ? '' : 'es'} to tables!`,
                      );
                    }}
                    style={{
                      background: 'rgba(16, 185, 129, 0.15)',
                      border: '1px solid rgba(16, 185, 129, 0.35)',
                      color: '#34d399',
                      padding: '6px 12px',
                      borderRadius: '8px',
                      fontSize: '0.8rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    ✓ Mark All Delivered
                  </button>
                )}
              </div>
            </div>

            {/* Item-Level Ready Dishes on Pass (Grouped by Table -> Order ORD-XXXX) */}
            {readyItemsCount === 0 ? (
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1.5px dashed var(--border-light)',
                  borderRadius: 'var(--radius-lg)',
                  padding: '50px 20px',
                  textAlign: 'center',
                  maxWidth: '560px',
                  margin: '30px auto',
                }}
              >
                <div style={{ fontSize: '44px', marginBottom: '14px' }}>✨</div>
                <h3 style={{ fontSize: '1.2rem', fontWeight: 800, marginBottom: '6px' }}>
                  Food Pass is Clear
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.86rem' }}>
                  All prepared dishes have been delivered to guests. As soon as the kitchen marks any dish &quot;Plated &amp; Ready&quot;, it will appear right here with destination table details for immediate pickup.
                </p>
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
                  gap: '20px',
                  marginBottom: '32px',
                }}
              >
                {passTableGroups.map((tableGroup) => (
                  <div
                    key={tableGroup.tableKey}
                    className="kds-order-ticket pulse-glow"
                    style={{
                      borderLeft: '5px solid #10b981',
                      background: 'rgba(15, 23, 42, 0.88)',
                      boxShadow: '0 8px 24px rgba(16, 185, 129, 0.15)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '14px',
                    }}
                  >
                    {/* Table Header */}
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span
                          style={{
                            background: '#10b981',
                            color: '#000',
                            fontWeight: 900,
                            fontSize: '1rem',
                            padding: '3px 10px',
                            borderRadius: '6px',
                          }}
                        >
                          {tableGroup.orderType === 'TAKEAWAY'
                            ? '🛍️ Takeaway'
                            : `Table ${tableGroup.tableNumber}`}
                        </span>
                        <span style={{ fontSize: '0.78rem', color: '#34d399', fontWeight: 800 }}>
                          🔥 {tableGroup.totalReadyCount} READY ON PASS
                        </span>
                      </div>
                      {tableGroup.oldestReadyAt && (
                        <span
                          style={{
                            fontSize: '0.74rem',
                            fontWeight: 800,
                            color: '#fcd34d',
                            background: 'rgba(245, 158, 11, 0.14)',
                            border: '1px solid rgba(245, 158, 11, 0.35)',
                            padding: '2px 8px',
                            borderRadius: '999px',
                          }}
                        >
                          ⏱️ Waiting{' '}
                          {Math.max(
                            0,
                            Math.floor((Date.now() - new Date(tableGroup.oldestReadyAt).getTime()) / 60000),
                          )}
                          m
                        </span>
                      )}
                    </div>

                    {/* Orders under this Table */}
                    {tableGroup.orders.map((orderGroup) => (
                      <div
                        key={orderGroup.orderId}
                        style={{
                          background: 'rgba(255, 255, 255, 0.03)',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          borderRadius: '10px',
                          padding: '12px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '10px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '8px',
                            flexWrap: 'wrap',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ fontFamily: 'monospace', fontWeight: 800, fontSize: '0.88rem', color: '#fbbf24' }}>
                              {orderGroup.displayId}
                            </span>
                            {orderGroup.dinerLabel && (
                              <span
                                style={{
                                  background: 'rgba(56, 189, 248, 0.16)',
                                  color: '#38bdf8',
                                  border: '1px solid rgba(56, 189, 248, 0.35)',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                }}
                              >
                                👤 {orderGroup.dinerLabel}
                              </span>
                            )}
                          </div>
                          <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
                            🕒 {orderGroup.createdAt}
                          </span>
                        </div>

                        {/* Each READY Dish Row */}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                          {orderGroup.items.map((item) => {
                            const classified = classifyKdsItemCustomizations({
                              dishName: item.dishName,
                              portion: item.portion,
                              spiceLevel: item.spiceLevel,
                              notes: item.notes,
                              modifiers: item.modifiers,
                              allergens: item.allergens,
                            } as any);
                            const waitMins = item.readyAt
                              ? Math.max(0, Math.floor((Date.now() - new Date(item.readyAt).getTime()) / 60000))
                              : null;

                            return (
                              <div
                                key={item.itemId}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '10px',
                                  padding: '10px',
                                  borderRadius: '8px',
                                  background: 'rgba(16, 185, 129, 0.08)',
                                  border: '1px solid rgba(16, 185, 129, 0.25)',
                                  flexWrap: 'wrap',
                                }}
                              >
                                <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                    <span style={{ fontWeight: 900, fontSize: '1rem', color: '#34d399' }}>
                                      {item.quantity}×
                                    </span>
                                    <span style={{ fontWeight: 800, fontSize: '0.94rem', color: '#f8fafc' }}>
                                      {item.dishName.replace(/\s*\(Half\)$/i, '').trim()}
                                    </span>
                                    {item.portion === 'HALF' && (
                                      <span
                                        style={{
                                          background: 'rgba(59, 130, 246, 0.2)',
                                          color: '#93c5fd',
                                          padding: '1px 6px',
                                          borderRadius: '4px',
                                          fontSize: '0.68rem',
                                          fontWeight: 800,
                                        }}
                                      >
                                        HALF
                                      </span>
                                    )}
                                    {item.dinerLabel && (
                                      <span
                                        style={{
                                          background: 'rgba(56, 189, 248, 0.14)',
                                          border: '1px solid rgba(56, 189, 248, 0.35)',
                                          color: '#7dd3fc',
                                          padding: '1px 6px',
                                          borderRadius: '4px',
                                          fontSize: '0.7rem',
                                          fontWeight: 700,
                                        }}
                                      >
                                        👤 {item.dinerLabel}
                                      </span>
                                    )}
                                    {item.stationName && (
                                      <span
                                        style={{
                                          background: `${item.stationColor || '#38bdf8'}22`,
                                          border: `1px solid ${item.stationColor || '#38bdf8'}55`,
                                          color: item.stationColor || '#38bdf8',
                                          padding: '1px 6px',
                                          borderRadius: '4px',
                                          fontSize: '0.7rem',
                                          fontWeight: 700,
                                        }}
                                      >
                                        🍳 {item.stationName}
                                      </span>
                                    )}
                                    {waitMins !== null && (
                                      <span style={{ fontSize: '0.7rem', color: '#fcd34d', fontWeight: 700 }}>
                                        ⏱️ {waitMins}m on pass
                                      </span>
                                    )}
                                  </div>

                                  {(classified.allergens.length > 0 ||
                                    classified.visibleCustomizations.length > 0 ||
                                    classified.freeTextNote) && (
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', alignItems: 'center' }}>
                                      {classified.allergens.length > 0 && (
                                        <span
                                          style={{
                                            background: 'rgba(239, 68, 68, 0.2)',
                                            border: '1px solid rgba(239, 68, 68, 0.5)',
                                            color: '#fca5a5',
                                            padding: '1px 6px',
                                            borderRadius: '4px',
                                            fontSize: '0.7rem',
                                            fontWeight: 800,
                                          }}
                                        >
                                          ⚠️ {classified.allergens.join(', ')}
                                        </span>
                                      )}
                                      {classified.visibleCustomizations.map((cust, cIdx) => (
                                        <span
                                          key={`${cust.label}-${cIdx}`}
                                          style={{
                                            background: 'rgba(148, 163, 184, 0.16)',
                                            border: '1px solid rgba(148, 163, 184, 0.3)',
                                            color: '#e2e8f0',
                                            padding: '1px 6px',
                                            borderRadius: '4px',
                                            fontSize: '0.7rem',
                                            fontWeight: 700,
                                          }}
                                        >
                                          {cust.label}
                                        </span>
                                      ))}
                                      {classified.freeTextNote && (
                                        <span style={{ fontSize: '0.72rem', color: '#cbd5e1', fontStyle: 'italic' }}>
                                          💬 &quot;{classified.freeTextNote}&quot;
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>

                                <button
                                  type="button"
                                  onClick={() => {
                                    void transitionItem(item.orderId, item.itemId, 'SERVED');
                                    showStaffToast(
                                      `✓ Delivered ${item.quantity}× ${item.dishName} to Table ${tableGroup.tableNumber}`,
                                    );
                                  }}
                                  style={{
                                    background: 'linear-gradient(135deg, #10b981, #059669)',
                                    color: '#ffffff',
                                    padding: '8px 14px',
                                    borderRadius: '8px',
                                    border: 'none',
                                    fontWeight: 800,
                                    fontSize: '0.8rem',
                                    cursor: 'pointer',
                                    whiteSpace: 'nowrap',
                                    boxShadow: '0 2px 10px rgba(16, 185, 129, 0.3)',
                                  }}
                                >
                                  ✓ Delivered to Table
                                </button>
                              </div>
                            );
                          })}
                        </div>

                        {orderGroup.stillCookingDishes.length > 0 && (
                          <div
                            style={{
                              padding: '7px 10px',
                              background: 'rgba(245, 158, 11, 0.12)',
                              border: '1px solid rgba(245, 158, 11, 0.3)',
                              borderRadius: '6px',
                              color: '#fbbf24',
                              fontSize: '0.76rem',
                              fontWeight: 700,
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            <span>⏳</span>
                            <span>
                              Kitchen still preparing {orderGroup.stillCookingDishes.length} dish
                              {orderGroup.stillCookingDishes.length === 1 ? '' : 'es'}:{' '}
                              {orderGroup.stillCookingDishes
                                .map((d) => `${d.quantity}× ${d.name}`)
                                .join(', ')}
                            </span>
                          </div>
                        )}
                      </div>
                    ))}

                    {/* Bulk deliver ready dishes for entire table */}
                    <button
                      type="button"
                      onClick={() => {
                        for (const og of tableGroup.orders) {
                          for (const it of og.items) {
                            void transitionItem(it.orderId, it.itemId, 'SERVED');
                          }
                        }
                        showStaffToast(
                          `✓ Delivered all ${tableGroup.totalReadyCount} ready dish${tableGroup.totalReadyCount === 1 ? '' : 'es'} to ${
                            tableGroup.orderType === 'TAKEAWAY' ? 'Takeaway guest' : `Table ${tableGroup.tableNumber}`
                          }!`,
                        );
                      }}
                      style={{
                        width: '100%',
                        background: 'linear-gradient(135deg, #10b981, #059669)',
                        color: '#fff',
                        padding: '12px',
                        borderRadius: 'var(--radius-sm)',
                        fontWeight: 900,
                        fontSize: '0.9rem',
                        border: 'none',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '8px',
                        boxShadow: '0 4px 14px rgba(16, 185, 129, 0.3)',
                      }}
                    >
                      <span>🏃 Deliver All Ready ({tableGroup.totalReadyCount}) to {tableGroup.orderType === 'TAKEAWAY' ? 'Takeaway' : `Table ${tableGroup.tableNumber}`}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Recently Served Section */}
            {orders.filter((o) => o.status === 'SERVED').length > 0 && (
              <div style={{ marginTop: '20px' }}>
                <h3 style={{ fontSize: '1.05rem', fontWeight: 800, marginBottom: '12px', color: 'var(--text-secondary)' }}>
                  ✅ Recently Served Orders
                </h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '12px' }}>
                  {orders
                    .filter((o) => o.status === 'SERVED')
                    .slice(0, 6)
                    .map((o) => (
                      <div
                        key={o.id}
                        style={{
                          background: 'rgba(255, 255, 255, 0.03)',
                          border: '1px solid var(--border-light)',
                          borderRadius: '8px',
                          padding: '12px 14px',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 800, color: 'var(--accent-cyan)' }}>{o.tableNumber}</span>
                            <span style={{ fontWeight: 700, fontSize: '0.85rem' }}>{o.displayId}</span>
                            {o.dinerLabel && (
                              <span
                                style={{
                                  background: 'rgba(56, 189, 248, 0.14)',
                                  color: '#38bdf8',
                                  border: '1px solid rgba(56, 189, 248, 0.3)',
                                  padding: '1px 7px',
                                  borderRadius: '999px',
                                  fontSize: '0.68rem',
                                  fontWeight: 700,
                                }}
                              >
                                👤 {o.dinerLabel}
                              </span>
                            )}
                            <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>🕒 {o.createdAt}</span>
                          </div>
                          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                            {o.items.map((it) => `${it.quantity}× ${it.name}`).join(', ')}
                          </div>
                        </div>
                        <span className="status-chip chip-green" style={{ fontSize: '0.7rem' }}>
                          SERVED
                        </span>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: TABLE FLOOR MAP */}
        {(activeTab === 'TABLES' || activeView === 'FLOOR') && (
          <FloorMapView
            currentOutlet={currentOutlet}
            diningSections={diningSections}
            canTransferMerge={staffHasFeature(FeatureKey.FLOOR_TRANSFER_MERGE)}
            canOperateFloor={['OWNER', 'MANAGER', 'CAPTAIN', 'WAITER'].includes(currentRole)}
            onSelectTable={(table) => setSelectedTable(table)}
            onMarkTableCleaned={handleMarkTableCleaned}
            onUpdateFloorState={handleUpdateTableFloorState}
            onTransferTable={handleTransferTable}
            onMergeTables={handleMergeTables}
            onUnmergeTables={handleUnmergeTables}
            onCheckinFireOrder={handleCheckinFireOrder}
            onAcknowledgeCall={acknowledgeCall}
            onResolveCall={resolveCall}
            onSelectOutlet={(outletId) => setSelectedOutletId(outletId)}
          />
        )}

        {/* TAB 3: 86 STOCK AVAILABILITY MANAGEMENT */}
        {activeTab === 'STOCK' && (
          <div style={{ padding: '20px 24px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '18px',
                flexWrap: 'wrap',
                gap: '12px',
              }}
            >
              <div>
                <h2 style={{ fontSize: '1.4rem', fontWeight: 800 }}>Out of Stock & Availability</h2>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                  Instantly toggle items out-of-stock across customer QR digital menus
                </p>
              </div>

              <input
                type="text"
                placeholder="Search dishes or categories..."
                value={stockSearch}
                onChange={(e) => setStockSearch(e.target.value)}
                style={{
                  background: 'var(--bg-surface)',
                  color: '#fff',
                  border: '1px solid var(--border-light)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '8px 14px',
                  width: '260px',
                  fontSize: '0.85rem',
                }}
              />
            </div>

            {stock.length === 0 ? (
              <div
                style={{
                  background: 'var(--bg-card)',
                  border: '1.5px dashed var(--border-light)',
                  borderRadius: 'var(--radius-lg)',
                  padding: '60px 20px',
                  textAlign: 'center',
                  maxWidth: '600px',
                  margin: '40px auto',
                }}
              >
                <div style={{ fontSize: '48px', marginBottom: '16px' }}>📋</div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 700, marginBottom: '8px' }}>
                  No Menu Configured in {currentOutlet.shortName || currentOutlet.name}
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                  Menu items and categories can be created and managed in the Owner Cockpit.
                </p>
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
                  gap: '16px',
                }}
              >
                {stock
                  .filter(
                    (item) =>
                      stockSearch === '' ||
                      item.name.toLowerCase().includes(stockSearch.toLowerCase()) ||
                      item.categoryName.toLowerCase().includes(stockSearch.toLowerCase())
                  )
                  .map((item) => (
                    <div
                      key={item.id}
                      style={{
                        background: item.isAvailable ? 'var(--bg-card)' : 'rgba(244, 63, 94, 0.08)',
                        border: item.isAvailable ? '1px solid var(--border-card)' : '1.5px solid var(--accent-rose)',
                        borderRadius: 'var(--radius-md)',
                        padding: '16px',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                          <span
                            style={{
                              fontSize: '0.75rem',
                              fontWeight: 800,
                              color: item.vegType === 'VEG' ? '#10b981' : item.vegType === 'VEGAN' ? '#06b6d4' : '#f43f5e',
                            }}
                          >
                            ● {item.vegType}
                          </span>
                          <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{item.categoryName}</span>
                        </div>

                        <div style={{ fontWeight: 800, fontSize: '0.98rem', marginTop: '6px' }}>{item.name}</div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>{item.nameHindi}</div>
                        <div style={{ fontSize: '0.95rem', fontWeight: 800, color: 'var(--accent-cyan)', marginTop: '8px' }}>
                          {formatPaise(item.pricePaise)}
                        </div>
                      </div>

                      <div
                        style={{
                          marginTop: '16px',
                          paddingTop: '12px',
                          borderTop: '1px solid var(--border-light)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <span style={{ fontSize: '0.8rem', fontWeight: 700, color: item.isAvailable ? '#10b981' : 'var(--accent-rose)' }}>
                          {item.isAvailable ? `In Stock (${item.stockCount ?? '∞'})` : 'OUT OF STOCK'}
                        </span>

                        <button
                          onClick={() => toggleStockItem(item.id)}
                          style={{
                            background: item.isAvailable ? 'rgba(244, 63, 94, 0.2)' : 'rgba(16, 185, 129, 0.2)',
                            color: item.isAvailable ? 'var(--accent-rose)' : '#10b981',
                            border: `1px solid ${item.isAvailable ? 'var(--accent-rose)' : '#10b981'}`,
                            padding: '6px 12px',
                            borderRadius: 'var(--radius-sm)',
                            fontWeight: 700,
                            fontSize: '0.78rem',
                          }}
                        >
                          {item.isAvailable ? 'Mark Out of Stock' : 'Restore Item'}
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 4: TABLE CALL BELLS */}
        {activeTab === 'MENU' && (currentRole === 'MANAGER' || currentRole === 'OWNER') && (
          <div style={{ padding: '20px 24px' }}>
            <MenuCatalogManager
              outletId={selectedOutletId}
              outletName={currentOutlet.shortName || currentOutlet.name}
              onToast={showStaffToast}
            />
          </div>
        )}

        {activeTab === 'CALLS' && (
          <div style={{ padding: '20px 24px', maxWidth: '800px', margin: '0 auto' }}>
            <div style={{ marginBottom: '20px' }}>
              <h2 style={{ fontSize: '1.4rem', fontWeight: 800 }}>Table Service Requests</h2>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                Audible table call requests from guests dining in {currentOutlet.shortName}
              </p>
            </div>

            {calls.length === 0 ? (
              <div
                style={{
                  background: 'var(--bg-card)',
                  borderRadius: 'var(--radius-lg)',
                  padding: '60px 20px',
                  textAlign: 'center',
                  border: '1px solid var(--border-card)',
                }}
              >
                <div style={{ fontSize: '48px', marginBottom: '16px' }}>✨</div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 700, marginBottom: '6px' }}>All Tables Attended</h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                  No pending waiter calls or payment requests right now.
                </p>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                {(() => {
                  const isManagerOrOwner = currentRole === 'MANAGER' || currentRole === 'OWNER';
                  const renderCallCard = (
                    call: ServiceCall,
                    group: 'NEEDS_ACTION' | 'MY_ACTIVE' | 'OTHERS',
                  ) => {
                    const reasonList =
                      call.reasons && call.reasons.length > 0
                        ? call.reasons
                        : [call.reason];
                    const isRecalled = (call.recallCount ?? 0) > 0;
                    const borderStyle =
                      group === 'NEEDS_ACTION'
                        ? isRecalled
                          ? '1.5px solid #ef4444'
                          : '1.5px solid var(--accent-rose)'
                        : group === 'MY_ACTIVE'
                          ? '1.5px solid rgba(16, 185, 129, 0.55)'
                          : '1px solid rgba(148, 163, 184, 0.25)';
                    return (
                      <div
                        key={call.id}
                        data-testid={`staff-bell-card-${call.id}`}
                        style={{
                          background:
                            group === 'OTHERS' ? 'rgba(15, 23, 42, 0.55)' : 'var(--bg-card)',
                          border: borderStyle,
                          borderRadius: 'var(--radius-md)',
                          padding: '16px 18px',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '14px',
                          flexWrap: 'wrap',
                          opacity: group === 'OTHERS' ? 0.85 : 1,
                          boxShadow: group === 'NEEDS_ACTION' ? 'var(--shadow-glow)' : 'none',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flex: 1, minWidth: '220px' }}>
                          <div
                            style={{
                              width: '48px',
                              height: '48px',
                              background:
                                group === 'NEEDS_ACTION'
                                  ? 'rgba(244, 63, 94, 0.2)'
                                  : group === 'MY_ACTIVE'
                                    ? 'rgba(16, 185, 129, 0.16)'
                                    : 'rgba(148, 163, 184, 0.15)',
                              color:
                                group === 'NEEDS_ACTION'
                                  ? 'var(--accent-rose)'
                                  : group === 'MY_ACTIVE'
                                    ? '#34d399'
                                    : '#94a3b8',
                              borderRadius: '12px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontWeight: 900,
                              fontSize: '1.15rem',
                              flexShrink: 0,
                            }}
                          >
                            {call.table}
                          </div>
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              {reasonList.map((r) => (
                                <span
                                  key={r}
                                  style={{
                                    fontSize: '0.78rem',
                                    fontWeight: 800,
                                    padding: '3px 9px',
                                    borderRadius: '999px',
                                    background: 'rgba(255, 255, 255, 0.08)',
                                    border: '1px solid rgba(255, 255, 255, 0.14)',
                                    color: '#f8fafc',
                                  }}
                                >
                                  {formatServiceCallReasonLabel(r)}
                                </span>
                              ))}
                              {isRecalled && group === 'NEEDS_ACTION' && (
                                <span
                                  data-testid={`bell-recalled-badge-${call.id}`}
                                  style={{
                                    fontSize: '0.7rem',
                                    fontWeight: 800,
                                    padding: '2px 8px',
                                    borderRadius: '999px',
                                    background: 'rgba(239, 68, 68, 0.2)',
                                    color: '#fca5a5',
                                    border: '1px solid rgba(239, 68, 68, 0.5)',
                                  }}
                                >
                                  ⚠️ Recalled (10m+) · #{call.recallCount}
                                </span>
                              )}
                              {group === 'MY_ACTIVE' && (
                                <span
                                  style={{
                                    fontSize: '0.7rem',
                                    fontWeight: 800,
                                    padding: '2px 8px',
                                    borderRadius: '999px',
                                    background: 'rgba(16, 185, 129, 0.16)',
                                    color: '#34d399',
                                    border: '1px solid rgba(16, 185, 129, 0.35)',
                                  }}
                                >
                                  ✓ Claimed by You
                                </span>
                              )}
                              {group === 'OTHERS' && (
                                <span
                                  style={{
                                    fontSize: '0.7rem',
                                    fontWeight: 700,
                                    padding: '2px 8px',
                                    borderRadius: '999px',
                                    background: 'rgba(148, 163, 184, 0.14)',
                                    color: '#cbd5e1',
                                    border: '1px solid rgba(148, 163, 184, 0.3)',
                                  }}
                                >
                                  ✓ Acknowledged by {call.acknowledgedByName || 'Staff Member'}
                                </span>
                              )}
                            </div>
                            {group === 'NEEDS_ACTION' && isRecalled && call.acknowledgedByName && (
                              <div style={{ fontSize: '0.75rem', color: '#fda4af', fontWeight: 600, marginTop: '3px' }}>
                                Previously claimed by {call.acknowledgedByName}
                              </div>
                            )}
                            {call.message && (
                              <div style={{ fontSize: '0.84rem', color: '#fde68a', fontWeight: 600, marginTop: '4px' }}>
                                “{call.message}”
                              </div>
                            )}
                            <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
                              {formatBellRelativeTime(call.timestamp)} · {call.section || tables.find((t) => t.number === call.table)?.section || 'Dining Room'}
                              {call.dinerLabel ? ` · ${call.dinerLabel}` : ''}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
                          {group === 'NEEDS_ACTION' && (
                            <button
                              type="button"
                              onClick={() => void acknowledgeCall(call.id)}
                              style={{
                                background: 'var(--accent-amber)',
                                color: '#000',
                                padding: '8px 16px',
                                borderRadius: 'var(--radius-sm)',
                                fontWeight: 800,
                                fontSize: '0.82rem',
                                border: 'none',
                                cursor: 'pointer',
                              }}
                            >
                              Acknowledge
                            </button>
                          )}
                          {(group === 'MY_ACTIVE' || (group === 'OTHERS' && isManagerOrOwner)) && (
                            <>
                              <button
                                type="button"
                                onClick={() => void resolveCall(call.id)}
                                className="btn-success"
                                style={{ padding: '8px 14px', fontSize: '0.82rem' }}
                              >
                                ✓ Mark Resolved
                              </button>
                              <button
                                type="button"
                                onClick={() => void unclaimCall(call.id)}
                                style={{
                                  padding: '8px 12px',
                                  borderRadius: 'var(--radius-sm)',
                                  background: 'rgba(255, 255, 255, 0.08)',
                                  border: '1px solid rgba(255, 255, 255, 0.16)',
                                  color: '#e2e8f0',
                                  fontWeight: 700,
                                  fontSize: '0.8rem',
                                  cursor: 'pointer',
                                }}
                              >
                                Release
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  };

                  return (
                    <>
                      {/* 1. Needs Action (PENDING) */}
                      <section data-testid="bells-needs-action-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        <div style={{ fontSize: '0.78rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#fda4af' }}>
                          Needs Action ({bellGroups.needsAction.length})
                        </div>
                        {bellGroups.needsAction.length === 0 ? (
                          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', padding: '10px 14px', borderRadius: 'var(--radius-sm)', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)' }}>
                            No unclaimed requests waiting right now.
                          </div>
                        ) : (
                          bellGroups.needsAction.map((c) => renderCallCard(c, 'NEEDS_ACTION'))
                        )}
                      </section>

                      {/* 2. My Active Calls */}
                      {bellGroups.myActiveCalls.length > 0 && (
                        <section data-testid="bells-my-active-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                          <div style={{ fontSize: '0.78rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#34d399' }}>
                            My Active Calls ({bellGroups.myActiveCalls.length})
                          </div>
                          {bellGroups.myActiveCalls.map((c) => renderCallCard(c, 'MY_ACTIVE'))}
                        </section>
                      )}

                      {/* 3. Handled by Others (collapsible) */}
                      {bellGroups.handledByOthers.length > 0 && (
                        <section data-testid="bells-handled-others-section" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                          <button
                            type="button"
                            onClick={() => setShowOthersCalls((prev) => !prev)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              background: 'rgba(255, 255, 255, 0.04)',
                              border: '1px solid rgba(255, 255, 255, 0.1)',
                              borderRadius: 'var(--radius-sm)',
                              padding: '8px 12px',
                              color: '#94a3b8',
                              fontSize: '0.78rem',
                              fontWeight: 800,
                              textTransform: 'uppercase',
                              letterSpacing: '0.06em',
                              cursor: 'pointer',
                            }}
                          >
                            <span>Handled by Others ({bellGroups.handledByOthers.length})</span>
                            <span>{showOthersCalls ? '▾' : '▸'}</span>
                          </button>
                          {showOthersCalls && bellGroups.handledByOthers.map((c) => renderCallCard(c, 'OTHERS'))}
                        </section>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </div>
        )}

        {/* TAB 5: MORE / CASHIER & POS SETTLEMENT */}
        {(activeTab === 'POS' || activeTab === 'MORE' || activeView === 'CASHIER') && (
          <CashierPosView
            currentOutlet={currentOutlet}
            currentUser={currentUser}
            staffMembers={branchData.staffMembers}
            entitlements={staffEntitlements?.features ?? null}
            onSettleOrder={(order) => setCollectPaymentOrder(order)}
            onRefreshData={() => {
              void Promise.all([fetchLiveOrders(), fetchLiveFloor()]);
            }}
          />
        )}
      </main>

      {/* ========================================================
          ROLE-DIFFERENTIATED TABLET & DESKTOP NAVIGATION
          Extracted to StaffSidebar wired to useStaffStore
          ======================================================== */}
      <StaffSidebar
        currentRole={currentRole}
        currentUserId={currentUser?.id ?? null}
        entitlements={staffEntitlements?.features ?? null}
      />

      {/* ========================================================
          PIN LOCK SCREEN OVERLAY (Manual lock only; no idle timeout)
          ======================================================== */}
      {isLocked && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(9, 13, 22, 0.96)',
            backdropFilter: 'blur(20px)',
            zIndex: 100,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
          }}
        >
          <div style={{ textAlign: 'center', maxWidth: '360px', width: '100%' }}>
            <div style={{ fontSize: '48px', marginBottom: '12px' }}>{currentUser?.avatar || '🔒'}</div>
            <h2 style={{ fontSize: '1.4rem', fontWeight: 800 }}>Station Locked</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '18px' }}>
              Verify credentials to unlock {currentRole} floor station ({currentUser?.username || currentUser?.email})
            </p>

            {pinError && (
              <div style={{ color: 'var(--accent-rose)', fontSize: '0.85rem', fontWeight: 700, marginBottom: '16px' }}>
                ⚠️ {pinError}
              </div>
            )}

            <form onSubmit={handlePasswordLogin} style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: 'left', marginBottom: '20px' }}>
              {!lockMfaToken ? (
                <>
                  <div>
                    <label className="form-label" style={{ fontSize: '0.8rem' }}>Username</label>
                    <input
                      type="text"
                      required
                      placeholder={currentUser?.username || 'e.g. captain'}
                      value={staffLoginUser || currentUser?.username || currentUser?.email || ''}
                      onChange={(e) => setStaffLoginUser(e.target.value)}
                      className="form-input"
                      style={{ padding: '10px 12px' }}
                    />
                  </div>
                  <div>
                    <label className="form-label" style={{ fontSize: '0.8rem' }}>Password</label>
                    <div style={{ position: 'relative' }}>
                      <input
                        type={showStaffPass ? 'text' : 'password'}
                        required
                        minLength={4}
                        placeholder="Enter password"
                        value={staffLoginPass}
                        onChange={(e) => setStaffLoginPass(e.target.value)}
                        className="form-input"
                        style={{ padding: '10px 12px', paddingRight: '36px' }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowStaffPass(!showStaffPass)}
                        style={{
                          position: 'absolute',
                          right: '8px',
                          top: '50%',
                          transform: 'translateY(-50%)',
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          fontSize: '13px',
                        }}
                      >
                        {showStaffPass ? '🙈' : '👁️'}
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div>
                  <label className="form-label" style={{ fontSize: '0.8rem' }}>Authenticator Code</label>
                  <input
                    type="text"
                    required
                    minLength={6}
                    maxLength={32}
                    autoFocus
                    placeholder="6-digit TOTP code"
                    value={lockMfaCode}
                    onChange={(e) => setLockMfaCode(e.target.value)}
                    className="form-input"
                    style={{ padding: '10px 12px', textAlign: 'center', letterSpacing: '2px' }}
                  />
                </div>
              )}
              <button type="submit" className="btn-primary" style={{ width: '100%', padding: '12px', marginTop: '6px' }}>
                {lockMfaToken ? 'Verify MFA & Unlock' : '🔑 Verify Password & Unlock'}
              </button>
            </form>

            {isOwnerMode ? (
              <button
                type="button"
                onClick={() => {
                  setShowSwitchUserModal(true);
                  setPinError('');
                }}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#f59e0b',
                  fontSize: '0.82rem',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                }}
              >
                👑 Preview Station View (Owner Mode)
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSignOut}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#94a3b8',
                  fontSize: '0.82rem',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                }}
              >
                🚪 Sign Out to Common Login Page
              </button>
            )}
          </div>
        </div>
      )}

      {/* SWITCH USER MODAL (Owner only) */}
      {showSwitchUserModal && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '440px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
              <span style={{ fontSize: '22px' }}>👑</span>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>Switch Active Staff Profile</h3>
            </div>
            <p style={{ fontSize: '0.8rem', color: '#94a3b8', marginBottom: '16px' }}>
              As Executive Owner, you can switch into any staff station instantly without logging out.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '20px', maxHeight: '360px', overflowY: 'auto' }}>
              {staffList.filter((s) => s.outletId === selectedOutletId || s.outletId === null || !s.outletId).map((u) => {
                const uConfig = ROLE_CONFIGS[u.role] || ROLE_CONFIGS.CAPTAIN;
                return (
                  <button
                    key={u.id}
                    onClick={() => handleOwnerSwitchUser(u)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '12px 14px',
                      borderRadius: 'var(--radius-sm)',
                      background: currentUser?.id === u.id ? 'rgba(6, 182, 212, 0.15)' : 'rgba(255, 255, 255, 0.04)',
                      border: currentUser?.id === u.id ? '1.5px solid var(--accent-cyan)' : '1px solid var(--border-light)',
                      color: '#fff',
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ fontSize: '26px' }}>{u.avatar}</span>
                    <div>
                      <div style={{ fontWeight: 800 }}>{u.name}</div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--accent-cyan)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>{uConfig.stationBadge}</span>
                        <span>·</span>
                        <span>{u.role}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
            <button
              onClick={() => setShowSwitchUserModal(false)}
              className="btn-secondary"
              style={{ width: '100%' }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* TABLE DRAWER DETAILS MODAL */}
      {selectedTable && (
        <div className="modal-overlay" onClick={() => setSelectedTable(null)}>
          <div className="modal-content" style={{ maxWidth: '500px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <span
                  style={{
                    background: 'var(--accent-cyan)',
                    color: '#000',
                    fontWeight: 900,
                    fontSize: '1rem',
                    padding: '2px 8px',
                    borderRadius: '6px',
                  }}
                >
                  {selectedTable.number}
                </span>
                <span style={{ marginLeft: '10px', fontWeight: 700 }}>{selectedTable.section}</span>
              </div>
              <button
                onClick={() => setSelectedTable(null)}
                style={{ color: 'var(--text-muted)', fontSize: '18px' }}
              >
                ✕
              </button>
            </div>

            {/* Session info */}
            {(() => {
              const session = sessions.find((s) => s.tableId === selectedTable.id && s.status === 'OPEN');
              const activeOrders = orders.filter(
                (o) =>
                  o.status !== 'CANCELLED' &&
                  o.status !== 'BILLED' &&
                  (o.tableNumber === selectedTable.number ||
                    (selectedTable.id && o.tableId === selectedTable.id) ||
                    o.items?.some((it) => it.targetTableNumber === selectedTable.number)),
              );
              activeOrders.sort(
                (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
              );
              const combinedTotalPaise = activeOrders.reduce((sum, o) => sum + (o.totalPaise || 0), 0);
              const upcomingRes = reservations.find(
                (r) => r.tableNumber === selectedTable.number && (r.status === 'CONFIRMED' || !r.status),
              );

              if (session) {
                const heldOrders = activeOrders.filter((o) =>
                  o.items.some((it) => it.holdStatus === 'SERVE_LATER_HOLD'),
                );
                const hasPrompt = Boolean(
                  serveLaterPrompts.some(
                    (p) =>
                      activeOrders.some((o) => p.orderId === o.id) ||
                      p.tableNumber === selectedTable.number,
                  ),
                );
                const showServeLaterCheckIn = Boolean(heldOrders.length > 0 || hasPrompt);

                return (
                  <div>
                    {upcomingRes && (
                      <div
                        style={{
                          background: 'rgba(59, 130, 246, 0.15)',
                          border: '1px solid rgba(59, 130, 246, 0.4)',
                          borderRadius: '8px',
                          padding: '8px 12px',
                          marginBottom: '12px',
                          fontSize: '0.8rem',
                          color: '#93c5fd',
                          fontWeight: 700,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                        }}
                      >
                        <span>📅</span>
                        <span>
                          Upcoming Reservation: {new Date(upcomingRes.reservedFor).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {upcomingRes.guestCount} Pax {upcomingRes.customerName ? `(${upcomingRes.customerName})` : ''}
                        </span>
                      </div>
                    )}

                    <div style={{ background: 'rgba(255,255,255,0.03)', padding: '12px', borderRadius: '8px', marginBottom: '14px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>Connected Devices:</span>
                        <strong style={{ color: '#38bdf8' }}>
                          📱 {selectedTable.activeDeviceCount ?? selectedTable.activeParticipants?.length ?? 0}{' '}
                          {(selectedTable.activeDeviceCount ?? 0) === 1 ? 'device' : 'devices'}
                          {selectedTable.tableSharingMode === 'SHARED_COMMUNAL' ? ' · Communal' : ''}
                        </strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>Guests:</span>
                        <strong>{session.guestCount} Pax</strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>Session Opened:</span>
                        <span>{session.openedAt}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>Table Code:</span>
                        <strong style={{ fontFamily: 'monospace', color: 'var(--accent-cyan)' }}>{session.tableCode}</strong>
                      </div>
                    </div>

                    {selectedTable.activeParticipants && selectedTable.activeParticipants.length > 0 && (
                      <div
                        style={{
                          background: 'rgba(14, 165, 233, 0.07)',
                          border: '1px solid rgba(56, 189, 248, 0.25)',
                          borderRadius: '8px',
                          padding: '10px 12px',
                          marginBottom: '14px',
                        }}
                      >
                        <div style={{ fontSize: '0.78rem', fontWeight: 800, color: '#38bdf8', marginBottom: '8px' }}>
                          📱 Active Mobiles / Guests ({selectedTable.activeParticipants.length})
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          {selectedTable.activeParticipants.map((p) => (
                            <div
                              key={p.id}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '8px',
                                background: 'rgba(15, 23, 42, 0.65)',
                                padding: '6px 10px',
                                borderRadius: '6px',
                                fontSize: '0.78rem',
                              }}
                            >
                              <div>
                                <div style={{ fontWeight: 800, color: '#f8fafc' }}>
                                  👤 {p.displayLabel}
                                </div>
                                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                  {p.orderCount} order(s)
                                  {p.unpaidTotalPaise > 0
                                    ? ` · ${formatPaise(p.unpaidTotalPaise)} unpaid`
                                    : ' · Settled / Browsing'}
                                </div>
                              </div>
                              {['OWNER', 'MANAGER', 'CAPTAIN', 'WAITER'].includes(currentRole) && (
                                <button
                                  type="button"
                                  disabled={cleaningTableLoading}
                                  onClick={() => {
                                    if (p.unpaidTotalPaise > 0 && ['OWNER', 'MANAGER'].includes(currentRole)) {
                                      void handleClearParticipant(selectedTable, p.id, p.displayLabel, true);
                                    } else {
                                      void handleClearParticipant(selectedTable, p.id, p.displayLabel, false);
                                    }
                                  }}
                                  style={{
                                    padding: '4px 9px',
                                    borderRadius: '6px',
                                    border: '1px solid rgba(248, 113, 113, 0.45)',
                                    background: 'rgba(239, 68, 68, 0.16)',
                                    color: '#fca5a5',
                                    fontSize: '0.72rem',
                                    fontWeight: 800,
                                    cursor: 'pointer',
                                  }}
                                >
                                  Clear Guest
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Serve-Later Check-In Banner in Table Detail Drawer */}
                    {showServeLaterCheckIn && heldOrders.length > 0 && (
                      <div
                        style={{
                          background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.22), rgba(126, 34, 206, 0.32))',
                          border: '1.5px solid #c084fc',
                          borderRadius: '8px',
                          padding: '10px 12px',
                          marginBottom: '14px',
                          boxShadow: '0 0 12px rgba(192, 132, 252, 0.3)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '8px',
                        }}
                      >
                        <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#f3e8ff', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span>🍨</span> Serve-Later Check-In Ready!
                        </div>
                        <div style={{ fontSize: '0.75rem', color: '#e9d5ff' }}>
                          Desserts &amp; beverages are on hold. Check with diner and fire when ready.
                        </div>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                          {heldOrders.map((hOrd) => (
                            <button
                              key={hOrd.id}
                              type="button"
                              disabled={releasingHeldOrderId === hOrd.id}
                              onClick={() => void handleStaffFireHeldItems(hOrd.id)}
                              style={{
                                flex: 1,
                                minWidth: '140px',
                                padding: '7px 10px',
                                borderRadius: '6px',
                                background: 'linear-gradient(135deg, #a855f7, #7c3aed)',
                                color: '#fff',
                                fontSize: '0.78rem',
                                fontWeight: 800,
                                border: 'none',
                                cursor: 'pointer',
                              }}
                            >
                              🔥 Fire Held Items ({hOrd.displayId})
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {(() => {
                      const shouldGroupByGuest =
                        selectedTable.tableSharingMode === 'SHARED_COMMUNAL' ||
                        (selectedTable.activeParticipants?.length ?? 0) > 1 ||
                        new Set(activeOrders.map((o) => o.dinerId || o.dinerLabel || 'shared')).size > 1;
                      const orderedList = shouldGroupByGuest
                        ? [...activeOrders].sort((a, b) =>
                            (a.dinerLabel || a.dinerId || 'Guest').localeCompare(
                              b.dinerLabel || b.dinerId || 'Guest',
                            ),
                          )
                        : activeOrders;

                      return orderedList.map((activeOrder, ordIdx) => {
                        const prevKey =
                          ordIdx > 0
                            ? orderedList[ordIdx - 1]!.dinerLabel ||
                              orderedList[ordIdx - 1]!.dinerId ||
                              'Guest'
                            : null;
                        const currKey =
                          activeOrder.dinerLabel || activeOrder.dinerId || 'Guest';
                        const showGuestHeader = shouldGroupByGuest && currKey !== prevKey;

                        return (
                          <React.Fragment key={activeOrder.id}>
                            {showGuestHeader && (
                              <div
                                style={{
                                  fontSize: '0.76rem',
                                  fontWeight: 800,
                                  color: '#38bdf8',
                                  margin: '10px 0 6px',
                                  paddingBottom: '4px',
                                  borderBottom: '1px solid rgba(56, 189, 248, 0.25)',
                                }}
                              >
                                📱 {currKey}
                              </div>
                            )}
                      <div key={activeOrder.id} style={{ marginBottom: '18px', background: 'rgba(255,255,255,0.02)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <h4 style={{ fontSize: '0.9rem', fontWeight: 800, margin: 0 }}>
                              Order #{ordIdx + 1}: {activeOrder.displayId}
                            </h4>
                            {activeOrder.dinerLabel && (
                              <span
                                style={{
                                  background: 'rgba(56, 189, 248, 0.15)',
                                  border: '1px solid rgba(56, 189, 248, 0.35)',
                                  color: '#38bdf8',
                                  padding: '1px 6px',
                                  borderRadius: '4px',
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                }}
                              >
                                👤 {activeOrder.dinerLabel}
                              </span>
                            )}
                          </div>
                          <span style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>🕒 {activeOrder.createdAt}</span>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.85rem' }}>
                          {activeOrder.items.map((i) => {
                            const isReady = i.status === 'READY';
                            const isServed = i.status === 'SERVED';
                            const isHeld = i.holdStatus === 'SERVE_LATER_HOLD' || i.holdStatus === 'SCHEDULED_WAIT';
                            const isCooking = !isHeld && i.status === 'PREPARING';
                            const isQueued = !isHeld && !isReady && !isServed && !isCooking;

                            return (
                              <div key={i.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', padding: '6px 0', borderBottom: '1px dashed rgba(255,255,255,0.06)' }}>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                    <span style={{ fontWeight: 700 }}>
                                      {i.quantity}× {i.name.replace(/\s*\(Half\)$/i, '').trim()}
                                    </span>
                                    <span
                                      style={{
                                        fontSize: '0.65rem',
                                        padding: '1px 5px',
                                        borderRadius: '4px',
                                        background:
                                          i.portion === 'HALF' || /\(Half\)/i.test(i.name)
                                            ? 'rgba(59, 130, 246, 0.18)'
                                            : 'rgba(148, 163, 184, 0.14)',
                                        color:
                                          i.portion === 'HALF' || /\(Half\)/i.test(i.name)
                                            ? '#93c5fd'
                                            : '#cbd5e1',
                                        fontWeight: 800,
                                      }}
                                    >
                                      {i.portion === 'HALF' || /\(Half\)/i.test(i.name) ? 'HALF' : 'FULL'}
                                    </span>
                                    {i.isComboItem && (
                                      <span
                                        style={{
                                          fontSize: '0.66rem',
                                          padding: '1px 5px',
                                          borderRadius: '4px',
                                          background: 'rgba(249, 115, 22, 0.18)',
                                          color: '#fb923c',
                                          border: '1px solid rgba(249, 115, 22, 0.35)',
                                          fontWeight: 800,
                                        }}
                                      >
                                        🔥 {i.comboName || 'Combo'}
                                      </span>
                                    )}
                                    {i.targetTableNumber && i.targetTableNumber !== activeOrder.tableNumber && (
                                      <span
                                        style={{
                                          fontSize: '0.66rem',
                                          padding: '1px 5px',
                                          borderRadius: '4px',
                                          background: 'rgba(245, 158, 11, 0.2)',
                                          color: '#fbbf24',
                                          fontWeight: 800,
                                        }}
                                      >
                                        → Table {i.targetTableNumber}
                                      </span>
                                    )}
                                    {i.dinerLabel && (
                                      <span style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(56, 189, 248, 0.12)', color: '#38bdf8', fontWeight: 700 }}>
                                        👤 {i.dinerLabel}
                                      </span>
                                    )}
                                    {isReady && <span style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(16, 185, 129, 0.2)', color: '#10b981', fontWeight: 800 }}>🍽️ ON PASS</span>}
                                    {isServed && <span style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255, 255, 255, 0.08)', color: 'var(--text-muted)' }}>✓ SERVED</span>}
                                    {isCooking && <span style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(245, 158, 11, 0.2)', color: '#fbbf24' }}>🔥 COOKING</span>}
                                    {isHeld && <span style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(168, 85, 247, 0.2)', color: '#c084fc', fontWeight: 800 }}>⏳ ON HOLD</span>}
                                    {isQueued && <span style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: 'rgba(255, 255, 255, 0.08)', color: '#94a3b8', fontWeight: 700 }}>📋 QUEUED (Waiting for Chef)</span>}
                                  </div>
                                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                                    🕒 {i.createdAt || activeOrder.createdAt}
                                  </div>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                                  <span>{formatPaise(i.pricePaise * i.quantity)}</span>
                                  {isHeld && (
                                    <button
                                      type="button"
                                      disabled={releasingHeldOrderId === activeOrder.id}
                                      onClick={() => void handleStaffFireHeldItems(activeOrder.id, i.id)}
                                      style={{
                                        padding: '4px 8px',
                                        borderRadius: '4px',
                                        background: 'linear-gradient(135deg, #a855f7, #7c3aed)',
                                        color: '#fff',
                                        fontSize: '0.72rem',
                                        fontWeight: 800,
                                        border: 'none',
                                        cursor: 'pointer',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      🔥 Fire Dish
                                    </button>
                                  )}
                                  {isReady && (
                                    <button
                                      type="button"
                                      onClick={() => void transitionItem(activeOrder.id, i.id, 'SERVED')}
                                      className="btn-success"
                                      style={{ padding: '4px 8px', fontSize: '0.72rem', fontWeight: 800, whiteSpace: 'nowrap' }}
                                    >
                                      🏃 Served ✓
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                          <div style={{ borderTop: '1px solid var(--border-light)', paddingTop: '6px', display: 'flex', justifyContent: 'space-between', fontWeight: 800 }}>
                            <span>Order Total:</span>
                            <span style={{ color: 'var(--accent-amber)' }}>{formatPaise(activeOrder.totalPaise)}</span>
                          </div>
                        </div>
                      </div>
                          </React.Fragment>
                        );
                      });
                    })()}

                    {activeOrders.length > 1 && (
                      <div style={{ background: 'rgba(6, 182, 212, 0.1)', border: '1px solid rgba(6, 182, 212, 0.3)', borderRadius: '8px', padding: '10px 12px', marginBottom: '14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 900 }}>
                        <span style={{ color: '#fff' }}>Combined Table Total ({activeOrders.length} Orders):</span>
                        <span style={{ color: 'var(--accent-cyan)', fontSize: '1.05rem' }}>{formatPaise(combinedTotalPaise)}</span>
                      </div>
                    )}

                    {activeOrders.some((ord) => ord.status === 'READY' || ord.items.some((it) => it.status === 'READY')) && (
                      <button
                        onClick={async () => {
                          for (const ord of activeOrders) {
                            const readyItems = ord.items.filter((it) => it.status === 'READY');
                            for (const it of readyItems) {
                              void transitionItem(ord.id, it.id, 'SERVED');
                            }
                            if (ord.status === 'READY') {
                              void transitionOrder(ord.id, 'SERVED');
                            }
                          }
                        }}
                        style={{
                          width: '100%',
                          marginBottom: '10px',
                          padding: '11px 14px',
                          background: 'linear-gradient(135deg, #10b981, #059669)',
                          color: '#fff',
                          fontWeight: 800,
                          fontSize: '0.88rem',
                          borderRadius: 'var(--radius-sm)',
                          border: 'none',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '8px',
                          boxShadow: '0 4px 12px rgba(16, 185, 129, 0.25)',
                        }}
                      >
                        🏃 Mark Ready Dishes Delivered to Table {selectedTable.number}
                      </button>
                    )}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {!selectedTable.mergedIntoTableId && selectedTable.floorState !== 'DIRTY' && ['OWNER', 'MANAGER', 'CAPTAIN', 'WAITER'].includes(currentRole) && (
                        <button
                          type="button"
                          onClick={() => void handleUpdateTableFloorState(selectedTable, 'DIRTY')}
                          style={{
                            width: '100%',
                            padding: '9px 14px',
                            borderRadius: 'var(--radius-sm)',
                            background: 'rgba(244, 63, 94, 0.16)',
                            color: '#fda4af',
                            fontWeight: 700,
                            fontSize: '0.82rem',
                            border: '1px solid rgba(244, 63, 94, 0.45)',
                            cursor: 'pointer',
                          }}
                        >
                          🧹 Mark Table {selectedTable.number} Needs Cleaning (Dirty)
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={cleaningTableLoading}
                        onClick={() => void handleMarkTableCleaned(selectedTable)}
                        style={{
                          width: '100%',
                          padding: '11px 14px',
                          borderRadius: 'var(--radius-sm)',
                          background: 'linear-gradient(135deg, #06b6d4, #0284c7)',
                          color: '#fff',
                          fontWeight: 800,
                          fontSize: '0.86rem',
                          border: 'none',
                          cursor: cleaningTableLoading ? 'not-allowed' : 'pointer',
                          opacity: cleaningTableLoading ? 0.65 : 1,
                        }}
                      >
                        {cleaningTableLoading
                          ? 'Updating Table...'
                          : `✨ Mark Table ${selectedTable.number} Cleaned & Available`}
                      </button>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        {activeOrders.length > 0 && (
                          <button
                            onClick={() => {
                              setCollectPaymentOrder(activeOrders[0] ?? null);
                              setSelectedTable(null);
                            }}
                            className="btn-primary"
                            style={{ flex: 1 }}
                          >
                            💳 Collect Payment / Settle
                          </button>
                        )}
                        <button
                          onClick={() => setSelectedTable(null)}
                          className="btn-secondary"
                        >
                          Close
                        </button>
                      </div>
                    </div>
                  </div>
                );
              }

              return (
                <div style={{ textAlign: 'center', padding: '20px 0' }}>
                  {upcomingRes && (
                    <div
                      style={{
                        background: 'rgba(59, 130, 246, 0.15)',
                        border: '1px solid rgba(59, 130, 246, 0.4)',
                        borderRadius: '8px',
                        padding: '8px 12px',
                        marginBottom: '16px',
                        fontSize: '0.82rem',
                        color: '#93c5fd',
                        fontWeight: 700,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '6px',
                      }}
                    >
                      <span>📅</span>
                      <span>
                        Upcoming Reservation: {new Date(upcomingRes.reservedFor).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {upcomingRes.guestCount} Pax {upcomingRes.customerName ? `(${upcomingRes.customerName})` : ''}
                      </span>
                    </div>
                  )}
                  <p style={{ color: 'var(--text-secondary)', marginBottom: '16px' }}>
                    Table {selectedTable.number} is currently vacant and ready for seating.
                  </p>
                  <button
                    type="button"
                    disabled={cleaningTableLoading}
                    onClick={() => void handleMarkTableCleaned(selectedTable)}
                    style={{
                      width: '100%',
                      marginBottom: '10px',
                      padding: '10px 14px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'rgba(6, 182, 212, 0.16)',
                      border: '1px solid rgba(6, 182, 212, 0.4)',
                      color: '#67e8f9',
                      fontWeight: 700,
                      fontSize: '0.82rem',
                      cursor: 'pointer',
                    }}
                  >
                    {cleaningTableLoading ? 'Cleaning...' : `🧹 Confirm Table ${selectedTable.number} Cleaned & Ready`}
                  </button>
                  <button
                    onClick={() => {
                      // Seat new guests
                      setSessions((prev) => [
                        ...prev,
                        {
                          id: 's-new-' + Date.now(),
                          tableId: selectedTable.id,
                          tableNumber: selectedTable.number,
                          status: 'OPEN',
                          guestCount: 2,
                          openedAt: 'Just now',
                          closedAt: null,
                          tableCode: String(Math.floor(1000 + Math.random() * 9000)),
                        },
                      ]);
                      setSelectedTable(null);
                    }}
                    className="btn-primary"
                  >
                    Seat Walk-in Guests (Open Session)
                  </button>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* COLLECT PAYMENT / DIRECT UPI QR MODAL */}
      {collectPaymentOrder && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '440px', textAlign: 'center' }}>
            <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>Settle Table {collectPaymentOrder.tableNumber}</h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '16px' }}>
              Order {collectPaymentOrder.displayId} · Total: {formatPaise(collectPaymentOrder.totalPaise)}
            </p>

            {/* Payment method selector */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '6px', marginBottom: '18px' }}>
              {(['DIRECT_UPI', 'UPI', 'CASH', 'CARD'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setPaymentMethod(m)}
                  style={{
                    padding: '8px 4px',
                    borderRadius: '6px',
                    fontSize: '0.74rem',
                    fontWeight: 700,
                    background: paymentMethod === m ? 'var(--accent-cyan)' : 'rgba(255, 255, 255, 0.05)',
                    color: paymentMethod === m ? '#000' : 'var(--text-secondary)',
                    border: '1px solid var(--border-light)',
                  }}
                >
                  {m === 'DIRECT_UPI' ? 'Direct UPI' : m}
                </button>
              ))}
            </div>

            {paymentMethod === 'DIRECT_UPI' && (
              <div style={{ background: '#fff', padding: '16px', borderRadius: '12px', display: 'inline-block', marginBottom: '14px' }}>
                {/* SVG mock QR for UPI */}
                <div style={{ width: '160px', height: '160px', background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: '10px' }}>
                  [ UPI QR CODE: ₹{collectPaymentOrder.totalPaise / 100} ]
                </div>
                <div style={{ color: '#000', fontWeight: 800, fontSize: '0.85rem', marginTop: '6px' }}>
                  Scan with any UPI App
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
              <button
                onClick={() => {
                  // Mark order billed and remove from active
                  setOrders((prev) => prev.filter((o) => o.id !== collectPaymentOrder.id));
                  setCollectPaymentOrder(null);
                }}
                className="btn-success"
                style={{ flex: 1 }}
              >
                ✓ Confirm Settle & Print GST Bill
              </button>
              <button
                onClick={() => setCollectPaymentOrder(null)}
                className="btn-secondary"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {unpaidCleanAlert && (
        <div className="modal-overlay" onClick={() => setUnpaidCleanAlert(null)}>
          <div className="modal-content" style={{ maxWidth: '480px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 900, color: '#fbbf24' }}>
                ⚠️ Unpaid Pay-at-End Balance ({unpaidCleanAlert.table.number})
              </h3>
              <button
                type="button"
                onClick={() => setUnpaidCleanAlert(null)}
                style={{ color: 'var(--text-muted)', fontSize: '18px', background: 'none', border: 'none', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            <div
              style={{
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.4)',
                borderRadius: '10px',
                padding: '12px 14px',
                marginBottom: '14px',
              }}
            >
              <div style={{ fontSize: '0.84rem', color: '#fde68a', fontWeight: 700, marginBottom: '6px' }}>
                {unpaidCleanAlert.message}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.92rem' }}>
                <span style={{ color: '#cbd5e1' }}>
                  Open Unpaid Orders ({unpaidCleanAlert.unpaidOrderCount}):
                </span>
                <strong style={{ color: '#fbbf24', fontSize: '1.15rem' }}>
                  {formatPaise(unpaidCleanAlert.unpaidTotalPaise)}
                </strong>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-primary"
                style={{ flex: 1 }}
                onClick={() => {
                  const targetTable = unpaidCleanAlert.table;
                  const unpaidOrder = orders.find(
                    (o) =>
                      o.status !== 'CANCELLED' &&
                      o.status !== 'BILLED' &&
                      o.paymentStatus === 'POSTPAID_OPEN' &&
                      (o.tableId === targetTable.id || o.tableNumber === targetTable.number),
                  );
                  setUnpaidCleanAlert(null);
                  setSelectedTable(null);
                  if (ROLE_CONFIGS[currentRole]?.allowedTabs.includes('POS')) {
                    setActiveTab('POS');
                    setActiveView('CASHIER');
                  } else if (unpaidOrder) {
                    setCollectPaymentOrder(unpaidOrder);
                  } else {
                    showStaffToast(`Ask Cashier/Manager to settle Table ${targetTable.number} in Cashier POS.`);
                  }
                }}
              >
                💳 Open in Cashier POS
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setUnpaidCleanAlert(null)}
              >
                Close
              </button>
            </div>

            {['OWNER', 'MANAGER'].includes(currentRole) ? (
              <div
                style={{
                  borderTop: '1px solid rgba(255, 255, 255, 0.1)',
                  paddingTop: '14px',
                }}
              >
                <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#fda4af', marginBottom: '8px' }}>
                  Manager / Owner Override: Force Write-Off &amp; Clean
                </div>
                <input
                  type="text"
                  maxLength={300}
                  value={writeOffReasonInput}
                  onChange={(e) => {
                    setWriteOffReasonInput(e.target.value);
                    if (writeOffError) setWriteOffError(null);
                  }}
                  placeholder="Mandatory write-off reason (min 5 chars)..."
                  className="form-input"
                  style={{ width: '100%', marginBottom: '8px' }}
                />
                {writeOffError && (
                  <div style={{ fontSize: '0.76rem', color: '#f87171', fontWeight: 700, marginBottom: '8px' }}>
                    ⚠️ {writeOffError}
                  </div>
                )}
                <button
                  type="button"
                  disabled={cleaningTableLoading || writeOffReasonInput.trim().length < 5}
                  onClick={async () => {
                    const reason = writeOffReasonInput.trim();
                    if (reason.length < 5) {
                      setWriteOffError('Write-off reason must be at least 5 characters.');
                      return;
                    }
                    await executeCleanTableRequest(unpaidCleanAlert.table, {
                      forceWriteOff: true,
                      writeOffReason: reason,
                    });
                  }}
                  style={{
                    width: '100%',
                    padding: '10px 14px',
                    borderRadius: 'var(--radius-sm)',
                    border: '1px solid rgba(244, 63, 94, 0.55)',
                    background:
                      writeOffReasonInput.trim().length >= 5 && !cleaningTableLoading
                        ? 'rgba(244, 63, 94, 0.25)'
                        : 'rgba(255, 255, 255, 0.06)',
                    color:
                      writeOffReasonInput.trim().length >= 5 && !cleaningTableLoading
                        ? '#fecdd3'
                        : '#64748b',
                    fontWeight: 800,
                    fontSize: '0.84rem',
                    cursor:
                      writeOffReasonInput.trim().length >= 5 && !cleaningTableLoading
                        ? 'pointer'
                        : 'not-allowed',
                  }}
                >
                  {cleaningTableLoading ? 'Writing off & cleaning...' : '⚠️ Force Write-Off & Clean'}
                </button>
              </div>
            ) : (
              <div
                style={{
                  borderTop: '1px solid rgba(255, 255, 255, 0.1)',
                  paddingTop: '10px',
                  fontSize: '0.78rem',
                  color: 'var(--text-muted)',
                }}
              >
                🔒 Manager or Owner role required to write off unpaid balances.
              </div>
            )}
          </div>
        </div>
      )}

      {staffToast && (
        <div
          style={{
            position: 'fixed',
            bottom: '84px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: '#0f172a',
            border: '1px solid rgba(6, 182, 212, 0.5)',
            color: '#f8fafc',
            padding: '10px 18px',
            borderRadius: '999px',
            fontWeight: 700,
            fontSize: '0.85rem',
            zIndex: 9999,
            boxShadow: '0 10px 30px rgba(0,0,0,0.6)',
          }}
        >
          {staffToast}
        </div>
      )}

      <ThermalPrintModal
        isOpen={kotPrintOpen}
        isLoading={kotPrintLoading}
        error={kotPrintError}
        job={kotPrintJob}
        onClose={() => setKotPrintOpen(false)}
        onToast={showStaffToast}
        onQueueForBridge={handleQueueKotForBridge}
        onSwitchPaperWidth={
          kotPrintTarget
            ? (paperWidth) =>
                handlePrintKot(
                  kotPrintTarget.orderId,
                  kotPrintTarget.itemId,
                  kotPrintTarget.stationId,
                  paperWidth,
                )
            : undefined
        }
      />
    </div>
  );
}
