import type { ProjectIndex, ReviewDecision } from "../index/store";
import { pairKey, relationId } from "../ids";
import type { EntityId, Relation, RelationType } from "../model";

/**
 * Review workflow for suggested relationships. Decisions live in user data (not in the derived index),
 * survive rebuilds, and can be undone. Nothing here edits source documents.
 */
export class ReviewService {
  constructor(private readonly index: ProjectIndex, private readonly clock: () => number = Date.now) {}

  private decide(rel: Relation, status: ReviewDecision["status"], opts: { type?: RelationType; note?: string }): ReviewDecision {
    const s = this.index.getEntity(rel.source);
    const t = this.index.getEntity(rel.target);
    const decision: ReviewDecision = {
      status,
      type: opts.type ?? rel.type,
      source: rel.source,
      target: rel.target,
      note: opts.note,
      decidedAt: this.clock(),
      sourceHash: s?.contentHash,
      targetHash: t?.contentHash,
      evidence: rel.evidence,
      origin: rel.origin,
      confidence: rel.confidence,
    };
    this.index.user.reviews[pairKey(rel.source, rel.target, rel.type)] = decision;
    this.index.rebuildAdjacency();
    return decision;
  }

  confirm(relationIdOrRel: string | Relation, opts: { type?: RelationType; note?: string } = {}): ReviewDecision {
    return this.decide(this.lookup(relationIdOrRel), "confirmed", opts);
  }

  reject(relationIdOrRel: string | Relation, note?: string): ReviewDecision {
    return this.decide(this.lookup(relationIdOrRel), "rejected", { note });
  }

  /** Remove a decision; the suggestion reappears if it is still generated. */
  undo(source: EntityId, target: EntityId, type: RelationType): boolean {
    const key = pairKey(source, target, type);
    if (!(key in this.index.user.reviews)) return false;
    delete this.index.user.reviews[key];
    this.index.rebuildAdjacency();
    return true;
  }

  annotate(source: EntityId, target: EntityId, type: RelationType, note: string): void {
    const d = this.index.user.reviews[pairKey(source, target, type)];
    if (d) d.note = note;
    const explicit = this.index.user.explicit.find((r) => r.source === source && r.target === target && r.type === type);
    if (explicit) {
      explicit.note = note;
      explicit.updatedAt = this.clock();
    }
    this.index.rebuildAdjacency();
  }

  /** Create a relation asserted by the user in the plugin (stored in plugin data, not in their files). */
  addExplicit(source: EntityId, target: EntityId, type: RelationType, note?: string): Relation {
    const s = this.index.getEntity(source);
    const t = this.index.getEntity(target);
    if (!s || !t) throw new Error("Both entities must exist in the index");
    const now = this.clock();
    const rel: Relation = {
      id: relationId(source, type, target, "explicit"),
      source,
      target,
      type,
      origin: "explicit",
      status: "confirmed",
      evidence: [{ kind: "user", description: note ? `Added by you: ${note}` : "Added by you in Project Semantic Layer" }],
      createdAt: now,
      updatedAt: now,
      sourceHash: s.contentHash,
      targetHash: t.contentHash,
      sourceRevision: s.revision,
      targetRevision: t.revision,
      note,
    };
    this.index.user.explicit = this.index.user.explicit.filter((r) => r.id !== rel.id);
    this.index.user.explicit.push(rel);
    this.index.rebuildAdjacency();
    return rel;
  }

  removeExplicit(relationIdToRemove: string): boolean {
    const before = this.index.user.explicit.length;
    this.index.user.explicit = this.index.user.explicit.filter((r) => r.id !== relationIdToRemove);
    this.index.rebuildAdjacency();
    return this.index.user.explicit.length < before;
  }

  pending(): Relation[] {
    return [...this.index.relations()].filter((r) => r.status === "suggested").sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
  }

  decisions(): (ReviewDecision & { key: string })[] {
    return Object.entries(this.index.user.reviews).map(([key, d]) => ({ ...d, key })).sort((a, b) => b.decidedAt - a.decidedAt);
  }

  private lookup(r: string | Relation): Relation {
    if (typeof r !== "string") return r;
    const rel = this.index.getRelation(r) ?? this.index.suggestions().find((s) => s.id === r);
    if (!rel) throw new Error(`Unknown relation ${r}`);
    return rel;
  }
}
