import type { Entity } from "../core/model";
import type { ProjectQueryService } from "../core/query/service";

/**
 * A manually verified retrieval case. `from` is an entity id (entity-to-entity retrieval)
 * or `query` is free text. `expected` lists entity ids a correct answer must surface.
 */
export interface EvalCase {
  name: string;
  from?: string;
  query?: string;
  /** Restrict candidates to the other modality (doc-to-code, code-to-doc). */
  domain: "code" | "prose";
  expected: string[];
}

export interface EvalReport {
  space: string;
  cases: number;
  recallAt5: number;
  recallAt10: number;
  mrr: number;
  perCase: { name: string; firstHitRank: number | null; found5: number; expected: number; top: string[] }[];
}

/** Recall@k and mean reciprocal rank for semantic retrieval (similar() for entities, search() for text). */
export async function runEvaluation(q: ProjectQueryService, cases: EvalCase[]): Promise<EvalReport> {
  const per: EvalReport["perCase"] = [];
  let r5 = 0;
  let r10 = 0;
  let mrr = 0;
  for (const c of cases) {
    let ranked: Entity[];
    if (c.from) ranked = q.similar(c.from, { domain: c.domain, limit: 10 }).map((h) => h.entity);
    else ranked = (await q.search(c.query ?? "", { domain: c.domain, limit: 10, mode: "semantic" })).map((h) => h.entity);
    const ids = ranked.map((e) => e.id);
    const missing = c.expected.filter((e) => !q.getEntity(e));
    if (missing.length) throw new Error(`Case "${c.name}" expects unknown entities: ${missing.join(", ")}`);
    const found5 = c.expected.filter((e) => ids.slice(0, 5).includes(e)).length;
    const found10 = c.expected.filter((e) => ids.includes(e)).length;
    const first = ids.findIndex((id) => c.expected.includes(id));
    r5 += found5 / c.expected.length;
    r10 += found10 / c.expected.length;
    mrr += first >= 0 ? 1 / (first + 1) : 0;
    per.push({ name: c.name, firstHitRank: first >= 0 ? first + 1 : null, found5, expected: c.expected.length, top: ids.slice(0, 5) });
  }
  const n = cases.length || 1;
  return { space: q.embeddings?.space?.key ?? "none", cases: cases.length, recallAt5: round(r5 / n), recallAt10: round(r10 / n), mrr: round(mrr / n), perCase: per };
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}
