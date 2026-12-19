import { TFile, type App, type EventRef } from "obsidian";
import type { PathFilter } from "../core/glob";
import { readGitRevision } from "../core/connectors/git";
import type { Connector, Disposable, FileInfo, SourceConfig } from "../core/connectors/types";
import { languageOf } from "../core/connectors/types";

/** Exposes the current vault as a source, read through Obsidian's API (works on desktop and mobile). */
export class VaultConnector implements Connector {
  constructor(readonly config: SourceConfig, private readonly app: App, private readonly maxFileBytes: number) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  private accepts(file: TFile, filter: PathFilter): boolean {
    if (file.path.startsWith(this.app.vault.configDir + "/")) return false;
    if (file.stat.size > this.maxFileBytes) return false;
    return !!languageOf(file.path) && filter.accepts(file.path);
  }

  async listFiles(filter: PathFilter): Promise<FileInfo[]> {
    return this.app.vault
      .getFiles()
      .filter((f) => this.accepts(f, filter))
      .map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }));
  }

  async stat(path: string): Promise<FileInfo | null> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile) || !languageOf(path) || f.stat.size > this.maxFileBytes) return null;
    return { path: f.path, mtime: f.stat.mtime, size: f.stat.size };
  }

  async readFile(path: string): Promise<string> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) throw new Error(`Not a file: ${path}`);
    return this.app.vault.cachedRead(f);
  }

  getRevision(): Promise<string | undefined> {
    // A vault may itself be a git working tree (e.g. synced with Obsidian Git).
    return readGitRevision(async (rel) => {
      try {
        return (await this.app.vault.adapter.exists(rel)) ? await this.app.vault.adapter.read(rel) : null;
      } catch {
        return null;
      }
    });
  }

  watch(onChange: (paths: string[]) => void): Disposable {
    const refs: EventRef[] = [
      this.app.vault.on("modify", (f) => f instanceof TFile && onChange([f.path])),
      this.app.vault.on("create", (f) => f instanceof TFile && onChange([f.path])),
      this.app.vault.on("delete", (f) => onChange([f.path])),
      this.app.vault.on("rename", (f, old) => onChange([f.path, old])),
    ];
    return { dispose: () => refs.forEach((r) => this.app.vault.offref(r)) };
  }

  absolutePath(path: string): string | undefined {
    const adapter = this.app.vault.adapter as unknown as { getFullPath?: (p: string) => string };
    return adapter.getFullPath ? adapter.getFullPath(path) : undefined;
  }
}
