import type { ProjectIndex } from "../index/store";
import { dirname, splitEntityId } from "../ids";
import type { Entity, EntityId, EntityKind, Relation, RelationOrigin, RelationStatus, RelationType } from "../model";
import { KNOWLEDGE_KINDS } from "../model";

export type GraphLevel = "overview" | "files" | "symbols" | "knowledge" | "neighbourhood";

export interface GraphRequest {
  level: GraphLevel;
  /** Directory group id (`source:dir/`) or file entity id limiting the view. */
  scope?: string;
  focus?: EntityId;
  depth?: number;
  /** Extra nodes whose neighbours are shown (progressive expansion). */
  expanded?: EntityId[];
  kinds?: EntityKind[];
  relationTypes?: RelationType[];
  statuses?: RelationStatus[];
  origins?: RelationOrigin[];
  budget?: number;
  showContains?: boolean;
}

export interface GraphNode {
  id: string;
  label: string;
  kind: EntityKind | "directory";
  entityId?: EntityId;
  parent?: string;
  /** Members aggregated into this node (directories, files). */
  count?: number;
  /** Outside the requested scope, shown for context. */
  context?: boolean;
  degree: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: RelationType;
  origin: RelationOrigin;
  status: RelationStatus;
  /** Number of underlying relations (aggregated levels). */
  count: number;
  relationIds: string[];
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Candidate nodes before applying the budget. */
  total: number;
  truncated: boolean;
}

const DEFAULT_STATUSES: RelationStatus[] = ["established", "confirmed", "suggested"];
const KNOWLEDGE_LINKS: RelationType[] = ["implemented-by", "constrains", "verifies", "references", "informed-by", "documents", "mentions", "supersedes", "related-to", "links-to"];

/**
 * Builds a bounded, filterable view of the project graph at a chosen granularity.
 * Aggregated levels lift relations to directories or files so a large repository stays readable.
 */
export function buildGraph(index: ProjectIndex, req: GraphRequest): GraphData {
  const statuses = req.statuses ?? DEFAULT_STATUSES;
  const relOk = (r: Relation) =>
    statuses.includes(r.status) &&
    (!req.relationTypes || req.relationTypes.includes(r.type)) &&
    (!req.origins || req.origins.includes(r.origin)) &&
    (req.showContains || r.type !== "contains");
  const kindOk = (e: Entity) => !req.kinds || req.kinds.includes(e.kind);
  const budget = req.budget ?? 300;

  switch (req.level) {
    case "overview":
      return aggregate(index, (e) => dirGroup(e, 1, req.scope), relOk, kindOk, budget);
    case "files":
      return aggregate(index, (e) => fileGroup(e, req.scope), relOk, kindOk, budget);
    case "symbols":
      return symbols(index, req, relOk, kindOk, budget);
    case "knowledge":
      return knowledge(index, relOk, kindOk, budget);
    case "neighbourhood":
      return neighbourhood(index, req, relOk, kindOk, budget);
  }
}

interface Group {
  id: string;
  label: string;
  kind: GraphNode["kind"];
  entityId?: EntityId;
  parent?: string;
}

function dirOf(e: Entity): string {
  return e.symbol ? dirname(e.path) : dirname(e.path);
}

/** Directory group at `depth` segments below the scope directory. */
function dirGroup(e: Entity, depth: number, scope?: string): Group | null {
  if (e.kind === "source" || e.kind === "module" || !e.path) return null;
  const dir = dirOf(e);
  let base = "";
  if (scope) {
    const [sid, sdir] = splitScope(scope);
    if (e.sourceId !== sid) return null;
    if (sdir && dir !== sdir && !dir.startsWith(sdir + "/")) return null;
    base = sdir;
  }
  const rest = base ? dir.slice(base.length).replace(/^\//, "") : dir;
  const segs = rest ? rest.split("/").slice(0, depth) : [];
  const groupDir = [base, ...segs].filter(Boolean).join("/");
  const id = `${e.sourceId}:${groupDir}/`;
  return { id, label: groupDir ? `${groupDir}/` : `${e.sourceId} (root)`, kind: "directory", parent: `src:${e.sourceId}` };
}

function fileGroup(e: Entity, scope?: string): Group | null {
  if (e.kind === "source" || e.kind === "module" || !e.path) return null;
  if (scope) {
    const [sid, sdir] = splitScope(scope);
    if (e.sourceId !== sid) return null;
    if (sdir && !e.path.startsWith(sdir + "/") && e.path !== sdir) return null;
  }
  const fileId = splitEntityId(e.id).file;
  const dir = dirname(e.path);
  return { id: fileId, label: e.path.slice(e.path.lastIndexOf("/") + 1), kind: e.kind, entityId: fileId, parent: `${e.sourceId}:${dir}/` };
}

export function splitScope(scope: string): [string, string] {
  const i = scope.indexOf(":");
  return [scope.slice(0, i), scope.slice(i + 1).replace(/\/$/, "").split("#")[0]];
}

function aggregate(
  index: ProjectIndex,
  groupOf: (e: Entity) => Group | null,
  relOk: (r: Relation) => boolean,
  kindOk: (e: Entity) => boolean,
  budget: number,
): GraphData {
  const groups = new Map<string, Group & { count: number }>();
  const memberGroup = new Map<EntityId, string>();
  for (const e of index.entities()) {
    const g = groupOf(e);
    if (!g) continue;
    memberGroup.set(e.id, g.id);
    let cur = groups.get(g.id);
    if (!cur) groups.set(g.id, (cur = { ...g, count: 0 }));
    if (kindOk(e)) cur.count++;
    // A file group takes the kind of the file entity itself.
    if (g.entityId === e.id) cur.kind = e.kind;
  }
  // Groups with no member of the selected kinds are hidden.
  for (const [id, g] of groups) if (!g.count) groups.delete(id);
  const edges = new Map<string, GraphEdge>();
  for (const r of index.relations()) {
    if (!relOk(r)) continue;
    const a = memberGroup.get(r.source);
    const b = memberGroup.get(r.target);
    if (!a || !b || a === b) continue;
    const key = `${a}|${b}|${r.type}|${r.status}`;
    const cur = edges.get(key);
    if (cur) {
      cur.count++;
      if (cur.relationIds.length < 50) cur.relationIds.push(r.id);
    } else edges.set(key, { id: key, source: a, target: b, type: r.type, origin: r.origin, status: r.status, count: 1, relationIds: [r.id] });
  }
  const nodes: GraphNode[] = [...groups.values()].map((g) => ({ id: g.id, label: g.label, kind: g.kind, entityId: g.entityId, parent: g.parent, count: g.count, degree: 0 }));
  return finish(index, nodes, [...edges.values()], budget, new Set(), true);
}

function symbols(index: ProjectIndex, req: GraphRequest, relOk: (r: Relation) => boolean, kindOk: (e: Entity) => boolean, budget: number): GraphData {
  const inScope = (e: Entity) => {
    if (!req.scope) return true;
    if (req.scope.includes("#") || index.getEntity(req.scope)) return splitEntityId(e.id).file === splitEntityId(req.scope).file;
    const [sid, sdir] = splitScope(req.scope);
    return e.sourceId === sid && (!sdir || e.path.startsWith(sdir + "/"));
  };
  const nodes = new Map<string, GraphNode>();
  const files = new Map<string, GraphNode>();
  const addNode = (e: Entity, context: boolean) => {
    if (nodes.has(e.id)) return;
    const fileId = splitEntityId(e.id).file;
    if (e.symbol && !files.has(fileId)) {
      const f = index.getEntity(fileId);
      files.set(fileId, { id: fileId, label: f?.path ?? fileId, kind: f?.kind ?? "code-file", entityId: fileId, context, degree: 0 });
    }
    nodes.set(e.id, { id: e.id, label: e.name, kind: e.kind, entityId: e.id, parent: e.symbol ? fileId : undefined, context, degree: 0 });
  };
  for (const e of index.entities()) if (e.symbol && inScope(e) && kindOk(e)) addNode(e, false);
  const edges: GraphEdge[] = [];
  for (const id of [...nodes.keys()]) {
    for (const r of index.relationsOf(id)) {
      if (!relOk(r)) continue;
      const otherId = r.source === id ? r.target : r.source;
      const other = index.getEntity(otherId);
      if (!other || other.kind === "source" || !kindOk(other)) continue;
      if (!nodes.has(otherId)) addNode(other, true);
      edges.push(edgeOf(r));
    }
  }
  for (const [id, f] of files) if (!nodes.has(id)) nodes.set(id, f);
  return finish(index, [...nodes.values()], dedupe(edges), budget, new Set(req.focus ? [req.focus] : []), false);
}

function knowledge(index: ProjectIndex, relOk: (r: Relation) => boolean, kindOk: (e: Entity) => boolean, budget: number): GraphData {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  for (const e of index.entities()) {
    if (!KNOWLEDGE_KINDS.has(e.kind) || !kindOk(e)) continue;
    // Skip a document whose sections carry the knowledge (avoid duplicate nodes for the same content).
    nodes.set(e.id, { id: e.id, label: e.name, kind: e.kind, entityId: e.id, degree: 0 });
  }
  for (const id of [...nodes.keys()]) {
    for (const r of index.relationsOf(id)) {
      if (!relOk(r) || !KNOWLEDGE_LINKS.includes(r.type)) continue;
      const otherId = r.source === id ? r.target : r.source;
      const other = index.getEntity(otherId);
      if (!other || !kindOk(other)) continue;
      if (!nodes.has(otherId)) nodes.set(otherId, { id: otherId, label: other.name, kind: other.kind, entityId: otherId, context: true, degree: 0 });
      edges.push(edgeOf(r));
    }
  }
  return finish(index, [...nodes.values()], dedupe(edges), budget, new Set(), false);
}

function neighbourhood(index: ProjectIndex, req: GraphRequest, relOk: (r: Relation) => boolean, kindOk: (e: Entity) => boolean, budget: number): GraphData {
  const centres = [req.focus, ...(req.expanded ?? [])].filter((x): x is string => !!x && !!index.getEntity(x));
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const add = (e: Entity) => {
    if (!nodes.has(e.id)) nodes.set(e.id, { id: e.id, label: e.name, kind: e.kind, entityId: e.id, degree: 0 });
  };
  centres.forEach((c, i) => {
    const depth = i === 0 ? req.depth ?? 1 : 1;
    let frontier = [c];
    add(index.getEntity(c)!);
    for (let d = 0; d < depth; d++) {
      const next: string[] = [];
      for (const n of frontier) {
        for (const r of index.relationsOf(n)) {
          if (!relOk(r)) continue;
          const otherId = r.source === n ? r.target : r.source;
          const other = index.getEntity(otherId);
          if (!other || other.kind === "source" || (!kindOk(other) && otherId !== req.focus)) continue;
          if (!nodes.has(otherId)) next.push(otherId);
          add(other);
          edges.push(edgeOf(r));
        }
      }
      frontier = next;
    }
  });
  const keep = new Set(centres);
  return finish(index, [...nodes.values()], dedupe(edges), budget, keep, false);
}

function edgeOf(r: Relation): GraphEdge {
  return { id: r.id, source: r.source, target: r.target, type: r.type, origin: r.origin, status: r.status, count: 1, relationIds: [r.id] };
}

function dedupe(edges: GraphEdge[]): GraphEdge[] {
  const m = new Map<string, GraphEdge>();
  for (const e of edges) m.set(e.id, e);
  return [...m.values()];
}

/** Apply the node budget (keep highest-degree nodes and must-keep nodes), drop dangling edges, add parents. */
function finish(index: ProjectIndex, nodes: GraphNode[], edges: GraphEdge[], budget: number, keep: Set<string>, withSourceParents: boolean): GraphData {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + e.count);
    degree.set(e.target, (degree.get(e.target) ?? 0) + e.count);
  }
  for (const n of nodes) n.degree = degree.get(n.id) ?? 0;
  const total = nodes.length;
  // Compound parents (files) are kept if any child is kept.
  const parents = new Set(nodes.map((n) => n.parent).filter(Boolean) as string[]);
  const leaves = nodes.filter((n) => !parents.has(n.id));
  let kept = leaves;
  let truncated = false;
  if (leaves.length > budget) {
    truncated = true;
    kept = [...leaves].sort((a, b) => Number(keep.has(b.id)) - Number(keep.has(a.id)) || Number(!!a.context) - Number(!!b.context) || b.degree - a.degree).slice(0, budget);
  }
  const keptIds = new Set(kept.map((n) => n.id));
  const out = [...kept];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const addParent = (id: string | undefined) => {
    if (!id || keptIds.has(id)) return;
    const p = byId.get(id);
    if (p) {
      keptIds.add(id);
      out.push(p);
      addParent(p.parent);
    } else if (withSourceParents && id.startsWith("src:")) {
      keptIds.add(id);
      const sid = id.slice(4);
      out.push({ id, label: index.sourceEntities.get(sid)?.name ?? sid, kind: "source", degree: 0 });
    } else if (id.endsWith("/")) {
      // directory parent for file-level views
      keptIds.add(id);
      const [sid, dir] = splitScope(id);
      out.push({ id, label: dir ? `${dir}/` : `${index.sourceEntities.get(sid)?.name ?? sid}`, kind: "directory", degree: 0 });
    }
  };
  for (const n of kept) addParent(n.parent);
  const finalEdges = edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target));
  return { nodes: out, edges: finalEdges, total, truncated };
}
