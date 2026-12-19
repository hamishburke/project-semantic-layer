import { App, Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import { isLoopbackUrl } from "../core/embeddings/provider";
import type { EntityKind } from "../core/model";
import { compileIdPatterns } from "../core/parsers/types";
import type ProjectSemanticLayerPlugin from "./main";
import { defaultThreshold, slugify, type ProviderKind } from "./settings";

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

export class PSLSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: ProjectSemanticLayerPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = async (reindex = false) => {
      await this.plugin.saveSettings();
      if (reindex) new Notice("Settings saved. Run “Update index” to apply them.");
    };

    // ---- privacy summary ------------------------------------------------------------------------
    const privacy = containerEl.createDiv({ cls: "psl-privacy" });
    privacy.createEl("strong", { text: "What leaves your device: " });
    const e = s.embedding;
    if (e.provider === "none" || e.provider === "lexical") privacy.appendText("nothing. Indexing and similarity run locally.");
    else if (isLoopbackUrl(e.endpoint)) privacy.appendText(`nothing leaves this machine. Entity text is sent to ${e.endpoint}, which is on this computer.`);
    else privacy.appendText(`entity text (code and notes, up to the per-entity limit) is sent to ${safeHost(e.endpoint)} for embedding${e.remoteConsent ? "." : " once you allow it below."}`);
    privacy.createDiv({ text: "The index is stored in this vault's plugin folder. No telemetry or analytics are collected.", cls: "psl-muted" });

    // ---- sources ------------------------------------------------------------------------------
    new Setting(containerEl).setName("Sources").setHeading();
    new Setting(containerEl)
      .setName("Index this vault")
      .setDesc("Markdown notes and any code files stored in the vault.")
      .addToggle((t) => t.setValue(s.indexVault).onChange(async (v) => {
        s.indexVault = v;
        await save(true);
      }));
    new Setting(containerEl)
      .setName("Vault folders to exclude")
      .setDesc("One glob per line, e.g. Archive/** or Templates.")
      .addTextArea((t) => t.setValue(s.vaultExclude.join("\n")).onChange(async (v) => {
        s.vaultExclude = lines(v);
        await save(true);
      }));

    if (Platform.isDesktopApp) {
      containerEl.createDiv({ cls: "setting-item-description psl-block", text: "Local repositories are read in place and never copied into the vault. Desktop only." });
      for (const repo of s.repositories) {
        const row = new Setting(containerEl).setName(repo.name).setDesc(`${repo.root} · id: ${repo.id}`);
        row.addToggle((t) => t.setValue(repo.enabled).setTooltip("Enabled").onChange(async (v) => {
          repo.enabled = v;
          await save(true);
        }));
        row.addExtraButton((b) => b.setIcon("trash").setTooltip("Remove").onClick(async () => {
          s.repositories = s.repositories.filter((r) => r !== repo);
          await save(true);
          this.display();
        }));
      }
      let newPath = "";
      let newName = "";
      new Setting(containerEl)
        .setName("Add a local repository")
        .setDesc("Absolute path to a folder (usually a git working copy).")
        .addText((t) => t.setPlaceholder("/path/to/repo").onChange((v) => (newPath = v.trim())))
        .addText((t) => t.setPlaceholder("Name (optional)").onChange((v) => (newName = v.trim())))
        .addButton((b) => b.setButtonText("Add").onClick(async () => {
          if (!newPath) return;
          const name = newName || newPath.split(/[\\/]/).filter(Boolean).pop() || "repo";
          let id = slugify(name);
          while (id === "vault" || s.repositories.some((r) => r.id === id)) id += "-2";
          s.repositories.push({ id, name, kind: "local-repo", root: newPath, enabled: true, include: [], exclude: [] });
          await save(true);
          this.display();
        }));
    } else {
      containerEl.createDiv({ cls: "setting-item-description psl-block", text: "External repositories can only be indexed on desktop. On mobile the plugin indexes this vault and shows the saved index." });
    }

    new Setting(containerEl)
      .setName("Exclude patterns")
      .setDesc("Applied to every source. Bare names (node_modules) match folders anywhere.")
      .addTextArea((t) => {
        t.inputEl.rows = 6;
        t.setValue(s.globalExclude.join("\n")).onChange(async (v) => {
          s.globalExclude = lines(v);
          await save(true);
        });
      });

    // ---- indexing -------------------------------------------------------------------------------
    new Setting(containerEl).setName("Indexing").setHeading();
    new Setting(containerEl)
      .setName("Update automatically")
      .setDesc("Re-index changed files as they change. External repositories rely on file watching where the system supports it, plus the periodic rescan.")
      .addToggle((t) => t.setValue(s.autoIndex).onChange(async (v) => {
        s.autoIndex = v;
        await save();
      }));
    new Setting(containerEl)
      .setName("Periodic rescan (minutes)")
      .setDesc("0 turns it off. Catches changes made while Obsidian was closed or missed by the watcher.")
      .addText((t) => t.setValue(String(s.rescanMinutes)).onChange(async (v) => {
        s.rescanMinutes = Math.max(0, Number(v) || 0);
        await save();
      }));
    new Setting(containerEl)
      .setName("Identifier patterns")
      .setDesc("Regular expressions for requirement, decision and similar identifiers. One per line. Mentions become references.")
      .addTextArea((t) => t.setValue(s.idPatterns.join("\n")).onChange(async (v) => {
        const pats = lines(v);
        if (compileIdPatterns(pats).length !== pats.length) {
          new Notice("One of the patterns is not a valid regular expression.");
          return;
        }
        s.idPatterns = pats;
        await save(true);
      }));
    new Setting(containerEl)
      .setName("Identifier prefixes")
      .setDesc("Which entity type each prefix labels, e.g. REQ=requirement, ADR=decision, RES=research.")
      .addTextArea((t) => t.setValue(Object.entries(s.idPrefixKinds).map(([k, v]) => `${k}=${v}`).join("\n")).onChange(async (v) => {
        const out: Record<string, EntityKind> = {};
        for (const l of lines(v)) {
          const [k, kind] = l.split("=").map((x) => x.trim());
          if (k && ["requirement", "decision", "research", "concept"].includes(kind)) out[k.toUpperCase()] = kind as EntityKind;
        }
        s.idPrefixKinds = out;
        await save(true);
      }));
    new Setting(containerEl)
      .setName("Maximum file size (KB)")
      .setDesc("Larger files are skipped.")
      .addText((t) => t.setValue(String(s.maxFileKb)).onChange(async (v) => {
        s.maxFileKb = Math.max(16, Number(v) || 512);
        await save(true);
      }));
    new Setting(containerEl)
      .setName("Maximum files per source")
      .addText((t) => t.setValue(String(s.maxFiles)).onChange(async (v) => {
        s.maxFiles = Math.max(100, Number(v) || 20000);
        await save(true);
      }));

    // ---- embeddings ------------------------------------------------------------------------------
    new Setting(containerEl).setName("Embeddings").setHeading();
    containerEl.createDiv({ cls: "setting-item-description psl-block", text: "Embeddings power similarity search and suggested relationships. The built-in model is lexical (shared vocabulary). For code-to-prose matching across different wording, run a local embedding model, for example Ollama with nomic-embed-text, or jina-embeddings-v2-base-code behind an OpenAI-compatible server. Changing the model starts a new vector space; vectors from different models are never compared." });
    new Setting(containerEl)
      .setName("Provider")
      .addDropdown((d) => d
        .addOptions({ none: "Off", lexical: "Built-in lexical (offline)", ollama: "Ollama", openai: "OpenAI-compatible endpoint" })
        .setValue(e.provider)
        .onChange(async (v) => {
          e.provider = v as ProviderKind;
          if (v === "ollama" && !e.endpoint.includes("11434")) e.endpoint = "http://127.0.0.1:11434";
          if (v === "openai" && e.endpoint.includes("11434")) e.endpoint = "http://127.0.0.1:1234/v1";
          s.suggestMinScore = defaultThreshold(e.provider);
          await save();
          this.display();
        }));
    if (e.provider === "ollama" || e.provider === "openai") {
      new Setting(containerEl).setName("Endpoint").setDesc(e.provider === "ollama" ? "Ollama base URL." : "Base URL ending in /v1 (LM Studio, llama.cpp, vLLM, a hosted API).").addText((t) => t.setValue(e.endpoint).onChange(async (v) => {
        e.endpoint = v.trim();
        await save();
      }));
      new Setting(containerEl).setName("Model").addText((t) => t.setValue(e.model).onChange(async (v) => {
        e.model = v.trim();
        await save();
      }));
      if (e.provider === "openai") {
        new Setting(containerEl).setName("API key").setDesc("Only needed for hosted APIs. Stored in this vault's plugin data in plain text.").addText((t) => {
          t.inputEl.type = "password";
          t.setValue(e.apiKey).onChange(async (v) => {
            e.apiKey = v.trim();
            await save();
          });
        });
      }
      new Setting(containerEl).setName("Query prefix").setDesc("Some models need one, e.g. nomic: “search_query: ”. Qwen3: “Instruct: Given a question, retrieve relevant code and documentation\\nQuery: ”.").addText((t) => t.setValue(e.queryPrefix).onChange(async (v) => {
        e.queryPrefix = v;
        await save();
      }));
      new Setting(containerEl).setName("Document prefix").setDesc("e.g. nomic: “search_document: ”.").addText((t) => t.setValue(e.documentPrefix).onChange(async (v) => {
        e.documentPrefix = v;
        await save();
      }));
      if (!isLoopbackUrl(e.endpoint)) {
        new Setting(containerEl)
          .setName("Allow sending content to this endpoint")
          .setDesc(`${safeHost(e.endpoint)} is not on this computer. When allowed, the text of indexed code and notes is sent there to compute embeddings.`)
          .addToggle((t) => t.setValue(e.remoteConsent).onChange(async (v) => {
            e.remoteConsent = v;
            await save();
            this.display();
          }));
      }
      new Setting(containerEl).setName("Test connection").addButton((b) => b.setButtonText("Test").onClick(async () => {
        try {
          const provider = this.plugin.engine.createProvider();
          if (!provider) return;
          const res = await provider.check();
          new Notice(res.message, 8000);
        } catch (err) {
          new Notice((err as Error).message, 8000);
        }
      }));
    }
    if (e.provider !== "none") {
      new Setting(containerEl).setName("Embed automatically after indexing").addToggle((t) => t.setValue(e.autoEmbed).onChange(async (v) => {
        e.autoEmbed = v;
        await save();
      }));
      new Setting(containerEl).setName("Batch size").setDesc("Entities per request.").addText((t) => t.setValue(String(e.batchSize)).onChange(async (v) => {
        e.batchSize = Math.min(256, Math.max(1, Number(v) || 16));
        await save();
      }));
      new Setting(containerEl).setName("Maximum entities per run").setDesc("Keeps a single run short; later runs continue where it stopped.").addText((t) => t.setValue(String(e.maxPerRun)).onChange(async (v) => {
        e.maxPerRun = Math.max(10, Number(v) || 5000);
        await save();
      }));

      new Setting(containerEl).setName("Suggestions").setHeading();
      new Setting(containerEl)
        .setName("Minimum similarity")
        .setDesc("Scores depend on the model; tune this per model. Higher means fewer, stronger suggestions.")
        .addSlider((sl) => sl.setLimits(0.1, 0.95, 0.01).setValue(s.suggestMinScore).onChange(async (v) => {
          s.suggestMinScore = v;
          await save();
        }));
      new Setting(containerEl).setName("Suggestions per entity").addText((t) => t.setValue(String(s.suggestPerEntity)).onChange(async (v) => {
        s.suggestPerEntity = Math.min(10, Math.max(1, Number(v) || 3));
        await save();
      }));
      new Setting(containerEl).setName("Find suggestions after embedding").addToggle((t) => t.setValue(s.autoSuggest).onChange(async (v) => {
        s.autoSuggest = v;
        await save();
      }));
    }

    // ---- navigation & graph -------------------------------------------------------------------------
    new Setting(containerEl).setName("Navigation and graph").setHeading();
    new Setting(containerEl)
      .setName("External editor link")
      .setDesc("How files outside the vault are opened. Placeholders: {path}, {line}. Leave empty to use the system default app.")
      .addText((t) => t.setValue(s.externalEditorUrl).onChange(async (v) => {
        s.externalEditorUrl = v.trim();
        await save();
      }));
    new Setting(containerEl)
      .setName("Graph node limit")
      .setDesc("The most connected nodes are shown when a view would exceed this.")
      .addText((t) => t.setValue(String(s.graphNodeBudget)).onChange(async (v) => {
        s.graphNodeBudget = Math.min(2000, Math.max(20, Number(v) || 300));
        await save();
      }));

    // ---- maintenance --------------------------------------------------------------------------
    new Setting(containerEl).setName("Maintenance").setHeading();
    new Setting(containerEl)
      .setName("Rebuild index")
      .setDesc("Deletes the derived index and vectors and rebuilds them from the sources. Your confirmed and rejected relationships are kept.")
      .addButton((b) => {
        b.setButtonText("Rebuild").onClick(() => void this.plugin.engine.runIndex({ rebuild: true }));
        b.buttonEl.addClass("mod-warning");
      });
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
