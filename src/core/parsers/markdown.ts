import { hashString } from "../hash";
import { fileEntityId, relationId, symbolEntityId } from "../ids";
import type { Entity, EntityKind, ParseResult, RawRef, Relation } from "../model";
import { classifyDocument, FRONTMATTER_RELATION_KEYS } from "./classify";
import { asList, parseFrontmatter } from "./frontmatter";
import type { LanguageParser, ParseContext } from "./types";
import { findIds, idPrefix } from "./types";

interface Heading {
  level: number;
  title: string;
  line: number; // 1-based
}

const FENCE = /^\s{0,3}(```|~~~)/;
const ATX = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const WIKILINK = /!?\[\[([^\]|#^]*)(?:#([^\]|]*))?(?:\|[^\]]*)?\]\]/g;
const MDLINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const INLINE_CODE = /`([^`\n]{2,80})`/g;
const HASHTAG = /(?:^|\s)#([A-Za-z][\w/-]{1,60})/g;

function cleanTitle(t: string): string {
  return t.replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m: string, a: string, b: string | undefined) => b ?? a).replace(/[*_`]/g, "").trim();
}

/** Symbol-like inline code: `Foo`, `foo()`, `Foo.bar`, `foo_bar`. Excludes paths, shell, prose. */
function symbolCandidate(code: string): string | null {
  const t = code.trim().replace(/\(\)$/, "").replace(/\(.*\)$/, "");
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)?$/.test(t)) return null;
  if (t.length < 3) return null;
  return t;
}

export class MarkdownParser implements LanguageParser {
  readonly id = "markdown";

  canParse(path: string): boolean {
    return /\.(md|markdown)$/i.test(path);
  }

  parse(ctx: ParseContext): ParseResult {
    const { sourceId, path, text, now, revision } = ctx;
    const lines = text.split(/\r?\n/);
    const fm = parseFrontmatter(text);
    const fmType = (fm.data["psl-type"] ?? fm.data["type"]) as string | undefined;
    const docKind = classifyDocument(path, typeof fmType === "string" ? fmType : undefined, ctx.idPrefixKinds);
    const docId = fileEntityId(sourceId, path);
    const entities: Entity[] = [];
    const relations: Relation[] = [];
    const refs: RawRef[] = [];
    const diagnostics: string[] = [];

    // Headings outside fenced code.
    const headings: Heading[] = [];
    let inFence: string | null = null;
    for (let i = fm.lineCount; i < lines.length; i++) {
      const fence = FENCE.exec(lines[i]);
      if (fence) {
        if (!inFence) inFence = fence[1];
        else if (lines[i].trim().startsWith(inFence)) inFence = null;
        continue;
      }
      if (inFence) continue;
      const m = ATX.exec(lines[i]);
      if (m) headings.push({ level: m[1].length, title: cleanTitle(m[2]), line: i + 1 });
    }

    const fileName = path.slice(path.lastIndexOf("/") + 1).replace(/\.(md|markdown)$/i, "");
    const h1 = headings.find((h) => h.level === 1);
    const title = (typeof fm.data["title"] === "string" && fm.data["title"]) || h1?.title || fileName;

    // Document-level aliases: frontmatter id/aliases, ids at the start of the file name or title.
    const docAliases = new Set<string>();
    for (const a of [...asList(fm.data["id"]), ...asList(fm.data["aliases"])]) {
      for (const f of findIds(a, ctx.idPatterns)) docAliases.add(f.id);
    }
    for (const candidate of [fileName, title]) {
      const f = findIds(candidate, ctx.idPatterns).find((x) => x.index === 0);
      if (f) docAliases.add(f.id);
    }

    const bodyStart = fm.lineCount;
    const firstHeadingLine = headings.length ? headings[0].line : lines.length + 1;
    const preamble = lines.slice(bodyStart, firstHeadingLine - 1).join("\n").trim();
    const summary = firstParagraph(lines.slice(bodyStart).join("\n"));

    const tags = new Set<string>(asList(fm.data["tags"]).map((t) => t.replace(/^#/, "")));
    for (const m of text.matchAll(HASHTAG)) tags.add(m[1]);

    const docText = [title, summary, preamble].filter(Boolean).join("\n\n");
    const docTrunc = docText.slice(0, ctx.maxEntityChars);
    const metadata: Entity["metadata"] = { lines: lines.length };
    for (const key of ["status", "date", "author", "owner", "priority"]) {
      const v = fm.data[key];
      if (typeof v === "string" && v) metadata[key] = v;
    }
    if (fmType && typeof fmType === "string") metadata.declaredType = fmType;

    entities.push({
      id: docId,
      kind: docKind,
      name: title,
      sourceId,
      path,
      range: { startLine: 1, endLine: lines.length },
      language: "markdown",
      contentHash: hashString(text),
      text: docTrunc,
      truncated: docText.length > docTrunc.length,
      summary: summary.slice(0, 400) || undefined,
      aliases: docAliases.size ? [...docAliases] : undefined,
      tags: tags.size ? [...tags] : undefined,
      metadata,
      updatedAt: now,
      revision,
    });

    // Explicit relations declared in frontmatter. Resolved later (targets may live anywhere).
    for (const [key, value] of Object.entries(fm.data)) {
      const rel = FRONTMATTER_RELATION_KEYS[key.toLowerCase()];
      if (!rel) continue;
      for (const target of asList(value)) {
        refs.push({ from: docId, kind: "tag", relation: rel.type, spec: (rel.reverse ? "<" : "") + target, line: 1, origin: "explicit" });
      }
    }

    // Sections.
    const usedSymbols = new Map<string, number>();
    const stack: { level: number; id: string; symbol: string }[] = [];
    const sectionAt: { start: number; end: number; id: string }[] = [];
    for (let h = 0; h < headings.length; h++) {
      const head = headings[h];
      while (stack.length && stack[stack.length - 1].level >= head.level) stack.pop();
      const parent = stack[stack.length - 1];
      let symbol = parent ? `${parent.symbol}/${head.title}` : head.title;
      const seen = usedSymbols.get(symbol) ?? 0;
      usedSymbols.set(symbol, seen + 1);
      if (seen) symbol = `${symbol}~${seen + 1}`;
      const id = symbolEntityId(sourceId, path, symbol);

      // Own content: until the next heading of any level. Extent: until next heading of same or higher level.
      const nextAny = headings[h + 1]?.line ?? lines.length + 1;
      let extentEnd = lines.length;
      for (let k = h + 1; k < headings.length; k++) {
        if (headings[k].level <= head.level) {
          extentEnd = headings[k].line - 1;
          break;
        }
      }
      const own = lines.slice(head.line, nextAny - 1).join("\n").trim();
      const sectionIds = findIds(head.title, ctx.idPatterns).filter((x) => x.index === 0);
      let kind: EntityKind = "section";
      const aliases: string[] = [];
      if (sectionIds.length) {
        aliases.push(sectionIds[0].id);
        const k = ctx.idPrefixKinds[idPrefix(sectionIds[0].id)];
        if (k) kind = k;
      } else if (docKind === "requirement" && /^(requirement|user story|story)\b/i.test(head.title)) {
        kind = "requirement";
      }
      const full = `${head.title}\n\n${own}`;
      const trunc = full.slice(0, ctx.maxEntityChars);
      entities.push({
        id,
        kind,
        name: head.title,
        sourceId,
        path,
        range: { startLine: head.line, endLine: Math.max(head.line, extentEnd) },
        symbol,
        parentId: parent?.id ?? docId,
        language: "markdown",
        contentHash: hashString(full),
        text: trunc,
        truncated: full.length > trunc.length,
        summary: firstParagraph(own).slice(0, 300) || undefined,
        aliases: aliases.length ? aliases : undefined,
        metadata: { level: head.level },
        updatedAt: now,
        revision,
      });
      relations.push(containsRelation(parent?.id ?? docId, id, now, { sourceId, path, range: { startLine: head.line, endLine: head.line } }));
      sectionAt.push({ start: head.line, end: nextAny - 1, id });
      stack.push({ level: head.level, id, symbol });
    }

    // References in the body, attributed to the innermost section containing the line.
    const ownerOf = (line: number): string => {
      for (let s = sectionAt.length - 1; s >= 0; s--) if (line >= sectionAt[s].start && line <= sectionAt[s].end) return sectionAt[s].id;
      return docId;
    };
    const definingAliases = new Map<string, Set<string>>();
    for (const e of entities) if (e.aliases) definingAliases.set(e.id, new Set(e.aliases));

    inFence = null;
    for (let i = fm.lineCount; i < lines.length; i++) {
      const line = lines[i];
      const fence = FENCE.exec(line);
      if (fence) {
        if (!inFence) inFence = fence[1];
        else if (line.trim().startsWith(inFence)) inFence = null;
        continue;
      }
      if (inFence) continue;
      const lineNo = i + 1;
      const owner = ownerOf(lineNo);
      const isHeading = ATX.test(line);

      for (const m of line.matchAll(WIKILINK)) {
        const target = m[1].trim();
        refs.push({ from: owner, kind: "link", spec: target || path, anchor: m[2]?.trim() || undefined, line: lineNo, origin: "structural" });
      }
      for (const m of line.matchAll(MDLINK)) {
        const raw = m[1];
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("#") && raw.length === 1) continue;
        const [p, anchor] = raw.split("#");
        let decoded = p;
        try {
          decoded = decodeURIComponent(p);
        } catch {
          // keep raw
        }
        refs.push({ from: owner, kind: "link", spec: decoded || path, anchor: anchor || undefined, line: lineNo, origin: "structural" });
      }
      const ownAliases = definingAliases.get(owner);
      for (const f of findIds(line, ctx.idPatterns)) {
        if (isHeading && ownAliases?.has(f.id)) continue;
        if (owner === docId && docAliases.has(f.id)) continue;
        refs.push({ from: owner, kind: "id-mention", name: f.id, line: lineNo, origin: "lexical" });
      }
      for (const m of line.matchAll(INLINE_CODE)) {
        const sym = symbolCandidate(m[1]);
        if (sym) refs.push({ from: owner, kind: "symbol-mention", name: sym, line: lineNo, origin: "lexical" });
      }
    }

    return { entities, relations, refs, diagnostics };
  }
}

function firstParagraph(text: string): string {
  for (const block of text.split(/\n\s*\n/)) {
    const t = block.trim();
    if (!t || t.startsWith("#") || t.startsWith("```") || t.startsWith("---") || t.startsWith("|")) continue;
    return t.replace(/\s+/g, " ");
  }
  return "";
}

export function containsRelation(source: string, target: string, now: number, loc?: { sourceId: string; path: string; range?: { startLine: number; endLine: number } }): Relation {
  return {
    id: relationId(source, "contains", target, "structural"),
    source,
    target,
    type: "contains",
    origin: "structural",
    status: "established",
    evidence: loc ? [{ kind: "source-span", description: "Structural containment", location: loc }] : [],
    createdAt: now,
    updatedAt: now,
  };
}
