/**
 * Join company address parts once each, case-insensitively.
 *
 * The free-text address field can already contain the structured city/country
 * fields (for example "Kathmandu, Nepal" plus city "Kathmandu" and country
 * "Nepal"). Split every part on commas so repeated segments print only once.
 */
export function joinUniqueAddressParts(
  parts: ReadonlyArray<string | null | undefined>
): string {
  const unique = new Map<string, string>();
  for (const part of parts) {
    for (const segment of (part ?? '').split(',')) {
      const value = segment.trim();
      const key = value.toLowerCase();
      if (value && !unique.has(key)) unique.set(key, value);
    }
  }
  return [...unique.values()].join(', ');
}
