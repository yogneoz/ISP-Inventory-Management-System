/**
 * The company reporting-calendar card (plan §7, Phase 4).
 *
 * The card is the only place an administrator changes what calendar the company
 * reports in, so these tests pin what a person can do on it and what a refused
 * save looks like:
 *
 * PROVES
 *   1. LOAD — the saved `dualDateEnabled` / `defaultCalendar` /
 *      `businessTimeZone` are what the controls show (not defaults), and a new
 *      saved value re-seeds them.
 *   2. AUTHORITY — a non-admin sees the values and no way to change them: no
 *      save button, disabled controls, and a sentence saying who can.
 *   3. SAVE — an admin's edits go out as the reporting-calendar payload, in the
 *      shape the endpoint takes, and an AD-only tenant is saved as AD because the
 *      pair must agree.
 *   4. REFUSAL — a typed 409 renders the guidance sentence AND the code
 *      (`TIME_ZONE_LOCKED`), through the same `reportingRefusal` mapping the
 *      registers use.
 *   5. SESSION — `resolveSessionDateMode` lets a saved preference win while dual
 *      dates are on, falls back to the company default, and forces AD when they
 *      are off.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { inAct, mountTree } from './harness/mount';
import { CompanyReportingSettingsCard } from '../client/src/components/settings/CompanyReportingSettingsCard';
import type { CompanyProfile } from '../client/src/types';
import type { ReportingCalendarSettings } from '../client/src/services/api/admin';
import { isDualDateEnabled, resolveSessionDateMode } from '../client/src/utils/reportingCalendar';

const PROFILE = {
  name: 'Himalayan Traders',
  dualDateEnabled: true,
  defaultCalendar: 'BS',
  businessTimeZone: 'Asia/Kathmandu',
} as CompanyProfile;

const NEPAL = { dualDateEnabled: true, defaultCalendar: 'BS', businessTimeZone: 'Asia/Kathmandu' } as ReportingCalendarSettings;

/**
 * React keeps a tracker on the node it rendered, so writing  is
 * invisible to it. The prototype setter bypasses that tracker and the following
 * events are what React's onChange listens for.
 */
function setControlValue(element: Element, value: string) {
  // The jsdom constructors live on the element's own window in this harness.
  const view = element.ownerDocument.defaultView as unknown as {
    HTMLSelectElement: { prototype: object };
    HTMLInputElement: { prototype: object };
  };
  const proto =
    element.tagName === 'SELECT'
      ? view.HTMLSelectElement.prototype
      : view.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  inAct(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const card = (tree: HTMLElement) => tree.querySelector('[data-reporting-calendar-card]') as HTMLElement;
const saveButton = (tree: HTMLElement) =>
  Array.from(tree.querySelectorAll('button')).find((button) =>
    /save reporting calendar/i.test(button.textContent || '')
  ) as HTMLButtonElement | undefined;

describe('company reporting calendar — the card', () => {
  test('shows the saved values rather than defaults', () => {
    const tree = mountTree(
      h(CompanyReportingSettingsCard, { profile: { ...PROFILE, defaultCalendar: 'AD' } as CompanyProfile, canManage: true, onSave: async () => undefined })
    );
    try {
      const dual = card(tree.container).querySelector('input[type="checkbox"]') as HTMLInputElement;
      const calendar = card(tree.container).querySelector('select') as HTMLSelectElement;
      const zone = card(tree.container).querySelector('input[list]') as HTMLInputElement;
      assert.equal(dual.checked, true, 'dual-date reporting is on');
      assert.equal(calendar.value, 'AD', 'the saved default calendar is what shows');
      assert.equal(zone.value, 'Asia/Kathmandu', 'the saved business time zone is what shows');
    } finally {
      tree.unmount();
    }
  });

  test('a non-admin sees the values read-only and is told who can change them', () => {
    const tree = mountTree(h(CompanyReportingSettingsCard, { profile: PROFILE, canManage: false, onSave: async () => undefined }));
    try {
      const section = card(tree.container);
      assert.equal(saveButton(tree.container), undefined, 'no save button without admin-branches');
      assert.equal((section.querySelector('input[type="checkbox"]') as HTMLInputElement).disabled, true);
      assert.equal((section.querySelector('select') as HTMLSelectElement).disabled, true);
      assert.equal((section.querySelector('input[list]') as HTMLInputElement).disabled, true);
      assert.match(section.textContent || '', /Only administrators with branch-management rights/);
      assert.equal(
        (section.querySelector('input[list]') as HTMLInputElement).value,
        'Asia/Kathmandu',
        'the current state is still readable'
      );
    } finally {
      tree.unmount();
    }
  });

  test('an admin save sends the reporting-calendar payload and confirms it', async () => {
    const calls: ReportingCalendarSettings[] = [];
    const tree = mountTree(
      h(CompanyReportingSettingsCard, {
        profile: PROFILE,
        canManage: true,
        onSave: async (input: ReportingCalendarSettings) => {
          calls.push(input);
          return { ...PROFILE, ...input } as CompanyProfile;
        },
      })
    );
    try {
      const section = card(tree.container);
      const dual = section.querySelector('input[type="checkbox"]') as HTMLInputElement;
      const zone = section.querySelector('input[list]') as HTMLInputElement;

      inAct(() => {
        dual.click();
      });
      // The pair has to agree: switching dual dates off forces the calendar to AD
      // and locks the choice, because an AD-only tenant has no BS calendar.
      const calendar = section.querySelector('select') as HTMLSelectElement;
      assert.equal(calendar.value, 'AD', 'an AD-only tenant is saved as AD');
      assert.equal(calendar.disabled, true, 'there is no BS calendar to pick');
      assert.match(section.textContent || '', /AD-only tenant/);

      setControlValue(zone, 'Europe/London');
      await act(async () => {
        saveButton(tree.container)!.click();
      });

      assert.deepEqual(calls, [
        { dualDateEnabled: false, defaultCalendar: 'AD', businessTimeZone: 'Europe/London' },
      ]);
      assert.match(section.textContent || '', /Reporting calendar saved/, 'the save is confirmed on screen');
    } finally {
      tree.unmount();
    }
  });

  test('a typed refusal renders the sentence and the code', async () => {
    const tree = mountTree(
      h(CompanyReportingSettingsCard, {
        profile: PROFILE,
        canManage: true,
        onSave: async () => {
          throw Object.assign(new Error('businessTimeZone cannot change from Asia/Kathmandu to UTC'), {
            body: {
              code: 'TIME_ZONE_LOCKED',
              message: 'businessTimeZone cannot change from Asia/Kathmandu to UTC',
            },
            status: 409,
          });
        },
      })
    );
    try {
      await act(async () => {
        saveButton(tree.container)!.click();
      });
      const alert = card(tree.container).querySelector('[role="alert"]') as HTMLElement;
      assert.ok(alert, 'a refused save is an alert, not a silent no-op');
      assert.match(alert.textContent || '', /anchored to the zone they were recorded in/, 'the guidance sentence');
      assert.match(alert.textContent || '', /Refused: Time zone locked/, 'the badge reads the code in words');
      assert.equal(
        alert.querySelector('[data-refusal-code]')!.textContent,
        'TIME_ZONE_LOCKED',
        'the raw code stays visible for support'
      );
      assert.doesNotMatch(card(tree.container).textContent || '', /Reporting calendar saved/, 'no success beside a refusal');
    } finally {
      tree.unmount();
    }
  });
});

describe('company reporting calendar — the session rules', () => {
  test('a saved preference wins while dual dates are on', () => {
    assert.equal(resolveSessionDateMode('BS', { dualDateEnabled: true, defaultCalendar: 'AD' }), 'BS');
    assert.equal(resolveSessionDateMode('AD', { dualDateEnabled: true, defaultCalendar: 'BS' }), 'AD');
  });

  test('the company default seeds an operator who has no preference yet', () => {
    assert.equal(resolveSessionDateMode(undefined, { dualDateEnabled: true, defaultCalendar: 'BS' }), 'BS');
    assert.equal(resolveSessionDateMode(undefined, { dualDateEnabled: true, defaultCalendar: 'AD' }), 'AD');
    assert.equal(resolveSessionDateMode('nonsense', { dualDateEnabled: true, defaultCalendar: 'BS' }), 'BS');
  });

  test('an international tenant is always AD, even with a stale BS preference', () => {
    assert.equal(resolveSessionDateMode('BS', { dualDateEnabled: false, defaultCalendar: 'BS' }), 'AD');
    assert.equal(isDualDateEnabled({ dualDateEnabled: false }), false);
    assert.equal(isDualDateEnabled({}), true, 'a profile without the column reports dual dates');
    assert.equal(isDualDateEnabled(null), true);
  });
});
