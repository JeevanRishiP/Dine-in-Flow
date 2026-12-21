'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  TABLE_SERVICE_QUICK_OPTIONS,
  formatConciergeTableHeading,
  formatCustomerServiceReasonLabel,
  formatServiceCallRelativeTime,
  formatWaiterCallSummary,
  getServiceCallIcon,
  getServiceCallRecallCountdown,
  getServiceCallStatusMeta,
  partitionServiceCalls,
  toggleWaiterServiceReason,
  type CustomerServiceCallRecord,
  type WaiterCallInput,
} from '../orders/service-call-utils';

export interface TableServiceSheetProps {
  isOpen: boolean;
  onClose: () => void;
  tableLabel?: string | null;
  serviceCalls: CustomerServiceCallRecord[];
  isLoading?: boolean;
  cancellingCallId?: string | null;
  recallingCallId?: string | null;
  onSendRequest: (input: WaiterCallInput) => Promise<void> | void;
  onCancelCall: (callId: string) => Promise<void> | void;
  onRecallCall?: (callId: string) => Promise<void> | void;
}

const DUPLICATE_TAP_COOLDOWN_MS = 3500;
const MAX_NOTE_LENGTH = 160;

export function TableServiceSheet({
  isOpen,
  onClose,
  tableLabel,
  serviceCalls,
  isLoading = false,
  cancellingCallId = null,
  recallingCallId = null,
  onSendRequest,
  onCancelCall,
  onRecallCall,
}: TableServiceSheetProps) {
  const [selectedReasons, setSelectedReasons] = useState<string[]>([]);
  const [customNote, setCustomNote] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState<number>(0);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const { activeCalls, historyCalls } = useMemo(
    () => partitionServiceCalls(serviceCalls),
    [serviceCalls],
  );

  useEffect(() => {
    if (!isOpen) {
      setIsHistoryOpen(false);
      setFeedbackBanner(null);
      return;
    }
    setNowTick(Date.now());
    const interval = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [isOpen]);

  if (!isOpen) return null;

  const isCoolingDown = cooldownUntil > nowTick;
  const canSend =
    !isSending &&
    !isCoolingDown &&
    (selectedReasons.length > 0 || customNote.trim().length > 0);

  const handleSend = async () => {
    const trimmedNote = customNote.trim().slice(0, MAX_NOTE_LENGTH);
    if (selectedReasons.length === 0 && !trimmedNote) {
      setFeedbackBanner({
        tone: 'error',
        text: 'Select a quick request or add a brief note first.',
      });
      return;
    }
    if (isSending || cooldownUntil > Date.now()) return;

    const effectiveReasons = selectedReasons.length > 0 ? selectedReasons : ['ASSISTANCE'];
    const summary = formatWaiterCallSummary(effectiveReasons, trimmedNote);
    setIsSending(true);
    setFeedbackBanner(null);
    try {
      await onSendRequest({
        reasons: effectiveReasons,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        summary,
      });
      setSelectedReasons([]);
      setCustomNote('');
      setCooldownUntil(Date.now() + DUPLICATE_TAP_COOLDOWN_MS);
      setFeedbackBanner({
        tone: 'success',
        text: 'Request sent to your floor captain.',
      });
    } catch (err) {
      setFeedbackBanner({
        tone: 'error',
        text:
          err instanceof Error && err.message
            ? err.message
            : 'Could not reach floor team. Please try again.',
      });
    } finally {
      setIsSending(false);
    }
  };

  const handleCancel = async (callId: string) => {
    if (cancellingCallId === callId) return;
    setFeedbackBanner(null);
    try {
      await onCancelCall(callId);
      setFeedbackBanner({
        tone: 'success',
        text: 'Request cancelled.',
      });
    } catch (err) {
      setFeedbackBanner({
        tone: 'error',
        text:
          err instanceof Error && err.message
            ? err.message
            : 'Unable to cancel request right now.',
      });
    }
  };

  const handleRecall = async (callId: string) => {
    if (!onRecallCall || recallingCallId === callId) return;
    setFeedbackBanner(null);
    try {
      await onRecallCall(callId);
      setFeedbackBanner({
        tone: 'success',
        text: 'Staff re-notified.',
      });
    } catch (err) {
      setFeedbackBanner({
        tone: 'error',
        text:
          err instanceof Error && err.message
            ? err.message
            : 'Unable to recall staff right now.',
      });
    }
  };

  const headerTitle = formatConciergeTableHeading(tableLabel);
  const subtitleText =
    activeCalls.length > 0
      ? `${activeCalls.length} active request${activeCalls.length === 1 ? '' : 's'} · Live floor sync`
      : isLoading
        ? 'Syncing table concierge...'
        : 'Instant assistance from your dining floor team';

  return (
    <div
      className="table-service-overlay"
      data-testid="table-service-sheet-overlay"
      onClick={onClose}
    >
      <div
        className="table-service-panel"
        data-testid="table-service-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '12px',
            paddingBottom: '12px',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '1.1rem' }}>🛎️</span>
              <h3
                style={{
                  fontSize: '1.04rem',
                  fontWeight: 800,
                  color: '#f8fafc',
                  margin: 0,
                }}
              >
                {headerTitle}
              </h3>
            </div>
            <p
              style={{
                fontSize: '0.75rem',
                color: activeCalls.length > 0 ? '#fbbf24' : '#94a3b8',
                margin: '3px 0 0 0',
                fontWeight: activeCalls.length > 0 ? 600 : 500,
              }}
            >
              {subtitleText}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Table Service"
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              background: 'rgba(255, 255, 255, 0.07)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              color: '#cbd5e1',
              fontSize: '0.95rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            ✕
          </button>
        </div>

        <div
          style={{
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            paddingRight: '2px',
          }}
        >
          {/* Feedback Banner */}
          {feedbackBanner && (
            <div
              style={{
                padding: '8px 12px',
                borderRadius: '10px',
                fontSize: '0.78rem',
                fontWeight: 700,
                background:
                  feedbackBanner.tone === 'success'
                    ? 'rgba(16, 185, 129, 0.14)'
                    : 'rgba(244, 63, 94, 0.14)',
                border:
                  feedbackBanner.tone === 'success'
                    ? '1px solid rgba(16, 185, 129, 0.35)'
                    : '1px solid rgba(244, 63, 94, 0.35)',
                color: feedbackBanner.tone === 'success' ? '#34d399' : '#fda4af',
              }}
            >
              {feedbackBanner.text}
            </div>
          )}

          {/* Active Requests Section */}
          {activeCalls.length > 0 && (
            <section
              data-testid="active-service-calls-section"
              style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
            >
              <div
                style={{
                  fontSize: '0.72rem',
                  fontWeight: 800,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  color: '#fbbf24',
                }}
              >
                Active Requests ({activeCalls.length})
              </div>
              {activeCalls.map((call) => {
                const statusMeta = getServiceCallStatusMeta(call.status, call.acknowledgedByName);
                const statusLabel =
                  call.status.toUpperCase() === 'PENDING' || call.status.toUpperCase() === 'OPEN'
                    ? '⏳ Waiting for staff'
                    : statusMeta.label;
                const recallInfo = getServiceCallRecallCountdown(call.canRecallAt, nowTick);
                const reasonList =
                  call.reasons && call.reasons.length > 0 ? call.reasons : [call.reason];
                const isCancelling = cancellingCallId === call.id;
                const isRecalling = recallingCallId === call.id;
                const noteText = call.note ?? call.message;
                const badgeStyle =
                  statusMeta.tone === 'emerald'
                    ? {
                        background: 'rgba(16, 185, 129, 0.16)',
                        color: '#34d399',
                        border: '1px solid rgba(16, 185, 129, 0.35)',
                      }
                    : {
                        background: 'rgba(245, 158, 11, 0.16)',
                        color: '#fbbf24',
                        border: '1px solid rgba(245, 158, 11, 0.35)',
                      };
                return (
                  <div
                    key={call.id}
                    data-testid={`active-service-call-${call.id}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                      padding: '11px 12px',
                      borderRadius: '12px',
                      background: 'rgba(255, 255, 255, 0.04)',
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px' }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1, minWidth: 0 }}>
                        <span style={{ fontSize: '1.15rem', lineHeight: 1.2 }}>
                          {getServiceCallIcon(formatCustomerServiceReasonLabel(call.reason))}
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                            {reasonList.map((r) => (
                              <span
                                key={r}
                                style={{
                                  fontSize: '0.78rem',
                                  fontWeight: 700,
                                  color: '#f8fafc',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  background: 'rgba(255, 255, 255, 0.07)',
                                  border: '1px solid rgba(255, 255, 255, 0.12)',
                                }}
                              >
                                {formatCustomerServiceReasonLabel(r)}
                              </span>
                            ))}
                          </div>
                          {noteText && (
                            <div style={{ fontSize: '0.75rem', color: '#cbd5e1', marginTop: '4px' }}>
                              “{noteText}”
                            </div>
                          )}
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              marginTop: '6px',
                              flexWrap: 'wrap',
                            }}
                          >
                            <span
                              style={{
                                ...badgeStyle,
                                fontSize: '0.68rem',
                                fontWeight: 700,
                                padding: '2px 8px',
                                borderRadius: '999px',
                              }}
                            >
                              {statusLabel}
                            </span>
                            {(call.recallCount ?? 0) > 0 && (
                              <span
                                style={{
                                  fontSize: '0.67rem',
                                  fontWeight: 700,
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  background: 'rgba(249, 115, 22, 0.18)',
                                  color: '#fdba74',
                                  border: '1px solid rgba(249, 115, 22, 0.4)',
                                }}
                              >
                                ⚡ Staff re-notified (Recall #{call.recallCount})
                              </span>
                            )}
                            <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                              {formatServiceCallRelativeTime(call.createdAt, nowTick)}
                            </span>
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid={`cancel-service-call-${call.id}`}
                        disabled={isCancelling}
                        onClick={() => void handleCancel(call.id)}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '8px',
                          background: 'rgba(244, 63, 94, 0.14)',
                          border: '1px solid rgba(244, 63, 94, 0.32)',
                          color: '#fda4af',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          cursor: isCancelling ? 'wait' : 'pointer',
                          flexShrink: 0,
                        }}
                      >
                        {isCancelling ? 'Cancelling...' : 'Cancel'}
                      </button>
                    </div>

                    {onRecallCall && (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                        {recallInfo.canRecall ? (
                          <button
                            type="button"
                            data-testid={`recall-service-call-${call.id}`}
                            disabled={isRecalling}
                            onClick={() => void handleRecall(call.id)}
                            style={{
                              width: '100%',
                              padding: '7px 12px',
                              borderRadius: '8px',
                              background: 'rgba(245, 158, 11, 0.18)',
                              border: '1px solid rgba(245, 158, 11, 0.45)',
                              color: '#fde68a',
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              cursor: isRecalling ? 'wait' : 'pointer',
                            }}
                          >
                            {isRecalling ? 'Re-notifying Staff...' : '🔔 Recall Staff'}
                          </button>
                        ) : (
                          <span
                            data-testid={`recall-countdown-${call.id}`}
                            style={{ fontSize: '0.7rem', color: '#94a3b8' }}
                          >
                            Recall available in {recallInfo.formattedCountdown}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          )}

          {/* Quick Requests Grid */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div
              style={{
                fontSize: '0.72rem',
                fontWeight: 800,
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                color: '#94a3b8',
              }}
            >
              Quick Requests
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: '8px',
              }}
            >
              {TABLE_SERVICE_QUICK_OPTIONS.map((opt, idx) => {
                const isSelected = selectedReasons.includes(opt.id);
                const isLastOdd =
                  TABLE_SERVICE_QUICK_OPTIONS.length % 2 === 1 &&
                  idx === TABLE_SERVICE_QUICK_OPTIONS.length - 1;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() =>
                      setSelectedReasons((prev) => toggleWaiterServiceReason(prev, opt.id))
                    }
                    style={{
                      ...(isLastOdd ? { gridColumn: '1 / -1' } : {}),
                      padding: '11px 12px',
                      borderRadius: '12px',
                      background: isSelected
                        ? 'rgba(245, 158, 11, 0.18)'
                        : 'rgba(255, 255, 255, 0.04)',
                      border: isSelected
                        ? '1.5px solid rgba(245, 158, 11, 0.7)'
                        : '1px solid rgba(255, 255, 255, 0.1)',
                      color: isSelected ? '#fde68a' : '#f8fafc',
                      fontSize: '0.82rem',
                      fontWeight: isSelected ? 800 : 600,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '7px',
                      cursor: 'pointer',
                    }}
                  >
                    <span>{opt.icon}</span>
                    <span>{opt.label}</span>
                    {isSelected && <span style={{ fontSize: '0.75rem', color: '#fbbf24' }}>✓</span>}
                  </button>
                );
              })}
            </div>

            {/* Optional Custom Note */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <label
                  htmlFor="table-service-custom-note"
                  style={{ fontSize: '0.72rem', fontWeight: 700, color: '#cbd5e1' }}
                >
                  Short Note (optional)
                </label>
                <span style={{ fontSize: '0.68rem', color: '#64748b' }}>
                  {customNote.length}/{MAX_NOTE_LENGTH}
                </span>
              </div>
              <input
                id="table-service-custom-note"
                data-testid="table-service-note-input"
                type="text"
                maxLength={MAX_NOTE_LENGTH}
                placeholder="e.g. Warm water, extra spoon, baby chair..."
                value={customNote}
                onChange={(e) => setCustomNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSend) {
                    void handleSend();
                  }
                }}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'rgba(0, 0, 0, 0.35)',
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  color: '#f8fafc',
                  fontSize: '0.82rem',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            {/* Send Request Button */}
            <button
              type="button"
              data-testid="table-service-send-btn"
              disabled={!canSend}
              onClick={() => void handleSend()}
              style={{
                width: '100%',
                padding: '12px 16px',
                borderRadius: '12px',
                border: 'none',
                background: canSend
                  ? 'linear-gradient(135deg, #f59e0b, #ea580c)'
                  : 'rgba(255, 255, 255, 0.08)',
                color: canSend ? '#000' : '#64748b',
                fontSize: '0.88rem',
                fontWeight: 800,
                cursor: canSend ? 'pointer' : 'not-allowed',
                boxShadow: canSend ? '0 8px 20px rgba(245, 158, 11, 0.28)' : 'none',
              }}
            >
              {isSending
                ? 'Sending Request...'
                : isCoolingDown
                  ? '✓ Request Sent'
                  : '🔔 Send Request'}
            </button>
          </section>

          {/* Collapsed Request History Dropdown */}
          <section
            style={{
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
              paddingTop: '10px',
            }}
          >
            <button
              type="button"
              data-testid="request-history-toggle"
              aria-expanded={isHistoryOpen}
              onClick={() => setIsHistoryOpen((prev) => !prev)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 10px',
                borderRadius: '10px',
                background: 'rgba(255, 255, 255, 0.03)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                color: '#cbd5e1',
                fontSize: '0.8rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              <span>Request History ({historyCalls.length})</span>
              <span style={{ fontSize: '0.85rem', color: '#94a3b8' }}>
                {isHistoryOpen ? '▴' : '▾'}
              </span>
            </button>

            {isHistoryOpen && (
              <div
                data-testid="request-history-list"
                style={{
                  marginTop: '8px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                {historyCalls.length === 0 ? (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: '10px',
                      background: 'rgba(255, 255, 255, 0.02)',
                      fontSize: '0.75rem',
                      color: '#64748b',
                      textAlign: 'center',
                    }}
                  >
                    No completed or cancelled requests in this session yet.
                  </div>
                ) : (
                  historyCalls.map((call) => {
                    const statusMeta = getServiceCallStatusMeta(call.status);
                    const pillStyle =
                      statusMeta.tone === 'emerald'
                        ? {
                            background: 'rgba(16, 185, 129, 0.14)',
                            color: '#34d399',
                            border: '1px solid rgba(16, 185, 129, 0.28)',
                          }
                        : {
                            background: 'rgba(148, 163, 184, 0.12)',
                            color: '#94a3b8',
                            border: '1px solid rgba(148, 163, 184, 0.25)',
                          };
                    return (
                      <div
                        key={call.id}
                        data-testid={`history-service-call-${call.id}`}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          padding: '9px 10px',
                          borderRadius: '10px',
                          background: 'rgba(255, 255, 255, 0.025)',
                          border: '1px solid rgba(255, 255, 255, 0.07)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                          <span style={{ fontSize: '0.95rem' }}>
                            {getServiceCallIcon(formatCustomerServiceReasonLabel(call.reason))}
                          </span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: '0.8rem',
                                fontWeight: 600,
                                color: '#e2e8f0',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {(call.reasons && call.reasons.length > 0 ? call.reasons : [call.reason])
                                .map(formatCustomerServiceReasonLabel)
                                .join(', ')}
                            </div>
                            {(call.note ?? call.message) && (
                              <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                                “{call.note ?? call.message}”
                              </div>
                            )}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                          <span style={{ fontSize: '0.68rem', color: '#64748b' }}>
                            {formatServiceCallRelativeTime(call.createdAt, nowTick)}
                          </span>
                          <span
                            style={{
                              ...pillStyle,
                              fontSize: '0.66rem',
                              fontWeight: 700,
                              padding: '2px 7px',
                              borderRadius: '999px',
                            }}
                          >
                            {statusMeta.label}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
export default TableServiceSheet;
