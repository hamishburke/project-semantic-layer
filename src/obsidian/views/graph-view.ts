import cytoscape, { type Core, type ElementDefinition } from "cytoscape";
import { ItemView, Menu, Notice, setIcon, type WorkspaceLeaf } from "obsidian";
import type { EntityKind, RelationOrigin, RelationStatus, RelationType } from "../../core/model";
import { RELATION_TYPES } from "../../core/model";
import { buildGraph, type GraphData, type GraphLevel } from "../../core/query/graph";
import { copyBundle, renderDetails } from "../details";
import type { Engine } from "../engine";
import { AddRelationModal, EntitySearchModal } from "../modals";
import { openEntity } from "../navigation";
import { cssVar, KIND_COLOR_VAR, KIND_GROUPS, KIND_LABELS } from "../ui";

export const GRAPH_VIEW_TYPE = "psl-project-graph";

export interface GraphHost {
  engine: Engine;
  editorUrl(): string;
  nodeBudget(): number;
}

const LEVELS: { id: GraphLevel; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "files", label: "Files" },
  { id: "symbols", label: "Symbols" },
  { id: "knowledge", label: "Knowledge" },
  { id: "neighbourhood", label: "Neighbourhood" },
];

const SHAPES: Partial<Record<EntityKind | "directory", string>> = {
  directory: "round-rectangle",
  "code-file": "round-rectangle",
  "config-file": "round-rectangle",
  document: "rectangle",
  section: "rectangle",
  requirement: "hexagon",
  decision: "diamond",
  research: "tag",
  concept: "ellipse",
  test: "triangle",
  "test-suite": "triangle",
  class: "round-octagon",
  interface: "round-octagon",
  module: "barrel",
};

/**
 * The Project Graph: one view, five granularities, always bounded by a node budget.
 * Double-click drills down (directory → files → symbols) or expands a neighbourhood.
 */
export class ProjectGraphView extends ItemView {
  private cy: Core | null = null;
  private level: GraphLevel = "overview";
  private graphScope: string | undefined;
  private focus: string | undefined;
  private expanded: string[] = [];
  private depth = 1;
  private kinds = new Set<EntityKind>(KIND_GROUPS.flatMap((g) => g.kinds).filter((k) => k !== "module" && k !== "config-file"));
  private relTypes = new Set<RelationType>(RELATION_TYPES);
  private statuses = new Set<RelationStatus>(["established", "confirmed", "suggested"]);
  private origins = new Set<RelationOrigin>(["structural", "explicit", "lexical", "semantic"]);
  private selected: string | undefined;
  private history: { level: GraphLevel; scope?: string; focus?: string }[] = [];
  private canvasEl!: HTMLElement;
  private detailsEl!: HTMLElement;
  private infoEl!: HTMLElement;
  private crumbEl!: HTMLElement;
  private levelSelect!: HTMLSelectElement;
  private unsub: (() => void) | null = null;
  private lastGeneration = -1;
  private resizeObserver: ResizeObserver | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly host: GraphHost) {
    super(leaf);
  }

  getViewType(): string {
    return GRAPH_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Project graph";
  }

  getIcon(): string {
    return "network";
  }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("psl-graph-view");
    this.buildToolbar(root.createDiv({ cls: "psl-toolbar" }));
    this.crumbEl = root.createDiv({ cls: "psl-crumbs" });
    const body = root.createDiv({ cls: "psl-graph-body" });
    this.canvasEl = body.createDiv({ cls: "psl-canvas" });
    this.detailsEl = body.createDiv({ cls: "psl-side" });
    this.infoEl = root.createDiv({ cls: "psl-info" });
    this.unsub = this.host.engine.onChange(() => {
      if (this.host.engine.index.generation !== this.lastGeneration) this.render();
      else this.renderDetailsPanel();
    });
    this.resizeObserver = new ResizeObserver(() => this.cy?.resize());
    this.resizeObserver.observe(this.canvasEl);
    this.render();
  }

  async onClose(): Promise<void> {
    this.unsub?.();
    this.resizeObserver?.disconnect();
    this.cy?.destroy();
    this.cy = null;
  }

  // ---- public navigation (commands, other views) ----------------------------------------------

  focusEntity(id: string): void {
    this.pushHistory();
    this.level = "neighbourhood";
    this.focus = id;
    this.expanded = [];
    this.selected = id;
    this.levelSelect.value = this.level;
    this.render();
  }

  private pushHistory(): void {
    this.history.push({ level: this.level, scope: this.graphScope, focus: this.focus });
    if (this.history.length > 30) this.history.shift();
  }

  // ---- toolbar ------------------------------------------------------------------------------------

  private buildToolbar(bar: HTMLElement): void {
    const back = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Back" } });
    setIcon(back, "arrow-left");
    back.addEventListener("click", () => {
      const prev = this.history.pop();
      if (!prev) return;
      Object.assign(this, { level: prev.level, graphScope: prev.scope, focus: prev.focus, expanded: [] });
      this.levelSelect.value = this.level;
      this.render();
    });

    this.levelSelect = bar.createEl("select", { cls: "dropdown", attr: { "aria-label": "Granularity" } });
    for (const l of LEVELS) this.levelSelect.createEl("option", { value: l.id, text: l.label });
    this.levelSelect.addEventListener("change", () => {
      this.pushHistory();
      this.level = this.levelSelect.value as GraphLevel;
      if (this.level === "neighbourhood" && !this.focus) this.focus = this.selected;
      if (this.level === "overview" || this.level === "knowledge") this.graphScope = undefined;
      this.render();
    });

    const search = bar.createEl("button", { cls: "psl-search-button", text: "Search…" });
    setIcon(search.createSpan({ cls: "psl-search-icon" }), "search");
    search.addEventListener("click", () => new EntitySearchModal(this.app, this.host.engine, (e) => this.focusEntity(e.id)).open());

    const depth = bar.createEl("select", { cls: "dropdown", attr: { "aria-label": "Neighbourhood depth" } });
    for (const d of [1, 2, 3]) depth.createEl("option", { value: String(d), text: `Depth ${d}` });
    depth.addEventListener("change", () => {
      this.depth = Number(depth.value);
      this.render();
    });

    const filters = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Filters" } });
    setIcon(filters, "filter");
    filters.addEventListener("click", (ev) => this.openFilterMenu(ev));

    const sug = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Show or hide unreviewed suggestions" } });
    setIcon(sug, "sparkles");
    sug.toggleClass("is-active", true);
    sug.addEventListener("click", () => {
      if (this.statuses.has("suggested")) this.statuses.delete("suggested");
      else this.statuses.add("suggested");
      sug.toggleClass("is-active", this.statuses.has("suggested"));
      this.render();
    });

    const fit = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Fit to view" } });
    setIcon(fit, "maximize");
    fit.addEventListener("click", () => this.cy?.fit(undefined, 30));

    const relayout = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Re-run layout" } });
    setIcon(relayout, "refresh-cw");
    relayout.addEventListener("click", () => this.layout());

    const legend = bar.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Legend" } });
    setIcon(legend, "info");
    legend.addEventListener("click", (ev) => this.showLegend(ev));
  }

  private openFilterMenu(ev: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle("Entity types").setIsLabel?.(true));
    for (const g of KIND_GROUPS) {
      const on = g.kinds.every((k) => this.kinds.has(k));
      menu.addItem((i) =>
        i.setTitle(g.label).setChecked(on).onClick(() => {
          for (const k of g.kinds) on ? this.kinds.delete(k) : this.kinds.add(k);
          this.render();
        }),
      );
    }
    menu.addSeparator();
    const relGroups: { label: string; types: RelationType[] }[] = [
      { label: "Code structure (calls, imports, inheritance)", types: ["calls", "imports", "extends", "implements"] },
      { label: "Tests", types: ["tests", "verifies"] },
      { label: "Links and references", types: ["links-to", "references", "mentions"] },
      { label: "Requirements, decisions, research", types: ["implemented-by", "constrains", "informed-by", "supersedes", "documents"] },
      { label: "Related (semantic)", types: ["related-to"] },
      { label: "Containment", types: ["contains"] },
    ];
    for (const g of relGroups) {
      const on = g.types.every((t) => this.relTypes.has(t));
      menu.addItem((i) =>
        i.setTitle(g.label).setChecked(on).onClick(() => {
          for (const t of g.types) on ? this.relTypes.delete(t) : this.relTypes.add(t);
          this.render();
        }),
      );
    }
    menu.addSeparator();
    for (const o of ["structural", "explicit", "lexical", "semantic"] as RelationOrigin[]) {
      const on = this.origins.has(o);
      menu.addItem((i) =>
        i.setTitle(`Origin: ${o}`).setChecked(on).onClick(() => {
          on ? this.origins.delete(o) : this.origins.add(o);
          this.render();
        }),
      );
    }
    menu.showAtMouseEvent(ev);
  }

  private showLegend(ev: MouseEvent): void {
    const menu = new Menu();
    for (const g of KIND_GROUPS) menu.addItem((i) => i.setTitle(`${g.label}: ${g.kinds.map((k) => KIND_LABELS[k]).join(", ")}`).setIcon("circle"));
    menu.addSeparator();
    menu.addItem((i) => i.setTitle("Solid line: derived from source (structural)"));
    menu.addItem((i) => i.setTitle("Thick accent line: confirmed by a person"));
    menu.addItem((i) => i.setTitle("Dotted line: literal reference (lexical)"));
    menu.addItem((i) => i.setTitle("Dashed orange line: unreviewed suggestion"));
    menu.addItem((i) => i.setTitle("Faded node: outside the current scope, shown for context"));
    menu.addItem((i) => i.setTitle("Double-click: drill down or expand. Right-click: actions."));
    menu.showAtMouseEvent(ev);
  }

  // ---- rendering ------------------------------------------------------------------------------------

  private request() {
    return {
      level: this.level,
      scope: this.graphScope,
      focus: this.focus,
      expanded: this.expanded,
      depth: this.depth,
      kinds: [...this.kinds],
      relationTypes: [...this.relTypes],
      statuses: [...this.statuses],
      origins: [...this.origins],
      budget: this.host.nodeBudget(),
      showContains: this.relTypes.has("contains") && (this.level === "neighbourhood"),
    };
  }

  render(): void {
    const engine = this.host.engine;
    this.lastGeneration = engine.index.generation;
    this.renderCrumbs();
    if (!engine.index.entityCount) {
      this.cy?.destroy();
      this.cy = null;
      this.canvasEl.empty();
      const empty = this.canvasEl.createDiv({ cls: "psl-empty" });
      empty.createEl("p", { text: engine.busy ? "Indexing… the graph appears when the first run finishes." : "Nothing indexed yet." });
      if (!engine.busy) {
        const b = empty.createEl("button", { text: "Index now", cls: "mod-cta" });
        b.addEventListener("click", () => void engine.runIndex());
      }
      this.infoEl.setText(engine.status.message);
      this.renderDetailsPanel();
      return;
    }
    if (this.level === "neighbourhood" && !this.focus) {
      this.canvasEl.empty();
      this.cy = null;
      this.canvasEl.createDiv({ cls: "psl-empty", text: "Pick an entity to explore its neighbourhood: use Search, or double-click a node in another view." });
      this.renderDetailsPanel();
      return;
    }
    const data = buildGraph(engine.index, this.request());
    this.draw(data);
    const edgeCount = data.edges.length;
    this.infoEl.setText(
      `${data.nodes.filter((n) => n.kind !== "source" && n.kind !== "directory" || this.level === "overview").length} nodes · ${edgeCount} edges` +
        (data.truncated ? ` · showing the ${this.host.nodeBudget()} most connected of ${data.total}. Narrow with search, filters or a smaller scope.` : "") +
        ` · ${engine.status.message}`,
    );
    this.renderDetailsPanel();
  }

  private renderCrumbs(): void {
    this.crumbEl.empty();
    const add = (label: string, fn?: () => void) => {
      const el = this.crumbEl.createSpan({ cls: fn ? "psl-crumb is-link" : "psl-crumb", text: label });
      if (fn) el.addEventListener("click", fn);
    };
    add("Project", () => {
      this.pushHistory();
      Object.assign(this, { level: "overview", graphScope: undefined, focus: undefined });
      this.levelSelect.value = "overview";
      this.render();
    });
    if (this.graphScope) {
      const parts = this.graphScope.split(":");
      add(" / ");
      add(`${parts[0]}: ${parts.slice(1).join(":").replace(/\/$/, "") || "(root)"}`);
    }
    if (this.level === "neighbourhood" && this.focus) {
      add(" / ");
      add(`around ${this.host.engine.index.getEntity(this.focus)?.name ?? this.focus}`);
    }
  }

  private draw(data: GraphData): void {
    const elements: ElementDefinition[] = [];
    for (const n of data.nodes) {
      const color = n.kind === "source" ? cssVar("--interactive-accent") : cssVar(KIND_COLOR_VAR[n.kind as EntityKind] ?? "--text-muted");
      elements.push({
        group: "nodes",
        data: {
          id: n.id,
          label: n.count && (n.kind === "directory") ? `${n.label} (${n.count})` : n.label,
          kind: n.kind,
          color,
          shape: SHAPES[n.kind] ?? "ellipse",
          parent: data.nodes.some((p) => p.id === n.parent) ? n.parent : undefined,
          size: Math.min(60, 18 + Math.sqrt(n.degree) * 4 + (n.count ? Math.sqrt(n.count) * 2 : 0)),
          entityId: n.entityId,
        },
        classes: [n.context ? "context" : "", n.id === this.focus ? "focus" : "", n.kind === "directory" || n.kind === "source" ? "group" : ""].join(" "),
      });
    }
    for (const e of data.edges) {
      elements.push({
        group: "edges",
        data: { id: `e:${e.id}`, source: e.source, target: e.target, type: e.type, label: e.count > 1 ? `${e.type} ×${e.count}` : e.type, width: Math.min(8, 1 + Math.log2(e.count + 1)), relationId: e.relationIds[0] },
        classes: `origin-${e.origin} status-${e.status}`,
      });
    }
    const muted = cssVar("--text-muted");
    const faint = cssVar("--text-faint");
    const accent = cssVar("--interactive-accent");
    const orange = cssVar("--color-orange", "#e8a33d");
    const text = cssVar("--text-normal");
    const bg = cssVar("--background-secondary");

    this.cy?.destroy();
    this.canvasEl.empty();
    this.cy = cytoscape({
      container: this.canvasEl,
      elements,
      wheelSensitivity: 0.3,
      minZoom: 0.05,
      maxZoom: 4,
      style: [
        { selector: "node", style: { "background-color": "data(color)", shape: "data(shape)" as never, width: "data(size)", height: "data(size)", label: "data(label)", color: text, "font-size": 10, "text-valign": "bottom", "text-margin-y": 4, "text-wrap": "ellipsis", "text-max-width": "140px", "min-zoomed-font-size": 7 } },
        { selector: "node.group", style: { "background-color": bg, "background-opacity": 0.35, "border-color": faint, "border-width": 1, "text-valign": "top", "font-size": 11, color: muted, shape: "round-rectangle" } },
        { selector: ":parent", style: { "background-opacity": 0.12, "background-color": muted, "border-color": faint, "border-width": 1, "text-valign": "top", "text-halign": "center", shape: "round-rectangle", padding: "12px" } },
        { selector: "node.context", style: { opacity: 0.45 } },
        { selector: "node.focus", style: { "border-color": accent, "border-width": 3 } },
        { selector: "node:selected", style: { "border-color": accent, "border-width": 3 } },
        { selector: "edge", style: { width: "data(width)", "line-color": faint, "target-arrow-color": faint, "target-arrow-shape": "triangle", "curve-style": "bezier", "arrow-scale": 0.7, opacity: 0.8 } },
        { selector: "edge.origin-lexical", style: { "line-style": "dotted" } },
        { selector: "edge.status-confirmed", style: { "line-color": accent, "target-arrow-color": accent, width: 2.5 } },
        { selector: "edge.status-suggested", style: { "line-style": "dashed", "line-color": orange, "target-arrow-color": orange } },
        { selector: "edge:selected, edge.hover", style: { label: "data(label)", "font-size": 9, color: text, "text-background-color": bg, "text-background-opacity": 0.9, "text-background-padding": "2px", opacity: 1 } },
        { selector: ".dim", style: { opacity: 0.12 } },
      ],
      layout: { name: "preset" },
    });
    this.layout();
    this.bindEvents();
    if (this.selected && this.cy.getElementById(this.selected).nonempty()) this.cy.getElementById(this.selected).select();
  }

  private layout(): void {
    if (!this.cy) return;
    const n = this.cy.nodes().length;
    const opts =
      this.level === "neighbourhood" && this.focus
        ? { name: "concentric", concentric: (node: cytoscape.NodeSingular) => (node.id() === this.focus ? 10 : this.expanded.includes(node.id()) ? 5 : 1), levelWidth: () => 1, animate: false, minNodeSpacing: 30 }
        : { name: "cose", animate: false, nodeRepulsion: () => 9000, idealEdgeLength: () => 90, numIter: n > 200 ? 600 : 1200, randomize: true, componentSpacing: 60, nestingFactor: 1.1 };
    this.cy.layout(opts).run();
    this.cy.fit(undefined, 30);
  }

  private bindEvents(): void {
    const cy = this.cy!;
    // Cytoscape types event targets as `any`; narrow them once here.
    const node = (ev: cytoscape.EventObject) => ev.target as cytoscape.NodeSingular;
    const edge = (ev: cytoscape.EventObject) => ev.target as cytoscape.EdgeSingular;
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    cy.on("tap", "node", (ev) => {
      const n = node(ev);
      this.selected = str(n.data("entityId")) ?? n.id();
      this.highlightNeighbours(n);
      this.renderDetailsPanel();
    });
    cy.on("tap", (ev) => {
      if (ev.target === cy) cy.elements().removeClass("dim");
    });
    cy.on("mouseover", "edge", (ev) => {
      edge(ev).addClass("hover");
    });
    cy.on("mouseout", "edge", (ev) => {
      edge(ev).removeClass("hover");
    });
    cy.on("tap", "edge", (ev) => {
      const r = this.host.engine.index.getRelation(str(edge(ev).data("relationId")) ?? "");
      if (r) {
        this.selected = r.source;
        this.renderDetailsPanel();
      }
    });
    cy.on("dbltap", "node", (ev) => {
      const n = node(ev);
      this.drill(n.id(), str(n.data("kind")) ?? "", str(n.data("entityId")));
    });
    cy.on("cxttap", "node", (ev) => {
      const n = node(ev);
      this.nodeMenu(str(n.data("entityId")) ?? n.id(), str(n.data("kind")) ?? "", ev.originalEvent);
    });
  }

  private highlightNeighbours(node: cytoscape.NodeSingular): void {
    const cy = this.cy!;
    cy.elements().addClass("dim");
    node.closedNeighborhood().removeClass("dim");
    node.ancestors().removeClass("dim");
    node.closedNeighborhood().ancestors().removeClass("dim");
  }

  private drill(nodeId: string, kind: string, entityId?: string): void {
    this.pushHistory();
    if (kind === "source") {
      this.level = "files";
      this.graphScope = `${nodeId.slice(4)}:`;
    } else if (kind === "directory") {
      this.level = this.level === "overview" ? "files" : "files";
      this.graphScope = nodeId;
    } else if (this.level === "files" && entityId) {
      this.level = "symbols";
      this.graphScope = entityId;
    } else if (this.level === "neighbourhood" && entityId) {
      if (!this.expanded.includes(entityId)) this.expanded.push(entityId);
    } else if (entityId) {
      this.level = "neighbourhood";
      this.focus = entityId;
      this.expanded = [];
    }
    this.levelSelect.value = this.level;
    this.render();
  }

  private nodeMenu(id: string, kind: string, ev: MouseEvent): void {
    const engine = this.host.engine;
    const e = engine.index.getEntity(id);
    const menu = new Menu();
    if (e) {
      menu.addItem((i) => i.setTitle("Open source").setIcon("file-symlink").onClick(() => void openEntity(this.app, engine, e, this.host.editorUrl())));
      menu.addItem((i) => i.setTitle("Explore neighbourhood").setIcon("git-fork").onClick(() => this.focusEntity(id)));
      if (this.level === "neighbourhood") menu.addItem((i) => i.setTitle("Expand here").setIcon("plus-circle").onClick(() => this.drill(id, kind, id)));
      menu.addItem((i) => i.setTitle("Show impact of changing this").setIcon("zap").onClick(() => this.showImpact(id)));
      menu.addItem((i) => i.setTitle("Copy context bundle").setIcon("clipboard-copy").onClick(() => void copyBundle(engine, [id])));
      menu.addItem((i) => i.setTitle("Add relationship…").setIcon("link").onClick(() => new AddRelationModal(this.app, engine, e, () => this.render()).open()));
    } else if (kind === "directory" || kind === "source") {
      menu.addItem((i) => i.setTitle("Show files").setIcon("folder-open").onClick(() => this.drill(id, kind)));
      menu.addItem((i) => i.setTitle("Show symbols in this folder").setIcon("code").onClick(() => {
        this.pushHistory();
        this.level = "symbols";
        this.graphScope = kind === "source" ? `${id.slice(4)}:` : id;
        this.levelSelect.value = this.level;
        this.render();
      }));
    }
    menu.showAtMouseEvent(ev);
  }

  private showImpact(id: string): void {
    const impact = this.host.engine.query.impact(id);
    if (!this.cy) return;
    this.focusEntity(id);
    const ids = new Set(impact.map((i) => i.entity.id));
    window.setTimeout(() => {
      if (!this.cy) return;
      this.cy.elements().addClass("dim");
      this.cy.nodes().filter((n) => ids.has(n.id()) || n.id() === id).removeClass("dim");
      new Notice(`${impact.length} entities might be affected (${impact.filter((i) => i.role === "test").length} tests, ${impact.filter((i) => i.role === "documentation").length} docs).`);
    }, 50);
  }

  private renderDetailsPanel(): void {
    const engine = this.host.engine;
    renderDetails(this.detailsEl, {
      app: this.app,
      engine,
      editorUrl: this.host.editorUrl(),
      onSelect: (id) => {
        this.selected = id;
        const node = this.cy?.getElementById(id);
        if (node && node.nonempty()) {
          this.cy!.elements().unselect();
          node.select();
          this.highlightNeighbours(node);
          this.cy!.animate({ center: { eles: node } }, { duration: 200 });
          this.renderDetailsPanel();
        } else this.focusEntity(id);
      },
      onFocusInGraph: (id) => this.focusEntity(id),
      onAddRelation: (e) => new AddRelationModal(this.app, engine, e, () => this.render()).open(),
    }, this.selected ? engine.index.getEntity(this.selected) : undefined);
  }
}
