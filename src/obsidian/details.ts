import { Menu, Notice, setIcon, type App } from "obsidian";
import type { Entity, Relation } from "../core/model";
import { buildContextBundle, bundleToMarkdown } from "../core/query/bundle";
import type { Engine } from "./engine";
import { locationLabel, openEntity } from "./navigation";
import { badge, KIND_COLOR_VAR, KIND_LABELS, originBadge, relationPhrase, statusBadge } from "./ui";

export interface DetailsContext {
  app: App;
  engine: Engine;
  editorUrl: string;
  onSelect: (id: string) => void;
  onFocusInGraph?: (id: string) => void;
  onAddRelation?: (e: Entity) => void;
}

/** Renders everything known about one entity: content, location, metadata, relations with evidence, similar entities. */
export function renderDetails(el: HTMLElement, ctx: DetailsContext, e: Entity | undefined): void {
  el.empty();
  el.addClass("psl-details");
  if (!e) {
    el.createDiv({ cls: "psl-empty", text: "Select an entity to see its source, relationships and evidence." });
    return;
  }
  const { engine } = ctx;
  const head = el.createDiv({ cls: "psl-details-head" });
  const dot = head.createSpan({ cls: "psl-kind-dot" });
  dot.style.setProperty("--psl-kind-color", `var(${KIND_COLOR_VAR[e.kind]})`);
  head.createEl("h4", { text: e.name });
  badge(head, KIND_LABELS[e.kind], "psl-kind");

  const loc = el.createDiv({ cls: "psl-location" });
  const link = loc.createEl("a", { text: locationLabel(e), href: "#" });
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    void openEntity(ctx.app, engine, e, ctx.editorUrl);
  });
  if (e.revision) loc.createSpan({ cls: "psl-muted", text: ` @${e.revision.slice(0, 8)}` });

  const actions = el.createDiv({ cls: "psl-actions" });
  const action = (icon: string, label: string, fn: () => void) => {
    const b = actions.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
    setIcon(b, icon);
    b.addEventListener("click", fn);
  };
  action("file-symlink", "Open source", () => void openEntity(ctx.app, engine, e, ctx.editorUrl));
  if (ctx.onFocusInGraph) action("git-fork", "Show neighbourhood in graph", () => ctx.onFocusInGraph!(e.id));
  action("clipboard-copy", "Copy context bundle", () => void copyBundle(engine, [e.id]));
  if (ctx.onAddRelation) action("link", "Add relationship", () => ctx.onAddRelation!(e));
  action("hash", "Copy entity id", () => {
    void navigator.clipboard.writeText(e.id);
    new Notice("Entity id copied");
  });

  if (e.summary) el.createDiv({ cls: "psl-summary", text: e.summary });

  // Metadata
  const meta = el.createEl("details", { cls: "psl-meta" });
  meta.createEl("summary", { text: "Metadata" });
  const table = meta.createEl("table");
  const row = (k: string, v: string) => {
    const tr = table.createEl("tr");
    tr.createEl("td", { text: k });
    tr.createEl("td", { text: v });
  };
  row("Id", e.id);
  if (e.language) row("Language", e.language);
  if (e.aliases?.length) row("Identifiers", e.aliases.join(", "));
  if (e.tags?.length) row("Tags", e.tags.join(", "));
  row("Content changed", new Date(e.updatedAt).toLocaleString());
  for (const [k, v] of Object.entries(e.metadata)) row(k, Array.isArray(v) ? v.join(", ") : String(v));

  // Content preview (indexed copy; "Load current" reads the source now)
  const prev = el.createEl("details", { cls: "psl-preview" });
  prev.open = true;
  const ps = prev.createEl("summary", { text: e.truncated ? "Content (indexed excerpt)" : "Content" });
  const pre = prev.createEl("pre");
  pre.createEl("code", { text: e.text.slice(0, 3000) });
  const load = ps.createEl("button", { cls: "psl-link-button", text: "Load current" });
  load.addEventListener("click", async (ev) => {
    ev.preventDefault();
    const text = await engine.readEntitySource(e);
    pre.empty();
    pre.createEl("code", { text: text ?? "Source not available on this device." });
  });

  // Relations grouped by phrase
  const rels = engine.query.relations(e.id).filter((r) => r.type !== "contains" || r.target === e.id || engine.index.children(e.id).length <= 30);
  const groups = new Map<string, { r: Relation; other: Entity }[]>();
  for (const r of rels) {
    const out = r.source === e.id;
    const other = engine.index.getEntity(out ? r.target : r.source);
    if (!other) continue;
    const key = relationPhrase(r.type, out);
    const list = groups.get(key) ?? [];
    list.push({ r, other });
    groups.set(key, list);
  }
  const relWrap = el.createDiv({ cls: "psl-relations" });
  relWrap.createEl("h5", { text: `Relationships (${rels.length})` });
  if (!rels.length) relWrap.createDiv({ cls: "psl-muted", text: "No relationships yet." });
  const order = (k: string) => (k.startsWith("Part of") ? 1 : k.startsWith("Contains") ? 9 : 5);
  for (const [phrase, list] of [...groups].sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]))) {
    const g = relWrap.createEl("details", { cls: "psl-rel-group" });
    g.open = list.length <= 8 || list.some((x) => x.r.status === "suggested");
    g.createEl("summary", { text: `${phrase} (${list.length})` });
    for (const { r, other } of list.sort((a, b) => a.other.name.localeCompare(b.other.name))) renderRelationRow(g, ctx, r, other);
  }

  // Similar entities from the embedding space
  const similar = engine.query.similar(e.id, { limit: 8 });
  if (similar.length) {
    const sim = el.createEl("details", { cls: "psl-similar" });
    const nature = engine.embeddings?.provider.info.nature === "lexical" ? "lexical similarity" : "semantic similarity";
    sim.createEl("summary", { text: `Similar entities (${nature})` });
    sim.createDiv({ cls: "psl-muted", text: `Space: ${engine.embeddings?.space?.key}. Similarity is a hint, not a relationship.` });
    for (const h of similar) {
      const row = sim.createDiv({ cls: "psl-rel-row" });
      const a = row.createEl("a", { text: h.entity.name, href: "#" });
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        ctx.onSelect(h.entity.id);
      });
      badge(row, KIND_LABELS[h.entity.kind], "psl-kind");
      row.createSpan({ cls: "psl-score", text: h.score.toFixed(3) });
    }
  }
}

function renderRelationRow(parent: HTMLElement, ctx: DetailsContext, r: Relation, other: Entity): void {
  const row = parent.createDiv({ cls: `psl-rel-row psl-rel-${r.status}` });
  const a = row.createEl("a", { text: other.name, href: "#" });
  a.addEventListener("click", (ev) => {
    ev.preventDefault();
    ctx.onSelect(other.id);
  });
  a.setAttribute("aria-label", `${KIND_LABELS[other.kind]} · ${locationLabel(other)}`);
  badge(row, KIND_LABELS[other.kind], "psl-kind");
  originBadge(row, r);
  statusBadge(row, r);
  if (r.confidence !== undefined) row.createSpan({ cls: "psl-score", text: r.confidence.toFixed(2) });
  if (r.status === "suggested") {
    const yes = row.createEl("button", { text: "Confirm", cls: "mod-cta psl-small" });
    const no = row.createEl("button", { text: "Reject", cls: "psl-small" });
    yes.addEventListener("click", async () => {
      ctx.engine.review.confirm(r);
      await ctx.engine.persistUserData();
    });
    no.addEventListener("click", async () => {
      ctx.engine.review.reject(r);
      await ctx.engine.persistUserData();
    });
  } else if (r.origin === "explicit" && r.id.length && ctx.engine.index.user.explicit.some((x) => x.id === r.id)) {
    const more = row.createEl("button", { cls: "clickable-icon psl-small", attr: { "aria-label": "More" } });
    setIcon(more, "more-horizontal");
    more.addEventListener("click", (ev) => {
      const m = new Menu();
      m.addItem((i) => i.setTitle("Remove relationship").setIcon("trash").onClick(async () => {
        ctx.engine.review.removeExplicit(r.id);
        await ctx.engine.persistUserData();
      }));
      m.showAtMouseEvent(ev);
    });
  }
  if (r.note) row.createDiv({ cls: "psl-note", text: `Note: ${r.note}` });
  if (r.evidence.length) {
    const ev = row.createEl("details", { cls: "psl-evidence" });
    ev.createEl("summary", { text: "Evidence" });
    for (const item of r.evidence) {
      const line = ev.createDiv({ cls: "psl-evidence-item" });
      line.createSpan({ text: item.description });
      if (item.location) {
        const l = line.createEl("a", { cls: "psl-muted", text: ` ${item.location.path}${item.location.range ? ":" + item.location.range.startLine : ""}`, href: "#" });
        l.addEventListener("click", (e) => {
          e.preventDefault();
          const ent = { ...other, sourceId: item.location!.sourceId, path: item.location!.path, range: item.location!.range, symbol: undefined } as Entity;
          void openEntity(ctx.app, ctx.engine, ent, ctx.editorUrl);
        });
      }
    }
    ev.createDiv({ cls: "psl-muted", text: `Created ${new Date(r.createdAt).toLocaleString()}${r.targetRevision ? ` · revision ${r.targetRevision.slice(0, 8)}` : ""}` });
  }
}

export async function copyBundle(engine: Engine, entityIds: string[], query?: string): Promise<void> {
  const b = await buildContextBundle(engine.query, { entityIds: entityIds.length ? entityIds : undefined, query, readSource: (e) => engine.readEntitySource(e) });
  await navigator.clipboard.writeText(bundleToMarkdown(b));
  new Notice(`Context bundle copied: ${b.items.length} entities, ${b.relations.length} relationships.`);
}
