/**
 * Narration templates for document posting flows.
 *
 * Each posting flow (sales invoice, purchase invoice, payroll run, daily cash
 * close, inter-branch transfer) looks up the active template whose transaction
 * type matches the flow, fills its placeholders with the document's real values
 * and posts the final text as the narration. The journal stores the text, never
 * the template id, so editing or retiring a template cannot rewrite history.
 *
 * When no active template exists, or one still carries a placeholder this flow
 * cannot fill, the caller keeps its own default narration.
 */
import {
  hasUnfilledNarrationPlaceholder,
  renderNarrationTemplate,
  type NarrationTemplateValues,
} from '../../../shared/narrationTemplate';
import { NARRATION_TEMPLATE_ACTIVE_TEXT_BY_TYPE_SQL } from '../models/accountingMasters.repo';
import type { AccountingClient } from './accounting.service';

type PostingNarrationType = 'SALE' | 'PURCHASE' | 'PAYROLL' | 'CASH' | 'TRANSFER';

export async function resolveNarrationTemplate(
  client: AccountingClient,
  transactionType: PostingNarrationType,
  values: NarrationTemplateValues
): Promise<string | null> {
  const rows = (await client.query(NARRATION_TEMPLATE_ACTIVE_TEXT_BY_TYPE_SQL, [transactionType])).rows;
  const text = String(rows[0]?.text ?? '').trim();
  if (!text) return null;
  const rendered = renderNarrationTemplate(text, values).trim();
  if (!rendered || hasUnfilledNarrationPlaceholder(rendered)) return null;
  return rendered.slice(0, 1000);
}
