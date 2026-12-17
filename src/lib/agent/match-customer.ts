/**
 * Decides which customer a spoken name refers to. Money depends on this, so it
 * only answers "found" when one customer fits every word of the name. Anything
 * looser comes back as a suggestion for the shopkeeper to confirm.
 */
export type Match<T> =
  | { status: "found"; customer: T }
  | { status: "ambiguous"; candidates: T[] }
  | { status: "unknown"; suggestions: T[] };

interface Named {
  name: string;
  aliases: string[];
}

const HONORIFICS = new Set([
  "bhai", "bhaiya", "sahib", "sahab", "saab", "sb", "ji", "jee", "baji", "apa",
  "uncle", "aunty", "auntie", "mr", "mrs", "ms",
]);

export function normalizeName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, "")
    .trim()
    .replace(/\s+/g, " ");
}

function words(normalized: string): string[] {
  const all = normalized.split(" ").filter(Boolean);
  const meaningful = all.filter((word) => !HONORIFICS.has(word));
  return meaningful.length > 0 ? meaningful : all;
}

/** True when the words differ by at most one inserted, deleted or changed letter. */
function isOneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return endA - start <= 1 && endB - start <= 1;
}

function looksSimilar(a: string, b: string): boolean {
  return a === b || (Math.min(a.length, b.length) >= 4 && isOneEditApart(a, b));
}

export function matchCustomer<T extends Named>(spoken: string, customers: T[]): Match<T> {
  const query = normalizeName(spoken);
  const queryWords = words(query);
  if (queryWords.length === 0) return { status: "unknown", suggestions: [] };

  const exact = customers.filter((c) => normalizeName(c.name) === query);
  if (exact.length === 1) return { status: "found", customer: exact[0] };

  // "Ali bhai" may be one customer's nickname. A one-word alias such as "Ali"
  // is not proof, because another customer may share that first name.
  if (query.includes(" ")) {
    const byAlias = customers.filter((c) =>
      c.aliases.some((alias) => normalizeName(alias) === query)
    );
    if (byAlias.length === 1) return { status: "found", customer: byAlias[0] };
  }

  const fits = customers.filter((c) =>
    [c.name, ...c.aliases].some((label) => {
      const labelWords = words(normalizeName(label));
      return queryWords.every((word) => labelWords.includes(word));
    })
  );
  if (fits.length === 1) return { status: "found", customer: fits[0] };
  if (fits.length > 1) return { status: "ambiguous", candidates: fits };

  const suggestions = customers.filter((c) =>
    [c.name, ...c.aliases].some((label) =>
      words(normalizeName(label)).some((word) =>
        queryWords.some((queryWord) => looksSimilar(word, queryWord))
      )
    )
  );
  return { status: "unknown", suggestions: suggestions.slice(0, 3) };
}
