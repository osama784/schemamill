/**
 * Dump import: parsed statements → the canonical model, with every skip, flag, and failure
 * named.
 *
 * `importDump` composes the parse leg (`parseDump`) and translates each statement:
 *
 * - `CREATE TABLE` becomes a `Table`: columns in source order, the primary key (inline,
 *   table-level, or a later `ALTER TABLE`), unique and check constraints, named not-null
 *   constraints, standalone indexes, and foreign keys. Types and DEFAULT expressions are
 *   sliced from the source text — the AST normalizes types (`int` becomes `int4`), so the
 *   model keeps the written spelling, whitespace-normalized; a check expression is the text
 *   between the parentheses after `CHECK`, normalized the same way. A column declared
 *   `GENERATED … AS IDENTITY` becomes the column's effective identity descriptor (see
 *   `identity.ts`): a type PostgreSQL does not accept for identity columns, and every option
 *   the model cannot carry, is flagged by name. A repeated `CREATE TABLE` for the same
 *   schema-qualified identity replaces the table wholesale, clearing its foreign keys, unique
 *   constraints, check constraints, indexes, and comment. `IF NOT EXISTS` is flagged and
 *   dropped — one `dropped IF NOT EXISTS from <schema.table>` flag — and the table still
 *   imports; a repeated create flags per statement even though the last definition wins.
 *   `PARTITION BY` becomes the table's `partition`, and `PARTITION OF` becomes the child's
 *   `partitionOf` with a qualified parent and tagged bound; both children and parents import.
 *   `ATTACH PARTITION` binds the named child; `DETACH PARTITION` clears that binding, and a
 *   concurrent or finalized detach also records a `partitionDetach` carrier. A `LIKE` clause,
 *   `INHERITS`, or `ALTER TABLE … PARTITION BY` is refused by name onto the table's
 *   `unsupportedForms` instead of being partially modeled or silently dropped.
 * - `ALTER TABLE` imports `ADD COLUMN` (including inline identity), `ADD GENERATED … AS
 *   IDENTITY`, `SET GENERATED`/`SET <option>` identity clauses, and `DROP IDENTITY`, in the
 *   order the statement lists them; `ALTER COLUMN … SET STORAGE` and `SET COMPRESSION` apply
 *   the stated method to the column, `DEFAULT` clearing it, and `SET LOGGED`/`SET UNLOGGED`
 *   set the table's persistence; `ADD CONSTRAINT` attaches a foreign key, primary key,
 *   unique constraint, check constraint, or not-null constraint to an already imported table.
 *   An `ALTER TABLE … ADD CONSTRAINT` unique constraint or primary key stated
 *   `USING INDEX` consumes the named standalone index when it is a plain column-list unique
 *   index, and the whole constraint is skipped and named otherwise; the table-level
 *   `CREATE TABLE … PRIMARY KEY USING INDEX` form is server-rejected, so it is flagged and
 *   never consumed. Any other action is skipped and named, as is an identity action on a
 *   column that is not a modeled identity.
 * - `CREATE [UNIQUE] INDEX` becomes an `Index` with its name (optional), `unique`, ordered
 *   columns, and `concurrently`. A statement outside the minimal envelope — an expression
 *   element, partial `WHERE`, `INCLUDE (…)`, a non-btree access method, a non-default
 *   ordering, operator class, collation, or NULLS ordering, a tablespace, storage parameters,
 *   or `NULLS NOT DISTINCT` — is skipped and named whole; an index is never partially
 *   imported. `IF NOT EXISTS` on the named form is flagged and dropped: the plan renders
 *   plain creates, so the drift surfaces at apply rather than being hidden by a re-run, and
 *   the clause is grammatically available only on the named form. A constraint-backed index
 *   is never a standalone `Index`: inline and
 *   `ADD CONSTRAINT` unique constraints produce `UniqueConstraint`s, `ADD CONSTRAINT` primary
 *   keys produce `PrimaryKey`s, and `USING INDEX` consumes the index it names for either kind.
 *   Once every statement is translated, a standalone index whose name
 *   equals the server form of PostgreSQL's conventional `<table>_<cols>_idx` for its
 *   structure, and a primary key, unique constraint, foreign key, or check constraint whose
 *   name equals the server form of the conventional formula for its structure, are
 *   canonicalized back to unnamed, so a dump of a declaration the model makes unnamed
 *   round-trips — the server form is what PostgreSQL stores, so a generated name truncated at
 *   63 bytes strips too. A name is kept when an unnamed entry of the same structure already
 *   exists, so no duplicate unnamed entry is manufactured, and a name outside the server form
 *   — collision-suffixed, or an expression the best-effort check formula does not predict —
 *   stays named. A column's not-null name equal to the server form of the generated
 *   `<table>_<column>_not_null` is stripped the same way; no twin guard is needed, because one
 *   not-null fact per column is the only shape the model carries and the duplicate declaration
 *   is already collapsed by the merge (see `mergeNotNullDeclaration`).
 * - PostgreSQL marks every primary-key key column NOT NULL whichever statement form created the
 *   key: the finalizer applies that implied fact, unnamed, to the retained key's columns after
 *   the name canonicalizations, so an explicit named NOT NULL keeps its name.
 * - `CREATE SEQUENCE` becomes a `Sequence` with effective option values: the `AS` type, the
 *   increment, minimum, maximum, start, cache, cycle, and inline `OWNED BY`, with omitted
 *   options and `NO MINVALUE`/`NO MAXVALUE` resolving to the engine defaults. A repeated
 *   `CREATE SEQUENCE` for the same identity replaces the sequence wholesale, and unlogged or
 *   temporary sequence persistence is flagged. `IF NOT EXISTS` is flagged and dropped the
 *   same way — one `dropped IF NOT EXISTS from <schema.sequence>` flag — and the sequence
 *   still imports; the findings ride the per-sequence buffer, so a repeated create reports
 *   only the last statement's clause and a dropped sequence reports only its skip. A sequence
 *   whose `OWNED BY` is not in the imported model — an unread relation, a partitioned parent,
 *   or an absent column — is omitted whole and named, judged on the final drafts so a forward
 *   reference is kept.
 * - `ALTER SEQUENCE` options that map to modeled fields — `AS` type, increment, min/max,
 *   start, cache, cycle, and `OWNED BY`/`OWNED BY NONE` — apply to the already imported
 *   sequence, in the order the engine processes them, and are skipped and named when the
 *   sequence was not imported. `RESTART` (sequence state), renames, `SET SCHEMA`, and
 *   `setval` calls are skipped and named; so is a dump-side `DROP SEQUENCE`.
 * - `CREATE [OR REPLACE] VIEW` and `CREATE MATERIALIZED VIEW` become a `View` of the matching
 *   kind: the body between the top-level `AS` and the statement terminator, minus a trailing
 *   `WITH [LOCAL|CASCADED] CHECK OPTION` (views) or `WITH [NO] DATA` (materialized views),
 *   whitespace-normalized and opaque to the model. The check option is read from the clause or
 *   from a `check_option` reloption, the clause winning when both are stated; the other
 *   `WITH (...)` options, a column list, a materialized view's access method or tablespace,
 *   `IF NOT EXISTS`, a stated or implied populated state, and non-default persistence are
 *   flagged and dropped, never silently ignored. A repeated definition of one identity replaces
 *   the earlier view — the last wins, which is how a pg_dump dependency-loop
 *   `CREATE OR REPLACE VIEW` repairs its dummy — and so does a duplicate whose `materialized`
 *   flag differs (an invalid dump). A plain `CREATE OR REPLACE VIEW` retains the prior view's
 *   whole-view comment and the prior comments on output columns the new definition still models
 *   (keeping the prior column list when the new definition yields none); a plain repeated
 *   `CREATE VIEW` and a repeated `CREATE MATERIALIZED VIEW` clear comments with the entity. A
 *   recursive view is skipped and named: the parser rewrites
 *   it into a view-named recursive CTE and the body after `AS` omits that CTE, so the stored
 *   definition could not be re-rendered.
 * - `CREATE EXTENSION` becomes an `Extension`: its name and the `WITH SCHEMA` install schema,
 *   plus a later `COMMENT ON EXTENSION`. `IF NOT EXISTS` is pg_dump restore noise and is
 *   ignored. A definition without `WITH SCHEMA` is skipped and named — the importer never
 *   invents an install schema — and a skipped definition never replaces an already imported
 *   extension; a repeated definition replaces it wholesale, clearing its comment. The install
 *   schema is the only option the model carries: `VERSION`, install-time `CASCADE`, and any
 *   other option are flagged and dropped. Extension members (`ALTER EXTENSION … ADD`/`DROP`),
 *   `ALTER EXTENSION … UPDATE`/`SET SCHEMA`, `DROP EXTENSION`, and built-in extensions (never
 *   dumped) are outside the imported subset and stay skipped and named.
 * - `CREATE [OR REPLACE] FUNCTION`/`PROCEDURE` becomes a `Routine` (one family, `kind`
 *   discriminated): parameters keep their mode, written name, written type and DEFAULT text,
 *   while identity takes the parser's canonical input-argument types (OUT/TABLE excluded, type
 *   modifiers discarded). The body is the opaque `AS` operand text, and the enumerated options
 *   are normalized (`volatile`, not strict, invoker, parallel unsafe, default cost/rows folded
 *   away). Any other option (including `TRANSFORM`) and the SQL-standard body are refused by
 *   name onto the routine; so is an OR REPLACE that renames an assigned input argument or
 *   changes multiple OUT names.
 * - `CREATE TRIGGER` becomes a `Trigger` for table-targeted BEFORE/AFTER forms: timing, events
 *   in `pg_get_triggerdef`'s canonical order, row/statement level as stated, the called routine
 *   identity, UPDATE OF columns, the WHEN condition, and a CONSTRAINT marker. INSTEAD OF
 *   timing, transition tables, trigger arguments, a constraint trigger's FROM relation, and
 *   deferrability are refused by name; a target that is not a modeled table is refused once
 *   every table and view is known.
 * - `CREATE RULE` becomes a `Rule` only for `DO INSTEAD NOTHING`. An action-free rule that is
 *   not INSTEAD is skipped by name (PostgreSQL discards it). A rule with actions is
 *   kept with a named refusal, never partially modeled; a non-table target is refused the same
 *   way as a trigger's.
 * - `DROP FUNCTION/PROCEDURE/ROUTINE/TRIGGER/RULE` removes the named draft, and
 *   `ALTER FUNCTION/PROCEDURE/ROUTINE … OWNER TO` sets a routine's owner. `GRANT`/`REVOKE` on a
 *   routine record `RoutinePrivilege`s with an explicit grant/revoke action; a plain revoke of
 *   `PUBLIC`'s implicit EXECUTE keeps a revoke marker.
 * - `COMMENT ON` stores the comment on every modeled family: a table, column, sequence, plain
 *   or materialized view, view output column, identity sequence (via the modeled
 *   `Identity.sequenceName`), index, primary key, unique/check/foreign-key constraint, extension,
 *   routine (by canonical signature), trigger, or rule. The target is resolved by its stored
 *   server name — the drafts still carry it, because canonicalization runs after all statements
 *   — or, for a node the source declared unnamed, by the conventional name PostgreSQL would
 *   have synthesized, so a comment stays on the node after the name strip.
 *   `IS NULL` and `IS ''` clear the comment, a repeated comment replaces the earlier one, and a
 *   repeated `CREATE` clears it with the entity, except a plain `CREATE OR REPLACE VIEW`, which
 *   retains the view and retained-column comments (see above). A comment the import cannot
 *   place is flagged, never silent: an unknown or under-qualified object, a table/view kind
 *   mismatch, a view
 *   output column the view draft does not model, an identity sequence the draft does not name,
 *   or text carrying NUL. A comment on a PG18 named not-null constraint is flagged with its own
 *   wording (the model has no not-null entity); comments on unmodeled families stay skipped and
 *   named.
 * - Everything outside the imported subset (schemas, settings, unmodeled grants, …) is skipped
 *   and named.
 *
 * Boundary for `CREATE TABLE` extras: what the model cannot represent becomes a flag on the
 * imported table — typed-table definitions, `ON COMMIT`
 * behaviour, tablespace, access method, storage parameters, and temporary persistence. What
 * the model does carry reads instead: a column's `COLLATE` as the written,
 * whitespace-normalized name, its inline `STORAGE` and `COMPRESSION` qualifiers as the
 * model's words, and `CREATE UNLOGGED TABLE` as the table's persistence. A constraint
 * carrying an attribute outside the model — `NULLS NOT DISTINCT`, `INCLUDE (…)`, or
 * `NO INHERIT` on a unique or check constraint, `WITHOUT OVERLAPS` on a primary key or
 * unique constraint, `PERIOD` on a foreign key (one flag per key, whichever side states it),
 * or `NO INHERIT` on a not-null constraint — is still imported, and each unrepresentable
 * attribute is flagged and dropped, following the foreign-key precedent; a check
 * constraint's misplaced deferrability is flagged the same way. Enforcement and deferrability
 * the model carries are read instead: on a foreign key or check constraint the parser's one
 * `skip_validation` channel decodes to `NOT VALID` when `is_enforced` is true beside it and
 * to `NOT ENFORCED` otherwise, and a deferrable primary key, unique constraint, or foreign
 * key keeps `DEFERRABLE`/`INITIALLY DEFERRED`. A not-null constraint in any shape — inline,
 * table-level, or `ALTER TABLE … ADD`, named or unnamed — sets the column's `notNull`, with a
 * stated name on `notNullName`; the duplicate-declaration merge and the generated-name strip
 * below keep the model's one-fact-per-column shape. A not-null `NOT VALID` keeps its enforced
 * not-null fact and flags the validation state the model cannot carry. The one statement-level
 * exception is a partition (`partbound`): a
 * plain-table representation would be a different object, so the whole statement is skipped
 * and named. `ALTER TABLE` on anything but a plain table is skipped the same way.
 *
 * Diagnostics come back in dump order (by source offset). The model obeys the ordering in
 * `model.ts`: tables by schema then name, columns in source order, foreign keys by
 * referencing columns, then referenced table, then constraint name (unnamed first), unique
 * constraints by ordered columns then name (unnamed first), check constraints by expression
 * then name (unnamed first), indexes by name (unnamed first), views by schema then name,
 * extensions by name, routines by schema, name, then input argument types, and triggers and
 * rules by target table then name.
 *
 * This module is internal to the package; `index.ts` re-exports `importDump` and
 * `ddlImporter` as the seam binding.
 */

import type {
  BoundValue,
  CheckConstraint,
  Column,
  ColumnCompression,
  ColumnStorage,
  ConstraintEnforcement,
  DdlImporter,
  DefaultPrivilege,
  Diagnostic,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  GeneratedColumn,
  Grant,
  Identity,
  IdentityGeneration,
  IdentityInput,
  IdentityOptions,
  Index,
  IndexElement,
  Model,
  PartitionDetach,
  Policy,
  PolicyCommand,
  PrimaryKey,
  ProgrammableUnsupportedForm,
  ReadResult,
  ReferentialAction,
  Routine,
  RoutineArgument,
  RoutinePrivilege,
  RowLevelSecurity,
  Rule,
  Sequence,
  SequenceDataType,
  SequenceIdentity,
  SequenceOptions,
  SequenceOwner,
  SkipDiagnosticCode,
  SourcePosition,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UnsupportedForm,
  UniqueConstraint,
  View,
  ViewCheckOption,
  ViewDependency,
  ViewOutputColumn,
} from '@schemamill/core';
import {
  canonicalDefaultPrivileges,
  canonicalGrants,
  canonicalIntType,
  canonicalPolicies,
  canonicalRoutinePrivileges,
  canonicalRowLevelSecurity,
  compareGrants,
  defaultSequenceMax,
  defaultSequenceMin,
  effectiveIdentity,
  effectiveSequence,
  indexElementsKey,
  mergeDefaultPrivilege,
  routineParameterReplaceBlocker,
  sameIndexElements,
  sequenceTypeBounds,
  sequenceTypeChange,
} from '@schemamill/core';
import type {
  AccessPriv,
  AlterDefaultPrivilegesStmt,
  AlterOwnerStmt,
  AlterPolicyStmt,
  AlterSeqStmt,
  AlterTableCmd,
  AlterTableStmt,
  CollateClause,
  ColumnDef,
  CommentStmt,
  Constraint,
  CreateExtensionStmt,
  CreateFunctionStmt,
  CreatePolicyStmt,
  CreateSeqStmt,
  CreateStmt,
  CreateTableAsStmt,
  CreateTrigStmt,
  DefElem,
  DropStmt,
  FunctionParameter,
  GrantStmt,
  IndexElem,
  IndexStmt,
  Node,
  ObjectWithArgs,
  RangeVar,
  RoleSpec,
  RuleStmt,
  SelectStmt,
  TypeName,
  VariableSetStmt,
  ViewStmt,
  WithClause,
} from 'libpg-query';

import { expressionNamesColumn } from './generated-rewrite.ts';
import {
  synthesizedCheckConstraintName,
  synthesizedExclusionConstraintName,
  synthesizedForeignKeyName,
  synthesizedIndexName,
  synthesizedNotNullName,
  synthesizedPrimaryKeyName,
  synthesizedUniqueConstraintName,
} from './names.ts';
import { parseDump, type ParseFailure, type ParsedStatement } from './parse.ts';
import type { PreprocessDiagnostic } from './preprocess.ts';

/** A local, writable view of a readonly payload, used while assembling it. */
type Mutable<Payload> = { -readonly [Key in keyof Payload]: Payload[Key] };

/** A table being assembled; finalized and sorted on return. */
interface TableDraft {
  readonly schema: string;
  readonly name: string;
  columns: Column[];
  primaryKey?: PrimaryKey;
  readonly foreignKeys: ForeignKey[];
  readonly uniqueConstraints: UniqueConstraint[];
  readonly checkConstraints: CheckConstraint[];
  readonly exclusionConstraints: ExclusionConstraint[];
  readonly indexes: Index[];
  /** Row-level-access policies in discovery order; the finalizer sorts them by name. */
  readonly policies: Policy[];
  /** Row-level-security flags, absent while both are false; the finalizer normalizes them. */
  rowLevelSecurity?: RowLevelSecurity;
  /**
   * Names of exclusion constraints seen on this table. Draft-only bookkeeping: the exclusion's
   * backing index is never modeled, but `pg_dump` comments it by the constraint's `conname`, so
   * the name is kept to resolve a later `COMMENT ON INDEX` to the precise flag.
   */
  readonly exclusionBackingNames: Set<string>;
  /** `unlogged` while the source says so; `undefined` is `LOGGED`, the default. */
  persistence?: TablePersistence;
  /** Storage options from `WITH` and `ALTER … SET (…)`; absent means none. */
  storageParameters?: Readonly<Record<string, string>>;
  /** `PARTITION BY` strategy and key, absent when the table is not partitioned. */
  partition?: NonNullable<Table['partition']>;
  /** `PARTITION OF` / `ATTACH PARTITION` parent and bound, absent when not a partition. */
  partitionOf?: NonNullable<Table['partitionOf']>;
  /** A non-transactional `DETACH PARTITION` recorded for a later standalone step. */
  partitionDetach?: PartitionDetach;
  /** Named source forms refused rather than partially modeled; absent when none. */
  unsupportedForms?: UnsupportedForm[];
  /** Source positions of generated columns, for the post-passes that flag illegal shapes. */
  readonly generatedPositions: Map<string, SourcePosition>;
  /** The table's comment; a repeated `CREATE TABLE` replaces it wholesale. */
  comment?: string;
  /** The role-level owner from `ALTER … OWNER TO`, when the dump states one. */
  owner?: string;
  /** Object grants in canonical order; a repeated grantee merges by privilege list. */
  privileges: Grant[];
}

/** A sequence being assembled: effective values, mutated as `ALTER SEQUENCE` options arrive. */
type SequenceDraft = Mutable<Sequence>;

/**
 * A view being assembled. Views need no incremental mutation: a repeated definition of one
 * identity replaces the draft wholesale, so the last definition wins — including any indexes a
 * materialized view has gathered. Dependency identities are kept raw: `kind` is decided only after
 * every statement has been translated, against the completed `views` map, so DDL order cannot
 * turn a view read by an earlier statement into a `relation` fact.
 */
type ViewDraft = Mutable<Omit<View, 'dependsOn'>> & {
  dependsOn?: readonly ViewDependencyIdentity[];
};

/** A viewed relation identity recorded at translation time, before its `kind` can be known. */
type ViewDependencyIdentity = Pick<ViewDependency, 'schema' | 'name'>;

/** An extension being assembled; a repeated definition replaces it wholesale. */
type ExtensionDraft = Mutable<Extension>;

/** A routine being assembled; a repeated definition of one identity replaces it wholesale. */
type RoutineDraft = Mutable<Routine>;

/** A trigger being assembled; a repeated definition of one identity replaces it wholesale. */
type TriggerDraft = Mutable<Trigger>;

/** A rule being assembled; a repeated definition of one identity replaces it wholesale. */
type RuleDraft = Mutable<Rule>;

/**
 * Drafts for the programmable-object families plus the source position of each definition.
 * `positions` is keyed like the draft maps and lets a refusal decided after every statement is
 * read (a trigger or rule whose target is not a modeled table) report the original location.
 */
interface ProgrammableDrafts {
  readonly routines: Map<string, RoutineDraft>;
  readonly triggers: Map<string, TriggerDraft>;
  readonly rules: Map<string, RuleDraft>;
  readonly positions: Map<string, SourcePosition>;
}

interface PositionedDiagnostic {
  readonly offset: number;
  readonly diagnostic: Diagnostic;
}

/** Cluster-wide privilege state that accumulates across statements in dump order. */
interface PrivilegeState {
  /** Default-privilege scopes, merged by scope and action as statements arrive. */
  defaultPrivileges: readonly DefaultPrivilege[];
  /** The active `SET SESSION AUTHORIZATION` role, used to judge non-owner grantors. */
  sessionAuthorization: string | undefined;
}

/** Per-statement ALTER TABLE state: `SET DEFAULT` keywords are consumed in source order. */
interface AlterTableContext {
  defaultSearchFrom: number;
}

const DEFAULT_KEYWORD = 'DEFAULT';

const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

const IDENTIFIER_CHARACTER = /[A-Za-z0-9_$\u0080-\uffff]/;

const CONSTRAINT_LABELS: Readonly<Record<string, string>> = {
  CONSTR_UNIQUE: 'unique constraint',
  CONSTR_CHECK: 'check constraint',
  CONSTR_EXCLUSION: 'exclusion constraint',
  CONSTR_GENERATED: 'generated column expression',
  CONSTR_PRIMARY: 'primary key',
  CONSTR_FOREIGN: 'foreign key',
  CONSTR_DEFAULT: 'default',
  CONSTR_NOTNULL: 'not-null constraint',
  CONSTR_NULL: 'null constraint',
};

/** Imports a dump into the canonical model, isolating per-statement failures. */
export async function importDump(ddl: string): Promise<ReadResult<Model, Diagnostic>> {
  const parsed = await parseDump(ddl);
  const diagnostics: PositionedDiagnostic[] = [];

  for (const diagnostic of parsed.diagnostics) {
    diagnostics.push({
      offset: diagnostic.position.offset,
      diagnostic: fromPreprocessDiagnostic(diagnostic),
    });
  }
  for (const failure of parsed.failures) {
    diagnostics.push({
      offset: failure.cursor?.offset ?? failure.position.offset,
      diagnostic: fromParseFailure(failure),
    });
  }

  const tables = new Map<string, TableDraft>();
  const sequences = new Map<string, SequenceDraft>();
  const views = new Map<string, ViewDraft>();
  const extensions = new Map<string, ExtensionDraft>();
  const programmable: ProgrammableDrafts = {
    routines: new Map(),
    triggers: new Map(),
    rules: new Map(),
    positions: new Map(),
  };
  // Sequence-keyed side state for the owner post-pass: where the latest `OWNED BY` was set, the
  // statement-level findings that wait for the pass, an unqualified owner that cannot be bound
  // until the final tables are known, and every table created with a partition spec. None of it
  // lives on `SequenceDraft`: the drafts become the public `Sequence` model verbatim.
  const ownerPositions = new Map<string, SourcePosition>();
  const sequenceFindings = new Map<string, PositionedDiagnostic[]>();
  // Statement-level skips for DROP SEQUENCE, ALTER SEQUENCE … RENAME/SET SCHEMA and setval wait
  // for a named draft. Unlike `sequenceFindings`, these are emitted unconditionally at the
  // flush: DROP does not delete the draft, and owner reconciliation must not suppress them.
  const sequenceStatementFindings = new Map<string, PositionedDiagnostic[]>();
  const unresolvedOwners = new Map<string, UnresolvedOwner>();
  const partitionedTables = new Set<string>();
  const privilegeState: PrivilegeState = { defaultPrivileges: [], sessionAuthorization: undefined };
  for (const statement of parsed.statements) {
    translateStatement(
      statement,
      tables,
      sequences,
      views,
      extensions,
      diagnostics,
      ownerPositions,
      sequenceFindings,
      sequenceStatementFindings,
      unresolvedOwners,
      partitionedTables,
      privilegeState,
      programmable,
    );
  }

  reconcileSequenceOwners(
    sequences,
    tables,
    partitionedTables,
    ownerPositions,
    sequenceFindings,
    sequenceStatementFindings,
    unresolvedOwners,
    diagnostics,
  );
  reconcileVirtualGeneratedKeys(tables, diagnostics);
  reconcileGeneratedColumnChains(tables, diagnostics);
  finalizeProgrammableDrafts(programmable, tables, views, diagnostics);

  diagnostics.sort((left, right) => left.offset - right.offset);

  const routines = [...programmable.routines.values()].sort(compareRoutines);
  const triggers = [...programmable.triggers.values()].sort(compareProgrammableObjects);
  const rules = [...programmable.rules.values()].sort(compareProgrammableObjects);

  return {
    model: {
      tables: [...tables.values()].map(finalizeTable).sort(compareTables),
      sequences: [...sequences.values()].sort(compareSequences),
      views: [...views.values()].map((draft) => finalizeView(draft, views)).sort(compareViews),
      extensions: [...extensions.values()].sort(compareExtensions),
      ...(privilegeState.defaultPrivileges.length === 0
        ? {}
        : { defaultPrivileges: canonicalDefaultPrivileges(privilegeState.defaultPrivileges) }),
      ...(routines.length === 0 ? {} : { routines }),
      ...(triggers.length === 0 ? {} : { triggers }),
      ...(rules.length === 0 ? {} : { rules }),
    },
    diagnostics: diagnostics.map((entry) => entry.diagnostic),
  };
}

/**
 * Drops every sequence whose `OWNED BY` owner is not in the imported model, naming the skip.
 *
 * The pass judges the final drafts, not each statement: a forward reference to a table or
 * column created later is kept, and a later `OWNED BY NONE` clears an earlier owner. An owner
 * relation is unread when absent — a partition child, view, foreign table, or skipped
 * `CREATE TABLE AS` never enters `tables` — or when it is a partitioned parent, which imports
 * as a table draft but is `relkind 'p'` to the catalog. A present table with a missing column is
 * an unread column. Either way the whole sequence is omitted, matching the catalog reader, so
 * no dangling owner can reach the model or `plan()`.
 */
function reconcileSequenceOwners(
  sequences: Map<string, SequenceDraft>,
  tables: Map<string, TableDraft>,
  partitionedTables: ReadonlySet<string>,
  ownerPositions: Map<string, SourcePosition>,
  sequenceFindings: Map<string, PositionedDiagnostic[]>,
  sequenceStatementFindings: Map<string, PositionedDiagnostic[]>,
  unresolvedOwners: Map<string, UnresolvedOwner>,
  diagnostics: PositionedDiagnostic[],
): void {
  // An unqualified `OWNED BY t.c` is bound here, against the final tables, so a forward reference
  // resolves and a hand-written dump with one importable `t` names that table's schema. More than
  // one candidate cannot be told apart from the dump, so the sequence takes the existing skip
  // disposition instead of guessing a schema.
  for (const [key, unresolved] of unresolvedOwners) {
    const sequence = sequences.get(key);
    if (sequence === undefined) continue;
    const candidates = [...tables.values()].filter((table) => table.name === unresolved.name);
    if (candidates.length === 1) {
      const table = candidates[0]!;
      sequence.ownedBy = {
        table: { schema: table.schema, name: table.name },
        column: unresolved.column,
      };
      // The ordinary owner checks below use this recorded position if the table is unread in
      // another way (a partitioned parent or a missing column).
      ownerPositions.set(key, unresolved.position);
      continue;
    }

    sequences.delete(key);
    sequenceFindings.delete(key);
    const identity = tableIdentityName(sequence);
    diagnostics.push({
      offset: unresolved.position.offset,
      diagnostic: {
        kind: 'skip',
        code: 'unsupported-statement',
        object: identity,
        message: `skipped sequence ${identity} has an unresolvable unqualified owner ${unresolved.name}.${unresolved.column}; it is not represented`,
        position: unresolved.position,
      },
    });
  }

  for (const [key, sequence] of sequences) {
    const owner = sequence.ownedBy;
    if (owner === undefined) continue;

    const ownerKey = tableKey(owner.table.schema, owner.table.name);
    const table = tables.get(ownerKey);
    const unreadRelation = table === undefined || partitionedTables.has(ownerKey);
    const unreadColumn =
      table !== undefined && !table.columns.some((column) => column.name === owner.column);
    if (!unreadRelation && !unreadColumn) continue;

    const position = ownerPositions.get(key);
    if (position === undefined) {
      throw new Error(
        `sequence ${tableIdentityName(sequence)} has an owner but no recorded owner position`,
      );
    }

    sequences.delete(key);
    sequenceFindings.delete(key);
    const identity = tableIdentityName(sequence);
    const place = `${owner.table.schema}.${owner.table.name}`;
    diagnostics.push({
      offset: position.offset,
      diagnostic: {
        kind: 'skip',
        code: 'unsupported-statement',
        object: identity,
        message: unreadRelation
          ? `skipped sequence ${identity} belongs to unread relation ${place}; it is not represented`
          : `skipped sequence ${identity} belongs to unread column ${place}.${owner.column}; it is not represented`,
        position,
      },
    });
  }

  // Create-time persistence findings wait for the pass so a dropped sequence yields exactly one
  // diagnostic, like the catalog reader.
  for (const [key, findings] of sequenceFindings) {
    if (sequences.has(key)) diagnostics.push(...findings);
  }

  // DROP, RENAME, SET SCHEMA and setval skips are emitted unconditionally: a surviving draft
  // keeps them, and owner reconciliation never deletes this map, so they stay visible even
  // when the sequence is dropped for an unread owner.
  for (const findings of sequenceStatementFindings.values()) {
    diagnostics.push(...findings);
  }
}

/**
 * PostgreSQL 18 allows `NOT NULL` on a virtual generated column but refuses an index, unique
 * constraint or primary key that reads one. Such a model could never be rendered back to a
 * server, so the post-pass drops the offending keys and flags each column instead of keeping an
 * unrepresentable shape. Judging the completed drafts also catches forward references — a table
 * constraint or a later `CREATE INDEX` can name a column declared before it.
 */
function reconcileVirtualGeneratedKeys(
  tables: Map<string, TableDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  for (const draft of tables.values()) {
    const identity = tableIdentityName(draft);
    const virtualNames = draft.columns
      .filter((column) => column.generated !== undefined && !column.generated.stored)
      .map((column) => column.name);
    if (virtualNames.length === 0) continue;
    const names = new Set(virtualNames);
    const used = (columns: readonly string[]): boolean =>
      columns.some((column) => names.has(column));
    const indexed = (index: Index): boolean =>
      index.columns.some((element) => typeof element === 'string' && names.has(element));
    const usedNames = virtualNames.filter(
      (name) =>
        (draft.primaryKey?.columns.includes(name) ?? false) ||
        draft.uniqueConstraints.some((constraint) => constraint.columns.includes(name)) ||
        draft.indexes.some(indexed),
    );
    if (usedNames.length === 0) continue;

    if (draft.primaryKey !== undefined && used(draft.primaryKey.columns)) {
      draft.primaryKey = undefined;
    }
    const unique = new Set(
      draft.uniqueConstraints.filter((constraint) => used(constraint.columns)),
    );
    if (unique.size > 0) {
      draft.uniqueConstraints.splice(
        0,
        draft.uniqueConstraints.length,
        ...draft.uniqueConstraints.filter((constraint) => !unique.has(constraint)),
      );
    }
    const indexes = new Set(draft.indexes.filter(indexed));
    if (indexes.size > 0) {
      draft.indexes.splice(
        0,
        draft.indexes.length,
        ...draft.indexes.filter((index) => !indexes.has(index)),
      );
    }

    for (const name of usedNames) {
      const position = draft.generatedPositions.get(name) ?? {
        offset: 0,
        line: 1,
        column: 1,
      };
      diagnostics.push({
        offset: position.offset,
        diagnostic: {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: identity,
          message: `virtual generated column ${name} on ${identity} cannot back an index, unique or primary key`,
          position,
        },
      });
    }
  }
}

/**
 * PostgreSQL rejects a generation expression that reads another generated column. Expressions
 * are opaque text here, so this post-pass conservatively scans each one for a sibling generated
 * column's name as a whole word, with the tokenizer shared by the rewrite facts: strings,
 * quoted identifiers, and comments cannot manufacture a false positive. The flag names the
 * dependent column and records the loss; both columns stay in the model with their expressions.
 */
function reconcileGeneratedColumnChains(
  tables: Map<string, TableDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  for (const draft of tables.values()) {
    const identity = tableIdentityName(draft);
    const generated = draft.columns.filter((column) => column.generated !== undefined);
    if (generated.length < 2) continue;
    const names = generated.map((column) => column.name);

    for (const column of generated) {
      const descriptor = column.generated;
      if (descriptor === undefined) continue;
      const siblings = names.filter((name) => name !== column.name);
      if (!siblings.some((name) => expressionNamesColumn(descriptor.expression, name))) continue;
      const position = draft.generatedPositions.get(column.name) ?? {
        offset: 0,
        line: 1,
        column: 1,
      };
      diagnostics.push({
        offset: position.offset,
        diagnostic: {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: identity,
          message: `generated column ${column.name} on ${identity} references another generated column`,
          position,
        },
      });
    }
  }
}

/** The seam binding: a structurally checked `DdlImporter`. */
export const ddlImporter: DdlImporter<Model, Diagnostic> = { import: importDump };

function fromPreprocessDiagnostic(diagnostic: PreprocessDiagnostic): Diagnostic {
  const code: SkipDiagnosticCode = diagnostic.kind === 'copy' ? 'copy-data' : 'psql-meta-command';
  return {
    kind: 'skip',
    code,
    object: diagnostic.name,
    message: diagnostic.message,
    position: diagnostic.position,
  };
}

function fromParseFailure(failure: ParseFailure): Diagnostic {
  // The cursor is the most precise location the parser gave; the statement start is the fallback.
  return {
    kind: 'error',
    code: 'parse-failure',
    message: failure.message,
    position: failure.cursor ?? failure.position,
  };
}

/** The concrete role name a `RoleSpec` states, with `PUBLIC` as the literal marker. */
function roleSpecName(role: RoleSpec | undefined): string | undefined {
  if (role === undefined) return undefined;
  if (role.roletype === 'ROLESPEC_PUBLIC') return 'PUBLIC';
  return role.rolename;
}

/** The role named by `SET SESSION AUTHORIZATION`, or `undefined` when it is reset or unreadable. */
function sessionAuthorizationName(statement: VariableSetStmt): string | undefined {
  if (statement.name !== 'session_authorization' || statement.kind !== 'VAR_SET_VALUE') {
    return undefined;
  }
  for (const argument of statement.args ?? []) {
    if ('A_Const' in argument && argument.A_Const.sval?.sval !== undefined) {
      return argument.A_Const.sval.sval;
    }
    if ('String' in argument && argument.String.sval !== undefined) return argument.String.sval;
  }
  return undefined;
}

/** One grant shape per `AccessPriv`, combined with each grantee into a model `Grant`. */
function grantShapes(privileges: readonly Node[] | undefined): ReadonlyArray<{
  readonly privileges: readonly string[] | 'ALL';
  readonly columns?: readonly string[];
}> {
  if (privileges === undefined) return [{ privileges: 'ALL' }];
  const shapes: Array<{
    privileges: readonly string[] | 'ALL';
    columns?: readonly string[];
  }> = [];
  for (const node of privileges) {
    if (!('AccessPriv' in node)) continue;
    const accessPriv: AccessPriv = node.AccessPriv;
    const name = accessPriv.priv_name;
    if (name === undefined || name === '') continue;
    const columns = (accessPriv.cols ?? []).flatMap((column) =>
      'String' in column && column.String.sval !== undefined ? [column.String.sval] : [],
    );
    shapes.push({
      privileges: [name],
      ...(columns.length > 0 ? { columns } : {}),
    });
  }
  return shapes;
}

/** The grants a `GrantStmt` declares: one per grantee and privilege shape, in canonical order. */
function grantsFromStatement(statement: GrantStmt, grantOption: boolean): readonly Grant[] {
  const grantees = (statement.grantees ?? []).flatMap((node) =>
    'RoleSpec' in node ? (roleSpecName(node.RoleSpec) ?? []) : [],
  );
  const shapes = grantShapes(statement.privileges);
  const grants: Grant[] = [];
  for (const grantee of grantees) {
    for (const shape of shapes) {
      grants.push({
        grantee,
        privileges: shape.privileges,
        ...(shape.columns === undefined ? {} : { columns: shape.columns }),
        ...(grantOption ? { grantOption: true } : {}),
      });
    }
  }
  return canonicalGrants(grants);
}

/**
 * Compares a grant's grantee, privilege spelling, and columns, ignoring `WITH GRANT OPTION`.
 * PostgreSQL matches a REVOKE on that triad whether or not the held grant carries the option.
 */
function sameGrantPrivileges(left: Grant, right: Grant): boolean {
  return compareGrants({ ...left, grantOption: false }, { ...right, grantOption: false }) === 0;
}

/** A grant without its `WITH GRANT OPTION`, keeping the base privilege. */
function withoutGrantOption(grant: Grant): Grant {
  return {
    grantee: grant.grantee,
    privileges: grant.privileges === 'ALL' ? 'ALL' : [...grant.privileges],
    ...(grant.columns === undefined ? {} : { columns: [...grant.columns] }),
  };
}

/**
 * Applies a grant or revoke to a draft's canonical list. A plain REVOKE matches on
 * (grantee, privileges, columns) regardless of grant option and removes the grant entirely;
 * `REVOKE GRANT OPTION FOR` clears the option but keeps the base grant; a plain GRANT coalesces
 * with an existing option-bearing grant for the same triad instead of adding a twin. `ALL` on a
 * plain REVOKE clears a whole grantee.
 */
function applyGrants(
  existing: readonly Grant[] | undefined,
  incoming: readonly Grant[],
  isGrant: boolean,
  revokeOptionOnly = false,
): readonly Grant[] {
  let result = canonicalGrants(existing ?? []);
  for (const grant of incoming) {
    if (isGrant) {
      const index = result.findIndex((candidate) => sameGrantPrivileges(candidate, grant));
      if (index === -1) {
        result = [...result, grant];
      } else if (grant.grantOption === true && result[index]!.grantOption !== true) {
        result = [
          ...result.slice(0, index),
          { ...result[index]!, grantOption: true },
          ...result.slice(index + 1),
        ];
      }
    } else if (revokeOptionOnly) {
      result = result.map((candidate) => {
        const matches =
          grant.privileges === 'ALL'
            ? candidate.grantee === grant.grantee
            : sameGrantPrivileges(candidate, grant);
        return matches && candidate.grantOption === true
          ? withoutGrantOption(candidate)
          : candidate;
      });
    } else if (grant.privileges === 'ALL') {
      result = result.filter((candidate) => candidate.grantee !== grant.grantee);
    } else {
      result = result.filter((candidate) => !sameGrantPrivileges(candidate, grant));
    }
  }
  return canonicalGrants(result);
}

/**
 * A GRANT or REVOKE on a modeled table or sequence. Unmodeled object types fall back to the
 * describer's exact skip wording; a stated non-owner grantor is skipped and named, never silent.
 */
function translateGrantStatement(
  statement: ParsedStatement,
  grant: GrantStmt,
  tables: Map<string, TableDraft>,
  sequences: Map<string, SequenceDraft>,
  diagnostics: PositionedDiagnostic[],
  privilegeState: PrivilegeState,
  programmable: ProgrammableDrafts,
): void {
  const isGrant = grant.is_grant === true;
  const description = isGrant ? 'GRANT statement' : 'REVOKE statement';
  const object = isGrant ? 'GRANT' : 'REVOKE';
  const modeled = grant.targtype === 'ACL_TARGET_OBJECT';
  if (modeled && isRoutineObjectType(grant.objtype)) {
    translateRoutineGrant(statement, grant, programmable, diagnostics, privilegeState);
    return;
  }
  const sequence = grant.objtype === 'OBJECT_SEQUENCE';
  if (!modeled || (!sequence && grant.objtype !== 'OBJECT_TABLE')) {
    diagnostics.push(skipStatement(statement, description, object));
    return;
  }
  const relation = grant.objects?.find((node) => 'RangeVar' in node)?.RangeVar;
  const schema = relation?.schemaname ?? 'public';
  const name = relation?.relname ?? '';
  const draft = sequence
    ? sequences.get(tableKey(schema, name))
    : tables.get(tableKey(schema, name));
  if (draft === undefined) {
    diagnostics.push(skipStatement(statement, description, object));
    return;
  }
  const grantor = grant.grantor === undefined ? undefined : roleSpecName(grant.grantor);
  const owner = draft.owner ?? privilegeState.sessionAuthorization;
  if (grantor !== undefined && grantor !== owner) {
    diagnostics.push(skipStatement(statement, `${description} (non-owner grantor)`, object));
    return;
  }
  const grants = grantsFromStatement(grant, grant.grant_option === true);
  if (grants.length === 0) {
    diagnostics.push(skipStatement(statement, description, object));
    return;
  }
  draft.privileges = applyGrants(
    draft.privileges,
    grants,
    isGrant,
    !isGrant && grant.grant_option === true,
  );
}

/** The role names in a `FOR ROLE ...` default-privilege option. */
function defaultPrivilegeRoles(
  statement: AlterDefaultPrivilegesStmt,
): readonly string[] | undefined {
  const option = statement.options?.find(
    (node) => 'DefElem' in node && node.DefElem.defname === 'roles',
  );
  if (option === undefined || !('DefElem' in option)) return undefined;
  const arg = option.DefElem.arg;
  if (arg === undefined || !('List' in arg)) return undefined;
  return (arg.List.items ?? []).flatMap((node) =>
    'RoleSpec' in node ? (roleSpecName(node.RoleSpec) ?? []) : [],
  );
}

/** The schema names in an `IN SCHEMA ...` default-privilege option. */
function defaultPrivilegeSchemas(
  statement: AlterDefaultPrivilegesStmt,
): readonly string[] | undefined {
  const option = statement.options?.find(
    (node) => 'DefElem' in node && node.DefElem.defname === 'schemas',
  );
  if (option === undefined || !('DefElem' in option)) return undefined;
  const arg = option.DefElem.arg;
  if (arg === undefined || !('List' in arg)) return undefined;
  return (arg.List.items ?? []).flatMap((node) =>
    'String' in node && node.String.sval !== undefined ? [node.String.sval] : [],
  );
}

/** `ALTER DEFAULT PRIVILEGES` on tables or sequences; repeated scopes merge their grants. */
function translateDefaultPrivileges(
  statement: ParsedStatement,
  node: Node,
  alter: AlterDefaultPrivilegesStmt,
  privilegeState: PrivilegeState,
  diagnostics: PositionedDiagnostic[],
): void {
  const action = alter.action;
  const sequence = action?.objtype === 'OBJECT_SEQUENCE';
  if (
    action === undefined ||
    action.targtype !== 'ACL_TARGET_DEFAULTS' ||
    (!sequence && action.objtype !== 'OBJECT_TABLE')
  ) {
    const { description, object } = describeStatement(node);
    diagnostics.push(skipStatement(statement, description, object));
    return;
  }
  const grants = grantsFromStatement(action, action.grant_option === true);
  if (grants.length === 0) {
    const { description, object } = describeStatement(node);
    diagnostics.push(skipStatement(statement, description, object));
    return;
  }
  const roles = defaultPrivilegeRoles(alter);
  const schemas = defaultPrivilegeSchemas(alter);
  privilegeState.defaultPrivileges = mergeDefaultPrivilege(privilegeState.defaultPrivileges, {
    ...(roles === undefined || roles.length === 0 ? {} : { roles }),
    ...(schemas === undefined || schemas.length === 0 ? {} : { schemas }),
    objectType: sequence ? 'sequence' : 'table',
    kind: action.is_grant === true ? 'grant' : 'revoke',
    grants,
  });
}

function translateStatement(
  statement: ParsedStatement,
  tables: Map<string, TableDraft>,
  sequences: Map<string, SequenceDraft>,
  views: Map<string, ViewDraft>,
  extensions: Map<string, ExtensionDraft>,
  diagnostics: PositionedDiagnostic[],
  ownerPositions: Map<string, SourcePosition>,
  sequenceFindings: Map<string, PositionedDiagnostic[]>,
  sequenceStatementFindings: Map<string, PositionedDiagnostic[]>,
  unresolvedOwners: Map<string, UnresolvedOwner>,
  partitionedTables: Set<string>,
  privilegeState: PrivilegeState,
  programmable: ProgrammableDrafts,
): void {
  const node = statement.result.stmts?.[0]?.stmt;
  if (node === undefined) {
    diagnostics.push({
      offset: statement.start.offset,
      diagnostic: {
        kind: 'error',
        code: 'parse-failure',
        message: 'statement produced no parse tree',
        position: statement.start,
      },
    });
    return;
  }

  if ('CreateStmt' in node) {
    translateCreateTable(statement, node.CreateStmt, tables, diagnostics, partitionedTables);
    return;
  }
  if ('AlterTableStmt' in node) {
    translateAlterTable(statement, node.AlterTableStmt, tables, sequences, diagnostics);
    return;
  }
  if ('CreateSeqStmt' in node) {
    translateCreateSequence(
      statement,
      node.CreateSeqStmt,
      sequences,
      diagnostics,
      ownerPositions,
      sequenceFindings,
      unresolvedOwners,
    );
    return;
  }
  if ('AlterSeqStmt' in node) {
    translateAlterSequence(
      statement,
      node.AlterSeqStmt,
      sequences,
      diagnostics,
      ownerPositions,
      sequenceFindings,
      unresolvedOwners,
    );
    return;
  }
  if ('IndexStmt' in node) {
    translateCreateIndex(statement, node.IndexStmt, tables, views, diagnostics);
    return;
  }
  if ('ViewStmt' in node) {
    translateCreateView(statement, node.ViewStmt, views, diagnostics);
    return;
  }
  if ('CreateTableAsStmt' in node && node.CreateTableAsStmt.objtype === 'OBJECT_MATVIEW') {
    translateCreateMaterializedView(statement, node.CreateTableAsStmt, views, diagnostics);
    return;
  }
  if ('CreateExtensionStmt' in node) {
    translateCreateExtension(statement, node.CreateExtensionStmt, extensions, diagnostics);
    return;
  }
  if ('VariableSetStmt' in node && node.VariableSetStmt.name === 'session_authorization') {
    privilegeState.sessionAuthorization = sessionAuthorizationName(node.VariableSetStmt);
    return;
  }
  if ('AlterDefaultPrivilegesStmt' in node) {
    translateDefaultPrivileges(
      statement,
      node,
      node.AlterDefaultPrivilegesStmt,
      privilegeState,
      diagnostics,
    );
    return;
  }
  if ('GrantStmt' in node) {
    translateGrantStatement(
      statement,
      node.GrantStmt,
      tables,
      sequences,
      diagnostics,
      privilegeState,
      programmable,
    );
    return;
  }
  if ('CreatePolicyStmt' in node) {
    translateCreatePolicy(statement, node.CreatePolicyStmt, tables, diagnostics);
    return;
  }
  if ('CreateFunctionStmt' in node) {
    translateCreateRoutine(statement, node.CreateFunctionStmt, programmable, diagnostics);
    return;
  }
  if ('CreateTrigStmt' in node) {
    translateCreateTrigger(statement, node.CreateTrigStmt, programmable, diagnostics);
    return;
  }
  if ('RuleStmt' in node) {
    translateCreateRule(statement, node.RuleStmt, programmable, diagnostics);
    return;
  }
  if ('AlterPolicyStmt' in node) {
    translateAlterPolicy(statement, node.AlterPolicyStmt, tables, diagnostics);
    return;
  }
  if ('RenameStmt' in node && node.RenameStmt.renameType === 'OBJECT_POLICY') {
    const { description, object } = describeStatement(node);
    diagnostics.push(
      skipStatement(statement, `${description} (policy rename is not imported)`, object),
    );
    return;
  }
  if ('CommentStmt' in node && MODELED_COMMENT_OBJECTS.has(node.CommentStmt.objtype ?? '')) {
    translateCommentStatement(
      statement,
      node.CommentStmt,
      tables,
      sequences,
      views,
      extensions,
      diagnostics,
      programmable,
    );
    return;
  }
  if ('DropStmt' in node && isProgrammableDropType(node.DropStmt.removeType)) {
    translateDropProgrammable(statement, node.DropStmt, programmable, diagnostics);
    return;
  }
  if ('AlterOwnerStmt' in node && isRoutineObjectType(node.AlterOwnerStmt.objectType)) {
    translateRoutineOwner(statement, node.AlterOwnerStmt, programmable, diagnostics);
    return;
  }

  // DROP SEQUENCE, ALTER SEQUENCE … RENAME/SET SCHEMA, and setval are buffered against a named
  // draft so they survive owner reconciliation; with no draft they stay direct. The key is
  // derived from the statement's identity, but the diagnostic keeps the written name verbatim.
  const sequenceStatementKey = sequenceStatementFamilyKey(node);
  if (sequenceStatementKey !== undefined) {
    const { description, object } = describeStatement(node);
    const finding = skipStatement(statement, description, object);
    if (sequences.has(sequenceStatementKey)) {
      const findings = sequenceStatementFindings.get(sequenceStatementKey) ?? [];
      findings.push(finding);
      sequenceStatementFindings.set(sequenceStatementKey, findings);
    } else {
      diagnostics.push(finding);
    }
    return;
  }

  const { description, object } = describeStatement(node);
  diagnostics.push(skipStatement(statement, description, object));
}

/**
 * The sequence key for a statement-level finding family, or `undefined` when the statement is
 * not one of DROP SEQUENCE, ALTER SEQUENCE … RENAME/SET SCHEMA, or a `setval` call.
 */
function sequenceStatementFamilyKey(node: Node): string | undefined {
  if ('DropStmt' in node && node.DropStmt.removeType === 'OBJECT_SEQUENCE') {
    return sequenceKeyFromWrittenName(listObjectName(node.DropStmt.objects?.[0]));
  }
  if ('RenameStmt' in node && node.RenameStmt.renameType === 'OBJECT_SEQUENCE') {
    return sequenceKeyFromWrittenName(rangeVarName(node.RenameStmt.relation));
  }
  if (
    'AlterObjectSchemaStmt' in node &&
    node.AlterObjectSchemaStmt.objectType === 'OBJECT_SEQUENCE'
  ) {
    return sequenceKeyFromWrittenName(rangeVarName(node.AlterObjectSchemaStmt.relation));
  }
  if ('SelectStmt' in node) {
    const setval = describeSetval(node.SelectStmt);
    if (setval !== undefined) return sequenceKeyFromWrittenName(setval.object);
  }
  return undefined;
}

/** A written, possibly qualified sequence name as the `public`-defaulted draft key. */
function sequenceKeyFromWrittenName(written: string | undefined): string | undefined {
  if (written === undefined) return undefined;
  const dot = written.indexOf('.');
  return dot < 0
    ? tableKey('public', written)
    : tableKey(written.slice(0, dot), written.slice(dot + 1));
}

/** The model's strategy word for the parser's `PARTITION_STRATEGY_*` enum. */
function partitionStrategy(
  strategy: string | undefined,
): NonNullable<Table['partition']>['strategy'] | undefined {
  switch (strategy) {
    case 'PARTITION_STRATEGY_RANGE':
      return 'range';
    case 'PARTITION_STRATEGY_LIST':
      return 'list';
    case 'PARTITION_STRATEGY_HASH':
      return 'hash';
    case undefined:
    default:
      return undefined;
  }
}

/** A partition key's column names: each `PartitionElem` name, or a bare expression's column. */
function partitionKey(params: readonly Node[] | undefined): readonly string[] {
  const key: string[] = [];
  for (const node of params ?? []) {
    if (!('PartitionElem' in node)) continue;
    const element = node.PartitionElem;
    if (element.name !== undefined) {
      key.push(element.name);
    } else if (element.expr !== undefined) {
      const columns: string[] = [];
      collectPartitionColumns(element.expr, columns);
      key.push(...columns);
    }
  }
  return key;
}

/** Column names named anywhere inside a partition-key expression, in source order. */
function collectPartitionColumns(value: unknown, found: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectPartitionColumns(item, found);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if ('ColumnRef' in value) {
    const names = stringList((value as { ColumnRef: { fields?: Node[] } }).ColumnRef.fields);
    const column = names[names.length - 1];
    if (column !== undefined) found.push(column);
    return;
  }
  for (const child of Object.values(value)) collectPartitionColumns(child, found);
}

/** One bound value: a literal as written, or one of PostgreSQL's three bound markers. */
function boundValue(node: Node): BoundValue | undefined {
  if ('A_Const' in node) {
    if (node.A_Const.isnull === true) return { kind: 'null' };
    const text = constantText(node);
    return text === undefined ? undefined : { kind: 'literal', text };
  }
  if ('ColumnRef' in node) {
    const names = stringList(node.ColumnRef.fields);
    if (names.length === 1) {
      const word = names[0]?.toLowerCase();
      if (word === 'minvalue') return { kind: 'minvalue' };
      if (word === 'maxvalue') return { kind: 'maxvalue' };
    }
  }
  return undefined;
}

/** The bound values a range/list datum list carries, in source order. */
function boundValues(nodes: readonly Node[] | undefined): readonly BoundValue[] {
  const values: BoundValue[] = [];
  for (const node of nodes ?? []) {
    const value = boundValue(node);
    if (value !== undefined) {
      values.push(value);
      continue;
    }
    const text = constantText(node);
    if (text !== undefined) values.push({ kind: 'literal', text });
  }
  return values;
}

/** The tagged bound a `PARTITION OF` / `ATTACH PARTITION` carries. */
function partitionBound(
  bound: NonNullable<CreateStmt['partbound']>,
): NonNullable<Table['partitionOf']>['bound'] | undefined {
  if (bound.is_default === true) return { kind: 'default' };
  switch (bound.strategy) {
    case 'r':
      return {
        kind: 'range',
        lower: boundValues(bound.lowerdatums),
        upper: boundValues(bound.upperdatums),
      };
    case 'l':
      return { kind: 'list', values: boundValues(bound.listdatums) };
    case 'h':
      return { kind: 'hash', modulus: bound.modulus ?? 0, remainder: bound.remainder ?? 0 };
    case undefined:
    default:
      return undefined;
  }
}

/** A qualified parent identity; an unqualified name resolves against the importer's `public`. */
function parentIdentity(relation: RangeVar | undefined): TableIdentity {
  return { schema: relation?.schemaname ?? 'public', name: relation?.relname ?? '' };
}

/** A structured source position: a byte `location` within this statement's SQL, else its start. */
function sourcePosition(statement: ParsedStatement, location?: number): SourcePosition {
  if (location === undefined || location < 0) return statement.start;
  const index = byteOffsetToUtf16(statement.sql, location);
  let line = statement.start.line;
  let lineStart = 0;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (statement.sql[cursor] === '\n') {
      line += 1;
      lineStart = cursor + 1;
    }
  }
  const column =
    line === statement.start.line ? statement.start.column + index : index - lineStart + 1;
  return { offset: statement.start.offset + index, line, column };
}

/**
 * Marks a named table with a source form the model cannot carry. The exact diagnostic wording
 * travels on the table, and the same wording is reported as a flag so the import stays loud.
 */
function refuseForm(
  statement: ParsedStatement,
  draft: TableDraft,
  identity: string,
  form: UnsupportedForm['form'],
  detail: string,
  location?: number,
  diagnostics?: PositionedDiagnostic[],
): void {
  const position = sourcePosition(statement, location);
  (draft.unsupportedForms ??= []).push({
    form,
    detail,
    position,
  });
  if (diagnostics !== undefined) {
    diagnostics.push({
      offset: statement.start.offset,
      diagnostic: {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: identity,
        message: detail,
        position,
      },
    });
  }
}

function translateCreateTable(
  statement: ParsedStatement,
  create: CreateStmt,
  tables: Map<string, TableDraft>,
  diagnostics: PositionedDiagnostic[],
  partitionedTables: Set<string>,
): void {
  const schema = create.relation?.schemaname ?? 'public';
  const name = create.relation?.relname ?? '';
  const identity = tableIdentityName({ schema, name });

  // The owner post-pass treats a partitioned parent as unread, like the catalog reader; a
  // repeated CREATE TABLE replaces the draft, so a table that stops being partitioned must
  // lose its stale membership.
  const key = tableKey(schema, name);
  if (create.partspec !== undefined) partitionedTables.add(key);
  else partitionedTables.delete(key);

  const draft = getOrCreateTable(tables, schema, name);
  const elements = create.tableElts ?? [];

  const columns: Column[] = [];
  // A repeated CREATE TABLE replaces the table wholesale: columns, primary key, foreign keys,
  // unique constraints, check constraints, indexes, policies, row-level security, persistence,
  // and the comment.
  draft.primaryKey = undefined;
  draft.foreignKeys.length = 0;
  draft.uniqueConstraints.length = 0;
  draft.checkConstraints.length = 0;
  draft.exclusionConstraints.length = 0;
  draft.indexes.length = 0;
  draft.policies.length = 0;
  draft.rowLevelSecurity = undefined;
  draft.exclusionBackingNames.clear();
  draft.persistence = undefined;
  draft.storageParameters = undefined;
  draft.partition = undefined;
  draft.partitionOf = undefined;
  draft.partitionDetach = undefined;
  draft.unsupportedForms = undefined;
  draft.generatedPositions.clear();
  delete draft.comment;
  // The draft sees the columns as they are collected, so a table-level not-null constraint —
  // which always follows the column definitions — can attach to its column.
  draft.columns = columns;

  for (const element of elements) {
    const boundaries = clauseBoundaries(element);
    if ('ColumnDef' in element) {
      const translated = translateColumn(
        statement,
        element.ColumnDef,
        boundaries,
        draft,
        diagnostics,
      );
      columns.push(translated.column);
      if (translated.primaryKey !== undefined) {
        attachPrimaryKey(statement, draft, translated.primaryKey, identity, diagnostics);
      }
      for (const foreignKey of translated.foreignKeys) {
        attachForeignKey(draft, foreignKey);
      }
      for (const uniqueConstraint of translated.uniqueConstraints) {
        attachUniqueConstraint(draft, uniqueConstraint);
      }
      for (const checkConstraint of translated.checkConstraints) {
        attachCheckConstraint(draft, checkConstraint);
      }
      for (const exclusionConstraint of translated.exclusionConstraints) {
        attachExclusionConstraint(draft, exclusionConstraint);
      }
      continue;
    }
    if ('Constraint' in element) {
      translateTableConstraint(statement, element.Constraint, identity, draft, diagnostics);
      continue;
    }
    if ('TableLikeClause' in element) {
      refuseForm(
        statement,
        draft,
        identity,
        'like',
        `LIKE clause on ${identity} is not represented yet; the table is marked unsupported`,
        undefined,
        diagnostics,
      );
      continue;
    }
    diagnostics.push(
      flagAttribute(statement, identity, `${Object.keys(element)[0] ?? 'table element'} clause`),
    );
  }

  translateCreateTableExtras(statement, create, identity, draft, diagnostics);

  // The model has no create-time idempotence and the plan renders a plain create, so the
  // clause is flagged and dropped; the table itself still imports. A repeated CREATE TABLE
  // flags per statement even though the draft is replaced.
  if (create.if_not_exists === true) {
    diagnostics.push(flagAttribute(statement, identity, 'IF NOT EXISTS'));
  }
}

/** A column and its constraints while `translateColumn` assembles them. */
interface TranslatedColumn {
  column: Column;
  primaryKey?: PrimaryKey;
  foreignKeys: ForeignKey[];
  uniqueConstraints: UniqueConstraint[];
  checkConstraints: CheckConstraint[];
  exclusionConstraints: ExclusionConstraint[];
}

/** The constraint an inline `CONSTR_ATTR_*` sibling can fold into. */
type InlineAttributeTarget =
  | { readonly kind: 'primary'; readonly value: Mutable<PrimaryKey> }
  | { readonly kind: 'unique'; readonly value: Mutable<UniqueConstraint> }
  | { readonly kind: 'foreign'; readonly value: Mutable<ForeignKey> }
  | { readonly kind: 'check'; readonly value: Mutable<CheckConstraint> };

function translateColumn(
  statement: ParsedStatement,
  column: ColumnDef,
  boundaries: readonly number[],
  table: TableDraft,
  diagnostics: PositionedDiagnostic[],
): TranslatedColumn {
  const schema = table.schema;
  const identity = tableIdentityName(table);
  const name = column.colname ?? '';
  const place = `${identity}.${name}`;
  const constraints = (column.constraints ?? [])
    .map(constraintOf)
    .filter((constraint): constraint is Constraint => constraint !== undefined);

  const spanBoundaries = [
    ...boundaries,
    ...constraints
      .map((constraint) => constraint.location)
      .filter((location): location is number => location !== undefined && location >= 0),
    ...(column.collClause?.location === undefined || column.collClause.location < 0
      ? []
      : [column.collClause.location]),
  ];

  let type = '';
  const typeLocation = column.typeName?.location;
  if (typeLocation === undefined || typeLocation < 0) {
    diagnostics.push(flagAttribute(statement, identity, `column type on ${place}`));
  } else {
    type = extractSourceText(
      statement.sql,
      byteOffsetToUtf16(statement.sql, typeLocation),
      spanBoundaries,
    );
  }

  const notNull =
    column.is_not_null === true ||
    constraints.some(
      (constraint) =>
        constraint.contype === 'CONSTR_NOTNULL' || constraint.contype === 'CONSTR_IDENTITY',
    );

  const translated: TranslatedColumn = {
    column: { name, type, notNull },
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    exclusionConstraints: [],
  };

  const defaultConstraint = constraints.find(
    (constraint) => constraint.contype === 'CONSTR_DEFAULT',
  );
  if (defaultConstraint !== undefined) {
    const defaultText = extractDefaultText(statement.sql, defaultConstraint, spanBoundaries);
    if (defaultText === undefined) {
      diagnostics.push(flagAttribute(statement, identity, `DEFAULT expression on ${place}`));
    } else {
      translated.column = { name, type, notNull, default: defaultText };
    }
  }

  // The last non-attribute constraint of the list: consecutive `CONSTR_ATTR_*` siblings fold
  // into it, in source order.
  let fold: InlineAttributeTarget | undefined;

  for (const constraint of constraints) {
    // Record on sight, whatever flag path the declaration takes below.
    recordExclusionConstraint(table, constraint);
    switch (constraint.contype) {
      case 'CONSTR_PRIMARY': {
        const primaryKey = primaryKeyFromConstraint(
          statement,
          constraint,
          [name],
          identity,
          diagnostics,
        ) as Mutable<PrimaryKey>;
        translated.primaryKey = primaryKey;
        fold = { kind: 'primary', value: primaryKey };
        break;
      }
      case 'CONSTR_FOREIGN': {
        const foreignKey = foreignKeyFromConstraint(
          statement,
          constraint,
          [name],
          identity,
          diagnostics,
        ) as Mutable<ForeignKey>;
        translated.foreignKeys.push(foreignKey);
        fold = { kind: 'foreign', value: foreignKey };
        break;
      }
      case 'CONSTR_UNIQUE': {
        const uniqueConstraint = uniqueConstraintFromConstraint(
          statement,
          constraint,
          [name],
          identity,
          diagnostics,
        ) as Mutable<UniqueConstraint>;
        translated.uniqueConstraints.push(uniqueConstraint);
        fold = { kind: 'unique', value: uniqueConstraint };
        break;
      }
      case 'CONSTR_CHECK': {
        const checkConstraint = checkConstraintFromConstraint(
          statement,
          constraint,
          identity,
          diagnostics,
        );
        if (checkConstraint === undefined) {
          fold = undefined;
        } else {
          translated.checkConstraints.push(checkConstraint);
          fold = { kind: 'check', value: checkConstraint };
        }
        break;
      }
      case 'CONSTR_NOTNULL': {
        fold = undefined;
        const merged = mergeNotNullDeclaration(translated.column, table.name, constraint.conname);
        if (merged.conflict) {
          diagnostics.push(
            flagAttribute(statement, identity, `additional not-null constraint on ${place}`),
          );
        } else {
          translated.column = merged.column;
        }
        if (constraint.is_no_inherit === true) {
          diagnostics.push(
            flagAttribute(statement, identity, `NO INHERIT on ${constraintLabel(constraint)}`),
          );
        }
        break;
      }
      case 'CONSTR_EXCLUSION': {
        fold = undefined;
        const exclusionConstraint = exclusionConstraintFromConstraint(
          statement,
          constraint,
          table,
          place,
          diagnostics,
        );
        if (exclusionConstraint !== undefined) {
          translated.exclusionConstraints.push(exclusionConstraint);
        }
        break;
      }
      case 'CONSTR_IDENTITY':
        fold = undefined;
        translated.column = columnWithIdentity(
          statement,
          constraint,
          translated.column,
          schema,
          identity,
          place,
          diagnostics,
        );
        break;
      case 'CONSTR_GENERATED':
        // A generated expression is assembled after every sibling constraint is seen, so an
        // impossible generated+DEFAULT pair can be flagged and dropped whole.
        fold = undefined;
        break;
      case 'CONSTR_DEFAULT':
      case 'CONSTR_NULL':
      case undefined:
        fold = undefined;
        break;
      case 'CONSTR_ATTR_DEFERRABLE':
      case 'CONSTR_ATTR_NOT_DEFERRABLE':
      case 'CONSTR_ATTR_DEFERRED':
      case 'CONSTR_ATTR_IMMEDIATE':
      case 'CONSTR_ATTR_ENFORCED':
      case 'CONSTR_ATTR_NOT_ENFORCED':
        applyInlineAttribute(statement, identity, place, fold, constraint, diagnostics);
        break;
      default:
        fold = undefined;
        diagnostics.push(
          flagAttribute(statement, identity, `${constraintLabel(constraint)} on ${place}`),
        );
    }
  }

  if (column.collClause !== undefined) {
    const collation = extractCollationText(statement.sql, column.collClause, spanBoundaries);
    if (collation === undefined) {
      diagnostics.push(flagAttribute(statement, identity, `COLLATE on ${place}`));
    } else {
      translated.column = { ...translated.column, collation };
    }
  }

  if (column.storage_name !== undefined) {
    const storage = storageWord(column.storage_name);
    if (storage === undefined) {
      diagnostics.push(flagAttribute(statement, identity, `storage on ${place}`));
    } else {
      translated.column = withColumnStorage(translated.column, storage ?? undefined);
    }
  }

  if (column.compression !== undefined) {
    const compression = compressionWord(column.compression);
    if (compression === undefined) {
      diagnostics.push(flagAttribute(statement, identity, `compression on ${place}`));
    } else {
      translated.column = withColumnCompression(translated.column, compression ?? undefined);
    }
  }

  const generatedConstraint = constraints.find(
    (constraint) => constraint.contype === 'CONSTR_GENERATED',
  );
  if (generatedConstraint !== undefined) {
    const kind = generatedConstraint.generated_kind;
    const expression =
      kind === 's' || kind === 'v'
        ? generatedExpressionText(statement, generatedConstraint)
        : undefined;
    if (expression === undefined) {
      diagnostics.push(
        flagAttribute(statement, identity, `${constraintLabel(generatedConstraint)} on ${place}`),
      );
    } else {
      const generated: GeneratedColumn = { expression, stored: kind === 's' };
      if (translated.column.default !== undefined) {
        // PostgreSQL rejects the pair; never carry both into the model.
        diagnostics.push(
          flagAttribute(
            statement,
            identity,
            `generated column expression with DEFAULT on ${place}`,
          ),
        );
        const { default: droppedDefault, ...withoutDefault } = translated.column;
        void droppedDefault;
        translated.column = withoutDefault;
      } else {
        translated.column = { ...translated.column, generated };
        table.generatedPositions.set(name, statement.start);
      }
    }
  }

  return translated;
}

/**
 * The opaque generation expression: the text between `AS (` and its balanced `)`, sliced from
 * source so nested parentheses, quoted strings and comments cannot cut it short. `Constraint`'s
 * location points at the `GENERATED` keyword, and `generated_when` is identity mode and is never
 * consulted here.
 */
function generatedExpressionText(
  statement: ParsedStatement,
  constraint: Constraint,
): string | undefined {
  const location = constraint.location;
  if (location === undefined || location < 0) return undefined;
  const from = byteOffsetToUtf16(statement.sql, location);
  const as = findKeyword(statement.sql, from, statement.sql.length, 'AS');
  if (as === null) return undefined;
  const open = skipTrivia(statement.sql, as + 'AS'.length);
  if (statement.sql[open] !== '(') return undefined;
  const close = matchingParen(statement.sql, open);
  if (close === null) return undefined;
  return normalizeSourceText(statement.sql.slice(open + 1, close));
}

/** PostgreSQL's storage words, as the model spells them. */
const COLUMN_STORAGE_WORDS: Readonly<Record<string, ColumnStorage>> = {
  plain: 'plain',
  external: 'external',
  extended: 'extended',
  main: 'main',
};

/** PostgreSQL's compression methods, as the model spells them. */
const COLUMN_COMPRESSION_WORDS: Readonly<Record<string, ColumnCompression>> = {
  pglz: 'pglz',
  lz4: 'lz4',
};

/**
 * The modeled storage a qualifier names: the word, `null` for `DEFAULT` (the type's default,
 * the model's absent), or `undefined` when the source states a word the model cannot carry.
 * PostgreSQL matches the words case-insensitively.
 */
function storageWord(value: string | undefined): ColumnStorage | null | undefined {
  if (value === undefined) return undefined;
  const word = value.toLowerCase();
  if (word === 'default') return null;
  return COLUMN_STORAGE_WORDS[word];
}

/**
 * The modeled compression method a qualifier names: the method, `null` for `default` (the
 * model's absent), or `undefined` when the source states a method the model cannot carry.
 */
function compressionWord(value: string | undefined): ColumnCompression | null | undefined {
  if (value === undefined) return undefined;
  const word = value.toLowerCase();
  if (word === 'default') return null;
  return COLUMN_COMPRESSION_WORDS[word];
}

/** A copy of `column` with `storage` set, or cleared when the word is absent. */
function withColumnStorage(column: Column, storage: ColumnStorage | undefined): Column {
  const copy: Mutable<Column> = { ...column };
  if (storage === undefined) delete copy.storage;
  else copy.storage = storage;
  return copy;
}

/** A copy of `column` with `compression` set, or cleared when the word is absent. */
function withColumnCompression(column: Column, compression: ColumnCompression | undefined): Column {
  const copy: Mutable<Column> = { ...column };
  if (compression === undefined) delete copy.compression;
  else copy.compression = compression;
  return copy;
}

/** A copy of `column` with `statisticsTarget` set, or cleared for the default. */
function withColumnStatisticsTarget(column: Column, statisticsTarget: number | undefined): Column {
  const copy: Mutable<Column> = { ...column };
  if (statisticsTarget === undefined) delete copy.statisticsTarget;
  else copy.statisticsTarget = statisticsTarget;
  return copy;
}

const COLLATE_KEYWORD = 'COLLATE';

/**
 * Slices a column's inline `COLLATE` name from the source text — as written,
 * whitespace-normalized — or, when the parser reports no location, reconstructs it from the
 * parsed name parts, quoting each part that could not have been written bare. The source-text
 * pattern is `extractDefaultText`'s; exported for the unit test of the location-less path,
 * deliberately not re-exported from `index.ts`.
 */
export function extractCollationText(
  sql: string,
  collClause: CollateClause,
  boundaries: readonly number[],
): string | undefined {
  const location = collClause.location;
  if (location !== undefined && location >= 0) {
    const startIndex = skipTrivia(sql, byteOffsetToUtf16(sql, location + COLLATE_KEYWORD.length));
    const text = extractSourceText(sql, startIndex, boundaries);
    return text.length > 0 ? text : undefined;
  }
  return reconstructCollationName(collClause.collname);
}

/** Rebuilds a collation's dotted name from string parts, preserving each part's spelling. */
function reconstructCollationName(parts: readonly Node[] | undefined): string | undefined {
  const names = stringList(parts);
  if (names.length === 0) return undefined;
  return names.map(quoteIdentifierAsWritten).join('.');
}

/**
 * A name part as written: bare when it is a lowercase identifier, quoted otherwise — an
 * uppercase letter or any other character can only come from a quoted spelling.
 */
function quoteIdentifierAsWritten(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/**
 * Folds an inline constraint attribute into the constraint it follows, or flags it by its raw
 * parser label when there is no target or the target's kind cannot carry the attribute. The
 * server rejects those placements — `NOT NULL DEFERRABLE`, `CHECK DEFERRABLE`, `UNIQUE NOT
 * ENFORCED` — but the raw parser accepts them, so they stay diagnosed rather than silent.
 */
function applyInlineAttribute(
  statement: ParsedStatement,
  identity: string,
  place: string,
  target: InlineAttributeTarget | undefined,
  attribute: Constraint,
  diagnostics: PositionedDiagnostic[],
): void {
  const handled = target !== undefined && applyAttributeToTarget(target, attribute);
  if (!handled) {
    diagnostics.push(
      flagAttribute(statement, identity, `${constraintLabel(attribute)} on ${place}`),
    );
  }
}

/** Applies one attribute to one target; `false` when the target's kind cannot carry it. */
function applyAttributeToTarget(target: InlineAttributeTarget, attribute: Constraint): boolean {
  switch (target.kind) {
    case 'primary':
    case 'unique':
      return applyDeferrabilityAttribute(target.value, attribute);
    case 'foreign':
      return (
        applyDeferrabilityAttribute(target.value, attribute) ||
        applyEnforcementAttribute(target.value, attribute)
      );
    case 'check':
      return applyEnforcementAttribute(target.value, attribute);
  }
}

/** Applies a deferrability attribute; `false` for any other attribute. */
function applyDeferrabilityAttribute(
  target: Mutable<PrimaryKey | UniqueConstraint | ForeignKey>,
  attribute: Constraint,
): boolean {
  const contype = attribute.contype;
  if (contype === 'CONSTR_ATTR_DEFERRABLE') {
    target.deferrable = true;
    return true;
  }
  if (contype === 'CONSTR_ATTR_DEFERRED') {
    // `INITIALLY DEFERRED` implies `DEFERRABLE`; the model normalizes the pair.
    target.deferrable = true;
    target.initiallyDeferred = true;
    return true;
  }
  if (contype === 'CONSTR_ATTR_NOT_DEFERRABLE') {
    // An explicit default: consumed, and it resets a preceding `DEFERRABLE`/`INITIALLY
    // DEFERRED` in source order.
    delete target.deferrable;
    delete target.initiallyDeferred;
    return true;
  }
  if (contype === 'CONSTR_ATTR_IMMEDIATE') {
    delete target.initiallyDeferred;
    return true;
  }
  return false;
}

/** Applies an enforcement attribute; `false` for any other attribute. */
function applyEnforcementAttribute(
  target: Mutable<ForeignKey | CheckConstraint>,
  attribute: Constraint,
): boolean {
  const contype = attribute.contype;
  if (contype === 'CONSTR_ATTR_ENFORCED') {
    delete target.enforcement;
    return true;
  }
  if (contype === 'CONSTR_ATTR_NOT_ENFORCED') {
    target.enforcement = 'not-enforced';
    return true;
  }
  return false;
}

/**
 * Merges a not-null declaration into a column's not-null fact. PostgreSQL allows one not-null
 * constraint per column, so declarations for the same column collapse: a name equal to the
 * generated `<table>_<column>_not_null` formula reads as unnamed for the comparison, identical
 * facts are ignored, an unnamed and a named declaration become the named one whatever the
 * order, and two different real names keep the first and report a conflict — legal input the
 * model collapses by design, never silently.
 */
function mergeNotNullDeclaration(
  column: Column,
  table: string,
  incomingName: string | undefined,
): { readonly column: Column; readonly conflict: boolean } {
  const incoming = normalizedNotNullName(table, column.name, incomingName);
  if (!column.notNull) {
    const copy: Mutable<Column> = { ...column, notNull: true };
    if (incoming !== undefined) copy.notNullName = incoming;
    return { column: copy, conflict: false };
  }
  const existing = normalizedNotNullName(table, column.name, column.notNullName);
  if (existing === incoming) return { column, conflict: false };
  if (existing === undefined)
    return { column: { ...column, notNullName: incoming }, conflict: false };
  if (incoming === undefined) return { column, conflict: false };
  return { column, conflict: true };
}

/** A not-null name normalized for the one-fact comparison: the generated formula reads unnamed. */
function normalizedNotNullName(
  table: string,
  column: string,
  name: string | undefined,
): string | undefined {
  if (name === undefined) return undefined;
  return name === synthesizedNotNullName(table, column) ? undefined : name;
}

function translateTableConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  recordExclusionConstraint(draft, constraint);
  switch (constraint.contype) {
    case 'CONSTR_PRIMARY':
      if (constraint.indexname !== undefined) {
        diagnostics.push(
          flagAttribute(
            statement,
            identity,
            `${constraintLabel(constraint)} (USING INDEX ${constraint.indexname}; cannot use an existing index in CREATE TABLE)`,
          ),
        );
        return;
      }
      attachPrimaryKey(
        statement,
        draft,
        primaryKeyFromConstraint(statement, constraint, [], identity, diagnostics),
        identity,
        diagnostics,
      );
      return;
    case 'CONSTR_FOREIGN':
      attachForeignKey(
        draft,
        foreignKeyFromConstraint(
          statement,
          constraint,
          stringList(constraint.fk_attrs),
          identity,
          diagnostics,
        ),
      );
      return;
    case 'CONSTR_UNIQUE':
      if (constraint.indexname !== undefined) {
        diagnostics.push(
          flagAttribute(
            statement,
            identity,
            `${constraintLabel(constraint)} (USING INDEX ${constraint.indexname}; cannot use an existing index in CREATE TABLE)`,
          ),
        );
        return;
      }
      attachUniqueConstraint(
        draft,
        uniqueConstraintFromConstraint(statement, constraint, [], identity, diagnostics),
      );
      return;
    case 'CONSTR_CHECK': {
      const checkConstraint = checkConstraintFromConstraint(
        statement,
        constraint,
        identity,
        diagnostics,
      );
      if (checkConstraint !== undefined) attachCheckConstraint(draft, checkConstraint);
      return;
    }
    case 'CONSTR_NOTNULL':
      attachNotNullConstraint(
        statement,
        constraint,
        identity,
        draft.name,
        draft.columns,
        diagnostics,
      );
      return;
    case 'CONSTR_EXCLUSION': {
      const exclusionConstraint = exclusionConstraintFromConstraint(
        statement,
        constraint,
        draft,
        identity,
        diagnostics,
      );
      if (exclusionConstraint !== undefined) attachExclusionConstraint(draft, exclusionConstraint);
      return;
    }
    case undefined:
    case 'CONSTR_NULL':
    case 'CONSTR_DEFAULT':
    case 'CONSTR_IDENTITY':
    case 'CONSTR_GENERATED':
    case 'CONSTR_ATTR_DEFERRABLE':
    case 'CONSTR_ATTR_NOT_DEFERRABLE':
    case 'CONSTR_ATTR_DEFERRED':
    case 'CONSTR_ATTR_IMMEDIATE':
    case 'CONSTR_ATTR_ENFORCED':
    case 'CONSTR_ATTR_NOT_ENFORCED':
    default:
      diagnostics.push(flagAttribute(statement, identity, `${constraintLabel(constraint)}`));
  }
}

/**
 * Attaches a table-level or `ALTER TABLE … ADD` not-null declaration to its column: the
 * column gains `notNull`, and a stated name travels on `notNullName` (merged with any earlier
 * declaration, see `mergeNotNullDeclaration`). A declaration whose column is not in the draft
 * is skipped and named; a `NOT VALID` one keeps its enforced not-null fact and flags the
 * validation state the model cannot carry.
 */
function attachNotNullConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  table: string,
  columns: Column[],
  diagnostics: PositionedDiagnostic[],
): void {
  const key = stringList(constraint.keys)[0];
  const place = key === undefined ? identity : `${identity}.${key}`;
  const index = key === undefined ? -1 : columns.findIndex((column) => column.name === key);
  if (index === -1) {
    diagnostics.push(
      skipStatement(statement, `not-null constraint on unknown column ${place}`, place),
    );
    return;
  }

  const column = columns[index]!;
  const merged = mergeNotNullDeclaration(column, table, constraint.conname);
  if (merged.conflict) {
    diagnostics.push(
      flagAttribute(statement, identity, `additional not-null constraint on ${place}`),
    );
  } else {
    columns[index] = merged.column;
  }

  if (constraint.skip_validation === true || constraint.initially_valid === false) {
    diagnostics.push(
      flagAttribute(statement, identity, `NOT VALID on ${constraintLabel(constraint)}`),
    );
  }

  if (constraint.is_no_inherit === true) {
    diagnostics.push(
      flagAttribute(statement, identity, `NO INHERIT on ${constraintLabel(constraint)}`),
    );
  }
}

function translateCreateTableExtras(
  statement: ParsedStatement,
  create: CreateStmt,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const flag = (description: string): void => {
    diagnostics.push(flagAttribute(statement, identity, description));
  };

  if (create.inhRelations !== undefined && create.inhRelations.length > 0) {
    // `PARTITION OF` also puts its parent in `inhRelations`; that parent is modeled as
    // `partitionOf` below, not refused as an inheritance form.
    if (create.partbound === undefined) {
      refuseForm(
        statement,
        draft,
        identity,
        'inherits',
        `inheritance on ${identity} is not represented yet; the table is marked unsupported`,
        'RangeVar' in create.inhRelations[0]!
          ? create.inhRelations[0].RangeVar.location
          : undefined,
        diagnostics,
      );
    } else {
      const parent = parentIdentity(
        create.inhRelations[0] !== undefined && 'RangeVar' in create.inhRelations[0]
          ? create.inhRelations[0].RangeVar
          : undefined,
      );
      const bound = partitionBound(create.partbound);
      if (bound !== undefined) draft.partitionOf = { parent, bound };
    }
  }
  const strategy = partitionStrategy(create.partspec?.strategy);
  if (strategy !== undefined)
    draft.partition = { strategy, key: partitionKey(create.partspec?.partParams) };
  if (create.ofTypename !== undefined) {
    const typeName = typeNameText(create.ofTypename);
    flag(`typed-table definition OF ${typeName}`);
    // An `OF type` table carries no inline ColumnDefs: every column comes from an unmodeled
    // composite type, so a count is unknowable and the loss must be stated explicitly.
    flag(`all columns derived from the unmodeled composite type OF ${typeName}`);
  }
  if (create.relation?.relpersistence === 't') flag('temporary-table persistence');
  const onCommit = onCommitMode(create.oncommit);
  if (onCommit !== undefined) flag(`ON COMMIT ${onCommit}`);
  if (create.tablespacename !== undefined) flag('tablespace');
  if (create.accessMethod !== undefined) flag('access method');
  const parameters = readRelationOptions(statement, identity, create.options ?? [], diagnostics);
  if (parameters !== undefined) {
    draft.storageParameters = canonicalStorageParameters(parameters.set);
  }
  if (create.relation?.relpersistence === 'u') draft.persistence = 'unlogged';
}

/** A qualified type name as `schema.type`, for the typed-table flag's type identity. */
function typeNameText(type: TypeName): string {
  return (type.names ?? [])
    .map((node) => ('String' in node ? (node.String.sval ?? '') : ''))
    .filter((part) => part !== '')
    .join('.');
}

/** The SQL mode an `ONCOMMIT_*` enum states, where NOOP is the unstated default. */
function onCommitMode(action: string | undefined): string | undefined {
  if (action === undefined) return undefined;
  switch (action) {
    case 'ONCOMMIT_DROP':
      return 'DROP';
    case 'ONCOMMIT_DELETE_ROWS':
      return 'DELETE ROWS';
    case 'ONCOMMIT_PRESERVE_ROWS':
      return 'PRESERVE ROWS';
    default:
      return undefined;
  }
}

/** The key of a reloption `DefElem`, keeping the parser's `toast.` namespace in the name. */
function storageParameterKey(option: DefElem): string {
  const name = option.defname ?? 'option';
  return option.defnamespace === undefined || option.defnamespace === ''
    ? name
    : `${option.defnamespace}.${name}`;
}

/** An empty option map is the absent default and never reaches the model. */
function canonicalStorageParameters(
  parameters: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  return Object.keys(parameters).length === 0 ? undefined : { ...parameters };
}

/**
 * Reads one option list — `CreateStmt.options` or an `AT_SetRelOptions` `List` — into its textual
 * values. A repeated key is flagged and the WHOLE map is dropped: PostgreSQL's
 * `parse_one_reloption` rejects duplicates, so no last-wins value is invented. Every fail-closed
 * case names its key and the whole-map loss. A bare unquoted `DEFAULT` is a RESET; a quoted
 * `'default'` cannot be told apart from a real value in the AST and is therefore flagged.
 */
function readRelationOptions(
  statement: ParsedStatement,
  identity: string,
  options: readonly Node[],
  diagnostics: PositionedDiagnostic[],
): RelationOptionUpdate | undefined {
  const result: RelationOptionUpdate = { set: {}, reset: [] };
  for (const item of options) {
    if (!('DefElem' in item)) {
      diagnostics.push(
        relOptionFlag(
          statement,
          identity,
          `storage option on ${identity} has no locatable value in the source; dropping all storage parameters from ${identity}`,
        ),
      );
      return undefined;
    }
    const option = item.DefElem;
    const key = storageParameterKey(option);
    if (Object.hasOwn(result.set, key) || result.reset.includes(key)) {
      diagnostics.push(
        relOptionFlag(
          statement,
          identity,
          `duplicate storage parameter ${key} on ${identity} is not representable; dropping all storage parameters from ${identity}`,
        ),
      );
      return undefined;
    }
    const spelling = relOptionSpelling(statement.sql, option);
    if (spelling === 'reset') {
      result.reset.push(key);
      continue;
    }
    if (spelling === 'quoted-default') {
      diagnostics.push(
        relOptionFlag(
          statement,
          identity,
          `quoted 'default' storage parameter ${key} on ${identity} is not representable; dropping all storage parameters from ${identity}`,
        ),
      );
      return undefined;
    }
    if (spelling === 'unlocatable') {
      diagnostics.push(
        relOptionFlag(
          statement,
          identity,
          `storage parameter ${key} on ${identity} has no locatable value in the source; dropping all storage parameters from ${identity}`,
        ),
      );
      return undefined;
    }
    const value = relOptionValueText(option.arg);
    if (value === undefined) {
      diagnostics.push(
        relOptionFlag(
          statement,
          identity,
          `storage parameter ${key} on ${identity} has an unspellable value; dropping all storage parameters from ${identity}`,
        ),
      );
      return undefined;
    }
    result.set[key] = value;
  }
  return result;
}

/** One option list's net effect: keys to set and keys an unquoted `DEFAULT` resets. */
interface RelationOptionUpdate {
  readonly set: Record<string, string>;
  readonly reset: string[];
}

/** A flag naming the whole option map's loss, with the statement's own source position. */
function relOptionFlag(
  statement: ParsedStatement,
  identity: string,
  message: string,
): PositionedDiagnostic {
  return {
    offset: statement.start.offset,
    diagnostic: {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: identity,
      message,
      position: statement.start,
    },
  };
}

/**
 * How one reloption's value is written in the source. `DefElem.location` points at the option
 * name and a `String` argument carries no location, so the unquoted/quoted `default` distinction
 * is only recoverable by scanning the raw SQL from the name to the value — skipping trivia,
 * quoted spans and comments. Exported for the unit tests that pin the three spellings.
 */
export type RelOptionSpelling = 'value' | 'reset' | 'quoted-default' | 'unlocatable';

export function relOptionSpelling(sql: string, option: DefElem): RelOptionSpelling {
  const location = option.location;
  if (location === undefined || location < 0) return 'unlocatable';
  let cursor = skipTrivia(sql, byteOffsetToUtf16(sql, location));
  if (sql[cursor] === '"') {
    cursor = quotedSpanEnd(sql, cursor);
  } else {
    const name = readBareIdentifier(sql, cursor);
    if (name === undefined) return 'unlocatable';
    cursor = name.end;
  }
  const equals = findRelOptionEquals(sql, cursor);
  if (equals === null) return 'unlocatable';
  const valueAt = skipTrivia(sql, equals + 1);
  if (quotedLiteralAt(sql, valueAt) !== undefined) {
    // The parser has already decoded plain, `E'…'` and `U&'…' UESCAPE '…'` spellings into the
    // same String node. Classify from that decoded value: a spelling decoder cannot see a
    // custom UESCAPE character and would silently turn a RESET into a stored literal.
    const arg = option.arg;
    return arg !== undefined && 'String' in arg && arg.String.sval?.toLowerCase() === 'default'
      ? 'quoted-default'
      : 'value';
  }
  const word = readBareIdentifier(sql, valueAt);
  if (word !== undefined && word.value.toLowerCase() === 'default') {
    const after = skipTrivia(sql, word.end);
    if (after >= sql.length || sql[after] === ',' || sql[after] === ')') return 'reset';
  }
  return 'value';
}

/**
 * The opening quote of a plain, `E` or `U&` single-quoted literal starting at `start`, or
 * `undefined` when the value span begins with something else (a bare keyword, a number, an
 * identifier). This span check is what separates a bare `DEFAULT` RESET from a quoted literal:
 * the parser decodes both to the same `String` node. A custom `UESCAPE` character needs no
 * decoder here — the parser has already decoded the literal by the time `relOptionSpelling` runs.
 */
function quotedLiteralAt(sql: string, start: number): number | undefined {
  let quoteAt = start;
  const prefix = sql[start]?.toUpperCase();
  if (prefix === 'E' && sql[start + 1] === "'") {
    quoteAt = start + 1;
  } else if (prefix === 'U' && sql[start + 1] === '&' && sql[start + 2] === "'") {
    quoteAt = start + 2;
  }
  return sql[quoteAt] === "'" ? quoteAt : undefined;
}

/** The first `=` after an option name, before the option list's `,` or `)`, outside lexical spans. */
function findRelOptionEquals(sql: string, from: number): number | null {
  for (let index = from; index < sql.length;) {
    const skipped = skipLexicalSpan(sql, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped;
      continue;
    }
    const character = sql[index]!;
    if (character === '=') return index;
    if (character === ',' || character === ')') return null;
    index += 1;
  }
  return null;
}

/** A reloption argument as PostgreSQL's textual value, or `undefined` when it cannot be spelled. */
export function relOptionValueText(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if ('Integer' in node) return String(node.Integer.ival ?? 0);
  if ('Float' in node) return node.Float.fval;
  if ('Boolean' in node) return node.Boolean.boolval === true ? 'true' : 'false';
  if ('String' in node) return node.String.sval;
  if ('BitString' in node) return node.BitString.bsval;
  if ('A_Const' in node) return constantText(node);
  return undefined;
}

/**
 * Translates a `CREATE EXTENSION` into its draft. `IF NOT EXISTS` is ignored — pg_dump restore
 * noise with no model meaning. The install schema is required: a definition without `WITH
 * SCHEMA` is skipped and named, and a skipped definition never replaces an existing draft. A
 * repeated definition replaces the extension wholesale, clearing its comment.
 */
function translateCreateExtension(
  statement: ParsedStatement,
  create: CreateExtensionStmt,
  extensions: Map<string, ExtensionDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const name = create.extname ?? '';
  const schema = readCreateExtensionOptions(statement, name, create.options ?? [], diagnostics);
  if (schema === undefined) {
    diagnostics.push(skipStatement(statement, `CREATE EXTENSION ${name} (no WITH SCHEMA)`, name));
    return;
  }
  extensions.set(name, { name, schema });
}

/**
 * Reads a `CREATE EXTENSION`'s options into the install schema, flagging every option the model
 * cannot carry: the version, install-time `CASCADE`, and anything else. A repeated `schema`
 * option takes its last value. Exported for the unit test: the grammar admits no option this
 * switch does not know, so the unknown-option guard is pinned on a fabricated option list.
 */
export function readCreateExtensionOptions(
  statement: ParsedStatement,
  name: string,
  options: readonly Node[],
  diagnostics: PositionedDiagnostic[],
): string | undefined {
  let schema: string | undefined;
  for (const option of options) {
    if (!('DefElem' in option)) continue;
    const def = option.DefElem;
    const defname = def.defname ?? 'option';
    if (defname === 'schema') {
      const value = extensionOptionString(def);
      if (value !== undefined) schema = value;
      continue;
    }
    if (defname === 'new_version') {
      diagnostics.push(extensionFlag(statement, name, 'VERSION'));
      continue;
    }
    if (defname === 'cascade') {
      diagnostics.push(extensionFlag(statement, name, 'CASCADE'));
      continue;
    }
    diagnostics.push(extensionFlag(statement, name, defname));
  }
  return schema;
}

/** The string argument of a `CREATE EXTENSION` option, when it carries one. */
function extensionOptionString(option: DefElem): string | undefined {
  return option.arg !== undefined && 'String' in option.arg ? option.arg.String.sval : undefined;
}

/**
 * A flag for one dropped extension option, reading `dropped <description> from extension
 * <name>`. The shared `flagAttribute` is not reused: its `from <identity>` tail assumes a
 * schema-qualified object, while an extension is named by its bare, database-unique name.
 */
function extensionFlag(
  statement: ParsedStatement,
  name: string,
  description: string,
): PositionedDiagnostic {
  return {
    offset: statement.start.offset,
    diagnostic: {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: name,
      message: `dropped ${description} from extension ${name}`,
      position: statement.start,
    },
  };
}

/** The `COMMENT ON` object kinds whose target the model carries. */
const MODELED_COMMENT_OBJECTS: ReadonlySet<string> = new Set([
  'OBJECT_TABLE',
  'OBJECT_COLUMN',
  'OBJECT_SEQUENCE',
  'OBJECT_VIEW',
  'OBJECT_MATVIEW',
  'OBJECT_INDEX',
  'OBJECT_TABCONSTRAINT',
  'OBJECT_EXTENSION',
  'OBJECT_FUNCTION',
  'OBJECT_PROCEDURE',
  'OBJECT_ROUTINE',
  'OBJECT_TRIGGER',
  'OBJECT_RULE',
]);

/**
 * Applies one parsed `COMMENT ON` to the draft it names. Resolution is by the stored server
 * name — every draft still carries it, because finalization canonicalizes after all statements
 * — or, for a node the source declared unnamed, the conventional name PostgreSQL would have
 * synthesized, so a comment stays attached to the node after the name strip. `IS NULL` and
 * `IS ''` arrive as an absent comment and clear the field; a repeated comment replaces the
 * earlier one. A target the import cannot resolve, and text carrying NUL, is flagged and
 * dropped. A comment on a not-null constraint takes the named deferral's flag wording.
 */
function translateCommentStatement(
  statement: ParsedStatement,
  comment: CommentStmt,
  tables: Map<string, TableDraft>,
  sequences: Map<string, SequenceDraft>,
  views: Map<string, ViewDraft>,
  extensions: Map<string, ExtensionDraft>,
  diagnostics: PositionedDiagnostic[],
  programmable: ProgrammableDrafts,
): void {
  const parts = commentObjectParts(comment.object);
  const object = parts.length > 0 ? parts.join('.') : (commentObject(comment.object) ?? 'object');
  // Widened to `string`: the parser's enum carries every object kind, while this switch owns
  // only the modeled families and keeps the default as the total guard.
  const objtype: string = comment.objtype ?? '';
  const flag = (description = 'comment'): void => {
    diagnostics.push(flagAttribute(statement, object, description));
  };

  switch (objtype) {
    case 'OBJECT_TABLE': {
      const target = schemaQualifiedCommentTarget(parts);
      const draft =
        target === undefined ? undefined : tables.get(tableKey(target.schema, target.name));
      if (draft === undefined) {
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          if (text === undefined) delete draft.comment;
          else draft.comment = text;
        },
        diagnostics,
      );
      return;
    }
    case 'OBJECT_COLUMN': {
      const target =
        parts.length === 3
          ? { schema: parts[0]!, table: parts[1]!, column: parts[2]! }
          : parts.length === 2
            ? { schema: 'public', table: parts[0]!, column: parts[1]! }
            : undefined;
      const draft =
        target === undefined ? undefined : tables.get(tableKey(target.schema, target.table));
      const column = draft?.columns.find((candidate) => candidate.name === target?.column);
      if (draft !== undefined && column !== undefined) {
        storeComment(
          statement,
          object,
          comment.comment,
          (text) => {
            const position = draft.columns.indexOf(column);
            draft.columns[position] = withComment(column, text);
          },
          diagnostics,
        );
        return;
      }
      const viewDraft =
        target === undefined ? undefined : views.get(tableKey(target.schema, target.table));
      const viewColumns = viewDraft?.columns;
      const viewColumn = viewColumns?.find((candidate) => candidate.name === target?.column);
      if (viewDraft === undefined || viewColumns === undefined || viewColumn === undefined) {
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          const position = viewColumns.indexOf(viewColumn);
          viewDraft.columns = viewColumns.map((candidate, index) =>
            index === position ? withComment(candidate, text) : candidate,
          );
        },
        diagnostics,
      );
      return;
    }
    case 'OBJECT_SEQUENCE': {
      const target = schemaQualifiedCommentTarget(parts);
      const draft =
        target === undefined ? undefined : sequences.get(tableKey(target.schema, target.name));
      if (draft !== undefined) {
        storeComment(
          statement,
          object,
          comment.comment,
          (text) => {
            if (text === undefined) delete draft.comment;
            else draft.comment = text;
          },
          diagnostics,
        );
        return;
      }
      const matches: {
        readonly draft: TableDraft;
        readonly column: Column;
        readonly identity: Identity;
      }[] = [];
      if (target !== undefined) {
        for (const table of tables.values()) {
          for (const column of table.columns) {
            const identity = column.identity;
            if (
              identity?.sequenceName?.schema === target.schema &&
              identity.sequenceName.name === target.name
            ) {
              matches.push({ draft: table, column, identity });
            }
          }
        }
      }
      if (matches.length !== 1) {
        flag();
        return;
      }
      const match = matches[0]!;
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          const position = match.draft.columns.indexOf(match.column);
          match.draft.columns[position] = {
            ...match.column,
            identity: withComment(match.identity, text),
          };
        },
        diagnostics,
      );
      return;
    }
    case 'OBJECT_VIEW':
    case 'OBJECT_MATVIEW': {
      const target = schemaQualifiedCommentTarget(parts);
      const draft =
        target === undefined ? undefined : views.get(tableKey(target.schema, target.name));
      const materialized = objtype === 'OBJECT_MATVIEW';
      if (draft === undefined || draft.materialized !== materialized) {
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          if (text === undefined) delete draft.comment;
          else draft.comment = text;
        },
        diagnostics,
      );
      return;
    }
    case 'OBJECT_INDEX': {
      const target = schemaQualifiedCommentTarget(parts);
      const found = target === undefined ? undefined : findCommentedIndex(tables, views, target);
      if (found === undefined) {
        if (target !== undefined && isExclusionBackingIndex(tables, target)) {
          // The model has no slot for a consumed backing index's comment. Name the index the
          // dump comments, schema-qualified, with ADR 0030's exact flag — never store the text.
          diagnostics.push(flagAttribute(statement, tableIdentityName(target), 'comment'));
          return;
        }
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => replaceIndexComment(found.owner, found.position, found.index, text),
        diagnostics,
      );
      return;
    }
    case 'OBJECT_TABCONSTRAINT': {
      const target =
        parts.length === 3
          ? { schema: parts[0]!, table: parts[1]!, constraint: parts[2]! }
          : parts.length === 2
            ? { schema: 'public', table: parts[0]!, constraint: parts[1]! }
            : undefined;
      const draft =
        target === undefined ? undefined : tables.get(tableKey(target.schema, target.table));
      if (draft === undefined || target === undefined) {
        flag();
        return;
      }
      applyConstraintComment(
        statement,
        object,
        target.constraint,
        comment.comment,
        draft,
        diagnostics,
      );
      return;
    }
    case 'OBJECT_EXTENSION': {
      // An extension's object is a bare `String`, never a schema-qualified name list, and its
      // name is database-unique: resolve it directly.
      const name = commentObject(comment.object);
      const draft = name === undefined ? undefined : extensions.get(name);
      if (draft === undefined) {
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          if (text === undefined) delete draft.comment;
          else draft.comment = text;
        },
        diagnostics,
      );
      return;
    }
    case 'OBJECT_FUNCTION':
    case 'OBJECT_PROCEDURE':
    case 'OBJECT_ROUTINE': {
      const routine = resolveRoutineComment(comment, programmable);
      if (routine === undefined) {
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          if (text === undefined) delete routine.comment;
          else routine.comment = text;
        },
        diagnostics,
      );
      return;
    }
    case 'OBJECT_TRIGGER':
    case 'OBJECT_RULE': {
      const target = programmableObjectTarget(parts);
      const family = objtype === 'OBJECT_TRIGGER' ? 'trigger' : 'rule';
      const drafts = family === 'trigger' ? programmable.triggers : programmable.rules;
      const draft =
        target === undefined
          ? undefined
          : drafts.get(programmableDraftKey(family, target.table, target.name));
      if (draft === undefined) {
        flag();
        return;
      }
      storeComment(
        statement,
        object,
        comment.comment,
        (text) => {
          if (text === undefined) delete draft.comment;
          else draft.comment = text;
        },
        diagnostics,
      );
      return;
    }
    default:
      // The dispatch only routes modeled objtypes here; keep the guard total.
      flag();
  }
}

/**
 * Stores a comment text on one draft target, or flags it when the text carries NUL: no
 * PostgreSQL text value can hold one, so the model's "a comment never contains NUL" invariant
 * holds at this door too. Exported for the unit test — libpg-query rejects a NUL byte in a
 * string literal at parse time, so the guard cannot be reached through DDL, but a future
 * non-DDL producer must not store one either.
 */
export function storeComment(
  statement: ParsedStatement,
  object: string,
  text: string | undefined,
  store: (text: string | undefined) => void,
  diagnostics: PositionedDiagnostic[],
): void {
  const refusal = nonStorableCommentFlag(statement, object, text);
  if (refusal !== undefined) {
    diagnostics.push(refusal);
    return;
  }
  store(text);
}

/** The flag a comment whose text cannot be stored produces: text carrying U+0000. */
function nonStorableCommentFlag(
  statement: ParsedStatement,
  object: string,
  text: string | undefined,
): PositionedDiagnostic | undefined {
  if (text === undefined || !text.includes('\u0000')) return undefined;
  return flagAttribute(statement, object, 'comment');
}

/** The schema-qualified target of a `[schema, name]` list; an unqualified name is `public`. */
function schemaQualifiedCommentTarget(
  parts: readonly string[],
): { readonly schema: string; readonly name: string } | undefined {
  if (parts.length === 2) return { schema: parts[0]!, name: parts[1]! };
  if (parts.length === 1) return { schema: 'public', name: parts[0]! };
  return undefined;
}

/** The identifier parts of a `CommentStmt.object` list, or an empty list for another shape. */
function commentObjectParts(node: Node | undefined): string[] {
  return node !== undefined && 'List' in node ? stringList(node.List.items) : [];
}

/** A copy of `node` carrying `text`, or without a comment when `text` is absent. */
function withComment<Node extends { readonly comment?: string }>(
  node: Node,
  text: string | undefined,
): Node {
  const copy: Mutable<Node> = { ...node };
  if (text === undefined) delete copy.comment;
  else copy.comment = text;
  return copy;
}

/** A copy of `column` carrying `notNullComment`, or without it when `text` is absent. */
function withNotNullComment<ColumnShape extends { readonly notNullComment?: string }>(
  column: ColumnShape,
  text: string | undefined,
): ColumnShape {
  const copy: Mutable<ColumnShape> = { ...column };
  if (text === undefined) delete copy.notNullComment;
  else copy.notNullComment = text;
  return copy;
}

/**
 * The draft index a `COMMENT ON INDEX` names, in its schema, by stored or synthesized name:
 * table drafts first, then materialized-view drafts (plain views never carry indexes). The
 * draft still carries its server-synthesized index name here; canonicalization strips it later,
 * keeping the comment.
 */
function findCommentedIndex(
  tables: Map<string, TableDraft>,
  views: Map<string, ViewDraft>,
  target: { readonly schema: string; readonly name: string },
):
  | { readonly owner: TableDraft | ViewDraft; readonly position: number; readonly index: Index }
  | undefined {
  const matches = (draft: TableDraft | ViewDraft, candidate: Index): boolean => {
    const identity: TableIdentity = { schema: draft.schema, name: draft.name };
    return (
      candidate.name === target.name ||
      (candidate.name === undefined && synthesizedIndexName(identity, candidate) === target.name)
    );
  };
  for (const draft of tables.values()) {
    if (draft.schema !== target.schema) continue;
    const position = draft.indexes.findIndex((candidate) => matches(draft, candidate));
    if (position < 0) continue;
    const index = draft.indexes[position];
    if (index !== undefined) return { owner: draft, position, index };
  }
  for (const draft of views.values()) {
    if (
      draft.materialized !== true ||
      draft.indexes === undefined ||
      draft.schema !== target.schema
    ) {
      continue;
    }
    const position = draft.indexes.findIndex((candidate) => matches(draft, candidate));
    if (position < 0) continue;
    const index = draft.indexes[position];
    if (index !== undefined) return { owner: draft, position, index };
  }
  return undefined;
}

/**
 * Replaces one draft index with a copy carrying `text`, or without a comment when absent. Both
 * table and materialized-view drafts hold a mutable `Index[]`; the shared `View` field is
 * declared readonly, the same mutable-array escape `attachIndex` uses.
 */
function replaceIndexComment(
  owner: TableDraft | ViewDraft,
  position: number,
  index: Index,
  text: string | undefined,
): void {
  const indexes = owner.indexes as Index[] | undefined;
  if (indexes === undefined) {
    throw new Error(`index comment target at position ${position} has no index array`);
  }
  indexes[position] = withComment(index, text);
}

/** Whether the target names a recorded exclusion constraint's backing index in its schema. */
function isExclusionBackingIndex(
  tables: Map<string, TableDraft>,
  target: { readonly schema: string; readonly name: string },
): boolean {
  for (const draft of tables.values()) {
    if (draft.schema === target.schema && draft.exclusionBackingNames.has(target.name)) return true;
  }
  return false;
}

/**
 * Resolves a constraint comment by the fixed slot order: primary key, unique constraints,
 * check constraints, foreign keys — each by stored name, or by the conventional synthesized
 * name for a node the source left unnamed — then the columns' not-null facts by stored or
 * synthesized name, storing the text as `notNullComment`, then the generic flag. The draft
 * still carries the synthesized name here; `finalizeTable` strips it unconditionally afterwards,
 * so a comment survives on an otherwise unnamed not-null fact. PostgreSQL keeps constraint
 * names unique per table, so the order is observable only for an invalid model.
 */
function applyConstraintComment(
  statement: ParsedStatement,
  object: string,
  name: string,
  text: string | undefined,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const identity: TableIdentity = { schema: draft.schema, name: draft.name };
  const matches = (stored: string | undefined, synthesized: string): boolean =>
    stored === name || (stored === undefined && synthesized === name);

  const primaryKey = draft.primaryKey;
  if (primaryKey !== undefined && matches(primaryKey.name, synthesizedPrimaryKeyName(identity))) {
    storeComment(
      statement,
      object,
      text,
      (value) => {
        draft.primaryKey = withComment(primaryKey, value);
      },
      diagnostics,
    );
    return;
  }

  const uniquePosition = draft.uniqueConstraints.findIndex((uniqueConstraint) =>
    matches(uniqueConstraint.name, synthesizedUniqueConstraintName(identity, uniqueConstraint)),
  );
  if (uniquePosition !== -1) {
    const uniqueConstraint = draft.uniqueConstraints[uniquePosition]!;
    storeComment(
      statement,
      object,
      text,
      (value) => {
        draft.uniqueConstraints[uniquePosition] = withComment(uniqueConstraint, value);
      },
      diagnostics,
    );
    return;
  }

  const checkPosition = draft.checkConstraints.findIndex((checkConstraint) =>
    matches(checkConstraint.name, synthesizedCheckConstraintName(identity, checkConstraint)),
  );
  if (checkPosition !== -1) {
    const checkConstraint = draft.checkConstraints[checkPosition]!;
    storeComment(
      statement,
      object,
      text,
      (value) => {
        draft.checkConstraints[checkPosition] = withComment(checkConstraint, value);
      },
      diagnostics,
    );
    return;
  }

  const exclusionPosition = draft.exclusionConstraints.findIndex((exclusionConstraint) =>
    matches(
      exclusionConstraint.name,
      synthesizedExclusionConstraintName(identity, exclusionConstraint),
    ),
  );
  if (exclusionPosition !== -1) {
    const exclusionConstraint = draft.exclusionConstraints[exclusionPosition]!;
    storeComment(
      statement,
      object,
      text,
      (value) => {
        draft.exclusionConstraints[exclusionPosition] = withComment(exclusionConstraint, value);
      },
      diagnostics,
    );
    return;
  }

  const foreignPosition = draft.foreignKeys.findIndex((foreignKey) =>
    matches(foreignKey.name, synthesizedForeignKeyName(identity, foreignKey)),
  );
  if (foreignPosition !== -1) {
    const foreignKey = draft.foreignKeys[foreignPosition]!;
    storeComment(
      statement,
      object,
      text,
      (value) => {
        draft.foreignKeys[foreignPosition] = withComment(foreignKey, value);
      },
      diagnostics,
    );
    return;
  }

  const notNull = draft.columns.find(
    (column) =>
      column.notNull &&
      matches(column.notNullName, synthesizedNotNullName(draft.name, column.name)),
  );
  if (notNull !== undefined) {
    storeComment(
      statement,
      object,
      text,
      (value) => {
        draft.columns[draft.columns.indexOf(notNull)] = withNotNullComment(notNull, value);
      },
      diagnostics,
    );
    return;
  }

  diagnostics.push(flagAttribute(statement, object, 'comment'));
}

/** Maps PostgreSQL's normalized sequence type names onto the model's data types. */
const SEQUENCE_DATA_TYPES: Readonly<Record<string, SequenceDataType>> = {
  int2: 'smallint',
  int4: 'integer',
  int8: 'bigint',
  smallint: 'smallint',
  integer: 'integer',
  bigint: 'bigint',
};

/** The sequence options the importer models; every other option is skipped and named. */
const SEQUENCE_OPTIONS: ReadonlySet<string> = new Set([
  'as',
  'increment',
  'minvalue',
  'maxvalue',
  'start',
  'cache',
  'cycle',
  'owned_by',
]);

function translateCreateSequence(
  statement: ParsedStatement,
  create: CreateSeqStmt,
  sequences: Map<string, SequenceDraft>,
  diagnostics: PositionedDiagnostic[],
  ownerPositions: Map<string, SourcePosition>,
  sequenceFindings: Map<string, PositionedDiagnostic[]>,
  unresolvedOwners: Map<string, UnresolvedOwner>,
): void {
  const schema = create.sequence?.schemaname ?? 'public';
  const name = create.sequence?.relname ?? '';
  const identity = tableIdentityName({ schema, name });
  const key = tableKey(schema, name);
  const options = readCreateSequenceOptions(
    statement,
    create.options ?? [],
    identity,
    diagnostics,
    key,
    ownerPositions,
    unresolvedOwners,
  );
  if (options === undefined) return;

  // Sequence persistence is not modeled; the re-render is a plain sequence, so flag the loss,
  // exactly as the table path flags temporary tables (unlogged table persistence is read). The
  // findings wait for owner reconciliation: a sequence dropped for an unread owner yields only
  // its skip, like the catalog reader.
  const findings: PositionedDiagnostic[] = [];
  if (create.sequence?.relpersistence === 'u') {
    findings.push(flagAttribute(statement, identity, 'unlogged-sequence persistence'));
  }
  if (create.sequence?.relpersistence === 't') {
    findings.push(flagAttribute(statement, identity, 'temporary-sequence persistence'));
  }
  // Like table persistence, the clause is flagged and dropped; it rides the findings buffer so
  // a skipped or owner-dropped sequence reports only its skip.
  if (create.if_not_exists === true) {
    findings.push(flagAttribute(statement, identity, 'IF NOT EXISTS'));
  }

  // A repeated CREATE SEQUENCE replaces the sequence wholesale, like a repeated CREATE TABLE:
  // only an inline owner on this definition keeps an owner position or an unresolved owner.
  sequenceFindings.set(key, findings);

  sequences.set(key, effectiveSequence({ schema, name, ...options }));
}

/**
 * The options a `CREATE SEQUENCE` states, normalized later by `effectiveSequence`. Returns
 * `undefined` and names the statement when an option or value the model cannot represent
 * appears; a dump with such a statement would not apply anyway.
 */
function readCreateSequenceOptions(
  statement: ParsedStatement,
  elements: readonly Node[],
  identity: string,
  diagnostics: PositionedDiagnostic[],
  key: string,
  ownerPositions: Map<string, SourcePosition>,
  unresolvedOwners: Map<string, UnresolvedOwner>,
): SequenceOptions | undefined {
  const defs = sequenceOptionDefs(elements);
  for (const defname of defs.keys()) {
    if (!SEQUENCE_OPTIONS.has(defname)) {
      diagnostics.push(
        skipStatement(statement, `CREATE SEQUENCE ${identity} (option ${defname})`, identity),
      );
      return undefined;
    }
  }

  const unsupported = (description: string): undefined => {
    diagnostics.push(
      skipStatement(statement, `CREATE SEQUENCE ${identity} (${description})`, identity),
    );
    return undefined;
  };

  const options: Mutable<SequenceOptions> = {};
  const asType = defs.get('as');
  if (asType !== undefined) {
    const dataType = sequenceDataType(asType.arg);
    if (dataType === undefined) return unsupported('unsupported data type');
    options.dataType = dataType;
  }

  for (const defname of ['increment', 'minvalue', 'maxvalue', 'start', 'cache'] as const) {
    const defel = defs.get(defname);
    if (defel === undefined) continue;
    const value = integerOption(defel.arg);
    if (value === null) return unsupported(`non-integer ${defname}`);
    // An absent argument is only `NO MINVALUE` / `NO MAXVALUE`: the engine default.
    if (value !== undefined) {
      if (defname === 'increment') options.increment = value;
      else if (defname === 'minvalue') options.minValue = value;
      else if (defname === 'maxvalue') options.maxValue = value;
      else if (defname === 'start') options.start = value;
      else options.cache = value;
    }
  }

  const cycle = defs.get('cycle');
  if (cycle !== undefined && cycle.arg !== undefined && 'Boolean' in cycle.arg) {
    options.cycle = cycle.arg.Boolean.boolval ?? false;
  }

  const ownedBy = defs.get('owned_by');
  if (ownedBy === undefined) {
    // A repeated CREATE with no inline owner clears every owner the earlier draft had.
    ownerPositions.delete(key);
    unresolvedOwners.delete(key);
  } else {
    const owner = parseSequenceOwner(ownedBy);
    if (owner.kind === 'invalid') return unsupported('invalid OWNED BY');
    if (owner.kind === 'unresolved') {
      ownerPositions.delete(key);
      unresolvedOwners.set(key, {
        name: owner.name,
        column: owner.column,
        position: statement.start,
      });
    } else if (owner.kind === 'owner') {
      options.ownedBy = owner.owner;
      ownerPositions.set(key, statement.start);
      unresolvedOwners.delete(key);
    } else {
      ownerPositions.delete(key);
      unresolvedOwners.delete(key);
    }
  }

  return options;
}

function translateAlterSequence(
  statement: ParsedStatement,
  alter: AlterSeqStmt,
  sequences: Map<string, SequenceDraft>,
  diagnostics: PositionedDiagnostic[],
  ownerPositions: Map<string, SourcePosition>,
  sequenceFindings: Map<string, PositionedDiagnostic[]>,
  unresolvedOwners: Map<string, UnresolvedOwner>,
): void {
  const schema = alter.sequence?.schemaname ?? 'public';
  const name = alter.sequence?.relname ?? '';
  const identity = tableIdentityName({ schema, name });
  const key = tableKey(schema, name);

  const draft = sequences.get(key);
  if (draft === undefined) {
    diagnostics.push(
      skipStatement(statement, `ALTER SEQUENCE ${identity} (sequence not imported)`, identity),
    );
    return;
  }

  const defs = sequenceOptionDefs(alter.options ?? []);
  // The draft exists, so these skips ride its findings buffer: an owner-dropped sequence reports
  // only its skip, and a repeated CREATE discards them with the old draft. An ALTER with no draft
  // returned above keeps its skip direct — there is no sequence to attach it to.
  const findings = sequenceFindings.get(key) ?? [];
  const skip = (description: string): void => {
    findings.push(
      skipStatement(statement, `ALTER SEQUENCE ${identity} (${description})`, identity),
    );
    sequenceFindings.set(key, findings);
  };

  // The engine collects every option first and then applies them in this fixed order, not in
  // source order: AS type, increment, cycle, maximum, minimum, start, restart, cache.
  const asType = defs.get('as');
  let resetMin = false;
  let resetMax = false;
  if (asType !== undefined) {
    const dataType = sequenceDataType(asType.arg);
    if (dataType === undefined) {
      skip('unsupported data type');
    } else {
      // The engine converts a bound that is exactly the old type's bound to the new type's,
      // and remembers the conversion: a later `NO MINVALUE`/`NO MAXVALUE` then takes the new
      // type's bound rather than the direction-dependent default.
      const change = sequenceTypeChange(draft.dataType, draft.minValue, draft.maxValue, dataType);
      resetMin = change.resetMin;
      resetMax = change.resetMax;
      draft.minValue = change.minValue;
      draft.maxValue = change.maxValue;
      draft.dataType = dataType;
    }
  }

  const increment = defs.get('increment');
  if (increment !== undefined) {
    const value = integerOption(increment.arg);
    if (value === null) skip('non-integer increment');
    else if (value !== undefined) draft.increment = value;
  }

  const cycle = defs.get('cycle');
  if (cycle !== undefined && cycle.arg !== undefined && 'Boolean' in cycle.arg) {
    draft.cycle = cycle.arg.Boolean.boolval ?? false;
  }

  const maxValue = defs.get('maxvalue');
  if (maxValue !== undefined) {
    if (maxValue.arg === undefined) {
      draft.maxValue = resetMax
        ? sequenceTypeBounds(draft.dataType).maxValue
        : defaultSequenceMax(draft.dataType, draft.increment);
    } else {
      const value = integerOption(maxValue.arg);
      if (value === null || value === undefined) skip('non-integer maxvalue');
      else draft.maxValue = value;
    }
  }

  const minValue = defs.get('minvalue');
  if (minValue !== undefined) {
    if (minValue.arg === undefined) {
      draft.minValue = resetMin
        ? sequenceTypeBounds(draft.dataType).minValue
        : defaultSequenceMin(draft.dataType, draft.increment);
    } else {
      const value = integerOption(minValue.arg);
      if (value === null || value === undefined) skip('non-integer minvalue');
      else draft.minValue = value;
    }
  }

  const start = defs.get('start');
  if (start !== undefined) {
    const value = integerOption(start.arg);
    if (value === null) skip('non-integer start');
    else if (value !== undefined) draft.start = value;
  }

  const cache = defs.get('cache');
  if (cache !== undefined) {
    const value = integerOption(cache.arg);
    if (value === null) skip('non-integer cache');
    else if (value !== undefined) draft.cache = value;
  }

  const ownedBy = defs.get('owned_by');
  if (ownedBy !== undefined) {
    const owner = parseSequenceOwner(ownedBy);
    if (owner.kind === 'invalid') skip('invalid OWNED BY');
    else if (owner.kind === 'none') {
      delete draft.ownedBy;
      ownerPositions.delete(key);
      unresolvedOwners.delete(key);
    } else if (owner.kind === 'unresolved') {
      // The schema is unknown here; the reconcile pass binds it against the final tables.
      delete draft.ownedBy;
      ownerPositions.delete(key);
      unresolvedOwners.set(key, {
        name: owner.name,
        column: owner.column,
        position: statement.start,
      });
    } else {
      draft.ownedBy = owner.owner;
      ownerPositions.set(key, statement.start);
      unresolvedOwners.delete(key);
    }
  }

  for (const defname of defs.keys()) {
    if (defname === 'restart') skip('RESTART');
    else if (!SEQUENCE_OPTIONS.has(defname)) skip(`option ${defname}`);
  }
}

/**
 * The `DefElem` options a sequence statement carries, keyed by name. A repeated option
 * overwrites the earlier one — the last wins — where the engine would reject the statement
 * with `errorConflictingDefElem`; pg_dump never repeats one.
 */
function sequenceOptionDefs(elements: readonly Node[]): Map<string, DefElem> {
  const defs = new Map<string, DefElem>();
  for (const element of elements) {
    if ('DefElem' in element && element.DefElem.defname !== undefined) {
      defs.set(element.DefElem.defname, element.DefElem);
    }
  }
  return defs;
}

/**
 * The exact canonical decimal string an integer option argument states, `null` when the
 * argument is present but not an exact integer (invalid for the engine), and `undefined` when
 * it has no argument at all — which only `NO MINVALUE` and `NO MAXVALUE` do. Values beyond
 * 32-bit use the AST's string form, so no 64-bit value ever passes through a JavaScript number.
 */
function integerOption(argument: Node | undefined): string | null | undefined {
  if (argument === undefined) return undefined;
  if ('Integer' in argument) {
    // Protobuf drops a zero value from the JSON form, so `{ Integer: {} }` is the literal 0.
    return BigInt(argument.Integer.ival ?? 0).toString();
  }
  if ('Float' in argument && argument.Float.fval !== undefined && argument.Float.fval !== '') {
    try {
      return BigInt(argument.Float.fval).toString();
    } catch {
      return null;
    }
  }
  return null;
}

/** The model data type an `AS` argument names, or `undefined` when it is not a sequence type. */
function sequenceDataType(argument: Node | undefined): SequenceDataType | undefined {
  if (argument === undefined || !('TypeName' in argument)) return undefined;
  const names = stringList(argument.TypeName.names);
  const last = names.at(-1);
  return last === undefined ? undefined : SEQUENCE_DATA_TYPES[last];
}

/** An `OWNED BY t.c` whose schema is only knowable once every table has been imported. */
type UnresolvedOwner = {
  readonly name: string;
  readonly column: string;
  readonly position: SourcePosition;
};

/** What an `OWNED BY` option names: an owner, `OWNED BY NONE`, or an unusable argument. */
type ParsedOwner =
  | { readonly kind: 'owner'; readonly owner: SequenceOwner }
  | { readonly kind: 'unresolved'; readonly name: string; readonly column: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid' };

/**
 * Parses an `OWNED BY` option. A two-name owner stays unresolved: `pg_dump` writes it only for a
 * single importable table, and a hand-written dump may mean a same-named table in any schema.
 */
function parseSequenceOwner(defel: DefElem): ParsedOwner {
  const argument = defel.arg;
  if (argument === undefined || !('List' in argument)) return { kind: 'invalid' };
  const names = stringList(argument.List.items);
  if (names.length === 1 && names[0] === 'none') return { kind: 'none' };
  if (names.length === 2) {
    return { kind: 'unresolved', name: names[0]!, column: names[1]! };
  }
  if (names.length === 3) {
    return {
      kind: 'owner',
      owner: { table: { schema: names[0]!, name: names[1]! }, column: names[2]! },
    };
  }
  return { kind: 'invalid' };
}

/** SQL spellings of identity options the model cannot carry, for by-name flags. */
const IDENTITY_OPTION_LABELS: Readonly<Record<string, string>> = {
  as: 'AS',
  owned_by: 'OWNED BY',
  logged: 'LOGGED',
  unlogged: 'UNLOGGED',
  restart: 'RESTART',
};

/** PostgreSQL's `generated_when` codes: `'a'` (`GENERATED ALWAYS`) and `'d'` (`BY DEFAULT`). */
const GENERATED_ALWAYS = 'a'.charCodeAt(0);
const GENERATED_BY_DEFAULT = 'd'.charCodeAt(0);

/**
 * A copy of `column` carrying the effective identity descriptor `constraint` states. A column
 * type PostgreSQL does not accept for identity columns is flagged and left without one.
 */
function columnWithIdentity(
  statement: ParsedStatement,
  constraint: Constraint,
  column: Column,
  schema: string,
  identity: string,
  place: string,
  diagnostics: PositionedDiagnostic[],
): Column {
  const dataType = canonicalIntType(column.type);
  if (dataType === undefined) {
    diagnostics.push(flagIdentityType(statement, identity, place));
    return column;
  }
  const identityValue = identityFromConstraint(
    statement,
    constraint,
    dataType,
    schema,
    identity,
    place,
    diagnostics,
  );
  return { ...column, identity: identityValue };
}

/** The identity descriptor a `CONSTR_IDENTITY` constraint states, in effective values. */
function identityFromConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  dataType: SequenceDataType,
  schema: string,
  identity: string,
  place: string,
  diagnostics: PositionedDiagnostic[],
): Identity {
  const options: Mutable<IdentityOptions> = {};
  applyIdentityOptions(
    statement,
    constraint.options ?? [],
    options,
    schema,
    identity,
    place,
    diagnostics,
  );
  return effectiveIdentity(dataType, {
    generated: constraintGeneration(constraint.generated_when),
    ...options,
  });
}

/** The model mode a constraint's `generated_when` states; PostgreSQL writes `'a'` or `'d'`. */
function constraintGeneration(generatedWhen: string | undefined): IdentityGeneration {
  return generatedWhen === 'd' ? 'by default' : 'always';
}

/** The mode an `AT_SetIdentity` `generated` clause states, or `undefined` when malformed. */
function setIdentityGeneration(argument: Node | undefined): IdentityGeneration | undefined {
  if (argument === undefined || !('Integer' in argument)) return undefined;
  const value = argument.Integer.ival ?? 0;
  if (value === GENERATED_ALWAYS) return 'always';
  if (value === GENERATED_BY_DEFAULT) return 'by default';
  return undefined;
}

/**
 * Applies identity option clauses to `options`, in source order. Every option the model cannot
 * carry — or cannot read — is flagged by name; `NO MINVALUE`/`NO MAXVALUE` remove the option
 * so normalization resolves the engine default for the current direction.
 */
function applyIdentityOptions(
  statement: ParsedStatement,
  elements: readonly Node[],
  options: Mutable<IdentityOptions>,
  schema: string,
  identity: string,
  place: string,
  diagnostics: PositionedDiagnostic[],
): void {
  for (const element of elements) {
    if ('DefElem' in element) {
      applyIdentityOption(
        statement,
        element.DefElem,
        options,
        schema,
        identity,
        place,
        diagnostics,
      );
    }
  }
}

function applyIdentityOption(
  statement: ParsedStatement,
  def: DefElem,
  options: Mutable<IdentityOptions>,
  schema: string,
  identity: string,
  place: string,
  diagnostics: PositionedDiagnostic[],
): void {
  const name = def.defname;
  if (name === undefined) return;

  switch (name) {
    case 'sequence_name': {
      const sequenceName = readIdentitySequenceName(
        statement,
        def,
        schema,
        identity,
        place,
        diagnostics,
      );
      if (sequenceName === undefined) delete options.sequenceName;
      else options.sequenceName = sequenceName;
      return;
    }
    case 'increment':
    case 'start':
    case 'cache': {
      const value = integerOption(def.arg);
      if (value === null || value === undefined) {
        flagIdentityOption(statement, identity, name, place, diagnostics);
      } else if (name === 'increment') options.increment = value;
      else if (name === 'start') options.start = value;
      else options.cache = value;
      return;
    }
    case 'minvalue':
    case 'maxvalue': {
      const value = integerOption(def.arg);
      if (value === null) {
        flagIdentityOption(statement, identity, name, place, diagnostics);
      } else if (value === undefined) {
        // NO MINVALUE / NO MAXVALUE: the engine default for the current direction.
        if (name === 'minvalue') delete options.minValue;
        else delete options.maxValue;
      } else if (name === 'minvalue') {
        options.minValue = value;
      } else {
        options.maxValue = value;
      }
      return;
    }
    case 'cycle':
      if (def.arg !== undefined && 'Boolean' in def.arg) {
        options.cycle = def.arg.Boolean.boolval ?? false;
      } else {
        flagIdentityOption(statement, identity, 'cycle', place, diagnostics);
      }
      return;
    default:
      flagIdentityOption(
        statement,
        identity,
        IDENTITY_OPTION_LABELS[name] ?? name,
        place,
        diagnostics,
      );
  }
}

/**
 * The schema-qualified name a `SEQUENCE NAME` option states: an unqualified name takes the
 * table's schema, and a name qualified with another schema — or with an unusable shape — is
 * flagged and returns `undefined` so the identity is modeled without a name.
 */
function readIdentitySequenceName(
  statement: ParsedStatement,
  def: DefElem,
  schema: string,
  identity: string,
  place: string,
  diagnostics: PositionedDiagnostic[],
): SequenceIdentity | undefined {
  const names = def.arg !== undefined && 'List' in def.arg ? stringList(def.arg.List.items) : [];
  if (names.length === 1) return { schema, name: names[0]! };
  if (names.length === 2 && names[0] === schema) return { schema, name: names[1]! };

  const stated = names.join('.');
  diagnostics.push(
    flagAttribute(
      statement,
      identity,
      names.length === 2
        ? `cross-schema identity sequence name ${stated} on ${place}`
        : `identity sequence name ${stated} on ${place}`,
    ),
  );
  return undefined;
}

/** Flags a non-integer identity column type, the one type rejection PostgreSQL makes. */
function flagIdentityType(
  statement: ParsedStatement,
  identity: string,
  place: string,
): PositionedDiagnostic {
  return flagAttribute(
    statement,
    identity,
    `identity semantics (identity column type must be smallint, integer, or bigint) on ${place}`,
  );
}

/** Flags one identity option by name. */
function flagIdentityOption(
  statement: ParsedStatement,
  identity: string,
  label: string,
  place: string,
  diagnostics: PositionedDiagnostic[],
): void {
  diagnostics.push(flagAttribute(statement, identity, `identity option ${label} on ${place}`));
}

/** The SQL keyword an `AlterTableStmt.objtype` enum names, for readable skip descriptions. */
const ALTER_OBJECT_KINDS: Readonly<Record<string, string>> = {
  OBJECT_FOREIGN_TABLE: 'FOREIGN TABLE',
  OBJECT_INDEX: 'INDEX',
  OBJECT_MATVIEW: 'MATERIALIZED VIEW',
  OBJECT_SEQUENCE: 'SEQUENCE',
  OBJECT_VIEW: 'VIEW',
};

/** The SQL keyword for an `objtype`, with `OBJECT_` stripped as the fallback. */
function alterObjectKind(objtype: string): string {
  return ALTER_OBJECT_KINDS[objtype] ?? objtype.replace(/^OBJECT_/, '');
}

/** The SQL phrase an `AlterTableCmd.subtype` names, where it reads as SQL rather than a node. */
const ALTER_TABLE_ACTION_PHRASES: Readonly<Record<string, string>> = {
  AT_EnableRowSecurity: 'ENABLE ROW LEVEL SECURITY',
  AT_DisableRowSecurity: 'DISABLE ROW LEVEL SECURITY',
  AT_ForceRowSecurity: 'FORCE ROW LEVEL SECURITY',
  AT_NoForceRowSecurity: 'NO FORCE ROW LEVEL SECURITY',
};

/**
 * Describes an unhandled `ALTER TABLE` command: the row-security phrases read as SQL, and every
 * other subtype keeps the node-named `action <subtype>` wording.
 */
function alterTableActionDescription(subtype: string | undefined, identity: string): string {
  const phrase = subtype === undefined ? undefined : ALTER_TABLE_ACTION_PHRASES[subtype];
  if (phrase !== undefined) return `ALTER TABLE ${identity} ${phrase}`;
  return `ALTER TABLE action ${subtype ?? 'unknown'} on ${identity}`;
}

function translateAlterTable(
  statement: ParsedStatement,
  alter: AlterTableStmt,
  tables: Map<string, TableDraft>,
  sequences: Map<string, SequenceDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const schema = alter.relation?.schemaname ?? 'public';
  const name = alter.relation?.relname ?? '';
  const identity = tableIdentityName({ schema, name });
  let sequence = alter.objtype === 'OBJECT_SEQUENCE';

  if (
    alter.objtype !== undefined &&
    alter.objtype !== 'OBJECT_TABLE' &&
    alter.objtype !== 'OBJECT_SEQUENCE'
  ) {
    diagnostics.push(
      skipStatement(statement, `ALTER ${alterObjectKind(alter.objtype)} ${identity}`, identity),
    );
    return;
  }

  let draft = sequence ? sequences.get(tableKey(schema, name)) : tables.get(tableKey(schema, name));
  // pg_dump 13 rewrites `SEQUENCE` to `TABLE` in owner statements; pg_dump 18 keeps `SEQUENCE`.
  // Tables and sequences share PostgreSQL's relation namespace, so when the table lookup misses
  // an owner-only statement can resolve against the sequence map without ambiguity. Any other
  // shape keeps the original lookup and skip, including unresolvable role specs.
  if (draft === undefined && !sequence) {
    const commands = alter.cmds ?? [];
    if (
      commands.length > 0 &&
      commands.every(
        (node) =>
          'AlterTableCmd' in node &&
          node.AlterTableCmd.subtype === 'AT_ChangeOwner' &&
          roleSpecName(node.AlterTableCmd.newowner) !== undefined,
      )
    ) {
      draft = sequences.get(tableKey(schema, name));
      sequence = draft !== undefined;
    }
  }
  if (draft === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        sequence ? `ALTER SEQUENCE ${identity}` : `ALTER TABLE ${identity} (table not imported)`,
        identity,
      ),
    );
    return;
  }

  // `ALTER … OWNER TO` parses as an AlterTableCmd on both tables and sequences. It is the role
  // owner, distinct from a sequence's `OWNED BY`; every other action keeps its existing path.
  const remaining: Node[] = [];
  for (const command of alter.cmds ?? []) {
    if ('AlterTableCmd' in command && command.AlterTableCmd.subtype === 'AT_ChangeOwner') {
      const role = roleSpecName(command.AlterTableCmd.newowner);
      if (role === undefined) {
        diagnostics.push(
          skipStatement(
            statement,
            alterTableActionDescription(command.AlterTableCmd.subtype, identity),
            identity,
          ),
        );
      } else {
        draft.owner = role;
      }
      continue;
    }
    remaining.push(command);
  }

  if (sequence) {
    if (remaining.length > 0) {
      diagnostics.push(skipStatement(statement, `ALTER SEQUENCE ${identity}`, identity));
    }
    return;
  }

  const tableDraft = draft as TableDraft;
  const context: AlterTableContext = { defaultSearchFrom: 0 };
  for (const command of remaining) {
    if (!('AlterTableCmd' in command)) {
      diagnostics.push(
        skipStatement(statement, `ALTER TABLE ${identity} (unrecognized command)`, identity),
      );
      continue;
    }
    translateAlterTableCommand(
      statement,
      command.AlterTableCmd,
      identity,
      tableDraft,
      tables,
      diagnostics,
      context,
      alter.objtype,
    );
  }
}

export function translateAlterTableCommand(
  statement: ParsedStatement,
  command: AlterTableCmd,
  identity: string,
  draft: TableDraft,
  tables: Map<string, TableDraft>,
  diagnostics: PositionedDiagnostic[],
  context: AlterTableContext,
  objectType: string | undefined,
): void {
  // Storage parameters belong to `OBJECT_TABLE` only: a view or matview `SET (...)` falls through
  // to the generic skip and never creates a phantom table's option map.
  if (
    objectType === 'OBJECT_TABLE' &&
    (command.subtype === 'AT_SetRelOptions' || command.subtype === 'AT_ResetRelOptions')
  ) {
    const items =
      command.def !== undefined && 'List' in command.def ? (command.def.List.items ?? []) : [];
    if (command.subtype === 'AT_SetRelOptions') {
      const update = readRelationOptions(statement, identity, items, diagnostics);
      if (update === undefined) {
        draft.storageParameters = undefined;
      } else {
        const next: Record<string, string> = {
          ...(draft.storageParameters ?? {}),
          ...update.set,
        };
        for (const key of update.reset) delete next[key];
        draft.storageParameters = canonicalStorageParameters(next);
      }
    } else {
      const removed = new Set<string>();
      for (const item of items) {
        if ('DefElem' in item) removed.add(storageParameterKey(item.DefElem));
      }
      const next: Record<string, string> = { ...(draft.storageParameters ?? {}) };
      for (const key of removed) delete next[key];
      draft.storageParameters = canonicalStorageParameters(next);
    }
    return;
  }

  // The four row-security commands carry no `def`, so they must be handled before any
  // definition-based branch and before the generic skip (which would name them as unsupported).
  if (
    command.subtype === 'AT_EnableRowSecurity' ||
    command.subtype === 'AT_DisableRowSecurity' ||
    command.subtype === 'AT_ForceRowSecurity' ||
    command.subtype === 'AT_NoForceRowSecurity'
  ) {
    const state: RowLevelSecurity = draft.rowLevelSecurity ?? { enabled: false, forced: false };
    const enabled =
      command.subtype === 'AT_EnableRowSecurity'
        ? true
        : command.subtype === 'AT_DisableRowSecurity'
          ? false
          : state.enabled;
    const forced =
      command.subtype === 'AT_ForceRowSecurity'
        ? true
        : command.subtype === 'AT_NoForceRowSecurity'
          ? false
          : state.forced;
    draft.rowLevelSecurity =
      !enabled && !forced
        ? undefined
        : {
            enabled,
            forced,
          };
    return;
  }

  if (
    command.subtype === 'AT_AddConstraint' &&
    command.def !== undefined &&
    'Constraint' in command.def
  ) {
    const constraint = command.def.Constraint;
    // Recorded even though the declaration is skipped whole below (ADR 0031 unchanged).
    recordExclusionConstraint(draft, constraint);
    if (constraint.contype === 'CONSTR_FOREIGN') {
      attachForeignKey(
        draft,
        foreignKeyFromConstraint(
          statement,
          constraint,
          stringList(constraint.fk_attrs),
          identity,
          diagnostics,
        ),
      );
      return;
    }
    if (constraint.contype === 'CONSTR_PRIMARY') {
      attachAlteredPrimaryKey(statement, constraint, identity, draft, diagnostics);
      return;
    }
    if (constraint.contype === 'CONSTR_UNIQUE') {
      attachAlteredUniqueConstraint(statement, constraint, identity, draft, diagnostics);
      return;
    }
    if (constraint.contype === 'CONSTR_CHECK') {
      const checkConstraint = checkConstraintFromConstraint(
        statement,
        constraint,
        identity,
        diagnostics,
      );
      if (checkConstraint !== undefined) attachCheckConstraint(draft, checkConstraint);
      return;
    }
    if (constraint.contype === 'CONSTR_NOTNULL') {
      attachNotNullConstraint(
        statement,
        constraint,
        identity,
        draft.name,
        draft.columns,
        diagnostics,
      );
      return;
    }
    if (constraint.contype === 'CONSTR_EXCLUSION') {
      const exclusionConstraint = exclusionConstraintFromConstraint(
        statement,
        constraint,
        draft,
        identity,
        diagnostics,
      );
      if (exclusionConstraint !== undefined) attachExclusionConstraint(draft, exclusionConstraint);
      return;
    }
    diagnostics.push(
      skipStatement(statement, `${constraintLabel(constraint)} on ${identity}`, identity),
    );
    return;
  }

  if (command.subtype === 'AT_ColumnDefault') {
    attachColumnDefault(statement, command, identity, draft, diagnostics, context);
    return;
  }

  if (command.subtype === 'AT_AddColumn' && command.def !== undefined) {
    attachColumn(statement, command.def, identity, draft, diagnostics);
    return;
  }

  if (
    command.subtype === 'AT_AddIdentity' &&
    command.def !== undefined &&
    'Constraint' in command.def
  ) {
    attachIdentity(statement, command, command.def.Constraint, identity, draft, diagnostics);
    return;
  }

  if (command.subtype === 'AT_SetIdentity' && command.def !== undefined && 'List' in command.def) {
    setIdentity(statement, command, command.def.List.items ?? [], identity, draft, diagnostics);
    return;
  }

  if (command.subtype === 'AT_DropIdentity') {
    dropIdentity(statement, command, identity, draft, diagnostics);
    return;
  }

  if (command.subtype === 'AT_SetLogged') {
    draft.persistence = undefined;
    return;
  }

  if (command.subtype === 'AT_SetUnLogged') {
    draft.persistence = 'unlogged';
    return;
  }

  if (command.subtype === 'AT_SetStorage' || command.subtype === 'AT_SetCompression') {
    applyColumnMethod(statement, command, identity, draft, diagnostics);
    return;
  }

  if (command.subtype === 'AT_SetStatistics') {
    applyStatisticsTarget(statement, command, identity, draft, diagnostics);
    return;
  }

  // Forward-compatibility seam, not parser-derived behavior: the installed grammar
  // (libpg-query 18.1.5) has no `AT_Partition` command, so this branch cannot be reached
  // from a parsed statement today. It names the form in case a future parser surfaces it,
  // rather than silently skipping the action; the unit test for it is synthetic.
  if (command.subtype === ('AT_Partition' as string)) {
    refuseForm(
      statement,
      draft,
      identity,
      'alter-partition-by',
      `ALTER TABLE PARTITION BY on ${identity} is not represented yet; the table is marked unsupported`,
      undefined,
      diagnostics,
    );
    return;
  }

  if (
    (command.subtype === 'AT_AttachPartition' ||
      command.subtype === 'AT_DetachPartition' ||
      command.subtype === 'AT_DetachPartitionFinalize') &&
    command.def !== undefined &&
    'PartitionCmd' in command.def
  ) {
    const partitionCommand = command.def.PartitionCmd;
    const child = parentIdentity(partitionCommand.name);
    const partition = tables.get(tableKey(child.schema, child.name));
    if (partition === undefined) {
      diagnostics.push(
        skipStatement(statement, alterTableActionDescription(command.subtype, identity), identity),
      );
      return;
    }
    if (command.subtype === 'AT_AttachPartition') {
      const bound =
        partitionCommand.bound === undefined ? undefined : partitionBound(partitionCommand.bound);
      if (bound !== undefined) {
        partition.partitionOf = { parent: { schema: draft.schema, name: draft.name }, bound };
      }
      return;
    }
    partition.partitionOf = undefined;
    const finalize = command.subtype === 'AT_DetachPartitionFinalize';
    if (finalize || partitionCommand.concurrent === true) {
      partition.partitionDetach = {
        parent: { schema: draft.schema, name: draft.name },
        mode: finalize ? 'finalize' : 'concurrently',
      };
    }
    return;
  }

  diagnostics.push(
    skipStatement(statement, alterTableActionDescription(command.subtype, identity), identity),
  );
}

/**
 * A source-read policy definition, or the reason the whole statement cannot be imported. A
 * policy is assembled locally and committed only when every field validates, so a rejected form
 * never leaves a partial policy on the draft.
 */
type PolicyDefinitionResult = { readonly policy: Policy } | { readonly reason: string };

/** The canonical `FOR` commands a policy may declare. */
const POLICY_COMMANDS: readonly PolicyCommand[] = ['all', 'select', 'insert', 'update', 'delete'];

/** The end index of a bare or double-quoted identifier at `from`, or `undefined`. */
function policyRoleTokenEnd(sql: string, from: number): number | undefined {
  const at = skipTrivia(sql, from);
  if (sql[at] === '"') return quotedSpanEnd(sql, at);
  return readBareIdentifier(sql, at)?.end;
}

/** The unquoted value of the role token in `[from, end)`. */
function policyRoleTokenValue(sql: string, from: number, end: number): string {
  const text = sql.slice(skipTrivia(sql, from), end);
  return text.startsWith('"') ? text.slice(1, -1).replace(/""/g, '"') : text;
}

/**
 * A parenthesized policy expression, whitespace-normalized, with the index just past its closing
 * parenthesis. The AST has no statement location and an expression's location points inside the
 * written text, so the source is the only reliable record of the clause and its spelling.
 */
function policyExpression(
  sql: string,
  from: number,
  end: number,
): { readonly value: string; readonly end: number } | undefined {
  const open = skipTrivia(sql, from);
  if (open >= end || sql[open] !== '(') return undefined;
  const close = matchingParen(sql, open);
  if (close === null || close > end) return undefined;
  const value = normalizeSourceText(sql.slice(open + 1, close));
  if (value === '') return undefined;
  return { value, end: close + 1 };
}

/** The index just past a table's qualified name at `from`, or `undefined` when unreadable. */
function policyTableEnd(sql: string, from: number): number | undefined {
  const first = skipTrivia(sql, from);
  const name = sql[first] === '"' ? quotedSpanEnd(sql, first) : readBareIdentifier(sql, first)?.end;
  if (name === undefined) return undefined;
  const dot = skipTrivia(sql, name);
  if (sql[dot] !== '.') return name;
  const second = skipTrivia(sql, dot + 1);
  const qualified =
    sql[second] === '"' ? quotedSpanEnd(sql, second) : readBareIdentifier(sql, second)?.end;
  return qualified;
}

/**
 * Reads a `CREATE POLICY` statement into a canonical `Policy`. Clause scanning starts after the
 * table name and consumes each clause's value in grammar order, so a table, policy, or role named
 * `using` cannot be mistaken for the `USING` keyword; quoted spans and comments are skipped by
 * the lexical helpers. `WITH\nCHECK` is accepted because the two words are separated by trivia.
 */
function readPolicyDefinition(
  statement: ParsedStatement,
  create: CreatePolicyStmt,
): PolicyDefinitionResult {
  const name = create.policy_name;
  const command = create.cmd_name;
  if (name === undefined || name === '') return { reason: 'missing policy name' };
  if (command === undefined || !POLICY_COMMANDS.includes(command as PolicyCommand)) {
    return { reason: 'unsupported command' };
  }

  const roles: string[] = [];
  const seenRoles = new Set<string>();
  let hasPublic = false;
  for (const roleNode of create.roles ?? []) {
    if (!('RoleSpec' in roleNode)) return { reason: 'unsupported role spec' };
    const spec = roleNode.RoleSpec;
    // PUBLIC anywhere means every role, so it collapses the whole list to the default. The
    // remaining tokens are still visited below, keeping the rest of the list validated.
    if (spec.roletype === 'ROLESPEC_PUBLIC') {
      hasPublic = true;
      continue;
    }
    if (
      spec.roletype !== 'ROLESPEC_CSTRING' ||
      typeof spec.rolename !== 'string' ||
      spec.rolename === ''
    ) {
      return { reason: 'unsupported role spec' };
    }
    if (seenRoles.has(spec.rolename)) continue;
    seenRoles.add(spec.rolename);
    roles.push(spec.rolename);
  }

  const sql = statement.sql;
  const location = create.table?.location ?? -1;
  let from: number | undefined;
  if (location >= 0) {
    from = policyTableEnd(sql, byteOffsetToUtf16(sql, location));
  } else {
    const on = findTopLevelKeyword(sql, 0, sql.length, 'ON');
    from = on === null ? undefined : policyTableEnd(sql, skipTrivia(sql, on + 'ON'.length));
  }
  if (from === undefined) return { reason: 'unreadable table name' };
  // The floor is the statement start, not the table name: a declaration with no clauses ends
  // immediately after the table name, and the terminator trim must not make `end <= from`.
  const end = statementTextEnd(sql, 0);
  if (end < from) return { reason: 'unreadable statement text' };

  // PostgreSQL's `permissive` is `true` for the default and for `AS PERMISSIVE`, and omitted for
  // `AS RESTRICTIVE`; the explicit source clause is the authority for both spellings.
  let permissive = create.permissive !== false;
  let using: string | undefined;
  let withCheck: string | undefined;
  let cursor = from;
  while (cursor < end) {
    cursor = skipTrivia(sql, cursor);
    if (cursor >= end) break;

    if (isKeywordAt(sql, cursor, 'AS')) {
      cursor = skipTrivia(sql, cursor + 'AS'.length);
      if (isKeywordAt(sql, cursor, 'PERMISSIVE')) {
        permissive = true;
        cursor += 'PERMISSIVE'.length;
      } else if (isKeywordAt(sql, cursor, 'RESTRICTIVE')) {
        permissive = false;
        cursor += 'RESTRICTIVE'.length;
      } else {
        return { reason: 'unsupported permissive clause' };
      }
      continue;
    }

    if (isKeywordAt(sql, cursor, 'FOR')) {
      const word = readBareIdentifier(sql, skipTrivia(sql, cursor + 'FOR'.length));
      if (word === undefined) return { reason: 'unreadable command' };
      cursor = word.end;
      continue;
    }

    if (isKeywordAt(sql, cursor, 'TO')) {
      cursor = skipTrivia(sql, cursor + 'TO'.length);
      const specs = create.roles ?? [];
      for (let index = 0; index < specs.length; index += 1) {
        if (index > 0) {
          cursor = skipTrivia(sql, cursor);
          if (sql[cursor] !== ',') return { reason: 'unreadable role list' };
          cursor = skipTrivia(sql, cursor + 1);
        }
        const tokenStart = cursor;
        const tokenEnd = policyRoleTokenEnd(sql, cursor);
        if (tokenEnd === undefined) return { reason: 'unreadable role list' };
        const spec = specs[index];
        const value = policyRoleTokenValue(sql, tokenStart, tokenEnd);
        const expected =
          'RoleSpec' in spec! && spec.RoleSpec.roletype === 'ROLESPEC_PUBLIC'
            ? 'PUBLIC'
            : 'RoleSpec' in spec!
              ? spec.RoleSpec.rolename
              : undefined;
        if (expected === undefined) return { reason: 'unsupported role spec' };
        if (expected === 'PUBLIC' ? value.toUpperCase() !== 'PUBLIC' : value !== expected) {
          return { reason: 'unreadable role list' };
        }
        cursor = tokenEnd;
      }
      continue;
    }

    if (isKeywordAt(sql, cursor, 'USING')) {
      if (using !== undefined) return { reason: 'malformed USING clause' };
      const expression = policyExpression(sql, cursor + 'USING'.length, end);
      if (expression === undefined) return { reason: 'malformed USING clause' };
      using = expression.value;
      cursor = expression.end;
      continue;
    }

    if (isKeywordAt(sql, cursor, 'WITH')) {
      const check = skipTrivia(sql, cursor + 'WITH'.length);
      if (!isKeywordAt(sql, check, 'CHECK')) return { reason: 'unsupported WITH clause' };
      if (withCheck !== undefined) return { reason: 'malformed WITH CHECK clause' };
      const expression = policyExpression(sql, check + 'CHECK'.length, end);
      if (expression === undefined) return { reason: 'malformed WITH CHECK clause' };
      withCheck = expression.value;
      cursor = expression.end;
      continue;
    }

    break;
  }

  // A stated expression with no locatable clause is never silently dropped into a policy that
  // claims to have no expression: the whole statement fails closed.
  if (create.qual !== undefined && using === undefined) {
    return { reason: 'malformed USING clause' };
  }
  if (create.with_check !== undefined && withCheck === undefined) {
    return { reason: 'malformed WITH CHECK clause' };
  }

  return {
    policy: {
      name,
      command: command as PolicyCommand,
      permissive,
      roles: hasPublic ? [] : roles,
      ...(using === undefined ? {} : { using }),
      ...(withCheck === undefined ? {} : { withCheck }),
    },
  };
}

/** The canonical policy a statement carries, or `undefined` when any part cannot be imported. */
export function policyFromStatement(
  statement: ParsedStatement,
  create: CreatePolicyStmt,
): Policy | undefined {
  const result = readPolicyDefinition(statement, create);
  return 'policy' in result ? result.policy : undefined;
}

/**
 * Reads an `ALTER POLICY` statement and merges its stated clauses onto the policy already on the
 * draft table. `AlterPolicyStmt` has no `cmd_name`, `permissive`, or `whereClause`, so this cannot
 * reuse `readPolicyDefinition`: name, command and permissive always come from the current policy,
 * and an omitted `TO`, `USING` or `WITH CHECK` leaves that part unchanged. Every role spec outside
 * `ROLESPEC_PUBLIC` and `ROLESPEC_CSTRING` is refused whole, never quoted as a literal role name.
 */
export function readAlterPolicyDefinition(
  statement: ParsedStatement,
  alter: AlterPolicyStmt,
  current: Policy,
): PolicyDefinitionResult {
  const name = alter.policy_name;
  if (name === undefined || name === '') return { reason: 'missing policy name' };
  if (name !== current.name) return { reason: 'policy not imported' };

  let roles = [...current.roles];
  let hasPublic = current.roles.length === 0;
  if (alter.roles !== undefined) {
    roles = [];
    hasPublic = false;
    const seenRoles = new Set<string>();
    for (const roleNode of alter.roles) {
      if (!('RoleSpec' in roleNode)) return { reason: 'unsupported role spec' };
      const spec = roleNode.RoleSpec;
      // PUBLIC means every role, so it collapses the whole list; the remaining tokens are
      // still consumed and validated by the source scan below.
      if (spec.roletype === 'ROLESPEC_PUBLIC') {
        hasPublic = true;
        continue;
      }
      if (
        spec.roletype !== 'ROLESPEC_CSTRING' ||
        typeof spec.rolename !== 'string' ||
        spec.rolename === ''
      ) {
        return { reason: 'unsupported role spec' };
      }
      if (seenRoles.has(spec.rolename)) continue;
      seenRoles.add(spec.rolename);
      roles.push(spec.rolename);
    }
  }

  const sql = statement.sql;
  const location = alter.table?.location ?? -1;
  let from: number | undefined;
  if (location >= 0) {
    from = policyTableEnd(sql, byteOffsetToUtf16(sql, location));
  } else {
    const on = findTopLevelKeyword(sql, 0, sql.length, 'ON');
    from = on === null ? undefined : policyTableEnd(sql, skipTrivia(sql, on + 'ON'.length));
  }
  if (from === undefined) return { reason: 'unreadable table name' };
  const end = statementTextEnd(sql, 0);
  if (end < from) return { reason: 'unreadable statement text' };

  let using: string | undefined;
  let withCheck: string | undefined;
  let cursor = from;
  while (cursor < end) {
    cursor = skipTrivia(sql, cursor);
    if (cursor >= end) break;

    if (isKeywordAt(sql, cursor, 'TO')) {
      cursor = skipTrivia(sql, cursor + 'TO'.length);
      const specs = alter.roles ?? [];
      for (let index = 0; index < specs.length; index += 1) {
        if (index > 0) {
          cursor = skipTrivia(sql, cursor);
          if (sql[cursor] !== ',') return { reason: 'unreadable role list' };
          cursor = skipTrivia(sql, cursor + 1);
        }
        const tokenStart = cursor;
        const tokenEnd = policyRoleTokenEnd(sql, cursor);
        if (tokenEnd === undefined) return { reason: 'unreadable role list' };
        const spec = specs[index]!;
        if (!('RoleSpec' in spec)) return { reason: 'unsupported role spec' };
        const value = policyRoleTokenValue(sql, tokenStart, tokenEnd);
        const expected =
          spec.RoleSpec.roletype === 'ROLESPEC_PUBLIC' ? 'PUBLIC' : spec.RoleSpec.rolename;
        if (expected === undefined) return { reason: 'unsupported role spec' };
        if (expected === 'PUBLIC' ? value.toUpperCase() !== 'PUBLIC' : value !== expected) {
          return { reason: 'unreadable role list' };
        }
        cursor = tokenEnd;
      }
      continue;
    }

    if (isKeywordAt(sql, cursor, 'USING')) {
      if (using !== undefined) return { reason: 'malformed USING clause' };
      const expression = policyExpression(sql, cursor + 'USING'.length, end);
      if (expression === undefined) return { reason: 'malformed USING clause' };
      using = expression.value;
      cursor = expression.end;
      continue;
    }

    if (isKeywordAt(sql, cursor, 'WITH')) {
      const check = skipTrivia(sql, cursor + 'WITH'.length);
      if (!isKeywordAt(sql, check, 'CHECK')) return { reason: 'unsupported WITH clause' };
      if (withCheck !== undefined) return { reason: 'malformed WITH CHECK clause' };
      const expression = policyExpression(sql, check + 'CHECK'.length, end);
      if (expression === undefined) return { reason: 'malformed WITH CHECK clause' };
      withCheck = expression.value;
      cursor = expression.end;
      continue;
    }

    break;
  }

  // A stated expression with no locatable clause is never silently dropped into a policy that
  // claims to have no expression: the whole statement fails closed.
  if (alter.qual !== undefined && using === undefined) {
    return { reason: 'malformed USING clause' };
  }
  if (alter.with_check !== undefined && withCheck === undefined) {
    return { reason: 'malformed WITH CHECK clause' };
  }

  return {
    policy: {
      name: current.name,
      command: current.command,
      permissive: current.permissive,
      roles: hasPublic ? [] : roles,
      ...(using === undefined
        ? current.using === undefined
          ? {}
          : { using: current.using }
        : { using }),
      ...(withCheck === undefined
        ? current.withCheck === undefined
          ? {}
          : { withCheck: current.withCheck }
        : { withCheck }),
    },
  };
}

/**
 * Imports a `CREATE POLICY` onto an already imported plain table. Any unsupported field — an
 * unknown role spec, an uncuttable expression, or a missing table — skips the whole statement,
 * never a partial policy.
 */
function translateCreatePolicy(
  statement: ParsedStatement,
  create: CreatePolicyStmt,
  tables: Map<string, TableDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const schema = create.table?.schemaname ?? 'public';
  const name = create.table?.relname ?? '';
  const draft = tables.get(tableKey(schema, name));
  const { description, object } = describeStatement({ CreatePolicyStmt: create });
  if (draft === undefined) {
    diagnostics.push(skipStatement(statement, `${description} (table not imported)`, object));
    return;
  }
  const result = readPolicyDefinition(statement, create);
  if (!('policy' in result)) {
    diagnostics.push(skipStatement(statement, `${description} (${result.reason})`, object));
    return;
  }
  draft.policies.push(result.policy);
}

/**
 * Replaces a named policy on an already imported plain table in place, keeping its position in
 * the draft's name order. A missing table or policy, an unknown role spec, or an uncuttable
 * expression skips the whole statement: the draft is never left with a partial policy.
 */
function translateAlterPolicy(
  statement: ParsedStatement,
  alter: AlterPolicyStmt,
  tables: Map<string, TableDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const schema = alter.table?.schemaname ?? 'public';
  const tableName = alter.table?.relname ?? '';
  const draft = tables.get(tableKey(schema, tableName));
  const { description, object } = describeStatement({ AlterPolicyStmt: alter });
  if (draft === undefined) {
    diagnostics.push(skipStatement(statement, `${description} (table not imported)`, object));
    return;
  }

  const name = alter.policy_name ?? '';
  const current = draft.policies.find((policy) => policy.name === name);
  if (current === undefined) {
    diagnostics.push(skipStatement(statement, `${description} (policy not imported)`, object));
    return;
  }
  const result = readAlterPolicyDefinition(statement, alter, current);
  if (!('policy' in result)) {
    diagnostics.push(skipStatement(statement, `${description} (${result.reason})`, object));
    return;
  }
  draft.policies[draft.policies.indexOf(current)] = result.policy;
}

/**
 * Imports a standalone `CREATE [UNIQUE] INDEX` onto an already imported table or materialized
 * view, or skips and names the whole statement when any part of it falls outside the minimal
 * envelope. An index is never partially imported. The owner resolves in table drafts first,
 * then view drafts: a plain view cannot own an index and is skipped by name, while an unknown
 * owner keeps the original missing-table skip.
 */
function translateCreateIndex(
  statement: ParsedStatement,
  create: IndexStmt,
  tables: Map<string, TableDraft>,
  views: Map<string, ViewDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const schema = create.relation?.schemaname ?? 'public';
  const name = create.relation?.relname ?? '';
  const identity = tableIdentityName({ schema, name });
  const object = create.idxname === undefined ? identity : `${schema}.${create.idxname}`;

  const key = tableKey(schema, name);
  const draft = tables.get(key);
  const view = draft === undefined ? views.get(key) : undefined;
  const owner: TableDraft | ViewDraft | undefined = draft ?? view;
  if (owner === undefined) {
    diagnostics.push(
      skipStatement(statement, `CREATE INDEX ${object} (table not imported)`, object),
    );
    return;
  }
  if ('materialized' in owner && owner.materialized !== true) {
    diagnostics.push(
      skipStatement(
        statement,
        `CREATE INDEX ${object} (indexes are not supported on a plain view)`,
        object,
      ),
    );
    return;
  }

  const envelope = classifyIndexEnvelope(
    create,
    statement.sql,
    draft === undefined ? 'view' : 'table',
  );
  if (envelope.kind === 'skip') {
    diagnostics.push(
      skipStatement(statement, `CREATE INDEX ${object} (${envelope.reason})`, object),
    );
    return;
  }

  const index: Mutable<Index> = { unique: envelope.unique, columns: envelope.columns };
  if (envelope.include !== undefined) index.include = envelope.include;
  if (envelope.where !== undefined) index.where = envelope.where;
  if (create.idxname !== undefined) index.name = create.idxname;
  if (create.concurrent === true) index.concurrently = true;
  if (create.if_not_exists === true) {
    diagnostics.push(flagAttribute(statement, object, 'IF NOT EXISTS'));
  }
  attachIndex(owner, index);
}

/**
 * The envelope classification of a parsed `CREATE [UNIQUE] INDEX`: the model index's
 * structure — `unique`, its ordered elements, its `INCLUDE` columns and partial `where` —
 * never the name or `concurrently`, which the callers own — or the reason the statement falls
 * outside the envelope.
 */
export type IndexEnvelope =
  | {
      readonly kind: 'index';
      readonly unique: boolean;
      readonly columns: IndexElement[];
      readonly include?: readonly string[];
      readonly where?: string;
    }
  | { readonly kind: 'skip'; readonly reason: string };

/**
 * Classifies a parsed `CREATE [UNIQUE] INDEX` as the single acceptance-rule source for both
 * inbound paths: the dump importer's `translateCreateIndex` and the live-catalog mapper. A
 * btree key list may now carry expression elements, an `INCLUDE` list, and a partial `WHERE`;
 * their authored text is sliced from `sql` and whitespace-normalized by `normalizeSourceText`,
 * never deparsed from the AST. Still skipped: a non-btree access method, tablespace, storage
 * parameters, `NULLS NOT DISTINCT`, exclusion operators, and non-default ordering, operator
 * class, collation, or NULLS ordering. A view owner keeps the old named skip for every new form
 * — the model's view indexes stay plain-column-only for now. A definition the importer rejects
 * is never modeled from a catalog either. Exported for `catalog.ts`; deliberately not
 * re-exported from `index.ts`.
 */
export function classifyIndexEnvelope(
  create: IndexStmt,
  sql: string,
  ownerKind: 'table' | 'view',
): IndexEnvelope {
  if (create.accessMethod !== undefined && create.accessMethod !== 'btree') {
    return { kind: 'skip', reason: `access method ${create.accessMethod}` };
  }
  if ((create.options ?? []).length > 0) {
    return { kind: 'skip', reason: 'storage parameters' };
  }
  if (create.tableSpace !== undefined) {
    return { kind: 'skip', reason: 'tablespace' };
  }
  if (create.nulls_not_distinct === true) {
    return { kind: 'skip', reason: 'NULLS NOT DISTINCT' };
  }
  if ((create.excludeOpNames ?? []).length > 0) {
    return { kind: 'skip', reason: 'exclusion operators' };
  }

  const includes = create.indexIncludingParams ?? [];
  if (ownerKind === 'view' && (includes.length > 0 || create.whereClause !== undefined)) {
    return { kind: 'skip', reason: create.whereClause !== undefined ? 'partial WHERE' : 'INCLUDE' };
  }
  for (const element of includes) {
    if (!('IndexElem' in element) || indexColumn(element.IndexElem) === undefined) {
      return { kind: 'skip', reason: 'INCLUDE' };
    }
  }

  const elements = create.indexParams ?? [];
  if (elements.length === 0) {
    return { kind: 'skip', reason: 'no index columns' };
  }
  const hasExpression = elements.some(
    (element) => 'IndexElem' in element && element.IndexElem.expr !== undefined,
  );
  if (ownerKind === 'view' && hasExpression) {
    return { kind: 'skip', reason: 'expression element' };
  }

  const needsText = hasExpression || create.whereClause !== undefined;
  const clauses = needsText ? indexClauseText(sql, create, includes.length > 0) : undefined;
  if (needsText && clauses === undefined) {
    return {
      kind: 'skip',
      reason: hasExpression ? 'expression element text not found' : 'partial WHERE text not found',
    };
  }

  const columns: IndexElement[] = [];
  for (let position = 0; position < elements.length; position += 1) {
    const element = elements[position]!;
    if (!('IndexElem' in element)) {
      return { kind: 'skip', reason: 'unrecognized index element' };
    }
    const item = element.IndexElem;
    const plain = indexColumn(item);
    if (plain !== undefined) {
      columns.push(plain);
      continue;
    }
    if (item.expr === undefined) {
      return { kind: 'skip', reason: indexElementDescription(item) };
    }
    const anomaly = indexElementAnomaly(item);
    if (anomaly !== undefined) return { kind: 'skip', reason: anomaly };
    const expression = clauses?.elements[position];
    if (expression === undefined || expression === '') {
      return { kind: 'skip', reason: 'expression element text not found' };
    }
    columns.push({ expression });
  }

  const envelope: {
    kind: 'index';
    unique: boolean;
    columns: IndexElement[];
    include?: readonly string[];
    where?: string;
  } = { kind: 'index', unique: create.unique === true, columns };
  if (includes.length > 0) {
    envelope.include = includes.map((element) => {
      if (!('IndexElem' in element)) return '';
      return indexColumn(element.IndexElem) ?? '';
    });
  }
  if (create.whereClause !== undefined) {
    if (clauses?.where === undefined || clauses.where === '') {
      return { kind: 'skip', reason: 'partial WHERE text not found' };
    }
    envelope.where = clauses.where;
  }
  return envelope;
}

/** The authored text of an index's key list and partial clause, sliced from its statement. */
function indexClauseText(
  sql: string,
  create: IndexStmt,
  hasInclude: boolean,
): { readonly elements: readonly string[]; readonly where: string | undefined } | undefined {
  const location = create.relation?.location;
  if (location === undefined || location < 0) return undefined;
  const open = findNextOpenParen(sql, byteOffsetToUtf16(sql, location));
  if (open === null) return undefined;
  const close = matchingParenIndex(sql, open);
  if (close === null) return undefined;
  const elements = splitIndexList(sql.slice(open + 1, close));
  if (elements === undefined) return undefined;

  let after = close + 1;
  if (hasInclude) {
    const includeAt = findIndexKeyword(sql, 'INCLUDE', after);
    if (includeAt === null) return undefined;
    const includeOpen = findNextOpenParen(sql, includeAt + 'INCLUDE'.length);
    if (includeOpen === null) return undefined;
    const includeClose = matchingParenIndex(sql, includeOpen);
    if (includeClose === null) return undefined;
    if (splitIndexList(sql.slice(includeOpen + 1, includeClose)) === undefined) return undefined;
    after = includeClose + 1;
  }

  let where: string | undefined;
  if (create.whereClause !== undefined) {
    const whereAt = findIndexKeyword(sql, 'WHERE', after);
    if (whereAt === null) return undefined;
    const start = skipTrivia(sql, whereAt + 'WHERE'.length);
    where = normalizeSourceText(sql.slice(start, statementTerminator(sql, start)));
  }
  return { elements, where };
}

/** Index just past a quoted span or comment at `index`, or undefined when none starts there. */
function skipLexicalSpan(text: string, index: number): number | undefined {
  const character = text[index];
  if (character === "'" || character === '"') return quotedSpanEnd(text, index);
  if (character === '$') {
    const end = dollarQuotedEnd(text, index);
    if (end !== null) return end;
  }
  if (character === '-' && text[index + 1] === '-') return lineCommentEnd(text, index);
  if (character === '/' && text[index + 1] === '*') return blockCommentEnd(text, index);
  return undefined;
}

/** The first `(` at or after `from`, outside quoted spans and comments. */
function findNextOpenParen(text: string, from: number): number | null {
  for (let index = from; index < text.length;) {
    const skipped = skipLexicalSpan(text, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped;
      continue;
    }
    if (text[index] === '(') return index;
    index += 1;
  }
  return null;
}

/** The `)` closing the `(` at `open`, outside quoted spans and comments. */
function matchingParenIndex(text: string, open: number): number | null {
  let depth = 0;
  for (let index = open; index < text.length;) {
    const skipped = skipLexicalSpan(text, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped;
      continue;
    }
    const character = text[index]!;
    if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return null;
}

/** Top-level comma-separated segments, each whitespace-normalized; `undefined` on an empty one. */
function splitIndexList(text: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length;) {
    const skipped = skipLexicalSpan(text, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped;
      continue;
    }
    const character = text[index]!;
    if (character === '(' || character === '[') depth += 1;
    else if (character === ')' || character === ']') depth -= 1;
    else if (character === ',' && depth === 0) {
      const part = normalizeSourceText(text.slice(start, index));
      if (part === '') return undefined;
      parts.push(part);
      start = index + 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  const last = normalizeSourceText(text.slice(start));
  if (last === '') return undefined;
  parts.push(last);
  return parts;
}

/** The first whole-word occurrence of `keyword` at or after `from`, outside quoted spans. */
function findIndexKeyword(text: string, keyword: string, from: number): number | null {
  const word = keyword.toUpperCase();
  const continuation = /[A-Za-z0-9_$\u0080-\uffff]/;
  for (let index = from; index < text.length;) {
    const skipped = skipLexicalSpan(text, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped;
      continue;
    }
    if (
      text.slice(index, index + keyword.length).toUpperCase() === word &&
      (index === 0 || !continuation.test(text[index - 1]!)) &&
      (index + keyword.length === text.length || !continuation.test(text[index + keyword.length]!))
    ) {
      return index;
    }
    index += 1;
  }
  return null;
}

/** The end of the statement: its top-level `;`, or the end of text. */
function statementTerminator(text: string, from: number): number {
  for (let index = from; index < text.length;) {
    const skipped = skipLexicalSpan(text, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped;
      continue;
    }
    if (text[index] === ';') return index;
    index += 1;
  }
  return text.length;
}

/**
 * The column an `IndexElem` indexes, or `undefined` when the element is not a plain column
 * reference; `indexElementDescription` then names what is out of the envelope.
 */
function indexColumn(element: IndexElem): string | undefined {
  if (element.expr !== undefined || element.name === undefined) return undefined;
  if ((element.collation ?? []).length > 0) return undefined;
  if ((element.opclass ?? []).length > 0) return undefined;
  if ((element.opclassopts ?? []).length > 0) return undefined;
  if (element.ordering !== undefined && element.ordering !== 'SORTBY_DEFAULT') return undefined;
  if (element.nulls_ordering !== undefined && element.nulls_ordering !== 'SORTBY_NULLS_DEFAULT') {
    return undefined;
  }
  return element.name;
}

/** The out-of-envelope attribute an expression element carries, when it carries one. */
function indexElementAnomaly(element: IndexElem): string | undefined {
  if ((element.collation ?? []).length > 0) return 'collation';
  if ((element.opclass ?? []).length > 0) return 'operator class';
  if ((element.opclassopts ?? []).length > 0) return 'operator class options';
  if (element.ordering !== undefined && element.ordering !== 'SORTBY_DEFAULT') {
    return 'non-default ordering';
  }
  if (element.nulls_ordering !== undefined && element.nulls_ordering !== 'SORTBY_NULLS_DEFAULT') {
    return 'non-default NULLS ordering';
  }
  return undefined;
}

/** What makes an `IndexElem` fall outside the minimal envelope, for a skip description. */
function indexElementDescription(element: IndexElem): string {
  if (element.expr !== undefined) return 'expression element';
  if (element.name === undefined) return 'unrecognized index element';
  if ((element.collation ?? []).length > 0) return 'collation';
  if ((element.opclass ?? []).length > 0) return 'operator class';
  if ((element.opclassopts ?? []).length > 0) return 'operator class options';
  if (element.ordering !== undefined && element.ordering !== 'SORTBY_DEFAULT') {
    return 'non-default ordering';
  }
  return 'non-default NULLS ordering';
}

/** What a materialized view's source states about its populated state after the body. */
type MaterializedViewDataClause = 'no-data' | 'data' | 'none';

/**
 * A view statement's extracted source: the recursive form, which cannot be modeled, or the
 * definition text and (for materialized views) the stated data clause. `undefined` when the
 * statement yields no top-level `AS` or an empty body.
 */
type ViewDefinitionText =
  | { readonly recursive: true }
  | {
      readonly definition: string;
      readonly dataClause: MaterializedViewDataClause;
    };

/**
 * Output columns stated as target aliases in a view's `SELECT`. The AST carries names but no
 * types, so each type is `''` (unknown, never compared). A list with an unnamed target is unknown
 * as a whole: recording only the named tail would invent a false trailing-column change. The
 * parenthesized `ViewStmt.aliases` / `IntoClause.colNames` list is deliberately not read here —
 * it stays flagged and discarded, as before.
 */
function viewOutputColumns(query: Node | undefined): readonly ViewOutputColumn[] | undefined {
  const select = query !== undefined && 'SelectStmt' in query ? query.SelectStmt : undefined;
  const targets = select?.targetList;
  if (targets === undefined || targets.length === 0) return undefined;
  const columns: ViewOutputColumn[] = [];
  for (const target of targets) {
    if (!('ResTarget' in target)) return undefined;
    const name = target.ResTarget.name;
    if (name === undefined || name === '') return undefined;
    columns.push({ name, type: '' });
  }
  return columns;
}

/**
 * Range-table relations a view reads, recorded as bare identities. Names are taken from every
 * `RangeVar` reachable in the query tree (including `JOIN` arms and subqueries); an unqualified
 * name is qualified with the view's own schema. A `RangeVar` that names a CTE alias is not a
 * relation the view reads: `FROM base` inside `WITH base AS (…)` resolves to the CTE, so it is
 * skipped when unqualified (CTEs cannot be schema-qualified). Repeated references to one relation
 * collapse. `kind` is deliberately not decided here: a base declared later in the dump is still a
 * view, so classification waits for `finalizeView`'s completed `views` map. The `search_path`
 * caveat (a bare name that in DDL could resolve to another schema) is a named residual: the dump's
 * own qualification is the only evidence available here.
 */
function viewDependencies(
  query: Node | undefined,
  schema: string,
): readonly ViewDependencyIdentity[] | undefined {
  if (query === undefined) return undefined;
  const relations: RangeVar[] = [];
  collectRangeVars(query, relations);
  const cteAliases = new Set<string>();
  collectCteAliases(query, cteAliases);
  const unique = new Map<string, ViewDependencyIdentity>();
  for (const relation of relations) {
    if (relation.relname === undefined || relation.relname === '') continue;
    // A CTE alias shadows a relation of the same name only for unqualified references; a stated
    // schema is always a real relation read, never a CTE.
    if (relation.schemaname === undefined && cteAliases.has(relation.relname)) continue;
    const dependencySchema = relation.schemaname ?? schema;
    unique.set(tableKey(dependencySchema, relation.relname), {
      schema: dependencySchema,
      name: relation.relname,
    });
  }
  if (unique.size === 0) return undefined;
  return [...unique.values()].sort(
    (left, right) =>
      compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name),
  );
}

/** Walks every AST value under `node`, collecting relation references in source order. */
function collectRangeVars(value: unknown, found: RangeVar[]): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectRangeVars(item, found);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'RangeVar') {
      const relation = child as RangeVar | undefined;
      if (relation !== undefined) found.push(relation);
      continue;
    }
    if (child !== null && typeof child === 'object') collectRangeVars(child, found);
  }
}

/**
 * Walks every AST value under `node`, collecting the aliases declared by every `WithClause`,
 * nested ones included. The alias lives on `CommonTableExpr.ctename`; it is only a name for the
 * CTE's own query, never a schema-qualified relation. Names are gathered tree-wide rather than
 * per scope: an out-of-scope alias can under-report a dependency, but cannot invent a false one.
 */
function collectCteAliases(value: unknown, found: Set<string>): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectCteAliases(item, found);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'withClause') {
      const withClause = child as WithClause | undefined;
      for (const cte of withClause?.ctes ?? []) {
        if ('CommonTableExpr' in cte) {
          const alias = cte.CommonTableExpr.ctename;
          if (alias !== undefined && alias !== '') found.add(alias);
        }
      }
    }
    if (child !== null && typeof child === 'object') collectCteAliases(child, found);
  }
}

/**
 * Imports a plain view: the definition text, the check option, and a named flag for every inline
 * attribute the model cannot carry. A recursive view is skipped whole and named; see
 * `viewDefinitionText`.
 */
function translateCreateView(
  statement: ParsedStatement,
  create: ViewStmt,
  views: Map<string, ViewDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const schema = create.view?.schemaname ?? 'public';
  const name = create.view?.relname ?? '';
  const identity = tableIdentityName({ schema, name });
  const clauseCheckOption = viewCheckOption(create.withCheckOption);
  const extracted = viewDefinitionText(statement, create.view, 'VIEW', clauseCheckOption);
  if (extracted === undefined) {
    diagnostics.push(
      skipStatement(statement, `CREATE VIEW ${identity} (definition text not found)`, identity),
    );
    return;
  }
  if ('recursive' in extracted) {
    diagnostics.push(
      skipStatement(
        statement,
        `CREATE RECURSIVE VIEW ${identity} (recursive views are not represented yet)`,
        identity,
      ),
    );
    return;
  }

  // Persistence and the column list are not modeled; the view still imports with its body and
  // check option. `CREATE OR REPLACE` is accepted: a repeat replaces the earlier definition
  // while keeping the comments PostgreSQL keeps on the same view and retained output columns.
  if (create.view?.relpersistence === 't') {
    diagnostics.push(flagAttribute(statement, identity, 'temporary-view persistence'));
  }
  if (create.view?.relpersistence === 'u') {
    diagnostics.push(flagAttribute(statement, identity, 'unlogged-view persistence'));
  }
  if ((create.aliases ?? []).length > 0) {
    diagnostics.push(flagAttribute(statement, identity, 'view column list'));
  }
  const checkOption = readViewOptions(
    statement,
    create.options ?? [],
    identity,
    clauseCheckOption,
    true,
    diagnostics,
  );

  const key = tableKey(schema, name);
  const prior = create.replace === true ? views.get(key) : undefined;
  const retained = prior !== undefined && !prior.materialized ? prior : undefined;

  const draft: ViewDraft = {
    schema,
    name,
    materialized: false,
    definition: extracted.definition,
  };
  const columns = viewOutputColumns(create.query);
  if (columns !== undefined) {
    const priorComments = new Map(
      (retained?.columns ?? []).flatMap((column) =>
        column.comment === undefined ? [] : [[column.name, column.comment] as const],
      ),
    );
    draft.columns = columns.map((column) => {
      const priorComment = priorComments.get(column.name);
      return priorComment === undefined ? column : { ...column, comment: priorComment };
    });
  } else if (retained?.columns !== undefined) {
    draft.columns = retained.columns;
  }
  if (retained?.comment !== undefined) draft.comment = retained.comment;
  const dependsOn = viewDependencies(create.query, schema);
  if (dependsOn !== undefined) draft.dependsOn = dependsOn;
  if (checkOption !== undefined) draft.checkOption = checkOption;
  views.set(key, draft);
}

/**
 * Imports a materialized view: the definition text and a named flag for the populated state and
 * every inline attribute the model cannot carry. A check-option reloption is impossible on a
 * materialized view and is flagged like any other option.
 */
function translateCreateMaterializedView(
  statement: ParsedStatement,
  create: CreateTableAsStmt,
  views: Map<string, ViewDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const into = create.into;
  const schema = into?.rel?.schemaname ?? 'public';
  const name = into?.rel?.relname ?? '';
  const identity = tableIdentityName({ schema, name });
  const extracted = viewDefinitionText(statement, into?.rel, 'MATERIALIZED VIEW', undefined);
  if (extracted === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `CREATE MATERIALIZED VIEW ${identity} (definition text not found)`,
        identity,
      ),
    );
    return;
  }
  if ('recursive' in extracted) {
    // The grammar does not accept a recursive materialized view; keep the guard total.
    diagnostics.push(
      skipStatement(
        statement,
        `CREATE MATERIALIZED VIEW ${identity} (recursive views are not represented yet)`,
        identity,
      ),
    );
    return;
  }

  if (create.if_not_exists === true) {
    diagnostics.push(flagAttribute(statement, identity, 'IF NOT EXISTS'));
  }
  if (into?.rel?.relpersistence === 'u') {
    diagnostics.push(flagAttribute(statement, identity, 'unlogged-materialized-view persistence'));
  }
  if ((into?.colNames ?? []).length > 0) {
    diagnostics.push(flagAttribute(statement, identity, 'materialized view column list'));
  }
  if (into?.accessMethod !== undefined) {
    diagnostics.push(
      flagAttribute(statement, identity, `materialized view access method ${into.accessMethod}`),
    );
  }
  // A materialized view never carries a check option, so no option maps here.
  readViewOptions(statement, into?.options ?? [], identity, undefined, false, diagnostics);
  if (into?.tableSpaceName !== undefined) {
    diagnostics.push(
      flagAttribute(statement, identity, `materialized view tablespace ${into.tableSpaceName}`),
    );
  }
  // The model has no populated state and render always writes WITH NO DATA. The flag is keyed
  // off the source clause, not `skipData`: an explicit WITH DATA and a clause-less statement
  // (populated by default on the server) are distinct losses with distinct names.
  if (extracted.dataClause === 'data') {
    diagnostics.push(flagAttribute(statement, identity, 'WITH DATA'));
  } else if (extracted.dataClause === 'none') {
    diagnostics.push(flagAttribute(statement, identity, 'implicit populated state'));
  }

  // A repeated CREATE MATERIALIZED VIEW replaces the draft wholesale, clearing any indexes the
  // earlier definition gathered; the last definition wins, as for a repeated CREATE TABLE.
  const draft: ViewDraft = {
    schema,
    name,
    materialized: true,
    definition: extracted.definition,
  };
  const columns = viewOutputColumns(create.query);
  if (columns !== undefined) draft.columns = columns;
  views.set(tableKey(schema, name), draft);
}

/**
 * Reads a view statement's `WITH (...)` options. A `check_option` value maps to the model's
 * check option when the statement carries no check-option clause and the kind can hold one;
 * every other option — and a check option the clause overrides — is flagged by name. The
 * statement's clause, when present, always wins.
 */
function readViewOptions(
  statement: ParsedStatement,
  elements: readonly Node[],
  identity: string,
  clauseCheckOption: ViewCheckOption | undefined,
  canCarryCheckOption: boolean,
  diagnostics: PositionedDiagnostic[],
): ViewCheckOption | undefined {
  let mapped: ViewCheckOption | undefined;
  for (const element of elements) {
    if (!('DefElem' in element) || element.DefElem.defname === undefined) continue;
    const option = element.DefElem;
    if (
      canCarryCheckOption &&
      clauseCheckOption === undefined &&
      mapped === undefined &&
      option.defname === 'check_option'
    ) {
      const value = checkOptionValue(option.arg);
      if (value !== undefined) {
        mapped = value;
        continue;
      }
    }
    diagnostics.push(flagAttribute(statement, identity, `view option ${viewOptionText(option)}`));
  }
  return clauseCheckOption ?? mapped;
}

/** Maps the parser's check-option code onto the model's spelling. */
function viewCheckOption(code: string | undefined): ViewCheckOption | undefined {
  if (code === 'LOCAL_CHECK_OPTION') return 'local';
  if (code === 'CASCADED_CHECK_OPTION') return 'cascaded';
  return undefined;
}

/** The modeled check option a `check_option` reloption states, when it is one PostgreSQL accepts. */
function checkOptionValue(argument: Node | undefined): ViewCheckOption | undefined {
  if (argument === undefined || !('String' in argument)) return undefined;
  const value = argument.String.sval;
  return value === 'local' || value === 'cascaded' ? value : undefined;
}

/** A reloption's `name[=value]` spelling for a flag, namespace included (`toast.fillfactor`). */
function viewOptionText(option: DefElem): string {
  const name =
    option.defnamespace === undefined
      ? (option.defname ?? 'option')
      : `${option.defnamespace}.${option.defname ?? 'option'}`;
  const value = defElemValueText(option.arg);
  return value === undefined ? name : `${name}=${value}`;
}

/** A reloption argument as written, when the AST carries a printable scalar. */
function defElemValueText(argument: Node | undefined): string | undefined {
  if (argument === undefined) return undefined;
  if ('String' in argument) return argument.String.sval ?? '';
  if ('Integer' in argument) return BigInt(argument.Integer.ival ?? 0).toString();
  if ('Float' in argument) return argument.Float.fval;
  if ('Boolean' in argument) return argument.Boolean.boolval === true ? 'true' : 'false';
  return undefined;
}

/**
 * Extracts a view statement's body from its source: `ViewStmt.query` carries no location and a
 * materialized view's `IntoClause` has no span for the body, so the text between the top-level
 * `AS` after the name (and its options) and the statement terminator is sliced out, minus a
 * trailing check-option or data clause, and normalized. A recursive view yields the recursive
 * marker before extraction; `undefined` means the caller skips and names the statement.
 */
function viewDefinitionText(
  statement: ParsedStatement,
  anchor: RangeVar | undefined,
  kind: 'VIEW' | 'MATERIALIZED VIEW',
  checkOption: ViewCheckOption | undefined,
): ViewDefinitionText | undefined {
  const sql = statement.sql;
  const location = anchor?.location ?? -1;
  if (location < 0) return undefined;
  const anchorIndex = byteOffsetToUtf16(sql, location);

  // The parser rewrites `CREATE RECURSIVE VIEW` into a view-named recursive CTE with synthetic
  // locations; the raw body after AS omits the CTE, so the stored definition could not be
  // re-rendered. RECURSIVE is a keyword only between CREATE and VIEW, where quoted spans and
  // comments are scanned out.
  if (findKeyword(sql, 0, anchorIndex, 'RECURSIVE') !== null) return { recursive: true };

  const asIndex = findTopLevelKeyword(sql, anchorIndex, sql.length, 'AS');
  if (asIndex === null) return undefined;
  const bodyStart = skipTrivia(sql, asIndex + 'AS'.length);
  const end = statementTextEnd(sql, bodyStart);
  if (end <= bodyStart) return undefined;

  let bodyEnd = end;
  let dataClause: MaterializedViewDataClause = 'none';
  const withIndex = findLastTopLevelKeyword(sql, bodyStart, end, 'WITH');
  if (withIndex !== null) {
    if (kind === 'MATERIALIZED VIEW') {
      const clause = readDataClause(sql, withIndex, end);
      if (clause !== undefined) {
        bodyEnd = withIndex;
        dataClause = clause;
      }
    } else if (checkOption !== undefined && isCheckOptionClause(sql, withIndex, end)) {
      bodyEnd = withIndex;
    }
  }

  const definition = normalizeSourceText(sql.slice(bodyStart, bodyEnd));
  if (definition === '') return undefined;
  return { definition, dataClause };
}

/** Index just past a statement's text: trailing whitespace and one statement semicolon drop. */
function statementTextEnd(sql: string, floor: number): number {
  let end = sql.length;
  while (end > floor && isWhitespaceCharacter(sql[end - 1]!)) end -= 1;
  if (end > floor && sql[end - 1] === ';') {
    end -= 1;
    while (end > floor && isWhitespaceCharacter(sql[end - 1]!)) end -= 1;
  }
  return end;
}

/** The data clause a materialized view's trailing source states, or `undefined` when none. */
function readDataClause(
  sql: string,
  withIndex: number,
  end: number,
): MaterializedViewDataClause | undefined {
  const after = skipTrivia(sql, withIndex + 'WITH'.length);
  if (isKeywordAt(sql, after, 'NO')) {
    const data = skipTrivia(sql, after + 'NO'.length);
    if (isKeywordAt(sql, data, 'DATA') && isTriviaOnly(sql, data + 'DATA'.length, end)) {
      return 'no-data';
    }
    return undefined;
  }
  if (isKeywordAt(sql, after, 'DATA') && isTriviaOnly(sql, after + 'DATA'.length, end)) {
    return 'data';
  }
  return undefined;
}

/**
 * Whether the trailing top-level `WITH` begins a `WITH [LOCAL|CASCADED] CHECK OPTION` clause.
 * The bare form is accepted and means `CASCADED`; extraction strips it the same way.
 */
function isCheckOptionClause(sql: string, withIndex: number, end: number): boolean {
  const after = skipTrivia(sql, withIndex + 'WITH'.length);
  const level = isKeywordAt(sql, after, 'LOCAL')
    ? 'LOCAL'
    : isKeywordAt(sql, after, 'CASCADED')
      ? 'CASCADED'
      : undefined;
  const check = skipTrivia(sql, level === undefined ? after : after + level.length);
  if (!isKeywordAt(sql, check, 'CHECK')) return false;
  const option = skipTrivia(sql, check + 'CHECK'.length);
  return isKeywordAt(sql, option, 'OPTION') && isTriviaOnly(sql, option + 'OPTION'.length, end);
}

/** Whether only whitespace and comments remain between `from` and `end`. */
function isTriviaOnly(sql: string, from: number, end: number): boolean {
  return skipTrivia(sql, from) >= end;
}

/** Index of the first `keyword` in `[from, to)`, skipping quoted spans and comments, or null. */
function findKeyword(text: string, from: number, to: number, keyword: string): number | null {
  let index = from;
  while (index < to) {
    const character = text[index]!;
    if (character === "'" || character === '"') {
      index = quotedSpanEnd(text, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && text[index + 1] === '-') {
      index = lineCommentEnd(text, index);
      continue;
    }
    if (character === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index);
      continue;
    }
    if (isKeywordAt(text, index, keyword)) return index;
    index += 1;
  }
  return null;
}

/**
 * Index of the first top-level `keyword` in `[from, to)`: one outside parentheses, brackets,
 * quoted spans, dollar-quoted strings, and comments. A view's first such `AS` separates the
 * name (plus options or column list) from the query.
 */
function findTopLevelKeyword(
  text: string,
  from: number,
  to: number,
  keyword: string,
): number | null {
  let index = from;
  let depth = 0;
  while (index < to) {
    const character = text[index]!;
    if (character === "'" || character === '"') {
      index = quotedSpanEnd(text, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && text[index + 1] === '-') {
      index = lineCommentEnd(text, index);
      continue;
    }
    if (character === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index);
      continue;
    }
    if (character === '(' || character === '[') {
      depth += 1;
    } else if (character === ')' || character === ']') {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && isKeywordAt(text, index, keyword)) {
      return index;
    }
    index += 1;
  }
  return null;
}

/** Index of the last top-level `keyword` in `[from, to)`, or null when there is none. */
function findLastTopLevelKeyword(
  text: string,
  from: number,
  to: number,
  keyword: string,
): number | null {
  let index = from;
  let depth = 0;
  let found: number | null = null;
  while (index < to) {
    const character = text[index]!;
    if (character === "'" || character === '"') {
      index = quotedSpanEnd(text, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && text[index + 1] === '-') {
      index = lineCommentEnd(text, index);
      continue;
    }
    if (character === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index);
      continue;
    }
    if (character === '(' || character === '[') {
      depth += 1;
    } else if (character === ')' || character === ']') {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && isKeywordAt(text, index, keyword)) {
      found = index;
    }
    index += 1;
  }
  return found;
}

/**
 * Attaches `ALTER COLUMN … SET DEFAULT` to an imported column — the form pg_dump uses for
 * sequence-backed defaults. `DROP DEFAULT` carries no expression and stays a skip; a different
 * existing default is kept and flagged.
 */
function attachColumnDefault(
  statement: ParsedStatement,
  command: AlterTableCmd,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
  context: AlterTableContext,
): void {
  if (command.def === undefined) {
    diagnostics.push(
      skipStatement(statement, alterTableActionDescription(command.subtype, identity), identity),
    );
    return;
  }

  // Anchor the expression after the keyword: AST locations for type-prefixed literals are -1
  // and operator locations sit inside wrapping parentheses, so neither bounds the written text.
  const startIndex = findSetDefaultExpressionStart(statement.sql, context.defaultSearchFrom);
  if (startIndex === null) {
    diagnostics.push(
      skipStatement(
        statement,
        `DEFAULT without a source location on ${identity}`,
        command.name ?? identity,
      ),
    );
    return;
  }
  context.defaultSearchFrom = startIndex;

  const name = command.name;
  const column =
    name === undefined ? undefined : draft.columns.find((candidate) => candidate.name === name);
  if (name === undefined || column === undefined) {
    const place = name === undefined ? identity : `${identity}.${name}`;
    diagnostics.push(skipStatement(statement, `DEFAULT for unknown column ${place}`, place));
    return;
  }

  const defaultText = extractSourceText(statement.sql, startIndex, []);

  if (column.default !== undefined) {
    if (column.default !== defaultText) {
      diagnostics.push(
        flagAttribute(statement, identity, `conflicting DEFAULT on ${identity}.${name}`),
      );
    }
    return;
  }

  draft.columns = draft.columns.map((candidate) =>
    candidate === column ? { ...candidate, default: defaultText } : candidate,
  );
}

/**
 * Applies one post-data `ALTER COLUMN … SET STORAGE`/`SET COMPRESSION` to its column: the
 * word replaces the column's explicit value, `DEFAULT` clears it (the type's default, the
 * model's absent), and a column or word the model cannot carry is skipped or flagged — never
 * silent.
 */
function applyColumnMethod(
  statement: ParsedStatement,
  command: AlterTableCmd,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const isStorage = command.subtype === 'AT_SetStorage';
  const action = isStorage ? 'SET STORAGE' : 'SET COMPRESSION';
  const name = command.name;
  const column =
    name === undefined ? undefined : draft.columns.find((candidate) => candidate.name === name);
  if (name === undefined || column === undefined) {
    const place = name === undefined ? identity : `${identity}.${name}`;
    diagnostics.push(skipStatement(statement, `${action} for unknown column ${place}`, place));
    return;
  }
  const place = `${identity}.${name}`;

  const value =
    command.def !== undefined && 'String' in command.def ? command.def.String.sval : undefined;
  if (isStorage) {
    const storage = storageWord(value);
    if (storage === undefined) {
      diagnostics.push(flagAttribute(statement, identity, `storage on ${place}`));
      return;
    }
    draft.columns = draft.columns.map((candidate) =>
      candidate === column ? withColumnStorage(candidate, storage ?? undefined) : candidate,
    );
    return;
  }

  const compression = compressionWord(value);
  if (compression === undefined) {
    diagnostics.push(flagAttribute(statement, identity, `compression on ${place}`));
    return;
  }
  draft.columns = draft.columns.map((candidate) =>
    candidate === column ? withColumnCompression(candidate, compression ?? undefined) : candidate,
  );
}

/**
 * The largest statistics target the model carries. PostgreSQL clamps larger values with a
 * WARNING; the model rejects them, so the importer drops the clause and names it instead of
 * building a model a later validation would refuse.
 */
const MAX_STATISTICS_TARGET = 10000;

/**
 * Applies one post-data `ALTER COLUMN … SET STATISTICS` to its column. The parser carries the
 * target in `command.def.Integer.ival` (there is no `num` field); `SET STATISTICS DEFAULT`
 * omits `def` entirely and resets the column's target to absent, as does a negative value
 * (PG's `-1` default). `0` is a stated target and is preserved, never treated as absent. An
 * unknown column or an out-of-range target is reported by name, never silent.
 */
function applyStatisticsTarget(
  statement: ParsedStatement,
  command: AlterTableCmd,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const name = command.name;
  const column =
    name === undefined ? undefined : draft.columns.find((candidate) => candidate.name === name);
  if (name === undefined || column === undefined) {
    const place = name === undefined ? identity : `${identity}.${name}`;
    diagnostics.push(skipStatement(statement, `SET STATISTICS for unknown column ${place}`, place));
    return;
  }
  const place = `${identity}.${name}`;

  if (command.def !== undefined && !('Integer' in command.def)) {
    diagnostics.push(flagAttribute(statement, identity, `SET STATISTICS on ${place}`));
    return;
  }

  // Protobuf drops a zero `ival`, so an empty `Integer` reads as 0. An absent `def` is `DEFAULT`.
  const value =
    command.def !== undefined && 'Integer' in command.def
      ? (command.def.Integer.ival ?? 0)
      : undefined;
  if (value !== undefined && value > MAX_STATISTICS_TARGET) {
    diagnostics.push(
      flagAttribute(
        statement,
        identity,
        `statistics target ${value} on ${place} (outside 0-${MAX_STATISTICS_TARGET})`,
      ),
    );
    return;
  }

  const target = value === undefined || value < 0 ? undefined : value;
  draft.columns = draft.columns.map((candidate) =>
    candidate === column ? withColumnStatisticsTarget(candidate, target) : candidate,
  );
}

/**
 * Appends an `ALTER TABLE … ADD COLUMN` column to the draft, with inline primary key and
 * foreign keys, exactly as a `CREATE TABLE` column (including inline identity).
 */
function attachColumn(
  statement: ParsedStatement,
  element: Node,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  if (!('ColumnDef' in element)) {
    diagnostics.push(
      skipStatement(statement, `ADD COLUMN without a definition on ${identity}`, identity),
    );
    return;
  }
  const translated = translateColumn(
    statement,
    element.ColumnDef,
    clauseBoundaries(element),
    draft,
    diagnostics,
  );
  draft.columns = [...draft.columns, translated.column];
  if (translated.primaryKey !== undefined) {
    attachPrimaryKey(statement, draft, translated.primaryKey, identity, diagnostics);
  }
  for (const foreignKey of translated.foreignKeys) {
    attachForeignKey(draft, foreignKey);
  }
  for (const uniqueConstraint of translated.uniqueConstraints) {
    attachUniqueConstraint(draft, uniqueConstraint);
  }
  for (const checkConstraint of translated.checkConstraints) {
    attachCheckConstraint(draft, checkConstraint);
  }
  for (const exclusionConstraint of translated.exclusionConstraints) {
    attachExclusionConstraint(draft, exclusionConstraint);
  }
}

/**
 * Applies `ALTER TABLE … ALTER COLUMN … ADD GENERATED … AS IDENTITY` to an existing column:
 * the column's type must resolve to an identity data type, and the descriptor replaces any
 * earlier one, implying `NOT NULL`.
 */
function attachIdentity(
  statement: ParsedStatement,
  command: AlterTableCmd,
  constraint: Constraint,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const target = findColumnTarget(statement, command, identity, draft, diagnostics);
  if (target === undefined) return;
  const { place, column } = target;

  const dataType = canonicalIntType(column.type);
  if (dataType === undefined) {
    diagnostics.push(flagIdentityType(statement, identity, place));
    return;
  }
  const identityValue = identityFromConstraint(
    statement,
    constraint,
    dataType,
    draft.schema,
    identity,
    place,
    diagnostics,
  );
  draft.columns = draft.columns.map((candidate) =>
    candidate === column ? { ...candidate, notNull: true, identity: identityValue } : candidate,
  );
}

/**
 * Applies one `ALTER TABLE … ALTER COLUMN … SET …` identity clause list to a modeled identity
 * column, in source order: `generated` flips the mode, and the supported options overwrite the
 * effective values they name. Clauses the model cannot carry are flagged by name, and a column
 * that is not a modeled identity is skipped and named.
 */
function setIdentity(
  statement: ParsedStatement,
  command: AlterTableCmd,
  elements: readonly Node[],
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const target = findColumnTarget(statement, command, identity, draft, diagnostics);
  if (target === undefined) return;
  const { place, column } = target;

  if (column.identity === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `identity change on ${place} (column is not an identity column)`,
        place,
      ),
    );
    return;
  }
  const dataType = canonicalIntType(column.type);
  if (dataType === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `identity change on ${place} (identity column type must be smallint, integer, or bigint)`,
        place,
      ),
    );
    return;
  }

  const input: Mutable<IdentityInput> = { ...column.identity };
  for (const element of elements) {
    if (!('DefElem' in element)) continue;
    const def = element.DefElem;
    if (def.defname === 'generated') {
      const generated = setIdentityGeneration(def.arg);
      if (generated === undefined) {
        flagIdentityOption(statement, identity, 'GENERATED', place, diagnostics);
      } else {
        input.generated = generated;
      }
      continue;
    }
    applyIdentityOption(statement, def, input, draft.schema, identity, place, diagnostics);
  }

  const identityValue = withComment(effectiveIdentity(dataType, input), column.identity.comment);
  draft.columns = draft.columns.map((candidate) =>
    candidate === column ? { ...candidate, identity: identityValue } : candidate,
  );
}

/**
 * Applies `ALTER TABLE … ALTER COLUMN … DROP IDENTITY`: the descriptor goes and `NOT NULL`
 * stays. A column that is not a modeled identity is skipped and named.
 */
function dropIdentity(
  statement: ParsedStatement,
  command: AlterTableCmd,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const target = findColumnTarget(statement, command, identity, draft, diagnostics);
  if (target === undefined) return;
  const { place, column } = target;

  if (column.identity === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `identity change on ${place} (column is not an identity column)`,
        place,
      ),
    );
    return;
  }
  draft.columns = draft.columns.map((candidate) =>
    candidate === column ? withoutIdentity(candidate) : candidate,
  );
}

/**
 * Resolves the column an identity action targets. A missing table column skips the action and
 * names the unknown target, following the `SET DEFAULT` path.
 */
function findColumnTarget(
  statement: ParsedStatement,
  command: AlterTableCmd,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): { readonly place: string; readonly column: Column } | undefined {
  const name = command.name;
  const column =
    name === undefined ? undefined : draft.columns.find((candidate) => candidate.name === name);
  if (column === undefined || name === undefined) {
    const place = name === undefined ? identity : `${identity}.${name}`;
    diagnostics.push(
      skipStatement(statement, `identity change for unknown column ${place}`, place),
    );
    return undefined;
  }
  return { place: `${identity}.${name}`, column };
}

/** A copy of `column` without its identity descriptor. */
function withoutIdentity(column: Column): Column {
  const copy: Mutable<Column> = { ...column };
  delete copy.identity;
  return copy;
}

/**
 * Attaches the table's one primary key. Returns the retained key when the incoming one is
 * deduped or rejected as an additional primary key, `undefined` when it attaches.
 */
function attachPrimaryKey(
  statement: ParsedStatement,
  draft: TableDraft,
  primaryKey: PrimaryKey,
  identity: string,
  diagnostics: PositionedDiagnostic[],
): PrimaryKey | undefined {
  if (draft.primaryKey === undefined) {
    draft.primaryKey = primaryKey;
    return undefined;
  }
  if (samePrimaryKey(draft.primaryKey, primaryKey)) return draft.primaryKey;
  diagnostics.push(flagAttribute(statement, identity, 'additional primary key'));
  return draft.primaryKey;
}

function attachForeignKey(draft: TableDraft, foreignKey: ForeignKey): void {
  if (draft.foreignKeys.some((existing) => sameForeignKey(existing, foreignKey))) return;
  draft.foreignKeys.push(foreignKey);
}

/**
 * Attaches a unique constraint unless an equal one is present. Returns the retained constraint
 * when the incoming one is deduped, `undefined` when it attaches.
 */
function attachUniqueConstraint(
  draft: TableDraft,
  uniqueConstraint: UniqueConstraint,
): UniqueConstraint | undefined {
  const existing = draft.uniqueConstraints.find((candidate) =>
    sameUniqueConstraint(candidate, uniqueConstraint),
  );
  if (existing !== undefined) return existing;
  draft.uniqueConstraints.push(uniqueConstraint);
  return undefined;
}

function attachCheckConstraint(draft: TableDraft, checkConstraint: CheckConstraint): void {
  if (draft.checkConstraints.some((existing) => sameCheckConstraint(existing, checkConstraint))) {
    return;
  }
  draft.checkConstraints.push(checkConstraint);
}

/** Attaches an index to a table or materialized-view draft, deduping by full identity. */
function attachIndex(draft: TableDraft | ViewDraft, index: Index): void {
  // Both drafts hold a mutable `Index[]`; the shared `View` field is declared readonly.
  const indexes = draft.indexes as Index[] | undefined;
  if (indexes === undefined) {
    (draft as ViewDraft).indexes = [index];
    return;
  }
  if (indexes.some((existing) => sameIndex(existing, index))) return;
  indexes.push(index);
}

function primaryKeyFromConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  fallbackColumns: readonly string[],
  identity: string,
  diagnostics: PositionedDiagnostic[],
): PrimaryKey {
  const keys = stringList(constraint.keys);
  const primaryKey: Mutable<PrimaryKey> = { columns: keys.length > 0 ? keys : fallbackColumns };
  if (constraint.conname !== undefined) primaryKey.name = constraint.conname;
  applyConstraintDeferrability(constraint, primaryKey);
  if (constraint.without_overlaps === true) {
    diagnostics.push(
      flagAttribute(statement, identity, `WITHOUT OVERLAPS on ${constraintLabel(constraint)}`),
    );
  }
  flagPrimaryKeyAttributes(statement, constraint, identity, diagnostics);
  return primaryKey;
}

/**
 * Reads the deferrability a constraint node states: `DEFERRABLE` and `INITIALLY DEFERRED`
 * arrive as present-true flags, and `INITIALLY DEFERRED` implies `DEFERRABLE` — the model's
 * normalization. An explicit `NOT DEFERRABLE` is the absent default and never surfaces on the
 * node, so nothing is written for it.
 */
function applyConstraintDeferrability(
  constraint: Constraint,
  target: Mutable<PrimaryKey | UniqueConstraint | ForeignKey>,
): void {
  if (constraint.deferrable === true || constraint.initdeferred === true) {
    target.deferrable = true;
  }
  if (constraint.initdeferred === true) target.initiallyDeferred = true;
}

/**
 * The enforcement a constraint node states, decoded from the parser's single `skip_validation`
 * channel: `NOT VALID` carries `is_enforced: true` beside it, while `NOT ENFORCED` — and the
 * combined `NOT VALID NOT ENFORCED`, which collapses to it — omits `is_enforced`; the
 * serializer never writes a false boolean. Absent when the node states neither.
 */
function constraintEnforcement(constraint: Constraint): ConstraintEnforcement | undefined {
  const flagged = constraint.skip_validation === true || constraint.initially_valid === false;
  if (!flagged) return undefined;
  return constraint.is_enforced === true ? 'not-valid' : 'not-enforced';
}

function foreignKeyFromConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  columns: readonly string[],
  identity: string,
  diagnostics: PositionedDiagnostic[],
): ForeignKey {
  const foreignKey: Mutable<ForeignKey> = {
    columns,
    referencedTable: {
      schema: constraint.pktable?.schemaname ?? 'public',
      name: constraint.pktable?.relname ?? '',
    },
    referencedColumns: stringList(constraint.pk_attrs),
  };
  if (constraint.conname !== undefined) foreignKey.name = constraint.conname;

  const onUpdate = referentialAction(constraint.fk_upd_action);
  if (onUpdate !== undefined) foreignKey.onUpdate = onUpdate;
  const onDelete = referentialAction(constraint.fk_del_action);
  if (onDelete !== undefined) foreignKey.onDelete = onDelete;

  const label = constraint.conname === undefined ? `on ${identity}` : constraint.conname;
  const flag = (description: string): void => {
    diagnostics.push(flagAttribute(statement, identity, `${description} on foreign key ${label}`));
  };

  if (constraint.fk_matchtype === 'f' || constraint.fk_matchtype === 'p') {
    flag(`MATCH ${constraint.fk_matchtype === 'f' ? 'FULL' : 'PARTIAL'}`);
  }
  if ((constraint.fk_del_set_cols ?? []).length > 0) flag('column list');
  if (constraint.fk_with_period === true || constraint.pk_with_period === true) flag('PERIOD');

  const enforcement = constraintEnforcement(constraint);
  if (enforcement !== undefined) foreignKey.enforcement = enforcement;
  applyConstraintDeferrability(constraint, foreignKey);

  return foreignKey;
}

function uniqueConstraintFromConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  fallbackColumns: readonly string[],
  identity: string,
  diagnostics: PositionedDiagnostic[],
): UniqueConstraint {
  const keys = stringList(constraint.keys);
  const uniqueConstraint: Mutable<UniqueConstraint> = {
    columns: keys.length > 0 ? keys : fallbackColumns,
  };
  if (constraint.conname !== undefined) uniqueConstraint.name = constraint.conname;
  applyConstraintDeferrability(constraint, uniqueConstraint);
  flagUniqueConstraintAttributes(statement, constraint, identity, diagnostics);
  return uniqueConstraint;
}

/**
 * The check constraint a `CHECK` clause states: its name when written and the expression text
 * between the parentheses after `CHECK`, whitespace-normalized like a type or DEFAULT. A
 * constraint whose source gives no usable location cannot be modeled; it is flagged and
 * skipped whole.
 */
function checkConstraintFromConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  diagnostics: PositionedDiagnostic[],
): CheckConstraint | undefined {
  const expression = checkExpressionText(statement, constraint);
  if (expression === undefined) {
    diagnostics.push(
      flagAttribute(statement, identity, `check expression on ${constraintLabel(constraint)}`),
    );
    return undefined;
  }
  const checkConstraint: Mutable<CheckConstraint> = { expression };
  if (constraint.conname !== undefined) checkConstraint.name = constraint.conname;
  const enforcement = constraintEnforcement(constraint);
  if (enforcement !== undefined) checkConstraint.enforcement = enforcement;
  flagCheckConstraintAttributes(statement, constraint, identity, diagnostics);
  return checkConstraint;
}

/**
 * The text between the parentheses after a constraint's `CHECK` keyword, whitespace-normalized
 * and without the outer parentheses, so rendering `CHECK (<expression>)` round-trips. The
 * constraint's location is the `CHECK` keyword for an inline constraint and the `CONSTRAINT`
 * keyword for an `ALTER TABLE … ADD CONSTRAINT`, so the scan starts there and finds the
 * keyword by name, skipping quoted spans and comments.
 */
function checkExpressionText(
  statement: ParsedStatement,
  constraint: Constraint,
): string | undefined {
  const location = constraint.location;
  if (location === undefined || location < 0) return undefined;
  const start = findCheckExpressionStart(statement.sql, byteOffsetToUtf16(statement.sql, location));
  if (start === null) return undefined;
  return extractSourceText(statement.sql, start, []);
}

/**
 * The canonical shape an `EXCLUDE USING <method> (<elements>) [WHERE …]` declaration carries:
 * opaque whitespace-normalized element text, the access method only when it is not PostgreSQL's
 * `gist` default, and the `WHERE` clause only when the declaration states one.
 */
export interface ExclusionDefinition {
  readonly elements: string;
  readonly accessMethod?: string;
  readonly where?: string;
}

/**
 * Slices an exclusion declaration from source text starting at or before its `EXCLUDE` keyword.
 * The dump and catalog paths share this reader so both normalize identically with
 * `normalizeSourceText`; no AST deparser is involved. `undefined` means the text could not be cut
 * unambiguously, and callers fail closed with a skip rather than storing an invented shape.
 */
export function parseExclusionDefinition(
  sql: string,
  from: number,
): ExclusionDefinition | undefined {
  const exclude = findKeywordFrom(sql, from, 'EXCLUDE');
  if (exclude === null) return undefined;
  const using = findKeywordFrom(sql, exclude + 'EXCLUDE'.length, 'USING');
  if (using === null) return undefined;
  const methodStart = skipTrivia(sql, using + 'USING'.length);
  const method = readBareIdentifier(sql, methodStart);
  if (method === undefined) return undefined;
  const open = skipTrivia(sql, method.end);
  if (sql[open] !== '(') return undefined;
  const close = matchingParen(sql, open);
  if (close === null) return undefined;
  const elements = normalizeSourceText(sql.slice(open + 1, close));
  if (elements === '') return undefined;

  let where: string | undefined;
  const after = skipTrivia(sql, close + 1);
  if (isKeywordAt(sql, after, 'WHERE')) {
    // PostgreSQL requires the predicate in parentheses, so the matching `)` is the boundary:
    // keywords such as NOT are ordinary predicate operators, and an inline declaration's next
    // table element must never be read into the clause.
    const start = skipTrivia(sql, after + 'WHERE'.length);
    if (sql[start] !== '(') return undefined;
    const closeWhere = matchingParen(sql, start);
    if (closeWhere === null) return undefined;
    where = normalizeSourceText(sql.slice(start, closeWhere + 1));
    if (where === '') return undefined;
  }

  return {
    elements,
    ...(method.value.toLowerCase() === 'gist' ? {} : { accessMethod: method.value }),
    ...(where === undefined ? {} : { where }),
  };
}

/** The first `keyword` at or after `from`, outside quoted spans and comments. */
function findKeywordFrom(sql: string, from: number, keyword: string): number | null {
  for (let index = from; index < sql.length; index += 1) {
    if (isKeywordAt(sql, index, keyword)) return index;
    const skipped = skipLexicalSpan(sql, index);
    if (skipped !== undefined && skipped > index) index = skipped - 1;
  }
  return null;
}

/** A bare identifier at `start`, unquoted, with the index just past it. */
function readBareIdentifier(
  sql: string,
  start: number,
): { readonly value: string; readonly end: number } | undefined {
  const first = sql[start];
  if (first === undefined || !IDENTIFIER_CHARACTER.test(first)) return undefined;
  let end = start + 1;
  while (end < sql.length && IDENTIFIER_CHARACTER.test(sql[end]!)) end += 1;
  return { value: sql.slice(start, end), end };
}

/** The index of the `)` matching `open`, skipping quoted spans and comments, or `null`. */
function matchingParen(sql: string, open: number): number | null {
  let depth = 0;
  for (let index = open; index < sql.length; index += 1) {
    const skipped = skipLexicalSpan(sql, index);
    if (skipped !== undefined && skipped > index) {
      index = skipped - 1;
      continue;
    }
    if (sql[index] === '(') depth += 1;
    else if (sql[index] === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return null;
}

/**
 * Models one `EXCLUDE` declaration. Element text comes from the canonical slicer above, and a
 * generated name is stripped back to unnamed with the `_excl` mirror so a dump round-trips an
 * unnamed declaration. An uncuttable declaration is skipped whole.
 */
function exclusionConstraintFromConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  draft: TableDraft,
  place: string,
  diagnostics: PositionedDiagnostic[],
): ExclusionConstraint | undefined {
  const location = constraint.location;
  const definition =
    location === undefined || location < 0
      ? undefined
      : parseExclusionDefinition(statement.sql, byteOffsetToUtf16(statement.sql, location));
  if (definition === undefined) {
    diagnostics.push(skipStatement(statement, `${constraintLabel(constraint)} on ${place}`, place));
    return undefined;
  }

  const identity: TableIdentity = { schema: draft.schema, name: draft.name };
  const exclusionConstraint: Mutable<ExclusionConstraint> = { elements: definition.elements };
  if (
    constraint.conname !== undefined &&
    constraint.conname !== synthesizedExclusionConstraintName(identity, exclusionConstraint)
  ) {
    exclusionConstraint.name = constraint.conname;
  }
  if (definition.accessMethod !== undefined)
    exclusionConstraint.accessMethod = definition.accessMethod;
  if (definition.where !== undefined) exclusionConstraint.where = definition.where;
  if (constraint.deferrable === true) exclusionConstraint.deferrable = true;
  if (constraint.initdeferred === true) exclusionConstraint.initiallyDeferred = true;
  return exclusionConstraint;
}

/** Pushes a modeled exclusion constraint onto its table draft. */
function attachExclusionConstraint(
  draft: TableDraft,
  exclusionConstraint: ExclusionConstraint,
): void {
  draft.exclusionConstraints.push(exclusionConstraint);
}

/** Index just past the `(` after the first `CHECK` keyword at or after `from`, or `null`. */
function findCheckExpressionStart(sql: string, from: number): number | null {
  let index = from;
  while (index < sql.length) {
    const character = sql[index]!;

    if (character === "'" || character === '"') {
      index = quotedSpanEnd(sql, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(sql, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && sql[index + 1] === '-') {
      index = lineCommentEnd(sql, index);
      continue;
    }
    if (character === '/' && sql[index + 1] === '*') {
      index = blockCommentEnd(sql, index);
      continue;
    }
    if (isKeywordAt(sql, index, 'CHECK')) {
      const open = skipTrivia(sql, index + 'CHECK'.length);
      return sql[open] === '(' ? open + 1 : null;
    }
    index += 1;
  }
  return null;
}

/**
 * Flags every attribute of a unique constraint that the model cannot carry, following the
 * foreign-key precedent: the constraint still imports with its representable identity, and
 * each dropped attribute is named. Deferrability is read into the model, so it is absent here;
 * `NOT VALID`/`NOT ENFORCED` cannot appear on a unique constraint (the server rejects them),
 * so the enforcement flag is defensive only.
 */
function flagUniqueConstraintAttributes(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  diagnostics: PositionedDiagnostic[],
): void {
  const flag = (description: string): void => {
    diagnostics.push(
      flagAttribute(statement, identity, `${description} on ${constraintLabel(constraint)}`),
    );
  };
  if (constraint.nulls_not_distinct === true) flag('NULLS NOT DISTINCT');
  if ((constraint.including ?? []).length > 0) flag('INCLUDE');
  if (constraint.without_overlaps === true) flag('WITHOUT OVERLAPS');
  if (constraint.is_no_inherit === true) flag('NO INHERIT');
  if (constraint.skip_validation === true || constraint.initially_valid === false) {
    flag('NOT VALID');
  }
}

/**
 * Flags every attribute of a primary key that the model cannot carry, mirroring
 * `flagUniqueConstraintAttributes`: the key still imports with its representable identity, and
 * each dropped attribute is named. Deferrability is read into the model, so it is absent here;
 * `NO INHERIT` and `NOT VALID` cannot appear on a primary key (the server rejects them), so
 * those flags are defensive only.
 */
function flagPrimaryKeyAttributes(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  diagnostics: PositionedDiagnostic[],
): void {
  const flag = (description: string): void => {
    diagnostics.push(
      flagAttribute(statement, identity, `${description} on ${constraintLabel(constraint)}`),
    );
  };
  if ((constraint.including ?? []).length > 0) flag('INCLUDE');
  if (constraint.is_no_inherit === true) flag('NO INHERIT');
  if (constraint.skip_validation === true || constraint.initially_valid === false) {
    flag('NOT VALID');
  }
}

/**
 * Flags every attribute of a check constraint that the model cannot carry: `NO INHERIT`, and
 * deferrability, which the server rejects on a check constraint — only a misplaced inline
 * attribute node could carry it here, so the flag is defensive. Enforcement is read into the
 * model and never flagged.
 */
function flagCheckConstraintAttributes(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  diagnostics: PositionedDiagnostic[],
): void {
  const flag = (description: string): void => {
    diagnostics.push(
      flagAttribute(statement, identity, `${description} on ${constraintLabel(constraint)}`),
    );
  };
  if (constraint.is_no_inherit === true) flag('NO INHERIT');
  if (constraint.deferrable === true || constraint.initdeferred === true) flag('deferrability');
}

/**
 * Flags the one fact a consumed index cannot hand to the constraint it becomes: a constraint
 * carries no `CONCURRENTLY` apply metadata. The index's own comment is likewise unplaceable and
 * is flagged separately by `flagConsumedIndexComment`.
 */
function flagConsumedIndexConcurrently(
  statement: ParsedStatement,
  index: Index,
  constraint: Constraint,
  identity: string,
  diagnostics: PositionedDiagnostic[],
): void {
  if (index.concurrently !== true || index.name === undefined) return;
  diagnostics.push(
    flagAttribute(
      statement,
      identity,
      `CONCURRENTLY on ${constraintLabel(constraint)} (index ${index.name}; a constraint cannot carry it)`,
    ),
  );
}

/**
 * Flags a consumed index's comment: the model carries no slot for a constraint-backed index's own
 * description, and the comment is never copied onto the constraint. The caller names the object
 * the server keeps after the statement — the built constraint's name when it applies (PostgreSQL
 * renames the consumed index to it), the source index name when the statement is deduplicated or
 * rejected and no rename happens.
 */
function flagConsumedIndexComment(
  statement: ParsedStatement,
  schema: string,
  objectName: string,
  comment: string | undefined,
  diagnostics: PositionedDiagnostic[],
): void {
  if (comment === undefined) return;
  diagnostics.push(
    flagAttribute(statement, tableIdentityName({ schema, name: objectName }), 'comment'),
  );
}

/**
 * Whether a consumed index carries an expression key, a partial `WHERE`, or an `INCLUDE` list:
 * none can back a modeled primary key or unique constraint, so the whole constraint skips.
 */
function indexCannotBackConstraint(index: Index): boolean {
  return (
    index.columns.some((element) => typeof element !== 'string') ||
    index.include !== undefined ||
    index.where !== undefined
  );
}

/**
 * Attaches an `ADD CONSTRAINT … UNIQUE`: a plain key list attaches directly, while a
 * constraint stated `USING INDEX` consumes the named standalone index when it is a plain
 * column-list unique index; otherwise the whole constraint is skipped and named. The consumed
 * index's comment is dropped and flagged (the model has no slot for it), its `CONCURRENTLY`
 * apply metadata is flagged because the constraint cannot carry it, and a dedupe flags the
 * comment against the source index name it keeps.
 */
function attachAlteredUniqueConstraint(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const indexname = constraint.indexname;
  if (indexname === undefined) {
    attachUniqueConstraint(
      draft,
      uniqueConstraintFromConstraint(statement, constraint, [], identity, diagnostics),
    );
    return;
  }

  const position = draft.indexes.findIndex((index) => index.name === indexname && index.unique);
  const index = position === -1 ? undefined : draft.indexes[position]!;
  if (index === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `${constraintLabel(constraint)} on ${identity} (USING INDEX ${indexname})`,
        identity,
      ),
    );
    return;
  }
  if (indexCannotBackConstraint(index)) {
    diagnostics.push(
      skipStatement(
        statement,
        `USING INDEX ${indexname} (expression, partial, or INCLUDE index cannot back a constraint)`,
        identity,
      ),
    );
    return;
  }

  const comment = index.comment;
  draft.indexes.splice(position, 1);
  const uniqueConstraint: Mutable<UniqueConstraint> = {
    columns: index.columns.filter((element): element is string => typeof element === 'string'),
  };
  const name = constraint.conname ?? index.name;
  if (name !== undefined) uniqueConstraint.name = name;
  applyConstraintDeferrability(constraint, uniqueConstraint);
  flagUniqueConstraintAttributes(statement, constraint, identity, diagnostics);
  flagConsumedIndexConcurrently(statement, index, constraint, identity, diagnostics);
  const retained = attachUniqueConstraint(draft, uniqueConstraint);
  // An applied consumption renames the index to the constraint's name; a deduplicated statement
  // never applies, so the source index keeps the name it had.
  flagConsumedIndexComment(
    statement,
    draft.schema,
    retained === undefined ? (name ?? indexname) : indexname,
    comment,
    diagnostics,
  );
}

/**
 * Attaches an `ADD CONSTRAINT … PRIMARY KEY`: a plain key list attaches directly through
 * `primaryKeyFromConstraint` — which owns the primary-key attribute flags — while a constraint
 * stated `USING INDEX` consumes the named standalone index when it is a plain column-list
 * unique index; otherwise the whole constraint is skipped and named. The consumed index's
 * comment is dropped and flagged (the model has no slot for it), its `CONCURRENTLY` apply
 * metadata is flagged because the constraint cannot carry it, and a rejection flags the comment
 * against the source index name it keeps.
 */
function attachAlteredPrimaryKey(
  statement: ParsedStatement,
  constraint: Constraint,
  identity: string,
  draft: TableDraft,
  diagnostics: PositionedDiagnostic[],
): void {
  const indexname = constraint.indexname;
  if (indexname === undefined) {
    attachPrimaryKey(
      statement,
      draft,
      primaryKeyFromConstraint(statement, constraint, [], identity, diagnostics),
      identity,
      diagnostics,
    );
    return;
  }

  const position = draft.indexes.findIndex((index) => index.name === indexname && index.unique);
  const index = position === -1 ? undefined : draft.indexes[position]!;
  if (index === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `${constraintLabel(constraint)} on ${identity} (USING INDEX ${indexname})`,
        identity,
      ),
    );
    return;
  }
  if (indexCannotBackConstraint(index)) {
    diagnostics.push(
      skipStatement(
        statement,
        `USING INDEX ${indexname} (expression, partial, or INCLUDE index cannot back a constraint)`,
        identity,
      ),
    );
    return;
  }

  const comment = index.comment;
  draft.indexes.splice(position, 1);
  const primaryKey: Mutable<PrimaryKey> = {
    columns: index.columns.filter((element): element is string => typeof element === 'string'),
  };
  const name = constraint.conname ?? index.name;
  if (name !== undefined) primaryKey.name = name;
  applyConstraintDeferrability(constraint, primaryKey);
  flagPrimaryKeyAttributes(statement, constraint, identity, diagnostics);
  flagConsumedIndexConcurrently(statement, index, constraint, identity, diagnostics);
  const retained = attachPrimaryKey(statement, draft, primaryKey, identity, diagnostics);
  // An applied consumption renames the index to the key's name; a rejection never applies, so the
  // source index keeps the name it had. The rejection flag above stays first.
  flagConsumedIndexComment(
    statement,
    draft.schema,
    retained === undefined ? (name ?? indexname) : indexname,
    comment,
    diagnostics,
  );
}

/**
 * Maps PostgreSQL's single-letter action codes; `NO ACTION` (the default) is absent. Shared
 * with the live-catalog mapper; exported for `catalog.ts`, deliberately not re-exported from
 * `index.ts`.
 */
export function referentialAction(code: string | undefined): ReferentialAction | undefined {
  switch (code) {
    case 'r':
      return 'RESTRICT';
    case 'c':
      return 'CASCADE';
    case 'n':
      return 'SET NULL';
    case 'd':
      return 'SET DEFAULT';
    case undefined:
    default:
      return undefined;
  }
}

// ---- Programmable objects: functions, procedures, triggers, and rules ----

/** The `\u0000`-joined key of a routine: schema, name, then each canonical input type. */
function routineKey(schema: string, name: string, args: readonly string[]): string {
  return [schema, name, ...args].join('\u0000');
}

/** The `\u0000`-joined key of a trigger or rule draft (and its recorded statement position). */
function programmableDraftKey(
  family: 'trigger' | 'rule',
  table: TableIdentity,
  name: string,
): string {
  return `${family}\u0000${table.schema}\u0000${table.name}\u0000${name}`;
}

/** A routine named by an `ObjectWithArgs`: schema, name, and canonical input types when given. */
interface RoutineReference {
  readonly schema: string;
  readonly name: string;
  /** Canonical input-argument types, or absent when the source left the list unspecified. */
  readonly args?: readonly string[];
}

/**
 * The canonical input-argument type string of one `TypeName`: its parser names joined by `.`,
 * with type modifiers discarded (PostgreSQL discards them for routine arguments), `%TYPE` kept,
 * and a single `[]` for any array bounds (PostgreSQL stores one array dimension regardless).
 * A dump runs with an empty search_path, so a bare single name is a pg_catalog builtin: the
 * parser leaves `text` unqualified while `integer` already expands to `pg_catalog.int4`.
 */
function canonicalArgumentType(type: TypeName): string {
  const names = stringList(type.names);
  if (names.length === 0) return '';
  const qualified = names.length === 1 ? `pg_catalog.${names[0]}` : names.join('.');
  const percent = type.pct_type === true ? '%TYPE' : '';
  const array = (type.arrayBounds ?? []).length > 0 ? '[]' : '';
  return `${qualified}${percent}${array}`;
}

/** The canonical input-argument types of an `ObjectWithArgs`' written argument list. */
function canonicalObjectArgs(object: ObjectWithArgs): readonly string[] {
  return (object.objargs ?? []).flatMap((node) =>
    'TypeName' in node ? [canonicalArgumentType(node.TypeName)] : [],
  );
}

/** The routine an `ObjectWithArgs` names, keeping an unspecified argument list unspecified. */
function routineReference(object: ObjectWithArgs): RoutineReference {
  const names = stringList(object.objname);
  const schema = names.length >= 2 ? names[names.length - 2]! : 'public';
  const name = names.at(-1) ?? '';
  if (object.args_unspecified === true) return { schema, name };
  return { schema, name, args: canonicalObjectArgs(object) };
}

/** The routines a reference names: the exact identity, or every overload of an unstated list. */
function matchingRoutines(
  routines: ReadonlyMap<string, RoutineDraft>,
  reference: RoutineReference,
): RoutineDraft[] {
  if (reference.args !== undefined) {
    const found = routines.get(routineKey(reference.schema, reference.name, reference.args));
    return found === undefined ? [] : [found];
  }
  return [...routines.values()].filter(
    (routine) => routine.schema === reference.schema && routine.name === reference.name,
  );
}

/** A reference's canonical spelling: `schema.name(arg, …)`, arguments only when stated. */
function routineReferenceSignature(reference: RoutineReference): string {
  const base = `${reference.schema}.${reference.name}`;
  return reference.args === undefined ? base : `${base}(${reference.args.join(', ')})`;
}

/** A routine's canonical signature spelling, shared by DROP, COMMENT, and refusal diagnostics. */
function routineSignature(routine: Routine): string {
  return `${routine.schema}.${routine.name}(${routine.args.join(', ')})`;
}

/** Whether an object type names routines (`FUNCTION`, `PROCEDURE`, or the `ROUTINE` synonym). */
function isRoutineObjectType(type: string | undefined): boolean {
  return type === 'OBJECT_FUNCTION' || type === 'OBJECT_PROCEDURE' || type === 'OBJECT_ROUTINE';
}

/** The SQL word an object type names, for readable skip descriptions. */
function routineObjectWord(type: string | undefined): string {
  switch (type) {
    case 'OBJECT_PROCEDURE':
      return 'PROCEDURE';
    case 'OBJECT_ROUTINE':
      return 'ROUTINE';
    case undefined:
    default:
      return 'FUNCTION';
  }
}

/**
 * Records one refused source form on a routine, trigger, or rule draft and flags it with the
 * same detail. The draft keeps the refusal so a plan cannot render a partial object silently.
 */
function refuseProgrammableForm(
  draft: { unsupportedForms?: readonly ProgrammableUnsupportedForm[] },
  identity: string,
  form: string,
  detail: string,
  position: SourcePosition,
  diagnostics: PositionedDiagnostic[],
): void {
  draft.unsupportedForms = [...(draft.unsupportedForms ?? []), { form, detail, position }];
  diagnostics.push({
    offset: position.offset,
    diagnostic: {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: identity,
      message: detail,
      position,
    },
  });
}

/** The model parameter mode a parser `FunctionParameterMode` states. */
function routineParameterMode(mode: string | undefined): RoutineArgument['mode'] {
  switch (mode) {
    case 'FUNC_PARAM_OUT':
      return 'out';
    case 'FUNC_PARAM_INOUT':
      return 'inout';
    case 'FUNC_PARAM_VARIADIC':
      return 'variadic';
    case 'FUNC_PARAM_TABLE':
      return 'table';
    case 'FUNC_PARAM_IN':
    case 'FUNC_PARAM_DEFAULT':
    case undefined:
    default:
      return 'in';
  }
}

/** A `DefElem`'s string argument. */
function defString(option: DefElem): string | undefined {
  const arg = option.arg;
  return arg !== undefined && 'String' in arg ? arg.String.sval : undefined;
}

/** A `DefElem`'s boolean argument. */
function defBoolean(option: DefElem): boolean | undefined {
  const arg = option.arg;
  return arg !== undefined && 'Boolean' in arg ? arg.Boolean.boolval === true : undefined;
}

/** A `DefElem`'s numeric argument. */
function defNumber(option: DefElem): number | undefined {
  const arg = option.arg;
  if (arg === undefined) return undefined;
  if ('Integer' in arg) return Number(arg.Integer.ival ?? 0);
  if ('Float' in arg && arg.Float.fval !== undefined && arg.Float.fval !== '') {
    return Number(arg.Float.fval);
  }
  return undefined;
}

/** The limit of one parameter's written type: the next parameter, the return type, or options. */
function routineParameterLimit(
  sql: string,
  create: CreateFunctionStmt,
  options: readonly DefElem[],
  index: number,
  from: number,
  end: number,
): number {
  const candidates: number[] = [];
  const next = create.parameters?.[index + 1];
  if (next !== undefined && 'FunctionParameter' in next) {
    const location = next.FunctionParameter.location;
    if (location !== undefined && location >= 0) candidates.push(byteOffsetToUtf16(sql, location));
  }
  // `RETURNS TABLE (…)` puts the return type before the parameters, so only a later location
  // can bound this parameter.
  if (create.returnType?.location !== undefined && create.returnType.location >= 0) {
    candidates.push(byteOffsetToUtf16(sql, create.returnType.location));
  }
  for (const option of options) {
    if (option.location !== undefined && option.location >= 0) {
      candidates.push(byteOffsetToUtf16(sql, option.location));
    }
  }
  const later = candidates.filter((candidate) => candidate > from);
  return later.length === 0 ? end : Math.min(...later);
}

/** The written type text in `[from, limit)`, cut at the argument's DEFAULT/`=` or terminator. */
function sliceWrittenType(sql: string, from: number, limit: number): string {
  let index = from;
  let depth = 0;
  while (index < limit) {
    const character = sql[index]!;
    if (character === "'" || character === '"') {
      index = quotedSpanEnd(sql, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(sql, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && sql[index + 1] === '-') {
      index = lineCommentEnd(sql, index);
      continue;
    }
    if (character === '/' && sql[index + 1] === '*') {
      index = blockCommentEnd(sql, index);
      continue;
    }
    if (character === '(' || character === '[') {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === ')' || character === ']') {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0 && (character === ',' || character === '=')) break;
    if (depth === 0 && isKeywordAt(sql, index, 'DEFAULT')) break;
    index += 1;
  }
  return normalizeSourceText(sql.slice(from, index));
}

/**
 * One parameter's DEFAULT expression as written: the text after its top-level `DEFAULT`/`=`
 * up to the argument-list terminator, whitespace-normalized. The AST's expression locations
 * can point inside an expression (an `A_Expr` points at its operator), so the written clause
 * is the only faithful source.
 */
function parameterDefaultText(
  statement: ParsedStatement,
  parameter: FunctionParameter,
  limit: number,
): string | undefined {
  const sql = statement.sql;
  const location = parameter.location;
  if (location === undefined || location < 0) {
    return parameter.defexpr === undefined ? undefined : constantText(parameter.defexpr);
  }
  let index = byteOffsetToUtf16(sql, location);
  let depth = 0;
  while (index < limit) {
    const character = sql[index]!;
    if (character === "'" || character === '"') {
      index = quotedSpanEnd(sql, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(sql, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && sql[index + 1] === '-') {
      index = lineCommentEnd(sql, index);
      continue;
    }
    if (character === '/' && sql[index + 1] === '*') {
      index = blockCommentEnd(sql, index);
      continue;
    }
    if (character === '(' || character === '[') {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === ')' || character === ']') {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0 && character === '=') {
      index += 1;
      break;
    }
    if (depth === 0 && isKeywordAt(sql, index, 'DEFAULT')) {
      index += 'DEFAULT'.length;
      break;
    }
    index += 1;
  }
  const from = skipTrivia(sql, index);
  const to = terminatorIndex(sql, from);
  const text = normalizeSourceText(sql.slice(from, to));
  return text === '' ? undefined : text;
}

/**
 * The `RETURNS` type as written, from its location to the first option (or sql_body), with
 * `SETOF ` restored from the AST: the type's location points at the type name, not the keyword.
 * A `RETURNS TABLE (…)` is `setof` too, but its written text already starts at `TABLE (`.
 */
function readRoutineReturnType(
  sql: string,
  create: CreateFunctionStmt,
  options: readonly DefElem[],
  end: number,
  hasTableParameters: boolean,
): string | undefined {
  const type = create.returnType;
  if (type === undefined) return undefined;
  let text: string;
  if (type.location === undefined || type.location < 0) {
    text = typeNameText(type);
  } else {
    const from = byteOffsetToUtf16(sql, type.location);
    let limit = end;
    for (const option of options) {
      if (option.location === undefined || option.location < 0) continue;
      limit = Math.min(limit, byteOffsetToUtf16(sql, option.location));
    }
    if (create.sql_body !== undefined) {
      for (const keyword of ['RETURN', 'BEGIN']) {
        const found = findTopLevelKeyword(sql, from, limit, keyword);
        if (found !== null) limit = found;
      }
    }
    text = normalizeSourceText(sql.slice(from, limit));
    if (text === '') text = typeNameText(type);
  }
  if (
    type.setof === true &&
    !hasTableParameters &&
    !text.startsWith('SETOF ') &&
    !text.startsWith('TABLE (')
  ) {
    return `SETOF ${text}`;
  }
  return text;
}

/**
 * The `AS` payload as written: source text after `AS` up to the next option or the statement
 * end, whitespace-normalized but with every quoted or dollar-quoted span kept verbatim, so the
 * body is the complete operand (`$$…$$` or `'body'` or `'obj', 'sym'`) and render can emit it
 * as-is. Falls back to the AST's string list when the source location is missing.
 */
function readAsBody(
  statement: ParsedStatement,
  asOption: DefElem,
  options: readonly DefElem[],
  end: number,
): string | undefined {
  const sql = statement.sql;
  const location = asOption.location;
  if (location === undefined || location < 0) {
    return asOption.arg !== undefined && 'List' in asOption.arg
      ? stringList(asOption.arg.List.items).join(', ')
      : undefined;
  }
  const from = skipTrivia(sql, byteOffsetToUtf16(sql, location) + 'AS'.length);
  let limit = end;
  for (const option of options) {
    if (option === asOption || option.location === undefined || option.location < 0) continue;
    const at = byteOffsetToUtf16(sql, option.location);
    if (at >= from) limit = Math.min(limit, at);
  }
  return normalizeSourceText(sql.slice(from, limit));
}

/** The bare text of one `SET` argument, matching what `proconfig` stores. */
function settingArgText(node: Node): string | undefined {
  if ('A_Const' in node) {
    const constant = node.A_Const;
    if (constant.sval !== undefined) return constant.sval.sval ?? '';
    if (constant.ival !== undefined) return BigInt(constant.ival.ival ?? 0).toString();
    if (constant.fval !== undefined) return constant.fval.fval;
    if (constant.boolval !== undefined) return constant.boolval.boolval === true ? 'true' : 'false';
    if (constant.isnull === true) return 'NULL';
    return undefined;
  }
  if ('String' in node) return node.String.sval;
  if ('Integer' in node) return BigInt(node.Integer.ival ?? 0).toString();
  if ('Float' in node) return node.Float.fval;
  return undefined;
}

/** One `SET` option's parameter name and value text; `undefined` when it cannot be read. */
function readSetOption(
  option: DefElem,
): { readonly name: string; readonly value: string } | undefined {
  const arg = option.arg;
  if (arg === undefined || !('VariableSetStmt' in arg)) return undefined;
  const set = arg.VariableSetStmt;
  const name = set.name;
  if (name === undefined || name === '') return undefined;
  if (set.kind === 'VAR_SET_DEFAULT') return { name, value: 'DEFAULT' };
  if (set.kind !== 'VAR_SET_VALUE') return undefined;
  const parts: string[] = [];
  for (const item of set.args ?? []) {
    const text = settingArgText(item);
    if (text === undefined) return undefined;
    parts.push(text);
  }
  return { name, value: parts.join(', ') };
}

/** Folds normalized option defaults away and canonicalizes the SET map's keys. */
function normalizeRoutineDefaults(routine: RoutineDraft): void {
  const defaultCost = routine.language === 'c' || routine.language === 'internal' ? 1 : 100;
  if (routine.cost === defaultCost) delete routine.cost;
  if (routine.rows === 1000) delete routine.rows;
  if (routine.set !== undefined) {
    routine.set = Object.fromEntries(
      Object.entries(routine.set).sort(([left], [right]) => compareStrings(left, right)),
    );
  }
}

/**
 * The OR REPLACE restrictions the importer can see: input renames and multiple OUT names,
 * decided by core's one shared parameter-replaceability rule so the plan refuses identically.
 */
function routineReplaceRefusal(
  existing: Routine,
  incoming: Routine,
): { readonly form: string; readonly detail: string } | undefined {
  const identity = routineSignature(incoming);
  const kind = incoming.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
  const inputs = (routine: Routine): RoutineArgument[] =>
    (routine.parameters ?? []).filter(
      (parameter) =>
        parameter.mode === 'in' || parameter.mode === 'inout' || parameter.mode === 'variadic',
    );
  const blocker = routineParameterReplaceBlocker(
    existing.parameters ?? [],
    incoming.parameters ?? [],
  );
  if (blocker === 'input-rename') {
    const oldInputs = inputs(existing);
    const newInputs = inputs(incoming);
    for (let index = 0; index < Math.min(oldInputs.length, newInputs.length); index += 1) {
      const oldName = oldInputs[index]?.name;
      const newName = newInputs[index]?.name;
      if (oldName !== undefined && oldName !== newName) {
        return {
          form: 'argument-rename',
          detail: `CREATE OR REPLACE ${kind} ${identity} cannot rename input argument "${oldName}" to "${newName ?? '(unnamed)'}"; the routine is marked unsupported`,
        };
      }
    }
  }
  if (blocker === 'out-name') {
    return {
      form: 'out-name-change',
      detail: `CREATE OR REPLACE ${kind} ${identity} cannot change OUT parameter names; the routine is marked unsupported`,
    };
  }
  return undefined;
}

/**
 * `CREATE [OR REPLACE] FUNCTION/PROCEDURE` → a `Routine`. Parameters keep the written type and
 * DEFAULT text; identity takes the parser's canonical input types. The option surface is
 * enumerated and normalized; every other `DefElem`, and the SQL-standard body, is refused by
 * name onto the routine instead of being dropped.
 */
function translateCreateRoutine(
  statement: ParsedStatement,
  create: CreateFunctionStmt,
  programmable: ProgrammableDrafts,
  diagnostics: PositionedDiagnostic[],
): void {
  const sql = statement.sql;
  const end = statementTextEnd(sql, 0);
  const names = stringList(create.funcname);
  const schema = names.length >= 2 ? names[names.length - 2]! : 'public';
  const name = names.at(-1) ?? '';
  const kind: Routine['kind'] = create.is_procedure === true ? 'procedure' : 'function';
  const optionNodes = (create.options ?? []).flatMap((node) =>
    'DefElem' in node ? [node.DefElem] : [],
  );

  const parameters: RoutineArgument[] = [];
  const args: string[] = [];
  const unreadableDefaults: string[] = [];
  for (const [index, node] of (create.parameters ?? []).entries()) {
    if (!('FunctionParameter' in node)) continue;
    const parameter = node.FunctionParameter;
    const mode = routineParameterMode(parameter.mode);
    const type = parameter.argType;
    const typeFrom =
      type?.location !== undefined && type.location >= 0
        ? byteOffsetToUtf16(sql, type.location)
        : undefined;
    const limit =
      typeFrom === undefined
        ? end
        : routineParameterLimit(sql, create, optionNodes, index, typeFrom, end);
    const typeText =
      type === undefined
        ? ''
        : typeFrom !== undefined
          ? sliceWrittenType(sql, typeFrom, limit)
          : typeNameText(type);
    if (type !== undefined && mode !== 'out' && mode !== 'table') {
      args.push(canonicalArgumentType(type));
    }
    const argument: Mutable<RoutineArgument> = { mode, type: typeText };
    if (parameter.name !== undefined && parameter.name !== '') argument.name = parameter.name;
    if (parameter.defexpr !== undefined) {
      const text = parameterDefaultText(statement, parameter, limit);
      if (text !== undefined) argument.default = text;
      else unreadableDefaults.push(parameter.name ?? '(unnamed)');
    }
    parameters.push(argument);
  }

  const routine: RoutineDraft = {
    schema,
    name,
    args,
    kind,
    ...(parameters.length === 0 ? {} : { parameters }),
    body: '',
    bodyKind: 'as',
    volatility: 'volatile',
    strict: false,
    security: 'invoker',
    parallel: 'unsafe',
  };
  if (create.replace === true) routine.replace = true;
  const returnType = readRoutineReturnType(
    sql,
    create,
    optionNodes,
    end,
    parameters.some((parameter) => parameter.mode === 'table'),
  );
  if (returnType !== undefined) routine.returnType = returnType;

  const refusals: Array<{ form: string; detail: string; location?: number }> = [];
  for (const parameterName of unreadableDefaults) {
    refusals.push({
      form: 'default',
      detail: `default on parameter ${parameterName} of ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
    });
  }
  let asOption: DefElem | undefined;
  let cost: number | undefined;
  let rows: number | undefined;
  for (const option of optionNodes) {
    const optionName = option.defname ?? '';
    switch (optionName) {
      case 'as':
        asOption = option;
        break;
      case 'language': {
        const value = defString(option);
        if (value === undefined) {
          refusals.push({
            form: 'option',
            detail: `option language on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
            location: option.location,
          });
        } else {
          routine.language = value;
        }
        break;
      }
      case 'volatility': {
        const value = defString(option);
        if (value === 'immutable' || value === 'stable' || value === 'volatile') {
          routine.volatility = value;
        } else {
          refusals.push({
            form: 'option',
            detail: `option volatility on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
            location: option.location,
          });
        }
        break;
      }
      case 'strict':
        routine.strict = defBoolean(option) === true;
        break;
      case 'security':
        routine.security = defBoolean(option) === true ? 'definer' : 'invoker';
        break;
      case 'parallel': {
        const value = defString(option);
        if (value === 'safe' || value === 'restricted' || value === 'unsafe') {
          routine.parallel = value;
        } else {
          refusals.push({
            form: 'option',
            detail: `option parallel on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
            location: option.location,
          });
        }
        break;
      }
      case 'cost':
        cost = defNumber(option);
        break;
      case 'rows':
        rows = defNumber(option);
        break;
      case 'support': {
        const arg = option.arg;
        if (arg !== undefined && 'List' in arg) {
          routine.support = stringList(arg.List.items).join('.');
        } else {
          refusals.push({
            form: 'option',
            detail: `option support on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
            location: option.location,
          });
        }
        break;
      }
      case 'set': {
        const entry = readSetOption(option);
        if (entry === undefined) {
          refusals.push({
            form: 'set',
            detail: `SET on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
            location: option.location,
          });
        } else {
          routine.set = { ...(routine.set ?? {}), [entry.name]: entry.value };
        }
        break;
      }
      case 'window':
        if (defBoolean(option) === true) routine.window = true;
        break;
      case 'leakproof':
        if (defBoolean(option) === true) routine.leakproof = true;
        break;
      default:
        refusals.push({
          form: 'option',
          detail: `option ${optionName} on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
          location: option.location,
        });
    }
  }
  if (cost !== undefined) routine.cost = cost;
  if (rows !== undefined) routine.rows = rows;
  normalizeRoutineDefaults(routine);

  // A WINDOW function is prokind 'w', which the catalog read excludes by name; the dump path
  // excludes it too so the two read paths can never disagree.
  if (routine.window === true) {
    const signature = routineSignature(routine);
    diagnostics.push(skipStatement(statement, `window function ${signature}`, signature));
    return;
  }

  if (asOption !== undefined)
    routine.body = readAsBody(statement, asOption, optionNodes, end) ?? '';
  if (create.sql_body !== undefined) {
    refusals.push({
      form: 'sql_body',
      detail: `SQL-standard body on ${routineSignature(routine)} is not represented yet; the routine is marked unsupported`,
    });
  }

  const key = routineKey(routine.schema, routine.name, routine.args);
  const existing = programmable.routines.get(key);
  if (routine.replace === true && existing !== undefined) {
    const refusal = routineReplaceRefusal(existing, routine);
    if (refusal !== undefined) refusals.push(refusal);
    // CREATE OR REPLACE keeps the routine's owner, ACL, and comment; a later ALTER/GRANT/
    // COMMENT may have set them on the draft this statement replaces, so carry them over.
    if (existing.owner !== undefined) routine.owner = existing.owner;
    if (existing.privileges !== undefined) routine.privileges = existing.privileges;
    if (existing.comment !== undefined) routine.comment = existing.comment;
  }
  for (const refusal of refusals) {
    refuseProgrammableForm(
      routine,
      routineSignature(routine),
      refusal.form,
      refusal.detail,
      sourcePosition(statement, refusal.location),
      diagnostics,
    );
  }
  programmable.routines.set(key, routine);
}

/** One lexical token of a statement: a bare word (uppercased) or a whole quoted span. */
interface SqlToken {
  readonly word?: string;
  readonly start: number;
  readonly end: number;
}

/** The tokens of `[from, to)`, skipping trivia and keeping quoted spans whole. */
function sqlTokens(text: string, from: number, to: number): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = from;
  while (index < to) {
    index = skipTrivia(text, index);
    if (index >= to) break;
    const character = text[index]!;
    if (character === "'" || character === '"') {
      const end = quotedSpanEnd(text, index);
      tokens.push({ start: index, end });
      index = end;
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        tokens.push({ start: index, end });
        index = end;
        continue;
      }
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(character)) {
      let end = index + 1;
      while (end < to && /[A-Za-z0-9_$\u0080-\uffff]/.test(text[end]!)) end += 1;
      tokens.push({ word: text.slice(index, end).toUpperCase(), start: index, end });
      index = end;
      continue;
    }
    tokens.push({ start: index, end: index + 1 });
    index += 1;
  }
  return tokens;
}

/** The event words a trigger can name, mapped to the model's spelling. */
const TRIGGER_EVENTS: Readonly<Record<string, Trigger['events'][number]>> = {
  INSERT: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
  TRUNCATE: 'truncate',
};

/**
 * `pg_get_triggerdef`'s event order: INSERT, DELETE, UPDATE, TRUNCATE. Both import paths
 * canonicalize to it, so a dump's declaration order never diffs against the catalog.
 */
const TRIGGER_EVENT_ORDER: readonly Trigger['events'][number][] = [
  'insert',
  'delete',
  'update',
  'truncate',
];

/** The events as a set, in `pg_get_triggerdef`'s canonical order. */
function canonicalTriggerEvents(events: readonly Trigger['events'][number][]): Trigger['events'] {
  return TRIGGER_EVENT_ORDER.filter((event) => events.includes(event));
}

/** The parser's trigger timing bitmask: BEFORE is 2, INSTEAD OF is 64, AFTER is 0. */
function triggerTiming(timing: number | undefined): Trigger['timing'] {
  const bits = timing ?? 0;
  if ((bits & 64) !== 0) return 'instead of';
  if ((bits & 2) !== 0) return 'before';
  return 'after';
}

/** The event bitmask fallback: PostgreSQL's own bits, in `pg_get_triggerdef` order. */
function triggerEventsFromBits(events: number | undefined): Trigger['events'] {
  const bits = events ?? 0;
  const list: Array<Trigger['events'][number]> = [];
  if ((bits & 4) !== 0) list.push('insert');
  if ((bits & 8) !== 0) list.push('delete');
  if ((bits & 16) !== 0) list.push('update');
  if ((bits & 32) !== 0) list.push('truncate');
  return list;
}

/**
 * The trigger's events, canonicalized to `pg_get_triggerdef`'s order. The AST collapses them
 * into a bitmask, so the written order is recovered from the tokens between the timing word
 * and `ON`; the bitmask order is the fallback when the tokens cannot be read.
 */
function triggerEvents(
  tokens: readonly SqlToken[],
  relationAt: number | undefined,
  events: number | undefined,
): Trigger['events'] {
  let onIndex = -1;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (relationAt !== undefined && token.start >= relationAt) break;
    if (token.word === 'ON') onIndex = index;
  }
  const triggerIndex = tokens.findIndex((token) => token.word === 'TRIGGER');
  if (onIndex === -1 || triggerIndex === -1) return triggerEventsFromBits(events);
  let timingIndex = -1;
  for (let index = triggerIndex + 2; index < onIndex; index += 1) {
    const word = tokens[index]!.word;
    if (word === 'BEFORE' || word === 'AFTER' || word === 'INSTEAD') {
      timingIndex = index;
      break;
    }
  }
  if (timingIndex === -1) return triggerEventsFromBits(events);

  const collected: Array<Trigger['events'][number]> = [];
  let inColumnList = false;
  for (let index = timingIndex + 1; index < onIndex; index += 1) {
    const word = tokens[index]!.word;
    if (word === undefined) continue;
    if (word === 'OF') {
      inColumnList = true;
      continue;
    }
    if (word === 'OR') {
      inColumnList = false;
      continue;
    }
    if (inColumnList) continue;
    const event = TRIGGER_EVENTS[word];
    if (event !== undefined) collected.push(event);
  }
  return collected.length === 0 ? triggerEventsFromBits(events) : canonicalTriggerEvents(collected);
}

/** `ROW` or `STATEMENT` as the source stated it; absent when it stated neither. */
function triggerLevel(row: boolean | undefined, tokens: readonly SqlToken[]): Trigger['level'] {
  if (row === true) return 'row';
  for (let index = 0; index < tokens.length - 2; index += 1) {
    if (tokens[index]!.word !== 'FOR' || tokens[index + 1]?.word !== 'EACH') continue;
    const word = tokens[index + 2]!.word;
    if (word === 'ROW') return 'row';
    if (word === 'STATEMENT') return 'statement';
  }
  return undefined;
}

/** The WHEN condition between its required parentheses, whitespace-normalized. */
function triggerWhenClause(
  sql: string,
  tokens: readonly SqlToken[],
  relationAt: number | undefined,
): string | undefined {
  let when = -1;
  let execute = -1;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (relationAt !== undefined && token.start < relationAt) continue;
    if (when === -1 && token.word === 'WHEN') when = index;
    if (when !== -1 && token.word === 'EXECUTE') {
      execute = index;
      break;
    }
  }
  if (when === -1) return undefined;
  const from = tokens[when]!.end;
  const to = execute === -1 ? sql.length : tokens[execute]!.start;
  return stripOuterParentheses(normalizeSourceText(sql.slice(from, to)));
}

/** `text` without one balanced outer parenthesis pair; unchanged otherwise. */
function stripOuterParentheses(text: string): string {
  if (!text.startsWith('(') || !text.endsWith(')')) return text;
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    if (character === "'" || character === '"') {
      index = quotedSpanEnd(text, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0 && index < text.length - 1) return text;
    }
    index += 1;
  }
  return text.slice(1, -1).trim();
}

/** The routine a trigger calls, as the model's schema-qualified identity. */
function triggerFunction(funcname: readonly Node[] | undefined): TableIdentity {
  const names = stringList(funcname);
  const name = names.at(-1) ?? '';
  const schema = names.length >= 2 ? names[names.length - 2]! : 'public';
  return { schema, name };
}

/**
 * `CREATE TRIGGER` → a `Trigger`. Table-targeted BEFORE/AFTER forms are modeled; INSTEAD OF,
 * transition tables, trigger arguments, a constraint trigger's FROM relation, and
 * deferrability are refused by name onto the trigger. A target that is not a modeled table is
 * refused in the final pass, once every table and view is known.
 */
function translateCreateTrigger(
  statement: ParsedStatement,
  create: CreateTrigStmt,
  programmable: ProgrammableDrafts,
  diagnostics: PositionedDiagnostic[],
): void {
  const sql = statement.sql;
  const end = statementTextEnd(sql, 0);
  const table: TableIdentity = {
    schema: create.relation?.schemaname ?? 'public',
    name: create.relation?.relname ?? '',
  };
  const name = create.trigname ?? '';
  const identity = `${table.schema}.${table.name}.${name}`;
  const relationAt =
    create.relation?.location !== undefined && create.relation.location >= 0
      ? byteOffsetToUtf16(sql, create.relation.location)
      : undefined;
  const tokens = sqlTokens(sql, 0, end);

  const draft: TriggerDraft = {
    table,
    name,
    timing: triggerTiming(create.timing),
    events: triggerEvents(tokens, relationAt, create.events),
    function: triggerFunction(create.funcname),
  };
  const level = triggerLevel(create.row, tokens);
  if (level !== undefined) draft.level = level;
  if (create.columns !== undefined && create.columns.length > 0) {
    draft.columns = stringList(create.columns);
  }
  const when = triggerWhenClause(sql, tokens, relationAt);
  if (when !== undefined) draft.when = when;
  if (create.isconstraint === true) draft.constraint = true;

  const refusals: Array<{ form: string; detail: string; location?: number }> = [];
  if (draft.timing === 'instead of') {
    refusals.push({
      form: 'instead-of',
      detail: `INSTEAD OF trigger ${identity} is not represented yet; the trigger is marked unsupported`,
    });
  }
  if ((create.transitionRels ?? []).length > 0) {
    refusals.push({
      form: 'transition-table',
      detail: `transition tables on trigger ${identity} are not represented yet; the trigger is marked unsupported`,
    });
  }
  if ((create.args ?? []).length > 0) {
    refusals.push({
      form: 'arguments',
      detail: `trigger arguments on ${identity} are not represented yet; the trigger is marked unsupported`,
    });
  }
  if (create.constrrel !== undefined) {
    refusals.push({
      form: 'constraint-from',
      detail: `constraint trigger ${identity} has a FROM relation, which is not represented yet; the trigger is marked unsupported`,
    });
  }
  if (create.deferrable === true || create.initdeferred === true) {
    refusals.push({
      form: 'deferrability',
      detail: `deferrable constraint trigger ${identity} is not represented yet; the trigger is marked unsupported`,
    });
  }
  for (const refusal of refusals) {
    refuseProgrammableForm(
      draft,
      identity,
      refusal.form,
      refusal.detail,
      sourcePosition(statement, refusal.location),
      diagnostics,
    );
  }

  const key = programmableDraftKey('trigger', table, name);
  programmable.triggers.set(key, draft);
  programmable.positions.set(key, statement.start);
}

/** The rule events the model can carry. */
const RULE_EVENTS: Readonly<Record<string, Rule['event']>> = {
  CMD_SELECT: 'select',
  CMD_INSERT: 'insert',
  CMD_UPDATE: 'update',
  CMD_DELETE: 'delete',
};

/** The WHERE condition of a rule, between `WHERE` and `DO`, whitespace-normalized. */
function ruleWhereClause(
  sql: string,
  tokens: readonly SqlToken[],
  relationAt: number | undefined,
): string | undefined {
  let where = -1;
  let doIndex = -1;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (relationAt !== undefined && token.start < relationAt) continue;
    if (where === -1 && token.word === 'WHERE') where = index;
    if (where !== -1 && token.word === 'DO') {
      doIndex = index;
      break;
    }
  }
  if (where === -1 || doIndex === -1) return undefined;
  return normalizeSourceText(sql.slice(tokens[where]!.end, tokens[doIndex]!.start));
}

/**
 * `CREATE [OR REPLACE] RULE` → a `Rule` only for `DO INSTEAD NOTHING`; an action-free rule that
 * is not INSTEAD is skipped by name because PostgreSQL discards it. A rule with any
 * action is kept with a named refusal, never partially modeled; a non-table target is refused
 * in the final pass.
 */
function translateCreateRule(
  statement: ParsedStatement,
  rule: RuleStmt,
  programmable: ProgrammableDrafts,
  diagnostics: PositionedDiagnostic[],
): void {
  const table: TableIdentity = {
    schema: rule.relation?.schemaname ?? 'public',
    name: rule.relation?.relname ?? '',
  };
  const name = rule.rulename ?? '';
  const identity = `${table.schema}.${table.name}.${name}`;
  const event = RULE_EVENTS[rule.event ?? ''];
  if (event === undefined) {
    const { description, object } = describeStatement({ RuleStmt: rule });
    diagnostics.push(skipStatement(statement, `${description} (unsupported event)`, object));
    return;
  }

  const sql = statement.sql;
  const end = statementTextEnd(sql, 0);
  const relationAt =
    rule.relation?.location !== undefined && rule.relation.location >= 0
      ? byteOffsetToUtf16(sql, rule.relation.location)
      : undefined;
  const tokens = sqlTokens(sql, 0, end);

  // rewriteDefine.c: "discard rule if it's null action and not INSTEAD; it's a no-op".
  // PostgreSQL keeps nothing, so a modeled phantom would plan a statement that never exists.
  if ((rule.actions ?? []).length === 0 && rule.instead !== true) {
    diagnostics.push(
      skipStatement(
        statement,
        `CREATE RULE ${identity} with no action that is not INSTEAD (PostgreSQL discards it)`,
        identity,
      ),
    );
    return;
  }

  const draft: RuleDraft = { table, name, event };
  const where = ruleWhereClause(sql, tokens, relationAt);
  if (where !== undefined && where !== '') draft.where = where;

  const refusals: Array<{ form: string; detail: string; location?: number }> = [];
  if ((rule.actions ?? []).length > 0) {
    refusals.push({
      form: 'rule-action',
      detail: `actions on rule ${identity} are not represented yet; the rule is marked unsupported`,
    });
  }
  for (const refusal of refusals) {
    refuseProgrammableForm(
      draft,
      identity,
      refusal.form,
      refusal.detail,
      sourcePosition(statement, refusal.location),
      diagnostics,
    );
  }

  const key = programmableDraftKey('rule', table, name);
  programmable.rules.set(key, draft);
  programmable.positions.set(key, statement.start);
}

/** The object types whose `DROP` names a programmable object this importer models. */
const PROGRAMMABLE_DROP_TYPES: ReadonlySet<string> = new Set([
  'OBJECT_FUNCTION',
  'OBJECT_PROCEDURE',
  'OBJECT_ROUTINE',
  'OBJECT_TRIGGER',
  'OBJECT_RULE',
]);

/** Whether a `DropStmt.removeType` is one of the programmable families. */
function isProgrammableDropType(type: string | undefined): boolean {
  return type !== undefined && PROGRAMMABLE_DROP_TYPES.has(type);
}

/** The `[schema.]table.name` a trigger or rule `DROP`/`COMMENT` list carries. */
function programmableObjectTarget(
  parts: readonly string[],
): { readonly table: TableIdentity; readonly name: string } | undefined {
  if (parts.length === 3) {
    return { table: { schema: parts[0]!, name: parts[1]! }, name: parts[2]! };
  }
  if (parts.length === 2) return { table: { schema: 'public', name: parts[0]! }, name: parts[1]! };
  return undefined;
}

/**
 * `DROP FUNCTION/PROCEDURE/ROUTINE/TRIGGER/RULE` removes the named draft, so a dump that drops
 * and re-creates (or drops for good) ends in its real final state. A routine drop without an
 * argument list removes its only overload; an ambiguous one is named and left alone. A drop of
 * something never imported is the restore noise of a `--clean` dump and stays silent.
 */
function translateDropProgrammable(
  statement: ParsedStatement,
  drop: DropStmt,
  programmable: ProgrammableDrafts,
  diagnostics: PositionedDiagnostic[],
): void {
  for (const node of drop.objects ?? []) {
    if (drop.removeType === 'OBJECT_TRIGGER' || drop.removeType === 'OBJECT_RULE') {
      const target = programmableObjectTarget(commentObjectParts(node));
      if (target === undefined) continue;
      const family = drop.removeType === 'OBJECT_TRIGGER' ? 'trigger' : 'rule';
      if (family === 'trigger') {
        programmable.triggers.delete(programmableDraftKey(family, target.table, target.name));
      } else {
        programmable.rules.delete(programmableDraftKey(family, target.table, target.name));
      }
      continue;
    }
    if (!('ObjectWithArgs' in node)) continue;
    const reference = routineReference(node.ObjectWithArgs);
    const matches = matchingRoutines(programmable.routines, reference);
    if (matches.length === 1) {
      const found = matches[0]!;
      programmable.routines.delete(routineKey(found.schema, found.name, found.args));
    } else if (matches.length > 1) {
      const signature = routineReferenceSignature(reference);
      diagnostics.push(
        skipStatement(
          statement,
          `DROP ${routineObjectWord(drop.removeType)} ${signature} (ambiguous without an argument list)`,
          signature,
        ),
      );
    }
  }
}

/** `ALTER FUNCTION/PROCEDURE/ROUTINE … OWNER TO` sets the routine's owner. */
function translateRoutineOwner(
  statement: ParsedStatement,
  alter: AlterOwnerStmt,
  programmable: ProgrammableDrafts,
  diagnostics: PositionedDiagnostic[],
): void {
  const word = routineObjectWord(alter.objectType);
  const reference =
    alter.object !== undefined && 'ObjectWithArgs' in alter.object
      ? routineReference(alter.object.ObjectWithArgs)
      : undefined;
  const signature = reference === undefined ? word : routineReferenceSignature(reference);
  const matches = reference === undefined ? [] : matchingRoutines(programmable.routines, reference);
  if (matches.length !== 1) {
    diagnostics.push(
      skipStatement(
        statement,
        `ALTER ${word} ${signature} OWNER TO (routine not imported)`,
        signature,
      ),
    );
    return;
  }
  const owner = roleSpecName(alter.newowner);
  if (owner === undefined) {
    diagnostics.push(
      skipStatement(
        statement,
        `ALTER ${word} ${signature} OWNER TO (unsupported role spec)`,
        signature,
      ),
    );
    return;
  }
  matches[0]!.owner = owner;
}

/** A routine privilege without its `WITH GRANT OPTION`. */
function withoutRoutineGrantOption(privilege: RoutinePrivilege): RoutinePrivilege {
  return {
    grantee: privilege.grantee,
    privileges: privilege.privileges === 'ALL' ? 'ALL' : [...privilege.privileges],
    ...(privilege.columns === undefined ? {} : { columns: [...privilege.columns] }),
    action: privilege.action,
  };
}

/**
 * Applies routine GRANT/REVOKE like the table path, with the explicit action: a grant replaces
 * a revoke marker for the same privilege shape; a plain revoke removes expressed grants and
 * records a revoke marker for a grantee that holds EXECUTE implicitly (`PUBLIC`, the routine's
 * owner, or the session role the default ACL would name), so applying the model can reproduce
 * the revocation.
 */
function applyRoutinePrivileges(
  existing: readonly RoutinePrivilege[] | undefined,
  incoming: readonly Grant[],
  isGrant: boolean,
  revokeOptionOnly: boolean,
  implicitGrantees: ReadonlySet<string>,
): readonly RoutinePrivilege[] {
  let result: RoutinePrivilege[] = [...canonicalRoutinePrivileges(existing ?? [])];
  for (const grant of incoming) {
    if (isGrant) {
      result = result.filter(
        (candidate) => candidate.action !== 'revoke' || !sameGrantPrivileges(candidate, grant),
      );
      const index = result.findIndex(
        (candidate) => candidate.action === 'grant' && sameGrantPrivileges(candidate, grant),
      );
      if (index === -1) {
        result.push({ ...grant, action: 'grant' });
      } else if (grant.grantOption === true && result[index]!.grantOption !== true) {
        result[index] = { ...result[index]!, grantOption: true };
      }
    } else if (revokeOptionOnly) {
      result = result.map((candidate) => {
        if (candidate.action !== 'grant' || candidate.grantOption !== true) return candidate;
        const matches =
          grant.privileges === 'ALL'
            ? candidate.grantee === grant.grantee
            : sameGrantPrivileges(candidate, grant);
        return matches ? withoutRoutineGrantOption(candidate) : candidate;
      });
    } else {
      result =
        grant.privileges === 'ALL'
          ? result.filter(
              (candidate) => candidate.action !== 'grant' || candidate.grantee !== grant.grantee,
            )
          : result.filter(
              (candidate) => candidate.action !== 'grant' || !sameGrantPrivileges(candidate, grant),
            );
      // PUBLIC, the owner, and the session role hold EXECUTE implicitly through the default
      // ACL, so a plain revoke from one of them always records the marker (even when it also
      // removed an explicit grant): the final state is "holds nothing", which only the marker
      // can reproduce.
      const revokesExecute =
        grant.privileges === 'ALL' ||
        grant.privileges.some((privilege) => privilege.toLowerCase() === 'execute');
      const marked = result.some(
        (candidate) => candidate.action === 'revoke' && sameGrantPrivileges(candidate, grant),
      );
      if (implicitGrantees.has(grant.grantee) && revokesExecute && !marked) {
        result.push({ ...grant, action: 'revoke' });
      }
    }
  }
  return canonicalRoutinePrivileges(result);
}

/** GRANT/REVOKE on routines: each named routine takes the mapped privilege list. */
function translateRoutineGrant(
  statement: ParsedStatement,
  grant: GrantStmt,
  programmable: ProgrammableDrafts,
  diagnostics: PositionedDiagnostic[],
  privilegeState: PrivilegeState,
): void {
  const isGrant = grant.is_grant === true;
  const description = isGrant ? 'GRANT statement' : 'REVOKE statement';
  const object = isGrant ? 'GRANT' : 'REVOKE';
  const routines: RoutineDraft[] = [];
  for (const node of grant.objects ?? []) {
    if (!('ObjectWithArgs' in node)) {
      diagnostics.push(skipStatement(statement, description, object));
      return;
    }
    const matches = matchingRoutines(programmable.routines, routineReference(node.ObjectWithArgs));
    if (matches.length !== 1) {
      diagnostics.push(skipStatement(statement, description, object));
      return;
    }
    routines.push(matches[0]!);
  }
  const grants = grantsFromStatement(grant, grant.grant_option === true);
  if (routines.length === 0 || grants.length === 0) {
    diagnostics.push(skipStatement(statement, description, object));
    return;
  }
  const grantor = grant.grantor === undefined ? undefined : roleSpecName(grant.grantor);
  for (const routine of routines) {
    const owner = routine.owner ?? privilegeState.sessionAuthorization;
    if (grantor !== undefined && grantor !== owner) {
      diagnostics.push(skipStatement(statement, `${description} (non-owner grantor)`, object));
      return;
    }
    const implicitGrantees = new Set(['PUBLIC']);
    if (routine.owner !== undefined) implicitGrantees.add(routine.owner);
    if (privilegeState.sessionAuthorization !== undefined) {
      implicitGrantees.add(privilegeState.sessionAuthorization);
    }
    routine.privileges = applyRoutinePrivileges(
      routine.privileges,
      grants,
      isGrant,
      !isGrant && grant.grant_option === true,
      implicitGrantees,
    );
  }
}

/** The routine a `COMMENT ON FUNCTION/PROCEDURE/ROUTINE` names, when exactly one matches. */
function resolveRoutineComment(
  comment: CommentStmt,
  programmable: ProgrammableDrafts,
): RoutineDraft | undefined {
  if (comment.object === undefined || !('ObjectWithArgs' in comment.object)) return undefined;
  const reference = routineReference(comment.object.ObjectWithArgs);
  const kind =
    comment.objtype === 'OBJECT_FUNCTION'
      ? 'function'
      : comment.objtype === 'OBJECT_PROCEDURE'
        ? 'procedure'
        : undefined;
  const matches = matchingRoutines(programmable.routines, reference).filter(
    (routine) => kind === undefined || routine.kind === kind,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** Routines in canonical identity order: schema, name, then the input argument types. */
function compareRoutines(left: Routine, right: Routine): number {
  return (
    compareStrings(left.schema, right.schema) ||
    compareStrings(left.name, right.name) ||
    compareStringArrays(left.args, right.args)
  );
}

/** Triggers and rules in canonical identity order: target table, then their own name. */
function compareProgrammableObjects(left: Trigger | Rule, right: Trigger | Rule): number {
  return (
    compareStrings(left.table.schema, right.table.schema) ||
    compareStrings(left.table.name, right.table.name) ||
    compareStrings(left.name, right.name)
  );
}

/** A source position for a draft with no recorded statement (never the case for a draft). */
const FALLBACK_POSITION: SourcePosition = { offset: 0, line: 1, column: 1 };

/**
 * The final pass over programmable drafts: a trigger or rule whose target relation is not a
 * modeled table is refused by name (a view target is the deferred variant), because the model's
 * identity is table-targeted only. Runs after every statement so DDL order cannot misjudge a
 * forward reference.
 */
function finalizeProgrammableDrafts(
  drafts: ProgrammableDrafts,
  tables: ReadonlyMap<string, TableDraft>,
  views: ReadonlyMap<string, ViewDraft>,
  diagnostics: PositionedDiagnostic[],
): void {
  const check = (
    family: 'trigger' | 'rule',
    draft: TriggerDraft | RuleDraft,
    position: SourcePosition,
  ): void => {
    const table = draft.table;
    if (tables.has(tableKey(table.schema, table.name))) return;
    const identity = `${table.schema}.${table.name}.${draft.name}`;
    const target = `${table.schema}.${table.name}`;
    const detail = views.has(tableKey(table.schema, table.name))
      ? `${family} ${identity} targets view ${target}, which is not a modeled table`
      : `${family} ${identity} targets ${target}, which is not a modeled table`;
    refuseProgrammableForm(draft, identity, 'view-target', detail, position, diagnostics);
  };
  for (const [key, trigger] of drafts.triggers) {
    check('trigger', trigger, drafts.positions.get(key) ?? FALLBACK_POSITION);
  }
  for (const [key, rule] of drafts.rules) {
    check('rule', rule, drafts.positions.get(key) ?? FALLBACK_POSITION);
  }
  for (const routine of drafts.routines.values()) {
    if (routine.privileges === undefined) continue;
    if (routine.privileges.length === 0) {
      delete routine.privileges;
    } else {
      routine.privileges = canonicalRoutinePrivileges(routine.privileges);
    }
  }
}

/** A skipped statement's description and object, as `describeStatement` returns them. */
interface StatementDescription {
  readonly description: string;
  readonly object: string;
}

/**
 * The description and object of a statement outside the imported subset. Exported for the unit
 * test: PostgreSQL has no `ALTER EXTENSION … RENAME` statement, so the defensive `RenameStmt`
 * branch cannot be reached through `importDump`.
 */
export function describeStatement(node: Node): StatementDescription {
  if ('CreateSchemaStmt' in node) {
    const object = node.CreateSchemaStmt.schemaname ?? 'schema';
    return { description: `CREATE SCHEMA ${object}`, object };
  }
  if ('DropStmt' in node && node.DropStmt.removeType === 'OBJECT_SEQUENCE') {
    const object = listObjectName(node.DropStmt.objects?.[0]) ?? 'sequence';
    return { description: `DROP SEQUENCE ${object}`, object };
  }
  if ('DropStmt' in node && node.DropStmt.removeType === 'OBJECT_EXTENSION') {
    const object = commentObject(node.DropStmt.objects?.[0]) ?? 'extension';
    return { description: `DROP EXTENSION ${object}`, object };
  }
  if ('RenameStmt' in node && node.RenameStmt.renameType === 'OBJECT_SEQUENCE') {
    const object = rangeVarName(node.RenameStmt.relation) ?? 'sequence';
    return { description: `ALTER SEQUENCE ${object} RENAME`, object };
  }
  if ('RenameStmt' in node && node.RenameStmt.renameType === 'OBJECT_EXTENSION') {
    const object = commentObject(node.RenameStmt.object) ?? 'extension';
    return { description: `ALTER EXTENSION ${object} RENAME`, object };
  }
  if (
    'AlterObjectSchemaStmt' in node &&
    node.AlterObjectSchemaStmt.objectType === 'OBJECT_SEQUENCE'
  ) {
    const object = rangeVarName(node.AlterObjectSchemaStmt.relation) ?? 'sequence';
    return { description: `ALTER SEQUENCE ${object} SET SCHEMA`, object };
  }
  if (
    'AlterObjectSchemaStmt' in node &&
    node.AlterObjectSchemaStmt.objectType === 'OBJECT_EXTENSION'
  ) {
    const object = commentObject(node.AlterObjectSchemaStmt.object) ?? 'extension';
    const schema = node.AlterObjectSchemaStmt.newschema ?? '';
    return { description: `ALTER EXTENSION ${object} SET SCHEMA ${schema}`, object };
  }
  if ('AlterExtensionStmt' in node) {
    const object = node.AlterExtensionStmt.extname ?? 'extension';
    return { description: `ALTER EXTENSION ${object} UPDATE`, object };
  }
  if ('AlterExtensionContentsStmt' in node) {
    const contents = node.AlterExtensionContentsStmt;
    const object = contents.extname ?? 'extension';
    const action = contents.action === -1 ? 'DROP' : 'ADD';
    return {
      description: `ALTER EXTENSION ${object} ${action} ${alterObjectKind(contents.objtype ?? 'OBJECT')}`,
      object,
    };
  }
  if ('CreateFunctionStmt' in node) {
    const object = stringList(node.CreateFunctionStmt.funcname).join('.') || 'function';
    const kind =
      node.CreateFunctionStmt.is_procedure === true ? 'CREATE PROCEDURE' : 'CREATE FUNCTION';
    return { description: `${kind} ${object}`, object };
  }
  if ('CreateTrigStmt' in node) {
    const object =
      node.CreateTrigStmt.trigname ?? rangeVarName(node.CreateTrigStmt.relation) ?? 'trigger';
    return { description: `CREATE TRIGGER ${object}`, object };
  }
  if ('CreateForeignTableStmt' in node) {
    const object = rangeVarName(node.CreateForeignTableStmt.base?.relation) ?? 'foreign table';
    return { description: `CREATE FOREIGN TABLE ${object}`, object };
  }
  if ('CreateTableAsStmt' in node) {
    const object = rangeVarName(node.CreateTableAsStmt.into?.rel) ?? 'table';
    const kind =
      node.CreateTableAsStmt.objtype === 'OBJECT_MATVIEW'
        ? 'CREATE MATERIALIZED VIEW'
        : 'CREATE TABLE AS';
    return { description: `${kind} ${object}`, object };
  }
  if ('RefreshMatViewStmt' in node) {
    const object = rangeVarName(node.RefreshMatViewStmt.relation) ?? 'materialized view';
    return { description: `REFRESH MATERIALIZED VIEW ${object}`, object };
  }
  if ('RuleStmt' in node) {
    const object = node.RuleStmt.rulename ?? 'rule';
    const table = rangeVarName(node.RuleStmt.relation) ?? 'table';
    return { description: `CREATE RULE ${object} ON ${table}`, object };
  }
  if ('CreatePolicyStmt' in node) {
    const object = node.CreatePolicyStmt.policy_name ?? 'policy';
    const table = rangeVarName(node.CreatePolicyStmt.table) ?? 'table';
    return { description: `CREATE POLICY ${object} ON ${table}`, object };
  }
  if ('AlterPolicyStmt' in node) {
    const object = node.AlterPolicyStmt.policy_name ?? 'policy';
    const table = rangeVarName(node.AlterPolicyStmt.table) ?? 'table';
    return { description: `ALTER POLICY ${object} ON ${table}`, object };
  }
  if ('RenameStmt' in node && node.RenameStmt.renameType === 'OBJECT_POLICY') {
    const object = node.RenameStmt.subname ?? 'policy';
    const table = rangeVarName(node.RenameStmt.relation) ?? 'table';
    const newName = node.RenameStmt.newname ?? '';
    return { description: `ALTER POLICY ${object} ON ${table} RENAME TO ${newName}`, object };
  }
  if ('CommentStmt' in node) {
    const object = commentObject(node.CommentStmt.object) ?? 'object';
    const kind = alterObjectKind(node.CommentStmt.objtype ?? 'OBJECT');
    return { description: `COMMENT ON ${kind} ${object}`, object };
  }
  if ('VariableSetStmt' in node) {
    const object = node.VariableSetStmt.name ?? 'setting';
    return { description: `SET ${object}`, object };
  }
  if ('SelectStmt' in node) {
    const setval = describeSetval(node.SelectStmt);
    return setval ?? { description: 'SELECT statement', object: 'SELECT' };
  }
  if ('GrantStmt' in node) {
    return node.GrantStmt.is_grant === true
      ? { description: 'GRANT statement', object: 'GRANT' }
      : { description: 'REVOKE statement', object: 'REVOKE' };
  }
  if ('CreateExtensionStmt' in node) {
    const object = node.CreateExtensionStmt.extname ?? 'extension';
    return { description: `CREATE EXTENSION ${object}`, object };
  }
  if ('CopyStmt' in node) {
    const object = rangeVarName(node.CopyStmt.relation) ?? 'COPY';
    return { description: `COPY ${object}`, object };
  }

  const key = Object.keys(node)[0] ?? 'statement';
  return { description: `${key} statement`, object: key };
}

/**
 * Describes a `SELECT` whose sole target is a `setval` (or `pg_catalog.setval`) call with a
 * string-literal first argument: `SELECT setval('public.s', 1, false)`, with the sequence
 * literal as the object and the remaining arguments as written. Any other `SELECT` — another
 * function, a first argument that is not a literal, or an argument this cannot state — returns
 * `undefined` and keeps the generic description.
 */
function describeSetval(stmt: SelectStmt): StatementDescription | undefined {
  const targets = stmt.targetList;
  if (targets?.length !== 1) return undefined;
  const target = targets[0]!;
  if (!('ResTarget' in target)) return undefined;
  const value = target.ResTarget.val;
  if (value === undefined || !('FuncCall' in value)) return undefined;
  if (!isSetvalCall(value.FuncCall.funcname)) return undefined;

  const args = value.FuncCall.args;
  if (args === undefined || args.length === 0) return undefined;
  const first = args[0]!;
  if (!('A_Const' in first) || first.A_Const.sval === undefined) return undefined;

  const written: string[] = [];
  for (const arg of args) {
    const text = constantText(arg);
    if (text === undefined) return undefined;
    written.push(text);
  }
  return {
    description: `SELECT setval(${written.join(', ')})`,
    object: first.A_Const.sval.sval ?? '',
  };
}

/** Whether a call's written name is `setval` or `pg_catalog.setval`, and nothing else. */
function isSetvalCall(funcname: readonly Node[] | undefined): boolean {
  const names = stringList(funcname);
  if (names.length === 1) return names[0] === 'setval';
  return names.length === 2 && names[0] === 'pg_catalog' && names[1] === 'setval';
}

/**
 * One constant argument as SQL text: a string literal quoted with `'` and internal quotes
 * doubled, a number or boolean bare, `NULL` for a null, and a bit string with its `B` prefix.
 * `undefined` for any other node, so a call with non-constant arguments keeps the generic
 * description rather than a half-written one.
 */
function constantText(node: Node): string | undefined {
  if (!('A_Const' in node)) return undefined;
  const constant = node.A_Const;
  if (constant.sval !== undefined) return `'${(constant.sval.sval ?? '').replaceAll("'", "''")}'`;
  if (constant.isnull === true) return 'NULL';
  if (constant.boolval !== undefined) return constant.boolval.boolval === true ? 'true' : 'false';
  if (constant.ival !== undefined) return BigInt(constant.ival.ival ?? 0).toString();
  if (constant.fval !== undefined && constant.fval.fval !== undefined) return constant.fval.fval;
  if (constant.bsval !== undefined) return `B'${constant.bsval.bsval ?? ''}'`;
  return undefined;
}

function skipStatement(
  statement: ParsedStatement,
  description: string,
  object: string,
): PositionedDiagnostic {
  return {
    offset: statement.start.offset,
    diagnostic: {
      kind: 'skip',
      code: 'unsupported-statement',
      object,
      message: `skipped ${description}`,
      position: statement.start,
    },
  };
}

function flagAttribute(
  statement: ParsedStatement,
  identity: string,
  description: string,
): PositionedDiagnostic {
  return {
    offset: statement.start.offset,
    diagnostic: {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: identity,
      message: `dropped ${description} from ${identity}`,
      position: statement.start,
    },
  };
}

function getOrCreateTable(
  tables: Map<string, TableDraft>,
  schema: string,
  name: string,
): TableDraft {
  const key = tableKey(schema, name);
  const existing = tables.get(key);
  if (existing !== undefined) return existing;
  const draft: TableDraft = {
    schema,
    name,
    columns: [],
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    exclusionConstraints: [],
    indexes: [],
    exclusionBackingNames: new Set<string>(),
    policies: [],
    privileges: [],
    generatedPositions: new Map<string, SourcePosition>(),
  };
  tables.set(key, draft);
  return draft;
}

/**
 * The duplicate guard's key: `unique` and the ordered columns, the name excluded. Shared with
 * the live-catalog mapper's name canonicalization, so both inbound paths guard on the same
 * structure; exported for `catalog.ts` and deliberately not re-exported from `index.ts`.
 */
export function indexStructureKey(index: Index): string {
  return JSON.stringify([
    index.unique,
    indexElementsKey(index.columns),
    index.include ?? null,
    index.where ?? null,
  ]);
}

/**
 * The duplicate guard's key for a unique constraint: the ordered columns and the attributes.
 * Shared with the live-catalog mapper's name canonicalization, so both inbound paths guard on
 * the same structure; exported for `catalog.ts` and deliberately not re-exported from `index.ts`.
 */
export function uniqueConstraintStructureKey(uniqueConstraint: UniqueConstraint): string {
  return JSON.stringify([
    uniqueConstraint.columns,
    uniqueConstraint.deferrable ?? false,
    uniqueConstraint.initiallyDeferred ?? false,
  ]);
}

/**
 * The duplicate guard's key for a check constraint: the expression and the enforcement. Shared
 * with the live-catalog mapper's name canonicalization; exported for `catalog.ts` and
 * deliberately not re-exported from `index.ts`.
 */
export function checkConstraintStructureKey(checkConstraint: CheckConstraint): string {
  return JSON.stringify([checkConstraint.expression, checkConstraint.enforcement ?? null]);
}

/**
 * The duplicate guard's key for a foreign key: every modeled field but the name — the
 * referencing columns, the target, the referenced columns, both actions, the enforcement, and
 * the deferrability, with an absent value distinct from a stated one. The key is
 * equality-minus-name: a name is kept only beside a twin identical modulo name; a twin
 * differing in referenced columns, actions, or attributes has a different key, the guard does
 * not fire, and the name is stripped. The core diff matches foreign keys more narrowly
 * (`foreignKeyIdentity`: columns and target only). Shared with the live-catalog mapper's name
 * canonicalization; exported for `catalog.ts` and deliberately not re-exported from `index.ts`.
 */
export function foreignKeyStructureKey(foreignKey: ForeignKey): string {
  return JSON.stringify([
    foreignKey.columns,
    foreignKey.referencedTable.schema,
    foreignKey.referencedTable.name,
    foreignKey.referencedColumns,
    foreignKey.onUpdate ?? null,
    foreignKey.onDelete ?? null,
    foreignKey.enforcement ?? null,
    foreignKey.deferrable ?? false,
    foreignKey.initiallyDeferred ?? false,
  ]);
}

/**
 * Canonicalizes server-generated index names back to unnamed on table and materialized-view
 * drafts: a `CREATE INDEX ON t (c)` applies unnamed and PostgreSQL names the index `t_c_idx`,
 * so a dump import would otherwise store the generated name and diff as remove + add against
 * the model's unnamed declaration.
 * An index whose name equals `synthesizedIndexName` — the server form, PostgreSQL's 63-byte
 * truncation included — is stripped, unless its structural key is already covered by an
 * unnamed entry — present in the draft or stripped earlier — in which case the name is kept;
 * the guard keeps the pass from manufacturing a duplicate unnamed entry in either statement
 * order. Runs in import order before the canonical sort, and names outside the server form
 * stay named: collision suffixes are not predictable offline.
 */
function canonicalizeIndexNames(draft: {
  readonly schema: string;
  readonly name: string;
  readonly indexes?: readonly Index[] | undefined;
}): void {
  const indexes = draft.indexes;
  if (indexes === undefined) return;
  const identity: TableIdentity = { schema: draft.schema, name: draft.name };
  const seen = new Set<string>();
  for (const index of indexes) {
    if (index.name === undefined) seen.add(indexStructureKey(index));
  }
  for (const index of indexes) {
    const name = index.name;
    if (name === undefined || name !== synthesizedIndexName(identity, index)) continue;
    const key = indexStructureKey(index);
    if (seen.has(key)) continue;
    delete (index as Mutable<Index>).name;
    seen.add(key);
  }
}

/**
 * Canonicalizes server-generated primary-key, unique, foreign-key, and check-constraint names
 * back to unnamed, mirroring `canonicalizeIndexNames`: a constraint whose name equals the
 * prediction's server form for its structure is stripped, unless an unnamed constraint with
 * the same key — the same columns, expression, or foreign-key target and actions — already
 * exists in the draft or was stripped earlier, in which case the name is kept, so neither
 * statement order manufactures a duplicate unnamed entry. The primary key has no twin guard:
 * PostgreSQL allows one per table. Runs in import order before the canonical sort, and names
 * outside the server form stay named: collision suffixes are not predictable offline, and a
 * check expression the best-effort formula does not predict keeps its server name.
 */
function canonicalizeConstraintNames(draft: TableDraft): void {
  const identity: TableIdentity = { schema: draft.schema, name: draft.name };
  const seenUnique = new Set<string>();
  const seenForeign = new Set<string>();
  const seenCheck = new Set<string>();
  const seenExclusion = new Set<string>();

  // Pre-scan the unnamed entries of each kind, then strip in a second, position-independent pass.
  for (const uniqueConstraint of draft.uniqueConstraints) {
    if (uniqueConstraint.name === undefined) {
      seenUnique.add(uniqueConstraintStructureKey(uniqueConstraint));
    }
  }
  for (const foreignKey of draft.foreignKeys) {
    if (foreignKey.name === undefined) seenForeign.add(foreignKeyStructureKey(foreignKey));
  }
  for (const checkConstraint of draft.checkConstraints) {
    if (checkConstraint.name === undefined) {
      seenCheck.add(checkConstraintStructureKey(checkConstraint));
    }
  }
  for (const exclusionConstraint of draft.exclusionConstraints) {
    if (exclusionConstraint.name === undefined) seenExclusion.add(exclusionConstraint.elements);
  }

  const primaryKey = draft.primaryKey;
  if (primaryKey !== undefined && primaryKey.name === synthesizedPrimaryKeyName(identity)) {
    delete (primaryKey as Mutable<PrimaryKey>).name;
  }

  for (const uniqueConstraint of draft.uniqueConstraints) {
    const name = uniqueConstraint.name;
    if (
      name === undefined ||
      name !== synthesizedUniqueConstraintName(identity, uniqueConstraint)
    ) {
      continue;
    }
    const key = uniqueConstraintStructureKey(uniqueConstraint);
    if (seenUnique.has(key)) continue;
    delete (uniqueConstraint as Mutable<UniqueConstraint>).name;
    seenUnique.add(key);
  }
  for (const foreignKey of draft.foreignKeys) {
    const name = foreignKey.name;
    if (name === undefined || name !== synthesizedForeignKeyName(identity, foreignKey)) continue;
    const key = foreignKeyStructureKey(foreignKey);
    if (seenForeign.has(key)) continue;
    delete (foreignKey as Mutable<ForeignKey>).name;
    seenForeign.add(key);
  }
  for (const checkConstraint of draft.checkConstraints) {
    const name = checkConstraint.name;
    if (name === undefined || name !== synthesizedCheckConstraintName(identity, checkConstraint)) {
      continue;
    }
    const key = checkConstraintStructureKey(checkConstraint);
    if (seenCheck.has(key)) continue;
    delete (checkConstraint as Mutable<CheckConstraint>).name;
    seenCheck.add(key);
  }
  for (const exclusionConstraint of draft.exclusionConstraints) {
    const name = exclusionConstraint.name;
    if (
      name === undefined ||
      name !== synthesizedExclusionConstraintName(identity, exclusionConstraint)
    ) {
      continue;
    }
    if (seenExclusion.has(exclusionConstraint.elements)) continue;
    delete (exclusionConstraint as Mutable<ExclusionConstraint>).name;
    seenExclusion.add(exclusionConstraint.elements);
  }
}

function finalizeTable(draft: TableDraft): Table {
  canonicalizeConstraintNames(draft);
  canonicalizeIndexNames(draft);
  canonicalizeNotNullNames(draft);
  reconcilePrimaryKeyNullability(draft);
  const table: Mutable<Table> = {
    schema: draft.schema,
    name: draft.name,
    columns: draft.columns,
    foreignKeys: [...draft.foreignKeys].sort(compareForeignKeys),
    uniqueConstraints: [...draft.uniqueConstraints].sort(compareUniqueConstraints),
    checkConstraints: [...draft.checkConstraints].sort(compareCheckConstraints),
    ...(draft.exclusionConstraints.length === 0
      ? {}
      : {
          exclusionConstraints: [...draft.exclusionConstraints].sort(compareExclusionConstraints),
        }),
    indexes: [...draft.indexes].sort(compareIndexes),
    policies: canonicalPolicies(draft.policies),
  };
  if (draft.primaryKey !== undefined) table.primaryKey = draft.primaryKey;
  const rowLevelSecurity = canonicalRowLevelSecurity(draft.rowLevelSecurity);
  if (rowLevelSecurity !== undefined) table.rowLevelSecurity = rowLevelSecurity;
  if (draft.persistence !== undefined) table.persistence = draft.persistence;
  if (draft.storageParameters !== undefined) table.storageParameters = draft.storageParameters;
  if (draft.partition !== undefined) table.partition = draft.partition;
  if (draft.partitionOf !== undefined) table.partitionOf = draft.partitionOf;
  if (draft.partitionDetach !== undefined) table.partitionDetach = draft.partitionDetach;
  if (draft.unsupportedForms !== undefined && draft.unsupportedForms.length > 0) {
    table.unsupportedForms = draft.unsupportedForms;
  }
  if (draft.owner !== undefined) table.owner = draft.owner;
  if (draft.privileges.length > 0) table.privileges = canonicalGrants(draft.privileges);
  if (draft.comment !== undefined) table.comment = draft.comment;
  return table;
}

/**
 * Finalizes a view draft: copies any recorded output columns, classifies each recorded dependency
 * against the completed `views` map so DDL order cannot mislabel a base declared later, then
 * canonicalizes a materialized view's index names and sorts the indexes exactly as for a table,
 * omitting the `indexes` field when there are none so ordinary views and index-less matviews keep
 * their existing shape.
 */
function finalizeView(draft: ViewDraft, views: ReadonlyMap<string, ViewDraft>): View {
  const indexes =
    draft.indexes !== undefined && draft.indexes.length > 0 ? draft.indexes : undefined;
  if (indexes !== undefined) canonicalizeIndexNames(draft);
  const view: Mutable<View> = {
    schema: draft.schema,
    name: draft.name,
    materialized: draft.materialized,
    definition: draft.definition,
  };
  if (draft.columns !== undefined) {
    view.columns = draft.columns.map((column) => ({
      name: column.name,
      type: column.type,
      ...(column.comment === undefined ? {} : { comment: column.comment }),
    }));
  }
  if (draft.dependsOn !== undefined) {
    view.dependsOn = draft.dependsOn
      .map((dependency): ViewDependency => ({
        kind: views.has(tableKey(dependency.schema, dependency.name)) ? 'view' : 'relation',
        schema: dependency.schema,
        name: dependency.name,
      }))
      .sort(
        (left, right) =>
          compareStrings(left.kind, right.kind) ||
          compareStrings(left.schema, right.schema) ||
          compareStrings(left.name, right.name),
      );
  }
  if (indexes !== undefined) view.indexes = [...indexes].sort(compareIndexes);
  if (draft.checkOption !== undefined) view.checkOption = draft.checkOption;
  if (draft.comment !== undefined) view.comment = draft.comment;
  return view;
}

/**
 * Applies the not-null fact PostgreSQL gives every primary-key key column, whichever statement
 * form created the key. The fact is implied and therefore unnamed: `mergeNotNullDeclaration`
 * leaves an already-not-null column untouched, so an explicit named NOT NULL keeps its name. A
 * key column the model never saw is skipped silently, matching `attachPrimaryKey`.
 */
function reconcilePrimaryKeyNullability(draft: TableDraft): void {
  if (draft.primaryKey === undefined) return;
  for (const name of draft.primaryKey.columns) {
    const position = draft.columns.findIndex((column) => column.name === name);
    if (position === -1) continue;
    draft.columns[position] = mergeNotNullDeclaration(
      draft.columns[position]!,
      draft.name,
      undefined,
    ).column;
  }
}

/**
 * Canonicalizes PostgreSQL's generated not-null-constraint name back to unnamed: a dump of a
 * declaration the model makes unnamed carries `<table>_<column>_not_null`, and the model's
 * unnamed not-null fact must round-trip. The strip is the server form of the formula and
 * nothing else — a name PostgreSQL truncated at 63 bytes strips, a collision-suffixed name
 * stays named — and it has no twin guard, because one not-null fact per column is the only
 * shape the model carries: the duplicate declaration is already collapsed by
 * `mergeNotNullDeclaration` in either statement order. That comparison normalizes both sides
 * through `normalizedNotNullName`, so no DDL-import path stores the generated formula name; this
 * strip stays as defense-in-depth for a direct or future path that stores one.
 */
function canonicalizeNotNullNames(draft: TableDraft): void {
  draft.columns = draft.columns.map((column) => {
    if (
      column.notNullName === undefined ||
      column.notNullName !== synthesizedNotNullName(draft.name, column.name)
    ) {
      return column;
    }
    const copy: Mutable<Column> = { ...column };
    delete copy.notNullName;
    return copy;
  });
}

/**
 * Byte offsets of the clauses inside one table element. Clause ends stop at the nearest one,
 * so a type never swallows the `DEFAULT` or `NOT NULL` that follows it.
 */
function clauseBoundaries(element: Node): readonly number[] {
  if (!('ColumnDef' in element)) return [];
  const boundaries: number[] = [];
  for (const constraint of element.ColumnDef.constraints ?? []) {
    if (
      'Constraint' in constraint &&
      constraint.Constraint.location !== undefined &&
      constraint.Constraint.location >= 0
    ) {
      boundaries.push(constraint.Constraint.location);
    }
  }
  const collation = element.ColumnDef.collClause?.location;
  if (collation !== undefined && collation >= 0) {
    boundaries.push(collation);
  }
  return boundaries;
}

function constraintOf(node: Node): Constraint | undefined {
  return 'Constraint' in node ? node.Constraint : undefined;
}

function constraintLabel(constraint: Constraint): string {
  const label = CONSTRAINT_LABELS[constraint.contype ?? ''] ?? constraint.contype ?? 'constraint';
  return constraint.conname === undefined ? label : `${label} ${constraint.conname}`;
}

/**
 * Keeps an exclusion constraint's dumped `conname` on the table draft as its backing index's name.
 * The constraint itself stays skipped and unmodeled (ADR 0031), but `pg_dump` comments the backing
 * index by this exact name — including generated, constraint-style names — so a later
 * `COMMENT ON INDEX` can take ADR 0030's precise flag. An unnamed inline `EXCLUDE` carries no name
 * to record and keeps the generic flag (ADR 0035).
 */
function recordExclusionConstraint(draft: TableDraft, constraint: Constraint): void {
  if (constraint.contype === 'CONSTR_EXCLUSION' && constraint.conname !== undefined) {
    draft.exclusionBackingNames.add(constraint.conname);
  }
}

function stringList(nodes: readonly Node[] | undefined): string[] {
  const values: string[] = [];
  for (const node of nodes ?? []) {
    if ('String' in node) values.push(node.String.sval ?? '');
  }
  return values;
}

function rangeVarName(relation: RangeVar | undefined): string | undefined {
  if (relation?.relname === undefined) return undefined;
  return relation.schemaname === undefined
    ? relation.relname
    : `${relation.schemaname}.${relation.relname}`;
}

/** The dotted name of a `DROP` statement's object list entry, when it has one. */
function listObjectName(node: Node | undefined): string | undefined {
  if (node === undefined || !('List' in node)) return undefined;
  const names = stringList(node.List.items);
  return names.length > 0 ? names.join('.') : undefined;
}

function tableIdentityName(identity: TableIdentity): string {
  return `${identity.schema}.${identity.name}`;
}

function tableKey(schema: string, name: string): string {
  return `${schema}\u0000${name}`;
}

function commentObject(node: Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if ('List' in node) {
    const names = stringList(node.List.items);
    return names.length > 0 ? names.join('.') : undefined;
  }
  if ('String' in node) return node.String.sval;
  return undefined;
}

function samePrimaryKey(left: PrimaryKey, right: PrimaryKey): boolean {
  return (
    left.name === right.name &&
    sameStringArray(left.columns, right.columns) &&
    left.deferrable === right.deferrable &&
    left.initiallyDeferred === right.initiallyDeferred
  );
}

function sameForeignKey(left: ForeignKey, right: ForeignKey): boolean {
  return left.name === right.name && foreignKeyStructureKey(left) === foreignKeyStructureKey(right);
}

function sameUniqueConstraint(left: UniqueConstraint, right: UniqueConstraint): boolean {
  return (
    left.name === right.name &&
    uniqueConstraintStructureKey(left) === uniqueConstraintStructureKey(right)
  );
}

function sameCheckConstraint(left: CheckConstraint, right: CheckConstraint): boolean {
  return (
    left.name === right.name &&
    checkConstraintStructureKey(left) === checkConstraintStructureKey(right)
  );
}

/** Whether two indexes are structurally equal; `concurrently` is apply metadata, excluded. */
function sameIndex(left: Index, right: Index): boolean {
  return (
    left.name === right.name &&
    left.unique === right.unique &&
    sameIndexElements(left.columns, right.columns) &&
    sameOptionalStringArray(left.include, right.include) &&
    left.where === right.where
  );
}

/** Whether two optional string arrays carry the same list, absence distinct from presence. */
function sameOptionalStringArray(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameStringArray(left, right);
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function compareTables(left: Table, right: Table): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareSequences(left: Sequence, right: Sequence): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareViews(left: View, right: View): number {
  return compareStrings(left.schema, right.schema) || compareStrings(left.name, right.name);
}

function compareExtensions(left: Extension, right: Extension): number {
  return compareStrings(left.name, right.name);
}

function compareForeignKeys(left: ForeignKey, right: ForeignKey): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareStrings(left.referencedTable.schema, right.referencedTable.schema) ||
    compareStrings(left.referencedTable.name, right.referencedTable.name) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

function compareUniqueConstraints(left: UniqueConstraint, right: UniqueConstraint): number {
  return (
    compareStringArrays(left.columns, right.columns) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

function compareCheckConstraints(left: CheckConstraint, right: CheckConstraint): number {
  return (
    compareStrings(left.expression, right.expression) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

function compareExclusionConstraints(
  left: ExclusionConstraint,
  right: ExclusionConstraint,
): number {
  return (
    compareStrings(left.elements, right.elements) ||
    compareStrings(left.name ?? '', right.name ?? '')
  );
}

function compareIndexes(left: Index, right: Index): number {
  return compareStrings(left.name ?? '', right.name ?? '');
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareStringArrays(left: readonly string[], right: readonly string[]): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const comparison = compareStrings(left[index]!, right[index]!);
    if (comparison !== 0) return comparison;
  }
  return left.length - right.length;
}

/**
 * Slices source text from a UTF-16 start index to the enclosing list's terminator (or the
 * nearest following clause), then drops comments and whitespace-normalizes what remains.
 */
function extractSourceText(sql: string, startIndex: number, boundaries: readonly number[]): string {
  const normalized = normalizeSourceText(
    sql.slice(startIndex, spanEndIndex(sql, startIndex, boundaries)),
  );
  return normalized.endsWith(',') ? normalized.slice(0, -1).trimEnd() : normalized;
}

/** The terminator scan bounds the span; a following clause location only tightens it. */
function spanEndIndex(sql: string, startIndex: number, boundaries: readonly number[]): number {
  let end = terminatorIndex(sql, startIndex);
  for (const boundary of boundaries) {
    if (boundary < 0) continue;
    const index = byteOffsetToUtf16(sql, boundary);
    if (index > startIndex && index < end) end = index;
  }
  return end;
}

/** Extracts a DEFAULT expression, starting just past the `DEFAULT` keyword. */
function extractDefaultText(
  sql: string,
  constraint: Constraint,
  boundaries: readonly number[],
): string | undefined {
  const keyword = constraint.location;
  if (keyword === undefined || keyword < 0) return undefined;
  const startIndex = skipTrivia(sql, byteOffsetToUtf16(sql, keyword + DEFAULT_KEYWORD.length));
  return extractSourceText(sql, startIndex, boundaries);
}

/**
 * Drops comments outside quoted spans and whitespace-normalizes; `numeric(12, 2)` reads
 * `numeric(12,2)`. The default-expression and `COLLATE` readers share it, and the catalog
 * mapper imports it for the default expressions `pg_get_expr` renders, so both sides of the
 * dump-import congruence bar normalize identically. Exported for that sharing, deliberately
 * not re-exported from `index.ts`.
 */
export function normalizeSourceText(text: string): string {
  let normalized = '';
  let pendingSpace = false;
  let index = 0;

  const appendSpace = (): void => {
    const last = normalized.at(-1);
    if (
      pendingSpace &&
      last !== undefined &&
      last !== '(' &&
      last !== '[' &&
      last !== '.' &&
      last !== ','
    ) {
      normalized += ' ';
    }
    pendingSpace = false;
  };

  while (index < text.length) {
    const character = text[index]!;

    if (character === "'" || character === '"') {
      appendSpace();
      const end = quotedSpanEnd(text, index);
      normalized += text.slice(index, end);
      index = end;
      continue;
    }

    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        appendSpace();
        normalized += text.slice(index, end);
        index = end;
        continue;
      }
    }

    if (character === '-' && text[index + 1] === '-') {
      pendingSpace = true;
      index = lineCommentEnd(text, index);
      continue;
    }

    if (character === '/' && text[index + 1] === '*') {
      pendingSpace = true;
      index = blockCommentEnd(text, index);
      continue;
    }

    if (isWhitespaceCharacter(character)) {
      pendingSpace = true;
      index += 1;
      continue;
    }

    if (
      character === ',' ||
      character === ')' ||
      character === ']' ||
      character === '.' ||
      character === ';'
    ) {
      normalized = normalized.replace(/\s+$/, '');
      normalized += character;
      pendingSpace = false;
      index += 1;
      continue;
    }

    if (character === '(' || character === '[') {
      normalized = normalized.replace(/\s+$/, '');
      normalized += character;
      pendingSpace = false;
      index += 1;
      continue;
    }

    appendSpace();
    normalized += character;
    index += 1;
  }

  return normalized.trim();
}

/** Index of the first top-level `,`, `)`, or `;` at or after `startIndex`, or the end of text. */
function terminatorIndex(text: string, startIndex: number): number {
  let index = startIndex;
  let depth = 0;
  while (index < text.length) {
    const character = text[index]!;

    if (character === "'" || character === '"') {
      index = quotedSpanEnd(text, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(text, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && text[index + 1] === '-') {
      index = lineCommentEnd(text, index);
      continue;
    }
    if (character === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index);
      continue;
    }
    if (character === '(' || character === '[') {
      depth += 1;
    } else if (character === ')' || character === ']') {
      if (depth === 0) return index;
      depth -= 1;
    } else if ((character === ',' || character === ';') && depth === 0) {
      return index;
    }
    index += 1;
  }
  return text.length;
}

/** Index of the line break ending a `--` comment that starts at `index`, or the end of text. */
function lineCommentEnd(text: string, index: number): number {
  let cursor = index + 2;
  while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1;
  return cursor;
}

/** Index just past a possibly nested block comment starting at `index`, or the end of text. */
function blockCommentEnd(text: string, index: number): number {
  let depth = 0;
  let cursor = index;
  while (cursor < text.length) {
    if (text.startsWith('/*', cursor)) {
      depth += 1;
      cursor += 2;
      continue;
    }
    if (text.startsWith('*/', cursor)) {
      depth -= 1;
      cursor += 2;
      if (depth === 0) return cursor;
      continue;
    }
    cursor += 1;
  }
  return text.length;
}

/** Index just past the quoted span starting at `index` (a `'` or `"`), or the end of text. */
function quotedSpanEnd(text: string, index: number): number {
  const quote = text[index];
  const escapes = quote === "'" && hasEscapePrefix(text, index);
  let cursor = index + 1;
  while (cursor < text.length) {
    const character = text[cursor]!;
    if (escapes && character === '\\') {
      cursor += 2;
      continue;
    }
    if (character === quote) {
      if (text[cursor + 1] === quote) {
        cursor += 2;
        continue;
      }
      return cursor + 1;
    }
    cursor += 1;
  }
  return text.length;
}

/** Mirrors the preprocessor's quote rule: `E'…'` / `U&'…'` enable backslash escapes. */
function hasEscapePrefix(text: string, quoteIndex: number): boolean {
  const beforeQuote = text[quoteIndex - 1];
  if (beforeQuote === 'E' || beforeQuote === 'e') {
    return !IDENTIFIER_CHARACTER.test(text[quoteIndex - 2] ?? '');
  }
  if (beforeQuote !== '&') return false;
  const beforeAmpersand = text[quoteIndex - 2];
  if (beforeAmpersand !== 'U' && beforeAmpersand !== 'u') return false;
  return !IDENTIFIER_CHARACTER.test(text[quoteIndex - 3] ?? '');
}

function matchDollarDelimiter(text: string, index: number): string | null {
  DOLLAR_QUOTE.lastIndex = index;
  return DOLLAR_QUOTE.exec(text)?.[0] ?? null;
}

/** Index just past a dollar-quoted span starting at `index`, or `null` when none starts there. */
function dollarQuotedEnd(text: string, index: number): number | null {
  const delimiter = matchDollarDelimiter(text, index);
  if (delimiter === null) return null;
  const close = text.indexOf(delimiter, index + delimiter.length);
  return close === -1 ? text.length : close + delimiter.length;
}

/** True when `keyword` (uppercase) sits at `index` as a whole word. */
function isKeywordAt(text: string, index: number, keyword: string): boolean {
  if (text.slice(index, index + keyword.length).toUpperCase() !== keyword) return false;
  if (IDENTIFIER_CHARACTER.test(text[index - 1] ?? '')) return false;
  return !IDENTIFIER_CHARACTER.test(text[index + keyword.length] ?? '');
}

/**
 * Index just past the `SET DEFAULT` keyword pair at or after `from`, or `null` when there is
 * none at or after it. Anchoring here keeps the written expression intact — including
 * type-prefixed literals and wrapping parentheses, whose AST locations point inside the
 * expression or are unknown.
 */
function findSetDefaultExpressionStart(sql: string, from: number): number | null {
  let index = from;
  while (index < sql.length) {
    const character = sql[index]!;

    if (character === "'" || character === '"') {
      index = quotedSpanEnd(sql, index);
      continue;
    }
    if (character === '$') {
      const end = dollarQuotedEnd(sql, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (character === '-' && sql[index + 1] === '-') {
      index = lineCommentEnd(sql, index);
      continue;
    }
    if (character === '/' && sql[index + 1] === '*') {
      index = blockCommentEnd(sql, index);
      continue;
    }
    if (isKeywordAt(sql, index, 'SET')) {
      const defaultIndex = skipTrivia(sql, index + 'SET'.length);
      if (isKeywordAt(sql, defaultIndex, DEFAULT_KEYWORD)) {
        return skipTrivia(sql, defaultIndex + DEFAULT_KEYWORD.length);
      }
    }
    index += 1;
  }
  return null;
}

function skipTrivia(text: string, from: number): number {
  let index = from;
  for (;;) {
    while (index < text.length && isWhitespaceCharacter(text[index]!)) index += 1;
    if (text.startsWith('/*', index)) {
      index = blockCommentEnd(text, index);
      continue;
    }
    if (text.startsWith('--', index)) {
      index = lineCommentEnd(text, index);
      continue;
    }
    return index;
  }
}

function isWhitespaceCharacter(character: string): boolean {
  return /\s/.test(character);
}

/** PostgreSQL's AST locations are UTF-8 byte offsets; map one to a UTF-16 string index. */
function byteOffsetToUtf16(text: string, byteOffset: number): number {
  let bytes = 0;
  let index = 0;
  while (index < text.length && bytes < byteOffset) {
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) break;
    bytes += utf8ByteLength(codePoint);
    index += codePoint > 0xffff ? 2 : 1;
  }
  return index;
}

function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}
