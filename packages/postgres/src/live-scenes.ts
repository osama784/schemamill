import { isDeepStrictEqual } from 'node:util';

import {
  diff,
  effectiveIdentity,
  effectiveSequence,
  plan,
  serializeIndexElement,
} from '@schemamill/core';
import type {
  CheckConstraint,
  Column,
  CommentTarget,
  Diagnostic,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  Grant,
  Identity,
  IdentityInput,
  Index,
  IndexElement,
  Model,
  Plan,
  Policy,
  PrimaryKey,
  ReadResult,
  RowLevelSecurity,
  Routine,
  Rule,
  Sequence,
  SequenceDataType,
  SequenceIdentity,
  SequenceOwner,
  Step,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  UnsupportedForm,
  View,
  ViewDependency,
  ViewOutputColumn,
} from '@schemamill/core';

import { RenderRefusalError, renderSql } from './render.ts';
import type { RenderOptions } from './render.ts';

/** The one display/join rule for index elements: plain columns and `{"expression": …}` text. */
function joinIndexElements(elements: readonly IndexElement[], separator = ','): string {
  return elements.map(serializeIndexElement).join(separator);
}

/** The `schema.name` a refused step names when its target is a table; undefined otherwise. */
function refusedTableName(
  step: Extract<Step, { kind: 'refuse-unsupported-form' }>,
): string | undefined {
  return 'kind' in step.identity ? undefined : `${step.identity.schema}.${step.identity.name}`;
}

/**
 * Scenes for the live-PostgreSQL harness (`live-pg.test.ts`).
 *
 * Each scene pairs a baseline and a target model that the harness takes through a full round
 * trip: build the baseline database, build the target database from its own model, apply
 * `renderSql(plan(baseline, target))` to the baseline database, then dump and import both and
 * compare. Every render targets the server under test: the harness passes its major as
 * `renderSql`'s `targetVersion`, and a scene plan check that renders receives the same major as
 * `ScenePlanCheck.failure`'s third argument. The five golden scenes carry the catalog
 * spot-checks ported from the first slice's scratch evidence runs; the harness reads them in
 * phases: `baselineChecks` after the baseline build, `targetChecks` after the target build, then
 * `probes` and `checks` after the migration, in that order.
 *
 * The regression scenes are the shapes that caught real ordering bugs while the first slice
 * was built: table-removal cycles (`twocycle`, `smallvictim`), a primary key that changes
 * under a surviving foreign key (`r1a`-`r1d`), a dropped primary key or column that a removed
 * table still references (`pkdrop-removedref`, `coldrop-removedref`), and unnamed constraints
 * dropped under the conventional names PostgreSQL gives them (`unnamed-drop`, `unnamed-kept`).
 * Two more close the review's corpus gaps: a column whose only change is its default
 * (`default-change`) and a kept table gaining a primary key (`primary-key-add`).
 *
 * The sequence scenes cover the shapes the sequences slice was built for, against a live
 * server: a new table with a new owned sequence-backed default whose ownership and generated
 * keys are checked (`serial-create`), standalone sequences added and removed
 * (`sequence-add-drop`), option alters including the `AS` bound reset
 * (`sequence-alter`), owner drops with detach-before-drop and drop suppression
 * (`owner-drop-order`), and a default drop ordered before the sequence drop it releases
 * (`detached-drop`).
 *
 * The identity scenes cover the shapes the identity slice was built for: new tables with
 * `GENERATED … AS IDENTITY` columns whose descriptors, dependencies, and generated keys are
 * checked (`identity-create`), one multi-clause `SET` that flips the generation mode and
 * rewrites every option (`identity-alter`), identity removal three ways — `DROP IDENTITY`
 * keeping the column and its `NOT NULL`, a dropped identity column, and a dropped identity
 * table, the last two cascading their implicit sequences without a `drop-sequence` step
 * (`identity-drop`) — and both conversions between an identity and an owned `nextval` default
 * reusing the same sequence name (`identity-to-sequence`, `sequence-to-identity`).
 *
 * The constraint and index scenes cover this slice's shapes: named and unnamed primary-key,
 * unique, foreign-key, and check constraints on a new table (`constraint-create`), a plain and
 * a unique standalone index beside a partial and an expression index that now round-trip through
 * the model (`index-create`),
 * a multi-group migration whose standalone `CREATE INDEX CONCURRENTLY` sits between
 * transactional steps (`index-concurrently`), a target whose unnamed single-column,
 * multi-column, and concurrent indexes are server-named on apply and canonicalized back to
 * unnamed on import (`unnamed-index-round-trip`), and a non-public-schema index drop whose
 * schema qualification is real because the model build creates the `app` schema
 * (`non-public-index-drop`).
 *
 * The constraint-attribute scenes cover the PostgreSQL 18 shapes: enforcement and deferrability
 * on every constraint kind that carries them, pinned against the catalog's
 * `pg_get_constraintdef` (`constraint-attributes`), the generated not-null-constraint name,
 * canonicalized back to unnamed on import while a comment keeps the name in the target dump
 * (`not-null-constraint-names`), and a pure foreign-key enforcement change in both directions
 * rendered as `ALTER TABLE … ALTER CONSTRAINT … ENFORCED|NOT ENFORCED` instead of drop/add
 * (`enforcement-in-place`). These three constraint-attribute scenes declare `minServerMajor: 18`
 * and skip with a named reason on older servers, and so does the fourth PostgreSQL 18 scene,
 * `introspection-flags-constraints-18`.
 *
 * The introspection scenes are the tracer bullet for the `CatalogReader` seam:
 * `introspection-tracer` builds two non-public schemas beside `public` as modeled table schemas
 * created by the build, and a model exercising the covered catalog surface — quoted and
 * mixed-case identifiers, a composite primary key
 * declared out of name order, an unnamed conventional `<table>_pkey` beside an explicitly
 * named one, a spread of type spellings, and a column the baseline declares and the target
 * drops so the migrated database physically holds the `attisdropped` row the read must filter —
 * and asserts the read matches the applied dump's import; `introspection-indexes` does the
 * same for the covered index surface — a constraint-backed primary-key index the read must
 * consume through `conindid`, a named index, two unnamed indexes whose tie order is the
 * stored-name order, a standalone unique index, and an unnamed index whose generated name
 * exceeds the 63-byte limit and strips only in its server form; `introspection-index-family`
 * does the same for the partial, expression, covering, and unnamed index family; `introspection-sequences-identity`
 * does the same for the covered sequence and identity surface — a standalone sequence with
 * non-default options including the bigint bound, an owned sequence behind a `nextval` default,
 * and both identity generation modes, the `ALWAYS` one with non-default options and a custom
 * `SEQUENCE NAME`; `column-attributes` is the
 * attribute round trip on PostgreSQL 16 or newer — defaults, a system and a user collation,
 * storage, compression, and persistence — with the physical catalog state pinned so a
 * renderer omission cannot hide behind the two dumps agreeing; `statistics-targets` does the
 * same for column statistics targets from PostgreSQL 13 up — a stated target, the server
 * default, the `-1` reset, target `0`, and both type-change shapes — with the NULL default of
 * PostgreSQL 18 normalized to `-1` in the physical check so one scene spans both server paths;
 * `introspection-flags` pins the
 * exact deferred-state diagnostics the read still reports (generation, the partitioned-table
 * skip, and the invalid-index skip)
 * while the covered states — expression, partial, and `INCLUDE` indexes among them — read back
 * instead of flagging; and
 * `introspection-flags-nulls-not-distinct` pins the `NULLS NOT DISTINCT` skip gated on
 * PostgreSQL 15 or newer.
 *
 * The constraint-introspection scenes prove the catalog read and the dump importer agree on
 * every representable constraint shape: `introspection-constraints` carries named, unnamed,
 * composite, and deferrable unique constraints, a deparse-congruent check-expression battery,
 * composite and self-referencing foreign keys, every non-default referential action,
 * deferrability, and `NOT VALID` on a check and a foreign key, and two foreign keys whose
 * referenced columns are a standalone unique index — one on the same table, which pins the
 * read's `contype` filter. `introspection-flags-constraints` pins the diagnostics for the
 * unrepresentable attributes (an exclusion constraint, check `NO INHERIT`, unique `INCLUDE`,
 * foreign-key `MATCH FULL`), its PostgreSQL 15 companion adds `NULLS NOT DISTINCT` and the
 * foreign-key delete-column list, and its PostgreSQL 18 companion adds named not-null
 * `NOT VALID`/`NO INHERIT` and the temporal `WITHOUT OVERLAPS`/`PERIOD` grammar.
 *
 * The render-refusal scenes cover generated-name truncation and omitted declarations:
 * `truncated-name-round-trip` builds a table whose unnamed index, unique constraint, check
 * constraint, and foreign key all generate names longer than PostgreSQL's 63-byte identifier
 * limit, so the catalog pins the balanced server forms (the assembled long form and the server
 * form differ) and the migration must drop a long-name unnamed index through the dropped
 * index's server form — the pre-fix renderer named the assembled form, which PostgreSQL clipped
 * at parse time to a different name and refused to drop — and `unnamed-fk-round-trip` applies a
 * foreign key that omits its referenced-column list, pins that the catalog resolves it to the
 * referenced table's primary key, and proves the dump's explicit list still diffs empty against
 * the omitting model.
 *
 * The view scene is the first server-derived equality evidence: `view-round-trip` redefines one
 * plain view in place (`CREATE OR REPLACE`), rewrites a materialized view (drop and create),
 * removes a view, adds two views (one with a check option), and changes one view from plain to
 * materialized. Its `crossImportChecks` compare the applied database's import with the target
 * database's import — both produced by the same server from its own dumps — so no
 * `pg_get_viewdef` spelling is pinned and a PostgreSQL 16-authored definition cannot fail a
 * PostgreSQL 18 run. The target model carries a unique index on the materialized view, so the
 * migration creates it with the matview as its owner and both dumps import it.
 *
 * `comment-introspection` is the five-family comment read's server-derived equality evidence:
 * the table (with a changed special-character comment), a column comment changed and another
 * added, a standalone sequence whose comment changes, two plain views (one comment changed,
 * the check-option view's removed), and a materialized view whose comment changes — the
 * structure is otherwise identical, so the plan carries comment steps only. `matches-import`
 * compares the catalog read with the applied dump's import, the catalog checks pin the stored
 * text and the `check_option=local` reloption on both sides, and the plan check proves a
 * comment-only change never rebuilds a view. `comment-round-trip` declares the same
 * `matches-import` assertion now that slice 2 (#146 follow-up) reads constraint and index
 * comments too, so the whole comment-carrying model must come back from the catalog.
 *
 * The comment scene carries `comment` through every modeled family: the table (with a changed
 * special-character comment), columns (changed, removed, added), sequences (changed, removed),
 * plain views (added, changed, removed), materialized views (removed, and an unchanged comment
 * re-asserted through a definition rewrite), every constraint kind (a primary-key comment through
 * a rename, a removed named unique, a changed unnamed conventional-name unique, a re-asserted
 * check, and the dependent foreign key a primary-key change drops and re-adds), and indexes (a
 * re-asserted named comment, a removed named comment, and a changed unnamed conventional-name
 * comment). Its catalog checks pin the stored text on the target build and after the migration,
 * its import checks compare every imported comment to the target model by structural identity,
 * and its cross-import check adds a comment inventory on top of the structural `diff` — `diff`
 * does compare comments, but the inventory names a mismatch by entity with both texts.
 *
 * The extension scene carries the whole extension lifecycle: `extension-round-trip` moves a
 * commented `hstore` from `hs1` to `hs2` with a changed comment, installs a commented `pgcrypto`
 * in `public`, and removes a commented `citext`. The plan creates each build's non-public
 * install schema itself — the baseline build creates `hs1`, the target build and migration
 * create the target-only `hs2` — so the scene needs no `setupSql`. Its plan check pins the
 * global phase order — the schema create, the extension create, then the two terminal comments,
 * then the move and the drop — and its catalog checks pin `extnamespace` through `pg_namespace`
 * and the comment through `obj_description(oid, 'pg_extension')`. Its `introspection` assertion is
 * `matches-import`: the catalog read returns the target's extensions and excludes built-in
 * `plpgsql` by the OID rule.
 *
 * The export scene is the apply-to-a-fresh-database probe: `export-round-trip` has an empty
 * baseline and no `setupSql` or `targetExtraSql`, so its baseline build is empty and both the
 * target build and the migration are exactly `renderSql(plan(empty, target))`. The CLI Export
 * artifact prefixes that SQL with a generated DDL banner; this scene replays the rendered SQL
 * without the banner, whose importability is pinned in the CLI tests. Both non-public schemas,
 * including a quoted mixed-case name, hold at least two tables, and one schema also hosts a
 * sequence, a view, and the scene's comments, so the database that starts with only `public` can
 * only reach the target through the export's own `CREATE SCHEMA` steps.
 *
 * Every primary-key column is marked `NOT NULL`, as a real `pg_dump` reports it: PostgreSQL
 * sets `attnotnull` when it creates a primary key, and dropping the key leaves the attribute
 * in place — a model that says otherwise would make the migrated database legitimately differ
 * from the database built from the target.
 */

/** A table identity: `public` unless another schema is given. */
const identity = (name: string, schema = 'public'): TableIdentity => ({ schema, name });

/** A column named `name`: `text` and nullable unless overridden. */
const column = (name: string, fields: Partial<Omit<Column, 'name'>> = {}): Column => ({
  name,
  type: 'text',
  notNull: false,
  ...fields,
});

interface TableParts {
  schema?: string;
  columns?: readonly Column[];
  comment?: string;
  persistence?: TablePersistence;
  primaryKey?: PrimaryKey;
  foreignKeys?: readonly ForeignKey[];
  uniqueConstraints?: readonly UniqueConstraint[];
  checkConstraints?: readonly CheckConstraint[];
  exclusionConstraints?: readonly ExclusionConstraint[];
  indexes?: readonly Index[];
  policies?: readonly Policy[];
  rowLevelSecurity?: RowLevelSecurity;
  storageParameters?: Readonly<Record<string, string>>;
  owner?: string;
  privileges?: readonly Grant[];
  partition?: Table['partition'];
  partitionOf?: Table['partitionOf'];
  partitionDetach?: Table['partitionDetach'];
  unsupportedForms?: Table['unsupportedForms'];
}

/** A table with the given identity: empty unless parts are supplied. */
const table = (name: string, parts: TableParts = {}): Table => ({
  schema: parts.schema ?? 'public',
  name,
  columns: parts.columns ?? [],
  ...(parts.comment === undefined ? {} : { comment: parts.comment }),
  ...(parts.persistence === undefined ? {} : { persistence: parts.persistence }),
  ...(parts.primaryKey === undefined ? {} : { primaryKey: parts.primaryKey }),
  foreignKeys: parts.foreignKeys ?? [],
  uniqueConstraints: parts.uniqueConstraints ?? [],
  checkConstraints: parts.checkConstraints ?? [],
  ...(parts.exclusionConstraints === undefined
    ? {}
    : { exclusionConstraints: parts.exclusionConstraints }),
  indexes: parts.indexes ?? [],
  policies: parts.policies ?? [],
  ...(parts.rowLevelSecurity === undefined ? {} : { rowLevelSecurity: parts.rowLevelSecurity }),
  ...(parts.storageParameters === undefined ? {} : { storageParameters: parts.storageParameters }),
  ...(parts.owner === undefined ? {} : { owner: parts.owner }),
  ...(parts.privileges === undefined ? {} : { privileges: parts.privileges }),
  ...(parts.partition === undefined ? {} : { partition: parts.partition }),
  ...(parts.partitionOf === undefined ? {} : { partitionOf: parts.partitionOf }),
  ...(parts.partitionDetach === undefined ? {} : { partitionDetach: parts.partitionDetach }),
  ...(parts.unsupportedForms === undefined ? {} : { unsupportedForms: parts.unsupportedForms }),
});

/** A foreign key on `columns`: unnamed with no referenced columns unless overridden. */
const foreignKey = (
  columns: readonly string[],
  referencedTable: TableIdentity,
  rest: Partial<Omit<ForeignKey, 'columns' | 'referencedTable'>> = {},
): ForeignKey => ({
  columns,
  referencedTable,
  referencedColumns: [],
  ...rest,
});

/** A model of the given tables. */
const model = (...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views: [],
  extensions: [],
});

/** A model of the given tables and sequences together. */
const withSequences = (tables: readonly Table[], sequences: readonly Sequence[]): Model => ({
  tables,
  sequences,
  views: [],
  extensions: [],
});

/** An extension named `name`, uncommented and installed in `public` unless the schema is given. */
const extension = (name: string, schema = 'public', comment?: string): Extension => ({
  name,
  schema,
  ...(comment === undefined ? {} : { comment }),
});

/** A model of the given extensions and nothing else. */
const extensionModel = (...extensions: Extension[]): Model => ({
  tables: [],
  sequences: [],
  views: [],
  extensions,
});

/** A sequence named `name`: the effective defaults for its stated options. */
const sequence = (name: string, fields: Partial<Omit<Sequence, 'name'>> = {}): Sequence => ({
  ...effectiveSequence({ schema: 'public', name, ...fields }),
  ...(fields.comment === undefined ? {} : { comment: fields.comment }),
});

/** A view named `name`: plain, with an empty definition unless overridden. */
const view = (name: string, fields: Partial<Omit<View, 'name'>> = {}): View => ({
  schema: 'public',
  name,
  materialized: false,
  definition: '',
  ...fields,
});

/** A routine named `name`: a public SQL function with an empty argument list unless overridden. */
const routine = (name: string, fields: Partial<Omit<Routine, 'name'>> = {}): Routine => ({
  schema: 'public',
  name,
  args: [],
  kind: 'function',
  body: '$$ SELECT 1 $$',
  bodyKind: 'as',
  volatility: 'volatile',
  strict: false,
  security: 'invoker',
  parallel: 'unsafe',
  ...fields,
});

/** A trigger on `tableName` named `name`: AFTER INSERT, statement level, unless overridden. */
const trigger = (
  tableName: string,
  name: string,
  fn: TableIdentity,
  fields: Partial<Omit<Trigger, 'table' | 'name' | 'function'>> = {},
): Trigger => ({
  table: identity(tableName),
  name,
  timing: 'after',
  events: ['insert'],
  function: fn,
  ...fields,
});

/** A rule on `tableName` named `name`: a DO INSTEAD NOTHING insert rule unless overridden. */
const rule = (
  tableName: string,
  name: string,
  fields: Partial<Omit<Rule, 'table' | 'name'>> = {},
): Rule => ({
  table: identity(tableName),
  name,
  event: 'insert',
  ...fields,
});

/** A model of `base` with the given programmable arrays appended. */
const withProgrammable = (
  base: Model,
  parts: {
    readonly routines?: readonly Routine[];
    readonly triggers?: readonly Trigger[];
    readonly rules?: readonly Rule[];
  },
): Model => ({
  ...base,
  ...(parts.routines === undefined ? {} : { routines: parts.routines }),
  ...(parts.triggers === undefined ? {} : { triggers: parts.triggers }),
  ...(parts.rules === undefined ? {} : { rules: parts.rules }),
});

/** The owner link for a sequence: `tableName.columnName`, `public` unless overridden. */
const sequenceOwner = (
  tableName: string,
  columnName: string,
  schema = 'public',
): SequenceOwner => ({
  table: identity(tableName, schema),
  column: columnName,
});

/** A schema-qualified sequence identity: `public` unless another schema is given. */
const sequenceIdentity = (name: string, schema = 'public'): SequenceIdentity => ({
  schema,
  name,
});

/** An effective identity descriptor for `dataType`, `GENERATED ALWAYS` unless overridden. */
const identityColumn = (
  dataType: SequenceDataType,
  fields: Partial<IdentityInput> = {},
): Identity => effectiveIdentity(dataType, { generated: 'always', ...fields });

/**
 * One catalog fact: `sql` is read with `psql -tA` and compared exactly to `expected`.
 *
 * A check may instead capture its scalar result with `captureAs` and no `expected`, so a later
 * check on the same scene can compare against the earlier value through an `expected` callback.
 * The captured value lives in the harness, not in the database, so nothing is written to either
 * database and the dumps and imports stay untouched. This is how a before/after catalog identity
 * (a `pg_policy.oid`, say) is proved across the two phases of one live scene.
 */
export interface SceneCheck {
  readonly description: string;
  readonly sql: string;
  readonly expected?: string | ((captured: ReadonlyMap<string, string>) => string);
  readonly captureAs?: string;
}

/**
 * One plan fact: `failure` reads the migration plan's steps — and the plan itself, for facts
 * about its transaction groups — and returns what is wrong, or `undefined` when the plan is
 * right. Plan facts are asserted before any SQL runs — they pin what the plan does, which the
 * live round trip alone cannot name, such as a step the plan must not emit because a cascade
 * would make it redundant, or the standalone group a concurrent statement must stand in.
 *
 * `serverMajor` is the major of the server the harness applies the SQL to. A check that
 * renders the plan passes it through as `renderSql`'s `targetVersion`, so the probe sees the
 * same SQL the server will, and a synthesized form the server cannot accept refuses here
 * rather than on apply. The optional fourth argument carries the full render options — the
 * server major, the scene's baseline, and its target model — so a refusal scene can render with
 * the same occupancy guard and declarations the harness applies to its migration. A twin that
 * deliberately differs from the scene target must pass its own model explicitly.
 */
export interface ScenePlanCheck {
  readonly description: string;
  readonly failure: (
    steps: readonly Step[],
    plan: Plan,
    serverMajor: number,
    options?: RenderOptions,
  ) => string | undefined;
}

/**
 * One import fact: `failure` reads an import's model and diagnostics — and which database's
 * dump it came from — and returns what is wrong, or `undefined` when the import is right.
 * Import facts are asserted after both dumps are imported. They pin what the live round trip
 * alone cannot name: facts about the model an import produces, such as a constraint-backed
 * index that must not be double-modeled as a standalone `Index`, or a skip the import must
 * report by name.
 */
export interface SceneImportCheck {
  readonly description: string;
  readonly failure: (
    imported: ReadResult<Model, Diagnostic>,
    source: 'applied' | 'target',
  ) => string | undefined;
}

/**
 * One cross-import fact: `failure` reads both imports — the migrated database's and the target
 * database's, each produced by the same server from its own dump — and returns what is wrong,
 * or `undefined` when the two agree. This is the server-derived equality evidence for an object
 * family the `matches-import` introspection assertion does not cover: comparing the two
 * imports catches an asymmetric import loss and is the server-derived equality bar, and it pins
 * no deparse spelling, so a server-version change cannot fail the scene. The scene's per-source
 * import checks and its catalog checks on the migrated database keep the comparison from being
 * vacuous when both imports lose the same thing.
 */
export interface SceneCrossImportCheck {
  readonly description: string;
  readonly failure: (
    applied: ReadResult<Model, Diagnostic>,
    target: ReadResult<Model, Diagnostic>,
  ) => string | undefined;
}

/**
 * How a scene's live-introspection assertion is checked: `matches-import` requires an empty
 * diagnostic list, an empty `diff` against the applied dump's import, and a model deep-equal to
 * that import (order-significant — the real order guard); `flags` pins the diagnostics list
 * exactly.
 */
export type SceneIntrospection =
  | { readonly assert: 'matches-import' }
  | { readonly assert: 'flags'; readonly expected: readonly Diagnostic[] };

/**
 * A fact a scene deliberately excludes from `matches-import`: the catalog reports typed view
 * output columns and dependency facts that a dump import cannot reproduce ([#71](https://github.com/osama784/schemamill/issues/71)), routine owners and ACLs that a
 * `--no-owner --no-privileges` dump does not carry, and policy role order that a `pg_dump`
 * round trip cannot reproduce — the catalog reports `polroles` order while `pg_dump` emits the
 * `TO` list through an unordered `pg_roles` subquery. Both sides are normalized before the
 * deep-equality, so no parity is claimed for the named facts; for `policy.roleOrder` both sides'
 * policy role lists are sorted first, so role membership is still compared and only order is
 * excluded.
 */
export type IntrospectionIgnore =
  'view.columns' | 'view.dependsOn' | 'routine.owner' | 'routine.privileges' | 'policy.roleOrder';

/**
 * A refused source form a scene expects a dump to preserve on both sides of the round trip.
 * `form` and `detail` are pinned exactly; `position` is deliberately omitted because `pg_dump`
 * deparses the statement at a different source position on each server major.
 */
export type ExpectedUnsupportedForm = {
  readonly table: string;
  readonly form: UnsupportedForm['form'];
  readonly detail: string;
};

/** One scene of the live-PostgreSQL harness. */
export interface LiveScene {
  /** Stable scene name; the harness derives its database names from it. */
  readonly name: string;
  /**
   * The oldest server major the scene can run against. Absent means the harness's base floor
   * (PostgreSQL 13); a scene that needs a newer major declares it and is skipped with a named
   * reason on older servers, so PostgreSQL 18 shapes still run on CI while a local PostgreSQL
   * 16 run keeps the rest of the corpus green. The floor must cover every declaration the
   * scene's models render: the harness renders every build and migration for the server under
   * test (`renderSql(plan, { targetVersion: serverMajor })`), so a synthesized reset form below
   * its floor refuses by name, and an explicit declaration above the floor — an explicit
   * `COMPRESSION` needs 14 — must still be gated by the scene's own `minServerMajor`.
   */
  readonly minServerMajor?: number;
  /** The model the baseline database is built from. */
  readonly baseline: Model;
  /** The model the target database is built from and the migration aims at. */
  readonly target: Model;
  /**
   * Raw SQL applied to both databases right after they are created and before their builds,
   * for ambient state a model cannot declare, such as the non-public schema whose tables a
   * scene qualifies.
   */
  readonly setupSql?: string;
  /**
   * `pg_dump` flags for this scene's dumps. Absent means the corpus default
   * `--schema-only --no-owner --no-privileges`; a privilege scene passes `['--schema-only']` so
   * owners and ACLs are dumped and imported. The harness applies the same flags to both sides.
   */
  readonly dumpArgs?: readonly string[];
  /**
   * Raw SQL appended to the target database's build, for objects the model cannot declare.
   * The plan, built from the model, never renders them; the target dump carries them, and the
   * scene's `importChecks` pin whatever diagnostic names them.
   */
  readonly targetExtraSql?: string;
  /** Catalog facts to assert after the baseline build, before the migration. */
  readonly baselineChecks?: readonly SceneCheck[];
  /** Catalog facts to assert after the target build, before the migration. */
  readonly targetChecks?: readonly SceneCheck[];
  /** Plan facts to assert on `plan(baseline, target)`, before any SQL runs. */
  readonly planChecks?: readonly ScenePlanCheck[];
  /** Statements to run after the migration; a non-zero exit fails the scene. */
  readonly probes?: readonly string[];
  /** Catalog facts to assert after the migration and the probes. */
  readonly checks?: readonly SceneCheck[];
  /** Import facts to assert on both dumps' imports, after the round trip. */
  readonly importChecks?: readonly SceneImportCheck[];
  /**
   * Facts about both imports together, asserted after the per-source import facts. The two
   * imports are server-derived — each database is dumped by the same server and imported by the
   * same importer — so a check can compare them without pinning the server's deparse spelling.
   */
  readonly crossImportChecks?: readonly SceneCrossImportCheck[];
  /**
   * Refusal markers both dumps must carry. Each is pinned on both imports by table, form, and
   * detail (never by position), then removed from both models before the final diff: an identical
   * marker on both sides is refusal evidence, not a semantic change. The importer's refusal and
   * the plan/render refusal checks stay untouched.
   */
  readonly expectedUnsupportedForms?: readonly ExpectedUnsupportedForm[];
  /**
   * Live-introspection facts: when present, the harness reads the migrated database through
   * `catalogReader` — consumed as `CatalogReader<string, Model, Diagnostic>` — after the
   * imports and asserts the scene's claim.
   */
  readonly introspection?: SceneIntrospection;
  /**
   * Catalog facts this scene deliberately excludes from `matches-import` parity: typed view
   * output columns and dependency facts a dump import cannot reproduce, routine owners and ACLs
   * a `--no-owner --no-privileges` dump does not carry, and policy role order a `pg_dump` round
   * trip cannot reproduce (`polroles` order versus the dump's unordered `pg_roles` subquery). The
   * named facts are normalized out of both models before the deep-equality; for
   * `policy.roleOrder` the role lists are sorted so membership is still compared. A scene that
   * declares an ignore therefore makes no parity claim for that fact; it does not weaken any
   * other check.
   */
  readonly introspectionIgnore?: readonly IntrospectionIgnore[];
}

/** `public` tables in name order, or the empty string when there are none. */
const TABLES =
  "select string_agg(tablename, ',' order by tablename) from pg_tables where schemaname = 'public'";
/** The number of tables in `public`. */
const TABLE_COUNT = "select count(*) from pg_tables where schemaname = 'public'";
/** The number of foreign keys whose constraint lives in `public`. */
const FK_COUNT =
  "select count(*) from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace";

/** The column names of `tableName` in ordinal position order. */
const columnsByPosition = (tableName: string): string =>
  `select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = '${tableName}'`;

/** A catalog fact about one column: the expression read and its exact `-tA` text. */
const columnFact = (tableName: string, columnName: string, expression: string): string =>
  `select ${expression} from information_schema.columns where table_schema = 'public' and table_name = '${tableName}' and column_name = '${columnName}'`;

/** The count of constraints with `conname` whose type is `contype`, exact. */
const constraintCount = (conname: string, contype: string): string =>
  `select count(*) from pg_constraint where conname = '${conname}' and contype = '${contype}'`;

/** The constraint of `tableName` of the given type, named. */
const constraintName = (tableName: string, contype: string): string =>
  `select conname from pg_constraint where conrelid = 'public.${tableName}'::regclass and contype = '${contype}'`;

/** The definition of the constraint named `conname`. */
const constraintDef = (conname: string): string =>
  `select pg_get_constraintdef(oid) from pg_constraint where conname = '${conname}'`;

/** The names of `tableName`'s constraints of the given type, in name order. */
const constraintNames = (tableName: string, contype: string): string =>
  `select string_agg(conname, ',' order by conname) from pg_constraint` +
  ` where conrelid = 'public.${tableName}'::regclass and contype = '${contype}'`;

/**
 * Whether the unique constraint `conname` is backed by an index of the same name, as
 * PostgreSQL creates for `ADD CONSTRAINT … UNIQUE`: `t` or `f`.
 */
const constraintBackedByIndex = (conname: string): string =>
  `select count(*) = 1 from pg_constraint constraint_row` +
  ` join pg_class index_row on index_row.oid = constraint_row.conindid` +
  ` where constraint_row.conname = '${conname}' and constraint_row.contype = 'u'` +
  ` and index_row.relname = '${conname}'`;

/** The index names of `tableName` in name order, or the empty string when there are none. */
const indexesOf = (tableName: string, schema = 'public'): string =>
  `select coalesce(string_agg(indexname, ',' order by indexname), '') from pg_indexes` +
  ` where schemaname = '${schema}' and tablename = '${tableName}'`;

/** Whether the index named `name` is unique: `t` or `f`, via `pg_index`. */
const indexIsUnique = (name: string, schema = 'public'): string =>
  `select indisunique from pg_index where indexrelid = '${schema}.${name}'::regclass`;

/** Whether the index named `name` is valid: `t` or `f`, via `pg_index`. */
const indexIsValid = (name: string, schema = 'public'): string =>
  `select indisvalid from pg_index where indexrelid = '${schema}.${name}'::regclass`;

/** A named table is present: `name|0` or `name|1`, pinned as one text fact. */
const tableExists = (tableName: string): string =>
  `select '${tableName}' || '|' || count(*) from pg_tables where schemaname = 'public' and tablename = '${tableName}'`;

/**
 * One table's column defaults, in attribute order, each as `name|expression` or `name|<none>`,
 * joined by spaces: the `pg_attrdef` text `pg_get_expr` renders, the physical read behind the
 * covered default state.
 */
const defaultsOf = (tableName: string, schema = 'public'): string =>
  `select string_agg(attribute.attname || '|' || coalesce(pg_catalog.pg_get_expr(attrdef.adbin, attrdef.adrelid), '<none>'), ' ' order by attribute.attnum)` +
  ' from pg_catalog.pg_attribute AS attribute' +
  ' left join pg_catalog.pg_attrdef AS attrdef' +
  ' on attrdef.adrelid = attribute.attrelid and attrdef.adnum = attribute.attnum' +
  ` where attribute.attrelid = '${schema}.${tableName}'::regclass` +
  ' and attribute.attnum > 0 and not attribute.attisdropped';

/**
 * One table's collation states, in attribute order, each as `name|qualified-name`, with
 * `default` for the type's own collation and `none` for a non-collatable type (oid zero): the
 * physical read behind the covered explicit-collation state, pinning the oid against the
 * type's.
 */
const collationsOf = (tableName: string, schema = 'public'): string =>
  `select string_agg(attribute.attname || '|' || case` +
  " when attribute.attcollation = 0 then 'none'" +
  " when attribute.attcollation = attribute_type.typcollation then 'default'" +
  " else pg_catalog.format('%I.%I', collation_namespace.nspname, collation_row.collname) end, ' ' order by attribute.attnum)" +
  ' from pg_catalog.pg_attribute AS attribute' +
  ' join pg_catalog.pg_type AS attribute_type on attribute_type.oid = attribute.atttypid' +
  ' left join pg_catalog.pg_collation AS collation_row on collation_row.oid = attribute.attcollation' +
  ' left join pg_catalog.pg_namespace AS collation_namespace' +
  ' on collation_namespace.oid = collation_row.collnamespace' +
  ` where attribute.attrelid = '${schema}.${tableName}'::regclass` +
  ' and attribute.attnum > 0 and not attribute.attisdropped';

/** One table's column types, in attribute order, each as `name|format_type`, joined by spaces. */
const typesOf = (tableName: string, schema = 'public'): string =>
  `select string_agg(attribute.attname || '|' || pg_catalog.format_type(attribute.atttypid, attribute.atttypmod), ' ' order by attribute.attnum)` +
  ' from pg_catalog.pg_attribute AS attribute' +
  ` where attribute.attrelid = '${schema}.${tableName}'::regclass` +
  ' and attribute.attnum > 0 and not attribute.attisdropped';

/**
 * One table's storage letters, in attribute order, each as `name|attstorage|typstorage`, joined
 * by spaces: the physical read behind the covered explicit-storage state, the type's letter
 * beside it so an explicit state cannot hide behind the type's default.
 */
const storageModesOf = (tableName: string, schema = 'public'): string =>
  `select string_agg(attribute.attname || '|' || attribute.attstorage::text || '|' || attribute_type.typstorage::text, ' ' order by attribute.attnum)` +
  ' from pg_catalog.pg_attribute AS attribute' +
  ' join pg_catalog.pg_type AS attribute_type on attribute_type.oid = attribute.atttypid' +
  ` where attribute.attrelid = '${schema}.${tableName}'::regclass` +
  ' and attribute.attnum > 0 and not attribute.attisdropped';

/**
 * One table's compression letters, in attribute order, each as `name|letter`, the letter read
 * from the row's `jsonb` form — empty for no explicit method — exactly as the catalog read sees
 * it: the physical read behind the covered explicit-compression state.
 */
const compressionModesOf = (tableName: string, schema = 'public'): string =>
  `select string_agg(attribute.attname || '|' || (to_jsonb(attribute) ->> 'attcompression'), ' ' order by attribute.attnum)` +
  ' from pg_catalog.pg_attribute AS attribute' +
  ` where attribute.attrelid = '${schema}.${tableName}'::regclass` +
  ' and attribute.attnum > 0 and not attribute.attisdropped';

/**
 * One table's physical statistics targets, in attribute order, each as `name|target`: the
 * `pg_attribute.attstattarget` value, with PostgreSQL 18's SQL NULL normalized to `-1` so one
 * expectation pins the default on every server from 13 through 18. A stated target — including
 * `0` — is read verbatim, so this is the physical check a renderer omission cannot hide behind.
 */
const statisticsOf = (tableName: string, schema = 'public'): string =>
  `select string_agg(attribute.attname || '|' || coalesce(attribute.attstattarget, -1)::text, ' ' order by attribute.attnum)` +
  ' from pg_catalog.pg_attribute AS attribute' +
  ` where attribute.attrelid = '${schema}.${tableName}'::regclass` +
  ' and attribute.attnum > 0 and not attribute.attisdropped';

/** One table's `pg_class.relpersistence` letter: `p`, `u`, or `t`. */
const relPersistenceOf = (tableName: string, schema = 'public'): string =>
  `select relpersistence::text from pg_class where oid = '${schema}.${tableName}'::regclass`;

/** One relation's `pg_class.relkind` code: `r`, `v`, `m`, … */
const relKindOf = (relationName: string, schema = 'public'): string =>
  `select relkind::text from pg_class where oid = '${schema}.${relationName}'::regclass`;

/** Whether a materialized view's data is populated: `t` or `f`, via `pg_class.relispopulated`. */
const relIsPopulated = (relationName: string, schema = 'public'): string =>
  `select relispopulated from pg_class where oid = '${schema}.${relationName}'::regclass`;

/** One relation's `pg_class.reloptions`, comma-joined in stored order, or the empty string. */
const relOptionsOf = (relationName: string, schema = 'public'): string =>
  `select array_to_string(reloptions, ',') from pg_class` +
  ` where oid = '${schema}.${relationName}'::regclass`;

/**
 * One table's policies, in name order, each as
 * `name|polcmd|permissive|public-roles|has-using|has-with-check`. `polcmd` is `"char"` and is
 * cast explicitly; every boolean renders as a stable `t`/`f`, so the check is portable across
 * server versions. The clause flags and the PUBLIC-role check pin the catalog facts without
 * depending on a server version's exact `pg_get_expr` deparse spelling.
 */
const policyFactsOf = (tableName: string, schema = 'public'): string =>
  `select coalesce(string_agg(polname || '|' || polcmd::text || '|' ||` +
  ` case when polpermissive then 't' else 'f' end || '|' ||` +
  ` case when polroles = '{0}'::oid[] then 't' else 'f' end || '|' ||` +
  ` case when polqual is not null then 't' else 'f' end || '|' ||` +
  ` case when polwithcheck is not null then 't' else 'f' end, ',' order by polname), '')` +
  ` from pg_catalog.pg_policy where polrelid = '${schema}.${tableName}'::regclass`;

/** One table's `pg_class` row-security flags as `relrowsecurity|relforcerowsecurity`, each `t`/`f`. */
const rowSecurityFlagsOf = (tableName: string, schema = 'public'): string =>
  `select case when relrowsecurity then 't' else 'f' end || '|' ||` +
  ` case when relforcerowsecurity then 't' else 'f' end from pg_class` +
  ` where oid = '${schema}.${tableName}'::regclass`;

/** Whether the relation named `name` exists, as `t` or `f`: no cast failure for an absent object. */
const relationExists = (name: string, schema = 'public'): string =>
  `select to_regclass('${schema}.${name}') is not null`;

/** Whether a view's server deparse contains `fragment`: an anchor with no pinned definition text. */
const viewDefinitionContains = (viewName: string, fragment: string, schema = 'public'): string =>
  `select pg_get_viewdef('${schema}.${viewName}'::regclass) LIKE '%${fragment}%'`;

/** `public` sequences in name order, or the empty string when there are none. */
const SEQUENCES =
  "select string_agg(sequencename, ',' order by sequencename) from pg_sequences where schemaname = 'public'";

/**
 * One sequence's effective options, as one `-tA` text fact: data type, start, minimum,
 * maximum, increment, cycle, cache. `pg_sequences` reads them back from the live catalog, and
 * `||` casts the boolean to `true`/`false`.
 */
const sequenceParams = (name: string, schema = 'public'): string =>
  `select data_type || '|' || start_value || '|' || min_value || '|' || max_value` +
  ` || '|' || increment_by || '|' || cycle || '|' || cache_size` +
  ` from pg_sequences where schemaname = '${schema}' and sequencename = '${name}'`;

/** The table and column `name` is owned by, as `table.column`, or `none`, via `pg_depend`. */
const sequenceOwnership = (name: string, schema = 'public'): string =>
  `select coalesce((select owner.relname || '.' || attribute.attname` +
  ` from pg_depend dependency` +
  ` join pg_class sequence on sequence.oid = dependency.objid` +
  ` join pg_namespace namespace on namespace.oid = sequence.relnamespace` +
  ` join pg_class owner on owner.oid = dependency.refobjid` +
  ` join pg_attribute attribute on attribute.attrelid = dependency.refobjid` +
  ` and attribute.attnum = dependency.refobjsubid` +
  ` where dependency.deptype = 'a' and namespace.nspname = '${schema}'` +
  ` and sequence.relname = '${name}'), 'none')`;

/** Whether `pg_get_serial_sequence` resolves `tableName.columnName` to `name`: `name|true`. */
const serialSequenceIs = (
  tableName: string,
  columnName: string,
  name: string,
  schema = 'public',
): string =>
  `select '${name}' || '|' || coalesce((pg_get_serial_sequence('${schema}.${tableName}',` +
  ` '${columnName}')::regclass = '${schema}.${name}'::regclass), false)`;

/** The sequence `pg_get_serial_sequence` resolves `tableName.columnName` to, or `none`. */
const serialSequenceOrNone = (tableName: string, columnName: string, schema = 'public'): string =>
  `select coalesce(pg_get_serial_sequence('${schema}.${tableName}', '${columnName}'), 'none')`;

/** A column's `pg_attribute.attidentity` code: `a` (`ALWAYS`), `d` (`BY DEFAULT`), or empty. */
const attributeIdentity = (tableName: string, columnName: string, schema = 'public'): string =>
  `select attidentity from pg_attribute where attrelid = '${schema}.${tableName}'::regclass` +
  ` and attname = '${columnName}'`;

/**
 * The table and column the identity sequence `name` depends on, as `table.column` or `none`,
 * via `pg_depend` `deptype = 'i'` — the internal dependency an identity creates.
 */
const identityOwnership = (name: string, schema = 'public'): string =>
  `select coalesce((select owner.relname || '.' || attribute.attname` +
  ` from pg_depend dependency` +
  ` join pg_class sequence on sequence.oid = dependency.objid` +
  ` join pg_namespace namespace on namespace.oid = sequence.relnamespace` +
  ` join pg_class owner on owner.oid = dependency.refobjid` +
  ` join pg_attribute attribute on attribute.attrelid = dependency.refobjid` +
  ` and attribute.attnum = dependency.refobjsubid` +
  ` where dependency.deptype = 'i' and namespace.nspname = '${schema}'` +
  ` and sequence.relname = '${name}'), 'none')`;

const createTableScene = (): LiveScene => {
  const accounts = table('accounts', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('balance', { type: 'numeric(12,2)', notNull: true, default: '0' }),
    ],
    primaryKey: { name: 'accounts_pkey', columns: ['id'] },
  });
  const orders = table('orders', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('user', { type: 'bigint' }),
      column('total', { type: 'numeric(12,2)', default: '0' }),
    ],
    primaryKey: { name: 'orders_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['user'], identity('users'), {
        name: 'orders_user_fkey',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
      }),
    ],
  });
  const users = table('users', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('Mixed Case', { notNull: true, default: "'x'" }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
  });

  return {
    name: 'create-table',
    baseline: model(),
    target: model(orders, users, accounts),
    baselineChecks: [{ description: 'baseline has no tables', sql: TABLE_COUNT, expected: '0' }],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.users (id) VALUES (1);
    INSERT INTO public.orders (id, "user") VALUES (1, 1);
    BEGIN
        INSERT INTO public.orders (id, "user") VALUES (2, 999);
        RAISE EXCEPTION 'expected foreign_key_violation';
    EXCEPTION WHEN foreign_key_violation THEN
        RAISE NOTICE 'orders_user_fkey enforced';
    END;
END
$do$;`,
    ],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'accounts,orders,users' },
      {
        description: 'orders columns by ordinal position',
        sql: columnsByPosition('orders'),
        expected: 'id,user,total',
      },
      {
        description: 'users columns by ordinal position',
        sql: columnsByPosition('users'),
        expected: 'id,Mixed Case',
      },
      {
        description: 'orders.user type',
        sql: columnFact('orders', 'user', 'data_type'),
        expected: 'bigint',
      },
      {
        description: 'accounts.balance is NOT NULL with its default',
        sql: columnFact('accounts', 'balance', "is_nullable || '|' || column_default"),
        expected: 'NO|0',
      },
      {
        description: 'orders.total type, nullability, and default',
        sql: columnFact(
          'orders',
          'total',
          "data_type || '|' || is_nullable || '|' || column_default",
        ),
        expected: 'numeric|YES|0',
      },
      {
        description: 'users."Mixed Case" type, nullability, and default',
        sql: columnFact(
          'users',
          'Mixed Case',
          "data_type || '|' || is_nullable || '|' || column_default",
        ),
        expected: "text|NO|'x'::text",
      },
      {
        description: 'users primary key',
        sql: constraintName('users', 'p'),
        expected: 'users_pkey',
      },
      {
        description: 'orders_user_fkey with ON DELETE CASCADE',
        sql: `select count(*) from pg_constraint where conname = 'orders_user_fkey' and contype = 'f' and confdeltype = 'c'`,
        expected: '1',
      },
      {
        description: 'the default applied to the inserted row',
        sql: `select count(*) from public.users where id = 1 and "Mixed Case" = 'x'`,
        expected: '1',
      },
    ],
  };
};

const alterTableScene = (): LiveScene => {
  const events = table('events', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'events_pkey', columns: ['id'] },
  });
  const mail = table('mail', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'mail_pkey', columns: ['id'] },
  });
  const names = table('names', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'names_pkey', columns: ['id'] },
  });
  const users = table('users', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('name', { type: 'character varying(12)' }),
      column('email', { type: 'character varying(12)' }),
      column('legacy', { type: 'integer', default: '1' }),
      column('mail_id', { type: 'bigint' }),
      column('name_id', { type: 'bigint' }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['mail_id'], identity('mail'), {
        name: 'users_mail_id_fkey',
        referencedColumns: ['id'],
      }),
      foreignKey(['name_id'], identity('names'), {
        name: 'users_name_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const usersTarget = table('users', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('name', { notNull: true }),
      column('email', { type: 'character varying(24)' }),
      column('created_at', { type: 'timestamp with time zone', default: 'now()' }),
      column('mail_id', { type: 'bigint' }),
      column('event_id', { type: 'bigint' }),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: [
      foreignKey(['mail_id'], identity('mail'), {
        name: 'users_mail_id_fkey',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
      }),
      foreignKey(['event_id'], identity('events'), {
        name: 'users_event_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });

  return {
    name: 'alter-table',
    baseline: model(events, mail, names, users),
    target: model(events, mail, names, usersTarget),
    baselineChecks: [
      {
        description: 'baseline users columns by ordinal position',
        sql: columnsByPosition('users'),
        expected: 'id,name,email,legacy,mail_id,name_id',
      },
      {
        description: 'baseline users_mail_id_fkey',
        sql: constraintCount('users_mail_id_fkey', 'f'),
        expected: '1',
      },
    ],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.mail (id) VALUES (1);
    INSERT INTO public.events (id) VALUES (1);
    INSERT INTO public.users (id, name, mail_id, event_id)
        VALUES (1, 'n', 1, 1);
END
$do$;`,
    ],
    checks: [
      {
        description: 'users columns, set',
        sql:
          "select string_agg(column_name, ',' order by column_name) from information_schema.columns" +
          " where table_schema = 'public' and table_name = 'users'",
        expected: 'created_at,email,event_id,id,mail_id,name',
      },
      {
        description: 'users columns by ordinal position',
        sql: columnsByPosition('users'),
        expected: 'id,name,email,mail_id,created_at,event_id',
      },
      {
        description: 'users.name type and nullability',
        sql: columnFact('users', 'name', "data_type || '|' || is_nullable"),
        expected: 'text|NO',
      },
      {
        description: 'users.email type and length',
        sql: columnFact('users', 'email', "data_type || '|' || character_maximum_length"),
        expected: 'character varying|24',
      },
      {
        description: 'users.created_at default',
        sql: columnFact('users', 'created_at', 'column_default'),
        expected: 'now()',
      },
      {
        description: 'users primary key',
        sql: constraintName('users', 'p'),
        expected: 'users_pkey',
      },
      {
        description: 'users_mail_id_fkey with ON DELETE CASCADE',
        sql: `select count(*) from pg_constraint where conname = 'users_mail_id_fkey' and contype = 'f' and confdeltype = 'c'`,
        expected: '1',
      },
      {
        description: 'users_event_id_fkey',
        sql: constraintCount('users_event_id_fkey', 'f'),
        expected: '1',
      },
      {
        description: 'the inserted users row',
        sql: 'select count(*) from public.users',
        expected: '1',
      },
    ],
  };
};

const dropTableScene = (): LiveScene => {
  const a = table('a', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('b_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'a_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['b_id'], identity('b'), { name: 'a_b_id_fkey', referencedColumns: ['id'] }),
    ],
  });
  const b = table('b', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('a_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'b_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['a_id'], identity('a'), { name: 'b_a_id_fkey', referencedColumns: ['id'] }),
    ],
  });
  const child = table('child', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'child_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['parent_id'], identity('parent'), {
        name: 'child_parent_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const node = table('node', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'node_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['parent_id'], identity('node'), {
        name: 'node_parent_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const parent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });

  return {
    name: 'drop-table',
    baseline: model(a, b, child, node, parent),
    target: model(),
    baselineChecks: [
      {
        description: 'baseline tables',
        sql: TABLES,
        expected: 'a,b,child,node,parent',
      },
      { description: 'baseline foreign keys in public', sql: FK_COUNT, expected: '4' },
      {
        description: 'baseline a columns by ordinal position',
        sql: columnsByPosition('a'),
        expected: 'id,b_id',
      },
    ],
    checks: [{ description: 'tables left', sql: TABLE_COUNT, expected: '0' }],
  };
};

const mixedScene = (): LiveScene => {
  const audit = table('audit', { columns: [column('id', { type: 'integer' })] });
  const legacy = table('legacy', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'legacy_pkey', columns: ['id'] },
  });
  const legacyNotes = table('legacy_notes', {
    columns: [column('id', { type: 'integer' }), column('legacy_id', { type: 'integer' })],
    foreignKeys: [
      foreignKey(['legacy_id'], identity('legacy'), {
        name: 'legacy_notes_legacy_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const groups = table('groups', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'groups_pkey', columns: ['id'] },
  });
  const orders = table('orders', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('legacy_id', { type: 'integer' }),
    ],
    foreignKeys: [
      foreignKey(['legacy_id'], identity('legacy'), {
        name: 'orders_legacy_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const users = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('name', { type: 'character varying(12)' }),
      column('obsolete', { type: 'integer' }),
      column('group_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['obsolete'], identity('legacy'), {
        name: 'users_obsolete_fkey',
        referencedColumns: ['id'],
      }),
      foreignKey(['group_id'], identity('groups'), {
        name: 'users_group_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });

  const ordersWithoutForeignKey = table('orders', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('legacy_id', { type: 'integer' }),
    ],
    foreignKeys: [],
  });
  const sessions = table('sessions', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('user_id', { type: 'integer', notNull: true }),
    ],
    primaryKey: { name: 'sessions_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['user_id'], identity('users'), {
        name: 'sessions_user_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const usersTarget = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('name'),
      column('group_id', { type: 'integer' }),
      column('email'),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: [
      foreignKey(['group_id'], identity('groups'), {
        name: 'users_group_id_fkey',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
      }),
    ],
  });

  return {
    name: 'mixed',
    baseline: model(audit, legacy, legacyNotes, groups, orders, users),
    target: model(groups, ordersWithoutForeignKey, sessions, usersTarget),
    baselineChecks: [
      {
        description: 'baseline tables',
        sql: TABLES,
        expected: 'audit,groups,legacy,legacy_notes,orders,users',
      },
    ],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.groups (id) VALUES (1);
    INSERT INTO public.users (id, name, group_id) VALUES (1, 'n', 1);
    INSERT INTO public.sessions (id, user_id) VALUES (1, 1);
END
$do$;`,
    ],
    checks: [
      { description: 'tables left', sql: TABLES, expected: 'groups,orders,sessions,users' },
      {
        description: 'users columns by ordinal position',
        sql: columnsByPosition('users'),
        expected: 'id,name,group_id,email',
      },
      {
        description: 'users.name type',
        sql: columnFact('users', 'name', 'data_type'),
        expected: 'text',
      },
      {
        description: 'users primary key',
        sql: constraintName('users', 'p'),
        expected: 'users_pkey',
      },
      {
        description: 'users_group_id_fkey with ON DELETE CASCADE',
        sql: `select count(*) from pg_constraint where conname = 'users_group_id_fkey' and contype = 'f' and confdeltype = 'c'`,
        expected: '1',
      },
      {
        description: 'sessions_user_id_fkey',
        sql: constraintCount('sessions_user_id_fkey', 'f'),
        expected: '1',
      },
      {
        description: 'the inserted sessions row',
        sql: 'select count(*) from public.sessions',
        expected: '1',
      },
    ],
  };
};

const primaryKeyChangeScene = (): LiveScene => {
  const c = table('c', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'c_pkey', columns: ['id'] },
  });
  const e = table('e', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'e_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['c_id'], identity('c'), { name: 'e_c_id_fkey', referencedColumns: ['id'] }),
    ],
  });
  const f = table('f', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'f_pkey', columns: ['id'] },
    foreignKeys: [foreignKey(['c_id'], identity('c'), { name: 'f_c_id_fkey' })],
  });
  const p = table('p', {
    columns: [
      column('a', { type: 'integer', notNull: true }),
      column('b', { type: 'integer', notNull: true }),
    ],
    primaryKey: { name: 'p_pkey', columns: ['a', 'b'] },
  });
  const q = table('q', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('pa', { type: 'integer' }),
      column('pb', { type: 'integer' }),
    ],
    primaryKey: { name: 'q_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['pa', 'pb'], identity('p'), {
        name: 'q_p_fkey',
        referencedColumns: ['a', 'b'],
      }),
    ],
  });
  const t = table('t', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['parent_id'], identity('t'), {
        name: 't_parent_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });

  return {
    name: 'primary-key-change',
    baseline: model(c, e, f, p, q, t),
    target: model(
      { ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } },
      e,
      f,
      { ...p, primaryKey: { name: 'p_pkey_v2', columns: ['b', 'a'] } },
      q,
      { ...t, primaryKey: { name: 't_pkey_v2', columns: ['id'] } },
    ),
    baselineChecks: [
      {
        description: 'baseline primary keys',
        sql:
          "select string_agg(conname, ',' order by conname) from pg_constraint where contype = 'p'" +
          " and connamespace = 'public'::regnamespace",
        expected: 'c_pkey,e_pkey,f_pkey,p_pkey,q_pkey,t_pkey',
      },
      { description: 'baseline foreign keys in public', sql: FK_COUNT, expected: '4' },
    ],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.c (id) VALUES (1);
    INSERT INTO public.e (id, c_id) VALUES (1, 1);
    INSERT INTO public.f (id, c_id) VALUES (1, 1);
    INSERT INTO public.p (a, b) VALUES (1, 2);
    INSERT INTO public.q (id, pa, pb) VALUES (1, 1, 2);
    INSERT INTO public.t (id, parent_id) VALUES (1, NULL);
    INSERT INTO public.t (id, parent_id) VALUES (2, 1);
END
$do$;`,
    ],
    checks: [
      {
        description: 'primary keys',
        sql:
          "select string_agg(conname, ',' order by conname) from pg_constraint where contype = 'p'" +
          " and connamespace = 'public'::regnamespace",
        expected: 'c_pkey_v2,e_pkey,f_pkey,p_pkey_v2,q_pkey,t_pkey_v2',
      },
      {
        description: 'reordered primary-key definition',
        sql: constraintDef('p_pkey_v2'),
        expected: 'PRIMARY KEY (b, a)',
      },
      { description: 'foreign keys in public', sql: FK_COUNT, expected: '4' },
      {
        description: 'inferred foreign-key definition',
        sql: constraintDef('f_c_id_fkey'),
        expected: 'FOREIGN KEY (c_id) REFERENCES c(id)',
      },
      {
        description: 'q columns by ordinal position',
        sql: columnsByPosition('q'),
        expected: 'id,pa,pb',
      },
      {
        description: 'inserted rows across the scene',
        sql:
          'select (select count(*) from public.c) + (select count(*) from public.e)' +
          ' + (select count(*) from public.f) + (select count(*) from public.p)' +
          ' + (select count(*) from public.q) + (select count(*) from public.t)',
        expected: '7',
      },
    ],
  };
};

/** A table holding a named primary key: the two-table shapes the r1 scenes share. */
const r1Tables = (): {
  c: Table;
  cTarget: Table;
  e: Table;
  p: Table;
  pTarget: Table;
  q: Table;
  t: Table;
  tTarget: Table;
} => {
  const c = table('c', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'c_pkey', columns: ['id'] },
  });
  const e = table('e', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'e_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['c_id'], identity('c'), { name: 'e_c_id_fkey', referencedColumns: ['id'] }),
    ],
  });
  const p = table('p', {
    columns: [
      column('a', { type: 'integer', notNull: true }),
      column('b', { type: 'integer', notNull: true }),
    ],
    primaryKey: { name: 'p_pkey', columns: ['a', 'b'] },
  });
  const q = table('q', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('pa', { type: 'integer' }),
      column('pb', { type: 'integer' }),
    ],
    primaryKey: { name: 'q_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['pa', 'pb'], identity('p'), { name: 'q_p_fkey', referencedColumns: ['a', 'b'] }),
    ],
  });
  const t = table('t', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['parent_id'], identity('t'), {
        name: 't_parent_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });

  return {
    c,
    cTarget: { ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } },
    e,
    p,
    pTarget: { ...p, primaryKey: { name: 'p_pkey_v2', columns: ['b', 'a'] } },
    q,
    t,
    tTarget: { ...t, primaryKey: { name: 't_pkey_v2', columns: ['id'] } },
  };
};

/**
 * R1a: a primary-key rename under a surviving foreign key with explicit referenced columns;
 * R1b: a composite primary-key reorder under a surviving composite foreign key; R1c: the same
 * rename under a foreign key that omits its referenced columns; R1d: the same rename under a
 * self-referencing foreign key.
 */
const r1Scenes = (): readonly LiveScene[] => {
  const { c, cTarget, e, p, pTarget, q, t, tTarget } = r1Tables();
  const inferredE = table('e', {
    columns: e.columns,
    primaryKey: e.primaryKey,
    foreignKeys: [foreignKey(['c_id'], identity('c'), { name: 'e_c_id_fkey' })],
  });

  return [
    {
      name: 'r1a-pk-rename',
      baseline: model(c, e),
      target: model(cTarget, e),
      probes: [
        `DO $do$
BEGIN
    INSERT INTO public.c (id) VALUES (1);
    INSERT INTO public.e (id, c_id) VALUES (1, 1);
END
$do$;`,
      ],
      checks: [
        { description: 'c primary key', sql: constraintName('c', 'p'), expected: 'c_pkey_v2' },
        {
          description: 'e_c_id_fkey',
          sql: constraintCount('e_c_id_fkey', 'f'),
          expected: '1',
        },
        {
          description: 'inserted rows across the scene',
          sql: 'select (select count(*) from public.c) + (select count(*) from public.e)',
          expected: '2',
        },
      ],
    },
    {
      name: 'r1b-pk-reorder',
      baseline: model(p, q),
      target: model(pTarget, q),
      probes: [
        `DO $do$
BEGIN
    INSERT INTO public.p (a, b) VALUES (1, 2);
    INSERT INTO public.q (id, pa, pb) VALUES (1, 1, 2);
END
$do$;`,
      ],
      checks: [
        {
          description: 'reordered primary-key definition',
          sql: constraintDef('p_pkey_v2'),
          expected: 'PRIMARY KEY (b, a)',
        },
        {
          description: 'q_p_fkey',
          sql: constraintCount('q_p_fkey', 'f'),
          expected: '1',
        },
        {
          description: 'inserted rows across the scene',
          sql: 'select (select count(*) from public.p) + (select count(*) from public.q)',
          expected: '2',
        },
      ],
    },
    {
      name: 'r1c-pk-rename-inferred',
      baseline: model(c, inferredE),
      target: model(cTarget, inferredE),
      probes: [
        `DO $do$
BEGIN
    INSERT INTO public.c (id) VALUES (1);
    INSERT INTO public.e (id, c_id) VALUES (1, 1);
END
$do$;`,
      ],
      checks: [
        { description: 'c primary key', sql: constraintName('c', 'p'), expected: 'c_pkey_v2' },
        {
          description: 'inferred foreign-key definition',
          sql: constraintDef('e_c_id_fkey'),
          expected: 'FOREIGN KEY (c_id) REFERENCES c(id)',
        },
        {
          description: 'inserted rows across the scene',
          sql: 'select (select count(*) from public.c) + (select count(*) from public.e)',
          expected: '2',
        },
      ],
    },
    {
      name: 'r1d-pk-rename-self',
      baseline: model(t),
      target: model(tTarget),
      probes: [
        `DO $do$
BEGIN
    INSERT INTO public.t (id, parent_id) VALUES (1, NULL);
    INSERT INTO public.t (id, parent_id) VALUES (2, 1);
END
$do$;`,
      ],
      checks: [
        { description: 't primary key', sql: constraintName('t', 'p'), expected: 't_pkey_v2' },
        {
          description: 't_parent_id_fkey',
          sql: constraintCount('t_parent_id_fkey', 'f'),
          expected: '1',
        },
        { description: 'inserted rows', sql: 'select count(*) from public.t', expected: '2' },
      ],
    },
  ];
};

const pkdropRemovedRefScene = (): LiveScene => ({
  name: 'pkdrop-removedref',
  baseline: model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true })],
      primaryKey: { name: 't_pkey', columns: ['id'] },
    }),
    table('x', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('t_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'x_pkey', columns: ['id'] },
      foreignKeys: [foreignKey(['t_id'], identity('t'), { name: 'x_t_id_fkey' })],
    }),
  ),
  target: model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true })],
    }),
  ),
  baselineChecks: [
    {
      description: 'baseline x_t_id_fkey',
      sql: constraintCount('x_t_id_fkey', 'f'),
      expected: '1',
    },
  ],
  checks: [
    {
      description: 't is kept without a primary key',
      sql:
        "select 't' || '|' || count(*) from pg_constraint" +
        " where conrelid = 'public.t'::regclass and contype = 'p'",
      expected: 't|0',
    },
    { description: 'x is dropped', sql: tableExists('x'), expected: 'x|0' },
  ],
});

const coldropRemovedRefScene = (): LiveScene => ({
  name: 'coldrop-removedref',
  baseline: model(
    table('t', {
      columns: [column('c', { type: 'integer', notNull: true }), column('d', { type: 'integer' })],
      primaryKey: { name: 't_pkey', columns: ['c'] },
    }),
    table('x', {
      columns: [column('id', { type: 'integer', notNull: true }), column('c', { type: 'integer' })],
      primaryKey: { name: 'x_pkey', columns: ['id'] },
      foreignKeys: [
        foreignKey(['c'], identity('t'), { name: 'x_c_fkey', referencedColumns: ['c'] }),
      ],
    }),
  ),
  target: model(
    table('t', {
      columns: [column('d', { type: 'integer', notNull: true })],
      primaryKey: { name: 't_d_pkey', columns: ['d'] },
    }),
  ),
  baselineChecks: [
    { description: 'baseline x_c_fkey', sql: constraintCount('x_c_fkey', 'f'), expected: '1' },
  ],
  checks: [
    {
      description: 't columns by ordinal position',
      sql: columnsByPosition('t'),
      expected: 'd',
    },
    { description: 't primary key', sql: constraintName('t', 'p'), expected: 't_d_pkey' },
    { description: 'x is dropped', sql: tableExists('x'), expected: 'x|0' },
  ],
});

const twocycleScene = (): LiveScene => ({
  name: 'twocycle',
  baseline: model(
    table('a', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('b_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'a_pkey', columns: ['id'] },
      foreignKeys: [
        foreignKey(['b_id'], identity('b'), { name: 'a_b_id_fkey', referencedColumns: ['id'] }),
      ],
    }),
    table('b', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('a_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'b_pkey', columns: ['id'] },
      foreignKeys: [
        foreignKey(['a_id'], identity('a'), { name: 'b_a_id_fkey', referencedColumns: ['id'] }),
      ],
    }),
  ),
  target: model(),
  baselineChecks: [
    { description: 'baseline foreign keys in public', sql: FK_COUNT, expected: '2' },
  ],
  checks: [{ description: 'tables left', sql: TABLE_COUNT, expected: '0' }],
});

const smallvictimScene = (): LiveScene => ({
  name: 'smallvictim',
  baseline: model(
    table('a', {
      columns: [column('id', { type: 'integer', notNull: true })],
      primaryKey: { name: 'a_pkey', columns: ['id'] },
    }),
    table('b', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('a_id', { type: 'integer' }),
        column('c_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'b_pkey', columns: ['id'] },
      foreignKeys: [
        foreignKey(['a_id'], identity('a'), { name: 'b_a_id_fkey' }),
        foreignKey(['c_id'], identity('c'), { name: 'b_c_id_fkey' }),
      ],
    }),
    table('c', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('a2_id', { type: 'integer' }),
        column('a_id', { type: 'integer' }),
        column('b_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'c_pkey', columns: ['id'] },
      foreignKeys: [
        foreignKey(['a2_id'], identity('a'), { name: 'c_a2_id_fkey' }),
        foreignKey(['a_id'], identity('a'), { name: 'c_a_id_fkey' }),
        foreignKey(['b_id'], identity('b'), { name: 'c_b_id_fkey' }),
      ],
    }),
  ),
  target: model(),
  baselineChecks: [
    { description: 'baseline foreign keys in public', sql: FK_COUNT, expected: '5' },
  ],
  checks: [{ description: 'tables left', sql: TABLE_COUNT, expected: '0' }],
});

const unnamedDropScene = (): LiveScene => ({
  name: 'unnamed-drop',
  baseline: model(
    table('ufk', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
      foreignKeys: [foreignKey(['a', 'b'], identity('up'), { referencedColumns: ['a', 'b'] })],
    }),
    table('up', {
      columns: [
        column('a', { type: 'integer', notNull: true }),
        column('b', { type: 'integer', notNull: true }),
      ],
      primaryKey: { columns: ['a', 'b'] },
    }),
  ),
  target: model(),
  checks: [{ description: 'tables left', sql: TABLE_COUNT, expected: '0' }],
});

const unnamedKeptScene = (): LiveScene => ({
  name: 'unnamed-kept',
  baseline: model(
    table('ufk', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
      foreignKeys: [foreignKey(['a', 'b'], identity('up'), { referencedColumns: ['a', 'b'] })],
    }),
    table('up', {
      columns: [
        column('a', { type: 'integer', notNull: true }),
        column('b', { type: 'integer', notNull: true }),
      ],
      primaryKey: { columns: ['a', 'b'] },
    }),
  ),
  target: model(
    table('ufk', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
    }),
    table('up', {
      columns: [
        column('a', { type: 'integer', notNull: true }),
        column('b', { type: 'integer', notNull: true }),
      ],
    }),
  ),
  checks: [
    { description: 'tables kept', sql: TABLES, expected: 'ufk,up' },
    {
      description: 'table constraints left in public',
      // PostgreSQL 18 records column NOT NULL specifications in
      // `pg_constraint` with `contype = 'n'`; the scene asserts only that the
      // unnamed primary-key and foreign-key constraints are gone, so count
      // real table constraints and ignore the NOT NULL records.
      sql:
        'select count(*) from pg_constraint' +
        " where connamespace = 'public'::regnamespace and contype in ('p', 'f', 'u', 'c', 'x')",
      expected: '0',
    },
  ],
});

const defaultChangeScene = (): LiveScene => {
  const baseline = table('t', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('kept', { default: "'original'" }),
      column('added'),
      column('dropped', { default: "'old'" }),
      column('changed', { default: "'first'" }),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const target = table('t', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('kept', { default: "'original'" }),
      column('added', { default: "'new'" }),
      column('dropped'),
      column('changed', { default: "'second'" }),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });

  return {
    name: 'default-change',
    baseline: model(baseline),
    target: model(target),
    baselineChecks: [
      {
        description: 'baseline added has no default',
        sql: columnFact('t', 'added', "coalesce(column_default, 'none')"),
        expected: 'none',
      },
      {
        description: 'baseline dropped default',
        sql: columnFact('t', 'dropped', 'column_default'),
        expected: "'old'::text",
      },
      {
        description: 'baseline changed default',
        sql: columnFact('t', 'changed', 'column_default'),
        expected: "'first'::text",
      },
    ],
    planChecks: [
      {
        description: 'the migration alters only the three differing defaults',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'alter-column,alter-column,alter-column') {
            return `unexpected steps: ${kinds}`;
          }
          const altered = steps.flatMap((step) =>
            step.kind === 'alter-column'
              ? step.fields.map((field) => `${step.name}.${field.field}`)
              : [],
          );
          return altered.join(',') === 'added.default,dropped.default,changed.default'
            ? undefined
            : `altered: ${altered.join(',')}`;
        },
      },
    ],
    probes: [`INSERT INTO public.t (id) VALUES (1);`],
    checks: [
      {
        description: 'added default',
        sql: columnFact('t', 'added', 'column_default'),
        expected: "'new'::text",
      },
      {
        description: 'changed default',
        sql: columnFact('t', 'changed', 'column_default'),
        expected: "'second'::text",
      },
      {
        description: 'kept default',
        sql: columnFact('t', 'kept', 'column_default'),
        expected: "'original'::text",
      },
      {
        description: 'dropped default is gone',
        sql: columnFact('t', 'dropped', "coalesce(column_default, 'none')"),
        expected: 'none',
      },
      {
        description: 'the inserted row takes the migrated defaults',
        sql:
          "select coalesce(kept, 'null') || '|' || coalesce(added, 'null') || '|' ||" +
          " coalesce(dropped, 'null') || '|' || coalesce(changed, 'null')" +
          ' from public.t where id = 1',
        expected: 'original|new|null|second',
      },
    ],
  };
};

const primaryKeyAddScene = (): LiveScene => ({
  name: 'primary-key-add',
  baseline: model(
    table('t', {
      columns: [column('id', { type: 'integer' }), column('note')],
    }),
  ),
  target: model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true }), column('note')],
      primaryKey: { name: 't_pkey', columns: ['id'] },
    }),
  ),
  baselineChecks: [
    {
      description: 'baseline t has no primary key',
      sql: constraintCount('t_pkey', 'p'),
      expected: '0',
    },
    {
      description: 'baseline t.id is nullable',
      sql: columnFact('t', 'id', 'is_nullable'),
      expected: 'YES',
    },
  ],
  planChecks: [
    {
      description: 'the migration sets NOT NULL before adding the primary key',
      failure: (steps) => {
        const kinds = steps.map((step) => step.kind).join(',');
        return kinds === 'alter-column,add-primary-key' ? undefined : `unexpected steps: ${kinds}`;
      },
    },
  ],
  probes: [`INSERT INTO public.t (id, note) VALUES (1, 'kept');`],
  checks: [
    { description: 't primary key', sql: constraintName('t', 'p'), expected: 't_pkey' },
    {
      description: 't primary-key definition',
      sql: constraintDef('t_pkey'),
      expected: 'PRIMARY KEY (id)',
    },
    { description: 't.id is NOT NULL', sql: columnFact('t', 'id', 'is_nullable'), expected: 'NO' },
    { description: 'the inserted row', sql: 'select count(*) from public.t', expected: '1' },
  ],
});

const serialCreateScene = (): LiveScene => {
  const users = table('users', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
  });
  const auditEntries = table('audit_entries', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        default: "nextval('public.audit_entries_id_seq'::regclass)",
      }),
      column('actor', { notNull: true }),
      column('action', { notNull: true }),
      column('at', { type: 'timestamp with time zone', notNull: true, default: 'now()' }),
    ],
    primaryKey: { name: 'audit_entries_pkey', columns: ['id'] },
  });
  const auditEntriesIdSeq = sequence('audit_entries_id_seq', {
    ownedBy: sequenceOwner('audit_entries', 'id'),
  });

  return {
    name: 'serial-create',
    baseline: model(users),
    target: withSequences([users, auditEntries], [auditEntriesIdSeq]),
    baselineChecks: [
      { description: 'baseline tables', sql: TABLES, expected: 'users' },
      { description: 'baseline has no sequences', sql: SEQUENCES, expected: '' },
    ],
    probes: [
      "INSERT INTO public.audit_entries (actor, action) VALUES ('ada', 'login'), ('ada', 'logout');",
    ],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'audit_entries,users' },
      {
        description: 'audit_entries.id resolves through pg_get_serial_sequence',
        sql: serialSequenceIs('audit_entries', 'id', 'audit_entries_id_seq'),
        expected: 'audit_entries_id_seq|true',
      },
      {
        description: 'audit_entries_id_seq ownership',
        sql: sequenceOwnership('audit_entries_id_seq'),
        expected: 'audit_entries.id',
      },
      {
        description: 'audit_entries_id_seq parameters',
        sql: sequenceParams('audit_entries_id_seq'),
        expected: 'bigint|1|1|9223372036854775807|1|false|1',
      },
      {
        description: 'audit_entries.id carries a default',
        sql: columnFact('audit_entries', 'id', 'column_default is not null'),
        expected: 't',
      },
      {
        description: 'the default generated keys 1 and 2',
        sql: "select string_agg(id::text, ',' order by id) from public.audit_entries",
        expected: '1,2',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

const sequenceAddDropScene = (): LiveScene => {
  const users = table('users', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
  });
  const dropMe = sequence('drop_me', {
    dataType: 'integer',
    increment: '3',
    minValue: '-10',
    maxValue: '1000',
    start: '-7',
    cache: '5',
    cycle: true,
  });
  const keepMe = sequence('keep_me', { dataType: 'smallint' });
  const addMe = sequence('add_me', {
    dataType: 'smallint',
    increment: '2',
    minValue: '10',
    maxValue: '32000',
    start: '20',
    cache: '7',
  });

  return {
    name: 'sequence-add-drop',
    baseline: withSequences([users], [dropMe, keepMe]),
    target: withSequences([users], [addMe, keepMe]),
    baselineChecks: [
      { description: 'baseline sequences', sql: SEQUENCES, expected: 'drop_me,keep_me' },
      {
        description: 'baseline drop_me parameters',
        sql: sequenceParams('drop_me'),
        expected: 'integer|-7|-10|1000|3|true|5',
      },
    ],
    checks: [
      { description: 'sequences left', sql: SEQUENCES, expected: 'add_me,keep_me' },
      {
        description: 'added sequence parameters',
        sql: sequenceParams('add_me'),
        expected: 'smallint|20|10|32000|2|false|7',
      },
      {
        description: 'kept sequence parameters',
        sql: sequenceParams('keep_me'),
        expected: 'smallint|1|1|32767|1|false|1',
      },
      {
        description: 'removed sequence is gone',
        sql:
          "select count(*) from pg_sequences where schemaname = 'public'" +
          " and sequencename = 'drop_me'",
        expected: '0',
      },
      {
        description: 'added sequence is unowned',
        sql: sequenceOwnership('add_me'),
        expected: 'none',
      },
      { description: 'tables left', sql: TABLES, expected: 'users' },
    ],
    introspection: { assert: 'matches-import' },
  };
};

const sequenceAlterScene = (): LiveScene => {
  const oldOwner = table('old_owner', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('marker', { type: 'bigint' }),
    ],
    primaryKey: { name: 'old_owner_pkey', columns: ['id'] },
  });
  const newOwner = table('new_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'new_owner_pkey', columns: ['id'] },
  });

  return {
    name: 'sequence-alter',
    baseline: withSequences(
      [oldOwner, newOwner],
      [
        sequence('as_type_seq', { dataType: 'integer' }),
        sequence('opts_seq'),
        sequence('replace_seq', { ownedBy: sequenceOwner('old_owner', 'id') }),
        sequence('detach_seq', { ownedBy: sequenceOwner('old_owner', 'marker') }),
      ],
    ),
    target: withSequences(
      [oldOwner, newOwner],
      [
        sequence('as_type_seq', { dataType: 'bigint', maxValue: '2147483647' }),
        sequence('opts_seq', { increment: '5', start: '10', cache: '4', cycle: true }),
        sequence('replace_seq', { ownedBy: sequenceOwner('new_owner', 'id') }),
        sequence('detach_seq'),
      ],
    ),
    baselineChecks: [
      {
        description: 'baseline sequences',
        sql: SEQUENCES,
        expected: 'as_type_seq,detach_seq,opts_seq,replace_seq',
      },
      {
        description: 'baseline as_type_seq parameters',
        sql: sequenceParams('as_type_seq'),
        expected: 'integer|1|1|2147483647|1|false|1',
      },
      {
        description: 'baseline replace_seq ownership',
        sql: sequenceOwnership('replace_seq'),
        expected: 'old_owner.id',
      },
      {
        description: 'baseline detach_seq ownership',
        sql: sequenceOwnership('detach_seq'),
        expected: 'old_owner.marker',
      },
    ],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.old_owner (id, marker) VALUES (1, 2);
    INSERT INTO public.new_owner (id) VALUES (1);
END
$do$;`,
    ],
    checks: [
      {
        description: 'as_type_seq parameters after the AS change',
        sql: sequenceParams('as_type_seq'),
        expected: 'bigint|1|1|2147483647|1|false|1',
      },
      {
        description: 'opts_seq parameters after the option alters',
        sql: sequenceParams('opts_seq'),
        expected: 'bigint|10|1|9223372036854775807|5|true|4',
      },
      {
        description: 'replace_seq re-owned to new_owner.id',
        sql: sequenceOwnership('replace_seq'),
        expected: 'new_owner.id',
      },
      {
        description: 'old_owner.id no longer resolves a serial sequence',
        sql: serialSequenceOrNone('old_owner', 'id'),
        expected: 'none',
      },
      {
        description: 'detach_seq is detached',
        sql: sequenceOwnership('detach_seq'),
        expected: 'none',
      },
      {
        description: 'inserted rows across the scene',
        sql:
          'select (select count(*) from public.old_owner)' +
          ' + (select count(*) from public.new_owner)',
        expected: '2',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

const ownerDropOrderScene = (): LiveScene => {
  const detachOwner = table('detach_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'detach_owner_pkey', columns: ['id'] },
  });
  const cascadeOwner = table('cascade_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'cascade_owner_pkey', columns: ['id'] },
  });
  const columnOwner = table('column_owner', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('extra', { type: 'bigint' })],
    primaryKey: { name: 'column_owner_pkey', columns: ['id'] },
  });
  const columnOwnerTarget = table('column_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'column_owner_pkey', columns: ['id'] },
  });

  return {
    name: 'owner-drop-order',
    baseline: withSequences(
      [detachOwner, cascadeOwner, columnOwner],
      [
        sequence('detach_owner_id_seq', { ownedBy: sequenceOwner('detach_owner', 'id') }),
        sequence('cascade_owner_id_seq', { ownedBy: sequenceOwner('cascade_owner', 'id') }),
        sequence('column_owner_extra_seq', { ownedBy: sequenceOwner('column_owner', 'extra') }),
      ],
    ),
    target: withSequences([columnOwnerTarget], [sequence('detach_owner_id_seq')]),
    baselineChecks: [
      {
        description: 'baseline sequences',
        sql: SEQUENCES,
        expected: 'cascade_owner_id_seq,column_owner_extra_seq,detach_owner_id_seq',
      },
      {
        description: 'baseline detach_owner_id_seq ownership',
        sql: sequenceOwnership('detach_owner_id_seq'),
        expected: 'detach_owner.id',
      },
      {
        description: 'baseline column_owner_extra_seq ownership',
        sql: sequenceOwnership('column_owner_extra_seq'),
        expected: 'column_owner.extra',
      },
    ],
    probes: [
      'INSERT INTO public.column_owner (id) VALUES (1);',
      "SELECT nextval('public.detach_owner_id_seq');",
    ],
    checks: [
      { description: 'tables left', sql: TABLES, expected: 'column_owner' },
      { description: 'sequences left', sql: SEQUENCES, expected: 'detach_owner_id_seq' },
      {
        description: 'detach_owner_id_seq survived its owner, unowned',
        sql: sequenceOwnership('detach_owner_id_seq'),
        expected: 'none',
      },
      {
        description: 'detach_owner_id_seq parameters are unchanged',
        sql: sequenceParams('detach_owner_id_seq'),
        expected: 'bigint|1|1|9223372036854775807|1|false|1',
      },
      {
        description: 'column_owner columns',
        sql: columnsByPosition('column_owner'),
        expected: 'id',
      },
      {
        description: 'the inserted column_owner row',
        sql: 'select count(*) from public.column_owner',
        expected: '1',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

const detachedDropScene = (): LiveScene => {
  const t = table('t', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        default: "nextval('public.gone_seq'::regclass)",
      }),
      column('note'),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const tTarget = table('t', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('note')],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });

  return {
    name: 'detached-drop',
    baseline: withSequences([t], [sequence('gone_seq', { start: '1000' })]),
    target: model(tTarget),
    baselineChecks: [
      { description: 'baseline sequences', sql: SEQUENCES, expected: 'gone_seq' },
      {
        description: 'baseline gone_seq is unowned',
        sql: sequenceOwnership('gone_seq'),
        expected: 'none',
      },
      {
        description: 'baseline t.id default references gone_seq',
        sql: columnFact('t', 'id', "position('gone_seq' in column_default) > 0"),
        expected: 't',
      },
    ],
    probes: ["INSERT INTO public.t (id, note) VALUES (5, 'kept');"],
    checks: [
      { description: 'sequences left', sql: SEQUENCES, expected: '' },
      {
        description: 't.id default is dropped',
        sql: columnFact('t', 'id', "coalesce(column_default, 'none')"),
        expected: 'none',
      },
      { description: 't columns', sql: columnsByPosition('t'), expected: 'id,note' },
      {
        description: 'the inserted row',
        sql: 'select count(*) from public.t where id = 5',
        expected: '1',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

const identityCreateScene = (): LiveScene => {
  const users = table('users', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { sequenceName: sequenceIdentity('users_id_seq') }),
      }),
      column('alias_id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'by default',
          sequenceName: sequenceIdentity('users_alias_seq'),
          increment: '5',
          minValue: '10',
          maxValue: '500',
          start: '100',
          cache: '4',
          cycle: true,
        }),
      }),
      column('name', { notNull: true }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
  });
  const events = table('events', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', {
          sequenceName: sequenceIdentity('events_id_seq'),
          increment: '-1',
        }),
      }),
      column('seq', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'by default',
          sequenceName: sequenceIdentity('events_seq_seq'),
          increment: '-4',
          minValue: '-1000',
          start: '-8',
          cache: '2',
          cycle: true,
        }),
      }),
      column('note'),
    ],
    primaryKey: { name: 'events_pkey', columns: ['id'] },
  });

  return {
    name: 'identity-create',
    baseline: model(),
    target: model(users, events),
    baselineChecks: [
      { description: 'baseline has no tables', sql: TABLE_COUNT, expected: '0' },
      { description: 'baseline has no sequences', sql: SEQUENCES, expected: '' },
    ],
    probes: [
      "INSERT INTO public.users (name) VALUES ('ada'), ('grace');",
      "INSERT INTO public.events (note) VALUES ('boot'), ('halt');",
    ],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'events,users' },
      {
        description: 'users.id is GENERATED ALWAYS',
        sql: attributeIdentity('users', 'id'),
        expected: 'a',
      },
      {
        description: 'users.alias_id is GENERATED BY DEFAULT',
        sql: attributeIdentity('users', 'alias_id'),
        expected: 'd',
      },
      {
        description: 'events.id is GENERATED ALWAYS',
        sql: attributeIdentity('events', 'id'),
        expected: 'a',
      },
      {
        description: 'events.seq is GENERATED BY DEFAULT',
        sql: attributeIdentity('events', 'seq'),
        expected: 'd',
      },
      {
        description: 'users.id resolves through pg_get_serial_sequence',
        sql: serialSequenceIs('users', 'id', 'users_id_seq'),
        expected: 'users_id_seq|true',
      },
      {
        description: 'users.alias_id resolves through pg_get_serial_sequence',
        sql: serialSequenceIs('users', 'alias_id', 'users_alias_seq'),
        expected: 'users_alias_seq|true',
      },
      {
        description: 'events.id resolves through pg_get_serial_sequence',
        sql: serialSequenceIs('events', 'id', 'events_id_seq'),
        expected: 'events_id_seq|true',
      },
      {
        description: 'users_id_seq is an identity dependency (pg_depend deptype i)',
        sql: identityOwnership('users_id_seq'),
        expected: 'users.id',
      },
      {
        description: 'users_alias_seq is an identity dependency (pg_depend deptype i)',
        sql: identityOwnership('users_alias_seq'),
        expected: 'users.alias_id',
      },
      {
        description: 'events_id_seq is a descending identity dependency',
        sql: identityOwnership('events_id_seq'),
        expected: 'events.id',
      },
      {
        description: 'users_id_seq parameters',
        sql: sequenceParams('users_id_seq'),
        expected: 'bigint|1|1|9223372036854775807|1|false|1',
      },
      {
        description: 'users_alias_seq parameters',
        sql: sequenceParams('users_alias_seq'),
        expected: 'integer|100|10|500|5|true|4',
      },
      {
        description: 'events_id_seq parameters, descending defaults',
        sql: sequenceParams('events_id_seq'),
        expected: 'bigint|-1|-9223372036854775808|-1|-1|false|1',
      },
      {
        description: 'events_seq_seq parameters, descending and explicit',
        sql: sequenceParams('events_seq_seq'),
        expected: 'integer|-8|-1000|-1|-4|true|2',
      },
      {
        description: 'the generated keys',
        sql:
          "select (select string_agg(id::text, ',' order by id) from public.users)" +
          " || '|' || (select string_agg(alias_id::text, ',' order by alias_id) from public.users)" +
          " || '|' || (select string_agg(id::text, ',' order by id desc) from public.events)" +
          " || '|' || (select string_agg(seq::text, ',' order by seq desc) from public.events)",
        expected: '1,2|100,105|-1,-2|-8,-12',
      },
    ],
  };
};

const identityAlterScene = (): LiveScene => {
  const appUsers = table('app_users', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          sequenceName: sequenceIdentity('app_users_id_seq'),
          minValue: '1',
          maxValue: '1000',
          start: '500',
        }),
      }),
      column('name'),
    ],
    primaryKey: { name: 'app_users_pkey', columns: ['id'] },
  });
  const auditLog = table('audit_log', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'by default',
          sequenceName: sequenceIdentity('audit_log_id_seq'),
          maxValue: '900',
          cycle: true,
        }),
      }),
      column('action'),
    ],
    primaryKey: { name: 'audit_log_pkey', columns: ['id'] },
  });
  const appUsersTarget = table('app_users', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'by default',
          sequenceName: sequenceIdentity('app_users_id_seq'),
          increment: '2',
          minValue: '100',
          maxValue: '1000',
          start: '600',
          cache: '3',
          cycle: true,
        }),
      }),
      column('name'),
    ],
    primaryKey: { name: 'app_users_pkey', columns: ['id'] },
  });
  const auditLogTarget = table('audit_log', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'always',
          sequenceName: sequenceIdentity('audit_log_id_seq'),
          increment: '3',
          minValue: '0',
          maxValue: '1000',
          start: '20',
          cache: '7',
        }),
      }),
      column('action'),
    ],
    primaryKey: { name: 'audit_log_pkey', columns: ['id'] },
  });

  return {
    name: 'identity-alter',
    baseline: model(appUsers, auditLog),
    target: model(appUsersTarget, auditLogTarget),
    baselineChecks: [
      { description: 'baseline tables', sql: TABLES, expected: 'app_users,audit_log' },
      {
        description: 'baseline app_users.id is GENERATED ALWAYS',
        sql: attributeIdentity('app_users', 'id'),
        expected: 'a',
      },
      {
        description: 'baseline audit_log.id is GENERATED BY DEFAULT',
        sql: attributeIdentity('audit_log', 'id'),
        expected: 'd',
      },
      {
        description: 'baseline app_users_id_seq parameters',
        sql: sequenceParams('app_users_id_seq'),
        expected: 'integer|500|1|1000|1|false|1',
      },
      {
        description: 'baseline audit_log_id_seq parameters',
        sql: sequenceParams('audit_log_id_seq'),
        expected: 'integer|1|1|900|1|true|1',
      },
    ],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.app_users DEFAULT VALUES;
    INSERT INTO public.app_users DEFAULT VALUES;
    INSERT INTO public.audit_log DEFAULT VALUES;
    INSERT INTO public.audit_log DEFAULT VALUES;
END
$do$;`,
    ],
    checks: [
      {
        description: 'app_users.id flipped to GENERATED BY DEFAULT',
        sql: attributeIdentity('app_users', 'id'),
        expected: 'd',
      },
      {
        description: 'audit_log.id flipped to GENERATED ALWAYS',
        sql: attributeIdentity('audit_log', 'id'),
        expected: 'a',
      },
      {
        description: 'app_users_id_seq parameters after the multi-clause SET',
        sql: sequenceParams('app_users_id_seq'),
        expected: 'integer|600|100|1000|2|true|3',
      },
      {
        description: 'audit_log_id_seq parameters after the multi-clause SET',
        sql: sequenceParams('audit_log_id_seq'),
        expected: 'integer|20|0|1000|3|false|7',
      },
      {
        description: 'app_users_id_seq still depends on app_users.id',
        sql: identityOwnership('app_users_id_seq'),
        expected: 'app_users.id',
      },
      {
        description: 'audit_log_id_seq still depends on audit_log.id',
        sql: identityOwnership('audit_log_id_seq'),
        expected: 'audit_log.id',
      },
      {
        // `SET START WITH` records a restart value; it does not advance the sequence, so the
        // first `nextval` still returns the value the baseline was created with and the rest
        // follow the new increment.
        description: 'the generated keys after the alters',
        sql:
          "select (select string_agg(id::text, ',' order by id) from public.app_users)" +
          " || '|' || (select string_agg(id::text, ',' order by id) from public.audit_log)",
        expected: '500,502|1,4',
      },
    ],
  };
};

const identityDropScene = (): LiveScene => {
  const churn = table('churn', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { sequenceName: sequenceIdentity('churn_id_seq') }),
      }),
      column('note'),
      column('gone', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'by default',
          sequenceName: sequenceIdentity('churn_gone_seq'),
        }),
      }),
    ],
    primaryKey: { name: 'churn_pkey', columns: ['id'] },
  });
  const kept = table('kept', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { sequenceName: sequenceIdentity('kept_id_seq') }),
      }),
      column('note'),
    ],
    primaryKey: { name: 'kept_pkey', columns: ['id'] },
  });
  const victim = table('victim', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { sequenceName: sequenceIdentity('victim_id_seq') }),
      }),
      column('note'),
    ],
    primaryKey: { name: 'victim_pkey', columns: ['id'] },
  });
  const churnTarget = table('churn', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { sequenceName: sequenceIdentity('churn_id_seq') }),
      }),
      column('note'),
    ],
    primaryKey: { name: 'churn_pkey', columns: ['id'] },
  });
  const keptTarget = table('kept', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('note')],
    primaryKey: { name: 'kept_pkey', columns: ['id'] },
  });

  return {
    name: 'identity-drop',
    baseline: model(churn, kept, victim),
    target: model(churnTarget, keptTarget),
    baselineChecks: [
      { description: 'baseline tables', sql: TABLES, expected: 'churn,kept,victim' },
      {
        description: 'baseline sequences',
        sql: SEQUENCES,
        expected: 'churn_gone_seq,churn_id_seq,kept_id_seq,victim_id_seq',
      },
      {
        description: 'baseline kept.id is an identity',
        sql: attributeIdentity('kept', 'id'),
        expected: 'a',
      },
    ],
    planChecks: [
      {
        description:
          'drops the identity, its column, and its table without an explicit sequence drop',
        failure: (steps) => {
          const drops = steps.filter((step) => step.kind === 'drop-sequence');
          if (drops.length > 0) return 'the plan emits a drop-sequence step';
          const kinds = steps.map((step) => step.kind).join(',');
          return kinds === 'drop-identity,drop-table,drop-column'
            ? undefined
            : `unexpected steps: ${kinds}`;
        },
      },
    ],
    probes: [
      `DO $do$
BEGIN
    INSERT INTO public.kept (id, note) VALUES (1, 'kept');
    INSERT INTO public.churn (note) VALUES ('one');
    INSERT INTO public.churn (note) VALUES ('two');
END
$do$;`,
    ],
    checks: [
      { description: 'tables left', sql: TABLES, expected: 'churn,kept' },
      {
        description: 'kept.id is no longer an identity',
        sql: attributeIdentity('kept', 'id'),
        expected: '',
      },
      {
        description: 'kept.id resolves no serial sequence',
        sql: serialSequenceOrNone('kept', 'id'),
        expected: 'none',
      },
      {
        description: 'kept.id is still NOT NULL',
        sql: columnFact('kept', 'id', 'is_nullable'),
        expected: 'NO',
      },
      {
        description: 'churn.id keeps its identity',
        sql: attributeIdentity('churn', 'id'),
        expected: 'a',
      },
      {
        description: 'churn.id still resolves churn_id_seq',
        sql: serialSequenceIs('churn', 'id', 'churn_id_seq'),
        expected: 'churn_id_seq|true',
      },
      { description: 'sequences left', sql: SEQUENCES, expected: 'churn_id_seq' },
      {
        description: 'the cascaded identity sequences are gone',
        sql:
          'select count(*) from pg_sequences where sequencename in' +
          " ('kept_id_seq', 'churn_gone_seq', 'victim_id_seq')",
        expected: '0',
      },
      {
        description: 'churn columns by ordinal position',
        sql: columnsByPosition('churn'),
        expected: 'id,note',
      },
      {
        description: 'the generated and inserted keys',
        sql:
          "select (select string_agg(id::text, ',' order by id) from public.churn)" +
          " || '|' || (select string_agg(id::text, ',' order by id) from public.kept)",
        expected: '1,2|1',
      },
    ],
  };
};

const identityToSequenceScene = (): LiveScene => {
  const t = table('t', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { sequenceName: sequenceIdentity('t_id_seq') }),
      }),
      column('note'),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const tTarget = table('t', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        default: "nextval('public.t_id_seq'::regclass)",
      }),
      column('note'),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const tIdSeq = sequence('t_id_seq', {
    start: '1000',
    increment: '10',
    cache: '5',
    ownedBy: sequenceOwner('t', 'id'),
  });

  return {
    name: 'identity-to-sequence',
    baseline: model(t),
    target: withSequences([tTarget], [tIdSeq]),
    baselineChecks: [
      { description: 'baseline tables', sql: TABLES, expected: 't' },
      {
        description: 'baseline t.id is an identity',
        sql: attributeIdentity('t', 'id'),
        expected: 'a',
      },
      { description: 'baseline sequences', sql: SEQUENCES, expected: 't_id_seq' },
      {
        description: 'baseline t.id resolves through pg_get_serial_sequence',
        sql: serialSequenceIs('t', 'id', 't_id_seq'),
        expected: 't_id_seq|true',
      },
    ],
    probes: ["INSERT INTO public.t (note) VALUES ('one'), ('two');"],
    checks: [
      {
        description: 't.id is no longer an identity',
        sql: attributeIdentity('t', 'id'),
        expected: '',
      },
      {
        description: 't.id still resolves the same sequence name',
        sql: serialSequenceIs('t', 'id', 't_id_seq'),
        expected: 't_id_seq|true',
      },
      {
        description: 't_id_seq is owned by t.id',
        sql: sequenceOwnership('t_id_seq'),
        expected: 't.id',
      },
      {
        description: 't_id_seq parameters',
        sql: sequenceParams('t_id_seq'),
        expected: 'bigint|1000|1|9223372036854775807|10|false|5',
      },
      { description: 'sequences left', sql: SEQUENCES, expected: 't_id_seq' },
      {
        description: 't.id is still NOT NULL',
        sql: columnFact('t', 'id', 'is_nullable'),
        expected: 'NO',
      },
      {
        description: 'the generated keys',
        sql: "select string_agg(id::text, ',' order by id) from public.t",
        expected: '1000,1010',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

const sequenceToIdentityScene = (): LiveScene => {
  const t = table('t', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        default: "nextval('public.t_id_seq'::regclass)",
      }),
      column('note'),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const tTarget = table('t', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', {
          sequenceName: sequenceIdentity('t_id_seq'),
          start: '100',
          increment: '3',
          cache: '2',
        }),
      }),
      column('note'),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const tIdSeq = sequence('t_id_seq', {
    start: '100',
    increment: '3',
    cache: '2',
    ownedBy: sequenceOwner('t', 'id'),
  });

  return {
    name: 'sequence-to-identity',
    baseline: withSequences([t], [tIdSeq]),
    target: model(tTarget),
    baselineChecks: [
      { description: 'baseline sequences', sql: SEQUENCES, expected: 't_id_seq' },
      {
        description: 'baseline t_id_seq is owned by t.id',
        sql: sequenceOwnership('t_id_seq'),
        expected: 't.id',
      },
      {
        description: 'baseline t.id default references t_id_seq',
        sql: columnFact('t', 'id', "position('t_id_seq' in column_default) > 0"),
        expected: 't',
      },
    ],
    probes: ["INSERT INTO public.t (note) VALUES ('one'), ('two');"],
    checks: [
      {
        description: 't.id is GENERATED ALWAYS',
        sql: attributeIdentity('t', 'id'),
        expected: 'a',
      },
      {
        description: 't.id resolves through pg_get_serial_sequence',
        sql: serialSequenceIs('t', 'id', 't_id_seq'),
        expected: 't_id_seq|true',
      },
      {
        description: 't_id_seq is an identity dependency (pg_depend deptype i)',
        sql: identityOwnership('t_id_seq'),
        expected: 't.id',
      },
      {
        description: 't.id carries no default of its own',
        sql: columnFact('t', 'id', "coalesce(column_default, 'none')"),
        expected: 'none',
      },
      {
        description: 't_id_seq parameters',
        sql: sequenceParams('t_id_seq'),
        expected: 'bigint|100|1|9223372036854775807|3|false|2',
      },
      { description: 'sequences left', sql: SEQUENCES, expected: 't_id_seq' },
      {
        description: 'the generated keys',
        sql: "select string_agg(id::text, ',' order by id) from public.t",
        expected: '100,103',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The constraint round trip: a target whose primary key, unique, foreign-key, and check
 * constraints span named and unnamed declarations (the unnamed foreign key states its
 * referenced column list). The model canonicalizes every declaration to table level —
 * PostgreSQL does not record whether a constraint was declared on a column or on the table —
 * so the scene proves the canonical shape renders, applies under `ON_ERROR_STOP=1`, dumps, and
 * imports back with the constraints intact: `pg_constraint` spot-checks the conventional names
 * PostgreSQL assigned, and the import check proves those names came back unnamed, the
 * constraint-backed indexes are not modeled as standalone `Index` entries, and the known miss
 * of the best-effort check formula (`EXTRACT(epoch FROM …)`) keeps its server name. The other
 * multi-column check is explicitly named: the lexical scan predicts `accounts_check` for it
 * and for the formula miss, and two unnamed claims on one name are refused before render
 * because the server's collision suffix cannot be predicted offline.
 *
 * PostgreSQL 14 changed `EXTRACT` to numeric and added reverse compilation; PostgreSQL 13
 * returns `double precision` and deparses as `date_part('epoch'::text, …)`, so this
 * deparse-pinning scene skips 13.
 */
const constraintCreateScene = (): LiveScene => {
  const accounts = table('accounts', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('email', { notNull: true }),
      column('tenant', { notNull: true }),
      column('name', { notNull: true }),
      column('age', { type: 'integer' }),
      column('manager_id', { type: 'bigint' }),
      column('created_at', { type: 'timestamp' }),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: [foreignKey(['manager_id'], identity('accounts'), { referencedColumns: ['id'] })],
    uniqueConstraints: [
      { name: 'accounts_email_key', columns: ['email'] },
      { columns: ['tenant', 'name'] },
    ],
    checkConstraints: [
      { name: 'accounts_age_check', expression: 'age >= 0' },
      // The best-effort check-name scan predicts `accounts_check` for this expression and for
      // the EXTRACT one below, whose name it misreads. Two unnamed claims on one predicted
      // name are refused before render, since the server's collision suffix is not knowable
      // offline; give this check a distinct explicit name so only the formula miss stays
      // unnamed and keeps its live round-trip evidence.
      { name: 'accounts_age_name_check', expression: 'age >= 0 AND char_length(name) > 0' },
      { expression: 'char_length(email) > 0' },
      { expression: 'EXTRACT(epoch FROM created_at) = 0' },
    ],
  });

  return {
    name: 'constraint-create',
    minServerMajor: 14,
    baseline: model(),
    target: model(accounts),
    baselineChecks: [{ description: 'baseline has no tables', sql: TABLE_COUNT, expected: '0' }],
    planChecks: [
      {
        description: 'the constraints render as constraint steps, never as standalone indexes',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          return kinds ===
            'create-table,add-unique-constraint,add-unique-constraint,' +
              'add-check-constraint,add-check-constraint,add-check-constraint,' +
              'add-check-constraint,add-foreign-key'
            ? undefined
            : `unexpected steps: ${kinds}`;
        },
      },
    ],
    importChecks: [
      {
        description:
          'the import canonicalizes conventional constraint names and keeps the formula miss',
        failure: (imported) => {
          const table = imported.model.tables.find((candidate) => candidate.name === 'accounts');
          if (table === undefined) return 'accounts is not imported';
          const indexes = table.indexes.map((index) => index.name ?? '<unnamed>');
          if (indexes.length > 0) return `standalone indexes imported: ${indexes.join(',')}`;
          if (table.primaryKey === undefined) return 'the primary key is not imported';
          if (table.primaryKey.name !== undefined) {
            return `primary key name: ${table.primaryKey.name}`;
          }
          const foreign = table.foreignKeys
            .map(
              (constraint) =>
                `${constraint.name ?? '<unnamed>'}:${constraint.columns.join(',')}->` +
                constraint.referencedColumns.join(','),
            )
            .join(' ');
          if (foreign !== '<unnamed>:manager_id->id') return `foreign keys: ${foreign}`;
          const unique = table.uniqueConstraints
            .map(
              (constraint) => `${constraint.name ?? '<unnamed>'}:${constraint.columns.join(',')}`,
            )
            .join(' ');
          if (unique !== '<unnamed>:email <unnamed>:tenant,name') {
            return `unique constraints: ${unique}`;
          }
          const checks = table.checkConstraints
            .map((constraint) => `${constraint.name ?? '<unnamed>'}:${constraint.expression}`)
            .join(' ');
          const expectedChecks =
            'accounts_age_name_check:((age >= 0) AND(char_length(name) > 0))' +
            ' accounts_created_at_check:(EXTRACT(epoch FROM created_at) =(0)::numeric)' +
            ' <unnamed>:(age >= 0) <unnamed>:(char_length(email) > 0)';
          if (checks !== expectedChecks) return `check constraints: ${checks}`;
          return undefined;
        },
      },
    ],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'accounts' },
      {
        description: 'the primary-key name, assigned by PostgreSQL',
        sql: constraintNames('accounts', 'p'),
        expected: 'accounts_pkey',
      },
      {
        description: 'the foreign-key name, assigned by PostgreSQL',
        sql: constraintNames('accounts', 'f'),
        expected: 'accounts_manager_id_fkey',
      },
      {
        description: 'unique constraint names, assigned by PostgreSQL',
        sql: constraintNames('accounts', 'u'),
        expected: 'accounts_email_key,accounts_tenant_name_key',
      },
      {
        description: 'check constraint names, assigned by PostgreSQL or stated by the model',
        sql: constraintNames('accounts', 'c'),
        expected:
          'accounts_age_check,accounts_age_name_check,accounts_created_at_check,accounts_email_check',
      },
      {
        description: 'the unnamed primary-key definition',
        sql: constraintDef('accounts_pkey'),
        expected: 'PRIMARY KEY (id)',
      },
      {
        description: 'the unnamed foreign-key definition',
        sql: constraintDef('accounts_manager_id_fkey'),
        expected: 'FOREIGN KEY (manager_id) REFERENCES accounts(id)',
      },
      {
        description: 'the unnamed unique constraint definition',
        sql: constraintDef('accounts_tenant_name_key'),
        expected: 'UNIQUE (tenant, name)',
      },
      {
        description: 'the named check definition',
        sql: constraintDef('accounts_age_check'),
        expected: 'CHECK ((age >= 0))',
      },
      {
        description: 'the unnamed single-column check definition',
        sql: constraintDef('accounts_email_check'),
        expected: 'CHECK ((char_length(email) > 0))',
      },
      {
        description: 'the explicitly named multi-column check definition',
        sql: constraintDef('accounts_age_name_check'),
        expected: 'CHECK (((age >= 0) AND (char_length(name) > 0)))',
      },
      {
        description: 'the check the best-effort formula does not predict',
        sql: constraintDef('accounts_created_at_check'),
        expected: 'CHECK ((EXTRACT(epoch FROM created_at) = (0)::numeric))',
      },
      {
        description: 'the unique constraint owns its backing index',
        sql: constraintBackedByIndex('accounts_email_key'),
        expected: 't',
      },
      {
        description: 'the table carries only its three constraint-backed indexes',
        sql: `select count(*) from pg_indexes where schemaname = 'public' and tablename = 'accounts'`,
        expected: '3',
      },
    ],
  };
};

/**
 * The constraint-introspection round trip: every representable constraint shape on tables the
 * model creates whole. The unique constraints cover named, unnamed, composite, and deferrable
 * declarations; the check battery is pinned to the spellings `pg_get_expr` returns on the
 * server (the outer parentheses included), so the authored target and both dumps' imports carry
 * the same text. The foreign keys cover a composite reference, a self-reference, all four
 * non-default referential actions, `DEFERRABLE INITIALLY DEFERRED`, and `NOT VALID`, and two of
 * them reference a standalone unique index rather than a primary key: `children`' composite key
 * points at `parents`' unique index (the `conrelid` guard), and `nodes`' self-reference points
 * at a unique index on its own table (a foreign key's `conindid` is that index, so only the
 * `contype` filter keeps the read from consuming it). The live read must return no diagnostics
 * and a model deep-equal to the applied dump's import.
 *
 * PostgreSQL 14 changed `EXTRACT` to numeric and added reverse compilation; PostgreSQL 13
 * returns `double precision` and deparses as `date_part('epoch'::text, …)`, so this
 * deparse-pinning scene skips 13.
 */
const introspectionConstraintsScene = (): LiveScene => {
  const parents = table('parents', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('code', { notNull: true }),
      column('variant', { type: 'integer', notNull: true }),
    ],
    primaryKey: { columns: ['id'] },
    uniqueConstraints: [
      { name: 'parents_code_named_key', columns: ['code'], deferrable: true },
      { columns: ['variant', 'code'] },
    ],
    indexes: [{ name: 'parents_code_variant_unique', unique: true, columns: ['code', 'variant'] }],
  });
  const children = table('children', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('parent_code'),
      column('parent_variant', { type: 'integer' }),
      column('parent_id', { type: 'bigint' }),
      column('parent_default', { type: 'bigint', default: '0' }),
      column('parent_plain', { type: 'bigint' }),
      column('parent_deferred', { type: 'bigint' }),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: [
      foreignKey(['parent_code', 'parent_variant'], identity('parents'), {
        referencedColumns: ['code', 'variant'],
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE',
      }),
      foreignKey(['parent_id'], identity('parents'), {
        name: 'children_fk_parent_id',
        referencedColumns: ['id'],
        onDelete: 'SET NULL',
      }),
      foreignKey(['parent_default'], identity('parents'), {
        name: 'children_fk_parent_default',
        referencedColumns: ['id'],
        onUpdate: 'SET DEFAULT',
      }),
      foreignKey(['parent_plain'], identity('parents'), {
        name: 'children_fk_parent_plain',
        referencedColumns: ['id'],
      }),
      foreignKey(['parent_deferred'], identity('parents'), {
        name: 'children_fk_parent_deferred',
        referencedColumns: ['id'],
        deferrable: true,
        initiallyDeferred: true,
        enforcement: 'not-valid',
      }),
    ],
  });
  const nodes = table('nodes', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('code', { notNull: true }),
      column('variant', { type: 'integer', notNull: true }),
      column('parent_code'),
      column('parent_variant', { type: 'integer' }),
    ],
    primaryKey: { columns: ['id'] },
    indexes: [{ name: 'nodes_code_variant_unique', unique: true, columns: ['code', 'variant'] }],
    foreignKeys: [
      foreignKey(['parent_code', 'parent_variant'], identity('nodes'), {
        name: 'nodes_parent_fkey',
        referencedColumns: ['code', 'variant'],
      }),
    ],
  });
  const checks = table('checks', {
    columns: [
      column('a', { type: 'integer' }),
      column('b', { type: 'integer' }),
      column('c', { type: 'integer' }),
      column('Mixed Case'),
      column('ts', { type: 'timestamp with time zone' }),
    ],
    checkConstraints: [
      { name: 'checks_age_check', expression: '(a > 0)' },
      { name: 'checks_nested_check', expression: '((a > 0) AND(b > 0))' },
      {
        name: 'checks_epoch_check',
        expression: '(EXTRACT(epoch FROM ts) =(0)::numeric)',
      },
      { name: 'checks_cast_check', expression: '((b)::bigint > 0)' },
      { name: 'checks_quoted_check', expression: '("Mixed Case" <> \'\'::text)' },
      { name: 'checks_whole_row_check', expression: '(checks.* IS NOT NULL)' },
      { name: 'checks_not_valid_check', expression: '(a < 1000)', enforcement: 'not-valid' },
      { expression: '(c > 0)' },
    ],
  });
  const target = model(checks, children, nodes, parents);

  return {
    name: 'introspection-constraints',
    minServerMajor: 14,
    baseline: model(),
    target,
    baselineChecks: [{ description: 'baseline has no tables', sql: TABLE_COUNT, expected: '0' }],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'checks,children,nodes,parents' },
      {
        description: 'the foreign-key names, including the unnamed composite reference',
        sql: constraintNames('children', 'f'),
        expected:
          'children_fk_parent_default,children_fk_parent_deferred,children_fk_parent_id,' +
          'children_fk_parent_plain,children_parent_code_parent_variant_fkey',
      },
      {
        description: 'the named and unnamed unique constraints',
        sql: constraintNames('parents', 'u'),
        expected: 'parents_code_named_key,parents_variant_code_key',
      },
      {
        description: 'the check-constraint names, including the unnamed single-column check',
        sql: constraintNames('checks', 'c'),
        expected:
          'checks_age_check,checks_c_check,checks_cast_check,checks_epoch_check,' +
          'checks_nested_check,checks_not_valid_check,checks_quoted_check,' +
          'checks_whole_row_check',
      },
      {
        description: 'the parents indexes: two constraint-backed, one standalone, one primary key',
        sql: indexesOf('parents'),
        expected:
          'parents_code_named_key,parents_code_variant_unique,parents_pkey,parents_variant_code_key',
      },
      {
        description: 'the nodes standalone unique index beside its primary key',
        sql: indexesOf('nodes'),
        expected: 'nodes_code_variant_unique,nodes_pkey',
      },
      {
        description: 'the standalone unique index beside its referencing foreign key',
        sql: indexIsUnique('nodes_code_variant_unique'),
        expected: 't',
      },
      {
        description: 'the other-table standalone unique index',
        sql: indexIsUnique('parents_code_variant_unique'),
        expected: 't',
      },
      {
        description: 'the composite foreign key with its referential actions',
        sql: constraintDef('children_parent_code_parent_variant_fkey'),
        expected:
          'FOREIGN KEY (parent_code, parent_variant) REFERENCES parents(code, variant)' +
          ' ON UPDATE CASCADE ON DELETE RESTRICT',
      },
      {
        description: 'the self-referencing foreign key over the standalone unique index',
        sql: constraintDef('nodes_parent_fkey'),
        expected: 'FOREIGN KEY (parent_code, parent_variant) REFERENCES nodes(code, variant)',
      },
      {
        description: 'the ON DELETE SET NULL foreign key',
        sql: constraintDef('children_fk_parent_id'),
        expected: 'FOREIGN KEY (parent_id) REFERENCES parents(id) ON DELETE SET NULL',
      },
      {
        description: 'the ON UPDATE SET DEFAULT foreign key',
        sql: constraintDef('children_fk_parent_default'),
        expected: 'FOREIGN KEY (parent_default) REFERENCES parents(id) ON UPDATE SET DEFAULT',
      },
      {
        description: 'the deferrable and not-valid foreign key',
        sql: constraintDef('children_fk_parent_deferred'),
        expected:
          'FOREIGN KEY (parent_deferred) REFERENCES parents(id)' +
          ' DEFERRABLE INITIALLY DEFERRED NOT VALID',
      },
      {
        description: 'the named deferrable unique constraint',
        sql: constraintDef('parents_code_named_key'),
        expected: 'UNIQUE (code) DEFERRABLE',
      },
      {
        description: 'the unnamed composite unique constraint',
        sql: constraintDef('parents_variant_code_key'),
        expected: 'UNIQUE (variant, code)',
      },
      {
        description: 'the simple deparse-congruent check',
        sql: constraintDef('checks_age_check'),
        expected: 'CHECK ((a > 0))',
      },
      {
        description: 'the nested-AND deparse-congruent check',
        sql: constraintDef('checks_nested_check'),
        expected: 'CHECK (((a > 0) AND (b > 0)))',
      },
      {
        description: 'the EXTRACT deparse-congruent check',
        sql: constraintDef('checks_epoch_check'),
        expected: 'CHECK ((EXTRACT(epoch FROM ts) = (0)::numeric))',
      },
      {
        description: 'the cast deparse-congruent check',
        sql: constraintDef('checks_cast_check'),
        expected: 'CHECK (((b)::bigint > 0))',
      },
      {
        description: 'the quoted-identifier deparse-congruent check',
        sql: constraintDef('checks_quoted_check'),
        expected: 'CHECK (("Mixed Case" <> \'\'::text))',
      },
      {
        description: 'the whole-row deparse-congruent check',
        sql: constraintDef('checks_whole_row_check'),
        expected: 'CHECK ((checks.* IS NOT NULL))',
      },
      {
        description: 'the unnamed single-column check',
        sql: constraintDef('checks_c_check'),
        expected: 'CHECK ((c > 0))',
      },
      {
        description: 'the not-valid check',
        sql: constraintDef('checks_not_valid_check'),
        expected: 'CHECK ((a < 1000)) NOT VALID',
      },
    ],
    importChecks: [
      {
        description:
          'the unnamed unique and foreign keys canonicalize back to unnamed; named ones stay named',
        failure: (imported) => {
          const parentsTable = imported.model.tables.find(
            (candidate) => candidate.name === 'parents',
          );
          const childrenTable = imported.model.tables.find(
            (candidate) => candidate.name === 'children',
          );
          if (parentsTable === undefined || childrenTable === undefined) {
            return 'parents or children is not imported';
          }
          const unique = parentsTable.uniqueConstraints
            .map(
              (constraint) =>
                `${constraint.name ?? '<unnamed>'}:${constraint.columns.join(',')}:` +
                `${String(constraint.deferrable)}:${String(constraint.initiallyDeferred)}`,
            )
            .join(' ');
          if (
            unique !==
            'parents_code_named_key:code:true:undefined <unnamed>:variant,code:undefined:undefined'
          ) {
            return `unique constraints: ${unique}`;
          }
          const foreign = childrenTable.foreignKeys
            .map(
              (constraint) =>
                `${constraint.name ?? '<unnamed>'}:${constraint.columns.join(',')}->` +
                `${constraint.referencedTable.name}(${constraint.referencedColumns.join(',')}):` +
                `${constraint.onUpdate ?? '-'}:${constraint.onDelete ?? '-'}:` +
                `${String(constraint.deferrable)}:${String(constraint.initiallyDeferred)}:` +
                `${constraint.enforcement ?? 'valid'}`,
            )
            .join(' ');
          const expected =
            '<unnamed>:parent_code,parent_variant->parents(code,variant):CASCADE:RESTRICT:' +
            'undefined:undefined:valid' +
            ' children_fk_parent_default:parent_default->parents(id):SET DEFAULT:-:' +
            'undefined:undefined:valid' +
            ' children_fk_parent_deferred:parent_deferred->parents(id):-:-:true:true:not-valid' +
            ' children_fk_parent_id:parent_id->parents(id):-:SET NULL:undefined:undefined:valid' +
            ' children_fk_parent_plain:parent_plain->parents(id):-:-:undefined:undefined:valid';
          return foreign === expected ? undefined : `foreign keys: ${foreign}`;
        },
      },
      {
        description:
          'the standalone unique indexes stay modeled beside the foreign keys that reference them',
        failure: (imported) => {
          const facts = ['parents', 'nodes']
            .map((name) => {
              const found = imported.model.tables.find((candidate) => candidate.name === name);
              if (found === undefined) return `${name}:not imported`;
              const indexes = found.indexes
                .map(
                  (index) =>
                    `${index.name ?? '<unnamed>'}:${index.unique ? 'unique' : 'plain'}:` +
                    `${joinIndexElements(index.columns)}`,
                )
                .join(';');
              const foreign = found.foreignKeys
                .map(
                  (constraint) =>
                    `${constraint.columns.join(',')}->${constraint.referencedColumns.join(',')}`,
                )
                .join(';');
              return `${name}:${indexes}:${foreign}`;
            })
            .join(' ');
          const expected =
            'parents:parents_code_variant_unique:unique:code,variant: ' +
            'nodes:nodes_code_variant_unique:unique:code,variant:parent_code,parent_variant->code,variant';
          return facts === expected ? undefined : `indexes: ${facts}`;
        },
      },
      {
        description: 'both dumps equal the authored target, check battery included',
        failure: (imported, source) => {
          const checksTable = imported.model.tables.find(
            (candidate) => candidate.name === 'checks',
          );
          if (checksTable === undefined) return 'checks is not imported';
          const expressions = checksTable.checkConstraints
            .map((constraint) => `${constraint.name ?? '<unnamed>'}:${constraint.expression}`)
            .join(' ');
          const expected =
            'checks_quoted_check:("Mixed Case" <> \'\'::text)' +
            ' checks_nested_check:((a > 0) AND(b > 0))' +
            ' checks_cast_check:((b)::bigint > 0)' +
            ' checks_epoch_check:(EXTRACT(epoch FROM ts) =(0)::numeric)' +
            ' checks_not_valid_check:(a < 1000)' +
            ' checks_age_check:(a > 0)' +
            ' <unnamed>:(c > 0)' +
            ' checks_whole_row_check:(checks.* IS NOT NULL)';
          if (expressions !== expected) return `${source}: check constraints: ${expressions}`;
          const changes = diff(target, imported.model);
          return changes.length === 0
            ? undefined
            : `${source}: the import diffs as ${changes.map((change) => change.kind).join(',')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The constraint-attribute round trip: a target changing the enforcement and deferrability of
 * constraints of every kind PostgreSQL 18 lets carry them. The primary key gains `DEFERRABLE
 * INITIALLY DEFERRED`, the unique constraint `DEFERRABLE`, one foreign key `NOT VALID`, the
 * other `DEFERRABLE INITIALLY DEFERRED NOT ENFORCED`, and a new check constraint `NOT
 * ENFORCED` — the two enforcement wordings never conflated. The migration drops and re-adds
 * each changed constraint, the catalog checks pin `pg_get_constraintdef` exactly — the
 * PostgreSQL 18 suffixes included — and the import checks prove every attribute came back on
 * the model, so the empty diff is a whole-attribute round trip rather than a collapse.
 */
const constraintAttributesScene = (): LiveScene => {
  const teams = table('teams', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { columns: ['id'] },
  });
  const baselineUsers = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('email', { notNull: true }),
      column('team_id', { type: 'integer' }),
      column('other_id', { type: 'integer' }),
      column('age', { type: 'integer' }),
    ],
    primaryKey: { columns: ['id'] },
    uniqueConstraints: [{ columns: ['email'] }],
    foreignKeys: [
      foreignKey(['team_id'], identity('teams')),
      foreignKey(['other_id'], identity('teams')),
    ],
  });
  const targetUsers = table('users', {
    columns: baselineUsers.columns,
    primaryKey: { columns: ['id'], deferrable: true, initiallyDeferred: true },
    uniqueConstraints: [{ columns: ['email'], deferrable: true }],
    foreignKeys: [
      foreignKey(['team_id'], identity('teams'), { enforcement: 'not-valid' }),
      foreignKey(['other_id'], identity('teams'), {
        enforcement: 'not-enforced',
        deferrable: true,
        initiallyDeferred: true,
      }),
    ],
    checkConstraints: [
      { name: 'users_age_check_v2', expression: 'age >= 0', enforcement: 'not-enforced' },
    ],
  });

  return {
    name: 'constraint-attributes',
    minServerMajor: 18,
    baseline: model(teams, baselineUsers),
    target: model(teams, targetUsers),
    baselineChecks: [
      {
        description: 'the baseline foreign-key names are the conventional ones',
        sql: constraintNames('users', 'f'),
        expected: 'users_other_id_fkey,users_team_id_fkey',
      },
      {
        description: 'the baseline primary key is plain',
        sql: constraintDef('users_pkey'),
        expected: 'PRIMARY KEY (id)',
      },
      {
        description: 'the baseline foreign keys are plain',
        sql: constraintDef('users_team_id_fkey'),
        expected: 'FOREIGN KEY (team_id) REFERENCES teams(id)',
      },
      {
        description: 'the baseline has no check constraint',
        sql: constraintCount('users_age_check_v2', 'c'),
        expected: '0',
      },
    ],
    planChecks: [
      {
        description: 'every changed constraint decomposes into a drop and an add',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          return kinds ===
            'drop-foreign-key,drop-foreign-key,drop-unique-constraint,drop-primary-key,' +
              'add-primary-key,add-unique-constraint,add-check-constraint,add-foreign-key,' +
              'add-foreign-key'
            ? undefined
            : `unexpected steps: ${kinds}`;
        },
      },
    ],
    checks: [
      {
        description: 'the primary key definition, with its deferrability',
        sql: constraintDef('users_pkey'),
        expected: 'PRIMARY KEY (id) DEFERRABLE INITIALLY DEFERRED',
      },
      {
        description: 'the unique constraint definition, with its deferrability',
        sql: constraintDef('users_email_key'),
        expected: 'UNIQUE (email) DEFERRABLE',
      },
      {
        description: 'the not-valid foreign-key definition',
        sql: constraintDef('users_team_id_fkey'),
        expected: 'FOREIGN KEY (team_id) REFERENCES teams(id) NOT VALID',
      },
      {
        description: 'the not-enforced foreign-key definition, with its deferrability',
        sql: constraintDef('users_other_id_fkey'),
        expected:
          'FOREIGN KEY (other_id) REFERENCES teams(id) DEFERRABLE INITIALLY DEFERRED NOT ENFORCED',
      },
      {
        description: 'the not-enforced check definition',
        sql: constraintDef('users_age_check_v2'),
        expected: 'CHECK ((age >= 0)) NOT ENFORCED',
      },
      {
        description: 'the conventional names survive the drop and add',
        sql:
          "select string_agg(conname, ',' order by conname) from pg_constraint" +
          " where conrelid = 'public.users'::regclass and contype in ('p', 'u', 'f')",
        expected: 'users_email_key,users_other_id_fkey,users_pkey,users_team_id_fkey',
      },
      {
        description: 'the enforcement states are distinct in the catalog',
        sql:
          "select string_agg(conname || '|' || convalidated || '|' || conenforced," +
          " ',' order by conname) from pg_constraint" +
          " where conname in ('users_age_check_v2', 'users_other_id_fkey', 'users_team_id_fkey')",
        expected:
          'users_age_check_v2|false|false,users_other_id_fkey|false|false,users_team_id_fkey|false|true',
      },
    ],
    importChecks: [
      {
        description:
          'every enforcement and deferrability attribute comes back, the two wordings distinct',
        failure: (imported) => {
          const users = imported.model.tables.find((candidate) => candidate.name === 'users');
          if (users === undefined) return 'users is not imported';
          const primaryKey = users.primaryKey;
          const unique = users.uniqueConstraints.find(
            (constraint) => constraint.columns.join(',') === 'email',
          );
          const team = users.foreignKeys.find(
            (constraint) => constraint.columns.join(',') === 'team_id',
          );
          const other = users.foreignKeys.find(
            (constraint) => constraint.columns.join(',') === 'other_id',
          );
          const check = users.checkConstraints.find(
            (constraint) => constraint.name === 'users_age_check_v2',
          );
          if (
            primaryKey === undefined ||
            unique === undefined ||
            team === undefined ||
            other === undefined ||
            check === undefined
          ) {
            return 'a constraint is missing from the import';
          }
          const facts =
            `primary key:${String(primaryKey.deferrable)}:${String(primaryKey.initiallyDeferred)}` +
            ` unique:${String(unique.deferrable)}:${String(unique.initiallyDeferred)}` +
            ` team:${String(team.enforcement)}:${String(team.deferrable)}` +
            `:${String(team.initiallyDeferred)}` +
            ` other:${String(other.enforcement)}:${String(other.deferrable)}` +
            `:${String(other.initiallyDeferred)} check:${String(check.enforcement)}`;
          const expected =
            'primary key:true:true unique:true:undefined team:not-valid:undefined:undefined' +
            ' other:not-enforced:true:true check:not-enforced';
          return facts === expected ? undefined : `imported attributes: ${facts}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The generated-not-null-name round trip: a target adding a not-null fact to a previously
 * nullable column, so the migration's `SET NOT NULL` gives PostgreSQL 18 the generated name
 * `t_c_not_null`. The target carries the not-null comment on that column, so both the target
 * build and the migration emit `COMMENT ON CONSTRAINT t_c_not_null` through the synthesized
 * name. pg_dump keeps a generated name only when its constraint is commented, so both dumps
 * carry the name; the importer still strips the formula to an unnamed not-null fact and stores
 * the text as `notNullComment`. Both dumps therefore import the same model - the comment lives
 * on the column, not on the retained name - and the empty diff is load-bearing on that strip.
 * The plan checks pin the name-free `alter-column` step and its following `comment` step, the
 * import checks pin retention without the old deferral flag on both sides, and `matches-import`
 * proves the catalog read - now projecting `obj_description` for `contype='n'` - is congruent.
 * Acceptance: all not-null-constraint comment coverage lives in this PostgreSQL 18 scene,
 * because a generated not-null name is a PostgreSQL 18 shape and no per-case version gate
 * exists; `comment-round-trip` stays PostgreSQL 13-floored and carries no not-null comment.
 * The probes pin the catalog behavior of `DROP NOT NULL` and `SET NOT NULL` on the
 * baseline-built not-null fact of `d`, and the catalog checks pin the generated names and the
 * not-null definition.
 */
const notNullConstraintNamesScene = (): LiveScene => {
  // The comment is modeled on the target column, not added as raw SQL: only a modeled comment
  // produces a `comment` step in the migration and a `notNullComment` in the imported dumps.
  const notNullComment = 'a comment keeps the generated name in the dump';
  const baseline = table('t', {
    columns: [column('c'), column('d', { notNull: true })],
  });
  const target = table('t', {
    columns: [column('c', { notNull: true, notNullComment }), column('d', { notNull: true })],
  });
  // `DROP NOT NULL` must remove the column's `contype = 'n'` row (PostgreSQL 18 records
  // not-null constraints in `pg_constraint`); the row is looked up by the column's attnum, so
  // the assertion does not assume the name under test.
  const assertNoNotNullRowForD = [
    'DO $$',
    'BEGIN',
    '  IF EXISTS (',
    '    SELECT 1 FROM pg_constraint',
    "    WHERE conrelid = 'public.t'::regclass",
    "      AND contype = 'n'",
    '      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute',
    "        WHERE attrelid = 'public.t'::regclass AND attname = 'd')::smallint]",
    '  ) THEN',
    "    RAISE EXCEPTION 'DROP NOT NULL left a not-null constraint row for t.d';",
    '  END IF;',
    'END',
    '$$;',
  ].join('\n');
  // `SET NOT NULL` regenerates the conventional name through `ChooseConstraintName`.
  const assertGeneratedNameForD = [
    'DO $$',
    'BEGIN',
    '  IF NOT EXISTS (',
    '    SELECT 1 FROM pg_constraint',
    "    WHERE conrelid = 'public.t'::regclass",
    "      AND contype = 'n'",
    "      AND conname = 't_d_not_null'",
    '  ) THEN',
    "    RAISE EXCEPTION 'SET NOT NULL did not regenerate t_d_not_null';",
    '  END IF;',
    'END',
    '$$;',
  ].join('\n');

  return {
    name: 'not-null-constraint-names',
    minServerMajor: 18,
    baseline: model(baseline),
    target: model(target),
    planChecks: [
      {
        description: 'the added not-null fact is one name-free alter-column step',
        failure: (steps) => {
          if (steps.length !== 2) return `steps: ${steps.map((step) => step.kind).join(',')}`;
          const step = steps[0]!;
          if (step.kind !== 'alter-column') return `step kind: ${step.kind}`;
          const asText = (value: unknown): string => {
            if (value === undefined) return 'undefined';
            if (
              typeof value === 'string' ||
              typeof value === 'number' ||
              typeof value === 'bigint' ||
              typeof value === 'boolean'
            ) {
              return String(value);
            }
            return JSON.stringify(value);
          };
          const fields = step.fields
            .map((field) => `${field.field}:${asText(field.before)}:${asText(field.after)}`)
            .join(',');
          return fields === 'notNull:false:true' ? undefined : `fields: ${fields}`;
        },
      },
      {
        description: 'the not-null comment is one terminal step naming the synthesized constraint',
        failure: (steps, migration, serverMajor) => {
          const step = steps[1]!;
          if (step.kind !== 'comment') return `step 2 kind: ${step.kind}`;
          if (step.target.kind !== 'not-null') return `target kind: ${step.target.kind}`;
          const identity = `${step.target.table.schema}.${step.target.table.name}.${step.target.column.name}`;
          if (identity !== 'public.t.c') return `target: ${identity}`;
          if (step.text !== notNullComment) return `text: ${String(step.text)}`;
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const expected = `COMMENT ON CONSTRAINT t_c_not_null ON public.t IS '${notNullComment}';`;
          return sql.includes(expected) ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
    ],
    probes: [
      'ALTER TABLE public.t ALTER COLUMN d DROP NOT NULL;',
      assertNoNotNullRowForD,
      'ALTER TABLE public.t ALTER COLUMN d SET NOT NULL;',
      assertGeneratedNameForD,
    ],
    checks: [
      {
        description: 'the generated not-null-constraint names',
        sql: constraintNames('t', 'n'),
        expected: 't_c_not_null,t_d_not_null',
      },
      {
        description: 'the generated not-null definition',
        sql: constraintDef('t_c_not_null'),
        expected: 'NOT NULL c',
      },
    ],
    importChecks: [
      {
        description:
          'both dumps import unnamed not-null facts with the comment retained on c and no flag',
        failure: (imported, source) => {
          const t = imported.model.tables.find((candidate) => candidate.name === 't');
          if (t === undefined) return 't is not imported';
          const facts = t.columns
            .map(
              (column) =>
                `${column.name}:${String(column.notNull)}:${String(column.notNullName)}:${String(
                  column.notNullComment,
                )}`,
            )
            .join(' ');
          const expected = `c:true:undefined:${notNullComment} d:true:undefined:undefined`;
          if (facts !== expected) return `columns: ${facts}`;
          const comments = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.message.startsWith('dropped comment') ||
              diagnostic.message.startsWith('skipped COMMENT ON'),
          );
          return comments.length === 0
            ? undefined
            : `the ${source} dump carries comment diagnostics: ${comments
                .map((diagnostic) => diagnostic.message)
                .join('; ')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The in-place enforcement flip: PostgreSQL 18's `ALTER TABLE … ALTER CONSTRAINT … ENFORCED` and
 * `… NOT ENFORCED` state a pure foreign-key enforcement change without dropping the constraint.
 * Two child tables reference one untouched parent, one in each direction — `guests` relaxes
 * (`absent` → `not-enforced`) and `members` tightens (`not-enforced` → `absent`) — under explicit
 * non-conventional names the import cannot canonicalize away. The plan keeps its semantic
 * drop/add decomposition (`drop`, `drop`, `add`, `add`); the plan checks pin that shape, the
 * before/after enforcement values on both pairs, and the two rendered `ALTER` statements at the
 * server's major. The baseline and post-migration catalog checks pin `conenforced`/`convalidated`
 * and the exact `pg_get_constraintdef` spellings, and the import checks prove both dumps carry
 * the target enforcement back onto the model, so the empty diff is a real attribute round trip.
 */
const enforcementInPlaceScene = (): LiveScene => {
  const teams = table('teams', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { columns: ['id'] },
  });
  const childColumns = [
    column('id', { type: 'integer', notNull: true }),
    column('team_id', { type: 'integer' }),
  ];
  const child = (
    name: string,
    foreignKeyName: string,
    enforcement?: ForeignKey['enforcement'],
  ): Table =>
    table(name, {
      columns: childColumns,
      primaryKey: { columns: ['id'] },
      foreignKeys: [
        foreignKey(['team_id'], identity('teams'), {
          name: foreignKeyName,
          ...(enforcement === undefined ? {} : { enforcement }),
        }),
      ],
    });
  const enforcementStates =
    "select string_agg(conname || '|' || convalidated || '|' || conenforced," +
    " ',' order by conname) from pg_constraint" +
    " where conname in ('guests_team_fk', 'members_team_fk')";

  return {
    name: 'enforcement-in-place',
    minServerMajor: 18,
    baseline: model(
      teams,
      child('guests', 'guests_team_fk'),
      child('members', 'members_team_fk', 'not-enforced'),
    ),
    target: model(
      teams,
      child('guests', 'guests_team_fk', 'not-enforced'),
      child('members', 'members_team_fk'),
    ),
    baselineChecks: [
      {
        description: 'the two foreign keys start at opposite enforcement states',
        sql: enforcementStates,
        expected: 'guests_team_fk|true|true,members_team_fk|false|false',
      },
    ],
    planChecks: [
      {
        description: 'the plan keeps the semantic drop/add shape, one change per child table',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          return kinds === 'drop-foreign-key,drop-foreign-key,add-foreign-key,add-foreign-key'
            ? undefined
            : `unexpected steps: ${kinds}`;
        },
      },
      {
        description: 'the two pairs carry the before and after enforcement values',
        failure: (steps) => {
          const facts = steps
            .map((step) => {
              if (step.kind !== 'drop-foreign-key' && step.kind !== 'add-foreign-key') {
                return `${step.kind}:unexpected`;
              }
              const name = step.foreignKey.name ?? '<unnamed>';
              const enforcement = String(step.foreignKey.enforcement);
              return `${step.kind}:${step.table.name}:${name}:${enforcement}`;
            })
            .join(',');
          const expected =
            'drop-foreign-key:guests:guests_team_fk:undefined,' +
            'drop-foreign-key:members:members_team_fk:not-enforced,' +
            'add-foreign-key:guests:guests_team_fk:not-enforced,' +
            'add-foreign-key:members:members_team_fk:undefined';
          return facts === expected ? undefined : `steps: ${facts}`;
        },
      },
      {
        description: 'at PostgreSQL 18 both flips render one ALTER each, with no drop and no add',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const expected = [
            'BEGIN;',
            'ALTER TABLE public.guests ALTER CONSTRAINT guests_team_fk NOT ENFORCED;',
            'ALTER TABLE public.members ALTER CONSTRAINT members_team_fk ENFORCED;',
            'COMMIT;',
            '',
          ].join('\n');
          return sql === expected ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
    ],
    checks: [
      {
        description: 'the relaxation deparses with the PostgreSQL 18 suffix',
        sql: constraintDef('guests_team_fk'),
        expected: 'FOREIGN KEY (team_id) REFERENCES teams(id) NOT ENFORCED',
      },
      {
        description: 'the tightening deparses as the plain enforced form',
        sql: constraintDef('members_team_fk'),
        expected: 'FOREIGN KEY (team_id) REFERENCES teams(id)',
      },
      {
        description: 'the enforcement states flipped, each with its validation bit',
        sql: enforcementStates,
        expected: 'guests_team_fk|false|false,members_team_fk|true|true',
      },
    ],
    importChecks: [
      {
        description:
          'both dumps import the target enforcement, the explicit names intact and the directions distinct',
        failure: (imported) => {
          const facts = ['guests', 'members']
            .map((name) => {
              const found = imported.model.tables.find((candidate) => candidate.name === name);
              const key = found?.foreignKeys.find(
                (constraint) => constraint.columns.join(',') === 'team_id',
              );
              if (key === undefined) return `${name}:not imported`;
              return `${name}:${key.name ?? '<unnamed>'}:${String(key.enforcement)}`;
            })
            .join(' ');
          const expected = 'guests:guests_team_fk:not-enforced members:members_team_fk:undefined';
          return facts === expected ? undefined : `imported enforcement: ${facts}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The exclusion-constraint round trip: a target adding a named constraint with a non-default
 * operator class and its own comment, plus an unnamed one whose generated `_excl` name must strip
 * back to unnamed. `pg_trgm` supplies the `gist_trgm_ops` operator class on every server the suite
 * runs (the PostgreSQL 13 floor included), and `btree_gist` supplies the default GiST `=` operator
 * class the plain-integer exclusion needs. Both imports must model the canonical element text
 * identically to the catalog read; any new skip fails the scene.
 */
const exclusionConstraintRoundTripScene = (): LiveScene => {
  const columns = [
    column('note', { notNull: true }),
    column('a', { type: 'integer', notNull: true }),
  ];
  const baseline = table('reservations', { columns });
  const target = table('reservations', {
    columns,
    exclusionConstraints: [
      {
        name: 'res_no_similar',
        elements: 'note gist_trgm_ops WITH %',
        comment: 'no similar notes',
      },
      { elements: 'a WITH =' },
    ],
  });

  return {
    name: 'exclusion-constraint-round-trip',
    baseline: model(baseline),
    target: model(target),
    setupSql: [
      'CREATE EXTENSION IF NOT EXISTS pg_trgm;',
      'CREATE EXTENSION IF NOT EXISTS btree_gist;',
    ].join('\n'),
    baselineChecks: [
      {
        description: 'baseline reservations has no exclusion constraint',
        sql: "select count(*) from pg_constraint where contype = 'x' and conrelid = 'public.reservations'::regclass",
        expected: '0',
      },
    ],
    planChecks: [
      {
        description: 'the plan adds two exclusion constraints and one comment',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          return kinds === 'add-exclusion-constraint,add-exclusion-constraint,comment'
            ? undefined
            : `unexpected steps: ${kinds}`;
        },
      },
    ],
    importChecks: [
      {
        description: 'both imports model both exclusion constraints and carry the own comment',
        failure: (imported) => {
          const table = imported.model.tables.find(
            (candidate) => candidate.name === 'reservations',
          );
          if (table === undefined) return 'reservations is not imported';
          const exclusions = table.exclusionConstraints ?? [];
          if (exclusions.length !== 2) return `modeled exclusions: ${exclusions.length}`;
          const opclass = exclusions.find((entry) => entry.elements.includes('gist_trgm_ops'));
          if (opclass === undefined) return 'the non-default operator class was not modeled';
          if (opclass.name !== 'res_no_similar' || opclass.comment !== 'no similar notes') {
            return `the named constraint lost its name or comment: ${JSON.stringify(opclass)}`;
          }
          const unnamed = exclusions.find((entry) => entry.name === undefined);
          if (unnamed === undefined || !unnamed.elements.includes('a WITH =')) {
            return 'the generated exclusion name was not stripped back to unnamed';
          }
          const skips = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'skip' && diagnostic.message.includes('exclusion constraint'),
          );
          return skips.length === 0
            ? undefined
            : `new exclusion skip: ${skips.map((diagnostic) => diagnostic.message).join(',')}`;
        },
      },
    ],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'reservations' },
      {
        description: 'the two exclusion constraints are physically present',
        sql: "select string_agg(conname, ',' order by conname) from pg_constraint where contype = 'x' and conrelid = 'public.reservations'::regclass",
        expected: 'res_no_similar,reservations_a_excl',
      },
      {
        description: 'the constraint comment is on pg_constraint',
        sql: "select obj_description((select oid from pg_constraint where conname = 'res_no_similar' and conrelid = 'public.reservations'::regclass), 'pg_constraint')",
        expected: 'no similar notes',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The standalone-index round trip: a target adding a plain, a unique, a partial, and an expression
 * index. The plan renders all four, both databases build them, and both imports model their
 * shapes — the conventional plain and unique names canonicalize back to unnamed while the partial
 * and expression indexes keep their names and carry their `WHERE` and expression text — so the
 * migrated and target imports agree exactly with no skip.
 */
const indexCreateScene = (): LiveScene => {
  const accounts = table('accounts', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('email', { notNull: true }),
      column('name', { notNull: true }),
      column('age', { type: 'integer' }),
    ],
    primaryKey: { name: 'accounts_pkey', columns: ['id'] },
  });
  const target = table('accounts', {
    columns: accounts.columns,
    primaryKey: accounts.primaryKey,
    indexes: [
      { name: 'accounts_age_idx', unique: false, columns: ['age'] },
      { name: 'accounts_email_idx', unique: true, columns: ['email'] },
      { name: 'accounts_partial_idx', unique: false, columns: ['age'], where: '(age >= 18)' },
      { name: 'accounts_lower_name_idx', unique: false, columns: [{ expression: 'lower(name)' }] },
    ],
  });

  return {
    name: 'index-create',
    baseline: model(accounts),
    target: model(target),
    baselineChecks: [
      {
        description: 'baseline accounts has only its primary-key index',
        sql: indexesOf('accounts'),
        expected: 'accounts_pkey',
      },
    ],
    planChecks: [
      {
        description: 'the plan renders all four modeled indexes',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'create-index,create-index,create-index,create-index') {
            return `unexpected steps: ${kinds}`;
          }
          const created = steps.map((step) =>
            step.kind === 'create-index' ? (step.index.name ?? '<unnamed>') : '',
          );
          return created.join(',') ===
            'accounts_age_idx,accounts_email_idx,accounts_lower_name_idx,accounts_partial_idx'
            ? undefined
            : `created: ${created.join(',')}`;
        },
      },
    ],
    importChecks: [
      {
        description: 'both imports model the partial and expression indexes without a skip',
        failure: (imported, source) => {
          const table = imported.model.tables.find((candidate) => candidate.name === 'accounts');
          if (table === undefined) return `${source}: accounts is not imported`;
          const indexes = table.indexes
            .map(
              (index) =>
                `${index.name ?? '<unnamed>'}|${index.unique ? 'unique' : 'plain'}|${joinIndexElements(index.columns)}|${index.include?.join(',') ?? '-'}|${index.where ?? '-'}`,
            )
            .join('; ');
          const expected =
            '<unnamed>|plain|age|-|-; <unnamed>|unique|email|-|-; ' +
            'accounts_lower_name_idx|plain|{"expression":"lower(name)"}|-|-; ' +
            'accounts_partial_idx|plain|age|-|(age >= 18)';
          if (indexes !== expected) return `${source}: modeled indexes: ${indexes}`;
          const skips = imported.diagnostics
            .filter((diagnostic) => diagnostic.kind === 'skip')
            .filter(
              (diagnostic) =>
                diagnostic.object === 'public.accounts_partial_idx' ||
                diagnostic.object === 'public.accounts_lower_name_idx',
            );
          return skips.length === 0
            ? undefined
            : `${source}: indexes were skipped: ${skips
                .map((diagnostic) => diagnostic.object)
                .join(',')}`;
        },
      },
    ],
    checks: [
      { description: 'tables', sql: TABLES, expected: 'accounts' },
      {
        description: 'indexes after the migration',
        sql: indexesOf('accounts'),
        expected:
          'accounts_age_idx,accounts_email_idx,accounts_lower_name_idx,accounts_partial_idx,accounts_pkey',
      },
      {
        description: 'the standalone unique index is unique',
        sql: indexIsUnique('accounts_email_idx'),
        expected: 't',
      },
      {
        description: 'the standalone plain index is not unique',
        sql: indexIsUnique('accounts_age_idx'),
        expected: 'f',
      },
      {
        description: 'the modeled partial and expression indexes were created',
        sql:
          "select count(*) from pg_indexes where schemaname = 'public' and tablename = 'accounts'" +
          " and indexname in ('accounts_partial_idx', 'accounts_lower_name_idx')",
        expected: '2',
      },
    ],
  };
};

/**
 * The multi-group round trip: a target mixing a transactional column add, a standalone
 * `CREATE INDEX CONCURRENTLY`, and a second transactional index create. The plan partitions the
 * three steps into three groups — transactional, standalone, transactional — and the migration
 * applies under `ON_ERROR_STOP=1` only because the concurrent statement is bare; the catalog
 * check proves the built index valid, and the imports prove `CONCURRENTLY` is apply metadata a
 * dump never carries.
 */
const indexConcurrentlyScene = (): LiveScene => {
  const accounts = table('accounts', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('email', { notNull: true })],
    primaryKey: { name: 'accounts_pkey', columns: ['id'] },
  });
  const target = table('accounts', {
    columns: [...accounts.columns, column('note')],
    primaryKey: accounts.primaryKey,
    indexes: [
      { name: 'accounts_email_idx', unique: false, columns: ['email'], concurrently: true },
      { name: 'accounts_note_idx', unique: false, columns: ['note'] },
    ],
  });

  return {
    name: 'index-concurrently',
    baseline: model(accounts),
    target: model(target),
    baselineChecks: [
      {
        description: 'baseline accounts columns by ordinal position',
        sql: columnsByPosition('accounts'),
        expected: 'id,email',
      },
      {
        description: 'baseline accounts has only its primary-key index',
        sql: indexesOf('accounts'),
        expected: 'accounts_pkey',
      },
    ],
    planChecks: [
      {
        description:
          'the concurrent create stands in a standalone group between transactional ones',
        failure: (steps, plan) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'add-column,create-index-concurrently,create-index') {
            return `unexpected steps: ${kinds}`;
          }
          const groups = plan.groups
            .map(
              (group) =>
                `${group.transactional ? 'wrapped' : 'standalone'}[${group.start},${group.end})`,
            )
            .join(' ');
          return groups === 'wrapped[0,1) standalone[1,2) wrapped[2,3)'
            ? undefined
            : `unexpected groups: ${groups}`;
        },
      },
    ],
    importChecks: [
      {
        description: 'both imports carry the indexes as ordinary, CONCURRENTLY never dumped',
        failure: (imported) => {
          const table = imported.model.tables.find((candidate) => candidate.name === 'accounts');
          if (table === undefined) return 'accounts is not imported';
          const indexes = table.indexes
            .map(
              (index) =>
                `${index.name ?? '<unnamed>'}|${index.unique ? 'unique' : 'plain'}|` +
                `${joinIndexElements(index.columns)}|${index.concurrently === true ? 'concurrently' : 'ordinary'}`,
            )
            .join('; ');
          return indexes === '<unnamed>|plain|email|ordinary; <unnamed>|plain|note|ordinary'
            ? undefined
            : `indexes: ${indexes}`;
        },
      },
    ],
    checks: [
      {
        description: 'accounts columns by ordinal position',
        sql: columnsByPosition('accounts'),
        expected: 'id,email,note',
      },
      {
        description: 'indexes after the migration',
        sql: indexesOf('accounts'),
        expected: 'accounts_email_idx,accounts_note_idx,accounts_pkey',
      },
      {
        description: 'the concurrently built index is valid',
        sql: indexIsValid('accounts_email_idx'),
        expected: 't',
      },
    ],
  };
};

/**
 * The unnamed-index round trip: a target declaring three standalone indexes without names —
 * a single-column one, a multi-column one, and one built `CONCURRENTLY`. PostgreSQL names them
 * on apply (`t_age_idx`, `t_a_b_idx`, `t_note_idx`); the dump import canonicalizes those
 * server-generated names back to unnamed, so the catalog check pins the generated names and
 * the import checks pin that every imported index is unnamed in both dumps. A dump never
 * carries `CONCURRENTLY`, so the concurrent index is ordinary on both imported sides.
 */
const unnamedIndexRoundTripScene = (): LiveScene => {
  const columns = [
    column('a', { type: 'integer' }),
    column('b', { type: 'integer' }),
    column('age', { type: 'integer' }),
    column('note'),
  ];
  const target = table('t', {
    columns,
    indexes: [
      { unique: false, columns: ['age'] },
      { unique: false, columns: ['a', 'b'] },
      { unique: false, columns: ['note'], concurrently: true },
    ],
  });

  return {
    name: 'unnamed-index-round-trip',
    baseline: model(table('t', { columns })),
    target: model(target),
    planChecks: [
      {
        description:
          'the plan creates the two plain indexes transactionally and the concurrent one bare',
        failure: (steps, plan) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'create-index,create-index,create-index-concurrently') {
            return `unexpected steps: ${kinds}`;
          }
          const columnsCreated = steps
            .map((step) =>
              step.kind === 'create-index' || step.kind === 'create-index-concurrently'
                ? joinIndexElements(step.index.columns, '+')
                : '<other>',
            )
            .join(',');
          if (columnsCreated !== 'a+b,age,note') {
            return `unexpected index columns: ${columnsCreated}`;
          }
          const groups = plan.groups
            .map(
              (group) =>
                `${group.transactional ? 'wrapped' : 'standalone'}[${group.start},${group.end})`,
            )
            .join(' ');
          return groups === 'wrapped[0,2) standalone[2,3)'
            ? undefined
            : `unexpected groups: ${groups}`;
        },
      },
    ],
    checks: [
      {
        description: 'the catalog carries the three server-generated names',
        sql: indexesOf('t'),
        expected: 't_a_b_idx,t_age_idx,t_note_idx',
      },
      {
        description: 'the concurrently built index is valid',
        sql: indexIsValid('t_note_idx'),
        expected: 't',
      },
    ],
    importChecks: [
      {
        description: 'both imports carry every index unnamed, with its structure intact',
        failure: (imported, source) => {
          const table = imported.model.tables.find((candidate) => candidate.name === 't');
          if (table === undefined) return 't is not imported';
          const named = table.indexes.filter((index) => index.name !== undefined);
          if (named.length > 0) {
            return `${source}: server-generated names survived: ${named
              .map((index) => index.name)
              .join(',')}`;
          }
          const structures = table.indexes
            .map(
              (index) => `${index.unique ? 'unique' : 'plain'}|${joinIndexElements(index.columns)}`,
            )
            .join('; ');
          return structures === 'plain|a,b; plain|age; plain|note'
            ? undefined
            : `${source}: structures: ${structures}`;
        },
      },
    ],
  };
};

/**
 * The non-public-schema drop round trip: an `app.probe` table carrying a named and an unnamed
 * index, both removed by the target. PostgreSQL builds the unnamed index as `probe_id_idx`,
 * so the migration proves both the explicit and the synthesized form drop under
 * `<schema>.<name>`; a bare name would not resolve through `search_path`.
 */
const nonPublicIndexDropScene = (): LiveScene => {
  const columns = [column('id', { type: 'bigint', notNull: true }), column('c')];
  const baseline = model(
    table('probe', {
      schema: 'app',
      columns,
      indexes: [
        { name: 'probe_new_idx', unique: false, columns: ['c'] },
        { unique: false, columns: ['id'] },
      ],
    }),
  );
  const target = model(table('probe', { schema: 'app', columns }));

  return {
    name: 'non-public-index-drop',
    baseline,
    target,
    baselineChecks: [
      {
        description: 'app.probe carries the named and the server-named index',
        sql: indexesOf('probe', 'app'),
        expected: 'probe_id_idx,probe_new_idx',
      },
    ],
    planChecks: [
      {
        description: 'both drops are plain and transactional, the unnamed one first',
        failure: (steps, plan) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'drop-index,drop-index') return `unexpected steps: ${kinds}`;
          const names = steps
            .map((step) => (step.kind === 'drop-index' ? (step.index.name ?? '<unnamed>') : ''))
            .join(',');
          if (names !== '<unnamed>,probe_new_idx') return `dropped: ${names}`;
          const groups = plan.groups
            .map(
              (group) =>
                `${group.transactional ? 'wrapped' : 'standalone'}[${group.start},${group.end})`,
            )
            .join(' ');
          return groups === 'wrapped[0,2)' ? undefined : `unexpected groups: ${groups}`;
        },
      },
    ],
    checks: [
      {
        description: 'both indexes are gone from app.probe',
        sql: indexesOf('probe', 'app'),
        expected: '',
      },
      {
        description: 'app.probe survives the drops',
        sql: "select count(*) from pg_tables where schemaname = 'app' and tablename = 'probe'",
        expected: '1',
      },
    ],
    importChecks: [
      {
        description: 'the imported table lives in app and carries no indexes',
        failure: (imported) => {
          const table = imported.model.tables.find(
            (candidate) => candidate.schema === 'app' && candidate.name === 'probe',
          );
          if (table === undefined) return 'app.probe is not imported';
          const indexes = table.indexes.map((index) => index.name ?? '<unnamed>').join(',');
          return indexes === '' ? undefined : `indexes: ${indexes}`;
        },
      },
    ],
  };
};

/**
 * The live-introspection tracer: a database whose model exercises the covered catalog surface
 * — two non-public schemas of modeled tables created by the build, quoted and mixed-case identifiers, a composite primary
 * key declared out of name order, an unnamed conventional `<table>_pkey` that must strip and an
 * explicitly named primary key that must stay, nullable and `NOT NULL` columns, a spread of
 * type spellings, and a column the baseline declares and the target drops so the migrated
 * database physically holds the `attisdropped` row the read must filter. The scene asserts
 * `matches-import`: no diagnostics, an empty `diff` against the applied dump's import, and a
 * model deep-equal to that import.
 */
const introspectionTracerScene = (): LiveScene => {
  const accounts = table('accounts', {
    columns: [
      column('account_id', { type: 'uuid', notNull: true }),
      column('tenant'),
      column('created_at', { type: 'timestamp with time zone', notNull: true }),
      column('tags', { type: 'integer[]' }),
      column('score', { type: 'numeric(10,2)' }),
    ],
    primaryKey: { columns: ['account_id'] },
  });
  const report = table('report', {
    schema: 'app',
    columns: [
      column('id', { type: 'uuid', notNull: true }),
      column('label', { type: 'character varying(255)', notNull: true }),
      column('amount', { type: 'numeric(10,2)' }),
    ],
    primaryKey: { name: 'report_label_pkey', columns: ['label'] },
  });
  const mixed = table('Mixed Table', {
    columns: [
      column('Zed', { type: 'integer', notNull: true }),
      column('alpha', { type: 'integer' }),
      column('beta', { type: 'integer', notNull: true }),
      column('note'),
    ],
    primaryKey: { columns: ['beta', 'Zed'] },
  });
  const composite = table('composite', {
    columns: [
      column('a', { type: 'integer', notNull: true }),
      column('b', { type: 'integer' }),
      column('c', { type: 'integer', notNull: true }),
    ],
    primaryKey: { columns: ['c', 'a'] },
  });
  const odd = table('Odd Table', {
    schema: 'Weird Schema',
    columns: [column('select', { type: 'integer', notNull: true }), column('with "quote')],
    primaryKey: { columns: ['select'] },
  });
  const keep = table('keep', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { columns: ['id'] },
  });

  return {
    name: 'introspection-tracer',
    baseline: model(
      accounts,
      report,
      mixed,
      composite,
      odd,
      keep,
      table('lost_cols', {
        columns: [column('stay', { type: 'integer' }), column('gone')],
      }),
    ),
    target: model(
      accounts,
      report,
      mixed,
      composite,
      odd,
      keep,
      table('lost_cols', { columns: [column('stay', { type: 'integer' })] }),
    ),
    checks: [
      {
        description: 'the dropped column physically survives as an attisdropped row',
        sql:
          "select attisdropped from pg_attribute where attrelid = 'public.lost_cols'::regclass" +
          ' and attnum = 2',
        expected: 't',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The live-introspection index round trip: a model exercising the covered index surface — an
 * ordinary table with a primary key, so the constraint-backed `accounts_pkey` index must be
 * consumed through `conindid` rather than modeled as a standalone index; a named plain index;
 * two unnamed indexes on one table whose tie order is the stored-name order; a standalone
 * unique index; and an unnamed index whose generated name exceeds PostgreSQL's 63-byte
 * identifier limit, so it strips only in its server form (the assembled long form is a
 * different name). The scene asserts `matches-import`: no diagnostics, an empty `diff` against
 * the applied dump's import, and a model deep-equal to that import — the order-significant
 * guard over the two unnamed ties.
 */
const introspectionIndexesScene = (): LiveScene => {
  const accountsColumns = [
    column('id', { type: 'bigint', notNull: true }),
    column('tenant', { notNull: true }),
    column('email', { notNull: true }),
    column('alpha', { type: 'integer' }),
    column('beta', { type: 'integer' }),
  ];
  const accounts = table('accounts', {
    columns: accountsColumns,
    primaryKey: { columns: ['id'] },
  });
  const accountsTarget = table('accounts', {
    columns: accountsColumns,
    primaryKey: { columns: ['id'] },
    indexes: [
      { name: 'accounts_tenant_idx', unique: false, columns: ['tenant'] },
      { unique: false, columns: ['beta'] },
      { unique: false, columns: ['alpha'] },
      { name: 'accounts_email_uniq_idx', unique: true, columns: ['email'] },
    ],
  });
  const ledgerColumns = [column('originator_transaction_reference_number')];
  const ledger = table('settlement_ledger_entries', { columns: ledgerColumns });
  const ledgerTarget = table('settlement_ledger_entries', {
    columns: ledgerColumns,
    indexes: [{ unique: false, columns: ['originator_transaction_reference_number'] }],
  });

  return {
    name: 'introspection-indexes',
    baseline: model(accounts, ledger),
    target: model(accountsTarget, ledgerTarget),
    baselineChecks: [
      {
        description: 'baseline accounts carries only its constraint-backed primary-key index',
        sql: indexesOf('accounts'),
        expected: 'accounts_pkey',
      },
      {
        description: 'baseline settlement_ledger_entries carries no index',
        sql: indexesOf('settlement_ledger_entries'),
        expected: '',
      },
    ],
    checks: [
      {
        description: 'the migrated accounts carries the named, unnamed, and unique index names',
        sql: indexesOf('accounts'),
        expected:
          'accounts_alpha_idx,accounts_beta_idx,accounts_email_uniq_idx,accounts_pkey,' +
          'accounts_tenant_idx',
      },
      {
        description: 'the unnamed long-name index stores the balanced server form',
        sql: indexesOf('settlement_ledger_entries'),
        expected: 'settlement_ledger_entries_originator_transaction_reference__idx',
      },
      {
        description: 'the standalone unique index is unique in the catalog',
        sql: indexIsUnique('accounts_email_uniq_idx'),
        expected: 't',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The live introspection round trip for the index family the model now carries: a partial index,
 * an expression index, a covering (`INCLUDE`) index, and a plain index. The conventional
 * `<table>_<key>_idx` names, including the expression index's, canonicalize back to unnamed on
 * import, so the import check pins a sorted shape inventory rather than name-keyed entries. The
 * scene declares `matches-import` — no diagnostics, an empty `diff`, and a deep-equal model
 * against the applied dump's import — and its import check asserts no skip on any of its indexes.
 * The catalog check proves the plain index really carries the server's conventional name before
 * it is stripped.
 */
const introspectionIndexFamilyScene = (): LiveScene => {
  const columns = [
    column('a', { type: 'integer' }),
    column('b', { type: 'integer' }),
    column('c', { type: 'integer' }),
  ];
  const target = table('idx_family', {
    columns,
    indexes: [
      { name: 'idx_family_partial_idx', unique: false, columns: ['a'], where: '(a > 0)' },
      { name: 'idx_family_expr_idx', unique: false, columns: [{ expression: '(a + b)' }] },
      { name: 'idx_family_cover_idx', unique: false, columns: ['a'], include: ['b'] },
      { unique: false, columns: ['c'] },
    ],
  });

  return {
    name: 'introspection-index-family',
    baseline: model(table('idx_family', { columns })),
    target: model(target),
    planChecks: [
      {
        description: 'the migration creates all four index shapes',
        failure: (steps) => {
          const kinds = steps
            .map((step) => step.kind)
            .sort()
            .join(',');
          return kinds === 'create-index,create-index,create-index,create-index'
            ? undefined
            : `unexpected steps: ${kinds}`;
        },
      },
    ],
    checks: [
      {
        description: 'the unnamed index carries its server-generated name',
        sql:
          "select count(*) from pg_indexes where schemaname = 'public' and tablename = 'idx_family'" +
          " and indexname = 'idx_family_c_idx'",
        expected: '1',
      },
    ],
    importChecks: [
      {
        description: 'both imports model every index shape without a skip',
        failure: (imported, source) => {
          const table = imported.model.tables.find((candidate) => candidate.name === 'idx_family');
          if (table === undefined) return `${source}: idx_family is not imported`;
          const shapeOf = (index: Index): string =>
            JSON.stringify({
              name: index.name ?? '<unnamed>',
              unique: index.unique,
              columns: index.columns.map(serializeIndexElement),
              ...(index.include === undefined ? {} : { include: [...index.include] }),
              ...(index.where === undefined ? {} : { where: index.where }),
            });
          const shapes = table.indexes.map(shapeOf).sort();
          // The conventional `<table>_<key>_idx` names strip on import, including the
          // expression index's, so two unnamed shapes share the key and the comparison is
          // a sorted shape inventory rather than a name-keyed map. The expression's
          // server deparse carries both parenthesis levels.
          const expected = [
            { name: '<unnamed>', unique: false, columns: ['c'] },
            { name: '<unnamed>', unique: false, columns: ['{"expression":"((a + b))"}'] },
            { name: 'idx_family_cover_idx', unique: false, columns: ['a'], include: ['b'] },
            { name: 'idx_family_partial_idx', unique: false, columns: ['a'], where: '(a > 0)' },
          ]
            .map((shape) => JSON.stringify(shape))
            .sort();
          if (!isDeepStrictEqual(shapes, expected)) {
            return `${source}: index shapes: ${shapes.join('; ')}`;
          }
          const indexObjects = [
            'idx_family_cover_idx',
            'idx_family_expr_idx',
            'idx_family_partial_idx',
            'idx_family_c_idx',
          ];
          const skips = imported.diagnostics
            .filter((diagnostic) => diagnostic.kind === 'skip')
            .filter((diagnostic) =>
              indexObjects.some((name) => diagnostic.object === `public.${name}`),
            );
          return skips.length === 0
            ? undefined
            : `${source}: stale skips: ${skips.map((diagnostic) => diagnostic.message).join('; ')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The live sequence and identity introspection round trip: the target exercises the covered
 * sequence surface and the two identity generation modes, and the scene asserts
 * `matches-import` — no diagnostics, an empty `diff` against the applied dump's import, and a
 * model deep-equal to that import. A standalone bigint sequence carries non-default options
 * including `MAXVALUE 9223372036854775807`, the exact 64-bit bound that JSON-number transport
 * would corrupt; an owned sequence sits behind a plain column's `nextval` default; an integer
 * identity is `GENERATED ALWAYS` with non-default options and a custom `SEQUENCE NAME`; and a
 * bigint identity is `GENERATED BY DEFAULT` with every option at its default, so the read has
 * to carry the server-chosen sequence name the model does not state.
 */
const introspectionSequencesIdentityScene = (): LiveScene => {
  const identityCustom = table('identity_custom', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          generated: 'always',
          sequenceName: sequenceIdentity('custom_identity_seq'),
          increment: '4',
          minValue: '10',
          maxValue: '9000',
          start: '50',
          cache: '3',
        }),
      }),
      column('note'),
    ],
  });
  const identityDefaults = table('identity_defaults', {
    columns: [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { generated: 'by default' }),
      }),
      column('note'),
    ],
  });
  const ownedSequence = table('owned_sequence', {
    columns: [
      column('counter', {
        type: 'bigint',
        default: "nextval('public.owned_counter_seq'::regclass)",
      }),
      column('note'),
    ],
  });

  return {
    name: 'introspection-sequences-identity',
    baseline: model(),
    target: withSequences(
      [identityCustom, identityDefaults, ownedSequence],
      [
        sequence('owned_counter_seq', {
          ownedBy: sequenceOwner('owned_sequence', 'counter'),
        }),
        sequence('standalone_seq', {
          increment: '3',
          minValue: '5',
          maxValue: '9223372036854775807',
          start: '1000',
          cache: '11',
        }),
      ],
    ),
    baselineChecks: [
      { description: 'baseline has no tables', sql: TABLE_COUNT, expected: '0' },
      { description: 'baseline has no sequences', sql: SEQUENCES, expected: '' },
    ],
    checks: [
      {
        description: 'sequences, identity internals included',
        sql: SEQUENCES,
        expected: 'custom_identity_seq,identity_defaults_id_seq,owned_counter_seq,standalone_seq',
      },
      {
        description: 'the standalone sequence carries the bigint bound and non-default options',
        sql: sequenceParams('standalone_seq'),
        expected: 'bigint|1000|5|9223372036854775807|3|false|11',
      },
      {
        description: 'the custom-named identity sequence carries its non-default options',
        sql: sequenceParams('custom_identity_seq'),
        expected: 'integer|50|10|9000|4|false|3',
      },
      {
        description: 'the bigint identity sequence carries the default options',
        sql: sequenceParams('identity_defaults_id_seq'),
        expected: 'bigint|1|1|9223372036854775807|1|false|1',
      },
      {
        description: 'the owned sequence is owned by the plain column',
        sql: sequenceOwnership('owned_counter_seq'),
        expected: 'owned_sequence.counter',
      },
      {
        description: 'the standalone sequence is unowned',
        sql: sequenceOwnership('standalone_seq'),
        expected: 'none',
      },
      {
        description: 'the custom identity sequence is internal to its column',
        sql: identityOwnership('custom_identity_seq'),
        expected: 'identity_custom.id',
      },
      {
        description: 'the by-default identity sequence is internal to its column',
        sql: identityOwnership('identity_defaults_id_seq'),
        expected: 'identity_defaults.id',
      },
      {
        description: 'the integer identity is GENERATED ALWAYS',
        sql: attributeIdentity('identity_custom', 'id'),
        expected: 'a',
      },
      {
        description: 'the bigint identity is GENERATED BY DEFAULT',
        sql: attributeIdentity('identity_defaults', 'id'),
        expected: 'd',
      },
      {
        description: 'the owned column default references its sequence',
        sql: columnFact(
          'owned_sequence',
          'counter',
          "position('owned_counter_seq' in column_default) > 0",
        ),
        expected: 't',
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The live column-attribute round trip: the covered per-column and per-table states on a
 * PostgreSQL 16 or newer server (the storage removal renders `SET STORAGE DEFAULT`, 16+;
 * compression reads need 14; the 13–15 residual is named). The pairs carry defaults added,
 * changed, removed, and written as an expression and in cast shape (`pg_attrdef`/`pg_get_expr`
 * behind the read); a collation added, changed from `pg_catalog."C"` to a quoted mixed-case
 * user collation in a non-public schema, and removed; a storage change and a removal; a
 * compression add and a removal (`pglz` only, so the scene does not depend on `lz4` being
 * compiled in); a simultaneous type-and-collation change and a type change with explicit
 * storage and compression, so the merged `TYPE` statement and the post-`TYPE` restatements are
 * pinned live; and a persistence flip in both directions. `checks` pin the physical catalog
 * state — the `pg_attrdef` default text, the `attstorage`/`typstorage` letters, the `jsonb`
 * compression letter, the collation's qualified name against `typcollation`, and
 * `pg_class.relpersistence` — so a renderer omission cannot hide behind the two dumps agreeing:
 * `matches-import` alone is renderer-symmetric.
 */
const columnAttributesScene = (): LiveScene => {
  const defaults = table('defaults', {
    columns: [
      column('d_add', { type: 'integer' }),
      column('d_change', { type: 'integer', default: '1' }),
      column('d_remove', { type: 'integer', default: '7' }),
      column('d_expr', { type: 'timestamp with time zone' }),
      column('d_cast'),
    ],
  });
  const defaultsTarget = table('defaults', {
    columns: [
      column('d_add', { type: 'integer', default: '1' }),
      column('d_change', { type: 'integer', default: '2' }),
      column('d_remove', { type: 'integer' }),
      column('d_expr', { type: 'timestamp with time zone', default: 'now()' }),
      column('d_cast', { default: "'x'::text" }),
    ],
  });
  const colls = table('colls', {
    columns: [
      column('c_add'),
      column('c_change', { collation: 'pg_catalog."C"' }),
      column('c_remove', { collation: 'app."User_C"' }),
    ],
  });
  const collsTarget = table('colls', {
    columns: [
      column('c_add', { collation: 'pg_catalog."C"' }),
      column('c_change', { collation: 'app."User_C"' }),
      column('c_remove'),
    ],
  });
  const methods = table('methods', {
    columns: [
      column('s_change'),
      column('s_remove', { storage: 'main' }),
      column('comp_add'),
      column('comp_remove', { compression: 'pglz' }),
    ],
  });
  const methodsTarget = table('methods', {
    columns: [
      column('s_change', { storage: 'external' }),
      column('s_remove'),
      column('comp_add', { compression: 'pglz' }),
      column('comp_remove'),
    ],
  });
  const merged = table('merged', {
    columns: [
      column('m_type_coll', { collation: 'pg_catalog."C"' }),
      column('m_reset', { storage: 'external', compression: 'pglz' }),
    ],
  });
  const mergedTarget = table('merged', {
    columns: [
      column('m_type_coll', { type: 'character varying(12)', collation: 'pg_catalog."POSIX"' }),
      column('m_reset', {
        type: 'character varying(12)',
        storage: 'external',
        compression: 'pglz',
      }),
    ],
  });
  const flipUp = table('flip_up', { columns: [column('id', { type: 'integer' })] });
  const flipUpTarget = table('flip_up', {
    persistence: 'unlogged',
    columns: [column('id', { type: 'integer' })],
  });
  const flipDown = table('flip_down', {
    persistence: 'unlogged',
    columns: [column('id', { type: 'integer' })],
  });
  const flipDownTarget = table('flip_down', { columns: [column('id', { type: 'integer' })] });

  const baseline = model(defaults, colls, methods, merged, flipUp, flipDown);
  const target = model(
    defaultsTarget,
    collsTarget,
    methodsTarget,
    mergedTarget,
    flipUpTarget,
    flipDownTarget,
  );

  return {
    name: 'column-attributes',
    minServerMajor: 16,
    setupSql: [
      'CREATE SCHEMA app;',
      'CREATE COLLATION app."User_C" (provider = libc, locale = \'C\');',
    ].join('\n'),
    baseline,
    target,
    baselineChecks: [
      {
        description: 'baseline defaults: only d_change and d_remove state one',
        sql: defaultsOf('defaults'),
        expected: 'd_add|<none> d_change|1 d_remove|7 d_expr|<none> d_cast|<none>',
      },
      {
        description: 'baseline collations: the system and the user spelling, c_add bare',
        sql: collationsOf('colls'),
        expected: 'c_add|default c_change|pg_catalog."C" c_remove|app."User_C"',
      },
      {
        description: 'baseline storage: s_remove explicit main, the rest the type default',
        sql: storageModesOf('methods'),
        expected: 's_change|x|x s_remove|m|x comp_add|x|x comp_remove|x|x',
      },
      {
        description: 'baseline compression: comp_remove explicit pglz',
        sql: compressionModesOf('methods'),
        expected: 's_change| s_remove| comp_add| comp_remove|p',
      },
      {
        description: 'baseline merged: m_reset explicit external storage, text being the type',
        sql: storageModesOf('merged'),
        expected: 'm_type_coll|x|x m_reset|e|x',
      },
      {
        description: 'baseline merged: m_reset explicit pglz compression',
        sql: compressionModesOf('merged'),
        expected: 'm_type_coll| m_reset|p',
      },
      {
        description: 'baseline flip_up is logged',
        sql: relPersistenceOf('flip_up'),
        expected: 'p',
      },
      {
        description: 'baseline flip_down is unlogged',
        sql: relPersistenceOf('flip_down'),
        expected: 'u',
      },
    ],
    planChecks: [
      {
        description: 'the type-and-collation change renders one merged TYPE statement',
        failure: (_steps, migration, serverMajor) => {
          const lines = renderSql(migration, { targetVersion: serverMajor }).split('\n');
          const statements = lines.filter((line) =>
            line.startsWith('ALTER TABLE public.merged ALTER COLUMN m_type_coll '),
          );
          const expected =
            'ALTER TABLE public.merged ALTER COLUMN m_type_coll TYPE character varying(12)' +
            ' COLLATE pg_catalog."POSIX";';
          return statements.length === 1 && statements[0] === expected
            ? undefined
            : `statements: ${statements.join(' | ')}`;
        },
      },
    ],
    checks: [
      {
        description: 'the migrated defaults, the cast-shaped and expression forms exact',
        sql: defaultsOf('defaults'),
        expected: "d_add|1 d_change|2 d_remove|<none> d_expr|now() d_cast|'x'::text",
      },
      {
        description:
          'the migrated collations: the system spelling, the user collation, the removal',
        sql: collationsOf('colls'),
        expected: 'c_add|pg_catalog."C" c_change|app."User_C" c_remove|default',
      },
      {
        description: 'the migrated storage letters; the removal resets to the type default',
        sql: storageModesOf('methods'),
        expected: 's_change|e|x s_remove|x|x comp_add|x|x comp_remove|x|x',
      },
      {
        description: 'the migrated compression letters; the removal clears the explicit method',
        sql: compressionModesOf('methods'),
        expected: 's_change| s_remove| comp_add|p comp_remove|',
      },
      {
        description: 'the merged type change lands on both columns',
        sql: typesOf('merged'),
        expected: 'm_type_coll|character varying(12) m_reset|character varying(12)',
      },
      {
        description: 'the post-TYPE restatement restores the explicit storage',
        sql: storageModesOf('merged'),
        expected: 'm_type_coll|x|x m_reset|e|x',
      },
      {
        description: 'the post-TYPE restatement restores the explicit compression',
        sql: compressionModesOf('merged'),
        expected: 'm_type_coll| m_reset|p',
      },
      {
        description: 'the logged-to-unlogged flip lands',
        sql: relPersistenceOf('flip_up'),
        expected: 'u',
      },
      {
        description: 'the unlogged-to-logged flip lands',
        sql: relPersistenceOf('flip_down'),
        expected: 'p',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import every attribute state exactly',
        failure: (imported, source) => {
          const facts = (name: string): string => {
            const found = imported.model.tables.find((candidate) => candidate.name === name);
            if (found === undefined) return 'not imported';
            return found.columns
              .map((column) =>
                [column.name, column.default, column.collation, column.storage, column.compression]
                  .map((value) => value ?? '-')
                  .join('|'),
              )
              .join(' ');
          };
          const expected: readonly (readonly [string, string])[] = [
            [
              'defaults',
              "d_add|1|-|-|- d_change|2|-|-|- d_remove|-|-|-|- d_expr|now()|-|-|- d_cast|'x'::text|-|-|-",
            ],
            ['colls', 'c_add|-|pg_catalog."C"|-|- c_change|-|app."User_C"|-|- c_remove|-|-|-|-'],
            [
              'methods',
              's_change|-|-|external|- s_remove|-|-|-|- comp_add|-|-|-|pglz comp_remove|-|-|-|-',
            ],
            ['merged', 'm_type_coll|-|pg_catalog."POSIX"|-|- m_reset|-|-|external|pglz'],
          ];
          for (const [name, wanted] of expected) {
            const actual = facts(name);
            if (actual !== wanted) return `${source}: ${name}: ${actual}`;
          }
          const persistence = ['flip_up', 'flip_down']
            .map((name) => {
              const found = imported.model.tables.find((candidate) => candidate.name === name);
              return `${name}:${found === undefined ? 'not imported' : (found.persistence ?? '-')}`;
            })
            .join(' ');
          return persistence === 'flip_up:unlogged flip_down:-'
            ? undefined
            : `${source}: ${persistence}`;
        },
      },
      {
        description: 'each dump imports to the authored target model, attributes and all',
        failure: (imported, source) => {
          const changes = diff(target, imported.model);
          return changes.length === 0
            ? undefined
            : `${source}: the import diffs as ${changes.map((change) => change.kind).join(',')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * Column statistics targets end to end, floored at PostgreSQL 13 so both the `-1` default of
 * 13–17 and the SQL NULL default of 18 run in CI. Six tables carry the six congruence cases: a
 * stated target, the server default, a reset to absent, target `0`, a type change that preserves
 * a stated target, and a type change that also changes the target. Each case pins the physical
 * `attstattarget` (NULL normalized to `-1` so one expectation covers every server), the rendered
 * SQL golden, and the dump/catalog congruence through `matches-import` and the empty import diff.
 */
const statisticsTargetsScene = (): LiveScene => {
  const stated = table('st_stated', { columns: [column('c', { type: 'integer' })] });
  const statedTarget = table('st_stated', {
    columns: [column('c', { type: 'integer', statisticsTarget: 500 })],
  });
  const defaulted = table('st_default', { columns: [column('c', { type: 'integer' })] });
  const reset = table('st_reset', {
    columns: [column('c', { type: 'integer', statisticsTarget: 250 })],
  });
  const resetTarget = table('st_reset', { columns: [column('c', { type: 'integer' })] });
  const zero = table('st_zero', { columns: [column('c', { type: 'integer' })] });
  const zeroTarget = table('st_zero', {
    columns: [column('c', { type: 'integer', statisticsTarget: 0 })],
  });
  const typeOnly = table('st_type_only', {
    columns: [column('c', { type: 'integer', statisticsTarget: 300 })],
  });
  const typeOnlyTarget = table('st_type_only', {
    columns: [column('c', { type: 'bigint', statisticsTarget: 300 })],
  });
  const typeAndTarget = table('st_type_target', {
    columns: [column('c', { type: 'integer' })],
  });
  const typeAndTargetTarget = table('st_type_target', {
    columns: [column('c', { type: 'bigint', statisticsTarget: 600 })],
  });

  const baseline = model(stated, defaulted, reset, zero, typeOnly, typeAndTarget);
  const target = model(
    statedTarget,
    defaulted,
    resetTarget,
    zeroTarget,
    typeOnlyTarget,
    typeAndTargetTarget,
  );

  return {
    name: 'statistics-targets',
    minServerMajor: 13,
    baseline,
    target,
    planChecks: [
      {
        description: 'a stated target renders one post-data SET STATISTICS',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const expected = 'ALTER TABLE ONLY public.st_stated ALTER COLUMN c SET STATISTICS 500;';
          return sql.includes(expected) ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
      {
        description: 'an omitted target renders no SET STATISTICS',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          return sql.includes('public.st_default') ? `sql: ${JSON.stringify(sql)}` : undefined;
        },
      },
      {
        description: 'a reset to absent renders SET STATISTICS -1',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const expected = 'ALTER TABLE ONLY public.st_reset ALTER COLUMN c SET STATISTICS -1;';
          return sql.includes(expected) ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
      {
        description: 'target 0 renders SET STATISTICS 0 and is not treated as absent',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const expected = 'ALTER TABLE ONLY public.st_zero ALTER COLUMN c SET STATISTICS 0;';
          return sql.includes(expected) ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
      {
        description: 'a type-only change preserves the stated target with one restatement',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const type = 'ALTER TABLE public.st_type_only ALTER COLUMN c TYPE bigint;';
          const target = 'ALTER TABLE ONLY public.st_type_only ALTER COLUMN c SET STATISTICS 300;';
          return sql.includes(type) && sql.includes(target)
            ? undefined
            : `sql: ${JSON.stringify(sql)}`;
        },
      },
      {
        description: 'a type-and-target change renders the merged TYPE and the new target',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const type = 'ALTER TABLE public.st_type_target ALTER COLUMN c TYPE bigint;';
          const target =
            'ALTER TABLE ONLY public.st_type_target ALTER COLUMN c SET STATISTICS 600;';
          return sql.includes(type) && sql.includes(target)
            ? undefined
            : `sql: ${JSON.stringify(sql)}`;
        },
      },
    ],
    checks: [
      {
        description: 'stated: the physical target is 500',
        sql: statisticsOf('st_stated'),
        expected: 'c|500',
      },
      {
        description: 'default: the physical target is the server default, -1 on every server',
        sql: statisticsOf('st_default'),
        expected: 'c|-1',
      },
      {
        description: 'reset: the physical target is back to the server default',
        sql: statisticsOf('st_reset'),
        expected: 'c|-1',
      },
      {
        description: 'zero: the physical target is 0, not the default',
        sql: statisticsOf('st_zero'),
        expected: 'c|0',
      },
      {
        description: 'type-only: TYPE preserved the physical target at 300',
        sql: statisticsOf('st_type_only'),
        expected: 'c|300',
      },
      {
        description: 'type-and-target: the new physical target is 600',
        sql: statisticsOf('st_type_target'),
        expected: 'c|600',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import every statistics target exactly',
        failure: (imported, source) => {
          const facts = (name: string): string => {
            const found = imported.model.tables.find((candidate) => candidate.name === name);
            if (found === undefined) return 'not imported';
            return (found.columns[0]?.statisticsTarget ?? '(none)').toString();
          };
          const actual = [
            'st_stated',
            'st_default',
            'st_reset',
            'st_zero',
            'st_type_only',
            'st_type_target',
          ]
            .map((name) => `${name}|${facts(name)}`)
            .join(' ');
          const expected =
            'st_stated|500 st_default|(none) st_reset|(none) st_zero|0' +
            ' st_type_only|300 st_type_target|600';
          return actual === expected ? undefined : `${source}: ${actual}`;
        },
      },
      {
        description: 'each dump imports to the authored target model, statistics targets and all',
        failure: (imported, source) => {
          const changes = diff(target, imported.model);
          return changes.length === 0
            ? undefined
            : `${source}: the import diffs as ${changes.map((change) => change.kind).join(',')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The live-introspection flags scene: the covered column and table states now read back
 * instead of flagging, and the deferred states stay flagged, each asserted as an exact
 * diagnostic. The model declares `flag_covered` — a default, an explicit collation, storage,
 * and compression — and `flag_identity`; the explicit compression renders `SET COMPRESSION
 * pglz`, so the scene declares `minServerMajor: 14` and a PostgreSQL 13 server skips it. Raw
 * setup SQL adds an unlogged table whose persistence reads back, a generated column whose flag
 * must suppress its `atthasdef` default flag, a partitioned table with one partition — both partitioned relations skipped and
 * named, and neither mapped — and a table carrying expression, partial, and `INCLUDE` indexes
 * that now read back with their shapes, beside an index marked invalid by a catalog write (a
 * model cannot declare an invalid index) that stays skipped whole with the read's reason. The
 * covered states produce no diagnostic, so the exact list is the pin that their flags stayed gone.
 */
const introspectionFlagsScene = (): LiveScene => {
  const target = model(
    table('flag_covered', {
      columns: [
        column('d', { type: 'integer', default: '42' }),
        column('c', { collation: 'pg_catalog."C"' }),
        column('s', { storage: 'main' }),
        column('m', { compression: 'pglz' }),
      ],
    }),
    table('flag_identity', {
      columns: [
        column('id', { type: 'integer', notNull: true, identity: identityColumn('integer') }),
        column('name'),
      ],
    }),
  );

  return {
    name: 'introspection-flags',
    minServerMajor: 14,
    setupSql: [
      'CREATE UNLOGGED TABLE public.flag_unlogged (x integer);',
      'CREATE TABLE public.flag_generated (a integer DEFAULT 1, b integer GENERATED ALWAYS AS (a * 2) STORED);',
      'CREATE TABLE public.flag_indexed (a integer, b integer, c integer);',
      'CREATE INDEX flag_expr_idx ON public.flag_indexed USING btree ((a + b));',
      'CREATE INDEX flag_partial_idx ON public.flag_indexed USING btree (a) WHERE (a > 0);',
      'CREATE INDEX flag_include_idx ON public.flag_indexed USING btree (a) INCLUDE (b);',
      'CREATE INDEX flag_invalid_idx ON public.flag_indexed USING btree (c);',
      "UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = 'public.flag_invalid_idx'::regclass;",
      'CREATE TABLE public.flag_partitioned (k integer, v text) PARTITION BY RANGE (k);',
      'CREATE TABLE public.flag_partitioned_1 PARTITION OF public.flag_partitioned FOR VALUES FROM (0) TO (10);',
    ].join('\n'),
    baseline: model(),
    target,
    importChecks: [
      {
        description: 'the expression, partial, and covering indexes read back with their shapes',
        failure: (imported, source) => {
          const table = imported.model.tables.find(
            (candidate) => candidate.name === 'flag_indexed',
          );
          if (table === undefined) return `${source}: flag_indexed is not imported`;
          const shapes = new Map(
            table.indexes.map((index) => [
              index.name ?? '<unnamed>',
              {
                columns: index.columns.map(serializeIndexElement),
                ...(index.include === undefined ? {} : { include: [...index.include] }),
                ...(index.where === undefined ? {} : { where: index.where }),
              },
            ]),
          );
          const expected = new Map<string, unknown>([
            ['flag_expr_idx', { columns: ['{"expression":"((a + b))"}'] }],
            ['flag_include_idx', { columns: ['a'], include: ['b'] }],
            ['flag_partial_idx', { columns: ['a'], where: '(a > 0)' }],
          ]);
          for (const [name, shape] of expected) {
            if (!isDeepStrictEqual(shapes.get(name), shape)) {
              return `${source}: ${name}: ${JSON.stringify(shapes.get(name))}`;
            }
          }
          const names = [...expected.keys()];
          const skips = imported.diagnostics
            .filter((diagnostic) => diagnostic.kind === 'skip')
            .filter((diagnostic) => names.some((name) => diagnostic.object === `public.${name}`));
          return skips.length === 0
            ? undefined
            : `${source}: stale skips: ${skips.map((diagnostic) => diagnostic.message).join('; ')}`;
        },
      },
    ],
    introspection: {
      assert: 'flags',
      expected: [
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: 'public.flag_generated',
          message: 'column b is generated; generation is not represented yet',
        },
        {
          kind: 'skip',
          code: 'unsupported-statement',
          object: 'public.flag_invalid_idx',
          message:
            'index public.flag_invalid_idx is not valid and ready; invalid indexes are not represented yet',
        },
        {
          kind: 'skip',
          code: 'unsupported-statement',
          object: 'public.flag_partitioned',
          message:
            'table public.flag_partitioned is partitioned; partitioning is not represented yet',
        },
        {
          kind: 'skip',
          code: 'unsupported-statement',
          object: 'public.flag_partitioned_1',
          message:
            'table public.flag_partitioned_1 is partitioned; partitioning is not represented yet',
        },
      ],
    },
  };
};

/**
 * The PostgreSQL 15 `NULLS NOT DISTINCT` index skip, gated: the base-floor flags scene cannot
 * carry the shape, so this scene runs only on PostgreSQL 15 or newer — skipped with a named
 * reason on older servers — and pins the exact diagnostic the read reports for a unique index
 * whose definition carries the clause.
 */
const introspectionFlagsNullsNotDistinctScene = (): LiveScene => ({
  name: 'introspection-flags-nulls-not-distinct',
  minServerMajor: 15,
  setupSql: [
    'CREATE TABLE public.flag_nulls (a integer);',
    'CREATE UNIQUE INDEX flag_nulls_idx ON public.flag_nulls USING btree (a) NULLS NOT DISTINCT;',
  ].join('\n'),
  baseline: model(),
  target: model(),
  introspection: {
    assert: 'flags',
    expected: [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.flag_nulls_idx',
        message: 'skipped CREATE INDEX public.flag_nulls_idx (NULLS NOT DISTINCT)',
      },
    ],
  },
});

/**
 * The constraint flags scene: the constraint states the model cannot carry stay flagged, one
 * per table so the canonical table order is part of the pin. Raw setup SQL creates an
 * exclusion constraint that now round-trips through the model, a check marked `NO INHERIT`,
 * a unique constraint with an `INCLUDE` column list, and a foreign key with `MATCH FULL`;
 * the model and target are empty, so the diagnostics are the whole claim, while the import
 * check pins the modeled exclusion shape. The generated names are PostgreSQL 16.15's
 * conventional ones, pinned exactly.
 */
const introspectionFlagsConstraintsScene = (): LiveScene => ({
  name: 'introspection-flags-constraints',
  setupSql: [
    'CREATE TABLE public.flag_check (a integer);',
    'ALTER TABLE public.flag_check ADD CHECK (a > 0) NO INHERIT;',
    'CREATE TABLE public.flag_excl (id integer, during tsrange, EXCLUDE USING gist (during WITH &&));',
    'CREATE TABLE public.flag_parent (id integer PRIMARY KEY);',
    'CREATE TABLE public.flag_fk (parent_id integer REFERENCES public.flag_parent (id) MATCH FULL);',
    'CREATE TABLE public.flag_unique (a integer, b integer, UNIQUE (a) INCLUDE (b));',
  ].join('\n'),
  baseline: model(),
  target: model(),
  importChecks: [
    {
      description: 'both imports model the exclusion constraint without a skip',
      failure: (imported, source) => {
        const table = imported.model.tables.find((candidate) => candidate.name === 'flag_excl');
        if (table === undefined) return `${source}: flag_excl is not imported`;
        const exclusions = table.exclusionConstraints ?? [];
        if (exclusions.length !== 1) return `${source}: modeled exclusions: ${exclusions.length}`;
        if (!exclusions[0]!.elements.includes('during WITH &&')) {
          return `${source}: exclusion shape: ${JSON.stringify(exclusions[0])}`;
        }
        const skips = imported.diagnostics.filter(
          (diagnostic) => diagnostic.kind === 'skip' && diagnostic.object === 'public.flag_excl',
        );
        return skips.length === 0
          ? undefined
          : `${source}: stale skips: ${skips.map((diagnostic) => diagnostic.message).join('; ')}`;
      },
    },
  ],
  introspection: {
    assert: 'flags',
    expected: [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_check',
        message: 'dropped NO INHERIT on check constraint flag_check_a_check from public.flag_check',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_fk',
        message: 'dropped MATCH FULL on foreign key flag_fk_parent_id_fkey from public.flag_fk',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_unique',
        message: 'dropped INCLUDE on unique constraint flag_unique_a_b_key from public.flag_unique',
      },
    ],
  },
});

/**
 * The PostgreSQL 15 constraint flags companion: `NULLS NOT DISTINCT` on a unique constraint
 * and a foreign key whose `ON DELETE SET NULL` names a column list. Both attributes arrived in
 * PostgreSQL 15, so the scene is skipped with a named reason on older servers; the diagnostic
 * order is canonical table order.
 */
const introspectionFlagsConstraints15Scene = (): LiveScene => ({
  name: 'introspection-flags-constraints-15',
  minServerMajor: 15,
  setupSql: [
    'CREATE TABLE public.flag_parent (id integer PRIMARY KEY);',
    'CREATE TABLE public.flag_fkcols (parent_id integer REFERENCES public.flag_parent (id) ON DELETE SET NULL (parent_id));',
    'CREATE TABLE public.flag_nnd (a integer, UNIQUE NULLS NOT DISTINCT (a));',
  ].join('\n'),
  baseline: model(),
  target: model(),
  introspection: {
    assert: 'flags',
    expected: [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_fkcols',
        message:
          'dropped column list on foreign key flag_fkcols_parent_id_fkey from public.flag_fkcols',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_nnd',
        message:
          'dropped NULLS NOT DISTINCT on unique constraint flag_nnd_a_key from public.flag_nnd',
      },
    ],
  },
});

/**
 * The PostgreSQL 18 constraint flags scene: the attributes only the PostgreSQL 18 grammar can
 * state. A not-null constraint carries `NOT VALID` on one column and `NO INHERIT` on another;
 * a primary key and a unique constraint use `WITHOUT OVERLAPS`; and a `PERIOD` foreign key
 * references the primary key's temporal key. Every statement is checked against the
 * PostgreSQL 18 grammar (`gram.y`: `NOT NULL_P ColId ConstraintAttributeSpec`,
 * `columnList opt_without_overlaps`, and `columnList optionalPeriodName`), and the generated
 * names are written explicitly so the pinned diagnostics do not depend on a naming rule the
 * local server cannot exercise. Local PostgreSQL 16 runs skip this scene by name; CI's
 * PostgreSQL 18 runs it.
 */
const introspectionFlagsConstraints18Scene = (): LiveScene => ({
  name: 'introspection-flags-constraints-18',
  minServerMajor: 18,
  setupSql: [
    'CREATE EXTENSION IF NOT EXISTS btree_gist;',
    'CREATE TABLE public.flag_nn (c integer, d integer);',
    'ALTER TABLE public.flag_nn ADD CONSTRAINT flag_nn_c_not_null NOT NULL c NOT VALID;',
    'ALTER TABLE public.flag_nn ADD CONSTRAINT flag_nn_d_not_null NOT NULL d NO INHERIT;',
    'CREATE TABLE public.flag_pk (id integer, during tsrange);',
    'ALTER TABLE public.flag_pk ADD CONSTRAINT flag_pk_pkey PRIMARY KEY (id, during WITHOUT OVERLAPS);',
    'CREATE TABLE public.flag_unique_period (id integer NOT NULL, during tsrange NOT NULL);',
    'ALTER TABLE public.flag_unique_period ADD CONSTRAINT flag_unique_period_key UNIQUE (id, during WITHOUT OVERLAPS);',
    'CREATE TABLE public.flag_fk_period (parent_id integer, parent_during tsrange);',
    'ALTER TABLE public.flag_fk_period ADD CONSTRAINT flag_fk_period_fkey FOREIGN KEY (parent_id, PERIOD parent_during) REFERENCES public.flag_pk (id, PERIOD during);',
  ].join('\n'),
  baseline: model(),
  target: model(),
  introspection: {
    assert: 'flags',
    expected: [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_fk_period',
        message: 'dropped PERIOD on foreign key flag_fk_period_fkey from public.flag_fk_period',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_nn',
        message: 'dropped NOT VALID on not-null constraint flag_nn_c_not_null from public.flag_nn',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_nn',
        message: 'dropped NO INHERIT on not-null constraint flag_nn_d_not_null from public.flag_nn',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_pk',
        message: 'dropped WITHOUT OVERLAPS on primary key flag_pk_pkey from public.flag_pk',
      },
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'public.flag_unique_period',
        message:
          'dropped WITHOUT OVERLAPS on unique constraint flag_unique_period_key' +
          ' from public.flag_unique_period',
      },
    ],
  },
});

/**
 * The partition-child and dropped-column guard scene: raw setup SQL builds a partitioned
 * parent `part` and its child `part_1`, carrying a parent-declared check beside a child-local
 * check, a child-local index, and a child-local primary key. The inherited copies are excluded
 * by `conislocal` alone, so only the child-local rows exercise the catalog read's
 * `NOT relispartition` guards; a read that lets one through throws via `requireOrdinaryTable`
 * instead of silently modeling a partition child. Both partitioned relations stay skipped and
 * named. The models carry one ordinary table whose target drops a column, so the migrated
 * database physically holds the `attisdropped` row the column read must filter. The scene pins
 * the two partition skips exactly, the physical dropped-column row, and — on both imports —
 * that pg_dump's `CREATE TABLE` plus `ATTACH PARTITION` form imports the child exactly once as
 * a plain table and no diagnostic names it.
 */
const partitionChildGuardsScene = (): LiveScene => ({
  name: 'partition-child-guards',
  setupSql: [
    'CREATE TABLE public.part (k integer, payload text) PARTITION BY RANGE (k);',
    'CREATE TABLE public.part_1 PARTITION OF public.part FOR VALUES FROM (0) TO (10);',
    "ALTER TABLE public.part ADD CONSTRAINT part_payload_check CHECK (payload <> '');",
    "ALTER TABLE public.part_1 ADD CONSTRAINT part_1_payload_check CHECK (payload <> '');",
    'CREATE INDEX part_1_payload_idx ON public.part_1 (payload);',
    'ALTER TABLE public.part_1 ADD CONSTRAINT part_1_pkey PRIMARY KEY (k);',
  ].join('\n'),
  baseline: model(
    table('drop_probe', {
      columns: [column('stay', { type: 'integer' }), column('gone')],
    }),
  ),
  target: model(
    table('drop_probe', {
      columns: [column('stay', { type: 'integer' })],
    }),
  ),
  checks: [
    {
      description: 'the dropped column physically survives as an attisdropped row',
      sql:
        "select attisdropped from pg_attribute where attrelid = 'public.drop_probe'::regclass" +
        ' and attnum = 2',
      expected: 't',
    },
  ],
  importChecks: [
    {
      description: 'the partition child imports exactly once and no diagnostic names it',
      failure: (imported, source) => {
        const children = imported.model.tables.filter(
          (candidate) => candidate.schema === 'public' && candidate.name === 'part_1',
        );
        if (children.length !== 1) {
          return `${source}: expected exactly one public.part_1 table, found ${children.length}`;
        }
        const named = imported.diagnostics.filter(
          (diagnostic) =>
            (diagnostic.kind !== 'error' && diagnostic.object.includes('part_1')) ||
            diagnostic.message.includes('part_1'),
        );
        if (named.length > 0) {
          return `${source}: diagnostics name part_1: ${named
            .map((diagnostic) => diagnostic.message)
            .join('; ')}`;
        }
        return undefined;
      },
    },
  ],
  introspection: {
    assert: 'flags',
    expected: [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.part',
        message: 'table public.part is partitioned; partitioning is not represented yet',
      },
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.part_1',
        message: 'table public.part_1 is partitioned; partitioning is not represented yet',
      },
    ],
  },
});

/**
 * The partition round trip: the baseline already has a range-partitioned parent and one range
 * child; the migration adds a DEFAULT child through a valid `CREATE TABLE` plus `ATTACH
 * PARTITION` pair. The plan check pins that SQL, and the build check pins the `PARTITION BY`
 * create suffix on a new parent. A `PARTITION OF` child is created on both databases after the
 * build (through `probes` on the applied side and `targetExtraSql` on the target side), so the
 * applied and target dumps both carry that server form and the round trip proves both attach
 * spellings import to the same `partitionOf` model. PostgreSQL's `PARTITION OF` takes no typed
 * column list — the child takes the parent's columns — so the raw statement must name only the
 * parent and the bound. Adding a partition strategy to an existing table is refused instead:
 * PostgreSQL has no `ALTER TABLE ... PARTITION BY` form.
 */
const partitionRoundTripScene = (): LiveScene => {
  const eventColumns = () => [
    column('id', { type: 'integer' }),
    column('region', { type: 'text' }),
    column('occurred', { type: 'date' }),
  ];
  const parent = () =>
    table('events', {
      columns: eventColumns(),
      partition: { strategy: 'range', key: ['occurred'] },
    });
  const firstChild = () =>
    table('events_2026', {
      columns: eventColumns(),
      partitionOf: {
        parent: identity('events'),
        bound: {
          kind: 'range',
          lower: [{ kind: 'literal', text: "'2026-01-01'" }],
          upper: [{ kind: 'literal', text: "'2027-01-01'" }],
        },
      },
    });
  const baseline = model(parent(), firstChild());
  const target = model(
    parent(),
    firstChild(),
    table('events_rest', {
      columns: eventColumns(),
      partitionOf: { parent: identity('events'), bound: { kind: 'default' } },
    }),
  );
  const directChild =
    'CREATE TABLE public.events_direct PARTITION OF public.events' +
    " FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');";

  return {
    name: 'partition-round-trip',
    baseline,
    target,
    targetExtraSql: directChild,
    probes: [directChild],
    planChecks: [
      {
        description: 'the migration creates a DEFAULT child and attaches it to the parent',
        failure: (steps, migration, serverMajor, options) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'create-table,attach-partition') {
            return `unexpected steps: ${kinds}`;
          }
          if (migration.groups.length !== 1 || migration.groups[0]?.transactional !== true) {
            return 'the partition migration must be one transactional group';
          }
          const sql = renderSql(migration, {
            ...options,
            baseline,
            targetModel: target,
            targetVersion: serverMajor,
          });
          const expected = [
            'BEGIN;',
            'CREATE TABLE public.events_rest (',
            '    id integer,',
            '    region text,',
            '    occurred date',
            ');',
            'ALTER TABLE public.events ATTACH PARTITION public.events_rest DEFAULT;',
            'COMMIT;',
            '',
          ].join('\n');
          return sql === expected ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
      {
        description: 'the build renders the PARTITION BY suffix on the parent create',
        failure: (_steps, _migration, serverMajor) => {
          const empty: Model = { tables: [], sequences: [], views: [], extensions: [] };
          const sql = renderSql(plan(empty, target), {
            baseline: empty,
            targetModel: target,
            targetVersion: serverMajor,
          });
          const expected = [
            'BEGIN;',
            'CREATE TABLE public.events (',
            '    id integer,',
            '    region text,',
            '    occurred date',
            ') PARTITION BY RANGE (occurred);',
            'CREATE TABLE public.events_2026 (',
            '    id integer,',
            '    region text,',
            '    occurred date',
            ');',
            'CREATE TABLE public.events_rest (',
            '    id integer,',
            '    region text,',
            '    occurred date',
            ');',
            'ALTER TABLE public.events ATTACH PARTITION public.events_2026' +
              " FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');",
            'ALTER TABLE public.events ATTACH PARTITION public.events_rest DEFAULT;',
            'COMMIT;',
            '',
          ].join('\n');
          return sql === expected ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
    ],
    baselineChecks: [
      {
        description: 'the baseline parent is already partitioned',
        sql: relKindOf('events'),
        expected: 'p',
      },
      {
        description: 'the baseline parent partition key',
        sql: "select pg_get_partkeydef('public.events'::regclass)",
        expected: 'RANGE (occurred)',
      },
      {
        description: 'the baseline parent has its range child attached',
        sql: "select count(*) from pg_inherits where inhparent = 'public.events'::regclass",
        expected: '1',
      },
    ],
    checks: [
      {
        description: 'the parent is a partitioned relation',
        sql: relKindOf('events'),
        expected: 'p',
      },
      {
        description: 'the children are partitions',
        sql:
          "select string_agg(case when relispartition then 't' else 'f' end, ',' order by relname)" +
          ' from pg_class' +
          " where oid in ('public.events_2026'::regclass, 'public.events_rest'::regclass," +
          " 'public.events_direct'::regclass)",
        expected: 't,t,t',
      },
      {
        description: 'the parent partition key',
        sql: "select pg_get_partkeydef('public.events'::regclass)",
        expected: 'RANGE (occurred)',
      },
      {
        description: 'the parent has three attached partitions',
        sql: "select count(*) from pg_inherits where inhparent = 'public.events'::regclass",
        expected: '3',
      },
    ],
    importChecks: [
      {
        description: 'every dump carries the parent strategy and all three bounds',
        failure: (imported, source) => {
          const events = imported.model.tables.find((candidate) => candidate.name === 'events');
          if (
            events?.partition?.strategy !== 'range' ||
            events.partition.key.join(',') !== 'occurred'
          ) {
            return `${source}: parent partition: ${JSON.stringify(events?.partition)}`;
          }
          const bounds = imported.model.tables
            .filter((candidate) => candidate.name.startsWith('events_'))
            .map((candidate) => {
              const bound = candidate.partitionOf?.bound;
              return bound === undefined
                ? `${candidate.name}:<none>`
                : `${candidate.name}:${JSON.stringify(bound)}`;
            })
            .sort()
            .join('; ');
          const expected = [
            'events_2026:{"kind":"range","lower":[{"kind":"literal","text":"\'2026-01-01\'"}],"upper":[{"kind":"literal","text":"\'2027-01-01\'"}]}',
            'events_direct:{"kind":"range","lower":[{"kind":"literal","text":"\'2027-01-01\'"}],"upper":[{"kind":"literal","text":"\'2028-01-01\'"}]}',
            'events_rest:{"kind":"default"}',
          ]
            .sort()
            .join('; ');
          return bounds === expected ? undefined : `${source}: bounds: ${bounds}`;
        },
      },
    ],
  };
};

/**
 * The LIKE refusal scene: raw setup SQL builds a LIKE table on both databases, and its catalog
 * facts pin that the copied columns physically exist. `pg_dump` expands `LIKE` into explicit
 * columns, so the refusal evidence is the plan fact: a twin model carrying the LIKE marker —
 * the exact diagnostic the importer attaches — produces a `refuse-unsupported-form` step and
 * refuses rendering by name. The exact import diagnostic is pinned by a locally runnable test
 * against a crafted dump, since a live dump cannot carry the clause.
 */
const likeRefusalScene = (): LiveScene => {
  const plain = model(table('plain_probe', { columns: [column('id', { type: 'integer' })] }));
  const detail =
    'LIKE clause on public.like_copy is not represented yet; the table is marked unsupported';
  const marked = model(
    table('like_copy', {
      columns: [column('id', { type: 'integer' })],
      unsupportedForms: [{ form: 'like', detail, position: { offset: 0, line: 1, column: 1 } }],
    }),
  );

  return {
    name: 'like-refusal',
    setupSql: [
      'CREATE TABLE public.like_source (id integer, label text);',
      'CREATE TABLE public.like_copy (LIKE public.like_source);',
    ].join('\n'),
    baseline: plain,
    target: plain,
    planChecks: [
      {
        description: 'a LIKE marker plans a refusal step with the exact import diagnostic',
        failure: () => {
          const refusalPlan = plan(plain, marked);
          const steps = refusalPlan.steps;
          const step = steps.find((candidate) => candidate.kind === 'refuse-unsupported-form');
          if (step === undefined || step.kind !== 'refuse-unsupported-form') {
            return `no refuse-unsupported-form step: ${steps.map((candidate) => candidate.kind).join(',')}`;
          }
          if (
            step.form !== 'like' ||
            step.detail !== detail ||
            refusedTableName(step) !== 'public.like_copy' ||
            step.position.line !== 1 ||
            step.position.column !== 1
          ) {
            return `refusal step: ${JSON.stringify(step)}`;
          }
          if (refusalPlan.groups.length !== 1 || refusalPlan.groups[0]?.transactional !== true) {
            return 'the refusal step must be one transactional group';
          }
          return undefined;
        },
      },
      {
        description: 'the LIKE marker refuses rendering with the pinned message',
        failure: (_steps, _plan, serverMajor, options) => {
          let refusal: string | undefined;
          try {
            renderSql(plan(plain, marked), {
              ...options,
              baseline: plain,
              targetModel: marked,
              targetVersion: serverMajor,
            });
          } catch (error) {
            if (!(error instanceof RenderRefusalError)) throw error;
            refusal = error.message;
          }
          const expected = 'unsupported member on public.like_copy cannot be planned or rendered';
          return refusal === expected ? undefined : `refusal: ${String(refusal)}`;
        },
      },
    ],
    checks: [
      {
        description: 'the LIKE table physically carries both copied columns',
        sql: columnsByPosition('like_copy'),
        expected: 'id,label',
      },
    ],
    importChecks: [
      {
        description: 'the dump imports the copied columns without a LIKE marker',
        failure: (imported, source) => {
          const entry = imported.model.tables.find((candidate) => candidate.name === 'like_copy');
          const columns = entry?.columns.map((candidate) => candidate.name).join(',');
          if (columns !== 'id,label') return `${source}: like_copy columns: ${String(columns)}`;
          if (entry?.unsupportedForms !== undefined) {
            return `${source}: the dump carries a LIKE marker: ${JSON.stringify(entry.unsupportedForms)}`;
          }
          return undefined;
        },
      },
    ],
  };
};

/**
 * The INHERITS refusal scene: raw setup SQL builds an old-style inheritance child, and its
 * catalog facts pin the `pg_inherits` row and the inherited-first column order. A twin model
 * carrying the inheritance marker — the exact diagnostic the importer attaches — plans a
 * `refuse-unsupported-form` step and refuses rendering by name. The exact import diagnostic is
 * pinned by a locally runnable test so the scene does not depend on a server's dump spelling.
 */
const inheritsRefusalScene = (): LiveScene => {
  const plain = model(table('plain_probe', { columns: [column('id', { type: 'integer' })] }));
  const detail =
    'inheritance on public.inh_child is not represented yet; the table is marked unsupported';
  const marked = model(
    table('inh_child', {
      columns: [column('id', { type: 'integer' }), column('payload', { type: 'text' })],
      unsupportedForms: [{ form: 'inherits', detail, position: { offset: 0, line: 1, column: 1 } }],
    }),
  );

  return {
    name: 'inherits-refusal',
    setupSql: [
      'CREATE TABLE public.inh_parent (id integer);',
      'CREATE TABLE public.inh_child (payload text) INHERITS (public.inh_parent);',
    ].join('\n'),
    baseline: plain,
    target: plain,
    // `pg_dump` preserves the inheritance clause, so both dumps carry the marker; pinning it
    // here keeps the refusal as evidence and keeps the final model diff from reporting it.
    expectedUnsupportedForms: [{ table: 'public.inh_child', form: 'inherits', detail }],
    planChecks: [
      {
        description: 'an inheritance marker plans a refusal step with the exact import diagnostic',
        failure: () => {
          const refusalPlan = plan(plain, marked);
          const steps = refusalPlan.steps;
          const step = steps.find((candidate) => candidate.kind === 'refuse-unsupported-form');
          if (step === undefined || step.kind !== 'refuse-unsupported-form') {
            return `no refuse-unsupported-form step: ${steps.map((candidate) => candidate.kind).join(',')}`;
          }
          if (
            step.form !== 'inherits' ||
            step.detail !== detail ||
            refusedTableName(step) !== 'public.inh_child'
          ) {
            return `refusal step: ${JSON.stringify(step)}`;
          }
          if (refusalPlan.groups.length !== 1 || refusalPlan.groups[0]?.transactional !== true) {
            return 'the refusal step must be one transactional group';
          }
          return undefined;
        },
      },
      {
        description: 'the inheritance marker refuses rendering with the pinned message',
        failure: (_steps, _plan, serverMajor, options) => {
          let refusal: string | undefined;
          try {
            renderSql(plan(plain, marked), {
              ...options,
              baseline: plain,
              targetModel: marked,
              targetVersion: serverMajor,
            });
          } catch (error) {
            if (!(error instanceof RenderRefusalError)) throw error;
            refusal = error.message;
          }
          const expected = 'unsupported member on public.inh_child cannot be planned or rendered';
          return refusal === expected ? undefined : `refusal: ${String(refusal)}`;
        },
      },
    ],
    checks: [
      {
        description: 'the child inherits from the parent',
        sql:
          'select count(*) from pg_inherits where inhrelid = ' +
          "'public.inh_child'::regclass and inhparent = 'public.inh_parent'::regclass",
        expected: '1',
      },
      {
        description: 'the inherited column comes first in the child',
        sql: columnsByPosition('inh_child'),
        expected: 'id,payload',
      },
    ],
  };
};

/**
 * The plan/render refusal scene: all three refused source forms — `like`, `inherits`, and
 * `alter-partition-by` — carry the exact import diagnostic on a `refuse-unsupported-form` step,
 * including when the marker sits on an unchanged table, and each refuses rendering with one
 * message. A clean control plan emits no refusal step, so the guard cannot be firing on every
 * table. No `minServerMajor` floor: every form is refused on PostgreSQL 13 and 18 alike.
 */
const planRenderRefusalScene = (): LiveScene => {
  const baseline = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const forms = [
    {
      form: 'like' as const,
      detail: 'LIKE clause on public.t is not represented yet; the table is marked unsupported',
    },
    {
      form: 'inherits' as const,
      detail: 'inheritance on public.t is not represented yet; the table is marked unsupported',
    },
    {
      form: 'alter-partition-by' as const,
      detail:
        'ALTER TABLE PARTITION BY on public.t is not represented yet; the table is marked unsupported',
    },
  ];
  const marked = (form: (typeof forms)[number]): Model =>
    model(
      table('t', {
        columns: [column('id', { type: 'integer' })],
        unsupportedForms: [
          { form: form.form, detail: form.detail, position: { offset: 0, line: 1, column: 1 } },
        ],
      }),
    );

  return {
    name: 'plan-render-refusal',
    baseline,
    target: baseline,
    planChecks: [
      {
        description: 'a clean plan carries no refusal step',
        failure: (steps) =>
          steps.some((step) => step.kind === 'refuse-unsupported-form')
            ? 'a clean plan must not refuse'
            : undefined,
      },
      ...forms.map((form): ScenePlanCheck => ({
        description: `${form.form} refuses in the plan and at render, changed and unchanged`,
        failure: (_steps, _plan, serverMajor, options) => {
          const target = marked(form);
          const added = plan(baseline, target);
          const unchanged = plan(target, target);
          for (const candidate of [added, unchanged]) {
            const step = candidate.steps[0];
            if (
              step?.kind !== 'refuse-unsupported-form' ||
              step.form !== form.form ||
              step.detail !== form.detail ||
              refusedTableName(step) !== 'public.t' ||
              step.position.line !== 1 ||
              step.position.column !== 1
            ) {
              return `${form.form}: bad refusal step: ${JSON.stringify(candidate.steps)}`;
            }
          }
          let refusal: string | undefined;
          try {
            renderSql(added, {
              ...options,
              baseline,
              targetModel: target,
              targetVersion: serverMajor,
            });
          } catch (error) {
            if (!(error instanceof RenderRefusalError)) throw error;
            refusal = error.message;
          }
          const expected = 'unsupported member on public.t cannot be planned or rendered';
          return refusal === expected ? undefined : `${form.form}: refusal: ${String(refusal)}`;
        },
      })),
    ],
    checks: [{ description: 'the probe table exists', sql: tableExists('t'), expected: 't|1' }],
  };
};

/**
 * The constraint-backed index comment parity scene: the model has no slot for a comment on a
 * primary-key or unique constraint's backing index, so both read paths must drop it and flag
 * it in the same grammar. Raw setup SQL creates two unmodeled tables on both databases. `cbi`
 * is declared with a primary key and a unique constraint, and both backing indexes are
 * commented — the generated names are PostgreSQL's conventional `cbi_pkey` and `cbi_b_key`,
 * so the flag exercises the primary-key and unique-constraint row paths. `cbu` is built the
 * `USING INDEX` way: a unique index is created and commented first, then consumed by a named
 * unique constraint, which PostgreSQL renames to the constraint's name (`cbu_a_idx` becomes
 * `cbu_a_key`); pg_dump carries the renamed index and its `COMMENT ON INDEX`, never the
 * `USING INDEX` clause, so this scene proves the catalog and the dump import agree on the
 * post-rename object name. `cbx` adds the exclusion-constraint leg: a gist exclusion constraint
 * whose backing index is commented, with no extension needed because the range `&&` operator
 * class is built in. Its backing index takes the constraint name, so the dump's
 * `COMMENT ON INDEX public.cbx_a_excl` and the catalog's `conindid` join name the same object.
 * The models stay empty, so the diagnostics are the whole claim; `matches-import` cannot be
 * used because the catalog now flags what the import flags, and the `flags` assertion pins the
 * exact diagnostic list instead. pg_dump emits a late `COMMENT ON INDEX` for every one of the
 * four, so both imports reach the same flag; the import checks sort before comparing, which
 * keeps the pin independent of the dump's statement order.
 */
const constraintBackedIndexCommentsScene = (): LiveScene => {
  /**
   * The dropped-comment diagnostics of one import, one `kind|code|object|message` line each,
   * sorted so the comparison pins the entries rather than the dump's statement order.
   */
  const droppedComments = (imported: ReadResult<Model, Diagnostic>): readonly string[] =>
    imported.diagnostics
      .filter((diagnostic) => diagnostic.message.startsWith('dropped comment from '))
      .map((diagnostic) =>
        diagnostic.kind === 'error'
          ? `${diagnostic.kind}|${diagnostic.code}|${diagnostic.message}`
          : `${diagnostic.kind}|${diagnostic.code}|${diagnostic.object}|${diagnostic.message}`,
      )
      .sort();

  const expectedDroppedComments = [
    'flag|unsupported-attribute|public.cbi_b_key|dropped comment from public.cbi_b_key',
    'flag|unsupported-attribute|public.cbi_pkey|dropped comment from public.cbi_pkey',
    'flag|unsupported-attribute|public.cbu_a_key|dropped comment from public.cbu_a_key',
    'flag|unsupported-attribute|public.cbx_a_excl|dropped comment from public.cbx_a_excl',
  ];

  /** One exact `pg_description` row for an index comment, as a one-line text fact. */
  const indexCommentCheck = (
    description: string,
    indexName: string,
    expected: string,
  ): SceneCheck => ({
    description,
    sql:
      `select description from pg_description where objoid = 'public.${indexName}'::regclass` +
      " and classoid = 'pg_class'::regclass and objsubid = 0",
    expected,
  });

  const storedCommentChecks = (subject: string): readonly SceneCheck[] => [
    indexCommentCheck(
      `the ${subject} stored the primary-key backing-index comment`,
      'cbi_pkey',
      'pk index comment',
    ),
    indexCommentCheck(
      `the ${subject} stored the unique backing-index comment`,
      'cbi_b_key',
      'unique index comment',
    ),
    indexCommentCheck(
      `the ${subject} stored the USING INDEX comment on the renamed backing index`,
      'cbu_a_key',
      'using index comment',
    ),
    indexCommentCheck(
      `the ${subject} stored the exclusion backing-index comment`,
      'cbx_a_excl',
      'exclusion index comment',
    ),
  ];

  return {
    name: 'constraint-backed-index-comments',
    setupSql: [
      'CREATE TABLE public.cbi (a integer PRIMARY KEY, b integer UNIQUE);',
      "COMMENT ON INDEX public.cbi_pkey IS 'pk index comment';",
      "COMMENT ON INDEX public.cbi_b_key IS 'unique index comment';",
      'CREATE TABLE public.cbu (a integer);',
      'CREATE UNIQUE INDEX cbu_a_idx ON public.cbu (a);',
      "COMMENT ON INDEX public.cbu_a_idx IS 'using index comment';",
      'ALTER TABLE public.cbu ADD CONSTRAINT cbu_a_key UNIQUE USING INDEX cbu_a_idx;',
      'CREATE TABLE public.cbx (a int4range, CONSTRAINT cbx_a_excl EXCLUDE USING gist (a WITH &&));',
      "COMMENT ON INDEX public.cbx_a_excl IS 'exclusion index comment';",
    ].join('\n'),
    baseline: model(),
    target: model(),
    baselineChecks: storedCommentChecks('baseline database'),
    targetChecks: storedCommentChecks('target database'),
    importChecks: [
      {
        description:
          'the import reports no error and drops exactly the four constraint-backed index comments',
        failure: (imported, source) => {
          const errors = imported.diagnostics
            .filter((diagnostic) => diagnostic.kind === 'error')
            .map((diagnostic) => diagnostic.message);
          if (errors.length > 0) {
            return `${source}: the import reported errors: ${errors.join('; ')}`;
          }
          const dropped = droppedComments(imported);
          return isDeepStrictEqual(dropped, expectedDroppedComments)
            ? undefined
            : `${source}: dropped comments: ${dropped.join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'both dumps drop the same constraint-backed index comments',
        failure: (applied, target) => {
          const left = droppedComments(applied);
          const right = droppedComments(target);
          return isDeepStrictEqual(left, right)
            ? undefined
            : `applied: ${left.join('; ')} — target: ${right.join('; ')}`;
        },
      },
    ],
    introspection: {
      assert: 'flags',
      expected: [
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: 'public.cbi_b_key',
          message: 'dropped comment from public.cbi_b_key',
        },
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: 'public.cbi_pkey',
          message: 'dropped comment from public.cbi_pkey',
        },
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: 'public.cbu_a_key',
          message: 'dropped comment from public.cbu_a_key',
        },
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: 'public.cbx_a_excl',
          message: 'dropped comment from public.cbx_a_excl',
        },
      ],
    },
  };
};

/**
 * The truncated-name round trip: a table whose unnamed index, unique constraint, check
 * constraint, and foreign key all generate names longer than PostgreSQL's 63-byte identifier
 * limit, plus an unnamed baseline index the target drops. The sizes are qualified so the
 * assembled long form and the balanced server form differ: these names are
 * `makeObjectName(table, column, label)`, which shrinks the longer of the two parts until the
 * whole fits, so each stored name keeps the full 25-byte table name and its label while
 * clipping the 35–40-byte column part — for example the index stores
 * `settlement_ledger_entries_originator_transaction_reference__idx`, not the parse-time clip
 * of the assembled `…_reference_number_idx`. The baseline check pins the server form of the
 * index the migration's synthesized drop must name (the pre-fix renderer named the assembled
 * form, which PostgreSQL clipped to a different name and refused to drop), the plan check pins
 * the rendered drop line, the catalog checks pin the four generated names, and the import
 * checks prove every dumped name canonicalizes back to unnamed.
 */
const truncatedNameRoundTripScene = (): LiveScene => {
  const members = table('clearing_members', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { columns: ['id'] },
  });
  const ledgerColumns = [
    column('superseded_originator_reference_value'),
    column('originator_transaction_reference_number'),
    column('beneficiary_account_iban_copy_identifier'),
    column('settlement_window_close_timestamp_marker', { type: 'integer' }),
    column('originating_bank_clearing_member_id', { type: 'bigint' }),
  ];
  const baselineLedger = table('settlement_ledger_entries', {
    columns: ledgerColumns,
    indexes: [{ unique: false, columns: ['superseded_originator_reference_value'] }],
  });
  const targetLedger = table('settlement_ledger_entries', {
    columns: ledgerColumns,
    indexes: [{ unique: false, columns: ['originator_transaction_reference_number'] }],
    uniqueConstraints: [{ columns: ['beneficiary_account_iban_copy_identifier'] }],
    checkConstraints: [{ expression: 'settlement_window_close_timestamp_marker > 0' }],
    foreignKeys: [
      foreignKey(['originating_bank_clearing_member_id'], identity('clearing_members'), {
        referencedColumns: ['id'],
      }),
    ],
  });

  return {
    name: 'truncated-name-round-trip',
    baseline: model(members, baselineLedger),
    target: model(members, targetLedger),
    baselineChecks: [
      {
        description:
          'the unnamed baseline index stores the balanced server name, not the assembled long form',
        sql: indexesOf('settlement_ledger_entries'),
        expected: 'settlement_ledger_entries_superseded_originator_reference_v_idx',
      },
      {
        description: 'the referenced table carries its conventional primary key',
        sql: constraintName('clearing_members', 'p'),
        expected: 'clearing_members_pkey',
      },
    ],
    planChecks: [
      {
        description: 'the plan drops the unnamed index and rebuilds the target shapes',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (
            kinds !==
            'drop-index,add-unique-constraint,add-check-constraint,create-index,add-foreign-key'
          ) {
            return `unexpected steps: ${kinds}`;
          }
          const drop = steps[0]!;
          if (drop.kind !== 'drop-index') return `first step: ${drop.kind}`;
          if (
            drop.index.name !== undefined ||
            joinIndexElements(drop.index.columns) !== 'superseded_originator_reference_value'
          ) {
            return `the drop does not name the unnamed superseded index`;
          }
          return undefined;
        },
      },
      {
        description: 'the rendered drop names the index server form, not the assembled long form',
        failure: (_steps, migration, serverMajor) => {
          const line =
            'DROP INDEX public.settlement_ledger_entries_superseded_originator_reference_v_idx;';
          return renderSql(migration, { targetVersion: serverMajor }).includes(line)
            ? undefined
            : `the rendered migration does not carry ${line}`;
        },
      },
    ],
    checks: [
      {
        description:
          'the drop applied; the target index and unique-constraint index names are the server forms',
        sql: indexesOf('settlement_ledger_entries'),
        expected:
          'settlement_ledger_entries_beneficiary_account_iban_copy_ide_key,' +
          'settlement_ledger_entries_originator_transaction_reference__idx',
      },
      {
        description: 'the unnamed unique constraint stores the balanced server name',
        sql: constraintNames('settlement_ledger_entries', 'u'),
        expected: 'settlement_ledger_entries_beneficiary_account_iban_copy_ide_key',
      },
      {
        description: 'the unnamed check constraint stores the balanced server name',
        sql: constraintNames('settlement_ledger_entries', 'c'),
        expected: 'settlement_ledger_entries_settlement_window_close_timesta_check',
      },
      {
        description: 'the unnamed foreign key stores the balanced server name',
        sql: constraintNames('settlement_ledger_entries', 'f'),
        expected: 'settlement_ledger_entries_originating_bank_clearing_member_fkey',
      },
    ],
    importChecks: [
      {
        description: 'both dumps canonicalize every truncated generated name back to unnamed',
        failure: (imported, source) => {
          const ledger = imported.model.tables.find(
            (candidate) => candidate.name === 'settlement_ledger_entries',
          );
          if (ledger === undefined) return 'settlement_ledger_entries is not imported';
          const namedIndexes = ledger.indexes.filter((index) => index.name !== undefined);
          if (namedIndexes.length > 0) {
            return `${source}: index names survived: ${namedIndexes
              .map((index) => index.name)
              .join(',')}`;
          }
          const indexColumns = ledger.indexes
            .map((index) => joinIndexElements(index.columns))
            .join('; ');
          if (indexColumns !== 'originator_transaction_reference_number') {
            return `${source}: indexes: ${indexColumns}`;
          }
          const namedUnique = ledger.uniqueConstraints.filter(
            (constraint) => constraint.name !== undefined,
          );
          if (namedUnique.length > 0) {
            return `${source}: unique names survived: ${namedUnique
              .map((constraint) => constraint.name)
              .join(',')}`;
          }
          const uniqueColumns = ledger.uniqueConstraints
            .map((constraint) => constraint.columns.join(','))
            .join('; ');
          if (uniqueColumns !== 'beneficiary_account_iban_copy_identifier') {
            return `${source}: unique constraints: ${uniqueColumns}`;
          }
          const namedChecks = ledger.checkConstraints.filter(
            (constraint) => constraint.name !== undefined,
          );
          if (namedChecks.length > 0) {
            return `${source}: check names survived: ${namedChecks
              .map((constraint) => constraint.name)
              .join(',')}`;
          }
          const checkExpressions = ledger.checkConstraints
            .map((constraint) => constraint.expression)
            .join('; ');
          if (
            ledger.checkConstraints.length !== 1 ||
            !checkExpressions.includes('settlement_window_close_timestamp_marker')
          ) {
            return `${source}: check constraints: ${checkExpressions}`;
          }
          const namedForeign = ledger.foreignKeys.filter(
            (constraint) => constraint.name !== undefined,
          );
          if (namedForeign.length > 0) {
            return `${source}: foreign-key names survived: ${namedForeign
              .map((constraint) => constraint.name)
              .join(',')}`;
          }
          const foreign = ledger.foreignKeys
            .map(
              (constraint) =>
                `${constraint.columns.join(',')}->${constraint.referencedColumns.join(',')}`,
            )
            .join('; ');
          return foreign === 'originating_bank_clearing_member_id->id'
            ? undefined
            : `${source}: foreign keys: ${foreign}`;
        },
      },
    ],
  };
};

/**
 * The unnamed-foreign-key round trip: a target adding a foreign key that omits its
 * `referencedColumns` list, so the migration renders `REFERENCES category` and PostgreSQL
 * resolves it to the referenced table's primary key. The plan check pins that the step payload
 * keeps the omission; the catalog checks pin the resolution to the primary key; and the import
 * check proves the dump's explicit `(id)` list — a dump always states it — diffs empty against
 * the omitting model, which a deep-equality assertion could not: the imported foreign key
 * carries the explicit list by construction.
 */
const unnamedFkRoundTripScene = (): LiveScene => {
  const category = table('category', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('name')],
    primaryKey: { columns: ['id'] },
  });
  const productColumns = [
    column('id', { type: 'bigint', notNull: true }),
    column('category_id', { type: 'bigint' }),
  ];
  const targetModel = model(
    category,
    table('product', {
      columns: productColumns,
      primaryKey: { columns: ['id'] },
      foreignKeys: [foreignKey(['category_id'], identity('category'))],
    }),
  );

  return {
    name: 'unnamed-fk-round-trip',
    baseline: model(
      category,
      table('product', { columns: productColumns, primaryKey: { columns: ['id'] } }),
    ),
    target: targetModel,
    baselineChecks: [
      {
        description: 'the baseline product carries no foreign key',
        sql: constraintCount('product_category_id_fkey', 'f'),
        expected: '0',
      },
      {
        description: 'the primary key the added foreign key resolves to',
        sql: constraintNames('category', 'p'),
        expected: 'category_pkey',
      },
    ],
    planChecks: [
      {
        description: 'the added foreign key keeps its omitted referenced columns in the step',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'add-foreign-key') return `unexpected steps: ${kinds}`;
          const step = steps[0]!;
          if (step.kind !== 'add-foreign-key') return `step kind: ${step.kind}`;
          const referenced = step.foreignKey.referencedColumns.join(',');
          return referenced === ''
            ? undefined
            : `the step resolved the referenced columns: ${referenced}`;
        },
      },
    ],
    checks: [
      {
        description: 'the unnamed foreign key resolves to the category primary key',
        sql: constraintDef('product_category_id_fkey'),
        expected: 'FOREIGN KEY (category_id) REFERENCES category(id)',
      },
      {
        description: 'the foreign key references exactly the primary-key columns',
        sql:
          'select confkey = (select primary_key.conkey from pg_constraint primary_key' +
          ' where primary_key.conrelid = foreign_key.confrelid and primary_key.contype = ' +
          "'p') from pg_constraint foreign_key where foreign_key.conname = " +
          "'product_category_id_fkey'",
        expected: 't',
      },
    ],
    importChecks: [
      {
        description:
          "the dump's explicit referenced list equals the omitting model, so the diff is empty",
        failure: (imported, source) => {
          const product = imported.model.tables.find((candidate) => candidate.name === 'product');
          if (product === undefined) return 'product is not imported';
          if (product.foreignKeys.length !== 1) {
            return `${source}: foreign keys: ${product.foreignKeys.length}`;
          }
          const foreign = product.foreignKeys[0]!;
          if (foreign.name !== undefined) {
            return `${source}: the imported foreign key is named ${foreign.name}`;
          }
          const referenced = foreign.referencedColumns.join(',');
          if (referenced !== 'id') {
            return `${source}: the dump's referenced list is ${JSON.stringify(referenced)}`;
          }
          const changes = diff(targetModel, imported.model);
          return changes.length === 0
            ? undefined
            : `${source}: the imported model diffs as ${changes
                .map((change) => change.kind)
                .join(',')}`;
        },
      },
    ],
  };
};

/**
 * The view round trip: a view redefined in place, a materialized view rewritten, a view removed,
 * two views added (one with a local check option), and a view changed from plain to
 * materialized. The tables are identical on both sides, so every step in the plan is a view
 * step. The target model additionally carries a unique index on the rewritten materialized
 * view, so the migration creates it with the matview as its owner and both dumps import it;
 * the import pin asserts the index is present and that no `table not imported` skip remains.
 * Neither dump pins `pg_get_viewdef` text: the anchor checks only ask that the server's own
 * deparse mentions the column and table the definition names, and the cross-import check
 * compares the two server-derived imports to each other.
 */
const viewRoundTripScene = (): LiveScene => {
  const accounts = table('accounts', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('name', { notNull: true }),
      column('active', { type: 'boolean', notNull: true }),
      column('balance', { type: 'integer', notNull: true }),
      column('team_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'accounts_pkey', columns: ['id'] },
  });

  const baseline: Model = {
    tables: [accounts],
    sequences: [],
    views: [
      view('account_totals', {
        materialized: true,
        definition: 'SELECT id, name, balance FROM accounts WHERE active',
      }),
      view('active_accounts', { definition: 'SELECT id, name FROM accounts WHERE active' }),
      view('obsolete_accounts', { definition: 'SELECT id FROM accounts WHERE NOT active' }),
      view('promote_me', { definition: 'SELECT id FROM accounts WHERE active' }),
    ],
    extensions: [],
  };
  const target: Model = {
    tables: [accounts],
    sequences: [],
    views: [
      view('account_totals', {
        materialized: true,
        definition: 'SELECT id, name, balance FROM accounts WHERE active AND balance >= 0',
        indexes: [{ name: 'account_totals_id_idx', unique: true, columns: ['id'] }],
      }),
      view('active_accounts', {
        definition: 'SELECT id, name, balance FROM accounts WHERE active AND balance > 0',
      }),
      view('positive_accounts', {
        definition: 'SELECT id, name FROM accounts WHERE balance > 0',
        checkOption: 'local',
      }),
      view('promote_me', {
        materialized: true,
        definition: 'SELECT id FROM accounts WHERE balance > 0',
      }),
      view('recent_accounts', {
        definition: 'SELECT id FROM accounts WHERE active AND balance >= 0',
      }),
    ],
    extensions: [],
  };

  /** The five target views and the `materialized` flag each must import with. */
  const expectedViews = [
    ['account_totals', true],
    ['active_accounts', false],
    ['positive_accounts', false],
    ['promote_me', true],
    ['recent_accounts', false],
  ] as const;

  /** One view by identity in an imported model, or `undefined`. */
  const findView = (imported: ReadResult<Model, Diagnostic>, name: string): View | undefined =>
    imported.model.views.find(
      (candidate) => candidate.schema === 'public' && candidate.name === name,
    );

  return {
    name: 'view-round-trip',
    baseline,
    target,
    baselineChecks: [
      {
        description: 'the baseline account_totals is a materialized view',
        sql: relKindOf('account_totals'),
        expected: 'm',
      },
      {
        description: 'the baseline promote_me is a plain view',
        sql: relKindOf('promote_me'),
        expected: 'v',
      },
      {
        description: 'the baseline account_totals is unpopulated',
        sql: relIsPopulated('account_totals'),
        expected: 'f',
      },
    ],
    checks: [
      {
        description: 'the applied account_totals is a materialized view',
        sql: relKindOf('account_totals'),
        expected: 'm',
      },
      {
        description: 'the applied active_accounts is a plain view',
        sql: relKindOf('active_accounts'),
        expected: 'v',
      },
      {
        description: 'the applied positive_accounts is a plain view',
        sql: relKindOf('positive_accounts'),
        expected: 'v',
      },
      {
        description: 'the applied promote_me is a materialized view',
        sql: relKindOf('promote_me'),
        expected: 'm',
      },
      {
        description: 'the applied recent_accounts is a plain view',
        sql: relKindOf('recent_accounts'),
        expected: 'v',
      },
      {
        description: 'the applied account_totals is unpopulated',
        sql: relIsPopulated('account_totals'),
        expected: 'f',
      },
      {
        description: 'the applied promote_me is unpopulated',
        sql: relIsPopulated('promote_me'),
        expected: 'f',
      },
      {
        description: 'the applied database dropped obsolete_accounts',
        sql: relationExists('obsolete_accounts'),
        expected: 'f',
      },
      {
        description: 'the applied active_accounts definition reads balance',
        sql: viewDefinitionContains('active_accounts', 'balance'),
        expected: 't',
      },
      {
        description: 'the applied positive_accounts definition reads accounts',
        sql: viewDefinitionContains('positive_accounts', 'accounts'),
        expected: 't',
      },
    ],
    importChecks: [
      {
        description: 'the five target views import with the expected kinds and check option',
        failure: (imported, source) => {
          for (const [name, materialized] of expectedViews) {
            const found = findView(imported, name);
            if (found === undefined) return `${source}: ${name} is not imported`;
            if (found.materialized !== materialized) {
              return `${source}: ${name}.materialized is ${found.materialized}, expected ${materialized}`;
            }
            if (found.definition.trim() === '') {
              return `${source}: ${name} imported an empty definition`;
            }
          }
          const positive = findView(imported, 'positive_accounts');
          if (positive?.checkOption !== 'local') {
            return `${source}: positive_accounts.checkOption is ${String(positive?.checkOption)}, expected local`;
          }
          return undefined;
        },
      },
      {
        description: 'the server deparse carries the authored columns and tables',
        failure: (imported, source) => {
          const active = findView(imported, 'active_accounts');
          if (active === undefined) return `${source}: active_accounts is not imported`;
          if (!active.definition.includes('balance')) {
            return `${source}: active_accounts.definition does not mention balance: ${JSON.stringify(active.definition)}`;
          }
          if (!active.definition.includes('accounts')) {
            return `${source}: active_accounts.definition does not mention accounts: ${JSON.stringify(active.definition)}`;
          }
          const positive = findView(imported, 'positive_accounts');
          if (positive === undefined) return `${source}: positive_accounts is not imported`;
          if (!positive.definition.includes('accounts')) {
            return `${source}: positive_accounts.definition does not mention accounts: ${JSON.stringify(positive.definition)}`;
          }
          return undefined;
        },
      },
      {
        description: 'both dumps import the matview index with no table-not-imported skip',
        failure: (imported, source) => {
          const totals = findView(imported, 'account_totals');
          if (totals === undefined) return `${source}: account_totals is not imported`;
          const indexes = totals.indexes ?? [];
          if (indexes.length !== 1) {
            return `${source}: account_totals imported ${indexes.length} indexes, expected 1`;
          }
          const [index] = indexes;
          if (index?.name !== undefined) {
            return `${source}: the generated index name survived as ${String(index.name)}`;
          }
          if (index?.unique !== true || joinIndexElements(index.columns) !== 'id') {
            return `${source}: the imported index is ${JSON.stringify(index)}`;
          }
          const skips = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'skip' &&
              (diagnostic.message.includes('table not imported') ||
                diagnostic.message.includes('account_totals_id_idx')),
          );
          return skips.length === 0
            ? undefined
            : `${source}: unexpected index skips: ${skips
                .map((diagnostic) => diagnostic.message)
                .join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports are the same server-derived model',
        failure: (applied, expected) =>
          isDeepStrictEqual(applied.model, expected.model)
            ? undefined
            : `the server-derived imports differ:\n${JSON.stringify(
                {
                  changes: diff(applied.model, expected.model),
                  applied: applied.model,
                  target: expected.model,
                },
                null,
                2,
              )}`,
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * The materialized-view index round trip: a definition rewrite that drops the old matview's
 * indexes and re-creates all four target indexes — named plain, named unique, unnamed
 * (canonicalized back from its server-generated name), and concurrent — on the owning matview.
 * A second, distinctly named matview carries an index and is removed by the migration, so the
 * post-migration `pg_indexes` read proves the index disappeared with its view under RESTRICT
 * without confusing it with the rewrite target. Both dumps describe a database that ends in the
 * target state, so `importChecks` pin the exact imported index inventory on each side and
 * `crossImportChecks` compare the two server-derived imports rather than a catalog read, which still reports `view.columns` and `view.dependsOn` facts the scene declines to claim parity on.
 */
const matviewIndexRoundTripScene = (): LiveScene => {
  const baseline: Model = {
    tables: [],
    sequences: [],
    views: [
      view('mv_round_trip', {
        materialized: true,
        definition: "SELECT 1 AS id, 'a'::text AS label",
        indexes: [
          { name: 'mv_rt_old_plain', unique: false, columns: ['id'] },
          { name: 'mv_rt_old_unique', unique: true, columns: ['label'] },
        ],
      }),
      view('mv_drop_probe', {
        materialized: true,
        definition: 'SELECT 3 AS id',
        indexes: [{ name: 'mv_drop_probe_idx', unique: false, columns: ['id'] }],
      }),
    ],
    extensions: [],
  };
  const target: Model = {
    tables: [],
    sequences: [],
    views: [
      view('mv_round_trip', {
        materialized: true,
        definition: "SELECT 2 AS id, 'b'::text AS label",
        indexes: [
          { name: 'mv_rt_plain', unique: false, columns: ['id'] },
          { name: 'mv_rt_unique', unique: true, columns: ['label'] },
          { unique: false, columns: ['id', 'label'] },
          { name: 'mv_rt_concurrent', unique: false, columns: ['label'], concurrently: true },
        ],
      }),
    ],
    extensions: [],
  };

  /** The index inventory both dumps import, in the importer's name-first sort order. */
  const importedIndexes: readonly Index[] = [
    { unique: false, columns: ['id', 'label'] },
    { name: 'mv_rt_concurrent', unique: false, columns: ['label'] },
    { name: 'mv_rt_plain', unique: false, columns: ['id'] },
    { name: 'mv_rt_unique', unique: true, columns: ['label'] },
  ];
  const roundTripIn = (imported: ReadResult<Model, Diagnostic>): View | undefined =>
    imported.model.views.find(
      (candidate) => candidate.schema === 'public' && candidate.name === 'mv_round_trip',
    );
  const indexesIn = (imported: ReadResult<Model, Diagnostic>): readonly Index[] | undefined =>
    roundTripIn(imported)?.indexes;
  const describeIndexes = (indexes: readonly Index[] | undefined): string =>
    JSON.stringify(
      indexes?.map((index) => ({
        name: index.name ?? '<unnamed>',
        unique: index.unique,
        columns: index.columns,
      })) ?? '<missing>',
    );

  return {
    name: 'matview-index-round-trip',
    baseline,
    target,
    baselineChecks: [
      {
        description: 'the baseline rewrite target is a materialized view',
        sql: relKindOf('mv_round_trip'),
        expected: 'm',
      },
      {
        description: 'the separately named auto-drop probe is a materialized view',
        sql: relKindOf('mv_drop_probe'),
        expected: 'm',
      },
      {
        description: 'the auto-drop probe carries its index before the migration',
        sql: indexesOf('mv_drop_probe'),
        expected: 'mv_drop_probe_idx',
      },
    ],
    targetChecks: [
      {
        description: 'the target rebuild is a materialized view',
        sql: relKindOf('mv_round_trip'),
        expected: 'm',
      },
      {
        description: 'the target build carries all four matview indexes',
        sql: indexesOf('mv_round_trip'),
        expected: 'mv_round_trip_id_label_idx,mv_rt_concurrent,mv_rt_plain,mv_rt_unique',
      },
      {
        description: 'the target build has no auto-drop probe',
        sql: relationExists('mv_drop_probe'),
        expected: 'f',
      },
    ],
    planChecks: [
      {
        description:
          'the rewrite drops the old indexes, then creates all four target indexes on the matview',
        failure: (steps, migration) => {
          const kinds = steps.map((step) => step.kind).join(',');
          const expectedKinds =
            'drop-index,drop-index,drop-view,drop-view,create-view,' +
            'create-index,create-index,create-index,create-index-concurrently';
          if (kinds !== expectedKinds) return `unexpected steps: ${kinds}`;
          const owner = {
            kind: 'materialized-view',
            view: { schema: 'public', name: 'mv_round_trip' },
          };
          for (const [position, step] of steps.entries()) {
            if (!('owner' in step)) continue;
            if (!isDeepStrictEqual(step.owner, owner)) {
              return `step ${position + 1} owner: ${JSON.stringify(step.owner)}`;
            }
          }
          const groups = migration.groups
            .map(
              (group) =>
                `${group.transactional ? 'wrapped' : 'standalone'}[${group.start},${group.end})`,
            )
            .join(' ');
          return groups === 'wrapped[0,8) standalone[8,9)'
            ? undefined
            : `unexpected groups: ${groups}`;
        },
      },
    ],
    checks: [
      {
        description: 'the migrated rewrite target is still a materialized view',
        sql: relKindOf('mv_round_trip'),
        expected: 'm',
      },
      {
        description: 'the migrated matview carries all four target indexes',
        sql: indexesOf('mv_round_trip'),
        expected: 'mv_round_trip_id_label_idx,mv_rt_concurrent,mv_rt_plain,mv_rt_unique',
      },
      {
        description: 'the named target index is unique',
        sql: indexIsUnique('mv_rt_unique'),
        expected: 't',
      },
      {
        description: 'the concurrent matview index applied as a valid index',
        sql: indexIsValid('mv_rt_concurrent'),
        expected: 't',
      },
      {
        description: 'dropping the probe matview auto-dropped every index row',
        sql: indexesOf('mv_drop_probe'),
        expected: '',
      },
      {
        description: 'the probe matview itself is gone',
        sql: relationExists('mv_drop_probe'),
        expected: 'f',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import all four matview indexes, unnamed one canonicalized',
        failure: (imported, source) => {
          const indexes = indexesIn(imported);
          if (!isDeepStrictEqual(indexes, importedIndexes)) {
            return `${source}: indexes: ${describeIndexes(indexes)}`;
          }
          const probe = imported.model.views.find(
            (candidate) => candidate.name === 'mv_drop_probe',
          );
          if (probe !== undefined) return `${source}: the removed probe matview was imported`;
          const skips = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'skip' &&
              (diagnostic.message.includes('table not imported') ||
                diagnostic.message.includes('indexes are not supported')),
          );
          return skips.length === 0
            ? undefined
            : `${source}: index skips: ${skips.map((item) => item.message).join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports carry the same genuinely imported indexes',
        failure: (applied, expected) => {
          const appliedIndexes = indexesIn(applied);
          const targetIndexes = indexesIn(expected);
          if (!isDeepStrictEqual(appliedIndexes, importedIndexes)) {
            return `applied: indexes: ${describeIndexes(appliedIndexes)}`;
          }
          if (!isDeepStrictEqual(targetIndexes, importedIndexes)) {
            return `target: indexes: ${describeIndexes(targetIndexes)}`;
          }
          return isDeepStrictEqual(appliedIndexes, targetIndexes)
            ? undefined
            : `the two imports disagree: ${describeIndexes(appliedIndexes)} vs ${describeIndexes(targetIndexes)}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * The materialized-view index comment round trip: both models are empty; `setupSql` creates the
 * matview, the server-synthesized-named index, and its comment on both databases. The dump
 * import resolves the comment by stored name and then canonicalizes the synthesized name back
 * to unnamed while preserving the comment; `matches-import` compares catalog introspection to
 * the applied dump's import with the view ignores. Red before the #356 fix (the import dropped
 * the comment with a flag). `pg_dump` always emits explicit index names, so the
 * synthesized-lookup branch itself is unit-tested only.
 */
const matviewIndexCommentRoundTripScene = (): LiveScene => {
  const setupSql = [
    'CREATE MATERIALIZED VIEW public.mv_comment AS SELECT 1 AS id WITH NO DATA;',
    'CREATE INDEX mv_comment_id_idx ON public.mv_comment (id);',
    "COMMENT ON INDEX public.mv_comment_id_idx IS 'matview index comment';",
  ].join('\n');
  const expectedIndexes: readonly Index[] = [
    { unique: false, columns: ['id'], comment: 'matview index comment' },
  ];
  const matviewChecks = (subject: string): readonly SceneCheck[] => [
    {
      description: `the ${subject} holds the commented materialized view`,
      sql: relationExists('mv_comment'),
      expected: 't',
    },
    {
      description: `the ${subject} holds the matview index`,
      sql: indexesOf('mv_comment'),
      expected: 'mv_comment_id_idx',
    },
    {
      description: `the ${subject} stored the matview index comment`,
      sql: "select coalesce(pg_catalog.obj_description('public.mv_comment_id_idx'::regclass, 'pg_class'), '')",
      expected: 'matview index comment',
    },
  ];

  return {
    name: 'matview-index-comment-round-trip',
    baseline: model(),
    target: model(),
    setupSql,
    baselineChecks: matviewChecks('baseline database'),
    checks: matviewChecks('migrated database'),
    importChecks: [
      {
        description:
          'both imports carry the single materialized view with its index comment and no related diagnostic',
        failure: (imported, source) => {
          const views = imported.model.views;
          if (
            views.length !== 1 ||
            views[0]?.name !== 'mv_comment' ||
            views[0]?.materialized !== true
          ) {
            return `${source}: imported views ${JSON.stringify(
              views.map((view) => ({ name: view.name, materialized: view.materialized })),
            )}`;
          }
          if (!isDeepStrictEqual(views[0].indexes, expectedIndexes)) {
            return `${source}: indexes ${JSON.stringify(views[0].indexes)}`;
          }
          const offending = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'error' ||
              diagnostic.message.includes('mv_comment') ||
              diagnostic.message.startsWith('dropped comment'),
          );
          return offending.length === 0
            ? undefined
            : `${source}: diagnostics: ${offending
                .map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`)
                .join('; ')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/** The catalog text of a relation comment: a table, sequence, view, matview, or index. */
const relationComment = (name: string, schema = 'public'): string =>
  `select obj_description('${schema}.${name}'::regclass)`;

/** The catalog text of a column's comment. */
const columnComment = (tableName: string, columnName: string, schema = 'public'): string =>
  `select col_description('${schema}.${tableName}'::regclass, ` +
  `(select attnum from pg_attribute where attrelid = '${schema}.${tableName}'::regclass` +
  ` and attname = '${columnName}' and not attisdropped))`;

/** The catalog text of a table constraint's comment. */
const constraintComment = (tableName: string, constraintName: string, schema = 'public'): string =>
  `select obj_description(oid, 'pg_constraint') from pg_constraint` +
  ` where conrelid = '${schema}.${tableName}'::regclass and conname = '${constraintName}'`;

/** One catalog fact about a comment: the stored text, or the empty string when absent. */
const commentCheck = (description: string, sql: string, text: string | undefined): SceneCheck => ({
  description,
  sql,
  expected: text ?? '',
});

/** The install schema of the extension named `name`, via `extnamespace` joined to `pg_namespace`. */
const extensionSchema = (name: string): string =>
  `select namespace.nspname from pg_extension extension_row` +
  ' join pg_namespace namespace on namespace.oid = extension_row.extnamespace' +
  ` where extension_row.extname = '${name}'`;

/** The catalog text of the extension named `name`. */
const extensionComment = (name: string): string =>
  `select obj_description(oid, 'pg_extension') from pg_extension where extname = '${name}'`;

/** How many extensions named `name` are installed: `0` or `1`, pinned as one text fact. */
const extensionCount = (name: string): string =>
  `select count(*) from pg_extension where extname = '${name}'`;

/**
 * Every modeled entity's comment, keyed by a server-independent identity. Names are excluded
 * from constraint and index identities because the import canonicalizes a conventional server
 * name back to unnamed whether the source stated it or not, and a check constraint is keyed by
 * its table because its expression is the server's deparse of the authored text (this scene has
 * at most one check constraint per table). The label is the relation, member, structure, or
 * extension the comment belongs to, so a mismatch names the object and both texts. Values are
 * JSON-quoted, and `absent` (never a JSON-quoted text) means the entity states no comment.
 *
 * Identity-sequence and view-column entries are added only when the comment is defined. Existing
 * comment scenes hand-build target views with no `columns`, while their dump imports model the
 * output-column names, so unconditional entries would report every present column as absent on
 * one side; emitting only stated comments still surfaces a lost, added, or invented comment by
 * key or value and leaves uncommented identities and view columns unchanged.
 */
function commentInventory(model: Model): ReadonlyMap<string, string> {
  const inventory = new Map<string, string>();
  const add = (kind: string, identity: readonly unknown[], comment: string | undefined): void => {
    inventory.set(
      `${kind} ${JSON.stringify(identity)}`,
      comment === undefined ? 'absent' : JSON.stringify(comment),
    );
  };

  for (const table of model.tables) {
    const relation = [table.schema, table.name];
    add('table', relation, table.comment);
    for (const column of table.columns) {
      add('column', [...relation, column.name], column.comment);
      if (column.identity?.comment !== undefined) {
        add('identity-sequence', [...relation, column.name], column.identity.comment);
      }
    }
    if (table.primaryKey !== undefined) {
      add('primary-key', relation, table.primaryKey.comment);
    }
    for (const uniqueConstraint of table.uniqueConstraints) {
      add(
        'unique-constraint',
        [...relation, { columns: uniqueConstraint.columns }],
        uniqueConstraint.comment,
      );
    }
    for (const checkConstraint of table.checkConstraints) {
      add('check-constraint', relation, checkConstraint.comment);
    }
    for (const foreignKey of table.foreignKeys) {
      add(
        'foreign-key',
        [
          ...relation,
          {
            columns: foreignKey.columns,
            referencedTable: [foreignKey.referencedTable.schema, foreignKey.referencedTable.name],
            referencedColumns: foreignKey.referencedColumns,
          },
        ],
        foreignKey.comment,
      );
    }
    for (const index of table.indexes) {
      add('index', [...relation, { unique: index.unique, columns: index.columns }], index.comment);
    }
  }

  for (const sequence of model.sequences) {
    add('sequence', [sequence.schema, sequence.name], sequence.comment);
  }
  for (const view of model.views) {
    add('view', [view.schema, view.name, view.materialized], view.comment);
    for (const column of view.columns ?? []) {
      if (column.comment !== undefined) {
        add('view-column', [view.schema, view.name, column.name], column.comment);
      }
    }
  }
  for (const extension of model.extensions) {
    add('extension', [extension.name], extension.comment);
  }
  return inventory;
}

/**
 * Every extension's install schema and comment, keyed by name: the server-derived inventory
 * the extension scene compares, so a lost move and a lost comment are both named. Values are
 * JSON so `null` means no comment and never an empty text.
 */
function extensionInventory(model: Model): ReadonlyMap<string, string> {
  return new Map(
    model.extensions.map((extension) => [
      extension.name,
      JSON.stringify({ schema: extension.schema, comment: extension.comment ?? null }),
    ]),
  );
}

/** The differing entries of two comment inventories, in key order, as failure lines. */
function commentInventoryDifferences(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
  leftLabel: string,
  rightLabel: string,
): string[] {
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
  const differences: string[] = [];
  for (const key of keys) {
    const leftValue = left.get(key) ?? '<entity absent>';
    const rightValue = right.get(key) ?? '<entity absent>';
    if (leftValue !== rightValue) {
      differences.push(`${key}: ${leftLabel} ${leftValue}, ${rightLabel} ${rightValue}`);
    }
  }
  return differences;
}

/**
 * The comment-introspection scene: the first scene that asks the catalog read to return a
 * comment-carrying model. Baseline and target hold the same table, standalone sequence, two
 * plain views, and one materialized view; only comments move — the table's
 * special-character comment changes, one column comment changes, another is added, the
 * sequence comment changes, one view comment changes, the check-option view's comment is
 * removed, and the materialized view's comment changes. The plan check proves that a
 * comment-only change emits comment steps and no structural work, so the matview and views are
 * never rebuilt. `matches-import` then compares the catalog read with the applied dump's
 * import, so a comment the read drops, invents, or attaches to the wrong entity fails by name.
 *
 * `account_summary` is created `WITH NO DATA` on both sides, as the renderer always does. The
 * check-option view is a single-table SELECT because PostgreSQL only accepts a check option on
 * an auto-updatable view, and its `check_option=local` reloption is pinned directly, giving the
 * read's reloption decode live evidence.
 */
const commentIntrospectionScene = (): LiveScene => {
  const specialBaseline = "owner's \\ draft\nline one — naïve ☃";
  const specialTarget = "owner's \\ revised draft\nline two — naïve ☃ ✓";

  const baseline: Model = {
    tables: [
      table('accounts', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('email', { notNull: true, comment: 'contact email, baseline' }),
          column('balance', { type: 'integer' }),
          column('active', { type: 'boolean', notNull: true }),
        ],
        comment: specialBaseline,
      }),
    ],
    sequences: [sequence('audit_seq', { comment: 'audit sequence, baseline' })],
    views: [
      view('account_summary', {
        materialized: true,
        definition: 'SELECT count(*) AS total FROM accounts',
        comment: 'summary, baseline',
      }),
      view('active_accounts', {
        definition: 'SELECT id, email FROM accounts WHERE active',
        comment: 'active accounts, baseline',
      }),
      view('positive_accounts', {
        definition: 'SELECT id, balance FROM accounts WHERE balance > 0',
        checkOption: 'local',
        comment: 'positive accounts, baseline',
      }),
    ],
    extensions: [],
  };

  const target: Model = {
    tables: [
      table('accounts', {
        columns: [
          column('id', {
            type: 'integer',
            notNull: true,
            comment: 'identifier, added in target',
          }),
          column('email', { notNull: true, comment: 'contact email, target' }),
          column('balance', { type: 'integer' }),
          column('active', { type: 'boolean', notNull: true }),
        ],
        comment: specialTarget,
      }),
    ],
    sequences: [sequence('audit_seq', { comment: 'audit sequence, target' })],
    views: [
      view('account_summary', {
        materialized: true,
        definition: 'SELECT count(*) AS total FROM accounts',
        comment: 'summary, target',
      }),
      view('active_accounts', {
        definition: 'SELECT id, email FROM accounts WHERE active',
        comment: 'active accounts, target',
      }),
      view('positive_accounts', {
        definition: 'SELECT id, balance FROM accounts WHERE balance > 0',
        checkOption: 'local',
      }),
    ],
    extensions: [],
  };

  return {
    name: 'comment-introspection',
    baseline,
    target,
    baselineChecks: [
      commentCheck(
        'the baseline stored the special-character accounts table comment exactly',
        relationComment('accounts'),
        specialBaseline,
      ),
      commentCheck(
        'the baseline accounts.email comment',
        columnComment('accounts', 'email'),
        'contact email, baseline',
      ),
      commentCheck(
        'the baseline accounts.id carries no comment',
        columnComment('accounts', 'id'),
        undefined,
      ),
      commentCheck(
        'the baseline standalone sequence comment',
        relationComment('audit_seq'),
        'audit sequence, baseline',
      ),
      commentCheck(
        'the baseline plain-view comment',
        relationComment('active_accounts'),
        'active accounts, baseline',
      ),
      commentCheck(
        'the baseline check-option view comment',
        relationComment('positive_accounts'),
        'positive accounts, baseline',
      ),
      commentCheck(
        'the baseline materialized-view comment',
        relationComment('account_summary'),
        'summary, baseline',
      ),
      {
        description: 'the baseline check-option view stores check_option=local',
        sql: relOptionsOf('positive_accounts'),
        expected: 'check_option=local',
      },
    ],
    planChecks: [
      {
        description: 'a comment-only change plans comment steps and no structural work',
        failure: (steps) => {
          const structural = steps.filter((step) => step.kind !== 'comment');
          if (structural.length > 0) {
            return `non-comment steps: ${structural.map((step) => step.kind).join(', ')}`;
          }
          return steps.length === 7
            ? undefined
            : `comment steps: ${steps.length}, expected 7 (${steps
                .map((step) => step.kind)
                .join(', ')})`;
        },
      },
    ],
    checks: [
      commentCheck(
        'the migrated database stored the changed special-character table comment exactly',
        relationComment('accounts'),
        specialTarget,
      ),
      commentCheck(
        'the migrated database changed the accounts.email comment',
        columnComment('accounts', 'email'),
        'contact email, target',
      ),
      commentCheck(
        'the migrated database added the accounts.id comment',
        columnComment('accounts', 'id'),
        'identifier, added in target',
      ),
      commentCheck(
        'the migrated database changed the standalone sequence comment',
        relationComment('audit_seq'),
        'audit sequence, target',
      ),
      commentCheck(
        'the migrated database changed the plain-view comment',
        relationComment('active_accounts'),
        'active accounts, target',
      ),
      commentCheck(
        'the migrated database cleared the check-option view comment',
        relationComment('positive_accounts'),
        undefined,
      ),
      commentCheck(
        'the migrated database changed the materialized-view comment',
        relationComment('account_summary'),
        'summary, target',
      ),
      {
        description: 'the migrated check-option view still stores check_option=local',
        sql: relOptionsOf('positive_accounts'),
        expected: 'check_option=local',
      },
    ],
    importChecks: [
      {
        description: 'both imports carry every target comment, keyed by entity identity',
        failure: (imported) => {
          const differences = commentInventoryDifferences(
            commentInventory(imported.model),
            commentInventory(target),
            'imported',
            'target',
          );
          return differences.length === 0
            ? undefined
            : `the imported comments differ from the target model:\n${differences.join('\n')}`;
        },
      },
      {
        description: 'the import names no dropped comment',
        failure: (imported, source) => {
          const dropped = imported.diagnostics.filter((diagnostic) =>
            diagnostic.message.startsWith('dropped comment'),
          );
          return dropped.length === 0
            ? undefined
            : `${source}: dropped comments: ${dropped
                .map((diagnostic) => diagnostic.message)
                .join('; ')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/** One comment the plan must re-assert after a recreate. */
interface ReassertedComment {
  readonly label: string;
  readonly text: string;
  readonly matches: (target: CommentTarget) => boolean;
}

/**
 * The comment round trip: every modeled family carries a comment through baseline, migration,
 * target build, and both dumps, with additions, changes, and removals. The scene covers the
 * table (a special-character comment with a quote, backslash, newline, and unicode, changed),
 * column (changed, removed, and added), sequence (changed and removed), plain view (added,
 * changed, and removed), and materialized view (removed, plus an unchanged comment re-asserted
 * through a definition rewrite); every constraint kind (a primary-key comment re-asserted
 * through a rename, a named unique comment removed, an unnamed conventional-name unique comment
 * changed, a check comment re-asserted through an expression change, and a foreign-key comment
 * re-asserted through the dependent foreign key a referenced primary-key change drops and
 * re-adds); and indexes (an unchanged named comment re-asserted through a key change, a removed
 * named comment, and an unnamed conventional-name comment changed).
 *
 * The target and migrated databases carry catalog assertions that the server stored exactly the
 * intended text, including the special-character comment on both sides; the import checks
 * compare every entity's imported comment, keyed by its model identity, against the target model,
 * so a dump-import loss fails by object and text. The cross-import check then compares the two
 * server-derived imports — structure through `diff`, comments through the inventory — so a
 * comment mismatch fails by entity with both texts. It also declares `matches-import`: slice 2
 * (#146 follow-up) completed the catalog's constraint and index comment reads, so the catalog
 * read must return the whole comment-carrying model the applied dump imports.
 */
const commentRoundTripScene = (): LiveScene => {
  const specialBaseline = "Owner's \\ draft\nline one — naïve ☃";
  const specialTarget = "Owner's \\ revised draft\nline two — naïve ☃ ✓";
  const specialBody = "body 'quoted' \\ slash\nsecond line → naïve ✓";
  const pkComment = 'accounts primary key (unchanged through the rename)';
  const emailIndexComment = 'email lookup (unchanged through a recreate)';
  const checkComment = 'balance stays within range';
  const foreignKeyComment = 'orders point at one account';
  const summaryComment = 'account summary comment across a rewrite';

  const baseline = {
    tables: [
      table('accounts', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('tenant', { notNull: true }),
          column('email', { notNull: true, comment: 'contact email, baseline' }),
          column('balance', { type: 'integer', notNull: true }),
          column('nickname', { comment: 'nickname, removed in target' }),
          column('code', { notNull: true }),
          column('status', { notNull: true }),
        ],
        comment: specialBaseline,
        primaryKey: { name: 'accounts_pkey', columns: ['id'], comment: pkComment },
        uniqueConstraints: [
          {
            name: 'accounts_email_key',
            columns: ['email'],
            comment: 'email uniqueness, removed in target',
          },
          { columns: ['tenant', 'email'], comment: 'tenant email, baseline' },
        ],
        checkConstraints: [
          {
            name: 'accounts_balance_check',
            expression: 'balance >= 0',
            comment: checkComment,
          },
        ],
        indexes: [
          {
            name: 'accounts_email_idx',
            unique: false,
            columns: ['email'],
            comment: emailIndexComment,
          },
          { unique: false, columns: ['code'], comment: 'code lookup, baseline' },
          {
            name: 'accounts_balance_idx',
            unique: false,
            columns: ['balance'],
            comment: 'balance lookup, removed in target',
          },
        ],
      }),
      table('orders', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('account_id', { type: 'integer', notNull: true }),
          column('code', { notNull: true }),
        ],
        primaryKey: { columns: ['id'] },
        foreignKeys: [
          foreignKey(['account_id'], identity('accounts'), {
            name: 'orders_account_id_fkey',
            referencedColumns: ['id'],
            comment: foreignKeyComment,
          }),
        ],
      }),
      table('legacy', {
        columns: [column('id', { type: 'integer', notNull: true })],
        comment: 'legacy table comment, removed in target',
      }),
      table('notes', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('body', { notNull: true }),
        ],
      }),
    ],
    sequences: [
      sequence('legacy_seq', { comment: 'legacy sequence comment, removed in target' }),
      sequence('audit_seq', { comment: 'audit sequence comment, baseline' }),
    ],
    views: [
      view('active_accounts', {
        definition: 'SELECT id, email FROM accounts WHERE balance >= 0',
        comment: 'active accounts view comment, removed in target',
      }),
      view('account_labels', {
        definition: 'SELECT id, email AS label FROM accounts',
        comment: 'account labels view comment, baseline',
      }),
      view('recent_accounts', { definition: 'SELECT id FROM accounts WHERE balance > 0' }),
      view('account_summary', {
        materialized: true,
        definition: 'SELECT count(*) AS total FROM accounts',
        comment: summaryComment,
      }),
      view('stale_summary', {
        materialized: true,
        definition: 'SELECT count(*) AS total FROM accounts WHERE balance < 0',
        comment: 'stale summary comment, removed in target',
      }),
    ],
    extensions: [],
  } satisfies Model;

  const orders = baseline.tables.find((candidate) => candidate.name === 'orders')!;

  const target = {
    tables: [
      table('accounts', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('tenant', { notNull: true }),
          column('email', { notNull: true, comment: 'contact email, target' }),
          column('balance', { type: 'integer', notNull: true }),
          column('nickname'),
          column('code', { notNull: true }),
          column('status', { notNull: true }),
        ],
        comment: specialTarget,
        primaryKey: { name: 'accounts_primary', columns: ['id'], comment: pkComment },
        uniqueConstraints: [
          { name: 'accounts_email_key', columns: ['email'] },
          { columns: ['tenant', 'email'], comment: 'tenant email, target' },
        ],
        checkConstraints: [
          {
            name: 'accounts_balance_check',
            expression: 'balance >= 0 AND balance <= 1000000',
            comment: checkComment,
          },
        ],
        indexes: [
          {
            name: 'accounts_email_idx',
            unique: false,
            columns: ['email', 'status'],
            comment: emailIndexComment,
          },
          { unique: false, columns: ['code'], comment: 'code lookup, target' },
          { name: 'accounts_balance_idx', unique: false, columns: ['balance'] },
        ],
      }),
      orders,
      table('legacy', { columns: [column('id', { type: 'integer', notNull: true })] }),
      table('notes', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('body', { notNull: true, comment: specialBody }),
        ],
        comment: 'notes table comment (added in target)',
        checkConstraints: [
          {
            name: 'notes_body_check',
            expression: 'length(body) > 0',
            comment: 'body must not be empty',
          },
        ],
      }),
    ],
    sequences: [
      sequence('legacy_seq'),
      sequence('audit_seq', { comment: 'audit sequence comment, target' }),
    ],
    views: [
      view('active_accounts', { definition: 'SELECT id, email FROM accounts WHERE balance >= 0' }),
      view('account_labels', {
        definition: 'SELECT id, email AS label FROM accounts',
        comment: 'account labels view comment, target',
      }),
      view('recent_accounts', {
        definition: 'SELECT id FROM accounts WHERE balance > 0',
        comment: 'recent accounts view comment (added in target)',
      }),
      view('account_summary', {
        materialized: true,
        definition: 'SELECT count(*) AS total, sum(balance) AS total_balance FROM accounts',
        comment: summaryComment,
      }),
      view('stale_summary', {
        materialized: true,
        definition: 'SELECT count(*) AS total FROM accounts WHERE balance < 0',
      }),
    ],
    extensions: [],
  } satisfies Model;

  const targetCommentChecks = (subject: string): readonly SceneCheck[] => [
    commentCheck(
      `the ${subject} stores the special-character accounts table comment exactly`,
      relationComment('accounts'),
      specialTarget,
    ),
    commentCheck(
      `the ${subject} stores the changed accounts.email comment`,
      columnComment('accounts', 'email'),
      'contact email, target',
    ),
    commentCheck(
      `the ${subject} removed the accounts.nickname comment`,
      columnComment('accounts', 'nickname'),
      undefined,
    ),
    commentCheck(
      `the ${subject} re-asserted the accounts primary-key comment under its new name`,
      constraintComment('accounts', 'accounts_primary'),
      pkComment,
    ),
    commentCheck(
      `the ${subject} removed the named unique-constraint comment`,
      constraintComment('accounts', 'accounts_email_key'),
      undefined,
    ),
    commentCheck(
      `the ${subject} changed the unnamed unique-constraint comment`,
      constraintComment('accounts', 'accounts_tenant_email_key'),
      'tenant email, target',
    ),
    commentCheck(
      `the ${subject} re-asserted the check-constraint comment`,
      constraintComment('accounts', 'accounts_balance_check'),
      checkComment,
    ),
    commentCheck(
      `the ${subject} re-asserted the recreated index comment`,
      relationComment('accounts_email_idx'),
      emailIndexComment,
    ),
    commentCheck(
      `the ${subject} changed the unnamed index comment`,
      relationComment('accounts_code_idx'),
      'code lookup, target',
    ),
    commentCheck(
      `the ${subject} removed the other index comment`,
      relationComment('accounts_balance_idx'),
      undefined,
    ),
    commentCheck(
      `the ${subject} re-asserted the dependent foreign-key comment`,
      constraintComment('orders', 'orders_account_id_fkey'),
      foreignKeyComment,
    ),
    commentCheck(
      `the ${subject} removed the legacy table comment`,
      relationComment('legacy'),
      undefined,
    ),
    commentCheck(
      `the ${subject} removed the legacy sequence comment`,
      relationComment('legacy_seq'),
      undefined,
    ),
    commentCheck(
      `the ${subject} changed the audit sequence comment`,
      relationComment('audit_seq'),
      'audit sequence comment, target',
    ),
    commentCheck(
      `the ${subject} removed the plain-view comment`,
      relationComment('active_accounts'),
      undefined,
    ),
    commentCheck(
      `the ${subject} changed the other plain-view comment`,
      relationComment('account_labels'),
      'account labels view comment, target',
    ),
    commentCheck(
      `the ${subject} added the plain-view comment`,
      relationComment('recent_accounts'),
      'recent accounts view comment (added in target)',
    ),
    commentCheck(
      `the ${subject} re-asserted the materialized-view comment`,
      relationComment('account_summary'),
      summaryComment,
    ),
    commentCheck(
      `the ${subject} removed the other materialized-view comment`,
      relationComment('stale_summary'),
      undefined,
    ),
    commentCheck(
      `the ${subject} added the notes table comment`,
      relationComment('notes'),
      'notes table comment (added in target)',
    ),
    commentCheck(
      `the ${subject} stores the special-character column comment exactly`,
      columnComment('notes', 'body'),
      specialBody,
    ),
    commentCheck(
      `the ${subject} added the notes check-constraint comment`,
      constraintComment('notes', 'notes_body_check'),
      'body must not be empty',
    ),
    {
      description: `the ${subject} has the renamed primary key and the conventional constraint names`,
      sql: constraintNames('accounts', 'p'),
      expected: 'accounts_primary',
    },
    {
      description: `the ${subject} keeps both unique constraints under their server names`,
      sql: constraintNames('accounts', 'u'),
      expected: 'accounts_email_key,accounts_tenant_email_key',
    },
    {
      description: `the ${subject} has the named and conventionally named indexes`,
      sql: indexesOf('accounts'),
      expected:
        'accounts_balance_idx,accounts_code_idx,accounts_email_idx,accounts_email_key,' +
        'accounts_primary,accounts_tenant_email_key',
    },
  ];

  const reasserted: readonly ReassertedComment[] = [
    {
      label: 'index accounts_email_idx',
      text: emailIndexComment,
      matches: (target) =>
        target.kind === 'index' &&
        target.table.name === 'accounts' &&
        target.index.name === 'accounts_email_idx',
    },
    {
      label: 'check constraint accounts_balance_check',
      text: checkComment,
      matches: (target) =>
        target.kind === 'check-constraint' &&
        target.table.name === 'accounts' &&
        target.checkConstraint.name === 'accounts_balance_check',
    },
    {
      label: 'materialized view account_summary',
      text: summaryComment,
      matches: (target) =>
        target.kind === 'view' && target.view.name === 'account_summary' && target.materialized,
    },
    {
      label: 'primary key accounts_primary',
      text: pkComment,
      matches: (target) =>
        target.kind === 'primary-key' &&
        target.table.name === 'accounts' &&
        target.primaryKey.name === 'accounts_primary',
    },
    {
      label: 'foreign key orders_account_id_fkey',
      text: foreignKeyComment,
      matches: (target) =>
        target.kind === 'foreign-key' &&
        target.table.name === 'orders' &&
        target.foreignKey.name === 'orders_account_id_fkey',
    },
  ];

  return {
    name: 'comment-round-trip',
    baseline,
    target,
    baselineChecks: [
      commentCheck(
        'the baseline stored the special-character accounts table comment exactly',
        relationComment('accounts'),
        specialBaseline,
      ),
      commentCheck(
        'the baseline accounts.email comment',
        columnComment('accounts', 'email'),
        'contact email, baseline',
      ),
      commentCheck(
        'the baseline accounts.nickname comment',
        columnComment('accounts', 'nickname'),
        'nickname, removed in target',
      ),
      commentCheck(
        'the baseline accounts primary-key comment',
        constraintComment('accounts', 'accounts_pkey'),
        pkComment,
      ),
      commentCheck(
        'the baseline named unique-constraint comment',
        constraintComment('accounts', 'accounts_email_key'),
        'email uniqueness, removed in target',
      ),
      commentCheck(
        'the baseline unnamed conventional-name unique-constraint comment',
        constraintComment('accounts', 'accounts_tenant_email_key'),
        'tenant email, baseline',
      ),
      commentCheck(
        'the baseline check-constraint comment',
        constraintComment('accounts', 'accounts_balance_check'),
        checkComment,
      ),
      commentCheck(
        'the baseline named index comment',
        relationComment('accounts_email_idx'),
        emailIndexComment,
      ),
      commentCheck(
        'the baseline unnamed conventional-name index comment',
        relationComment('accounts_code_idx'),
        'code lookup, baseline',
      ),
      commentCheck(
        'the baseline removed-later index comment',
        relationComment('accounts_balance_idx'),
        'balance lookup, removed in target',
      ),
      commentCheck(
        'the baseline foreign-key comment',
        constraintComment('orders', 'orders_account_id_fkey'),
        foreignKeyComment,
      ),
      commentCheck(
        'the baseline legacy table comment',
        relationComment('legacy'),
        'legacy table comment, removed in target',
      ),
      commentCheck(
        'the baseline legacy sequence comment',
        relationComment('legacy_seq'),
        'legacy sequence comment, removed in target',
      ),
      commentCheck(
        'the baseline audit sequence comment',
        relationComment('audit_seq'),
        'audit sequence comment, baseline',
      ),
      commentCheck(
        'the baseline removed-later view comment',
        relationComment('active_accounts'),
        'active accounts view comment, removed in target',
      ),
      commentCheck(
        'the baseline changed-later view comment',
        relationComment('account_labels'),
        'account labels view comment, baseline',
      ),
      commentCheck(
        'the baseline materialized-view comment',
        relationComment('account_summary'),
        summaryComment,
      ),
      commentCheck(
        'the baseline removed-later materialized-view comment',
        relationComment('stale_summary'),
        'stale summary comment, removed in target',
      ),
      {
        description: 'the baseline accounts unique constraints are the named and unnamed pair',
        sql: constraintNames('accounts', 'u'),
        expected: 'accounts_email_key,accounts_tenant_email_key',
      },
      {
        description: 'the baseline indexes include the conventional unnamed index name',
        sql: indexesOf('accounts'),
        expected:
          'accounts_balance_idx,accounts_code_idx,accounts_email_idx,accounts_email_key,' +
          'accounts_pkey,accounts_tenant_email_key',
      },
    ],
    targetChecks: targetCommentChecks('target build'),
    planChecks: [
      {
        description:
          'every comment step is terminal, and each recreated object re-asserts its comment',
        failure: (steps) => {
          const firstComment = steps.findIndex((step) => step.kind === 'comment');
          if (firstComment === -1) return 'the plan carries no comment steps';
          const trailing = steps.slice(firstComment);
          const structural = trailing.filter((step) => step.kind !== 'comment');
          if (structural.length > 0) {
            return `non-comment steps follow the first comment step: ${structural
              .map((step) => step.kind)
              .join(', ')}`;
          }
          const comments = trailing.filter(
            (step): step is Extract<Step, { kind: 'comment' }> => step.kind === 'comment',
          );
          const missing = reasserted.filter(
            (expected) =>
              !comments.some(
                (step) => expected.matches(step.target) && step.text === expected.text,
              ),
          );
          if (missing.length > 0) {
            return `missing re-asserted comments: ${missing
              .map((entry) => entry.label)
              .join(', ')}`;
          }
          if (comments.length !== 22) {
            return `comment steps: ${comments.length}, expected 22 (${comments
              .map((step) => `${step.target.kind}:${step.text ?? '(none)'}`)
              .join(', ')})`;
          }
          return undefined;
        },
      },
    ],
    checks: targetCommentChecks('migrated database'),
    importChecks: [
      {
        description:
          'both imports carry every target comment, keyed by structure and including the unnamed nodes',
        failure: (imported) => {
          const differences = commentInventoryDifferences(
            commentInventory(imported.model),
            commentInventory(target),
            'imported',
            'target',
          );
          return differences.length === 0
            ? undefined
            : `the imported comments differ from the target model:\n${differences.join('\n')}`;
        },
      },
      {
        description: 'the unnamed conventional-name unique constraint and index import unnamed',
        failure: (imported, source) => {
          const accounts = imported.model.tables.find(
            (candidate) => candidate.schema === 'public' && candidate.name === 'accounts',
          );
          if (accounts === undefined) return `${source}: accounts is not imported`;
          const unique = accounts.uniqueConstraints.find(
            (candidate) =>
              candidate.name === undefined && candidate.columns.join(',') === 'tenant,email',
          );
          if (unique === undefined) {
            return `${source}: the unnamed (tenant, email) unique constraint is missing or named: ${JSON.stringify(
              accounts.uniqueConstraints,
            )}`;
          }
          if (unique.comment !== 'tenant email, target') {
            return `${source}: the unnamed unique constraint comment is ${JSON.stringify(unique.comment)}`;
          }
          const index = accounts.indexes.find(
            (candidate) =>
              candidate.name === undefined &&
              !candidate.unique &&
              joinIndexElements(candidate.columns) === 'code',
          );
          if (index === undefined) {
            return `${source}: the unnamed (code) index is missing or named: ${JSON.stringify(
              accounts.indexes,
            )}`;
          }
          if (index.comment !== 'code lookup, target') {
            return `${source}: the unnamed index comment is ${JSON.stringify(index.comment)}`;
          }
          return undefined;
        },
      },
      {
        description: 'the import names no dropped comment and skips no modeled COMMENT ON',
        failure: (imported, source) => {
          const dropped = imported.diagnostics.filter((diagnostic) =>
            diagnostic.message.startsWith('dropped comment'),
          );
          if (dropped.length > 0) {
            return `${source}: dropped comments: ${dropped
              .map((diagnostic) => diagnostic.message)
              .join('; ')}`;
          }
          const skipped = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'skip' &&
              /^skipped COMMENT ON (TABLE|COLUMN|SEQUENCE|VIEW|MATERIALIZED VIEW|INDEX|CONSTRAINT)\b/.test(
                diagnostic.message,
              ),
          );
          return skipped.length === 0
            ? undefined
            : `${source}: skipped modeled comments: ${skipped
                .map((diagnostic) => diagnostic.message)
                .join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description:
          'the applied and target imports agree on every identity, structure, and comment',
        failure: (applied, expected) => {
          const structural = diff(applied.model, expected.model);
          if (structural.length > 0) {
            return `the server-derived imports differ structurally:\n${JSON.stringify(
              structural,
              null,
              2,
            )}`;
          }
          const differences = commentInventoryDifferences(
            commentInventory(applied.model),
            commentInventory(expected.model),
            'applied',
            'target',
          );
          if (differences.length > 0) {
            return `the server-derived imports differ in their comments:\n${differences.join('\n')}`;
          }
          return isDeepStrictEqual(applied.model, expected.model)
            ? undefined
            : `the server-derived imports differ beyond structure and comments:\n${JSON.stringify(
                { applied: applied.model, target: expected.model },
                null,
                2,
              )}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * The identity-view-comments scene: an identity column's sequence comment and a plain view's
 * output-column comments travel baseline -> migration -> target build -> both dumps, with the
 * structure otherwise identical so the plan is comment-only. The table `counters` has an
 * `integer` identity column whose named sequence `public.counters_id_seq` carries a comment that
 * changes, and the plain view `counter_view` has all-aliased expression targets so `pg_dump`
 * preserves the aliases and the importer models the output columns; `counter_id`'s comment
 * changes, `doubled` gains a comment, and the whole-view comment stays unchanged on both sides.
 *
 * `baselineChecks`, `targetChecks`, and `checks` pin the server's stored descriptions through
 * `relationComment` for the identity sequence and whole view and `columnComment` for the view's
 * output columns. `planChecks` pin that every step is a comment step with the expected count and
 * that rendering emits `COMMENT ON SEQUENCE public.counters_id_seq` and `COMMENT ON COLUMN
 * public.counter_view.<column>` statements. `importChecks` compare the extended `commentInventory`
 * of each dump's import against the target model and reject any `dropped comment` diagnostic, and
 * `crossImportChecks` compare the applied and target imports by structure, comment inventory, and
 * deep equality.
 *
 * The truthful `matches-import` split: comparing the catalog read with the dump import covers
 * the identity comment (`column.identity.comment` is not ignored), but it does not cover the
 * catalog `ViewOutputColumn.comment` because `withoutIgnoredFacts` deletes `view.columns`
 * wholesale from both sides and no per-field narrowing exists. Catalog `ViewOutputColumn.comment`
 * is pinned by the catalog unit tests, the scene's SQL checks pin the server's stored
 * `col_description` values, and `importChecks`/`commentInventory` pin the dump import against the
 * target model.
 */
const identityViewCommentsScene = (): LiveScene => {
  const identityBaselineComment = 'counters id sequence, baseline';
  const identityTargetComment = 'counters id sequence, target';
  const viewComment = 'counter view comment';
  const counterIdBaselineComment = 'counter id, baseline';
  const counterIdTargetComment = 'counter id, target';
  const doubledTargetComment = 'doubled value, target';

  const counters = (identityComment: string): Table =>
    table('counters', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: {
            ...identityColumn('integer', { sequenceName: sequenceIdentity('counters_id_seq') }),
            comment: identityComment,
          },
        }),
        column('label'),
      ],
    });

  const baseline: Model = {
    tables: [counters(identityBaselineComment)],
    sequences: [],
    views: [
      view('counter_view', {
        definition: 'SELECT id + 0 AS counter_id, id * 2 AS doubled FROM public.counters',
        columns: [
          { name: 'counter_id', type: '', comment: counterIdBaselineComment },
          { name: 'doubled', type: '' },
        ],
        comment: viewComment,
      }),
    ],
    extensions: [],
  };
  const target: Model = {
    tables: [counters(identityTargetComment)],
    sequences: [],
    views: [
      view('counter_view', {
        definition: 'SELECT id + 0 AS counter_id, id * 2 AS doubled FROM public.counters',
        columns: [
          { name: 'counter_id', type: '', comment: counterIdTargetComment },
          { name: 'doubled', type: '', comment: doubledTargetComment },
        ],
        comment: viewComment,
      }),
    ],
    extensions: [],
  };

  const targetStateChecks = (subject: string): readonly SceneCheck[] => [
    commentCheck(
      `the ${subject} stored the changed identity-sequence comment`,
      relationComment('counters_id_seq'),
      identityTargetComment,
    ),
    commentCheck(
      `the ${subject} stored the changed counter_view.counter_id comment`,
      columnComment('counter_view', 'counter_id'),
      counterIdTargetComment,
    ),
    commentCheck(
      `the ${subject} stored the added counter_view.doubled comment`,
      columnComment('counter_view', 'doubled'),
      doubledTargetComment,
    ),
    commentCheck(
      `the ${subject} kept the whole-view comment`,
      relationComment('counter_view'),
      viewComment,
    ),
  ];

  return {
    name: 'identity-view-comments',
    baseline,
    target,
    baselineChecks: [
      commentCheck(
        'the baseline stored the identity-sequence comment',
        relationComment('counters_id_seq'),
        identityBaselineComment,
      ),
      commentCheck(
        'the baseline stored the counter_view.counter_id comment',
        columnComment('counter_view', 'counter_id'),
        counterIdBaselineComment,
      ),
      commentCheck(
        'the baseline counter_view.doubled carries no comment',
        columnComment('counter_view', 'doubled'),
        undefined,
      ),
      commentCheck(
        'the baseline stored the whole-view comment',
        relationComment('counter_view'),
        viewComment,
      ),
    ],
    targetChecks: targetStateChecks('target build'),
    planChecks: [
      {
        description: 'a comment-only change plans three comment steps and no structural work',
        failure: (steps) => {
          const structural = steps.filter((step) => step.kind !== 'comment');
          if (structural.length > 0) {
            return `non-comment steps: ${structural.map((step) => step.kind).join(', ')}`;
          }
          const targets = steps.flatMap((step) =>
            step.kind === 'comment' ? [step.target.kind] : [],
          );
          const expectedTargets = ['view-column', 'view-column', 'identity-sequence'];
          if (!isDeepStrictEqual(targets, expectedTargets)) {
            return `comment targets: ${JSON.stringify(targets)}, expected ${JSON.stringify(
              expectedTargets,
            )}`;
          }
          return steps.length === 3
            ? undefined
            : `comment steps: ${steps.length}, expected 3 (${steps
                .map((step) => step.kind)
                .join(', ')})`;
        },
      },
      {
        description:
          'the rendered migration emits COMMENT ON SEQUENCE and COMMENT ON COLUMN statements',
        failure: (_steps, migration, serverMajor) => {
          const sql = renderSql(migration, { targetVersion: serverMajor });
          const expected = [
            `COMMENT ON COLUMN public.counter_view.counter_id IS '${counterIdTargetComment}';`,
            `COMMENT ON COLUMN public.counter_view.doubled IS '${doubledTargetComment}';`,
            `COMMENT ON SEQUENCE public.counters_id_seq IS '${identityTargetComment}';`,
          ];
          const missing = expected.filter((statement) => !sql.includes(statement));
          return missing.length === 0
            ? undefined
            : `missing statements: ${missing.join(' | ')}; sql: ${JSON.stringify(sql)}`;
        },
      },
    ],
    checks: targetStateChecks('migrated database'),
    importChecks: [
      {
        description:
          'both imports carry every target comment, including the identity sequence and view output columns',
        failure: (imported) => {
          const differences = commentInventoryDifferences(
            commentInventory(imported.model),
            commentInventory(target),
            'imported',
            'target',
          );
          return differences.length === 0
            ? undefined
            : `the imported comments differ from the target model:\n${differences.join('\n')}`;
        },
      },
      {
        description: 'the import names no dropped comment and skips no modeled COMMENT ON',
        failure: (imported, source) => {
          const dropped = imported.diagnostics.filter((diagnostic) =>
            diagnostic.message.startsWith('dropped comment'),
          );
          if (dropped.length > 0) {
            return `${source}: dropped comments: ${dropped
              .map((diagnostic) => diagnostic.message)
              .join('; ')}`;
          }
          const skipped = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'skip' &&
              /^skipped COMMENT ON (TABLE|COLUMN|SEQUENCE|VIEW|MATERIALIZED VIEW|INDEX|CONSTRAINT)\b/.test(
                diagnostic.message,
              ),
          );
          return skipped.length === 0
            ? undefined
            : `${source}: skipped modeled comments: ${skipped
                .map((diagnostic) => diagnostic.message)
                .join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description:
          'the applied and target imports agree on every identity, structure, and comment',
        failure: (applied, expected) => {
          const structural = diff(applied.model, expected.model);
          if (structural.length > 0) {
            return `the server-derived imports differ structurally:\n${JSON.stringify(
              structural,
              null,
              2,
            )}`;
          }
          const differences = commentInventoryDifferences(
            commentInventory(applied.model),
            commentInventory(expected.model),
            'applied',
            'target',
          );
          if (differences.length > 0) {
            return `the server-derived imports differ in their comments:\n${differences.join('\n')}`;
          }
          return isDeepStrictEqual(applied.model, expected.model)
            ? undefined
            : `the server-derived imports differ beyond structure and comments:\n${JSON.stringify(
                { applied: applied.model, target: expected.model },
                null,
                2,
              )}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * The extension scene: a commented `hstore` moves schemas with a changed comment, a commented
 * `pgcrypto` arrives in `public`, and a commented `citext` leaves. The plan creates the install
 * schemas itself: the baseline build creates `hs1`, and the target build and the migration
 * create the target-only `hs2`, so the scene needs no `setupSql`. Every extension statement the
 * dump carries is the server's `IF NOT EXISTS` form, so the round trip also proves the import
 * ignores the clause.
 *
 * The catalog checks pin `extnamespace` through `pg_namespace` and the comment through
 * `obj_description(oid, 'pg_extension')`, so a write that updates the model but not the server
 * cannot pass. Its `introspection` assertion is `matches-import`: the catalog read returns the
 * target's extensions and excludes built-in `plpgsql` by the OID rule.
 */
const extensionRoundTripScene = (): LiveScene => {
  const hstoreBaselineComment = 'Key-value pairs (baseline)';
  const hstoreTargetComment = 'Key-value pairs';
  const citextComment = 'Case-insensitive text';
  const pgcryptoComment = 'Cryptographic functions';

  const baseline = extensionModel(
    extension('citext', 'public', citextComment),
    extension('hstore', 'hs1', hstoreBaselineComment),
  );
  const target = extensionModel(
    extension('hstore', 'hs2', hstoreTargetComment),
    extension('pgcrypto', 'public', pgcryptoComment),
  );

  const targetStateChecks = (subject: string): readonly SceneCheck[] => [
    {
      description: `the ${subject} installed hstore in hs2`,
      sql: extensionSchema('hstore'),
      expected: 'hs2',
    },
    commentCheck(
      `the ${subject} stored the changed hstore comment`,
      extensionComment('hstore'),
      hstoreTargetComment,
    ),
    {
      description: `the ${subject} installed pgcrypto in public`,
      sql: extensionSchema('pgcrypto'),
      expected: 'public',
    },
    commentCheck(
      `the ${subject} stored the new pgcrypto comment`,
      extensionComment('pgcrypto'),
      pgcryptoComment,
    ),
    {
      description: `the ${subject} holds no citext`,
      sql: extensionCount('citext'),
      expected: '0',
    },
  ];

  const expectedSteps: readonly Step[] = [
    // Global phase 1: the target-only install schema, then the added extension with its comment.
    { kind: 'create-schema', schema: 'hs2' },
    {
      kind: 'create-extension',
      extension: { name: 'pgcrypto', schema: 'public', comment: pgcryptoComment },
    },
    // Global phase 12: extension comments in target identity order.
    {
      kind: 'comment',
      target: { kind: 'extension', extension: { name: 'hstore' } },
      text: hstoreTargetComment,
    },
    {
      kind: 'comment',
      target: { kind: 'extension', extension: { name: 'pgcrypto' } },
      text: pgcryptoComment,
    },
    // Global phase 13: the schema move, then the removal.
    {
      kind: 'alter-extension',
      extension: { name: 'hstore' },
      fields: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
    { kind: 'drop-extension', extension: { name: 'citext' } },
  ];

  return {
    name: 'extension-round-trip',
    baseline,
    target,
    baselineChecks: [
      {
        description: 'the baseline installed hstore in hs1',
        sql: extensionSchema('hstore'),
        expected: 'hs1',
      },
      commentCheck(
        'the baseline stored the hstore comment',
        extensionComment('hstore'),
        hstoreBaselineComment,
      ),
      {
        description: 'the baseline installed citext in public',
        sql: extensionSchema('citext'),
        expected: 'public',
      },
      commentCheck(
        'the baseline stored the citext comment',
        extensionComment('citext'),
        citextComment,
      ),
      {
        description: 'the baseline holds no pgcrypto',
        sql: extensionCount('pgcrypto'),
        expected: '0',
      },
    ],
    targetChecks: targetStateChecks('target build'),
    planChecks: [
      {
        description:
          'the plan creates, comments, moves, and drops the extensions in global phase order',
        failure: (steps, plan) => {
          const citextComments = steps.filter(
            (step) =>
              step.kind === 'comment' &&
              step.target.kind === 'extension' &&
              step.target.extension.name === 'citext',
          );
          if (citextComments.length > 0) {
            return 'the plan emits a comment step for the removed citext';
          }
          if (!isDeepStrictEqual(steps, expectedSteps)) {
            return `steps: ${JSON.stringify(steps)}, expected ${JSON.stringify(expectedSteps)}`;
          }
          return isDeepStrictEqual(plan.groups, [{ start: 0, end: 6, transactional: true }])
            ? undefined
            : `transaction groups: ${JSON.stringify(plan.groups)}`;
        },
      },
    ],
    checks: targetStateChecks('migrated database'),
    importChecks: [
      {
        description:
          'both imports carry the target extension inventory: each install schema and comment',
        failure: (imported, source) => {
          const differences = commentInventoryDifferences(
            extensionInventory(imported.model),
            extensionInventory(target),
            source,
            'target',
          );
          return differences.length === 0
            ? undefined
            : `the imported extensions differ from the target model:\n${differences.join('\n')}`;
        },
      },
      {
        description: 'the import reports no diagnostic naming an extension',
        failure: (imported, source) => {
          const named = imported.diagnostics.filter((diagnostic) =>
            diagnostic.message.toLowerCase().includes('extension'),
          );
          return named.length === 0
            ? undefined
            : `${source}: extension diagnostics: ${named
                .map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`)
                .join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description:
          'the applied and target imports agree on every extension, install schema, and comment',
        failure: (applied, expected) => {
          const structural = diff(applied.model, expected.model);
          if (structural.length > 0) {
            return `the server-derived imports differ structurally:\n${JSON.stringify(
              structural,
              null,
              2,
            )}`;
          }
          const differences = commentInventoryDifferences(
            extensionInventory(applied.model),
            extensionInventory(expected.model),
            'applied',
            'target',
          );
          if (differences.length > 0) {
            return `the server-derived imports differ in their extensions:\n${differences.join('\n')}`;
          }
          return isDeepStrictEqual(applied.model, expected.model)
            ? undefined
            : `the server-derived imports differ beyond their extensions:\n${JSON.stringify(
                { applied: applied.model, target: expected.model },
                null,
                2,
              )}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The extension-member scene: `pg_buffercache` is installed in `public` and a table with its
 * primary key, check constraint, and a policy, a standalone index, a sequence, a trigger
 * function, a trigger, a view, and a rule are added to it with `ALTER EXTENSION … ADD`. The
 * policy is created on the extension-owned table without its own membership row. PostgreSQL
 * records an own `deptype = 'e'` row only for the table, sequence, view, and function; the
 * constraints, index, trigger, rule, and policy are member-owned child rows with no own `'e'`
 * row. Both models are empty, so the round trip's dumps omit every member (a normal dump never
 * emits extension members) and both imports model only the `pg_buffercache` extension in
 * `public`; the `matches-import` introspection assertion proves the catalog read drops every
 * member, child row, and policy on a member relation and agrees with the applied dump's import.
 */
const extensionMemberFilterScene = (): LiveScene => {
  const setupSql = [
    'CREATE EXTENSION IF NOT EXISTS pg_buffercache WITH SCHEMA public;',
    "CREATE TABLE public.extension_member_table (id integer NOT NULL, label text NOT NULL, CONSTRAINT extension_member_table_pkey PRIMARY KEY (id), CONSTRAINT extension_member_table_label_check CHECK (label <> ''));",
    'CREATE INDEX extension_member_table_label_idx ON public.extension_member_table (label);',
    'CREATE SEQUENCE public.extension_member_sequence;',
    'CREATE FUNCTION public.extension_member_trigger_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;',
    'CREATE TRIGGER extension_member_trigger BEFORE INSERT ON public.extension_member_table FOR EACH ROW EXECUTE FUNCTION public.extension_member_trigger_fn();',
    'CREATE VIEW public.extension_member_view AS SELECT id, label FROM public.extension_member_table;',
    'CREATE RULE extension_member_rule AS ON INSERT TO public.extension_member_view DO INSTEAD NOTHING;',
    'ALTER EXTENSION pg_buffercache ADD TABLE public.extension_member_table;',
    'CREATE POLICY extension_member_policy ON public.extension_member_table USING (id > 0);',
    'ALTER EXTENSION pg_buffercache ADD SEQUENCE public.extension_member_sequence;',
    'ALTER EXTENSION pg_buffercache ADD VIEW public.extension_member_view;',
    'ALTER EXTENSION pg_buffercache ADD FUNCTION public.extension_member_trigger_fn();',
  ].join('\n');

  const extensionMemberCount = (classid: string, objid: string): string =>
    `select count(*) from pg_catalog.pg_depend` +
    ` where classid = 'pg_catalog.${classid}'::regclass` +
    ` and objid = ${objid} and objsubid = 0` +
    ` and refclassid = 'pg_catalog.pg_extension'::regclass and deptype = 'e'`;

  const memberChecks = (subject: string): readonly SceneCheck[] => [
    {
      description: `the ${subject} installed pg_buffercache in public`,
      sql: extensionSchema('pg_buffercache'),
      expected: 'public',
    },
    {
      description: `the ${subject} physically holds the member table`,
      sql: relationExists('extension_member_table'),
      expected: 't',
    },
    {
      description: `the ${subject} physically holds the member view`,
      sql: relationExists('extension_member_view'),
      expected: 't',
    },
    {
      description: `the ${subject} physically holds the member sequence`,
      sql: relationExists('extension_member_sequence'),
      expected: 't',
    },
    {
      description: `the ${subject} physically holds the member trigger function`,
      sql: "select to_regprocedure('public.extension_member_trigger_fn()') is not null",
      expected: 't',
    },
    {
      description: `the ${subject} physically holds the member table's policy`,
      sql: "select count(*) from pg_catalog.pg_policy where polrelid = 'public.extension_member_table'::regclass and polname = 'extension_member_policy'",
      expected: '1',
    },
    {
      description: `the ${subject} has one own 'e' row for the member table`,
      sql: extensionMemberCount('pg_class', "'public.extension_member_table'::regclass"),
      expected: '1',
    },
    {
      description: `the ${subject} has one own 'e' row for the member sequence`,
      sql: extensionMemberCount('pg_class', "'public.extension_member_sequence'::regclass"),
      expected: '1',
    },
    {
      description: `the ${subject} has one own 'e' row for the member view`,
      sql: extensionMemberCount('pg_class', "'public.extension_member_view'::regclass"),
      expected: '1',
    },
    {
      description: `the ${subject} has one own 'e' row for the member function`,
      sql: extensionMemberCount('pg_proc', "'public.extension_member_trigger_fn()'::regprocedure"),
      expected: '1',
    },
    {
      description: `the ${subject} has no own 'e' row on the member table's primary key`,
      sql: extensionMemberCount(
        'pg_constraint',
        "(select oid from pg_catalog.pg_constraint where conrelid = 'public.extension_member_table'::regclass and conname = 'extension_member_table_pkey')",
      ),
      expected: '0',
    },
    {
      description: `the ${subject} has no own 'e' row on the member table's check constraint`,
      sql: extensionMemberCount(
        'pg_constraint',
        "(select oid from pg_catalog.pg_constraint where conrelid = 'public.extension_member_table'::regclass and conname = 'extension_member_table_label_check')",
      ),
      expected: '0',
    },
    {
      description: `the ${subject} has no own 'e' row on the member table's index`,
      sql: extensionMemberCount('pg_class', "'public.extension_member_table_label_idx'::regclass"),
      expected: '0',
    },
    {
      description: `the ${subject} has no own 'e' row on the member table's trigger`,
      sql: extensionMemberCount(
        'pg_trigger',
        "(select oid from pg_catalog.pg_trigger where tgrelid = 'public.extension_member_table'::regclass and tgname = 'extension_member_trigger' and not tgisinternal)",
      ),
      expected: '0',
    },
    {
      description: `the ${subject} has no own 'e' row on the member view's rule`,
      sql: extensionMemberCount(
        'pg_rewrite',
        "(select oid from pg_catalog.pg_rewrite where ev_class = 'public.extension_member_view'::regclass and rulename = 'extension_member_rule')",
      ),
      expected: '0',
    },
    {
      description: `the ${subject} has no own 'e' row on the member table's policy`,
      sql: extensionMemberCount(
        'pg_policy',
        "(select oid from pg_catalog.pg_policy where polrelid = 'public.extension_member_table'::regclass and polname = 'extension_member_policy')",
      ),
      expected: '0',
    },
  ];

  return {
    name: 'extension-member-filter',
    baseline: model(),
    target: model(),
    setupSql,
    baselineChecks: memberChecks('baseline'),
    checks: memberChecks('migrated database'),
    importChecks: [
      {
        description:
          'both imports model only the pg_buffercache extension in public and no member or child object',
        failure: (imported, source) => {
          const extensions = imported.model.extensions;
          if (
            extensions.length !== 1 ||
            extensions[0]?.name !== 'pg_buffercache' ||
            extensions[0]?.schema !== 'public'
          ) {
            return `${source}: imported extensions ${JSON.stringify(extensions)}`;
          }
          const counts: ReadonlyArray<readonly [string, number]> = [
            ['tables', imported.model.tables.length],
            ['views', imported.model.views.length],
            ['sequences', imported.model.sequences.length],
            ['routines', (imported.model.routines ?? []).length],
            ['triggers', (imported.model.triggers ?? []).length],
            ['rules', (imported.model.rules ?? []).length],
          ];
          const leaked = counts.filter(([, count]) => count !== 0);
          return leaked.length === 0
            ? undefined
            : `${source}: imported member objects ${leaked
                .map(([kind, count]) => `${kind}=${count}`)
                .join(', ')}`;
        },
      },
      {
        description:
          'the import reports no error diagnostic and no diagnostic naming an extension or member',
        failure: (imported, source) => {
          const offending = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'error' ||
              diagnostic.message.toLowerCase().includes('extension') ||
              diagnostic.message.toLowerCase().includes('member'),
          );
          return offending.length === 0
            ? undefined
            : `${source}: diagnostics: ${offending
                .map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`)
                .join('; ')}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * The export round trip: the migrated database is built by applying the rendered SQL behind the
 * CLI Export artifact. `baseline` is the empty model, and there is no `setupSql` or
 * `targetExtraSql`, so the applied database starts with only `public`: its baseline build is empty,
 * its target build is `renderSql(plan(empty, target))` — the exported DDL without the CLI's
 * generated DDL banner — and the migration is the same plan.
 * Both non-public schemas, `app` and the quoted mixed-case `"Weird Schema"`, hold two tables;
 * `app` also hosts an exported sequence and view, and the tables carry a table comment and a
 * column comment, so the export must carry `CREATE SCHEMA`, `CREATE TABLE`, `CREATE SEQUENCE`,
 * `CREATE VIEW`, and `COMMENT ON` statements that all apply to a database with no ambient
 * namespace.
 *
 * The plan check pins both schema creates first in name order and none after an object step;
 * catalog checks pin the applied database; import checks pin that both server dumps' imports
 * carry every schema-qualified object and both comments.
 */
const exportRoundTripScene = (): LiveScene => {
  const accountsComment = 'Accounts owned by the app schema';
  const idComment = 'Surrogate account key';

  const target: Model = {
    tables: [
      table('accounts', {
        schema: 'app',
        comment: accountsComment,
        columns: [
          column('id', { type: 'integer', notNull: true, comment: idComment }),
          column('email', { notNull: true }),
        ],
        primaryKey: { columns: ['id'] },
      }),
      table('audit', {
        schema: 'app',
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('account_id', { type: 'integer' }),
        ],
        primaryKey: { columns: ['id'] },
      }),
      table('things', {
        schema: 'Weird Schema',
        columns: [column('id', { type: 'integer', notNull: true })],
        primaryKey: { columns: ['id'] },
      }),
      table('other', {
        schema: 'Weird Schema',
        columns: [column('id', { type: 'integer', notNull: true })],
        primaryKey: { columns: ['id'] },
      }),
    ],
    sequences: [sequence('accounts_id_seq', { schema: 'app' })],
    views: [
      view('active_accounts', {
        schema: 'app',
        definition: 'SELECT id, email FROM app.accounts WHERE id > 0',
      }),
    ],
    extensions: [],
  };

  /** The tables in `schema` in name order, or the empty string when there are none. */
  const tablesIn = (schema: string): string =>
    `select string_agg(tablename, ',' order by tablename) from pg_tables` +
    ` where schemaname = '${schema}'`;

  return {
    name: 'export-round-trip',
    baseline: model(),
    target,
    planChecks: [
      {
        description:
          'the plan creates both non-public schemas first, in name order, and never later',
        failure: (steps) => {
          const [first, second] = steps;
          if (first?.kind !== 'create-schema' || second?.kind !== 'create-schema') {
            return `the first two steps are ${JSON.stringify(
              steps.slice(0, 2).map((step) => step.kind),
            )}, expected create-schema`;
          }
          const names = [first.schema, second.schema];
          if (!isDeepStrictEqual(names, ['Weird Schema', 'app'])) {
            return `schema steps: ${JSON.stringify(names)}, expected ["Weird Schema","app"]`;
          }
          const later = steps
            .slice(2)
            .filter((step) => step.kind === 'create-schema')
            .map((step) => (step.kind === 'create-schema' ? step.schema : ''));
          return later.length === 0
            ? undefined
            : `schema steps after objects: ${JSON.stringify(later)}`;
        },
      },
    ],
    checks: [
      {
        description: 'the migrated database has both non-public schemas',
        sql: "select count(*) from pg_namespace where nspname in ('app', 'Weird Schema')",
        expected: '2',
      },
      {
        description: 'app holds the exported tables',
        sql: tablesIn('app'),
        expected: 'accounts,audit',
      },
      {
        description: 'the quoted schema holds the exported tables',
        sql: tablesIn('Weird Schema'),
        expected: 'other,things',
      },
      {
        description: 'app holds the exported view',
        sql: relKindOf('active_accounts', 'app'),
        expected: 'v',
      },
      {
        description: 'app holds the exported sequence',
        sql: relationExists('accounts_id_seq', 'app'),
        expected: 't',
      },
      commentCheck(
        'the exported table comment survives the migration',
        relationComment('accounts', 'app'),
        accountsComment,
      ),
    ],
    importChecks: [
      {
        description:
          'both imports carry every schema-qualified object, comment, and column comment',
        failure: (imported, source) => {
          const tables = imported.model.tables
            .map((table) => `${table.schema}.${table.name}`)
            .sort();
          const expectedTables = [
            'Weird Schema.other',
            'Weird Schema.things',
            'app.accounts',
            'app.audit',
          ];
          if (!isDeepStrictEqual(tables, expectedTables)) {
            return `${source}: imported tables ${JSON.stringify(tables)}, expected ${JSON.stringify(expectedTables)}`;
          }
          const accounts = imported.model.tables.find(
            (table) => table.schema === 'app' && table.name === 'accounts',
          );
          if (accounts === undefined) return `${source}: app.accounts is not imported`;
          if (accounts.comment !== accountsComment) {
            return `${source}: accounts.comment is ${JSON.stringify(accounts.comment)}, expected ${JSON.stringify(accountsComment)}`;
          }
          const id = accounts.columns.find((column) => column.name === 'id');
          if (id?.comment !== idComment) {
            return `${source}: accounts.id.comment is ${JSON.stringify(id?.comment)}, expected ${JSON.stringify(idComment)}`;
          }
          if (
            !imported.model.sequences.some(
              (sequence) => sequence.schema === 'app' && sequence.name === 'accounts_id_seq',
            )
          ) {
            return `${source}: app.accounts_id_seq is not imported`;
          }
          const active = imported.model.views.find(
            (view) => view.schema === 'app' && view.name === 'active_accounts',
          );
          if (active === undefined) return `${source}: app.active_accounts is not imported`;
          if (active.definition.trim() === '') {
            return `${source}: app.active_accounts imported an empty definition`;
          }
          return undefined;
        },
      },
    ],
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * The dependent-view chain: three plain views whose recorded `view` dependencies order both
 * phases. A rename on the base view forces drop+create, and the two dependents are scheduled as
 * replaces and converted to drop+create, so the plan drops leaf, middle, base and creates base,
 * middle, leaf. The live apply proves that order against PostgreSQL's own `_RETURN` dependencies;
 * the plan check names the order the round trip alone cannot see. The three refusal cases (cycle,
 * unmodeled view, blocking dependent) are unit- and CLI-pinned only — a `plan()` throw aborts the
 * harness before a scene's checks run — so this scene claims successful ordering only.
 */
const viewDependencyChainScene = (): LiveScene => {
  const dependsOn = (name: string): ViewDependency => ({ kind: 'view', schema: 'public', name });
  const columns = (...names: readonly string[]): readonly ViewOutputColumn[] =>
    names.map((name) => ({ name, type: name === 'label' ? 'text' : 'integer' }));

  const baseline: Model = {
    tables: [],
    sequences: [],
    views: [
      view('chain_base', {
        definition: "SELECT 1 AS id, 'a'::text AS label",
        columns: columns('id', 'label'),
      }),
      view('chain_mid', {
        definition: 'SELECT id, label FROM chain_base',
        columns: columns('id', 'label'),
        dependsOn: [dependsOn('chain_base')],
      }),
      view('chain_leaf', {
        definition: 'SELECT id FROM chain_mid',
        columns: columns('id'),
        dependsOn: [dependsOn('chain_mid')],
      }),
    ],
    extensions: [],
  };
  const target: Model = {
    tables: [],
    sequences: [],
    views: [
      view('chain_base', {
        definition: "SELECT 1 AS ident, 'a'::text AS label",
        columns: columns('ident', 'label'),
      }),
      view('chain_mid', {
        definition: 'SELECT ident, label FROM chain_base',
        columns: columns('ident', 'label'),
        dependsOn: [dependsOn('chain_base')],
      }),
      view('chain_leaf', {
        definition: 'SELECT ident FROM chain_mid',
        columns: columns('ident'),
        dependsOn: [dependsOn('chain_mid')],
      }),
    ],
    extensions: [],
  };

  const viewNames = (steps: readonly Step[], kind: 'drop-view' | 'create-view'): string[] =>
    steps.flatMap((step) => (step.kind === kind ? [step.view.name] : []));

  return {
    name: 'view-dependency-chain',
    baseline,
    target,
    planChecks: [
      {
        description: 'dependents drop before their base and create after it, with no replace',
        failure: (steps) => {
          const drops = viewNames(steps, 'drop-view').join(',');
          const creates = viewNames(steps, 'create-view').join(',');
          if (drops !== 'chain_leaf,chain_mid,chain_base') return `drops: ${drops}`;
          if (creates !== 'chain_base,chain_mid,chain_leaf') return `creates: ${creates}`;
          const replaces = steps.filter((step) => step.kind === 'replace-view').length;
          return replaces === 0 ? undefined : `replace steps: ${replaces}`;
        },
      },
    ],
    checks: [
      {
        description: 'the applied database holds all three plain views',
        sql:
          "select string_agg(relname, ',' order by relname) from pg_class" +
          " where relkind = 'v' and relnamespace = 'public'::regnamespace",
        expected: 'chain_base,chain_leaf,chain_mid',
      },
      {
        description: 'the applied base view carries the renamed column',
        sql: viewDefinitionContains('chain_base', 'ident'),
        expected: 't',
      },
      {
        description: 'the applied leaf view reads the renamed column',
        sql: viewDefinitionContains('chain_leaf', 'ident'),
        expected: 't',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import all three views with the renamed column',
        failure: (imported, source) => {
          const names = imported.model.views
            .map((candidate) => candidate.name)
            .sort()
            .join(',');
          if (names !== 'chain_base,chain_leaf,chain_mid') return `${source}: views: ${names}`;
          for (const candidate of imported.model.views) {
            if (!candidate.definition.includes('ident')) {
              return `${source}: ${candidate.name}: ${candidate.definition}`;
            }
          }
          return undefined;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports are the same server-derived model',
        failure: (applied, expected) =>
          isDeepStrictEqual(applied.model, expected.model)
            ? undefined
            : `the server-derived imports differ:\n${JSON.stringify(
                {
                  changes: diff(applied.model, expected.model),
                  applied: applied.model,
                  target: expected.model,
                },
                null,
                2,
              )}`,
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * The standalone view-column rewrite: one view's only output column is renamed and another's is
 * retyped, with no dependency facts, so both changes must take the drop+create branch rather than
 * a `CREATE OR REPLACE` PostgreSQL would reject. The catalog's typed columns provide the positive
 * evidence; the dump imports carry names with an unknown type, which is why this scene declares
 * `introspectionIgnore` for `view.columns`.
 */
const viewColumnRewriteScene = (): LiveScene => {
  const baseline: Model = {
    tables: [],
    sequences: [],
    views: [
      view('rename_view', {
        definition: 'SELECT 1 AS id',
        columns: [{ name: 'id', type: 'integer' }],
      }),
      view('retype_view', {
        definition: 'SELECT 1::integer AS value',
        columns: [{ name: 'value', type: 'integer' }],
      }),
    ],
    extensions: [],
  };
  const target: Model = {
    tables: [],
    sequences: [],
    views: [
      view('rename_view', {
        definition: 'SELECT 1 AS ident',
        columns: [{ name: 'ident', type: 'integer' }],
      }),
      view('retype_view', {
        definition: "SELECT 'x'::text AS value",
        columns: [{ name: 'value', type: 'text' }],
      }),
    ],
    extensions: [],
  };

  const viewNames = (steps: readonly Step[], kind: 'drop-view' | 'create-view'): string[] =>
    steps.flatMap((step) => (step.kind === kind ? [step.view.name] : []));

  return {
    name: 'view-column-rewrite',
    baseline,
    target,
    planChecks: [
      {
        description: 'both incompatible columns plan drop+create in identity order',
        failure: (steps) => {
          const drops = viewNames(steps, 'drop-view').join(',');
          const creates = viewNames(steps, 'create-view').join(',');
          if (drops !== 'rename_view,retype_view') return `drops: ${drops}`;
          if (creates !== 'rename_view,retype_view') return `creates: ${creates}`;
          const replaces = steps.filter((step) => step.kind === 'replace-view').length;
          return replaces === 0 ? undefined : `replace steps: ${replaces}`;
        },
      },
    ],
    checks: [
      {
        description: 'the applied rename view promotes the new column name',
        sql: viewDefinitionContains('rename_view', 'ident'),
        expected: 't',
      },
      {
        description: 'the applied retype view promotes the text type',
        sql: viewDefinitionContains('retype_view', '::text'),
        expected: 't',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import the renamed and retyped views',
        failure: (imported, source) => {
          const names = imported.model.views
            .map((candidate) => candidate.name)
            .sort()
            .join(',');
          if (names !== 'rename_view,retype_view') return `${source}: views: ${names}`;
          const rename = imported.model.views.find((candidate) => candidate.name === 'rename_view');
          if (!rename?.definition.includes('ident')) {
            return `${source}: rename_view: ${JSON.stringify(rename?.definition)}`;
          }
          const retype = imported.model.views.find((candidate) => candidate.name === 'retype_view');
          if (!retype?.definition.includes('::text')) {
            return `${source}: retype_view: ${JSON.stringify(retype?.definition)}`;
          }
          return undefined;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports are the same server-derived model',
        failure: (applied, expected) =>
          isDeepStrictEqual(applied.model, expected.model)
            ? undefined
            : `the server-derived imports differ:\n${JSON.stringify(
                {
                  changes: diff(applied.model, expected.model),
                  applied: applied.model,
                  target: expected.model,
                },
                null,
                2,
              )}`,
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['view.columns', 'view.dependsOn'],
  };
};

/**
 * Object privileges in the pg_dump forms #92 captured live. The scene dumps with `--schema-only`
 * alone so owners and ACLs survive; the setup SQL creates one mixed-case role idempotently because
 * it is applied to both databases. The model's role names stay opaque — no role objects are
 * modeled — and introspection deliberately does not run on this privilege-bearing model (#71).
 */
const objectPrivilegesScene = (): LiveScene => {
  const columns = [column('id', { type: 'integer', notNull: true })];
  const baseline = withSequences(
    [
      table('priv_t', {
        schema: 'app',
        columns,
        owner: 'postgres',
        privileges: [{ grantee: 'PUBLIC', privileges: 'ALL' }],
      }),
    ],
    [
      sequence('priv_s', {
        schema: 'app',
        dataType: 'integer',
        owner: 'postgres',
        privileges: [{ grantee: 'PUBLIC', privileges: 'ALL' }],
      }),
    ],
  );
  const target: Model = {
    ...withSequences(
      [
        table('priv_t', {
          schema: 'app',
          columns,
          owner: 'Priv App User',
          privileges: [{ grantee: 'PUBLIC', privileges: ['select'] }],
        }),
      ],
      [
        sequence('priv_s', {
          schema: 'app',
          dataType: 'integer',
          owner: 'Priv App User',
          privileges: [{ grantee: 'PUBLIC', privileges: ['usage'] }],
        }),
      ],
    ),
    defaultPrivileges: [
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'revoke',
        grants: [{ grantee: 'PUBLIC', privileges: 'ALL' }],
      },
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'grant',
        grants: [{ grantee: 'PUBLIC', privileges: ['select'] }],
      },
    ],
  };
  return {
    name: 'object-privileges',
    setupSql: [
      'DO $$ BEGIN',
      "  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'Priv App User') THEN",
      '    CREATE ROLE "Priv App User";',
      '  END IF;',
      'END $$;',
    ].join('\n'),
    dumpArgs: ['--schema-only'],
    baseline,
    target,
    importChecks: [
      {
        description: 'the import carries the target role owner and explicit grants on both objects',
        failure: (imported, source) => {
          const table = imported.model.tables.find(
            (candidate) => candidate.schema === 'app' && candidate.name === 'priv_t',
          );
          if (table === undefined) return `${source}: app.priv_t is not imported`;
          if (table.owner !== 'Priv App User')
            return `${source}: table owner ${table.owner ?? '(none)'}`;
          const names = (table.privileges ?? []).flatMap((privilege) =>
            privilege.grantee === 'PUBLIC' && typeof privilege.privileges !== 'string'
              ? [...privilege.privileges]
              : [],
          );
          if (!names.includes('select'))
            return `${source}: table privileges ${JSON.stringify(table.privileges)}`;
          const sequence = imported.model.sequences.find(
            (candidate) => candidate.schema === 'app' && candidate.name === 'priv_s',
          );
          if (sequence === undefined) return `${source}: app.priv_s is not imported`;
          if (sequence.owner !== 'Priv App User') {
            return `${source}: sequence owner ${sequence.owner ?? '(none)'}`;
          }
          const usages = (sequence.privileges ?? []).flatMap((privilege) =>
            privilege.grantee === 'PUBLIC' && typeof privilege.privileges !== 'string'
              ? [...privilege.privileges]
              : [],
          );
          return usages.includes('usage')
            ? undefined
            : `${source}: sequence privileges ${JSON.stringify(sequence.privileges)}`;
        },
      },
      {
        description: 'the import carries the default grant, with any revoke before it',
        failure: (imported, source) => {
          const scopes = imported.model.defaultPrivileges ?? [];
          const grant = scopes.find(
            (scope) =>
              scope.kind === 'grant' &&
              scope.objectType === 'table' &&
              scope.grants.some(
                (privilege) =>
                  privilege.grantee === 'PUBLIC' &&
                  typeof privilege.privileges !== 'string' &&
                  privilege.privileges.includes('select'),
              ),
          );
          if (grant === undefined) return `${source}: default scopes ${JSON.stringify(scopes)}`;
          const revoke = scopes.find((scope) => scope.kind === 'revoke');
          return revoke !== undefined && scopes.indexOf(revoke) > scopes.indexOf(grant)
            ? `${source}: a grant scope precedes its revoke`
            : undefined;
        },
      },
      {
        description: 'the import reports no owner, grant, or default-privilege skips',
        failure: (imported, source) => {
          const unexpected = imported.diagnostics
            .filter((diagnostic) => diagnostic.kind === 'skip')
            .map((diagnostic) => diagnostic.message)
            .filter((message) =>
              /GRANT|REVOKE|DEFAULT PRIVILEGES|ALTER (TABLE|SEQUENCE) .* OWNER/i.test(message),
            );
          return unexpected.length === 0 ? undefined : `${source}: ${unexpected.join(', ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'both dumps carry the same owner, grant, and default-privilege shapes',
        failure: (applied, expected) => {
          const shape = (model: Model) =>
            JSON.stringify({
              tables: model.tables.map((entry) => [
                entry.schema,
                entry.name,
                entry.owner,
                entry.privileges,
              ]),
              sequences: model.sequences.map((entry) => [
                entry.schema,
                entry.name,
                entry.owner,
                entry.privileges,
              ]),
              defaultPrivileges: model.defaultPrivileges,
            });
          return shape(applied.model) === shape(expected.model)
            ? undefined
            : `applied: ${shape(applied.model)}\ntarget: ${shape(expected.model)}`;
        },
      },
    ],
  };
};

/**
 * The target the baseline-occupancy scene refuses: PostgreSQL names the baseline's unnamed index
 * on `a` as `t_a_idx`, and this target adds an explicit index of that name on `b` without
 * dropping the original. The accepted scene instead names the new index `t_b_idx`.
 */
export const baselineOccupancyRefusedTarget = (): Model =>
  model(
    table('t', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
      indexes: [
        { unique: false, columns: ['a'] },
        { unique: false, columns: ['b'], name: 't_a_idx' },
      ],
    }),
  );

/**
 * Baseline occupancy: the baseline builds an unnamed index that the server materializes as
 * `t_a_idx`. The accepted target adds `t_b_idx` and round-trips; a plan check proves the explicit
 * twin at `t_a_idx` is refused against the baseline, and a harness falsification proves the same
 * twin would fail at apply without the guard.
 */
const baselineIndexOccupancyScene = (): LiveScene => {
  const columns = [column('a', { type: 'integer' }), column('b', { type: 'integer' })];
  const baseline = model(table('t', { columns, indexes: [{ unique: false, columns: ['a'] }] }));
  const target = model(
    table('t', {
      columns,
      indexes: [
        { unique: false, columns: ['a'] },
        { unique: false, columns: ['b'], name: 't_b_idx' },
      ],
    }),
  );

  return {
    name: 'baseline-index-occupancy',
    baseline,
    target,
    baselineChecks: [
      {
        description: 'the unnamed baseline index is materialized as t_a_idx',
        sql: indexesOf('t'),
        expected: 't_a_idx',
      },
    ],
    planChecks: [
      {
        description: 'the accepted plan creates only the non-colliding explicit index',
        failure: (steps, plan) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'create-index') return `unexpected steps: ${kinds}`;
          const names = steps
            .map((step) => (step.kind === 'create-index' ? (step.index.name ?? '<unnamed>') : ''))
            .join(',');
          if (names !== 't_b_idx') return `created: ${names}`;
          return plan.groups.length === 1 && plan.groups[0]?.transactional === true
            ? undefined
            : 'the accepted plan must be one transactional group';
        },
      },
      {
        description: 'plan checks receive the target model in their render options',
        failure: (_steps, _plan, _serverMajor, options) =>
          options?.targetModel === target
            ? undefined
            : 'render options must carry the scene target model',
      },
      {
        description: 'the explicit twin is refused against the baseline unnamed index',
        failure: (_steps, _plan, serverMajor, options) => {
          const twin = baselineOccupancyRefusedTarget();
          let refusal: string | undefined;
          try {
            renderSql(plan(baseline, twin), {
              ...options,
              baseline,
              targetVersion: serverMajor,
              targetModel: twin,
            });
          } catch (error) {
            if (!(error instanceof RenderRefusalError)) throw error;
            refusal = error.message;
          }
          const expected =
            'refusing to render: index creates on public.t would share the name "t_a_idx"' +
            ' with a baseline index: an unnamed index on (a) and an index named "t_a_idx" on (b)';
          return refusal === expected ? undefined : `refusal: ${String(refusal)}`;
        },
      },
    ],
    checks: [
      {
        description: 'the migrated database carries both the server-named and the explicit index',
        sql: indexesOf('t'),
        expected: 't_a_idx,t_b_idx',
      },
    ],
    importChecks: [
      {
        description: 'both imports carry both indexes unnamed',
        failure: (imported, source) => {
          const entry = imported.model.tables.find((candidate) => candidate.name === 't');
          if (entry === undefined) return `${source}: t is not imported`;
          const indexes = entry.indexes
            .map((index) => `${joinIndexElements(index.columns)}|${index.name ?? '<unnamed>'}`)
            .join('; ');
          // `t_b_idx` is exactly the conventional name PostgreSQL gives an index on (b), so
          // the importer canonicalizes it back to unnamed on both sides. The catalog check
          // above still pins the server-side name; this check pins the modeled shape.
          return indexes === 'a|<unnamed>; b|<unnamed>'
            ? undefined
            : `${source}: indexes: ${indexes}`;
        },
      },
    ],
  };
};

/**
 * PostgreSQL 18 unnamed not-null occupancy. The baseline's plain `NOT NULL` on `a` is
 * materialized by the server as `t_a_not_null`; a target giving `b` an explicit not-null
 * constraint of that name is refused at major 18 and accepted below it, because earlier servers
 * keep no `pg_constraint` row for the plain fact. The accepted target uses `t_b_nn_custom`, so it
 * applies and both constraints survive the round trip. The twin's refusal is a plan fact with a
 * version-specific expectation; only the accepted migration is applied to the live database.
 */
const unnamedNotNullOccupancyScene = (): LiveScene => {
  const a = column('a', { type: 'integer', notNull: true });
  const baseline = model(table('t', { columns: [a, column('b', { type: 'integer' })] }));
  const named = (name: string): Model =>
    model(
      table('t', {
        columns: [a, column('b', { type: 'integer', notNull: true, notNullName: name })],
      }),
    );
  const target = named('t_b_nn_custom');
  const twin = named('t_a_not_null');

  return {
    name: 'unnamed-not-null-occupancy',
    minServerMajor: 18,
    baseline,
    target,
    baselineChecks: [
      {
        description: 'the baseline plain NOT NULL is materialized as t_a_not_null',
        sql: constraintNames('t', 'n'),
        expected: 't_a_not_null',
      },
    ],
    planChecks: [
      {
        description: 'the accepted plan adds only the non-colliding named not-null',
        failure: (steps, migration, serverMajor) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'add-not-null') return `unexpected steps: ${kinds}`;
          const sql = renderSql(migration, { targetVersion: serverMajor, baseline });
          const expected = [
            'BEGIN;',
            'ALTER TABLE public.t ADD CONSTRAINT t_b_nn_custom NOT NULL b;',
            'COMMIT;',
            '',
          ].join('\n');
          return sql === expected ? undefined : `sql: ${JSON.stringify(sql)}`;
        },
      },
      {
        description: 'a twin of the synthesized name is refused on 18 and accepted below',
        failure: (_steps, _migration, serverMajor) => {
          let refusal: string | undefined;
          try {
            renderSql(plan(baseline, twin), {
              baseline,
              targetVersion: serverMajor,
              targetModel: twin,
            });
          } catch (error) {
            if (!(error instanceof RenderRefusalError)) throw error;
            refusal = error.message;
          }
          const expected =
            serverMajor >= 18
              ? 'refusing to render: constraint creates on public.t would share the name ' +
                '"t_a_not_null" with a baseline constraint: a not-null constraint on column a ' +
                'and a not-null constraint named "t_a_not_null" on column b'
              : undefined;
          return refusal === expected ? undefined : `refusal: ${String(refusal)}`;
        },
      },
    ],
    checks: [
      {
        description: 'the migrated database carries both not-null constraints',
        sql: constraintNames('t', 'n'),
        expected: 't_a_not_null,t_b_nn_custom',
      },
    ],
    importChecks: [
      {
        description: 'both dumps carry the plain fact unnamed and the explicit one named',
        failure: (imported, source) => {
          const entry = imported.model.tables.find((candidate) => candidate.name === 't');
          if (entry === undefined) return `${source}: t is not imported`;
          const facts = entry.columns
            .map(
              (entryColumn) =>
                `${entryColumn.name}:${String(entryColumn.notNull)}:${String(entryColumn.notNullName)}`,
            )
            .join(' ');
          return facts === 'a:true:undefined b:true:t_b_nn_custom'
            ? undefined
            : `${source}: columns: ${facts}`;
        },
      },
    ],
  };
};

/**
 * Comment-target collision refusal. The scene itself is two identical simple models, so the live
 * migration is empty and the pinned refusal is a pure plan fact. A twin plan pairs a comment on
 * t1's unnamed index — resolved to `t1_a_idx` — with a target-only table t2 whose explicit index
 * claims `t1_a_idx` on (b). Rendering the twin without a baseline refuses via the comment-target
 * guard at every supported major; only the claim from t2 exists, so no two-create collision can
 * win first.
 */
const commentTargetCollisionRefusalScene = (): LiveScene => {
  const plain = model(
    table('comment_target_probe', { columns: [column('id', { type: 'integer' })] }),
  );
  const baselineTwin = model(
    table('t1', {
      columns: [column('a', { type: 'integer' })],
      indexes: [{ unique: false, columns: ['a'] }],
    }),
  );
  const targetTwin = model(
    table('t1', {
      columns: [column('a', { type: 'integer' })],
      indexes: [{ unique: false, columns: ['a'], comment: 'note' }],
    }),
    table('t2', {
      columns: [column('b', { type: 'integer' })],
      indexes: [{ unique: false, columns: ['b'], name: 't1_a_idx' }],
    }),
  );

  return {
    name: 'comment-target-collision-refusal',
    baseline: plain,
    target: plain,
    planChecks: [
      {
        description: 'a comment target colliding with a same-named index create is refused exactly',
        failure: (_steps, _plan, serverMajor) => {
          let refusal: string | undefined;
          try {
            renderSql(plan(baselineTwin, targetTwin), { targetVersion: serverMajor });
          } catch (error) {
            if (!(error instanceof RenderRefusalError)) throw error;
            refusal = error.message;
          }
          const expected =
            'refusing to render: index creates on public.t1 would share the name "t1_a_idx": ' +
            'an index named "t1_a_idx" on (b) and a comment on index "t1_a_idx"';
          return refusal === expected ? undefined : `refusal: ${String(refusal)}`;
        },
      },
    ],
  };
};

/**
 * Row-level-security round trip. The baseline has two policies and RLS enabled but not forced;
 * the target changes one policy, removes the other, adds a third, and flips both state bits. All
 * policies are `PUBLIC`, so the scene needs no database roles. Its `introspection` assertion is
 * `matches-import`: the catalog read returns the target's policies and RLS bits and deep-equals
 * the applied dump's import, backed by the raw-SQL `pg_policy`/`pg_class` checks and the import
 * checks on both dumps.
 */
const rowLevelSecurityScene = (): LiveScene => {
  const id = column('id', { type: 'integer' });
  const keep: Policy = {
    name: 'keep_policy',
    command: 'select',
    permissive: true,
    roles: [],
    using: 'id > 0',
  };
  const dropped: Policy = {
    name: 'drop_policy',
    command: 'all',
    permissive: true,
    roles: [],
    using: 'id >= 0',
  };
  const baseline = model(
    table('accounts', {
      columns: [id],
      policies: [dropped, keep],
      rowLevelSecurity: { enabled: true, forced: false },
    }),
  );
  const target = model(
    table('accounts', {
      columns: [id],
      policies: [
        {
          name: 'add_policy',
          command: 'insert',
          permissive: false,
          roles: [],
          withCheck: 'id < 100',
        },
        { ...keep, using: 'id > 1' },
      ],
      rowLevelSecurity: { enabled: false, forced: true },
    }),
  );
  const beforeFacts = 'drop_policy|*|t|t|t|f,keep_policy|r|t|t|t|f';
  const afterFacts = 'add_policy|a|f|t|f|t,keep_policy|r|t|t|t|f';

  return {
    name: 'row-level-security',
    baseline,
    target,
    baselineChecks: [
      {
        description: 'the baseline carries its two PUBLIC policies',
        sql: policyFactsOf('accounts'),
        expected: beforeFacts,
      },
      {
        description: 'the baseline enables RLS without forcing it',
        sql: rowSecurityFlagsOf('accounts'),
        expected: 't|f',
      },
    ],
    targetChecks: [
      {
        description: 'the target build carries the added, changed, and removed policy rows',
        sql: policyFactsOf('accounts'),
        expected: afterFacts,
      },
      {
        description: 'the target build disables RLS and forces it',
        sql: rowSecurityFlagsOf('accounts'),
        expected: 'f|t',
      },
    ],
    planChecks: [
      {
        description:
          'one transactional phase holds the negative bit, the drops, the creates, and the positive bit',
        failure: (steps, planned) => {
          const kinds = steps.map((step) => step.kind).join(',');
          const expected =
            'alter-row-level-security,drop-policy,alter-policy,' +
            'create-policy,alter-row-level-security';
          if (kinds !== expected) return `unexpected steps: ${kinds}`;
          const first = steps[0];
          const last = steps[steps.length - 1];
          if (
            first?.kind !== 'alter-row-level-security' ||
            first.field !== 'enabled' ||
            first.value !== false
          ) {
            return 'the first step must disable RLS';
          }
          if (
            last?.kind !== 'alter-row-level-security' ||
            last.field !== 'forced' ||
            last.value !== true
          ) {
            return 'the last step must force RLS';
          }
          if (planned.policyRefusal !== undefined) {
            return 'the scene must not trigger a policy-phase refusal';
          }
          return planned.groups.length === 1 && planned.groups[0]?.transactional === true
            ? undefined
            : 'every policy step must stay in one transactional group';
        },
      },
    ],
    checks: [
      {
        description: 'the migration leaves exactly the target policies in pg_policy',
        sql: policyFactsOf('accounts'),
        expected: afterFacts,
      },
      {
        description: 'the migration flips both pg_class row-security flags',
        sql: rowSecurityFlagsOf('accounts'),
        expected: 'f|t',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import the same policies and the same RLS bits',
        failure: (imported, source) => {
          const entry = imported.model.tables.find((candidate) => candidate.name === 'accounts');
          if (entry === undefined) return `${source}: accounts is not imported`;
          const names = entry.policies.map((policy) => policy.name).join(',');
          if (names !== 'add_policy,keep_policy') return `${source}: policies: ${names}`;
          const bits = entry.rowLevelSecurity;
          if (bits === undefined || bits.enabled !== false || bits.forced !== true) {
            return `${source}: rowLevelSecurity: ${JSON.stringify(bits)}`;
          }
          return undefined;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * In-place `ALTER POLICY` round trip. The baseline's single-role policy gains a second named role
 * and a new USING expression while its name, command, permissive flag, WITH CHECK and RLS bits
 * stay put, so the diff is one in-place step with no default-deny window. Its primary
 * discriminator is the rendered SQL: `ALTER POLICY` for the named policy and no
 * `DROP POLICY`/`CREATE POLICY` for it. The catalog then proves the same `pg_policy` row before
 * and after in the one applied database — the captured OID is unchanged while `polroles` and both
 * `pg_get_expr` values match the target build's — so a no-op cannot pass. The target roles are
 * declared `alter_policy_reader, alter_policy_auditor` while `setupSql` creates the auditor role
 * before the reader, so role OID order differs from declared order and an OID-sorted read would
 * fail the raw catalog checks (`roleNamesSql` with `WITH ORDINALITY` and the captured
 * `polroles::text` pin `alter_policy_reader,alter_policy_auditor` against auditor-first role
 * creation). `pg_dump` emits the `TO` list through an unordered `pg_roles` subselect, so a dump
 * import preserves the dump text order rather than `polroles` order; the scene therefore declares
 * `introspectionIgnore: ['policy.roleOrder']` and its import check compares role membership
 * order-insensitively. The modeled subset has no version floor (PG13+).
 */
const alterPolicyInPlaceScene = (): LiveScene => {
  const tableName = 'accounts';
  const policyName = 'reader_policy';
  const roleName = 'alter_policy_reader';
  const auditorRoleName = 'alter_policy_auditor';
  const relation = `public.${tableName}`;
  const policyWhere = `polrelid = '${relation}'::regclass and polname = '${policyName}'`;
  const oidSql = `select oid::text from pg_catalog.pg_policy where ${policyWhere}`;
  const nameSql = `select polname from pg_catalog.pg_policy where ${policyWhere}`;
  const rolesSql = `select polroles::text from pg_catalog.pg_policy where ${policyWhere}`;
  const roleNamesSql =
    `select coalesce((select string_agg(pg_catalog.pg_get_userbyid(r), ',' order by ord)` +
    ` from unnest(polroles) with ordinality as t(r, ord)), '')` +
    ` from pg_catalog.pg_policy where ${policyWhere}`;
  const namedRolesSql =
    `select case when polroles <> '{0}'::oid[] then 't' else 'f' end` +
    ` from pg_catalog.pg_policy where ${policyWhere}`;
  const qualSql = `select pg_catalog.pg_get_expr(polqual, polrelid) from pg_catalog.pg_policy where ${policyWhere}`;
  const withCheckSql =
    `select pg_catalog.pg_get_expr(polwithcheck, polrelid)` +
    ` from pg_catalog.pg_policy where ${policyWhere}`;
  const roleSetup = (role: string): string =>
    'DO $do$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ' +
    `'${role}') THEN EXECUTE 'CREATE ROLE ${role}'; END IF; END $do$;`;

  const policy: Policy = {
    name: policyName,
    command: 'all',
    permissive: true,
    roles: [roleName],
    using: 'id > 0',
    withCheck: 'id < 100',
  };
  const baseline = model(
    table(tableName, {
      columns: [column('id', { type: 'integer' })],
      policies: [policy],
      rowLevelSecurity: { enabled: true, forced: false },
    }),
  );
  const target = model(
    table(tableName, {
      columns: [column('id', { type: 'integer' })],
      policies: [{ ...policy, roles: [roleName, auditorRoleName], using: 'id > 1' }],
      rowLevelSecurity: { enabled: true, forced: false },
    }),
  );

  return {
    name: 'alter-policy-in-place',
    baseline,
    target,
    setupSql: [roleSetup(auditorRoleName), roleSetup(roleName)].join('\n'),
    baselineChecks: [
      {
        description: 'capture the policy OID before the migration',
        sql: oidSql,
        captureAs: 'beforeOid',
      },
      {
        description: 'the baseline names the policy with a named role',
        sql: namedRolesSql,
        expected: 't',
      },
      {
        description: 'the baseline policy carries exactly the reader role',
        sql: roleNamesSql,
        expected: roleName,
      },
      {
        description: 'the baseline enables RLS without forcing it',
        sql: rowSecurityFlagsOf(tableName),
        expected: 't|f',
      },
    ],
    targetChecks: [
      {
        description: 'capture the target roles, USING, and WITH CHECK from the target database',
        sql: rolesSql,
        captureAs: 'targetRoles',
      },
      {
        description: 'the target policy carries the declared multi-role order',
        sql: roleNamesSql,
        expected: `${roleName},${auditorRoleName}`,
      },
      {
        description: 'capture the target USING expression',
        sql: qualSql,
        captureAs: 'targetQual',
      },
      {
        description: 'capture the target WITH CHECK expression',
        sql: withCheckSql,
        captureAs: 'targetWithCheck',
      },
      {
        description: 'the target keeps RLS enabled without forcing it',
        sql: rowSecurityFlagsOf(tableName),
        expected: 't|f',
      },
    ],
    planChecks: [
      {
        description: 'one transactional step rewrites the policy in place',
        failure: (steps, planned) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'alter-policy') return `unexpected steps: ${kinds}`;
          if (planned.policyRefusal !== undefined) return 'the in-place rewrite was refused';
          return planned.groups.length === 1 && planned.groups[0]?.transactional === true
            ? undefined
            : 'the in-place step must be transactional';
        },
      },
      {
        description: 'the SQL alters the named policy without dropping or creating it',
        failure: (steps, planned, serverMajor, options) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'alter-policy') return `unexpected steps: ${kinds}`;
          const sql = renderSql(planned, options ?? { targetVersion: serverMajor });
          if (!sql.includes(`ALTER POLICY ${policyName} ON ${relation}`)) {
            return `no in-place ALTER POLICY: ${sql}`;
          }
          if (!sql.includes(`TO ${roleName}, ${auditorRoleName}`)) {
            return `the ALTER POLICY does not carry the declared role order: ${sql}`;
          }
          if (new RegExp(`DROP\\s+POLICY\\s+${policyName}\\b`, 'i').test(sql)) {
            return `DROP POLICY rendered: ${sql}`;
          }
          if (new RegExp(`CREATE\\s+POLICY\\s+${policyName}\\b`, 'i').test(sql)) {
            return `CREATE POLICY rendered: ${sql}`;
          }
          return undefined;
        },
      },
    ],
    checks: [
      {
        description: 'the policy keeps the exact OID it had before the migration',
        sql: oidSql,
        expected: (captured) => captured.get('beforeOid') ?? '<beforeOid was not captured>',
      },
      {
        description: 'the migrated policy keeps its name',
        sql: nameSql,
        expected: policyName,
      },
      {
        description: 'the migrated policy carries the target named roles',
        sql: namedRolesSql,
        expected: 't',
      },
      {
        description: 'the migrated policy carries the declared multi-role order',
        sql: roleNamesSql,
        expected: `${roleName},${auditorRoleName}`,
      },
      {
        description: 'the migrated policy carries the exact target role list',
        sql: rolesSql,
        expected: (captured) => captured.get('targetRoles') ?? '<targetRoles was not captured>',
      },
      {
        description: 'the migrated policy carries the target USING expression',
        sql: qualSql,
        expected: (captured) => captured.get('targetQual') ?? '<targetQual was not captured>',
      },
      {
        description: 'the migrated policy carries the target WITH CHECK expression',
        sql: withCheckSql,
        expected: (captured) =>
          captured.get('targetWithCheck') ?? '<targetWithCheck was not captured>',
      },
      {
        description: 'the migration leaves RLS enabled without forcing it',
        sql: rowSecurityFlagsOf(tableName),
        expected: 't|f',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import the rewritten policy and the unchanged RLS bits',
        failure: (imported, source) => {
          const entry = imported.model.tables.find((candidate) => candidate.name === tableName);
          if (entry === undefined) return `${source}: ${tableName} is not imported`;
          const policies = entry.policies;
          if (policies.length !== 1) return `${source}: policies: ${JSON.stringify(policies)}`;
          const found = policies[0];
          // pg_dump emits a policy's TO list through an unordered pg_roles subselect, so the
          // imported role order is arbitrary; compare exact membership, not order.
          const importedRoles = [...(found?.roles ?? [])].sort().join(',');
          const expectedRoles = [roleName, auditorRoleName].sort().join(',');
          // pg_get_expr deparses the clause with its own parens and pg_dump writes
          // `USING ((id > 1))`; the importer strips exactly one paren pair.
          if (
            found?.name !== policyName ||
            found.command !== 'all' ||
            found.permissive !== true ||
            importedRoles !== expectedRoles ||
            found.using !== '(id > 1)' ||
            found.withCheck !== '(id < 100)'
          ) {
            return `${source}: policy: ${JSON.stringify(found)}`;
          }
          const bits = entry.rowLevelSecurity;
          if (bits?.enabled !== true || bits.forced !== false) {
            return `${source}: rowLevelSecurity: ${JSON.stringify(bits)}`;
          }
          return undefined;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports deep-equal on the rewritten policy',
        failure: (applied, target) => {
          const pick = (result: ReadResult<Model, Diagnostic>) => {
            const entry = result.model.tables.find((candidate) => candidate.name === tableName);
            return {
              policies: entry?.policies,
              rowLevelSecurity: entry?.rowLevelSecurity,
            };
          };
          const left = pick(applied);
          const right = pick(target);
          return isDeepStrictEqual(left, right)
            ? undefined
            : `applied: ${JSON.stringify(left)} — target: ${JSON.stringify(right)}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['policy.roleOrder'],
  };
};

/**
 * Generated-column and table-storage-parameter round trip. The baseline has three reloptions; the
 * target changes two, drops the third, and adds a STORED generated column whose expression is
 * opaque text. STORED keeps the scene portable across PostgreSQL 13 and 18 — PG18's VIRTUAL form
 * is not claimed here. The catalog checks pin `attgenerated`, the deparsed expression, and the
 * table's `reloptions`, sorted so the server's array order cannot fail them. `pg_dump` excludes
 * generated columns from its data COPY list, so the round-trip evidence here is the schema dump's
 * two imports plus those catalog facts, not a copied value. Catalog introspection is deliberately
 * omitted: catalog parity for these attributes is deferred.
 */
const persistenceAttributesScene = (): LiveScene => {
  const tableName = 'events';
  const generatedName = 'derived';
  const relation = `public.${tableName}`;
  const generatedFlagSql = `select attgenerated from pg_attribute where attrelid = '${relation}'::regclass and attname = '${generatedName}' and attnum > 0 and not attisdropped`;
  const generationExpressionSql =
    `select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d ` +
    `where d.adrelid = '${relation}'::regclass and d.adnum = ` +
    `(select attnum from pg_attribute where attrelid = d.adrelid and attname = '${generatedName}')`;
  const relOptionsSql =
    `select string_agg(option, ',' order by option) from pg_class, ` +
    `unnest(reloptions) as option where pg_class.oid = '${relation}'::regclass`;
  const baseline = model(
    table(tableName, {
      columns: [column('id', { type: 'integer', notNull: true })],
      storageParameters: {
        autovacuum_enabled: 'true',
        fillfactor: '70',
        parallel_workers: '2',
      },
    }),
  );
  const target = model(
    table(tableName, {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column(generatedName, {
          type: 'integer',
          generated: { expression: 'abs(id)', stored: true },
        }),
      ],
      storageParameters: { autovacuum_enabled: 'false', fillfactor: '80' },
    }),
  );
  const targetOptions = 'autovacuum_enabled=false,fillfactor=80';
  return {
    name: 'persistence-attributes',
    baseline,
    target,
    planChecks: [
      {
        description: 'the generated column is added and the storage alter sets before it resets',
        failure: (steps) => {
          const kinds = steps.map((step) => step.kind).join(',');
          if (kinds !== 'add-column,alter-storage-parameters') return `steps: ${kinds}`;
          const step = steps[1];
          if (step?.kind !== 'alter-storage-parameters') return `step kind: ${String(step?.kind)}`;
          const set = Object.keys(step.set).sort().join(',');
          if (set !== 'autovacuum_enabled,fillfactor') return `set: ${set}`;
          const reset = step.reset.join(',');
          return reset === 'parallel_workers' ? undefined : `reset: ${reset}`;
        },
      },
    ],
    checks: [
      {
        description: 'the migration adds a STORED generated column',
        sql: generatedFlagSql,
        expected: 's',
      },
      {
        description: 'the generation expression is deparsed as the opaque target text',
        sql: generationExpressionSql,
        expected: 'abs(id)',
      },
      {
        description: 'the migration leaves exactly the target reloptions, in sorted order',
        sql: relOptionsSql,
        expected: targetOptions,
      },
    ],
    importChecks: [
      {
        description: 'both dumps import the generated descriptor and the target reloptions',
        failure: (imported, source) => {
          const entry = imported.model.tables.find((candidate) => candidate.name === tableName);
          if (entry === undefined) return `${source}: ${tableName} is not imported`;
          const generated = entry.columns.find(
            (candidate) => candidate.name === generatedName,
          )?.generated;
          if (generated?.expression !== 'abs(id)' || generated.stored !== true) {
            return `${source}: generated: ${JSON.stringify(generated)}`;
          }
          const parameters = entry.storageParameters;
          if (parameters === undefined) return `${source}: storageParameters is absent`;
          const actual = Object.keys(parameters)
            .sort()
            .map((key) => `${key}=${parameters[key]}`)
            .join(',');
          return actual === targetOptions ? undefined : `${source}: reloptions: ${actual}`;
        },
      },
    ],
  };
};

/**
 * Routine round trip: two functions and a procedure in the baseline; the target replaces the
 * first function's body, volatility, and comment and the procedure's body, and keeps the SETOF
 * function so its set-returning flag round-trips. The scene dumps with `--schema-only` because
 * the catalog read states the routine owner, which the default `--no-owner` dump would not
 * carry; ACLs stay the default on both sides, so no ACL statement is dumped and the catalog
 * states none (a NULL `proacl` is PUBLIC's implicit EXECUTE).
 */
const programmableRoutinesScene = (): LiveScene => {
  const calculate = (fields: Partial<Routine> = {}): Routine =>
    routine('calculate', {
      args: ['pg_catalog.int4'],
      parameters: [{ mode: 'in', name: 'value', type: 'integer' }],
      language: 'sql',
      returnType: 'integer',
      body: '$$ SELECT value + 1 $$',
      ...fields,
    });
  const logEvent = (body: string): Routine =>
    routine('log_event', {
      kind: 'procedure',
      args: ['pg_catalog.text'],
      parameters: [{ mode: 'in', name: 'note', type: 'text' }],
      language: 'plpgsql',
      body,
    });
  const series = (): Routine =>
    routine('series', {
      language: 'sql',
      returnType: 'SETOF integer',
      body: '$$ SELECT generate_series(1, 2) $$',
    });
  const baselineRoutines = [
    calculate(),
    logEvent(`$$ BEGIN RAISE NOTICE '%', 'created'; END $$`),
    series(),
  ];
  /** The identity spelling the model states, sorted: the expected import signature list. */
  const signatures = (routines: readonly Routine[]): string =>
    routines
      .map((candidate) => `${candidate.schema}.${candidate.name}(${candidate.args.join(',')})`)
      .sort()
      .join(',');

  return {
    name: 'programmable-routines',
    dumpArgs: ['--schema-only'],
    baseline: withProgrammable(model(), { routines: baselineRoutines }),
    target: withProgrammable(model(), {
      routines: [
        calculate({ body: '$$ SELECT value + 2 $$', volatility: 'immutable', comment: 'adds two' }),
        logEvent(`$$ BEGIN RAISE NOTICE '%', 'updated'; END $$`),
        series(),
      ],
    }),
    checks: [
      {
        description: 'the migrated function adds two',
        sql: 'select public.calculate(1)',
        expected: '3',
      },
      {
        description: 'the migrated function is immutable',
        sql: "select provolatile from pg_proc where oid = 'public.calculate(integer)'::regprocedure",
        expected: 'i',
      },
      {
        description: 'the migrated function carries its comment',
        sql: "select obj_description('public.calculate(integer)'::regprocedure, 'pg_proc')",
        expected: 'adds two',
      },
      {
        description: 'the replaced procedure survives',
        sql: "select count(*) from pg_proc where oid = 'public.log_event(text)'::regprocedure",
        expected: '1',
      },
      {
        description: 'the SETOF function keeps its set-returning flag',
        sql: "select proretset from pg_proc where oid = 'public.series()'::regprocedure",
        expected: 't',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import two functions and one procedure with their signatures',
        failure: (imported, source) => {
          const routines = imported.model.routines ?? [];
          const spelled = signatures(routines);
          if (spelled !== signatures(baselineRoutines)) {
            return `${source}: routines: ${spelled}`;
          }
          const procedure = routines.find((candidate) => candidate.name === 'log_event');
          return procedure?.kind === 'procedure'
            ? undefined
            : `${source}: log_event kind: ${JSON.stringify(procedure?.kind)}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * Trigger round trip: a plpgsql trigger function and a BEFORE INSERT OR UPDATE OF note row
 * trigger in the baseline; the target changes the function body and adds a second trigger with
 * a WHEN condition. The default dump flags keep owners and ACLs out, so the catalog's routine
 * owner and ACL facts are the ignored ones; the triggers themselves and their comments are
 * compared in full.
 */
const programmableTriggersScene = (): LiveScene => {
  const events = table('events', {
    columns: [column('id', { type: 'integer' }), column('note')],
  });
  const stamp = (body: string): Routine =>
    routine('stamp', { body, language: 'plpgsql', returnType: 'trigger' });
  const stampNote = (): Trigger =>
    trigger('events', 'stamp_note', identity('stamp'), {
      timing: 'before',
      events: ['insert', 'update'],
      level: 'row',
      columns: ['note'],
    });
  const guardNote = (): Trigger =>
    trigger('events', 'guard_note', identity('stamp'), {
      timing: 'before',
      events: ['update'],
      level: 'row',
      when: '(new.note IS NOT NULL)',
    });

  return {
    name: 'programmable-triggers',
    baseline: withProgrammable(model(events), {
      routines: [`$$ BEGIN NEW.note := upper(NEW.note); RETURN NEW; END $$`].map((body) =>
        stamp(body),
      ),
      triggers: [stampNote()],
    }),
    target: withProgrammable(model(events), {
      routines: [stamp(`$$ BEGIN NEW.note := lower(NEW.note); RETURN NEW; END $$`)],
      triggers: [stampNote(), guardNote()],
    }),
    probes: [
      "INSERT INTO public.events (id, note) VALUES (1, 'AbC');",
      "INSERT INTO public.events (id, note) VALUES (2, 'DeF');",
    ],
    checks: [
      {
        description: 'both triggers exist on the table',
        sql:
          "select count(*) from pg_trigger where tgrelid = 'public.events'::regclass" +
          " and tgname in ('stamp_note', 'guard_note')",
        expected: '2',
      },
      {
        description: 'the replaced function lowercases the note',
        sql: "select string_agg(note, ',' order by id) from public.events",
        expected: 'abc,def',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import the two triggers, the WHEN text, and the routine',
        failure: (imported, source) => {
          const triggers = imported.model.triggers ?? [];
          const names = triggers
            .map((candidate) => candidate.name)
            .sort()
            .join(',');
          if (names !== 'guard_note,stamp_note') return `${source}: triggers: ${names}`;
          const guard = triggers.find((candidate) => candidate.name === 'guard_note');
          if (guard?.when !== '(new.note IS NOT NULL)') {
            return `${source}: guard when: ${JSON.stringify(guard?.when)}`;
          }
          const stamp = imported.model.routines?.find((candidate) => candidate.name === 'stamp');
          return stamp?.returnType === 'trigger'
            ? undefined
            : `${source}: stamp return type: ${JSON.stringify(stamp?.returnType)}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports deep-equal on the triggers',
        failure: (applied, target) =>
          isDeepStrictEqual(applied.model.triggers, target.model.triggers)
            ? undefined
            : `applied: ${JSON.stringify(applied.model.triggers)} — target: ${JSON.stringify(
                target.model.triggers,
              )}`,
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['routine.owner', 'routine.privileges'],
  };
};

/**
 * Rule round trip: two DO INSTEAD NOTHING rules, an insert rule and an UPDATE rule with a
 * WHERE clause; the target comments the first and widens the second's WHERE. PostgreSQL
 * discards an action-free rule that is not INSTEAD, so INSTEAD NOTHING is the only modeled
 * form and the round trip pins the WHERE text the server deparses. No routines exist, so the
 * whole model is compared by introspection.
 */
const programmableRulesScene = (): LiveScene => {
  const audit = table('audit', { columns: [column('id', { type: 'integer' })] });
  const skipInsert = (fields: Partial<Rule> = {}): Rule =>
    rule('audit', 'skip_insert', { event: 'insert', ...fields });
  const redirectUpdate = (where: string): Rule =>
    rule('audit', 'redirect_update', { event: 'update', where });

  return {
    name: 'programmable-rules',
    baseline: withProgrammable(model(audit), {
      rules: [skipInsert(), redirectUpdate('(new.id > 0)')],
    }),
    target: withProgrammable(model(audit), {
      rules: [skipInsert({ comment: 'audited' }), redirectUpdate('(new.id > 10)')],
    }),
    checks: [
      {
        description: 'the rules carry the target shapes, both INSTEAD',
        sql:
          "select string_agg(rulename || ':' || ev_type::text || ':' || is_instead::text, ',' order by rulename)" +
          ' from pg_rewrite r join pg_class c on c.oid = r.ev_class' +
          " where c.oid = 'public.audit'::regclass",
        expected: 'redirect_update:2:true,skip_insert:3:true',
      },
      {
        description: 'the target comment lands on the rule',
        sql:
          "select obj_description(oid, 'pg_rewrite') from pg_rewrite" +
          " where rulename = 'skip_insert'",
        expected: 'audited',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import both rules with their deparsed WHERE text',
        failure: (imported, source) => {
          const rules = imported.model.rules ?? [];
          const names = rules
            .map((candidate) => candidate.name)
            .sort()
            .join(',');
          if (names !== 'redirect_update,skip_insert') return `${source}: rules: ${names}`;
          const redirect = rules.find((candidate) => candidate.name === 'redirect_update');
          return redirect?.where === '(new.id > 10)'
            ? undefined
            : `${source}: redirect where: ${JSON.stringify(redirect?.where)}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports deep-equal on the rules',
        failure: (applied, target) =>
          isDeepStrictEqual(applied.model.rules, target.model.rules)
            ? undefined
            : `applied: ${JSON.stringify(applied.model.rules)} — target: ${JSON.stringify(
                target.model.rules,
              )}`,
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * Routine privilege round trip: the baseline function holds the default ACL, and the target
 * revokes PUBLIC's implicit EXECUTE and grants EXECUTE to a role. `--schema-only` keeps owners
 * and ACLs in the dump; the target model carries the marker and the grant, so the migration
 * renders `REVOKE ALL … FROM PUBLIC` and `GRANT ALL … TO app_user` and the applied database's
 * `proacl` is no longer NULL. Introspection compares the catalog's ACL-derived privileges with
 * the dump import's, which is the marker's round-trip proof.
 */
const programmablePrivilegesScene = (): LiveScene => {
  const role = 'app_user';
  const secure = (fields: Partial<Routine> = {}): Routine =>
    routine('secure', {
      language: 'sql',
      returnType: 'integer',
      body: '$$ SELECT 1 $$',
      ...fields,
    });

  return {
    name: 'programmable-privileges',
    setupSql: [
      'DO $$ BEGIN',
      `  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN`,
      `    CREATE ROLE ${role};`,
      '  END IF;',
      'END $$;',
    ].join('\n'),
    dumpArgs: ['--schema-only'],
    baseline: withProgrammable(model(), { routines: [secure()] }),
    target: withProgrammable(model(), {
      routines: [
        secure({
          privileges: [
            { grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' },
            { grantee: role, privileges: ['execute'], action: 'grant' },
          ],
        }),
      ],
    }),
    checks: [
      {
        description: 'the applied ACL holds the owner and the granted role, not PUBLIC',
        sql:
          "select string_agg(name, ',' order by name) from (select case when acl.grantee = 0" +
          " then 'PUBLIC' else pg_get_userbyid(acl.grantee) end as name" +
          " from pg_proc, aclexplode(proacl) acl where oid = 'public.secure()'::regprocedure) entries",
        expected: 'app_user,postgres',
      },
      {
        description: 'the granted role can execute the function',
        sql: `select has_function_privilege('${role}', 'public.secure()', 'execute')`,
        expected: 't',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import the revoke marker and the grant',
        failure: (imported, source) => {
          const privileges = imported.model.routines?.[0]?.privileges ?? [];
          const marker = privileges.some(
            (privilege) => privilege.action === 'revoke' && privilege.grantee === 'PUBLIC',
          );
          const grant = privileges.some(
            (privilege) => privilege.action === 'grant' && privilege.grantee === role,
          );
          if (!marker) return `${source}: no PUBLIC revoke marker: ${JSON.stringify(privileges)}`;
          return grant ? undefined : `${source}: no ${role} grant: ${JSON.stringify(privileges)}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports deep-equal on the routine privileges',
        failure: (applied, target) =>
          isDeepStrictEqual(
            applied.model.routines?.[0]?.privileges,
            target.model.routines?.[0]?.privileges,
          )
            ? undefined
            : `applied: ${JSON.stringify(applied.model.routines?.[0]?.privileges)}` +
              ` — target: ${JSON.stringify(target.model.routines?.[0]?.privileges)}`,
      },
    ],
    introspection: { assert: 'matches-import' },
  };
};

/**
 * Comment round trip for all three programmable families: the target comments a routine, a
 * trigger, and a rule, and the migration renders one COMMENT ON per family. Comments are
 * dumped regardless of the owner/privilege flags, so the default flags suffice and only the
 * catalog's routine owner/ACL facts are ignored.
 */
const programmableCommentsScene = (): LiveScene => {
  const noted = table('noted', { columns: [column('id', { type: 'integer' })] });
  const annotate = (comment?: string): Routine =>
    routine('annotate', {
      body: '$$ BEGIN RETURN NEW; END $$',
      language: 'plpgsql',
      returnType: 'trigger',
      ...(comment === undefined ? {} : { comment }),
    });
  const stampRow = (comment?: string): Trigger =>
    trigger('noted', 'stamp_row', identity('annotate'), {
      timing: 'before',
      level: 'row',
      ...(comment === undefined ? {} : { comment }),
    });
  const skipInsert = (comment?: string): Rule =>
    rule('noted', 'skip_insert', { ...(comment === undefined ? {} : { comment }) });

  return {
    name: 'programmable-comments',
    baseline: withProgrammable(model(noted), {
      routines: [annotate()],
      triggers: [stampRow()],
      rules: [skipInsert()],
    }),
    target: withProgrammable(model(noted), {
      routines: [annotate('routine note')],
      triggers: [stampRow('trigger note')],
      rules: [skipInsert('rule note')],
    }),
    checks: [
      {
        description: 'the routine comment is stored on pg_proc',
        sql: "select obj_description('public.annotate()'::regprocedure, 'pg_proc')",
        expected: 'routine note',
      },
      {
        description: 'the trigger comment is stored on pg_trigger',
        sql: "select obj_description(oid, 'pg_trigger') from pg_trigger where tgname = 'stamp_row'",
        expected: 'trigger note',
      },
      {
        description: 'the rule comment is stored on pg_rewrite',
        sql: "select obj_description(oid, 'pg_rewrite') from pg_rewrite where rulename = 'skip_insert'",
        expected: 'rule note',
      },
    ],
    importChecks: [
      {
        description: 'both dumps import all three comments',
        failure: (imported, source) => {
          const routineComment = imported.model.routines?.[0]?.comment;
          const triggerComment = imported.model.triggers?.[0]?.comment;
          const ruleComment = imported.model.rules?.[0]?.comment;
          return routineComment === 'routine note' &&
            triggerComment === 'trigger note' &&
            ruleComment === 'rule note'
            ? undefined
            : `${source}: comments: ${JSON.stringify({
                routine: routineComment,
                trigger: triggerComment,
                rule: ruleComment,
              })}`;
        },
      },
    ],
    introspection: { assert: 'matches-import' },
    introspectionIgnore: ['routine.owner', 'routine.privileges'],
  };
};

/**
 * Programmable refusals: setup SQL installs the forms the model refuses or skips by name on
 * both databases, so both dumps carry the same markers and the final diff stays empty. A
 * trigger with arguments and an INSTEAD OF view trigger keep named `unsupportedForms` on their
 * drafts; an action-bearing rule keeps its refusal; an aggregate is skipped by the importer.
 * No introspection: refusal marker positions are server deparse offsets, which the catalog
 * read cannot reproduce (it records a position-less placeholder).
 */
const programmableRefusalsScene = (): LiveScene => {
  const plain = model(table('refusal_probe', { columns: [column('id', { type: 'integer' })] }));
  return {
    name: 'programmable-refusals',
    setupSql: [
      'CREATE TABLE public.refuse_t (id integer);',
      'CREATE VIEW public.refuse_v AS SELECT id FROM public.refuse_t;',
      'CREATE FUNCTION public.refuse_fn() RETURNS trigger LANGUAGE plpgsql',
      'AS $$ BEGIN RETURN NEW; END $$;',
      'CREATE TRIGGER refuse_args AFTER INSERT ON public.refuse_t',
      "FOR EACH ROW EXECUTE FUNCTION public.refuse_fn('one');",
      'CREATE TRIGGER refuse_instead INSTEAD OF INSERT ON public.refuse_v',
      'FOR EACH ROW EXECUTE FUNCTION public.refuse_fn();',
      'CREATE RULE refuse_action AS ON INSERT TO public.refuse_t',
      'DO ALSO INSERT INTO public.refuse_t VALUES (NEW.id);',
      'CREATE AGGREGATE public.refuse_agg(integer) (SFUNC = int4pl, STYPE = integer);',
    ].join('\n'),
    baseline: plain,
    target: plain,
    importChecks: [
      {
        description: 'both dumps keep the named trigger, rule, and aggregate dispositions',
        failure: (imported, source) => {
          const triggerForms = (imported.model.triggers ?? [])
            .map(
              (candidate) =>
                `${candidate.name}:${(candidate.unsupportedForms ?? [])
                  .map((form) => form.form)
                  .join('+')}`,
            )
            .sort()
            .join(',');
          if (triggerForms !== 'refuse_args:arguments,refuse_instead:instead-of+view-target') {
            return `${source}: triggers: ${triggerForms}`;
          }
          const ruleForms = (imported.model.rules ?? [])
            .map(
              (candidate) =>
                `${candidate.name}:${(candidate.unsupportedForms ?? [])
                  .map((form) => form.form)
                  .join('+')}`,
            )
            .sort()
            .join(',');
          if (ruleForms !== 'refuse_action:rule-action') return `${source}: rules: ${ruleForms}`;
          const aggregateSkip = imported.diagnostics.some(
            (diagnostic) => diagnostic.kind === 'skip' && diagnostic.object === 'DefineStmt',
          );
          return aggregateSkip ? undefined : `${source}: no named aggregate skip`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports deep-equal on the refused drafts',
        failure: (applied, target) =>
          isDeepStrictEqual(
            {
              triggers: applied.model.triggers,
              rules: applied.model.rules,
            },
            {
              triggers: target.model.triggers,
              rules: target.model.rules,
            },
          )
            ? undefined
            : 'the refused drafts differ between the applied and target imports',
      },
    ],
  };
};

/**
 * SQL-standard body refusal agreement: setup SQL installs one multi-statement `BEGIN ATOMIC`
 * function on both databases, so both dumps carry the refused routine draft with the named
 * `sql_body` marker and a flag diagnostic, and the catalog read must produce the same refusal
 * instead of skipping the routine. A modeled plain table keeps the models non-empty. The
 * scene declares `minServerMajor: 14` because SQL-standard bodies arrived in PostgreSQL 14.
 */
const sqlBodyRefusalScene = (): LiveScene => {
  const plain = model(
    table('refuse_atomic_probe', { columns: [column('id', { type: 'integer' })] }),
  );
  const detail =
    'SQL-standard body on public.refuse_atomic() is not represented yet; the routine is marked unsupported';
  return {
    name: 'sql-body-refusal',
    minServerMajor: 14,
    setupSql:
      'CREATE FUNCTION public.refuse_atomic() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;',
    baseline: plain,
    target: plain,
    importChecks: [
      {
        description: 'both dumps carry the refused multi-statement SQL-standard routine draft',
        failure: (imported, source) => {
          const routine = (imported.model.routines ?? []).find(
            (candidate) => candidate.name === 'refuse_atomic',
          );
          if (routine === undefined) return `${source}: refuse_atomic routine missing`;
          if (routine.body !== '' || routine.bodyKind !== 'as' || routine.language !== 'sql') {
            return `${source}: routine body: ${JSON.stringify({
              body: routine.body,
              bodyKind: routine.bodyKind,
              language: routine.language,
            })}`;
          }
          const forms = (routine.unsupportedForms ?? []).map(({ form, detail: refused }) => ({
            form,
            detail: refused,
          }));
          if (!isDeepStrictEqual(forms, [{ form: 'sql_body', detail }])) {
            return `${source}: unsupportedForms: ${JSON.stringify(forms)}`;
          }
          const flags = imported.diagnostics.filter(
            (diagnostic) =>
              diagnostic.kind === 'flag' && diagnostic.code === 'unsupported-attribute',
          );
          if (
            !isDeepStrictEqual(
              flags.map(({ kind, code, object, message }) => ({ kind, code, object, message })),
              [
                {
                  kind: 'flag',
                  code: 'unsupported-attribute',
                  object: 'public.refuse_atomic()',
                  message: detail,
                },
              ],
            )
          ) {
            return `${source}: flag diagnostics: ${JSON.stringify(flags)}`;
          }
          const errors = imported.diagnostics.filter((diagnostic) => diagnostic.kind === 'error');
          return errors.length === 0
            ? undefined
            : `${source}: unexpected errors: ${errors
                .map((diagnostic) => diagnostic.message)
                .join('; ')}`;
        },
      },
    ],
    crossImportChecks: [
      {
        description: 'the applied and target imports deep-equal on the refused routine drafts',
        failure: (applied, target) =>
          isDeepStrictEqual(applied.model.routines, target.model.routines)
            ? undefined
            : 'the refused routine drafts differ between the applied and target imports',
      },
    ],
    introspection: {
      assert: 'flags',
      expected: [
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: 'public.refuse_atomic()',
          message: detail,
        },
      ],
    },
  };
};

/** Every scene, in the order the harness runs them. */
export const scenes: readonly LiveScene[] = [
  createTableScene(),
  alterTableScene(),
  dropTableScene(),
  mixedScene(),
  primaryKeyChangeScene(),
  ...r1Scenes(),
  pkdropRemovedRefScene(),
  coldropRemovedRefScene(),
  twocycleScene(),
  smallvictimScene(),
  unnamedDropScene(),
  unnamedKeptScene(),
  defaultChangeScene(),
  primaryKeyAddScene(),
  serialCreateScene(),
  sequenceAddDropScene(),
  sequenceAlterScene(),
  ownerDropOrderScene(),
  detachedDropScene(),
  identityCreateScene(),
  identityAlterScene(),
  identityDropScene(),
  identityToSequenceScene(),
  sequenceToIdentityScene(),
  constraintCreateScene(),
  introspectionConstraintsScene(),
  constraintAttributesScene(),
  notNullConstraintNamesScene(),
  enforcementInPlaceScene(),
  exclusionConstraintRoundTripScene(),
  indexCreateScene(),
  indexConcurrentlyScene(),
  unnamedIndexRoundTripScene(),
  nonPublicIndexDropScene(),
  baselineIndexOccupancyScene(),
  unnamedNotNullOccupancyScene(),
  commentTargetCollisionRefusalScene(),
  introspectionTracerScene(),
  introspectionIndexesScene(),
  introspectionIndexFamilyScene(),
  introspectionSequencesIdentityScene(),
  columnAttributesScene(),
  statisticsTargetsScene(),
  introspectionFlagsScene(),
  introspectionFlagsNullsNotDistinctScene(),
  introspectionFlagsConstraintsScene(),
  introspectionFlagsConstraints15Scene(),
  introspectionFlagsConstraints18Scene(),
  partitionChildGuardsScene(),
  partitionRoundTripScene(),
  likeRefusalScene(),
  inheritsRefusalScene(),
  planRenderRefusalScene(),
  constraintBackedIndexCommentsScene(),
  truncatedNameRoundTripScene(),
  unnamedFkRoundTripScene(),
  viewRoundTripScene(),
  matviewIndexRoundTripScene(),
  matviewIndexCommentRoundTripScene(),
  commentIntrospectionScene(),
  commentRoundTripScene(),
  identityViewCommentsScene(),
  extensionRoundTripScene(),
  extensionMemberFilterScene(),
  exportRoundTripScene(),
  viewDependencyChainScene(),
  viewColumnRewriteScene(),
  objectPrivilegesScene(),
  rowLevelSecurityScene(),
  alterPolicyInPlaceScene(),
  persistenceAttributesScene(),
  programmableRoutinesScene(),
  programmableTriggersScene(),
  programmableRulesScene(),
  programmablePrivilegesScene(),
  programmableCommentsScene(),
  programmableRefusalsScene(),
  sqlBodyRefusalScene(),
];
