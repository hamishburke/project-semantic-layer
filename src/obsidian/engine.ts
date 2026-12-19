import { Notice, Platform, requestUrl, type App } from "obsidian";
import { LocalRepoConnector, type NodeFsLike, type NodePathLike } from "../core/connectors/node-repo";
import type { Connector, Disposable, SourceConfig } from "../core/connectors/types";
import { CancelledError } from "../core/connectors/types";
import { LexicalHashProvider } from "../core/embeddings/lexical";
import type { EmbeddingProvider, HttpClient } from "../core/embeddings/provider";
import { OllamaProvider, OpenAICompatibleProvider } from "../core/embeddings/remote";
import { EmbeddingService } from "../core/embeddings/service";
import { VectorSpace } from "../core/embeddings/vector-store";
import { Indexer, type IndexProgress, type IndexRunResult } from "../core/index/indexer";
import { ProjectIndex, type IndexSnapshot, type UserGraphData } from "../core/index/store";
import type { Entity } from "../core/model";
import { ParserRegistry } from "../core/parsers/registry";
import { ProjectQueryService } from "../core/query/service";
import { ReviewService } from "../core/semantic/review";
import { generateSuggestions } from "../core/semantic/suggest";
import type { PSLSettings } from "./settings";
import { VaultConnector } from "./vault-connector";

export interface EngineStatus {
  phase: "idle" | "loading" | "indexing" | "embedding" | "suggesting" | "error";
  message: string;
  done?: number;
  total?: number;
  lastRun?: IndexRunResult;
  lastError?: string;
  embeddingSpace?: string;
}

export const VAULT_SOURCE_ID = "vault";

const http: HttpClient = async (req) => {
  const res = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
  let json: unknown = null;
  try {
    json = res.json as unknown;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text: res.text };
};

/**
 * Owns the index lifecycle inside Obsidian: loading, incremental runs, watching, embeddings,
 * suggestions and persistence. UI components subscribe to changes.
 */
export class Engine {
  readonly index: ProjectIndex;
  readonly indexer: Indexer;
  readonly query: ProjectQueryService;
  readonly review: ReviewService;
  readonly parsers = ParserRegistry.withDefaults();
  embeddings: EmbeddingService | null = null;
  status: EngineStatus = { phase: "idle", message: "Not indexed yet" };

  private listeners = new Set<() => void>();
  private abort: AbortController | null = null;
  private running: Promise<unknown> | null = null;
  private pendingPaths = new Map<string, Set<string>>();
  private pendingFull = false;
  private debounceTimer: number | null = null;
  private watchers: Disposable[] = [];
  private rescanTimer: number | null = null;
  private saveTimer: number | null = null;
  private connectorCache: Connector[] = [];

  constructor(
    private readonly app: App,
    private settings: PSLSettings,
    user: UserGraphData,
    private readonly dataDir: string,
    private readonly persistUser: () => Promise<void>,
  ) {
    this.index = new ProjectIndex(user);
    this.indexer = new Indexer(this.index, this.parsers, this.indexerOptions());
    this.query = new ProjectQueryService(this.index);
    this.review = new ReviewService(this.index);
  }

  private indexerOptions() {
    return {
      globalExclude: this.settings.globalExclude,
      idPatterns: this.settings.idPatterns,
      idPrefixKinds: this.settings.idPrefixKinds,
      maxEntityChars: this.settings.maxEntityChars,
      maxFiles: this.settings.maxFiles,
    };
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (e) {
        console.error("Project Semantic Layer listener failed", e);
      }
    }
  }

  private setStatus(s: Partial<EngineStatus>): void {
    this.status = { ...this.status, ...s };
    this.emit();
  }

  updateSettings(settings: PSLSettings): void {
    this.settings = settings;
    this.indexer.updateOptions(this.indexerOptions());
    this.connectorCache = [];
    // Keep computed vectors: they are reused if the provider and model did not change.
    this.loadedSpace = this.embeddings?.space ?? this.loadedSpace;
    this.embeddings = null;
    this.query.embeddings = null;
    this.restartWatching();
  }

  // ---- sources ----------------------------------------------------------------------------

  connectors(): Connector[] {
    if (this.connectorCache.length) return this.connectorCache;
    const out: Connector[] = [];
    const maxBytes = this.settings.maxFileKb * 1024;
    if (this.settings.indexVault) {
      out.push(new VaultConnector({ id: VAULT_SOURCE_ID, name: this.app.vault.getName(), kind: "vault", enabled: true, include: this.settings.vaultInclude, exclude: this.settings.vaultExclude }, this.app, maxBytes));
    }
    if (Platform.isDesktopApp) {
      const node = nodeModules();
      // A repository that is also an Obsidian vault has a config folder we should not index.
      const configDir = this.app.vault.configDir;
      if (node) for (const repo of this.settings.repositories) if (repo.enabled && repo.root) out.push(new LocalRepoConnector({ ...repo, exclude: [...repo.exclude, configDir] }, node.fs, node.path, maxBytes));
    }
    this.connectorCache = out;
    return out;
  }

  connectorFor(sourceId: string): Connector | undefined {
    return this.connectors().find((c) => c.config.id === sourceId);
  }

  sourceConfig(sourceId: string): SourceConfig | undefined {
    return this.connectorFor(sourceId)?.config;
  }

  // ---- persistence --------------------------------------------------------------------------

  private path(name: string): string {
    return `${this.dataDir}/index/${name}`;
  }

  async load(): Promise<void> {
    const adapter = this.app.vault.adapter;
    this.setStatus({ phase: "loading", message: "Loading index…" });
    try {
      if (await adapter.exists(this.path("snapshot.json"))) {
        const snap = JSON.parse(await adapter.read(this.path("snapshot.json"))) as IndexSnapshot;
        if (this.index.loadSnapshot(snap)) this.indexer.resolve();
      }
      if (await adapter.exists(this.path("vectors.json"))) {
        const header = JSON.parse(await adapter.read(this.path("vectors.json"))) as { key: string; dims: number; ids: string[]; hashes: string[] };
        const data = await adapter.readBinary(this.path("vectors.bin"));
        this.loadedSpace = VectorSpace.deserialize(header, data);
      }
      this.index.rebuildAdjacency();
      this.ensureEmbeddings();
      this.setStatus({ phase: "idle", message: `${this.index.entityCount} entities` });
    } catch (e) {
      console.error("Project Semantic Layer: could not load index, rebuilding", e);
      this.index.clear();
      this.setStatus({ phase: "idle", message: "Index could not be loaded; it will be rebuilt" });
    }
  }

  private loadedSpace: VectorSpace | null = null;

  scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.save(), 2000);
  }

  async save(): Promise<void> {
    this.saveTimer = null;
    const adapter = this.app.vault.adapter;
    try {
      if (!(await adapter.exists(`${this.dataDir}/index`))) await adapter.mkdir(`${this.dataDir}/index`);
      await adapter.write(this.path("snapshot.json"), JSON.stringify(this.index.toSnapshot()));
      const space = this.embeddings?.space;
      if (space) {
        const { header, data } = space.serialize();
        await adapter.write(this.path("vectors.json"), JSON.stringify(header));
        await adapter.writeBinary(this.path("vectors.bin"), data);
      }
    } catch (e) {
      console.error("Project Semantic Layer: saving the index failed", e);
    }
  }

  async deleteIndexFiles(): Promise<void> {
    const adapter = this.app.vault.adapter;
    for (const f of ["snapshot.json", "vectors.json", "vectors.bin"]) if (await adapter.exists(this.path(f))) await adapter.remove(this.path(f));
  }

  // ---- embeddings ----------------------------------------------------------------------------

  createProvider(): EmbeddingProvider | null {
    const e = this.settings.embedding;
    switch (e.provider) {
      case "none":
        return null;
      case "lexical":
        return new LexicalHashProvider();
      case "ollama":
        return new OllamaProvider({ endpoint: e.endpoint, model: e.model, version: e.version || undefined, queryPrefix: e.queryPrefix, documentPrefix: e.documentPrefix, remoteConsent: e.remoteConsent }, http);
      case "openai":
        return new OpenAICompatibleProvider({ endpoint: e.endpoint, model: e.model, apiKey: e.apiKey || undefined, version: e.version || undefined, queryPrefix: e.queryPrefix, documentPrefix: e.documentPrefix, dimensions: e.dimensions || undefined, remoteConsent: e.remoteConsent }, http);
    }
  }

  /** Create the embedding service for the configured provider (does not call the provider). */
  ensureEmbeddings(): EmbeddingService | null {
    if (this.embeddings) return this.embeddings;
    try {
      const provider = this.createProvider();
      if (!provider) {
        this.query.embeddings = null;
        return null;
      }
      this.embeddings = new EmbeddingService(provider, { batchSize: this.settings.embedding.batchSize, maxPerRun: this.settings.embedding.maxPerRun }, this.loadedSpace);
      this.query.embeddings = this.embeddings;
      this.status.embeddingSpace = this.embeddings.space?.key;
      return this.embeddings;
    } catch (e) {
      this.setStatus({ lastError: (e as Error).message });
      return null;
    }
  }

  // ---- runs -----------------------------------------------------------------------------------

  get busy(): boolean {
    return this.running !== null;
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** Queue changed paths from watchers; runs a targeted index after the debounce interval. */
  queuePaths(sourceId: string, paths: string[]): void {
    let set = this.pendingPaths.get(sourceId);
    if (!set) this.pendingPaths.set(sourceId, (set = new Set()));
    for (const p of paths) set.add(p);
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      void this.runIndex({ targeted: true });
    }, this.settings.debounceMs);
  }

  async runIndex(opts: { targeted?: boolean; rebuild?: boolean; silent?: boolean } = {}): Promise<IndexRunResult | null> {
    if (this.running) {
      if (!opts.targeted) this.pendingFull = true;
      return null;
    }
    const abort = new AbortController();
    this.abort = abort;
    let paths: Map<string, string[]> | undefined;
    if (opts.targeted) {
      paths = new Map([...this.pendingPaths].map(([k, v]) => [k, [...v]]));
      this.pendingPaths.clear();
      if (!paths.size) return null;
    }
    const run = (async () => {
      if (opts.rebuild) {
        this.index.clear();
        this.loadedSpace = null;
        this.embeddings = null;
        await this.deleteIndexFiles();
      }
      this.setStatus({ phase: "indexing", message: opts.targeted ? "Updating changed files…" : "Indexing…", done: 0, total: 0, lastError: undefined });
      const result = await this.indexer.run(this.connectors(), {
        signal: abort.signal,
        paths,
        onProgress: (p: IndexProgress) => this.setStatus({ message: progressMessage(p), done: p.done, total: p.total }),
      });
      this.setStatus({ lastRun: result });
      if (result.unavailableSources.length && !opts.silent) new Notice(`Project Semantic Layer: source unavailable: ${result.unavailableSources.join(", ")}`);
      if (this.settings.embedding.autoEmbed && this.settings.embedding.provider !== "none") await this.embedInternal(abort.signal, true);
      this.setStatus({ phase: "idle", message: summary(this.index), done: undefined, total: undefined });
      this.scheduleSave();
      return result;
    })();
    this.running = run;
    try {
      return await run;
    } catch (e) {
      if (e instanceof CancelledError) {
        this.setStatus({ phase: "idle", message: "Cancelled. The index keeps what was completed." });
        this.indexer.resolve();
        this.scheduleSave();
      } else {
        console.error("Project Semantic Layer indexing failed", e);
        this.setStatus({ phase: "error", message: "Indexing failed", lastError: (e as Error).message });
      }
      return null;
    } finally {
      this.running = null;
      this.abort = null;
      this.emit();
      if (this.pendingFull) {
        this.pendingFull = false;
        void this.runIndex({ silent: true });
      } else if (this.pendingPaths.size) void this.runIndex({ targeted: true });
    }
  }

  async runEmbeddings(): Promise<void> {
    if (this.running) {
      new Notice("Project Semantic Layer is busy; try again when the current run finishes.");
      return;
    }
    const abort = new AbortController();
    this.abort = abort;
    const run = this.embedInternal(abort.signal, false);
    this.running = run;
    try {
      await run;
    } finally {
      this.running = null;
      this.abort = null;
      this.setStatus({ phase: "idle", message: summary(this.index), done: undefined, total: undefined });
      this.scheduleSave();
    }
  }

  private async embedInternal(signal: AbortSignal, automatic: boolean): Promise<void> {
    const svc = this.ensureEmbeddings();
    if (!svc) return;
    try {
      if (svc.provider instanceof OllamaProvider) await svc.provider.resolveVersion();
      const pending = svc.pending(this.index).length;
      if (pending) {
        this.setStatus({ phase: "embedding", message: `Embedding ${pending} entities with ${svc.provider.info.model}…`, done: 0, total: pending });
        await svc.sync(this.index, { signal, onProgress: (d, t) => this.setStatus({ done: d, total: t, message: `Embedding ${d}/${t}` }) });
      } else await svc.sync(this.index, { signal });
      this.status.embeddingSpace = svc.space?.key;
      if (this.settings.autoSuggest) this.suggestInternal();
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      const msg = `Embeddings unavailable: ${(e as Error).message}`;
      this.setStatus({ lastError: msg });
      if (!automatic) new Notice(`Project Semantic Layer: ${msg}`);
    }
  }

  suggest(): number {
    if (!this.ensureEmbeddings()?.space) {
      new Notice("Compute embeddings first (command: Compute embeddings).");
      return 0;
    }
    const n = this.suggestInternal();
    this.scheduleSave();
    return n;
  }

  private suggestInternal(): number {
    const svc = this.embeddings;
    if (!svc?.space) return 0;
    this.setStatus({ phase: "suggesting", message: "Finding related entities…" });
    const suggestions = generateSuggestions(this.index, svc.space, {
      minScore: this.settings.suggestMinScore,
      perEntity: this.settings.suggestPerEntity,
      origin: svc.provider.info.nature === "lexical" ? "lexical" : "semantic",
    });
    this.index.setSuggestions(suggestions);
    this.setStatus({ phase: "idle", message: summary(this.index) });
    return suggestions.length;
  }

  async persistUserData(): Promise<void> {
    this.emit();
    await this.persistUser();
  }

  // ---- watching --------------------------------------------------------------------------------

  startWatching(): void {
    this.stopWatching();
    if (!this.settings.autoIndex) return;
    for (const c of this.connectors()) {
      const d = c.watch?.((paths) => this.queuePaths(c.config.id, paths));
      if (d) this.watchers.push(d);
    }
    if (this.settings.rescanMinutes > 0) {
      this.rescanTimer = window.setInterval(() => void this.runIndex({ silent: true }), this.settings.rescanMinutes * 60_000);
    }
  }

  stopWatching(): void {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
    if (this.rescanTimer !== null) window.clearInterval(this.rescanTimer);
    this.rescanTimer = null;
  }

  private restartWatching(): void {
    if (this.watchers.length || this.rescanTimer !== null) this.startWatching();
  }

  async dispose(): Promise<void> {
    this.stopWatching();
    this.cancel();
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      await this.save();
    }
  }

  // ---- source access --------------------------------------------------------------------------

  /** Read the current text of an entity's range from its source (falls back to the indexed copy). */
  async readEntitySource(e: Entity): Promise<string | null> {
    const c = this.connectorFor(e.sourceId);
    if (!c || !e.path) return null;
    try {
      const text = await c.readFile(e.path);
      const loc = this.currentRange(e, text);
      if (!loc) return text;
      return text.split(/\r?\n/).slice(loc.startLine - 1, loc.endLine).join("\n");
    } catch {
      return null;
    }
  }

  /** Re-parse the current file to find where the symbol is now (lines shift as files change). */
  currentRange(e: Entity, text: string): { startLine: number; endLine: number } | undefined {
    if (!e.symbol) return e.range;
    const parser = this.parsers.find(e.path);
    if (!parser) return e.range;
    try {
      const fresh = parser.parse({ sourceId: e.sourceId, path: e.path, text, now: Date.now(), idPatterns: [], idPrefixKinds: this.settings.idPrefixKinds, maxEntityChars: 1 });
      return fresh.entities.find((x) => x.id === e.id)?.range ?? e.range;
    } catch {
      return e.range;
    }
  }
}

function nodeModules(): { fs: NodeFsLike; path: NodePathLike } | null {
  try {
    // Desktop only: Obsidian's desktop app exposes Node's module loader to plugins.
    const req = (window as unknown as { require?: (m: string) => unknown }).require;
    if (!req) return null;
    return { fs: req("fs") as NodeFsLike, path: req("path") as NodePathLike };
  } catch {
    return null;
  }
}

function progressMessage(p: IndexProgress): string {
  if (p.phase === "scanning") return `Scanning ${p.sourceId}…`;
  if (p.phase === "parsing") return `Indexing ${p.sourceId}: ${p.done}/${p.total}`;
  if (p.phase === "resolving") return "Resolving relationships…";
  return "Done";
}

export function summary(index: ProjectIndex): string {
  const s = index.stats();
  const pending = s.byStatus.suggested ?? 0;
  return `${s.entities.toLocaleString()} entities · ${s.relations.toLocaleString()} relations${pending ? ` · ${pending} to review` : ""}`;
}
