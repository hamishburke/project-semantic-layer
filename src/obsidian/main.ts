import { MarkdownView, Notice, Plugin, TFile, type Editor, type WorkspaceLeaf } from "obsidian";
import type { Entity } from "../core/model";
import { createApi, type ProjectSemanticLayerApi } from "./api";
import { copyBundle } from "./details";
import { Engine, VAULT_SOURCE_ID } from "./engine";
import { AddRelationModal, EntitySearchModal, HealthModal, PromptModal } from "./modals";
import { openEntity } from "./navigation";
import { mergeSettings, type PluginData, type PSLSettings } from "./settings";
import { PSLSettingTab } from "./settings-tab";
import { ENTITY_VIEW_TYPE, EntityView } from "./views/entity-view";
import { GRAPH_VIEW_TYPE, ProjectGraphView } from "./views/graph-view";
import { REVIEW_VIEW_TYPE, ReviewView } from "./views/review-view";

export default class ProjectSemanticLayerPlugin extends Plugin {
  settings!: PSLSettings;
  engine!: Engine;
  api!: ProjectSemanticLayerApi;
  private data!: PluginData;
  private statusEl: HTMLElement | null = null;

  async onload(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<PluginData>;
    this.data = { settings: mergeSettings(saved.settings), user: saved.user ?? { explicit: [], reviews: {} } };
    this.settings = this.data.settings;
    const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.engine = new Engine(this.app, this.settings, this.data.user, dir, () => this.saveData(this.data));
    this.api = createApi(this.engine);

    const host = {
      engine: this.engine,
      editorUrl: () => this.settings.externalEditorUrl,
      nodeBudget: () => this.settings.graphNodeBudget,
      focusInGraph: (id: string) => void this.focusInGraph(id),
    };
    this.registerView(GRAPH_VIEW_TYPE, (leaf) => new ProjectGraphView(leaf, host));
    this.registerView(REVIEW_VIEW_TYPE, (leaf) => new ReviewView(leaf, host));
    this.registerView(ENTITY_VIEW_TYPE, (leaf) => new EntityView(leaf, host));
    this.addSettingTab(new PSLSettingTab(this.app, this));
    this.addRibbonIcon("network", "Open project graph", () => void this.activateView(GRAPH_VIEW_TYPE, "tab"));

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("psl-statusbar");
    this.statusEl.addEventListener("click", () => void this.activateView(GRAPH_VIEW_TYPE, "tab"));
    this.register(this.engine.onChange(() => this.updateStatusBar()));

    this.registerCommands();
    this.registerMenus();

    this.app.workspace.onLayoutReady(async () => {
      await this.engine.load();
      this.engine.startWatching();
      // Incremental catch-up for changes made while Obsidian was closed.
      void this.engine.runIndex({ silent: true });
    });
  }

  async onunload(): Promise<void> {
    await this.engine?.dispose();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.data);
    this.engine.updateSettings(this.settings);
  }

  private updateStatusBar(): void {
    if (!this.statusEl) return;
    const s = this.engine.status;
    const progress = s.total ? ` ${s.done ?? 0}/${s.total}` : "";
    this.statusEl.setText(s.phase === "idle" ? `PSL: ${s.message}` : `PSL: ${s.phase}${progress}`);
    this.statusEl.setAttribute("aria-label", s.lastError ? `${s.message}\n${s.lastError}` : s.message);
    this.statusEl.toggleClass("psl-error", !!s.lastError || s.phase === "error");
  }

  // ---- views ------------------------------------------------------------------------------------------

  async activateView(type: string, where: "tab" | "right"): Promise<WorkspaceLeaf> {
    const existing = this.app.workspace.getLeavesOfType(type)[0];
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      return existing;
    }
    const leaf = where === "right" ? this.app.workspace.getRightLeaf(false)! : this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type, active: true });
    await this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  async focusInGraph(id: string): Promise<void> {
    const leaf = await this.activateView(GRAPH_VIEW_TYPE, "tab");
    const view = leaf.view;
    if (view instanceof ProjectGraphView) view.focusEntity(id);
  }

  private entityAtEditor(editor: Editor, view: MarkdownView | { file: TFile | null }): Entity | undefined {
    const file = view.file;
    if (!file) return undefined;
    return this.engine.query.entityAt(VAULT_SOURCE_ID, file.path, editor.getCursor().line + 1) ?? this.engine.index.getEntity(`${VAULT_SOURCE_ID}:${file.path}`);
  }

  private fileEntity(file: TFile): Entity | undefined {
    return this.engine.index.getEntity(`${VAULT_SOURCE_ID}:${file.path}`);
  }

  // ---- commands -------------------------------------------------------------------------------------------

  private registerCommands(): void {
    this.addCommand({ id: "open-graph", name: "Open project graph", callback: () => void this.activateView(GRAPH_VIEW_TYPE, "tab") });
    this.addCommand({ id: "open-review", name: "Review suggested relationships", callback: () => void this.activateView(REVIEW_VIEW_TYPE, "tab") });
    this.addCommand({ id: "open-entity-panel", name: "Open entity panel", callback: () => void this.activateView(ENTITY_VIEW_TYPE, "right") });
    this.addCommand({ id: "update-index", name: "Update index", callback: () => void this.engine.runIndex() });
    this.addCommand({ id: "rebuild-index", name: "Rebuild index from scratch", callback: () => void this.engine.runIndex({ rebuild: true }) });
    this.addCommand({
      id: "cancel",
      name: "Cancel the running operation",
      checkCallback: (checking) => {
        if (!this.engine.busy) return false;
        if (!checking) this.engine.cancel();
        return true;
      },
    });
    this.addCommand({ id: "compute-embeddings", name: "Compute embeddings", callback: () => void this.engine.runEmbeddings() });
    this.addCommand({
      id: "find-suggestions",
      name: "Find suggested relationships",
      callback: () => {
        const n = this.engine.suggest();
        if (n) new Notice(`${n} suggestions to review.`);
      },
    });
    this.addCommand({ id: "search", name: "Search project entities", callback: () => new EntitySearchModal(this.app, this.engine, (e) => void this.focusInGraph(e.id)).open() });
    this.addCommand({
      id: "open-entity-source",
      name: "Search and open source",
      callback: () => new EntitySearchModal(this.app, this.engine, (e) => void openEntity(this.app, this.engine, e, this.settings.externalEditorUrl)).open(),
    });
    this.addCommand({
      id: "show-at-cursor",
      name: "Show entity at cursor in graph",
      editorCheckCallback: (checking, editor, view) => {
        const e = this.entityAtEditor(editor, view);
        if (!e) return false;
        if (!checking) void this.focusInGraph(e.id);
        return true;
      },
    });
    this.addCommand({
      id: "copy-bundle-cursor",
      name: "Copy context bundle for entity at cursor",
      editorCheckCallback: (checking, editor, view) => {
        const e = this.entityAtEditor(editor, view);
        if (!e) return false;
        if (!checking) void copyBundle(this.engine, [e.id]);
        return true;
      },
    });
    this.addCommand({
      id: "copy-bundle-task",
      name: "Copy context bundle for a task…",
      callback: () => new PromptModal(this.app, "Context for a task", "Describe the task, e.g. “Modify the session management implementation”", (q) => void copyBundle(this.engine, [], q)).open(),
    });
    this.addCommand({
      id: "add-relationship",
      name: "Add relationship from entity at cursor",
      editorCheckCallback: (checking, editor, view) => {
        const e = this.entityAtEditor(editor, view);
        if (!e) return false;
        if (!checking) new AddRelationModal(this.app, this.engine, e, () => {}).open();
        return true;
      },
    });
    this.addCommand({ id: "health-report", name: "Show project health report", callback: () => new HealthModal(this.app, this.engine, (id) => void this.focusInGraph(id)).open() });
    this.addCommand({
      id: "test-provider",
      name: "Test embedding provider connection",
      callback: async () => {
        try {
          const p = this.engine.createProvider();
          if (!p) return new Notice("Embeddings are turned off.");
          new Notice((await p.check()).message, 8000);
        } catch (e) {
          new Notice((e as Error).message, 8000);
        }
      },
    });
  }

  private registerMenus(): void {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile)) return;
        const e = this.fileEntity(file);
        if (!e) return;
        menu.addItem((i) => i.setTitle("Show in project graph").setIcon("network").onClick(() => void this.focusInGraph(e.id)));
        menu.addItem((i) => i.setTitle("Copy project context bundle").setIcon("clipboard-copy").onClick(() => void copyBundle(this.engine, [e.id])));
      }),
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, view) => {
        const e = this.entityAtEditor(editor, view);
        if (!e) return;
        menu.addItem((i) => i.setTitle(`Show “${e.name}” in project graph`).setIcon("network").onClick(() => void this.focusInGraph(e.id)));
        menu.addItem((i) => i.setTitle("Copy project context bundle").setIcon("clipboard-copy").onClick(() => void copyBundle(this.engine, [e.id])));
        menu.addItem((i) => i.setTitle("Add project relationship…").setIcon("link").onClick(() => new AddRelationModal(this.app, this.engine, e, () => {}).open()));
      }),
    );
  }
}
