import { ItemView, MarkdownView, TFile, type WorkspaceLeaf } from "obsidian";
import { renderDetails } from "../details";
import type { Engine } from "../engine";
import { VAULT_SOURCE_ID } from "../engine";
import { AddRelationModal } from "../modals";

export const ENTITY_VIEW_TYPE = "psl-entity";

export interface EntityHost {
  engine: Engine;
  editorUrl(): string;
  focusInGraph(id: string): void;
}

/** Sidebar companion: shows the entity for the active note (or the section/symbol at the cursor). */
export class EntityView extends ItemView {
  private current: string | undefined;
  private pinned = false;
  private unsub: (() => void) | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly host: EntityHost) {
    super(leaf);
  }

  getViewType(): string {
    return ENTITY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Project entity";
  }

  getIcon(): string {
    return "box";
  }

  async onOpen(): Promise<void> {
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.followActive()));
    this.registerEvent(this.app.workspace.on("file-open", () => this.followActive()));
    this.unsub = this.host.engine.onChange(() => this.render());
    this.followActive();
  }

  async onClose(): Promise<void> {
    this.unsub?.();
  }

  show(id: string, pin = true): void {
    this.current = id;
    this.pinned = pin;
    this.render();
  }

  followActive(): void {
    if (this.pinned) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file ?? this.app.workspace.getActiveFile();
    if (!(file instanceof TFile)) return;
    const line = view?.editor ? view.editor.getCursor().line + 1 : undefined;
    const e = line ? this.host.engine.query.entityAt(VAULT_SOURCE_ID, file.path, line) : this.host.engine.index.getEntity(`${VAULT_SOURCE_ID}:${file.path}`);
    this.current = e?.id ?? `${VAULT_SOURCE_ID}:${file.path}`;
    this.render();
  }

  private render(): void {
    const engine = this.host.engine;
    const el = this.contentEl;
    el.empty();
    if (this.pinned) {
      const bar = el.createDiv({ cls: "psl-muted psl-pinned" });
      bar.setText("Pinned. ");
      const unpin = bar.createEl("a", { text: "Follow the active note", href: "#" });
      unpin.addEventListener("click", (e) => {
        e.preventDefault();
        this.pinned = false;
        this.followActive();
      });
    }
    const body = el.createDiv();
    renderDetails(body, {
      app: this.app,
      engine,
      editorUrl: this.host.editorUrl(),
      onSelect: (id) => this.show(id),
      onFocusInGraph: (id) => this.host.focusInGraph(id),
      onAddRelation: (e) => new AddRelationModal(this.app, engine, e, () => this.render()).open(),
    }, this.current ? engine.index.getEntity(this.current) : undefined);
  }
}
