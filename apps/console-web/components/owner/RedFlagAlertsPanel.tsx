'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import { FeatureKey } from '@dineflow/contracts';
import { consoleAuthFetch, getConsoleAuthState } from '../../app/lib/auth-client';
import { useEntitlements } from '../../app/lib/entitlements';
import {
  buildRedFlagEmptyMessage,
  filterRedFlagAlerts,
  formatAlertCategoryLabel,
  formatCurrencyPaise,
  formatPrepDuration,
  formatSlaCompliance,
  type AlertStatusFilter,
  type AlertWindow,
  type RedFlagAlertItem,
  type RedFlagFeedResponse,
} from './red-flag-utils';

export interface RedFlagAlertsPanelProps {
  outletId: string;
  outletName?: string;
  onToast?: (msg: string) => void;
  onSummaryChange?: (summary: { openCriticalCount: number; openWarningCount: number }) => void;
  refreshTrigger?: number;
}

export function RedFlagAlertsPanel({
  outletId,
  outletName,
  onToast,
  onSummaryChange,
  refreshTrigger = 0,
}: RedFlagAlertsPanelProps) {
  const { loaded: entitlementsLoaded, hasFeature } = useEntitlements(Boolean(outletId));
  const featureEnabled = hasFeature(FeatureKey.OWNER_RED_FLAG_ALERTS);

  const [windowMode, setWindowMode] = useState<AlertWindow>('SHIFT');
  const [statusFilter, setStatusFilter] = useState<AlertStatusFilter>('OPEN');
  const [feed, setFeed] = useState<RedFlagFeedResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [mutatingKey, setMutatingKey] = useState<string | null>(null);

  const socketRef = useRef<Socket | null>(null);

  const fetchFeed = useCallback(async () => {
    if (!outletId || !entitlementsLoaded || !featureEnabled) {
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const includeResolved = statusFilter === 'ALL' ? 'true' : 'false';
      const qs = new URLSearchParams({
        outlet_id: outletId,
        window: windowMode,
        include_resolved: includeResolved,
      });
      const res = await consoleAuthFetch(`/api/v1/console/alerts/red-flags?${qs.toString()}`);
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setErrorMsg(body?.detail || body?.message || `Unable to load red-flag alerts (HTTP ${res.status})`);
        return;
      }
      const data = (await res.json()) as RedFlagFeedResponse;
      setFeed(data);
      if (onSummaryChange && data?.summary) {
        onSummaryChange({
          openCriticalCount: data.summary.openCriticalCount,
          openWarningCount: data.summary.openWarningCount,
        });
      }
    } catch {
      setErrorMsg('Network error loading red-flag alerts.');
    } finally {
      setLoading(false);
    }
  }, [outletId, entitlementsLoaded, featureEnabled, windowMode, statusFilter, onSummaryChange]);

  useEffect(() => {
    if (!entitlementsLoaded || !featureEnabled) {
      setFeed(null);
      if (onSummaryChange) {
        onSummaryChange({ openCriticalCount: 0, openWarningCount: 0 });
      }
      return;
    }
    void fetchFeed();
  }, [entitlementsLoaded, featureEnabled, fetchFeed, refreshTrigger, onSummaryChange]);

  // Lightweight 60s refresh + real-time WebSocket refresh on void/KOT/table events
  useEffect(() => {
    if (!outletId || !entitlementsLoaded || !featureEnabled) return;

    const timer = setInterval(() => {
      void fetchFeed();
    }, 60_000);

    const auth = getConsoleAuthState();
    const token = auth?.accessToken;
    if (!token || typeof window === 'undefined') {
      return () => clearInterval(timer);
    }

    const wsBase = (() => {
      if (process.env['NEXT_PUBLIC_WS_URL']) return process.env['NEXT_PUBLIC_WS_URL'];
      if (process.env['NEXT_PUBLIC_API_URL']) return process.env['NEXT_PUBLIC_API_URL'];
      const port = window.location.port === '3004' ? '3000' : window.location.port;
      return `${window.location.protocol}//${window.location.hostname}:${port || '3000'}`;
    })();

    const socket = io(`${wsBase}/kds`, {
      transports: ['websocket'],
      auth: { token },
      reconnection: true,
    });
    socketRef.current = socket;

    const handleRelevantEvent = () => {
      void fetchFeed();
    };

    socket.on('order:event', (msg: { eventType?: string; outlet_id?: string }) => {
      if (msg?.outlet_id && msg.outlet_id !== outletId) return;
      if (
        msg?.eventType === 'kds.item_voided' ||
        msg?.eventType === 'kds.item_fired' ||
        msg?.eventType === 'kds.item_recalled' ||
        msg?.eventType === 'table.state_changed' ||
        msg?.eventType === 'table.transferred' ||
        msg?.eventType === 'table.merged'
      ) {
        void fetchFeed();
      }
    });
    socket.on('kds.item_voided', handleRelevantEvent);
    socket.on('kds.item_fired', handleRelevantEvent);
    socket.on('table.state_changed', handleRelevantEvent);

    return () => {
      clearInterval(timer);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [outletId, entitlementsLoaded, featureEnabled, fetchFeed]);

  const handleAcknowledge = async (
    alert: RedFlagAlertItem,
    nextStatus: 'ACKNOWLEDGED' | 'RESOLVED',
  ) => {
    if (!outletId || mutatingKey) return;
    setMutatingKey(alert.alertKey);
    try {
      const notes = noteDrafts[alert.alertKey]?.trim();
      const res = await consoleAuthFetch('/api/v1/console/alerts/red-flags/acknowledge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outletId,
          alertKey: alert.alertKey,
          alertType: alert.alertType,
          severity: alert.severity,
          status: nextStatus,
          ...(notes ? { notes } : {}),
          snapshot: {
            tableNumber: alert.tableNumber,
            orderDisplayId: alert.orderDisplayId,
            dishName: alert.dishName,
            valuePaise: alert.valuePaise,
            elapsedMinutes: alert.elapsedMinutes,
          },
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        const msg = err?.detail || err?.message || `Action failed (HTTP ${res.status})`;
        if (onToast) onToast(`⚠️ ${msg}`);
        return;
      }
      if (onToast) {
        onToast(
          nextStatus === 'RESOLVED'
            ? `✓ Resolved alert: ${alert.title}`
            : `✓ Acknowledged alert: ${alert.title}`,
        );
      }
      setNoteDrafts((prev) => {
        const copy = { ...prev };
        delete copy[alert.alertKey];
        return copy;
      });
      await fetchFeed();
    } catch {
      if (onToast) onToast('⚠️ Network error updating alert state.');
    } finally {
      setMutatingKey(null);
    }
  };

  const visibleAlerts = useMemo(() => {
    if (!feed) return [];
    return filterRedFlagAlerts(feed.alerts, statusFilter);
  }, [feed, statusFilter]);

  if (entitlementsLoaded && !featureEnabled) {
    return (
      <div
        className="glass-card"
        style={{
          padding: '18px 20px',
          marginBottom: '22px',
          border: '1px solid rgba(245, 158, 11, 0.35)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h3 style={{ fontSize: '1.02rem', fontWeight: 800, marginBottom: '4px' }}>
            🚨 Operational Red-Flag &amp; Anti-Leakage Alerts
          </h3>
          <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', margin: 0 }}>
            Real-time unstarted KOTs, prep SLA breaches, post-fire void spikes, and unclosed bill monitoring.
            Upgrade your subscription plan to unlock <code>OWNER_RED_FLAG_ALERTS</code>.
          </p>
        </div>
        <span
          className="pill-badge"
          style={{ background: 'rgba(245, 158, 11, 0.16)', color: '#fbbf24' }}
        >
          🔒 Plan Feature Required
        </span>
      </div>
    );
  }

  const summary = feed?.summary;

  return (
    <section
      aria-label="Operational Red-Flag Alerts"
      className="glass-card"
      style={{
        padding: '20px',
        marginBottom: '24px',
        border:
          (summary?.openCriticalCount ?? 0) > 0
            ? '1px solid rgba(239, 68, 68, 0.45)'
            : '1px solid rgba(255, 255, 255, 0.1)',
      }}
    >
      {/* Header & Controls */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '14px',
          flexWrap: 'wrap',
          marginBottom: '16px',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3 style={{ fontSize: '1.12rem', fontWeight: 900, margin: 0 }}>
              🚨 Operational Red-Flags &amp; Shift SLA
            </h3>
            {outletName && (
              <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 600 }}>
                {outletName}
              </span>
            )}
          </div>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '4px 0 0 0' }}>
            Live PostgreSQL anti-leakage monitor — owner &amp; manager visibility only
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {/* Status Filter Pills */}
          <div
            style={{
              display: 'inline-flex',
              background: 'rgba(15, 23, 42, 0.7)',
              borderRadius: '8px',
              padding: '3px',
              border: '1px solid rgba(255,255,255,0.08)',
            }}
          >
            {(
              [
                { id: 'OPEN', label: 'Open' },
                { id: 'ACKNOWLEDGED', label: 'Acknowledged' },
                { id: 'ALL', label: 'All / Resolved' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                style={{
                  padding: '5px 10px',
                  borderRadius: '6px',
                  fontSize: '0.76rem',
                  fontWeight: 800,
                  border: 'none',
                  cursor: 'pointer',
                  background: statusFilter === tab.id ? 'var(--accent-cyan, #06b6d4)' : 'transparent',
                  color: statusFilter === tab.id ? '#000' : 'var(--text-secondary, #94a3b8)',
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Window Selector */}
          <select
            aria-label="Red-Flag Time Window"
            value={windowMode}
            onChange={(e) => setWindowMode(e.target.value as AlertWindow)}
            className="form-input"
            style={{ width: 'auto', padding: '6px 10px', fontSize: '0.78rem', fontWeight: 700 }}
          >
            <option value="SHIFT">Last 12h Shift</option>
            <option value="TODAY">Today</option>
            <option value="WEEK">Last 7 Days</option>
          </select>

          <button
            type="button"
            disabled={loading}
            onClick={() => fetchFeed()}
            className="btn-secondary"
            style={{ padding: '6px 12px', fontSize: '0.78rem', fontWeight: 700 }}
          >
            {loading ? 'Refreshing...' : '↻ Refresh'}
          </button>
        </div>
      </div>

      {/* Shift Summary Strip */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))',
          gap: '12px',
          marginBottom: '14px',
        }}
      >
        <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.55)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#94a3b8' }}>
            ACTIVE RED-FLAGS
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'baseline', marginTop: '6px' }}>
            <span style={{ fontSize: '1.25rem', fontWeight: 900, color: '#f87171' }}>
              {summary ? summary.openCriticalCount : '—'}
            </span>
            <span style={{ fontSize: '0.72rem', color: '#fca5a5', fontWeight: 700 }}>Critical</span>
            <span style={{ fontSize: '1.1rem', fontWeight: 800, color: '#fbbf24', marginLeft: '6px' }}>
              {summary ? summary.openWarningCount : '—'}
            </span>
            <span style={{ fontSize: '0.72rem', color: '#fde68a', fontWeight: 700 }}>Warning</span>
          </div>
        </div>

        <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.55)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#94a3b8' }}>
            POST-FIRE VOID VALUE
          </div>
          <div style={{ fontSize: '1.25rem', fontWeight: 900, color: '#fb923c', marginTop: '6px' }}>
            {summary ? formatCurrencyPaise(summary.postFireVoidValuePaise) : '—'}
          </div>
          <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
            {summary
              ? `${summary.postFireVoidCount} post-fire · ${summary.totalVoidCount} total void${summary.totalVoidCount === 1 ? '' : 's'}`
              : '—'}
          </div>
        </div>

        <div
          style={{
            padding: '12px 14px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.55)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#94a3b8' }}>
            PREP SLA COMPLIANCE
          </div>
          <div style={{ fontSize: '1.25rem', fontWeight: 900, color: '#34d399', marginTop: '6px' }}>
            {summary ? formatSlaCompliance(summary.overallSlaCompliancePct) : '—'}
          </div>
          <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
            {summary
              ? `${summary.completedDishCount} completed dish${summary.completedDishCount === 1 ? '' : 'es'}`
              : '—'}
          </div>
        </div>
      </div>

      {/* Avg Prep Time by DB Station Chips */}
      {summary && summary.stationMetrics.length > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            marginBottom: '16px',
            padding: '8px 12px',
            borderRadius: '8px',
            background: 'rgba(255, 255, 255, 0.03)',
            border: '1px solid rgba(255, 255, 255, 0.06)',
          }}
        >
          <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#94a3b8' }}>
            🍳 Avg Prep by Station:
          </span>
          {summary.stationMetrics.map((m) => (
            <span
              key={m.stationId ?? 'unassigned'}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '0.75rem',
                fontWeight: 700,
                background: `${m.stationColor}18`,
                border: `1px solid ${m.stationColor}45`,
                color: '#f8fafc',
              }}
            >
              <span
                style={{
                  width: '8px',
                  height: '8px',
                  borderRadius: '999px',
                  background: m.stationColor,
                }}
              />
              <span>{m.stationName}:</span>
              <strong style={{ color: m.stationColor }}>
                {formatPrepDuration(m.avgPrepMinutes)}
              </strong>
              <span style={{ color: '#94a3b8' }}>
                ({formatSlaCompliance(m.slaCompliancePct)})
              </span>
            </span>
          ))}
        </div>
      )}

      {errorMsg && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            background: 'rgba(239, 68, 68, 0.14)',
            border: '1px solid rgba(239, 68, 68, 0.4)',
            color: '#fca5a5',
            fontSize: '0.82rem',
            fontWeight: 700,
            marginBottom: '12px',
          }}
        >
          ⚠️ {errorMsg}
        </div>
      )}

      {/* Alerts Feed */}
      {loading && !feed ? (
        <div style={{ padding: '24px 0', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
          Evaluating live kitchen &amp; floor red-flags...
        </div>
      ) : visibleAlerts.length === 0 ? (
        <div
          style={{
            padding: '22px 16px',
            borderRadius: '10px',
            border: '1px dashed rgba(16, 185, 129, 0.3)',
            background: 'rgba(16, 185, 129, 0.06)',
            textAlign: 'center',
            color: '#6ee7b7',
            fontSize: '0.86rem',
            fontWeight: 700,
          }}
        >
          ✅ {buildRedFlagEmptyMessage(statusFilter)}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {visibleAlerts.map((alert) => {
            const isExpanded = expandedKey === alert.alertKey;
            const isCrit = alert.severity === 'CRITICAL';
            const isBusy = mutatingKey === alert.alertKey;
            return (
              <div
                key={alert.alertKey}
                style={{
                  borderRadius: '10px',
                  background: isCrit ? 'rgba(239, 68, 68, 0.08)' : 'rgba(245, 158, 11, 0.07)',
                  border: isCrit
                    ? '1px solid rgba(239, 68, 68, 0.35)'
                    : '1px solid rgba(245, 158, 11, 0.35)',
                  padding: '12px 14px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: '12px',
                    flexWrap: 'wrap',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setExpandedKey(isExpanded ? null : alert.alertKey)}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      textAlign: 'left',
                      cursor: 'pointer',
                      flex: 1,
                      minWidth: '240px',
                      color: 'inherit',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span
                        style={{
                          padding: '2px 7px',
                          borderRadius: '4px',
                          fontSize: '0.68rem',
                          fontWeight: 900,
                          background: isCrit ? '#ef4444' : '#f59e0b',
                          color: isCrit ? '#fff' : '#000',
                        }}
                      >
                        {alert.severity}
                      </span>
                      <span
                        style={{
                          padding: '2px 7px',
                          borderRadius: '4px',
                          fontSize: '0.7rem',
                          fontWeight: 800,
                          background: 'rgba(255, 255, 255, 0.08)',
                          color: '#e2e8f0',
                        }}
                      >
                        {formatAlertCategoryLabel(alert.alertType)}
                      </span>
                      {alert.status !== 'OPEN' && (
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: '4px',
                            fontSize: '0.68rem',
                            fontWeight: 800,
                            background: 'rgba(16, 185, 129, 0.16)',
                            color: '#34d399',
                          }}
                        >
                          {alert.status}
                        </span>
                      )}
                      {alert.elapsedMinutes !== null && (
                        <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#fca5a5' }}>
                          ⏱️ {alert.elapsedMinutes}m
                        </span>
                      )}
                      {alert.valuePaise !== null && (
                        <span style={{ fontSize: '0.76rem', fontWeight: 900, color: '#fb923c' }}>
                          {formatCurrencyPaise(alert.valuePaise)}
                        </span>
                      )}
                      <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                        {isExpanded ? '▾ Hide details' : '▸ Inspect drilldown'}
                      </span>
                    </div>

                    <div style={{ fontWeight: 800, fontSize: '0.92rem', color: '#f8fafc', marginTop: '5px' }}>
                      {alert.title}
                    </div>
                    <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '2px' }}>
                      {alert.summary}
                    </div>
                  </button>

                  {alert.status !== 'RESOLVED' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <input
                        type="text"
                        placeholder="Add note (optional)..."
                        value={noteDrafts[alert.alertKey] ?? ''}
                        onChange={(e) =>
                          setNoteDrafts((prev) => ({ ...prev, [alert.alertKey]: e.target.value }))
                        }
                        className="form-input"
                        style={{ width: '165px', padding: '5px 9px', fontSize: '0.76rem' }}
                      />
                      {alert.status === 'OPEN' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleAcknowledge(alert, 'ACKNOWLEDGED')}
                          className="btn-secondary"
                          style={{ padding: '6px 10px', fontSize: '0.76rem', fontWeight: 700 }}
                        >
                          {isBusy ? '...' : 'Acknowledge'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleAcknowledge(alert, 'RESOLVED')}
                        style={{
                          padding: '6px 10px',
                          borderRadius: '6px',
                          border: 'none',
                          background: '#10b981',
                          color: '#000',
                          fontWeight: 800,
                          fontSize: '0.76rem',
                          cursor: isBusy ? 'not-allowed' : 'pointer',
                        }}
                      >
                        {isBusy ? '...' : 'Resolve'}
                      </button>
                    </div>
                  )}
                </div>

                {/* Click-to-Inspect Drilldown Panel */}
                {isExpanded && (
                  <div
                    style={{
                      marginTop: '10px',
                      paddingTop: '10px',
                      borderTop: '1px solid rgba(255, 255, 255, 0.1)',
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
                      gap: '8px',
                      fontSize: '0.78rem',
                    }}
                  >
                    <div>
                      <span style={{ color: '#94a3b8' }}>Table: </span>
                      <strong style={{ color: '#f8fafc' }}>{alert.tableNumber || '—'}</strong>
                    </div>
                    <div>
                      <span style={{ color: '#94a3b8' }}>Order ID: </span>
                      <strong style={{ color: '#fbbf24', fontFamily: 'monospace' }}>
                        {alert.orderDisplayId || '—'}
                      </strong>
                    </div>
                    <div>
                      <span style={{ color: '#94a3b8' }}>Dish &amp; Station: </span>
                      <strong style={{ color: '#f8fafc' }}>
                        {alert.dishName || '—'}
                        {alert.stationName ? ` (${alert.stationName})` : ''}
                      </strong>
                    </div>
                    <div>
                      <span style={{ color: '#94a3b8' }}>Staff Actor: </span>
                      <strong style={{ color: '#f8fafc' }}>{alert.actorStaffName || '—'}</strong>
                    </div>
                    {alert.voidReason && (
                      <div style={{ gridColumn: '1 / -1' }}>
                        <span style={{ color: '#94a3b8' }}>Void Reason: </span>
                        <strong style={{ color: '#fca5a5' }}>{alert.voidReason}</strong>
                      </div>
                    )}
                    {alert.acknowledgedByName && (
                      <div style={{ gridColumn: '1 / -1' }}>
                        <span style={{ color: '#94a3b8' }}>Last Action ({alert.status}): </span>
                        <strong style={{ color: '#34d399' }}>{alert.acknowledgedByName}</strong>
                        {alert.acknowledgementNotes ? ` — "${alert.acknowledgementNotes}"` : ''}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
export default RedFlagAlertsPanel;
