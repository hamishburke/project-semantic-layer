# Retrieval evaluation

Success is measured by retrieval on manually verified code/documentation pairs, not by how the graph looks.

## Dataset

`eval/sample-project.cases.json`: 12 cases over `tests/fixtures/sample-project` (a small session-management service with requirements, an ADR, architecture notes, research, code and tests), labelled by hand:

- 5 document-to-code (requirement, architecture section, research note, ADR section → the code that realises them),
- 4 code-to-document (function or class → requirement, research, ADR),
- 3 free-text queries, including one paraphrase with no shared vocabulary ("log people out after a period of inactivity" → `isExpired`, `SessionManager.touch`).

Metrics: recall@5, recall@10 and mean reciprocal rank, over `similar()` for entity cases and semantic `search()` for queries, restricted to the other modality.

## Results (2026-12-19)

| Embedding space | Recall@5 | Recall@10 | MRR | Notes |
|---|---|---|---|---|
| Built-in lexical (`lexical-hash:token-hash@1/1024`) | 0.847 | 0.917 | 0.875 | Misses the paraphrase query entirely, as expected |
| jina-embeddings-v2-base-code | not run | | | Model weights could not be downloaded in the build environment |

The lexical result is high because the fixture is small and its docs reuse identifiers from the code. It is a regression guard (`tests/eval.test.ts`), not evidence of semantic quality.

## Running it with a real model

```sh
# Ollama
ollama pull nomic-embed-text
node dist/psl.cjs eval tests/fixtures/sample-project eval/sample-project.cases.json --embed ollama:nomic-embed-text

# jina-embeddings-v2-base-code behind the bundled OpenAI-compatible server
pip install fastembed && python scripts/embedding-server.py --port 8089 &
node dist/psl.cjs eval tests/fixtures/sample-project eval/sample-project.cases.json --embed openai:jinaai/jina-embeddings-v2-base-code@http://127.0.0.1:8089/v1
```

Add cases from your own project in the same format (entity ids come from `psl search` or the entity panel). A useful next dataset is 30 to 50 pairs from a real repository whose docs were written separately from its code.
