import { yieldToEventLoop } from "../async";
import type { AbortSignalLike } from "../connectors/types";
import { throwIfCancelled } from "../connectors/types";
import type { ProjectIndex } from "../index/store";
import type { Entity, EntityKind } from "../model";
import type { EmbeddingProvider } from "./provider";
import { spaceKey } from "./provider";
import { VectorSpace } from "./vector-store";

export const EMBEDDABLE_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  "function", "method", "class", "interface", "type", "enum", "variable", "test", "test-suite",
  "code-file", "document", "section", "requirement", "decision", "research", "concept",
]);

export interface EmbeddingRunResult {
  embedded: number;
  reused: number;
  removed: number;
  skipped: number;
  requests: number;
  space: string;
  durationMs: number;
}

export interface EmbeddingOptions {
  batchSize: number;
  maxCharsPerEntity: number;
  /** Upper bound of entities embedded in one run, to keep runs short and costs predictable. */
  maxPerRun: number;
  minChars: number;
}

export const DEFAULT_EMBEDDING_OPTIONS: EmbeddingOptions = { batchSize: 16, maxCharsPerEntity: 2000, maxPerRun: 5000, minChars: 40 };

/** Text sent to the model for an entity: what it is, where it lives, its docs and its content. */
export function embeddingText(e: Entity, maxChars: number): string {
  const head = e.symbol && e.language !== "markdown" ? `${e.kind} ${e.symbol} (${e.path})` : `${e.name} (${e.path})`;
  const parts = [head];
  if (e.summary && !e.text.includes(e.summary.slice(0, 40))) parts.push(e.summary);
  parts.push(e.text);
  return parts.join("\n").slice(0, maxChars);
}

export function isEmbeddable(e: Entity, opts: Pick<EmbeddingOptions, "minChars">): boolean {
  if (!EMBEDDABLE_KINDS.has(e.kind)) return false;
  if (e.text.trim().length < opts.minChars) return false;
  if (e.kind === "variable" && !e.summary) return false;
  return true;
}

/**
 * Keeps the vectors of one embedding space in sync with the index. Only entities whose content
 * hash changed are sent to the provider.
 */
export class EmbeddingService {
  readonly opts: EmbeddingOptions;
  space: VectorSpace | null = null;

  constructor(readonly provider: EmbeddingProvider, opts: Partial<EmbeddingOptions> = {}, existing?: VectorSpace | null) {
    this.opts = { ...DEFAULT_EMBEDDING_OPTIONS, ...opts };
    if (existing && provider.dimensions && existing.key === spaceKey(provider.info, provider.dimensions)) this.space = existing;
    else if (existing && !provider.dimensions && existing.key.startsWith(spaceKey(provider.info, null).replace(/\?$/, ""))) {
      this.space = existing;
      provider.dimensions = existing.dims;
    }
  }

  get key(): string {
    return spaceKey(this.provider.info, this.provider.dimensions);
  }

  pending(index: ProjectIndex): Entity[] {
    const out: Entity[] = [];
    for (const e of index.entities()) {
      if (!isEmbeddable(e, this.opts)) continue;
      if (this.space?.has(e.id, e.contentHash)) continue;
      out.push(e);
    }
    return out;
  }

  async sync(index: ProjectIndex, options: { signal?: AbortSignalLike; onProgress?: (done: number, total: number) => void } = {}): Promise<EmbeddingRunResult> {
    const started = Date.now();
    const result: EmbeddingRunResult = { embedded: 0, reused: 0, removed: 0, skipped: 0, requests: 0, space: this.key, durationMs: 0 };
    // Drop vectors for entities that no longer exist or are no longer embeddable.
    if (this.space) {
      for (const id of this.space.keys()) {
        const e = index.getEntity(id);
        if (!e || !isEmbeddable(e, this.opts)) {
          this.space.remove(id);
          result.removed++;
        }
      }
    }
    const todo = this.pending(index);
    result.reused = (this.space?.size ?? 0);
    const work = todo.slice(0, this.opts.maxPerRun);
    result.skipped = todo.length - work.length;
    for (let i = 0; i < work.length; i += this.opts.batchSize) {
      throwIfCancelled(options.signal);
      const batch = work.slice(i, i + this.opts.batchSize);
      const vectors = await this.provider.embed(batch.map((e) => embeddingText(e, this.opts.maxCharsPerEntity)), "document", options.signal);
      result.requests++;
      if (!this.space) this.space = new VectorSpace(this.key, vectors[0].length);
      batch.forEach((e, j) => this.space!.upsert(e.id, e.contentHash, vectors[j]));
      result.embedded += batch.length;
      options.onProgress?.(Math.min(i + batch.length, work.length), work.length);
      await yieldToEventLoop();
    }
    result.space = this.key;
    result.durationMs = Date.now() - started;
    return result;
  }

  async embedQuery(text: string, signal?: AbortSignalLike): Promise<Float32Array> {
    const [v] = await this.provider.embed([text], "query", signal);
    return v;
  }
}
