import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diff } from './index.ts';
import type { Change, TableChange } from './diff.ts';
import type { Identity } from './identity.ts';
import type {
  CheckConstraint,
  Column,
  ColumnAttributes,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  Index,
  Model,
  Policy,
  PrimaryKey,
  RowLevelSecurity,
  Routine,
  Rule,
  Sequence,
  SequenceIdentity,
  SequenceOwner,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  View,
  ViewOutputColumn,
} from './model.ts';

/**
 * Tests for the model diff: identity, no rename detection, text compared exactly as stored,
 * and the deterministic emission order. Builders keep the fixtures small; expected values are
 * complete objects, asserted with `deepStrictEqual`.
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

/** An exclusion constraint on `elements`: unnamed and gist unless overridden. */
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

/** A sequence named `name`: bigint ascending defaults unless overridden. */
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
  maxValue: '9223372036854775807',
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

/** An identity descriptor: `GENERATED ALWAYS` ascending bigint defaults unless overridden. */
const columnIdentity = (fields: Partial<Identity> = {}): Identity => ({
  generated: 'always',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  start: '1',
  cache: '1',
  cycle: false,
  ...fields,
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
const extensionModel = (extensions: readonly Extension[]): Model => ({
  tables: [],
  sequences: [],
  views: [],
  extensions,
});

/** Freezes `value` and every object and array nested inside it. */
const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
};

/** A shallowly mutable view of `T`, for exercising copy independence in tests. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Asserts that a table payload shares no object or array with its source table. */
const assertCopiedTable = (copy: Table, source: Table): void => {
  assert.notEqual(copy, source);
  assert.notEqual(copy.columns, source.columns);
  copy.columns.forEach((column, index) => assert.notEqual(column, source.columns[index]));
  if (source.primaryKey !== undefined) {
    assert.notEqual(copy.primaryKey, source.primaryKey);
    assert.notEqual(copy.primaryKey?.columns, source.primaryKey.columns);
  }
  assert.notEqual(copy.foreignKeys, source.foreignKeys);
  copy.foreignKeys.forEach((foreignKey, index) => {
    const sourceForeignKey = source.foreignKeys[index];
    assert.notEqual(foreignKey, sourceForeignKey);
    assert.notEqual(foreignKey.columns, sourceForeignKey?.columns);
    assert.notEqual(foreignKey.referencedTable, sourceForeignKey?.referencedTable);
    assert.notEqual(foreignKey.referencedColumns, sourceForeignKey?.referencedColumns);
  });
  assert.notEqual(copy.uniqueConstraints, source.uniqueConstraints);
  copy.uniqueConstraints.forEach((unique, index) => {
    const sourceConstraint = source.uniqueConstraints[index];
    assert.notEqual(unique, sourceConstraint);
    assert.notEqual(unique.columns, sourceConstraint?.columns);
  });
  assert.notEqual(copy.checkConstraints, source.checkConstraints);
  copy.checkConstraints.forEach((check, index) => {
    assert.notEqual(check, source.checkConstraints[index]);
  });
  assert.notEqual(copy.indexes, source.indexes);
  copy.indexes.forEach((entry, index) => {
    const sourceIndex = source.indexes[index];
    assert.notEqual(entry, sourceIndex);
    assert.notEqual(entry.columns, sourceIndex?.columns);
  });
};

/** Asserts that diffing `baseline` with `target` yields exactly `expected`. */
const assertDiff = (baseline: Model, target: Model, expected: readonly Change[]) =>
  assert.deepStrictEqual(diff(baseline, target), expected);

test('identical models produce no changes', () => {
  const users = () =>
    table('users', {
      columns: [column('id', { type: 'bigint', notNull: true }), column('email')],
      primaryKey: { name: 'users_pkey', columns: ['id'] },
      foreignKeys: [foreignKey(['email'], identity('profiles'), { referencedColumns: ['email'] })],
    });

  assertDiff(model(users()), model(users()), []);
});

test('tables in different insertion orders compare as identical', () => {
  const baseline = model(
    table('a', { columns: [column('id')] }),
    table('b', { columns: [column('id')] }),
  );
  const target = model(
    table('b', { columns: [column('id')] }),
    table('a', { columns: [column('id')] }),
  );

  assertDiff(baseline, target, []);
});

test('an empty baseline adds every target table in identity order', () => {
  const orders = table('orders', { schema: 'app' });
  const accounts = table('accounts', { columns: [column('id')] });
  const users = table('users');
  const target = model(users, orders, accounts);

  assertDiff(model(), target, [
    { kind: 'table-added', table: orders },
    { kind: 'table-added', table: accounts },
    { kind: 'table-added', table: users },
  ]);
});

test('an empty target removes every baseline table in identity order', () => {
  const orders = table('orders', { schema: 'app' });
  const accounts = table('accounts', { columns: [column('id')] });
  const users = table('users');
  const baseline = model(users, orders, accounts);

  assertDiff(baseline, model(), [
    { kind: 'table-removed', table: orders },
    { kind: 'table-removed', table: accounts },
    { kind: 'table-removed', table: users },
  ]);
});

test('a changed table nests its column changes', () => {
  const baseline = model(
    table('users', { columns: [column('id', { type: 'bigint', notNull: true })] }),
  );
  const target = model(
    table('users', {
      columns: [column('id', { type: 'bigint', notNull: true }), column('email')],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('users'),
      changes: [{ kind: 'column-added', column: column('email') }],
    },
  ]);
});

test('an unchanged table between changes produces no entry', () => {
  const unchanged = table('b', { columns: [column('id')] });
  const baseline = model(table('a', { columns: [column('id')] }), unchanged);
  const target = model(
    table('a', { columns: [column('id', { notNull: true })] }),
    unchanged,
    table('c'),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('a'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'notNull', before: false, after: true }],
        },
      ],
    },
    { kind: 'table-added', table: table('c') },
  ]);
});

test('a column type change reports the type field', () => {
  const baseline = model(table('t', { columns: [column('c', { type: 'text' })] }));
  const target = model(table('t', { columns: [column('c', { type: 'bigint' })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'type', before: 'text', after: 'bigint' }],
          attributes: { type: 'bigint' },
        },
      ],
    },
  ]);
});

test('a column notNull change reports the notNull field', () => {
  const baseline = model(table('t', { columns: [column('c')] }));
  const target = model(table('t', { columns: [column('c', { notNull: true })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'notNull', before: false, after: true }],
        },
      ],
    },
  ]);
});

test('a default added reports only the target side', () => {
  const baseline = model(table('t', { columns: [column('c')] }));
  const target = model(table('t', { columns: [column('c', { default: 'now()' })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-changed', name: 'c', fields: [{ field: 'default', after: 'now()' }] },
      ],
    },
  ]);
});

test('a default removed reports only the baseline side', () => {
  const baseline = model(table('t', { columns: [column('c', { default: 'now()' })] }));
  const target = model(table('t', { columns: [column('c')] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-changed', name: 'c', fields: [{ field: 'default', before: 'now()' }] },
      ],
    },
  ]);
});

test('a column change reports type, notNull, then default', () => {
  const baseline = model(table('t', { columns: [column('c', { type: 'text', default: '0' })] }));
  const target = model(table('t', { columns: [column('c', { type: 'bigint', notNull: true })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'text', after: 'bigint' },
            { field: 'notNull', before: false, after: true },
            { field: 'default', before: '0' },
          ],
          attributes: { type: 'bigint' },
        },
      ],
    },
  ]);
});

test('a column notNullName rename reports the name field alone', () => {
  const baseline = model(
    table('t', { columns: [column('c', { notNull: true, notNullName: 'c_nn' })] }),
  );
  const target = model(
    table('t', { columns: [column('c', { notNull: true, notNullName: 'c_nn2' })] }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'notNullName', before: 'c_nn', after: 'c_nn2' }],
        },
      ],
    },
  ]);
  assertDiff(target, baseline, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'notNullName', before: 'c_nn2', after: 'c_nn' }],
        },
      ],
    },
  ]);
});

test('a notNullName added or removed reports only the stated side', () => {
  const unnamed = model(table('t', { columns: [column('c', { notNull: true })] }));
  const named = model(
    table('t', { columns: [column('c', { notNull: true, notNullName: 'c_nn' })] }),
  );

  assertDiff(unnamed, named, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-changed', name: 'c', fields: [{ field: 'notNullName', after: 'c_nn' }] },
      ],
    },
  ]);
  assertDiff(named, unnamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-changed', name: 'c', fields: [{ field: 'notNullName', before: 'c_nn' }] },
      ],
    },
  ]);
});

test('a column change reports type, notNull, notNullName, then default', () => {
  const baseline = model(table('t', { columns: [column('c', { type: 'text', default: '0' })] }));
  const target = model(
    table('t', {
      columns: [column('c', { type: 'bigint', notNull: true, notNullName: 'c_nn', default: '1' })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'text', after: 'bigint' },
            { field: 'notNull', before: false, after: true },
            { field: 'notNullName', after: 'c_nn' },
            { field: 'default', before: '0', after: '1' },
          ],
          attributes: { type: 'bigint' },
        },
      ],
    },
  ]);
});

test('a column change reports collation, storage, then compression after default', () => {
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
          type: 'character varying(12)',
          notNull: true,
          notNullName: 'c_nn',
          default: '1',
          collation: 'pg_catalog."en_US"',
          storage: 'main',
          compression: 'pglz',
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'text', after: 'character varying(12)' },
            { field: 'notNull', before: false, after: true },
            { field: 'notNullName', after: 'c_nn' },
            { field: 'default', before: '0', after: '1' },
            { field: 'collation', before: 'pg_catalog."C"', after: 'pg_catalog."en_US"' },
            { field: 'storage', before: 'extended', after: 'main' },
            { field: 'compression', before: 'lz4', after: 'pglz' },
          ],
          attributes: {
            type: 'character varying(12)',
            collation: 'pg_catalog."en_US"',
            storage: 'main',
            compression: 'pglz',
          },
        },
      ],
    },
  ]);
  assertDiff(target, baseline, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'character varying(12)', after: 'text' },
            { field: 'notNull', before: true, after: false },
            { field: 'notNullName', before: 'c_nn' },
            { field: 'default', before: '1', after: '0' },
            { field: 'collation', before: 'pg_catalog."en_US"', after: 'pg_catalog."C"' },
            { field: 'storage', before: 'main', after: 'extended' },
            { field: 'compression', before: 'pglz', after: 'lz4' },
          ],
          attributes: {
            type: 'text',
            collation: 'pg_catalog."C"',
            storage: 'extended',
            compression: 'lz4',
          },
        },
      ],
    },
  ]);
});

test('a statistics-target-only change reports the target after compression and carries it', () => {
  const baseline = model(table('t', { columns: [column('c', { statisticsTarget: 100 })] }));
  const target = model(table('t', { columns: [column('c', { statisticsTarget: 500 })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'statisticsTarget', before: 100, after: 500 }],
          attributes: { type: 'text', statisticsTarget: 500 },
        },
      ],
    },
  ]);
});

test('a statistics-target reset to absent is representable and carries no target', () => {
  const baseline = model(table('t', { columns: [column('c', { statisticsTarget: 500 })] }));
  const target = model(table('t', { columns: [column('c')] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'statisticsTarget', before: 500 }],
          attributes: { type: 'text' },
        },
      ],
    },
  ]);
  const change = diff(baseline, target)[0];
  if (change?.kind !== 'table-changed') assert.fail('expected a table-changed');
  const columnChange = change.changes[0];
  if (columnChange?.kind !== 'column-changed') assert.fail('expected a column-changed');
  const field = columnChange.fields[0] as { after?: number };
  assert.equal(field.after, undefined);
});

test('an added statistics target of 0 is reported with before undefined, not treated as absent', () => {
  const baseline = model(table('t', { columns: [column('c')] }));
  const target = model(table('t', { columns: [column('c', { statisticsTarget: 0 })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'statisticsTarget', after: 0 }],
          attributes: { type: 'text', statisticsTarget: 0 },
        },
      ],
    },
  ]);
});

test('a statistics target follows compression in the fixed column field order', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('c', {
          type: 'text',
          default: '0',
          collation: 'pg_catalog."C"',
          storage: 'extended',
          compression: 'lz4',
          notNullName: 'c_nn',
          notNull: true,
          statisticsTarget: 100,
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('c', {
          type: 'bigint',
          notNull: false,
          default: '1',
          collation: 'pg_catalog."en_US"',
          storage: 'main',
          compression: 'pglz',
          statisticsTarget: 200,
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'text', after: 'bigint' },
            { field: 'notNull', before: true, after: false },
            { field: 'notNullName', before: 'c_nn' },
            { field: 'default', before: '0', after: '1' },
            { field: 'collation', before: 'pg_catalog."C"', after: 'pg_catalog."en_US"' },
            { field: 'storage', before: 'extended', after: 'main' },
            { field: 'compression', before: 'lz4', after: 'pglz' },
            { field: 'statisticsTarget', before: 100, after: 200 },
          ],
          attributes: {
            type: 'bigint',
            collation: 'pg_catalog."en_US"',
            storage: 'main',
            compression: 'pglz',
            statisticsTarget: 200,
          },
        },
      ],
    },
  ]);
});

test('a type and statistics-target change carries both in the attributes carrier', () => {
  const baseline = model(table('t', { columns: [column('c', { statisticsTarget: 100 })] }));
  const target = model(
    table('t', { columns: [column('c', { type: 'bigint', statisticsTarget: 900 })] }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'text', after: 'bigint' },
            { field: 'statisticsTarget', before: 100, after: 900 },
          ],
          attributes: { type: 'bigint', statisticsTarget: 900 },
        },
      ],
    },
  ]);
});

test('a notNull-only or default-only column change carries no attributes', () => {
  const base = column('c', {
    collation: 'pg_catalog."C"',
    storage: 'external',
    compression: 'lz4',
  });
  const baseline = model(table('t', { columns: [base] }));

  const qualified = model(
    table('t', {
      columns: [
        column('c', {
          notNull: true,
          collation: 'pg_catalog."C"',
          storage: 'external',
          compression: 'lz4',
        }),
      ],
    }),
  );
  assertDiff(baseline, qualified, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'notNull', before: false, after: true }],
        },
      ],
    },
  ]);

  const defaulted = model(
    table('t', {
      columns: [
        column('c', {
          default: 'now()',
          collation: 'pg_catalog."C"',
          storage: 'external',
          compression: 'lz4',
        }),
      ],
    }),
  );
  assertDiff(baseline, defaulted, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'default', after: 'now()' }],
        },
      ],
    },
  ]);
});

test('a type change alone carries the unchanged explicit attributes', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('c', {
          type: 'text',
          collation: 'pg_catalog."C"',
          storage: 'external',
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
          collation: 'pg_catalog."C"',
          storage: 'external',
          compression: 'lz4',
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'type', before: 'text', after: 'bigint' }],
          attributes: {
            type: 'bigint',
            collation: 'pg_catalog."C"',
            storage: 'external',
            compression: 'lz4',
          },
        },
      ],
    },
  ]);
});

test('an attribute-only change reports the field and the target attributes', () => {
  const plain = model(table('t', { columns: [column('c')] }));

  const stored = model(table('t', { columns: [column('c', { storage: 'extended' })] }));
  assertDiff(plain, stored, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'storage', after: 'extended' }],
          attributes: { type: 'text', storage: 'extended' },
        },
      ],
    },
  ]);
  assertDiff(stored, plain, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'storage', before: 'extended' }],
          attributes: { type: 'text' },
        },
      ],
    },
  ]);

  const compressed = model(table('t', { columns: [column('c', { compression: 'lz4' })] }));
  assertDiff(plain, compressed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'compression', after: 'lz4' }],
          attributes: { type: 'text', compression: 'lz4' },
        },
      ],
    },
  ]);
  assertDiff(compressed, plain, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'compression', before: 'lz4' }],
          attributes: { type: 'text' },
        },
      ],
    },
  ]);

  const collated = model(table('t', { columns: [column('c', { collation: 'pg_catalog."C"' })] }));
  assertDiff(plain, collated, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'collation', after: 'pg_catalog."C"' }],
          attributes: { type: 'text', collation: 'pg_catalog."C"' },
        },
      ],
    },
  ]);
  assertDiff(collated, plain, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'collation', before: 'pg_catalog."C"' }],
          attributes: { type: 'text' },
        },
      ],
    },
  ]);
});

test('a persistence flip reports the persistence-changed member', () => {
  const logged = table('t', { columns: [column('c')] });
  const unlogged = table('t', { columns: [column('c')], persistence: 'unlogged' });

  assertDiff(model(logged), model(unlogged), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'persistence-changed', after: 'unlogged' }],
    },
  ]);
  assertDiff(model(unlogged), model(logged), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'persistence-changed', before: 'unlogged' }],
    },
  ]);
  assertDiff(model(unlogged), model(unlogged), []);
});

test('a persistence change follows the column and index members', () => {
  const before = table('t', {
    columns: [column('c', { type: 'text' })],
    indexes: [index(['c'], { name: 't_c_idx' })],
  });
  const after = table('t', {
    columns: [column('c', { type: 'bigint' })],
    persistence: 'unlogged',
    indexes: [index(['c'], { name: 't_c_idx2' })],
  });

  assertDiff(model(before), model(after), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [{ field: 'type', before: 'text', after: 'bigint' }],
          attributes: { type: 'bigint' },
        },
        { kind: 'index-removed', index: index(['c'], { name: 't_c_idx' }) },
        { kind: 'index-added', index: index(['c'], { name: 't_c_idx2' }) },
        { kind: 'persistence-changed', after: 'unlogged' },
      ],
    },
  ]);
});

test('a nullable column gaining a named not-null fact reports both fields', () => {
  const baseline = model(table('t', { columns: [column('c')] }));
  const target = model(
    table('t', { columns: [column('c', { notNull: true, notNullName: 'c_nn' })] }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'notNull', before: false, after: true },
            { field: 'notNullName', after: 'c_nn' },
          ],
        },
      ],
    },
  ]);
  assertDiff(target, baseline, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'notNull', before: true, after: false },
            { field: 'notNullName', before: 'c_nn' },
          ],
        },
      ],
    },
  ]);
});

test('type and default text compare exactly as stored', () => {
  const baseline = model(
    table('t', { columns: [column('c', { type: 'numeric(12, 2)', default: 'now()' })] }),
  );
  const target = model(
    table('t', { columns: [column('c', { type: 'numeric(12,2)', default: ' now() ' })] }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'c',
          fields: [
            { field: 'type', before: 'numeric(12, 2)', after: 'numeric(12,2)' },
            { field: 'default', before: 'now()', after: ' now() ' },
          ],
          attributes: { type: 'numeric(12,2)' },
        },
      ],
    },
  ]);
});

test('an identity added or removed reports the whole descriptor', () => {
  const descriptor = columnIdentity({ generated: 'by default', cache: '4' });
  const plain = model(table('t', { columns: [column('id', { type: 'integer', notNull: true })] }));
  const identified = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: descriptor })],
    }),
  );

  assertDiff(plain, identified, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [],
          identity: { kind: 'added', identity: descriptor },
        },
      ],
    },
  ]);
  assertDiff(identified, plain, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [],
          identity: { kind: 'removed', identity: descriptor },
        },
      ],
    },
  ]);
});

test('a nullable column gaining identity reports the notNull change and the addition', () => {
  const descriptor = columnIdentity();
  const baseline = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: descriptor })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'notNull', before: false, after: true }],
          identity: { kind: 'added', identity: descriptor },
        },
      ],
    },
  ]);
});

test('an identity addition to a nullable-only pair reports no notNull change', () => {
  const descriptor = columnIdentity();
  const baseline = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const target = model(
    table('t', { columns: [column('id', { type: 'integer', identity: descriptor })] }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [],
          identity: { kind: 'added', identity: descriptor },
        },
      ],
    },
  ]);
});

test('a changed identity reports its options in the fixed order', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'bigint', notNull: true, identity: columnIdentity() })],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'bigint',
          notNull: true,
          identity: columnIdentity({
            generated: 'by default',
            increment: '3',
            minValue: '2',
            maxValue: '100',
            start: '7',
            cache: '4',
            cycle: true,
          }),
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [],
          identity: {
            kind: 'changed',
            fields: [
              { field: 'generated', before: 'always', after: 'by default' },
              { field: 'increment', before: '1', after: '3' },
              { field: 'minValue', before: '1', after: '2' },
              { field: 'maxValue', before: '9223372036854775807', after: '100' },
              { field: 'start', before: '1', after: '7' },
              { field: 'cache', before: '1', after: '4' },
              { field: 'cycle', before: false, after: true },
            ],
          },
        },
      ],
    },
  ]);
});

test('a generated mode change in either direction is an ordinary field change', () => {
  const asDefault = columnIdentity({ generated: 'by default' });

  assertDiff(
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: asDefault })],
      }),
    ),
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: columnIdentity() })],
      }),
    ),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'column-changed',
            name: 'id',
            fields: [],
            identity: {
              kind: 'changed',
              fields: [{ field: 'generated', before: 'by default', after: 'always' }],
            },
          },
        ],
      },
    ],
  );
});

test('identity sequence names compare only when both sides state one', () => {
  const named = { schema: 'public', name: 't_id_seq' } as const;
  const withName = (cache: string): Column =>
    column('id', {
      type: 'bigint',
      notNull: true,
      identity: columnIdentity({ sequenceName: { ...named }, cache }),
    });
  const unnamed = (): Column =>
    column('id', { type: 'bigint', notNull: true, identity: columnIdentity({ cache: '2' }) });

  // Two stated names that match are not a field; the options still compare.
  const sameName = model(table('t', { columns: [withName('2')] }));
  const sameNameChanged = model(table('t', { columns: [withName('4')] }));
  assertDiff(sameName, sameNameChanged, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [],
          identity: {
            kind: 'changed',
            fields: [{ field: 'cache', before: '2', after: '4' }],
          },
        },
      ],
    },
  ]);

  // A name stated on one side only is a don't-care, in either direction.
  const withoutName = model(table('t', { columns: [unnamed()] }));
  assertDiff(sameName, withoutName, []);
  assertDiff(withoutName, sameName, []);
});

test('a stated identity sequence name mismatch recreates the identity', () => {
  const baseline = columnIdentity({
    sequenceName: { schema: 'public', name: 't_id_seq' },
    cache: '2',
  });
  const target = columnIdentity({ sequenceName: { schema: 'public', name: 't_id_seq_v2' } });

  assertDiff(
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: baseline })],
      }),
    ),
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: target })],
      }),
    ),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'column-changed',
            name: 'id',
            fields: [],
            identity: { kind: 'recreated', identity: target },
          },
        ],
      },
    ],
  );
});

test('a column type change suppresses an identity bound the AS conversion moves', () => {
  // The integer maximum becomes bigint's own maximum on the conversion, which is also the
  // target's, so the identity needs no field at all.
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: columnIdentity({ maxValue: '2147483647' }),
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id', { type: 'bigint', notNull: true, identity: columnIdentity() })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'type', before: 'integer', after: 'bigint' }],
          attributes: { type: 'bigint' },
        },
      ],
    },
  ]);
});

test('a column type change restates an identity bound the AS conversion would move', () => {
  // Both sides state the integer maximum, but the conversion rewrites the baseline's to
  // bigint's, so the target's value is restated and flagged as converted.
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'integer',
          notNull: true,
          identity: columnIdentity({ maxValue: '2147483647' }),
        }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('id', {
          type: 'bigint',
          notNull: true,
          identity: columnIdentity({ maxValue: '2147483647' }),
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'type', before: 'integer', after: 'bigint' }],
          attributes: { type: 'bigint' },
          identity: {
            kind: 'changed',
            fields: [
              {
                field: 'maxValue',
                before: '9223372036854775807',
                after: '2147483647',
                converted: true,
              },
            ],
          },
        },
      ],
    },
  ]);
});

test('a column type change restates an identity minimum the AS conversion would move', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'smallint',
          notNull: true,
          identity: columnIdentity({ minValue: '-32768', maxValue: '100' }),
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
          identity: columnIdentity({ minValue: '-32768', maxValue: '100' }),
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'type', before: 'smallint', after: 'integer' }],
          attributes: { type: 'integer' },
          identity: {
            kind: 'changed',
            fields: [
              {
                field: 'minValue',
                before: '-2147483648',
                after: '-32768',
                converted: true,
              },
            ],
          },
        },
      ],
    },
  ]);
});

test('as-written integer aliases do not convert identity bounds', () => {
  // `int4` and `integer` resolve to the same identity type, so the as-written text difference
  // is a column type change only: the bound equal to the integer maximum stays as written.
  const baseline = model(
    table('t', {
      columns: [
        column('id', {
          type: 'int4',
          notNull: true,
          identity: columnIdentity({ maxValue: '2147483647' }),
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
          identity: columnIdentity({ maxValue: '2147483647' }),
        }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'type', before: 'int4', after: 'integer' }],
          attributes: { type: 'integer' },
        },
      ],
    },
  ]);
});

test('a removed column or table carries its identity away', () => {
  const descriptor = columnIdentity({ sequenceName: { schema: 'public', name: 't_id_seq' } });
  const removedColumn = column('id', { type: 'bigint', notNull: true, identity: descriptor });
  const removedTable = table('t', { columns: [removedColumn] });

  // The column removal carries the whole column, identity included, and adds nothing else.
  assertDiff(model(removedTable), model(table('t', { columns: [] })), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'column-removed', column: removedColumn }],
    },
  ]);
  assertDiff(model(removedTable), model(), [{ kind: 'table-removed', table: removedTable }]);
});

test('identity payloads are independent copies', () => {
  const descriptor = columnIdentity({ sequenceName: { schema: 'public', name: 't_id_seq' } });
  const plain = column('id', { type: 'bigint', notNull: true });
  const identified = column('id', { type: 'bigint', notNull: true, identity: descriptor });

  const added = diff(
    model(table('t', { columns: [plain] })),
    model(table('t', { columns: [identified] })),
  )[0]!;
  assert.equal(added.kind, 'table-changed');
  if (added.kind !== 'table-changed') throw new Error('expected a changed table');
  const addedField = added.changes[0];
  assert.equal(addedField?.kind, 'column-changed');
  if (addedField?.kind === 'column-changed') {
    const change = addedField.identity;
    assert.equal(change?.kind, 'added');
    if (change?.kind === 'added') {
      assert.notEqual(change.identity, descriptor);
      assert.notEqual(change.identity.sequenceName, descriptor.sequenceName);
    }
  }

  const renamed = columnIdentity({ sequenceName: { schema: 'public', name: 't_id_seq_v2' } });
  const recreated = diff(
    model(table('t', { columns: [identified] })),
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: renamed })],
      }),
    ),
  )[0]!;
  assert.equal(recreated.kind, 'table-changed');
  if (recreated.kind !== 'table-changed') throw new Error('expected a changed table');
  const recreatedField = recreated.changes[0];
  assert.equal(recreatedField?.kind, 'column-changed');
  if (recreatedField?.kind === 'column-changed') {
    const change = recreatedField.identity;
    assert.equal(change?.kind, 'recreated');
    if (change?.kind === 'recreated') {
      assert.notEqual(change.identity, renamed);
      assert.notEqual(change.identity.sequenceName, renamed.sequenceName);
    }
  }
});

test('payload columns carry their identity as an independent copy', () => {
  const sourceIdentity = () =>
    columnIdentity({ sequenceName: { schema: 'public', name: 't_id_seq' } });
  const gone = column('gone', { type: 'integer', notNull: true, identity: sourceIdentity() });
  const fresh = column('fresh', { type: 'integer', notNull: true, identity: sourceIdentity() });
  const goneTableColumn = column('id', {
    type: 'integer',
    notNull: true,
    identity: sourceIdentity(),
  });
  const freshTableColumn = column('id', {
    type: 'integer',
    notNull: true,
    identity: sourceIdentity(),
  });

  const changes = diff(
    model(table('t', { columns: [gone] }), table('v', { columns: [goneTableColumn] })),
    model(table('t', { columns: [fresh] }), table('u', { columns: [freshTableColumn] })),
  );

  const changed = changes[0];
  assert.equal(changed?.kind, 'table-changed');
  if (changed?.kind !== 'table-changed') throw new Error('expected a changed table');
  const addedTable = changes[1];
  assert.equal(addedTable?.kind, 'table-added');
  if (addedTable?.kind !== 'table-added') throw new Error('expected a table addition');
  const removedTable = changes[2];
  assert.equal(removedTable?.kind, 'table-removed');
  if (removedTable?.kind !== 'table-removed') throw new Error('expected a table removal');

  const removedColumn = changed.changes[0];
  assert.equal(removedColumn?.kind, 'column-removed');
  if (removedColumn?.kind !== 'column-removed') throw new Error('expected a column removal');
  const addedColumn = changed.changes[1];
  assert.equal(addedColumn?.kind, 'column-added');
  if (addedColumn?.kind !== 'column-added') throw new Error('expected a column addition');

  const cases: readonly (readonly [Identity, Identity])[] = [
    [removedColumn.column.identity!, gone.identity!],
    [addedColumn.column.identity!, fresh.identity!],
    [addedTable.table.columns[0]!.identity!, freshTableColumn.identity!],
    [removedTable.table.columns[0]!.identity!, goneTableColumn.identity!],
  ];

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

test('added and removed table payloads carry persistence and the new column fields', () => {
  const unlogged = table('t', {
    columns: [
      column('c', {
        type: 'bigint',
        collation: 'pg_catalog."C"',
        storage: 'main',
        compression: 'pglz',
      }),
    ],
    persistence: 'unlogged',
  });

  assertDiff(model(), model(unlogged), [{ kind: 'table-added', table: unlogged }]);
  assertDiff(model(unlogged), model(), [{ kind: 'table-removed', table: unlogged }]);
});

test('a changed column carries the attributes as an independent copy', () => {
  const targetStorage = 'main';
  const baseline = model(table('t', { columns: [column('c', { storage: 'external' })] }));
  const target = model(table('t', { columns: [column('c', { storage: targetStorage })] }));

  const changed = diff(baseline, target)[0]!;
  assert.equal(changed.kind, 'table-changed');
  if (changed.kind !== 'table-changed') throw new Error('expected a changed table');
  const columnChange = changed.changes[0];
  assert.equal(columnChange?.kind, 'column-changed');
  if (columnChange?.kind !== 'column-changed') throw new Error('expected a column change');
  const attributes = columnChange.attributes;
  assert.ok(attributes !== undefined, 'a storage change must carry the target attributes');

  (attributes as Mutable<ColumnAttributes>).storage = 'plain';
  assert.equal(target.tables[0]!.columns[0]!.storage, targetStorage);
});

test('a deep-frozen model with identities can be diffed', () => {
  const baseline = deepFreeze(
    model(
      table('t', {
        columns: [
          column('id', {
            type: 'integer',
            notNull: true,
            identity: columnIdentity({ maxValue: '2147483647' }),
          }),
        ],
      }),
    ),
  );
  const target = deepFreeze(
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: columnIdentity() })],
      }),
    ),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'column-changed',
          name: 'id',
          fields: [{ field: 'type', before: 'integer', after: 'bigint' }],
          attributes: { type: 'bigint' },
        },
      ],
    },
  ]);
});

test('a primary key added or removed reports the whole key', () => {
  const columns = [column('id')];
  const withoutKey = model(table('t', { columns }));
  const withKey = model(table('t', { columns, primaryKey: { name: 't_pkey', columns: ['id'] } }));

  assertDiff(withoutKey, withKey, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'primary-key-added', primaryKey: { name: 't_pkey', columns: ['id'] } }],
    },
  ]);
  assertDiff(withKey, withoutKey, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'primary-key-removed', primaryKey: { name: 't_pkey', columns: ['id'] } }],
    },
  ]);
});

test('a primary key column list change reports before and after', () => {
  const baseline = model(
    table('t', {
      columns: [column('a'), column('b')],
      primaryKey: { name: 't_pkey', columns: ['a'] },
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), column('b')],
      primaryKey: { name: 't_pkey', columns: ['a', 'b'] },
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['a'] },
          after: { name: 't_pkey', columns: ['a', 'b'] },
        },
      ],
    },
  ]);
});

test('a primary key column reorder is a change', () => {
  const baseline = model(
    table('t', { columns: [column('a'), column('b')], primaryKey: { columns: ['a', 'b'] } }),
  );
  const target = model(
    table('t', { columns: [column('a'), column('b')], primaryKey: { columns: ['b', 'a'] } }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { columns: ['a', 'b'] },
          after: { columns: ['b', 'a'] },
        },
      ],
    },
  ]);
});

test('a primary key name change is a change', () => {
  const unnamed = model(table('t', { columns: [column('id')], primaryKey: { columns: ['id'] } }));
  const named = model(
    table('t', { columns: [column('id')], primaryKey: { name: 't_pkey', columns: ['id'] } }),
  );
  const renamed = model(
    table('t', { columns: [column('id')], primaryKey: { name: 't_key', columns: ['id'] } }),
  );

  assertDiff(unnamed, named, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { columns: ['id'] },
          after: { name: 't_pkey', columns: ['id'] },
        },
      ],
    },
  ]);
  assertDiff(named, unnamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['id'] },
          after: { columns: ['id'] },
        },
      ],
    },
  ]);
  assertDiff(named, renamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['id'] },
          after: { name: 't_key', columns: ['id'] },
        },
      ],
    },
  ]);
});

test('a primary key deferrability change is a change', () => {
  const columns = [column('id', { notNull: true })];
  const plain = model(table('t', { columns, primaryKey: { name: 't_pkey', columns: ['id'] } }));
  const deferrable = model(
    table('t', {
      columns,
      primaryKey: { name: 't_pkey', columns: ['id'], deferrable: true },
    }),
  );
  const deferred = model(
    table('t', {
      columns,
      primaryKey: { name: 't_pkey', columns: ['id'], deferrable: true, initiallyDeferred: true },
    }),
  );

  assertDiff(plain, deferrable, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['id'] },
          after: { name: 't_pkey', columns: ['id'], deferrable: true },
        },
      ],
    },
  ]);
  assertDiff(deferrable, deferred, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['id'], deferrable: true },
          after: { name: 't_pkey', columns: ['id'], deferrable: true, initiallyDeferred: true },
        },
      ],
    },
  ]);
  assertDiff(deferred, plain, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['id'], deferrable: true, initiallyDeferred: true },
          after: { name: 't_pkey', columns: ['id'] },
        },
      ],
    },
  ]);
});

test('equal primary key deferrability produces no change', () => {
  const columns = [column('id', { notNull: true })];
  const shape = (): Model =>
    model(
      table('t', {
        columns,
        primaryKey: { name: 't_pkey', columns: ['id'], deferrable: true, initiallyDeferred: true },
      }),
    );

  assertDiff(shape(), shape(), []);
});

test('a foreign key added or removed reports the whole constraint', () => {
  const key = foreignKey(['user_id'], identity('users'), {
    name: 't_user_id_fkey',
    referencedColumns: ['id'],
  });
  const withoutKey = model(table('t', { columns: [column('user_id')] }));
  const withKey = model(table('t', { columns: [column('user_id')], foreignKeys: [key] }));

  assertDiff(withoutKey, withKey, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'foreign-key-added', foreignKey: key }],
    },
  ]);
  assertDiff(withKey, withoutKey, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'foreign-key-removed', foreignKey: key }],
    },
  ]);
});

test('a foreign key onUpdate change reports before and after', () => {
  const parent = identity('parent');
  const baseline = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { referencedColumns: ['id'], onUpdate: 'CASCADE' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { referencedColumns: ['id'], onUpdate: 'RESTRICT' })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, { referencedColumns: ['id'], onUpdate: 'CASCADE' }),
          after: foreignKey(['a'], parent, { referencedColumns: ['id'], onUpdate: 'RESTRICT' }),
        },
      ],
    },
  ]);
});

test('a foreign key onDelete change reports before and after', () => {
  const parent = identity('parent');
  const baseline = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { referencedColumns: ['id'] })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { referencedColumns: ['id'], onDelete: 'SET NULL' })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, { referencedColumns: ['id'] }),
          after: foreignKey(['a'], parent, { referencedColumns: ['id'], onDelete: 'SET NULL' }),
        },
      ],
    },
  ]);
});

test('both sides omitting referenced columns compare equal through a primary-key change', () => {
  const parent = (primaryKey: PrimaryKey): Table =>
    table('parent', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('legacy_id', { type: 'integer', notNull: true }),
      ],
      primaryKey,
    });
  const child = (): Table =>
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], identity('parent'))],
    });

  // Both declarations omit the list, so the pair stays equal and out of the diff even though the
  // referenced key moved: the dependent-foreign-key synthesis re-points it on the new key.
  assertDiff(
    model(parent({ name: 'parent_pkey', columns: ['id'] }), child()),
    model(parent({ name: 'parent_pkey2', columns: ['legacy_id'] }), child()),
    [
      {
        kind: 'table-changed',
        table: identity('parent'),
        changes: [
          {
            kind: 'primary-key-changed',
            before: { name: 'parent_pkey', columns: ['id'] },
            after: { name: 'parent_pkey2', columns: ['legacy_id'] },
          },
        ],
      },
    ],
  );
});

test('an empty referenced-column list equals an explicit list of its own model primary key', () => {
  const parent = (): Table =>
    table('parent', {
      columns: [column('id', { type: 'integer', notNull: true })],
      primaryKey: { name: 'parent_pkey', columns: ['id'] },
    });
  const child = (referencedColumns: readonly string[]): Table =>
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], identity('parent'), { referencedColumns })],
    });

  // The declaration omits the list and a dump states the referenced table's primary key; the
  // equivalence holds in either direction.
  assertDiff(model(parent(), child([])), model(parent(), child(['id'])), []);
  assertDiff(model(parent(), child(['id'])), model(parent(), child([])), []);
});

test('the omitting side resolves against its own model primary key', () => {
  const parent = (primaryKey: PrimaryKey): Table =>
    table('parent', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('legacy_id', { type: 'integer', notNull: true }),
      ],
      primaryKey,
    });
  const child = (referencedColumns: readonly string[]): Table =>
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], identity('parent'), { referencedColumns })],
    });

  // The target omits the list and its own model's key is `id`, so the baseline's explicit `id`
  // list is equivalent; the baseline's `legacy_id` key must not decide the comparison.
  assertDiff(
    model(parent({ name: 'parent_pkey', columns: ['legacy_id'] }), child(['id'])),
    model(parent({ name: 'parent_pkey', columns: ['id'] }), child([])),
    [
      {
        kind: 'table-changed',
        table: identity('parent'),
        changes: [
          {
            kind: 'primary-key-changed',
            before: { name: 'parent_pkey', columns: ['legacy_id'] },
            after: { name: 'parent_pkey', columns: ['id'] },
          },
        ],
      },
    ],
  );
});

test('an explicit list matching only the other side primary key stays a change', () => {
  const parent = (primaryKey: PrimaryKey): Table =>
    table('parent', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('new_id', { type: 'integer', notNull: true }),
      ],
      primaryKey,
    });
  const child = (referencedColumns: readonly string[]): Table =>
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], identity('parent'), { referencedColumns })],
    });
  const baseline = model(parent({ name: 'parent_pkey', columns: ['id'] }), child([]));
  const target = model(parent({ name: 'parent_pkey2', columns: ['new_id'] }), child(['new_id']));

  // The omission means the baseline key `id`; the explicit `new_id` list is the target's own key,
  // so the pair reads changed and the plan replaces it instead of setting it aside.
  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('parent'),
      changes: [
        {
          kind: 'primary-key-changed',
          before: { name: 'parent_pkey', columns: ['id'] },
          after: { name: 'parent_pkey2', columns: ['new_id'] },
        },
      ],
    },
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], identity('parent')),
          after: foreignKey(['a'], identity('parent'), { referencedColumns: ['new_id'] }),
        },
      ],
    },
  ]);
});

test('the equivalence compares the primary key column order', () => {
  const parent = (): Table =>
    table('parent', {
      columns: [
        column('a', { type: 'integer', notNull: true }),
        column('b', { type: 'integer', notNull: true }),
      ],
      primaryKey: { name: 'parent_pkey', columns: ['a', 'b'] },
    });
  const child = (referencedColumns: readonly string[]): Table =>
    table('t', {
      columns: [column('x')],
      foreignKeys: [foreignKey(['x'], identity('parent'), { referencedColumns })],
    });

  assertDiff(model(parent(), child([])), model(parent(), child(['a', 'b'])), []);
  assertDiff(model(parent(), child([])), model(parent(), child(['b', 'a'])), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['x'], identity('parent')),
          after: foreignKey(['x'], identity('parent'), { referencedColumns: ['b', 'a'] }),
        },
      ],
    },
  ]);
});

test('an unresolved referenced-table primary key keeps an omission and a list unequal', () => {
  const shape = (parent: Table | undefined, referencedColumns: readonly string[]): Model =>
    model(
      ...(parent === undefined ? [] : [parent]),
      table('t', {
        columns: [column('a')],
        foreignKeys: [foreignKey(['a'], identity('parent'), { referencedColumns })],
      }),
    );
  const change: Change[] = [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], identity('parent')),
          after: foreignKey(['a'], identity('parent'), { referencedColumns: ['id'] }),
        },
      ],
    },
  ];

  // The referenced table is absent: the omitted list has nothing to resolve to.
  assertDiff(shape(undefined, []), shape(undefined, ['id']), change);
  // The table exists but states no primary key: the omission is still unresolved.
  const keyless = table('parent', { columns: [column('id', { type: 'integer' })] });
  assertDiff(shape(keyless, []), shape(keyless, ['id']), change);
});

test('an omission resolves against its own referenced table, not another primary key', () => {
  const parent = (name: string, keyColumn: string): Table =>
    table(name, {
      columns: [column(keyColumn, { type: 'integer', notNull: true })],
      primaryKey: { name: `${name}_pkey`, columns: [keyColumn] },
    });
  const child = (referencedColumns: readonly string[]): Table =>
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], identity('parent_a'), { referencedColumns })],
    });

  // `other` is indexed after `parent_a`, so a key that ignored the table identity would resolve
  // the omission to `other`'s primary key and read the explicit `a_id` list as a change.
  const baseline = model(parent('parent_a', 'a_id'), child([]), parent('other', 'o_id'));
  const target = model(parent('parent_a', 'a_id'), child(['a_id']), parent('other', 'o_id'));

  assertDiff(baseline, target, []);
});

test('an explicit list the omitting side does not resolve to stays a change', () => {
  const parent = (): Table =>
    table('parent', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('legacy_id', { type: 'integer', notNull: true }),
      ],
      primaryKey: { name: 'parent_pkey', columns: ['id'] },
    });
  const child = (referencedColumns: readonly string[]): Table =>
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], identity('parent'), { referencedColumns })],
    });

  // The target omits the list and its own key is `id`; the baseline's explicit `legacy_id`
  // does not match, so the pair reads changed instead of collapsing into the omission.
  assertDiff(model(parent(), child(['legacy_id'])), model(parent(), child([])), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], identity('parent'), { referencedColumns: ['legacy_id'] }),
          after: foreignKey(['a'], identity('parent')),
        },
      ],
    },
  ]);
});

test('referenced column order is part of the change', () => {
  const parent = identity('parent');
  const baseline = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { referencedColumns: ['a', 'b'] })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { referencedColumns: ['b', 'a'] })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, { referencedColumns: ['a', 'b'] }),
          after: foreignKey(['a'], parent, { referencedColumns: ['b', 'a'] }),
        },
      ],
    },
  ]);
});

test('a foreign key name change is a change', () => {
  const parent = identity('parent');
  const baseline = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { name: 't_a_fkey', referencedColumns: ['id'] })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], parent, { name: 't_b_fkey', referencedColumns: ['id'] })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, { name: 't_a_fkey', referencedColumns: ['id'] }),
          after: foreignKey(['a'], parent, { name: 't_b_fkey', referencedColumns: ['id'] }),
        },
      ],
    },
  ]);
});

test('foreign key enforcement and deferrability changes are changes', () => {
  const parent = identity('parent');
  const shape = (rest: Partial<ForeignKey> = {}): Model =>
    model(
      table('t', {
        columns: [column('a')],
        foreignKeys: [
          foreignKey(['a'], parent, { name: 't_a_fkey', referencedColumns: ['id'], ...rest }),
        ],
      }),
    );
  const plain = shape();

  assertDiff(plain, shape({ enforcement: 'not-valid' }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
          }),
          after: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
            enforcement: 'not-valid',
          }),
        },
      ],
    },
  ]);
  assertDiff(shape({ enforcement: 'not-valid' }), shape({ enforcement: 'not-enforced' }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
            enforcement: 'not-valid',
          }),
          after: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
            enforcement: 'not-enforced',
          }),
        },
      ],
    },
  ]);
  assertDiff(plain, shape({ deferrable: true }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
          }),
          after: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
            deferrable: true,
          }),
        },
      ],
    },
  ]);
  assertDiff(shape({ deferrable: true }), shape({ deferrable: true, initiallyDeferred: true }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
            deferrable: true,
          }),
          after: foreignKey(['a'], parent, {
            name: 't_a_fkey',
            referencedColumns: ['id'],
            deferrable: true,
            initiallyDeferred: true,
          }),
        },
      ],
    },
  ]);
});

test('a retargeted foreign key removes then adds', () => {
  const oldParent = identity('old_parent');
  const newParent = identity('new_parent');
  const baseline = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], oldParent, { referencedColumns: ['id'] })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a')],
      foreignKeys: [foreignKey(['a'], newParent, { referencedColumns: ['id'] })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-removed',
          foreignKey: foreignKey(['a'], oldParent, { referencedColumns: ['id'] }),
        },
        {
          kind: 'foreign-key-added',
          foreignKey: foreignKey(['a'], newParent, { referencedColumns: ['id'] }),
        },
      ],
    },
  ]);
});

test('a table rename removes then adds', () => {
  const baseline = model(table('users', { columns: [column('id')] }));
  const target = model(table('accounts', { columns: [column('id')] }));

  assertDiff(baseline, target, [
    { kind: 'table-added', table: table('accounts', { columns: [column('id')] }) },
    { kind: 'table-removed', table: table('users', { columns: [column('id')] }) },
  ]);
});

test('a column rename removes then adds', () => {
  const baseline = model(table('t', { columns: [column('id'), column('email')] }));
  const target = model(table('t', { columns: [column('id'), column('email_address')] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-removed', column: column('email') },
        { kind: 'column-added', column: column('email_address') },
      ],
    },
  ]);
});

test('the same table name in two schemas is distinct', () => {
  const app = model(table('users', { schema: 'app', columns: [column('id')] }));
  const publicUsers = model(table('users', { schema: 'public', columns: [column('id')] }));

  assertDiff(publicUsers, app, [
    { kind: 'table-added', table: table('users', { schema: 'app', columns: [column('id')] }) },
    { kind: 'table-removed', table: table('users', { schema: 'public', columns: [column('id')] }) },
  ]);

  const both = model(
    table('users', { schema: 'app', columns: [column('id'), column('name')] }),
    table('users', { schema: 'public', columns: [column('id')] }),
  );

  assertDiff(both, app, [
    {
      kind: 'table-changed',
      table: identity('users', 'app'),
      changes: [{ kind: 'column-removed', column: column('name') }],
    },
    { kind: 'table-removed', table: table('users', { schema: 'public', columns: [column('id')] }) },
  ]);
});

test('mixed-case table names are compared case-sensitively', () => {
  const baseline = model(table('Users', { columns: [column('id')] }));
  const target = model(table('users', { columns: [column('id')] }));

  assertDiff(baseline, target, [
    { kind: 'table-removed', table: table('Users', { columns: [column('id')] }) },
    { kind: 'table-added', table: table('users', { columns: [column('id')] }) },
  ]);
});

test('mixed-case column names are compared case-sensitively', () => {
  const baseline = model(table('t', { columns: [column('Id')] }));
  const target = model(table('t', { columns: [column('id')] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-removed', column: column('Id') },
        { kind: 'column-added', column: column('id') },
      ],
    },
  ]);
});

test('shuffled table and foreign key order changes nothing', () => {
  const parent = identity('parent');
  const changedBefore = foreignKey(['a'], parent, { name: 'one', referencedColumns: ['id'] });
  const untouchedBefore = foreignKey(['b'], parent, { name: 'two', referencedColumns: ['id'] });
  const changedAfter = foreignKey(['a'], parent, {
    name: 'one',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const untouchedAfter = foreignKey(['b'], parent, { name: 'two', referencedColumns: ['id'] });

  const baselineA = model(
    table('t', {
      columns: [column('a'), column('b')],
      foreignKeys: [changedBefore, untouchedBefore],
    }),
    table('u', { columns: [column('x')] }),
  );
  const baselineB = model(
    table('u', { columns: [column('x')] }),
    table('t', {
      columns: [column('a'), column('b')],
      foreignKeys: [untouchedBefore, changedBefore],
    }),
  );
  const targetA = model(
    table('t', {
      columns: [column('a'), column('b')],
      foreignKeys: [untouchedAfter, changedAfter],
    }),
    table('u', { columns: [column('x'), column('y')] }),
  );
  const targetB = model(
    table('u', { columns: [column('x'), column('y')] }),
    table('t', {
      columns: [column('a'), column('b')],
      foreignKeys: [changedAfter, untouchedAfter],
    }),
  );

  const expected: readonly Change[] = [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'foreign-key-changed', before: changedBefore, after: changedAfter }],
    },
    {
      kind: 'table-changed',
      table: identity('u'),
      changes: [{ kind: 'column-added', column: column('y') }],
    },
  ];

  assertDiff(baselineA, targetA, expected);
  assertDiff(baselineB, targetB, expected);
  assertDiff(baselineA, targetB, expected);
  assertDiff(baselineB, targetA, expected);
});

test('a table with many changes emits in the documented order', () => {
  const parent = identity('parent');
  const other = identity('other');

  const alsoGone = foreignKey(['a'], parent, { name: 'also_gone', referencedColumns: ['id'] });
  const gone = foreignKey(['keep'], parent, { name: 'gone', referencedColumns: ['id'] });
  const moving = foreignKey(['keep'], other, { name: 'moving', referencedColumns: ['id'] });
  const fresh = foreignKey(['mutate'], parent, {
    name: 'fresh',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const later = foreignKey(['z'], parent, { name: 'later', referencedColumns: ['id'] });
  const moved = foreignKey(['keep'], other, {
    name: 'moved',
    referencedColumns: ['id'],
    onUpdate: 'CASCADE',
  });

  const baseline = model(
    table('t', {
      columns: [column('drop_b'), column('drop_a'), column('mutate'), column('keep')],
      primaryKey: { name: 't_pkey', columns: ['keep'] },
      foreignKeys: [gone, alsoGone, moving],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('keep'),
        column('mutate', { type: 'bigint' }),
        column('add_b', { notNull: true }),
        column('add_a'),
      ],
      primaryKey: { name: 't_pkey', columns: ['keep', 'mutate'] },
      foreignKeys: [fresh, later, moved],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'column-removed', column: column('drop_b') },
        { kind: 'column-removed', column: column('drop_a') },
        { kind: 'column-added', column: column('add_b', { notNull: true }) },
        { kind: 'column-added', column: column('add_a') },
        {
          kind: 'column-changed',
          name: 'mutate',
          fields: [{ field: 'type', before: 'text', after: 'bigint' }],
          attributes: { type: 'bigint' },
        },
        {
          kind: 'primary-key-changed',
          before: { name: 't_pkey', columns: ['keep'] },
          after: { name: 't_pkey', columns: ['keep', 'mutate'] },
        },
        { kind: 'foreign-key-removed', foreignKey: alsoGone },
        { kind: 'foreign-key-removed', foreignKey: gone },
        { kind: 'foreign-key-added', foreignKey: fresh },
        { kind: 'foreign-key-added', foreignKey: later },
        { kind: 'foreign-key-changed', before: moving, after: moved },
      ],
    },
  ]);
});

test('duplicate foreign key identities pair identical constraints first', () => {
  const parent = identity('parent');
  const first = foreignKey(['a'], parent, { name: 'x', referencedColumns: ['a'] });
  const second = foreignKey(['a'], parent, { name: 'y', referencedColumns: ['b'] });
  const baseline = model(table('t', { columns: [column('a')], foreignKeys: [first, second] }));

  const firstCopy = foreignKey(['a'], parent, { name: 'x', referencedColumns: ['a'] });
  const movedColumns = foreignKey(['a'], parent, { name: 'y', referencedColumns: ['a'] });
  const movedName = foreignKey(['a'], parent, { name: 'x', referencedColumns: ['b'] });
  const target = model(
    table('t', { columns: [column('a')], foreignKeys: [movedColumns, movedName, firstCopy] }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'foreign-key-added', foreignKey: movedName },
        { kind: 'foreign-key-changed', before: second, after: movedColumns },
      ],
    },
  ]);
});

test('reordering existing columns is not a change', () => {
  const baseline = model(table('t', { columns: [column('a'), column('b'), column('c')] }));
  const target = model(table('t', { columns: [column('c'), column('a'), column('b')] }));

  assertDiff(baseline, target, []);
});

test('inserting a column mid-list reports only its addition', () => {
  const baseline = model(table('t', { columns: [column('a'), column('c')] }));
  const target = model(table('t', { columns: [column('a'), column('b'), column('c')] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'column-added', column: column('b') }],
    },
  ]);
});

test('added and removed tables carry foreign keys in canonical order', () => {
  const parent = identity('parent');
  const alpha = foreignKey(['a'], parent, { name: 'alpha', referencedColumns: ['id'] });
  const beta = foreignKey(['b'], parent, { name: 'beta', referencedColumns: ['id'] });
  const columns = [column('a'), column('b')];
  const forward = model(table('t', { columns, foreignKeys: [beta, alpha] }));
  const reversed = model(table('t', { columns, foreignKeys: [alpha, beta] }));
  const canonical = table('t', { columns, foreignKeys: [alpha, beta] });

  assertDiff(model(), forward, [{ kind: 'table-added', table: canonical }]);
  assertDiff(model(), reversed, [{ kind: 'table-added', table: canonical }]);
  assertDiff(forward, model(), [{ kind: 'table-removed', table: canonical }]);
  assertDiff(reversed, model(), [{ kind: 'table-removed', table: canonical }]);
});

test('canonical copies break foreign key order ties deterministically', () => {
  const parent = identity('parent');
  const cascade = foreignKey(['a'], parent, {
    name: 'same',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const restrict = foreignKey(['a'], parent, {
    name: 'same',
    referencedColumns: ['id'],
    onDelete: 'RESTRICT',
  });
  const columns = [column('a')];

  assertDiff(model(), model(table('t', { columns, foreignKeys: [restrict, cascade] })), [
    {
      kind: 'table-added',
      table: table('t', { columns, foreignKeys: [cascade, restrict] }),
    },
  ]);
});

test('absent and empty foreign key names order deterministically and stay distinct', () => {
  const parent = identity('parent');
  const unnamed = foreignKey(['a'], parent, { referencedColumns: ['id'] });
  const empty = foreignKey(['a'], parent, { name: '', referencedColumns: ['id'] });
  const columns = [column('a')];

  // Two foreign keys that differ only in name presence and value: absent sorts first.
  const forward = model(table('t', { columns, foreignKeys: [empty, unnamed] }));
  const reversed = model(table('t', { columns, foreignKeys: [unnamed, empty] }));
  const canonical = table('t', { columns, foreignKeys: [unnamed, empty] });

  assertDiff(model(), forward, [{ kind: 'table-added', table: canonical }]);
  assertDiff(model(), reversed, [{ kind: 'table-added', table: canonical }]);
  assertDiff(forward, model(), [{ kind: 'table-removed', table: canonical }]);
  assertDiff(reversed, model(), [{ kind: 'table-removed', table: canonical }]);

  // Replacing an absent name with an empty one is a change, never a silent collapse.
  assertDiff(
    model(table('t', { columns, foreignKeys: [unnamed] })),
    model(table('t', { columns, foreignKeys: [empty] })),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [{ kind: 'foreign-key-changed', before: unnamed, after: empty }],
      },
    ],
  );

  // Both duplicates change at once: pairing and emission are identical under either input
  // order.
  const unnamedAfter = foreignKey(['a'], parent, {
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const emptyAfter = foreignKey(['a'], parent, {
    name: '',
    referencedColumns: ['id'],
    onDelete: 'RESTRICT',
  });
  const targetForward = model(table('t', { columns, foreignKeys: [emptyAfter, unnamedAfter] }));
  const targetReversed = model(table('t', { columns, foreignKeys: [unnamedAfter, emptyAfter] }));
  const expected: readonly Change[] = [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'foreign-key-changed', before: unnamed, after: unnamedAfter },
        { kind: 'foreign-key-changed', before: empty, after: emptyAfter },
      ],
    },
  ];

  assertDiff(forward, targetForward, expected);
  assertDiff(reversed, targetForward, expected);
  assertDiff(forward, targetReversed, expected);
  assertDiff(reversed, targetReversed, expected);
});

test('added and removed tables are independent copies', () => {
  const parent = identity('parent');
  const key = foreignKey(['a'], parent, {
    name: 't_a_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const source = table('t', {
    columns: [column('a')],
    primaryKey: { name: 't_pkey', columns: ['a'] },
    foreignKeys: [key],
    uniqueConstraints: [uniqueConstraint(['a'], { name: 't_a_key' })],
    checkConstraints: [checkConstraint('a > 0', { name: 't_a_check' })],
    indexes: [index(['a'], { name: 't_a_idx', unique: true, concurrently: true })],
  });

  const added = diff(model(), model(source))[0]!;
  assert.equal(added.kind, 'table-added');
  if (added.kind !== 'table-added') throw new Error('expected a table addition');
  assert.deepStrictEqual(added.table, source);
  assertCopiedTable(added.table, source);

  const removed = diff(model(source), model())[0]!;
  assert.equal(removed.kind, 'table-removed');
  if (removed.kind !== 'table-removed') throw new Error('expected a table removal');
  assert.deepStrictEqual(removed.table, source);
  assertCopiedTable(removed.table, source);
});

test('changed table members are independent copies', () => {
  const parent = identity('parent');
  const key = foreignKey(['a'], parent, { name: 't_a_fkey', referencedColumns: ['id'] });
  const changedKey = foreignKey(['a'], parent, {
    name: 't_a_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const goneColumn = column('gone');
  const freshColumn = column('fresh');
  const sourcePrimaryKey = { name: 't_pkey', columns: ['a'] };
  const targetPrimaryKey = { name: 't_pkey', columns: ['a', 'fresh'] };

  const baseline = model(
    table('t', {
      columns: [column('a'), goneColumn],
      primaryKey: sourcePrimaryKey,
      foreignKeys: [key],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), freshColumn],
      primaryKey: targetPrimaryKey,
      foreignKeys: [changedKey],
    }),
  );

  const changed = diff(baseline, target)[0]!;
  assert.equal(changed.kind, 'table-changed');
  if (changed.kind !== 'table-changed') throw new Error('expected a changed table');

  const removed = changed.changes[0];
  assert.equal(removed?.kind, 'column-removed');
  if (removed?.kind === 'column-removed') assert.notEqual(removed.column, goneColumn);

  const added = changed.changes[1];
  assert.equal(added?.kind, 'column-added');
  if (added?.kind === 'column-added') assert.notEqual(added.column, freshColumn);

  const primaryKey = changed.changes[2];
  assert.equal(primaryKey?.kind, 'primary-key-changed');
  if (primaryKey?.kind === 'primary-key-changed') {
    assert.notEqual(primaryKey.before, sourcePrimaryKey);
    assert.notEqual(primaryKey.before.columns, sourcePrimaryKey.columns);
    assert.notEqual(primaryKey.after, targetPrimaryKey);
    assert.notEqual(primaryKey.after.columns, targetPrimaryKey.columns);
  }

  const foreignKeyChange = changed.changes[3];
  assert.equal(foreignKeyChange?.kind, 'foreign-key-changed');
  if (foreignKeyChange?.kind === 'foreign-key-changed') {
    assert.notEqual(foreignKeyChange.before, key);
    assert.notEqual(foreignKeyChange.before.columns, key.columns);
    assert.notEqual(foreignKeyChange.before.referencedTable, key.referencedTable);
    assert.notEqual(foreignKeyChange.before.referencedColumns, key.referencedColumns);
    assert.notEqual(foreignKeyChange.after, changedKey);
    assert.notEqual(foreignKeyChange.after.columns, changedKey.columns);
    assert.notEqual(foreignKeyChange.after.referencedTable, changedKey.referencedTable);
    assert.notEqual(foreignKeyChange.after.referencedColumns, changedKey.referencedColumns);
  }
});

test('a deep-frozen model can be diffed', () => {
  const key = foreignKey(['a'], identity('parent'), { referencedColumns: ['id'] });
  const baseline = deepFreeze(model(table('a', { columns: [column('x')], foreignKeys: [key] })));
  const target = deepFreeze(
    model(
      table('b', {
        columns: [column('y')],
        primaryKey: { columns: ['y'] },
        foreignKeys: [key],
      }),
    ),
  );

  assertDiff(baseline, target, [
    { kind: 'table-removed', table: table('a', { columns: [column('x')], foreignKeys: [key] }) },
    {
      kind: 'table-added',
      table: table('b', {
        columns: [column('y')],
        primaryKey: { columns: ['y'] },
        foreignKeys: [key],
      }),
    },
  ]);
});

test('duplicate identities tied on referenced columns pair by name and actions', () => {
  const parent = identity('parent');
  const cascade = foreignKey(['a'], parent, {
    name: 'same',
    referencedColumns: ['id'],
    onUpdate: 'CASCADE',
  });
  const restrict = foreignKey(['a'], parent, {
    name: 'same',
    referencedColumns: ['id'],
    onUpdate: 'RESTRICT',
  });
  const deleteCascade = foreignKey(['a'], parent, {
    name: 'same',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const deleteRestrict = foreignKey(['a'], parent, {
    name: 'same',
    referencedColumns: ['id'],
    onDelete: 'RESTRICT',
  });
  const columns = [column('a')];

  const expected: readonly Change[] = [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'foreign-key-changed', before: cascade, after: deleteCascade },
        { kind: 'foreign-key-changed', before: restrict, after: deleteRestrict },
      ],
    },
  ];

  assertDiff(
    model(table('t', { columns, foreignKeys: [cascade, restrict] })),
    model(table('t', { columns, foreignKeys: [deleteCascade, deleteRestrict] })),
    expected,
  );
  assertDiff(
    model(table('t', { columns, foreignKeys: [restrict, cascade] })),
    model(table('t', { columns, foreignKeys: [deleteRestrict, deleteCascade] })),
    expected,
  );
  assertDiff(
    model(table('t', { columns, foreignKeys: [cascade, restrict] })),
    model(table('t', { columns, foreignKeys: [deleteRestrict, deleteCascade] })),
    expected,
  );
  assertDiff(
    model(table('t', { columns, foreignKeys: [restrict, cascade] })),
    model(table('t', { columns, foreignKeys: [deleteCascade, deleteRestrict] })),
    expected,
  );
});

test('changed foreign key pairs order by before then after', () => {
  const parent = identity('parent');
  const beforeFirst = foreignKey(['a'], parent, { name: 'a', referencedColumns: ['a'] });
  const beforeSecond = foreignKey(['a'], parent, { name: 'b', referencedColumns: ['b'] });
  const afterFirst = foreignKey(['a'], parent, { name: 'b', referencedColumns: ['a'] });
  const afterSecond = foreignKey(['a'], parent, { name: 'a', referencedColumns: ['b'] });
  const columns = [column('a')];

  const expected: readonly Change[] = [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'foreign-key-changed', before: beforeFirst, after: afterFirst },
        { kind: 'foreign-key-changed', before: beforeSecond, after: afterSecond },
      ],
    },
  ];

  assertDiff(
    model(table('t', { columns, foreignKeys: [beforeFirst, beforeSecond] })),
    model(table('t', { columns, foreignKeys: [afterFirst, afterSecond] })),
    expected,
  );
  assertDiff(
    model(table('t', { columns, foreignKeys: [beforeSecond, beforeFirst] })),
    model(table('t', { columns, foreignKeys: [afterSecond, afterFirst] })),
    expected,
  );
});

test('a unique constraint added or removed reports the whole constraint', () => {
  const constraint = uniqueConstraint(['user_id', 'kind'], { name: 't_user_kind_key' });
  const columns = [column('user_id'), column('kind')];
  const withoutConstraint = model(table('t', { columns }));
  const withConstraint = model(table('t', { columns, uniqueConstraints: [constraint] }));

  assertDiff(withoutConstraint, withConstraint, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'unique-constraint-added', uniqueConstraint: constraint }],
    },
  ]);
  assertDiff(withConstraint, withoutConstraint, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'unique-constraint-removed', uniqueConstraint: constraint }],
    },
  ]);
});

test('a unique constraint name change is a change', () => {
  const columns = [column('email')];
  const unnamed = model(table('t', { columns, uniqueConstraints: [uniqueConstraint(['email'])] }));
  const named = model(
    table('t', {
      columns,
      uniqueConstraints: [uniqueConstraint(['email'], { name: 't_email_key' })],
    }),
  );
  const renamed = model(
    table('t', {
      columns,
      uniqueConstraints: [uniqueConstraint(['email'], { name: 't_email_key2' })],
    }),
  );

  assertDiff(unnamed, named, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['email']),
          after: uniqueConstraint(['email'], { name: 't_email_key' }),
        },
      ],
    },
  ]);
  assertDiff(named, renamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['email'], { name: 't_email_key' }),
          after: uniqueConstraint(['email'], { name: 't_email_key2' }),
        },
      ],
    },
  ]);
});

test("a unique constraint's absent name and empty name are distinct", () => {
  const columns = [column('a')];
  const unnamed = model(table('t', { columns, uniqueConstraints: [uniqueConstraint(['a'])] }));
  const empty = model(
    table('t', { columns, uniqueConstraints: [uniqueConstraint(['a'], { name: '' })] }),
  );

  // Within one identity — the same ordered columns — a name difference is a change, never a
  // silent collapse; absent and empty stay distinct even though both render no name otherwise.
  assertDiff(unnamed, empty, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['a']),
          after: uniqueConstraint(['a'], { name: '' }),
        },
      ],
    },
  ]);
  assertDiff(empty, unnamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['a'], { name: '' }),
          after: uniqueConstraint(['a']),
        },
      ],
    },
  ]);
});

test('a unique constraint deferrability change is a change', () => {
  const shape = (rest: Partial<UniqueConstraint> = {}): Model =>
    model(
      table('t', {
        columns: [column('a')],
        uniqueConstraints: [uniqueConstraint(['a'], { name: 't_a_key', ...rest })],
      }),
    );
  const plain = shape();

  assertDiff(plain, shape({ deferrable: true }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['a'], { name: 't_a_key' }),
          after: uniqueConstraint(['a'], { name: 't_a_key', deferrable: true }),
        },
      ],
    },
  ]);
  assertDiff(shape({ deferrable: true }), shape({ deferrable: true, initiallyDeferred: true }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['a'], { name: 't_a_key', deferrable: true }),
          after: uniqueConstraint(['a'], {
            name: 't_a_key',
            deferrable: true,
            initiallyDeferred: true,
          }),
        },
      ],
    },
  ]);
});

test('a unique constraint column list change removes then adds', () => {
  const baseline = model(
    table('t', {
      columns: [column('a'), column('b')],
      uniqueConstraints: [uniqueConstraint(['a'])],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), column('b')],
      uniqueConstraints: [uniqueConstraint(['a', 'b'])],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'unique-constraint-removed', uniqueConstraint: uniqueConstraint(['a']) },
        { kind: 'unique-constraint-added', uniqueConstraint: uniqueConstraint(['a', 'b']) },
      ],
    },
  ]);
});

test('a unique constraint column reorder removes then adds', () => {
  const columns = [column('a'), column('b')];
  const baseline = model(
    table('t', { columns, uniqueConstraints: [uniqueConstraint(['a', 'b'])] }),
  );
  const target = model(table('t', { columns, uniqueConstraints: [uniqueConstraint(['b', 'a'])] }));

  // The ordered column list is the identity, so a reorder is a different constraint: a
  // removal and an addition, never a changed pair.
  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'unique-constraint-removed', uniqueConstraint: uniqueConstraint(['a', 'b']) },
        { kind: 'unique-constraint-added', uniqueConstraint: uniqueConstraint(['b', 'a']) },
      ],
    },
  ]);
});

test('duplicate unique constraint identities cancel identical constraints first', () => {
  const first = uniqueConstraint(['a'], { name: 'x' });
  const second = uniqueConstraint(['a'], { name: 'y' });
  const columns = [column('a')];
  const baseline = model(table('t', { columns, uniqueConstraints: [first, second] }));

  const firstCopy = uniqueConstraint(['a'], { name: 'x' });
  const renamed = uniqueConstraint(['a'], { name: 'z' });
  const target = model(table('t', { columns, uniqueConstraints: [renamed, firstCopy] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'unique-constraint-changed', before: second, after: renamed }],
    },
  ]);
});

test('changed unique constraint pairs with equal baseline names order by their targets', () => {
  const columns = [column('a')];
  const duplicate = uniqueConstraint(['a'], { name: 'x' });
  const baseline = model(
    table('t', { columns, uniqueConstraints: [duplicate, uniqueConstraint(['a'], { name: 'x' })] }),
  );
  const target = model(
    table('t', {
      columns,
      uniqueConstraints: [
        uniqueConstraint(['a'], { name: 'y' }),
        uniqueConstraint(['a'], { name: 'z' }),
      ],
    }),
  );

  // The two baseline duplicates both carry the name `x`, so the changed pairs tie on their
  // baseline member and their target names — `y` then `z` — decide the order.
  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: duplicate,
          after: uniqueConstraint(['a'], { name: 'y' }),
        },
        {
          kind: 'unique-constraint-changed',
          before: duplicate,
          after: uniqueConstraint(['a'], { name: 'z' }),
        },
      ],
    },
  ]);
});

test('a check constraint added or removed reports the whole constraint', () => {
  const constraint = checkConstraint('price > 0', { name: 'orders_price_check' });
  const columns = [column('price')];
  const withoutConstraint = model(table('orders', { columns }));
  const withConstraint = model(table('orders', { columns, checkConstraints: [constraint] }));

  assertDiff(withoutConstraint, withConstraint, [
    {
      kind: 'table-changed',
      table: identity('orders'),
      changes: [{ kind: 'check-constraint-added', checkConstraint: constraint }],
    },
  ]);
  assertDiff(withConstraint, withoutConstraint, [
    {
      kind: 'table-changed',
      table: identity('orders'),
      changes: [{ kind: 'check-constraint-removed', checkConstraint: constraint }],
    },
  ]);
});

test('a check constraint name change is a change', () => {
  const columns = [column('price')];
  const unnamed = model(
    table('orders', { columns, checkConstraints: [checkConstraint('price > 0')] }),
  );
  const named = model(
    table('orders', {
      columns,
      checkConstraints: [checkConstraint('price > 0', { name: 'orders_price_check' })],
    }),
  );

  assertDiff(unnamed, named, [
    {
      kind: 'table-changed',
      table: identity('orders'),
      changes: [
        {
          kind: 'check-constraint-changed',
          before: checkConstraint('price > 0'),
          after: checkConstraint('price > 0', { name: 'orders_price_check' }),
        },
      ],
    },
  ]);
});

test("a check constraint's absent name and empty name are distinct", () => {
  const columns = [column('price')];
  const unnamed = model(table('t', { columns, checkConstraints: [checkConstraint('price > 0')] }));
  const empty = model(
    table('t', { columns, checkConstraints: [checkConstraint('price > 0', { name: '' })] }),
  );

  // The expression is the identity; within it, an absent name and the empty string differ, so
  // the pair is a change rather than a cancellation.
  assertDiff(unnamed, empty, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'check-constraint-changed',
          before: checkConstraint('price > 0'),
          after: checkConstraint('price > 0', { name: '' }),
        },
      ],
    },
  ]);
  assertDiff(empty, unnamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'check-constraint-changed',
          before: checkConstraint('price > 0', { name: '' }),
          after: checkConstraint('price > 0'),
        },
      ],
    },
  ]);
});

test('a check constraint enforcement change is a change', () => {
  const shape = (rest: Partial<CheckConstraint> = {}): Model =>
    model(
      table('t', {
        columns: [column('a')],
        checkConstraints: [checkConstraint('a > 0', { name: 't_a_check', ...rest })],
      }),
    );
  const plain = shape();

  assertDiff(plain, shape({ enforcement: 'not-valid' }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'check-constraint-changed',
          before: checkConstraint('a > 0', { name: 't_a_check' }),
          after: checkConstraint('a > 0', { name: 't_a_check', enforcement: 'not-valid' }),
        },
      ],
    },
  ]);
  assertDiff(shape({ enforcement: 'not-valid' }), shape({ enforcement: 'not-enforced' }), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'check-constraint-changed',
          before: checkConstraint('a > 0', { name: 't_a_check', enforcement: 'not-valid' }),
          after: checkConstraint('a > 0', { name: 't_a_check', enforcement: 'not-enforced' }),
        },
      ],
    },
  ]);
});

test('a check constraint expression change removes then adds', () => {
  const baseline = model(
    table('orders', {
      columns: [column('price')],
      checkConstraints: [checkConstraint('price > 0')],
    }),
  );
  const target = model(
    table('orders', {
      columns: [column('price')],
      checkConstraints: [checkConstraint('price >= 0')],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('orders'),
      changes: [
        { kind: 'check-constraint-removed', checkConstraint: checkConstraint('price > 0') },
        { kind: 'check-constraint-added', checkConstraint: checkConstraint('price >= 0') },
      ],
    },
  ]);
});

test('duplicate check constraint identities cancel identical constraints first', () => {
  const first = checkConstraint('a > 0', { name: 'x' });
  const second = checkConstraint('a > 0', { name: 'y' });
  const columns = [column('a')];
  const baseline = model(table('t', { columns, checkConstraints: [first, second] }));

  const firstCopy = checkConstraint('a > 0', { name: 'x' });
  const renamed = checkConstraint('a > 0', { name: 'z' });
  const target = model(table('t', { columns, checkConstraints: [renamed, firstCopy] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'check-constraint-changed', before: second, after: renamed }],
    },
  ]);
});

test('changed check constraint pairs with equal baseline names order by their targets', () => {
  const columns = [column('a')];
  const duplicate = checkConstraint('a > 0', { name: 'x' });
  const baseline = model(
    table('t', { columns, checkConstraints: [duplicate, checkConstraint('a > 0', { name: 'x' })] }),
  );
  const target = model(
    table('t', {
      columns,
      checkConstraints: [
        checkConstraint('a > 0', { name: 'y' }),
        checkConstraint('a > 0', { name: 'z' }),
      ],
    }),
  );

  // The two baseline duplicates both carry the name `x`, so the changed pairs tie on their
  // baseline member and their target names — `y` then `z` — decide the order.
  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'check-constraint-changed',
          before: duplicate,
          after: checkConstraint('a > 0', { name: 'y' }),
        },
        {
          kind: 'check-constraint-changed',
          before: duplicate,
          after: checkConstraint('a > 0', { name: 'z' }),
        },
      ],
    },
  ]);
});

test('an exclusion constraint added or removed reports the whole constraint', () => {
  const constraint = exclusionConstraint('a WITH =', {
    name: 't_excl',
    accessMethod: 'gist',
    where: 'a > 0',
    deferrable: true,
    initiallyDeferred: true,
  });
  const columns = [column('a')];
  const without = model(table('t', { columns }));
  const withConstraint = model(table('t', { columns, exclusionConstraints: [constraint] }));

  assertDiff(without, withConstraint, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'exclusion-constraint-added', exclusionConstraint: constraint }],
    },
  ]);
  assertDiff(withConstraint, without, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'exclusion-constraint-removed', exclusionConstraint: constraint }],
    },
  ]);
});

test("an exclusion constraint's name is not identity but every other field is equality", () => {
  const columns = [column('a')];
  const base = model(
    table('t', {
      columns,
      exclusionConstraints: [exclusionConstraint('a WITH =', { name: 'excl_a' })],
    }),
  );
  const renamed = model(
    table('t', {
      columns,
      exclusionConstraints: [exclusionConstraint('a WITH =', { name: 'excl_b' })],
    }),
  );
  assertDiff(base, renamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'exclusion-constraint-changed',
          before: exclusionConstraint('a WITH =', { name: 'excl_a' }),
          after: exclusionConstraint('a WITH =', { name: 'excl_b' }),
        },
      ],
    },
  ]);

  const changedElements = model(
    table('t', { columns, exclusionConstraints: [exclusionConstraint('a WITH <>')] }),
  );
  assertDiff(base, changedElements, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'exclusion-constraint-removed',
          exclusionConstraint: base.tables[0]!.exclusionConstraints![0]!,
        },
        {
          kind: 'exclusion-constraint-added',
          exclusionConstraint: changedElements.tables[0]!.exclusionConstraints![0]!,
        },
      ],
    },
  ]);

  for (const field of [
    { accessMethod: 'gist', where: 'a > 0' },
    { deferrable: true },
    { initiallyDeferred: true },
  ] as const) {
    const altered = model(
      table('t', {
        columns,
        exclusionConstraints: [exclusionConstraint('a WITH =', { name: 'excl_a', ...field })],
      }),
    );
    assertDiff(base, altered, [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'exclusion-constraint-changed',
            before: base.tables[0]!.exclusionConstraints![0]!,
            after: altered.tables[0]!.exclusionConstraints![0]!,
          },
        ],
      },
    ]);
  }
});

test("an exclusion constraint's own comment is a terminal comment change", () => {
  const columns = [column('a')];
  const plain = model(
    table('t', { columns, exclusionConstraints: [exclusionConstraint('a WITH =')] }),
  );
  const commented = model(
    table('t', {
      columns,
      exclusionConstraints: [exclusionConstraint('a WITH =', { comment: 'note' })],
    }),
  );

  assertDiff(plain, commented, [
    {
      kind: 'comment-changed',
      target: {
        kind: 'exclusion-constraint',
        table: identity('t'),
        exclusionConstraint: exclusionConstraint('a WITH ='),
      },
      after: 'note',
    },
  ]);
});

test('a changed table emits exclusion constraints after check constraints and before indexes', () => {
  const baseline = model(
    table('t', {
      checkConstraints: [checkConstraint('a > 0')],
      exclusionConstraints: [exclusionConstraint('a WITH =')],
      indexes: [index(['a'])],
    }),
  );
  const target = model(
    table('t', {
      checkConstraints: [checkConstraint('a > 1')],
      exclusionConstraints: [exclusionConstraint('a WITH <>')],
      indexes: [index(['a'], { where: 'a > 0' })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'check-constraint-removed', checkConstraint: checkConstraint('a > 0') },
        { kind: 'check-constraint-added', checkConstraint: checkConstraint('a > 1') },
        {
          kind: 'exclusion-constraint-removed',
          exclusionConstraint: exclusionConstraint('a WITH ='),
        },
        {
          kind: 'exclusion-constraint-added',
          exclusionConstraint: exclusionConstraint('a WITH <>'),
        },
        {
          kind: 'index-changed',
          before: index(['a']),
          after: index(['a'], { where: 'a > 0' }),
        },
      ],
    },
  ]);
});

test('added and removed tables carry exclusion constraints in canonical order', () => {
  const first = exclusionConstraint('a WITH =', { name: 'x' });
  const second = exclusionConstraint('a WITH =', { name: 'y' });
  const tableWith = table('t', { exclusionConstraints: [second, first] });
  assertDiff(model(), model(tableWith), [
    {
      kind: 'table-added',
      table: table('t', { exclusionConstraints: [first, second] }),
    },
  ]);
  assertDiff(model(tableWith), model(), [
    {
      kind: 'table-removed',
      table: table('t', { exclusionConstraints: [first, second] }),
    },
  ]);
});

test('an index added or removed reports the whole index with its flag', () => {
  const entry = index(['user_id'], {
    name: 't_user_id_idx',
    unique: true,
    concurrently: true,
  });
  const columns = [column('user_id')];
  const withoutIndex = model(table('t', { columns }));
  const withIndex = model(table('t', { columns, indexes: [entry] }));

  assertDiff(withoutIndex, withIndex, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'index-added', index: entry }],
    },
  ]);
  assertDiff(withIndex, withoutIndex, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'index-removed', index: entry }],
    },
  ]);
});

test('an index rename removes then adds', () => {
  const columns = [column('a')];
  const baseline = model(table('t', { columns, indexes: [index(['a'], { name: 'old_idx' })] }));
  const target = model(table('t', { columns, indexes: [index(['a'], { name: 'new_idx' })] }));

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'index-removed', index: index(['a'], { name: 'old_idx' }) },
        { kind: 'index-added', index: index(['a'], { name: 'new_idx' }) },
      ],
    },
  ]);
});

test('a same-name index difference reports before and after', () => {
  const columns = [column('a'), column('b')];
  const uniqueFlip = {
    baseline: model(table('t', { columns, indexes: [index(['a'], { name: 't_idx' })] })),
    target: model(
      table('t', { columns, indexes: [index(['a'], { name: 't_idx', unique: true })] }),
    ),
    expected: {
      kind: 'index-changed' as const,
      before: index(['a'], { name: 't_idx' }),
      after: index(['a'], { name: 't_idx', unique: true }),
    },
  };

  assertDiff(uniqueFlip.baseline, uniqueFlip.target, [
    { kind: 'table-changed', table: identity('t'), changes: [uniqueFlip.expected] },
  ]);

  const reorder = {
    baseline: model(table('t', { columns, indexes: [index(['a', 'b'], { name: 't_idx' })] })),
    target: model(table('t', { columns, indexes: [index(['b', 'a'], { name: 't_idx' })] })),
    expected: {
      kind: 'index-changed' as const,
      before: index(['a', 'b'], { name: 't_idx' }),
      after: index(['b', 'a'], { name: 't_idx' }),
    },
  };

  assertDiff(reorder.baseline, reorder.target, [
    { kind: 'table-changed', table: identity('t'), changes: [reorder.expected] },
  ]);
});

test('duplicate index names pair identical indexes first, then by unique and columns', () => {
  const columns = [column('a'), column('b')];
  const plainA = index(['a'], { name: 't_idx' });
  const uniqueA = index(['a'], { name: 't_idx', unique: true });
  const uniqueB = index(['b'], { name: 't_idx', unique: true });

  // One identity — the shared name — so identical indexes cancel first: the plain (a) copy
  // cancels, and what remains pairs positionally in the pairing order. A uniform (b) is an
  // addition, not a replacement for either unique index.
  const targetCancelled = index(['a'], { name: 't_idx' });
  const targetPlainB = index(['b'], { name: 't_idx' });
  const targetUniqueAB = index(['a', 'b'], { name: 't_idx', unique: true });

  const expected: readonly Change[] = [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'index-changed', before: uniqueA, after: targetPlainB },
        { kind: 'index-changed', before: uniqueB, after: targetUniqueAB },
      ],
    },
  ];

  // Every insertion order on both sides produces the same pairing: the non-unique leftover
  // sorts before the unique one, and the unique leftovers sort by columns, so the tie-breakers
  // decide, never the arrays.
  const baselineForward = model(table('t', { columns, indexes: [plainA, uniqueA, uniqueB] }));
  const baselineReversed = model(table('t', { columns, indexes: [uniqueB, plainA, uniqueA] }));
  const targetForward = model(
    table('t', { columns, indexes: [targetCancelled, targetPlainB, targetUniqueAB] }),
  );
  const targetReversed = model(
    table('t', { columns, indexes: [targetUniqueAB, targetCancelled, targetPlainB] }),
  );

  for (const baseline of [baselineForward, baselineReversed]) {
    for (const target of [targetForward, targetReversed]) {
      assertDiff(baseline, target, expected);
    }
  }
});

test('a concurrently-only index difference is not a change', () => {
  const columns = [column('a')];
  const lazy = model(table('t', { columns, indexes: [index(['a'], { name: 't_idx' })] }));
  const concurrent = model(
    table('t', { columns, indexes: [index(['a'], { name: 't_idx', concurrently: true })] }),
  );

  assertDiff(lazy, concurrent, []);
  assertDiff(concurrent, lazy, []);
});

test("an index's absent name and empty name are distinct identities", () => {
  const columns = [column('a')];
  const unnamed = model(table('t', { columns, indexes: [index(['a'])] }));
  const empty = model(table('t', { columns, indexes: [index(['a'], { name: '' })] }));

  assertDiff(unnamed, empty, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'index-removed', index: index(['a']) },
        { kind: 'index-added', index: index(['a'], { name: '' }) },
      ],
    },
  ]);
});

test('a changed table emits constraints and indexes after foreign keys', () => {
  const parent = identity('parent');
  const key = foreignKey(['a'], parent, { name: 't_a_fkey', referencedColumns: ['id'] });
  const changedKey = foreignKey(['a'], parent, {
    name: 't_a_fkey',
    referencedColumns: ['id'],
    onDelete: 'CASCADE',
  });
  const columns = [column('a'), column('b')];
  const baseline = model(
    table('t', {
      columns,
      foreignKeys: [key],
      uniqueConstraints: [uniqueConstraint(['a'], { name: 'u1' })],
      checkConstraints: [checkConstraint('a > 0')],
      indexes: [index(['a'], { name: 'i1' })],
    }),
  );
  const target = model(
    table('t', {
      columns,
      foreignKeys: [changedKey],
      uniqueConstraints: [uniqueConstraint(['a'], { name: 'u2' })],
      checkConstraints: [checkConstraint('b > 0')],
      indexes: [index(['a', 'b'], { name: 'i1' })],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'foreign-key-changed', before: key, after: changedKey },
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['a'], { name: 'u1' }),
          after: uniqueConstraint(['a'], { name: 'u2' }),
        },
        { kind: 'check-constraint-removed', checkConstraint: checkConstraint('a > 0') },
        { kind: 'check-constraint-added', checkConstraint: checkConstraint('b > 0') },
        {
          kind: 'index-changed',
          before: index(['a'], { name: 'i1' }),
          after: index(['a', 'b'], { name: 'i1' }),
        },
      ],
    },
  ]);
});

test('added and removed tables carry constraints and indexes in canonical order', () => {
  const columns = [column('a'), column('b')];
  const constraints = [
    uniqueConstraint(['b'], { name: 'z' }),
    uniqueConstraint(['a'], { name: 'y' }),
  ];
  const checks = [checkConstraint('b > 0', { name: 'z' }), checkConstraint('a > 0', { name: 'y' })];
  const indexes = [index(['a'], { name: 'z' }), index(['b']), index(['a'], { name: 'y' })];
  const shuffled = table('t', {
    columns,
    uniqueConstraints: constraints,
    checkConstraints: checks,
    indexes,
  });
  const canonical = table('t', {
    columns,
    uniqueConstraints: [constraints[1]!, constraints[0]!],
    checkConstraints: [checks[1]!, checks[0]!],
    indexes: [indexes[1]!, indexes[2]!, indexes[0]!],
  });

  assertDiff(model(), model(shuffled), [{ kind: 'table-added', table: canonical }]);
  assertDiff(model(shuffled), model(), [{ kind: 'table-removed', table: canonical }]);
});

test('shuffled constraint and index order changes nothing', () => {
  const columns = [column('a'), column('b')];
  const constraints = [uniqueConstraint(['a'], { name: 'x' }), uniqueConstraint(['b'])];
  const checks = [checkConstraint('a > 0'), checkConstraint('b > 0', { name: 'y' })];
  const indexes = [index(['a']), index(['b'], { name: 'b_idx' })];
  const baseline = model(
    table('t', {
      columns,
      uniqueConstraints: constraints,
      checkConstraints: checks,
      indexes,
    }),
  );
  const target = model(
    table('t', {
      columns,
      uniqueConstraints: [...constraints].reverse(),
      checkConstraints: [...checks].reverse(),
      indexes: [...indexes].reverse(),
    }),
  );

  assertDiff(baseline, target, []);
});

test('a deep-frozen model with constraints and indexes can be diffed', () => {
  const baseline = deepFreeze(
    model(
      table('t', {
        columns: [column('a')],
        uniqueConstraints: [uniqueConstraint(['a'], { name: 't_a_key' })],
        checkConstraints: [checkConstraint('a > 0')],
        indexes: [index(['a'], { name: 't_a_idx' })],
      }),
    ),
  );
  const target = deepFreeze(
    model(
      table('t', {
        columns: [column('a')],
        uniqueConstraints: [uniqueConstraint(['a'], { name: 't_a_key2' })],
        checkConstraints: [checkConstraint('a > 0')],
      }),
    ),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-changed',
          before: uniqueConstraint(['a'], { name: 't_a_key' }),
          after: uniqueConstraint(['a'], { name: 't_a_key2' }),
        },
        { kind: 'index-removed', index: index(['a'], { name: 't_a_idx' }) },
      ],
    },
  ]);
});

test('sequences in different insertion orders compare as identical', () => {
  const appSeq = sequence('a', {}, 'app');
  const publicSeq = sequence('b');

  assertDiff(sequenceModel([appSeq, publicSeq]), sequenceModel([publicSeq, appSeq]), []);
});

test('removed sequences follow the table changes, in identity order', () => {
  const appSeq = sequence('a', {}, 'app');
  const publicSeq = sequence('b');
  const gone = table('gone', { columns: [column('id')] });

  assertDiff(sequenceModel([publicSeq, appSeq], gone), model(), [
    { kind: 'table-removed', table: gone },
    { kind: 'sequence-removed', sequence: appSeq },
    { kind: 'sequence-removed', sequence: publicSeq },
  ]);
});

test('added sequences follow the table changes, in identity order', () => {
  const appSeq = sequence('a', {}, 'app');
  const publicSeq = sequence('b');
  const fresh = table('fresh', { columns: [column('id')] });

  assertDiff(model(), sequenceModel([publicSeq, appSeq], fresh), [
    { kind: 'table-added', table: fresh },
    { kind: 'sequence-added', sequence: appSeq },
    { kind: 'sequence-added', sequence: publicSeq },
  ]);
});

test('a changed sequence reports its differing fields in the fixed order', () => {
  const baseline = sequence('s', { minValue: '1', maxValue: '5' });
  const before = sequence('s', {
    dataType: 'bigint',
    increment: '3',
    minValue: '2',
    maxValue: '100',
    start: '7',
    cache: '4',
    cycle: true,
    ownedBy: owner('t', 'id'),
  });

  assertDiff(sequenceModel([baseline]), sequenceModel([before]), [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'increment', before: '1', after: '3' },
        { field: 'minValue', before: '1', after: '2' },
        { field: 'maxValue', before: '5', after: '100' },
        { field: 'start', before: '1', after: '7' },
        { field: 'cache', before: '1', after: '4' },
        { field: 'cycle', before: false, after: true },
        { field: 'ownedBy', after: { table: identity('t'), column: 'id' } },
      ],
    },
  ]);
});

test('a changed sequence reports data type first and detaches last', () => {
  const baseline = sequence('s', {
    dataType: 'integer',
    // The integer maximum; the engine's `AS bigint` converts it to bigint's own maximum,
    // which is also the target's, so the plan needs no explicit max value.
    maxValue: '2147483647',
    ownedBy: owner('t', 'id'),
  });
  const target = sequence('s', { ownedBy: undefined });

  assertDiff(sequenceModel([baseline]), sequenceModel([target]), [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'dataType', before: 'integer', after: 'bigint' },
        { field: 'ownedBy', before: { table: identity('t'), column: 'id' } },
      ],
    },
  ]);
});

test('a data type change restates a bound the AS conversion would move', () => {
  // The exact repro shape: both sides state the integer maximum, but `AS bigint` converts
  // the baseline's integer maximum to bigint's, so the target's value needs restating.
  const baseline = sequence('s', { dataType: 'integer', maxValue: '2147483647' });
  const target = sequence('s', { maxValue: '2147483647' });

  assertDiff(sequenceModel([baseline]), sequenceModel([target]), [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'dataType', before: 'integer', after: 'bigint' },
        { field: 'maxValue', before: '9223372036854775807', after: '2147483647', converted: true },
      ],
    },
  ]);
});

test('a data type change restates a minimum the AS conversion would move', () => {
  const baseline = sequence('s', {
    dataType: 'integer',
    minValue: '-2147483648',
    maxValue: '100',
  });
  const target = sequence('s', { minValue: '-2147483648', maxValue: '100' });

  assertDiff(sequenceModel([baseline]), sequenceModel([target]), [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'dataType', before: 'integer', after: 'bigint' },
        {
          field: 'minValue',
          before: '-9223372036854775808',
          after: '-2147483648',
          converted: true,
        },
      ],
    },
  ]);
});

test('a data type change restates both bounds the AS conversion would move', () => {
  const baseline = sequence('s', {
    dataType: 'integer',
    minValue: '-2147483648',
    maxValue: '2147483647',
  });
  const target = sequence('s', { minValue: '-2147483648', maxValue: '2147483647' });

  assertDiff(sequenceModel([baseline]), sequenceModel([target]), [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'dataType', before: 'integer', after: 'bigint' },
        {
          field: 'minValue',
          before: '-9223372036854775808',
          after: '-2147483648',
          converted: true,
        },
        { field: 'maxValue', before: '9223372036854775807', after: '2147483647', converted: true },
      ],
    },
  ]);
});

test('a smallint to integer change restates the smallint maximum', () => {
  const baseline = sequence('s', { dataType: 'smallint', maxValue: '32767' });
  const target = sequence('s', { dataType: 'integer', maxValue: '32767' });

  assertDiff(sequenceModel([baseline]), sequenceModel([target]), [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'dataType', before: 'smallint', after: 'integer' },
        { field: 'maxValue', before: '2147483647', after: '32767', converted: true },
      ],
    },
  ]);
});

test('a re-owned sequence reports both sides of the ownership field', () => {
  const before = owner('t', 'id');
  const after = owner('u', 'id');

  assertDiff(
    sequenceModel([sequence('s', { ownedBy: before })]),
    sequenceModel([sequence('s', { ownedBy: after })]),
    [
      {
        kind: 'sequence-changed',
        sequence: identity('s'),
        changes: [{ field: 'ownedBy', before, after }],
      },
    ],
  );
});

test('a sparse sequence compares equal to its effective form', () => {
  const effective = sequence('s');
  const sparse = {
    schema: 'public',
    name: 's',
    dataType: 'bigint',
    increment: '1',
  } as unknown as Sequence;

  assertDiff(sequenceModel([sparse]), sequenceModel([effective]), []);
  assertDiff(sequenceModel([effective]), sequenceModel([sparse]), []);
});

test('a deep-frozen model with sequences can be diffed', () => {
  const before = deepFreeze(sequenceModel([sequence('s', { ownedBy: owner('t', 'id') })]));
  const after = deepFreeze(
    sequenceModel([
      sequence('s', {
        increment: '-1',
        minValue: '-9223372036854775808',
        maxValue: '-1',
        start: '-1',
      }),
    ]),
  );

  assertDiff(before, after, [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'increment', before: '1', after: '-1' },
        { field: 'minValue', before: '1', after: '-9223372036854775808' },
        { field: 'maxValue', before: '9223372036854775807', after: '-1' },
        { field: 'start', before: '1', after: '-1' },
        { field: 'ownedBy', before: { table: identity('t'), column: 'id' } },
      ],
    },
  ]);
});

test('added and removed sequences are independent copies', () => {
  const source = sequence('s', { ownedBy: owner('t', 'id') });

  const added = diff(model(), sequenceModel([source]))[0]!;
  assert.equal(added.kind, 'sequence-added');
  if (added.kind !== 'sequence-added') throw new Error('expected a sequence addition');
  assert.deepStrictEqual(added.sequence, source);
  assert.notEqual(added.sequence, source);
  assert.notEqual(added.sequence.ownedBy, source.ownedBy);
  assert.notEqual(added.sequence.ownedBy?.table, source.ownedBy?.table);

  const removed = diff(sequenceModel([source]), model())[0]!;
  assert.equal(removed.kind, 'sequence-removed');
  if (removed.kind !== 'sequence-removed') throw new Error('expected a sequence removal');
  assert.deepStrictEqual(removed.sequence, source);
  assert.notEqual(removed.sequence, source);
  assert.notEqual(removed.sequence.ownedBy, source.ownedBy);
  assert.notEqual(removed.sequence.ownedBy?.table, source.ownedBy?.table);
});

test('changed sequence owners are independent copies', () => {
  const before = owner('t', 'id');
  const after = owner('u', 'id');

  const changed = diff(
    sequenceModel([sequence('s', { ownedBy: before })]),
    sequenceModel([sequence('s', { ownedBy: after })]),
  )[0]!;
  assert.equal(changed.kind, 'sequence-changed');
  if (changed.kind !== 'sequence-changed') throw new Error('expected a changed sequence');

  const field = changed.changes[0];
  assert.equal(field?.field, 'ownedBy');
  if (field?.field === 'ownedBy') {
    assert.notEqual(field.before, before);
    assert.notEqual(field.before?.table, before.table);
    assert.notEqual(field.after, after);
    assert.notEqual(field.after?.table, after.table);
  }
});

test('sequence owners in different schemas are different owners', () => {
  const before = owner('t', 'id', 'one');
  const after = owner('t', 'id', 'two');

  assertDiff(
    sequenceModel([sequence('s', { ownedBy: before })]),
    sequenceModel([sequence('s', { ownedBy: after })]),
    [
      {
        kind: 'sequence-changed',
        sequence: identity('s'),
        changes: [{ field: 'ownedBy', before, after }],
      },
    ],
  );
});

test('identity sequence names in different schemas recreate the identity', () => {
  const baseline = columnIdentity({
    sequenceName: { schema: 'one', name: 't_id_seq' },
    cache: '2',
  });
  const target = columnIdentity({ sequenceName: { schema: 'two', name: 't_id_seq' } });

  assertDiff(
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: baseline })],
      }),
    ),
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: target })],
      }),
    ),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'column-changed',
            name: 'id',
            fields: [],
            identity: { kind: 'recreated', identity: target },
          },
        ],
      },
    ],
  );
});

test('foreign key removals, additions, and changes order by their canonical keys', () => {
  const referenced = identity('r');
  const baseline = model(
    table('t', {
      columns: [column('a'), column('m'), column('r'), column('z')],
      foreignKeys: [
        foreignKey(['z'], referenced, { name: 'z1' }),
        foreignKey(['r'], referenced, { name: 'fk_b', referencedColumns: ['x'] }),
        foreignKey(['r'], referenced, { name: 'fk_a', referencedColumns: ['y'] }),
        foreignKey(['m'], referenced, { name: 'mb', referencedColumns: ['x'] }),
        foreignKey(['m'], referenced, { name: 'ma', referencedColumns: ['y'] }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), column('m'), column('r'), column('z')],
      foreignKeys: [
        foreignKey(['z'], referenced, { name: 'z1' }),
        foreignKey(['z'], referenced, { name: 'z2' }),
        foreignKey(['a'], referenced, { name: 'a1' }),
        foreignKey(['m'], referenced, { name: 'md', referencedColumns: ['x'] }),
        foreignKey(['m'], referenced, { name: 'mc', referencedColumns: ['y'] }),
      ],
    }),
  );

  // Removals leave in the full key order (`fk_a` before `fk_b`), additions in columns then
  // name order (`a1` before `z2`), and changes by their baseline in the same full key order —
  // each list differs from the pairing order the duplicates are matched in.
  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'foreign-key-removed',
          foreignKey: foreignKey(['r'], referenced, { name: 'fk_a', referencedColumns: ['y'] }),
        },
        {
          kind: 'foreign-key-removed',
          foreignKey: foreignKey(['r'], referenced, { name: 'fk_b', referencedColumns: ['x'] }),
        },
        {
          kind: 'foreign-key-added',
          foreignKey: foreignKey(['a'], referenced, { name: 'a1' }),
        },
        {
          kind: 'foreign-key-added',
          foreignKey: foreignKey(['z'], referenced, { name: 'z2' }),
        },
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['m'], referenced, { name: 'ma', referencedColumns: ['y'] }),
          after: foreignKey(['m'], referenced, { name: 'mc', referencedColumns: ['y'] }),
        },
        {
          kind: 'foreign-key-changed',
          before: foreignKey(['m'], referenced, { name: 'mb', referencedColumns: ['x'] }),
          after: foreignKey(['m'], referenced, { name: 'md', referencedColumns: ['x'] }),
        },
      ],
    },
  ]);
});

test('added constraints order target-only groups ahead of later baseline-group extras', () => {
  const referenced = identity('r');
  const baseline = model(
    table('t', {
      columns: [column('a'), column('z')],
      foreignKeys: [foreignKey(['z'], referenced, { name: 'fk_z1' })],
      uniqueConstraints: [uniqueConstraint(['z'], { name: 'u_z1' })],
      checkConstraints: [checkConstraint('z > 0', { name: 'c_z1' })],
      indexes: [index(['z'], { name: 'i_z1' })],
    }),
    table('u', {
      columns: [column('a'), column('w'), column('z')],
      indexes: [index(['z'], { name: 'i_z1' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('a'), column('z')],
      foreignKeys: [
        foreignKey(['z'], referenced, { name: 'fk_z1' }),
        foreignKey(['z'], referenced, { name: 'fk_z2' }),
        foreignKey(['a'], referenced, { name: 'fk_a1' }),
      ],
      uniqueConstraints: [
        uniqueConstraint(['z'], { name: 'u_z1' }),
        uniqueConstraint(['z'], { name: 'u_z2' }),
        uniqueConstraint(['a'], { name: 'u_a1' }),
      ],
      checkConstraints: [
        checkConstraint('z > 0', { name: 'c_z1' }),
        checkConstraint('z > 0', { name: 'c_z2' }),
        checkConstraint('a > 0', { name: 'c_a1' }),
      ],
      indexes: [
        index(['z'], { name: 'i_z1' }),
        index(['z'], { name: 'i_z2' }),
        index(['a'], { name: 'i_a1' }),
      ],
    }),
    table('u', {
      columns: [column('a'), column('w'), column('z')],
      indexes: [
        index(['z'], { name: 'i_z1' }),
        index(['w'], { name: 'i_z1' }),
        index(['a'], { name: 'i_a1' }),
      ],
    }),
  );

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'foreign-key-added', foreignKey: foreignKey(['a'], referenced, { name: 'fk_a1' }) },
        { kind: 'foreign-key-added', foreignKey: foreignKey(['z'], referenced, { name: 'fk_z2' }) },
        {
          kind: 'unique-constraint-added',
          uniqueConstraint: uniqueConstraint(['a'], { name: 'u_a1' }),
        },
        {
          kind: 'unique-constraint-added',
          uniqueConstraint: uniqueConstraint(['z'], { name: 'u_z2' }),
        },
        {
          kind: 'check-constraint-added',
          checkConstraint: checkConstraint('a > 0', { name: 'c_a1' }),
        },
        {
          kind: 'check-constraint-added',
          checkConstraint: checkConstraint('z > 0', { name: 'c_z2' }),
        },
        { kind: 'index-added', index: index(['a'], { name: 'i_a1' }) },
        { kind: 'index-added', index: index(['z'], { name: 'i_z2' }) },
      ],
    },
    {
      kind: 'table-changed',
      table: identity('u'),
      changes: [
        { kind: 'index-added', index: index(['a'], { name: 'i_a1' }) },
        { kind: 'index-added', index: index(['w'], { name: 'i_z1' }) },
      ],
    },
  ]);
});

test('views in different insertion orders compare as identical', () => {
  const appView = view('a', {}, 'app');
  const publicView = view('z', { materialized: true });

  assertDiff(viewModel([publicView, appView]), viewModel([appView, publicView]), []);
  // The target side sorts independently too: an unsorted target is not a different schema.
  assertDiff(viewModel([appView, publicView]), viewModel([publicView, appView]), []);
});

test('removed and added views follow the sequence changes, in identity order', () => {
  const gone = view('a');
  const appView = view('z', {}, 'app');
  const fresh = view('b');
  const baseline: Model = {
    tables: [],
    sequences: [sequence('s')],
    views: [gone],
    extensions: [],
  };
  const target: Model = {
    tables: [],
    sequences: [],
    views: [appView, fresh],
    extensions: [],
  };

  assertDiff(baseline, target, [
    { kind: 'sequence-removed', sequence: baseline.sequences[0]! },
    { kind: 'view-added', view: appView },
    { kind: 'view-removed', view: gone },
    { kind: 'view-added', view: fresh },
  ]);
});

test('a changed view reports its differing fields in the fixed order', () => {
  const before = view('v', { definition: 'SELECT 1', checkOption: 'local' });
  const after = view('v', {
    materialized: true,
    definition: 'SELECT 2',
  });

  assertDiff(viewModel([before]), viewModel([after]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [
        { field: 'materialized', before: false, after: true },
        { field: 'definition', before: 'SELECT 1', after: 'SELECT 2' },
        { field: 'checkOption', before: 'local' },
      ],
      before,
      after,
    },
  ]);
});

test('a renamed view output column reports a columns field with its diagnostic', () => {
  const before = view('v', { columns: viewColumns(['a', 'integer'], ['b', 'text']) });
  const after = view('v', { columns: viewColumns(['x', 'integer'], ['b', 'text']) });

  assertDiff(viewModel([before]), viewModel([after]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [
        {
          field: 'columns',
          before: viewColumns(['a', 'integer'], ['b', 'text']),
          after: viewColumns(['x', 'integer'], ['b', 'text']),
          column: 'a',
          reason: 'renamed to x',
        },
      ],
      before,
      after,
    },
  ]);
});

test('a canonical-only view column type difference reports no change', () => {
  const before = view('v', { columns: viewColumns(['a', ' INTEGER ']) });
  const after = view('v', { columns: viewColumns(['a', 'integer']) });

  assertDiff(viewModel([before]), viewModel([after]), []);
});

test('unverifiable view columns report a columns field without a diagnostic', () => {
  const before = view('v', { columns: viewColumns(['a', '']) });
  const after = view('v', { columns: viewColumns(['x', '']) });

  assertDiff(viewModel([before]), viewModel([after]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [
        { field: 'columns', before: viewColumns(['a', '']), after: viewColumns(['x', '']) },
      ],
      before,
      after,
    },
  ]);
});

test('a check option addition and change are reported with the absent side omitted', () => {
  const local = view('v', { checkOption: 'local' });
  const cascaded = view('v', { checkOption: 'cascaded' });

  assertDiff(viewModel([view('v')]), viewModel([local]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [{ field: 'checkOption', after: 'local' }],
      before: view('v'),
      after: local,
    },
  ]);
  assertDiff(viewModel([local]), viewModel([cascaded]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [{ field: 'checkOption', before: 'local', after: 'cascaded' }],
      before: local,
      after: cascaded,
    },
  ]);
});

test('a view rematerialization is a change, not a removal and an addition', () => {
  const plain = view('v');
  const materialized = view('v', { materialized: true });

  assertDiff(viewModel([plain]), viewModel([materialized]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [{ field: 'materialized', before: false, after: true }],
      before: plain,
      after: materialized,
    },
  ]);
  assertDiff(viewModel([materialized]), viewModel([plain]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [{ field: 'materialized', before: true, after: false }],
      before: materialized,
      after: plain,
    },
  ]);
});

test('a deep-frozen model with views can be diffed', () => {
  const baseline = deepFreeze(viewModel([view('v')]));
  const target = deepFreeze(viewModel([view('v', { definition: 'SELECT 2' })]));

  assert.equal(diff(baseline, target).length, 1);
});

test('added, removed, and changed views are independent copies', () => {
  const added = view('added');
  const target = viewModel([added]);
  const addedChange = diff(model(), target)[0]!;
  assert.equal(addedChange.kind, 'view-added');
  assert.notEqual(addedChange.view, added);

  const removed = view('removed');
  const removedChange = diff(viewModel([removed]), model())[0]!;
  assert.equal(removedChange.kind, 'view-removed');
  assert.notEqual(removedChange.view, removed);

  const before = view('changed');
  const after = view('changed', { definition: 'SELECT 2' });
  const changedChange = diff(viewModel([before]), viewModel([after]))[0]!;
  assert.equal(changedChange.kind, 'view-changed');
  assert.ok(changedChange.kind === 'view-changed');
  assert.notEqual(changedChange.before, before);
  assert.notEqual(changedChange.after, after);
});

const matviewOwner = { kind: 'materialized-view' as const, view: identity('m') };

test('a kept materialized view reports index removals, additions, and changes without a view-changed', () => {
  const before = view('m', {
    materialized: true,
    indexes: [index(['a'], { name: 'm_idx' }), index(['b'], { name: 'm_b_idx' })],
  });
  const after = view('m', {
    materialized: true,
    indexes: [index(['a2'], { name: 'm_idx' }), index(['c'], { name: 'm_c_idx' })],
  });

  assertDiff(viewModel([before]), viewModel([after]), [
    { kind: 'view-index-removed', owner: matviewOwner, index: index(['b'], { name: 'm_b_idx' }) },
    { kind: 'view-index-added', owner: matviewOwner, index: index(['c'], { name: 'm_c_idx' }) },
    {
      kind: 'view-index-changed',
      owner: matviewOwner,
      before: index(['a'], { name: 'm_idx' }),
      after: index(['a2'], { name: 'm_idx' }),
    },
  ]);
});

test("a recreated materialized view's index changes are reported for the plan to suppress", () => {
  const before = view('m', {
    materialized: true,
    definition: 'SELECT 1',
    indexes: [index(['a'], { name: 'm_a_idx' })],
  });
  const after = view('m', {
    materialized: true,
    definition: 'SELECT 2',
    indexes: [index(['b'], { name: 'm_b_idx' })],
  });

  assertDiff(viewModel([before]), viewModel([after]), [
    {
      kind: 'view-changed',
      view: identity('m'),
      changes: [{ field: 'definition', before: 'SELECT 1', after: 'SELECT 2' }],
      before,
      after,
    },
    {
      kind: 'view-index-removed',
      owner: matviewOwner,
      index: index(['a'], { name: 'm_a_idx' }),
    },
    {
      kind: 'view-index-added',
      owner: matviewOwner,
      index: index(['b'], { name: 'm_b_idx' }),
    },
  ]);
});

test('an added or removed materialized view emits no separate index changes', () => {
  const mat = view('m', {
    materialized: true,
    indexes: [index(['a'], { name: 'm_a_idx' })],
  });

  assertDiff(model(), viewModel([mat]), [{ kind: 'view-added', view: mat }]);
  assertDiff(viewModel([mat]), model(), [{ kind: 'view-removed', view: mat }]);
});

test('a table comment appears, changes, and disappears as one comment change', () => {
  const bare = table('users', { columns: [column('id')] });
  const commented = table('users', { columns: [column('id')], comment: 'accounts' });
  const renamed = table('users', { columns: [column('id')], comment: 'people' });
  const target = { kind: 'table', table: identity('users') } as const;

  assertDiff(model(bare), model(commented), [
    { kind: 'comment-changed', target, after: 'accounts' },
  ]);
  assertDiff(model(commented), model(bare), [
    { kind: 'comment-changed', target, before: 'accounts' },
  ]);
  assertDiff(model(commented), model(renamed), [
    { kind: 'comment-changed', target, before: 'accounts', after: 'people' },
  ]);
});

test('a column comment appears and changes as one comment change', () => {
  const bare = table('users', { columns: [column('id'), column('email')] });
  const commented = table('users', {
    columns: [column('id'), column('email', { comment: 'login' })],
  });
  const renamed = table('users', {
    columns: [column('id'), column('email', { comment: 'sign-in' })],
  });
  const target = { kind: 'column', table: identity('users'), column: 'email' } as const;

  assertDiff(model(bare), model(commented), [{ kind: 'comment-changed', target, after: 'login' }]);
  assertDiff(model(commented), model(renamed), [
    { kind: 'comment-changed', target, before: 'login', after: 'sign-in' },
  ]);
});

test('a sequence comment is a comment change, not a sequence change', () => {
  const before = sequence('users_id_seq', { comment: 'keys' });
  const after = sequence('users_id_seq', { comment: 'identifiers' });

  assertDiff(sequenceModel([before]), sequenceModel([after]), [
    {
      kind: 'comment-changed',
      target: { kind: 'sequence', sequence: identity('users_id_seq') },
      before: 'keys',
      after: 'identifiers',
    },
  ]);
});

test('a view comment is a comment change, not a view change', () => {
  const plain = view('active', { comment: 'live rows' });
  const replained = view('active', { comment: 'current rows' });
  const materialized = view('active', { materialized: true, comment: 'live rows' });
  const rematerialized = view('active', { materialized: true, comment: 'cached rows' });

  assertDiff(viewModel([plain]), viewModel([replained]), [
    {
      kind: 'comment-changed',
      target: { kind: 'view', view: identity('active'), materialized: false },
      before: 'live rows',
      after: 'current rows',
    },
  ]);
  assertDiff(viewModel([materialized]), viewModel([rematerialized]), [
    {
      kind: 'comment-changed',
      target: { kind: 'view', view: identity('active'), materialized: true },
      before: 'live rows',
      after: 'cached rows',
    },
  ]);
});

test('an identity comment appears, changes, and disappears as one comment change', () => {
  const named = identity('t_id_seq');
  const identified = (comment?: string) =>
    column('id', {
      type: 'bigint',
      notNull: true,
      identity: columnIdentity({
        sequenceName: named,
        ...(comment === undefined ? {} : { comment }),
      }),
    });
  const target = {
    kind: 'identity-sequence',
    table: identity('t'),
    column: 'id',
    sequenceName: named,
  } as const;

  assertDiff(
    model(table('t', { columns: [identified()] })),
    model(table('t', { columns: [identified('note')] })),
    [{ kind: 'comment-changed', target, after: 'note' }],
  );
  assertDiff(
    model(table('t', { columns: [identified('old')] })),
    model(table('t', { columns: [identified('new')] })),
    [{ kind: 'comment-changed', target, before: 'old', after: 'new' }],
  );
  assertDiff(
    model(table('t', { columns: [identified('old')] })),
    model(table('t', { columns: [identified()] })),
    [{ kind: 'comment-changed', target, before: 'old' }],
  );
  assertDiff(
    model(table('t', { columns: [identified('keep')] })),
    model(table('t', { columns: [identified('keep')] })),
    [],
  );

  // The change carries independent copies of the table and sequence identities.
  const baselineTable = table('t', { columns: [identified('old')] });
  const targetTable = table('t', { columns: [identified('new')] });
  const [change] = diff(model(baselineTable), model(targetTable));
  assert.equal(change?.kind, 'comment-changed');
  if (change?.kind === 'comment-changed' && change.target.kind === 'identity-sequence') {
    assert.notEqual(change.target.table, targetTable);
    assert.notEqual(change.target.sequenceName, targetTable.columns[0]?.identity?.sequenceName);
    assert.equal(Object.hasOwn(change.target, 'comment'), false);
  }
});

test('an identity comment-only change emits no identity change', () => {
  const identityOf = (comment: string) =>
    column('id', {
      type: 'bigint',
      notNull: true,
      identity: columnIdentity({
        sequenceName: identity('t_id_seq'),
        comment,
      }),
    });
  const changes = diff(
    model(table('t', { columns: [identityOf('old')] })),
    model(table('t', { columns: [identityOf('new')] })),
  );

  assert.deepStrictEqual(
    changes.filter((change) => change.kind === 'table-changed'),
    [],
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.kind, 'comment-changed');
});

test('a recreated identity with an unchanged comment emits no comment change', () => {
  const baseline = column('id', {
    type: 'bigint',
    notNull: true,
    identity: columnIdentity({
      sequenceName: identity('t_id_seq'),
      comment: 'keep',
    }),
  });
  const recreated = columnIdentity({
    sequenceName: identity('t_id_seq_v2'),
    comment: 'keep',
  });

  assertDiff(
    model(table('t', { columns: [baseline] })),
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: recreated })],
      }),
    ),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'column-changed',
            name: 'id',
            fields: [],
            identity: { kind: 'recreated', identity: recreated },
          },
        ],
      },
    ],
  );
});

test('a recreated identity with a removed comment emits a removal naming the target sequence', () => {
  const baseline = column('id', {
    type: 'bigint',
    notNull: true,
    identity: columnIdentity({
      sequenceName: identity('t_id_seq'),
      comment: 'old',
    }),
  });
  const recreated = columnIdentity({ sequenceName: identity('t_id_seq_v2') });

  assertDiff(
    model(table('t', { columns: [baseline] })),
    model(
      table('t', {
        columns: [column('id', { type: 'bigint', notNull: true, identity: recreated })],
      }),
    ),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'column-changed',
            name: 'id',
            fields: [],
            identity: { kind: 'recreated', identity: recreated },
          },
        ],
      },
      {
        kind: 'comment-changed',
        target: {
          kind: 'identity-sequence',
          table: identity('t'),
          column: 'id',
          sequenceName: identity('t_id_seq_v2'),
        },
        before: 'old',
      },
    ],
  );
});

test('an unnamed target identity carries the baseline sequence name for a comment change', () => {
  const baseline = column('id', {
    type: 'bigint',
    notNull: true,
    identity: columnIdentity({
      sequenceName: identity('t_id_seq'),
      comment: 'old',
    }),
  });
  const target = column('id', {
    type: 'bigint',
    notNull: true,
    identity: columnIdentity({ comment: 'new' }),
  });

  assertDiff(model(table('t', { columns: [baseline] })), model(table('t', { columns: [target] })), [
    {
      kind: 'comment-changed',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      before: 'old',
      after: 'new',
    },
  ]);
});

test('an added unnamed identity with a comment emits a target without a sequence name', () => {
  const added = columnIdentity({ comment: 'note' });

  assertDiff(
    model(table('t', { columns: [column('id', { type: 'bigint', notNull: true })] })),
    model(
      table('t', { columns: [column('id', { type: 'bigint', notNull: true, identity: added })] }),
    ),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          {
            kind: 'column-changed',
            name: 'id',
            fields: [],
            identity: { kind: 'added', identity: added },
          },
        ],
      },
      {
        kind: 'comment-changed',
        target: { kind: 'identity-sequence', table: identity('t'), column: 'id' },
        after: 'note',
      },
    ],
  );
});

test('a view output-column comment appears, changes, and disappears as one comment change', () => {
  const columns = (comment?: string): ViewOutputColumn[] => [
    { name: 'a', type: 'integer', ...(comment === undefined ? {} : { comment }) },
    { name: 'b', type: 'text' },
  ];
  const target = { kind: 'view-column', view: identity('v'), column: 'a' } as const;

  assertDiff(
    viewModel([view('v', { columns: columns() })]),
    viewModel([view('v', { columns: columns('note') })]),
    [{ kind: 'comment-changed', target, after: 'note' }],
  );
  assertDiff(
    viewModel([view('v', { columns: columns('old') })]),
    viewModel([view('v', { columns: columns('new') })]),
    [{ kind: 'comment-changed', target, before: 'old', after: 'new' }],
  );
  assertDiff(
    viewModel([view('v', { columns: columns('old') })]),
    viewModel([view('v', { columns: columns() })]),
    [{ kind: 'comment-changed', target, before: 'old' }],
  );
  assertDiff(
    viewModel([view('v', { columns: columns('keep') })]),
    viewModel([view('v', { columns: columns('keep') })]),
    [],
  );

  // The change carries an independent copy of the view identity.
  const targetView = view('v', { columns: columns('note') });
  const [change] = diff(viewModel([view('v', { columns: columns() })]), viewModel([targetView]));
  assert.equal(change?.kind, 'comment-changed');
  if (change?.kind === 'comment-changed' && change.target.kind === 'view-column') {
    assert.notEqual(change.target.view, targetView);
    assert.equal(Object.hasOwn(change.target, 'comment'), false);
  }
});

test('a comment-only view output-column change emits no view change and no columns field', () => {
  const changes = diff(
    viewModel([
      view('v', {
        columns: [
          { name: 'a', type: 'integer', comment: 'old' },
          { name: 'b', type: 'text' },
        ],
      }),
    ]),
    viewModel([
      view('v', {
        columns: [
          { name: 'a', type: 'integer', comment: 'new' },
          { name: 'b', type: 'text' },
        ],
      }),
    ]),
  );

  assert.deepStrictEqual(changes, [
    {
      kind: 'comment-changed',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      before: 'old',
      after: 'new',
    },
  ]);
  assert.equal(
    changes.some((change) => change.kind === 'view-changed'),
    false,
  );
});

test('a view change payload keeps output-column comments on its copies', () => {
  const before = view('v', {
    columns: [{ name: 'a', type: 'integer', comment: 'old' }],
  });
  const after = view('v', {
    definition: 'SELECT 2',
    columns: [
      { name: 'a', type: 'integer', comment: 'new' },
      { name: 'b', type: 'text' },
    ],
  });

  assertDiff(viewModel([before]), viewModel([after]), [
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [
        { field: 'definition', before: 'SELECT 1', after: 'SELECT 2' },
        {
          field: 'columns',
          before: [{ name: 'a', type: 'integer', comment: 'old' }],
          after: [
            { name: 'a', type: 'integer', comment: 'new' },
            { name: 'b', type: 'text' },
          ],
        },
      ],
      before: view('v', { columns: [{ name: 'a', type: 'integer', comment: 'old' }] }),
      after: view('v', {
        definition: 'SELECT 2',
        columns: [
          { name: 'a', type: 'integer', comment: 'new' },
          { name: 'b', type: 'text' },
        ],
      }),
    },
    {
      kind: 'comment-changed',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      before: 'old',
      after: 'new',
    },
  ]);
});

test('identity and view-column comment targets sort by relation, kind, and column', () => {
  const identified = (comment: string) =>
    column('id', {
      type: 'bigint',
      notNull: true,
      identity: columnIdentity({
        sequenceName: identity('t_id_seq'),
        comment,
      }),
    });
  const viewColumnsWithComments = (suffix: string): ViewOutputColumn[] => [
    { name: 'b', type: 'text', comment: `b${suffix}` },
    { name: 'a', type: 'integer', comment: `a${suffix}` },
  ];
  const baseline = {
    tables: [
      table('t', { columns: [column('c', { comment: 'old' }), identified('old')] }),
      table('a', {
        columns: [
          column('id', {
            type: 'bigint',
            notNull: true,
            identity: columnIdentity({ sequenceName: identity('a_id_seq'), comment: 'old' }),
          }),
        ],
      }),
    ],
    sequences: [],
    views: [view('v', { comment: 'old', columns: viewColumnsWithComments('') })],
    extensions: [],
  };
  const target = {
    tables: [
      table('t', { columns: [column('c', { comment: 'new' }), identified('new')] }),
      table('a', {
        columns: [
          column('id', {
            type: 'bigint',
            notNull: true,
            identity: columnIdentity({ sequenceName: identity('a_id_seq'), comment: 'new' }),
          }),
        ],
      }),
    ],
    sequences: [],
    views: [view('v', { comment: 'new', columns: viewColumnsWithComments('2') })],
    extensions: [],
  };

  assertDiff(baseline, target, [
    {
      kind: 'comment-changed',
      target: {
        kind: 'identity-sequence',
        table: identity('a'),
        column: 'id',
        sequenceName: identity('a_id_seq'),
      },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'column', table: identity('t'), column: 'c' },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'view', view: identity('v'), materialized: false },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'view-column', view: identity('v'), column: 'a' },
      before: 'a',
      after: 'a2',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'view-column', view: identity('v'), column: 'b' },
      before: 'b',
      after: 'b2',
    },
  ]);
});

test('a comment-only change on a constraint or index never recreates it', () => {
  const constraint = (comment: string) => ({
    primaryKey: { name: 't_pkey', columns: ['id'], comment },
    foreignKeys: [
      foreignKey(['id'], identity('u'), {
        name: 't_fkey',
        referencedColumns: ['id'],
        comment,
      }),
    ],
    uniqueConstraints: [uniqueConstraint(['id'], { name: 't_key', comment })],
    checkConstraints: [checkConstraint('id > 0', { name: 't_check', comment })],
    indexes: [index(['id'], { name: 't_idx', comment })],
  });
  const baseline = table('t', { columns: [column('id')], ...constraint('old') });
  const target = table('t', { columns: [column('id')], ...constraint('new') });

  assertDiff(model(baseline), model(target), [
    {
      kind: 'comment-changed',
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('id > 0', { name: 't_check' }),
      },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'foreign-key',
        table: identity('t'),
        foreignKey: foreignKey(['id'], identity('u'), {
          name: 't_fkey',
          referencedColumns: ['id'],
        }),
      },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'index', table: identity('t'), index: index(['id'], { name: 't_idx' }) },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'primary-key',
        table: identity('t'),
        primaryKey: { name: 't_pkey', columns: ['id'] },
      },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['id'], { name: 't_key' }),
      },
      before: 'old',
      after: 'new',
    },
  ]);
});

test('a structurally changed constraint reports its unchanged comment as an addition', () => {
  // A constraint's identity is structural — a check constraint's expression, a unique
  // constraint's columns — so a structural change reads as absent from the baseline in the
  // comment pass: the comment change is an addition (`before` omitted) even though the model
  // held the same comment before. The recreate site's terminal dedupe still yields one step.
  const baseline = table('t', {
    columns: [column('a'), column('b')],
    uniqueConstraints: [uniqueConstraint(['a'], { name: 't_a_key', comment: 'uq' })],
    checkConstraints: [checkConstraint('a > 0', { name: 't_check', comment: 'ck' })],
  });
  const target = table('t', {
    columns: [column('a'), column('b')],
    uniqueConstraints: [uniqueConstraint(['a', 'b'], { name: 't_a_key', comment: 'uq' })],
    checkConstraints: [checkConstraint('a > 1', { name: 't_check', comment: 'ck' })],
  });

  assertDiff(model(baseline), model(target), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'unique-constraint-removed',
          uniqueConstraint: uniqueConstraint(['a'], { name: 't_a_key', comment: 'uq' }),
        },
        {
          kind: 'unique-constraint-added',
          uniqueConstraint: uniqueConstraint(['a', 'b'], { name: 't_a_key', comment: 'uq' }),
        },
        {
          kind: 'check-constraint-removed',
          checkConstraint: checkConstraint('a > 0', { name: 't_check', comment: 'ck' }),
        },
        {
          kind: 'check-constraint-added',
          checkConstraint: checkConstraint('a > 1', { name: 't_check', comment: 'ck' }),
        },
      ],
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 1', { name: 't_check' }),
      },
      after: 'ck',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['a', 'b'], { name: 't_a_key' }),
      },
      after: 'uq',
    },
  ]);
});

test('equal comments on every member emit nothing', () => {
  const build = () =>
    table('t', {
      columns: [column('id', { comment: 'key' }), column('email', { comment: 'login' })],
      comment: 'accounts',
      primaryKey: { name: 't_pkey', columns: ['id'], comment: 'pk' },
      foreignKeys: [
        foreignKey(['id'], identity('u'), {
          name: 't_fkey',
          referencedColumns: ['id'],
          comment: 'fk',
        }),
      ],
      uniqueConstraints: [uniqueConstraint(['email'], { name: 't_key', comment: 'uq' })],
      checkConstraints: [checkConstraint('id > 0', { comment: 'ck' })],
      indexes: [index(['email'], { name: 't_idx', comment: 'idx' })],
    });

  assertDiff(model(build()), model(build()), []);
});

test('an added table reports one comment change per commented member', () => {
  const added = table('users', {
    columns: [column('id', { type: 'integer', comment: 'key' }), column('email')],
    comment: 'accounts',
    primaryKey: { name: 'users_pkey', columns: ['id'], comment: 'pk' },
    foreignKeys: [
      foreignKey(['email'], identity('profiles'), {
        name: 'users_email_fkey',
        referencedColumns: ['email'],
        comment: 'fk',
      }),
    ],
    uniqueConstraints: [uniqueConstraint(['email'], { name: 'users_email_key', comment: 'uq' })],
    checkConstraints: [checkConstraint("email <> ''", { comment: 'ck' })],
    indexes: [index(['email'], { name: 'users_email_idx', comment: 'idx' })],
  });

  assertDiff(model(), model(added), [
    { kind: 'table-added', table: added },
    {
      kind: 'comment-changed',
      target: {
        kind: 'check-constraint',
        table: identity('users'),
        checkConstraint: checkConstraint("email <> ''"),
      },
      after: 'ck',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'column', table: identity('users'), column: 'id' },
      after: 'key',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'foreign-key',
        table: identity('users'),
        foreignKey: foreignKey(['email'], identity('profiles'), {
          name: 'users_email_fkey',
          referencedColumns: ['email'],
        }),
      },
      after: 'fk',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'index',
        table: identity('users'),
        index: index(['email'], { name: 'users_email_idx' }),
      },
      after: 'idx',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'primary-key',
        table: identity('users'),
        primaryKey: { name: 'users_pkey', columns: ['id'] },
      },
      after: 'pk',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'table', table: identity('users') },
      after: 'accounts',
    },
    {
      kind: 'comment-changed',
      target: {
        kind: 'unique-constraint',
        table: identity('users'),
        uniqueConstraint: uniqueConstraint(['email'], { name: 'users_email_key' }),
      },
      after: 'uq',
    },
  ]);
});

test('a removed commented entity emits no comment change', () => {
  const removed = table('users', {
    columns: [column('id', { comment: 'key' })],
    comment: 'accounts',
    indexes: [index(['id'], { name: 'users_id_idx', comment: 'idx' })],
  });

  assertDiff(model(removed), model(), [{ kind: 'table-removed', table: removed }]);
  assertDiff(sequenceModel([sequence('gone', { comment: 'old' })]), sequenceModel([]), [
    { kind: 'sequence-removed', sequence: sequence('gone') },
  ]);
  assertDiff(viewModel([view('gone', { comment: 'old' })]), viewModel([]), [
    { kind: 'view-removed', view: view('gone', { comment: 'old' }) },
  ]);
});

test('comment changes come last, after table, sequence, and view changes, in target order', () => {
  const baseline: Model = {
    tables: [
      table('t', { columns: [column('id')] }),
      table('u', { columns: [column('id')], comment: 'old u' }),
    ],
    sequences: [sequence('s', { comment: 'old s' })],
    views: [view('v', { comment: 'old v' })],
    extensions: [],
  };
  const target: Model = {
    tables: [
      table('t', { columns: [column('id'), column('extra')] }),
      table('u', { columns: [column('id')], comment: 'new u' }),
    ],
    sequences: [sequence('s', { cache: '2', comment: 'new s' })],
    views: [view('v', { definition: 'SELECT 2', comment: 'new v' })],
    extensions: [],
  };

  assertDiff(baseline, target, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'column-added', column: column('extra') }],
    },
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [{ field: 'cache', before: '1', after: '2' }],
    },
    {
      kind: 'view-changed',
      view: identity('v'),
      changes: [{ field: 'definition', before: 'SELECT 1', after: 'SELECT 2' }],
      before: view('v', { comment: 'old v' }),
      after: view('v', { definition: 'SELECT 2', comment: 'new v' }),
    },
    {
      kind: 'comment-changed',
      target: { kind: 'sequence', sequence: identity('s') },
      before: 'old s',
      after: 'new s',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'table', table: identity('u') },
      before: 'old u',
      after: 'new u',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'view', view: identity('v'), materialized: false },
      before: 'old v',
      after: 'new v',
    },
  ]);
});

test('comment changes sort by each target identity, not by model insertion order', () => {
  // Every target key carries its member identity — an index name or structure, a unique
  // constraint's columns, a foreign key's columns and referenced table, a view identity — so
  // the comment group sorts by that key even when the model holds the entries in another
  // order. Named index twins with one structure stay distinct because they key by name, and
  // differently structured unnamed indexes stay distinct because they key by structure.
  const indexes = (suffix: string) =>
    table('t', {
      columns: [column('a'), column('b'), column('c')],
      indexes: [
        index(['b'], { comment: `two${suffix}` }),
        index(['a'], { comment: `one${suffix}` }),
        index(['c'], { name: 't_c1', comment: `three${suffix}` }),
        index(['c'], { name: 't_c2', comment: `four${suffix}` }),
      ],
    });

  assertDiff(model(indexes('')), model(indexes('2')), [
    {
      kind: 'comment-changed',
      target: { kind: 'index', table: identity('t'), index: index(['c'], { name: 't_c1' }) },
      before: 'three',
      after: 'three2',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'index', table: identity('t'), index: index(['c'], { name: 't_c2' }) },
      before: 'four',
      after: 'four2',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'index', table: identity('t'), index: index(['a']) },
      before: 'one',
      after: 'one2',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'index', table: identity('t'), index: index(['b']) },
      before: 'two',
      after: 'two2',
    },
  ]);

  const parent = table('p', { columns: [column('id')] });
  const constraints = (suffix: string) =>
    table('t', {
      columns: [column('a'), column('b')],
      uniqueConstraints: [
        uniqueConstraint(['b'], { comment: `u${suffix}` }),
        uniqueConstraint(['a'], { comment: `u${suffix}` }),
      ],
      foreignKeys: [
        foreignKey(['b'], identity('p'), { referencedColumns: ['id'], comment: `f${suffix}` }),
        foreignKey(['a'], identity('p'), { referencedColumns: ['id'], comment: `f${suffix}` }),
      ],
    });
  const views = (suffix: string) => [
    view('vb', { comment: `v${suffix}` }),
    view('va', { comment: `v${suffix}` }),
  ];

  const expected = (suffix: string, before: string) => [
    {
      kind: 'comment-changed' as const,
      target: {
        kind: 'foreign-key' as const,
        table: identity('t'),
        foreignKey: foreignKey(['a'], identity('p'), { referencedColumns: ['id'] }),
      },
      before: `f${before}`,
      after: `f${suffix}`,
    },
    {
      kind: 'comment-changed' as const,
      target: {
        kind: 'foreign-key' as const,
        table: identity('t'),
        foreignKey: foreignKey(['b'], identity('p'), { referencedColumns: ['id'] }),
      },
      before: `f${before}`,
      after: `f${suffix}`,
    },
    {
      kind: 'comment-changed' as const,
      target: {
        kind: 'unique-constraint' as const,
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['a']),
      },
      before: `u${before}`,
      after: `u${suffix}`,
    },
    {
      kind: 'comment-changed' as const,
      target: {
        kind: 'unique-constraint' as const,
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b']),
      },
      before: `u${before}`,
      after: `u${suffix}`,
    },
    {
      kind: 'comment-changed' as const,
      target: { kind: 'view' as const, view: identity('va'), materialized: false },
      before: `v${before}`,
      after: `v${suffix}`,
    },
    {
      kind: 'comment-changed' as const,
      target: { kind: 'view' as const, view: identity('vb'), materialized: false },
      before: `v${before}`,
      after: `v${suffix}`,
    },
  ];

  assertDiff(
    viewModel(views('old'), constraints('old'), parent),
    viewModel(views('new'), constraints('new'), parent),
    expected('new', 'old'),
  );
});

test('extensions report additions, removals, and value-carrying schema changes by name', () => {
  const removed = extension('a_gone', { schema: 'old' });
  const movedBefore = extension('moved', { schema: 'hs1' });
  const movedAfter = extension('moved', { schema: 'hs2' });
  const added = extension('z_new');

  // The target's added and changed identities and the baseline's removed identity merge-walk
  // by name, so each category keeps its own name order while the walk interleaves them.
  assertDiff(extensionModel([movedBefore, removed]), extensionModel([movedAfter, added]), [
    { kind: 'extension-removed', extension: removed },
    {
      kind: 'extension-changed',
      extension: { name: 'moved' },
      changes: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
    },
    { kind: 'extension-added', extension: added },
  ]);
});

test('an added extension that sorts before a baseline extension reports in the merge walk', () => {
  // The added identity sorts first, so the merge walk takes its added branch before the shared
  // identity; the trailing loop alone would not exercise it.
  assertDiff(
    extensionModel([extension('moved')]),
    extensionModel([extension('added'), extension('moved')]),
    [{ kind: 'extension-added', extension: extension('added') }],
  );
});

test('an extension comment sorts before a schema-qualified comment by its empty schema slot', () => {
  // The key's empty schema slot sorts the extension before every qualified relation, even one
  // whose schema starts with an uppercase letter.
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

  assertDiff(baseline, target, [
    {
      kind: 'comment-changed',
      target: { kind: 'extension', extension: { name: 'hstore' } },
      before: 'old',
      after: 'new',
    },
    {
      kind: 'comment-changed',
      target: { kind: 'table', table: identity('t', 'A') },
      before: 'old',
      after: 'new',
    },
  ]);
});

test('a schema-only extension change carries no comment change', () => {
  assertDiff(
    extensionModel([extension('hstore', { schema: 'hs1' })]),
    extensionModel([extension('hstore', { schema: 'hs2' })]),
    [
      {
        kind: 'extension-changed',
        extension: { name: 'hstore' },
        changes: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
      },
    ],
  );
});

test('an extension comment change, addition, and removal are separate comment changes', () => {
  assertDiff(
    extensionModel([
      extension('a', { comment: 'one' }),
      extension('b', { comment: 'two' }),
      extension('c'),
    ]),
    extensionModel([
      extension('a', { comment: 'uno' }),
      extension('b'),
      extension('c', { comment: 'three' }),
    ]),
    [
      {
        kind: 'comment-changed',
        target: { kind: 'extension', extension: { name: 'a' } },
        before: 'one',
        after: 'uno',
      },
      {
        kind: 'comment-changed',
        target: { kind: 'extension', extension: { name: 'b' } },
        before: 'two',
      },
      {
        kind: 'comment-changed',
        target: { kind: 'extension', extension: { name: 'c' } },
        after: 'three',
      },
    ],
  );
});

test('a comment-only extension change emits only its comment change', () => {
  assertDiff(
    extensionModel([extension('hstore', { comment: 'old' })]),
    extensionModel([extension('hstore', { comment: 'new' })]),
    [
      {
        kind: 'comment-changed',
        target: { kind: 'extension', extension: { name: 'hstore' } },
        before: 'old',
        after: 'new',
      },
    ],
  );
});

test('an added extension reports its comment as an addition', () => {
  const added = extension('pgcrypto', { comment: 'crypto' });

  assertDiff(extensionModel([]), extensionModel([added]), [
    { kind: 'extension-added', extension: added },
    {
      kind: 'comment-changed',
      target: { kind: 'extension', extension: { name: 'pgcrypto' } },
      after: 'crypto',
    },
  ]);
});

test('a removed extension emits no comment change', () => {
  const removed = extension('citext', { comment: 'old' });

  assertDiff(extensionModel([removed]), extensionModel([]), [
    { kind: 'extension-removed', extension: removed },
  ]);
});

test('extension changes follow view changes and precede comment changes', () => {
  assertDiff(
    {
      tables: [],
      sequences: [],
      views: [view('gone')],
      extensions: [extension('hstore', { schema: 'hs1', comment: 'old' })],
    },
    {
      tables: [],
      sequences: [],
      views: [view('new')],
      extensions: [extension('hstore', { schema: 'hs2', comment: 'new' })],
    },
    [
      { kind: 'view-removed', view: view('gone') },
      { kind: 'view-added', view: view('new') },
      {
        kind: 'extension-changed',
        extension: { name: 'hstore' },
        changes: [{ field: 'schema', before: 'hs1', after: 'hs2' }],
      },
      {
        kind: 'comment-changed',
        target: { kind: 'extension', extension: { name: 'hstore' } },
        before: 'old',
        after: 'new',
      },
    ],
  );
});

test('a notNullComment-only change is one comment change on the not-null target', () => {
  const bare = table('users', { columns: [column('email', { notNull: true })] });
  const commented = table('users', {
    columns: [column('email', { notNull: true, notNullComment: 'login' })],
  });
  const changed = table('users', {
    columns: [column('email', { notNull: true, notNullComment: 'sign-in' })],
  });
  const target = {
    kind: 'not-null',
    table: identity('users'),
    column: { name: 'email', type: 'text', notNull: true },
  } as const;

  assertDiff(model(bare), model(commented), [{ kind: 'comment-changed', target, after: 'login' }]);
  assertDiff(model(commented), model(bare), [{ kind: 'comment-changed', target, before: 'login' }]);
  assertDiff(model(commented), model(changed), [
    { kind: 'comment-changed', target, before: 'login', after: 'sign-in' },
  ]);
});

test('an index expression, clause, or INCLUDE list is a structural difference', () => {
  const columns = [column('a'), column('b'), column('c')];
  const base: Index = { name: 't_idx', unique: false, columns: ['a'] };
  const variants: readonly Index[] = [
    { ...base, columns: [{ expression: 'lower(a)' }] },
    { ...base, include: ['b'] },
    { ...base, where: 'a > 0' },
  ];

  for (const after of variants) {
    assertDiff(
      model(table('t', { columns, indexes: [base] })),
      model(table('t', { columns, indexes: [after] })),
      [
        {
          kind: 'table-changed',
          table: identity('t'),
          changes: [{ kind: 'index-changed', before: base, after }],
        },
      ],
    );
  }

  for (const same of variants) {
    assertDiff(
      model(table('t', { columns, indexes: [same] })),
      model(table('t', { columns, indexes: [{ ...same, concurrently: true }] })),
      [],
    );
  }
});

test('index element order is semantic and unnamed expression indexes pair by full structure', () => {
  const columns = [column('a'), column('b')];
  const expression = { expression: 'lower(b)' } as const;
  const before: Index = { unique: false, columns: ['a', expression] };
  const reordered: Index = { unique: false, columns: [expression, 'a'] };

  assertDiff(
    model(table('t', { columns, indexes: [before] })),
    model(table('t', { columns, indexes: [reordered] })),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [{ kind: 'index-changed', before, after: reordered }],
      },
    ],
  );
  assertDiff(
    model(table('t', { columns, indexes: [before] })),
    model(table('t', { columns, indexes: [before] })),
    [],
  );
});

test('an expression index rename removes then adds its full shape', () => {
  const columns = [column('a'), column('b')];
  const before: Index = {
    name: 'old_idx',
    unique: false,
    columns: ['a', { expression: 'lower(b)' }],
    include: ['b'],
    where: 'a > 0',
  };
  const after: Index = { ...before, name: 'new_idx' };

  assertDiff(
    model(table('t', { columns, indexes: [before] })),
    model(table('t', { columns, indexes: [after] })),
    [
      {
        kind: 'table-changed',
        table: identity('t'),
        changes: [
          { kind: 'index-removed', index: before },
          { kind: 'index-added', index: after },
        ],
      },
    ],
  );
});

/** A grant with the given grantee and privilege spelling. */
const grant = (grantee: string, privileges: readonly string[] | 'ALL') => ({ grantee, privileges });

/** A table payload carrying an owner and a grant list. */
const ownedTable = (
  name: string,
  fields: {
    readonly owner?: string;
    readonly privileges?: readonly ReturnType<typeof grant>[];
  } = {},
) => ({ ...table(name), ...fields });

test('a table owner change reports the owner-changed member', () => {
  const before = model(ownedTable('t', { owner: 'postgres' }));
  const after = model(ownedTable('t', { owner: 'Priv App User' }));

  assertDiff(before, after, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'owner-changed', before: 'postgres', after: 'Priv App User' }],
    },
  ]);
  assertDiff(after, before, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'owner-changed', before: 'Priv App User', after: 'postgres' }],
    },
  ]);
  assertDiff(after, after, []);
});

test('a table privileges change reports the privileges-changed member', () => {
  const before = model(ownedTable('t', { privileges: [grant('app_user', ['SELECT'])] }));
  const after = model(
    ownedTable('t', { privileges: [grant('app_user', ['SELECT']), grant('PUBLIC', 'ALL')] }),
  );

  assertDiff(before, after, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'privileges-changed',
          before: [grant('app_user', ['SELECT'])],
          after: [grant('PUBLIC', 'ALL'), grant('app_user', ['SELECT'])],
        },
      ],
    },
  ]);
  assertDiff(after, after, []);
});

test('canonical grant order makes source order irrelevant and ALL distinct from a list', () => {
  const first = model(
    ownedTable('t', { privileges: [grant('b', ['SELECT']), grant('a', ['UPDATE'])] }),
  );
  const second = model(
    ownedTable('t', { privileges: [grant('a', ['UPDATE']), grant('b', ['SELECT'])] }),
  );
  assertDiff(first, second, []);

  const all = model(ownedTable('t', { privileges: [grant('a', 'ALL')] }));
  const explicit = model(
    ownedTable('t', { privileges: [grant('a', ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])] }),
  );
  assertDiff(all, explicit, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'privileges-changed',
          before: [grant('a', 'ALL')],
          after: [grant('a', ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])],
        },
      ],
    },
  ]);
});

test('a sequence role owner and its privileges report sequence fields', () => {
  const before = sequenceModel([{ ...sequence('s'), owner: 'postgres' }]);
  const after = sequenceModel([
    {
      ...sequence('s'),
      owner: 'Priv App User',
      privileges: [grant('app_user', ['USAGE'])],
    },
  ]);

  assertDiff(before, after, [
    {
      kind: 'sequence-changed',
      sequence: identity('s'),
      changes: [
        { field: 'owner', before: 'postgres', after: 'Priv App User' },
        { field: 'privileges', after: [grant('app_user', ['USAGE'])] },
      ],
    },
  ]);
});

test('default privileges are one canonical entry after extension changes', () => {
  const scope = (kind: 'grant' | 'revoke', privileges: readonly string[] | 'ALL') => ({
    roles: ['postgres'],
    schemas: ['app'],
    objectType: 'table' as const,
    kind,
    grants: [grant('app_user', privileges)],
  });
  const baseline = { ...model(), defaultPrivileges: [scope('grant', ['SELECT'])] };
  const target = {
    ...model(),
    defaultPrivileges: [scope('revoke', 'ALL'), scope('grant', ['SELECT'])],
  };

  assertDiff(baseline, target, [
    {
      kind: 'default-privileges-changed',
      before: [scope('grant', ['SELECT'])],
      after: [scope('revoke', 'ALL'), scope('grant', ['SELECT'])],
    },
  ]);
  assertDiff(target, { ...target, defaultPrivileges: [...target.defaultPrivileges].reverse() }, []);
  assertDiff(baseline, baseline, []);
});

test('a removed default-privilege scope is carried on the before side', () => {
  const before = {
    roles: ['postgres'],
    objectType: 'table' as const,
    kind: 'grant' as const,
    grants: [{ grantee: 'app_user', privileges: ['select'] }],
  };
  const baseline = { ...model(), defaultPrivileges: [before] };

  // Untyped expected payload: the change must carry both sides, so a plan can revoke what the
  // target no longer declares instead of emitting zero steps.
  assert.deepStrictEqual(diff(baseline, model()), [
    { kind: 'default-privileges-changed', before: [before], after: [] },
  ]);
});

test('owner and privileges follow persistence in the changed table order', () => {
  const before = ownedTable('t', { owner: 'postgres', privileges: [grant('a', ['SELECT'])] });
  const after = {
    ...ownedTable('t', {
      owner: 'app',
      privileges: [grant('a', ['SELECT']), grant('b', ['UPDATE'])],
    }),
    persistence: 'unlogged' as const,
  };

  const changes = diff(model(before), model(after));
  assert.equal(changes.length, 1);
  assert.equal(changes[0]!.kind, 'table-changed');
  if (changes[0]!.kind !== 'table-changed') throw new Error('expected a changed table');
  assert.deepStrictEqual(
    changes[0]!.changes.map((change) => change.kind),
    ['persistence-changed', 'owner-changed', 'privileges-changed'],
  );
});

test('changed owner and privilege payloads are independent copies', () => {
  const privileges = [grant('app_user', ['SELECT'])];
  const before = model(ownedTable('t', { owner: 'postgres', privileges }));
  const after = model(
    ownedTable('t', { owner: 'app', privileges: [grant('app_user', ['UPDATE'])] }),
  );
  const changes = diff(before, after);
  assert.equal(changes.length, 1);
  const changed = changes[0]!;
  if (changed.kind !== 'table-changed') throw new Error('expected a changed table');
  const ownerChange = changed.changes[0]!;
  const privilegeChange = changed.changes[1]!;
  assert.equal(ownerChange.kind, 'owner-changed');
  assert.equal(privilegeChange.kind, 'privileges-changed');
  if (privilegeChange.kind !== 'privileges-changed') throw new Error('expected privileges');
  assert.notStrictEqual(privilegeChange.before, privileges);
  assert.notStrictEqual(privilegeChange.before![0], privileges[0]);
  assert.notStrictEqual(privilegeChange.before![0]!.privileges, privileges[0]!.privileges);
});

test('policy changes follow index changes in name order with row-level security last', () => {
  const beforeAlpha = policy('alpha', { using: 'id > 1' });
  const beforeZeta = policy('zeta', { using: 'id > 2' });
  const afterAlpha = policy('alpha', { using: 'id > 10' });
  const afterBeta = policy('beta', { command: 'select', roles: ['reader'] });
  const baseline = table('t', {
    columns: [column('id')],
    indexes: [index(['id'], { name: 't_id_idx' })],
    policies: [beforeZeta, beforeAlpha],
    rowLevelSecurity: { enabled: false, forced: true },
  });
  const target = table('t', {
    columns: [column('id')],
    indexes: [index(['id'], { name: 't_id_idx', unique: true })],
    policies: [afterBeta, afterAlpha],
    rowLevelSecurity: { enabled: true, forced: true },
    persistence: 'unlogged',
  });

  const changes = diff(model(baseline), model(target));
  assert.equal(changes.length, 1);
  const changed = changes[0]!;
  if (changed.kind !== 'table-changed') throw new Error('expected a changed table');
  assert.deepStrictEqual(
    changed.changes.map((entry) => entry.kind),
    [
      'index-changed',
      'policy-changed',
      'policy-added',
      'policy-removed',
      'row-level-security-changed',
      'persistence-changed',
    ],
  );
  assert.deepStrictEqual(changed.changes.slice(1, 4), [
    { kind: 'policy-changed', before: beforeAlpha, after: afterAlpha, inPlace: true },
    { kind: 'policy-added', policy: afterBeta },
    { kind: 'policy-removed', policy: beforeZeta },
  ]);
  assert.deepStrictEqual(changed.changes[4], {
    kind: 'row-level-security-changed',
    before: { enabled: false, forced: true },
    after: { enabled: true, forced: true },
  });
});

test('a policy-only change never recreates the table or changes other member equality', () => {
  const before = policy('p', { using: 'id > 0' });
  const after = policy('p', { using: 'id > 1' });
  const baseline = table('t', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    policies: [before],
    rowLevelSecurity: { enabled: true, forced: false },
  });
  const target = table('t', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    policies: [after],
    rowLevelSecurity: { enabled: true, forced: false },
  });

  assert.deepStrictEqual(diff(model(baseline), model(target)), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'policy-changed', before, after, inPlace: true }],
    },
  ]);

  // A rename is a removal plus an addition, never a change to one policy.
  const renamed = diff(
    model(baseline),
    model(
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true })],
        primaryKey: { name: 't_pkey', columns: ['id'] },
        policies: [policy('q', { using: 'id > 0' })],
        rowLevelSecurity: { enabled: true, forced: false },
      }),
    ),
  );
  assert.deepStrictEqual(renamed, [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        { kind: 'policy-removed', policy: before },
        { kind: 'policy-added', policy: policy('q', { using: 'id > 0' }) },
      ],
    },
  ]);
});

/** The sole inner change for a table whose only difference is one policy. */
const onlyPolicyChange = (before: Policy, after: Policy): TableChange => {
  const changes = diff(
    model(table('t', { policies: [before] })),
    model(table('t', { policies: [after] })),
  );
  assert.equal(changes.length, 1);
  const outer = changes[0]!;
  if (outer.kind !== 'table-changed') throw new Error('expected a changed table');
  assert.equal(outer.changes.length, 1);
  const inner = outer.changes[0]!;
  if (inner.kind !== 'policy-changed')
    throw new Error(`expected a policy change, got ${inner.kind}`);
  return inner;
};

test('a legal name/command/permissive-preserving policy rewrite is marked in place', () => {
  const cases: ReadonlyArray<{ label: string; before: Policy; after: Policy }> = [
    {
      label: 'all: roles, USING and WITH CHECK all change',
      before: policy('p', {
        roles: ['reader'],
        using: 'id > 0',
        withCheck: 'id < 100',
      }),
      after: policy('p', {
        roles: ['writer'],
        using: 'id > 1',
        withCheck: 'id < 200',
      }),
    },
    {
      label: 'update: roles, USING and WITH CHECK all change',
      before: policy('p', {
        command: 'update',
        roles: ['reader'],
        using: 'id > 0',
        withCheck: 'id < 100',
      }),
      after: policy('p', {
        command: 'update',
        roles: ['writer'],
        using: 'id > 1',
        withCheck: 'id < 200',
      }),
    },
    {
      label: 'select: roles and USING change (no WITH CHECK)',
      before: policy('p', { command: 'select', roles: ['reader'], using: 'id > 0' }),
      after: policy('p', { command: 'select', roles: ['writer'], using: 'id > 1' }),
    },
    {
      label: 'delete: roles and USING change (no WITH CHECK)',
      before: policy('p', { command: 'delete', roles: ['reader'], using: 'id > 0' }),
      after: policy('p', { command: 'delete', roles: ['writer'], using: 'id > 1' }),
    },
    {
      label: 'insert: roles and WITH CHECK change (no USING)',
      before: policy('p', { command: 'insert', roles: ['reader'], withCheck: 'id < 100' }),
      after: policy('p', { command: 'insert', roles: ['writer'], withCheck: 'id < 200' }),
    },
  ];

  for (const { label, before, after } of cases) {
    assert.deepStrictEqual(
      onlyPolicyChange(before, after),
      { kind: 'policy-changed', before, after, inPlace: true },
      label,
    );
  }
});

test('policy changes outside the in-place boundary keep the exact non-in-place bytes', () => {
  const cases: ReadonlyArray<{ label: string; before: Policy; after: Policy }> = [
    {
      label: 'command change',
      before: policy('p', { using: 'id > 0' }),
      after: policy('p', { command: 'select', using: 'id > 1' }),
    },
    {
      label: 'permissive change',
      before: policy('p', { using: 'id > 0' }),
      after: policy('p', { permissive: false, using: 'id > 1' }),
    },
    {
      label: 'USING removal',
      before: policy('p', { using: 'id > 0' }),
      after: policy('p', {}),
    },
    {
      label: 'WITH CHECK removal',
      before: policy('p', { withCheck: 'id < 100' }),
      after: policy('p', {}),
    },
    {
      label: 'INSERT with USING is illegal',
      before: policy('p', { command: 'insert', withCheck: 'id < 100' }),
      after: policy('p', { command: 'insert', using: 'id > 1', withCheck: 'id < 200' }),
    },
    {
      label: 'SELECT with WITH CHECK is illegal',
      before: policy('p', { command: 'select', using: 'id > 0' }),
      after: policy('p', { command: 'select', using: 'id > 1', withCheck: 'id < 200' }),
    },
    {
      label: 'DELETE with WITH CHECK is illegal',
      before: policy('p', { command: 'delete', using: 'id > 0' }),
      after: policy('p', { command: 'delete', using: 'id > 1', withCheck: 'id < 200' }),
    },
  ];

  for (const { label, before, after } of cases) {
    const change = onlyPolicyChange(before, after);
    assert.equal('inPlace' in change, false, label);
    assert.deepStrictEqual(change, { kind: 'policy-changed', before, after }, label);
    assert.equal(
      JSON.stringify(change),
      JSON.stringify({ kind: 'policy-changed', before, after }),
      label,
    );
  }

  // A rename never becomes a matched pair, so it cannot carry an in-place marker either.
  const before = policy('p', { using: 'id > 0' });
  const renamed = diff(
    model(table('t', { policies: [before] })),
    model(table('t', { policies: [policy('q', { using: 'id > 1' })] })),
  );
  assert.equal(renamed.length, 1);
  const outer = renamed[0]!;
  if (outer.kind !== 'table-changed') throw new Error('expected a changed table');
  assert.deepStrictEqual(outer.changes, [
    { kind: 'policy-removed', policy: before },
    { kind: 'policy-added', policy: policy('q', { using: 'id > 1' }) },
  ]);
});

test('a partitioning descriptor change is one partition-changed carrying both sides', () => {
  const before = table('t', {
    columns: [column('id', { type: 'integer' })],
    partition: { strategy: 'range', key: ['id'] },
  });
  const after = table('t', {
    columns: [column('id', { type: 'integer' })],
    partition: { strategy: 'list', key: ['id'] },
  });
  assert.deepStrictEqual(diff(model(before), model(after)), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [
        {
          kind: 'partition-changed',
          before: { strategy: 'range', key: ['id'] },
          after: { strategy: 'list', key: ['id'] },
        },
      ],
    },
  ]);

  const removed = diff(
    model(before),
    model(table('t', { columns: [column('id', { type: 'integer' })] })),
  );
  assert.deepStrictEqual(removed[0], {
    kind: 'table-changed',
    table: identity('t'),
    changes: [{ kind: 'partition-changed', before: { strategy: 'range', key: ['id'] } }],
  });
});

test('a membership change carries both parent-and-bound sides', () => {
  const bound = (upper: string) => ({
    kind: 'range' as const,
    lower: [{ kind: 'literal' as const, text: '0' }],
    upper: [{ kind: 'literal' as const, text: upper }],
  });
  const before = table('child', {
    partitionOf: { parent: identity('parent'), bound: bound('10') },
  });
  const after = table('child', {
    partitionOf: { parent: identity('parent'), bound: bound('20') },
  });
  assert.deepStrictEqual(diff(model(before), model(after)), [
    {
      kind: 'table-changed',
      table: identity('child'),
      changes: [
        {
          kind: 'partition-membership-changed',
          before: { parent: identity('parent'), bound: bound('10') },
          after: { parent: identity('parent'), bound: bound('20') },
        },
      ],
    },
  ]);
});

test('detach intent and a plain membership removal each produce one detach finding', () => {
  const attached = table('child', {
    partitionOf: {
      parent: identity('parent'),
      bound: { kind: 'default' },
    },
  });
  const detached = table('child', {
    partitionDetach: { parent: identity('parent'), mode: 'concurrently' },
  });
  assert.deepStrictEqual(diff(model(attached), model(detached)), [
    {
      kind: 'table-changed',
      table: identity('child'),
      changes: [{ kind: 'partition-detach', parent: identity('parent'), mode: 'concurrently' }],
    },
  ]);

  assert.deepStrictEqual(diff(model(attached), model(table('child'))), [
    {
      kind: 'table-changed',
      table: identity('child'),
      changes: [{ kind: 'partition-detach', parent: identity('parent') }],
    },
  ]);
});

test('a refused form on an otherwise unchanged table still produces its finding', () => {
  const marker = {
    form: 'like' as const,
    detail: 'LIKE is not modeled',
    position: { offset: 4, line: 2, column: 3 },
  };
  const before = table('t', { unsupportedForms: [marker] });
  const after = table('t', { unsupportedForms: [marker] });
  assert.deepStrictEqual(diff(model(before), model(after)), [
    {
      kind: 'table-changed',
      table: identity('t'),
      changes: [{ kind: 'unsupported-form', ...marker }],
    },
  ]);

  const added = diff(model(), model(after));
  assert.deepStrictEqual(added, [{ kind: 'table-added', table: after }]);
  assert.deepStrictEqual((added[0] as { table: Table }).table.unsupportedForms, [marker]);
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

test('routines merge-walk by identity and report every structural field in order', () => {
  const baseline = programmableModel({
    routines: [routine('f', { body: '$$ SELECT 1 $$', owner: 'old' })],
  });
  const target = programmableModel({
    routines: [
      routine('f', {
        parameters: [{ mode: 'in', name: 'a', type: 'text' }],
        body: '$$ SELECT 2 $$',
        language: 'sql',
        volatility: 'stable',
        strict: true,
        security: 'definer',
        parallel: 'safe',
        cost: 10,
        rows: 5,
        support: 'public.support',
        set: { search_path: 'public' },
        window: true,
        leakproof: true,
        returnType: 'integer',
        owner: 'new',
        privileges: [{ grantee: 'reader', privileges: ['EXECUTE'], action: 'grant' }],
      }),
    ],
  });
  const changes = diff(baseline, target);
  assert.equal(changes.length, 1);
  const change = changes[0] as Extract<Change, { kind: 'routine-changed' }>;
  assert.deepStrictEqual(
    change.changes.map((field) => field.field),
    [
      'parameters',
      'body',
      'language',
      'volatility',
      'strict',
      'security',
      'parallel',
      'cost',
      'rows',
      'support',
      'set',
      'window',
      'leakproof',
      'returnType',
      'owner',
      'privileges',
    ],
  );
  assert.deepStrictEqual(change.routine, {
    schema: 'public',
    name: 'f',
    args: [],
    kind: 'function',
  });
});

test('a routine replace declaration is not structure', () => {
  assert.deepStrictEqual(
    diff(
      programmableModel({ routines: [routine('f')] }),
      programmableModel({ routines: [routine('f', { replace: true })] }),
    ),
    [],
  );
});

test('routine privileges compare the explicit action', () => {
  const grantMarker = routine('f', {
    privileges: [{ grantee: 'PUBLIC', privileges: ['EXECUTE'], action: 'grant' }],
  });
  const revokeMarker = routine('f', {
    privileges: [{ grantee: 'PUBLIC', privileges: ['EXECUTE'], action: 'revoke' }],
  });
  const changes = diff(
    programmableModel({ routines: [grantMarker] }),
    programmableModel({ routines: [revokeMarker] }),
  );
  assert.equal(changes.length, 1);
  const change = changes[0] as Extract<Change, { kind: 'routine-changed' }>;
  assert.deepStrictEqual(change.changes, [
    {
      field: 'privileges',
      before: [{ grantee: 'PUBLIC', privileges: ['execute'], action: 'grant' }],
      after: [{ grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' }],
    },
  ]);
});

test('triggers and rules merge-walk by table identity and report their fields', () => {
  const baseline = programmableModel({
    tables: [table('t')],
    triggers: [trigger('t', 'tg')],
    rules: [rule('t', 'r')],
  });
  const target = programmableModel({
    tables: [table('t')],
    triggers: [
      trigger('t', 'tg', {
        timing: 'before',
        events: ['update', 'delete'],
        level: 'row',
        function: identity('g'),
        columns: ['a'],
        when: 'true',
        constraint: true,
      }),
    ],
    rules: [rule('t', 'r', { event: 'insert', also: true, where: 'true' })],
  });
  const changes = diff(baseline, target);
  assert.deepStrictEqual(
    changes.map((change) => change.kind),
    ['trigger-changed', 'rule-changed'],
  );
  const triggerChange = changes[0] as Extract<Change, { kind: 'trigger-changed' }>;
  assert.deepStrictEqual(
    triggerChange.changes.map((field) => field.field),
    ['timing', 'events', 'level', 'function', 'columns', 'when', 'constraint'],
  );
  const ruleChange = changes[1] as Extract<Change, { kind: 'rule-changed' }>;
  assert.deepStrictEqual(
    ruleChange.changes.map((field) => field.field),
    ['event', 'also', 'where'],
  );
});

test('a routine argument-type or trigger identity change removes then adds', () => {
  assert.deepStrictEqual(
    diff(
      programmableModel({ routines: [routine('f', { args: ['pg_catalog.int4'] })] }),
      programmableModel({ routines: [routine('f', { args: ['pg_catalog.text'] })] }),
    ).map((change) => change.kind),
    ['routine-removed', 'routine-added'],
  );
  assert.deepStrictEqual(
    diff(
      programmableModel({ triggers: [trigger('t', 'old')] }),
      programmableModel({ triggers: [trigger('t', 'new')] }),
    ).map((change) => change.kind),
    // The merge walk reports the target-only identity where it sorts, before the baseline-only one.
    ['trigger-added', 'trigger-removed'],
  );
});

test('programmable arrays compare independent of source order', () => {
  const one = programmableModel({
    routines: [routine('b'), routine('a')],
    triggers: [trigger('t', 'z'), trigger('t', 'a')],
    rules: [rule('t', 'z'), rule('t', 'a')],
  });
  const two = programmableModel({
    routines: [routine('a'), routine('b')],
    triggers: [trigger('t', 'a'), trigger('t', 'z')],
    rules: [rule('t', 'a'), rule('t', 'z')],
  });
  assert.deepStrictEqual(diff(one, two), []);
});

test('a rule also flag compares by its modeled meaning, so false equals absent', () => {
  assert.deepStrictEqual(
    diff(
      programmableModel({ rules: [rule('t', 'r')] }),
      programmableModel({ rules: [rule('t', 'r', { also: false })] }),
    ),
    [],
  );
});

test('routine, trigger, and rule comments travel through the comment pass', () => {
  const baseline = programmableModel({
    routines: [routine('f', { comment: 'old' })],
    triggers: [trigger('t', 'tg', { comment: 'old' })],
    rules: [rule('t', 'r')],
  });
  const target = programmableModel({
    routines: [routine('f', { comment: 'new' })],
    triggers: [trigger('t', 'tg')],
    rules: [rule('t', 'r', { comment: 'added' })],
  });
  const changes = diff(baseline, target);
  assert.deepStrictEqual(
    changes.map((change) => change.kind),
    ['comment-changed', 'comment-changed', 'comment-changed'],
  );
  const targets = changes.map(
    (change) => (change as Extract<Change, { kind: 'comment-changed' }>).target.kind,
  );
  assert.deepStrictEqual(targets, ['routine', 'rule', 'trigger']);
});
