'use client';

import { useEffect } from 'react';
import { create } from 'zustand';
import { FeatureKey } from '@dineflow/contracts';
import { consoleAuthFetch, getConsoleAuthState } from './auth-client';
import {
  isFeatureEnabled,
  type ConsoleEntitlements,
} from './entitlements-utils';

export type { ConsoleEntitlements } from './entitlements-utils';
export {
  ALL_FEATURE_KEYS,
  FEATURE_DISPLAY_META,
  isPlatformAdminRole,
  isFeatureEnabled,
  formatMonthlyPricePaise,
} from './entitlements-utils';

interface EntitlementsStoreState {
  entitlements: ConsoleEntitlements | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  orgId: string | null;
  fetchEntitlements: (force?: boolean) => Promise<ConsoleEntitlements | null>;
  clearEntitlements: () => void;
}

export const useEntitlementsStore = create<EntitlementsStoreState>((set, get) => ({
  entitlements: null,
  loaded: false,
  loading: false,
  error: null,
  orgId: null,

  fetchEntitlements: async (force = false) => {
    const auth = getConsoleAuthState();
    if (!auth?.accessToken || !auth.user?.orgId) {
      set({ entitlements: null, loaded: false, loading: false, error: null, orgId: null });
      return null;
    }

    const state = get();
    if (!force && state.loading) {
      return state.entitlements;
    }
    if (!force && state.loaded && state.orgId === auth.user.orgId && state.entitlements) {
      return state.entitlements;
    }

    set({ loading: true, error: null });
    try {
      const res = await consoleAuthFetch('/api/v1/console/entitlements');
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        set({
          loading: false,
          loaded: true,
          orgId: auth.user.orgId,
          error: body?.detail || body?.message || `Failed to load entitlements (HTTP ${res.status})`,
        });
        return null;
      }
      const data = (await res.json()) as ConsoleEntitlements;
      set({
        entitlements: data,
        loaded: true,
        loading: false,
        error: null,
        orgId: auth.user.orgId,
      });
      return data;
    } catch {
      set({
        loading: false,
        loaded: true,
        orgId: auth.user.orgId,
        error: 'Unable to fetch tenant entitlements',
      });
      return null;
    }
  },

  clearEntitlements: () =>
    set({
      entitlements: null,
      loaded: false,
      loading: false,
      error: null,
      orgId: null,
    }),
}));

export function useEntitlements(enabled = true) {
  const entitlements = useEntitlementsStore((s) => s.entitlements);
  const loaded = useEntitlementsStore((s) => s.loaded);
  const loading = useEntitlementsStore((s) => s.loading);
  const error = useEntitlementsStore((s) => s.error);
  const fetchEntitlements = useEntitlementsStore((s) => s.fetchEntitlements);
  const clearEntitlements = useEntitlementsStore((s) => s.clearEntitlements);

  useEffect(() => {
    if (!enabled) return;
    const auth = getConsoleAuthState();
    if (!auth?.accessToken) {
      clearEntitlements();
      return;
    }
    void fetchEntitlements();
  }, [enabled, fetchEntitlements, clearEntitlements]);

  const hasFeature = (featureKey: FeatureKey | string): boolean =>
    isFeatureEnabled(entitlements, featureKey);

  return {
    entitlements,
    loaded,
    loading,
    error,
    hasFeature,
    refresh: () => fetchEntitlements(true),
    clearEntitlements,
  };
}
