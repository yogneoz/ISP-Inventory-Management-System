import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NAVIGATE_TAB_EVENT } from '../../services/api/http';
import type {
  ApprovalRequest,
  Asset,
  Branch,
  CompanyProfile,
  FiscalYear,
  InventoryStock,
  Product,
  PurchaseInvoice,
  PurchaseOrder,
  Shipment,
  StockOperation,
  Supplier,
  User,
} from '../../types';
import { type BsCalendarCoverageStatus } from '../../utils/nepaliCalendar';
import { buildNotificationAlerts } from '../../utils/notificationAlerts';
import {
  ShellOverlayProvider,
  type ShellOverlayActions,
} from '../../contexts/ShellOverlayContext';
import { Header } from './Header';
import { Sidebar, type NavTab } from './Sidebar';
import { ToastHost } from '../common/ToastHost';

// Shell overlays open from a click, never during boot. Lazy-load each one and
// mount it only while open so its chunk stays out of the startup graph.
const BarcodeScannerModal = React.lazy(() =>
  import('../common/BarcodeScannerModal').then((m) => ({ default: m.BarcodeScannerModal }))
);
const GlobalSearchModal = React.lazy(() =>
  import('../common/GlobalSearchModal').then((m) => ({ default: m.GlobalSearchModal }))
);
const NotificationCenter = React.lazy(() =>
  import('../common/NotificationCenter').then((m) => ({ default: m.NotificationCenter }))
);
const ProfileSwitchModal = React.lazy(() =>
  import('../common/ProfileSwitchModal').then((m) => ({ default: m.ProfileSwitchModal }))
);
import { useBootstrapData } from '../../contexts/AppProviders';

/**
 * A2 — the application chrome owns its own UI state.
 *
 * Before this component, the sidebar/modal/notification flags lived in `App`, so
 * toggling the sidebar or opening a modal re-rendered the root and with it the
 * whole tab tree. They now live here, next to the chrome that uses them, and
 * `App` renders this component with the workspace (`children`) and the bootstrap
 * banners (`banners`) as **elements**. A shell state change re-renders only this
 * component; React sees the same `children` element object and skips the tab
 * tree entirely (the A1 element cache then skips the screens themselves).
 *
 * Nothing about data freshness changes: every array, the selected branch/fiscal
 * year, the active tab and the shared search text still arrive as props from
 * App, and the badge counts are derived from those same props here — the
 * dismissed-notification ids and the badges that read them simply moved
 * together.
 */
export interface AppShellProps {
  // Session & profile
  currentUser: User;
  rootUser: User | null;
  onSwitchBackToRoot: () => Promise<void>;
  onSwitchProfile: (targetUserId: string) => Promise<void>;
  onUpdateProfile: (data: Partial<User> & { newPassword?: string }) => Promise<void>;
  onLogoutOtherSessions?: () => Promise<void>;
  onLogout: () => void;
  onLogin: (email: string, pass: string) => Promise<void>;
  refreshAllData: () => void;
  permissionsVersion: number;
  onToggleTheme: () => void;

  // View scope
  selectedBranchId: string;
  onSelectBranch: (branchId: string) => void;
  dateMode: 'BS' | 'AD';
  onToggleDateMode: () => void;
  /** False for an AD-only tenant: the header offers no calendar toggle. */
  showDateMode?: boolean;
  currentFiscalYear: string;
  fiscalYears: FiscalYear[];
  selectedFiscalYearId: string;
  onSelectFiscalYear: (fiscalYearId: string) => void;

  // Navigation + the shared search text (tab screens consume it as a prop)
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;

  // Data the chrome reads (badges, search modal, notifications, barcode labels)
  /** Scoped open POs for badges + the notification panel (KPI read). */
  pendingPurchaseOrders: PurchaseOrder[];
  /** Unpaid vendor-bill count for the sidebar badge (server-filtered). */
  unpaidBillCount: number;
  shipments: Shipment[];
  bsCalendarCoverage: BsCalendarCoverageStatus | null;
  bsCalendarSeedTab: NavTab;

  /** Bootstrap / database banners shown between the header and the workspace. */
  banners: React.ReactNode;
  /** The workspace viewport (App's `<main>`, tab tree included), passed as an element. */
  children: React.ReactNode;
}

/** Every overlay AppShell owns — the set Escape may close (topmost first out). */
type ShellOverlayId = 'barcode' | 'search' | 'notifications' | 'profile';

const SHELL_OVERLAY_IDS: readonly ShellOverlayId[] = [
  'barcode',
  'search',
  'notifications',
  'profile',
];

export function AppShell(props: AppShellProps) {
  // --- shell-only UI state (A2) -------------------------------------------
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isBarcodeModalOpen, setIsBarcodeModalOpen] = useState(false);
  const [isGlobalSearchOpen, setIsGlobalSearchOpen] = useState(false);
  const [isNotificationOpen, setIsNotificationOpen] = useState(false);
  const [dismissedNotificationIds, setDismissedNotificationIds] = useState<string[]>([]);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);
  const shellHeaderRef = useRef<HTMLDivElement>(null);
  const shellWorkspaceRef = useRef<HTMLDivElement>(null);

  // Escape closes the overlay that was opened LAST (the one on top), not a
  // fixed one: with the search dialog open over the notification drawer, Esc
  // must dismiss the dialog first and the drawer on the next press. The stack
  // is reconciled after every open/close render, so a close by X or backdrop
  // removes its entry too.
  const overlayOrderRef = useRef<ShellOverlayId[]>([]);

  // Focus origin of each overlay, so closing it hands focus BACK to the control
  // that opened it instead of dropping it on <body> (which also resets keyboard
  // users to the top of the page). It is recorded when the overlay OPENS, before
  // its own autofocus can run, so the modal's input cannot become the origin.
  const focusOriginRef = useRef<Record<ShellOverlayId, HTMLElement | null>>({
    barcode: null,
    search: null,
    notifications: null,
    profile: null,
  });

  const rememberFocusOrigin = useCallback((id: ShellOverlayId) => {
    const active = document.activeElement;
    focusOriginRef.current[id] =
      active instanceof HTMLElement && active !== document.body ? active : null;
  }, []);

  const restoreFocusOrigin = useCallback((id: ShellOverlayId) => {
    const origin = focusOriginRef.current[id];
    focusOriginRef.current[id] = null;
    // The origin can be gone by now: the profile modal is opened from a menu
    // item that unmounts when the menu closes. Those fall back to the header
    // control that represents the overlay, preferring a VISIBLE trigger —
    // search has both a desktop input and a compact mobile button, and the
    // hidden one cannot take focus.
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>(`[data-shell-trigger="${id}"]`)
    );
    const target =
      origin && origin.isConnected
        ? origin
        : candidates.find((element) => element.getClientRects().length > 0) ?? candidates[0];
    target?.focus();
  }, []);

  useEffect(() => {
    const open: Record<ShellOverlayId, boolean> = {
      barcode: isBarcodeModalOpen,
      search: isGlobalSearchOpen,
      notifications: isNotificationOpen,
      profile: isProfileModalOpen,
    };
    const stillOpen = overlayOrderRef.current.filter((id) => open[id]);
    for (const id of SHELL_OVERLAY_IDS) {
      if (open[id] && !stillOpen.includes(id)) stillOpen.push(id);
    }
    overlayOrderRef.current = stillOpen;
  }, [isBarcodeModalOpen, isGlobalSearchOpen, isNotificationOpen, isProfileModalOpen]);

  // Modal semantics for assistive technology and for the browser itself: the
  // header and workspace cannot be clicked or reached while a shell overlay is
  // on top. The overlays are siblings of these two blocks, so they stay live.
  //
  // This effect MUST run before the focus-restore effect below. On close it
  // removes `inert` first; focusing a control inside an inert subtree is refused
  // by the browser, which used to leave focus on <body> after Escape.
  useEffect(() => {
    const anyOverlayOpen =
      isBarcodeModalOpen || isGlobalSearchOpen || isNotificationOpen || isProfileModalOpen;
    for (const node of [shellHeaderRef.current, shellWorkspaceRef.current]) {
      if (node) node.inert = anyOverlayOpen;
    }
  }, [isBarcodeModalOpen, isGlobalSearchOpen, isNotificationOpen, isProfileModalOpen]);

  // Restore focus on every open→closed transition, whichever path closed it
  // (Escape, the X, the backdrop, picking a result, or a navigation event).
  const previouslyOpenRef = useRef<Record<ShellOverlayId, boolean>>({
    barcode: false,
    search: false,
    notifications: false,
    profile: false,
  });
  useEffect(() => {
    const open: Record<ShellOverlayId, boolean> = {
      barcode: isBarcodeModalOpen,
      search: isGlobalSearchOpen,
      notifications: isNotificationOpen,
      profile: isProfileModalOpen,
    };
    for (const id of SHELL_OVERLAY_IDS) {
      if (previouslyOpenRef.current[id] && !open[id]) restoreFocusOrigin(id);
    }
    previouslyOpenRef.current = open;
  }, [
    isBarcodeModalOpen,
    isGlobalSearchOpen,
    isNotificationOpen,
    isProfileModalOpen,
    restoreFocusOrigin,
  ]);

  // Setters are stable, so this never changes identity — safe for the global
  // key listener's deps and for anything that wants to close an overlay.
  const closeShellOverlay = useCallback((id: ShellOverlayId) => {
    if (id === 'barcode') setIsBarcodeModalOpen(false);
    else if (id === 'search') setIsGlobalSearchOpen(false);
    else if (id === 'notifications') setIsNotificationOpen(false);
    else setIsProfileModalOpen(false);
  }, []);

  // Opening is centralised so the focus origin is recorded exactly once, before
  // the overlay renders (and its input autofocuses).
  const openShellOverlay = useCallback(
    (id: ShellOverlayId) => {
      rememberFocusOrigin(id);
      if (id === 'barcode') setIsBarcodeModalOpen(true);
      else if (id === 'search') setIsGlobalSearchOpen(true);
      else if (id === 'notifications') setIsNotificationOpen(true);
      else setIsProfileModalOpen(true);
    },
    [rememberFocusOrigin]
  );

  const toggleShellOverlay = useCallback(
    (id: ShellOverlayId) => {
      // `previouslyOpenRef` mirrors the committed open state, so a toggle that
      // opens records the origin and one that closes leaves restoration to the
      // transition effect above.
      if (!previouslyOpenRef.current[id]) rememberFocusOrigin(id);
      if (id === 'barcode') setIsBarcodeModalOpen((prev) => !prev);
      else if (id === 'search') setIsGlobalSearchOpen((prev) => !prev);
      else if (id === 'notifications') setIsNotificationOpen((prev) => !prev);
      else setIsProfileModalOpen((prev) => !prev);
    },
    [rememberFocusOrigin]
  );

  const {
    currentUser,
    rootUser,
    onSwitchBackToRoot,
    onSwitchProfile,
    onUpdateProfile,
    onLogoutOtherSessions,
    onLogout,
    onLogin,
    refreshAllData,
    permissionsVersion,
    onToggleTheme,
    selectedBranchId,
    onSelectBranch,
    dateMode,
    onToggleDateMode,
    showDateMode = true,
    currentFiscalYear,
    fiscalYears,
    selectedFiscalYearId,
    onSelectFiscalYear,
    activeTab,
    onSelectTab,
    searchQuery,
    onSearchChange,
    pendingPurchaseOrders,
    unpaidBillCount,
    shipments,
    bsCalendarCoverage,
    bsCalendarSeedTab,
    banners,
    children,
  } = props;
  // Workspace data: owned by BootstrapDataProvider (step 6 of the App split).
  const { companyProfile, users, branches, products, stock, purchaseOrders, purchaseInvoices, stockOperations, approvalRequests, suppliers } = useBootstrapData();

  // UIX-12 — the header input and the global-search dialog share App's
  // `searchQuery`. Text typed there is a launcher draft until a result is
  // picked; closing the dialog without a pick restores the text that was
  // applied while it was closed, so a dismissed search does not linger in the
  // header as if it were an active register filter. Picking a result commits
  // the text (onSelectResult marks it below). The session effect deliberately
  // runs on open/close transitions: while the dialog is open, typing must not
  // move the baseline.
  const searchSessionRef = useRef<{ open: boolean; committed: boolean; applied: string }>({
    open: false,
    committed: false,
    applied: searchQuery,
  });
  useEffect(() => {
    const session = searchSessionRef.current;
    if (isGlobalSearchOpen) {
      if (!session.open) {
        session.open = true;
        session.committed = false;
      }
      return;
    }
    if (session.open) {
      session.open = false;
      if (!session.committed) {
        const restore = session.applied;
        session.committed = false;
        if (restore !== searchQuery) onSearchChange(restore);
        return;
      }
      session.committed = false;
    }
    session.applied = searchQuery;
  }, [isGlobalSearchOpen, searchQuery, onSearchChange]);

  // --- badge + notification derivations (moved with the dismissed ids) -----
  // One alert list feeds the bell, the drawer, the sidebar badges and Clear All.
  // The bell and the panel therefore cannot disagree about low stock, approvals,
  // shipments, orders or BS-calendar coverage (UIX-4).
  const notificationAlerts = useMemo(
    () =>
      buildNotificationAlerts({
        products,
        stock,
        approvalRequests,
        pendingPurchaseOrders,
        shipments,
        branches,
        selectedBranchId,
        dismissedIds: dismissedNotificationIds,
        bsCalendarCoverage,
        bsCalendarSeedTab,
      }),
    [
      products,
      stock,
      approvalRequests,
      pendingPurchaseOrders,
      shipments,
      branches,
      selectedBranchId,
      dismissedNotificationIds,
      bsCalendarCoverage,
      bsCalendarSeedTab,
    ]
  );

  // Dismissed notification ids are shared across the header badge, the sidebar
  // badges and the Notification Center panel, so clearing notifications in the
  // panel also clears the matching badges/menus elsewhere in the app.
  const dismissedSet = new Set(dismissedNotificationIds);
  // KPI counts come from the scoped pending-procurement read, not the whole
  // purchase slices: dismissed PO notifications still subtract by id, while
  // the unpaid bill count is the server-aggregated total for this branch/FY.
  const pendingPoCount = pendingPurchaseOrders.filter(
    (po) => (po.status === 'SENT' || po.status === 'APPROVED') && !dismissedSet.has(`po-${po.id}`)
  ).length;

  const pendingBillCount = unpaidBillCount;

  const activeBranchContext =
    selectedBranchId && selectedBranchId !== 'ALL'
      ? selectedBranchId
      : currentUser?.branchId && currentUser.branchId !== 'ALL'
      ? currentUser.branchId
      : 'ALL';

  const pendingPulloutsCount = stockOperations.filter(
    (op) =>
      op.type === 'PULLOUT' &&
      op.status !== 'RECEIVED' &&
      (activeBranchContext === 'ALL' || op.branchId === activeBranchContext)
  ).length;

  const inTransitShipmentCount =
    shipments.filter(
      (sh) =>
        (sh.status === 'IN_TRANSIT' || sh.status === 'DISPATCHED') &&
        (activeBranchContext === 'ALL' ||
          sh.destinationBranchId === activeBranchContext ||
          sh.sourceBranchId === activeBranchContext) &&
        !dismissedSet.has(`ship-${sh.id}`)
    ).length + pendingPulloutsCount;

  // Lane-scoped pending counts: each receive station's badge only counts the
  // shipments that station can actually receive (warehouse lane incl. pending
  // pullout bins, vs the active branch's inbound transfer lane) instead of one
  // shared in-transit number shown on every receive nav item.
  const isWarehouseDestination = (branchId: string) => {
    const destBranch = branches.find((x) => x.id === branchId);
    return (
      branchId === 'WH001' ||
      Boolean(destBranch?.isHeadquarters || destBranch?.isWarehouse) ||
      (destBranch?.code || '').toUpperCase().startsWith('WH') ||
      /warehouse|head office/i.test(destBranch?.name || '')
    );
  };
  const isPendingShipment = (sh: (typeof shipments)[number]) =>
    (sh.status === 'IN_TRANSIT' || sh.status === 'DISPATCHED') &&
    !dismissedSet.has(`ship-${sh.id}`);
  const warehouseInboundCount =
    shipments.filter(
      (sh) => isPendingShipment(sh) && isWarehouseDestination(sh.destinationBranchId)
    ).length + pendingPulloutsCount;
  const branchInboundCount = shipments.filter(
    (sh) =>
      isPendingShipment(sh) &&
      !isWarehouseDestination(sh.destinationBranchId) &&
      (activeBranchContext === 'ALL' || sh.destinationBranchId === activeBranchContext)
  ).length;

  const lowStockCount = notificationAlerts.filter((alert) => alert.type === 'REORDER').length;
  const pendingApprovalCount = notificationAlerts.filter(
    (alert) => alert.type === 'APPROVAL'
  ).length;

  // Stable overlay actions for screens inside the tab tree (A2). Memoised on the
  // setters, which never change, so opening a modal does not re-render the
  // consumers of this context.
  const overlayActions = useMemo<ShellOverlayActions>(
    () => ({
      openBarcodeScanner: () => openShellOverlay('barcode'),
      openGlobalSearch: () => openShellOverlay('search'),
      openNotifications: () => openShellOverlay('notifications'),
      openProfile: () => openShellOverlay('profile'),
    }),
    [openShellOverlay]
  );

  // A shell overlay is a surface ABOVE the header's account menu: the menu's own
  // Escape handler defers to this flag, so one press closes one thing.
  const isShellOverlayOpen =
    isBarcodeModalOpen || isGlobalSearchOpen || isNotificationOpen || isProfileModalOpen;

  // Global keyboard shortcuts (A2 moved them here with the overlays they open):
  // Alt+H help, Alt+B barcode, Alt+S / Ctrl+K search, Alt+D date mode. They used
  // to live in App and re-rendered the whole tab tree on every key.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Escape closes the overlay on top — handled BEFORE the editing-field
      // guard, because the global search input is exactly where Escape is most
      // likely to be pressed and it must still close the dialog. With no
      // overlay open the key is left alone for the screen underneath.
      if (e.key === 'Escape') {
        const order = overlayOrderRef.current;
        const top = order[order.length - 1];
        if (top) {
          e.preventDefault();
          closeShellOverlay(top);
        }
        return;
      }

      const target = e.target as HTMLElement | null;
      const isEditingField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName || '');
      if (isEditingField) return;
      // While inside the Fiscal Year Closing Wizard, global search & barcode
      // overlays must not be able to open on top of it (focus-hijack guard).
      const closingWizardActive = activeTab === 'fiscal-year-closing';

      // Alt + H -> In-App Help & Documentation Center
      if (e.altKey && (e?.key || '').toLowerCase() === 'h') {
        e.preventDefault();
        onSelectTab('help-documentation');
      }
      // Alt + B -> Barcode Scanner (suppressed while closing wizard is open)
      if (e.altKey && (e?.key || '').toLowerCase() === 'b') {
        e.preventDefault();
        if (!closingWizardActive) toggleShellOverlay('barcode');
      }
      // Alt + S or Ctrl + K -> Global Search (suppressed while closing wizard is open)
      if (
        (e.altKey && (e?.key || '').toLowerCase() === 's') ||
        ((e.ctrlKey || e.metaKey) && (e?.key || '').toLowerCase() === 'k')
      ) {
        e.preventDefault();
        if (!closingWizardActive) toggleShellOverlay('search');
      }
      // Alt + D -> Date Mode Toggle (BS / AD)
      if (e.altKey && (e?.key || '').toLowerCase() === 'd') {
        e.preventDefault();
        onToggleDateMode();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTab, onSelectTab, onToggleDateMode, closeShellOverlay, toggleShellOverlay]);

  // Sibling tabs / toasts can request a tab change (App owns the permission
  // check); the notification panel is shell state, so close it here.
  useEffect(() => {
    const closeNotifications = () => setIsNotificationOpen(false);
    window.addEventListener(NAVIGATE_TAB_EVENT, closeNotifications);
    return () => window.removeEventListener(NAVIGATE_TAB_EVENT, closeNotifications);
  }, []);

  const handleDismissNotification = (id: string) => {
    setDismissedNotificationIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  };

  const handleClearAllNotifications = () => {
    // Same ids the bell counted and the drawer listed — including the BS
    // calendar warning, so "Clear All" cannot leave a stale badge behind.
    const activeIds = notificationAlerts.map((notification) => notification.id);
    setDismissedNotificationIds((prev) => Array.from(new Set([...prev, ...activeIds])));
  };

  return (
    <div
      className="app-shell"
    >
      {/* Header + notices share one anchored block: the notices are absolutely
          positioned below the header, so arriving/leaving never changes the
          workspace's height (the old flex child pushed every screen down and
          back up twice per launch). */}
      <div ref={shellHeaderRef} className="relative z-30 flex-shrink-0">
        {/* Top App Header (Fixed at top) */}
        <Header
          companyProfile={companyProfile}
          currentUser={currentUser}
          rootUser={rootUser}
          onSwitchBackToRoot={onSwitchBackToRoot}
          users={users}
          onSwitchProfile={onSwitchProfile}
          branches={branches}
          selectedBranchId={selectedBranchId}
          onSelectBranch={onSelectBranch}
          dateMode={dateMode}
          onToggleDateMode={onToggleDateMode}
          showDateMode={showDateMode}
          currentFiscalYear={currentFiscalYear}
          fiscalYears={fiscalYears}
          selectedFiscalYearId={selectedFiscalYearId}
          onSelectFiscalYear={onSelectFiscalYear}
          onOpenBarcodeModal={() => openShellOverlay('barcode')}
          onOpenSearchModal={
            activeTab === 'fiscal-year-closing' ? undefined : () => openShellOverlay('search')
          }
          onLogout={onLogout}
          onSwitchUser={onLogin}
          onRefreshData={refreshAllData}
          searchQuery={searchQuery}
          onSearchChange={onSearchChange}
          notificationCount={notificationAlerts.length}
          onToggleTheme={onToggleTheme}
          onToggleSidebar={() => setIsSidebarOpen((prev) => !prev)}
          isSidebarOpen={isSidebarOpen}
          onSelectTab={onSelectTab}
          onOpenNotification={() => toggleShellOverlay('notifications')}
          onOpenProfileModal={() => openShellOverlay('profile')}
          isShellOverlayOpen={isShellOverlayOpen}
        />

        {/* empty:hidden matters: most of the time every banner returns null.
            The stack used to keep its box-shadow while empty, painting a thin
            grey strip under the header that read as a blank banner.

            z-20, BELOW the header's own z-30: a notice is anchored under the
            header, so the header's popovers (the fiscal-year list, the branch
            picker, the account menu) must paint over it. At equal z the later
            sibling won, which put the whole notice on top of an open fiscal-year
            dropdown and clipped its first line.

            md:left-[--sidebar-width]: the strip belongs to the workspace, not to
            the whole window. Without the offset it started at x=0 and the
            sidebar covered its left edge — "PostgreSQL unreachable" read as
            "GRESQL UNREACHABLE" and the Refresh button disappeared. The width is
            published by Sidebar (user-resizable, persisted) as a CSS variable;
            18rem is its default for the first paint. */}
        <div
          id="shell-banner-stack"
          className="absolute inset-x-0 top-full z-20 max-h-[calc(100vh-3.25rem)] overflow-y-auto shadow-lg pointer-events-none empty:hidden md:left-[var(--sidebar-width,18rem)] [&>*]:pointer-events-auto"
        >
          {banners}
        </div>
      </div>

      {/* Main Workspace Layout */}
      <div ref={shellWorkspaceRef} className="flex flex-1 min-h-0 overflow-hidden relative">
        {/* Mobile Backdrop */}
        {isSidebarOpen && (
          <div
            className="fixed inset-0 z-30 bg-black/60 backdrop-blur-xs md:hidden"
            onClick={() => setIsSidebarOpen(false)}
          />
        )}

        {/* Navigation Sidebar (Drawer on Mobile, Static on Desktop).
            md:z-auto drops the drawer's z-40 on desktop: `transform` (from
            translate-x-0) still makes it a stacking context, but at level 0 it
            paints in DOM order and BELOW the header block's z-30 — which is
            what keeps the header's fiscal-year and branch popovers above the
            sidebar once the sidebar is widened. */}
        <div
          className={`fixed inset-y-0 left-0 z-40 transform transition-transform duration-300 ease-in-out md:static md:z-auto md:translate-x-0 ${
            isSidebarOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <Sidebar
            companyProfile={companyProfile}
            currentUser={currentUser}
            branches={branches}
            selectedBranchId={selectedBranchId}
            onSelectBranch={onSelectBranch}
            fiscalYears={fiscalYears}
            selectedFiscalYearId={selectedFiscalYearId}
            onSelectFiscalYear={onSelectFiscalYear}
            activeTab={activeTab}
            onSelectTab={(tab) => {
              onSelectTab(tab);
              setIsSidebarOpen(false); // Auto close sidebar on mobile selection
            }}
            lowStockCount={lowStockCount}
            pendingPoCount={pendingPoCount}
            pendingBillCount={pendingBillCount}
            inTransitShipmentCount={inTransitShipmentCount}
            warehouseInboundCount={warehouseInboundCount}
            branchInboundCount={branchInboundCount}
            pendingApprovalCount={pendingApprovalCount}
            onCloseMobile={() => setIsSidebarOpen(false)}
            permissionsVersion={permissionsVersion}
          />
        </div>

        {/* The workspace is App's element: a shell re-render hands React the
            same object, so the tab tree below it is skipped (A2 + A1). The
            overlay actions sit beside the tree, not in App. */}
        <ShellOverlayProvider value={overlayActions}>{children}</ShellOverlayProvider>
      </div>

      {/* Barcode & Serial Scanner / Printable Label Modal */}
      {isBarcodeModalOpen && (
        <React.Suspense fallback={null}>
          <BarcodeScannerModal
            isOpen={isBarcodeModalOpen}
            onClose={() => setIsBarcodeModalOpen(false)}
            products={products}
            companyProfile={companyProfile}
          />
        </React.Suspense>
      )}

      {/* Global Quick Search Modal */}
      {isGlobalSearchOpen && (
        <React.Suspense fallback={null}>
          <GlobalSearchModal
            isOpen={isGlobalSearchOpen}
            onClose={() => setIsGlobalSearchOpen(false)}
            searchQuery={searchQuery}
            onSearchChange={onSearchChange}
            // TRIM-1: the growing registers are fetched by the modal from the
            // bounded search endpoint; only the small reference tables stay local.
            suppliers={suppliers}
            branches={branches}
            selectedBranchId={selectedBranchId}
            onSelectResult={(tab, filterText) => {
              // A picked result is an applied filter, not a launcher draft: keep
              // the text when the dialog closes (UIX-12).
              searchSessionRef.current.committed = true;
              onSelectTab(tab);
              if (filterText !== undefined) {
                onSearchChange(filterText);
              }
              setIsGlobalSearchOpen(false);
            }}
          />
        </React.Suspense>
      )}

      {/* Realtime Notification & Action Center Modal */}
      {isNotificationOpen && (
        <React.Suspense fallback={null}>
          <NotificationCenter
            isOpen={isNotificationOpen}
            onClose={() => setIsNotificationOpen(false)}
            alerts={notificationAlerts}
            onSelectTab={(tab) => {
              onSelectTab(tab as NavTab);
              setIsNotificationOpen(false);
            }}
            onDismiss={handleDismissNotification}
            onClearAll={handleClearAllNotifications}
          />
        </React.Suspense>
      )}

      {/* User Profile Info & Profile Switching Modal */}
      {isProfileModalOpen && (
        <React.Suspense fallback={null}>
          <ProfileSwitchModal
            isOpen={isProfileModalOpen}
            onClose={() => setIsProfileModalOpen(false)}
            currentUser={currentUser}
            rootUser={rootUser}
            onSwitchBackToRoot={onSwitchBackToRoot}
            users={users}
            branches={branches}
            onSwitchProfile={onSwitchProfile}
            onUpdateProfile={onUpdateProfile}
            onLogoutOtherSessions={onLogoutOtherSessions}
            onLogout={onLogout}
          />
        </React.Suspense>
      )}

      {/* Global API-failure toast (fetchJson broadcasts the intent) */}
      <ToastHost />
    </div>
  );
}
