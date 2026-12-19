# Project Semantic Layer

An Obsidian plugin that turns a software project into one connected, queryable model: source code, documentation, requirements, architecture decisions, research and tests become addressable entities, linked by typed relationships that always carry their evidence.

Select a function and see the requirement it implements, the decision that constrains it, the tests that exercise it and the docs that describe it. Select a requirement and see the code and tests behind it. Hand an AI agent a context bundle with exact source citations instead of letting it rediscover the project every time.

> Status: 0.1.0 release candidate. Tested with automated unit, integration and plugin smoke tests (see [Testing](#testing)); not yet tested inside a live Obsidian desktop or mobile app. See [Limitations](#limitations).

## What it does

- **Indexes** the vault and, on desktop, local repositories in place (nothing is copied into the vault).
- **Extracts entities**: documents and heading sections; requirements, decisions, research and concepts; code files, functions, methods, classes, interfaces, types, enums and exported constants; test suites and tests.
- **Builds an evidence-backed graph** with four relationship origins, kept distinct everywhere:
  | Origin | Example | Status |
  |---|---|---|
  | structural | `handleLogin` calls `SessionManager.start`; a test exercises `isExpired`; a note links to a section | established |
  | explicit | frontmatter `implemented-by: [[session#SessionManager]]`, a code comment `@implements REQ-001`, or a link you add in the plugin | confirmed |
  | lexical | `REQ-001` written in a test; `` `SessionStore` `` in a note matches a unique symbol | established (or suggested when ambiguous) |
  | semantic | a research note and a function are similar in embedding space | suggested, until you confirm it |
- **Suggests** missing relationships from embedding similarity and lets you **review** them: see both passages and why they matched, then confirm (optionally changing the relationship type), reject or annotate. Similarity never becomes a fact on its own.
- **Queries**: hybrid search (exact, lexical, semantic), symbol lookup, neighbourhoods, multi-hop paths, impact analysis, similar entities, and a health report (requirements without tests or implementation, undocumented code, possibly outdated docs, decisions to check against each other, broken references).
- **Context bundles** for AI agents: the subject entities plus related requirements, decisions, research, tests, callers, dependencies and docs, each with the reason it was included and a `source@revision:path:lines` citation.
- **Never edits your files.** Relationships you add or approve are stored in the plugin's data.

## Install

Until it is in the community directory, install manually:

1. Download `main.js`, `manifest.json` and `styles.css` from a release (or run `npm install && npm run build`).
2. Copy them into `<your vault>/<config folder>/plugins/project-semantic-layer/` (the config folder is `.obsidian` unless you changed it).
3. Reload Obsidian and enable **Project Semantic Layer** under Settings → Community plugins.

Requires Obsidian 1.6 or later. External repositories need the desktop app.

## Quick start

1. Open Settings → Project Semantic Layer. The vault is indexed by default. To add a code repository, enter its absolute path under **Add a local repository**.
2. Run **Project Semantic Layer: Update index** from the command palette (it also runs automatically on startup and when files change).
3. Open **Project graph** (ribbon icon or command). Start at **Overview**, double-click a folder to see its files, double-click a file to see its symbols. Use **Search** to jump to any entity's neighbourhood.
4. Run **Review suggested relationships** to confirm or reject what the plugin found.
5. In a note or code file, run **Copy context bundle for entity at cursor**, or **Copy context bundle for a task…** and describe the task.

## Linking your project

The plugin infers a lot, but explicit links are what make the graph trustworthy. All of these are read, never written.

**Document types.** A note becomes a requirement, decision, research or concept through frontmatter `type:` (`requirement`, `adr`, `decision`, `research`, `concept`, …), a file name like `ADR-003-caching.md`, or its folder (`adr/`, `decisions/`, `requirements/`, `research/`, `concepts/`). A heading that starts with an identifier (`## REQ-001: Idle sessions expire`) becomes its own requirement entity.

**Identifiers.** Mentions of identifiers such as `REQ-001`, `ADR-12`, `NFR-3` anywhere (notes, code comments, tests) become references to the entity that defines them. Patterns and prefixes are configurable.

**Frontmatter relationships** (values: wikilinks, paths with an optional `#symbol`, identifiers or symbol names):

```yaml
implemented-by: ["[[src/auth/session.ts#SessionManager]]"]
verified-by: tests/session.test.ts
constrains: [[architecture#Session storage]]
informed-by: research/key-rotation.md
supersedes: ADR-002
```

Supported keys: `implements`, `implemented-by`, `verifies`, `verified-by`, `tests`, `constrains`, `constrained-by`, `informed-by`, `informs`, `supersedes`, `superseded-by`, `documents`, `describes`, `related-to`, `related`, `see`.

**Code comment tags** (compatible with the Code Graph plugin's tags):

```ts
/**
 * @implements REQ-001
 * @adr ADR-001
 * @tested-by tests/session.test.ts
 * @see docs/architecture.md#Session storage
 */
export class SessionManager { … }
```

Supported tags: `@implements`, `@requirement`, `@satisfies`, `@verifies`, `@tested-by`, `@adr`, `@decision`, `@informed-by`, `@research`, `@see`, `@depends-on`, `@documents`, `@docs`.

## Embeddings

Embeddings power similarity search and suggestions. Pick a provider in settings:

| Provider | Runs where | Notes |
|---|---|---|
| Built-in lexical (default) | In Obsidian | Offline, zero setup. Matches shared vocabulary after splitting identifiers (`refreshToken` ↔ "refresh the token"). It cannot match different wording for the same idea; results are labelled lexical. |
| Ollama | Your machine | `ollama pull nomic-embed-text` (Apache-2.0), endpoint `http://127.0.0.1:11434`, document prefix `search_document: `, query prefix `search_query: `. `qwen3-embedding:0.6b` (Apache-2.0) also handles code. |
| OpenAI-compatible | Your machine or a hosted API | Any server with `POST /v1/embeddings`: LM Studio, llama.cpp `--embedding`, vLLM, Text Embeddings Inference, or a hosted API. For code-to-prose retrieval, `jinaai/jina-embeddings-v2-base-code` (Apache-2.0) is the recommended permissive model. `scripts/embedding-server.py` serves it locally with `pip install fastembed`. |

Model licences matter if you use the plugin commercially: **Jina Code Embeddings (0.5B, 1.5B) and Salesforce CodeXEmbed / SFR-Embedding-Code are CC BY-NC 4.0 (non-commercial)**. The plugin ships no model; you choose and run one. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#3-embedding-model-research-licensing-matters-because-users-pick-and-run-the-model-the-plugin-bundles-none).

Every vector is stored with its provider, model, version and dimensions. Changing the model starts a new vector space; vectors from different models are never compared, even when their dimensions match. Similarity scores are not comparable across models either, so tune **Minimum similarity** per model (defaults: 0.35 lexical, 0.55 semantic).

## Commands

| Command | What it does |
|---|---|
| Open project graph | The graph workspace view |
| Review suggested relationships | The review workflow |
| Open entity panel | Sidebar showing the entity for the active note |
| Search project entities / Search and open source | Hybrid search across everything indexed |
| Show entity at cursor in graph | Neighbourhood of the symbol or section under the cursor |
| Copy context bundle for entity at cursor / for a task… | Markdown bundle with citations, for AI agents |
| Add relationship from entity at cursor | Explicit relationship, stored in plugin data |
| Show project health report | Gaps, possibly outdated docs, decision conflicts, broken references |
| Update index / Rebuild index from scratch / Cancel | Index maintenance |
| Compute embeddings / Find suggested relationships / Test embedding provider connection | Semantic engine |

File and editor context menus offer **Show in project graph** and **Copy project context bundle**.

## The graph

Five levels, all bounded by a node limit (default 300, most connected first) so a large repository never becomes a hairball:

- **Overview**: folders per source, with relationship counts between them.
- **Files**: files within a folder, relationships lifted to file level.
- **Symbols**: symbols within a file or folder, plus faded neighbours outside it.
- **Knowledge**: requirements, decisions, research and concepts, with the code they connect to.
- **Neighbourhood**: an entity and everything within 1 to 3 hops; double-click to expand further.

Filters cover entity types, relationship groups and origins; the sparkle button hides unreviewed suggestions. Line styles: solid = derived from source, accent = confirmed by a person, dotted = literal reference, dashed orange = suggestion. Right-click a node to open its source, show impact, copy a context bundle or add a relationship. Selecting an entity shows its content, location, metadata, relationships with evidence and similar entities.

## For AI agents

Agents use the same retrieval layer as the UI, without Obsidian internals. Three ways in:

- **Copy a context bundle** (commands above) and paste it into any agent.
- **Plugin API**: `app.plugins.plugins["project-semantic-layer"].api` (see [docs/AGENT-API.md](docs/AGENT-API.md)): `search`, `lookup`, `neighbourhood`, `paths`, `impact`, `similar`, `gaps`, `graph`, `contextBundle`, `contextBundleMarkdown`, `readSource`.
- **CLI** over the same core, for coding agents, CI and scripts: `npm run build:cli`, then `node dist/psl.cjs bundle /path/to/repo "modify the session management implementation"`.

An MCP server is a thin wrapper over the CLI's query service; it is not shipped yet to avoid running a server inside Obsidian.

## Privacy and security

- **Local by default.** With the default provider nothing leaves your device. No telemetry or analytics.
- **What can leave:** only if you configure an Ollama or OpenAI-compatible endpoint on another host *and* turn on **Allow sending content to this endpoint**, entity text (code and notes, capped per entity, default 2,000 characters) is sent there for embedding. Loopback endpoints (`localhost`, `127.0.0.1`) stay on your machine. The settings page states what leaves your device at the top.
- **What is stored:** the derived index and vectors in `<config folder>/plugins/project-semantic-layer/index/` (safe to delete or exclude from sync; rebuildable). Settings, your explicit relationships and review decisions in the plugin's `data.json`. An API key, if you enter one, is stored there in plain text.
- **Network calls** use Obsidian's `requestUrl` and go only to the endpoint you configure.
- **Files** are read, never modified. Symlinks in repositories are not followed. Only Obsidian's built-in Node access is used on desktop; there are no native dependencies.

Details: [docs/PRIVACY.md](docs/PRIVACY.md).

## Supported languages

| Language | Support |
|---|---|
| TypeScript, TSX, JavaScript, JSX (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) | Structural: functions, arrow functions, classes and methods, interfaces, types, enums, exported constants, object-literal members, `exports.x =` and prototype assignments; imports (incl. re-exports, `require`, dynamic import); calls; inheritance; JSX components; Jest/Vitest/Mocha `describe`/`it`/`test` blocks. |
| Markdown | Frontmatter, heading sections, wikilinks and Markdown links (with heading anchors), identifiers, inline-code symbol mentions, tags. |
| JSON, YAML, TOML | Whole-file config entities with identifier references. |

Other languages are skipped. The parser interface accepts new languages (e.g. a Tree-sitter-based parser) without changes elsewhere.

## Limitations

- **Call resolution is name-based**, not type-checked: direct calls, imports, re-exports, `this.method()`, and calls through annotated parameters, fields and `new` assignments resolve; dynamic dispatch, calls through inferred types and higher-order calls do not. tsconfig `paths` aliases other than `@/` and `~/` are not resolved.
- **Semantic quality depends on the model.** The built-in lexical model misses paraphrases by design. Retrieval with a real embedding model was not evaluated in this release (see [docs/EVALUATION.md](docs/EVALUATION.md)).
- **Staleness** ("possibly outdated docs") is tracked from your first index onwards, per entity content hash; it has no knowledge of earlier git history.
- **Main-thread work.** Indexing is time-sliced and cancellable but runs on Obsidian's UI thread; very large repositories (tens of thousands of files) may feel sluggish while indexing. Vector search is exact and comfortable up to roughly 50,000 entities.
- **External files** open in your editor through a URL template (VS Code by default) or the system default app; Obsidian cannot edit files outside the vault.
- **Mobile**: indexes the vault and shows the saved index; external repositories are desktop only. Not yet tested on a device.
- **Contradiction detection** between decisions is a heuristic (same constrained target, or high similarity) and is labelled as a hypothesis.
- Bundle size is about 0.9 MB (Cytoscape and Babel's parser).

## Testing

```sh
npm install
npm test          # 50 tests (Node 22+): parsers, indexing, resolution, embeddings, suggestions, review, queries, graph, bundles, evaluation, plugin smoke test
npm run lint      # eslint-plugin-obsidianmd recommended rules
npm run build     # type-check and bundle main.js
npm run build:cli && node dist/psl.cjs eval tests/fixtures/sample-project eval/sample-project.cases.json --embed lexical
```

The plugin smoke test loads the real plugin entry point against a mock Obsidian API in jsdom, indexes a vault plus an external repository, renders the graph at every level, confirms a suggestion in the review view and exercises the API.

## Development

```
src/core/       Obsidian-free engine: connectors, parsers, indexer, resolver, embeddings, suggestions, review, queries, graph, bundles
src/obsidian/   Plugin: engine wiring, views (graph, review, entity), settings, modals, navigation, API
src/cli/        Node CLI and evaluation harness
tests/          Vitest suites, fixtures and the plugin smoke test
eval/           Manually labelled retrieval cases
docs/           Architecture, privacy, agent API, evaluation
```

`npm run dev` rebuilds `main.js` on change. TypeScript 6 is used for type-checking because typescript-eslint does not support TypeScript 7 yet.

## Licence

MIT. Bundled third-party code: [Cytoscape.js](https://github.com/cytoscape/cytoscape.js) (MIT), [@babel/parser](https://github.com/babel/babel) (MIT), [picomatch](https://github.com/micromatch/picomatch) (MIT).
