import { describe, expect, it } from "vitest";
import { MarkdownParser } from "../src/core/parsers/markdown";
import { TypeScriptParser } from "../src/core/parsers/typescript";
import { parseFrontmatter } from "../src/core/parsers/frontmatter";
import { DEFAULT_ID_PREFIX_KINDS } from "../src/core/parsers/classify";
import { compileIdPatterns, DEFAULT_ID_PATTERN_SOURCES } from "../src/core/parsers/types";

const ctx = (path: string, text: string) => ({
  sourceId: "repo", path, text, now: 1000, idPatterns: compileIdPatterns(DEFAULT_ID_PATTERN_SOURCES),
  idPrefixKinds: DEFAULT_ID_PREFIX_KINDS, maxEntityChars: 4000,
});

describe("TypeScriptParser", () => {
  const src = `import { b } from "./b";
import * as util from "../util";

/** Adds things. @implements REQ-7 */
export function add(x: number) {
  return helper(x) + b(x) + util.twice(x);
}

function helper(x: number) { return x; }

export class Box<T> extends Base implements Thing {
  value!: T;
  constructor() { super(); this.reset(); }
  reset() { helper(1); }
  private go = () => this.reset();
}

export interface Shape extends Thing { area(): number }
export type Id = string;
export const LIMIT = 3;
`;
  const r = new TypeScriptParser().parse(ctx("src/a.ts", src));
  const byId = new Map(r.entities.map((e) => [e.id, e]));

  it("extracts symbols with stable ids and line ranges", () => {
    expect([...byId.keys()]).toEqual(expect.arrayContaining([
      "repo:src/a.ts", "repo:src/a.ts#add", "repo:src/a.ts#helper", "repo:src/a.ts#Box", "repo:src/a.ts#Box.constructor",
      "repo:src/a.ts#Box.reset", "repo:src/a.ts#Box.go", "repo:src/a.ts#Shape", "repo:src/a.ts#Id", "repo:src/a.ts#LIMIT",
    ]));
    expect(byId.get("repo:src/a.ts#add")!.range).toEqual({ startLine: 5, endLine: 7 });
    expect(byId.get("repo:src/a.ts#add")!.kind).toBe("function");
    expect(byId.get("repo:src/a.ts#Box.reset")!.kind).toBe("method");
    expect(byId.get("repo:src/a.ts#add")!.metadata.exported).toBe(true);
    expect(byId.get("repo:src/a.ts#helper")!.metadata.exported).toBe(false);
  });

  it("resolves same-file calls structurally and leaves imported calls as references", () => {
    const calls = r.relations.filter((x) => x.type === "calls").map((x) => `${x.source.split("#")[1]}->${x.target.split("#")[1]}`);
    expect(calls).toEqual(expect.arrayContaining(["add->helper", "Box.constructor->Box.reset", "Box.reset->helper", "Box.go->Box.reset"]));
    const refCalls = r.refs.filter((x) => x.kind === "call").map((x) => x.name);
    expect(refCalls).toEqual(expect.arrayContaining(["b", "util.twice"]));
  });

  it("records imports, heritage and comment tags", () => {
    expect(r.refs.filter((x) => x.kind === "import").map((x) => x.spec)).toEqual(["./b", "../util"]);
    expect(r.refs.find((x) => x.kind === "extends")?.name).toBe("Base");
    expect(r.refs.filter((x) => x.kind === "implements" || x.kind === "extends").map((x) => x.name)).toContain("Thing");
    const tag = r.refs.find((x) => x.kind === "tag");
    expect(tag).toMatchObject({ from: "repo:src/a.ts#add", relation: "implemented-by", spec: "<REQ-7" });
  });

  it("extracts describe/it blocks in test files", () => {
    const t = new TypeScriptParser().parse(ctx("tests/a.test.ts", `import { add } from "../src/a";
describe("adder", () => { it("adds", () => { add(1); }); it.skip("later", () => {}); });`));
    const kinds = t.entities.map((e) => `${e.kind}:${e.symbol ?? ""}`);
    expect(kinds).toEqual(expect.arrayContaining(["test-suite:adder", "test:adder > adds", "test:adder > later"]));
    expect(t.refs.find((x) => x.kind === "call" && x.name === "add")?.from).toBe("repo:tests/a.test.ts#adder > adds");
  });

  it("survives syntax errors", () => {
    const bad = new TypeScriptParser().parse(ctx("src/bad.ts", "export function ok() {}\nconst = ;\nexport function later() {}"));
    expect(bad.entities.map((e) => e.name)).toContain("ok");
    expect(bad.diagnostics.length).toBeGreaterThan(0);
  });

  it("parses JSX components", () => {
    const j = new TypeScriptParser().parse(ctx("src/App.tsx", "export const App = () => <Header title='x' />;\nfunction Header(p: {title: string}) { return <h1>{p.title}</h1>; }"));
    expect(j.relations.some((x) => x.type === "calls" && x.target.endsWith("#Header"))).toBe(true);
  });
});

describe("MarkdownParser", () => {
  const md = `---
type: requirement
tags: [auth, security]
implemented-by: "[[session#SessionManager]]"
---
# Login requirements

Intro mentions \`SessionManager\` and ADR-002.

## REQ-001: Expiry
Sessions expire. See [[architecture#Session storage]] and [the code](../src/auth/session.ts).

\`\`\`ts
# not a heading
\`\`\`

### Details
More.

## Notes
Plain section. REQ-001 again.
`;
  const r = new MarkdownParser().parse(ctx("docs/req.md", md));

  it("classifies the document and creates heading sections with paths", () => {
    expect(r.entities[0]).toMatchObject({ kind: "requirement", name: "Login requirements" });
    const syms = r.entities.slice(1).map((e) => e.symbol);
    expect(syms).toEqual(["Login requirements", "Login requirements/REQ-001: Expiry", "Login requirements/REQ-001: Expiry/Details", "Login requirements/Notes"]);
    const req = r.entities.find((e) => e.aliases?.includes("REQ-001"))!;
    expect(req.kind).toBe("requirement");
    expect(req.range).toEqual({ startLine: 10, endLine: 19 });
  });

  it("collects links, identifier mentions, symbol mentions and frontmatter relations", () => {
    const links = r.refs.filter((x) => x.kind === "link").map((x) => `${x.spec}#${x.anchor ?? ""}`);
    expect(links).toEqual(["architecture#Session storage", "../src/auth/session.ts#"]);
    const ids = r.refs.filter((x) => x.kind === "id-mention").map((x) => x.name);
    expect(ids).toEqual(["ADR-002", "REQ-001"]); // the defining heading is not a mention
    expect(r.refs.find((x) => x.kind === "symbol-mention")?.name).toBe("SessionManager");
    expect(r.refs.find((x) => x.kind === "tag")).toMatchObject({ relation: "implemented-by", spec: "[[session#SessionManager]]" });
    expect(r.entities[0].tags).toEqual(expect.arrayContaining(["auth", "security"]));
  });

  it("parses frontmatter lists", () => {
    const fm = parseFrontmatter("---\na: [x, \"y, z\"]\nb:\n  - one\n  - two\nc: plain\n---\nbody");
    expect(fm.data).toEqual({ a: ["x", "y, z"], b: ["one", "two"], c: "plain" });
    expect(fm.lineCount).toBe(7);
  });
});

describe("TypeScriptParser JavaScript patterns", () => {
  it("extracts object-literal members and prototype/exports assignments", () => {
    const r = new TypeScriptParser().parse(ctx("src/m.js", `const api = { start() { helper(); }, stop: function () {} };
function helper() {}
exports.run = function () { api.start(); };
Widget.prototype.draw = () => helper();
`));
    const syms = r.entities.map((e) => e.symbol).filter(Boolean);
    expect(syms).toEqual(expect.arrayContaining(["api.start", "api.stop", "helper", "run", "Widget.draw"]));
    const calls = r.relations.filter((x) => x.type === "calls").map((x) => `${x.source.split("#")[1]}->${x.target.split("#")[1]}`);
    expect(calls).toEqual(expect.arrayContaining(["api.start->helper", "run->api.start", "Widget.draw->helper"]));
  });
});

describe("comment tags", () => {
  it("takes only the target list after a tag, not the prose that follows", () => {
    const r = new TypeScriptParser().parse(ctx("src/x.ts", "// @implements REQ-1 on Foo -> confirmed\n/** @verifies REQ-2, REQ-3 because reasons. */\nexport function f() {}\n"));
    expect(r.refs.filter((x) => x.kind === "tag").map((x) => x.spec)).toEqual(["<REQ-1", "REQ-2", "REQ-3"]);
  });
});
