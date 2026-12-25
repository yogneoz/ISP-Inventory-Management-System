# Accessibility manual checklist — ten busiest screens

`npm run check:accessibility` covers automated axe-core WCAG 2.0/2.1 A/AA checks
(including colour contrast) and a 720px viewport check for 200% zoom overflow.
Automated rules catch only part of the barriers. A person must complete the
checks below on each of the ten screens before this list is signed off.

Run the automated checker first:

```bash
npm run check:accessibility -- --out docs/accessibility-audit-2026-12-24.md
```

The latest automated output is recorded in `docs/accessibility-audit-2026-12-24.md`.
The ten screens (same order as `scripts/accessibility_audit.mjs`):

| # | Screen | Canonical path |
| --- | --- | --- |
| 1 | Inventory Dashboard | `/dashboard` |
| 2 | Create Sales Invoice | `/sales/invoices/new` |
| 3 | Sales Invoices Register | `/sales/invoices` |
| 4 | Create Purchase Bill | `/purchasing/invoices/new` |
| 5 | Purchase Bills Register | `/purchasing/invoices` |
| 6 | All Available Stock | `/inventory/stock` |
| 7 | Journal Entry | `/finance/accounting/journal-entry` |
| 8 | Trial Balance | `/finance/accounting` |
| 9 | Customer Ledger & Receivables | `/finance/ledger/customers` |
| 10 | Field Work Orders | `/service/work-orders` |

## How to check each screen

Mark each cell `Pass`, `Fail` (add the issue link), or `N/A` with a reason.
Record the browser, OS, zoom level and screen reader version in the sign-off
block. Test with a keyboard only and with a screen reader. Do not use a mouse.

### 1. Keyboard only
- Press `Tab` from the top of the page: every control is reachable in a logical
  order and the focus ring is visible.
- No keyboard trap; `Shift+Tab` goes back; `Esc` closes dialogs and drawers and
  returns focus to the control that opened them.
- `Enter` and `Space` activate buttons, checkboxes and menu items; arrow keys
  move through combobox options and table rows where the screen supports it.
- The skip link or main content target is reachable; the sidebar search (`/`)
  and menus work without a mouse.
- Invoice/bill posting confirms can be completed and cancelled by keyboard.

### 2. 200% zoom
- Set browser zoom to 200% at 1440px desktop width (or use the 720px viewport
  from the automated run plus real browser zoom).
- No content is clipped or lost; tables scroll inside their own container;
  dialogs stay fully on screen and scroll vertically.
- Text remains readable without horizontal page scrolling, except data tables
  that intentionally scroll within their card.
- Sticky headers and the sidebar do not cover the active form field or error.

### 3. Screen reader
- Page title and main heading announce the screen.
- Form inputs have programmatic labels; required fields and errors are
  announced (`aria-invalid`, error text associated with the field).
- Tables expose header cells; totals and status badges read in context.
- Dialogs are announced as dialogs and trap focus; toast/notice messages are
  announced once.
- Test with NVDA + Firefox on Windows, or VoiceOver + Safari on macOS/iOS, or
  Orca + Firefox on Linux. Record which one was used.

### 4. Firefox and Safari
- Smoke the screen in Firefox and Safari/WebKit (or iOS Safari): layout,
  date/number inputs, selects, sticky columns, print buttons and downloads.
- No console errors; focus rings and native controls are visible.

### 5. Touch
- On a phone or tablet width: tap targets are at least 44px; no hover-only
  actions; the mobile drawer opens/closes; horizontal tables can scroll.
- On-screen keyboard does not hide the active field or submit button.

### 6. Print
- Print preview for registers and invoices: headings, totals, dates and
  columns are readable, no clipped columns, no dark-theme background waste.
- Only the document/register content prints (no sidebar, buttons or overlays).

## Sign-off table

| # | Screen | Keyboard | 200% zoom | Screen reader | Firefox | Safari | Touch | Print | Notes / issue |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Inventory Dashboard | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 2 | Create Sales Invoice | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 3 | Sales Invoices Register | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 4 | Create Purchase Bill | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 5 | Purchase Bills Register | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 6 | All Available Stock | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 7 | Journal Entry | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 8 | Trial Balance | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 9 | Customer Ledger & Receivables | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |
| 10 | Field Work Orders | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] | |

**Reviewer:** ____________________  **Date:** ____________
**Browsers / OS / screen reader used:** ____________________________________
**Automated report checked:** `docs/accessibility-audit-2026-12-24.md`

## Defect severity guide

- **Blocker:** a keyboard or screen-reader user cannot finish posting a bill,
  invoice, journal, or field work order.
- **Major:** a daily action needs a mouse, focus is lost in a dialog, content
  is lost at 200% zoom, or contrast fails on body text.
- **Minor:** unclear focus order, non-critical announcement duplication, print
  spacing.

Log every failure in the project issue tracker with the screen, browser, step,
expected result and actual result. Re-run `npm run check:accessibility` after
fixes and attach the updated report.
