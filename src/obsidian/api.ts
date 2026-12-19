import type { Entity, EntityId, Relation } from "../core/model";
import { buildContextBundle, bundleToMarkdown, type BundleOptions, type ContextBundle } from "../core/query/bundle";
import { buildGraph, type GraphData, type GraphRequest } from "../core/query/graph";
import type { GapReport, ImpactItem, Neighbourhood, SearchHit, SearchOptions } from "../core/query/service";
import type { RelationFilter } from "../core/index/store";
import type { Engine } from "./engine";

/**
 * Public, versioned integration surface for other plugins, scripts and future agent bridges (e.g. MCP).
 * Access: `app.plugins.plugins["project-semantic-layer"].api`.
 * Returns plain data only; no Obsidian objects cross this boundary.
 */
export interface ProjectSemanticLayerApi {
  readonly version: 1;
  search(query: string, opts?: SearchOptions): Promise<SearchHit[]>;
  lookup(term: string): Entity[];
  getEntity(id: EntityId): Entity | undefined;
  relations(id: EntityId, filter?: RelationFilter): Relation[];
  neighbourhood(id: EntityId, opts?: { depth?: number; filter?: RelationFilter; limit?: number }): Neighbourhood;
  paths(from: EntityId, to: EntityId, opts?: { maxDepth?: number; filter?: RelationFilter }): Relation[][];
  impact(id: EntityId, opts?: { depth?: number; includeSuggested?: boolean }): ImpactItem[];
  similar(id: EntityId, opts?: SearchOptions): SearchHit[];
  gaps(): GapReport;
  graph(req: GraphRequest): GraphData;
  contextBundle(opts: BundleOptions): Promise<ContextBundle>;
  contextBundleMarkdown(opts: BundleOptions): Promise<string>;
  readSource(id: EntityId): Promise<string | null>;
  status(): { message: string; entities: number; relations: number; embeddingSpace?: string };
  onChange(cb: () => void): () => void;
}

export function createApi(engine: Engine): ProjectSemanticLayerApi {
  const q = engine.query;
  const withSource = (opts: BundleOptions): BundleOptions => ({ readSource: (e) => engine.readEntitySource(e), ...opts });
  return {
    version: 1,
    search: (query, opts) => q.search(query, opts),
    lookup: (t) => q.lookup(t),
    getEntity: (id) => q.getEntity(id),
    relations: (id, f) => q.relations(id, f),
    neighbourhood: (id, o) => q.neighbourhood(id, o),
    paths: (a, b, o) => q.paths(a, b, o),
    impact: (id, o) => q.impact(id, o),
    similar: (id, o) => q.similar(id, o),
    gaps: () => q.gaps(),
    graph: (req) => buildGraph(engine.index, req),
    contextBundle: (o) => buildContextBundle(q, withSource(o)),
    contextBundleMarkdown: async (o) => bundleToMarkdown(await buildContextBundle(q, withSource(o))),
    readSource: async (id) => {
      const e = q.getEntity(id);
      return e ? engine.readEntitySource(e) : null;
    },
    status: () => ({ message: engine.status.message, entities: engine.index.entityCount, relations: engine.index.stats().relations, embeddingSpace: engine.embeddings?.space?.key }),
    onChange: (cb) => engine.onChange(cb),
  };
}
