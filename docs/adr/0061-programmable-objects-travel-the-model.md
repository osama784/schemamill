# 0061 — Programmable objects travel the model

**Date/Status:** 2026-12-19 · accepted

> Numbering note: this decision is numbered 0061, not the 0051 named in the design brief.
> ADR 0051 (`alter-policy-in-place.md`) and ADRs 0052–0060 landed after that design pass;
> `docs/adr/README.md:3,5` requires sequential numbering and immutable ADRs, so the next free
> number is 0061. Every reference in this ADR uses 0061.

## Context

Functions, procedures, triggers, and rules are first-class PostgreSQL schema objects, yet the
canonical model carried none of them: a dump or live catalog containing them lost those objects
on import, so they could never be diffed, planned, or rendered, and a model-built schema could
not round-trip one that had them. [ADR 0042](./0042-object-privileges-travel-the-model.md):87
explicitly deferred "ACLs on ... functions"; [ADR 0047](./0047-generated-columns-and-storage-parameters-travel-the-model.md):19
named "rules, triggers, statistics objects, and expression bodies" as unmodeled dependents that
stay a residual. This slice consumes those two deferrals for the programmable-object families
and leaves every other deferral standing.

PostgreSQL 13–18 expresses these objects through DDL forms whose fidelity differs: `CREATE
FUNCTION`/`CREATE PROCEDURE` bodies are opaque text; `pg_get_functiondef` supplies canonical DDL
that is not byte-identical to author input; triggers have version-dependent `OR REPLACE` rules;
rule actions cannot be extracted byte-faithfully from the parser AST because `RuleStmt.actions`
and the DML nodes carry no source location. A durable decision was needed on which objects and
attributes become model state, how identity and ordering work, which forms are named refusals,
where their plan steps sit, and what stays deferred.

The human ruled on 2026-12-16 (factory-supply) that **action-bearing rules may be refused
rather than modeled** (the brief's reserved scope question): only `DO INSTEAD NOTHING` rules are modeled
end to end, and every other rule is a typed refusal by name (an action-free non-INSTEAD rule, which
PostgreSQL discards, is a named skip), with a [ADR 0050](./0050-partitioning-and-unsupported-form-refusals.md)
precedent. No design rework followed that ruling; this ADR records it.

## Decision

1. **Three optional top-level arrays.** `Model` gains `routines?: readonly Routine[]`,
   `triggers?: readonly Trigger[]`, and `rules?: readonly Rule[]`, each canonically sorted by its
   identity key and omitted when absent. A `Routine` covers functions and procedures under one
   `kind: 'function' | 'procedure'` discriminator.

2. **Identity and canonicalization.** A routine is identified by `(schema, name, canonical input
   argument type strings)`. One canonicalization algorithm resolves each argument type through the
   parser's canonical `TypeName.names` (`pg_catalog.<name>`), discards type modifiers, excludes
   `OUT`/`TABLE` parameters, includes `IN`/`INOUT`/`VARIADIC`, and ignores argument names and
   defaults. The same spelling is pinned in DROP, COMMENT ON, and golden output on both PG13 and
   PG18. A trigger or rule is identified by `(table schema, table name, name)` for **table-targeted
   forms only**.
   `INSTEAD OF` triggers (view-only) and rules whose target relation does not resolve to a modeled
   table are refused by name; a view-target identity variant is deferred.

3. **Opaque bodies and a normalized option surface.** Function/procedure bodies are opaque
   verbatim text (`Routine.body`, `bodyKind: 'as'` for `AS $$…$$` and `AS 'lib','sym'`). The
   modeled options are enumerated: `language`, `volatility`, `strict`, `security`, `parallel`,
   `cost`, `rows`, `support`, `set`, `window`, `leakproof`, plus parameter modes, names, types and
   defaults and `returnType`. Option defaults are normalized explicitly (`volatile`, `strict
   false`, `security invoker`, `parallel unsafe`, default `cost`/`rows`) so a dump import and a
   catalog read agree. Any other `DefElem` (including `transform`) and SQL-standard `sql_body`
   (PG14+) become named `unsupportedForms` refusals. An `OR REPLACE` that renames an
   already-assigned input argument or changes multiple OUT names is refused by name at import
   with exact diagnostics; removing an existing parameter default is refused at plan time by
   `RoutineReplaceError` (pinned by `an in-place routine change PostgreSQL cannot replace
   refuses the plan`), and unknown new properties are never silently dropped.

4. **Canonical DDL is not author bytes.** `pg_get_functiondef`, `pg_get_triggerdef`, and
   `pg_get_ruledef` (with `pretty = false`) supply canonical DDL for opaque fields. Catalog DDL is
   canonical, **not byte-identical to author input**; this is a recorded property, not a fidelity
   claim. The model keeps opaque fields as the source wrote them on import and normalizes option
   defaults so the two paths agree on modeled meaning.

5. **Rules: DO INSTEAD NOTHING only.** PostgreSQL discards an action-free rule that is not
   `INSTEAD` (`rewriteDefine.c`: "discard rule if it's null action and not INSTEAD"), so only
   `DO INSTEAD NOTHING` rules are modeled end to end; an action-free `DO ALSO`/`DO NOTHING` rule
   is a named skip, never a modeled phantom. A rule with actions is an `unsupportedForms`
   refusal with an exact diagnostic; the parser gives rule actions no location and the importer
   re-parses whole lexer slices including comments and a trailing `;`, so a
   `stmt_location`/`stmt_len` self-equality check proves nothing about `pg_get_ruledef` parity
   and there is no verified-slice path. Canonical rule-action text and dump↔catalog parity for
   action-bearing rules are deferred.

6. **Dependencies and plan order.** A trigger depends on its table and its declared routine,
   resolved as the zero-argument overload (PostgreSQL looks a trigger function up with zero
   arguments), so a surviving trigger whose `f()` is dropped refuses even when `f(int)`
   survives. A `DO INSTEAD NOTHING` rule depends on its table only. No text scan or guessed
   edges are added: column defaults and generated expressions stay opaque text, `View.dependsOn`
   admits only `view | relation`, and `generated-rewrite.ts` scans expressions conservatively.
   Consequently this slice does **not** promise a typed refusal for those references: a routine
   dropped while such a reference survives can fail at apply with PostgreSQL's RESTRICT
   behavior, and that limitation is a named residual. Six new transactional step kinds —
   `create-routine`, `drop-routine`, `create-trigger`, `drop-trigger`, `create-rule`,
   `drop-rule` — come from a deterministic stable topological pass at exact slots:
   `create-routine` after `create-extension` before every table phase; `drop-rule`/`drop-trigger`
   after view drops and before table drops; `drop-routine` after table phases and view
   creates/replaces, immediately before the comment phase; and `create-trigger`/`create-rule`
   after table creates and foreign-key adds. A run of routine creates renders inside
   `SET check_function_bodies = false;` … `RESET check_function_bodies;` (pg_dump's own posture):
   a SQL-language body is validated at CREATE time, and phase 1c precedes the tables it may
   reference. Routine revokes join phase 3b and grants/owners phase 18b. Dangling references and
   cycles raise a typed `ProgrammableDependencyError` before any step; there is no CASCADE, and
   a plan guard fails if a trigger drop/create pair lands in different transaction groups.

7. **Ownership, grants, and the explicit revoke marker.** Routines carry `owner?: string`,
   `comment?: string`, and `privileges?: readonly RoutinePrivilege[]`, where
   `RoutinePrivilege = Grant & { action: 'grant' | 'revoke' }`. The explicit action is required
   because functions default to `PUBLIC EXECUTE`: a NULL `proacl` is the default ACL and states
   nothing, while a non-default ACL that lacks `PUBLIC`'s EXECUTE materializes a
   `revoke EXECUTE FROM PUBLIC` marker (and one that lacks the owner's EXECUTE does the same for
   the owner), so applying the model can reproduce a revocation. Canonical ordering follows [ADR 0042](./0042-object-privileges-travel-the-model.md):30
   with `action` as the final tie-break; no grantor is modeled and a non-owner grantor stays the
   named import skip of ADR 0042:54-57. No plan-time role-existence check is added. Because the
   existing `Grant` plumbing rebuilds only four keys and fails closed on unknown keys, dedicated
   copy/sort/serializer/parser/mapper functions carry `action` without changing table or sequence
   grant bytes. `Routine.replace` is a declaration flag only, excluded from structural equality,
   never populated by catalog introspection, and serialized only when `true`. Grants/ALTER OWNER
   on triggers and rules stay named skips; triggers and rules carry `comment?: string` only.
   This **supersedes ADR 0042:87's function-ACL deferral for routines only**; its deferrals for
   views, matviews, extensions, schemas, and row-level security stand.

8. **Generalized refusal carrier.** The `refuse-unsupported-form` step carries a polymorphic
   `UnsupportedFormTarget` (`table | routine | trigger | rule`). The **table branch delegates to
   the existing helpers**, preserving ADR 0050's byte-exact table diagnostics under both importer
   and renderer; new targets get their own identity renderer. Three identity spellings are pinned
   separately: the step identity, the hazard key (which keeps a `table` field only for the table
   variant), and quoted-render versus raw-CLI diagnostic text. The guard order at `render.ts:497`
   is preserved. New `render-refusal` hazard entities are added without a tenth hazard kind.
   The four unguarded target branches become exhaustive switches with `assertNever`.

9. **Catalog read side.** Introspection is version-gated and explicit about decompilation:
   `pg_proc` is filtered to `prokind in ('f','p')`; `prosqlbody` exists since PG14, so the PG13
   query never selects it, and on PG14+ a single-statement SQL-standard body keeps the dump
   importer's named refusal on its draft, while a multi-statement `BEGIN ATOMIC` block is named
   and skipped: `pg_get_functiondef` deparses it with one `;` per statement, which the dump
   splitter would cut. Aggregates and window functions are excluded
   with a named diagnostic in both read paths (a `WINDOW` function is `prokind = 'w'`).
   `pg_trigger` excludes `tgisinternal = true`; `pg_rewrite` excludes view `_RETURN` rules and
   internal dependencies, each with a named diagnostic. Owner and ACL come from
   `proowner`/`proacl` via `pg_get_userbyid` and the explicit revoke marker; a live
   `introspection`/`crossImportChecks` pair proves dump↔catalog equality for the modeled subset.

10. **Compatibility.** Workspace files stay bare model JSON with no version field. Every new
    array and field is optional and omitted when absent, so an older file reads byte-identically
    under the new parser while a newer file carrying these keys fails closed under an older
    reader's allow-list by design. New JSON DTO entries, change/step/comment/hazard variants, and
    counts are additive; the table-refusal variant keeps its exact JSON bytes via an additive
    discriminant. No existing field's meaning or required shape changes, so `schemaVersion` stays
    `1` (ADR 0047:23, `docs/json-output.md:214`). No new CLI or studio surface is added.

## Consequences

- Dumps and live catalogs containing these objects now survive import → diff → plan → review;
  models without them serialize byte-identically.
- Consumers must handle six new step kinds, three new model arrays, new change/comment/hazard
  variants, and the new exhaustive target switches; `assertNever` extends to each new target.
- Action-bearing rules are deliberately out of scope: they are refused with a typed diagnostic
  rather than partially modeled. Authors must rewrite them as `DO INSTEAD NOTHING` to model them,
  or apply the change outside schemamill.
- Plans can still fail at apply when a routine is dropped while an opaque column default,
  generated expression, or view references it; this is a named residual, not a typed preflight.
- Decompiled catalog DDL is canonical, not author bytes; round-trip fidelity is claimed only for
  modeled meaning under the normalized option spelling.
- New workspace keys are forward-incompatible by design: a pre-slice parser rejects a file
  carrying them as unknown keys until it is re-saved without them.

## Deferred (by name)

- Canonical rule-action text and dump↔catalog parity for action-bearing rules.
- A view-target identity variant for triggers and rules, and `INSTEAD OF` triggers.
- Typed dependency facts for references inside opaque expressions (column defaults, generated
  expressions, view bodies), with the alternative — failing closed on absence — deferred; the
  apply-time RESTRICT residual is recorded instead.
- Table row-type references in a routine signature when the table is created later in the same
  migration: routines are created in phase 1c before every table phase, so `f(public.new_table)`
  fails at apply with "type does not exist"; reordering by type dependency is deferred.
- Multi-statement SQL-standard bodies: `pg_get_functiondef` deparses a `BEGIN ATOMIC … END` block
  with one `;` per statement, and the dump statement splitter cuts at those semicolons, so the
  named `sql_body` refusal is reached only for the single-statement `RETURN …` form. The catalog
  read now names and skips the multi-statement block; a dump carrying it still fails in the
  splitter, so the two read paths do not agree yet.
- Reconciling a routine's canonical identity spelling with its as-written parameter text:
  `args` carries the parser's canonical types (`pg_catalog.int4`) while `parameters[].type`
  keeps the written form (`integer`), and the workspace invariant compares only input counts,
  so the two can disagree in spelling.
- SQL-standard `sql_body`, parser `DefElem`s outside the enumerated option surface (including
  `transform`), and the rejected OR REPLACE argument-rename/OUT-name/default-removal forms
  beyond named refusal.
- Grants and ALTER OWNER on triggers and rules; non-owner grantors and grant-option chains.
- Other unmodeled dependents named by ADR 0047:19 (statistics objects, expression bodies), which
  keep their standing.
- Catalog ACLs on views, matviews, extensions, schemas, and RLS from ADR 0042:87, which are not
  superseded here.

## Supersedes / narrows

- **Supersedes** [ADR 0042](./0042-object-privileges-travel-the-model.md):87 — the function-ACL
  deferral — for routines only. ADR 0042 is otherwise unchanged.
- **Narrows** [ADR 0047](./0047-generated-columns-and-storage-parameters-travel-the-model.md):19 —
  rules and triggers are no longer unmodeled dependents of the generated-column rewrite; the
  remaining named dependents (statistics objects, expression bodies) and the apply-time RESTRICT
  residual stand.
- [ADR 0050](./0050-partitioning-and-unsupported-form-refusals.md) is unchanged; the generalized
  refusal carrier preserves its byte-exact table branch.
