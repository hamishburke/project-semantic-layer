import { App, Modal, Setting, SuggestModal } from "obsidian";
import type { Entity, RelationType } from "../core/model";
import { RELATION_TYPES } from "../core/model";
import type { SearchHit } from "../core/query/service";
import type { Engine } from "./engine";
import { locationLabel } from "./navigation";
import { KIND_LABELS } from "./ui";

/** Project-wide entity search (exact, lexical and semantic). */
export class EntitySearchModal extends SuggestModal<SearchHit> {
  constructor(app: App, private engine: Engine, private onChoose: (e: Entity) => void, placeholder = "Search symbols, sections, requirements, decisions…") {
    super(app);
    this.setPlaceholder(placeholder);
    this.limit = 30;
  }

  async getSuggestions(query: string): Promise<SearchHit[]> {
    if (!query.trim()) return [];
    return this.engine.query.search(query, { limit: 30 });
  }

  renderSuggestion(h: SearchHit, el: HTMLElement): void {
    el.addClass("psl-suggestion");
    const top = el.createDiv();
    top.createSpan({ cls: "psl-suggestion-name", text: h.entity.name });
    top.createSpan({ cls: "psl-badge psl-kind", text: KIND_LABELS[h.entity.kind] });
    top.createSpan({ cls: "psl-muted", text: ` ${h.matchedBy.join(" + ")}` });
    el.createDiv({ cls: "psl-muted", text: locationLabel(h.entity) });
  }

  onChooseSuggestion(h: SearchHit): void {
    this.onChoose(h.entity);
  }
}

export class PromptModal extends Modal {
  private value = "";
  constructor(app: App, private title: string, private placeholder: string, private onSubmit: (v: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.title);
    const input = this.contentEl.createEl("textarea", { cls: "psl-prompt", attr: { placeholder: this.placeholder, rows: "3" } });
    input.addEventListener("input", () => (this.value = input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    new Setting(this.contentEl).addButton((b) => b.setButtonText("Copy context").setCta().onClick(() => this.submit()));
    window.setTimeout(() => input.focus(), 0);
  }

  private submit(): void {
    if (!this.value.trim()) return;
    this.close();
    this.onSubmit(this.value.trim());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Create an explicit relationship. Stored in plugin data; your files are not modified. */
export class AddRelationModal extends Modal {
  private target: Entity | null = null;
  private type: RelationType = "related-to";
  private note = "";

  constructor(app: App, private engine: Engine, private source: Entity, private onDone: () => void) {
    super(app);
    this.type = defaultType(source);
  }

  onOpen(): void {
    this.setTitle("Add relationship");
    const { contentEl } = this;
    contentEl.createDiv({ cls: "psl-muted", text: "Saved in the plugin's data. Your notes and source files are not changed. To keep the link in a file instead, add frontmatter (implemented-by: [[Note]]) or a code comment tag (@implements REQ-1)." });
    new Setting(contentEl).setName("From").setDesc(`${this.source.name} (${KIND_LABELS[this.source.kind]})`);
    const targetSetting = new Setting(contentEl).setName("To").setDesc("Not chosen");
    targetSetting.addButton((b) =>
      b.setButtonText("Choose…").onClick(() =>
        new EntitySearchModal(this.app, this.engine, (e) => {
          this.target = e;
          targetSetting.setDesc(`${e.name} (${KIND_LABELS[e.kind]}) · ${locationLabel(e)}`);
        }).open(),
      ),
    );
    new Setting(contentEl).setName("Relationship").addDropdown((d) => {
      for (const t of RELATION_TYPES) if (t !== "contains") d.addOption(t, t);
      d.setValue(this.type).onChange((v) => (this.type = v as RelationType));
    });
    new Setting(contentEl).setName("Note").addText((t) => t.setPlaceholder("Why are these related?").onChange((v) => (this.note = v)));
    new Setting(contentEl).addButton((b) =>
      b.setButtonText("Add").setCta().onClick(async () => {
        if (!this.target) return;
        this.engine.review.addExplicit(this.source.id, this.target.id, this.type, this.note || undefined);
        await this.engine.persistUserData();
        this.close();
        this.onDone();
      }),
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

function defaultType(e: Entity): RelationType {
  if (e.kind === "requirement") return "implemented-by";
  if (e.kind === "decision") return "constrains";
  if (e.kind === "test" || e.kind === "test-suite") return "verifies";
  if (e.kind === "research") return "related-to";
  return "related-to";
}

/** Project health: untested requirements, undocumented code, possibly stale docs, decision conflicts, broken references. */
export class HealthModal extends Modal {
  constructor(app: App, private engine: Engine, private onSelect: (id: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Project health");
    this.modalEl.addClass("psl-health-modal");
    const g = this.engine.query.gaps();
    const { contentEl } = this;
    contentEl.createDiv({ cls: "psl-muted", text: "Computed from established and confirmed relationships only. Unreviewed suggestions are not counted." });
    const section = (title: string, help: string, items: { label: string; sub?: string; id?: string }[]) => {
      const d = contentEl.createEl("details", { cls: "psl-health-section" });
      d.open = items.length > 0 && items.length <= 15;
      d.createEl("summary", { text: `${title} (${items.length})` });
      d.createDiv({ cls: "psl-muted", text: help });
      for (const it of items.slice(0, 200)) {
        const row = d.createDiv({ cls: "psl-rel-row" });
        if (it.id) {
          const a = row.createEl("a", { text: it.label, href: "#" });
          a.addEventListener("click", (e) => {
            e.preventDefault();
            this.close();
            this.onSelect(it.id!);
          });
        } else row.createSpan({ text: it.label });
        if (it.sub) row.createSpan({ cls: "psl-muted", text: ` ${it.sub}` });
      }
      if (items.length > 200) d.createDiv({ cls: "psl-muted", text: `…and ${items.length - 200} more` });
    };
    section("Requirements without tests", "No test verifies or references the requirement, and no test exercises the code that implements it.",
      g.requirementsWithoutTests.map((x) => ({ label: x.requirement.name, sub: x.implementedBy.length ? `implemented by ${x.implementedBy.map((i) => i.name).join(", ")}` : "no implementation linked", id: x.requirement.id })));
    section("Requirements without implementation", "No code is linked by an explicit relation or a literal identifier reference.",
      g.requirementsWithoutImplementation.map((e) => ({ label: e.name, sub: locationLabel(e), id: e.id })));
    section("Undocumented code", "Exported functions, classes and interfaces with no doc comment and no documentation pointing at them.",
      g.undocumentedCode.map((e) => ({ label: e.name, sub: locationLabel(e), id: e.id })));
    section("Possibly outdated documentation", "Documentation linked to code that changed after the document was last edited (or after the link was confirmed). Changes are tracked from the first index onwards.",
      g.possiblyStaleDocs.map((x) => ({ label: `${x.doc.name} → ${x.code.name}`, sub: x.reason, id: x.doc.id })));
    section("Decisions to check against each other", "Accepted decisions that constrain the same thing, or (marked hypothesis) that are very similar in content.",
      g.decisionConflicts.map((x) => ({ label: `${x.a.name} ↔ ${x.b.name}`, sub: `${x.hypothesis ? "[hypothesis] " : ""}${x.reason}`, id: x.a.id })));
    section("Unresolved references", "Links, identifiers and explicit relations that point at nothing in the index.",
      g.unresolved.map((u) => ({ label: `${u.kind}: ${u.target}`, sub: `from ${this.engine.index.getEntity(u.from)?.name ?? u.from}${u.line ? ` line ${u.line}` : ""}`, id: u.from })));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
