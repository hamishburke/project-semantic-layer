import { hashString } from "../hash";
import { tokenize } from "../text";
import type { EmbeddingProvider, ProviderInfo } from "./provider";
import { l2normalize } from "./provider";

/**
 * Built-in, offline "embedding": signed feature hashing of identifier-aware tokens and bigrams.
 * It is a lexical baseline, not a semantic model: it finds code and prose that share vocabulary
 * (after splitting camelCase), and cannot bridge synonyms. Results are labelled lexical.
 */
export class LexicalHashProvider implements EmbeddingProvider {
  readonly info: ProviderInfo = { providerId: "lexical-hash", model: "token-hash", version: "1", nature: "lexical", local: true };
  dimensions: number;

  constructor(dimensions = 1024) {
    this.dimensions = dimensions;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vector(t));
  }

  vector(text: string): Float32Array {
    const v = new Float32Array(this.dimensions);
    const toks = tokenize(text);
    const counts = new Map<string, number>();
    for (let i = 0; i < toks.length; i++) {
      counts.set(toks[i], (counts.get(toks[i]) ?? 0) + 1);
      if (i + 1 < toks.length) counts.set(`${toks[i]}_${toks[i + 1]}`, (counts.get(`${toks[i]}_${toks[i + 1]}`) ?? 0) + 0.5);
    }
    for (const [tok, c] of counts) {
      const h = parseInt(hashString(tok).slice(-7), 36);
      const idx = h % this.dimensions;
      const sign = (h >> 3) & 1 ? 1 : -1;
      v[idx] += sign * (1 + Math.log(c));
    }
    return l2normalize(v);
  }

  async check() {
    return { ok: true, message: "Built-in lexical model: runs locally, nothing leaves your device." };
  }
}
