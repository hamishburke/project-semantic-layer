import { yieldToEventLoop } from "../async";
import { PathFilter } from "../glob";
import { hashString } from "../hash";
import { sourceEntityId } from "../ids";
import type { Entity, EntityKind } from "../model";
import type { AbortSignalLike, Connector } from "../connectors/types";
import { CancelledError, languageOf, throwIfCancelled } from "../connectors/types";
import type { ParserRegistry } from "../parsers/registry";
import { compileIdPatterns } from "../parsers/types";
import { Resolver } from "./resolver";
import type { FileRecord } from "./store";
import { ProjectIndex } from "./store";

export interface IndexerOptions {
  globalExclude: string[];
  idPatterns: string[];
  idPrefixKinds: Record<string, EntityKind>;
  maxEntityChars: number;
  maxFiles: number;
  /** Yield to the UI thread after this many milliseconds of continuous work. */
  sliceMs: number;
}

export interface IndexProgress {
  phase: "scanning" | "parsing" | "resolving" | "done";
  sourceId?: string;
  done: number;
  total: number;
  message?: string;
}

export interface IndexRunResult {
  scanned: number;
  parsed: number;
  unchanged: number;
  removed: number;
  failed: { sourceId: string; path: string; error: string }[];
  unavailableSources: string[];
  durationMs: number;
  /** Entities whose content changed in this run (for targeted re-embedding). */
  changedEntityIds: string[];
  removedEntityIds: string[];
  truncatedSources: string[];
}

export const DEFAULT_INDEXER_OPTIONS: IndexerOptions = {
  globalExclude: [],
  idPatterns: [],
  idPrefixKinds: {},
  maxEntityChars: 4000,
  maxFiles: 20000,
  sliceMs: 12,
};

/**
 * Incremental indexer. A full run scans every source and re-parses only files whose size, mtime
 * and content hash changed. A targeted run (`paths`) touches only the given files.
 * Cross-file relations are re-resolved from stored raw references at the end of every run.
 */
export class Indexer {
  private opts: IndexerOptions;

  constructor(
    readonly index: ProjectIndex,
    private readonly parsers: ParserRegistry,
    opts: Partial<IndexerOptions> = {},
    private readonly clock: () => number = Date.now,
  ) {
    this.opts = { ...DEFAULT_INDEXER_OPTIONS, ...opts };
  }

  updateOptions(opts: Partial<IndexerOptions>): void {
    this.opts = { ...this.opts, ...opts };
  }

  async run(
    connectors: Connector[],
    options: { signal?: AbortSignalLike; onProgress?: (p: IndexProgress) => void; paths?: Map<string, string[]> } = {},
  ): Promise<IndexRunResult> {
    const started = this.clock();
    // One timestamp per run: entities changed in the same run are equally fresh, so staleness
    // (code changed after the doc that describes it) only appears across runs.
    const runNow = started;
    const { signal, onProgress } = options;
    const result: IndexRunResult = { scanned: 0, parsed: 0, unchanged: 0, removed: 0, failed: [], unavailableSources: [], durationMs: 0, changedEntityIds: [], removedEntityIds: [], truncatedSources: [] };
    const idPatterns = compileIdPatterns(this.opts.idPatterns);
    let sliceStart = this.clock();
    const maybeYield = async () => {
      if (this.clock() - sliceStart >= this.opts.sliceMs) {
        await yieldToEventLoop();
        sliceStart = this.clock();
      }
      throwIfCancelled(signal);
    };

    // Drop sources that are no longer configured (full runs only).
    if (!options.paths) {
      const active = new Set(connectors.map((c) => c.config.id));
      for (const sid of [...this.index.sourceEntities.keys()]) if (!active.has(sid)) this.index.removeSource(sid);
      for (const rec of [...this.index.files.values()]) if (!active.has(rec.sourceId)) this.index.removeFile(rec.sourceId, rec.path);
    }

    for (const connector of connectors) {
      const cfg = connector.config;
      throwIfCancelled(signal);
      if (!(await connector.isAvailable())) {
        result.unavailableSources.push(cfg.id);
        continue;
      }
      const revision = await connector.getRevision().catch(() => undefined);
      if (revision) this.index.revisions.set(cfg.id, revision);
      this.index.setSourceEntity(this.sourceEntity(connector, revision));
      const filter = new PathFilter(cfg.include, [...this.opts.globalExclude, ...cfg.exclude]);

      let files;
      const targeted = options.paths?.get(cfg.id);
      if (options.paths && !targeted) continue;
      if (targeted) {
        files = [];
        for (const p of targeted) {
          const st = languageOf(p) && filter.accepts(p) ? await connector.stat(p) : null;
          if (st) files.push(st);
          else if (this.index.files.has(ProjectIndex.fileKey(cfg.id, p))) {
            result.removedEntityIds.push(...this.removeFile(cfg.id, p));
            result.removed++;
          }
        }
      } else {
        onProgress?.({ phase: "scanning", sourceId: cfg.id, done: 0, total: 0 });
        files = await connector.listFiles(filter, signal);
        if (files.length > this.opts.maxFiles) {
          result.truncatedSources.push(cfg.id);
          files = files.slice(0, this.opts.maxFiles);
        }
        const present = new Set(files.map((f) => f.path));
        for (const rec of [...this.index.files.values()]) {
          if (rec.sourceId === cfg.id && !present.has(rec.path)) {
            result.removedEntityIds.push(...this.removeFile(cfg.id, rec.path));
            result.removed++;
          }
        }
      }

      let done = 0;
      for (const file of files) {
        await maybeYield();
        result.scanned++;
        done++;
        if (done % 25 === 0) onProgress?.({ phase: "parsing", sourceId: cfg.id, done, total: files.length });
        const key = ProjectIndex.fileKey(cfg.id, file.path);
        const prev = this.index.files.get(key);
        if (prev && prev.mtime === file.mtime && prev.size === file.size) {
          result.unchanged++;
          continue;
        }
        const parser = this.parsers.find(file.path);
        if (!parser) continue;
        let text: string;
        try {
          text = await connector.readFile(file.path);
        } catch (e) {
          result.failed.push({ sourceId: cfg.id, path: file.path, error: (e as Error).message });
          continue;
        }
        const hash = hashString(text);
        if (prev && prev.hash === hash) {
          prev.mtime = file.mtime;
          prev.size = file.size;
          result.unchanged++;
          continue;
        }
        try {
          const now = runNow;
          const parsed = parser.parse({
            sourceId: cfg.id,
            path: file.path,
            text,
            revision,
            now,
            idPatterns,
            idPrefixKinds: this.opts.idPrefixKinds,
            maxEntityChars: this.opts.maxEntityChars,
          });
          // Keep updatedAt/revision for entities whose own content did not change.
          const old = new Map((prev?.entities ?? []).map((e) => [e.id, e]));
          for (const e of parsed.entities) {
            const o = old.get(e.id);
            if (o && o.contentHash === e.contentHash) {
              e.updatedAt = o.updatedAt;
              e.revision = o.revision;
            } else result.changedEntityIds.push(e.id);
            old.delete(e.id);
          }
          result.removedEntityIds.push(...old.keys());
          const record: FileRecord = {
            sourceId: cfg.id,
            path: file.path,
            mtime: file.mtime,
            size: file.size,
            hash,
            parser: parser.id,
            entities: parsed.entities,
            relations: parsed.relations,
            refs: parsed.refs,
            diagnostics: parsed.diagnostics,
            indexedAt: now,
          };
          this.index.setFile(record);
          result.parsed++;
        } catch (e) {
          if (e instanceof CancelledError) throw e;
          result.failed.push({ sourceId: cfg.id, path: file.path, error: (e as Error).message });
        }
      }
    }

    onProgress?.({ phase: "resolving", done: 0, total: 1 });
    await maybeYield();
    this.resolve();
    result.durationMs = this.clock() - started;
    onProgress?.({ phase: "done", done: 1, total: 1 });
    return result;
  }

  /** Recompute cross-file relations from stored references. */
  resolve(): void {
    const res = new Resolver(this.index, this.clock()).resolve();
    this.index.setDerived(res.relations, res.modules, res.unresolved);
  }

  private removeFile(sourceId: string, path: string): string[] {
    const rec = this.index.files.get(ProjectIndex.fileKey(sourceId, path));
    const ids = rec?.entities.map((e) => e.id) ?? [];
    this.index.removeFile(sourceId, path);
    return ids;
  }

  private sourceEntity(connector: Connector, revision?: string): Entity {
    const cfg = connector.config;
    return {
      id: sourceEntityId(cfg.id),
      kind: "source",
      name: cfg.name,
      sourceId: cfg.id,
      path: "",
      contentHash: revision ?? cfg.id,
      text: `${cfg.name} (${cfg.kind})`,
      metadata: { sourceKind: cfg.kind, ...(connector.absolutePath("") ? { location: connector.absolutePath("") ?? "" } : {}) },
      updatedAt: this.clock(),
      revision,
    };
  }
}
