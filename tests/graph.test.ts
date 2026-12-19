import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/core/query/graph";
import { indexFixture } from "./helpers";

describe("graph views", () => {
  it("overview aggregates relations between directories", async () => {
    const { index } = await indexFixture();
    const g = buildGraph(index, { level: "overview" });
    const ids = g.nodes.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining(["repo:src/", "repo:docs/", "repo:tests/", "repo:research/", "src:repo"]));
    const testsToSrc = g.edges.find((e) => e.source === "repo:tests/" && e.target === "repo:src/" && e.type === "tests");
    expect(testsToSrc?.count).toBeGreaterThan(1);
    expect(g.nodes.find((n) => n.id === "repo:src/")?.parent).toBe("src:repo");
  });

  it("drills into a directory at file level with directory parents", async () => {
    const { index } = await indexFixture();
    const g = buildGraph(index, { level: "files", scope: "repo:src/" });
    const files = g.nodes.filter((n) => n.kind === "code-file").map((n) => n.id);
    expect(files).toEqual(expect.arrayContaining(["repo:src/auth/session.ts", "repo:src/auth/token.ts", "repo:src/storage/store.ts"]));
    expect(g.nodes.some((n) => n.id === "repo:docs/requirements.md")).toBe(false);
    expect(g.nodes.find((n) => n.id === "repo:src/auth/session.ts")?.parent).toBe("repo:src/auth/");
    expect(g.edges.some((e) => e.source === "repo:src/auth/session.ts" && e.target === "repo:src/auth/token.ts")).toBe(true);
  });

  it("symbol level shows symbols in scope plus faded context neighbours", async () => {
    const { index } = await indexFixture();
    const g = buildGraph(index, { level: "symbols", scope: "repo:src/auth/token.ts" });
    const inScope = g.nodes.filter((n) => !n.context && n.entityId?.includes("#")).map((n) => n.label);
    expect(inScope).toEqual(expect.arrayContaining(["TokenSigner", "TokenSigner.verify", "checksum"]));
    expect(g.nodes.some((n) => n.context && n.label === "SessionManager.touch")).toBe(true);
  });

  it("knowledge level connects requirements and decisions to code", async () => {
    const { index } = await indexFixture();
    const g = buildGraph(index, { level: "knowledge" });
    expect(g.nodes.some((n) => n.kind === "requirement")).toBe(true);
    expect(g.edges.some((e) => e.type === "implemented-by" && e.target.endsWith("#SessionManager"))).toBe(true);
  });

  it("neighbourhood respects depth, filters, expansion and the node budget", async () => {
    const { index } = await indexFixture();
    const focus = "repo:src/auth/session.ts#isExpired";
    const d1 = buildGraph(index, { level: "neighbourhood", focus, depth: 1 });
    const d2 = buildGraph(index, { level: "neighbourhood", focus, depth: 2 });
    expect(d2.nodes.length).toBeGreaterThan(d1.nodes.length);
    const onlyTests = buildGraph(index, { level: "neighbourhood", focus, depth: 2, relationTypes: ["tests"] });
    expect(onlyTests.edges.every((e) => e.type === "tests")).toBe(true);
    const expanded = buildGraph(index, { level: "neighbourhood", focus, depth: 1, expanded: ["repo:src/auth/session.ts#SessionManager.touch"] });
    expect(expanded.nodes.length).toBeGreaterThan(d1.nodes.length);
    const tiny = buildGraph(index, { level: "neighbourhood", focus, depth: 3, budget: 3 });
    expect(tiny.truncated).toBe(true);
    expect(tiny.nodes.length).toBeLessThanOrEqual(3);
    expect(tiny.nodes.some((n) => n.id === focus)).toBe(true);
  });

  it("can hide suggestions and show only confirmed or derived relations", async () => {
    const { index } = await indexFixture();
    const g = buildGraph(index, { level: "knowledge", statuses: ["confirmed"] });
    expect(g.edges.every((e) => e.status === "confirmed")).toBe(true);
  });
});
