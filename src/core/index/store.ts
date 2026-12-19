import { pairKey, sourceEntityId } from "../ids";
import type { Entity, EntityId, IndexStats, RawRef, Relation, RelationOrigin, RelationStatus, RelationType } from "../model";

export interface FileRecord {
  sourceId: string;
  path: string;
  mtime: number;
  size: number;
  hash: string;
  parser: string;
  entities: Entity[];
  relations: Relation[];
  refs: RawRef[];
  diagnostics: string[];
  indexedAt: number;
}

export interface ReviewDecision {
  status: "confirmed" | "rejected";
  /** The relation type the reviewer settled on (may differ from the suggestion). */
  type: RelationType;
  source: EntityId;
  target: EntityId;
  note?: string;
  decidedAt: number;
  /** Endpoint hashes at decision time, for staleness checks. */
  sourceHash?: string;
  targetHash?: string;
  /** Evidence the reviewer saw. */
  evidence: Relation["evidence"];
  origin: RelationOrigin;
  confidence?: number;
}

export interface UserGraphData {
  /** Relations created by the user in the plugin UI. Never stored in source files. */
  explicit: Relation[];
  /** Decisions on suggestions, keyed by pairKey(source, target, suggestedType). */
  reviews: Record<string, ReviewDecision>;
}

export interface IndexSnapshot {
  version: number;
  savedAt: number;
  revisions: Record<string, string>;
  sources: Entity[];
  files: FileRecord[];
  suggestions: Relation[];
}

export const SNAPSHOT_VERSION = 1;

export interface RelationFilter {
  types?: RelationType[];
  origins?: RelationOrigin[];
  statuses?: RelationStatus[];
  direction?: "out" | "in" | "both";
}

/**
 * The in-memory project model: entities, relations from every origin, and adjacency.
 * File records own their entities; derived relations are recomputed by the resolver.
 */
export class ProjectIndex {
  readonly files = new Map<string, FileRecord>();
  readonly sourceEntities = new Map<string, Entity>();
  readonly revisions = new Map<string, string>();
  private entityMap = new Map<EntityId, Entity>();
  private derived = new Map<string, Relation>();
  private moduleEntities = new Map<EntityId, Entity>();
  private suggestionMap = new Map<string, Relation>();
  private all = new Map<string, Relation>();
  private out = new Map<EntityId, Relation[]>();
  private inc = new Map<EntityId, Relation[]>();
  /** Bumped on every structural change; caches key off it. */
  generation = 0;
  unresolved: { from: EntityId; kind: string; target: string; line?: number }[] = [];

  constructor(public user: UserGraphData = { explicit: [], reviews: {} }) {}

  static fileKey(sourceId: string, path: string): string {
    return `${sourceId}:${path}`;
  }

  // ---- entities ---------------------------------------------------------------------------

  getEntity(id: EntityId): Entity | undefined {
    return this.entityMap.get(id);
  }

  entities(): IterableIterator<Entity> {
    return this.entityMap.values();
  }

  get entityCount(): number {
    return this.entityMap.size;
  }

  setFile(record: FileRecord): void {
    const key = ProjectIndex.fileKey(record.sourceId, record.path);
    const prev = this.files.get(key);
    if (prev) for (const e of prev.entities) this.entityMap.delete(e.id);
    this.files.set(key, record);
    for (const e of record.entities) this.entityMap.set(e.id, e);
  }

  removeFile(sourceId: string, path: string): boolean {
    const key = ProjectIndex.fileKey(sourceId, path);
    const prev = this.files.get(key);
    if (!prev) return false;
    for (const e of prev.entities) this.entityMap.delete(e.id);
    this.files.delete(key);
    return true;
  }

  removeSource(sourceId: string): void {
    for (const [key, rec] of [...this.files]) if (rec.sourceId === sourceId && key) this.removeFile(rec.sourceId, rec.path);
    this.sourceEntities.delete(sourceId);
    this.entityMap.delete(sourceEntityId(sourceId));
    this.revisions.delete(sourceId);
  }

  setSourceEntity(e: Entity): void {
    this.sourceEntities.set(e.sourceId, e);
    this.entityMap.set(e.id, e);
  }

  setDerived(relations: Relation[], modules: Entity[], unresolved: ProjectIndex["unresolved"]): void {
    for (const m of this.moduleEntities.keys()) this.entityMap.delete(m);
    this.moduleEntities = new Map(modules.map((m) => [m.id, m]));
    for (const m of modules) this.entityMap.set(m.id, m);
    const prev = this.derived;
    this.derived = new Map();
    for (const r of relations) {
      const old = prev.get(r.id);
      if (old) r.createdAt = old.createdAt;
      this.derived.set(r.id, r);
    }
    this.unresolved = unresolved;
    this.rebuildAdjacency();
  }

  setSuggestions(relations: Relation[]): void {
    this.suggestionMap = new Map(relations.map((r) => [r.id, r]));
    this.rebuildAdjacency();
  }

  suggestions(): Relation[] {
    return [...this.suggestionMap.values()];
  }

  // ---- relations --------------------------------------------------------------------------

  /**
   * Rebuild the merged relation set. Precedence for the same (source, type, target):
   * explicit user relation > reviewed decision > derived. Rejected suggestions are kept but flagged.
   */
  rebuildAdjacency(): void {
    this.all = new Map();
    const add = (r: Relation) => {
      if (!this.entityMap.has(r.source) || !this.entityMap.has(r.target)) return;
      this.all.set(r.id, r);
    };
    for (const rec of this.files.values()) for (const r of rec.relations) add(r);
    for (const r of this.derived.values()) add(r);
    const reviewed = new Set<string>();
    for (const [key, d] of Object.entries(this.user.reviews)) {
      reviewed.add(key);
      if (d.status !== "confirmed") continue;
      add({
        id: `review:${key}`,
        source: d.source,
        target: d.target,
        type: d.type,
        origin: d.origin,
        status: "confirmed",
        confidence: d.confidence,
        evidence: d.evidence,
        createdAt: d.decidedAt,
        updatedAt: d.decidedAt,
        sourceHash: d.sourceHash,
        targetHash: d.targetHash,
        note: d.note,
      });
    }
    for (const s of this.suggestionMap.values()) {
      if (reviewed.has(pairKey(s.source, s.target, s.type))) continue;
      add(s);
    }
    for (const r of this.user.explicit) add(r);
    this.out = new Map();
    this.inc = new Map();
    for (const r of this.all.values()) {
      push(this.out, r.source, r);
      push(this.inc, r.target, r);
    }
    this.generation++;
  }

  relations(): IterableIterator<Relation> {
    return this.all.values();
  }

  getRelation(id: string): Relation | undefined {
    return this.all.get(id);
  }

  relationsOf(id: EntityId, filter: RelationFilter = {}): Relation[] {
    const dir = filter.direction ?? "both";
    const list: Relation[] = [];
    if (dir !== "in") list.push(...(this.out.get(id) ?? []));
    if (dir !== "out") list.push(...(this.inc.get(id) ?? []));
    return list.filter((r) => matches(r, filter));
  }

  children(id: EntityId): Entity[] {
    return (this.out.get(id) ?? [])
      .filter((r) => r.type === "contains")
      .map((r) => this.entityMap.get(r.target))
      .filter((e): e is Entity => !!e);
  }

  stats(): IndexStats {
    const byKind: IndexStats["byKind"] = {};
    for (const e of this.entityMap.values()) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    const byOrigin: IndexStats["byOrigin"] = {};
    const byStatus: IndexStats["byStatus"] = {};
    for (const r of this.all.values()) {
      byOrigin[r.origin] = (byOrigin[r.origin] ?? 0) + 1;
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    }
    return {
      sources: this.sourceEntities.size,
      files: this.files.size,
      entities: this.entityMap.size,
      relations: this.all.size,
      byKind,
      byOrigin,
      byStatus,
    };
  }

  // ---- persistence ------------------------------------------------------------------------

  toSnapshot(): IndexSnapshot {
    return {
      version: SNAPSHOT_VERSION,
      savedAt: Date.now(),
      revisions: Object.fromEntries(this.revisions),
      sources: [...this.sourceEntities.values()],
      files: [...this.files.values()],
      suggestions: [...this.suggestionMap.values()],
    };
  }

  loadSnapshot(s: IndexSnapshot): boolean {
    if (!s || s.version !== SNAPSHOT_VERSION) return false;
    this.files.clear();
    this.entityMap.clear();
    this.sourceEntities.clear();
    this.revisions.clear();
    for (const [k, v] of Object.entries(s.revisions ?? {})) this.revisions.set(k, v);
    for (const e of s.sources ?? []) this.setSourceEntity(e);
    for (const f of s.files ?? []) this.setFile(f);
    this.suggestionMap = new Map((s.suggestions ?? []).map((r) => [r.id, r]));
    return true;
  }

  clear(): void {
    this.files.clear();
    this.entityMap.clear();
    this.sourceEntities.clear();
    this.revisions.clear();
    this.derived.clear();
    this.moduleEntities.clear();
    this.suggestionMap.clear();
    this.rebuildAdjacency();
  }
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

export function matches(r: Relation, f: RelationFilter): boolean {
  if (f.types && !f.types.includes(r.type)) return false;
  if (f.origins && !f.origins.includes(r.origin)) return false;
  if (f.statuses && !f.statuses.includes(r.status)) return false;
  return true;
}
