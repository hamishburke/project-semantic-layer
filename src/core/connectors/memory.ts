import type { PathFilter } from "../glob";
import type { Connector, FileInfo, SourceConfig } from "./types";
import { languageOf } from "./types";

/** In-memory connector for tests and programmatic use. */
export class MemoryConnector implements Connector {
  private files = new Map<string, { text: string; mtime: number }>();
  revision: string | undefined;

  constructor(readonly config: SourceConfig, files: Record<string, string> = {}) {
    for (const [p, t] of Object.entries(files)) this.set(p, t);
  }

  set(path: string, text: string, mtime = Date.now()): void {
    const prev = this.files.get(path);
    this.files.set(path, { text, mtime: prev && prev.mtime >= mtime ? prev.mtime + 1 : mtime });
  }

  delete(path: string): void {
    this.files.delete(path);
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async listFiles(filter: PathFilter): Promise<FileInfo[]> {
    const out: FileInfo[] = [];
    for (const [path, f] of this.files) {
      if (!languageOf(path) || !filter.accepts(path)) continue;
      out.push({ path, mtime: f.mtime, size: f.text.length });
    }
    return out;
  }

  async stat(path: string): Promise<FileInfo | null> {
    const f = this.files.get(path);
    return f && languageOf(path) ? { path, mtime: f.mtime, size: f.text.length } : null;
  }

  async readFile(path: string): Promise<string> {
    const f = this.files.get(path);
    if (!f) throw new Error(`No such file: ${path}`);
    return f.text;
  }

  async getRevision(): Promise<string | undefined> {
    return this.revision;
  }

  absolutePath(path: string): string {
    return `memory://${this.config.id}/${path}`;
  }
}
