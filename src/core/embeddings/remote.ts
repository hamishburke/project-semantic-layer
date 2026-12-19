import type { AbortSignalLike } from "../connectors/types";
import { throwIfCancelled } from "../connectors/types";
import type { EmbedPurpose, EmbeddingProvider, HttpClient, ProviderInfo } from "./provider";
import { isLoopbackUrl, l2normalize, ProviderError } from "./provider";

export interface RemoteProviderConfig {
  endpoint: string;
  model: string;
  apiKey?: string;
  /** Optional model revision to pin in the space key; otherwise discovered where possible. */
  version?: string;
  queryPrefix?: string;
  documentPrefix?: string;
  /** Request a specific output size from models that support it (OpenAI-style `dimensions`). */
  dimensions?: number;
  /** Must be true before any request to a non-loopback host is made. */
  remoteConsent: boolean;
}

abstract class HttpEmbeddingProvider implements EmbeddingProvider {
  abstract readonly info: ProviderInfo;
  dimensions: number | null = null;

  constructor(protected readonly cfg: RemoteProviderConfig, protected readonly http: HttpClient) {
    if (!cfg.endpoint) throw new ProviderError("No endpoint configured");
    if (!cfg.model) throw new ProviderError("No model configured");
    if (!isLoopbackUrl(cfg.endpoint) && !cfg.remoteConsent) {
      throw new ProviderError(
        `The endpoint ${new URL(cfg.endpoint).host} is not on this machine. Turn on "Allow sending content to this endpoint" in settings first.`,
      );
    }
  }

  protected prefix(texts: string[], purpose: EmbedPurpose): string[] {
    const p = purpose === "query" ? this.cfg.queryPrefix : this.cfg.documentPrefix;
    return p ? texts.map((t) => p + t) : texts;
  }

  protected base(): string {
    return this.cfg.endpoint.replace(/\/+$/, "");
  }

  protected headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey) h.Authorization = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  protected accept(vectors: number[][], expected: number): Float32Array[] {
    if (vectors.length !== expected) throw new ProviderError(`Expected ${expected} embeddings, got ${vectors.length}`);
    const out = vectors.map((v) => l2normalize(Float32Array.from(v)));
    const d = out[0]?.length ?? 0;
    if (this.dimensions === null) this.dimensions = d;
    else if (d !== this.dimensions) throw new ProviderError(`Model returned ${d} dimensions, expected ${this.dimensions}. Was the model changed?`);
    return out;
  }

  abstract embed(texts: string[], purpose: EmbedPurpose, signal?: AbortSignalLike): Promise<Float32Array[]>;

  async check(): Promise<{ ok: boolean; message: string }> {
    try {
      const [v] = await this.embed(["connection check"], "query");
      const where = this.info.local ? "on this machine" : `at ${new URL(this.cfg.endpoint).host} (content leaves this device)`;
      return { ok: true, message: `Connected to ${this.info.model} ${where}. ${v.length} dimensions.` };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }
}

/** Ollama's native API (`POST /api/embed`). */
export class OllamaProvider extends HttpEmbeddingProvider {
  readonly info: ProviderInfo;

  constructor(cfg: RemoteProviderConfig, http: HttpClient) {
    super(cfg, http);
    this.info = { providerId: "ollama", model: cfg.model, version: cfg.version ?? "", nature: "semantic", local: isLoopbackUrl(cfg.endpoint), endpoint: cfg.endpoint };
  }

  /** Pin the model digest so that re-pulling a different model under the same tag starts a new space. */
  async resolveVersion(): Promise<void> {
    if (this.info.version) return;
    try {
      const res = await this.http({ url: `${this.base()}/api/tags`, method: "GET" });
      const models = (res.json as { models?: { name: string; model?: string; digest?: string }[] })?.models ?? [];
      const want = this.cfg.model.includes(":") ? this.cfg.model : `${this.cfg.model}:latest`;
      const m = models.find((x) => x.name === want || x.model === want || x.name === this.cfg.model);
      if (m?.digest) this.info.version = m.digest.slice(0, 12);
    } catch {
      // version stays unversioned; space key still includes the model name
    }
  }

  async embed(texts: string[], purpose: EmbedPurpose, signal?: AbortSignalLike): Promise<Float32Array[]> {
    throwIfCancelled(signal);
    const res = await this.http({
      url: `${this.base()}/api/embed`,
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ model: this.cfg.model, input: this.prefix(texts, purpose), truncate: true }),
    });
    if (res.status >= 400) throw new ProviderError(`Ollama returned ${res.status}: ${res.text.slice(0, 200)}`, res.status >= 500);
    const vecs = (res.json as { embeddings?: number[][] })?.embeddings;
    if (!vecs) throw new ProviderError("Ollama response had no embeddings. Is this an embedding model?");
    return this.accept(vecs, texts.length);
  }
}

/** Any server implementing OpenAI's `POST /v1/embeddings` (LM Studio, llama.cpp, vLLM, TEI, hosted APIs). */
export class OpenAICompatibleProvider extends HttpEmbeddingProvider {
  readonly info: ProviderInfo;

  constructor(cfg: RemoteProviderConfig, http: HttpClient) {
    super(cfg, http);
    this.info = { providerId: "openai-compatible", model: cfg.model, version: cfg.version ?? "", nature: "semantic", local: isLoopbackUrl(cfg.endpoint), endpoint: cfg.endpoint };
  }

  async embed(texts: string[], purpose: EmbedPurpose, signal?: AbortSignalLike): Promise<Float32Array[]> {
    throwIfCancelled(signal);
    const body: Record<string, unknown> = { model: this.cfg.model, input: this.prefix(texts, purpose) };
    if (this.cfg.dimensions) body.dimensions = this.cfg.dimensions;
    const res = await this.http({ url: `${this.base()}/embeddings`, method: "POST", headers: this.headers(), body: JSON.stringify(body) });
    if (res.status >= 400) throw new ProviderError(`Embedding endpoint returned ${res.status}: ${res.text.slice(0, 200)}`, res.status >= 500 || res.status === 429);
    const data = (res.json as { data?: { embedding: number[]; index?: number }[] })?.data;
    if (!data) throw new ProviderError("Response had no `data` array; is this an OpenAI-compatible embeddings endpoint?");
    const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return this.accept(sorted.map((d) => d.embedding), texts.length);
  }
}
