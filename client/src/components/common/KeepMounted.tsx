import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createScreenSlotCache, memoizeTabElement } from '../../utils/screenElementMemo';
import type { ScreenSlotCache } from '../../utils/screenElementMemo';
import type { NavTab } from '../layout/Sidebar';

/**
 * Keep-mounted tab container (tab-switch churn refactor, 2026-10-05).
 *
 * Every tab renders ONCE inside this container and stays mounted for the
 * session; switching tabs only toggles `display`, so React state, scroll
 * positions, form inputs and (for lazy tabs) the fetched code chunk all
 * survive a switch — no remount, no re-download of the same chunk, no
 * lost form state. Tabs that have never been active are still NOT rendered
 * (nothing is mounted for tabs the user never opens), except the dashboard
 * tabs the app pre-mounts at workspace start (`premount`) so their first
 * paint is already calculated. Those render hidden and inert, then open
 * without a mount.
 *
 * The container mounts, hides, re-shows — and (since A1) refuses to hand React
 * a new element when a screen's inputs did not change. Everything about DATA
 * freshness is decided by the screens themselves:
 *
 *  - Props-driven screens (the vast majority) are inherently live — every
 *    bootstrap-slice prop update re-renders them in place, exactly as the
 *    SSE targeted refreshes did before. No change needed.
 *  - Paged, SSE-wired registers already carry their registerRefresh keys —
 *    the App SSE handler bumps the counter, the effect re-runs while the
 *    tab is hidden. Already correct, no change needed.
 *  - Self-fetching screens (mount/selection-fetched lists, ledgers) keep
 *    their mount fetch for the FIRST paint and opt in to re-fetch-on-
 *    re-activation with `useActivationKey(tabKey)` — all 13 of them
 *    (MOUNT_REFETCH_SCREENS in the test guards) are wired this way,
 *    which replaces their old "remount refetches me" behavior. The party
 *    ledgers additionally take register counters (DF-14).
 *
 * A1 (2026-10-23): the tab ELEMENT is memoised per screen slot. App still
 * rebuilds every tab's element on every root render (a keystroke in the
 * global search box is enough), but this container now keeps handing React
 * the same element object while the props a screen consumes are unchanged, so
 * React bails out of that screen instead of re-rendering every opened tab —
 * hidden ones included. Callbacks are proxied to their newest closure, so
 * memoisation cannot pin stale state (see utils/screenElementMemo).
 */

/** Which tab (key) is currently visible; null while the boot overlay shows. */
const ActiveTabContext = createContext<string | null>(null);

/** Flags: has this tab ever been visible? Is it visible RIGHT NOW? */
const TabMountContext = createContext<Record<string, boolean>>({});

/** True inside a tab that App pre-mounted hidden at workspace start. */
const PremountContext = createContext(false);

export function KeepMountedRoot({
  activeTab,
  children,
}: {
  activeTab: string | null;
  children: (flags: Record<string, boolean>) => React.ReactNode;
}) {
  const mountedRef = useRef<Set<string>>(new Set());
  if (activeTab) mountedRef.current.add(activeTab);
  // Stable flags object: only the two contexts re-render on tab switch.
  const flags = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const tab of mountedRef.current) out[tab] = tab === activeTab;
    return out;
  }, [activeTab]);
  return (
    <ActiveTabContext.Provider value={activeTab}>
      <TabMountContext.Provider value={flags}>
        {children(flags)}
      </TabMountContext.Provider>
    </ActiveTabContext.Provider>
  );
}

/**
 * Wraps one tab's element. `visible` comes from the render site (the flags
 * object). Children are NOT rendered until the tab's FIRST activation —
 * so a never-opened tab costs nothing (no chunk fetch, no mount, no screen
 * fetch). A `premount` tab (the dashboards) is the one exception: it renders
 * at workspace start while hidden so its data loads before the reader opens
 * it (that mount read counts as its first activation — see
 * `useActivationKey`). After that first render the element stays mounted and
 * is merely hidden (display:none + aria-hidden + inert), so hidden tabs keep
 * rendering (and reacting to fresh props) without remounting on switch.
 */
export function KeepMounted({
  visible,
  premount = false,
  children,
}: {
  visible: boolean;
  premount?: boolean;
  children: React.ReactNode;
}) {
  // Once the tab has been visible, or explicitly pre-mounted, keep its
  // children mounted forever (until the whole app unmounts). Before that,
  // render nothing — a lazy child would otherwise fetch its chunk and mount
  // at startup, mounting all 70 screens on page load.
  const everMounted = useRef(visible || premount);
  if (visible || premount) everMounted.current = true;
  // One slot cache per mounted tab: a stable element for this screen across
  // root renders where nothing it consumes changed (A1).
  const screenCache = useRef<ScreenSlotCache | null>(null);
  if (!screenCache.current) screenCache.current = createScreenSlotCache();
  const stableChild = memoizeTabElement(screenCache.current, 'screen', children);
  // `inert` (plus the display:none toggle) keeps hidden tabs out of the
  // a11y tree and blocks focus/interaction inside them. React 19 models
  // `inert` as a real BOOLEAN attribute: passing an empty string logs
  // "Received an empty string for a boolean attribute `inert`" on every
  // hidden tab AND is treated as false — so the flag was a no-op.
  return (
    <div
      style={visible ? undefined : { display: 'none' }}
      aria-hidden={!visible}
      inert={!visible}
    >
      <PremountContext.Provider value={premount}>
        {everMounted.current ? stableChild : null}
      </PremountContext.Provider>
    </div>
  );
}

/**
 * True while `tabKey` is the visible tab. Keep-mounted screens stay mounted
 * (and keep receiving fresh props) when hidden, so a prop-driven refetch must
 * check this before spending a request the operator cannot see (DF-13).
 */
export function useTabActive(tabKey: NavTab): boolean {
  return useContext(ActiveTabContext) === tabKey;
}

/**
 * True while ANY of `tabKeys` is the visible tab. Also true outside the
 * keep-mounted container (unit tests that mount a screen directly), so a
 * deferred-refresh guard never blocks a standalone test render.
 */
export function useAnyTabActive(tabKeys: readonly NavTab[]): boolean {
  const activeTab = useContext(ActiveTabContext);
  if (activeTab === null) return true;
  return tabKeys.includes(activeTab as NavTab);
}

/**
 * Holds a refresh token stable while the owning keep-mounted screen is
 * hidden, and releases the latest value once it becomes visible again. Use
 * it for SSE-bumped refresh keys passed to effects/hooks so a hidden tab does
 * no work until the reader returns.
 */
export function useDeferredKey<T>(tabKey: NavTab | readonly NavTab[], key: T): T {
  const activeTab = useContext(ActiveTabContext);
  const active =
    activeTab === null ||
    (typeof tabKey === 'string' ? activeTab === tabKey : tabKey.includes(activeTab as NavTab));
  const visibleRef = useRef(key);
  const pendingRef = useRef(key);
  if (!active) {
    pendingRef.current = key;
  } else {
    if (pendingRef.current !== key) pendingRef.current = key;
    visibleRef.current = pendingRef.current;
  }
  return visibleRef.current;
}

/**
 * For SELF-FETCHING screens: an activation key that changes on first mount
 * AND on every re-activation after being hidden — the keep-mounted
 * replacement for "remount refetches me". An effect with `[activationKey]`
 * deps refetches on mount and each re-activation; screens that only want
 * the original mount-once behavior keep their `[]` deps and are untouched.
 *
 * The counter only moves on a HIDDEN → VISIBLE transition (and the first
 * activation), never on ordinary re-renders while the tab is visible —
 * otherwise any state update while visible would tick the key and refetch
 * in a loop (observed live: CategoryManagement refetching /api/categories
 * continuously until this was fixed).
 *
 * All 13 mount-refetch screens (ledgers, BS calendars, Category/Uom/
 * Locations, doc numbering, FinanceDashboard, ProductManagement — see
 * MOUNT_REFETCH_SCREENS + MOUNT_REFETCH_ACTIVATION_TABS in the test
 * guards) pass their activation key into their fetch effect's deps.
 *
 * A tab pre-mounted hidden renders once before it is ever active. Its
 * mount read counts as activation 1, so the first open does not tick or
 * read again; only a later hidden -> visible switch ticks.
 *
 * `tabKey` is a `NavTab`, not any string: a typo used to compare against a
 * tab that never becomes active, so the refetch silently never ran. The
 * refs above are written during render on purpose (the counter is derived
 * from the tab transition, not from a post-commit side effect); they are
 * idempotent for a given render, so a discarded render cannot double-count.
 */
export function useActivationKey(tabKey: NavTab): number {
  const activeTab = useContext(ActiveTabContext);
  const premounted = useContext(PremountContext);
  const wasEverVisible = useRef(false);
  const activation = useRef(premounted ? 1 : 0);
  const prevActive = useRef(false);
  const isActive = activeTab === tabKey;
  if (isActive && !wasEverVisible.current) {
    // First activation: mount → 1 (the effect's initial run).
    wasEverVisible.current = true;
    prevActive.current = true;
    activation.current = 1;
  } else if (isActive && !prevActive.current) {
    // Re-activation after being hidden: refetch.
    prevActive.current = true;
    activation.current += 1;
  } else if (!isActive) {
    prevActive.current = false;
  }
  return activation.current;
}

/** Maximum age of a hidden prewarm read before first open refreshes it. */
export const PREWARM_MAX_AGE_MS = 60_000;

interface PrewarmSectionState {
  failed: boolean;
  loadedAt: number;
  token: unknown;
}

export interface PrewarmLifecycle {
  activationKey: number;
  revalidateKey: number;
  isActive: boolean;
  markFailed: (section?: string) => void;
  markLoaded: (token?: unknown, section?: string) => void;
}

/**
 * Keeps a pre-mounted screen's first open fast without keeping old or failed
 * data:
 *   - a fresh, successful hidden prewarm read is reused on first open;
 *   - a failed hidden read retries once when the tab first becomes visible;
 *   - a read older than `maxAgeMs` or taken before a refresh token changed is
 *     refreshed after first open while the prewarmed data stays on screen.
 *
 * Refresh tokens bumped while the tab is hidden do not fetch hidden. Screens
 * put `activationKey` and `revalidateKey` in their fetch dependencies; the hook
 * syncs a token change on re-activation so it does not trigger a second read.
 */
export function usePrewarmLifecycle(
  tabKey: NavTab,
  refreshToken: unknown = null,
  maxAgeMs: number = PREWARM_MAX_AGE_MS
): PrewarmLifecycle {
  const activeTab = useContext(ActiveTabContext);
  const isActive = activeTab === tabKey;
  const activationKey = useActivationKey(tabKey);
  const [revalidateKey, setRevalidateKey] = useState(0);
  const sectionsRef = useRef(new Map<string, PrewarmSectionState>());
  const openedRef = useRef(false);
  const lastActivationRef = useRef(activationKey);
  const lastActiveTokenRef = useRef(refreshToken);

  const markFailed = useCallback((section = 'default') => {
    const previous = sectionsRef.current.get(section);
    sectionsRef.current.set(section, {
      failed: true,
      loadedAt: previous?.loadedAt ?? 0,
      token: previous?.token ?? null,
    });
  }, []);

  const markLoaded = useCallback((token: unknown = null, section = 'default') => {
    sectionsRef.current.set(section, {
      failed: false,
      loadedAt: Date.now(),
      token,
    });
  }, []);

  useEffect(() => {
    if (!isActive) return;
    const activationChanged = activationKey !== lastActivationRef.current;
    const tokenChanged = refreshToken !== lastActiveTokenRef.current;

    if (!openedRef.current) {
      openedRef.current = true;
      lastActivationRef.current = activationKey;
      lastActiveTokenRef.current = refreshToken;
      const now = Date.now();
      const sections = Array.from(sectionsRef.current.values());
      const failed = sections.some((section) => section.failed);
      const stale =
        sections.length === 0
          ? tokenChanged
          : sections.some(
              (section) =>
                section.token !== refreshToken ||
                (section.loadedAt > 0 && now - section.loadedAt >= maxAgeMs)
            );
      if (failed || stale) setRevalidateKey((key) => key + 1);
      return;
    }

    if (activationChanged) {
      // activationKey already changed the screen effect dependencies, so the
      // re-activation read is running. Sync the token without a second read.
      lastActivationRef.current = activationKey;
      lastActiveTokenRef.current = refreshToken;
      return;
    }

    if (tokenChanged) {
      lastActiveTokenRef.current = refreshToken;
      setRevalidateKey((key) => key + 1);
    }
  }, [isActive, activationKey, refreshToken, maxAgeMs]);

  return { activationKey, revalidateKey, isActive, markFailed, markLoaded };
}
