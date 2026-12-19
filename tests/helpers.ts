import * as fs from "fs";
import * as path from "path";
import { MemoryConnector } from "../src/core/connectors/memory";
import type { SourceConfig } from "../src/core/connectors/types";
import { DEFAULT_EXCLUDES } from "../src/core/glob";
import { Indexer } from "../src/core/index/indexer";
import { ProjectIndex } from "../src/core/index/store";
import { DEFAULT_ID_PREFIX_KINDS } from "../src/core/parsers/classify";
import { ParserRegistry } from "../src/core/parsers/registry";
import { DEFAULT_ID_PATTERN_SOURCES } from "../src/core/parsers/types";

export const FIXTURE = path.join(__dirname, "fixtures", "sample-project");

export function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) walk(rel);
      else out[rel] = fs.readFileSync(path.join(root, rel), "utf8");
    }
  };
  walk("");
  return out;
}

export function sourceConfig(id = "repo"): SourceConfig {
  return { id, name: id, kind: "local-repo", enabled: true, include: [], exclude: [] };
}

export function makeIndexer(index = new ProjectIndex(), clock?: () => number): Indexer {
  return new Indexer(index, ParserRegistry.withDefaults(), {
    globalExclude: DEFAULT_EXCLUDES,
    idPatterns: DEFAULT_ID_PATTERN_SOURCES,
    idPrefixKinds: DEFAULT_ID_PREFIX_KINDS,
    sliceMs: 1000,
  }, clock);
}

export async function indexFixture() {
  const connector = new MemoryConnector(sourceConfig(), readTree(FIXTURE));
  const indexer = makeIndexer();
  const result = await indexer.run([connector]);
  return { connector, indexer, index: indexer.index, result };
}
