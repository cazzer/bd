// `pnpm ingest:vocabulary` (transcription-vocabulary, task 2.3): mines every
// written node in the brain for transcription vocabulary and writes the kept
// terms as `vocabulary_term` nodes under `source_system = 'vocabulary'`, in
// one ingest run (vocabulary.ts `mineVocabulary`). Idempotent: a re-run on
// unchanged content reports every term unchanged. Deterministic, no model.
//
// A script, not a library: nothing connects at module scope. Run it after a
// big ingest (inbox pass, repo import); the recorder's slices report when it
// last ran (`minedAt`).

import { performance } from "node:perf_hooks";
import { createDb, createPool, resolveDatabaseUrl } from "@breakdown/db";
import { mineVocabulary, VOCABULARY_SOURCE_SYSTEM } from "./index.js";

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    console.error("usage: pnpm ingest:vocabulary   (takes no arguments)");
    process.exitCode = 2;
    return;
  }
  const pool = createPool(resolveDatabaseUrl());
  const db = createDb(pool);
  try {
    const started = performance.now();
    // actor = the pnpm script name a person actually types.
    const result = await mineVocabulary(db, { actor: "ingest:vocabulary" });
    const took = `${Math.round(performance.now() - started)} ms`;
    console.log(
      `[ingest:vocabulary] scanned ${result.sourcesScanned} written nodes; kept ${result.termsKept} terms ` +
        `(${result.byKind.acronym} acronyms, ${result.byKind.proper} proper, ${result.byKind.phrase} phrases); ` +
        `${result.termsZeroed} no longer found (kept with source_count 0) in ${took}`,
    );
    console.log(
      `[ingest:vocabulary] term nodes: ${result.created} created, ${result.updated} updated, ${result.unchanged} unchanged ` +
        `(source_system=${VOCABULARY_SOURCE_SYSTEM}, ingest run ${result.ingestRunId})`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[ingest:vocabulary] failed:", err);
  process.exitCode = 1;
});
