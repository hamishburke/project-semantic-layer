import { describe, expect, it } from "vitest";
import { LexicalHashProvider } from "../src/core/embeddings/lexical";
import { OllamaProvider, OpenAICompatibleProvider } from "../src/core/embeddings/remote";
import { EmbeddingService } from "../src/core/embeddings/service";
import { spaceKey } from "../src/core/embeddings/provider";
import type { HttpClient } from "../src/core/embeddings/provider";
import { VectorSpace } from "../src/core/embeddings/vector-store";
import { ReviewService } from "../src/core/semantic/review";
import { generateSuggestions, inferRelation } from "../src/core/semantic/suggest";
import { indexFixture } from "./helpers";

describe("VectorSpace", () => {
  it("upserts, removes, searches and round-trips", () => {
    const v = new VectorSpace("k", 2, 1);
    v.upsert("a", "h1", Float32Array.from([1, 0]));
    v.upsert("b", "h1", Float32Array.from([0, 1]));
    v.upsert("c", "h1", Float32Array.from([Math.SQRT1_2, Math.SQRT1_2]));
    expect(v.search(Float32Array.from([1, 0]), 2).map((h) => h.id)).toEqual(["a", "c"]);
    v.remove("a");
    expect(v.size).toBe(2);
    expect(v.search(Float32Array.from([1, 0]), 1)[0].id).toBe("c");
    const { header, data } = v.serialize();
    const back = VectorSpace.deserialize(header, data);
    expect(back.get("b")).toEqual(Float32Array.from([0, 1]));
    expect(back.has("c", "h1")).toBe(true);
    expect(back.has("c", "other")).toBe(false);
  });
});

describe("providers", () => {
  it("keeps spaces of different models apart even with equal dimensions", () => {
    const a = spaceKey({ providerId: "ollama", model: "nomic-embed-text", version: "abc", nature: "semantic", local: true }, 768);
    const b = spaceKey({ providerId: "openai-compatible", model: "jina-embeddings-v2-base-code", version: "", nature: "semantic", local: true }, 768);
    expect(a).not.toBe(b);
  });

  it("refuses remote endpoints without consent and allows loopback", () => {
    const http: HttpClient = async () => ({ status: 200, json: { data: [] }, text: "" });
    expect(() => new OpenAICompatibleProvider({ endpoint: "https://api.example.com/v1", model: "m", remoteConsent: false }, http)).toThrow(/not on this machine/);
    expect(() => new OpenAICompatibleProvider({ endpoint: "https://api.example.com/v1", model: "m", remoteConsent: true }, http)).not.toThrow();
    const local = new OllamaProvider({ endpoint: "http://127.0.0.1:11434", model: "m", remoteConsent: false }, http);
    expect(local.info.local).toBe(true);
  });

  it("parses OpenAI-compatible and Ollama responses, applying prefixes", async () => {
    const seen: string[] = [];
    const http: HttpClient = async (req) => {
      const body = JSON.parse(req.body!);
      seen.push(...body.input);
      if (req.url.endsWith("/api/embed")) return { status: 200, json: { embeddings: body.input.map(() => [3, 4]) }, text: "" };
      return { status: 200, json: { data: body.input.map((_: string, i: number) => ({ index: i, embedding: [0, 2] })).reverse() }, text: "" };
    };
    const o = new OpenAICompatibleProvider({ endpoint: "http://localhost:8080/v1", model: "m", remoteConsent: false, queryPrefix: "q: " }, http);
    const [v] = await o.embed(["hello"], "query");
    expect(Array.from(v)).toEqual([0, 1]);
    expect(seen).toContain("q: hello");
    const ol = new OllamaProvider({ endpoint: "http://localhost:11434", model: "m", remoteConsent: false }, http);
    const [w] = await ol.embed(["x"], "document");
    expect(Array.from(w).map((x) => Math.round(x * 10) / 10)).toEqual([0.6, 0.8]);
  });
});

describe("embedding sync and suggestions", () => {
  it("embeds only changed entities", async () => {
    const { index, connector, indexer } = await indexFixture();
    let calls = 0;
    const provider = new LexicalHashProvider(256);
    const spy = { ...provider, info: provider.info, dimensions: 256, check: provider.check, embed: async (t: string[]) => { calls += t.length; return provider.embed(t); } };
    const svc = new EmbeddingService(spy, { batchSize: 8 });
    const first = await svc.sync(index);
    expect(first.embedded).toBeGreaterThan(10);
    calls = 0;
    const again = await svc.sync(index);
    expect(again.embedded).toBe(0);
    expect(calls).toBe(0);
    connector.set("src/auth/token.ts", (await connector.readFile("src/auth/token.ts")).replace("slice(0, 2)", "slice(0, 3)"));
    await indexer.run([connector]);
    await svc.sync(index);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(5);
  });

  it("generates reviewable suggestions that never become facts on their own", async () => {
    const { index } = await indexFixture();
    const svc = new EmbeddingService(new LexicalHashProvider());
    await svc.sync(index);
    const suggestions = generateSuggestions(index, svc.space!, { minScore: 0.15, origin: "lexical" });
    expect(suggestions.length).toBeGreaterThan(0);
    for (const s of suggestions) {
      expect(s.status).toBe("suggested");
      expect(s.evidence.some((e) => e.kind === "similarity" && e.space === svc.space!.key)).toBe(true);
    }
    index.setSuggestions(suggestions);
    const review = new ReviewService(index);
    const [first, second] = review.pending();
    review.confirm(first.id, { note: "checked" });
    review.reject(second.id, "unrelated");
    const merged = [...index.relations()];
    expect(merged.find((r) => r.source === first.source && r.target === first.target && r.status === "confirmed")?.note).toBe("checked");
    expect(merged.some((r) => r.source === second.source && r.target === second.target && r.type === second.type)).toBe(false);
    // rejected pairs are not suggested again
    const regenerated = generateSuggestions(index, svc.space!, { minScore: 0.15, origin: "lexical" });
    expect(regenerated.some((r) => r.source === second.source && r.target === second.target)).toBe(false);
    // undo brings the suggestion back
    review.undo(second.source, second.target, second.type);
    index.setSuggestions(generateSuggestions(index, svc.space!, { minScore: 0.15, origin: "lexical" }));
    expect(review.pending().some((r) => r.source === second.source && r.target === second.target)).toBe(true);
  });

  it("infers direction and type for cross-domain suggestions", async () => {
    const { index } = await indexFixture();
    const req = index.getEntity("repo:docs/requirements.md#Requirements/REQ-003: Audit trail")!;
    const fn = index.getEntity("repo:src/api/login.ts#handleLogin")!;
    const test = index.getEntity("repo:tests/session.test.ts#SessionManager > expires idle sessions")!;
    const research = index.getEntity("repo:research/key-rotation.md")!;
    expect(inferRelation(fn, req)).toMatchObject({ source: req, target: fn, type: "implemented-by" });
    expect(inferRelation(req, test)).toMatchObject({ source: test, target: req, type: "verifies" });
    expect(inferRelation(fn, research)).toMatchObject({ source: fn, target: research, type: "informed-by" });
  });

  it("explicit relations are stored as user data and survive rebuilds", async () => {
    const { index, indexer, connector } = await indexFixture();
    const review = new ReviewService(index);
    review.addExplicit("repo:docs/requirements.md#Requirements/REQ-003: Audit trail", "repo:src/api/login.ts#handleLogin", "implemented-by", "audit log is TODO");
    index.clear();
    await indexer.run([connector]);
    expect([...index.relations()].some((r) => r.origin === "explicit" && r.note === "audit log is TODO")).toBe(true);
  });
});
