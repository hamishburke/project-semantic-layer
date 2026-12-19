import type { EntityKind, ParseResult } from "../model";

export interface ParseContext {
  sourceId: string;
  path: string;
  text: string;
  revision?: string;
  now: number;
  /** Identifier patterns such as REQ-001, ADR-12. Must be global regexes. */
  idPatterns: RegExp[];
  idPrefixKinds: Record<string, EntityKind>;
  /** Max characters of content kept per entity. */
  maxEntityChars: number;
}

export interface LanguageParser {
  readonly id: string;
  canParse(path: string): boolean;
  parse(ctx: ParseContext): ParseResult;
}

export const DEFAULT_ID_PATTERN_SOURCES = ["\\b(?:REQ|FR|NFR|US|SPEC|ADR|RFC|DEC|RES)-\\d+\\b"];

export function compileIdPatterns(sources: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const s of sources) {
    try {
      out.push(new RegExp(s, "g"));
    } catch {
      // invalid user pattern: skip, surfaced in settings validation
    }
  }
  return out;
}

export function findIds(text: string, patterns: RegExp[]): { id: string; index: number }[] {
  const out: { id: string; index: number }[] = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      out.push({ id: m[0].toUpperCase(), index: m.index });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return out;
}

export function idPrefix(id: string): string {
  const m = /^([A-Za-z]+)/.exec(id);
  return m ? m[1].toUpperCase() : "";
}
