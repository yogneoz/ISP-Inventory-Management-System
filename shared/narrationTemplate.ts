/**
 * Narration-template placeholders.
 *
 * A template text can name values known only at posting time, written as
 * `{name}` (for example `Sales invoice {invoice} for {customer}`). The helper
 * fills the placeholders it has values for and leaves the others untouched, so
 * a caller can refuse to post a half-filled narration instead of saving a
 * literal `{customer}` on the journal.
 *
 * The journal stores the final text, never the template id: editing a template
 * later cannot rewrite posted history.
 */

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const UNFILLED_PLACEHOLDER_RE = /{[a-zA-Z0-9_]+}/;

export type NarrationTemplateValues = Record<string, string | number | null | undefined>;

/** Replace every `{name}` token that has a non-empty value. Unknown tokens stay. */
export function renderNarrationTemplate(text: string, values: NarrationTemplateValues): string {
  return String(text ?? '').replace(PLACEHOLDER_RE, (token, key: string) => {
    const value = values[key];
    if (value === undefined || value === null) return token;
    const cleaned = String(value).trim();
    return cleaned || token;
  });
}

/** True when a rendered text still carries a placeholder nobody filled. */
export function hasUnfilledNarrationPlaceholder(text: string): boolean {
  return UNFILLED_PLACEHOLDER_RE.test(String(text ?? ''));
}
