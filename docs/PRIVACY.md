# Privacy and security

Source code and project notes can be sensitive. This page states exactly what the plugin reads, stores and sends.

## Reads

- Files in the vault with supported extensions (Markdown, TS/JS, JSON/YAML/TOML), excluding the Obsidian config folder and your exclude patterns.
- On desktop, files in local repositories you add in settings, read in place through Node's `fs`. Symlinks are not followed. Files above the size limit (default 512 KB) are skipped.
- `.git/HEAD` and refs, to record the current commit. The `git` binary is never run.

The plugin never writes to, renames or deletes any of these files.

## Stores

| What | Where | Notes |
|---|---|---|
| Derived index (entities with bounded text excerpts, raw references, file manifests, suggestions) | `<config folder>/plugins/project-semantic-layer/index/snapshot.json` | Rebuildable from the sources. Safe to delete or exclude from sync. |
| Embedding vectors | `index/vectors.json` and `index/vectors.bin` | One space per provider/model/version. Rebuildable. |
| Settings, relationships you added, review decisions | `<config folder>/plugins/project-semantic-layer/data.json` | Not rebuildable: back it up with your vault. Contains an API key in plain text if you entered one. |

Excerpts are capped per entity (default 4,000 characters). If your vault is synced (Obsidian Sync, iCloud, git), these files are synced like any other plugin data unless you exclude them.

## Sends

| Provider | Network traffic |
|---|---|
| Off | None |
| Built-in lexical (default) | None |
| Ollama / OpenAI-compatible on `localhost`, `127.0.0.1` or `::1` | HTTP to that local process only; nothing leaves the machine |
| Ollama / OpenAI-compatible on any other host | Blocked until you turn on **Allow sending content to this endpoint**. Then, for each entity to embed: its kind, symbol name, path, doc comment and content excerpt (default up to 2,000 characters), batched (default 16 per request). Search queries you type are also sent when semantic search runs. |

Requests go through Obsidian's `requestUrl` to the endpoint you configure and nowhere else. There is no telemetry, analytics, crash reporting or update check.

## Threat notes

- An index snapshot contains excerpts of your code and notes; treat it like the source.
- Remote embedding providers receive code. Check their retention and training policies before consenting.
- Context bundles copied to the clipboard contain source excerpts; you decide where to paste them.
- The plugin's dependencies are bundled at build time (Cytoscape.js, @babel/parser, picomatch); there is no runtime code download.
