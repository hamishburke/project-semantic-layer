# Configuration reference

All settings are under Settings → Project Semantic Layer. Changes to sources and indexing apply on the next **Update index**.

## Sources

| Setting | Default | Meaning |
|---|---|---|
| Index this vault | on | Notes and code files inside the vault |
| Vault folders to exclude | none | Globs relative to the vault root, one per line |
| Local repositories | none | Desktop only. Each has an id (used in entity ids), a name, an absolute path and an on/off switch |
| Exclude patterns | `node_modules`, `.git`, `dist`, `build`, `coverage`, lock files, `*.min.js`, `*.d.ts`, … | Applied to every source; a bare name matches that folder anywhere |

## Indexing

| Setting | Default | Meaning |
|---|---|---|
| Update automatically | on | Watch for changes and re-index changed files after a short delay |
| Periodic rescan (minutes) | 0 (off) | Full incremental scan on a timer, for changes the watcher misses |
| Identifier patterns | `\b(?:REQ\|FR\|NFR\|US\|SPEC\|ADR\|RFC\|DEC\|RES)-\d+\b` | Regular expressions for identifiers |
| Identifier prefixes | REQ, FR, NFR, US, SPEC → requirement; ADR, RFC, DEC → decision; RES → research | Which entity type a heading or file starting with that identifier becomes |
| Maximum file size (KB) | 512 | Larger files are skipped |
| Maximum files per source | 20,000 | Safety limit |

## Embeddings and suggestions

| Setting | Default | Meaning |
|---|---|---|
| Provider | Built-in lexical | Off, built-in lexical, Ollama, or OpenAI-compatible |
| Endpoint, Model | `http://127.0.0.1:11434`, `nomic-embed-text` | For Ollama / OpenAI-compatible |
| API key | empty | Hosted APIs only; stored in plain text in `data.json` |
| Query prefix, Document prefix | empty | For asymmetric models (nomic: `search_query: ` / `search_document: `) |
| Allow sending content to this endpoint | off | Required before any request to a non-loopback host |
| Embed automatically after indexing | on | Embeds only entities whose content changed |
| Batch size | 16 | Entities per request |
| Maximum entities per run | 5,000 | Later runs continue where a run stopped |
| Minimum similarity | 0.35 (lexical) / 0.55 (semantic) | Suggestions below this are not shown; tune per model |
| Suggestions per entity | 3 | |
| Find suggestions after embedding | on | |

## Navigation and graph

| Setting | Default | Meaning |
|---|---|---|
| External editor link | `vscode://file/{path}:{line}` | How files outside the vault open. Empty = system default app. Other editors: `cursor://file/{path}:{line}`, `idea://open?file={path}&line={line}` |
| Graph node limit | 300 | Larger views show the most connected nodes and say so |
