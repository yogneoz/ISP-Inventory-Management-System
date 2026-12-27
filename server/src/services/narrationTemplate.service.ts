/**
 * Narration templates for document posting flows.
 *
 * Each posting flow (sales invoice, purchase invoice, payroll run, daily cash
 * close, inter-branch transfer, receipts, payments, returns, cheques, service
 * invoices, custody, stock adjustments, opening balances and closing entries)
 * looks up the active template whose transaction type matches the flow, fills
 * its placeholders with the document's real values and posts the final text as
 * the narration. The journal stores the text, never the template id, so editing
 * or retiring a template cannot rewrite history.
 *
 * When no active template exists, or one still carries a placeholder this flow
 * cannot fill, the caller keeps its own default narration. A fallback caused by
 * a template is recorded as a warning on the request, so the response header
 * can tell the operator that the default text was used and why.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  NARRATION_MAX_LENGTH,
  NARRATION_TYPE_LABELS,
  findUnsupportedNarrationPlaceholders,
  hasUnfilledNarrationPlaceholder,
  listNarrationPlaceholders,
  renderNarrationTemplate,
  type NarrationTemplateValues,
  type NarrationTransactionType,
} from '../../../shared/narrationTemplate';
import {
  NARRATION_TEMPLATE_ACTIVE_TEXT_BY_TYPE_SQL,
  NARRATION_TEMPLATE_MARK_USED_SQL,
} from '../models/accountingMasters.repo';
import type { AccountingClient } from './accounting.service';

interface NarrationWarningContext {
  warnings: string[];
  onWarning: (warnings: string[]) => void;
}

const narrationWarningStorage = new AsyncLocalStorage<NarrationWarningContext>();

/**
 * Run one request with a warning collector. The callback receives the full
 * list every time a new warning is added, so the HTTP layer can set the
 * response header before the body is sent.
 */
export function runWithNarrationWarnings<T>(
  onWarning: (warnings: string[]) => void,
  fn: () => T
): T {
  return narrationWarningStorage.run({ warnings: [], onWarning }, fn);
}

/** Record a narration fallback warning for the current request, if any. */
export function warnNarrationFallback(warning: string): void {
  const context = narrationWarningStorage.getStore();
  if (!context) return;
  if (!context.warnings.includes(warning)) {
    context.warnings.push(warning);
    try {
      context.onWarning([...context.warnings]);
    } catch {
      // A header that can no longer be set must never fail the posting itself.
    }
  }
}

/**
 * Resolve the final narration text for one posting flow.
 *
 * Returns null when the flow must keep its default text. A warning is recorded
 * only when a template exists but had to be skipped (or several active
 * templates compete), never when no template is configured at all.
 */
export async function resolveNarrationTemplate(
  client: AccountingClient,
  transactionType: NarrationTransactionType,
  values: NarrationTemplateValues,
  reference?: string | null
): Promise<string | null> {
  const label = NARRATION_TYPE_LABELS[transactionType] || transactionType;
  const rows = (
    await client.query(NARRATION_TEMPLATE_ACTIVE_TEXT_BY_TYPE_SQL, [transactionType])
  ).rows as Array<{ id?: string; code?: string; text?: string }>;
  const row = rows[0];
  const text = String(row?.text ?? '').trim();
  if (!row || !text) return null;

  const code = String(row?.code || 'active template');
  if (rows.length > 1) {
    const others = rows
      .slice(1)
      .map((other) => `'${String(other.code || '')}'`)
      .join(', ');
    warnNarrationFallback(
      `More than one active narration template exists for ${label}; '${code}' is used. Retire ${others} so only one active template remains.`
    );
  }

  const rendered = renderNarrationTemplate(text, values).trim();
  if (!rendered || hasUnfilledNarrationPlaceholder(rendered)) {
    const unfilled = listNarrationPlaceholders(rendered);
    // A placeholder can also be one the flow does not supply at all (a legacy
    // template saved before save-time validation). Name it in the warning.
    const unsupported = findUnsupportedNarrationPlaceholders(text, transactionType);
    const missing = [...new Set([...unfilled, ...unsupported])];
    const missingText = missing.length > 0 ? missing.map((name) => `{${name}}`).join(', ') : 'a placeholder';
    warnNarrationFallback(
      `Narration template '${code}' was skipped for ${label}: ${missingText} had no value. The default text was used.`
    );
    return null;
  }

  if (row.id) {
    // Usage is tracked so an administrator can see where a template last
    // applied. The journal still stores only the final text, not the id.
    await client.query(NARRATION_TEMPLATE_MARK_USED_SQL, [
      row.id,
      reference ? String(reference).slice(0, 200) : transactionType,
    ]);
  }
  return rendered.slice(0, NARRATION_MAX_LENGTH);
}
