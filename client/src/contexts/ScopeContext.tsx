/**
 * Scope values — the ONE owner of "which branch and fiscal year am I looking
 * at", plus the fiscal-year list every scope control renders.
 *
 * A3 moved these out of App.tsx so a route/screen refactor reads the current
 * scope from one place instead of receiving it through the root's props. The
 * default scope is identical to the old root state: all branches, no fiscal
 * year chosen until bootstrap resolves one.
 *
 * Screens keep their props for now; tests/sessionScopeContexts.test.ts fails if
 * a feature screen imports this context, which keeps prop-vs-context reads from
 * diverging during the incremental extraction.
 */
import React, { createContext, useContext, useMemo, useState } from 'react';
import type { FiscalYear } from '../types';

export interface ScopeContextValue {
  selectedBranchId: string;
  setSelectedBranchId: React.Dispatch<React.SetStateAction<string>>;
  /** '' until bootstrap resolves the current fiscal year. */
  selectedFiscalYearId: string;
  setSelectedFiscalYearId: React.Dispatch<React.SetStateAction<string>>;
  fiscalYears: FiscalYear[];
  setFiscalYears: React.Dispatch<React.SetStateAction<FiscalYear[]>>;
  /**
   * True once bootstrap has handed over the fiscal-year list — an EMPTY list
   * included. A register waits on this, not on the list: 'no year yet' and
   * 'no year at all' must not look the same, or a fresh install with no
   * fiscal year leaves its period registers waiting forever.
   */
  scopeLoaded: boolean;
  setScopeLoaded: React.Dispatch<React.SetStateAction<boolean>>;
}

const ScopeContext = createContext<ScopeContextValue | undefined>(undefined);

export const ScopeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [selectedBranchId, setSelectedBranchId] = useState<string>('ALL');
  const [selectedFiscalYearId, setSelectedFiscalYearId] = useState<string>('');
  const [fiscalYears, setFiscalYears] = useState<FiscalYear[]>([]);
  const [scopeLoaded, setScopeLoaded] = useState(false);

  const value = useMemo<ScopeContextValue>(
    () => ({
      selectedBranchId,
      setSelectedBranchId,
      selectedFiscalYearId,
      setSelectedFiscalYearId,
      fiscalYears,
      setFiscalYears,
      scopeLoaded,
      setScopeLoaded,
    }),
    [selectedBranchId, selectedFiscalYearId, fiscalYears, scopeLoaded]
  );

  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
};

export function useScope(): ScopeContextValue {
  const context = useContext(ScopeContext);
  if (!context) {
    throw new Error('useScope must be used inside <ScopeProvider>');
  }
  return context;
}

/**
 * The same value for hooks that must also work outside the provider (a screen
 * mounted alone in a test). Features still read the scope through their props
 * or through a hook in `hooks/`, never this context directly.
 */
export function useScopeOptional(): ScopeContextValue | null {
  return useContext(ScopeContext) ?? null;
}
