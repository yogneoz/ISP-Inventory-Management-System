# Accessibility audit — ten busiest screens (automated axe run)

Checked at: 2026-12-24T06:10:44.015Z

Tool: `npm run check:accessibility` — axe-core in headless Google Chrome via playwright-core.

Rules: WCAG 2.0 A/AA and WCAG 2.1 A/AA (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`), including colour contrast.

Zoom surrogate: 720px viewport (layout equivalent of 200% zoom on a 1440px desktop) checks horizontal overflow.

| Screen | Path | Axe violations | Serious/critical | 200% zoom overflow |
| --- | --- | ---: | ---: | --- |
| Inventory Dashboard | `/dashboard` | 0 | 0 | no |
| Create Sales Invoice | `/sales/invoices/new` | 0 | 0 | no |
| Sales Invoices Register | `/sales/invoices` | 0 | 0 | no |
| Create Purchase Bill | `/purchasing/invoices/new` | 0 | 0 | no |
| Purchase Bills Register | `/purchasing/invoices` | 0 | 0 | no |
| All Available Stock | `/inventory/stock` | 0 | 0 | no |
| Journal Entry | `/finance/accounting/journal-entry` | 0 | 0 | no |
| Trial Balance | `/finance/accounting` | 0 | 0 | no |
| Customer Ledger & Receivables | `/finance/ledger/customers` | 0 | 0 | no |
| Field Work Orders | `/service/work-orders` | 0 | 0 | no |

Serious/critical total: **0**. Console errors: **0**.

## Findings

No automated violations or zoom overflows were found in this run.

Manual checks (keyboard, 200% zoom, screen reader, Firefox/Safari, touch, print) are tracked in `docs/accessibility-checklist.md`.
