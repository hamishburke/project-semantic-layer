/**
 * Core data model. Plain data, JSON-serialisable, no Obsidian imports.
 *
 * The index is a derived representation: every Entity and every non-explicit
 * Relation can be rebuilt from the original sources.
 */

export type EntityId = string;

export type EntityKind =
  | "source" // a configured source root (vault, repository)
  | "directory"
  | "document" // a Markdown file
  | "section" // a heading-delimited part of a document
  | "code-file"
  | "config-file"
  | "module" // an external module referenced by imports (npm package, node builtin)
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "test-suite"
  | "test"
  | "requirement"
  | "decision"
  | "research"
  | "concept";

export const CODE_SYMBOL_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  "function", "method", "class", "interface", "type", "enum", "variable",
]);

export const KNOWLEDGE_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  "requirement", "decision", "research", "concept",
]);

export const PROSE_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  "document", "section", "requirement", "decision", "research", "concept",
]);

export const CODE_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  "code-file", "function", "method", "class", "interface", "type", "enum", "variable", "test-suite", "test",
]);

export interface LineRange {
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
}

export interface Entity {
  id: EntityId;
  kind: EntityKind;
  name: string;
  /** The configured source this entity came from. */
  sourceId: string;
  /** Path relative to the source root, forward slashes. Empty for the source entity itself. */
  path: string;
  range?: LineRange;
  /** Qualified symbol path for code (e.g. `SessionManager.refresh`) or heading path for sections. */
  symbol?: string;
  parentId?: EntityId;
  language?: string;
  /** Hash of the entity's own content; changes when its source text changes. */
  contentHash: string;
  /** Bounded copy of the content for previews, lexical search and embedding. The source remains authoritative. */
  text: string;
  /** True when `text` was cut short. */
  truncated?: boolean;
  /** Short signature or first line. */
  signature?: string;
  /** Doc comment / summary paragraph. */
  summary?: string;
  /** Identifiers this entity defines (e.g. REQ-012, ADR-003). */
  aliases?: string[];
  tags?: string[];
  metadata: Record<string, string | number | boolean | string[]>;
  /** When the content hash last changed (epoch ms). */
  updatedAt: number;
  /** Source revision (git commit) at the time of the last content change, when known. */
  revision?: string;
}

export type RelationType =
  | "contains"
  | "imports"
  | "calls"
  | "extends"
  | "implements"
  | "tests" // test exercises code
  | "links-to" // Markdown / wiki link
  | "references" // literal identifier reference (REQ-1, ADR-2) or comment tag
  | "mentions" // prose mentions a code symbol by name
  | "implemented-by" // requirement/spec -> code (explicit)
  | "verifies" // test -> requirement (explicit)
  | "constrains" // decision -> code/module (explicit)
  | "informed-by" // decision/code -> research (explicit)
  | "supersedes"
  | "documents" // doc -> code (explicit)
  | "related-to"; // generic; default type for semantic suggestions

export const RELATION_TYPES: RelationType[] = [
  "contains", "imports", "calls", "extends", "implements", "tests", "links-to", "references", "mentions",
  "implemented-by", "verifies", "constrains", "informed-by", "supersedes", "documents", "related-to",
];

export type RelationOrigin = "structural" | "explicit" | "lexical" | "semantic";

/**
 * established: deterministically derived from the sources (structural, literal reference).
 * suggested:   inferred hypothesis awaiting review. Never treated as fact.
 * confirmed:   asserted by a human (explicit relation, or an approved suggestion).
 * rejected:    a suggestion a human rejected; kept so it is not suggested again.
 */
export type RelationStatus = "established" | "suggested" | "confirmed" | "rejected";

export interface SourceLocation {
  sourceId: string;
  path: string;
  range?: LineRange;
}

export interface Evidence {
  kind: "source-span" | "similarity" | "shared-terms" | "frontmatter" | "comment-tag" | "user" | "resolution";
  description: string;
  location?: SourceLocation;
  /** Similarity score or other numeric support. */
  score?: number;
  /** Embedding space for similarity evidence. */
  space?: string;
  terms?: string[];
}

export interface Relation {
  id: string;
  source: EntityId;
  target: EntityId;
  type: RelationType;
  origin: RelationOrigin;
  status: RelationStatus;
  confidence?: number;
  evidence: Evidence[];
  createdAt: number;
  updatedAt: number;
  /** Revision of the source of each endpoint when the relation was created or last confirmed. */
  sourceRevision?: string;
  targetRevision?: string;
  /** Content hashes of the endpoints when the relation was created or confirmed; used for staleness. */
  sourceHash?: string;
  targetHash?: string;
  note?: string;
}

/**
 * A reference found while parsing that may point into another file.
 * Raw references are resolved into relations by the Resolver after all files are parsed,
 * so cross-file resolution never requires re-parsing.
 */
export interface RawRef {
  from: EntityId;
  kind:
    | "import" // spec = module specifier, names = imported bindings
    | "call" // name = callee expression (e.g. `foo`, `this.bar`, `ns.baz`)
    | "extends"
    | "implements"
    | "link" // spec = link target (wikilink or relative path), anchor = heading
    | "id-mention" // name = identifier like REQ-012
    | "symbol-mention" // name = code identifier written in prose (backticks)
    | "tag" // comment/frontmatter tag: relation = type, spec = target expression
    | "test-subject"; // name = identifier a test body refers to
  name?: string;
  spec?: string;
  anchor?: string;
  names?: { imported: string; local: string }[];
  relation?: RelationType;
  line?: number;
  /** Origin used if this ref resolves. */
  origin?: RelationOrigin;
}

export interface ParseResult {
  entities: Entity[];
  /** Relations fully determined within one file (contains, local calls). */
  relations: Relation[];
  refs: RawRef[];
  diagnostics: string[];
}

export interface IndexStats {
  sources: number;
  files: number;
  entities: number;
  relations: number;
  byKind: Partial<Record<EntityKind, number>>;
  byOrigin: Partial<Record<RelationOrigin, number>>;
  byStatus: Partial<Record<RelationStatus, number>>;
}
