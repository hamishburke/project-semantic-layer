import type { VectorSpace } from "../embeddings/vector-store";
import type { ProjectIndex } from "../index/store";
import { pairKey, relationId, splitEntityId } from "../ids";
import type { Entity, EntityId, EntityKind, Relation, RelationOrigin, RelationType } from "../model";
import { CODE_KINDS, KNOWLEDGE_KINDS, PROSE_KINDS } from "../model";
import { bestPassage, sharedTerms } from "../text";

export interface SuggestOptions {
  /** Minimum cosine similarity. Calibrate per model: scores are not comparable across models. */
  minScore: number;
  perEntity: number;
  maxTotal: number;
  /** "semantic" for learned models, "lexical" for the built-in token model. */
  origin: RelationOrigin;
}

export const DEFAULT_SUGGEST_OPTIONS: SuggestOptions = { minScore: 0.5, perEntity: 3, maxTotal: 1000, origin: "semantic" };

const SUGGESTABLE_CODE: ReadonlySet<EntityKind> = new Set<EntityKind>(["function", "method", "class", "interface", "type", "enum", "test", "test-suite"]);

/** Guess the most useful relation type and direction for a cross-domain pair. */
export function inferRelation(a: Entity, b: Entity): { source: Entity; target: Entity; type: RelationType } {
  const isCode = (e: Entity) => CODE_KINDS.has(e.kind);
  const isTest = (e: Entity) => e.kind === "test" || e.kind === "test-suite";
  const [prose, other] = PROSE_KINDS.has(a.kind) ? [a, b] : [b, a];
  if (isCode(other)) {
    if (prose.kind === "requirement") return isTest(other) ? { source: other, target: prose, type: "verifies" } : { source: prose, target: other, type: "implemented-by" };
    if (prose.kind === "decision") return { source: prose, target: other, type: "constrains" };
    if (prose.kind === "research") return { source: other, target: prose, type: "informed-by" };
    if (prose.kind === "concept") return { source: prose, target: other, type: "related-to" };
    return { source: prose, target: other, type: "documents" };
  }
  // prose <-> prose
  if (a.kind === "decision" && b.kind === "research") return { source: a, target: b, type: "informed-by" };
  if (b.kind === "decision" && a.kind === "research") return { source: b, target: a, type: "informed-by" };
  return a.id < b.id ? { source: a, target: b, type: "related-to" } : { source: b, target: a, type: "related-to" };
}

function eligiblePair(a: Entity, b: Entity): boolean {
  const aProse = PROSE_KINDS.has(a.kind);
  const bProse = PROSE_KINDS.has(b.kind);
  if (aProse !== bProse) return SUGGESTABLE_CODE.has(aProse ? b.kind : a.kind);
  // prose-prose only between knowledge artefacts (research, decisions, requirements, concepts) in different files
  if (aProse && bProse) return (KNOWLEDGE_KINDS.has(a.kind) || KNOWLEDGE_KINDS.has(b.kind)) && splitEntityId(a.id).file !== splitEntityId(b.id).file;
  return false; // code-code similarity is available as a query, not as suggestions
}

/**
 * Generate reviewable suggestions from embedding similarity. Never produces asserted relations:
 * every result has status "suggested" and carries its score, the embedding space and the passages
 * that matched, so a reviewer can see why it was proposed.
 */
export function generateSuggestions(index: ProjectIndex, space: VectorSpace, opts: Partial<SuggestOptions> = {}, now = Date.now()): Relation[] {
  const o = { ...DEFAULT_SUGGEST_OPTIONS, ...opts };
  const reviewedPairs = new Set<string>();
  for (const d of Object.values(index.user.reviews)) {
    reviewedPairs.add(`${d.source}|${d.target}`);
    reviewedPairs.add(`${d.target}|${d.source}`);
  }
  const connected = (a: EntityId, b: EntityId) =>
    index.relationsOf(a).some((r) => r.status !== "suggested" && (r.source === b || r.target === b));
  const related = (a: EntityId, b: EntityId) => {
    const fa = splitEntityId(a).file;
    const fb = splitEntityId(b).file;
    return fa === fb;
  };

  const anchors: Entity[] = [];
  for (const id of space.keys()) {
    const e = index.getEntity(id);
    if (e && PROSE_KINDS.has(e.kind)) anchors.push(e);
  }

  const out = new Map<string, Relation>();
  for (const a of anchors) {
    const va = space.get(a.id);
    if (!va) continue;
    const hits = space.search(va, o.perEntity * 4 + 2, (id) => id !== a.id);
    let kept = 0;
    for (const h of hits) {
      if (kept >= o.perEntity || h.score < o.minScore) break;
      const b = index.getEntity(h.id);
      if (!b || !eligiblePair(a, b) || related(a.id, b.id)) continue;
      if (reviewedPairs.has(`${a.id}|${b.id}`) || connected(a.id, b.id)) continue;
      const { source, target, type } = inferRelation(a, b);
      const key = pairKey(source.id, target.id, type);
      if (out.has(key)) continue;
      const terms = sharedTerms(source.text, target.text);
      out.set(key, {
        id: relationId(source.id, type, target.id, o.origin),
        source: source.id,
        target: target.id,
        type,
        origin: o.origin,
        status: "suggested",
        confidence: Math.round(h.score * 1000) / 1000,
        evidence: [
          { kind: "similarity", description: `Cosine similarity ${h.score.toFixed(3)} in ${space.key}`, score: h.score, space: space.key },
          ...(terms.length ? [{ kind: "shared-terms" as const, description: `Shared terms: ${terms.join(", ")}`, terms }] : []),
          { kind: "source-span", description: bestPassage(source.text, target.text), location: { sourceId: source.sourceId, path: source.path, range: source.range } },
          { kind: "source-span", description: bestPassage(target.text, source.text), location: { sourceId: target.sourceId, path: target.path, range: target.range } },
        ],
        createdAt: now,
        updatedAt: now,
        sourceHash: source.contentHash,
        targetHash: target.contentHash,
        sourceRevision: source.revision,
        targetRevision: target.revision,
      });
      kept++;
    }
  }
  return [...out.values()].sort((x, y) => (y.confidence ?? 0) - (x.confidence ?? 0)).slice(0, o.maxTotal);
}
