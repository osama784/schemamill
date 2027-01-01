import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diff, plan } from '@schemamill/core';
import type { Diagnostic, Index, Model, TableIdentity } from '@schemamill/core';

import * as catalogModule from './catalog.ts';
import {
  canonicalizeConstraintNames,
  canonicalizeIndexNames,
  mapCatalog,
  runPsqlWith,
} from './catalog.ts';
import { importDump } from './import.ts';
import { RenderRefusalError, renderSql } from './render.ts';

/**
 * Tests for the live-catalog payload mapper: literal payload fixtures in the dump-importer
 * suite's style, pinning the model the read produces and the exact diagnostics it reports.
 * Transport behavior (the `psql` spawn, JSON parsing, exit handling) is exercised by the gated
 * live suite; here the payload contract is the subject: canonical order out of shuffled rows,
 * conventional-name stripping for primary keys and indexes, the index envelope's skip grammar,
 * invalid and tablespace index handling, every deferred-state diagnostic, the default and
 * explicit-attribute canonicalization rules, and the throws for malformed, orphan, and
 * duplicate payloads.
 */

/** A `tables` row: an ordinary permanent table unless overridden. */
const table = (schema: string, name: string, rest: Record<string, unknown> = {}) => ({
  schema,
  name,
  relkind: 'r',
  relispartition: false,
  relpersistence: 'p',
  relrowsecurity: false,
  relforcerowsecurity: false,
  comment: null,
  ...rest,
});

/** A `columns` row: a nullable `text` column without deferred state unless overridden. */
const column = (
  schema: string,
  tableName: string,
  attnum: number,
  name: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  attnum,
  name,
  type: 'text',
  attnotnull: false,
  attidentity: '',
  attgenerated: '',
  atthasdef: false,
  default: null,
  attcollation: 0,
  typcollation: 0,
  collation: null,
  attstorage: 'x',
  typstorage: 'x',
  attcompression: '',
  attstattarget: -1,
  comment: null,
  ...rest,
});

/**
 * A `primaryKeys` row: not deferrable, not temporal, and backed by the conventionally named
 * index unless overridden.
 */
const key = (
  schema: string,
  tableName: string,
  conname: string,
  ordinal: number,
  attname: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  conname,
  ordinal,
  attname,
  deferrable: false,
  deferred: false,
  period: false,
  comment: null,
  backingIndexName: conname,
  backingIndexComment: null,
  ...rest,
});

/** A uniform `constraints` row: every key present, null unless the kind or test states it. */
const constraint = (
  schema: string,
  tableName: string,
  conname: string,
  kind: 'unique' | 'check' | 'foreign-key' | 'exclusion',
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  conname,
  kind,
  columns: null,
  expression: null,
  referencedSchema: null,
  referencedTable: null,
  referencedColumns: null,
  onUpdate: null,
  onDelete: null,
  matchType: null,
  deleteSetColumnList: null,
  deferrable: null,
  deferred: null,
  validated: null,
  enforced: null,
  noInherit: null,
  definition: null,
  nullsNotDistinct: null,
  including: null,
  period: null,
  comment: null,
  backingIndexName: kind === 'unique' ? conname : null,
  backingIndexComment: null,
  ...rest,
});

/** A `unique` constraint row with the kind's required fields and default attributes. */
const uniqueConstraint = (
  schema: string,
  tableName: string,
  conname: string,
  columns: readonly string[],
  rest: Record<string, unknown> = {},
) =>
  constraint(schema, tableName, conname, 'unique', {
    columns,
    deferrable: false,
    deferred: false,
    validated: true,
    nullsNotDistinct: false,
    including: false,
    period: false,
    ...rest,
  });

/** A `check` constraint row with the kind's required fields and default attributes. */
const checkConstraint = (
  schema: string,
  tableName: string,
  conname: string,
  expression: string,
  rest: Record<string, unknown> = {},
) =>
  constraint(schema, tableName, conname, 'check', {
    expression,
    validated: true,
    enforced: true,
    noInherit: false,
    deferrable: false,
    deferred: false,
    ...rest,
  });

/** A `foreign-key` constraint row with the kind's required fields and default attributes. */
const foreignKey = (
  schema: string,
  tableName: string,
  conname: string,
  columns: readonly string[],
  referencedSchema: string,
  referencedTable: string,
  referencedColumns: readonly string[],
  rest: Record<string, unknown> = {},
) =>
  constraint(schema, tableName, conname, 'foreign-key', {
    columns,
    referencedSchema,
    referencedTable,
    referencedColumns,
    onUpdate: 'a',
    onDelete: 'a',
    matchType: 's',
    deleteSetColumnList: false,
    deferrable: false,
    deferred: false,
    validated: true,
    enforced: true,
    period: false,
    ...rest,
  });

/** An `exclusion` constraint row with the server-deparsed definition its kind requires. */
const exclusionConstraint = (
  schema: string,
  tableName: string,
  conname: string,
  rest: Record<string, unknown> = {},
) =>
  constraint(schema, tableName, conname, 'exclusion', {
    definition: 'EXCLUDE USING gist (a WITH =)',
    deferrable: false,
    deferred: false,
    backingIndexName: conname,
    ...rest,
  });

/** A `notNullConstraints` row: validated, inheriting, conventionally named, and uncommented unless overridden. */
const notNull = (
  schema: string,
  tableName: string,
  columnName: string,
  conname: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  columnName,
  conname,
  validated: true,
  noInherit: false,
  comment: null,
  ...rest,
});

/** An `indexes` row: a valid, ready, default-tablespace index unless overridden. */
const index = (
  schema: string,
  tableName: string,
  indexName: string,
  definition: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  indexName,
  definition,
  valid: true,
  ready: true,
  tablespace: null,
  comment: null,
  ...rest,
});

/** The `pg_get_indexdef` form of a plain btree index on `columns`. */
const definition = (
  schema: string,
  tableName: string,
  indexName: string,
  columns: string,
  unique = false,
) =>
  `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${indexName} ON ${schema}.${tableName} USING btree (${columns})`;

/**
 * A `sequences` row: a standalone permanent ascending bigint sequence unless overridden. The
 * numeric fields are the payload's exact decimal strings, never JSON numbers.
 */
const sequence = (schema: string, name: string, rest: Record<string, unknown> = {}) => ({
  schema,
  name,
  dataType: 'bigint',
  start: '1',
  increment: '1',
  minValue: '1',
  maxValue: '9223372036854775807',
  cache: '1',
  cycle: false,
  persistence: 'p',
  ownerKind: null,
  ownerSchema: null,
  ownerTable: null,
  ownerColumn: null,
  comment: null,
  ...rest,
});

/**
 * A `views` row: a plain, permanent public view named `v` with no check option or comment
 * unless overridden.
 */
const viewRow = (schema = 'public', name = 'v', rest: Record<string, unknown> = {}) => ({
  schema,
  name,
  materialized: false,
  definition: 'SELECT 1 AS one',
  checkOption: null,
  comment: null,
  ...rest,
});

/**
 * An `extensions` row: an installed extension above the built-in OID boundary, with no comment
 * unless overridden. The OID is the payload's exact decimal string, never a JSON number.
 */
const extensionRow = (
  name: string,
  schema: string,
  oid: number,
  rest: Record<string, unknown> = {},
) => ({
  oid: String(oid),
  name,
  schema,
  comment: null,
  ...rest,
});

/** The sections of a payload, with the empty array default for sections a test does not use. */
const payload = (sections: {
  readonly tables?: readonly unknown[];
  readonly columns?: readonly unknown[];
  readonly primaryKeys?: readonly unknown[];
  readonly indexes?: readonly unknown[];
  readonly constraints?: readonly unknown[];
  readonly notNullConstraints?: readonly unknown[];
  readonly sequences?: readonly unknown[];
  readonly views?: readonly unknown[];
  readonly extensions?: readonly unknown[];
  readonly routines?: readonly unknown[];
  readonly triggers?: readonly unknown[];
  readonly rules?: readonly unknown[];
  readonly policies?: readonly unknown[];
}) => ({
  tables: [],
  columns: [],
  primaryKeys: [],
  indexes: [],
  constraints: [],
  notNullConstraints: [],
  sequences: [],
  views: [],
  extensions: [],
  routines: [],
  triggers: [],
  rules: [],
  policies: [],
  detected_major: 16,
  ...sections,
});

/** The row with its `comment` field removed: the pre-#192 payload shape. */
const withoutComment = (row: Record<string, unknown>): Record<string, unknown> => {
  const copy = { ...row };
  delete copy.comment;
  return copy;
};

/**
 * A `routines` row: a function with the canonical definition, the default ACL, and no comment
 * unless overridden. The ACL is the exploded `proacl`, one entry per grantee privilege.
 */
const routineRow = (
  schema: string,
  name: string,
  definition: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  name,
  prokind: 'f',
  definition,
  owner: 'postgres',
  aclIsNull: true,
  privileges: [],
  comment: null,
  ...rest,
});

/** A `triggers` row: an ordinary-table target with no comment unless overridden. */
const triggerRow = (
  schema: string,
  tableName: string,
  name: string,
  definition: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  name,
  targetKind: 'r',
  targetIsPartition: false,
  definition,
  comment: null,
  ...rest,
});

/** A `rules` row: an ordinary-table target with no comment unless overridden. */
const ruleRow = (
  schema: string,
  tableName: string,
  name: string,
  definition: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  name,
  targetKind: 'r',
  targetIsPartition: false,
  definition,
  comment: null,
  ...rest,
});

/**
 * A `policies` row: a permissive `FOR ALL` policy for `PUBLIC` with no clauses unless overridden.
 */
const policyRow = (
  schema: string,
  tableName: string,
  policyName: string,
  rest: Record<string, unknown> = {},
) => ({
  schema,
  tableName,
  policyName,
  command: '*',
  permissive: true,
  roles: ['PUBLIC'],
  using: null,
  withCheck: null,
  ...rest,
});

test('maps a shuffled payload into the canonical model, order-significant', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'users'), table('app', 'events'), table('public', 'accounts')],
      columns: [
        column('public', 'users', 3, 'note'),
        column('public', 'accounts', 2, 'tenant'),
        column('app', 'events', 2, 'b'),
        column('public', 'users', 1, 'id', { type: 'uuid', attnotnull: true }),
        column('app', 'events', 1, 'a', { type: 'integer' }),
        column('public', 'accounts', 1, 'account_id', { type: 'uuid', attnotnull: true }),
        column('app', 'events', 3, 'c'),
        column('public', 'users', 2, 'email', { type: 'character varying(255)' }),
      ],
      primaryKeys: [
        key('app', 'events', 'events_pkey', 2, 'a'),
        key('public', 'users', 'users_pkey', 1, 'id'),
        key('app', 'events', 'events_pkey', 1, 'c'),
        key('public', 'accounts', 'accounts_pkey', 1, 'account_id'),
      ],
      indexes: [
        index(
          'public',
          'users',
          'users_custom_idx',
          definition('public', 'users', 'users_custom_idx', 'note'),
        ),
        index('app', 'events', 'events_a_idx', definition('app', 'events', 'events_a_idx', 'a')),
        index(
          'public',
          'accounts',
          'accounts_tenant_idx',
          definition('public', 'accounts', 'accounts_tenant_idx', 'tenant', true),
        ),
        index(
          'public',
          'users',
          'users_email_idx',
          definition('public', 'users', 'users_email_idx', 'email'),
        ),
      ],
    }),
  );

  const expected: Model = {
    tables: [
      {
        schema: 'app',
        name: 'events',
        columns: [
          { name: 'a', type: 'integer', notNull: false },
          { name: 'b', type: 'text', notNull: false },
          { name: 'c', type: 'text', notNull: false },
        ],
        primaryKey: { columns: ['c', 'a'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [{ unique: false, columns: ['a'] }],
        policies: [],
      },
      {
        schema: 'public',
        name: 'accounts',
        columns: [
          { name: 'account_id', type: 'uuid', notNull: true },
          { name: 'tenant', type: 'text', notNull: false },
        ],
        primaryKey: { columns: ['account_id'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [{ unique: true, columns: ['tenant'] }],
        policies: [],
      },
      {
        schema: 'public',
        name: 'users',
        columns: [
          { name: 'id', type: 'uuid', notNull: true },
          { name: 'email', type: 'character varying(255)', notNull: false },
          { name: 'note', type: 'text', notNull: false },
        ],
        primaryKey: { columns: ['id'] },
        foreignKeys: [],
        uniqueConstraints: [],
        checkConstraints: [],
        indexes: [
          { unique: false, columns: ['email'] },
          { name: 'users_custom_idx', unique: false, columns: ['note'] },
        ],
        policies: [],
      },
    ],
    sequences: [],
    views: [],
    extensions: [],
  };

  assert.deepEqual(read, { detectedMajor: 16, model: expected, diagnostics: [] });

  // The four ordering contracts on their own, so a failure names the broken one.
  assert.deepEqual(
    read.model.tables.map((table) => `${table.schema}.${table.name}`),
    ['app.events', 'public.accounts', 'public.users'],
    'tables come back in schema-then-name order',
  );
  assert.deepEqual(
    read.model.tables.map((table) => table.columns.map((column) => column.name)),
    [
      ['a', 'b', 'c'],
      ['account_id', 'tenant'],
      ['id', 'email', 'note'],
    ],
    'columns come back in attribute-number order',
  );
  assert.deepEqual(
    read.model.tables.find((table) => table.name === 'events')?.primaryKey?.columns,
    ['c', 'a'],
    'primary-key columns come back in key order',
  );
  assert.deepEqual(
    read.model.tables.map((table) => table.indexes.map((index) => index.name ?? '')),
    [[''], [''], ['', 'users_custom_idx']],
    'indexes come back unnamed-first by name, payload order irrelevant',
  );
});

test('strips only the conventional primary-key name and keeps every other', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'users'), table('public', 'other'), table('public', 'named')],
      columns: [
        column('public', 'users', 1, 'id', { attnotnull: true }),
        column('public', 'other', 1, 'id'),
        column('public', 'named', 1, 'id'),
      ],
      primaryKeys: [
        key('public', 'users', 'users_pkey', 1, 'id'),
        key('public', 'other', 'users_pkey', 1, 'id'),
        key('public', 'named', 'custom_name', 1, 'id'),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables.map((table) => table.primaryKey),
    [
      { name: 'custom_name', columns: ['id'] },
      { name: 'users_pkey', columns: ['id'] },
      { columns: ['id'] },
    ],
    'the conventional name for the table strips; a foreign formula and a custom name stay',
  );
});

test('flags generation, attaches identity without a flag, and never reads a generated default', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('app', 'flags')],
      columns: [
        column('app', 'flags', 1, 'gen', {
          attgenerated: 's',
          atthasdef: true,
          default: '(2 * 3)',
        }),
        column('app', 'flags', 2, 'ident', { type: 'integer', attidentity: 'a' }),
        column('app', 'flags', 3, 'clean'),
      ],
      sequences: [
        sequence('app', 'flags_ident_seq', {
          dataType: 'integer',
          maxValue: '2147483647',
          ownerKind: 'identity',
          ownerSchema: 'app',
          ownerTable: 'flags',
          ownerColumn: 'ident',
        }),
      ],
    }),
  );

  const expected: readonly Diagnostic[] = [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'app.flags',
      message: 'column gen is generated; generation is not represented yet',
    },
  ];
  assert.deepEqual(read.diagnostics, expected);
  for (const diagnostic of read.diagnostics) {
    assert.equal('position' in diagnostic, false, 'introspection diagnostics carry no position');
  }

  // A generated column carries `atthasdef` and an attrdef row for its generation expression;
  // the flag suppresses the default read. The identity column attaches its internal sequence
  // with no diagnostic of its own; the covered states carry no flag at all.
  assert.deepEqual(read.model.tables[0]?.columns, [
    { name: 'gen', type: 'text', notNull: false },
    {
      name: 'ident',
      type: 'integer',
      notNull: false,
      identity: {
        generated: 'always',
        sequenceName: { schema: 'app', name: 'flags_ident_seq' },
        increment: '1',
        minValue: '1',
        maxValue: '2147483647',
        start: '1',
        cache: '1',
        cycle: false,
      },
    },
    { name: 'clean', type: 'text', notNull: false },
  ]);
  assert.deepEqual(read.model.sequences, []);
});

test('maps standalone sequences with exact effective values, bigint bounds included', async () => {
  const read = await mapCatalog(
    payload({
      sequences: [
        sequence('zoo', 'tiny', {
          dataType: 'smallint',
          start: '-5',
          increment: '-2',
          minValue: '-32768',
          maxValue: '-1',
          cache: '7',
          cycle: true,
        }),
        sequence('app', 'wide', {
          start: '-9223372036854775808',
          minValue: '-9223372036854775808',
          maxValue: '9223372036854775807',
          cache: '9007199254740993',
        }),
        sequence('app', 'mid', {
          dataType: 'integer',
          start: '10',
          increment: '3',
          minValue: '-2147483648',
          maxValue: '2147483647',
          cache: '2',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.sequences, [
    {
      schema: 'app',
      name: 'mid',
      dataType: 'integer',
      increment: '3',
      minValue: '-2147483648',
      maxValue: '2147483647',
      start: '10',
      cache: '2',
      cycle: false,
    },
    {
      schema: 'app',
      name: 'wide',
      dataType: 'bigint',
      increment: '1',
      minValue: '-9223372036854775808',
      maxValue: '9223372036854775807',
      start: '-9223372036854775808',
      cache: '9007199254740993',
      cycle: false,
    },
    {
      schema: 'zoo',
      name: 'tiny',
      dataType: 'smallint',
      increment: '-2',
      minValue: '-32768',
      maxValue: '-1',
      start: '-5',
      cache: '7',
      cycle: true,
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
  for (const value of read.model.sequences.flatMap((entry) => [
    entry.increment,
    entry.minValue,
    entry.maxValue,
    entry.start,
    entry.cache,
  ])) {
    assert.equal(typeof value, 'string', 'every numeric option travels as an exact string');
  }
});

test('maps an owned sequence with its schema-qualified owner', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'users')],
      columns: [column('public', 'users', 1, 'id', { type: 'integer', attnotnull: true })],
      sequences: [
        sequence('public', 'users_id_seq', {
          dataType: 'integer',
          maxValue: '2147483647',
          ownerKind: 'owned',
          ownerSchema: 'public',
          ownerTable: 'users',
          ownerColumn: 'id',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.sequences, [
    {
      schema: 'public',
      name: 'users_id_seq',
      dataType: 'integer',
      increment: '1',
      minValue: '1',
      maxValue: '2147483647',
      start: '1',
      cache: '1',
      cycle: false,
      ownedBy: { table: { schema: 'public', name: 'users' }, column: 'id' },
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('skips sequences whose owner relation or column is unread', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't'), table('public', 'part', { relkind: 'p' })],
      columns: [column('public', 't', 1, 'id', { type: 'integer' })],
      sequences: [
        sequence('public', 'part_id_seq', {
          dataType: 'integer',
          persistence: 'u',
          ownerKind: 'owned',
          ownerSchema: 'public',
          ownerTable: 'part',
          ownerColumn: 'id',
        }),
        sequence('public', 't_dropped_seq', {
          dataType: 'integer',
          ownerKind: 'owned',
          ownerSchema: 'public',
          ownerTable: 't',
          ownerColumn: null,
        }),
        sequence('public', 'view_id_seq', {
          dataType: 'integer',
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 'missing_view',
          ownerColumn: 'id',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.sequences, []);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.part',
      message: 'table public.part is partitioned; partitioning is not represented yet',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.part_id_seq',
      message:
        'sequence public.part_id_seq belongs to unread relation public.part; it is not represented',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_dropped_seq',
      message:
        'sequence public.t_dropped_seq belongs to unread relation public.t; it is not represented',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.view_id_seq',
      message:
        'sequence public.view_id_seq belongs to unread relation public.missing_view; it is not represented',
    },
  ]);
});

test('attaches identity always and by default with the real sequence name and options', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'users')],
      columns: [
        column('public', 'users', 1, 'id', {
          type: 'integer',
          attnotnull: true,
          attidentity: 'a',
        }),
        column('public', 'users', 2, 'legacy_id', { type: 'bigint', attidentity: 'd' }),
      ],
      sequences: [
        sequence('public', 'users_id_seq', {
          dataType: 'integer',
          start: '100',
          increment: '5',
          minValue: '10',
          maxValue: '2000',
          cache: '20',
          cycle: true,
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 'users',
          ownerColumn: 'id',
        }),
        sequence('public', 'users_legacy_id_seq', {
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 'users',
          ownerColumn: 'legacy_id',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.columns, [
    {
      name: 'id',
      type: 'integer',
      notNull: true,
      identity: {
        generated: 'always',
        sequenceName: { schema: 'public', name: 'users_id_seq' },
        increment: '5',
        minValue: '10',
        maxValue: '2000',
        start: '100',
        cache: '20',
        cycle: true,
      },
    },
    {
      name: 'legacy_id',
      type: 'bigint',
      notNull: false,
      identity: {
        generated: 'by default',
        sequenceName: { schema: 'public', name: 'users_legacy_id_seq' },
        increment: '1',
        minValue: '1',
        maxValue: '9223372036854775807',
        start: '1',
        cache: '1',
        cycle: false,
      },
    },
  ]);
  assert.deepEqual(read.model.sequences, []);
  assert.deepEqual(read.diagnostics, []);
});

test('rejects identity and ownership contract violations', async () => {
  const identityBase = {
    tables: [table('public', 't')],
    columns: [column('public', 't', 1, 'id', { type: 'integer', attidentity: 'a' })],
  };
  await assert.rejects(
    () => mapCatalog(payload(identityBase)),
    /catalog payload: identity column "public\.t\.id" has no internal sequence/,
    'an identity column without an internal sequence',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x', { type: 'integer' })],
          sequences: [
            sequence('public', 't_id_seq', {
              dataType: 'integer',
              ownerKind: 'identity',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'x',
            }),
          ],
        }),
      ),
    /catalog payload: internal sequence "public\.t_id_seq" is owned by column "public\.t\.x", which is not an identity column/,
    'an internal sequence on a non-identity column',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...identityBase,
          sequences: [
            sequence('public', 't_id_seq', {
              dataType: 'integer',
              ownerKind: 'identity',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'id',
            }),
            sequence('public', 't_id_seq2', {
              dataType: 'integer',
              ownerKind: 'identity',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'id',
            }),
          ],
        }),
      ),
    /catalog payload: identity column "public\.t\.id" has more than one internal sequence/,
    'two internal sequences for one column',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'id', { type: 'text', attidentity: 'a' })],
          sequences: [
            sequence('public', 't_id_seq', {
              ownerKind: 'identity',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'id',
            }),
          ],
        }),
      ),
    /catalog payload: identity column "public\.t\.id" has type "text", which is not an integer type/,
    'an identity column of a non-integer type',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'id', { type: 'integer' })],
          sequences: [
            sequence('public', 't_id_seq', {
              dataType: 'integer',
              ownerKind: 'owned',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'missing',
            }),
          ],
        }),
      ),
    /catalog payload: sequence "public\.t_id_seq" is owned by column "public\.t\.missing", which is not a read column of its table/,
    'an owner column on an otherwise-read ordinary table',
  );
  await assert.rejects(
    () => mapCatalog(payload({ sequences: [sequence('public', 's', { ownerKind: 'owned' })] })),
    /catalog payload: sequence "public\.s" declares an owner but carries no owner schema or owner table/,
    'an owned row without an owner table',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'id', { type: 'integer', attidentity: 'x' })],
          sequences: [
            sequence('public', 't_id_seq', {
              dataType: 'integer',
              ownerKind: 'identity',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'id',
            }),
          ],
        }),
      ),
    /catalog payload: identity column "public\.t\.id" has unknown attidentity "x"/,
    'an unknown attidentity letter',
  );
});

test('rejects duplicate and malformed sequence rows', async () => {
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          sequences: [sequence('public', 's'), sequence('public', 's', { increment: '2' })],
        }),
      ),
    /catalog payload: duplicate sequence "public\.s"/,
    'two sequence rows for one identity',
  );

  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    [
      'a missing sequences section',
      {
        tables: [],
        columns: [],
        primaryKeys: [],
        indexes: [],
        constraints: [],
        notNullConstraints: [],
      },
      /catalog payload\.sequences must be an array/,
    ],
    [
      'a non-array sequences section',
      {
        tables: [],
        columns: [],
        primaryKeys: [],
        indexes: [],
        constraints: [],
        notNullConstraints: [],
        sequences: {},
      },
      /catalog payload\.sequences must be an array/,
    ],
    [
      'an unknown sequence field',
      payload({ sequences: [{ ...sequence('public', 's'), extra: true }] }),
      /catalog payload\.sequences\[0\] carries an unknown field "extra"/,
    ],
    [
      'a non-string sequence field',
      payload({ sequences: [{ ...sequence('public', 's'), start: 1 }] }),
      /catalog payload\.sequences\[0\]\.start must be a string/,
    ],
    [
      'a non-boolean cycle',
      payload({ sequences: [sequence('public', 's', { cycle: 'yes' })] }),
      /catalog payload\.sequences\[0\]\.cycle must be a boolean/,
    ],
    [
      'an unsupported data type',
      payload({ sequences: [sequence('public', 's', { dataType: 'numeric' })] }),
      /catalog payload\.sequences\[0\]\.dataType must be "smallint", "integer", or "bigint"/,
    ],
    [
      'an unsupported owner kind',
      payload({ sequences: [sequence('public', 's', { ownerKind: 'serial' })] }),
      /catalog payload\.sequences\[0\]\.ownerKind must be "owned", "identity", or null/,
    ],
    [
      'an unsupported persistence',
      payload({ sequences: [sequence('public', 's', { persistence: 'x' })] }),
      /catalog payload\.sequences\[0\]\.persistence must be "p", "u", or "t"/,
    ],
  ];
  for (const [label, malformed, pattern] of cases) {
    await assert.rejects(() => mapCatalog(malformed), pattern, label);
  }
});

test('flags ordinary and identity sequence persistence and keeps the model state', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't'), table('public', 'u', { relpersistence: 'u' })],
      columns: [
        column('public', 't', 1, 'id', { type: 'integer', attidentity: 'a' }),
        column('public', 'u', 1, 'id', { type: 'integer', attidentity: 'a' }),
      ],
      indexes: [
        index('public', 't', 't_bad_idx', definition('public', 't', 't_bad_idx', 'id'), {
          valid: false,
        }),
      ],
      sequences: [
        sequence('public', 'plain_unlogged', { persistence: 'u' }),
        sequence('public', 'plain_temp', { persistence: 't' }),
        sequence('public', 't_id_seq', {
          dataType: 'integer',
          maxValue: '2147483647',
          persistence: 'u',
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 't',
          ownerColumn: 'id',
        }),
        sequence('public', 'u_id_seq', {
          dataType: 'integer',
          maxValue: '2147483647',
          persistence: 'p',
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 'u',
          ownerColumn: 'id',
        }),
      ],
    }),
  );

  assert.deepEqual(
    read.model.sequences.map((entry) => `${entry.schema}.${entry.name}`),
    ['public.plain_temp', 'public.plain_unlogged'],
    'unlogged and temporary ordinary sequences still map plain',
  );
  assert.equal(
    read.model.tables[0]?.columns[0]?.identity?.sequenceName?.name,
    't_id_seq',
    'the unlogged identity sequence still attaches',
  );
  assert.equal(
    read.model.tables[1]?.columns[0]?.identity?.sequenceName?.name,
    'u_id_seq',
    'the logged identity sequence on an unlogged table still attaches',
  );

  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_bad_idx',
      message:
        'index public.t_bad_idx is not valid and ready; invalid indexes are not represented yet',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.plain_temp',
      message:
        'sequence public.plain_temp is temporary; temporary sequence persistence is not represented yet',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.plain_unlogged',
      message:
        'sequence public.plain_unlogged is unlogged; unlogged sequence persistence is not represented yet',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message:
        "column id's identity sequence public.t_id_seq has unlogged persistence; identity persistence is not represented yet",
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.u',
      message:
        "column id's identity sequence public.u_id_seq has logged persistence; identity persistence is not represented yet",
    },
  ]);
  for (const diagnostic of read.diagnostics) {
    assert.equal('position' in diagnostic, false, 'introspection diagnostics carry no position');
  }
});

test('sorts sequences independently of payload order and keeps identity on its column', async () => {
  const sections = {
    tables: [table('public', 't')],
    columns: [
      column('public', 't', 1, 'id', { type: 'integer', attidentity: 'a' }),
      column('public', 't', 2, 'note'),
    ],
    sequences: [
      sequence('public', 'z_seq'),
      sequence('app', 'b_seq'),
      sequence('app', 'a_seq'),
      sequence('public', 't_id_seq', {
        dataType: 'integer',
        maxValue: '2147483647',
        ownerKind: 'identity',
        ownerSchema: 'public',
        ownerTable: 't',
        ownerColumn: 'id',
      }),
    ],
  };
  const forward = await mapCatalog(payload(sections));
  const reversed = await mapCatalog(
    payload({ ...sections, sequences: [...sections.sequences].reverse() }),
  );

  assert.deepEqual(forward, reversed, 'the mapper does not depend on sequence payload order');
  assert.deepEqual(
    forward.model.sequences.map((entry) => `${entry.schema}.${entry.name}`),
    ['app.a_seq', 'app.b_seq', 'public.z_seq'],
    'sequences come back in schema-then-name order, identity rows never among them',
  );
  assert.deepEqual(
    forward.model.tables[0]?.columns.map((column) => column.name),
    ['id', 'note'],
    'columns keep attribute order',
  );
  assert.equal(
    forward.model.tables[0]?.columns[0]?.identity?.sequenceName?.name,
    't_id_seq',
    'the identity stays attached to its column',
  );
});

test('maps a serial-owned sequence beside an identity column on the same column', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'id', { type: 'integer', attidentity: 'a' })],
      sequences: [
        sequence('public', 't_id_seq', {
          dataType: 'integer',
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 't',
          ownerColumn: 'id',
        }),
        sequence('public', 't_id_seq1', {
          dataType: 'integer',
          maxValue: '2147483647',
          ownerKind: 'owned',
          ownerSchema: 'public',
          ownerTable: 't',
          ownerColumn: 'id',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.sequences, [
    {
      schema: 'public',
      name: 't_id_seq1',
      dataType: 'integer',
      increment: '1',
      minValue: '1',
      maxValue: '2147483647',
      start: '1',
      cache: '1',
      cycle: false,
      ownedBy: { table: { schema: 'public', name: 't' }, column: 'id' },
    },
  ]);
  assert.equal(
    read.model.tables[0]?.columns[0]?.identity?.sequenceName?.name,
    't_id_seq',
    'the internal sequence attaches as identity, the leftover owned sequence stays a sequence',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('reads table and column comments verbatim, absent when the catalog states none', async () => {
  const read = await mapCatalog(
    payload({
      tables: [
        table('public', 'plain'),
        table('public', 'with_comment', { comment: "a table's comment\nwith ünïcode" }),
      ],
      columns: [
        column('public', 'with_comment', 1, 'a', { comment: "a column's comment" }),
        column('public', 'with_comment', 2, 'b'),
      ],
    }),
  );

  assert.deepEqual(read.model.tables, [
    {
      schema: 'public',
      name: 'plain',
      columns: [],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
    },
    {
      schema: 'public',
      name: 'with_comment',
      columns: [
        { name: 'a', type: 'text', notNull: false, comment: "a column's comment" },
        { name: 'b', type: 'text', notNull: false },
      ],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
      comment: "a table's comment\nwith ünïcode",
    },
  ]);
  assert.equal(
    Object.hasOwn(read.model.tables[0]!, 'comment'),
    false,
    'a table without a comment carries no comment key',
  );
  assert.equal(
    Object.hasOwn(read.model.tables[1]!.columns[1]!, 'comment'),
    false,
    'a column without a comment carries no comment key',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('attaches standalone and owned sequence comments after effective values', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'users')],
      columns: [column('public', 'users', 1, 'id')],
      sequences: [
        sequence('public', 'plain'),
        sequence('public', 'standalone', { comment: 'standalone comment' }),
        sequence('public', 'users_id_seq', {
          ownerKind: 'owned',
          ownerSchema: 'public',
          ownerTable: 'users',
          ownerColumn: 'id',
          comment: "owned sequence's comment",
        }),
      ],
    }),
  );

  const effective = {
    dataType: 'bigint',
    increment: '1',
    minValue: '1',
    maxValue: '9223372036854775807',
    start: '1',
    cache: '1',
    cycle: false,
  };
  assert.deepEqual(read.model.sequences, [
    { schema: 'public', name: 'plain', ...effective },
    { schema: 'public', name: 'standalone', ...effective, comment: 'standalone comment' },
    {
      schema: 'public',
      name: 'users_id_seq',
      ...effective,
      ownedBy: { table: { schema: 'public', name: 'users' }, column: 'id' },
      comment: "owned sequence's comment",
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('reads a comment on an identity sequence into the identity descriptor', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'id', { type: 'integer', attidentity: 'a' })],
      sequences: [
        sequence('public', 't_id_seq', {
          dataType: 'integer',
          maxValue: '2147483647',
          ownerKind: 'identity',
          ownerSchema: 'public',
          ownerTable: 't',
          ownerColumn: 'id',
          comment: 'identity comment',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.sequences, []);
  const identity = read.model.tables[0]?.columns[0]?.identity;
  assert.notEqual(identity, undefined);
  assert.equal(identity!.comment, 'identity comment');
  assert.deepEqual(read.diagnostics, []);
});

test('maps plain and materialized views with normalized definitions and comments', async () => {
  const read = await mapCatalog(
    payload({
      views: [
        viewRow('public', 'active', {
          definition:
            " SELECT u.id,\n        u.name,\n        'semi;colon' AS note\n   FROM public.users u\n  WHERE (u.id > 0);",
          comment: 'plain view',
        }),
        viewRow('public', 'plain', { definition: '\n  SELECT  2  AS  two;' }),
        viewRow('public', 'snapshot', {
          materialized: true,
          definition: '\n  SELECT  count(*) AS n\n    FROM public.users;',
          comment: "materialized view's comment",
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.views, [
    {
      schema: 'public',
      name: 'active',
      materialized: false,
      definition: "SELECT u.id,u.name,'semi;colon' AS note FROM public.users u WHERE(u.id > 0)",
      comment: 'plain view',
    },
    {
      schema: 'public',
      name: 'plain',
      materialized: false,
      definition: 'SELECT 2 AS two',
    },
    {
      schema: 'public',
      name: 'snapshot',
      materialized: true,
      definition: 'SELECT count(*) AS n FROM public.users',
      comment: "materialized view's comment",
    },
  ]);
  assert.equal(
    Object.hasOwn(read.model.views[1]!, 'comment'),
    false,
    'a view without a comment carries no comment key',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('maps view output columns in attnum order with their catalog type text', async () => {
  const read = await mapCatalog(
    payload({
      views: [
        viewRow('public', 'v', {
          definition: 'SELECT 1 AS one, 2 AS two',
          columns: [
            { attnum: 2, name: 'two', type: 'text', comment: null },
            { attnum: 1, name: 'one', type: 'integer', comment: null },
          ],
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.views, [
    {
      schema: 'public',
      name: 'v',
      materialized: false,
      definition: 'SELECT 1 AS one,2 AS two',
      columns: [
        { name: 'one', type: 'integer' },
        { name: 'two', type: 'text' },
      ],
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('reads a view output-column comment verbatim, absent for empty text and refusing NUL', async () => {
  const read = await mapCatalog(
    payload({
      views: [
        viewRow('public', 'a', {
          columns: [{ attnum: 1, name: 'one', type: 'integer', comment: 'column comment' }],
        }),
        viewRow('public', 'b', {
          columns: [{ attnum: 1, name: 'one', type: 'integer', comment: '' }],
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.views[0]?.columns, [
    { name: 'one', type: 'integer', comment: 'column comment' },
  ]);
  assert.deepEqual(read.model.views[1]?.columns, [{ name: 'one', type: 'integer' }]);
  assert.equal(
    Object.hasOwn(read.model.views[1]?.columns?.[0] ?? {}, 'comment'),
    false,
    'an empty view output-column comment carries no comment key',
  );

  await assert.rejects(
    mapCatalog(
      payload({
        views: [
          viewRow('public', 'v', {
            columns: [{ attnum: 1, name: 'one', type: 'integer', comment: 'nul\u0000inside' }],
          }),
        ],
      }),
    ),
    /catalog payload\.views\[0\]\.columns\[0\]\.comment must not contain a NUL character/,
  );
  assert.deepEqual(read.diagnostics, []);
});

test('maps view dependencies with view and relation kinds, including a sequence relation', async () => {
  const read = await mapCatalog(
    payload({
      views: [
        viewRow('public', 'dependent', {
          definition: 'SELECT * FROM public.base',
          dependsOn: [
            { kind: 'view', schema: 'public', name: 'mat' },
            { kind: 'view', schema: 'public', name: 'base' },
            { kind: 'relation', schema: 'app', name: 'events' },
            { kind: 'relation', schema: 'public', name: 'events_id_seq' },
          ],
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.views, [
    {
      schema: 'public',
      name: 'dependent',
      materialized: false,
      definition: 'SELECT * FROM public.base',
      dependsOn: [
        { kind: 'relation', schema: 'app', name: 'events' },
        { kind: 'view', schema: 'public', name: 'base' },
        { kind: 'relation', schema: 'public', name: 'events_id_seq' },
        { kind: 'view', schema: 'public', name: 'mat' },
      ],
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('refuses a view dependency whose kind is not view or relation', async () => {
  await assert.rejects(
    mapCatalog(
      payload({
        views: [
          viewRow('public', 'v', {
            dependsOn: [{ kind: 'edge', schema: 'public', name: 'base' }],
          }),
        ],
      }),
    ),
    /catalog payload\.views\[0\]\.dependsOn\[0\]\.kind must be "view" or "relation"/,
  );
});

test('refuses a view output column whose type is not a string', async () => {
  await assert.rejects(
    mapCatalog(
      payload({
        views: [viewRow('public', 'v', { columns: [{ attnum: 1, name: 'a', type: 7 }] })],
      }),
    ),
    /catalog payload\.views\[0\]\.columns\[0\]\.type must be a string/,
  );
});

test('maps view check options local and cascaded, absent when null', async () => {
  const read = await mapCatalog(
    payload({
      views: [
        viewRow('public', 'none'),
        viewRow('public', 'local', {
          definition: 'SELECT id FROM public.t;',
          checkOption: 'local',
        }),
        viewRow('public', 'cascaded', {
          definition: 'SELECT id FROM public.t;',
          checkOption: 'cascaded',
        }),
      ],
    }),
  );

  assert.deepEqual(
    read.model.views.map((view) => [view.name, view.checkOption]),
    [
      ['cascaded', 'cascaded'],
      ['local', 'local'],
      ['none', undefined],
    ],
  );
  assert.equal(
    Object.hasOwn(read.model.views[2]!, 'checkOption'),
    false,
    'a view without a check option carries no checkOption key',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('refuses a check option on a materialized view row', async () => {
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          views: [viewRow('public', 'mv', { materialized: true, checkOption: 'local' })],
        }),
      ),
    /catalog payload\.views\[0\]: materialized view "public\.mv" cannot carry a check option/,
    'a materialized view cannot carry a check option',
  );
});

test('sorts views by JavaScript schema-then-name order, ignoring payload order', async () => {
  const views = [
    viewRow('apple', 'a', { materialized: true }),
    viewRow('Zebra', 'a'),
    viewRow('apple', 'A'),
    viewRow('Zebra', 'B', { comment: 'zebra' }),
  ];
  const forward = await mapCatalog(payload({ views }));
  const reversed = await mapCatalog(payload({ views: [...views].reverse() }));

  assert.deepEqual(forward, reversed, 'the mapper does not depend on view payload order');
  assert.deepEqual(
    forward.model.views.map(
      (view) => `${view.schema}.${view.name}${view.materialized ? ' (materialized)' : ''}`,
    ),
    ['Zebra.B', 'Zebra.a', 'apple.A', 'apple.a (materialized)'],
    'views sort by plain string comparison on schema then name; materialized interleaves',
  );
});

test('maps extensions by name with their install schema and comment', async () => {
  const extensions = [
    extensionRow('b', 'a', 16385),
    extensionRow('a', 'z', 16384, { comment: "a's comment" }),
  ];
  const forward = await mapCatalog(payload({ extensions }));
  const shuffled = await mapCatalog(payload({ extensions: [...extensions].reverse() }));

  assert.deepEqual(forward, shuffled, 'the mapper does not depend on extension payload order');
  assert.deepEqual(forward, {
    detectedMajor: 16,
    model: {
      tables: [],
      sequences: [],
      views: [],
      extensions: [
        { name: 'a', schema: 'z', comment: "a's comment" },
        { name: 'b', schema: 'a' },
      ],
    },
    diagnostics: [],
  });
  assert.deepEqual(
    forward.model.extensions.map((extension) => `${extension.name}.${extension.schema}`),
    ['a.z', 'b.a'],
    'extensions sort by name only, not by schema then name',
  );
  assert.equal(
    Object.hasOwn(forward.model.extensions[1]!, 'comment'),
    false,
    'an extension without a comment carries no comment key',
  );
});

test('excludes built-in extensions by the pg_dump OID boundary', async () => {
  const read = await mapCatalog(
    payload({
      extensions: [
        extensionRow('next', 'public', 16385),
        extensionRow('plpgsql', 'pg_catalog', 16383),
        extensionRow('first_normal', 'public', 16384),
      ],
    }),
  );

  assert.deepEqual(
    read.model.extensions.map((extension) => extension.name),
    ['first_normal', 'next'],
    'oid 16383 is built-in and excluded; 16384 and 16385 are read',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('drops empty extension comments and refuses NUL', async () => {
  const read = await mapCatalog(
    payload({
      extensions: [
        extensionRow('absent', 'public', 16384),
        extensionRow('empty', 'public', 16385, { comment: '' }),
        extensionRow('kept', 'public', 16386, { comment: 'kept verbatim' }),
      ],
    }),
  );

  assert.deepEqual(read.model.extensions, [
    { name: 'absent', schema: 'public' },
    { name: 'empty', schema: 'public' },
    { name: 'kept', schema: 'public', comment: 'kept verbatim' },
  ]);
  for (const extension of read.model.extensions.slice(0, 2)) {
    assert.deepEqual(
      Object.keys(extension),
      ['name', 'schema'],
      'a null or empty comment leaves no comment key',
    );
  }

  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          extensions: [extensionRow('nul', 'public', 16384, { comment: 'nul\u0000inside' })],
        }),
      ),
    /catalog payload\.extensions\[0\]\.comment must not contain a NUL character/,
    'a comment containing U+0000 is a contract throw',
  );
});

test('rejects malformed extension rows', async () => {
  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    [
      'an unknown extension field',
      payload({ extensions: [{ ...extensionRow('a', 'public', 16384), extra: true }] }),
      /catalog payload\.extensions\[0\] carries an unknown field "extra"/,
    ],
    [
      'a row missing its oid',
      payload({ extensions: [{ name: 'a', schema: 'public', comment: null }] }),
      /catalog payload\.extensions\[0\]\.oid must be a string/,
    ],
    [
      'a row missing its name',
      payload({ extensions: [{ oid: '16384', schema: 'public', comment: null }] }),
      /catalog payload\.extensions\[0\]\.name must be a string/,
    ],
    [
      'a row missing its schema',
      payload({ extensions: [{ oid: '16384', name: 'a', comment: null }] }),
      /catalog payload\.extensions\[0\]\.schema must be a string/,
    ],
    [
      'a row missing its comment',
      payload({ extensions: [{ oid: '16384', name: 'a', schema: 'public' }] }),
      /catalog payload\.extensions\[0\]\.comment must be a string or null/,
    ],
    [
      'a numeric oid',
      payload({ extensions: [extensionRow('a', 'public', 16384, { oid: 16384 })] }),
      /catalog payload\.extensions\[0\]\.oid must be a string/,
    ],
    [
      'a numeric name',
      payload({ extensions: [extensionRow('a', 'public', 16384, { name: 7 })] }),
      /catalog payload\.extensions\[0\]\.name must be a string/,
    ],
    [
      'a numeric schema',
      payload({ extensions: [extensionRow('a', 'public', 16384, { schema: 7 })] }),
      /catalog payload\.extensions\[0\]\.schema must be a string/,
    ],
    [
      'a numeric comment',
      payload({ extensions: [extensionRow('a', 'public', 16384, { comment: 7 })] }),
      /catalog payload\.extensions\[0\]\.comment must be a string or null/,
    ],
    [
      'a zero-padded oid',
      payload({ extensions: [extensionRow('a', 'public', 16384, { oid: '016384' })] }),
      /catalog payload\.extensions\[0\]\.oid must be a canonical decimal string/,
    ],
    [
      'a non-numeric oid',
      payload({ extensions: [extensionRow('a', 'public', 16384, { oid: 'abc' })] }),
      /catalog payload\.extensions\[0\]\.oid must be a canonical decimal string/,
    ],
    [
      'a negative oid',
      payload({ extensions: [extensionRow('a', 'public', 16384, { oid: '-1' })] }),
      /catalog payload\.extensions\[0\]\.oid must be a canonical decimal string/,
    ],
  ];
  for (const [label, malformed, pattern] of cases) {
    await assert.rejects(() => mapCatalog(malformed), pattern, label);
  }

  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          extensions: [extensionRow('dup', 'a', 16384), extensionRow('dup', 'b', 16385)],
        }),
      ),
    /catalog payload: duplicate extension "dup"/,
    'two extension rows with one name, different schemas included',
  );
});

test('attaches a primary-key comment on a stored non-conventional name', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [column('public', 'accounts', 1, 'account_id', { type: 'uuid', attnotnull: true })],
      primaryKeys: [
        key('public', 'accounts', 'accounts_primary', 1, 'account_id', {
          comment: "the account's primary key",
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.primaryKey, {
    name: 'accounts_primary',
    columns: ['account_id'],
    comment: "the account's primary key",
  });
  assert.deepEqual(read.diagnostics, []);
});

test('attaches unique-constraint comments, kept and conventional-stripped', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [
        column('public', 'accounts', 1, 'email', { attnotnull: true }),
        column('public', 'accounts', 2, 'handle', { attnotnull: true }),
      ],
      constraints: [
        uniqueConstraint('public', 'accounts', 'accounts_email_key', ['email'], {
          comment: 'one account per email',
        }),
        uniqueConstraint('public', 'accounts', 'accounts_handle_unique', ['handle'], {
          comment: "the account's handle",
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.uniqueConstraints, [
    { columns: ['email'], comment: 'one account per email' },
    {
      name: 'accounts_handle_unique',
      columns: ['handle'],
      comment: "the account's handle",
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('attaches a check-constraint comment', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [column('public', 'accounts', 1, 'balance', { type: 'integer' })],
      constraints: [
        checkConstraint('public', 'accounts', 'accounts_nonnegative', 'balance >= 0', {
          comment: 'balances cannot go negative',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.checkConstraints, [
    {
      name: 'accounts_nonnegative',
      expression: 'balance >= 0',
      comment: 'balances cannot go negative',
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('attaches a foreign-key comment', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts'), table('public', 'orders')],
      columns: [
        column('public', 'accounts', 1, 'account_id', { type: 'uuid', attnotnull: true }),
        column('public', 'orders', 1, 'account_id', { type: 'uuid' }),
      ],
      constraints: [
        foreignKey(
          'public',
          'orders',
          'orders_account_fk',
          ['account_id'],
          'public',
          'accounts',
          ['account_id'],
          { comment: 'the owning account' },
        ),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables.find((candidate) => candidate.name === 'orders')?.foreignKeys,
    [
      {
        name: 'orders_account_fk',
        columns: ['account_id'],
        referencedTable: { schema: 'public', name: 'accounts' },
        referencedColumns: ['account_id'],
        comment: 'the owning account',
      },
    ],
  );
  assert.deepEqual(read.diagnostics, []);
});

test('attaches a named index comment at the initial push site', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [column('public', 'accounts', 1, 'handle')],
      indexes: [
        index(
          'public',
          'accounts',
          'accounts_handle_lookup',
          definition('public', 'accounts', 'accounts_handle_lookup', 'handle'),
          { comment: 'fast handle lookup' },
        ),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.indexes, [
    {
      name: 'accounts_handle_lookup',
      unique: false,
      columns: ['handle'],
      comment: 'fast handle lookup',
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('carries an index comment through the conventional-name strip', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [column('public', 'accounts', 1, 'email')],
      indexes: [
        index(
          'public',
          'accounts',
          'accounts_email_idx',
          definition('public', 'accounts', 'accounts_email_idx', 'email'),
          {
            comment: 'covers email lookups',
          },
        ),
      ],
    }),
  );

  const mappedIndex = read.model.tables[0]?.indexes[0];
  assert.deepEqual(mappedIndex, {
    unique: false,
    columns: ['email'],
    comment: 'covers email lookups',
  });
  assert.equal(
    Object.hasOwn(mappedIndex, 'name'),
    false,
    'the conventional index name strips while the comment stays',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('omits the comment key when a row states none, never an empty string or undefined', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't'), table('public', 'parent')],
      columns: [
        column('public', 't', 1, 'a', { type: 'integer', attnotnull: true }),
        column('public', 't', 2, 'b', { type: 'integer' }),
        column('public', 't', 3, 'ref', { type: 'integer' }),
        column('public', 'parent', 1, 'id', { type: 'integer' }),
      ],
      primaryKeys: [key('public', 't', 't_primary', 1, 'a')],
      constraints: [
        uniqueConstraint('public', 't', 't_b_unique', ['b']),
        checkConstraint('public', 't', 't_b_positive', 'b > 0'),
        foreignKey('public', 't', 't_ref_fk', ['ref'], 'public', 'parent', ['id']),
      ],
      indexes: [index('public', 't', 't_b_lookup', definition('public', 't', 't_b_lookup', 'b'))],
    }),
  );

  const mapped = read.model.tables.find((candidate) => candidate.name === 't');
  assert.ok(mapped, 'the table is mapped');
  assert.deepEqual(mapped.primaryKey, { name: 't_primary', columns: ['a'] });
  assert.deepEqual(mapped.uniqueConstraints, [{ name: 't_b_unique', columns: ['b'] }]);
  assert.deepEqual(mapped.checkConstraints, [{ name: 't_b_positive', expression: 'b > 0' }]);
  assert.deepEqual(mapped.foreignKeys, [
    {
      name: 't_ref_fk',
      columns: ['ref'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
  ]);
  assert.deepEqual(mapped.indexes, [{ name: 't_b_lookup', unique: false, columns: ['b'] }]);
  const entries = [
    ['primary key', mapped.primaryKey, ['columns', 'name']],
    ['unique constraint', mapped.uniqueConstraints[0], ['columns', 'name']],
    ['check constraint', mapped.checkConstraints[0], ['expression', 'name']],
    [
      'foreign key',
      mapped.foreignKeys[0],
      ['columns', 'name', 'referencedColumns', 'referencedTable'],
    ],
    ['index', mapped.indexes[0], ['columns', 'name', 'unique']],
  ] as const;
  for (const [label, entry, expectedKeys] of entries) {
    assert.ok(entry, `the ${label} is mapped`);
    assert.equal(
      Object.hasOwn(entry, 'comment'),
      false,
      `an uncommented ${label} carries no comment key`,
    );
    assert.deepEqual(Object.keys(entry).sort(), expectedKeys, `the ${label} key set is exact`);
  }
  assert.deepEqual(read.diagnostics, []);
});

test('normalizes empty comment text and refuses NUL in every catalog comment family', async () => {
  type CatalogRead = Awaited<ReturnType<typeof mapCatalog>>;
  type CommentCase = {
    readonly name: string;
    readonly path: string;
    readonly modelKey: string;
    readonly build: (comment: string) => ReturnType<typeof payload>;
    readonly entry: (read: CatalogRead) => object;
  };
  const cases: readonly CommentCase[] = [
    {
      name: 'table',
      path: 'catalog payload.tables[0].comment',
      modelKey: 'comment',
      build: (comment) => payload({ tables: [table('public', 't', { comment })] }),
      entry: (read) => read.model.tables[0]!,
    },
    {
      name: 'column',
      path: 'catalog payload.columns[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'a', { comment })],
        }),
      entry: (read) => read.model.tables[0]!.columns[0]!,
    },
    {
      name: 'primary key',
      path: 'catalog payload.primaryKeys[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({
          tables: [table('public', 'users')],
          columns: [column('public', 'users', 1, 'id')],
          primaryKeys: [key('public', 'users', 'users_primary', 1, 'id', { comment })],
        }),
      entry: (read) => read.model.tables[0]!.primaryKey!,
    },
    {
      name: 'constraint',
      path: 'catalog payload.constraints[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'a')],
          constraints: [uniqueConstraint('public', 't', 't_a_unique', ['a'], { comment })],
        }),
      entry: (read) => read.model.tables[0]!.uniqueConstraints[0]!,
    },
    {
      name: 'not-null constraint',
      path: 'catalog payload.notNullConstraints[0].comment',
      modelKey: 'notNullComment',
      build: (comment) =>
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'a', { attnotnull: true })],
          notNullConstraints: [notNull('public', 't', 'a', 't_a_not_null', { comment })],
        }),
      entry: (read) => read.model.tables[0]!.columns[0]!,
    },
    {
      name: 'index',
      path: 'catalog payload.indexes[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'a')],
          indexes: [
            index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a'), { comment }),
          ],
        }),
      entry: (read) => read.model.tables[0]!.indexes[0]!,
    },
    {
      name: 'sequence',
      path: 'catalog payload.sequences[0].comment',
      modelKey: 'comment',
      build: (comment) => payload({ sequences: [sequence('public', 's', { comment })] }),
      entry: (read) => read.model.sequences[0]!,
    },
    {
      name: 'view',
      path: 'catalog payload.views[0].comment',
      modelKey: 'comment',
      build: (comment) => payload({ views: [viewRow('public', 'v', { comment })] }),
      entry: (read) => read.model.views[0]!,
    },
    {
      name: 'identity sequence',
      path: 'catalog payload.sequences[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'id', { type: 'integer', attidentity: 'a' })],
          sequences: [
            sequence('public', 't_id_seq', {
              dataType: 'integer',
              maxValue: '2147483647',
              ownerKind: 'identity',
              ownerSchema: 'public',
              ownerTable: 't',
              ownerColumn: 'id',
              comment,
            }),
          ],
        }),
      entry: (read) => read.model.tables[0]!.columns[0]!.identity!,
    },
    {
      name: 'view output column',
      path: 'catalog payload.views[0].columns[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({
          views: [
            viewRow('public', 'v', {
              columns: [{ attnum: 1, name: 'one', type: 'integer', comment }],
            }),
          ],
        }),
      entry: (read) => read.model.views[0]!.columns![0]!,
    },
    {
      name: 'extension',
      path: 'catalog payload.extensions[0].comment',
      modelKey: 'comment',
      build: (comment) =>
        payload({ extensions: [extensionRow('a', 'public', 16384, { comment })] }),
      entry: (read) => read.model.extensions[0]!,
    },
  ];

  for (const { name, path, modelKey, build, entry } of cases) {
    const empty = await mapCatalog(build(''));
    assert.equal(
      Object.hasOwn(entry(empty), modelKey),
      false,
      `${name}: an empty comment leaves no ${modelKey} key`,
    );
    const kept = await mapCatalog(build('kept'));
    assert.equal(
      (entry(kept) as Record<string, unknown>)[modelKey],
      'kept',
      `${name}: a non-empty comment is kept verbatim`,
    );
    await assert.rejects(
      () => mapCatalog(build('nul\u0000inside')),
      (error: unknown) =>
        error instanceof Error && error.message === `${path} must not contain a NUL character`,
      `${name}: a NUL is a contract throw at ${path}`,
    );
  }

  // Both backing-index comment fields: empty is absent, non-empty is the exact dropped flag.
  const backingBase = () => ({
    tables: [table('public', 't')],
    columns: [column('public', 't', 1, 'a')],
  });
  const primaryKeyBacking = (comment: string) =>
    payload({
      ...backingBase(),
      primaryKeys: [key('public', 't', 't_pkey', 1, 'a', { backingIndexComment: comment })],
    });
  const uniqueBacking = (comment: string) =>
    payload({
      ...backingBase(),
      constraints: [
        uniqueConstraint('public', 't', 't_a_key', ['a'], { backingIndexComment: comment }),
      ],
    });
  for (const [label, build, indexName, path] of [
    [
      'primary key',
      primaryKeyBacking,
      't_pkey',
      'catalog payload.primaryKeys[0].backingIndexComment',
    ],
    [
      'unique constraint',
      uniqueBacking,
      't_a_key',
      'catalog payload.constraints[0].backingIndexComment',
    ],
  ] as const) {
    const empty = await mapCatalog(build(''));
    assert.deepEqual(empty.diagnostics, [], `${label}: an empty backing comment emits no finding`);
    const kept = await mapCatalog(build('kept'));
    assert.deepEqual(
      kept.diagnostics,
      [
        {
          kind: 'flag',
          code: 'unsupported-attribute',
          object: `public.${indexName}`,
          message: `dropped comment from public.${indexName}`,
        },
      ],
      `${label}: a non-empty backing comment emits the dropped-comment flag`,
    );
    await assert.rejects(
      () => mapCatalog(build('nul\u0000inside')),
      (error: unknown) =>
        error instanceof Error && error.message === `${path} must not contain a NUL character`,
      `${label}: a NUL backing comment is a contract throw at ${path}`,
    );
  }

  // An empty and a null comment on two rows of one primary key are the same absent state.
  const mixed = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a'), column('public', 't', 2, 'b')],
      primaryKeys: [
        key('public', 't', 't_pkey', 1, 'a', { comment: '' }),
        key('public', 't', 't_pkey', 2, 'b', { comment: null }),
      ],
    }),
  );
  assert.deepEqual(
    mixed.model.tables[0]?.primaryKey,
    { columns: ['a', 'b'] },
    'an empty and a null primary-key comment agree after normalization',
  );
  assert.deepEqual(mixed.diagnostics, []);
});

test('preserves constraint comments through conventional-name canonicalization', () => {
  const accounts: TableIdentity = { schema: 'public', name: 'accounts' };
  const canonical = canonicalizeConstraintNames(accounts, {
    primaryKey: { name: 'accounts_pkey', columns: ['id'], comment: 'primary key comment' },
    uniqueConstraints: [
      { name: 'accounts_email_key', columns: ['email'], comment: 'unique comment' },
      { name: 'accounts_handle_unique', columns: ['handle'], comment: 'kept name comment' },
    ],
    checkConstraints: [],
    foreignKeys: [],
  });
  assert.deepEqual(canonical.primaryKey, { columns: ['id'], comment: 'primary key comment' });
  assert.deepEqual(canonical.uniqueConstraints, [
    { columns: ['email'], comment: 'unique comment' },
    { name: 'accounts_handle_unique', columns: ['handle'], comment: 'kept name comment' },
  ]);

  const orders: TableIdentity = { schema: 'public', name: 'orders' };
  const canonicalOrders = canonicalizeConstraintNames(orders, {
    uniqueConstraints: [],
    checkConstraints: [],
    foreignKeys: [
      {
        name: 'orders_account_id_fkey',
        columns: ['account_id'],
        referencedTable: { schema: 'public', name: 'accounts' },
        referencedColumns: ['id'],
        comment: 'foreign key comment',
      },
      {
        name: 'orders_billing_fk',
        columns: ['billing_id'],
        referencedTable: { schema: 'public', name: 'accounts' },
        referencedColumns: ['id'],
        comment: 'kept foreign key comment',
      },
    ],
  });
  assert.deepEqual(canonicalOrders.foreignKeys, [
    {
      columns: ['account_id'],
      referencedTable: { schema: 'public', name: 'accounts' },
      referencedColumns: ['id'],
      comment: 'foreign key comment',
    },
    {
      name: 'orders_billing_fk',
      columns: ['billing_id'],
      referencedTable: { schema: 'public', name: 'accounts' },
      referencedColumns: ['id'],
      comment: 'kept foreign key comment',
    },
  ]);
});

test('flags a comment on the primary key backing index without modeling it', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [column('public', 'accounts', 1, 'account_id', { type: 'uuid', attnotnull: true })],
      primaryKeys: [
        key('public', 'accounts', 'accounts_pkey', 1, 'account_id', {
          backingIndexComment: 'the primary key index comment',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.primaryKey, { columns: ['account_id'] });
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.accounts_pkey',
      message: 'dropped comment from public.accounts_pkey',
    },
  ]);
});

test('flags a comment on a unique constraint backing index without modeling it', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'accounts')],
      columns: [column('public', 'accounts', 1, 'email', { attnotnull: true })],
      constraints: [
        uniqueConstraint('public', 'accounts', 'accounts_email_key', ['email'], {
          backingIndexComment: 'the unique index comment',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.uniqueConstraints, [{ columns: ['email'] }]);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.accounts_email_key',
      message: 'dropped comment from public.accounts_email_key',
    },
  ]);
});

test('models an exclusion constraint with its own comment and flags its backing-index comment', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a')],
      constraints: [
        {
          ...exclusionConstraint('public', 't', 't_excl'),
          comment: 'comment on the constraint itself',
          backingIndexName: 't_excl',
          backingIndexComment: 'comment on the backing index',
        },
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.exclusionConstraints, [
    { name: 't_excl', elements: 'a WITH =', comment: 'comment on the constraint itself' },
  ]);
  assert.deepEqual(read.model.tables[0]?.indexes, []);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_excl',
      message: 'dropped comment from public.t_excl',
    },
  ]);
});

test('models catalog exclusion clauses identically to the dump canonicalization', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a')],
      constraints: [
        exclusionConstraint('public', 't', 't_excl', {
          definition:
            'EXCLUDE USING gist (a text_pattern_ops WITH =,(lower(a)) WITH <>) WHERE (b > 0)',
          deferrable: true,
          deferred: true,
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.exclusionConstraints, [
    {
      name: 't_excl',
      elements: 'a text_pattern_ops WITH =,(lower(a)) WITH <>',
      where: '(b > 0)',
      deferrable: true,
      initiallyDeferred: true,
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('models catalog exclusion WHERE predicates that contain NOT as an operator', async () => {
  const predicates = [
    { definition: '(a IS NOT NULL)', expected: '(a IS NOT NULL)' },
    { definition: '(a NOT IN (1, 2))', expected: '(a NOT IN(1,2))' },
  ];
  for (const { definition, expected } of predicates) {
    const read = await mapCatalog(
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'a')],
        constraints: [
          exclusionConstraint('public', 't', 't_excl', {
            definition: `EXCLUDE USING gist (a WITH =) WHERE ${definition}`,
          }),
        ],
      }),
    );

    assert.deepEqual(read.model.tables[0]?.exclusionConstraints, [
      { name: 't_excl', elements: 'a WITH =', where: expected },
    ]);
    assert.deepEqual(read.diagnostics, []);
  }
});

test('skips an exclusion row whose definition is absent or unparseable', async () => {
  for (const definition of [null, 'NO EXCLUSION HERE']) {
    const read = await mapCatalog(
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'a')],
        constraints: [exclusionConstraint('public', 't', 't_excl', { definition })],
      }),
    );
    assert.equal(Object.hasOwn(read.model.tables[0]!, 'exclusionConstraints'), false);
    assert.deepEqual(read.diagnostics, [
      {
        kind: 'skip',
        code: 'unsupported-statement',
        object: 'public.t',
        message: 'skipped exclusion constraint t_excl',
      },
    ]);
  }
});

test('sorts an exclusion backing-index comment with the p/u dropped comments by index name', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a'), column('public', 't', 2, 'b')],
      primaryKeys: [key('public', 't', 't_pkey', 1, 'a', { backingIndexComment: 'pk comment' })],
      constraints: [
        uniqueConstraint('public', 't', 'z_key', ['b'], {
          backingIndexComment: 'unique comment',
        }),
        {
          ...exclusionConstraint('public', 't', 'a_excl'),
          backingIndexName: 'a_excl',
          backingIndexComment: 'exclusion comment',
        },
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.a_excl',
      message: 'dropped comment from public.a_excl',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_pkey',
      message: 'dropped comment from public.t_pkey',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.z_key',
      message: 'dropped comment from public.z_key',
    },
  ]);
});

test('sorts dropped constraint-backed index comments into the index phase by index name', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a'), column('public', 't', 2, 'b')],
      primaryKeys: [
        key('public', 't', 't_pkey', 1, 'a', { backingIndexComment: 'pk index comment' }),
      ],
      constraints: [
        checkConstraint('public', 't', 'c_inherit', 'a > 0', { noInherit: true }),
        uniqueConstraint('public', 't', 'z_key', ['b'], {
          backingIndexComment: 'unique index comment',
        }),
      ],
      indexes: [
        index('public', 't', 'u_idx', definition('public', 't', 'u_idx', 'b'), {
          tablespace: 'fastspace',
        }),
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NO INHERIT on check constraint c_inherit from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_pkey',
      message: 'dropped comment from public.t_pkey',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.u_idx',
      message: 'index public.u_idx is on tablespace fastspace; tablespaces are not represented yet',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.z_key',
      message: 'dropped comment from public.z_key',
    },
  ]);
});

test('rejects rows that misstate or disagree on the backing index contract', async () => {
  const base = {
    tables: [table('public', 't'), table('public', 'parent')],
    columns: [
      column('public', 't', 1, 'a'),
      column('public', 't', 2, 'b'),
      column('public', 'parent', 1, 'id'),
    ],
  };
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [uniqueConstraint('public', 't', 'u', ['a'], { backingIndexName: null })],
        }),
      ),
    /catalog payload: unique constraint "public\.t\.u" is missing backingIndexName/,
    'a unique row without its backing index name',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [
            checkConstraint('public', 't', 'c', 'a > 0', { backingIndexName: 'c_idx' }),
          ],
        }),
      ),
    /catalog payload: check constraint "public\.t\.c" carries backingIndexName outside its kind/,
    'a check row naming a backing index',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [
            foreignKey('public', 't', 'f', ['a'], 'public', 'parent', ['id'], {
              backingIndexComment: 'referenced index comment',
            }),
          ],
        }),
      ),
    /catalog payload: foreign-key constraint "public\.t\.f" carries backingIndexComment outside its kind/,
    'a foreign key row carrying the referenced index comment',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          primaryKeys: [
            key('public', 't', 't_pkey', 1, 'a'),
            key('public', 't', 't_pkey', 2, 'b', { backingIndexName: 'other_idx' }),
          ],
        }),
      ),
    /catalog payload: primary-key rows of "public\.t" disagree on their attributes/,
    'primary-key rows disagreeing on the backing index name',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          primaryKeys: [
            key('public', 't', 't_pkey', 1, 'a'),
            key('public', 't', 't_pkey', 2, 'b', { backingIndexComment: 'commented' }),
          ],
        }),
      ),
    /catalog payload: primary-key rows of "public\.t" disagree on their attributes/,
    'primary-key rows disagreeing on the backing index comment',
  );
});

test('keeps a tablespace index comment and drops comments on skipped rows without diagnostics', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a')],
      constraints: [{ ...exclusionConstraint('public', 't', 't_excl'), comment: 'excluded rows' }],
      indexes: [
        index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a'), {
          tablespace: 'fastspace',
          comment: 'kept on the tablespace index',
        }),
        index('public', 't', 't_invalid_idx', definition('public', 't', 't_invalid_idx', 'a'), {
          valid: false,
          comment: 'invalid index comment',
        }),
        index('public', 't', 't_notready_idx', definition('public', 't', 't_notready_idx', 'a'), {
          ready: false,
          comment: 'not-ready index comment',
        }),
      ],
    }),
  );

  const mappedIndex = read.model.tables[0]?.indexes[0];
  assert.deepEqual(mappedIndex, {
    unique: false,
    columns: ['a'],
    comment: 'kept on the tablespace index',
  });
  assert.equal(
    Object.hasOwn(mappedIndex, 'name'),
    false,
    'the conventional tablespace index name strips while the comment stays',
  );
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t_a_idx',
      message:
        'index public.t_a_idx is on tablespace fastspace; tablespaces are not represented yet',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_invalid_idx',
      message:
        'index public.t_invalid_idx is not valid and ready; invalid indexes are not represented yet',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_notready_idx',
      message:
        'index public.t_notready_idx is not valid and ready; invalid indexes are not represented yet',
    },
  ]);
});

test('reads defaults whitespace-normalized, only with atthasdef and an attrdef row', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'q', { atthasdef: true, default: "'q'::text" }),
        column('public', 't', 2, 'arr', { atthasdef: true, default: 'ARRAY[1, 2, 3]' }),
        column('public', 't', 3, 'now', { atthasdef: true, default: 'CURRENT_TIMESTAMP' }),
        column('public', 't', 4, 'spaced', { atthasdef: true, default: '(2  +   3)' }),
        column('public', 't', 5, 'unset', { default: 'ignored' }),
        column('public', 't', 6, 'no-row', { atthasdef: true }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.columns, [
    { name: 'q', type: 'text', notNull: false, default: "'q'::text" },
    { name: 'arr', type: 'text', notNull: false, default: 'ARRAY[1,2,3]' },
    { name: 'now', type: 'text', notNull: false, default: 'CURRENT_TIMESTAMP' },
    { name: 'spaced', type: 'text', notNull: false, default: '(2 + 3)' },
    { name: 'unset', type: 'text', notNull: false },
    { name: 'no-row', type: 'text', notNull: false },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('reads a default byte-identical to the dump import of its own dumped text', async () => {
  // The pin behind the dump-import congruence bar: the catalog normalizes `pg_get_expr` text
  // with the importer's own helper, so the dump's `DEFAULT ARRAY[1, 2, 3]` and the catalog's
  // `ARRAY[1, 2, 3]` map to one model value.
  const imported = await importDump(
    "CREATE TABLE public.t (a integer DEFAULT ARRAY[1, 2, 3], b text DEFAULT 'a''b'::text, c timestamptz DEFAULT now());",
  );
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'a', {
          type: 'integer',
          atthasdef: true,
          default: 'ARRAY[1, 2, 3]',
        }),
        column('public', 't', 2, 'b', { atthasdef: true, default: "'a''b'::text" }),
        column('public', 't', 3, 'c', {
          type: 'timestamp with time zone',
          atthasdef: true,
          default: 'now()',
        }),
      ],
    }),
  );

  assert.deepEqual(imported.diagnostics, []);
  assert.deepEqual(read.diagnostics, []);
  assert.deepEqual(
    read.model.tables[0]?.columns.map((column) => column.default),
    imported.model.tables[0]?.columns.map((column) => column.default),
    'both sides of the congruence bar normalize to the same default text',
  );
});

test("reads an explicit collation in pg_dump's spelling, only when explicit", async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        // The live-probe spellings: a bare quoted name in `pg_catalog` and a mixed-case user
        // collation in its own schema, both as `format('%I.%I', …)` assembles them.
        column('public', 't', 1, 'c_qualified', {
          attcollation: 950,
          typcollation: 100,
          collation: 'pg_catalog."C"',
        }),
        column('public', 't', 2, 'c_user', {
          attcollation: 49153,
          typcollation: 100,
          collation: 'probe77."User_C"',
        }),
        // The SQL gates the spelling, but the mapper's explicit-only rule is its own gate: a
        // value equal to the type's collation is dropped even when the payload carries text.
        column('public', 't', 3, 'c_default', {
          attcollation: 100,
          typcollation: 100,
          collation: 'pg_catalog."default"',
        }),
        column('public', 't', 4, 'c_none', { attcollation: 0, typcollation: 0 }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.columns, [
    { name: 'c_qualified', type: 'text', notNull: false, collation: 'pg_catalog."C"' },
    { name: 'c_user', type: 'text', notNull: false, collation: 'probe77."User_C"' },
    { name: 'c_default', type: 'text', notNull: false },
    { name: 'c_none', type: 'text', notNull: false },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('maps the storage letters, only when explicit', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'plain', { attstorage: 'p', typstorage: 'x' }),
        column('public', 't', 2, 'external', { attstorage: 'e', typstorage: 'x' }),
        column('public', 't', 3, 'extended', { attstorage: 'x', typstorage: 'p' }),
        column('public', 't', 4, 'main', { attstorage: 'm', typstorage: 'x' }),
        column('public', 't', 5, 'same', { attstorage: 'e', typstorage: 'e' }),
        column('public', 't', 6, 'same-plain', { attstorage: 'p', typstorage: 'p' }),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables[0]?.columns.map((column) => column.storage ?? '(absent)'),
    ['plain', 'external', 'extended', 'main', '(absent)', '(absent)'],
    "the letter maps to its word only where it differs from the type's storage",
  );
  assert.deepEqual(read.diagnostics, []);
});

test('maps the compression letters, only when explicit', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'pglz', { attcompression: 'p' }),
        column('public', 't', 2, 'lz4', { attcompression: 'l' }),
        column('public', 't', 3, 'none'),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables[0]?.columns.map((column) => column.compression ?? '(absent)'),
    ['pglz', 'lz4', '(absent)'],
    'the empty string is the absent state — the PostgreSQL 13 floor reads no letter at all',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('maps default, collation, storage, and compression together on one column', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'all', {
          atthasdef: true,
          default: "'x'::text",
          attcollation: 950,
          typcollation: 100,
          collation: 'pg_catalog."C"',
          attstorage: 'e',
          typstorage: 'x',
          attcompression: 'l',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.columns, [
    {
      name: 'all',
      type: 'text',
      notNull: false,
      default: "'x'::text",
      collation: 'pg_catalog."C"',
      storage: 'external',
      compression: 'lz4',
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('canonicalizes statistics targets: -1 and null are absent, 0 is preserved', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'pg13-default', { attstattarget: -1 }),
        column('public', 't', 2, 'pg18-default', { attstattarget: null }),
        column('public', 't', 3, 'zero', { attstattarget: 0 }),
        column('public', 't', 4, 'stated', { attstattarget: 500 }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.columns, [
    { name: 'pg13-default', type: 'text', notNull: false },
    { name: 'pg18-default', type: 'text', notNull: false },
    { name: 'zero', type: 'text', notNull: false, statisticsTarget: 0 },
    { name: 'stated', type: 'text', notNull: false, statisticsTarget: 500 },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('rejects a non-integer statistics target from the catalog payload', async () => {
  await assert.rejects(
    mapCatalog(
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'c', { attstattarget: 1.5 })],
      }),
    ),
    /catalog payload\.columns\[0\]\.attstattarget must be an integer or null/,
  );
});

test('reads unlogged persistence, keeps temporary flagged, and skips partitioned relations', async () => {
  const read = await mapCatalog(
    payload({
      tables: [
        table('public', 'unlogged', { relpersistence: 'u' }),
        table('public', 'partitioned', { relkind: 'p' }),
        table('public', 'temp', { relpersistence: 't' }),
        table('public', 'partition_child', { relispartition: true }),
        table('public', 'logged'),
      ],
      columns: [
        column('public', 'unlogged', 1, 'x', { type: 'integer' }),
        column('public', 'temp', 1, 'y'),
        column('public', 'logged', 1, 'z'),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables.map((table) => `${table.schema}.${table.name}`),
    ['public.logged', 'public.temp', 'public.unlogged'],
    'ordinary relations are mapped; partitioned ones are skipped',
  );
  assert.deepEqual(
    read.model.tables.map((table) => `${table.name}:${table.persistence ?? '(absent)'}`),
    ['logged:(absent)', 'temp:(absent)', 'unlogged:unlogged'],
    'unlogged persistence travels the model; logged is absent and temporary is not modeled',
  );
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.partition_child',
      message: 'table public.partition_child is partitioned; partitioning is not represented yet',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.partitioned',
      message: 'table public.partitioned is partitioned; partitioning is not represented yet',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.temp',
      message: 'table public.temp is temporary; persistence is not represented yet',
    },
  ]);
});

test('orders indexes by stored name before stripping, independent of payload order', async () => {
  const rows = [
    index('public', 't', 't_c_idx', definition('public', 't', 't_c_idx', 'c')),
    index('public', 't', 'custom_idx', definition('public', 't', 'custom_idx', 'a')),
    index('public', 't', 't_b_idx', definition('public', 't', 't_b_idx', 'b')),
  ];
  const sections = {
    tables: [table('public', 't')],
    columns: [
      column('public', 't', 1, 'a'),
      column('public', 't', 2, 'b'),
      column('public', 't', 3, 'c'),
    ],
  };

  const forward = await mapCatalog(payload({ ...sections, indexes: rows }));
  const reversed = await mapCatalog(payload({ ...sections, indexes: [...rows].reverse() }));

  assert.deepEqual(forward, reversed, 'the mapper does not depend on payload row order');
  // The stored-name sort runs first — `t_b_idx` before `t_c_idx` — so the stripped entries
  // keep that order, and `custom_idx` follows them by the final `name ?? ''` sort.
  assert.deepEqual(forward.model.tables[0]?.indexes, [
    { unique: false, columns: ['b'] },
    { unique: false, columns: ['c'] },
    { name: 'custom_idx', unique: false, columns: ['a'] },
  ]);
});

test('strips the conventional index name, truncated server form included', async () => {
  // `makeObjectName` spends 4 bytes on `_idx` and its separator, so the 60-byte column gives
  // up 3 bytes to fit 63: the server form is `t_` plus 57 bytes plus `_idx`. A collision
  // suffix grows the label and the column part gives up 4 bytes instead.
  const longColumn = 'w'.repeat(60);
  const generated = `t_${'w'.repeat(57)}_idx`;
  const suffixed = `t_${'w'.repeat(56)}_idx1`;
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'a'),
        column('public', 't', 2, 'b'),
        column('public', 't', 3, longColumn),
      ],
      indexes: [
        index('public', 't', 't_a_b_idx', definition('public', 't', 't_a_b_idx', 'a, b')),
        index('public', 't', 't_ab_idx', definition('public', 't', 't_ab_idx', 'a, b')),
        index('public', 't', 't_b_idx1', definition('public', 't', 't_b_idx1', 'b')),
        index('public', 't', 't_b_idx', definition('public', 't', 't_b_idx', 'b')),
        index('public', 't', suffixed, definition('public', 't', suffixed, longColumn)),
        index('public', 't', generated, definition('public', 't', generated, longColumn)),
      ],
    }),
  );

  // The prediction joins columns with `_`, so `t_ab_idx` is not the conventional name for
  // `(a, b)`; a collision suffix (`t_b_idx1`, `t_…_idx1`) is beyond the offline prediction.
  // Only the exact server forms strip, and the stripped entries keep stored-name order.
  assert.deepEqual(read.model.tables[0]?.indexes, [
    { unique: false, columns: ['a', 'b'] },
    { unique: false, columns: ['b'] },
    { unique: false, columns: [longColumn] },
    { name: 't_ab_idx', unique: false, columns: ['a', 'b'] },
    { name: 't_b_idx1', unique: false, columns: ['b'] },
    { name: suffixed, unique: false, columns: [longColumn] },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('keeps a conventional name when stripping would duplicate an unnamed twin', () => {
  // The guard mirrors the dump importer's `canonicalizeIndexNames` twin rule, but no payload
  // can stage it: the payload contract rejects duplicate index names, and a live catalog's
  // same-schema names are unique, so two strippable names cannot collide. The fixture pins
  // the mirrored rule directly: the first entry strips, the twin keeps its stored name.
  const identity: TableIdentity = { schema: 'public', name: 't' };
  const structure: Index = { unique: false, columns: ['b'] };
  assert.deepEqual(
    canonicalizeIndexNames(identity, [
      { indexName: 't_b_idx', index: structure },
      { indexName: 't_b_idx', index: structure },
    ]),
    [
      { unique: false, columns: ['b'] },
      { name: 't_b_idx', unique: false, columns: ['b'] },
    ],
  );
});

test('scopes duplicate detection to the schema, as PostgreSQL names indexes', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't'), table('app', 't')],
      columns: [column('public', 't', 1, 'a'), column('app', 't', 1, 'a')],
      indexes: [
        index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a')),
        index('app', 't', 't_a_idx', definition('app', 't', 't_a_idx', 'a')),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables.map((table) => table.indexes),
    [[{ unique: false, columns: ['a'] }], [{ unique: false, columns: ['a'] }]],
    'one index name on two schemas is two indexes',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('skips out-of-envelope indexes with the pinned grammar', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'a'),
        column('public', 't', 2, 'b'),
        column('public', 't', 3, 'c'),
      ],
      indexes: [
        index(
          'public',
          't',
          't_collate_idx',
          'CREATE INDEX t_collate_idx ON public.t USING btree (c COLLATE "C")',
        ),
        index(
          'public',
          't',
          't_desc_idx',
          'CREATE INDEX t_desc_idx ON public.t USING btree (a DESC)',
        ),
        index('public', 't', 't_hash_idx', 'CREATE INDEX t_hash_idx ON public.t USING hash (a)'),
        index(
          'public',
          't',
          't_nd_idx',
          'CREATE UNIQUE INDEX t_nd_idx ON public.t USING btree (c) NULLS NOT DISTINCT',
        ),
        index(
          'public',
          't',
          't_nulls_idx',
          'CREATE INDEX t_nulls_idx ON public.t USING btree (a NULLS FIRST)',
        ),
        index(
          'public',
          't',
          't_opclass_idx',
          'CREATE INDEX t_opclass_idx ON public.t USING btree (c text_pattern_ops)',
        ),
        index(
          'public',
          't',
          't_storage_idx',
          "CREATE INDEX t_storage_idx ON public.t USING btree (a) WITH (fillfactor='70')",
        ),
      ],
    }),
  );

  // An index is never partially imported: every definition outside the envelope is skipped
  // whole, named with the catalog-side fully qualified grammar, in stored-name order.
  assert.deepEqual(read.model.tables[0]?.indexes, []);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_collate_idx',
      message: 'skipped CREATE INDEX public.t_collate_idx (collation)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_desc_idx',
      message: 'skipped CREATE INDEX public.t_desc_idx (non-default ordering)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_hash_idx',
      message: 'skipped CREATE INDEX public.t_hash_idx (access method hash)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_nd_idx',
      message: 'skipped CREATE INDEX public.t_nd_idx (NULLS NOT DISTINCT)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_nulls_idx',
      message: 'skipped CREATE INDEX public.t_nulls_idx (non-default NULLS ordering)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_opclass_idx',
      message: 'skipped CREATE INDEX public.t_opclass_idx (operator class)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_storage_idx',
      message: 'skipped CREATE INDEX public.t_storage_idx (storage parameters)',
    },
  ]);
  for (const diagnostic of read.diagnostics) {
    assert.equal('position' in diagnostic, false, 'introspection diagnostics carry no position');
  }
});

test('maps a matview-owned index into model.views with its conventional name stripped', async () => {
  const read = await mapCatalog(
    payload({
      views: [viewRow('public', 'mv', { materialized: true })],
      indexes: [index('public', 'mv', 'mv_id_idx', definition('public', 'mv', 'mv_id_idx', 'id'))],
    }),
  );

  assert.deepEqual(read.model.views[0]?.indexes, [{ unique: false, columns: ['id'] }]);
  assert.deepEqual(read.diagnostics, []);
});

// Shipped-behavior guard, NOT red-first evidence: ADR 0055 already reads matview-owned index
// comments (the index query's `relkind IN ('r','m')` and `mapIndexRows`' `comment` copy), so this
// pin is expected to pass before any change in this workstream.
test('shipped-behavior guard: maps a matview-owned index comment through Index.comment', async () => {
  const read = await mapCatalog(
    payload({
      views: [viewRow('public', 'mv', { materialized: true })],
      indexes: [
        index('public', 'mv', 'mv_id_idx', definition('public', 'mv', 'mv_id_idx', 'id'), {
          comment: 'matview index comment',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.views[0]?.indexes, [
    { unique: false, columns: ['id'], comment: 'matview index comment' },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('skips a matview index outside the view envelope with the importer reason', async () => {
  const read = await mapCatalog(
    payload({
      views: [viewRow('public', 'mv', { materialized: true })],
      indexes: [
        index(
          'public',
          'mv',
          'mv_expr_idx',
          'CREATE INDEX mv_expr_idx ON public.mv USING btree ((id + 1))',
        ),
        index(
          'public',
          'mv',
          'mv_include_idx',
          'CREATE INDEX mv_include_idx ON public.mv USING btree (id) INCLUDE (label)',
        ),
      ],
    }),
  );

  // Both rows fall outside the view envelope, so the catalog names each skip with the same
  // fully qualified grammar it uses for table indexes and leaves the view index-less, matching
  // the dump importer's shape.
  const view = read.model.views[0]!;
  assert.equal(Object.hasOwn(view, 'indexes'), false);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.mv_expr_idx',
      message: 'skipped CREATE INDEX public.mv_expr_idx (expression element)',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.mv_include_idx',
      message: 'skipped CREATE INDEX public.mv_include_idx (INCLUDE)',
    },
  ]);
  for (const diagnostic of read.diagnostics) {
    assert.equal('position' in diagnostic, false, 'introspection diagnostics carry no position');
  }

  const dumped = await importDump(
    [
      'CREATE MATERIALIZED VIEW public.mv AS SELECT 1 AS one;',
      'CREATE INDEX mv_expr_idx ON public.mv USING btree ((id + 1));',
      'CREATE INDEX mv_include_idx ON public.mv USING btree (id) INCLUDE (label);',
    ].join('\n'),
  );
  assert.equal(Object.hasOwn(dumped.model.views[0]!, 'indexes'), false);
});

test('catalog and dump imports agree on expression, partial, and covering index shapes', async () => {
  const clauses = [
    ['t_expr_idx', 'lower(b)', ''],
    ['t_partial_idx', 'a', ' WHERE (a > 0)'],
    ['t_include_idx', 'a', ' INCLUDE (b)'],
    ['t_all_idx', 'a, (a + 1)', ' INCLUDE (b, c) WHERE (a > 0)'],
  ] as const;
  const definitions = clauses.map(
    ([name, keys, tail]) => `CREATE INDEX ${name} ON public.t USING btree (${keys})${tail}`,
  );

  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'a', { type: 'integer' }),
        column('public', 't', 2, 'b', { type: 'integer' }),
        column('public', 't', 3, 'c', { type: 'integer' }),
      ],
      indexes: clauses.map(([name], position) =>
        index('public', 't', name, definitions[position]!),
      ),
    }),
  );

  assert.deepEqual(read.model.tables[0]?.indexes, [
    {
      name: 't_all_idx',
      unique: false,
      columns: ['a', { expression: '(a + 1)' }],
      include: ['b', 'c'],
      where: '(a > 0)',
    },
    { name: 't_expr_idx', unique: false, columns: [{ expression: 'lower(b)' }] },
    { name: 't_include_idx', unique: false, columns: ['a'], include: ['b'] },
    { name: 't_partial_idx', unique: false, columns: ['a'], where: '(a > 0)' },
  ]);
  assert.deepEqual(read.diagnostics, []);

  const dumped = await importDump(
    [
      `CREATE TABLE public.t (a integer, b integer, c integer);`,
      ...definitions.map((statement) => `${statement};`),
    ].join('\n'),
  );
  assert.deepEqual(diff(dumped.model, read.model), []);
});

test('skips indexes that are not valid and ready', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a')],
      indexes: [
        index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a')),
        index('public', 't', 't_invalid_idx', definition('public', 't', 't_invalid_idx', 'a'), {
          valid: false,
        }),
        index('public', 't', 't_notready_idx', definition('public', 't', 't_notready_idx', 'a'), {
          ready: false,
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.indexes, [{ unique: false, columns: ['a'] }]);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_invalid_idx',
      message:
        'index public.t_invalid_idx is not valid and ready; invalid indexes are not represented yet',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.t_notready_idx',
      message:
        'index public.t_notready_idx is not valid and ready; invalid indexes are not represented yet',
    },
  ]);
});

test('keeps an index on a non-default tablespace and flags it', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a')],
      indexes: [
        index('public', 't', 'custom_idx', definition('public', 't', 'custom_idx', 'a'), {
          tablespace: 'fastspace',
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.indexes, [
    { name: 'custom_idx', unique: false, columns: ['a'] },
  ]);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.custom_idx',
      message:
        'index public.custom_idx is on tablespace fastspace; tablespaces are not represented yet',
    },
  ]);
  for (const diagnostic of read.diagnostics) {
    assert.equal('position' in diagnostic, false, 'introspection diagnostics carry no position');
  }
});

test('never sets concurrently, even when a definition states it', async () => {
  // `pg_get_indexdef` never emits `CONCURRENTLY`; the declaration is unrecoverable from the
  // catalog (ADR 0008), so the mapper maps it absent even from a synthetic definition.
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a')],
      indexes: [
        index(
          'public',
          't',
          't_a_idx',
          'CREATE INDEX CONCURRENTLY t_a_idx ON public.t USING btree (a)',
        ),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.indexes, [{ unique: false, columns: ['a'] }]);
  assert.deepEqual(read.diagnostics, []);
});

test('maps an empty catalog to the empty model with no diagnostics', async () => {
  assert.deepEqual(await mapCatalog(payload({})), {
    detectedMajor: 16,
    model: { tables: [], sequences: [], views: [], extensions: [] },
    diagnostics: [],
  });
});

test('throws on malformed payloads', async () => {
  const valid = index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a'));
  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    ['a non-object payload', null, /catalog payload must be an object/],
    ['an array payload', [], /catalog payload must be an object/],
    ['a missing section', { tables: [] }, /catalog payload\.columns must be an array/],
    [
      'a missing constraints section',
      { tables: [], columns: [], primaryKeys: [] },
      /catalog payload\.constraints must be an array/,
    ],
    [
      'a missing not-null section',
      { tables: [], columns: [], primaryKeys: [], constraints: [] },
      /catalog payload\.notNullConstraints must be an array/,
    ],
    [
      'a missing indexes section',
      { tables: [], columns: [], primaryKeys: [], constraints: [], notNullConstraints: [] },
      /catalog payload\.indexes must be an array/,
    ],
    [
      'an unknown top-level field',
      { tables: [], columns: [], primaryKeys: [], version: 1 },
      /catalog payload carries an unknown field "version"/,
    ],
    [
      'an unknown row field',
      payload({ tables: [{ ...table('public', 't'), extra: true }] }),
      /catalog payload\.tables\[0\] carries an unknown field "extra"/,
    ],
    [
      'a wrong-typed field',
      payload({ tables: [{ ...table('public', 't'), schema: 7 }] }),
      /catalog payload\.tables\[0\]\.schema must be a string/,
    ],
    [
      'a non-boolean field',
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'x', { attnotnull: 'no' })],
      }),
      /catalog payload\.columns\[0\]\.attnotnull must be a boolean/,
    ],
    [
      'a non-string default',
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'x', { default: 7 })],
      }),
      /catalog payload\.columns\[0\]\.default must be a string or null/,
    ],
    [
      'a non-string collation',
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'x', { collation: 7 })],
      }),
      /catalog payload\.columns\[0\]\.collation must be a string or null/,
    ],
    [
      'an unknown column row field',
      payload({
        tables: [table('public', 't')],
        columns: [{ ...column('public', 't', 1, 'x'), extra: true }],
      }),
      /catalog payload\.columns\[0\] carries an unknown field "extra"/,
    ],
    [
      'an unknown storage letter behind an explicit setting',
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'x', { attstorage: 'z', typstorage: 'x' })],
      }),
      /catalog payload: unknown attstorage letter "z"/,
    ],
    [
      'an unknown compression letter',
      payload({
        tables: [table('public', 't')],
        columns: [column('public', 't', 1, 'x', { attcompression: 'q' })],
      }),
      /catalog payload: unknown attcompression letter "q"/,
    ],
    [
      'a non-positive column number',
      payload({ tables: [table('public', 't')], columns: [column('public', 't', 0, 'x')] }),
      /catalog payload\.columns\[0\]\.attnum must be an integer >= 1/,
    ],
    [
      'an out-of-contract relation kind',
      payload({ tables: [table('public', 'v', { relkind: 'v' })] }),
      /catalog payload\.tables\[0\]\.relkind must be "r" or "p"/,
    ],
    [
      'an out-of-contract persistence',
      payload({ tables: [table('public', 't', { relpersistence: 'x' })] }),
      /catalog payload\.tables\[0\]\.relpersistence must be "p", "u", or "t"/,
    ],
    [
      'an unknown index row field',
      payload({ indexes: [{ ...valid, extra: true }] }),
      /catalog payload\.indexes\[0\] carries an unknown field "extra"/,
    ],
    [
      'a non-boolean index flag',
      payload({ indexes: [{ ...valid, valid: 'yes' }] }),
      /catalog payload\.indexes\[0\]\.valid must be a boolean/,
    ],
    [
      'a non-string tablespace',
      payload({ indexes: [{ ...valid, tablespace: 7 }] }),
      /catalog payload\.indexes\[0\]\.tablespace must be a string or null/,
    ],
    [
      'an unparseable definition',
      payload({ indexes: [index('public', 't', 't_a_idx', 'CREATE INDEX')] }),
      /catalog payload\.indexes\[0\]\.definition is not parseable/,
    ],
    [
      'a definition that is not CREATE INDEX',
      payload({ indexes: [index('public', 't', 't_a_idx', 'SELECT 1')] }),
      /catalog payload\.indexes\[0\]\.definition is not a CREATE INDEX statement/,
    ],
    [
      'a missing views section',
      {
        tables: [],
        columns: [],
        primaryKeys: [],
        indexes: [],
        constraints: [],
        notNullConstraints: [],
        sequences: [],
      },
      /catalog payload\.views must be an array/,
    ],
    [
      'a non-array views section',
      { ...payload({}), views: {} },
      /catalog payload\.views must be an array/,
    ],
    [
      'an unknown views row field',
      payload({ views: [{ ...viewRow(), extra: true }] }),
      /catalog payload\.views\[0\] carries an unknown field "extra"/,
    ],
    [
      'a non-boolean materialized flag',
      payload({ views: [viewRow('public', 'v', { materialized: 'yes' })] }),
      /catalog payload\.views\[0\]\.materialized must be a boolean/,
    ],
    [
      'an unknown check option',
      payload({ views: [viewRow('public', 'v', { checkOption: 'cascaded-ish' })] }),
      /catalog payload\.views\[0\]\.checkOption must be "local", "cascaded", or null/,
    ],
    [
      'a non-string view definition',
      payload({ views: [viewRow('public', 'v', { definition: 7 })] }),
      /catalog payload\.views\[0\]\.definition must be a string/,
    ],
  ];

  for (const [label, malformed, pattern] of cases) {
    await assert.rejects(() => mapCatalog(malformed), pattern, label);
  }
});

test('throws on orphan rows', async () => {
  await assert.rejects(
    () => mapCatalog(payload({ columns: [column('public', 'missing', 1, 'x')] })),
    /catalog payload: column row for "public\.missing" references an unknown table/,
    'a column row without its table row',
  );
  await assert.rejects(
    () => mapCatalog(payload({ primaryKeys: [key('public', 'missing', 'missing_pkey', 1, 'x')] })),
    /catalog payload: primary-key row for "public\.missing" references an unknown table/,
    'a primary-key row without its table row',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 'partitioned', { relkind: 'p' })],
          columns: [column('public', 'partitioned', 1, 'x')],
        }),
      ),
    /catalog payload: column row for "public\.partitioned" belongs to a partitioned relation/,
    'a column row for a partitioned table',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 'partition_child', { relispartition: true })],
          primaryKeys: [key('public', 'partition_child', 'partition_child_pkey', 1, 'x')],
        }),
      ),
    /catalog payload: primary-key row for "public\.partition_child" belongs to a partitioned relation/,
    'a primary-key row for a partition child',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x')],
          primaryKeys: [key('public', 't', 't_pkey', 1, 'missing')],
        }),
      ),
    /catalog payload: primary-key column "public\.t\.missing" is not a read column of its table/,
    'a primary-key row naming a column the table does not carry',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          indexes: [
            index(
              'public',
              'missing',
              'missing_idx',
              definition('public', 'missing', 'missing_idx', 'x'),
            ),
          ],
        }),
      ),
    /catalog payload: index row for "public\.missing" references an unknown table/,
    'an index row without its table row',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 'partitioned', { relkind: 'p' })],
          indexes: [
            index(
              'public',
              'partitioned',
              'partitioned_idx',
              definition('public', 'partitioned', 'partitioned_idx', 'x'),
            ),
          ],
        }),
      ),
    /catalog payload: index row for "public\.partitioned" belongs to a partitioned relation/,
    'an index row for a partitioned table',
  );
});

test('throws on duplicate rows', async () => {
  await assert.rejects(
    () => mapCatalog(payload({ tables: [table('public', 't'), table('public', 't')] })),
    /catalog payload: duplicate table "public\.t"/,
    'two table rows for one identity',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x'), column('public', 't', 2, 'x')],
        }),
      ),
    /catalog payload: duplicate column "public\.t\.x"/,
    'one column name twice',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x'), column('public', 't', 1, 'y')],
        }),
      ),
    /catalog payload: duplicate column number 1 in "public\.t"/,
    'one attribute number twice',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x'), column('public', 't', 2, 'y')],
          primaryKeys: [key('public', 't', 't_pkey', 1, 'x'), key('public', 't', 't_pkey', 2, 'x')],
        }),
      ),
    /catalog payload: duplicate primary-key column "public\.t\.x"/,
    'one key column twice',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x'), column('public', 't', 2, 'y')],
          primaryKeys: [key('public', 't', 't_pkey', 1, 'x'), key('public', 't', 't_pkey', 1, 'y')],
        }),
      ),
    /catalog payload: duplicate primary-key position 1 in "public\.t"/,
    'one key position twice',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'x'), column('public', 't', 2, 'y')],
          primaryKeys: [
            key('public', 't', 't_pkey', 1, 'x'),
            key('public', 't', 'other_pkey', 2, 'y'),
          ],
        }),
      ),
    /catalog payload: table "public\.t" carries more than one primary key/,
    'two constraints claiming the primary key',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          indexes: [
            index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a')),
            index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a')),
          ],
        }),
      ),
    /catalog payload: duplicate index "public\.t_a_idx"/,
    'one index name twice',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          indexes: [
            index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a')),
            index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'b')),
          ],
        }),
      ),
    /catalog payload: duplicate index "public\.t_a_idx"/,
    'one index name twice with inconsistent definitions',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't'), table('public', 'u')],
          indexes: [
            index('public', 't', 'shared_idx', definition('public', 't', 'shared_idx', 'a')),
            index('public', 'u', 'shared_idx', definition('public', 'u', 'shared_idx', 'a')),
          ],
        }),
      ),
    /catalog payload: duplicate index "public\.shared_idx"/,
    'one index name on two tables of one schema',
  );
  await assert.rejects(
    () => mapCatalog(payload({ views: [viewRow('public', 'v'), viewRow('public', 'v')] })),
    /catalog payload: duplicate view "public\.v"/,
    'two view rows for one identity',
  );
});

test('maps every constraint kind with its attributes and strips every conventional name', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'parent'), table('public', 'names')],
      columns: [
        column('public', 'parent', 1, 'id', { type: 'integer', attnotnull: true }),
        column('public', 'names', 1, 'a', { type: 'integer', attnotnull: true }),
        column('public', 'names', 2, 'b', { type: 'integer', attnotnull: true }),
        column('public', 'names', 3, 'ref', { type: 'integer' }),
      ],
      primaryKeys: [key('public', 'names', 'names_pkey', 1, 'a')],
      constraints: [
        uniqueConstraint('public', 'names', 'names_a_key', ['a'], {
          deferrable: true,
          deferred: true,
        }),
        checkConstraint('public', 'names', 'names_b_check', 'b > 0'),
        foreignKey('public', 'names', 'names_ref_fkey', ['ref'], 'public', 'parent', ['id'], {
          onUpdate: 'c',
          onDelete: 'n',
          deferrable: true,
          deferred: true,
        }),
      ],
      notNullConstraints: [notNull('public', 'names', 'a', 'names_a_not_null')],
    }),
  );

  const names = read.model.tables.find((candidate) => candidate.name === 'names');
  assert.ok(names, 'the table is mapped with its constraints');
  assert.deepEqual(names.columns, [
    { name: 'a', type: 'integer', notNull: true },
    { name: 'b', type: 'integer', notNull: true },
    { name: 'ref', type: 'integer', notNull: false },
  ]);
  assert.deepEqual(names.primaryKey, { columns: ['a'] });
  assert.deepEqual(names.uniqueConstraints, [
    { columns: ['a'], deferrable: true, initiallyDeferred: true },
  ]);
  assert.deepEqual(names.checkConstraints, [{ expression: 'b > 0' }]);
  assert.deepEqual(names.foreignKeys, [
    {
      columns: ['ref'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
      onUpdate: 'CASCADE',
      onDelete: 'SET NULL',
      deferrable: true,
      initiallyDeferred: true,
    },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('reads a not-null constraint comment onto its column', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'a', { attnotnull: true }),
        column('public', 't', 2, 'b', { attnotnull: true }),
        column('public', 't', 3, 'c', { attnotnull: true }),
      ],
      notNullConstraints: [
        notNull('public', 't', 'a', 't_a_not_null', { comment: 'generated' }),
        notNull('public', 't', 'b', 'custom_b_nn', { comment: 'explicit' }),
        notNull('public', 't', 'c', 't_c_not_null', { comment: null }),
      ],
    }),
  );

  const t = read.model.tables.find((candidate) => candidate.name === 't');
  assert.ok(t, 'the table is mapped');
  assert.deepEqual(t.columns, [
    { name: 'a', type: 'text', notNull: true, notNullComment: 'generated' },
    {
      name: 'b',
      type: 'text',
      notNull: true,
      notNullName: 'custom_b_nn',
      notNullComment: 'explicit',
    },
    { name: 'c', type: 'text', notNull: true },
  ]);
  assert.deepEqual(read.diagnostics, []);
});

test('strips every conventional constraint formula, truncated server forms included', async () => {
  const long = 'w'.repeat(60);
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'parent'), table('public', 'names'), table('public', 'other')],
      columns: [
        column('public', 'parent', 1, 'id', { type: 'integer' }),
        column('public', 'names', 1, 'a', { type: 'integer', attnotnull: true }),
        column('public', 'names', 2, 'b', { type: 'integer', attnotnull: true }),
        column('public', 'names', 3, long, { type: 'integer', attnotnull: true }),
        column('public', 'other', 1, 'id', { type: 'integer', attnotnull: true }),
      ],
      primaryKeys: [
        key('public', 'names', 'names_pkey', 1, 'a'),
        key('public', 'other', 'names_pkey', 1, 'id'),
      ],
      constraints: [
        uniqueConstraint('public', 'names', 'names_a_key', ['a']),
        uniqueConstraint('public', 'names', 'names_b_key', ['b']),
        uniqueConstraint('public', 'names', 'names_custom_key', ['b']),
        uniqueConstraint('public', 'names', `names_${'w'.repeat(53)}_key`, [long]),
        checkConstraint('public', 'names', 'names_a_check', 'a > 0'),
        checkConstraint('public', 'names', 'names_ab_check', 'a > b'),
        checkConstraint('public', 'names', `names_${'w'.repeat(51)}_check`, `${long} > 0`),
        foreignKey('public', 'names', 'names_a_fkey', ['a'], 'public', 'parent', ['id']),
        foreignKey('public', 'names', 'names_custom_fkey', ['b'], 'public', 'parent', ['id']),
        foreignKey('public', 'names', `names_${'w'.repeat(52)}_fkey`, [long], 'public', 'parent', [
          'id',
        ]),
      ],
      notNullConstraints: [
        notNull('public', 'names', 'a', 'names_a_not_null'),
        notNull('public', 'names', 'b', 'custom_nn'),
        notNull('public', 'names', long, `names_${'w'.repeat(48)}_not_null`),
        notNull('public', 'other', 'id', 'names_pkey_not_null'),
      ],
    }),
  );

  const names = read.model.tables.find((candidate) => candidate.name === 'names');
  const other = read.model.tables.find((candidate) => candidate.name === 'other');
  assert.ok(names, 'the names table is mapped');
  assert.ok(other, 'the other table is mapped');
  assert.deepEqual(
    names.uniqueConstraints,
    [
      { columns: ['a'] },
      { columns: ['b'] },
      { name: 'names_custom_key', columns: ['b'] },
      { columns: [long] },
    ],
    'unique names strip against their own formula; a foreign formula stays named',
  );
  assert.deepEqual(
    names.checkConstraints,
    [
      { expression: 'a > 0' },
      { name: 'names_ab_check', expression: 'a > b' },
      { expression: `${long} > 0` },
    ],
    'check names strip against the expression formula; a foreign formula stays named',
  );
  assert.deepEqual(
    names.foreignKeys,
    [
      {
        columns: ['a'],
        referencedTable: { schema: 'public', name: 'parent' },
        referencedColumns: ['id'],
      },
      {
        name: 'names_custom_fkey',
        columns: ['b'],
        referencedTable: { schema: 'public', name: 'parent' },
        referencedColumns: ['id'],
      },
      {
        columns: [long],
        referencedTable: { schema: 'public', name: 'parent' },
        referencedColumns: ['id'],
      },
    ],
    'foreign-key names strip against their own formula; custom names stay',
  );
  assert.deepEqual(names.primaryKey, { columns: ['a'] });
  assert.deepEqual(
    other.primaryKey,
    { name: 'names_pkey', columns: ['id'] },
    'a conventional name for another table stays named',
  );
  assert.deepEqual(
    names.columns.map((column) => column.notNullName ?? '(unnamed)'),
    ['(unnamed)', 'custom_nn', '(unnamed)'],
    'generated not-null names strip; a custom name travels the model',
  );
  assert.deepEqual(other.columns[0], {
    name: 'id',
    type: 'integer',
    notNull: true,
    notNullName: 'names_pkey_not_null',
  });
  assert.deepEqual(read.diagnostics, []);
});

test('strips truncated conventional names for every formula', async () => {
  const columnName = 'w'.repeat(60);
  const tableName = 'x'.repeat(60);
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't'), table('public', tableName)],
      columns: [
        column('public', 't', 1, columnName, { attnotnull: true }),
        column('public', tableName, 1, 'id', { attnotnull: true }),
      ],
      primaryKeys: [key('public', tableName, `${'x'.repeat(58)}_pkey`, 1, 'id')],
      constraints: [
        uniqueConstraint('public', 't', `t_${'w'.repeat(57)}_key`, [columnName]),
        checkConstraint('public', 't', `t_${'w'.repeat(55)}_check`, `${columnName} > 0`),
        foreignKey('public', 't', `t_${'w'.repeat(56)}_fkey`, [columnName], 'public', 't', ['id']),
      ],
      notNullConstraints: [notNull('public', 't', columnName, `t_${'w'.repeat(52)}_not_null`)],
    }),
  );

  const mappedTable = read.model.tables.find((candidate) => candidate.name === 't');
  const longTable = read.model.tables.find((candidate) => candidate.name === tableName);
  assert.ok(mappedTable, 'the short table is mapped');
  assert.ok(longTable, 'the long table is mapped');
  assert.deepEqual(mappedTable.uniqueConstraints, [{ columns: [columnName] }]);
  assert.deepEqual(mappedTable.checkConstraints, [{ expression: `${columnName} > 0` }]);
  assert.deepEqual(mappedTable.foreignKeys, [
    {
      columns: [columnName],
      referencedTable: { schema: 'public', name: 't' },
      referencedColumns: ['id'],
    },
  ]);
  assert.deepEqual(mappedTable.columns[0]?.notNullName, undefined);
  assert.deepEqual(longTable.primaryKey, { columns: ['id'] });
  assert.deepEqual(read.diagnostics, []);
});

test('keeps a conventional name when stripping would duplicate an unnamed twin, in both orders', () => {
  const identity: TableIdentity = { schema: 'public', name: 't' };
  const unique = { columns: ['b'] };
  const check = { expression: 'b > 0' };
  const foreign = {
    columns: ['b'],
    referencedTable: { schema: 'public', name: 'p' },
    referencedColumns: ['id'],
  };
  const options = [
    {
      uniqueConstraints: [{ name: 't_b_key', ...unique }, unique],
      checkConstraints: [{ name: 't_b_check', ...check }, check],
      foreignKeys: [{ name: 't_b_fkey', ...foreign }, foreign],
    },
    {
      uniqueConstraints: [unique, { name: 't_b_key', ...unique }],
      checkConstraints: [check, { name: 't_b_check', ...check }],
      foreignKeys: [foreign, { name: 't_b_fkey', ...foreign }],
    },
  ];
  for (const constraints of options) {
    const canonical = canonicalizeConstraintNames(identity, constraints);
    assert.deepEqual(
      canonical.uniqueConstraints.filter((entry) => entry.name !== undefined),
      [{ name: 't_b_key', ...unique }],
      'the named twin keeps its name',
    );
    assert.deepEqual(
      canonical.checkConstraints.filter((entry) => entry.name !== undefined),
      [{ name: 't_b_check', ...check }],
      'the named check twin keeps its name',
    );
    assert.deepEqual(
      canonical.foreignKeys.filter((entry) => entry.name !== undefined),
      [{ name: 't_b_fkey', ...foreign }],
      'the named foreign-key twin keeps its name',
    );
  }
});

test('maps primary-key deferrability and period, and reports the temporal drop', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a', { type: 'integer' })],
      primaryKeys: [
        key('public', 't', 't_pkey', 1, 'a', { deferrable: true, deferred: true, period: true }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.primaryKey, {
    columns: ['a'],
    deferrable: true,
    initiallyDeferred: true,
  });
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped WITHOUT OVERLAPS on primary key t_pkey from public.t',
    },
  ]);
  assert.equal('position' in read.diagnostics[0]!, false);
});

test('maps the enforcement tri-state from 16- and 18-shaped rows', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a', { type: 'integer' })],
      constraints: [
        checkConstraint('public', 't', 't_enforced', 'a > 0'),
        checkConstraint('public', 't', 't_not_valid', 'a > 1', { validated: false }),
        checkConstraint('public', 't', 't_not_enforced', 'a > 2', {
          validated: false,
          enforced: false,
        }),
      ],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.checkConstraints, [
    { name: 't_enforced', expression: 'a > 0' },
    { name: 't_not_valid', expression: 'a > 1', enforcement: 'not-valid' },
    { name: 't_not_enforced', expression: 'a > 2', enforcement: 'not-enforced' },
  ]);
  assert.deepEqual(read.diagnostics, []);

  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [table('public', 't')],
          columns: [column('public', 't', 1, 'a')],
          constraints: [
            checkConstraint('public', 't', 't_unreachable', 'a > 0', { enforced: false }),
          ],
        }),
      ),
    /catalog payload: constraint "public\.t\.t_unreachable" is validated but not enforced/,
    'validated but not enforced is unreachable',
  );
});

test('normalizes check text with the importer rules and keeps the inner text verbatim', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [column('public', 't', 1, 'a'), column('public', 't', 2, 'b')],
      constraints: [
        checkConstraint('public', 't', 'c1', 'a  >   0'),
        checkConstraint('public', 't', 'c2', '((a > 0) AND (a < 10))'),
        checkConstraint('public', 't', 'c3', 'EXTRACT(epoch FROM now())'),
        checkConstraint('public', 't', 'c4', '(a)::text = b'),
        checkConstraint('public', 't', 'c5', '"Mixed Case" > 0'),
        checkConstraint('public', 't', 'c6', '(t.* IS NOT NULL)'),
        checkConstraint('public', 't', 'c7', 'a /* note */ > 0'),
      ],
    }),
  );

  assert.deepEqual(
    read.model.tables[0]?.checkConstraints.map((constraint) => constraint.expression),
    [
      '"Mixed Case" > 0',
      '((a > 0) AND(a < 10))',
      '(a)::text = b',
      '(t.* IS NOT NULL)',
      'EXTRACT(epoch FROM now())',
      'a > 0',
      'a > 0',
    ],
    'the deparsed inner text is whitespace-normalized and otherwise kept verbatim',
  );
  assert.deepEqual(read.diagnostics, []);
});

test('reports every constraint diagnostic with the exact line, object, and order', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't')],
      columns: [
        column('public', 't', 1, 'a', { type: 'integer', attnotnull: true }),
        column('public', 't', 2, 'b', { type: 'integer' }),
        column('public', 't', 3, 'c', { type: 'integer' }),
        column('public', 't', 4, 'ref', { type: 'integer' }),
        column('public', 't', 5, 'nn1', { attnotnull: true }),
        column('public', 't', 6, 'nn2', { attnotnull: true }),
        column('public', 't', 7, 'nn3', { attnotnull: true }),
      ],
      primaryKeys: [key('public', 't', 't_pkey', 1, 'a', { period: true })],
      constraints: [
        checkConstraint('public', 't', 'c_both', 'a > 0', {
          noInherit: true,
          deferrable: true,
          deferred: true,
        }),
        checkConstraint('public', 't', 'c_defer', 'b > 0', { deferrable: true }),
        checkConstraint('public', 't', 'c_inherit', 'c > 0', { noInherit: true }),
        exclusionConstraint('public', 't', 'ex_skip'),
        foreignKey('public', 't', 'f_all', ['ref'], 'public', 'p', ['id'], {
          matchType: 'f',
          deleteSetColumnList: true,
          period: true,
        }),
        foreignKey('public', 't', 'f_cols', ['ref'], 'public', 'p', ['id'], {
          deleteSetColumnList: true,
        }),
        foreignKey('public', 't', 'f_full', ['ref'], 'public', 'p', ['id'], { matchType: 'f' }),
        foreignKey('public', 't', 'f_partial', ['ref'], 'public', 'p', ['id'], {
          matchType: 'p',
        }),
        foreignKey('public', 't', 'f_period', ['ref'], 'public', 'p', ['id'], { period: true }),
        uniqueConstraint('public', 't', 'u_all', ['a', 'b'], {
          nullsNotDistinct: true,
          including: true,
          period: true,
          validated: false,
        }),
        uniqueConstraint('public', 't', 't_b_key', ['b'], { including: true }),
        uniqueConstraint('public', 't', 'u_nulls', ['a'], { nullsNotDistinct: true }),
        uniqueConstraint('public', 't', 'u_period', ['c'], { period: true }),
        uniqueConstraint('public', 't', 'u_valid', ['a', 'b'], { validated: false }),
      ],
      notNullConstraints: [
        notNull('public', 't', 'nn1', 'nn_valid', { validated: false }),
        notNull('public', 't', 'nn2', 'nn_inherit', { noInherit: true }),
        notNull('public', 't', 'nn3', 'nn_all', { validated: false, noInherit: true }),
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NOT VALID on not-null constraint nn_valid from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NO INHERIT on not-null constraint nn_inherit from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NOT VALID on not-null constraint nn_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NO INHERIT on not-null constraint nn_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NO INHERIT on check constraint c_both from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped deferrability on check constraint c_both from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped deferrability on check constraint c_defer from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NO INHERIT on check constraint c_inherit from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped MATCH FULL on foreign key f_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped column list on foreign key f_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped PERIOD on foreign key f_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped column list on foreign key f_cols from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped MATCH FULL on foreign key f_full from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped MATCH PARTIAL on foreign key f_partial from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped PERIOD on foreign key f_period from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped INCLUDE on unique constraint t_b_key from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped WITHOUT OVERLAPS on primary key t_pkey from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NULLS NOT DISTINCT on unique constraint u_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped INCLUDE on unique constraint u_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped WITHOUT OVERLAPS on unique constraint u_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NOT VALID on unique constraint u_all from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NULLS NOT DISTINCT on unique constraint u_nulls from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped WITHOUT OVERLAPS on unique constraint u_period from public.t',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'dropped NOT VALID on unique constraint u_valid from public.t',
    },
  ]);
  for (const diagnostic of read.diagnostics) {
    assert.equal('position' in diagnostic, false, 'introspection diagnostics carry no position');
  }

  assert.deepEqual(
    read.model.tables[0]?.uniqueConstraints.filter(
      (constraint) => constraint.columns.length === 1 && constraint.columns[0] === 'b',
    ),
    [{ columns: ['b'] }],
    'the diagnostic keeps the stored name while the model strips it',
  );

  assert.deepEqual(
    read.model.tables[0]?.checkConstraints,
    [
      { name: 'c_both', expression: 'a > 0' },
      { name: 'c_defer', expression: 'b > 0' },
      { name: 'c_inherit', expression: 'c > 0' },
    ],
    'check attributes are flagged and dropped, not modeled',
  );
});

test('orders constraints with core comparators and presence-aware names', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't'), table('public', 'parent')],
      columns: [
        column('public', 't', 1, 'a'),
        column('public', 't', 2, 'b'),
        column('public', 't', 3, 'c'),
        column('public', 'parent', 1, 'id'),
      ],
      constraints: [
        uniqueConstraint('public', 't', 'z_key', ['c']),
        uniqueConstraint('public', 't', 'b_key', ['b']),
        uniqueConstraint('public', 't', 'a_key', ['b']),
        uniqueConstraint('public', 't', 't_a_key', ['a']),
        checkConstraint('public', 't', 'b_check', 'b > 0'),
        checkConstraint('public', 't', 't_a_check', 'a > 0'),
        foreignKey('public', 't', 'z_fkey', ['b'], 'public', 'parent', ['id']),
        foreignKey('public', 't', 'a_fkey', ['b'], 'public', 'parent', ['id']),
        foreignKey('public', 't', 't_a_fkey', ['a'], 'public', 'parent', ['id']),
      ],
    }),
  );

  const mappedTable = read.model.tables.find((candidate) => candidate.name === 't');
  assert.ok(mappedTable, 'the table is mapped');
  assert.deepEqual(mappedTable.uniqueConstraints, [
    { columns: ['a'] },
    { name: 'a_key', columns: ['b'] },
    { name: 'b_key', columns: ['b'] },
    { name: 'z_key', columns: ['c'] },
  ]);
  assert.deepEqual(mappedTable.checkConstraints, [
    { expression: 'a > 0' },
    { name: 'b_check', expression: 'b > 0' },
  ]);
  assert.deepEqual(mappedTable.foreignKeys, [
    {
      columns: ['a'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
    {
      name: 'a_fkey',
      columns: ['b'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
    {
      name: 'z_fkey',
      columns: ['b'],
      referencedTable: { schema: 'public', name: 'parent' },
      referencedColumns: ['id'],
    },
  ]);
});

test('is independent of payload row order for constraints and not-null rows', async () => {
  const sections = {
    tables: [table('public', 'parent'), table('public', 't')],
    columns: [
      column('public', 'parent', 1, 'id', { type: 'integer' }),
      column('public', 't', 1, 'a', { type: 'integer', attnotnull: true }),
      column('public', 't', 2, 'b', { type: 'integer', attnotnull: true }),
    ],
    primaryKeys: [key('public', 't', 't_pkey', 1, 'a', { deferrable: true })],
    constraints: [
      uniqueConstraint('public', 't', 'u_b', ['b'], { nullsNotDistinct: true }),
      uniqueConstraint('public', 't', 't_a_key', ['a']),
      checkConstraint('public', 't', 't_b_check', 'b > 0'),
      foreignKey('public', 't', 't_b_fkey', ['b'], 'public', 'parent', ['id'], {
        onDelete: 'c',
      }),
      exclusionConstraint('public', 't', 't_excl'),
    ],
    notNullConstraints: [
      notNull('public', 't', 'a', 't_a_not_null'),
      notNull('public', 't', 'b', 'custom_b'),
    ],
  };
  const forward = await mapCatalog(payload(sections));
  const reversed = await mapCatalog(
    payload({
      ...sections,
      columns: [...sections.columns].reverse(),
      primaryKeys: [...sections.primaryKeys].reverse(),
      constraints: [...sections.constraints].reverse(),
      notNullConstraints: [...sections.notNullConstraints].reverse(),
    }),
  );

  assert.deepEqual(forward, reversed, 'the mapper does not depend on payload row order');
});

test('rejects rows that violate the per-kind matrix or the table contract', async () => {
  const base = {
    tables: [table('public', 't')],
    columns: [column('public', 't', 1, 'a')],
  };
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [constraint('public', 't', 'u', 'unique', { columns: null })],
        }),
      ),
    /catalog payload: unique constraint "public\.t\.u" is missing columns/,
    'a required field missing from its kind',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [uniqueConstraint('public', 't', 'u', ['a'], { expression: 'a > 0' })],
        }),
      ),
    /catalog payload: unique constraint "public\.t\.u" carries expression outside its kind/,
    'an irrelevant field stated for its kind',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [checkConstraint('public', 't', 'c', 'a > 0', { columns: ['a'] })],
        }),
      ),
    /catalog payload: check constraint "public\.t\.c" carries columns outside its kind/,
    'a check row resolving columns',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [checkConstraint('public', 't', 'c', 'a > 0', { period: true })],
        }),
      ),
    /catalog payload: check constraint "public\.t\.c" carries period outside its kind/,
    'a check row carrying the temporal flag',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [
            exclusionConstraint('public', 't', 'x'),
            { ...exclusionConstraint('public', 't', 'y'), period: true },
          ],
        }),
      ),
    /catalog payload: exclusion constraint "public\.t\.y" carries period outside its kind/,
    'an exclusion row carrying an attribute',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [
            {
              ...uniqueConstraint('public', 't', 'u', ['a']),
              kind: 'primary',
            },
          ],
        }),
      ),
    /catalog payload\.constraints\[0\]\.kind must be "unique", "check", "foreign-key", or "exclusion"/,
    'an unknown constraint kind',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [
            uniqueConstraint('public', 't', 'u', ['a']),
            uniqueConstraint('public', 't', 'u', ['a']),
          ],
        }),
      ),
    /catalog payload: duplicate constraint "public\.t\.u"/,
    'two constraint rows for one name',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [uniqueConstraint('public', 'missing', 'u', ['a'])],
        }),
      ),
    /catalog payload: constraint row for "public\.missing" references an unknown table/,
    'a constraint row without its table',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          constraints: [uniqueConstraint('public', 't', 'u', ['a'])],
          columns: [],
          tables: [{ ...table('public', 't'), relkind: 'p' }],
        }),
      ),
    /catalog payload: constraint row for "public\.t" belongs to a partitioned relation/,
    'a constraint row for a partitioned table',
  );
});

test('rejects not-null rows that do not match their column or repeat it', async () => {
  const base = {
    tables: [table('public', 't')],
    columns: [column('public', 't', 1, 'a'), column('public', 't', 2, 'b', { attnotnull: true })],
  };
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          notNullConstraints: [
            notNull('public', 't', 'b', 'nn_one'),
            notNull('public', 't', 'b', 'nn_two'),
          ],
        }),
      ),
    /catalog payload: duplicate not-null constraint for "public\.t\.b"/,
    'two not-null rows for one column',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          notNullConstraints: [notNull('public', 't', 'missing', 'nn_missing')],
        }),
      ),
    /catalog payload: not-null constraint for "public\.t\.missing" names a column the table does not carry/,
    'a not-null row on an orphan column',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          notNullConstraints: [notNull('public', 't', 'a', 'nn_a')],
        }),
      ),
    /catalog payload: not-null constraint "public\.t\.a" is on a column that is not NOT NULL/,
    'a not-null row on a nullable column',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          notNullConstraints: [notNull('public', 'missing', 'a', 'nn_a')],
        }),
      ),
    /catalog payload: not-null constraint row for "public\.missing" references an unknown table/,
    'a not-null row without its table',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          columns: [],
          tables: [{ ...table('public', 't'), relispartition: true }],
          notNullConstraints: [notNull('public', 't', 'b', 'nn_b')],
        }),
      ),
    /catalog payload: not-null constraint row for "public\.t" belongs to a partitioned relation/,
    'a not-null row for a partition child',
  );
});

test('rejects primary-key rows that disagree on their attributes', async () => {
  const base = {
    tables: [table('public', 't')],
    columns: [column('public', 't', 1, 'a'), column('public', 't', 2, 'b')],
  };
  for (const [label, second] of [
    ['deferrability', key('public', 't', 't_pkey', 2, 'b', { deferrable: true })],
    ['deferred', key('public', 't', 't_pkey', 2, 'b', { deferred: true })],
    ['period', key('public', 't', 't_pkey', 2, 'b', { period: true })],
    ['comment', key('public', 't', 't_pkey', 2, 'b', { comment: 'commented' })],
  ] as const) {
    await assert.rejects(
      () =>
        mapCatalog(
          payload({
            ...base,
            primaryKeys: [key('public', 't', 't_pkey', 1, 'a'), second],
          }),
        ),
      /catalog payload: primary-key rows of "public\.t" disagree on their attributes/,
      `primary-key rows disagree on ${label}`,
    );
  }
});

test('rejects malformed constraint, primary-key, index, and not-null rows', async () => {
  const base = {
    tables: [table('public', 't')],
    columns: [column('public', 't', 1, 'a', { attnotnull: true })],
  };
  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    [
      'an unknown constraint field',
      payload({
        ...base,
        constraints: [{ ...uniqueConstraint('public', 't', 'u', ['a']), extra: true }],
      }),
      /catalog payload\.constraints\[0\] carries an unknown field "extra"/,
    ],
    [
      'a wrong-typed constraint field',
      payload({
        ...base,
        constraints: [uniqueConstraint('public', 't', 'u', ['a'], { validated: 'yes' })],
      }),
      /catalog payload\.constraints\[0\]\.validated must be a boolean or null/,
    ],
    [
      'a wrong-typed column list',
      payload({
        ...base,
        constraints: [uniqueConstraint('public', 't', 'u', ['a'], { columns: 'a' })],
      }),
      /catalog payload\.constraints\[0\]\.columns must be an array of strings or null/,
    ],
    [
      'an unknown not-null field',
      payload({
        ...base,
        notNullConstraints: [{ ...notNull('public', 't', 'a', 'nn'), extra: true }],
      }),
      /catalog payload\.notNullConstraints\[0\] carries an unknown field "extra"/,
    ],
    [
      'a wrong-typed not-null flag',
      payload({
        ...base,
        notNullConstraints: [notNull('public', 't', 'a', 'nn', { noInherit: 'no' })],
      }),
      /catalog payload\.notNullConstraints\[0\]\.noInherit must be a boolean/,
    ],
    [
      'a primary-key row missing its attributes',
      payload({
        ...base,
        primaryKeys: [
          { schema: 'public', tableName: 't', conname: 't_pkey', ordinal: 1, attname: 'a' },
        ],
      }),
      /catalog payload\.primaryKeys\[0\]\.deferrable must be a boolean/,
    ],
    [
      'a primary-key row missing its comment',
      payload({
        ...base,
        primaryKeys: [withoutComment(key('public', 't', 't_pkey', 1, 'a'))],
      }),
      /catalog payload\.primaryKeys\[0\]\.comment must be a string or null/,
    ],
    [
      'a wrong-typed primary-key comment',
      payload({
        ...base,
        primaryKeys: [key('public', 't', 't_pkey', 1, 'a', { comment: 7 })],
      }),
      /catalog payload\.primaryKeys\[0\]\.comment must be a string or null/,
    ],
    [
      'a constraint row missing its comment',
      payload({
        ...base,
        constraints: [withoutComment(uniqueConstraint('public', 't', 'u', ['a']))],
      }),
      /catalog payload\.constraints\[0\]\.comment must be a string or null/,
    ],
    [
      'a wrong-typed constraint comment',
      payload({
        ...base,
        constraints: [uniqueConstraint('public', 't', 'u', ['a'], { comment: [] })],
      }),
      /catalog payload\.constraints\[0\]\.comment must be a string or null/,
    ],
    [
      'a not-null row missing its comment',
      payload({
        ...base,
        notNullConstraints: [withoutComment(notNull('public', 't', 'a', 'nn'))],
      }),
      /catalog payload\.notNullConstraints\[0\]\.comment must be a string or null/,
    ],
    [
      'a wrong-typed not-null comment',
      payload({
        ...base,
        notNullConstraints: [notNull('public', 't', 'a', 'nn', { comment: 7 })],
      }),
      /catalog payload\.notNullConstraints\[0\]\.comment must be a string or null/,
    ],
    [
      'an index row missing its comment',
      payload({
        ...base,
        indexes: [
          withoutComment(
            index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a')),
          ),
        ],
      }),
      /catalog payload\.indexes\[0\]\.comment must be a string or null/,
    ],
    [
      'a wrong-typed index comment',
      payload({
        ...base,
        indexes: [
          index('public', 't', 't_a_idx', definition('public', 't', 't_a_idx', 'a'), {
            comment: false,
          }),
        ],
      }),
      /catalog payload\.indexes\[0\]\.comment must be a string or null/,
    ],
  ];
  for (const [label, malformed, pattern] of cases) {
    await assert.rejects(() => mapCatalog(malformed), pattern, label);
  }
});

/**
 * Feeds a recorded catalog document through the live read's injectable text reader, so the
 * detection path is exercised without a `psql` binary. The seam is exported from `catalog.ts`
 * for this suite but is deliberately absent from the package barrel.
 */
const liveRead = (document: unknown) => {
  const catalog = catalogModule as unknown as {
    introspectLiveWith: (
      connection: string,
      read: (connection: string) => Promise<string>,
    ) => Promise<{
      readonly detectedMajor?: number;
      readonly diagnostics: readonly Diagnostic[];
    }>;
  };
  return catalog.introspectLiveWith('postgresql://localhost/schemamill', () =>
    Promise.resolve(JSON.stringify(document)),
  );
};

/** A one-column compression reset, for the recorded-payload → detected-major → renderer pin. */
const compressionResetModel = (compression?: 'pglz'): Model => ({
  tables: [
    {
      schema: 'public',
      name: 't',
      columns: [
        {
          name: 'c',
          type: 'text',
          notNull: false,
          ...(compression === undefined ? {} : { compression }),
        },
      ],
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      policies: [],
    },
  ],
  sequences: [],
  views: [],
  extensions: [],
});

test('a live catalog read exposes a recorded detected major', async () => {
  const read = await liveRead({ ...payload({}), detected_major: 16 });
  assert.equal(read.detectedMajor, 16);
  assert.deepEqual(read.diagnostics, []);

  // The recorded payload crosses both committed seams: the major the live read exposes becomes
  // the renderer's guidance-only input, while the declared target still decides to refuse. No SQL
  // is emitted, and the conditional clause names the major the recorded catalog reported.
  let refusal: unknown;
  try {
    renderSql(plan(compressionResetModel('pglz'), compressionResetModel()), {
      targetVersion: 13,
      detectedMajor: read.detectedMajor,
    });
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal instanceof RenderRefusalError, 'the compression reset is refused by name');
  assert.equal(
    refusal.message,
    'refusing to render for PostgreSQL 13: SET COMPRESSION default on public.t column c needs PostgreSQL 14 or newer; connected server 16 could accept this form',
  );
});

test('a live catalog read flags a missing or non-integer detected major', async () => {
  // JSON.stringify drops the undefined key, so the recorded document genuinely omits it.
  const missing: Record<string, unknown> = { ...payload({}), detected_major: undefined };
  for (const document of [missing, { ...payload({}), detected_major: '16' }]) {
    const read = await liveRead(document);
    assert.equal('detectedMajor' in read, false);
    assert.deepEqual(read.diagnostics, [
      {
        kind: 'flag',
        code: 'unsupported-attribute',
        object: 'catalog payload',
        message:
          'catalog read carried no integer detected_major; version-sensitive guidance cannot be determined',
      },
    ]);
  }
});

test('a live catalog read reports a detected major below the supported floor', async () => {
  const read = await liveRead({ ...payload({}), detected_major: 12 });
  assert.equal('detectedMajor' in read, false);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'error',
      code: 'parse-failure',
      message: 'catalog read detected unsupported PostgreSQL major 12 (floor is 13)',
    },
  ]);
});

test('maps a routine from its canonical definition with owner, ACL, and comment attached', async () => {
  const read = await mapCatalog(
    payload({
      routines: [
        routineRow(
          'public',
          'f',
          'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $function$ SELECT a $function$',
          {
            owner: 'app',
            aclIsNull: false,
            privileges: [
              { grantee: 'PUBLIC', privilege: 'EXECUTE', grantOption: false },
              { grantee: 'app', privilege: 'EXECUTE', grantOption: false },
              { grantee: 'app_user', privilege: 'EXECUTE', grantOption: true },
            ],
            comment: 'ef',
          },
        ),
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, []);
  assert.deepEqual(read.model.routines, [
    {
      schema: 'public',
      name: 'f',
      args: ['pg_catalog.int4'],
      kind: 'function',
      parameters: [{ mode: 'in', type: 'integer', name: 'a' }],
      body: '$$ SELECT a $$',
      bodyKind: 'as',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      returnType: 'integer',
      language: 'sql',
      owner: 'app',
      privileges: [
        { grantee: 'app_user', privileges: ['execute'], action: 'grant', grantOption: true },
      ],
      comment: 'ef',
    },
  ]);
  const [mapped] = read.model.routines ?? [];
  assert.ok(mapped !== undefined, 'the routine is mapped');
  assert.equal('replace' in mapped, false, 'replace is never catalog state');
});

test('the default ACL states nothing while a revoked PUBLIC or owner EXECUTE records the marker', async () => {
  const read = await mapCatalog(
    payload({
      routines: [
        routineRow(
          'public',
          'default_acl',
          'CREATE OR REPLACE FUNCTION public.default_acl() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
        ),
        routineRow(
          'public',
          'revoked',
          'CREATE OR REPLACE FUNCTION public.revoked() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
          {
            aclIsNull: false,
            privileges: [{ grantee: 'postgres', privilege: 'EXECUTE', grantOption: false }],
          },
        ),
        routineRow(
          'public',
          'public_grant_option',
          'CREATE OR REPLACE FUNCTION public.public_grant_option() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
          {
            aclIsNull: false,
            privileges: [
              { grantee: 'PUBLIC', privilege: 'EXECUTE', grantOption: true },
              { grantee: 'postgres', privilege: 'EXECUTE', grantOption: false },
            ],
          },
        ),
        routineRow(
          'public',
          'owner_revoked',
          'CREATE OR REPLACE FUNCTION public.owner_revoked() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
          {
            owner: 'app',
            aclIsNull: false,
            privileges: [{ grantee: 'PUBLIC', privilege: 'EXECUTE', grantOption: false }],
          },
        ),
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, []);
  const byName = new Map(read.model.routines!.map((routine) => [routine.name, routine]));
  assert.equal('privileges' in byName.get('default_acl')!, false, 'the default ACL states nothing');
  assert.deepEqual(byName.get('revoked')!.privileges, [
    { grantee: 'PUBLIC', privileges: ['execute'], action: 'revoke' },
  ]);
  const granted = byName.get('public_grant_option')!;
  assert.deepEqual(granted.privileges, [
    { grantee: 'PUBLIC', privileges: ['execute'], action: 'grant', grantOption: true },
  ]);
  assert.equal(
    granted.privileges?.some((privilege) => privilege.action === 'revoke'),
    false,
    'PUBLIC still holds EXECUTE, so no revoke marker is recorded',
  );
  assert.deepEqual(byName.get('owner_revoked')!.privileges, [
    { grantee: 'app', privileges: ['execute'], action: 'revoke' },
  ]);
});

test('folds the default COST and ROWS exactly as the importer does', async () => {
  const read = await mapCatalog(
    payload({
      routines: [
        routineRow(
          'public',
          'folded',
          'CREATE OR REPLACE FUNCTION public.folded() RETURNS integer LANGUAGE sql COST 100 ROWS 1000 AS $$ SELECT 1 $$',
        ),
        routineRow(
          'public',
          'explicit',
          'CREATE OR REPLACE FUNCTION public.explicit() RETURNS integer LANGUAGE sql COST 50 ROWS 10 AS $$ SELECT 1 $$',
        ),
        routineRow(
          'public',
          'c_default',
          "CREATE OR REPLACE FUNCTION public.c_default() RETURNS integer AS 'x', 'y' LANGUAGE c COST 1",
        ),
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, []);
  const [folded, explicit, cDefault] = read.model.routines!;
  assert.equal(folded!.cost, undefined);
  assert.equal(folded!.rows, undefined);
  assert.equal(explicit!.cost, 50);
  assert.equal(explicit!.rows, 10);
  assert.equal(cDefault!.cost, undefined, "a C function's default COST is 1");
});

test('names and skips aggregates and window functions; a SQL-standard body keeps its refusal', async () => {
  const read = await mapCatalog(
    payload({
      routines: [
        routineRow('public', 'agg', '', {
          prokind: 'a',
          definition: null,
          owner: null,
          aclIsNull: null,
          privileges: null,
        }),
        routineRow(
          'public',
          'win',
          'CREATE OR REPLACE FUNCTION public.win() RETURNS integer LANGUAGE sql WINDOW AS $$ SELECT 1 $$',
          {
            prokind: 'w',
            definition: null,
            owner: null,
            aclIsNull: null,
            privileges: null,
          },
        ),
        routineRow(
          'public',
          'sqlbody',
          'CREATE OR REPLACE FUNCTION public.sqlbody() RETURNS integer LANGUAGE sql RETURN 1',
        ),
      ],
    }),
  );

  const sqlBodyDetail =
    'SQL-standard body on public.sqlbody() is not represented yet; the routine is marked unsupported';
  assert.deepEqual(read.model.routines, [
    {
      schema: 'public',
      name: 'sqlbody',
      args: [],
      kind: 'function',
      body: '',
      bodyKind: 'as',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      language: 'sql',
      returnType: 'integer',
      owner: 'postgres',
      unsupportedForms: [
        { form: 'sql_body', detail: sqlBodyDetail, position: { offset: 0, line: 1, column: 1 } },
      ],
    },
  ]);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.agg',
      message: 'aggregate public.agg is not represented; only functions and procedures are read',
    },
    {
      kind: 'skip',
      code: 'unsupported-statement',
      object: 'public.win',
      message:
        'window function public.win is not represented; only functions and procedures are read',
    },
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.sqlbody()',
      message: sqlBodyDetail,
    },
  ]);
});

test('refuses a multi-statement SQL-standard body on the routine draft like the single-statement form', async () => {
  const read = await mapCatalog(
    payload({
      routines: [
        routineRow(
          'public',
          'multi',
          'CREATE OR REPLACE FUNCTION public.multi() RETURNS integer LANGUAGE sql\nBEGIN ATOMIC\n SELECT 1;\n SELECT 2;\nEND',
        ),
      ],
    }),
  );

  const sqlBodyDetail =
    'SQL-standard body on public.multi() is not represented yet; the routine is marked unsupported';
  assert.deepEqual(read.model.routines, [
    {
      schema: 'public',
      name: 'multi',
      args: [],
      kind: 'function',
      body: '',
      bodyKind: 'as',
      volatility: 'volatile',
      strict: false,
      security: 'invoker',
      parallel: 'unsafe',
      language: 'sql',
      returnType: 'integer',
      owner: 'postgres',
      unsupportedForms: [
        { form: 'sql_body', detail: sqlBodyDetail, position: { offset: 0, line: 1, column: 1 } },
      ],
    },
  ]);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.multi()',
      message: sqlBodyDetail,
    },
  ]);
});

test('maps a trigger with its comment and keeps the arguments refusal', async () => {
  const read = await mapCatalog(
    payload({
      triggers: [
        triggerRow(
          'public',
          't',
          'trg',
          "CREATE TRIGGER trg AFTER INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION public.trg('a')",
          { comment: 'tee' },
        ),
      ],
    }),
  );

  assert.deepEqual(read.model.triggers, [
    {
      table: { schema: 'public', name: 't' },
      name: 'trg',
      timing: 'after',
      events: ['insert'],
      level: 'row',
      function: { schema: 'public', name: 'trg' },
      unsupportedForms: [
        {
          form: 'arguments',
          detail:
            'trigger arguments on public.t.trg are not represented yet; the trigger is marked unsupported',
          position: { offset: 0, line: 1, column: 1 },
        },
      ],
      comment: 'tee',
    },
  ]);
  assert.deepEqual(
    read.diagnostics.map((diagnostic) => diagnostic.message),
    [
      'trigger arguments on public.t.trg are not represented yet; the trigger is marked unsupported',
    ],
  );
});

test('maps a DO NOTHING rule and refuses an action rule by name', async () => {
  const read = await mapCatalog(
    payload({
      rules: [
        ruleRow(
          'public',
          't',
          'r_nothing',
          'CREATE RULE r_nothing AS ON INSERT TO public.t DO INSTEAD NOTHING;',
          { comment: 'rn' },
        ),
        ruleRow(
          'public',
          't',
          'r_action',
          'CREATE RULE r_action AS ON INSERT TO public.t DO INSERT INTO public.t VALUES (1);',
        ),
      ],
    }),
  );

  assert.deepEqual(read.model.rules, [
    {
      table: { schema: 'public', name: 't' },
      name: 'r_action',
      event: 'insert',
      unsupportedForms: [
        {
          form: 'rule-action',
          detail:
            'actions on rule public.t.r_action are not represented yet; the rule is marked unsupported',
          position: { offset: 0, line: 1, column: 1 },
        },
      ],
    },
    {
      table: { schema: 'public', name: 't' },
      name: 'r_nothing',
      event: 'insert',
      comment: 'rn',
    },
  ]);
  assert.deepEqual(
    read.diagnostics.map((diagnostic) => diagnostic.message),
    ['actions on rule public.t.r_action are not represented yet; the rule is marked unsupported'],
  );
});

test('a view-targeted trigger or rule keeps the importer refusal on its draft', async () => {
  const read = await mapCatalog(
    payload({
      triggers: [
        triggerRow(
          'public',
          'v',
          'trg',
          'CREATE TRIGGER trg INSTEAD OF INSERT ON public.v FOR EACH ROW EXECUTE FUNCTION public.trg()',
          { targetKind: 'v' },
        ),
      ],
      rules: [
        ruleRow('app', 'mv', 'r', 'CREATE RULE r AS ON INSERT TO app.mv DO INSTEAD NOTHING;', {
          targetKind: 'm',
        }),
      ],
    }),
  );

  const [trigger] = read.model.triggers!;
  assert.equal(trigger!.table.name, 'v');
  assert.deepEqual(
    trigger!.unsupportedForms?.map((form) => form.form),
    ['instead-of', 'view-target'],
  );
  assert.equal(
    trigger!.unsupportedForms?.[1]?.detail,
    'trigger public.v.trg targets view public.v, which is not a modeled table',
  );
  const [rule] = read.model.rules!;
  assert.deepEqual(
    rule!.unsupportedForms?.map((form) => form.form),
    ['view-target'],
  );
  assert.equal(
    rule!.unsupportedForms?.[0]?.detail,
    'rule app.mv.r targets view app.mv, which is not a modeled table',
  );
});

test('skips triggers on partitioned, partition, and foreign targets by name', async () => {
  const read = await mapCatalog(
    payload({
      triggers: [
        triggerRow(
          'public',
          'part',
          'trg_part',
          'CREATE TRIGGER trg_part AFTER INSERT ON public.part FOR EACH STATEMENT EXECUTE FUNCTION public.trg()',
          { targetKind: 'p' },
        ),
        triggerRow(
          'public',
          'child',
          'trg_child',
          'CREATE TRIGGER trg_child AFTER INSERT ON public.child FOR EACH STATEMENT EXECUTE FUNCTION public.trg()',
          { targetIsPartition: true },
        ),
        triggerRow(
          'public',
          'ft',
          'trg_ft',
          'CREATE TRIGGER trg_ft AFTER INSERT ON public.ft FOR EACH STATEMENT EXECUTE FUNCTION public.trg()',
          { targetKind: 'f' },
        ),
      ],
    }),
  );

  assert.equal('triggers' in read.model, false);
  assert.deepEqual(
    read.diagnostics.map((diagnostic) => diagnostic.message),
    [
      'trigger public.part.trg_part targets partitioned table public.part; it is not represented',
      'trigger public.child.trg_child targets partition public.child; it is not represented',
      'trigger public.ft.trg_ft targets foreign table public.ft; it is not represented',
    ],
  );
});

test('rejects malformed programmable rows', async () => {
  await assert.rejects(
    () =>
      mapCatalog(payload({ routines: [routineRow('public', 'x', 'SELECT 1', { prokind: 'x' })] })),
    /catalog payload\.routines\[0\]\.prokind must be "f", "p", "a", or "w"/,
  );
  await assert.rejects(
    () =>
      mapCatalog(payload({ routines: [routineRow('public', 'x', 'SELECT 1', { owner: null })] })),
    /catalog payload\.routines\[0\]\.owner must be a string for a function or procedure/,
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          routines: [
            routineRow('public', 'x', 'SELECT 1', {
              privileges: [{ grantee: 'PUBLIC', privilege: 'SELECT', grantOption: false }],
            }),
          ],
        }),
      ),
    /catalog payload\.routines\[0\]\.privileges\[0\]\.privilege must be "EXECUTE"/,
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          routines: [
            routineRow('public', 'x', '', {
              prokind: 'a',
              definition: 'CREATE FUNCTION x() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$',
            }),
          ],
        }),
      ),
    /catalog payload\.routines\[0\]: an aggregate or window function carries no modeled fields/,
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          triggers: [
            triggerRow(
              'public',
              't',
              'trg',
              'CREATE TRIGGER trg AFTER INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION public.trg()',
              { targetKind: 'rr' },
            ),
          ],
        }),
      ),
    /catalog payload\.triggers\[0\]\.targetKind must be one relation-kind letter/,
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          rules: [
            ruleRow('public', 't', 'r', 'CREATE RULE r AS ON INSERT TO public.t DO NOTHING;', {
              comment: 'a\u0000b',
            }),
          ],
        }),
      ),
    /catalog payload\.rules\[0\]\.comment must not contain a NUL character/,
  );
});

test('re-tags a routine body with the dollar quote pg_dump would choose', async () => {
  const read = await mapCatalog(
    payload({
      routines: [
        routineRow(
          'public',
          'plain',
          'CREATE OR REPLACE FUNCTION public.plain() RETURNS text LANGUAGE sql AS $outer$ SELECT 1 $outer$',
        ),
        routineRow(
          'public',
          'has_dollar',
          `CREATE OR REPLACE FUNCTION public.has_dollar() RETURNS text LANGUAGE sql AS $outer$ SELECT '$$' $outer$`,
        ),
        routineRow(
          'public',
          'has_tag_prefix',
          `CREATE OR REPLACE FUNCTION public.has_tag_prefix() RETURNS text LANGUAGE sql AS $outer$ SELECT '$_' $outer$`,
        ),
        routineRow(
          'public',
          'has_next_tag',
          `CREATE OR REPLACE FUNCTION public.has_next_tag() RETURNS text LANGUAGE sql AS $outer$ SELECT '$_X' $outer$`,
        ),
      ],
    }),
  );

  assert.deepEqual(read.diagnostics, []);
  const bodies = Object.fromEntries(
    read.model.routines!.map((routine) => [routine.name, routine.body]),
  );
  // pg_dump extends its opening delimiter ($_, $_X, $_XX, ...) until the body lacks it.
  assert.deepEqual(bodies, {
    plain: '$$ SELECT 1 $$',
    has_dollar: `$_$ SELECT '$$' $_$`,
    has_tag_prefix: `$_X$ SELECT '$_' $_X$`,
    has_next_tag: `$_XX$ SELECT '$_X' $_XX$`,
  });
});

test('maps policies with canonical names, commands, roles, and normalized expressions', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 'users')],
      policies: [
        policyRow('public', 'users', 'zeta', { command: 'd', permissive: false }),
        policyRow('public', 'users', 'alpha', { command: '*', roles: ['PUBLIC'] }),
        policyRow('public', 'users', 'select_own', {
          command: 'r',
          roles: ['alice', 'bob', 'alice'],
          using: '  (id > 1)  ',
        }),
        policyRow('public', 'users', 'insert_one', {
          command: 'a',
          roles: ['PUBLIC', 'alice'],
          withCheck: '/* comment */ (id > 0)',
        }),
        policyRow('public', 'users', 'update_one', {
          command: 'w',
          roles: ['carol'],
          using: '-- lead\n(id > 1)',
          withCheck: 'id > 0',
        }),
      ],
    }),
  );

  const policies = read.model.tables[0]?.policies ?? [];
  assert.deepEqual(policies, [
    { name: 'alpha', command: 'all', permissive: true, roles: [] },
    { name: 'insert_one', command: 'insert', permissive: true, roles: [], withCheck: '(id > 0)' },
    {
      name: 'select_own',
      command: 'select',
      permissive: true,
      roles: ['alice', 'bob'],
      using: '(id > 1)',
    },
    {
      name: 'update_one',
      command: 'update',
      permissive: true,
      roles: ['carol'],
      using: '(id > 1)',
      withCheck: 'id > 0',
    },
    { name: 'zeta', command: 'delete', permissive: false, roles: [] },
  ]);
  assert.equal(Object.hasOwn(policies[0]!, 'using'), false, 'absent USING leaves no key');
  assert.equal(Object.hasOwn(policies[0]!, 'withCheck'), false, 'absent WITH CHECK leaves no key');
  assert.deepEqual(read.diagnostics, []);
});

test('maps row-level-security flags, absent when both are false', async () => {
  const read = await mapCatalog(
    payload({
      tables: [
        table('public', 'enabled', { relrowsecurity: true }),
        table('public', 'forced_only', { relforcerowsecurity: true }),
        table('public', 'both', { relrowsecurity: true, relforcerowsecurity: true }),
        table('public', 'off'),
      ],
    }),
  );

  const byName = new Map(read.model.tables.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName.get('enabled')?.rowLevelSecurity, { enabled: true, forced: false });
  assert.deepEqual(byName.get('forced_only')?.rowLevelSecurity, {
    enabled: false,
    forced: true,
  });
  assert.deepEqual(byName.get('both')?.rowLevelSecurity, { enabled: true, forced: true });
  assert.equal(
    Object.hasOwn(byName.get('off')!, 'rowLevelSecurity'),
    false,
    'both-false state leaves no rowLevelSecurity key',
  );
});

test('sorts policies independently of payload order', async () => {
  const policies = [
    policyRow('public', 'b', 'z_policy'),
    policyRow('public', 'a', 'm_policy'),
    policyRow('public', 'a', 'a_policy'),
    policyRow('public', 'b', 'a_policy', { command: 'r' }),
  ];
  const forward = await mapCatalog(
    payload({ tables: [table('public', 'a'), table('public', 'b')], policies }),
  );
  const reversed = await mapCatalog(
    payload({
      tables: [table('public', 'b'), table('public', 'a')],
      policies: [...policies].reverse(),
    }),
  );

  assert.deepEqual(forward, reversed, 'the mapper does not depend on policy payload order');
  assert.deepEqual(
    forward.model.tables.map((entry) => entry.policies.map((policy) => policy.name)),
    [
      ['a_policy', 'm_policy'],
      ['a_policy', 'z_policy'],
    ],
    'policies follow canonical name order per table',
  );
});

test('parses a policy row on a temporary-flagged table row', async () => {
  const read = await mapCatalog(
    payload({
      tables: [table('public', 't', { relpersistence: 't' })],
      policies: [policyRow('public', 't', 'temp_policy')],
    }),
  );

  assert.deepEqual(read.model.tables[0]?.policies, [
    { name: 'temp_policy', command: 'all', permissive: true, roles: [] },
  ]);
  assert.deepEqual(read.diagnostics, [
    {
      kind: 'flag',
      code: 'unsupported-attribute',
      object: 'public.t',
      message: 'table public.t is temporary; persistence is not represented yet',
    },
  ]);
});

test('rejects policy contract drift', async () => {
  const base = { tables: [table('public', 't')] };
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          policies: [policyRow('public', 't', 'p'), policyRow('public', 't', 'p')],
        }),
      ),
    /catalog payload: duplicate policy "public\.t\.p"/,
    'two policy rows for one name on a table',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          policies: [policyRow('public', 'missing', 'p')],
        }),
      ),
    /catalog payload: policy row for "public\.missing" references an unknown table/,
    'a policy row without its table',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          tables: [{ ...table('public', 't'), relkind: 'p' }],
          policies: [policyRow('public', 't', 'p')],
        }),
      ),
    /catalog payload: policy row for "public\.t" belongs to a partitioned relation/,
    'a policy row for a partitioned relation',
  );
  await assert.rejects(
    () =>
      mapCatalog(
        payload({
          ...base,
          policies: [policyRow('public', 't', 'p', { command: 'x' })],
        }),
      ),
    /catalog payload\.policies\[0\]\.command must be "\*", "r", "a", "w", or "d"/,
    'an unknown policy command',
  );

  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    [
      'an unknown policy field',
      policyRow('public', 't', 'p', { extra: true }),
      /catalog payload\.policies\[0\] carries an unknown field "extra"/,
    ],
    [
      'a missing policy name',
      {
        schema: 'public',
        tableName: 't',
        command: '*',
        permissive: true,
        roles: ['PUBLIC'],
        using: null,
        withCheck: null,
      },
      /catalog payload\.policies\[0\]\.policyName must be a string/,
    ],
    [
      'a non-string schema',
      policyRow('public', 't', 'p', { schema: 7 }),
      /catalog payload\.policies\[0\]\.schema must be a string/,
    ],
    [
      'a non-boolean permissive',
      policyRow('public', 't', 'p', { permissive: 'yes' }),
      /catalog payload\.policies\[0\]\.permissive must be a boolean/,
    ],
    [
      'non-array roles',
      policyRow('public', 't', 'p', { roles: 'PUBLIC' }),
      /catalog payload\.policies\[0\]\.roles must be an array of strings/,
    ],
    [
      'a non-string role',
      policyRow('public', 't', 'p', { roles: ['alice', 7] }),
      /catalog payload\.policies\[0\]\.roles must be an array of strings/,
    ],
    [
      'an empty roles array',
      policyRow('public', 't', 'p', { roles: [] }),
      /catalog payload\.policies\[0\]\.roles must not be empty/,
    ],
    [
      'an empty role name',
      policyRow('public', 't', 'p', { roles: [''] }),
      /catalog payload\.policies\[0\]\.roles must not carry an empty role name/,
    ],
    [
      'a non-string using clause',
      policyRow('public', 't', 'p', { using: 1 }),
      /catalog payload\.policies\[0\]\.using must be a string or null/,
    ],
    [
      'a non-string withCheck clause',
      policyRow('public', 't', 'p', { withCheck: false }),
      /catalog payload\.policies\[0\]\.withCheck must be a string or null/,
    ],
    [
      'an empty using clause',
      policyRow('public', 't', 'p', { using: '' }),
      /catalog payload\.policies\[0\]\.using must be a non-empty string or null/,
    ],
    [
      'an empty withCheck clause',
      policyRow('public', 't', 'p', { withCheck: '' }),
      /catalog payload\.policies\[0\]\.withCheck must be a non-empty string or null/,
    ],
    [
      'a whitespace-only using clause',
      policyRow('public', 't', 'p', { using: '  \n\t ' }),
      /catalog payload\.policies\[0\]\.using must not normalize to an empty expression/,
    ],
    [
      'a comment-only withCheck clause',
      policyRow('public', 't', 'p', { withCheck: '/* nothing */' }),
      /catalog payload\.policies\[0\]\.withCheck must not normalize to an empty expression/,
    ],
  ];
  for (const [label, malformed, pattern] of cases) {
    await assert.rejects(
      () => mapCatalog(payload({ ...base, policies: [malformed] })),
      pattern,
      label,
    );
  }
});

/** The `CATALOG_SQL` section for `name`, sliced from its top-level `json_build_object` key. */
function catalogSection(name: string): string {
  const sql = catalogModule.CATALOG_SQL;
  const marker = `\n  '${name}', COALESCE((`;
  const start = sql.indexOf(marker);
  assert.notEqual(start, -1, `CATALOG_SQL has no section '${name}'`);
  const next = sql.indexOf(`\n  '`, start + marker.length);
  return sql.slice(start, next === -1 ? sql.length : next);
}

/** The inline `NOT EXISTS` predicate a section uses to exclude extension members. */
function extensionMemberPredicate(catalog: string, alias: string): string {
  return (
    `AND NOT EXISTS ( SELECT 1 FROM pg_catalog.pg_depend AS dependency ` +
    `WHERE dependency.classid = '${catalog}'::regclass ` +
    `AND dependency.objid = ${alias}.oid AND dependency.deptype = 'e' )`
  );
}

test('CATALOG_SQL excludes extension members in every member section', () => {
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

  const sections: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['tables', [extensionMemberPredicate('pg_class', 'relation')]],
    ['columns', [extensionMemberPredicate('pg_class', 'relation')]],
    ['primaryKeys', [extensionMemberPredicate('pg_class', 'relation')]],
    ['constraints', [extensionMemberPredicate('pg_class', 'relation')]],
    ['notNullConstraints', [extensionMemberPredicate('pg_class', 'relation')]],
    ['indexes', [extensionMemberPredicate('pg_class', 'relation')]],
    ['sequences', [extensionMemberPredicate('pg_class', 'sequence_relation')]],
    ['views', [extensionMemberPredicate('pg_class', 'relation')]],
    ['routines', [extensionMemberPredicate('pg_proc', 'proc')]],
    [
      'policies',
      [
        extensionMemberPredicate('pg_class', 'relation'),
        extensionMemberPredicate('pg_catalog.pg_policy', 'policy'),
      ],
    ],
    [
      'triggers',
      [
        extensionMemberPredicate('pg_trigger', 'trigger'),
        extensionMemberPredicate('pg_class', 'relation'),
      ],
    ],
    [
      'rules',
      [
        extensionMemberPredicate('pg_rewrite', 'rewrite'),
        extensionMemberPredicate('pg_class', 'relation'),
      ],
    ],
  ];

  for (const [name, predicates] of sections) {
    const section = normalize(catalogSection(name));
    for (const predicate of predicates) {
      assert.ok(
        section.includes(predicate),
        `section '${name}' is missing predicate: ${predicate}\n--- section ---\n${section}`,
      );
    }
  }

  const extensions = normalize(catalogSection('extensions'));
  assert.ok(
    !extensions.includes(`deptype = 'e'`),
    `the extensions section must not filter extension members:\n${extensions}`,
  );

  const total = catalogModule.CATALOG_SQL.split(`deptype = 'e'`).length - 1;
  assert.equal(total, 15, 'CATALOG_SQL must carry 15 extension-member predicates');
});

/** The `PGOPTIONS` value the child environment must always carry. */
const expectedPgOptions = '-c search_path= -c default_transaction_read_only=on';

test('runPsqlWith strips an inline URI password off argv and delivers it via PGPASSWORD', async () => {
  let capturedArgs: readonly string[] = [];
  let capturedEnv: NodeJS.ProcessEnv = {};
  const stdout = await runPsqlWith(
    'postgresql://user:SENTINEL@host/db?sslmode=require',
    (args, env) => {
      capturedArgs = args;
      capturedEnv = env;
      return Promise.resolve({ stdout: '{"tables":[]}' });
    },
    {
      PATH: '/x',
      PGPASSWORD: 'inherited',
      PgPassword: 'case-variant',
      PgOptions: '-c bogus',
      pgoptions: '-c other',
      PGPASSFILE: '/x/pgpass',
    },
  );

  assert.equal(stdout, '{"tables":[]}');
  assert.deepEqual(capturedArgs, [
    '-X',
    '-q',
    '-w',
    '-tA',
    '-v',
    'ON_ERROR_STOP=1',
    '-d',
    'postgresql://user@host/db?sslmode=require',
    '-c',
    catalogModule.CATALOG_SQL,
  ]);
  const args = capturedArgs;
  for (const arg of args) {
    assert.equal(arg.includes('SENTINEL'), false, 'no argument carries the password');
  }
  assert.equal(args.join(' ').includes('SENTINEL'), false, 'the joined argv carries no password');
  assert.equal(capturedEnv.PGPASSWORD, 'SENTINEL');
  assert.equal(capturedEnv.PGOPTIONS, expectedPgOptions);
  assert.equal(capturedEnv.PATH, '/x', 'other env keys are preserved');
  assert.equal(capturedEnv.PGPASSFILE, '/x/pgpass', 'caller credential-file env is preserved');
  assert.equal(
    Object.hasOwn(capturedEnv, 'PgPassword'),
    false,
    'case-variant PGPASSWORD is removed',
  );
  assert.equal(Object.hasOwn(capturedEnv, 'PgOptions'), false, 'case-variant PGOPTIONS is removed');
  assert.equal(Object.hasOwn(capturedEnv, 'pgoptions'), false, 'lowercase PGOPTIONS is removed');
});

test('runPsqlWith strips a keyword/value password off argv and delivers it via PGPASSWORD', async () => {
  let capturedArgs: readonly string[] = [];
  let capturedEnv: NodeJS.ProcessEnv = {};
  await runPsqlWith(
    'host=h user=u password=SENTINEL dbname=db',
    (args, env) => {
      capturedArgs = args;
      capturedEnv = env;
      return Promise.resolve({ stdout: '' });
    },
    {},
  );

  assert.deepEqual(capturedArgs, [
    '-X',
    '-q',
    '-w',
    '-tA',
    '-v',
    'ON_ERROR_STOP=1',
    '-d',
    'host=h user=u dbname=db',
    '-c',
    catalogModule.CATALOG_SQL,
  ]);
  assert.equal(capturedArgs.join(' ').includes('SENTINEL'), false);
  assert.equal(capturedEnv.PGPASSWORD, 'SENTINEL');
  assert.equal(capturedEnv.PGOPTIONS, expectedPgOptions);
});

test('runPsqlWith leaves a password-free connection and inherited credential env untouched', async () => {
  let capturedArgs: readonly string[] = [];
  let capturedEnv: NodeJS.ProcessEnv = {};
  const connection = 'postgresql://user@host/db?sslmode=require';
  await runPsqlWith(
    connection,
    (args, env) => {
      capturedArgs = args;
      capturedEnv = env;
      return Promise.resolve({ stdout: '' });
    },
    { PATH: '/x', PGPASSWORD: 'inherited', PGSERVICE: 'svc' },
  );

  assert.deepEqual(capturedArgs, [
    '-X',
    '-q',
    '-w',
    '-tA',
    '-v',
    'ON_ERROR_STOP=1',
    '-d',
    connection,
    '-c',
    catalogModule.CATALOG_SQL,
  ]);
  assert.equal(capturedEnv.PGPASSWORD, 'inherited', 'an inherited PGPASSWORD is preserved');
  assert.equal(capturedEnv.PGSERVICE, 'svc');
  assert.equal(capturedEnv.PATH, '/x');
  assert.equal(capturedEnv.PGOPTIONS, expectedPgOptions);
  assert.deepEqual(capturedEnv, {
    PATH: '/x',
    PGPASSWORD: 'inherited',
    PGSERVICE: 'svc',
    PGOPTIONS: expectedPgOptions,
  });
});

test('runPsqlWith refuses a malformed connection string before the executor runs', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runPsqlWith(
        'postgresql://user:SENTINEL@host/db?password=x&',
        () => {
          calls += 1;
          return Promise.resolve({ stdout: '' });
        },
        {},
      ),
    (thrown: unknown) => {
      assert.ok(thrown instanceof Error);
      assert.match(thrown.message, /^connection string:/);
      assert.equal(thrown.message.includes('psql failed'), false);
      assert.equal(thrown.message.includes('SENTINEL'), false, 'the secret is redacted');
      assert.equal(thrown.cause, undefined, 'no cause carries the raw input');
      return true;
    },
  );
  assert.equal(calls, 0, 'the executor is never invoked');
});

test('runPsqlWith maps an executor failure to psql failed without echoing a secret', async () => {
  const failure = Object.assign(new Error('spawn failed'), {
    code: 2,
    stderr: 'FATAL: no such database\n',
  });
  await assert.rejects(
    () => runPsqlWith('postgresql://user:SENTINEL@host/db', () => Promise.reject(failure), {}),
    (thrown: unknown) => {
      assert.ok(thrown instanceof Error);
      assert.equal(thrown.message, 'psql failed: exit 2: FATAL: no such database');
      assert.equal(thrown.message.includes('SENTINEL'), false);
      assert.equal(String(thrown.cause).includes('SENTINEL'), false);
      assert.equal(thrown.cause, failure);
      return true;
    },
  );
});
