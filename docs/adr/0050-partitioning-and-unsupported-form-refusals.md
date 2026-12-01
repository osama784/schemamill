# 0050 — Partitioning and unsupported form refusals

- Status: Accepted
- Date: 2026-12-01

## Context

PostgreSQL expresses table partitioning and inheritance through several DDL forms that
the canonical model could not previously represent: `PARTITION BY` (range, list, hash),
`PARTITION OF` with a bound, `LIKE`, `INHERITS`, `ALTER TABLE ... ATTACH PARTITION`,
`ALTER TABLE ... DETACH PARTITION`, and the non-transactional
`DETACH PARTITION ... CONCURRENTLY` / `FINALIZE` pair. Importing these forms by
silently dropping the unsupported parts produces a model that looks complete but
quietly diverges from the source database.

ADR 0046 and ADR 0047 deferred the partition/inheritance import surface to a later
slice. This slice is that later slice.

## Decision

1. The canonical `Table` carries three explicit-only fields:
   - `partition` — the partitioning strategy (`range`, `list`, `hash`) and key columns.
   - `partitionOf` — the parent table identity and the child's `PartitionBound`
     (`default`, `range`, `list`, or `hash`).
   - `unsupportedForms` — a refusal carrier recording each form the importer could
     not faithfully model, with its kind, detail, and source position.

2. `LIKE`, `INHERITS`, and `ALTER TABLE ... PARTITION BY` are refused **by name**:
   the importer emits an exact diagnostic and a marker on the table rather than
   partially importing them. A refused form is never silently dropped. The
   `ALTER TABLE ... PARTITION BY` form is absent from the installed
   `libpg-query` 18.1.5 grammar, so its `AT_Partition` branch is a defensive
   forward-compatibility seam verified by a synthetic unit test, not behavior
   derived from a parsed statement.

3. These refusals reuse the existing, family-independent `render-refusal` hazard.
   No new hazard family is introduced. Per ADR 0007,
   `DETACH PARTITION ... CONCURRENTLY` and `DETACH PARTITION ... FINALIZE` are
   modelled as non-transactional standalone steps, not folded into a transaction.

## Consequences

- The model can round-trip partition metadata and record precisely which source
  forms it refused, so generated diffs and review stay honest about coverage.
- Consumers of `Table` gain three optional fields; explicit-only semantics mean an
  absent field carries no implicit meaning and old serialized workspaces remain
  valid.
- Import diagnostics gain stable, name-based messages for the three refused forms.
- No new hazard family is added to the plan model; `render-refusal` is reused.
