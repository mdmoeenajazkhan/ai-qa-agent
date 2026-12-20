# ADR-0022: Versioned title CSV for saved runs

- Status: Proposed
- Date: 2026-12-20

## Context

Reporting exports flatten some fields and use display IDs that may repeat.
An edited report cannot reliably identify which saved case to update.

## Decision

Keep report exports unchanged. Both frontends offer a separate editable
UTF-8 CSV for a clean saved run. The first row identifies the format and
database/run; each case row carries its storage ID and version. Only the
title is editable. Bound the input before parsing, reject malformed file
framing before writes, and report invalid, conflicting and duplicate
identities by physical line. Valid independent rows still apply.

Use a version-conditioned update, preserve other fields, and leave
unchanged cases at their current version. Similarity-based duplicate
reviews in ADR-0014 remain separate: re-import never creates cases, and
similarity is not a substitute for an exact case identity.

## Consequences

The legacy report cannot be re-imported. Edit the newer file rather than
converting old reports. A missing or stale case is skipped, not created.
