# Tasks

## 1. Token and header (RecorderCore)

- [x] 1.1 `RecorderAuth.token(arguments:environment:settings:)` (argument, then env, then settings; blank is unset) and `authorize(_:token:)`; `RecorderSettings.token`; verify unit tests for order, blank values, and no header without a token
- [x] 1.2 `IngestClient` in RecorderCore with injectable fetch and token; 401/403 → `DeliveryOutcome.unauthorized`; `Batcher` keeps the batch, backs off, and sets `needsToken` until a delivery succeeds; `VocabularyClient` sends the header and treats 401/403 as a failure; verify unit tests: header on both clients, 401 → unauthorized + pending kept + `needsToken`, cleared on success, slice 403 → fallback

## 2. App

- [x] 2.1 `main.swift` resolves the token (replay's `--settings` file counts), passes it to ingest and slice; menu and panel show "needs a token" from `DeliveryStatus.needsToken`; README documents `--token`, `BREAKDOWN_TOKEN`, `token`, and the mint command; verify `swift build` and a replay against a stub server that answers 401 prints the needs-a-token problem (no audio devices)
  - 2026-11-29: `BREAKDOWN_TOKEN` set, replay of a synthetic fixture against a local stub answering 401: all 7 ingest attempts and the slice carried `Authorization: Bearer`; delivery reported "the brain server refused the token (HTTP 401)…", the slice fell back, and the text stayed unsent (`delivered: NO`). The menu line is driven by the same `needsToken` status (not opened here: no app launch)

## 3. Checks

- [x] 3.1 `pnpm recorder:test`, `openspec validate recorder-token-auth --strict`
  - 87 RecorderCore tests pass (5 new); validate passes
