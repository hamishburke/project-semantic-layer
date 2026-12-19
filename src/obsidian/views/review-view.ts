import { ItemView, setIcon, type WorkspaceLeaf } from "obsidian";
import type { Entity, Relation, RelationType } from "../../core/model";
import { RELATION_TYPES } from "../../core/model";
import { stem } from "../../core/text";
import type { Engine } from "../engine";
import { locationLabel, openEntity } from "../navigation";
import { badge, KIND_LABELS, renderHighlighted, STATUS_HELP } from "../ui";

export const REVIEW_VIEW_TYPE = "psl-review";

export interface ReviewHost {
  engine: Engine;
  editorUrl(): string;
  focusInGraph(id: string): void;
}

type Tab = "pending" | "confirmed" | "rejected";

/**
 * Explicit review workflow for suggested relationships: see both sides, the passages that matched and why,
 * then confirm (optionally changing the type), reject, or annotate. Decisions are reversible.
 */
export class ReviewView extends ItemView {
  private tab: Tab = "pending";
  private minConfidence = 0;
  private filter = "";
  private limit = 50;
  private unsub: (() => void) | null = null;
  private renderQueued = false;

  constructor(leaf: WorkspaceLeaf, private readonly host: ReviewHost) {
    super(leaf);
  }

  getViewType(): string {
    return REVIEW_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Relationship review";
  }

  getIcon(): string {
    return "git-pull-request";
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass("psl-review-view");
    this.unsub = this.host.engine.onChange(() => this.queueRender());
    this.render();
  }

  async onClose(): Promise<void> {
    this.unsub?.();
  }

  private queueRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    window.requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  private render(): void {
    const engine = this.host.engine;
    const el = this.contentEl;
    el.empty();
    const head = el.createDiv({ cls: "psl-review-head" });
    const pending = engine.review.pending();
    const decisions = engine.review.decisions();
    const tabs = head.createDiv({ cls: "psl-tabs" });
    const tab = (id: Tab, label: string) => {
      const b = tabs.createEl("button", { text: label, cls: this.tab === id ? "is-active" : "" });
      b.addEventListener("click", () => {
        this.tab = id;
        this.limit = 50;
        this.render();
      });
    };
    tab("pending", `To review (${pending.length})`);
    tab("confirmed", `Confirmed (${decisions.filter((d) => d.status === "confirmed").length})`);
    tab("rejected", `Rejected (${decisions.filter((d) => d.status === "rejected").length})`);

    const controls = head.createDiv({ cls: "psl-review-controls" });
    const search = controls.createEl("input", { type: "search", attr: { placeholder: "Filter by name or path" } });
    search.value = this.filter;
    search.addEventListener("input", () => {
      this.filter = search.value.toLowerCase();
      this.renderList(list);
    });
    if (this.tab === "pending") {
      const conf = controls.createEl("input", { type: "range", attr: { min: "0", max: "1", step: "0.05", "aria-label": "Minimum confidence" } });
      conf.value = String(this.minConfidence);
      const confLabel = controls.createSpan({ cls: "psl-muted", text: `≥ ${this.minConfidence.toFixed(2)}` });
      conf.addEventListener("input", () => {
        this.minConfidence = Number(conf.value);
        confLabel.setText(`≥ ${this.minConfidence.toFixed(2)}`);
        this.renderList(list);
      });
      const regen = controls.createEl("button", { text: "Find suggestions" });
      regen.addEventListener("click", () => engine.suggest());
    }

    const space = engine.embeddings?.space?.key;
    const nature = engine.embeddings?.provider.info.nature;
    head.createDiv({
      cls: "psl-muted",
      text: space
        ? `Suggestions come from ${nature === "lexical" ? "lexical similarity (shared vocabulary)" : "semantic similarity"} in ${space}. They are hypotheses: nothing is treated as a fact until you confirm it, and your files are never edited.`
        : "No embeddings yet. Run “Compute embeddings” to get suggestions.",
    });
    const list = el.createDiv({ cls: "psl-review-list" });
    this.renderList(list);
  }

  private matchesFilter(...es: (Entity | undefined)[]): boolean {
    if (!this.filter) return true;
    return es.some((e) => e && (e.name.toLowerCase().includes(this.filter) || e.path.toLowerCase().includes(this.filter)));
  }

  private renderList(list: HTMLElement): void {
    list.empty();
    const engine = this.host.engine;
    if (this.tab === "pending") {
      const items = engine.review.pending().filter((r) => (r.confidence ?? 0) >= this.minConfidence && this.matchesFilter(engine.index.getEntity(r.source), engine.index.getEntity(r.target)));
      if (!items.length) list.createDiv({ cls: "psl-empty", text: "Nothing to review." });
      for (const r of items.slice(0, this.limit)) this.renderCard(list, r);
      if (items.length > this.limit) {
        const more = list.createEl("button", { text: `Show more (${items.length - this.limit} left)` });
        more.addEventListener("click", () => {
          this.limit += 50;
          this.renderList(list);
        });
      }
      return;
    }
    const decisions = engine.review.decisions().filter((d) => d.status === this.tab && this.matchesFilter(engine.index.getEntity(d.source), engine.index.getEntity(d.target)));
    if (!decisions.length) list.createDiv({ cls: "psl-empty", text: "None yet." });
    for (const d of decisions.slice(0, this.limit)) {
      const card = list.createDiv({ cls: "psl-card" });
      const s = engine.index.getEntity(d.source);
      const t = engine.index.getEntity(d.target);
      const line = card.createDiv({ cls: "psl-card-line" });
      this.entityChip(line, s, d.source);
      line.createSpan({ cls: "psl-rel-type", text: d.type });
      this.entityChip(line, t, d.target);
      card.createDiv({ cls: "psl-muted", text: `${d.status === "confirmed" ? "Confirmed" : "Rejected"} ${new Date(d.decidedAt).toLocaleString()}${d.note ? ` · ${d.note}` : ""}` });
      if (d.status === "confirmed" && s && t && ((d.sourceHash && d.sourceHash !== s.contentHash) || (d.targetHash && d.targetHash !== t.contentHash))) {
        card.createDiv({ cls: "psl-warning", text: "One side has changed since you confirmed this. Check it still holds." });
      }
      const undo = card.createEl("button", { text: "Undo decision" });
      undo.addEventListener("click", async () => {
        const [src, type, tgt] = d.key.split("|");
        engine.review.undo(src, tgt, type as RelationType);
        await engine.persistUserData();
      });
    }
  }

  private entityChip(parent: HTMLElement, e: Entity | undefined, id: string): void {
    const chip = parent.createSpan({ cls: "psl-chip" });
    if (!e) {
      chip.setText(`${id} (no longer indexed)`);
      return;
    }
    badge(chip, KIND_LABELS[e.kind], "psl-kind");
    const a = chip.createEl("a", { text: e.name, href: "#" });
    a.setAttribute("aria-label", locationLabel(e));
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      this.host.focusInGraph(e.id);
    });
  }

  private renderCard(list: HTMLElement, r: Relation): void {
    const engine = this.host.engine;
    const s = engine.index.getEntity(r.source);
    const t = engine.index.getEntity(r.target);
    if (!s || !t) return;
    const card = list.createDiv({ cls: "psl-card" });
    const top = card.createDiv({ cls: "psl-card-line" });
    this.entityChip(top, s, s.id);
    let chosenType: RelationType = r.type;
    const typeSel = top.createEl("select", { cls: "dropdown psl-rel-type", attr: { "aria-label": "Relationship type" } });
    for (const ty of RELATION_TYPES) if (ty !== "contains") typeSel.createEl("option", { value: ty, text: ty });
    typeSel.value = r.type;
    typeSel.addEventListener("change", () => (chosenType = typeSel.value as RelationType));
    this.entityChip(top, t, t.id);
    const score = top.createSpan({ cls: "psl-score", text: (r.confidence ?? 0).toFixed(3) });
    score.setAttribute("aria-label", STATUS_HELP.suggested);

    const why = card.createDiv({ cls: "psl-why" });
    const termsEv = r.evidence.find((e) => e.kind === "shared-terms");
    const sim = r.evidence.find((e) => e.kind === "similarity");
    why.createSpan({ text: `Why: ${r.origin === "lexical" ? "shared vocabulary" : "semantic similarity"}${sim?.score !== undefined ? ` ${sim.score.toFixed(3)}` : ""}.` });
    const terms = new Set(termsEv?.terms ?? []);
    if (terms.size) {
      const chips = why.createSpan({ cls: "psl-terms" });
      for (const term of terms) chips.createSpan({ cls: "psl-term", text: term });
    }

    const sides = card.createDiv({ cls: "psl-sides" });
    for (const [ent, ev] of [[s, r.evidence.filter((e) => e.kind === "source-span")[0]], [t, r.evidence.filter((e) => e.kind === "source-span")[1]]] as const) {
      const side = sides.createDiv({ cls: "psl-side-passage" });
      const label = side.createDiv({ cls: "psl-muted" });
      const open = label.createEl("a", { text: locationLabel(ent), href: "#" });
      open.addEventListener("click", (e) => {
        e.preventDefault();
        void openEntity(this.app, engine, ent, this.host.editorUrl());
      });
      const quote = side.createEl("blockquote");
      renderHighlighted(quote, ev?.description ?? ent.summary ?? ent.text.slice(0, 240), terms, stem);
      const full = side.createEl("details");
      full.createEl("summary", { text: "More" });
      const pre = full.createEl("pre");
      renderHighlighted(pre.createEl("code"), ent.text.slice(0, 1500), terms, stem);
    }

    const actions = card.createDiv({ cls: "psl-card-actions" });
    const note = actions.createEl("input", { type: "text", attr: { placeholder: "Optional note" } });
    const yes = actions.createEl("button", { text: "Confirm", cls: "mod-cta" });
    setIcon(yes.createSpan(), "check");
    const no = actions.createEl("button", { text: "Reject" });
    setIcon(no.createSpan(), "x");
    yes.addEventListener("click", async () => {
      engine.review.confirm(r, { type: chosenType, note: note.value || undefined });
      await engine.persistUserData();
    });
    no.addEventListener("click", async () => {
      engine.review.reject(r, note.value || undefined);
      await engine.persistUserData();
    });
  }
}
