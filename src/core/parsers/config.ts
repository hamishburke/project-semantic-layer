import { hashString } from "../hash";
import { fileEntityId } from "../ids";
import type { ParseResult } from "../model";
import type { LanguageParser, ParseContext } from "./types";
import { findIds } from "./types";

/** Configuration files are indexed as single entities so they can be linked, searched and cited. */
export class ConfigParser implements LanguageParser {
  readonly id = "config";

  canParse(path: string): boolean {
    return /\.(json|ya?ml|toml)$/i.test(path);
  }

  parse(ctx: ParseContext): ParseResult {
    const id = fileEntityId(ctx.sourceId, ctx.path);
    const lines = ctx.text.split(/\r?\n/);
    const text = ctx.text.slice(0, ctx.maxEntityChars);
    return {
      entities: [
        {
          id,
          kind: "config-file",
          name: ctx.path.slice(ctx.path.lastIndexOf("/") + 1),
          sourceId: ctx.sourceId,
          path: ctx.path,
          range: { startLine: 1, endLine: lines.length },
          language: ctx.path.slice(ctx.path.lastIndexOf(".") + 1).toLowerCase(),
          contentHash: hashString(ctx.text),
          text,
          truncated: ctx.text.length > text.length,
          metadata: { lines: lines.length },
          updatedAt: ctx.now,
          revision: ctx.revision,
        },
      ],
      relations: [],
      refs: findIds(ctx.text, ctx.idPatterns).map((f) => ({ from: id, kind: "id-mention" as const, name: f.id, origin: "lexical" as const })),
      diagnostics: [],
    };
  }
}
