# Spec Delta

## ADDED Requirements

### Requirement: Optional bearer token

When a token is configured, the recorder SHALL send `Authorization: Bearer <token>` on every request to the brain server: ingest and the vocabulary slice. The token SHALL come from the `--token` argument, else the `BREAKDOWN_TOKEN` environment variable, else the `token` key of the settings file. An empty or whitespace-only value SHALL count as unset. With no token, the recorder SHALL send no `Authorization` header. The recorder SHALL NOT write the token to its logs or output.

#### Scenario: No token, loopback server
- **WHEN** no token is configured
- **THEN** requests carry no `Authorization` header, as before

#### Scenario: Token in the settings file
- **WHEN** the settings file has `"token": "abc"` and neither the argument nor the environment variable is set
- **THEN** ingest and slice requests carry `Authorization: Bearer abc`

#### Scenario: The argument wins
- **WHEN** `--token x` is given and `BREAKDOWN_TOKEN` is `y`
- **THEN** requests carry `Authorization: Bearer x`

### Requirement: An unauthorized brain is shown, not silently retried

When the brain answers an ingest request with 401 or 403, the recorder SHALL show that it needs a token in the menu and the status panel, and SHALL keep the unsent text for retry. A later successful delivery SHALL clear the state.

#### Scenario: Server requires a token the recorder lacks
- **WHEN** ingest answers 401
- **THEN** the menu shows that the brain needs a token, and the batch stays pending

#### Scenario: Slice refused
- **WHEN** the vocabulary slice answers 403
- **THEN** the recorder uses its last vocabulary or the fallback list, as for any slice failure
