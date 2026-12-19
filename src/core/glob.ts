import picomatch from "picomatch";

/** Compiled include/exclude matcher. Patterns use gitignore-like globs (`**`, `*`, `?`, braces). */
export class PathFilter {
  private readonly include: picomatch.Matcher | null;
  private readonly exclude: picomatch.Matcher | null;

  constructor(include: string[], exclude: string[]) {
    const opts = { dot: true, nocase: false };
    const inc = include.map((p) => p.trim()).filter(Boolean);
    const exc = exclude.map((p) => p.trim()).filter(Boolean).flatMap(expandDirPattern);
    this.include = inc.length ? picomatch(inc, opts) : null;
    this.exclude = exc.length ? picomatch(exc, opts) : null;
  }

  accepts(path: string): boolean {
    if (this.exclude && this.exclude(path)) return false;
    if (this.include && !this.include(path)) return false;
    return true;
  }

  /** Whether a directory should be descended into. Include patterns are not applied to directories. */
  acceptsDir(dir: string): boolean {
    if (!this.exclude) return true;
    return !this.exclude(dir) && !this.exclude(dir + "/");
  }
}

/** `node_modules` → matches the directory anywhere and everything under it. */
function expandDirPattern(p: string): string[] {
  if (/[*?{[]/.test(p) || p.includes("/")) {
    return p.endsWith("/") ? [p.slice(0, -1), p + "**"] : [p];
  }
  return [`**/${p}`, `**/${p}/**`];
}

export const DEFAULT_EXCLUDES = [
  "node_modules", ".git", ".obsidian", ".trash", "dist", "build", "out", "coverage", ".next", ".turbo",
  ".cache", "vendor", "target", "__pycache__", ".venv", "*.min.js", "*.map", "*.lock", "package-lock.json",
  "yarn.lock", "pnpm-lock.yaml", "*.d.ts",
];
