import type { EntityKind, Relation, RelationType } from "../core/model";

export const KIND_LABELS: Record<EntityKind, string> = {
  source: "Source",
  directory: "Folder",
  document: "Document",
  section: "Section",
  "code-file": "Code file",
  "config-file": "Config file",
  module: "External module",
  function: "Function",
  method: "Method",
  class: "Class",
  interface: "Interface",
  type: "Type",
  enum: "Enum",
  variable: "Constant",
  "test-suite": "Test suite",
  test: "Test",
  requirement: "Requirement",
  decision: "Decision",
  research: "Research",
  concept: "Concept",
};

/** Kind → Obsidian palette variable, so colours follow the user's theme. */
export const KIND_COLOR_VAR: Record<EntityKind, string> = {
  source: "--interactive-accent",
  directory: "--text-faint",
  document: "--text-muted",
  section: "--text-muted",
  "code-file": "--color-blue",
  "config-file": "--text-faint",
  module: "--text-faint",
  function: "--color-cyan",
  method: "--color-cyan",
  class: "--color-purple",
  interface: "--color-purple",
  type: "--color-cyan",
  enum: "--color-cyan",
  variable: "--color-cyan",
  "test-suite": "--color-green",
  test: "--color-green",
  requirement: "--color-orange",
  decision: "--color-red",
  research: "--color-yellow",
  concept: "--color-pink",
};

export const KIND_GROUPS: { label: string; kinds: EntityKind[] }[] = [
  { label: "Code", kinds: ["code-file", "function", "method", "class", "interface", "type", "enum", "variable"] },
  { label: "Tests", kinds: ["test-suite", "test"] },
  { label: "Docs", kinds: ["document", "section"] },
  { label: "Requirements", kinds: ["requirement"] },
  { label: "Decisions", kinds: ["decision"] },
  { label: "Research", kinds: ["research"] },
  { label: "Concepts", kinds: ["concept"] },
  { label: "Other", kinds: ["config-file", "module"] },
];

const PHRASES: Record<RelationType, [string, string]> = {
  contains: ["Contains", "Part of"],
  imports: ["Imports", "Imported by"],
  calls: ["Calls", "Called by"],
  extends: ["Extends", "Extended by"],
  implements: ["Implements", "Implemented by"],
  tests: ["Tests", "Tested by"],
  "links-to": ["Links to", "Linked from"],
  references: ["References", "Referenced by"],
  mentions: ["Mentions", "Mentioned in"],
  "implemented-by": ["Implemented by", "Implements"],
  verifies: ["Verifies", "Verified by"],
  constrains: ["Constrains", "Constrained by"],
  "informed-by": ["Informed by", "Informs"],
  supersedes: ["Supersedes", "Superseded by"],
  documents: ["Documents", "Documented by"],
  "related-to": ["Related to", "Related to"],
};

export function relationPhrase(type: RelationType, outgoing: boolean): string {
  return PHRASES[type][outgoing ? 0 : 1];
}

export function cssVar(name: string, fallback = "#888"): string {
  const v = getComputedStyle(activeDocument.body).getPropertyValue(name).trim();
  return v || fallback;
}

export function badge(parent: HTMLElement, text: string, cls: string): HTMLElement {
  return parent.createSpan({ cls: `psl-badge ${cls}`, text });
}

export function statusBadge(parent: HTMLElement, r: Relation): void {
  const labels: Record<Relation["status"], string> = { established: "derived", confirmed: "confirmed", suggested: "suggestion", rejected: "rejected" };
  const el = badge(parent, labels[r.status], `psl-status-${r.status}`);
  el.setAttribute("aria-label", STATUS_HELP[r.status]);
}

export const STATUS_HELP: Record<Relation["status"], string> = {
  established: "Derived deterministically from the source (parsed structure or a literal reference).",
  confirmed: "Asserted by a person: written in a file (frontmatter, comment tag) or approved in review.",
  suggested: "A hypothesis from similarity. Not a fact until you confirm it.",
  rejected: "Rejected in review; hidden from the graph.",
};

export function originBadge(parent: HTMLElement, r: Relation): void {
  badge(parent, r.origin, `psl-origin-${r.origin}`);
}

/** Wrap words of `text` whose stem is in `terms` with <mark>, without innerHTML. */
export function renderHighlighted(parent: HTMLElement, text: string, terms: Set<string>, stemFn: (w: string) => string): void {
  const parts = text.split(/([A-Za-z][A-Za-z0-9_]*)/);
  for (const part of parts) {
    if (/^[A-Za-z]/.test(part)) {
      const sub = part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[ _]/);
      if (sub.some((w) => terms.has(stemFn(w)))) {
        parent.createEl("mark", { text: part });
        continue;
      }
    }
    parent.appendText(part);
  }
}
