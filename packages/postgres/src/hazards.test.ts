import assert from 'node:assert/strict';
import { test } from 'node:test';

import { effectiveIdentity, effectiveSequence, plan } from '@schemamill/core';
import type {
  Column,
  Hazard,
  Identity,
  IdentityInput,
  Model,
  Plan,
  Sequence,
  SequenceDataType,
  SequenceOwner,
  Step,
  Table,
  TableIdentity,
  UnsupportedFormTarget,
} from '@schemamill/core';

import {
  analyzeHazards,
  collectDeclarationFacts,
  hazardAnalyzer,
  RenderRefusalError,
  renderSql,
} from './index.ts';

/**
 * Tests for PostgreSQL hazard analysis: the definite checks pin every self-inconsistent shape
 * and its fix, the conditional checks pin the tightened bounds and where they attach, the
 * certain-cost checks pin persistence rewrites and their step attachment, and the determinism
 * and suppression tests pin that state analysis is a pure, ordered read of the models and the
 * plan.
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

/** A table with the given identity and columns. */
const table = (name: string, columns: readonly Column[] = [], schema = 'public'): Table => ({
  schema,
  name,
  columns,
  foreignKeys: [],
  uniqueConstraints: [],
  checkConstraints: [],
  indexes: [],
  policies: [],
});

/** A model of the given tables. */
const model = (...tables: Table[]): Model => ({
  tables,
  sequences: [],
  views: [],
  extensions: [],
});

/** A model of the given sequences, with no tables unless they are supplied. */
const sequenceModel = (sequences: readonly Sequence[], ...tables: Table[]): Model => ({
  tables,
  sequences,
  views: [],
  extensions: [],
});

/** A sequence named `name` with the effective values for the stated options. */
const sequence = (
  name: string,
  fields: Partial<Omit<Sequence, 'schema' | 'name'>> = {},
): Sequence => effectiveSequence({ schema: 'public', name, ...fields });

/** An effective identity descriptor for `dataType`, `GENERATED ALWAYS` unless overridden. */
const identityColumn = (
  dataType: SequenceDataType,
  fields: Partial<IdentityInput> = {},
): Identity => effectiveIdentity(dataType, { generated: 'always', ...fields });

/** The index of the first step matching `predicate`; the plan must contain it. */
const stepIndex = (planned: Plan, predicate: (step: Step) => boolean): number => {
  const index = planned.steps.findIndex(predicate);
  assert.notEqual(index, -1, 'expected the plan to carry the step');
  return index;
};

/** The hazards of `baseline` → `target` under exactly the plan the engine would run. */
const analyze = (baseline: Model, target: Model): readonly Hazard[] =>
  analyzeHazards(baseline, target, plan(baseline, target));

test('binds the HazardAnalyzer seam and reports nothing for a clean plan', () => {
  const baseline = model();
  const target = sequenceModel(
    [sequence('s')],
    table('t', [
      column('id', { type: 'bigint', notNull: true, identity: identityColumn('bigint') }),
    ]),
  );
  const planned = plan(baseline, target);

  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
  assert.deepEqual(hazardAnalyzer.analyze(baseline, target, planned), []);
});

test('the analyzer accepts an optional target version without changing today’s hazards', () => {
  const baseline = model(table('t'));
  const target = model({ ...table('t'), persistence: 'unlogged' });
  const planned = plan(baseline, target);
  const expected: readonly Hazard[] = [
    {
      kind: 'table-rewrite',
      step: 0,
      entity: { kind: 'table', table: identity('t') },
      persistence: 'unlogged',
    },
  ];

  for (const options of [undefined, { targetVersion: 13 }, { targetVersion: 18 }]) {
    const direct =
      options === undefined
        ? analyzeHazards(baseline, target, planned)
        : analyzeHazards(baseline, target, planned, options);
    assert.deepEqual(direct, expected);
    assert.deepEqual(hazardAnalyzer.analyze(baseline, target, planned, options), expected);
  }
});

test('a logged-to-unlogged flip reports a table rewrite on its alter-persistence step', () => {
  const baseline = model(table('t'));
  const target = model({ ...table('t'), persistence: 'unlogged' });
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-persistence');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-persistence'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'table-rewrite',
      step,
      entity: { kind: 'table', table: identity('t') },
      persistence: 'unlogged',
    },
  ]);
});

test('an unlogged-to-logged flip reports the rewrite with no persistence payload', () => {
  const baseline = model({ ...table('t'), persistence: 'unlogged' });
  const target = model(table('t'));
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-persistence');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-persistence'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'table-rewrite',
      step,
      entity: { kind: 'table', table: identity('t') },
    },
  ]);
});

test('two flips in one plan report both rewrites in plan order', () => {
  const baseline = model(table('a'), { ...table('b'), persistence: 'unlogged' });
  const target = model({ ...table('a'), persistence: 'unlogged' }, table('b'));
  const planned = plan(baseline, target);
  const first = stepIndex(
    planned,
    (candidate) => candidate.kind === 'alter-persistence' && candidate.table.name === 'a',
  );
  const second = stepIndex(
    planned,
    (candidate) => candidate.kind === 'alter-persistence' && candidate.table.name === 'b',
  );

  assert.ok(first < second);
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'table-rewrite',
      step: first,
      entity: { kind: 'table', table: identity('a') },
      persistence: 'unlogged',
    },
    {
      kind: 'table-rewrite',
      step: second,
      entity: { kind: 'table', table: identity('b') },
    },
  ]);
});

test('a created unlogged table reports no rewrite hazard', () => {
  const baseline = model();
  const target = model({ ...table('t'), persistence: 'unlogged' });
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['create-table'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('a dropped unlogged table reports no rewrite hazard', () => {
  const baseline = model({ ...table('t'), persistence: 'unlogged' });
  const target = model();
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['drop-table'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('an alter-persistence step on a table absent from both models still reports', () => {
  const planned: Plan = {
    steps: [
      { kind: 'alter-persistence', table: identity('ghost', 'app'), persistence: 'unlogged' },
    ],
    groups: [{ start: 0, end: 1, transactional: true }],
  };

  assert.deepEqual(analyzeHazards(model(), model(), planned), [
    {
      kind: 'table-rewrite',
      step: 0,
      entity: { kind: 'table', table: identity('ghost', 'app') },
      persistence: 'unlogged',
    },
  ]);
});

test('a mixed plan keeps sequence and table hazards in plan order', () => {
  const baseline = sequenceModel([sequence('s')], table('t'));
  const target = sequenceModel([sequence('s', { increment: '0' })], {
    ...table('t'),
    persistence: 'unlogged',
  });
  const planned = plan(baseline, target);
  const persistenceStep = stepIndex(planned, (candidate) => candidate.kind === 'alter-persistence');
  const sequenceStep = stepIndex(planned, (candidate) => candidate.kind === 'alter-sequence');

  assert.ok(persistenceStep < sequenceStep, 'the persistence flip precedes the sequence alter');
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'table-rewrite',
      step: persistenceStep,
      entity: { kind: 'table', table: identity('t') },
      persistence: 'unlogged',
    },
    {
      kind: 'increment-zero',
      step: sequenceStep,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      increment: '0',
    },
  ]);
});

test('a target-only sequence reports every definite violation in check order', () => {
  const baseline = model();
  const target = sequenceModel([
    sequence('s', {
      dataType: 'smallint',
      increment: '0',
      minValue: '-40000',
      maxValue: '-50000',
      start: '7',
      cache: '0',
    }),
  ]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'create-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'increment-zero',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      increment: '0',
    },
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'smallint',
      field: 'max',
      value: '-50000',
    },
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'smallint',
      field: 'min',
      value: '-40000',
    },
    {
      kind: 'bounds-inverted',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      minValue: '-40000',
      maxValue: '-50000',
    },
    {
      kind: 'start-out-of-bounds',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      start: '7',
      minValue: '-40000',
      maxValue: '-50000',
    },
    {
      kind: 'cache-nonpositive',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      cache: '0',
    },
  ]);
});

test('a target-only sequence reports a maximum above its data type', () => {
  const baseline = model();
  const target = sequenceModel([
    sequence('s', { dataType: 'smallint', minValue: '1', maxValue: '40000', start: '1' }),
  ]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'create-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'smallint',
      field: 'max',
      value: '40000',
    },
  ]);
});

test('a target-only sequence reports a minimum above its data type', () => {
  const baseline = model();
  const target = sequenceModel([
    sequence('s', { dataType: 'integer', minValue: '4000000000', maxValue: '100', start: '100' }),
  ]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'create-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'integer',
      field: 'min',
      value: '4000000000',
    },
    {
      kind: 'bounds-inverted',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      minValue: '4000000000',
      maxValue: '100',
    },
    {
      kind: 'start-out-of-bounds',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      start: '100',
      minValue: '4000000000',
      maxValue: '100',
    },
  ]);
});

test('a target-only sequence reports a maximum below its data type', () => {
  const baseline = model();
  const target = sequenceModel([sequence('s', { dataType: 'integer', maxValue: '-4000000000' })]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'create-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'integer',
      field: 'max',
      value: '-4000000000',
    },
    {
      kind: 'bounds-inverted',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      minValue: '1',
      maxValue: '-4000000000',
    },
    {
      kind: 'start-out-of-bounds',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      start: '1',
      minValue: '1',
      maxValue: '-4000000000',
    },
  ]);
});

test('a matched sequence reports definite violations on its alter step', () => {
  const baseline = sequenceModel([
    sequence('s', { dataType: 'smallint', minValue: '1', maxValue: '100', start: '1' }),
  ]);
  const target = sequenceModel([
    sequence('s', {
      dataType: 'smallint',
      increment: '0',
      minValue: '-40000',
      maxValue: '-50000',
      start: '7',
      cache: '0',
    }),
  ]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'increment-zero',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      increment: '0',
    },
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'smallint',
      field: 'max',
      value: '-50000',
    },
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'smallint',
      field: 'min',
      value: '-40000',
    },
    {
      kind: 'bounds-inverted',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      minValue: '-40000',
      maxValue: '-50000',
    },
    {
      kind: 'start-out-of-bounds',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      start: '7',
      minValue: '-40000',
      maxValue: '-50000',
    },
    {
      kind: 'cache-nonpositive',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      cache: '0',
    },
  ]);
});

test('an add-identity target reports every definite violation in check order', () => {
  const baseline = model();
  const target = model(
    table('t', [
      column('min_range', {
        type: 'smallint',
        notNull: true,
        identity: identityColumn('smallint', {
          minValue: '-40000',
          maxValue: '100',
          start: '-40000',
        }),
      }),
      column('max_range', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          minValue: '1',
          maxValue: '4000000000',
          start: '1',
        }),
      }),
      column('inverted', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { minValue: '5', maxValue: '5', start: '5' }),
      }),
      column('out_of_bounds', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { minValue: '1', maxValue: '100', start: '200' }),
      }),
      column('bad_increment', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          minValue: '1',
          maxValue: '100',
          start: '1',
          increment: '0',
        }),
      }),
      column('bad_cache', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          minValue: '1',
          maxValue: '100',
          start: '1',
          cache: '-1',
        }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = (name: string): number =>
    stepIndex(planned, (candidate) => candidate.kind === 'add-identity' && candidate.name === name);

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step: step('min_range'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'min_range',
      },
      dataType: 'smallint',
      field: 'min',
      value: '-40000',
    },
    {
      kind: 'bound-out-of-type-range',
      step: step('max_range'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'max_range',
      },
      dataType: 'integer',
      field: 'max',
      value: '4000000000',
    },
    {
      kind: 'bounds-inverted',
      step: step('inverted'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'inverted',
      },
      minValue: '5',
      maxValue: '5',
    },
    {
      kind: 'start-out-of-bounds',
      step: step('out_of_bounds'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'out_of_bounds',
      },
      start: '200',
      minValue: '1',
      maxValue: '100',
    },
    {
      kind: 'increment-zero',
      step: step('bad_increment'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'bad_increment',
      },
      increment: '0',
    },
    {
      kind: 'cache-nonpositive',
      step: step('bad_cache'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'bad_cache',
      },
      cache: '-1',
    },
  ]);
});

test('an alter-identity target reports every definite violation in check order', () => {
  const valid = (): Identity =>
    identityColumn('integer', { minValue: '1', maxValue: '100', start: '1' });
  const baselineColumns = [
    column('min_range', { type: 'smallint', notNull: true, identity: valid() }),
    column('max_range', { type: 'integer', notNull: true, identity: valid() }),
    column('inverted', { type: 'integer', notNull: true, identity: valid() }),
    column('out_of_bounds', { type: 'integer', notNull: true, identity: valid() }),
    column('bad_increment', { type: 'integer', notNull: true, identity: valid() }),
    column('bad_cache', { type: 'integer', notNull: true, identity: valid() }),
  ];
  const targetColumns = [
    column('min_range', {
      type: 'smallint',
      notNull: true,
      identity: identityColumn('smallint', {
        minValue: '-40000',
        maxValue: '100',
        start: '-40000',
      }),
    }),
    column('max_range', {
      type: 'integer',
      notNull: true,
      identity: identityColumn('integer', {
        minValue: '1',
        maxValue: '4000000000',
        start: '1',
      }),
    }),
    column('inverted', {
      type: 'integer',
      notNull: true,
      identity: identityColumn('integer', { minValue: '5', maxValue: '5', start: '5' }),
    }),
    column('out_of_bounds', {
      type: 'integer',
      notNull: true,
      identity: identityColumn('integer', { minValue: '1', maxValue: '100', start: '200' }),
    }),
    column('bad_increment', {
      type: 'integer',
      notNull: true,
      identity: identityColumn('integer', {
        minValue: '1',
        maxValue: '100',
        start: '1',
        increment: '0',
      }),
    }),
    column('bad_cache', {
      type: 'integer',
      notNull: true,
      identity: identityColumn('integer', {
        minValue: '1',
        maxValue: '100',
        start: '1',
        cache: '-1',
      }),
    }),
  ];
  const baseline = model(table('t', baselineColumns));
  const target = model(table('t', targetColumns));
  const planned = plan(baseline, target);
  const step = (name: string): number =>
    stepIndex(
      planned,
      (candidate) => candidate.kind === 'alter-identity' && candidate.name === name,
    );

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step: step('min_range'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'min_range',
      },
      dataType: 'smallint',
      field: 'min',
      value: '-40000',
    },
    {
      kind: 'bound-out-of-type-range',
      step: step('max_range'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'max_range',
      },
      dataType: 'integer',
      field: 'max',
      value: '4000000000',
    },
    {
      kind: 'bounds-inverted',
      step: step('inverted'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'inverted',
      },
      minValue: '5',
      maxValue: '5',
    },
    {
      kind: 'start-out-of-bounds',
      step: step('out_of_bounds'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'out_of_bounds',
      },
      start: '200',
      minValue: '1',
      maxValue: '100',
    },
    {
      kind: 'increment-zero',
      step: step('bad_increment'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'bad_increment',
      },
      increment: '0',
    },
    {
      kind: 'cache-nonpositive',
      step: step('bad_cache'),
      entity: {
        kind: 'identity-column',
        table: { schema: 'public', name: 't' },
        column: 'bad_cache',
      },
      cache: '-1',
    },
  ]);
});

test('a matched sequence reports a tightened maximum on its alter step', () => {
  const baseline = sequenceModel([sequence('s', { minValue: '1', maxValue: '100', start: '1' })]);
  const target = sequenceModel([sequence('s', { minValue: '1', maxValue: '50', start: '1' })]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      field: 'max',
      before: '100',
      after: '50',
    },
  ]);
});

test('a matched sequence attaches the tightening to its option step', () => {
  const t = table('t', [
    column('id', { type: 'bigint', notNull: true }),
    column('x', { type: 'bigint' }),
  ]);
  const owner = (columnName: string): SequenceOwner => ({
    table: identity('t'),
    column: columnName,
  });
  const baseline = sequenceModel(
    [sequence('s', { minValue: '1', maxValue: '100', start: '1', ownedBy: owner('id') })],
    t,
  );
  const target = sequenceModel(
    [sequence('s', { minValue: '1', maxValue: '50', start: '1', ownedBy: owner('x') })],
    t,
  );
  const planned = plan(baseline, target);
  const step = stepIndex(
    planned,
    (candidate) =>
      candidate.kind === 'alter-sequence' &&
      candidate.fields.some((field) => field.field === 'maxValue'),
  );

  assert.equal(planned.steps.length, 2);
  assert.equal(step, 1, 'the option alter follows the ownership alter');
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      field: 'max',
      before: '100',
      after: '50',
    },
  ]);
});

test('an ownership-only alter reports no definite hazards', () => {
  const t = table('t', [
    column('a', { type: 'bigint', notNull: true }),
    column('b', { type: 'bigint', notNull: true }),
  ]);
  const owner = (columnName: string): SequenceOwner => ({
    table: identity('t'),
    column: columnName,
  });
  const broken = (columnName: string): Sequence =>
    sequence('s', {
      increment: '0',
      minValue: '1',
      maxValue: '100',
      start: '1',
      ownedBy: owner(columnName),
    });
  const baseline = sequenceModel([broken('a')], t);
  const target = sequenceModel([broken('b')], t);
  const planned = plan(baseline, target);

  assert.deepEqual(planned.steps, [
    {
      kind: 'alter-sequence',
      sequence: { schema: 'public', name: 's' },
      fields: [
        {
          field: 'ownedBy',
          before: { table: identity('t'), column: 'a' },
          after: { table: identity('t'), column: 'b' },
        },
      ],
    },
  ]);
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('both bounds tightened report the minimum before the maximum', () => {
  const baseline = sequenceModel([sequence('s', { minValue: '1', maxValue: '100', start: '1' })]);
  const target = sequenceModel([sequence('s', { minValue: '10', maxValue: '50', start: '10' })]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      field: 'min',
      before: '1',
      after: '10',
    },
    {
      kind: 'bound-tightened',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      field: 'max',
      before: '100',
      after: '50',
    },
  ]);
});

test('an AS conversion that preserves custom bounds reports nothing', () => {
  const baseline = sequenceModel([
    sequence('s', { dataType: 'bigint', minValue: '-100', maxValue: '100', start: '-100' }),
  ]);
  const target = sequenceModel([
    sequence('s', { dataType: 'integer', minValue: '-100', maxValue: '100', start: '-100' }),
  ]);
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-sequence'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('an AS conversion that resets a default bound reports the tightening', () => {
  const baseline = sequenceModel([sequence('s', { dataType: 'bigint' })]);
  const target = sequenceModel([sequence('s', { dataType: 'integer' })]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-sequence');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-sequence'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      field: 'max',
      before: '9223372036854775807',
      after: '2147483647',
    },
  ]);
});

test('an identity narrowed bigint to integer attaches the tightening to alter-column', () => {
  const baseline = model(
    table('t', [
      column('id', { type: 'bigint', notNull: true, identity: identityColumn('bigint') }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', { type: 'integer', notNull: true, identity: identityColumn('integer') }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-column');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      field: 'max',
      before: '9223372036854775807',
      after: '2147483647',
    },
  ]);
});

test('a conversion tightening attaches to alter-column beside an option alter', () => {
  const baseline = model(
    table('t', [
      column('id', { type: 'bigint', notNull: true, identity: identityColumn('bigint') }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { cache: '10' }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const typeStep = stepIndex(
    planned,
    (candidate) =>
      candidate.kind === 'alter-column' && candidate.fields.some((field) => field.field === 'type'),
  );
  const identityStep = stepIndex(planned, (candidate) => candidate.kind === 'alter-identity');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column', 'alter-identity'],
  );
  assert.deepEqual(planned.steps[identityStep], {
    kind: 'alter-identity',
    table: identity('t'),
    name: 'id',
    fields: [{ field: 'cache', before: '1', after: '10' }],
  });
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step: typeStep,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      field: 'max',
      before: '9223372036854775807',
      after: '2147483647',
    },
  ]);
});

test('an identity restating a converted bound keeps the tightening on alter-identity', () => {
  const baseline = model(
    table('t', [
      column('id', { type: 'bigint', notNull: true, identity: identityColumn('bigint') }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { maxValue: '1000', cache: '10' }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const identityStep = stepIndex(planned, (candidate) => candidate.kind === 'alter-identity');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column', 'alter-identity'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-tightened',
      step: identityStep,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      field: 'max',
      before: '9223372036854775807',
      after: '1000',
    },
  ]);
});

test('a converted custom bound outside the new type range reports it on alter-column', () => {
  const baseline = model(
    table('t', [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { minValue: '-4000000000', start: '-4000000000' }),
      }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { minValue: '-4000000000', start: '-4000000000' }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-column');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      dataType: 'integer',
      field: 'min',
      value: '-4000000000',
    },
  ]);
});

test('a converted out-of-range bound attaches to the type step before an option alter', () => {
  const baseline = model(
    table('t', [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { minValue: '-4000000000', start: '-4000000000' }),
      }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          minValue: '-4000000000',
          start: '-4000000000',
          cache: '10',
        }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const typeStep = stepIndex(
    planned,
    (candidate) =>
      candidate.kind === 'alter-column' && candidate.fields.some((field) => field.field === 'type'),
  );
  const identityStep = stepIndex(planned, (candidate) => candidate.kind === 'alter-identity');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column', 'alter-identity'],
  );
  assert.deepEqual(planned.steps[identityStep], {
    kind: 'alter-identity',
    table: identity('t'),
    name: 'id',
    fields: [{ field: 'cache', before: '1', after: '10' }],
  });
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step: typeStep,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      dataType: 'integer',
      field: 'min',
      value: '-4000000000',
    },
  ]);
});

test('a bound the option alter introduces stays on the alter-identity step', () => {
  const baseline = model(
    table('t', [
      column('id', {
        type: 'bigint',
        notNull: true,
        identity: identityColumn('bigint', { minValue: '-40000', start: '-40000' }),
      }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { minValue: '-4000000000', cache: '10' }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const identityStep = stepIndex(planned, (candidate) => candidate.kind === 'alter-identity');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column', 'alter-identity'],
  );
  assert.deepEqual(planned.steps[identityStep], {
    kind: 'alter-identity',
    table: identity('t'),
    name: 'id',
    fields: [
      { field: 'minValue', before: '-40000', after: '-4000000000' },
      { field: 'start', before: '-40000', after: '-4000000000' },
      { field: 'cache', before: '1', after: '10' },
    ],
  });
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step: identityStep,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      dataType: 'integer',
      field: 'min',
      value: '-4000000000',
    },
  ]);
});

test('a converted in-range custom bound reports nothing', () => {
  const identityOf = (dataType: SequenceDataType): Identity =>
    identityColumn(dataType, { minValue: '-40000', maxValue: '40000', start: '-40000' });
  const baseline = model(
    table('t', [column('id', { type: 'bigint', notNull: true, identity: identityOf('bigint') })]),
  );
  const target = model(
    table('t', [column('id', { type: 'integer', notNull: true, identity: identityOf('integer') })]),
  );
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('a converted non-integer identity skips the definite checks', () => {
  const identity = (): Identity =>
    identityColumn('integer', { minValue: '5', maxValue: '5', start: '5' });
  const baseline = model(
    table('t', [column('id', { type: 'text', notNull: true, identity: identity() })]),
  );
  const target = model(
    table('t', [column('id', { type: 'varchar(10)', notNull: true, identity: identity() })]),
  );
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['alter-column'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('a recreated identity reports a definite hazard on its add step', () => {
  const baseline = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          sequenceName: identity('t_id_seq'),
          minValue: '1',
          maxValue: '100',
          start: '1',
        }),
      }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          sequenceName: identity('t_id_seq_2'),
          minValue: '1',
          maxValue: '100',
          start: '1',
          increment: '0',
        }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'add-identity');

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['drop-identity', 'add-identity'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'increment-zero',
      step,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      increment: '0',
    },
  ]);
});

test('a recreated identity reports no tightened bound', () => {
  const baseline = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          sequenceName: identity('t_id_seq'),
          minValue: '1',
          maxValue: '100',
          start: '1',
        }),
      }),
    ]),
  );
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: false,
        identity: identityColumn('integer', {
          sequenceName: identity('t_id_seq_2'),
          minValue: '10',
          maxValue: '50',
          start: '10',
        }),
      }),
    ]),
  );
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['drop-identity', 'alter-column', 'add-identity'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('an identity column reports its table and column, never its sequence name', () => {
  const baseline = model();
  const target = model(
    table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', {
          sequenceName: identity('t_id_seq'),
          minValue: '1',
          maxValue: '100',
          start: '1',
          cache: '0',
        }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'add-identity');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'cache-nonpositive',
      step,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      cache: '0',
    },
  ]);
});

test('a definite violation suppresses the entity\u2019s tightened bounds', () => {
  const baseline = sequenceModel([sequence('s', { minValue: '1', maxValue: '1000', start: '1' })]);
  const target = sequenceModel([sequence('s', { minValue: '10', maxValue: '5', start: '7' })]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'alter-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bounds-inverted',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      minValue: '10',
      maxValue: '5',
    },
    {
      kind: 'start-out-of-bounds',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      start: '7',
      minValue: '10',
      maxValue: '5',
    },
  ]);
});

test('a start equal to either bound is inside the range', () => {
  const baseline = model();
  const target = sequenceModel([
    sequence('at_max', { minValue: '1', maxValue: '10', start: '10' }),
    sequence('at_min', { minValue: '1', maxValue: '10', start: '1' }),
  ]);

  assert.deepEqual(analyze(baseline, target), []);
});

test('equality, widening, and an increment sign flip report nothing', () => {
  const equal = sequenceModel([
    sequence('s', { increment: '-2', minValue: '-100', maxValue: '-1', start: '-1' }),
  ]);
  const equalPlan = plan(equal, equal);

  assert.equal(equalPlan.steps.length, 0);
  assert.deepEqual(analyzeHazards(equal, equal, equalPlan), []);

  const narrow = sequenceModel([sequence('s', { dataType: 'integer' })]);
  const wide = sequenceModel([sequence('s', { dataType: 'bigint' })]);
  assert.deepEqual(analyze(narrow, wide), []);

  const ascending = sequenceModel([sequence('s', { minValue: '1', maxValue: '100', start: '1' })]);
  const descending = sequenceModel([
    sequence('s', { increment: '-1', minValue: '1', maxValue: '100', start: '1' }),
  ]);
  assert.deepEqual(analyze(ascending, descending), []);
});

test('a target-only entity reports its definite hazards only', () => {
  const baseline = model();
  const target = sequenceModel([
    sequence('s', { dataType: 'smallint', minValue: '-40000', maxValue: '100', start: '-40000' }),
  ]);
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'create-sequence');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 's' } },
      dataType: 'smallint',
      field: 'min',
      value: '-40000',
    },
  ]);
});

test('two target-only sequences with the same kind report their own entities', () => {
  const baseline = model();
  const target = sequenceModel([sequence('a', { cache: '0' }), sequence('b', { cache: '0' })]);
  const planned = plan(baseline, target);
  const step = (name: string): number =>
    stepIndex(
      planned,
      (candidate) => candidate.kind === 'create-sequence' && candidate.sequence.name === name,
    );

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'cache-nonpositive',
      step: step('a'),
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 'a' } },
      cache: '0',
    },
    {
      kind: 'cache-nonpositive',
      step: step('b'),
      entity: { kind: 'sequence', sequence: { schema: 'public', name: 'b' } },
      cache: '0',
    },
  ]);
});

test('a baseline-only entity reports nothing', () => {
  const baseline = sequenceModel([
    sequence('s', { increment: '0', minValue: '1', maxValue: '100', start: '1' }),
  ]);
  const target = model();
  const planned = plan(baseline, target);

  assert.deepEqual(
    planned.steps.map((entry) => entry.kind),
    ['drop-sequence'],
  );
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('an entity the plan carries no step for reports nothing', () => {
  const broken = sequence('s', { increment: '0', minValue: '1', maxValue: '100', start: '1' });
  const baseline = sequenceModel([broken]);
  const target = sequenceModel([broken]);
  const planned = plan(baseline, target);

  assert.equal(planned.steps.length, 0);
  assert.deepEqual(analyzeHazards(baseline, target, planned), []);
});

test('a non-integer identity column skips only the type-range check', () => {
  const baseline = model();
  const target = model(
    table('t', [
      column('id', {
        type: 'numeric',
        notNull: true,
        identity: identityColumn('integer', { minValue: '5', maxValue: '5', start: '5' }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'add-identity');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bounds-inverted',
      step,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      minValue: '5',
      maxValue: '5',
    },
  ]);
});

test('an identity type-range hazard reports the canonical integer type', () => {
  const baseline = model();
  const target = model(
    table('t', [
      column('id', {
        type: 'int',
        notNull: true,
        identity: identityColumn('integer', { minValue: '1', maxValue: '4000000000', start: '1' }),
      }),
    ]),
  );
  const planned = plan(baseline, target);
  const step = stepIndex(planned, (candidate) => candidate.kind === 'add-identity');

  assert.deepEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'bound-out-of-type-range',
      step,
      entity: { kind: 'identity-column', table: { schema: 'public', name: 't' }, column: 'id' },
      dataType: 'integer',
      field: 'max',
      value: '4000000000',
    },
  ]);
});

test('model array order never affects the hazards', () => {
  const scene = (reversed: boolean): { baseline: Model; target: Model } => {
    const order = <T>(values: readonly T[]): T[] =>
      reversed ? [...values].reverse() : [...values];
    const baselineTable = table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { minValue: '1', maxValue: '100', start: '1' }),
      }),
    ]);
    const targetTable = table('t', [
      column('id', {
        type: 'integer',
        notNull: true,
        identity: identityColumn('integer', { minValue: '10', maxValue: '100', start: '10' }),
      }),
    ]);

    return {
      baseline: {
        tables: order([baselineTable]),
        sequences: order([
          sequence('tight', { minValue: '1', maxValue: '100', start: '1' }),
          sequence('bad', { cache: '0' }),
        ]),
        views: [],
        extensions: [],
      },
      target: {
        tables: order([targetTable]),
        sequences: order([
          sequence('tight', { minValue: '5', maxValue: '50', start: '5' }),
          sequence('bad', { cache: '0' }),
        ]),
        views: [],
        extensions: [],
      },
    };
  };

  const first = scene(false);
  const second = scene(true);
  const firstHazards = analyze(first.baseline, first.target);
  const secondHazards = analyze(second.baseline, second.target);

  assert.notEqual(firstHazards.length, 0);
  assert.deepEqual(firstHazards, secondHazards);
});

// --- Render refusal surfacing -------------------------------------------------------------------

/** A plan of hand-written steps, so refusal collisions need no target-model round trip. */
const planOf = (...steps: readonly Step[]): Plan => ({
  steps,
  groups: steps.length === 0 ? [] : [{ start: 0, end: steps.length, transactional: true }],
});

/** A named standalone index create on `public.t`. */
const createIndex = (name: string, column: string): Step => ({
  kind: 'create-index',
  owner: { kind: 'table', table: identity('t') },
  index: { name, unique: false, columns: [column] },
});

/** A named standalone index drop on `public.t`. */
const dropIndex = (name: string): Step => ({
  kind: 'drop-index',
  owner: { kind: 'table', table: identity('t') },
  index: { name, unique: false, columns: ['a'] },
});

/** A named unique-constraint add on `public.t`. */
const addUnique = (name: string, column: string): Step => ({
  kind: 'add-unique-constraint',
  table: identity('t'),
  uniqueConstraint: { name, columns: [column] },
});

test('colliding index claims report a schema-scoped render-refusal hazard at the later step', () => {
  const planned = planOf(createIndex('shared_idx', 'a'), createIndex('shared_idx', 'b'));

  assert.deepEqual(analyzeHazards(model(), model(), planned), [
    {
      kind: 'render-refusal',
      step: 1,
      entity: {
        kind: 'name-collision',
        scope: 'index',
        schema: 'public',
        names: ['shared_idx', 'shared_idx'],
      },
    },
  ]);
});

test('colliding constraint claims report a table-scoped render-refusal hazard at the later step', () => {
  const planned = planOf(addUnique('t_a_key', 'a'), addUnique('t_a_key', 'b'));

  // A unique constraint also claims its backing index in the schema-wide namespace, so the
  // pair collides twice: once as table-scoped constraints, once as schema-wide indexes.
  assert.deepEqual(analyzeHazards(model(), model(), planned), [
    {
      kind: 'render-refusal',
      step: 1,
      entity: {
        kind: 'name-collision',
        scope: 'constraint',
        schema: 'public',
        table: 't',
        names: ['t_a_key', 't_a_key'],
      },
    },
    {
      kind: 'render-refusal',
      step: 1,
      entity: {
        kind: 'name-collision',
        scope: 'index',
        schema: 'public',
        names: ['t_a_key', 't_a_key'],
      },
    },
  ]);
});

test('a create that collides with a baseline-materialized name reports a refusal hazard', () => {
  const baseline = model({
    ...table('t', [column('a')]),
    indexes: [{ name: 't_a_idx', unique: false, columns: ['a'] }],
  });

  assert.deepEqual(analyzeHazards(baseline, model(), planOf(createIndex('t_a_idx', 'b'))), [
    {
      kind: 'render-refusal',
      step: 0,
      entity: {
        kind: 'name-collision',
        scope: 'index',
        schema: 'public',
        names: ['t_a_idx', 't_a_idx'],
      },
    },
  ]);
});

test('a drop then create of one name reports no render-refusal hazard', () => {
  const baseline = model({
    ...table('t', [column('a')]),
    indexes: [{ name: 't_a_idx', unique: false, columns: ['a'] }],
  });
  const steps = planOf(dropIndex('t_a_idx'), createIndex('t_a_idx', 'a'));

  assert.deepEqual(analyzeHazards(model(), model(), steps), []);
  assert.deepEqual(analyzeHazards(baseline, model(), steps), []);
});

test('an unnamed not-null collision reports a hazard only with a declaring target version', () => {
  const addNotNull = (): Step => ({ kind: 'add-not-null', table: identity('t'), column: 'c' });
  const planned = planOf(addNotNull(), addNotNull());
  const expected: readonly Hazard[] = [
    {
      kind: 'render-refusal',
      step: 1,
      entity: {
        kind: 'name-collision',
        scope: 'constraint',
        schema: 'public',
        table: 't',
        names: ['t_c_not_null', 't_c_not_null'],
      },
    },
  ];

  assert.deepEqual(analyzeHazards(model(), model(), planned), [], 'no version: no claim');
  assert.deepEqual(analyzeHazards(model(), model(), planned, { targetVersion: 13 }), []);
  assert.deepEqual(analyzeHazards(model(), model(), planned, { targetVersion: 18 }), expected);
});

test('a refusal hazard names both as-written claims that clip to one stored name', () => {
  const first = `${'x'.repeat(63)}first`;
  const second = `${'x'.repeat(63)}second`;
  const planned = planOf(createIndex(first, 'a'), createIndex(second, 'b'));

  assert.deepEqual(analyzeHazards(model(), model(), planned), [
    {
      kind: 'render-refusal',
      step: 1,
      entity: {
        kind: 'name-collision',
        scope: 'index',
        schema: 'public',
        names: [first, second],
      },
    },
  ]);
});

// --- Declaration refusals surfaced as hazards ---------------------------------------------------

/** The refusal entity a step-backed declaration below its floor produces. */
const declarationEntity = (
  declaration:
    | 'named-not-null'
    | 'named-not-null-drop'
    | 'not-null-comment'
    | 'not-enforced'
    | 'explicit-compression',
  targetVersion: number,
  floor: number,
) => ({
  kind: 'unsupported-declaration' as const,
  schema: 'public',
  table: 't',
  declaration,
  targetVersion,
  floor,
});

test('each step-backed declaration below its floor reports an unsupported-declaration hazard', () => {
  const cases: readonly [Step, ReturnType<typeof declarationEntity>['declaration'], number][] = [
    [
      { kind: 'add-not-null', table: identity('t'), column: 'c', name: 't_c_nn' },
      'named-not-null',
      18,
    ],
    [
      { kind: 'drop-not-null', table: identity('t'), column: 'c', name: 't_c_nn' },
      'named-not-null-drop',
      18,
    ],
    [
      {
        kind: 'comment',
        target: {
          kind: 'not-null',
          table: identity('t'),
          column: column('c', { notNull: true, notNullName: 't_c_nn' }),
        },
        text: 'a note',
      },
      'not-null-comment',
      18,
    ],
    [
      {
        kind: 'add-check-constraint',
        table: identity('t'),
        checkConstraint: { name: 'ck_c', expression: 'c > 0', enforcement: 'not-enforced' },
      },
      'not-enforced',
      18,
    ],
    [
      {
        kind: 'add-foreign-key',
        table: identity('t'),
        foreignKey: {
          name: 'fk_c',
          columns: ['c'],
          referencedTable: identity('other'),
          referencedColumns: ['id'],
          enforcement: 'not-enforced',
        },
      },
      'not-enforced',
      18,
    ],
    [
      { kind: 'add-column', table: identity('t'), column: column('c', { compression: 'lz4' }) },
      'explicit-compression',
      14,
    ],
  ];

  for (const [step, declaration, floor] of cases) {
    const planned = planOf(step);
    const below = floor - 1;
    const expected: readonly Hazard[] = [
      {
        kind: 'render-refusal',
        step: 0,
        entity: declarationEntity(declaration, below, floor),
      },
    ];

    assert.deepEqual(
      analyzeHazards(model(), model(), planned, { targetVersion: below }),
      expected,
      `${declaration} below its floor`,
    );
    assert.deepEqual(
      analyzeHazards(model(), model(), planned, { targetVersion: floor }),
      [],
      `${declaration} at its floor`,
    );
    assert.throws(
      () => renderSql(planned, { targetVersion: below }),
      RenderRefusalError,
      `${declaration} below its floor refuses to render`,
    );
  }
});

test('a merged type and compression step reports one compression fact and one hazard', () => {
  const baseline = model(table('t', [column('c', { type: 'text', compression: 'lz4' })]));
  const target = model(table('t', [column('c', { type: 'bigint', compression: 'pglz' })]));
  const merged = planOf({
    kind: 'alter-column',
    table: identity('t'),
    name: 'c',
    fields: [
      { field: 'type', before: 'text', after: 'bigint' },
      { field: 'compression', before: 'lz4', after: 'pglz' },
    ],
    attributes: { type: 'bigint', compression: 'pglz' },
  });

  // The merged TYPE statement emits exactly one SET COMPRESSION, so the carrier stands for the
  // compression field and must not be collected twice: one model fact plus one step fact.
  assert.deepEqual(
    collectDeclarationFacts(merged, { targetModel: target }).map((fact) => [
      fact.form,
      fact.origin,
      fact.step,
      fact.form === 'explicit-compression' ? fact.method : undefined,
    ]),
    [
      ['explicit-compression', 'model', -1, 'pglz'],
      ['explicit-compression', 'step', 0, 'pglz'],
    ],
  );
  assert.deepEqual(analyzeHazards(baseline, target, merged, { targetVersion: 13 }), [
    {
      kind: 'render-refusal',
      step: 0,
      entity: declarationEntity('explicit-compression', 13, 14),
    },
  ]);

  // A standalone compression field still states its own declaration and reports once.
  const standalone = planOf({
    kind: 'alter-column',
    table: identity('t'),
    name: 'c',
    fields: [{ field: 'compression', before: 'pglz', after: 'lz4' }],
  });
  assert.deepEqual(
    collectDeclarationFacts(standalone, { targetModel: model() }).map((fact) => [
      fact.form,
      fact.origin,
      fact.step,
      fact.form === 'explicit-compression' ? fact.method : undefined,
    ]),
    [['explicit-compression', 'step', 0, 'lz4']],
  );
  assert.deepEqual(analyzeHazards(baseline, target, standalone, { targetVersion: 13 }), [
    {
      kind: 'render-refusal',
      step: 0,
      entity: declarationEntity('explicit-compression', 13, 14),
    },
  ]);
});

test('a model-only declaration refuses to render but reports no hazard and no step sentinel', () => {
  const baseline = model(table('keep', [column('c', { notNull: true, notNullName: 'keep_c_nn' })]));
  const target = model(table('keep', [column('c', { notNull: true, notNullName: 'keep_c_nn' })]));
  const planned = plan(baseline, target);

  assert.equal(planned.steps.length, 0, 'the untouched declaration yields a zero-step plan');
  assert.deepEqual(analyzeHazards(baseline, target, planned, { targetVersion: 13 }), []);
  assert.throws(
    () => renderSql(planned, { targetVersion: 13, targetModel: target }),
    /named NOT NULL on public.keep column c needs PostgreSQL 18 or newer/u,
    'the same declaration still refuses in the render path',
  );
});

test('declaration hazards stay in step order beside name-collision hazards', () => {
  const planned = planOf(
    { kind: 'add-column', table: identity('t'), column: column('c', { compression: 'lz4' }) },
    createIndex('shared_idx', 'a'),
    createIndex('shared_idx', 'b'),
  );

  assert.deepEqual(analyzeHazards(model(), model(), planned, { targetVersion: 13 }), [
    {
      kind: 'render-refusal',
      step: 0,
      entity: declarationEntity('explicit-compression', 13, 14),
    },
    {
      kind: 'render-refusal',
      step: 2,
      entity: {
        kind: 'name-collision',
        scope: 'index',
        schema: 'public',
        names: ['shared_idx', 'shared_idx'],
      },
    },
  ]);
});

test('a refused form reports a render-refusal hazard on its refusal step', () => {
  const marker = {
    form: 'like' as const,
    detail: 'LIKE is not modeled',
    position: { offset: 2, line: 1, column: 3 },
  };
  const unchanged = { ...table('t'), unsupportedForms: [marker] };
  const baseline = model(unchanged);
  const target = model({ ...table('t'), unsupportedForms: [marker] });
  const planned = plan(baseline, target);
  assert.deepStrictEqual(planned.steps, [
    { kind: 'refuse-unsupported-form', identity: identity('t'), ...marker },
  ]);
  assert.deepStrictEqual(analyzeHazards(baseline, target, planned), [
    {
      kind: 'render-refusal',
      step: 0,
      entity: { kind: 'refused-form', table: identity('t'), ...marker },
    },
  ]);
});

test('a refused form on a programmable object reports its own hazard identity key', () => {
  const marker = {
    form: 'sql_body',
    detail: 'SQL-standard body is not modeled',
    position: { offset: 4, line: 1, column: 5 },
  };
  const targets: UnsupportedFormTarget[] = [
    { kind: 'routine', routine: { schema: 'public', name: 'calculate' } },
    { kind: 'trigger', trigger: { table: identity('t'), name: 'audit' } },
    { kind: 'rule', rule: { table: identity('t'), name: 'rewrite' } },
  ];
  const steps: Step[] = targets.map((identity) => ({
    kind: 'refuse-unsupported-form',
    identity,
    ...marker,
  }));
  const planned: Plan = {
    steps,
    groups: [{ start: 0, end: steps.length, transactional: true }],
  };
  assert.deepStrictEqual(analyzeHazards(model(), model(), planned), [
    {
      kind: 'render-refusal',
      step: 0,
      entity: {
        kind: 'refused-form',
        routine: { schema: 'public', name: 'calculate' },
        ...marker,
      },
    },
    {
      kind: 'render-refusal',
      step: 1,
      entity: { kind: 'refused-form', trigger: { table: identity('t'), name: 'audit' }, ...marker },
    },
    {
      kind: 'render-refusal',
      step: 2,
      entity: { kind: 'refused-form', rule: { table: identity('t'), name: 'rewrite' }, ...marker },
    },
  ]);
});

test('a non-plain detach reports a render-refusal hazard with its mode', () => {
  const attached = {
    ...table('child'),
    partitionOf: { parent: identity('parent'), bound: { kind: 'default' as const } },
  };
  const baseline = model(attached);
  for (const mode of ['concurrently', 'finalize'] as const) {
    const target = model({
      ...table('child'),
      partitionDetach: { parent: identity('parent'), mode },
    });
    const planned = plan(baseline, target);
    assert.deepStrictEqual(analyzeHazards(baseline, target, planned), [
      {
        kind: 'render-refusal',
        step: 0,
        entity: { kind: 'partition-detach', table: identity('child'), mode },
      },
    ]);
  }

  const plain = plan(baseline, model(table('child')));
  assert.deepStrictEqual(analyzeHazards(baseline, model(table('child')), plain), []);
});
