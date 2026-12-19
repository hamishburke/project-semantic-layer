import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { runEvaluation, type EvalCase } from "../src/cli/evaluate";
import { LexicalHashProvider } from "../src/core/embeddings/lexical";
import { EmbeddingService } from "../src/core/embeddings/service";
import { ProjectQueryService } from "../src/core/query/service";
import { indexFixture } from "./helpers";

describe("retrieval quality on the manually labelled sample project", () => {
  it("meets the lexical baseline (regression guard; semantic models are evaluated with the CLI)", async () => {
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "eval", "sample-project.cases.json"), "utf8")) as EvalCase[];
    const { index } = await indexFixture();
    const emb = new EmbeddingService(new LexicalHashProvider());
    await emb.sync(index);
    const report = await runEvaluation(new ProjectQueryService(index, emb), cases);
    expect(report.recallAt5).toBeGreaterThanOrEqual(0.8);
    expect(report.mrr).toBeGreaterThanOrEqual(0.8);
    // The paraphrase case has no shared vocabulary: a lexical model is expected to miss it.
    expect(report.perCase.find((c) => c.name.startsWith("Query: log people out"))?.firstHitRank).toBeNull();
  });
});
