/**
 * Minimal YAML frontmatter reader covering what notes use in practice:
 * scalars, quoted strings, inline lists `[a, b]` and block lists (`- item`).
 * Anything more complex is kept as a raw string. Read-only: we never write user files.
 */
export type FrontmatterValue = string | string[];

export interface Frontmatter {
  data: Record<string, FrontmatterValue>;
  /** Number of lines the frontmatter block occupies (including delimiters); 0 if none. */
  lineCount: number;
}

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function splitInlineList(s: string): string[] {
  const inner = s.trim().slice(1, -1);
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(unquote(cur));
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(unquote(cur));
  return out.filter(Boolean);
}

export function parseFrontmatter(text: string): Frontmatter {
  if (!text.startsWith("---")) return { data: {}, lineCount: 0 };
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== "---") return { data: {}, lineCount: 0 };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") {
      end = i;
      break;
    }
  }
  if (end < 0) return { data: {}, lineCount: 0 };
  const data: Record<string, FrontmatterValue> = {};
  let currentKey: string | null = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    if (item && currentKey) {
      const prev = data[currentKey];
      const list = Array.isArray(prev) ? prev : prev ? [prev] : [];
      list.push(unquote(item[1]));
      data[currentKey] = list;
      continue;
    }
    const kv = /^([A-Za-z0-9_\-. ]+):\s*(.*)$/.exec(line);
    if (kv) {
      currentKey = kv[1].trim();
      const value = kv[2].trim();
      if (/^\[\[[^\]]*\]\](\s*,\s*\[\[[^\]]*\]\])*$/.test(value)) {
        // Unquoted wikilinks (`key: [[Note]]` or `[[A]], [[B]]`) are what users mean, not nested YAML lists.
        const links = value.match(/\[\[[^\]]*\]\]/g) ?? [];
        data[currentKey] = links.length === 1 ? links[0] : links;
      } else if (value.startsWith("[") && value.endsWith("]")) data[currentKey] = splitInlineList(value);
      else data[currentKey] = unquote(value);
    }
  }
  return { data, lineCount: end + 1 };
}

export function asList(v: FrontmatterValue | undefined): string[] {
  if (v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (!v.trim()) return [];
  return v.includes(",") && !v.includes("[[") ? v.split(",").map((s) => s.trim()).filter(Boolean) : [v];
}
