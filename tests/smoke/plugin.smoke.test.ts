// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as path from "path";
import * as mock from "./obsidian-mock";


import { FIXTURE, readTree } from "../helpers";

describe("plugin smoke test (mock Obsidian, jsdom)", () => {
  let app: mock.App;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let plugin: any;

  beforeAll(async () => {
    mock.installDomHelpers();
    mock.exposeNodeRequire();
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} };
    // The vault holds the docs; the code lives in an external repository on disk.
    const tree = readTree(FIXTURE);
    const vaultFiles = Object.fromEntries(Object.entries(tree).filter(([p]) => p.endsWith(".md")));
    app = new mock.App(vaultFiles);
    mock.setCurrentApp(app);
    const { default: Plugin } = await import("../../src/obsidian/main");
    plugin = new Plugin(app as never, { id: "project-semantic-layer", dir: ".obsidian/plugins/project-semantic-layer", version: "0.1.0" } as never);
    await plugin.onload();
    plugin.settings.repositories.push({ id: "repo", name: "sample", kind: "local-repo", root: path.resolve(FIXTURE), enabled: true, include: ["src/**", "tests/**"], exclude: [] });
    await plugin.saveSettings();
    await app.workspace.fireLayoutReady();
    await vi.waitFor(() => expect(plugin.engine.busy).toBe(false), { timeout: 5000 });
    await plugin.engine.runIndex();
  });

  it("registers commands without the plugin id in their ids", () => {
    const ids = plugin.commands.map((c: { id: string }) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["open-graph", "open-review", "update-index", "compute-embeddings", "copy-bundle-task", "health-report"]));
    expect(ids.every((id: string) => !id.includes("project-semantic-layer"))).toBe(true);
  });

  it("indexes the vault and an external repository and links across them", () => {
    const e = plugin.engine;
    expect(e.index.getEntity("vault:docs/requirements.md#Requirements/REQ-001: Idle sessions expire")).toBeTruthy();
    expect(e.index.getEntity("repo:src/auth/session.ts#SessionManager")).toBeTruthy();
    const rels = [...e.index.relations()];
    // A comment tag in repo code resolves to a requirement section in the vault.
    expect(rels.some((r) => r.source.startsWith("vault:docs/requirements.md#") && r.target === "repo:src/auth/session.ts#SessionManager" && r.type === "implemented-by")).toBe(true);
    // Inline code in a vault note resolves to a symbol in the repo.
    expect(rels.some((r) => r.source.startsWith("vault:docs/architecture.md") && r.target === "repo:src/storage/store.ts#SessionStore")).toBe(true);
  });

  it("computes embeddings and suggestions with the default offline provider", () => {
    expect(plugin.engine.embeddings?.space?.size).toBeGreaterThan(10);
    expect(plugin.engine.embeddings.provider.info.local).toBe(true);
  });

  it("persists the index and vectors, and reloads them", async () => {
    await plugin.engine.save();
    const files = [...app.vault.adapter.files.keys()];
    expect(files).toEqual(expect.arrayContaining([".obsidian/plugins/project-semantic-layer/index/snapshot.json", ".obsidian/plugins/project-semantic-layer/index/vectors.bin"]));
    const before = plugin.engine.index.entityCount;
    plugin.engine.index.clear();
    await plugin.engine.load();
    expect(plugin.engine.index.entityCount).toBe(before);
  });

  it("re-indexes a changed vault note incrementally", async () => {
    app.vault.modify("docs/requirements.md", app.vault.getFiles().find((f) => f.path === "docs/requirements.md")!.content + "\n## REQ-004: Rate limiting\nLimit sign-in attempts.\n");
    await new Promise((r) => setTimeout(r, plugin.settings.debounceMs + 300));
    await vi.waitFor(() => expect(plugin.engine.busy).toBe(false));
    expect(plugin.engine.index.getEntity("vault:docs/requirements.md#Requirements/REQ-004: Rate limiting")).toBeTruthy();
    expect(plugin.engine.status.lastRun.parsed).toBe(1);
  });

  it("opens the graph view at every level and renders nodes", async () => {
    const leaf = await plugin.activateView("psl-project-graph", "tab");
    const view = leaf.view;
    for (const level of ["overview", "files", "symbols", "knowledge"]) {
      view.levelSelect.value = level;
      view.levelSelect.dispatchEvent(new Event("change"));
      expect(view.cy.nodes().length).toBeGreaterThan(0);
    }
    view.focusEntity("repo:src/auth/session.ts#isExpired");
    expect(view.cy.getElementById("repo:src/auth/session.ts#isExpired").nonempty()).toBe(true);
    expect(view.detailsEl.textContent).toContain("isExpired");
    expect(view.detailsEl.textContent).toContain("Tested by");
  });

  it("opens the review view and confirms a suggestion", async () => {
    const leaf = await plugin.activateView("psl-review", "tab");
    const pending = plugin.engine.review.pending().length;
    expect(pending).toBeGreaterThan(0);
    const confirm = [...leaf.view.contentEl.querySelectorAll("button")].find((b) => (b as HTMLElement).textContent === "Confirm") as HTMLButtonElement;
    confirm.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(plugin.engine.review.pending().length).toBe(pending - 1);
    expect(Object.keys(plugin.data.user.reviews).length).toBe(1);
  });

  it("renders the settings tab", () => {
    const tab = plugin.settingTabs[0];
    tab.display();
    expect(tab.containerEl.textContent).toContain("What leaves your device: nothing");
  });

  it("exposes the agent API", async () => {
    const md = await plugin.api.contextBundleMarkdown({ query: "idle session expiry" });
    expect(md).toContain("# Project context: idle session expiry");
    expect(plugin.api.lookup("REQ-001")[0].id).toContain("REQ-001");
    expect(plugin.api.impact("repo:src/auth/session.ts#isExpired").length).toBeGreaterThan(0);
  });
});
