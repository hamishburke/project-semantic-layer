import type { EmbeddingService } from "../embeddings/service";
import type { ProjectIndex, RelationFilter } from "../index/store";
import { matches } from "../index/store";
import type { Entity, EntityId, EntityKind, Relation, RelationStatus, RelationType } from "../model";
import { CODE_KINDS, CODE_SYMBOL_KINDS, PROSE_KINDS } from "../model";
import { LexicalIndex } from "./lexical";

export interface SearchOptions {
  kinds?: EntityKind[];
  limit?: number;
  /** "hybrid" fuses lexical and semantic rankings (reciprocal rank fusion). */
  mode?: "lexical" | "semantic" | "hybrid";
  /** Restrict to code or prose entities, e.g. code-to-document retrieval. */
  domain?: "code" | "prose" | "any";
}

export interface SearchHit {
  entity: Entity;
  score: number;
  matchedBy: ("exact" | "lexical" | "semantic")[];
  lexicalScore?: number;
  semanticScore?: number;
}

export interface Neighbourhood {
  center: EntityId;
  entities: Entity[];
  relations: Relation[];
  truncated: boolean;
}

export interface ImpactItem {
  entity: Entity;
  distance: number;
  /** Relations from the changed entity outward to this one (in traversal order). */
  path: Relation[];
  role: "dependent" | "test" | "documentation" | "governing" | "contained";
}

export interface GapReport {
  requirementsWithoutTests: { requirement: Entity; implementedBy: Entity[] }[];
  requirementsWithoutImplementation: Entity[];
  undocumentedCode: Entity[];
  possiblyStaleDocs: { doc: Entity; code: Entity; relation: Relation; reason: string }[];
  decisionConflicts: { a: Entity; b: Entity; reason: string; hypothesis: boolean }[];
  unresolved: ProjectIndex["unresolved"];
}

/** Relation statuses treated as trustworthy by default (facts and human assertions). */
export const TRUSTED: RelationStatus[] = ["established", "confirmed"];

const DEPENDENCY_TYPES: RelationType[] = ["calls", "imports", "extends", "implements"];
const DOC_TYPES: RelationType[] = ["documents", "mentions", "links-to", "references"];

/**
 * The retrieval API. Everything the UI shows and everything an agent receives goes through here.
 * Pure TypeScript: no Obsidian dependency, so it can back a CLI or an MCP server unchanged.
 */
export class ProjectQueryService {
  private lexical: LexicalIndex;

  constructor(readonly index: ProjectIndex, public embeddings: EmbeddingService | null = null) {
    this.lexical = new LexicalIndex(index);
  }

  // ---- lookup -------------------------------------------------------------------------------

  getEntity(id: EntityId): Entity | undefined {
    return this.index.getEntity(id);
  }

  /** Exact lookup by id, identifier (REQ-1), symbol name, qualified symbol or path. */
  lookup(term: string): Entity[] {
    const t = term.trim();
    const direct = this.index.getEntity(t);
    if (direct) return [direct];
    if (/[/.]/.test(t) && !/\s/.test(t)) {
      const files = [...this.index.entities()].filter((e) => !e.symbol && e.path && (e.path === t || e.path.endsWith("/" + t)));
      if (files.length) return files;
    }
    const upper = t.toUpperCase();
    const out: Entity[] = [];
    for (const e of this.index.entities()) {
      if (e.aliases?.includes(upper) || e.symbol === t || (CODE_SYMBOL_KINDS.has(e.kind) && e.name === t)) out.push(e);
    }
    return out.sort((a, b) => rankKind(a) - rankKind(b));
  }

  /** Find the most specific entity at a file position (for "show entity at cursor"). */
  entityAt(sourceId: string, path: string, line: number): Entity | undefined {
    let best: Entity | undefined;
    for (const e of this.index.entities()) {
      if (e.sourceId !== sourceId || e.path !== path || !e.range) continue;
      if (line < e.range.startLine || line > e.range.endLine) continue;
      if (!best || e.range.endLine - e.range.startLine < best.range!.endLine - best.range!.startLine) best = e;
    }
    return best;
  }

  // ---- search -------------------------------------------------------------------------------

  async search(query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const limit = opts.limit ?? 20;
    const accept = (e: Entity) => acceptEntity(e, opts);
    const mode = opts.mode ?? "hybrid";
    const hits = new Map<EntityId, SearchHit>();

    for (const e of this.lookup(query)) {
      if (accept(e)) hits.set(e.id, { entity: e, score: 0, matchedBy: ["exact"] });
    }
    const lex = mode === "semantic" ? [] : this.lexical.search(query, limit * 3, accept);
    let sem: { id: string; score: number }[] = [];
    if (mode !== "lexical" && this.embeddings?.space) {
      try {
        const qv = await this.embeddings.embedQuery(query);
        sem = this.embeddings.space.search(qv, limit * 3, (id) => {
          const e = this.index.getEntity(id);
          return !!e && accept(e);
        });
      } catch {
        // provider unavailable: fall back to lexical silently; callers can check embeddings status
      }
    }
    const k = 60;
    lex.forEach((h, rank) => {
      const e = this.index.getEntity(h.id)!;
      const cur = hits.get(h.id) ?? { entity: e, score: 0, matchedBy: [] };
      cur.score += 1 / (k + rank);
      cur.lexicalScore = h.score;
      if (!cur.matchedBy.includes("lexical")) cur.matchedBy.push("lexical");
      hits.set(h.id, cur);
    });
    sem.forEach((h, rank) => {
      const e = this.index.getEntity(h.id)!;
      const cur = hits.get(h.id) ?? { entity: e, score: 0, matchedBy: [] };
      cur.score += (mode === "semantic" ? 1 : 1.2) / (k + rank);
      cur.semanticScore = h.score;
      cur.matchedBy.push("semantic");
      hits.set(h.id, cur);
    });
    for (const h of hits.values()) if (h.matchedBy.includes("exact")) h.score += 1;
    return [...hits.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Nearest neighbours of an entity in the active embedding space (code-to-doc, doc-to-code, code-to-code). */
  similar(id: EntityId, opts: SearchOptions = {}): SearchHit[] {
    const space = this.embeddings?.space;
    const v = space?.get(id);
    if (!space || !v) return [];
    const self = this.index.getEntity(id);
    return space
      .search(v, opts.limit ?? 10, (other) => {
        if (other === id) return false;
        const e = this.index.getEntity(other);
        return !!e && acceptEntity(e, opts) && !(self && e.parentId === self.id) && !(self && self.parentId === e.id);
      })
      .map((h) => ({ entity: this.index.getEntity(h.id)!, score: h.score, semanticScore: h.score, matchedBy: ["semantic"] as SearchHit["matchedBy"] }));
  }

  // ---- graph --------------------------------------------------------------------------------

  relations(id: EntityId, filter: RelationFilter = {}): Relation[] {
    return this.index.relationsOf(id, filter);
  }

  neighbourhood(id: EntityId, opts: { depth?: number; filter?: RelationFilter; limit?: number } = {}): Neighbourhood {
    const depth = opts.depth ?? 1;
    const limit = opts.limit ?? 250;
    const seen = new Set<EntityId>([id]);
    const rels = new Map<string, Relation>();
    let frontier = [id];
    let truncated = false;
    for (let d = 0; d < depth && frontier.length; d++) {
      const next: EntityId[] = [];
      for (const n of frontier) {
        for (const r of this.index.relationsOf(n, opts.filter ?? {})) {
          const other = r.source === n ? r.target : r.source;
          rels.set(r.id, r);
          if (!seen.has(other)) {
            if (seen.size >= limit) {
              truncated = true;
              rels.delete(r.id);
              continue;
            }
            seen.add(other);
            next.push(other);
          }
        }
      }
      frontier = next;
    }
    const entities = [...seen].map((x) => this.index.getEntity(x)).filter((e): e is Entity => !!e);
    const relations = [...rels.values()].filter((r) => seen.has(r.source) && seen.has(r.target));
    return { center: id, entities, relations, truncated };
  }

  /** Shortest relation paths between two entities (undirected), up to `maxDepth` hops. */
  paths(from: EntityId, to: EntityId, opts: { maxDepth?: number; filter?: RelationFilter; maxPaths?: number } = {}): Relation[][] {
    const maxDepth = opts.maxDepth ?? 4;
    const maxPaths = opts.maxPaths ?? 3;
    const prev = new Map<EntityId, { via: Relation; from: EntityId }[]>();
    const dist = new Map<EntityId, number>([[from, 0]]);
    let frontier = [from];
    for (let d = 0; d < maxDepth && frontier.length && !dist.has(to); d++) {
      const next: EntityId[] = [];
      for (const n of frontier) {
        for (const r of this.index.relationsOf(n, opts.filter ?? {})) {
          const other = r.source === n ? r.target : r.source;
          const known = dist.get(other);
          if (known === undefined) {
            dist.set(other, d + 1);
            next.push(other);
          }
          if (known === undefined || known === d + 1) {
            const l = prev.get(other) ?? [];
            l.push({ via: r, from: n });
            prev.set(other, l);
          }
        }
      }
      frontier = next;
    }
    if (!dist.has(to)) return [];
    const out: Relation[][] = [];
    const walk = (node: EntityId, acc: Relation[]) => {
      if (out.length >= maxPaths) return;
      if (node === from) {
        out.push([...acc].reverse());
        return;
      }
      for (const p of prev.get(node) ?? []) walk(p.from, [...acc, p.via]);
    };
    walk(to, []);
    return out;
  }

  /**
   * What might be affected by changing `id`: code that depends on it (transitively), tests that exercise it,
   * documentation that describes it, and requirements/decisions that govern it.
   */
  impact(id: EntityId, opts: { depth?: number; includeSuggested?: boolean; limit?: number } = {}): ImpactItem[] {
    const depth = opts.depth ?? 3;
    const statuses: RelationStatus[] = opts.includeSuggested ? [...TRUSTED, "suggested"] : TRUSTED;
    const result = new Map<EntityId, ImpactItem>();
    const start = this.index.getEntity(id);
    if (!start) return [];
    // Changing a class or file changes its members.
    const roots = [id, ...this.descendants(id)];
    for (const r of roots.slice(1)) {
      const e = this.index.getEntity(r);
      if (e) result.set(r, { entity: e, distance: 0, path: [], role: "contained" });
    }
    let frontier: { id: EntityId; path: Relation[] }[] = roots.map((r) => ({ id: r, path: [] }));
    const visited = new Set(roots);
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next: typeof frontier = [];
      for (const f of frontier) {
        for (const r of this.index.relationsOf(f.id, { direction: "in", statuses })) {
          const e = this.index.getEntity(r.source);
          if (!e || visited.has(e.id)) continue;
          let role: ImpactItem["role"] | null = null;
          if (r.type === "tests" || r.type === "verifies") role = "test";
          else if (DEPENDENCY_TYPES.includes(r.type)) role = "dependent";
          else if (DOC_TYPES.includes(r.type) && PROSE_KINDS.has(e.kind)) role = "documentation";
          else if (r.type === "implemented-by" || r.type === "constrains") role = "governing";
          if (!role) continue;
          visited.add(e.id);
          const path = [...f.path, r];
          result.set(e.id, { entity: e, distance: d, path, role });
          // Only code dependents propagate further; docs, tests and governing artefacts are leaves.
          if (role === "dependent") next.push({ id: e.id, path });
        }
      }
      frontier = next;
    }
    return [...result.values()].sort((a, b) => a.distance - b.distance).slice(0, opts.limit ?? 200);
  }

  private descendants(id: EntityId): EntityId[] {
    const out: EntityId[] = [];
    const stack = [id];
    while (stack.length) {
      const n = stack.pop()!;
      for (const c of this.index.children(n)) {
        out.push(c.id);
        stack.push(c.id);
      }
    }
    return out;
  }

  // ---- analytics ------------------------------------------------------------------------------

  gaps(opts: { conflictSimilarity?: number } = {}): GapReport {
    const report: GapReport = { requirementsWithoutTests: [], requirementsWithoutImplementation: [], undocumentedCode: [], possiblyStaleDocs: [], decisionConflicts: [], unresolved: this.index.unresolved };
    const trusted = (r: Relation) => TRUSTED.includes(r.status);

    for (const e of this.index.entities()) {
      if (e.kind === "requirement") {
        // A document that only groups requirement sections is not itself a requirement to check.
        if (!e.symbol && this.index.children(e.id).some((c) => c.kind === "requirement")) continue;
        const rels = this.index.relationsOf(e.id).filter(trusted);
        const impl = rels
          .filter((r) => (r.type === "implemented-by" && r.source === e.id) || (r.target === e.id && r.type === "references" && CODE_KINDS.has(this.index.getEntity(r.source)?.kind ?? "source")))
          .map((r) => this.index.getEntity(r.source === e.id ? r.target : r.source))
          .filter((x): x is Entity => !!x && CODE_KINDS.has(x.kind) && x.kind !== "test" && x.kind !== "test-suite");
        const directTests = rels.some((r) => r.target === e.id && (r.type === "verifies" || (r.type === "references" && isTestEntity(this.index.getEntity(r.source)))));
        const indirectTests = impl.some((c) => this.index.relationsOf(c.id, { direction: "in", types: ["tests"] }).some(trusted));
        if (!directTests && !indirectTests) report.requirementsWithoutTests.push({ requirement: e, implementedBy: impl });
        if (!impl.length) report.requirementsWithoutImplementation.push(e);
      }
      if ((e.kind === "function" || e.kind === "class" || e.kind === "interface") && e.metadata.exported && !isTestEntity(e)) {
        const documented = this.index.relationsOf(e.id, { direction: "in" }).some((r) => trusted(r) && PROSE_KINDS.has(this.index.getEntity(r.source)?.kind ?? "source"));
        if (!documented && !e.summary) report.undocumentedCode.push(e);
      }
    }

    // Staleness: a doc points at code that changed after the doc (or after a human confirmed the link).
    for (const r of this.index.relations()) {
      if (!trusted(r) || r.type === "contains") continue;
      const s = this.index.getEntity(r.source);
      const t = this.index.getEntity(r.target);
      if (!s || !t) continue;
      const [doc, code] = PROSE_KINDS.has(s.kind) && CODE_KINDS.has(t.kind) ? [s, t] : PROSE_KINDS.has(t.kind) && CODE_KINDS.has(s.kind) ? [t, s] : [null, null];
      if (!doc || !code) continue;
      const codeHashAtLink = doc === s ? r.targetHash : r.sourceHash;
      if (r.status === "confirmed" && codeHashAtLink && codeHashAtLink !== code.contentHash && code.updatedAt > doc.updatedAt) {
        report.possiblyStaleDocs.push({ doc, code, relation: r, reason: `${code.name} changed after this link was confirmed` });
      } else if (r.status === "established" && code.updatedAt > doc.updatedAt) {
        report.possiblyStaleDocs.push({ doc, code, relation: r, reason: `${code.name} changed after the document was last edited` });
      }
    }

    // Decisions: accepted ADRs constraining the same entity, or (hypothesis) very similar accepted ADRs.
    const decisions = [...this.index.entities()].filter((e) => e.kind === "decision" && !e.symbol && !/supersed|deprecat|rejected/i.test(String(e.metadata.status ?? "")));
    const superseded = new Set([...this.index.relations()].filter((r) => r.type === "supersedes" && trusted(r)).map((r) => r.target));
    const active = decisions.filter((d) => !superseded.has(d.id));
    const constrained = new Map<EntityId, Entity[]>();
    for (const d of active) {
      for (const r of this.index.relationsOf(d.id, { direction: "out", types: ["constrains"] }).filter(trusted)) {
        const l = constrained.get(r.target) ?? [];
        l.push(d);
        constrained.set(r.target, l);
      }
    }
    const seenPairs = new Set<string>();
    for (const [target, ds] of constrained) {
      for (let i = 0; i < ds.length; i++)
        for (let j = i + 1; j < ds.length; j++) {
          const key = [ds[i].id, ds[j].id].sort().join("|");
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);
          report.decisionConflicts.push({ a: ds[i], b: ds[j], reason: `Both constrain ${this.index.getEntity(target)?.name ?? target}; check they agree`, hypothesis: false });
        }
    }
    const space = this.embeddings?.space;
    if (space) {
      const threshold = opts.conflictSimilarity ?? 0.8;
      for (let i = 0; i < active.length; i++) {
        const va = space.get(active[i].id);
        if (!va) continue;
        for (let j = i + 1; j < active.length; j++) {
          const vb = space.get(active[j].id);
          if (!vb) continue;
          let s = 0;
          for (let k = 0; k < va.length; k++) s += va[k] * vb[k];
          const key = [active[i].id, active[j].id].sort().join("|");
          if (s >= threshold && !seenPairs.has(key)) {
            seenPairs.add(key);
            report.decisionConflicts.push({ a: active[i], b: active[j], reason: `Similar topic (similarity ${s.toFixed(2)}); possibly overlapping or contradictory`, hypothesis: true });
          }
        }
      }
    }
    return report;
  }

  filterRelations(rels: Relation[], f: RelationFilter): Relation[] {
    return rels.filter((r) => matches(r, f));
  }
}

function isTestEntity(e: Entity | undefined): boolean {
  return !!e && (e.kind === "test" || e.kind === "test-suite" || !!e.metadata.test);
}

function acceptEntity(e: Entity, opts: SearchOptions): boolean {
  if (e.kind === "source" || e.kind === "module") return false;
  if (opts.kinds && !opts.kinds.includes(e.kind)) return false;
  if (opts.domain === "code" && !CODE_KINDS.has(e.kind)) return false;
  if (opts.domain === "prose" && !PROSE_KINDS.has(e.kind)) return false;
  return true;
}

function rankKind(e: Entity): number {
  if (CODE_SYMBOL_KINDS.has(e.kind)) return 0;
  if (e.kind === "requirement" || e.kind === "decision") return 1;
  if (e.symbol) return 2;
  return 3;
}
