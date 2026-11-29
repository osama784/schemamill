import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diff, plan } from '@schemamill/core';
import type {
  Column,
  GeneratedColumn,
  Index,
  Model,
  Plan,
  Step,
  Table,
  TableIdentity,
  View,
} from '@schemamill/core';

import { analyzeHazards } from './hazards.ts';
import { collectGeneratedRewriteFacts } from './generated-rewrite.ts';
import { RenderRefusalError, renderSql } from './render.ts';

/**
 * Workstream 2 of #174: generated rewrites and table storage parameters across diff, plan,
 * hazard analysis and rendering. Every test drives the real engine functions; no skip counts as
 * evidence.
 */

const identity = (name: string, schema = 'public'): TableIdentity => ({ schema, name });

const column = (name: string, fields: Partial<Omit<Column, 'name'>> = {}): Column => ({
  name,
  type: 'text',
  notNull: false,
  ...fields,
});

const generated = (expression: string, stored = true): GeneratedColumn => ({ expression, stored });

interface TableParts {
  schema?: string;
  columns?: readonly Column[];
  primaryKey?: Table['primaryKey'];
  foreignKeys?: Table['foreignKeys'];
  uniqueConstraints?: Table['uniqueConstraints'];
  checkConstraints?: Table['checkConstraints'];
  indexes?: Table['indexes'];
  storageParameters?: Table['storageParameters'];
  comment?: string;
}

const table = (name: string, parts: TableParts | readonly Column[] = {}): Table => {
  const resolved: TableParts = Array.isArray(parts)
    ? { columns: parts as readonly Column[] }
    : (parts as TableParts);
  return {
    schema: resolved.schema ?? 'public',
    name,
    columns: resolved.columns ?? [],
    ...(resolved.primaryKey === undefined ? {} : { primaryKey: resolved.primaryKey }),
    foreignKeys: resolved.foreignKeys ?? [],
    uniqueConstraints: resolved.uniqueConstraints ?? [],
    checkConstraints: resolved.checkConstraints ?? [],
    indexes: resolved.indexes ?? [],
    policies: [],
    ...(resolved.storageParameters === undefined
      ? {}
      : { storageParameters: resolved.storageParameters }),
    ...(resolved.comment === undefined ? {} : { comment: resolved.comment }),
  };
};

const view = (name: string, definition: string, schema = 'public'): View => ({
  schema,
  name,
  materialized: false,
  definition,
});

const model = (tables: readonly Table[] = [], views: readonly View[] = []): Model => ({
  tables: [...tables],
  sequences: [],
  views: [...views],
  extensions: [],
});

const kinds = (planned: Plan): readonly string[] => planned.steps.map((step) => step.kind);

const render = (baseline: Model, target: Model): string =>
  renderSql(plan(baseline, target), { baseline, targetModel: target });

// ---------------------------------------------------------------------------
// Q3 — generated difference: diff field, drop+add decomposition, copy isolation
// ---------------------------------------------------------------------------

test('generated is the column field after default and compares expression, stored flag and presence', () => {
  const baseline = model([table('t', [column('a', { generated: generated('1 + 1', true) })])]);
  const target = model([table('t', [column('a', { generated: generated('1 + 2', false) })])]);
  const changed = diff(baseline, target);
  assert.equal(changed.length, 1);
  assert.equal(changed[0]?.kind, 'table-changed');
  if (changed[0]?.kind !== 'table-changed') return;
  const columnChange = changed[0].changes[0];
  assert.equal(columnChange?.kind, 'column-changed');
  if (columnChange?.kind !== 'column-changed') return;
  assert.deepEqual(
    columnChange.fields.map((field) => field.field),
    ['generated'],
  );
  assert.deepEqual(columnChange.fields[0], {
    field: 'generated',
    before: generated('1 + 1', true),
    after: generated('1 + 2', false),
  });

  const removed = model([table('t', [column('a', { generated: generated('1 + 2', false) })])]);
  const added = model([table('t', [column('a')])]);
  const presence = diff(removed, added);
  assert.equal(presence.length, 1);
  if (presence[0]?.kind !== 'table-changed') return;
  const presenceChange = presence[0].changes[0];
  if (presenceChange?.kind !== 'column-changed') return;
  assert.deepEqual(presenceChange.fields, [
    { field: 'generated', before: generated('1 + 2', false) },
  ]);
});

test('a generated difference emits only drop-column then add-column carrying the target column', () => {
  const baseline = model([
    table('t', [column('a', { generated: generated('1 + 1'), default: '0', notNull: true })]),
  ]);
  const target = model([
    table('t', [
      column('a', {
        generated: generated('2 + 2', false),
        type: 'integer',
        collation: 'C',
        notNull: false,
      }),
    ]),
  ]);
  const planned = plan(baseline, target);
  assert.deepEqual(kinds(planned), ['drop-column', 'add-column']);
  const drop = planned.steps[0];
  const add = planned.steps[1];
  assert.equal(drop?.kind, 'drop-column');
  assert.equal(add?.kind, 'add-column');
  assert.deepEqual(drop, {
    kind: 'drop-column',
    table: identity('t'),
    column: target.tables[0]?.columns[0],
  });
  assert.deepEqual(add, {
    kind: 'add-column',
    table: identity('t'),
    column: target.tables[0]?.columns[0],
  });
  assert.ok(
    !kinds(planned).some(
      (kind) => kind === 'alter-column' || kind === 'drop-not-null' || kind === 'add-not-null',
    ),
  );
});

test('the plan copies the generated descriptor so later caller mutations cannot reach it', () => {
  const source = generated('1 + 1');
  const columnWithGenerated = column('a', { generated: source });
  const baseline = model([table('t', [columnWithGenerated])]);
  const target = model([table('t', [column('a', { generated: generated('2 + 2') })])]);
  const planned = plan(baseline, target);
  const add = planned.steps.find(
    (step): step is Extract<Step, { kind: 'add-column' }> => step.kind === 'add-column',
  );
  assert.ok(add !== undefined);
  (source as { expression: string }).expression = 'mutated';
  assert.equal(add.column.generated?.expression, '2 + 2');
});

// ---------------------------------------------------------------------------
// Q4 — storage-parameter diff, phase-13 step ordering and transactional bit
// ---------------------------------------------------------------------------

test('storage differences plan one sorted phase-13 step before alter-persistence', () => {
  const withParams = (params: Record<string, string> | undefined, unlogged: boolean): Model => ({
    tables: [
      {
        ...table('t', [column('a')]),
        ...(params === undefined ? {} : { storageParameters: params }),
        ...(unlogged ? { persistence: 'unlogged' as const } : {}),
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  });
  const left = withParams({ zeta: '3', alpha: '1', gone: '9' }, false);
  const right = withParams({ zeta: '4', beta: '2' }, true);
  const planned = plan(left, right);
  assert.deepEqual(kinds(planned), ['alter-storage-parameters', 'alter-persistence']);
  assert.deepEqual(planned.steps[0], {
    kind: 'alter-storage-parameters',
    table: identity('t'),
    set: { beta: '2', zeta: '4' },
    reset: ['alpha', 'gone'],
  });
  assert.equal(planned.groups.length, 1);
  assert.equal(planned.groups[0]?.transactional, true);
});

test('a storage-only change plans no step when the two maps hold the same sorted entries', () => {
  const left = model([{ ...table('t'), storageParameters: { a: '1', b: '2' } }]);
  const right = model([{ ...table('t'), storageParameters: { b: '2', a: '1' } }]);
  assert.equal(plan(left, right).steps.length, 0);
});

// ---------------------------------------------------------------------------
// Q3 — shared collector: hazard and render guard
// ---------------------------------------------------------------------------

const rewritten = (
  columns: readonly Column[],
  extra?: {
    indexes?: readonly Index[];
    views?: readonly View[];
  },
): { baseline: Model; target: Model } => ({
  baseline: model(
    [
      table('t', {
        columns: [column('a', { generated: generated('1') }), ...columns],
        indexes: extra?.indexes,
      }),
    ],
    extra?.views,
  ),
  target: model(
    [
      table('t', {
        columns: [column('a', { generated: generated('2') }), ...columns],
        indexes: extra?.indexes,
      }),
    ],
    extra?.views,
  ),
});

test('the shared collector attaches one fact per rewrite to the drop step, even with no dependents', () => {
  const { baseline, target } = rewritten([]);
  const planned = plan(baseline, target);
  const facts = collectGeneratedRewriteFacts(baseline, target, planned);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.step, 0);
  assert.deepEqual(facts[0]?.table, identity('t'));
  assert.equal(facts[0]?.column, 'a');
  assert.deepEqual(facts[0]?.dependents, []);
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'generated-column-rewrite',
      step: 0,
      entity: { kind: 'generated-column', table: identity('t'), column: 'a' },
    },
  ]);
});

test('an unchanged in-table index, key, check and comments block the rewrite by name', () => {
  const baseline = model([
    {
      ...table('t', {
        columns: [
          column('a', {
            generated: generated('1'),
            notNull: true,
            notNullComment: 'nn',
            comment: 'col',
          }),
        ],
        primaryKey: { name: 't_pk', columns: ['a'] },
        uniqueConstraints: [{ name: 't_uq', columns: ['a'] }],
        checkConstraints: [{ name: 't_ck', expression: 'a > 0' }],
        indexes: [{ name: 't_idx', unique: false, columns: ['a'] }],
      }),
    },
  ]);
  const target = model([
    {
      ...table('t', {
        columns: [
          column('a', {
            generated: generated('2'),
            notNull: true,
            notNullComment: 'nn',
            comment: 'col',
          }),
        ],
        primaryKey: { name: 't_pk', columns: ['a'] },
        uniqueConstraints: [{ name: 't_uq', columns: ['a'] }],
        checkConstraints: [{ name: 't_ck', expression: 'a > 0' }],
        indexes: [{ name: 't_idx', unique: false, columns: ['a'] }],
      }),
    },
  ]);
  const planned = plan(baseline, target);
  const dependents = collectGeneratedRewriteFacts(baseline, target, planned)[0]?.dependents ?? [];
  assert.deepEqual(dependents, [
    'index "t_idx"',
    'primary key "t_pk"',
    'unique constraint "t_uq"',
    'check constraint "t_ck"',
    'column comment on "a"',
    'not-null comment on "a"',
  ]);
  assert.throws(
    () => renderSql(planned, { baseline, targetModel: target, targetVersion: 18 }),
    (error: unknown) => {
      assert.ok(error instanceof RenderRefusalError);
      assert.match(error.message, /generated column public\.t\.a/);
      for (const dependent of dependents) assert.ok(error.message.includes(dependent));
      return true;
    },
  );
});

test('a surviving view blocks even though view facts carry no column detail', () => {
  const { baseline, target } = rewritten([], {
    views: [view('v', 'select a from t')],
  });
  const dependents = collectGeneratedRewriteFacts(baseline, target, plan(baseline, target))[0]
    ?.dependents;
  assert.deepEqual(dependents, ['view "public.v"']);
});

test('foreign keys are filtered by the referenced column and self-FKs count', () => {
  const baseline = model([
    table('t', { columns: [column('a', { generated: generated('1') }), column('b')] }),
    table('other', {
      columns: [column('x')],
      foreignKeys: [
        { name: 'fk_a', columns: ['x'], referencedTable: identity('t'), referencedColumns: ['a'] },
      ],
    }),
    table('self', {
      columns: [column('a', { generated: generated('1') }), column('b')],
      foreignKeys: [
        {
          name: 'fk_self',
          columns: ['b'],
          referencedTable: identity('self'),
          referencedColumns: ['a'],
        },
      ],
    }),
  ]);
  const target = model([
    table('t', { columns: [column('a', { generated: generated('2') }), column('b')] }),
    table('other', {
      columns: [column('x')],
      foreignKeys: [
        { name: 'fk_a', columns: ['x'], referencedTable: identity('t'), referencedColumns: ['a'] },
      ],
    }),
    table('self', {
      columns: [column('a', { generated: generated('2') }), column('b')],
      foreignKeys: [
        {
          name: 'fk_self',
          columns: ['b'],
          referencedTable: identity('self'),
          referencedColumns: ['a'],
        },
      ],
    }),
  ]);
  const dependents = collectGeneratedRewriteFacts(baseline, target, plan(baseline, target)).flatMap(
    (fact) => fact.dependents,
  );
  assert.deepEqual(dependents, [
    'foreign key "fk_self" referencing "public"."self"."a"',
    'foreign key "fk_a" referencing "public"."t"."a"',
  ]);

  // A key referencing a different column never blocks.
  const unrelated = model([
    table('t', { columns: [column('a', { generated: generated('1') }), column('b')] }),
    table('other', {
      columns: [column('x')],
      foreignKeys: [
        { name: 'fk_b', columns: ['x'], referencedTable: identity('t'), referencedColumns: ['b'] },
      ],
    }),
  ]);
  const unrelatedTarget = model([
    table('t', { columns: [column('a', { generated: generated('2') }), column('b')] }),
    table('other', {
      columns: [column('x')],
      foreignKeys: [
        { name: 'fk_b', columns: ['x'], referencedTable: identity('t'), referencedColumns: ['b'] },
      ],
    }),
  ]);
  assert.deepEqual(
    collectGeneratedRewriteFacts(unrelated, unrelatedTarget, plan(unrelated, unrelatedTarget))[0]
      ?.dependents,
    [],
  );
});

test('a generated chain names the rewritten column but strings, comments and longer names do not', () => {
  const make = (expression: string): { baseline: Model; target: Model } => ({
    baseline: model([
      table('t', [
        column('a', { generated: generated('1') }),
        column('b', { generated: generated(expression) }),
      ]),
    ]),
    target: model([
      table('t', [
        column('a', { generated: generated('2') }),
        column('b', { generated: generated(expression) }),
      ]),
    ]),
  });
  const direct = make('coalesce(a, 0)');
  assert.deepEqual(
    collectGeneratedRewriteFacts(
      direct.baseline,
      direct.target,
      plan(direct.baseline, direct.target),
    )[0]?.dependents,
    ['generated column "b"'],
  );
  for (const opaque of ["'a'", '/* a */ 1', '-- a\n1', 'alpha']) {
    const control = make(opaque);
    assert.deepEqual(
      collectGeneratedRewriteFacts(
        control.baseline,
        control.target,
        plan(control.baseline, control.target),
      )[0]?.dependents,
      [],
      `expression ${JSON.stringify(opaque)} must not block`,
    );
  }
  // A quoted identifier preserves case: `"a"` names the lowercase sibling exactly, so it is
  // a real reference, not a manufactured one. Bare tokens fold to lowercase and match too.
  const quoted = make('"a"');
  assert.deepEqual(
    collectGeneratedRewriteFacts(
      quoted.baseline,
      quoted.target,
      plan(quoted.baseline, quoted.target),
    )[0]?.dependents,
    ['generated column "b"'],
  );
});

test('same-plan drops and replacements do not block the rewrite', () => {
  const baseline = model(
    [
      {
        ...table('t', {
          columns: [
            column('a', {
              generated: generated('1'),
              notNull: true,
              notNullComment: 'nn',
              comment: 'col',
            }),
            column('b', { generated: generated('a + 1') }),
          ],
          indexes: [{ name: 't_idx', unique: false, columns: ['a'] }],
        }),
      },
      table('other', { columns: [column('x')] }),
    ],
    [view('v', 'select a from t')],
  );
  const target = model([
    table('t', { columns: [column('a', { generated: generated('2') })] }),
    table('other', { columns: [column('x')] }),
  ]);
  const planned = plan(baseline, target);
  const dependents = collectGeneratedRewriteFacts(baseline, target, planned).flatMap(
    (fact) => fact.dependents,
  );
  assert.deepEqual(dependents, []);
  assert.doesNotThrow(() =>
    renderSql(planned, { baseline, targetModel: target, targetVersion: 18 }),
  );
});

test('a replaced view and a dropped-and-readded foreign key do not block the rewrite', () => {
  const baseline = model(
    [
      table('t', { columns: [column('a', { generated: generated('1') }), column('b')] }),
      table('other', {
        columns: [column('x')],
        foreignKeys: [
          {
            name: 'fk_a',
            columns: ['x'],
            referencedTable: identity('t'),
            referencedColumns: ['a'],
          },
        ],
      }),
    ],
    [view('v', 'select a from t')],
  );
  const target = model(
    [
      table('t', { columns: [column('a', { generated: generated('2') }), column('b')] }),
      table('other', {
        columns: [column('x')],
        foreignKeys: [
          {
            name: 'fk_a',
            columns: ['x'],
            referencedTable: identity('t'),
            referencedColumns: ['a'],
            onDelete: 'CASCADE',
          },
        ],
      }),
    ],
    [view('v', 'select b from t')],
  );
  const planned = plan(baseline, target);
  assert.ok(planned.steps.some((step) => step.kind === 'replace-view'));
  assert.ok(planned.steps.some((step) => step.kind === 'drop-foreign-key'));
  assert.ok(planned.steps.some((step) => step.kind === 'add-foreign-key'));
  assert.deepEqual(
    collectGeneratedRewriteFacts(baseline, target, planned).flatMap((fact) => fact.dependents),
    [],
  );
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test('create-table and add-column render the generated clause; alter-column never does', () => {
  const created = plan(
    model(),
    model([
      table('t', [
        column('a', { type: 'integer', generated: generated('1 + 1', true), notNull: true }),
        column('b', { generated: generated('1', false), collation: 'C' }),
      ]),
    ]),
  );
  const sql = renderSql(created);
  assert.match(sql, /a integer GENERATED ALWAYS AS \(1 \+ 1\) STORED NOT NULL/);
  assert.match(sql, /b text COLLATE C GENERATED ALWAYS AS \(1\) VIRTUAL/);

  const altered = plan(
    model([table('t', [column('a', { generated: generated('1') })])]),
    model([table('t', [column('a', { type: 'integer', generated: generated('2') })])]),
  );
  assert.ok(altered.steps.every((step) => step.kind !== 'alter-column'));
});

test('create-table renders sorted WITH options and an alter step renders sorted SET then RESET', () => {
  const created = plan(
    model(),
    model([{ ...table('t', [column('a')]), storageParameters: { zeta: '3', alpha: '1' } }]),
  );
  assert.match(
    renderSql(created),
    /CREATE TABLE public\.t \([\s\S]*?\) WITH \(alpha = '1', zeta = '3'\);/,
  );

  const baseline = model([
    { ...table('t', [column('a')]), storageParameters: { gone: '9', keep: '1' } },
  ]);
  const target = model([
    { ...table('t', [column('a')]), storageParameters: { keep: '2', added: '3' } },
  ]);
  const sql = render(baseline, target);
  assert.match(
    sql,
    /ALTER TABLE public\.t SET \(added = '3', keep = '2'\);\nALTER TABLE public\.t RESET \(gone\);/,
  );
  assert.doesNotMatch(sql, /RESET \(keep/);
  assert.doesNotMatch(sql, /\bSET \(gone/);
});
