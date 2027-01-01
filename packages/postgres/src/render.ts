import { assertNever } from '@schemamill/core';
import type {
  BoundValue,
  CheckConstraint,
  Column,
  ColumnAttributes,
  ColumnCompression,
  ColumnFieldChange,
  ColumnStorage,
  CommentTarget,
  ConstraintEnforcement,
  DefaultPrivilege,
  ExclusionConstraint,
  Extension,
  ExtensionFieldChange,
  ExtensionIdentity,
  ForeignKey,
  Grant,
  ObjectPrivilegeTarget,
  Identity,
  IdentityFieldChange,
  Index,
  IndexOwner,
  Model,
  Plan,
  Policy,
  PolicyPhaseRefusal,
  PrimaryKey,
  ProgrammableObjectIdentity,
  Routine,
  RoutineArgument,
  RoutineReference,
  Rule,
  Sequence,
  SequenceFieldChange,
  SequenceIdentity,
  SqlRenderer,
  Step,
  Table,
  TableIdentity,
  Trigger,
  UniqueConstraint,
  UnsupportedFormTarget,
  View,
} from '@schemamill/core';

import {
  collectDeclarationFacts,
  COMPRESSION_DECLARATION_MIN_MAJOR,
  NOT_NULL_DECLARATION_MIN_MAJOR,
} from './declaration-facts.ts';
import type { DeclarationFact } from './declaration-facts.ts';
import { collectGeneratedRewriteFacts } from './generated-rewrite.ts';
import {
  collectBaselineClaims,
  collectNameClaims,
  commentTargetServerName,
  nameClaimIdentity,
  nameClaimKey,
  releasedBaselineKeys,
} from './name-claims.ts';
import type {
  ConstraintClaimDetail,
  NameClaim,
  ResolvedName,
  WholeNodeCommentTarget,
} from './name-claims.ts';
import {
  synthesizedCheckConstraintName,
  synthesizedExclusionConstraintName,
  synthesizedForeignKeyName,
  synthesizedIndexName,
  synthesizedPrimaryKeyName,
  synthesizedUniqueConstraintName,
} from './names.ts';

/**
 * Migration SQL rendering: a migration plan → the migration SQL that moves one schema toward
 * another.
 *
 * `renderSql` is pure in the plan and the declared target — the plan carries every payload the
 * SQL needs, and the same plan and target always render the same text. One statement per line,
 * terminated with a semicolon, and a single trailing newline at the end of the output; an empty
 * plan renders as the empty string. The plan's groups must partition its steps — non-empty
 * half-open ranges that tile `[0, steps.length)` in order, with no groups when there are no
 * steps; `plan()` guarantees this contract, and a malformed partition throws before any SQL is
 * rendered, naming the violated invariant and the offending indices. A plan whose claims
 * collide in either guard namespace is refused with `RenderRefusalError` before anything
 * renders: index names are schema-wide across all owners and constraint names are table-scoped
 * across all kinds, so a second create could not claim the name and a second drop would already
 * be gone. A drop and a create of one name are different statements — `index-changed`
 * decomposes that way — and render. `renderSql` walks the plan's
 * transaction groups in order: a transactional group is wrapped in `BEGIN;` and `COMMIT;`, and
 * a standalone group renders its statements bare. A plan with more than one group separates
 * them with one blank line; single-group output is unchanged. `create-table` is the one
 * multi-line statement: its columns go one per line, indented four spaces, and its primary
 * key, when present, is the trailing line. A table with neither columns nor a primary key
 * renders on one line as `CREATE TABLE <q> ();`. Created tables and sequences also carry their
 * declared grants and role owner as post-create statements, grants before the owner. Privilege
 * steps render `GRANT`/`REVOKE`/`ALTER … OWNER TO` and `ALTER DEFAULT PRIVILEGES`, quoting every
 * identifier except the literal `PUBLIC` and rendering `ALL` as the marker it is; no grantor
 * wrapper or version floor is introduced.
 *
 * `create-schema` renders `CREATE SCHEMA IF NOT EXISTS <schema>;`. Schemas are not modeled, so
 * a namespace the target database already carries is not a difference; the guard keeps that
 * ordinary case from aborting the migration.
 *
 * `create-sequence` renders the canonical full-explicit form — `AS`, `INCREMENT BY`,
 * `MINVALUE`, `MAXVALUE`, `START WITH`, `CACHE`, and `CYCLE`/`NO CYCLE` — with the plan's
 * effective values, so re-importing the rendered SQL reproduces the same sequence.
 * `alter-sequence` renders one `ALTER SEQUENCE` statement carrying one clause per changed
 * field: the engine validates a sequence's bounds as a whole, so separate statements could
 * fail on an intermediate state that the final one satisfies. An ownership change renders
 * `OWNED BY <table>.<column>` or `OWNED BY NONE`; `drop-sequence` renders `DROP SEQUENCE`.
 *
 * `add-identity` renders one full-explicit `ALTER TABLE … ADD GENERATED … AS IDENTITY`
 * statement whose option order mirrors `create-sequence` minus `AS` — the type comes from the
 * column — with `SEQUENCE NAME` only when the descriptor carries one. `alter-identity` renders
 * one statement carrying one `SET …` clause per changed field, in the diff's field order, and
 * never `AS` or a sequence name; as with `alter-sequence`, the engine validates the option set
 * as a whole. `drop-identity` renders `DROP IDENTITY`. A column's identity never renders
 * inline in `create-table` or `add-column`: the plan adds it with its own step.
 *
 * `create-view` renders `CREATE [MATERIALIZED] VIEW <qname> AS <definition>` and
 * `replace-view` renders `CREATE OR REPLACE VIEW <qname> AS <definition>`; a plain view's
 * check option, when it has one, appends `WITH LOCAL CHECK OPTION` or `WITH CASCADED CHECK
 * OPTION`, and a materialized view always appends `WITH NO DATA` because its populated state
 * is not modeled. `drop-view` renders `DROP VIEW` or `DROP MATERIALIZED VIEW` from the step's
 * `materialized` flag. The definition is emitted exactly as stored, on one line; the renderer
 * never re-deparses it. A materialized `replace-view` is a hand-built-plan error and refuses
 * with `RenderRefusalError` rather than render SQL PostgreSQL would reject.
 *
 * `create-extension` renders `CREATE EXTENSION <name> WITH SCHEMA <schema>;` — never
 * `IF NOT EXISTS`, since drift must surface at apply. `alter-extension` renders
 * `ALTER EXTENSION <name> SET SCHEMA <schema>;` reading the destination from the step's
 * value-carrying `schema` field, with no baseline lookup; a hand-built step without that field
 * throws. `drop-extension` renders `DROP EXTENSION <name>;`. All three names are bare — an
 * extension name is database-unique and never schema-qualified — and quoted only when the
 * identifier rule requires it. The `COMMENT ON EXTENSION` target follows the same rule.
 *
 * `add-unique-constraint` renders `ALTER TABLE … ADD [CONSTRAINT name] UNIQUE (cols)`,
 * `add-check-constraint` renders `… ADD [CONSTRAINT name] CHECK (expr)` with the expression
 * exactly as the model stores it, and `create-index` renders
 * `CREATE [UNIQUE] INDEX [name] ON schema.table USING btree (cols)`, omitting the name when
 * the model has none, mirroring primary-key and foreign-key rendering. The concurrent index
 * kinds render the same statements with `CONCURRENTLY`; the plan stands them in standalone
 * groups, so they render bare.
 *
 * Constraint attributes render after every other clause of their constraint, in PostgreSQL's
 * order: `DEFERRABLE`, `INITIALLY DEFERRED`, then the enforcement state — `NOT VALID` for
 * `not-valid`, `NOT ENFORCED` for `not-enforced`. `INITIALLY DEFERRED` implies deferrable, so a
 * stated `initiallyDeferred` emits both words; `false` and absent render nothing, `NOT
 * DEFERRABLE` and valid-and-enforced being the defaults. A not-null fact with a name renders
 * PostgreSQL 18's inline `CONSTRAINT <name> NOT NULL` in place of the plain `NOT NULL`, in both
 * `CREATE TABLE` and `ADD COLUMN`. Before any SQL is emitted, the declarations the plan and the
 * optional target model carry are collected by the pure `declaration-facts.ts` collector and
 * checked against the declared target: a named not-null fact, a named drop or comment on one, or
 * `NOT ENFORCED` needs PostgreSQL 18; an explicit compression method needs PostgreSQL 14. An
 * explicit storage letter is never gated: the renderer emits `ALTER … SET STORAGE`, valid on every
 * supported target, and never emits inline `STORAGE`. The renderer's own synthesized reset forms
 * keep their separate gates: `SET STORAGE DEFAULT` refuses below PostgreSQL 16 and `SET
 * COMPRESSION default` below PostgreSQL 14.
 *
 * Column attributes render in PostgreSQL's grammar order. `renderColumn` states an explicit
 * collation inline, after the type and before the constraints: `name type COLLATE <collation>
 * [NOT NULL] [DEFAULT <x>]`. Inline `STORAGE` and `COMPRESSION` qualifiers are never rendered —
 * both are recent grammar — so a created or added column's explicit storage, compression, and
 * statistics target follow its statement as post-data `ALTER TABLE ONLY` statements, storage
 * before compression before statistics, each statement only when the column states it.
 * `CREATE UNLOGGED TABLE` states an `unlogged` table's persistence, and an `alter-persistence`
 * step states the target persistence as `ALTER TABLE <t> SET UNLOGGED;` or the absent `LOGGED`
 * default as `SET LOGGED;`.
 *
 * An `alter-column` step renders its statements in a fixed order: the merged `TYPE` statement
 * when the type or the collation differs, the per-field not-null and default statements, then
 * `SET STORAGE`, then `SET COMPRESSION`, then `SET STATISTICS`. The merged statement is exactly one
 * `ALTER TABLE <t> ALTER COLUMN <c> TYPE <target.type>[ COLLATE <target.collation>];`, both
 * halves read from the step's target `attributes` carrier — a type change on a collated column
 * restates the unchanged collation, and a collation removal renders the bare target type —
 * because PostgreSQL rejects two `TYPE` clauses for one change. A `TYPE` statement resets the
 * column's storage and compression to the type's defaults, so the carrier's explicit values
 * are restated after it; TYPE preserves `attstattarget`, so a stated target is restated and a
 * change to absent still emits `SET STATISTICS -1`. A standalone storage, compression, or
 * statistics change states its `SET` statement alone, `SET STORAGE DEFAULT`, `SET COMPRESSION
 * default`, and `SET STATISTICS -1` restoring an absent target. Every
 * `SET STORAGE`/`SET COMPRESSION`/`SET STATISTICS` statement — create tail, add tail,
 * post-`TYPE` restatement, or standalone — carries the dump's post-data `ONLY` form; only the
 * merged `TYPE` statement stays bare. The order is target-independent; the two synthesized
 * reset forms alone consult
 * the declared target, refusing below their floor. A plan that reaches the renderer malformed —
 * a `type` or `collation` field whose step carries no `attributes` carrier, or any attribute
 * field reaching the per-field renderer — throws rather than render a guess.
 *
 * Every table and sequence reference is schema-qualified: `<schema>.<name>`. An identifier —
 * table, sequence, column, constraint, or index name — is emitted bare only when it is a
 * lowercase, unquoted-identifier shape (`/^[a-z_][a-z0-9_$]*$/`) and not a reserved key word;
 * otherwise it is double-quoted, with embedded quotes doubled. `RESERVED_KEYWORDS` holds the
 * words that rule covers. Column types and DEFAULT expressions are emitted exactly as the model
 * stores them: core never lexes or normalizes SQL, so rendering never rewrites a type or an
 * expression. Sequence option values are emitted exactly as the model stores them: canonical
 * decimal strings, never JavaScript numbers, so 64-bit values render exactly.
 *
 * A constraint drop must name its constraint, but the model permits unnamed constraints.
 * Rendering then synthesizes PostgreSQL's conventional name — `<table>_pkey` for a primary
 * key, `<table>_<column>_…_fkey` for a foreign key, `<table>_<column>_…_key` for a unique
 * constraint, and `<table>_<column>_check` for a check constraint whose expression references
 * one column (`<table>_check` otherwise) — and `<table>_<column>_…_idx` for an unnamed index
 * drop. The synthesis mirrors the server's own naming, `makeObjectName` and the column
 * addition loop, including the 63-byte identifier limit: a name longer than 63 bytes renders
 * in the form PostgreSQL would have stored (see `names.ts`). An explicit name renders exactly
 * as the model stores it, even longer than 63 bytes; PostgreSQL clips such a name at parse
 * time, so the statement still resolves the stored name — a documented residual, not a fix.
 * Index drops are schema-qualified (`DROP INDEX <schema>.<name>`): a bare index name
 * resolves through `search_path`, while `CREATE INDEX` places the index in its table's schema.
 * This is best-effort: PostgreSQL appends numbered suffixes on name collisions, which
 * cannot be known offline, and pg_dump output always carries real constraint names, so
 * unnamed constraints are the unusual case.
 *
 * A `comment` step renders one `COMMENT ON <kind> <identity> IS <literal>` statement for its
 * target: `TABLE`, `COLUMN`, `SEQUENCE`, `VIEW`/`MATERIALIZED VIEW`, schema-qualified `INDEX`,
 * or `CONSTRAINT <name> ON <table>` for each of the four constraint kinds, with an unnamed index
 * or constraint named by the same conventional formulas a drop uses. The step's `text` is the
 * only source of the value; an absent text renders `IS NULL`, and a target node's own `comment`
 * is never read. A line-safe text renders as `'…'` with quotes doubled; a text carrying a
 * backslash or a C0/DEL control renders as `E'…'` (`\\`, `''`, `\n`, `\r`, `\t`, and `\xHH` for
 * the other controls), so a multi-line comment stays one statement on one line and unicode
 * passes through unchanged. NUL refuses with `RenderRefusalError`.
 *
 * This module writes no SQL decoration comments of its own; the only comments it emits are the
 * model's `COMMENT ON` statements. `sqlRenderer` binds `renderSql` to core's `SqlRenderer` seam.
 */

/**
 * The PostgreSQL key words that cannot stand as a table, column, or constraint name without
 * double quotes: every word classed `reserved` or `reserved (can be function or type name)`
 * in PostgreSQL 18's keyword table, the two categories the parser does not accept where a
 * name is expected. Conservative on purpose — `user` and `left`, for instance, are quoted
 * even where some context might take them bare — and fixed, so rendering never varies with a
 * server version.
 */
export const RESERVED_KEYWORDS: ReadonlySet<string> = new Set([
  'all',
  'analyse',
  'analyze',
  'and',
  'any',
  'array',
  'as',
  'asc',
  'asymmetric',
  'authorization',
  'binary',
  'both',
  'case',
  'cast',
  'check',
  'collate',
  'collation',
  'column',
  'concurrently',
  'constraint',
  'create',
  'cross',
  'current_catalog',
  'current_date',
  'current_role',
  'current_schema',
  'current_time',
  'current_timestamp',
  'current_user',
  'default',
  'deferrable',
  'desc',
  'distinct',
  'do',
  'else',
  'end',
  'except',
  'false',
  'fetch',
  'for',
  'foreign',
  'freeze',
  'from',
  'full',
  'grant',
  'group',
  'having',
  'ilike',
  'in',
  'initially',
  'inner',
  'intersect',
  'into',
  'is',
  'isnull',
  'join',
  'lateral',
  'leading',
  'left',
  'like',
  'limit',
  'localtime',
  'localtimestamp',
  'natural',
  'not',
  'notnull',
  'null',
  'offset',
  'on',
  'only',
  'or',
  'order',
  'outer',
  'overlaps',
  'placing',
  'primary',
  'references',
  'returning',
  'right',
  'select',
  'session_user',
  'similar',
  'some',
  'symmetric',
  'system_user',
  'table',
  'tablesample',
  'then',
  'to',
  'trailing',
  'true',
  'union',
  'unique',
  'user',
  'using',
  'variadic',
  'verbose',
  'when',
  'where',
  'window',
  'with',
]);

/** The shape of an identifier PostgreSQL accepts without double quotes. */
const BARE_IDENTIFIER = /^[a-z_][a-z0-9_$]*$/;

/** The oldest PostgreSQL major the renderer targets. */
export const MIN_TARGET_VERSION = 13;

/** The newest PostgreSQL major whose forms the renderer knows. */
export const MAX_TARGET_VERSION = 18;

/** The first PostgreSQL major that accepts an in-place foreign-key enforcement change. */
const FOREIGN_KEY_ENFORCEMENT_ALTER_MIN_MAJOR = 18;

/** Options for {@link renderSql}. */
export interface RenderOptions {
  /**
   * The PostgreSQL major the SQL is generated for. Defaults to `MIN_TARGET_VERSION`;
   * a major newer than `MAX_TARGET_VERSION` is accepted and behaves like the newest one.
   */
  readonly targetVersion?: number;
  /**
   * The major observed on a connected server, when the caller has one. Guidance only: it never
   * overrides, defaults into, or is copied from `targetVersion`, so emission and every floor
   * decision stay the declared target's authority. When supplied it must be an integer major of
   * `MIN_TARGET_VERSION` or newer, just like `targetVersion`; only a refusal's message may name it.
   */
  readonly detectedMajor?: number;
  /**
   * The model the plan starts from, when the caller has one. A baseline object already occupies
   * its server-form name, so a create claim that collides with it is refused before any SQL is
   * emitted; a same-identity drop in the plan releases the name first, so drop-then-recreate of
   * one name still renders. Absent, rendering stays plan-local: only claims made by the plan are
   * checked, and the output is byte-identical to a call without this option.
   */
  readonly baseline?: Model;
  /**
   * The model the plan ends at, when the caller has one. Its carried declarations are validated
   * against `targetVersion`, including those on tables the plan does not touch, so a declaration
   * the target cannot express refuses even when the SQL would not mention it. Absent, only the
   * plan's step-backed declarations are validated; rendering is otherwise unchanged.
   */
  readonly targetModel?: Model;
}

/**
 * Thrown by `renderSql` when a plan cannot render soundly: a claim collides in either guard
 * namespace (a schema-wide index name or a table-scoped constraint name), a comment carries NUL,
 * a materialized view is asked to be replaced, or a renderer-synthesized reset statement needs a
 * newer target than the declared one. Callers that report the refusal instead of crashing — the
 * CLI — catch exactly this class.
 */
export class RenderRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenderRefusalError';
  }
}

/** The pinned message for a source form the importer refused by name. */
function unsupportedMemberMessage(target: UnsupportedFormTarget): string {
  return `unsupported member on ${renderUnsupportedFormTarget(target)} cannot be planned or rendered`;
}

/**
 * A refused form's target as the renderer names it: each identifier quoted only as much as SQL
 * requires. The table branch keeps the original `renderTable` spelling; a routine is
 * `schema.name`, and a trigger or rule is `table.name`.
 */
function renderUnsupportedFormTarget(target: UnsupportedFormTarget): string {
  if (!('kind' in target)) return renderTable(target);
  switch (target.kind) {
    case 'routine':
      return renderQualifiedName(target.routine);
    case 'trigger':
      return `${renderTable(target.trigger.table)}.${quoteIdentifier(target.trigger.name)}`;
    case 'rule':
      return `${renderTable(target.rule.table)}.${quoteIdentifier(target.rule.name)}`;
    default:
      return assertNever(target, 'UnsupportedFormTarget');
  }
}

/** `schema.name`, each part quoted as needed. */
function renderQualifiedName(identity: { readonly schema: string; readonly name: string }): string {
  return `${quoteIdentifier(identity.schema)}.${quoteIdentifier(identity.name)}`;
}

/** Refuses a plan that still carries any refused source form, from steps or from the target. */
function assertUnsupportedFormsSupported(plan: Plan, targetModel: Model | undefined): void {
  for (const step of plan.steps) {
    if (step.kind === 'refuse-unsupported-form')
      throw new RenderRefusalError(unsupportedMemberMessage(step.identity));
    if (step.kind === 'create-table' && (step.table.unsupportedForms ?? []).length > 0) {
      throw new RenderRefusalError(unsupportedMemberMessage(step.table));
    }
  }
  for (const table of targetModel?.tables ?? []) {
    if ((table.unsupportedForms ?? []).length > 0) {
      throw new RenderRefusalError(unsupportedMemberMessage(table));
    }
  }
  for (const routine of targetModel?.routines ?? []) {
    if ((routine.unsupportedForms ?? []).length > 0) {
      throw new RenderRefusalError(unsupportedMemberMessage({ kind: 'routine', routine }));
    }
  }
  for (const trigger of targetModel?.triggers ?? []) {
    if ((trigger.unsupportedForms ?? []).length > 0) {
      throw new RenderRefusalError(unsupportedMemberMessage({ kind: 'trigger', trigger }));
    }
  }
  for (const rule of targetModel?.rules ?? []) {
    if ((rule.unsupportedForms ?? []).length > 0) {
      throw new RenderRefusalError(unsupportedMemberMessage({ kind: 'rule', rule }));
    }
  }
}

/**
 * Refuses the first declaration the declared major cannot express. The facts arrive in the pure
 * collector's deterministic order — model order, then step index, then fact order — so callers
 * always see the same offender. Each message names the capability and the floor, and the table is
 * schema-qualified with identifiers quoted only as much as SQL requires.
 */
export function assertDeclarationsSupported(
  facts: readonly DeclarationFact[],
  targetVersion: number,
): void {
  for (const fact of facts) {
    if (targetVersion >= fact.floor) continue;
    throw new RenderRefusalError(declarationRefusalMessage(fact, targetVersion));
  }
}

/** The one-line, library-level refusal message for one declaration fact. */
function declarationRefusalMessage(fact: DeclarationFact, targetVersion: number): string {
  const prefix = `refusing to render for PostgreSQL ${targetVersion}: `;
  const suffix = ` needs PostgreSQL ${fact.floor} or newer`;
  const table = renderTable(fact.table);
  switch (fact.form) {
    case 'named-not-null':
      return `${prefix}named NOT NULL on ${table} column ${quoteIdentifier(fact.column)}${suffix}`;
    case 'named-not-null-drop':
      return `${prefix}named NOT NULL drop on ${table} column ${quoteIdentifier(fact.column)}${suffix}`;
    case 'not-null-comment':
      return `${prefix}NOT NULL comment on ${table} column ${quoteIdentifier(fact.column)}${suffix}`;
    case 'not-enforced':
      return `${prefix}NOT ENFORCED on ${table} constraint ${quoteIdentifier(fact.constraint)}${suffix}`;
    case 'explicit-compression':
      return `${prefix}COMPRESSION ${fact.method} on ${table} column ${quoteIdentifier(fact.column)}${suffix}`;
    default:
      assertNever(fact, 'declaration-facts refusal');
  }
}

/**
 * The migration SQL for `plan`, deterministic in the plan and the declared target.
 * Each run of `create-routine` steps is bracketed by `SET check_function_bodies = false;` and
 * `RESET check_function_bodies;` (as pg_dump does): a SQL-language body is validated at CREATE
 * time, and routines are created in phase 1c before the tables they may reference.
 * `plan.groups` must tile `[0, plan.steps.length)`; a malformed partition throws before
 * anything renders, and so does a plan whose name claims collide in either guard namespace —
 * including a create that collides with a name an `options.baseline` object already occupies.
 * `options.targetVersion` is the PostgreSQL major the SQL is generated for,
 * defaulting to `MIN_TARGET_VERSION`; a declaration below its floor — carried by a plan step or
 * by `options.targetModel` when supplied — refuses with `RenderRefusalError`, as does a
 * renderer-synthesized reset form below its own floor. A target that is not an integer major at or
 * above `MIN_TARGET_VERSION` is a caller bug and throws a plain `Error`. `options.detectedMajor` is
 * connected-server guidance only: it is validated the same way when supplied, but it never changes
 * emission or a floor decision — it can only add context to a refusal's message.
 */
export function renderSql(plan: Plan, options?: RenderOptions): string {
  const targetVersion = options?.targetVersion ?? MIN_TARGET_VERSION;
  if (!Number.isInteger(targetVersion) || targetVersion < MIN_TARGET_VERSION) {
    throw new Error(
      `targetVersion must be a PostgreSQL major of ${MIN_TARGET_VERSION} or newer, got ${String(targetVersion)}`,
    );
  }
  const detectedMajor = options?.detectedMajor;
  if (
    detectedMajor !== undefined &&
    (!Number.isInteger(detectedMajor) || detectedMajor < MIN_TARGET_VERSION)
  ) {
    throw new Error(
      `detectedMajor must be a PostgreSQL major of ${MIN_TARGET_VERSION} or newer, got ${String(detectedMajor)}`,
    );
  }
  assertGroupsTileSteps(plan);
  // A policy with no safe insertion phase refuses before any statement is emitted: rendering
  // one half would either reference a not-yet-created object or leave a default-deny window.
  if (plan.policyRefusal !== undefined)
    throw new RenderRefusalError(policyRefusalMessage(plan.policyRefusal));
  // Malformed-plan checks come first: an ambiguous enforcement flip is a plain Error, not a
  // name refusal, even when the hand-built pair also collides in the constraint namespace.
  const collapsed =
    targetVersion >= FOREIGN_KEY_ENFORCEMENT_ALTER_MIN_MAJOR
      ? collapseEnforcementFlips(plan, targetVersion)
      : undefined;
  // A declaration-floor refusal precedes a name-collision refusal, and the model's declarations
  // are checked even when the plan has no steps. Without a target model, only step facts exist.
  assertDeclarationsSupported(
    collectDeclarationFacts(plan, { targetModel: options?.targetModel }),
    targetVersion,
  );
  assertNamesUnique(plan, options?.baseline, targetVersion);
  // A refused source form is never a partial model. Refuse before emitting anything, whether the
  // marker rides on a step, on a create-table payload, or on a step-free target model.
  assertUnsupportedFormsSupported(plan, options?.targetModel);
  // A generated rewrite drops its column outright. With both models in hand the shared collector
  // says which modeled dependents would be lost without the plan re-creating them; refuse before
  // emitting any statement rather than ship SQL that leaves the database unlike the target.
  if (options?.baseline !== undefined && options.targetModel !== undefined) {
    for (const fact of collectGeneratedRewriteFacts(options.baseline, options.targetModel, plan)) {
      if (fact.dependents.length === 0) continue;
      throw new RenderRefusalError(
        `refusing to render: rewriting generated column ${renderTable(fact.table)}.${quoteIdentifier(
          fact.column,
        )} would drop surviving dependents: ${fact.dependents.join(', ')}`,
      );
    }
  }
  if (plan.steps.length === 0) return '';
  const groups: string[] = [];
  for (const group of plan.groups) {
    const lines: string[] = [];
    if (group.transactional) lines.push('BEGIN;');
    // A run of routine creates is bracketed by check_function_bodies off/on: a SQL-language
    // body is validated at CREATE time, and phase 1c runs before the tables it may reference.
    let inRoutineRun = false;
    const endRoutineRun = (): void => {
      if (!inRoutineRun) return;
      lines.push('RESET check_function_bodies;');
      inRoutineRun = false;
    };
    for (let index = group.start; index < group.end; index += 1) {
      if (collapsed !== undefined && collapsed.suppressed.has(index)) continue;
      const replacement = collapsed?.statements.get(index);
      const step = plan.steps[index]!;
      if (replacement === undefined && step.kind === 'create-routine') {
        if (!inRoutineRun) {
          lines.push('SET check_function_bodies = false;');
          inRoutineRun = true;
        }
      } else {
        endRoutineRun();
      }
      lines.push(replacement ?? renderStep(step, targetVersion, detectedMajor));
    }
    endRoutineRun();
    if (group.transactional) lines.push('COMMIT;');
    groups.push(lines.join('\n'));
  }
  return `${groups.join('\n\n')}\n`;
}

/**
 * Rejects a malformed partition: `plan.groups` must be non-empty half-open ranges that tile
 * `[0, plan.steps.length)` in order, and an empty step list must carry no groups. `plan()`
 * guarantees this; a violation throws naming the invariant and the offending indices.
 */
function assertGroupsTileSteps(plan: Plan): void {
  const stepCount = plan.steps.length;
  if (stepCount === 0) {
    if (plan.groups.length > 0) {
      const spans = plan.groups.map((group) => `[${group.start}, ${group.end})`).join(', ');
      throw new Error(
        `plan.groups must be empty when plan.steps is empty, but found groups ${spans}`,
      );
    }
    return;
  }
  if (plan.groups.length === 0) {
    throw new Error(`plan.groups must tile [0, ${stepCount}) in order, but found no groups`);
  }
  let expected = 0;
  for (let index = 0; index < plan.groups.length; index += 1) {
    const group = plan.groups[index]!;
    if (group.start !== expected) {
      throw new Error(
        `plan.groups must tile [0, ${stepCount}) in order, but group ${index} starts at ${group.start}, expected ${expected}`,
      );
    }
    if (group.end <= group.start) {
      throw new Error(
        `plan.groups must be non-empty, but group ${index} spans [${group.start}, ${group.end})`,
      );
    }
    expected = group.end;
  }
  if (expected !== stepCount) {
    throw new Error(`plan.groups must tile [0, ${stepCount}), but the groups end at ${expected}`);
  }
}

/** The pinned refusal for a policy whose expression names both directions of the diff. */
function policyRefusalMessage(refusal: PolicyPhaseRefusal): string {
  return (
    `refusing to render: policy ${JSON.stringify(refusal.policy)} on ${renderTable(refusal.table)} ` +
    'references both an identity added by the plan ' +
    `(${JSON.stringify(refusal.addedIdentity)}) and a removed or changed identity ` +
    `(${JSON.stringify(refusal.removedIdentity)}); no safe phase exists`
  );
}

/**
 * Refuses a plan whose claims collide in either guard namespace. The collector supplies every
 * claimant — standalone indexes on tables and materialized views, PK/unique/exclusion backing
 * indexes, and table-scoped constraints from every add/drop step and inline declaration — so
 * the guard runs once, before any SQL is rendered. Two creates would collide at apply time and
 * two drops would drop one name twice; polarity is part of the key, so a drop and a create of
 * one name still coexist. Index keys are `[schema, name, polarity]` across all owners, and
 * constraint keys are `[schema, table, name, polarity]` across all kinds. A collision is
 * reported once, for the first pair in plan order. `targetVersion` supplies the collector's
 * version context: at 18 or newer an unnamed not-null fact occupies the name the server would
 * store, both in the plan and in a supplied baseline.
 */
function assertNamesUnique(plan: Plan, baseline: Model | undefined, targetVersion: number): void {
  const version = { targetVersion };
  const claims = collectNameClaims(plan, version);
  const claimed = new Map<string, NameClaim>();
  for (const claim of claims) {
    const key = nameClaimKey(claim);
    const previous = claimed.get(key);
    if (previous !== undefined) {
      throw new RenderRefusalError(nameCollisionMessage(claim, previous));
    }
    claimed.set(key, claim);
  }
  if (baseline !== undefined) {
    const released = releasedBaselineKeys(plan, baseline, version);
    const occupied = new Map<string, NameClaim>();
    for (const claim of collectBaselineClaims(baseline, version)) {
      const identity = nameClaimIdentity(claim);
      if (released.has(identity)) continue;
      if (!occupied.has(identity)) occupied.set(identity, claim);
    }
    for (const claim of claims) {
      if (claim.polarity !== 'create') continue;
      const earlier = occupied.get(nameClaimIdentity(claim));
      if (earlier !== undefined) {
        throw new RenderRefusalError(baselineCollisionMessage(claim, earlier));
      }
    }
  }

  // #327: a comment names an object that already exists. A plan create that claims the same
  // scope/schema/name key for a *different* object would redirect the comment at apply time.
  // Compare full identities on both sides; baseline occupancy is target existence, and drops
  // are irrelevant. This check lives only here: comments add no claims and no hazard, so the
  // collector, the hazard analyzer, and hazard output stay byte-identical.
  const creates = claims.filter((claim) => claim.polarity === 'create' && claim.baseline !== true);
  for (const planStep of plan.steps) {
    if (planStep.kind !== 'comment') continue;
    const target = wholeNodeCommentTarget(planStep.target);
    if (target === undefined) continue;
    const resolved = commentTargetServerName(target);
    const key = commentTargetClaimKey(target, resolved);
    const identity = JSON.stringify(commentIdentityTuple(target, resolved));
    for (const claim of creates) {
      if (nameClaimKey(claim) !== key) continue;
      if (JSON.stringify(claimIdentityTuple(claim)) === identity) continue;
      throw new RenderRefusalError(commentTargetCollisionMessage(target, resolved, claim));
    }
  }
}

/** The `CommentTarget` variants whose name a guard compares against plan claims. */
function wholeNodeCommentTarget(target: CommentTarget): WholeNodeCommentTarget | undefined {
  switch (target.kind) {
    case 'not-null':
    case 'index':
    case 'primary-key':
    case 'unique-constraint':
    case 'check-constraint':
    case 'foreign-key':
    case 'exclusion-constraint':
      return target;
    case 'table':
    case 'column':
    case 'identity-sequence':
    case 'sequence':
    case 'view':
    case 'view-column':
    case 'extension':
    case 'routine':
    case 'trigger':
    case 'rule':
      return undefined;
    default:
      return assertNever(target, 'comment target');
  }
}

/** A claim key for a comment target, with the polarity a create would use. */
function commentTargetClaimKey(target: WholeNodeCommentTarget, resolved: ResolvedName): string {
  return target.kind === 'index'
    ? JSON.stringify(['index', target.table.schema, resolved.name, 'create'])
    : JSON.stringify([
        'constraint',
        target.table.schema,
        target.table.name,
        resolved.name,
        'create',
      ]);
}

/**
 * The full identity of a plan claim: `['index', schema, relation, name, shape]` — with `shape`
 * separating a standalone index from a constraint's backing index — or
 * `['constraint', schema, table, name, detailKind]`. Both sides use the same arity, so tuple
 * equality decides whether a comment targets the object the plan creates.
 */
function claimIdentityTuple(claim: NameClaim): readonly [string, string, string, string, string] {
  if (claim.scope === 'index') {
    let shape: 'standalone' | 'backing';
    if (claim.index !== undefined && claim.detail === undefined) shape = 'standalone';
    else if (claim.index === undefined && claim.detail !== undefined) shape = 'backing';
    else throw new Error(`internal error: index claim at step ${claim.step} has no unique shape`);
    return [
      'index',
      claim.schema,
      JSON.stringify([claim.relation.schema, claim.relation.name]),
      claim.name,
      shape,
    ];
  }
  return [
    'constraint',
    claim.schema,
    JSON.stringify([claim.tableIdentity.schema, claim.tableIdentity.name]),
    claim.name,
    claim.detail.kind,
  ];
}

/** The comment target's identity, with the same arity as {@link claimIdentityTuple}. */
function commentIdentityTuple(
  target: WholeNodeCommentTarget,
  resolved: ResolvedName,
): readonly [string, string, string, string, string] {
  const owner = JSON.stringify([target.table.schema, target.table.name]);
  if (target.kind === 'index') {
    return ['index', target.table.schema, owner, resolved.name, 'standalone'];
  }
  let detailKind: ConstraintClaimDetail['kind'];
  switch (target.kind) {
    case 'not-null':
      detailKind = 'not-null';
      break;
    case 'primary-key':
      detailKind = 'primary-key';
      break;
    case 'foreign-key':
      detailKind = 'foreign-key';
      break;
    case 'unique-constraint':
      detailKind = 'unique';
      break;
    case 'check-constraint':
      detailKind = 'check';
      break;
    case 'exclusion-constraint':
      detailKind = 'exclusion';
      break;
    default:
      return assertNever(target, 'comment target constraint kind');
  }
  return ['constraint', target.table.schema, owner, resolved.name, detailKind];
}

/** The refusal shape: the existing prefix, the earlier create, then the comment target. */
function commentTargetCollisionMessage(
  target: WholeNodeCommentTarget,
  resolved: ResolvedName,
  earlier: NameClaim,
): string {
  const scope = target.kind === 'index' ? 'index' : 'constraint';
  return (
    `refusing to render: ${scope} creates on ${renderTable(target.table)} would share the name ` +
    `${JSON.stringify(resolved.name)}: ${describeNameClaim(earlier)} and ` +
    `a comment on ${scope} ${JSON.stringify(resolved.originalName ?? resolved.name)}`
  );
}

/**
 * The refusal message shape, shared by both namespaces:
 *
 * `refusing to render: <scope> <creates|drops> on <qualified relation> would share the name
 * "<stored name>": <earlier claimant> and <later claimant>`
 *
 * The scope is `index` for schema-wide relation names and `constraint` for table-scoped ones;
 * the relation is the later claimant's owner (table or materialized view for an index, table
 * for a constraint). The stored name is the explicit name clipped to 63 bytes or the
 * conventional prediction; an explicit claimant is described by its stated name, so an
 * over-long name is visible in full. An unnamed index whose prediction clipped also shows the
 * untruncated prediction. The existing index wording is preserved byte-for-byte.
 */
function nameCollisionMessage(later: NameClaim, earlier: NameClaim): string {
  const polarity = later.polarity === 'create' ? 'creates' : 'drops';
  const location =
    later.scope === 'index' ? renderTable(later.relation) : renderTable(later.tableIdentity);
  return (
    `refusing to render: ${later.scope} ${polarity} on ${location} would share the name ` +
    `${JSON.stringify(later.name)}: ${describeNameClaim(earlier)} and ${describeNameClaim(later)}`
  );
}

/**
 * The baseline-occupancy refusal shape: the same prefix as a plan-local collision, with the
 * existing object named as a baseline one. The earlier claimant is the materialized baseline
 * object; the later one is the plan create that cannot claim the name at apply time.
 */
function baselineCollisionMessage(later: NameClaim, earlier: NameClaim): string {
  const location =
    later.scope === 'index' ? renderTable(later.relation) : renderTable(later.tableIdentity);
  return (
    `refusing to render: ${later.scope} creates on ${location} would share the name ` +
    `${JSON.stringify(later.name)} with a baseline ${later.scope}: ` +
    `${describeNameClaim(earlier)} and ${describeNameClaim(later)}`
  );
}

/** A claimant fragment for a refusal message: an index or a constraint of any kind. */
function describeNameClaim(claim: NameClaim): string {
  if (claim.scope === 'constraint') {
    return describeConstraint(claim.detail, claim.originalName, claim.synthesized);
  }
  if (claim.index === undefined) {
    // The constraint that owns this backing index is itself the claimant's description.
    return `the backing index of ${describeConstraint(
      claim.detail!,
      claim.originalName,
      claim.synthesized,
    )}`;
  }
  const elements = claim.index.columns.map(describeIndexElement).join(', ');
  const include =
    claim.index.include === undefined ? '' : ` INCLUDE (${claim.index.include.join(', ')})`;
  const where = claim.index.where === undefined ? '' : ` WHERE ${claim.index.where}`;
  const description = claim.synthesized
    ? `an unnamed index on (${elements})${include}${where}`
    : `an index named ${JSON.stringify(claim.originalName)} on (${elements})${include}${where}`;
  if (!claim.synthesized) return description;
  const prediction = untruncatedIndexName(claim.relation, claim.index);
  return prediction === claim.name
    ? description
    : `${description} (predicting ${JSON.stringify(prediction)})`;
}

/** A constraint claimant fragment, naming the kind, optional stated name, and its payload. */
function describeConstraint(
  detail: ConstraintClaimDetail,
  originalName: string | undefined,
  synthesized: boolean,
): string {
  const named = synthesized ? '' : ` named ${JSON.stringify(originalName)}`;
  switch (detail.kind) {
    case 'primary-key':
    case 'foreign-key':
    case 'unique': {
      const noun =
        detail.kind === 'primary-key'
          ? 'primary key'
          : detail.kind === 'foreign-key'
            ? 'foreign key'
            : 'unique constraint';
      const columns = detail.columns.map(quoteIdentifier).join(', ');
      return `a ${noun}${named} on (${columns})`;
    }
    case 'check':
      return `a check constraint${named} on (${detail.expression})`;
    case 'exclusion':
      return `an exclusion constraint${named} on (${detail.elements})`;
    case 'not-null':
      return `a not-null constraint${named} on column ${quoteIdentifier(detail.column)}`;
  }
}

/** A display element: a quoted column name, or the expression's raw authored text. */
function describeIndexElement(element: Index['columns'][number]): string {
  return typeof element === 'string' ? quoteIdentifier(element) : element.expression;
}

/**
 * The name an unnamed index's conventional formula assembles before PostgreSQL's 63-byte
 * truncation — what the refusal message shows when the server form hides the prediction. It
 * is the raw table name, each raw column, and the `idx` label joined by underscores, with no
 * clipping at all.
 */
function untruncatedIndexName(table: TableIdentity, index: Index): string {
  const elements = index.columns.map((element) =>
    typeof element === 'string' ? element : element.expression,
  );
  return `${table.name}${elements.map((element) => `_${element}`).join('')}_idx`;
}

/** One indexed step of a foreign-key polarity, for the in-place collapse pass. */
type ForeignKeyDropStep = Extract<Step, { kind: 'drop-foreign-key' }>;
type ForeignKeyAddStep = Extract<Step, { kind: 'add-foreign-key' }>;

/** The PostgreSQL 18 form an in-place enforcement change emits. */
type ForeignKeyEnforcementForm = 'ENFORCED' | 'NOT ENFORCED';

/** One indexed step, keeping the plan position the emission loop walks. */
interface IndexedStep<StepType extends Step> {
  readonly index: number;
  readonly step: StepType;
}

/** One drop's single matching add, with the in-place form the pair would emit. */
interface EnforcementFlipMatch {
  readonly add: IndexedStep<ForeignKeyAddStep>;
  readonly form: ForeignKeyEnforcementForm;
}

/** The replacement statements and suppressed steps of the in-place collapse pass. */
interface EnforcementCollapse {
  readonly statements: ReadonlyMap<number, string>;
  readonly suppressed: ReadonlySet<number>;
}

/**
 * Pairs the `drop-foreign-key` and `add-foreign-key` halves of a pure enforcement change when
 * PostgreSQL 18 can state it in place, and returns the drop-positioned `ALTER` plus the add
 * positions to suppress. A pair must share one table identity, differ only in `enforcement`
 * (strict raw equality, comments ignored), take one of the two legal directions, sit in one
 * transaction group, carry no deferrable tightening, and have no other non-`comment` step
 * whose principal table is either the referencing or the referenced table. A drop matching more
 * than one add, or an add matching more than one drop, is a malformed plan and throws before
 * anything renders; a lone half is normal and renders unchanged.
 *
 * The plan keeps its semantic drop+add shape — this pass reads it, never rewrites it — so targets
 * below PostgreSQL 18 run no pass at all; a pair that would state `NOT ENFORCED` is refused by
 * the declaration gate before any statement renders, while a pair with no such declaration
 * keeps its drop-and-add form.
 */
function collapseEnforcementFlips(plan: Plan, targetVersion: number): EnforcementCollapse {
  const drops: IndexedStep<ForeignKeyDropStep>[] = [];
  const adds: IndexedStep<ForeignKeyAddStep>[] = [];
  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index]!;
    if (step.kind === 'drop-foreign-key') drops.push({ index, step });
    else if (step.kind === 'add-foreign-key') adds.push({ index, step });
  }

  const statements = new Map<number, string>();
  const suppressed = new Set<number>();
  if (drops.length === 0 || adds.length === 0) return { statements, suppressed };

  const matches = new Map<number, EnforcementFlipMatch[]>();
  for (const drop of drops) {
    const candidates: EnforcementFlipMatch[] = [];
    for (const add of adds) {
      const form = sameTableIdentity(drop.step.table, add.step.table)
        ? enforcementFlipForm(drop.step.foreignKey, add.step.foreignKey)
        : undefined;
      if (form !== undefined) candidates.push({ add, form });
    }
    if (candidates.length > 1) {
      throw new Error(
        `render: drop-foreign-key on ${renderTable(drop.step.table)} matches more than one add-foreign-key`,
      );
    }
    matches.set(drop.index, candidates);
  }
  for (const add of adds) {
    const candidates = drops.filter(
      (drop) =>
        sameTableIdentity(drop.step.table, add.step.table) &&
        enforcementFlipForm(drop.step.foreignKey, add.step.foreignKey) !== undefined,
    );
    if (candidates.length > 1) {
      throw new Error(
        `render: add-foreign-key on ${renderTable(add.step.table)} matches more than one drop-foreign-key`,
      );
    }
  }

  const groupOf = stepGroupIndices(plan);
  for (const drop of drops) {
    const match = matches.get(drop.index)?.[0];
    if (match === undefined) continue;
    const add = match.add;
    const dropGroup = groupOf[drop.index];
    const addGroup = groupOf[add.index];
    if (dropGroup === undefined || dropGroup !== addGroup) continue;
    if (match.form === 'ENFORCED' && tighteningLosesDeferrability(add.step.foreignKey)) continue;
    if (enforcementPairCrowded(plan, drop, add)) continue;
    statements.set(
      drop.index,
      renderAlterConstraint(drop.step.table, add.step.foreignKey, match.form, targetVersion),
    );
    suppressed.add(add.index);
  }
  return { statements, suppressed };
}

/**
 * The in-place form for a drop/add pair, or `undefined` when the two are not one pure
 * enforcement change. Every field but `enforcement` compares raw — including
 * `referencedColumns` as a plain array, unlike the diff's empty-vs-explicit-primary-key
 * equivalence — and `comment` never participates. Only the two directions PostgreSQL 18 can
 * state are legal: any transition into `not-enforced` relaxes, `not-enforced` back to the
 * absent default tightens, and validation-only changes (`absent ↔ not-valid`) and
 * `not-enforced → not-valid` stay drop/add.
 */
function enforcementFlipForm(
  before: ForeignKey,
  after: ForeignKey,
): ForeignKeyEnforcementForm | undefined {
  if (!sameForeignKeyExceptEnforcement(before, after)) return undefined;
  if (after.enforcement === 'not-enforced') return 'NOT ENFORCED';
  if (before.enforcement === 'not-enforced' && after.enforcement === undefined) return 'ENFORCED';
  return undefined;
}

/** Whether two foreign keys are equal in every field but `enforcement` and `comment`. */
function sameForeignKeyExceptEnforcement(before: ForeignKey, after: ForeignKey): boolean {
  return (
    before.name === after.name &&
    sameStringList(before.columns, after.columns) &&
    sameTableIdentity(before.referencedTable, after.referencedTable) &&
    sameStringList(before.referencedColumns, after.referencedColumns) &&
    before.onUpdate === after.onUpdate &&
    before.onDelete === after.onDelete &&
    before.deferrable === after.deferrable &&
    before.initiallyDeferred === after.initiallyDeferred &&
    before.enforcement !== after.enforcement
  );
}

/** Raw, order-sensitive equality of two string arrays. */
function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Raw equality of two table identities: schema and name. */
function sameTableIdentity(left: TableIdentity, right: TableIdentity): boolean {
  return left.schema === right.schema && left.name === right.name;
}

/**
 * Whether the tightening direction would lose a deferrable foreign key's trigger attributes on
 * PostgreSQL 18.0–18.3 — fixed in 18.4, which a major target cannot distinguish — so the pair
 * falls back to drop/add. Relaxation directions are unaffected.
 */
function tighteningLosesDeferrability(foreignKey: ForeignKey): boolean {
  return foreignKey.deferrable === true || foreignKey.initiallyDeferred === true;
}

/**
 * One in-place enforcement statement, named after the target foreign key: an explicit name
 * quoted as stored, an unnamed one by the same conventional formula the drop path uses.
 */
function renderAlterConstraint(
  table: TableIdentity,
  after: ForeignKey,
  form: ForeignKeyEnforcementForm,
  targetVersion: number,
): string {
  const name = after.name ?? synthesizedForeignKeyName(table, after);
  if (form === 'NOT ENFORCED') {
    // A collapsed flip states NOT ENFORCED directly; it exists only from PostgreSQL 18, but the
    // emitter consults the same gate as every other form rather than assuming its caller's floor.
    assertDeclarationsSupported(
      [
        {
          form: 'not-enforced',
          origin: 'step',
          step: -1,
          table,
          constraint: name,
          floor: NOT_NULL_DECLARATION_MIN_MAJOR,
        },
      ],
      targetVersion,
    );
  }
  return `ALTER TABLE ${renderTable(table)} ALTER CONSTRAINT ${quoteIdentifier(name)} ${form};`;
}

/**
 * Whether another step's principal table is the pair's referencing or referenced table. The
 * pair's own drop and add are excluded, and `comment` steps never count. Steps that merely
 * mention a table in their payload — a different foreign key's `referencedTable`, a sequence's
 * `ownedBy`, a view body — carry no ordering dependency on this pair and never count either.
 */
function enforcementPairCrowded(
  plan: Plan,
  drop: IndexedStep<ForeignKeyDropStep>,
  add: IndexedStep<ForeignKeyAddStep>,
): boolean {
  const referencing = drop.step.table;
  const referenced = add.step.foreignKey.referencedTable;
  for (let index = 0; index < plan.steps.length; index += 1) {
    if (index === drop.index || index === add.index) continue;
    const step = plan.steps[index]!;
    if (step.kind === 'comment') continue;
    const principal = stepPrincipalTable(step);
    if (principal === undefined) continue;
    if (sameTableIdentity(principal, referencing) || sameTableIdentity(principal, referenced)) {
      return true;
    }
  }
  return false;
}

/**
 * The group index of every step, from the plan's walked groups. `assertGroupsTileSteps` has
 * already pinned the partition, so every step index is assigned.
 */
function stepGroupIndices(plan: Plan): number[] {
  const groupOf: number[] = [];
  for (let groupIndex = 0; groupIndex < plan.groups.length; groupIndex += 1) {
    const group = plan.groups[groupIndex]!;
    for (let index = group.start; index < group.end; index += 1) {
      groupOf[index] = groupIndex;
    }
  }
  return groupOf;
}

/**
 * The table a step principally alters, or `undefined` for a step that only carries tables
 * inside its payload. Every table-level kind — create/drop-table, column, not-null,
 * persistence, identity, primary-key, foreign-key, unique-constraint, check-constraint, index,
 * and policy/row-level-security — answers with its `table`; schema, sequence, extension, view, and comment steps answer
 * `undefined`, because a `referencedTable`, an `ownedBy`, or a view body is never a step's
 * principal table. A materialized-view-owned index also answers `undefined`: it alters a view,
 * not a table. A refusal answers its identity only when the refused target is a table, never a
 * routine, trigger, or rule. The switch is exhaustive over `Step`, so a new kind cannot quietly
 * acquire an accidental answer.
 */
function stepPrincipalTable(step: Step): TableIdentity | undefined {
  switch (step.kind) {
    case 'create-table':
    case 'drop-table':
    case 'add-column':
    case 'drop-column':
    case 'alter-column':
    case 'drop-not-null':
    case 'add-not-null':
    case 'alter-storage-parameters':
    case 'alter-persistence':
    case 'attach-partition':
    case 'detach-partition':
    case 'alter-partitioning':
    case 'add-identity':
    case 'drop-identity':
    case 'alter-identity':
    case 'add-primary-key':
    case 'drop-primary-key':
    case 'add-foreign-key':
    case 'drop-foreign-key':
    case 'add-unique-constraint':
    case 'drop-unique-constraint':
    case 'add-check-constraint':
    case 'drop-check-constraint':
    case 'add-exclusion-constraint':
    case 'drop-exclusion-constraint':
      return step.table;
    case 'create-index':
    case 'drop-index':
    case 'create-index-concurrently':
    case 'drop-index-concurrently':
      return indexOwnerRelation(step.owner);
    case 'alter-owner':
    case 'grant':
    case 'revoke':
      switch (step.object.kind) {
        case 'table':
          return step.object.table;
        case 'sequence':
        case 'routine':
          return undefined;
        default:
          return assertNever(step.object, 'privilege object');
      }
    case 'alter-default-privileges':
      return undefined;
    case 'refuse-unsupported-form':
      return 'kind' in step.identity ? undefined : step.identity;
    case 'create-policy':
    case 'drop-policy':
    case 'alter-policy':
    case 'alter-row-level-security':
      return step.table;
    case 'create-trigger':
    case 'drop-trigger':
      return step.trigger.table;
    case 'create-rule':
    case 'drop-rule':
      return step.rule.table;
    case 'create-schema':
    case 'create-sequence':
    case 'drop-sequence':
    case 'alter-sequence':
    case 'create-extension':
    case 'alter-extension':
    case 'drop-extension':
    case 'create-routine':
    case 'drop-routine':
    case 'create-view':
    case 'replace-view':
    case 'drop-view':
    case 'comment':
      return undefined;
    default:
      return assertNever(step, 'principal-table step');
  }
}

/** Binds `renderSql` to the `SqlRenderer` seam. */
export const sqlRenderer: SqlRenderer<Plan> = { render: renderSql };

/** Quotes `identifier` unless PostgreSQL accepts it bare. */
export function quoteIdentifier(identifier: string): string {
  if (BARE_IDENTIFIER.test(identifier) && !RESERVED_KEYWORDS.has(identifier)) return identifier;
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * `CREATE POLICY` with only non-default clauses, in PostgreSQL grammar order: `AS
 * RESTRICTIVE`, `FOR <command>`, `TO <roles>`, `USING`, `WITH CHECK`. `FOR ALL`, permissive,
 * and `PUBLIC` are the canonical defaults and are omitted; expressions are emitted verbatim.
 */
function renderCreatePolicy(table: TableIdentity, policy: Policy): string {
  const clauses: string[] = [];
  if (!policy.permissive) clauses.push('AS RESTRICTIVE');
  if (policy.command !== 'all') clauses.push(`FOR ${policy.command.toUpperCase()}`);
  if (policy.roles.length > 0) clauses.push(`TO ${policy.roles.map(quoteIdentifier).join(', ')}`);
  if (policy.using !== undefined) clauses.push(`USING (${policy.using})`);
  if (policy.withCheck !== undefined) clauses.push(`WITH CHECK (${policy.withCheck})`);
  return (
    `CREATE POLICY ${quoteIdentifier(policy.name)} ON ${renderTable(table)}` +
    (clauses.length === 0 ? '' : ` ${clauses.join(' ')}`) +
    ';'
  );
}

/**
 * `ALTER POLICY` with every modeled clause from `after`, in PostgreSQL grammar order: `TO`,
 * `USING`, `WITH CHECK`. An empty role list is the canonical PUBLIC list and is written as the
 * bare `TO PUBLIC` keyword, unlike `CREATE POLICY`, which omits that default clause. The step
 * also carries `before` for review, but eligibility was decided on the diff seam: ALTER replaces
 * each specified part independently, so writing only the changed clauses would leave server-side
 * drift in the other modeled clauses in place. No `AS`, `FOR`, `RENAME`, or clause-removal form is
 * legal here; those pairs stay on the drop+create path.
 */
function renderAlterPolicy(table: TableIdentity, policy: Policy): string {
  const roles = policy.roles.length === 0 ? 'PUBLIC' : policy.roles.map(quoteIdentifier).join(', ');
  const clauses = [`TO ${roles}`];
  if (policy.using !== undefined) clauses.push(`USING (${policy.using})`);
  if (policy.withCheck !== undefined) clauses.push(`WITH CHECK (${policy.withCheck})`);
  return (
    `ALTER POLICY ${quoteIdentifier(policy.name)} ON ${renderTable(table)}` +
    ` ${clauses.join(' ')};`
  );
}

/** One plan step as one or more statements, without a trailing newline. */
function renderStep(step: Step, targetVersion: number, detectedMajor?: number): string {
  switch (step.kind) {
    case 'create-schema':
      return `CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(step.schema)};`;
    case 'create-table':
      return renderCreateTable(step.table, targetVersion);
    case 'drop-table':
      return `DROP TABLE ${renderTable(step.table)};`;
    case 'add-column':
      return renderAddColumn(step.table, step.column, targetVersion);
    case 'drop-column':
      return `ALTER TABLE ${renderTable(step.table)} DROP COLUMN ${quoteIdentifier(
        step.column.name,
      )};`;
    case 'alter-column':
      return renderAlterColumn(
        step.table,
        step.name,
        step.fields,
        step.attributes,
        targetVersion,
        detectedMajor,
      );
    case 'drop-not-null':
      if (step.name !== undefined) {
        assertDeclarationsSupported(
          [
            {
              form: 'named-not-null-drop',
              origin: 'step',
              step: -1,
              table: step.table,
              column: step.column,
              floor: NOT_NULL_DECLARATION_MIN_MAJOR,
            },
          ],
          targetVersion,
        );
      }
      return step.name === undefined
        ? `ALTER TABLE ${renderTable(step.table)} ALTER COLUMN ${quoteIdentifier(
            step.column,
          )} DROP NOT NULL;`
        : `ALTER TABLE ${renderTable(step.table)} DROP CONSTRAINT ${quoteIdentifier(step.name)};`;
    case 'add-not-null':
      if (step.name !== undefined) {
        assertDeclarationsSupported(
          [
            {
              form: 'named-not-null',
              origin: 'step',
              step: -1,
              table: step.table,
              column: step.column,
              floor: NOT_NULL_DECLARATION_MIN_MAJOR,
            },
          ],
          targetVersion,
        );
      }
      return step.name === undefined
        ? `ALTER TABLE ${renderTable(step.table)} ALTER COLUMN ${quoteIdentifier(
            step.column,
          )} SET NOT NULL;`
        : `ALTER TABLE ${renderTable(step.table)} ADD CONSTRAINT ${quoteIdentifier(
            step.name,
          )} NOT NULL ${quoteIdentifier(step.column)};`;
    case 'alter-storage-parameters':
      return renderStorageParameterAlter(step.table, step.set, step.reset);
    case 'alter-persistence':
      return step.persistence === undefined
        ? `ALTER TABLE ${renderTable(step.table)} SET LOGGED;`
        : `ALTER TABLE ${renderTable(step.table)} SET UNLOGGED;`;
    case 'attach-partition':
      return `ALTER TABLE ${renderTable(step.parent)} ATTACH PARTITION ${renderTable(
        step.table,
      )} ${renderPartitionBoundClause(step.bound)};`;
    case 'detach-partition':
      return (
        `ALTER TABLE ${renderTable(step.parent)} DETACH PARTITION ${renderTable(step.table)}` +
        `${step.mode === 'plain' ? '' : ` ${step.mode.toUpperCase()}`};`
      );
    case 'alter-partitioning':
      if (step.partition === undefined) {
        throw new RenderRefusalError(`cannot remove partitioning from ${renderTable(step.table)}`);
      }
      // PostgreSQL has no `ALTER TABLE ... PARTITION BY`: a strategy is only legal on CREATE.
      // The step still models the change for review, but rendering must refuse rather than emit
      // SQL the server rejects. CREATE's `PARTITION BY` suffix and ATTACH/DETACH are unaffected.
      throw new RenderRefusalError(
        `refusing to render: alter-partitioning on ${renderTable(
          step.table,
        )} cannot add partitioning to an existing table; PostgreSQL has no ALTER TABLE ... PARTITION BY form`,
      );
    case 'refuse-unsupported-form':
      throw new RenderRefusalError(unsupportedMemberMessage(step.identity));
    case 'add-identity':
      return renderAddIdentity(step.table, step.name, step.identity);
    case 'drop-identity':
      return renderDropIdentity(step.table, step.name);
    case 'alter-identity':
      return renderAlterIdentity(step.table, step.name, step.fields);
    case 'add-primary-key':
      return `ALTER TABLE ${renderTable(step.table)} ADD ${renderPrimaryKey(step.primaryKey)};`;
    case 'drop-primary-key':
      return `ALTER TABLE ${renderTable(step.table)} DROP CONSTRAINT ${quoteIdentifier(
        step.primaryKey.name ?? synthesizedPrimaryKeyName(step.table),
      )};`;
    case 'add-foreign-key':
      return `ALTER TABLE ${renderTable(step.table)} ADD ${renderForeignKey(
        step.table,
        step.foreignKey,
        targetVersion,
      )};`;
    case 'drop-foreign-key':
      return `ALTER TABLE ${renderTable(step.table)} DROP CONSTRAINT ${quoteIdentifier(
        step.foreignKey.name ?? synthesizedForeignKeyName(step.table, step.foreignKey),
      )};`;
    case 'add-unique-constraint':
      return `ALTER TABLE ${renderTable(step.table)} ADD ${renderUniqueConstraint(
        step.uniqueConstraint,
      )};`;
    case 'drop-unique-constraint':
      return `ALTER TABLE ${renderTable(step.table)} DROP CONSTRAINT ${quoteIdentifier(
        step.uniqueConstraint.name ??
          synthesizedUniqueConstraintName(step.table, step.uniqueConstraint),
      )};`;
    case 'add-check-constraint':
      return `ALTER TABLE ${renderTable(step.table)} ADD ${renderCheckConstraint(
        step.table,
        step.checkConstraint,
        targetVersion,
      )};`;
    case 'drop-check-constraint':
      return `ALTER TABLE ${renderTable(step.table)} DROP CONSTRAINT ${quoteIdentifier(
        step.checkConstraint.name ??
          synthesizedCheckConstraintName(step.table, step.checkConstraint),
      )};`;
    case 'add-exclusion-constraint':
      return `ALTER TABLE ${renderTable(step.table)} ADD ${renderExclusionConstraint(
        step.exclusionConstraint,
      )};`;
    case 'drop-exclusion-constraint':
      return `ALTER TABLE ${renderTable(step.table)} DROP CONSTRAINT ${quoteIdentifier(
        step.exclusionConstraint.name ??
          synthesizedExclusionConstraintName(step.table, step.exclusionConstraint),
      )};`;
    case 'create-index':
      return renderCreateIndex(step.owner, step.index, false);
    case 'create-index-concurrently':
      return renderCreateIndex(step.owner, step.index, true);
    case 'drop-index':
      return renderDropIndex(step.owner, step.index, false);
    case 'drop-index-concurrently':
      return renderDropIndex(step.owner, step.index, true);
    case 'create-policy':
      return renderCreatePolicy(step.table, step.policy);
    case 'drop-policy':
      return `DROP POLICY ${quoteIdentifier(step.policy.name)} ON ${renderTable(step.table)};`;
    case 'alter-policy':
      return renderAlterPolicy(step.table, step.after);
    case 'alter-row-level-security': {
      const action =
        step.field === 'enabled'
          ? step.value
            ? 'ENABLE'
            : 'DISABLE'
          : step.value
            ? 'FORCE'
            : 'NO FORCE';
      return `ALTER TABLE ${renderTable(step.table)} ${action} ROW LEVEL SECURITY;`;
    }
    case 'create-sequence':
      return renderCreateSequence(step.sequence);
    case 'drop-sequence':
      return `DROP SEQUENCE ${renderSequence(step.sequence)};`;
    case 'alter-sequence':
      return renderAlterSequence(step.sequence, step.fields);
    case 'create-extension':
      return renderCreateExtension(step.extension);
    case 'alter-extension':
      return renderAlterExtension(step.extension, step.fields);
    case 'drop-extension':
      return renderDropExtension(step.extension);
    case 'create-routine':
      return renderRoutine(step.routine, step.replace === true);
    case 'drop-routine':
      return renderDropRoutine(step.routine);
    case 'create-trigger':
      return renderCreateTrigger(step.trigger);
    case 'drop-trigger':
      return renderDropTrigger(step.trigger);
    case 'create-rule':
      return renderCreateRule(step.rule, step.replace === true);
    case 'drop-rule':
      return renderDropRule(step.rule);
    case 'create-view':
      return renderView(step.view, false);
    case 'replace-view':
      return renderView(step.view, true);
    case 'drop-view':
      return step.materialized
        ? `DROP MATERIALIZED VIEW ${renderTable(step.view)};`
        : `DROP VIEW ${renderTable(step.view)};`;
    case 'alter-owner':
      return renderAlterOwner(step.object, step.owner);
    case 'grant':
      return renderObjectPrivilege(step.object, step.grant, true);
    case 'revoke':
      return renderObjectPrivilege(step.object, step.grant, false);
    case 'alter-default-privileges':
      return renderDefaultPrivileges(step.privilege);
    case 'comment':
      return renderComment(step.target, step.text, targetVersion);
    default:
      return assertNever(step, 'render step');
  }
}

/**
 * One `COMMENT ON` statement for `target`: `text` is the single source of the value, and an
 * absent text is the removal (`IS NULL`). A carried node's own `comment` is never read, so a
 * stale node field cannot diverge from the step.
 */
function renderComment(
  target: CommentTarget,
  text: string | undefined,
  targetVersion: number,
): string {
  if (target.kind === 'not-null') {
    assertDeclarationsSupported(
      [
        {
          form: 'not-null-comment',
          origin: 'step',
          step: -1,
          table: target.table,
          column: target.column.name,
          floor: NOT_NULL_DECLARATION_MIN_MAJOR,
        },
      ],
      targetVersion,
    );
  }
  const value = text === undefined ? 'NULL' : renderCommentLiteral(text);
  return `COMMENT ON ${renderCommentTarget(target)} IS ${value};`;
}

/**
 * The object clause of a `COMMENT ON` statement. An unnamed index or constraint is named by the
 * same conventional formula its drop uses, because PostgreSQL keeps the server-generated name;
 * an index is schema-qualified like a drop, while a constraint is scoped by `ON <table>`. A
 * not-null fact names its stored `notNullName`, or the conventional formula the import stripped
 * from a generated name, so the comment targets the constraint the server actually kept.
 */
function renderCommentTarget(target: CommentTarget): string {
  switch (target.kind) {
    case 'table':
      return `TABLE ${renderTable(target.table)}`;
    case 'column':
      return `COLUMN ${renderTable(target.table)}.${quoteIdentifier(target.column)}`;
    case 'identity-sequence': {
      if (target.sequenceName === undefined) {
        throw new RenderRefusalError(
          `refusing to render: identity column ${renderTable(target.table)}.${quoteIdentifier(target.column)} has a comment but no modeled sequence name`,
        );
      }
      return `SEQUENCE ${renderSequence(target.sequenceName)}`;
    }
    case 'not-null': {
      // An explicit name is modeled; a generated one was stripped on import, so resolve the
      // name the server keeps for the not-null fact on this column.
      const { name, originalName } = commentTargetServerName(target);
      return `CONSTRAINT ${quoteIdentifier(originalName ?? name)} ON ${renderTable(target.table)}`;
    }
    case 'sequence':
      return `SEQUENCE ${renderSequence(target.sequence)}`;
    case 'view':
      return `${target.materialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${renderTable(target.view)}`;
    case 'view-column':
      return `COLUMN ${renderTable(target.view)}.${quoteIdentifier(target.column)}`;
    case 'extension':
      return `EXTENSION ${quoteIdentifier(target.extension.name)}`;
    case 'routine':
      return `${target.routine.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION'} ${renderRoutineSignature(target.routine)}`;
    case 'trigger':
      return `TRIGGER ${quoteIdentifier(target.trigger.name)} ON ${renderTable(target.trigger.table)}`;
    case 'rule':
      return `RULE ${quoteIdentifier(target.rule.name)} ON ${renderTable(target.rule.table)}`;
    case 'index': {
      const { name, originalName } = commentTargetServerName(target);
      return `INDEX ${quoteIdentifier(target.table.schema)}.${quoteIdentifier(originalName ?? name)}`;
    }
    case 'primary-key': {
      const { name, originalName } = commentTargetServerName(target);
      return `CONSTRAINT ${quoteIdentifier(originalName ?? name)} ON ${renderTable(target.table)}`;
    }
    case 'unique-constraint': {
      const { name, originalName } = commentTargetServerName(target);
      return `CONSTRAINT ${quoteIdentifier(originalName ?? name)} ON ${renderTable(target.table)}`;
    }
    case 'check-constraint': {
      const { name, originalName } = commentTargetServerName(target);
      return `CONSTRAINT ${quoteIdentifier(originalName ?? name)} ON ${renderTable(target.table)}`;
    }
    case 'foreign-key': {
      const { name, originalName } = commentTargetServerName(target);
      return `CONSTRAINT ${quoteIdentifier(originalName ?? name)} ON ${renderTable(target.table)}`;
    }
    case 'exclusion-constraint': {
      const { name, originalName } = commentTargetServerName(target);
      return `CONSTRAINT ${quoteIdentifier(originalName ?? name)} ON ${renderTable(target.table)}`;
    }
  }
}

/**
 * `text` as a PostgreSQL string literal. A line-safe text — no backslash and no C0/DEL control —
 * renders as `'…'` with embedded quotes doubled. Any backslash or control character switches to
 * `E'…'`: `\` becomes `\\`, `'` becomes `''`, newline/tab/carriage return become `\n`/`\t`/`\r`,
 * and every other C0/DEL control becomes `\xHH`, so a multi-line comment stays one statement on
 * one line. Unicode passes through unchanged. NUL is the one refused input: no PostgreSQL text
 * can carry it, and rendering it would silently truncate the statement at the server.
 */
function renderCommentLiteral(text: string): string {
  if (text.includes('\u0000')) {
    throw new RenderRefusalError('refusing to render: a comment cannot contain a NUL character');
  }
  let escaped = false;
  let body = '';
  for (const character of text) {
    if (character === '\\') {
      escaped = true;
      body += '\\\\';
    } else if (character === "'") {
      body += "''";
    } else if (character === '\n') {
      escaped = true;
      body += '\\n';
    } else if (character === '\r') {
      escaped = true;
      body += '\\r';
    } else if (character === '\t') {
      escaped = true;
      body += '\\t';
    } else {
      const codePoint = character.codePointAt(0)!;
      if (codePoint < 0x20 || codePoint === 0x7f) {
        escaped = true;
        body += `\\x${codePoint.toString(16).padStart(2, '0')}`;
      } else {
        body += character;
      }
    }
  }
  return escaped ? `E'${body}'` : `'${body}'`;
}

/** The textual value of one storage parameter as a PostgreSQL string literal. */
function renderStorageLiteral(value: string): string {
  if (value.includes('\u0000')) {
    throw new RenderRefusalError(
      'refusing to render: a storage parameter cannot contain a NUL character',
    );
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/** The sorted `WITH (key = 'value', …)` tail of a create-table, or the empty string. */
function renderStorageParameterWith(
  parameters: Readonly<Record<string, string>> | undefined,
): string {
  if (parameters === undefined) return '';
  const keys = Object.keys(parameters).sort();
  if (keys.length === 0) return '';
  return `WITH (${keys
    .map((key) => `${quoteIdentifier(key)} = ${renderStorageLiteral(parameters[key]!)}`)
    .join(', ')})`;
}

/** One sorted `SET` statement then one sorted `RESET` statement; a key never appears in both. */
function renderStorageParameterAlter(
  table: TableIdentity,
  set: Readonly<Record<string, string>>,
  reset: readonly string[],
): string {
  const name = renderTable(table);
  const statements: string[] = [];
  const setKeys = Object.keys(set).sort();
  if (setKeys.length > 0) {
    statements.push(
      `ALTER TABLE ${name} SET (${setKeys
        .map((key) => `${quoteIdentifier(key)} = ${renderStorageLiteral(set[key]!)}`)
        .join(', ')});`,
    );
  }
  const resetKeys = [...reset].sort();
  if (resetKeys.length > 0) {
    statements.push(
      `ALTER TABLE ${name} RESET (${resetKeys.map((key) => quoteIdentifier(key)).join(', ')});`,
    );
  }
  return statements.join('\n');
}

/** One bound value in the source's spelling: opaque literal text or a PostgreSQL bound marker. */
function renderBoundValue(value: BoundValue): string {
  switch (value.kind) {
    case 'literal':
      return value.text;
    case 'minvalue':
      return 'MINVALUE';
    case 'maxvalue':
      return 'MAXVALUE';
    case 'null':
      return 'NULL';
  }
}

/** The `FOR VALUES …` / `DEFAULT` clause that attaches a table with `bound`. */
function renderPartitionBoundClause(bound: NonNullable<Table['partitionOf']>['bound']): string {
  switch (bound.kind) {
    case 'default':
      return 'DEFAULT';
    case 'range':
      return `FOR VALUES FROM (${bound.lower
        .map(renderBoundValue)
        .join(', ')}) TO (${bound.upper.map(renderBoundValue).join(', ')})`;
    case 'list':
      return `FOR VALUES IN (${bound.values.map(renderBoundValue).join(', ')})`;
    case 'hash':
      return `FOR VALUES WITH (MODULUS ${bound.modulus}, REMAINDER ${bound.remainder})`;
  }
}

/** The `PARTITION BY` suffix of a create or alter statement; no `INHERITS` form is modeled. */
function renderPartitionBy(partition: NonNullable<Table['partition']>): string {
  return `PARTITION BY ${partition.strategy.toUpperCase()} (${partition.key
    .map((key) => quoteIdentifier(key))
    .join(', ')})`;
}

/**
 * `CREATE [UNLOGGED] TABLE` for `table`, one column per line and the primary key trailing.
 * An explicit storage or compression cannot render inline in the create statement, so each
 * such column's post-data `ALTER TABLE ONLY` statements follow it, storage before compression,
 * in column order. An `unlogged` table states `UNLOGGED`. A partitioned table states its
 * `PARTITION BY` in the suffix; a child is attached by its own step, not by `INHERITS`.
 */
function renderCreateTable(table: Table, targetVersion: number): string {
  if ((table.unsupportedForms ?? []).length > 0) {
    throw new RenderRefusalError(unsupportedMemberMessage(table));
  }
  const persistence = table.persistence === 'unlogged' ? 'UNLOGGED ' : '';
  const lines = table.columns.map((column) => `    ${renderColumn(table, column, targetVersion)}`);
  if (table.primaryKey !== undefined) lines.push(`    ${renderPrimaryKey(table.primaryKey)}`);
  const body = lines
    .map((line, index) => (index === lines.length - 1 ? line : `${line},`))
    .join('\n');
  const withClause = renderStorageParameterWith(table.storageParameters);
  const clauses = [
    ...(withClause === '' ? [] : [withClause]),
    ...(table.partition === undefined ? [] : [renderPartitionBy(table.partition)]),
  ];
  const suffix = clauses.length === 0 ? '' : ` ${clauses.join(' ')}`;
  const statements = [
    lines.length === 0
      ? `CREATE ${persistence}TABLE ${renderTable(table)} () ${suffix}`.trimEnd() + ';'
      : `CREATE ${persistence}TABLE ${renderTable(table)} (\n${body}\n)${suffix};`,
  ];
  for (const column of table.columns) {
    statements.push(...renderColumnAttributeStatements(table, column, targetVersion));
  }
  statements.push(
    ...renderObjectPrivileges({ kind: 'table', table }, table.privileges, table.owner),
  );
  return statements.join('\n');
}

/**
 * One added column: the `ADD COLUMN` statement and, for explicit attributes, the post-data
 * `ALTER TABLE ONLY` statements that state them, storage before compression.
 */
function renderAddColumn(table: TableIdentity, column: Column, targetVersion: number): string {
  const statements = [
    `ALTER TABLE ${renderTable(table)} ADD COLUMN ${renderColumn(table, column, targetVersion)};`,
  ];
  statements.push(...renderColumnAttributeStatements(table, column, targetVersion));
  return statements.join('\n');
}

/**
 * One column definition: name, type, and the `COLLATE` / `NOT NULL` / `DEFAULT` clauses it
 * carries, in PostgreSQL's grammar order. An explicit collation follows the type; a not-null
 * fact the model names renders PostgreSQL 18's inline `CONSTRAINT <name> NOT NULL`, and
 * without a name it stays the plain `NOT NULL`. The named form is gated at its floor: below 18
 * the inline name would be silently discarded. An identity descriptor renders nothing here:
 * the plan adds it with its own step. Storage and compression never render inline.
 */
function renderColumn(table: TableIdentity, column: Column, targetVersion: number): string {
  if (column.notNull && column.notNullName !== undefined) {
    assertDeclarationsSupported(
      [
        {
          form: 'named-not-null',
          origin: 'step',
          step: -1,
          table,
          column: column.name,
          floor: NOT_NULL_DECLARATION_MIN_MAJOR,
        },
      ],
      targetVersion,
    );
  }
  const collation = column.collation === undefined ? '' : ` COLLATE ${column.collation}`;
  const notNull =
    column.notNull && column.notNullName !== undefined
      ? ` CONSTRAINT ${quoteIdentifier(column.notNullName)} NOT NULL`
      : column.notNull
        ? ' NOT NULL'
        : '';
  // A generation expression is a column constraint and cannot be altered in place, so it renders
  // inline on create and add, before NOT NULL, and never on an alter-column. VIRTUAL is PostgreSQL
  // 18 syntax and is emitted as declared: version gating stays a named deferral (#57).
  const generation =
    column.generated === undefined
      ? ''
      : ` GENERATED ALWAYS AS (${column.generated.expression}) ${
          column.generated.stored ? 'STORED' : 'VIRTUAL'
        }`;
  const fallback = column.default === undefined ? '' : ` DEFAULT ${column.default}`;
  return `${quoteIdentifier(column.name)} ${column.type}${collation}${generation}${notNull}${fallback}`;
}

/**
 * The post-data statements a created or added column's explicit storage, compression, and
 * statistics target need: `ALTER TABLE ONLY … ALTER COLUMN … SET STORAGE …`, `… SET COMPRESSION
 * …`, and `… SET STATISTICS …`, in that order, each only when the column states it. Inline
 * `STORAGE`/`COMPRESSION` qualifiers are never rendered; `ONLY` matches the dump's post-data form,
 * and inheritance is out of scope. An absent value emits nothing here — the reset forms exist
 * only for an `alter-column` step.
 */
function renderColumnAttributeStatements(
  table: TableIdentity,
  column: Column,
  targetVersion: number,
): string[] {
  const statements: string[] = [];
  if (column.storage !== undefined) {
    statements.push(renderSetStorage(table, column.name, column.storage, targetVersion));
  }
  if (column.compression !== undefined) {
    statements.push(renderSetCompression(table, column.name, column.compression, targetVersion));
  }
  if (column.statisticsTarget !== undefined) {
    statements.push(renderSetStatistics(table, column.name, column.statisticsTarget));
  }
  return statements;
}

/** The first PostgreSQL major that accepts the synthesized `SET STORAGE DEFAULT` reset. */
const STORAGE_DEFAULT_MIN_MAJOR = 16;

/**
 * One `SET STORAGE` statement for a column: the explicit method in PostgreSQL's upper-case
 * word, or `DEFAULT` when the target states none (the storage removal). Every form — the
 * `CREATE TABLE`/`ADD COLUMN` tail, the post-`TYPE` restatement, and the standalone change —
 * carries the dump's post-data `ONLY` form; inheritance is out of scope. `DEFAULT` is a form
 * the renderer synthesizes, not one the model declares, so it consults the declared target:
 * below PostgreSQL 16 the statement does not exist and the renderer refuses rather than emit
 * SQL the declared server would reject. An explicit letter renders at every target.
 */
function renderSetStorage(
  table: TableIdentity,
  name: string,
  storage: ColumnStorage | undefined,
  targetVersion: number,
): string {
  if (storage === undefined && targetVersion < STORAGE_DEFAULT_MIN_MAJOR) {
    throw new RenderRefusalError(
      `refusing to render for PostgreSQL ${targetVersion}: SET STORAGE DEFAULT on ` +
        `${renderTable(table)} column ${quoteIdentifier(name)} needs PostgreSQL ` +
        `${STORAGE_DEFAULT_MIN_MAJOR} or newer`,
    );
  }
  const target = storage === undefined ? 'DEFAULT' : storage.toUpperCase();
  return `ALTER TABLE ONLY ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)} SET STORAGE ${target};`;
}

/** The first PostgreSQL major that accepts the synthesized `SET COMPRESSION default` reset. */
const COMPRESSION_DEFAULT_MIN_MAJOR = 14;

/**
 * One `SET COMPRESSION` statement for a column: the explicit method, or `default` when the
 * target states none (the compression removal). Every form — the `CREATE TABLE`/`ADD COLUMN`
 * tail, the post-`TYPE` restatement, and the standalone change — carries the dump's post-data
 * `ONLY` form; inheritance is out of scope. `default` is a form the renderer synthesizes, not
 * one the model declares, so it consults the declared target: below PostgreSQL 14 the statement
 * does not exist and the renderer refuses rather than emit SQL the declared server would
 * reject. An explicit method is a declaration with the same floor of 14; the gate reports it by
 * name before the statement is emitted.
 */
function renderSetCompression(
  table: TableIdentity,
  name: string,
  compression: ColumnCompression | undefined,
  targetVersion: number,
  detectedMajor?: number,
): string {
  if (compression === undefined && targetVersion < COMPRESSION_DEFAULT_MIN_MAJOR) {
    // Guidance only: the refusal and its floor still come from the declared target. The optional
    // clause names the connected server so a caller can tell a stricter target from an incapable
    // server; without it the message stays byte-identical to the long-standing one-line form.
    const guidance =
      detectedMajor === undefined
        ? ''
        : detectedMajor >= COMPRESSION_DEFAULT_MIN_MAJOR
          ? `; connected server ${detectedMajor} could accept this form`
          : `; connected server ${detectedMajor} also refuses this form`;
    throw new RenderRefusalError(
      `refusing to render for PostgreSQL ${targetVersion}: SET COMPRESSION default on ` +
        `${renderTable(table)} column ${quoteIdentifier(name)} needs PostgreSQL ` +
        `${COMPRESSION_DEFAULT_MIN_MAJOR} or newer${guidance}`,
    );
  }
  if (compression !== undefined) {
    assertDeclarationsSupported(
      [
        {
          form: 'explicit-compression',
          origin: 'step',
          step: -1,
          table,
          column: name,
          method: compression,
          floor: COMPRESSION_DECLARATION_MIN_MAJOR,
        },
      ],
      targetVersion,
    );
  }
  const target = compression === undefined ? 'default' : compression;
  return `ALTER TABLE ONLY ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)} SET COMPRESSION ${target};`;
}

/**
 * One `SET STATISTICS` statement for a column: the stated integer (including `0`), or `-1` for
 * an absent target — the universal reset spelling accepted on PostgreSQL 13–18, which keeps
 * this statement free of a version floor. The `ONLY` form matches the dump's post-data form.
 */
function renderSetStatistics(
  table: TableIdentity,
  name: string,
  statisticsTarget: number | undefined,
): string {
  const value = statisticsTarget === undefined ? -1 : statisticsTarget;
  return `ALTER TABLE ONLY ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)} SET STATISTICS ${value};`;
}

/** A primary-key constraint clause, with its name and attributes when it has them. */
function renderPrimaryKey(primaryKey: PrimaryKey): string {
  const name =
    primaryKey.name === undefined ? '' : `CONSTRAINT ${quoteIdentifier(primaryKey.name)} `;
  const columns = primaryKey.columns.map((column) => quoteIdentifier(column)).join(', ');
  return `${name}PRIMARY KEY (${columns})${renderDeferrability(primaryKey)}`;
}

/** A foreign-key constraint clause, with its name, referenced columns, actions, and attributes. */
function renderForeignKey(
  table: TableIdentity,
  foreignKey: ForeignKey,
  targetVersion: number,
): string {
  const name =
    foreignKey.name === undefined ? '' : `CONSTRAINT ${quoteIdentifier(foreignKey.name)} `;
  const columns = foreignKey.columns.map((column) => quoteIdentifier(column)).join(', ');
  const referenced =
    foreignKey.referencedColumns.length === 0
      ? ''
      : `(${foreignKey.referencedColumns.map((column) => quoteIdentifier(column)).join(', ')})`;
  const constraint = foreignKey.name ?? synthesizedForeignKeyName(table, foreignKey);
  return `${name}FOREIGN KEY (${columns}) REFERENCES ${renderTable(
    foreignKey.referencedTable,
  )}${referenced}${renderReferentialActions(foreignKey)}${renderDeferrability(
    foreignKey,
  )}${renderEnforcement(table, constraint, foreignKey.enforcement, targetVersion)}`;
}

/**
 * The deferrability clause of a constraint: `DEFERRABLE` and `INITIALLY DEFERRED`, in that
 * order and after every other clause. `INITIALLY DEFERRED` implies `DEFERRABLE`, so a stated
 * `initiallyDeferred` emits both words; `false` and absent render nothing, `NOT DEFERRABLE`
 * being PostgreSQL's default. Shared by the primary-key, unique, and foreign-key clauses.
 */
function renderDeferrability(constraint: {
  readonly deferrable?: boolean;
  readonly initiallyDeferred?: boolean;
}): string {
  const deferrable = constraint.deferrable === true || constraint.initiallyDeferred === true;
  const initiallyDeferred = constraint.initiallyDeferred === true;
  return `${deferrable ? ' DEFERRABLE' : ''}${initiallyDeferred ? ' INITIALLY DEFERRED' : ''}`;
}

/**
 * The `NOT VALID` / `NOT ENFORCED` tail of a constraint; absent means valid and enforced, the
 * default. PostgreSQL reports a `NOT ENFORCED` constraint as `NOT VALID` too, but the model
 * keeps the two states apart, and the renderer states the declaration the model carries — after
 * checking it against the declared target, since no server below PostgreSQL 18 parses it.
 */
function renderEnforcement(
  table: TableIdentity,
  constraint: string,
  enforcement: ConstraintEnforcement | undefined,
  targetVersion: number,
): string {
  switch (enforcement) {
    case undefined:
      return '';
    case 'not-valid':
      return ' NOT VALID';
    case 'not-enforced':
      assertDeclarationsSupported(
        [
          {
            form: 'not-enforced',
            origin: 'step',
            step: -1,
            table,
            constraint,
            floor: NOT_NULL_DECLARATION_MIN_MAJOR,
          },
        ],
        targetVersion,
      );
      return ' NOT ENFORCED';
  }
}

/** The stated `ON UPDATE` / `ON DELETE` actions, in that order; each is optional. */
function renderReferentialActions(foreignKey: ForeignKey): string {
  const onUpdate = foreignKey.onUpdate === undefined ? '' : ` ON UPDATE ${foreignKey.onUpdate}`;
  const onDelete = foreignKey.onDelete === undefined ? '' : ` ON DELETE ${foreignKey.onDelete}`;
  return `${onUpdate}${onDelete}`;
}

/** A unique-constraint clause, with its name and attributes when it has them. */
function renderUniqueConstraint(uniqueConstraint: UniqueConstraint): string {
  const name =
    uniqueConstraint.name === undefined
      ? ''
      : `CONSTRAINT ${quoteIdentifier(uniqueConstraint.name)} `;
  const columns = uniqueConstraint.columns.map((column) => quoteIdentifier(column)).join(', ');
  return `${name}UNIQUE (${columns})${renderDeferrability(uniqueConstraint)}`;
}

/**
 * A check-constraint clause, with its name when it has one and its enforcement tail; the
 * expression is opaque text.
 */
function renderCheckConstraint(
  table: TableIdentity,
  checkConstraint: CheckConstraint,
  targetVersion: number,
): string {
  const name =
    checkConstraint.name === undefined
      ? ''
      : `CONSTRAINT ${quoteIdentifier(checkConstraint.name)} `;
  const constraint = checkConstraint.name ?? synthesizedCheckConstraintName(table, checkConstraint);
  return `${name}CHECK (${checkConstraint.expression})${renderEnforcement(
    table,
    constraint,
    checkConstraint.enforcement,
    targetVersion,
  )}`;
}

/**
 * An exclusion-constraint clause, with its name when it has one. The access method defaults to
 * PostgreSQL's `gist` when absent, the elements are opaque canonical text, and the `WHERE`
 * clause and deferrability ride at the end in that order (ADR 0024, render as declared).
 */
function renderExclusionConstraint(exclusionConstraint: ExclusionConstraint): string {
  const name =
    exclusionConstraint.name === undefined
      ? ''
      : `CONSTRAINT ${quoteIdentifier(exclusionConstraint.name)} `;
  const accessMethod = exclusionConstraint.accessMethod ?? 'gist';
  const where =
    exclusionConstraint.where === undefined ? '' : ` WHERE ${exclusionConstraint.where}`;
  return `${name}EXCLUDE USING ${accessMethod} (${exclusionConstraint.elements})${where}${renderDeferrability(
    exclusionConstraint,
  )}`;
}

/**
 * `CREATE [UNIQUE] INDEX [CONCURRENTLY] [name] ON <owner> USING btree (<elements>) [INCLUDE
 * (…)] [WHERE …]`: a plain element is a quoted column, an expression is its raw authored text,
 * and the partial clause is carried exactly as stored (ADR 0024, render as declared).
 */
function renderCreateIndex(owner: IndexOwner, index: Index, concurrently: boolean): string {
  const relation = indexOwnerRelation(owner);
  const unique = index.unique ? 'UNIQUE ' : '';
  const concurrent = concurrently ? 'CONCURRENTLY ' : '';
  const name = index.name === undefined ? '' : `${quoteIdentifier(index.name)} `;
  const elements = index.columns.map((element) =>
    typeof element === 'string' ? quoteIdentifier(element) : element.expression,
  );
  const include =
    index.include === undefined
      ? ''
      : ` INCLUDE (${index.include.map(quoteIdentifier).join(', ')})`;
  const where = index.where === undefined ? '' : ` WHERE ${index.where}`;
  return `CREATE ${unique}INDEX ${concurrent}${name}ON ${renderTable(
    relation,
  )} USING btree (${elements.join(', ')})${include}${where};`;
}

/**
 * `DROP INDEX [CONCURRENTLY] <schema>.<name>`, synthesizing the conventional name when
 * absent. Unlike `CREATE INDEX`, whose name lands in the owner's schema, a `DROP INDEX` with
 * a bare name resolves through `search_path`, so the index must be qualified with the schema
 * of the relation it belongs to.
 */
function renderDropIndex(owner: IndexOwner, index: Index, concurrently: boolean): string {
  const relation = indexOwnerRelation(owner);
  const concurrent = concurrently ? 'CONCURRENTLY ' : '';
  const name = index.name ?? synthesizedIndexName(relation, index);
  return `DROP INDEX ${concurrent}${quoteIdentifier(relation.schema)}.${quoteIdentifier(name)};`;
}

/**
 * One `alter-column` step as its statements, joined `\n`, in the step's fixed order: the
 * merged `TYPE` statement when the type or the collation differs, the per-field not-null and
 * default statements, then `SET STORAGE`, then `SET COMPRESSION`, then `SET STATISTICS`. The
 * merged statement reads both halves from the step's target `attributes` carrier and states the
 * target collation only when it has one; a `TYPE` statement resets storage and compression to
 * the type's defaults, so the carrier's explicit values are restated after it. It preserves
 * `attstattarget`, though: a reset to absent still needs an explicit `SET STATISTICS -1`, and a
 * stated target is restated after `TYPE`. With no type or collation change, a storage,
 * compression, or statistics field states its own `SET` statement, the absent target restoring
 * the default (`-1` for statistics). Every `SET` statement carries the dump's post-data `ONLY`
 * form; only the merged `TYPE` statement stays bare. A `type` or `collation` field without its
 * carrier is a malformed plan and throws.
 */
function renderAlterColumn(
  table: TableIdentity,
  name: string,
  fields: readonly ColumnFieldChange[],
  attributes: ColumnAttributes | undefined,
  targetVersion: number,
  detectedMajor?: number,
): string {
  const statement = `ALTER TABLE ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)}`;
  const merged = fields.some((field) => field.field === 'type' || field.field === 'collation');
  const carrier = merged ? requiredAttributes(table, name, attributes) : undefined;
  const statements: string[] = [];
  if (carrier !== undefined) {
    const collation = carrier.collation === undefined ? '' : ` COLLATE ${carrier.collation}`;
    statements.push(`${statement} TYPE ${carrier.type}${collation};`);
  }
  for (const field of fields) {
    if (field.field === 'notNull' || field.field === 'default') {
      statements.push(renderColumnAlteration(table, name, field));
    }
  }
  if (carrier !== undefined) {
    // The TYPE statement's reset matches a target that states no storage or compression, so only
    // the explicit ones restate. It does not reset attstattarget, so a target that states none
    // still needs an explicit -1 when the step is a reset.
    if (carrier.storage !== undefined) {
      statements.push(renderSetStorage(table, name, carrier.storage, targetVersion));
    }
    if (carrier.compression !== undefined) {
      statements.push(renderSetCompression(table, name, carrier.compression, targetVersion));
    }
    if (carrier.statisticsTarget !== undefined) {
      statements.push(renderSetStatistics(table, name, carrier.statisticsTarget));
    } else if (
      fields.some((field) => field.field === 'statisticsTarget' && field.after === undefined)
    ) {
      statements.push(renderSetStatistics(table, name, undefined));
    }
  } else {
    for (const field of fields) {
      if (field.field === 'storage') {
        statements.push(renderSetStorage(table, name, field.after, targetVersion));
      } else if (field.field === 'compression') {
        statements.push(
          renderSetCompression(table, name, field.after, targetVersion, detectedMajor),
        );
      } else if (field.field === 'statisticsTarget') {
        statements.push(renderSetStatistics(table, name, field.after));
      }
    }
  }
  return statements.join('\n');
}

/**
 * The step's target `attributes` carrier, or a malformed-plan error: a `type` or `collation`
 * field drives the merged `TYPE` statement whose type and collation both come from the
 * carrier, so a step without one cannot render the change it carries.
 */
function requiredAttributes(
  table: TableIdentity,
  name: string,
  attributes: ColumnAttributes | undefined,
): ColumnAttributes {
  if (attributes === undefined) {
    throw new Error(
      `alter-column on ${renderTable(table)}.${quoteIdentifier(name)} must carry the target attributes of a type or collation change`,
    );
  }
  return attributes;
}

/**
 * One per-field `ALTER COLUMN` statement for a differing not-null or default value; every
 * other field belongs to the merged `TYPE` builder or the storage/compression/statistics
 * statements, so reaching here means the plan is malformed.
 */
function renderColumnAlteration(
  table: TableIdentity,
  name: string,
  field: ColumnFieldChange,
): string {
  const statement = `ALTER TABLE ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)}`;
  switch (field.field) {
    case 'notNull':
      return `${statement} ${field.after ? 'SET' : 'DROP'} NOT NULL;`;
    case 'notNullName':
      // The plan consumes a name-involved change into drop-not-null/add-not-null steps, so a
      // name never reaches an alter-column; reaching here means the plan is malformed.
      throw new Error(
        `alter-column on ${renderTable(table)}.${quoteIdentifier(name)} must not carry a not-null name`,
      );
    case 'type':
    case 'collation':
    case 'storage':
    case 'compression':
    case 'statisticsTarget':
      // The merged TYPE builder and the storage/compression/statistics statements own these
      // fields — a TYPE statement restates the target collation and the SET statements state
      // storage, compression, and statistics — so they never reach the per-field renderer;
      // reaching here means the plan is malformed.
      throw new Error(
        `alter-column on ${renderTable(table)}.${quoteIdentifier(name)} must not carry a ${field.field} change`,
      );
    case 'default':
      return field.after === undefined
        ? `${statement} DROP DEFAULT;`
        : `${statement} SET DEFAULT ${field.after};`;
    case 'generated':
      // A generation expression cannot be altered in place; the plan decomposes every generated
      // difference into a drop-column and an add-column, so reaching here is a malformed plan.
      throw new Error(
        `alter-column on ${renderTable(table)}.${quoteIdentifier(name)} must not carry a generated change`,
      );
  }
}

/**
 * One full-explicit `ADD GENERATED … AS IDENTITY` statement, every effective option stated in
 * `create-sequence`'s field order minus `AS`; `SEQUENCE NAME` only when modeled.
 */
function renderAddIdentity(table: TableIdentity, name: string, identity: Identity): string {
  const generated = identity.generated === 'always' ? 'ALWAYS' : 'BY DEFAULT';
  const clauses = [
    ...(identity.sequenceName === undefined
      ? []
      : [`SEQUENCE NAME ${renderSequence(identity.sequenceName)}`]),
    `INCREMENT BY ${identity.increment}`,
    `MINVALUE ${identity.minValue}`,
    `MAXVALUE ${identity.maxValue}`,
    `START WITH ${identity.start}`,
    `CACHE ${identity.cache}`,
    identity.cycle ? 'CYCLE' : 'NO CYCLE',
  ];
  return (
    `ALTER TABLE ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)}` +
    ` ADD GENERATED ${generated} AS IDENTITY ( ${clauses.join(' ')} );`
  );
}

/** `DROP IDENTITY` for a column the plan keeps. */
function renderDropIdentity(table: TableIdentity, name: string): string {
  return `ALTER TABLE ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)} DROP IDENTITY;`;
}

/** One `ALTER … SET` statement carrying one clause per changed identity field, in field order. */
function renderAlterIdentity(
  table: TableIdentity,
  name: string,
  fields: readonly IdentityFieldChange[],
): string {
  const clauses = fields.map(renderIdentityAlteration).join(' ');
  return `ALTER TABLE ${renderTable(table)} ALTER COLUMN ${quoteIdentifier(name)} ${clauses};`;
}

/** One differing identity field as its `SET` clause; never `AS` and never a sequence name. */
function renderIdentityAlteration(field: IdentityFieldChange): string {
  switch (field.field) {
    case 'generated':
      return field.after === 'always' ? 'SET GENERATED ALWAYS' : 'SET GENERATED BY DEFAULT';
    case 'increment':
      return `SET INCREMENT BY ${field.after}`;
    case 'minValue':
      return `SET MINVALUE ${field.after}`;
    case 'maxValue':
      return `SET MAXVALUE ${field.after}`;
    case 'start':
      return `SET START WITH ${field.after}`;
    case 'cache':
      return `SET CACHE ${field.after}`;
    case 'cycle':
      return field.after ? 'SET CYCLE' : 'SET NO CYCLE';
  }
}

/** A schema-qualified table reference: `<schema>.<name>`, each part quoted as needed. */
function renderTable(identity: TableIdentity): string {
  return `${quoteIdentifier(identity.schema)}.${quoteIdentifier(identity.name)}`;
}

/**
 * `CREATE [OR REPLACE] [MATERIALIZED] VIEW <qname> AS <definition>[ WITH … CHECK OPTION]`, a
 * materialized view always ending in `WITH NO DATA`. The definition is emitted exactly as
 * stored. A `replace-view` step that carries a materialized view cannot render soundly —
 * PostgreSQL has no `CREATE OR REPLACE MATERIALIZED VIEW` — so the hand-built plan is refused.
 */
function renderView(view: View, replace: boolean): string {
  if (replace && view.materialized) {
    throw new RenderRefusalError(
      `refusing to render: replace-view on ${renderTable(view)} cannot replace a materialized view`,
    );
  }
  const kind = view.materialized ? 'MATERIALIZED VIEW' : 'VIEW';
  const replacement = replace ? 'OR REPLACE ' : '';
  const checkOption =
    view.checkOption === undefined
      ? ''
      : ` WITH ${view.checkOption === 'local' ? 'LOCAL' : 'CASCADED'} CHECK OPTION`;
  const data = view.materialized ? ' WITH NO DATA' : '';
  return `CREATE ${replacement}${kind} ${renderTable(view)} AS ${view.definition}${checkOption}${data};`;
}

/** A schema-qualified sequence reference, quoted exactly like a table reference. */
function renderSequence(identity: SequenceIdentity): string {
  return renderTable(identity);
}

/** `name(arg, …)` for a routine reference; argument types are opaque canonical text. */
function renderRoutineSignature(routine: RoutineReference): string {
  return `${renderQualifiedName(routine)}(${routine.args.join(', ')})`;
}

/** One parameter of a routine: mode (IN omitted), quoted name, opaque type, and DEFAULT text. */
function renderRoutineArgument(argument: RoutineArgument): string {
  const mode =
    argument.mode === 'inout'
      ? 'INOUT '
      : argument.mode === 'out'
        ? 'OUT '
        : argument.mode === 'variadic'
          ? 'VARIADIC '
          : '';
  const name = argument.name === undefined ? '' : `${quoteIdentifier(argument.name)} `;
  const defaultValue = argument.default === undefined ? '' : ` DEFAULT ${argument.default}`;
  return `${mode}${name}${argument.type}${defaultValue}`;
}

/** One `RETURNS TABLE` column: quoted name when stated, then the opaque type. */
function renderTableParameter(argument: RoutineArgument): string {
  return `${argument.name === undefined ? '' : `${quoteIdentifier(argument.name)} `}${argument.type}`;
}

/**
 * `CREATE [OR REPLACE] FUNCTION|PROCEDURE …` with the modeled options in PostgreSQL's grammar
 * order: `RETURNS`, `LANGUAGE`, `WINDOW`, volatility, `LEAKPROOF`, `STRICT`, security,
 * `PARALLEL`, `COST`, `ROWS`, `SUPPORT`, `SET … TO`, then the opaque `AS` body verbatim.
 * `TABLE` parameters are shape, not arguments: they render as `RETURNS TABLE (…)` and never in
 * the argument list. A procedure never states `RETURNS`.
 */
function renderRoutine(routine: Routine, replace: boolean): string {
  const kind = routine.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
  const parameters = routine.parameters ?? [];
  const tableParameters = parameters.filter((parameter) => parameter.mode === 'table');
  const argumentList = parameters
    .filter((parameter) => parameter.mode !== 'table')
    .map(renderRoutineArgument);
  const returns =
    routine.kind === 'procedure'
      ? ''
      : tableParameters.length > 0
        ? ` RETURNS TABLE (${tableParameters.map(renderTableParameter).join(', ')})`
        : routine.returnType === undefined
          ? ''
          : ` RETURNS ${routine.returnType}`;
  const clauses: string[] = [];
  if (routine.language !== undefined) clauses.push(`LANGUAGE ${quoteIdentifier(routine.language)}`);
  if (routine.window === true) clauses.push('WINDOW');
  if (routine.volatility !== 'volatile') clauses.push(routine.volatility.toUpperCase());
  if (routine.leakproof === true) clauses.push('LEAKPROOF');
  if (routine.strict) clauses.push('STRICT');
  if (routine.security === 'definer') clauses.push('SECURITY DEFINER');
  if (routine.parallel !== 'unsafe') clauses.push(`PARALLEL ${routine.parallel.toUpperCase()}`);
  if (routine.cost !== undefined) clauses.push(`COST ${routine.cost}`);
  if (routine.rows !== undefined) clauses.push(`ROWS ${routine.rows}`);
  if (routine.support !== undefined) clauses.push(`SUPPORT ${routine.support}`);
  for (const key of Object.keys(routine.set ?? {}).sort()) {
    clauses.push(`SET ${key} TO ${routine.set![key]!}`);
  }
  clauses.push(`AS ${routine.body}`);
  return `CREATE ${replace ? 'OR REPLACE ' : ''}${kind} ${renderQualifiedName(routine)}(${argumentList.join(', ')})${returns} ${clauses.join(' ')};`;
}

/** `DROP FUNCTION|PROCEDURE name(args)`; the argument list is the identity's canonical types. */
function renderDropRoutine(routine: RoutineReference): string {
  const kind = routine.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
  return `DROP ${kind} ${renderRoutineSignature(routine)};`;
}

/** `CREATE TRIGGER …`: timing, events (with `UPDATE OF` columns), level, WHEN, then the function. */
function renderCreateTrigger(trigger: Trigger): string {
  const timing = trigger.timing.toUpperCase();
  const events = trigger.events
    .map((event) =>
      event === 'update' && trigger.columns !== undefined && trigger.columns.length > 0
        ? `UPDATE OF ${trigger.columns.map(quoteIdentifier).join(', ')}`
        : event.toUpperCase(),
    )
    .join(' OR ');
  const level = `FOR EACH ${trigger.level === 'row' ? 'ROW' : 'STATEMENT'}`;
  const when = trigger.when === undefined ? '' : ` WHEN (${trigger.when})`;
  const constraint = trigger.constraint === true ? 'CONSTRAINT ' : '';
  return (
    `CREATE ${constraint}TRIGGER ${quoteIdentifier(trigger.name)} ${timing} ${events}` +
    ` ON ${renderTable(trigger.table)} ${level}${when}` +
    ` EXECUTE FUNCTION ${renderQualifiedName(trigger.function)}();`
  );
}

/** `DROP TRIGGER name ON table`. */
function renderDropTrigger(trigger: ProgrammableObjectIdentity): string {
  return `DROP TRIGGER ${quoteIdentifier(trigger.name)} ON ${renderTable(trigger.table)};`;
}

/**
 * `CREATE [OR REPLACE] RULE … DO INSTEAD NOTHING`; PostgreSQL discards an action-free rule that
 * is not INSTEAD, so a model carrying one cannot render soundly. Any rule with actions is kept
 * with a named refusal, never partially modeled; a non-table target is refused in the final pass.
 */
function renderCreateRule(rule: Rule, replace: boolean): string {
  if (rule.also === true) {
    throw new RenderRefusalError(
      `refusing to render: rule ${renderTable(rule.table)}.${quoteIdentifier(rule.name)} is not INSTEAD and has no action; PostgreSQL discards it`,
    );
  }
  const where = rule.where === undefined ? '' : ` WHERE ${rule.where}`;
  return (
    `CREATE ${replace ? 'OR REPLACE ' : ''}RULE ${quoteIdentifier(rule.name)}` +
    ` AS ON ${rule.event.toUpperCase()} TO ${renderTable(rule.table)}${where}` +
    ` DO INSTEAD NOTHING;`
  );
}

/** `DROP RULE name ON table`. */
function renderDropRule(rule: ProgrammableObjectIdentity): string {
  return `DROP RULE ${quoteIdentifier(rule.name)} ON ${renderTable(rule.table)};`;
}

/** `ALTER TABLE|SEQUENCE <qname> OWNER TO <role>`; role names are opaque quoted identifiers. */
function renderAlterOwner(object: ObjectPrivilegeTarget, owner: string): string {
  return `ALTER ${renderPrivilegeObject(object)} OWNER TO ${quoteIdentifier(owner)};`;
}

/** The object a grant, revoke, or owner alter addresses, in PostgreSQL's object grammar. */
function renderPrivilegeObject(object: ObjectPrivilegeTarget): string {
  switch (object.kind) {
    case 'table':
      return `TABLE ${renderTable(object.table)}`;
    case 'sequence':
      return `SEQUENCE ${renderSequence(object.sequence)}`;
    case 'routine':
      return `${object.routine.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION'} ${renderRoutineSignature(object.routine)}`;
  }
}

/** The relation an index belongs to: its table or its materialized view. */
function indexOwnerRelation(owner: IndexOwner): TableIdentity {
  switch (owner.kind) {
    case 'table':
      return owner.table;
    case 'materialized-view':
      return owner.view;
  }
}

/** `PUBLIC` is SQL's keyword and stays bare; every other grantee is a quoted role name. */
function renderGrantee(grantee: string): string {
  return grantee === 'PUBLIC' ? 'PUBLIC' : quoteIdentifier(grantee);
}

/** The privilege list as declared: `ALL` stays the marker, explicit names render as written. */
function renderPrivilegeList(grant: Grant): string {
  const privileges = grant.privileges === 'ALL' ? 'ALL' : grant.privileges.join(', ');
  return grant.columns === undefined
    ? privileges
    : `${privileges} (${grant.columns.map(quoteIdentifier).join(', ')})`;
}

/** One `GRANT` or `REVOKE` on a table or sequence, with `WITH GRANT OPTION` only on grants. */
function renderObjectPrivilege(
  object: ObjectPrivilegeTarget,
  grant: Grant,
  isGrant: boolean,
): string {
  const action = isGrant ? 'GRANT' : 'REVOKE';
  const preposition = isGrant ? 'TO' : 'FROM';
  const option = isGrant && grant.grantOption === true ? ' WITH GRANT OPTION' : '';
  return `${action} ${renderPrivilegeList(grant)} ON ${renderPrivilegeObject(object)} ${preposition} ${renderGrantee(grant.grantee)}${option};`;
}

/** A created object's grants, then its role owner: both are post-create statements. */
function renderObjectPrivileges(
  object: ObjectPrivilegeTarget,
  privileges: readonly Grant[] | undefined,
  owner: string | undefined,
): readonly string[] {
  return [
    ...(privileges ?? []).map((grant) => renderObjectPrivilege(object, grant, true)),
    ...(owner === undefined ? [] : [renderAlterOwner(object, owner)]),
  ];
}

/**
 * One default-privilege scope as one statement per grant: PostgreSQL accepts one grantee per
 * statement, and a scope may carry several grants with different privilege lists. The revoke
 * scopes arrive before the grant scopes in canonical order, so a REVOKE never erases its GRANT.
 * `WITH GRANT OPTION` belongs to GRANT only; a REVOKE statement cannot carry it.
 */
function renderDefaultPrivileges(privilege: DefaultPrivilege): string {
  const roles =
    privilege.roles === undefined
      ? ''
      : ` FOR ROLE ${privilege.roles.map(quoteIdentifier).join(', ')}`;
  const schemas =
    privilege.schemas === undefined
      ? ''
      : ` IN SCHEMA ${privilege.schemas.map(quoteIdentifier).join(', ')}`;
  const isGrant = privilege.kind === 'grant';
  const action = isGrant ? 'GRANT' : 'REVOKE';
  const preposition = isGrant ? 'TO' : 'FROM';
  const on = privilege.objectType === 'table' ? 'TABLES' : 'SEQUENCES';
  return privilege.grants
    .map((grant) => {
      const option = isGrant && grant.grantOption === true ? ' WITH GRANT OPTION' : '';
      return (
        `ALTER DEFAULT PRIVILEGES${roles}${schemas} ${action} ${renderPrivilegeList(grant)}` +
        ` ON ${on} ${preposition} ${renderGrantee(grant.grantee)}${option};`
      );
    })
    .join('\n');
}

/**
 * `CREATE EXTENSION <name> WITH SCHEMA <schema>`, both identifiers quoted by need. The name is
 * never schema-qualified and the statement never states `IF NOT EXISTS`: a create applies to a
 * database without the extension, and drift must surface rather than be silently tolerated.
 */
function renderCreateExtension(extension: Extension): string {
  return (
    `CREATE EXTENSION ${quoteIdentifier(extension.name)}` +
    ` WITH SCHEMA ${quoteIdentifier(extension.schema)};`
  );
}

/**
 * `ALTER EXTENSION <name> SET SCHEMA <schema>`, the destination read from the step's
 * value-carrying `schema` field, so no baseline lookup is needed. A hand-built step without the
 * field is malformed and throws rather than render a guessed destination.
 */
function renderAlterExtension(
  extension: ExtensionIdentity,
  fields: readonly ExtensionFieldChange[],
): string {
  const schema = fields.find((field) => field.field === 'schema');
  if (schema === undefined) {
    throw new Error(
      `render: alter-extension for ${JSON.stringify(extension.name)} carries no schema field`,
    );
  }
  return `ALTER EXTENSION ${quoteIdentifier(extension.name)} SET SCHEMA ${quoteIdentifier(
    schema.after,
  )};`;
}

/** `DROP EXTENSION <name>`, the name bare and never schema-qualified. */
function renderDropExtension(extension: ExtensionIdentity): string {
  return `DROP EXTENSION ${quoteIdentifier(extension.name)};`;
}

/** `CREATE SEQUENCE` in canonical full-explicit form, every effective option stated. */
function renderCreateSequence(sequence: Sequence): string {
  const cycle = sequence.cycle ? 'CYCLE' : 'NO CYCLE';
  const statements = [
    `CREATE SEQUENCE ${renderSequence(sequence)} AS ${sequence.dataType}` +
      ` INCREMENT BY ${sequence.increment} MINVALUE ${sequence.minValue}` +
      ` MAXVALUE ${sequence.maxValue} START WITH ${sequence.start}` +
      ` CACHE ${sequence.cache} ${cycle};`,
  ];
  statements.push(
    ...renderObjectPrivileges({ kind: 'sequence', sequence }, sequence.privileges, sequence.owner),
  );
  return statements.join('\n');
}

/** One `ALTER SEQUENCE` statement carrying one clause per changed field, in field order. */
function renderAlterSequence(
  sequence: SequenceIdentity,
  fields: readonly SequenceFieldChange[],
): string {
  const clauses = fields.map(renderSequenceAlteration).join(' ');
  return `ALTER SEQUENCE ${renderSequence(sequence)} ${clauses};`;
}

/** One differing sequence field as its `ALTER SEQUENCE` clause; reverts state the default. */
function renderSequenceAlteration(field: SequenceFieldChange): string {
  switch (field.field) {
    case 'dataType':
      return `AS ${field.after}`;
    case 'increment':
      return `INCREMENT BY ${field.after}`;
    case 'minValue':
      return `MINVALUE ${field.after}`;
    case 'maxValue':
      return `MAXVALUE ${field.after}`;
    case 'start':
      return `START WITH ${field.after}`;
    case 'cache':
      return `CACHE ${field.after}`;
    case 'cycle':
      return field.after ? 'CYCLE' : 'NO CYCLE';
    case 'ownedBy':
      return field.after === undefined
        ? 'OWNED BY NONE'
        : `OWNED BY ${renderTable(field.after.table)}.${quoteIdentifier(field.after.column)}`;
    case 'owner':
    case 'privileges':
      // Role owners and grants travel as their own steps; the plan never puts them here.
      return assertNever(field as never, 'sequence field');
  }
}
