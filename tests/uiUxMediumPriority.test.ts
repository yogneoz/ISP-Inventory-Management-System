/**
 * UI/UX medium-priority fixes — the three findings that changed what an
 * operator sees on a posting/review screen.
 *
 * PROVES:
 *   - the header bell, Notification Center and Clear All read one alert list,
 *     including order alerts and the shared dismissed ids (UIX-4),
 *   - the bell has a real accessible name instead of its badge number,
 *   - Create Purchase Bill starts with NO supplier and NO fabricated bill
 *     number, and both controls stay required (UIX-6),
 *   - clicking the login form's visible Sign In button — not just dispatching
 *     a submit event — reaches the handler that issues POST /api/auth/login,
 *   - the purchase-bill action cell is pinned to the right edge and dates
 *     render compactly with the full BS/AD pair in the tooltip (UIX-5),
 *   - the sign-in stylesheet defines and overrides the login theme variables
 *     in light and dark mode, and the backdrop keeps the tilted rising chart.
 */
import { test, describe, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act, createElement as h } from 'react';
import { mountTree } from './harness/mount';
import { DarkModeProvider } from '../client/src/contexts/DarkModeContext';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { AppShell } from '../client/src/components/layout/AppShell';
import { Sidebar } from '../client/src/components/layout/Sidebar';
import { LoginModal } from '../client/src/components/common/LoginModal';
import { PurchaseInvoiceForm } from '../client/src/features/procurement/PurchaseInvoiceForm';
import { PurchaseInvoices } from '../client/src/features/procurement/PurchaseInvoices';
import { api } from '../client/src/services/api';
import { formatDualDate } from '../client/src/utils/nepaliCalendar';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { messages, t, navLabel, navGroupLabel, getUiLanguage, setUiLanguage, translateCommonError, UI_LANGUAGE_STORAGE_KEY } from '../client/src/i18n';

const user = {
  id: 'u-medium',
  email: 'medium@example.com',
  name: 'Medium Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: ['ALL'],
} as any;

const branches = [{ id: 'b1', code: 'B1', name: 'Main Branch', location: 'Kathmandu' }] as any[];

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value'
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

describe('UIX-7/9 — the rail fits its labels and names the active page', () => {
  test('long labels wrap with a tooltip and the active item exposes aria-current', () => {
    const baseProps = {
      companyProfile: null,
      currentUser: user,
      branches,
      selectedBranchId: 'ALL',
      onSelectBranch: () => {},
      fiscalYears: [],
      selectedFiscalYearId: '',
      onSelectFiscalYear: () => {},
      lowStockCount: 0,
      pendingPoCount: 0,
      pendingBillCount: 0,
      inTransitShipmentCount: 0,
      onCloseMobile: () => {},
    } as any;
    const tree = mountTree(
      h(Sidebar, {
        ...baseProps,
        activeTab: 'purchase-list',
        onSelectTab: () => {},
      })
    );

    try {
      const current = [...tree.container.querySelectorAll('[aria-current="page"]')];
      assert.equal(current.length, 1, 'exactly one navigation item may be current');
      const active = current[0] as HTMLButtonElement;
      assert.match(active.textContent || '', /Purchase Bills Register/);

      const label = active.querySelector('span') as HTMLSpanElement;
      // The rail is user-resizable now (240px minimum), so a long label wraps
      // instead of disappearing behind an ellipsis.
      assert.match(label.className, /\bbreak-words\b/, 'a long menu label wraps inside the rail');
      assert.doesNotMatch(label.className, /\btruncate\b/, 'the label tail must stay readable');
      assert.equal(label.getAttribute('title'), 'Purchase Bills Register');

      // The group holding the current page is expanded and says so.
      const expandedGroup = [...tree.container.querySelectorAll('button[aria-expanded="true"]')].find(
        (button) => /Procurement & Purchasing/.test(button.textContent || '')
      );
      assert.ok(expandedGroup, 'the active group must be expanded');

      tree.rerender(
        h(Sidebar, {
          ...baseProps,
          activeTab: 'help-documentation',
          onSelectTab: () => {},
        })
      );
      const moved = [...tree.container.querySelectorAll('[aria-current="page"]')];
      assert.equal(moved.length, 1);
      assert.match(moved[0].textContent || '', /Help Center & Manual/);
    } finally {
      tree.unmount();
    }
  });
});

describe('UIX-8 — login keyboard order and error announcement', () => {
  const original = api.getSetupStatus;

  beforeEach(() => {
    api.getSetupStatus = (async () => ({
      hasSuperAdmin: true,
      userCount: 1,
      isFirstLaunch: false,
    })) as any;
  });

  afterEach(() => {
    api.getSetupStatus = original;
  });

  test('password precedes Forgot Password in DOM and a failure is a described live alert', async () => {
    const tree = mountTree(
      h(LoginModal, {
        onLoginSuccess: async () => {
          throw new Error('Invalid email or password.');
        },
      })
    );

    try {
      await settle();
      const form = tree.container.querySelector('form') as HTMLFormElement;
      const email = tree.container.querySelector('#login-email') as HTMLInputElement;
      const password = tree.container.querySelector('#login-password') as HTMLInputElement;
      const forgot = [...tree.container.querySelectorAll('button')].find((button) =>
        /Forgot Password\?/.test(button.textContent || '')
      ) as HTMLButtonElement;
      assert.ok(form && email && password && forgot, 'the login form must render its controls');

      const focusables = [...form.querySelectorAll<HTMLElement>('input, button')];
      assert.ok(
        focusables.indexOf(password) < focusables.indexOf(forgot),
        'Tab must reach the password field before Forgot Password'
      );
      assert.equal(
        tree.container.querySelector('label[for="login-password"]')?.textContent?.trim(),
        'Password'
      );

      setInputValue(email, 'operator@example.com');
      setInputValue(password, 'wrong-password');
      await act(async () => {
        form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const alert = tree.container.querySelector('[role="alert"]') as HTMLElement | null;
      assert.ok(alert, 'a failed sign-in must be announced as an alert');
      assert.equal(alert!.id, 'login-error');
      assert.match(alert!.textContent || '', /Invalid email or password/);
      assert.equal(email.getAttribute('aria-invalid'), 'true');
      assert.equal(password.getAttribute('aria-invalid'), 'true');
      assert.equal(email.getAttribute('aria-describedby'), 'login-error');
      assert.equal(password.getAttribute('aria-describedby'), 'login-error');
    } finally {
      tree.unmount();
    }
  });

  /**
   * The click path, not only the submit event.
   *
   * Every other test here dispatches `submit` on the form directly, which
   * cannot fail if the button is the wrong type, disabled, outside the form, or
   * blocked by native constraint validation. A sign-in that "does nothing" is
   * exactly that class: the handler is fine, but no submit event is ever
   * produced. This walks the user's actual action — fill both fields, click the
   * visible Sign In button — and requires the credentials to reach the handler
   * (which is what issues POST /api/auth/login) with the form's default action
   * suppressed.
   */
  test('clicking the submit button issues the sign-in request, with native validation satisfied', async () => {
    const calls: Array<[string, string]> = [];
    const tree = mountTree(
      h(LoginModal, {
        onLoginSuccess: async (email: string, pass: string) => {
          calls.push([email, pass]);
        },
      })
    );

    try {
      await settle();
      const form = tree.container.querySelector('form') as HTMLFormElement;
      const email = tree.container.querySelector('#login-email') as HTMLInputElement;
      const password = tree.container.querySelector('#login-password') as HTMLInputElement;
      const submit = [...tree.container.querySelectorAll('button')].find(
        (button) => button.type === 'submit'
      ) as HTMLButtonElement;

      assert.ok(form && email && password && submit, 'the login form must render its controls');
      assert.equal(submit.type, 'submit', 'a type="button" would never produce a submit event');
      assert.equal(submit.disabled, false, 'a disabled button swallows the click');

      setInputValue(email, 'operator@example.com');
      setInputValue(password, 'Demo@123');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.equal(
        form.checkValidity(),
        true,
        'the typed credentials must satisfy the required/email rules, or the browser blocks submit with no request'
      );

      // React's handler must cancel the form's own navigation: a native post
      // would reload the page and throw away the session the click just made.
      let navigationCancelled = false;
      const observe = (event: Event) => {
        navigationCancelled = event.defaultPrevented;
      };
      document.addEventListener('submit', observe);
      await act(async () => {
        submit.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      document.removeEventListener('submit', observe);

      assert.deepEqual(
        calls,
        [['operator@example.com', 'Demo@123']],
        'clicking Sign In must reach onLoginSuccess with the typed credentials'
      );
      assert.equal(navigationCancelled, true, 'the submit handler must cancel the native form post');
    } finally {
      tree.unmount();
    }
  });

  test('throttling warns before the cutoff and gets a countdown, not a credential error', async () => {
    const submitWith = async (
      tree: any,
      failure: () => Error
    ) => {
      const form = tree.container.querySelector('form') as HTMLFormElement;
      setInputValue(tree.container.querySelector('#login-email') as HTMLInputElement, 'operator@example.com');
      setInputValue(tree.container.querySelector('#login-password') as HTMLInputElement, 'wrong-password');
      await act(async () => {
        form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    // One attempt left: a warning, before anything is blocked.
    const warningTree = mountTree(
      h(LoginModal, {
        onLoginSuccess: async () => {
          const err: any = new Error('Invalid email or password.');
          err.status = 401;
          err.attemptsRemaining = 1;
          throw err;
        },
      })
    );
    try {
      await settle();
      await submitWith(warningTree, () => new Error('unused'));
      const warning = warningTree.container.querySelector('#login-attempts-warning') as HTMLElement | null;
      assert.ok(warning, 'a low attempt count must warn before the cutoff');
      assert.match(warning!.textContent || '', /1 attempt left/i);
      assert.match(warning!.textContent || '', /administrator can release/i);
    } finally {
      warningTree.unmount();
    }

    // Blocked: its own panel, a disabled submit and a live countdown.
    const lockedTree = mountTree(
      h(LoginModal, {
        onLoginSuccess: async () => {
          const err: any = new Error('Too many attempts. Please try again in 42 seconds.');
          err.status = 429;
          err.retryAfterSec = 42;
          throw err;
        },
      })
    );
    try {
      await settle();
      await submitWith(lockedTree, () => new Error('unused'));
      const panel = lockedTree.container.querySelector('#login-locked') as HTMLElement | null;
      assert.ok(panel, 'a 429 must render the countdown panel');
      assert.match(panel!.textContent || '', /try again in\s*4[0-2]s/i);
      const submit = lockedTree.container.querySelector('button[type="submit"]') as HTMLButtonElement;
      assert.equal(submit.disabled, true, 'the submit button must stay disabled while blocked');
      assert.match(submit.textContent || '', /Retry in 4[0-2]s/i);
      assert.equal(
        lockedTree.container.querySelector('#login-error'),
        null,
        'a throttle must not be presented as a wrong password'
      );
    } finally {
      lockedTree.unmount();
      try {
        sessionStorage.removeItem('inventory_login_lock_until');
      } catch {
        /* jsdom without storage */
      }
    }
  });

  test('the restyle keeps the shell, card, primary action and backdrop in both themes', async () => {
    try {
      for (const theme of ['light', 'dark'] as const) {
        window.localStorage.setItem('inventory_theme', theme);
        const tree = mountTree(
          h(
            DarkModeProvider,
            null,
            h(LoginModal, {
              onLoginSuccess: async () => {},
            })
          )
        );

        try {
          await settle();
          const shell = tree.container.querySelector('.login-shell');
          assert.ok(shell, 'the sign-in page must keep its .login-shell wrapper');
          assert.ok(shell!.querySelector('.login-card'), 'the sign-in card must keep .login-card');
          assert.ok(
            shell!.querySelector('.login-primary'),
            'the primary button must keep .login-primary'
          );

          const backdrop = shell!.querySelector('.login-art[aria-hidden="true"]');
          assert.ok(backdrop, 'the backdrop wrapper must stay .login-art with aria-hidden="true"');
          assert.ok(
            backdrop!.querySelector('svg[viewBox="0 0 1480 672"]'),
            'the backdrop SVG must keep viewBox 0 0 1480 672'
          );
        } finally {
          tree.unmount();
        }
      }
    } finally {
      window.localStorage.removeItem('inventory_theme');
      document.documentElement.classList.remove('dark');
    }
  });
});

describe('UIX-10 — sign-in theme rules and tilted chart stay pinned', () => {
  const read = (relativePath: string): string =>
    fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');

  const ruleBody = (css: string, selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(match, `the stylesheet must define a ${selector} rule`);
    return match![1];
  };

  const declarations = (body: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      out.set(match[1], match[2].trim());
    }
    return out;
  };

  test('the stylesheet defines light and dark login variables on .login-shell and the rising chart keeps its tilt', () => {
    const css = read('client/src/index.css');
    const backdrop = read('client/src/components/common/LoginBackdrop.tsx');

    const light = declarations(ruleBody(css, '.login-shell'));
    const dark = declarations(ruleBody(css, '.dark .login-shell'));

    // Login-only surface and backdrop variables. Both selectors must define
    // each one and the dark selector must override it: dropping an override
    // would let the dark card or backdrop fall back to light colors.
    const themed = [
      '--login-line',
      '--login-line-strong',
      '--login-accent',
      '--login-art-fill',
      '--login-art-fill-side',
      '--login-card-bg',
      '--login-card-border',
      '--login-card-shadow',
      '--login-input-bg',
      '--login-input-border',
      '--login-btn-shadow',
    ];
    for (const name of themed) {
      assert.ok(light.has(name), `light .login-shell must define ${name}`);
      assert.ok(dark.has(name), `dark .login-shell must override ${name}`);
      assert.notEqual(
        dark.get(name),
        light.get(name),
        `${name} must differ between the light and dark sign-in themes`
      );
    }

    assert.equal(light.get('--login-line'), '#b9c5e0');
    assert.equal(dark.get('--login-line'), '#2c3f63');
    assert.equal(light.get('--login-accent'), '#2f7f9e');
    assert.equal(dark.get('--login-accent'), '#5b97b3');
    assert.equal(light.get('--login-input-bg'), 'rgba(244, 247, 253, 0.92)');
    assert.equal(dark.get('--login-input-bg'), 'rgba(9, 16, 34, 0.78)');

    assert.ok(
      backdrop.includes('<g transform="matrix(1 0.56 0 1 1344 340)">'),
      'the rising chart must stay tilted onto the floor grid via matrix(1 0.56 0 1 1344 340)'
    );
  });
});

describe('UIX-4 — one notification source for badge, drawer and Clear All', () => {
  test('order alerts are counted once and dismissing/Clear All move every surface together', async () => {
    const product = {
      id: 'p1',
      name: 'Low Router',
      sku: 'LR-1',
      category: 'Routers',
      unit: 'Pcs',
      sellingPrice: 100,
      costPrice: 50,
      minReorderLevel: 5,
      trackingType: 'QUANTITY_ONLY',
      requiresSerialTracking: false,
    } as any;
    const stock = [
      { id: 's1', productId: 'p1', branchId: 'b1', quantityOnHand: 1, minReorderLevel: 5 },
    ] as any[];
    const purchaseOrder = {
      id: 'po1',
      poNumber: 'PO-1',
      supplierName: 'Acme Supplier',
      status: 'SENT',
      totalAmount: 1000,
      branchId: 'b1',
      orderDateAD: '2026-10-01',
      items: [],
    } as any;

    const tree = mountTree(
      h(
        DarkModeProvider,
        null,
        h(BootstrapDataProvider, { initial: { companyProfile: null, users: [user], branches, products: [product], stock, purchaseOrders: [purchaseOrder], purchaseInvoices: [], stockOperations: [], approvalRequests: [], suppliers: [] } }, h(AppShell, {
          currentUser: user,
          rootUser: null,
          onSwitchBackToRoot: async () => {},
          onSwitchProfile: async () => {},
          onUpdateProfile: async () => {},
          onLogout: () => {},
          onLogin: async () => {},
          refreshAllData: () => {},
          permissionsVersion: 0,
          onToggleTheme: () => {},
          selectedBranchId: 'ALL',
          onSelectBranch: () => {},
          dateMode: 'AD',
          onToggleDateMode: () => {},
          currentFiscalYear: '2082/83',
          fiscalYears: [],
          selectedFiscalYearId: '',
          onSelectFiscalYear: () => {},
          activeTab: 'dashboard',
          onSelectTab: () => {},
          searchQuery: '',
          onSearchChange: () => {},
          pendingPurchaseOrders: [purchaseOrder],
          unpaidBillCount: 0,
          shipments: [],
          bsCalendarCoverage: null,
          bsCalendarSeedTab: 'bs-calendar',
          banners: null,
          children: h('main', null, 'workspace'),
        } as any))
      )
    );

    try {
      const bell = tree.container.querySelector(
        '[data-shell-trigger="notifications"]'
      ) as HTMLButtonElement | null;
      assert.ok(bell, 'the header must render the notification bell');
      assert.equal(
        bell!.getAttribute('aria-label'),
        'Notifications, 2 active',
        'the bell must name itself with the count, and include the order alert'
      );

      act(() => bell!.click());
      await settle();
      assert.match(
        tree.container.textContent || '',
        /2 Active/,
        'the drawer must show the same two alerts the bell announced'
      );
      assert.match(tree.container.textContent || '', /PO-1/);

      const dismiss = tree.container.querySelector(
        'button[title="Dismiss"]'
      ) as HTMLButtonElement | null;
      assert.ok(dismiss, 'the drawer must offer a dismiss action');
      act(() => dismiss!.click());
      await settle();
      assert.equal(
        bell!.getAttribute('aria-label'),
        'Notifications, 1 active',
        'dismissing one alert must move the bell count too'
      );
      assert.match(tree.container.textContent || '', /1 Active/);

      const clearAll = [...tree.container.querySelectorAll('button')].find(
        (button) => (button.textContent || '').trim() === 'Clear All'
      ) as HTMLButtonElement;
      assert.ok(clearAll, 'Clear All must be available while an alert remains');
      act(() => clearAll.click());
      await settle();
      assert.equal(bell!.getAttribute('aria-label'), 'Notifications, none active');
      assert.match(tree.container.textContent || '', /All caught up!/);
    } finally {
      tree.unmount();
    }
  });
});

describe('UIX-6 — Create Purchase Bill has no fabricated defaults', () => {
  const original = api.getPurchaseOrders;

  beforeEach(() => {
    api.getPurchaseOrders = (async () => ({
      data: [],
      totalItems: 0,
      page: 1,
      pageSize: 200,
    })) as any;
  });

  afterEach(() => {
    api.getPurchaseOrders = original;
  });

  test('supplier and vendor bill number start empty and stay required', async () => {
    const tree = mountTree(
      h(
        DialogProvider as any,
        null,
        h(PurchaseInvoiceForm, {
          currentUser: user,
          products: [],
          branches,
          suppliers: [
            { id: 'sup1', name: 'Example Supplier 1' },
            { id: 'sup2', name: 'Other Supplier' },
          ] as any[],
          selectedBranchId: 'b1',
          fiscalYearStartAD: '2026-07-17',
          fiscalYearEndAD: '2027-07-16',
          dateMode: 'AD',
          onCreateInvoice: async () => {},
          onSaved: () => {},
          onClose: () => {},
        } as any)
      )
    );

    try {
      await settle();
      const supplier = tree.container.querySelector('#pi-supplier-input') as HTMLInputElement | null;
      const billNumber = tree.container.querySelector(
        '#pi-vendor-bill-number'
      ) as HTMLInputElement | null;
      assert.ok(supplier, 'the form must render the supplier picker');
      assert.ok(billNumber, 'the form must render the vendor bill number');

      assert.equal(supplier!.value, '', 'no supplier may be preselected');
      assert.match(
        supplier!.getAttribute('placeholder') || '',
        /Select supplier/,
        'the empty state must ask the operator to select'
      );
      assert.equal(supplier!.required, true, 'the supplier remains required');

      assert.equal(billNumber!.value, '', 'no bill number may be fabricated');
      assert.match(
        billNumber!.getAttribute('placeholder') || '',
        /supplier's bill/i,
        'the placeholder must describe the supplier document'
      );
      assert.equal(billNumber!.required, true, 'the supplier bill number remains required');
    } finally {
      tree.unmount();
    }
  });
});

describe('UIX-5 — purchase-bill actions stay reachable', () => {
  const original = api.getPurchaseInvoices;

  beforeEach(() => {
    const invoice = {
      id: 'inv1',
      invoiceNumber: 'PI-1',
      vendorBillNumber: 'VB-1',
      supplierName: 'Acme Supplier',
      branchId: 'b1',
      poReferenceId: '',
      invoiceDateAD: '2026-10-01',
      taxableAmount: 100,
      vatAmount: 13,
      grandTotal: 113,
      amountPaid: 0,
      paymentStatus: 'UNPAID',
      items: [{ productName: 'Router', quantity: 1 }],
    } as any;
    api.getPurchaseInvoices = (async () => ({
      data: [invoice],
      items: [invoice],
      nextCursor: null,
      hasMore: false,
      totalItems: 1,
      sums: { taxable: 100, vat: 13, grand: 113, unpaid: 113 },
    })) as any;
  });

  afterEach(() => {
    api.getPurchaseInvoices = original;
  });

  test('the action cell is sticky at the right edge and dates stay one line', async () => {
    const tree = mountTree(
      h(
        DialogProvider as any,
        null,
        h(BootstrapDataProvider, { initial: { companyProfile: null, products: [], branches, suppliers: [], stock: [], purchaseOrders: [] } }, h(PurchaseInvoices, {
          currentUser: user,
          invoices: [],
          selectedBranchId: 'ALL',
          fiscalYearStartAD: '2026-07-17',
          fiscalYearEndAD: '2027-07-16',
          dateMode: 'AD',
          onCreateInvoice: async () => {},
          onRecordPayment: async () => {},
          onDeleteInvoice: async () => {},
        } as any))
      )
    );

    try {
      await settle();
      const view = tree.container.querySelector(
        'button[aria-label="View bill PI-1"]'
      ) as HTMLButtonElement | null;
      assert.ok(view, 'the row must render its view action');
      const actionCell = view!.closest('td') as HTMLTableCellElement;
      assert.match(actionCell.className, /\bsticky\b/);
      assert.match(actionCell.className, /\bright-0\b/);
      assert.ok(
        tree.container.querySelector('button[aria-label="View products on PI-1"]'),
        'the products action must render in the same pinned cell'
      );

      const fullDate = formatDualDate('2026-10-01', 'AD');
      const dateCell = [...tree.container.querySelectorAll('td')].find(
        (cell) => (cell.querySelector('[title]') as HTMLElement | null)?.getAttribute('title') === fullDate
      ) as HTMLTableCellElement | undefined;
      assert.ok(dateCell, 'the bill date cell must carry the full BS/AD pair in its tooltip');
      assert.equal(
        (dateCell!.querySelector('[title]') as HTMLElement).textContent,
        fullDate.split(' (')[0],
        'the visible cell must show the compact primary date'
      );
    } finally {
      tree.unmount();
    }
  });
});


describe('Nepali UI pilot — login, navigation and common errors', () => {
  afterEach(() => {
    try {
      window.localStorage.removeItem(UI_LANGUAGE_STORAGE_KEY);
    } catch {
      /* jsdom without storage */
    }
  });

  test('every English message has a Nepali message and English stays the default', () => {
    for (const key of Object.keys(messages.en) as Array<keyof typeof messages.en>) {
      assert.ok(messages.ne[key], `missing Nepali text for ${key}`);
      assert.notEqual(messages.ne[key], messages.en[key], `Nepali text for ${key} must be translated`);
    }
    assert.equal(getUiLanguage(), 'en');
    assert.equal(t('login.submit', 'en'), 'Sign In to System');
    assert.equal(t('login.submit', 'ne'), 'प्रणालीमा साइन इन गर्नुहोस्');
    assert.equal(t('login.retryIn', 'ne', { seconds: 12 }), '12 सेकेन्डमा पुनः प्रयास गर्नुहोस्');
  });

  test('navigation labels and common errors translate, unknown errors stay as sent', () => {
    assert.equal(navLabel('Create Sales Invoice', 'en'), 'Create Sales Invoice');
    assert.equal(navLabel('Create Sales Invoice', 'ne'), 'बिक्री इनभ्वाइस बनाउनुहोस्');
    assert.equal(navGroupLabel('Sales & Customers', 'ne'), 'बिक्री र ग्राहक');
    assert.equal(navLabel('Unmapped screen', 'ne'), 'Unmapped screen');
    assert.equal(translateCommonError('Failed to fetch', 'ne'), messages.ne['error.network']);
    assert.equal(translateCommonError('Invalid email or password.', 'ne'), messages.ne['error.invalidCredentialsShort']);
    assert.equal(translateCommonError('Invalid email or password.', 'en'), 'Invalid email or password.');
    assert.equal(translateCommonError('Invoice #42 is locked', 'ne'), 'Invoice #42 is locked');
  });

  test('the login screen switches to Nepali and persists the choice', async () => {
    const tree = mountTree(
      h(LoginModal, {
        onLoginSuccess: async () => {},
      })
    );
    try {
      await settle();
      const toggle = tree.container.querySelector('button[data-language-toggle]') as HTMLButtonElement | null;
      assert.ok(toggle, 'the login screen must offer a language toggle');
      const submit = () => tree.container.querySelector('button[type="submit"]') as HTMLButtonElement;
      assert.match(submit().textContent || '', /Sign In to System/);
      await act(async () => {
        toggle!.click();
      });
      assert.equal(window.localStorage.getItem(UI_LANGUAGE_STORAGE_KEY), 'ne');
      assert.match(submit().textContent || '', /प्रणालीमा साइन इन गर्नुहोस्/);
      assert.ok(tree.container.querySelector('#login-email'), 'login field IDs stay stable');
      await act(async () => {
        toggle!.click();
      });
      assert.equal(window.localStorage.getItem(UI_LANGUAGE_STORAGE_KEY), 'en');
      assert.match(submit().textContent || '', /Sign In to System/);
    } finally {
      tree.unmount();
    }
  });
});


describe('real-browser smoke and accessibility tooling stay wired', () => {
  const read = (relativePath: string): string =>
    fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');

  test('the browser smoke script logs in, posts an invoice and checks stock and journal', () => {
    const script = read('scripts/browser_smoke.mjs');
    const helpers = read('scripts/browser_helpers.mjs');
    for (const required of [
      '/sales/invoices/new',
      'Post Invoice',
      'Confirm',
      '/api/sales-invoices',
      '/api/stock',
      '/api/accounting/journals',
      'SALES_INVOICE',
      'launchBrowser',
      'attachErrorCapture',
      'CREATE DATABASE',
      'DROP DATABASE',
      'inventory_smoke_',
      'seed_verification_data.ts',
      'isolated',
    ]) {
      assert.ok((script + helpers).includes(required), `browser smoke tooling is missing ${required}`);
    }
    assert.match(helpers, /playwright-core/);
    assert.match(helpers, /google-chrome/);
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.scripts['smoke:browser'], 'node scripts/browser_smoke.mjs');
    assert.ok(pkg.devDependencies['playwright-core'], 'playwright-core must be a declared devDependency');
  });

  test('the axe audit covers ten screens and the manual checklist names every check', () => {
    const script = read('scripts/accessibility_audit.mjs');
    const checklist = read('docs/accessibility-checklist.md');
    assert.match(script, /axe-core/);
    assert.match(script, /wcag2a/);
    assert.match(script, /wcag21aa/);
    const screenCount = (script.match(/path: '\//g) || []).length;
    assert.ok(screenCount >= 10, `the axe audit must cover at least ten screens, found ${screenCount}`);
    for (const pathRequired of [
      '/dashboard',
      '/sales/invoices/new',
      '/sales/invoices',
      '/purchasing/invoices/new',
      '/purchasing/invoices',
      '/inventory/stock',
      '/finance/accounting/journal-entry',
      '/finance/accounting',
      '/finance/ledger/customers',
      '/service/work-orders',
    ]) {
      assert.ok(script.includes(`'${pathRequired}'`), `axe audit is missing ${pathRequired}`);
      assert.ok(checklist.includes(pathRequired), `manual checklist is missing ${pathRequired}`);
    }
    for (const check of ['Keyboard only', '200% zoom', 'Screen reader', 'Firefox and Safari', 'Touch', 'Print']) {
      assert.ok(checklist.includes(check), `manual checklist is missing ${check}`);
    }
    assert.match(script, /width: 720/);
    assert.match(script, /scrollWidth > window\.innerWidth/);
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.scripts['check:accessibility'], 'node scripts/accessibility_audit.mjs');
    assert.ok(pkg.devDependencies['axe-core'], 'axe-core must be a declared devDependency');
  });
});
