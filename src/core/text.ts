/**
 * Tokenisation shared by lexical search, the built-in lexical embedder and evidence extraction.
 * Code identifiers are split (camelCase, snake_case, kebab-case) so that `refreshSessionToken`
 * and "refresh the session token" share terms.
 */

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could do does for from had has have how i if in into is it its " +
    "may might must no not of on or our shall should so such than that the their then there these they this " +
    "those to too was we were what when where which while who why will with would you your " +
    // code noise
    "const let var function return new class interface type export import default async await void null " +
    "undefined true false string number boolean any unknown object public private protected static readonly " +
    "extends implements this self get set else case break continue switch try catch finally throw typeof " +
    "instanceof enum declare module namespace require from of in as is"
  ).split(/\s+/),
);

export function splitIdentifier(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/** Very light stemmer: enough to match plural/verb forms without a dictionary. */
export function stem(word: string): string {
  if (word.length <= 4) return word;
  if (word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.endsWith("ing") && word.length > 6) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length > 5) return word.slice(0, -2);
  if (word.endsWith("es") && /(ss|sh|ch|x|z)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** Tokens for matching: lower-cased, split, stemmed, stopwords and very short tokens removed. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const raw = text.match(/[A-Za-z][A-Za-z0-9_$-]*/g);
  if (!raw) return out;
  for (const w of raw) {
    for (const part of splitIdentifier(w)) {
      const lower = part.toLowerCase();
      if (lower.length < 3 || STOPWORDS.has(lower) || /^\d+$/.test(lower)) continue;
      out.push(stem(lower));
    }
  }
  return out;
}

export function termFrequencies(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

/** Terms present in both texts, most informative first (by combined frequency, rarer words weighted by length). */
export function sharedTerms(a: string, b: string, limit = 8): string[] {
  const fa = termFrequencies(tokenize(a));
  const fb = termFrequencies(tokenize(b));
  const shared: [string, number][] = [];
  for (const [t, ca] of fa) {
    const cb = fb.get(t);
    if (cb) shared.push([t, Math.min(ca, cb) * Math.log(2 + t.length)]);
  }
  shared.sort((x, y) => y[1] - x[1]);
  return shared.slice(0, limit).map(([t]) => t);
}

/** Pick the sentence/line of `text` that shares the most terms with `query`. Used to show "why" passages. */
export function bestPassage(text: string, query: string, maxLen = 240): string {
  const q = new Set(tokenize(query));
  const pieces = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  let best = pieces[0] ?? "";
  let bestScore = -1;
  for (const p of pieces) {
    const toks = tokenize(p);
    let score = 0;
    for (const t of toks) if (q.has(t)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best.length > maxLen ? best.slice(0, maxLen - 1) + "…" : best;
}

export function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}
