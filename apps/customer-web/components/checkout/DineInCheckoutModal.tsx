'use client';

import React, { useEffect, useCallback, useState, useMemo, useRef } from 'react';
import QRCode from 'qrcode';
import { computeCustomerGstBreakdown } from '../../app/lib/outlet-config';
import { useOrderStore } from '../../store/useOrderStore';
import {
  customerApiFetch,
  loadCustomerAuth,
  loadGuestSession,
  loadGuestDisplayName,
  saveGuestDisplayName,
  sanitizeGuestNameInput,
} from '../../app/lib/guest-session';
import {
  buildUpiAppDeepLinks,
  formatCountdownMmSs,
  isMobileOrAndroidUserAgent,
  isSafeRedirectUrl,
} from './checkout-utils';

export interface DineInCheckoutModalProps {
  onPaymentSuccess?: (
    paymentId: string,
    totalPaise: number,
    meta?: { orderId?: string; sessionId?: string },
  ) => Promise<void> | void;
  onPaymentInitiate?: () => Promise<void> | void;
  onSwitchToCash?: (orderId?: string) => Promise<void> | void;
  onPostponePayment?: () => void;
  showToast?: (msg: string) => void;
}

/**
 * Reusable Bill Breakdown component for Dine-in orders.
 * Strictly calculates totals in integer minor units (paise).
 */
export function DineInBillBreakdown({ style }: { style?: React.CSSProperties }) {
  const cartSubtotalPaise = useOrderStore((s) => s.getCartSubtotalPaise());
  const discountPaise = useOrderStore((s) => s.getDiscountPaise());
  const appliedCoupon = useOrderStore((s) => s.appliedCoupon);
  const gstPaise = useOrderStore((s) => s.getGstPaise());
  const cartGrandTotalPaise = useOrderStore((s) => s.getCartGrandTotalPaise());
  const outletTaxConfig = useOrderStore((s) => s.outletTaxConfig);
  const activeSessionId = useOrderStore((s) => s.activeSessionId);
  const liveServerQuote = useOrderStore((s) => s.liveServerQuote);

  const activeLiveQuote =
    liveServerQuote && (!activeSessionId || liveServerQuote.sessionId === activeSessionId)
      ? liveServerQuote
      : null;

  const displaySubtotalPaise = activeLiveQuote ? activeLiveQuote.subtotalPaise : cartSubtotalPaise;
  const netPaise = Math.max(0, displaySubtotalPaise - discountPaise);
  const gstBreakdown = computeCustomerGstBreakdown(netPaise, outletTaxConfig);
  const displayGstPaise =
    activeLiveQuote && discountPaise === 0 ? activeLiveQuote.taxPaise : gstBreakdown.addedTaxPaise;
  const displayTotalPaise =
    activeLiveQuote && discountPaise === 0
      ? activeLiveQuote.totalPaise
      : netPaise + gstBreakdown.addedTaxPaise;

  return (
    <div
      style={{
        background: 'rgba(255,255,255,0.02)',
        borderTop: '1px dashed rgba(255,255,255,0.12)',
        paddingTop: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        fontSize: '0.84rem',
        color: '#94a3b8',
        ...style,
      }}
    >
      {activeLiveQuote?.priceDriftDetected && (
        <div
          role="status"
          style={{
            background: 'rgba(245, 158, 11, 0.16)',
            border: '1px solid rgba(245, 158, 11, 0.5)',
            color: '#fde68a',
            borderRadius: '8px',
            padding: '8px 10px',
            fontSize: '0.76rem',
            fontWeight: 700,
            marginBottom: '4px',
          }}
        >
          ⚠️{' '}
          {activeLiveQuote.refreshedMessage ||
            `Menu prices were updated — total refreshed to ₹${(displayTotalPaise / 100).toFixed(2)}`}
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>Item Total</span>
        <span style={{ color: '#fff' }}>₹{(displaySubtotalPaise / 100).toFixed(0)}</span>
      </div>
      {discountPaise > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', color: '#10b981' }}>
          <span>Discount ({appliedCoupon})</span>
          <span>-₹{(discountPaise / 100).toFixed(0)}</span>
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span>
          {gstBreakdown.isBillOfSupply
            ? 'Bill of Supply (0% GST)'
            : gstBreakdown.gstMode === 'INCLUSIVE'
              ? `Incl. GST (${(gstBreakdown.rateBps / 100).toFixed(1).replace(/\.0$/, '')}% · CGST + SGST)`
              : `GST (${(gstBreakdown.rateBps / 100).toFixed(1).replace(/\.0$/, '')}% · CGST + SGST)`}
        </span>
        <span style={{ color: '#fff' }}>
          {gstBreakdown.isBillOfSupply
            ? '₹0'
            : `₹${(displayGstPaise / 100).toFixed(displayGstPaise % 100 === 0 ? 0 : 2)}`}
        </span>
      </div>
      {(gstBreakdown.gstin || gstBreakdown.fssaiNumber) && (
        <div style={{ fontSize: '0.68rem', color: '#64748b' }}>
          {gstBreakdown.gstin ? `GSTIN: ${gstBreakdown.gstin}` : ''}
          {gstBreakdown.gstin && gstBreakdown.fssaiNumber ? ' · ' : ''}
          {gstBreakdown.fssaiNumber ? `FSSAI: ${gstBreakdown.fssaiNumber}` : ''}
        </div>
      )}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: '1.05rem',
          fontWeight: 800,
          color: '#fbbf24',
          borderTop: '1px solid rgba(255,255,255,0.1)',
          paddingTop: '8px',
          marginTop: '4px',
        }}
      >
        <span>To Pay</span>
        <span>
          ₹
          {((activeLiveQuote || gstPaise >= 0 ? displayTotalPaise : cartGrandTotalPaise) / 100).toFixed(
            displayTotalPaise % 100 === 0 ? 0 : 2,
          )}
        </span>
      </div>
    </div>
  );
}

export function DineInCheckoutModal({
  onPaymentSuccess,
  onPaymentInitiate,
  onSwitchToCash: _onSwitchToCash,
  onPostponePayment,
  showToast = (msg: string) => console.log(msg),
}: DineInCheckoutModalProps) {
  // ── Sourced strictly from Zustand Global Store ──
  const isPaymentModalOpen = useOrderStore((s) => s.isPaymentModalOpen);
  const setIsPaymentModalOpen = useOrderStore((s) => s.setIsPaymentModalOpen);
  const selectedPaymentMethod = useOrderStore((s) => s.selectedPaymentMethod);
  const setSelectedPaymentMethod = useOrderStore((s) => s.setSelectedPaymentMethod);
  const paymentLoading = useOrderStore((s) => s.paymentLoading);
  const setPaymentLoading = useOrderStore((s) => s.setPaymentLoading);
  const paymentQrData = useOrderStore((s) => s.paymentQrData);
  const setPaymentQrData = useOrderStore((s) => s.setPaymentQrData);
  const paymentSuccessData = useOrderStore((s) => s.paymentSuccessData);
  const setPaymentSuccessData = useOrderStore((s) => s.setPaymentSuccessData);
  const resetCheckoutState = useOrderStore((s) => s.resetCheckoutState);
  const setIsCartOpen = useOrderStore((s) => s.setIsCartOpen);
  const clearCart = useOrderStore((s) => s.clearCart);

  const cartLines = useOrderStore((s) => s.cartLines);
  const selectedTable = useOrderStore((s) => s.selectedTable);
  const activeSessionId = useOrderStore((s) => s.activeSessionId);
  const discountPaise = useOrderStore((s) => s.getDiscountPaise());
  const cartGrandTotalPaise = useOrderStore((s) => s.getCartGrandTotalPaise());
  const liveServerQuote = useOrderStore((s) => s.liveServerQuote);
  const [guestNameInput, setGuestNameInput] = useState<string>('');
  const isGuestSignedIn = typeof window !== 'undefined' && Boolean(loadCustomerAuth()?.accessToken);

  useEffect(() => {
    const sid = activeSessionId || loadGuestSession()?.sessionId || null;
    setGuestNameInput(loadGuestDisplayName(sid));
    const syncHandler = (evt: Event) => {
      const detailName = (evt as CustomEvent<{ name?: string }>).detail?.name;
      if (typeof detailName === 'string') {
        setGuestNameInput(detailName);
      } else {
        setGuestNameInput(loadGuestDisplayName(sid));
      }
    };
    window.addEventListener('dineflow-guest-name-changed', syncHandler);
    return () => window.removeEventListener('dineflow-guest-name-changed', syncHandler);
  }, [activeSessionId, isPaymentModalOpen]);

  // ── QR, Countdown (5 mins), Device Detection & Sandbox Simulator State ──
  const [generatedQrDataUrl, setGeneratedQrDataUrl] = useState<string>('');
  const [remainingMs, setRemainingMs] = useState<number>(5 * 60 * 1000);
  const [showSimulatorPanel, setShowSimulatorPanel] = useState<boolean>(false);
  const [showQrOnMobile, setShowQrOnMobile] = useState<boolean>(false);
  const [simulatorError, setSimulatorError] = useState<string>('');
  const [deviceInfo, setDeviceInfo] = useState<{ isMobile: boolean; isAndroid: boolean }>({
    isMobile: false,
    isAndroid: false,
  });

  useEffect(() => {
    if (selectedPaymentMethod !== 'UPI') {
      setSelectedPaymentMethod('UPI');
    }
  }, [isPaymentModalOpen, selectedPaymentMethod, setSelectedPaymentMethod]);

  useEffect(() => {
    if (typeof navigator !== 'undefined') {
      setDeviceInfo(isMobileOrAndroidUserAgent(navigator.userAgent));
    }
  }, []);

  const authoritativeCartTotalPaise =
    liveServerQuote &&
    (!activeSessionId || liveServerQuote.sessionId === activeSessionId) &&
    discountPaise === 0
      ? liveServerQuote.totalPaise
      : cartGrandTotalPaise;
  const effectiveAmountPaise = paymentQrData?.amountPaise ?? authoritativeCartTotalPaise;
  const effectiveUpiUri = useMemo(() => {
    if (!paymentQrData) return '';
    if (paymentQrData.upiString && paymentQrData.upiString.trim()) {
      return paymentQrData.upiString.trim();
    }
    return '';
  }, [paymentQrData]);

  const safeGatewayRedirectUrl = useMemo(() => {
    if (!paymentQrData?.redirectUrl) return '';
    return isSafeRedirectUrl(paymentQrData.redirectUrl) ? paymentQrData.redirectUrl : '';
  }, [paymentQrData?.redirectUrl]);

  const upiLinks = useMemo(() => buildUpiAppDeepLinks(effectiveUpiUri), [effectiveUpiUri]);

  // Generate scannable QR DataURL cleanly on client whenever UPI string changes
  useEffect(() => {
    let active = true;
    if (!isPaymentModalOpen || !effectiveUpiUri) {
      setGeneratedQrDataUrl('');
      return;
    }
    QRCode.toDataURL(effectiveUpiUri, {
      width: 220,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then((url) => {
        if (active) setGeneratedQrDataUrl(url);
      })
      .catch(() => {
        if (active) setGeneratedQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [isPaymentModalOpen, effectiveUpiUri]);

  // Live 5:00 countdown timer tied to paymentQrData
  useEffect(() => {
    if (!isPaymentModalOpen || !paymentQrData) return;
    setShowSimulatorPanel(false);
    setSimulatorError('');
    const parsedExpiry = paymentQrData.expiresAt ? Date.parse(paymentQrData.expiresAt) : NaN;
    const deadlineMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 5 * 60 * 1000;

    const tick = () => {
      setRemainingMs(Math.max(0, deadlineMs - Date.now()));
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [isPaymentModalOpen, paymentQrData]);

  // Reset checkout state if user opens checkout with active cart items
  useEffect(() => {
    if (cartLines.length > 0 && paymentSuccessData) {
      setPaymentSuccessData(null);
    }
  }, [cartLines.length, paymentSuccessData, setPaymentSuccessData]);

  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const successMetaRef = useRef<{ orderId?: string; sessionId?: string } | null>(null);

  // Clean unmount timer cleanup only (never run on paymentSuccessData state change)
  useEffect(() => {
    return () => {
      if (redirectTimerRef.current) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  const orderType = useOrderStore((s) => s.orderType);
  const scheduledFor = useOrderStore((s) => s.scheduledFor);
  const guestCount = useOrderStore((s) => s.guestCount);
  const allocatedTableNumbers = useOrderStore((s) => s.allocatedTableNumbers);

  const finishAndReturnToOrders = useCallback(
    async (paymentId: string, totalPaise: number) => {
      if (redirectTimerRef.current) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
      const meta = successMetaRef.current || undefined;
      successMetaRef.current = null;
      setPaymentQrData(null);
      setPaymentSuccessData(null);
      setIsPaymentModalOpen(false);
      if (onPaymentSuccess) {
        await onPaymentSuccess(paymentId, totalPaise, meta);
      } else {
        showToast('Payment confirmed via PhonePe! Kitchen is preparing your dishes 🍳');
      }
    },
    [onPaymentSuccess, setIsPaymentModalOpen, setPaymentQrData, setPaymentSuccessData, showToast],
  );

  // Confirm UPI / PhonePe Payment — shows crisp success banner then returns to Orders page
  const handleConfirmUpiPayment = useCallback(
    async (overrideMeta?: { paymentId?: string; orderId?: string; sessionId?: string }) => {
      const paymentId = overrideMeta?.paymentId || paymentQrData?.paymentId;
      if (!paymentId) return;
      setPaymentLoading(true);
      try {
        const totalPaise = effectiveAmountPaise;
        successMetaRef.current = {
          orderId: overrideMeta?.orderId || paymentQrData?.orderId,
          sessionId: overrideMeta?.sessionId || paymentQrData?.sessionId || activeSessionId,
        };

        clearCart();
        setIsCartOpen(false);
        setPaymentQrData(null);
        setShowSimulatorPanel(false);
        setPaymentSuccessData({
          paymentId,
          totalPaise,
        });

        if (redirectTimerRef.current) {
          clearTimeout(redirectTimerRef.current);
        }
        redirectTimerRef.current = setTimeout(() => {
          void finishAndReturnToOrders(paymentId, totalPaise);
        }, 1100);
      } catch (err) {
        console.warn('Payment confirmation error:', err);
        setSimulatorError('Unable to refresh payment status right now. Please try again.');
      } finally {
        setPaymentLoading(false);
      }
    },
    [
      paymentQrData,
      effectiveAmountPaise,
      activeSessionId,
      setPaymentLoading,
      setPaymentSuccessData,
      clearCart,
      setIsCartOpen,
      setPaymentQrData,
      finishAndReturnToOrders,
    ],
  );

  const handleRunSandboxSimulator = async (outcome: 'COMPLETED' | 'FAILED') => {
    if (!paymentQrData?.paymentId || paymentLoading) return;
    setPaymentLoading(true);
    setSimulatorError('');
    try {
      const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
        ? 'guest'
        : 'customer';
      const body = JSON.stringify({ payment_id: paymentQrData.paymentId, outcome });
      let res = await customerApiFetch(
        '/api/v1/dev/phonepe-sandbox/simulate',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
        { preferToken: primaryTokenPref },
      );
      if ((res.status === 401 || res.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
        res = await customerApiFetch(
          '/api/v1/dev/phonepe-sandbox/simulate',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
          { preferToken: 'customer' },
        );
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setSimulatorError(err.detail || err.message || 'Sandbox simulator failed.');
        setPaymentLoading(false);
        return;
      }
      const data = (await res.json()) as {
        status?: string;
        settled?: boolean;
        paymentId?: string;
        orderId?: string;
      };
      if (data.status === 'PAID' || data.settled) {
        await handleConfirmUpiPayment({
          paymentId: data.paymentId || paymentQrData.paymentId,
          orderId: data.orderId || paymentQrData.orderId,
          sessionId: paymentQrData.sessionId,
        });
      } else {
        setSimulatorError('Dummy payment was declined as simulated. Please retry UPI payment.');
        setPaymentLoading(false);
      }
    } catch {
      setSimulatorError('Network error while contacting PhonePe Sandbox Simulator.');
      setPaymentLoading(false);
    }
  };

  // PhonePe Webhook / Status Polling Listener
  useEffect(() => {
    if (!isPaymentModalOpen || !paymentQrData?.paymentId || paymentLoading) return;
    const paymentId = paymentQrData.paymentId;
    const orderId = paymentQrData.orderId;
    const sessionId = paymentQrData.sessionId;
    if (paymentId.startsWith('pay_')) return;

    let isSubscribed = true;
    const checkPaymentOnce = async () => {
      try {
        const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
          ? 'guest'
          : 'customer';
        let vRes = await customerApiFetch(
          `/api/v1/customer/payments/${encodeURIComponent(paymentId)}/verify`,
          undefined,
          { preferToken: primaryTokenPref },
        );
        if ((vRes.status === 401 || vRes.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
          vRes = await customerApiFetch(
            `/api/v1/customer/payments/${encodeURIComponent(paymentId)}/verify`,
            undefined,
            { preferToken: 'customer' },
          );
        }
        if (vRes.ok && isSubscribed) {
          const vData = await vRes.json();
          if (vData.status === 'PAID') {
            clearInterval(pollInterval);
            await handleConfirmUpiPayment({ paymentId, orderId, sessionId });
          }
        }
      } catch {}
    };

    const pollInterval = setInterval(() => void checkPaymentOnce(), 2500);
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void checkPaymentOnce();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      isSubscribed = false;
      clearInterval(pollInterval);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [isPaymentModalOpen, paymentQrData?.paymentId, paymentQrData?.orderId, paymentQrData?.sessionId, paymentLoading, handleConfirmUpiPayment]);

  if (!isPaymentModalOpen) return null;

  const handleClose = () => {
    if (paymentSuccessData) {
      void finishAndReturnToOrders(paymentSuccessData.paymentId, paymentSuccessData.totalPaise);
      return;
    }
    setIsPaymentModalOpen(false);
    setPaymentSuccessData(null);
    if (cartLines.length > 0) {
      setIsCartOpen(true);
      if (onPostponePayment) {
        onPostponePayment();
      } else {
        showToast('Payment not completed — your order was NOT sent to the kitchen. Items remain saved in your cart.');
      }
    }
  };

  const handleVerifyPhonePeManual = async () => {
    if (!paymentQrData?.paymentId) return;
    setPaymentLoading(true);
    try {
      const primaryTokenPref: 'customer' | 'guest' = loadGuestSession()?.guestSessionToken
        ? 'guest'
        : 'customer';
      let vRes = await customerApiFetch(
        `/api/v1/customer/payments/${encodeURIComponent(paymentQrData.paymentId)}/verify`,
        undefined,
        { preferToken: primaryTokenPref },
      );
      if ((vRes.status === 401 || vRes.status === 403) && loadCustomerAuth()?.accessToken && primaryTokenPref !== 'customer') {
        vRes = await customerApiFetch(
          `/api/v1/customer/payments/${encodeURIComponent(paymentQrData.paymentId)}/verify`,
          undefined,
          { preferToken: 'customer' },
        );
      }
      if (vRes.ok) {
        const vData = await vRes.json();
        if (vData.status === 'PAID') {
          await handleConfirmUpiPayment({
            paymentId: paymentQrData.paymentId,
            orderId: paymentQrData.orderId,
            sessionId: paymentQrData.sessionId,
          });
          return;
        } else {
          showToast(`Payment status is ${vData.status || 'PENDING'}. Please complete payment on PhonePe.`);
          return;
        }
      } else {
        showToast('Could not verify status yet. Your cart items are completely safe!');
      }
    } catch {
      showToast('Status check pending. If cancelled, your cart is preserved.');
    } finally {
      setPaymentLoading(false);
    }
  };

  return (
    <div className="filter-sheet-overlay" onClick={handleClose} style={{ zIndex: 130 }}>
      <div className="modal-center-card" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
          <div>
            <h3 style={{ fontSize: '1.1rem', fontWeight: 800, color: '#fff', margin: 0 }}>
              {orderType === 'TAKEAWAY'
                ? 'Takeaway Checkout'
                : orderType === 'PRE_BOOK_DINE_IN'
                ? 'Pre-Booked Table Checkout'
                : 'Settle Table Bill'}
            </h3>
            <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
              {orderType === 'TAKEAWAY'
                ? scheduledFor
                  ? `Pickup: ${new Date(scheduledFor).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                  : 'Pickup: ASAP (~25 mins)'
                : orderType === 'PRE_BOOK_DINE_IN'
                ? `Table ${allocatedTableNumbers.length > 0 ? allocatedTableNumbers.join('+') : selectedTable} · ${guestCount} Guests`
                : `Table ${selectedTable} · Live Dine-In`}
            </span>
          </div>
          <button
            onClick={handleClose}
            style={{ color: '#94a3b8', fontSize: '1.1rem', background: 'none', border: 'none', cursor: 'pointer' }}
            aria-label="Close payment modal"
          >
            ✕
          </button>
        </div>

        {/* Omnichannel Mode Reminder */}
        {orderType === 'PRE_BOOK_DINE_IN' && (
          <div
            style={{
              background: 'rgba(251, 191, 36, 0.1)',
              border: '1px solid rgba(251, 191, 36, 0.3)',
              borderRadius: '8px',
              padding: '8px 12px',
              fontSize: '0.78rem',
              color: '#fbbf24',
              fontWeight: 700,
              marginBottom: '12px',
            }}
          >
            📅 Pre-Booked Dining: Table {allocatedTableNumbers.length > 0 ? allocatedTableNumbers.join('+') : selectedTable} ({guestCount} Guests)
          </div>
        )}
        {orderType === 'TAKEAWAY' && (
          <div
            style={{
              background: 'rgba(56, 189, 248, 0.1)',
              border: '1px solid rgba(56, 189, 248, 0.3)',
              borderRadius: '8px',
              padding: '8px 12px',
              fontSize: '0.78rem',
              color: '#38bdf8',
              fontWeight: 700,
              marginBottom: '12px',
            }}
          >
            🛍️ Takeaway Counter Pickup {scheduledFor ? `· ${new Date(scheduledFor).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '· ASAP (~25 mins)'}
          </div>
        )}

        {/* ── View 1: Payment Completed Successfully ── */}
        {paymentSuccessData ? (
          <div style={{ textAlign: 'center', padding: '20px 10px' }}>
            <div style={{ fontSize: '3rem', marginBottom: '10px' }}>✅</div>
            <h3 style={{ color: '#10b981', marginBottom: '6px' }}>Payment Successful!</h3>
            <p style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '16px' }}>
              Bill of ₹{(paymentSuccessData.totalPaise / 100).toFixed(0)} paid. Order placed &amp; sent to kitchen — returning to Orders…
            </p>
            <button
              className="filter-apply-btn"
              onClick={() => finishAndReturnToOrders(paymentSuccessData.paymentId, paymentSuccessData.totalPaise)}
              style={{ width: '100%' }}
            >
              View My Orders →
            </button>
          </div>
        ) : paymentQrData ? (
          /* ── View 2: Active PhonePe Sandbox Gateway (Desktop QR / Android UPI Apps + 5m Timer + Simulator + Cash) ── */
          <div style={{ textAlign: 'center', padding: '4px 6px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {/* Top Sandbox Status & 5-Minute Countdown Timer */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                background: remainingMs <= 60_000 ? 'rgba(245, 158, 11, 0.14)' : 'rgba(95, 37, 159, 0.2)',
                border: remainingMs <= 60_000 ? '1px solid rgba(245, 158, 11, 0.45)' : '1px solid rgba(147, 51, 234, 0.4)',
                borderRadius: '10px',
                padding: '8px 12px',
              }}
            >
              <span style={{ fontSize: '0.76rem', fontWeight: 800, color: '#e9d5ff' }}>
                ⚡ PhonePe {paymentQrData.sandboxMode !== false ? 'Sandbox' : 'UPI'} · ₹{(effectiveAmountPaise / 100).toFixed(0)}
              </span>
              <span
                style={{
                  fontSize: '0.8rem',
                  fontWeight: 900,
                  fontVariantNumeric: 'tabular-nums',
                  color: remainingMs === 0 ? '#f87171' : remainingMs <= 60_000 ? '#fbbf24' : '#34d399',
                }}
              >
                {remainingMs === 0 ? '⏱️ Expired' : `⏱️ ${formatCountdownMmSs(remainingMs)}`}
              </span>
            </div>

            {remainingMs === 0 ? (
              <div
                style={{
                  background: 'rgba(239, 68, 68, 0.1)',
                  border: '1px solid rgba(239, 68, 68, 0.35)',
                  borderRadius: '12px',
                  padding: '14px',
                }}
              >
                <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#f87171', marginBottom: '6px' }}>
                  5-Minute QR Session Expired
                </div>
                <p style={{ fontSize: '0.76rem', color: '#cbd5e1', marginBottom: '12px' }}>
                  Generate a fresh UPI QR code to complete your online payment.
                </p>
                {onPaymentInitiate && (
                  <button
                    type="button"
                    onClick={() => void onPaymentInitiate()}
                    className="accordion-add-action-btn"
                    style={{ width: '100%' }}
                  >
                    🔄 Refresh Payment Session
                  </button>
                )}
              </div>
            ) : showSimulatorPanel ? (
              /* ── Interactive PhonePe Sandbox Simulator ── */
              <div
                style={{
                  background: 'rgba(15, 23, 42, 0.9)',
                  border: '1.5px solid rgba(139, 92, 246, 0.55)',
                  borderRadius: '14px',
                  padding: '16px',
                  textAlign: 'left',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontSize: '0.92rem', fontWeight: 900, color: '#c4b5fd' }}>
                      🧪 PhonePe Sandbox Simulator
                    </div>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                      Runs signed PhonePe test webhook &amp; confirms kitchen order
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowSimulatorPanel(false)}
                    style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '0.78rem', fontWeight: 700 }}
                  >
                    ← Back
                  </button>
                </div>

                <div
                  style={{
                    background: 'rgba(255,255,255,0.04)',
                    borderRadius: '10px',
                    padding: '10px 12px',
                    fontSize: '0.78rem',
                    color: '#cbd5e1',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Payee:</span>
                    <strong>DineFlow Bistro (Sandbox)</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Amount:</span>
                    <strong style={{ color: '#fbbf24' }}>₹{(effectiveAmountPaise / 100).toFixed(2)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Txn Ref:</span>
                    <span style={{ fontFamily: 'monospace', fontSize: '0.7rem' }}>
                      {(paymentQrData.merchantOrderId || paymentQrData.paymentId).slice(0, 18)}…
                    </span>
                  </div>
                </div>

                {simulatorError && (
                  <div style={{ fontSize: '0.76rem', color: '#f87171', fontWeight: 600 }}>
                    ⚠️ {simulatorError}
                  </div>
                )}

                <button
                  type="button"
                  disabled={paymentLoading}
                  onClick={() => void handleRunSandboxSimulator('COMPLETED')}
                  style={{
                    width: '100%',
                    padding: '12px',
                    borderRadius: '10px',
                    border: 'none',
                    background: 'linear-gradient(135deg, #10b981, #059669)',
                    color: '#000',
                    fontWeight: 900,
                    fontSize: '0.9rem',
                    cursor: paymentLoading ? 'not-allowed' : 'pointer',
                  }}
                >
                  {paymentLoading
                    ? 'Processing Test Payment…'
                    : `✅ Pay ₹${(effectiveAmountPaise / 100).toFixed(0)} (Simulate Success)`}
                </button>

                <button
                  type="button"
                  disabled={paymentLoading}
                  onClick={() => void handleRunSandboxSimulator('FAILED')}
                  style={{
                    width: '100%',
                    padding: '9px',
                    borderRadius: '8px',
                    border: '1px solid rgba(239, 68, 68, 0.4)',
                    background: 'rgba(239, 68, 68, 0.12)',
                    color: '#f87171',
                    fontWeight: 700,
                    fontSize: '0.8rem',
                    cursor: paymentLoading ? 'not-allowed' : 'pointer',
                  }}
                >
                  ❌ Simulate Payment Failure
                </button>
              </div>
            ) : (
              <>
                {/* ANDROID / MOBILE: Direct UPI App Redirects via Cloudflare Tunnel + Simulator + Optional QR */}
                {deviceInfo.isMobile && effectiveUpiUri && (
                  <div
                    style={{
                      background: 'rgba(56, 189, 248, 0.08)',
                      border: '1px solid rgba(56, 189, 248, 0.3)',
                      borderRadius: '12px',
                      padding: '12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#38bdf8' }}>
                      📱 Pay with Installed UPI App on Android
                    </div>
                    <a
                      href={upiLinks.genericUpi}
                      style={{
                        display: 'block',
                        width: '100%',
                        padding: '11px 14px',
                        borderRadius: '10px',
                        background: 'linear-gradient(135deg, #06b6d4, #2563eb)',
                        color: '#fff',
                        fontWeight: 800,
                        fontSize: '0.88rem',
                        textDecoration: 'none',
                      }}
                    >
                      📲 Open UPI Payment App ↗
                    </a>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px' }}>
                      <a
                        href={upiLinks.phonePe}
                        style={{
                          padding: '7px 4px',
                          borderRadius: '8px',
                          background: 'rgba(139, 92, 246, 0.2)',
                          border: '1px solid rgba(139, 92, 246, 0.45)',
                          color: '#ddd6fe',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          textDecoration: 'none',
                        }}
                      >
                        PhonePe
                      </a>
                      <a
                        href={upiLinks.googlePay}
                        style={{
                          padding: '7px 4px',
                          borderRadius: '8px',
                          background: 'rgba(16, 185, 129, 0.16)',
                          border: '1px solid rgba(16, 185, 129, 0.4)',
                          color: '#a7f3d0',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          textDecoration: 'none',
                        }}
                      >
                        GPay
                      </a>
                      <a
                        href={upiLinks.paytm}
                        style={{
                          padding: '7px 4px',
                          borderRadius: '8px',
                          background: 'rgba(56, 189, 248, 0.16)',
                          border: '1px solid rgba(56, 189, 248, 0.4)',
                          color: '#bae6fd',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          textDecoration: 'none',
                        }}
                      >
                        Paytm
                      </a>
                    </div>

                    <button
                      type="button"
                      onClick={() => setShowQrOnMobile((v) => !v)}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: '#94a3b8',
                        fontSize: '0.74rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        marginTop: '2px',
                      }}
                    >
                      {showQrOnMobile ? '▲ Hide QR Code' : '📷 Show QR Code (scan from another device)'}
                    </button>
                  </div>
                )}

                {/* DESKTOP (always visible) or MOBILE (when toggled): Scannable UPI QR Code */}
                {(!deviceInfo.isMobile || showQrOnMobile) && (
                  <div
                    style={{
                      background: '#ffffff',
                      borderRadius: '14px',
                      padding: '14px',
                      display: 'inline-flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: '8px',
                      margin: '0 auto',
                      boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
                    }}
                  >
                    <div style={{ fontSize: '0.76rem', fontWeight: 800, color: '#0f172a' }}>
                      Scan QR with PhonePe, GPay, Paytm or BHIM
                    </div>
                    {generatedQrDataUrl || paymentQrData.qrCodeUrl ? (
                      <img
                        src={generatedQrDataUrl || paymentQrData.qrCodeUrl}
                        alt="UPI Payment QR Code"
                        width={200}
                        height={200}
                        style={{ borderRadius: '8px', display: 'block' }}
                      />
                    ) : (
                      <div
                        style={{
                          width: '200px',
                          height: '200px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          textAlign: 'center',
                          padding: '12px',
                          color: '#64748b',
                          fontSize: '0.78rem',
                        }}
                      >
                        {effectiveUpiUri
                          ? 'Generating QR…'
                          : 'UPI QR unavailable from gateway. Use External PhonePe Page or retry payment.'}
                      </div>
                    )}
                    <div style={{ fontSize: '0.82rem', fontWeight: 900, color: '#0f172a' }}>
                      Amount: ₹{(effectiveAmountPaise / 100).toFixed(0)} · Valid {formatCountdownMmSs(remainingMs)}
                    </div>
                  </div>
                )}

                {/* Prominent Sandbox Simulator Trigger (Desktop & Android) */}
                {paymentQrData.sandboxMode !== false && (
                  <button
                    type="button"
                    onClick={() => setShowSimulatorPanel(true)}
                    style={{
                      width: '100%',
                      padding: '12px 16px',
                      borderRadius: '10px',
                      border: '1px solid rgba(167, 139, 250, 0.5)',
                      background: 'linear-gradient(135deg, #7c3aed 0%, #5b21b6 100%)',
                      color: '#fff',
                      fontWeight: 800,
                      fontSize: '0.9rem',
                      cursor: 'pointer',
                      boxShadow: '0 4px 16px rgba(124, 58, 237, 0.35)',
                    }}
                  >
                    🧪 Open Sandbox Payment Simulator (Test Pay)
                  </button>
                )}
              </>
            )}

            {/* Other Normal Payment Options & Status Actions */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }}>
              <button
                className="accordion-add-action-btn"
                onClick={handleVerifyPhonePeManual}
                disabled={paymentLoading}
                style={{ width: '100%', margin: 0 }}
              >
                {paymentLoading ? 'Verifying Payment…' : '✓ I’ve Paid — Verify Status'}
              </button>

              <button
                type="button"
                data-testid="switch-to-cash-disabled-btn"
                disabled
                aria-disabled="true"
                style={{
                  width: '100%',
                  padding: '10px 14px',
                  borderRadius: '8px',
                  background: 'rgba(15, 23, 42, 0.5)',
                  border: '1px dashed rgba(148, 163, 184, 0.28)',
                  color: '#64748b',
                  fontSize: '0.84rem',
                  fontWeight: 700,
                  cursor: 'not-allowed',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span>💵 Pay Cash at Counter / Pay Later</span>
                <span
                  style={{
                    fontSize: '0.68rem',
                    fontWeight: 800,
                    padding: '2px 7px',
                    borderRadius: '999px',
                    background: 'rgba(245, 158, 11, 0.14)',
                    color: '#fbbf24',
                    border: '1px solid rgba(245, 158, 11, 0.3)',
                  }}
                >
                  Coming Soon
                </span>
              </button>

              {safeGatewayRedirectUrl && (
                <details style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                  <summary style={{ cursor: 'pointer' }}>External PhonePe UAT Web Checkout</summary>
                  <a
                    href={safeGatewayRedirectUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ display: 'inline-block', marginTop: '6px', color: '#c084fc', textDecoration: 'underline' }}
                  >
                    Open External PhonePe Page ↗
                  </a>
                </details>
              )}

              <button
                type="button"
                onClick={handleClose}
                style={{
                  width: '100%',
                  padding: '9px 14px',
                  borderRadius: '8px',
                  background: 'transparent',
                  border: '1px solid rgba(255, 255, 255, 0.15)',
                  color: '#94a3b8',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                ✕ Cancel &amp; Return to Cart
              </button>
            </div>
          </div>
        ) : (
          /* ── View 3: Payment Method Selection & Bill Summary ── */
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {cartLines.length > 0 && (
              <div
                style={{
                  background: 'rgba(255,255,255,0.03)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '10px',
                  padding: '10px 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  maxHeight: '160px',
                  overflowY: 'auto',
                }}
              >
                {cartLines.map((line) => (
                  <div key={line.cartLineId} style={{ fontSize: '0.76rem', color: '#e2e8f0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
                      <span>
                        {line.quantity}× {line.item.name}
                        {line.portion === 'HALF' ? ' (Half)' : ''}
                      </span>
                      <span style={{ color: '#fbbf24' }}>
                        ₹{(
                          ((line.comboSelections && typeof line.computedUnitPricePaise === 'number'
                            ? line.computedUnitPricePaise
                            : line.item.pricePaise +
                              line.selectedModifiers.reduce((acc, m) => acc + m.pricePaise, 0)) *
                            line.quantity) /
                          100
                        ).toFixed(0)}
                      </span>
                    </div>
                    {line.comboSelections && line.comboSelections.length > 0 && (
                      <div style={{ fontSize: '0.68rem', color: '#94a3b8', paddingLeft: '8px', marginTop: '2px' }}>
                        {line.comboSelections
                          .map((c) => (c.quantity === 0 ? `Removed ${c.componentName}` : `${c.quantity}× ${c.componentName}`))
                          .join(' · ')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Integrated Bill Breakdown */}
            <DineInBillBreakdown style={{ marginBottom: '8px' }} />

            {!isGuestSignedIn && orderType !== 'TAKEAWAY' && (
              <div>
                <input
                  type="text"
                  maxLength={40}
                  aria-label="Your first name (optional — helps waiter find you)"
                  placeholder="Your first name (optional — helps waiter find you)"
                  value={guestNameInput}
                  onChange={(e) => {
                    const next = sanitizeGuestNameInput(e.target.value);
                    setGuestNameInput(next);
                    const sid = activeSessionId || loadGuestSession()?.sessionId || null;
                    saveGuestDisplayName(sid, next);
                  }}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(56, 189, 248, 0.28)',
                    color: '#f8fafc',
                    fontSize: '0.82rem',
                    outline: 'none',
                  }}
                />
              </div>
            )}

            <div
              className={`payment-option-card ${selectedPaymentMethod === 'UPI' ? 'selected' : ''}`}
              onClick={() => setSelectedPaymentMethod('UPI')}
            >
              <span style={{ fontSize: '1.4rem' }}>📱</span>
              <div>
                <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.9rem' }}>Instant UPI QR</div>
                <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>GPay, PhonePe, Paytm, BHIM</div>
              </div>
            </div>

            <button
              type="button"
              data-testid="checkout-cash-disabled-card"
              disabled
              aria-disabled="true"
              className="payment-option-card"
              style={{
                width: '100%',
                textAlign: 'left',
                opacity: 0.58,
                cursor: 'not-allowed',
                borderStyle: 'dashed',
                justifyContent: 'space-between',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <span style={{ fontSize: '1.4rem' }}>💵</span>
                <div>
                  <div style={{ fontWeight: 700, color: '#cbd5e1', fontSize: '0.9rem' }}>Pay Cash at Counter</div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Online UPI checkout only for now</div>
                </div>
              </div>
              <span
                style={{
                  fontSize: '0.68rem',
                  fontWeight: 800,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: 'rgba(245, 158, 11, 0.14)',
                  color: '#fbbf24',
                  border: '1px solid rgba(245, 158, 11, 0.3)',
                  flexShrink: 0,
                }}
              >
                Coming Soon
              </span>
            </button>

            <button
              className="accordion-add-action-btn"
              onClick={async () => {
                if (onPaymentInitiate) {
                  await onPaymentInitiate();
                } else {
                  showToast('Initiating payment gateway...');
                }
              }}
              disabled={paymentLoading}
              style={{ width: '100%', marginTop: '8px' }}
            >
              {paymentLoading ? 'Processing...' : 'Proceed to Pay'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default DineInCheckoutModal;
