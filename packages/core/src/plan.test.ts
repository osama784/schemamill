import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assertNever,
  canonicalDefaultPrivileges,
  canonicalIntType,
  compareGrants,
  diff,
  effectiveIdentity,
  effectiveSequence,
  indexElementsKey,
  plan,
  ProgrammableDependencyError,
  RoutineReplaceError,
  SequenceOwnershipError,
  sequenceTypeBounds,
  sequenceTypeChange,
} from './index.ts';
import type { Identity, IdentityInput } from './identity.ts';
import type {
  Change,
  ColumnFieldChange,
  ExtensionFieldChange,
  IdentityChange,
  IdentityFieldChange,
  SequenceFieldChange,
  TableChange,
} from './diff.ts';
import type { SequenceOptions } from './sequence.ts';
import type {
  CheckConstraint,
  Column,
  ColumnAttributes,
  DefaultPrivilege,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  Grant,
  Index,
  IndexElement,
  Model,
  Policy,
  PrimaryKey,
  ProgrammableObjectIdentity,
  RowLevelSecurity,
  Routine,
  RoutinePrivilege,
  RoutineReference,
  Rule,
  Sequence,
  SequenceIdentity,
  SequenceOwner,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  UnsupportedFormTarget,
  View,
  ViewDependency,
  ViewOutputColumn,
} from './model.ts';
import type {
  ChangeApplication,
  CommentTarget,
  ObjectPrivilegeTarget,
  Step,
  TransactionGroup,
} from './plan.ts';
import {
  applyChange,
  emptyChangeApplication,
  groupSteps,
  orderProgrammableKeys,
  TRANSACTIONAL,
} from './plan.ts';

/**
 * Tests for the migration plan: the thirteen global phases and their lettered inserts with the
 * eighteen table phases at their center, dependency-ordered table drops, cycle breaking, primary-key changes that set
 * surviving foreign keys aside, sequence ownership detaches and drop suppression, identity
 * drops, additions, alters and conversions, transaction grouping, determinism, and a
 * dependency-invariant simulator run over hand-built cases and seeded pseudo-random model
 * pairs. Builders keep the fixtures small; expected values are complete steps, asserted with
 * `deepStrictEqual`.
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

/** A canonical policy: `FOR ALL`, permissive, `PUBLIC`, and no expressions unless stated. */
const policy = (name: string, fields: Partial<Omit<Policy, 'name'>> = {}): Policy => ({
  name,
  command: 'all',
  permissive: true,
  roles: [],
  ...fields,
});

interface TableParts {
  schema?: string;
  columns?: readonly Column[];
  primaryKey?: PrimaryKey;
  foreignKeys?: readonly ForeignKey[];
  uniqueConstraints?: readonly UniqueConstraint[];
  checkConstraints?: readonly CheckConstraint[];
  exclusionConstraints?: readonly ExclusionConstraint[];
  indexes?: readonly Index[];
  policies?: readonly Policy[];
  rowLevelSecurity?: RowLevelSecurity;
  persistence?: TablePersistence;
  partition?: Table['partition'];
  partitionOf?: Table['partitionOf'];
  partitionDetach?: Table['partitionDetach'];
  unsupportedForms?: Table['unsupportedForms'];
  comment?: string;
}

/** A table with the given identity: empty unless parts are supplied. */
const table = (name: string, parts: TableParts = {}): Table => ({
  schema: parts.schema ?? 'public',
  name,
  columns: parts.columns ?? [],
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
  ...(parts.persistence === undefined ? {} : { persistence: parts.persistence }),
  ...(parts.partition === undefined ? {} : { partition: parts.partition }),
  ...(parts.partitionOf === undefined ? {} : { partitionOf: parts.partitionOf }),
  ...(parts.partitionDetach === undefined ? {} : { partitionDetach: parts.partitionDetach }),
  ...(parts.unsupportedForms === undefined ? {} : { unsupportedForms: parts.unsupportedForms }),
  ...(parts.comment === undefined ? {} : { comment: parts.comment }),
});

/** A table with an `integer` primary key column `id` and the given extra members. */
const idTable = (
  name: string,
  columns: readonly Column[] = [],
  foreignKeys: readonly ForeignKey[] = [],
): Table =>
  table(name, {
    columns: [column('id', { type: 'integer', notNull: true }), ...columns],
    primaryKey: { name: `${name}_pkey`, columns: ['id'] },
    foreignKeys,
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

/** A named foreign key on `columnName` referencing the `id` column of table `to`. */
const idForeignKey = (from: string, columnName: string, to: string): ForeignKey =>
  foreignKey([columnName], identity(to), {
    name: `${from}_${columnName}_fkey`,
    referencedColumns: ['id'],
  });

/** A unique constraint on `columns`: unnamed unless overridden. */
const uniqueConstraint = (
  columns: readonly string[],
  rest: Partial<Omit<UniqueConstraint, 'columns'>> = {},
): UniqueConstraint => ({ columns, ...rest });

/** A check constraint on `expression`: unnamed unless overridden. */
const checkConstraint = (
  expression: string,
  rest: Partial<Omit<CheckConstraint, 'expression'>> = {},
): CheckConstraint => ({ expression, ...rest });

/** An exclusion constraint on `elements`: unnamed unless overridden. */
const exclusionConstraint = (
  elements: string,
  rest: Partial<Omit<ExclusionConstraint, 'elements'>> = {},
): ExclusionConstraint => ({ elements, ...rest });

/** A non-unique index on `columns`: unnamed unless overridden. */
const index = (columns: readonly string[], rest: Partial<Omit<Index, 'columns'>> = {}): Index => ({
  unique: false,
  columns,
  ...rest,
});

/** A model of the given tables. */
const model = (...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views: [],
  extensions: [],
});

/**
 * A sequence named `name`: ascending defaults in range for its data type unless overridden. The
 * default maximum follows `dataType`, so an `integer` sequence gets the integer maximum.
 */
const sequence = (
  name: string,
  fields: Partial<Omit<Sequence, 'schema' | 'name'>> = {},
  schema = 'public',
): Sequence => ({
  schema,
  name,
  dataType: 'bigint',
  increment: '1',
  minValue: '1',
  maxValue: sequenceTypeBounds(fields.dataType ?? 'bigint').maxValue,
  start: '1',
  cache: '1',
  cycle: false,
  ...fields,
});

/** An owner of table `table`'s column `column`, `public` unless a schema is given. */
const owner = (table: string, column: string, schema = 'public'): SequenceOwner => ({
  table: { schema, name: table },
  column,
});

/** An effective identity for an `integer` column, `GENERATED ALWAYS` unless overridden. */
const identityColumn = (fields: Partial<IdentityInput> = {}): Identity =>
  effectiveIdentity('integer', { generated: 'always', ...fields });

/** A copy of `value` without its `ownedBy`, the shape `create-sequence` steps carry. */
const unowned = (value: Sequence): Sequence => ({
  schema: value.schema,
  name: value.name,
  dataType: value.dataType,
  increment: value.increment,
  minValue: value.minValue,
  maxValue: value.maxValue,
  start: value.start,
  cache: value.cache,
  cycle: value.cycle,
});

/** A model of the given sequences, with no tables unless they are supplied. */
const sequenceModel = (sequences: readonly Sequence[], ...tables: Table[]): Model => ({
  tables,
  sequences,
  views: [],
  extensions: [],
});

/** A view named `name`: plain with a `SELECT 1` definition unless overridden. */
const view = (
  name: string,
  fields: Partial<Omit<View, 'schema' | 'name'>> = {},
  schema = 'public',
): View => ({
  schema,
  name,
  materialized: false,
  definition: 'SELECT 1',
  ...fields,
});

/** Output columns from `[name, type]` pairs, in order. */
const viewColumns = (...pairs: readonly (readonly [string, string])[]): ViewOutputColumn[] =>
  pairs.map(([name, type]) => ({ name, type }));

/** A model of the given views, with no tables or sequences unless they are supplied. */
const viewModel = (views: readonly View[], ...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views,
  extensions: [],
});

/** An extension named `name`: installed in `public` unless overridden. */
const extension = (name: string, fields: Partial<Omit<Extension, 'name'>> = {}): Extension => ({
  name,
  schema: 'public',
  ...fields,
});

/** A model of the given extensions, with no tables, sequences, or views. */
const extensionModel = (extensions: readonly Extension[], ...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views: [],
  extensions,
});

/** A routine named `name` in `public`: a volatile, non-strict invoker function with no args. */
const routine = (
  name: string,
  fields: Partial<Omit<Routine, 'schema' | 'name'>> = {},
  schema = 'public',
): Routine => ({
  schema,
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

/** A table-targeted `AFTER INSERT` trigger on `tableName`, calling routine `f` by default. */
const trigger = (
  tableName: string,
  name: string,
  fields: Partial<Omit<Trigger, 'table' | 'name'>> = {},
): Trigger => ({
  table: identity(tableName),
  name,
  timing: 'after',
  events: ['insert'],
  function: identity('f'),
  ...fields,
});

/** A `DO NOTHING` rule on `tableName`, `ON SELECT` unless overridden. */
const rule = (
  tableName: string,
  name: string,
  fields: Partial<Omit<Rule, 'table' | 'name'>> = {},
): Rule => ({
  table: identity(tableName),
  name,
  event: 'select',
  ...fields,
});

/** A model of the given programmable families, empty unless supplied. */
const programmableModel = (parts: {
  readonly tables?: readonly Table[];
  readonly routines?: readonly Routine[];
  readonly triggers?: readonly Trigger[];
  readonly rules?: readonly Rule[];
}): Model => ({
  tables: parts.tables ?? [],
  sequences: [],
  views: [],
  extensions: [],
  ...(parts.routines === undefined ? {} : { routines: parts.routines }),
  ...(parts.triggers === undefined ? {} : { triggers: parts.triggers }),
  ...(parts.rules === undefined ? {} : { rules: parts.rules }),
});

/**
 * Asserts that planning `baseline` to `target` yields exactly `expected`, in one transactional
 * group: every kind the tests that use this helper plan is transactional, and a plan of
 * `expected.length` steps is a single group. Plans that carry a concurrent index kind assert
 * their steps and groups directly instead.
 */
const assertPlan = (baseline: Model, target: Model, expected: readonly Step[]): void => {
  assert.deepStrictEqual(plan(baseline, target), {
    steps: expected,
    groups: expected.length === 0 ? [] : [{ start: 0, end: expected.length, transactional: true }],
  });
};

/** Freezes `value` and every object and array nested inside it. */
const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
};

/**
 * The dependency-invariant simulator. It replays a plan against the baseline's live tables,
 * columns, primary keys, and foreign keys and fails when a step would be illegal there:
 *
 * - a `drop-table` fails while another live table holds a live foreign key referencing it;
 * - a `drop-primary-key` fails while a live foreign key references one of the key's columns;
 * - a `drop-column` fails while a live foreign key uses the column or references it;
 * - an identity step must name a live column: `drop-identity` and `alter-identity` require a
 *   live identity, `add-identity` installs the step's descriptor, and `alter-identity` applies
 *   its field changes.
 * - a sequence step must name a live sequence: `create-sequence` requires it absent and
 *   ownerless, `drop-sequence` requires it present, and `alter-sequence` applies its field
 *   changes, checking a detach against the step's `before` owner and an attach target against
 *   a live table and column.
 * - `drop-table` and `drop-column` drop every live sequence still owned by the removed owner,
 *   mirroring the engine's ownership cascade.
 *
 * Add and alter steps update the simulated state, so the end state is compared with the target
 * table by table, constraint by constraint, and sequence by sequence. Every removed table must
 * be dropped exactly once, every added table created exactly once, and every added or removed
 * sequence created or dropped exactly once unless the owner's removal cascades it.
 */

/** The mutable shape of a model payload: the model types are readonly, the state is not. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** A live table in the simulated state: columns by name, plus its constraints. */
interface SimulatedTable {
  readonly columns: Map<string, Mutable<Column>>;
  primaryKey: Mutable<PrimaryKey> | undefined;
  readonly foreignKeys: Mutable<ForeignKey>[];
  readonly uniqueConstraints: Mutable<UniqueConstraint>[];
  readonly checkConstraints: Mutable<CheckConstraint>[];
  readonly exclusionConstraints: Mutable<ExclusionConstraint>[];
  readonly indexes: Mutable<Index>[];
  persistence: TablePersistence | undefined;
  owner: string | undefined;
  privileges: readonly Grant[] | undefined;
  comment: string | undefined;
}

/** The simulated database state: live tables by JSON-encoded identity, plus sequences and views. */
interface SimulatedState {
  readonly tables: Map<string, SimulatedTable>;
  readonly sequences: Map<string, Mutable<Sequence>>;
  readonly views: Map<string, Mutable<View>>;
  readonly extensions: Map<string, Mutable<Extension>>;
  readonly routines: Map<string, Mutable<Routine>>;
  readonly triggers: Map<string, Mutable<Trigger>>;
  readonly rules: Map<string, Mutable<Rule>>;
  readonly defaultPrivileges: Mutable<DefaultPrivilege>[];
}

/** The map key of a routine identity: schema, name, and canonical argument types. */
const routineKey = (identity: RoutineReference): string =>
  JSON.stringify([identity.schema, identity.name, identity.args]);

/** The map key of a table-targeted trigger or rule identity: target table, then name. */
const programmableKey = (identity: ProgrammableObjectIdentity): string =>
  JSON.stringify([identity.table.schema, identity.table.name, identity.name]);

/** The map key of a table identity; JSON keeps any characters unambiguous. */
const keyOf = (identity: TableIdentity): string => JSON.stringify([identity.schema, identity.name]);

/** The map key of an extension identity: its name alone, JSON-encoded. */
const extensionKey = (identity: { readonly name: string }): string =>
  JSON.stringify([identity.name]);

/** Whether both identities name the same table. */
const sameIdentity = (left: TableIdentity, right: TableIdentity): boolean =>
  left.schema === right.schema && left.name === right.name;

/** A copy of `primaryKey`, independent of the caller's model. */
const copyPrimaryKey = (primaryKey: PrimaryKey): Mutable<PrimaryKey> => ({
  ...primaryKey,
  columns: [...primaryKey.columns],
});

/** A copy of `foreignKey`, independent of the caller's model. */
const copyForeignKey = (foreignKey: ForeignKey): Mutable<ForeignKey> => ({
  ...foreignKey,
  columns: [...foreignKey.columns],
  referencedTable: { ...foreignKey.referencedTable },
  referencedColumns: [...foreignKey.referencedColumns],
});

/** A copy of `uniqueConstraint`, independent of the caller's payload. */
const copyUniqueConstraint = (uniqueConstraint: UniqueConstraint): Mutable<UniqueConstraint> => ({
  ...uniqueConstraint,
  columns: [...uniqueConstraint.columns],
});

/** A copy of `checkConstraint`, independent of the caller's payload. */
const copyCheckConstraint = (checkConstraint: CheckConstraint): Mutable<CheckConstraint> => ({
  ...checkConstraint,
});

/** A copy of `entry`, independent of the caller's payload. */
const copyIndex = (entry: Index): Mutable<Index> => ({
  ...entry,
  columns: [...entry.columns],
});

/** A copy of an identity descriptor, independent of the caller's payload. */
const copyIdentityDescriptor = (identity: Identity): Identity => ({
  ...identity,
  ...(identity.sequenceName === undefined ? {} : { sequenceName: { ...identity.sequenceName } }),
});

/** A copy of a column for the simulated state, with its identity descriptor copied too. */
const copyColumnState = (entry: Column): Mutable<Column> => ({
  ...entry,
  ...(entry.identity === undefined ? {} : { identity: copyIdentityDescriptor(entry.identity) }),
});

/** A copy of `sequence`, independent of the caller's payload, including its owner. */
const copySequenceState = (sequence: Sequence): Mutable<Sequence> => ({
  ...sequence,
  ...(sequence.ownedBy === undefined
    ? {}
    : { ownedBy: { table: { ...sequence.ownedBy.table }, column: sequence.ownedBy.column } }),
});

/** A structural key for a foreign key, comparing every field including absent ones. */
const foreignKeyKey = (foreignKey: ForeignKey): string =>
  JSON.stringify([
    foreignKey.name ?? null,
    foreignKey.columns,
    foreignKey.referencedTable.schema,
    foreignKey.referencedTable.name,
    foreignKey.referencedColumns,
    foreignKey.onUpdate ?? null,
    foreignKey.onDelete ?? null,
    foreignKey.enforcement ?? null,
    foreignKey.deferrable ?? null,
    foreignKey.initiallyDeferred ?? null,
  ]);

/** A structural key for a unique constraint, comparing name, columns, and deferrability. */
const uniqueConstraintKey = (uniqueConstraint: UniqueConstraint): string =>
  JSON.stringify([
    uniqueConstraint.name ?? null,
    uniqueConstraint.columns,
    uniqueConstraint.deferrable ?? null,
    uniqueConstraint.initiallyDeferred ?? null,
  ]);

/** A structural key for a check constraint, comparing name, expression, and enforcement. */
const checkConstraintKey = (checkConstraint: CheckConstraint): string =>
  JSON.stringify([
    checkConstraint.name ?? null,
    checkConstraint.expression,
    checkConstraint.enforcement ?? null,
  ]);

/** A structural key for an exclusion constraint, comparing every field but the comment. */
const exclusionConstraintKey = (entry: ExclusionConstraint): string =>
  JSON.stringify([
    entry.name ?? null,
    entry.elements,
    entry.accessMethod ?? null,
    entry.where ?? null,
    entry.deferrable ?? null,
    entry.initiallyDeferred ?? null,
  ]);

/** A structural key for an index; `concurrently` is apply metadata and excluded. */
const indexKey = (entry: Index): string =>
  JSON.stringify([
    entry.name ?? null,
    entry.unique,
    indexElementsKey(entry.columns),
    entry.include ?? null,
    entry.where ?? null,
  ]);

/** The simulated state of `model`. */
const stateOf = (model: Model): SimulatedState => {
  const tables = new Map<string, SimulatedTable>();
  for (const source of model.tables) {
    tables.set(keyOf(source), {
      columns: new Map(source.columns.map((entry) => [entry.name, copyColumnState(entry)])),
      primaryKey: source.primaryKey === undefined ? undefined : copyPrimaryKey(source.primaryKey),
      foreignKeys: source.foreignKeys.map(copyForeignKey),
      uniqueConstraints: source.uniqueConstraints.map(copyUniqueConstraint),
      checkConstraints: source.checkConstraints.map(copyCheckConstraint),
      exclusionConstraints: (source.exclusionConstraints ?? []).map((entry) => ({ ...entry })),
      indexes: source.indexes.map(copyIndex),
      persistence: source.persistence,
      owner: source.owner,
      privileges: source.privileges === undefined ? undefined : structuredClone(source.privileges),
      comment: source.comment,
    });
  }
  const sequences = new Map<string, Mutable<Sequence>>();
  for (const source of model.sequences) sequences.set(keyOf(source), copySequenceState(source));
  const views = new Map<string, Mutable<View>>();
  for (const source of model.views) views.set(keyOf(source), structuredClone(source));
  const extensions = new Map<string, Mutable<Extension>>();
  for (const source of model.extensions) extensions.set(extensionKey(source), { ...source });
  const routines = new Map<string, Mutable<Routine>>();
  for (const source of model.routines ?? [])
    routines.set(routineKey(source), structuredClone(source));
  const triggers = new Map<string, Mutable<Trigger>>();
  for (const source of model.triggers ?? [])
    triggers.set(programmableKey(source), structuredClone(source));
  const rules = new Map<string, Mutable<Rule>>();
  for (const source of model.rules ?? [])
    rules.set(programmableKey(source), structuredClone(source));
  const defaultPrivileges = (model.defaultPrivileges ?? []).map((entry) => structuredClone(entry));
  return { tables, sequences, views, extensions, routines, triggers, rules, defaultPrivileges };
};

/**
 * The columns a live foreign key references: its own list, or the referenced table's live
 * primary key when the source omitted them.
 */
const referencedColumnsOf = (foreignKey: ForeignKey, state: SimulatedState): readonly string[] => {
  if (foreignKey.referencedColumns.length > 0) return foreignKey.referencedColumns;
  return state.tables.get(keyOf(foreignKey.referencedTable))?.primaryKey?.columns ?? [];
};

/**
 * Applies one identity field change to `identity`, returning the altered descriptor; the model
 * type is readonly, so every clause produces a fresh object.
 */
const applyIdentityField = (identity: Identity, field: IdentityFieldChange): Identity => {
  switch (field.field) {
    case 'generated':
      return { ...identity, generated: field.after };
    case 'increment':
      return { ...identity, increment: field.after };
    case 'minValue':
      return { ...identity, minValue: field.after };
    case 'maxValue':
      return { ...identity, maxValue: field.after };
    case 'start':
      return { ...identity, start: field.after };
    case 'cache':
      return { ...identity, cache: field.after };
    case 'cycle':
      return { ...identity, cycle: field.after };
    default:
      return assertNever(field, 'identity field');
  }
};

/**
 * Drops every live sequence the engine's ownership cascade would drop with the removed owner:
 * `predicate` selects the live owners a removed table or column covered.
 */
const cascadeOwnedSequences = (
  state: SimulatedState,
  predicate: (ownedBy: SequenceOwner) => boolean,
): void => {
  for (const [key, sequence] of state.sequences) {
    if (sequence.ownedBy !== undefined && predicate(sequence.ownedBy)) state.sequences.delete(key);
  }
};

/**
 * Applies one emitted `ownedBy` field change to `sequence`: a detach (no `after`) requires the
 * live owner to deep-equal the step's `before`; an attach or re-own requires the live owner to
 * be absent or deep-equal `before`, and its target table and column to be live.
 */
const applySequenceOwner = (
  state: SimulatedState,
  sequence: Mutable<Sequence>,
  field: { readonly before?: SequenceOwner; readonly after?: SequenceOwner },
  key: string,
): void => {
  if (field.after === undefined) {
    assert.deepStrictEqual(
      sequence.ownedBy,
      field.before,
      `alter-sequence on ${key} must detach its live owner`,
    );
    delete sequence.ownedBy;
    return;
  }
  if (sequence.ownedBy !== undefined) {
    assert.deepStrictEqual(
      sequence.ownedBy,
      field.before,
      `alter-sequence on ${key} must start from its live owner`,
    );
  }
  const ownerTable = state.tables.get(keyOf(field.after.table));
  assert.ok(
    ownerTable !== undefined && ownerTable.columns.has(field.after.column),
    `alter-sequence on ${key} must own live column ${field.after.column}`,
  );
  sequence.ownedBy = {
    table: { schema: field.after.table.schema, name: field.after.table.name },
    column: field.after.column,
  };
};

/**
 * The live node a comment step names, failing the test when the target is not live. A node a
 * structural change recreated is matched by its structural key, so the step must target the
 * node the plan actually left behind.
 */
const commentTargetNode = (
  state: SimulatedState,
  target: CommentTarget,
): Mutable<{ comment?: string }> => {
  switch (target.kind) {
    case 'table': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on missing table ${key}`);
      return table;
    }
    case 'column': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on column of missing table ${key}`);
      const column = table.columns.get(target.column);
      assert.ok(column !== undefined, `comment on missing column ${target.column} of ${key}`);
      return column;
    }
    case 'identity-sequence': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on identity of missing table ${key}`);
      const column = table.columns.get(target.column);
      assert.ok(
        column !== undefined,
        `comment on identity of missing column ${target.column} of ${key}`,
      );
      const identity = column.identity as Mutable<Identity> | undefined;
      assert.ok(identity !== undefined, `comment on missing identity of ${key}.${target.column}`);
      if (identity.sequenceName !== undefined && target.sequenceName !== undefined) {
        assert.deepStrictEqual(
          identity.sequenceName,
          target.sequenceName,
          `comment on identity of ${key}.${target.column} must carry the live sequence name`,
        );
      }
      return {
        get comment(): string | undefined {
          return identity.comment;
        },
        set comment(value: string | undefined) {
          if (value === undefined) delete identity.comment;
          else identity.comment = value;
        },
      };
    }
    case 'not-null': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on not-null constraint of missing table ${key}`);
      const column = table.columns.get(target.column.name);
      assert.ok(
        column !== undefined,
        `comment on missing not-null constraint on ${key}.${target.column.name}`,
      );
      return {
        get comment(): string | undefined {
          return column.notNullComment;
        },
        set comment(value: string | undefined) {
          if (value === undefined) delete column.notNullComment;
          else column.notNullComment = value;
        },
      };
    }
    case 'sequence': {
      const key = keyOf(target.sequence);
      const sequence = state.sequences.get(key);
      assert.ok(sequence !== undefined, `comment on missing sequence ${key}`);
      return sequence;
    }
    case 'view': {
      const key = keyOf(target.view);
      const view = state.views.get(key);
      assert.ok(view !== undefined, `comment on missing view ${key}`);
      assert.equal(view.materialized, target.materialized, `comment on ${key} must carry its kind`);
      return view;
    }
    case 'view-column': {
      const key = keyOf(target.view);
      const view = state.views.get(key);
      assert.ok(view !== undefined, `comment on column of missing view ${key}`);
      const column = (view.columns ?? []).find((entry) => entry.name === target.column);
      assert.ok(column !== undefined, `comment on missing column ${target.column} of ${key}`);
      return {
        get comment(): string | undefined {
          return column.comment;
        },
        set comment(value: string | undefined) {
          const mutable = column as Mutable<ViewOutputColumn>;
          if (value === undefined) delete mutable.comment;
          else mutable.comment = value;
        },
      };
    }
    case 'extension': {
      const key = extensionKey(target.extension);
      const found = state.extensions.get(key);
      assert.ok(found !== undefined, `comment on missing extension ${key}`);
      return found;
    }
    case 'routine': {
      const key = routineKey(target.routine);
      const found = state.routines.get(key);
      assert.ok(found !== undefined, `comment on missing routine ${key}`);
      return found;
    }
    case 'trigger': {
      const key = programmableKey(target.trigger);
      const found = state.triggers.get(key);
      assert.ok(found !== undefined, `comment on missing trigger ${key}`);
      return found;
    }
    case 'rule': {
      const key = programmableKey(target.rule);
      const found = state.rules.get(key);
      assert.ok(found !== undefined, `comment on missing rule ${key}`);
      return found;
    }
    case 'index': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on index of missing table ${key}`);
      const found = table.indexes.find((entry) => indexKey(entry) === indexKey(target.index));
      assert.ok(found !== undefined, `comment on missing ${indexKey(target.index)} on ${key}`);
      return found;
    }
    case 'primary-key': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on primary key of missing table ${key}`);
      assert.ok(table.primaryKey !== undefined, `comment on missing primary key of ${key}`);
      assert.deepStrictEqual(
        table.primaryKey.columns,
        target.primaryKey.columns,
        `comment on a different primary key of ${key}`,
      );
      return table.primaryKey;
    }
    case 'unique-constraint': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on constraint of missing table ${key}`);
      const found = table.uniqueConstraints.find(
        (entry) => uniqueConstraintKey(entry) === uniqueConstraintKey(target.uniqueConstraint),
      );
      assert.ok(found !== undefined, `comment on missing unique constraint of ${key}`);
      return found;
    }
    case 'check-constraint': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on constraint of missing table ${key}`);
      const found = table.checkConstraints.find(
        (entry) => checkConstraintKey(entry) === checkConstraintKey(target.checkConstraint),
      );
      assert.ok(found !== undefined, `comment on missing check constraint of ${key}`);
      return found;
    }
    case 'foreign-key': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on constraint of missing table ${key}`);
      const found = table.foreignKeys.find(
        (entry) => foreignKeyKey(entry) === foreignKeyKey(target.foreignKey),
      );
      assert.ok(found !== undefined, `comment on missing foreign key of ${key}`);
      return found;
    }
    case 'exclusion-constraint': {
      const key = keyOf(target.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `comment on constraint of missing table ${key}`);
      const found = table.exclusionConstraints.find(
        (entry) =>
          exclusionConstraintKey(entry) === exclusionConstraintKey(target.exclusionConstraint),
      );
      assert.ok(found !== undefined, `comment on missing exclusion constraint of ${key}`);
      return found;
    }
  }
};

/** A live object whose role owner and grants a privilege step can change. */
interface PrivilegeNode {
  owner: string | undefined;
  privileges: readonly Grant[] | undefined;
}

/** The live table, sequence, or routine a privilege step addresses. */
const privilegeNode = (state: SimulatedState, object: ObjectPrivilegeTarget): PrivilegeNode => {
  switch (object.kind) {
    case 'table': {
      const node = state.tables.get(keyOf(object.table));
      assert.ok(node !== undefined, `privilege step on missing table ${keyOf(object.table)}`);
      return node;
    }
    case 'sequence': {
      const node = state.sequences.get(keyOf(object.sequence));
      assert.ok(node !== undefined, `privilege step on missing sequence ${keyOf(object.sequence)}`);
      return node as PrivilegeNode;
    }
    case 'routine': {
      const node = state.routines.get(routineKey(object.routine));
      assert.ok(
        node !== undefined,
        `privilege step on missing routine ${routineKey(object.routine)}`,
      );
      return node as PrivilegeNode;
    }
  }
};

/** The scope key of a default-privilege statement, ignoring its grants. */
const defaultPrivilegeScope = (privilege: DefaultPrivilege): string =>
  JSON.stringify([
    privilege.roles ?? null,
    privilege.schemas ?? null,
    privilege.objectType,
    privilege.kind,
  ]);

/** Applies one step to `state`, failing the test when the step is illegal there. */
const applyStep = (state: SimulatedState, step: Step): void => {
  switch (step.kind) {
    case 'create-schema':
      // Schemas are namespaces, not model state: the simulator tracks objects, not namespaces.
      return;
    case 'create-table': {
      const key = keyOf(step.table);
      assert.equal(state.tables.has(key), false, `create-table of live table ${key}`);
      state.tables.set(key, {
        columns: new Map(step.table.columns.map((entry) => [entry.name, copyColumnState(entry)])),
        primaryKey:
          step.table.primaryKey === undefined ? undefined : copyPrimaryKey(step.table.primaryKey),
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        exclusionConstraints: [],
        indexes: [],
        persistence: step.table.persistence,
        owner: step.table.owner,
        privileges:
          step.table.privileges === undefined ? undefined : structuredClone(step.table.privileges),
        comment: step.table.comment,
      });
      return;
    }
    case 'drop-table': {
      const key = keyOf(step.table);
      assert.ok(state.tables.has(key), `drop-table of missing table ${key}`);
      for (const [otherKey, other] of state.tables) {
        if (otherKey === key) continue;
        for (const foreignKey of other.foreignKeys) {
          assert.ok(
            !sameIdentity(foreignKey.referencedTable, step.table),
            `drop-table ${key} while live ${foreignKeyKey(foreignKey)} on ${otherKey} references it`,
          );
        }
      }
      state.tables.delete(key);
      cascadeOwnedSequences(state, (ownedBy) => sameIdentity(ownedBy.table, step.table));
      return;
    }
    case 'drop-foreign-key': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-foreign-key on missing table ${key}`);
      const index = table.foreignKeys.findIndex(
        (candidate) => foreignKeyKey(candidate) === foreignKeyKey(step.foreignKey),
      );
      assert.notEqual(
        index,
        -1,
        `drop-foreign-key of missing ${foreignKeyKey(step.foreignKey)} on ${key}`,
      );
      table.foreignKeys.splice(index, 1);
      return;
    }
    case 'drop-primary-key': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-primary-key on missing table ${key}`);
      assert.deepStrictEqual(
        table.primaryKey,
        step.primaryKey,
        `drop-primary-key on ${key} that does not carry that primary key`,
      );
      for (const [otherKey, other] of state.tables) {
        for (const foreignKey of other.foreignKeys) {
          if (!sameIdentity(foreignKey.referencedTable, step.table)) continue;
          const referenced = referencedColumnsOf(foreignKey, state);
          for (const column of step.primaryKey.columns) {
            assert.ok(
              !referenced.includes(column),
              `drop-primary-key on ${key} while live ${foreignKeyKey(foreignKey)} on ${otherKey} references it`,
            );
          }
        }
      }
      table.primaryKey = undefined;
      return;
    }
    case 'drop-column': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-column on missing table ${key}`);
      assert.ok(
        table.columns.has(step.column.name),
        `drop-column of missing ${step.column.name} on ${key}`,
      );
      for (const [otherKey, other] of state.tables) {
        for (const foreignKey of other.foreignKeys) {
          const uses = otherKey === key && foreignKey.columns.includes(step.column.name);
          const references =
            sameIdentity(foreignKey.referencedTable, step.table) &&
            referencedColumnsOf(foreignKey, state).includes(step.column.name);
          assert.ok(
            !uses && !references,
            `drop-column ${step.column.name} on ${key} while live ${foreignKeyKey(foreignKey)} on ${otherKey} depends on it`,
          );
        }
      }
      table.columns.delete(step.column.name);
      cascadeOwnedSequences(
        state,
        (ownedBy) => sameIdentity(ownedBy.table, step.table) && ownedBy.column === step.column.name,
      );
      return;
    }
    case 'add-column': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-column on missing table ${key}`);
      assert.equal(
        table.columns.has(step.column.name),
        false,
        `add-column of live ${step.column.name} on ${key}`,
      );
      table.columns.set(step.column.name, copyColumnState(step.column));
      return;
    }
    case 'alter-column': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `alter-column on missing table ${key}`);
      const altered = table.columns.get(step.name);
      assert.ok(altered !== undefined, `alter-column of missing ${step.name} on ${key}`);
      for (const field of step.fields) {
        switch (field.field) {
          case 'type':
            altered.type = field.after;
            break;
          case 'notNull':
            altered.notNull = field.after;
            break;
          case 'notNullName':
            // The plan consumes a name-involved change into drop-not-null/add-not-null steps,
            // so an alter-column must never carry one; reaching here is a plan defect.
            assert.fail(`alter-column on ${step.name} on ${key} must not carry a not-null name`);
            break;
          case 'default':
            if (field.after === undefined) delete altered.default;
            else altered.default = field.after;
            break;
          case 'generated':
            if (field.after === undefined) delete altered.generated;
            else altered.generated = { ...field.after };
            break;
          case 'collation':
            if (field.after === undefined) delete altered.collation;
            else altered.collation = field.after;
            break;
          case 'storage':
            if (field.after === undefined) delete altered.storage;
            else altered.storage = field.after;
            break;
          case 'compression':
            if (field.after === undefined) delete altered.compression;
            else altered.compression = field.after;
            break;
          case 'statisticsTarget':
            if (field.after === undefined) delete altered.statisticsTarget;
            else altered.statisticsTarget = field.after;
            break;
          default:
            // `case 'default':` above is the column field named 'default'; this `default:` is
            // the exhaustiveness guard and neither shadows the other.
            assertNever(field, 'column field');
        }
      }
      return;
    }
    case 'drop-not-null': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-not-null on missing table ${key}`);
      const altered = table.columns.get(step.column);
      assert.ok(altered !== undefined, `drop-not-null of missing ${step.column} on ${key}`);
      assert.equal(altered.notNull, true, `drop-not-null of nullable ${step.column} on ${key}`);
      assert.equal(
        altered.notNullName,
        step.name,
        `drop-not-null of ${step.column} on ${key} must carry the live name`,
      );
      altered.notNull = false;
      delete altered.notNullName;
      return;
    }
    case 'add-not-null': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-not-null on missing table ${key}`);
      const altered = table.columns.get(step.column);
      assert.ok(altered !== undefined, `add-not-null of missing ${step.column} on ${key}`);
      assert.equal(altered.notNull, false, `add-not-null of NOT NULL ${step.column} on ${key}`);
      assert.equal(
        altered.notNullName,
        undefined,
        `add-not-null of ${step.column} on ${key} must start unnamed`,
      );
      altered.notNull = true;
      if (step.name !== undefined) altered.notNullName = step.name;
      return;
    }
    case 'alter-storage-parameters': {
      // Storage parameters are not part of the structural state the simulator compares.
      return;
    }
    case 'alter-persistence': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `alter-persistence on missing table ${key}`);
      table.persistence = step.persistence;
      return;
    }
    case 'add-identity': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-identity on missing table ${key}`);
      const altered = table.columns.get(step.name);
      assert.ok(altered !== undefined, `add-identity on missing ${step.name} on ${key}`);
      altered.identity = copyIdentityDescriptor(step.identity);
      return;
    }
    case 'drop-identity': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-identity on missing table ${key}`);
      const altered = table.columns.get(step.name);
      assert.ok(altered !== undefined, `drop-identity on missing ${step.name} on ${key}`);
      assert.ok(
        altered.identity !== undefined,
        `drop-identity on identity-less ${step.name} on ${key}`,
      );
      delete altered.identity;
      return;
    }
    case 'alter-identity': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `alter-identity on missing table ${key}`);
      const altered = table.columns.get(step.name);
      assert.ok(altered !== undefined, `alter-identity on missing ${step.name} on ${key}`);
      let identity = altered.identity;
      assert.ok(identity !== undefined, `alter-identity on identity-less ${step.name} on ${key}`);
      for (const field of step.fields) identity = applyIdentityField(identity, field);
      altered.identity = identity;
      return;
    }
    case 'add-primary-key': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-primary-key on missing table ${key}`);
      assert.equal(
        table.primaryKey,
        undefined,
        `add-primary-key on ${key} that already carries one`,
      );
      table.primaryKey = copyPrimaryKey(step.primaryKey);
      return;
    }
    case 'add-foreign-key': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-foreign-key on missing table ${key}`);
      const referencedKey = keyOf(step.foreignKey.referencedTable);
      const referenced = state.tables.get(referencedKey);
      assert.ok(
        referenced !== undefined,
        `add-foreign-key on ${key} referencing missing table ${referencedKey}`,
      );
      const referencedColumns =
        step.foreignKey.referencedColumns.length > 0
          ? step.foreignKey.referencedColumns
          : (referenced.primaryKey?.columns ?? []);
      for (const name of referencedColumns) {
        assert.ok(
          referenced.columns.has(name),
          `add-foreign-key on ${key} referencing missing column ${name} on ${referencedKey}`,
        );
      }
      table.foreignKeys.push(copyForeignKey(step.foreignKey));
      return;
    }
    case 'add-unique-constraint': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-unique-constraint on missing table ${key}`);
      for (const name of step.uniqueConstraint.columns) {
        assert.ok(
          table.columns.has(name),
          `add-unique-constraint on ${key} covering missing column ${name}`,
        );
      }
      const constraintKey = uniqueConstraintKey(step.uniqueConstraint);
      assert.ok(
        !table.uniqueConstraints.some((entry) => uniqueConstraintKey(entry) === constraintKey),
        `add-unique-constraint of live ${constraintKey} on ${key}`,
      );
      table.uniqueConstraints.push(copyUniqueConstraint(step.uniqueConstraint));
      return;
    }
    case 'drop-unique-constraint': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-unique-constraint on missing table ${key}`);
      const found = table.uniqueConstraints.findIndex(
        (entry) => uniqueConstraintKey(entry) === uniqueConstraintKey(step.uniqueConstraint),
      );
      assert.notEqual(
        found,
        -1,
        `drop-unique-constraint of missing ${uniqueConstraintKey(step.uniqueConstraint)} on ${key}`,
      );
      table.uniqueConstraints.splice(found, 1);
      return;
    }
    case 'add-check-constraint': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-check-constraint on missing table ${key}`);
      const constraintKey = checkConstraintKey(step.checkConstraint);
      assert.ok(
        !table.checkConstraints.some((entry) => checkConstraintKey(entry) === constraintKey),
        `add-check-constraint of live ${constraintKey} on ${key}`,
      );
      table.checkConstraints.push(copyCheckConstraint(step.checkConstraint));
      return;
    }
    case 'drop-check-constraint': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-check-constraint on missing table ${key}`);
      const found = table.checkConstraints.findIndex(
        (entry) => checkConstraintKey(entry) === checkConstraintKey(step.checkConstraint),
      );
      assert.notEqual(
        found,
        -1,
        `drop-check-constraint of missing ${checkConstraintKey(step.checkConstraint)} on ${key}`,
      );
      table.checkConstraints.splice(found, 1);
      return;
    }
    case 'add-exclusion-constraint': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `add-exclusion-constraint on missing table ${key}`);
      assert.ok(
        !table.exclusionConstraints.some(
          (entry) =>
            exclusionConstraintKey(entry) === exclusionConstraintKey(step.exclusionConstraint),
        ),
        `add-exclusion-constraint of live ${exclusionConstraintKey(step.exclusionConstraint)} on ${key}`,
      );
      table.exclusionConstraints.push({ ...step.exclusionConstraint });
      return;
    }
    case 'drop-exclusion-constraint': {
      const key = keyOf(step.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `drop-exclusion-constraint on missing table ${key}`);
      const found = table.exclusionConstraints.findIndex(
        (entry) =>
          exclusionConstraintKey(entry) === exclusionConstraintKey(step.exclusionConstraint),
      );
      assert.notEqual(
        found,
        -1,
        `drop-exclusion-constraint of missing ${exclusionConstraintKey(step.exclusionConstraint)} on ${key}`,
      );
      table.exclusionConstraints.splice(found, 1);
      return;
    }
    case 'create-index':
    case 'create-index-concurrently': {
      if (step.owner.kind === 'materialized-view') {
        const key = keyOf(step.owner.view);
        const view = state.views.get(key);
        assert.ok(view !== undefined, `${step.kind} on missing view ${key}`);
        assert.equal(view.materialized, true, `${step.kind} on plain view ${key}`);
        const entryKey = indexKey(step.index);
        const indexes = view.indexes ?? [];
        assert.ok(
          !indexes.some((entry) => indexKey(entry) === entryKey),
          `${step.kind} of live ${entryKey} on ${key}`,
        );
        view.indexes = [...indexes, copyIndex(step.index)];
        return;
      }
      const key = keyOf(step.owner.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `${step.kind} on missing table ${key}`);
      for (const element of step.index.columns) {
        if (typeof element !== 'string') continue;
        assert.ok(
          table.columns.has(element),
          `${step.kind} on ${key} covering missing column ${element}`,
        );
      }
      const entryKey = indexKey(step.index);
      assert.ok(
        !table.indexes.some((entry) => indexKey(entry) === entryKey),
        `${step.kind} of live ${entryKey} on ${key}`,
      );
      table.indexes.push(copyIndex(step.index));
      return;
    }
    case 'drop-index':
    case 'drop-index-concurrently': {
      if (step.owner.kind === 'materialized-view') {
        const key = keyOf(step.owner.view);
        const view = state.views.get(key);
        assert.ok(view !== undefined, `${step.kind} on missing view ${key}`);
        const indexes = [...(view.indexes ?? [])];
        const found = indexes.findIndex((entry) => indexKey(entry) === indexKey(step.index));
        assert.notEqual(found, -1, `${step.kind} of missing ${indexKey(step.index)} on ${key}`);
        indexes.splice(found, 1);
        if (indexes.length === 0) delete view.indexes;
        else view.indexes = indexes;
        return;
      }
      const key = keyOf(step.owner.table);
      const table = state.tables.get(key);
      assert.ok(table !== undefined, `${step.kind} on missing table ${key}`);
      const found = table.indexes.findIndex((entry) => indexKey(entry) === indexKey(step.index));
      assert.notEqual(found, -1, `${step.kind} of missing ${indexKey(step.index)} on ${key}`);
      table.indexes.splice(found, 1);
      return;
    }
    case 'create-sequence': {
      const key = keyOf(step.sequence);
      assert.equal(state.sequences.has(key), false, `create-sequence of live ${key}`);
      assert.equal(
        step.sequence.ownedBy,
        undefined,
        `create-sequence ${key} must carry an ownerless payload`,
      );
      state.sequences.set(key, copySequenceState(step.sequence));
      return;
    }
    case 'drop-sequence': {
      const key = keyOf(step.sequence);
      assert.ok(state.sequences.has(key), `drop-sequence of missing ${key}`);
      state.sequences.delete(key);
      return;
    }
    case 'alter-sequence': {
      const key = keyOf(step.sequence);
      const altered = state.sequences.get(key);
      assert.ok(altered !== undefined, `alter-sequence on missing ${key}`);
      for (const field of step.fields) {
        switch (field.field) {
          case 'ownedBy':
            applySequenceOwner(state, altered, field, key);
            break;
          case 'dataType': {
            // The engine's `AS` change rewrites a bound equal to the old type's bound to the
            // new type's before the step's explicit option clauses land, so a plan may omit a
            // bound the conversion moves.
            const converted = sequenceTypeChange(
              altered.dataType,
              altered.minValue,
              altered.maxValue,
              field.after,
            );
            altered.dataType = field.after;
            if (converted.resetMin) altered.minValue = converted.minValue;
            if (converted.resetMax) altered.maxValue = converted.maxValue;
            break;
          }
          case 'increment':
            altered.increment = field.after;
            break;
          case 'minValue':
            altered.minValue = field.after;
            break;
          case 'maxValue':
            altered.maxValue = field.after;
            break;
          case 'start':
            altered.start = field.after;
            break;
          case 'cache':
            altered.cache = field.after;
            break;
          case 'cycle':
            altered.cycle = field.after;
            break;
          case 'owner':
            assert.equal(altered.owner, field.before, `owner of ${keyOf(step.sequence)}`);
            altered.owner = field.after;
            break;
          case 'privileges':
            assert.deepStrictEqual(
              altered.privileges ?? [],
              field.before ?? [],
              `privileges of ${keyOf(step.sequence)}`,
            );
            altered.privileges =
              field.after === undefined ? undefined : structuredClone(field.after);
            break;
          default:
            assertNever(field, 'sequence field');
        }
      }
      return;
    }
    case 'create-view':
    case 'replace-view': {
      const key = keyOf(step.view);
      const live = state.views.get(key);
      if (step.kind === 'create-view') {
        assert.equal(live, undefined, `create-view of live view ${key}`);
      } else {
        assert.ok(live !== undefined, `replace-view of missing view ${key}`);
        assert.equal(live.materialized, step.view.materialized, `replace-view of ${key} kind`);
      }
      // CREATE MATERIALIZED VIEW never creates its indexes; separate index steps populate
      // the simulated array so a view's final state matches the target model.
      state.views.set(key, {
        ...structuredClone(step.view),
        ...(step.view.indexes === undefined ? {} : { indexes: [] }),
      });
      return;
    }
    case 'drop-view': {
      const key = keyOf(step.view);
      const live = state.views.get(key);
      assert.ok(live !== undefined, `drop-view of missing view ${key}`);
      assert.equal(live.materialized, step.materialized, `drop-view of ${key} must carry its kind`);
      state.views.delete(key);
      return;
    }
    case 'create-extension': {
      const key = extensionKey(step.extension);
      assert.equal(state.extensions.has(key), false, `create-extension of live extension ${key}`);
      state.extensions.set(key, { ...step.extension });
      return;
    }
    case 'alter-extension': {
      const key = extensionKey(step.extension);
      const live = state.extensions.get(key);
      assert.ok(live !== undefined, `alter-extension of missing extension ${key}`);
      for (const field of step.fields) {
        if (field.field !== 'schema') assertNever(field as never, 'extension field');
        assert.equal(
          live.schema,
          field.before,
          `alter-extension on ${key} must start from its live schema`,
        );
        live.schema = field.after;
      }
      return;
    }
    case 'drop-extension': {
      const key = extensionKey(step.extension);
      assert.ok(state.extensions.has(key), `drop-extension of missing extension ${key}`);
      state.extensions.delete(key);
      return;
    }
    case 'alter-owner': {
      privilegeNode(state, step.object).owner = step.owner;
      return;
    }
    case 'grant': {
      const node = privilegeNode(state, step.object);
      const grants = node.privileges === undefined ? [] : [...node.privileges];
      assert.equal(
        grants.some((grant) => JSON.stringify(grant) === JSON.stringify(step.grant)),
        false,
        `grant of an already-held privilege on ${JSON.stringify(step.object)}`,
      );
      grants.push(step.grant);
      node.privileges = grants;
      return;
    }
    case 'revoke': {
      const node = privilegeNode(state, step.object);
      const grants = (node.privileges ?? []).filter(
        (grant) => JSON.stringify(grant) !== JSON.stringify(step.grant),
      );
      assert.equal(grants.length, (node.privileges ?? []).length - 1, `revoke of a missing grant`);
      node.privileges = grants;
      return;
    }
    case 'alter-default-privileges': {
      const scope = defaultPrivilegeScope(step.privilege);
      const index = state.defaultPrivileges.findIndex(
        (candidate) => defaultPrivilegeScope(candidate) === scope,
      );
      const grants = structuredClone(step.privilege.grants);
      if (step.privilege.kind === 'grant' || index !== -1) {
        if (index === -1) {
          state.defaultPrivileges.push(structuredClone(step.privilege));
        } else {
          const found = state.defaultPrivileges[index]!;
          found.grants = [...found.grants, ...grants];
        }
        return;
      }
      // A REVOKE step with no matching revoke scope undoes grants of the baseline grant scope.
      const grantScope = defaultPrivilegeScope({ ...step.privilege, kind: 'grant' });
      const grantIndex = state.defaultPrivileges.findIndex(
        (candidate) => defaultPrivilegeScope(candidate) === grantScope,
      );
      if (grantIndex === -1) {
        state.defaultPrivileges.push(structuredClone(step.privilege));
        return;
      }
      const held = state.defaultPrivileges[grantIndex]!;
      held.grants = held.grants.filter(
        (grant) => !grants.some((other) => JSON.stringify(grant) === JSON.stringify(other)),
      );
      if (held.grants.length === 0) state.defaultPrivileges.splice(grantIndex, 1);
      return;
    }
    case 'comment': {
      const node = commentTargetNode(state, step.target);
      node.comment = step.text;
      if (step.text === undefined) delete node.comment;
      return;
    }
    case 'create-routine': {
      const key = routineKey(step.routine);
      if (step.replace === true) {
        assert.ok(state.routines.has(key), `create-routine replace of missing routine ${key}`);
      } else {
        assert.equal(state.routines.has(key), false, `create-routine of live routine ${key}`);
      }
      state.routines.set(key, structuredClone(step.routine));
      return;
    }
    case 'drop-routine': {
      const key = routineKey(step.routine);
      assert.ok(state.routines.has(key), `drop-routine of missing routine ${key}`);
      for (const trigger of state.triggers.values()) {
        assert.ok(
          !(
            trigger.function.schema === step.routine.schema &&
            trigger.function.name === step.routine.name
          ),
          `drop-routine ${key} while live trigger ${programmableKey(trigger)} calls it`,
        );
      }
      state.routines.delete(key);
      return;
    }
    case 'create-trigger': {
      const key = programmableKey(step.trigger);
      assert.equal(state.triggers.has(key), false, `create-trigger of live trigger ${key}`);
      assert.ok(
        state.tables.has(keyOf(step.trigger.table)),
        `create-trigger on missing table ${keyOf(step.trigger.table)}`,
      );
      assert.ok(
        [...state.routines.values()].some(
          (routine) =>
            routine.schema === step.trigger.function.schema &&
            routine.name === step.trigger.function.name,
        ),
        `create-trigger ${key} calls missing routine ${step.trigger.function.schema}.${step.trigger.function.name}`,
      );
      state.triggers.set(key, structuredClone(step.trigger));
      return;
    }
    case 'drop-trigger': {
      const key = programmableKey(step.trigger);
      assert.ok(state.triggers.has(key), `drop-trigger of missing trigger ${key}`);
      state.triggers.delete(key);
      return;
    }
    case 'create-rule': {
      const key = programmableKey(step.rule);
      if (step.replace === true) {
        assert.ok(state.rules.has(key), `create-rule replace of missing rule ${key}`);
      } else {
        assert.equal(state.rules.has(key), false, `create-rule of live rule ${key}`);
      }
      assert.ok(
        state.tables.has(keyOf(step.rule.table)),
        `create-rule on missing table ${keyOf(step.rule.table)}`,
      );
      state.rules.set(key, structuredClone(step.rule));
      return;
    }
    case 'drop-rule': {
      const key = programmableKey(step.rule);
      assert.ok(state.rules.has(key), `drop-rule of missing rule ${key}`);
      state.rules.delete(key);
      return;
    }
    case 'create-policy':
    case 'drop-policy':
    case 'alter-policy':
    case 'alter-row-level-security':
    case 'attach-partition':
    case 'detach-partition':
    case 'alter-partitioning':
    case 'refuse-unsupported-form':
      // The dependency simulator models structural state only; policies, RLS flags, partition
      // membership, and refusal markers are tracked by their own tests.
      return;
    default:
      // Exhaustiveness guard: deleting a case or this clause must fail typecheck/tests (#36).
      assertNever(step, 'step kind');
  }
};

/** Asserts the simulated state and the target model hold the same tables, members, and relations. */
const assertSameState = (state: SimulatedState, target: Model): void => {
  assert.deepStrictEqual(
    [...state.tables.keys()].sort(),
    target.tables.map(keyOf).sort(),
    'the plan must leave exactly the target tables',
  );
  for (const expected of target.tables) {
    const key = keyOf(expected);
    const actual = state.tables.get(key);
    assert.ok(actual !== undefined, `missing target table ${key}`);
    assert.deepStrictEqual(
      [...actual.columns.keys()].sort(),
      expected.columns.map((entry) => entry.name).sort(),
      `columns of ${key}`,
    );
    for (const entry of expected.columns) {
      assert.deepStrictEqual(
        actual.columns.get(entry.name),
        entry,
        `column ${entry.name} of ${key}`,
      );
    }
    assert.deepStrictEqual(actual.primaryKey, expected.primaryKey, `primary key of ${key}`);
    assert.deepStrictEqual(actual.persistence, expected.persistence, `persistence of ${key}`);
    assert.equal(actual.owner, expected.owner, `owner of ${key}`);
    assert.deepStrictEqual(
      actual.privileges ?? [],
      expected.privileges ?? [],
      `privileges of ${key}`,
    );
    assert.equal(actual.comment, expected.comment, `comment of ${key}`);
    assert.deepStrictEqual(
      actual.foreignKeys.map(foreignKeyKey).sort(),
      expected.foreignKeys.map(foreignKeyKey).sort(),
      `foreign keys of ${key}`,
    );
    assert.deepStrictEqual(
      actual.uniqueConstraints.map(uniqueConstraintKey).sort(),
      expected.uniqueConstraints.map(uniqueConstraintKey).sort(),
      `unique constraints of ${key}`,
    );
    assert.deepStrictEqual(
      actual.checkConstraints.map(checkConstraintKey).sort(),
      expected.checkConstraints.map(checkConstraintKey).sort(),
      `check constraints of ${key}`,
    );
    assert.deepStrictEqual(
      actual.exclusionConstraints.map(exclusionConstraintKey).sort(),
      (expected.exclusionConstraints ?? []).map(exclusionConstraintKey).sort(),
      `exclusion constraints of ${key}`,
    );
    assert.deepStrictEqual(
      actual.indexes.map(indexKey).sort(),
      expected.indexes.map(indexKey).sort(),
      `indexes of ${key}`,
    );
    assert.deepStrictEqual(
      commentPairs(actual.foreignKeys, foreignKeyKey),
      commentPairs(expected.foreignKeys, foreignKeyKey),
      `foreign-key comments of ${key}`,
    );
    assert.deepStrictEqual(
      commentPairs(actual.uniqueConstraints, uniqueConstraintKey),
      commentPairs(expected.uniqueConstraints, uniqueConstraintKey),
      `unique-constraint comments of ${key}`,
    );
    assert.deepStrictEqual(
      commentPairs(actual.checkConstraints, checkConstraintKey),
      commentPairs(expected.checkConstraints, checkConstraintKey),
      `check-constraint comments of ${key}`,
    );
    assert.deepStrictEqual(
      commentPairs(actual.exclusionConstraints, exclusionConstraintKey),
      commentPairs(expected.exclusionConstraints ?? [], exclusionConstraintKey),
      `exclusion-constraint comments of ${key}`,
    );
    assert.deepStrictEqual(
      commentPairs(actual.indexes, indexKey),
      commentPairs(expected.indexes, indexKey),
      `index comments of ${key}`,
    );
  }
  assert.deepStrictEqual(
    [...state.sequences.keys()].sort(),
    target.sequences.map(keyOf).sort(),
    'the plan must leave exactly the target sequences',
  );
  for (const expected of target.sequences) {
    assert.deepStrictEqual(
      state.sequences.get(keyOf(expected)),
      expected,
      `sequence ${keyOf(expected)}`,
    );
  }
  assert.deepStrictEqual(
    [...state.views.keys()].sort(),
    target.views.map(keyOf).sort(),
    'the plan must leave exactly the target views',
  );
  for (const expected of target.views) {
    assert.deepStrictEqual(state.views.get(keyOf(expected)), expected, `view ${keyOf(expected)}`);
  }
  assert.deepStrictEqual(
    [...state.extensions.keys()].sort(),
    target.extensions.map(extensionKey).sort(),
    'the plan must leave exactly the target extensions',
  );
  for (const expected of target.extensions) {
    assert.deepStrictEqual(
      state.extensions.get(extensionKey(expected)),
      expected,
      `extension ${extensionKey(expected)}`,
    );
  }
  assert.deepStrictEqual(
    canonicalDefaultPrivileges(state.defaultPrivileges),
    target.defaultPrivileges ?? [],
    'default privileges',
  );
};

/**
 * The comments of `entries` paired with their structural key, sorted: a side whose comment is
 * absent pairs with `null`, so the comparison names every commented and uncommented member.
 */
const commentPairs = <T extends { readonly comment?: string }>(
  entries: readonly T[],
  key: (entry: T) => string,
): readonly string[] =>
  entries.map((entry) => `${key(entry)} => ${entry.comment ?? '(none)'}`).sort();

/** Plans `baseline` to `target` and runs the whole plan through the simulator. */
const simulate = (baseline: Model, target: Model): void => {
  const { steps } = plan(baseline, target);
  const state = stateOf(baseline);
  const baselineKeys = new Set(baseline.tables.map(keyOf));
  const targetKeys = new Set(target.tables.map(keyOf));
  const baselineSequenceKeys = new Set(baseline.sequences.map(keyOf));
  const targetSequenceKeys = new Set(target.sequences.map(keyOf));
  const targetTables = new Map(target.tables.map((table) => [keyOf(table), table]));
  const dropped = new Map<string, number>();
  const created = new Map<string, number>();
  const sequenceDrops = new Map<string, number>();
  const sequenceCreates = new Map<string, number>();

  /** Whether the plan removes `ownedBy`'s table or column: the drop-suppression rule. */
  const ownerRemoved = (ownedBy: SequenceOwner): boolean => {
    const targetTable = targetTables.get(keyOf(ownedBy.table));
    if (targetTable === undefined) return true;
    return !targetTable.columns.some((column) => column.name === ownedBy.column);
  };

  for (const step of steps) {
    applyStep(state, step);
    if (step.kind === 'drop-table') {
      const key = keyOf(step.table);
      dropped.set(key, (dropped.get(key) ?? 0) + 1);
    }
    if (step.kind === 'create-table') {
      const key = keyOf(step.table);
      created.set(key, (created.get(key) ?? 0) + 1);
    }
    if (step.kind === 'drop-sequence') {
      const key = keyOf(step.sequence);
      sequenceDrops.set(key, (sequenceDrops.get(key) ?? 0) + 1);
    }
    if (step.kind === 'create-sequence') {
      const key = keyOf(step.sequence);
      sequenceCreates.set(key, (sequenceCreates.get(key) ?? 0) + 1);
    }
  }

  for (const removed of baseline.tables) {
    const key = keyOf(removed);
    if (targetKeys.has(key)) continue;
    assert.equal(dropped.get(key) ?? 0, 1, `removed table ${key} must be dropped exactly once`);
  }
  for (const added of target.tables) {
    const key = keyOf(added);
    if (baselineKeys.has(key)) continue;
    assert.equal(created.get(key) ?? 0, 1, `added table ${key} must be created exactly once`);
  }

  for (const removed of baseline.sequences) {
    const key = keyOf(removed);
    if (targetSequenceKeys.has(key)) continue;
    // A sequence the plan removes is dropped explicitly unless its owner's removal cascades it.
    if (removed.ownedBy !== undefined && ownerRemoved(removed.ownedBy)) continue;
    assert.equal(
      sequenceDrops.get(key) ?? 0,
      1,
      `removed sequence ${key} must be dropped exactly once`,
    );
  }
  for (const added of target.sequences) {
    const key = keyOf(added);
    if (baselineSequenceKeys.has(key)) continue;
    assert.equal(
      sequenceCreates.get(key) ?? 0,
      1,
      `added sequence ${key} must be created exactly once`,
    );
  }
  for (const key of sequenceDrops.keys()) {
    assert.ok(
      baselineSequenceKeys.has(key) && !targetSequenceKeys.has(key),
      `drop-sequence for neither removed nor kept sequence ${key}`,
    );
  }
  for (const key of sequenceCreates.keys()) {
    assert.ok(
      !baselineSequenceKeys.has(key) && targetSequenceKeys.has(key),
      `create-sequence for neither added nor kept sequence ${key}`,
    );
  }

  assertSameState(state, target);
};

/** Whether the plan drops and re-adds one column's identity: the recreation path. */
const recreatesIdentity = (steps: readonly Step[]): boolean => {
  const dropped = new Set<string>();
  for (const step of steps) {
    if (step.kind === 'drop-identity') {
      dropped.add(`${keyOf(step.table)}:${step.name}`);
    } else if (step.kind === 'add-identity' && dropped.has(`${keyOf(step.table)}:${step.name}`)) {
      return true;
    }
  }
  return false;
};

/**
 * A deterministic pseudo-random source: a 32-bit linear congruential generator with the
 * Numerical Recipes constants. `pick` and `chance` derive from the same fixed sequence.
 */
interface Random {
  readonly next: () => number;
  readonly pick: <T>(values: readonly T[]) => T;
  readonly chance: (probability: number) => boolean;
}

/** The seeded generator. */
const randomOf = (seed: number): Random => {
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  return {
    next,
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    chance: (probability: number): boolean => next() < probability,
  };
};

/** A mutable table while `generatePair` assembles one side of a random pair. */
interface GeneratedTable {
  readonly name: string;
  readonly columns: Mutable<Column>[];
  primaryKey: Mutable<PrimaryKey> | undefined;
  readonly foreignKeys: Mutable<ForeignKey>[];
  readonly uniqueConstraints: Mutable<UniqueConstraint>[];
  readonly checkConstraints: Mutable<CheckConstraint>[];
  readonly indexes: Mutable<Index>[];
}

/** A fresh `prefix`-numbered column name for `table`. */
const freshColumnName = (table: GeneratedTable, prefix: string): string => {
  let index = 0;
  while (table.columns.some((entry) => entry.name === `${prefix}${index}`)) index += 1;
  return `${prefix}${index}`;
};

/** Canonical identity option variations; `{}` resolves to the engine-default descriptor. */
const identityVariations: readonly Partial<IdentityInput>[] = [
  {},
  { generated: 'by default' },
  { increment: '2' },
  { cache: '10' },
  { cycle: true },
];

/** A fresh canonical identity for `tableName`'s `columnName`, sometimes with a stated name. */
const generateIdentity = (tableName: string, columnName: string, random: Random): Identity =>
  identityColumn({
    ...random.pick(identityVariations),
    ...(random.chance(0.6)
      ? { sequenceName: { schema: 'public', name: `${tableName}_${columnName}_seq` } }
      : {}),
  });

/** 1–2 names picked from `columns` without replacement, in pick order. */
const pickColumnNames = (columns: readonly Column[], random: Random): string[] => {
  const pool = columns.map((entry) => entry.name);
  const count = pool.length > 1 && random.chance(0.35) ? 2 : 1;
  const picked: string[] = [];
  for (let index = 0; index < count; index += 1) {
    picked.push(pool.splice(Math.floor(random.next() * pool.length), 1)[0]!);
  }
  return picked;
};

/** One fresh ordered column list for `columns` whose identity is not in `taken`. */
const freshUniqueColumns = (
  columns: readonly Column[],
  taken: ReadonlySet<string>,
  random: Random,
): string[] | undefined => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const picked = pickColumnNames(columns, random);
    if (!taken.has(JSON.stringify(picked))) return picked;
  }
  return undefined;
};

/** 0–2 unique constraints on live `columns` with distinct ordered-column identities. */
const generateUniqueConstraints = (
  tableName: string,
  columns: readonly Column[],
  random: Random,
): Mutable<UniqueConstraint>[] => {
  const constraints: Mutable<UniqueConstraint>[] = [];
  const taken = new Set<string>();
  const count = Math.floor(random.next() * 3);
  for (let index = 0; index < count; index += 1) {
    const picked = freshUniqueColumns(columns, taken, random);
    if (picked === undefined) continue;
    taken.add(JSON.stringify(picked));
    constraints.push({
      columns: picked,
      ...(random.chance(0.5) ? {} : { name: `${tableName}_uq${index}` }),
    });
  }
  return constraints;
};

/** Simple opaque check expressions; generation and mutation step through them to stay distinct. */
const checkExpressions: readonly string[] = ['1 = 1', "'' <> 'x'", '2 > 1', "length('abc') > 0"];

/** 0–2 check constraints with distinct expression identities. */
const generateCheckConstraints = (
  tableName: string,
  random: Random,
): Mutable<CheckConstraint>[] => {
  const constraints: Mutable<CheckConstraint>[] = [];
  const count = Math.floor(random.next() * 3);
  const offset = Math.floor(random.next() * checkExpressions.length);
  for (let index = 0; index < count; index += 1) {
    constraints.push({
      expression: checkExpressions[(offset + index) % checkExpressions.length]!,
      ...(random.chance(0.5) ? {} : { name: `${tableName}_ck${index}` }),
    });
  }
  return constraints;
};

/** 0–2 indexes on live `columns`: named `ix0…`, at most one unnamed, some concurrent. */
const generateIndexes = (columns: readonly Column[], random: Random): Mutable<Index>[] => {
  const indexes: Mutable<Index>[] = [];
  const count = Math.floor(random.next() * 3);
  let unnamed = false;
  for (let index = 0; index < count; index += 1) {
    const name = unnamed || !random.chance(0.6) ? `ix${index}` : undefined;
    if (name === undefined) unnamed = true;
    indexes.push({
      ...(name === undefined ? {} : { name }),
      unique: random.chance(0.4),
      columns: pickColumnNames(columns, random),
      ...(random.chance(0.35) ? { concurrently: true } : {}),
    });
  }
  return indexes;
};

/** A fresh `ix`-numbered name for `table`'s indexes. */
const freshIndexName = (table: GeneratedTable): string => {
  let index = 0;
  while (table.indexes.some((entry) => entry.name === `ix${index}`)) index += 1;
  return `ix${index}`;
};

/**
 * A changed canonical identity for `identity`: exactly one option flips and a stated sequence
 * name survives, so the diff reports a field change, never a recreation.
 */
const alterIdentity = (identity: Identity, random: Random): Identity => {
  const flips: readonly Partial<IdentityInput>[] = [
    { generated: identity.generated === 'always' ? 'by default' : 'always' },
    { increment: identity.increment === '1' ? '2' : '1' },
    { cache: identity.cache === '1' ? '10' : '1' },
    { cycle: !identity.cycle },
  ];
  return identityColumn({
    ...random.pick(flips),
    ...(identity.sequenceName === undefined ? {} : { sequenceName: { ...identity.sequenceName } }),
  });
};

/** A restated identity for the recreation path, or `undefined` when `identity` states no name. */
const recreateIdentity = (identity: Identity, random: Random): Identity | undefined => {
  const stated = identity.sequenceName;
  if (stated === undefined) return undefined;
  return identityColumn({
    ...random.pick(identityVariations),
    sequenceName: { schema: stated.schema, name: `${stated.name}_v2` },
  });
};

/**
 * Drops members that fail `valid` or whose identity key repeats an earlier member's, in place.
 * The keys mirror the diff's matching identities: unique constraints by ordered columns, check
 * constraints by expression, indexes by name with absence distinct.
 */
const retainDistinct = <T>(
  members: T[],
  valid: (member: T) => boolean,
  identityOf: (member: T) => string,
): void => {
  const seen = new Set<string>();
  const kept = members.filter((member) => {
    if (!valid(member)) return false;
    const key = identityOf(member);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  members.length = 0;
  members.push(...kept);
};

/**
 * Renames or reorders one generated target primary key. The column set stays the same, so the
 * foreign keys that resolve to it stay well-formed, and the planner has to set them aside
 * while the key is replaced.
 */
const mutatePrimaryKey = (table: GeneratedTable, random: Random): void => {
  const primaryKey = table.primaryKey;
  if (primaryKey === undefined) return;
  const columns =
    primaryKey.columns.length > 1 && random.chance(0.5)
      ? [...primaryKey.columns].reverse()
      : [...primaryKey.columns];
  table.primaryKey = {
    ...(random.chance(0.5) ? {} : { name: `${table.name}_pkey_v2` }),
    columns,
  };
};

/**
 * Mutates one generated target table: drops, renames, or reorders a primary key; drops, adds,
 * or alters a text column; drops, adds, or changes unique and check constraints and indexes;
 * drops, adds, alters, or recreates an identity; and drops or changes a foreign key. A primary
 * key is only added when the baseline table had none, and a rename or reorder keeps its column
 * set, so every generated target stays well-formed. An added identity only ever lands on an
 * integer column that never carried one, and an alter or recreation preserves the baseline's
 * sequence-name shape, so the untouched simulator's full-descriptor comparison holds.
 * Foreign-key targets are always a present table's `integer` primary-key columns, so the pair
 * stays well-formed too.
 */
const mutateTable = (
  table: GeneratedTable,
  startedWithPrimaryKey: boolean,
  random: Random,
  textTypes: readonly string[],
): void => {
  const identityBearing = new Set(
    table.columns.filter((entry) => entry.identity !== undefined).map((entry) => entry.name),
  );
  if (table.primaryKey !== undefined && random.chance(0.3)) {
    table.primaryKey = undefined;
  } else if (table.primaryKey !== undefined && random.chance(0.35)) {
    mutatePrimaryKey(table, random);
  } else if (!startedWithPrimaryKey && random.chance(0.3)) {
    table.primaryKey = { columns: ['id'] };
  }
  const extras = table.columns.filter((entry) => entry.name.startsWith('e'));
  if (extras.length > 0 && random.chance(0.4)) {
    table.columns.splice(table.columns.indexOf(random.pick(extras)), 1);
  }
  if (random.chance(0.4)) {
    table.columns.push(
      column(freshColumnName(table, 'e'), {
        type: random.pick(textTypes),
        notNull: random.chance(0.3),
        ...(random.chance(0.3) ? { default: "'x'" } : {}),
      }),
    );
  }
  const alterable = table.columns.filter((entry) => entry.name.startsWith('e'));
  if (alterable.length > 0 && random.chance(0.4)) {
    const altered = random.pick(alterable);
    altered.notNull = !altered.notNull;
    if (random.chance(0.5)) {
      const type = random.pick(textTypes);
      if (altered.identity !== undefined && canonicalIntType(type) === undefined) {
        delete altered.identity;
      }
      altered.type = type;
    }
    if (random.chance(0.5)) {
      if (altered.default === undefined) altered.default = "'x'";
      else delete altered.default;
    }
  }
  if (table.foreignKeys.length > 0 && random.chance(0.4)) {
    table.foreignKeys.splice(Math.floor(random.next() * table.foreignKeys.length), 1);
  }
  if (table.foreignKeys.length > 0 && random.chance(0.3)) {
    const changed = random.pick(table.foreignKeys);
    if (random.chance(0.5)) changed.name = `${changed.name ?? 'unnamed'}_changed`;
    else changed.onDelete = changed.onDelete === undefined ? 'CASCADE' : undefined;
  }

  // Identity: drop, alter, or recreate one; add one to an integer column that never had any.
  const identities = table.columns.filter((entry) => entry.identity !== undefined);
  if (identities.length > 0 && random.chance(0.55)) {
    const mutated = random.pick(identities);
    const action = random.next();
    if (action < 0.3) {
      delete mutated.identity;
    } else if (action < 0.8) {
      mutated.identity = alterIdentity(mutated.identity!, random);
    } else {
      mutated.identity =
        recreateIdentity(mutated.identity!, random) ?? alterIdentity(mutated.identity!, random);
    }
  }
  const identityless = table.columns.filter(
    (entry) =>
      entry.identity === undefined &&
      !identityBearing.has(entry.name) &&
      canonicalIntType(entry.type) !== undefined,
  );
  if (identityless.length > 0 && random.chance(0.3)) {
    const added = random.pick(identityless);
    added.identity = generateIdentity(table.name, added.name, random);
  }

  // Unique constraints: drop, change columns or name, or add one with a fresh identity.
  if (table.uniqueConstraints.length > 0 && random.chance(0.35)) {
    table.uniqueConstraints.splice(Math.floor(random.next() * table.uniqueConstraints.length), 1);
  }
  if (table.uniqueConstraints.length > 0 && random.chance(0.3)) {
    const changed = random.pick(table.uniqueConstraints);
    if (random.chance(0.5)) {
      changed.name = `${changed.name ?? 'unnamed'}_changed`;
    } else {
      const taken = new Set(table.uniqueConstraints.map((entry) => JSON.stringify(entry.columns)));
      const picked = freshUniqueColumns(table.columns, taken, random);
      if (picked !== undefined) changed.columns = picked;
    }
  }
  if (table.uniqueConstraints.length < 2 && random.chance(0.3)) {
    const taken = new Set(table.uniqueConstraints.map((entry) => JSON.stringify(entry.columns)));
    const picked = freshUniqueColumns(table.columns, taken, random);
    if (picked !== undefined) {
      table.uniqueConstraints.push({
        columns: picked,
        ...(random.chance(0.5) ? {} : { name: `${table.name}_uq_new` }),
      });
    }
  }

  // Check constraints: drop, change expression or name, or add one with a fresh expression.
  if (table.checkConstraints.length > 0 && random.chance(0.35)) {
    table.checkConstraints.splice(Math.floor(random.next() * table.checkConstraints.length), 1);
  }
  if (table.checkConstraints.length > 0 && random.chance(0.3)) {
    const changed = random.pick(table.checkConstraints);
    if (random.chance(0.5)) {
      changed.name = `${changed.name ?? 'unnamed'}_changed`;
    } else {
      const taken = new Set(table.checkConstraints.map((entry) => entry.expression));
      const fresh = checkExpressions.find((expression) => !taken.has(expression));
      if (fresh !== undefined) changed.expression = fresh;
    }
  }
  if (table.checkConstraints.length < 2 && random.chance(0.3)) {
    const taken = new Set(table.checkConstraints.map((entry) => entry.expression));
    const fresh = checkExpressions.find((expression) => !taken.has(expression));
    if (fresh !== undefined) {
      table.checkConstraints.push({
        expression: fresh,
        ...(random.chance(0.5) ? {} : { name: `${table.name}_ck_new` }),
      });
    }
  }

  // Indexes: drop, change columns or uniqueness (toggling `concurrently` only alongside that
  // structural change), or add one with a fresh name and some concurrency.
  if (table.indexes.length > 0 && random.chance(0.35)) {
    table.indexes.splice(Math.floor(random.next() * table.indexes.length), 1);
  }
  if (table.indexes.length > 0 && random.chance(0.35)) {
    const changed = random.pick(table.indexes);
    if (random.chance(0.5)) {
      changed.unique = !changed.unique;
      if (random.chance(0.4)) {
        changed.concurrently = changed.concurrently === true ? undefined : true;
      }
    } else {
      const previous = JSON.stringify(changed.columns);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const picked = pickColumnNames(table.columns, random);
        if (JSON.stringify(picked) === previous) continue;
        changed.columns = picked;
        if (random.chance(0.4)) {
          changed.concurrently = changed.concurrently === true ? undefined : true;
        }
        break;
      }
    }
  }
  if (table.indexes.length < 2 && random.chance(0.3)) {
    const hasUnnamed = table.indexes.some((entry) => entry.name === undefined);
    const name = !hasUnnamed && random.chance(0.3) ? undefined : freshIndexName(table);
    table.indexes.push({
      ...(name === undefined ? {} : { name }),
      unique: random.chance(0.4),
      columns: pickColumnNames(table.columns, random),
      ...(random.chance(0.4) ? { concurrently: true } : {}),
    });
  }
};

/** Canonical sequence option variations; every pick resolves through `effectiveSequence`. */
const sequenceVariations: readonly SequenceOptions[] = [
  {},
  { dataType: 'integer' },
  { dataType: 'smallint' },
  { increment: '2' },
  { increment: '-1' },
  { cache: '10' },
  { cycle: true },
  { start: '5' },
  { dataType: 'integer', increment: '2' },
  { dataType: 'smallint', increment: '-1' },
  { dataType: 'integer', maxValue: '1000' },
  { minValue: '2', start: '5' },
];

/** A canonical `public` sequence named `name`, with a random option variation and owner. */
const generateSequence = (
  name: string,
  ownedBy: SequenceOwner | undefined,
  random: Random,
): Mutable<Sequence> =>
  effectiveSequence({
    schema: 'public',
    name,
    ...random.pick(sequenceVariations),
    ...(ownedBy === undefined ? {} : { ownedBy }),
  });

/** Every owner a generated table can supply: one per `public` table column. */
const sequenceOwnerCandidates = (
  tables: readonly {
    readonly name: string;
    readonly columns: readonly { readonly name: string }[];
  }[],
): SequenceOwner[] =>
  tables.flatMap((table) => table.columns.map((column) => owner(table.name, column.name)));

/**
 * The pair's sequences: a pool of two identities, each independently present on each side with
 * a canonical option variation and an optional owner. A baseline sequence sometimes owns a
 * column the target removes, so a kept sequence has to detach and a removed one cascades; a
 * target owner always names a live target column.
 */
const generateSequences = (
  baselineTables: readonly Table[],
  target: ReadonlyMap<string, GeneratedTable>,
  random: Random,
): { baseline: Mutable<Sequence>[]; target: Mutable<Sequence>[] } => {
  const baselineOwners = sequenceOwnerCandidates(baselineTables);
  const targetOwners = sequenceOwnerCandidates([...target.values()]);
  const removedOwners: SequenceOwner[] = [];
  for (const source of baselineTables) {
    const kept = target.get(source.name);
    if (kept === undefined) {
      removedOwners.push(...source.columns.map((column) => owner(source.name, column.name)));
      continue;
    }
    const liveColumns = new Set(kept.columns.map((column) => column.name));
    for (const column of source.columns) {
      if (!liveColumns.has(column.name)) removedOwners.push(owner(source.name, column.name));
    }
  }

  const pickOwner = (
    candidates: readonly SequenceOwner[],
    probability: number,
  ): SequenceOwner | undefined =>
    candidates.length > 0 && random.chance(probability) ? random.pick(candidates) : undefined;

  const baseline: Mutable<Sequence>[] = [];
  const targetSequences: Mutable<Sequence>[] = [];
  for (const name of ['sq0', 'sq1']) {
    if (random.chance(0.75)) {
      // A removed owner forces a detach (kept sequence) or a cascade (removed sequence);
      // otherwise the owner is usually one that survives the pair.
      const removed = pickOwner(removedOwners, 0.6);
      baseline.push(generateSequence(name, removed ?? pickOwner(baselineOwners, 0.6), random));
    }
    if (random.chance(0.75)) {
      targetSequences.push(generateSequence(name, pickOwner(targetOwners, 0.6), random));
    }
  }
  return { baseline, target: targetSequences };
};

/**
 * Re-validates every sequence owner against `tables`: an owner naming a table or column the
 * side lacks is re-owned on a live column, or dropped when the side has no columns at all.
 */
const revalidateSequenceOwners = (
  sequences: readonly Mutable<Sequence>[],
  tables: readonly {
    readonly name: string;
    readonly columns: readonly { readonly name: string }[];
  }[],
  random: Random,
): void => {
  const candidates = sequenceOwnerCandidates(tables);
  for (const sequence of sequences) {
    const ownedBy = sequence.ownedBy;
    if (ownedBy === undefined) continue;
    const ownerTable = tables.find((table) => table.name === ownedBy.table.name);
    if (ownerTable?.columns.some((column) => column.name === ownedBy.column) === true) continue;
    const replacement = candidates.length === 0 ? undefined : random.pick(candidates);
    if (replacement === undefined) delete sequence.ownedBy;
    else sequence.ownedBy = { table: { ...replacement.table }, column: replacement.column };
  }
};

/**
 * One well-formed pseudo-random pair: 2–6 baseline tables carrying unique and check
 * constraints, indexes, and occasional identity columns; every foreign key pointing at a
 * present table's `integer` primary-key columns (single-column or composite), a target built
 * from kept, removed, changed, and added tables, target foreign keys that never reference
 * a removed table or a dropped primary key, and 0–2 sequences per side with canonical options
 * and owners (kept, changed, dropped, added, attached, detached, transferred, and cascaded).
 * Constraints and indexes on the target reference only live columns. Table order is shuffled
 * so the planner sees arbitrary insertion orders.
 */
const generatePair = (random: Random): { baseline: Model; target: Model } => {
  const textTypes = ['text', 'character varying(12)', 'character varying(24)'];
  const tableCount = 2 + Math.floor(random.next() * 5);
  const names = Array.from({ length: tableCount }, (_, index) => `t${index}`);
  const hasPrimaryKey = new Map(names.map((name) => [name, random.chance(0.8)]));
  const primaryKeyColumns = new Map(
    names.map((name) => [
      name,
      hasPrimaryKey.get(name) === true && random.chance(0.35) ? ['id', 'k2'] : ['id'],
    ]),
  );
  const keyed = names.filter((name) => hasPrimaryKey.get(name) === true);

  const baselineTables = names.map((name): Table => {
    const keyColumns = primaryKeyColumns.get(name)!;
    const identityColumnName = random.chance(0.4) ? random.pick(keyColumns) : undefined;
    const columns: Column[] = keyColumns.map((columnName) =>
      column(columnName, {
        type: 'integer',
        notNull: true,
        ...(columnName === identityColumnName
          ? { identity: generateIdentity(name, columnName, random) }
          : {}),
      }),
    );
    const extras = Math.floor(random.next() * 3);
    for (let index = 0; index < extras; index += 1) {
      columns.push(
        column(`e${index}`, {
          type: random.pick(textTypes),
          notNull: random.chance(0.3),
          ...(random.chance(0.3) ? { default: "'x'" } : {}),
        }),
      );
    }
    const foreignKeys: ForeignKey[] = [];
    const keyCount = keyed.length === 0 ? 0 : Math.floor(random.next() * 3);
    for (let index = 0; index < keyCount; index += 1) {
      const referenced = random.pick(keyed);
      const referencedKey = primaryKeyColumns.get(referenced)!;
      const omitReferencedColumns = random.chance(0.25);
      const referencing = referencedKey.map((_, position) => {
        const columnName = `f${index}_${position}`;
        columns.push(column(columnName, { type: 'integer' }));
        return columnName;
      });
      foreignKeys.push(
        foreignKey(referencing, identity(referenced), {
          referencedColumns: omitReferencedColumns
            ? []
            : random.chance(0.5)
              ? [...referencedKey].reverse()
              : [...referencedKey],
          ...(random.chance(0.4) ? { name: `${name}_f${index}_fkey` } : {}),
          ...(random.chance(0.3) ? { onDelete: 'CASCADE' as const } : {}),
        }),
      );
    }
    return table(name, {
      columns,
      ...(hasPrimaryKey.get(name) === true
        ? { primaryKey: { name: `${name}_pkey`, columns: [...keyColumns] } }
        : {}),
      foreignKeys,
      uniqueConstraints: generateUniqueConstraints(name, columns, random),
      checkConstraints: generateCheckConstraints(name, random),
      indexes: generateIndexes(columns, random),
    });
  });

  const target = new Map<string, GeneratedTable>();
  for (const source of baselineTables) {
    if (random.chance(0.25)) continue;
    const generated: GeneratedTable = {
      name: source.name,
      columns: source.columns.map((entry) => ({
        ...entry,
        ...(entry.identity === undefined
          ? {}
          : { identity: copyIdentityDescriptor(entry.identity) }),
      })),
      primaryKey: source.primaryKey === undefined ? undefined : copyPrimaryKey(source.primaryKey),
      foreignKeys: source.foreignKeys.map(copyForeignKey),
      uniqueConstraints: source.uniqueConstraints.map(copyUniqueConstraint),
      checkConstraints: source.checkConstraints.map(copyCheckConstraint),
      indexes: source.indexes.map(copyIndex),
    };
    if (random.chance(0.55))
      mutateTable(generated, hasPrimaryKey.get(source.name) === true, random, textTypes);
    target.set(source.name, generated);
  }

  for (let index = 0; index < 2 && random.chance(0.3); index += 1) {
    const name = `u${index}`;
    const columns: Column[] = [
      column('id', {
        type: 'integer',
        notNull: true,
        ...(random.chance(0.4) ? { identity: generateIdentity(name, 'id', random) } : {}),
      }),
    ];
    if (random.chance(0.5)) columns.push(column('e0', { type: random.pick(textTypes) }));
    const composite = random.chance(0.3);
    if (composite) columns.push(column('k2', { type: 'integer', notNull: true }));
    target.set(name, {
      name,
      columns,
      primaryKey: { name: `${name}_pkey`, columns: composite ? ['id', 'k2'] : ['id'] },
      foreignKeys: [],
      uniqueConstraints: generateUniqueConstraints(name, columns, random),
      checkConstraints: generateCheckConstraints(name, random),
      indexes: generateIndexes(columns, random),
    });
  }

  // Keep the target well-formed: a foreign key survives only when its referenced table is
  // present with a live primary key and its referencing columns still exist.
  for (const generated of target.values()) {
    const surviving = generated.foreignKeys.filter((key) => {
      const referenced = target.get(key.referencedTable.name);
      if (key.referencedTable.schema !== 'public' || referenced === undefined) return false;
      if (referenced.primaryKey === undefined) return false;
      const referencedColumns =
        key.referencedColumns.length > 0 ? key.referencedColumns : referenced.primaryKey.columns;
      if (
        !referencedColumns.every((name) =>
          referenced.columns.some((column) => column.name === name),
        )
      ) {
        return false;
      }
      return key.columns.every((name) => generated.columns.some((column) => column.name === name));
    });
    generated.foreignKeys.length = 0;
    generated.foreignKeys.push(...surviving);
  }

  // Some target tables gain a fresh foreign key to a table that has a target primary key.
  const candidates = [...target.values()].filter((generated) => generated.primaryKey !== undefined);
  for (const generated of target.values()) {
    if (candidates.length === 0 || !random.chance(0.25)) continue;
    const referenced = random.pick(candidates);
    const referencedKey = referenced.primaryKey!;
    const referencing = referencedKey.columns.map(() => {
      const columnName = freshColumnName(generated, 'h');
      generated.columns.push(column(columnName, { type: 'integer' }));
      return columnName;
    });
    generated.foreignKeys.push(
      foreignKey(referencing, identity(referenced.name), {
        referencedColumns: random.chance(0.3) ? [] : [...referencedKey.columns],
        ...(random.chance(0.5) ? { name: `${generated.name}_${referencing.join('_')}_fkey` } : {}),
      }),
    );
  }

  // Final well-formedness sweep, mirroring the foreign-key filter: constraints and indexes
  // reference only live columns and keep distinct matching identities (at most one unnamed
  // index), and identities stay on integer-family columns.
  for (const generated of target.values()) {
    const columnNames = new Set(generated.columns.map((entry) => entry.name));
    retainDistinct(
      generated.uniqueConstraints,
      (constraint) => constraint.columns.every((name) => columnNames.has(name)),
      (constraint) => JSON.stringify(constraint.columns),
    );
    retainDistinct(
      generated.checkConstraints,
      () => true,
      (constraint) => JSON.stringify(constraint.expression),
    );
    retainDistinct(
      generated.indexes,
      (member) =>
        member.columns.every((element) => typeof element !== 'string' || columnNames.has(element)),
      (member) => JSON.stringify([member.name, indexElementsKey(member.columns)]),
    );
    for (const entry of generated.columns) {
      if (entry.identity !== undefined && canonicalIntType(entry.type) === undefined) {
        delete entry.identity;
      }
    }
  }

  // Sequences: 0–2 canonical sequences per side, with owners re-validated against each side.
  const { baseline: baselineSequences, target: targetSequences } = generateSequences(
    baselineTables,
    target,
    random,
  );
  revalidateSequenceOwners(baselineSequences, baselineTables, random);
  revalidateSequenceOwners(targetSequences, [...target.values()], random);

  const shuffle = <T>(values: readonly T[]): T[] => {
    const copy = [...values];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random.next() * (index + 1));
      const held = copy[index]!;
      copy[index] = copy[swap]!;
      copy[swap] = held;
    }
    return copy;
  };

  const toTable = (generated: GeneratedTable): Table =>
    table(generated.name, {
      columns: generated.columns,
      ...(generated.primaryKey === undefined ? {} : { primaryKey: generated.primaryKey }),
      foreignKeys: generated.foreignKeys,
      uniqueConstraints: generated.uniqueConstraints,
      checkConstraints: generated.checkConstraints,
      indexes: generated.indexes,
    });

  return {
    baseline: {
      tables: shuffle(baselineTables),
      sequences: baselineSequences,
      views: [],
      extensions: [],
    },
    target: {
      tables: shuffle([...target.values()].map(toTable)),
      sequences: targetSequences,
      views: [],
      extensions: [],
    },
  };
};

test('transaction groups coalesce consecutive transactional steps and isolate the rest', () => {
  const steps: readonly Step[] = [
    { kind: 'create-table', table: table('a') },
    { kind: 'create-table', table: table('b') },
    { kind: 'drop-table', table: identity('c') },
    { kind: 'create-table', table: table('d') },
  ];

  assert.deepStrictEqual(
    groupSteps(steps, (step) => step.kind !== 'drop-table'),
    [
      { start: 0, end: 2, transactional: true },
      { start: 2, end: 3, transactional: false },
      { start: 3, end: 4, transactional: true },
    ],
  );
});

test('transaction groups are non-empty and tile the step list in order', () => {
  const steps: readonly Step[] = [
    { kind: 'drop-table', table: identity('a') },
    { kind: 'create-table', table: table('b') },
    { kind: 'add-column', table: identity('b'), column: column('x') },
    { kind: 'drop-table', table: identity('c') },
    { kind: 'drop-table', table: identity('d') },
    { kind: 'create-table', table: table('e') },
  ];
  const groups: readonly TransactionGroup[] = groupSteps(
    steps,
    (step) => step.kind !== 'drop-table',
  );

  assert.deepStrictEqual(groups, [
    { start: 0, end: 1, transactional: false },
    { start: 1, end: 3, transactional: true },
    { start: 3, end: 4, transactional: false },
    { start: 4, end: 5, transactional: false },
    { start: 5, end: 6, transactional: true },
  ]);

  let cursor = 0;
  for (const group of groups) {
    assert.equal(group.start, cursor, 'each group must start where the previous one ended');
    assert.ok(group.end > group.start, 'every group must be non-empty');
    cursor = group.end;
  }
  assert.equal(cursor, steps.length, 'the groups must cover every step');
});

test('an all-transactional step list is one group', () => {
  const steps: readonly Step[] = [
    { kind: 'create-table', table: table('a') },
    { kind: 'drop-table', table: identity('b') },
    { kind: 'create-table', table: table('c') },
  ];

  assert.deepStrictEqual(groupSteps(steps), [{ start: 0, end: 3, transactional: true }]);
});

test('a classification with no transactional step makes one group per step', () => {
  const steps: readonly Step[] = [
    { kind: 'create-table', table: table('a') },
    { kind: 'drop-table', table: identity('b') },
    { kind: 'create-table', table: table('c') },
  ];

  assert.deepStrictEqual(
    groupSteps(steps, () => false),
    [
      { start: 0, end: 1, transactional: false },
      { start: 1, end: 2, transactional: false },
      { start: 2, end: 3, transactional: false },
    ],
  );
});

test('an empty step list has no transaction groups', () => {
  assert.deepStrictEqual(groupSteps([]), []);
  assert.deepStrictEqual(
    groupSteps([], () => false),
    [],
  );
});

test('every current step kind is classified, and only the concurrent index kinds stand alone', () => {
  const kinds: readonly Step['kind'][] = [
    'create-schema',
    'create-table',
    'drop-table',
    'add-column',
    'drop-column',
    'alter-column',
    'drop-not-null',
    'add-not-null',
    'alter-storage-parameters',
    'alter-persistence',
    'attach-partition',
    'detach-partition',
    'alter-partitioning',
    'refuse-unsupported-form',
    'add-identity',
    'drop-identity',
    'alter-identity',
    'add-primary-key',
    'drop-primary-key',
    'add-foreign-key',
    'drop-foreign-key',
    'add-unique-constraint',
    'drop-unique-constraint',
    'add-check-constraint',
    'drop-check-constraint',
    'add-exclusion-constraint',
    'drop-exclusion-constraint',
    'create-index',
    'drop-index',
    'create-index-concurrently',
    'drop-index-concurrently',
    'create-policy',
    'drop-policy',
    'alter-policy',
    'alter-row-level-security',
    'create-sequence',
    'drop-sequence',
    'alter-sequence',
    'create-view',
    'drop-view',
    'replace-view',
    'create-extension',
    'alter-extension',
    'drop-extension',
    'create-routine',
    'drop-routine',
    'create-trigger',
    'drop-trigger',
    'create-rule',
    'drop-rule',
    'alter-owner',
    'grant',
    'revoke',
    'alter-default-privileges',
    'comment',
  ];

  assert.equal(kinds.length, 55);
  assert.deepStrictEqual(Object.keys(TRANSACTIONAL).sort(), [...kinds].sort());
  assert.equal(
    kinds.filter((kind) => TRANSACTIONAL[kind]).length,
    53,
    '53 kinds are transactional at the kind level',
  );
  assert.equal(TRANSACTIONAL['create-policy'], true);
  assert.equal(TRANSACTIONAL['drop-policy'], true);
  assert.equal(TRANSACTIONAL['alter-policy'], true);
  assert.equal(TRANSACTIONAL['alter-row-level-security'], true);
  assert.equal(TRANSACTIONAL['detach-partition'], true, 'a plain detach is transactional');
  for (const kind of kinds) {
    const standalone = kind === 'create-index-concurrently' || kind === 'drop-index-concurrently';
    assert.equal(TRANSACTIONAL[kind], !standalone, kind);
  }
});

test('an unknown step kind is rejected by the exhaustiveness guard', () => {
  const state = stateOf(model());

  assert.throws(
    () => applyStep(state, { kind: 'frobnicate' } as unknown as Step),
    /Unhandled step kind: frobnicate/,
  );
});

test('an unknown identity field is rejected by the exhaustiveness guard', () => {
  assert.throws(
    () =>
      applyIdentityField(identityColumn(), {
        field: 'frobnicate',
      } as unknown as IdentityFieldChange),
    /Unhandled identity field: frobnicate/,
  );
});

test('an unknown column field is rejected by the exhaustiveness guard', () => {
  const state = stateOf(model(table('t', { columns: [column('id')] })));

  assert.throws(
    () =>
      applyStep(state, {
        kind: 'alter-column',
        table: identity('t'),
        name: 'id',
        fields: [{ field: 'frobnicate' }],
      } as unknown as Step),
    /Unhandled column field: frobnicate/,
  );
});

test('an unknown sequence field is rejected by the exhaustiveness guard', () => {
  const state = stateOf(sequenceModel([sequence('sq')]));

  assert.throws(
    () =>
      applyStep(state, {
        kind: 'alter-sequence',
        sequence: { schema: 'public', name: 'sq' },
        fields: [{ field: 'frobnicate' }],
      } as unknown as Step),
    /Unhandled sequence field: frobnicate/,
  );
});

test('plan partitions a mixed migration into one transactional group', () => {
  const baseline = model(
    table('kept', { columns: [column('id'), column('extra')] }),
    table('gone', { columns: [column('id')] }),
  );
  const target = model(
    table('kept', {
      columns: [column('id'), column('extra', { type: 'numeric(12,2)', notNull: true })],
    }),
    table('fresh', { columns: [column('id')] }),
  );

  const { steps, groups } = plan(baseline, target);
  assert.ok(steps.length > 1, 'the mixed migration must carry more than one step');
  assert.deepStrictEqual(groups, [{ start: 0, end: steps.length, transactional: true }]);

  const empty = plan(model(), model());
  assert.deepStrictEqual(empty, { steps: [], groups: [] });
});

test('identical models produce an empty plan', () => {
  const profiles = table('profiles', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'profiles_pkey', columns: ['id'] },
  });
  const users = table('users', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('profile_id', { type: 'bigint' }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
    foreignKeys: [
      foreignKey(['profile_id'], identity('profiles'), {
        name: 'users_profile_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });

  assertPlan(model(profiles, users), model(profiles, users), []);
});

test('an added table becomes a create-table step and trailing foreign-key steps', () => {
  const users = table('users', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
  });
  const ordersForeignKey = foreignKey(['user_id'], identity('users'), {
    name: 'orders_user_id_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const orders = table('orders', {
    columns: [
      column('id', { type: 'bigint', notNull: true }),
      column('user_id', { type: 'bigint' }),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: [ordersForeignKey],
  });

  assertPlan(model(), model(orders, users), [
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'orders',
        columns: [
          column('id', { type: 'bigint', notNull: true }),
          column('user_id', { type: 'bigint' }),
        ],
        primaryKey: { columns: ['id'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'users',
        columns: [column('id', { type: 'bigint', notNull: true })],
        primaryKey: { name: 'users_pkey', columns: ['id'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    { kind: 'add-foreign-key', table: identity('orders'), foreignKey: ordersForeignKey },
  ]);
});

test('a removed foreign key drops before the table it references', () => {
  const key = foreignKey(['user_id'], identity('users'), {
    name: 'orders_user_id_fkey',
    referencedColumns: ['id'],
  });
  const orders = table('orders', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('user_id', { type: 'integer' }),
    ],
    foreignKeys: [key],
  });
  const users = table('users', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
  });
  const baseline = model(orders, users);
  const target = model(
    table('orders', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('user_id', { type: 'integer' }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('orders'), foreignKey: key },
    { kind: 'drop-table', table: identity('users') },
  ]);
  simulate(baseline, target);
});

test('a removed reference chain drops dependents before the tables they reference', () => {
  const parent = idTable('a_parent');
  const middle = idTable(
    'm_middle',
    [column('parent_id', { type: 'integer' })],
    [idForeignKey('m_middle', 'parent_id', 'a_parent')],
  );
  const child = idTable(
    'z_child',
    [column('middle_id', { type: 'integer' })],
    [idForeignKey('z_child', 'middle_id', 'm_middle')],
  );
  const baseline = model(parent, middle, child);

  // The diff reports a_parent, m_middle, z_child; dependencies reverse that.
  assertPlan(baseline, model(), [
    { kind: 'drop-table', table: identity('z_child') },
    { kind: 'drop-table', table: identity('m_middle') },
    { kind: 'drop-table', table: identity('a_parent') },
  ]);
  simulate(baseline, model());
});

test('a removed reference cycle cuts incoming references before dropping', () => {
  const aForeignKey = idForeignKey('a', 'b_id', 'b');
  const bForeignKey = idForeignKey('b', 'a_id', 'a');
  const a = idTable('a', [column('b_id', { type: 'integer' })], [aForeignKey]);
  const b = idTable('b', [column('a_id', { type: 'integer' })], [bForeignKey]);
  const expected: readonly Step[] = [
    { kind: 'drop-foreign-key', table: identity('b'), foreignKey: bForeignKey },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
  ];

  assertPlan(model(a, b), model(), expected);
  assertPlan(model(b, a), model(), expected);
  simulate(model(a, b), model());
  simulate(model(b, a), model());
});

test('a three-table reference cycle cuts incoming references in identity order', () => {
  const a = idTable('a', [column('b_id', { type: 'integer' })], [idForeignKey('a', 'b_id', 'b')]);
  const b = idTable('b', [column('c_id', { type: 'integer' })], [idForeignKey('b', 'c_id', 'c')]);
  const c = idTable('c', [column('a_id', { type: 'integer' })], [idForeignKey('c', 'a_id', 'a')]);
  const baseline = model(a, b, c);

  assertPlan(baseline, model(), [
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: c.foreignKeys[0]! },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
    { kind: 'drop-table', table: identity('c') },
  ]);
  simulate(baseline, model());
});

test('two disjoint removed cycles each cut their own incoming references', () => {
  const a = idTable('a', [column('b_id', { type: 'integer' })], [idForeignKey('a', 'b_id', 'b')]);
  const b = idTable('b', [column('a_id', { type: 'integer' })], [idForeignKey('b', 'a_id', 'a')]);
  const c = idTable('c', [column('d_id', { type: 'integer' })], [idForeignKey('c', 'd_id', 'd')]);
  const d = idTable('d', [column('c_id', { type: 'integer' })], [idForeignKey('d', 'c_id', 'c')]);
  const baseline = model(a, b, c, d);

  assertPlan(baseline, model(), [
    { kind: 'drop-foreign-key', table: identity('b'), foreignKey: b.foreignKeys[0]! },
    { kind: 'drop-foreign-key', table: identity('d'), foreignKey: d.foreignKeys[0]! },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
    { kind: 'drop-table', table: identity('c') },
    { kind: 'drop-table', table: identity('d') },
  ]);
  simulate(baseline, model());
});

test('a removed cycle plus an outside dependent drops the dependent first', () => {
  const a = idTable('a', [column('b_id', { type: 'integer' })], [idForeignKey('a', 'b_id', 'b')]);
  const b = idTable('b', [column('a_id', { type: 'integer' })], [idForeignKey('b', 'a_id', 'a')]);
  const c = idTable('c', [column('a_id', { type: 'integer' })], [idForeignKey('c', 'a_id', 'a')]);
  const baseline = model(a, b, c);

  assertPlan(baseline, model(), [
    { kind: 'drop-foreign-key', table: identity('b'), foreignKey: b.foreignKeys[0]! },
    { kind: 'drop-table', table: identity('c') },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
  ]);
  simulate(baseline, model());
});

test('a self-loop never blocks its table and never needs a cut', () => {
  const s = idTable(
    's',
    [column('parent_id', { type: 'integer' })],
    [idForeignKey('s', 'parent_id', 's')],
  );
  const a = idTable('a', [column('b_id', { type: 'integer' })], [idForeignKey('a', 'b_id', 'b')]);
  const b = idTable('b', [column('a_id', { type: 'integer' })], [idForeignKey('b', 'a_id', 'a')]);
  const baseline = model(a, b, s);

  assertPlan(baseline, model(), [
    { kind: 'drop-foreign-key', table: identity('b'), foreignKey: b.foreignKeys[0]! },
    { kind: 'drop-table', table: identity('s') },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
  ]);
  simulate(baseline, model());
});

test('the smallest table referenced by two others cuts every incoming key in order', () => {
  const a = idTable('a');
  const bToA = idForeignKey('b', 'a_id', 'a');
  const bToC = idForeignKey('b', 'c_id', 'c');
  const b = idTable(
    'b',
    [column('a_id', { type: 'integer' }), column('c_id', { type: 'integer' })],
    [bToA, bToC],
  );
  const cToA2 = idForeignKey('c', 'a2_id', 'a');
  const cToA = idForeignKey('c', 'a_id', 'a');
  const cToB = idForeignKey('c', 'b_id', 'b');
  const c = idTable(
    'c',
    [
      column('b_id', { type: 'integer' }),
      column('a2_id', { type: 'integer' }),
      column('a_id', { type: 'integer' }),
    ],
    [cToB, cToA2, cToA],
  );
  const baseline = model(c, a, b);

  assertPlan(baseline, model(), [
    { kind: 'drop-foreign-key', table: identity('b'), foreignKey: bToA },
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: cToA2 },
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: cToA },
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: cToB },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
    { kind: 'drop-table', table: identity('c') },
  ]);
  simulate(baseline, model());
});

test('a removed table referencing a kept primary key drops before the key does', () => {
  const t = table('t', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const x = idTable('x', [column('t_id', { type: 'integer' })], [idForeignKey('x', 't_id', 't')]);
  const baseline = model(t, x);
  const target = model(table('t', { columns: [column('id', { type: 'integer', notNull: true })] }));

  assertPlan(baseline, target, [
    { kind: 'drop-table', table: identity('x') },
    {
      kind: 'drop-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['id'] },
    },
  ]);
  simulate(baseline, target);
});

test('a removed table referencing a kept column drops before the column does', () => {
  const tKey = foreignKey(['c'], identity('t'), { name: 'x_c_fkey', referencedColumns: ['c'] });
  const t = table('t', {
    columns: [column('c', { type: 'integer', notNull: true }), column('d', { type: 'integer' })],
    primaryKey: { name: 't_pkey', columns: ['c'] },
  });
  const x = table('x', {
    columns: [column('id', { type: 'integer', notNull: true }), column('c', { type: 'integer' })],
    primaryKey: { name: 'x_pkey', columns: ['id'] },
    foreignKeys: [tKey],
  });
  const baseline = model(t, x);
  const target = model(
    table('t', {
      columns: [column('d', { type: 'integer', notNull: true })],
      primaryKey: { name: 't_d_pkey', columns: ['d'] },
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-table', table: identity('x') },
    {
      kind: 'drop-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['c'] },
    },
    {
      kind: 'drop-column',
      table: identity('t'),
      column: column('c', { type: 'integer', notNull: true }),
    },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'd',
      fields: [{ field: 'notNull', before: false, after: true }],
    },
    {
      kind: 'add-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_d_pkey', columns: ['d'] },
    },
  ]);
  simulate(baseline, target);
});

test('a renamed primary key sets aside the foreign keys that reference it', () => {
  const key = foreignKey(['c_id'], identity('c'), {
    name: 'e_c_id_fkey',
    referencedColumns: ['id'],
  });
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
    foreignKeys: [key],
  });
  const baseline = model(c, e);
  const target = model({ ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } }, e);

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('e'), foreignKey: key },
    {
      kind: 'drop-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey_v2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('e'), foreignKey: key },
  ]);
  simulate(baseline, target);
});

test('a reordered composite primary key sets aside a composite foreign key', () => {
  const key = foreignKey(['pa', 'pb'], identity('p'), {
    name: 'q_p_fkey',
    referencedColumns: ['a', 'b'],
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
    foreignKeys: [key],
  });
  const baseline = model(p, q);
  const target = model({ ...p, primaryKey: { name: 'p_pkey_v2', columns: ['b', 'a'] } }, q);

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('q'), foreignKey: key },
    {
      kind: 'drop-primary-key',
      table: identity('p'),
      primaryKey: { name: 'p_pkey', columns: ['a', 'b'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('p'),
      primaryKey: { name: 'p_pkey_v2', columns: ['b', 'a'] },
    },
    { kind: 'add-foreign-key', table: identity('q'), foreignKey: key },
  ]);
  simulate(baseline, target);
});

test('a renamed primary key sets aside a foreign key that omits its referenced columns', () => {
  const key = foreignKey(['c_id'], identity('c'), { name: 'e_c_id_fkey' });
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
    foreignKeys: [key],
  });
  const baseline = model(c, e);
  const target = model({ ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } }, e);

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('e'), foreignKey: key },
    {
      kind: 'drop-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey_v2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('e'), foreignKey: key },
  ]);
  simulate(baseline, target);
});

test('a foreign key whose referenced columns change across a primary-key change is set aside once', () => {
  const before = foreignKey(['pid'], identity('parent'), { name: 'child_pid_fkey' });
  const after = foreignKey(['pid'], identity('parent'), {
    name: 'child_pid_fkey',
    referencedColumns: ['new_id'],
  });
  const baseline = model(
    table('parent', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('new_id', { type: 'integer', notNull: true }),
      ],
      primaryKey: { name: 'parent_pkey', columns: ['id'] },
    }),
    table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [before] }),
  );
  const target = model(
    table('parent', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('new_id', { type: 'integer', notNull: true }),
      ],
      primaryKey: { name: 'parent_pkey2', columns: ['new_id'] },
    }),
    table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [after] }),
  );

  // The baseline omission resolves to `id` while the target states `new_id`, so the pair is the
  // diff's own replacement; the structural key differs, so the primary-key change's dependent
  // synthesis does not set aside a second pair.
  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: before },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'parent_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'parent_pkey2', columns: ['new_id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: after },
  ]);
  simulate(baseline, target);
});

test('primary-key dependents are set aside in identity order, including a self-reference', () => {
  const aBKey = foreignKey(['b_id'], identity('c'), {
    name: 'a_b_id_fkey',
    referencedColumns: ['id'],
  });
  const aAKey = foreignKey(['a_id'], identity('c'), {
    name: 'a_a_id_fkey',
    referencedColumns: ['id'],
  });
  const cKey = foreignKey(['parent_id'], identity('c'), {
    name: 'c_parent_id_fkey',
    referencedColumns: ['id'],
  });
  const zKey = foreignKey(['c_id'], identity('c'), {
    name: 'z_c_id_fkey',
    referencedColumns: ['id'],
  });
  const c = table('c', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'c_pkey', columns: ['id'] },
    foreignKeys: [cKey],
  });
  const a = table('a', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('b_id', { type: 'integer' }),
      column('a_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'a_pkey', columns: ['id'] },
    foreignKeys: [aBKey, aAKey],
  });
  const z = table('z', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'z_pkey', columns: ['id'] },
    foreignKeys: [zKey],
  });
  const baseline = model(z, c, a);
  const target = model({ ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } }, z, a);

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('a'), foreignKey: aAKey },
    { kind: 'drop-foreign-key', table: identity('a'), foreignKey: aBKey },
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: cKey },
    { kind: 'drop-foreign-key', table: identity('z'), foreignKey: zKey },
    {
      kind: 'drop-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey_v2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('a'), foreignKey: aAKey },
    { kind: 'add-foreign-key', table: identity('a'), foreignKey: aBKey },
    { kind: 'add-foreign-key', table: identity('c'), foreignKey: cKey },
    { kind: 'add-foreign-key', table: identity('z'), foreignKey: zKey },
  ]);
  simulate(baseline, target);
});

test('a removed table referencing a renamed primary key needs no sets-aside pair', () => {
  const key = foreignKey(['c_id'], identity('c'), {
    name: 'x_c_id_fkey',
    referencedColumns: ['id'],
  });
  const c = table('c', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'c_pkey', columns: ['id'] },
  });
  const x = table('x', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'x_pkey', columns: ['id'] },
    foreignKeys: [key],
  });
  const baseline = model(c, x);
  const target = model({ ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } });

  assertPlan(baseline, target, [
    { kind: 'drop-table', table: identity('x') },
    {
      kind: 'drop-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey_v2', columns: ['id'] },
    },
  ]);
  simulate(baseline, target);
});

test('the diff replaces a foreign key under a primary-key change without a duplicate', () => {
  const before = foreignKey(['c_id'], identity('c'), {
    name: 'e_c_id_fkey',
    referencedColumns: ['id'],
  });
  const after = foreignKey(['c_id'], identity('c'), {
    name: 'e_c_id_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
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
    foreignKeys: [before],
  });
  const cTarget = { ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } };
  const eTarget = table('e', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'e_pkey', columns: ['id'] },
    foreignKeys: [after],
  });
  const baseline = model(c, e);
  const target = model(cTarget, eTarget);

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('e'), foreignKey: before },
    {
      kind: 'drop-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('c'),
      primaryKey: { name: 'c_pkey_v2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('e'), foreignKey: after },
  ]);
  simulate(baseline, target);
});

test('a removed primary key drops before the column it covers', () => {
  const baseline = model(
    table('t', { columns: [column('id')], primaryKey: { name: 't_pkey', columns: ['id'] } }),
  );
  const target = model(table('t'));

  assertPlan(baseline, target, [
    {
      kind: 'drop-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['id'] },
    },
    { kind: 'drop-column', table: identity('t'), column: column('id') },
  ]);
});

test('a primary-key change splits into a drop before column work and an add after it', () => {
  const baseline = model(
    table('t', {
      columns: [column('a'), column('b')],
      primaryKey: { name: 't_pkey', columns: ['a'] },
    }),
  );
  const target = model(
    table('t', {
      columns: [column('b'), column('c')],
      primaryKey: { columns: ['c'] },
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'drop-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['a'] },
    },
    { kind: 'drop-column', table: identity('t'), column: column('a') },
    { kind: 'add-column', table: identity('t'), column: column('c') },
    { kind: 'add-primary-key', table: identity('t'), primaryKey: { columns: ['c'] } },
  ]);
});

test('a changed foreign key drops in phase 1 and adds in phase 18, around column work', () => {
  const parent = identity('parent');
  const before = foreignKey(['parent_id'], parent, {
    name: 't_parent_id_fkey',
    referencedColumns: ['id'],
  });
  const after = foreignKey(['parent_id'], parent, {
    name: 't_parent_id_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const parentTable = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });
  const baseline = model(
    parentTable,
    table('t', {
      columns: [column('parent_id', { type: 'integer' })],
      foreignKeys: [before],
    }),
  );
  const target = model(
    parentTable,
    table('t', {
      columns: [column('parent_id', { type: 'integer' }), column('label')],
      foreignKeys: [after],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('t'), foreignKey: before },
    { kind: 'add-column', table: identity('t'), column: column('label') },
    { kind: 'add-foreign-key', table: identity('t'), foreignKey: after },
  ]);
});

test('a named not-null rename decomposes into a drop and an add', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn2' })],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
    { kind: 'add-not-null', table: identity('t'), column: 'id', name: 't_id_nn2' },
  ]);
  simulate(baseline, target);
});

test('attaching and detaching a not-null name brackets the unnamed fact', () => {
  const unnamed = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true })] }),
  );
  const named = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn' })],
    }),
  );

  assertPlan(unnamed, named, [
    { kind: 'drop-not-null', table: identity('t'), column: 'id' },
    { kind: 'add-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
  ]);
  assertPlan(named, unnamed, [
    { kind: 'drop-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
    { kind: 'add-not-null', table: identity('t'), column: 'id' },
  ]);
  simulate(unnamed, named);
  simulate(named, unnamed);
});

test('a named not-null fact added or removed emits one step', () => {
  const nullable = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const named = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn' })],
    }),
  );

  assertPlan(nullable, named, [
    { kind: 'add-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
  ]);
  assertPlan(named, nullable, [
    { kind: 'drop-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
  ]);
  simulate(nullable, named);
  simulate(named, nullable);
});

test('a mixed type and not-null-name change keeps the alter-column name-free', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'bigint', notNull: true, notNullName: 't_id_nn2' })],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'type', before: 'integer', after: 'bigint' }],
      attributes: { type: 'bigint' },
    },
    { kind: 'add-not-null', table: identity('t'), column: 'id', name: 't_id_nn2' },
  ]);
  simulate(baseline, target);
});

test('the not-null steps bracket the column alterations in phase order', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn' }),
        column('v'),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', { type: 'bigint', notNull: true, notNullName: 't_id_nn2' }),
        column('v', { notNull: true }),
        column('w'),
      ],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'add-column', table: identity('t'), column: column('w') },
    { kind: 'drop-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'type', before: 'integer', after: 'bigint' }],
      attributes: { type: 'bigint' },
    },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'v',
      fields: [{ field: 'notNull', before: false, after: true }],
    },
    { kind: 'add-not-null', table: identity('t'), column: 'id', name: 't_id_nn2' },
  ]);
  simulate(baseline, target);
});

test('no alter-column step ever carries a not-null name', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('a', { type: 'integer', notNull: true, notNullName: 't_a_nn' }),
        column('b', { type: 'integer', notNull: true, notNullName: 't_b_nn' }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('a', { type: 'bigint', notNull: true, notNullName: 't_a_nn2', default: '0' }),
        column('b', { type: 'integer' }),
      ],
    }),
  );

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(
    steps.filter((step) => step.kind === 'alter-column'),
    [
      {
        kind: 'alter-column',
        table: identity('t'),
        name: 'a',
        fields: [
          { field: 'type', before: 'integer', after: 'bigint' },
          { field: 'default', after: '0' },
        ],
        attributes: { type: 'bigint' },
      },
    ],
  );
  for (const step of steps) {
    if (step.kind !== 'alter-column') continue;
    for (const field of step.fields) {
      assert.notEqual(field.field, 'notNullName', 'a name must ride its own step');
    }
  }
  simulate(baseline, target);
});

test('an attribute-only constraint change decomposes into its drop and add halves', () => {
  const beforeUnique = uniqueConstraint(['a'], { name: 't_a_key', deferrable: true });
  const afterUnique = uniqueConstraint(['a'], {
    name: 't_a_key',
    deferrable: true,
    initiallyDeferred: true,
  });
  const beforeCheck = checkConstraint('a > 0', { name: 't_a_check' });
  const afterCheck = checkConstraint('a > 0', { name: 't_a_check', enforcement: 'not-valid' });
  const beforeKey = foreignKey(['a'], identity('u'), {
    name: 't_a_fkey',
    referencedColumns: ['id'],
  });
  const afterKey = foreignKey(['a'], identity('u'), {
    name: 't_a_fkey',
    referencedColumns: ['id'],
    enforcement: 'not-enforced',
  });
  const parent = table('u', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { columns: ['id'] },
  });
  const baseline = model(
    parent,
    table('t', {
      columns: [column('a')],
      uniqueConstraints: [beforeUnique],
      checkConstraints: [beforeCheck],
      foreignKeys: [beforeKey],
    }),
  );
  const target = model(
    parent,
    table('t', {
      columns: [column('a')],
      uniqueConstraints: [afterUnique],
      checkConstraints: [afterCheck],
      foreignKeys: [afterKey],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('t'), foreignKey: beforeKey },
    { kind: 'drop-check-constraint', table: identity('t'), checkConstraint: beforeCheck },
    { kind: 'drop-unique-constraint', table: identity('t'), uniqueConstraint: beforeUnique },
    { kind: 'add-unique-constraint', table: identity('t'), uniqueConstraint: afterUnique },
    { kind: 'add-check-constraint', table: identity('t'), checkConstraint: afterCheck },
    { kind: 'add-foreign-key', table: identity('t'), foreignKey: afterKey },
  ]);
  simulate(baseline, target);
});

test('an attribute-only foreign-key change coinciding with a primary-key change is set aside once', () => {
  const before = foreignKey(['pid'], identity('parent'), {
    name: 'child_pid_fkey',
    referencedColumns: ['id'],
  });
  const after = foreignKey(['pid'], identity('parent'), {
    name: 'child_pid_fkey',
    referencedColumns: ['id'],
    enforcement: 'not-valid',
  });
  const baseline = model(
    table('parent', {
      columns: [column('id', { type: 'integer', notNull: true })],
      primaryKey: { name: 'parent_pkey', columns: ['id'] },
    }),
    table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [before] }),
  );
  const target = model(
    table('parent', {
      columns: [column('id', { type: 'integer', notNull: true })],
      primaryKey: { name: 'parent_pkey2', columns: ['id'] },
    }),
    table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [after] }),
  );

  // The attribute-only foreign-key change is the diff's own drop + add; threading the new
  // fields through the synthesis key keeps the primary-key change from setting aside a second
  // pair for the same foreign key.
  const { steps } = plan(baseline, target);
  assert.equal(steps.filter((step) => step.kind === 'drop-foreign-key').length, 1);
  assert.equal(steps.filter((step) => step.kind === 'add-foreign-key').length, 1);
  assert.deepStrictEqual(steps, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: before },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'parent_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'parent_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: after },
  ]);
  simulate(baseline, target);
});

test('an attribute-only foreign-key deferrability change coinciding with a primary-key change is set aside once', () => {
  // Baseline and target differ only on the field under test, so the diff's drop + add pair is
  // the only pair: if the synthesis key dropped that field, the dependent-FK synthesis would
  // fire a second drop + add for the same foreign key.
  const cases = [
    { before: { deferrable: true }, after: {} },
    { before: { deferrable: true, initiallyDeferred: true }, after: { deferrable: true } },
  ] as const;
  for (const fields of cases) {
    const before = foreignKey(['pid'], identity('parent'), {
      name: 'child_pid_fkey',
      referencedColumns: ['id'],
      ...fields.before,
    });
    const after = foreignKey(['pid'], identity('parent'), {
      name: 'child_pid_fkey',
      referencedColumns: ['id'],
      ...fields.after,
    });
    const baseline = model(
      table('parent', {
        columns: [column('id', { type: 'integer', notNull: true })],
        primaryKey: { name: 'parent_pkey', columns: ['id'] },
      }),
      table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [before] }),
    );
    const target = model(
      table('parent', {
        columns: [column('id', { type: 'integer', notNull: true })],
        primaryKey: { name: 'parent_pkey2', columns: ['id'] },
      }),
      table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [after] }),
    );

    const { steps } = plan(baseline, target);
    const label = JSON.stringify(fields);
    assert.equal(
      steps.filter((step) => step.kind === 'drop-foreign-key').length,
      1,
      `one drop-foreign-key for ${label}`,
    );
    assert.equal(
      steps.filter((step) => step.kind === 'add-foreign-key').length,
      1,
      `one add-foreign-key for ${label}`,
    );
    simulate(baseline, target);
  }
});

test('column payloads keep their exact contents', () => {
  const baseline = model(table('t', { columns: [column('a')] }));
  const target = model(
    table('t', {
      columns: [
        column('a', { type: 'character varying(12)', notNull: true, default: "'x'" }),
        column('b', { type: 'numeric(12,2)', notNull: false, default: '0' }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'add-column',
      table: identity('t'),
      column: { name: 'b', type: 'numeric(12,2)', notNull: false, default: '0' },
    },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'a',
      fields: [
        { field: 'type', before: 'text', after: 'character varying(12)' },
        { field: 'notNull', before: false, after: true },
        { field: 'default', after: "'x'" },
      ],
      attributes: { type: 'character varying(12)' },
    },
  ]);
});

test('column payloads in steps carry an independent identity', () => {
  const sourceIdentity = () => identityColumn({ sequenceName: identity('t_id_seq') });
  const gone = column('gone', { type: 'integer', notNull: true, identity: sourceIdentity() });
  const fresh = column('fresh', { type: 'integer', notNull: true, identity: sourceIdentity() });
  const freshTableColumn = column('id', {
    type: 'integer',
    notNull: true,
    identity: sourceIdentity(),
  });

  const baseline = model(table('t', { columns: [gone] }));
  const target = model(
    table('t', { columns: [fresh] }),
    table('u', { columns: [freshTableColumn] }),
  );

  const { steps } = plan(baseline, target);
  const dropColumn = steps.find((step) => step.kind === 'drop-column');
  const addColumn = steps.find((step) => step.kind === 'add-column');
  const createTable = steps.find((step) => step.kind === 'create-table');

  const cases: (readonly [Identity, Identity])[] = [];
  assert.equal(dropColumn?.kind, 'drop-column');
  if (dropColumn?.kind === 'drop-column') cases.push([dropColumn.column.identity!, gone.identity!]);
  assert.equal(addColumn?.kind, 'add-column');
  if (addColumn?.kind === 'add-column') cases.push([addColumn.column.identity!, fresh.identity!]);
  assert.equal(createTable?.kind, 'create-table');
  if (createTable?.kind === 'create-table') {
    cases.push([createTable.table.columns[0]!.identity!, freshTableColumn.identity!]);
  }
  assert.equal(cases.length, 3);

  for (const [payload, source] of cases) {
    // Distinct objects at every level, in both directions.
    assert.notEqual(payload, source);
    assert.notEqual(payload.sequenceName, source.sequenceName);

    (payload as Mutable<Identity>).increment = '9';
    (payload.sequenceName as Mutable<SequenceIdentity>).name = 'payload';
    assert.equal(source.increment, '1');
    assert.equal(source.sequenceName?.name, 't_id_seq');

    (source as Mutable<Identity>).increment = '7';
    (source.sequenceName as Mutable<SequenceIdentity>).name = 'model';
    assert.equal(payload.increment, '9');
    assert.equal(payload.sequenceName?.name, 'payload');
  }
});

test('a mixed migration pins the exact step sequence across the nine original table phases', () => {
  const audit = table('audit', { columns: [column('id')] });
  const legacy = table('legacy', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'legacy_pkey', columns: ['id'] },
  });
  const legacyNotes = table('legacy_notes', {
    columns: [column('id'), column('legacy_id', { type: 'integer' })],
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
  const ordersForeignKey = foreignKey(['legacy_id'], identity('legacy'), {
    name: 'orders_legacy_id_fkey',
    referencedColumns: ['id'],
  });
  const orders = table('orders', {
    columns: [column('id'), column('legacy_id', { type: 'integer' })],
    foreignKeys: [ordersForeignKey],
  });
  const obsoleteForeignKey = foreignKey(['obsolete'], identity('legacy'), {
    name: 'users_obsolete_fkey',
    referencedColumns: ['id'],
  });
  const groupForeignKeyBefore = foreignKey(['group_id'], identity('groups'), {
    name: 'users_group_id_fkey',
    referencedColumns: ['id'],
  });
  const groupForeignKeyAfter = foreignKey(['group_id'], identity('groups'), {
    name: 'users_group_id_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const users = table('users', {
    columns: [
      column('id'),
      column('name', { type: 'character varying(12)' }),
      column('obsolete', { type: 'integer' }),
      column('group_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
    foreignKeys: [obsoleteForeignKey, groupForeignKeyBefore],
  });

  const ordersTarget = table('orders', {
    columns: [column('id'), column('legacy_id', { type: 'integer' })],
  });
  const sessionsForeignKey = foreignKey(['user_id'], identity('users'), {
    name: 'sessions_user_id_fkey',
    referencedColumns: ['id'],
  });
  const sessions = table('sessions', {
    columns: [column('id'), column('user_id')],
    primaryKey: { name: 'sessions_pkey', columns: ['id'] },
    foreignKeys: [sessionsForeignKey],
  });
  const usersTarget = table('users', {
    columns: [
      column('id'),
      column('name'),
      column('group_id', { type: 'integer' }),
      column('email'),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: [groupForeignKeyAfter],
  });
  const baseline = model(audit, legacy, legacyNotes, groups, orders, users);
  const target = model(groups, ordersTarget, sessions, usersTarget);

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('orders'), foreignKey: ordersForeignKey },
    { kind: 'drop-foreign-key', table: identity('users'), foreignKey: obsoleteForeignKey },
    { kind: 'drop-foreign-key', table: identity('users'), foreignKey: groupForeignKeyBefore },
    { kind: 'drop-table', table: identity('audit') },
    { kind: 'drop-table', table: identity('legacy_notes') },
    { kind: 'drop-table', table: identity('legacy') },
    {
      kind: 'drop-primary-key',
      table: identity('users'),
      primaryKey: { name: 'users_pkey', columns: ['id'] },
    },
    {
      kind: 'drop-column',
      table: identity('users'),
      column: column('obsolete', { type: 'integer' }),
    },
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'sessions',
        columns: [column('id'), column('user_id')],
        primaryKey: { name: 'sessions_pkey', columns: ['id'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    { kind: 'add-column', table: identity('users'), column: column('email') },
    {
      kind: 'alter-column',
      table: identity('users'),
      name: 'name',
      fields: [{ field: 'type', before: 'character varying(12)', after: 'text' }],
      attributes: { type: 'text' },
    },
    {
      kind: 'add-primary-key',
      table: identity('users'),
      primaryKey: { columns: ['id'] },
    },
    {
      kind: 'add-foreign-key',
      table: identity('sessions'),
      foreignKey: sessionsForeignKey,
    },
    {
      kind: 'add-foreign-key',
      table: identity('users'),
      foreignKey: groupForeignKeyAfter,
    },
  ]);
  simulate(baseline, target);
});

test('an added table attaches its constraints and indexes in phase order', () => {
  const unique = uniqueConstraint(['email'], { name: 'users_email_key' });
  const check = checkConstraint('length(email) > 0', { name: 'users_email_check' });
  const entry = index(['email'], { name: 'users_email_idx' });
  const columns = [column('email')];
  const users = table('users', {
    columns,
    uniqueConstraints: [unique],
    checkConstraints: [check],
    indexes: [entry],
  });

  assertPlan(model(), model(users), [
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'users',
        columns,
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    { kind: 'add-unique-constraint', table: identity('users'), uniqueConstraint: unique },
    { kind: 'add-check-constraint', table: identity('users'), checkConstraint: check },
    { kind: 'create-index', owner: { kind: 'table', table: identity('users') }, index: entry },
  ]);
  simulate(model(), model(users));
});

test('a removed table carries its constraints and indexes away without member drops', () => {
  const columns = [column('a'), column('b')];
  const gone = table('gone', {
    columns,
    uniqueConstraints: [uniqueConstraint(['a'], { name: 'gone_a_key' })],
    checkConstraints: [checkConstraint('a > 0', { name: 'gone_a_check' })],
    indexes: [index(['b'], { name: 'gone_b_idx' })],
  });

  // The table drop cascades its members, so the plan emits exactly one step: per-member drops
  // would fail after the table is gone.
  assertPlan(model(gone), model(), [{ kind: 'drop-table', table: identity('gone') }]);
  simulate(model(gone), model());
});

test('a unique constraint add, change, or drop becomes its own step', () => {
  const columns = [column('email')];
  const without = table('users', { columns });
  const unnamed = table('users', { columns, uniqueConstraints: [uniqueConstraint(['email'])] });
  const named = table('users', {
    columns,
    uniqueConstraints: [uniqueConstraint(['email'], { name: 'users_email_key' })],
  });

  assertPlan(model(without), model(unnamed), [
    {
      kind: 'add-unique-constraint',
      table: identity('users'),
      uniqueConstraint: uniqueConstraint(['email']),
    },
  ]);
  assertPlan(model(named), model(without), [
    {
      kind: 'drop-unique-constraint',
      table: identity('users'),
      uniqueConstraint: uniqueConstraint(['email'], { name: 'users_email_key' }),
    },
  ]);
  assertPlan(model(unnamed), model(named), [
    {
      kind: 'drop-unique-constraint',
      table: identity('users'),
      uniqueConstraint: uniqueConstraint(['email']),
    },
    {
      kind: 'add-unique-constraint',
      table: identity('users'),
      uniqueConstraint: uniqueConstraint(['email'], { name: 'users_email_key' }),
    },
  ]);
  simulate(model(unnamed), model(named));
});

test('a check constraint add, change, or drop becomes its own step', () => {
  const columns = [column('price')];
  const without = table('orders', { columns });
  const strict = table('orders', { columns, checkConstraints: [checkConstraint('price > 0')] });
  const loose = table('orders', {
    columns,
    checkConstraints: [checkConstraint('price >= 0', { name: 'orders_price_check' })],
  });

  assertPlan(model(without), model(strict), [
    {
      kind: 'add-check-constraint',
      table: identity('orders'),
      checkConstraint: checkConstraint('price > 0'),
    },
  ]);
  assertPlan(model(loose), model(without), [
    {
      kind: 'drop-check-constraint',
      table: identity('orders'),
      checkConstraint: checkConstraint('price >= 0', { name: 'orders_price_check' }),
    },
  ]);
  // A changed expression is a removal and an addition, never a rename.
  assertPlan(model(strict), model(loose), [
    {
      kind: 'drop-check-constraint',
      table: identity('orders'),
      checkConstraint: checkConstraint('price > 0'),
    },
    {
      kind: 'add-check-constraint',
      table: identity('orders'),
      checkConstraint: checkConstraint('price >= 0', { name: 'orders_price_check' }),
    },
  ]);
  simulate(model(strict), model(loose));
});

test('an exclusion constraint add, change, or drop becomes its own step', () => {
  const columns = [column('a')];
  const before = table('t', {
    columns,
    exclusionConstraints: [exclusionConstraint('a WITH =', { name: 't_excl' })],
  });
  const after = table('t', {
    columns,
    exclusionConstraints: [exclusionConstraint('a WITH =', { name: 't_excl', where: 'a > 0' })],
  });
  const without = table('t', { columns });

  assertPlan(model(without), model(before), [
    {
      kind: 'add-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('a WITH =', { name: 't_excl' }),
    },
  ]);
  assertPlan(model(before), model(without), [
    {
      kind: 'drop-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('a WITH =', { name: 't_excl' }),
    },
  ]);
  assertPlan(model(before), model(after), [
    {
      kind: 'drop-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('a WITH =', { name: 't_excl' }),
    },
    {
      kind: 'add-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('a WITH =', { name: 't_excl', where: 'a > 0' }),
    },
  ]);
});

test('exclusion drops follow check drops and exclusion adds follow check adds', () => {
  const columns = [column('a')];
  const baseline = table('t', {
    columns,
    checkConstraints: [checkConstraint('a > 0')],
    exclusionConstraints: [exclusionConstraint('a WITH =')],
  });
  const target = table('t', {
    columns,
    checkConstraints: [checkConstraint('a > 1')],
    exclusionConstraints: [exclusionConstraint('a WITH <>')],
  });

  assert.deepStrictEqual(plan(model(baseline), model(target)).steps, [
    {
      kind: 'drop-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('a > 0'),
    },
    {
      kind: 'drop-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('a WITH ='),
    },
    {
      kind: 'add-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('a > 1'),
    },
    {
      kind: 'add-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('a WITH <>'),
    },
  ]);
});

test('an added table attaches its exclusion constraints with their own steps', () => {
  const entry = exclusionConstraint('a WITH =', { name: 't_excl' });
  const added = table('t', { columns: [column('a')], exclusionConstraints: [entry] });

  const withoutExclusions: Mutable<Table> = { ...added };
  delete (withoutExclusions as { exclusionConstraints?: readonly ExclusionConstraint[] })
    .exclusionConstraints;
  assert.deepStrictEqual(plan(model(), model(added)).steps, [
    {
      kind: 'create-table',
      table: withoutExclusions,
    },
    {
      kind: 'add-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: entry,
    },
  ]);
});

test('an index add or drop becomes its own step', () => {
  const columns = [column('email')];
  const entry = index(['email'], { name: 'users_email_idx', unique: true });
  const without = table('users', { columns });
  const withIndex = table('users', { columns, indexes: [entry] });

  assertPlan(model(without), model(withIndex), [
    { kind: 'create-index', owner: { kind: 'table', table: identity('users') }, index: entry },
  ]);
  assertPlan(model(withIndex), model(without), [
    { kind: 'drop-index', owner: { kind: 'table', table: identity('users') }, index: entry },
  ]);
  simulate(model(without), model(withIndex));
  simulate(model(withIndex), model(without));
});

test('a changed index decomposes into a drop and a create', () => {
  const columns = [column('a'), column('b')];
  const before = index(['a'], { name: 't_idx' });
  const after = index(['a', 'b'], { name: 't_idx', unique: true });
  const baseline = table('t', { columns, indexes: [before] });
  const target = table('t', { columns, indexes: [after] });

  assertPlan(model(baseline), model(target), [
    { kind: 'drop-index', owner: { kind: 'table', table: identity('t') }, index: before },
    { kind: 'create-index', owner: { kind: 'table', table: identity('t') }, index: after },
  ]);
  simulate(model(baseline), model(target));
});

test('an added concurrent index stands alone after the transactional steps', () => {
  const columns = [column('email')];
  const entry = index(['email'], { name: 'users_email_idx', concurrently: true });
  const users = table('users', { columns, indexes: [entry] });

  const { steps, groups } = plan(model(), model(users));
  assert.deepStrictEqual(steps, [
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'users',
        columns,
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    {
      kind: 'create-index-concurrently',
      owner: { kind: 'table', table: identity('users') },
      index: entry,
    },
  ]);
  assert.deepStrictEqual(groups, [
    { start: 0, end: 1, transactional: true },
    { start: 1, end: 2, transactional: false },
  ]);
  simulate(model(), model(users));
});

test('a dropped concurrent index is a standalone step', () => {
  const columns = [column('email')];
  const entry = index(['email'], { name: 'users_email_idx', concurrently: true });
  const users = table('users', { columns, indexes: [entry] });

  const { steps, groups } = plan(model(users), model(table('users', { columns })));
  assert.deepStrictEqual(steps, [
    {
      kind: 'drop-index-concurrently',
      owner: { kind: 'table', table: identity('users') },
      index: entry,
    },
  ]);
  assert.deepStrictEqual(groups, [{ start: 0, end: 1, transactional: false }]);
  simulate(model(users), model(table('users', { columns })));
});

test('a changed index takes each flag from its own side', () => {
  const columns = [column('a'), column('b')];
  const source = index(['a'], { name: 't_idx' });
  const sourceConcurrent = index(['a'], { name: 't_idx', concurrently: true });
  const target = index(['a', 'b'], { name: 't_idx' });
  const targetConcurrent = index(['a', 'b'], { name: 't_idx', concurrently: true });
  const lazySource = table('t', { columns, indexes: [source] });
  const concurrentSource = table('t', { columns, indexes: [sourceConcurrent] });
  const lazyTarget = table('t', { columns, indexes: [target] });
  const concurrentTarget = table('t', { columns, indexes: [targetConcurrent] });

  // The baseline's flag drives the drop; the target's flag drives the create.
  const escalating = plan(model(lazySource), model(concurrentTarget));
  assert.deepStrictEqual(escalating.steps, [
    { kind: 'drop-index', owner: { kind: 'table', table: identity('t') }, index: source },
    {
      kind: 'create-index-concurrently',
      owner: { kind: 'table', table: identity('t') },
      index: targetConcurrent,
    },
  ]);
  assert.deepStrictEqual(escalating.groups, [
    { start: 0, end: 1, transactional: true },
    { start: 1, end: 2, transactional: false },
  ]);

  const settling = plan(model(concurrentSource), model(lazyTarget));
  assert.deepStrictEqual(settling.steps, [
    {
      kind: 'drop-index-concurrently',
      owner: { kind: 'table', table: identity('t') },
      index: sourceConcurrent,
    },
    { kind: 'create-index', owner: { kind: 'table', table: identity('t') }, index: target },
  ]);
  assert.deepStrictEqual(settling.groups, [
    { start: 0, end: 1, transactional: false },
    { start: 1, end: 2, transactional: true },
  ]);
  simulate(model(concurrentSource), model(lazyTarget));
});

test('an index flag-only difference produces no plan', () => {
  const columns = [column('a')];
  const lazy = table('t', { columns, indexes: [index(['a'], { name: 't_idx' })] });
  const concurrent = table('t', {
    columns,
    indexes: [index(['a'], { name: 't_idx', concurrently: true })],
  });

  assertPlan(model(lazy), model(concurrent), []);
  assertPlan(model(concurrent), model(lazy), []);
});

test('a mixed migration pins the exact step sequence across all eighteen table phases', () => {
  const parent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });

  const goneForeignKey = foreignKey(['parent_id'], identity('parent'), {
    name: 'gone_parent_id_fkey',
    referencedColumns: ['id'],
  });
  const gone = table('gone', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'gone_pkey', columns: ['id'] },
    foreignKeys: [goneForeignKey],
  });

  const obsoleteKey = uniqueConstraint(['obsolete'], { name: 'kept_obsolete_key' });
  const obsoleteCheck = checkConstraint('obsolete > 0', { name: 'kept_obsolete_check' });
  const obsoleteIndex = index(['obsolete'], { name: 'kept_obsolete_idx' });
  const obsoleteForeignKey = foreignKey(['obsolete'], identity('parent'), {
    name: 'kept_obsolete_fkey',
    referencedColumns: ['id'],
  });
  const keptBefore = table('kept', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('obsolete', { type: 'integer' }),
      column('note'),
      column('target_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'kept_pkey', columns: ['id'] },
    foreignKeys: [obsoleteForeignKey],
    uniqueConstraints: [obsoleteKey],
    checkConstraints: [obsoleteCheck],
    indexes: [obsoleteIndex],
  });

  const liveForeignKey = foreignKey(['target_id'], identity('parent'), {
    name: 'kept_target_id_fkey',
    referencedColumns: ['id'],
  });
  const liveKey = uniqueConstraint(['target_id'], { name: 'kept_target_id_key' });
  const liveCheck = checkConstraint('target_id > 0', { name: 'kept_target_id_check' });
  const liveIndex = index(['target_id'], { name: 'kept_target_id_idx' });
  const keptAfter = table('kept', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('note', { type: 'character varying(12)' }),
      column('target_id', { type: 'integer' }),
      column('fresh', { type: 'integer' }),
    ],
    primaryKey: { name: 'kept_pkey', columns: ['id', 'fresh'] },
    foreignKeys: [liveForeignKey],
    uniqueConstraints: [liveKey],
    checkConstraints: [liveCheck],
    indexes: [liveIndex],
    persistence: 'unlogged',
  });

  const freshForeignKey = foreignKey(['parent_id'], identity('parent'), {
    name: 'fresh_parent_id_fkey',
    referencedColumns: ['id'],
  });
  const freshKey = uniqueConstraint(['id'], { name: 'fresh_id_key' });
  const freshCheck = checkConstraint('id > 0', { name: 'fresh_id_check' });
  const freshIndex = index(['parent_id'], { name: 'fresh_parent_id_idx' });
  const fresh = table('fresh', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'fresh_pkey', columns: ['id'] },
    foreignKeys: [freshForeignKey],
    uniqueConstraints: [freshKey],
    checkConstraints: [freshCheck],
    indexes: [freshIndex],
  });

  const baseline = model(keptBefore, gone, parent);
  const target = model(keptAfter, fresh, parent);

  assertPlan(baseline, target, [
    // Phase 1: drop-foreign-key.
    { kind: 'drop-foreign-key', table: identity('kept'), foreignKey: obsoleteForeignKey },
    // Phase 2: drop-index.
    { kind: 'drop-index', owner: { kind: 'table', table: identity('kept') }, index: obsoleteIndex },
    // Phase 3: drop-check-constraint.
    { kind: 'drop-check-constraint', table: identity('kept'), checkConstraint: obsoleteCheck },
    // Phase 4: drop-unique-constraint.
    { kind: 'drop-unique-constraint', table: identity('kept'), uniqueConstraint: obsoleteKey },
    // Phase 5: drop-table.
    { kind: 'drop-table', table: identity('gone') },
    // Phase 6: drop-primary-key.
    {
      kind: 'drop-primary-key',
      table: identity('kept'),
      primaryKey: { name: 'kept_pkey', columns: ['id'] },
    },
    // Phase 7: drop-column.
    {
      kind: 'drop-column',
      table: identity('kept'),
      column: column('obsolete', { type: 'integer' }),
    },
    // Phase 8: create-table.
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'fresh',
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('parent_id', { type: 'integer' }),
        ],
        primaryKey: { name: 'fresh_pkey', columns: ['id'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    // Phase 9: add-column.
    { kind: 'add-column', table: identity('kept'), column: column('fresh', { type: 'integer' }) },
    // Phase 11: alter-column.
    {
      kind: 'alter-column',
      table: identity('kept'),
      name: 'note',
      fields: [{ field: 'type', before: 'text', after: 'character varying(12)' }],
      attributes: { type: 'character varying(12)' },
    },
    // Phase 13: alter-persistence.
    { kind: 'alter-persistence', table: identity('kept'), persistence: 'unlogged' },
    // Phase 14: add-primary-key.
    {
      kind: 'add-primary-key',
      table: identity('kept'),
      primaryKey: { name: 'kept_pkey', columns: ['id', 'fresh'] },
    },
    // Phase 15: add-unique-constraint, in diff order (fresh before kept).
    { kind: 'add-unique-constraint', table: identity('fresh'), uniqueConstraint: freshKey },
    { kind: 'add-unique-constraint', table: identity('kept'), uniqueConstraint: liveKey },
    // Phase 16: add-check-constraint.
    { kind: 'add-check-constraint', table: identity('fresh'), checkConstraint: freshCheck },
    { kind: 'add-check-constraint', table: identity('kept'), checkConstraint: liveCheck },
    // Phase 17: create-index.
    { kind: 'create-index', owner: { kind: 'table', table: identity('fresh') }, index: freshIndex },
    { kind: 'create-index', owner: { kind: 'table', table: identity('kept') }, index: liveIndex },
    // Phase 18: add-foreign-key.
    { kind: 'add-foreign-key', table: identity('fresh'), foreignKey: freshForeignKey },
    { kind: 'add-foreign-key', table: identity('kept'), foreignKey: liveForeignKey },
  ]);
  simulate(baseline, target);
});

test('alter-persistence lands between add-not-null and add-primary-key', () => {
  const baseline = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true })] }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, notNullName: 't_id_nn' })],
      primaryKey: { name: 't_pkey', columns: ['id'] },
      persistence: 'unlogged',
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-not-null', table: identity('t'), column: 'id' },
    { kind: 'add-not-null', table: identity('t'), column: 'id', name: 't_id_nn' },
    { kind: 'alter-persistence', table: identity('t'), persistence: 'unlogged' },
    {
      kind: 'add-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['id'] },
    },
  ]);
  simulate(baseline, target);
});

test('a persistence flip back to logged carries no persistence payload', () => {
  const unlogged = model(table('t', { columns: [column('c')], persistence: 'unlogged' }));
  const logged = model(table('t', { columns: [column('c')] }));

  assertPlan(unlogged, logged, [{ kind: 'alter-persistence', table: identity('t') }]);
  simulate(unlogged, logged);
});

test('an alter-column step keeps the diff order and carries the target attributes', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('c', {
          type: 'text',
          default: '0',
          collation: 'pg_catalog."C"',
          storage: 'extended',
          compression: 'lz4',
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('c', {
          type: 'bigint',
          notNull: true,
          default: '1',
          collation: 'pg_catalog."en_US"',
          storage: 'main',
        }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'c',
      fields: [
        { field: 'type', before: 'text', after: 'bigint' },
        { field: 'notNull', before: false, after: true },
        { field: 'default', before: '0', after: '1' },
        { field: 'collation', before: 'pg_catalog."C"', after: 'pg_catalog."en_US"' },
        { field: 'storage', before: 'extended', after: 'main' },
        { field: 'compression', before: 'lz4' },
      ],
      attributes: {
        type: 'bigint',
        collation: 'pg_catalog."en_US"',
        storage: 'main',
      },
    },
  ]);
  simulate(baseline, target);
});

test('an alter-column step carries a statistics-target field and the target carrier value', () => {
  const baseline = model(table('t', { columns: [column('c', { statisticsTarget: 100 })] }));
  const target = model(table('t', { columns: [column('c', { statisticsTarget: 500 })] }));

  assertPlan(baseline, target, [
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'c',
      fields: [{ field: 'statisticsTarget', before: 100, after: 500 }],
      attributes: { type: 'text', statisticsTarget: 500 },
    },
  ]);
  simulate(baseline, target);
});

test('an alter-column step carries a statistics-target reset with no carrier value', () => {
  const baseline = model(table('t', { columns: [column('c', { statisticsTarget: 500 })] }));
  const target = model(table('t', { columns: [column('c')] }));

  assertPlan(baseline, target, [
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'c',
      fields: [{ field: 'statisticsTarget', before: 500 }],
      attributes: { type: 'text' },
    },
  ]);
  simulate(baseline, target);
});

test('a create-table step carries the added table persistence as a copy', () => {
  const source = table('t', {
    columns: [
      column('c', {
        collation: 'pg_catalog."C"',
        storage: 'main',
        compression: 'pglz',
      }),
    ],
    persistence: 'unlogged',
  });

  const { steps } = plan(model(), model(source));
  assert.deepStrictEqual(steps, [
    {
      kind: 'create-table',
      table: table('t', {
        columns: [
          column('c', {
            collation: 'pg_catalog."C"',
            storage: 'main',
            compression: 'pglz',
          }),
        ],
        persistence: 'unlogged',
      }),
    },
  ]);

  const step = steps[0];
  if (step?.kind !== 'create-table') throw new Error('expected a create-table step');
  assert.notEqual(step.table, source);
  assert.equal(step.table.persistence, 'unlogged');
});

test('a deep-frozen model with constraints and indexes can be planned, and steps carry copies', () => {
  const sourceUnique = uniqueConstraint(['email'], { name: 'users_email_key' });
  const sourceCheck = checkConstraint('length(email) > 0', { name: 'users_email_check' });
  const sourceIndex = index(['email'], { name: 'users_email_idx' });
  const baseline = deepFreeze(model(table('users', { columns: [column('email')] })));
  const target = deepFreeze(
    model(
      table('users', {
        columns: [column('email')],
        uniqueConstraints: [sourceUnique],
        checkConstraints: [sourceCheck],
        indexes: [sourceIndex],
      }),
    ),
  );

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    { kind: 'add-unique-constraint', table: identity('users'), uniqueConstraint: sourceUnique },
    { kind: 'add-check-constraint', table: identity('users'), checkConstraint: sourceCheck },
    {
      kind: 'create-index',
      owner: { kind: 'table', table: identity('users') },
      index: sourceIndex,
    },
  ]);

  const uniqueStep = steps[0];
  if (uniqueStep?.kind !== 'add-unique-constraint') throw new Error('expected a unique add');
  assert.notEqual(uniqueStep.uniqueConstraint, sourceUnique);
  assert.notEqual(uniqueStep.uniqueConstraint.columns, sourceUnique.columns);

  const checkStep = steps[1];
  if (checkStep?.kind !== 'add-check-constraint') throw new Error('expected a check add');
  assert.notEqual(checkStep.checkConstraint, sourceCheck);

  const indexStep = steps[2];
  if (indexStep?.kind !== 'create-index') throw new Error('expected an index create');
  assert.notEqual(indexStep.index, sourceIndex);
  assert.notEqual(indexStep.index.columns, sourceIndex.columns);
});

test('an identity added to a kept column becomes one trailing add-identity step', () => {
  const baseline = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true })] }),
  );
  const added = identityColumn({ sequenceName: identity('t_id_seq') });
  const target = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true, identity: added })] }),
  );

  assertPlan(baseline, target, [
    { kind: 'add-identity', table: identity('t'), name: 'id', identity: added },
  ]);
  simulate(baseline, target);
});

test('an identity add runs after the table phases set the column NOT NULL', () => {
  const baseline = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'notNull', before: false, after: true }],
    },
    { kind: 'add-identity', table: identity('t'), name: 'id', identity: identityColumn() },
  ]);
  simulate(baseline, target);
});

test('a removed identity precedes DROP NOT NULL and SET DEFAULT on its column', () => {
  const serialDefault = "nextval('t_id_seq'::regclass)";
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
  );
  const target = {
    tables: [
      table('t', {
        columns: [column('id', { type: 'integer', default: serialDefault })],
      }),
    ],
    sequences: [sequence('t_id_seq', { dataType: 'integer' })],
    views: [],
    extensions: [],
  };

  assertPlan(baseline, target, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    { kind: 'create-sequence', sequence: sequence('t_id_seq', { dataType: 'integer' }) },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'id',
      fields: [
        { field: 'notNull', before: true, after: false },
        { field: 'default', after: serialDefault },
      ],
    },
  ]);
  simulate(baseline, target);
});

test('an added identity column adds the column plain and its identity last', () => {
  const added = column('id', { type: 'integer', notNull: true, identity: identityColumn() });
  const target = model(table('t', { columns: [added] }));

  assertPlan(model(table('t')), target, [
    { kind: 'add-column', table: identity('t'), column: added },
    { kind: 'add-identity', table: identity('t'), name: 'id', identity: identityColumn() },
  ]);
  simulate(model(table('t')), target);
});

test("an added table's identity columns add after the table, one step each", () => {
  const target = table('t', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn({ sequenceName: identity('t_id_seq') }),
      }),
      column('label'),
      column('n', {
        type: 'integer',
        notNull: true,
        identity: identityColumn({ generated: 'by default' }),
      }),
    ],
  });

  assertPlan(model(), model(target), [
    { kind: 'create-table', table: { ...target, foreignKeys: [] } },
    {
      kind: 'add-identity',
      table: identity('t'),
      name: 'id',
      identity: identityColumn({ sequenceName: identity('t_id_seq') }),
    },
    {
      kind: 'add-identity',
      table: identity('t'),
      name: 'n',
      identity: identityColumn({ generated: 'by default' }),
    },
  ]);
  simulate(model(), model(target));
});

test('a removed identity drops in the first phase, before the rest of the plan', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('t_id_seq') }),
        }),
      ],
    }),
  );
  const target = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true })] }),
    table('u', { columns: [column('x')] }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'u',
        columns: [column('x')],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
  ]);
  simulate(baseline, target);
});

test('a removed identity table or column needs no drop-identity step', () => {
  const removed = identityColumn({ sequenceName: identity('removed_seq') });
  const baseline = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true, identity: removed })] }),
    table('u', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('gone', { type: 'integer', notNull: true, identity: removed }),
      ],
    }),
  );
  const target = model(table('u', { columns: [column('id', { type: 'integer', notNull: true })] }));

  // The plan removes t wholesale and u.gone; PostgreSQL drops each identity sequence with its
  // owner, so neither column contributes a drop-identity — there is no drop to suppress,
  // because the identity never reaches the plan as its own removal.
  assertPlan(baseline, target, [
    { kind: 'drop-table', table: identity('t') },
    {
      kind: 'drop-column',
      table: identity('u'),
      column: column('gone', { type: 'integer', notNull: true, identity: removed }),
    },
  ]);
  simulate(baseline, target);
});

test('a stated sequence-name mismatch drops first and adds the target identity last', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('old_seq') }),
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('new_seq') }),
        }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    {
      kind: 'add-identity',
      table: identity('t'),
      name: 'id',
      identity: identityColumn({ sequenceName: identity('new_seq') }),
    },
  ]);
  simulate(baseline, target);
});

test('an identity option change becomes one alter-identity carrying every changed field', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({
            generated: 'by default',
            increment: '5',
            minValue: '2',
            maxValue: '100',
            start: '3',
            cache: '4',
            cycle: true,
          }),
        }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'alter-identity',
      table: identity('t'),
      name: 'id',
      fields: [
        { field: 'generated', before: 'always', after: 'by default' },
        { field: 'increment', before: '1', after: '5' },
        { field: 'minValue', before: '1', after: '2' },
        { field: 'maxValue', before: '2147483647', after: '100' },
        { field: 'start', before: '1', after: '3' },
        { field: 'cache', before: '1', after: '4' },
        { field: 'cycle', before: false, after: true },
      ],
    },
  ]);
  simulate(baseline, target);
});

test('an identity-only column change emits no alter-column step', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ generated: 'by default' }),
        }),
      ],
    }),
  );

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    {
      kind: 'alter-identity',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'generated', before: 'always', after: 'by default' }],
    },
  ]);
  assert.equal(
    steps.some((step) => step.kind === 'alter-column'),
    false,
  );
  simulate(baseline, target);
});

test('serial to identity drops the default, drops the sequence, then adds the identity', () => {
  const serialDefault = "nextval('t_id_seq'::regclass)";
  const baseline = {
    tables: [
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true, default: serialDefault })],
      }),
    ],
    sequences: [sequence('t_id_seq', { dataType: 'integer', ownedBy: owner('t', 'id') })],
    views: [],
    extensions: [],
  };
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('t_id_seq') }),
        }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'default', before: serialDefault }],
    },
    { kind: 'drop-sequence', sequence: identity('t_id_seq') },
    {
      kind: 'add-identity',
      table: identity('t'),
      name: 'id',
      identity: identityColumn({ sequenceName: identity('t_id_seq') }),
    },
  ]);
  simulate(baseline, target);
});

test('identity to serial drops the identity, creates the sequence, then sets the default', () => {
  const serialDefault = "nextval('t_id_seq'::regclass)";
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('t_id_seq') }),
        }),
      ],
    }),
  );
  const target = {
    tables: [
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true, default: serialDefault })],
      }),
    ],
    sequences: [sequence('t_id_seq', { dataType: 'integer' })],
    views: [],
    extensions: [],
  };

  assertPlan(baseline, target, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    { kind: 'create-sequence', sequence: sequence('t_id_seq', { dataType: 'integer' }) },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'default', after: serialDefault }],
    },
  ]);
  simulate(baseline, target);
});

test('identity steps pin the exact phase order across a mixed migration', () => {
  const bSerialDefault = "nextval('b_serial_id_seq'::regclass)";
  const fSerialDefault = "nextval('f_serial_id_seq'::regclass)";
  const baseline = sequenceModel(
    [
      sequence('b_serial_id_seq', { dataType: 'integer', ownedBy: owner('b_serial', 'id') }),
      sequence('gone_seq', { dataType: 'integer' }),
    ],
    table('a_keep', {
      columns: [
        column('id', { type: 'integer', notNull: true, identity: identityColumn() }),
        column('name'),
      ],
    }),
    table('b_serial', {
      columns: [column('id', { type: 'integer', notNull: true, default: bSerialDefault })],
    }),
    table('c_ident', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('old_seq') }),
        }),
      ],
    }),
    table('d_alter', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
    table('f_serial', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
  );
  const target = sequenceModel(
    [sequence('f_serial_id_seq', { dataType: 'integer', ownedBy: owner('f_serial', 'id') })],
    table('a_keep', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('name'),
        column('extra', { type: 'integer', notNull: true, identity: identityColumn() }),
      ],
    }),
    table('b_serial', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('b_serial_id_seq') }),
        }),
      ],
    }),
    table('c_ident', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ sequenceName: identity('new_seq') }),
        }),
      ],
    }),
    table('d_alter', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: identityColumn({ generated: 'by default' }),
        }),
      ],
    }),
    table('e_new', {
      columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
    }),
    table('f_serial', {
      columns: [column('id', { type: 'integer', notNull: true, default: fSerialDefault })],
    }),
  );

  assertPlan(baseline, target, [
    // Phase 2: identity drops, in diff order.
    { kind: 'drop-identity', table: identity('a_keep'), name: 'id' },
    { kind: 'drop-identity', table: identity('c_ident'), name: 'id' },
    { kind: 'drop-identity', table: identity('f_serial'), name: 'id' },
    // Phase 3: the conversion's replacement sequence, name-freed by the phase-2 drops.
    {
      kind: 'create-sequence',
      sequence: sequence('f_serial_id_seq', { dataType: 'integer' }),
    },
    // Phase 6: the table phases.
    {
      kind: 'create-table',
      table: {
        schema: 'public',
        name: 'e_new',
        columns: [column('id', { type: 'integer', notNull: true, identity: identityColumn() })],
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [],
        policies: [],
      },
    },
    {
      kind: 'add-column',
      table: identity('a_keep'),
      column: column('extra', { type: 'integer', notNull: true, identity: identityColumn() }),
    },
    {
      kind: 'alter-column',
      table: identity('b_serial'),
      name: 'id',
      fields: [{ field: 'default', before: bSerialDefault }],
    },
    {
      kind: 'alter-column',
      table: identity('f_serial'),
      name: 'id',
      fields: [{ field: 'default', after: fSerialDefault }],
    },
    // Phase 8: the replacement sequence's ownership.
    {
      kind: 'alter-sequence',
      sequence: identity('f_serial_id_seq'),
      fields: [{ field: 'ownedBy', after: owner('f_serial', 'id') }],
    },
    // Phase 10: sequence drops, after the table phases released them.
    { kind: 'drop-sequence', sequence: identity('b_serial_id_seq') },
    { kind: 'drop-sequence', sequence: identity('gone_seq') },
    // Phase 11: identity additions, then alters.
    {
      kind: 'add-identity',
      table: identity('a_keep'),
      name: 'extra',
      identity: identityColumn(),
    },
    {
      kind: 'add-identity',
      table: identity('b_serial'),
      name: 'id',
      identity: identityColumn({ sequenceName: identity('b_serial_id_seq') }),
    },
    {
      kind: 'add-identity',
      table: identity('c_ident'),
      name: 'id',
      identity: identityColumn({ sequenceName: identity('new_seq') }),
    },
    { kind: 'add-identity', table: identity('e_new'), name: 'id', identity: identityColumn() },
    {
      kind: 'alter-identity',
      table: identity('d_alter'),
      name: 'id',
      fields: [{ field: 'generated', before: 'always', after: 'by default' }],
    },
  ]);
  simulate(baseline, target);
});

test('a deep-frozen model with identities can be planned, and identity steps carry copies', () => {
  const before = identityColumn({ sequenceName: identity('old_seq') });
  const after = identityColumn({ generated: 'by default', sequenceName: identity('new_seq') });
  const baseline = deepFreeze(
    model(
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true, identity: before }), column('x')],
      }),
    ),
  );
  const target = deepFreeze(
    model(
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true, identity: after }), column('x')],
      }),
    ),
  );

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    { kind: 'add-identity', table: identity('t'), name: 'id', identity: after },
  ]);
  simulate(baseline, target);

  const [drop, add] = steps;
  assert.equal(drop?.kind, 'drop-identity');
  assert.equal(add?.kind, 'add-identity');
  if (drop?.kind === 'drop-identity') assert.notEqual(drop.table, baseline.tables[0]);
  if (add?.kind === 'add-identity') {
    assert.notEqual(add.identity, after);
    assert.notEqual(add.identity.sequenceName, after.sequenceName);
  }
});

test('structurally equal models in any insertion order produce deep-equal plans', () => {
  const groups = table('groups', {
    columns: [column('id')],
    primaryKey: { name: 'groups_pkey', columns: ['id'] },
  });
  const legacy = table('legacy', {
    columns: [column('id')],
    primaryKey: { name: 'legacy_pkey', columns: ['id'] },
  });
  const legacyNotes = table('legacy_notes', {
    columns: [column('id'), column('legacy_id')],
    foreignKeys: [foreignKey(['legacy_id'], identity('legacy'), { referencedColumns: ['id'] })],
  });
  const legacyKey = foreignKey(['legacy_id'], identity('legacy'), { referencedColumns: ['id'] });
  const groupKey = foreignKey(['group_id'], identity('groups'), { referencedColumns: ['id'] });
  const orders = (foreignKeys: readonly ForeignKey[]) =>
    table('orders', {
      columns: [column('id'), column('legacy_id'), column('group_id')],
      foreignKeys,
    });
  const aKey = foreignKey(['b_id'], identity('b'), { referencedColumns: ['id'] });
  const bKey = foreignKey(['a_id'], identity('a'), { referencedColumns: ['id'] });
  const a = table('a', {
    columns: [column('id'), column('b_id')],
    primaryKey: { name: 'a_pkey', columns: ['id'] },
    foreignKeys: [aKey],
  });
  const b = table('b', {
    columns: [column('id'), column('a_id')],
    primaryKey: { name: 'b_pkey', columns: ['id'] },
    foreignKeys: [bKey],
  });

  const firstBaseline = model(orders([legacyKey, groupKey]), a, b, legacy, legacyNotes, groups);
  const secondBaseline = model(groups, legacyNotes, legacy, b, orders([groupKey, legacyKey]), a);
  const firstTarget = model(orders([groupKey]), groups);
  const secondTarget = model(groups, orders([groupKey]));

  assert.deepStrictEqual(plan(firstBaseline, firstTarget), plan(secondBaseline, secondTarget));
  simulate(firstBaseline, firstTarget);
  simulate(secondBaseline, secondTarget);
});

test('a deep-frozen model can be planned, and steps carry independent copies', () => {
  const removed = table('u', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'u_pkey', columns: ['id'] },
  });
  const selfKey = foreignKey(['a'], identity('t'), {
    name: 't_a_fkey',
    referencedColumns: ['id'],
  });
  const added = column('b', { type: 'integer', notNull: true, default: '1' });
  const tBaseline = table('t', {
    columns: [column('a', { type: 'integer' }), column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    foreignKeys: [selfKey],
  });
  const tTarget = table('t', {
    columns: [
      column('a', { type: 'integer' }),
      column('id', { type: 'integer', notNull: true }),
      added,
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
  });
  const baseline = deepFreeze(model(tBaseline, removed));
  const target = deepFreeze(model(tTarget));

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    { kind: 'drop-foreign-key', table: identity('t'), foreignKey: selfKey },
    { kind: 'drop-table', table: identity('u') },
    { kind: 'add-column', table: identity('t'), column: added },
  ]);
  simulate(baseline, target);

  const [dropKey, dropTable, addColumn] = steps;
  assert.equal(dropKey?.kind, 'drop-foreign-key');
  if (dropKey?.kind === 'drop-foreign-key') {
    assert.notEqual(dropKey.foreignKey, selfKey);
    assert.notEqual(dropKey.foreignKey.columns, selfKey.columns);
    assert.notEqual(dropKey.foreignKey.referencedTable, selfKey.referencedTable);
    assert.notEqual(dropKey.foreignKey.referencedColumns, selfKey.referencedColumns);
  }
  assert.equal(dropTable?.kind, 'drop-table');
  if (dropTable?.kind === 'drop-table') assert.notEqual(dropTable.table, removed);
  assert.equal(addColumn?.kind, 'add-column');
  if (addColumn?.kind === 'add-column') assert.notEqual(addColumn.column, added);
});

test('seeded pseudo-random model pairs keep every ordering invariant', () => {
  const random = randomOf(0x5eed5eed);
  let drops = 0;
  let creates = 0;
  let cuts = 0;
  let keyChanges = 0;
  let setAsides = 0;
  let uniqueAdds = 0;
  let uniqueDrops = 0;
  let checkAdds = 0;
  let checkDrops = 0;
  let indexCreates = 0;
  let indexDrops = 0;
  let concurrentIndexCreates = 0;
  let concurrentIndexDrops = 0;
  let identityAdds = 0;
  let identityDrops = 0;
  let identityAlters = 0;
  let recreations = 0;
  let sequenceCreates = 0;
  let sequenceDrops = 0;
  let sequenceAlters = 0;
  for (let round = 0; round < 500; round += 1) {
    const { baseline, target } = generatePair(random);
    try {
      simulate(baseline, target);
    } catch (error) {
      throw new Error(
        `round ${round} failed: ${(error as Error).message}\n${JSON.stringify({ baseline, target })}`,
        { cause: error },
      );
    }
    const targetKeys = new Set(target.tables.map(keyOf));
    const surviving = new Map(
      target.tables.map((table) => [keyOf(table), new Set(table.foreignKeys.map(foreignKeyKey))]),
    );
    const { steps } = plan(baseline, target);
    for (const step of steps) {
      if (
        step.kind === 'create-index' ||
        step.kind === 'create-index-concurrently' ||
        step.kind === 'drop-index' ||
        step.kind === 'drop-index-concurrently'
      ) {
        const concurrent =
          step.kind === 'create-index-concurrently' || step.kind === 'drop-index-concurrently';
        assert.equal(
          step.index.concurrently === true,
          concurrent,
          `round ${round}: ${step.kind} must ${concurrent ? '' : 'not '}carry the concurrent flag`,
        );
      }
    }
    if (recreatesIdentity(steps)) recreations += 1;
    if (steps.some((step) => step.kind === 'create-sequence')) sequenceCreates += 1;
    if (steps.some((step) => step.kind === 'drop-sequence')) sequenceDrops += 1;
    if (steps.some((step) => step.kind === 'alter-sequence')) sequenceAlters += 1;
    if (steps.some((step) => step.kind === 'drop-table')) drops += 1;
    if (steps.some((step) => step.kind === 'create-table')) creates += 1;
    if (steps.some((step) => step.kind === 'drop-primary-key')) keyChanges += 1;
    if (steps.some((step) => step.kind === 'add-unique-constraint')) uniqueAdds += 1;
    if (steps.some((step) => step.kind === 'drop-unique-constraint')) uniqueDrops += 1;
    if (steps.some((step) => step.kind === 'add-check-constraint')) checkAdds += 1;
    if (steps.some((step) => step.kind === 'drop-check-constraint')) checkDrops += 1;
    if (steps.some((step) => step.kind === 'create-index')) indexCreates += 1;
    if (steps.some((step) => step.kind === 'drop-index')) indexDrops += 1;
    if (steps.some((step) => step.kind === 'create-index-concurrently'))
      concurrentIndexCreates += 1;
    if (steps.some((step) => step.kind === 'drop-index-concurrently')) concurrentIndexDrops += 1;
    if (steps.some((step) => step.kind === 'add-identity')) identityAdds += 1;
    if (steps.some((step) => step.kind === 'drop-identity')) identityDrops += 1;
    if (steps.some((step) => step.kind === 'alter-identity')) identityAlters += 1;
    if (
      steps.some(
        (step) =>
          step.kind === 'drop-foreign-key' &&
          surviving.get(keyOf(step.table))?.has(foreignKeyKey(step.foreignKey)) === true,
      )
    ) {
      setAsides += 1;
    }
    if (
      steps.some((step) => step.kind === 'drop-foreign-key' && !targetKeys.has(keyOf(step.table)))
    ) {
      cuts += 1;
    }
  }
  assert.ok(drops > 0, 'the generated pairs must include removed tables');
  assert.ok(creates > 0, 'the generated pairs must include added tables');
  assert.ok(cuts > 0, 'the generated pairs must include removed reference cycles');
  assert.ok(keyChanges > 0, 'the generated pairs must include primary-key changes');
  assert.ok(
    setAsides > 0,
    'the generated pairs must include primary-key changes with surviving foreign keys',
  );
  assert.ok(uniqueAdds > 0, 'the generated pairs must include added unique constraints');
  assert.ok(uniqueDrops > 0, 'the generated pairs must include removed unique constraints');
  assert.ok(checkAdds > 0, 'the generated pairs must include added check constraints');
  assert.ok(checkDrops > 0, 'the generated pairs must include removed check constraints');
  assert.ok(indexCreates > 0, 'the generated pairs must include created indexes');
  assert.ok(indexDrops > 0, 'the generated pairs must include dropped indexes');
  assert.ok(
    concurrentIndexCreates >= 3,
    'the generated pairs must include concurrent index creates',
  );
  assert.ok(concurrentIndexDrops >= 3, 'the generated pairs must include concurrent index drops');
  assert.ok(identityAdds > 0, 'the generated pairs must include added identities');
  assert.ok(identityDrops > 0, 'the generated pairs must include dropped identities');
  assert.ok(identityAlters > 0, 'the generated pairs must include altered identities');
  assert.ok(recreations > 0, 'the generated pairs must include recreated identities');
  assert.ok(sequenceCreates > 0, 'the generated pairs must include created sequences');
  assert.ok(sequenceDrops > 0, 'the generated pairs must include dropped sequences');
  assert.ok(sequenceAlters > 0, 'the generated pairs must include altered sequences');
});

test('a new owned sequence is created before its table and attached after it', () => {
  const fresh = table('fresh', { columns: [column('id', { type: 'bigint', notNull: true })] });
  const owned = sequence('fresh_id_seq', { ownedBy: owner('fresh', 'id') });
  const standalone = sequence('standalone');

  // Phase 3 creates both sequences (identity order), phase 6 the table, phase 8 the ownership.
  assertPlan(model(), sequenceModel([standalone, owned], fresh), [
    { kind: 'create-sequence', sequence: unowned(owned) },
    { kind: 'create-sequence', sequence: standalone },
    { kind: 'create-table', table: fresh },
    {
      kind: 'alter-sequence',
      sequence: identity('fresh_id_seq'),
      fields: [{ field: 'ownedBy', after: owner('fresh', 'id') }],
    },
  ]);
});

test('a kept sequence detaches before its removed owner table and re-owns after', () => {
  const oldOwner = table('old_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
  });
  const newOwner = table('new_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
  });

  assertPlan(
    sequenceModel(
      [sequence('moved_seq', { ownedBy: owner('old_owner', 'id') })],
      oldOwner,
      newOwner,
    ),
    sequenceModel([sequence('moved_seq', { ownedBy: owner('new_owner', 'id') })], newOwner),
    [
      {
        kind: 'alter-sequence',
        sequence: identity('moved_seq'),
        fields: [{ field: 'ownedBy', before: owner('old_owner', 'id') }],
      },
      { kind: 'drop-table', table: identity('old_owner') },
      {
        kind: 'alter-sequence',
        sequence: identity('moved_seq'),
        fields: [
          {
            field: 'ownedBy',
            before: owner('old_owner', 'id'),
            after: owner('new_owner', 'id'),
          },
        ],
      },
    ],
  );
});

test('a kept sequence detaches before its removed owner column', () => {
  const baselineTable = table('t', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('x', { type: 'bigint' })],
  });
  const targetTable = table('t', { columns: [column('x', { type: 'bigint' })] });

  assertPlan(
    sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })], baselineTable),
    sequenceModel([sequence('s')], targetTable),
    [
      {
        kind: 'alter-sequence',
        sequence: identity('s'),
        fields: [{ field: 'ownedBy', before: owner('t', 'id') }],
      },
      {
        kind: 'drop-column',
        table: identity('t'),
        column: column('id', { type: 'bigint', notNull: true }),
      },
    ],
  );
});

test('a removed sequence cascades with its removed owner table and is not dropped explicitly', () => {
  const goneOwner = table('gone_owner', {
    columns: [column('id', { type: 'bigint', notNull: true })],
  });

  assertPlan(
    sequenceModel([sequence('cascaded_seq', { ownedBy: owner('gone_owner', 'id') })], goneOwner),
    model(),
    [{ kind: 'drop-table', table: identity('gone_owner') }],
  );
});

test('a removed sequence cascades with its removed owner column and is not dropped explicitly', () => {
  const baselineTable = table('t', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('x', { type: 'bigint' })],
  });
  const targetTable = table('t', { columns: [column('x', { type: 'bigint' })] });

  assertPlan(
    sequenceModel([sequence('cascaded_seq', { ownedBy: owner('t', 'id') })], baselineTable),
    sequenceModel([], targetTable),
    [
      {
        kind: 'drop-column',
        table: identity('t'),
        column: column('id', { type: 'bigint', notNull: true }),
      },
    ],
  );
});

test('a removed sequence whose owner survives is dropped explicitly, in identity order', () => {
  const surviving = table('t', { columns: [column('id', { type: 'bigint', notNull: true })] });

  assertPlan(
    sequenceModel(
      [sequence('s', { ownedBy: owner('t', 'id') }), sequence('u', { ownedBy: owner('t', 'id') })],
      surviving,
    ),
    model(surviving),
    [
      { kind: 'drop-sequence', sequence: identity('s') },
      { kind: 'drop-sequence', sequence: identity('u') },
    ],
  );
});

/**
 * Plans `baseline` to `target` and returns the `SequenceOwnershipError` it must throw, failing
 * when planning succeeds or throws any other error.
 */
const ownershipError = (baseline: Model, target: Model): SequenceOwnershipError => {
  try {
    plan(baseline, target);
  } catch (error) {
    if (error instanceof SequenceOwnershipError) return error;
    throw error;
  }
  assert.fail('plan must refuse the dangling target owner');
};

test('a target sequence owned by a missing table is refused', () => {
  const error = ownershipError(
    model(),
    sequenceModel([sequence('s', { ownedBy: owner('absent', 'id') })]),
  );

  assert.equal(error.name, 'SequenceOwnershipError');
  assert.equal(
    error.message,
    'sequence public.s is owned by public.absent.id, but the target model has no table public.absent',
  );
  assert.deepStrictEqual(error.sequence, identity('s'));
  assert.deepStrictEqual(error.owner, owner('absent', 'id'));
  assert.equal(error.missing, 'table');
});

test('a target sequence owned by a missing column is refused', () => {
  const t = table('t', { columns: [column('a')] });
  const error = ownershipError(
    model(t),
    sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })], t),
  );

  assert.equal(
    error.message,
    'sequence public.s is owned by public.t.id, but the target model has no column id on table public.t',
  );
  assert.deepStrictEqual(error.sequence, identity('s'));
  assert.deepStrictEqual(error.owner, owner('t', 'id'));
  assert.equal(error.missing, 'column');
});

test('a target with no sequences, or only unowned sequences and no tables, still plans', () => {
  assertPlan(model(), model(), []);
  assertPlan(model(), sequenceModel([sequence('s')]), [
    { kind: 'create-sequence', sequence: sequence('s') },
  ]);
});

test('a dangling baseline owner with a valid target owner plans one attach, not a detach', () => {
  const t = table('t', { columns: [column('id', { type: 'bigint', notNull: true })] });

  // The baseline owner table is absent too, but only target owners are validated. The sole
  // ownership step attaches the target owner over the dangling baseline one; no detach runs.
  assertPlan(
    sequenceModel([sequence('s', { ownedBy: owner('gone', 'id') })], t),
    sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })], t),
    [
      {
        kind: 'alter-sequence',
        sequence: identity('s'),
        fields: [{ field: 'ownedBy', before: owner('gone', 'id'), after: owner('t', 'id') }],
      },
    ],
  );
});

test('SequenceOwnershipError is exported from the core barrel as a named Error subclass', () => {
  const error = ownershipError(
    model(),
    sequenceModel([sequence('s', { ownedBy: owner('absent', 'id') })]),
  );

  assert.ok(error instanceof Error);
  assert.ok(error instanceof SequenceOwnershipError);
  assert.equal(error.name, 'SequenceOwnershipError');
});

test('owner lookup is schema-sensitive: a same-named table in another schema does not resolve', () => {
  const publicT = table('t', { columns: [column('id', { type: 'bigint' })] });
  const error = ownershipError(
    model(publicT),
    sequenceModel([sequence('s', { ownedBy: owner('t', 'id', 'other') })], publicT),
  );

  assert.equal(error.missing, 'table');
  assert.deepStrictEqual(error.owner.table, identity('t', 'other'));
  assert.equal(
    error.message,
    'sequence public.s is owned by other.t.id, but the target model has no table other.t',
  );
});

test('an identical dangling owner on baseline and target is refused before the diff runs', () => {
  const dangling = sequenceModel([sequence('s', { ownedBy: owner('absent', 'id') })]);
  assert.deepStrictEqual(diff(dangling, dangling), []);

  const error = ownershipError(dangling, dangling);

  assert.equal(error.missing, 'table');
  assert.deepStrictEqual(error.sequence, identity('s'));
});

test('an owner whose table and column are both missing reports the missing table', () => {
  const error = ownershipError(
    model(),
    sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })]),
  );

  assert.equal(error.missing, 'table');
  assert.equal(
    error.message,
    'sequence public.s is owned by public.t.id, but the target model has no table public.t',
  );
});

test('a baseline owner column the baseline lacks emits the explicit drop', () => {
  const baselineTable = table('t', { columns: [column('a')] });

  // The baseline is malformed: column `b` does not exist. Only target owners are validated, so
  // planning still succeeds, but an owner that does not resolve in the baseline model can no
  // longer suppress the explicit drop and leak the sequence.
  assertPlan(sequenceModel([sequence('s', { ownedBy: owner('t', 'b') })], baselineTable), model(), [
    { kind: 'drop-table', table: identity('t') },
    { kind: 'drop-sequence', sequence: identity('s') },
  ]);
});

test('a baseline owner that resolves in the baseline model still suppresses the explicit drop', () => {
  const baselineTable = table('t', { columns: [column('a')] });

  assertPlan(sequenceModel([sequence('s', { ownedBy: owner('t', 'a') })], baselineTable), model(), [
    { kind: 'drop-table', table: identity('t') },
  ]);
});

test('two dangling target sequences report the smaller identity whichever order they arrive in', () => {
  const sequences = [
    sequence('z_seq', { ownedBy: owner('absent_z', 'id') }),
    sequence('a_seq', { ownedBy: owner('absent_a', 'id') }),
  ];

  const forward = ownershipError(model(), sequenceModel(sequences));
  const reversed = ownershipError(model(), sequenceModel([...sequences].reverse()));

  for (const error of [forward, reversed]) {
    assert.deepStrictEqual(error.sequence, identity('a_seq'));
    assert.deepStrictEqual(error.owner, owner('absent_a', 'id'));
    assert.equal(error.missing, 'table');
  }
  assert.equal(reversed.message, forward.message);
});

test('ownership attaches, then option alters, then sequence drops', () => {
  const t = table('t', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('x', { type: 'bigint' })],
  });

  assertPlan(
    sequenceModel(
      [
        sequence('s1', { ownedBy: owner('t', 'id') }),
        sequence('s2'),
        sequence('s3', { ownedBy: owner('t', 'id') }),
      ],
      t,
    ),
    sequenceModel([sequence('s1', { increment: '5', ownedBy: owner('t', 'x') })], t),
    [
      {
        kind: 'alter-sequence',
        sequence: identity('s1'),
        fields: [{ field: 'ownedBy', before: owner('t', 'id'), after: owner('t', 'x') }],
      },
      {
        kind: 'alter-sequence',
        sequence: identity('s1'),
        fields: [{ field: 'increment', before: '1', after: '5' }],
      },
      { kind: 'drop-sequence', sequence: identity('s2') },
      { kind: 'drop-sequence', sequence: identity('s3') },
    ],
  );
});

test('a data type change keeps a bound the AS conversion would move explicit', () => {
  // The exact repro shape: both sides state the integer maximum, but the engine converts the
  // baseline's integer maximum on `AS bigint`, so the plan restates the target's maximum.
  const baseline = sequenceModel([sequence('s', { dataType: 'integer', maxValue: '2147483647' })]);
  const target = sequenceModel([sequence('s', { maxValue: '2147483647' })]);

  assertPlan(baseline, target, [
    {
      kind: 'alter-sequence',
      sequence: identity('s'),
      fields: [
        { field: 'dataType', before: 'integer', after: 'bigint' },
        { field: 'maxValue', before: '9223372036854775807', after: '2147483647', converted: true },
      ],
    },
  ]);
});

test('structurally equal models with sequences in any insertion order plan identically', () => {
  const t = table('t', { columns: [column('id', { type: 'bigint', notNull: true })] });
  const baselineSequences = [sequence('kept', { ownedBy: owner('t', 'id') }), sequence('dropped')];
  const targetSequences = [sequence('kept', { increment: '3', ownedBy: owner('t', 'id') })];

  const forward = plan(sequenceModel(baselineSequences, t), sequenceModel(targetSequences, t));
  const reversed = plan(
    sequenceModel([...baselineSequences].reverse(), t),
    sequenceModel(targetSequences, t),
  );

  assert.deepStrictEqual(reversed, forward);
  assert.deepStrictEqual(
    forward.steps.map((step) => step.kind),
    ['alter-sequence', 'drop-sequence'],
  );
});

test('a deep-frozen model with sequences can be planned, and steps are independent copies', () => {
  const t = table('t', { columns: [column('id', { type: 'bigint', notNull: true })] });
  const source = sequence('s', { ownedBy: owner('t', 'id') });
  const baseline = deepFreeze(sequenceModel([source], t));
  const target = deepFreeze(model(t));

  const { steps } = plan(baseline, target);
  const drop = steps.find((step) => step.kind === 'drop-sequence');
  assert.ok(drop !== undefined, 'the removed sequence is dropped');
  assert.notEqual(drop.sequence, source);
});

test('a deep-frozen model with a changed sequence can be planned without mutation', () => {
  const t = table('t', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('other', { type: 'bigint' })],
  });
  const baseline = deepFreeze(sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })], t));
  const target = deepFreeze(sequenceModel([sequence('s', { ownedBy: owner('t', 'other') })], t));

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    {
      kind: 'alter-sequence',
      sequence: identity('s'),
      fields: [{ field: 'ownedBy', before: owner('t', 'id'), after: owner('t', 'other') }],
    },
  ]);
});

/**
 * The `applyChange` seam: the write half of `plan`'s change application, pinned branch by
 * branch. Every case runs through `applyChange(emptyChangeApplication(), change)` and asserts
 * exactly which buckets are written and what they carry. This is seam coverage, not pipeline
 * validation: `diff` never emits a kind outside its unions, so the fabricated-kind tests are
 * deletion detectors for the exhaustiveness guards, and #50 extends these per-branch
 * expectations.
 */

/** Applies one change through the seam and returns the application it wrote. */
const applyIsolated = (change: Change): ChangeApplication => {
  const application = emptyChangeApplication();
  applyChange(application, change);
  return application;
};

/**
 * Asserts that `change` applied to a fresh application writes exactly the buckets named in
 * `expected`, leaving every other bucket empty. Sets are compared as insertion-ordered arrays.
 */
const assertBuckets = (
  name: string,
  change: Change,
  expected: Partial<Record<keyof ChangeApplication, unknown>>,
): void => {
  const application = applyIsolated(change);
  for (const bucket of Object.keys(application) as (keyof ChangeApplication)[]) {
    const value = application[bucket];
    const actual = value instanceof Set ? [...value] : value;
    assert.deepStrictEqual(actual, expected[bucket] ?? [], `${name}: ${String(bucket)}`);
  }
};

/** A `table-changed` outer change on table `t` carrying the given sub-change. */
const tableChanged = (change: TableChange): Change => ({
  kind: 'table-changed',
  table: identity('t'),
  changes: [change],
});

/** A `column-changed` for column `id` with an empty field list and the given identity change. */
const columnIdentityChanged = (identity: IdentityChange): Change =>
  tableChanged({ kind: 'column-changed', name: 'id', fields: [], identity });

/** A `sequence-changed` for sequence `s` carrying the given field changes. */
const sequenceChanged = (changes: readonly SequenceFieldChange[]): Change => ({
  kind: 'sequence-changed',
  sequence: identity('s'),
  changes,
});

/** The map key of a table and column pair, mirroring `plan.ts`. */
const columnKey = (table: TableIdentity, column: string): string =>
  `${keyOf(table)}\u0000${column}`;

/** A change case for `applyChange` isolation: its exact expected bucket contents. */
interface BucketCase {
  readonly name: string;
  readonly change: Change;
  readonly buckets: Partial<Record<keyof ChangeApplication, unknown>>;
}

test('emptyChangeApplication returns fresh independent buckets', () => {
  const first = emptyChangeApplication();
  const second = emptyChangeApplication();

  first.foreignKeyDrops.push({ kind: 'drop-table', table: identity('x') });
  first.removedTableKeys.add(keyOf(identity('x')));

  assert.notEqual(first.foreignKeyDrops, second.foreignKeyDrops);
  assert.notEqual(first.removedTableKeys, second.removedTableKeys);
  assert.deepStrictEqual(second.foreignKeyDrops, []);
  assert.equal(second.removedTableKeys.size, 0);
});

test('applyChange writes each outer change kind into its buckets', () => {
  const id = column('id', { type: 'integer', notNull: true });
  const addedIdentity = column('seq', { type: 'integer', identity: identityColumn() });
  const addedForeignKey = foreignKey(['id'], identity('other'), { name: 'fresh_id_fkey' });
  const addedUnique = uniqueConstraint(['id'], { name: 'fresh_id_key' });
  const addedCheck = checkConstraint('id > 0', { name: 'fresh_id_check' });
  const addedIndex = index(['id'], { name: 'fresh_ix' });
  const added = table('fresh', {
    columns: [id, addedIdentity],
    primaryKey: { name: 'fresh_pkey', columns: ['id'] },
    foreignKeys: [addedForeignKey],
    uniqueConstraints: [addedUnique],
    checkConstraints: [addedCheck],
    indexes: [addedIndex],
  });
  const removed = table('gone', { columns: [column('id', { type: 'integer', notNull: true })] });
  const owned = sequence('s', { ownedBy: owner('t', 'id') });

  const cases: readonly BucketCase[] = [
    {
      name: 'table-added',
      change: { kind: 'table-added', table: added },
      buckets: {
        tableCreates: [
          {
            kind: 'create-table',
            table: table('fresh', {
              columns: [id, addedIdentity],
              primaryKey: { name: 'fresh_pkey', columns: ['id'] },
            }),
          },
        ],
        foreignKeyAdds: [
          { kind: 'add-foreign-key', table: identity('fresh'), foreignKey: addedForeignKey },
        ],
        uniqueConstraintAdds: [
          {
            kind: 'add-unique-constraint',
            table: identity('fresh'),
            uniqueConstraint: addedUnique,
          },
        ],
        checkConstraintAdds: [
          { kind: 'add-check-constraint', table: identity('fresh'), checkConstraint: addedCheck },
        ],
        indexCreates: [
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('fresh') },
            index: addedIndex,
          },
        ],
        identityAdds: [
          {
            kind: 'add-identity',
            table: identity('fresh'),
            name: 'seq',
            identity: identityColumn(),
          },
        ],
      },
    },
    {
      name: 'table-removed',
      change: { kind: 'table-removed', table: removed },
      buckets: {
        removedTables: [{ identity: identity('gone'), table: removed }],
        removedTableKeys: [keyOf(identity('gone'))],
      },
    },
    {
      name: 'table-changed',
      change: tableChanged({ kind: 'column-added', column: column('c', { type: 'integer' }) }),
      buckets: {
        columnAdds: [
          { kind: 'add-column', table: identity('t'), column: column('c', { type: 'integer' }) },
        ],
      },
    },
    {
      name: 'sequence-added (owned)',
      change: { kind: 'sequence-added', sequence: owned },
      buckets: {
        sequenceCreates: [{ kind: 'create-sequence', sequence: unowned(owned) }],
        ownershipChanges: [{ sequence: identity('s'), after: owner('t', 'id') }],
      },
    },
    {
      name: 'sequence-removed (owned)',
      change: { kind: 'sequence-removed', sequence: owned },
      buckets: {
        removedSequences: [{ identity: identity('s'), ownedBy: owner('t', 'id') }],
      },
    },
    {
      name: 'sequence-changed (options)',
      change: sequenceChanged([{ field: 'increment', before: '1', after: '5' }]),
      buckets: {
        optionAlters: [
          {
            kind: 'alter-sequence',
            sequence: identity('s'),
            fields: [{ field: 'increment', before: '1', after: '5' }],
          },
        ],
      },
    },
    {
      name: 'default-privileges-changed',
      change: {
        kind: 'default-privileges-changed',
        before: [],
        after: [
          {
            objectType: 'table',
            kind: 'grant',
            grants: [{ grantee: 'app', privileges: ['SELECT'] }],
          },
        ],
      },
      buckets: {
        defaultPrivilegeSteps: [
          {
            kind: 'alter-default-privileges',
            privilege: {
              objectType: 'table',
              kind: 'grant',
              grants: [{ grantee: 'app', privileges: ['SELECT'] }],
            },
          },
        ],
      },
    },
    {
      name: 'sequence-changed (role owner and grants)',
      change: sequenceChanged([
        { field: 'owner', before: 'postgres', after: 'app' },
        {
          field: 'privileges',
          before: [{ grantee: 'reader', privileges: 'ALL' }],
          after: [{ grantee: 'reader', privileges: ['USAGE'] }],
        },
      ]),
      buckets: {
        ownerAlters: [
          {
            kind: 'alter-owner',
            object: { kind: 'sequence', sequence: identity('s') },
            owner: 'app',
          },
        ],
        revokeSteps: [
          {
            kind: 'revoke',
            object: { kind: 'sequence', sequence: identity('s') },
            grant: { grantee: 'reader', privileges: 'ALL' },
          },
        ],
        grantSteps: [
          {
            kind: 'grant',
            object: { kind: 'sequence', sequence: identity('s') },
            grant: { grantee: 'reader', privileges: ['USAGE'] },
          },
        ],
      },
    },
  ];

  for (const { name, change, buckets } of cases) assertBuckets(name, change, buckets);
});

test('applyChange writes each table change kind into its buckets', () => {
  const beforePrimaryKey: PrimaryKey = { name: 't_pkey', columns: ['id'] };
  const afterPrimaryKey: PrimaryKey = { name: 't_pkey_2', columns: ['id', 'x'] };
  const beforeForeignKey = foreignKey(['a'], identity('other'), { name: 't_a_fkey' });
  const afterForeignKey = foreignKey(['b'], identity('other'), { name: 't_b_fkey' });
  const beforeUnique = uniqueConstraint(['a'], { name: 't_a_key' });
  const afterUnique = uniqueConstraint(['b'], { name: 't_b_key' });
  const beforeCheck = checkConstraint('a > 0', { name: 't_a_check' });
  const afterCheck = checkConstraint('b > 0', { name: 't_b_check' });
  const beforeIndex = index(['a'], { name: 't_a_ix' });
  const afterIndex = index(['b'], { name: 't_b_ix' });
  const removedColumn = column('gone', { type: 'integer' });
  const addedColumn = column('fresh', { type: 'integer' });

  const cases: readonly BucketCase[] = [
    {
      name: 'column-added',
      change: tableChanged({ kind: 'column-added', column: addedColumn }),
      buckets: {
        columnAdds: [{ kind: 'add-column', table: identity('t'), column: addedColumn }],
      },
    },
    {
      name: 'column-removed',
      change: tableChanged({ kind: 'column-removed', column: removedColumn }),
      buckets: {
        columnDrops: [{ kind: 'drop-column', table: identity('t'), column: removedColumn }],
        removedColumnKeys: [columnKey(identity('t'), 'gone')],
      },
    },
    {
      name: 'column-changed',
      change: tableChanged({
        kind: 'column-changed',
        name: 'c',
        fields: [{ field: 'default', before: '1', after: '2' }],
      }),
      buckets: {
        columnAlters: [
          {
            kind: 'alter-column',
            table: identity('t'),
            name: 'c',
            fields: [{ field: 'default', before: '1', after: '2' }],
          },
        ],
      },
    },
    {
      name: 'column-changed (attributes carrier)',
      change: tableChanged({
        kind: 'column-changed',
        name: 'c',
        fields: [{ field: 'storage', before: 'extended', after: 'main' }],
        attributes: { type: 'text', storage: 'main' },
      }),
      buckets: {
        columnAlters: [
          {
            kind: 'alter-column',
            table: identity('t'),
            name: 'c',
            fields: [{ field: 'storage', before: 'extended', after: 'main' }],
            attributes: { type: 'text', storage: 'main' },
          },
        ],
      },
    },
    {
      name: 'persistence-changed (to unlogged)',
      change: tableChanged({ kind: 'persistence-changed', after: 'unlogged' }),
      buckets: {
        persistenceAlters: [
          { kind: 'alter-persistence', table: identity('t'), persistence: 'unlogged' },
        ],
      },
    },
    {
      name: 'persistence-changed (back to logged)',
      change: tableChanged({ kind: 'persistence-changed', before: 'unlogged' }),
      buckets: {
        persistenceAlters: [{ kind: 'alter-persistence', table: identity('t') }],
      },
    },
    {
      name: 'owner-changed',
      change: tableChanged({ kind: 'owner-changed', before: 'postgres', after: 'app' }),
      buckets: {
        ownerAlters: [
          { kind: 'alter-owner', object: { kind: 'table', table: identity('t') }, owner: 'app' },
        ],
      },
    },
    {
      name: 'owner-changed (removal emits nothing)',
      change: tableChanged({ kind: 'owner-changed', before: 'postgres' }),
      buckets: {},
    },
    {
      name: 'privileges-changed',
      change: tableChanged({
        kind: 'privileges-changed',
        before: [{ grantee: 'reader', privileges: 'ALL' }],
        after: [{ grantee: 'reader', privileges: ['SELECT'] }],
      }),
      buckets: {
        revokeSteps: [
          {
            kind: 'revoke',
            object: { kind: 'table', table: identity('t') },
            grant: { grantee: 'reader', privileges: 'ALL' },
          },
        ],
        grantSteps: [
          {
            kind: 'grant',
            object: { kind: 'table', table: identity('t') },
            grant: { grantee: 'reader', privileges: ['SELECT'] },
          },
        ],
      },
    },
    {
      name: 'primary-key-added',
      change: tableChanged({ kind: 'primary-key-added', primaryKey: afterPrimaryKey }),
      buckets: {
        primaryKeyAdds: [
          { kind: 'add-primary-key', table: identity('t'), primaryKey: afterPrimaryKey },
        ],
      },
    },
    {
      name: 'primary-key-removed',
      change: tableChanged({ kind: 'primary-key-removed', primaryKey: beforePrimaryKey }),
      buckets: {
        primaryKeyDrops: [
          { kind: 'drop-primary-key', table: identity('t'), primaryKey: beforePrimaryKey },
        ],
      },
    },
    {
      name: 'primary-key-changed',
      change: tableChanged({
        kind: 'primary-key-changed',
        before: beforePrimaryKey,
        after: afterPrimaryKey,
      }),
      buckets: {
        primaryKeyDrops: [
          { kind: 'drop-primary-key', table: identity('t'), primaryKey: beforePrimaryKey },
        ],
        primaryKeyAdds: [
          { kind: 'add-primary-key', table: identity('t'), primaryKey: afterPrimaryKey },
        ],
      },
    },
    {
      name: 'foreign-key-added',
      change: tableChanged({ kind: 'foreign-key-added', foreignKey: afterForeignKey }),
      buckets: {
        foreignKeyAdds: [
          { kind: 'add-foreign-key', table: identity('t'), foreignKey: afterForeignKey },
        ],
      },
    },
    {
      name: 'foreign-key-removed',
      change: tableChanged({ kind: 'foreign-key-removed', foreignKey: beforeForeignKey }),
      buckets: {
        foreignKeyDrops: [
          { kind: 'drop-foreign-key', table: identity('t'), foreignKey: beforeForeignKey },
        ],
      },
    },
    {
      name: 'foreign-key-changed',
      change: tableChanged({
        kind: 'foreign-key-changed',
        before: beforeForeignKey,
        after: afterForeignKey,
      }),
      buckets: {
        foreignKeyDrops: [
          { kind: 'drop-foreign-key', table: identity('t'), foreignKey: beforeForeignKey },
        ],
        foreignKeyAdds: [
          { kind: 'add-foreign-key', table: identity('t'), foreignKey: afterForeignKey },
        ],
      },
    },
    {
      name: 'unique-constraint-added',
      change: tableChanged({ kind: 'unique-constraint-added', uniqueConstraint: afterUnique }),
      buckets: {
        uniqueConstraintAdds: [
          { kind: 'add-unique-constraint', table: identity('t'), uniqueConstraint: afterUnique },
        ],
      },
    },
    {
      name: 'unique-constraint-removed',
      change: tableChanged({ kind: 'unique-constraint-removed', uniqueConstraint: beforeUnique }),
      buckets: {
        uniqueConstraintDrops: [
          { kind: 'drop-unique-constraint', table: identity('t'), uniqueConstraint: beforeUnique },
        ],
      },
    },
    {
      name: 'unique-constraint-changed',
      change: tableChanged({
        kind: 'unique-constraint-changed',
        before: beforeUnique,
        after: afterUnique,
      }),
      buckets: {
        uniqueConstraintDrops: [
          { kind: 'drop-unique-constraint', table: identity('t'), uniqueConstraint: beforeUnique },
        ],
        uniqueConstraintAdds: [
          { kind: 'add-unique-constraint', table: identity('t'), uniqueConstraint: afterUnique },
        ],
      },
    },
    {
      name: 'check-constraint-added',
      change: tableChanged({ kind: 'check-constraint-added', checkConstraint: afterCheck }),
      buckets: {
        checkConstraintAdds: [
          { kind: 'add-check-constraint', table: identity('t'), checkConstraint: afterCheck },
        ],
      },
    },
    {
      name: 'check-constraint-removed',
      change: tableChanged({ kind: 'check-constraint-removed', checkConstraint: beforeCheck }),
      buckets: {
        checkConstraintDrops: [
          { kind: 'drop-check-constraint', table: identity('t'), checkConstraint: beforeCheck },
        ],
      },
    },
    {
      name: 'check-constraint-changed',
      change: tableChanged({
        kind: 'check-constraint-changed',
        before: beforeCheck,
        after: afterCheck,
      }),
      buckets: {
        checkConstraintDrops: [
          { kind: 'drop-check-constraint', table: identity('t'), checkConstraint: beforeCheck },
        ],
        checkConstraintAdds: [
          { kind: 'add-check-constraint', table: identity('t'), checkConstraint: afterCheck },
        ],
      },
    },
    {
      name: 'index-added',
      change: tableChanged({ kind: 'index-added', index: afterIndex }),
      buckets: {
        indexCreates: [
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: afterIndex,
          },
        ],
      },
    },
    {
      name: 'index-removed',
      change: tableChanged({ kind: 'index-removed', index: beforeIndex }),
      buckets: {
        indexDrops: [
          {
            kind: 'drop-index',
            owner: { kind: 'table', table: identity('t') },
            index: beforeIndex,
          },
        ],
      },
    },
    {
      name: 'index-changed',
      change: tableChanged({ kind: 'index-changed', before: beforeIndex, after: afterIndex }),
      buckets: {
        indexDrops: [
          {
            kind: 'drop-index',
            owner: { kind: 'table', table: identity('t') },
            index: beforeIndex,
          },
        ],
        indexCreates: [
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: afterIndex,
          },
        ],
      },
    },
  ];

  for (const { name, change, buckets } of cases) assertBuckets(name, change, buckets);
});

test('applyChange writes each identity change kind through column-changed', () => {
  const descriptor = identityColumn();

  const cases: readonly BucketCase[] = [
    {
      name: 'identity-added',
      change: columnIdentityChanged({ kind: 'added', identity: descriptor }),
      buckets: {
        identityAdds: [
          { kind: 'add-identity', table: identity('t'), name: 'id', identity: descriptor },
        ],
      },
    },
    {
      name: 'identity-removed',
      change: columnIdentityChanged({ kind: 'removed', identity: descriptor }),
      buckets: {
        identityDrops: [{ kind: 'drop-identity', table: identity('t'), name: 'id' }],
      },
    },
    {
      name: 'identity-recreated',
      change: columnIdentityChanged({ kind: 'recreated', identity: descriptor }),
      buckets: {
        identityDrops: [{ kind: 'drop-identity', table: identity('t'), name: 'id' }],
        identityAdds: [
          { kind: 'add-identity', table: identity('t'), name: 'id', identity: descriptor },
        ],
      },
    },
    {
      name: 'identity-changed',
      change: columnIdentityChanged({
        kind: 'changed',
        fields: [{ field: 'increment', before: '1', after: '2' }],
      }),
      buckets: {
        identityAlters: [
          {
            kind: 'alter-identity',
            table: identity('t'),
            name: 'id',
            fields: [{ field: 'increment', before: '1', after: '2' }],
          },
        ],
      },
    },
  ];

  for (const { name, change, buckets } of cases) assertBuckets(name, change, buckets);
});

test('applyChange splits a changed sequence into option and ownership buckets', () => {
  const cases: readonly BucketCase[] = [
    {
      name: 'options only',
      change: sequenceChanged([
        { field: 'dataType', before: 'integer', after: 'bigint' },
        { field: 'increment', before: '1', after: '5' },
      ]),
      buckets: {
        optionAlters: [
          {
            kind: 'alter-sequence',
            sequence: identity('s'),
            fields: [
              { field: 'dataType', before: 'integer', after: 'bigint' },
              { field: 'increment', before: '1', after: '5' },
            ],
          },
        ],
      },
    },
    {
      name: 'ownership only',
      change: sequenceChanged([
        { field: 'ownedBy', before: owner('t', 'id'), after: owner('t', 'x') },
      ]),
      buckets: {
        ownershipChanges: [
          { sequence: identity('s'), before: owner('t', 'id'), after: owner('t', 'x') },
        ],
      },
    },
    {
      name: 'mixed',
      change: sequenceChanged([
        { field: 'ownedBy', before: owner('t', 'id') },
        { field: 'maxValue', before: '10', after: '20' },
        { field: 'ownedBy', after: owner('u', 'id') },
      ]),
      buckets: {
        ownershipChanges: [
          { sequence: identity('s'), before: owner('t', 'id') },
          { sequence: identity('s'), after: owner('u', 'id') },
        ],
        optionAlters: [
          {
            kind: 'alter-sequence',
            sequence: identity('s'),
            fields: [{ field: 'maxValue', before: '10', after: '20' }],
          },
        ],
      },
    },
    {
      name: 'no fields',
      change: sequenceChanged([]),
      buckets: {},
    },
  ];

  for (const { name, change, buckets } of cases) assertBuckets(name, change, buckets);
});

/**
 * Payload-aliasing guards: a step payload must not share nested objects with the `Change` it
 * came from, even fields the current payload types do not declare. Each case fabricates a
 * nested `nested` field on the input, applies the change through the seam, mutates the nested
 * object through the produced step payload, and asserts the input never moved. These pin the
 * bare spreads converted to `copyStepPayload` deep copies.
 */

/** One aliasing case: how to build the change around the fabricated object and where to find it. */
interface AliasCase {
  readonly name: string;
  readonly build: (nested: { deep: string }) => Change;
  readonly payload: (application: ChangeApplication) => Record<string, unknown>;
}

/** The embedded payload of the only step in `steps`, cast for the aliasing probe. */
const onlyPayload = (steps: readonly Step[], key: string): Record<string, unknown> => {
  assert.equal(steps.length, 1, `expected exactly one step, got ${steps.length}`);
  return (steps[0] as unknown as Record<string, Record<string, unknown>>)[key]!;
};

/** The only field change of the only step in `steps`, cast for the aliasing probe. */
const onlyFieldPayload = (steps: readonly Step[]): Record<string, unknown> => {
  assert.equal(steps.length, 1, `expected exactly one step, got ${steps.length}`);
  const fields = (steps[0] as unknown as { fields: readonly Record<string, unknown>[] }).fields;
  assert.equal(fields.length, 1, `expected exactly one field, got ${fields.length}`);
  return fields[0]!;
};

const aliasCases: readonly AliasCase[] = [
  {
    name: 'index create',
    build: (nested) =>
      tableChanged({
        kind: 'index-added',
        index: { ...index(['a']), nested } as unknown as Index,
      }),
    payload: (application) => onlyPayload(application.indexCreates, 'index'),
  },
  {
    name: 'index drop',
    build: (nested) =>
      tableChanged({
        kind: 'index-removed',
        index: { ...index(['a']), nested } as unknown as Index,
      }),
    payload: (application) => onlyPayload(application.indexDrops, 'index'),
  },
  {
    name: 'check constraint',
    build: (nested) =>
      tableChanged({
        kind: 'check-constraint-added',
        checkConstraint: {
          ...checkConstraint('a > 0'),
          nested,
        } as unknown as CheckConstraint,
      }),
    payload: (application) => onlyPayload(application.checkConstraintAdds, 'checkConstraint'),
  },
  {
    name: 'column field change',
    build: (nested) =>
      tableChanged({
        kind: 'column-changed',
        name: 'c',
        fields: [
          { field: 'notNull', before: false, after: true, nested } as unknown as ColumnFieldChange,
        ],
      }),
    payload: (application) => onlyFieldPayload(application.columnAlters),
  },
  {
    name: 'column attributes carrier',
    build: (nested) =>
      tableChanged({
        kind: 'column-changed',
        name: 'c',
        fields: [{ field: 'storage', after: 'main' }],
        attributes: { type: 'text', nested } as unknown as ColumnAttributes,
      }),
    payload: (application) => onlyPayload(application.columnAlters, 'attributes'),
  },
  {
    name: 'column identity field change',
    build: (nested) =>
      tableChanged({
        kind: 'column-changed',
        name: 'c',
        fields: [],
        identity: {
          kind: 'changed',
          fields: [
            {
              field: 'increment',
              before: '1',
              after: '2',
              nested,
            } as unknown as IdentityFieldChange,
          ],
        },
      }),
    payload: (application) => onlyFieldPayload(application.identityAlters),
  },
  {
    name: 'sequence option',
    build: (nested) =>
      sequenceChanged([
        { field: 'increment', before: '1', after: '2', nested } as unknown as SequenceFieldChange,
      ]),
    payload: (application) => onlyFieldPayload(application.optionAlters),
  },
];

for (const { name, build, payload } of aliasCases) {
  test(`a step payload deep-copies a fabricated nested field: ${name}`, () => {
    const nested = { deep: 'original' };
    const application = applyIsolated(build(nested));
    const produced = payload(application);

    (produced['nested'] as { deep: string }).deep = 'mutated';
    assert.equal(
      nested.deep,
      'original',
      'mutating the produced step payload must not mutate the input change',
    );
  });
}

// Deletion detectors, not pipeline validation: `diff` never emits an unknown kind, so these
// pin the guards that make every future union member a compile error, and the seam contract
// #50 extends with property coverage.

test('a fabricated outer change kind is rejected by the application guard', () => {
  assert.throws(
    () => applyChange(emptyChangeApplication(), { kind: 'frobnicate' } as unknown as Change),
    /Unhandled change kind: frobnicate/,
  );
});

test('a fabricated table change kind is rejected by the application guard', () => {
  assert.throws(
    () =>
      applyChange(
        emptyChangeApplication(),
        tableChanged({ kind: 'frobnicate' } as unknown as TableChange),
      ),
    /Unhandled table change kind: frobnicate/,
  );
});

test('a fabricated identity change kind is rejected by the application guard', () => {
  assert.throws(
    () =>
      applyChange(
        emptyChangeApplication(),
        columnIdentityChanged({ kind: 'frobnicate' } as unknown as IdentityChange),
      ),
    /Unhandled identity change kind: frobnicate/,
  );
});

test('a fabricated sequence field is rejected by the application guard', () => {
  assert.throws(
    () =>
      applyChange(
        emptyChangeApplication(),
        sequenceChanged([{ field: 'frobnicate' } as unknown as SequenceFieldChange]),
      ),
    /Unhandled sequence field: frobnicate/,
  );
});

// Property coverage for the diff→plan change application (#50). Four seeded properties pin the
// invariants over generated input: P1 order-independence and determinism, P2 diff-closed write
// accounting, P3 transaction-group invariants, and P4 unnamed-index twins. Columns are
// positional, so no permutation touches them. Each property draws from its own seed constant
// and prints the round and its input on failure; rounds are bounded so the suite stays fast.

/** P1's seed: the golden-ratio constant. */
const ORDER_SEED = 0x9e3779b9;
/** P2's seed: the MurmurHash3 finalizer constant. */
const ACCOUNTING_SEED = 0x85ebca6b;
/** P3's seed: the MurmurHash3 block constant. */
const GROUP_SEED = 0xc2b2ae35;
/** P4's seed: the FNV-1a prime. */
const TWIN_SEED = 0x27d4eb2f;

/** Rounds for P1–P3; the generated pairs are 2–6 tables and the shapes are small. */
const PROPERTY_ROUNDS = 250;
/** Rounds for P4; the twin shapes are hand-built and tiny. */
const TWIN_ROUNDS = 200;
/** P1's permutations per pair: K shuffles of the order-independent arrays. */
const ORDER_PERMUTATIONS = 3;
/** P4's permutations of the twin-bearing target per round. */
const TWIN_PERMUTATIONS = 3;

/** A Fisher–Yates shuffle of `values` driven by `random`; the input is untouched. */
const shuffleWith = <T>(random: Random, values: readonly T[]): T[] => {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random.next() * (index + 1));
    const held = copy[index]!;
    copy[index] = copy[swap]!;
    copy[swap] = held;
  }
  return copy;
};

/**
 * A copy of `source` whose order-independent arrays are shuffled with `random`: the tables, the
 * sequences, and each table's foreign keys, unique constraints, check constraints, and indexes.
 * Columns stay in place: they are positional, so permuting them would false-fail.
 */
const permutedModel = (source: Model, random: Random): Model => ({
  tables: shuffleWith(random, source.tables).map((table) => ({
    ...table,
    foreignKeys: shuffleWith(random, table.foreignKeys),
    uniqueConstraints: shuffleWith(random, table.uniqueConstraints),
    checkConstraints: shuffleWith(random, table.checkConstraints),
    indexes: shuffleWith(random, table.indexes),
  })),
  sequences: shuffleWith(random, source.sequences),
  views: shuffleWith(random, source.views),
  extensions: [...source.extensions],
});

test('seeded pairs keep diff and plan deterministic and order-independent', () => {
  const random = randomOf(ORDER_SEED);
  for (let round = 0; round < PROPERTY_ROUNDS; round += 1) {
    const { baseline, target } = generatePair(random);
    try {
      const firstDiff = diff(baseline, target);
      assert.deepStrictEqual(
        diff(baseline, target),
        firstDiff,
        `round ${round}: diff must be deterministic`,
      );
      const firstPlan = plan(baseline, target);
      assert.deepStrictEqual(
        plan(baseline, target),
        firstPlan,
        `round ${round}: plan must be deterministic`,
      );
      for (let permutation = 0; permutation < ORDER_PERMUTATIONS; permutation += 1) {
        const shuffledBaseline = permutedModel(baseline, random);
        const shuffledTarget = permutedModel(target, random);
        assert.deepStrictEqual(
          diff(shuffledBaseline, shuffledTarget),
          firstDiff,
          `round ${round} permutation ${permutation}: diff must not depend on array order`,
        );
        assert.deepStrictEqual(
          plan(shuffledBaseline, shuffledTarget),
          firstPlan,
          `round ${round} permutation ${permutation}: plan must not depend on array order`,
        );
        simulate(shuffledBaseline, shuffledTarget);
      }
    } catch (error) {
      throw new Error(
        `round ${round} failed: ${(error as Error).message}\n${JSON.stringify({ baseline, target })}`,
        { cause: error },
      );
    }
  }
});

/** The array buckets of a `ChangeApplication`, in interface order. */
const applicationArrays = [
  'foreignKeyDrops',
  'primaryKeyDrops',
  'columnDrops',
  'removedTables',
  'tableCreates',
  'columnAdds',
  'columnAlters',
  'storageParameterAlters',
  'persistenceAlters',
  'partitionDetaches',
  'partitionAlters',
  'partitionAttaches',
  'refusals',
  'primaryKeyAdds',
  'foreignKeyAdds',
  'uniqueConstraintDrops',
  'uniqueConstraintAdds',
  'checkConstraintDrops',
  'checkConstraintAdds',
  'exclusionConstraintDrops',
  'exclusionConstraintAdds',
  'indexDrops',
  'indexCreates',
  'identityDrops',
  'identityAdds',
  'identityAlters',
  'sequenceCreates',
  'optionAlters',
  'extensionCreates',
  'extensionAlters',
  'extensionDrops',
  'viewIndexDrops',
  'viewDrops',
  'viewCreates',
  'viewIndexCreates',
  'viewReplaces',
  'routineCreates',
  'routineDrops',
  'triggerRuleDrops',
  'triggerRuleCreates',
  'revokeSteps',
  'grantSteps',
  'ownerAlters',
  'defaultPrivilegeSteps',
  'comments',
  'ownershipChanges',
  'removedSequences',
] as const satisfies readonly (keyof ChangeApplication)[];

/** One of the application's array bucket names. */
type ApplicationArray = (typeof applicationArrays)[number];

/** The writes a `Change[]` must produce: per-bucket counts and the removal-key sets. */
interface ExpectedWrites {
  readonly counts: Record<ApplicationArray, number>;
  readonly removedTableKeys: readonly string[];
  readonly removedColumnKeys: readonly string[];
}

/**
 * The bucket writes `changes` must produce, derived from each change's payload by the documented
 * accounting rules — not by mirroring `applyChange`. A `column-changed` entry with no scalar
 * fields writes no `columnAlters` step and a `changed` identity with no differing options writes
 * no `identityAlters` step: the plan never carries an empty change list.
 */
const expectedWrites = (changes: readonly Change[]): ExpectedWrites => {
  const counts: Record<ApplicationArray, number> = {
    foreignKeyDrops: 0,
    primaryKeyDrops: 0,
    columnDrops: 0,
    removedTables: 0,
    tableCreates: 0,
    columnAdds: 0,
    columnAlters: 0,
    storageParameterAlters: 0,
    persistenceAlters: 0,
    partitionDetaches: 0,
    partitionAlters: 0,
    partitionAttaches: 0,
    refusals: 0,
    primaryKeyAdds: 0,
    foreignKeyAdds: 0,
    uniqueConstraintDrops: 0,
    uniqueConstraintAdds: 0,
    checkConstraintDrops: 0,
    checkConstraintAdds: 0,
    exclusionConstraintDrops: 0,
    exclusionConstraintAdds: 0,
    indexDrops: 0,
    indexCreates: 0,
    identityDrops: 0,
    identityAdds: 0,
    identityAlters: 0,
    sequenceCreates: 0,
    optionAlters: 0,
    extensionCreates: 0,
    extensionAlters: 0,
    extensionDrops: 0,
    viewIndexDrops: 0,
    viewDrops: 0,
    viewCreates: 0,
    viewIndexCreates: 0,
    viewReplaces: 0,
    routineCreates: 0,
    routineDrops: 0,
    triggerRuleDrops: 0,
    triggerRuleCreates: 0,
    revokeSteps: 0,
    grantSteps: 0,
    ownerAlters: 0,
    defaultPrivilegeSteps: 0,
    comments: 0,
    ownershipChanges: 0,
    removedSequences: 0,
  };
  const removedTableKeys = new Set<string>();
  const removedColumnKeys = new Set<string>();
  const count = (bucket: ApplicationArray): void => {
    counts[bucket] += 1;
  };
  for (const change of changes) {
    switch (change.kind) {
      case 'table-removed':
        count('removedTables');
        removedTableKeys.add(keyOf(change.table));
        break;
      case 'table-added':
        count('tableCreates');
        counts.foreignKeyAdds += change.table.foreignKeys.length;
        counts.uniqueConstraintAdds += change.table.uniqueConstraints.length;
        counts.checkConstraintAdds += change.table.checkConstraints.length;
        counts.exclusionConstraintAdds += change.table.exclusionConstraints?.length ?? 0;
        counts.indexCreates += change.table.indexes.length;
        counts.identityAdds += change.table.columns.filter(
          (column) => column.identity !== undefined,
        ).length;
        if (change.table.partitionOf !== undefined) count('partitionAttaches');
        counts.refusals += change.table.unsupportedForms?.length ?? 0;
        break;
      case 'table-changed':
        for (const tableChange of change.changes) {
          switch (tableChange.kind) {
            case 'column-removed':
              count('columnDrops');
              removedColumnKeys.add(columnKey(change.table, tableChange.column.name));
              break;
            case 'column-added':
              count('columnAdds');
              if (tableChange.column.identity !== undefined) count('identityAdds');
              break;
            case 'column-changed':
              if (tableChange.fields.length > 0) count('columnAlters');
              if (tableChange.identity !== undefined) {
                switch (tableChange.identity.kind) {
                  case 'added':
                    count('identityAdds');
                    break;
                  case 'removed':
                    count('identityDrops');
                    break;
                  case 'recreated':
                    count('identityDrops');
                    count('identityAdds');
                    break;
                  case 'changed':
                    if (tableChange.identity.fields.length > 0) count('identityAlters');
                    break;
                  default:
                    assertNever(tableChange.identity, 'identity change kind');
                }
              }
              break;
            case 'primary-key-added':
              count('primaryKeyAdds');
              break;
            case 'primary-key-removed':
              count('primaryKeyDrops');
              break;
            case 'primary-key-changed':
              count('primaryKeyDrops');
              count('primaryKeyAdds');
              if (tableChange.after.comment !== undefined) count('comments');
              break;
            case 'foreign-key-added':
              count('foreignKeyAdds');
              break;
            case 'foreign-key-removed':
              count('foreignKeyDrops');
              break;
            case 'foreign-key-changed':
              count('foreignKeyDrops');
              count('foreignKeyAdds');
              if (tableChange.after.comment !== undefined) count('comments');
              break;
            case 'unique-constraint-added':
              count('uniqueConstraintAdds');
              break;
            case 'unique-constraint-removed':
              count('uniqueConstraintDrops');
              break;
            case 'unique-constraint-changed':
              count('uniqueConstraintDrops');
              count('uniqueConstraintAdds');
              if (tableChange.after.comment !== undefined) count('comments');
              break;
            case 'check-constraint-added':
              count('checkConstraintAdds');
              break;
            case 'check-constraint-removed':
              count('checkConstraintDrops');
              break;
            case 'check-constraint-changed':
              count('checkConstraintDrops');
              count('checkConstraintAdds');
              if (tableChange.after.comment !== undefined) count('comments');
              break;
            case 'exclusion-constraint-added':
              count('exclusionConstraintAdds');
              break;
            case 'exclusion-constraint-removed':
              count('exclusionConstraintDrops');
              break;
            case 'exclusion-constraint-changed':
              count('exclusionConstraintDrops');
              count('exclusionConstraintAdds');
              if (tableChange.after.comment !== undefined) count('comments');
              break;
            case 'index-added':
              count('indexCreates');
              break;
            case 'index-removed':
              count('indexDrops');
              break;
            case 'index-changed':
              count('indexDrops');
              count('indexCreates');
              if (tableChange.after.comment !== undefined) count('comments');
              break;
            case 'storage-parameters-changed': {
              const setChanged = Object.keys(tableChange.after).some(
                (key) => tableChange.before[key] !== tableChange.after[key],
              );
              const resetChanged = Object.keys(tableChange.before).some(
                (key) => !(key in tableChange.after),
              );
              if (setChanged || resetChanged) count('storageParameterAlters');
              break;
            }
            case 'persistence-changed':
              count('persistenceAlters');
              break;
            case 'partition-changed':
              count('partitionAlters');
              break;
            case 'partition-membership-changed':
              if (tableChange.before !== undefined) count('partitionDetaches');
              if (tableChange.after !== undefined) count('partitionAttaches');
              break;
            case 'partition-detach':
              count('partitionDetaches');
              break;
            case 'unsupported-form':
              count('refusals');
              break;
            case 'owner-changed':
              if (tableChange.after !== undefined) count('ownerAlters');
              break;
            case 'privileges-changed': {
              const before = tableChange.before ?? [];
              const after = tableChange.after ?? [];
              const key = (grant: Grant): string => JSON.stringify(grant);
              counts.revokeSteps += before.filter(
                (grant) => !after.some((candidate) => key(candidate) === key(grant)),
              ).length;
              counts.grantSteps += after.filter(
                (grant) => !before.some((candidate) => key(candidate) === key(grant)),
              ).length;
              break;
            }
            case 'policy-added':
            case 'policy-removed':
            case 'policy-changed':
            case 'row-level-security-changed':
              // Policy bits have their own bucket counts, outside this structural seam.
              break;
            default:
              assertNever(tableChange, 'table change kind');
          }
        }
        break;
      case 'sequence-added':
        count('sequenceCreates');
        if (change.sequence.ownedBy !== undefined) count('ownershipChanges');
        break;
      case 'sequence-removed':
        count('removedSequences');
        break;
      case 'sequence-changed': {
        const optionFields = change.changes.filter(
          (field) =>
            field.field !== 'ownedBy' && field.field !== 'owner' && field.field !== 'privileges',
        );
        if (optionFields.length > 0) count('optionAlters');
        counts.ownershipChanges += change.changes.filter(
          (field) => field.field === 'ownedBy',
        ).length;
        counts.ownerAlters += change.changes.filter(
          (field) => field.field === 'owner' && field.after !== undefined,
        ).length;
        const key = (grant: Grant): string => JSON.stringify(grant);
        for (const field of change.changes) {
          if (field.field !== 'privileges') continue;
          const before = field.before ?? [];
          const after = field.after ?? [];
          counts.revokeSteps += before.filter(
            (grant) => !after.some((candidate) => key(candidate) === key(grant)),
          ).length;
          counts.grantSteps += after.filter(
            (grant) => !before.some((candidate) => key(candidate) === key(grant)),
          ).length;
        }
        break;
      }
      case 'view-added':
        count('viewCreates');
        counts.viewIndexCreates += change.view.indexes?.length ?? 0;
        break;
      case 'view-removed':
        count('viewDrops');
        break;
      case 'view-changed':
        if (change.before.materialized === false && change.after.materialized === false) {
          count('viewReplaces');
        } else {
          count('viewDrops');
          count('viewCreates');
          counts.viewIndexDrops += change.before.indexes?.length ?? 0;
          counts.viewIndexCreates += change.after.indexes?.length ?? 0;
          if (change.after.comment !== undefined) count('comments');
        }
        break;
      case 'view-index-removed':
        count('viewIndexDrops');
        break;
      case 'view-index-added':
        count('viewIndexCreates');
        break;
      case 'view-index-changed':
        count('viewIndexDrops');
        count('viewIndexCreates');
        break;
      case 'extension-added':
        count('extensionCreates');
        break;
      case 'extension-removed':
        count('extensionDrops');
        break;
      case 'extension-changed':
        if (change.changes.length > 0) count('extensionAlters');
        break;
      case 'routine-added': {
        count('routineCreates');
        counts.ownerAlters += change.routine.owner === undefined ? 0 : 1;
        for (const privilege of change.routine.privileges ?? []) {
          if (privilege.action === 'revoke') count('revokeSteps');
          else count('grantSteps');
        }
        break;
      }
      case 'routine-removed':
        count('routineDrops');
        break;
      case 'routine-changed': {
        const structural = change.changes.filter(
          (field) => field.field !== 'owner' && field.field !== 'privileges',
        );
        if (structural.length > 0) count('routineCreates');
        for (const field of change.changes) {
          if (field.field === 'owner' && field.after !== undefined) count('ownerAlters');
          if (field.field !== 'privileges') continue;
          const before = field.before ?? [];
          const after = field.after ?? [];
          const key = (privilege: RoutinePrivilege): string => JSON.stringify(privilege);
          counts.revokeSteps += before.filter(
            (privilege) =>
              !after.some((candidate) => key(candidate) === key(privilege)) &&
              privilege.action === 'grant',
          ).length;
          counts.grantSteps += before.filter(
            (privilege) =>
              !after.some((candidate) => key(candidate) === key(privilege)) &&
              privilege.action === 'revoke',
          ).length;
          counts.grantSteps += after.filter(
            (privilege) =>
              !before.some((candidate) => key(candidate) === key(privilege)) &&
              privilege.action === 'grant',
          ).length;
          counts.revokeSteps += after.filter(
            (privilege) =>
              !before.some((candidate) => key(candidate) === key(privilege)) &&
              privilege.action === 'revoke',
          ).length;
        }
        break;
      }
      case 'trigger-added':
        count('triggerRuleCreates');
        break;
      case 'trigger-removed':
        count('triggerRuleDrops');
        break;
      case 'trigger-changed':
        count('triggerRuleDrops');
        count('triggerRuleCreates');
        if (change.after.comment !== undefined) count('comments');
        break;
      case 'rule-added':
        count('triggerRuleCreates');
        break;
      case 'rule-removed':
        count('triggerRuleDrops');
        break;
      case 'rule-changed':
        count('triggerRuleCreates');
        break;
      case 'default-privileges-changed': {
        const before = new Map(
          change.before.map((scope) => [defaultPrivilegeScope(scope), scope] as const),
        );
        const after = new Map(
          change.after.map((scope) => [defaultPrivilegeScope(scope), scope] as const),
        );
        for (const key of new Set([...before.keys(), ...after.keys()])) {
          const initial = before.get(key);
          const final = after.get(key);
          if (initial === undefined) {
            counts.defaultPrivilegeSteps += final!.grants.length;
          } else if (final === undefined) {
            counts.defaultPrivilegeSteps += initial.grants.length;
          } else {
            counts.defaultPrivilegeSteps += initial.grants.filter(
              (grant) => !final.grants.some((other) => compareGrants(grant, other) === 0),
            ).length;
            counts.defaultPrivilegeSteps += final.grants.filter(
              (grant) => !initial.grants.some((other) => compareGrants(grant, other) === 0),
            ).length;
          }
        }
        break;
      }
      case 'comment-changed':
        count('comments');
        break;
      default:
        assertNever(change, 'change kind');
    }
  }
  return {
    counts,
    removedTableKeys: [...removedTableKeys].sort(),
    removedColumnKeys: [...removedColumnKeys].sort(),
  };
};

/** Appends every bucket of `source` onto `target`: the bucket-wise merge of one change's run. */
const appendApplication = (target: ChangeApplication, source: ChangeApplication): void => {
  target.foreignKeyDrops.push(...source.foreignKeyDrops);
  target.primaryKeyDrops.push(...source.primaryKeyDrops);
  target.columnDrops.push(...source.columnDrops);
  target.removedTables.push(...source.removedTables);
  target.tableCreates.push(...source.tableCreates);
  target.columnAdds.push(...source.columnAdds);
  target.columnAlters.push(...source.columnAlters);
  target.storageParameterAlters.push(...source.storageParameterAlters);
  target.persistenceAlters.push(...source.persistenceAlters);
  target.primaryKeyAdds.push(...source.primaryKeyAdds);
  target.foreignKeyAdds.push(...source.foreignKeyAdds);
  target.uniqueConstraintDrops.push(...source.uniqueConstraintDrops);
  target.uniqueConstraintAdds.push(...source.uniqueConstraintAdds);
  target.checkConstraintDrops.push(...source.checkConstraintDrops);
  target.checkConstraintAdds.push(...source.checkConstraintAdds);
  target.exclusionConstraintDrops.push(...source.exclusionConstraintDrops);
  target.exclusionConstraintAdds.push(...source.exclusionConstraintAdds);
  target.indexDrops.push(...source.indexDrops);
  target.indexCreates.push(...source.indexCreates);
  target.identityDrops.push(...source.identityDrops);
  target.identityAdds.push(...source.identityAdds);
  target.identityAlters.push(...source.identityAlters);
  target.sequenceCreates.push(...source.sequenceCreates);
  target.optionAlters.push(...source.optionAlters);
  target.extensionCreates.push(...source.extensionCreates);
  target.extensionAlters.push(...source.extensionAlters);
  target.extensionDrops.push(...source.extensionDrops);
  target.viewIndexDrops.push(...source.viewIndexDrops);
  target.viewDrops.push(...source.viewDrops);
  target.viewCreates.push(...source.viewCreates);
  target.viewIndexCreates.push(...source.viewIndexCreates);
  target.viewReplaces.push(...source.viewReplaces);
  target.routineCreates.push(...source.routineCreates);
  target.routineDrops.push(...source.routineDrops);
  target.triggerRuleDrops.push(...source.triggerRuleDrops);
  target.triggerRuleCreates.push(...source.triggerRuleCreates);
  target.comments.push(...source.comments);
  target.ownershipChanges.push(...source.ownershipChanges);
  target.removedSequences.push(...source.removedSequences);
  for (const key of source.removedTableKeys) target.removedTableKeys.add(key);
  for (const key of source.removedColumnKeys) target.removedColumnKeys.add(key);
};

test('seeded diffs are consumed exactly once by the change application', () => {
  const random = randomOf(ACCOUNTING_SEED);
  for (let round = 0; round < PROPERTY_ROUNDS; round += 1) {
    const { baseline, target } = generatePair(random);
    try {
      const changes = diff(baseline, target);
      const application = emptyChangeApplication();
      for (const change of changes) applyChange(application, change);
      const expected = expectedWrites(changes);
      for (const bucket of applicationArrays) {
        assert.equal(
          application[bucket].length,
          expected.counts[bucket],
          `round ${round}: ${bucket} count`,
        );
      }
      assert.deepStrictEqual(
        [...application.removedTableKeys].sort(),
        expected.removedTableKeys,
        `round ${round}: removedTableKeys`,
      );
      assert.deepStrictEqual(
        [...application.removedColumnKeys].sort(),
        expected.removedColumnKeys,
        `round ${round}: removedColumnKeys`,
      );

      // Secondary: the whole run must equal the bucket-wise merge of one fresh application per
      // change, so a wrong payload or a wrong order cannot hide behind matching counts.
      const merged = emptyChangeApplication();
      for (const change of changes) {
        const single = emptyChangeApplication();
        applyChange(single, change);
        appendApplication(merged, single);
      }
      assert.deepStrictEqual(application, merged, `round ${round}: whole run equals the merge`);
    } catch (error) {
      throw new Error(
        `round ${round} failed: ${(error as Error).message}\n${JSON.stringify({ baseline, target })}`,
        { cause: error },
      );
    }
  }
});

test('randomized step-kind sequences partition into transaction groups', () => {
  const random = randomOf(GROUP_SEED);
  const kinds = Object.keys(TRANSACTIONAL) as Step['kind'][];
  assert.equal(kinds.length, 55, 'every step kind must be classified');
  const seen = new Set<Step['kind']>();
  for (let round = 0; round < PROPERTY_ROUNDS; round += 1) {
    const length = round === 0 ? 0 : Math.floor(random.next() * 13);
    const sequence: Step['kind'][] = [];
    for (let index = 0; index < length; index += 1) sequence.push(random.pick(kinds));
    for (const kind of sequence) seen.add(kind);
    // A detach step's transaction flag depends on its mode; the kind-level map classifies the
    // plain form, so fabricated steps state it explicitly. Non-plain modes are covered by the
    // dedicated detach-mode test.
    const steps = sequence.map(
      (kind) =>
        (kind === 'detach-partition' ? { kind, mode: 'plain' } : { kind }) as unknown as Step,
    );
    try {
      const groups = groupSteps(steps);
      let cursor = 0;
      for (const group of groups) {
        assert.equal(group.start, cursor, 'groups must tile the sequence from 0');
        assert.ok(group.end > group.start, 'groups must be non-empty');
        const first = steps[group.start]!;
        assert.equal(group.transactional, TRANSACTIONAL[first.kind], 'group flag must match');
        if (group.transactional) {
          for (let index = group.start; index < group.end; index += 1) {
            assert.ok(
              TRANSACTIONAL[steps[index]!.kind],
              'transactional groups hold only transactional steps',
            );
          }
        } else {
          assert.equal(group.end - group.start, 1, 'non-transactional steps must stand alone');
          assert.equal(
            TRANSACTIONAL[first.kind],
            false,
            'a non-transactional group must hold a non-transactional step',
          );
        }
        cursor = group.end;
      }
      assert.equal(cursor, steps.length, 'groups must tile the whole sequence');
      for (let index = 1; index < groups.length; index += 1) {
        assert.ok(
          !(groups[index - 1]!.transactional && groups[index]!.transactional),
          'consecutive transactional groups must coalesce',
        );
      }
    } catch (error) {
      throw new Error(
        `round ${round} failed: ${(error as Error).message}\n${JSON.stringify({ kinds: sequence })}`,
        { cause: error },
      );
    }
  }
  assert.deepStrictEqual(
    [...seen].sort(),
    [...kinds].sort(),
    'the rounds must exercise every step kind',
  );
});

/** P4's table columns; the twin shapes index one or two of them. */
const twinTableColumns: readonly Column[] = [column('a'), column('b'), column('c')];

/** One twin shape: the pair, the explicit twin's payload, and whether σ survives in the target. */
interface TwinShape {
  readonly baseline: Model;
  readonly target: Model;
  readonly twin: Index;
  readonly kept: boolean;
}

/**
 * One unnamed-index twin shape, built directly (never through `mutateTable`): the baseline keeps
 * an unnamed index σ; the target either keeps σ beside the explicit twin or replaces σ with it.
 * The twin is named by the conventional `<table>_<cols>_idx` formula for its own ordered columns,
 * is the only conventional-named index, and filler indexes (non-conventional names) stay on both
 * sides. Shapes vary columns, `unique`, `concurrently`, and filler members across rounds.
 */
const generateTwinShape = (random: Random): TwinShape => {
  const pickColumns = (): string[] => {
    const count = random.chance(0.35) ? 2 : 1;
    const pool = ['a', 'b', 'c'];
    const picked: string[] = [];
    for (let index = 0; index < count; index += 1) {
      picked.push(pool.splice(Math.floor(random.next() * pool.length), 1)[0]!);
    }
    return picked;
  };
  const conventionalName = (columns: readonly IndexElement[]): string =>
    `t_${columns.map((element) => (typeof element === 'string' ? element : element.expression)).join('_')}_idx`;
  const sigma: Mutable<Index> = {
    unique: random.chance(0.4),
    columns: pickColumns(),
    ...(random.chance(0.35) ? { concurrently: true } : {}),
  };
  const mode = random.pick(['same', 'different', 'replace'] as const);
  let twinColumns: readonly IndexElement[] = pickColumns();
  if (mode === 'different') {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (JSON.stringify(twinColumns) !== JSON.stringify(sigma.columns)) break;
      twinColumns = pickColumns();
    }
  } else {
    twinColumns = [...sigma.columns];
  }
  const twin: Mutable<Index> = {
    name: conventionalName(twinColumns),
    unique: mode === 'different' ? random.chance(0.5) : sigma.unique,
    columns: twinColumns,
    ...(random.chance(0.5) ? { concurrently: true } : {}),
  };
  const fillers: Mutable<Index>[] = [];
  const fillerCount = Math.floor(random.next() * 3);
  for (let index = 0; index < fillerCount; index += 1) {
    fillers.push({
      name: `f${index}`,
      unique: random.chance(0.4),
      columns: pickColumns(),
      ...(random.chance(0.35) ? { concurrently: true } : {}),
    });
  }
  const kept = mode !== 'replace';
  const shape = (indexes: readonly Index[]): Model =>
    model(table('t', { columns: twinTableColumns, indexes }));
  return {
    baseline: shape([sigma, ...fillers]),
    target: shape(kept ? [sigma, twin, ...fillers] : [twin, ...fillers]),
    twin,
    kept,
  };
};

/** The index-level changes of a diff, split by kind. */
const indexChanges = (
  changes: readonly Change[],
): { added: Index[]; removed: Index[]; changed: number } => {
  const added: Index[] = [];
  const removed: Index[] = [];
  let changed = 0;
  for (const change of changes) {
    if (change.kind !== 'table-changed') continue;
    for (const tableChange of change.changes) {
      if (tableChange.kind === 'index-added') added.push(tableChange.index);
      else if (tableChange.kind === 'index-removed') removed.push(tableChange.index);
      else if (tableChange.kind === 'index-changed') changed += 1;
    }
  }
  return { added, removed, changed };
};

test('unnamed-index twins produce a stable, order-independent diff and plan', () => {
  const random = randomOf(TWIN_SEED);
  for (let round = 0; round < TWIN_ROUNDS; round += 1) {
    const { baseline, target, twin, kept } = generateTwinShape(random);
    try {
      const forward = indexChanges(diff(baseline, target));
      assert.equal(forward.added.length, 1, 'the twin must be the only index addition');
      assert.deepStrictEqual(forward.added[0], twin, 'the addition must carry the twin payload');
      assert.equal(forward.removed.length, kept ? 0 : 1, 'a replaced σ must be removed');
      assert.equal(forward.changed, 0, 'an unnamed index and its twin must never pair as changed');
      const backward = indexChanges(diff(target, baseline));
      assert.equal(backward.removed.length, 1, 'the reversed diff must remove the twin');
      assert.deepStrictEqual(backward.removed[0], twin, 'the removal must carry the twin payload');
      assert.equal(
        backward.added.length,
        kept ? 0 : 1,
        'the reversed diff must restore a replaced σ',
      );
      assert.equal(backward.changed, 0, 'an unnamed index and its twin must never pair as changed');

      const forwardPlan = plan(baseline, target);
      for (let permutation = 0; permutation < TWIN_PERMUTATIONS; permutation += 1) {
        const shuffledTarget = permutedModel(target, random);
        assert.deepStrictEqual(
          diff(baseline, shuffledTarget),
          diff(baseline, target),
          `permutation ${permutation}: diff must not depend on index order`,
        );
        assert.deepStrictEqual(
          plan(baseline, shuffledTarget),
          forwardPlan,
          `permutation ${permutation}: plan must not depend on index order`,
        );
      }
    } catch (error) {
      throw new Error(
        `round ${round} failed: ${(error as Error).message}\n${JSON.stringify({ baseline, target, twin, kept })}`,
        { cause: error },
      );
    }
  }
});

test("the fallback cut skips the chosen table's own self-reference", () => {
  const a = table('a', {
    columns: [column('b_id', { type: 'integer' }), column('parent_id', { type: 'integer' })],
    foreignKeys: [
      foreignKey(['b_id'], identity('b'), { name: 'a_to_b', referencedColumns: ['id'] }),
      foreignKey(['parent_id'], identity('a'), { name: 'a_self', referencedColumns: ['id'] }),
    ],
  });
  const b = table('b', {
    columns: [column('a_id', { type: 'integer' })],
    foreignKeys: [
      foreignKey(['a_id'], identity('a'), { name: 'b_to_a', referencedColumns: ['id'] }),
    ],
  });
  const baseline = model(a, b);

  // `a` and `b` reference each other, so the cut falls back to `a`; `a`'s own self-reference
  // must not become a cut of its own table, while `b`'s reference to `a` still is one.
  assertPlan(baseline, model(), [
    { kind: 'drop-foreign-key', table: identity('b'), foreignKey: b.foreignKeys[0]! },
    { kind: 'drop-table', table: identity('a') },
    { kind: 'drop-table', table: identity('b') },
  ]);
  simulate(baseline, model());
});

test('drop ordering compares schemas, not just table names', () => {
  const removed = table('a', { schema: 's1', columns: [column('id')] });
  const kept = table('a', { schema: 's2', columns: [column('id')] });
  const dependent = table('b', {
    schema: 's2',
    columns: [column('id')],
    foreignKeys: [
      foreignKey(['id'], identity('a', 's2'), { name: 'to_s2_a', referencedColumns: ['id'] }),
    ],
  });
  const baseline = model(removed, kept, dependent);
  const target = model(kept);

  // `b` references `s2.a`, not its same-named `s1.a` sibling, so both removed tables are
  // ready and `s1.a` still drops first.
  assertPlan(baseline, target, [
    { kind: 'drop-table', table: identity('a', 's1') },
    { kind: 'drop-table', table: identity('b', 's2') },
  ]);
  simulate(baseline, target);
});

test('a primary-key change sets aside only foreign keys that reference the key columns', () => {
  const baselineParent = table('parent', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('code', { type: 'integer' }),
    ],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
    uniqueConstraints: [uniqueConstraint(['code'], { name: 'p_code_key' })],
  });
  const targetParent = table('parent', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('code', { type: 'integer' }),
    ],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
    uniqueConstraints: [uniqueConstraint(['code'], { name: 'p_code_key' })],
  });
  const child = table('child', {
    columns: [column('pid', { type: 'integer' })],
    foreignKeys: [
      foreignKey(['pid'], identity('parent'), {
        name: 'child_code_fk',
        referencedColumns: ['code'],
      }),
    ],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // The child's foreign key names the unique `code` column explicitly, so it does not depend
  // on the recreated primary key and needs no drop/add pair around it.
  assertPlan(baseline, target, [
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
  ]);
  simulate(baseline, target);
});

test('a restored foreign key pairs once per surviving occurrence', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const restored = foreignKey(['pid'], identity('parent'), { name: 'f_dup' });
  const baseline = model(
    baselineParent,
    table('child', { columns: [column('pid', { type: 'integer' })], foreignKeys: [restored] }),
  );
  const target = model(
    targetParent,
    table('child', {
      columns: [column('pid', { type: 'integer' })],
      foreignKeys: [restored, restored],
    }),
  );

  // One baseline occurrence survives on both sides, so exactly one drop/add pair is set
  // aside; the second target occurrence is the diff's own addition.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: restored },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: restored },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: restored },
  ]);
  simulate(baseline, target);
});

test('dependent foreign keys order by columns before names', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const laterColumn = foreignKey(['a', 'z'], identity('parent'), { name: 'aa' });
  const earlierColumn = foreignKey(['a', 'b'], identity('parent'), { name: 'zz' });
  const child = table('child', {
    columns: [column('a'), column('b'), column('z')],
    foreignKeys: [laterColumn, earlierColumn],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // Both keys share their first referencing column, so the second column decides — `zz`
  // (columns a, b) sorts before `aa` (columns a, z) — and the name order must not decide.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: earlierColumn },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: laterColumn },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: earlierColumn },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: laterColumn },
  ]);
  simulate(baseline, target);
});

test('dependent foreign key grouping distinguishes update actions', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const cascade = foreignKey(['pid'], identity('parent'), {
    name: 'f_cascade',
    onUpdate: 'CASCADE',
    onDelete: 'CASCADE',
  });
  const restrict = foreignKey(['pid'], identity('parent'), {
    name: 'f_restrict',
    onDelete: 'RESTRICT',
  });
  const child = table('child', {
    columns: [column('pid', { type: 'integer' })],
    foreignKeys: [cascade, restrict],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // Both keys reference the same columns and table, so only their actions distinguish the
  // occurrence counts: each survives once and gets its own drop/add pair.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: cascade },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: restrict },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: cascade },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: restrict },
  ]);
  simulate(baseline, target);
});

test('a sequence detaching from a surviving owner carries only its before side', () => {
  const kept = table('t', { columns: [column('id', { type: 'bigint' })] });
  const baseline = sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })], kept);
  const target = sequenceModel([sequence('s')], kept);

  assertPlan(baseline, target, [
    {
      kind: 'alter-sequence',
      sequence: identity('s'),
      fields: [{ field: 'ownedBy', before: owner('t', 'id') }],
    },
  ]);
  simulate(baseline, target);
});

test('a duplicated surviving foreign key is set aside once per occurrence', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const wide = foreignKey(['pid', 'x'], identity('parent'), { name: 'wide' });
  const alternate = foreignKey(['q'], identity('parent'), { name: 'bb' });
  const unnamed1 = foreignKey(['pid'], identity('parent'));
  const unnamed2 = foreignKey(['pid'], identity('parent'));
  const first = foreignKey(['pid'], identity('parent'), { name: 'aa' });
  const second = foreignKey(['pid'], identity('parent'), { name: 'aa' });
  const single = foreignKey(['pid'], identity('parent'), { name: 'zz' });
  const child = table('child', {
    columns: [
      column('pid', { type: 'integer' }),
      column('x', { type: 'integer' }),
      column('q', { type: 'integer' }),
    ],
    foreignKeys: [alternate, wide, single, second, unnamed2, first, unnamed1],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // Sorted by referencing columns, then presence before name: the two unnamed keys, the two
  // `aa` twins, `zz`, then `wide`, then the same-length `bb` on a later column. Each surviving
  // occurrence gets its own drop/add pair — duplicates yield two pairs, none three — and input
  // order must not leak.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: unnamed1 },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: unnamed1 },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: first },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: first },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: single },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: wide },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: alternate },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: unnamed1 },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: unnamed1 },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: first },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: first },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: single },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: wide },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: alternate },
  ]);
  simulate(baseline, target);
});

test('same-name dependent foreign keys distinguish update actions', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const cascade = foreignKey(['pid'], identity('parent'), {
    name: 'f_dup',
    onUpdate: 'CASCADE',
    onDelete: 'RESTRICT',
  });
  const setNull = foreignKey(['pid'], identity('parent'), {
    name: 'f_dup',
    onUpdate: 'SET NULL',
    onDelete: 'RESTRICT',
  });
  const child = table('child', {
    columns: [column('pid', { type: 'integer' })],
    foreignKeys: [setNull, cascade],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // Equal names and equal delete actions leave only the update actions to tell the duplicate
  // keys apart: each survives once and gets its own drop/add pair, `CASCADE` before `SET NULL`.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: cascade },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: setNull },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: cascade },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: setNull },
  ]);
  simulate(baseline, target);
});

test('dependent foreign keys compare shared columns before lengths', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const wide = foreignKey(['m', 'n'], identity('parent'));
  const narrow = foreignKey(['z'], identity('parent'));
  const child = table('child', {
    columns: [column('m'), column('n'), column('z')],
    foreignKeys: [narrow, wide],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // `m` sorts before `z`, so the first shared element decides and the wider key is set aside
  // first, even though the narrower key is shorter and the model lists it first.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: wide },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: narrow },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: wide },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: narrow },
  ]);
  simulate(baseline, target);
});

test('unnamed dependent foreign keys order by their update actions', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const withoutUpdate = foreignKey(['pid'], identity('parent'));
  const cascade = foreignKey(['pid'], identity('parent'), { onUpdate: 'CASCADE' });
  const child = table('child', {
    columns: [column('pid', { type: 'integer' })],
    foreignKeys: [withoutUpdate, cascade],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // Both names are absent, so that comparison ties and the update-action presence decides:
  // the key without an update action is set aside first.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: withoutUpdate },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: cascade },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: withoutUpdate },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: cascade },
  ]);
  simulate(baseline, target);
});

test('named dependent foreign keys are set aside after unnamed ones', () => {
  const baselineParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey', columns: ['id'] },
  });
  const targetParent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'p_pkey2', columns: ['id'] },
  });
  const named = foreignKey(['pid'], identity('parent'), {
    name: 'f_named',
    onUpdate: 'CASCADE',
    onDelete: 'CASCADE',
  });
  const unnamed = foreignKey(['pid'], identity('parent'), {
    onUpdate: 'CASCADE',
    onDelete: 'CASCADE',
  });
  const child = table('child', {
    columns: [column('pid', { type: 'integer' })],
    foreignKeys: [named, unnamed],
  });
  const baseline = model(baselineParent, child);
  const target = model(targetParent, child);

  // The absent name sorts before the present one, so the unnamed key is set aside first even
  // though the model lists the named key first.
  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: unnamed },
    { kind: 'drop-foreign-key', table: identity('child'), foreignKey: named },
    {
      kind: 'drop-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('parent'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: unnamed },
    { kind: 'add-foreign-key', table: identity('child'), foreignKey: named },
  ]);
  simulate(baseline, target);
});

test('views are dropped before the table phases and created after them', () => {
  const gone = table('gone', { columns: [column('id', { type: 'integer' })] });
  const fresh = table('fresh', { columns: [column('id', { type: 'integer' })] });
  const baseline = viewModel([view('old'), view('mat', { materialized: true })], gone);
  const target = viewModel([view('new')], fresh);
  const newView = view('new');

  assertPlan(baseline, target, [
    // Global phase 5: view drops, in view identity order.
    { kind: 'drop-view', view: identity('mat'), materialized: true },
    { kind: 'drop-view', view: identity('old'), materialized: false },
    // Global phase 6: the table phases.
    { kind: 'drop-table', table: identity('gone') },
    { kind: 'create-table', table: fresh },
    // Global phase 7: view creates.
    { kind: 'create-view', view: newView },
  ]);
  simulate(baseline, target);
});

test('a changed plain view is replaced after the table phases', () => {
  const t = table('t', { columns: [column('id', { type: 'integer' })] });
  const tTarget = table('t', {
    columns: [column('id', { type: 'integer' }), column('extra')],
  });
  const baseline = viewModel([view('v')], t);
  const target = viewModel([view('v', { definition: 'SELECT 2' })], tTarget);

  assertPlan(baseline, target, [
    { kind: 'add-column', table: identity('t'), column: column('extra') },
    // Global phase 7: a plain-view change is a CREATE OR REPLACE, never a drop and create.
    { kind: 'replace-view', view: view('v', { definition: 'SELECT 2' }) },
  ]);
  simulate(baseline, target);
});

test('a changed plain view carries the target check option into its replace', () => {
  const baseline = viewModel([view('v')]);
  const target = viewModel([view('v', { checkOption: 'local' })]);

  assertPlan(baseline, target, [
    { kind: 'replace-view', view: view('v', { checkOption: 'local' }) },
  ]);
  simulate(baseline, target);
});

test('a renamed view output column drops and recreates the plain view', () => {
  const before = view('v', { columns: viewColumns(['a', 'integer']) });
  const after = view('v', { columns: viewColumns(['x', 'integer']) });

  assertPlan(viewModel([before]), viewModel([after]), [
    { kind: 'drop-view', view: identity('v'), materialized: false },
    { kind: 'create-view', view: after },
  ]);
  simulate(viewModel([before]), viewModel([after]));
});

test('a retyped, dropped, or reordered view output column drops and recreates the plain view', () => {
  const cases: readonly (readonly [View, View])[] = [
    [
      view('v', { columns: viewColumns(['a', 'integer']) }),
      view('v', { columns: viewColumns(['a', 'text']) }),
    ],
    [
      view('v', { columns: viewColumns(['a', 'integer'], ['b', 'text']) }),
      view('v', { columns: viewColumns(['a', 'integer']) }),
    ],
    [
      view('v', { columns: viewColumns(['a', 'integer'], ['b', 'text']) }),
      view('v', { columns: viewColumns(['b', 'text'], ['a', 'integer']) }),
    ],
  ];
  for (const [before, after] of cases) {
    assertPlan(viewModel([before]), viewModel([after]), [
      { kind: 'drop-view', view: identity('v'), materialized: false },
      { kind: 'create-view', view: after },
    ]);
    simulate(viewModel([before]), viewModel([after]));
  }
});

test('an appended view output column keeps the plain view replace', () => {
  const before = view('v', { columns: viewColumns(['a', 'integer']) });
  const after = view('v', { columns: viewColumns(['a', 'integer'], ['b', 'text']) });

  assertPlan(viewModel([before]), viewModel([after]), [{ kind: 'replace-view', view: after }]);
  simulate(viewModel([before]), viewModel([after]));
});

test('an unverifiable or absent view output column list keeps the plain view replace', () => {
  const dumpBefore = view('v', { columns: viewColumns(['a', ''], ['b', '']) });
  const dumpAfter = view('v', { columns: viewColumns(['x', ''], ['b', '']) });
  assertPlan(viewModel([dumpBefore]), viewModel([dumpAfter]), [
    { kind: 'replace-view', view: dumpAfter },
  ]);

  const catalog = view('v', { columns: viewColumns(['a', 'integer']) });
  assertPlan(viewModel([view('v')]), viewModel([catalog]), [
    { kind: 'replace-view', view: catalog },
  ]);
  assertPlan(viewModel([catalog]), viewModel([view('v')]), [
    { kind: 'replace-view', view: view('v') },
  ]);
});

test('the change application routes an incompatible view change into drop and create buckets', () => {
  const before = view('v', { columns: viewColumns(['a', 'integer']) });
  const after = view('v', { columns: viewColumns(['x', 'integer']) });
  const changes = diff(viewModel([before]), viewModel([after]));
  const application = emptyChangeApplication();
  for (const change of changes) applyChange(application, change);

  assert.deepStrictEqual(application.viewDrops, [
    { kind: 'drop-view', view: identity('v'), materialized: false },
  ]);
  assert.deepStrictEqual(application.viewCreates, [{ kind: 'create-view', view: after }]);
  assert.deepStrictEqual(application.viewReplaces, []);
});

test('a changed materialized view is dropped before the table phases and recreated after', () => {
  const t = table('t', { columns: [column('id', { type: 'integer' })] });
  const baseline = viewModel([view('m', { materialized: true })], t);
  const target = viewModel([view('m', { materialized: true, definition: 'SELECT 2' })], t);

  assertPlan(baseline, target, [
    { kind: 'drop-view', view: identity('m'), materialized: true },
    { kind: 'create-view', view: view('m', { materialized: true, definition: 'SELECT 2' }) },
  ]);
  simulate(baseline, target);
});

test('a view-to-materialized-view change drops and recreates the view', () => {
  const baseline = viewModel([view('v')]);
  const materialized = view('v', { materialized: true });
  const target = viewModel([materialized]);

  assertPlan(baseline, target, [
    { kind: 'drop-view', view: identity('v'), materialized: false },
    { kind: 'create-view', view: materialized },
  ]);

  assertPlan(viewModel([materialized]), viewModel([view('v')]), [
    { kind: 'drop-view', view: identity('v'), materialized: true },
    { kind: 'create-view', view: view('v') },
  ]);
});

test('the change application routes view changes into the view buckets', () => {
  const baseline = viewModel([
    view('a'),
    view('gone', { materialized: true }),
    view('m', { materialized: true }),
    view('v'),
  ]);
  const target = viewModel([
    view('a', { definition: 'SELECT 2', checkOption: 'cascaded' }),
    view('fresh'),
    view('m', { materialized: true, definition: 'SELECT 3' }),
    view('v', { materialized: true }),
  ]);

  const application = emptyChangeApplication();
  for (const change of diff(baseline, target)) applyChange(application, change);

  assert.deepStrictEqual(application.viewDrops, [
    { kind: 'drop-view', view: identity('gone'), materialized: true },
    { kind: 'drop-view', view: identity('m'), materialized: true },
    { kind: 'drop-view', view: identity('v'), materialized: false },
  ]);
  assert.deepStrictEqual(application.viewCreates, [
    { kind: 'create-view', view: view('fresh') },
    {
      kind: 'create-view',
      view: view('m', { materialized: true, definition: 'SELECT 3' }),
    },
    { kind: 'create-view', view: view('v', { materialized: true }) },
  ]);
  assert.deepStrictEqual(application.viewReplaces, [
    {
      kind: 'replace-view',
      view: view('a', { definition: 'SELECT 2', checkOption: 'cascaded' }),
    },
  ]);
});

const matviewOwner = { kind: 'materialized-view' as const, view: identity('m') };

test('a new materialized view emits its index creates after the create-view', () => {
  const entry = index(['a'], { name: 'm_a_idx' });
  const matview = view('m', { materialized: true, indexes: [entry] });
  const target = viewModel([matview]);

  assertPlan(model(), target, [
    { kind: 'create-view', view: matview },
    { kind: 'create-index', owner: matviewOwner, index: entry },
  ]);
  assertPlan(target, model(), [{ kind: 'drop-view', view: identity('m'), materialized: true }]);
  simulate(model(), target);
});

test('matview index creates follow view creates, not the table index phase', () => {
  const tableEntry = index(['x'], { name: 't_x_idx' });
  const t = table('t', { columns: [column('x')], indexes: [tableEntry] });
  const target = viewModel(
    [view('m', { materialized: true, indexes: [index(['a'], { name: 'm_a_idx' })] })],
    t,
  );
  const viewEntry = target.views[0]!.indexes![0]!;

  assertPlan(model(), target, [
    { kind: 'create-table', table: { ...t, indexes: [] } },
    { kind: 'create-index', owner: { kind: 'table', table: identity('t') }, index: tableEntry },
    { kind: 'create-view', view: target.views[0]! },
    { kind: 'create-index', owner: matviewOwner, index: viewEntry },
  ]);

  const application = emptyChangeApplication();
  for (const change of diff(model(), target)) applyChange(application, change);
  assert.deepStrictEqual(application.indexCreates, [
    { kind: 'create-index', owner: { kind: 'table', table: identity('t') }, index: tableEntry },
  ]);
  assert.deepStrictEqual(application.viewIndexCreates, [
    { kind: 'create-index', owner: matviewOwner, index: viewEntry },
  ]);
});

test('a recreated materialized view drops its old indexes and creates every target index', () => {
  const oldEntry = index(['a'], { name: 'm_a_idx' });
  const newEntry = index(['b'], { name: 'm_b_idx' });
  const before = view('m', {
    materialized: true,
    definition: 'SELECT 1',
    indexes: [oldEntry],
  });
  const after = view('m', {
    materialized: true,
    definition: 'SELECT 2',
    indexes: [newEntry],
  });

  assertPlan(viewModel([before]), viewModel([after]), [
    { kind: 'drop-index', owner: matviewOwner, index: oldEntry },
    { kind: 'drop-view', view: identity('m'), materialized: true },
    { kind: 'create-view', view: after },
    { kind: 'create-index', owner: matviewOwner, index: newEntry },
  ]);
  simulate(viewModel([before]), viewModel([after]));
});

test('a concurrent materialized-view index stands alone after the view create', () => {
  const entry = index(['a'], { name: 'm_a_idx', concurrently: true });
  const matview = view('m', { materialized: true, indexes: [entry] });
  const target = viewModel([matview]);
  const planned = plan(model(), target);

  assert.deepStrictEqual(planned.steps, [
    { kind: 'create-view', view: matview },
    { kind: 'create-index-concurrently', owner: matviewOwner, index: entry },
  ]);
  assert.deepStrictEqual(planned.groups, [
    { start: 0, end: 1, transactional: true },
    { start: 1, end: 2, transactional: false },
  ]);
  simulate(model(), target);
});

test('a kept materialized view index removal drops before the table phases', () => {
  const kept = index(['a'], { name: 'm_a_idx' });
  const gone = index(['b'], { name: 'm_b_idx' });
  const before = view('m', { materialized: true, indexes: [kept, gone] });
  const after = view('m', { materialized: true, indexes: [kept] });

  assertPlan(viewModel([before]), viewModel([after]), [
    { kind: 'drop-index', owner: matviewOwner, index: gone },
  ]);
  simulate(viewModel([before]), viewModel([after]));
});

test('view steps are classified transactional', () => {
  assert.equal(TRANSACTIONAL['drop-view'], true);
  assert.equal(TRANSACTIONAL['create-view'], true);
  assert.equal(TRANSACTIONAL['replace-view'], true);
});

test('a comment-only table change is one terminal comment step', () => {
  const baseline = model(table('t', { columns: [column('id')], comment: 'old' }));
  const target = model(table('t', { columns: [column('id')], comment: 'new' }));

  assertPlan(baseline, target, [
    { kind: 'comment', target: { kind: 'table', table: identity('t') }, text: 'new' },
  ]);
  simulate(baseline, target);
});

test('an added commented table asserts its comments after every create', () => {
  const added = table('users', {
    columns: [column('id', { type: 'integer', comment: 'key' })],
    comment: 'accounts',
    primaryKey: { name: 'users_pkey', columns: ['id'], comment: 'pk' },
    indexes: [index(['id'], { name: 'users_id_idx', comment: 'idx' })],
  });

  const { steps } = plan(model(), model(added));
  const firstComment = steps.findIndex((step) => step.kind === 'comment');
  let lastCreate = -1;
  steps.forEach((step, index) => {
    if (step.kind.startsWith('create-')) lastCreate = index;
  });

  assert.ok(firstComment > lastCreate, 'every comment step must follow every create');
  assert.deepStrictEqual(steps.slice(firstComment), [
    {
      kind: 'comment',
      target: { kind: 'column', table: identity('users'), column: 'id' },
      text: 'key',
    },
    {
      kind: 'comment',
      target: {
        kind: 'index',
        table: identity('users'),
        index: index(['id'], { name: 'users_id_idx' }),
      },
      text: 'idx',
    },
    {
      kind: 'comment',
      target: {
        kind: 'primary-key',
        table: identity('users'),
        primaryKey: { name: 'users_pkey', columns: ['id'] },
      },
      text: 'pk',
    },
    { kind: 'comment', target: { kind: 'table', table: identity('users') }, text: 'accounts' },
  ]);
  simulate(model(), model(added));
});

test('a create-table step carries the table comment in its payload', () => {
  // The terminal comment step re-asserts the text on the server, but the structural step's
  // payload is still the entity snapshot: a create-table for an added table carries its
  // comment, so a consumer reading the step sees the true payload rather than a stripped copy.
  const added = table('fresh', { columns: [column('id')], comment: 'fresh table' });

  const { steps } = plan(model(), model(added));
  const createTable = steps.find((step) => step.kind === 'create-table');
  assert.ok(createTable !== undefined && createTable.kind === 'create-table');
  assert.equal(createTable.table.comment, 'fresh table');
  assert.equal(steps.filter((step) => step.kind === 'comment').length, 1);
});

test('the sequence-added application keeps the comment through the owner strip', () => {
  // `copySequenceWithoutOwner` states the copy contract at the application seam. The diff's
  // sequence payload currently normalizes through `effectiveSequence`, which rebuilds the
  // object without `comment`, so this branch is not reachable from a diff-produced change
  // today; this pin guards the copy if the normalization starts preserving comments. The
  // comment's SQL is unaffected either way — the terminal comment step comes from the raw
  // model's comment pass.
  const application = emptyChangeApplication();
  applyChange(application, {
    kind: 'sequence-added',
    sequence: sequence('s', { comment: 'fresh sequence' }),
  });

  const [step] = application.sequenceCreates;
  assert.ok(step !== undefined && step.kind === 'create-sequence');
  assert.equal(step.sequence.comment, 'fresh sequence');
});

test('an index recreate re-asserts an unchanged comment after the create', () => {
  const baseline = model(
    table('t', {
      columns: [column('a'), column('b')],
      indexes: [index(['a'], { name: 't_idx', comment: 'keep' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), column('b')],
      indexes: [index(['b'], { name: 't_idx', comment: 'keep' })],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'drop-index',
      owner: { kind: 'table', table: identity('t') },
      index: index(['a'], { name: 't_idx', comment: 'keep' }),
    },
    {
      kind: 'create-index',
      owner: { kind: 'table', table: identity('t') },
      index: index(['b'], { name: 't_idx', comment: 'keep' }),
    },
    {
      kind: 'comment',
      target: { kind: 'index', table: identity('t'), index: index(['b'], { name: 't_idx' }) },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a recreated index with a changed comment keeps exactly one comment step', () => {
  const baseline = model(
    table('t', {
      columns: [column('a'), column('b')],
      indexes: [index(['a'], { name: 't_idx', comment: 'old' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), column('b')],
      indexes: [index(['b'], { name: 't_idx', comment: 'new' })],
    }),
  );

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(
    steps.filter((step) => step.kind === 'comment'),
    [
      {
        kind: 'comment',
        target: { kind: 'index', table: identity('t'), index: index(['b'], { name: 't_idx' }) },
        text: 'new',
      },
    ],
  );
  simulate(baseline, target);
});

test('structurally identical unnamed comment targets collapse to the first step', () => {
  // Two unnamed indexes with the same structure share one server object and one
  // `commentTargetKey`, so the diff emits two changes and the terminal phase keeps one step.
  // The kept step is the FIRST in target order (diff order), not the last: `commentPhase`
  // sorts stably by target key and drops later duplicates. The brief's D3 claimed last-wins;
  // the implementation is first-wins, and this test pins the actual behavior.
  const baseline = model(table('t', { columns: [column('id')] }));
  const target = model(
    table('t', {
      columns: [column('id')],
      indexes: [index(['id'], { comment: 'first' }), index(['id'], { comment: 'second' })],
    }),
  );

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(
    steps.filter((step) => step.kind === 'comment'),
    [
      {
        kind: 'comment',
        target: { kind: 'index', table: identity('t'), index: index(['id']) },
        text: 'first',
      },
    ],
  );
  // Both creates are emitted, against the one synthesized name the model cannot distinguish;
  // the simulator is deliberately not run, because the second create of a live index is
  // illegal there for the same reason the duplicate target cannot be applied twice.
  assert.equal(steps.filter((step) => step.kind === 'create-index').length, 2);
});

test('a primary-key recreate re-asserts an unchanged comment', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      primaryKey: { name: 't_pkey', columns: ['id'], comment: 'keep' },
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      primaryKey: { name: 't_pkey2', columns: ['id'], comment: 'keep' },
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'drop-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['id'], comment: 'keep' },
    },
    {
      kind: 'add-primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey2', columns: ['id'], comment: 'keep' },
    },
    {
      kind: 'comment',
      target: {
        kind: 'primary-key',
        table: identity('t'),
        primaryKey: { name: 't_pkey2', columns: ['id'] },
      },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a foreign-key recreate re-asserts an unchanged comment', () => {
  const key = (name: string) =>
    foreignKey(['pid'], identity('p'), {
      referencedColumns: ['id'],
      name,
      comment: 'keep',
    });
  const baseline = model(
    table('p', { columns: [column('id', { type: 'integer' })] }),
    table('c', { columns: [column('pid', { type: 'integer' })], foreignKeys: [key('c_old')] }),
  );
  const target = model(
    table('p', { columns: [column('id', { type: 'integer' })] }),
    table('c', { columns: [column('pid', { type: 'integer' })], foreignKeys: [key('c_new')] }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: key('c_old') },
    { kind: 'add-foreign-key', table: identity('c'), foreignKey: key('c_new') },
    {
      kind: 'comment',
      target: {
        kind: 'foreign-key',
        table: identity('c'),
        foreignKey: foreignKey(['pid'], identity('p'), {
          referencedColumns: ['id'],
          name: 'c_new',
        }),
      },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a unique-constraint recreate re-asserts an unchanged comment', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      uniqueConstraints: [uniqueConstraint(['id'], { name: 't_old', comment: 'keep' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      uniqueConstraints: [uniqueConstraint(['id'], { name: 't_new', comment: 'keep' })],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'drop-unique-constraint',
      table: identity('t'),
      uniqueConstraint: uniqueConstraint(['id'], { name: 't_old', comment: 'keep' }),
    },
    {
      kind: 'add-unique-constraint',
      table: identity('t'),
      uniqueConstraint: uniqueConstraint(['id'], { name: 't_new', comment: 'keep' }),
    },
    {
      kind: 'comment',
      target: {
        kind: 'unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['id'], { name: 't_new' }),
      },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a check-constraint recreate re-asserts an unchanged comment', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      checkConstraints: [checkConstraint('id > 0', { name: 't_check', comment: 'keep' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      checkConstraints: [
        checkConstraint('id > 0', { name: 't_check', enforcement: 'not-valid', comment: 'keep' }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'drop-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('id > 0', { name: 't_check', comment: 'keep' }),
    },
    {
      kind: 'add-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('id > 0', {
        name: 't_check',
        enforcement: 'not-valid',
        comment: 'keep',
      }),
    },
    {
      kind: 'comment',
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('id > 0', {
          name: 't_check',
          enforcement: 'not-valid',
        }),
      },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a recreated materialized view re-asserts an unchanged comment', () => {
  const baseline = viewModel([view('m', { materialized: true, comment: 'keep' })]);
  const target = viewModel([
    view('m', { materialized: true, definition: 'SELECT 2', comment: 'keep' }),
  ]);

  assertPlan(baseline, target, [
    { kind: 'drop-view', view: identity('m'), materialized: true },
    {
      kind: 'create-view',
      view: view('m', { materialized: true, definition: 'SELECT 2', comment: 'keep' }),
    },
    {
      kind: 'comment',
      target: { kind: 'view', view: identity('m'), materialized: true },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a commented foreign key is re-asserted when its referenced primary key changes', () => {
  const key = foreignKey(['pid'], identity('p'), {
    referencedColumns: ['id'],
    name: 'c_pid_fkey',
    comment: 'link',
  });
  const parent = (name: string) =>
    table('p', {
      columns: [column('id', { type: 'integer', notNull: true })],
      primaryKey: { name, columns: ['id'] },
    });
  const child = () =>
    table('c', { columns: [column('pid', { type: 'integer' })], foreignKeys: [key] });
  const baseline = model(parent('p_pkey'), child());
  const target = model(parent('p_pkey2'), child());

  assertPlan(baseline, target, [
    { kind: 'drop-foreign-key', table: identity('c'), foreignKey: key },
    {
      kind: 'drop-primary-key',
      table: identity('p'),
      primaryKey: { name: 'p_pkey', columns: ['id'] },
    },
    {
      kind: 'add-primary-key',
      table: identity('p'),
      primaryKey: { name: 'p_pkey2', columns: ['id'] },
    },
    { kind: 'add-foreign-key', table: identity('c'), foreignKey: key },
    {
      kind: 'comment',
      target: {
        kind: 'foreign-key',
        table: identity('c'),
        foreignKey: foreignKey(['pid'], identity('p'), {
          referencedColumns: ['id'],
          name: 'c_pid_fkey',
        }),
      },
      text: 'link',
    },
  ]);
  simulate(baseline, target);
});

test('two sequence comment changes keep one terminal step each, in identity order', () => {
  const sequences = (comment: string) => [sequence('s2', { comment }), sequence('s1', { comment })];
  const baseline = sequenceModel(sequences('old'));
  const target = sequenceModel(sequences('new'));

  assertPlan(baseline, target, [
    { kind: 'comment', target: { kind: 'sequence', sequence: identity('s1') }, text: 'new' },
    { kind: 'comment', target: { kind: 'sequence', sequence: identity('s2') }, text: 'new' },
  ]);
  simulate(baseline, target);
});

test('two commented views keep one terminal step each, in identity order', () => {
  const baseline = viewModel([view('b', { comment: 'old' }), view('a', { comment: 'old' })]);
  const target = viewModel([view('b', { comment: 'new' }), view('a', { comment: 'new' })]);

  assertPlan(baseline, target, [
    {
      kind: 'comment',
      target: { kind: 'view', view: identity('a'), materialized: false },
      text: 'new',
    },
    {
      kind: 'comment',
      target: { kind: 'view', view: identity('b'), materialized: false },
      text: 'new',
    },
  ]);
  simulate(baseline, target);
});

test('two unnamed indexes with different structures keep one terminal step each', () => {
  const indexes = (comment: string) => [index(['b'], { comment }), index(['a'], { comment })];
  const baseline = model(
    table('t', { columns: [column('a'), column('b')], indexes: indexes('old') }),
  );
  const target = model(
    table('t', { columns: [column('a'), column('b')], indexes: indexes('new') }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'comment',
      target: { kind: 'index', table: identity('t'), index: index(['a']) },
      text: 'new',
    },
    {
      kind: 'comment',
      target: { kind: 'index', table: identity('t'), index: index(['b']) },
      text: 'new',
    },
  ]);
  simulate(baseline, target);
});

test('two commented constraints of each kind keep one terminal step each', () => {
  const build = (comment: string) =>
    model(
      table('t', {
        columns: [column('a'), column('b')],
        uniqueConstraints: [
          uniqueConstraint(['a'], { comment }),
          uniqueConstraint(['b'], { comment }),
        ],
        checkConstraints: [
          checkConstraint('a > 0', { comment }),
          checkConstraint('b > 0', { comment }),
        ],
        foreignKeys: [
          foreignKey(['a'], identity('p1'), { referencedColumns: ['id'], comment }),
          foreignKey(['b'], identity('p2'), { referencedColumns: ['id'], comment }),
        ],
      }),
      table('p1', { columns: [column('id')] }),
      table('p2', { columns: [column('id')] }),
    );

  assertPlan(build('old'), build('new'), [
    {
      kind: 'comment',
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 0'),
      },
      text: 'new',
    },
    {
      kind: 'comment',
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('b > 0'),
      },
      text: 'new',
    },
    {
      kind: 'comment',
      target: {
        kind: 'foreign-key',
        table: identity('t'),
        foreignKey: foreignKey(['a'], identity('p1'), { referencedColumns: ['id'] }),
      },
      text: 'new',
    },
    {
      kind: 'comment',
      target: {
        kind: 'foreign-key',
        table: identity('t'),
        foreignKey: foreignKey(['b'], identity('p2'), { referencedColumns: ['id'] }),
      },
      text: 'new',
    },
    {
      kind: 'comment',
      target: {
        kind: 'unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['a']),
      },
      text: 'new',
    },
    {
      kind: 'comment',
      target: {
        kind: 'unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b']),
      },
      text: 'new',
    },
  ]);
  simulate(build('old'), build('new'));
});

test('an identity comment change is one terminal comment step after structural steps', () => {
  const identified = (comment: string) =>
    column('id', {
      type: 'integer',
      notNull: true,
      identity: { ...identityColumn({ sequenceName: identity('t_id_seq') }), comment },
    });
  const baseline = model(table('t', { columns: [identified('old')] }));
  const target = model(table('t', { columns: [identified('new'), column('extra')] }));

  assertPlan(baseline, target, [
    { kind: 'add-column', table: identity('t'), column: column('extra') },
    {
      kind: 'comment',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      text: 'new',
    },
  ]);
  simulate(baseline, target);
});

test('a recreated identity re-asserts an unchanged comment', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: { ...identityColumn({ sequenceName: identity('old_seq') }), comment: 'keep' },
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: { ...identityColumn({ sequenceName: identity('new_seq') }), comment: 'keep' },
        }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    {
      kind: 'add-identity',
      table: identity('t'),
      name: 'id',
      identity: { ...identityColumn({ sequenceName: identity('new_seq') }), comment: 'keep' },
    },
    {
      kind: 'comment',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('new_seq'),
      },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a recreated identity with a changed comment keeps exactly one comment step', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: { ...identityColumn({ sequenceName: identity('old_seq') }), comment: 'old' },
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: { ...identityColumn({ sequenceName: identity('new_seq') }), comment: 'new' },
        }),
      ],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-identity', table: identity('t'), name: 'id' },
    {
      kind: 'add-identity',
      table: identity('t'),
      name: 'id',
      identity: { ...identityColumn({ sequenceName: identity('new_seq') }), comment: 'new' },
    },
    {
      kind: 'comment',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('new_seq'),
      },
      text: 'new',
    },
  ]);
  simulate(baseline, target);
});

test('an alter-identity comment change emits one step and no duplicate', () => {
  const identified = (generated: IdentityInput['generated'], comment: string) =>
    column('id', {
      type: 'integer',
      notNull: true,
      identity: {
        ...identityColumn({ sequenceName: identity('t_id_seq'), generated }),
        comment,
      },
    });
  const baseline = model(table('t', { columns: [identified('always', 'old')] }));
  const target = model(table('t', { columns: [identified('by default', 'new')] }));

  assertPlan(baseline, target, [
    {
      kind: 'alter-identity',
      table: identity('t'),
      name: 'id',
      fields: [{ field: 'generated', before: 'always', after: 'by default' }],
    },
    {
      kind: 'comment',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      text: 'new',
    },
  ]);
  simulate(baseline, target);
});

test('a view drop and create re-asserts the view comment and each commented target column', () => {
  const baseline = viewModel([
    view('v', {
      definition: 'SELECT 1',
      comment: 'keep',
      columns: [
        { name: 'a', type: 'integer', comment: 'a-note' },
        { name: 'b', type: 'integer' },
      ],
    }),
  ]);
  const targetView = view('v', {
    definition: 'SELECT 2',
    comment: 'keep',
    columns: [
      { name: 'a', type: 'integer', comment: 'a-note' },
      { name: 'x', type: 'integer', comment: 'x-note' },
    ],
  });
  const target = viewModel([targetView]);

  assertPlan(baseline, target, [
    { kind: 'drop-view', view: identity('v'), materialized: false },
    { kind: 'create-view', view: targetView },
    {
      kind: 'comment',
      target: { kind: 'view', view: identity('v'), materialized: false },
      text: 'keep',
    },
    {
      kind: 'comment',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      text: 'a-note',
    },
    {
      kind: 'comment',
      target: { kind: 'view-column', view: identity('v'), column: 'x' },
      text: 'x-note',
    },
  ]);
  simulate(baseline, target);
});

test('a replace-view does not re-assert unchanged output-column comments', () => {
  const columns = () => [{ name: 'a', type: 'integer', comment: 'a-note' }];
  const baseline = viewModel([
    view('v', { definition: 'SELECT 1', comment: 'keep', columns: columns() }),
  ]);
  const targetView = view('v', { definition: 'SELECT 2', comment: 'keep', columns: columns() });
  const target = viewModel([targetView]);

  assertPlan(baseline, target, [{ kind: 'replace-view', view: targetView }]);
  simulate(baseline, target);

  const [step] = plan(baseline, target).steps;
  assert.equal(step?.kind, 'replace-view');
  if (step?.kind === 'replace-view') {
    assert.equal(step.view.columns?.[0]?.comment, 'a-note');
    assert.notEqual(step.view.columns, targetView.columns);
    assert.notEqual(step.view.columns?.[0], targetView.columns?.[0]);
  }
});

test('an added commented identity relies on the diff comment step', () => {
  const addedIdentity = {
    ...identityColumn({ sequenceName: identity('t_id_seq') }),
    comment: 'note',
  };
  const baseline = model(
    table('t', { columns: [column('id', { type: 'integer', notNull: true })] }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: addedIdentity })],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'add-identity', table: identity('t'), name: 'id', identity: addedIdentity },
    {
      kind: 'comment',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      text: 'note',
    },
  ]);
  simulate(baseline, target);
});

test('an appended commented view column relies on the diff comment step', () => {
  const baseline = viewModel([
    view('v', { definition: 'SELECT 1', columns: [{ name: 'a', type: 'integer' }] }),
  ]);
  const targetView = view('v', {
    definition: 'SELECT 1',
    columns: [
      { name: 'a', type: 'integer' },
      { name: 'x', type: 'integer', comment: 'x-note' },
    ],
  });
  const target = viewModel([targetView]);

  assertPlan(baseline, target, [
    { kind: 'replace-view', view: targetView },
    {
      kind: 'comment',
      target: { kind: 'view-column', view: identity('v'), column: 'x' },
      text: 'x-note',
    },
  ]);
  simulate(baseline, target);
});

test('an added commented view relies on the diff comment step and keeps the payload comment', () => {
  const added = view('v', { columns: [{ name: 'a', type: 'integer', comment: 'note' }] });
  const baseline = viewModel([]);
  const target = viewModel([added]);

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    { kind: 'create-view', view: added },
    {
      kind: 'comment',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      text: 'note',
    },
  ]);
  const create = steps[0];
  assert.equal(create?.kind, 'create-view');
  if (create?.kind === 'create-view') {
    assert.equal(create.view.columns?.[0]?.comment, 'note');
    assert.notEqual(create.view.columns, added.columns);
    assert.notEqual(create.view.columns?.[0], added.columns?.[0]);
  }
  simulate(baseline, target);
});

test('a comment-only view output-column change is one terminal comment step', () => {
  const columns = (comment: string) => [
    { name: 'a', type: 'integer', comment },
    { name: 'b', type: 'text' },
  ];
  const baseline = viewModel([view('v', { columns: columns('old') })]);
  const target = viewModel([view('v', { columns: columns('new') })]);

  assertPlan(baseline, target, [
    {
      kind: 'comment',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      text: 'new',
    },
  ]);
  simulate(baseline, target);
});

test('identity and view-column comment targets are copies without comment text', () => {
  const baseline = deepFreeze({
    tables: [
      table('t', {
        columns: [
          column('id', {
            type: 'integer',
            notNull: true,
            identity: { ...identityColumn({ sequenceName: identity('t_id_seq') }), comment: 'old' },
          }),
        ],
      }),
    ],
    sequences: [],
    views: [
      view('v', {
        columns: [{ name: 'a', type: 'integer', comment: 'old' }],
      }),
    ],
    extensions: [],
  });
  const target = deepFreeze({
    tables: [
      table('t', {
        columns: [
          column('id', {
            type: 'integer',
            notNull: true,
            identity: { ...identityColumn({ sequenceName: identity('t_id_seq') }), comment: 'new' },
          }),
        ],
      }),
    ],
    sequences: [],
    views: [
      view('v', {
        columns: [{ name: 'a', type: 'integer', comment: 'new' }],
      }),
    ],
    extensions: [],
  });

  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    {
      kind: 'comment',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      text: 'new',
    },
    {
      kind: 'comment',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      text: 'new',
    },
  ]);

  const [identityStep, viewColumnStep] = steps;
  if (identityStep?.kind === 'comment' && identityStep.target.kind === 'identity-sequence') {
    assert.notEqual(identityStep.target.table, target.tables[0]);
    assert.notEqual(
      identityStep.target.sequenceName,
      target.tables[0]?.columns[0]?.identity?.sequenceName,
    );
    assert.equal(Object.hasOwn(identityStep.target, 'comment'), false);
  }
  if (viewColumnStep?.kind === 'comment' && viewColumnStep.target.kind === 'view-column') {
    assert.notEqual(viewColumnStep.target.view, target.views[0]);
    assert.equal(Object.hasOwn(viewColumnStep.target, 'comment'), false);
  }
});

test('the terminal phase sorts diff changes and recreate re-assertions together', () => {
  const baseline = model(
    table('a', { columns: [column('id')], comment: 'old' }),
    table('b', {
      columns: [column('x'), column('y')],
      indexes: [index(['x'], { name: 'b_idx', comment: 'keep' })],
    }),
  );
  const target = model(
    table('a', { columns: [column('id')], comment: 'new' }),
    table('b', {
      columns: [column('x'), column('y')],
      indexes: [index(['y'], { name: 'b_idx', comment: 'keep' })],
    }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'drop-index',
      owner: { kind: 'table', table: identity('b') },
      index: index(['x'], { name: 'b_idx', comment: 'keep' }),
    },
    {
      kind: 'create-index',
      owner: { kind: 'table', table: identity('b') },
      index: index(['y'], { name: 'b_idx', comment: 'keep' }),
    },
    { kind: 'comment', target: { kind: 'table', table: identity('a') }, text: 'new' },
    {
      kind: 'comment',
      target: { kind: 'index', table: identity('b'), index: index(['y'], { name: 'b_idx' }) },
      text: 'keep',
    },
  ]);
  simulate(baseline, target);
});

test('a comment removal is a comment step with no text', () => {
  const baseline = model(table('t', { columns: [column('id')], comment: 'old' }));
  const target = model(table('t', { columns: [column('id')] }));

  assertPlan(baseline, target, [
    { kind: 'comment', target: { kind: 'table', table: identity('t') } },
  ]);
  simulate(baseline, target);
});

test('every comment step follows every structural step', () => {
  const baseline = model(
    table('kept', { columns: [column('id')], comment: 'old' }),
    table('gone', { columns: [column('id')] }),
  );
  const target = model(
    table('kept', {
      columns: [column('id'), column('extra')],
      comment: 'new',
      indexes: [index(['id'], { name: 'kept_idx', comment: 'idx' })],
    }),
    table('fresh', { columns: [column('id')], comment: 'fresh' }),
  );

  const { steps } = plan(baseline, target);
  const firstComment = steps.findIndex((step) => step.kind === 'comment');
  let lastStructural = -1;
  steps.forEach((step, index) => {
    if (step.kind !== 'comment') lastStructural = index;
  });

  assert.ok(firstComment > lastStructural, 'comments close the plan');
  assert.ok(steps.filter((step) => step.kind === 'comment').length >= 3);
  simulate(baseline, target);
});

test('the simulator applies comment steps to all eleven target kinds', () => {
  const live = table('t', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn({ sequenceName: identity('t_id_seq') }),
      }),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    foreignKeys: [foreignKey(['id'], identity('p'), { referencedColumns: ['id'], name: 't_fkey' })],
    uniqueConstraints: [uniqueConstraint(['id'], { name: 't_key' })],
    checkConstraints: [checkConstraint('id > 0', { name: 't_check' })],
    indexes: [index(['id'], { name: 't_idx' })],
  });
  const state = stateOf({
    tables: [table('p', { columns: [column('id', { type: 'integer' })] }), live],
    sequences: [sequence('s')],
    views: [view('v', { columns: viewColumns(['a', 'integer']) })],
    extensions: [],
  });
  const targets: readonly CommentTarget[] = [
    { kind: 'table', table: identity('t') },
    { kind: 'column', table: identity('t'), column: 'id' },
    {
      kind: 'identity-sequence',
      table: identity('t'),
      column: 'id',
      sequenceName: identity('t_id_seq'),
    },
    { kind: 'sequence', sequence: identity('s') },
    { kind: 'view', view: identity('v'), materialized: false },
    { kind: 'view-column', view: identity('v'), column: 'a' },
    { kind: 'index', table: identity('t'), index: index(['id'], { name: 't_idx' }) },
    {
      kind: 'primary-key',
      table: identity('t'),
      primaryKey: { name: 't_pkey', columns: ['id'] },
    },
    {
      kind: 'unique-constraint',
      table: identity('t'),
      uniqueConstraint: uniqueConstraint(['id'], { name: 't_key' }),
    },
    {
      kind: 'check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('id > 0', { name: 't_check' }),
    },
    {
      kind: 'foreign-key',
      table: identity('t'),
      foreignKey: foreignKey(['id'], identity('p'), {
        referencedColumns: ['id'],
        name: 't_fkey',
      }),
    },
  ];

  for (const target of targets) applyStep(state, { kind: 'comment', target, text: 'note' });

  const liveTable = state.tables.get(keyOf(identity('t')));
  assert.ok(liveTable !== undefined);
  assert.equal(liveTable.comment, 'note');
  assert.equal(liveTable.columns.get('id')?.comment, 'note');
  assert.equal(liveTable.columns.get('id')?.identity?.comment, 'note');
  assert.equal(liveTable.primaryKey?.comment, 'note');
  assert.equal(liveTable.uniqueConstraints[0]?.comment, 'note');
  assert.equal(liveTable.checkConstraints[0]?.comment, 'note');
  assert.equal(liveTable.foreignKeys[0]?.comment, 'note');
  assert.equal(liveTable.indexes[0]?.comment, 'note');
  assert.equal(state.sequences.get(keyOf(identity('s')))?.comment, 'note');
  assert.equal(state.views.get(keyOf(identity('v')))?.comment, 'note');
  assert.equal(state.views.get(keyOf(identity('v')))?.columns?.[0]?.comment, 'note');

  for (const target of targets) applyStep(state, { kind: 'comment', target });

  assert.equal(liveTable.comment, undefined);
  assert.equal(liveTable.columns.get('id')?.comment, undefined);
  assert.equal(liveTable.columns.get('id')?.identity?.comment, undefined);
  assert.equal(liveTable.primaryKey?.comment, undefined);
  assert.equal(liveTable.uniqueConstraints[0]?.comment, undefined);
  assert.equal(liveTable.checkConstraints[0]?.comment, undefined);
  assert.equal(liveTable.foreignKeys[0]?.comment, undefined);
  assert.equal(liveTable.indexes[0]?.comment, undefined);
  assert.equal(state.sequences.get(keyOf(identity('s')))?.comment, undefined);
  assert.equal(state.views.get(keyOf(identity('v')))?.comment, undefined);
  assert.equal(state.views.get(keyOf(identity('v')))?.columns?.[0]?.comment, undefined);
});

test('a comment step strips the target node so its text is the only source', () => {
  const application = emptyChangeApplication();
  applyChange(application, {
    kind: 'comment-changed',
    target: {
      kind: 'index',
      table: identity('t'),
      index: index(['id'], { name: 't_idx', comment: 'stale' }),
    },
    after: 'fresh',
  });

  const [step] = application.comments;
  assert.ok(step !== undefined && step.kind === 'comment');
  assert.ok(step.target.kind === 'index');
  assert.equal(Object.hasOwn(step.target.index, 'comment'), false);
  assert.equal(step.text, 'fresh');
  assert.deepStrictEqual(step.target.index, index(['id'], { name: 't_idx' }));
});

test('extension creates open the plan, in name order', () => {
  const baseline = extensionModel([], table('gone'));
  const target = extensionModel([extension('b'), extension('a')], table('fresh'));

  assertPlan(baseline, target, [
    // Global phase 1: extension creates, in name order, before every other step.
    { kind: 'create-extension', extension: extension('a') },
    { kind: 'create-extension', extension: extension('b') },
    // Global phase 6: the table phases.
    { kind: 'drop-table', table: identity('gone') },
    { kind: 'create-table', table: table('fresh') },
  ]);
  simulate(baseline, target);
});

test('extension comments sort before schema-qualified comments by the empty schema slot', () => {
  const baseline = {
    tables: [table('t', { schema: 'A', comment: 'old' })],
    sequences: [],
    views: [],
    extensions: [extension('hstore', { comment: 'old' })],
  };
  const target = {
    tables: [table('t', { schema: 'A', comment: 'new' })],
    sequences: [],
    views: [],
    extensions: [extension('hstore', { comment: 'new' })],
  };

  assertPlan(baseline, target, [
    {
      kind: 'comment',
      target: { kind: 'extension', extension: { name: 'hstore' } },
      text: 'new',
    },
    { kind: 'comment', target: { kind: 'table', table: identity('t', 'A') }, text: 'new' },
  ]);
});

test('an extension change with no differing fields adds no alter step', () => {
  const application = emptyChangeApplication();

  applyChange(application, {
    kind: 'extension-changed',
    extension: { name: 'hstore' },
    changes: [],
  });

  assert.deepStrictEqual(application.extensionAlters, []);
});

test('extension comments are phase 12 and the extension alter is phase 13', () => {
  const baseline = extensionModel([extension('hstore', { schema: 'hs1', comment: 'old' })]);
  const target = extensionModel([
    extension('pgcrypto', { comment: 'crypto' }),
    extension('hstore', { schema: 'hs2', comment: 'new' }),
  ]);

  assertPlan(baseline, target, [
    // Global phase 1: the target-only schema, then the added extension carrying its comment.
    { kind: 'create-schema', schema: 'hs2' },
    { kind: 'create-extension', extension: extension('pgcrypto', { comment: 'crypto' }) },
    // Global phase 12: extension comments, in target identity order.
    {
      kind: 'comment',
      target: { kind: 'extension', extension: { name: 'hstore' } },
      text: 'new',
    },
    {
      kind: 'comment',
      target: { kind: 'extension', extension: { name: 'pgcrypto' } },
      text: 'crypto',
    },
    // Global phase 13: the schema move, carrying its destination in the field.
    {
      kind: 'alter-extension',
      extension: { name: 'hstore' },
      fields: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
  ]);
  simulate(baseline, target);
});

test('extension alters come before extension drops, both last and in name order', () => {
  const baseline = extensionModel([
    extension('z_gone'),
    extension('a_gone'),
    extension('hstore', { schema: 'hs1' }),
  ]);
  const target = extensionModel([extension('hstore', { schema: 'hs2' })]);

  assertPlan(baseline, target, [
    // Global phase 1: the target-only destination schema.
    { kind: 'create-schema', schema: 'hs2' },
    {
      kind: 'alter-extension',
      extension: { name: 'hstore' },
      fields: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
    { kind: 'drop-extension', extension: { name: 'a_gone' } },
    { kind: 'drop-extension', extension: { name: 'z_gone' } },
  ]);
  simulate(baseline, target);
});

test('extension steps are classified transactional', () => {
  assert.equal(TRANSACTIONAL['create-extension'], true);
  assert.equal(TRANSACTIONAL['alter-extension'], true);
  assert.equal(TRANSACTIONAL['drop-extension'], true);
});

test('extension changes apply to their buckets with copied payloads', () => {
  const application = emptyChangeApplication();
  const created = deepFreeze(extension('pgcrypto', { comment: 'crypto' }));
  const schemaField: ExtensionFieldChange = {
    field: 'schema',
    before: 'hs1',
    after: 'hs2',
  };

  applyChange(application, { kind: 'extension-added', extension: created });
  applyChange(application, {
    kind: 'extension-removed',
    extension: extension('gone'),
  });
  applyChange(application, {
    kind: 'extension-changed',
    extension: { name: 'hstore' },
    changes: [schemaField],
  });

  assert.deepStrictEqual(application.extensionCreates, [
    { kind: 'create-extension', extension: created },
  ]);
  assert.deepStrictEqual(application.extensionDrops, [
    { kind: 'drop-extension', extension: { name: 'gone' } },
  ]);
  assert.deepStrictEqual(application.extensionAlters, [
    { kind: 'alter-extension', extension: { name: 'hstore' }, fields: [schemaField] },
  ]);

  const create = application.extensionCreates[0]!;
  assert.ok(create.kind === 'create-extension');
  assert.notStrictEqual(create.extension, created);
  const alter = application.extensionAlters[0]!;
  assert.ok(alter.kind === 'alter-extension');
  assert.notStrictEqual(alter.fields[0], schemaField);
});

test('a comment change on an extension becomes an extension comment step', () => {
  const application = emptyChangeApplication();

  applyChange(application, {
    kind: 'comment-changed',
    target: { kind: 'extension', extension: { name: 'hstore' } },
    after: 'note',
  });

  assert.deepStrictEqual(application.comments, [
    {
      kind: 'comment',
      target: { kind: 'extension', extension: { name: 'hstore' } },
      text: 'note',
    },
  ]);
});

test('an unknown extension field is rejected by the exhaustiveness guard', () => {
  const application = emptyChangeApplication();

  assert.throws(
    () =>
      applyChange(application, {
        kind: 'extension-changed',
        extension: { name: 'hstore' },
        changes: [{ field: 'frobnicate' }] as unknown as readonly ExtensionFieldChange[],
      }),
    /Unhandled extension field: frobnicate/,
  );
});

test('a schema change flows from the diff to the plan destination field', () => {
  const baseline = extensionModel([extension('hstore', { schema: 'hs1' })]);
  const target = extensionModel([extension('hstore', { schema: 'hs2' })]);

  assert.deepStrictEqual(diff(baseline, target), [
    {
      kind: 'extension-changed',
      extension: { name: 'hstore' },
      changes: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
  ]);
  assertPlan(baseline, target, [
    // Global phase 1: the target-only destination schema.
    { kind: 'create-schema', schema: 'hs2' },
    {
      kind: 'alter-extension',
      extension: { name: 'hstore' },
      fields: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
  ]);
});

test('schema creates open the plan before every object, in name order', () => {
  const target: Model = {
    tables: [table('orders', { schema: 'sales', columns: [column('id')] })],
    sequences: [sequence('invoice_seq', {}, 'app')],
    views: [view('totals', {}, 'analytics')],
    extensions: [extension('hstore', { schema: 'gis' })],
  };

  assertPlan(model(), target, [
    // Global phase 1: the target's schemas first, in name order, before extensions and objects.
    { kind: 'create-schema', schema: 'analytics' },
    { kind: 'create-schema', schema: 'app' },
    { kind: 'create-schema', schema: 'gis' },
    { kind: 'create-schema', schema: 'sales' },
    { kind: 'create-extension', extension: extension('hstore', { schema: 'gis' }) },
    { kind: 'create-sequence', sequence: sequence('invoice_seq', {}, 'app') },
    {
      kind: 'create-table',
      table: table('orders', { schema: 'sales', columns: [column('id')] }),
    },
    { kind: 'create-view', view: view('totals', {}, 'analytics') },
  ]);
  simulate(model(), target);
});

test('public is never a schema step', () => {
  const target = model(table('t', { columns: [column('id')] }));

  assert.deepStrictEqual(
    plan(model(), target).steps.map((step) => step.kind),
    ['create-table'],
  );
});

test('a schema a baseline object uses is not created again', () => {
  const baseline = model(table('old', { schema: 'app', columns: [column('id')] }));
  const target = model(table('new', { schema: 'app', columns: [column('id')] }));

  assertPlan(baseline, target, [
    { kind: 'drop-table', table: identity('old', 'app') },
    { kind: 'create-table', table: table('new', { schema: 'app', columns: [column('id')] }) },
  ]);
  simulate(baseline, target);
});

test('one schema step covers every family that names the schema', () => {
  const target: Model = {
    tables: [
      table('a', { schema: 'app', columns: [column('id')] }),
      table('b', { schema: 'app', columns: [column('id')] }),
    ],
    sequences: [sequence('s', {}, 'app')],
    views: [view('v', {}, 'app')],
    extensions: [extension('hstore', { schema: 'app' })],
  };

  assert.deepStrictEqual(
    plan(model(), target).steps.filter((step) => step.kind === 'create-schema'),
    [{ kind: 'create-schema', schema: 'app' }],
  );
});

test('a baseline-only schema emits no step', () => {
  const baseline = model(table('old', { schema: 'legacy', columns: [column('id')] }));
  const target = model(table('fresh', { columns: [column('id')] }));

  assert.deepStrictEqual(
    plan(baseline, target).steps.filter((step) => step.kind === 'create-schema'),
    [],
  );
});

test('an identity sequence name counts as a schema use', () => {
  const descriptor = identityColumn({ sequenceName: { schema: 'app', name: 't_id_seq' } });
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: descriptor })],
    }),
  );

  assertPlan(model(), target, [
    { kind: 'create-schema', schema: 'app' },
    { kind: 'create-table', table: target.tables[0]! },
    { kind: 'add-identity', table: identity('t'), name: 'id', identity: descriptor },
  ]);
  simulate(model(), target);
});

test('a notNullComment-only change is one terminal comment step with the not-null target', () => {
  const baseline = model(table('t', { columns: [column('c', { notNull: true })] }));
  const target = model(
    table('t', { columns: [column('c', { notNull: true, notNullComment: 'nn' })] }),
  );

  assertPlan(baseline, target, [
    {
      kind: 'comment',
      target: {
        kind: 'not-null',
        table: identity('t'),
        column: { name: 'c', type: 'text', notNull: true },
      },
      text: 'nn',
    },
  ]);
  simulate(baseline, target);
});

test('column and not-null comment steps keep distinct keys in column-then-not-null order', () => {
  const baseline = model(table('t', { columns: [column('c', { notNull: true })] }));
  const target = model(
    table('t', {
      columns: [column('c', { notNull: true, comment: 'column', notNullComment: 'not-null' })],
    }),
  );

  assert.deepStrictEqual(
    plan(baseline, target).steps.filter((step) => step.kind === 'comment'),
    [
      {
        kind: 'comment',
        target: { kind: 'column', table: identity('t'), column: 'c' },
        text: 'column',
      },
      {
        kind: 'comment',
        target: {
          kind: 'not-null',
          table: identity('t'),
          column: { name: 'c', type: 'text', notNull: true },
        },
        text: 'not-null',
      },
    ],
  );
  simulate(baseline, target);
});

test('a name-involved not-null change re-asserts an unchanged notNullComment', () => {
  const baseline = model(
    table('t', { columns: [column('c', { notNull: true, notNullComment: 'nn' })] }),
  );
  const target = model(
    table('t', {
      columns: [column('c', { notNull: true, notNullName: 'c_not_null', notNullComment: 'nn' })],
    }),
  );

  assertPlan(baseline, target, [
    { kind: 'drop-not-null', table: identity('t'), column: 'c' },
    { kind: 'add-not-null', table: identity('t'), column: 'c', name: 'c_not_null' },
    {
      kind: 'comment',
      target: {
        kind: 'not-null',
        table: identity('t'),
        column: { name: 'c', type: 'text', notNull: true, notNullName: 'c_not_null' },
      },
      text: 'nn',
    },
  ]);
  simulate(baseline, target);
});

test('an added or removed expression, partial, covering index carries every field into steps', () => {
  const columns = [column('a'), column('b'), column('c')];
  const entry: Index = {
    name: 't_expr_idx',
    unique: true,
    columns: ['a', { expression: 'lower(b)' }],
    include: ['c'],
    where: 'a > 0',
  };
  const empty = model(table('t', { columns }));
  const full = model(table('t', { columns, indexes: [entry] }));
  const owner = { kind: 'table' as const, table: identity('t') };

  assertPlan(empty, full, [{ kind: 'create-index', owner, index: entry }]);
  assertPlan(full, empty, [{ kind: 'drop-index', owner, index: entry }]);
});

test('a changed expression index decomposes into a drop and a create with both shapes', () => {
  const columns = [column('a'), column('b')];
  const before: Index = {
    name: 't_idx',
    unique: false,
    columns: [{ expression: 'lower(a)' }, 'b'],
    where: 'a > 0',
  };
  const after: Index = {
    name: 't_idx',
    unique: false,
    columns: ['b', { expression: 'lower(a)' }],
    include: ['a'],
  };
  const owner = { kind: 'table' as const, table: identity('t') };

  assertPlan(
    model(table('t', { columns, indexes: [before] })),
    model(table('t', { columns, indexes: [after] })),
    [
      { kind: 'drop-index', owner, index: before },
      { kind: 'create-index', owner, index: after },
    ],
  );
});

test('a concurrently-only difference on an expression index produces no plan', () => {
  const columns = [column('a')];
  const before: Index = { columns: [{ expression: 'lower(a)' }], unique: false };
  const baseline = model(table('t', { columns, indexes: [before] }));
  const target = model(table('t', { columns, indexes: [{ ...before, concurrently: true }] }));

  assertPlan(baseline, target, []);
});

/** A grant on `grantee` with the given privilege spelling. */
const grant = (grantee: string, privileges: readonly string[] | 'ALL') => ({ grantee, privileges });

/** A table carrying a role owner and an optional canonical grant list. */
const privilegeTable = (
  fields: {
    readonly owner?: string;
    readonly privileges?: readonly ReturnType<typeof grant>[];
    readonly exclusionConstraints?: readonly ExclusionConstraint[];
    readonly uniqueConstraints?: readonly UniqueConstraint[];
  } = {},
): Table => ({
  ...table('t', { columns: [column('id', { type: 'integer' })] }),
  ...(fields.exclusionConstraints === undefined
    ? {}
    : { exclusionConstraints: fields.exclusionConstraints }),
  ...(fields.uniqueConstraints === undefined
    ? {}
    : { uniqueConstraints: fields.uniqueConstraints }),
  ...(fields.owner === undefined ? {} : { owner: fields.owner }),
  ...(fields.privileges === undefined ? {} : { privileges: fields.privileges }),
});

/** The kinds of a plan's steps, in order. */
const kindsOf = (steps: readonly Step[]): readonly string[] => steps.map((step) => step.kind);

test('revokes land in phase 3b and grants and owners in phase 18b', () => {
  const exclusion: ExclusionConstraint = { name: 't_excl', elements: 'id WITH =' };
  const unique: UniqueConstraint = { name: 't_id_key', columns: ['id'] };
  const baseline = model(
    privilegeTable({
      owner: 'postgres',
      privileges: [grant('reader', 'ALL')],
      exclusionConstraints: [exclusion],
      uniqueConstraints: [unique],
    }),
  );
  const target = model(
    privilegeTable({
      owner: 'app',
      privileges: [grant('reader', ['SELECT'])],
    }),
  );

  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(kindsOf(steps), [
    'drop-exclusion-constraint',
    'revoke',
    'drop-unique-constraint',
    'grant',
    'alter-owner',
  ]);
  assert.deepStrictEqual(steps[1], {
    kind: 'revoke',
    object: { kind: 'table', table: identity('t') },
    grant: grant('reader', 'ALL'),
  });
  assert.deepStrictEqual(steps[3], {
    kind: 'grant',
    object: { kind: 'table', table: identity('t') },
    grant: grant('reader', ['SELECT']),
  });
  assert.deepStrictEqual(steps[4], {
    kind: 'alter-owner',
    object: { kind: 'table', table: identity('t') },
    owner: 'app',
  });
});

test('a removed table carries its grants away without a revoke step', () => {
  const baseline = model(
    privilegeTable({ owner: 'postgres', privileges: [grant('reader', 'ALL')] }),
  );
  const steps = plan(baseline, model()).steps;
  assert.deepStrictEqual(kindsOf(steps), ['drop-table']);
});

/** One routine privilege assignment with its explicit action. */
const routinePrivilege = (
  grantee: string,
  action: 'grant' | 'revoke',
  privileges: Grant['privileges'] = ['EXECUTE'],
): RoutinePrivilege => ({ grantee, privileges, action });

/** The reference a step or comment carries for routine `name`. */
const routineRef = (
  name: string,
  args: readonly string[] = [],
  kind: Routine['kind'] = 'function',
): RoutineReference => ({ schema: 'public', name, args, kind });

test('programmable steps land in their exact global slots', () => {
  const baseline = deepFreeze(
    programmableModel({
      tables: [table('t')],
      routines: [
        routine('keep', {
          privileges: [routinePrivilege('reader', 'grant')],
          owner: 'old',
          comment: 'before',
        }),
        routine('gone'),
      ],
      triggers: [trigger('t', 'tg', { function: identity('keep') })],
      rules: [rule('t', 'r')],
    }),
  );
  const target = deepFreeze(
    programmableModel({
      tables: [table('t')],
      routines: [
        routine('fresh'),
        routine('keep', {
          body: '$$ SELECT 2 $$',
          privileges: [routinePrivilege('app', 'grant')],
          owner: 'new',
          comment: 'after',
        }),
      ],
      triggers: [trigger('t', 'tg', { function: identity('keep'), when: 'true' })],
      rules: [rule('t', 'r', { where: 'true' })],
    }),
  );

  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(kindsOf(steps), [
    // 1c: routine creates (and the replace) after create-extension, before every table phase.
    'create-routine',
    'create-routine',
    // 3b: the baseline-only grant is revoked with the table revokes.
    'revoke',
    // 4a: trigger drops, dependents-first, before the table drops.
    'drop-trigger',
    // 8b: rule and trigger creates, after the table creates and foreign-key adds.
    'create-rule',
    'create-trigger',
    // 18b: grants then role owners.
    'grant',
    'alter-owner',
    // 12a: routine drops immediately before the comment phase.
    'drop-routine',
    'comment',
  ]);
  assert.deepStrictEqual(steps[0], { kind: 'create-routine', routine: routine('fresh') });
  assert.equal((steps[1] as Extract<Step, { kind: 'create-routine' }>).replace, true);
  assert.deepStrictEqual(steps[2], {
    kind: 'revoke',
    object: { kind: 'routine', routine: routineRef('keep') },
    grant: { grantee: 'reader', privileges: ['execute'] },
  });
  assert.deepStrictEqual(steps[4], {
    kind: 'create-rule',
    rule: rule('t', 'r', { where: 'true' }),
    replace: true,
  });
  assert.deepStrictEqual(steps[5], {
    kind: 'create-trigger',
    trigger: trigger('t', 'tg', { function: identity('keep'), when: 'true' }),
  });
  assert.deepStrictEqual(steps[6], {
    kind: 'grant',
    object: { kind: 'routine', routine: routineRef('keep') },
    grant: { grantee: 'app', privileges: ['execute'] },
  });
  assert.deepStrictEqual(steps[7], {
    kind: 'alter-owner',
    object: { kind: 'routine', routine: routineRef('keep') },
    owner: 'new',
  });
  assert.deepStrictEqual(steps[8], { kind: 'drop-routine', routine: routineRef('gone') });
  assert.deepStrictEqual(steps[9], {
    kind: 'comment',
    target: { kind: 'routine', routine: routineRef('keep') },
    text: 'after',
  });
});

test('a target trigger on an unmodeled table refuses the plan', () => {
  const target = programmableModel({
    routines: [routine('f')],
    triggers: [trigger('missing', 'tg')],
  });
  assert.throws(
    () => plan(model(), target),
    (error: unknown) => {
      assert.ok(error instanceof ProgrammableDependencyError);
      assert.equal(error.reason, 'dangling-table');
      assert.match(error.message, /trigger public\.missing\.tg targets table public\.missing/);
      assert.deepStrictEqual(error.identities, ['public.missing', 'trigger public.missing.tg']);
      return true;
    },
  );
});

test('a target trigger calling an unmodeled routine refuses the plan', () => {
  const target = programmableModel({ tables: [table('t')], triggers: [trigger('t', 'tg')] });
  assert.throws(
    () => plan(model(), target),
    (error: unknown) => {
      assert.ok(error instanceof ProgrammableDependencyError);
      assert.equal(error.reason, 'dangling-routine');
      assert.match(error.message, /trigger public\.t\.tg calls routine public\.f/);
      return true;
    },
  );
});

test('an unchanged trigger calling an unmodeled routine is not re-validated', () => {
  // The routine may be an extension function the model never carries. Only scheduled creates
  // must resolve, mirroring the view pass's scheduled-only scope.
  const unchanged = programmableModel({ tables: [table('t')], triggers: [trigger('t', 'tg')] });
  assert.deepStrictEqual(plan(unchanged, unchanged), { steps: [], groups: [] });
});

test('a surviving trigger whose routine is dropped refuses the plan', () => {
  const baseline = programmableModel({
    tables: [table('t')],
    routines: [routine('f')],
    triggers: [trigger('t', 'tg')],
  });
  const target = programmableModel({ tables: [table('t')], triggers: [trigger('t', 'tg')] });
  assert.throws(
    () => plan(baseline, target),
    (error: unknown) => {
      assert.ok(error instanceof ProgrammableDependencyError);
      assert.equal(error.reason, 'dangling-routine');
      return true;
    },
  );
});

test('a trigger resolves its routine as the zero-argument overload', () => {
  // PostgreSQL looks a trigger function up with zero arguments (LookupFuncName(..., 0, ...)),
  // so dropping f() while f(int) survives must refuse: the trigger calls f().
  const baseline = programmableModel({
    tables: [table('t')],
    routines: [routine('f'), routine('f', { args: ['pg_catalog.int4'] })],
    triggers: [trigger('t', 'tg')],
  });
  const target = programmableModel({
    tables: [table('t')],
    routines: [routine('f', { args: ['pg_catalog.int4'] })],
    triggers: [trigger('t', 'tg')],
  });
  assert.throws(
    () => plan(baseline, target),
    (error: unknown) => {
      assert.ok(error instanceof ProgrammableDependencyError);
      assert.equal(error.reason, 'dangling-routine');
      return true;
    },
  );

  // A scheduled trigger create cannot pass on a non-zero-argument overload.
  const noZeroArg = programmableModel({
    tables: [table('t')],
    routines: [routine('f', { args: ['pg_catalog.int4'] })],
    triggers: [trigger('t', 'tg')],
  });
  assert.throws(
    () => plan(model(), noZeroArg),
    (error: unknown) => {
      assert.ok(error instanceof ProgrammableDependencyError);
      assert.equal(error.reason, 'dangling-routine');
      return true;
    },
  );

  // With the zero-argument overload present, other overloads do not block the plan.
  const resolved = programmableModel({
    tables: [table('t')],
    routines: [routine('f'), routine('f', { args: ['pg_catalog.int4'] })],
    triggers: [trigger('t', 'tg')],
  });
  assert.equal(
    plan(model(), resolved).steps.filter((step) => step.kind === 'create-trigger').length,
    1,
  );
});

test('the programmable ordering pass is stable and dependencies-first', () => {
  const creates = orderProgrammableKeys(
    ['trigger', 'routine', 'rule'],
    new Map([['trigger', ['routine']]]),
  );
  assert.deepStrictEqual(creates, { ordered: ['routine', 'rule', 'trigger'], cyclic: [] });
});

test('the programmable ordering pass refuses a dependency cycle', () => {
  const result = orderProgrammableKeys(
    ['a', 'b', 'c'],
    new Map([
      ['a', ['b']],
      ['b', ['a']],
    ]),
  );
  assert.deepStrictEqual(result, { ordered: ['c'], cyclic: ['a', 'b'] });
});

test('a refused form on a routine, trigger, or rule rides the terminal refusal phase', () => {
  const marker = {
    form: 'sql-body',
    detail: 'SQL-standard bodies are not represented yet',
    position: { offset: 0, line: 1, column: 1 },
  };
  const baseline = programmableModel({ tables: [table('t')], routines: [routine('f')] });
  const target = programmableModel({
    tables: [table('t')],
    // `f` is otherwise unchanged: the marker alone must still refuse the plan.
    routines: [routine('f', { unsupportedForms: [marker] })],
    triggers: [trigger('t', 'tg', { unsupportedForms: [marker] })],
    rules: [rule('t', 'r', { unsupportedForms: [marker] })],
  });
  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(kindsOf(steps), [
    'create-rule',
    'create-trigger',
    'refuse-unsupported-form',
    'refuse-unsupported-form',
    'refuse-unsupported-form',
  ]);
  const identities = steps
    .filter((step) => step.kind === 'refuse-unsupported-form')
    .map((step) => step.identity);
  assert.deepStrictEqual(identities, [
    { kind: 'routine', routine: identity('f') },
    { kind: 'trigger', trigger: { table: identity('t'), name: 'tg' } },
    { kind: 'rule', rule: { table: identity('t'), name: 'r' } },
  ]);
});

test('a changed trigger split by a concurrent index refuses the plan', () => {
  const baseline = programmableModel({
    tables: [
      table('t', { columns: [column('a'), column('b')], indexes: [index(['a'], { name: 'i' })] }),
    ],
    routines: [routine('f')],
    triggers: [trigger('t', 'tg', { function: identity('f') })],
  });
  const target = (concurrently: boolean): Model =>
    programmableModel({
      tables: [
        table('t', {
          columns: [column('a'), column('b')],
          indexes: [
            index(['a', 'b'], { name: 'i', ...(concurrently ? { concurrently: true } : {}) }),
          ],
        }),
      ],
      routines: [routine('f')],
      triggers: [trigger('t', 'tg', { function: identity('f'), when: 'true' })],
    });

  assert.throws(
    () => plan(baseline, target(true)),
    (error: unknown) => {
      assert.ok(error instanceof ProgrammableDependencyError);
      assert.equal(error.reason, 'split-replacement');
      assert.match(error.message, /trigger public\.t\.tg is dropped and re-created/);
      return true;
    },
  );

  const transactional = plan(baseline, target(false));
  assert.deepStrictEqual(kindsOf(transactional.steps), [
    'drop-index',
    'drop-trigger',
    'create-index',
    'create-trigger',
  ]);
  assert.deepStrictEqual(transactional.groups, [{ start: 0, end: 4, transactional: true }]);
});

test('a routine body change re-creates with CREATE OR REPLACE', () => {
  const steps = plan(
    programmableModel({ routines: [routine('f')] }),
    programmableModel({ routines: [routine('f', { body: '$$ SELECT 2 $$' })] }),
  ).steps;
  assert.deepStrictEqual(steps, [
    { kind: 'create-routine', routine: routine('f', { body: '$$ SELECT 2 $$' }), replace: true },
  ]);
});

test('an in-place routine change PostgreSQL cannot replace refuses the plan', () => {
  const cases: readonly (readonly [
    Partial<Omit<Routine, 'schema' | 'name'>>,
    Partial<Omit<Routine, 'schema' | 'name'>>,
    readonly string[],
  ])[] = [
    [{}, { returnType: 'integer' }, ['returnType']],
    [{ returnType: 'integer' }, { returnType: 'SETOF integer' }, ['returnType']],
    [{}, { parameters: [{ mode: 'out', name: 'x', type: 'integer' }] }, ['parameters']],
    [
      { parameters: [{ mode: 'in', name: 'a', type: 'text' }] },
      { parameters: [{ mode: 'in', name: 'b', type: 'text' }] },
      ['parameters'],
    ],
    [
      { parameters: [{ mode: 'in', name: 'a', type: 'text', default: "'x'" }] },
      { parameters: [{ mode: 'in', name: 'a', type: 'text' }] },
      ['parameters'],
    ],
    [
      {
        parameters: [
          { mode: 'out', name: 'a', type: 'integer' },
          { mode: 'out', name: 'b', type: 'text' },
        ],
      },
      {
        parameters: [
          { mode: 'out', name: 'x', type: 'integer' },
          { mode: 'out', name: 'b', type: 'text' },
        ],
      },
      ['parameters'],
    ],
    [{}, { kind: 'procedure' }, ['kind']],
  ];
  for (const [before, after, fields] of cases) {
    assert.throws(
      () =>
        plan(
          programmableModel({ routines: [routine('f', before)] }),
          programmableModel({ routines: [routine('f', after)] }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof RoutineReplaceError);
        assert.match(error.message, /^routine public\.f\(\) cannot be replaced in place:/);
        assert.deepStrictEqual(error.fields, fields);
        return true;
      },
    );
  }
});

test('a routine parameter default change still replaces in place', () => {
  const steps = plan(
    programmableModel({
      routines: [routine('f', { parameters: [{ mode: 'in', name: 'a', type: 'text' }] })],
    }),
    programmableModel({
      routines: [
        routine('f', { parameters: [{ mode: 'in', name: 'a', type: 'text', default: "'x'" }] }),
      ],
    }),
  ).steps;
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.kind, 'create-routine');
});

test('a routine revoke marker is honoured in both directions', () => {
  // A baseline revoke marker that the target drops is re-granted: it replaced the default ACL.
  const restored = plan(
    programmableModel({
      routines: [routine('f', { privileges: [routinePrivilege('PUBLIC', 'revoke')] })],
    }),
    programmableModel({ routines: [routine('f')] }),
  ).steps;
  assert.deepStrictEqual(restored, [
    {
      kind: 'grant',
      object: { kind: 'routine', routine: routineRef('f') },
      grant: { grantee: 'PUBLIC', privileges: ['execute'] },
    },
  ]);

  // A target-only revoke marker becomes a REVOKE.
  const revoked = plan(
    programmableModel({ routines: [routine('f')] }),
    programmableModel({
      routines: [routine('f', { privileges: [routinePrivilege('PUBLIC', 'revoke')] })],
    }),
  ).steps;
  assert.deepStrictEqual(revoked, [
    {
      kind: 'revoke',
      object: { kind: 'routine', routine: routineRef('f') },
      grant: { grantee: 'PUBLIC', privileges: ['execute'] },
    },
  ]);
});

test('an action flip on one routine privilege emits one step', () => {
  const grant = routinePrivilege('reader', 'grant');
  const revoke = routinePrivilege('reader', 'revoke');
  const grantToRevoke = plan(
    programmableModel({ routines: [routine('f', { privileges: [grant] })] }),
    programmableModel({ routines: [routine('f', { privileges: [revoke] })] }),
  ).steps;
  assert.deepStrictEqual(
    grantToRevoke.map((step) => step.kind),
    ['revoke'],
  );
  const revokeToGrant = plan(
    programmableModel({ routines: [routine('f', { privileges: [revoke] })] }),
    programmableModel({ routines: [routine('f', { privileges: [grant] })] }),
  ).steps;
  assert.deepStrictEqual(
    revokeToGrant.map((step) => step.kind),
    ['grant'],
  );
});

test('a rule identity change is a drop and create; a same-identity change replaces', () => {
  const dropped = plan(
    programmableModel({ tables: [table('t')], rules: [rule('t', 'old')] }),
    programmableModel({ tables: [table('t')], rules: [rule('t', 'new')] }),
  ).steps;
  assert.deepStrictEqual(kindsOf(dropped), ['drop-rule', 'create-rule']);
  assert.equal((dropped[1] as Extract<Step, { kind: 'create-rule' }>).replace, undefined);

  const replaced = plan(
    programmableModel({ tables: [table('t')], rules: [rule('t', 'r')] }),
    programmableModel({ tables: [table('t')], rules: [rule('t', 'r', { where: 'true' })] }),
  ).steps;
  assert.deepStrictEqual(replaced, [
    { kind: 'create-rule', rule: rule('t', 'r', { where: 'true' }), replace: true },
  ]);
});

test('a re-created trigger re-asserts its comment', () => {
  const steps = plan(
    programmableModel({
      tables: [table('t')],
      routines: [routine('f')],
      triggers: [trigger('t', 'tg', { function: identity('f') })],
    }),
    programmableModel({
      tables: [table('t')],
      routines: [routine('f')],
      triggers: [trigger('t', 'tg', { function: identity('f'), when: 'true', comment: 'note' })],
    }),
  ).steps;
  assert.deepStrictEqual(kindsOf(steps), ['drop-trigger', 'create-trigger', 'comment']);
  assert.deepStrictEqual(steps[2], {
    kind: 'comment',
    target: { kind: 'trigger', trigger: { table: identity('t'), name: 'tg' } },
    text: 'note',
  });
});

test('default privileges land in phase 8a, after ownership attaches and before option alters', () => {
  const withTable = (owned: boolean, increment: string): Model => ({
    ...model(table('t', { columns: [column('id', { type: 'integer' })] })),
    sequences: [sequence('s', { increment, ...(owned ? { ownedBy: owner('t', 'id') } : {}) })],
  });
  const baseline = withTable(false, '1');
  const target = {
    ...withTable(true, '5'),
    defaultPrivileges: [
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table' as const,
        kind: 'revoke' as const,
        grants: [grant('reader', 'ALL')],
      },
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table' as const,
        kind: 'grant' as const,
        grants: [grant('reader', ['SELECT'])],
      },
    ],
  };

  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(kindsOf(steps), [
    'alter-sequence',
    'alter-default-privileges',
    'alter-default-privileges',
    'alter-sequence',
  ]);
  assert.deepStrictEqual(steps[0], {
    kind: 'alter-sequence',
    sequence: identity('s'),
    fields: [{ field: 'ownedBy', after: owner('t', 'id') }],
  });
  assert.deepStrictEqual(
    steps[1]!.kind === 'alter-default-privileges' && steps[1].privilege.kind,
    'revoke',
  );
  assert.deepStrictEqual(
    steps[2]!.kind === 'alter-default-privileges' && steps[2].privilege.kind,
    'grant',
  );
  assert.deepStrictEqual(steps[3], {
    kind: 'alter-sequence',
    sequence: identity('s'),
    fields: [{ field: 'increment', before: '1', after: '5' }],
  });
});

test('removing a default-privilege grant scope emits a converging revoke step', () => {
  const baseline: Model = {
    ...model(),
    defaultPrivileges: [
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'grant',
        grants: [grant('app_user', ['SELECT'])],
      },
    ],
  };

  const steps = plan(baseline, model()).steps;
  assert.equal(steps.length, 1);
  assert.deepStrictEqual(steps[0], {
    kind: 'alter-default-privileges',
    privilege: {
      roles: ['postgres'],
      schemas: ['app'],
      objectType: 'table',
      kind: 'revoke',
      grants: [grant('app_user', ['SELECT'])],
    },
  });
});

test('a changed default-privilege scope revokes removed grants and grants additions', () => {
  const scope = (kind: 'grant' | 'revoke', privileges: readonly Grant[]): DefaultPrivilege => ({
    roles: ['postgres'],
    schemas: ['app'],
    objectType: 'table',
    kind,
    grants: privileges,
  });
  const baseline: Model = {
    ...model(),
    defaultPrivileges: [scope('grant', [grant('app_user', ['SELECT'])])],
  };
  const target: Model = {
    ...model(),
    defaultPrivileges: [scope('grant', [grant('app_user', ['INSERT'])])],
  };

  const steps = plan(baseline, target).steps;
  assert.equal(steps.length, 2);
  assert.deepStrictEqual(steps[0], {
    kind: 'alter-default-privileges',
    privilege: scope('revoke', [grant('app_user', ['SELECT'])]),
  });
  assert.deepStrictEqual(steps[1], {
    kind: 'alter-default-privileges',
    privilege: scope('grant', [grant('app_user', ['INSERT'])]),
  });
});

test('a removed default-privilege revoke scope is a no-op', () => {
  const baseline: Model = {
    ...model(),
    defaultPrivileges: [
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'revoke',
        grants: [grant('app_user', 'ALL')],
      },
    ],
  };

  const steps = plan(baseline, model()).steps;
  assert.deepStrictEqual(steps, []);
});

test('a narrowed default-privilege revoke scope emits no step for the dropped grants', () => {
  const scope = (grants: readonly Grant[]): DefaultPrivilege => ({
    roles: ['postgres'],
    schemas: ['app'],
    objectType: 'table',
    kind: 'revoke',
    grants,
  });
  const baseline: Model = {
    ...model(),
    defaultPrivileges: [scope([grant('app_user', 'ALL'), grant('reader', ['SELECT'])])],
  };
  const target: Model = { ...model(), defaultPrivileges: [scope([grant('app_user', 'ALL')])] };

  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(steps, []);
});

test('a dump-shaped default-privilege removal emits the grant scope converging revoke', () => {
  const scope = (kind: 'grant' | 'revoke', grants: readonly Grant[]): DefaultPrivilege => ({
    roles: ['postgres'],
    schemas: ['app'],
    objectType: 'table',
    kind,
    grants,
  });
  const baseline: Model = {
    ...model(),
    defaultPrivileges: [
      scope('revoke', [grant('PUBLIC', 'ALL')]),
      scope('grant', [grant('app_user', ['SELECT'])]),
    ],
  };

  // The pg_dump-shaped REVOKE needs no undo: PostgreSQL's default is no grant. The GRANT scope is
  // still live in the database, so this step renders as
  // `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app REVOKE SELECT ON TABLES FROM app_user;`.
  const steps = plan(baseline, model()).steps;
  assert.ok(steps.length > 0, 'the plan converges instead of throwing');
  assert.deepStrictEqual(steps, [
    {
      kind: 'alter-default-privileges',
      privilege: scope('revoke', [grant('app_user', ['SELECT'])]),
    },
  ]);
});

test('a revoke and a grant of different spellings are both emitted', () => {
  const baseline = model(privilegeTable({ privileges: [grant('reader', 'ALL')] }));
  const target = model(
    privilegeTable({ privileges: [grant('reader', ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])] }),
  );
  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(kindsOf(steps), ['revoke', 'grant']);
});

test('a new table carries its owner and grants in the create payload', () => {
  const target = model(privilegeTable({ owner: 'app', privileges: [grant('reader', ['SELECT'])] }));
  const steps = plan(model(), target).steps;
  assert.deepStrictEqual(kindsOf(steps), ['create-table']);
  const created = steps[0]!;
  assert.equal(created.kind, 'create-table');
  if (created.kind !== 'create-table') throw new Error('expected a create-table step');
  assert.equal(created.table.owner, 'app');
  assert.deepStrictEqual(created.table.privileges, [grant('reader', ['SELECT'])]);
});

test('privilege step payloads are independent copies of the target', () => {
  const privileges = [grant('reader', ['SELECT'])];
  const target = model(privilegeTable({ privileges }));
  const steps = plan(model(), target).steps;
  const created = steps[0]!;
  assert.equal(created.kind, 'create-table');
  if (created.kind !== 'create-table') throw new Error('expected a create-table step');
  (created.table.privileges![0] as { grantee: string }).grantee = 'mutated';
  assert.equal(privileges[0]!.grantee, 'reader');
});

/**
 * View dependency facts drive a pure plan-time pass: drops run dependents-first on the baseline
 * graph, creates and replaces run dependencies-first on the target graph, and an unsafe graph is
 * refused before any step is emitted. A dependency's `kind` disambiguates a view from any other
 * relation, so a table or sequence fact never triggers a refusal.
 */
const viewDep = (
  kind: ViewDependency['kind'],
  name: string,
  schema = 'public',
): ViewDependency => ({ kind, schema, name });

/** The names of the view steps of one kind, in emitted order. */
const viewStepNames = (
  steps: readonly Step[],
  kind: 'drop-view' | 'create-view' | 'replace-view',
): string[] =>
  steps.flatMap((step) => {
    if (step.kind === 'drop-view' && kind === 'drop-view') return [step.view.name];
    if ((step.kind === 'create-view' || step.kind === 'replace-view') && kind === step.kind) {
      return [step.view.name];
    }
    return [];
  });

test('view drops are ordered dependents-first on the baseline graph, stable by identity', () => {
  const baseline = viewModel([
    view('base'),
    view('dep', { dependsOn: [viewDep('view', 'base')] }),
    view('zz'),
  ]);

  // Once `dep` is emitted, `base` becomes ready and wins the tie against the unrelated `zz`.
  assert.deepStrictEqual(viewStepNames(plan(baseline, viewModel([])).steps, 'drop-view'), [
    'dep',
    'base',
    'zz',
  ]);
});

test('view creates are ordered dependencies-first on the target graph, stable by identity', () => {
  const target = viewModel([
    view('zz'),
    view('dep', { dependsOn: [viewDep('view', 'base')] }),
    view('base'),
  ]);

  // Once `base` is emitted, `dep` becomes ready and wins the tie against the unrelated `zz`.
  assert.deepStrictEqual(viewStepNames(plan(viewModel([]), target).steps, 'create-view'), [
    'base',
    'dep',
    'zz',
  ]);
});

test('view replaces are ordered dependencies-first on the target graph', () => {
  const baseline = viewModel([
    view('base'),
    view('dep', { dependsOn: [viewDep('view', 'base')] }),
    view('zz'),
  ]);
  const target = viewModel([
    view('base', { definition: 'SELECT 2' }),
    view('dep', { definition: 'SELECT 3', dependsOn: [viewDep('view', 'base')] }),
    view('zz', { definition: 'SELECT 4' }),
  ]);

  assert.deepStrictEqual(viewStepNames(plan(baseline, target).steps, 'replace-view'), [
    'base',
    'dep',
    'zz',
  ]);
});

test('a target-only dependent does not block a view recreation and is created after its base', () => {
  const baseline = viewModel([view('base', { columns: viewColumns(['a', 'integer']) })]);
  const target = viewModel([
    view('base', { columns: viewColumns(['x', 'integer']) }),
    view('dep', { dependsOn: [viewDep('view', 'base')] }),
  ]);

  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(viewStepNames(steps, 'drop-view'), ['base']);
  assert.deepStrictEqual(viewStepNames(steps, 'create-view'), ['base', 'dep']);
});

test('a baseline dependent whose target drops the fact blocks a view recreation', () => {
  const baseline = viewModel([
    view('base', { columns: viewColumns(['a', 'integer']) }),
    view('dep', { dependsOn: [viewDep('view', 'base')] }),
  ]);
  const target = viewModel([view('base', { columns: viewColumns(['x', 'integer']) }), view('dep')]);

  assert.throws(() => plan(baseline, target), {
    name: 'ViewDependencyError',
    message:
      'view dependency: view public.base cannot be recreated while dependent views public.dep are not scheduled for drop',
  });
});

test('an unchanged dependent blocks a view recreation and every blocker is named', () => {
  const dependsOn = [viewDep('view', 'base')];
  const baseline = viewModel([
    view('base', { columns: viewColumns(['a', 'integer']) }),
    view('zdep', { dependsOn }),
    view('adep', { dependsOn }),
  ]);
  const target = viewModel([
    view('base', { columns: viewColumns(['x', 'integer']) }),
    view('zdep', { dependsOn }),
    view('adep', { dependsOn }),
  ]);

  assert.throws(() => plan(baseline, target), {
    name: 'ViewDependencyError',
    message:
      'view dependency: view public.base cannot be recreated while dependent views public.adep, public.zdep are not scheduled for drop',
  });
});

test('dependents scheduled as replaces are converted to drop and create ahead of the base', () => {
  const baseline = viewModel([
    view('base', { columns: viewColumns(['a', 'integer']) }),
    view('dep', { dependsOn: [viewDep('view', 'base')] }),
  ]);
  const target = viewModel([
    view('base', { columns: viewColumns(['x', 'integer']) }),
    view('dep', { definition: 'SELECT 2', dependsOn: [viewDep('view', 'base')] }),
  ]);

  const steps = plan(baseline, target).steps;
  assert.deepStrictEqual(viewStepNames(steps, 'drop-view'), ['dep', 'base']);
  assert.deepStrictEqual(viewStepNames(steps, 'create-view'), ['base', 'dep']);
  assert.deepStrictEqual(viewStepNames(steps, 'replace-view'), []);
});

test('a relation dependency never blocks or refuses a view recreation', () => {
  const baseline = viewModel([
    view('base', { columns: viewColumns(['a', 'integer']) }),
    view('dep', { dependsOn: [viewDep('relation', 'base')] }),
  ]);
  const target = viewModel([
    view('base', { columns: viewColumns(['x', 'integer']) }),
    view('dep', { dependsOn: [viewDep('relation', 'base')] }),
  ]);

  assert.deepStrictEqual(viewStepNames(plan(baseline, target).steps, 'drop-view'), ['base']);
});

test('a cycle among scheduled drop views is refused with every member named', () => {
  const baseline = viewModel([
    view('a', { dependsOn: [viewDep('view', 'b')] }),
    view('b', { dependsOn: [viewDep('view', 'a')] }),
  ]);

  assert.throws(() => plan(baseline, viewModel([])), {
    name: 'ViewDependencyError',
    message: 'view dependency cycle among views public.a, public.b',
  });
});

test('a cycle among unscheduled views does not refuse an unrelated plan', () => {
  const cyclic = [
    view('a', { dependsOn: [viewDep('view', 'b')] }),
    view('b', { dependsOn: [viewDep('view', 'a')] }),
  ];
  const baseline = viewModel(cyclic);
  const target = viewModel(cyclic, table('t', { columns: [column('id', { type: 'integer' })] }));

  assert.deepStrictEqual(
    plan(baseline, target).steps.map((step) => step.kind),
    ['create-table'],
  );
});

test('a scheduled view depending on an unmodeled view is refused', () => {
  const baseline = viewModel([view('a', { dependsOn: [viewDep('view', 'missing')] })]);

  assert.throws(() => plan(baseline, viewModel([])), {
    name: 'ViewDependencyError',
    message: 'view dependency: view public.a depends on unmodeled view public.missing',
  });
});

test('an unmodeled relation dependency never refuses', () => {
  const baseline = viewModel([view('a', { dependsOn: [viewDep('relation', 'missing')] })]);

  assert.deepStrictEqual(viewStepNames(plan(baseline, viewModel([])).steps, 'drop-view'), ['a']);
});

test('an unmodeled view dependency in the target is refused at create time', () => {
  const target = viewModel([view('a', { dependsOn: [viewDep('view', 'missing')] })]);

  assert.throws(() => plan(viewModel([]), target), {
    name: 'ViewDependencyError',
    message: 'view dependency: view public.a depends on unmodeled view public.missing',
  });
});

test('an unmodeled view dependency outside the scheduled set does not refuse', () => {
  const views = [view('a', { dependsOn: [viewDep('view', 'missing')] }), view('b')];
  const baseline = viewModel(views);
  const target = viewModel(views);

  assert.deepStrictEqual(plan(baseline, target).steps, []);
});

test('a policy referencing a dropped column drops before the column in one group', () => {
  const baseline = model(
    table('t', {
      columns: [column('id'), column('legacy')],
      policies: [policy('p', { using: 'legacy > 0' })],
    }),
  );
  const target = model(table('t', { columns: [column('id')] }));

  const result = plan(baseline, target);
  assert.deepStrictEqual(
    result.steps.map((step) => step.kind),
    ['drop-policy', 'drop-column'],
  );
  const group = result.groups.find((candidate) => candidate.start === 0);
  assert.deepStrictEqual(group, { start: 0, end: 2, transactional: true });
});

test('a policy referencing an added column is planned after table work and before comments', () => {
  const baseline = model(
    table('t', {
      columns: [column('id')],
      policies: [policy('p', { using: 'id > 0' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id'), column('fresh')],
      policies: [policy('p', { using: 'fresh > 0' })],
      comment: 'asserted last',
    }),
  );

  const { steps } = plan(baseline, target);
  const kinds = steps.map((step) => step.kind);
  const addColumn = kinds.indexOf('add-column');
  const alter = kinds.indexOf('alter-policy');
  const comment = kinds.indexOf('comment');
  assert.ok(addColumn !== -1 && alter !== -1 && comment !== -1, kinds.join(', '));
  assert.equal(alter, addColumn + 1, 'the referenced column exists before the in-place alter');
  assert.ok(alter < comment, 'comments stay terminal');
});

test('a policy referencing both directions records the first refusal in plan order', () => {
  const conflict = (name: string): Table =>
    table(name, {
      columns: [column('id'), column('legacy')],
      policies: [policy('p', { using: 'id > 0 OR legacy > 0' })],
    });
  const baseline = model(conflict('a'), conflict('b'));
  const target = model(
    table('a', {
      columns: [column('id'), column('fresh')],
      policies: [policy('p', { using: 'fresh > 0 OR legacy > 0' })],
    }),
    table('b', {
      columns: [column('id'), column('fresh')],
      policies: [policy('p', { using: 'fresh > 0 OR legacy > 0' })],
    }),
  );

  assert.deepStrictEqual(plan(baseline, target).policyRefusal, {
    table: identity('a'),
    policy: 'p',
    addedIdentity: 'fresh',
    removedIdentity: 'legacy',
  });
});

test('a policy drop and its replacement share a group beside a concurrent index', () => {
  const baseline = model(
    table('t', {
      columns: [column('id')],
      policies: [policy('p', { using: 'id > 0' })],
      indexes: [index(['id'], { name: 't_old_idx' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id')],
      policies: [policy('p', { using: 'id > 1' })],
      indexes: [index(['id'], { name: 't_new_idx', concurrently: true })],
    }),
  );

  const result = plan(baseline, target);
  const kinds = result.steps.map((step) => step.kind);
  assert.deepStrictEqual(
    kinds,
    ['alter-policy', 'drop-index', 'create-index-concurrently'],
    'the in-place alter takes the old drop slot and no create half remains',
  );
  const alter = result.steps.find((step) => step.kind === 'alter-policy');
  assert.deepStrictEqual(alter, {
    kind: 'alter-policy',
    table: identity('t'),
    before: policy('p', { using: 'id > 0' }),
    after: policy('p', { using: 'id > 1' }),
  });
  const alterIndex = kinds.indexOf('alter-policy');
  const group = result.groups.find(
    (candidate) => alterIndex >= candidate.start && alterIndex < candidate.end,
  );
  assert.deepStrictEqual(group, { start: 0, end: 2, transactional: true });
  assert.deepStrictEqual(result.groups[1], {
    start: 2,
    end: 3,
    transactional: false,
  });
});

test('an in-place policy change emits one alter step in the drops slot and shares the policy group', () => {
  const before = policy('p', { using: 'id > 0' });
  const after = policy('p', { using: 'id > 1' });
  const baseline = model(table('t', { columns: [column('id')], policies: [before] }));
  const target = model(
    table('t', {
      columns: [column('id')],
      policies: [after],
      rowLevelSecurity: { enabled: true, forced: false },
    }),
  );
  // The RLS bit flips so the alter provably rides in the same early phase as policy work.
  const baselineWithRls = model(
    table('t', {
      columns: [column('id')],
      policies: [before],
      rowLevelSecurity: { enabled: false, forced: false },
    }),
  );

  const result = plan(baselineWithRls, target);
  assert.deepStrictEqual(result.steps, [
    { kind: 'alter-policy', table: identity('t'), before, after },
    {
      kind: 'alter-row-level-security',
      table: identity('t'),
      field: 'enabled',
      value: true,
    },
  ]);
  assert.deepStrictEqual(result.groups, [{ start: 0, end: 2, transactional: true }]);
  assert.deepStrictEqual(
    plan(baseline, model(table('t', { columns: [column('id')], policies: [after] }))).steps,
    [{ kind: 'alter-policy', table: identity('t'), before, after }],
    'without an RLS flip the alter stands alone',
  );
});

test('in-place alters take the drops slot in name order beside an unchanged drop/create pair', () => {
  const firstBefore = policy('a', { using: 'id > 0' });
  const doomed = policy('b', { using: 'id >= 0' });
  const lastBefore = policy('c', { using: 'id < 100' });
  const baseline = model(
    table('t', {
      columns: [column('id')],
      policies: [lastBefore, doomed, firstBefore],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id')],
      policies: [
        policy('a', { using: 'id > 1' }),
        policy('c', { using: 'id < 50' }),
        policy('b', { command: 'select', using: 'id >= 0' }),
      ],
    }),
  );

  assert.deepStrictEqual(
    plan(baseline, target).steps.map((step) => step.kind),
    ['alter-policy', 'drop-policy', 'alter-policy', 'create-policy'],
  );
});

test('an in-place alter still obeys the conservative expression phase refusal', () => {
  const baseline = model(
    table('t', {
      columns: [column('id'), column('legacy')],
      policies: [policy('p', { roles: ['reader'], using: 'legacy > 0' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id'), column('fresh')],
      policies: [policy('p', { roles: ['writer'], using: 'fresh > 0 OR legacy > 0' })],
    }),
  );

  assert.deepStrictEqual(plan(baseline, target).policyRefusal, {
    table: identity('t'),
    policy: 'p',
    addedIdentity: 'fresh',
    removedIdentity: 'legacy',
  });
});

test('an added table synthesizes policy creates and row-level-security bits', () => {
  const first = policy('a', { using: 'id > 0' });
  const second = policy('b', { command: 'select', roles: ['reader'] });
  const target = model(
    table('fresh', {
      columns: [column('id')],
      policies: [second, first],
      rowLevelSecurity: { enabled: true, forced: true },
    }),
  );

  const { steps } = plan(model(), target);
  assert.deepStrictEqual(
    steps.filter((step) => step.kind === 'create-policy'),
    [
      { kind: 'create-policy', table: identity('fresh'), policy: first },
      { kind: 'create-policy', table: identity('fresh'), policy: second },
    ],
  );
  assert.deepStrictEqual(
    steps.filter((step) => step.kind === 'alter-row-level-security'),
    [
      { kind: 'alter-row-level-security', table: identity('fresh'), field: 'enabled', value: true },
      { kind: 'alter-row-level-security', table: identity('fresh'), field: 'forced', value: true },
    ],
  );
  const kinds = steps.map((step) => step.kind);
  assert.ok(kinds.indexOf('create-table') < kinds.indexOf('create-policy'));
});

test('policy and row-level-security steps are suppressed for a removed table', () => {
  const baseline = model(
    table('gone', {
      columns: [column('id')],
      policies: [policy('p', { using: 'id > 0' })],
      rowLevelSecurity: { enabled: true, forced: true },
    }),
  );

  const { steps } = plan(baseline, model());
  assert.deepStrictEqual(steps, [{ kind: 'drop-table', table: identity('gone') }]);
});

test('a partitioning change becomes an alter-partitioning step after persistence', () => {
  const baseline = model(
    table('t', { partition: { strategy: 'range', key: ['id'] }, persistence: 'unlogged' }),
  );
  const target = model(
    table('t', { partition: { strategy: 'hash', key: ['id'] }, persistence: 'unlogged' }),
  );
  const { steps } = plan(baseline, target);
  assert.deepStrictEqual(steps, [
    {
      kind: 'alter-partitioning',
      table: identity('t'),
      partition: { strategy: 'hash', key: ['id'] },
    },
  ]);

  // Adding a strategy to a plain table keeps the same one step in the same transactional group;
  // the renderer refuses it because PostgreSQL has no ALTER TABLE ... PARTITION BY form.
  const plain = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const partitioned = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      partition: { strategy: 'range', key: ['id'] },
    }),
  );
  const added = plan(plain, partitioned);
  assert.deepStrictEqual(added.steps, [
    {
      kind: 'alter-partitioning',
      table: identity('t'),
      partition: { strategy: 'range', key: ['id'] },
    },
  ]);
  assert.equal(added.groups.length, 1);
  assert.equal(added.groups[0]?.transactional, true);
});

test('an added child carries its bound in an attach-partition step', () => {
  const parent = table('parent', { partition: { strategy: 'range', key: ['id'] } });
  const child = table('child', {
    partitionOf: {
      parent: identity('parent'),
      bound: { kind: 'list', values: [{ kind: 'literal', text: '1' }] },
    },
  });
  const { steps } = plan(model(parent), model(parent, child));
  assert.deepStrictEqual(
    steps.find((step) => step.kind === 'attach-partition'),
    {
      kind: 'attach-partition',
      table: identity('child'),
      parent: identity('parent'),
      bound: { kind: 'list', values: [{ kind: 'literal', text: '1' }] },
    },
  );
  const created = steps.find((step) => step.kind === 'create-table' && step.table.name === 'child');
  assert.ok(created !== undefined && created.kind === 'create-table');
  assert.deepStrictEqual(created.table.partitionOf, child.partitionOf);
});

test('detach modes control transaction grouping: plain joins, concurrently and finalize stand alone', () => {
  const attached = table('child', {
    partitionOf: { parent: identity('parent'), bound: { kind: 'default' } },
  });
  const modes = [
    { mode: 'plain' as const, target: table('child') },
    {
      mode: 'concurrently' as const,
      target: table('child', {
        partitionDetach: { parent: identity('parent'), mode: 'concurrently' },
      }),
    },
    {
      mode: 'finalize' as const,
      target: table('child', {
        partitionDetach: { parent: identity('parent'), mode: 'finalize' },
      }),
    },
  ];
  for (const { mode, target } of modes) {
    const result = plan(model(attached), model(target));
    const index = result.steps.findIndex((step) => step.kind === 'detach-partition');
    assert.notEqual(index, -1, `${mode}: a detach step is emitted`);
    assert.deepStrictEqual(result.steps[index], {
      kind: 'detach-partition',
      table: identity('child'),
      parent: identity('parent'),
      mode,
    });
    const group = result.groups.find(
      (candidate) => index >= candidate.start && index < candidate.end,
    );
    assert.ok(group !== undefined, `${mode}: a group owns the step`);
    assert.equal(
      group.transactional,
      mode === 'plain',
      `${mode}: the mode decides the transaction grouping`,
    );
    assert.equal(group.end - group.start, 1, `${mode}: a standalone group holds only the step`);
  }
});

test('a refused form on an unchanged table carries its marker on the refusal step', () => {
  const marker = {
    form: 'inherits' as const,
    detail: 'INHERITS is not modeled',
    position: { offset: 9, line: 2, column: 5 },
  };
  const unchanged = table('t', { unsupportedForms: [marker] });
  const { steps, groups } = plan(model(unchanged), model(unchanged));
  assert.deepStrictEqual(steps, [
    { kind: 'refuse-unsupported-form', identity: identity('t'), ...marker },
  ]);
  assert.deepStrictEqual(groups, [{ start: 0, end: 1, transactional: true }]);
});

test('a refusal step identity keeps the table spelling bare and tags the programmable families', () => {
  const marker = {
    form: 'inherits' as const,
    detail: 'INHERITS is not modeled',
    position: { offset: 9, line: 2, column: 5 },
  };
  const targets: UnsupportedFormTarget[] = [
    identity('t'),
    { kind: 'routine', routine: { schema: 'app', name: 'calculate' } },
    { kind: 'trigger', trigger: { table: identity('t'), name: 'audit' } },
    { kind: 'rule', rule: { table: identity('t'), name: 'rewrite' } },
  ];
  const steps: Extract<Step, { kind: 'refuse-unsupported-form' }>[] = targets.map((target) => ({
    kind: 'refuse-unsupported-form',
    identity: target,
    ...marker,
  }));
  assert.deepStrictEqual(
    steps.map((step) => step.identity),
    targets,
  );
  assert.deepStrictEqual(steps[0]?.identity, { schema: 'public', name: 't' });
});
