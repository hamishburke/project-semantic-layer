import type { Entity, EntityId, Relation, RelationType } from "../model";
import { CODE_KINDS } from "../model";
import type { ProjectQueryService } from "./service";
import { TRUSTED } from "./service";

export type BundleRole = "subject" | "requirement" | "decision" | "research" | "test" | "documentation" | "dependency" | "caller" | "affected" | "related";

export interface BundleItem {
  ref: number;
  entity: Entity;
  role: BundleRole;
  why: string;
  content: string;
  truncated: boolean;
  citation: string;
}

export interface BundleRelation {
  source: number;
  target: number;
  type: RelationType;
  origin: Relation["origin"];
  status: Relation["status"];
  confidence?: number;
  evidence: string[];
}

export interface ContextBundle {
  query?: string;
  generatedAt: string;
  revisions: Record<string, string>;
  items: BundleItem[];
  relations: BundleRelation[];
  omitted: { id: EntityId; role: BundleRole; reason: string }[];
  notes: string[];
}

export interface BundleOptions {
  query?: string;
  entityIds?: EntityId[];
  /** Approximate character budget for item content. */
  budgetChars?: number;
  seeds?: number;
  includeSuggestions?: boolean;
  /** Read current source text for an entity (fresh from disk); falls back to the indexed copy. */
  readSource?: (e: Entity) => Promise<string | null>;
}

const ROLE_PRIORITY: BundleRole[] = ["subject", "requirement", "decision", "test", "caller", "dependency", "research", "documentation", "affected", "related"];

/**
 * Assemble evidence-backed context for a task: the subject entities plus the requirements, decisions,
 * research, tests, callers, dependencies and docs connected to them, each with a reason and a citation.
 * Suggested (unreviewed) relations are excluded unless asked for, and labelled when included.
 */
export async function buildContextBundle(q: ProjectQueryService, opts: BundleOptions): Promise<ContextBundle> {
  const budget = opts.budgetChars ?? 24000;
  const statuses = opts.includeSuggestions ? [...TRUSTED, "suggested" as const] : TRUSTED;
  const notes: string[] = [];
  let seeds: Entity[] = [];
  if (opts.entityIds?.length) seeds = opts.entityIds.map((id) => q.getEntity(id)).filter((e): e is Entity => !!e);
  else if (opts.query) {
    const want = opts.seeds ?? 5;
    const hits = await q.search(opts.query, { limit: want * 3 });
    // Tests are context, not the subject, unless the task is about tests.
    const aboutTests = /\b(tests?|specs?|coverage)\b/i.test(opts.query);
    const isTest = (e: Entity) => e.kind === "test" || e.kind === "test-suite" || !!e.metadata.test;
    const ranked = aboutTests ? hits : [...hits.filter((h) => !isTest(h.entity)), ...hits.filter((h) => isTest(h.entity))];
    seeds = ranked.slice(0, want).map((h) => h.entity);
    const sem = hits.some((h) => h.matchedBy.includes("semantic"));
    notes.push(sem ? "Subjects were found by hybrid lexical and semantic search." : "Subjects were found by lexical search only (no embedding model configured or reachable).");
  }
  // Prefer specific entities over the files that contain them.
  seeds = dedupeAncestors(seeds);

  const candidates = new Map<EntityId, { entity: Entity; role: BundleRole; why: string; rank: number }>();
  const consider = (e: Entity | undefined, role: BundleRole, why: string, rank: number) => {
    if (!e || e.kind === "source" || e.kind === "module") return;
    const cur = candidates.get(e.id);
    const score = ROLE_PRIORITY.indexOf(role) * 10 + rank;
    if (!cur || score < ROLE_PRIORITY.indexOf(cur.role) * 10 + cur.rank) candidates.set(e.id, { entity: e, role, why, rank });
  };
  const usedRelations = new Map<string, Relation>();

  seeds.forEach((s, i) => consider(s, "subject", opts.query ? `Matches "${opts.query}"` : "Selected", i));
  for (const s of seeds) {
    // Context attached to the enclosing class or file (requirements, decisions, docs) applies to members too.
    const pairs: { anchor: Entity; r: Relation }[] = q.relations(s.id, { statuses }).map((r) => ({ anchor: s, r }));
    for (let p = s.parentId ? q.getEntity(s.parentId) : undefined; p && p.kind !== "source"; p = p.parentId ? q.getEntity(p.parentId) : undefined) {
      for (const r of q.relations(p.id, { statuses })) {
        if (r.type === "contains" || r.type === "calls" || r.type === "imports" || r.type === "tests") continue;
        pairs.push({ anchor: p, r });
      }
    }
    for (const { anchor, r } of pairs) {
      const out = r.source === anchor.id;
      const other = q.getEntity(out ? r.target : r.source);
      if (!other || other.id === s.id) continue;
      if (anchor.id !== s.id) consider(anchor, "related", `Encloses ${s.name}`, 3);
      const t = r.type.replace(/-/g, " ");
      const label = `${out ? `${anchor.name} ${t} ${other.name}` : `${other.name} ${t} ${anchor.name}`}${anchor.id !== s.id ? ` (enclosing ${anchor.kind} of ${s.name})` : ""} [${r.origin}, ${r.status}]${r.status === "suggested" ? " (unreviewed suggestion)" : ""}`;
      let role: BundleRole | null = null;
      if (other.kind === "requirement") role = "requirement";
      else if (other.kind === "decision") role = "decision";
      else if (other.kind === "research") role = "research";
      else if (other.kind === "test" || other.kind === "test-suite" || ((r.type === "tests" || r.type === "verifies") && !out)) role = "test";
      else if ((r.type === "tests" || r.type === "verifies") && out) role = "dependency";
      else if (r.type === "calls" && !out) role = "caller";
      else if ((r.type === "calls" || r.type === "imports" || r.type === "extends" || r.type === "implements") && out) role = "dependency";
      else if (["documents", "mentions", "links-to", "references", "related-to"].includes(r.type) && !CODE_KINDS.has(other.kind)) role = "documentation";
      else if (r.type === "contains") continue;
      else role = "related";
      consider(other, role, label, 1);
      usedRelations.set(r.id, r);
    }
    // Requirements governing tests or implementations one hop away (e.g. tests of a method's class).
    for (const item of q.impact(s.id, { depth: 2, limit: 30 })) {
      if (item.role === "contained") continue;
      const role: BundleRole = item.role === "test" ? "test" : item.role === "documentation" ? "documentation" : item.role === "governing" ? (item.entity.kind === "decision" ? "decision" : "requirement") : "affected";
      consider(item.entity, role, `Affected if ${s.name} changes (${item.path.map((r) => r.type).join(" → ")})`, 2 + item.distance);
      item.path.forEach((r) => usedRelations.set(r.id, r));
    }
  }

  const ordered = [...candidates.values()].sort((a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role) || a.rank - b.rank);
  const items: BundleItem[] = [];
  const omitted: ContextBundle["omitted"] = [];
  let used = 0;
  for (const c of ordered) {
    let text = c.entity.text;
    if (opts.readSource) {
      try {
        text = (await opts.readSource(c.entity)) ?? text;
      } catch {
        // keep indexed copy
      }
    }
    const remaining = budget - used;
    if (remaining < 200 && c.role !== "subject") {
      omitted.push({ id: c.entity.id, role: c.role, reason: "context budget reached" });
      continue;
    }
    // Non-subject items get at most a third of what is left, so one large file cannot crowd out the rest.
    const cap = c.role === "subject" ? Math.max(remaining, 1500) : Math.max(400, Math.floor(remaining / 3));
    const content = text.length > cap ? text.slice(0, cap) : text;
    used += content.length;
    items.push({ ref: items.length + 1, entity: c.entity, role: c.role, why: c.why, content, truncated: content.length < text.length || !!c.entity.truncated, citation: citation(c.entity) });
  }

  const refOf = new Map(items.map((i) => [i.entity.id, i.ref]));
  // Also include relations among included items that were not on the seed paths.
  for (const it of items) for (const r of q.relations(it.entity.id, { direction: "out", statuses })) if (refOf.has(r.target) && r.type !== "contains") usedRelations.set(r.id, r);
  const relations: BundleRelation[] = [];
  for (const r of usedRelations.values()) {
    const s = refOf.get(r.source);
    const t = refOf.get(r.target);
    if (!s || !t) continue;
    relations.push({ source: s, target: t, type: r.type, origin: r.origin, status: r.status, confidence: r.confidence, evidence: r.evidence.slice(0, 2).map((e) => e.description) });
  }
  if (!seeds.length) notes.push("No matching entities were found. Try an exact symbol name or index the relevant source.");
  return { query: opts.query, generatedAt: new Date().toISOString(), revisions: Object.fromEntries(q.index.revisions), items, relations, omitted, notes };
}

function dedupeAncestors(es: Entity[]): Entity[] {
  const ids = new Set(es.map((e) => e.id));
  return es.filter((e) => ![...ids].some((other) => other !== e.id && other.startsWith(e.id + "#")));
}

export function citation(e: Entity): string {
  const lines = e.range ? `:${e.range.startLine}-${e.range.endLine}` : "";
  const rev = e.revision ? `@${e.revision.slice(0, 8)}` : "";
  return `${e.sourceId}${rev}:${e.path}${lines}`;
}

export function bundleToMarkdown(b: ContextBundle): string {
  const out: string[] = [];
  out.push(`# Project context${b.query ? `: ${b.query}` : ""}`);
  out.push("");
  out.push(`Generated ${b.generatedAt} by Project Semantic Layer.${Object.keys(b.revisions).length ? " Revisions: " + Object.entries(b.revisions).map(([k, v]) => `${k}@${v.slice(0, 8)}`).join(", ") + "." : ""}`);
  out.push("Relationship status: established = derived from source; confirmed = asserted by a person; suggested = model hypothesis, not verified.");
  for (const n of b.notes) out.push(`> ${n}`);
  for (const role of ROLE_PRIORITY) {
    const group = b.items.filter((i) => i.role === role);
    if (!group.length) continue;
    out.push("", `## ${ROLE_TITLES[role]}`);
    for (const i of group) {
      out.push("", `### [${i.ref}] ${i.entity.name} (${i.entity.kind})`, `Source: \`${i.citation}\``, `Why: ${i.why}`);
      const lang = i.entity.language === "markdown" ? "markdown" : i.entity.language ?? "";
      out.push("", "```" + lang, i.content.replace(/```/g, "ˋˋˋ"), "```");
      if (i.truncated) out.push("_(truncated; open the source for the full text)_");
    }
  }
  if (b.relations.length) {
    out.push("", "## Relationships", "", "| From | Relation | To | Origin / status | Evidence |", "|---|---|---|---|---|");
    for (const r of b.relations) {
      const conf = r.confidence !== undefined ? ` (${r.confidence.toFixed(2)})` : "";
      out.push(`| [${r.source}] | ${r.type} | [${r.target}] | ${r.origin} / ${r.status}${conf} | ${r.evidence.join("; ").replace(/\|/g, "\\|").slice(0, 160)} |`);
    }
  }
  if (b.omitted.length) out.push("", `_${b.omitted.length} related entities omitted to stay within the context budget._`);
  return out.join("\n") + "\n";
}

const ROLE_TITLES: Record<BundleRole, string> = {
  subject: "Subject",
  requirement: "Requirements",
  decision: "Decisions",
  research: "Research",
  test: "Tests",
  documentation: "Documentation",
  dependency: "Dependencies",
  caller: "Callers",
  affected: "Potentially affected",
  related: "Related",
};
