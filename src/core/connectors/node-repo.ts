import type { PathFilter } from "../glob";
import { readGitRevision } from "./git";
import type { AbortSignalLike, Connector, Disposable, FileInfo, SourceConfig } from "./types";
import { languageOf, throwIfCancelled } from "./types";

/** The subset of Node's `fs` and `path` we use; injected so core code never imports Node directly. */
export interface NodeFsLike {
  promises: {
    readdir(p: string, opts: { withFileTypes: true }): Promise<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }[]>;
    stat(p: string): Promise<{ mtimeMs: number; size: number; isDirectory(): boolean }>;
    readFile(p: string, enc: "utf8"): Promise<string>;
  };
  watch?(p: string, opts: { recursive: boolean }, cb: (event: string, file: string | null) => void): { close(): void; on?(ev: string, cb: (e: unknown) => void): void };
}

export interface NodePathLike {
  join(...p: string[]): string;
  sep: string;
}

/**
 * Reads a local repository in place. Symlinks are not followed (avoids cycles and escaping the root).
 */
export class LocalRepoConnector implements Connector {
  constructor(
    readonly config: SourceConfig,
    private readonly fs: NodeFsLike,
    private readonly path: NodePathLike,
    private readonly maxFileBytes = 512 * 1024,
  ) {}

  private get root(): string {
    if (!this.config.root) throw new Error(`Source ${this.config.id} has no root path`);
    return this.config.root;
  }

  private abs(rel: string): string {
    return this.path.join(this.root, ...rel.split("/"));
  }

  async isAvailable(): Promise<boolean> {
    try {
      return (await this.fs.promises.stat(this.root)).isDirectory();
    } catch {
      return false;
    }
  }

  async listFiles(filter: PathFilter, signal?: AbortSignalLike): Promise<FileInfo[]> {
    const out: FileInfo[] = [];
    const walk = async (dir: string): Promise<void> => {
      throwIfCancelled(signal);
      let entries;
      try {
        entries = await this.fs.promises.readdir(dir ? this.abs(dir) : this.root, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (filter.acceptsDir(rel)) await walk(rel);
        } else if (e.isFile()) {
          if (!languageOf(rel) || !filter.accepts(rel)) continue;
          try {
            const st = await this.fs.promises.stat(this.abs(rel));
            if (st.size > this.maxFileBytes) continue;
            out.push({ path: rel, mtime: st.mtimeMs, size: st.size });
          } catch {
            // vanished between readdir and stat
          }
        }
      }
    };
    await walk("");
    return out;
  }

  async stat(path: string): Promise<FileInfo | null> {
    if (!languageOf(path)) return null;
    try {
      const st = await this.fs.promises.stat(this.abs(path));
      if (st.isDirectory() || st.size > this.maxFileBytes) return null;
      return { path, mtime: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }

  readFile(path: string): Promise<string> {
    return this.fs.promises.readFile(this.abs(path), "utf8");
  }

  getRevision(): Promise<string | undefined> {
    return readGitRevision(async (rel) => {
      try {
        return await this.fs.promises.readFile(this.abs(rel), "utf8");
      } catch {
        return null;
      }
    });
  }

  watch(onChange: (paths: string[]) => void): Disposable | null {
    if (!this.fs.watch) return null;
    try {
      const watcher = this.fs.watch(this.root, { recursive: true }, (_event, file) => {
        if (!file) return;
        const rel = file.split(this.path.sep).join("/");
        if (rel.startsWith(".git/")) return;
        onChange([rel]);
      });
      watcher.on?.("error", () => watcher.close());
      return { dispose: () => watcher.close() };
    } catch {
      // Recursive watching unsupported on this platform; rely on periodic rescans.
      return null;
    }
  }

  absolutePath(path: string): string {
    return this.abs(path);
  }
}
