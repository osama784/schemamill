# Identity columns — model, plan, render, verify

**Status:** built · **Last updated:** 2026-12-29

Identity columns as first-class column properties in the model: the DDL forms a dump or a target carries — inline `GENERATED … AS IDENTITY` in `CREATE TABLE` and `ADD COLUMN`, `ALTER TABLE … ADD GENERATED`, the `SET GENERATED` and sequence-option `SET` clauses, and `DROP IDENTITY` — now travel the whole import → diff → plan → render path, and the result was verified against live PostgreSQL. The settled decisions are on [#20](https://github.com/osama784/schemamill/issues/20) (design review rounds 1–4), which also carries the dogfood evidence; the feature landed in [#21](https://github.com/osama784/schemamill/pull/21), and the five verification scenes and this document form the verification pass that follows it.

## Scope

**In:** inline identity in `CREATE TABLE` and `ADD COLUMN`; `ALTER TABLE … ADD GENERATED … AS IDENTITY`; the `SET GENERATED` and sequence-option `SET` clauses of multi-action `ALTER TABLE`s, applied per clause in engine order; `DROP IDENTITY`; identity as the `identity` part of a changed column in `compare`; the plan steps `drop-identity`, `add-identity`, and `alter-identity`; canonical full-explicit rendering; conversions between sequence-backed columns and identity in both directions; and since [#354](https://github.com/osama784/schemamill/issues/354) an identity column's comment (the description stored on its identity sequence) traveling as the `identity-sequence` `CommentTarget` through import, diff, plan, render, CLI, and JSON ([ADR 0064](../adr/0064-identity-and-view-output-column-comments-travel-the-diff.md)).

**Out, named in diagnostics — never silent:** identity state — `RESTART`, `setval`, and `last_value`; sequence renames and `SET SCHEMA`; `LOGGED`/`UNLOGGED` persistence; `AS` and `OWNED BY` inside identity options; a cross-schema `SEQUENCE NAME` (flagged by name, and the identity is modeled without one); identity on a non-integer column; and partitioned, inheritance, typed, and foreign tables, which stay fenced by the existing table-level flags. An identity action on a column the import did not model as an identity is skipped and named.

**Deliberately shallow for now:** identity is a column property, never a `Sequence` in `Model.sequences`; the internal sequence is read as part of the column's identity descriptor ([#80](https://github.com/osama784/schemamill/issues/80), [ADR 0018](../adr/0018-catalog-sequences-and-identity-columns.md)) and is not renamed or altered on its own; hazards, listed here when this slice landed, have since shipped in the [hazards slice](./hazards.md), and transaction grouping has since shipped in the [transactions slice](./transactions.md).

## Plan ordering

Identity steps sit in the plan's thirteen global phases, in this exact order:

1. **create-schema, then create-extension** — the target's schemas and added extensions, in name order, before everything else: an object lives in a schema and may use an extension's type or function ([export](./export.md), [extensions](./extensions.md)).
2. **drop-identity** — every removed identity whose column survives, in diff order. First of the object phases, after the schema and extension creates: it must precede the `DROP NOT NULL`/`SET DEFAULT` the table phases put on the same column, and it frees the default sequence name for the replacement sequence the identity→serial conversion creates in phase 3 — or for the replacement identity's own sequence in phase 11.
3. **create-sequence** — one per added sequence, in identity order.
4. **Ownership detaches** — `ALTER SEQUENCE … OWNED BY NONE` where a kept sequence's baseline owner is removed, before the owner's drop.
5. **View drops** — every removed view and the drop half of every rewritten one, before the table phases so a removed view cannot block a table or column drop ([views](./views.md)).
6. **Table operations** — the eighteen table phases, unchanged.
7. **View creates and replaces** — added views and the create half of rewritten ones, then changed plain views, after every table phase so a view can reference a newly created table or column ([views](./views.md)).
8. **Ownership attaches and re-owns** — the ownership changes whose baseline owner survives.
9. **Option alters** — one `alter-sequence` per changed sequence.
10. **drop-sequence** — every removed sequence whose owner the plan does not remove; a column's `DROP DEFAULT` has already released it.
11. **add-identity, then alter-identity** — additions before option alters, in diff order. Last because `ADD GENERATED` manufactures a fresh sequence and refuses a column that still carries a `DEFAULT`: by then the table phases have produced the column, its `SET NOT NULL`, and its `DROP DEFAULT`, and phases 2 and 10 have freed the sequence names the added identities reuse.
12. **Comments** — every comment addition, change, and removal, after every identity step and before the extension teardown ([comments](./comments.md)).
13. **alter-extension, then drop-extension** — the schema moves in name order, then the removals in name order, last (after every dependent object and comment; a dropped extension takes its comment with it) ([extensions](./extensions.md)).

A `drop-identity` needs no suppression: an identity reaches the plan as its own removal only when its column survives, and a removed column or table carries its identity away in its own drop.

Both conversions are compositions of those ordinary steps, with no special cases beyond the phase order:

- **serial → identity** — a table-phase `DROP DEFAULT`, a sequence-phase `drop-sequence`, then a phase-11 `add-identity`; the sequence name is free for reuse.
- **identity → serial** — a phase-2 `drop-identity`, a phase-3 `create-sequence`, then a table-phase `SET DEFAULT`.

## Effective values and type

Option normalization reuses `sequence.ts`: `INCREMENT BY` defaults to `1`, `CACHE` to `1`, and `CYCLE` to off; ascending identities default `MINVALUE` to `1` and `MAXVALUE` to the type's maximum, descending ones `MINVALUE` to the type's minimum and `MAXVALUE` to `-1`; `START WITH` defaults to `MINVALUE`/`MAXVALUE` by direction; `NO MINVALUE`/`NO MAXVALUE` are the same as omission. Every numeric option is an exact 64-bit integer in canonical decimal form, never a JavaScript `number`. Identity implies `NOT NULL`; dropping the identity leaves the explicit `notNull` behind.

The identity's sequence type always follows the column, canonicalized across PostgreSQL's integer aliases — `smallint`/`int2`, `integer`/`int`/`int4`, `bigint`/`int8` — and a column outside that family is flagged on import and modeled without an identity. A change between canonical integer types is the engine's `AS` conversion: `diff` applies it to the baseline identity's bounds before comparing, the plan restates only a bound the conversion would move, and `compare` prints the moved value as `<value> (converted)` — the wording follow-up from the [sequences plan](./sequences.md), landed here because the identity type changes reuse the same conversion.

## Sequence names

A descriptor's `sequenceName` is optional and schema-qualified. `diff` compares names only when both sides state one; a stated mismatch is a recreation (`drop-identity` + `add-identity`), never a rename — renames stay out of scope. Absent on either side is a don't-care, an asymmetry with the option fields because the engine's name choice is not computable offline. Render emits `SEQUENCE NAME` exactly when the descriptor holds one.

Import resolves an unqualified `SEQUENCE NAME` to the table's schema — in the inline `CREATE TABLE` and the `ALTER ADD` paths alike, because the namespace is materialized before the engine defines the sequence; `pg_dump` always emits the name qualified. A qualified name in another schema is flagged by name and the identity is modeled without one, so the plan creates the default-named sequence in the table's schema — the only shape the engine supports.

The same modeled name is what an identity comment renders against. `COMMENT ON SEQUENCE` in a dump resolves first against standalone sequences, then against table drafts' columns whose `identity.sequenceName` matches; a unique match sets or clears `Identity.comment`, and zero or multiple matches keep the `dropped comment from <object>` flag. Comments must follow the identity definition (there is no pending queue), and a later `ALTER TABLE … SET` identity clause preserves the existing comment. When a comment step targets an identity with no modeled `sequenceName`, `renderSql` refuses with `RenderRefusalError` (`refusing to render: identity column <table>.<column> has a comment but no modeled sequence name`) rather than synthesizing PostgreSQL's default name, which is not offline-computable. A baseline-named/target-unnamed identity is not recreated and its comment change carries the baseline sequence name; an added unnamed identity carrying a comment reaches the refusal. A recreated identity re-asserts its comment in the terminal comment phase, while `alter-identity` keeps the sequence and comment ([#354](https://github.com/osama784/schemamill/issues/354), [ADR 0064](../adr/0064-identity-and-view-output-column-comments-travel-the-diff.md)).

## Rendering

`add-identity` is one full-explicit `ALTER TABLE … ALTER COLUMN … ADD GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY ( … )` with the plan's effective values, option order mirroring `create-sequence` minus `AS` — the type follows the column — and `SEQUENCE NAME` only when modeled. `alter-identity` is one statement carrying repeated `SET GENERATED`/`SET <option>` clauses in the diff's fixed field order (`generated`, `increment`, `minValue`, `maxValue`, `start`, `cache`, `cycle`), never `SET AS` (a parse error) and never a name or persistence clause; one statement, because PostgreSQL validates the option set as a whole, the same reason `alter-sequence` is multi-clause. `drop-identity` is `ALTER TABLE … DROP IDENTITY`. An identity never renders inline in `create-table` or `add-column`: the plan adds it with its own statement.

## The state edge

Identity state is not modeled: `last_value`, `is_called`, `RESTART`, and `setval` stay outside the model, skip-and-named on import. That makes the same class of hand-written target legal in the model but impossible to apply — flipping a direction, or narrowing a bound below the sequence's stored value, makes PostgreSQL's identity `SET` clauses cross-check the sequence's current value and fail (`START value … cannot be greater than MAXVALUE`, `RESTART value …`). This is deliberate, with the decisions on record: state is out of scope per [#20](https://github.com/osama784/schemamill/issues/20), a self-inconsistent target fails loudly at apply ([#16](https://github.com/osama784/schemamill/issues/16) decision 8 extended), and state-aware planning, listed here when this slice landed, stays out of scope in the annotation-only [hazards slice](./hazards.md). The verification shapes stay state-independent for the same reason.

## Verification

Three levels pin the slice:

- **Unit and golden tests** — import normalization (inline identity, `ADD GENERATED`, per-clause `SET` application, `NO MINVALUE`/`NO MAXVALUE` resets, `DROP IDENTITY` keeping `NOT NULL`, skip-and-named exclusions, non-integer types), diff (`added`, `removed`, `recreated`, and field-level `changed`; the both-sides name rule; the type-change conversion), plan (phase order, both conversions, no identity step for an identity that leaves with its column or table), render (the multi-clause `SET`, quoting, both conversions), and a CLI `identity` fixture pair whose `compare` and `plan` stdout is pinned byte-for-byte. The #354 pins cover the identity-comment contract: `imports, replaces, and clears identity-sequence comments on inline and ALTER-added identities`, `retains an identity-sequence comment across later ALTER TABLE SET identity clauses`, `flags forward, unknown, and ambiguous identity-sequence comments`, `an identity comment appears, changes, and disappears as one comment change`, `an identity comment-only change emits no identity change`, `a recreated identity re-asserts an unchanged comment`, `a recreated identity with a removed comment emits a removal naming the target sequence`, `an unnamed target identity carries the baseline sequence name for a comment change`, `an added unnamed identity with a comment emits a target without a sequence name`, `an alter-identity comment change emits one step and no duplicate`, `an identity-sequence comment without a modeled sequence name is refused`, and the gated `identity-view-comments` scene; the comment-free `identity` golden stays byte-identical.
- **Live-harness scenes** — five new scenes in `packages/postgres/src/live-scenes.ts`, each round-tripping build → migrate → dump → import → empty diff with catalog checks:
  - `identity-create` — two tables with four identity columns: `GENERATED ALWAYS` and `BY DEFAULT`, an explicit option set, and descending defaults. `attidentity` (`a`/`d`), `pg_get_serial_sequence`, `pg_depend` deptype `i`, and the sequence parameters are checked, plus the generated keys.
  - `identity-alter` — one multi-clause `SET` per table flips the generation mode and rewrites the options, with the parameters, ownership dependency, and generated keys checked after.
  - `identity-drop` — `DROP IDENTITY` keeping the column and its `NOT NULL`, a dropped identity column, and a dropped identity table: the cascaded internal sequences are gone, the plan emits no explicit `drop-sequence`, and a kept identity survives.
  - `identity-to-sequence` — an identity becomes an owned `nextval` default with a separate `Sequence`: same name, target parameters, ownership, and keys.
  - `sequence-to-identity` — an owned `nextval` default becomes an identity reusing its sequence name: `pg_depend` deptype `i`, no column default, target parameters, and keys.
  - Each scene also checks that the identity columns come back column by column: the harness's retention guard matches every target identity against the re-imported model by `schema.table.column`, rejects an invented or moved identity, and fails the scene on any import diagnostic that names identity.
- **Dogfood** — the sequences slice's 24-table corpus across `public`, `app`, and `"Sales"` (bigserial primary keys, a standalone `public.invoice_seq START WITH 1000`), plus a target that converts `public.audit_log.id` from `bigserial` to `GENERATED ALWAYS AS IDENTITY` reusing `public.audit_log_id_seq` and adds `public.identity_events` with a nameless identity: plan → apply the plan SQL verbatim → re-dump → import → `No changes.`, with no `audit_log_id_seq1` collision, the engine-chosen `public.identity_events_id_seq` for the nameless identity, and `attidentity` `a`/`d` after the migration. Commands and output on [#20](https://github.com/osama784/schemamill/issues/20#issuecomment-5913091302).

The corpus is 805 postgres tests + 78 scenes + 4 always-on live subtests = 887 tests across 78 scenes, and the five PostgreSQL 18 scenes are floored with 5 skipped by name. No local `SCHEMAMILL_TEST_PG_URL` was configured, so live pass/skip counts come from CI only, and the `verify-postgres` CI job runs the same harness against PostgreSQL 18, where all 78 run.

## Done means

- The five scenes pass against live PostgreSQL, and every harness scene round-trips with an exactly empty diff.
- `compare` and `plan` run end to end on a real `pg_dump` corpus and converge (`No changes.`).
- `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm format:check` pass from the repo root.

## Non-goals

Identity introspection shipped in [#80](https://github.com/osama784/schemamill/issues/80) ([ADR 0018](../adr/0018-catalog-sequences-and-identity-columns.md)); state-aware planning; sequence renames and `SET SCHEMA`; identity persistence modeling; and partitioned, inheritance, typed, or foreign tables, which stay behind the existing table-level flags. Transaction grouping, listed here when this slice landed, has since shipped in the [transactions slice](./transactions.md); hazards, likewise listed, have since shipped in the [hazards slice](./hazards.md). Verification runs against PostgreSQL 16 locally and 18 in CI through the harness's existing gate.
