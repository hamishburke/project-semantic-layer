/**
 * Project Semantic Layer command line: the same core the plugin uses, without Obsidian.
 * Useful for agents, CI and evaluation.
 *
 *   node dist/psl.cjs index <repo>
 *   node dist/psl.cjs search <repo> "<query>" [--embed <spec>] [--domain code|prose]
 *   node dist/psl.cjs bundle <repo> "<query>" [--embed <spec>] [--json]
 *   node dist/psl.cjs impact <repo> <entity-or-symbol>
 *   node dist/psl.cjs gaps <repo>
 *   node dist/psl.cjs suggest <repo> [--embed <spec>] [--min 0.5]
 *   node dist/psl.cjs eval <repo> <cases.json> [--embed <spec>]
 *
 * <spec>: "lexical" (default), "ollama:<model>[@http://127.0.0.1:11434]",
 *         "openai:<model>@<endpoint>" (endpoint must be loopback unless --allow-remote).
 */
import * as fs from "fs";
import * as path from "path";
import { LocalRepoConnector } from "../core/connectors/node-repo";
import { LexicalHashProvider } from "../core/embeddings/lexical";
import type { EmbeddingProvider, HttpClient } from "../core/embeddings/provider";
import { OllamaProvider, OpenAICompatibleProvider } from "../core/embeddings/remote";
import { EmbeddingService } from "../core/embeddings/service";
import { DEFAULT_EXCLUDES } from "../core/glob";
import { Indexer } from "../core/index/indexer";
import { ProjectIndex } from "../core/index/store";
import { DEFAULT_ID_PREFIX_KINDS } from "../core/parsers/classify";
import { ParserRegistry } from "../core/parsers/registry";
import { DEFAULT_ID_PATTERN_SOURCES } from "../core/parsers/types";
import { buildContextBundle, bundleToMarkdown } from "../core/query/bundle";
import { ProjectQueryService } from "../core/query/service";
import { generateSuggestions } from "../core/semantic/suggest";
import { runEvaluation, type EvalCase } from "./evaluate";

const http: HttpClient = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON error body
  }
  return { status: res.status, json, text };
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

export function providerFromSpec(spec: string | undefined, allowRemote: boolean): EmbeddingProvider {
  if (!spec || spec === "lexical") return new LexicalHashProvider();
  const [kind, rest] = [spec.slice(0, spec.indexOf(":")), spec.slice(spec.indexOf(":") + 1)];
  const [model, endpoint] = rest.split("@");
  if (kind === "ollama") return new OllamaProvider({ endpoint: endpoint ?? "http://127.0.0.1:11434", model, remoteConsent: allowRemote }, http);
  if (kind === "openai") return new OpenAICompatibleProvider({ endpoint: endpoint ?? "http://127.0.0.1:8089/v1", model, remoteConsent: allowRemote, apiKey: process.env.PSL_API_KEY }, http);
  throw new Error(`Unknown provider spec ${spec}`);
}

async function load(repo: string) {
  const root = path.resolve(repo);
  const connector = new LocalRepoConnector({ id: "repo", name: path.basename(root), kind: "local-repo", root, enabled: true, include: [], exclude: [] }, fs as never, path);
  const index = new ProjectIndex();
  const indexer = new Indexer(index, ParserRegistry.withDefaults(), { globalExclude: DEFAULT_EXCLUDES, idPatterns: DEFAULT_ID_PATTERN_SOURCES, idPrefixKinds: DEFAULT_ID_PREFIX_KINDS, sliceMs: 1e9 });
  const result = await indexer.run([connector]);
  return { index, indexer, result };
}

async function withEmbeddings(index: ProjectIndex, args: string[]) {
  const provider = providerFromSpec(flag(args, "embed"), args.includes("--allow-remote"));
  if (provider instanceof OllamaProvider) await provider.resolveVersion();
  const svc = new EmbeddingService(provider, { batchSize: 16 });
  const r = await svc.sync(index, { onProgress: (d, t) => process.stderr.write(`\rembedding ${d}/${t}`) });
  process.stderr.write(`\rembedded ${r.embedded} entities in ${r.space} (${r.durationMs} ms)\n`);
  return svc;
}

async function main() {
  const [cmd, repo, ...rest] = process.argv.slice(2);
  if (!cmd || !repo) {
    console.error("usage: psl <index|search|bundle|impact|gaps|suggest|eval> <repo> [...]");
    process.exit(2);
  }
  const { index, result } = await load(repo);
  const stats = index.stats();
  process.stderr.write(`indexed ${result.parsed} files, ${stats.entities} entities, ${stats.relations} relations in ${result.durationMs} ms\n`);
  const q = new ProjectQueryService(index);
  switch (cmd) {
    case "index":
      console.log(JSON.stringify({ stats, failed: result.failed, unresolved: index.unresolved.length }, null, 2));
      break;
    case "search": {
      q.embeddings = await withEmbeddings(index, rest);
      const domain = flag(rest, "domain") as "code" | "prose" | undefined;
      for (const h of await q.search(rest[0], { limit: 10, domain })) console.log(`${h.score.toFixed(4)}  ${h.matchedBy.join("+").padEnd(16)} ${h.entity.kind.padEnd(12)} ${h.entity.id}`);
      break;
    }
    case "bundle": {
      q.embeddings = await withEmbeddings(index, rest);
      const b = await buildContextBundle(q, { query: rest[0] });
      console.log(rest.includes("--json") ? JSON.stringify(b, null, 2) : bundleToMarkdown(b));
      break;
    }
    case "impact": {
      const target = q.lookup(rest[0])[0];
      if (!target) throw new Error(`No entity matches ${rest[0]}`);
      for (const i of q.impact(target.id)) console.log(`${i.distance}  ${i.role.padEnd(13)} ${i.entity.id}  via ${i.path.map((r) => r.type).join(" > ")}`);
      break;
    }
    case "gaps": {
      const g = q.gaps();
      console.log(JSON.stringify({
        requirementsWithoutTests: g.requirementsWithoutTests.map((x) => x.requirement.id),
        requirementsWithoutImplementation: g.requirementsWithoutImplementation.map((x) => x.id),
        undocumentedCode: g.undocumentedCode.map((x) => x.id),
        possiblyStaleDocs: g.possiblyStaleDocs.map((x) => `${x.doc.id} -> ${x.code.id}: ${x.reason}`),
        decisionConflicts: g.decisionConflicts.map((x) => `${x.a.id} <> ${x.b.id}: ${x.reason}`),
        unresolved: g.unresolved.slice(0, 50),
      }, null, 2));
      break;
    }
    case "suggest": {
      const svc = await withEmbeddings(index, rest);
      const min = Number(flag(rest, "min") ?? (svc.provider.info.nature === "lexical" ? 0.3 : 0.5));
      for (const s of generateSuggestions(index, svc.space!, { minScore: min, origin: svc.provider.info.nature === "lexical" ? "lexical" : "semantic" }).slice(0, 40)) {
        console.log(`${(s.confidence ?? 0).toFixed(3)}  ${s.source}  -${s.type}->  ${s.target}`);
      }
      break;
    }
    case "eval": {
      const cases = JSON.parse(fs.readFileSync(rest[0], "utf8")) as EvalCase[];
      const svc = await withEmbeddings(index, rest);
      q.embeddings = svc;
      const report = await runEvaluation(q, cases);
      console.log(JSON.stringify(report, null, 2));
      break;
    }
    default:
      throw new Error(`Unknown command ${cmd}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
