'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { FeatureKey } from '@dineflow/contracts';
import {
  consoleAuthFetch,
  getConsoleAuthState,
  ensureValidConsoleSession,
  startConsoleSessionKeepAlive,
  logoutStaffRemote,
  type StaffSessionUser,
} from '../lib/auth-client';
import {
  ALL_FEATURE_KEYS,
  FEATURE_DISPLAY_META,
  formatMonthlyPricePaise,
  isPlatformAdminRole,
  type ConsoleEntitlements,
} from '../lib/entitlements-utils';

interface PlatformPlanRecord {
  id: string;
  code: string;
  name: string;
  monthlyPricePaise: number;
  maxOutlets: number;
  maxTablesPerOutlet: number;
  maxStaffUsers: number;
  features: Record<FeatureKey, boolean>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

interface OrganizationEntitlementRow extends ConsoleEntitlements {
  orgName: string;
  orgSlug: string;
  orgIsActive: boolean;
  usage: {
    outlets: number;
    tables: number;
    staffUsers: number;
  };
}

export default function PlatformEntitlementsPage() {
  const [hasMounted, setHasMounted] = useState(false);
  const [user, setUser] = useState<StaffSessionUser | null>(null);
  const [activeTab, setActiveTab] = useState<'ORGS' | 'PLANS'>('ORGS');
  const [plans, setPlans] = useState<PlatformPlanRecord[]>([]);
  const [orgs, setOrgs] = useState<OrganizationEntitlementRow[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [savingOrgId, setSavingOrgId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // New / Edit Plan form state
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [planCode, setPlanCode] = useState('');
  const [planName, setPlanName] = useState('');
  const [planPriceRupees, setPlanPriceRupees] = useState('0');
  const [planMaxOutlets, setPlanMaxOutlets] = useState('1');
  const [planMaxTables, setPlanMaxTables] = useState('20');
  const [planMaxStaff, setPlanMaxStaff] = useState('10');
  const [planFeatures, setPlanFeatures] = useState<Record<FeatureKey, boolean>>(() => {
    const init = {} as Record<FeatureKey, boolean>;
    for (const key of ALL_FEATURE_KEYS) init[key] = false;
    return init;
  });

  // Per-org quota override form inputs
  const [quotaOutletsInput, setQuotaOutletsInput] = useState('');
  const [quotaTablesInput, setQuotaTablesInput] = useState('');
  const [quotaStaffInput, setQuotaStaffInput] = useState('');

  useEffect(() => {
    const auth = getConsoleAuthState();
    if (auth) {
      setUser(auth.user);
    } else {
      setUser(null);
    }
    setHasMounted(true);

    if (!auth) return;

    const stopKeepAlive = startConsoleSessionKeepAlive(() => {
      setUser(null);
    });

    void ensureValidConsoleSession().then((valid) => {
      if (!valid) {
        setUser(null);
      } else {
        setUser(valid.user);
      }
    });

    return () => {
      stopKeepAlive();
    };
  }, []);

  const isAuthorized = Boolean(user && isPlatformAdminRole(user.role));

  const loadPlatformData = async () => {
    if (!isAuthorized) return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const [plansRes, orgsRes] = await Promise.all([
        consoleAuthFetch('/api/v1/platform/plans'),
        consoleAuthFetch('/api/v1/platform/organizations/entitlements'),
      ]);

      if (!plansRes.ok || !orgsRes.ok) {
        const failed = !plansRes.ok ? plansRes : orgsRes;
        const body = await failed.json().catch(() => null);
        setErrorMessage(
          body?.detail || body?.message || `Access denied (HTTP ${failed.status})`,
        );
        setLoading(false);
        return;
      }

      const [plansData, orgsData] = (await Promise.all([
        plansRes.json(),
        orgsRes.json(),
      ])) as [PlatformPlanRecord[], OrganizationEntitlementRow[]];

      setPlans(Array.isArray(plansData) ? plansData : []);
      const safeOrgs = Array.isArray(orgsData) ? orgsData : [];
      setOrgs(safeOrgs);

      setSelectedOrgId((prev) => {
        if (prev && safeOrgs.some((o) => o.orgId === prev)) return prev;
        return safeOrgs[0]?.orgId ?? '';
      });
    } catch {
      setErrorMessage('Failed to fetch platform entitlements from server.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (hasMounted && isAuthorized) {
      void loadPlatformData();
    }
  }, [hasMounted, isAuthorized]);

  const selectedOrg = orgs.find((o) => o.orgId === selectedOrgId) ?? orgs[0] ?? null;

  useEffect(() => {
    if (!selectedOrg) return;
    setQuotaOutletsInput(
      selectedOrg.quotas.overrides.maxOutlets !== null
        ? String(selectedOrg.quotas.overrides.maxOutlets)
        : '',
    );
    setQuotaTablesInput(
      selectedOrg.quotas.overrides.maxTablesPerOutlet !== null
        ? String(selectedOrg.quotas.overrides.maxTablesPerOutlet)
        : '',
    );
    setQuotaStaffInput(
      selectedOrg.quotas.overrides.maxStaffUsers !== null
        ? String(selectedOrg.quotas.overrides.maxStaffUsers)
        : '',
    );
  }, [selectedOrg?.orgId, selectedOrg?.updatedAt]);

  const showSuccess = (msg: string) => {
    setStatusMessage(msg);
    setTimeout(() => setStatusMessage(null), 3500);
  };

  const patchOrgEntitlements = async (
    orgId: string,
    payload: {
      planId?: string | null;
      featureOverrides?: Partial<Record<FeatureKey, boolean | null>>;
      maxOutletsOverride?: number | null;
      maxTablesOverride?: number | null;
      maxStaffOverride?: number | null;
    },
    successLabel: string,
  ) => {
    setSavingOrgId(orgId);
    setErrorMessage(null);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/platform/organizations/${encodeURIComponent(orgId)}/entitlements`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        setErrorMessage(err?.detail || err?.message || `Update failed (HTTP ${res.status})`);
        return;
      }
      showSuccess(successLabel);
      await loadPlatformData();
    } catch {
      setErrorMessage('Network error updating organization entitlements.');
    } finally {
      setSavingOrgId(null);
    }
  };

  const handleSaveQuotaOverrides = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrg) return;
    const parseOpt = (val: string): number | null => {
      const trimmed = val.trim();
      if (!trimmed) return null;
      const num = Number.parseInt(trimmed, 10);
      return Number.isFinite(num) && num > 0 ? num : null;
    };

    await patchOrgEntitlements(
      selectedOrg.orgId,
      {
        maxOutletsOverride: parseOpt(quotaOutletsInput),
        maxTablesOverride: parseOpt(quotaTablesInput),
        maxStaffOverride: parseOpt(quotaStaffInput),
      },
      `Updated quota overrides for ${selectedOrg.orgName}`,
    );
  };

  const startEditPlan = (plan: PlatformPlanRecord) => {
    setEditingPlanId(plan.id);
    setPlanCode(plan.code);
    setPlanName(plan.name);
    setPlanPriceRupees(String(Math.round(plan.monthlyPricePaise / 100)));
    setPlanMaxOutlets(String(plan.maxOutlets));
    setPlanMaxTables(String(plan.maxTablesPerOutlet));
    setPlanMaxStaff(String(plan.maxStaffUsers));
    setPlanFeatures({ ...plan.features });
  };

  const resetPlanForm = () => {
    setEditingPlanId(null);
    setPlanCode('');
    setPlanName('');
    setPlanPriceRupees('0');
    setPlanMaxOutlets('1');
    setPlanMaxTables('20');
    setPlanMaxStaff('10');
    const blank = {} as Record<FeatureKey, boolean>;
    for (const key of ALL_FEATURE_KEYS) blank[key] = false;
    setPlanFeatures(blank);
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    const monthlyPricePaise = Math.max(0, Math.round(Number(planPriceRupees || '0') * 100));
    const maxOutlets = Math.max(1, Number.parseInt(planMaxOutlets, 10) || 1);
    const maxTablesPerOutlet = Math.max(1, Number.parseInt(planMaxTables, 10) || 20);
    const maxStaffUsers = Math.max(1, Number.parseInt(planMaxStaff, 10) || 10);

    try {
      const res = editingPlanId
        ? await consoleAuthFetch(`/api/v1/platform/plans/${encodeURIComponent(editingPlanId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: planName.trim(),
              monthlyPricePaise,
              maxOutlets,
              maxTablesPerOutlet,
              maxStaffUsers,
              features: planFeatures,
            }),
          })
        : await consoleAuthFetch('/api/v1/platform/plans', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              code: planCode.trim().toUpperCase(),
              name: planName.trim(),
              monthlyPricePaise,
              maxOutlets,
              maxTablesPerOutlet,
              maxStaffUsers,
              features: planFeatures,
            }),
          });

      if (!res.ok) {
        const err = await res.json().catch(() => null);
        setErrorMessage(err?.detail || err?.message || `Failed to save plan (HTTP ${res.status})`);
        return;
      }

      showSuccess(editingPlanId ? 'Updated subscription plan in PostgreSQL' : 'Created subscription plan in PostgreSQL');
      resetPlanForm();
      await loadPlatformData();
    } catch {
      setErrorMessage('Network error saving subscription plan.');
    }
  };

  if (!hasMounted) {
    return (
      <div style={{ minHeight: '100vh', background: '#070a0f', color: '#f8fafc', padding: '48px' }}>
        Loading platform entitlements console...
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <div
        style={{
          minHeight: '100vh',
          background: '#070a0f',
          color: '#f8fafc',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
        }}
      >
        <div
          style={{
            maxWidth: '460px',
            width: '100%',
            background: '#111827',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            borderRadius: '16px',
            padding: '32px',
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: '42px', marginBottom: '12px' }}>🛡️</div>
          <h1 style={{ fontSize: '1.35rem', fontWeight: 900, marginBottom: '8px' }}>
            Platform Super-Admin Access Only
          </h1>
          <p style={{ color: '#94a3b8', fontSize: '0.88rem', marginBottom: '24px' }}>
            Plan catalogs, tenant feature overrides, and quota allocations require a{' '}
            <code>SUPER_ADMIN</code> or <code>PLATFORM_ADMIN</code> session.
          </p>
          <div style={{ display: 'flex', gap: '12px', justifyContent: 'center' }}>
            <Link
              href="/"
              style={{
                padding: '10px 18px',
                borderRadius: '8px',
                background: 'linear-gradient(135deg, #06b6d4, #2563eb)',
                color: '#fff',
                fontWeight: 700,
                textDecoration: 'none',
              }}
            >
              Sign In
            </Link>
            {user?.role === 'OWNER' && (
              <Link
                href="/owner"
                style={{
                  padding: '10px 18px',
                  borderRadius: '8px',
                  border: '1px solid #334155',
                  color: '#e2e8f0',
                  fontWeight: 700,
                  textDecoration: 'none',
                }}
              >
                Back to Owner Cockpit
              </Link>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', background: '#070a0f', color: '#f8fafc', padding: '24px 32px' }}>
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingBottom: '20px',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          marginBottom: '24px',
          flexWrap: 'wrap',
          gap: '16px',
        }}
      >
        <div>
          <div style={{ fontSize: '0.75rem', fontWeight: 800, color: '#06b6d4', letterSpacing: '0.06em' }}>
            DINEFLOW PLATFORM CONTROL PLANE · SUPER_ADMIN
          </div>
          <h1 style={{ fontSize: '1.65rem', fontWeight: 900, marginTop: '4px' }}>
            Plan Catalog & Tenant Feature Entitlements
          </h1>
        </div>

        <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
          <button
            type="button"
            onClick={() => setActiveTab('ORGS')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: '1px solid rgba(6,182,212,0.4)',
              background: activeTab === 'ORGS' ? 'rgba(6,182,212,0.18)' : 'transparent',
              color: activeTab === 'ORGS' ? '#22d3ee' : '#cbd5e1',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Tenant Entitlements ({orgs.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('PLANS')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: '1px solid rgba(6,182,212,0.4)',
              background: activeTab === 'PLANS' ? 'rgba(6,182,212,0.18)' : 'transparent',
              color: activeTab === 'PLANS' ? '#22d3ee' : '#cbd5e1',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            DB Plans ({plans.length})
          </button>
          <button
            type="button"
            onClick={async () => {
              await logoutStaffRemote();
              window.location.href = '/';
            }}
            style={{
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid rgba(239,68,68,0.35)',
              background: 'rgba(239,68,68,0.12)',
              color: '#fca5a5',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Sign Out
          </button>
        </div>
      </header>

      {statusMessage && (
        <div
          style={{
            marginBottom: '16px',
            padding: '12px 16px',
            borderRadius: '10px',
            background: 'rgba(16,185,129,0.14)',
            border: '1px solid rgba(16,185,129,0.4)',
            color: '#6ee7b7',
            fontWeight: 700,
            fontSize: '0.88rem',
          }}
        >
          ✓ {statusMessage}
        </div>
      )}

      {errorMessage && (
        <div
          style={{
            marginBottom: '16px',
            padding: '12px 16px',
            borderRadius: '10px',
            background: 'rgba(239,68,68,0.14)',
            border: '1px solid rgba(239,68,68,0.4)',
            color: '#fca5a5',
            fontWeight: 700,
            fontSize: '0.88rem',
          }}
        >
          ⚠️ {errorMessage}
        </div>
      )}

      {loading && orgs.length === 0 && plans.length === 0 ? (
        <div style={{ padding: '40px', textAlign: 'center', color: '#94a3b8' }}>
          Loading live plans and tenant entitlements from PostgreSQL...
        </div>
      ) : activeTab === 'ORGS' ? (
        <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', gap: '24px', alignItems: 'start' }}>
          {/* Organization Selector Sidebar */}
          <div
            style={{
              background: '#0f172a',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: '12px',
              padding: '16px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            <div style={{ fontSize: '0.78rem', fontWeight: 800, color: '#94a3b8', letterSpacing: '0.05em' }}>
              RESTAURANT TENANTS
            </div>
            {orgs.length === 0 ? (
              <div style={{ fontSize: '0.85rem', color: '#64748b', padding: '16px 4px' }}>
                No restaurant organizations found in database.
              </div>
            ) : (
              orgs.map((org) => {
                const isSelected = selectedOrg?.orgId === org.orgId;
                return (
                  <button
                    key={org.orgId}
                    type="button"
                    onClick={() => setSelectedOrgId(org.orgId)}
                    style={{
                      textAlign: 'left',
                      padding: '12px',
                      borderRadius: '10px',
                      border: isSelected ? '1px solid #06b6d4' : '1px solid rgba(255,255,255,0.06)',
                      background: isSelected ? 'rgba(6,182,212,0.12)' : 'rgba(255,255,255,0.02)',
                      color: '#f8fafc',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ fontWeight: 800, fontSize: '0.92rem' }}>{org.orgName}</div>
                    <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '2px' }}>
                      /{org.orgSlug} · {org.plan ? `${org.plan.code} (${org.plan.name})` : 'No Plan Linked'}
                    </div>
                    <div style={{ fontSize: '0.72rem', color: '#cbd5e1', marginTop: '6px' }}>
                      Outlets {org.usage.outlets}/{org.quotas.maxOutlets} · Tables {org.usage.tables}/
                      {org.quotas.maxTablesPerOutlet} · Staff {org.usage.staffUsers}/
                      {org.quotas.maxStaffUsers}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Selected Organization Entitlement Editor */}
          {selectedOrg ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              <div
                style={{
                  background: '#0f172a',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '12px',
                  padding: '20px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '12px',
                    marginBottom: '16px',
                  }}
                >
                  <div>
                    <h2 style={{ fontSize: '1.25rem', fontWeight: 900 }}>{selectedOrg.orgName}</h2>
                    <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                      Org ID: {selectedOrg.orgId} · Slug: {selectedOrg.orgSlug}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <label style={{ fontSize: '0.8rem', fontWeight: 700, color: '#cbd5e1' }}>
                      Assigned DB Plan:
                    </label>
                    <select
                      disabled={savingOrgId === selectedOrg.orgId}
                      value={selectedOrg.plan?.id ?? ''}
                      onChange={(e) =>
                        void patchOrgEntitlements(
                          selectedOrg.orgId,
                          { planId: e.target.value || null },
                          `Updated plan assignment for ${selectedOrg.orgName}`,
                        )
                      }
                      style={{
                        background: '#1e293b',
                        color: '#f8fafc',
                        border: '1px solid #334155',
                        borderRadius: '8px',
                        padding: '8px 12px',
                        fontWeight: 700,
                      }}
                    >
                      <option value="">-- Unassigned (Default-Deny) --</option>
                      {plans.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.code} — {p.name} ({formatMonthlyPricePaise(p.monthlyPricePaise)})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Quota Overrides */}
                <form
                  onSubmit={handleSaveQuotaOverrides}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, 1fr) auto',
                    gap: '12px',
                    alignItems: 'end',
                    paddingTop: '14px',
                    borderTop: '1px solid rgba(255,255,255,0.06)',
                  }}
                >
                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                      Max Outlets Override (used {selectedOrg.usage.outlets}, eff {selectedOrg.quotas.maxOutlets})
                    </label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Plan default"
                      value={quotaOutletsInput}
                      onChange={(e) => setQuotaOutletsInput(e.target.value)}
                      style={{
                        width: '100%',
                        background: '#1e293b',
                        color: '#f8fafc',
                        border: '1px solid #334155',
                        borderRadius: '8px',
                        padding: '8px 10px',
                      }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                      Max Tables/Outlet Override (eff {selectedOrg.quotas.maxTablesPerOutlet})
                    </label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Plan default"
                      value={quotaTablesInput}
                      onChange={(e) => setQuotaTablesInput(e.target.value)}
                      style={{
                        width: '100%',
                        background: '#1e293b',
                        color: '#f8fafc',
                        border: '1px solid #334155',
                        borderRadius: '8px',
                        padding: '8px 10px',
                      }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                      Max Staff Override (used {selectedOrg.usage.staffUsers}, eff {selectedOrg.quotas.maxStaffUsers})
                    </label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Plan default"
                      value={quotaStaffInput}
                      onChange={(e) => setQuotaStaffInput(e.target.value)}
                      style={{
                        width: '100%',
                        background: '#1e293b',
                        color: '#f8fafc',
                        border: '1px solid #334155',
                        borderRadius: '8px',
                        padding: '8px 10px',
                      }}
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={savingOrgId === selectedOrg.orgId}
                    style={{
                      padding: '9px 16px',
                      borderRadius: '8px',
                      border: 'none',
                      background: 'linear-gradient(135deg, #06b6d4, #2563eb)',
                      color: '#fff',
                      fontWeight: 800,
                      cursor: 'pointer',
                    }}
                  >
                    Save Quotas
                  </button>
                </form>
              </div>

              {/* 15 Live Capability Flag Matrix */}
              <div
                style={{
                  background: '#0f172a',
                  border: '1px solid rgba(255,255,255,0.08)',
                  borderRadius: '12px',
                  padding: '20px',
                }}
              >
                <div style={{ marginBottom: '14px' }}>
                  <h3 style={{ fontSize: '1.05rem', fontWeight: 800 }}>
                    Per-Tenant Capability Overrides (All 15 FeatureKeys)
                  </h3>
                  <p style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                    Every change writes an immutable audit log entry and updates both console & customer apps live.
                  </p>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '12px' }}>
                  {ALL_FEATURE_KEYS.map((key) => {
                    const meta = FEATURE_DISPLAY_META[key];
                    const effective = Boolean(selectedOrg.features[key]);
                    const overrideVal = selectedOrg.featureOverrides[key];
                    const hasOverride = typeof overrideVal === 'boolean';

                    return (
                      <div
                        key={key}
                        style={{
                          padding: '12px 14px',
                          borderRadius: '10px',
                          border: effective
                            ? '1px solid rgba(16,185,129,0.35)'
                            : '1px solid rgba(255,255,255,0.08)',
                          background: effective
                            ? 'rgba(16,185,129,0.06)'
                            : 'rgba(255,255,255,0.02)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                          <div>
                            <div style={{ fontWeight: 800, fontSize: '0.86rem' }}>{meta.label}</div>
                            <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                              <code>{key}</code> · {meta.surface}
                            </div>
                          </div>
                          <span
                            style={{
                              fontSize: '0.7rem',
                              fontWeight: 800,
                              padding: '3px 8px',
                              borderRadius: '999px',
                              background: effective ? 'rgba(16,185,129,0.2)' : 'rgba(148,163,184,0.16)',
                              color: effective ? '#6ee7b7' : '#cbd5e1',
                            }}
                          >
                            {effective ? 'ON' : 'OFF'}
                            {hasOverride ? ' (Override)' : ' (Plan)'}
                          </span>
                        </div>
                        <p style={{ fontSize: '0.76rem', color: '#94a3b8', margin: '6px 0 10px' }}>
                          {meta.description}
                        </p>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            disabled={savingOrgId === selectedOrg.orgId}
                            onClick={() =>
                              void patchOrgEntitlements(
                                selectedOrg.orgId,
                                { featureOverrides: { [key]: true } },
                                `Enabled override ${key} for ${selectedOrg.orgName}`,
                              )
                            }
                            style={{
                              flex: 1,
                              padding: '5px 8px',
                              borderRadius: '6px',
                              border: overrideVal === true ? '1px solid #10b981' : '1px solid #334155',
                              background: overrideVal === true ? 'rgba(16,185,129,0.2)' : 'transparent',
                              color: '#e2e8f0',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            Force ON
                          </button>
                          <button
                            type="button"
                            disabled={savingOrgId === selectedOrg.orgId}
                            onClick={() =>
                              void patchOrgEntitlements(
                                selectedOrg.orgId,
                                { featureOverrides: { [key]: false } },
                                `Disabled override ${key} for ${selectedOrg.orgName}`,
                              )
                            }
                            style={{
                              flex: 1,
                              padding: '5px 8px',
                              borderRadius: '6px',
                              border: overrideVal === false ? '1px solid #ef4444' : '1px solid #334155',
                              background: overrideVal === false ? 'rgba(239,68,68,0.2)' : 'transparent',
                              color: '#e2e8f0',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            Force OFF
                          </button>
                          {hasOverride && (
                            <button
                              type="button"
                              disabled={savingOrgId === selectedOrg.orgId}
                              onClick={() =>
                                void patchOrgEntitlements(
                                  selectedOrg.orgId,
                                  { featureOverrides: { [key]: null } },
                                  `Cleared override ${key} for ${selectedOrg.orgName}`,
                                )
                              }
                              style={{
                                padding: '5px 8px',
                                borderRadius: '6px',
                                border: '1px solid #475569',
                                background: 'transparent',
                                color: '#94a3b8',
                                fontSize: '0.74rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              Reset
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            <div style={{ padding: '40px', color: '#94a3b8' }}>Select a restaurant organization to manage entitlements.</div>
          )}
        </div>
      ) : (
        /* PLANS CATALOG TAB */
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 440px', gap: '24px', alignItems: 'start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {plans.map((plan) => {
              const enabledCount = ALL_FEATURE_KEYS.filter((k) => plan.features[k]).length;
              return (
                <div
                  key={plan.id}
                  style={{
                    background: '#0f172a',
                    border: '1px solid rgba(255,255,255,0.08)',
                    borderRadius: '12px',
                    padding: '18px',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <div style={{ fontWeight: 900, fontSize: '1.08rem' }}>
                        {plan.code} · {plan.name}
                      </div>
                      <div style={{ fontSize: '0.82rem', color: '#22d3ee', fontWeight: 700 }}>
                        {formatMonthlyPricePaise(plan.monthlyPricePaise)} · {enabledCount}/15 features
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => startEditPlan(plan)}
                      style={{
                        padding: '7px 14px',
                        borderRadius: '8px',
                        border: '1px solid #334155',
                        background: '#1e293b',
                        color: '#f8fafc',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      Edit Plan
                    </button>
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: '8px' }}>
                    Quotas: {plan.maxOutlets} outlets · {plan.maxTablesPerOutlet} tables/outlet ·{' '}
                    {plan.maxStaffUsers} staff users
                  </div>
                </div>
              );
            })}
          </div>

          <form
            onSubmit={handleSavePlan}
            style={{
              background: '#0f172a',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: '12px',
              padding: '20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ fontSize: '1rem', fontWeight: 800 }}>
                {editingPlanId ? `Edit Plan (${planCode})` : 'Create Subscription Plan'}
              </h3>
              {editingPlanId && (
                <button
                  type="button"
                  onClick={resetPlanForm}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                  }}
                >
                  Cancel Edit
                </button>
              )}
            </div>

            {!editingPlanId && (
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Plan Code (e.g. PRO_PLUS)
                </label>
                <input
                  required
                  value={planCode}
                  onChange={(e) => setPlanCode(e.target.value.toUpperCase())}
                  style={{ width: '100%', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px' }}
                />
              </div>
            )}

            <div>
              <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                Display Name
              </label>
              <input
                required
                value={planName}
                onChange={(e) => setPlanName(e.target.value)}
                style={{ width: '100%', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px' }}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Monthly Price (₹)
                </label>
                <input
                  type="number"
                  min={0}
                  required
                  value={planPriceRupees}
                  onChange={(e) => setPlanPriceRupees(e.target.value)}
                  style={{ width: '100%', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Max Outlets
                </label>
                <input
                  type="number"
                  min={1}
                  required
                  value={planMaxOutlets}
                  onChange={(e) => setPlanMaxOutlets(e.target.value)}
                  style={{ width: '100%', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Max Tables / Outlet
                </label>
                <input
                  type="number"
                  min={1}
                  required
                  value={planMaxTables}
                  onChange={(e) => setPlanMaxTables(e.target.value)}
                  style={{ width: '100%', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Max Staff Users
                </label>
                <input
                  type="number"
                  min={1}
                  required
                  value={planMaxStaff}
                  onChange={(e) => setPlanMaxStaff(e.target.value)}
                  style={{ width: '100%', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px' }}
                />
              </div>
            </div>

            <div style={{ maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '6px' }}>
              {ALL_FEATURE_KEYS.map((key) => (
                <label
                  key={key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '0.8rem',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(planFeatures[key])}
                    onChange={(e) =>
                      setPlanFeatures((prev) => ({ ...prev, [key]: e.target.checked }))
                    }
                  />
                  <span>{FEATURE_DISPLAY_META[key].label}</span>
                </label>
              ))}
            </div>

            <button
              type="submit"
              style={{
                marginTop: '6px',
                padding: '10px 16px',
                borderRadius: '8px',
                border: 'none',
                background: 'linear-gradient(135deg, #06b6d4, #2563eb)',
                color: '#fff',
                fontWeight: 800,
                cursor: 'pointer',
              }}
            >
              {editingPlanId ? 'Update DB Plan' : 'Create DB Plan'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
