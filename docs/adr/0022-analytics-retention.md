# ADR-0022: Playwright analytics retention

- Status: Proposed
- Date: 2026-12-18
- Supersedes the manual retention described in [ADR-0013](0013-flaky-test-analytics.md).

## Context

Each upload adds a row per test. An unbounded history grows the SQLite
database and increases the work needed to recompute trends. A row limit
could truncate a large suite. A global run limit could erase an infrequently
tested project's history.

## Decision

Keep the most recent 100 nonempty uploads per Playwright project by
default. Set `QA_AGENT_ANALYTICS_MAX_RUNS` to a positive integer within
SQLite's signed 64-bit range. Invalid values fall back to 100.

Assign a new ID to each upload, even if the label and timestamp repeat.
Use insertion order to rank runs. Within the same transaction, prune only
projects present in that upload. Tests without a project name or ID share
the unnamed project. Disabling `FEATURE_ANALYTICS` prevents ingestion and
pruning.

## Consequences

On the first ingest after upgrade, group legacy results within each project
by ingestion timestamp and run label. Older uploads sharing both values
cannot be distinguished, so their rows stay together.

Trends, failure clusters and flakiness scores use the retained rows.
Lowering the limit takes effect on the next upload for each project.
Raising it cannot restore deleted results. Back up existing databases
before upgrading if older results are needed. SQLite can reuse freed
pages without immediately shrinking the database file.
