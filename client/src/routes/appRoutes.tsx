/**
 * The route table and its renderer.
 *
 * A4: every tab is now declared exactly once, as an `AppRoute` entry created by
 * `screenRoute(key, element)`, and `AppRoutes` is the only place the route-level
 * `KeepMountedRoot` / `KeepMounted` wiring exists. The root hands over the table
 * and the active tab; it no longer contains the tab tree itself.
 *
 * The semantics are deliberately identical to the inline tree this replaced:
 *  - a tab that has never been active renders nothing (no chunk fetch, no
 *    screen mount), except the dashboard tabs listed in `premountTabs`,
 *    which mount hidden at workspace start so their data is already loaded,
 *  - after its first activation it stays mounted and is only hidden, so drafts
 *    and scroll positions survive (pinned by tests/appRouteTree.test.ts),
 *  - permission metadata rides on the entry (`permission` / `superAdminOnly`)
 *    from the same tables the navigation guard reads, so access and declaration
 *    cannot drift,
 *  - `enabled` covers the one non-permission condition (the DEV-only gallery),
 *    without teaching AppRoutes about Vite.
 */
import React from 'react';
import { Loader2 } from 'lucide-react';
import { KeepMounted, KeepMountedRoot } from '../components/common/KeepMounted';
import type { NavTab } from '../components/layout/Sidebar';
import { SUPER_ADMIN_ONLY_TABS, TAB_PERMISSIONS } from './tabPermissions';

/** Suspense fallback matching the boot-loading spinner (used by every lazy tab). */
function TabLoadingFallback() {
  return (
    <div
      id="tab-loading-fallback"
      className="flex flex-col items-center justify-center h-64 space-y-3"
    >
      <Loader2 className="h-8 w-8 text-indigo-500 animate-spin" />
      <p className="text-xs font-semibold text-slate-400">Loading module…</p>
    </div>
  );
}

export interface AppRoute {
  key: NavTab;
  /** The screen element, created by the root from its data props. */
  element: React.ReactNode;
  /** RBAC operation(s) the tab requires, mirrored from TAB_PERMISSIONS. */
  permission?: string | string[];
  /** True when the tab is in SUPER_ADMIN_ONLY_TABS. */
  superAdminOnly: boolean;
  /** False for a route that must not render in this build (DEV-only gallery). */
  enabled: boolean;
}

export function screenRoute(
  key: NavTab,
  element: React.ReactNode,
  options: { enabled?: boolean } = {}
): AppRoute {
  return {
    key,
    element,
    permission: TAB_PERMISSIONS[key],
    superAdminOnly: SUPER_ADMIN_ONLY_TABS.includes(key),
    enabled: options.enabled !== false,
  };
}

/**
 * The three Overview dashboards. App pre-mounts the ones this account can
 * open so their chunks and data load at workspace start; the tabs stay
 * mounted for the session and render hidden until the reader opens them.
 * The pre-mount only warms the first read — hidden tabs do not poll.
 */
export const DASHBOARD_PREMOUNT_TABS: readonly NavTab[] = [
  'company-overview',
  'dashboard',
  'financial-statements',
];

/**
 * Renders the declared routes through the keep-mounted container.
 *
 * Note: permission metadata is declarative here, not a render gate — the app
 * has always mounted a tab that was once visible regardless of a later matrix
 * change, and gating the render would silently change that (a permission edit
 * would unmount a form mid-edit). Navigation is gated in App before the tab is
 * ever activated, and `premountTabs` still comes from App's access check.
 */
export const AppRoutes: React.FC<{
  activeTab: NavTab;
  routes: readonly AppRoute[];
  premountTabs?: readonly NavTab[];
}> = ({ activeTab, routes, premountTabs = [] }) => (
  <KeepMountedRoot activeTab={activeTab}>
    {(visible) => (
      <>
        {routes.map((route) => (
          <KeepMounted
            key={route.key}
            visible={visible[route.key] === true && route.enabled}
            premount={route.enabled && premountTabs.includes(route.key)}
          >
            <React.Suspense fallback={<TabLoadingFallback />}>{route.element}</React.Suspense>
          </KeepMounted>
        ))}
      </>
    )}
  </KeepMountedRoot>
);
