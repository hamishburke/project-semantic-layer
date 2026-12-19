# Integration interface for AI agents

The retrieval layer (`src/core/query`) is plain TypeScript with no Obsidian dependency. The plugin, the CLI and any future integration (for example an MCP server) all call the same `ProjectQueryService`.

## Concepts an agent needs

- **Entity**: `{ id, kind, name, sourceId, path, range: {startLine, endLine}, symbol, contentHash, text, summary, aliases, metadata, revision }`. Ids are stable across edits: `source:path#Qualified.symbol` for code, `source:path#Heading/Subheading` for sections. `text` is a bounded excerpt; call `readSource` for the current text.
- **Relation**: `{ source, target, type, origin, status, confidence, evidence[], createdAt, updatedAt, sourceHash, targetHash, note }`.
  - `origin`: `structural` (parsed), `explicit` (written by a person), `lexical` (literal reference or shared vocabulary), `semantic` (embedding similarity).
  - `status`: `established` (derived from source), `confirmed` (asserted by a person), `suggested` (hypothesis; do not treat as fact), `rejected`.
  - `evidence`: what supports it, with source locations, similarity scores and the embedding space.
- Treat only `established` and `confirmed` relations as facts. Queries exclude suggestions unless asked.

## Plugin API (inside Obsidian)

```ts
const psl = app.plugins.plugins["project-semantic-layer"]?.api; // ProjectSemanticLayerApi, version 1

await psl.search("session expiry", { domain: "code", limit: 10 });       // exact + lexical + semantic
psl.lookup("REQ-001");                                                   // by id, identifier, symbol or path
psl.relations(id, { types: ["implemented-by"], statuses: ["confirmed"] });
psl.neighbourhood(id, { depth: 2 });
psl.paths(fromId, toId, { maxDepth: 4 });
psl.impact(id, { depth: 3 });                                            // dependents, tests, docs, governing artefacts
psl.similar(id, { domain: "prose" });                                    // code-to-doc / doc-to-code
psl.gaps();                                                              // untested requirements, stale docs, …
psl.graph({ level: "neighbourhood", focus: id, depth: 1 });
await psl.contextBundle({ query: "modify the session management implementation" });
await psl.contextBundleMarkdown({ entityIds: [id], budgetChars: 20000 });
await psl.readSource(id);                                                // current text of the entity's range
psl.onChange(() => …);                                                   // index updated
```

Every method returns plain JSON-serialisable data.

## Context bundles

`contextBundle` picks subject entities (given ids, or a hybrid search for the query that prefers implementation over tests), then gathers, within a character budget:

| Role | From |
|---|---|
| requirement, decision, research | relations of the subject and of its enclosing class or file |
| test | tests that exercise or verify the subject |
| caller, dependency | incoming and outgoing calls, imports, inheritance |
| documentation | docs that link to, mention, reference or document the subject |
| affected | impact analysis up to two hops |

Each item has a `why` (the relation path), the content (read fresh from the source) and a citation `sourceId@revision:path:start-end`. The Markdown rendering ends with a relationship table showing origin, status, confidence and evidence.

## CLI

```sh
npm run build:cli
node dist/psl.cjs search  <repo> "<query>" [--domain code|prose] [--embed <spec>]
node dist/psl.cjs bundle  <repo> "<task>" [--json] [--embed <spec>]
node dist/psl.cjs impact  <repo> <symbol-or-id>
node dist/psl.cjs gaps    <repo>
node dist/psl.cjs suggest <repo> [--min 0.5] [--embed <spec>]
node dist/psl.cjs eval    <repo> <cases.json> [--embed <spec>]
```

`<spec>`: `lexical` (default), `ollama:<model>[@http://127.0.0.1:11434]`, `openai:<model>@<endpoint>`. Non-loopback endpoints need `--allow-remote`; an API key can be passed in `PSL_API_KEY`. The CLI indexes the repository on each run (hundreds of files take well under a second).

## MCP (planned)

An MCP server needs only: load the index (CLI code path or the plugin's `snapshot.json`), construct `ProjectQueryService`, and expose `search`, `lookup`, `neighbourhood`, `impact`, `gaps` and `contextBundle` as tools. It is deliberately not embedded in the plugin, to avoid running a server inside Obsidian.
