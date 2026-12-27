import React from 'react';

interface PageHeaderProps {
  /** Page title — always rendered as the single h2 for the screen. */
  title: string;
  /** Description under the title. It wraps rather than truncating. Keep
   *  register facts here instead of in fake-metric cards (see UoM/Category). */
  description?: React.ReactNode;
  /** Optional icon, typically a lucide icon sized h-5 w-5. Rendered as-is. */
  icon?: React.ReactNode;
  /** Right-side action buttons (Export, New, Back...). Wrap each in the
   *  standard button classes the screen already uses. */
  actions?: React.ReactNode;
  /** Optional extra classes for the actions wrapper (alignment tweaks). */
  actionsClassName?: string;
  /** Optional extra classes for the header root (for example print:hidden). */
  className?: string;
}

/**
 * Shared single page header — the ONE h2 a screen is allowed to have.
 *
 * Why this exists (design-audit finding E / A):
 *  - Titles drifted between text-lg and text-xl across screens; icon chips
 *    and spacing differed per file.
 *  - Several screens (PurchaseOrders, PurchaseInvoices, StockOperations tabs)
 *    rendered a second "form banner" header inside a tab/form view, stacking
 *    two or three page titles on 1366x768 displays. The rule now is: the
 *    page header states WHERE you are; tab bars, form cards and registers
 *    must not repeat a page-level title.
 *
 * Every register screen should render exactly one <PageHeader> at the top.
 *
 * Nothing in the header truncates mid-word, and the band never changes height.
 * The 2026-10-30 sweep of all 68 screens found titles and descriptions ending
 * in "…" at 1440 ("Damaged Stock Matri…"), because the action row can claim
 * almost all of the width — so the title still gets its own line.
 *
 * The description keeps at most two lines, and room for two lines is reserved
 * even when the screen ships one (or none). That fixed band is what stops the
 * filter card and the table below from moving when a register is opened: a
 * two-line description used to push everything down ~19 px against a one-line
 * one, so every tab switch made the page jump.
 */
export function PageHeader({
  title,
  description,
  icon,
  actions,
  actionsClassName = '',
  className = '',
}: PageHeaderProps) {
  return (
    <div className={`flex min-h-[3.75rem] w-full flex-col justify-center gap-1 xl:flex-row xl:items-center xl:justify-between xl:gap-3 ${className}`}>
      <div className="min-w-0 xl:flex-1">
        <h2 className="text-lg font-serif font-bold tracking-tight flex items-center gap-2 text-slate-900 dark:text-white">
          {icon}
          <span className="min-w-0 break-words">{title}</span>
        </h2>
        {description != null && (
          <p
            title={typeof description === 'string' ? description : undefined}
            className="mt-0.5 min-h-[2rem] line-clamp-2 text-xs leading-snug break-words text-slate-500 dark:text-slate-400"
          >
            {description}
          </p>
        )}
      </div>

      {/* Compact action row: every action button is forced onto the shared
          32 px / rounded-lg scale from here, including buttons inside a
          screen wrapper div, and the row stays right-aligned at every width.
          The important overrides win over the per-button height, padding and
          radius the screens already declare. */}
      {actions != null && (
        <div
          className={`flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 self-end xl:self-auto [&_button]:!h-8 [&_button]:!whitespace-nowrap [&_button]:!rounded-lg [&_button]:!px-2.5 [&_button]:!py-0 [&_button]:!text-xs [&>div]:min-w-0 [&>div]:max-w-full [&>div]:flex-wrap [&>div]:justify-end ${actionsClassName}`}
        >
          {actions}
        </div>
      )}
    </div>
  );
}

export default PageHeader;
