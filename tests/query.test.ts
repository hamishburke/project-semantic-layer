import { describe, expect, it } from "vitest";
import { LexicalHashProvider } from "../src/core/embeddings/lexical";
import { EmbeddingService } from "../src/core/embeddings/service";
import { buildContextBundle, bundleToMarkdown } from "../src/core/query/bundle";
import { ProjectQueryService } from "../src/core/query/service";
import { indexFixture } from "./helpers";

const R1 = "repo:docs/requirements.md#Requirements/REQ-001: Idle sessions expire";

async function setup(withEmbeddings = false) {
  const f = await indexFixture();
  let emb: EmbeddingService | null = null;
  if (withEmbeddings) {
    emb = new EmbeddingService(new LexicalHashProvider());
    await emb.sync(f.index);
  }
  return { ...f, q: new ProjectQueryService(f.index, emb) };
}

describe("ProjectQueryService", () => {
  it("looks up identifiers, symbols and paths exactly", async () => {
    const { q } = await setup();
    expect(q.lookup("REQ-001").map((e) => e.id)).toEqual([R1]);
    expect(q.lookup("SessionManager.touch")[0].id).toBe("repo:src/auth/session.ts#SessionManager.touch");
    expect(q.lookup("isExpired")[0].kind).toBe("function");
    expect(q.lookup("src/auth/token.ts")[0].kind).toBe("code-file");
  });

  it("finds the entity at a cursor position", async () => {
    const { q } = await setup();
    expect(q.entityAt("repo", "src/auth/session.ts", 30)?.id).toBe("repo:src/auth/session.ts#SessionManager.touch");
    expect(q.entityAt("repo", "docs/requirements.md", 7)?.id).toBe(R1);
  });

  it("ranks exact and lexical matches in hybrid search", async () => {
    const { q } = await setup(true);
    const hits = await q.search("idle session expiry", { limit: 5 });
    expect(hits.map((h) => h.entity.id)).toContain(R1);
    const code = await q.search("idle session expiry", { domain: "code", limit: 5 });
    expect(code.every((h) => !h.entity.language || h.entity.language !== "markdown")).toBe(true);
    expect(code.map((h) => h.entity.name)).toContain("isExpired");
  });

  it("explores neighbourhoods and multi-hop paths", async () => {
    const { q } = await setup();
    const n = q.neighbourhood(R1, { depth: 1 });
    expect(n.entities.map((e) => e.name)).toEqual(expect.arrayContaining(["SessionManager"]));
    const paths = q.paths("repo:src/api/login.ts#handleLogin", R1, { maxDepth: 3 });
    expect(paths.length).toBeGreaterThan(0);
    expect(paths[0].map((r) => r.type)).toEqual(["calls", "contains", "implemented-by"]);
  });

  it("computes impact: dependents, tests, docs and governing artefacts", async () => {
    const { q } = await setup();
    const impact = q.impact("repo:src/auth/session.ts#isExpired");
    const byName = new Map(impact.map((i) => [i.entity.name, i]));
    expect(byName.get("SessionManager.touch")?.role).toBe("dependent");
    expect(byName.get("expires idle sessions")?.role).toBe("test");
    const cls = q.impact("repo:src/auth/session.ts#SessionManager");
    const roles = new Map(cls.map((i) => [i.entity.name, i.role]));
    expect(roles.get("handleLogin")).toBe("dependent");
    expect(roles.get("REQ-001: Idle sessions expire")).toBe("governing");
    expect(roles.get("ADR-001: Keep sessions server-side")).toBe("governing");
    expect(roles.get("Session storage")).toBeUndefined(); // mentions SessionStore, not SessionManager
  });

  it("reports gaps", async () => {
    const { q } = await setup();
    const g = q.gaps();
    const untested = g.requirementsWithoutTests.map((x) => x.requirement.name);
    expect(untested).toEqual(expect.arrayContaining(["REQ-002: Credential exchange", "REQ-003: Audit trail"]));
    expect(untested).not.toContain("REQ-001: Idle sessions expire");
    expect(g.requirementsWithoutImplementation.map((e) => e.name)).toContain("REQ-003: Audit trail");
    expect(g.requirementsWithoutImplementation.map((e) => e.name)).not.toContain("REQ-002: Credential exchange"); // referenced from handleLogin
    expect(g.undocumentedCode.map((e) => e.name)).toContain("Session");
    expect(g.undocumentedCode.map((e) => e.name)).not.toContain("TokenSigner"); // has a leading comment
  });

  it("flags documentation as possibly stale after the code it describes changes", async () => {
    let t = 1000;
    const { makeIndexer, readTree, FIXTURE, sourceConfig } = await import("./helpers");
    const { MemoryConnector } = await import("../src/core/connectors/memory");
    const connector = new MemoryConnector(sourceConfig(), readTree(FIXTURE));
    const indexer = makeIndexer(undefined, () => t);
    await indexer.run([connector]);
    const q = new ProjectQueryService(indexer.index);
    expect(q.gaps().possiblyStaleDocs).toEqual([]);
    t = 2000;
    connector.set("src/storage/store.ts", (await connector.readFile("src/storage/store.ts")).replace("delete(id: string): Promise<void>;", "delete(id: string): Promise<boolean>;"), 2000);
    await indexer.run([connector]);
    const stale = q.gaps().possiblyStaleDocs.map((s) => `${s.doc.name} -> ${s.code.name}`);
    expect(stale).toContain("Session storage -> SessionStore");
  });

  it("builds an evidence-backed context bundle with citations", async () => {
    const { q } = await setup(true);
    const b = await buildContextBundle(q, { query: "modify the session management implementation" });
    const roles = new Set(b.items.map((i) => i.role));
    expect(roles.has("subject")).toBe(true);
    const names = b.items.map((i) => i.entity.name);
    expect(names).toEqual(expect.arrayContaining(["REQ-001: Idle sessions expire", "ADR-001: Keep sessions server-side"]));
    expect(b.items.some((i) => i.role === "test")).toBe(true);
    expect(b.items.every((i) => /^repo:.+:\d+-\d+$/.test(i.citation))).toBe(true);
    expect(b.relations.every((r) => r.status !== "suggested")).toBe(true);
    const md = bundleToMarkdown(b);
    expect(md).toContain("## Requirements");
    expect(md).toContain("Source: `repo:src/auth/session.ts:");
    expect(md).toContain("| implemented-by |");
  });

  it("respects the context budget", async () => {
    const { q } = await setup();
    const b = await buildContextBundle(q, { entityIds: ["repo:src/auth/session.ts#SessionManager"], budgetChars: 1500 });
    const total = b.items.reduce((n, i) => n + i.content.length, 0);
    expect(total).toBeLessThan(3500);
    expect(b.omitted.length + b.items.length).toBeGreaterThan(3);
  });
});
