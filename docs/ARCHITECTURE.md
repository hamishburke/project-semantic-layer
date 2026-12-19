# Project Semantic Layer — architecture

Status: Phase 0 decision record. Kept in sync with the implementation; where they differ, the code wins and this file is a bug.

## 1. Shape of the system

```
 Sources ──► Connectors ──► Parsers ──► Entity store ──► Resolver ──► Relationship graph
 (vault, local repos)    (Markdown, TS/JS)  (+ raw refs)   (structural, lexical, explicit)
                                               │
                                               ├──► Embedding provider ──► Vector store (per embedding space)
                                               │                              │
                                               │                              ▼
                                               │                     Suggestion engine (semantic + lexical)
                                               │                              │
                                               ▼                              ▼
                                         Query service  ◄──── Review decisions (confirm / reject / annotate)
                                     (search, traverse, impact,
                                      gaps, context bundles)
                                         │            │
                             Obsidian UI (graph, review,     Agent API (plugin.api, CLI, future MCP)
                             details, commands)
```

Everything under `src/core` is plain TypeScript with no `obsidian` import, so it runs in the plugin, in tests and in the Node CLI (`scripts/psl.ts`). `src/obsidian` is a thin integration layer.

## 2. Key decisions

| Area | Decision | Why |
|---|---|---|
| Code parsing | `@babel/parser` (MIT, pure JS) with the `typescript` and `jsx` plugins, behind a `LanguageParser` interface. | Gives a full AST with exact locations for TS/TSX/JS/JSX with no WASM or native binaries. Obsidian releases ship only `main.js`, `manifest.json` and `styles.css`, so Tree-sitter would mean inlining ~1.5 MB of WASM per language. Tree-sitter stays a drop-in option for other languages via the same interface. |
| Doc parsing | Own heading-aware Markdown sectioniser (frontmatter, fenced code, wikilinks, Markdown links, IDs). | Sections follow the author's structure, not character limits. Small and fully testable. |
| Identity | Entity id = `sourceId:relPath#qualifiedSymbol` (code) or `#Heading/Sub` (docs). | Survives line shifts and reordering, so links and review decisions stay attached. Line ranges are refreshed on every index and re-resolved on navigation. |
| Storage | In-memory maps, persisted as JSON (entities, raw refs, manifests) plus one binary Float32 file per embedding space, under the plugin folder. User-authored data (explicit relations, review decisions, settings) lives in `data.json`. | No native deps (SQLite, LanceDB) that break installs or mobile. The index is derived and rebuildable; user decisions are not and are kept apart from it. |
| Vector search | Brute-force cosine over L2-normalised Float32 rows, per embedding space. | Exact, dependency-free, fast enough to ~50k entities (≈ 25 ms per query at 768 d). An ANN index can replace it behind `VectorStore` later. |
| Embedding spaces | Every vector is stored under a space key `provider:model@version/dims`. Queries only compare within one space; changing model starts a new space. | Two models with equal dimensions are not comparable. |
| Providers | `EmbeddingProvider` interface. Shipped: built-in lexical hashing (offline, no model), Ollama, any OpenAI-compatible endpoint (LM Studio, llama.cpp server, vLLM, hosted APIs). Remote hosts require an explicit consent toggle. | Model choice stays independent; a future project-specific model or learned projection plugs in as another provider or a post-processing step on a space. |
| Relationships | One `Relation` record with `origin` (structural / explicit / lexical / semantic) and `status` (established / suggested / confirmed / rejected), evidence list, confidence, timestamps, revision and content hashes at creation. | Facts, human assertions and model hypotheses stay distinguishable in storage, UI and API. Semantic similarity only ever creates `suggested`. |
| Incremental indexing | Per-file manifest (mtime, size, hash). Changed files are re-parsed; cross-file resolution reruns over stored raw references (map lookups, no parsing). Embeddings recompute only for entities whose content hash changed. | Targeted updates without a full rebuild. |
| Graph UI | Cytoscape.js (MIT) in a custom `ItemView`, with compound nodes for grouping and a hard node budget. | Mature, no WebGL requirement, supports compound nodes needed for overview → file → symbol drill-down. |
| Agent access | `ProjectQueryService` exposed as `app.plugins.plugins["project-semantic-layer"].api`, plus a Node CLI over the same core. Context bundles render to Markdown or JSON with citations. | One retrieval API for UI, agents and a future MCP wrapper, without running a server inside Obsidian now. |
| External sources | Local repos read through Node `fs` on desktop only (guarded by `Platform.isDesktopApp`); files are read in place, never copied into the vault. Git revision read from `.git/HEAD` and refs, no `git` binary needed. | Keeps original identity and location; works without extra installs. Mobile falls back to vault-only indexing. |

## 3. Embedding model research (licensing matters because users pick and run the model; the plugin bundles none)

| Model | Licence | Notes | Verdict |
|---|---|---|---|
| Jina Code Embeddings 0.5B / 1.5B | CC BY-NC 4.0 | Qwen2.5-Coder base, 896/1536 d, strong code↔text retrieval. | Fine for personal/non-commercial use; not safe to recommend as a default for commercial projects. |
| CodeXEmbed / SFR-Embedding-Code 400M, 2B | CC BY-NC 4.0, "research purposes only" | Strong benchmark results. | Not a default. Users may configure it themselves. |
| jina-embeddings-v2-base-code | Apache-2.0 | 161M params, 768 d, 8k context, ONNX available. Trained on code/docstring pairs. | **Recommended permissive code↔text default** via an OpenAI-compatible local server. Used for the evaluation in `eval/`. |
| nomic-embed-code | Apache-2.0 | 7B, query prefix required. High quality but heavy. | Optional for users with a GPU. |
| nomic-embed-text v1.5 | Apache-2.0 | 137M, in Ollama by default; general text, handles code moderately. | Easiest Ollama default. |
| Qwen3-Embedding 0.6B | Apache-2.0 | Multilingual incl. code, available in Ollama. | Good Ollama alternative. |

Query/document prefixes differ per model (e.g. nomic needs `search_query:` / `search_document:`). Providers carry optional `queryPrefix` / `documentPrefix` settings so asymmetric models work correctly.

## 4. What existing plugins cover

- **Code Graph** (0-BSD): Tree-sitter import/call/inheritance graph for TS/JS/Python inside the vault, comment tags (`@see`, `@tested-by`, `@adr`) as edges. No embeddings, no review workflow, no external repos. We reuse the comment-tag idea (compatible tags) and differ on evidence, review and retrieval.
- **Why Graph / Code Space**: decision- and note-centric graph views; no structural code parsing. We borrow the "why" framing (decisions as first-class entities).
- **Obsidian core graph**: note-level links only, the hairball problem we avoid with levels and budgets.

## 5. Key technical risks

1. **Embedding quality is the product.** A lexical fallback cannot bridge vocabulary gaps; cross-modal retrieval needs a real code/text model. Mitigation: provider abstraction, a labelled evaluation set (`eval/`) and honest labelling of lexical vs semantic results.
2. **UI-thread blocking.** Obsidian plugins run on the renderer thread. Mitigation: time-sliced indexing (yield every ~10 ms), bounded batches for embeddings, cancellation tokens. A Web Worker for parsing is the next step if large repos stutter.
3. **Memory.** Full-text storage is capped per entity (previews); vectors at 768 d cost ~3 KB each. Documented ceiling ~50k entities.
4. **Community review.** Node `fs` use normally implies `isDesktopOnly: true`. We guard it at runtime to keep a mobile fallback; if review insists, flip the flag (one line).
5. **Call resolution without a type checker** is name-based (local scope, imports, `this.` methods). It is precise for direct calls and misses dynamic dispatch. Relations carry the resolution method as evidence so users can judge.
6. **Sync bloat.** The derived index sits in the plugin folder; vault sync tools may copy it. It is rebuildable and documented as safe to exclude.

## 6. Implementation notes (0.1.0)

- **Call resolution** uses lightweight type hints in addition to imports: parameter and field annotations (`store: SessionStore`), constructor parameter properties and `const x = new Foo()` let `x.m()` resolve to `Foo.m`. Unresolvable calls (library, dynamic) are dropped rather than guessed.
- **JavaScript patterns**: object-literal members (`const api = { start() {} }`), `exports.x = function`, `Foo.prototype.m = …` become entities.
- **Fallback parsing**: when Babel cannot recover from a syntax error, top-level declarations are found by pattern and flagged `approximate`.
- **Timestamps**: entities parsed in the same run share one timestamp, so "possibly outdated docs" only appears when code changes in a later run than the doc.
- **Tooling**: TypeScript 6 for type-checking (typescript-eslint does not support TypeScript 7 yet); `eslint-plugin-obsidianmd` recommended rules pass with two warnings (declarative settings API not adopted yet; `globalThis` used in the Obsidian-free core).
- **Testing without Obsidian**: the plugin entry point is exercised in jsdom against a small mock of the Obsidian API (`tests/smoke`), including Cytoscape rendering into a stubbed canvas.
