import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { canonicalPolicies, effectiveIdentity, plan, sequenceTypeBounds } from '@schemamill/core';
import type {
  CheckConstraint,
  Column,
  CommentTarget,
  ConstraintEnforcement,
  ExclusionConstraint,
  Extension,
  ForeignKey,
  Grant,
  Identity,
  IdentityInput,
  Index,
  Model,
  ObjectPrivilegeTarget,
  Plan,
  Policy,
  PrimaryKey,
  RowLevelSecurity,
  Routine,
  Rule,
  Sequence,
  SequenceOwner,
  Step,
  Table,
  TableIdentity,
  TablePersistence,
  Trigger,
  UniqueConstraint,
  UnsupportedFormTarget,
  View,
} from '@schemamill/core';

import { analyzeHazards, importDump, RenderRefusalError, renderSql, sqlRenderer } from './index.ts';
import type { RenderOptions } from './index.ts';

/**
 * Tests for migration SQL rendering: the inline edge cases pin the quoting and statement
 * rules, the golden files pin sixteen whole scenes, and the determinism test pins that only the
 * models' structure — not their array order — reaches the SQL.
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
  persistence?: TablePersistence;
  columns?: readonly Column[];
  primaryKey?: PrimaryKey;
  foreignKeys?: readonly ForeignKey[];
  uniqueConstraints?: readonly UniqueConstraint[];
  checkConstraints?: readonly CheckConstraint[];
  indexes?: readonly Index[];
  policies?: readonly Policy[];
  rowLevelSecurity?: RowLevelSecurity;
  owner?: string;
  privileges?: readonly Grant[];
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
  ...(parts.persistence === undefined ? {} : { persistence: parts.persistence }),
  columns: parts.columns ?? [],
  ...(parts.primaryKey === undefined ? {} : { primaryKey: parts.primaryKey }),
  foreignKeys: parts.foreignKeys ?? [],
  uniqueConstraints: parts.uniqueConstraints ?? [],
  checkConstraints: parts.checkConstraints ?? [],
  indexes: parts.indexes ?? [],
  policies: parts.policies ?? [],
  ...(parts.rowLevelSecurity === undefined ? {} : { rowLevelSecurity: parts.rowLevelSecurity }),
  ...(parts.owner === undefined ? {} : { owner: parts.owner }),
  ...(parts.privileges === undefined ? {} : { privileges: parts.privileges }),
  ...(parts.partition === undefined ? {} : { partition: parts.partition }),
  ...(parts.partitionOf === undefined ? {} : { partitionOf: parts.partitionOf }),
  ...(parts.partitionDetach === undefined ? {} : { partitionDetach: parts.partitionDetach }),
  ...(parts.unsupportedForms === undefined ? {} : { unsupportedForms: parts.unsupportedForms }),
  ...(parts.comment === undefined ? {} : { comment: parts.comment }),
});

/** A unique constraint on `columns`: unnamed unless overridden. */
const uniqueConstraint = (
  columns: readonly string[],
  rest: Partial<Omit<UniqueConstraint, 'columns'>> = {},
): UniqueConstraint => ({ columns, ...rest });

/** A check constraint with `expression`: unnamed unless overridden. */
const checkConstraint = (
  expression: string,
  rest: Partial<Omit<CheckConstraint, 'expression'>> = {},
): CheckConstraint => ({ expression, ...rest });

/** An exclusion constraint on `elements`: unnamed and gist unless overridden. */
const exclusionConstraint = (
  elements: string,
  rest: Partial<Omit<ExclusionConstraint, 'elements'>> = {},
): ExclusionConstraint => ({ elements, ...rest });

/** A non-unique index on `columns`: unnamed and non-concurrent unless overridden. */
const tableIndex = (
  columns: Index['columns'],
  rest: Partial<Omit<Index, 'columns'>> = {},
): Index => ({ unique: false, columns, ...rest });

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

/**
 * The child-side foreign key the in-place enforcement tests flip: `parent_id` referencing
 * `public.parent(id)`, named and enforcing `enforcement` when stated.
 */
const enforcementKey = (
  enforcement: ConstraintEnforcement | undefined,
  rest: Partial<Omit<ForeignKey, 'enforcement'>> = {},
): ForeignKey =>
  foreignKey(['parent_id'], identity('parent'), {
    name: 'child_parent_id_fkey',
    referencedColumns: ['id'],
    ...(enforcement === undefined ? {} : { enforcement }),
    ...rest,
  });

/** The drop and add steps one foreign-key change on `table` decomposes to. */
const foreignKeyPairSteps = (
  before: ForeignKey,
  after: ForeignKey,
  table: TableIdentity = identity('child'),
): readonly [Step, Step] => [
  { kind: 'drop-foreign-key', table, foreignKey: before },
  { kind: 'add-foreign-key', table, foreignKey: after },
];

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

/** A model of the given views, with no tables or sequences unless they are supplied. */
const viewModel = (views: readonly View[], ...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views,
  extensions: [],
});

/** An extension named `name`, installed in `public` unless a schema or fields are given. */
const extension = (
  name: string,
  fields: Partial<Omit<Extension, 'name'>> = {},
  schema = 'public',
): Extension => ({ name, schema, ...fields });

/** A model of the given extensions, with no tables, sequences, or views unless supplied. */
const extensionModel = (extensions: readonly Extension[], ...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views: [],
  extensions,
});

/** A plan of the given steps as one transactional group, for renderer edge cases. */
const planOf = (...steps: readonly Step[]): Plan => ({
  steps,
  groups: steps.length === 0 ? [] : [{ start: 0, end: steps.length, transactional: true }],
});

/** One `drop-table` step, for the partition-guard cases. */
const dropStep = (name: string): Step => ({ kind: 'drop-table', table: identity(name) });

/** Reads the golden file `test/goldens/<name>.sql`, including its trailing newline. */
const golden = (name: string): string =>
  readFileSync(new URL(`../test/goldens/${name}.sql`, import.meta.url), 'utf8');

/**
 * Asserts that planning `baseline` to `target` renders exactly the golden `<name>.sql` for the
 * declared `options`. With no explicit options, the same plan must also render the same bytes at
 * the PostgreSQL 13 floor: a default-drift tripwire over every golden that carries no reset form.
 */
const assertGolden = (
  name: string,
  baseline: Model,
  target: Model,
  options?: RenderOptions,
): void => {
  assert.equal(renderSql(plan(baseline, target), options), golden(name));
  if (options === undefined) {
    assert.equal(
      renderSql(plan(baseline, target), { targetVersion: 13 }),
      golden(name),
      `golden ${name} must render byte-identically at the PostgreSQL 13 floor`,
    );
  }
};

/**
 * The full mixed migration shared by the golden and determinism tests: removed tables with a
 * reference edge, a kept table whose foreign key goes away, a table created with a foreign
 * key, and column, primary-key, and foreign-key changes. `reversed` flips every insertion
 * order without changing the structure.
 */
const mixedScene = (reversed = false) => {
  const order = <T>(values: readonly T[]): T[] => (reversed ? [...values].reverse() : [...values]);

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
    foreignKeys: order([
      foreignKey(['legacy_id'], identity('legacy'), {
        name: 'orders_legacy_id_fkey',
        referencedColumns: ['id'],
      }),
    ]),
  });
  const users = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('name', { type: 'character varying(12)' }),
      column('obsolete', { type: 'integer' }),
      column('group_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'users_pkey', columns: ['id'] },
    foreignKeys: order([
      foreignKey(['obsolete'], identity('legacy'), {
        name: 'users_obsolete_fkey',
        referencedColumns: ['id'],
      }),
      foreignKey(['group_id'], identity('groups'), {
        name: 'users_group_id_fkey',
        referencedColumns: ['id'],
      }),
    ]),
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
    foreignKeys: order([
      foreignKey(['user_id'], identity('users'), {
        name: 'sessions_user_id_fkey',
        referencedColumns: ['id'],
      }),
    ]),
  });
  const usersTarget = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('name'),
      column('group_id', { type: 'integer' }),
      column('email'),
    ],
    primaryKey: { columns: ['id'] },
    foreignKeys: order([
      foreignKey(['group_id'], identity('groups'), {
        name: 'users_group_id_fkey',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
      }),
    ]),
  });

  return {
    baseline: model(...order([audit, legacy, legacyNotes, groups, orders, users])),
    target: model(...order([groups, ordersWithoutForeignKey, sessions, usersTarget])),
  };
};

test('an empty plan renders as the empty string', () => {
  assert.equal(renderSql(plan(model(), model())), '');
  assert.equal(renderSql({ steps: [], groups: [] }), '');
});

test('a non-empty plan renders as exactly one wrapped transaction', () => {
  const sql = renderSql(
    plan(
      model(),
      model(table('t', { columns: [column('id', { type: 'integer', notNull: true })] })),
    ),
  );

  assert.ok(sql.startsWith('BEGIN;\n'), 'the plan opens with BEGIN;');
  assert.ok(sql.endsWith('COMMIT;\n'), 'the plan closes with COMMIT; and one trailing newline');
  assert.equal(sql.match(/^BEGIN;$/gm)?.length, 1);
  assert.equal(sql.match(/^COMMIT;$/gm)?.length, 1);
});

test('wraps each transactional group and leaves a standalone group bare', () => {
  const synthetic: Plan = {
    steps: [
      { kind: 'drop-table', table: identity('a') },
      { kind: 'drop-table', table: identity('b') },
      { kind: 'drop-table', table: identity('c') },
      { kind: 'drop-table', table: identity('d') },
    ],
    groups: [
      { start: 0, end: 2, transactional: true },
      { start: 2, end: 3, transactional: false },
      { start: 3, end: 4, transactional: true },
    ],
  };

  // A multi-group plan separates its groups with one blank line.
  assert.equal(
    renderSql(synthetic),
    [
      'BEGIN;',
      'DROP TABLE public.a;',
      'DROP TABLE public.b;',
      'COMMIT;',
      '',
      'DROP TABLE public.c;',
      '',
      'BEGIN;',
      'DROP TABLE public.d;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a non-empty plan with no groups is rejected', () => {
  assert.throws(
    () => renderSql({ steps: [dropStep('a')], groups: [] }),
    /plan\.groups must tile \[0, 1\) in order, but found no groups/,
  );
});

test('a partition with a gap is rejected', () => {
  assert.throws(
    () =>
      renderSql({
        steps: [dropStep('a'), dropStep('b'), dropStep('c')],
        groups: [
          { start: 0, end: 1, transactional: true },
          { start: 2, end: 3, transactional: true },
        ],
      }),
    /group 1 starts at 2, expected 1/,
  );
});

test('overlapping groups are rejected', () => {
  assert.throws(
    () =>
      renderSql({
        steps: [dropStep('a'), dropStep('b')],
        groups: [
          { start: 0, end: 2, transactional: true },
          { start: 1, end: 2, transactional: true },
        ],
      }),
    /group 1 starts at 1, expected 2/,
  );
});

test('an empty group range is rejected', () => {
  assert.throws(
    () =>
      renderSql({
        steps: [dropStep('a')],
        groups: [{ start: 0, end: 0, transactional: false }],
      }),
    /group 0 spans \[0, 0\)/,
  );
});

test('a partition that stops before the last step is rejected', () => {
  assert.throws(
    () =>
      renderSql({
        steps: [dropStep('a'), dropStep('b')],
        groups: [{ start: 0, end: 1, transactional: true }],
      }),
    /plan\.groups must tile \[0, 2\), but the groups end at 1/,
  );
});

test('groups without steps are rejected', () => {
  assert.throws(
    () => renderSql({ steps: [], groups: [{ start: 0, end: 1, transactional: true }] }),
    /plan\.groups must be empty when plan\.steps is empty, but found groups \[0, 1\)/,
  );
});

test('identifiers are quoted only when PostgreSQL needs it', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'create-table',
        table: {
          schema: 'app',
          name: 'user',
          columns: [
            { name: 'Mixed Case', type: 'text', notNull: false },
            { name: 'we"ird', type: 'text', notNull: false },
            { name: '9lives', type: 'text', notNull: false },
            { name: 'lower_case$1', type: 'text', notNull: false },
          ],
          foreignKeys: [],
          uniqueConstraints: [],
          checkConstraints: [],
          indexes: [],
          policies: [],
        },
      }),
    ),
    [
      'BEGIN;',
      'CREATE TABLE app."user" (',
      '    "Mixed Case" text,',
      '    "we""ird" text,',
      '    "9lives" text,',
      '    lower_case$1 text',
      ');',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // A reserved word is quoted in every position, including the schema.
  assert.equal(
    renderSql(planOf({ kind: 'drop-table', table: { schema: 'user', name: 'select' } })),
    'BEGIN;\nDROP TABLE "user"."select";\nCOMMIT;\n',
  );
});

test('a foreign key without referenced columns omits the column list', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-foreign-key',
        table: identity('t'),
        foreignKey: foreignKey(['parent_id'], identity('parent'), { name: 't_parent_id_fkey' }),
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ADD CONSTRAINT t_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parent;\nCOMMIT;\n',
  );
});

test("unnamed constraints drop under PostgreSQL's conventional names", () => {
  assert.equal(
    renderSql(
      planOf(
        { kind: 'drop-primary-key', table: identity('t'), primaryKey: { columns: ['id'] } },
        {
          kind: 'drop-foreign-key',
          table: identity('orders'),
          foreignKey: foreignKey(['user_id', 'tenant_id'], identity('users')),
        },
        {
          kind: 'drop-primary-key',
          table: identity('Mixed Case'),
          primaryKey: { columns: ['id'] },
        },
      ),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP CONSTRAINT t_pkey;',
      'ALTER TABLE public.orders DROP CONSTRAINT orders_user_id_tenant_id_fkey;',
      'ALTER TABLE public."Mixed Case" DROP CONSTRAINT "Mixed Case_pkey";',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders unique and check constraint adds and drops, naming only when stated', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'add-unique-constraint',
          table: identity('t'),
          uniqueConstraint: uniqueConstraint(['a'], { name: 't_a_key' }),
        },
        {
          kind: 'add-unique-constraint',
          table: identity('t'),
          uniqueConstraint: uniqueConstraint(['a', 'b']),
        },
        {
          kind: 'add-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint('(age >= 0) AND(age < 150)', { name: 't_age_check' }),
        },
        {
          kind: 'add-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint("name <> ''"),
        },
        {
          kind: 'drop-unique-constraint',
          table: identity('t'),
          uniqueConstraint: uniqueConstraint(['a']),
        },
        {
          kind: 'drop-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint('a > b'),
        },
        {
          kind: 'drop-unique-constraint',
          table: { schema: 'app', name: 'Order' },
          uniqueConstraint: uniqueConstraint(['Mixed Case'], { name: 'we"ird' }),
        },
      ),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t ADD CONSTRAINT t_a_key UNIQUE (a);',
      'ALTER TABLE public.t ADD UNIQUE (a, b);',
      'ALTER TABLE public.t ADD CONSTRAINT t_age_check CHECK ((age >= 0) AND(age < 150));',
      "ALTER TABLE public.t ADD CHECK (name <> '');",
      'ALTER TABLE public.t DROP CONSTRAINT t_a_key;',
      'ALTER TABLE public.t DROP CONSTRAINT t_check;',
      'ALTER TABLE app."Order" DROP CONSTRAINT "we""ird";',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders exclusion adds and drops with the default method, quoting, and deferrability', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'add-exclusion-constraint',
          table: identity('t'),
          exclusionConstraint: exclusionConstraint('a WITH =', { name: 't_excl' }),
        },
        {
          kind: 'add-exclusion-constraint',
          table: identity('t'),
          exclusionConstraint: exclusionConstraint('(lower(a)) WITH <>', {
            accessMethod: 'gist',
            where: 'b > 0',
            deferrable: true,
            initiallyDeferred: true,
          }),
        },
        {
          kind: 'drop-exclusion-constraint',
          table: identity('t'),
          exclusionConstraint: exclusionConstraint('a WITH ='),
        },
      ),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t ADD CONSTRAINT t_excl EXCLUDE USING gist (a WITH =);',
      'ALTER TABLE public.t ADD EXCLUDE USING gist ((lower(a)) WITH <>) WHERE b > 0 DEFERRABLE INITIALLY DEFERRED;',
      'ALTER TABLE public.t DROP CONSTRAINT t_a_excl;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders a comment on an exclusion constraint by its stored or synthesized name', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'comment',
          target: {
            kind: 'exclusion-constraint',
            table: identity('t'),
            exclusionConstraint: exclusionConstraint('a WITH =', { name: 'we"ird' }),
          },
          text: 'note',
        },
        {
          kind: 'comment',
          target: {
            kind: 'exclusion-constraint',
            table: identity('t'),
            exclusionConstraint: exclusionConstraint('a WITH ='),
          },
        },
      ),
    ),
    [
      'BEGIN;',
      'COMMENT ON CONSTRAINT "we""ird" ON public.t IS \'note\';',
      'COMMENT ON CONSTRAINT t_a_excl ON public.t IS NULL;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test("unnamed check drops synthesize PostgreSQL's conventional column name", () => {
  // PostgreSQL names a check constraint <table>_<column>_check when the expression references
  // exactly one distinct column, whatever else the expression contains; the scan here is
  // lexical and best-effort, so function names, cast types, and key words never count.
  const cases: readonly (readonly [string, string])[] = [
    ['age >= 0', 't_age_check'],
    ['(age >= 0)', 't_age_check'],
    ['age IS NOT NULL', 't_age_check'],
    ['age > 0 AND age < 150', 't_age_check'],
    ['length(email) > 3', 't_email_check'],
    ["upper(name) = 'X'", 't_name_check'],
    ['COALESCE(age, 0) > 0', 't_age_check'],
    ["age::text <> ''", 't_age_check'],
    ['CAST(age AS integer) > 0', 't_age_check'],
    ['age <> $tag$note$tag$', 't_age_check'],
    ['a > b', 't_check'],
    ['age > 0 AND score > 0', 't_check'],
    ['"Mixed Case" > 0', '"t_Mixed Case_check"'],
  ];

  for (const [expression, name] of cases) {
    assert.equal(
      renderSql(
        planOf({
          kind: 'drop-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint(expression),
        }),
      ),
      `BEGIN;\nALTER TABLE public.t DROP CONSTRAINT ${name};\nCOMMIT;\n`,
      expression,
    );
  }
});

test('renders the four not-null step statements, named or unnamed', () => {
  // The plan decomposes a name-involved not-null change into its drop and add halves: a named
  // half states the name in its own statement, an unnamed half keeps the plain `ALTER COLUMN`.
  assert.equal(
    renderSql(
      planOf(
        { kind: 'drop-not-null', table: identity('t'), column: 'a', name: 't_a_not_null' },
        { kind: 'drop-not-null', table: identity('t'), column: 'b' },
        { kind: 'add-not-null', table: identity('t'), column: 'c', name: 't_c_not_null' },
        { kind: 'add-not-null', table: identity('t'), column: 'd' },
      ),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP CONSTRAINT t_a_not_null;',
      'ALTER TABLE public.t ALTER COLUMN b DROP NOT NULL;',
      'ALTER TABLE public.t ADD CONSTRAINT t_c_not_null NOT NULL c;',
      'ALTER TABLE public.t ALTER COLUMN d SET NOT NULL;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('quotes the identifiers a not-null step carries', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-not-null',
          table: identity('Order', 'app'),
          column: 'Mixed Case',
          name: 'we"ird',
        },
        { kind: 'add-not-null', table: identity('Order', 'app'), column: 'Mixed Case' },
      ),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'ALTER TABLE app."Order" DROP CONSTRAINT "we""ird";',
      'ALTER TABLE app."Order" ALTER COLUMN "Mixed Case" SET NOT NULL;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders add-primary-key deferrability, named or unnamed', () => {
  // Only a true `deferrable` or `initiallyDeferred` states a word; `false` and absent render
  // nothing, `NOT DEFERRABLE` being PostgreSQL's default. A stated `initiallyDeferred` implies
  // deferrable and emits both words. Each variant is its own plan: all three claim `t_pkey`
  // on one table (the unnamed one synthesizes it), which the widened guard refuses together.
  const deferred = {
    kind: 'add-primary-key' as const,
    table: identity('t'),
    primaryKey: { name: 't_pkey', columns: ['id'], deferrable: true },
  };
  const implicit = {
    kind: 'add-primary-key' as const,
    table: identity('t'),
    primaryKey: { columns: ['a', 'b'], initiallyDeferred: true },
  };
  const immediate = {
    kind: 'add-primary-key' as const,
    table: identity('t'),
    primaryKey: { name: 't_pkey_immediate', columns: ['id'], deferrable: false },
  };

  assert.equal(
    renderSql(planOf(deferred)),
    'BEGIN;\nALTER TABLE public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id) DEFERRABLE;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(planOf(implicit)),
    'BEGIN;\nALTER TABLE public.t ADD PRIMARY KEY (a, b) DEFERRABLE INITIALLY DEFERRED;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(planOf(immediate)),
    'BEGIN;\nALTER TABLE public.t ADD CONSTRAINT t_pkey_immediate PRIMARY KEY (id);\nCOMMIT;\n',
  );
});

test('renders create-table primary-key attributes inline', () => {
  const accounts = table('accounts', {
    columns: [column('id', { type: 'bigint', notNull: true })],
    primaryKey: {
      name: 'accounts_pkey',
      columns: ['id'],
      deferrable: true,
      initiallyDeferred: true,
    },
  });

  assert.equal(
    renderSql(plan(model(), model(accounts))),
    [
      'BEGIN;',
      'CREATE TABLE public.accounts (',
      '    id bigint NOT NULL,',
      '    CONSTRAINT accounts_pkey PRIMARY KEY (id) DEFERRABLE INITIALLY DEFERRED',
      ');',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders unique-constraint deferrability', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'add-unique-constraint',
          table: identity('t'),
          uniqueConstraint: uniqueConstraint(['a'], { name: 't_a_key', deferrable: true }),
        },
        {
          kind: 'add-unique-constraint',
          table: identity('t'),
          uniqueConstraint: uniqueConstraint(['a', 'b'], { initiallyDeferred: true }),
        },
      ),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t ADD CONSTRAINT t_a_key UNIQUE (a) DEFERRABLE;',
      'ALTER TABLE public.t ADD UNIQUE (a, b) DEFERRABLE INITIALLY DEFERRED;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders foreign-key enforcement and deferrability after its actions', () => {
  // The attribute tail comes last and in PostgreSQL's order: `DEFERRABLE`, `INITIALLY
  // DEFERRED`, then the enforcement state; nothing is stated for the defaults.
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'add-foreign-key',
          table: identity('child'),
          foreignKey: foreignKey(['parent_id'], identity('parent'), {
            name: 'child_parent_id_fkey',
            referencedColumns: ['id'],
            onUpdate: 'CASCADE',
            onDelete: 'SET NULL',
            deferrable: true,
            initiallyDeferred: true,
            enforcement: 'not-valid',
          }),
        },
        {
          kind: 'add-foreign-key',
          table: identity('child'),
          foreignKey: foreignKey(['tenant_id'], identity('parent'), {
            name: 'child_tenant_id_fkey',
            deferrable: true,
            initiallyDeferred: true,
            enforcement: 'not-enforced',
          }),
        },
        {
          kind: 'add-foreign-key',
          table: identity('child'),
          foreignKey: foreignKey(['other_id'], identity('parent'), {
            name: 'child_other_id_fkey',
            enforcement: 'not-enforced',
          }),
        },
        {
          kind: 'add-foreign-key',
          table: identity('child'),
          foreignKey: foreignKey(['owner_id'], identity('parent'), { deferrable: true }),
        },
      ),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.child ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parent(id) ON UPDATE CASCADE ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED NOT VALID;',
      'ALTER TABLE public.child ADD CONSTRAINT child_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.parent DEFERRABLE INITIALLY DEFERRED NOT ENFORCED;',
      'ALTER TABLE public.child ADD CONSTRAINT child_other_id_fkey FOREIGN KEY (other_id) REFERENCES public.parent NOT ENFORCED;',
      'ALTER TABLE public.child ADD FOREIGN KEY (owner_id) REFERENCES public.parent DEFERRABLE;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('target 18 renders an absent-to-not-enforced flip in place', () => {
  const before = enforcementKey(undefined);
  const after = enforcementKey('not-enforced');
  const sql = renderSql(planOf(...foreignKeyPairSteps(before, after)), { targetVersion: 18 });

  assert.equal(
    sql,
    [
      'BEGIN;',
      'ALTER TABLE public.child ALTER CONSTRAINT child_parent_id_fkey NOT ENFORCED;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.equal(sql.match(/ALTER CONSTRAINT/g)?.length, 1, 'exactly one ALTER CONSTRAINT');
  assert.ok(!sql.includes('DROP CONSTRAINT'), 'the drop half is collapsed');
  assert.ok(!sql.includes('ADD CONSTRAINT'), 'the add half is collapsed');
});

test('target 18 renders a not-enforced-to-absent flip in place', () => {
  const before = enforcementKey('not-enforced');
  const after = enforcementKey(undefined);
  const sql = renderSql(planOf(...foreignKeyPairSteps(before, after)), { targetVersion: 18 });

  assert.equal(
    sql,
    [
      'BEGIN;',
      'ALTER TABLE public.child ALTER CONSTRAINT child_parent_id_fkey ENFORCED;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.equal(sql.match(/ALTER CONSTRAINT/g)?.length, 1, 'exactly one ALTER CONSTRAINT');
  assert.ok(!sql.includes('DROP CONSTRAINT'), 'the drop half is collapsed');
  assert.ok(!sql.includes('ADD CONSTRAINT'), 'the add half is collapsed');
});

test('targets below 18 refuse a pure enforcement flip that would state NOT ENFORCED', () => {
  const before = enforcementKey(undefined);
  const after = enforcementKey('not-enforced');
  const planned = planOf(...foreignKeyPairSteps(before, after));
  const message =
    'refusing to render for PostgreSQL 13: NOT ENFORCED on public.child constraint child_parent_id_fkey needs PostgreSQL 18 or newer';

  assertRefusal(() => renderSql(planned), message);
  for (const targetVersion of [13, 16, 17]) {
    assertRefusal(
      () => renderSql(planned, { targetVersion }),
      message.replace('PostgreSQL 13:', `PostgreSQL ${targetVersion}:`),
    );
  }
  // Only the relaxation direction carries NOT ENFORCED; the reverse pair has none and renders.
  const tightening = planOf(...foreignKeyPairSteps(after, before));
  assert.equal(
    renderSql(tightening),
    [
      'BEGIN;',
      'ALTER TABLE public.child DROP CONSTRAINT child_parent_id_fkey;',
      'ALTER TABLE public.child ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parent(id);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('target 18 keeps a deferrable tightening as drop and add', () => {
  const deferrableForms = [
    ['deferrable', { deferrable: true }],
    ['initially deferred', { initiallyDeferred: true }],
  ] as const;

  for (const [label, fields] of deferrableForms) {
    const before = enforcementKey('not-enforced', fields);
    const after = enforcementKey(undefined, fields);
    const sql = renderSql(planOf(...foreignKeyPairSteps(before, after)), { targetVersion: 18 });

    assert.ok(!sql.includes('ALTER CONSTRAINT'), label);
    assert.match(sql, /DROP CONSTRAINT child_parent_id_fkey;/, label);
    assert.match(sql, /ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY .* DEFERRABLE/, label);
  }
});

test('work on either table keeps a pure enforcement flip as drop and add', () => {
  const before = enforcementKey(undefined);
  const after = enforcementKey('not-enforced');
  const [drop, add] = foreignKeyPairSteps(before, after);

  const crowds: readonly (readonly [string, Step])[] = [
    [
      'an alter-column on the referencing table',
      {
        kind: 'alter-column',
        table: identity('child'),
        name: 'parent_id',
        fields: [{ field: 'notNull', before: false, after: true }],
      },
    ],
    [
      'an add-column on the referenced table',
      { kind: 'add-column', table: identity('parent'), column: column('extra') },
    ],
    [
      'a create-policy on the referencing table',
      { kind: 'create-policy', table: identity('child'), policy: policy('p') },
    ],
    [
      'an alter-row-level-security on the referenced table',
      {
        kind: 'alter-row-level-security',
        table: identity('parent'),
        field: 'enabled',
        value: true,
      },
    ],
  ];

  for (const [label, crowd] of crowds) {
    const sql = renderSql(planOf(drop, crowd, add), { targetVersion: 18 });
    assert.ok(!sql.includes('ALTER CONSTRAINT'), label);
    assert.match(sql, /DROP CONSTRAINT child_parent_id_fkey;/, label);
    assert.match(sql, /ADD CONSTRAINT child_parent_id_fkey/, label);
  }

  const comment: Step = {
    kind: 'comment',
    target: { kind: 'foreign-key', table: identity('child'), foreignKey: after },
    text: 'kept',
  };
  const withComment = renderSql(planOf(drop, add, comment), { targetVersion: 18 });
  assert.match(withComment, /ALTER CONSTRAINT child_parent_id_fkey NOT ENFORCED;/);
  assert.ok(!withComment.includes('DROP CONSTRAINT'), 'a comment never blocks the collapse');
  assert.ok(!withComment.includes('ADD CONSTRAINT'), 'a comment never blocks the collapse');
});

test('a concurrent index between the halves keeps a pure enforcement flip as drop and add', () => {
  const [drop, add] = foreignKeyPairSteps(
    enforcementKey(undefined),
    enforcementKey('not-enforced'),
  );
  const concurrent: Step = {
    kind: 'create-index-concurrently',
    owner: { kind: 'table', table: identity('log') },
    index: tableIndex(['at'], { name: 'log_at_idx' }),
  };
  const sql = renderSql(
    {
      steps: [drop, concurrent, add],
      groups: [
        { start: 0, end: 1, transactional: true },
        { start: 1, end: 2, transactional: false },
        { start: 2, end: 3, transactional: true },
      ],
    },
    { targetVersion: 18 },
  );

  assert.ok(!sql.includes('ALTER CONSTRAINT'));
  assert.match(sql, /DROP CONSTRAINT child_parent_id_fkey;/);
  assert.match(sql, /ADD CONSTRAINT child_parent_id_fkey/);
});

test('an in-place enforcement flip synthesizes and quotes the constraint name', () => {
  const unnamedBefore = enforcementKey(undefined, { name: undefined });
  const unnamedAfter = enforcementKey('not-enforced', { name: undefined });
  assert.equal(
    renderSql(planOf(...foreignKeyPairSteps(unnamedBefore, unnamedAfter)), { targetVersion: 18 }),
    'BEGIN;\nALTER TABLE public.child ALTER CONSTRAINT child_parent_id_fkey NOT ENFORCED;\nCOMMIT;\n',
  );

  const quotedBefore = enforcementKey('not-enforced', { name: 'we"ird' });
  const quotedAfter = enforcementKey(undefined, { name: 'we"ird' });
  const quoted = renderSql(planOf(...foreignKeyPairSteps(quotedBefore, quotedAfter)), {
    targetVersion: 18,
  });
  assert.match(quoted, /ALTER TABLE public\.child ALTER CONSTRAINT "we""ird" ENFORCED;/);
});

test('ambiguous enforcement matches are a plain Error', () => {
  const before = enforcementKey(undefined);
  const after = enforcementKey('not-enforced');
  const [drop, add] = foreignKeyPairSteps(before, after);

  assert.throws(
    () =>
      renderSql(
        planOf(drop, add, {
          kind: 'add-foreign-key',
          table: identity('child'),
          foreignKey: after,
        }),
        { targetVersion: 18 },
      ),
    { name: 'Error', message: /matches more than one add-foreign-key/ },
  );
  assert.throws(
    () =>
      renderSql(
        planOf(
          { kind: 'drop-foreign-key', table: identity('child'), foreignKey: before },
          drop,
          add,
        ),
        { targetVersion: 18 },
      ),
    { name: 'Error', message: /matches more than one drop-foreign-key/ },
  );

  assert.equal(
    renderSql(planOf(drop), { targetVersion: 18 }),
    'BEGIN;\nALTER TABLE public.child DROP CONSTRAINT child_parent_id_fkey;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(planOf(add), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.child ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parent(id) NOT ENFORCED;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('two independent enforcement pairs collapse at their drop positions', () => {
  const beforeA = enforcementKey(undefined, { name: 'child_a_parent_id_fkey' });
  const afterA = enforcementKey('not-enforced', { name: 'child_a_parent_id_fkey' });
  const beforeB = enforcementKey('not-enforced', { name: 'child_b_parent_id_fkey' });
  const afterB = enforcementKey(undefined, { name: 'child_b_parent_id_fkey' });
  const [dropA, addA] = foreignKeyPairSteps(beforeA, afterA, identity('child_a'));
  const [dropB, addB] = foreignKeyPairSteps(beforeB, afterB, identity('child_b'));

  assert.equal(
    renderSql(planOf(dropA, dropB, addA, addB), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.child_a ALTER CONSTRAINT child_a_parent_id_fkey NOT ENFORCED;',
      'ALTER TABLE public.child_b ALTER CONSTRAINT child_b_parent_id_fkey ENFORCED;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('in-place ALTERs stay at their drop positions across an unrelated step', () => {
  // The plan's phase-major shape is `drop child_a, drop child_b, …add`s`. The ALTERs replace the
  // drop positions, so an unrelated step that sits between the phases must render after them.
  const [dropA, addA] = foreignKeyPairSteps(
    enforcementKey(undefined, { name: 'child_a_parent_id_fkey' }),
    enforcementKey('not-enforced', { name: 'child_a_parent_id_fkey' }),
    identity('child_a'),
  );
  const [dropB, addB] = foreignKeyPairSteps(
    enforcementKey('not-enforced', { name: 'child_b_parent_id_fkey' }),
    enforcementKey(undefined, { name: 'child_b_parent_id_fkey' }),
    identity('child_b'),
  );
  const middle: Step = { kind: 'add-column', table: identity('other'), column: column('extra') };

  assert.equal(
    renderSql(planOf(dropA, dropB, middle, addA, addB), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.child_a ALTER CONSTRAINT child_a_parent_id_fkey NOT ENFORCED;',
      'ALTER TABLE public.child_b ALTER CONSTRAINT child_b_parent_id_fkey ENFORCED;',
      'ALTER TABLE public.other ADD COLUMN extra text;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a comment on the flipped foreign key survives the collapse', () => {
  const before = enforcementKey(undefined);
  const after = enforcementKey('not-enforced');
  const [drop, add] = foreignKeyPairSteps(before, after);
  const comment: Step = {
    kind: 'comment',
    target: { kind: 'foreign-key', table: identity('child'), foreignKey: after },
    text: 'kept',
  };

  assert.equal(
    renderSql(planOf(drop, add, comment), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.child ALTER CONSTRAINT child_parent_id_fkey NOT ENFORCED;',
      "COMMENT ON CONSTRAINT child_parent_id_fkey ON public.child IS 'kept';",
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('non-eligible enforcement transitions keep drop and add at target 18', () => {
  const transitions: readonly (readonly [
    string,
    ConstraintEnforcement | undefined,
    ConstraintEnforcement | undefined,
  ])[] = [
    ['absent to not-valid', undefined, 'not-valid'],
    ['not-valid to absent', 'not-valid', undefined],
    ['not-enforced to not-valid', 'not-enforced', 'not-valid'],
  ];

  for (const [label, beforeEnforcement, afterEnforcement] of transitions) {
    const sql = renderSql(
      planOf(
        ...foreignKeyPairSteps(enforcementKey(beforeEnforcement), enforcementKey(afterEnforcement)),
      ),
      { targetVersion: 18 },
    );
    assert.ok(!sql.includes('ALTER CONSTRAINT'), label);
    assert.match(sql, /DROP CONSTRAINT child_parent_id_fkey;/, label);
    assert.match(sql, /ADD CONSTRAINT child_parent_id_fkey/, label);
  }
});

test('an equal-enforcement pair keeps drop and add at target 18', () => {
  const direct = renderSql(
    planOf(...foreignKeyPairSteps(enforcementKey('not-enforced'), enforcementKey('not-enforced'))),
    { targetVersion: 18 },
  );
  assert.ok(!direct.includes('ALTER CONSTRAINT'), 'equal enforcement is not a flip');
  assert.match(direct, /DROP CONSTRAINT child_parent_id_fkey;/);
  assert.match(direct, /ADD CONSTRAINT child_parent_id_fkey/);

  // A primary-key change drops and restores the surviving dependent key with equal enforcement.
  const parent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });
  const child = table('child', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    foreignKeys: [
      foreignKey(['parent_id'], identity('parent'), {
        name: 'child_parent_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
  });
  const parentTarget = {
    ...parent,
    primaryKey: { name: 'parent_pkey_v2', columns: ['id'] },
  };
  const dependent = renderSql(plan(model(parent, child), model(parentTarget, child)), {
    targetVersion: 18,
  });
  assert.ok(!dependent.includes('ALTER CONSTRAINT'), 'the dependent-key pair is not a flip');
  assert.match(dependent, /DROP CONSTRAINT child_parent_id_fkey;/);
  assert.match(dependent, /ADD CONSTRAINT child_parent_id_fkey/);
});

test('a diff-produced empty-vs-explicit referenced-columns flip keeps drop and add', () => {
  const parent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });
  const child = table('child', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    foreignKeys: [foreignKey(['parent_id'], identity('parent'), { name: 'child_parent_id_fkey' })],
  });
  const childTarget = table('child', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    foreignKeys: [
      foreignKey(['parent_id'], identity('parent'), {
        name: 'child_parent_id_fkey',
        referencedColumns: ['id'],
        enforcement: 'not-enforced',
      }),
    ],
  });

  const sql = renderSql(plan(model(parent, child), model(parent, childTarget)), {
    targetVersion: 18,
  });
  assert.ok(!sql.includes('ALTER CONSTRAINT'), 'raw referenced columns must be equal');
  assert.match(sql, /DROP CONSTRAINT child_parent_id_fkey;/);
  assert.match(
    sql,
    /ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY \(parent_id\) REFERENCES public\.parent\(id\) NOT ENFORCED;/,
  );
});

test('a diff-produced columns change alongside enforcement keeps drop and add', () => {
  // The diff groups foreign keys by referencing columns, so a changed column list is a drop and
  // an add even when the enforcement flips too. Only a pair equal in every field but
  // `enforcement` may collapse, and `columns` is one of those fields.
  const parent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });
  const columns = [
    column('id', { type: 'integer', notNull: true }),
    column('parent_id', { type: 'integer' }),
    column('other_id', { type: 'integer' }),
  ];
  const child = (referencing: string, enforcement?: ConstraintEnforcement): Table =>
    table('child', {
      columns,
      foreignKeys: [
        foreignKey([referencing], identity('parent'), {
          name: 'child_fk',
          referencedColumns: ['id'],
          ...(enforcement === undefined ? {} : { enforcement }),
        }),
      ],
    });

  const sql = renderSql(
    plan(model(parent, child('parent_id')), model(parent, child('other_id', 'not-enforced'))),
    { targetVersion: 18 },
  );

  assert.ok(!sql.includes('ALTER CONSTRAINT'), 'raw referencing columns must be equal');
  assert.match(sql, /DROP CONSTRAINT child_fk;/);
  assert.match(
    sql,
    /ADD CONSTRAINT child_fk FOREIGN KEY \(other_id\) REFERENCES public\.parent\(id\) NOT ENFORCED;/,
  );
});

test('renders check-constraint enforcement after the expression', () => {
  // The two variants are separate plans: the unnamed one on `age` synthesizes `t_age_check`,
  // which collides with the named one under the table-scoped constraint guard.
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('age >= 0', {
          name: 't_age_check',
          enforcement: 'not-valid',
        }),
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ADD CONSTRAINT t_age_check CHECK (age >= 0) NOT VALID;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('age <= 150', { enforcement: 'not-enforced' }),
      }),
      { targetVersion: 18 },
    ),
    'BEGIN;\nALTER TABLE public.t ADD CHECK (age <= 150) NOT ENFORCED;\nCOMMIT;\n',
  );
});

test('renders a named not-null constraint inline, unnamed unchanged', () => {
  const users = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('email', { notNull: true, notNullName: 'users_email_not_null' }),
      column('nickname'),
    ],
  });

  assert.equal(
    renderSql(plan(model(), model(users)), { targetVersion: 18 }),
    [
      'BEGIN;',
      'CREATE TABLE public.users (',
      '    id integer NOT NULL,',
      '    email text CONSTRAINT users_email_not_null NOT NULL,',
      '    nickname text',
      ');',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'add-column',
          table: identity('Order', 'app'),
          column: column('Mixed Case', { notNull: true, notNullName: 'we"ird' }),
        },
        { kind: 'add-column', table: identity('t'), column: column('name', { notNull: true }) },
      ),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'ALTER TABLE app."Order" ADD COLUMN "Mixed Case" text CONSTRAINT "we""ird" NOT NULL;',
      'ALTER TABLE public.t ADD COLUMN name text NOT NULL;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders an explicit collation inline after the type, before the constraints', () => {
  // PostgreSQL's grammar order: the collation follows the type, then the not-null clause (its
  // name inside `CONSTRAINT`), then the default. The model's collation text is opaque and
  // emitted exactly as stored, quoted or qualified.
  const users = table('users', {
    columns: [
      column('c', { collation: 'pg_catalog."C"', notNull: true, default: "'x'" }),
      column('named', {
        collation: 'pg_catalog."C"',
        notNull: true,
        notNullName: 'users_named_not_null',
      }),
      column('bare', { collation: 'app."User_C"' }),
    ],
  });

  assert.equal(
    renderSql(plan(model(), model(users)), { targetVersion: 18 }),
    [
      'BEGIN;',
      'CREATE TABLE public.users (',
      '    c text COLLATE pg_catalog."C" NOT NULL DEFAULT \'x\',',
      '    named text COLLATE pg_catalog."C" CONSTRAINT users_named_not_null NOT NULL,',
      '    bare text COLLATE app."User_C"',
      ');',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  assert.equal(
    renderSql(
      planOf({
        kind: 'add-column',
        table: identity('t'),
        column: column('c', { collation: 'pg_catalog."C"', notNull: true }),
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ADD COLUMN c text COLLATE pg_catalog."C" NOT NULL;\nCOMMIT;\n',
  );
});

test('renders CREATE UNLOGGED TABLE for an unlogged table', () => {
  assert.equal(
    renderSql(
      plan(model(), model(table('logs', { persistence: 'unlogged', columns: [column('id')] }))),
    ),
    ['BEGIN;', 'CREATE UNLOGGED TABLE public.logs (', '    id text', ');', 'COMMIT;', ''].join(
      '\n',
    ),
  );
  assert.equal(
    renderSql(plan(model(), model(table('empty', { persistence: 'unlogged' })))),
    'BEGIN;\nCREATE UNLOGGED TABLE public.empty ();\nCOMMIT;\n',
  );
});

test("states a created or added column's storage and compression as post-data ONLY tails", () => {
  // The inline `STORAGE`/`COMPRESSION` qualifiers are recent grammar and never rendered; the
  // explicit values follow the statement that creates or adds the column, storage before
  // compression, each under the dump's post-data `ONLY` form.
  assert.equal(
    renderSql(
      plan(
        model(),
        model(
          table('t', {
            columns: [
              column('id', { type: 'integer' }),
              column('c', {
                collation: 'pg_catalog."C"',
                storage: 'external',
                compression: 'pglz',
              }),
            ],
          }),
        ),
      ),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'CREATE TABLE public.t (',
      '    id integer,',
      '    c text COLLATE pg_catalog."C"',
      ');',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STORAGE EXTERNAL;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION pglz;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-column',
        table: identity('t'),
        column: column('c', {
          collation: 'pg_catalog."C"',
          storage: 'extended',
          compression: 'lz4',
        }),
      }),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t ADD COLUMN c text COLLATE pg_catalog."C";',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STORAGE EXTENDED;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION lz4;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test("states a created or added column's statistics target after storage and compression", () => {
  assert.equal(
    renderSql(
      plan(
        model(),
        model(
          table('t', {
            columns: [
              column('c', { storage: 'external', compression: 'pglz', statisticsTarget: 100 }),
            ],
          }),
        ),
      ),
      { targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'CREATE TABLE public.t (',
      '    c text',
      ');',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STORAGE EXTERNAL;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION pglz;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 100;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-column',
        table: identity('t'),
        column: column('c', { statisticsTarget: 0 }),
      }),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t ADD COLUMN c text;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 0;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders standalone statistics target changes with the reset spelled -1 at the floor', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('raised'),
        column('lowered', { statisticsTarget: 500 }),
        column('zeroed', { statisticsTarget: 500 }),
        column('reset', { statisticsTarget: 100 }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('raised', { statisticsTarget: 500 }),
        column('lowered', { statisticsTarget: 100 }),
        column('zeroed', { statisticsTarget: 0 }),
        column('reset'),
      ],
    }),
  );

  assert.equal(
    renderSql(plan(baseline, target), { targetVersion: 13 }),
    [
      'BEGIN;',
      'ALTER TABLE ONLY public.t ALTER COLUMN raised SET STATISTICS 500;',
      'ALTER TABLE ONLY public.t ALTER COLUMN lowered SET STATISTICS 100;',
      'ALTER TABLE ONLY public.t ALTER COLUMN zeroed SET STATISTICS 0;',
      'ALTER TABLE ONLY public.t ALTER COLUMN reset SET STATISTICS -1;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('places SET STATISTICS after SET STORAGE and SET COMPRESSION in an alter-column', () => {
  const baseline = model(
    table('t', { columns: [column('c', { storage: 'main', compression: 'pglz' })] }),
  );
  const target = model(
    table('t', {
      columns: [column('c', { storage: 'external', compression: 'lz4', statisticsTarget: 500 })],
    }),
  );

  assert.equal(
    renderSql(plan(baseline, target), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STORAGE EXTERNAL;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION lz4;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STATISTICS 500;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('restates a statistics target after the merged TYPE statement', () => {
  const baseline = model(
    table('t', {
      columns: [
        column('changed', { statisticsTarget: 100 }),
        column('reset', { statisticsTarget: 100 }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('changed', { type: 'bigint', statisticsTarget: 500 }),
        column('reset', { type: 'bigint' }),
      ],
    }),
  );

  assert.equal(
    renderSql(plan(baseline, target)),
    [
      'BEGIN;',
      'ALTER TABLE public.t ALTER COLUMN changed TYPE bigint;',
      'ALTER TABLE ONLY public.t ALTER COLUMN changed SET STATISTICS 500;',
      'ALTER TABLE public.t ALTER COLUMN reset TYPE bigint;',
      'ALTER TABLE ONLY public.t ALTER COLUMN reset SET STATISTICS -1;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('merges a type and collation change into exactly one TYPE statement', () => {
  // The pinned naive failure mode is two `TYPE` clauses for one change set; the merged
  // statement reads both halves from the step's target carrier, so a type change on a collated
  // column restates the unchanged collation, a collation removal renders the bare target type,
  // and a collation-only add restates the unchanged type.
  const baseline = model(
    table('t', {
      columns: [
        column('changed', { collation: 'pg_catalog."C"' }),
        column('drop', { collation: 'pg_catalog."C"' }),
        column('keep', { collation: 'pg_catalog."C"' }),
        column('gain'),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('changed', { type: 'character varying(12)', collation: 'pg_catalog."POSIX"' }),
        column('drop', { type: 'character varying(24)' }),
        column('keep', { type: 'character varying(36)', collation: 'pg_catalog."C"' }),
        column('gain', { collation: 'pg_catalog."C"' }),
      ],
    }),
  );
  const sql = renderSql(plan(baseline, target));

  assert.equal(
    sql,
    [
      'BEGIN;',
      'ALTER TABLE public.t ALTER COLUMN changed TYPE character varying(12) COLLATE pg_catalog."POSIX";',
      'ALTER TABLE public.t ALTER COLUMN drop TYPE character varying(24);',
      'ALTER TABLE public.t ALTER COLUMN keep TYPE character varying(36) COLLATE pg_catalog."C";',
      'ALTER TABLE public.t ALTER COLUMN gain TYPE text COLLATE pg_catalog."C";',
      'COMMIT;',
      '',
    ].join('\n'),
  );
  // One merged statement per changed column: one `TYPE` clause each, never two statements.
  assert.equal(sql.match(/TYPE /g)?.length, 4);
  assert.equal(sql.match(/ALTER TABLE public\.t ALTER COLUMN /g)?.length, 4);
});

test('restates target storage and compression after the merged TYPE statement', () => {
  // A TYPE statement resets storage and compression to the type's defaults, so the target's
  // explicit values ride after it; a target that states none needs nothing, the reset already
  // matching it. The restatements carry the dump's post-data `ONLY` form; only the merged
  // TYPE statement stays bare.
  const baseline = model(
    table('t', {
      columns: [
        column('c', { collation: 'pg_catalog."C"', storage: 'main', compression: 'pglz' }),
        column('reset', { storage: 'external', compression: 'pglz' }),
      ],
    }),
  );
  const target = model(
    table('t', {
      columns: [
        column('c', {
          type: 'character varying(12)',
          collation: 'pg_catalog."C"',
          storage: 'external',
          compression: 'lz4',
        }),
        column('reset', { type: 'character varying(24)' }),
      ],
    }),
  );

  assert.equal(
    renderSql(plan(baseline, target), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.t ALTER COLUMN c TYPE character varying(12) COLLATE pg_catalog."C";',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STORAGE EXTERNAL;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION lz4;',
      'ALTER TABLE public.t ALTER COLUMN reset TYPE character varying(24);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

/**
 * The standalone storage/compression scene: explicit changes plus both resets, on one table.
 * Shared by the pre-existing standalone test (rendered for PostgreSQL 16) and the target-version
 * tests that cross the two reset floors.
 */
const standaloneAttributeScene = (): { readonly baseline: Model; readonly target: Model } => ({
  baseline: model(
    table('t', {
      columns: [
        column('stored'),
        column('unstored', { storage: 'main' }),
        column('moved', { storage: 'external' }),
        column('compressed'),
        column('uncompressed', { compression: 'pglz' }),
      ],
    }),
  ),
  target: model(
    table('t', {
      columns: [
        column('stored', { storage: 'external' }),
        column('unstored'),
        column('moved', { storage: 'plain' }),
        column('compressed', { compression: 'lz4' }),
        column('uncompressed'),
      ],
    }),
  ),
});

/** The exact SQL the standalone scene renders for a target that accepts both reset forms. */
const STANDALONE_ATTRIBUTE_SQL = [
  'BEGIN;',
  'ALTER TABLE ONLY public.t ALTER COLUMN stored SET STORAGE EXTERNAL;',
  'ALTER TABLE ONLY public.t ALTER COLUMN unstored SET STORAGE DEFAULT;',
  'ALTER TABLE ONLY public.t ALTER COLUMN moved SET STORAGE PLAIN;',
  'ALTER TABLE ONLY public.t ALTER COLUMN compressed SET COMPRESSION lz4;',
  'ALTER TABLE ONLY public.t ALTER COLUMN uncompressed SET COMPRESSION default;',
  'COMMIT;',
  '',
].join('\n');

test('renders standalone storage and compression changes, resets included', () => {
  // With no type or collation change, a storage or compression field states one `SET`
  // statement; an absent target restores the default (`SET STORAGE DEFAULT`, `SET COMPRESSION
  // default`), and every statement carries the dump's post-data `ONLY` form.
  const { baseline, target } = standaloneAttributeScene();
  const sql = renderSql(plan(baseline, target), { targetVersion: 16 });

  assert.equal(sql, STANDALONE_ATTRIBUTE_SQL);
  const setStatements = sql.split('\n').filter((line) => line.includes(' SET '));
  assert.equal(setStatements.length, 5);
  assert.ok(
    setStatements.every((line) => line.startsWith('ALTER TABLE ONLY ')),
    'every standalone SET carries ONLY',
  );
});

test('orders a merged TYPE before the per-field and attribute statements', () => {
  // Inside one step the fixed order is: merged TYPE, the not-null and default statements, then
  // SET STORAGE, then SET COMPRESSION.
  const baseline = model(
    table('t', { columns: [column('c', { storage: 'main', compression: 'pglz' })] }),
  );
  const target = model(
    table('t', {
      columns: [
        column('c', {
          type: 'character varying(9)',
          notNull: true,
          default: "'x'",
          storage: 'external',
          compression: 'lz4',
        }),
      ],
    }),
  );

  assert.equal(
    renderSql(plan(baseline, target), { targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.t ALTER COLUMN c TYPE character varying(9);',
      'ALTER TABLE public.t ALTER COLUMN c SET NOT NULL;',
      "ALTER TABLE public.t ALTER COLUMN c SET DEFAULT 'x';",
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET STORAGE EXTERNAL;',
      'ALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION lz4;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a merged TYPE or COLLATE change without its attributes carrier is malformed', () => {
  // The merged statement reads its type and collation from the step's target carrier, so a
  // hand-built step that carries the field without the carrier cannot render; the throw
  // mirrors the not-null-name guard.
  assert.throws(
    () =>
      renderSql(
        planOf({
          kind: 'alter-column',
          table: identity('t'),
          name: 'c',
          fields: [{ field: 'type', before: 'text', after: 'integer' }],
        }),
      ),
    /alter-column on public\.t\.c must carry the target attributes of a type or collation change/,
  );
  assert.throws(
    () =>
      renderSql(
        planOf({
          kind: 'alter-column',
          table: identity('t'),
          name: 'c',
          fields: [{ field: 'collation', before: 'pg_catalog."C"' }],
        }),
      ),
    /alter-column on public\.t\.c must carry the target attributes of a type or collation change/,
  );

  // With the carrier present the same type-only field renders the merged statement, never the
  // per-field renderer's malformed-plan guard.
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-column',
        table: identity('t'),
        name: 'c',
        fields: [{ field: 'type', before: 'text', after: 'integer' }],
        attributes: { type: 'integer' },
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ALTER COLUMN c TYPE integer;\nCOMMIT;\n',
  );
});

test('renders index creates and drops, named or unnamed, unique or not', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a'], { name: 't_a_idx' }),
        },
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a', 'b'], { unique: true }),
        },
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a'], { name: 't_a_idx' }),
        },
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a', 'b']),
        },
        {
          kind: 'create-index',
          owner: { kind: 'table', table: { schema: 'app', name: 'Order' } },
          index: tableIndex(['Mixed Case'], { name: 'we"ird' }),
        },
      ),
    ),
    [
      'BEGIN;',
      'CREATE INDEX t_a_idx ON public.t USING btree (a);',
      'CREATE UNIQUE INDEX ON public.t USING btree (a, b);',
      'DROP INDEX public.t_a_idx;',
      'DROP INDEX public.t_a_b_idx;',
      'CREATE INDEX "we""ird" ON app."Order" USING btree ("Mixed Case");',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders expression, partial, and covering index creates with authored text', () => {
  const owner = { kind: 'table' as const, table: identity('t') };
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'create-index',
          owner,
          index: tableIndex(['a', { expression: 'lower(b)' }], {
            name: 't_expr_idx',
            include: ['c'],
            where: 'a > 0',
          }),
        },
        {
          kind: 'drop-index',
          owner,
          index: tableIndex([{ expression: 'a + 1' }], { name: 't_drop_idx' }),
        },
        {
          kind: 'drop-index',
          owner,
          index: tableIndex(['a', { expression: 'lower(b)' }]),
        },
      ),
    ),
    [
      'BEGIN;',
      'CREATE INDEX t_expr_idx ON public.t USING btree (a, lower(b)) INCLUDE (c) WHERE a > 0;',
      'DROP INDEX public.t_drop_idx;',
      'DROP INDEX public.t_a_lower_idx;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders index statements on a materialized view using its schema and name', () => {
  const viewOwner = { kind: 'materialized-view' as const, view: { schema: 'app', name: 'mv' } };

  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'create-index',
          owner: viewOwner,
          index: tableIndex(['a'], { name: 'mv_a_idx' }),
        },
        {
          kind: 'create-index',
          owner: viewOwner,
          index: tableIndex(['b'], { unique: true }),
        },
        {
          kind: 'drop-index',
          owner: viewOwner,
          index: tableIndex(['a'], { name: 'mv_a_idx' }),
        },
      ),
    ),
    [
      'BEGIN;',
      'CREATE INDEX mv_a_idx ON app.mv USING btree (a);',
      'CREATE UNIQUE INDEX ON app.mv USING btree (b);',
      'DROP INDEX app.mv_a_idx;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('the duplicate-name guard keys on the owner, not the relation text alone', () => {
  // This test used to pin that a table and a materialized view under one name were two
  // different owners, with the schema-wide guard named as #102 deferred. #102 is built: an
  // index name is schema-wide, so the second create now refuses even though the owners
  // differ in kind and render against the same relation text.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a'], { name: 't_a_idx' }),
          },
          {
            kind: 'create-index',
            owner: { kind: 'materialized-view', view: identity('t') },
            index: tableIndex(['b'], { name: 't_a_idx' }),
          },
        ),
      ),
    'refusing to render: index creates on public.t would share the name "t_a_idx": an index named "t_a_idx" on (a) and an index named "t_a_idx" on (b)',
  );
});

test('refuses two index creates on one materialized view that resolve to one name', () => {
  const viewOwner = { kind: 'materialized-view' as const, view: identity('m') };

  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: viewOwner,
            index: tableIndex(['a'], { name: 'm_a_idx' }),
          },
          {
            kind: 'create-index',
            owner: viewOwner,
            index: tableIndex(['b'], { name: 'm_a_idx' }),
          },
        ),
      ),
    'refusing to render: index creates on public.m would share the name "m_a_idx": an index named "m_a_idx" on (a) and an index named "m_a_idx" on (b)',
  );
});

test('refuses two index creates whose new clauses collapse onto one name', () => {
  const owner = { kind: 'table' as const, table: identity('t') };
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner,
            index: tableIndex(['a'], { name: 't_idx', include: ['b'] }),
          },
          {
            kind: 'create-index',
            owner,
            index: tableIndex(['a'], { name: 't_idx', include: ['c'] }),
          },
        ),
      ),
    'refusing to render: index creates on public.t would share the name "t_idx": an index named "t_idx" on (a) INCLUDE (b) and an index named "t_idx" on (a) INCLUDE (c)',
  );
});

test('the duplicate-name guard shows raw expression text in untruncated predictions', () => {
  const owner = { kind: 'table' as const, table: identity('t') };
  assertRefusal(
    () =>
      renderSql(
        planOf(
          { kind: 'create-index', owner, index: tableIndex([{ expression: 'a + 1' }]) },
          { kind: 'create-index', owner, index: tableIndex([{ expression: 'a + 2' }]) },
        ),
      ),
    'refusing to render: index creates on public.t would share the name "t_expr_idx": an unnamed index on (a + 1) (predicting "t_a + 1_idx") and an unnamed index on (a + 2) (predicting "t_a + 2_idx")',
  );
});

test('refuses two tables in one schema that claim the same index name', () => {
  // An index name is schema-wide, not owner-scoped: a create on public.u cannot reuse a name
  // already claimed by a create on public.t, even though the two owners differ.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a'], { name: 'shared_idx' }),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('u') },
            index: tableIndex(['b'], { name: 'shared_idx' }),
          },
        ),
      ),
    'refusing to render: index creates on public.u would share the name "shared_idx": an index named "shared_idx" on (a) and an index named "shared_idx" on (b)',
  );
});

test('refuses same-kind constraint twins: unnamed beside the explicit conventional name', () => {
  // PostgreSQL names the first unnamed unique on (a) `t_a_key`, then rejects the second
  // constraint that claims the same table-scoped name.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'add-unique-constraint',
            table: identity('t'),
            uniqueConstraint: uniqueConstraint(['a']),
          },
          {
            kind: 'add-unique-constraint',
            table: identity('t'),
            uniqueConstraint: uniqueConstraint(['b'], { name: 't_a_key' }),
          },
        ),
      ),
    'refusing to render: constraint creates on public.t would share the name "t_a_key": a unique constraint on (a) and a unique constraint named "t_a_key" on (b)',
  );
});

test('refuses cross-kind constraint twins: a check beside a unique of the same name', () => {
  // Constraint names are table-scoped and kind-agnostic: a named check and a synthesized
  // unique on another column still collide when both resolve to one name on one table.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'add-unique-constraint',
            table: identity('t'),
            uniqueConstraint: uniqueConstraint(['a']),
          },
          {
            kind: 'add-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('b > 0', { name: 't_a_key' }),
          },
        ),
      ),
    'refusing to render: constraint creates on public.t would share the name "t_a_key": a unique constraint on (a) and a check constraint named "t_a_key" on (b > 0)',
  );
});

test('refuses two explicit constraints sharing one name on one table', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'add-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('a > 0', { name: 'ck' }),
          },
          {
            kind: 'add-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('b > 0', { name: 'ck' }),
          },
        ),
      ),
    'refusing to render: constraint creates on public.t would share the name "ck": a check constraint named "ck" on (a > 0) and a check constraint named "ck" on (b > 0)',
  );
});

test('create-table inline primary keys claim both constraint and index names', () => {
  // The inline PK of a created table owns `t_pkey` in the constraint namespace and in the
  // schema-wide index namespace (through its backing index). A later named PK claims both.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-table',
            table: table('t', {
              columns: [column('a')],
              primaryKey: { columns: ['a'] },
            }),
          },
          {
            kind: 'add-primary-key',
            table: identity('t'),
            primaryKey: { columns: ['b'], name: 't_pkey' },
          },
        ),
      ),
    'refusing to render: constraint creates on public.t would share the name "t_pkey": a primary key on (a) and a primary key named "t_pkey" on (b)',
  );
});

test('create-table inline notNullName claims the constraint namespace', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf({
          kind: 'create-table',
          table: table('t', {
            columns: [
              column('c', { notNull: true, notNullName: 'nn_c' }),
              column('d', { notNull: true, notNullName: 'nn_c' }),
            ],
          }),
        }),
        { targetVersion: 18 },
      ),
    'refusing to render: constraint creates on public.t would share the name "nn_c": a not-null constraint named "nn_c" on column c and a not-null constraint named "nn_c" on column d',
  );
});

test('add-column inline notNullName claims the constraint namespace', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'add-column',
            table: identity('t'),
            column: column('c', { notNull: true, notNullName: 'nn_c' }),
          },
          { kind: 'add-not-null', table: identity('t'), column: 'd', name: 'nn_c' },
        ),
        { targetVersion: 18 },
      ),
    'refusing to render: constraint creates on public.t would share the name "nn_c": a not-null constraint named "nn_c" on column c and a not-null constraint named "nn_c" on column d',
  );
});

test('a constraint add claims its backing index in the schema-wide namespace', () => {
  // A unique constraint creates a backing index named after the constraint, so that name
  // cannot also be claimed by a standalone create-index on the same schema.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'add-unique-constraint',
            table: identity('t'),
            uniqueConstraint: uniqueConstraint(['a']),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['b'], { name: 't_a_key' }),
          },
        ),
      ),
    'refusing to render: index creates on public.t would share the name "t_a_key": the backing index of a unique constraint on (a) and an index named "t_a_key" on (b)',
  );
});

test('explicit constraint names that clip to one server form collide', () => {
  // The guard compares the stored form, so two over-long explicit names with the same first
  // 63 bytes collide; the full stated names stay visible in the refusal.
  const first = `${'x'.repeat(70)}a`;
  const second = `${'x'.repeat(70)}b`;
  const server = 'x'.repeat(63);

  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'add-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('a > 0', { name: first }),
          },
          {
            kind: 'add-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('b > 0', { name: second }),
          },
        ),
      ),
    `refusing to render: constraint creates on public.t would share the name "${server}": ` +
      `a check constraint named "${first}" on (a > 0) and ` +
      `a check constraint named "${second}" on (b > 0)`,
  );
});

test('over-long explicit index names on two tables clip onto one schema-wide name', () => {
  const first = `${'y'.repeat(70)}a`;
  const second = `${'y'.repeat(70)}b`;
  const server = 'y'.repeat(63);

  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a'], { name: first }),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('u') },
            index: tableIndex(['b'], { name: second }),
          },
        ),
      ),
    `refusing to render: index creates on public.u would share the name "${server}": ` +
      `an index named "${first}" on (a) and an index named "${second}" on (b)`,
  );
});

test('a drop and a create of one constraint name coexist across the polarity', () => {
  // Polarity is part of both claim keys: a constraint recreated under one name still renders.
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint('a > 0', { name: 'ck' }),
        },
        {
          kind: 'add-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint('b > 0', { name: 'ck' }),
        },
      ),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP CONSTRAINT ck;',
      'ALTER TABLE public.t ADD CONSTRAINT ck CHECK (b > 0);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a dropped index and a created index of one name coexist across tables', () => {
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a'], { name: 'shared_idx' }),
        },
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('u') },
          index: tableIndex(['b'], { name: 'shared_idx' }),
        },
      ),
    ),
    [
      'BEGIN;',
      'DROP INDEX public.shared_idx;',
      'CREATE INDEX shared_idx ON public.u USING btree (b);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a target explicit twin refuses against a baseline-materialized unnamed index', () => {
  // The baseline's unnamed index is materialized by PostgreSQL as `t_a_idx`. The target keeps it
  // and adds an explicit index named `t_a_idx`, so the plan's create would collide at apply.
  const columns = [column('a', { type: 'integer' }), column('b', { type: 'integer' })];
  const baseline = model(table('t', { columns, indexes: [tableIndex(['a'])] }));
  const target = model(
    table('t', { columns, indexes: [tableIndex(['a']), tableIndex(['b'], { name: 't_a_idx' })] }),
  );

  assertRefusal(
    () => renderSql(plan(baseline, target), { baseline }),
    'refusing to render: index creates on public.t would share the name "t_a_idx" with a baseline index: an unnamed index on (a) and an index named "t_a_idx" on (b)',
  );
});

test('a drop then recreate of one baseline name is accepted', () => {
  const baseline = model(
    table('t', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
      indexes: [tableIndex(['a'], { name: 't_a_idx' })],
    }),
  );

  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a'], { name: 't_a_idx' }),
        },
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['b'], { name: 't_a_idx' }),
        },
      ),
      { baseline },
    ),
    [
      'BEGIN;',
      'DROP INDEX public.t_a_idx;',
      'CREATE INDEX t_a_idx ON public.t USING btree (b);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('drop-table releases the baseline indexes and constraints of the removed table', () => {
  const baseline = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      indexes: [tableIndex(['id'], { name: 't_id_idx' })],
      checkConstraints: [checkConstraint('id > 0', { name: 't_id_ck' })],
    }),
  );
  const recreated = table('t', {
    columns: [column('id', { type: 'integer' })],
    primaryKey: { name: 't_id_idx', columns: ['id'] },
  });
  const steps = [
    { kind: 'drop-table', table: identity('t') } as Step,
    { kind: 'create-table', table: recreated } as Step,
    {
      kind: 'add-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('id > 0', { name: 't_id_ck' }),
    } as Step,
  ];

  assert.equal(
    renderSql(planOf(...steps), { baseline }),
    [
      'BEGIN;',
      'DROP TABLE public.t;',
      'CREATE TABLE public.t (',
      '    id integer,',
      '    CONSTRAINT t_id_idx PRIMARY KEY (id)',
      ');',
      'ALTER TABLE public.t ADD CONSTRAINT t_id_ck CHECK (id > 0);',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The control keeps both names on a surviving table, so the drop releases nothing and the
  // same recreated names must be refused — the release above is load-bearing.
  const retained = model(
    table('u', {
      columns: [column('id', { type: 'integer' })],
      indexes: [tableIndex(['id'], { name: 't_id_idx' })],
      checkConstraints: [checkConstraint('id > 0', { name: 't_id_ck' })],
    }),
  );
  assertRefusal(
    () => renderSql(planOf(...steps), { baseline: retained }),
    'refusing to render: index creates on public.t would share the name "t_id_idx" with a baseline index: an index named "t_id_idx" on (id) and the backing index of a primary key named "t_id_idx" on (id)',
  );
});

test('drop-column releases the column constraints and indexes of the baseline', () => {
  // Both names belong to column `a`, which the plan drops: PostgreSQL drops its named not-null
  // constraint and its index with the column, so neither name is occupied afterwards.
  const baseline = model(
    table('t', {
      columns: [
        column('a', { type: 'integer', notNull: true, notNullName: 't_a_nn' }),
        column('b', { type: 'integer' }),
      ],
      indexes: [tableIndex(['a'], { name: 't_a_idx' })],
    }),
  );

  assert.equal(
    renderSql(
      planOf(
        { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'integer' }) },
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['b'], { name: 't_a_idx' }),
        },
        { kind: 'add-not-null', table: identity('t'), column: 'b', name: 't_a_nn' },
      ),
      { baseline, targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP COLUMN a;',
      'CREATE INDEX t_a_idx ON public.t USING btree (b);',
      'ALTER TABLE public.t ADD CONSTRAINT t_a_nn NOT NULL b;',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The control puts both names on the column the plan keeps, so drop-column releases nothing.
  const retained = model(
    table('t', {
      columns: [
        column('a', { type: 'integer' }),
        column('b', { type: 'integer', notNull: true, notNullName: 't_a_nn' }),
      ],
      indexes: [tableIndex(['b'], { name: 't_a_idx' })],
    }),
  );
  assertRefusal(
    () =>
      renderSql(
        planOf(
          { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'integer' }) },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['b'], { name: 't_a_idx' }),
          },
          { kind: 'add-not-null', table: identity('t'), column: 'b', name: 't_a_nn' },
        ),
        { baseline: retained, targetVersion: 18 },
      ),
    'refusing to render: index creates on public.t would share the name "t_a_idx" with a baseline index: an index named "t_a_idx" on (b) and an index named "t_a_idx" on (b)',
  );
});

test('drop-column releases a baseline check constraint that references the column', () => {
  // PostgreSQL drops a check constraint with the column its expression references, so its name
  // is free for a new check on the column the plan keeps.
  const baseline = model(
    table('t', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
      checkConstraints: [checkConstraint('a > 0', { name: 't_a_ck' })],
    }),
  );
  const steps = [
    { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'integer' }) } as Step,
    {
      kind: 'add-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('b > 0', { name: 't_a_ck' }),
    } as Step,
  ];

  assert.equal(
    renderSql(planOf(...steps), { baseline }),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP COLUMN a;',
      'ALTER TABLE public.t ADD CONSTRAINT t_a_ck CHECK (b > 0);',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The control keeps the baseline check on the surviving column, so the release is load-bearing.
  const retained = model(
    table('t', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
      checkConstraints: [checkConstraint('b > 0', { name: 't_a_ck' })],
    }),
  );
  assertRefusal(
    () => renderSql(planOf(...steps), { baseline: retained }),
    'refusing to render: constraint creates on public.t would share the name "t_a_ck" with a baseline constraint: a check constraint named "t_a_ck" on (b > 0) and a check constraint named "t_a_ck" on (b > 0)',
  );
});

test('drop-column releases a baseline exclusion constraint and its backing index', () => {
  const baseline = model({
    ...table('t', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
    }),
    exclusionConstraints: [exclusionConstraint('a WITH =', { name: 't_a_excl' })],
  });
  const steps = [
    { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'integer' }) } as Step,
    {
      kind: 'add-exclusion-constraint',
      table: identity('t'),
      exclusionConstraint: exclusionConstraint('b WITH =', { name: 't_a_excl' }),
    } as Step,
  ];

  assert.equal(
    renderSql(planOf(...steps), { baseline }),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP COLUMN a;',
      'ALTER TABLE public.t ADD CONSTRAINT t_a_excl EXCLUDE USING gist (b WITH =);',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The control puts the baseline exclusion on the surviving column, so nothing is released.
  const retained = model({
    ...table('t', {
      columns: [column('a', { type: 'integer' }), column('b', { type: 'integer' })],
    }),
    exclusionConstraints: [exclusionConstraint('b WITH =', { name: 't_a_excl' })],
  });
  assertRefusal(
    () => renderSql(planOf(...steps), { baseline: retained }),
    'refusing to render: constraint creates on public.t would share the name "t_a_excl" with a baseline constraint: an exclusion constraint named "t_a_excl" on (b WITH =) and an exclusion constraint named "t_a_excl" on (b WITH =)',
  );
});

test('drop-column releases a baseline expression index that references the column', () => {
  const baseline = model(
    table('t', {
      columns: [column('a', { type: 'text' }), column('b', { type: 'text' })],
      indexes: [tableIndex([{ expression: 'lower(a)' }], { name: 't_a_expr_idx' })],
    }),
  );
  const steps = [
    { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'text' }) } as Step,
    {
      kind: 'create-index',
      owner: { kind: 'table', table: identity('t') },
      index: tableIndex(['b'], { name: 't_a_expr_idx' }),
    } as Step,
  ];

  assert.equal(
    renderSql(planOf(...steps), { baseline }),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP COLUMN a;',
      'CREATE INDEX t_a_expr_idx ON public.t USING btree (b);',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The control keeps the expression on the surviving column, so nothing is released.
  const retained = model(
    table('t', {
      columns: [column('a', { type: 'text' }), column('b', { type: 'text' })],
      indexes: [tableIndex([{ expression: 'lower(b)' }], { name: 't_a_expr_idx' })],
    }),
  );
  assertRefusal(
    () => renderSql(planOf(...steps), { baseline: retained }),
    'refusing to render: index creates on public.t would share the name "t_a_expr_idx" with a baseline index: an index named "t_a_expr_idx" on (lower(b)) and an index named "t_a_expr_idx" on (b)',
  );
});

test('an absent baseline leaves rendering byte-identical', () => {
  const columns = [column('a', { type: 'integer' }), column('b', { type: 'integer' })];
  const baseline = model(table('t', { columns, indexes: [tableIndex(['a'])] }));
  const target = model(
    table('t', { columns, indexes: [tableIndex(['a']), tableIndex(['b'], { name: 't_a_idx' })] }),
  );
  const planned = plan(baseline, target);
  const expected = [
    'BEGIN;',
    'CREATE INDEX t_a_idx ON public.t USING btree (b);',
    'COMMIT;',
    '',
  ].join('\n');

  assert.equal(renderSql(planned), expected);
  assert.equal(renderSql(planned, {}), expected);
  assert.equal(renderSql(planned, { baseline: undefined }), expected);
  assertRefusal(
    () => renderSql(planned, { baseline }),
    'refusing to render: index creates on public.t would share the name "t_a_idx" with a baseline index: an unnamed index on (a) and an index named "t_a_idx" on (b)',
  );
});

test('PostgreSQL 18 claims unnamed not-null columns in create-table and add-column', () => {
  // PG18 materializes an unnamed NOT NULL as `<table>_<column>_not_null`. An explicit constraint
  // that takes the same table-scoped name must therefore be refused; below 18 there is no row.
  const message =
    'refusing to render: constraint creates on public.t would share the name "t_c_not_null": ' +
    'a not-null constraint on column c and a not-null constraint named "t_c_not_null" on column d';

  assertRefusal(
    () =>
      renderSql(
        planOf({
          kind: 'create-table',
          table: table('t', {
            columns: [
              column('c', { notNull: true }),
              column('d', { notNull: true, notNullName: 't_c_not_null' }),
            ],
          }),
        }),
        { targetVersion: 18 },
      ),
    message,
  );
  assertRefusal(
    () =>
      renderSql(
        planOf(
          { kind: 'add-column', table: identity('t'), column: column('c', { notNull: true }) },
          {
            kind: 'add-not-null',
            table: identity('t'),
            column: 'd',
            name: 't_c_not_null',
          },
        ),
        { targetVersion: 18 },
      ),
    message,
  );
});

test('PostgreSQL 18 claims unnamed add-not-null and drop-not-null facts', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf(
          { kind: 'add-not-null', table: identity('t'), column: 'c' },
          {
            kind: 'add-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('c > 0', { name: 't_c_not_null' }),
          },
        ),
        { targetVersion: 18 },
      ),
    'refusing to render: constraint creates on public.t would share the name "t_c_not_null": ' +
      'a not-null constraint on column c and a check constraint named "t_c_not_null" on (c > 0)',
  );
  assertRefusal(
    () =>
      renderSql(
        planOf(
          { kind: 'drop-not-null', table: identity('t'), column: 'c' },
          {
            kind: 'drop-check-constraint',
            table: identity('t'),
            checkConstraint: checkConstraint('c > 0', { name: 't_c_not_null' }),
          },
        ),
        { targetVersion: 18 },
      ),
    'refusing to render: constraint drops on public.t would share the name "t_c_not_null": ' +
      'a not-null constraint on column c and a check constraint named "t_c_not_null" on (c > 0)',
  );
});

test('before PostgreSQL 18 an unnamed not-null fact claims no name', () => {
  const unnamed: Step[] = [
    { kind: 'add-column', table: identity('t'), column: column('c', { notNull: true }) },
  ];
  const expected = [
    'BEGIN;',
    'ALTER TABLE public.t ADD COLUMN c text NOT NULL;',
    'COMMIT;',
    '',
  ].join('\n');

  for (const targetVersion of [13, 17, 18]) {
    assert.equal(renderSql(planOf(...unnamed), { targetVersion }), expected);
  }
  // The named half is no longer a silent claim below 18: it refuses instead.
  const named: Step[] = [
    ...unnamed,
    { kind: 'add-not-null', table: identity('t'), column: 'd', name: 't_c_not_null' },
  ];
  assertRefusal(
    () => renderSql(planOf(...named), { targetVersion: 13 }),
    'refusing to render for PostgreSQL 13: named NOT NULL on public.t column d needs PostgreSQL 18 or newer',
  );
});

test('PostgreSQL 18 baseline occupancy releases a synthesized not-null name on drop-column', () => {
  const baseline = model(
    table('t', {
      columns: [column('a', { type: 'integer', notNull: true }), column('b', { type: 'integer' })],
    }),
  );
  const steps: Step[] = [
    { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'integer' }) },
    { kind: 'add-not-null', table: identity('t'), column: 'b', name: 't_a_not_null' },
  ];

  assert.equal(
    renderSql(planOf(...steps), { baseline, targetVersion: 18 }),
    [
      'BEGIN;',
      'ALTER TABLE public.t DROP COLUMN a;',
      'ALTER TABLE public.t ADD CONSTRAINT t_a_not_null NOT NULL b;',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The control puts the synthesized name on the column the plan keeps: dropping `a` releases
  // `t_a_not_null`, not `t_b_not_null`, so the create must still be refused.
  const retained = model(
    table('t', {
      columns: [
        column('a', { type: 'integer' }),
        column('b', { type: 'integer', notNull: true }),
        column('c', { type: 'integer' }),
      ],
    }),
  );
  const retainedSteps: Step[] = [
    { kind: 'drop-column', table: identity('t'), column: column('a', { type: 'integer' }) },
    { kind: 'add-not-null', table: identity('t'), column: 'c', name: 't_b_not_null' },
  ];
  assertRefusal(
    () => renderSql(planOf(...retainedSteps), { baseline: retained, targetVersion: 18 }),
    'refusing to render: constraint creates on public.t would share the name "t_b_not_null" ' +
      'with a baseline constraint: a not-null constraint on column b and ' +
      'a not-null constraint named "t_b_not_null" on column c',
  );
  // Below 18 the baseline has no not-null constraint row, so nothing is occupied. The named add
  // half is declaration-gated there, so the control keeps only the drop step.
  assert.doesNotThrow(() =>
    renderSql(planOf(retainedSteps[0]!), { baseline: retained, targetVersion: 13 }),
  );
});

test('PostgreSQL 18 baseline occupancy releases a synthesized not-null name on drop-table', () => {
  const baseline = model(
    table('t', { columns: [column('a', { type: 'integer', notNull: true })] }),
  );
  const steps: Step[] = [
    { kind: 'drop-table', table: identity('t') },
    {
      kind: 'create-table',
      table: table('t', {
        columns: [column('b', { type: 'integer', notNull: true, notNullName: 't_a_not_null' })],
      }),
    },
  ];

  assert.equal(
    renderSql(planOf(...steps), { baseline, targetVersion: 18 }),
    [
      'BEGIN;',
      'DROP TABLE public.t;',
      'CREATE TABLE public.t (',
      '    b integer CONSTRAINT t_a_not_null NOT NULL',
      ');',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('index drops are schema-qualified, named or synthesized, both kinds', () => {
  // A bare `DROP INDEX` name resolves through `search_path`, so an index on a non-public
  // table must be dropped as `<schema>.<name>`; the name is synthesized when absent, exactly
  // as `CREATE INDEX` would have PostgreSQL name it.
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: { schema: 'app', name: 'probe' } },
          index: tableIndex(['c'], { name: 'probe_new_idx' }),
        },
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: { schema: 'app', name: 'probe' } },
          index: tableIndex(['a', 'b']),
        },
      ),
    ),
    [
      'BEGIN;',
      'DROP INDEX app.probe_new_idx;',
      'DROP INDEX app.probe_a_b_idx;',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // The concurrent kind carries the same qualification and renders bare in its standalone
  // group; the table's schema and the index name are quoted when their shape requires it.
  assert.equal(
    renderSql({
      steps: [
        {
          kind: 'drop-index-concurrently',
          owner: { kind: 'table', table: { schema: 'App', name: 'Probe' } },
          index: tableIndex(['c'], { name: 'we"ird', concurrently: true }),
        },
      ],
      groups: [{ start: 0, end: 1, transactional: false }],
    }),
    'DROP INDEX CONCURRENTLY "App"."we""ird";\n',
  );
});

test('renders long unnamed drops in their server forms, index and constraints', () => {
  // PostgreSQL stores an identifier of at most 63 bytes: a synthesized name longer than that
  // is shrunk by `makeObjectName`, and the drop must name the stored form to apply.
  const long = 't'.repeat(70);
  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity(long) },
          index: tableIndex(['a']),
        },
        { kind: 'drop-primary-key', table: identity(long), primaryKey: { columns: ['id'] } },
        {
          kind: 'drop-unique-constraint',
          table: identity(long),
          uniqueConstraint: uniqueConstraint(['a']),
        },
        {
          kind: 'drop-check-constraint',
          table: identity(long),
          checkConstraint: checkConstraint('a > 0'),
        },
        {
          kind: 'drop-foreign-key',
          table: identity(long),
          foreignKey: foreignKey(['a'], identity('u')),
        },
      ),
    ),
    [
      'BEGIN;',
      `DROP INDEX public.${'t'.repeat(57)}_a_idx;`,
      `ALTER TABLE public.${long} DROP CONSTRAINT ${'t'.repeat(58)}_pkey;`,
      `ALTER TABLE public.${long} DROP CONSTRAINT ${'t'.repeat(57)}_a_key;`,
      `ALTER TABLE public.${long} DROP CONSTRAINT ${'t'.repeat(55)}_a_check;`,
      `ALTER TABLE public.${long} DROP CONSTRAINT ${'t'.repeat(56)}_a_fkey;`,
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders an explicit index drop name exactly as written, even over 63 bytes', () => {
  // PostgreSQL clips an explicit identifier at parse time; the residual is documented, not
  // fixed, so the renderer keeps the model's spelling.
  const explicit = `${'t'.repeat(57)}_a_idx${'y'.repeat(10)}`;
  assert.equal(
    renderSql(
      planOf({
        kind: 'drop-index',
        owner: { kind: 'table', table: identity('t') },
        index: tableIndex(['a'], { name: explicit }),
      }),
    ),
    `BEGIN;\nDROP INDEX public.${explicit};\nCOMMIT;\n`,
  );
});

test('renders concurrent index kinds bare, one standalone group each', () => {
  const concurrentDrop: Step = {
    kind: 'drop-index-concurrently',
    owner: { kind: 'table', table: identity('t') },
    index: tableIndex(['a'], { name: 't_old_idx', concurrently: true }),
  };
  const concurrentCreate: Step = {
    kind: 'create-index-concurrently',
    owner: { kind: 'table', table: identity('t') },
    index: tableIndex(['a', 'b'], { unique: true, name: 't_new_idx', concurrently: true }),
  };

  // A single standalone group stays one bare statement, with no separator.
  assert.equal(
    renderSql({ steps: [concurrentCreate], groups: [{ start: 0, end: 1, transactional: false }] }),
    'CREATE UNIQUE INDEX CONCURRENTLY t_new_idx ON public.t USING btree (a, b);\n',
  );
  // Two standalone groups are separated by a blank line, like any other group pair.
  assert.equal(
    renderSql({
      steps: [concurrentDrop, concurrentCreate],
      groups: [
        { start: 0, end: 1, transactional: false },
        { start: 1, end: 2, transactional: false },
      ],
    }),
    'DROP INDEX CONCURRENTLY public.t_old_idx;\n\nCREATE UNIQUE INDEX CONCURRENTLY t_new_idx ON public.t USING btree (a, b);\n',
  );
});

/**
 * Asserts that `render` throws a `RenderRefusalError` with exactly `message`: `instanceof`
 * pins the exported class, and the text pins the refusal wording.
 */
const assertRefusal = (render: () => unknown, message: string): void => {
  let caught: unknown;
  try {
    render();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof RenderRefusalError)) {
    assert.fail(`expected a RenderRefusalError, caught ${String(caught)}`);
  }
  assert.equal(caught.message, message);
};

/** A plan that resets one column's storage: `main` in the baseline, absent in the target. */
const storageResetPlan = (tableName = 't', columnName = 'c', schema = 'public'): Plan =>
  plan(
    model(table(tableName, { schema, columns: [column(columnName, { storage: 'main' })] })),
    model(table(tableName, { schema, columns: [column(columnName)] })),
  );

/** A plan that resets one column's compression: `pglz` in the baseline, absent in the target. */
const compressionResetPlan = (tableName = 't', columnName = 'c', schema = 'public'): Plan =>
  plan(
    model(table(tableName, { schema, columns: [column(columnName, { compression: 'pglz' })] })),
    model(table(tableName, { schema, columns: [column(columnName)] })),
  );

test('the default target refuses both synthesized resets below their floors', () => {
  // Unset means the PostgreSQL 13 floor, so a plan that removes storage or compression cannot
  // render: `SET STORAGE DEFAULT` needs 16 and `SET COMPRESSION default` needs 14.
  assertRefusal(
    () => renderSql(storageResetPlan()),
    'refusing to render for PostgreSQL 13: SET STORAGE DEFAULT on public.t column c needs PostgreSQL 16 or newer',
  );
  assertRefusal(
    () => renderSql(compressionResetPlan()),
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer',
  );
  // A detected major is guidance only: the refusal still fires, emits no SQL, and keeps the
  // long-standing message byte-identical when absent. With one, a distinct clause names it.
  assertRefusal(
    () => renderSql(compressionResetPlan(), { targetVersion: 13, detectedMajor: 14 }),
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer; connected server 14 could accept this form',
  );
  assertRefusal(
    () => renderSql(compressionResetPlan(), { targetVersion: 13, detectedMajor: 13 }),
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer; connected server 13 also refuses this form',
  );
});

test('target 15 refuses the storage reset and renders the compression reset', () => {
  assertRefusal(
    () => renderSql(storageResetPlan(), { targetVersion: 15 }),
    'refusing to render for PostgreSQL 15: SET STORAGE DEFAULT on public.t column c needs PostgreSQL 16 or newer',
  );
  const at15 = renderSql(compressionResetPlan(), { targetVersion: 15 });
  assert.equal(at15, renderSql(compressionResetPlan(), { targetVersion: 16 }));
  assert.equal(
    at15,
    'BEGIN;\nALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION default;\nCOMMIT;\n',
  );
});

test('target 16 renders both synthesized resets', () => {
  const { baseline, target } = standaloneAttributeScene();
  assert.equal(renderSql(plan(baseline, target), { targetVersion: 16 }), STANDALONE_ATTRIBUTE_SQL);
});

test('the reset floors are PostgreSQL 14 for compression and 16 for storage', () => {
  const compressionAt14 = renderSql(compressionResetPlan(), { targetVersion: 14 });
  assert.equal(compressionAt14, renderSql(compressionResetPlan(), { targetVersion: 16 }));
  assertRefusal(
    () => renderSql(storageResetPlan(), { targetVersion: 14 }),
    'refusing to render for PostgreSQL 14: SET STORAGE DEFAULT on public.t column c needs PostgreSQL 16 or newer',
  );
  assertRefusal(
    () => renderSql(compressionResetPlan(), { targetVersion: 13 }),
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer',
  );
  assertRefusal(
    () => renderSql(storageResetPlan(), { targetVersion: 13 }),
    'refusing to render for PostgreSQL 13: SET STORAGE DEFAULT on public.t column c needs PostgreSQL 16 or newer',
  );
  // The connected server never becomes the emission authority: every target that emits the reset
  // emits byte-identical SQL with and without the guidance, and the other floors ignore it too.
  const expected =
    'BEGIN;\nALTER TABLE ONLY public.t ALTER COLUMN c SET COMPRESSION default;\nCOMMIT;\n';
  for (const targetVersion of [14, 16, 18, 19]) {
    const withGuidance = renderSql(compressionResetPlan(), { targetVersion, detectedMajor: 14 });
    assert.equal(withGuidance, expected);
    assert.equal(withGuidance, renderSql(compressionResetPlan(), { targetVersion }));
  }
  assertRefusal(
    () => renderSql(storageResetPlan(), { targetVersion: 13, detectedMajor: 14 }),
    'refusing to render for PostgreSQL 13: SET STORAGE DEFAULT on public.t column c needs PostgreSQL 16 or newer',
  );
  const declared = plan(
    model(),
    model(table('t', { columns: [column('c', { compression: 'lz4' })] })),
  );
  assertRefusal(
    () => renderSql(declared, { targetVersion: 13, detectedMajor: 14 }),
    'refusing to render for PostgreSQL 13: COMPRESSION lz4 on public.t column c needs PostgreSQL 14 or newer',
  );
});

test('declarations below their floors refuse, and render as declared at 18', () => {
  // An explicit storage letter stays valid everywhere, but a named not-null (inline or added),
  // NOT ENFORCED and explicit compression refuse below their own floors even without a target
  // model in the options: the plan steps carry them. The first offender is the inline name.
  const declared = planOf(
    {
      kind: 'add-column',
      table: identity('t'),
      column: column('c', {
        storage: 'external',
        compression: 'lz4',
        notNull: true,
        notNullName: 'nn_c',
      }),
    },
    { kind: 'add-not-null', table: identity('t'), column: 'd', name: 'nn_d' },
    {
      kind: 'add-check-constraint',
      table: identity('t'),
      checkConstraint: checkConstraint('c IS NOT NULL', {
        name: 'ck',
        enforcement: 'not-enforced',
      }),
    },
  );
  for (const targetVersion of [13, 14, 16]) {
    assertRefusal(
      () => renderSql(declared, { targetVersion }),
      `refusing to render for PostgreSQL ${targetVersion}: named NOT NULL on public.t column c needs PostgreSQL 18 or newer`,
    );
  }
  const at18 = renderSql(declared, { targetVersion: 18 });
  assert.match(at18, /SET STORAGE EXTERNAL;/);
  assert.match(at18, /SET COMPRESSION lz4;/);
  assert.match(at18, /CONSTRAINT nn_c NOT NULL/);
  assert.match(at18, /ADD CONSTRAINT nn_d NOT NULL d;/);
  assert.match(at18, /NOT ENFORCED/);
});

test('a declaration-floor refusal precedes a name-collision refusal', () => {
  // The gate runs before `assertNamesUnique`, so a plan that is both below a declaration floor and
  // name-colliding reports the declaration; the control keeps the collision alone. Swapping the
  // two guards would make the first assertion report the collision instead.
  const colliding: readonly Step[] = [
    {
      kind: 'create-index',
      owner: { kind: 'table', table: identity('t') },
      index: tableIndex(['c'], { name: 't_c_idx' }),
    },
    {
      kind: 'create-index',
      owner: { kind: 'table', table: identity('t') },
      index: tableIndex(['c'], { name: 't_c_idx' }),
    },
  ];
  const declarationAndCollision = planOf(
    {
      kind: 'add-column',
      table: identity('t'),
      column: column('c', { notNull: true, notNullName: 'nn_c' }),
    },
    ...colliding,
  );
  const collisionOnly = planOf(
    { kind: 'add-column', table: identity('t'), column: column('c') },
    ...colliding,
  );

  assertRefusal(
    () => renderSql(declarationAndCollision, { targetVersion: 13 }),
    'refusing to render for PostgreSQL 13: named NOT NULL on public.t column c needs PostgreSQL 18 or newer',
  );
  assertRefusal(
    () => renderSql(collisionOnly, { targetVersion: 13 }),
    'refusing to render: index creates on public.t would share the name "t_c_idx": an index named "t_c_idx" on (c) and an index named "t_c_idx" on (c)',
  );
});

test('a reset-free plan with an explicit compression method refuses at 13', () => {
  const planned = plan(
    model(),
    model(
      table('t', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('c', { storage: 'external', compression: 'pglz' }),
        ],
      }),
    ),
  );
  assertRefusal(
    () => renderSql(planned),
    'refusing to render for PostgreSQL 13: COMPRESSION pglz on public.t column c needs PostgreSQL 14 or newer',
  );
  const outputs = [14, 16, 18].map((targetVersion) => renderSql(planned, { targetVersion }));
  for (const output of outputs) {
    assert.equal(
      output,
      outputs[0],
      'a reset-free plan renders identically at every floor-or-newer target',
    );
  }
});

test('the first reset in plan order names itself', () => {
  // The gate sits in the emitter, so the first offending statement aborts the render; the later
  // storage reset never gets a chance to report.
  const planned = planOf(
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'c',
      fields: [{ field: 'compression', before: 'pglz' }],
    },
    {
      kind: 'alter-column',
      table: identity('t'),
      name: 'c',
      fields: [{ field: 'storage', before: 'main' }],
    },
  );

  assertRefusal(
    () => renderSql(planned, { targetVersion: 13 }),
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer',
  );
});

test('a refusal message quotes odd identifiers exactly as the SQL does', () => {
  assertRefusal(
    () => renderSql(storageResetPlan('Odd Table', 'Odd Col', 'Odd Schema')),
    'refusing to render for PostgreSQL 13: SET STORAGE DEFAULT on "Odd Schema"."Odd Table" column "Odd Col" needs PostgreSQL 16 or newer',
  );
});

test('a target-absent storage with a type change emits no reset and never refuses', () => {
  // The merged TYPE statement resets storage itself, so the carrier branch emits only explicit
  // values; the gate mirrors that emission and stays silent at the 13 floor.
  const baseline = model(table('t', { columns: [column('c', { storage: 'main' })] }));
  const target = model(table('t', { columns: [column('c', { type: 'character varying(12)' })] }));
  const at13 = renderSql(plan(baseline, target));

  assert.equal(
    at13,
    'BEGIN;\nALTER TABLE public.t ALTER COLUMN c TYPE character varying(12);\nCOMMIT;\n',
  );
  assert.ok(!at13.includes('SET STORAGE'), 'the TYPE reset covers the absent target');
  assert.equal(at13, renderSql(plan(baseline, target), { targetVersion: 16 }));
});

test('a target below the floor or not an integer is a plain Error', () => {
  assert.throws(() => renderSql(storageResetPlan(), { targetVersion: 12 }), {
    name: 'Error',
    message: 'targetVersion must be a PostgreSQL major of 13 or newer, got 12',
  });
  assert.throws(() => renderSql(storageResetPlan(), { targetVersion: 13.5 }), {
    name: 'Error',
    message: 'targetVersion must be a PostgreSQL major of 13 or newer, got 13.5',
  });
  // A connected-server major is validated the same way when supplied. At target 13 a floor check
  // would otherwise refuse; at 18 there is no floor check at all. Validation wins in both cases.
  for (const detectedMajor of [12, 13.5]) {
    for (const targetVersion of [13, 18]) {
      assert.throws(() => renderSql(compressionResetPlan(), { targetVersion, detectedMajor }), {
        name: 'Error',
        message: `detectedMajor must be a PostgreSQL major of 13 or newer, got ${detectedMajor}`,
      });
    }
  }
  assertRefusal(
    () => renderSql(storageResetPlan(), {}),
    'refusing to render for PostgreSQL 13: SET STORAGE DEFAULT on public.t column c needs PostgreSQL 16 or newer',
  );
});

test('refuses two index creates on one table that resolve to one name', () => {
  // The reproduced shape: an unnamed index (a) beside an explicit t_a_idx on one table.
  // PostgreSQL would name the first t_a_idx and then reject the second create.
  const target = model(
    table('t', {
      columns: [column('a')],
      indexes: [tableIndex(['a']), tableIndex(['a'], { name: 't_a_idx' })],
    }),
  );

  assertRefusal(
    () => renderSql(plan(model(), target)),
    'refusing to render: index creates on public.t would share the name "t_a_idx": an unnamed index on (a) and an index named "t_a_idx" on (a)',
  );
});

test('refuses two index drops on one table that resolve to one name', () => {
  // The baseline holds the same twin and the target keeps the table without its indexes:
  // rendering drops t_a_idx twice, and the second DROP INDEX would fail at apply time.
  const columns = [column('a')];
  const baseline = model(
    table('t', {
      columns,
      indexes: [tableIndex(['a']), tableIndex(['a'], { name: 't_a_idx' })],
    }),
  );

  assertRefusal(
    () => renderSql(plan(baseline, model(table('t', { columns })))),
    'refusing to render: index drops on public.t would share the name "t_a_idx": an unnamed index on (a) and an index named "t_a_idx" on (a)',
  );
});

test('refuses two explicit index creates sharing one name', () => {
  // Hand-built: the planner pairs same-named indexes into `index-changed`, so two explicit
  // creates never reach `renderSql` through `plan()` — but the public renderer refuses them.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a'], { name: 't_a_idx' }),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['b'], { name: 't_a_idx' }),
          },
        ),
      ),
    'refusing to render: index creates on public.t would share the name "t_a_idx": an index named "t_a_idx" on (a) and an index named "t_a_idx" on (b)',
  );
});

test('refuses unnamed indexes whose synthesized names collide within one table', () => {
  // A single column `a_b` and the pair `(a, b)` both synthesize `t_a_b_idx`; PostgreSQL would
  // suffix the second name, so the rendered SQL could not round-trip and the plan is refused.
  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a_b']),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a', 'b']),
          },
        ),
      ),
    'refusing to render: index creates on public.t would share the name "t_a_b_idx": an unnamed index on (a_b) and an unnamed index on (a, b)',
  );
});

test('renders an unnamed index beside a differently named explicit one', () => {
  // The synthesized t_a_idx and the explicit t_b_idx differ, so both creates render.
  const target = model(
    table('t', {
      columns: [column('a'), column('b')],
      indexes: [tableIndex(['a']), tableIndex(['b'], { name: 't_b_idx' })],
    }),
  );

  assert.equal(
    renderSql(plan(model(), target)),
    [
      'BEGIN;',
      'CREATE TABLE public.t (',
      '    a text,',
      '    b text',
      ');',
      'CREATE INDEX ON public.t USING btree (a);',
      'CREATE INDEX t_b_idx ON public.t USING btree (b);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders a plain create for an imported index whose IF NOT EXISTS clause was flagged', async () => {
  const dump = [
    `CREATE TABLE public.t (a integer);`,
    `CREATE INDEX IF NOT EXISTS t_a_idx ON public.t USING btree (a);`,
  ].join('\n');

  // The clause is flagged and dropped at import (`import.test.ts` pins the flag) and the
  // conventional name strips, so the plan renders the plain create: a `CREATE INDEX IF NOT
  // EXISTS` re-run would hide the drift, which surfaces at apply instead.
  const { model: imported } = await importDump(dump);
  const sql = renderSql(plan(model(), imported));
  assert.ok(sql.includes('CREATE INDEX ON public.t USING btree (a);'));
  assert.ok(
    sql.indexOf('CREATE INDEX ON public.t USING btree (a);') > sql.indexOf('BEGIN;') &&
      sql.indexOf('CREATE INDEX ON public.t USING btree (a);') < sql.indexOf('COMMIT;'),
    'the index create renders inside the transaction',
  );
  assert.doesNotMatch(sql, /IF NOT EXISTS/);
});

test('renders plain creates for imported tables and sequences whose IF NOT EXISTS was flagged', async () => {
  const dump = [
    `CREATE TABLE IF NOT EXISTS public.t (a integer);`,
    `CREATE SEQUENCE IF NOT EXISTS public.s;`,
  ].join('\n');

  // Both clauses are flagged and dropped at import (`import.test.ts` pins the flags), so the
  // plan renders plain creates; a re-run with the clause would hide drift instead of surfacing
  // it at apply.
  const { model: imported } = await importDump(dump);
  const sql = renderSql(plan(model(), imported));
  assert.ok(sql.includes('CREATE TABLE public.t ('));
  assert.ok(sql.includes('CREATE SEQUENCE public.s AS bigint'));
  assert.doesNotMatch(sql, /IF NOT EXISTS/);
});

test('renders a drop and a create of one name across the polarity', () => {
  // `index-changed` decomposes into a drop and a create of the same name, which is
  // legitimate; only same-polarity duplicates are refused.
  const columns = [column('a'), column('b')];
  const baseline = model(
    table('t', { columns, indexes: [tableIndex(['a'], { name: 't_a_idx' })] }),
  );
  const target = model(table('t', { columns, indexes: [tableIndex(['b'], { name: 't_a_idx' })] }));

  assert.equal(
    renderSql(plan(baseline, target)),
    [
      'BEGIN;',
      'DROP INDEX public.t_a_idx;',
      'CREATE INDEX t_a_idx ON public.t USING btree (b);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('refuses unnamed index predictions that collapse under truncation', () => {
  // Both predictions exceed 63 bytes and collapse onto one server form; without the guard the
  // second create would fail at apply time, or the second drop would be a no-op.
  const hundred = 'x'.repeat(100);
  const hundredOne = 'x'.repeat(101);
  const server = `t_${'x'.repeat(57)}_idx`;

  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex([hundred]),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex([hundredOne]),
          },
        ),
      ),
    `refusing to render: index creates on public.t would share the name "${server}": ` +
      `an unnamed index on (${hundred}) (predicting "t_${hundred}_idx") and ` +
      `an unnamed index on (${hundredOne}) (predicting "t_${hundredOne}_idx")`,
  );
});

test('refuses an unnamed prediction against an explicit name equal to its server form', () => {
  // The explicit name is exactly the server form the unnamed index predicts, so PostgreSQL
  // would name the first index and then reject the second create.
  const hundred = 'x'.repeat(100);
  const server = `t_${'x'.repeat(57)}_idx`;

  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex([hundred]),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a'], { name: server }),
          },
        ),
      ),
    `refusing to render: index creates on public.t would share the name "${server}": ` +
      `an unnamed index on (${hundred}) (predicting "t_${hundred}_idx") and ` +
      `an index named "${server}" on (a)`,
  );
});

test('refuses an explicit name longer than 63 bytes that clips onto a prediction', () => {
  // The guard compares the explicit name in its server form — its first 63 bytes — so the
  // over-long name collides with the unnamed index's truncated prediction. The stated name is
  // already shown in full, so no prediction is repeated for it.
  const hundred = 'x'.repeat(100);
  const server = `t_${'x'.repeat(57)}_idx`;
  const explicit = `${server}${'y'.repeat(10)}`;

  assertRefusal(
    () =>
      renderSql(
        planOf(
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex([hundred]),
          },
          {
            kind: 'create-index',
            owner: { kind: 'table', table: identity('t') },
            index: tableIndex(['a'], { name: explicit }),
          },
        ),
      ),
    `refusing to render: index creates on public.t would share the name "${server}": ` +
      `an unnamed index on (${hundred}) (predicting "t_${hundred}_idx") and ` +
      `an index named "${explicit}" on (a)`,
  );
});

test('renders long unnamed names that do not collapse', () => {
  // Different server forms: the guard must not refuse long names merely for being long.
  const x = 'x'.repeat(100);
  const y = 'y'.repeat(100);

  assert.equal(
    renderSql(
      planOf(
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex([x]),
        },
        {
          kind: 'drop-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex([y]),
        },
      ),
    ),
    [
      'BEGIN;',
      `DROP INDEX public.t_${'x'.repeat(57)}_idx;`,
      `DROP INDEX public.t_${'y'.repeat(57)}_idx;`,
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('partition violations stay plain Error, never RenderRefusalError', () => {
  // The guard runs after the partition assertion, so a malformed plan reports its tiling
  // violation even when it also holds colliding index creates.
  let caught: unknown;
  try {
    renderSql({
      steps: [
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a']),
        },
        {
          kind: 'create-index',
          owner: { kind: 'table', table: identity('t') },
          index: tableIndex(['a'], { name: 't_a_idx' }),
        },
      ],
      groups: [],
    });
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof Error)) assert.fail(`expected an Error, caught ${String(caught)}`);
  assert.ok(!(caught instanceof RenderRefusalError), 'the partition check throws first');
  assert.match(caught.message, /plan\.groups must tile \[0, 2\) in order, but found no groups/);
});

test('binds the SqlRenderer seam', () => {
  const baseline = model();
  const target = model(table('t', { columns: [column('id', { type: 'integer', notNull: true })] }));
  const expected = [
    'BEGIN;',
    'CREATE TABLE public.t (',
    '    id integer NOT NULL',
    ');',
    'COMMIT;',
    '',
  ].join('\n');

  assert.equal(renderSql(plan(baseline, target)), expected);
  assert.equal(sqlRenderer.render(plan(baseline, target)), expected);
});

test('golden: creates every table and attaches foreign keys last', () => {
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

  assertGolden('create-table', model(), model(orders, users, accounts));
});

test('golden: alters columns, primary key, and foreign keys', () => {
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

  assertGolden(
    'alter-table',
    model(events, mail, names, users),
    model(events, mail, names, usersTarget),
  );
});

test('golden: changes primary keys under surviving foreign keys', () => {
  const c = table('c', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'c_pkey', columns: ['id'] },
  });
  const eKey = foreignKey(['c_id'], identity('c'), {
    name: 'e_c_id_fkey',
    referencedColumns: ['id'],
  });
  const e = table('e', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'e_pkey', columns: ['id'] },
    foreignKeys: [eKey],
  });
  const fKey = foreignKey(['c_id'], identity('c'), { name: 'f_c_id_fkey' });
  const f = table('f', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('c_id', { type: 'integer' }),
    ],
    primaryKey: { name: 'f_pkey', columns: ['id'] },
    foreignKeys: [fKey],
  });
  const p = table('p', {
    columns: [
      column('a', { type: 'integer', notNull: true }),
      column('b', { type: 'integer', notNull: true }),
    ],
    primaryKey: { name: 'p_pkey', columns: ['a', 'b'] },
  });
  const qKey = foreignKey(['pa', 'pb'], identity('p'), {
    name: 'q_p_fkey',
    referencedColumns: ['a', 'b'],
  });
  const q = table('q', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('pa', { type: 'integer' }),
      column('pb', { type: 'integer' }),
    ],
    primaryKey: { name: 'q_pkey', columns: ['id'] },
    foreignKeys: [qKey],
  });
  const tKey = foreignKey(['parent_id'], identity('t'), {
    name: 't_parent_id_fkey',
    referencedColumns: ['id'],
  });
  const t = table('t', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    primaryKey: { name: 't_pkey', columns: ['id'] },
    foreignKeys: [tKey],
  });

  const cTarget = { ...c, primaryKey: { name: 'c_pkey_v2', columns: ['id'] } };
  const pTarget = { ...p, primaryKey: { name: 'p_pkey_v2', columns: ['b', 'a'] } };
  const tTarget = { ...t, primaryKey: { name: 't_pkey_v2', columns: ['id'] } };

  assertGolden(
    'primary-key-change',
    model(c, e, f, p, q, t),
    model(cTarget, e, f, pTarget, q, tTarget),
  );
});

test('golden: drops tables in dependency order, breaking a cycle', () => {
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

  assertGolden('drop-table', model(a, b, child, node, parent), model());
});

test('golden: renders a full mixed migration', () => {
  const { baseline, target } = mixedScene();

  assertGolden('mixed', baseline, target);
});

test('structurally equal models in any insertion order render the same SQL', () => {
  const first = mixedScene();
  const second = mixedScene(true);

  const firstSql = renderSql(plan(first.baseline, first.target));
  const secondSql = renderSql(plan(second.baseline, second.target));

  assert.equal(firstSql, secondSql);
  assert.match(firstSql, /ALTER TABLE public\.sessions ADD CONSTRAINT sessions_user_id_fkey/);
});

test('renders CREATE SEQUENCE with every effective option, exactly', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'create-sequence',
        sequence: sequence('s', {
          increment: '-2',
          minValue: '1',
          maxValue: '9223372036854775807',
          start: '9007199254740993',
          cache: '2147483647',
          cycle: true,
        }),
      }),
    ),
    'BEGIN;\nCREATE SEQUENCE public.s AS bigint INCREMENT BY -2 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 9007199254740993 CACHE 2147483647 CYCLE;\nCOMMIT;\n',
  );
});

test('renders one ALTER SEQUENCE statement carrying every changed field, in order', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-sequence',
        sequence: identity('s'),
        fields: [
          { field: 'dataType', before: 'smallint', after: 'integer' },
          { field: 'increment', before: '1', after: '2' },
          { field: 'minValue', before: '1', after: '0' },
          { field: 'maxValue', before: '100', after: '200' },
          { field: 'start', before: '1', after: '5' },
          { field: 'cache', before: '1', after: '4' },
          { field: 'cycle', before: false, after: true },
        ],
      }),
    ),
    'BEGIN;\nALTER SEQUENCE public.s AS integer INCREMENT BY 2 MINVALUE 0 MAXVALUE 200 START WITH 5 CACHE 4 CYCLE;\nCOMMIT;\n',
  );
});

test('renders the AS conversion and the bounds it would move in one statement', () => {
  // The exact repro shape: `AS bigint` alone would rewrite the baseline's integer maximum to
  // bigint's, so the statement restates the target's maximum after the type change.
  const baseline = sequenceModel([sequence('s', { dataType: 'integer', maxValue: '2147483647' })]);
  const target = sequenceModel([sequence('s', { maxValue: '2147483647' })]);

  assert.equal(
    renderSql(plan(baseline, target)),
    'BEGIN;\nALTER SEQUENCE public.s AS bigint MAXVALUE 2147483647;\nCOMMIT;\n',
  );
});

test('renders ownership changes as OWNED BY and OWNED BY NONE', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-sequence',
        sequence: identity('s'),
        fields: [{ field: 'ownedBy', before: owner('old', 'id'), after: owner('new', 'id') }],
      }),
    ),
    'BEGIN;\nALTER SEQUENCE public.s OWNED BY public.new.id;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-sequence',
        sequence: identity('s'),
        fields: [{ field: 'ownedBy', before: owner('old', 'id') }],
      }),
    ),
    'BEGIN;\nALTER SEQUENCE public.s OWNED BY NONE;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-sequence',
        sequence: identity('s'),
        fields: [{ field: 'ownedBy', after: owner('new', 'id') }],
      }),
    ),
    'BEGIN;\nALTER SEQUENCE public.s OWNED BY public.new.id;\nCOMMIT;\n',
  );
});

test('quotes sequence and owner identifiers only when PostgreSQL needs it', () => {
  assert.equal(
    renderSql(planOf({ kind: 'drop-sequence', sequence: { schema: 'user', name: 'select' } })),
    'BEGIN;\nDROP SEQUENCE "user"."select";\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-sequence',
        sequence: { schema: 'public', name: 'Mixed Case' },
        fields: [{ field: 'ownedBy', after: owner('Order', 'we"ird') }],
      }),
    ),
    'BEGIN;\nALTER SEQUENCE public."Mixed Case" OWNED BY public."Order"."we""ird";\nCOMMIT;\n',
  );
});

test('golden: a sequence lifecycle renders create, attach, alter, re-own, and drop', () => {
  const t = table('t', {
    columns: [column('id', { type: 'bigint', notNull: true }), column('x', { type: 'bigint' })],
  });
  const baseline = sequenceModel(
    [sequence('s', { ownedBy: owner('t', 'id') }), sequence('gone')],
    t,
  );
  const target = sequenceModel([sequence('s', { increment: '5', ownedBy: owner('t', 'x') })], t);

  assert.equal(
    renderSql(plan(baseline, target)),
    [
      'BEGIN;',
      'ALTER SEQUENCE public.s OWNED BY public.t.x;',
      'ALTER SEQUENCE public.s INCREMENT BY 5;',
      'DROP SEQUENCE public.gone;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('structurally equal models with sequences in any insertion order render the same SQL', () => {
  const t = table('t', { columns: [column('id', { type: 'bigint', notNull: true })] });
  const baselineSequences = [sequence('a', { ownedBy: owner('t', 'id') }), sequence('b')];
  const baseline = sequenceModel(baselineSequences, t);
  const reversed = sequenceModel([...baselineSequences].reverse(), t);
  const target = sequenceModel([sequence('a', { increment: '9' })], t);

  const first = renderSql(plan(baseline, target));
  const second = renderSql(plan(reversed, target));

  assert.equal(first, second);
  assert.match(first, /^ALTER SEQUENCE public\.a OWNED BY NONE;/m);
  assert.match(first, /^ALTER SEQUENCE public\.a INCREMENT BY 9;/m);
  assert.match(first, /^DROP SEQUENCE public\.b;/m);
});

test('renders ADD GENERATED in full-explicit form, with the name only when modeled', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-identity',
        table: identity('t'),
        name: 'id',
        identity: identityColumn({
          increment: '2',
          start: '5',
          cache: '10',
          cycle: true,
          sequenceName: identity('t_id_seq'),
        }),
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY ( SEQUENCE NAME public.t_id_seq INCREMENT BY 2 MINVALUE 1 MAXVALUE 2147483647 START WITH 5 CACHE 10 CYCLE );\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-identity',
        table: identity('t'),
        name: 'id',
        identity: identityColumn({ generated: 'by default' }),
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY ( INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE );\nCOMMIT;\n',
  );
});

test('renders one ALTER identity statement carrying every changed field, in order', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-identity',
        table: identity('t'),
        name: 'id',
        fields: [
          { field: 'generated', before: 'by default', after: 'always' },
          { field: 'increment', before: '1', after: '5' },
          { field: 'minValue', before: '1', after: '2' },
          { field: 'maxValue', before: '100', after: '200' },
          { field: 'start', before: '1', after: '3' },
          { field: 'cache', before: '1', after: '4' },
          { field: 'cycle', before: true, after: false },
        ],
      }),
    ),
    'BEGIN;\nALTER TABLE public.t ALTER COLUMN id SET GENERATED ALWAYS SET INCREMENT BY 5 SET MINVALUE 2 SET MAXVALUE 200 SET START WITH 3 SET CACHE 4 SET NO CYCLE;\nCOMMIT;\n',
  );
});

test('renders DROP IDENTITY and quotes identity identifiers only when needed', () => {
  assert.equal(
    renderSql(planOf({ kind: 'drop-identity', table: identity('t'), name: 'id' })),
    'BEGIN;\nALTER TABLE public.t ALTER COLUMN id DROP IDENTITY;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'add-identity',
        table: { schema: 'user', name: 'select' },
        name: 'Mixed Case',
        identity: identityColumn({
          generated: 'by default',
          sequenceName: { schema: 'user', name: 'select' },
        }),
      }),
    ),
    'BEGIN;\nALTER TABLE "user"."select" ALTER COLUMN "Mixed Case" ADD GENERATED BY DEFAULT AS IDENTITY ( SEQUENCE NAME "user"."select" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE );\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'alter-identity',
        table: { schema: 'user', name: 'select' },
        name: 'we"ird',
        fields: [{ field: 'increment', before: '1', after: '2' }],
      }),
    ),
    'BEGIN;\nALTER TABLE "user"."select" ALTER COLUMN "we""ird" SET INCREMENT BY 2;\nCOMMIT;\n',
  );
});

test('identity columns render plain and their identity arrives in its own statement', () => {
  const descriptor = identityColumn({ sequenceName: identity('t_id_seq') });
  const target = model(
    table('t', {
      columns: [column('id', { type: 'integer', notNull: true, identity: descriptor })],
    }),
  );

  assert.equal(
    renderSql(plan(model(), target)),
    [
      'BEGIN;',
      'CREATE TABLE public.t (',
      '    id integer NOT NULL',
      ');',
      'ALTER TABLE public.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY ( SEQUENCE NAME public.t_id_seq INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE );',
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.equal(
    renderSql(
      plan(
        model(table('t')),
        model(
          table('t', {
            columns: [column('id', { type: 'integer', notNull: true, identity: descriptor })],
          }),
        ),
      ),
    ),
    [
      'BEGIN;',
      'ALTER TABLE public.t ADD COLUMN id integer NOT NULL;',
      'ALTER TABLE public.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY ( SEQUENCE NAME public.t_id_seq INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE );',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('renders both identity conversions in policy order', () => {
  const serialDefault = "nextval('t_id_seq'::regclass)";
  const serial = {
    tables: [
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true, default: serialDefault })],
      }),
    ],
    sequences: [sequence('t_id_seq', { dataType: 'integer', ownedBy: owner('t', 'id') })],
    views: [],
    extensions: [],
  };
  const identityTarget = model(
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

  assert.equal(
    renderSql(plan(serial, identityTarget)),
    [
      'BEGIN;',
      'ALTER TABLE public.t ALTER COLUMN id DROP DEFAULT;',
      'DROP SEQUENCE public.t_id_seq;',
      'ALTER TABLE public.t ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY ( SEQUENCE NAME public.t_id_seq INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE );',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  const serialTarget = {
    tables: [
      table('t', {
        columns: [column('id', { type: 'integer', notNull: true, default: serialDefault })],
      }),
    ],
    sequences: [sequence('t_id_seq', { dataType: 'integer' })],
    views: [],
    extensions: [],
  };

  assert.equal(
    renderSql(plan(identityTarget, serialTarget)),
    [
      'BEGIN;',
      'ALTER TABLE public.t ALTER COLUMN id DROP IDENTITY;',
      'CREATE SEQUENCE public.t_id_seq AS integer INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1 NO CYCLE;',
      "ALTER TABLE public.t ALTER COLUMN id SET DEFAULT nextval('t_id_seq'::regclass);",
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('golden: adds, alters, and drops identities beside plain column DDL', () => {
  const users = table('users', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn({ sequenceName: identity('users_id_seq') }),
      }),
      column('legacy', { type: 'integer', notNull: true, identity: identityColumn() }),
    ],
  });
  const orders = table('orders', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn({
          increment: '2',
          start: '5',
          cache: '10',
          cycle: true,
          sequenceName: identity('orders_id_seq'),
        }),
      }),
    ],
    primaryKey: { name: 'orders_pkey', columns: ['id'] },
  });
  const usersTarget = table('users', {
    columns: [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn({
          generated: 'by default',
          increment: '2',
          minValue: '0',
          maxValue: '99',
          start: '5',
          cache: '10',
          cycle: true,
          sequenceName: identity('users_id_seq'),
        }),
      }),
      column('legacy', { type: 'integer', notNull: true }),
      column('email', { type: 'integer', notNull: true, identity: identityColumn() }),
    ],
  });

  assertGolden('identity', model(users), model(orders, usersTarget));
});

test('golden: drops and adds unique and check constraints', () => {
  const columns = [
    column('id', { type: 'integer', notNull: true }),
    column('email'),
    column('name'),
    column('age', { type: 'integer' }),
  ];
  const baseline = model(
    table('users', {
      columns,
      uniqueConstraints: [
        uniqueConstraint(['age']),
        uniqueConstraint(['email'], { name: 'users_email_key' }),
      ],
      checkConstraints: [
        checkConstraint('age >= 0', { name: 'users_age_check' }),
        checkConstraint('age <= 150'),
      ],
    }),
  );
  const target = model(
    table('users', {
      columns,
      uniqueConstraints: [
        uniqueConstraint(['email'], { name: 'users_email_key' }),
        uniqueConstraint(['name'], { name: 'users_name_key' }),
      ],
      checkConstraints: [
        checkConstraint('age >= 18', { name: 'users_age_check' }),
        checkConstraint('age <= 150'),
      ],
    }),
  );

  assertGolden('constraints', baseline, target);
});

test('golden: renders constraint attributes in every position', () => {
  const events = table('events', {
    columns: [column('id', { type: 'integer', notNull: true }), column('name')],
  });
  const eventsTarget = table('events', {
    columns: [column('id', { type: 'integer', notNull: true }), column('name')],
    primaryKey: {
      name: 'events_pkey',
      columns: ['id'],
      deferrable: true,
      initiallyDeferred: true,
    },
  });
  const users = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('email', { notNull: true, notNullName: 'users_email_not_null' }),
      column('nickname', { notNull: true }),
      column('handle'),
    ],
    uniqueConstraints: [uniqueConstraint(['email'], { name: 'users_email_key' })],
  });
  const usersTarget = table('users', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('email', { notNull: true }),
      column('nickname'),
      column('handle', { notNull: true, notNullName: 'users_handle_not_null' }),
    ],
    uniqueConstraints: [
      uniqueConstraint(['email'], {
        name: 'users_email_key',
        deferrable: true,
        initiallyDeferred: true,
      }),
    ],
    checkConstraints: [
      checkConstraint("nickname <> ''", {
        name: 'users_nickname_check',
        enforcement: 'not-enforced',
      }),
    ],
  });
  const orders = table('orders', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('user_id', { type: 'integer', notNull: true }),
    ],
    foreignKeys: [
      foreignKey(['user_id'], identity('users'), {
        name: 'orders_user_id_fkey',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
      }),
    ],
  });
  const ordersTarget = table('orders', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('user_id', { type: 'integer', notNull: true }),
    ],
    foreignKeys: [
      foreignKey(['user_id'], identity('users'), {
        name: 'orders_user_id_fkey',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
        deferrable: true,
        initiallyDeferred: true,
        enforcement: 'not-valid',
      }),
    ],
  });

  assertGolden(
    'constraint-attributes',
    model(events, users, orders),
    model(eventsTarget, usersTarget, ordersTarget),
    { targetVersion: 18 },
  );
  // This golden is PG18-only now: the default target refuses its named not-null drop.
  assertRefusal(
    () =>
      renderSql(plan(model(events, users, orders), model(eventsTarget, usersTarget, ordersTarget))),
    'refusing to render for PostgreSQL 13: named NOT NULL drop on public.users column email needs PostgreSQL 18 or newer',
  );
});

test('golden: renders two in-place enforcement flips at their drop positions', () => {
  // The CLI's `constraint-enforcement` fixture shape: an untouched `teams` parent with one
  // child relaxed and one tightened. The plan keeps its phase-major drop+add decomposition —
  // `drop guests, drop members, add guests, add members` — and target 18 renders one ALTER at
  // each drop position instead. This golden is target-18-only and stays out of the 13 floor.
  const teams = table('teams', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'teams_pkey', columns: ['id'] },
  });
  const teamKey = (name: string, enforcement?: ConstraintEnforcement): ForeignKey =>
    foreignKey(['team_id'], identity('teams'), {
      name,
      referencedColumns: ['id'],
      ...(enforcement === undefined ? {} : { enforcement }),
    });
  const guests = (enforcement?: ConstraintEnforcement): Table =>
    table('guests', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('team_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'guests_pkey', columns: ['id'] },
      foreignKeys: [teamKey('guests_team_fk', enforcement)],
    });
  const members = (enforcement?: ConstraintEnforcement): Table =>
    table('members', {
      columns: [
        column('id', { type: 'integer', notNull: true }),
        column('team_id', { type: 'integer' }),
      ],
      primaryKey: { name: 'members_pkey', columns: ['id'] },
      foreignKeys: [teamKey('members_team_fk', enforcement)],
    });

  assertGolden(
    'foreign-key-enforcement',
    model(teams, guests(undefined), members('not-enforced')),
    model(teams, guests('not-enforced'), members(undefined)),
    { targetVersion: 18 },
  );
});

test('golden: creates, changes, and drops standalone indexes', () => {
  const columns = [
    column('id', { type: 'integer', notNull: true }),
    column('email'),
    column('name'),
    column('age', { type: 'integer' }),
    column('created_at', { type: 'timestamp with time zone' }),
  ];
  const baseline = model(
    table('users', {
      columns,
      indexes: [
        tableIndex(['email'], { name: 'users_email_idx' }),
        tableIndex(['age'], { name: 'users_age_idx' }),
      ],
    }),
  );
  const target = model(
    table('users', {
      columns,
      indexes: [
        tableIndex(['email'], { name: 'users_email_idx', unique: true }),
        tableIndex(['name'], { name: 'users_name_idx' }),
        tableIndex(['created_at']),
      ],
    }),
  );

  assertGolden('indexes', baseline, target);
});

test('golden: a concurrent index rebuild renders as bare standalone groups', () => {
  const columns = [column('id', { type: 'integer', notNull: true }), column('age')];
  const baseline = model(
    table('users', {
      columns,
      indexes: [tableIndex(['age'], { name: 'users_age_idx', concurrently: true })],
    }),
  );
  const target = model(
    table('users', {
      columns,
      indexes: [tableIndex(['age'], { name: 'users_age_idx_v2', concurrently: true })],
    }),
  );

  assertGolden('index-concurrent', baseline, target);
});

test('golden: a mixed multi-group plan separates its groups with blank lines', () => {
  const parent = table('parent', {
    columns: [column('id', { type: 'integer', notNull: true })],
    primaryKey: { name: 'parent_pkey', columns: ['id'] },
  });
  const child = table('child', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    indexes: [tableIndex(['parent_id'], { name: 'child_old_idx' })],
  });
  const childTarget = table('child', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('parent_id', { type: 'integer' }),
    ],
    foreignKeys: [
      foreignKey(['parent_id'], identity('parent'), {
        name: 'child_parent_id_fkey',
        referencedColumns: ['id'],
      }),
    ],
    indexes: [tableIndex(['parent_id'], { name: 'child_new_idx', concurrently: true })],
  });

  assertGolden('multi-group', model(parent, child), model(parent, childTarget));
});

test('golden: renders column attributes and table persistence', () => {
  const attrs = table('attrs', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('label', { collation: 'pg_catalog."C"' }),
      column('code', { collation: 'pg_catalog."C"' }),
      column('bare'),
      column('s_add'),
      column('s_reset', { storage: 'main' }),
      column('comp_add'),
      column('comp_reset', { compression: 'pglz' }),
      column('merged', { collation: 'pg_catalog."C"', storage: 'external' }),
    ],
  });
  const attrsTarget = table('attrs', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('label', { collation: 'pg_catalog."POSIX"' }),
      column('code'),
      column('bare', { collation: 'pg_catalog."C"' }),
      column('s_add', { storage: 'external' }),
      column('s_reset'),
      column('comp_add', { compression: 'lz4' }),
      column('comp_reset'),
      column('merged', {
        type: 'character varying(12)',
        collation: 'pg_catalog."POSIX"',
        storage: 'external',
      }),
      column('added', {
        collation: 'pg_catalog."C"',
        storage: 'extended',
        compression: 'pglz',
      }),
    ],
  });
  const created = table('created', {
    persistence: 'unlogged',
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('fresh', { collation: 'pg_catalog."C"', storage: 'external', compression: 'pglz' }),
    ],
  });
  const columns = [column('id', { type: 'integer' })];
  const flipped = table('flipped', { columns });
  const flippedTarget = table('flipped', { persistence: 'unlogged', columns });
  const backed = table('backed', { persistence: 'unlogged', columns });

  assertGolden(
    'column-attributes',
    model(attrs, flipped, backed),
    model(attrsTarget, flippedTarget, table('backed', { columns }), created),
    { targetVersion: 16 },
  );
});

test('a view addition renders CREATE VIEW, with its check option when it has one', () => {
  const plain = view('active', { definition: 'SELECT id FROM public.accounts WHERE active' });
  const checked = view('positive', {
    definition: 'SELECT id FROM public.accounts',
    checkOption: 'local',
  });

  assert.equal(
    renderSql(plan(model(), viewModel([plain, checked]))),
    [
      'BEGIN;',
      'CREATE VIEW public.active AS SELECT id FROM public.accounts WHERE active;',
      'CREATE VIEW public.positive AS SELECT id FROM public.accounts WITH LOCAL CHECK OPTION;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a cascaded check option renders its own words', () => {
  const checked = view('v', { checkOption: 'cascaded' });

  assert.equal(
    renderSql(plan(model(), viewModel([checked]))),
    'BEGIN;\nCREATE VIEW public.v AS SELECT 1 WITH CASCADED CHECK OPTION;\nCOMMIT;\n',
  );
});

test('a materialized view addition renders WITH NO DATA', () => {
  const totals = view('totals', { materialized: true, definition: 'SELECT count(*) FROM t' });

  assert.equal(
    renderSql(plan(model(), viewModel([totals]))),
    'BEGIN;\nCREATE MATERIALIZED VIEW public.totals AS SELECT count(*) FROM t WITH NO DATA;\nCOMMIT;\n',
  );
});

test('a view removal renders the DROP matching its kind', () => {
  const plain = view('active');
  const totals = view('totals', { materialized: true });

  assert.equal(
    renderSql(plan(viewModel([plain, totals]), model())),
    [
      'BEGIN;',
      'DROP VIEW public.active;',
      'DROP MATERIALIZED VIEW public.totals;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a changed plain view renders one CREATE OR REPLACE statement', () => {
  const baseline = viewModel([view('v')]);
  const target = viewModel([view('v', { definition: 'SELECT 2', checkOption: 'cascaded' })]);

  assert.equal(
    renderSql(plan(baseline, target)),
    [
      'BEGIN;',
      'CREATE OR REPLACE VIEW public.v AS SELECT 2 WITH CASCADED CHECK OPTION;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a changed materialized view drops it before the table work and recreates it after', () => {
  const t = table('t', { columns: [column('id', { type: 'integer' })] });
  const baseline = viewModel([view('m', { materialized: true })], t);
  const target = viewModel([view('m', { materialized: true, definition: 'SELECT 2' })], t);

  assert.equal(
    renderSql(plan(baseline, target)),
    [
      'BEGIN;',
      'DROP MATERIALIZED VIEW public.m;',
      'CREATE MATERIALIZED VIEW public.m AS SELECT 2 WITH NO DATA;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('view identifiers quote and the definition renders verbatim on one line', () => {
  const quoted = view('Order View', { definition: "SELECT 'a b' AS label, 1 + 2 AS total" }, 'app');

  assert.equal(
    renderSql(plan(model(), viewModel([quoted]))),
    'BEGIN;\nCREATE SCHEMA IF NOT EXISTS app;\nCREATE VIEW app."Order View" AS SELECT \'a b\' AS label, 1 + 2 AS total;\nCOMMIT;\n',
  );
});

test('a materialized replace-view is refused with a pinned message', () => {
  const materialized = view('m', { materialized: true });

  assert.throws(
    () => renderSql(planOf({ kind: 'replace-view', view: materialized })),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message ===
        'refusing to render: replace-view on public.m cannot replace a materialized view',
  );
});

test('extension steps render create, alter from field.after, and drop, never IF NOT EXISTS', () => {
  assert.equal(
    renderSql(
      planOf(
        { kind: 'create-extension', extension: extension('pgcrypto', {}, 'app') },
        {
          kind: 'alter-extension',
          extension: { name: 'hstore' },
          fields: [{ field: 'schema', before: 'legacy', after: 'app' }],
        },
        { kind: 'drop-extension', extension: { name: 'citext' } },
      ),
    ),
    [
      'BEGIN;',
      'CREATE EXTENSION pgcrypto WITH SCHEMA app;',
      'ALTER EXTENSION hstore SET SCHEMA app;',
      'DROP EXTENSION citext;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('extension names stay bare and quote by need, never schema-qualified', () => {
  assert.equal(
    renderSql(
      planOf(
        { kind: 'create-extension', extension: extension('postgis-topology', {}, 'gis') },
        { kind: 'create-extension', extension: extension('Order', {}, 'Sales') },
        { kind: 'create-extension', extension: extension('app.citext') },
        { kind: 'drop-extension', extension: { name: 'Mixed Case' } },
      ),
    ),
    [
      'BEGIN;',
      'CREATE EXTENSION "postgis-topology" WITH SCHEMA gis;',
      'CREATE EXTENSION "Order" WITH SCHEMA "Sales";',
      'CREATE EXTENSION "app.citext" WITH SCHEMA public;',
      'DROP EXTENSION "Mixed Case";',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('golden: drops, creates, and replaces views and materialized views', () => {
  // The view drops land before the table work, the creates and replaces after it, and both
  // view buckets keep identity order: a kind change contributes its baseline-kind drop and its
  // target-kind create, a changed matview is recreated WITH NO DATA, and a changed plain view
  // is replaced in place, check option included.
  const accounts = table('accounts', {
    columns: [
      column('id', { type: 'integer', notNull: true }),
      column('email'),
      column('active', { type: 'boolean', notNull: true }),
      column('balance', { type: 'integer', notNull: true }),
    ],
  });
  const stale = table('stale', { columns: [column('id', { type: 'integer' })] });
  const ledger = table('ledger', {
    columns: [column('id', { type: 'integer', notNull: true })],
  });

  const baseline = viewModel(
    [
      view(
        'demote',
        {
          materialized: true,
          definition: 'SELECT team_id,count(*) AS n FROM app.events GROUP BY team_id',
        },
        'app',
      ),
      view(
        'gone_totals',
        { materialized: true, definition: 'SELECT count(*) AS n FROM app.events' },
        'app',
      ),
      view('gone_view', { definition: 'SELECT id FROM app.events' }, 'app'),
      view('promote', { definition: 'SELECT id,count(*) AS n FROM app.events GROUP BY id' }, 'app'),
      view('active', {
        definition: 'SELECT id,email FROM public.accounts WHERE active',
      }),
      view('checked', {
        definition: 'SELECT id FROM public.accounts WHERE balance > 0',
        checkOption: 'local',
      }),
      view('kept', { definition: 'SELECT id FROM public.accounts' }),
      view('totals', {
        materialized: true,
        definition: 'SELECT count(*) AS n FROM public.accounts',
      }),
    ],
    accounts,
    stale,
  );
  const target = viewModel(
    [
      view(
        'demote',
        {
          definition: 'SELECT team_id,count(*) AS n FROM app.events GROUP BY team_id',
        },
        'app',
      ),
      view(
        'promote',
        {
          materialized: true,
          definition: 'SELECT id,count(*) AS n FROM app.events GROUP BY id',
        },
        'app',
      ),
      view('active', {
        definition:
          'SELECT id,email,active FROM public.accounts WHERE active AND email IS NOT NULL',
      }),
      view('added', { definition: 'SELECT id FROM public.ledger' }),
      view('checked', {
        definition: 'SELECT id FROM public.accounts WHERE balance > 0',
        checkOption: 'cascaded',
      }),
      view('kept', { definition: 'SELECT id FROM public.accounts' }),
      view('new_totals', {
        materialized: true,
        definition: 'SELECT team_id,count(*) AS n FROM public.accounts GROUP BY team_id',
      }),
      view('positive', {
        definition: 'SELECT id FROM public.accounts WHERE balance >= 0',
        checkOption: 'local',
      }),
      view('totals', {
        materialized: true,
        definition: 'SELECT count(*) AS n FROM public.accounts WHERE active',
      }),
    ],
    accounts,
    ledger,
  );

  assertGolden('views', baseline, target);
});

/** One `comment` step for `target`; an absent `text` is the removal. */
const commentStep = (target: CommentTarget, text?: string): Step => ({
  kind: 'comment',
  target,
  ...(text === undefined ? {} : { text }),
});

/**
 * The single statement one comment step renders, asserting the statement stays on one line:
 * `BEGIN;`, the statement, `COMMIT;`, and the trailing newline. The target is 18 so a not-null
 * comment target can be stated at all; the gate itself is pinned by its own tests.
 */
const commentStatement = (
  text: string | undefined,
  target: CommentTarget = { kind: 'table', table: identity('t') },
): string => {
  const lines = renderSql(planOf(commentStep(target, text)), { targetVersion: 18 }).split('\n');
  assert.equal(lines.length, 4, 'BEGIN, one statement, COMMIT, and the trailing newline');
  return lines[1]!;
};

test('renders COMMENT ON for every target kind, synthesizing unnamed names', () => {
  const primaryKey: PrimaryKey = { columns: ['id'] };
  const unique = uniqueConstraint(['a', 'b']);
  const check = checkConstraint('a > 0');
  const key = foreignKey(['a'], identity('parent'), { referencedColumns: ['id'] });
  const index = tableIndex(['b']);
  const target = table('t', {
    columns: [column('a'), column('b')],
    primaryKey,
    uniqueConstraints: [unique],
    checkConstraints: [check],
    foreignKeys: [key],
    indexes: [index],
  });

  assert.equal(
    renderSql(
      planOf(
        commentStep({ kind: 'table', table: target }, 'table'),
        commentStep({ kind: 'column', table: target, column: 'a' }, 'column'),
        commentStep(
          {
            kind: 'identity-sequence',
            table: target,
            column: 'a',
            sequenceName: identity('t_id_seq'),
          },
          'identity sequence',
        ),
        commentStep({ kind: 'sequence', sequence: identity('s') }, 'sequence'),
        commentStep({ kind: 'view', view: identity('v'), materialized: false }, 'view'),
        commentStep({ kind: 'view', view: identity('mv'), materialized: true }, 'matview'),
        commentStep({ kind: 'view-column', view: identity('v'), column: 'col' }, 'view column'),
        commentStep({ kind: 'view-column', view: identity('mv'), column: 'col' }, 'matview column'),
        commentStep({ kind: 'extension', extension: { name: 'hstore' } }, 'extension'),
        commentStep({ kind: 'index', table: target, index }, 'index'),
        commentStep({ kind: 'primary-key', table: target, primaryKey }, 'primary'),
        commentStep(
          { kind: 'unique-constraint', table: target, uniqueConstraint: unique },
          'unique',
        ),
        commentStep({ kind: 'check-constraint', table: target, checkConstraint: check }, 'check'),
        commentStep({ kind: 'foreign-key', table: target, foreignKey: key }, 'foreign'),
      ),
    ),
    [
      'BEGIN;',
      "COMMENT ON TABLE public.t IS 'table';",
      "COMMENT ON COLUMN public.t.a IS 'column';",
      "COMMENT ON SEQUENCE public.t_id_seq IS 'identity sequence';",
      "COMMENT ON SEQUENCE public.s IS 'sequence';",
      "COMMENT ON VIEW public.v IS 'view';",
      "COMMENT ON MATERIALIZED VIEW public.mv IS 'matview';",
      "COMMENT ON COLUMN public.v.col IS 'view column';",
      "COMMENT ON COLUMN public.mv.col IS 'matview column';",
      "COMMENT ON EXTENSION hstore IS 'extension';",
      "COMMENT ON INDEX public.t_b_idx IS 'index';",
      "COMMENT ON CONSTRAINT t_pkey ON public.t IS 'primary';",
      "COMMENT ON CONSTRAINT t_a_b_key ON public.t IS 'unique';",
      "COMMENT ON CONSTRAINT t_a_check ON public.t IS 'check';",
      "COMMENT ON CONSTRAINT t_a_fkey ON public.t IS 'foreign';",
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('comment statements quote identifiers and keep explicit names as stored', () => {
  const order = { schema: 'app', name: 'Order' };

  assert.equal(
    renderSql(
      planOf(
        commentStep({ kind: 'column', table: order, column: 'Mixed Case' }, 'column'),
        commentStep(
          {
            kind: 'index',
            table: order,
            index: tableIndex(['Mixed Case'], { name: 'we"ird' }),
          },
          'index',
        ),
        commentStep(
          {
            kind: 'unique-constraint',
            table: order,
            uniqueConstraint: uniqueConstraint(['Mixed Case'], { name: 'we"ird key' }),
          },
          'unique',
        ),
        commentStep({ kind: 'sequence', sequence: { schema: 'app', name: 'S q' } }, 'sequence'),
      ),
    ),
    [
      'BEGIN;',
      `COMMENT ON COLUMN app."Order"."Mixed Case" IS 'column';`,
      `COMMENT ON INDEX app."we""ird" IS 'index';`,
      `COMMENT ON CONSTRAINT "we""ird key" ON app."Order" IS 'unique';`,
      `COMMENT ON SEQUENCE app."S q" IS 'sequence';`,
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('identity-sequence and view-column comments support removal, quoting, escaping, and NUL refusal', () => {
  const mixed = { schema: 'app', name: 'Order' };
  assert.equal(
    commentStatement(undefined, {
      kind: 'identity-sequence',
      table: mixed,
      column: 'Mixed Case',
      sequenceName: { schema: 'app', name: 'S q' },
    }),
    'COMMENT ON SEQUENCE app."S q" IS NULL;',
  );
  assert.equal(
    commentStatement(undefined, { kind: 'view-column', view: mixed, column: 'Mixed Case' }),
    'COMMENT ON COLUMN app."Order"."Mixed Case" IS NULL;',
  );
  assert.equal(
    commentStatement("it's ready", { kind: 'view-column', view: identity('v'), column: 'c' }),
    `COMMENT ON COLUMN public.v.c IS 'it''s ready';`,
  );
  assert.equal(
    commentStatement('a\\b\nc', {
      kind: 'identity-sequence',
      table: identity('t'),
      column: 'id',
      sequenceName: identity('t_id_seq'),
    }),
    `COMMENT ON SEQUENCE public.t_id_seq IS E'a\\\\b\\nc';`,
  );
  assert.throws(
    () => commentStatement('a\u0000b', { kind: 'view-column', view: identity('v'), column: 'c' }),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'refusing to render: a comment cannot contain a NUL character',
  );
  assert.throws(
    () =>
      commentStatement('a\u0000b', {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      }),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'refusing to render: a comment cannot contain a NUL character',
  );
});

test('an identity-sequence comment without a modeled sequence name is refused', () => {
  assert.throws(
    () =>
      renderSql(
        planOf(
          commentStep(
            { kind: 'identity-sequence', table: identity('t'), column: 'id' },
            'identity comment',
          ),
        ),
      ),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message ===
        'refusing to render: identity column public.t.id has a comment but no modeled sequence name',
  );
  assert.throws(
    () =>
      commentStatement('identity comment', {
        kind: 'identity-sequence',
        table: { schema: 'app', name: 'Order' },
        column: 'Mixed Case',
      }),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message ===
        'refusing to render: identity column app."Order"."Mixed Case" has a comment but no modeled sequence name',
  );
});

test('COMMENT ON EXTENSION keeps the target bare, with text or IS NULL', () => {
  assert.equal(
    commentStatement('Key-value pairs', { kind: 'extension', extension: { name: 'hstore' } }),
    `COMMENT ON EXTENSION hstore IS 'Key-value pairs';`,
  );
  assert.equal(
    commentStatement("it's ordered", { kind: 'extension', extension: { name: 'Order' } }),
    `COMMENT ON EXTENSION "Order" IS 'it''s ordered';`,
  );
  assert.equal(
    commentStatement(undefined, {
      kind: 'extension',
      extension: { name: 'postgis-topology' },
    }),
    'COMMENT ON EXTENSION "postgis-topology" IS NULL;',
  );
});

test('a comment removal renders IS NULL', () => {
  assert.equal(commentStatement(undefined), 'COMMENT ON TABLE public.t IS NULL;');
  assert.equal(
    commentStatement(undefined, { kind: 'column', table: identity('t'), column: 'a' }),
    'COMMENT ON COLUMN public.t.a IS NULL;',
  );
});

test('a not-null comment targets the stored name or the synthesized generated name', () => {
  const explicit = table('t', {
    columns: [column('c', { notNull: true, notNullName: 'a_nn' })],
  });
  const generated = table('t', { columns: [column('c', { notNull: true })] });
  const suffixed = table('t', {
    columns: [column('c', { notNull: true, notNullName: 't_c_not_null1' })],
  });
  const qualified = table('t', {
    schema: 'app',
    columns: [column('c', { notNull: true })],
  });

  const target = (owner: Table): CommentTarget => ({
    kind: 'not-null',
    table: owner,
    column: owner.columns[0]!,
  });

  assert.equal(
    commentStatement('explicit', target(explicit)),
    "COMMENT ON CONSTRAINT a_nn ON public.t IS 'explicit';",
  );
  assert.equal(
    commentStatement('generated', target(generated)),
    "COMMENT ON CONSTRAINT t_c_not_null ON public.t IS 'generated';",
  );
  assert.equal(
    commentStatement('suffixed', target(suffixed)),
    "COMMENT ON CONSTRAINT t_c_not_null1 ON public.t IS 'suffixed';",
  );
  assert.equal(
    commentStatement('qualified', target(qualified)),
    "COMMENT ON CONSTRAINT t_c_not_null ON app.t IS 'qualified';",
  );
  assert.equal(
    commentStatement(undefined, target(generated)),
    'COMMENT ON CONSTRAINT t_c_not_null ON public.t IS NULL;',
  );
  assert.throws(
    () => commentStatement('a\u0000b', target(generated)),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'refusing to render: a comment cannot contain a NUL character',
  );
});

test('an added not-null column carries its comment through the diff into SQL', () => {
  const baseline = model(table('t', { columns: [column('c')] }));
  const target = model(
    table('t', {
      columns: [column('c'), column('e', { notNull: true, notNullComment: 'on e' })],
    }),
  );
  const bare = model(table('t', { columns: [column('c'), column('e', { notNull: true })] }));

  const expected = [
    'BEGIN;',
    'ALTER TABLE public.t ADD COLUMN e text NOT NULL;',
    "COMMENT ON CONSTRAINT t_e_not_null ON public.t IS 'on e';",
    'COMMIT;',
    '',
  ].join('\n');
  assert.equal(renderSql(plan(baseline, target), { targetVersion: 18 }), expected);
  // A not-null comment resolves through pg_constraint, which does not exist below 18.
  assertRefusal(
    () => renderSql(plan(baseline, target)),
    'refusing to render for PostgreSQL 13: NOT NULL comment on public.t column e needs PostgreSQL 18 or newer',
  );
  assert.ok(
    !renderSql(plan(baseline, bare)).includes('COMMENT ON'),
    'an absent notNullComment emits no comment step at any target',
  );
});

test('comment text renders plainly when line-safe and escapes otherwise', () => {
  assert.equal(commentStatement("it's ready"), `COMMENT ON TABLE public.t IS 'it''s ready';`);
  assert.equal(commentStatement('a -- b; c'), `COMMENT ON TABLE public.t IS 'a -- b; c';`);
  assert.equal(
    commentStatement('naïve — 日本語'),
    `COMMENT ON TABLE public.t IS 'naïve — 日本語';`,
  );
  assert.equal(commentStatement(''), `COMMENT ON TABLE public.t IS '';`);

  // A backslash or any C0/DEL control forces the E'' form, one statement on one line.
  assert.equal(commentStatement('a\\b'), `COMMENT ON TABLE public.t IS E'a\\\\b';`);
  assert.equal(
    commentStatement('line one\nline two'),
    `COMMENT ON TABLE public.t IS E'line one\\nline two';`,
  );
  assert.equal(commentStatement('a\rb'), `COMMENT ON TABLE public.t IS E'a\\rb';`);
  assert.equal(commentStatement('a\tb'), `COMMENT ON TABLE public.t IS E'a\\tb';`);
  assert.equal(commentStatement('a\u0001b'), `COMMENT ON TABLE public.t IS E'a\\x01b';`);
  assert.equal(commentStatement('a\u007fb'), `COMMENT ON TABLE public.t IS E'a\\x7fb';`);
  assert.equal(commentStatement("it's \\"), `COMMENT ON TABLE public.t IS E'it''s \\\\';`);
});

test('a comment containing NUL is refused with RenderRefusalError', () => {
  assert.throws(
    () => commentStatement('a\u0000b'),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'refusing to render: a comment cannot contain a NUL character',
  );
});

test("a comment step's text wins over a stale comment on its target node", () => {
  const staleIndex = tableIndex(['a'], { comment: 'stale' });
  assert.equal(
    commentStatement('fresh', { kind: 'index', table: identity('t'), index: staleIndex }),
    `COMMENT ON INDEX public.t_a_idx IS 'fresh';`,
  );

  const staleCheck = checkConstraint('a > 0', { comment: 'stale' });
  assert.equal(
    commentStatement(undefined, {
      kind: 'check-constraint',
      table: identity('t'),
      checkConstraint: staleCheck,
    }),
    'COMMENT ON CONSTRAINT t_a_check ON public.t IS NULL;',
  );
});

test('golden: comments on every modeled family, a removal, and escaping', () => {
  // Only comments differ between the models, so the plan is the terminal comment phase alone:
  // every modeled comment target kind (both view kinds, both view output-column kinds, identity
  // sequence, and each unnamed constraint kind), a table change, a column removal, and one text
  // exercising the escape matrix.
  const note = "it's a \\ backslash\nsecond line\twith a tab -- and a semicolon; ok";
  const accountIdentity = identityColumn({
    sequenceName: { schema: 'public', name: 'accounts_identity_seq' },
  });
  const baseline: Model = {
    tables: [
      table('accounts', {
        columns: [
          column('id', { type: 'integer', notNull: true, identity: accountIdentity }),
          column('email'),
          column('legacy_note', { comment: 'Retired note' }),
          column('note'),
        ],
        primaryKey: { columns: ['id'] },
        uniqueConstraints: [uniqueConstraint(['email'])],
        checkConstraints: [checkConstraint('email IS NOT NULL')],
        indexes: [tableIndex(['email'])],
        comment: 'Legacy customer accounts',
      }),
      table('orders', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('account_id', { type: 'integer' }),
        ],
        foreignKeys: [
          foreignKey(['account_id'], identity('accounts'), { referencedColumns: ['id'] }),
        ],
      }),
    ],
    sequences: [sequence('accounts_id_seq')],
    views: [
      view('account_totals', {
        materialized: true,
        definition: 'SELECT count(*) AS n FROM public.accounts',
        columns: [{ name: 'n', type: '' }],
      }),
      view('active_accounts', {
        definition: 'SELECT id AS account_id FROM public.accounts',
        columns: [{ name: 'account_id', type: '' }],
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
            identity: {
              ...accountIdentity,
              comment: 'Account identity sequence',
            },
          }),
          column('email', { comment: 'Sign-in address' }),
          column('legacy_note'),
          column('note', { comment: note }),
        ],
        primaryKey: { columns: ['id'], comment: 'Account identity' },
        uniqueConstraints: [uniqueConstraint(['email'], { comment: 'One account per address' })],
        checkConstraints: [
          checkConstraint('email IS NOT NULL', { comment: 'An account needs an address' }),
        ],
        indexes: [tableIndex(['email'], { comment: 'Lookup by address' })],
        comment: 'Customer accounts — one row per signup.',
      }),
      table('orders', {
        columns: [
          column('id', { type: 'integer', notNull: true }),
          column('account_id', { type: 'integer' }),
        ],
        foreignKeys: [
          foreignKey(['account_id'], identity('accounts'), {
            referencedColumns: ['id'],
            comment: 'Owning account',
          }),
        ],
      }),
    ],
    sequences: [sequence('accounts_id_seq', { comment: 'Account id sequence' })],
    views: [
      view('account_totals', {
        materialized: true,
        definition: 'SELECT count(*) AS n FROM public.accounts',
        columns: [{ name: 'n', type: '', comment: 'Row count' }],
        comment: 'Per-account totals',
      }),
      view('active_accounts', {
        definition: 'SELECT id AS account_id FROM public.accounts',
        columns: [{ name: 'account_id', type: '', comment: 'Active account id' }],
        comment: 'Active accounts',
      }),
    ],
    extensions: [],
  };

  assertGolden('comments', baseline, target);
});

test('golden: creates, moves, drops, and comments extensions', () => {
  // Only extensions differ, so the plan is three global phases: phase 1 creates in name order
  // (a quoted capital name, a plain name, a dashed name), the terminal comment phase in target
  // identity order — including an addition onto an added extension and a removal — then phase
  // 13 moves `hstore` and drops `citext`. A removed extension emits no comment step.
  const baseline = extensionModel([
    extension('citext', { comment: 'Case-insensitive text' }),
    extension('hstore', { comment: 'Old comment' }, 'legacy'),
    extension('pg_trgm', { comment: 'Trigram indexes' }),
    extension('uuid-ossp', { comment: 'UUID generation' }),
  ]);
  const target = extensionModel([
    extension('Order', { comment: 'Case-sensitive order rows' }, 'sales'),
    extension('hstore', { comment: 'Key-value pairs' }, 'app'),
    extension('pgcrypto', { comment: 'Cryptographic functions' }),
    extension('pg_trgm'),
    extension('postgis-topology', { comment: 'Topology support' }, 'gis'),
    extension('uuid-ossp', { comment: 'UUID generation' }),
  ]);

  assertGolden('extensions', baseline, target);
});

test('create-schema renders IF NOT EXISTS and quotes when the schema needs it', () => {
  assert.equal(
    renderSql(
      planOf(
        { kind: 'create-schema', schema: 'app' },
        { kind: 'create-schema', schema: 'Order' },
        { kind: 'create-schema', schema: 'user' },
      ),
    ),
    [
      'BEGIN;',
      'CREATE SCHEMA IF NOT EXISTS app;',
      'CREATE SCHEMA IF NOT EXISTS "Order";',
      'CREATE SCHEMA IF NOT EXISTS "user";',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('schema creates render before extension creates and the objects they hold', () => {
  const target: Model = {
    tables: [table('t', { schema: 'app', columns: [column('id')] })],
    sequences: [],
    views: [view('v', {}, 'sales')],
    extensions: [extension('hstore', { schema: 'app' })],
  };

  assert.equal(
    renderSql(plan(model(), target)),
    [
      'BEGIN;',
      'CREATE SCHEMA IF NOT EXISTS app;',
      'CREATE SCHEMA IF NOT EXISTS sales;',
      'CREATE EXTENSION hstore WITH SCHEMA app;',
      'CREATE TABLE app.t (',
      '    id text',
      ');',
      'CREATE VIEW sales.v AS SELECT 1;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

/** A grant with the given grantee and privilege spelling. */
const grant = (grantee: string, privileges: readonly string[] | 'ALL') => ({ grantee, privileges });

test('owner alters quote the role and qualify the table or sequence', () => {
  const sql = renderSql(
    planOf(
      {
        kind: 'alter-owner',
        object: { kind: 'table', table: identity('Mixed Case') },
        owner: 'Priv App User',
      },
      {
        kind: 'alter-owner',
        object: { kind: 'sequence', sequence: identity('s', 'app') },
        owner: 'postgres',
      },
    ),
  );
  assert.equal(
    sql,
    'BEGIN;\n' +
      'ALTER TABLE public."Mixed Case" OWNER TO "Priv App User";\n' +
      'ALTER SEQUENCE app.s OWNER TO postgres;\n' +
      'COMMIT;\n',
  );
});

test('grants and revokes render ALL, PUBLIC unquoted, columns, and grant option', () => {
  const sql = renderSql(
    planOf(
      {
        kind: 'revoke',
        object: { kind: 'table', table: identity('t') },
        grant: grant('PUBLIC', 'ALL'),
      },
      {
        kind: 'grant',
        object: { kind: 'table', table: identity('t') },
        grant: {
          grantee: 'Priv App User',
          privileges: ['SELECT', 'UPDATE'],
          columns: ['email'],
          grantOption: true,
        },
      },
      {
        kind: 'grant',
        object: { kind: 'sequence', sequence: identity('s', 'app') },
        grant: grant('PUBLIC', ['USAGE']),
      },
    ),
  );
  assert.equal(
    sql,
    'BEGIN;\n' +
      'REVOKE ALL ON TABLE public.t FROM PUBLIC;\n' +
      'GRANT SELECT, UPDATE (email) ON TABLE public.t TO "Priv App User" WITH GRANT OPTION;\n' +
      'GRANT USAGE ON SEQUENCE app.s TO PUBLIC;\n' +
      'COMMIT;\n',
  );
});

test('default privileges render revoke before grant with roles and schemas quoted', () => {
  const sql = renderSql(
    planOf(
      {
        kind: 'alter-default-privileges',
        privilege: {
          roles: ['Priv App User'],
          schemas: ['app'],
          objectType: 'table',
          kind: 'revoke',
          grants: [grant('PUBLIC', 'ALL')],
        },
      },
      {
        kind: 'alter-default-privileges',
        privilege: {
          roles: ['Priv App User'],
          schemas: ['app'],
          objectType: 'table',
          kind: 'grant',
          grants: [grant('app_user', ['SELECT'])],
        },
      },
      {
        kind: 'alter-default-privileges',
        privilege: {
          objectType: 'sequence',
          kind: 'grant',
          grants: [{ grantee: 'reader', privileges: ['USAGE'] }],
        },
      },
    ),
  );
  assert.equal(
    sql,
    'BEGIN;\n' +
      'ALTER DEFAULT PRIVILEGES FOR ROLE "Priv App User" IN SCHEMA app REVOKE ALL ON TABLES FROM PUBLIC;\n' +
      'ALTER DEFAULT PRIVILEGES FOR ROLE "Priv App User" IN SCHEMA app GRANT SELECT ON TABLES TO app_user;\n' +
      'ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO reader;\n' +
      'COMMIT;\n',
  );
});

test('removing default privileges renders the converging REVOKE', () => {
  const baseline: Model = {
    ...model(),
    defaultPrivileges: [
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'grant',
        grants: [{ grantee: 'app_user', privileges: ['select'] }],
      },
    ],
  };
  const sql = renderSql(plan(baseline, model()));
  assert.ok(sql.includes('REVOKE'), `rendered SQL must revoke the removed default: ${sql}`);
  assert.match(
    sql,
    /ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA app REVOKE select ON TABLES FROM app_user;/,
  );
});

test('created tables and sequences carry their grants and owner after the create', () => {
  const baseline = model();
  const target: Model = {
    ...model(
      table('t', {
        columns: [column('id')],
        owner: 'Priv App User',
        privileges: [grant('PUBLIC', 'ALL')],
      }),
    ),
    sequences: [
      sequence('s', { owner: 'Priv App User', privileges: [grant('app_user', ['USAGE'])] }),
    ],
  };
  const sql = renderSql(plan(baseline, target), { targetVersion: 13 });
  assert.match(
    sql,
    /GRANT ALL ON TABLE public.t TO PUBLIC;\nALTER TABLE public.t OWNER TO "Priv App User";/,
  );
  assert.match(
    sql,
    /GRANT USAGE ON SEQUENCE public.s TO app_user;\nALTER SEQUENCE public.s OWNER TO "Priv App User";/,
  );
});

test('golden: renders ownership, grants, and default privileges in phase order', () => {
  const baseline: Model = {
    ...model(
      table('t', {
        columns: [column('id', { type: 'integer' })],
        owner: 'postgres',
        privileges: [grant('app_user', 'ALL')],
      }),
    ),
    sequences: [sequence('s', { owner: 'postgres' })],
  };
  const target: Model = {
    ...model(
      table('t', {
        columns: [column('id', { type: 'integer' })],
        owner: 'Priv App User',
        privileges: [grant('app_user', ['SELECT']), grant('PUBLIC', 'ALL')],
      }),
    ),
    sequences: [
      sequence('s', { owner: 'Priv App User', privileges: [grant('reader', ['USAGE'])] }),
    ],
    defaultPrivileges: [
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'revoke',
        grants: [grant('app_user', 'ALL')],
      },
      {
        roles: ['postgres'],
        schemas: ['app'],
        objectType: 'table',
        kind: 'grant',
        grants: [grant('app_user', ['SELECT'])],
      },
    ],
  };
  assertGolden('privileges', baseline, target);
});

test('a policy referencing a dropped column renders its drop before the column drop', () => {
  const baseline = model(
    table('t', {
      columns: [column('id'), column('legacy')],
      policies: [policy('p', { using: 'legacy > 0' })],
    }),
  );
  const target = model(table('t', { columns: [column('id')] }));

  const sql = renderSql(plan(baseline, target));
  assert.ok(sql.includes('DROP POLICY p ON public.t;'), sql);
  assert.ok(
    sql.indexOf('DROP POLICY p ON public.t;') < sql.indexOf('DROP COLUMN legacy;'),
    'the policy must be gone before its column is dropped',
  );
});

test('a policy referencing an added column renders after the concurrent index and before comments', () => {
  const baseline = model(
    table('t', {
      columns: [column('id')],
      policies: [policy('p', { using: 'id > 0' })],
      indexes: [tableIndex(['id'], { name: 't_old_idx' })],
    }),
  );
  const target = model(
    table('t', {
      columns: [column('id'), column('fresh')],
      policies: [policy('p', { using: 'fresh > 0' })],
      indexes: [tableIndex(['id'], { name: 't_new_idx', concurrently: true })],
      comment: 'last',
    }),
  );

  const sql = renderSql(plan(baseline, target));
  const concurrent = sql.indexOf('CREATE INDEX CONCURRENTLY t_new_idx');
  const alter = sql.indexOf('ALTER POLICY p ON public.t TO PUBLIC USING (fresh > 0);');
  const comment = sql.indexOf('COMMENT ON TABLE public.t IS');
  assert.ok(concurrent !== -1 && alter !== -1 && comment !== -1, sql);
  assert.ok(concurrent < alter && alter < comment, sql);
  assert.ok(!sql.includes('DROP POLICY p ON public.t;'), sql);
  assert.ok(!sql.includes('CREATE POLICY p ON public.t;'), sql);
});

test('the row-level-security scene re-renders in five steps with one in-place alter', () => {
  const baseline = model(
    table('accounts', {
      columns: [column('id')],
      policies: [
        policy('drop_policy', { using: 'id >= 0' }),
        policy('keep_policy', {
          command: 'select',
          using: 'id > 0',
        }),
      ],
      rowLevelSecurity: { enabled: true, forced: false },
    }),
  );
  const target = model(
    table('accounts', {
      columns: [column('id')],
      policies: [
        policy('add_policy', { command: 'insert', permissive: false, withCheck: 'id < 100' }),
        policy('keep_policy', { command: 'select', using: 'id > 1' }),
      ],
      rowLevelSecurity: { enabled: false, forced: true },
    }),
  );

  assert.equal(
    renderSql(plan(baseline, target)),
    [
      'BEGIN;',
      'ALTER TABLE public.accounts DISABLE ROW LEVEL SECURITY;',
      'DROP POLICY drop_policy ON public.accounts;',
      'ALTER POLICY keep_policy ON public.accounts TO PUBLIC USING (id > 1);',
      'CREATE POLICY add_policy ON public.accounts AS RESTRICTIVE FOR INSERT WITH CHECK (id < 100);',
      'ALTER TABLE public.accounts FORCE ROW LEVEL SECURITY;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('alter-policy writes every modeled clause from after in grammar order with bare TO PUBLIC', () => {
  const before = policy('odd name', {
    command: 'update',
    permissive: false,
    roles: ['read only'],
    using: 'a > 0',
    withCheck: 'b > 0',
  });
  const after = policy('odd name', {
    command: 'update',
    permissive: false,
    roles: [],
    using: 'a > 1',
    withCheck: 'b > 1',
  });
  const rolesOnlyBefore = policy('we"ird', { roles: ['reader'], using: 'x = 1' });
  const rolesOnlyAfter = policy('we"ird', { roles: ['admin', 'writer'], using: 'x = 1' });

  const sql = renderSql(
    planOf(
      { kind: 'alter-policy', table: identity('t'), before, after },
      {
        kind: 'alter-policy',
        table: identity('t', 'app'),
        before: rolesOnlyBefore,
        after: rolesOnlyAfter,
      },
      { kind: 'create-policy', table: identity('t'), policy: after },
    ),
  );
  assert.equal(
    sql,
    [
      'BEGIN;',
      'ALTER POLICY "odd name" ON public.t TO PUBLIC USING (a > 1) WITH CHECK (b > 1);',
      'ALTER POLICY "we""ird" ON app.t TO admin, writer USING (x = 1);',
      'CREATE POLICY "odd name" ON public.t AS RESTRICTIVE FOR UPDATE USING (a > 1) WITH CHECK (b > 1);',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('a policy referencing both directions refuses with a pinned message', () => {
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

  assert.throws(() => renderSql(plan(baseline, target)), {
    name: 'RenderRefusalError',
    message:
      'refusing to render: policy "p" on public.a references both an identity added by the plan ("fresh") and a removed or changed identity ("legacy"); no safe phase exists',
  });
});

test('create-policy omits default clauses and quotes names, roles, and expressions', () => {
  const odd = policy('odd name', {
    command: 'update',
    permissive: false,
    roles: ['read only', 'admin'],
    using: 'a > 0',
    withCheck: 'b > 0',
  });
  const plain = policy('plain');
  const sql = renderSql(
    planOf(
      { kind: 'create-policy', table: identity('t'), policy: odd },
      { kind: 'create-policy', table: identity('t'), policy: plain },
      { kind: 'drop-policy', table: identity('t'), policy: odd },
      { kind: 'alter-row-level-security', table: identity('t'), field: 'enabled', value: false },
      { kind: 'alter-row-level-security', table: identity('t'), field: 'forced', value: false },
      { kind: 'alter-row-level-security', table: identity('t'), field: 'enabled', value: true },
      { kind: 'alter-row-level-security', table: identity('t'), field: 'forced', value: true },
    ),
  );
  assert.equal(
    sql,
    [
      'BEGIN;',
      'CREATE POLICY "odd name" ON public.t AS RESTRICTIVE FOR UPDATE TO "read only", admin USING (a > 0) WITH CHECK (b > 0);',
      'CREATE POLICY plain ON public.t;',
      'DROP POLICY "odd name" ON public.t;',
      'ALTER TABLE public.t DISABLE ROW LEVEL SECURITY;',
      'ALTER TABLE public.t NO FORCE ROW LEVEL SECURITY;',
      'ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;',
      'ALTER TABLE public.t FORCE ROW LEVEL SECURITY;',
      'COMMIT;',
      '',
    ].join('\n'),
  );

  const quoted = renderSql(
    planOf({
      kind: 'create-policy',
      table: identity('t', 'app'),
      policy: policy('we"ird', { using: 'x = 1' }),
    }),
  );
  assert.equal(quoted, 'BEGIN;\nCREATE POLICY "we""ird" ON app.t USING (x = 1);\nCOMMIT;\n');

  // A mixed list with PUBLIC collapses to the default roles, and the default emits no TO clause.
  const collapsed = canonicalPolicies([policy('all_roles', { roles: ['PUBLIC', 'alice'] })])[0]!;
  assert.deepEqual(collapsed.roles, []);
  assert.equal(
    renderSql(planOf({ kind: 'create-policy', table: identity('t'), policy: collapsed })),
    'BEGIN;\nCREATE POLICY all_roles ON public.t;\nCOMMIT;\n',
  );
});

test('a partitioned table renders PARTITION BY in the create suffix and attaches children separately', () => {
  for (const [strategy, clause] of [
    ['range', 'PARTITION BY RANGE (id)'],
    ['list', 'PARTITION BY LIST (id)'],
    ['hash', 'PARTITION BY HASH (id)'],
  ] as const) {
    const target = model(
      table('t', {
        columns: [column('id', { type: 'integer' })],
        partition: { strategy, key: ['id'] },
      }),
    );
    assert.equal(
      renderSql(plan(model(), target)),
      ['BEGIN;', 'CREATE TABLE public.t (', '    id integer', `) ${clause};`, 'COMMIT;', ''].join(
        '\n',
      ),
      `${strategy}: the suffix states the strategy and key`,
    );
  }

  // A child is a plain create plus its own ATTACH step; the renderer never emits the inline
  // `PARTITION OF` spelling, whose typed column list would be a syntax error on the server.
  const withChild = model(
    table('events', {
      columns: [column('occurred', { type: 'date' })],
      partition: { strategy: 'range', key: ['occurred'] },
    }),
    table('events_2026', {
      columns: [column('occurred', { type: 'date' })],
      partitionOf: {
        parent: identity('events'),
        bound: {
          kind: 'range',
          lower: [{ kind: 'literal', text: "'2026-01-01'" }],
          upper: [{ kind: 'literal', text: "'2027-01-01'" }],
        },
      },
    }),
  );
  const build = renderSql(plan(model(), withChild));
  assert.equal(
    build,
    [
      'BEGIN;',
      'CREATE TABLE public.events (',
      '    occurred date',
      ') PARTITION BY RANGE (occurred);',
      'CREATE TABLE public.events_2026 (',
      '    occurred date',
      ');',
      'ALTER TABLE public.events ATTACH PARTITION public.events_2026' +
        " FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');",
      'COMMIT;',
      '',
    ].join('\n'),
  );
  assert.ok(!build.includes('PARTITION OF'), 'no typed column list precedes PARTITION OF');

  // An existing table cannot gain a strategy: PostgreSQL has no ALTER TABLE ... PARTITION BY,
  // so the modeled change refuses by name while the create suffix above stays unchanged.
  const plain = model(table('t', { columns: [column('id', { type: 'integer' })] }));
  const partitioned = model(
    table('t', {
      columns: [column('id', { type: 'integer' })],
      partition: { strategy: 'range', key: ['id'] },
    }),
  );
  assertRefusal(
    () => renderSql(plan(plain, partitioned), { baseline: plain, targetModel: partitioned }),
    'refusing to render: alter-partitioning on public.t cannot add partitioning to an existing table; PostgreSQL has no ALTER TABLE ... PARTITION BY form',
  );
});

test('ATTACH PARTITION renders each bound kind verbatim', () => {
  const scenarios = [
    [
      { kind: 'default' as const },
      'ALTER TABLE public.parent ATTACH PARTITION public.child DEFAULT;',
    ],
    [
      {
        kind: 'range' as const,
        lower: [{ kind: 'literal' as const, text: '0' }],
        upper: [{ kind: 'maxvalue' as const }],
      },
      'ALTER TABLE public.parent ATTACH PARTITION public.child FOR VALUES FROM (0) TO (MAXVALUE);',
    ],
    [
      { kind: 'list' as const, values: [{ kind: 'literal' as const, text: '1' }] },
      'ALTER TABLE public.parent ATTACH PARTITION public.child FOR VALUES IN (1);',
    ],
    [
      { kind: 'hash' as const, modulus: 4, remainder: 2 },
      'ALTER TABLE public.parent ATTACH PARTITION public.child FOR VALUES WITH (MODULUS 4, REMAINDER 2);',
    ],
  ] as const;
  for (const [bound, expected] of scenarios) {
    const synthetic: Plan = {
      steps: [
        { kind: 'attach-partition', table: identity('child'), parent: identity('parent'), bound },
      ],
      groups: [{ start: 0, end: 1, transactional: true }],
    };
    assert.equal(renderSql(synthetic), ['BEGIN;', expected, 'COMMIT;', ''].join('\n'));
  }
});

test('DETACH PARTITION renders CONCURRENTLY and FINALIZE as standalone statements', () => {
  const attached = model(
    table('child', { partitionOf: { parent: identity('parent'), bound: { kind: 'default' } } }),
  );
  for (const [target, clause, wrapped] of [
    [model(table('child')), '', true],
    [
      model(
        table('child', { partitionDetach: { parent: identity('parent'), mode: 'concurrently' } }),
      ),
      ' CONCURRENTLY',
      false,
    ],
    [
      model(table('child', { partitionDetach: { parent: identity('parent'), mode: 'finalize' } })),
      ' FINALIZE',
      false,
    ],
  ] as const) {
    const statement = `ALTER TABLE public.parent DETACH PARTITION public.child${clause};`;
    assert.equal(
      renderSql(plan(attached, target)),
      wrapped ? ['BEGIN;', statement, 'COMMIT;', ''].join('\n') : `${statement}\n`,
      `${clause || 'plain'}: the mode changes both SQL and transaction wrapping`,
    );
  }
});

test('a refused source form refuses rendering with the pinned message', () => {
  const marker = {
    form: 'like' as const,
    detail: 'LIKE is not modeled',
    position: { offset: 0, line: 1, column: 1 },
  };
  const target = table('t', { unsupportedForms: [marker] });
  assert.throws(
    () => renderSql(plan(model(), model(target)), { targetModel: model(target) }),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'unsupported member on public.t cannot be planned or rendered',
  );
  assert.throws(
    () =>
      renderSql({
        steps: [{ kind: 'refuse-unsupported-form', identity: identity('t'), ...marker }],
        groups: [{ start: 0, end: 1, transactional: true }],
      }),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'unsupported member on public.t cannot be planned or rendered',
  );
});

test('a refused form on a routine, trigger, or rule refuses with its own identity renderer', () => {
  const marker = {
    form: 'sql_body',
    detail: 'SQL-standard body is not modeled',
    position: { offset: 0, line: 1, column: 1 },
  };
  const cases = [
    [
      { kind: 'routine', routine: { schema: 'public', name: 'calculate' } },
      'unsupported member on public.calculate cannot be planned or rendered',
    ],
    [
      { kind: 'trigger', trigger: { table: identity('t'), name: 'audit' } },
      'unsupported member on public.t.audit cannot be planned or rendered',
    ],
    [
      { kind: 'rule', rule: { table: identity('t'), name: 'rewrite' } },
      'unsupported member on public.t.rewrite cannot be planned or rendered',
    ],
    [
      { kind: 'routine', routine: { schema: 'public', name: 'odd name' } },
      'unsupported member on public."odd name" cannot be planned or rendered',
    ],
  ] as const satisfies readonly (readonly [UnsupportedFormTarget, string])[];
  for (const [target, message] of cases) {
    assert.throws(
      () =>
        renderSql({
          steps: [{ kind: 'refuse-unsupported-form', identity: target, ...marker }],
          groups: [{ start: 0, end: 1, transactional: true }],
        }),
      (error: unknown) => error instanceof RenderRefusalError && error.message === message,
      message,
    );
  }
});

test('a refused form carried by a programmable object in the target model refuses rendering', () => {
  const marker = {
    form: 'sql_body',
    detail: 'SQL-standard body is not modeled',
    position: { offset: 0, line: 1, column: 1 },
  };
  const routine: Routine = {
    schema: 'public',
    name: 'calculate',
    args: ['pg_catalog.int4'],
    kind: 'function',
    body: 'SELECT 1',
    bodyKind: 'as',
    volatility: 'volatile',
    strict: false,
    security: 'invoker',
    parallel: 'unsafe',
    unsupportedForms: [marker],
  };
  const target: Model = { ...model(), routines: [routine] };
  assert.throws(
    () => renderSql(plan(model(), target), { targetModel: target }),
    (error: unknown) =>
      error instanceof RenderRefusalError &&
      error.message === 'unsupported member on public.calculate cannot be planned or rendered',
  );
});

/**
 * #327 — a comment target names an object that already exists. A plan create that claims the same
 * scope/schema/name key for a *different* object (another relation, or another constraint shape)
 * would make the comment attach to the wrong object, so `assertNamesUnique` refuses it. The guard
 * reads `plan.steps` itself and never adds claims to the collector or a hazard.
 */

/** A standalone create-index step, for the comment-target collision cases. */
const createIndex = (table: TableIdentity, index: Index): Step => ({
  kind: 'create-index',
  owner: { kind: 'table', table },
  index,
});

/** An explicit name whose server form is its first 63 bytes. */
const LONG_COMMENT_NAME = 'c'.repeat(70);
const LONG_COMMENT_STORED = 'c'.repeat(63);

test('a comment on an unnamed index collides with a same-named create on another table', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf(
          createIndex(identity('t2'), tableIndex(['b'], { name: 't1_a_idx' })),
          commentStep({ kind: 'index', table: identity('t1'), index: tableIndex(['a']) }, 'note'),
        ),
      ),
    'refusing to render: index creates on public.t1 would share the name "t1_a_idx": an index named "t1_a_idx" on (b) and a comment on index "t1_a_idx"',
  );
});

test('a comment on an index created in the same plan renders unchanged', () => {
  assert.equal(
    renderSql(
      planOf(
        createIndex(identity('t'), tableIndex(['a'], { name: 't_a_idx' })),
        commentStep(
          { kind: 'index', table: identity('t'), index: tableIndex(['a'], { name: 't_a_idx' }) },
          'note',
        ),
      ),
    ),
    [
      'BEGIN;',
      'CREATE INDEX t_a_idx ON public.t USING btree (a);',
      "COMMENT ON INDEX public.t_a_idx IS 'note';",
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('an explicit comment target clipped to its stored name collides', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf(
          createIndex(identity('t2'), tableIndex(['b'], { name: LONG_COMMENT_STORED })),
          commentStep(
            {
              kind: 'index',
              table: identity('t1'),
              index: tableIndex(['a'], { name: LONG_COMMENT_NAME }),
            },
            'note',
          ),
        ),
      ),
    `refusing to render: index creates on public.t1 would share the name ${JSON.stringify(LONG_COMMENT_STORED)}: an index named ${JSON.stringify(LONG_COMMENT_STORED)} on (b) and a comment on index ${JSON.stringify(LONG_COMMENT_NAME)}`,
  );
});

test('a non-colliding explicit comment target over 63 bytes renders its name as written', () => {
  // The guard compares the comment target's 63-byte server form but has no create claim to
  // collide with, so the renderer emits the model's explicit spelling in full — the residual
  // named in docs/plans/render-refusal.md (PostgreSQL itself stores only the 63-byte clip).
  assert.equal(
    renderSql(
      planOf(
        commentStep(
          {
            kind: 'index',
            table: identity('t1'),
            index: tableIndex(['a'], { name: LONG_COMMENT_NAME }),
          },
          'note',
        ),
      ),
    ),
    ['BEGIN;', `COMMENT ON INDEX public.${LONG_COMMENT_NAME} IS 'note';`, 'COMMIT;', ''].join('\n'),
  );
});

test('a baseline-supplied plan treats a comment target as existence, not a collision', () => {
  const baseline = model(table('t1', { indexes: [tableIndex(['a'], { name: 't1_a_idx' })] }));
  assert.equal(
    renderSql(
      planOf(
        createIndex(identity('t2'), tableIndex(['b'], { name: 'other_idx' })),
        commentStep(
          {
            kind: 'index',
            table: identity('t1'),
            index: tableIndex(['a'], { name: 't1_a_idx' }),
          },
          'note',
        ),
      ),
      { baseline, targetVersion: 18 },
    ),
    [
      'BEGIN;',
      'CREATE INDEX other_idx ON public.t2 USING btree (b);',
      "COMMENT ON INDEX public.t1_a_idx IS 'note';",
      'COMMIT;',
      '',
    ].join('\n'),
  );

  // A baseline claim is not in the plan's create claims, so a comment target with the same name
  // as a baseline index on another relation is not refused (behavioral pin, not a mutation kill).
  assert.equal(
    renderSql(
      planOf(
        commentStep(
          {
            kind: 'index',
            table: identity('t2'),
            index: tableIndex(['b'], { name: 'shared_idx' }),
          },
          'note',
        ),
      ),
      { baseline: model(table('t1', { indexes: [tableIndex(['a'], { name: 'shared_idx' })] })) },
    ),
    ['BEGIN;', "COMMENT ON INDEX public.shared_idx IS 'note';", 'COMMIT;', ''].join('\n'),
  );
});

test('a drop claim for the same name does not count as a comment-target collision', () => {
  const sql = renderSql(
    planOf(
      {
        kind: 'drop-index',
        owner: { kind: 'table', table: identity('t2') },
        index: tableIndex(['b'], { name: 't1_a_idx' }),
      },
      commentStep({ kind: 'index', table: identity('t1'), index: tableIndex(['a']) }, 'note'),
    ),
  );
  assert.ok(sql.includes('DROP INDEX public.t1_a_idx;'), sql);
  assert.ok(sql.includes("COMMENT ON INDEX public.t1_a_idx IS 'note';"), sql);
});

test('the same index name in another schema does not collide with a comment target', () => {
  const sql = renderSql(
    planOf(
      createIndex(identity('t', 'other'), tableIndex(['b'], { name: 'shared_idx' })),
      commentStep(
        { kind: 'index', table: identity('t'), index: tableIndex(['a'], { name: 'shared_idx' }) },
        'note',
      ),
    ),
  );
  assert.ok(sql.includes('CREATE INDEX shared_idx ON other.t USING btree (b);'), sql);
  assert.ok(sql.includes("COMMENT ON INDEX public.shared_idx IS 'note';"), sql);
});

test('all seven whole-node comment-target variants use the shared name helper and are guarded', () => {
  const cases: readonly {
    target: CommentTarget;
    stored: string;
    create: Step;
    description: string;
  }[] = [
    {
      target: { kind: 'not-null', table: identity('t'), column: column('a') },
      stored: 't_a_not_null',
      create: {
        kind: 'add-unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b'], { name: 't_a_not_null' }),
      },
      description: 'a unique constraint named "t_a_not_null" on (b)',
    },
    {
      target: { kind: 'index', table: identity('t'), index: tableIndex(['a']) },
      stored: 't_a_idx',
      create: createIndex(identity('t2'), tableIndex(['b'], { name: 't_a_idx' })),
      description: 'an index named "t_a_idx" on (b)',
    },
    {
      target: { kind: 'primary-key', table: identity('t'), primaryKey: { columns: ['id'] } },
      stored: 't_pkey',
      create: {
        kind: 'add-unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b'], { name: 't_pkey' }),
      },
      description: 'a unique constraint named "t_pkey" on (b)',
    },
    {
      target: {
        kind: 'unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['a']),
      },
      stored: 't_a_key',
      create: {
        kind: 'add-check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 0', { name: 't_a_key' }),
      },
      description: 'a check constraint named "t_a_key" on (a > 0)',
    },
    {
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 0'),
      },
      stored: 't_a_check',
      create: {
        kind: 'add-unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b'], { name: 't_a_check' }),
      },
      description: 'a unique constraint named "t_a_check" on (b)',
    },
    {
      target: {
        kind: 'foreign-key',
        table: identity('t'),
        foreignKey: foreignKey(['a'], identity('parent'), { referencedColumns: ['id'] }),
      },
      stored: 't_a_fkey',
      create: {
        kind: 'add-unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b'], { name: 't_a_fkey' }),
      },
      description: 'a unique constraint named "t_a_fkey" on (b)',
    },
    {
      target: {
        kind: 'exclusion-constraint',
        table: identity('t'),
        exclusionConstraint: exclusionConstraint('a WITH ='),
      },
      stored: 't_a_excl',
      create: {
        kind: 'add-unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['b'], { name: 't_a_excl' }),
      },
      description: 'a unique constraint named "t_a_excl" on (b)',
    },
    {
      target: { kind: 'index', table: identity('t'), index: tableIndex(['a']) },
      stored: 't_a_idx',
      create: createIndex(
        identity('t2'),
        tableIndex(['b'], { name: 't_a_idx', include: ['c', 'd'], where: 'b > 0' }),
      ),
      description: 'an index named "t_a_idx" on (b) INCLUDE (c, d) WHERE b > 0',
    },
    {
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 0', { name: 't_a_fkey' }),
      },
      stored: 't_a_fkey',
      create: {
        kind: 'add-foreign-key',
        table: identity('t'),
        foreignKey: foreignKey(['a', 'b'], identity('parent'), {
          name: 't_a_fkey',
          referencedColumns: ['id', 'x'],
        }),
      },
      description: 'a foreign key named "t_a_fkey" on (a, b)',
    },
  ];
  for (const { target, stored, create, description } of cases) {
    const scope = target.kind === 'index' ? 'index' : 'constraint';
    assertRefusal(
      () => renderSql(planOf(create, commentStep(target, 'note')), { targetVersion: 18 }),
      `refusing to render: ${scope} creates on public.t would share the name ${JSON.stringify(stored)}: ${description} and a comment on ${scope} ${JSON.stringify(stored)}`,
    );
  }

  // A comment on the same constraint kind the plan itself creates addresses that object, so
  // the identity detail kinds match and the guard renders unchanged instead of refusing.
  const sameShape: readonly {
    create: Step;
    target: CommentTarget;
    statements: readonly string[];
  }[] = [
    {
      create: {
        kind: 'add-primary-key',
        table: identity('t'),
        primaryKey: { name: 't_pkey', columns: ['id'] },
      },
      target: {
        kind: 'primary-key',
        table: identity('t'),
        primaryKey: { name: 't_pkey', columns: ['id'] },
      },
      statements: [
        'ALTER TABLE public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id);',
        "COMMENT ON CONSTRAINT t_pkey ON public.t IS 'note';",
      ],
    },
    {
      create: {
        kind: 'add-check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 0', { name: 't_a_check' }),
      },
      target: {
        kind: 'check-constraint',
        table: identity('t'),
        checkConstraint: checkConstraint('a > 0', { name: 't_a_check' }),
      },
      statements: [
        'ALTER TABLE public.t ADD CONSTRAINT t_a_check CHECK (a > 0);',
        "COMMENT ON CONSTRAINT t_a_check ON public.t IS 'note';",
      ],
    },
  ];
  for (const { create, target, statements } of sameShape) {
    assert.equal(
      renderSql(planOf(create, commentStep(target, 'note')), { targetVersion: 18 }),
      ['BEGIN;', ...statements, 'COMMIT;', ''].join('\n'),
    );
  }
});

test('identity-only comment targets are skipped and still render unchanged', () => {
  const cases: readonly {
    target: CommentTarget;
    statement: string;
    create?: { step: Step; statement: string };
  }[] = [
    {
      target: { kind: 'table', table: identity('t') },
      statement: "COMMENT ON TABLE public.t IS 'note';",
    },
    {
      target: { kind: 'column', table: identity('t'), column: 'a' },
      statement: "COMMENT ON COLUMN public.t.a IS 'note';",
    },
    {
      target: {
        kind: 'identity-sequence',
        table: identity('t'),
        column: 'id',
        sequenceName: identity('t_id_seq'),
      },
      statement: "COMMENT ON SEQUENCE public.t_id_seq IS 'note';",
    },
    {
      target: { kind: 'sequence', sequence: identity('s') },
      statement: "COMMENT ON SEQUENCE public.s IS 'note';",
    },
    {
      target: { kind: 'view', view: identity('v'), materialized: false },
      statement: "COMMENT ON VIEW public.v IS 'note';",
    },
    {
      target: { kind: 'view-column', view: identity('v'), column: 'c' },
      statement: "COMMENT ON COLUMN public.v.c IS 'note';",
    },
    {
      target: { kind: 'extension', extension: { name: 'hstore' } },
      statement: "COMMENT ON EXTENSION hstore IS 'note';",
    },
    {
      // A routine has no index-name collision key, so its comment renders unchanged.
      target: {
        kind: 'routine',
        routine: { schema: 'public', name: 'f', args: ['integer'], kind: 'function' },
      },
      statement: "COMMENT ON FUNCTION public.f(integer) IS 'note';",
    },
    {
      // Not refused as a same-named constraint: a misclassified trigger target would either hit
      // commentTargetServerName's assertNever or share the check create's identity and be skipped.
      target: { kind: 'trigger', trigger: { table: identity('t'), name: 'tg' } },
      statement: "COMMENT ON TRIGGER tg ON public.t IS 'note';",
      create: {
        step: {
          kind: 'add-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint('a > 0', { name: 'tg' }),
        },
        statement: 'ALTER TABLE public.t ADD CONSTRAINT tg CHECK (a > 0);',
      },
    },
    {
      // Not refused as a same-named constraint: a misclassified rule target would either hit
      // commentTargetServerName's assertNever or share the check create's identity and be skipped.
      target: { kind: 'rule', rule: { table: identity('t'), name: 'r' } },
      statement: "COMMENT ON RULE r ON public.t IS 'note';",
      create: {
        step: {
          kind: 'add-check-constraint',
          table: identity('t'),
          checkConstraint: checkConstraint('a > 0', { name: 'r' }),
        },
        statement: 'ALTER TABLE public.t ADD CONSTRAINT r CHECK (a > 0);',
      },
    },
  ];
  for (const { target, statement, create } of cases) {
    const steps =
      create === undefined
        ? [commentStep(target, 'note')]
        : [create.step, commentStep(target, 'note')];
    const statements = create === undefined ? [statement] : [create.statement, statement];
    assert.equal(
      renderSql(planOf(...steps), { targetVersion: 18 }),
      ['BEGIN;', ...statements, 'COMMIT;', ''].join('\n'),
    );
  }
});

test('identity-sequence and view-column comments do not participate in the name collision guard', () => {
  assert.equal(
    renderSql(
      planOf(
        createIndex(identity('t2'), tableIndex(['b'], { name: 't_id_seq' })),
        commentStep(
          {
            kind: 'identity-sequence',
            table: identity('t'),
            column: 'id',
            sequenceName: identity('t_id_seq'),
          },
          'identity',
        ),
        commentStep({ kind: 'view-column', view: identity('v'), column: 'c' }, 'column'),
      ),
    ),
    [
      'BEGIN;',
      'CREATE INDEX t_id_seq ON public.t2 USING btree (b);',
      "COMMENT ON SEQUENCE public.t_id_seq IS 'identity';",
      "COMMENT ON COLUMN public.v.c IS 'column';",
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('two simultaneous comment collisions report the first one and its exact earlier claimant', () => {
  assertRefusal(
    () =>
      renderSql(
        planOf(
          createIndex(identity('t2'), tableIndex(['b'], { name: 't1_a_idx' })),
          commentStep({ kind: 'index', table: identity('t1'), index: tableIndex(['a']) }, 'note'),
          createIndex(identity('t4'), tableIndex(['c'], { name: 't3_a_idx' })),
          commentStep({ kind: 'index', table: identity('t3'), index: tableIndex(['a']) }, 'note'),
        ),
      ),
    'refusing to render: index creates on public.t1 would share the name "t1_a_idx": an index named "t1_a_idx" on (b) and a comment on index "t1_a_idx"',
  );
});

test('a colliding comment target keeps no-baseline output byte-identical and adds no hazard', () => {
  const sameObject = planOf(
    createIndex(identity('t'), tableIndex(['a'], { name: 't_a_idx' })),
    commentStep(
      { kind: 'index', table: identity('t'), index: tableIndex(['a'], { name: 't_a_idx' }) },
      'note',
    ),
  );
  assert.equal(
    renderSql(sameObject),
    [
      'BEGIN;',
      'CREATE INDEX t_a_idx ON public.t USING btree (a);',
      "COMMENT ON INDEX public.t_a_idx IS 'note';",
      'COMMIT;',
      '',
    ].join('\n'),
  );

  const colliding = planOf(
    createIndex(identity('u'), tableIndex(['b'], { name: 't_a_idx' })),
    commentStep({ kind: 'index', table: identity('t'), index: tableIndex(['a']) }, 'note'),
  );
  assertRefusal(
    () => renderSql(colliding),
    'refusing to render: index creates on public.t would share the name "t_a_idx": an index named "t_a_idx" on (b) and a comment on index "t_a_idx"',
  );
  // The seam: the guard refuses, but the hazard analyzer sees no comment collision.
  assert.deepEqual(analyzeHazards(model(), model(), colliding, { targetVersion: 18 }), []);
});

test('a standalone index comment target collides with a backing index create on its relation', () => {
  const cases: readonly { create: Step; stored: string; description: string }[] = [
    {
      create: { kind: 'add-primary-key', table: identity('t'), primaryKey: { columns: ['id'] } },
      stored: 't_pkey',
      description: 'the backing index of a primary key on (id)',
    },
    {
      create: {
        kind: 'add-unique-constraint',
        table: identity('t'),
        uniqueConstraint: uniqueConstraint(['a']),
      },
      stored: 't_a_key',
      description: 'the backing index of a unique constraint on (a)',
    },
    {
      create: {
        kind: 'add-exclusion-constraint',
        table: identity('t'),
        exclusionConstraint: exclusionConstraint('a WITH ='),
      },
      stored: 't_a_excl',
      description: 'the backing index of an exclusion constraint on (a WITH =)',
    },
  ];
  for (const { create, stored, description } of cases) {
    assertRefusal(
      () =>
        renderSql(
          planOf(
            create,
            commentStep(
              { kind: 'index', table: identity('t'), index: tableIndex(['a'], { name: stored }) },
              'note',
            ),
          ),
        ),
      `refusing to render: index creates on public.t would share the name "${stored}": ${description} and a comment on index "${stored}"`,
    );
  }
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

test('create-routine renders the modeled options in grammar order', () => {
  const full = routine('f', {
    args: ['pg_catalog.text'],
    parameters: [{ mode: 'in', name: 'a', type: 'text', default: "'x'" }],
    returnType: 'integer',
    language: 'sql',
    volatility: 'immutable',
    strict: true,
    security: 'definer',
    parallel: 'safe',
    cost: 10,
    rows: 5,
    support: 'public.support',
    set: { search_path: 'public' },
    body: '$$ SELECT 1 $$',
  });
  assert.equal(
    renderSql(planOf({ kind: 'create-routine', routine: full })),
    "BEGIN;\nSET check_function_bodies = false;\nCREATE FUNCTION public.f(a text DEFAULT 'x') RETURNS integer LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 10 ROWS 5 SUPPORT public.support SET search_path TO public AS $$ SELECT 1 $$;\nRESET check_function_bodies;\nCOMMIT;\n",
  );

  const procedure = routine('p', { kind: 'procedure', language: 'sql' });
  assert.equal(
    renderSql(planOf({ kind: 'create-routine', routine: procedure, replace: true })),
    'BEGIN;\nSET check_function_bodies = false;\nCREATE OR REPLACE PROCEDURE public.p() LANGUAGE sql AS $$ SELECT 1 $$;\nRESET check_function_bodies;\nCOMMIT;\n',
  );

  const tableFunction = routine('tf', {
    args: ['pg_catalog.text'],
    parameters: [
      { mode: 'in', name: 'a', type: 'text' },
      { mode: 'table', name: 'x', type: 'integer' },
    ],
    returnType: 'TABLE (x integer)',
    language: 'sql',
  });
  assert.equal(
    renderSql(planOf({ kind: 'create-routine', routine: tableFunction })),
    'BEGIN;\nSET check_function_bodies = false;\nCREATE FUNCTION public.tf(a text) RETURNS TABLE (x integer) LANGUAGE sql AS $$ SELECT 1 $$;\nRESET check_function_bodies;\nCOMMIT;\n',
  );

  const setof = routine('s', { returnType: 'SETOF integer', language: 'sql' });
  assert.equal(
    renderSql(planOf({ kind: 'create-routine', routine: setof })),
    'BEGIN;\nSET check_function_bodies = false;\nCREATE FUNCTION public.s() RETURNS SETOF integer LANGUAGE sql AS $$ SELECT 1 $$;\nRESET check_function_bodies;\nCOMMIT;\n',
  );
});

test('one SET/RESET pair wraps a run of routine creates only', () => {
  const steps: readonly Step[] = [
    { kind: 'create-routine', routine: routine('a', { language: 'sql' }) },
    { kind: 'create-routine', routine: routine('b', { language: 'sql' }) },
    { kind: 'create-table', table: table('t') },
    { kind: 'create-routine', routine: routine('c', { language: 'sql' }) },
  ];
  const plan: Plan = { steps, groups: [{ start: 0, end: 4, transactional: true }] };
  assert.equal(
    renderSql(plan),
    [
      'BEGIN;',
      'SET check_function_bodies = false;',
      'CREATE FUNCTION public.a() LANGUAGE sql AS $$ SELECT 1 $$;',
      'CREATE FUNCTION public.b() LANGUAGE sql AS $$ SELECT 1 $$;',
      'RESET check_function_bodies;',
      'CREATE TABLE public.t ();',
      'SET check_function_bodies = false;',
      'CREATE FUNCTION public.c() LANGUAGE sql AS $$ SELECT 1 $$;',
      'RESET check_function_bodies;',
      'COMMIT;',
      '',
    ].join('\n'),
  );
});

test('drop-routine renders the kind and canonical signature', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'drop-routine',
        routine: {
          schema: 'public',
          name: 'f',
          args: ['pg_catalog.int4', 'text'],
          kind: 'function',
        },
      }),
    ),
    'BEGIN;\nDROP FUNCTION public.f(pg_catalog.int4, text);\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({
        kind: 'drop-routine',
        routine: { schema: 'public', name: 'p', args: [], kind: 'procedure' },
      }),
    ),
    'BEGIN;\nDROP PROCEDURE public.p();\nCOMMIT;\n',
  );
});

test('a create-rule for a rule with no action that is not INSTEAD is refused', () => {
  assert.throws(
    () => renderSql(planOf({ kind: 'create-rule', rule: rule('t', 'r', { also: true }) })),
    (error: unknown) => {
      assert.ok(error instanceof RenderRefusalError);
      assert.equal(
        error.message,
        'refusing to render: rule public.t.r is not INSTEAD and has no action; PostgreSQL discards it',
      );
      return true;
    },
  );
});

test('trigger steps render their events, columns, WHEN, and function', () => {
  const triggerStep: Step = {
    kind: 'create-trigger',
    trigger: trigger('t', 'tg', {
      timing: 'before',
      events: ['insert', 'update'],
      columns: ['a', 'b'],
      level: 'row',
      when: 'NEW.a > 0',
      function: identity('f'),
    }),
  };
  assert.equal(
    renderSql(planOf(triggerStep)),
    'BEGIN;\nCREATE TRIGGER tg BEFORE INSERT OR UPDATE OF a, b ON public.t FOR EACH ROW WHEN (NEW.a > 0) EXECUTE FUNCTION public.f();\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(planOf({ kind: 'drop-trigger', trigger: { table: identity('t'), name: 'tg' } })),
    'BEGIN;\nDROP TRIGGER tg ON public.t;\nCOMMIT;\n',
  );
});

test('rule steps render DO INSTEAD NOTHING', () => {
  assert.equal(
    renderSql(
      planOf({
        kind: 'create-rule',
        rule: rule('t', 'r', { event: 'insert', where: 'true' }),
        replace: true,
      }),
    ),
    'BEGIN;\nCREATE OR REPLACE RULE r AS ON INSERT TO public.t WHERE true DO INSTEAD NOTHING;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(planOf({ kind: 'drop-rule', rule: { table: identity('t'), name: 'r' } })),
    'BEGIN;\nDROP RULE r ON public.t;\nCOMMIT;\n',
  );
});

test('routine, trigger, and rule comments render their COMMENT ON object forms', () => {
  const targets: readonly [CommentTarget, string][] = [
    [
      {
        kind: 'routine',
        routine: { schema: 'public', name: 'f', args: ['integer'], kind: 'function' },
      },
      "COMMENT ON FUNCTION public.f(integer) IS 'note';",
    ],
    [
      { kind: 'routine', routine: { schema: 'public', name: 'p', args: [], kind: 'procedure' } },
      'COMMENT ON PROCEDURE public.p() IS NULL;',
    ],
    [
      { kind: 'trigger', trigger: { table: identity('t'), name: 'tg' } },
      "COMMENT ON TRIGGER tg ON public.t IS 'note';",
    ],
    [
      { kind: 'rule', rule: { table: identity('t'), name: 'r' } },
      "COMMENT ON RULE r ON public.t IS 'note';",
    ],
  ];
  for (const [target, expected] of targets) {
    const text = target.kind === 'routine' && target.routine.name === 'p' ? undefined : 'note';
    assert.equal(
      renderSql(planOf({ kind: 'comment', target, ...(text === undefined ? {} : { text }) })),
      `BEGIN;\n${expected}\nCOMMIT;\n`,
    );
  }
});

test('routine privilege steps render FUNCTION/PROCEDURE grammar', () => {
  const object: ObjectPrivilegeTarget = {
    kind: 'routine',
    routine: { schema: 'public', name: 'f', args: ['integer'], kind: 'function' },
  };
  assert.equal(
    renderSql(
      planOf({ kind: 'grant', object, grant: { grantee: 'reader', privileges: ['EXECUTE'] } }),
    ),
    'BEGIN;\nGRANT EXECUTE ON FUNCTION public.f(integer) TO reader;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(
      planOf({ kind: 'revoke', object, grant: { grantee: 'PUBLIC', privileges: ['EXECUTE'] } }),
    ),
    'BEGIN;\nREVOKE EXECUTE ON FUNCTION public.f(integer) FROM PUBLIC;\nCOMMIT;\n',
  );
  assert.equal(
    renderSql(planOf({ kind: 'alter-owner', object, owner: 'app' })),
    'BEGIN;\nALTER FUNCTION public.f(integer) OWNER TO app;\nCOMMIT;\n',
  );
});

test('a routine body change plans and renders CREATE OR REPLACE', () => {
  const baseline: Model = { ...model(), routines: [routine('f', { language: 'sql' })] };
  const target: Model = {
    ...model(),
    routines: [routine('f', { language: 'sql', body: '$$ SELECT 2 $$' })],
  };
  assert.equal(
    renderSql(plan(baseline, target)),
    'BEGIN;\nSET check_function_bodies = false;\nCREATE OR REPLACE FUNCTION public.f() LANGUAGE sql AS $$ SELECT 2 $$;\nRESET check_function_bodies;\nCOMMIT;\n',
  );
});
