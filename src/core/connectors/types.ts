import type { PathFilter } from "../glob";

export type SourceKind = "vault" | "local-repo";

export interface SourceConfig {
  /** Stable, user-visible id used as the entity id prefix. Lowercase letters, digits and dashes. */
  id: string;
  name: string;
  kind: SourceKind;
  /** Absolute path for local repositories. Ignored for the vault. */
  root?: string;
  enabled: boolean;
  /** Extra include globs for this source (empty = everything supported). */
  include: string[];
  /** Extra exclude globs for this source, added to the global excludes. */
  exclude: string[];
}

export interface FileInfo {
  /** Path relative to the source root, forward slashes. */
  path: string;
  mtime: number;
  size: number;
}

export interface Disposable {
  dispose(): void;
}

/**
 * A connector exposes one source of project artefacts without copying it.
 * Implement this to add GitHub, PDFs, other vaults, etc.
 */
export interface Connector {
  readonly config: SourceConfig;
  /** Whether the source is reachable right now (e.g. repository path exists). */
  isAvailable(): Promise<boolean>;
  listFiles(filter: PathFilter, signal?: AbortSignalLike): Promise<FileInfo[]>;
  /** Metadata for one file, or null if it no longer exists or is unsupported. */
  stat(path: string): Promise<FileInfo | null>;
  readFile(path: string): Promise<string>;
  /** Current revision (e.g. git commit) if the source is versioned. */
  getRevision(): Promise<string | undefined>;
  /** Start watching for changes. Optional: sources without watching rely on rescans. */
  watch?(onChange: (paths: string[]) => void): Disposable | null;
  /** Absolute location for display and opening in external tools. */
  absolutePath(path: string): string | undefined;
}

/** Minimal cancellation contract so core code does not depend on DOM AbortSignal typing differences. */
export interface AbortSignalLike {
  readonly aborted: boolean;
}

export class CancelledError extends Error {
  constructor() {
    super("Operation cancelled");
    this.name = "CancelledError";
  }
}

export function throwIfCancelled(signal?: AbortSignalLike): void {
  if (signal?.aborted) throw new CancelledError();
}

/** Files the indexer knows how to parse. Anything else is skipped before reading. */
export const SUPPORTED_EXTENSIONS: Record<string, "markdown" | "typescript" | "javascript" | "config"> = {
  md: "markdown",
  markdown: "markdown",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "config",
  yaml: "config",
  yml: "config",
  toml: "config",
};

export function languageOf(path: string): "markdown" | "typescript" | "javascript" | "config" | undefined {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return undefined;
  return SUPPORTED_EXTENSIONS[path.slice(dot + 1).toLowerCase()];
}
