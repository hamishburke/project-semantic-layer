import type { ProjectIndex } from "../index/store";
import type { Entity } from "../model";
import { tokenize } from "../text";

interface Doc {
  id: string;
  len: number;
  tf: Map<string, number>;
}

/**
 * BM25 over entity names (boosted), symbols, aliases, summaries and content.
 * Rebuilt lazily when the index generation changes.
 */
export class LexicalIndex {
  private docs: Doc[] = [];
  private df = new Map<string, number>();
  private postings = new Map<string, number[]>();
  private avgLen = 1;
  private builtFor = -1;

  constructor(private readonly index: ProjectIndex) {}

  private build(): void {
    if (this.builtFor === this.index.generation) return;
    this.docs = [];
    this.df = new Map();
    this.postings = new Map();
    let total = 0;
    for (const e of this.index.entities()) {
      if (e.kind === "source") continue;
      const tf = new Map<string, number>();
      const addAll = (text: string | undefined, weight: number) => {
        if (!text) return;
        for (const t of tokenize(text)) tf.set(t, (tf.get(t) ?? 0) + weight);
      };
      addAll(e.name, 3);
      addAll(e.symbol, 1);
      addAll((e.aliases ?? []).join(" "), 3);
      addAll(e.path, 0.5);
      addAll(e.summary, 1);
      addAll(e.text, 1);
      let len = 0;
      for (const v of tf.values()) len += v;
      const di = this.docs.length;
      this.docs.push({ id: e.id, len, tf });
      total += len;
      for (const t of tf.keys()) {
        this.df.set(t, (this.df.get(t) ?? 0) + 1);
        const p = this.postings.get(t);
        if (p) p.push(di);
        else this.postings.set(t, [di]);
      }
    }
    this.avgLen = this.docs.length ? total / this.docs.length : 1;
    this.builtFor = this.index.generation;
  }

  search(query: string, limit = 20, accept?: (e: Entity) => boolean): { id: string; score: number }[] {
    this.build();
    const terms = [...new Set(tokenize(query))];
    if (!terms.length) return [];
    const N = this.docs.length;
    const k1 = 1.2;
    const b = 0.75;
    const scores = new Map<number, number>();
    for (const t of terms) {
      const posting = this.postings.get(t);
      if (!posting) continue;
      const idf = Math.log(1 + (N - posting.length + 0.5) / (posting.length + 0.5));
      for (const di of posting) {
        const d = this.docs[di];
        const f = d.tf.get(t) ?? 0;
        const s = idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / this.avgLen)));
        scores.set(di, (scores.get(di) ?? 0) + s);
      }
    }
    const out: { id: string; score: number }[] = [];
    for (const [di, s] of scores) {
      const id = this.docs[di].id;
      if (accept) {
        const e = this.index.getEntity(id);
        if (!e || !accept(e)) continue;
      }
      out.push({ id, score: s });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
