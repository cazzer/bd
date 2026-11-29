# Proposal

## Why

The brain server is getting an admission check: `/ingest/recorder`, `/vocabulary/slice` and `/mcp` will need a client token unless the request comes from a loopback peer with a loopback `Host`. Today's setup (recorder and server on one Mac) stays exempt. A brain in docker compose on the Mac, or on a tailnet host, is not a loopback peer, so the recorder can't reach it without a token.

## What Changes

1. **Optional token.** The recorder sends `Authorization: Bearer <token>` only when a token is set. Sources, first match wins:
   - `--token`
   - `BREAKDOWN_TOKEN`
   - a `token` key in the recorder's settings file. The menu-bar app does not inherit a shell environment, so this is how the app gets one.
2. **One server for both routes.** The same header goes on `/vocabulary/slice`. The slice URL is derived from the ingest URL's origin, so one setting points both at one server.
3. **A visible "needs a token" state.** A 401 or 403 from ingest shows "needs a token" in the menu and the status panel, instead of looking like an outage. Unsent text is kept and retried, like any retryable failure. A 401 or 403 from the slice falls back like any other slice failure.

The token is minted on the brain host with `pnpm -s client-token create recorder --scope agent`. The recorder never logs it.

Rejected: reading the token from the Keychain. That's a heavier dependency for a per-machine setting stored beside others, and it can be added later without changing the sources above.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `meeting-recorder` (from `add-meeting-recorder`, not yet archived): adds the optional bearer token and the needs-a-token state.

## Impact

- Swift only (`apps/recorder`):
  - `IngestClient` moves into RecorderCore with an injectable fetch, so header and status handling are unit-tested.
  - `DeliveryOutcome` gains `unauthorized`, and `Batcher` tracks `needsToken`.
  - `RecorderSettings` gains `token`.
- No server change here. The admission check lands with the release crew's merge.
