'use client';

import React, { useState, useMemo, useEffect, useCallback } from 'react';
import QRCode from 'qrcode';
import {
  FeatureKey,
  BillSplitStrategy,
  PaymentTenderMethod,
  PrinterPaperWidth,
  GstRegime,
  GstMode,
} from '@dineflow/contracts';
import { useStaffStore } from '../../../store/useStaffStore';
import { consoleAuthFetch } from '../../../app/lib/auth-client';
import {
  formatPaise,
  type Outlet,
  type Order,
  type StaffMember,
} from '../../../app/lib/restaurant-db';
import { playPaymentConfirmedChime } from '../kds/kds-audio';
import { ShiftCloseoutPanel } from './ShiftCloseoutPanel';
import { ThermalPrintModal } from './ThermalPrintModal';
import type { PrintJobUi } from './print-utils';
import {
  calculateTotalBilledPaise,
  calculateMethodTotalPaise,
  calculateOutletGstSummary,
  calculateCashChangePaise,
  computeEqualSplitAmountsPaise,
  parseRupeesToPaise,
  computeMultiTenderRemainingPaise,
  createSettledPaymentRecord,
  groupCommunalParticipantBills,
} from './pos-utils';

type PosSubTab = 'ACTIVE_BILLS' | 'PAYMENTS' | 'STAFF' | 'SETTINGS';
type SplitTabMode = 'NONE' | 'EQUAL' | 'BY_ITEMS' | 'CUSTOM_AMOUNT' | 'MERGE';

interface ServerBillItem {
  id: string;
  orderId: string;
  menuItemId: string;
  nameSnapshot: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
  status: string;
  gstRateBps: number;
}

interface ServerBillOrder {
  id: string;
  displayId: string;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  subtotalPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  taxPaise: number;
  gstMode: string;
  gstRegime: string;
  discountPaise: number;
  tipPaise: number;
  totalPaise: number;
  items: ServerBillItem[];
}

interface ServerBillSplit {
  id: string;
  splitIndex: number;
  label: string | null;
  strategy: string;
  itemIds: string[];
  amountPaise: number;
  status: string;
  paidAt: string | null;
}

interface ServerTenderRow {
  id: string;
  orderId: string | null;
  billSplitId: string | null;
  method: string;
  amountPaise: number;
  referenceCode: string | null;
  createdAt: string;
}

interface ServerMergeCandidate {
  sessionId: string;
  tableId: string;
  tableNumber: string;
  tableLabel: string | null;
  remainingBalancePaise: number;
}

interface ServerParticipantBill {
  participantId: string | null;
  dinerKey: string;
  dinerLabel: string;
  guestNumber: number;
  status: string;
  orderIds: string[];
  orders: ServerBillOrder[];
  subtotalPaise: number;
  discountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  taxPaise: number;
  totalPaise: number;
  paidPaise: number;
  remainingBalancePaise: number;
}

interface SessionBillResponse {
  session: {
    id: string;
    tableId: string;
    tableNumber: string;
    tableLabel: string | null;
    floorState: string;
    outletId: string;
    outletName: string;
    billingMode: string;
    tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
    status: string;
    openedAt: string;
  };
  tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
  outletTaxConfig: {
    gstRegime: string;
    gstMode: string;
    defaultGstRateBps: number;
    gstin: string | null;
    fssaiNumber: string | null;
    upiVpa: string | null;
    upiMerchantName: string | null;
  };
  orders: ServerBillOrder[];
  participantBills?: ServerParticipantBill[];
  totals: {
    subtotalPaise: number;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    taxPaise: number;
    discountPaise: number;
    tipPaise: number;
    totalPaise: number;
    paidPaise: number;
    remainingBalancePaise: number;
  };
  splits: ServerBillSplit[];
  tenders: ServerTenderRow[];
  mergeCandidateSessions: ServerMergeCandidate[];
}

interface DraftTenderRow {
  key: string;
  method: PaymentTenderMethod;
  amountRupees: string;
  referenceCode: string;
}

export interface CashierPosViewProps {
  currentOutlet?: Outlet;
  currentUser?: StaffMember | null;
  staffMembers?: StaffMember[];
  entitlements?: Partial<Record<FeatureKey, boolean>> | null;
  onSettleOrder?: (order: Order) => void;
  onRefreshData?: () => void;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function CashierPosView({
  currentOutlet,
  currentUser,
  staffMembers,
  entitlements,
  onRefreshData,
}: CashierPosViewProps) {
  const [activeSubTab, setActiveSubTab] = useState<PosSubTab>('ACTIVE_BILLS');

  const orders = useStaffStore((s) => s.orders);
  const sessions = useStaffStore((s) => s.sessions);
  const payments = useStaffStore((s) => s.payments);
  const recordPayment = useStaffStore((s) => s.recordPayment);
  const showStaffToast = useStaffStore((s) => s.showStaffToast);

  // Active POS settlement modal state
  const [modalAnchorOrder, setModalAnchorOrder] = useState<Order | null>(null);
  const [billData, setBillData] = useState<SessionBillResponse | null>(null);
  const [billLoading, setBillLoading] = useState(false);
  const [billError, setBillError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Split & Merge tools
  const [splitTab, setSplitTab] = useState<SplitTabMode>('NONE');
  const [equalPartsCount, setEqualPartsCount] = useState<number>(2);
  const [customSplitRupees, setCustomSplitRupees] = useState<string[]>(['', '']);
  const [itemSplitGroupsCount, setItemSplitGroupsCount] = useState<number>(2);
  const [itemAssignments, setItemAssignments] = useState<Record<string, number>>({});
  const [selectedMergeSessionIds, setSelectedMergeSessionIds] = useState<string[]>([]);

  // Multi-tender settlement target (splitId, communal participant, or whole remaining session/order)
  const [selectedSplitId, setSelectedSplitId] = useState<string | null>(null);
  const [selectedParticipantKey, setSelectedParticipantKey] = useState<string | null>(null);
  const [selectedParticipantId, setSelectedParticipantId] = useState<string | null>(null);
  const [tenderRows, setTenderRows] = useState<DraftTenderRow[]>([]);
  const [cashTenderedInput, setCashTenderedInput] = useState<string>('');

  // Exact-amount UPI QR state
  const [upiQrDataUrl, setUpiQrDataUrl] = useState<string>('');
  const [upiQrInfo, setUpiQrInfo] = useState<{
    upiUri: string;
    vpa: string;
    merchantName: string;
    amountPaise: number;
  } | null>(null);
  const [upiQrError, setUpiQrError] = useState<string>('');

  // Thermal Print Bridge modal state (Phase 6)
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printLoading, setPrintLoading] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const [activePrintJob, setActivePrintJob] = useState<PrintJobUi | null>(null);
  const [printTargetContext, setPrintTargetContext] = useState<{
    sessionId?: string | null;
    orderId?: string | null;
  } | null>(null);

  const canThermalPrint =
    entitlements === null ||
    entitlements === undefined ||
    entitlements[FeatureKey.THERMAL_PRINT_BRIDGE] !== false;

  const canSplitMerge =
    entitlements === null ||
    entitlements === undefined ||
    entitlements[FeatureKey.SPLIT_MERGE_BILLING] !== false;

  const activeOrders = useMemo(
    () =>
      (orders || []).filter(
        (o) =>
          o.status !== 'BILLED' &&
          o.status !== 'CANCELLED' &&
          o.paymentStatus !== 'PAID' &&
          o.paymentMethod !== 'DIRECT_UPI_STAFF',
      ),
    [orders],
  );

  const outletGstConfig = useMemo(
    () => ({
      gstRegime: currentOutlet?.gstRegime || GstRegime.REGULAR,
      gstMode: currentOutlet?.gstMode || GstMode.EXCLUSIVE,
      defaultGstRateBps: currentOutlet?.defaultGstRateBps ?? 500,
    }),
    [currentOutlet?.gstRegime, currentOutlet?.gstMode, currentOutlet?.defaultGstRateBps],
  );

  const totalBilledSales = calculateTotalBilledPaise(payments);
  const directUpiTotal = calculateMethodTotalPaise(payments, ['UPI', 'DIRECT_UPI_STAFF']);
  const cashDrawerTotal = calculateMethodTotalPaise(payments, 'CASH');

  const resolveOrderSessionId = useCallback(
    (order: Order): string | null => {
      if (order.sessionId && UUID_REGEX.test(order.sessionId)) return order.sessionId;
      const openSess = (sessions || []).find(
        (s) => s.tableId === order.tableId && s.status === 'OPEN' && UUID_REGEX.test(s.id),
      );
      return openSess ? openSess.id : null;
    },
    [sessions],
  );

  const targetPayablePaise = useMemo(() => {
    if (billData) {
      if (selectedSplitId) {
        const sp = billData.splits.find((s) => s.id === selectedSplitId && s.status === 'OPEN');
        if (sp) return sp.amountPaise;
      }
      if (selectedParticipantKey && billData.participantBills) {
        const pb = billData.participantBills.find(
          (p) => p.dinerKey === selectedParticipantKey && p.remainingBalancePaise > 0,
        );
        if (pb) return pb.remainingBalancePaise;
      }
      return billData.totals.remainingBalancePaise;
    }
    return modalAnchorOrder?.totalPaise ?? 0;
  }, [billData, selectedSplitId, selectedParticipantKey, modalAnchorOrder]);

  const initializeTendersForAmount = useCallback((amountPaise: number) => {
    const safeRupees = (Math.max(0, amountPaise) / 100).toFixed(2);
    setTenderRows([
      {
        key: `t-${Date.now()}-1`,
        method: PaymentTenderMethod.CASH,
        amountRupees: safeRupees,
        referenceCode: '',
      },
    ]);
    setCashTenderedInput(safeRupees);
    setUpiQrDataUrl('');
    setUpiQrInfo(null);
    setUpiQrError('');
  }, []);

  const fetchSessionBill = useCallback(
    async (
      sessionId: string,
      preferredSplitId: string | null = null,
      anchorOrderId?: string | null,
    ) => {
      setBillLoading(true);
      setBillError('');
      try {
        const res = await consoleAuthFetch(
          `/api/v1/console/payments/sessions/${encodeURIComponent(sessionId)}/bill`,
        );
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          setBillError(err?.detail || err?.message || 'Unable to load consolidated bill.');
          setBillLoading(false);
          return null;
        }
        const data = (await res.json()) as SessionBillResponse;
        setBillData(data);

        const sharingMode =
          data.tableSharingMode ?? data.session.tableSharingMode ?? 'PRIVATE_PARTY';
        const openParticipants = (data.participantBills ?? []).filter(
          (pb) => pb.remainingBalancePaise > 0,
        );
        if (sharingMode === 'SHARED_COMMUNAL' && openParticipants.length > 0) {
          const matchedParticipant =
            (anchorOrderId
              ? openParticipants.find((pb) => pb.orderIds.includes(anchorOrderId))
              : undefined) ?? openParticipants[0]!;
          setSelectedSplitId(null);
          setSelectedParticipantKey(matchedParticipant.dinerKey);
          setSelectedParticipantId(matchedParticipant.participantId ?? null);
          initializeTendersForAmount(matchedParticipant.remainingBalancePaise);
        } else {
          setSelectedParticipantKey(null);
          setSelectedParticipantId(null);
          const openSplits = data.splits.filter((s) => s.status === 'OPEN');
          const nextSplit =
            (preferredSplitId && openSplits.find((s) => s.id === preferredSplitId)) ||
            openSplits[0] ||
            null;
          setSelectedSplitId(nextSplit ? nextSplit.id : null);
          initializeTendersForAmount(
            nextSplit ? nextSplit.amountPaise : data.totals.remainingBalancePaise,
          );
        }

        // Initialize item assignments to Guest 1 for BY_ITEMS tool
        const allUnpaidItems = data.orders
          .filter((o) => o.paymentStatus === 'POSTPAID_OPEN' || o.paymentStatus === 'AWAITING_PAYMENT')
          .flatMap((o) => o.items);
        setItemAssignments((prev) => {
          const next: Record<string, number> = {};
          allUnpaidItems.forEach((it, idx) => {
            next[it.id] = prev[it.id] ?? (idx % 2);
          });
          return next;
        });
        return data;
      } catch {
        setBillError('Network error while loading consolidated session bill.');
        return null;
      } finally {
        setBillLoading(false);
      }
    },
    [initializeTendersForAmount],
  );

  const handleOpenCounterPosModal = (order: Order) => {
    setModalAnchorOrder(order);
    setBillData(null);
    setBillError('');
    setSplitTab('NONE');
    setSelectedMergeSessionIds([]);
    setSelectedSplitId(null);
    setSelectedParticipantKey(null);
    setSelectedParticipantId(null);
    initializeTendersForAmount(order.totalPaise);

    const sessionId = resolveOrderSessionId(order);
    if (sessionId) {
      void fetchSessionBill(sessionId, null, order.id);
    }
  };

  // Sync UPI QR automatically when a COUNTER_UPI tender has amount > 0
  const counterUpiAmountPaise = useMemo(
    () =>
      tenderRows
        .filter((r) => r.method === PaymentTenderMethod.COUNTER_UPI)
        .reduce((sum, r) => sum + parseRupeesToPaise(r.amountRupees), 0),
    [tenderRows],
  );

  useEffect(() => {
    if (!modalAnchorOrder || counterUpiAmountPaise <= 0) {
      setUpiQrDataUrl('');
      setUpiQrInfo(null);
      setUpiQrError('');
      return;
    }

    let cancelled = false;
    const sessionId = billData?.session.id ?? resolveOrderSessionId(modalAnchorOrder);
    const outletId = billData?.session.outletId ?? currentOutlet?.id;
    const params = new URLSearchParams();
    if (sessionId) params.set('sessionId', sessionId);
    else if (outletId) params.set('outletId', outletId);
    if (selectedSplitId) params.set('billSplitId', selectedSplitId);
    params.set('amountPaise', String(counterUpiAmountPaise));

    const timer = setTimeout(async () => {
      try {
        setUpiQrError('');
        const res = await consoleAuthFetch(`/api/v1/console/payments/upi-qr?${params.toString()}`);
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          if (!cancelled) {
            setUpiQrDataUrl('');
            setUpiQrInfo(null);
            setUpiQrError(err?.detail || err?.message || 'Counter UPI VPA not configured.');
          }
          return;
        }
        const qrPayload = (await res.json()) as {
          upiUri: string;
          vpa: string;
          merchantName: string;
          amountPaise: number;
        };
        const dataUrl = await QRCode.toDataURL(qrPayload.upiUri, {
          width: 200,
          margin: 2,
        });
        if (!cancelled) {
          setUpiQrInfo(qrPayload);
          setUpiQrDataUrl(dataUrl);
        }
      } catch {
        if (!cancelled) {
          setUpiQrError('Could not generate counter UPI QR code.');
        }
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    modalAnchorOrder,
    counterUpiAmountPaise,
    billData?.session.id,
    billData?.session.outletId,
    currentOutlet?.id,
    selectedSplitId,
    selectedParticipantKey,
    resolveOrderSessionId,
  ]);

  const parsedTenderEntries = useMemo(
    () =>
      tenderRows.map((row) => ({
        ...row,
        amountPaise: parseRupeesToPaise(row.amountRupees),
      })),
    [tenderRows],
  );

  const deltaRemainingPaise = computeMultiTenderRemainingPaise(
    targetPayablePaise,
    parsedTenderEntries,
  );

  const cashAllocatedPaise = parsedTenderEntries
    .filter((t) => t.method === PaymentTenderMethod.CASH)
    .reduce((s, t) => s + t.amountPaise, 0);
  const cashTenderedPaise = parseRupeesToPaise(cashTenderedInput);
  const cashChangePaise = calculateCashChangePaise(cashAllocatedPaise, cashTenderedPaise);

  const handleApplySplit = async () => {
    if (!billData || isSubmitting) return;
    if (!canSplitMerge) {
      showStaffToast('🔒 Bill splitting requires SPLIT_MERGE_BILLING entitlement.');
      return;
    }

    let body: Record<string, unknown>;
    if (splitTab === 'EQUAL') {
      body = { strategy: BillSplitStrategy.EQUAL, partsCount: equalPartsCount };
    } else if (splitTab === 'CUSTOM_AMOUNT') {
      const amounts = customSplitRupees.map((v) => parseRupeesToPaise(v));
      if (amounts.some((a) => a <= 0)) {
        showStaffToast('⚠️ Every custom split amount must be greater than ₹0.');
        return;
      }
      const sum = amounts.reduce((s, a) => s + a, 0);
      if (sum !== billData.totals.remainingBalancePaise) {
        showStaffToast(
          `⚠️ Custom splits (${formatPaise(sum)}) must equal ${formatPaise(billData.totals.remainingBalancePaise)}.`,
        );
        return;
      }
      body = { strategy: BillSplitStrategy.CUSTOM_AMOUNT, customAmountsPaise: amounts };
    } else if (splitTab === 'BY_ITEMS') {
      const unpaidOrderIds = new Set(
        billData.orders
          .filter((o) => o.paymentStatus === 'POSTPAID_OPEN' || o.paymentStatus === 'AWAITING_PAYMENT')
          .map((o) => o.id),
      );
      const unpaidItems = billData.orders
        .filter((o) => unpaidOrderIds.has(o.id))
        .flatMap((o) => o.items);
      const groups: Array<{ label: string; itemIds: string[] }> = Array.from(
        { length: itemSplitGroupsCount },
        (_, idx) => ({ label: `Guest ${idx + 1}`, itemIds: [] }),
      );
      for (const it of unpaidItems) {
        const gIdx = Math.min(itemSplitGroupsCount - 1, Math.max(0, itemAssignments[it.id] ?? 0));
        groups[gIdx]!.itemIds.push(it.id);
      }
      if (groups.some((g) => g.itemIds.length === 0)) {
        showStaffToast('⚠️ Assign at least one dish to every split group.');
        return;
      }
      body = { strategy: BillSplitStrategy.BY_ITEMS, itemGroups: groups };
    } else {
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/payments/sessions/${encodeURIComponent(billData.session.id)}/splits`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || 'Failed to split bill.'}`);
        return;
      }
      const updated = (await res.json()) as SessionBillResponse;
      setBillData(updated);
      setSplitTab('NONE');
      const firstOpen = updated.splits.find((s) => s.status === 'OPEN') ?? null;
      setSelectedSplitId(firstOpen ? firstOpen.id : null);
      initializeTendersForAmount(
        firstOpen ? firstOpen.amountPaise : updated.totals.remainingBalancePaise,
      );
      showStaffToast(`✅ Created ${updated.splits.length} bill splits for Table ${updated.session.tableNumber}`);
    } catch {
      showStaffToast('⚠️ Network error while creating bill splits.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleMergeBills = async () => {
    if (!billData || isSubmitting || selectedMergeSessionIds.length === 0) return;
    if (!canSplitMerge) {
      showStaffToast('🔒 Bill merging requires SPLIT_MERGE_BILLING entitlement.');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/payments/sessions/${encodeURIComponent(billData.session.id)}/merge-bills`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceSessionIds: selectedMergeSessionIds }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        showStaffToast(`⚠️ ${err?.detail || err?.message || 'Failed to merge bills.'}`);
        return;
      }
      const updated = (await res.json()) as SessionBillResponse;
      setBillData(updated);
      setSelectedMergeSessionIds([]);
      setSplitTab('NONE');
      setSelectedSplitId(null);
      initializeTendersForAmount(updated.totals.remainingBalancePaise);
      showStaffToast(`✅ Merged bills into Table ${updated.session.tableNumber}`);
      onRefreshData?.();
    } catch {
      showStaffToast('⚠️ Network error while merging bills.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmMultiTenderSettle = async () => {
    if (!modalAnchorOrder || isSubmitting) return;
    const activeTenders = parsedTenderEntries.filter((t) => t.amountPaise > 0);
    if (activeTenders.length === 0 || deltaRemainingPaise !== 0) {
      showStaffToast('⚠️ Tender amounts must match the exact payable amount.');
      return;
    }

    const sessionId = billData?.session.id ?? resolveOrderSessionId(modalAnchorOrder);
    const hasServerOrderUuid = UUID_REGEX.test(modalAnchorOrder.id);

    setIsSubmitting(true);
    try {
      if (sessionId || hasServerOrderUuid) {
        const res = await consoleAuthFetch('/api/v1/console/payments/settle-multi-tender', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(selectedSplitId
              ? { billSplitId: selectedSplitId }
              : sessionId
                ? {
                    sessionId,
                    ...(selectedParticipantId ? { participantId: selectedParticipantId } : {}),
                    ...(selectedParticipantKey ? { participantDinerKey: selectedParticipantKey } : {}),
                  }
                : { orderId: modalAnchorOrder.id }),
            tenders: activeTenders.map((t) => ({
              method: t.method,
              amountPaise: t.amountPaise,
              ...(t.referenceCode.trim() ? { referenceCode: t.referenceCode.trim() } : {}),
            })),
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          showStaffToast(`⚠️ ${err?.detail || err?.message || 'Settlement failed.'}`);
          setIsSubmitting(false);
          return;
        }
        const result = (await res.json()) as {
          paidPaise: number;
          remainingBalancePaise: number;
          settledOrderIds: string[];
        };

        playPaymentConfirmedChime();

        const primaryMethodMap =
          activeTenders[0]!.method === PaymentTenderMethod.COUNTER_UPI
            ? 'DIRECT_UPI_STAFF'
            : activeTenders[0]!.method === PaymentTenderMethod.CARD
              ? 'CARD'
              : activeTenders[0]!.method === PaymentTenderMethod.ONLINE_GATEWAY
                ? 'UPI'
                : 'CASH';

        if (result.remainingBalancePaise === 0) {
          const record = createSettledPaymentRecord(
            modalAnchorOrder,
            primaryMethodMap,
          );
          record.amountPaise = result.paidPaise;
          record.netDepositedPaise = result.paidPaise;
          recordPayment(record);
          showStaffToast(
            `✅ Table ${billData?.session.tableNumber ?? modalAnchorOrder.tableNumber} settled (${formatPaise(result.paidPaise)})!`,
          );
          setModalAnchorOrder(null);
          setBillData(null);
          onRefreshData?.();
        } else if (sessionId) {
          showStaffToast(
            selectedParticipantKey
              ? `✅ Guest bill settled (${formatPaise(result.paidPaise)}). Remaining table balance: ${formatPaise(result.remainingBalancePaise)}`
              : `✅ Split paid (${formatPaise(result.paidPaise)}). Remaining: ${formatPaise(result.remainingBalancePaise)}`,
          );
          await fetchSessionBill(sessionId);
          onRefreshData?.();
        }
      }
    } catch {
      showStaffToast('⚠️ Network error while recording multi-tender settlement.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenThermalReceipt = async (target: {
    sessionId?: string | null;
    orderId?: string | null;
    paperWidth?: PrinterPaperWidth;
  }) => {
    setPrintTargetContext({
      sessionId: target.sessionId ?? null,
      orderId: target.orderId ?? null,
    });
    setPrintModalOpen(true);
    setPrintLoading(true);
    setPrintError(null);
    try {
      const res = await consoleAuthFetch('/api/v1/console/print-jobs/receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          ...(target.orderId ? { orderId: target.orderId } : {}),
          ...(target.paperWidth ? { paperWidth: target.paperWidth } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        setPrintError(err?.detail || err?.message || `Failed to generate receipt (HTTP ${res.status})`);
        return;
      }
      setActivePrintJob((await res.json()) as PrintJobUi);
    } catch {
      setPrintError('Network error generating thermal receipt.');
    } finally {
      setPrintLoading(false);
    }
  };

  const handleQueuePrintJobForBridge = async (jobId: string) => {
    const res = await consoleAuthFetch(
      `/api/v1/console/print-jobs/${encodeURIComponent(jobId)}/queue`,
      { method: 'POST' },
    );
    if (res.ok) {
      setActivePrintJob((await res.json()) as PrintJobUi);
      showStaffToast('📡 Receipt queued for Local Thermal Print Bridge');
    } else {
      showStaffToast('⚠️ Unable to queue receipt for print bridge.');
    }
  };

  return (
    <div style={{ padding: '20px 24px', maxWidth: '1120px', margin: '0 auto' }}>
      {/* Cashier Shift Float & Z-Report Status Bar */}
      <ShiftCloseoutPanel
        outletId={currentOutlet?.id}
        outletName={currentOutlet?.name}
        mode="CASHIER"
        canOperateDrawer={true}
        onToast={showStaffToast}
        onShiftChanged={onRefreshData}
      />

      {/* Sub-navigation tabs */}
      <div
        style={{
          display: 'flex',
          gap: '10px',
          marginBottom: '24px',
          overflowX: 'auto',
          paddingBottom: '4px',
        }}
      >
        <button
          key="ACTIVE_BILLS"
          type="button"
          onClick={() => setActiveSubTab('ACTIVE_BILLS')}
          style={{
            padding: '8px 18px',
            borderRadius: 'var(--radius-sm)',
            fontSize: '0.85rem',
            fontWeight: 800,
            background: activeSubTab === 'ACTIVE_BILLS' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
            color: activeSubTab === 'ACTIVE_BILLS' ? '#000' : 'var(--text-secondary)',
            border: '1px solid var(--border-light)',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            cursor: 'pointer',
          }}
        >
          <span>🧾 Active Table Bills</span>
          {activeOrders.length > 0 && (
            <span
              style={{
                background: activeSubTab === 'ACTIVE_BILLS' ? '#000' : 'var(--accent-cyan)',
                color: activeSubTab === 'ACTIVE_BILLS' ? '#fff' : '#000',
                borderRadius: '10px',
                padding: '1px 7px',
                fontSize: '0.72rem',
                fontWeight: 900,
              }}
            >
              {activeOrders.length}
            </span>
          )}
        </button>

        <button
          key="PAYMENTS"
          type="button"
          onClick={() => setActiveSubTab('PAYMENTS')}
          style={{
            padding: '8px 18px',
            borderRadius: 'var(--radius-sm)',
            fontSize: '0.85rem',
            fontWeight: 800,
            background: activeSubTab === 'PAYMENTS' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
            color: activeSubTab === 'PAYMENTS' ? '#000' : 'var(--text-secondary)',
            border: '1px solid var(--border-light)',
            cursor: 'pointer',
          }}
        >
          💳 Daily Settle & Reconciliation
        </button>

        <button
          key="STAFF"
          type="button"
          onClick={() => setActiveSubTab('STAFF')}
          style={{
            padding: '8px 18px',
            borderRadius: 'var(--radius-sm)',
            fontSize: '0.85rem',
            fontWeight: 800,
            background: activeSubTab === 'STAFF' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
            color: activeSubTab === 'STAFF' ? '#000' : 'var(--text-secondary)',
            border: '1px solid var(--border-light)',
            cursor: 'pointer',
          }}
        >
          👥 Staff Directory
        </button>

        <button
          key="SETTINGS"
          type="button"
          onClick={() => setActiveSubTab('SETTINGS')}
          style={{
            padding: '8px 18px',
            borderRadius: 'var(--radius-sm)',
            fontSize: '0.85rem',
            fontWeight: 800,
            background: activeSubTab === 'SETTINGS' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
            color: activeSubTab === 'SETTINGS' ? '#000' : 'var(--text-secondary)',
            border: '1px solid var(--border-light)',
            cursor: 'pointer',
          }}
        >
          ⚙️ Station Settings
        </button>
      </div>

      {/* SUB-TAB 1: ACTIVE TABLE BILLS & ORDERS */}
      {activeSubTab === 'ACTIVE_BILLS' && (
        <div>
          <div style={{ marginBottom: '20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h2 style={{ fontSize: '1.4rem', fontWeight: 800, margin: 0 }}>Active Table Bills &amp; Counter POS</h2>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '4px' }}>
                Consolidated GST billing, split/merge &amp; multi-tender POS for {currentOutlet?.name || 'Active Outlet'}
              </p>
            </div>
            <div style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>
              {outletGstConfig.gstRegime === 'REGULAR'
                ? `${outletGstConfig.gstMode} GST (${(outletGstConfig.defaultGstRateBps / 100).toFixed(1).replace(/\.0$/, '')}%)`
                : 'Bill of Supply (0% GST)'}
            </div>
          </div>

          {activeOrders.length === 0 ? (
            <div
              style={{
                padding: '48px 24px',
                textAlign: 'center',
                background: 'var(--bg-surface)',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-light)',
              }}
            >
              <div style={{ fontSize: '40px', marginBottom: '12px' }}>🎉</div>
              <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                All Active Tables Settled
              </h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.86rem', maxWidth: '400px', margin: '6px auto 0' }}>
                There are currently no unpaid active dine-in orders pending settlement. Incoming orders will appear here automatically.
              </p>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(330px, 1fr))',
                gap: '16px',
              }}
            >
              {activeOrders.map((order) => {
                const gst = calculateOutletGstSummary(order.subtotalPaise || order.totalPaise, outletGstConfig);
                const cgstDisplay = order.taxPaise ? Math.floor(order.taxPaise / 2) : gst.cgstPaise;
                const sgstDisplay = order.taxPaise ? order.taxPaise - cgstDisplay : gst.sgstPaise;
                const halfPct = (gst.rateBps / 200).toFixed(2).replace(/\.00$/, '');
                return (
                  <div
                    key={order.id}
                    className="stat-card"
                    style={{
                      borderTop: '3px solid var(--accent-cyan)',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: '1.3rem', fontWeight: 900, color: 'var(--accent-cyan)' }}>
                            T{order.tableNumber}
                          </span>
                          <span style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--text-secondary)' }}>
                            #{order.displayId}
                          </span>
                          {order.dinerLabel && (
                            <span
                              style={{
                                fontSize: '0.7rem',
                                fontWeight: 800,
                                padding: '2px 6px',
                                borderRadius: '999px',
                                background: 'rgba(56, 189, 248, 0.16)',
                                color: '#38bdf8',
                              }}
                            >
                              👤 {order.dinerLabel}
                            </span>
                          )}
                        </div>
                        <span
                          className={`status-chip ${order.paymentStatus === 'POSTPAID_OPEN' ? 'chip-orange' : 'chip-blue'}`}
                          style={{ fontSize: '0.7rem' }}
                        >
                          {order.paymentStatus === 'POSTPAID_OPEN' ? 'POSTPAID OPEN' : order.status}
                        </span>
                      </div>

                      <div
                        style={{
                          background: 'rgba(255, 255, 255, 0.02)',
                          padding: '10px 12px',
                          borderRadius: '6px',
                          marginBottom: '12px',
                          border: '1px solid var(--border-light)',
                        }}
                      >
                        <div style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-muted)', marginBottom: '6px' }}>
                          ORDERED ITEMS ({order.items.length})
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '110px', overflowY: 'auto' }}>
                          {order.items.map((item) => (
                            <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', fontSize: '0.8rem' }}>
                              <span style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                                <span>
                                  {item.quantity}x {item.name.replace(/\s*\(Half\)$/i, '').trim()}
                                </span>
                                <span
                                  style={{
                                    fontSize: '0.64rem',
                                    fontWeight: 800,
                                    padding: '1px 4px',
                                    borderRadius: '4px',
                                    background:
                                      item.portion === 'HALF' || /\(Half\)/i.test(item.name)
                                        ? 'rgba(59, 130, 246, 0.16)'
                                        : 'rgba(148, 163, 184, 0.12)',
                                    color:
                                      item.portion === 'HALF' || /\(Half\)/i.test(item.name)
                                        ? '#93c5fd'
                                        : '#cbd5e1',
                                  }}
                                >
                                  {item.portion === 'HALF' || /\(Half\)/i.test(item.name) ? 'HALF' : 'FULL'}
                                </span>
                                {item.isComboItem && (
                                  <span
                                    style={{
                                      fontSize: '0.64rem',
                                      fontWeight: 800,
                                      padding: '1px 5px',
                                      borderRadius: '4px',
                                      background: 'rgba(249, 115, 22, 0.18)',
                                      color: '#fb923c',
                                    }}
                                  >
                                    🔥 {item.comboName || 'Combo'}
                                  </span>
                                )}
                                {item.targetTableNumber && item.targetTableNumber !== order.tableNumber && (
                                  <span style={{ fontSize: '0.64rem', fontWeight: 800, color: '#fbbf24' }}>
                                    → T{item.targetTableNumber.replace(/\D/g, '')}
                                  </span>
                                )}
                              </span>
                              <span style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>
                                {formatPaise(item.pricePaise * item.quantity)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '14px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '3px' }}>
                          <span>Subtotal:</span>
                          <span>{formatPaise(order.subtotalPaise || order.totalPaise)}</span>
                        </div>
                        {gst.isBillOfSupply ? (
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', color: '#94a3b8' }}>
                            <span>Bill of Supply (0% GST):</span>
                            <span>₹0</span>
                          </div>
                        ) : (
                          <>
                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '3px' }}>
                              <span>CGST ({halfPct}%):</span>
                              <span>{formatPaise(cgstDisplay)}</span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                              <span>SGST ({halfPct}%):</span>
                              <span>{formatPaise(sgstDisplay)}</span>
                            </div>
                          </>
                        )}
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            paddingTop: '6px',
                            borderTop: '1px solid var(--border-light)',
                            fontWeight: 900,
                            fontSize: '1.05rem',
                            color: 'var(--accent-cyan)',
                          }}
                        >
                          <span>Total Payable:</span>
                          <span>{formatPaise(order.totalPaise)}</span>
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
                      <button
                        type="button"
                        onClick={() => handleOpenCounterPosModal(order)}
                        className="btn-success"
                        style={{
                          flex: 1,
                          padding: '10px 12px',
                          fontSize: '0.84rem',
                          fontWeight: 800,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px',
                        }}
                      >
                        💳 Open Counter POS / Settle
                      </button>
                      <button
                        type="button"
                        disabled={!canThermalPrint}
                        title={
                          canThermalPrint
                            ? 'Print GST Tax Invoice / Bill of Supply'
                            : 'Thermal Print Bridge requires plan upgrade'
                        }
                        onClick={() => {
                          const sessId = resolveOrderSessionId(order);
                          void handleOpenThermalReceipt({
                            sessionId: sessId,
                            orderId: sessId ? null : order.id,
                          });
                        }}
                        className="btn-secondary"
                        style={{
                          padding: '10px 14px',
                          fontSize: '0.8rem',
                          fontWeight: 700,
                          opacity: canThermalPrint ? 1 : 0.5,
                        }}
                      >
                        🖨
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 2: DAILY PAYMENTS & RECONCILIATION */}
      {activeSubTab === 'PAYMENTS' && (
        <div>
          <div style={{ marginBottom: '20px' }}>
            <h2 style={{ fontSize: '1.4rem', fontWeight: 800 }}>Daily Cashier Settle &amp; Reconciliation</h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
              Recorded payments and drawer reconciliation for {currentOutlet?.name || 'Active Outlet'}
            </p>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '14px',
              marginBottom: '24px',
            }}
          >
            <div className="stat-card">
              <div className="stat-label">Total Billed Sales</div>
              <div className="stat-value" style={{ color: 'var(--accent-cyan)' }}>
                {formatPaise(totalBilledSales)}
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                {payments.filter((p) => p.status === 'PAID').length} settled orders
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">UPI &amp; Direct Counter UPI</div>
              <div className="stat-value" style={{ color: '#10b981' }}>
                {formatPaise(directUpiTotal)}
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                0% Gateway Fee applied
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Cash Drawer Collected</div>
              <div className="stat-value" style={{ color: '#f59e0b' }}>
                {formatPaise(cashDrawerTotal)}
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                Logged under {currentUser?.name || 'Shift Cashier'}
              </div>
            </div>
          </div>

          <div className="data-table-container">
            {payments.length === 0 ? (
              <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
                No settled transactions recorded yet in this shift.
              </div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Bill ID</th>
                    <th>Table</th>
                    <th>Customer</th>
                    <th>Method</th>
                    <th>Amount</th>
                    <th>Time</th>
                    <th>Receipt</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((p) => (
                    <tr key={p.id}>
                      <td style={{ fontWeight: 800, color: 'var(--accent-cyan)' }}>{p.displayId}</td>
                      <td>
                        <span className="status-chip chip-blue">T{p.tableNumber}</span>
                      </td>
                      <td>{p.customerName || 'Guest Diner'}</td>
                      <td>
                        <span
                          className={`status-chip ${p.method === 'DIRECT_UPI_STAFF' ? 'chip-orange' : p.method === 'UPI' ? 'chip-green' : 'chip-purple'}`}
                        >
                          {p.method}
                        </span>
                      </td>
                      <td style={{ fontWeight: 800, color: '#10b981' }}>{formatPaise(p.amountPaise)}</td>
                      <td style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>{p.timestamp}</td>
                      <td>
                        <button
                          type="button"
                          onClick={() => showStaffToast(`🖨 Re-printing tax invoice for ${p.displayId}`)}
                          style={{
                            background: 'rgba(255, 255, 255, 0.06)',
                            border: '1px solid var(--border-light)',
                            padding: '4px 10px',
                            borderRadius: '4px',
                            fontSize: '0.78rem',
                            color: '#fff',
                            cursor: 'pointer',
                          }}
                        >
                          🖨 Reprint Bill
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

      {/* SUB-TAB 3: STAFF DIRECTORY */}
      {activeSubTab === 'STAFF' && (
        <div className="data-table-container">
          <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-light)', fontWeight: 800 }}>
            Staff Members for {currentOutlet?.name || 'Active Outlet'}
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>Staff Member</th>
                <th>Role</th>
                <th>Phone</th>
                <th>PIN Quick Access</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {(staffMembers || []).map((s) => (
                <tr key={s.id}>
                  <td style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '20px' }}>{s.avatar}</span>
                    <div>
                      <div style={{ fontWeight: 700 }}>{s.name}</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{s.email}</div>
                    </div>
                  </td>
                  <td>
                    <span className="status-chip chip-purple">{s.role}</span>
                  </td>
                  <td>{s.phone}</td>
                  <td style={{ fontFamily: 'monospace', letterSpacing: '2px', color: 'var(--accent-cyan)' }}>
                    ••••
                  </td>
                  <td>
                    <span className="status-chip chip-green">ACTIVE ON SHIFT</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* SUB-TAB 4: STATION SETTINGS */}
      {activeSubTab === 'SETTINGS' && (
        <div
          style={{
            background: 'var(--bg-surface)',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border-light)',
            padding: '24px',
          }}
        >
          <h3 style={{ fontSize: '1.2rem', fontWeight: 800, marginBottom: '16px' }}>
            Cashier &amp; POS Station Configuration — {currentOutlet?.name || 'Active Outlet'}
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '20px' }}>
            <div style={{ border: '1px solid var(--border-light)', padding: '16px', borderRadius: '8px' }}>
              <h4 style={{ fontSize: '0.92rem', fontWeight: 700, marginBottom: '8px' }}>
                🖨 Thermal Print Bridge{' '}
                {entitlements && entitlements[FeatureKey.THERMAL_PRINT_BRIDGE] === false && (
                  <span style={{ fontSize: '0.72rem', color: '#f59e0b' }}>🔒 Plan Locked</span>
                )}
              </h4>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', marginBottom: '8px' }}>
                ESC/POS 80mm thermal bill &amp; KOT printing status.
              </p>
              <div style={{ fontSize: '0.84rem', fontWeight: 800, color: 'var(--accent-cyan)' }}>
                {entitlements && entitlements[FeatureKey.THERMAL_PRINT_BRIDGE] === false
                  ? 'Upgrade plan to enable automatic hardware print bridge'
                  : 'Browser / Local thermal print queue active'}
              </div>
            </div>

            <div style={{ border: '1px solid var(--border-light)', padding: '16px', borderRadius: '8px' }}>
              <h4 style={{ fontSize: '0.92rem', fontWeight: 700, marginBottom: '8px' }}>
                🏛 Live Indian GST &amp; Counter UPI Configuration
              </h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                <div>
                  Regime:{' '}
                  <strong style={{ color: '#f8fafc' }}>
                    {outletGstConfig.gstRegime === 'REGULAR'
                      ? `Regular (${outletGstConfig.gstMode}, ${(outletGstConfig.defaultGstRateBps / 100).toFixed(1).replace(/\.0$/, '')}% default)`
                      : `${outletGstConfig.gstRegime} (0% GST — Bill of Supply)`}
                  </strong>
                </div>
                <div>
                  GSTIN: <strong style={{ color: '#f8fafc' }}>{currentOutlet?.gstin || '—'}</strong> · FSSAI:{' '}
                  <strong style={{ color: '#f8fafc' }}>{currentOutlet?.fssaiNumber || '—'}</strong>
                </div>
                <div>
                  Counter UPI VPA:{' '}
                  <strong style={{ color: currentOutlet?.upiVpa ? '#10b981' : '#f59e0b' }}>
                    {currentOutlet?.upiVpa || 'Not configured (set in Owner Settings)'}
                  </strong>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MULTI-TENDER COUNTER POS / SPLIT & MERGE MODAL */}
      {modalAnchorOrder && (
        <div className="modal-overlay" onClick={() => setModalAnchorOrder(null)}>
          <div
            className="modal-content"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '720px', maxHeight: '90vh', overflowY: 'auto', textAlign: 'left' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <div>
                <h3 style={{ fontSize: '1.25rem', fontWeight: 900, margin: 0 }}>
                  Counter POS — Table {billData?.session.tableNumber ?? modalAnchorOrder.tableNumber}
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', margin: '2px 0 0' }}>
                  {billData
                    ? `${billData.orders.length} active order(s) · ${billData.outletTaxConfig.gstRegime === 'REGULAR' ? `Tax Invoice (${billData.outletTaxConfig.gstMode})` : 'Bill of Supply (0% GST)'}`
                    : `Order ${modalAnchorOrder.displayId}`}
                </p>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                {canThermalPrint && (
                  <button
                    type="button"
                    onClick={() => {
                      const sessId = billData?.session.id ?? resolveOrderSessionId(modalAnchorOrder);
                      void handleOpenThermalReceipt({
                        sessionId: sessId,
                        orderId: sessId ? null : modalAnchorOrder.id,
                      });
                    }}
                    className="btn-secondary"
                    style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                  >
                    🖨️ Print GST Receipt
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setModalAnchorOrder(null)}
                  className="btn-secondary"
                  style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                >
                  ✕ Close
                </button>
              </div>
            </div>

            {billLoading && (
              <div style={{ padding: '16px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                Loading server bill &amp; GST breakdown...
              </div>
            )}

            {billError && (
              <div
                style={{
                  padding: '10px 12px',
                  marginBottom: '12px',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.14)',
                  border: '1px solid rgba(239, 68, 68, 0.35)',
                  color: '#fca5a5',
                  fontSize: '0.82rem',
                }}
              >
                ⚠️ {billError}
              </div>
            )}

            {/* 1. Consolidated Server GST Bill Summary */}
            {billData && (
              <div
                style={{
                  background: 'rgba(15, 23, 42, 0.7)',
                  border: '1px solid var(--border-light)',
                  borderRadius: '10px',
                  padding: '14px',
                  marginBottom: '16px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  <span>
                    GSTIN: <strong style={{ color: '#e2e8f0' }}>{billData.outletTaxConfig.gstin || '—'}</strong> · FSSAI:{' '}
                    <strong style={{ color: '#e2e8f0' }}>{billData.outletTaxConfig.fssaiNumber || '—'}</strong>
                  </span>
                  <span>Remaining Due</span>
                </div>

                <div style={{ maxHeight: '130px', overflowY: 'auto', marginBottom: '10px', borderBottom: '1px solid var(--border-light)', paddingBottom: '8px' }}>
                  {billData.orders.flatMap((o) => o.items).map((it) => (
                    <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', padding: '2px 0' }}>
                      <span>
                        {it.quantity}× {it.nameSnapshot}{' '}
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>
                          ({(it.gstRateBps / 100).toFixed(0)}% GST)
                        </span>
                      </span>
                      <span>{formatPaise(it.lineTotalPaise)}</span>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  <div>Taxable Value: <strong style={{ color: '#f8fafc' }}>{formatPaise(billData.totals.taxablePaise)}</strong></div>
                  <div style={{ textAlign: 'right' }}>
                    {billData.outletTaxConfig.gstRegime === 'REGULAR' ? (
                      <>CGST {formatPaise(billData.totals.cgstPaise)} + SGST {formatPaise(billData.totals.sgstPaise)}</>
                    ) : (
                      <span style={{ color: '#34d399' }}>Bill of Supply (0% GST)</span>
                    )}
                  </div>
                  <div>Total Bill: <strong style={{ color: '#f8fafc' }}>{formatPaise(billData.totals.totalPaise)}</strong></div>
                  <div style={{ textAlign: 'right' }}>Paid so far: <strong style={{ color: '#10b981' }}>{formatPaise(billData.totals.paidPaise)}</strong></div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--border-light)', fontSize: '1.05rem', fontWeight: 900, color: 'var(--accent-cyan)' }}>
                  <span>Remaining Balance Due</span>
                  <span>{formatPaise(billData.totals.remainingBalancePaise)}</span>
                </div>
              </div>
            )}

            {/* 1.5 Separate Guest / Mobile Bills when Table is SHARED_COMMUNAL */}
            {(() => {
              if (!billData) return null;
              const { isCommunal, orderedBills } = groupCommunalParticipantBills(
                billData.tableSharingMode ?? billData.session.tableSharingMode,
                billData.participantBills,
              );
              if (!isCommunal || orderedBills.length === 0) return null;
              return (
                <div
                  style={{
                    border: '1px solid rgba(56, 189, 248, 0.35)',
                    borderRadius: '10px',
                    padding: '14px',
                    marginBottom: '16px',
                    background: 'rgba(14, 165, 233, 0.08)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                    <div>
                      <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#38bdf8' }}>
                        📱 Separate Guest / Mobile Bills ({orderedBills.length})
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
                        Communal table mode — settle each guest&apos;s bill independently without disturbing other guests at this table.
                      </div>
                    </div>
                    {billData.totals.remainingBalancePaise > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSplitId(null);
                          setSelectedParticipantKey(null);
                          setSelectedParticipantId(null);
                          initializeTendersForAmount(billData.totals.remainingBalancePaise);
                        }}
                        className="btn-secondary"
                        style={{
                          padding: '5px 10px',
                          fontSize: '0.74rem',
                          border: selectedParticipantKey === null ? '1.5px solid #38bdf8' : '1px solid var(--border-light)',
                        }}
                      >
                        Combined Table ({formatPaise(billData.totals.remainingBalancePaise)})
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '10px' }}>
                    {orderedBills.map((pb) => {
                      const isSelected = selectedParticipantKey === pb.dinerKey && pb.remainingBalancePaise > 0;
                      const isSettled = pb.remainingBalancePaise <= 0;
                      const orderNumbers = pb.orderIds
                        .map((oid) => billData.orders.find((o) => o.id === oid)?.displayId || oid.slice(0, 8))
                        .join(', ');
                      return (
                        <div
                          key={pb.dinerKey}
                          style={{
                            borderRadius: '8px',
                            padding: '10px 12px',
                            background: isSelected ? 'rgba(56, 189, 248, 0.16)' : 'rgba(15, 23, 42, 0.72)',
                            border: isSelected
                              ? '2px solid #38bdf8'
                              : isSettled
                                ? '1px solid rgba(16, 185, 129, 0.35)'
                                : '1px solid var(--border-light)',
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                            gap: '8px',
                          }}
                        >
                          <div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                              <strong style={{ fontSize: '0.86rem', color: '#f8fafc' }}>
                                👤 {pb.dinerLabel}
                              </strong>
                              <span
                                style={{
                                  fontSize: '0.68rem',
                                  fontWeight: 800,
                                  padding: '2px 6px',
                                  borderRadius: '999px',
                                  background: isSettled ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.2)',
                                  color: isSettled ? '#34d399' : '#fbbf24',
                                }}
                              >
                                {isSettled ? 'PAID' : `DUE ${formatPaise(pb.remainingBalancePaise)}`}
                              </span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: '4px' }}>
                              Orders: {orderNumbers || 'None yet'}
                            </div>
                            <div style={{ fontSize: '0.73rem', color: 'var(--text-secondary)' }}>
                              Sub {formatPaise(pb.subtotalPaise)} · Tax {formatPaise(pb.taxPaise)} · Total{' '}
                              <strong style={{ color: '#f8fafc' }}>{formatPaise(pb.totalPaise)}</strong>
                            </div>
                          </div>

                          <button
                            type="button"
                            disabled={isSettled}
                            onClick={() => {
                              setSelectedSplitId(null);
                              setSelectedParticipantKey(pb.dinerKey);
                              setSelectedParticipantId(pb.participantId ?? null);
                              initializeTendersForAmount(pb.remainingBalancePaise);
                            }}
                            style={{
                              padding: '6px 10px',
                              borderRadius: '6px',
                              border: 'none',
                              background: isSettled
                                ? 'rgba(255,255,255,0.06)'
                                : isSelected
                                  ? '#38bdf8'
                                  : 'linear-gradient(135deg, #10b981, #059669)',
                              color: isSettled ? '#94a3b8' : isSelected ? '#000' : '#fff',
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              cursor: isSettled ? 'not-allowed' : 'pointer',
                            }}
                          >
                            {isSettled
                              ? 'Guest Settled ✓'
                              : isSelected
                                ? `Selected · Settle ${formatPaise(pb.remainingBalancePaise)} ↓`
                                : `Settle Guest Bill (${formatPaise(pb.remainingBalancePaise)})`}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* 2. Split & Merge Toolbar (gated on SPLIT_MERGE_BILLING) */}
            {billData && billData.totals.remainingBalancePaise > 0 && (
              <div
                style={{
                  border: '1px solid var(--border-light)',
                  borderRadius: '10px',
                  padding: '12px 14px',
                  marginBottom: '16px',
                  background: 'rgba(255, 255, 255, 0.02)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                  <div style={{ fontSize: '0.84rem', fontWeight: 800 }}>
                    ✂️ Split / Merge Bills{' '}
                    {!canSplitMerge && (
                      <span style={{ color: '#fbbf24', fontSize: '0.72rem', marginLeft: '6px' }}>
                        🔒 Plan Locked (SPLIT_MERGE_BILLING)
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {(['EQUAL', 'BY_ITEMS', 'CUSTOM_AMOUNT', 'MERGE'] as const).map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        disabled={!canSplitMerge}
                        onClick={() => {
                          const nextTab = splitTab === tab ? 'NONE' : tab;
                          setSplitTab(nextTab);
                          if (nextTab === 'CUSTOM_AMOUNT') {
                            const parts = computeEqualSplitAmountsPaise(
                              billData.totals.remainingBalancePaise,
                              2,
                            );
                            setCustomSplitRupees(parts.map((p) => (p / 100).toFixed(2)));
                          }
                        }}
                        style={{
                          padding: '5px 10px',
                          borderRadius: '6px',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          background: splitTab === tab ? 'var(--accent-cyan)' : 'rgba(255,255,255,0.06)',
                          color: splitTab === tab ? '#000' : '#cbd5e1',
                          border: '1px solid var(--border-light)',
                          cursor: canSplitMerge ? 'pointer' : 'not-allowed',
                          opacity: canSplitMerge ? 1 : 0.45,
                        }}
                      >
                        {tab === 'EQUAL'
                          ? 'Equal Split'
                          : tab === 'BY_ITEMS'
                            ? 'By Items'
                            : tab === 'CUSTOM_AMOUNT'
                              ? 'Custom ₹'
                              : 'Merge Tables'}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Active Splits Badges */}
                {billData.splits.length > 0 && (
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSplitId(null);
                        initializeTendersForAmount(billData.totals.remainingBalancePaise);
                      }}
                      style={{
                        padding: '6px 10px',
                        borderRadius: '8px',
                        fontSize: '0.76rem',
                        fontWeight: 700,
                        border: selectedSplitId === null ? '2px solid var(--accent-cyan)' : '1px solid var(--border-light)',
                        background: 'rgba(255,255,255,0.04)',
                        color: '#f8fafc',
                        cursor: 'pointer',
                      }}
                    >
                      Full Remaining ({formatPaise(billData.totals.remainingBalancePaise)})
                    </button>
                    {billData.splits.map((sp) => (
                      <button
                        key={sp.id}
                        type="button"
                        disabled={sp.status === 'PAID'}
                        onClick={() => {
                          setSelectedSplitId(sp.id);
                          initializeTendersForAmount(sp.amountPaise);
                        }}
                        style={{
                          padding: '6px 10px',
                          borderRadius: '8px',
                          fontSize: '0.76rem',
                          fontWeight: 700,
                          border:
                            selectedSplitId === sp.id
                              ? '2px solid #10b981'
                              : '1px solid var(--border-light)',
                          background:
                            sp.status === 'PAID'
                              ? 'rgba(16, 185, 129, 0.16)'
                              : 'rgba(255, 255, 255, 0.04)',
                          color: sp.status === 'PAID' ? '#34d399' : '#f8fafc',
                          cursor: sp.status === 'PAID' ? 'default' : 'pointer',
                        }}
                      >
                        {sp.label || `Split #${sp.splitIndex}`}: {formatPaise(sp.amountPaise)}{' '}
                        {sp.status === 'PAID' ? '✓ PAID' : ''}
                      </button>
                    ))}
                  </div>
                )}

                {splitTab === 'EQUAL' && (
                  <div style={{ paddingTop: '8px', borderTop: '1px solid var(--border-light)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
                      <span style={{ fontSize: '0.8rem' }}>Split evenly into guests:</span>
                      <input
                        type="number"
                        min={2}
                        max={20}
                        value={equalPartsCount}
                        onChange={(e) => setEqualPartsCount(Math.max(2, Math.min(20, Number(e.target.value) || 2)))}
                        className="form-input"
                        style={{ width: '80px', padding: '4px 8px' }}
                      />
                      <button type="button" onClick={() => void handleApplySplit()} disabled={isSubmitting} className="btn-primary" style={{ padding: '6px 12px', fontSize: '0.78rem' }}>
                        Create Equal Splits
                      </button>
                    </div>
                    <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                      Preview:{' '}
                      {computeEqualSplitAmountsPaise(billData.totals.remainingBalancePaise, equalPartsCount)
                        .map((amt, i) => `Guest ${i + 1}: ${formatPaise(amt)}`)
                        .join(' · ')}
                    </div>
                  </div>
                )}

                {splitTab === 'CUSTOM_AMOUNT' && (
                  <div style={{ paddingTop: '8px', borderTop: '1px solid var(--border-light)' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                      {customSplitRupees.map((val, idx) => (
                        <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>#{idx + 1} ₹</span>
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            value={val}
                            onChange={(e) =>
                              setCustomSplitRupees((prev) =>
                                prev.map((v, i) => (i === idx ? e.target.value : v)),
                              )
                            }
                            className="form-input"
                            style={{ width: '96px', padding: '4px 8px' }}
                          />
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => setCustomSplitRupees((prev) => [...prev, '0.00'])}
                        className="btn-secondary"
                        style={{ padding: '4px 10px', fontSize: '0.74rem' }}
                      >
                        + Part
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleApplySplit()}
                        disabled={isSubmitting}
                        className="btn-primary"
                        style={{ padding: '4px 12px', fontSize: '0.76rem' }}
                      >
                        Apply Custom Split
                      </button>
                    </div>
                  </div>
                )}

                {splitTab === 'BY_ITEMS' && (
                  <div style={{ paddingTop: '8px', borderTop: '1px solid var(--border-light)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
                      <span style={{ fontSize: '0.78rem' }}>Groups:</span>
                      <input
                        type="number"
                        min={2}
                        max={8}
                        value={itemSplitGroupsCount}
                        onChange={(e) => setItemSplitGroupsCount(Math.max(2, Math.min(8, Number(e.target.value) || 2)))}
                        className="form-input"
                        style={{ width: '70px', padding: '4px 8px' }}
                      />
                      <button type="button" onClick={() => void handleApplySplit()} disabled={isSubmitting} className="btn-primary" style={{ padding: '5px 12px', fontSize: '0.76rem' }}>
                        Split by Assigned Items
                      </button>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '130px', overflowY: 'auto' }}>
                      {billData.orders
                        .filter((o) => o.paymentStatus === 'POSTPAID_OPEN' || o.paymentStatus === 'AWAITING_PAYMENT')
                        .flatMap((o) => o.items)
                        .map((it) => (
                          <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.78rem' }}>
                            <span>
                              {it.quantity}× {it.nameSnapshot} ({formatPaise(it.lineTotalPaise)})
                            </span>
                            <select
                              value={itemAssignments[it.id] ?? 0}
                              onChange={(e) =>
                                setItemAssignments((prev) => ({
                                  ...prev,
                                  [it.id]: Number(e.target.value),
                                }))
                              }
                              className="form-input"
                              style={{ width: '115px', padding: '3px 6px', fontSize: '0.74rem' }}
                            >
                              {Array.from({ length: itemSplitGroupsCount }, (_, idx) => (
                                <option key={idx} value={idx}>
                                  Guest {idx + 1}
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                    </div>
                  </div>
                )}

                {splitTab === 'MERGE' && (
                  <div style={{ paddingTop: '8px', borderTop: '1px solid var(--border-light)' }}>
                    {billData.mergeCandidateSessions.length === 0 ? (
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        No other open unpaid tables available in this outlet to merge.
                      </div>
                    ) : (
                      <div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                          {billData.mergeCandidateSessions.map((cand) => {
                            const checked = selectedMergeSessionIds.includes(cand.sessionId);
                            return (
                              <label
                                key={cand.sessionId}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                  padding: '5px 10px',
                                  borderRadius: '6px',
                                  border: '1px solid var(--border-light)',
                                  fontSize: '0.78rem',
                                  cursor: 'pointer',
                                  background: checked ? 'rgba(6, 182, 212, 0.14)' : 'transparent',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) =>
                                    setSelectedMergeSessionIds((prev) =>
                                      e.target.checked
                                        ? [...prev, cand.sessionId]
                                        : prev.filter((id) => id !== cand.sessionId),
                                    )
                                  }
                                />
                                Table {cand.tableNumber} ({formatPaise(cand.remainingBalancePaise)})
                              </label>
                            );
                          })}
                        </div>
                        <button
                          type="button"
                          disabled={selectedMergeSessionIds.length === 0 || isSubmitting}
                          onClick={() => void handleMergeBills()}
                          className="btn-primary"
                          style={{ padding: '6px 12px', fontSize: '0.78rem' }}
                        >
                          Merge Selected Table Bills into Table {billData.session.tableNumber}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 3. Multi-Tender Builder + Live Exact Counter UPI QR */}
            <div
              style={{
                border: '1px solid var(--border-light)',
                borderRadius: '10px',
                padding: '14px',
                background: 'rgba(255, 255, 255, 0.02)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <div style={{ fontSize: '0.88rem', fontWeight: 800 }}>
                    Multi-Tender Payment ({selectedSplitId ? 'Selected Split' : 'Remaining Balance'})
                  </div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--accent-cyan)', fontWeight: 700 }}>
                    Target Payable: {formatPaise(targetPayablePaise)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setTenderRows((prev) => [
                      ...prev,
                      {
                        key: `t-${Date.now()}-${prev.length + 1}`,
                        method: PaymentTenderMethod.COUNTER_UPI,
                        amountRupees: deltaRemainingPaise > 0 ? (deltaRemainingPaise / 100).toFixed(2) : '0.00',
                        referenceCode: '',
                      },
                    ])
                  }
                  className="btn-secondary"
                  style={{ padding: '5px 12px', fontSize: '0.76rem' }}
                >
                  + Add Tender (Split Cash / UPI / Card)
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' }}>
                {tenderRows.map((row, idx) => (
                  <div key={row.key} style={{ display: 'grid', gridTemplateColumns: '150px 120px 1fr auto auto', gap: '8px', alignItems: 'center' }}>
                    <select
                      value={row.method}
                      onChange={(e) =>
                        setTenderRows((prev) =>
                          prev.map((r) =>
                            r.key === row.key
                              ? { ...r, method: e.target.value as PaymentTenderMethod }
                              : r,
                          ),
                        )
                      }
                      className="form-input"
                      style={{ padding: '6px 8px', fontSize: '0.78rem' }}
                    >
                      <option value={PaymentTenderMethod.CASH}>💵 Cash Drawer</option>
                      <option value={PaymentTenderMethod.COUNTER_UPI}>📱 Counter UPI QR</option>
                      <option value={PaymentTenderMethod.CARD}>💳 Card EDC POS</option>
                    </select>

                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={row.amountRupees}
                      onChange={(e) =>
                        setTenderRows((prev) =>
                          prev.map((r) =>
                            r.key === row.key ? { ...r, amountRupees: e.target.value } : r,
                          ),
                        )
                      }
                      placeholder="Amount ₹"
                      className="form-input"
                      style={{ padding: '6px 8px', fontSize: '0.8rem', fontWeight: 700 }}
                    />

                    <input
                      type="text"
                      value={row.referenceCode}
                      onChange={(e) =>
                        setTenderRows((prev) =>
                          prev.map((r) =>
                            r.key === row.key ? { ...r, referenceCode: e.target.value } : r,
                          ),
                        )
                      }
                      placeholder={
                        row.method === PaymentTenderMethod.COUNTER_UPI
                          ? 'UTR / Ref (optional)'
                          : row.method === PaymentTenderMethod.CARD
                            ? 'Auth code / Last 4 (optional)'
                            : 'Reference (optional)'
                      }
                      className="form-input"
                      style={{ padding: '6px 8px', fontSize: '0.78rem' }}
                    />

                    <button
                      type="button"
                      onClick={() => {
                        const otherSum = parsedTenderEntries
                          .filter((t) => t.key !== row.key)
                          .reduce((s, t) => s + t.amountPaise, 0);
                        const rem = Math.max(0, targetPayablePaise - otherSum);
                        setTenderRows((prev) =>
                          prev.map((r) =>
                            r.key === row.key ? { ...r, amountRupees: (rem / 100).toFixed(2) } : r,
                          ),
                        );
                      }}
                      className="btn-secondary"
                      style={{ padding: '5px 8px', fontSize: '0.72rem' }}
                    >
                      Fill Rem
                    </button>

                    {tenderRows.length > 1 && idx > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setTenderRows((prev) => prev.filter((r) => r.key !== row.key))
                        }
                        style={{
                          background: 'rgba(239, 68, 68, 0.14)',
                          border: '1px solid rgba(239, 68, 68, 0.35)',
                          color: '#f87171',
                          padding: '5px 8px',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '0.72rem',
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                ))}
              </div>

              {/* Cash Change Calculator when CASH allocated > 0 */}
              {cashAllocatedPaise > 0 && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    padding: '8px 12px',
                    background: 'rgba(245, 158, 11, 0.08)',
                    border: '1px solid rgba(245, 158, 11, 0.25)',
                    borderRadius: '8px',
                    marginBottom: '12px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8rem' }}>
                    <span>Cash Received (₹):</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={cashTenderedInput}
                      onChange={(e) => setCashTenderedInput(e.target.value)}
                      className="form-input"
                      style={{ width: '100px', padding: '4px 8px' }}
                    />
                  </div>
                  <div style={{ fontSize: '0.84rem', fontWeight: 800, color: cashChangePaise > 0 ? '#10b981' : '#cbd5e1' }}>
                    Change Due: {formatPaise(cashChangePaise)}
                  </div>
                </div>
              )}

              {/* Exact-Amount Counter UPI QR Display */}
              {counterUpiAmountPaise > 0 && (
                <div
                  style={{
                    padding: '12px',
                    borderRadius: '8px',
                    border: '1px solid rgba(6, 182, 212, 0.35)',
                    background: 'rgba(6, 182, 212, 0.06)',
                    marginBottom: '12px',
                    display: 'flex',
                    gap: '14px',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  {upiQrDataUrl ? (
                    <>
                      <div style={{ background: '#fff', padding: '8px', borderRadius: '8px' }}>
                        <img
                          src={upiQrDataUrl}
                          alt="Counter POS Exact UPI QR"
                          style={{ width: '148px', height: '148px', display: 'block' }}
                        />
                      </div>
                      <div style={{ flex: 1, minWidth: '200px', fontSize: '0.82rem' }}>
                        <div style={{ fontWeight: 800, fontSize: '0.92rem', color: 'var(--accent-cyan)', marginBottom: '4px' }}>
                          Exact Counter UPI QR — {formatPaise(upiQrInfo?.amountPaise ?? counterUpiAmountPaise)}
                        </div>
                        <div style={{ color: 'var(--text-secondary)', marginBottom: '2px' }}>
                          Payee: <strong>{upiQrInfo?.merchantName}</strong>
                        </div>
                        <div style={{ color: 'var(--text-secondary)', marginBottom: '8px' }}>
                          VPA: <code>{upiQrInfo?.vpa}</code>
                        </div>
                        {upiQrInfo?.upiUri && (
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(upiQrInfo.upiUri);
                              showStaffToast('✅ Copied UPI payment URI');
                            }}
                            className="btn-secondary"
                            style={{ padding: '4px 10px', fontSize: '0.74rem' }}
                          >
                            Copy UPI URI
                          </button>
                        )}
                      </div>
                    </>
                  ) : upiQrError ? (
                    <div style={{ fontSize: '0.8rem', color: '#fbbf24' }}>⚠️ {upiQrError}</div>
                  ) : (
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                      Generating exact-amount Counter UPI QR...
                    </div>
                  )}
                </div>
              )}

              {/* Sum Invariant Banner + Submit */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginTop: '8px' }}>
                <div
                  style={{
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    color: deltaRemainingPaise === 0 ? '#10b981' : '#f59e0b',
                  }}
                >
                  {deltaRemainingPaise === 0
                    ? `✓ Exact match (${formatPaise(targetPayablePaise)})`
                    : deltaRemainingPaise > 0
                      ? `Remaining to allocate: ${formatPaise(deltaRemainingPaise)}`
                      : `Over-allocated by: ${formatPaise(Math.abs(deltaRemainingPaise))}`}
                </div>

                <button
                  type="button"
                  disabled={isSubmitting || deltaRemainingPaise !== 0 || targetPayablePaise <= 0}
                  onClick={() => void handleConfirmMultiTenderSettle()}
                  className="btn-success"
                  style={{
                    padding: '10px 18px',
                    fontWeight: 800,
                    opacity: deltaRemainingPaise === 0 && targetPayablePaise > 0 ? 1 : 0.5,
                  }}
                >
                  {isSubmitting ? 'Settling...' : '✓ Confirm Settlement & Play Chime'}
                </button>
              </div>
            </div>

            {/* Recorded Tender History on Session */}
            {billData && billData.tenders.length > 0 && (
              <div style={{ marginTop: '14px', fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                <div style={{ fontWeight: 800, marginBottom: '4px' }}>Recorded Partial Tenders:</div>
                {billData.tenders.map((t) => (
                  <div key={t.id}>
                    • {t.method}: <strong>{formatPaise(t.amountPaise)}</strong>{' '}
                    {t.referenceCode ? `(Ref: ${t.referenceCode})` : ''}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <ThermalPrintModal
        isOpen={printModalOpen}
        isLoading={printLoading}
        error={printError}
        job={activePrintJob}
        onClose={() => setPrintModalOpen(false)}
        onToast={showStaffToast}
        onQueueForBridge={handleQueuePrintJobForBridge}
        onSwitchPaperWidth={
          printTargetContext
            ? (paperWidth) =>
                handleOpenThermalReceipt({
                  ...printTargetContext,
                  paperWidth,
                })
            : undefined
        }
      />
    </div>
  );
}
