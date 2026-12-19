import type { EntityKind } from "../model";

const DOC_TYPE_ALIASES: Record<string, EntityKind> = {
  requirement: "requirement",
  requirements: "requirement",
  req: "requirement",
  spec: "requirement",
  specification: "requirement",
  "user-story": "requirement",
  story: "requirement",
  decision: "decision",
  adr: "decision",
  "architecture-decision": "decision",
  rfc: "decision",
  research: "research",
  paper: "research",
  reference: "research",
  finding: "research",
  concept: "concept",
  glossary: "concept",
  term: "concept",
  topic: "concept",
};

const DIR_HINTS: [RegExp, EntityKind][] = [
  [/(^|\/)(adrs?|decisions?|architecture[-_ ]decisions?|rfcs?)(\/|$)/i, "decision"],
  [/(^|\/)(requirements?|reqs|specs?|specifications|user[-_ ]stories|stories)(\/|$)/i, "requirement"],
  [/(^|\/)(research|papers|references|literature|findings)(\/|$)/i, "research"],
  [/(^|\/)(concepts?|glossary|domain|terms)(\/|$)/i, "concept"],
];

/**
 * Decide what a Markdown document represents. Explicit frontmatter wins, then the file name
 * (ADR-001-foo.md), then the folder. Returns "document" when nothing matches.
 */
export function classifyDocument(path: string, frontmatterType: string | undefined, idPrefixKinds: Record<string, EntityKind>): EntityKind {
  if (frontmatterType) {
    const k = DOC_TYPE_ALIASES[frontmatterType.trim().toLowerCase()];
    if (k) return k;
  }
  const file = path.slice(path.lastIndexOf("/") + 1);
  const prefix = /^([A-Za-z]+)[-_ ]?\d+/.exec(file);
  if (prefix) {
    const k = idPrefixKinds[prefix[1].toUpperCase()];
    if (k) return k;
  }
  for (const [re, kind] of DIR_HINTS) if (re.test(path)) return kind;
  return "document";
}

/** Map an identifier prefix to the entity kind it usually labels. Users can extend via settings. */
export const DEFAULT_ID_PREFIX_KINDS: Record<string, EntityKind> = {
  REQ: "requirement",
  FR: "requirement",
  NFR: "requirement",
  US: "requirement",
  SPEC: "requirement",
  ADR: "decision",
  RFC: "decision",
  DEC: "decision",
  RES: "research",
};

export function isTestPath(path: string): boolean {
  return /(^|\/)(__tests__|tests?|spec)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

export function isConfigPath(path: string): boolean {
  return /\.(json|ya?ml|toml)$/i.test(path) || /(^|\/)[^/]*\.config\.[cm]?[jt]s$/.test(path) || /(^|\/)\.[a-z]+rc(\.[a-z]+)?$/.test(path);
}

/** Frontmatter keys that declare explicit relationships, and the relation type they create. */
export const FRONTMATTER_RELATION_KEYS: Record<string, { type: import("../model").RelationType; reverse?: boolean }> = {
  implements: { type: "implemented-by", reverse: true },
  "implemented-by": { type: "implemented-by" },
  implemented_by: { type: "implemented-by" },
  verifies: { type: "verifies" },
  "verified-by": { type: "verifies", reverse: true },
  verified_by: { type: "verifies", reverse: true },
  tests: { type: "verifies" },
  constrains: { type: "constrains" },
  "constrained-by": { type: "constrains", reverse: true },
  "informed-by": { type: "informed-by" },
  informed_by: { type: "informed-by" },
  informs: { type: "informed-by", reverse: true },
  supersedes: { type: "supersedes" },
  "superseded-by": { type: "supersedes", reverse: true },
  superseded_by: { type: "supersedes", reverse: true },
  documents: { type: "documents" },
  describes: { type: "documents" },
  "related-to": { type: "related-to" },
  related: { type: "related-to" },
  see: { type: "related-to" },
};

/** Comment tags in code (`@implements REQ-1`). Compatible with the tags the Code Graph plugin uses. */
export const COMMENT_TAGS: Record<string, { type: import("../model").RelationType; reverse?: boolean }> = {
  implements: { type: "implemented-by", reverse: true },
  requirement: { type: "implemented-by", reverse: true },
  satisfies: { type: "implemented-by", reverse: true },
  verifies: { type: "verifies" },
  "tested-by": { type: "tests", reverse: true },
  testedby: { type: "tests", reverse: true },
  adr: { type: "constrains", reverse: true },
  decision: { type: "constrains", reverse: true },
  "informed-by": { type: "informed-by" },
  research: { type: "informed-by" },
  see: { type: "related-to" },
  "depends-on": { type: "related-to" },
  documents: { type: "documents", reverse: true },
  docs: { type: "documents", reverse: true },
};
