# scripts/

Ad-hoc tools, kept out of the application. **Nothing here is imported by the app,
run by CI, or copied into a Docker image.** Each one is run by hand, by a person
who knows why.

They were sitting loose at the repository root until they were collected here.

## Before you run any of them

Every script reads `backend/.env` for its credentials, which means:

- **they talk to whatever `backend/.env` points at** — in this project that is a
  remote database and live third-party APIs, not a local sandbox;
- **they spend real API quota**;
- there is no dry-run flag.

Check which environment `backend/.env` points at before running anything.

## What each one does

| Script | Purpose | Touches |
|---|---|---|
| `signalhire_check.py` | Quick auth and connectivity check against the SignalHire API. The light one — start here when SignalHire looks broken. | SignalHire API |
| `signalhire_test_search.py` | The full end-to-end search flow the app relies on, run from outside the app. | SignalHire API |
| `signalhire_probe_search.py` | Sends minimal requests to likely endpoints to work out SignalHire's Search API contract. Exploration, not a test. | SignalHire API |
| `test.py` | Pulls company and contact data from Apollo by domain. | Apollo API |
| `deploy.sh` | Deployment helper. See `CI_CD.md`. | the server |

## Why they are worth keeping

When an enrichment provider stops answering, these tell you within a minute
whether the fault is **theirs or ours** — a question that otherwise costs hours
of reading application logs.

## Adding one

Put it here, not at the repository root, and add a row to the table above. If a
script writes to a database, say so in its header comment and in the table.
