import { ConfigParser } from "./config";
import { MarkdownParser } from "./markdown";
import type { LanguageParser } from "./types";
import { TypeScriptParser } from "./typescript";

/** Ordered parser lookup. Register additional languages (e.g. a Tree-sitter parser) with `register`. */
export class ParserRegistry {
  private parsers: LanguageParser[] = [];

  register(parser: LanguageParser): this {
    this.parsers.unshift(parser);
    return this;
  }

  find(path: string): LanguageParser | undefined {
    return this.parsers.find((p) => p.canParse(path));
  }

  static withDefaults(): ParserRegistry {
    return new ParserRegistry().register(new ConfigParser()).register(new MarkdownParser()).register(new TypeScriptParser());
  }
}
