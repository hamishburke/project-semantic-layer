import { parse, type ParserPlugin } from "@babel/parser";
import { hashString } from "../hash";
import { fileEntityId, relationId, symbolEntityId } from "../ids";
import type { Entity, EntityKind, ParseResult, RawRef, Relation } from "../model";
import { COMMENT_TAGS, isConfigPath, isTestPath } from "./classify";
import { containsRelation } from "./markdown";
import type { LanguageParser, ParseContext } from "./types";
import { findIds } from "./types";

/* Babel's AST is walked through a loose node type so the parser tolerates AST shape
   differences between Babel releases (e.g. heritage clause node names changed in v8). */
type N = any;

const SKIP_KEYS = new Set(["loc", "start", "end", "range", "extra", "leadingComments", "trailingComments", "innerComments", "comments", "tokens", "type"]);

function children(node: N): N[] {
  const out: N[] = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === "string") out.push(c);
    } else if (v && typeof v.type === "string") out.push(v);
  }
  return out;
}

/** Dotted name of an expression: `a`, `a.b.c`, `this.x`. Returns null for computed/complex callees. */
export function exprName(node: N): string | null {
  if (!node) return null;
  switch (node.type) {
    case "Identifier":
    case "JSXIdentifier":
      return node.name;
    case "PrivateName":
      return node.id ? `#${node.id.name}` : null;
    case "ThisExpression":
      return "this";
    case "Super":
      return "super";
    case "MemberExpression":
    case "OptionalMemberExpression": {
      if (node.computed) return null;
      const obj = exprName(node.object);
      const prop = exprName(node.property);
      return obj && prop ? `${obj}.${prop}` : null;
    }
    case "TSQualifiedName": {
      const l = exprName(node.left);
      const r = exprName(node.right);
      return l && r ? `${l}.${r}` : null;
    }
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return exprName(node.expression);
    case "TSExpressionWithTypeArguments":
    case "TSInterfaceHeritage":
    case "TSClassImplements":
    case "TSTypeReference":
      return exprName(node.expression ?? node.typeName);
    default:
      return null;
  }
}

function propName(key: N): string | null {
  if (!key) return null;
  if (key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral") return key.value;
  if (key.type === "PrivateName") return `#${key.id?.name ?? key.name}`;
  return null;
}

function isFunctionNode(n: N): boolean {
  return n && (n.type === "ArrowFunctionExpression" || n.type === "FunctionExpression");
}

const TEST_CALLEES = new Set(["describe", "it", "test", "suite", "context", "specify"]);

function testCallee(node: N): { name: string; kind: "test-suite" | "test" } | null {
  if (node.type !== "CallExpression") return null;
  let callee = node.callee;
  // describe.only / it.skip / test.each(...)(...)
  if (callee.type === "CallExpression") callee = callee.callee;
  const name = exprName(callee);
  if (!name) return null;
  const base = name.split(".")[0];
  if (!TEST_CALLEES.has(base)) return null;
  const arg = node.arguments[0];
  let title: string | null = null;
  if (arg?.type === "StringLiteral") title = arg.value;
  else if (arg?.type === "TemplateLiteral" && arg.quasis.length) title = arg.quasis.map((q: N) => q.value.cooked ?? q.value.raw).join("…");
  else if (arg?.type === "Identifier") title = arg.name;
  if (!title) return null;
  return { name: title, kind: base === "describe" || base === "suite" || base === "context" ? "test-suite" : "test" };
}

interface Scope {
  id: string;
  symbol: string;
  className?: string;
  kind: EntityKind;
}

export class TypeScriptParser implements LanguageParser {
  readonly id = "typescript";

  canParse(path: string): boolean {
    return /\.[cm]?[jt]sx?$/i.test(path) && !/\.d\.ts$/i.test(path);
  }

  parse(ctx: ParseContext): ParseResult {
    const { sourceId, path, text, now, revision } = ctx;
    const fileId = fileEntityId(sourceId, path);
    const isTs = /\.[cm]?tsx?$/i.test(path);
    const isJsx = /x$/i.test(path) || /\.[cm]?js$/i.test(path);
    const isTest = isTestPath(path);
    const lines = text.split(/\r?\n/);
    const entities: Entity[] = [];
    const relations: Relation[] = [];
    const refs: RawRef[] = [];
    const diagnostics: string[] = [];

    const plugins: ParserPlugin[] = ["decorators-legacy"];
    if (isTs) plugins.push("typescript");
    if (isJsx) plugins.push("jsx");

    let ast: N;
    try {
      ast = parse(text, { sourceType: "unambiguous", errorRecovery: true, plugins, allowReturnOutsideFunction: true });
    } catch (e) {
      diagnostics.push(`Parse failed: ${(e as Error).message}`);
      ast = null;
    }
    if (ast?.errors?.length) diagnostics.push(...ast.errors.slice(0, 5).map((e: N) => `Recovered: ${e.message ?? e.reasonCode}`));

    const fileText = text.slice(0, ctx.maxEntityChars);
    entities.push({
      id: fileId,
      kind: isConfigPath(path) ? "config-file" : "code-file",
      name: path.slice(path.lastIndexOf("/") + 1),
      sourceId,
      path,
      range: { startLine: 1, endLine: lines.length },
      language: isTs ? "typescript" : "javascript",
      contentHash: hashString(text),
      text: fileText,
      truncated: text.length > fileText.length,
      summary: ast ? fileSummary(ast) : undefined,
      metadata: { lines: lines.length, ...(isTest ? { test: true } : {}) },
      updatedAt: now,
      revision,
    });
    if (!ast) {
      fallbackDeclarations(lines, (kind, name, startLine, endLine) => {
        const body = lines.slice(startLine - 1, endLine).join("\n");
        const id = symbolEntityId(sourceId, path, name);
        if (entities.some((e) => e.id === id)) return;
        entities.push({
          id, kind, name, sourceId, path, range: { startLine, endLine }, symbol: name, parentId: fileId,
          language: isTs ? "typescript" : "javascript", contentHash: hashString(body), text: body.slice(0, ctx.maxEntityChars),
          signature: lines[startLine - 1].trim().slice(0, 200), metadata: { approximate: true }, updatedAt: now, revision,
        });
        relations.push(containsRelation(fileId, id, now));
      });
      return { entities, relations, refs, diagnostics };
    }

    const program = ast.program;
    const usedSymbols = new Map<string, number>();
    const localSymbols = new Map<string, string>(); // simple name -> entity id (top level + Class.method)
    const pendingLocalCalls: { from: string; name: string; className?: string; line: number }[] = [];
    const exported = new Set<string>();
    const lineOwners: { start: number; end: number; id: string }[] = [];

    const sliceLines = (n: N): string => lines.slice(n.loc.start.line - 1, n.loc.end.line).join("\n");

    const addEntity = (kind: EntityKind, name: string, symbol: string, node: N, parent: string, extra: Partial<Entity> = {}): string => {
      const seen = usedSymbols.get(symbol) ?? 0;
      usedSymbols.set(symbol, seen + 1);
      const sym = seen ? `${symbol}~${seen + 1}` : symbol;
      const id = symbolEntityId(sourceId, path, sym);
      const body = sliceLines(node);
      const trunc = body.slice(0, ctx.maxEntityChars);
      const doc = leadingDoc(node, text);
      entities.push({
        id,
        kind,
        name,
        sourceId,
        path,
        range: { startLine: node.loc.start.line, endLine: node.loc.end.line },
        symbol: sym,
        parentId: parent,
        language: isTs ? "typescript" : "javascript",
        contentHash: hashString(body),
        text: doc ? `${doc}\n${trunc}` : trunc,
        truncated: body.length > trunc.length,
        signature: lines[node.loc.start.line - 1]?.trim().slice(0, 200),
        summary: doc ? doc.replace(/^\/\*\*?|\*\/$/g, "").replace(/^\s*\* ?/gm, "").trim().slice(0, 400) : undefined,
        metadata: {},
        updatedAt: now,
        revision,
        ...extra,
      });
      relations.push(containsRelation(parent, id, now, { sourceId, path, range: { startLine: node.loc.start.line, endLine: node.loc.start.line } }));
      lineOwners.push({ start: node.loc.start.line, end: node.loc.end.line, id });
      return id;
    };

    const scanCommentTags = (comment: string, owner: string, line: number) => {
      // `@tag target` or `@tag a, b, c`. Prose after the target list is ignored.
      for (const m of comment.matchAll(/@([A-Za-z-]+)[ \t]+([^\s,*]+(?:[ \t]*,[ \t]*[^\s,*]+)*)/g)) {
        const tag = COMMENT_TAGS[m[1].toLowerCase()];
        if (!tag) continue;
        for (const raw of m[2].split(/\s*,\s*/)) {
          const target = raw.replace(/[{}`'"]/g, "").replace(/[.;:)]+$/, "");
          if (target) refs.push({ from: owner, kind: "tag", relation: tag.type, spec: (tag.reverse ? "<" : "") + target, line, origin: "explicit" });
        }
      }
    };

    const recordCalls = (body: N, scope: Scope, params: N[] = []) => {
      // Lightweight type hints: `x: Foo`, `this.x` fields, `const x = new Foo()` let `x.m()` resolve to `Foo.m`.
      const env = new Map<string, string>(scope.className ? classFieldTypes.get(scope.className) ?? [] : []);
      for (const p of params) {
        const t = typeNameOf(p);
        const n = paramName(p);
        if (t && n) env.set(n, t);
      }
      const rewrite = (name: string): string => {
        const parts = name.split(".");
        if (parts[0] === "this" && parts.length >= 3 && env.has(`this.${parts[1]}`)) return `${env.get(`this.${parts[1]}`)}.${parts.slice(2).join(".")}`;
        if (parts.length >= 2 && parts[0] !== "this" && env.has(parts[0])) return `${env.get(parts[0])}.${parts.slice(1).join(".")}`;
        return name;
      };
      const visit = (n: N) => {
        if (!n || typeof n.type !== "string") return;
        if (n !== body && (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration")) return; // own entities
        if (n.type === "VariableDeclarator" && n.id?.type === "Identifier") {
          const t = typeNameOf(n.id) ?? (n.init?.type === "NewExpression" ? exprName(n.init.callee) : null);
          if (t) env.set(n.id.name, t);
        }
        if (n.type === "CallExpression" || n.type === "OptionalCallExpression" || n.type === "NewExpression") {
          const raw = exprName(n.callee);
          const name = raw ? rewrite(raw) : null;
          if (name && !(scope.kind === "test-suite" && testCallee(n))) {
            const line = n.loc?.start.line ?? 0;
            pendingLocalCalls.push({ from: scope.id, name, className: scope.className, line });
          }
          if (n.callee?.type === "Import" && n.arguments[0]?.type === "StringLiteral") {
            refs.push({ from: fileId, kind: "import", spec: n.arguments[0].value, names: [], line: n.loc?.start.line, origin: "structural" });
          }
          if (raw === "require" && n.arguments[0]?.type === "StringLiteral") {
            refs.push({ from: fileId, kind: "import", spec: n.arguments[0].value, names: [], line: n.loc?.start.line, origin: "structural" });
          }
        }
        if (n.type === "JSXOpeningElement") {
          const name = exprName(n.name);
          if (name && /^[A-Z]/.test(name)) pendingLocalCalls.push({ from: scope.id, name, className: scope.className, line: n.loc?.start.line ?? 0 });
        }
        if (n.type === "ImportExpression" && n.source?.type === "StringLiteral") {
          refs.push({ from: fileId, kind: "import", spec: n.source.value, names: [], line: n.loc?.start.line, origin: "structural" });
        }
        for (const c of children(n)) visit(c);
      };
      visit(body);
    };

    const classFieldTypes = new Map<string, [string, string][]>();
    const handleClass = (node: N, name: string, parent: string) => {
      const fields: [string, string][] = [];
      for (const member of node.body.body) {
        if ((member.type === "ClassProperty" || member.type === "ClassPrivateProperty") && member.key) {
          const t = typeNameOf(member) ?? (member.value?.type === "NewExpression" ? exprName(member.value.callee) : null);
          const k = propName(member.key);
          if (t && k) fields.push([`this.${k}`, t]);
        }
        if (member.kind === "constructor") {
          for (const p of member.params ?? []) {
            if (p.type !== "TSParameterProperty") continue;
            const t = typeNameOf(p.parameter);
            const k = paramName(p.parameter);
            if (t && k) fields.push([`this.${k}`, t]);
          }
        }
      }
      classFieldTypes.set(name, fields);
      const classId = addEntity("class", name, name, node, parent, { metadata: { exported: exported.has(name) } });
      localSymbols.set(name, classId);
      const superName = exprName(node.superClass);
      if (superName) refs.push({ from: classId, kind: "extends", name: superName, line: node.loc.start.line, origin: "structural" });
      for (const impl of node.implements ?? []) {
        const n = exprName(impl);
        if (n) refs.push({ from: classId, kind: "implements", name: n, line: impl.loc?.start.line, origin: "structural" });
      }
      for (const member of node.body.body) {
        const mname = propName(member.key);
        if (!mname) continue;
        const isMethod = member.type === "ClassMethod" || member.type === "ClassPrivateMethod" || member.type === "TSDeclareMethod";
        const isArrowProp = (member.type === "ClassProperty" || member.type === "ClassPrivateProperty" || member.type === "ClassAccessorProperty") && isFunctionNode(member.value);
        if (!isMethod && !isArrowProp) continue;
        const label = member.kind === "constructor" ? "constructor" : mname;
        const methodId = addEntity("method", `${name}.${label}`, `${name}.${label}`, member, classId, {
          metadata: { static: !!member.static, ...(member.kind && member.kind !== "method" ? { accessor: member.kind } : {}) },
        });
        localSymbols.set(`${name}.${label}`, methodId);
        recordCalls(isMethod ? member.body : member.value.body, { id: methodId, symbol: `${name}.${label}`, className: name, kind: "method" }, isMethod ? member.params : member.value.params);
      }
    };

    const handleObjectMethods = (obj: N, owner: string, parentId: string) => {
      for (const pr of obj.properties) {
        const key = propName(pr.key);
        if (!key) continue;
        const fn = pr.type === "ObjectMethod" ? pr : isFunctionNode(pr.value) ? pr.value : null;
        if (!fn) continue;
        const sym = `${owner}.${key}`;
        const id = addEntity("method", sym, sym, pr, parentId, { metadata: { objectMember: true } });
        localSymbols.set(sym, id);
        recordCalls(fn.body, { id, symbol: sym, kind: "method" }, fn.params);
      }
    };

    const handleDeclaration = (node: N, parent: string, isExported: boolean) => {
      switch (node.type) {
        case "FunctionDeclaration":
        case "TSDeclareFunction": {
          const name = node.id?.name ?? "default";
          const id = addEntity("function", name, name, node, parent, { metadata: { exported: isExported, async: !!node.async } });
          localSymbols.set(name, id);
          if (node.body) recordCalls(node.body, { id, symbol: name, kind: "function" }, node.params);
          break;
        }
        case "ClassDeclaration":
          handleClass(node, node.id?.name ?? "default", parent);
          break;
        case "TSInterfaceDeclaration": {
          const name = node.id.name;
          const id = addEntity("interface", name, name, node, parent, { metadata: { exported: isExported } });
          localSymbols.set(name, id);
          for (const h of node.extends ?? []) {
            const n = exprName(h);
            if (n) refs.push({ from: id, kind: "extends", name: n, line: h.loc?.start.line, origin: "structural" });
          }
          break;
        }
        case "TSTypeAliasDeclaration": {
          const name = node.id.name;
          localSymbols.set(name, addEntity("type", name, name, node, parent, { metadata: { exported: isExported } }));
          break;
        }
        case "TSEnumDeclaration": {
          const name = node.id.name;
          localSymbols.set(name, addEntity("enum", name, name, node, parent, { metadata: { exported: isExported } }));
          break;
        }
        case "VariableDeclaration": {
          for (const d of node.declarations) {
            if (d.id?.type !== "Identifier") continue;
            const name = d.id.name;
            const init = d.init;
            if (isFunctionNode(init)) {
              const fnNode = node.declarations.length === 1 ? node : d;
              const id = addEntity("function", name, name, fnNode, parent, { metadata: { exported: isExported, async: !!init.async } });
              localSymbols.set(name, id);
              recordCalls(init.body, { id, symbol: name, kind: "function" }, init.params);
            } else if (init?.type === "ClassExpression") {
              handleClass({ ...init, loc: d.loc }, name, parent);
            } else if (init?.type === "ObjectExpression" && init.properties.some((pr: N) => pr.type === "ObjectMethod" || isFunctionNode(pr.value))) {
              // Common JS module pattern: `const api = { start() {}, stop: function () {} }`
              let parentId = parent;
              if (isExported) parentId = addEntity("variable", name, name, node.declarations.length === 1 ? node : d, parent, { metadata: { exported: true } });
              localSymbols.set(name, parentId);
              handleObjectMethods(init, name, parentId);
            } else if (isExported) {
              const id = addEntity("variable", name, name, node.declarations.length === 1 ? node : d, parent, { metadata: { exported: true } });
              localSymbols.set(name, id);
              if (init) recordCalls(init, { id, symbol: name, kind: "variable" });
            } else if (init) {
              recordCalls(init, { id: fileId, symbol: "", kind: "code-file" });
            }
          }
          break;
        }
        case "TSModuleDeclaration":
          break;
        default:
          break;
      }
    };

    // Pass 1: collect export names declared via `export { a, b }`.
    for (const st of program.body) {
      if (st.type === "ExportNamedDeclaration" && !st.declaration) for (const s of st.specifiers ?? []) if (s.local?.name) exported.add(s.local.name);
      if (st.type === "ExportDefaultDeclaration" && st.declaration?.type === "Identifier") exported.add(st.declaration.name);
    }

    // Test files: describe/it blocks become entities.
    const handleTestCalls = (node: N, parent: string, parentSymbol: string) => {
      const visit = (n: N, par: string, parSym: string) => {
        if (!n || typeof n.type !== "string") return;
        if (n.type === "ExpressionStatement" && n.expression.type === "CallExpression") {
          const tc = testCallee(n.expression);
          if (tc) {
            const symbol = parSym ? `${parSym} > ${tc.name}` : tc.name;
            const id = addEntity(tc.kind, tc.name, symbol, n, par, { metadata: { test: true } });
            const fn = n.expression.arguments.find((a: N) => isFunctionNode(a));
            if (fn) {
              if (tc.kind === "test") recordCalls(fn.body, { id, symbol, kind: "test" });
              else {
                for (const st of fn.body.body ?? []) visit(st, id, symbol);
                // calls in hooks (beforeEach etc.) count for the suite
                recordCalls(fn.body, { id, symbol, kind: "test-suite" });
              }
            }
            return;
          }
        }
        if (n.type === "BlockStatement") for (const st of n.body) visit(st, par, parSym);
      };
      visit(node, parent, parentSymbol);
    };

    for (const st of program.body) {
      switch (st.type) {
        case "ImportDeclaration": {
          if (st.importKind === "type") {
            refs.push({ from: fileId, kind: "import", spec: st.source.value, names: importNames(st), line: st.loc.start.line, origin: "structural" });
            break;
          }
          refs.push({ from: fileId, kind: "import", spec: st.source.value, names: importNames(st), line: st.loc.start.line, origin: "structural" });
          break;
        }
        case "ExportNamedDeclaration":
          if (st.source) refs.push({ from: fileId, kind: "import", spec: st.source.value, names: (st.specifiers ?? []).map((s: N) => ({ imported: propName(s.local) ?? "*", local: propName(s.exported) ?? "*" })), line: st.loc.start.line, origin: "structural" });
          if (st.declaration) handleDeclaration(withLeading(st.declaration, st), fileId, true);
          break;
        case "ExportAllDeclaration":
          refs.push({ from: fileId, kind: "import", spec: st.source.value, names: [{ imported: "*", local: "*" }], line: st.loc.start.line, origin: "structural" });
          break;
        case "ExportDefaultDeclaration": {
          const d = st.declaration;
          if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") handleDeclaration(withLeading(d, st), fileId, true);
          else if (isFunctionNode(d)) {
            const id = addEntity("function", "default", "default", st, fileId, { metadata: { exported: true } });
            localSymbols.set("default", id);
            recordCalls(d.body, { id, symbol: "default", kind: "function" });
          } else if (d.type === "ClassExpression") handleClass({ ...d, loc: st.loc, leadingComments: st.leadingComments }, d.id?.name ?? "default", fileId);
          break;
        }
        case "ExpressionStatement":
          if (isTest && st.expression.type === "CallExpression" && testCallee(st.expression)) handleTestCalls(st, fileId, "");
          else if (st.expression.type === "AssignmentExpression" && isFunctionNode(st.expression.right) && exprName(st.expression.left)) {
            // `exports.foo = function () {}`, `Foo.prototype.bar = () => {}`
            const sym = exprName(st.expression.left)!.replace(/^(module\.)?exports\./, "").replace(".prototype.", ".");
            const id = addEntity(sym.includes(".") ? "method" : "function", sym, sym, st, fileId, { metadata: { exported: /^(module\.)?exports\./.test(exprName(st.expression.left)!) } });
            localSymbols.set(sym, id);
            recordCalls(st.expression.right.body, { id, symbol: sym, kind: "function", className: sym.includes(".") ? sym.split(".")[0] : undefined }, st.expression.right.params);
          } else recordCalls(st, { id: fileId, symbol: "", kind: "code-file" });
          break;
        default:
          handleDeclaration(st, fileId, exported.has(st.id?.name ?? ""));
      }
    }

    // Mark `export { x }` symbols.
    for (const e of entities) if (e.symbol && exported.has(e.symbol)) e.metadata.exported = true;

    // Resolve calls that target symbols in this same file; everything else goes to the resolver.
    const seenCalls = new Set<string>();
    for (const c of pendingLocalCalls) {
      let target: string | undefined;
      if (c.name.startsWith("this.") && c.className) target = localSymbols.get(`${c.className}.${c.name.slice(5)}`);
      else if (!c.name.includes(".")) target = localSymbols.get(c.name);
      else {
        const [head, ...rest] = c.name.split(".");
        if (localSymbols.has(head) && rest.length === 1) target = localSymbols.get(`${head}.${rest[0]}`);
      }
      if (target && target !== c.from) {
        const key = `${c.from}>${target}`;
        if (seenCalls.has(key)) continue;
        seenCalls.add(key);
        const isTestCall = isTest && entities.find((e) => e.id === c.from)?.metadata.test;
        const type = isTestCall ? "tests" : "calls";
        relations.push({
          id: relationId(c.from, type, target, "structural"),
          source: c.from,
          target,
          type,
          origin: "structural",
          status: "established",
          evidence: [{ kind: "source-span", description: `Call to ${c.name}`, location: { sourceId, path, range: { startLine: c.line, endLine: c.line } } }],
          createdAt: now,
          updatedAt: now,
        });
      } else if (!target) {
        refs.push({ from: c.from, kind: "call", name: c.name, line: c.line, origin: "structural" });
      }
    }

    // Comments: identifier mentions (REQ-12) and tags anywhere in the file, attributed to the innermost entity.
    const ownerOf = (line: number): string => {
      let best: { start: number; end: number; id: string } | null = null;
      for (const o of lineOwners) if (line >= o.start && line <= o.end && (!best || o.end - o.start < best.end - best.start)) best = o;
      return best?.id ?? fileId;
    };
    for (const c of ast.comments ?? []) {
      const line = c.loc.start.line;
      // A comment directly above a declaration belongs to that declaration.
      const next = c.loc.end.line + 1;
      const owner = lineOwners.find((o) => o.start === next)?.id ?? ownerOf(line);
      const tagged = new Set<string>();
      for (const m of c.value.matchAll(/@[A-Za-z-]+[ \t]+([^\s,*]+(?:[ \t]*,[ \t]*[^\s,*]+)*)/g)) for (const f of findIds(m[1], ctx.idPatterns)) tagged.add(f.id);
      for (const f of findIds(c.value, ctx.idPatterns)) if (!tagged.has(f.id)) refs.push({ from: owner, kind: "id-mention", name: f.id, line, origin: "lexical" });
      scanCommentTags(c.value, owner, line);
    }

    return { entities, relations, refs, diagnostics };
  }
}

function withLeading(decl: N, wrapper: N): N {
  if (!decl.leadingComments && wrapper.leadingComments) return { ...decl, leadingComments: wrapper.leadingComments, loc: wrapper.loc };
  return { ...decl, loc: wrapper.loc };
}

function importNames(st: N): { imported: string; local: string }[] {
  return (st.specifiers ?? []).map((s: N) => {
    if (s.type === "ImportDefaultSpecifier") return { imported: "default", local: s.local.name };
    if (s.type === "ImportNamespaceSpecifier") return { imported: "*", local: s.local.name };
    return { imported: propName(s.imported) ?? s.local.name, local: s.local.name };
  });
}

function leadingDoc(node: N, text: string): string | undefined {
  const comments: N[] = node.leadingComments ?? [];
  const doc = [...comments].reverse().find((c) => c.type === "CommentBlock" && c.value.startsWith("*"));
  if (doc) return text.slice(doc.start, doc.end);
  const lineComments = comments.filter((c) => c.type === "CommentLine");
  if (lineComments.length) return lineComments.map((c) => `//${c.value}`).join("\n");
  return undefined;
}

function fileSummary(ast: N): string | undefined {
  const first = ast.comments?.[0];
  if (first && first.loc.start.line <= 3 && first.type === "CommentBlock") {
    return first.value.replace(/^\*+/, "").replace(/^\s*\* ?/gm, "").trim().slice(0, 400) || undefined;
  }
  return undefined;
}

const FALLBACK_DECL = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][\w$]*)/;

/**
 * Used only when Babel cannot produce an AST: finds top-level declarations by pattern so a file with a
 * syntax error still contributes approximate entities (flagged `approximate`).
 */
function fallbackDeclarations(lines: string[], emit: (kind: EntityKind, name: string, start: number, end: number) => void): void {
  const found: { kind: EntityKind; name: string; line: number }[] = [];
  lines.forEach((l, i) => {
    const m = FALLBACK_DECL.exec(l);
    if (!m) return;
    const kw = m[1];
    if ((kw === "const" || kw === "let") && !/=\s*(async\s*)?(\(|function|[A-Za-z_$][\w$]*\s*=>)/.test(l)) return;
    const kind: EntityKind = kw.startsWith("function") || kw === "const" || kw === "let" ? "function" : (kw as EntityKind);
    found.push({ kind, name: m[2], line: i + 1 });
  });
  found.forEach((f, i) => emit(f.kind, f.name, f.line, Math.max(f.line, (found[i + 1]?.line ?? lines.length + 1) - 1)));
}

/** Type name from an annotation (`x: Foo`, `x?: Foo<T>`, `x: Foo | null`). */
function typeNameOf(node: N): string | null {
  const ann = node?.typeAnnotation?.typeAnnotation ?? (node?.type === "AssignmentPattern" ? node.left?.typeAnnotation?.typeAnnotation : null);
  if (!ann) return null;
  if (ann.type === "TSTypeReference") return exprName(ann.typeName);
  if (ann.type === "TSUnionType") {
    const refs = ann.types.filter((t: N) => t.type === "TSTypeReference");
    return refs.length === 1 ? exprName(refs[0].typeName) : null;
  }
  return null;
}

function paramName(p: N): string | null {
  if (!p) return null;
  if (p.type === "Identifier") return p.name;
  if (p.type === "AssignmentPattern") return paramName(p.left);
  if (p.type === "TSParameterProperty") return paramName(p.parameter);
  return null;
}
