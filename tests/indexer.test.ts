import { describe, expect, it } from "vitest";
import { MemoryConnector } from "../src/core/connectors/memory";
import type { Relation } from "../src/core/model";
import { FIXTURE, indexFixture, makeIndexer, readTree, sourceConfig } from "./helpers";

const short = (id: string) => id.replace(/^repo:/, "");
const rel = (r: Relation) => `${short(r.source)} -${r.type}-> ${short(r.target)}`;

describe("indexing the sample project", () => {
  it("indexes every supported file and extracts symbols and sections", async () => {
    const { index, result } = await indexFixture();
    expect(result.failed).toEqual([]);
    expect(result.parsed).toBe(Object.keys(readTree(FIXTURE)).length);
    const ids = [...index.entities()].map((e) => short(e.id));
    expect(ids).toEqual(expect.arrayContaining([
      "src/auth/session.ts#SessionManager.touch",
      "src/auth/token.ts#TokenSigner.verify",
      "tests/session.test.ts#SessionManager > expires idle sessions",
      "docs/requirements.md#Requirements/REQ-001: Idle sessions expire",
      "docs/adr/ADR-001-session-storage.md",
    ]));
    expect(index.getEntity("repo:docs/adr/ADR-001-session-storage.md")!.kind).toBe("decision");
    expect(index.getEntity("repo:research/key-rotation.md")!.kind).toBe("research");
  });

  it("resolves structural relations across files", async () => {
    const { index } = await indexFixture();
    const all = [...index.relations()].map(rel);
    expect(all).toEqual(expect.arrayContaining([
      "src/auth/session.ts -imports-> src/auth/token.ts",
      "src/auth/session.ts -imports-> src/storage/store.ts",
      "src/storage/store.ts#MemorySessionStore -implements-> src/storage/store.ts#SessionStore",
      "src/auth/session.ts#SessionManager.touch -calls-> src/auth/session.ts#isExpired",
      // resolved through constructor parameter property types
      "src/auth/session.ts#SessionManager.touch -calls-> src/auth/token.ts#TokenSigner.verify",
      // resolved through a parameter type annotation
      "src/api/login.ts#handleLogin -calls-> src/auth/session.ts#SessionManager.start",
      "tests/session.test.ts#SessionManager > expires idle sessions -tests-> src/auth/session.ts#isExpired",
      "tests/session.test.ts#SessionManager > starts and touches a session -tests-> src/auth/session.ts#SessionManager",
      "tests/session.test.ts -tests-> src/auth/session.ts",
    ]));
  });

  it("creates lexical, link and explicit relations with the right origin and status", async () => {
    const { index } = await indexFixture();
    const find = (pred: (r: Relation) => boolean) => [...index.relations()].filter(pred);
    const req1 = "repo:docs/requirements.md#Requirements/REQ-001: Idle sessions expire";
    // @implements REQ-001 on SessionManager -> explicit, confirmed, requirement implemented-by class
    const impl = find((r) => r.source === req1 && r.type === "implemented-by");
    expect(impl.map((r) => short(r.target))).toEqual(["src/auth/session.ts#SessionManager"]);
    expect(impl[0]).toMatchObject({ origin: "explicit", status: "confirmed" });
    expect(impl[0].evidence[0].kind).toBe("comment-tag");
    // "verifies REQ-001" comment inside a test -> lexical reference, established
    const refs = find((r) => r.target === req1 && r.origin === "lexical").map((r) => short(r.source));
    expect(refs).toContain("tests/session.test.ts#SessionManager > expires idle sessions");
    // wikilink with heading anchor
    expect(find((r) => r.type === "links-to").map(rel)).toContain(
      "docs/architecture.md#Architecture/Session storage -links-to-> docs/adr/ADR-001-session-storage.md",
    );
    // inline code mention of a unique symbol
    expect(find((r) => r.type === "mentions").map(rel)).toContain(
      "docs/architecture.md#Architecture/Session storage -mentions-> src/storage/store.ts#SessionStore",
    );
    // frontmatter: constrains a section, informed-by a research note via path
    const adr = "repo:docs/adr/ADR-001-session-storage.md";
    expect(find((r) => r.source === adr && r.origin === "explicit").map(rel)).toEqual(expect.arrayContaining([
      "docs/adr/ADR-001-session-storage.md -constrains-> docs/architecture.md#Architecture/Session storage",
      "docs/adr/ADR-001-session-storage.md -informed-by-> research/key-rotation.md",
    ]));
    // @adr ADR-001 on SessionManager -> ADR constrains the class
    expect(find((r) => r.type === "constrains").map(rel)).toContain("docs/adr/ADR-001-session-storage.md -constrains-> src/auth/session.ts#SessionManager");
    // no semantic relation was created by indexing
    expect(find((r) => r.origin === "semantic")).toEqual([]);
  });

  it("re-parses only changed files and keeps timestamps of unchanged entities", async () => {
    let t = 1_000;
    const connector = new MemoryConnector(sourceConfig(), readTree(FIXTURE));
    const indexer = makeIndexer(undefined, () => t);
    await indexer.run([connector]);
    const before = indexer.index.getEntity("repo:src/auth/session.ts#isExpired")!.updatedAt;

    t = 5_000;
    const second = await indexer.run([connector]);
    expect(second.parsed).toBe(0);
    expect(second.unchanged).toBe(second.scanned);

    const src = readTree(FIXTURE)["src/auth/session.ts"].replace("async end(token: string)", "async end(token: string, reason = \"logout\")");
    connector.set("src/auth/session.ts", src, 6_000);
    t = 7_000;
    const third = await indexer.run([connector]);
    expect(third.parsed).toBe(1);
    expect(third.changedEntityIds.map(short)).toEqual(expect.arrayContaining(["src/auth/session.ts", "src/auth/session.ts#SessionManager", "src/auth/session.ts#SessionManager.end"]));
    expect(third.changedEntityIds.map(short)).not.toContain("src/auth/session.ts#isExpired");
    expect(indexer.index.getEntity("repo:src/auth/session.ts#isExpired")!.updatedAt).toBe(before);
    expect(indexer.index.getEntity("repo:src/auth/session.ts#SessionManager.end")!.updatedAt).toBe(7_000);
  });

  it("handles targeted updates, deletions and renames", async () => {
    const connector = new MemoryConnector(sourceConfig(), readTree(FIXTURE));
    const indexer = makeIndexer();
    await indexer.run([connector]);
    connector.delete("src/api/login.ts");
    connector.set("src/api/logout.ts", "import { SessionManager } from \"../auth/session\";\nexport async function handleLogout(m: SessionManager, t: string) { await m.end(t); }\n");
    const r = await indexer.run([connector], { paths: new Map([["repo", ["src/api/login.ts", "src/api/logout.ts"]]]) });
    expect(r.removed).toBe(1);
    expect(r.parsed).toBe(1);
    expect(indexer.index.getEntity("repo:src/api/login.ts#handleLogin")).toBeUndefined();
    expect([...indexer.index.relations()].map(rel)).toContain("src/api/logout.ts#handleLogout -calls-> src/auth/session.ts#SessionManager.end");
  });

  it("round-trips through a snapshot without re-parsing", async () => {
    const { index } = await indexFixture();
    const snap = JSON.parse(JSON.stringify(index.toSnapshot()));
    const indexer = makeIndexer();
    expect(indexer.index.loadSnapshot(snap)).toBe(true);
    indexer.resolve();
    expect(indexer.index.entityCount).toBe(index.entityCount);
    expect(indexer.index.stats().relations).toBe(index.stats().relations);
  });
});
