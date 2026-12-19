import { isTestPath } from "../parsers/classify";
import { basename, dirname, fileEntityId, joinPath, moduleEntityId, relationId, splitEntityId, stripExtension } from "../ids";
import type { Entity, EntityId, Evidence, Relation, RelationOrigin, RelationStatus, RelationType } from "../model";
import { CODE_SYMBOL_KINDS } from "../model";
import type { FileRecord, ProjectIndex } from "./store";

const CODE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

interface Binding {
  file: EntityId;
  imported: string; // "default", "*", or a name
}

export interface ResolveResult {
  relations: Relation[];
  modules: Entity[];
  unresolved: ProjectIndex["unresolved"];
}

/**
 * Turns raw references from every file into cross-file relations, using lookup tables only.
 * Runs over the whole index after each incremental update; no parsing happens here.
 */
export class Resolver {
  private files = new Map<string, Map<string, EntityId>>(); // sourceId -> path -> file entity id
  private recordsById = new Map<EntityId, FileRecord>();
  private topSymbols = new Map<EntityId, Map<string, EntityId>>(); // file -> symbol -> entity
  private symbolsByName = new Map<string, EntityId[]>(); // global simple/qualified names
  private aliases = new Map<string, EntityId[]>();
  private docsByName = new Map<string, EntityId[]>();
  private sectionsByDoc = new Map<EntityId, Map<string, EntityId>>();
  private bindings = new Map<EntityId, Map<string, Binding>>();
  private reexports = new Map<EntityId, { file: EntityId; names: { imported: string; local: string }[] }[]>();
  private entities = new Map<EntityId, Entity>();

  constructor(private readonly index: ProjectIndex, private readonly now = Date.now()) {}

  resolve(): ResolveResult {
    this.buildTables();
    const out = new Map<string, Relation>();
    const modules = new Map<EntityId, Entity>();
    const unresolved: ResolveResult["unresolved"] = [];

    const add = (source: EntityId, type: RelationType, target: EntityId, origin: RelationOrigin, status: RelationStatus, evidence: Evidence, confidence?: number) => {
      if (source === target) return;
      const id = relationId(source, type, target, origin);
      const existing = out.get(id);
      if (existing) {
        if (existing.evidence.length < 5) existing.evidence.push(evidence);
        return;
      }
      const s = this.entities.get(source) ?? modules.get(source);
      const t = this.entities.get(target) ?? modules.get(target);
      out.set(id, {
        id, source, target, type, origin, status, confidence, evidence: [evidence],
        createdAt: this.now, updatedAt: this.now,
        sourceHash: s?.contentHash, targetHash: t?.contentHash,
        sourceRevision: s?.revision, targetRevision: t?.revision,
      });
    };

    for (const rec of this.index.files.values()) {
      const fileId = fileEntityId(rec.sourceId, rec.path);
      const loc = (line?: number) => ({ sourceId: rec.sourceId, path: rec.path, range: line ? { startLine: line, endLine: line } : undefined });
      for (const ref of rec.refs) {
        switch (ref.kind) {
          case "import": {
            const spec = ref.spec ?? "";
            const target = this.resolveModule(rec, spec);
            if (target) {
              add(fileId, "imports", target, "structural", "established", { kind: "source-span", description: `import from "${spec}"`, location: loc(ref.line) });
              const targetRec = this.recordsById.get(target);
              if (targetRec && isTestPath(rec.path) && !isTestPath(targetRec.path)) {
                add(fileId, "tests", target, "structural", "established", { kind: "resolution", description: `Test file imports ${targetRec.path}`, location: loc(ref.line) });
              }
            } else if (!spec.startsWith(".")) {
              const pkg = packageName(spec);
              const mid = moduleEntityId(pkg);
              if (!modules.has(mid)) modules.set(mid, moduleEntity(pkg, this.now));
              add(fileId, "imports", mid, "structural", "established", { kind: "source-span", description: `import from "${spec}"`, location: loc(ref.line) });
            } else {
              unresolved.push({ from: fileId, kind: "import", target: spec, line: ref.line });
            }
            break;
          }
          case "call":
          case "extends":
          case "implements": {
            const target = this.resolveSymbolRef(fileId, ref.name ?? "");
            if (!target) break; // library or dynamic call: not an error
            const from = this.entities.get(ref.from);
            let type: RelationType = ref.kind === "call" ? "calls" : ref.kind;
            if (type === "calls" && from && (from.kind === "test" || from.kind === "test-suite")) type = "tests";
            add(ref.from, type, target, "structural", "established", {
              kind: "source-span",
              description: ref.kind === "call" ? `Call to ${ref.name} (resolved through imports)` : `${ref.kind} ${ref.name}`,
              location: loc(ref.line),
            });
            break;
          }
          case "link": {
            const target = this.resolveLink(rec, ref.spec ?? "", ref.anchor);
            if (target) add(ref.from, "links-to", target, "structural", "established", { kind: "source-span", description: `Link to ${ref.spec}${ref.anchor ? "#" + ref.anchor : ""}`, location: loc(ref.line) });
            else unresolved.push({ from: ref.from, kind: "link", target: ref.spec + (ref.anchor ? "#" + ref.anchor : ""), line: ref.line });
            break;
          }
          case "id-mention": {
            const targets = (this.aliases.get(ref.name ?? "") ?? []).filter((t) => t !== ref.from && !isAncestor(t, ref.from));
            if (!targets.length) {
              unresolved.push({ from: ref.from, kind: "id", target: ref.name ?? "", line: ref.line });
              break;
            }
            for (const t of targets) add(ref.from, "references", t, "lexical", "established", { kind: "source-span", description: `Mentions ${ref.name}`, location: loc(ref.line), terms: [ref.name ?? ""] });
            break;
          }
          case "symbol-mention": {
            const name = ref.name ?? "";
            const candidates = this.symbolsByName.get(name) ?? [];
            if (candidates.length === 1) {
              add(ref.from, "mentions", candidates[0], "lexical", "established", { kind: "source-span", description: `Inline code \`${name}\` matches a unique symbol`, location: loc(ref.line), terms: [name] });
            } else if (candidates.length > 1 && candidates.length <= 4) {
              for (const c of candidates) add(ref.from, "mentions", c, "lexical", "suggested", { kind: "source-span", description: `Inline code \`${name}\` matches ${candidates.length} symbols`, location: loc(ref.line), terms: [name] }, 1 / candidates.length);
            }
            break;
          }
          case "tag": {
            const raw = ref.spec ?? "";
            const reverse = raw.startsWith("<");
            const expr = reverse ? raw.slice(1) : raw;
            const targets = this.resolveTarget(rec, expr);
            if (!targets.length) {
              unresolved.push({ from: ref.from, kind: "explicit", target: expr, line: ref.line });
              break;
            }
            const fromEntity = this.entities.get(ref.from);
            const evidence: Evidence = {
              kind: fromEntity?.language === "markdown" ? "frontmatter" : "comment-tag",
              description: fromEntity?.language === "markdown" ? `Frontmatter declares ${ref.relation} ${expr}` : `Comment tag declares ${ref.relation} ${expr}`,
              location: loc(ref.line),
            };
            for (const t of targets) {
              const [s, d] = reverse ? [t, ref.from] : [ref.from, t];
              add(s, ref.relation ?? "related-to", d, "explicit", "confirmed", evidence);
            }
            break;
          }
          default:
            break;
        }
      }
    }
    return { relations: [...out.values()], modules: [...modules.values()], unresolved };
  }

  // ---- tables -----------------------------------------------------------------------------

  private buildTables(): void {
    for (const e of this.index.entities()) this.entities.set(e.id, e);
    for (const rec of this.index.files.values()) {
      const fid = fileEntityId(rec.sourceId, rec.path);
      this.recordsById.set(fid, rec);
      let m = this.files.get(rec.sourceId);
      if (!m) this.files.set(rec.sourceId, (m = new Map<string, EntityId>()));
      m.set(rec.path, fid);

      const syms = new Map<string, EntityId>();
      for (const e of rec.entities) {
        if (e.aliases) for (const a of e.aliases) push(this.aliases, a, e.id);
        if (e.symbol && CODE_SYMBOL_KINDS.has(e.kind)) {
          syms.set(e.symbol, e.id);
          if (e.kind === "method" || e.metadata.exported !== false) push(this.symbolsByName, e.symbol, e.id);
        }
        if (e.language === "markdown" && e.kind !== "section" && !e.symbol) {
          push(this.docsByName, stripExtension(basename(rec.path)).toLowerCase(), e.id);
        }
        if (e.language === "markdown" && e.symbol) {
          let sm = this.sectionsByDoc.get(fid);
          if (!sm) this.sectionsByDoc.set(fid, (sm = new Map<string, EntityId>()));
          sm.set(e.name.toLowerCase(), e.id);
          sm.set(e.symbol.toLowerCase(), e.id);
        }
      }
      this.topSymbols.set(fid, syms);
    }
    // Import bindings need file tables first.
    for (const rec of this.index.files.values()) {
      const fid = fileEntityId(rec.sourceId, rec.path);
      const b = new Map<string, Binding>();
      for (const ref of rec.refs) {
        if (ref.kind !== "import" || !ref.spec) continue;
        const target = this.resolveModule(rec, ref.spec);
        if (!target) continue;
        for (const n of ref.names ?? []) {
          if (n.local === "*" && n.imported === "*") {
            const list = this.reexports.get(fid) ?? [];
            list.push({ file: target, names: [] });
            this.reexports.set(fid, list);
          } else b.set(n.local, { file: target, imported: n.imported });
        }
      }
      this.bindings.set(fid, b);
    }
  }

  // ---- resolution helpers -------------------------------------------------------------------

  resolveModule(rec: FileRecord, spec: string): EntityId | undefined {
    const paths = this.files.get(rec.sourceId);
    if (!paths) return undefined;
    let base: string | null = null;
    if (spec.startsWith("./") || spec.startsWith("../")) base = joinPath(dirname(rec.path), spec);
    else if (spec.startsWith("@/") || spec.startsWith("~/")) base = joinPath("src", spec.slice(2));
    else if (spec.startsWith("/")) base = spec.slice(1);
    if (base === null) return undefined;
    const candidates = [base];
    if (/\.(m|c)?jsx?$/.test(base)) {
      // TypeScript ESM style: `import "./x.js"` refers to x.ts.
      candidates.push(base.replace(/\.(m|c)?js(x?)$/, (_m, mc: string | undefined, x: string) => `.${mc ?? ""}ts${x}`), base.replace(/\.(m|c)?jsx?$/, ".tsx"));
    }
    for (const c of candidates) {
      if (paths.has(c)) return paths.get(c);
      for (const ext of CODE_EXTS) if (paths.has(c + ext)) return paths.get(c + ext);
      for (const ext of CODE_EXTS) if (paths.has(`${c}/index${ext}`)) return paths.get(`${c}/index${ext}`);
    }
    if (spec.startsWith("@/") || spec.startsWith("~/")) {
      const alt = spec.slice(2);
      for (const ext of ["", ...CODE_EXTS]) if (paths.has(alt + ext)) return paths.get(alt + ext);
    }
    return undefined;
  }

  /** Resolve a callee / heritage name used in `fileId` to an entity, following imports and re-exports. */
  resolveSymbolRef(fileId: EntityId, name: string): EntityId | undefined {
    if (!name || name.startsWith("this.") || name === "super") return undefined;
    const local = this.topSymbols.get(fileId);
    if (local?.has(name)) return local.get(name);
    const [head, ...rest] = name.split(".");
    const binding = this.bindings.get(fileId)?.get(head);
    if (binding) {
      if (binding.imported === "*") return rest.length ? this.exportOf(binding.file, rest.join("."), 0) : binding.file;
      const base = this.exportOf(binding.file, binding.imported, 0);
      if (!base) return undefined;
      if (!rest.length) return base;
      const baseEntity = this.entities.get(base);
      if (baseEntity?.symbol) return this.topSymbols.get(splitEntityId(base).file)?.get(`${baseEntity.symbol}.${rest.join(".")}`) ?? base;
      return base;
    }
    if (local && rest.length === 1 && local.has(name)) return local.get(name);
    return undefined;
  }

  private exportOf(fileId: EntityId, name: string, depth: number): EntityId | undefined {
    if (depth > 4) return undefined;
    const syms = this.topSymbols.get(fileId);
    if (name === "default") {
      const def = syms?.get("default");
      if (def) return def;
      const ent = [...(syms?.values() ?? [])].map((id) => this.entities.get(id)).find((e) => e?.metadata.exported && e.kind !== "method");
      if (ent) return ent.id;
    }
    if (syms?.has(name)) return syms.get(name);
    const b = this.bindings.get(fileId)?.get(name);
    if (b) return this.exportOf(b.file, b.imported, depth + 1);
    for (const re of this.reexports.get(fileId) ?? []) {
      if (re.names.length) {
        const n = re.names.find((x) => x.local === name);
        if (n) return this.exportOf(re.file, n.imported, depth + 1);
      } else {
        const r = this.exportOf(re.file, name, depth + 1);
        if (r) return r;
      }
    }
    return undefined;
  }

  resolveLink(rec: FileRecord, spec: string, anchor?: string): EntityId | undefined {
    const target = this.resolveFileTarget(rec, spec);
    if (!target) return undefined;
    if (!anchor) return target;
    const sections = this.sectionsByDoc.get(target);
    const a = anchor.replace(/^\^/, "").toLowerCase();
    if (sections) {
      const parts = a.split("#");
      const last = parts[parts.length - 1].replace(/-/g, " ");
      return sections.get(a) ?? sections.get(parts.join("/")) ?? sections.get(last) ?? sections.get(parts[parts.length - 1]) ?? target;
    }
    // Anchors into code files name a symbol.
    return this.topSymbols.get(target)?.get(anchor) ?? target;
  }

  private resolveFileTarget(rec: FileRecord, spec: string): EntityId | undefined {
    const clean = spec.trim().replace(/^<|>$/g, "");
    if (!clean) return undefined;
    const sameSource = this.files.get(rec.sourceId);
    const tryPaths = (paths: Map<string, EntityId> | undefined, p: string): EntityId | undefined => {
      if (!paths) return undefined;
      return paths.get(p) ?? paths.get(`${p}.md`);
    };
    // 1. relative to the linking file, 2. from the source root.
    const rel = joinPath(dirname(rec.path), clean);
    const hit = tryPaths(sameSource, rel) ?? tryPaths(sameSource, joinPath(clean));
    if (hit) return hit;
    // 3. Obsidian-style shortest path: match by file name (Markdown only).
    if (!clean.includes("/") || !/\.[a-z]+$/i.test(clean)) {
      const byName = this.docsByName.get(stripExtension(basename(clean)).toLowerCase());
      if (byName?.length) {
        const preferred = byName.find((id) => id.startsWith(`${rec.sourceId}:`)) ?? byName[0];
        return preferred;
      }
    }
    // 4. Path into another source (e.g. a vault note linking `src/auth/session.ts` in a repo).
    for (const [sid, paths] of this.files) {
      if (sid === rec.sourceId) continue;
      const h = tryPaths(paths, joinPath(clean));
      if (h) return h;
    }
    // 5. Unique path suffix match across sources (`auth/session.ts`).
    if (clean.includes("/")) {
      const matches: EntityId[] = [];
      for (const paths of this.files.values()) for (const [p, id] of paths) if (p.endsWith("/" + clean) || p === clean) matches.push(id);
      if (matches.length === 1) return matches[0];
    }
    return undefined;
  }

  /**
   * Resolve a target expression from frontmatter or a comment tag. Accepts wikilinks, paths with an
   * optional `#symbol`, full entity ids, identifiers (REQ-12) and symbol names.
   */
  resolveTarget(rec: FileRecord, expr: string): EntityId[] {
    let e = expr.trim().replace(/^["']|["']$/g, "");
    const wl = /^\[\[([^\]|#]*)(?:#([^\]|]*))?(?:\|[^\]]*)?\]\]$/.exec(e);
    if (wl) {
      const t = this.resolveLink(rec, wl[1] || rec.path, wl[2]);
      return t ? [t] : [];
    }
    e = e.replace(/[.,;)]+$/, "");
    if (this.entities.has(e)) return [e];
    const ids = this.aliases.get(e.toUpperCase());
    if (ids?.length) return ids;
    if (e.includes("/") || /\.[a-z]{1,8}(#|$)/i.test(e)) {
      const [p, anchor] = e.split("#");
      const t = this.resolveLink(rec, p, anchor);
      return t ? [t] : [];
    }
    const syms = this.symbolsByName.get(e);
    if (syms?.length === 1) return syms;
    const doc = this.docsByName.get(e.toLowerCase());
    if (doc?.length === 1) return doc;
    return [];
  }
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const l = m.get(k);
  if (l) {
    if (!l.includes(v)) l.push(v);
  } else m.set(k, [v]);
}

function isAncestor(candidate: EntityId, of: EntityId): boolean {
  return of.startsWith(candidate + "#") || of.startsWith(candidate + "/");
}

function packageName(spec: string): string {
  if (spec.startsWith("node:")) return spec;
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function moduleEntity(pkg: string, now: number): Entity {
  return {
    id: moduleEntityId(pkg),
    kind: "module",
    name: pkg,
    sourceId: "external",
    path: "",
    contentHash: pkg,
    text: pkg,
    metadata: { external: true },
    updatedAt: now,
  };
}
